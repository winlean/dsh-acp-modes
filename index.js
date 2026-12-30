/**
 * DSH fixed modes backed by external Agent Client Protocol CLIs.
 *
 * The plugin registers one dedicated DSH LLM route per configured ACP CLI and
 * pins sessions using its Agent preset to that route at the start of every
 * turn. DSH therefore keeps its normal session, transcript, cancellation and
 * approval surfaces, while the external CLI owns the prompt, model and tools.
 */

import z from '@deepseek-ai/schemastery'
import { AcpSessionPool } from './acp-session.js'
import { McpToolBridge } from './mcp-bridge.js'
import { isHumanUserMessage } from './prompt.js'

export const name = 'acp-modes'
export const inject = ['llm', 'agents', 'agentPresets', 'subprocess']

const ModeSchema = z.object({
  preset: z.string().min(1).required().description('Agent preset id that selects this fixed mode.'),
  provider: z.string().min(1).required().description('Unique DSH LLM provider route for this mode.'),
  model: z.string().min(1).required().description('Dedicated model id advertised on that route.'),
  displayName: z.string().description('Provider name shown in DSH model surfaces.'),
  modelName: z.string().description('Model name shown in DSH model surfaces.'),
  modelsFile: z.string().description('Optional JSON file listing the CLI-visible model ids, per-model context windows, and supported reasoning levels (for example Codex models_cache.json); hidden or unsupported entries are filtered out, context_window/effective_context_window_percent become the advertised model capacity, and supported_reasoning_levels replace per-model ACP probing when complete.'),
  command: z.string().min(1).required().description('ACP agent executable, absolute path, ~/path, or PATH name.'),
  args: z.array(z.string()).default([]).description('Arguments that start the ACP stdio server.'),
  permission: z.union(['ask', 'allow', 'reject']).default('ask').description('How ACP tool permission requests are answered.'),
  permissionModes: z.dict(z.string()).default({}).description('Optional mapping from DSH permission preset ids (such as read-only, workspace-write, auto, danger-full-access, custom) to external ACP session mode ids synchronized before each prompt.'),
  autoApproveExecute: z.boolean().default(true).description('Under DSH read-only or workspace-write permission presets, auto-approve execute requests: all of them under workspace-write, and only the conservative read-only shell allowlist under read-only. Set false to ask or deny every execute request.'),
  env: z.dict(z.string()).default({}).description('Explicit environment entries for the child process.'),
  supportsImages: z.boolean().default(false).description('Advertise image input in DSH and forward stored user images as ACP image blocks.'),
  contextWindow: z.number().default(1_048_576).description('Fallback context window advertised for the dedicated model route; a per-model modelsFile value or an ACP usage_update size takes precedence.'),
  mcpTools: z.array(z.string()).default([]).description(
    'DSH tool name patterns exposed to this ACP mode through the built-in MCP tool bridge '
      + '(for example mcp__notion__* or mcp__*); leave empty to disable the bridge. '
      + 'Tools run under this DSH session\'s tool policy and reuse DSH connector authorization.',
  ),
  startupTimeoutMs: z.number().default(30_000).description('Maximum wait for ACP initialize and session/new.'),
  disposeEofGraceMs: z.number().default(6_000).description('Grace period after closing child stdin before termination.'),
  disposeGraceMs: z.number().default(3_000).description('Termination-escalation and cancellation cleanup grace.'),
  maxBootstrapChars: z.number().default(120_000).description('Maximum prior-transcript characters replayed after a restart.'),
})

const ClientModeSchema = z.object({
  preset: z.string().min(1).required().description('ACP Agent preset id.'),
  provider: z.string().min(1).required().description('ACP LLM provider id.'),
})

/** Validated bundle configuration accepted by the DSH loader. */
export const Config = z.object({
  modes: z.array(ModeSchema).required().description('ACP modes to expose. Each mode needs a matching Agent preset declaration in the bundle patch.'),
  clientModes: z.array(ClientModeSchema).default([]).volatile().description(
    'Safe ACP preset/provider pairs exposed to the browser model picker. '
      + 'Keep this in sync with modes when adding an ACP mode; the client uses it to hide unrelated providers.',
  ),
})

