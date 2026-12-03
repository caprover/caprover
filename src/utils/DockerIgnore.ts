import * as fs from 'fs-extra'
import * as path from 'path'

// Reads .dockerignore files and selects the build context the way Docker does:
// the file is parsed like moby/patternmatcher/ignorefile, paths are matched like
// moby/patternmatcher, and the context is walked like BuildKit's walker in
// tonistiigi/fsutil (filter.go).
//
// Docker compiles most patterns to Go regular expressions, which run in linear
// time. JavaScript regular expressions backtrack, so the patterns are matched
// here without them, in time linear in the length of the pattern and the path.
//
// Where Docker leaks Go regular expression syntax into a pattern (an escaped
// letter such as \d, a * or ? inside [ ], or [:alpha:]), the character is read
// as filepath.Match documents it instead.

// Ignore files are a few KB. The limit also bounds the work for each path.
const MAX_IGNORE_FILE_SIZE = 64 * 1024

// The most automaton steps that matching one path may take. Real ignore files
// take a few thousand. It keeps a path from holding the event loop for long.
const MAX_STEPS_PER_PATH = 2_000_000

// How long the context walk may run before it gives the event loop a turn.
const YIELD_INTERVAL_MS = 10

const SLASH = 0x2f
const NEW_LINE = 0x0a

// Go's unicode.IsSpace, used by strings.TrimSpace.
const GO_SPACES = new Set(
    Array.from(
        '\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000'
    )
)

// Characters that make BuildKit walk every excluded directory when they are in
// an exception, because the exception can then match below any directory.
const PATTERN_CHARS = Array.from('*[]?^\\')

// Characters that Docker escapes before it builds the regular expression.
const LITERAL_CHARS = Array.from('.+()|{}$')

type Token =
    | { kind: 'char'; char: number }
    // ? is [^/]
    | { kind: 'notSlash' }
    // * is [^/]*
    | { kind: 'notSlashRun' }
    // [...] is a character class, which can also match /
    | { kind: 'class'; negated: boolean; ranges: [number, number][] }
    // ^ is a regular expression anchor once the pattern is matched as one
    | { kind: 'start' }
    // ** before more of the pattern is (.*/)?
    | { kind: 'anyDirectories' }
    // ** at the end of the pattern is .*
    | { kind: 'anyRest' }

type MatchType = 'exact' | 'prefix' | 'suffix' | 'tokens'

interface DockerIgnorePattern {
    pattern: string
    exclusion: boolean
    matchType: MatchType
    tokens: Token[]
    // reused between paths, since matching is synchronous
    scratch?: {
        seen: Int32Array
        current: Int32Array
        next: Int32Array
        stack: Int32Array
    }
}

interface Budget {
    steps: number
    file: string
}

export interface DockerIgnoreMatch {
    matched: boolean
    // For each pattern, whether it matched the path or one of its parents.
    patternMatches: boolean[]
}

function badPattern(pattern: string): Error {
    return new Error(`syntax error in pattern: ${pattern}`)
}

function tooComplex(budget: Budget): Error {
    return new Error(
        `the patterns are too complex to match ${JSON.stringify(budget.file)}`
    )
}

function trimSpace(value: string) {
    const chars = Array.from(value)
    let start = 0
    let end = chars.length
    while (start < end && GO_SPACES.has(chars[start])) start++
    while (end > start && GO_SPACES.has(chars[end - 1])) end--
    return chars.slice(start, end).join('')
}

// Go's filepath.Clean on Linux.
function cleanPath(value: string) {
    if (value === '') return '.'
    const rooted = value.startsWith('/')
    const parts: string[] = []
    for (const part of value.split('/')) {
        if (part === '' || part === '.') continue
        if (part !== '..') {
            parts.push(part)
        } else if (parts.length > 0 && parts[parts.length - 1] !== '..') {
            parts.pop()
        } else if (!rooted) {
            parts.push('..')
        }
    }
    const joined = parts.join('/')
    return rooted ? `/${joined}` : joined || '.'
}

// Reads one character of a [ ] class, like getEsc in Go's filepath.Match.
function readClassChar(pattern: string, chars: string[], index: number) {
    if (index >= chars.length || chars[index] === '-' || chars[index] === ']') {
        throw badPattern(pattern)
    }
    if (chars[index] === '\\') {
        index++
        if (index >= chars.length) throw badPattern(pattern)
    }
    const char = chars[index].codePointAt(0) as number
    index++
    if (index >= chars.length) throw badPattern(pattern)
    return { char, index }
}

