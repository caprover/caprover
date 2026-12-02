import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'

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
        return JSON.parse(fs.readFileSync(fd, 'utf8'))
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
        throw error
    } finally {
        if (fd !== undefined) fs.closeSync(fd)
    }
}

export default class JsonFileStore {
    constructor(private readonly file: string) {}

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
