import test from 'node:test'
import assert from 'node:assert/strict'
import {
  auxiliaryReply,
  buildPrompt,
  isForwardableUserMessage,
  isHumanUserMessage,
  isQuestionReplyMessage,
  renderTranscript,
  titleFromRequest,
} from '../prompt.js'
import {
  assistantMessage,
  runtimeMessage,
  systemMessage,
  userMessage,
} from './helpers.js'

test('isHumanUserMessage separates human input from host context', () => {
  assert.equal(isHumanUserMessage(userMessage('u1', 'hello')), true)
  assert.equal(isHumanUserMessage(runtimeMessage('r1', 'clock observed')), false)
  assert.equal(isHumanUserMessage(assistantMessage('a1', 'hi')), false)
  assert.equal(isHumanUserMessage({ id: 'rq', role: 'user', content: [{ type: 'text', text: 'one-shot' }] }), true)
})

test('a fresh prompt forwards only the human message, not DSH system or runtime context', async () => {
  const messages = [
    systemMessage('DSH system prompt with hidden tools'),
    runtimeMessage('r1', 'runtime snapshot should not cross ACP'),
    userMessage('u1', 'hello agent'),
  ]
  const prompt = await buildPrompt({
    messages,
    seenUserIds: new Set(),
    ctx: {},
    signal: undefined,
  })
  assert.equal(prompt.kind, 'new')
  assert.deepEqual(prompt.blocks, [{ type: 'text', text: 'hello agent' }])
  assert.deepEqual(prompt.userIds, ['u1'])
  assert.equal(prompt.bootstrapped, false)
})

test('later turns send only unseen human messages to the same ACP session', async () => {
  const seenUserIds = new Set(['u1'])
  const messages = [
    systemMessage('system'),
    userMessage('u1', 'first'),
    assistantMessage('a1', 'ECHO(1): first'),
    runtimeMessage('r2', 'later runtime context'),
    userMessage('u2', 'second'),
  ]
  const prompt = await buildPrompt({
    messages,
    seenUserIds,
    ctx: {},
    signal: undefined,
  })
  assert.equal(prompt.kind, 'new')
  assert.deepEqual(prompt.blocks, [{ type: 'text', text: 'second' }])
  assert.deepEqual(prompt.userIds, ['u2'])
  assert.equal(prompt.bootstrapped, false)
})

test('seen input without new input is reported so the pool can skip or retry', async () => {
  const seenUserIds = new Set(['u1'])
  const prompt = await buildPrompt({
    messages: [userMessage('u1', 'already sent'), assistantMessage('a1', 'already answered')],
    seenUserIds,
    ctx: {},
    signal: undefined,
  })
  assert.deepEqual(prompt, { kind: 'no-new', lastUserId: 'u1' })
})

test('a fresh ACP process receives a bounded prior transcript and the current user message', async () => {
  const messages = [
    systemMessage('system'),
    userMessage('u1', 'earlier question'),
    assistantMessage('a1', 'earlier answer'),
    runtimeMessage('r1', 'runtime context'),
    userMessage('u2', 'current question'),
  ]
  const prompt = await buildPrompt({
    messages,
    seenUserIds: new Set(),
    ctx: {},
    signal: undefined,
    maxBootstrapChars: 50_000,
  })
  assert.equal(prompt.kind, 'new')
  assert.equal(prompt.bootstrapped, true)
  assert.deepEqual(prompt.userIds, ['u1', 'u2'])
  const text = prompt.blocks[0].text
  assert.match(text, /resuming an existing conversation/)
  assert.match(text, /<prior_conversation>/)
  assert.match(text, /User: earlier question/)
  assert.match(text, /Assistant: earlier answer/)
  assert.match(text, /current question/)
  assert.doesNotMatch(text, /system prompt/)
  assert.doesNotMatch(text, /runtime context/)
})

