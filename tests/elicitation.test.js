import test from 'node:test'
import assert from 'node:assert/strict'
import { buildElicitationForm, CONFIRM_ID, contentFromAnswers } from '../elicitation.js'

function schema(properties, required = []) {
  return {
    message: 'Choose values for the task',
    mode: 'form',
    requestedSchema: { type: 'object', properties, required },
  }
}

test('elicitation maps ACP fields to DSH questions without leaking option values', () => {
  const form = buildElicitationForm(schema({
    target: {
      type: 'string',
      title: 'Target',
      oneOf: [
        { const: 'staging', title: 'Staging', description: 'A staging target' },
        { const: 'production', title: 'Production' },
      ],
    },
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
    note: { type: 'string', title: 'Note', description: 'Optional notes' },
    confirmed: { type: 'boolean', title: 'Confirmed' },
    retries: { type: 'integer', title: 'Retries', minimum: 1, maximum: 5, default: 2 },
  }, ['target']))

  assert.equal(form.ok, true)
  assert.equal(form.questions.length, 5)
  assert.equal(form.questions[0].id, 'target')
  assert.equal(form.questions[0].question, 'Target')
  assert.match(form.questions[0].detail, /Choose values for the task/)
  assert.deepEqual(form.questions[0].options, [
    { label: 'Staging', description: 'A staging target' },
    { label: 'Production' },
  ])
  assert.deepEqual(form.fields[0].options.map(option => option.value), ['staging', 'production'])
  assert.equal(form.questions[1].multiSelect, true)
  assert.deepEqual(form.questions[1].options.map(option => option.label), ['API', 'Worker'])
  assert.deepEqual(form.questions[2], { id: 'note', question: 'Note', detail: 'Optional notes' })
  assert.deepEqual(form.questions[3].options, [{ label: 'Yes' }, { label: 'No' }])
  assert.match(form.questions[4].detail, /Minimum: 1/)
  assert.match(form.questions[4].detail, /Maximum: 5/)
  assert.match(form.questions[4].detail, /Default: 2/)
})

test('elicitation answers convert selected labels and custom text back to ACP types', () => {
  const form = buildElicitationForm(schema({
    target: {
      type: 'string',
      title: 'Target',
      enum: ['staging', 'production'],
    },
    tags: {
      type: 'array',
      title: 'Tags',
      items: { enum: ['api', 'worker'] },
    },
    note: { type: 'string', title: 'Note' },
    confirmed: { type: 'boolean', title: 'Confirmed' },
    retries: { type: 'integer', title: 'Retries', minimum: 1, maximum: 5 },
  }, ['target', 'tags', 'note', 'confirmed', 'retries']))

  assert.equal(form.ok, true)
  const converted = contentFromAnswers(form.fields, {
    answers: [
      { id: 'target', selected: [], custom: 'production' },
      { id: 'tags', selected: ['api'], custom: 'worker' },
      { id: 'note', selected: [], custom: 'ship it' },
      { id: 'confirmed', selected: ['Yes'] },
      { id: 'retries', selected: [], custom: '3' },
    ],
  })

  assert.deepEqual(converted, {
    ok: true,
    content: {
      target: 'production',
      tags: ['api', 'worker'],
      note: 'ship it',
      confirmed: true,
      retries: 3,
    },
  })
})

test('elicitation rejects missing required fields and invalid enum values', () => {
  const form = buildElicitationForm(schema({
    target: { type: 'string', title: 'Target', enum: ['staging', 'production'] },
    tags: { type: 'array', title: 'Tags', items: { enum: ['api', 'worker'] } },
  }, ['target', 'tags']))
  assert.equal(form.ok, true)

  assert.equal(contentFromAnswers(form.fields, { answers: [] }).ok, false)
  assert.equal(contentFromAnswers(form.fields, {
    answers: [{ id: 'target', selected: ['production'] }],
  }).ok, false)
  assert.equal(contentFromAnswers(form.fields, {
    answers: [
      { id: 'target', selected: [], custom: 'not-a-target' },
      { id: 'tags', selected: ['api'] },
    ],
  }).ok, false)
})

test('Agy-style paired Other fields merge into their choice question', () => {
  const form = buildElicitationForm(schema({
    q1: {
      type: 'string',
      title: '请选择颜色：',
      oneOf: [
        { const: '1', title: '红' },
        { const: '2', title: '蓝' },
      ],
    },
    q1_other: {
      type: 'string',
      title: 'Other',
      description: 'Optional free-form answer to: 请选择颜色：',
    },
    q2: {
      type: 'string',
      title: '请选择大小：',
      oneOf: [
        { const: '1', title: '大' },
        { const: '2', title: '小' },
      ],
    },
    q2_other: {
      type: 'string',
      title: 'Other',
      description: 'Optional free-form answer to: 请选择大小：',
    },
    q3: {
      type: 'string',
      title: '请选择模式：',
      oneOf: [
        { const: '1', title: '快' },
        { const: '2', title: '慢' },
      ],
    },
    q3_other: {
      type: 'string',
      title: 'Other',
      description: 'Optional free-form answer to: 请选择模式：',
    },
  }))

  assert.equal(form.ok, true)
  assert.deepEqual(form.questions.map(question => question.id), ['q1', 'q2', 'q3'])
  assert.equal(form.fields.find(field => field.id === 'q1_other').hidden, true)
  assert.equal(form.fields.find(field => field.id === 'q1').otherId, 'q1_other')
  assert.deepEqual(contentFromAnswers(form.fields, {
    answers: [
      { id: 'q1', selected: [], custom: '紫色' },
      { id: 'q2', selected: ['大'] },
      { id: 'q3', selected: [], custom: '中' },
    ],
  }), {
    ok: true,
    content: {
      q1_other: '紫色',
      q2: '1',
      q3_other: '中',
    },
  })
})

