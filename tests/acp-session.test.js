import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AcpSessionPool, mapStopReason, normalizeUsage } from '../acp-session.js'
import { normalizeConfig } from '../index.js'
import {
  assistantMessage,
  collect,
  lastChunk,
  makePoolContext,
  makeTestArea,
  modeFor,
  runtimeMessage,
  sessionAgent,
  systemMessage,
  textOf,
  userMessage,
  waitFor,
} from './helpers.js'

function normalizedMode(area, overrides = {}) {
  return normalizeConfig({
    modes: [modeFor(area.dir, area.logPath, overrides)],
  }).modes[0]
}

function options(sessionId, messages, extra = {}) {
  return {
    provider: 'fake-acp',
    model: 'fake-model',
    sessionId,
    messages,
    ...extra,
  }
}

const PERMISSION_PRESET_SPECS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  auto: { sandbox: 'danger-full-access', approval: 'ask' },
}

function installPermissionPresets(ctx, getPreset) {
  ctx.permissionPresets = {
    current: () => getPreset(),
    resolve: name => {
      const spec = PERMISSION_PRESET_SPECS[name]
      if (spec === undefined) throw new Error(`unknown permission preset ${name}`)
      return spec
    },
  }
}

test('normalizeUsage produces disjoint DSH token counters and omits inconsistent totals', () => {
  assert.deepEqual(normalizeUsage({
    inputTokens: 100,
    cachedReadTokens: 20,
    outputTokens: 7,
    thoughtTokens: 2,
    totalTokens: 127,
  }), {
    inputTokens: 80,
    outputTokens: 7,
    cacheReadTokens: 20,
    reasoningTokens: 2,
  })
  // Codex reports cached reads inside its prompt total. DSH keeps the billed
  // cache hit separate from uncached input so its usage pill can show the hit.
  assert.deepEqual(normalizeUsage({
    inputTokens: 11658,
    outputTokens: 7,
    cachedReadTokens: 9472,
    totalTokens: 11665,
  }), {
    inputTokens: 2186,
    outputTokens: 7,
    cacheReadTokens: 9472,
    totalTokens: 11665,
  })
  assert.equal(normalizeUsage({}), undefined)
})

test('mapStopReason covers normal, limited, cancelled and unknown terminal reasons', () => {
  assert.deepEqual(mapStopReason('end_turn'), { kind: 'stop' })
  assert.equal(mapStopReason('refusal').kind, 'stop')
  assert.deepEqual(mapStopReason('max_tokens'), { kind: 'max-tokens' })
  assert.equal(mapStopReason('cancelled').kind, 'aborted')
  assert.equal(mapStopReason('max_turn_requests').kind, 'error')
  assert.equal(mapStopReason('future-value').kind, 'error')
})

test('streams text and reasoning, then sends a follow-up to the same ACP session without DSH context', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'dsh-session', area.dir)

  const first = await collect(pool.stream(options('dsh-session', [
    systemMessage('DSH system text that must not cross'),
    runtimeMessage('runtime-1', 'DSH runtime text that must not cross'),
    userMessage('u1', 'first [[thought]] [[tool]]'),
  ]), mode))
  assert.equal(textOf(first), 'ECHO(1): first [[thought]] [[tool]]')
  assert.deepEqual(first.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text), ['fake thought'])
  assert.equal(first.filter(chunk => chunk.type === 'block-start').length, 2)
  assert.equal(lastChunk(first).reason.kind, 'stop')
  const usage = first.find(chunk => chunk.type === 'usage')
  assert.deepEqual(usage.usage, {
    inputTokens: 80,
    outputTokens: 7,
    cacheReadTokens: 20,
    reasoningTokens: 2,
  })

  const reply = textOf(first)
  const second = await collect(pool.stream(options('dsh-session', [
    systemMessage('DSH system text that must not cross'),
    runtimeMessage('runtime-1', 'DSH runtime text that must not cross'),
    userMessage('u1', 'first [[thought]] [[tool]]'),
    assistantMessage('a1', reply),
    userMessage('u2', 'second'),
  ]), mode))
  assert.equal(textOf(second), 'ECHO(2): second')
  assert.equal(lastChunk(second).reason.kind, 'stop')

  const log = await area.readLog()
  const created = log.filter(row => row.kind === 'new')
  const prompts = log.filter(row => row.kind === 'prompt')
  assert.equal(created.length, 1)
  assert.equal(prompts.length, 2)
  assert.equal(prompts[0].sessionId, prompts[1].sessionId)
  assert.equal(prompts[1].promptIndex, 2)
  assert.deepEqual(prompts[0].blocks, [{ type: 'text', text: 'first [[thought]] [[tool]]' }])
  assert.deepEqual(prompts[1].blocks, [{ type: 'text', text: 'second' }])
  assert.equal(JSON.stringify(prompts).includes('must not cross'), false)

  // A host re-request with no new human message must complete empty. Replaying
  // the completed answer here would make DSH show it twice.
  const retry = await collect(pool.stream(options('dsh-session', [
    systemMessage('system'),
    userMessage('u1', 'first [[thought]] [[tool]]'),
    assistantMessage('a1', reply),
    userMessage('u2', 'second'),
    assistantMessage('a2', 'ECHO(2): second'),
  ]), mode))
  assert.equal(textOf(retry), '')
  assert.equal(lastChunk(retry).reason.kind, 'stop')
  assert.equal((await area.readLog()).filter(row => row.kind === 'prompt').length, 2)
})

test('a DSH-only runtime context step completes empty instead of replaying the ACP answer', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'context-step-session', area.dir)

  const first = await collect(pool.stream(options('context-step-session', [
    userMessage('u1', 'hello'),
  ]), mode))
  assert.equal(textOf(first), 'ECHO(1): hello')

  const approval = {
    id: 'approval-1',
    role: 'user',
    source: { kind: 'user-approval' },
    content: [{ type: 'text', text: 'The user changed the approval policy.' }],
  }
  const runtime = {
    id: 'runtime-1',
    role: 'user',
    source: { kind: 'runtime-context', form: 'snapshot' },
    content: [{ type: 'text', text: '<system-reminder>Current session context.</system-reminder>' }],
  }
  const second = await collect(pool.stream(options('context-step-session', [
    userMessage('u1', 'hello'),
    assistantMessage('a1', 'ECHO(1): hello'),
    runtime,
    approval,
  ]), mode))

  assert.equal(textOf(second), '')
  assert.equal(second.filter(chunk => chunk.type === 'finish').length, 1)
  assert.equal(lastChunk(second).reason.kind, 'stop')
  assert.equal((await area.readLog()).filter(row => row.kind === 'prompt').length, 1)
})

test('rewrites ACP file:// links in assistant text while preserving code blocks and inline code', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'link-session', area.dir)

  const chunks = await collect(pool.stream(options('link-session', [
    userMessage('u1', '[[file-links]]'),
  ]), mode))

  const expected = 'See [Report](/Users/fake/project/report.md#L12-L20) and '
    + '[Docs](/Users/fake/project/docs.md).\n'
    + 'Inline `[kept](file:///Users/fake/kept-inline.md)`.\n'
    + '```md\n[kept](file:///Users/fake/kept-code.md)\n```\n'
    + 'End [Last](/Users/fake/last.ts).'
  assert.equal(textOf(chunks), expected)
  assert.equal(
    chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'text').block.text,
    expected,
  )
  assert.equal(lastChunk(chunks).reason.kind, 'stop')
})

