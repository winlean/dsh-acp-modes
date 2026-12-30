/**
 * Host-side bridge that exposes selected DSH tools to an external ACP agent
 * through a per-session MCP stdio helper.
 *
 * The ACP subprocess receives an mcpServers entry that starts `mcp-server.js`.
 * That helper speaks MCP to the ACP agent and forwards tool discovery and
 * calls to this bridge over a token-protected loopback endpoint. The bridge
 * runs tools through the live DSH Agent, so MCP connectors keep their DSH
 * authorization and credentials never leave the Host.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const LOADER_TOOL = /^mcp__(.+)__load_tools$/
const RPC_PATH = '/rpc'
const MAX_BODY_BYTES = 2 * 1024 * 1024
const PROBE_CACHE_MS = 5 * 60 * 1000
const PROBE_TIMEOUT_MS = 20_000
const LOADER_TIMEOUT_MS = 30_000
const LIST_TIMEOUT_MS = 60_000
const TOOL_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_SERVER_NAME = 'dsh_tools'

function service(ctx, key) {
  if (typeof ctx?.get === 'function') return ctx.get(key)
  return ctx?.[key]
}

/** Convert a configured allowlist glob (`*`) into an exact tool-name match. */
export function toolNameMatches(pattern, name) {
  if (typeof pattern !== 'string' || typeof name !== 'string' || pattern.length === 0) return false
  if (pattern === name) return true
  if (!pattern.includes('*')) return false
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(name)
}

function patternTargetsServer(pattern, serverName) {
  if (pattern === '*') return true
  const prefix = `mcp__${serverName}__`
  const star = pattern.indexOf('*')
  if (star === -1) return pattern.startsWith(prefix)
  const literal = pattern.slice(0, star)
  return prefix.startsWith(literal) || literal.startsWith(prefix)
}

/**
 * Build the names shown to the external MCP client. DSH's `mcp__server__raw`
 * prefix is removed when it is attributable to a known MCP server, keeping the
 * bridge's tool names short enough for external function-call limits. A name
 * that would collide with another exposed tool keeps its full DSH name.
 */
export function exposeToolNames(tools, serverNames) {
  const prefixes = [...new Set(serverNames)]
    .map(name => `mcp__${name}__`)
    .sort((a, b) => b.length - a.length)
  const items = tools.map((tool) => {
    const prefix = prefixes.find(candidate => tool.name.startsWith(candidate))
    const base = prefix === undefined ? tool.name : tool.name.slice(prefix.length)
    return { tool, base: base.length > 0 ? base : tool.name }
  })
  const counts = new Map()
  for (const item of items) counts.set(item.base, (counts.get(item.base) ?? 0) + 1)
  return items.map(item => ({ tool: item.tool, name: counts.get(item.base) === 1 ? item.base : item.tool.name }))
}

function mcpText(text) {
  return { type: 'text', text: String(text) }
}

/** Convert DSH execution content into MCP CallToolResult content. */
export function contentToMcp(content) {
  const result = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      result.push(mcpText(block.text))
      continue
    }
    if (block !== null && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
      result.push(mcpText(block.text))
      continue
    }
    result.push(mcpText(JSON.stringify(block)))
  }
  return result
}

function toMcpResult(outcome) {
  const content = contentToMcp(outcome?.content)
  if (content.length === 0 && outcome?.value !== undefined) {
    const value = outcome.value
    content.push(mcpText(typeof value === 'string' ? value : JSON.stringify(value)))
  }
  const result = { content }
  if (outcome?.isError === true) result.isError = true
  return result
}

function failureResult(message) {
  return { content: [mcpText(message)], isError: true }
}

