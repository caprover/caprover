import fs = require('fs-extra')
import path = require('path')
import { tmpdir } from 'os'
import {
    ensurePrivateDirectory,
    resolveBuildPath,
    writeBuildFile,
} from '../src/utils/FileSystemUtils'

describe('build filesystem helpers', () => {
    let directory: string

    beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(tmpdir(), 'caprover-files-'))
    })

    afterEach(async () => {
        await fs.remove(directory)
    })

    test('creates and reopens private directories', async () => {
        const workspace = path.join(directory, 'workspace')
        await ensurePrivateDirectory(workspace)
        expect((await fs.stat(workspace)).mode & 0o777).toBe(0o700)
        await fs.chmod(workspace, 0o755)
        await ensurePrivateDirectory(workspace)
        expect((await fs.stat(workspace)).mode & 0o777).toBe(0o700)
    })

    test('creates nested files and updates ordinary files in place', async () => {
        const file = path.join(directory, 'nested', 'definition')
        await writeBuildFile(directory, file, 'first')
        await fs.chmod(file, 0o640)
        await writeBuildFile(directory, file, 'second')
        expect(await fs.readFile(file, 'utf8')).toBe('second')
        expect((await fs.stat(file)).mode & 0o777).toBe(0o640)
    })

    test('resolves ordinary relative links within the workspace', async () => {
        const file = path.join(directory, 'definition')
        const link = path.join(directory, 'linked-definition')
        await fs.writeFile(file, 'first')
        await fs.symlink('definition', link)
        expect(resolveBuildPath(directory, link)).toBe(
            await fs.realpath(file)
        )
        await writeBuildFile(directory, link, 'second')
        expect(await fs.readFile(file, 'utf8')).toBe('second')
        expect((await fs.lstat(link)).isSymbolicLink()).toBe(true)
    })
    test('rejects paths outside the selected workspace', async () => {
        const workspace = path.join(directory, 'workspace')
        await ensurePrivateDirectory(workspace)
        expect(() =>
            resolveBuildPath(workspace, path.join(directory, 'definition'))
        ).toThrow()
    })
})
