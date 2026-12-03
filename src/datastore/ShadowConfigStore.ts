import Configstore = require('configstore')
import * as fs from 'node:fs'
import * as path from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import CaptainConstants from '../utils/CaptainConstants'
import EnvVars from '../utils/EnvVars'
import Logger from '../utils/Logger'
import JsonFileStore, {
    MAX_SHADOW_BYTES,
    readConfig,
    canReplay,
    ShadowLimitError,
} from './JsonFileStore'

const initialCounters = {
    reads: 0,
    sets: 0,
    deletes: 0,
    readMismatches: 0,
    mutationMismatches: 0,
    preExistingDivergence: 0,
    concurrentChanges: 0,
    executionErrors: 0,
    initializationErrors: 0,
    resynchronizations: 0,
    skippedComparisons: 0,
}
let counters = { ...initialCounters }
let nextWarning = 0

export function takeShadowReport() {
    const report = counters
    counters = { ...initialCounters }
    return report
}

function warn() {
    if (Date.now() < nextWarning) return
    nextWarning = Date.now() + 60 * 60 * 1000
    try {
        Logger.w(
            'Datastore shadow comparison interrupted. See aggregate shadow report.'
        )
    } catch {
        // Diagnostics must not affect the authoritative operation.
    }
}

function revision(file: string) {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
    if (stat && stat.size > BigInt(MAX_SHADOW_BYTES))
        throw new ShadowLimitError()
    return stat && [stat.dev, stat.ino, stat.ctimeNs, stat.size].join('/')
}

export type StoreOperations = Pick<Configstore, 'get' | 'set' | 'delete'>

export function openConfigStore(
    id: string,
    configPath: string
): StoreOperations {
    const legacy = new Configstore(id, {}, { configPath })
    return EnvVars.CAPROVER_DISABLE_DATASTORE_SHADOW
        ? legacy
        : new ShadowConfigStore(legacy)
}

class ShadowConfigStore implements StoreOperations {
    private resetsRemaining = 3
    private windowStart = performance.now()
    private windowWorkMs = 0
    private shadow?: JsonFileStore
    private directory?: number

    constructor(private readonly legacy: Configstore) {
        const started = performance.now()
        try {
            const directory = path.join(
                CaptainConstants.captainBaseDirectory,
                'datastore-shadow'
            )
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
            // Pin the private Linux directory. A replacement symlink cannot redirect
            // temporary files or renames into /captain/data between checks.
            this.directory = fs.openSync(
                directory,
                fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
            )
            const stat = fs.fstatSync(this.directory)
            if (
                (stat.mode & 0o777) !== 0o700 ||
                stat.uid !== process.geteuid!()
            )
                throw new Error('Unsafe shadow directory')
            const file = path.join(
                '/proc/self/fd',
                String(this.directory),
                path.basename(legacy.path)
            )
            const existing = fs.lstatSync(file, { throwIfNoEntry: false })
            this.shadow = new JsonFileStore(file)
            this.checkIsolation()
            this.shadow.removeInterruptedWrites()
            if (!existing) this.shadow.replace(readConfig(this.legacy.path))
            else if (
                !equal(this.shadow.read(), readConfig(this.legacy.path)) ||
                (existing.mode & 0o777) !== 0o600
            ) {
                counters.preExistingDivergence++
                this.resynchronize()
            }
        } catch (error) {
            if (!(error instanceof ShadowLimitError))
                counters.initializationErrors++
            if (error instanceof SyntaxError && this.shadow)
                this.resynchronize()
            else this.disable()
        }
        this.checkElapsed(started)
    }

    private checkIsolation() {
        const data = fs.statSync(path.dirname(this.legacy.path))
        const directory = fs.fstatSync(this.directory!)
        if (
            (directory.dev === data.dev && directory.ino === data.ino) ||
            fs
                .lstatSync(this.legacy.path, { throwIfNoEntry: false })
                ?.isSymbolicLink()
        ) {
            throw new Error('Aliased datastore paths')
        }
    }