test('a fresh ACP transcript keeps a placeholder for prior assistant images', async () => {
  const messages = [
    userMessage('u1', 'show me'),
    {
      id: 'a1',
      role: 'assistant',
      source: { kind: 'model', provider: 'fake', model: 'fake-model' },
      content: [
        { type: 'text', text: 'result: ' },
        { type: 'image', attachment: { name: 'screen.png' } },
      ],
    },
    userMessage('u2', 'next question'),
  ]
  const prompt = await buildPrompt({
    messages,
    seenUserIds: new Set(),
    ctx: {},
    signal: undefined,
    maxBootstrapChars: 50_000,
  })
  assert.equal(prompt.kind, 'new')
  assert.match(prompt.blocks[0].text, /Assistant: result: \[image: screen\.png\]/)
})

test('image blocks use DSH stored bytes as ACP inline images', async () => {
  const imageBlock = {
    type: 'image',
    attachment: {
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: 4,
      width: 2,
      height: 2,
      name: 'pixel.png',
    },
  }
  const ctx = {
    get(key) {
      if (key !== 'attachments') return undefined
      return {
        async readImage(ref) {
          assert.equal(ref.attachmentId, 'att-1')
          return { ref, data: new Uint8Array([1, 2, 3, 4]) }
        },
      }
    },
  }
  const prompt = await buildPrompt({
    messages: [userMessage('u1', 'look at this', [imageBlock])],
    seenUserIds: new Set(),
    ctx,
    signal: undefined,
  })
  assert.equal(prompt.kind, 'new')
  assert.deepEqual(prompt.blocks[0], { type: 'text', text: 'look at this' })
  assert.deepEqual(prompt.blocks[1], {
    type: 'image',
    data: Buffer.from([1, 2, 3, 4]).toString('base64'),
    mimeType: 'image/png',
  })
})

test('transcript rendering keeps the newest turns and respects its budget', () => {
  const messages = [
    userMessage('u1', 'oldest question that is long enough to matter'),
    assistantMessage('a1', 'middle answer'),
    userMessage('u2', 'newest question'),
  ]
  const rendered = renderTranscript(messages, 50)
  assert.equal(rendered.truncated, true)
  assert.ok(rendered.text.length <= 51)
  assert.match(rendered.text, /newest question/)
})

test('auxiliary replies are short single-line text and empty input stays callable', () => {
  assert.equal(auxiliaryReply({ messages: [userMessage('u1', '  hello\n  world  ')] }), 'hello world')
  assert.equal(auxiliaryReply({ messages: [] }), 'ACP session')
})

test('a message with no human input returns empty rather than inventing a prompt', async () => {
  const prompt = await buildPrompt({
    messages: [systemMessage('system'), runtimeMessage('r1', 'context')],
    seenUserIds: new Set(),
    ctx: {},
    signal: undefined,
  })
  assert.deepEqual(prompt, { kind: 'empty' })
})

test('session-title auxiliary input produces a real, distinct title from its framed JSON', () => {
  const arrayInput = {
    messages: [{
      role: 'user',
      source: { kind: 'dsh-session-title-llm' },
      content: [{
        type: 'text',
        text: 'Generate the session title from this JSON array of human messages:\n'
          + JSON.stringify([{ seq: 1, text: 'Investigate why ACP sessions lose their titles' }]),
      }],
    }],
  }
  assert.equal(titleFromRequest(arrayInput), 'Investigate why ACP sessions lose their…')

  const objectInput = {
    messages: [{
      role: 'user',
      source: { kind: 'dsh-session-title-llm' },
      content: [{
        type: 'text',
        text: 'Update the session title from this JSON object:\n'
          + JSON.stringify({
            currentTitle: 'Existing descriptive title',
            messages: [{ seq: 1, text: 'A completely different new question' }],
          }),
      }],
    }],
  }
  assert.equal(titleFromRequest(objectInput), 'Existing descriptive title')
  assert.equal(titleFromRequest({ messages: [] }), 'ACP session')
})

