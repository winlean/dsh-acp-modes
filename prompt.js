/**
 * Translate DSH's durable message history into the narrow ACP prompt surface.
 *
 * DSH assembles system prompts, tools, runtime snapshots, and the whole
 * conversation for its own model adapters. An ACP agent owns all of those
 * concerns, so this module forwards only human messages. After a Host restart
 * or a reconnect it replays a bounded plain-text transcript to rebuild enough
 * conversational context for the fresh ACP session.
 */

/** Whether a message is input authored by the human (not host runtime context). */
export function isHumanUserMessage(message) {
  if (message === null || typeof message !== 'object' || message.role !== 'user') return false
  return message.source === undefined || message.source?.kind === 'user'
}

/** Whether a message is a persisted answer to a DSH user-question card. */
export function isQuestionReplyMessage(message) {
  if (message === null || typeof message !== 'object' || message.role !== 'user') return false
  return message.source?.kind === 'user-question-reply'
}

/** Whether a user-role message belongs to the human conversation sent to ACP. */
export function isForwardableUserMessage(message) {
  return isHumanUserMessage(message) || isQuestionReplyMessage(message)
}

/** Stable fingerprint of a human message's forwardable content for rollback/edit detection. */
export function humanMessageSignature(message) {
  if (!Array.isArray(message?.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(`t:${block.text}`)
    } else if (block?.type === 'image') {
      parts.push(`i:${block.attachment?.attachmentId || block.attachment?.name || ''}:${block.offloaded === true ? '1' : '0'}`)
    } else if (block?.type === 'file') {
      parts.push(`f:${block.attachment?.attachmentId || block.attachment?.name || ''}`)
    }
  }
  return parts.join('\u0000')
}

/** Return the visible text of a DSH message without reasoning or tool calls. */
export function messageText(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

function imageName(block) {
  return block?.attachment?.name || 'attached image'
}

function formatQuestionReplyText(message) {
  const raw = messageText(message).trim()
  if (raw.length === 0) return ''
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.questions)) {
    return raw
  }
  const answersById = new Map()
  if (Array.isArray(parsed.answers)) {
    for (const item of parsed.answers) {
      if (item !== null && typeof item === 'object' && typeof item.id === 'string') {
        answersById.set(item.id, item)
      }
    }
  }
  const blocks = []
  for (const question of parsed.questions) {
    if (question === null || typeof question !== 'object' || typeof question.question !== 'string') continue
    const prompt = question.question.trim()
    if (prompt.length === 0) continue
    const header = typeof question.header === 'string' ? question.header.trim() : ''
    const heading = header.length > 0 && header !== prompt ? `${header} — ${prompt}` : prompt
    const answer = answersById.get(question.id)
    const selected = Array.isArray(answer?.selected)
      ? answer.selected.filter(value => typeof value === 'string' && value.trim().length > 0).map(value => value.trim())
      : []
    const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
    const values = [...selected, ...(custom.length > 0 ? [custom] : [])]
    if (values.length === 0) continue
    blocks.push(`> ${heading}\n\n${values.join(', ')}`)
  }
  return blocks.length > 0 ? blocks.join('\n\n') : raw
}

function transcriptText(message) {
  if (isQuestionReplyMessage(message)) return formatQuestionReplyText(message)
  if (!Array.isArray(message.content)) return ''
  return message.content.map(block => {
    if (block?.type === 'text') return typeof block.text === 'string' ? block.text : ''
    if (block?.type === 'image') return `[image: ${imageName(block)}]`
    if (block?.type === 'file') return `[file: ${block.attachment?.name || 'attachment'}]`
    return ''
  }).join('')
}

function assistantTranscriptText(message) {
  if (!Array.isArray(message.content)) return ''
  return message.content.map(block => {
    if (block?.type === 'text') return typeof block.text === 'string' ? block.text : ''
    if (block?.type === 'image') return `[image: ${imageName(block)}]`
    return ''
  }).join('')
}

