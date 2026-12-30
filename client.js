/**
 * Web half of dsh-acp-modes.
 *
 * DSH's model catalog is a single Host-wide list, so the picker normally shows
 * every provider in every Session. The Host plugin rejects incompatible
 * choices, but that still leaves other providers visible as dead options.
 * This client half derives the per-Session model directory from the shared
 * catalog and hides providers the current ACP mode cannot use:
 *
 * - an ACP Session shows only its own mode provider;
 * - other Sessions hide all configured ACP providers.
 *
 * The safe preset/provider pairs come from the Host Config's volatile
 * `clientModes` field, so no command, environment or credential is sent to
 * the browser.
 *
 * This half also filters DSH's chat context-injection rows. Tool updates,
 * runtime/time context, skill catalogs and permission/model notices are
 * durable model input, but they are not part of the human conversation; an
 * empty chat-node renderer hides them without changing the session log.
 */
window.__ModuleLoader__.load({
  id: 'dsh-acp-modes',
  factory() {
    const NAME = 'dsh-acp-modes'

    /** Hide durable DSH context injections from the visible Chat transcript. */
    function HideContextRow() {
      return null
    }

    function readRouting(config) {
      let list
      try {
        list = config?.clientModes?.get?.()
      } catch {
        list = undefined
      }
      const providers = new Set()
      const presetToProvider = new Map()
      for (const item of Array.isArray(list) ? list : []) {
        if (item === null || typeof item !== 'object') continue
        if (typeof item.provider !== 'string' || item.provider.length === 0) continue
        providers.add(item.provider)
        if (typeof item.preset === 'string' && item.preset.length > 0) {
          presetToProvider.set(item.preset, item.provider)
        }
      }
      return { providers, presetToProvider }
    }

    function filteredSnapshot(state, routing, activeProvider) {
      const groups = state.groups.filter(group => activeProvider !== undefined
        ? group.id === activeProvider
        : !routing.providers.has(group.id))
      const failures = (state.failures ?? []).filter(failure => activeProvider !== undefined
        ? failure.id === activeProvider
        : !routing.providers.has(failure.id))
      return { ...state, groups, failures }
    }

    function createController(original, sessionId, ctx, config, onDispose) {
      let lastOriginal
      let lastFilterKey
      let snapshot
      const listeners = new Set()
      const presetOfSession = () => {
        try {
          const summary = ctx.sessions.list.getSnapshot().byId[sessionId]
          const preset = summary?.projectionValues?.agentPreset
          return typeof preset === 'string' ? preset : undefined
        } catch {
          return undefined
        }
      }
      const compute = () => {
        const routing = readRouting(config)
        const originalState = original.store.getSnapshot()
        const currentProvider = originalState.current?.provider
        const preset = presetOfSession()
        const mapped = preset === undefined ? undefined : routing.presetToProvider.get(preset)
        let activeProvider
        if (mapped !== undefined && routing.providers.has(mapped)) {
          activeProvider = mapped
        } else if (preset === undefined
          && typeof currentProvider === 'string'
          && routing.providers.has(currentProvider)) {
          // A blank Session may not have projected its preset yet; its current
          // ACP model still identifies the dedicated mode.
          activeProvider = currentProvider
        }
        const filterKey = activeProvider !== undefined
          ? `only:${activeProvider}`
          : `hide:${[...routing.providers].sort().join(',')}`
        if (originalState === lastOriginal && filterKey === lastFilterKey) return false
        lastOriginal = originalState
        lastFilterKey = filterKey
        snapshot = filteredSnapshot(originalState, routing, activeProvider)
        return true
      }
      const refresh = () => {
        if (!compute()) return
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            // A consumer's listener must not break other subscribers.
          }
        }
      }

      compute()
      const unsubscribeStore = original.store.subscribe(refresh)
      let disposed = false
      const controller = {
        store: {
          subscribe(listener) {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
          getSnapshot() {
            return snapshot
          },
        },
        refresh,
        dispose() {
          if (disposed) return
          disposed = true
          unsubscribeStore()
          listeners.clear()
          onDispose()
        },
      }
      return controller
    }

    function apply(ctx, config) {
      if (ctx.slots !== undefined && typeof ctx.slots.inject === 'function') {
        ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: 'context',
          priority: -1,
        }, HideContextRow)), 'acp-modes: hide context injection rows')
      }
      const service = ctx.modelDirectories
      if (service === undefined || typeof service.directoryFor !== 'function') return
      const originalDirectoryFor = service.directoryFor.bind(service)
      const ownDescriptor = Object.getOwnPropertyDescriptor(service, 'directoryFor')
      const controllers = new Set()
      const wrappers = new WeakMap()

      const refreshAll = () => {
        for (const controller of [...controllers]) controller.refresh()
      }
      const wrap = (original, sessionId) => {
        const existing = wrappers.get(original)
        if (existing !== undefined) return existing
        const originalDispose = original.dispose
        const disposeDescriptor = Object.getOwnPropertyDescriptor(original, 'dispose')
        let wrappedDispose
        let disposeWrapped = false
        let controller
        controller = createController(original, sessionId, ctx, config, () => {
          controllers.delete(controller)
          if (!disposeWrapped) return
          try {
            if (Object.getOwnPropertyDescriptor(original, 'dispose')?.value === wrappedDispose) {
              if (disposeDescriptor !== undefined) original.dispose = disposeDescriptor.value
              else delete original.dispose
            }
          } catch {
            // The directory is already being dropped.
          }
        })
        controllers.add(controller)
        if (typeof originalDispose === 'function') {
          wrappedDispose = function dispose(...args) {
            controller.dispose()
            return originalDispose.apply(this, args)
          }
          try {
            original.dispose = wrappedDispose
            disposeWrapped = true
          } catch {
            disposeWrapped = false
          }
        }
        const store = controller.store
        const wrapper = new Proxy(original, {
          get(target, property) {
            if (property === 'store') return store
            if (property === 'load') {
              return async () => {
                await target.load()
                controller.refresh()
                return store.getSnapshot()
              }
            }
            if (property === 'select') return selection => target.select(selection)
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
        wrappers.set(original, wrapper)
        return wrapper
      }

      const patched = function directoryFor(sessionId) {
        return wrap(originalDirectoryFor(sessionId), sessionId)
      }
      try {
        service.directoryFor = patched
      } catch {
        return
      }

      const disposers = []
      try {
        const unsubscribeSessions = ctx.sessions?.list?.subscribe?.(refreshAll)
        if (typeof unsubscribeSessions === 'function') disposers.push(unsubscribeSessions)
      } catch {
        // The wrapper still filters the current store; live preset changes just
        // refresh on the next directory update if the session list is absent.
      }
      try {
        const unsubscribeConfig = config?.clientModes?.subscribe?.(refreshAll)
        if (typeof unsubscribeConfig === 'function') disposers.push(unsubscribeConfig)
      } catch {
        // Static configuration is still applied on the next store update.
      }

      ctx.effect(() => () => {
        try {
          if (Object.getOwnPropertyDescriptor(service, 'directoryFor')?.value === patched) {
            if (ownDescriptor !== undefined) service.directoryFor = ownDescriptor.value
            else delete service.directoryFor
          }
        } catch {
          // The service was already replaced or removed.
        }
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            // Cleanup is best-effort.
          }
        }
        for (const controller of [...controllers]) controller.dispose()
      }, 'acp-modes: model picker provider visibility')
    }

    return {
      name: NAME,
      inject: ['modelDirectories', 'sessions', 'slots'],
      apply,
    }
  },
})
