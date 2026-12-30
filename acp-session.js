/**
 * ACP session pool and LLM stream bridge.
 *
 * One host DSH session owns one long-lived ACP child process and ACP session.
 * The bridge is deliberately not a tool: the external agent replaces the DSH
 * model call for the turn, so its prompt and model stay in control of the CLI.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve as resolvePath, sep } from 'node:path'
import { Readable as NodeReadable, Writable as NodeWritable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk'
import { buildElicitationForm, contentFromAnswers } from './elicitation.js'
import { createFileMentionResolver, FileLinkRewriter } from './file-links.js'
import {
  auxiliaryReply,
  buildPrompt,
  humanMessageSignature,
  isForwardableUserMessage,
  titleFromRequest,
} from './prompt.js'
import { isReadOnlyShellCommand } from './read-only-command.js'

const TEXT = 'text'
const REASONING = 'reasoning'
const READ_ONLY_ACP_TOOL_KINDS = new Set(['read', 'search', 'think', 'fetch'])
const MUTATING_ACP_TOOL_KINDS = new Set(['edit', 'delete', 'move', 'write'])
const MODEL_CATALOG_TTL_MS = 5 * 60_000
const MODEL_CATALOG_FAILURE_TTL_MS = 30_000
const MODEL_PROBE_TIMEOUT_MS = 30_000

function abortError(message = 'ACP operation was cancelled') {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function oneLine(error, limit = 800) {
  let text
  if (error instanceof Error) text = error.message
  else if (typeof error === 'string') text = error
  else {
    try {
      text = JSON.stringify(error)
    } catch {
      text = String(error)
    }
  }
  text = String(text || 'Unknown ACP error').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

function service(ctx, key) {
  if (typeof ctx?.get === 'function') return ctx.get(key)
  return ctx?.[key]
}

function finishChunk(reason) {
  return { type: 'finish', reason }
}

function errorFinish(message, code = 'ACP_PROMPT_FAILED') {
  return finishChunk({ kind: 'error', failure: { message, code } })
}

function abortedFinish() {
  return finishChunk({
    kind: 'aborted',
    failure: { message: 'ACP prompt was cancelled', code: 'ABORTED' },
  })
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: TEXT },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: TEXT, text } },
    finishChunk({ kind: 'stop' }),
  ]
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Normalize ACP usage into DSH's disjoint token counters. */
export function normalizeUsage(usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  let input = number(usage.inputTokens ?? usage.promptTokens)
  const output = number(usage.outputTokens)
  if (input === undefined || output === undefined) return undefined
  const cacheRead = number(usage.cachedReadTokens ?? usage.cacheReadTokens) ?? 0
  const cacheWrite = number(usage.cachedWriteTokens ?? usage.cacheWriteTokens) ?? 0
  if (cacheRead + cacheWrite > 0 && input >= cacheRead + cacheWrite) {
    input -= cacheRead + cacheWrite
  }
  const normalized = {
    inputTokens: Math.max(0, input),
    outputTokens: Math.max(0, output),
  }
  if (cacheRead > 0) normalized.cacheReadTokens = cacheRead
  if (cacheWrite > 0) normalized.cacheWriteTokens = cacheWrite
  const reasoning = number(usage.thoughtTokens ?? usage.reasoningTokens)
  if (reasoning !== undefined && reasoning > 0) normalized.reasoningTokens = reasoning
  const total = number(usage.totalTokens)
  if (total !== undefined
    && total === normalized.inputTokens + normalized.outputTokens + cacheRead + cacheWrite) {
    normalized.totalTokens = total
  }
  return normalized
}

/** Map an ACP stop reason to a terminal DSH stream reason. */
export function mapStopReason(reason) {
  switch (reason) {
    case 'end_turn':
    case 'refusal':
      return { kind: 'stop' }
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'cancelled':
      return {
        kind: 'aborted',
        failure: { message: 'ACP agent cancelled the prompt', code: 'ACP_CANCELLED' },
      }
    case 'max_turn_requests':
      return {
        kind: 'error',
        failure: {
          message: 'ACP agent reached its maximum turn-requests limit before finishing.',
          code: 'ACP_MAX_TURN_REQUESTS',
        },
      }
    default:
      return {
        kind: 'error',
        failure: {
          message: `ACP agent stopped with an unknown reason (${String(reason ?? 'missing')}).`,
          code: 'ACP_UNKNOWN_STOP_REASON',
        },
      }
  }
}

function modelEntry(id, name, description) {
  if (typeof id !== 'string' || id.length === 0) return undefined
  return {
    id,
    name: typeof name === 'string' && name.length > 0 ? name : id,
    ...(typeof description === 'string' && description.length > 0 ? { description } : {}),
  }
}

function configSelectModels(options) {
  const models = []
  const add = (value, name, description) => {
    const entry = modelEntry(value, name, description)
    if (entry !== undefined) models.push(entry)
  }
  for (const item of Array.isArray(options) ? options : []) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.value === 'string') {
      add(item.value, item.name, item.description)
    } else if (Array.isArray(item.options)) {
      // ACP select options may be grouped; expose the complete flat catalog.
      for (const child of item.options) {
        if (child !== null && typeof child === 'object') add(child.value, child.name, child.description)
      }
    }
  }
  return models
}

function dedupeModels(models) {
  const seen = new Set()
  const result = []
  for (const model of models) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    result.push(model)
  }
  return result
}

function findConfigOption(configOptions, predicate) {
  return (Array.isArray(configOptions) ? configOptions : []).find(option => option !== null
    && typeof option === 'object' && option.type === 'select' && Array.isArray(option.options)
    && predicate(option))
}

function findModelConfigOption(configOptions) {
  return findConfigOption(configOptions, option => option.category === 'model' || option.id === 'model')
}

function findThoughtConfigOption(configOptions) {
  return findConfigOption(configOptions, option => option.category === 'thought_level' || option.id === 'thought_level')
}

function findModeConfigOption(configOptions) {
  return findConfigOption(configOptions, option => option.category === 'mode' || option.id === 'mode')
}

/**
 * Read advertised ACP session modes from session/new so DSH permission presets
 * can be synchronized to the external agent (via set_config_option or set_mode).
 */
export function readSessionModes(session) {
  if (session === null || typeof session !== 'object') return undefined
  const configOptions = Array.isArray(session.configOptions) ? session.configOptions : []
  const modeOption = findModeConfigOption(configOptions)
  if (modeOption !== undefined) {
    const entries = dedupeModels(configSelectModels(modeOption.options))
    if (entries.length > 0) {
      const availableIds = new Set(entries.map(entry => entry.id))
      const currentModeId = typeof modeOption.currentValue === 'string' && availableIds.has(modeOption.currentValue)
        ? modeOption.currentValue
        : undefined
      return {
        method: 'session/set_config_option',
        configId: modeOption.id,
        availableIds,
        currentModeId,
      }
    }
  }
  const modes = session.modes
  if (modes !== null && typeof modes === 'object' && Array.isArray(modes.availableModes)) {
    const availableIds = new Set()
    for (const item of modes.availableModes) {
      if (item !== null && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0) {
        availableIds.add(item.id)
      }
    }
    if (availableIds.size > 0) {
      const currentModeId = typeof modes.currentModeId === 'string' && availableIds.has(modes.currentModeId)
        ? modes.currentModeId
        : undefined
      return {
        method: 'session/set_mode',
        configId: undefined,
        availableIds,
        currentModeId,
      }
    }
  }
  return undefined
}

const DEFAULT_ACP_MODE_CANDIDATES = {
  'read-only': ['read-only', 'default'],
  'workspace-write': ['workspace-write', 'accept-edits'],
  auto: ['auto', 'agent'],
  'danger-full-access': ['agent-full-access', 'full-access', 'danger-full-access', 'bypass', 'auto'],
  custom: ['default'],
}

function isCancellationError(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.name === 'AbortError') return true
  if (error.code === -32800) return true
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : ''
  return /\b(cancel|cancelled|canceled|abort|aborted)\b/.test(message)
}

function keepSessionError(message, cause) {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause })
  error.keepAcpSession = true
  return error
}

function resourceContentToText(content) {
  if (content === null || typeof content !== 'object') return undefined
  if (content.type === 'resource_link') {
    const uri = typeof content.uri === 'string' ? content.uri.trim() : ''
    if (uri.length === 0) return undefined
    const rawLabel = (typeof content.title === 'string' && content.title.trim())
      || (typeof content.name === 'string' && content.name.trim())
      || uri
    const label = rawLabel.replace(/[\\[\]]/g, '\\$&')
    return `[${label}](${uri})`
  }
  if (content.type === 'resource' && content.resource !== null && typeof content.resource === 'object') {
    if (typeof content.resource.text === 'string' && content.resource.text.length > 0) {
      return content.resource.text
    }
    const uri = typeof content.resource.uri === 'string' ? content.resource.uri.trim() : ''
    if (uri.length > 0) {
      const label = uri.replace(/[\\[\]]/g, '\\$&')
      return `[${label}](${uri})`
    }
  }
  return undefined
}

function variantEffortName(variantName, effortId) {
  if (typeof variantName === 'string') {
    const match = variantName.match(/\(([^()]+)\)\s*$/)
    if (match !== null && match[1].trim().length > 0) return match[1].trim()
  }
  return effortId.charAt(0).toUpperCase() + effortId.slice(1)
}

/**
 * Antigravity's nonstandard models.availableModels encodes model+effort as
 * combined ids. Derive the per-model effort list from those variants, but only
 * accept suffixes the CLI's standard thought_level option actually names.
 */
function effortsForBaseModel(baseId, variants, thoughtChoices) {
  if (thoughtChoices.length === 0) return []
  const allowed = new Set(thoughtChoices.map(choice => choice.id))
  const byId = new Map()
  for (const variant of variants) {
    if (variant.id === baseId || !variant.id.startsWith(`${baseId}-`)) continue
    const effortId = variant.id.slice(baseId.length + 1)
    if (!allowed.has(effortId) || byId.has(effortId)) continue
    const known = thoughtChoices.find(choice => choice.id === effortId)
    byId.set(effortId, {
      id: effortId,
      name: known?.name ?? variantEffortName(variant.name, effortId),
      ...(known?.description === undefined ? {} : { description: known.description }),
    })
  }
  const ordered = []
  for (const choice of thoughtChoices) {
    const effort = byId.get(choice.id)
    if (effort === undefined) continue
    ordered.push(effort)
    byId.delete(choice.id)
  }
  for (const effort of byId.values()) ordered.push(effort)
  return ordered
}

/** Fallback advertised when an ACP CLI exposes no model catalog yet. */
export function fallbackModelCatalog(mode) {
  return {
    models: [{ id: mode.model, name: mode.modelName || mode.model, efforts: [] }],
    defaultModelId: mode.model,
    method: 'none',
    configId: undefined,
    reasoningConfigId: undefined,
    currentReasoningEffort: undefined,
    perModelEfforts: true,
    source: 'fallback',
  }
}

