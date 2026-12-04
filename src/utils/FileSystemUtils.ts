import fs = require('fs-extra')
import path = require('path')

export async function ensurePrivateDirectory(directory: string): Promise<void> {
    await fs.ensureDir(directory, { mode: 0o700 })
    const stats = await fs.lstat(directory)
    if (!stats.isDirectory()) {
        throw new Error('Expected a directory')
    }

    const uid = process.getuid?.()
    const gid = process.getgid?.()
    if (uid !== undefined && gid !== undefined && stats.uid !== uid) {
        await fs.chown(directory, uid, gid)
    }

    await fs.chmod(directory, 0o700)
}

export function resolveBuildPath(root: string, filePath: string): string {
    const rootPath = path.resolve(root)
    const candidate = path.resolve(filePath)

    function assertContained(directory: string, target: string) {
        const relative = path.relative(directory, target)
        if (
            relative === '..' ||
            relative.startsWith('..' + path.sep) ||
            path.isAbsolute(relative)
        ) {
            throw new Error('File path is outside the build directory')
        }
    }

    assertContained(rootPath, candidate)
    const realRoot = fs.realpathSync(rootPath)

    // Resolve existing ancestors even when the requested file does not exist.
    function resolveExistingAncestor(target: string): string {
        if (fs.lstatSync(target, { throwIfNoEntry: false })) {
            return fs.realpathSync(target)
        }

        return path.join(
            resolveExistingAncestor(path.dirname(target)),
            path.basename(target)
        )
    }

    const resolved = resolveExistingAncestor(candidate)
    assertContained(realRoot, resolved)
    return resolved
}

export async function writeBuildFile(
    root: string,
    filePath: string,
    content: string
): Promise<void> {
    const resolved = resolveBuildPath(root, filePath)
    const stats = fs.lstatSync(resolved, { throwIfNoEntry: false })
    if (stats && (!stats.isFile() || stats.nlink > 1)) {
        throw new Error('Expected an independent regular file')
    }

    await fs.outputFile(resolved, content)
}
