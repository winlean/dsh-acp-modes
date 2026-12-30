import test from 'node:test'
import assert from 'node:assert/strict'
import {
  McpToolBridge,
  contentToMcp,
  exposeToolNames,
  toolNameMatches,
} from '../mcp-bridge.js'

function makeFakeContext({ agentId = 'dsh-session' } = {}) {
  const agent = { id: agentId }
  const registry = new Map([
    ['mcp__notion__load_tools', {
      name: 'mcp__notion__load_tools',
      description: 'Load Notion tools.',
      parameters: { type: 'object', properties: { tools: { type: 'array' } }, required: ['tools'] },
    }],
    ['bash', {
      name: 'bash',
      description: 'Run a shell command.',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    }],
  ])
  const executed = []
  let probes = 0
  const ctx = {
    logger: { warn() {} },
    get(key) { return this[key] },
    agents: { get(id) { return id === agentId ? agent : undefined } },
    mcpManager: {
      list: () => [{ name: 'notion' }],
      async probe(name) {
        probes += 1
        assert.equal(name, 'notion')
        return { ok: true, toolNames: ['notion-search', 'notion-get-self'] }
      },
    },
    tools: {
      getAll(scope) {
        assert.equal(scope, agent)
        return [...registry.values()]
      },
      async execute({ calls }) {
        const results = []
        for (const call of calls) {
          executed.push({ name: call.name, arguments: JSON.parse(call.arguments) })
          if (call.name === 'mcp__notion__load_tools') {
            const args = JSON.parse(call.arguments)
            for (const raw of args.tools) {
              const name = `mcp__notion__${raw}`
              registry.set(name, {
                name,
                description: `Notion ${raw}`,
                parameters: { type: 'object', properties: { query: { type: 'string' } } },
              })
            }
            results.push({ callId: call.id, result: { isError: false, value: 'Loaded', content: [{ type: 'text', text: 'Loaded' }] } })
            continue
          }
          results.push({
            callId: call.id,
            result: {
              isError: false,
              value: { ok: true },
              content: [{ type: 'text', text: `called ${call.name} ${JSON.stringify(JSON.parse(call.arguments))}` }],
            },
          })
        }
        return { results, additionalContexts: [], concluded: false }
      },
    },
  }
  return { ctx, agent, executed, registry, probes: () => probes }
}

