/**
 * Stream Markdown assistant text while making `file://` links clickable in DSH.
 *
 * The DSH Markdown renderer treats local file links as explicit filesystem
 * paths. A Markdown destination such as `file:///Users/me/a.ts` is rendered as
 * an anchor with no local-file behavior, so clicks do nothing. This rewriter
 * converts only link destinations (inline links/images and `<file:...>`
 * autolinks) into local paths, leaving the visible link text intact and
 * emitting ordinary text immediately. It can also turn inline-code file names
 * into local links when the caller can resolve them from ACP tool file paths.
 * Fenced code blocks are copied verbatim.
 */

function fileUrlToLocalPath(value) {
  const input = value.trim()
  if (!/^file:/i.test(input)) return undefined
  let url
  try {
    url = new URL(input)
  } catch {
    return undefined
  }
  if (url.protocol !== 'file:') return undefined
  if (url.hostname !== '' && url.hostname !== 'localhost') return undefined
  let path = url.pathname
  if (path.length === 0) return undefined
  // `file:///C:/...` parses with a leading slash before the drive letter.
  if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1)
  // A raw ")" would end the Markdown destination early. Keep the path valid
  // Markdown while preserving DSH's percent-decoding of the destination.
  path = path.replace(/[()]/g, character => character === '(' ? '%28' : '%29')
  return path + url.hash
}

function localPathDestination(path) {
  return path.replace(/[\\%()<>"'#?\s\[\]`]/g, character => {
    if (character === '(') return '%28'
    if (character === ')') return '%29'
    return encodeURIComponent(character)
  })
}

/**
 * Resolve an inline-code token against the file paths seen in one ACP turn.
 * Exact absolute paths, unique basenames, and unique path suffixes are accepted;
 * ambiguous or unknown tokens stay inert, matching DSH's file-mention policy.
 * @param {() => Iterable<string>} getPaths Absolute file paths known so far.
 * @returns {(token: string) => string | undefined} Resolver for a code token.
 */
export function createFileMentionResolver(getPaths) {
  return function resolveMention(token) {
    const value = token.trim()
    if (value.length === 0 || value.includes('\n') || value.includes('\r')) return undefined
    const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '')
    const absolute = normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)
    const matches = new Set()
    for (const path of getPaths()) {
      if (typeof path !== 'string' || path.length === 0) continue
      const candidate = path.replace(/\\/g, '/')
      if (absolute) {
        if (candidate === normalized) matches.add(path)
        continue
      }
      if (normalized.includes('/')) {
        if (candidate.endsWith(`/${normalized}`)) matches.add(path)
      } else if (candidate.slice(candidate.lastIndexOf('/') + 1) === normalized) {
        matches.add(path)
      }
    }
    return matches.size === 1 ? matches.values().next().value : undefined
  }
}

function leadingWhitespaceLength(value) {
  const match = /^\s*/.exec(value)
  return match === null ? 0 : match[0].length
}

function destinationKind(text) {
  const start = leadingWhitespaceLength(text)
  if (start === text.length) return { kind: 'wait' }
  const rest = text.slice(start)
  if (rest[0] === '<') {
    const probe = rest.slice(1, 6).toLowerCase()
    if (probe.length < 5) {
      return 'file:'.startsWith(probe) ? { kind: 'wait' } : { kind: 'not-file' }
    }
    return probe === 'file:'
      ? { kind: 'file', angle: true, start }
      : { kind: 'not-file' }
  }
  const probe = rest.slice(0, 5).toLowerCase()
  if (probe.length < 5) {
    return 'file:'.startsWith(probe) ? { kind: 'wait' } : { kind: 'not-file' }
  }
  return probe === 'file:'
    ? { kind: 'file', angle: false, start }
    : { kind: 'not-file' }
}

