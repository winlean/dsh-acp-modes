/**
 * Conservative recognition of shell commands that only read state.
 *
 * This is not a sandbox. It accepts a small allowlist of simple commands
 * joined by `&&` or `|`, with no redirection, command substitution, grouping,
 * background execution, or other shell control operator. Anything it does
 * not recognize must still go through DSH approval.
 */

const SAFE_COMMANDS = new Set([
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'file',
  'stat',
  'du',
  'df',
  'echo',
  'printf',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'id',
  'groups',
  'whoami',
  'uname',
  'grep',
  'rg',
  'find',
  'jq',
])

const UNSAFE_FIND_ARGS = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fls',
  '-fprint',
  '-fprint0',
  '-fprintf',
])

/** Split a shell command using a deliberately small, quoted-string-aware grammar. */
function parseSegments(script) {
  const segments = []
  let current = []
  let token = ''
  let tokenStarted = false
  let quote

  const finishToken = () => {
    if (!tokenStarted) return
    current.push(token)
    token = ''
    tokenStarted = false
  }
  const finishSegment = () => {
    finishToken()
    if (current.length === 0) return false
    segments.push(current)
    current = []
    return true
  }

  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]
    if (char === '\n' || char === '\r' || char === '\0') return undefined

    if (quote === "'") {
      if (char === "'") quote = undefined
      else token += char
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined
        continue
      }
      if (char === '$' || char === '`') return undefined
      if (char === '\\') {
        const next = script[index + 1]
        if (next === undefined || next === '\n' || next === '\r' || next === '\0') return undefined
        if (next === '"' || next === '\\') {
          token += next
          index += 1
          continue
        }
        if (next === '$' || next === '`') return undefined
        token += `\\${next}`
        index += 1
        continue
      }
      token += char
      continue
    }

    if (char === ' ' || char === '\t') {
      finishToken()
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      tokenStarted = true
      continue
    }
    if (char === '\\') {
      const next = script[index + 1]
      if (next === undefined || next === '\n' || next === '\r' || next === '\0') return undefined
      token += next
      tokenStarted = true
      index += 1
      continue
    }
    if (char === '|') {
      if (!finishSegment()) return undefined
      if (script[index + 1] === '|') return undefined
      continue
    }
    if (char === '&') {
      if (script[index + 1] !== '&') return undefined
      if (!finishSegment()) return undefined
      index += 1
      continue
    }
    // Unquoted globs would be expanded by the shell before the command sees
    // them; a repo file named like an option could then smuggle in a flag.
    if (';><(){}!#$`*?['.includes(char)) return undefined

    token += char
    tokenStarted = true
  }

  if (quote !== undefined) return undefined
  if (!finishSegment()) return undefined
  return segments
}

function argsBeforeOptionTerminator(args) {
  const end = args.indexOf('--')
  return end === -1 ? args : args.slice(0, end)
}

function safeFind(args) {
  for (const arg of args) {
    if (UNSAFE_FIND_ARGS.has(arg) || arg.startsWith('-fprint') || arg === '-fls') return false
  }
  return true
}

function safeRipgrep(args) {
  for (const arg of argsBeforeOptionTerminator(args)) {
    if (arg === '-z' || arg === '--search-zip' || arg.startsWith('--pre')) return false
    if (/^-[^-]*z/.test(arg)) return false
  }
  return true
}

function safeFile(args) {
  for (const arg of argsBeforeOptionTerminator(args)) {
    if (arg === '--compile' || /^-[^-]*C/.test(arg)) return false
  }
  return true
}

function safeSegment(tokens) {
  const [command, ...args] = tokens
  if (!SAFE_COMMANDS.has(command) || command.includes('/')) return false
  if (command === 'find') return safeFind(args)
  if (command === 'rg') return safeRipgrep(args)
  if (command === 'file') return safeFile(args)
  return true
}

/**
 * Whether a shell command is clearly a read-only query under this allowlist.
 * @param {unknown} script
 */
export function isReadOnlyShellCommand(script) {
  if (typeof script !== 'string' || script.trim().length === 0) return false
  const segments = parseSegments(script.trim())
  return segments !== undefined && segments.every(safeSegment)
}
