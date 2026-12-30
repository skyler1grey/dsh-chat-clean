/**
 * Wire-minimal filter for Chat（无提醒）.
 *
 * The requirement for chat-clean is "only the chat content". After the normal
 * clean preset helpers have removed reminders/tools/system, this module trims
 * the exact JSON prepared by both the built-in DeepSeek adapter and the
 * OpenAI-compatible pi-ai adapter down to the minimum protocol envelope plus
 * visible conversation text, for chat-clean sessions only:
 *
 *   - body is reduced to only `model`, `stream`, `messages` (the DeepSeek
 *     Messages endpoint accepts omission of `max_tokens`; verified with HTTP
 *     200); in particular `tools`, `thinking`, `output_config`, `temperature`,
 *     `stop`, `max_tokens` and `system` are removed;
 *   - hidden reasoning blocks in assistant history are removed from `messages`,
 *     so only visible user/assistant chat text is sent back on later turns;
 *   - for pi-ai `openai-completions` routes (custom gateways such as
 *     new-api), an injected `onPayload` hook applies the same allowlist and
 *     removes generated extras such as `max_completion_tokens`, `store` and
 *     `stream_options`;
 *   - automatic model-generated session titles are suppressed for chat-clean
 *     sessions, so there is no extra title-LLM request (the local fallback title
 *     still works and does not use the network);
 *   - `dsh_session_log` is declined via its official per-session exclusion and
 *     its accept callback is suppressed if it was prepared anyway;
 *   - `dsh_plugin_packages` is filtered from the prepared extension fields.
 *
 * Other presets are left untouched. This is a compatibility shim against DSH
 * 0.4.0-rc.1 internals; re-check the private service shapes after DSH upgrades.
 *
 * DSH 0.4 types `DeepSeekLlmApiExtensionRequest.body` as readonly, but its
 * DeepSeek adapter still passes the freshly serialized, extensible request
 * object to `prepare()` before building the HTTP payload. Rewriting that
 * request-local object is therefore still effective. It is never shared with
 * the persisted session or the provider's options. If a later DSH freezes or
 * clones the body before calling providers, move this allowlist to a
 * pre-serialization hook and repeat the HTTP body probes.
 *
 * @module @skyler1grey/dsh-chat-clean/wire-minimal
 */

const STATE = Symbol.for('@skyler1grey/dsh-chat-clean/wire-minimal-state')
const TITLE_STATE = Symbol.for('@skyler1grey/dsh-chat-clean/wire-minimal-title-state')
const PI_STATE = Symbol.for('@skyler1grey/dsh-chat-clean/wire-minimal-pi-state')
const PI_MODELS_PATCHED = Symbol.for('@skyler1grey/dsh-chat-clean/wire-minimal-pi-models-patched')
const KEEP_BODY_KEYS = new Set(['model', 'stream', 'messages'])
const HIDDEN_REASONING_TYPES = new Set(['thinking', 'redacted_thinking', 'reasoning'])
const HIDDEN_PI_REASONING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_text', 'reasoning_details', 'reasoning_opaque']
const LOG_FIELD = 'dsh_session_log'
const PACKAGES_FIELD = 'dsh_plugin_packages'

/** @param {any} ctx */
function service(ctx, name) {
  try {
    return ctx.get?.(name) ?? ctx.root?.get?.(name)
  } catch {
    return undefined
  }
}

/** @param {any} agent @param {any} presets */
function isChatCleanAgent(agent, presets) {
  if (agent === null || typeof agent !== 'object') return false
  try {
    return presets?.composedPreset?.(agent.ctx) === 'chat-clean'
  } catch {
    return false
  }
}

/**
 * One synchronous, side-effect-free predicate for this owner.
 * @param {any} ctx
 */
function sessionPredicate(ctx) {
  return (sessionId) => {
    if (typeof sessionId !== 'string') return false
    const agents = service(ctx, 'agents')
    const presets = service(ctx, 'agentPresets')
    return isChatCleanAgent(agents?.get?.(sessionId), presets)
  }
}

/**
 * Strip everything that is not visible chat text from a serialized body.
 * @param {any} body
 */
function minimizeBody(body) {
  if (body === null || typeof body !== 'object') return
  for (const key of Object.keys(body)) {
    if (!KEEP_BODY_KEYS.has(key)) delete body[key]
  }
  if (!Array.isArray(body.messages)) return
  for (const message of body.messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    message.content = message.content.filter(block => !HIDDEN_REASONING_TYPES.has(block?.type))
  }
  // Drop an assistant turn that contained only hidden reasoning and no visible text.
  for (let index = body.messages.length - 1; index >= 0; index -= 1) {
    const message = body.messages[index]
    if (message?.role === 'assistant' && Array.isArray(message.content) && message.content.length === 0) {
      body.messages.splice(index, 1)
    }
  }
}

/** Apply the visible-chat-only allowlist to a pi-ai OpenAI-completions payload.
 * @param {any} payload
 * @param {any} model
 */