    private resynchronize() {
        try {
            if (!this.shadow || this.resetsRemaining-- <= 0) {
                this.disable()
                return
            }
            this.checkIsolation()
            const current = readConfig(this.legacy.path)
            this.shadow.replace(current)
            if (!equal(current, this.shadow.read()))
                throw new Error('Shadow reset failed')
            counters.resynchronizations++
            warn()
        } catch (error) {
            if (!(error instanceof ShadowLimitError)) counters.executionErrors++
            this.disable()
        }
    }

    private disable() {
        this.shadow = undefined
        if (this.directory !== undefined) {
            try {
                fs.closeSync(this.directory)
            } catch {
                /* already unavailable */
            }
            this.directory = undefined
        }
        warn()
    }

    private checkElapsed(started: number) {
        if (started - this.windowStart >= 1000) {
            this.windowStart = started
            this.windowWorkMs = 0
        }
        const elapsed = performance.now() - started
        this.windowWorkMs += elapsed
        if (this.shadow && (elapsed > 50 || this.windowWorkMs > 100))
            this.disable()
    }

    // Time only the comparison work. A synchronous syscall already in progress
    // cannot be interrupted; a slow one trips the breaker for subsequent calls.
    private observe(action: (shadow: JsonFileStore) => void) {
        if (!this.shadow) return false
        const started = performance.now()
        try {
            action(this.shadow)
            return true
        } catch (error) {
            if (!(error instanceof ShadowLimitError)) counters.executionErrors++
            this.disable()
            return false
        } finally {
            this.checkElapsed(started)
        }
    }

    get(key: string) {
        let before: ReturnType<typeof revision>
        const ready = this.observe(() => {
            before = revision(this.legacy.path)
        })
        const result = this.legacy.get(key)
        if (!ready || !this.shadow) {
            counters.skippedComparisons++
            return result
        }
        const compared = this.observe((shadow) => {
            if (key.length > MAX_SHADOW_BYTES) {
                counters.skippedComparisons++
                return
            }
            const candidate = shadow.get(key)
            if (before !== revision(this.legacy.path)) {
                counters.concurrentChanges++
                counters.skippedComparisons++
                this.resynchronize()
            } else if (equal(result, candidate)) counters.reads++
            else {
                if (equal(readConfig(this.legacy.path), shadow.read()))
                    counters.readMismatches++
                else counters.preExistingDivergence++
                this.resynchronize()
            }
        })
        if (!compared) counters.skippedComparisons++
        return result
    }

    set(...args: [string, unknown] | [unknown]) {
        return this.mutate(
            'sets',
            () =>
                args.length === 1
                    ? this.legacy.set(args[0])
                    : this.legacy.set(...args),
            (shadow) => {
                if (!canReplay(args)) return false
                shadow.set(...structuredClone(args))
                return true
            }
        )
    }

    delete(key: string) {
        return this.mutate(
            'deletes',
            () => this.legacy.delete(key),
            (shadow) => {
                if (key.length > MAX_SHADOW_BYTES) return false
                shadow.delete(key)
                return true
            }
        )
    }

    private mutate(
        kind: 'sets' | 'deletes',
        authoritative: () => void,
        replay: (store: JsonFileStore) => boolean
    ) {
        let concurrent = false
        const ready = this.observe((shadow) => {
            this.checkIsolation()
            const before = revision(this.legacy.path)
            if (!equal(readConfig(this.legacy.path), shadow.read())) {
                counters.preExistingDivergence++
                this.resynchronize()
            }
            concurrent = before !== revision(this.legacy.path)
        })
        // Revisions detect observed races; external writers do not share a lock
        // with Configstore. A mismatch is evidence to investigate, not proof.
        const result = authoritative()
        if (!ready || !this.shadow) {
            counters.skippedComparisons++
            return result
        }
        const compared = this.observe((shadow) => {
            this.checkIsolation()
            const written = revision(this.legacy.path)
            if (concurrent) {
                counters.concurrentChanges++
            } else {
                const expected = readConfig(this.legacy.path)
                if (replay(shadow)) {
                    const actual = shadow.read()
                    if (written === revision(this.legacy.path)) {
                        if (equal(expected, actual)) counters[kind]++
                        else {
                            counters.mutationMismatches++
                            this.resynchronize()
                        }
                        return
                    }
                    counters.concurrentChanges++
                }
            }
            counters.skippedComparisons++
            this.resynchronize()
        })
        if (!compared) counters.skippedComparisons++
        return result
    }
}