test('ACP inline-code file names from tool locations become clickable file links', async t => {
  const area = await makeTestArea(t)
  await writeFile(join(area.dir, 'File.kt'), 'class File\n')
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'mention-session', area.dir)

  const chunks = await collect(pool.stream(options('mention-session', [
    userMessage('u1', '[[file-mention]]'),
  ]), mode))

  const filePath = join(area.dir, 'File.kt')
  const fileLink = `[\`File.kt\`](${filePath})`
  const expected = `Use ${fileLink} and keep \`Other.kt\`. [\`File.kt\`](${filePath})`
  assert.equal(textOf(chunks), expected)
  assert.equal(
    chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'text').block.text,
    expected,
  )
  assert.equal(lastChunk(chunks).reason.kind, 'stop')
})

test('session/new receives the configured DSH MCP bridge and releases its token on teardown', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, { mcpTools: ['mcp__notion__*'] })
  const released = []
  const bridgeEntry = {
    name: 'dsh_tools',
    command: '/absolute/node',
    args: ['/absolute/mcp-server.js'],
    env: [{ name: 'DSH_ACP_MCP_BRIDGE_TOKEN', value: 'test-token' }],
  }
  const bridge = {
    async mcpServersFor(sessionId, patterns) {
      assert.equal(sessionId, 'bridge-session')
      assert.deepEqual(patterns, ['mcp__notion__*'])
      return { mcpServers: [bridgeEntry], release: () => released.push(sessionId) }
    },
  }
  const pool = new AcpSessionPool(ctx, [mode], { mcpBridge: bridge })
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'bridge-session', area.dir)

  const chunks = await collect(pool.stream(options('bridge-session', [
    userMessage('u1', 'use the bridge'),
  ]), mode))
  assert.equal(lastChunk(chunks).reason.kind, 'stop')
  const created = (await area.readLog()).find(row => row.kind === 'new')
  assert.deepEqual(created.mcpServers, [bridgeEntry])

  await pool.destroySession('bridge-session')
  assert.deepEqual(released, ['bridge-session'])
})

test('an ACP usage_update context size refines the model context window for later calls', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, { contextWindow: 300_000 })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'context-session', area.dir)

  // The configured window is the fallback until the CLI reports a real size.
  assert.equal(pool.describeModel(mode, 'fake-model').contextWindow, undefined)
  const chunks = await collect(pool.stream(options('context-session', [
    userMessage('u1', 'context'),
  ]), mode))
  assert.equal(lastChunk(chunks).reason.kind, 'stop')
  assert.equal(pool.describeModel(mode, 'fake-model').contextWindow, 200_000)
  assert.equal(pool.describeModel(mode, 'fake-fast').contextWindow, undefined)
})