// Reads a [ ] class that starts after the [ at index, with the syntax
// that Go's filepath.Match accepts.
function readClass(pattern: string, chars: string[], index: number) {
    let negated = false
    if (chars[index] === '^') {
        negated = true
        index++
    }
    const ranges: [number, number][] = []
    for (;;) {
        if (chars[index] === ']' && ranges.length > 0) {
            index++
            break
        }
        const low = readClassChar(pattern, chars, index)
        let high = low
        if (chars[low.index] === '-') {
            high = readClassChar(pattern, chars, low.index + 1)
            // Docker rejects a range that ends below its start
            if (high.char < low.char) throw badPattern(pattern)
        }
        ranges.push([low.char, high.char])
        index = high.index
    }
    return {
        token: { kind: 'class', negated, ranges } as Token,
        index,
    }
}

// Docker checks the syntax with filepath.Match before it compiles a pattern.
function checkSyntax(pattern: string) {
    const chars = Array.from(pattern)
    let index = 0
    while (index < chars.length) {
        const char = chars[index++]
        if (char === '\\') {
            if (index >= chars.length) throw badPattern(pattern)
            index++
        } else if (char === '[') {
            index = readClass(pattern, chars, index).index
        }
    }
}

// Follows Pattern.compile in moby/patternmatcher. A pattern without wildcards
// is compared as a string, also with the characters that a regular expression
// would treat specially.
function compile(pattern: string, exclusion: boolean): DockerIgnorePattern {
    const chars = Array.from(pattern)
    const tokens: Token[] = []
    let matchType: MatchType = 'exact'
    let index = 0

    for (let step = 0; index < chars.length; step++) {
        const char = chars[index++]

        if (char === '*') {
            if (chars[index] === '*') {
                index++
                // **/ is read as **
                if (chars[index] === '/') index++

                if (index >= chars.length) {
                    if (matchType === 'exact') {
                        matchType = 'prefix'
                    } else {
                        tokens.push({ kind: 'anyRest' })
                        matchType = 'tokens'
                    }
                } else {
                    tokens.push({ kind: 'anyDirectories' })
                    matchType = 'tokens'
                }

                if (step === 0) matchType = 'suffix'
            } else {
                tokens.push({ kind: 'notSlashRun' })
                matchType = 'tokens'
            }
        } else if (char === '?') {
            tokens.push({ kind: 'notSlash' })
            matchType = 'tokens'
        } else if (LITERAL_CHARS.includes(char)) {
            tokens.push({ kind: 'char', char: char.codePointAt(0) as number })
        } else if (char === '\\') {
            // The syntax check rejects a trailing \
            tokens.push({
                kind: 'char',
                char: chars[index++].codePointAt(0) as number,
            })
            matchType = 'tokens'
        } else if (char === '[') {
            const result = readClass(pattern, chars, index)
            tokens.push(result.token)
            index = result.index
            matchType = 'tokens'
        } else if (char === ']') {
            tokens.push({ kind: 'char', char: char.codePointAt(0) as number })
            matchType = 'tokens'
        } else if (char === '^') {
            tokens.push({ kind: 'start' })
        } else {
            tokens.push({ kind: 'char', char: char.codePointAt(0) as number })
        }
    }

    return { pattern, exclusion, matchType, tokens }
}

function classMatches(token: Token & { kind: 'class' }, char: number) {
    const inRange = token.ranges.some(
        (range) => range[0] <= char && char <= range[1]
    )
    return inRange !== token.negated
}

