import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url))

function memoryStore(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function loadClientModule() {
  let registration
  const window = { __ModuleLoader__: { load(entry) { registration = entry } } }
  vm.runInNewContext(readFileSync(CLIENT_PATH, 'utf8'), { window })
  assert.equal(registration.id, 'dsh-acp-modes')
  return registration.factory()
}

function pickGroups(state) {
  return Array.from(state.groups, group => group.id)
}

test('client model picker hides unrelated providers per Session mode', async () => {
  const module = loadClientModule()
  assert.deepEqual(Array.from(module.inject), ['modelDirectories', 'sessions', 'slots'])

  const groups = [
    { id: 'deepseek-official', name: 'DeepSeek', models: [] },
    { id: 'fake-acp', name: 'Fake ACP', models: [] },
    { id: 'second-acp', name: 'Second ACP', models: [] },
  ]
  const failures = [
    { id: 'fake-acp', name: 'Fake ACP', message: 'failed' },
    { id: 'deepseek-official', name: 'DeepSeek', message: 'failed' },
  ]
  const initial = {
    current: { provider: 'deepseek-official', model: 'deepseek-flash' },
    routable: true,
    groups,
    failures,
    status: 'ready',
    pending: null,
    error: null,
  }
  const originalStore = memoryStore(initial)
  let originalDisposeCalls = 0
  const selections = []
  const originalDirectory = {
    store: originalStore,
    async load() { return originalStore.getSnapshot() },
    async select(selection) {
      selections.push(selection)
      return { ok: true, value: undefined }
    },
    dispose() {
      originalDisposeCalls += 1
    },
  }
  const originalDispose = originalDirectory.dispose
  const originalDirectoryFor = function directoryFor() { return originalDirectory }
  const service = { directoryFor: originalDirectoryFor }
  let configValue = [
    { preset: 'fake-acp', provider: 'fake-acp' },
    { preset: 'second-acp', provider: 'second-acp' },
  ]
  const configListeners = new Set()
  const config = {
    clientModes: {
      get: () => configValue,
      subscribe(listener) {
        configListeners.add(listener)
        return () => { configListeners.delete(listener) }
      },
    },
  }
  const sessionList = memoryStore({
    byId: { session: { projectionValues: { agentPreset: 'standard' } } },
  })
  const cleanups = []
  const ctx = {
    modelDirectories: service,
    sessions: { list: sessionList },
    effect(run) {
      const dispose = run()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
  }

  module.apply(ctx, config)
  const directory = service.directoryFor('session')
  assert.equal(service.directoryFor('session'), directory)
  assert.notEqual(directory, originalDirectory)

  // Standard Session: ACP groups and their failures are hidden, others remain.
  assert.deepEqual(pickGroups(directory.store.getSnapshot()), ['deepseek-official'])
  assert.deepEqual(Array.from(directory.store.getSnapshot().failures, item => item.id), ['deepseek-official'])
  assert.deepEqual(pickGroups(await directory.load()), ['deepseek-official'])

  // Selecting the ACP preset hides non-ACP groups immediately, before the
  // Host has moved the current model selection to the ACP provider.
  sessionList.set({ byId: { session: { projectionValues: { agentPreset: 'fake-acp' } } } })
  assert.deepEqual(pickGroups(directory.store.getSnapshot()), ['fake-acp'])
  assert.deepEqual(Array.from(directory.store.getSnapshot().failures, item => item.id), ['fake-acp'])

  // The Session preset is authoritative once it is known: a conflicting
  // current ACP provider does not move the picker to another ACP mode.
  originalStore.set({ ...initial, current: { provider: 'second-acp', model: 'm' } })
  assert.deepEqual(pickGroups(directory.store.getSnapshot()), ['fake-acp'])

  // Without a projected preset, the current ACP provider is the fallback.
  sessionList.set({ byId: { session: {} } })
  assert.deepEqual(pickGroups(directory.store.getSnapshot()), ['second-acp'])

  // A known Standard preset hides ACP providers even if an old current
  // selection still points at one.
  sessionList.set({ byId: { session: { projectionValues: { agentPreset: 'standard' } } } })
  assert.deepEqual(pickGroups(directory.store.getSnapshot()), ['deepseek-official'])

  // Selecting from the filtered directory still reaches the original one.
  await directory.select({ provider: 'second-acp', model: 'm', reasoningEffort: 'high' })
  assert.deepEqual(selections, [{ provider: 'second-acp', model: 'm', reasoningEffort: 'high' }])

  sessionList.set({ byId: { session: { projectionValues: { agentPreset: 'second-acp' } } } })
  // Config updates refresh the set of hidden ACP providers.
  configValue = [{ preset: 'second-acp', provider: 'second-acp' }]
  for (const listener of [...configListeners]) listener()
  assert.deepEqual(pickGroups(directory.store.getSnapshot()), ['second-acp'])

  configValue = [
    { preset: 'fake-acp', provider: 'fake-acp' },
    { preset: 'second-acp', provider: 'second-acp' },
  ]
  for (const listener of [...configListeners]) listener()

  // Returning to Standard mode hides all configured ACP providers again.
  originalStore.set({ ...initial, current: { provider: 'deepseek-official', model: 'deepseek-flash' } })
  sessionList.set({ byId: { session: { projectionValues: { agentPreset: 'standard' } } } })
  assert.deepEqual(pickGroups(directory.store.getSnapshot()), ['deepseek-official'])

  // The original directory's disposal tears down its wrapper subscription.
  assert.equal(originalStore.listenerCount(), 1)
  originalDirectory.dispose()
  assert.equal(originalDisposeCalls, 1)
  assert.equal(originalStore.listenerCount(), 0)
  assert.equal(originalDirectory.dispose, originalDispose)

  for (const cleanup of cleanups) cleanup()
  assert.equal(service.directoryFor, originalDirectoryFor)
})

test('client hides chat context injections with a shadowing renderer', () => {
  const module = loadClientModule()
  assert.ok(Array.from(module.inject).includes('slots'))

  let injectedName
  let registered
  let registerDisposeCalls = 0
  const cleanups = []
  const ctx = {
    slots: {
      inject(name, callback) {
        injectedName = name
        const disposeRow = callback()
        return () => { disposeRow() }
      },
      register(options, component) {
        registered = { options, component }
        return () => { registerDisposeCalls += 1 }
      },
    },
    effect(run) {
      const dispose = run()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
  }

  module.apply(ctx, {})

  assert.equal(injectedName, 'conversation.chat.node')
  assert.equal(registered.options.name, 'conversation.chat.node')
  assert.equal(registered.options.key, 'context')
  assert.equal(registered.options.priority, -1)
  assert.equal(registered.component(), null)
  assert.equal(registerDisposeCalls, 0)

  for (const cleanup of cleanups) cleanup()
  assert.equal(registerDisposeCalls, 1)
})