test('ACP assistant images become native DSH image blocks through the attachment store', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const saved = []
  ctx.attachments = {
    imageLimits: {
      maxImageBytes: 100_000,
      maxImagesPerMessage: 2,
      maxMessageImageBytes: 200_000,
      maxImagePixels: 1_000_000,
      maxImageDimension: 2048,
      mediaTypes: ['image/png'],
    },
    async saveImages(inputs) {
      saved.push(...inputs)
      return inputs.map((input, index) => ({
        attachmentId: `test-attachment-${index}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        ...(input.name === undefined ? {} : { name: input.name }),
      }))
    },
    fileHostPath() { return undefined },
    async readImage() { throw new Error('not needed for output images') },
  }
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'image-output-session', area.dir)

  const chunks = await collect(pool.stream(options('image-output-session', [
    userMessage('u1', '[[image-output]]'),
  ]), mode))

  assert.equal(lastChunk(chunks).reason.kind, 'stop')
  assert.equal(textOf(chunks), 'before imageafter image')
  assert.deepEqual(
    chunks.filter(chunk => chunk.type === 'block-start').map(chunk => chunk.blockType),
    ['text', 'text'],
  )
  assert.equal(chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'image'), false)
  // The fake agent also sends a thought image; only the visible answer image
  // is mapped, because DSH has no reasoning-image content block.
  const imageBlocks = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'image')
  assert.equal(imageBlocks.length, 1)
  assert.deepEqual(imageBlocks[0].block, {
    type: 'image',
    attachment: {
      attachmentId: 'test-attachment-0',
      mediaType: 'image/png',
      bytes: 68,
      width: 1,
      height: 1,
    },
  })
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/png')
  assert.equal(saved[0].data.byteLength, 68)
})

test('ACP image output is skipped when no attachment store is available', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'image-skip-session', area.dir)

  const chunks = await collect(pool.stream(options('image-skip-session', [
    userMessage('u1', '[[image-output]]'),
  ]), mode))

  assert.equal(lastChunk(chunks).reason.kind, 'stop')
  assert.equal(textOf(chunks), 'before imageafter image')
  assert.equal(chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'image'), false)
  assert.ok(ctx.notes.some(note => note.includes('no attachment store')))
})

test('ACP image output respects DSH image limits and reports a bounded skip', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  ctx.attachments = {
    imageLimits: {
      maxImageBytes: 10,
      maxImagesPerMessage: 2,
      maxMessageImageBytes: 200_000,
      maxImagePixels: 1_000_000,
      maxImageDimension: 2048,
      mediaTypes: ['image/png'],
    },
    async saveImages() { throw new Error('saveImages must not be called above the byte limit') },
    fileHostPath() { return undefined },
    async readImage() { throw new Error('not needed') },
  }
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'image-limit-session', area.dir)

  const chunks = await collect(pool.stream(options('image-limit-session', [
    userMessage('u1', '[[image-output]]'),
  ]), mode))

  assert.equal(lastChunk(chunks).reason.kind, 'stop')
  assert.equal(textOf(chunks), 'before imageafter image')
  assert.equal(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'image'), false)
  assert.equal(ctx.notes.filter(note => note.includes('image byte limit')).length, 1)
})

test('a failed ACP image attachment is skipped without failing the turn', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  ctx.attachments = {
    imageLimits: {
      maxImageBytes: 100_000,
      maxImagesPerMessage: 2,
      maxMessageImageBytes: 200_000,
      maxImagePixels: 1_000_000,
      maxImageDimension: 2048,
      mediaTypes: ['image/png'],
    },
    async saveImages() { throw new Error('attachment backend refused the image') },
    fileHostPath() { return undefined },
    async readImage() { throw new Error('not needed') },
  }
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'image-failure-session', area.dir)

  const chunks = await collect(pool.stream(options('image-failure-session', [
    userMessage('u1', '[[image-output]]'),
  ]), mode))

  assert.equal(lastChunk(chunks).reason.kind, 'stop')
  assert.equal(textOf(chunks), 'before imageafter image')
  assert.equal(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'image'), false)
  assert.ok(ctx.notes.some(note => note.includes('attachment save failed')))
})

test('a human steering message interrupts the running ACP prompt and lets the next step run', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'steer-session', area.dir)

  const firstStream = collect(pool.stream(options('steer-session', [
    userMessage('u1', 'first [[slow]]'),
  ]), mode))
  assert.equal(await waitFor(async () => (await area.readLog()).some(row => row.kind === 'prompt')), true)
  assert.equal(pool.interruptForSteering('steer-session'), true)
  const first = await firstStream
  assert.equal(lastChunk(first).reason.kind, 'stop')

  // DSH now claims the steering input as the next step; the ACP prompt is
  // already cancelled, so the second step reaches the same ACP session.
  const second = await collect(pool.stream(options('steer-session', [
    userMessage('u1', 'first [[slow]]'),
    assistantMessage('a1', textOf(first)),
    userMessage('u2', 'STOP and answer STEER_OK'),
  ]), mode))
  assert.equal(textOf(second), 'ECHO(2): STOP and answer STEER_OK')
  assert.equal(lastChunk(second).reason.kind, 'stop')
  assert.equal((await area.readLog()).filter(row => row.kind === 'prompt').length, 2)
  assert.equal(pool.interruptForSteering('steer-session'), false)
})

test('a models-only ACP catalog uses session/set_model for combined model ids before the next prompt', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, {
    env: { FAKE_ACP_LOG: area.logPath, FAKE_ACP_MODEL_STYLE: 'models' },
  })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'model-session', area.dir)

  const catalog = await pool.getModelCatalog(mode)
  assert.equal(catalog.method, 'session/set_model')
  assert.ok(catalog.models.some(model => model.id === 'fake-fast-high'))
  const first = await collect(pool.stream(options('model-session', [
    userMessage('u1', 'first'),
  ], { model: 'fake-model-medium' }), mode))
  assert.equal(textOf(first), 'ECHO(1): first')

  const second = await collect(pool.stream(options('model-session', [
    userMessage('u2', 'second'),
  ], { model: 'fake-fast-high' }), mode))
  assert.equal(textOf(second), 'ECHO(2): second')
  let changes = (await area.readLog()).filter(row => row.kind === 'set-model')
  assert.deepEqual(changes.map(row => row.modelId), ['fake-fast-high'])

  // Re-selecting the same model does not issue another ACP request.
  const third = await collect(pool.stream(options('model-session', [
    userMessage('u3', 'third'),
  ], { model: 'fake-fast-high' }), mode))
  assert.equal(textOf(third), 'ECHO(3): third')
  changes = (await area.readLog()).filter(row => row.kind === 'set-model')
  assert.equal(changes.length, 1)

  const fourth = await collect(pool.stream(options('model-session', [
    userMessage('u4', 'fourth'),
  ], { model: 'fake-model-medium' }), mode))
  assert.equal(textOf(fourth), 'ECHO(4): fourth')
  changes = (await area.readLog()).filter(row => row.kind === 'set-model')
  assert.deepEqual(changes.map(row => row.modelId), ['fake-fast-high', 'fake-model-medium'])
})

test('separated configOptions keep model names and thinking levels apart', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'separated-session', area.dir)

  const catalog = await pool.getModelCatalog(mode)
  assert.deepEqual(catalog.models.map(model => model.id), ['fake-model', 'fake-fast'])
  assert.deepEqual(catalog.models.map(model => model.name), ['Fake model', 'Fake fast'])
  const fakeModel = catalog.models.find(model => model.id === 'fake-model')
  assert.deepEqual(fakeModel.efforts.map(effort => [effort.id, effort.name]), [
    ['low', 'Low'],
    ['medium', 'Medium'],
    ['high', 'High'],
  ])
  assert.equal(fakeModel.defaultEffort, 'medium')
  const fakeFast = catalog.models.find(model => model.id === 'fake-fast')
  assert.deepEqual(fakeFast.efforts.map(effort => effort.id), ['low', 'high'])
  // The current CLI effort (medium) is not offered by fake-fast, so its own
  // highest available effort becomes the DSH default.
  assert.equal(fakeFast.defaultEffort, 'high')
  assert.equal(catalog.reasoningConfigId, 'thought_level')
  assert.equal(catalog.currentReasoningEffort, 'medium')

  const first = await collect(pool.stream(options('separated-session', [
    userMessage('u1', 'first'),
  ], { reasoningEffort: 'low' }), mode))
  assert.equal(textOf(first), 'ECHO(1): first')

  const second = await collect(pool.stream(options('separated-session', [
    userMessage('u2', 'second'),
  ], { model: 'fake-fast', reasoningEffort: 'high' }), mode))
  assert.equal(textOf(second), 'ECHO(2): second')

  const changes = (await area.readLog())
    .filter(row => row.kind === 'set-config-option')
    .map(row => ({ configId: row.configId, value: row.value }))
  assert.deepEqual(changes, [
    { configId: 'thought_level', value: 'low' },
    { configId: 'model', value: 'fake-fast' },
    { configId: 'thought_level', value: 'high' },
  ])

  const failed = await collect(pool.stream(options('separated-session', [
    userMessage('u3', 'invalid effort'),
  ], { model: 'fake-fast', reasoningEffort: 'medium' }), mode))
  const finish = failed.at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.match(finish.reason.failure.message, /Thinking level "medium" is not offered for model "fake-fast"/)
})

test('a models availability file hides models marked hidden or unsupported', async t => {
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
      { slug: 'fake-fast', visibility: 'hide', supported_in_api: true },
    ],
  }))
  const mode = normalizedMode(area, { modelsFile })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())

  const catalog = await pool.getModelCatalog(mode)
  assert.deepEqual(catalog.models.map(model => model.id), ['fake-model'])
  assert.equal(catalog.models[0].contextWindow, 258400)
})

test('a Codex models file supplies per-model reasoning levels without discovery probes', async t => {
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
        supported_reasoning_levels: [
          { effort: 'low', description: 'Fast' },
          { effort: 'medium', description: 'Balanced' },
          { effort: 'high', description: 'Deep' },
        ],
      },
      {
        slug: 'fake-fast',
        visibility: 'list',
        supported_in_api: true,
        supported_reasoning_levels: [
          { effort: 'low', description: 'Fast' },
          { effort: 'high', description: 'Deep' },
        ],
      },
    ],
  }))
  const mode = normalizedMode(area, {
    modelsFile,
    env: { FAKE_ACP_LOG: area.logPath, FAKE_ACP_MODEL_STYLE: 'configOptions' },
  })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())

  const catalog = await pool.getModelCatalog(mode)
  assert.deepEqual(catalog.models.map(model => model.id), ['fake-model', 'fake-fast'])
  assert.equal(catalog.perModelEfforts, true)
  const fakeFast = catalog.models.find(model => model.id === 'fake-fast')
  assert.deepEqual(fakeFast.efforts.map(effort => effort.id), ['low', 'high'])
  assert.deepEqual(fakeFast.efforts.map(effort => effort.name), ['Low', 'High'])
  assert.deepEqual(fakeFast.efforts.map(effort => effort.description), ['Fast', 'Deep'])
  assert.equal(fakeFast.defaultEffort, 'high')
  assert.equal((await area.readLog()).filter(row => row.kind === 'set-config-option').length, 0)
})

test('a models file with incomplete reasoning metadata falls back to per-model probing', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const modelsFile = join(area.dir, 'models-cache.json')
  await writeFile(modelsFile, JSON.stringify({
    models: [
      {
        slug: 'fake-model',
        visibility: 'list',
        supported_in_api: true,
        supported_reasoning_levels: [
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
        ],
      },
      { slug: 'fake-fast', visibility: 'list', supported_in_api: true },
    ],
  }))
  const mode = normalizedMode(area, {
    modelsFile,
    env: { FAKE_ACP_LOG: area.logPath, FAKE_ACP_MODEL_STYLE: 'configOptions' },
  })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())

  const catalog = await pool.getModelCatalog(mode)
  assert.deepEqual(catalog.models.map(model => model.id), ['fake-model', 'fake-fast'])
  assert.equal(catalog.perModelEfforts, true)
  assert.deepEqual(catalog.models.find(model => model.id === 'fake-fast').efforts.map(effort => effort.id), [
    'low',
    'high',
  ])
  const probes = (await area.readLog()).filter(row => row.kind === 'set-config-option')
  assert.deepEqual(probes.map(row => ({ configId: row.configId, value: row.value })), [
    { configId: 'model', value: 'fake-fast' },
  ])
})

test('a configOptions model select is discovered and set with session/set_config_option', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, {
    env: { FAKE_ACP_LOG: area.logPath, FAKE_ACP_MODEL_STYLE: 'configOptions' },
  })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'config-model-session', area.dir)

  const catalog = await pool.getModelCatalog(mode)
  assert.deepEqual(catalog.models.map(model => model.id), ['fake-model', 'fake-fast'])
  assert.equal(catalog.defaultModelId, 'fake-model')
  assert.equal(catalog.method, 'session/set_config_option')
  assert.equal(catalog.configId, 'model')
  assert.equal(catalog.perModelEfforts, true)
  const fakeFast = catalog.models.find(model => model.id === 'fake-fast')
  assert.deepEqual(fakeFast.efforts.map(effort => effort.id), ['low', 'high'])
  assert.equal(fakeFast.defaultEffort, 'high')
  const probeRows = (await area.readLog()).filter(row => row.kind === 'set-config-option')
  assert.deepEqual(probeRows.map(row => ({ configId: row.configId, value: row.value })), [
    { configId: 'model', value: 'fake-fast' },
  ])
  const logBefore = await area.readLog()

  const chunks = await collect(pool.stream(options('config-model-session', [
    userMessage('u1', 'config option'),
  ], { model: 'fake-fast' }), mode))
  assert.equal(textOf(chunks), 'ECHO(1): config option')
  const changes = (await area.readLog())
    .slice(logBefore.length)
    .filter(row => row.kind === 'set-config-option')
  assert.deepEqual(changes.map(row => ({ configId: row.configId, value: row.value })), [
    { configId: 'model', value: 'fake-fast' },
  ])
})

test('configOptions probing drops models that the CLI lists but refuses to select', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, {
    env: {
      FAKE_ACP_LOG: area.logPath,
      FAKE_ACP_MODEL_STYLE: 'configOptions',
      FAKE_ACP_UNSUPPORTED_MODELS: 'fake-fast',
    },
  })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())

  const catalog = await pool.getModelCatalog(mode)
  assert.deepEqual(catalog.models.map(model => model.id), ['fake-model'])
  assert.equal(catalog.perModelEfforts, true)
})

test('an ACP agent without a model catalog uses the configured fallback model', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, {
    env: { FAKE_ACP_LOG: area.logPath, FAKE_ACP_MODEL_STYLE: 'none' },
  })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'fallback-model-session', area.dir)

  const catalog = await pool.getModelCatalog(mode)
  assert.deepEqual(catalog.models, [{ id: 'fake-model', name: 'Fake model', efforts: [] }])
  assert.equal(catalog.method, 'none')
  const chunks = await collect(pool.stream(options('fallback-model-session', [
    userMessage('u1', 'fallback'),
  ]), mode))
  assert.equal(textOf(chunks), 'ECHO(1): fallback')
})

test('the configured fallback model acts as a placeholder for the CLI current model when it is not advertised', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, { model: 'antigravity', modelName: 'Antigravity CLI' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'placeholder-model-session', area.dir)

  const chunks = await collect(pool.stream(options('placeholder-model-session', [
    userMessage('u1', 'use the CLI default'),
  ], { model: 'antigravity' }), mode))
  assert.equal(textOf(chunks), 'ECHO(1): use the CLI default')
  assert.equal((await area.readLog()).filter(row => row.kind === 'set-model').length, 0)
  assert.equal((await area.readLog()).filter(row => row.kind === 'set-config-option').length, 0)
})

test('permission ask reaches DSH approval and approves only allow_once after allowed-once', async t => {
  const area = await makeTestArea(t)
  const requests = []
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async request => {
      requests.push(request)
      return 'allowed-once'
    },
  })
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'permission-session', area.dir)

  const chunks = await collect(pool.stream(options('permission-session', [
    userMessage('u1', '[[permission]] run a command'),
  ]), mode))
  assert.match(textOf(chunks), /permission=selected\/allow/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].agent.id, 'permission-session')
  assert.equal(requests[0].toolName, 'acp.execute')
  assert.match(requests[0].reason, /Run the fake command/)
  assert.doesNotMatch(requests[0].reason, /echo fake-command/)
  assert.match(requests[0].displayReason.zh, /外部 Agent 请求执行/)
  assert.match(requests[0].displayReason.en, /command: echo fake-command/)
  assert.match(requests[0].displayReason.en, /path: \/tmp\/fake-project:12/)
  assert.match(requests[0].displayReason.en, /content: fake command detail/)
  const log = await area.readLog()
  assert.deepEqual(log.find(row => row.kind === 'permission').result, {
    outcome: { outcome: 'selected', optionId: 'allow' },
  })
})

test('permission rejection picks an explicit reject option and never approves', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async () => 'rejected',
  })
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'reject-session', area.dir)

  const chunks = await collect(pool.stream(options('reject-session', [
    userMessage('u1', '[[permission]] run a command'),
  ]), mode))
  assert.match(textOf(chunks), /permission=selected\/deny/)
  const log = await area.readLog()
  assert.deepEqual(log.find(row => row.kind === 'permission').result, {
    outcome: { outcome: 'selected', optionId: 'deny' },
  })
})

test('the full-access DSH permission preset auto-approves ACP requests without an approval prompt', async t => {
  const area = await makeTestArea(t)
  let approvalCalls = 0
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async () => {
      approvalCalls += 1
      return 'rejected'
    },
  })
  installPermissionPresets(ctx, () => 'danger-full-access')
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'full-access-session', area.dir)

  const chunks = await collect(pool.stream(options('full-access-session', [
    userMessage('u1', '[[permission]] run a command'),
  ]), mode))
  assert.match(textOf(chunks), /permission=selected\/allow/)
  assert.equal(approvalCalls, 0)
  const log = await area.readLog()
  assert.deepEqual(log.find(row => row.kind === 'permission').result, {
    outcome: { outcome: 'selected', optionId: 'allow' },
  })
})

test('the read-only DSH permission preset allows read-only ACP requests and denies writes', async t => {
  const area = await makeTestArea(t)
  let approvalCalls = 0
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async () => {
      approvalCalls += 1
      return 'allowed-once'
    },
  })
  installPermissionPresets(ctx, () => 'read-only')
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'read-only-session', area.dir)

  const cases = [
    ['u-read', 'read', 'allow'],
    ['u-search', 'search', 'allow'],
    ['u-fetch', 'fetch', 'allow'],
    ['u-edit', 'edit', 'deny'],
    ['u-execute', 'execute', 'allow'],
    ['u-other', 'other', 'deny'],
  ]
  for (const [id, kind, expected] of cases) {
    const chunks = await collect(pool.stream(options('read-only-session', [
      userMessage(id, `[[permission]] [[permission-kind:${kind}]] request`),
    ]), mode))
    assert.match(textOf(chunks), new RegExp(`permission=selected/${expected}`), `kind ${kind}`)
  }
  assert.equal(approvalCalls, 0)
  const results = (await area.readLog())
    .filter(row => row.kind === 'permission')
    .map(row => row.result?.outcome?.optionId)
  assert.deepEqual(results, ['allow', 'allow', 'allow', 'deny', 'allow', 'deny'])
})

test('the workspace-write DSH permission preset keeps asking for outside-workspace mutating ACP requests', async t => {
  const area = await makeTestArea(t)
  const requests = []
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async request => {
      requests.push(request)
      return 'allowed-once'
    },
  })
  installPermissionPresets(ctx, () => 'workspace-write')
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'workspace-session', area.dir)

  const chunks = await collect(pool.stream(options('workspace-session', [
    userMessage('u1', '[[permission]] [[permission-kind:edit]] edit a file'),
  ]), mode))
  assert.match(textOf(chunks), /permission=selected\/allow/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].toolName, 'acp.edit')
})

test('workspace-write asks when file-edit paths are unavailable', async t => {
  const area = await makeTestArea(t)
  const requests = []
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async request => {
      requests.push(request)
      return 'allowed-once'
    },
  })
  installPermissionPresets(ctx, () => 'workspace-write')
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'workspace-no-path-session', area.dir)

  const chunks = await collect(pool.stream(options('workspace-no-path-session', [
    userMessage('u1', '[[permission]] [[permission-kind:edit]] [[permission-no-locations]] edit'),
  ]), mode))
  assert.match(textOf(chunks), /permission=selected\/allow/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].toolName, 'acp.edit')
})

test('workspace-write auto-approves read-only ACP kinds, all shell queries, and in-workspace edits', async t => {
  const area = await makeTestArea(t)
  let approvalCalls = 0
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async () => {
      approvalCalls += 1
      return 'allowed-once'
    },
  })
  installPermissionPresets(ctx, () => 'workspace-write')
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'workspace-read-session', area.dir)

  for (const [id, kind] of [['u-read', 'read'], ['u-search', 'search'], ['u-execute', 'execute']]) {
    const chunks = await collect(pool.stream(options('workspace-read-session', [
      userMessage(id, `[[permission]] [[permission-kind:${kind}]] request`),
    ]), mode))
    assert.match(textOf(chunks), /permission=selected\/allow/, kind)
  }
  const commandToken = Buffer.from('git status').toString('base64url')
  const gitChunks = await collect(pool.stream(options('workspace-read-session', [
    userMessage('u-git', `[[permission]] [[permission-command:${commandToken}]] query`),
  ]), mode))
  assert.match(textOf(gitChunks), /permission=selected\/allow/)

  const locationToken = Buffer.from(join(area.dir, 'inside-file.txt')).toString('base64url')
  const editChunks = await collect(pool.stream(options('workspace-read-session', [
    userMessage('u-inside-edit', `[[permission]] [[permission-kind:edit]] [[permission-location:${locationToken}]] edit`),
  ]), mode))
  assert.match(textOf(editChunks), /permission=selected\/allow/)

  assert.equal(approvalCalls, 0)
})

test('autoApproveExecute=false keeps asking for shell requests', async t => {
  const area = await makeTestArea(t)
  const requests = []
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async request => {
      requests.push(request)
      return 'allowed-once'
    },
  })
  installPermissionPresets(ctx, () => 'workspace-write')
  const mode = normalizedMode(area, { permission: 'ask', autoApproveExecute: false })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'workspace-strict-session', area.dir)

  const chunks = await collect(pool.stream(options('workspace-strict-session', [
    userMessage('u1', '[[permission]] list files'),
  ]), mode))
  assert.match(textOf(chunks), /permission=selected\/allow/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].toolName, 'acp.execute')
})

test('Auto review and custom permission combinations fall back to DSH approval instead of auto-allowing', async t => {
  const area = await makeTestArea(t)
  const requests = []
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async request => {
      requests.push(request)
      return 'allowed-once'
    },
  })
  let preset = 'auto'
  installPermissionPresets(ctx, () => preset)
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'fallback-session', area.dir)

  const autoChunks = await collect(pool.stream(options('fallback-session', [
    userMessage('u1', '[[permission]] auto reviewed?'),
  ]), mode))
  assert.match(textOf(autoChunks), /permission=selected\/allow/)
  assert.equal(requests.length, 1)

  preset = 'custom'
  const customChunks = await collect(pool.stream(options('fallback-session', [
    userMessage('u2', '[[permission]] custom combination?'),
  ]), mode))
  assert.match(textOf(customChunks), /permission=selected\/allow/)
  assert.equal(requests.length, 2)
})

test('permission allow and reject policies answer without invoking DSH approvals', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async () => assert.fail('auto policy must not ask DSH approval'),
  })
  ctx.agents.set('policy-session', { id: 'policy-session', session: { header: { cwd: area.dir } } })
  const allowMode = normalizedMode(area, { permission: 'allow' })
  const allowPool = new AcpSessionPool(ctx, [allowMode])
  t.after(() => allowPool.disposeAll())
  const allowed = await collect(allowPool.stream(options('policy-session', [
    userMessage('u1', '[[permission]] allowed'),
  ]), allowMode))
  assert.match(textOf(allowed), /permission=selected\/allow/)

  const rejectMode = normalizedMode(area, { provider: 'reject-provider', preset: 'reject-preset', permission: 'reject' })
  const rejectPool = new AcpSessionPool(ctx, [rejectMode])
  t.after(() => rejectPool.disposeAll())
  const rejected = await collect(rejectPool.stream({
    ...options('policy-session', [userMessage('u1', '[[permission]] rejected')]),
    provider: 'reject-provider',
  }, rejectMode))
  assert.match(textOf(rejected), /permission=selected\/deny/)
})

test('ACP form elicitations use the host session question UI and return typed content', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'elicit-session', area.dir)
  const asked = []
  ctx.userQuestions = {
    async ask(request) {
      asked.push(request)
      return {
        answers: [
          { id: 'target', selected: ['production'] },
          { id: 'tags', selected: ['API'], custom: 'worker' },
          { id: 'note', selected: [], custom: 'ship it' },
        ],
      }
    },
  }

  const chunks = await collect(pool.stream(options('elicit-session', [
    userMessage('u1', '[[elicit]] ask the user'),
  ]), mode))

  assert.equal(asked.length, 1)
  assert.equal(asked[0].agent.id, 'elicit-session')
  assert.deepEqual(asked[0].questions.map(question => question.id), ['target', 'tags', 'note'])
  assert.deepEqual(asked[0].questions[0].options.map(option => option.label), ['staging', 'production'])
  assert.equal(asked[0].questions[1].multiSelect, true)
  assert.match(textOf(chunks), /"action":"accept"/)

  const log = await area.readLog()
  assert.deepEqual(log.find(row => row.kind === 'initialize').clientCapabilities, {
    elicitation: { form: {} },
  })
  assert.deepEqual(log.find(row => row.kind === 'elicitation').result, {
    action: 'accept',
    content: {
      target: 'production',
      tags: ['api', 'worker'],
      note: 'ship it',
    },
  })
})

test('ACP elicitation merges a paired Other property into the choice question', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'elicit-other-session', area.dir)
  const asked = []
  ctx.userQuestions = {
    async ask(request) {
      asked.push(request)
      return { answers: [{ id: 'q1', selected: [], custom: 'Purple' }] }
    },
  }

  const chunks = await collect(pool.stream(options('elicit-other-session', [
    userMessage('u1', '[[elicit-other]] ask the user'),
  ]), mode))

  assert.equal(asked.length, 1)
  assert.deepEqual(asked[0].questions.map(question => question.id), ['q1'])
  assert.deepEqual(asked[0].questions[0].options.map(option => option.label), ['Red', 'Blue'])
  assert.match(textOf(chunks), /elicit-other=.*"q1_other":"Purple"/)
  const log = await area.readLog()
  assert.deepEqual(log.find(row => row.kind === 'elicit-other').result, {
    action: 'accept',
    content: { q1_other: 'Purple' },
  })
})

test('Codex user-input permission requests use DSH selection dialogs instead of auto-approval', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, { permission: 'allow' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'question-session', area.dir)
  const asked = []
  ctx.userQuestions = {
    async ask(request) {
      asked.push(request)
      return { answers: [{ id: 'scope', selected: ['Tier1+2'] }] }
    },
  }

  const chunks = await collect(pool.stream(options('question-session', [
    userMessage('u1', '[[user-input-permission]] ask me'),
  ]), mode))

  assert.match(textOf(chunks), /question=selected\/opt-2/)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].agent.id, 'question-session')
  assert.deepEqual(asked[0].questions, [{
    id: 'scope',
    header: 'Scope',
    question: 'Which scope?',
    options: [
      { label: 'Tier1', description: 'must-have only' },
      { label: 'Tier1+2', description: 'must + should' },
      { label: 'Cancel' },
    ],
  }])
  const log = await area.readLog()
  assert.deepEqual(log.find(row => row.kind === 'user-input-permission').result, {
    outcome: { outcome: 'selected', optionId: 'opt-2' },
  })
})

test('a resumed DSH conversation bootstraps a new ACP process with a bounded transcript', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const firstPool = new AcpSessionPool(ctx, [mode])
  t.after(() => firstPool.disposeAll())
  sessionAgent(ctx, 'resume-session', area.dir)

  const first = await collect(firstPool.stream(options('resume-session', [
    systemMessage('system secret'),
    userMessage('u1', 'earlier question'),
  ]), mode))
  assert.equal(textOf(first), 'ECHO(1): earlier question')
  await firstPool.disposeAll()

  // Simulate a Host restart: a fresh pool has no in-memory ACP session.
  const secondPool = new AcpSessionPool(ctx, [mode])
  t.after(() => secondPool.disposeAll())
  const second = await collect(secondPool.stream(options('resume-session', [
    systemMessage('system secret'),
    runtimeMessage('r1', 'runtime secret'),
    userMessage('u1', 'earlier question'),
    assistantMessage('a1', 'earlier answer'),
    userMessage('u2', 'current question'),
  ]), mode))
  assert.equal(lastChunk(second).reason.kind, 'stop')
  const log = await area.readLog()
  const created = log.filter(row => row.kind === 'new')
  const prompts = log.filter(row => row.kind === 'prompt')
  assert.equal(created.length, 2)
  assert.equal(prompts.length, 2)
  assert.notEqual(prompts[0].sessionId, prompts[1].sessionId)
  const bootstrapText = prompts[1].blocks[0].text
  assert.match(bootstrapText, /<prior_conversation>/)
  assert.match(bootstrapText, /User: earlier question/)
  assert.match(bootstrapText, /Assistant: earlier answer/)
  assert.match(bootstrapText, /current question/)
  assert.equal(bootstrapText.includes('system secret'), false)
  assert.equal(bootstrapText.includes('runtime secret'), false)
})

test('cancelling the DSH request emits an aborted finish and cleans up without waiting for a slow agent', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'cancel-session', area.dir)

  const controller = new AbortController()
  const iterator = pool.stream(options('cancel-session', [
    userMessage('u1', '[[slow]]'),
  ], { signal: controller.signal }), mode)[Symbol.asyncIterator]()

  const seen = []
  const first = await iterator.next()
  assert.equal(first.done, false)
  seen.push(first.value)
  const second = await iterator.next()
  assert.equal(second.done, false)
  seen.push(second.value)
  assert.equal(second.value.type, 'text-delta')
  assert.equal(second.value.text, 'slow-start')
  controller.abort()
  const started = Date.now()
  while (true) {
    const step = await iterator.next()
    if (step.done) break
    seen.push(step.value)
  }
  assert.ok(Date.now() - started < 2500, 'cancellation should not wait for the external turn timeout')
  assert.equal(lastChunk(seen).type, 'finish')
  assert.equal(lastChunk(seen).reason.kind, 'aborted')
  await waitFor(() => !pool.allStates.size, 2000)
})

test('max_turn_requests is a terminal error after streaming partial text', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'limit-session', area.dir)

  const chunks = await collect(pool.stream(options('limit-session', [
    userMessage('u1', '[[max-turns]]'),
  ]), mode))
  assert.equal(textOf(chunks), 'partial')
  assert.equal(lastChunk(chunks).reason.kind, 'error')
  assert.equal(lastChunk(chunks).reason.failure.code, 'ACP_MAX_TURN_REQUESTS')
})

test('the dedicated ACP route refuses another Agent preset instead of silently taking it over', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  sessionAgent(ctx, 'standard-session', area.dir)
  const agent = ctx.agents.get('standard-session')
  agent.ctx = { preset: 'standard' }
  ctx.agentPresets = {
    composedPreset: agentCtx => agentCtx.preset,
    presetForSession: () => null,
  }
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())

  const refused = await collect(pool.stream(options('standard-session', [
    userMessage('u1', 'this must not reach ACP from Standard'),
  ]), mode))
  assert.equal(lastChunk(refused).reason.kind, 'error')
  assert.equal(lastChunk(refused).reason.failure.code, 'ACP_MODE_PRESET_MISMATCH')
  assert.match(lastChunk(refused).reason.failure.message, /reserved for the "fake-acp" Agent preset/)
  assert.equal((await area.readLog()).length, 0)

  agent.ctx.preset = 'fake-acp'
  const allowed = await collect(pool.stream(options('standard-session', [
    userMessage('u1', 'now the matching preset'),
  ]), mode))
  assert.equal(textOf(allowed), 'ECHO(1): now the matching preset')
  assert.equal(lastChunk(allowed).reason.kind, 'stop')
})

test('DSH permission presets synchronize to the ACP session mode via configOptions and set_mode', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  let preset = 'read-only'
  installPermissionPresets(ctx, () => preset)
  const configMode = normalizedMode(area, {
    env: { FAKE_ACP_LOG: area.logPath, FAKE_ACP_MODE_STYLE: 'configOptions' },
  })
  const pool = new AcpSessionPool(ctx, [configMode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'mode-sync-session', area.dir)

  await collect(pool.stream(options('mode-sync-session', [userMessage('u1', 'first')]), configMode))
  // Repeating the same preset does not emit a redundant mode switch.
  await collect(pool.stream(options('mode-sync-session', [
    userMessage('u1', 'first'),
    assistantMessage('a1', 'ECHO(1): first'),
    userMessage('u2', 'second'),
  ]), configMode))

  preset = 'workspace-write'
  await collect(pool.stream(options('mode-sync-session', [
    userMessage('u1', 'first'),
    assistantMessage('a1', 'ECHO(1): first'),
    userMessage('u2', 'second'),
    assistantMessage('a2', 'ECHO(2): second'),
    userMessage('u3', 'third'),
  ]), configMode))

  preset = 'danger-full-access'
  await collect(pool.stream(options('mode-sync-session', [
    userMessage('u1', 'first'),
    assistantMessage('a1', 'ECHO(1): first'),
    userMessage('u2', 'second'),
    assistantMessage('a2', 'ECHO(2): second'),
    userMessage('u3', 'third'),
    assistantMessage('a3', 'ECHO(3): third'),
    userMessage('u4', 'fourth'),
  ]), configMode))

  const modeChanges = (await area.readLog())
    .filter(row => row.kind === 'set-config-option' && row.configId === 'mode')
    .map(row => row.value)
  assert.deepEqual(modeChanges, ['read-only', 'workspace-write', 'agent-full-access'])

  // Also verify fallback to session/set_mode when the agent advertises session.modes.
  const setModeArea = await makeTestArea(t)
  const setModeCtx = makePoolContext({ dir: setModeArea.dir })
  let setModePreset = 'workspace-write'
  installPermissionPresets(setModeCtx, () => setModePreset)
  const setModeConfig = normalizedMode(setModeArea, {
    provider: 'set-mode-acp',
    preset: 'set-mode-acp',
    env: { FAKE_ACP_LOG: setModeArea.logPath, FAKE_ACP_MODE_STYLE: 'set-mode' },
  })
  const setModePool = new AcpSessionPool(setModeCtx, [setModeConfig])
  t.after(() => setModePool.disposeAll())
  sessionAgent(setModeCtx, 'set-mode-session', setModeArea.dir)

  await collect(setModePool.stream({
    ...options('set-mode-session', [userMessage('u1', 'via set_mode')]),
    provider: 'set-mode-acp',
  }, setModeConfig))
  setModePreset = 'read-only'
  await collect(setModePool.stream({
    ...options('set-mode-session', [
      userMessage('u1', 'via set_mode'),
      assistantMessage('a1', 'ECHO(1): via set_mode'),
      userMessage('u2', 'now read-only'),
    ]),
    provider: 'set-mode-acp',
  }, setModeConfig))

  const setModes = (await setModeArea.readLog())
    .filter(row => row.kind === 'set-mode')
    .map(row => row.modeId)
  assert.deepEqual(setModes, ['workspace-write', 'read-only'])
})

test('workspace-write rejects tilde home escapes and cross-boundary moves, while accepting in-workspace file:// targets', async t => {
  const area = await makeTestArea(t)
  const requests = []
  const ctx = makePoolContext({
    dir: area.dir,
    approval: async request => {
      requests.push(request)
      return 'allowed-once'
    },
  })
  installPermissionPresets(ctx, () => 'workspace-write')
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'path-boundary-session', area.dir)

  // ~/outside.txt must expand to the home directory and require approval.
  const tildeRaw = Buffer.from(JSON.stringify({ path: '~/outside.txt' })).toString('base64url')
  await collect(pool.stream(options('path-boundary-session', [
    userMessage('u1', `[[permission]] [[permission-kind:edit]] [[permission-no-locations]] [[permission-raw:${tildeRaw}]] edit home`),
  ]), mode))
  assert.equal(requests.length, 1)

  // A move whose destination leaves the workspace must also require approval.
  const crossMoveRaw = Buffer.from(JSON.stringify({
    old_path: join(area.dir, 'inside.txt'),
    new_path: '/tmp/outside-move-target.txt',
  })).toString('base64url')
  await collect(pool.stream(options('path-boundary-session', [
    userMessage('u2', `[[permission]] [[permission-kind:move]] [[permission-no-locations]] [[permission-raw:${crossMoveRaw}]] move out`),
  ]), mode))
  assert.equal(requests.length, 2)

  // A move fully inside the workspace (including file:// URI) is auto-approved.
  const insideMoveRaw = Buffer.from(JSON.stringify({
    old_path: `file://${join(area.dir, 'a.txt')}`,
    new_path: join(area.dir, 'b.txt'),
  })).toString('base64url')
  const okMove = await collect(pool.stream(options('path-boundary-session', [
    userMessage('u3', `[[permission]] [[permission-kind:move]] [[permission-no-locations]] [[permission-raw:${insideMoveRaw}]] move in`),
  ]), mode))
  assert.match(textOf(okMove), /permission=selected\/allow/)
  assert.equal(requests.length, 2)
})

test('read-only unwraps shell-wrapper argv arrays for conservative read-only queries', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  installPermissionPresets(ctx, () => 'read-only')
  const mode = normalizedMode(area, { permission: 'ask' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'argv-readonly-session', area.dir)

  const safeArgv = Buffer.from(JSON.stringify({ argv: ['/bin/zsh', '-lc', 'ls -la | head -n 5'] })).toString('base64url')
  const safeChunks = await collect(pool.stream(options('argv-readonly-session', [
    userMessage('u1', `[[permission]] [[permission-kind:execute]] [[permission-raw:${safeArgv}]] list`),
  ]), mode))
  assert.match(textOf(safeChunks), /permission=selected\/allow/)

  const unsafeArgv = Buffer.from(JSON.stringify({ argv: ['/bin/zsh', '-lc', 'rm -rf build'] })).toString('base64url')
  const unsafeChunks = await collect(pool.stream(options('argv-readonly-session', [
    userMessage('u2', `[[permission]] [[permission-kind:execute]] [[permission-raw:${unsafeArgv}]] delete`),
  ]), mode))
  assert.match(textOf(unsafeChunks), /permission=selected\/deny/)
})

test('invalid model or effort selection does not destroy the live ACP session', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'keep-alive-session', area.dir)

  const first = await collect(pool.stream(options('keep-alive-session', [
    userMessage('u1', 'first'),
  ]), mode))
  assert.equal(textOf(first), 'ECHO(1): first')

  const bad = await collect(pool.stream(options('keep-alive-session', [
    userMessage('u1', 'first'),
    assistantMessage('a1', 'ECHO(1): first'),
    userMessage('u2', 'bad effort'),
  ], { model: 'fake-fast', reasoningEffort: 'medium' }), mode))
  assert.equal(lastChunk(bad).reason.kind, 'error')

  // The same ACP session must still handle the next valid turn (promptIndex 2).
  const recovered = await collect(pool.stream(options('keep-alive-session', [
    userMessage('u1', 'first'),
    assistantMessage('a1', 'ECHO(1): first'),
    userMessage('u2', 'recovered'),
  ], { model: 'fake-fast', reasoningEffort: 'high' }), mode))
  assert.equal(textOf(recovered), 'ECHO(2): recovered')
  const log = await area.readLog()
  assert.equal(log.filter(row => row.kind === 'new').length, 1)
})

