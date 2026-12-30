import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { apply, Config, isSteeringSplice, normalizeConfig } from '../index.js'
import {
  assistantMessage,
  collect,
  lastChunk,
  makePoolContext,
  makeTestArea,
  modeFor,
  sessionAgent,
  systemMessage,
  textOf,
  userMessage,
} from './helpers.js'

test('normalizeConfig applies defaults and rejects ambiguous mode ids', () => {
  const normalized = normalizeConfig({
    modes: [{
      preset: 'one',
      provider: 'one',
      model: 'model-one',
      command: 'example',
    }],
  })
  const mode = normalized.modes[0]
  assert.equal(mode.permission, 'ask')
  assert.equal(mode.autoApproveExecute, true)
  assert.deepEqual(mode.args, [])
  assert.deepEqual(mode.env, {})
  assert.equal(mode.displayName, 'one')
  assert.equal(mode.modelName, 'model-one')
  assert.equal(mode.supportsImages, false)
  assert.deepEqual(mode.mcpTools, [])
  assert.equal(mode.disposeEofGraceMs, 6_000)
  assert.equal(mode.maxBootstrapChars, 120_000)

  assert.throws(() => normalizeConfig({ modes: [] }), /non-empty array/)
  assert.throws(() => normalizeConfig({
    modes: [
      { preset: 'same', provider: 'a', model: 'm', command: 'x' },
      { preset: 'same', provider: 'b', model: 'm', command: 'x' },
    ],
  }), /duplicate preset/)
  assert.throws(() => normalizeConfig({
    modes: [
      { preset: 'a', provider: 'same', model: 'm', command: 'x' },
      { preset: 'b', provider: 'same', model: 'm', command: 'x' },
    ],
  }), /duplicate provider/)
  assert.throws(() => normalizeConfig({
    modes: [{ preset: 'a', provider: 'a', model: 'm', command: 'x', permission: 'maybe' }],
  }), /permission/)
  assert.throws(() => normalizeConfig({
    modes: [{ preset: 'a', provider: 'a', model: 'm', command: 'x', autoApproveExecute: 'yes' }],
  }), /autoApproveExecute/)
  assert.throws(() => normalizeConfig({
    modes: [{ preset: 'a', provider: 'a', model: 'm', command: 'x', mcpTools: [''] }],
  }), /mcpTools/)
  assert.throws(() => normalizeConfig({
    modes: [{ preset: 'a', provider: 'a', model: 'm', command: 'x', mcpTools: [1] }],
  }), /mcpTools/)
  assert.throws(() => normalizeConfig({
    modes: [{ preset: 'a', provider: 'a', model: 'm', command: 'x', permissionModes: { 'read-only': '' } }],
  }), /permissionModes/)
})

test('Config accepts per-mode permissionModes mappings', () => {
  const resolved = Config({
    modes: [{
      ...modeFor('/tmp', '/tmp/fake-acp.jsonl'),
      permissionModes: { 'read-only': 'read-only', 'workspace-write': 'workspace-write' },
    }],
  })
  assert.deepEqual(resolved.modes[0].permissionModes, {
    'read-only': 'read-only',
    'workspace-write': 'workspace-write',
  })
})

test('Config exposes safe clientModes as a volatile browser configuration field', () => {
  const resolved = Config({
    modes: [modeFor('/tmp', '/tmp/fake-acp.jsonl')],
    clientModes: [{ preset: 'fake-acp', provider: 'fake-acp' }],
  })
  assert.equal(typeof resolved.clientModes.get, 'function')
  assert.deepEqual(resolved.clientModes.get(), [{ preset: 'fake-acp', provider: 'fake-acp' }])
})

test('Config accepts per-mode DSH MCP tool allowlists', () => {
  const resolved = Config({
    modes: [{ ...modeFor('/tmp', '/tmp/fake-acp.jsonl'), mcpTools: ['mcp__notion__*'] }],
  })
  assert.deepEqual(resolved.modes[0].mcpTools, ['mcp__notion__*'])
})

