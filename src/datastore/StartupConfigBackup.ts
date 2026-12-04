import fs = require('node:fs')
import Logger from '../utils/Logger'

const CLEANUP_DELAY = 10 * 60 * 1000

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

        const tempPath = backupPath + '.tmp'
        fs.rmSync(tempPath, { force: true })

        if (!fs.lstatSync(backupPath, { throwIfNoEntry: false })) {
            try {
                fs.writeFileSync(tempPath, fs.readFileSync(configPath), {
                    flag: 'wx',
                    mode: 0o600,
                })
                // Publish the complete copy atomically without overwriting an
                // existing recovery file.
                fs.linkSync(tempPath, backupPath)
            } finally {
                fs.rmSync(tempPath, { force: true })
            }
        }

        const snapshot = fs.lstatSync(backupPath)
        if (!snapshot.isFile()) {
            return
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