test('history rollback or in-place edit resets the ACP subprocess and bootstraps the updated transcript', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'rollback-session', area.dir)

  await collect(pool.stream(options('rollback-session', [
    userMessage('u1', 'turn one'),
  ]), mode))
  await collect(pool.stream(options('rollback-session', [
    userMessage('u1', 'turn one'),
    assistantMessage('a1', 'ECHO(1): turn one'),
    userMessage('u2', 'turn two to be rolled back'),
  ]), mode))

  // Roll back u2 and replace it with u3: the ACP subprocess must be recreated.
  const rolledBack = await collect(pool.stream(options('rollback-session', [
    userMessage('u1', 'turn one'),
    assistantMessage('a1', 'ECHO(1): turn one'),
    userMessage('u3', 'branched turn'),
  ]), mode))
  assert.equal(lastChunk(rolledBack).reason.kind, 'stop')

  // Edit u3 in place (same id, different text): must also recreate the subprocess.
  const edited = await collect(pool.stream(options('rollback-session', [
    userMessage('u1', 'turn one'),
    assistantMessage('a1', 'ECHO(1): turn one'),
    userMessage('u3', 'edited branched turn'),
  ]), mode))
  assert.equal(lastChunk(edited).reason.kind, 'stop')

  const log = await area.readLog()
  const created = log.filter(row => row.kind === 'new')
  const prompts = log.filter(row => row.kind === 'prompt')
  assert.equal(created.length, 3)
  assert.notEqual(prompts[1].sessionId, prompts[2].sessionId)
  assert.notEqual(prompts[2].sessionId, prompts[3].sessionId)
  assert.match(prompts[2].blocks[0].text, /<prior_conversation>[\s\S]*turn one[\s\S]*<\/prior_conversation>/)
  assert.doesNotMatch(prompts[2].blocks[0].text, /turn two to be rolled back/)
  assert.match(prompts[3].blocks[0].text, /edited branched turn/)
})