const DEFAULTS = {
  args: [],
  permission: 'ask',
  permissionModes: {},
  autoApproveExecute: true,
  env: {},
  supportsImages: false,
  contextWindow: 1_048_576,
  mcpTools: [],
  startupTimeoutMs: 30_000,
  disposeEofGraceMs: 6_000,
  disposeGraceMs: 3_000,
  maxBootstrapChars: 120_000,
}

function positiveNumber(label, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`acp-modes: ${label} must be a positive finite number`)
  }
  return value
}

/**
 * Whether a Session event admits a human steering message into the next-step
 * inbox. Queued follow-ups use next-turn, and injected context carries a
 * non-user source, so neither interrupts the running ACP prompt.
 */
export function isSteeringSplice(event) {
  if (event?.type !== 'agent/inbox/spliced') return false
  if (event.data?.target !== 'next-step') return false
  return Array.isArray(event.data.inserted) && event.data.inserted.some(isHumanUserMessage)
}

/**
 * Apply defaults and enforce the invariants that make route and preset lookup
 * unambiguous. Kept separate from apply() so direct tests do not need a Loader.
 */
export function normalizeConfig(raw) {
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.modes) || raw.modes.length === 0) {
    throw new Error('acp-modes: config.modes must be a non-empty array')
  }
  const seenPresets = new Set()
  const seenProviders = new Set()
  const modes = raw.modes.map((item, index) => {
    if (item === null || typeof item !== 'object') throw new Error(`acp-modes: modes[${index}] must be an object`)
    const mode = { ...DEFAULTS, ...item }
    for (const key of ['preset', 'provider', 'model', 'command']) {
      if (typeof mode[key] !== 'string' || mode[key].trim().length === 0) {
        throw new Error(`acp-modes: modes[${index}].${key} must be a non-empty string`)
      }
    }
    if (!['ask', 'allow', 'reject'].includes(mode.permission)) {
      throw new Error(`acp-modes: modes[${index}].permission must be ask, allow, or reject`)
    }
    if (mode.permissionModes === null || typeof mode.permissionModes !== 'object' || Array.isArray(mode.permissionModes)
      || Object.values(mode.permissionModes).some(value => typeof value !== 'string' || value.trim().length === 0)) {
      throw new Error(`acp-modes: modes[${index}].permissionModes must map preset names to non-empty strings`)
    }
    if (typeof mode.autoApproveExecute !== 'boolean') {
      throw new Error(`acp-modes: modes[${index}].autoApproveExecute must be a boolean`)
    }
    if (!Array.isArray(mode.args) || mode.args.some(arg => typeof arg !== 'string')) {
      throw new Error(`acp-modes: modes[${index}].args must be an array of strings`)
    }
    if (!Array.isArray(mode.mcpTools) || mode.mcpTools.some(pattern => typeof pattern !== 'string' || pattern.length === 0)) {
      throw new Error(`acp-modes: modes[${index}].mcpTools must be an array of non-empty strings`)
    }
    if (mode.env === null || typeof mode.env !== 'object' || Array.isArray(mode.env)
      || Object.values(mode.env).some(value => typeof value !== 'string')) {
      throw new Error(`acp-modes: modes[${index}].env must map names to strings`)
    }
    if (typeof mode.supportsImages !== 'boolean') {
      throw new Error(`acp-modes: modes[${index}].supportsImages must be a boolean`)
    }
    mode.displayName = typeof mode.displayName === 'string' && mode.displayName.trim()
      ? mode.displayName
      : mode.provider
    mode.modelName = typeof mode.modelName === 'string' && mode.modelName.trim()
      ? mode.modelName
      : mode.model
    if (mode.modelsFile !== undefined
      && (typeof mode.modelsFile !== 'string' || mode.modelsFile.trim().length === 0)) {
      throw new Error(`acp-modes: modes[${index}].modelsFile must be a non-empty string when provided`)
    }
    for (const key of ['contextWindow', 'startupTimeoutMs', 'disposeEofGraceMs', 'disposeGraceMs', 'maxBootstrapChars']) {
      positiveNumber(`modes[${index}].${key}`, mode[key])
    }
    if (seenPresets.has(mode.preset)) throw new Error(`acp-modes: duplicate preset id "${mode.preset}"`)
    if (seenProviders.has(mode.provider)) throw new Error(`acp-modes: duplicate provider id "${mode.provider}"`)
    seenPresets.add(mode.preset)
    seenProviders.add(mode.provider)
    return {
      ...mode,
      args: [...mode.args],
      permissionModes: { ...mode.permissionModes },
      mcpTools: [...mode.mcpTools],
      env: { ...mode.env },
    }
  })
  return { ...raw, modes }
}