/**
 * Read the model catalog ACP returns from session/new. Prefer the standard
 * configOptions model select so models and thought levels stay separate.
 * Antigravity's models.availableModels extension is used to derive each
 * model's available efforts (it encodes them in combined ids). If there is no
 * configOptions model select, fall back to the extension's combined model ids.
 */
export function readModelCatalogFromSession(session, mode) {
  const fallback = fallbackModelCatalog(mode)
  if (session === null || typeof session !== 'object') return fallback

  const combinedModels = []
  const modelsState = session.models
  if (modelsState !== null && typeof modelsState === 'object' && Array.isArray(modelsState.availableModels)) {
    const seen = new Set()
    for (const item of modelsState.availableModels) {
      if (item === null || typeof item !== 'object') continue
      const entry = modelEntry(item.modelId, item.name, item.description)
      if (entry === undefined || seen.has(entry.id)) continue
      seen.add(entry.id)
      combinedModels.push(entry)
    }
  }

  const configOptions = Array.isArray(session.configOptions) ? session.configOptions : []
  const config = findModelConfigOption(configOptions)
  if (config !== undefined) {
    const baseModels = dedupeModels(configSelectModels(config.options))
    if (baseModels.length > 0) {
      const thought = findThoughtConfigOption(configOptions)
      const thoughtChoices = thought === undefined ? [] : dedupeModels(configSelectModels(thought.options))
      const currentEffort = thought !== undefined
        && typeof thought.currentValue === 'string'
        && thoughtChoices.some(choice => choice.id === thought.currentValue)
        ? thought.currentValue
        : undefined
      let anyDerivedEfforts = false
      const derived = new Map()
      if (combinedModels.length > 0 && thoughtChoices.length > 0) {
        for (const base of baseModels) {
          const efforts = effortsForBaseModel(base.id, combinedModels, thoughtChoices)
          derived.set(base.id, efforts)
          if (efforts.length > 0) anyDerivedEfforts = true
        }
      }
      const models = baseModels.map(base => {
        const efforts = anyDerivedEfforts
          ? (derived.get(base.id) ?? [])
          : thoughtChoices.map(choice => ({ ...choice }))
        const defaultEffort = efforts.length === 0
          ? undefined
          : currentEffort !== undefined && efforts.some(effort => effort.id === currentEffort)
            ? currentEffort
            : efforts[efforts.length - 1].id
        return {
          ...base,
          efforts,
          ...(defaultEffort === undefined ? {} : { defaultEffort }),
        }
      })
      const current = typeof config.currentValue === 'string'
        && models.some(model => model.id === config.currentValue)
        ? config.currentValue
        : models[0].id
      return {
        models,
        defaultModelId: current,
        method: 'session/set_config_option',
        configId: config.id,
        reasoningConfigId: thought?.id,
        currentReasoningEffort: currentEffort,
        perModelEfforts: anyDerivedEfforts,
        source: 'configOptions',
      }
    }
  }

  if (combinedModels.length > 0) {
    const current = typeof modelsState?.currentModelId === 'string'
      && combinedModels.some(model => model.id === modelsState.currentModelId)
      ? modelsState.currentModelId
      : combinedModels[0].id
    return {
      models: combinedModels.map(model => ({ ...model, efforts: [] })),
      defaultModelId: current,
      method: 'session/set_model',
      configId: undefined,
      reasoningConfigId: undefined,
      currentReasoningEffort: undefined,
      perModelEfforts: true,
      source: 'models',
    }
  }
  return fallback
}

/** Apply configOptions returned by a setter to the session's effort state. */
function syncThoughtStateFromConfigOptions(state, configOptions) {
  if (!Array.isArray(configOptions)) return
  const thought = findThoughtConfigOption(configOptions)
  if (thought === undefined) {
    state.thoughtConfigId = undefined
    state.selectedEffort = undefined
    return
  }
  const choices = dedupeModels(configSelectModels(thought.options))
  state.thoughtConfigId = thought.id
  state.selectedEffort = typeof thought.currentValue === 'string'
    && choices.some(choice => choice.id === thought.currentValue)
    ? thought.currentValue
    : undefined
}

function isModelUnavailableError(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.code === -32602) return true
  const data = typeof error.data === 'string' ? error.data : ''
  const text = `${typeof error.message === 'string' ? error.message : ''} ${data}`.toLowerCase()
  return /model/.test(text) && /(not supported|not available|unavailable|unknown|invalid|not found)/.test(text)
}

function effortName(id) {
  return id.length > 0 ? `${id[0].toUpperCase()}${id.slice(1)}` : id
}

function modelFileEfforts(item) {
  const raw = Array.isArray(item.supported_reasoning_levels)
    ? item.supported_reasoning_levels
    : Array.isArray(item.supportedReasoningLevels) ? item.supportedReasoningLevels : undefined
  if (raw === undefined) return undefined
  const efforts = []
  const seen = new Set()
  for (const level of raw) {
    if (level === null || typeof level !== 'object') continue
    const id = typeof level.effort === 'string' && level.effort.length > 0
      ? level.effort
      : typeof level.reasoningEffort === 'string' && level.reasoningEffort.length > 0
        ? level.reasoningEffort
        : undefined
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const name = typeof level.name === 'string' && level.name.length > 0
      ? level.name
      : effortName(id)
    efforts.push({
      id,
      name,
      ...(typeof level.description === 'string' && level.description.length > 0
        ? { description: level.description }
        : {}),
    })
  }
  return efforts.length > 0 ? efforts : undefined
}

function modelFileEntries(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : undefined
  if (list === undefined) return undefined
  const entries = new Map()
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    if (item.visibility === 'hide' || item.supported_in_api === false) continue
    const id = typeof item.slug === 'string' && item.slug.length > 0
      ? item.slug
      : typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
    if (id === undefined) continue
    const base = number(item.context_window) ?? number(item.contextWindow)
    const maximum = number(item.max_context_window) ?? number(item.maxContextWindow)
    const rawWindow = base !== undefined && base > 0 ? base : maximum !== undefined && maximum > 0 ? maximum : undefined
    let contextWindow
    if (rawWindow !== undefined) {
      const percent = number(item.effective_context_window_percent)
        ?? number(item.effectiveContextWindowPercent)
      const scaled = percent !== undefined && percent > 0 && percent <= 100
        ? rawWindow * percent / 100
        : rawWindow
      const rounded = Math.floor(scaled)
      if (Number.isSafeInteger(rounded) && rounded > 0) contextWindow = rounded
    }
    const efforts = modelFileEfforts(item)
    entries.set(id, {
      id,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(efforts === undefined ? {} : { efforts }),
    })
  }
  return entries
}

function modelCatalogSignature(catalog) {
  return JSON.stringify({
    models: catalog.models.map(model => [
      model.id,
      model.name,
      model.description ?? '',
      model.contextWindow ?? null,
      (model.efforts ?? []).map(effort => [effort.id, effort.name, effort.description ?? '']),
      model.defaultEffort ?? null,
    ]),
    defaultModelId: catalog.defaultModelId,
    method: catalog.method,
    configId: catalog.configId ?? null,
    reasoningConfigId: catalog.reasoningConfigId ?? null,
  })
}

function abortable(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function selectOption(options, kinds) {
  return options.find(option => kinds.includes(option?.kind))
}

function permissionSelection(option) {
  return option === undefined
    ? { outcome: { outcome: 'cancelled' } }
    : { outcome: { outcome: 'selected', optionId: option.optionId } }
}

const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh'])
const SHELL_C_FLAGS = new Set(['-c', '-lc', '-cl'])

function unwrapShellArgv(argv) {
  if (argv.length === 3
    && SHELL_WRAPPERS.has(basename(argv[0]))
    && SHELL_C_FLAGS.has(argv[1])) {
    return argv[2]
  }
  if (argv.length === 4
    && basename(argv[0]) === 'env'
    && SHELL_WRAPPERS.has(basename(argv[1]))
    && SHELL_C_FLAGS.has(argv[2])) {
    return argv[3]
  }
  return argv.join(' ')
}

function permissionCommandText(params) {
  const toolCall = params?.toolCall
  if (toolCall === null || typeof toolCall !== 'object') return undefined
  const raw = toolCall.rawInput
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw) && raw.every(part => typeof part === 'string')) return unwrapShellArgv(raw)
  if (raw !== null && typeof raw === 'object') {
    for (const key of ['command', 'cmd', 'argv', 'args', 'commandLine', 'command_line']) {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
      const value = raw[key]
      if (typeof value === 'string') return value
      if (Array.isArray(value) && value.every(part => typeof part === 'string')) return unwrapShellArgv(value)
      return undefined
    }
  }
  return typeof toolCall.title === 'string' ? toolCall.title : undefined
}

function isReadOnlyExecute(params) {
  if (params?.toolCall?.kind !== 'execute') return false
  const command = permissionCommandText(params)
  return command !== undefined && isReadOnlyShellCommand(command)
}

const PATH_INPUT_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target_file',
  'targetPath',
  'target_path',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'source',
  'destination',
  'src',
  'dest',
  'from',
  'to',
  'source_path',
  'destination_path',
]
const PATH_LIST_INPUT_KEYS = ['paths', 'files', 'targets']

function permissionTargetPaths(toolCall) {
  if (toolCall === null || typeof toolCall !== 'object') return []
  const paths = new Set()
  const add = value => {
    if (typeof value === 'string' && value.trim().length > 0) paths.add(value.trim())
  }
  for (const location of Array.isArray(toolCall.locations) ? toolCall.locations : []) {
    if (typeof location === 'string') add(location)
    else add(location?.path)
  }
  for (const item of Array.isArray(toolCall.content) ? toolCall.content : []) {
    if (item?.type === 'diff') add(item.path)
  }
  const raw = toolCall.rawInput
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of PATH_INPUT_KEYS) add(raw[key])
    for (const key of PATH_LIST_INPUT_KEYS) {
      if (!Array.isArray(raw[key])) continue
      for (const item of raw[key]) add(item)
    }
  }
  return [...paths]
}