test('resource_link and embedded text resource chunks are rendered into assistant text', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'resource-session', area.dir)

  const chunks = await collect(pool.stream(options('resource-session', [
    userMessage('u1', '[[resource-output]]'),
  ]), mode))
  assert.equal(lastChunk(chunks).reason.kind, 'stop')
  assert.equal(textOf(chunks), 'See [spec.md](/Users/fake/spec.md) and embedded-note')
})

test('a non-cancellation error during steering surfaces as an error instead of completing normally', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  sessionAgent(ctx, 'steer-error-session', area.dir)

  const streamPromise = collect(pool.stream(options('steer-error-session', [
    userMessage('u1', '[[steer-fail]]'),
  ]), mode))
  assert.equal(await waitFor(async () => (await area.readLog()).some(row => row.kind === 'prompt')), true)
  assert.equal(pool.interruptForSteering('steer-error-session'), true)
  const chunks = await streamPromise
  assert.equal(lastChunk(chunks).reason.kind, 'error')
  assert.match(lastChunk(chunks).reason.failure.message, /upstream backend crashed during turn/)
})

test('answered ACP form elicitations record a native user-question-reply message without replaying it', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  const agent = sessionAgent(ctx, 'elicit-record-session', area.dir)
  const appended = []
  agent.session.append = (type, data, opts) => {
    appended.push({ type, data, opts })
    return { type, data, ...opts }
  }
  ctx.userQuestions = {
    async ask() {
      return {
        answers: [
          { id: 'target', selected: ['production'] },
          { id: 'tags', selected: ['API'] },
          { id: 'note', selected: [], custom: 'ship it' },
        ],
      }
    },
  }

  const first = await collect(pool.stream(options('elicit-record-session', [
    userMessage('u1', '[[elicit]] ask me'),
  ]), mode))
  assert.equal(lastChunk(first).reason.kind, 'stop')
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'user/message')
  assert.deepEqual(appended[0].opts, { surfaceOp: 'append' })
  assert.equal(appended[0].data.role, 'user')
  assert.equal(appended[0].data.source.kind, 'user-question-reply')
  assert.equal(appended[0].data.source.outcome, 'answered')
  const payload = JSON.parse(appended[0].data.content[0].text)
  assert.equal(payload.kind, 'answer_to_pending_question')
  assert.equal(payload.tool, 'ask_user_question')
  assert.deepEqual(payload.questions.map(question => question.id), ['target', 'tags', 'note'])
  assert.deepEqual(payload.answers, [
    { id: 'target', selected: ['production'] },
    { id: 'tags', selected: ['API'] },
    { id: 'note', selected: [], custom: 'ship it' },
  ])

  // A host-only extra step carrying the recorded reply must complete empty
  // without resetting or re-sending to the ACP session.
  const noNew = await collect(pool.stream(options('elicit-record-session', [
    userMessage('u1', '[[elicit]] ask me'),
    appended[0].data,
    assistantMessage('a1', textOf(first)),
    runtimeMessage('rt1', 'runtime update'),
  ]), mode))
  assert.equal(textOf(noNew), '')
  assert.equal(lastChunk(noNew).reason.kind, 'stop')

  // Next human turn must keep the same ACP subprocess and forward only u2.
  const second = await collect(pool.stream(options('elicit-record-session', [
    userMessage('u1', '[[elicit]] ask me'),
    appended[0].data,
    assistantMessage('a1', textOf(first)),
    userMessage('u2', 'follow up'),
  ]), mode))
  assert.equal(textOf(second), 'ECHO(2): follow up')
  const log = await area.readLog()
  assert.equal(log.filter(row => row.kind === 'new').length, 1)
  assert.equal(log.filter(row => row.kind === 'prompt').length, 2)
})