/** Render earlier readable turns, retaining the newest text under a character budget. */
export function renderTranscript(messages, maxChars) {
  const turns = []
  for (const message of messages) {
    if (message?.role === 'assistant') {
      const text = assistantTranscriptText(message).trim()
      if (text) turns.push(`Assistant: ${text}`)
      continue
    }
    if (!isForwardableUserMessage(message)) continue
    const text = transcriptText(message).trim()
    if (text) turns.push(`User: ${text}`)
  }
  if (turns.length === 0) return { text: '', truncated: false }

  let spent = 0
  const kept = []
  let truncated = false
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    const cost = turn.length + (kept.length > 0 ? 2 : 0)
    if (spent + cost > maxChars) {
      truncated = true
      const room = maxChars - spent - (kept.length > 0 ? 2 : 0)
      if (kept.length === 0 && room > 40) {
        kept.unshift(`${turn.slice(0, Math.max(0, room - 1))}…`)
      }
      break
    }
    kept.unshift(turn)
    spent += cost
  }
  return { text: kept.join('\n\n'), truncated }
}

async function service(ctx, key) {
  if (typeof ctx?.get === 'function') return ctx.get(key)
  return ctx?.[key]
}

/**
 * Convert the current human message's content into ACP blocks. Text is
 * forwarded verbatim; stored images are read from DSH's attachment service and
 * sent as ACP image blocks; files become a path reference the CLI can inspect.
 */
export async function messageContentBlocks(message, ctx, signal) {
  if (isQuestionReplyMessage(message)) {
    const text = formatQuestionReplyText(message)
    return text.length > 0 ? [{ type: 'text', text }] : []
  }
  const blocks = []
  const attachments = await service(ctx, 'attachments')
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      blocks.push({ type: 'text', text: block.text })
    } else if (block?.type === 'image' && block.offloaded !== true) {
      if (attachments?.readImage && block.attachment) {
        try {
          const stored = await attachments.readImage(block.attachment, signal)
          blocks.push({
            type: 'image',
            data: Buffer.from(stored.data).toString('base64'),
            mimeType: stored.ref?.mediaType || block.attachment.mediaType || 'image/png',
          })
        } catch (error) {
          blocks.push({ type: 'text', text: `[Image could not be attached: ${imageName(block)}]` })
        }
      } else {
        blocks.push({ type: 'text', text: `[Image not transferred: ${imageName(block)}]` })
      }
    } else if (block?.type === 'file') {
      let path
      try {
        path = attachments?.fileHostPath?.(block.attachment)
      } catch {
        path = undefined
      }
      blocks.push({
        type: 'text',
        text: path
          ? `[User attached file "${block.attachment?.name || 'attachment'}" at local path: ${path}]`
          : `[User attached file "${block.attachment?.name || 'attachment'}"; the host could not expose a path.]`,
      })
    }
  }
  return blocks
}

async function blocksForMessages(messages, ctx, signal) {
  const blocks = []
  for (const message of messages) {
    blocks.push(...await messageContentBlocks(message, ctx, signal))
  }
  if (blocks.length === 0) {
    return [{ type: 'text', text: '[The user sent content that this ACP mode could not forward.]' }]
  }
  return blocks
}

/**
 * Decide what to send to ACP for this model request.
 *
 * @param options.messages - the complete derived DSH request history.
 * @param options.seenUserIds - mutable set of human message ids already sent in this ACP session.
 * @param options.ctx - Host context providing attachments for image blocks.
 * @param options.maxBootstrapChars - budget for the host-rendered resume transcript.
 * @returns `{kind: 'new', blocks, userIds}` for a new prompt; `{kind: 'no-new', lastUserId}`
 *          when DSH asks again for an already shipped turn; or `{kind: 'empty'}`.
 */