function findInlineLinkClose(text, start, angle) {
  let index = start
  if (angle) {
    index += 1
    let closed = false
    while (index < text.length) {
      const character = text[index]
      if (character === '\n' || character === '\r') return { kind: 'invalid' }
      if (character === '\\') {
        index += 2
        continue
      }
      if (character === '>') {
        index += 1
        closed = true
        break
      }
      index += 1
    }
    if (!closed) return { kind: 'wait' }
  }

  let depth = 0
  while (index < text.length) {
    const character = text[index]
    if (character === '\n' || character === '\r') return { kind: 'invalid' }
    if (character === '\\') {
      index += 2
      continue
    }
    if (character === '(') {
      depth += 1
      index += 1
      continue
    }
    if (character === ')') {
      if (depth === 0) return { kind: 'closed', index }
      depth -= 1
      index += 1
      continue
    }
    index += 1
  }
  return { kind: 'wait' }
}

function rewriteInlineDestination(inner, verdict) {
  const leading = inner.slice(0, verdict.start)
  if (verdict.angle) {
    const end = inner.indexOf('>', verdict.start + 1)
    if (end < 0) return undefined
    const path = fileUrlToLocalPath(inner.slice(verdict.start + 1, end))
    if (path === undefined) return undefined
    return `${leading}<${path}>${inner.slice(end + 1)}`
  }

  const raw = inner.slice(verdict.start)
  const title = /\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*$/.exec(raw)
  let destination = raw
  let trailing = ''
  if (title !== null) {
    destination = raw.slice(0, title.index)
    trailing = title[0]
  } else {
    const spaces = /\s+$/.exec(raw)
    if (spaces !== null) {
      destination = raw.slice(0, spaces.index)
      trailing = spaces[0]
    }
  }
  const path = fileUrlToLocalPath(destination)
  if (path === undefined) return undefined
  return `${leading}${path}${trailing}`
}

function findAutolinkClose(text) {
  for (let index = 1; index < text.length; index += 1) {
    const character = text[index]
    if (character === '>') return { kind: 'closed', index }
    if (character === '<' || character === '\n' || character === '\r' || /\s/.test(character)) {
      return { kind: 'invalid' }
    }
  }
  return { kind: 'wait' }
}

function closingFence(line, fenceChar, fenceLen) {
  let index = 0
  while (index < line.length && index < 3 && line[index] === ' ') index += 1
  let count = 0
  while (index < line.length && line[index] === fenceChar) {
    count += 1
    index += 1
  }
  if (count < fenceLen) return false
  while (index < line.length) {
    const character = line[index]
    if (character !== ' ' && character !== '\t' && character !== '\r') return false
    index += 1
  }
  return true
}

export { fileUrlToLocalPath }

export class FileLinkRewriter {
  constructor(options = {}) {
    this.resolveMention = typeof options.resolveMention === 'function' ? options.resolveMention : undefined
    this.state = 'normal'
    this.pending = ''
    this.fenceLine = ''
    this.fenceChar = ''
    this.fenceLen = 0
    this.fenceOpening = false
    this.inlineDelimiter = 0
    this.inlineOpen = ''
    this.inlineContent = ''
    this.inlineInsideLink = false
    this.linkLabelDepth = 0
    this.lineStart = true
    this.lineIndent = 0
  }

  push(chunk) {
    if (chunk.length === 0) return ''
    this.pending += chunk
    return this.drain()
  }

