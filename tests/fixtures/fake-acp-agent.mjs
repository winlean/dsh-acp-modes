#!/usr/bin/env node
/**
 * Minimal ACP agent used only by the local test suite.
 * It speaks JSON-RPC over newline-delimited stdio and records prompts to a
 * caller-owned JSONL file so tests can assert exactly what DSH forwarded.
 */

import { appendFileSync } from 'node:fs'
import readline from 'node:readline'

// Discovery closes its temporary child while a startup response may still be
// in flight; an EPIPE after the parent closed stdin is a normal test shutdown.
process.stdout.on('error', error => {
  if (error?.code === 'EPIPE') process.exit(0)
  throw error
})

const logPath = process.env.FAKE_ACP_LOG
const UNSUPPORTED_MODELS = new Set((process.env.FAKE_ACP_UNSUPPORTED_MODELS ?? '').split(',').filter(Boolean))
const sessions = new Map()
const clientRequests = new Map()
let nextSession = 0
let nextClientRequest = 0
const MODEL_STYLE = process.env.FAKE_ACP_MODEL_STYLE ?? 'separated'
const MODE_STYLE = process.env.FAKE_ACP_MODE_STYLE ?? 'none'
const CODEX_MODES = [
  { id: 'read-only', name: 'Read-only' },
  { id: 'workspace-write', name: 'Workspace access' },
  { id: 'agent', name: 'Auto review' },
  { id: 'agent-full-access', name: 'Full access' },
]
const FAKE_MODELS = [
  { modelId: 'fake-model', name: 'Fake model' },
  { modelId: 'fake-fast', name: 'Fake fast' },
]
const FAKE_EFFORTS = new Map([
  ['fake-model', ['low', 'medium', 'high']],
  ['fake-fast', ['low', 'high']],
])
const DEFAULT_EFFORTS = new Map([
  ['fake-model', 'medium'],
  ['fake-fast', 'high'],
])
const EFFORT_NAMES = { low: 'Low', medium: 'Medium', high: 'High' }
const COMBINED_MODELS = FAKE_MODELS.flatMap(model =>
  FAKE_EFFORTS.get(model.modelId).map(effort => ({
    modelId: `${model.modelId}-${effort}`,
    name: `${model.name} (${EFFORT_NAMES[effort]})`,
  })))

function log(record) {
  if (logPath) appendFileSync(logPath, `${JSON.stringify(record)}\n`)
}

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function notify(method, params) {
  write({ jsonrpc: '2.0', method, params })
}

function requestClient(method, params) {
  const id = `fake-client-${++nextClientRequest}`
  write({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve, reject) => {
    clientRequests.set(id, { resolve, reject })
  })
}

function update(sessionId, update) {
  notify('session/update', { sessionId, update })
}

function modelIdOf(value) {
  return FAKE_MODELS.some(model => model.modelId === value) ? value : undefined
}

function applyCombinedModel(session, modelId) {
  for (const model of FAKE_MODELS) {
    for (const effort of FAKE_EFFORTS.get(model.modelId)) {
      if (`${model.modelId}-${effort}` !== modelId) continue
      session.currentModelId = model.modelId
      session.currentEffort = effort
      return true
    }
  }
  return false
}

function setBaseModel(session, value) {
  if (modelIdOf(value) === undefined) throw new Error(`Unknown model ID: ${value}`)
  session.currentModelId = value
  if (!FAKE_EFFORTS.get(value).includes(session.currentEffort)) {
    session.currentEffort = DEFAULT_EFFORTS.get(value)
  }
}

function currentCombinedModel(session) {
  return `${session.currentModelId}-${session.currentEffort}`
}

function configOptionsFor(session) {
  const options = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.currentModelId,
      options: FAKE_MODELS.map(model => ({ value: model.modelId, name: model.name })),
    },
    {
      id: 'thought_level',
      name: 'Thinking level',
      category: 'thought_level',
      type: 'select',
      currentValue: session.currentEffort,
      options: FAKE_EFFORTS.get(session.currentModelId).map(effort => ({
        value: effort,
        name: EFFORT_NAMES[effort],
      })),
    },
  ]
  if (MODE_STYLE === 'configOptions') {
    options.push({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: session.currentModeId,
      options: CODEX_MODES.map(mode => ({ value: mode.id, name: mode.name })),
    })
  }
  return options
}

function promptText(prompt) {
  return prompt
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('\n')
}

