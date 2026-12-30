/**
 * Per-session chat state: tone, temperature override, web toggle and the usage
 * counter behind `/chat savings`.
 *
 * Commands and hooks can receive different wrappers for the same session.
 * Share by session id until the session leaves the store, with a WeakMap
 * fallback for agents that have no session yet.
 *
 * @module dsh-plugin-chat-mode/session
 */

/**
 * @typedef {'auto' | 'off' | number} TemperatureChoice
 */

/**
 * @typedef {'auto' | 'off' | 'low' | 'high' | 'max'} ThinkChoice
 */

/**
 * @typedef {object} ChatSessionState
 * @property {string} tone Current tone id.
 * @property {string} customPrompt Text used by the `custom` tone.
 * @property {TemperatureChoice} temperature `auto` follows the preset config.
 * @property {ThinkChoice} thinking `auto` leaves the recorded reasoning level alone.
 * @property {boolean} [thinkingSelected] An explicit /think overrides the first-turn default, even for auto.
 * @property {number} [lastTemperature] Last temperature supplied by Chat in the request header.
 * @property {boolean} web Whether the two web tools are exposed.
 */

/**
 * @typedef {object} SessionUsage
 * @property {number} input
 * @property {number} output
 * @property {number} calls
 */

/** @type {WeakMap<object, ChatSessionState>} */
const STATES = new WeakMap()

/** @type {Map<string, ChatSessionState>} */
const SESSION_STATES = new Map()

/**
 * Resolve the state key for one agent.
 *
 * Command invocations and system-prompt callbacks can hand over different agent
 * wrapper objects for the same session, so the session id is the stable key; a
 * bare object is only a last resort for callers that have no session yet.
 *
 * @param {any} agent
 * @returns {string | object}
 */
function stateKeyOf(agent) {
  const id = agent?.session?.id
  if (typeof id === 'string' && id.length > 0) return id
  return agent !== null && typeof agent === 'object' ? agent : {}
}

/** Instance marker: if the package is loaded twice, two ids appear in traces. */
export const INSTANCE_ID = Math.random().toString(36).slice(2, 8)

/** @type {Map<string, SessionUsage>} */
const USAGE = new Map()

/** @param {string} sessionId Session leaving the host's live store. */
export function forgetSession(sessionId) {
  SESSION_STATES.delete(sessionId)
  USAGE.delete(sessionId)
}

/**
 * Read (or lazily create) the state of one agent.
 *
 * @param {any} agent
 * @param {{ promptMode: string, customPrompt: string, webSearch: boolean }} defaults
 * @returns {ChatSessionState}
 */
export function stateOf(agent, defaults) {
  const key = stateKeyOf(agent)
  const isSessionKey = typeof key === 'string'
  let state = isSessionKey ? SESSION_STATES.get(key) : STATES.get(key)
  if (state === undefined) {
    state = {
      tone: defaults.promptMode,
      customPrompt: defaults.customPrompt,
      temperature: 'auto',
      thinking: 'auto',
      web: defaults.webSearch,
    }
    if (isSessionKey) SESSION_STATES.set(key, state)
    else STATES.set(key, state)
  }
  return state
}

/**
 * Resolve the temperature this request should carry.
 *
 * `auto` follows the preset configuration, except that the `creative` tone
 * raises it to the configured creative temperature unless the user pinned one
 * with `/temp`. `off` suppresses the value entirely.
 *
 * @param {ChatSessionState} state
 * @param {{ temperature: number | null, creativeTemperature: number }} options
 * @returns {number | null}
 */
export function resolveTemperature(state, options) {
  if (state.temperature === 'off') return null
  if (typeof state.temperature === 'number') return state.temperature
  if (state.tone === 'creative') return options.creativeTemperature
  return options.temperature
}

/**
 * Add the final usage of one assistant message. DSH reports disjoint input
 * counters. totalTokens and reasoningTokens overlap these counters or output.
 *
 * @param {string | undefined} sessionId
 * @param {{ inputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, outputTokens?: number }} usage
 */
export function addUsage(sessionId, usage) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  const input = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  const output = usage.outputTokens ?? 0
  const current = USAGE.get(sessionId) ?? { input: 0, output: 0, calls: 0 }
  current.input += input
  current.output += output
  current.calls += 1
  USAGE.set(sessionId, current)
  return { input, output }
}

/**
 * @param {string | undefined} sessionId
 * @returns {SessionUsage}
 */
export function usageOf(sessionId) {
  if (typeof sessionId !== 'string') return { input: 0, output: 0, calls: 0 }
  return USAGE.get(sessionId) ?? { input: 0, output: 0, calls: 0 }
}

/**
 * Compare this session's input tokens with the Standard baseline.
 *
 * The baseline is the measured input tokens of one Standard-mode message on a
 * plugin-heavy install, so the derived figure is an estimate, not a bill.
 *
 * @param {SessionUsage} usage
 * @param {number} baseline
 * @returns {{ calls: number, input: number, output: number, standardInput: number, saved: number, ratio: number }}
 */
export function savingsOf(usage, baseline) {
  const standardInput = baseline * Math.max(usage.calls, 0)
  const saved = standardInput - usage.input
  return {
    calls: usage.calls,
    input: usage.input,
    output: usage.output,
    standardInput,
    saved,
    ratio: usage.input === 0 ? 0 : standardInput / usage.input,
  }
}