// Runs the tokens as a nondeterministic automaton over the code points of the
// path, keeping every reachable state at once, so each character costs at most
// twice the number of tokens. budget.steps is lowered by the work done.
function tokensMatch(
    pattern: DockerIgnorePattern,
    text: number[],
    budget: Budget
) {
    const tokens = pattern.tokens
    const end = tokens.length
    // State i is "before token i". State end + 1 + i is "inside the ** of
    // token i", which has read some characters and waits for a /.
    const size = 2 * end + 1
    if (!pattern.scratch || pattern.scratch.seen.length !== size) {
        pattern.scratch = {
            seen: new Int32Array(size),
            current: new Int32Array(size),
            next: new Int32Array(size),
            stack: new Int32Array(size),
        }
    }
    const { seen, stack } = pattern.scratch
    let { current, next } = pattern.scratch
    seen.fill(-1)
    let generation = 0
    let nextCount = 0

    // Adds a state and the states it reaches without reading a character.
    function add(state: number, atStart: boolean) {
        if (seen[state] === generation) return
        seen[state] = generation
        let stackCount = 0
        stack[stackCount++] = state
        while (stackCount > 0) {
            const reached = stack[--stackCount]
            next[nextCount++] = reached
            if (reached >= end) continue

            const token = tokens[reached]
            let skipTo = -1
            if (token.kind === 'notSlashRun' || token.kind === 'anyRest') {
                skipTo = reached + 1
            } else if (token.kind === 'anyDirectories') {
                skipTo = reached + 1
                const inside = end + 1 + reached
                if (seen[inside] !== generation) {
                    seen[inside] = generation
                    stack[stackCount++] = inside
                }
            } else if (token.kind === 'start' && atStart) {
                skipTo = reached + 1
            }
            if (skipTo >= 0 && seen[skipTo] !== generation) {
                seen[skipTo] = generation
                stack[stackCount++] = skipTo
            }
        }
    }

    add(0, true)
    ;[current, next] = [next, current]
    let currentCount = nextCount

    for (const char of text) {
        budget.steps -= currentCount
        if (budget.steps < 0) throw tooComplex(budget)

        generation++
        nextCount = 0
        for (let i = 0; i < currentCount; i++) {
            const state = current[i]
            if (state > end) {
                if (char !== NEW_LINE) add(state, false)
                if (char === SLASH) add(state - end, false)
                continue
            }
            if (state === end) continue

            const token = tokens[state]
            if (token.kind === 'char') {
                if (char === token.char) add(state + 1, false)
            } else if (token.kind === 'notSlash') {
                if (char !== SLASH) add(state + 1, false)
            } else if (token.kind === 'notSlashRun') {
                if (char !== SLASH) add(state, false)
            } else if (token.kind === 'anyRest') {
                if (char !== NEW_LINE) add(state, false)
            } else if (token.kind === 'class') {
                // A class can hold many ranges, and each one is compared.
                budget.steps -= token.ranges.length
                if (budget.steps < 0) throw tooComplex(budget)
                if (classMatches(token, char)) add(state + 1, false)
            }
        }
        if (nextCount === 0) return false
        ;[current, next] = [next, current]
        currentCount = nextCount
    }

    for (let i = 0; i < currentCount; i++) {
        if (current[i] === end) return true
    }
    return false
}

function patternMatches(
    pattern: DockerIgnorePattern,
    file: string,
    text: number[],
    budget: Budget
) {
    switch (pattern.matchType) {
        case 'exact':
            return file === pattern.pattern
        case 'prefix':
            // without the trailing **
            return file.startsWith(pattern.pattern.slice(0, -2))
        case 'suffix': {
            // without the leading **
            const suffix = pattern.pattern.slice(2)
            // **/foo also matches foo
            return (
                file.endsWith(suffix) ||
                (suffix.startsWith('/') && file === suffix.slice(1))
            )
        }
        case 'tokens':
            return tokensMatch(pattern, text, budget)
    }
}

function withoutTrailingGlob(pattern: string) {
    let result = pattern
    if (result.endsWith('/**')) result = result.slice(0, -3)
    if (result.endsWith('/*')) result = result.slice(0, -2)
    return result
}

function giveEventLoopATurn() {
    return new Promise<void>(function (resolve) {
        setImmediate(resolve)
    })
}

