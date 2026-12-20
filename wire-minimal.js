/**
 * Wire-minimal filter for Chat（无提醒）.
 *
 * The requirement for chat-clean is "only the chat content". After the normal
 * clean preset helpers have removed reminders/tools/system, this module trims
 * the exact JSON prepared by the DeepSeek adapter down to the minimum protocol
 * envelope plus visible conversation text, for chat-clean sessions only:
 *
 *   - body is reduced to only `model`, `stream`, `messages` (the DeepSeek
 *     Messages endpoint accepts omission of `max_tokens`; verified with HTTP
 *     200); in particular `tools`, `thinking`, `output_config`, `temperature`,
 *     `stop`, `max_tokens` and `system` are removed;
 *   - hidden reasoning blocks in assistant history are removed from `messages`,
 *     so only visible user/assistant chat text is sent back on later turns;
 *   - automatic model-generated session titles are suppressed for chat-clean
 *     sessions, so there is no extra title-LLM request (the local fallback title
 *     still works and does not use the network);
 *   - `dsh_session_log` is declined via its official per-session exclusion and
 *     its accept callback is suppressed if it was prepared anyway;
 *   - `dsh_plugin_packages` is filtered from the prepared extension fields.
 *
 * Other presets are left untouched. This is a compatibility shim against DSH
 * 0.3.0-rc.3 internals; re-check the private service shapes after DSH upgrades.
 *
 * @module @skyler1grey/dsh-chat-clean/wire-minimal
 */

const STATE = Symbol.for('@skyler1grey/dsh-chat-clean/wire-minimal-state')
const TITLE_STATE = Symbol.for('@skyler1grey/dsh-chat-clean/wire-minimal-title-state')
const KEEP_BODY_KEYS = new Set(['model', 'stream', 'messages'])
const HIDDEN_REASONING_TYPES = new Set(['thinking', 'redacted_thinking'])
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

  // Suppress model-generated titles for chat-clean sessions. The local fallback
  // title still exists. Both automatic scheduling and explicit refresh reach the
  // title provider through these two SessionTitleService methods.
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