function pathInsideRoot(root, target) {
  const relative = relativePath(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${sep}`) && !isAbsolute(relative))
}

async function pathInsideWorkspace(cwd, candidate) {
  if (typeof cwd !== 'string' || cwd.length === 0) return false
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return false
  let normalized = candidate.trim()
  if (/^file:/i.test(normalized)) {
    try {
      const url = new URL(normalized)
      if (url.protocol !== 'file:' || (url.hostname !== '' && url.hostname !== 'localhost')) return false
      url.hash = ''
      url.search = ''
      normalized = fileURLToPath(url)
    } catch {
      return false
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) {
    return false
  }
  normalized = expandHome(normalized)
  let workspace
  try {
    workspace = await realpath(resolvePath(cwd))
  } catch {
    return false
  }
  let probe = isAbsolute(normalized) ? resolvePath(normalized) : resolvePath(cwd, normalized)
  const missing = []
  while (true) {
    try {
      const real = await realpath(probe)
      const target = missing.length === 0 ? real : join(real, ...missing)
      return pathInsideRoot(workspace, target)
    } catch (error) {
      if (error?.code !== 'ENOENT') return false
      const parent = dirname(probe)
      if (parent === probe) return false
      missing.unshift(basename(probe))
      probe = parent
    }
  }
}

async function permissionTargetsInsideWorkspace(cwd, params) {
  const paths = permissionTargetPaths(params?.toolCall)
  if (paths.length === 0) return false
  const inside = await Promise.all(paths.map(path => pathInsideWorkspace(cwd, path)))
  return inside.every(Boolean)
}

function rawInputObject(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * codex-acp versions without native elicitation forwarding deliver Codex's
 * requestUserInput as a permission request. Recognize that shape so the user
 * still gets a selection dialog instead of an approval prompt.
 */
function userInputPermissionQuestion(request) {
  const params = request?.params ?? {}
  const toolCall = params.toolCall
  if (toolCall?.kind !== 'other') return undefined
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : ''
  if (!/^User input(?:\b|:)/i.test(title)) return undefined
  const question = rawInputObject(toolCall.rawInput)?.question
  if (question === null || typeof question !== 'object' || Array.isArray(question)) return undefined
  if (typeof question.question !== 'string' || question.question.trim().length === 0) return undefined
  const options = Array.isArray(params.options)
    ? params.options.filter(option => option !== null && typeof option === 'object' && option.optionId !== undefined)
    : []
  if (options.length === 0) return undefined
  return {
    title,
    question,
    options,
    toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined,
  }
}

function permissionQuestionCard(input) {
  const { title, question, options, toolCallId } = input
  const descriptions = new Map()
  if (Array.isArray(question.options)) {
    for (const option of question.options) {
      if (option === null || typeof option !== 'object' || typeof option.label !== 'string') continue
      const description = typeof option.description === 'string' ? option.description.trim() : ''
      if (description.length > 0) descriptions.set(option.label.trim(), description)
    }
  }

  const used = new Set()
  const mapping = []
  const dshOptions = []
  for (const option of options) {
    const base = typeof option.name === 'string' && option.name.trim()
      ? option.name.trim()
      : String(option.optionId)
    let label = base
    if (used.has(label)) label = `${base} (${String(option.optionId)})`
    let suffix = 2
    while (used.has(label)) label = `${base} (${String(option.optionId)} ${suffix++})`
    used.add(label)
    const description = descriptions.get(base)
    dshOptions.push({ label, ...(description === undefined ? {} : { description }) })
    mapping.push({ label, option })
  }

  const id = typeof question.id === 'string' && question.id.trim()
    ? question.id.trim()
    : (toolCallId ?? 'acp-question')
  const header = typeof question.header === 'string' && question.header.trim()
    ? question.header.trim()
    : title.toLowerCase() === 'user input request'
      ? undefined
      : (title.replace(/^User input:?\s*/i, '') || undefined)
  return {
    question: {
      id,
      ...(header === undefined ? {} : { header }),
      question: question.question.trim(),
      ...(dshOptions.length === 0 ? {} : { options: dshOptions }),
    },
    mapping,
  }
}

function requestQuestionSignal(state, request) {
  const signal = request?.signal
  const turnSignal = state.activeTurn?.signal
  if (signal && turnSignal) return AbortSignal.any([signal, turnSignal])
  return signal || turnSignal
}

function isCodexAsyncElicitation(params) {
  return params?._meta?.codex?.delivery === 'async'
}

/**
 * Build a native DSH `user-question-reply` message so answered ACP questions
 * enter the Session log and render through DSH's QuestionReplyView bubble.
 */
function buildQuestionReplyMessage({ callId, questions, answers }) {
  const normalizedQuestions = (Array.isArray(questions) ? questions : [])
    .filter(question => question !== null && typeof question === 'object'
      && typeof question.id === 'string' && typeof question.question === 'string')
    .map(question => ({
      id: question.id,
      question: question.question,
      ...(typeof question.header === 'string' && question.header.length > 0 ? { header: question.header } : {}),
    }))
  const answersById = new Map()
  if (Array.isArray(answers)) {
    for (const item of answers) {
      if (item !== null && typeof item === 'object' && typeof item.id === 'string') {
        answersById.set(item.id, item)
      }
    }
  }
  const normalizedAnswers = normalizedQuestions.map(question => {
    const item = answersById.get(question.id)
    const selected = Array.isArray(item?.selected)
      ? item.selected.filter(value => typeof value === 'string')
      : []
    const custom = typeof item?.custom === 'string' && item.custom.trim().length > 0
      ? item.custom.trim()
      : undefined
    return {
      id: question.id,
      selected,
      ...(custom === undefined ? {} : { custom }),
    }
  })
  return {
    id: randomUUID(),
    role: 'user',
    source: {
      kind: 'user-question-reply',
      callId,
      outcome: 'answered',
    },
    content: [{
      type: 'text',
      text: JSON.stringify({
        kind: 'answer_to_pending_question',
        tool: 'ask_user_question',
        callId,
        questions: normalizedQuestions,
        answers: normalizedAnswers,
      }),
    }],
  }
}

function compact(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** Show the actual requested operation in the approval card, not just its title. */
export function permissionDisplayDetails(toolCall) {
  if (toolCall === null || typeof toolCall !== 'object') return 'ACP tool request'
  const parts = []
  if (typeof toolCall.title === 'string' && toolCall.title.trim()) {
    parts.push(compact(toolCall.title, 300))
  }
  const raw = toolCall.rawInput
  if (raw !== undefined && raw !== null) {
    let command
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      for (const key of ['command', 'cmd', 'commandLine', 'command_line', 'argv']) {
        const value = raw[key]
        if (typeof value === 'string' && value.trim()) {
          command = value
          break
        }
        if (Array.isArray(value) && value.length > 0 && value.every(part => typeof part === 'string')) {
          command = unwrapShellArgv(value)
          break
        }
      }
    }
    if (command !== undefined && command.trim()) {
      parts.push(`command: ${compact(command, 600)}`)
    } else {
      let input
      try {
        input = typeof raw === 'string' ? raw : JSON.stringify(raw)
      } catch {
        input = String(raw)
      }
      if (typeof input === 'string' && input.trim() && input !== toolCall.title) {
        parts.push(`input: ${compact(input, 600)}`)
      }
    }
  }
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0) {
    const locations = toolCall.locations.slice(0, 3).flatMap(location => {
      if (typeof location?.path !== 'string' || location.path.length === 0) return []
      return [location.line === undefined ? location.path : `${location.path}:${location.line}`]
    })
    if (locations.length > 0) parts.push(`path: ${locations.join(', ')}`)
  }
  if (Array.isArray(toolCall.content)) {
    for (const item of toolCall.content.slice(0, 2)) {
      if (item?.type === 'diff' && typeof item.path === 'string') {
        parts.push(`edit: ${item.path}`)
      } else if (item?.type === 'content' && item.content?.type === 'text'
        && typeof item.content.text === 'string' && item.content.text.trim()) {
        parts.push(`content: ${compact(item.content.text, 300)}`)
      }
    }
  }
  const details = parts.join(' · ')
  return details.length > 0 ? compact(details, 1000) : 'ACP tool request'
}

/** Async queue carrying ACP session/update notifications to one model stream. */
class TurnChannel {
  constructor(signal) {
    this.signal = signal
    this.queue = []
    this.waiter = undefined
    this.done = false
    this.abortRequested = false
    this.cancelSent = false
    this.steerCancelRequested = false
    this.filePaths = new Set()
    this.imageCount = 0
    this.imageBytes = 0
    this.imageWarnings = new Set()
    this.recordedReplyIds = []
    this.response = undefined
    this.error = undefined
    this.timer = undefined
    this.finished = new Promise(resolve => { this.resolveFinished = resolve })
  }

  wake() {
    const waiter = this.waiter
    this.waiter = undefined
    waiter?.()
  }

  push(item) {
    if (this.done || this.abortRequested) return
    this.queue.push(item)
    this.wake()
  }

  async next() {
    while (this.queue.length === 0 && !this.done && !this.abortRequested) {
      await new Promise(resolve => { this.waiter = resolve })
    }
    if (this.abortRequested) return { kind: 'aborted' }
    if (this.queue.length > 0) return { kind: 'item', item: this.queue.shift() }
    if (this.error !== undefined) return { kind: 'error', error: this.error }
    return { kind: 'done', response: this.response }
  }

  finish(response) {
    if (this.done) return
    this.done = true
    this.response = response
    this.wake()
    this.resolveFinished()
  }

  fail(error) {
    if (this.done) return
    this.done = true
    this.error = error
    this.wake()
    this.resolveFinished()
  }

  cancel() {
    if (this.cancelSent) return
    this.cancelSent = true
    this.abortRequested = true
    this.wake()
    this.resolveFinished()
  }
}

export class AcpSessionPool {
  /**
   * @param ctx Host context with llm/agents/agentPresets/subprocess services.
   * @param modes normalized ACP mode configurations (see index.js).
   */
  constructor(ctx, modes, options = {}) {
    this.ctx = ctx
    this.modesByProvider = new Map(modes.map(mode => [mode.provider, mode]))
    this.states = new Map()
    this.allStates = new Set()
    this.modelCatalogs = new Map()
    this.modelDiscoveries = new Map()
    this.observedContextWindows = new Map()
    this.onCatalogUpdated = undefined
    this.mcpBridge = options.mcpBridge
    this.disposed = false
  }

  /** Resolve the working directory owned by this live DSH session. */
  resolveCwd(sessionId) {
    const agent = this.ctx.agents?.get?.(sessionId)
    const wd = service(this.ctx, 'workingDirectory')
    let cwd = agent?.session?.header?.cwd
    try {
      if (agent?.session && wd?.get) cwd = wd.get(agent.session) || cwd
    } catch {
      // Fall through to the recorded header or the deployment default.
    }
    if (typeof cwd !== 'string' || cwd.length === 0) cwd = wd?.defaultDirectory || process.cwd()
    cwd = resolvePath(expandHome(cwd))
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new Error(`ACP mode workspace does not exist or is not a directory: ${cwd}`)
    }
    return cwd
  }

  /**
   * Return the cached CLI model catalog, discovering it with a temporary ACP
   * session when needed. A failed discovery keeps the previous catalog, or
   * exposes only the configured fallback model when there is none.
   */
  async getModelCatalog(mode, { force = false } = {}) {
    const cached = this.modelCatalogs.get(mode.provider)
    if (!force && cached?.expiresAt !== undefined && cached.expiresAt > Date.now()) return cached
    const pending = this.modelDiscoveries.get(mode.provider)
    if (pending !== undefined) return pending
    const previous = cached
    const discovery = (async () => {
      let catalog
      let failed = false
      try {
        catalog = await this.discoverModelCatalog(mode)
      } catch (error) {
        failed = true
        this.ctx.logger?.warn?.(`acp-modes: model discovery failed for "${mode.provider}": ${oneLine(error)}`)
        catalog = previous === undefined
          ? { ...fallbackModelCatalog(mode), discoveryError: oneLine(error) }
          : { ...previous, stale: true }
      }
      if (catalog.source === 'fallback') {
        failed = true
        if (previous !== undefined && previous.source !== 'fallback' && previous.models.length > 0) {
          catalog = { ...previous, stale: true }
        }
      }
      const fetchedAt = Date.now()
      const next = {
        ...catalog,
        fetchedAt,
        expiresAt: fetchedAt + (failed ? MODEL_CATALOG_FAILURE_TTL_MS : MODEL_CATALOG_TTL_MS),
        signature: modelCatalogSignature(catalog),
      }
      this.modelCatalogs.set(mode.provider, next)
      this.modelDiscoveries.delete(mode.provider)
      if (previous?.signature !== next.signature) {
        try {
          this.onCatalogUpdated?.(mode, next, previous)
        } catch (error) {
          this.ctx.logger?.warn?.(`acp-modes: catalog update listener failed: ${oneLine(error)}`)
        }
      }
      return next
    })()
    this.modelDiscoveries.set(mode.provider, discovery)
    return discovery
  }

  /**
   * Some ACP agents (notably the Codex adapter) expose model and thought
   * controls only through configOptions and do not provide Antigravity's
   * combined models.availableModels map. Ask the ephemeral session for each
   * model's reasoning options, and drop ids the agent refuses to select.
   */
  async probePerModelEfforts(state, catalog, signal) {
    if (!state.connection || state.acpSessionId === undefined) return catalog
    if (catalog.method !== 'session/set_config_option' || catalog.configId === undefined) return catalog
    const initialModelId = catalog.defaultModelId
    let reasoningConfigId = catalog.reasoningConfigId
    let probed = false
    let complete = true
    const models = []
    for (const entry of catalog.models) {
      signal?.throwIfAborted?.()
      if (entry.id === initialModelId) {
        models.push({ ...entry })
        continue
      }
      probed = true
      let response
      try {
        response = await abortable(state.connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId: state.acpSessionId,
          configId: catalog.configId,
          value: entry.id,
        }), signal)
      } catch (error) {
        if (isModelUnavailableError(error)) continue
        throw error
      }
      if (!Array.isArray(response?.configOptions)) {
        complete = false
        models.push({ ...entry })
        continue
      }
      const thought = findThoughtConfigOption(response.configOptions)
      if (thought !== undefined) reasoningConfigId = thought.id
      const choices = thought === undefined ? [] : dedupeModels(configSelectModels(thought.options))
      const defaultEffort = choices.length === 0
        ? undefined
        : catalog.currentReasoningEffort !== undefined
          && choices.some(choice => choice.id === catalog.currentReasoningEffort)
          ? catalog.currentReasoningEffort
          : choices[choices.length - 1].id
      const next = { ...entry, efforts: choices }
      if (defaultEffort === undefined) delete next.defaultEffort
      else next.defaultEffort = defaultEffort
      models.push(next)
    }
    if (!probed) return { ...catalog, perModelEfforts: true }
    if (!complete) return catalog
    return {
      ...catalog,
      models,
      reasoningConfigId,
      perModelEfforts: true,
    }
  }

  /**
   * Optionally intersect the CLI's advertised models with a local
   * availability file. Codex's models_cache.json is the authoritative list of
   * models visible to this account; the ACP adapter can keep advertising a
   * stale list after its upstream refresh times out.
   */
  async filterCatalogByModeFile(mode, catalog) {
    if (typeof mode.modelsFile !== 'string' || mode.modelsFile.trim().length === 0) return catalog
    let data
    try {
      data = JSON.parse(await readFile(resolvePath(expandHome(mode.modelsFile)), 'utf8'))
    } catch {
      return catalog
  }
  const entries = modelFileEntries(data)
  if (entries === undefined || entries.size === 0) return catalog
  const models = []
  let fileEffortsComplete = catalog.method === 'session/set_config_option'
    && catalog.configId !== undefined
  for (const model of catalog.models) {
    const entry = entries.get(model.id)
    if (entry === undefined) continue
    const efforts = entry.efforts ?? model.efforts
    if (!Array.isArray(entry.efforts) || entry.efforts.length === 0) fileEffortsComplete = false
    const currentEffort = catalog.currentReasoningEffort
    const defaultEffort = Array.isArray(efforts) && efforts.length > 0
      ? currentEffort !== undefined && efforts.some(effort => effort.id === currentEffort)
        ? currentEffort
        : efforts[efforts.length - 1].id
      : undefined
    models.push({
      ...model,
      ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
      ...(efforts === undefined ? {} : { efforts }),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
    })
  }
  if (models.length === 0) return catalog
  const defaultModelId = models.some(model => model.id === catalog.defaultModelId)
    ? catalog.defaultModelId
    : models[0].id
  return {
    ...catalog,
    models,
    defaultModelId,
    ...(fileEffortsComplete || catalog.perModelEfforts === true ? { perModelEfforts: true } : {}),
  }
}

  async discoverModelCatalog(mode) {
    let cwd
    try {
      cwd = service(this.ctx, 'workingDirectory')?.defaultDirectory
    } catch {
      cwd = undefined
    }
    if (typeof cwd !== 'string' || cwd.length === 0) cwd = process.cwd()
    cwd = resolvePath(expandHome(cwd))
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) cwd = homedir()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = this.createState(
        mode,
        `__model_discovery__:${Date.now()}:${Math.random().toString(36).slice(2)}:${attempt}`,
        cwd,
      )
      try {
        await this.startSession(state, AbortSignal.timeout(mode.startupTimeoutMs))
        let catalog = state.modelCatalog ?? fallbackModelCatalog(mode)
        // Some CLIs occasionally answer session/new without a model catalog.
        // Try one fresh process before caching a single-model fallback.
        if (catalog.source === 'fallback' && attempt === 0) continue
        catalog = await this.filterCatalogByModeFile(mode, catalog)
        if (catalog.source === 'configOptions'
          && catalog.perModelEfforts !== true
          && catalog.method === 'session/set_config_option'
          && catalog.configId !== undefined
          && catalog.models.length > 0
          && (catalog.reasoningConfigId !== undefined
            || catalog.models.some(model => (model.efforts?.length ?? 0) > 0))) {
          try {
            catalog = await this.probePerModelEfforts(state, catalog, AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS))
            state.modelCatalog = catalog
          } catch (error) {
            this.ctx.logger?.warn?.(`acp-modes: per-model effort probe failed for "${mode.provider}": ${oneLine(error)}`)
          }
        }
        state.modelCatalog = catalog
        return catalog
      } finally {
        await this.destroy(state)
      }
    }
    return fallbackModelCatalog(mode)
  }

  /** Model the ACP preset picks when its session currently has no CLI model. */
  defaultModelFor(mode) {
    const cached = this.modelCatalogs.get(mode.provider)
    if (cached?.models?.some(model => model.id === cached.defaultModelId)) return cached.defaultModelId
    if (cached?.models?.[0]?.id !== undefined) return cached.models[0].id
    return mode.model
  }

  /** Whether modelId is selectable for this mode right now. */
  isModelOffered(mode, modelId) {
    if (typeof modelId !== 'string' || modelId.length === 0) return false
    const cached = this.modelCatalogs.get(mode.provider)
    if (cached === undefined) return modelId === mode.model
    return cached.models.some(model => model.id === modelId)
  }

  /** Whether effortId is selectable for this mode/model right now. */
  isEffortOffered(mode, modelId, effortId) {
    if (effortId === undefined) return true
    if (typeof effortId !== 'string' || effortId.length === 0) return false
    const cached = this.modelCatalogs.get(mode.provider)
    if (cached === undefined) return false
    const model = cached.models.find(entry => entry.id === modelId)
    return model?.efforts?.some(effort => effort.id === effortId) ?? false
  }

  /** Whether a model catalog (discovered or fallback) is available. */
  hasModelCatalog(mode) {
    return this.modelCatalogs.has(mode.provider)
  }

  /**
   * Whether the cached catalog came from an actual CLI discovery rather than
   * the single-model fallback. Startup and a failed discovery must not replace
   * a Session's recorded CLI model with that fallback.
   */
  hasAuthoritativeModelCatalog(mode) {
    const cached = this.modelCatalogs.get(mode.provider)
    return cached !== undefined && cached.source !== 'fallback'
  }

  describeModel(mode, modelId) {
    const cached = this.modelCatalogs.get(mode.provider)
    const found = cached?.models?.find(model => model.id === modelId)
    const observed = this.observedContextWindows.get(`${mode.provider}\u0000${modelId}`)
    const info = found !== undefined
      ? { ...found }
      : modelId === mode.model
        ? { id: mode.model, name: mode.modelName || mode.model, efforts: [] }
        : { id: modelId, name: modelId, efforts: [] }
    if (observed !== undefined) info.contextWindow = observed
    return info
  }

  /** Send a DSH-selected CLI model/thinking level to the live ACP session. */
  async applySelectedModel(state, requestedModelId, requestedEffort, signal) {
    const catalog = state.modelCatalog ?? fallbackModelCatalog(state.mode)
    if (catalog.method === 'none' || typeof requestedModelId !== 'string' || requestedModelId.length === 0) return
    const effortInput = requestedEffort === undefined || requestedEffort === null || requestedEffort === ''
      ? undefined
      : requestedEffort
    const model = catalog.models.find(entry => entry.id === requestedModelId)
    if (model === undefined) {
      // A configured fallback id that the CLI does not advertise acts as a
      // placeholder for the CLI's own current model (e.g. before discovery).
      if (requestedModelId === state.mode.model) return
      throw keepSessionError(
        `Model "${requestedModelId}" is not offered by the ACP agent for "${state.mode.provider}". `
          + 'Choose one of its listed models.',
      )
    }
    const efforts = Array.isArray(model.efforts) ? model.efforts : []
    if (effortInput !== undefined && !efforts.some(effort => effort.id === effortInput)) {
      throw keepSessionError(
        `Thinking level "${String(effortInput)}" is not offered for model "${requestedModelId}" in ACP mode `
          + `"${state.mode.preset}". Choose one of the efforts listed for that model.`,
      )
    }
    if (!state.connection || state.acpSessionId === undefined) throw new Error('ACP session is not ready')
    if (catalog.method === 'session/set_model') {
      if (effortInput !== undefined) {
        throw keepSessionError(`ACP agent for "${state.mode.provider}" does not expose separate thinking levels.`)
      }
      if (state.selectedModelId === requestedModelId) return
      try {
        await abortable(state.connection.agent.request('session/set_model', {
          sessionId: state.acpSessionId,
          modelId: requestedModelId,
        }), signal)
      } catch (error) {
        if (isModelUnavailableError(error)) throw keepSessionError(oneLine(error), error)
        throw error
      }
      state.selectedModelId = requestedModelId
      return
    }
    if (catalog.method !== 'session/set_config_option') {
      throw keepSessionError(`ACP agent does not expose a supported model setter for "${state.mode.provider}".`)
    }
    if (state.selectedModelId !== requestedModelId) {
      let response
      try {
        response = await abortable(state.connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId: state.acpSessionId,
          configId: catalog.configId,
          value: requestedModelId,
        }), signal)
      } catch (error) {
        if (isModelUnavailableError(error)) throw keepSessionError(oneLine(error), error)
        throw error
      }
      state.selectedModelId = requestedModelId
      state.selectedEffort = undefined
      syncThoughtStateFromConfigOptions(state, response?.configOptions)
    }
    const desiredEffort = effortInput
    if (desiredEffort !== undefined && state.selectedEffort !== desiredEffort) {
      const thoughtConfigId = state.thoughtConfigId ?? catalog.reasoningConfigId
      if (thoughtConfigId === undefined) {
        throw keepSessionError(`ACP agent did not expose a separate thinking-level option for model "${requestedModelId}".`)
      }
      let response
      try {
        response = await abortable(state.connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId: state.acpSessionId,
          configId: thoughtConfigId,
          value: desiredEffort,
        }), signal)
      } catch (error) {
        if (error?.code === -32602) throw keepSessionError(oneLine(error), error)
        throw error
      }
      state.thoughtConfigId = thoughtConfigId
      state.selectedEffort = desiredEffort
      syncThoughtStateFromConfigOptions(state, response?.configOptions)
    }
  }

  createState(mode, dshSessionId, cwd) {
    const key = `${mode.provider}\u0000${dshSessionId}`
    const state = {
      key,
      mode,
      dshSessionId,
      cwd,
      child: undefined,
      connection: undefined,
      acpSessionId: undefined,
      modelCatalog: undefined,
      sessionModes: undefined,
      selectedModelId: undefined,
      selectedModeId: undefined,
      thoughtConfigId: undefined,
      selectedEffort: undefined,
      ready: undefined,
      activeTurn: undefined,
      mcpBridgeRelease: undefined,
      seenUserIds: new Set(),
      seenUserSignatures: new Map(),
      lastHumanIds: [],
      lastAnswer: undefined,
      destroying: false,
      destroyPromise: undefined,
      closedHandled: false,
    }
    this.allStates.add(state)
    return state
  }

  async ensureReady(state, signal) {
    if (state.ready !== undefined) return state.ready
    const startup = (async () => {
      const callerSignal = signal ?? new AbortController().signal
      const bound = AbortSignal.any([callerSignal, AbortSignal.timeout(state.mode.startupTimeoutMs)])
      await this.startSession(state, bound)
    })()
    state.ready = startup.catch(async error => {
      if (this.states.get(state.key) === state) this.states.delete(state.key)
      await this.destroy(state)
      throw new Error(`ACP startup failed for ${state.mode.displayName}: ${oneLine(error)}`, { cause: error })
    })
    return state.ready
  }

  async startSession(state, signal) {
    const { mode, cwd } = state
    const subprocess = this.ctx.subprocess
    const command = expandHome(mode.command)
    const executable = await subprocess.resolveExecutable(command, mode.env, signal)
    const child = subprocess.spawn({
      argv: [executable, ...mode.args],
      cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: mode.disposeGraceMs,
      env: mode.env,
    })
    if (!child.stdin || !child.stdout) {
      throw new Error('ACP subprocess implementation did not provide pipe streams')
    }
    state.child = child
    // Observe early process failures without creating an unhandled rejection.
    child.done.catch(error => {
      const turn = state.activeTurn
      if (turn) turn.fail(error instanceof Error ? error : new Error(oneLine(error)))
    })

    const app = createAcpClientApp({ name: 'deepseek-harness-acp-modes' })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.handleUpdate(state, params)
        return Promise.resolve()
      })
      .onRequest(methods.client.session.requestPermission, request => this.handlePermission(state, request))
      .onRequest(methods.client.elicitation.create, request => this.handleElicitation(state, request))

    const connection = app.connect(ndJsonStream(
      NodeWritable.toWeb(child.stdin),
      NodeReadable.toWeb(child.stdout),
    ))
    state.connection = connection
    connection.signal.addEventListener('abort', () => { this.handleConnectionClosed(state) }, { once: true })

    try {
      await abortable(connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        // The child self-serves its own filesystem and terminal. Only form
        // elicitations are advertised, so DSH can show the CLI's question
        // dialog without joining the CLI's tool loop.
        clientCapabilities: typeof service(this.ctx, 'userQuestions')?.ask === 'function'
          ? { elicitation: { form: {} } }
          : {},
        clientInfo: { name: 'deepseek-harness-acp-modes', version: '0.1.0' },
      }), signal)
      let bridgeServers = []
      if (Array.isArray(mode.mcpTools) && mode.mcpTools.length > 0) {
        try {
          const bridged = await this.mcpBridge?.mcpServersFor?.(state.dshSessionId, mode.mcpTools)
          if (bridged !== undefined) {
            bridgeServers = bridged.mcpServers
            state.mcpBridgeRelease = bridged.release
          }
        } catch (error) {
          this.ctx.logger?.warn?.(`acp-modes: could not attach the DSH MCP tool bridge: ${oneLine(error)}`)
        }
      }
      const session = await abortable(connection.agent.request(methods.agent.session.new, {
        cwd,
        mcpServers: bridgeServers,
      }), signal)
      if (typeof session?.sessionId !== 'string' || session.sessionId.length === 0) {
        throw new Error('ACP agent returned no session id')
      }
      state.acpSessionId = session.sessionId
      state.modelCatalog = readModelCatalogFromSession(session, mode)
      state.sessionModes = readSessionModes(session)
      state.selectedModelId = state.modelCatalog.defaultModelId
      state.selectedModeId = state.sessionModes?.currentModeId
      state.thoughtConfigId = state.modelCatalog.reasoningConfigId
      state.selectedEffort = state.modelCatalog.currentReasoningEffort
      const selectedModel = state.modelCatalog.models.find(model => model.id === state.selectedModelId)
      if (state.selectedEffort === undefined
        || !selectedModel?.efforts?.some(effort => effort.id === state.selectedEffort)) {
        state.selectedEffort = undefined
      }
    } catch (error) {
      await this.destroy(state)
      throw error
    }
  }

  handleConnectionClosed(state) {
    if (state.closedHandled) return
    state.closedHandled = true
    if (this.states.get(state.key) === state) this.states.delete(state.key)
    if (state.activeTurn && !state.activeTurn.done) {
      state.activeTurn.fail(new Error('ACP agent connection closed before completing the turn.'))
    }
    if (!state.destroying) void this.destroy(state)
  }

  handleUpdate(state, params) {
    if (state.acpSessionId !== undefined && params?.sessionId !== state.acpSessionId) return
    const update = params?.update
    if (!update || typeof update !== 'object') return
    if (update.sessionUpdate === 'usage_update') {
      this.recordUsageContext(state, update)
      return
    }
    if (update.sessionUpdate === 'current_mode_update') {
      if (typeof update.currentModeId === 'string' && update.currentModeId.length > 0) {
        state.selectedModeId = update.currentModeId
      }
      return
    }
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      syncThoughtStateFromConfigOptions(state, update.configOptions)
      const modeOpt = findModeConfigOption(update.configOptions)
      if (modeOpt !== undefined && typeof modeOpt.currentValue === 'string' && modeOpt.currentValue.length > 0) {
        state.selectedModeId = modeOpt.currentValue
      }
      return
    }
    if (!state.activeTurn) return
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      this.recordToolPaths(state, update)
      return
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content?.type === 'text' && typeof update.content.text === 'string' && update.content.text.length > 0) {
        state.activeTurn.push({ kind: 'text', text: update.content.text })
      } else if (update.content?.type === 'image') {
        state.activeTurn.push({ kind: 'image', content: update.content })
      } else if (update.content?.type === 'resource_link' || update.content?.type === 'resource') {
        const rendered = resourceContentToText(update.content)
        if (rendered !== undefined) state.activeTurn.push({ kind: 'text', text: rendered })
      }
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      if (update.content?.type === 'text' && typeof update.content.text === 'string' && update.content.text.length > 0) {
        state.activeTurn.push({ kind: 'reasoning', text: update.content.text })
      }
    }
    // Plans and tool rows belong to the external CLI's own UI. The file paths
    // from tool locations are retained only to resolve inline-code mentions in
    // the assistant's reply, not to render the tool rows themselves.
  }

  recordToolPaths(state, update) {
    const turn = state.activeTurn
    if (turn === undefined) return
    const addPath = (value) => {
      if (typeof value !== 'string') return
      const raw = value.trim()
      if (raw.length === 0) return
      turn.filePaths.add(resolvePath(state.cwd, raw))
    }
    if (Array.isArray(update.locations)) {
      for (const location of update.locations) addPath(location?.path)
    }
    if (Array.isArray(update.content)) {
      for (const item of update.content) {
        if (item !== null && typeof item === 'object' && item.type === 'diff') addPath(item.path)
      }
    }
  }

  /**
   * Learn the model's context capacity from the ACP agent's usage update. The
   * current request already carries the previously advertised capacity, so
   * this improves subsequent requests; the models-file/configured value remains
   * the first-call fallback.
   */
  recordUsageContext(state, update) {
    if (typeof state.selectedModelId !== 'string' || state.selectedModelId.length === 0) return
    const size = number(update.size)
    if (size === undefined || size <= 0) return
    const rounded = Math.floor(size)
    if (!Number.isSafeInteger(rounded) || rounded <= 0) return
    this.observedContextWindows.set(`${state.mode.provider}\u0000${state.selectedModelId}`, rounded)
  }

  /**
   * Map the live DSH permission preset to the ACP permission bridge behavior.
   * `allow-all` auto-approves, `read-only` allows only non-mutating ACP kinds,
   * and `ask` delegates the request to DSH's approval service. Auto review and
   * custom knob combinations deliberately fall back to `ask`: their DSH-side
   * sandbox/reviewer does not govern the external CLI process.
   */
  permissionPolicyFor(agent) {
    const presets = service(this.ctx, 'permissionPresets')
    if (typeof presets?.current !== 'function' || typeof presets?.resolve !== 'function') return 'ask'
    let name
    try {
      name = presets.current(agent.session)
    } catch {
      return 'ask'
    }
    if (typeof name !== 'string' || name === 'custom' || name === 'auto') return 'ask'
    let spec
    try {
      spec = presets.resolve(name)
    } catch {
      return 'ask'
    }
    if (spec?.sandbox === 'read-only') return 'read-only'
    if (spec?.sandbox === 'workspace-write') return 'workspace-write'
    if (spec?.sandbox === 'danger-full-access' && spec?.approval === 'never') return 'allow-all'
    return 'ask'
  }

  /**
   * Resolve the external ACP session mode id corresponding to the live DSH
   * permission preset, preferring explicit mode.permissionModes entries and
   * falling back to standard mode ids advertised by the CLI.
   */
  desiredAcpModeForAgent(state, agent) {
    const modes = state.sessionModes
    if (modes === undefined || state.mode.permission !== 'ask' || !agent) return undefined
    const presets = service(this.ctx, 'permissionPresets')
    if (typeof presets?.current !== 'function') return undefined
    let presetName
    try {
      presetName = presets.current(agent.session)
    } catch {
      return undefined
    }
    if (typeof presetName !== 'string' || presetName.length === 0) return undefined

    const configured = state.mode.permissionModes?.[presetName]
    if (typeof configured === 'string' && configured.length > 0 && modes.availableIds.has(configured)) {
      return configured
    }

    let lookupKey = presetName
    if (!(lookupKey in DEFAULT_ACP_MODE_CANDIDATES) && typeof presets.resolve === 'function') {
      try {
        const spec = presets.resolve(presetName)
        if (spec?.sandbox === 'read-only') lookupKey = 'read-only'
        else if (spec?.sandbox === 'workspace-write') lookupKey = 'workspace-write'
        else if (spec?.sandbox === 'danger-full-access' && spec?.approval === 'never') lookupKey = 'danger-full-access'
      } catch {
        // Leave lookupKey untouched when preset resolution fails.
      }
    }
    const candidates = DEFAULT_ACP_MODE_CANDIDATES[lookupKey]
    if (!Array.isArray(candidates)) return undefined
    return candidates.find(id => modes.availableIds.has(id))
  }

  /** Synchronize DSH's active permission preset to the live ACP session mode. */
  async applyPermissionMode(state, agent, signal) {
    if (!state.connection || state.acpSessionId === undefined || state.sessionModes === undefined) return
    const targetModeId = this.desiredAcpModeForAgent(state, agent)
    if (targetModeId === undefined || targetModeId === state.selectedModeId) return
    try {
      if (state.sessionModes.method === 'session/set_config_option' && state.sessionModes.configId !== undefined) {
        const response = await abortable(state.connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId: state.acpSessionId,
          configId: state.sessionModes.configId,
          value: targetModeId,
        }), signal)
        state.selectedModeId = targetModeId
        if (Array.isArray(response?.configOptions)) {
          const modeOpt = findModeConfigOption(response.configOptions)
          if (modeOpt !== undefined && typeof modeOpt.currentValue === 'string' && modeOpt.currentValue.length > 0) {
            state.selectedModeId = modeOpt.currentValue
          }
        }
      } else if (state.sessionModes.method === 'session/set_mode') {
        await abortable(state.connection.agent.request(methods.agent.session.setMode, {
          sessionId: state.acpSessionId,
          modeId: targetModeId,
        }), signal)
        state.selectedModeId = targetModeId
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error
      this.ctx.logger?.warn?.(
        `acp-modes: could not synchronize ACP session mode to "${targetModeId}" for "${state.mode.provider}": ${oneLine(error)}`,
      )
    }
  }

  /**
   * Detect whether DSH's conversation history diverged from what this live ACP
   * subprocess already saw (e.g. an earlier user message was edited, deleted,
   * rolled back, or reordered within the same Session).
   */
  hasHistoryDiverged(state, messages) {
    if (state.seenUserSignatures.size === 0 && state.lastHumanIds.length === 0) return false
    const humans = (Array.isArray(messages) ? messages : []).filter(isForwardableUserMessage)
    const currentIds = []
    let overlapsPreviousHistory = false
    for (const message of humans) {
      const id = typeof message?.id === 'string' ? message.id : undefined
      if (id === undefined) continue
      currentIds.push(id)
      const previousSig = state.seenUserSignatures.get(id)
      if (previousSig !== undefined) {
        overlapsPreviousHistory = true
        if (previousSig !== humanMessageSignature(message)) return true
      }
    }
    if (overlapsPreviousHistory && state.lastHumanIds.length > 0) {
      if (currentIds.length < state.lastHumanIds.length) return true
      for (let index = 0; index < state.lastHumanIds.length; index += 1) {
        if (currentIds[index] !== state.lastHumanIds[index]) return true
      }
    }
    return false
  }

  async handlePermission(state, request) {
    const params = request?.params ?? {}
    const options = Array.isArray(params.options) ? params.options : []
    const deny = () => permissionSelection(selectOption(options, ['reject_once', 'reject_always']))

    const questionInput = userInputPermissionQuestion(request)
    if (questionInput !== undefined) {
      const userQuestions = service(this.ctx, 'userQuestions')
      const agent = this.ctx.agents?.get?.(state.dshSessionId)
      if (typeof userQuestions?.ask === 'function' && agent) {
        return this.handlePermissionQuestion(state, request, questionInput, agent, userQuestions)
      }
      this.ctx.logger?.warn?.('acp-modes: cannot show an ACP user-input question because the DSH question UI is unavailable')
      return deny()
    }

    if (state.mode.permission === 'allow') {
      return permissionSelection(selectOption(options, ['allow_once', 'allow_always']))
    }
    if (state.mode.permission === 'reject') return deny()

    const agent = this.ctx.agents?.get?.(state.dshSessionId)
    if (!agent) return deny()

    const policy = this.permissionPolicyFor(agent)
    const kind = params.toolCall?.kind
    const readOnlyKind = typeof kind === 'string' && READ_ONLY_ACP_TOOL_KINDS.has(kind)
    const autoExecute = state.mode.autoApproveExecute !== false
    const readOnlyExecute = autoExecute && isReadOnlyExecute(params)
    const readOnly = readOnlyKind || readOnlyExecute
    if (policy === 'allow-all') {
      return permissionSelection(selectOption(options, ['allow_once', 'allow_always']))
    }
    if (policy === 'read-only') {
      if (readOnly) {
        return permissionSelection(selectOption(options, ['allow_once', 'allow_always']))
      }
      return deny()
    }
    if (policy === 'workspace-write' && readOnly) {
      return permissionSelection(selectOption(options, ['allow_once', 'allow_always']))
    }
    if (policy === 'workspace-write' && kind === 'execute' && autoExecute) {
      return permissionSelection(selectOption(options, ['allow_once', 'allow_always']))
    }
    if (policy === 'workspace-write'
      && typeof kind === 'string' && MUTATING_ACP_TOOL_KINDS.has(kind)
      && await permissionTargetsInsideWorkspace(state.cwd, params)) {
      return permissionSelection(selectOption(options, ['allow_once', 'allow_always']))
    }

    const approval = service(this.ctx, 'approval')
    if (typeof approval?.request !== 'function') return deny()

    const title = params.toolCall?.title || 'ACP tool request'
    const toolKind = kind || 'other'
    const details = permissionDisplayDetails(params.toolCall)
    // `reason` is persisted in the approval audit log, so keep it to the
    // operation title. Raw input and paths stay in the non-persisted card copy.
    const reason = compact(`${title}${toolKind ? ` (${toolKind})` : ''}`, 500)
    const signal = requestQuestionSignal(state, request)

    let outcome
    try {
      outcome = await approval.request({
        agent,
        toolName: `acp.${toolKind}`,
        reason,
        signal,
        displayReason: {
          en: `External agent requests permission: ${details}`,
          zh: `外部 Agent 请求执行：${details}`,
        },
      })
    } catch (error) {
      this.ctx.logger?.warn?.(`acp-modes: approval request failed; denying ACP permission: ${oneLine(error)}`)
      return deny()
    }
    if (outcome === 'allowed-once') {
      const allowOnce = selectOption(options, ['allow_once'])
      if (allowOnce === undefined) {
        this.ctx.logger?.warn?.('acp-modes: user approved, but the ACP tool offered no allow_once option; denying')
        return deny()
      }
      return permissionSelection(allowOnce)
    }
    if (outcome === 'allowed-always' || outcome === 'allowed-session') {
      const chosen = selectOption(options, ['allow_once', 'allow_always'])
      return chosen === undefined ? deny() : permissionSelection(chosen)
    }
    return deny()
  }

  /**
   * Append an answered ACP question into DSH's Session log as a native
   * `user-question-reply` message so it appears in the Chat message list and
   * survives reload/resume without being re-sent to the live ACP session.
   */
  recordQuestionReply(state, agent, activeTurn, replyMessage) {
    const session = agent?.session
    if (typeof session?.append !== 'function') return false
    try {
      session.append('user/message', replyMessage, { surfaceOp: 'append' })
    } catch (error) {
      this.ctx.logger?.warn?.(`acp-modes: could not record ACP question reply in session log: ${oneLine(error)}`)
      return false
    }
    state.seenUserIds.add(replyMessage.id)
    state.seenUserSignatures.set(replyMessage.id, humanMessageSignature(replyMessage))
    if (activeTurn !== undefined) {
      activeTurn.recordedReplyIds.push(replyMessage.id)
    } else {
      state.lastHumanIds = [...state.lastHumanIds, replyMessage.id]
      state.lastAnswer = { userId: replyMessage.id }
    }
    return true
  }

  /**
   * Forward an ACP form request to DSH's question UI and return the structured
   * answer. Questions stay scoped to the live host agent, so another session's
   * UI cannot answer them; cancellation and unavailable answerers decline the
   * request rather than fabricating content.
   */
  async handleElicitation(state, request) {
    const params = request?.params ?? {}
    if (params.mode !== 'form') {
      this.ctx.logger?.warn?.(`acp-modes: declining unsupported ACP elicitation mode "${String(params.mode)}"`)
      return { action: 'decline' }
    }
    if (typeof params.sessionId === 'string' && params.sessionId !== state.acpSessionId) {
      return { action: 'decline' }
    }
    const userQuestions = service(this.ctx, 'userQuestions')
    if (typeof userQuestions?.ask !== 'function') return { action: 'decline' }
    const agent = this.ctx.agents?.get?.(state.dshSessionId)
    if (!agent) return { action: 'cancel' }
    const form = buildElicitationForm(params)
    if (!form.ok) {
      this.ctx.logger?.warn?.(`acp-modes: cannot display ACP elicitation: ${form.reason}`)
      return { action: 'decline' }
    }

    const signal = requestQuestionSignal(state, request)

    let answer
    try {
      answer = await userQuestions.ask({
        questions: form.questions,
        agent,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (request?.signal?.aborted || code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') {
        return { action: 'cancel' }
      }
      this.ctx.logger?.warn?.(`acp-modes: ACP elicitation answer failed: ${oneLine(error)}`)
      return { action: 'decline' }
    }

    const converted = contentFromAnswers(form.fields, answer)
    if (!converted.ok) {
      this.ctx.logger?.warn?.(`acp-modes: ACP elicitation answer rejected: ${converted.reason}`)
      return { action: converted.action ?? 'decline' }
    }

    const replyMessage = buildQuestionReplyMessage({
      callId: `acp-question:${randomUUID()}`,
      questions: form.questions,
      answers: answer?.answers,
    })
    const activeTurn = state.activeTurn !== undefined && !state.activeTurn.done
      ? state.activeTurn
      : undefined

    // codex-acp's async questions can remain open after the original ACP
    // prompt finishes. Answering directly through the elicitation response when
    // no DSH turn is active makes codex-acp launch an unowned turn whose chunks
    // would be dropped because state.activeTurn is absent. Queue the reply as a
    // real DSH follow-up turn instead, and return an empty accept so codex-acp
    // closes its pending elicitation without starting a duplicate turn.
    if (isCodexAsyncElicitation(params) && activeTurn === undefined && typeof agent.followup === 'function') {
      try {
        agent.followup(replyMessage)
        return { action: 'accept', content: {} }
      } catch (error) {
        this.ctx.logger?.warn?.(`acp-modes: could not queue async ACP question reply as a new turn: ${oneLine(error)}`)
        return { action: 'cancel' }
      }
    }

    this.recordQuestionReply(state, agent, activeTurn, replyMessage)
    return { action: 'accept', content: converted.content }
  }

  async handlePermissionQuestion(state, request, input, agent, userQuestions) {
    const card = permissionQuestionCard(input)
    const signal = requestQuestionSignal(state, request)
    let answer
    try {
      answer = await userQuestions.ask({
        questions: [card.question],
        agent,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (request?.signal?.aborted || code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') {
        return permissionSelection(undefined)
      }
      this.ctx.logger?.warn?.(`acp-modes: ACP user-input question failed: ${oneLine(error)}`)
      return permissionSelection(undefined)
    }

    const item = Array.isArray(answer?.answers)
      ? answer.answers.find(candidate => candidate?.id === card.question.id)
      : undefined
    const selected = Array.isArray(item?.selected)
      ? item.selected.filter(value => typeof value === 'string')
      : []
    const custom = typeof item?.custom === 'string' ? item.custom.trim() : ''
    const choice = custom !== '' ? custom : selected.length === 1 ? selected[0] : undefined
    if (choice === undefined) return permissionSelection(undefined)
    const mapped = card.mapping.find(entry => entry.label === choice)
      ?? card.mapping.find(entry => String(entry.option.optionId) === choice)
    if (mapped !== undefined
      && mapped.option?.kind !== 'reject_once'
      && mapped.option?.kind !== 'reject_always') {
      const replyMessage = buildQuestionReplyMessage({
        callId: `acp-question:${randomUUID()}`,
        questions: [card.question],
        answers: [{ id: card.question.id, selected: [mapped.label] }],
      })
      const activeTurn = state.activeTurn !== undefined && !state.activeTurn.done
        ? state.activeTurn
        : undefined
      this.recordQuestionReply(state, agent, activeTurn, replyMessage)
    }
    return permissionSelection(mapped?.option)
  }

  startTurn(state, blocks, signal) {
    if (!state.connection || state.acpSessionId === undefined) {
      throw new Error('ACP session is not ready')
    }
    const channel = new TurnChannel(signal)
    state.activeTurn = channel
    const connection = state.connection
    const acpSessionId = state.acpSessionId

    let pending
    try {
      pending = connection.agent.request(methods.agent.session.prompt, {
        sessionId: acpSessionId,
        prompt: blocks,
      })
    } catch (error) {
      channel.fail(error)
      return channel
    }
    pending.then(
      response => { channel.finish(response) },
      error => {
        // A prompt rejected because our own steering cancel interrupted the
        // ACP agent is a normal step boundary, not a failed DSH step. Real
        // transport/process failures still propagate as errors.
        if (channel.steerCancelRequested && !state.closedHandled && !state.destroying && isCancellationError(error)) {
          channel.finish({ stopReason: 'cancelled' })
        } else {
          channel.fail(error)
        }
      },
    )

    const cancelTurn = () => {
      if (channel.cancelSent) return
      channel.cancel()
      if (this.states.get(state.key) === state) this.states.delete(state.key)
      try {
        void connection.agent.notify(methods.agent.session.cancel, { sessionId: acpSessionId }).catch(() => {})
      } catch {
        // The process may already be gone; the timeout below still cleans it up.
      }
      if (channel.timer === undefined) {
        channel.timer = setTimeout(() => {
          void this.destroy(state)
        }, Math.max(1000, state.mode.disposeGraceMs))
        channel.timer.unref?.()
      }
    }

    if (signal?.aborted) cancelTurn()
    else signal?.addEventListener('abort', cancelTurn, { once: true })
    channel.cleanupSignal = () => signal?.removeEventListener('abort', cancelTurn)
    return channel
  }

  /**
   * A human steering message entered this Session's next-step inbox while an
   * ACP prompt was still running. Cancel that prompt and let the DSH loop settle
   * the current step normally, so it immediately claims the steering message as
   * the next step. Without this, the external CLI's whole internal turn counts as
   * one DSH step and steering would only run after the CLI finishes.
   * @param sessionId DSH Session id whose ACP turn should be interrupted.
   * @returns whether an active ACP prompt was asked to cancel.
   */
  interruptForSteering(sessionId) {
    let interrupted = false
    for (const state of this.allStates) {
      if (state.dshSessionId !== sessionId) continue
      const channel = state.activeTurn
      if (channel === undefined || channel.done || channel.cancelSent || channel.steerCancelRequested) continue
      if (!state.connection || state.acpSessionId === undefined) continue
      channel.steerCancelRequested = true
      try {
        void state.connection.agent.notify(methods.agent.session.cancel, {
          sessionId: state.acpSessionId,
        }).catch(() => {})
      } catch {
        channel.steerCancelRequested = false
        continue
      }
      interrupted = true
    }
    return interrupted
  }

  /**
   * Persist one ACP assistant image as a DSH image attachment. The returned
   * image block is a native DSH assistant content block; unsupported or
   * over-limit images are skipped without turning the ACP reply into an error.
   */
  async acpImageBlock(channel, content, signal) {
    const skip = (reason, detail) => {
      if (!channel.imageWarnings.has(reason)) {
        channel.imageWarnings.add(reason)
        this.ctx.logger?.warn?.(`acp-modes: skipped ACP image output (${reason})${detail === undefined ? '' : `: ${detail}`}`)
      }
      return undefined
    }
    const attachments = service(this.ctx, 'attachments')
    if (attachments === undefined || typeof attachments.saveImages !== 'function') return skip('no attachment store')
    if (typeof content?.mimeType !== 'string' || typeof content?.data !== 'string') return skip('malformed image content')
    const limits = attachments.imageLimits
    const mediaTypes = Array.isArray(limits?.mediaTypes) ? limits.mediaTypes : undefined
    if (mediaTypes !== undefined && !mediaTypes.includes(content.mimeType)) return skip('unsupported media type', content.mimeType)
    let bytes
    try {
      bytes = Buffer.from(content.data, 'base64')
    } catch {
      return skip('invalid image data')
    }
    if (bytes.byteLength === 0) return skip('empty image data')
    if (limits !== undefined) {
      if (typeof limits.maxImagesPerMessage === 'number'
        && channel.imageCount >= limits.maxImagesPerMessage) return skip('image count limit')
      if (typeof limits.maxImageBytes === 'number'
        && bytes.byteLength > limits.maxImageBytes) return skip('image byte limit')
      if (typeof limits.maxMessageImageBytes === 'number'
        && channel.imageBytes + bytes.byteLength > limits.maxMessageImageBytes) return skip('message image byte limit')
    }
    let name
    if (typeof content.uri === 'string') {
      try {
        const base = new URL(content.uri).pathname.split('/').filter(Boolean).at(-1)
        if (base !== undefined) name = decodeURIComponent(base)
      } catch {
        name = undefined
      }
    }
    if (signal?.aborted) return undefined
    try {
      const refs = await attachments.saveImages([{
        data: bytes,
        mediaType: content.mimeType,
        ...(name === undefined ? {} : { name }),
      }])
      const attachment = refs?.[0]
      if (attachment === undefined) return skip('attachment save returned no reference')
      if (signal?.aborted) return undefined
      channel.imageCount += 1
      channel.imageBytes += bytes.byteLength
      return { type: 'image', attachment }
    } catch (error) {
      return skip('attachment save failed', oneLine(error))
    }
  }

  /**
   * The LLM adapter's streaming entry point.
   * @param options DSH GenerateOptions.
   * @param mode normalized mode selected by options.provider.
   */
  async * stream(options, mode) {
    const signal = options.signal
    if (this.disposed) {
      yield errorFinish('ACP modes plugin is no longer active.', 'ACP_DISPOSED')
      return
    }
    if (!mode) {
      yield errorFinish(`ACP mode for provider "${String(options.provider)}" is not configured.`, 'ACP_UNKNOWN_PROVIDER')
      return
    }
    if (options.purpose !== undefined) {
      if (signal?.aborted) {
        yield abortedFinish()
        return
      }
      if (options.purpose === 'session-title') {
        for (const chunk of textChunks(titleFromRequest(options))) yield chunk
      } else {
        yield errorFinish(
          `ACP mode does not implement the DSH "${String(options.purpose)}" auxiliary model request. `
            + 'Timeline reports and other host-side LLM helpers are not generated by the external agent.',
          'ACP_AUXILIARY_UNSUPPORTED',
        )
      }
      return
    }
    if (options.sessionId === undefined) {
      if (signal?.aborted) {
        yield abortedFinish()
        return
      }
      for (const chunk of textChunks(auxiliaryReply(options))) yield chunk
      return
    }

    // The dedicated route must never silently take over another Agent preset.
    // Selecting it outside its own preset is an error, not an ACP handoff.
    const owner = this.ctx.agents?.get?.(options.sessionId)
    const presets = this.ctx.agentPresets
    if (presets !== undefined) {
      let preset
      try {
        preset = owner === undefined
          ? undefined
          : presets.composedPreset?.(owner.ctx) ?? presets.presetForSession?.(owner.session) ?? undefined
      } catch {
        preset = undefined
      }
      if (preset !== mode.preset) {
        yield errorFinish(
          `The "${mode.provider}" model route is reserved for the "${mode.preset}" Agent preset. `
            + `Switch to that mode or choose another model; it is not used from "${preset ?? 'unknown'}".`,
          'ACP_MODE_PRESET_MISMATCH',
        )
        return
      }
    }

    let state
    let channel
    try {
      if (signal?.aborted) throw abortError()
      const sessionId = options.sessionId
      const key = `${mode.provider}\u0000${sessionId}`
      const cwd = this.resolveCwd(sessionId)
      state = this.states.get(key)
      if (state && (state.cwd !== cwd || this.hasHistoryDiverged(state, options.messages))) {
        this.states.delete(key)
        void this.destroy(state)
        state = undefined
      }
      if (!state) {
        state = this.createState(mode, sessionId, cwd)
        this.states.set(key, state)
      }
      await this.ensureReady(state, signal)
      if (signal?.aborted) throw abortError()
      try {
        await this.applySelectedModel(state, options.model, options.reasoningEffort, signal)
      } catch (error) {
        if (error?.keepAcpSession !== true) this.dropState(state)
        throw error
      }
      if (signal?.aborted) throw abortError()
      await this.applyPermissionMode(state, owner, signal)
      if (signal?.aborted) throw abortError()

      // DSH invokes one model step at a time per agent. If an old turn is still
      // settling after a consumer-side stop, do not interleave two ACP prompts.
      if (state.activeTurn && !state.activeTurn.done) {
        await abortable(state.activeTurn.finished, signal)
        if (this.states.get(state.key) !== state || state.activeTurn?.done === false) {
          throw new Error('ACP session changed while waiting for the previous turn; please retry.')
        }
      }
      if (signal?.aborted) throw abortError()

      let prompt = await buildPrompt({
        messages: options.messages,
        seenUserIds: state.seenUserIds,
        ctx: this.ctx,
        signal,
        maxBootstrapChars: mode.maxBootstrapChars,
      })
      if (prompt.kind === 'empty') {
        for (const chunk of textChunks('No user message was available to send to the ACP agent.')) yield chunk
        return
      }
      if (prompt.kind === 'no-new') {
        if (state.lastAnswer !== undefined && state.lastAnswer.userId === prompt.lastUserId) {
          // DSH can start another step for context it injected itself (for
          // example an approval-policy change or runtime reminder) without a
          // new human message. The ACP agent already answered this turn and
          // never received that DSH-only context. Complete the extra step
          // empty instead of replaying the old answer and duplicating it.
          yield finishChunk({ kind: 'stop' })
          return
        }
        // A retry after a failed/aborted turn: rebuild from history so the
        // external session can recover the same user message.
        prompt = await buildPrompt({
          messages: options.messages,
          seenUserIds: new Set(),
          ctx: this.ctx,
          signal,
          maxBootstrapChars: mode.maxBootstrapChars,
        })
        if (prompt.kind !== 'new') {
          for (const chunk of textChunks('No user message was available to retry.')) yield chunk
          return
        }
      }
      if (signal?.aborted) throw abortError()

      channel = this.startTurn(state, prompt.blocks, signal)
      let open
      let nextIndex = 0
      let receivedTerminal = false
      let linkRewriter

      while (true) {
        const next = await channel.next()
        if (next.kind === 'aborted') {
          if (open) {
            if (open.type === TEXT && linkRewriter !== undefined) {
              const tail = linkRewriter.flush()
              linkRewriter = undefined
              if (tail.length > 0) {
                open.text += tail
                yield { type: 'text-delta', index: open.index, text: tail }
              }
            }
            yield {
              type: 'block-end',
              index: open.index,
              block: open.type === TEXT
                ? { type: TEXT, text: open.text }
                : { type: REASONING, text: open.text },
            }
            open = undefined
          }
          yield abortedFinish()
          receivedTerminal = true
          break
        }
        if (next.kind === 'error') throw next.error
        if (next.kind === 'item') {
          const item = next.item
          if (item.kind === 'image') {
            if (open !== undefined) {
              if (open.type === TEXT && linkRewriter !== undefined) {
                const tail = linkRewriter.flush()
                linkRewriter = undefined
                if (tail.length > 0) {
                  open.text += tail
                  yield { type: 'text-delta', index: open.index, text: tail }
                }
              }
              yield {
                type: 'block-end',
                index: open.index,
                block: open.type === TEXT
                  ? { type: TEXT, text: open.text }
                  : { type: REASONING, text: open.text },
              }
              open = undefined
            }
            if (!signal?.aborted) {
              const block = await this.acpImageBlock(channel, item.content, signal)
              if (block !== undefined) {
                // The installed live client has no placeholder for an image
                // block-start and would paint it as an unknown block. One
                // completed block-end carries the image without that flicker.
                const index = nextIndex++
                yield { type: 'block-end', index, block }
              }
            }
            continue
          }
          if (item.kind !== TEXT && item.kind !== REASONING) continue
          if (open === undefined || open.type !== item.kind) {
            if (open !== undefined) {
              if (open.type === TEXT && linkRewriter !== undefined) {
                const tail = linkRewriter.flush()
                linkRewriter = undefined
                if (tail.length > 0) {
                  open.text += tail
                  yield { type: 'text-delta', index: open.index, text: tail }
                }
              }
              yield {
                type: 'block-end',
                index: open.index,
                block: open.type === TEXT
                  ? { type: TEXT, text: open.text }
                  : { type: REASONING, text: open.text },
              }
            }
            open = { type: item.kind, index: nextIndex++, text: '' }
            if (item.kind === TEXT) {
              const resolveMentionPath = createFileMentionResolver(() => channel.filePaths)
              linkRewriter = new FileLinkRewriter({
                resolveMention: token => {
                  const path = resolveMentionPath(token)
                  if (path === undefined) return undefined
                  try {
                    return statSync(path).isFile() ? path : undefined
                  } catch {
                    return undefined
                  }
                },
              })
            }
            yield { type: 'block-start', index: open.index, blockType: open.type }
          }
          if (item.kind === TEXT) {
            const rewritten = linkRewriter.push(item.text)
            if (rewritten.length > 0) {
              open.text += rewritten
              yield { type: 'text-delta', index: open.index, text: rewritten }
            }
          } else {
            open.text += item.text
            yield { type: 'reasoning-delta', index: open.index, text: item.text }
          }
          continue
        }

        const response = next.response
        if (open !== undefined) {
          if (open.type === TEXT && linkRewriter !== undefined) {
            const tail = linkRewriter.flush()
            linkRewriter = undefined
            if (tail.length > 0) {
              open.text += tail
              yield { type: 'text-delta', index: open.index, text: tail }
            }
          }
          yield {
            type: 'block-end',
            index: open.index,
            block: open.type === TEXT
              ? { type: TEXT, text: open.text }
              : { type: REASONING, text: open.text },
          }
          open = undefined
        }
        const steerInterrupted = channel.steerCancelRequested === true && !signal?.aborted
        if (channel.cancelSent || signal?.aborted) {
          yield abortedFinish()
          receivedTerminal = true
          break
        }
        let stopReason = response?.stopReason
        if (steerInterrupted && stopReason === 'cancelled') stopReason = 'end_turn'
        if (stopReason === 'cancelled') {
          this.dropState(state)
          yield abortedFinish()
          receivedTerminal = true
          break
        }

        const usage = normalizeUsage(response?.usage)
        if (usage !== undefined) yield { type: 'usage', usage }
        const humanMessages = (Array.isArray(options.messages) ? options.messages : []).filter(isForwardableUserMessage)
        const promptIdSet = new Set(prompt.userIds)
        for (const id of prompt.userIds) state.seenUserIds.add(id)
        for (const message of humanMessages) {
          if (typeof message?.id === 'string' && promptIdSet.has(message.id)) {
            state.seenUserSignatures.set(message.id, humanMessageSignature(message))
          }
        }
        const recordedIds = humanMessages
          .map(message => message?.id)
          .filter(id => typeof id === 'string')
        for (const replyId of channel.recordedReplyIds) {
          if (!recordedIds.includes(replyId)) recordedIds.push(replyId)
        }
        state.lastHumanIds = recordedIds
        state.lastAnswer = {
          userId: recordedIds.at(-1),
        }
        const finish = mapStopReason(stopReason)
        if (finish.kind === 'error') this.dropState(state)
        yield finishChunk(finish)
        receivedTerminal = true
        break
      }

      if (!receivedTerminal) {
        yield errorFinish('ACP stream ended without a terminal result.', 'ACP_NO_TERMINAL')
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') {
        yield abortedFinish()
      } else {
        if (state && error?.keepAcpSession !== true) this.dropState(state)
        yield errorFinish(oneLine(error, 2000), 'ACP_REQUEST_FAILED')
      }
    } finally {
      if (channel !== undefined) {
        channel.cleanupSignal?.()
        if (channel.timer !== undefined) clearTimeout(channel.timer)
        if (!channel.done) {
          // The consumer stopped before the prompt settled (for example DSH
          // cancelled the turn). Tell the agent and let the bounded cleanup
          // path terminate an unresponsive child.
          if (state) this.dropState(state)
          try {
            if (state?.connection && state?.acpSessionId !== undefined) {
              void state.connection.agent.notify(methods.agent.session.cancel, {
                sessionId: state.acpSessionId,
              }).catch(() => {})
            }
          } catch {
            // Best-effort cancellation only.
          }
        }
        if (state?.activeTurn === channel) state.activeTurn = undefined
      }
    }
  }

  dropState(state) {
    if (this.states.get(state.key) === state) this.states.delete(state.key)
    void this.destroy(state)
  }

  destroy(state) {
    if (state.destroyPromise !== undefined) return state.destroyPromise
    state.destroying = true
    if (this.states.get(state.key) === state) this.states.delete(state.key)
    const releaseBridge = state.mcpBridgeRelease
    state.mcpBridgeRelease = undefined
    try { releaseBridge?.() } catch {
      // The bridge may already be closed during plugin teardown.
    }
    state.destroyPromise = (async () => {
      const connection = state.connection
      state.connection = undefined
      state.acpSessionId = undefined
      try {
        connection?.close(new Error('ACP mode session closed'))
      } catch {
        // The connection may already have closed.
      }
      const child = state.child
      if (child !== undefined) {
        try {
          child.stdin?.end()
        } catch {
          // The stdin side may already be gone.
        }
        let exited = false
        try {
          exited = await child.waitForExit(AbortSignal.timeout(state.mode.disposeEofGraceMs))
        } catch {
          exited = false
        }
        if (!exited) {
          try {
            child.terminate()
          } catch {
            // Termination is best-effort when the process already vanished.
          }
          try {
            await child.waitForExit(AbortSignal.timeout(state.mode.disposeGraceMs + 2000))
          } catch {
            // The managed process range has its own provider-level teardown.
          }
        }
      }
      this.allStates.delete(state)
    })()
    return state.destroyPromise
  }

  /** Terminate ACP children owned by one DSH agent that has left the registry. */
  async destroySession(sessionId) {
    const states = [...this.allStates].filter(state => state.dshSessionId === sessionId)
    await Promise.allSettled(states.map(state => this.destroy(state)))
  }

  /** Terminate every ACP child when this plugin unloads. */
  async disposeAll() {
    this.disposed = true
    const states = [...this.allStates]
    this.states.clear()
    await Promise.allSettled(states.map(state => this.destroy(state)))
    this.observedContextWindows.clear()
  }
}
