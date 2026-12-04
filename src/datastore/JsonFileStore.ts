import * as fs from 'node:fs'
import * as path from 'node:path'
import { types } from 'node:util'
import { randomUUID } from 'node:crypto'

// N+1 comparison budget. Configstore itself has no such limit.
export const MAX_SHADOW_BYTES = 256 * 1024
export class ShadowLimitError extends Error {}
// CapRover passes plain data. A second serialization of a getter, proxy or
// custom toJSON could execute application code again, even on a different file.
export function canReplay(
    value: unknown,
    budget = { bytes: MAX_SHADOW_BYTES, nodes: 4096 },
    depth = 0
): boolean {
    if (--budget.nodes < 0 || depth > 64) return false
    if (typeof value === 'string')
        return (budget.bytes -= value.length * 2) >= 0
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
    if (Array.isArray(value) && value.length > budget.nodes) return false
    const serializer = Object.getOwnPropertyDescriptor(value, 'toJSON')
    if (
        serializer &&
        (!('value' in serializer) || typeof serializer.value === 'function')
    )
        return false
    for (const key in value) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (
            !descriptor ||
            !('value' in descriptor) ||
            (budget.bytes -= key.length * 2) < 0 ||
            !canReplay(descriptor.value, budget, depth + 1)
        )
            return false
    }
    return true
}

type Properties = Record<string, unknown>

function isObject(value: unknown): value is Properties {
    return value !== null && typeof value === 'object'
}

// dot-prop 5 treats a backslash before a dot as an escaped separator.
function segments(key: string) {
    if (typeof key !== 'string') return []
    const parts = key.split('.')
    const result: string[] = []
    for (let i = 0; i < parts.length; i++) {
        let part = parts[i]
        while (part.endsWith('\\') && i + 1 < parts.length) {
            part = part.slice(0, -1) + '.' + parts[++i]
        }
        if (['__proto__', 'constructor', 'prototype'].includes(part)) return []
        result.push(part)
    }
    return result
}

export function readConfig(file: string, privateFile = false): unknown {
    let fd: number | undefined
    try {
        fd = fs.openSync(
            file,
            fs.constants.O_RDONLY |
                fs.constants.O_NONBLOCK |
                (privateFile ? fs.constants.O_NOFOLLOW : 0)
        )
        const stat = fs.fstatSync(fd)
        if (!stat.isFile() || (privateFile && stat.nlink !== 1))
            throw new Error('Unsafe configuration file')
        if (stat.size > MAX_SHADOW_BYTES) throw new ShadowLimitError()
        // Read at most the observed size plus one byte, even if another process appends.
        const bytes = Buffer.allocUnsafe(stat.size + 1)
        let length = 0
        while (length < bytes.length) {
            const count = fs.readSync(
                fd,
                bytes,
                length,
                bytes.length - length,
                null
            )
            if (!count) break
            length += count
        }
        if (length !== stat.size)
            throw new Error('Configuration changed during read')
        const data: unknown = JSON.parse(bytes.toString('utf8', 0, length))
        // Bound nesting and node count before pretty printing or deep comparison.
        if (!canReplay(data)) throw new ShadowLimitError()
        return data
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
        throw error
    } finally {
        if (fd !== undefined) fs.closeSync(fd)
    }
}

export default class JsonFileStore {
    constructor(private readonly file: string) {}

    // Run once on startup in the pinned, private directory. Each writer still
    // has a unique temporary name, so it can never rename another writer's file.
    removeInterruptedWrites() {
        const directory = fs.opendirSync(path.dirname(this.file))
        try {
            for (let entry; (entry = directory.readSync());) {
                if (
                    !/^\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
                        entry.name
                    )
                )
                    continue
                const file = path.join(directory.path, entry.name)
                const stat = fs.lstatSync(file, { throwIfNoEntry: false })
                if (!stat) continue
                if (
                    !stat.isFile() ||
                    stat.nlink !== 1 ||
                    stat.uid !== process.geteuid!() ||
                    (stat.mode & 0o777) !== 0o600
                )
                    throw new Error('Unexpected shadow temporary file')
                fs.unlinkSync(file)
            }
        } finally {
            directory.closeSync()
        }
    }

    private existingFile() {
        const stat = fs.lstatSync(this.file, { throwIfNoEntry: false })
        if (stat && (!stat.isFile() || stat.nlink !== 1)) {
            throw new Error('Unsafe configuration file')
        }
        return stat
    }

    read(): unknown {
        return readConfig(this.file, true)
    }

    replace(config: unknown) {
        const contents = JSON.stringify(config, undefined, '\t')
        const previous = this.existingFile()
        const directory = path.dirname(this.file)
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
        const length = Buffer.byteLength(contents)
        if (length > MAX_SHADOW_BYTES) throw new ShadowLimitError()
        const space = fs.statfsSync(directory)
        if (space.bavail * space.bsize < length + MAX_SHADOW_BYTES)
            throw new Error('Insufficient atomic write headroom')
        const temporary = path.join(directory, '.' + randomUUID())
        const fd = fs.openSync(temporary, 'wx', 0o600)
        try {
            try {
                fs.writeFileSync(fd, contents)
                const owner = fs.fstatSync(fd)
                if (
                    previous &&
                    (owner.uid !== previous.uid || owner.gid !== previous.gid)
                ) {
                    fs.fchownSync(fd, previous.uid, previous.gid)
                }
                fs.fchmodSync(fd, 0o600)
                fs.fsyncSync(fd)
            } finally {
                fs.closeSync(fd)
            }
            fs.renameSync(temporary, this.file)
        } catch (error) {
            fs.unlinkSync(temporary)
            throw error
        }
    }

    get(key: string) {
        let value = this.read()
        if (!isObject(value) || typeof key !== 'string') return value
        const parts = segments(key)
        if (!parts.length) return undefined
        for (const part of parts) {
            if (
                value == null ||
                !Object.prototype.propertyIsEnumerable.call(value, part)
            )
                return undefined
            value = (value as Properties)[part]
        }
        return value
    }

    set(...args: [string, unknown] | [unknown]) {
        const root = this.read()
        if (args.length === 1) {
            const values = args[0] as Properties
            for (const key of Object.keys(values))
                this.setProperty(root, key, values[key])
        } else {
            this.setProperty(root, ...args)
        }
        this.replace(root)
    }

    private setProperty(root: unknown, key: string, value: unknown) {
        let target = root
        const parts = segments(key)
        for (const [index, part] of parts.entries()) {
            if (!isObject(target)) break
            if (index === parts.length - 1) {
                target[part] = value
                break
            }
            // Never descend into a function inherited from Object.prototype.
            if (
                !Object.hasOwn(target, part) &&
                typeof target[part] === 'function'
            )
                break
            if (!isObject(target[part])) target[part] = {}
            target = target[part]
        }
    }

    delete(key: string) {
        const root = this.read()
        let target = root
        const parts = segments(key)
        for (const [index, part] of parts.entries()) {
            if (!isObject(target) || !Object.hasOwn(target, part)) break
            if (index === parts.length - 1) delete target[part]
            else target = target[part]
        }
        this.replace(root)
    }
}
