import fs = require('node:fs')
import path = require('node:path')
import Logger from '../utils/Logger'

const CLEANUP_DELAY = 10 * 60 * 1000

function copyPrivateFile(sourcePath: string, destinationPath: string) {
    const source = fs.openSync(sourcePath, 'r')
    try {
        const destination = fs.openSync(destinationPath, 'wx', 0o600)
        try {
            const buffer = Buffer.alloc(64 * 1024)
            let bytesRead: number
            while ((bytesRead = fs.readSync(source, buffer)) > 0) {
                let offset = 0
                while (offset < bytesRead) {
                    const written = fs.writeSync(
                        destination,
                        buffer,
                        offset,
                        bytesRead - offset
                    )
                    if (written === 0) {
                        throw new Error('Incomplete backup write')
                    }
                    offset += written
                }
            }
        } finally {
            fs.closeSync(destination)
        }
    } finally {
        fs.closeSync(source)
    }
}

// Preserve the first snapshot across failed startups. The temporary path is
// fixed too, so even a crash during copying cannot accumulate backup files.
export function prepareStartupConfigBackup(
    configPath: string,
    backupPath: string
): (() => void) | undefined {
    try {
        if (!fs.existsSync(configPath)) {
            return
        }

        // Only trust paths in a directory controlled by the Captain process.
        const directory = fs.lstatSync(path.dirname(backupPath))
        if (
            !directory.isDirectory() ||
            directory.uid !== process.geteuid!() ||
            (directory.mode & 0o022) !== 0
        ) {
            throw new Error('Unsafe startup config backup directory')
        }

        const tempPath = backupPath + '.tmp'
        fs.rmSync(tempPath, { force: true })

        if (!fs.lstatSync(backupPath, { throwIfNoEntry: false })) {
            try {
                copyPrivateFile(configPath, tempPath)
                // Publish the complete copy atomically without overwriting an
                // existing recovery file.
                fs.linkSync(tempPath, backupPath)
            } finally {
                fs.rmSync(tempPath, { force: true })
            }
        }

        const snapshot = fs.lstatSync(backupPath)
        if (
            !snapshot.isFile() ||
            snapshot.uid !== process.geteuid!() ||
            (snapshot.mode & 0o077) !== 0
        ) {
            throw new Error('Unsafe existing startup config backup')
        }

        // The caller starts the timer only after Captain is initialized.
        return function () {
            setTimeout(function () {
                try {
                    const current = fs.lstatSync(backupPath, {
                        throwIfNoEntry: false,
                    })
                    if (
                        current?.isFile() &&
                        current.dev === snapshot.dev &&
                        current.ino === snapshot.ino &&
                        current.size === snapshot.size &&
                        current.mtimeMs === snapshot.mtimeMs
                    ) {
                        fs.unlinkSync(backupPath)
                    }
                } catch (error) {
                    Logger.e(error, 'Unable to remove startup config backup')
                }
            }, CLEANUP_DELAY).unref()
        }
    } catch (error) {
        Logger.e(error, 'Unable to create startup config backup')
    }
}