  /**
   * Emit everything still held at the end of a text block unchanged. Incomplete
   * Markdown at a block boundary must not lose the external agent's text.
   */
  flush() {
    let out = ''
    if (this.state === 'fence') out += this.fenceLine
    if (this.state === 'inlineCode' && /^`+$/.test(this.pending) && this.pending.length === this.inlineDelimiter) {
      out += this.renderInlineCode(this.inlineOpen, this.inlineContent, this.pending)
      this.pending = ''
    } else if (this.state === 'inlineCode') {
      out += this.inlineOpen + this.inlineContent
    }
    out += this.pending
    this.state = 'normal'
    this.pending = ''
    this.fenceLine = ''
    this.fenceChar = ''
    this.fenceLen = 0
    this.fenceOpening = false
    this.inlineDelimiter = 0
    this.inlineOpen = ''
    this.inlineContent = ''
    this.inlineInsideLink = false
    this.linkLabelDepth = 0
    this.lineStart = true
    this.lineIndent = 0
    return out
  }

  renderInlineCode(open, content, close) {
    const raw = open + content + close
    if (this.resolveMention === undefined || this.inlineInsideLink) return raw
    if (content.includes('\n') || content.includes('\r')) return raw
    const token = content.trim()
    if (token.length === 0) return raw
    const path = this.resolveMention(token)
    if (typeof path !== 'string' || path.length === 0) return raw
    return `[${raw}](${localPathDestination(path)})`
  }

  drain() {
    let out = ''
    while (this.pending.length > 0 || (this.state === 'fence' && this.fenceLine.length > 0)) {
      if (this.state === 'normal') {
        const character = this.pending[0]
        if (this.lineStart) {
          if (character === '\n') {
            out += character
            this.pending = this.pending.slice(1)
            this.lineIndent = 0
            continue
          }
          if (character === ' ' && this.lineIndent < 3) {
            out += character
            this.pending = this.pending.slice(1)
            this.lineIndent += 1
            continue
          }
          if (character === ' ' || character === '\t') {
            out += character
            this.pending = this.pending.slice(1)
            this.lineStart = false
            this.lineIndent = 0
            continue
          }
          if (character === '`' || character === '~') {
            this.state = 'fenceCandidate'
            continue
          }
          this.lineStart = false
          this.lineIndent = 0
        }

        if (character === ']') {
          if (this.pending.length < 2) break
          if (this.pending[1] !== '(') {
            if (this.linkLabelDepth > 0) this.linkLabelDepth -= 1
            out += ']'
            this.pending = this.pending.slice(1)
            continue
          }
          if (this.linkLabelDepth > 0) this.linkLabelDepth -= 1
          out += ']('
          this.pending = this.pending.slice(2)
          this.state = 'destination'
          continue
        }

        if (character === '<') {
          const prefix = this.pending.slice(0, 6).toLowerCase()
          if (prefix.length < 6) {
            if ('<file:'.startsWith(prefix)) break
            out += '<'
            this.pending = this.pending.slice(1)
            this.lineStart = false
            this.lineIndent = 0
            continue
          }
          if (prefix === '<file:') {
            this.state = 'autolink'
            continue
          }
          out += '<'
          this.pending = this.pending.slice(1)
          this.lineStart = false
          this.lineIndent = 0
          continue
        }

        if (character === '`') {
          this.inlineInsideLink = this.linkLabelDepth > 0
          this.state = 'inlineCandidate'
          continue
        }

