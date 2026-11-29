import DockerIgnore from '../src/utils/DockerIgnore'

// Matches a path the way a walk does: each parent directory first, passing
// its result down, like the tests of MatchesUsingParentResults in
// moby/patternmatcher.
function matches(patterns: string[], file: string) {
    const dockerIgnore = DockerIgnore.parse(patterns.join('\n'))
    const slash = file.lastIndexOf('/')
    const parent = slash < 0 ? '.' : file.substring(0, slash) || '/'

    let parentMatches: boolean[] | undefined
    if (parent !== '.') {
        const parts = parent.split('/')
        for (let i = 0; i < parts.length; i++) {
            parentMatches = dockerIgnore.matches(
                parts.slice(0, i + 1).join('/') || '/',
                parentMatches
            ).patternMatches
        }
    }
    return dockerIgnore.matches(file, parentMatches).matched
}

describe('DockerIgnore', () => {
    // TestMatches in moby/patternmatcher
    test.each([
        ['**', 'file', true],
        ['**', 'dir/file', true],
        ['**/', 'dir/file', true],
        ['**/**', 'dir/file', true],
        ['dir/**', 'dir/file', true],
        ['dir/**', 'dir/dir2/file', true],
        ['**/dir', 'dir', true],
        ['**/dir', 'dir/file', true],
        ['**/dir2/*', 'dir/dir2/file', true],
        ['**/dir2/**', 'dir/dir2/dir3/file', true],
        ['**file', 'file', true],
        ['**file', 'dir/file', true],
        ['**/file', 'dir/file', true],
        ['**file', 'dir/dir/file', true],
        ['**/file', 'dir/dir/file', true],
        ['**/file*', 'dir/dir/file', true],
        ['**/file*', 'dir/dir/file.txt', true],
        ['**/file*txt', 'dir/dir/file.txt', true],
        ['**/file*.txt', 'dir/dir/file.txt', true],
        ['**/file*.txt*', 'dir/dir/file.txt', true],
        ['**/**/*.txt', 'dir/dir/file.txt', true],
        ['**/**/*.txt2', 'dir/dir/file.txt', false],
        ['**/*.txt', 'file.txt', true],
        ['**/**/*.txt', 'file.txt', true],
        ['a**/*.txt', 'a/file.txt', true],
        ['a**/*.txt', 'a/dir/file.txt', true],
        ['a**/*.txt', 'a/dir/dir/file.txt', true],
        ['a/*.txt', 'a/dir/file.txt', false],
        ['a/*.txt', 'a/file.txt', true],
        ['a/*.txt**', 'a/file.txt', true],
        ['a[b-d]e', 'ae', false],
        ['a[b-d]e', 'ace', true],
        ['a[b-d]e', 'aae', false],
        ['a[^b-d]e', 'aze', true],
        ['.*', '.foo', true],
        ['.*', 'foo', false],
        ['abc.def', 'abcdef', false],
        ['abc.def', 'abc.def', true],
        ['abc.def', 'abcZdef', false],
        ['abc?def', 'abcZdef', true],
        ['abc?def', 'abcdef', false],
        ['a\\\\', 'a\\', true],
        ['**/foo/bar', 'foo/bar', true],
        ['**/foo/bar', 'dir/foo/bar', true],
        ['**/foo/bar', 'dir/dir2/foo/bar', true],
        ['abc/**', 'abc', false],
        ['abc/**', 'abc/def', true],
        ['abc/**', 'abc/def/ghi', true],
        ['**/.foo', '.foo', true],
        ['**/.foo', 'bar.foo', false],
        ['a(b)c/def', 'a(b)c/def', true],
        ['a(b)c/def', 'a(b)c/xyz', false],
        ['a.|)$(}+{bc', 'a.|)$(}+{bc', true],
        [
            'dist/proxy.py-2.4.0rc3.dev36+g08acad9-py3-none-any.whl',
            'dist/proxy.py-2.4.0rc3.dev36+g08acad9-py3-none-any.whl',
            true,
        ],
        [
            'dist/*.whl',
            'dist/proxy.py-2.4.0rc3.dev36+g08acad9-py3-none-any.whl',
            true,
        ],
        ['a\\*b', 'a*b', true],
        // TestMatch in moby/patternmatcher, from Go's filepath.Match tests
        ['abc', 'abc', true],
        ['*', 'abc', true],
        ['*c', 'abc', true],
        ['a*', 'a', true],
        ['a*', 'abc', true],
        ['a*', 'ab/c', true],
        ['a*/b', 'abc/b', true],
        ['a*/b', 'a/c/b', false],
        ['a*b*c*d*e*/f', 'axbxcxdxe/f', true],
        ['a*b*c*d*e*/f', 'axbxcxdxexxx/f', true],
        ['a*b*c*d*e*/f', 'axbxcxdxe/xxx/f', false],
        ['a*b*c*d*e*/f', 'axbxcxdxexxx/fff', false],
        ['a*b?c*x', 'abxbbxdbxebxczzx', true],
        ['a*b?c*x', 'abxbbxdbxebxczzy', false],
        ['ab[c]', 'abc', true],
        ['ab[b-d]', 'abc', true],
        ['ab[e-g]', 'abc', false],
        ['ab[^c]', 'abc', false],
        ['ab[^b-d]', 'abc', false],
        ['ab[^e-g]', 'abc', true],
        ['a\\*b', 'ab', false],
        ['a?b', 'a☺b', true],
        ['a[^a]b', 'a☺b', true],
        ['a???b', 'a☺b', false],
        ['a[^a][^a][^a]b', 'a☺b', false],
        ['[a-ζ]*', 'α', true],
        ['*[a-ζ]', 'A', false],
        ['a?b', 'a/b', false],
        ['a*b', 'a/b', false],
        ['[\\]a]', ']', true],
        ['[\\-]', '-', true],
        ['[x\\-]', 'x', true],
        ['[x\\-]', '-', true],
        ['[x\\-]', 'z', false],
        ['[\\-x]', 'x', true],
        ['[\\-x]', '-', true],
        ['[\\-x]', 'a', false],
        ['*x', 'xxx', true],
        // review findings on caprover/caprover#2564
        ['**.pem', 'private.pem', true],
        ['**.pem', 'keys/private.pem', true],
        ['^secret', '^secret', true],
        ['^secret', 'secret', false],
        ['config(prod).json', 'config(prod).json', true],
        ['*.MD', 'README.md', false],
        ['*', 'constructor', true],
        ['*', '__proto__', true],
        ['*', 'toString', true],
        // a character class can match /, and ** does not cross a line break,
        // as in the regular expressions that Docker builds
        ['a[^x]b', 'a/b', true],
        ['**/x*', 'ab/x', true],
        ['**/x*', 'a\nb/x', false],
        // a range may start and end with the same character
        ['[a-a]', 'a', true],
    ])('pattern %j and path %j match: %j', (pattern, file, expected) => {
        expect(matches([pattern], file)).toBe(expected)
    })

    test.each([
        [['**', '!util/docker/web'], 'util/docker/web/foo', false],
        [
            ['**', '!util/docker/web', 'util/docker/web/foo'],
            'util/docker/web/foo',
            true,
        ],
        [['**', '!dist/*.whl'], 'dist/proxy.whl', false],
        [['docs', '!docs/keep.txt'], 'docs/keep.txt', false],
        [['docs', '!docs/keep.txt'], 'docs/other.txt', true],
        [['*', '!**/package.json'], 'frontend/src/package.json', false],
        [['*', '!**/package.json'], 'frontend/src/index.js', true],
    ])('patterns %j and path %j match: %j', (patterns, file, expected) => {
        expect(matches(patterns, file)).toBe(expected)
    })

    test.each([
        '[]a]',
        '[-]',
        '[x-]',
        '[-x]',
        '\\',
        '[a-b-c]',
        // Docker rejects a range that ends below its start
        '[z-a]',
        '[^z-a]',
        '[',
        '[^',
        '[^bc',
        'a[',
        '!',
        '! ',
        'ok\n!',
    ])('rejects %j', (content) => {
        expect(() => DockerIgnore.parse(content)).toThrow()
    })

    test('reads the file like Docker', () => {
        // TestReadAll in moby/patternmatcher/ignorefile, plus a byte order
        // mark, CRLF line ends and a comment that only starts after a space
        const dockerIgnore = DockerIgnore.parse(
            [
                '\uFEFF# comment after a byte order mark',
                'test1\r',
                '/test2',
                '/a/file/here',
                '',
                'lastfile',
                '# this is a comment',
                ' # not a comment',
                '! /inverted/abs/path',
                'dir/../other/./x/',
            ].join('\n')
        )

        for (const file of [
            'test1',
            'test2',
            'a/file/here',
            'lastfile',
            '# not a comment',
            'other/x',
        ]) {
            expect(dockerIgnore.matches(file).matched).toBe(true)
        }
        for (const file of [
            '# comment after a byte order mark',
            '\uFEFF# comment after a byte order mark',
            'test1\r',
            '/test2',
            'dir/../other/./x/',
        ]) {
            expect(dockerIgnore.matches(file).matched).toBe(false)
        }
    })

    test('matches in time linear in the pattern and the path', () => {
        // A backtracking regular expression for this pattern, such as
        // ^[^/]*a[^/]*a...[^/]*b$, takes exponential time on a run of a.
        const pattern = `${'*a'.repeat(30)}*b`
        const file = 'a'.repeat(4000)

        let started = Date.now()
        expect(matches([pattern], file)).toBe(false)
        expect(Date.now() - started).toBeLessThan(1000)

        // A file of such patterns stops at the work limit for one path.
        const patterns = Array(Math.floor((64 * 1024) / (pattern.length + 1)))
            .fill(pattern)
            .join('\n')
        started = Date.now()
        expect(() => DockerIgnore.parse(patterns).matches(file)).toThrow(
            'too complex'
        )
        expect(Date.now() - started).toBeLessThan(1000)

        // Each range of a class counts toward the limit.
        const ranges = Array.from({ length: 20000 }, function (_, i) {
            const char = String.fromCodePoint(0x4e00 + i)
            return `${char}-${char}`
        }).join('')
        started = Date.now()
        expect(() => matches([`*[${ranges}]`], file)).toThrow('too complex')
        expect(Date.now() - started).toBeLessThan(1000)
    })
})
