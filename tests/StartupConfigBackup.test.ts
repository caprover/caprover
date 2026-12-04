import fs = require('node:fs')
import os = require('node:os')
import path = require('node:path')
import { prepareStartupConfigBackup } from '../src/datastore/StartupConfigBackup'
import Logger from '../src/utils/Logger'

describe('Startup config backup', () => {
    let dir: string
    let configPath: string
    let backupPath: string
    const delay = 10 * 60 * 1000
    const original = '{"namespace":"captain","appDefinitions":{}}'

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-backup-'))
        configPath = path.join(dir, 'config-captain.json')
        backupPath = path.join(dir, 'config-captain.pre-startup.json.tmp')
        fs.writeFileSync(configPath, original)
        jest.useFakeTimers()
    })

    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
        fs.rmSync(dir, { recursive: true, force: true })
    })

    test('preserves the exact bytes and cleans up only after readiness', () => {
        const scheduleCleanup = prepareStartupConfigBackup(configPath, backupPath)
        expect(fs.readFileSync(backupPath, 'utf8')).toBe(original)
        expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600)
        expect(fs.existsSync(backupPath + '.partial')).toBe(false)

        fs.writeFileSync(configPath, '{"changed":true}')
        jest.advanceTimersByTime(delay * 2)
        expect(fs.readFileSync(backupPath, 'utf8')).toBe(original)

        scheduleCleanup!()
        jest.advanceTimersByTime(delay - 1)
        expect(fs.existsSync(backupPath)).toBe(true)
        jest.advanceTimersByTime(1)
        expect(fs.existsSync(backupPath)).toBe(false)
        expect(fs.readFileSync(configPath, 'utf8')).toBe('{"changed":true}')
    })

    test('copies large files in bounded chunks with private permissions', () => {
        const large = Buffer.alloc(200 * 1024, 42)
        fs.writeFileSync(configPath, large)
        fs.chmodSync(configPath, 0o644)
        const read = jest.spyOn(fs, 'readSync')
        expect(
            prepareStartupConfigBackup(configPath, backupPath)
        ).toBeDefined()
        expect(read.mock.calls.length).toBeGreaterThan(1)
        expect(
            read.mock.calls.every(
                (call) => (call[1] as Buffer).length <= 64 * 1024
            )
        ).toBe(true)
        read.mockRestore()
        expect(fs.readFileSync(backupPath)).toEqual(large)
        expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600)
    })

    test('restarts preserve the original snapshot and restart the timer', () => {
        for (let i = 0; i < 12; i++) {
            const scheduleCleanup = prepareStartupConfigBackup(
                configPath,
                backupPath
            )
            fs.writeFileSync(configPath, JSON.stringify({ restart: i }))
            scheduleCleanup!()
            jest.advanceTimersByTime(60 * 1000)
            jest.clearAllTimers()
            expect(fs.readFileSync(backupPath, 'utf8')).toBe(original)
        }
        expect(fs.readdirSync(dir).sort()).toEqual(
            [
                'config-captain.json',
                'config-captain.pre-startup.json.tmp',
            ].sort()
        )
        prepareStartupConfigBackup(configPath, backupPath)!()
        jest.advanceTimersByTime(delay)
        expect(fs.existsSync(backupPath)).toBe(false)
    })

    test('a fresh installation does not create an empty backup', () => {
        fs.unlinkSync(configPath)
        expect(prepareStartupConfigBackup(configPath, backupPath)).toBeUndefined()
        expect(fs.existsSync(backupPath)).toBe(false)
    })

    test('preserves an existing backup when the live file is missing', () => {
        fs.writeFileSync(backupPath, original)
        fs.unlinkSync(configPath)
        expect(prepareStartupConfigBackup(configPath, backupPath)).toBeUndefined()
        jest.advanceTimersByTime(delay)
        expect(fs.readFileSync(backupPath, 'utf8')).toBe(original)
    })

    test('recovers from a crash leaving a partial temporary file', () => {
        fs.writeFileSync(backupPath + '.partial', 'partial')
        prepareStartupConfigBackup(configPath, backupPath)
        expect(fs.readFileSync(backupPath, 'utf8')).toBe(original)
        expect(fs.existsSync(backupPath + '.partial')).toBe(false)
    })

    test('a failed backup does not alter the live config or publish a partial file', () => {
        const log = jest.spyOn(Logger, 'e').mockImplementation(() => {})
        jest.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
            throw new Error('simulated disk failure')
        })
        expect(prepareStartupConfigBackup(configPath, backupPath)).toBeUndefined()
        expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
        expect(fs.existsSync(backupPath)).toBe(false)
        expect(fs.existsSync(backupPath + '.partial')).toBe(false)
        expect(log).toHaveBeenCalled()
    })

    test('a cleanup failure is logged and leaves the snapshot intact', () => {
        const log = jest.spyOn(Logger, 'e').mockImplementation(() => {})
        prepareStartupConfigBackup(configPath, backupPath)!()
        jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
            throw new Error('simulated permission failure')
        })
        expect(() => jest.advanceTimersByTime(delay)).not.toThrow()
        expect(fs.readFileSync(backupPath, 'utf8')).toBe(original)
        expect(log).toHaveBeenCalled()
    })

    test('cleanup leaves a replacement backup alone', () => {
        prepareStartupConfigBackup(configPath, backupPath)!()
        fs.renameSync(backupPath, backupPath + '.old')
        fs.writeFileSync(backupPath, '{"newer":true}')
        jest.advanceTimersByTime(delay)
        expect(fs.readFileSync(backupPath, 'utf8')).toBe('{"newer":true}')
    })

    test('does not follow a symlink at the backup path', () => {
        fs.symlinkSync(configPath, backupPath)
        expect(prepareStartupConfigBackup(configPath, backupPath)).toBeUndefined()
        jest.advanceTimersByTime(delay)
        expect(fs.lstatSync(backupPath).isSymbolicLink()).toBe(true)
        expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
    })
})
