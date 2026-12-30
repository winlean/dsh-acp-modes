/**
 * Translate ACP form elicitations into DSH user-question cards and back.
 *
 * ACP describes the fields as a restricted JSON Schema. DSH's userQuestions
 * service asks labelled questions with optional choices and free text. Field
 * ids stay the question ids, and answers are validated before they are sent
 * back as ACP content so malformed user input never reaches the agent.
 */

const CONFIRM_ID = '__acp_elicitation_confirm'
const CONFIRM_VALUE = 'continue'
const CANCEL_VALUE = 'cancel'
const CODEX_OTHER_LABEL = 'None of the above'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOrUndefined(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function stringArray(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
}

function ok(value) {
  return { ok: true, ...value }
}

function fail(reason, extra = {}) {
  return { ok: false, reason, ...extra }
}

function uniqueOptions(rawOptions) {
  const byValue = new Map()
  const usedLabels = new Set()
  const options = []
  for (const raw of rawOptions) {
    if (!isRecord(raw) || raw.value === undefined || raw.value === null) continue
    const value = raw.value
    if (byValue.has(value)) continue
    const base = textOrUndefined(raw.label) || String(value)
    let label = base
    if (usedLabels.has(label)) label = `${base} (${String(value)})`
    let suffix = 2
    while (usedLabels.has(label)) label = `${base} (${String(value)} ${suffix++})`
    usedLabels.add(label)
    byValue.set(value, true)
    options.push({
      label,
      value,
      ...(textOrUndefined(raw.description) === undefined ? {} : { description: raw.description.trim() }),
    })
  }
  return options
}

function titledOptions(entries) {
  return uniqueOptions(entries.flatMap(entry => {
    if (!isRecord(entry) || typeof entry.const !== 'string') return []
    return [{
      value: entry.const,
      label: textOrUndefined(entry.title) || entry.const,
      description: entry.description,
    }]
  }))
}

function enumOptions(property) {
  if (Array.isArray(property.oneOf)) return titledOptions(property.oneOf)
  if (Array.isArray(property.enum)) {
    return uniqueOptions(property.enum.map(value => ({ value, label: String(value) })))
  }
  return undefined
}

function multiOptions(property) {
  if (!isRecord(property.items)) return undefined
  if (Array.isArray(property.items.anyOf)) return titledOptions(property.items.anyOf)
  if (Array.isArray(property.items.enum)) {
    return uniqueOptions(property.items.enum.map(value => ({ value, label: String(value) })))
  }
  return undefined
}

function numberProperty(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function buildField(id, property, required) {
  const title = textOrUndefined(property.title) || id
  const description = textOrUndefined(property.description)
  const base = {
    id,
    title,
    required,
    ...(isRecord(property._meta) ? { meta: property._meta } : {}),
    ...(description === undefined ? {} : { description }),
    ...(property.default === undefined || property.default === null ? {} : { defaultValue: property.default }),
  }

  if (property.type === 'string') {
    const options = Array.isArray(property.oneOf) || Array.isArray(property.enum)
      ? enumOptions(property)
      : undefined
    if (Array.isArray(property.oneOf) || Array.isArray(property.enum)) {
      if (!options || options.length === 0) return fail(`elicitation field "${id}" has no usable options`)
      return ok({
        field: {
          ...base,
          kind: 'enum',
          options,
          minLength: numberProperty(property.minLength),
          maxLength: numberProperty(property.maxLength),
          pattern: textOrUndefined(property.pattern),
          format: textOrUndefined(property.format),
        },
      })
    }
    return ok({
      field: {
        ...base,
        kind: 'string',
        minLength: numberProperty(property.minLength),
        maxLength: numberProperty(property.maxLength),
        pattern: textOrUndefined(property.pattern),
        format: textOrUndefined(property.format),
      },
    })
  }

  if (property.type === 'array') {
    const options = multiOptions(property)
    if (!options || options.length === 0) return fail(`elicitation field "${id}" has no usable multi-select options`)
    return ok({
      field: {
        ...base,
        kind: 'multi',
        options,
        minItems: numberProperty(property.minItems),
        maxItems: numberProperty(property.maxItems),
      },
    })
  }

  if (property.type === 'boolean') {
    return ok({
      field: {
        ...base,
        kind: 'boolean',
        options: [{ label: 'Yes', value: true }, { label: 'No', value: false }],
      },
    })
  }

  if (property.type === 'number' || property.type === 'integer') {
    return ok({
      field: {
        ...base,
        kind: property.type,
        minimum: numberProperty(property.minimum),
        maximum: numberProperty(property.maximum),
      },
    })
  }

  return fail(`elicitation field "${id}" uses unsupported type "${String(property.type)}"`)
}

function formatDefault(field) {
  if (field.defaultValue === undefined) return undefined
  if (typeof field.defaultValue === 'string') return field.defaultValue
  try {
    return JSON.stringify(field.defaultValue)
  } catch {
    return String(field.defaultValue)
  }
}

function constraintLines(field) {
  const lines = []
  const value = formatDefault(field)
  if (value !== undefined) lines.push(`Default: ${value}`)
  if (field.minLength !== undefined) lines.push(`Minimum length: ${field.minLength}`)
  if (field.maxLength !== undefined) lines.push(`Maximum length: ${field.maxLength}`)
  if (field.pattern !== undefined) lines.push(`Pattern: ${field.pattern}`)
  if (field.format !== undefined) lines.push(`Format: ${field.format}`)
  if (field.minimum !== undefined) lines.push(`Minimum: ${field.minimum}`)
  if (field.maximum !== undefined) lines.push(`Maximum: ${field.maximum}`)
  if (field.minItems !== undefined) lines.push(`Minimum selections: ${field.minItems}`)
  if (field.maxItems !== undefined) lines.push(`Maximum selections: ${field.maxItems}`)
  return lines
}

function dshOptions(field) {
  if (field.kind === 'confirm') {
    return [
      { label: 'Continue' },
      { label: 'Cancel' },
    ]
  }
  return field.options?.filter(option => option.hidden !== true).map(option => ({
    label: option.label,
    ...(option.description === undefined ? {} : { description: option.description }),
  }))
}

/**
 * ACP forms such as Antigravity's embed a separate free-form "<id>_other"
 * property beside each choice property. DSH's choice question already has a
 * custom/Other input, so keep that property hidden and let its value flow
 * through the parent answer instead of showing a duplicate question card.
 */
function pairOtherFields(fields) {
  const byId = new Map(fields.map(field => [field.id, field]))
  for (const field of fields) {
    if (field.kind !== 'string' || !field.id.endsWith('_other')) continue
    const parent = byId.get(field.id.slice(0, -'_other'.length))
    if (parent === undefined || (parent.kind !== 'enum' && parent.kind !== 'multi')) continue
    if (parent.otherId !== undefined) continue
    parent.otherId = field.id
    field.hidden = true
  }
}

/**
 * The official codex-acp adapter pairs each user-input choice with a separate
 * "<questionId>_note" field for a free-text answer and adds a synthetic
 * "None of the above" option. DSH's choice question already has a custom
 * answer field, so hide both the extra field and the synthetic option and
 * translate a custom answer into the two values the adapter expects.
 */
function pairCodexNoteFields(fields) {
  const byId = new Map(fields.map(field => [field.id, field]))
  for (const field of fields) {
    const meta = isRecord(field.meta?.codex) ? field.meta.codex : undefined
    if (field.kind !== 'string' || meta?.role !== 'user_note' || typeof meta.questionId !== 'string') continue
    const parent = byId.get(meta.questionId)
    if (parent === undefined || parent.kind !== 'enum' || parent.otherId !== undefined) continue
    const parentMeta = isRecord(parent.meta?.codex) ? parent.meta.codex : undefined
    if (parentMeta?.isOther !== true) continue
    const otherOption = parent.options?.find(option => option.value === CODEX_OTHER_LABEL
      || option.label === CODEX_OTHER_LABEL)
    if (otherOption === undefined) continue
    parent.otherId = field.id
    parent.codexOtherValue = otherOption.value
    otherOption.hidden = true
    field.hidden = true
  }
}

/**
 * Build DSH question cards and field metadata from a form elicitation.
 * @param {{ message?: string, requestedSchema?: unknown }} params ACP form request.
 * @returns {{ ok: true, questions: object[], fields: object[] } | { ok: false, reason: string }}
 */
export function buildElicitationForm(params) {
  const schema = params?.requestedSchema
  if (!isRecord(schema)) return fail('elicitation request has no requestedSchema')
  if (schema.type !== undefined && schema.type !== 'object') {
    return fail(`unsupported elicitation schema type "${String(schema.type)}"`)
  }
  if (schema.properties !== undefined && !isRecord(schema.properties)) {
    return fail('elicitation schema properties must be an object')
  }

  const properties = schema.properties ?? {}
  const keys = Object.keys(properties)
  const required = new Set(stringArray(schema.required))
  const message = textOrUndefined(params.message)
  const schemaTitle = textOrUndefined(schema.title)
  const schemaDescription = textOrUndefined(schema.description)

  if (keys.length === 0) {
    const field = {
      id: CONFIRM_ID,
      kind: 'confirm',
      title: schemaTitle || message || 'Continue?',
      required: true,
      options: [
        { label: 'Continue', value: CONFIRM_VALUE },
        { label: 'Cancel', value: CANCEL_VALUE },
      ],
    }
    const question = {
      id: CONFIRM_ID,
      question: message || schemaTitle || 'Continue?',
      options: dshOptions(field),
      ...(schemaTitle && schemaTitle !== (message || schemaTitle) ? { header: schemaTitle } : {}),
      ...(schemaDescription === undefined ? {} : { detail: schemaDescription }),
    }
    return ok({ questions: [question], fields: [field] })
  }

  const fields = []
  for (const key of keys) {
    const property = properties[key]
    if (!isRecord(property)) return fail(`elicitation field "${key}" must be an object`)
    const built = buildField(key, property, required.has(key))
    if (!built.ok) return built
    fields.push(built.field)
  }

  pairOtherFields(fields)
  pairCodexNoteFields(fields)
  const codexForm = isRecord(params?._meta?.codex)
    || Object.values(properties).some(property => isRecord(property) && isRecord(property._meta?.codex))
  const visibleFields = fields.filter(field => field.hidden !== true)
  const single = visibleFields.length === 1
  const questions = visibleFields.map((field, index) => {
    const detail = []
    if (index === 0 && message !== undefined
      && (codexForm ? message !== field.title : !single)) detail.push(message)
    if (index === 0 && schemaDescription !== undefined) detail.push(schemaDescription)
    if (field.description !== undefined) detail.push(field.description)
    detail.push(...constraintLines(field))

    const header = codexForm
      ? (schemaTitle !== undefined && schemaTitle !== field.title ? schemaTitle : undefined)
      : single
        ? (message !== undefined && field.title !== message ? field.title : undefined)
        : schemaTitle
    const question = {
      id: field.id,
      question: codexForm || !single ? field.title : (message || field.title),
      ...(header === undefined ? {} : { header }),
      ...(detail.length === 0 ? {} : { detail: detail.join('\n\n') }),
    }
    const options = dshOptions(field)
    if (options !== undefined) question.options = options
    if (field.kind === 'multi') question.multiSelect = true
    return question
  })

  return ok({ questions, fields })
}

function answerMap(answer) {
  if (!isRecord(answer) || !Array.isArray(answer.answers)) return undefined
  const map = new Map()
  for (const item of answer.answers) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    map.set(item.id, item)
  }
  return map
}

function optionFor(field, value) {
  return field.options?.find(option => option.value === value || option.label === value)
}

function selectedValues(field, selected) {
  const values = []
  for (const label of selected) {
    const option = field.options?.find(candidate => candidate.label === label)
    if (!option) return undefined
    if (!values.includes(option.value)) values.push(option.value)
  }
  return values
}

function customOption(field, custom) {
  return field.options?.find(option => option.label === custom || String(option.value) === custom)
}

function validateString(field, value) {
  if (field.minLength !== undefined && value.length < field.minLength) return false
  if (field.maxLength !== undefined && value.length > field.maxLength) return false
  if (field.pattern !== undefined) {
    try {
      if (!new RegExp(field.pattern).test(value)) return false
    } catch {
      // An invalid agent-supplied pattern is not a reason to discard a valid
      // answer; the agent still validates its own schema after acceptance.
    }
  }
  return true
}

function validateNumber(field, value) {
  if (!Number.isFinite(value)) return false
  if (field.kind === 'integer' && !Number.isInteger(value)) return false
  if (field.minimum !== undefined && value < field.minimum) return false
  if (field.maximum !== undefined && value > field.maximum) return false
  return true
}

function defaultAnswer(field) {
  if (field.defaultValue === undefined) return fail('is required')
  const value = field.defaultValue
  switch (field.kind) {
    case 'enum': {
      const option = optionFor(field, value)
      return option === undefined ? fail('has an unknown default') : ok({ value: option.value })
    }
    case 'multi': {
      if (!Array.isArray(value)) return fail('has an invalid default')
      const values = []
      for (const item of value) {
        const option = optionFor(field, item)
        if (option === undefined) return fail('has an unknown default')
        if (!values.includes(option.value)) values.push(option.value)
      }
      if (field.minItems !== undefined && values.length < field.minItems) return fail('has a default outside its bounds')
      if (field.maxItems !== undefined && values.length > field.maxItems) return fail('has a default outside its bounds')
      return ok({ value: values })
    }
    case 'boolean':
      return typeof value === 'boolean' ? ok({ value }) : fail('has an invalid default')
    case 'number':
    case 'integer':
      return typeof value === 'number' && validateNumber(field, value)
        ? ok({ value })
        : fail('has an invalid default')
    case 'string':
      return typeof value === 'string' && validateString(field, value)
        ? ok({ value })
        : fail('has an invalid default')
    default:
      return fail('has an invalid default')
  }
}

function answerValue(field, item) {
  const selected = stringArray(item.selected)
  const custom = typeof item.custom === 'string' ? item.custom.trim() : ''

  if (field.kind === 'confirm') {
    const value = selected[0] === 'Continue' || custom === 'Continue'
      ? CONFIRM_VALUE
      : selected[0] === 'Cancel' || custom === 'Cancel' ? CANCEL_VALUE : undefined
    return value === undefined ? fail('has no answer') : ok({ value })
  }

  if (selected.length === 0 && custom === '') return fail('is missing')

  if (field.kind === 'enum') {
    if (selected.length > 1) return fail('has more than one selection')
    if (custom !== '') {
      const option = customOption(field, custom)
      return option === undefined ? fail('has a value outside its options') : ok({ value: option.value })
    }
    const values = selectedValues(field, selected)
    return values && values.length === 1 ? ok({ value: values[0] }) : fail('has an unknown option')
  }

  if (field.kind === 'multi') {
    const values = selectedValues(field, selected)
    if (values === undefined) return fail('has an unknown option')
    if (custom !== '') {
      const option = customOption(field, custom)
      if (option === undefined) return fail('has a value outside its options')
      if (!values.includes(option.value)) values.push(option.value)
    }
    if (field.minItems !== undefined && values.length < field.minItems) return fail('has too few selections')
    if (field.maxItems !== undefined && values.length > field.maxItems) return fail('has too many selections')
    return values.length === 0 ? fail('is missing') : ok({ value: values })
  }

  if (field.kind === 'string') {
    const value = custom !== '' ? custom : selected.length === 1 ? selected[0] : undefined
    if (value === undefined) return fail('is missing')
    return validateString(field, value) ? ok({ value }) : fail('does not satisfy the schema constraints')
  }

  if (field.kind === 'boolean') {
    const source = custom !== '' ? custom : selected[0]
    if (source === undefined) return fail('is missing')
    const normalized = String(source).trim().toLowerCase()
    if (normalized === 'yes' || normalized === 'true' || normalized === '1') return ok({ value: true })
    if (normalized === 'no' || normalized === 'false' || normalized === '0') return ok({ value: false })
    return fail('has an invalid boolean value')
  }

  if (field.kind === 'number' || field.kind === 'integer') {
    const text = custom !== '' ? custom : selected[0]
    if (text === undefined) return fail('is missing')
    const value = Number(text)
    return validateNumber(field, value) ? ok({ value }) : fail('has an invalid number')
  }

  return fail('uses an unsupported kind')
}

function redirectPairedOtherAnswers(fields, answers) {
  const effective = new Map(answers)
  for (const field of fields) {
    if (field.hidden === true || field.otherId === undefined) continue
    const item = effective.get(field.id)
    if (item === undefined) continue
    const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
    if (custom === '') continue
    const selected = stringArray(item.selected)
    const matched = customOption(field, custom)
    if (matched !== undefined) {
      const labels = field.kind === 'multi' ? [...selected] : []
      if (!labels.includes(matched.label)) labels.push(matched.label)
      effective.set(field.id, { id: field.id, selected: labels, custom: '' })
      continue
    }
    const otherSelection = field.codexOtherValue === undefined
      ? selected
      : selected.length > 0 ? selected : [field.codexOtherValue]
    effective.set(field.otherId, { id: field.otherId, selected: [], custom })
    effective.set(field.id, { id: field.id, selected: otherSelection, custom: '' })
  }
  return effective
}

/**
 * Convert DSH's answers into ACP elicitation content.
 * @param {object[]} fields Field metadata from buildElicitationForm.
 * @param {{ answers?: object[] }} answer DSH userQuestions answer.
 * @returns {{ ok: true, content: object } | { ok: false, reason: string, action?: 'decline' }}
 */
export function contentFromAnswers(fields, answer) {
  const answers = answerMap(answer)
  if (answers === undefined) return fail('elicitation answer is malformed')

  const effectiveAnswers = redirectPairedOtherAnswers(fields, answers)
  const content = {}
  for (const field of fields) {
    const item = effectiveAnswers.get(field.id)
    if (item === undefined) {
      if (!field.required) continue
      const fallback = defaultAnswer(field)
      if (!fallback.ok) return fail(`elicitation field "${field.id}" ${fallback.reason}`)
      Object.defineProperty(content, field.id, {
        value: fallback.value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
      continue
    }

    const selected = stringArray(item.selected)
    const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
    if (field.kind === 'confirm' && selected.length === 0 && custom === '') {
      return fail('elicitation confirmation was cancelled', { action: 'decline' })
    }
    if (selected.length === 0 && custom === '') {
      if (!field.required) continue
      const fallback = defaultAnswer(field)
      if (!fallback.ok) return fail(`elicitation field "${field.id}" ${fallback.reason}`)
      Object.defineProperty(content, field.id, {
        value: fallback.value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
      continue
    }

    const answerResult = answerValue(field, item)
    if (!answerResult.ok) return fail(`elicitation field "${field.id}" ${answerResult.reason}`)
    if (field.kind === 'confirm') {
      if (answerResult.value !== CONFIRM_VALUE) return fail('elicitation confirmation was cancelled', { action: 'decline' })
      continue
    }
    Object.defineProperty(content, field.id, {
      value: answerResult.value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return ok({ content })
}

export { CONFIRM_ID }
