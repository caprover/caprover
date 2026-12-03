import { execFileSync } from 'node:child_process'
import * as fs from 'fs-extra'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import * as tar from 'tar'
import ApiStatusCodes from '../src/api/ApiStatusCodes'
import ImageMaker from '../src/user/ImageMaker'
import CaptainConstants from '../src/utils/CaptainConstants'

describe('ImageMaker build context', () => {
    let root: string

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(tmpdir(), 'caprover-build-context-'))
        const files = [
            'Dockerfile',
            'index.js',
            'README.md',
            'CHANGELOG.md',
            '.git/config',
            'docs/keep.txt',
            'docs/other.txt',
            'src/notes.md',
        ]
        for (const file of files) {
            await fs.outputFile(path.join(root, 'source', file), file)
        }
    })

    afterEach(async () => {
        await fs.remove(root)
    })

    function source(...parts: string[]) {
        return path.join(root, 'source', ...parts)
    }

    // Lists the files in the archive, or with directories, the directories too.
    async function buildContextEntries(directories = false) {
        const imageMaker = new ImageMaker(
            {} as any,
            {} as any,
            'captain',
            {} as any
        )
        const tarFilePath = path.join(root, 'image.tar')
        await (imageMaker as any).convertContentOfDirectoryIntoTar(
            path.join(root, 'source'),
            tarFilePath
        )

        const entries: string[] = []
        await tar.t({
            file: tarFilePath,
            onReadEntry: (entry) => {
                const entryPath = entry.path
                    .replace(/^\.\//, '')
                    .replace(/\/$/, '')
                if (entry.type === 'File') entries.push(entryPath)
                if (directories && entry.type === 'Directory' && entryPath) {
                    entries.push(entryPath)
                }
            },
        })
        return entries.sort()
    }

    test('sends every file when there is no .dockerignore', async () => {
        expect(await buildContextEntries()).toEqual([
            '.git/config',
            'CHANGELOG.md',
            'Dockerfile',
            'README.md',
            'docs/keep.txt',
            'docs/other.txt',
            'index.js',
            'src/notes.md',
        ])
    })

    test('leaves out files matched by .dockerignore', async () => {
        await fs.outputFile(
            path.join(root, 'source', '.dockerignore'),
            [
                '# comment',
                '.git',
                '*.md',
                '!README.md',
                'docs',
                '!docs/keep.txt',
                'Dockerfile',
                '.dockerignore',
            ].join('\n')
        )

        // BuildKit reads the Dockerfile from the context, so it is always sent.
        expect(await buildContextEntries()).toEqual([
            'Dockerfile',
            'README.md',
            'docs/keep.txt',
            'index.js',
            'src/notes.md',
        ])
    })

    test('matches regular expression characters literally', async () => {
        const files = ['config(prod).json', 'a+b.txt', 'x{1}|y.txt', 'k(1).txt']
        for (const file of files) {
            await fs.outputFile(path.join(root, 'source', file), file)
        }
        await fs.outputFile(
            path.join(root, 'source', '.dockerignore'),
            ['config(prod).json', 'a+b.txt', 'x{1}|y.txt', 'k\\(1\\).txt'].join(
                '\n'
            )
        )

        expect(await buildContextEntries()).toEqual([
            '.dockerignore',
            '.git/config',
            'CHANGELOG.md',
            'Dockerfile',
            'README.md',
            'docs/keep.txt',
            'docs/other.txt',
            'index.js',
            'src/notes.md',
        ])
    })

    test('rejects an invalid pattern', async () => {
        await fs.outputFile(path.join(root, 'source', '.dockerignore'), '[')

        await expect(buildContextEntries()).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.BUILD_ERROR,
            message: expect.stringContaining('Invalid .dockerignore'),
        })
    })

    test('sends every file when .dockerignore has no patterns', async () => {
        await fs.outputFile(source('.dockerignore'), '# only a comment\n\n')

        expect(await buildContextEntries(true)).toEqual([
            '.dockerignore',
            '.git',
            '.git/config',
            'CHANGELOG.md',
            'Dockerfile',
            'README.md',
            'docs',
            'docs/keep.txt',
            'docs/other.txt',
            'index.js',
            'src',
            'src/notes.md',
        ])
    })

    test('walks excluded directories for wildcard exceptions', async () => {
        for (const file of [
            'frontend/package.json',
            'frontend/src/index.js',
            'frontend/src/nested/package.json',
            'src-a/index.js',
            'src-a/other.js',
            'node_modules/x/index.js',
        ]) {
            await fs.outputFile(source(file), file)
        }
        await fs.outputFile(
            source('.dockerignore'),
            ['*', '!**/package.json', '!src-*/index.js'].join('\n')
        )

        // Like BuildKit, an excluded directory is only sent for what it holds.
        expect(await buildContextEntries(true)).toEqual([
            'Dockerfile',
            'frontend',
            'frontend/package.json',
            'frontend/src',
            'frontend/src/nested',
            'frontend/src/nested/package.json',
            'src-a',
            'src-a/index.js',
        ])
    })

    test('uses Dockerfile.dockerignore instead of .dockerignore', async () => {
        await fs.outputFile(
            source('.dockerignore'),
            ['docs', '*.md'].join('\n')
        )
        await fs.outputFile(
            source('Dockerfile.dockerignore'),
            ['Dockerfile.dockerignore', '.git'].join('\n')
        )

        expect(await buildContextEntries()).toEqual([
            '.dockerignore',
            'CHANGELOG.md',
            'Dockerfile',
            'README.md',
            'docs/keep.txt',
            'docs/other.txt',
            'index.js',
            'src/notes.md',
        ])
    })

    test('uses only .dockerignore with the legacy builder', async () => {
        const buildVersion = CaptainConstants.configs.defaultDockerBuildVersion
        CaptainConstants.configs.defaultDockerBuildVersion = '1'
        try {
            await fs.outputFile(
                source('.dockerignore'),
                ['docs', '*.dockerignore'].join('\n')
            )
            await fs.outputFile(source('Dockerfile.dockerignore'), '.git')

            expect(await buildContextEntries()).toEqual([
                '.dockerignore',
                '.git/config',
                'CHANGELOG.md',
                'Dockerfile',
                'README.md',
                'index.js',
                'src/notes.md',
            ])
        } finally {
            CaptainConstants.configs.defaultDockerBuildVersion = buildVersion
        }
    })

    test('reads CRLF lines and matches case-sensitively', async () => {
        await fs.outputFile(source('readme.md'), 'readme.md')
        await fs.outputFile(
            source('.dockerignore'),
            '\uFEFF# comment\r\n.git\r\nREADME.md\r\n**.MD\r\n'
        )

        expect(await buildContextEntries()).toEqual([
            '.dockerignore',
            'CHANGELOG.md',
            'Dockerfile',
            'docs/keep.txt',
            'docs/other.txt',
            'index.js',
            'readme.md',
            'src/notes.md',
        ])
    })

    test('writes a linked Dockerfile as a file, so an ignored target is not needed', async () => {
        await fs.remove(source('Dockerfile'))
        await fs.outputFile(source('build/image.Dockerfile'), 'FROM busybox')
        await fs.symlink('build/image.Dockerfile', source('Dockerfile'))
        await fs.outputFile(source('.dockerignore'), 'build')

        const imageMaker = new ImageMaker(
            {} as any,
            {} as any,
            'captain',
            {} as any
        )
        await (imageMaker as any).convertCaptainDefinitionToDockerfile(
            { schemaVersion: 2, dockerfilePath: './Dockerfile' },
            source()
        )

        expect((await fs.lstat(source('Dockerfile'))).isFile()).toBe(true)
        expect(await fs.readFile(source('Dockerfile'), 'utf8')).toBe(
            'FROM busybox'
        )
        expect(
            await fs.readFile(source('build/image.Dockerfile'), 'utf8')
        ).toBe('FROM busybox')
        // Only regular files are listed, so the Dockerfile is not a link.
        expect(await buildContextEntries()).toEqual([
            '.dockerignore',
            '.git/config',
            'CHANGELOG.md',
            'Dockerfile',
            'README.md',
            'docs/keep.txt',
            'docs/other.txt',
            'index.js',
            'src/notes.md',
        ])
    })

    test('excludes names that are properties of Object.prototype', async () => {
        for (const file of ['constructor', '__proto__', 'toString']) {
            await fs.outputFile(source(file), file)
        }
        await fs.outputFile(source('.dockerignore'), '*')

        expect(await buildContextEntries()).toEqual(['Dockerfile'])
    })

    test('sends a file whose name starts with @ as a file', async () => {
        await fs.outputFile(source('@notes.txt'), '@notes.txt')
        await fs.outputFile(source('.dockerignore'), '*.md')

        expect(await buildContextEntries()).toEqual([
            '.dockerignore',
            '.git/config',
            '@notes.txt',
            'Dockerfile',
            'docs/keep.txt',
            'docs/other.txt',
            'index.js',
            'src/notes.md',
        ])
    })

    test('follows a link to an ignore file inside the context', async () => {
        await fs.outputFile(source('config/dockerignore'), 'docs')
        await fs.symlink('config/dockerignore', source('.dockerignore'))

        expect(await buildContextEntries()).toEqual(
            expect.not.arrayContaining(['docs/keep.txt'])
        )
    })

    test.each([
        ['a link out of the context', 'link outside'],
        ['a dangling link', 'dangling'],
        ['a directory', 'directory'],
        ['a named pipe', 'fifo'],
    ])('rejects an ignore file that is %s', async (_, kind) => {
        const ignorePath = source('.dockerignore')
        if (kind === 'link outside') {
            await fs.outputFile(path.join(root, 'outside'), 'docs')
            await fs.symlink(path.join(root, 'outside'), ignorePath)
        } else if (kind === 'dangling') {
            await fs.symlink('missing', ignorePath)
        } else if (kind === 'directory') {
            await fs.ensureDir(ignorePath)
        } else {
            execFileSync('mkfifo', [ignorePath])
        }

        await expect(buildContextEntries()).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.BUILD_ERROR,
            message:
                '.dockerignore must be a regular file inside the build context',
        })
    })

    test('rejects an ignore file larger than 64 KiB', async () => {
        await fs.outputFile(
            source('.dockerignore'),
            `${'x'.repeat(64 * 1024)}\n`
        )

        await expect(buildContextEntries()).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.BUILD_ERROR,
            message: '.dockerignore is larger than 65536 bytes',
        })
    })

    test('rejects patterns that are too complex to match', async () => {
        await fs.outputFile(source('a'.repeat(200)), 'a')
        const pattern = `${'*a'.repeat(30)}*b`
        await fs.outputFile(
            source('.dockerignore'),
            Array(1000).fill(pattern).join('\n')
        )

        await expect(buildContextEntries()).rejects.toMatchObject({
            captainErrorType: ApiStatusCodes.BUILD_ERROR,
            message: expect.stringContaining('too complex'),
        })
    })
})