test('Codex user-input permission answers record a user-question-reply message only when accepted', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area, { permission: 'allow' })
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  const agent = sessionAgent(ctx, 'perm-question-record-session', area.dir)
  const appended = []
  agent.session.append = (type, data, opts) => {
    appended.push({ type, data, opts })
    return { type, data, ...opts }
  }
  let choice = 'Tier1+2'
  ctx.userQuestions = {
    async ask() {
      return { answers: [{ id: 'scope', selected: [choice] }] }
    },
  }

  await collect(pool.stream(options('perm-question-record-session', [
    userMessage('u1', '[[user-input-permission]] first'),
  ]), mode))
  assert.equal(appended.length, 1)
  assert.equal(appended[0].data.source.kind, 'user-question-reply')
  const payload = JSON.parse(appended[0].data.content[0].text)
  assert.deepEqual(payload.questions, [{ id: 'scope', question: 'Which scope?', header: 'Scope' }])
  assert.deepEqual(payload.answers, [{ id: 'scope', selected: ['Tier1+2'] }])

  choice = 'Cancel'
  await collect(pool.stream(options('perm-question-record-session', [
    userMessage('u1', '[[user-input-permission]] first'),
    appended[0].data,
    assistantMessage('a1', 'done'),
    userMessage('u2', '[[user-input-permission]] second'),
  ]), mode))
  assert.equal(appended.length, 1)
})