async function handlePrompt(message) {
  const { sessionId, prompt } = message.params
  const session = sessions.get(sessionId)
  if (!session) throw new Error(`unknown fake session ${sessionId}`)
  const text = promptText(prompt)
  session.prompts.push(prompt)
  log({ kind: 'prompt', sessionId, promptIndex: session.prompts.length, blocks: prompt, cwd: session.cwd })

  update(sessionId, { sessionUpdate: 'usage_update', used: 0, size: 200_000 })
  if (text.includes('[[thought]]')) {
    update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'fake thought' } })
  }
  if (text.includes('[[tool]]')) {
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'fake-tool-1',
      title: 'Fake tool',
      kind: 'execute',
      status: 'in_progress',
    })
    update(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'fake-tool-1',
      status: 'completed',
    })
  }
  if (text.includes('[[slow]]')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slow-start' } })
    return new Promise(resolve => {
      session.cancel = () => resolve({ stopReason: 'cancelled' })
    })
  }
  if (text.includes('[[steer-fail]]')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slow-start' } })
    return new Promise((_resolve, reject) => {
      session.cancel = () => reject(new Error('upstream backend crashed during turn'))
    })
  }
  if (text.includes('[[resource-output]]')) {
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'See ' },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'resource_link', name: 'spec.md', uri: 'file:///Users/fake/spec.md' },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: ' and ' },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'resource', resource: { uri: 'file:///Users/fake/note.txt', text: 'embedded-note' } },
    })
    return { stopReason: 'end_turn' }
  }
  if (text.includes('[[cancel-reason]]')) return { stopReason: 'cancelled' }
  if (text.includes('[[max-turns]]')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } })
    return { stopReason: 'max_turn_requests' }
  }
  if (text.includes('[[max-tokens]]')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'truncated' } })
    return { stopReason: 'max_tokens' }
  }
  if (text.includes('[[file-links]]')) {
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'See [Report](file' },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: ':///Users/fake/project/report.md#L12-L20) and '
          + '[Docs](file:///Users/fake/project/docs.md).\n',
      },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'Inline `[kept](file:///Users/fake/kept-inline.md)`.\n'
          + '```md\n[kept](file:///Users/fake/kept-code.md)\n```\n',
      },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'End [Last](file:///Users/fake/last.ts).' },
    })
    return { stopReason: 'end_turn' }
  }
  if (text.includes('[[file-mention]]')) {
    const filePath = `${session.cwd}/File.kt`
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'fake-file-mention-1',
      title: 'Read File',
      kind: 'read',
      status: 'completed',
      locations: [{ path: filePath }],
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Use `File' },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '.kt` and keep `Other.kt`. ' },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `[\`File.kt\`](file://${filePath})` },
    })
    return { stopReason: 'end_turn' }
  }

  if (text.includes('[[image-output]]')) {
    update(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: {
        type: 'image',
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'before image' },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'image',
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    })
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'after image' },
    })
    return { stopReason: 'end_turn' }
  }

  let permissionText = ''
  if (text.includes('[[permission]]')) {
    const permissionKind = text.match(/\[\[permission-kind:([a-z_]+)\]\]/)?.[1] ?? 'execute'
    const permissionCommandToken = text.match(/\[\[permission-command:([A-Za-z0-9_-]+)\]\]/)?.[1]
    const permissionLocationToken = text.match(/\[\[permission-location:([A-Za-z0-9_-]+)\]\]/)?.[1]
    const permissionRawToken = text.match(/\[\[permission-raw:([A-Za-z0-9_-]+)\]\]/)?.[1]
    const permissionNoLocation = text.includes('[[permission-no-locations]]')
    const permissionCommand = permissionCommandToken === undefined
      ? 'echo fake-command'
      : Buffer.from(permissionCommandToken, 'base64url').toString('utf8')
    const permissionLocation = permissionLocationToken === undefined
      ? '/tmp/fake-project'
      : Buffer.from(permissionLocationToken, 'base64url').toString('utf8')
    const permissionRawInput = permissionRawToken === undefined
      ? { command: permissionCommand }
      : JSON.parse(Buffer.from(permissionRawToken, 'base64url').toString('utf8'))
    const result = await requestClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'fake-permission-1',
        title: 'Run the fake command',
        kind: permissionKind,
        status: 'pending',
        rawInput: permissionRawInput,
        locations: permissionNoLocation ? [] : [{ path: permissionLocation, line: 12 }],
        content: [{ type: 'content', content: { type: 'text', text: 'fake command detail' } }],
      },
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    log({ kind: 'permission', sessionId, result })
    permissionText = ` permission=${result?.outcome?.outcome}/${result?.outcome?.optionId ?? ''}`
  }

  let userInputText = ''
  if (text.includes('[[user-input-permission]]')) {
    const question = {
      id: 'scope',
      header: 'Scope',
      question: 'Which scope?',
      options: [
        { label: 'Tier1', description: 'must-have only' },
        { label: 'Tier1+2', description: 'must + should' },
      ],
    }
    const result = await requestClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'fake-question-1',
        title: 'User input: Scope',
        kind: 'other',
        status: 'pending',
        rawInput: {
          threadId: 'fake-thread',
          turnId: 'fake-turn',
          itemId: 'fake-question-item',
          questions: [question],
          question,
        },
      },
      options: [
        { optionId: 'opt-1', name: 'Tier1', kind: 'allow_once' },
        { optionId: 'opt-2', name: 'Tier1+2', kind: 'allow_once' },
        { optionId: 'opt-3', name: 'Cancel', kind: 'reject_once' },
      ],
    })
    log({ kind: 'user-input-permission', sessionId, result })
    userInputText = ` question=${result?.outcome?.outcome}/${result?.outcome?.optionId ?? ''}`
  }

  let elicitationText = ''
  if (text.includes('[[elicit]]')) {
    const result = await requestClient('elicitation/create', {
      sessionId,
      message: 'Choose options for the fake task',
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', title: 'Target', enum: ['staging', 'production'] },
          tags: {
            type: 'array',
            title: 'Tags',
            items: {
              anyOf: [
                { const: 'api', title: 'API' },
                { const: 'worker', title: 'Worker' },
              ],
            },
          },
          note: { type: 'string', title: 'Note' },
        },
        required: ['target'],
      },
    })
    log({ kind: 'elicitation', sessionId, result })
    elicitationText = ` elicitation=${JSON.stringify(result)}`
  }
  if (text.includes('[[elicit-other]]')) {
    const result = await requestClient('elicitation/create', {
      sessionId,
      message: 'The agent has 1 question.',
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: 'Choose color',
            oneOf: [
              { const: '1', title: 'Red' },
              { const: '2', title: 'Blue' },
            ],
          },
          q1_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: Choose color',
          },
        },
      },
    })
    log({ kind: 'elicit-other', sessionId, result })
    elicitationText += ` elicit-other=${JSON.stringify(result)}`
  }
  if (text.includes('[[codex-async-elicit]]')) {
    const request = requestClient('elicitation/create', {
      sessionId,
      message: 'Which layout should I use?',
      mode: 'form',
      requestedSchema: {
        type: 'object',
        description: 'Codex keeps working while you answer. Your answer continues the conversation.',
        required: ['q1'],
        properties: {
          q1: {
            type: 'string',
            title: 'Which layout should I use?',
            oneOf: [
              { const: 'A', title: 'Layout A' },
              { const: 'B', title: 'Layout B' },
              { const: 'None of the above', title: 'None of the above' },
            ],
            _meta: { codex: { isOther: true } },
          },
          q1_note: {
            type: 'string',
            title: 'Additional answer or note',
            _meta: { codex: { questionId: 'q1', role: 'user_note' } },
          },
        },
      },
      _meta: { codex: { delivery: 'async' } },
    })
    if (text.includes('[[codex-async-wait]]')) {
      const result = await request
      log({ kind: 'codex-async-elicit', sessionId, result })
      elicitationText += ` codex-async=${JSON.stringify(result)}`
    } else {
      void request.then(
        result => log({ kind: 'codex-async-elicit', sessionId, result }),
        error => log({ kind: 'codex-async-elicit-error', sessionId, error: String(error) }),
      )
    }
  }

  const reply = `ECHO(${session.prompts.length})${permissionText}${userInputText}${elicitationText}: ${text}`
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } })
  if (text.includes('[[image]]')) {
    // The protocol path is covered by the real agent integration; keep the
    // fixture's reply text deterministic even when an image is attached.
  }
  return {
    stopReason: 'end_turn',
    usage: {
      inputTokens: 100,
      cachedReadTokens: 20,
      outputTokens: 7,
      thoughtTokens: 2,
      totalTokens: 127,
    },
  }
}