// Reads an ignore file without leaving the context, following a symbolic link
// only to a file inside it, without blocking on special files, and without
// reading more than MAX_IGNORE_FILE_SIZE. Resolves to undefined when the file
// does not exist.
function readIgnoreFile(contextDirectory: string, fileName: string) {
    const filePath = path.join(contextDirectory, fileName)
    const notAFile = new Error(
        `${fileName} must be a regular file inside the build context`
    )

    return Promise.resolve()
        .then(function () {
            return fs.lstat(filePath)
        })
        .then(
            function (stat) {
                if (!stat.isSymbolicLink()) return filePath

                return Promise.all([
                    fs.realpath(filePath),
                    fs.realpath(contextDirectory),
                ]).then(
                    function ([target, root]) {
                        const relative = path.relative(root, target)
                        if (
                            relative === '' ||
                            relative === '..' ||
                            relative.startsWith(`..${path.sep}`) ||
                            path.isAbsolute(relative)
                        ) {
                            throw notAFile
                        }
                        return target
                    },
                    function () {
                        // a dangling link, or a loop
                        throw notAFile
                    }
                )
            },
            function (error: NodeJS.ErrnoException) {
                if (error.code === 'ENOENT') return undefined
                throw error
            }
        )
        .then(function (realPath) {
            if (realPath === undefined) return undefined

            return fs
                .open(
                    realPath,
                    fs.constants.O_RDONLY |
                        fs.constants.O_NONBLOCK |
                        fs.constants.O_NOFOLLOW
                )
                .then(function (fd) {
                    const buffer = Buffer.alloc(MAX_IGNORE_FILE_SIZE + 1)
                    let length = 0

                    function readMore(): Promise<void> {
                        return fs
                            .read(
                                fd,
                                buffer,
                                length,
                                buffer.length - length,
                                length
                            )
                            .then(function ({ bytesRead }) {
                                length += bytesRead
                                if (bytesRead > 0 && length < buffer.length) {
                                    return readMore()
                                }
                            })
                    }

                    return fs
                        .fstat(fd)
                        .then(function (stat) {
                            if (!stat.isFile()) throw notAFile
                            if (stat.size > MAX_IGNORE_FILE_SIZE) {
                                throw new Error(
                                    `${fileName} is larger than ${MAX_IGNORE_FILE_SIZE} bytes`
                                )
                            }
                            return readMore()
                        })
                        .then(function () {
                            if (length > MAX_IGNORE_FILE_SIZE) {
                                throw new Error(
                                    `${fileName} is larger than ${MAX_IGNORE_FILE_SIZE} bytes`
                                )
                            }
                            return buffer.toString('utf8', 0, length)
                        })
                        .finally(function () {
                            return fs.close(fd)
                        })
                })
        })
}

export default class DockerIgnore {
    private readonly patterns: DockerIgnorePattern[]
    private readonly exceptions: string[]
    // BuildKit only skips an excluded directory when every exception is a
    // literal path, which can be compared with the directory's path.
    private readonly literalExceptions: boolean

    private constructor(patterns: DockerIgnorePattern[]) {
        this.patterns = patterns
        this.exceptions = patterns
            .filter((pattern) => pattern.exclusion)
            .map((pattern) => withoutTrailingGlob(pattern.pattern))
        this.literalExceptions = this.exceptions.every(
            (exception) =>
                !PATTERN_CHARS.some((char) => exception.includes(char))
        )
    }

    // Reads the first of the ignore files that exists. Resolves to undefined
    // when none exists or the file has no patterns.
    static read(
        contextDirectory: string,
        fileNames: string[]
    ): Promise<DockerIgnore | undefined> {
        function readFrom(index: number): Promise<DockerIgnore | undefined> {
            if (index >= fileNames.length) return Promise.resolve(undefined)

            const fileName = fileNames[index]
            return readIgnoreFile(contextDirectory, fileName).then(
                function (content) {
                    if (content === undefined) return readFrom(index + 1)

                    let dockerIgnore: DockerIgnore
                    try {
                        dockerIgnore = DockerIgnore.parse(content)
                    } catch (error) {
                        throw new Error(
                            `Invalid ${fileName}: ${(error as Error).message}`,
                            { cause: error }
                        )
                    }
                    return dockerIgnore.patterns.length > 0
                        ? dockerIgnore
                        : undefined
                }
            )
        }

        return readFrom(0)
    }