test('only human next-step inbox splices count as steering', () => {
  const user = source => ({ role: 'user', source, content: [] })
  assert.equal(isSteeringSplice({
    type: 'agent/inbox/spliced',
    data: { target: 'next-step', inserted: [user({ kind: 'user' })] },
  }), true)
  assert.equal(isSteeringSplice({
    type: 'agent/inbox/spliced',
    data: { target: 'next-turn', inserted: [user({ kind: 'user' })] },
  }), false)
  assert.equal(isSteeringSplice({
    type: 'agent/inbox/spliced',
    data: { target: 'next-step', inserted: [user({ kind: 'runtime-context' })] },
  }), false)
  assert.equal(isSteeringSplice({
    type: 'agent/inbox/spliced',
    data: { target: 'next-step', inserted: [] },
  }), false)
})

test('apply registers the ACP route, lists CLI models, locks the provider, and pins a default CLI model', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const modelsFile = join(area.dir, 'models-cache.json')
  await writeFile(modelsFile, JSON.stringify({
    models: [
      {
        slug: 'fake-model',
        visibility: 'list',
        supported_in_api: true,
        context_window: 272000,
        effective_context_window_percent: 95,
      },
      {
        slug: 'fake-fast',
        visibility: 'list',
        supported_in_api: true,
        context_window: 500000,
        effective_context_window_percent: 95,
      },
    ],
  }))
  const rawMode = modeFor(area.dir, area.logPath, { supportsImages: true, modelsFile })
  const listeners = new Map()
  let registered
  const disposers = []
  let current = { provider: 'deepseek', model: 'other-model' }
  const selections = []

  ctx.agentPresets = {
    composedPreset: agentCtx => agentCtx.presetId,
    presetForSession: () => null,
  }
  ctx.llm = {
    registerAdapter(providers, adapter) {
      registered = { providers, adapter }
      return () => {}
    },
  }
  ctx.on = (name, listener) => {
    const list = listeners.get(name) ?? []
    list.push(listener)
    listeners.set(name, list)
    return () => {}
  }
  ctx.effect = execute => {
    const disposer = execute()
    if (typeof disposer === 'function') disposers.push(disposer)
    return () => {}
  }

  apply(ctx, { modes: [rawMode] })
  t.after(async () => {
    for (const dispose of disposers) await dispose()
  })

  assert.deepEqual(registered.providers, ['fake-acp'])
  const adapter = registered.adapter
  assert.deepEqual(adapter.providerInfo('fake-acp'), { id: 'fake-acp', name: 'Fake ACP' })
  const models = await adapter.listModels('fake-acp')
  assert.deepEqual(models.map(model => model.id), ['fake-model', 'fake-fast'])
  assert.deepEqual(models.map(model => model.name), ['Fake model', 'Fake fast'])
  assert.equal(models[0].provider, 'fake-acp')
  const resolved = await adapter.resolveModel('fake-acp', 'fake-model')
  assert.equal(resolved.context.contextWindow, 258_400)
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.equal(resolved.name, 'Fake model')
  assert.deepEqual(resolved.reasoning, {
    efforts: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
    defaultEffort: 'medium',
  })
  const resolvedFast = await adapter.resolveModel('fake-acp', 'fake-fast')
  assert.equal(resolvedFast.name, 'Fake fast')
  assert.equal(resolvedFast.context.contextWindow, 475_000)
  assert.deepEqual(resolvedFast.reasoning?.efforts.map(effort => effort.id), ['low', 'high'])
  assert.equal(resolvedFast.reasoning?.defaultEffort, 'high')

  const agent = sessionAgent(ctx, 'plugin-session', area.dir)
  agent.ctx.presetId = 'fake-acp'
  agent.model = {
    current: () => current,
    select: selection => {
      selections.push(selection)
      current = selection
    },
  }
  const originalSelect = agent.model.select
  for (const listener of listeners.get('agent/created') ?? []) listener({ agent })
  assert.deepEqual(selections, [{ provider: 'fake-acp', model: 'fake-model' }])
  assert.notEqual(agent.model.select, originalSelect)

  // The mode locks the DSH provider: non-CLI providers, models outside the
  // CLI's list, and efforts not offered for the selected model are rejected
  // before the original select runs. Valid CLI model+effort choices are accepted.
  assert.throws(
    () => agent.model.select({ provider: 'deepseek', model: 'other-model' }),
    /Model selection is locked by ACP mode "fake-acp"/,
  )
  assert.throws(
    () => agent.model.select({ provider: 'fake-acp', model: 'not-offered-by-cli' }),
    /not among the models offered/,
  )
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-model' })
  assert.equal(selections.length, 1)
  agent.model.select({ provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' })
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' })
  assert.equal(selections.length, 2)
  assert.throws(
    () => agent.model.select({ provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'medium' }),
    /Thinking level "medium" is not offered for "fake-fast"/,
  )
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' })

  for (const listener of listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  assert.equal(selections.length, 2)

  // Simulate a bypass that leaves a non-CLI provider selection. Entering
  // running restores a default model offered by the CLI.
  current = { provider: 'deepseek', model: 'other-model' }
  for (const listener of listeners.get('agent/status') ?? []) listener({ agent, status: 'running' })
  assert.equal(selections.length, 3)
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-model' })

  // A session outside the configured preset is left alone.
  const otherAgent = sessionAgent(ctx, 'other-session', area.dir)
  otherAgent.ctx.presetId = 'standard'
  otherAgent.model = {
    current: () => ({ provider: 'deepseek', model: 'other-model' }),
    select: () => assert.fail('must not pin other presets'),
  }
  for (const listener of listeners.get('agent/created') ?? []) listener({ agent: otherAgent })
  assert.throws(
    () => otherAgent.model.select({ provider: 'fake-acp', model: 'fake-model' }),
    /reserved for the "fake-acp" ACP mode/,
  )
  assert.deepEqual(otherAgent.model.current(), { provider: 'deepseek', model: 'other-model' })

  // A user choice is corrected in the microtask following its append, so the
  // picker does not stay on an ineffective route until the next turn.
  current = { provider: 'deepseek', model: 'other-model' }
  for (const listener of listeners.get('session/event') ?? []) {
    listener(agent.session, { type: 'model/selection', data: { provider: 'deepseek', model: 'other-model' } })
  }
  await Promise.resolve()
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-model' })

  // Exercise the same adapter object the Host registry receives.
  const prepared = await adapter.prepareCall('fake-acp', 'fake-model')
  const chunks = await collect(prepared.stream({
    provider: 'fake-acp',
    model: 'fake-model',
    sessionId: 'plugin-session',
    messages: [systemMessage('hidden'), userMessage('u1', 'through apply')],
  }))
  assert.equal(textOf(chunks), 'ECHO(1): through apply')
  assert.equal(lastChunk(chunks).reason.kind, 'stop')

  // Auxiliary title calls must not become ACP prompts.
  const before = (await area.readLog()).filter(row => row.kind === 'prompt').length
  const titleInput = 'Generate the session title from this JSON array of human messages:\n'
    + JSON.stringify([{ seq: 1, text: 'Help me build an ACP mode for a CLI' }])
  const titleRequest = {
    provider: 'fake-acp',
    model: 'fake-model',
    sessionId: 'plugin-session',
    purpose: 'session-title',
    messages: [{
      id: 'title-seed',
      role: 'user',
      source: { kind: 'dsh-session-title-llm' },
      content: [{ type: 'text', text: titleInput }],
    }],
  }
  const auxiliary = await collect(adapter.stream(titleRequest))
  assert.match(textOf(auxiliary), /Help me build an ACP mode/)
  assert.notEqual(textOf(auxiliary), 'ACP session')
  const after = (await area.readLog()).filter(row => row.kind === 'prompt').length
  assert.equal(after, before)

  // Structured host helpers such as Timeline reports must fail visibly rather
  // than receive a normal-text reply and later fail JSON validation.
  const unsupported = await collect(adapter.stream({
    provider: 'fake-acp',
    model: 'fake-model',
    sessionId: 'plugin-session',
    purpose: 'timeline-report',
    messages: titleRequest.messages,
  }))
  assert.equal(lastChunk(unsupported).reason.kind, 'error')
  assert.equal(lastChunk(unsupported).reason.failure.code, 'ACP_AUXILIARY_UNSUPPORTED')
  assert.equal((await area.readLog()).filter(row => row.kind === 'prompt').length, before)

  // Unloading the plugin removes the guard it installed on live Agents.
  for (const dispose of disposers) await dispose()
  assert.equal(agent.model.select, originalSelect)
})

test('selecting the ACP preset on a blank session shows its fixed model immediately, and leaving restores the old model', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const listeners = new Map()
  const disposers = []
  let registered
  let current = { provider: 'deepseek', model: 'chosen-by-user' }
  const selections = []

  ctx.agentPresets = {
    composedPreset: agentCtx => agentCtx.presetId,
    presetForSession: () => null,
  }
  ctx.llm = {
    registerAdapter(providers, adapter) {
      registered = { providers, adapter }
      return () => {}
    },
  }
  ctx.on = (name, listener) => {
    const list = listeners.get(name) ?? []
    list.push(listener)
    listeners.set(name, list)
    return () => {}
  }
  ctx.effect = execute => {
    const disposer = execute()
    if (typeof disposer === 'function') disposers.push(disposer)
    return () => {}
  }
  apply(ctx, { modes: [modeFor(area.dir, area.logPath)] })
  t.after(async () => {
    for (const dispose of disposers) await dispose()
  })
  assert.deepEqual(registered.providers, ['fake-acp'])

  const agent = sessionAgent(ctx, 'switch-session', area.dir)
  agent.ctx.presetId = 'standard'
  agent.model = {
    current: () => current,
    select: selection => {
      selections.push(selection)
      current = selection
    },
  }
  for (const listener of listeners.get('agent/created') ?? []) listener({ agent })
  assert.deepEqual(current, { provider: 'deepseek', model: 'chosen-by-user' })

  // `agentPresets.select()` recomposes the blank Session, then appends this
  // event. The model display must update without waiting for the first turn.
  agent.ctx.presetId = 'fake-acp'
  for (const listener of listeners.get('session/event') ?? []) {
    listener(agent.session, { type: 'agent-preset/selected', data: { agentPreset: 'fake-acp' } })
  }
  await Promise.resolve()
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-model' })
  assert.deepEqual(selections, [{ provider: 'fake-acp', model: 'fake-model' }])

  // Leaving the ACP preset before the first turn restores the model the
  // Session had chosen, so Standard never inherits the ACP-only route.
  agent.ctx.presetId = 'standard'
  for (const listener of listeners.get('session/event') ?? []) {
    listener(agent.session, { type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
  }
  await Promise.resolve()
  assert.deepEqual(current, { provider: 'deepseek', model: 'chosen-by-user' })
  assert.deepEqual(selections.at(-1), { provider: 'deepseek', model: 'chosen-by-user' })
})

test('loading the plugin immediately fixes an existing blank ACP session still showing the old model', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const disposers = []
  let current = { provider: 'deepseek', model: 'chosen-before-plugin-load' }
  ctx.agentPresets = { composedPreset: agentCtx => agentCtx.presetId, presetForSession: () => null }
  ctx.llm = { registerAdapter: () => () => {} }
  ctx.on = () => () => {}
  ctx.effect = execute => {
    const disposer = execute()
    if (typeof disposer === 'function') disposers.push(disposer)
    return () => {}
  }
  const agent = sessionAgent(ctx, 'existing-acp-session', area.dir)
  agent.ctx.presetId = 'fake-acp'
  agent.model = {
    current: () => current,
    select: selection => { current = selection },
  }
  ctx.agents.list = () => [agent]

  apply(ctx, { modes: [modeFor(area.dir, area.logPath)] })
  t.after(async () => {
    for (const dispose of disposers) await dispose()
  })
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-model' })
})

test('plugin reload preserves an ACP session model and effort while the CLI catalog is loading', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const disposers = []
  let registered
  let current = { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' }
  const selections = []
  ctx.agentPresets = { composedPreset: agentCtx => agentCtx.presetId, presetForSession: () => null }
  ctx.llm = {
    registerAdapter(providers, adapter) {
      registered = { providers, adapter }
      return () => {}
    },
  }
  ctx.on = () => () => {}
  ctx.effect = execute => {
    const disposer = execute()
    if (typeof disposer === 'function') disposers.push(disposer)
    return () => {}
  }
  const agent = sessionAgent(ctx, 'preserved-acp-session', area.dir)
  agent.ctx.presetId = 'fake-acp'
  agent.model = {
    current: () => current,
    select: selection => {
      selections.push(selection)
      current = selection
    },
  }
  const originalSelect = agent.model.select
  ctx.agents.list = () => [agent]

  apply(ctx, { modes: [modeFor(area.dir, area.logPath)] })
  t.after(async () => {
    for (const dispose of disposers) await dispose()
  })

  // Before the warm catalog has arrived, an ACP Session that already has a
  // chosen CLI model+effort must not be overwritten by the fallback model.
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' })
  assert.deepEqual(selections, [])
  assert.notEqual(agent.model.select, originalSelect)

  // Once a real catalog is discovered, the same model and effort remain valid
  // and the catalog-update pin does not rewrite the Session either.
  await registered.adapter.listModels('fake-acp')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' })
  assert.deepEqual(selections, [])
})

test('selecting an offered CLI model through sessionController skips the global default save, while invalid choices still fail', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const listeners = new Map()
  const disposers = []
  let registered
  let current = { provider: 'deepseek', model: 'old-default' }
  const selections = []
  const savedDefaults = []

  ctx.agentPresets = {
    composedPreset: agentCtx => agentCtx.presetId,
    presetForSession: () => null,
  }
  ctx.llm = {
    registerAdapter(_providers, adapter) {
      registered = { adapter }
      return () => {}
    },
    async resolveCallConfig(selection) {
      return { config: selection }
    },
  }
  ctx.agentDefaultModel = {
    currentSelection: () => ({ provider: 'deepseek', model: 'old-default' }),
    async saveSelection(selection) { savedDefaults.push(selection) },
  }
  ctx.on = (name, listener) => {
    const list = listeners.get(name) ?? []
    list.push(listener)
    listeners.set(name, list)
    return () => {}
  }
  ctx.effect = execute => {
    const disposer = execute()
    if (typeof disposer === 'function') disposers.push(disposer)
    return () => {}
  }
  const originalControllerSelect = async function selectModel(request) {
    const agent = ctx.agents.get(request.sessionId)
    if (agent === undefined) throw new Error('session not found')
    const selected = { provider: request.provider, model: request.model }
    await ctx.llm.resolveCallConfig(selected)
    agent.model.select(selected)
    await ctx.agentDefaultModel.saveSelection(selected)
    return { selected }
  }
  ctx.sessionController = { selectModel: originalControllerSelect }
  apply(ctx, { modes: [modeFor(area.dir, area.logPath)] })
  t.after(async () => {
    for (const dispose of disposers) await dispose()
  })

  // Await the warm model discovery so the CLI model list is available.
  await registered.adapter.listModels('fake-acp')
  const agent = sessionAgent(ctx, 'controller-session', area.dir)
  agent.ctx.presetId = 'fake-acp'
  agent.model = {
    current: () => current,
    select: selection => {
      selections.push(selection)
      current = selection
    },
  }
  for (const listener of listeners.get('agent/created') ?? []) listener({ agent })
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-model' })
  assert.equal(savedDefaults.length, 0)

  const accepted = await ctx.sessionController.selectModel({
    sessionId: 'controller-session',
    provider: 'fake-acp',
    model: 'fake-fast',
    reasoningEffort: 'high',
  })
  assert.deepEqual(accepted, {
    selected: { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' },
  })
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' })
  assert.equal(savedDefaults.length, 0, 'ACP model selection must not save a global default')

  await assert.rejects(
    () => ctx.sessionController.selectModel({
      sessionId: 'controller-session',
      provider: 'fake-acp',
      model: 'not-offered-by-cli',
    }),
    error => error.isDSHRemoteError === true
      && error.code === 'session/model-unavailable'
      && /not among the models offered/.test(error.message),
  )
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' })
  assert.equal(savedDefaults.length, 0)

  await assert.rejects(
    () => ctx.sessionController.selectModel({
      sessionId: 'controller-session',
      provider: 'fake-acp',
      model: 'fake-fast',
      reasoningEffort: 'medium',
    }),
    error => error.isDSHRemoteError === true
      && error.code === 'session/model-unavailable'
      && /Thinking level "medium" is not offered for "fake-fast"/.test(error.message),
  )
  assert.deepEqual(current, { provider: 'fake-acp', model: 'fake-fast', reasoningEffort: 'high' })
  assert.equal(savedDefaults.length, 0)

  // A non-CLI provider still follows the normal controller path and the
  // Agent-level lock rejects it before the original saveSelection call.
  await assert.rejects(
    () => ctx.sessionController.selectModel({
      sessionId: 'controller-session',
      provider: 'deepseek',
      model: 'other',
    }),
    /Model selection is locked by ACP mode "fake-acp"/,
  )
  assert.equal(savedDefaults.length, 0)

  for (const dispose of disposers) await dispose()
  assert.equal(ctx.sessionController.selectModel, originalControllerSelect)
})