function readJsonBody(req, signal) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    const onAbort = () => reject(Object.assign(new Error('request aborted'), { code: 'ABORTED' }))
    signal.addEventListener('abort', onAbort, { once: true })
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        signal.removeEventListener('abort', onAbort)
        const error = new Error('request body too large')
        error.code = 'TOO_LARGE'
        reject(error)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      signal.removeEventListener('abort', onAbort)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        error.code = 'BAD_JSON'
        reject(error)
      }
    })
    req.on('error', (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

function sendJson(res, status, body) {
  if (res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

function bearerToken(header) {
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]
}

/** Default path of the MCP stdio helper shipped next to this module. */
export function defaultHelperPath() {
  return fileURLToPath(new URL('./mcp-server.js', import.meta.url))
}

export class McpToolBridge {
  /**
   * @param ctx Host context carrying `tools`, `agents`, and optionally `mcpManager`.
   * @param options Overrides used by tests for the helper location and runtime.
   */
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.logger = options.logger ?? ctx?.logger
    this.serverName = options.serverName ?? DEFAULT_SERVER_NAME
    this.nodePath = options.nodePath ?? process.execPath
    this.helperPath = options.helperPath ?? defaultHelperPath()
    this.tokens = new Map()
    this.probeCache = new Map()
    this.httpServer = undefined
    this.port = undefined
    this.starting = undefined
    this.stopped = false
  }

  /**
   * Mint one bridge token and return the ACP `mcpServers` entry for a session.
   * The caller owns the returned release function and should invoke it when the
   * ACP state is destroyed.
   * @param sessionId DSH session whose Agent supplies tool scope and policy.
   * @param patterns DSH tool name patterns (for example `mcp__notion__*`).
   * @returns the entry list plus its release callback.
   */
  async mcpServersFor(sessionId, patterns) {
    const allow = (Array.isArray(patterns) ? patterns : [])
      .filter(pattern => typeof pattern === 'string' && pattern.length > 0)
    if (allow.length === 0 || this.stopped) return { mcpServers: [], release: () => {} }
    // Model discovery and already closed sessions have no live Agent. Never
    // leave a usable bridge token behind for either of them.
    if (service(this.ctx, 'agents')?.get?.(sessionId) === undefined) {
      return { mcpServers: [], release: () => {} }
    }
    await this.ensureListening()
    const token = randomBytes(32).toString('base64url')
    this.tokens.set(token, { sessionId, patterns: allow })
    const env = [
      { name: 'DSH_ACP_MCP_BRIDGE_URL', value: `http://127.0.0.1:${this.port}${RPC_PATH}` },
      { name: 'DSH_ACP_MCP_BRIDGE_TOKEN', value: token },
    ]
    if (process.versions?.electron !== undefined) env.push({ name: 'ELECTRON_RUN_AS_NODE', value: '1' })
    return {
      mcpServers: [{
        name: this.serverName,
        command: this.nodePath,
        args: [this.helperPath],
        env,
      }],
      release: () => { this.tokens.delete(token) },
    }
  }

  async ensureListening() {
    if (this.port !== undefined) return
    if (this.starting !== undefined) return this.starting
    if (this.httpServer !== undefined && this.port === undefined) return this.starting
    this.starting = new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRpc(req, res).catch((error) => {
          this.logger?.warn?.(`acp-modes MCP bridge request failed: ${error instanceof Error ? error.message : String(error)}`)
          sendJson(res, 500, { ok: false, error: 'Internal bridge error' })
        })
      })
      this.httpServer = server
      server.once('error', (error) => {
        this.httpServer = undefined
        this.starting = undefined
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        this.port = server.address().port
        resolve()
      })
    })
    return this.starting
  }

  async handleRpc(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad request URL' })
      return
    }
    if (url.pathname !== RPC_PATH) {
      sendJson(res, 404, { ok: false, error: 'Not found' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    const token = bearerToken(req.headers.authorization)
    const entry = token === undefined ? undefined : this.tokens.get(token)
    if (entry === undefined) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      return
    }
    const abort = new AbortController()
    res.on('close', () => { if (!res.writableEnded) abort.abort() })
    let body
    try {
      body = await readJsonBody(req, abort.signal)
    } catch (error) {
      const status = error?.code === 'TOO_LARGE' ? 413 : 400
      sendJson(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }
    if (body === null || typeof body !== 'object' || typeof body.method !== 'string') {
      sendJson(res, 400, { ok: false, error: 'Invalid RPC body' })
      return
    }
    try {
      if (body.method === 'ping') {
        sendJson(res, 200, { ok: true })
        return
      }
      if (body.method === 'tools/list') {
        const tools = await this.listTools(entry, AbortSignal.any([abort.signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]))
        sendJson(res, 200, { ok: true, tools })
        return
      }
      if (body.method === 'tools/call') {
        const args = body.arguments
        if (typeof body.name !== 'string' || body.name.length === 0
          || args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
          sendJson(res, 400, { ok: false, error: 'tools/call requires a tool name and an object arguments value' })
          return
        }
        const result = await this.callTool(entry, body.name, body.arguments ?? {}, AbortSignal.any([abort.signal, AbortSignal.timeout(TOOL_TIMEOUT_MS)]))
        sendJson(res, 200, { ok: true, result })
        return
      }
      sendJson(res, 400, { ok: false, error: 'Unknown method' })
    } catch (error) {
      this.logger?.warn?.(`acp-modes MCP bridge ${body.method} failed: ${error instanceof Error ? error.message : String(error)}`)
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  agentFor(entry) {
    const agent = service(this.ctx, 'agents')?.get?.(entry.sessionId)
    if (agent === undefined) throw new Error('the DSH session for this ACP mode is no longer active')
    return agent
  }

  toolsService() {
    const tools = service(this.ctx, 'tools')
    if (tools === undefined || typeof tools.getAll !== 'function' || typeof tools.execute !== 'function') {
      throw new Error('DSH tools service is not available')
    }
    return tools
  }

  serverNames(agent, tools) {
    const names = new Set()
    for (const server of service(this.ctx, 'mcpManager')?.list?.() ?? []) {
      if (typeof server?.name === 'string' && server.name.length > 0) names.add(server.name)
    }
    for (const tool of tools) {
      const match = LOADER_TOOL.exec(tool.name)
      if (match !== null) names.add(match[1])
    }
    return names
  }

  visibleTools(agent, patterns) {
    const tools = this.toolsService()
    const all = tools.getAll(agent) ?? []
    return all.filter(tool => typeof tool?.name === 'string'
      && !LOADER_TOOL.test(tool.name)
      && patterns.some(pattern => toolNameMatches(pattern, tool.name)))
  }

  async probeToolNames(serverName, signal) {
    const now = Date.now()
    const cached = this.probeCache.get(serverName)
    if (cached !== undefined && cached.expiresAt > now) return cached.toolNames
    const manager = service(this.ctx, 'mcpManager')
    if (manager === undefined || typeof manager.probe !== 'function') {
      throw new Error('DSH MCP manager is not available')
    }
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
    const result = await manager.probe(serverName, {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxToolNames: 1000,
      signal: probeSignal,
    })
    if (result?.ok !== true) throw new Error(result?.message ?? `MCP probe failed for ${serverName}`)
    this.probeCache.set(serverName, { toolNames: result.toolNames, expiresAt: Date.now() + PROBE_CACHE_MS })
    return result.toolNames
  }

  /**
   * Ensure every on-demand MCP server whose tools could match the allowlist has
   * loaded its DSH tools for this Agent. DSH keeps on-demand tools per Agent,
   * so the bridge must ask each server's DSH loader on behalf of that Agent.
   */
  async prepareOnDemandTools(agent, patterns, signal) {
    const tools = this.toolsService()
    const all = tools.getAll(agent) ?? []
    const loaders = []
    for (const tool of all) {
      const match = LOADER_TOOL.exec(tool.name)
      if (match !== null) loaders.push({ name: tool.name, serverName: match[1] })
    }
    if (loaders.length === 0) return
    for (const loader of loaders) {
      if (!patterns.some(pattern => patternTargetsServer(pattern, loader.serverName))) continue
      let rawNames
      try {
        rawNames = await this.probeToolNames(loader.serverName, signal)
      } catch (error) {
        this.logger?.warn?.(`acp-modes MCP bridge could not list tools from "${loader.serverName}": ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (!Array.isArray(rawNames) || rawNames.length === 0) continue
      const callId = `dsh-mcp-bridge-load-${randomUUID()}`
      try {
        const batch = await tools.execute({
          agent,
          signal: AbortSignal.any([signal, AbortSignal.timeout(LOADER_TIMEOUT_MS)]),
          calls: [{
            type: 'tool-call',
            id: callId,
            name: loader.name,
            arguments: JSON.stringify({ tools: rawNames }),
          }],
        })
        const outcome = batch?.results?.find(result => result.callId === callId)?.result
        if (outcome?.isError === true) {
          this.logger?.warn?.(`acp-modes MCP bridge could not load tools from "${loader.serverName}": ${outcome.error?.message ?? 'loader failed'}`)
        }
      } catch (error) {
        this.logger?.warn?.(`acp-modes MCP bridge could not load tools from "${loader.serverName}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  async listTools(entry, signal) {
    const agent = this.agentFor(entry)
    await this.prepareOnDemandTools(agent, entry.patterns, signal)
    const visible = this.visibleTools(agent, entry.patterns)
    const serverNames = this.serverNames(agent, this.toolsService().getAll(agent) ?? [])
    return exposeToolNames(visible, serverNames).map(({ tool, name }) => ({
      name,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: tool.parameters !== null && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters)
        ? tool.parameters
        : { type: 'object', properties: {} },
    }))
  }

  async callTool(entry, name, args, signal) {
    const agent = this.agentFor(entry)
    await this.prepareOnDemandTools(agent, entry.patterns, signal)
    const tools = this.toolsService()
    const visible = this.visibleTools(agent, entry.patterns)
    const serverNames = this.serverNames(agent, tools.getAll(agent) ?? [])
    const exposed = exposeToolNames(visible, serverNames).find(item => item.name === name)
    if (exposed === undefined) {
      return failureResult(`DSH tool "${name}" is not available in this ACP session.`)
    }
    const callId = `dsh-mcp-bridge-${randomUUID()}`
    try {
      const batch = await tools.execute({
        agent,
        signal: AbortSignal.any([signal, AbortSignal.timeout(TOOL_TIMEOUT_MS)]),
        calls: [{
          type: 'tool-call',
          id: callId,
          name: exposed.tool.name,
          arguments: JSON.stringify(args ?? {}),
        }],
      })
      const outcome = batch?.results?.find(result => result.callId === callId)?.result
      if (outcome === undefined) return failureResult(`DSH tool "${name}" returned no result.`)
      return toMcpResult(outcome)
    } catch (error) {
      return failureResult(`DSH tool "${name}" failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  releaseAll() {
    this.tokens.clear()
  }

  async close() {
    this.stopped = true
    this.tokens.clear()
    this.probeCache.clear()
    const server = this.httpServer
    this.httpServer = undefined
    this.port = undefined
    this.starting = undefined
    if (server !== undefined) {
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }
  }
}