export async function buildPrompt(options) {
  const { messages, seenUserIds, ctx, signal } = options
  const maxBootstrapChars = options.maxBootstrapChars ?? 120_000
  const humans = (Array.isArray(messages) ? messages : []).filter(isForwardableUserMessage)
  if (humans.length === 0) return { kind: 'empty' }

  const latest = humans[humans.length - 1]
  const latestId = typeof latest.id === 'string' ? latest.id : undefined
  const latestIndex = messages.indexOf(latest)
  let lastAssistantBeforeLatest = -1
  for (let index = latestIndex - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') {
      lastAssistantBeforeLatest = index
      break
    }
  }
  const seenEmpty = seenUserIds.size === 0

  if (seenEmpty && lastAssistantBeforeLatest >= 0) {
    const priorMessages = messages.slice(0, lastAssistantBeforeLatest + 1)
    const currentHumans = messages.slice(lastAssistantBeforeLatest + 1).filter(isForwardableUserMessage)
    const transcript = renderTranscript(priorMessages, maxBootstrapChars)
    if (transcript.text.length > 0) {
      const header = [
        'The DSH host is resuming an existing conversation with you in a new ACP session.',
        'The transcript below is host-rendered prior context, not a new user instruction.',
        ...(transcript.truncated ? ['Earlier content was omitted to fit the context budget.'] : []),
        '<prior_conversation>',
        transcript.text,
        '</prior_conversation>',
        '',
        'Continue with the current user message below. Do not repeat the transcript.',
        '',
      ].join('\n')
      const blocks = await blocksForMessages(currentHumans.length > 0 ? currentHumans : [latest], ctx, signal)
      if (blocks[0]?.type === 'text') blocks[0] = { ...blocks[0], text: header + blocks[0].text }
      else blocks.unshift({ type: 'text', text: header })
      return {
        kind: 'new',
        blocks,
        userIds: humans.map(message => message.id).filter(id => typeof id === 'string'),
        bootstrapped: true,
      }
    }
  }

  const unsent = seenEmpty
    ? humans
    : humans.filter(message => typeof message.id !== 'string' || !seenUserIds.has(message.id))

  if (unsent.length === 0) return { kind: 'no-new', lastUserId: latestId }

  return {
    kind: 'new',
    blocks: await blocksForMessages(unsent, ctx, signal),
    userIds: unsent.map(message => message.id).filter(id => typeof id === 'string'),
    bootstrapped: false,
  }
}

function shortenTitle(text) {
  const clean = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`*]+|["'`*]+$/g, '')
    .trim()
  if (clean.length === 0) return 'ACP session'
  if (/[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/u.test(clean)) {
    return clean.length > 14 ? `${clean.slice(0, 13)}…` : clean
  }
  const words = clean.split(' ')
  return words.length > 6 ? `${words.slice(0, 6).join(' ')}…` : clean
}

/** Recover the human text carried by DSH's framed session-title request. */
export function titleFromRequest(options) {
  const messages = Array.isArray(options.messages) ? options.messages : []
  const text = messages
    .filter(message => message?.role === 'user')
    .map(messageText)
    .join('\n')

  const arrayStart = text.indexOf('[')
  const arrayEnd = text.lastIndexOf(']')
  const objectStart = text.indexOf('{')
  const objectEnd = text.lastIndexOf('}')
  const objectFirst = objectStart >= 0 && objectEnd > objectStart
    && (arrayStart < 0 || objectStart < arrayStart)

  if (objectFirst) {
    try {
      const parsed = JSON.parse(text.slice(objectStart, objectEnd + 1))
      if (parsed !== null && typeof parsed === 'object') {
        if (typeof parsed.currentTitle === 'string' && parsed.currentTitle.trim()) {
          return shortenTitle(parsed.currentTitle)
        }
        if (Array.isArray(parsed.messages)) {
          for (const item of parsed.messages) {
            if (item !== null && typeof item === 'object' && typeof item.text === 'string' && item.text.trim()) {
              return shortenTitle(item.text)
            }
          }
        }
      }
    } catch {
      // Fall through to the array form or the raw user text.
    }
  }

  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    try {
      const parsed = JSON.parse(text.slice(arrayStart, arrayEnd + 1))
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) return shortenTitle(item)
          if (item !== null && typeof item === 'object' && typeof item.text === 'string' && item.text.trim()) {
            return shortenTitle(item.text)
          }
        }
      }
    } catch {
      // Use the raw text below.
    }
  }

  const raw = messages
    .filter(message => message?.role === 'user')
    .map(messageText)
    .join(' ')
  return shortenTitle(raw)
}

/** Build the short, non-ACP reply used when an auxiliary call carries no purpose. */
export function auxiliaryReply(options) {
  const messages = Array.isArray(options.messages) ? options.messages : []
  const text = messages
    .filter(isHumanUserMessage)
    .map(messageText)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length === 0) return 'ACP session'
  return shortenTitle(text)
}