/** A plain adapter object implementing the DSH LLM adapter contract. */
class AcpLlmAdapter {
  constructor(modes, pool) {
    this.pool = pool
    this.byProvider = new Map(modes.map(mode => [mode.provider, mode]))
  }

  modeFor(provider) {
    const mode = this.byProvider.get(provider)
    if (mode === undefined) throw new Error(`acp-modes: provider "${provider}" is not configured`)
    return mode
  }

  providerInfo(provider) {
    const mode = this.modeFor(provider)
    return { id: provider, name: mode.displayName }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  async listModels(provider) {
    const mode = this.modeFor(provider)
    const inputModalities = mode.supportsImages ? ['text', 'image'] : ['text']
    const catalog = await this.pool.getModelCatalog(mode)
    return catalog.models.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      ...(model.description === undefined ? {} : { description: model.description }),
      inputModalities,
    }))
  }

  async resolveModel(provider, model, signal) {
    signal?.throwIfAborted?.()
    const mode = this.modeFor(provider)
    const inputModalities = mode.supportsImages ? ['text', 'image'] : ['text']
    const info = this.pool.describeModel(mode, model)
    const contextWindow = typeof info.contextWindow === 'number'
      && Number.isFinite(info.contextWindow) && info.contextWindow > 0
      ? info.contextWindow
      : mode.contextWindow
    const reasoning = Array.isArray(info.efforts) && info.efforts.length > 0
      ? {
          efforts: info.efforts.map(effort => ({
            id: effort.id,
            name: effort.name,
            ...(effort.description === undefined ? {} : { description: effort.description }),
          })),
          ...(info.defaultEffort === undefined ? {} : { defaultEffort: info.defaultEffort }),
        }
      : undefined
    return {
      provider,
      id: model,
      name: info.name,
      ...(info.description === undefined ? {} : { description: info.description }),
      inputModalities,
      context: { contextWindow },
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  stream(options) {
    return this.pool.stream(options, this.byProvider.get(options.provider))
  }
}

/**
 * Mount fixed ACP modes, their dedicated LLM routes, and the route-pinning
 * listeners. A preset declaration in cordis.patch.yml chooses the label shown
 * in the DSH Agent preset picker; a matching mode entry here supplies the CLI.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const bridge = new McpToolBridge(ctx)
  const pool = new AcpSessionPool(ctx, config.modes, { mcpBridge: bridge })
  const adapter = new AcpLlmAdapter(config.modes, pool)
  const byPreset = new Map(config.modes.map(mode => [mode.preset, mode]))
  const byProvider = new Map(config.modes.map(mode => [mode.provider, mode]))
  const modelLocks = new Map()

  ctx.effect(() => () => pool.disposeAll(), 'acp-modes.sessions')
  ctx.effect(() => () => bridge.close(), 'acp-modes.mcp-bridge')
  ctx.llm.registerAdapter(config.modes.map(mode => mode.provider), adapter)

  const presetOf = agent => {
    try {
      return ctx.agentPresets.composedPreset(agent.ctx)
        ?? ctx.agentPresets.presetForSession(agent.session)
        ?? undefined
    } catch {
      return undefined
    }
  }

  const pin = agent => {
    try {
      const mode = byPreset.get(presetOf(agent))
      if (mode === undefined) return
      const current = agent.model?.current?.()
      const sameProvider = current?.provider === mode.provider
      // While the CLI catalog is loading (or when discovery only produced the
      // single-model fallback), keep an existing model + effort selection
      // intact. Plugin updates reload this plugin before the warm discovery
      // finishes; resetting here would erase every Session's chosen CLI model
      // on each update. Once a real catalog arrives, validate and repair it.
      const valid = sameProvider && (pool.hasAuthoritativeModelCatalog(mode)
        ? pool.isModelOffered(mode, current.model)
          && pool.isEffortOffered(mode, current.model, current.reasoningEffort)
        : typeof current?.model === 'string' && current.model.length > 0)
      if (valid) return
      agent.model?.select?.({ provider: mode.provider, model: pool.defaultModelFor(mode) })
    } catch (error) {
      ctx.logger?.warn?.(`acp-modes: could not pin model route: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  pool.onCatalogUpdated = mode => {
    if (pool.disposed) return
    try {
      ctx.emit?.('llm/models-updated', mode.provider)
    } catch (error) {
      ctx.logger?.warn?.(`acp-modes: could not announce model catalog update: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const agent of ctx.agents.list?.() ?? []) {
      if (byPreset.get(presetOf(agent))?.preset === mode.preset) pin(agent)
    }
  }

  // The model shown before a blank Session enters an ACP preset is restored
  // when that Session switches back to another preset, so Standard never
  // inherits the dedicated ACP route.
  const preAcpModels = new WeakMap()
  const rememberNonAcpModel = agent => {
    try {
      const current = agent.model?.current?.()
      if (current === null || typeof current !== 'object'
        || typeof current.provider !== 'string' || typeof current.model !== 'string'
        || byProvider.has(current.provider)) return
      preAcpModels.set(agent, {
        provider: current.provider,
        model: current.model,
        ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
      })
    } catch {
      // A selection restore is best-effort; the model lock stays authoritative.
    }
  }

  const restoreNonAcpModel = async agent => {
    try {
      if (byPreset.get(presetOf(agent)) !== undefined) return
      const current = agent.model?.current?.()
      if (current === null || typeof current !== 'object' || !byProvider.has(current.provider)) return
      let candidate = preAcpModels.get(agent)
      if (candidate !== undefined && byProvider.has(candidate.provider)) candidate = undefined
      if (candidate === undefined) {
        const fallback = ctx.get('agentDefaultModel')?.currentSelection?.()
        if (fallback !== null && fallback !== undefined && !byProvider.has(fallback.provider)) {
          candidate = {
            provider: fallback.provider,
            model: fallback.model,
            ...(fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort }),
          }
        }
      }
      if (candidate === undefined) {
        const llm = ctx.get('llm')
        for (const provider of llm?.listProviders?.() ?? []) {
          if (byProvider.has(provider.id)) continue
          let models
          try {
            models = await llm.listModels(provider.id)
          } catch {
            continue
          }
          if (models[0] !== undefined) {
            candidate = { provider: provider.id, model: models[0].id }
            break
          }
        }
      }
      if (candidate === undefined) return
      if (byPreset.get(presetOf(agent)) !== undefined) return
      const after = agent.model?.current?.()
      if (after?.provider === candidate.provider && after?.model === candidate.model
        && after?.reasoningEffort === candidate.reasoningEffort) return
      agent.model?.select?.(candidate)
    } catch (error) {
      ctx.logger?.warn?.(`acp-modes: could not restore a non-ACP model after leaving the ACP mode: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ACP mode has no DSH model choice to make. Intercept the Agent's own
  // selection method before sessionController.selectModel appends an event or
  // saves the selection as the global default. This is the actual lock; the
  // session/event microtask below remains a fallback for direct log writers.
  const restoreModelLock = agent => {
    const record = modelLocks.get(agent)
    if (record === undefined) return
    modelLocks.delete(agent)
    try {
      if (record.model.select !== record.guardedSelect) return
      if (record.hadOwnSelect) record.model.select = record.originalSelect
      else delete record.model.select
    } catch (error) {
      ctx.logger?.warn?.(`acp-modes: could not restore model selection: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const lockModel = agent => {
    const model = agent?.model
    if (model === null || typeof model !== 'object' || typeof model.select !== 'function') return
    const existing = modelLocks.get(agent)
    if (existing?.model === model) return
    if (existing !== undefined) restoreModelLock(agent)
    const hadOwnSelect = Object.prototype.hasOwnProperty.call(model, 'select')
    const originalSelect = model.select
    const guardedSelect = selection => {
      const mode = byPreset.get(presetOf(agent))
      if (mode !== undefined) {
        let problem
        if (selection?.provider !== mode.provider) {
          problem = `Model selection is locked by ACP mode "${mode.preset}" to the external CLI. `
            + `Choose one of the models offered by "${mode.displayName}" instead of `
            + `"${String(selection?.provider)}/${String(selection?.model)}".`
        } else if (!pool.isModelOffered(mode, selection?.model)) {
          problem = `Model selection is locked by ACP mode "${mode.preset}". `
            + `"${String(selection?.model)}" is not among the models offered by "${mode.displayName}". `
            + 'Choose one of the CLI\'s listed models.'
        } else if (!pool.isEffortOffered(mode, selection?.model, selection?.reasoningEffort)) {
          problem = `Model selection is locked by ACP mode "${mode.preset}". `
            + `Thinking level "${String(selection?.reasoningEffort)}" is not offered for `
            + `"${String(selection?.model)}" by "${mode.displayName}".`
        }
        if (problem !== undefined) {
          throw new Error(`${problem} / 当前 ACP 模式只允许选择外部 CLI 提供的模型。`)
        }
      } else if (selection !== null && typeof selection === 'object'
        && typeof selection.provider === 'string' && byProvider.has(selection.provider)) {
        const target = byProvider.get(selection.provider)
        throw new Error(
          `Model route "${selection.provider}" is reserved for the "${target.preset}" ACP mode. `
            + 'Switch to that Agent preset or choose another model.',
        )
      }
      return originalSelect.call(model, selection)
    }
    try {
      model.select = guardedSelect
      modelLocks.set(agent, { model, originalSelect, guardedSelect, hadOwnSelect })
    } catch (error) {
      ctx.logger?.warn?.(`acp-modes: could not lock model selection: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Agent methods are patched in place for an immediate, synchronous lock.
  // Restore every wrapper on unload so disabling or upgrading the bundle does
  // not leave stale policy closures on live Agents.
  ctx.effect(() => () => {
    for (const agent of [...modelLocks.keys()]) restoreModelLock(agent)
  }, 'acp-modes.model-locks')

  // sessionController.selectModel normally saves every accepted choice as the
  // global default. A per-session CLI-model choice must not replace the user's
  // future-session default with an ACP route, so handle exactly that case here
  // without the default write. Other selections keep the normal controller
  // path (where modelLocks above can reject or allow them).
  const sessionController = ctx.get('sessionController')
  if (sessionController !== undefined && typeof sessionController.selectModel === 'function') {
    const ownDescriptor = Object.getOwnPropertyDescriptor(sessionController, 'selectModel')
    const originalSelectModel = sessionController.selectModel
    const wrappedSelectModel = async function selectModel(request) {
      if (request === null || typeof request !== 'object'
        || typeof request.sessionId !== 'string' || typeof request.provider !== 'string'
        || !byProvider.has(request.provider)) {
        return originalSelectModel.call(sessionController, request)
      }
      let agent = ctx.agents.get(request.sessionId)
      if (agent === undefined) {
        if (typeof sessionController.resolveAgent !== 'function') {
          return originalSelectModel.call(sessionController, request)
        }
        const resolved = await sessionController.resolveAgent(request.sessionId)
        if (resolved !== null && typeof resolved === 'object' && 'error' in resolved) throw resolved.error
        agent = resolved?.agent
        if (agent === undefined) return originalSelectModel.call(sessionController, request)
      }
      const mode = byPreset.get(presetOf(agent))
      if (mode === undefined || request.provider !== mode.provider) {
        return originalSelectModel.call(sessionController, request)
      }
      const selected = {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      }
      try {
        await ctx.llm.resolveCallConfig(selected)
        agent.model.select(selected)
      } catch (error) {
        if (error?.isDSHRemoteError === true) throw error
        const wrapped = new Error(error instanceof Error ? error.message : String(error), { cause: error })
        wrapped.name = 'RemoteError'
        wrapped.code = 'session/model-unavailable'
        wrapped.details = { provider: selected.provider, model: selected.model }
        wrapped.isDSHRemoteError = true
        throw wrapped
      }
      return { selected: { ...selected } }
    }
    try {
      sessionController.selectModel = wrappedSelectModel
      ctx.effect(() => () => {
        try {
          if (Object.getOwnPropertyDescriptor(sessionController, 'selectModel')?.value !== wrappedSelectModel) return
          if (ownDescriptor !== undefined) sessionController.selectModel = ownDescriptor.value
          else delete sessionController.selectModel
        } catch (error) {
          ctx.logger?.warn?.(`acp-modes: could not restore session model selection: ${error instanceof Error ? error.message : String(error)}`)
        }
      }, 'acp-modes.model-selection-controller')
    } catch (error) {
      ctx.logger?.warn?.(`acp-modes: could not install session model-selection bridge: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Both a preset choice and a raw model-selection append publish Session
  // events. ACP preset changes must synchronize the displayed model right away
  // (a blank Session can change presets before its first turn); direct
  // model/selection appends are corrected as a lock safety net. Appending
  // inside this observer is forbidden, so both run in a microtask afterward.
  const repins = new Set()
  ctx.on('session/event', (session, event) => {
    if (isSteeringSplice(event)) {
      try {
        pool.interruptForSteering(session.id)
      } catch (error) {
        ctx.logger?.warn?.(`acp-modes: could not interrupt the ACP prompt for steering: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (event?.type === 'agent-preset/selected') {
      const agent = ctx.agents.get(session.id)
      if (agent === undefined || agent.session !== session) return
      const preset = event.data?.agentPreset
      if (typeof preset !== 'string') return
      queueMicrotask(() => {
        if (ctx.agents.get(session.id) !== agent || presetOf(agent) !== preset) return
        if (byPreset.has(preset)) {
          rememberNonAcpModel(agent)
          pin(agent)
        } else {
          void restoreNonAcpModel(agent)
        }
      })
      return
    }
    if (event?.type !== 'model/selection') return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined || agent.session !== session) return
    const mode = byPreset.get(presetOf(agent))
    if (mode === undefined) return
    const selected = event.data
    const valid = selected?.provider === mode.provider && (pool.hasAuthoritativeModelCatalog(mode)
      ? pool.isModelOffered(mode, selected?.model)
        && pool.isEffortOffered(mode, selected?.model, selected?.reasoningEffort)
      : typeof selected?.model === 'string' && selected.model.length > 0)
    if (valid) return
    if (repins.has(session.id)) return
    repins.add(session.id)
    queueMicrotask(() => {
      repins.delete(session.id)
      if (ctx.agents.get(session.id) === agent) pin(agent)
    })
  })

  // Set the dedicated route before the first prompt is shown/used, and restore
  // it synchronously when the driver enters `running` for every later turn.
  // The driver changes to running before it admits a step, so model.current()
  // already reads this selection when step preparation begins.
  ctx.on('agent/created', ({ agent }) => {
    lockModel(agent)
    rememberNonAcpModel(agent)
    pin(agent)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running') {
      lockModel(agent)
      rememberNonAcpModel(agent)
      pin(agent)
    }
  })
  // A profile recomposition can load this plugin while Agents already exist.
  // Pin them too, so a blank Session whose ACP preset was selected before this
  // update immediately shows its fixed model instead of the user's old one.
  for (const agent of ctx.agents.list?.() ?? []) {
    lockModel(agent)
    rememberNonAcpModel(agent)
    pin(agent)
  }
  ctx.on('agent/disposed', ({ agent }) => {
    restoreModelLock(agent)
    void pool.destroySession(agent.id)
  })

  // Warm the CLI model catalog during startup so the model picker and the
  // preset's initial model are based on real CLI entries, not only the
  // configured fallback. Discovery is cached and bounded by startupTimeoutMs.
  for (const mode of config.modes) {
    void pool.getModelCatalog(mode).catch(error => {
      ctx.logger?.warn?.(`acp-modes: could not warm the model list for "${mode.provider}": ${error instanceof Error ? error.message : String(error)}`)
    })
  }
}