    // Parses an ignore file like ignorefile.ReadAll, then the patterns like
    // patternmatcher.New, which also rejects invalid patterns.
    static parse(content: string) {
        const lines: string[] = []
        content.split('\n').forEach(function (rawLine, index) {
            let line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
            if (index === 0 && line.startsWith('\uFEFF')) line = line.slice(1)
            if (line.startsWith('#')) return

            line = trimSpace(line)
            if (line === '') return

            const exclusion = line.startsWith('!')
            if (exclusion) line = trimSpace(line.slice(1))
            if (line.length > 0) {
                line = cleanPath(line)
                if (line.length > 1 && line.startsWith('/')) {
                    line = line.slice(1)
                }
            }
            lines.push(exclusion ? `!${line}` : line)
        })

        const patterns: DockerIgnorePattern[] = []
        for (const line of lines) {
            let pattern = cleanPath(trimSpace(line))
            let exclusion = false
            if (pattern.startsWith('!')) {
                if (pattern.length === 1) {
                    throw new Error('illegal exclusion pattern: "!"')
                }
                exclusion = true
                pattern = pattern.slice(1)
            }
            checkSyntax(pattern)
            patterns.push(compile(pattern, exclusion))
        }

        return new DockerIgnore(patterns)
    }

    // Like MatchesUsingParentResults in moby/patternmatcher: file is a path
    // relative to the context, and parentMatches is the result for its parent
    // directory, or undefined at the top of the context.
    matches(file: string, parentMatches?: boolean[]): DockerIgnoreMatch {
        const text = Array.from(file, (char) => char.codePointAt(0) as number)
        const budget: Budget = { steps: MAX_STEPS_PER_PATH, file }
        const result: boolean[] = []
        let matched = false

        this.patterns.forEach(function (pattern, index) {
            let match = parentMatches ? parentMatches[index] : false
            if (!match) {
                // An exception is only checked for an excluded path, and an
                // exclusion only for a path that is not excluded yet.
                if (pattern.exclusion !== matched) {
                    result.push(false)
                    return
                }
                match = patternMatches(pattern, file, text, budget)
            }
            result.push(match)
            if (match) matched = !pattern.exclusion
        })

        return { matched, patternMatches: result }
    }

    // Whether nothing in an excluded directory can be included again.
    private canSkipExcludedDirectory(directory: string) {
        if (!this.literalExceptions) return false
        const prefix = `${directory}/`
        return !this.exceptions.some((exception) =>
            `${exception}/`.startsWith(prefix)
        )
    }

    // Lists the entries of the build context for tar, each starting with ./
    // so that tar does not read a name starting with @ as an archive. Like
    // BuildKit, an excluded directory is listed only when something inside it
    // is included. The files in alwaysIncluded are listed even when they are
    // excluded, because the builder needs them.
    listContext(contextDirectory: string, alwaysIncluded: string[]) {
        const self = this
        const entries = ['./']
        let lastTurn = Date.now()

        interface Directory {
            entry: string
            listed: boolean
        }

        function include(entry: string, parents: Directory[]) {
            for (const parent of parents) {
                if (!parent.listed) {
                    parent.listed = true
                    entries.push(parent.entry)
                }
            }
            entries.push(entry)
        }

        function walk(
            directory: string,
            parentMatches: boolean[] | undefined,
            parents: Directory[]
        ): Promise<void> {
            return fs
                .readdir(path.join(contextDirectory, directory), {
                    withFileTypes: true,
                })
                .then(function (dirents) {
                    return dirents.reduce(function (previous, dirent) {
                        return previous.then(function () {
                            return visit(
                                directory,
                                dirent,
                                parentMatches,
                                parents
                            )
                        })
                    }, Promise.resolve())
                })
        }

        function visit(
            directory: string,
            dirent: fs.Dirent,
            parentMatches: boolean[] | undefined,
            parents: Directory[]
        ): Promise<void> {
            const file = directory ? `${directory}/${dirent.name}` : dirent.name
            const entry = `./${file}`
            const match = self.matches(file, parentMatches)
            const excluded =
                match.matched &&
                !(directory === '' && alwaysIncluded.includes(file))

            if (!excluded) include(entry, parents)

            const next =
                Date.now() - lastTurn > YIELD_INTERVAL_MS
                    ? giveEventLoopATurn().then(function () {
                          lastTurn = Date.now()
                      })
                    : Promise.resolve()

            if (
                !dirent.isDirectory() ||
                (excluded && self.canSkipExcludedDirectory(file))
            ) {
                return next
            }

            return next.then(function () {
                return walk(
                    file,
                    match.patternMatches,
                    parents.concat([{ entry, listed: !excluded }])
                )
            })
        }

        return walk('', undefined, []).then(function () {
            return entries
        })
    }
}