test('a paired Other answer can supplement a multi-select choice', () => {
  const form = buildElicitationForm(schema({
    colors: {
      type: 'array',
      title: 'Colors',
      items: {
        anyOf: [
          { const: 'red', title: 'F1' },
          { const: 'blue', title: 'F2' },
        ],
      },
    },
    colors_other: { type: 'string', title: 'Other' },
  }))

  assert.equal(form.ok, true)
  assert.deepEqual(form.questions.map(question => question.id), ['colors'])
  assert.deepEqual(contentFromAnswers(form.fields, {
    answers: [{ id: 'colors', selected: ['F1'], custom: 'purple' }],
  }), {
    ok: true,
    content: {
      colors: ['red'],
      colors_other: 'purple',
    },
  })
  assert.deepEqual(contentFromAnswers(form.fields, {
    answers: [{ id: 'colors', selected: [], custom: 'F2' }],
  }), {
    ok: true,
    content: {
      colors: ['blue'],
    },
  })
})

test('Codex user-input forms merge the note field into the choice question', () => {
  const form = buildElicitationForm({
    message: 'What kind of change did you have in mind?',
    mode: 'form',
    requestedSchema: {
      type: 'object',
      description: 'Codex keeps working while you answer. Your answer continues the conversation.',
      required: ['q1'],
      properties: {
        q1: {
          type: 'string',
          title: 'What kind of change did you have in mind?',
          oneOf: [
            { const: 'A', title: 'Edit existing content' },
            { const: 'B', title: 'Add something new' },
            { const: 'C', title: 'Leave everything as it is' },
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

  assert.equal(form.ok, true)
  assert.deepEqual(form.questions.map(question => question.id), ['q1'])
  assert.equal(form.questions[0].question, 'What kind of change did you have in mind?')
  assert.match(form.questions[0].detail, /Codex keeps working while you answer/)
  assert.deepEqual(form.questions[0].options.map(option => option.label), [
    'Edit existing content',
    'Add something new',
    'Leave everything as it is',
  ])
  const parent = form.fields.find(field => field.id === 'q1')
  const note = form.fields.find(field => field.id === 'q1_note')
  assert.equal(parent.otherId, 'q1_note')
  assert.equal(parent.codexOtherValue, 'None of the above')
  assert.equal(note.hidden, true)

  assert.deepEqual(contentFromAnswers(form.fields, {
    answers: [{ id: 'q1', selected: ['Add something new'] }],
  }), { ok: true, content: { q1: 'B' } })
  assert.deepEqual(contentFromAnswers(form.fields, {
    answers: [{ id: 'q1', selected: [], custom: 'Use the blue variant' }],
  }), {
    ok: true,
    content: {
      q1: 'None of the above',
      q1_note: 'Use the blue variant',
    },
  })
  assert.deepEqual(contentFromAnswers(form.fields, {
    answers: [{ id: 'q1', selected: ['Add something new'], custom: 'Use the blue variant' }],
  }), {
    ok: true,
    content: {
      q1: 'B',
      q1_note: 'Use the blue variant',
    },
  })
})

test('Codex sync user input shows the field title instead of the generic form message', () => {
  const form = buildElicitationForm({
    message: 'Codex needs your input to continue.',
    mode: 'form',
    requestedSchema: {
      type: 'object',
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
  })

  assert.equal(form.ok, true)
  assert.equal(form.questions.length, 1)
  assert.equal(form.questions[0].question, 'Which layout should I use?')
  assert.match(form.questions[0].detail, /Codex needs your input to continue/)
})

test('an empty form asks for confirmation without fabricating ACP content', () => {
  const form = buildElicitationForm({ message: 'Proceed?', mode: 'form', requestedSchema: { type: 'object' } })
  assert.equal(form.ok, true)
  assert.equal(form.questions[0].id, CONFIRM_ID)
  assert.deepEqual(form.questions[0].options, [{ label: 'Continue' }, { label: 'Cancel' }])
  assert.deepEqual(contentFromAnswers(form.fields, {
    answers: [{ id: CONFIRM_ID, selected: ['Continue'] }],
  }), { ok: true, content: {} })
  assert.deepEqual(contentFromAnswers(form.fields, {
    answers: [{ id: CONFIRM_ID, selected: ['Cancel'] }],
  }), { ok: false, reason: 'elicitation confirmation was cancelled', action: 'decline' })
})

test('unsupported elicitation property types are declined rather than guessed', () => {
  assert.equal(buildElicitationForm(schema({
    nested: { type: 'object' },
  })).ok, false)
  assert.equal(buildElicitationForm({
    message: 'Missing schema',
    mode: 'form',
  }).ok, false)
})
