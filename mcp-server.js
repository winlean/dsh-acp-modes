/**
 * MCP stdio helper started by an ACP agent for one DSH session. It exposes
 * the DSH tools allowed by that session's bridge token. All discovery and
 * execution stays in the DSH Host; this process only translates MCP requests
 * to the loopback bridge endpoint.
 */

import { Server } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

const BRIDGE_URL = process.env.DSH_ACP_MCP_BRIDGE_URL
const BRIDGE_TOKEN = process.env.DSH_ACP_MCP_BRIDGE_TOKEN
const SERVER_NAME = 'dsh_tools'
const SERVER_VERSION = '0.1.0'
const MAX_ERROR_TEXT = 4000

function errorText(error) {
  const message = error instanceof Error ? error.message : String(error)
  return message.length > MAX_ERROR_TEXT ? `${message.slice(0, MAX_ERROR_TEXT)}...` : message
}

if (BRIDGE_URL === undefined || BRIDGE_URL.length === 0
  || BRIDGE_TOKEN === undefined || BRIDGE_TOKEN.length === 0) {
  console.error('dsh_acp_mcp_bridge: missing DSH_ACP_MCP_BRIDGE_URL or DSH_ACP_MCP_BRIDGE_TOKEN')
  process.exit(1)
}

async function rpc(method, payload = {}, signal) {
  const response = await fetch(BRIDGE_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${BRIDGE_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ method, ...payload }),
    ...(signal === undefined ? {} : { signal }),
  })
  let body
  try { body = await response.json() } catch { body = undefined }
  if (!response.ok || body?.ok !== true) {
    const detail = typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`
    throw new Error(`DSH tool bridge request failed: ${detail}`)
  }
  return body
}

function failure(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

const server = new Server(
  { name: SERVER_NAME, version: SERVER_VERSION },
  {
    capabilities: { tools: { listChanged: false } },
    instructions: 'Tools exposed from DeepSeek Harness. Tool names are DSH tool names without the DSH MCP connector server prefix.',
  },
)

server.setRequestHandler('tools/list', async () => {
  const result = await rpc('tools/list')
  return { tools: Array.isArray(result.tools) ? result.tools : [] }
})

server.setRequestHandler('tools/call', async (request, extra) => {
  try {
    const { name, arguments: args } = request.params ?? {}
    if (typeof name !== 'string' || name.length === 0) return failure('Tool name is required.')
    const result = await rpc(
      'tools/call',
      { name, arguments: args ?? {} },
      extra?.mcpReq?.signal,
    )
    return result.result
  } catch (error) {
    return failure(errorText(error))
  }
})

try {
  await server.connect(new StdioServerTransport())
} catch (error) {
  console.error(`dsh_acp_mcp_bridge: ${errorText(error)}`)
  process.exit(1)
}