test('Codex async elicitation answered after turn end queues a DSH followup turn and closes the elicitation cleanly', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  const agent = sessionAgent(ctx, 'codex-async-idle-session', area.dir)
  const followups = []
  agent.followup = message => { followups.push(message) }

  let resolveAnswer
  let askOpened
  const askOpenedPromise = new Promise(resolve => { askOpened = resolve })
  ctx.userQuestions = {
    ask() {
      askOpened()
      return new Promise(resolve => { resolveAnswer = resolve })
    },
  }

  const first = await collect(pool.stream(options('codex-async-idle-session', [
    userMessage('u1', '[[codex-async-elicit]] plan this'),
  ]), mode))
  assert.equal(lastChunk(first).reason.kind, 'stop')
  await askOpenedPromise

  // Answer after Turn 1 already finished (no activeTurn).
  resolveAnswer({ answers: [{ id: 'q1', selected: ['Layout B'] }] })
  assert.equal(await waitFor(() => followups.length === 1), true)
  assert.equal(await waitFor(async () => (await area.readLog()).some(row => row.kind === 'codex-async-elicit')), true)

  const replyMessage = followups[0]
  assert.equal(replyMessage.role, 'user')
  assert.equal(replyMessage.source.kind, 'user-question-reply')
  assert.equal(replyMessage.source.outcome, 'answered')
  const payload = JSON.parse(replyMessage.content[0].text)
  assert.deepEqual(payload.questions, [{ id: 'q1', question: 'Which layout should I use?' }])
  assert.deepEqual(payload.answers, [{ id: 'q1', selected: ['Layout B'] }])

  const logBeforeFollowup = await area.readLog()
  assert.deepEqual(logBeforeFollowup.find(row => row.kind === 'codex-async-elicit').result, {
    action: 'accept',
    content: {},
  })

  // DSH now runs Turn 2 with the queued user-question-reply message.
  const second = await collect(pool.stream(options('codex-async-idle-session', [
    userMessage('u1', '[[codex-async-elicit]] plan this'),
    assistantMessage('a1', textOf(first)),
    replyMessage,
  ]), mode))
  assert.equal(lastChunk(second).reason.kind, 'stop')
  assert.equal(textOf(second), 'ECHO(2): > Which layout should I use?\n\nLayout B')
  const log = await area.readLog()
  assert.equal(log.filter(row => row.kind === 'new').length, 1)
})

