import Configstore = require('configstore')
import * as fs from 'node:fs'
import * as path from 'node:path'
import { isDeepStrictEqual as equal, types } from 'node:util'
import CaptainConstants from '../utils/CaptainConstants'
import EnvVars from '../utils/EnvVars'
import Logger from '../utils/Logger'
import JsonFileStore, { readConfig } from './JsonFileStore'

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
    resynchronizationErrors: 0,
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
    return stat && [stat.dev, stat.ino, stat.ctimeNs, stat.size].join('/')
}

// CapRover passes plain data. A second serialization of a getter, proxy or
// custom toJSON could execute application code again, even on a different file.
function canReplay(value: unknown): boolean {
    if (value === null || typeof value !== 'object')
        return typeof value !== 'function'
    if (types.isProxy(value)) return false
    const proto = Object.getPrototypeOf(value)
    if (
        proto !== Object.prototype &&
        proto !== Array.prototype &&
        proto !== null
    )
        return false
    return Object.values(Object.getOwnPropertyDescriptors(value)).every(
        (descriptor) => 'value' in descriptor && canReplay(descriptor.value)
    )
}

export default class ShadowConfigStore extends Configstore {
    private shadow?: JsonFileStore
    private directory?: number

    constructor(id: string, configPath: string) {
        super(id, {}, { configPath })
        if (EnvVars.CAPROVER_DISABLE_DATASTORE_SHADOW) return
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
                path.basename(configPath)
            )
            const existing = fs.lstatSync(file, { throwIfNoEntry: false })
            this.shadow = new JsonFileStore(file)
            this.checkIsolation()
            if (!existing) this.shadow.replace(readConfig(this.path))
            else if (
                !equal(this.shadow.read(), readConfig(this.path)) ||
                (existing.mode & 0o777) !== 0o600
            ) {
                counters.preExistingDivergence++
                this.resynchronize()
            }
        } catch {
            counters.initializationErrors++
            this.resynchronize()
        }
    }

    private checkIsolation() {
        const data = fs.statSync(path.dirname(this.path))
        const directory = fs.fstatSync(this.directory!)
        if (
            (directory.dev === data.dev && directory.ino === data.ino) ||
            fs.lstatSync(this.path, { throwIfNoEntry: false })?.isSymbolicLink()
        ) {
            throw new Error('Aliased datastore paths')
        }
    }

    private resynchronize() {
        try {
            if (!this.shadow) throw new Error('Shadow unavailable')
            this.checkIsolation()
            const current = readConfig(this.path)
            this.shadow.replace(current)
            if (!equal(current, this.shadow.read()))
                throw new Error('Shadow reset failed')
            counters.resynchronizations++
            warn()
        } catch {
            counters.resynchronizationErrors++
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
    }

    private failure() {
        counters.executionErrors++
        this.resynchronize()
    }

    get(key: string) {
        let before
        if (this.shadow) {
            try {
                before = revision(this.path)
            } catch {
                counters.skippedComparisons++
                this.failure()
                return super.get(key)
            }
        }
        const result = super.get(key)
        if (this.shadow) {
            try {
                const candidate = this.shadow.get(key)
                if (before !== revision(this.path)) {
                    counters.concurrentChanges++
                    counters.skippedComparisons++
                    this.resynchronize()
                } else if (equal(result, candidate)) counters.reads++
                else {
                    if (equal(readConfig(this.path), this.shadow.read()))
                        counters.readMismatches++
                    else counters.preExistingDivergence++
                    this.resynchronize()
                }
            } catch {
                counters.skippedComparisons++
                this.failure()
            }
        } else if (!EnvVars.CAPROVER_DISABLE_DATASTORE_SHADOW)
            counters.skippedComparisons++
        return result
    }

    set(...args: [string, unknown] | [unknown]) {
        return this.mutate(
            'sets',
            () => (args.length === 1 ? super.set(args[0]) : super.set(...args)),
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
            () => super.delete(key),
            (shadow) => {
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
        if (!this.shadow) {
            if (!EnvVars.CAPROVER_DISABLE_DATASTORE_SHADOW)
                counters.skippedComparisons++
            return authoritative()
        }

        let ready = false
        try {
            this.checkIsolation()
            const before = revision(this.path)
            if (!equal(readConfig(this.path), this.shadow.read())) {
                counters.preExistingDivergence++
                this.resynchronize()
            }
            ready = before === revision(this.path)
            if (!ready) counters.concurrentChanges++
        } catch {
            this.failure()
        }

        // Deliberately outside every shadow try/catch: execute exactly once and
        // propagate Configstore's exception even when preparation failed.
        const result = authoritative()
        if (!ready || !this.shadow) {
            counters.skippedComparisons++
            if (this.shadow) this.resynchronize()
            return result
        }
        try {
            this.checkIsolation()
            const written = revision(this.path)
            const expected = readConfig(this.path)
            if (!replay(this.shadow)) {
                counters.skippedComparisons++
                this.resynchronize()
                return result
            }
            const actual = this.shadow.read()
            if (written !== revision(this.path)) {
                counters.concurrentChanges++
                counters.skippedComparisons++
                this.resynchronize()
            } else if (equal(expected, actual)) counters[kind]++
            else {
                counters.mutationMismatches++
                this.resynchronize()
            }
        } catch {
            counters.skippedComparisons++
            this.failure()
        }
        return result
    }
}
