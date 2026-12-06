import childProcess from 'child_process'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { runClusterSsh } from '../src/utils/ClusterSsh'

test('isolates simultaneous identities, preserves remote stderr failures and cleans up keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-test-'))
    const env = process.env
    const oldPath = env.PATH
    const originalExecFile = childProcess.execFile
    const execFile = jest.spyOn(childProcess, 'execFile')
    try {
        await writeFile(
            join(dir, 'ssh'),
            `#!/bin/sh
while [ "$1" != "-i" ]; do shift; done
key=$2
read -r command
echo "$key" > "$(dirname "$0")/$command"
test "$(ls -l "$key" | cut -c1-10)" = "-rw-------" || exit 1
case "$command" in
success) cat "$key";;
warning) echo "remote error" >&2;;
failure) exit 1;;
stall) exec sleep 60;;
esac
`,
            { mode: 0o700 }
        )
        env.PATH = dir + ':' + oldPath
        const run = (command: string) =>
            runClusterSsh('localhost', 2222, 'operator', 'test\r\nkey', command)
        await Promise.all([
            expect(run('success')).resolves.toBe('test\nkey\n'),
            expect(run('warning')).rejects.toMatchObject({
                apiMessage: 'Error during setup: remote error',
            }),
            expect(run('failure')).rejects.toMatchObject({
                apiMessage: 'SSH Running command failed!!',
            }),
        ])
        expect(execFile).toHaveBeenCalledTimes(3)
        for (const call of execFile.mock.calls)
            expect(call[2]).toMatchObject({
                timeout: 300_000,
                killSignal: 'SIGKILL',
            })
        // Exercise a real child timeout without waiting five minutes.
        execFile.mockImplementationOnce((file, args, options, callback) =>
            originalExecFile(
                file,
                args,
                { ...options, timeout: 1000 },
                callback
            )
        )
        await expect(run('stall')).rejects.toMatchObject({
            apiMessage: 'SSH command timed out!!',
        })
        const paths = await Promise.all(
            ['success', 'warning', 'failure', 'stall'].map(async (name) =>
                (await readFile(join(dir, name), 'utf8')).trim()
            )
        )
        expect(new Set(paths).size).toBe(4)
        for (const key of paths)
            await expect(readFile(dirname(key))).rejects.toMatchObject({
                code: 'ENOENT',
            })
    } finally {
        execFile.mockRestore()
        env.PATH = oldPath
        await rm(dir, { recursive: true, force: true })
    }
})