async function rpc(url, token, body) {
  return fetch(url, {
    method: 'POST',
    headers: token === undefined ? { 'content-type': 'application/json' } : {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

test('tool allowlist patterns support exact names and wildcards', () => {
  assert.equal(toolNameMatches('mcp__notion__*', 'mcp__notion__notion-search'), true)
  assert.equal(toolNameMatches('mcp__notion__notion-search', 'mcp__notion__notion-search'), true)
  assert.equal(toolNameMatches('mcp__notion__notion-search', 'mcp__notion__notion-fetch'), false)
  assert.equal(toolNameMatches('*', 'bash'), true)
  assert.equal(toolNameMatches('mcp__notion__*', 'mcp__linear__search'), false)
  assert.equal(toolNameMatches('', 'bash'), false)
})

test('exposed names strip known MCP server prefixes while preserving collisions', () => {
  const tools = [
    { name: 'mcp__notion__notion-search' },
    { name: 'mcp__linear__notion-search' },
    { name: 'bash' },
  ]
  assert.deepEqual(exposeToolNames(tools, ['notion', 'linear']).map(item => item.name), [
    'mcp__notion__notion-search',
    'mcp__linear__notion-search',
    'bash',
  ])
  assert.deepEqual(exposeToolNames(tools.slice(0, 1), ['notion']).map(item => item.name), ['notion-search'])
})

test('contentToMcp converts text and serializes opaque blocks', () => {
  assert.deepEqual(contentToMcp([{ type: 'text', text: 'hello' }]), [{ type: 'text', text: 'hello' }])
  assert.deepEqual(contentToMcp([{ type: 'image', attachment: { id: 'img' } }]), [
    { type: 'text', text: '{"type":"image","attachment":{"id":"img"}}' },
  ])
})

test('bridge lists and calls whitelisted DSH tools with a session token', async t => {
  const { ctx, executed, probes } = makeFakeContext()
  const bridge = new McpToolBridge(ctx)
  t.after(() => bridge.close())
  const { mcpServers, release } = await bridge.mcpServersFor('dsh-session', ['mcp__*'])
  assert.equal(mcpServers.length, 1)
  const entry = mcpServers[0]
  assert.equal(entry.name, 'dsh_tools')
  const env = Object.fromEntries(entry.env.map(item => [item.name, item.value]))
  assert.match(env.DSH_ACP_MCP_BRIDGE_URL, /^http:\/\/127\.0\.0\.1:\d+\/rpc$/)
  t.after(() => release())

  const unauthorized = await rpc(env.DSH_ACP_MCP_BRIDGE_URL, 'wrong-token', { method: 'tools/list' })
  assert.equal(unauthorized.status, 401)

  const listed = await rpc(env.DSH_ACP_MCP_BRIDGE_URL, env.DSH_ACP_MCP_BRIDGE_TOKEN, { method: 'tools/list' })
  assert.equal(listed.status, 200)
  const list = await listed.json()
  assert.equal(list.ok, true)
  assert.deepEqual(list.tools.map(tool => tool.name), ['notion-search', 'notion-get-self'])
  assert.equal(list.tools[0].inputSchema.properties.query.type, 'string')
  assert.equal(probes(), 1)
  assert.equal(executed.filter(call => call.name === 'mcp__notion__load_tools').length, 1)
  assert.ok(executed[0].arguments.tools.includes('notion-search'))

  const called = await rpc(env.DSH_ACP_MCP_BRIDGE_URL, env.DSH_ACP_MCP_BRIDGE_TOKEN, {
    method: 'tools/call',
    name: 'notion-search',
    arguments: { query: 'roadmap' },
  })
  assert.equal(called.status, 200)
  const call = await called.json()
  assert.equal(call.ok, true)
  assert.equal(call.result.isError, undefined)
  assert.match(call.result.content[0].text, /mcp__notion__notion-search/)
  assert.deepEqual(executed.at(-1), {
    name: 'mcp__notion__notion-search',
    arguments: { query: 'roadmap' },
  })

  const missing = await rpc(env.DSH_ACP_MCP_BRIDGE_URL, env.DSH_ACP_MCP_BRIDGE_TOKEN, {
    method: 'tools/call',
    name: 'notion-delete-pages',
    arguments: {},
  })
  const missingBody = await missing.json()
  assert.equal(missingBody.result.isError, true)

  release()
  const revoked = await rpc(env.DSH_ACP_MCP_BRIDGE_URL, env.DSH_ACP_MCP_BRIDGE_TOKEN, { method: 'tools/list' })
  assert.equal(revoked.status, 401)
})

test('bridge applies exact allowlists and only loads matching servers', async t => {
  const { ctx, probes } = makeFakeContext()
  const bridge = new McpToolBridge(ctx)
  t.after(() => bridge.close())
  const { mcpServers, release } = await bridge.mcpServersFor('dsh-session', ['mcp__notion__notion-search'])
  const env = Object.fromEntries(mcpServers[0].env.map(item => [item.name, item.value]))
  t.after(() => release())

  const listed = await rpc(env.DSH_ACP_MCP_BRIDGE_URL, env.DSH_ACP_MCP_BRIDGE_TOKEN, { method: 'tools/list' })
  const body = await listed.json()
  assert.deepEqual(body.tools.map(tool => tool.name), ['notion-search'])
  assert.equal(probes(), 1)

  const nativeOnly = await bridge.mcpServersFor('dsh-session', ['bash'])
  assert.equal(nativeOnly.mcpServers.length, 1)
  const nativeEnv = Object.fromEntries(nativeOnly.mcpServers[0].env.map(item => [item.name, item.value]))
  t.after(() => nativeOnly.release())
  const nativeListed = await rpc(nativeEnv.DSH_ACP_MCP_BRIDGE_URL, nativeEnv.DSH_ACP_MCP_BRIDGE_TOKEN, { method: 'tools/list' })
  const nativeBody = await nativeListed.json()
  assert.deepEqual(nativeBody.tools.map(tool => tool.name), ['bash'])
  // The second session did not need to probe the MCP server.
  assert.equal(probes(), 1)
})

test('bridge does not mint a token without a live DSH Agent', async () => {
  const { ctx } = makeFakeContext()
  const bridge = new McpToolBridge(ctx)
  const result = await bridge.mcpServersFor('missing-session', ['mcp__*'])
  assert.deepEqual(result.mcpServers, [])
  assert.equal(bridge.tokens.size, 0)
  await bridge.close()
})