test('Codex async elicitation answered while the turn is still running records the reply and returns its content', async t => {
  const area = await makeTestArea(t)
  const ctx = makePoolContext({ dir: area.dir })
  const mode = normalizedMode(area)
  const pool = new AcpSessionPool(ctx, [mode])
  t.after(() => pool.disposeAll())
  const agent = sessionAgent(ctx, 'codex-async-active-session', area.dir)
  const appended = []
  const followups = []
  agent.session.append = (type, data, opts) => {
    appended.push({ type, data, opts })
    return { type, data, ...opts }
  }
  agent.followup = message => { followups.push(message) }
  ctx.userQuestions = {
    async ask() {
      return { answers: [{ id: 'q1', selected: [], custom: 'Use compact layout' }] }
    },
  }

  const first = await collect(pool.stream(options('codex-async-active-session', [
    userMessage('u1', '[[codex-async-elicit]] [[codex-async-wait]] plan this'),
  ]), mode))
  assert.equal(lastChunk(first).reason.kind, 'stop')
  assert.equal(followups.length, 0)
  assert.equal(appended.length, 1)
  assert.equal(appended[0].data.source.kind, 'user-question-reply')
  const log = await area.readLog()
  assert.deepEqual(log.find(row => row.kind === 'codex-async-elicit').result, {
    action: 'accept',
    content: { q1: 'None of the above', q1_note: 'Use compact layout' },
  })
})