        out += character
        this.pending = this.pending.slice(1)
        if (character === '[') this.linkLabelDepth += 1
        if (character === '\n') {
          this.lineStart = true
          this.lineIndent = 0
        } else {
          this.lineStart = false
          this.lineIndent = 0
        }
        continue
      }

      if (this.state === 'fenceCandidate') {
        const character = this.pending[0]
        let run = 0
        while (run < this.pending.length && this.pending[run] === character) run += 1
        if (run === this.pending.length) break
        const runText = this.pending.slice(0, run)
        this.pending = this.pending.slice(run)
        if (character === '`' || character === '~') {
          if (run >= 3) {
            out += runText
            this.fenceChar = character
            this.fenceLen = run
            this.fenceOpening = true
            this.fenceLine = ''
            this.state = 'fence'
            continue
          }
          if (character === '`') {
            this.inlineOpen = runText
            this.inlineContent = ''
            this.inlineDelimiter = run
            this.inlineInsideLink = this.linkLabelDepth > 0
            this.state = 'inlineCode'
            this.lineStart = false
            this.lineIndent = 0
            continue
          }
        }
        out += runText
        this.state = 'normal'
        this.lineStart = false
        this.lineIndent = 0
        continue
      }

      if (this.state === 'inlineCandidate') {
        let run = 0
        while (run < this.pending.length && this.pending[run] === '`') run += 1
        if (run === this.pending.length) break
        this.inlineOpen = this.pending.slice(0, run)
        this.inlineContent = ''
        this.pending = this.pending.slice(run)
        this.inlineDelimiter = run
        this.state = 'inlineCode'
        this.lineStart = false
        this.lineIndent = 0
        continue
      }

      if (this.state === 'inlineCode') {
        const tick = this.pending.indexOf('`')
        if (tick < 0) {
          this.inlineContent += this.pending
          this.pending = ''
          break
        }
        if (tick > 0) {
          this.inlineContent += this.pending.slice(0, tick)
          this.pending = this.pending.slice(tick)
          continue
        }
        let run = 0
        while (run < this.pending.length && this.pending[run] === '`') run += 1
        if (run === this.pending.length) break
        const runText = this.pending.slice(0, run)
        this.pending = this.pending.slice(run)
        if (run === this.inlineDelimiter) {
          out += this.renderInlineCode(this.inlineOpen, this.inlineContent, runText)
          this.inlineOpen = ''
          this.inlineContent = ''
          this.inlineDelimiter = 0
          this.inlineInsideLink = false
          this.state = 'normal'
          this.lineStart = false
          this.lineIndent = 0
        } else {
          this.inlineContent += runText
        }
        continue
      }

      if (this.state === 'fence') {
        if (this.fenceOpening) {
          const newline = this.pending.indexOf('\n')
          if (newline < 0) break
          out += this.pending.slice(0, newline + 1)
          this.pending = this.pending.slice(newline + 1)
          this.fenceOpening = false
          continue
        }
        this.fenceLine += this.pending
        this.pending = ''
        const newline = this.fenceLine.indexOf('\n')
        if (newline < 0) break
        const line = this.fenceLine.slice(0, newline)
        const remainder = this.fenceLine.slice(newline + 1)
        this.fenceLine = ''
        out += `${line}\n`
        if (closingFence(line, this.fenceChar, this.fenceLen)) {
          this.state = 'normal'
          this.fenceChar = ''
          this.fenceLen = 0
          this.lineStart = true
          this.lineIndent = 0
          this.pending = remainder + this.pending
        } else {
          this.fenceLine = remainder
        }
        continue
      }

      if (this.state === 'destination') {
        const verdict = destinationKind(this.pending)
        if (verdict.kind === 'wait') break
        if (verdict.kind === 'not-file') {
          this.state = 'normal'
          this.lineStart = false
          this.lineIndent = 0
          continue
        }
        const close = findInlineLinkClose(this.pending, verdict.start, verdict.angle)
        if (close.kind === 'wait') break
        if (close.kind === 'invalid') {
          out += this.pending
          this.pending = ''
          this.state = 'normal'
          this.lineStart = false
          this.lineIndent = 0
          continue
        }
        const inner = this.pending.slice(0, close.index)
        const rewritten = rewriteInlineDestination(inner, verdict)
        out += `${rewritten === undefined ? inner : rewritten})`
        this.pending = this.pending.slice(close.index + 1)
        this.state = 'normal'
        this.lineStart = false
        this.lineIndent = 0
        continue
      }

      if (this.state === 'autolink') {
        const close = findAutolinkClose(this.pending)
        if (close.kind === 'wait') break
        if (close.kind === 'invalid') {
          out += '<'
          this.pending = this.pending.slice(1)
          this.state = 'normal'
          this.lineStart = false
          this.lineIndent = 0
          continue
        }
        const destination = this.pending.slice(1, close.index)
        const path = fileUrlToLocalPath(destination)
        if (path === undefined) {
          out += `<${destination}>`
        } else {
          // A bare `/path` is not a CommonMark autolink. Use an inline link
          // whose visible text stays the original file URI.
          const label = destination.replace(/[\\[\]]/g, '\\$&')
          out += `[${label}](${path})`
        }
        this.pending = this.pending.slice(close.index + 1)
        this.state = 'normal'
        this.lineStart = false
        this.lineIndent = 0
        continue
      }
    }
    return out
  }
}

/** Convenience wrapper for complete text (tests and host-side transformations). */
export function rewriteFileLinks(text, options) {
  const rewriter = new FileLinkRewriter(options)
  return rewriter.push(text) + rewriter.flush()
}