function minimizePiPayload(payload, model) {
  if (payload === null || typeof payload !== 'object' || model?.api !== 'openai-completions') return
  for (const key of Object.keys(payload)) {
    if (!KEEP_BODY_KEYS.has(key)) delete payload[key]
  }
  if (!Array.isArray(payload.messages)) return
  for (const message of payload.messages) {
    if (message === null || typeof message !== 'object') continue
    for (const key of Object.keys(message)) {
      if (key !== 'role' && key !== 'content') delete message[key]
    }
    for (const field of HIDDEN_PI_REASONING_FIELDS) delete message[field]
    if (!Array.isArray(message.content)) continue
    message.content = message.content.filter(block => !HIDDEN_REASONING_TYPES.has(block?.type))
    for (const block of message.content) {
      if (block !== null && typeof block === 'object') delete block.cache_control
    }
  }
}

/**
 * Wrap the snapshot's pi-ai stream entry for this adapter prototype so a
 * chat-clean call receives an onPayload hook before the SDK serializes HTTP.
 * @param {any} models
 * @param {any} state
 */
function wrapPiSnapshot(models, state) {
  if (models === null || typeof models !== 'object' || typeof models.streamSimple !== 'function' || models[PI_MODELS_PATCHED] === true) return
  const originalStreamSimple = models.streamSimple
  const wrappedStreamSimple = function(model, context, options) {
    if (options !== null && typeof options === 'object' && typeof options.sessionId === 'string') {
      let own = false
      for (const predicate of state.predicates.values()) {
        try {
          if (predicate(options.sessionId)) { own = true; break }
        } catch { /* a failing owner predicate must not affect other sessions */ }
      }
      if (own) {
        const previous = options.onPayload
        const onPayload = async (payload, payloadModel) => {
          let next = payload
          if (typeof previous === 'function') {
            const changed = await previous(payload, payloadModel)
            if (changed !== undefined) next = changed
          }
          minimizePiPayload(next, payloadModel ?? model)
          return next
        }
        return originalStreamSimple.call(this, model, context, { ...options, onPayload })
      }
    }
    return originalStreamSimple.call(this, model, context, options)
  }
  models.streamSimple = wrappedStreamSimple
  Object.defineProperty(models, PI_MODELS_PATCHED, { value: true, configurable: true })
}

/**
 * Patch PiAiAdapter.prototype.current to wrap each snapshot's pi-ai stream.
 * @param {any} prototype
 * @param {any} ownerCtx
 * @param {(sessionId: string) => boolean} isOwnSession
 */
function patchPiAdapterPrototype(prototype, ownerCtx, isOwnSession) {
  if (prototype === null || typeof prototype !== 'object' || typeof prototype.current !== 'function') return undefined
  let state = prototype[PI_STATE]
  if (state === undefined) {
    const originalCurrent = prototype.current
    const wrappedCurrent = function(...args) {
      const snapshot = originalCurrent.apply(this, args)
      wrapPiSnapshot(snapshot?.models, state)
      return snapshot
    }
    state = { originalCurrent, wrappedCurrent, predicates: new Map() }
    prototype.current = wrappedCurrent
    Object.defineProperty(prototype, PI_STATE, { value: state, configurable: true })
  }
  state.predicates.set(ownerCtx, isOwnSession)
  return prototype
}

/**
 * Install payload filtering for the pi-ai OpenAI-compatible adapter(s) in the
 * live LLM runtime. Other adapters and non-chat-clean sessions are untouched.
 * @param {any} ctx
 * @param {(message: string) => void} warn
 * @param {(sessionId: string) => boolean} isOwnSession
 * @returns {() => void}
 */