test('a fresh ACP bootstrap preserves all unanswered human messages and their images after the last assistant turn', async () => {
  const imageBlock = {
    type: 'image',
    attachment: {
      attachmentId: 'att-2',
      mediaType: 'image/png',
      bytes: 4,
      width: 2,
      height: 2,
      name: 'queued.png',
    },
  }
  const ctx = {
    get(key) {
      if (key !== 'attachments') return undefined
      return {
        async readImage(ref) {
          return { ref, data: new Uint8Array([9, 8, 7, 6]) }
        },
      }
    },
  }
  const messages = [
    userMessage('u1', 'earlier question'),
    assistantMessage('a1', 'earlier answer'),
    userMessage('u2', 'queued with image', [imageBlock]),
    userMessage('u3', 'follow-up before reply'),
  ]
  const prompt = await buildPrompt({
    messages,
    seenUserIds: new Set(),
    ctx,
    signal: undefined,
    maxBootstrapChars: 50_000,
  })
  assert.equal(prompt.kind, 'new')
  assert.equal(prompt.bootstrapped, true)
  assert.deepEqual(prompt.userIds, ['u1', 'u2', 'u3'])
  assert.match(prompt.blocks[0].text, /<prior_conversation>[\s\S]*User: earlier question[\s\S]*Assistant: earlier answer[\s\S]*<\/prior_conversation>/)
  assert.doesNotMatch(prompt.blocks[0].text.split('</prior_conversation>')[0], /queued with image/)
  assert.match(prompt.blocks[0].text, /queued with image/)
  assert.deepEqual(prompt.blocks[1], {
    type: 'image',
    data: Buffer.from([9, 8, 7, 6]).toString('base64'),
    mimeType: 'image/png',
  })
  assert.deepEqual(prompt.blocks[2], { type: 'text', text: 'follow-up before reply' })
})

test('user-question-reply messages format as readable Q&A in prompts and resume transcripts', async () => {
  const reply = {
    id: 'qr-1',
    role: 'user',
    source: { kind: 'user-question-reply', callId: 'acp-question:1', outcome: 'answered' },
    content: [{
      type: 'text',
      text: JSON.stringify({
        kind: 'answer_to_pending_question',
        tool: 'ask_user_question',
        callId: 'acp-question:1',
        questions: [
          { id: 'q1', header: 'Layout', question: 'Which layout should I use?' },
          { id: 'q2', question: 'Any extra note?' },
        ],
        answers: [
          { id: 'q1', selected: ['Layout B'] },
          { id: 'q2', selected: [], custom: 'Keep it compact' },
        ],
      }),
    }],
  }
  assert.equal(isHumanUserMessage(reply), false)
  assert.equal(isQuestionReplyMessage(reply), true)
  assert.equal(isForwardableUserMessage(reply), true)

  const live = await buildPrompt({
    messages: [userMessage('u1', 'plan this'), assistantMessage('a1', 'asking'), reply],
    seenUserIds: new Set(['u1']),
    ctx: {},
    signal: undefined,
  })
  assert.equal(live.kind, 'new')
  assert.deepEqual(live.userIds, ['qr-1'])
  assert.equal(
    live.blocks[0].text,
    '> Layout — Which layout should I use?\n\nLayout B\n\n> Any extra note?\n\nKeep it compact',
  )

  const skipped = await buildPrompt({
    messages: [userMessage('u1', 'plan this'), reply, assistantMessage('a1', 'done')],
    seenUserIds: new Set(['u1', 'qr-1']),
    ctx: {},
    signal: undefined,
  })
  assert.deepEqual(skipped, { kind: 'no-new', lastUserId: 'qr-1' })

  const resumed = await buildPrompt({
    messages: [userMessage('u1', 'plan this'), reply, assistantMessage('a1', 'done'), userMessage('u2', 'next')],
    seenUserIds: new Set(),
    ctx: {},
    signal: undefined,
    maxBootstrapChars: 50_000,
  })
  assert.equal(resumed.kind, 'new')
  assert.equal(resumed.bootstrapped, true)
  assert.match(resumed.blocks[0].text, /<prior_conversation>[\s\S]*Layout — Which layout should I use\?[\s\S]*Layout B[\s\S]*<\/prior_conversation>/)
  assert.match(resumed.blocks[0].text, /next$/)
})
