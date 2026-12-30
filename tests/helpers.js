import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))

/** A minimal owned subprocess seam with the same public shape as ctx.subprocess. */
export function makeSubprocess() {
  return {
    async resolveExecutable(command) {
      if (!command.startsWith('/') && !command.startsWith('.')) {
        throw new Error(`test subprocess only accepts absolute executables, got ${command}`)
      }
      return command
    },
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env || {}) },
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      let outcome
      let spawnError
      const done = new Promise((resolve, reject) => {
        child.once('exit', (exitCode, signal) => {
          outcome = { exitCode, signal }
          resolve(outcome)
        })
        child.once('error', error => {
          spawnError = error
          reject(error)
        })
      })
      done.catch(() => {})
      const exited = () => outcome !== undefined || spawnError !== undefined
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate() {
          if (!exited()) child.kill('SIGTERM')
        },
        waitForExit(signal) {
          if (exited()) return Promise.resolve(true)
          return new Promise(resolve => {
            let settled = false
            const finish = value => {
              if (settled) return
              settled = true
              signal?.removeEventListener('abort', onAbort)
              done.then(() => {}, () => {})
              resolve(value)
            }
            const onAbort = () => finish(false)
            child.once('exit', () => finish(true))
            child.once('error', () => finish(true))
            if (signal?.aborted) finish(false)
            else signal?.addEventListener('abort', onAbort, { once: true })
          })
        },
      }
    },
  }
}

/** Create a unique test directory plus helpers to read and clean its JSONL log. */
export async function makeTestArea(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-modes-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const logPath = join(dir, 'fake-acp.jsonl')
  const readLog = async () => {
    let raw = ''
    try {
      raw = await readFile(logPath, 'utf8')
    } catch {
      return []
    }
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  return { dir, logPath, readLog }
}

/** Create the subset of Host Context that AcpSessionPool consumes. */
export function makePoolContext({ dir, approval } = {}) {
  const notes = []
  const agents = new Map()
  const ctx = {
    notes,
    agents,
    workingDirectory: { defaultDirectory: dir },
    attachments: {
      fileHostPath() { return undefined },
      async readImage() { throw new Error('no image backend in this test') },
    },
    approval: approval === undefined ? undefined : { request: approval },
    subprocess: makeSubprocess(),
    logger: { warn: (...args) => notes.push(args.join(' ')) },
    get(key) { return this[key] },
  }
  return ctx
}

export function userMessage(id, text, extraContent = [], source = { kind: 'user' }) {
  return { id, role: 'user', source, content: [{ type: 'text', text }, ...extraContent] }
}

export function assistantMessage(id, text) {
  return {
    id,
    role: 'assistant',
    source: { kind: 'model', provider: 'fake', model: 'fake-model' },
    content: [{ type: 'text', text }],
  }
}

export function runtimeMessage(id, text) {
  return {
    id,
    role: 'user',
    source: { kind: 'runtime-context', form: 'snapshot', summary: 'runtime' },
    content: [{ type: 'text', text }],
  }
}

export function systemMessage(text) {
  return { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] }
}

export function modeFor(dir, logPath, overrides = {}) {
  return {
    preset: 'fake-acp',
    provider: 'fake-acp',
    model: 'fake-model',
    displayName: 'Fake ACP',
    modelName: 'Fake model',
    command: process.execPath,
    args: [FAKE_AGENT],
    permission: 'ask',
    env: { FAKE_ACP_LOG: logPath },
    contextWindow: 200_000,
    startupTimeoutMs: 5_000,
    disposeEofGraceMs: 500,
    disposeGraceMs: 500,
    maxBootstrapChars: 50_000,
    ...overrides,
  }
}

export function sessionAgent(ctx, id, cwd) {
  const agent = { id, session: { id, header: { cwd } }, ctx: {} }
  ctx.agents.set(id, agent)
  return agent
}

export async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

export function textOf(chunks) {
  return chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
}

export function lastChunk(chunks) {
  return chunks[chunks.length - 1]
}

export async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return false
}