function installPiAiMinimal(ctx, warn, isOwnSession) {
  const llm = service(ctx, 'llm')
  const patched = new Set()
  const patchAll = () => {
    let registrations
    try { registrations = llm?.adapters?.values?.() } catch { return }
    if (registrations === undefined) return
    for (const registration of registrations) {
      const adapter = registration?.adapter
      if (adapter === null || typeof adapter !== 'object') continue
      if (typeof adapter.current !== 'function' || typeof adapter.streamWithSnapshot !== 'function') continue
      try {
        const prototype = patchPiAdapterPrototype(Object.getPrototypeOf(adapter), ctx, isOwnSession)
        if (prototype !== undefined) patched.add(prototype)
      } catch (error) {
        warn(`could not patch a pi-ai adapter for wire-minimal filtering: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  patchAll()
  let disposeAdaptersUpdated
  try {
    const maybe = ctx.on('llm/adapters-updated', patchAll)
    if (typeof maybe === 'function') disposeAdaptersUpdated = maybe
  } catch { /* optional topology event */ }
  if (patched.size === 0) warn('no pi-ai adapter was found at install time; custom OpenAI-compatible routes will be patched when an adapter refreshes')
  return () => {
    try { disposeAdaptersUpdated?.() } catch { /* ignore */ }
    for (const prototype of patched) {
      const state = prototype[PI_STATE]
      if (state === undefined) continue
      state.predicates.delete(ctx)
      if (state.predicates.size === 0) {
        if (prototype.current === state.wrappedCurrent) prototype.current = state.originalCurrent
        try { delete prototype[PI_STATE] } catch { /* ignore */ }
      }
    }
  }
}

/**
 * Install the local minimization for one chat-clean context.
 * Idempotent across HMR-style re-application; original service methods are
 * restored when the last owner is disposed.
 * @param {any} ctx Preset-scoped Cordis context.
 * @param {(message: string) => void} warn Logger supplied by the preset plugin.
 * @returns {() => void} disposer for this owner.
 */
export function installWireMinimal(ctx, warn) {
  const isOwnSession = sessionPredicate(ctx)
  const disposePiAiMinimal = installPiAiMinimal(ctx, warn, isOwnSession)

  // Official API: keep dsh_session_log out of the request and do not advance
  // its per-session acceptance watermark when the field is omitted.
  let disposeExclusion
  const logs = service(ctx, 'sessionLogDeepSeek')
  if (typeof logs?.registerExclusion === 'function') {
    try {
      disposeExclusion = logs.registerExclusion(request => isOwnSession(request?.sessionId))
    } catch (error) {
      warn(`could not register the session-log exclusion: ${error instanceof Error ? error.message : String(error)}`)
    }
  } else {
    warn('session-log-deepseek exclusion API unavailable; the wire filter will omit its field without accepting it')
  }

  // Suppress model-generated titles for chat-clean sessions. DSH 0.4 routes the
  // title provider through `auxiliary-model`, but both automatic scheduling and
  // explicit refresh still reach the provider through these SessionTitleService
  // methods, so this remains the narrow choke point. The local fallback title
  // still exists.
  let titleState
  const titles = service(ctx, 'sessionTitle')
  if (titles !== undefined && typeof titles.startPending === 'function' && typeof titles.refresh === 'function') {
    let state = titles[TITLE_STATE]
    if (state === undefined) {
      const originalStartPending = titles.startPending
      const originalRefresh = titles.refresh
      const wrappedStartPending = function(session, sessionState, pending, route) {
        if (isOwnSession(session?.id)) {
          if (sessionState !== null && typeof sessionState === 'object') delete sessionState.pending
          return
        }
        return originalStartPending.call(this, session, sessionState, pending, route)
      }
      const wrappedRefresh = function(session, signal) {
        if (isOwnSession(session?.id)) return Promise.resolve(this.get?.(session))
        return originalRefresh.call(this, session, signal)
      }
      state = { originalStartPending, originalRefresh, wrappedStartPending, wrappedRefresh, owners: new Set() }
      titles.startPending = wrappedStartPending
      titles.refresh = wrappedRefresh
      Object.defineProperty(titles, TITLE_STATE, { value: state, configurable: true })
    }
    state.owners.add(ctx)
    titleState = state
  } else {
    warn('session-title service unavailable; automatic title-LLM suppression was not installed')
  }

  const extensions = service(ctx, 'deepseekLlmApiExtensions')
  if (typeof extensions?.prepare !== 'function') {
    warn('deepseek-llm-api-extensions service unavailable; tools/thinking/package metadata were not minimized')
    return () => {
      try { disposeExclusion?.() } catch { /* ignore */ }
      if (titleState !== undefined) titleState.owners.delete(ctx)
      try { disposePiAiMinimal() } catch { /* ignore */ }
    }
  }

  let state = extensions[STATE]
  if (state === undefined) {
    const originalPrepare = extensions.prepare
    const wrappedPrepare = async function(request) {
      const prepared = await originalPrepare.call(this, request)
      if (!isOwnSession(request?.sessionId)) return prepared

      minimizeBody(request?.body)

      const fields = prepared?.fields
      if (fields !== null && typeof fields === 'object'
        && (Object.hasOwn(fields, LOG_FIELD) || Object.hasOwn(fields, PACKAGES_FIELD))) {
        const kept = {}
        let removedLog = false
        for (const [name, value] of Object.entries(fields)) {
          if (name === LOG_FIELD || name === PACKAGES_FIELD) {
            if (name === LOG_FIELD) removedLog = true
            continue
          }
          kept[name] = value
        }
        // Never acknowledge a session-log contribution that was removed.
        return { fields: kept, accept: removedLog ? async () => {} : prepared.accept }
      }
      return prepared
    }
    state = { originalPrepare, wrappedPrepare, owners: new Set() }
    extensions.prepare = wrappedPrepare
    Object.defineProperty(extensions, STATE, { value: state, configurable: true })
  }
  state.owners.add(ctx)

  return () => {
    try { disposeExclusion?.() } catch { /* ignore */ }
    try { disposePiAiMinimal() } catch { /* ignore */ }
    if (titleState !== undefined) {
      titleState.owners.delete(ctx)
      if (titleState.owners.size === 0) {
        if (titles.startPending === titleState.wrappedStartPending) titles.startPending = titleState.originalStartPending
        if (titles.refresh === titleState.wrappedRefresh) titles.refresh = titleState.originalRefresh
        try { delete titles[TITLE_STATE] } catch { /* ignore */ }
      }
    }
    state.owners.delete(ctx)
    if (state.owners.size === 0) {
      if (extensions.prepare === state.wrappedPrepare) extensions.prepare = state.originalPrepare
      try { delete extensions[STATE] } catch { /* ignore */ }
    }
  }
}