async function handleRequest(message) {
  switch (message.method) {
    case 'initialize':
      log({ kind: 'initialize', clientCapabilities: message.params?.clientCapabilities ?? null })
      return {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
        },
        agentInfo: { name: 'Fake ACP Agent', version: '0.0.1' },
      }
    case 'session/new': {
      const sessionId = `fake-session-${process.pid}-${++nextSession}`
      const cwd = message.params?.cwd
      const session = {
        cwd,
        prompts: [],
        cancel: undefined,
        currentModelId: 'fake-model',
        currentEffort: 'medium',
        currentModeId: 'agent',
      }
      sessions.set(sessionId, session)
      log({ kind: 'new', sessionId, cwd, mcpServers: message.params?.mcpServers ?? [] })
      const modesPayload = MODE_STYLE === 'set-mode'
        ? { modes: { currentModeId: session.currentModeId, availableModes: CODEX_MODES } }
        : {}
      if (MODEL_STYLE === 'separated') {
        return {
          sessionId,
          models: { currentModelId: currentCombinedModel(session), availableModels: COMBINED_MODELS },
          configOptions: configOptionsFor(session),
          ...modesPayload,
        }
      }
      if (MODEL_STYLE === 'configOptions') {
        return { sessionId, configOptions: configOptionsFor(session), ...modesPayload }
      }
      if (MODEL_STYLE === 'none') return { sessionId, ...modesPayload }
      return {
        sessionId,
        models: { currentModelId: currentCombinedModel(session), availableModels: COMBINED_MODELS },
        ...modesPayload,
      }
    }
    case 'session/set_model': {
      const { sessionId, modelId } = message.params ?? {}
      const session = sessions.get(sessionId)
      if (session === undefined) throw new Error(`unknown fake session ${sessionId}`)
      if (!applyCombinedModel(session, modelId)) throw new Error(`Unknown model ID: ${modelId}`)
      log({ kind: 'set-model', sessionId, modelId })
      return {}
    }
    case 'session/set_config_option': {
      const { sessionId, configId, value } = message.params ?? {}
      const session = sessions.get(sessionId)
      if (session === undefined) throw new Error(`unknown fake session ${sessionId}`)
      if (configId === 'model') {
        if (UNSUPPORTED_MODELS.has(value)) {
          const error = new Error('Invalid params')
          error.code = -32602
          error.data = 'session model is not supported'
          throw error
        }
        setBaseModel(session, value)
        log({ kind: 'set-config-option', sessionId, configId, value })
      } else if (configId === 'thought_level') {
        if (!FAKE_EFFORTS.get(session.currentModelId).includes(value)) {
          throw new Error(`Thinking level "${value}" is not available for model "${session.currentModelId}"`)
        }
        session.currentEffort = value
        log({ kind: 'set-config-option', sessionId, configId, value })
      } else if (configId === 'mode') {
        if (!CODEX_MODES.some(mode => mode.id === value)) {
          throw new Error(`Unknown mode "${value}"`)
        }
        session.currentModeId = value
        log({ kind: 'set-config-option', sessionId, configId, value })
      }
      return { configOptions: configOptionsFor(session) }
    }
    case 'session/set_mode': {
      const { sessionId, modeId } = message.params ?? {}
      const session = sessions.get(sessionId)
      if (session === undefined) throw new Error(`unknown fake session ${sessionId}`)
      if (!CODEX_MODES.some(mode => mode.id === modeId)) {
        throw new Error(`Unknown mode "${modeId}"`)
      }
      session.currentModeId = modeId
      log({ kind: 'set-mode', sessionId, modeId })
      return {}
    }
    case 'session/prompt':
      return handlePrompt(message)
    default:
      throw new Error(`fake ACP agent does not implement ${message.method}`)
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', line => {
  if (line.trim().length === 0) return
  let message
  try {
    message = JSON.parse(line)
  } catch (error) {
    log({ kind: 'bad-json', line })
    return
  }

  if (message.method === 'session/cancel') {
    const session = sessions.get(message.params?.sessionId)
    if (session?.cancel) {
      const cancel = session.cancel
      session.cancel = undefined
      cancel()
    }
    return
  }
  if (message.id !== undefined && message.method === undefined) {
    const pending = clientRequests.get(message.id)
    if (!pending) return
    clientRequests.delete(message.id)
    if (message.error) pending.reject(new Error(message.error.message || 'fake client error'))
    else pending.resolve(message.result)
    return
  }
  if (message.method === undefined) return
  if (message.id === undefined) return

  handleRequest(message).then(
    result => write({ jsonrpc: '2.0', id: message.id, result }),
    error => write({
      jsonrpc: '2.0',
      id: message.id,
      error: {
        code: Number.isInteger(error?.code) ? error.code : -32000,
        message: error instanceof Error ? error.message : String(error),
        ...(error?.data === undefined ? {} : { data: error.data }),
      },
    }),
  )
})

lines.on('close', () => {
  // A cooperative child exits after its protocol input ends.
  setTimeout(() => process.exit(0), 10)
})
