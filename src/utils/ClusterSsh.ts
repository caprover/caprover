import { execFile } from 'child_process'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import ApiStatusCodes from '../api/ApiStatusCodes'

export async function runClusterSsh(
    host: string,
    port: number,
    username: string,
    privateKey: string,
    command: string
): Promise<string> {
    if (privateKey.trimStart().startsWith('PuTTY-User-Key-File-')) {
        throw ApiStatusCodes.createError(
            ApiStatusCodes.STATUS_ERROR_GENERIC,
            'Export the PuTTY private key in OpenSSH format before adding or restoring this node.'
        )
    }
    const dir = await mkdtemp(join(tmpdir(), 'captain-ssh-'))
    const identity = join(dir, 'identity')
    try {
        await writeFile(
            identity,
            privateKey.trim().replace(/\r\n/g, '\n') + '\n',
            { mode: 0o600 }
        )
        const args = [
            '-F',
            '/dev/null',
            '-T',
            '-o',
            'BatchMode=yes',
            '-o',
            'IdentitiesOnly=yes',
            '-o',
            'IdentityAgent=none',
            '-o',
            'PreferredAuthentications=publickey',
            '-o',
            'ConnectTimeout=20',
            // ssh2 accepted unknown hosts. Keep that policy isolated from Git's known_hosts.
            '-o',
            'StrictHostKeyChecking=no',
            '-o',
            'UserKnownHostsFile=/dev/null',
            '-o',
            'GlobalKnownHostsFile=/dev/null',
            '-o',
            'LogLevel=ERROR',
            '-i',
            identity,
            '-p',
            String(port),
            '-l',
            username,
            '--',
            host,
            'sh -s',
        ]
        return await new Promise<string>((resolve, reject) => {
            const child = execFile(
                'ssh',
                args,
                { env: process.env, timeout: 300_000, killSignal: 'SIGKILL' },
                (error, stdout, stderr) => {
                    if (error || stderr) {
                        reject(
                            ApiStatusCodes.createError(
                                ApiStatusCodes.STATUS_ERROR_GENERIC,
                                error?.killed && error.signal === 'SIGKILL'
                                    ? 'SSH command timed out!!'
                                    : error?.code === 255
                                      ? 'SSH Connection error!!'
                                      : stderr
                                        ? 'Error during setup: ' + stderr.trim()
                                        : 'SSH Running command failed!!'
                            )
                        )
                    } else {
                        resolve(stdout)
                    }
                }
            )
            // Keep the Swarm join token out of the local process arguments.
            child.stdin?.on('error', () => {}) // ssh can exit before reading stdin
            child.stdin?.end(command + '\n')
        })
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}
