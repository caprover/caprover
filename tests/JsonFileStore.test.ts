import Configstore = require('configstore')
import fs = require('node:fs')
import path = require('node:path')
import os = require('node:os')
import { spawnSync } from 'node:child_process'
import JsonFileStore from '../src/datastore/JsonFileStore'

let dir: string
let file: string
let native: JsonFileStore
let legacy: Configstore
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-store-'))
    file = path.join(dir, 'native.json')
    native = new JsonFileStore(file)
    legacy = new Configstore(
        'test',
        {},
        { configPath: path.join(dir, 'legacy.json') }
    )
})
afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
})

test('matches Configstore bytes and reads after each operation in a repeatable mixed workload', () => {
    let seed = 9823
    function sample(n: number) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
        return Math.floor((seed / 2 ** 32) * n)
    }
    const keys = [
        '',
        'appDefinitions.01',
        'appDefinitions.123.name',
        'a.b',
        'a.b.c',
        'a',
        'a.0',
        'a.1',
        'a..',
        'a.b\\.c.d',
        'a.b\\.c\\.d',
        'x\\',
        'toString',
        'null',
        'x.__proto__.polluted',
        'constructor.prototype.polluted',
        'a.prototype.value',
    ]
    const values = [
        undefined,
        null,
        NaN,
        Infinity,
        '',
        false,
        0,
        'héllo',
        [false, null, undefined],
        { other: 1, optional: undefined },
        {},
        new Date(0),
    ]
    expect(native.get('missing')).toBeUndefined()
    for (let i = 0; i < 400; i++) {
        const key = keys[sample(keys.length)]
        if (sample(3)) {
            const value = values[sample(values.length)]
            expect(native.set(key, value)).toBe(legacy.set(key, value))
        } else expect(native.delete(key)).toBe(legacy.delete(key))
        expect(fs.readFileSync(file, 'utf8')).toBe(
            fs.readFileSync(legacy.path, 'utf8')
        )
        for (const name of keys)
            expect(native.get(name)).toEqual(legacy.get(name))
    }
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false)
})

test('preserves ownership, sets mode and rereads external edits', () => {
    fs.writeFileSync(file, '{"unrelated":42}', { mode: 0o644 })
    const before = fs.statSync(file)
    native.set('apps.012', false)
    const after = fs.statSync(file)
    expect([after.uid, after.gid, after.mode & 0o777]).toEqual([
        before.uid,
        before.gid,
        0o600,
    ])
    expect(after.ino).not.toBe(before.ino)
    expect(native.read()).toEqual({ unrelated: 42, apps: { '012': false } })
    fs.writeFileSync(file, '{"unrelated":0}')
    expect(native.get('unrelated')).toBe(0)
})

test('malformed JSON survives reads and mutations byte for byte', () => {
    fs.writeFileSync(file, '{broken')
    for (const operation of [
        () => native.get('x'),
        () => native.set('x', 1),
        () => native.delete('x'),
    ]) {
        expect(operation).toThrow(SyntaxError)
        expect(fs.readFileSync(file, 'utf8')).toBe('{broken')
    }
})

test.each([
    ['writeFileSync', 'ENOSPC'],
    ['fsyncSync', 'ENOSPC'],
    ['renameSync', 'EACCES'],
] as const)(
    'a failed %s leaves the previous file intact and removes the temporary file',
    (operation, code) => {
        native.set('original', true)
        jest.spyOn(fs, operation).mockImplementationOnce(() => {
            throw Object.assign(new Error(code), { code })
        })
        expect(() => native.set('original', false)).toThrow(code)
        expect(native.get('original')).toBe(true)
        expect(fs.readdirSync(dir).sort()).toEqual([
            'legacy.json',
            'native.json',
        ])
    }
)

test('process death before rename leaves a readable original', () => {
    native.set('old', true)
    for (let restart = 0; restart < 4; restart++) {
        const child = spawnSync(process.execPath, [
            '--experimental-transform-types',
            '--disable-warning=ExperimentalWarning',
            '--input-type=module',
            '-e',
            `
        import fs from 'node:fs'
        import {syncBuiltinESMExports} from 'node:module'
        import Store from './src/datastore/JsonFileStore.ts'
        fs.renameSync = () => process.kill(process.pid,'SIGKILL')
        syncBuiltinESMExports()
        const store = new Store(process.argv[1])
        store.removeInterruptedWrites()
        store.set('old', false)
    `,
            file,
        ])
        expect(child.signal).toBe('SIGKILL')
        expect(fs.readdirSync(dir)).toHaveLength(3) // authoritative control, shadow, interrupted temp
    }
    expect(native.read()).toEqual({ old: true })
})
