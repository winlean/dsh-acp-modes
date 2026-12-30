import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'

const HELPER = fileURLToPath(new URL('../mcp-server.js', import.meta.url))

async function startHost() {
  const token = 'bridge-test-token'
  const calls = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      const message = JSON.parse(raw)
      calls.push({ authorization: req.headers.authorization, message })
      res.setHeader('content-type', 'application/json')
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401)
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
        return
      }
      if (message.method === 'tools/list') {
        res.end(JSON.stringify({
          ok: true,
          tools: [{
            name: 'notion-search',
            description: 'Search Notion',
            inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          }],
        }))
        return
      }
      if (message.method === 'tools/call' && message.name === 'notion-search') {
        res.end(JSON.stringify({ ok: true, result: { content: [{ type: 'text', text: `searched ${message.arguments.query}` }] } }))
        return
      }
      if (message.method === 'tools/call') {
        res.end(JSON.stringify({ ok: true, result: { content: [{ type: 'text', text: 'failed' }], isError: true } }))
        return
      }
      res.end(JSON.stringify({ ok: false, error: 'unknown' }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/rpc`
  return { server, token, url, calls }
}

function spawnHelper(url, token, extraEnv = {}) {
  const child = spawn(process.execPath, [HELPER], {
    env: {
      ...process.env,
      DSH_ACP_MCP_BRIDGE_URL: url,
      DSH_ACP_MCP_BRIDGE_TOKEN: token,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const responses = new Map()
  const errors = []
  child.stderr.on('data', chunk => errors.push(String(chunk)))
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.id !== undefined) responses.set(String(message.id), message)
  })
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  const response = async (id, timeoutMs = 5000) => {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const found = responses.get(String(id))
      if (found !== undefined) return found
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`timed out waiting for MCP response ${id}; stderr: ${errors.join('')}`)
  }
  return { child, send, response, errors }
}

async function stopChild(child) {
  if (child.exitCode !== null) return
  child.stdin.end()
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 1000)),
  ])
  if (child.exitCode === null) child.kill('SIGTERM')
}

test('MCP stdio helper initializes and forwards list/call to the DSH bridge', async t => {
  const host = await startHost()
  const helper = spawnHelper(host.url, host.token)
  t.after(async () => {
    await stopChild(helper.child)
    await new Promise(resolve => host.server.close(resolve))
  })

  helper.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  })
  const initialized = await helper.response(1)
  assert.equal(initialized.result.protocolVersion, '2025-06-18')
  assert.deepEqual(initialized.result.capabilities, { tools: { listChanged: false } })
  assert.equal(initialized.result.serverInfo.name, 'dsh_tools')

  helper.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  helper.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const listed = await helper.response(2)
  assert.deepEqual(listed.result.tools, [{
    name: 'notion-search',
    description: 'Search Notion',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  }])

  helper.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'notion-search', arguments: { query: 'roadmap' } } })
  const called = await helper.response(3)
  assert.deepEqual(called.result, { content: [{ type: 'text', text: 'searched roadmap' }] })

  helper.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'unknown', arguments: {} } })
  const failed = await helper.response(4)
  assert.equal(failed.result.isError, true)

  assert.equal(host.calls.length, 3)
  assert.ok(host.calls.every(call => call.authorization === `Bearer ${host.token}`))
})

test('MCP stdio helper refuses to start without bridge credentials', async () => {
  const child = spawn(process.execPath, [HELPER], {
    env: { ...process.env, DSH_ACP_MCP_BRIDGE_URL: '', DSH_ACP_MCP_BRIDGE_TOKEN: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exitCode = await new Promise(resolve => child.once('exit', resolve))
  assert.notEqual(exitCode, 0)
})
