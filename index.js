/**
 * Make Chat（无提醒）actually empty.
 *
 * Two prompt contributions are removed here, for two different reasons:
 *
 * 1. `working-directory:current` — `@deepseek-ai/dsh-working-directory`
 *    registers it with `required: true`, so it survives `complete: true`,
 *    `includeRuntimeContext: false` and `suppressRuntimeContext()`. It arrives
 *    as a user-role `<system-reminder>` snapshot before the first message. A
 *    preset-scoped same-named entry shadows it, and the loop drops contexts
 *    whose rendered text is empty, so the frame disappears with it.
 *
 * 2. `chat-mode:prompt` — `dsh-plugin-chat-mode` seeds its per-session tone from
 *    whichever preset first touched the session (`stateOf` is keyed by session
 *    id, and `stripTools` seeds it on agent creation). The desktop UI creates a
 *    session under the default preset and then switches, so a session that
 *    started as Chat keeps `web-tone` even after switching here, and the
 *    configured `promptMode: empty` never renders. Registering an empty
 *    `complete` section in the *agent* scope shadows the preset-scoped one
 *    (agent contributions shadow same-named outer ones), which yields an empty
 *    prompt regardless of how the session was created.
 *
 * A third leak is global: computer-use injects `cua_run_code` (and PTC then
 * emits a fresh-environment reminder) into every non-raw preset. The local
 * `cua-visibility.js` filter hides that tool from chat-clean only.
 *
 * @module @skyler1grey/dsh-chat-clean
 */

import { installCuaVisibilityFilter } from './cua-visibility.js'
import { installWireMinimal } from './wire-minimal.js'

export const name = 'chat-clean-context'

/** Prompt/tool registries plus the root services used by the wire-minimal filter. */
export const inject = ['systemPrompt', 'tools', 'agents', 'agentPresets', 'deepseekLlmApiExtensions', 'sessionLogDeepSeek', 'sessionTitle', 'llm']

/** Context owned by dsh-working-directory. */
export const CWD_CONTEXT = 'working-directory:current'

/** Complete section owned by dsh-plugin-chat-mode. */
export const PROMPT_SECTION = 'chat-mode:prompt'

/**
 * @param {any} ctx Preset-scoped Cordis context.
 */
export function apply(ctx) {
  ctx.systemPrompt.context({
    name: CWD_CONTEXT,
    // Same placement as the global row; the name is what shadows it.
    order: ctx.systemPrompt.getContextOrder?.('WORKING_DIRECTORY') ?? 0,
    required: true,
    interpolate: false,
    text: () => '',
  })

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`chat-clean: ${message}`)
    } catch {
      /* logging must never break a chat */
    }
  }

  const disposeVisibilityFilter = installCuaVisibilityFilter(ctx, warn)
  ctx.effect(() => disposeVisibilityFilter, 'chat-clean.cua-visibility-filter')

  // Wire-minimal filter: only visible chat text plus the minimum protocol
  // envelope leaves the machine; no tools/thinking/system/title LLM/metadata.
  const disposeWireMinimal = installWireMinimal(ctx, warn)
  ctx.effect(() => disposeWireMinimal, 'chat-clean.wire-minimal')

  /** @type {WeakMap<object, () => void>} */
  const shadows = new WeakMap()

  /** session id -> agent, so a preset switch can undo the shadow. */
  const sessionAgents = new Map()

  /**
   * Shadow the chat prompt for one agent. Called on creation and on the first
   * message of an agent whose scope was reused by a preset switch.
   * @param {any} agent
   */
  const shadowPrompt = (agent) => {
    if (agent === null || typeof agent !== 'object' || shadows.has(agent)) return
    try {
      const dispose = agent.ctx.systemPrompt.section({
        name: PROMPT_SECTION,
        order: 0,
        complete: true,
        text: () => '',
      })
      shadows.set(agent, dispose)
      const sessionId = agent.session?.id
      if (typeof sessionId === 'string') sessionAgents.set(sessionId, agent)
    } catch (error) {
      warn(`could not shadow the chat prompt: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** @param {any} agent */
  const release = (agent) => {
    const dispose = shadows.get(agent)
    if (dispose === undefined) return
    shadows.delete(agent)
    const sessionId = agent.session?.id
    if (typeof sessionId === 'string' && sessionAgents.get(sessionId) === agent) sessionAgents.delete(sessionId)
    try {
      dispose()
    } catch {
      /* disposal must not throw into the loop */
    }
  }

  ctx.on('agent/created', ({ agent }) => shadowPrompt(agent))
  // A preset switch on a blank session reuses the agent scope, so `created`
  // never fires for that agent; the first claimed message is the last hook that
  // still runs before assembly.
  ctx.on('agent/inbox/claimed', ({ agent }) => shadowPrompt(agent))
  ctx.on('agent/disposed', ({ agent }) => release(agent))
  // Leaving this preset must hand the prompt back: the shadow lives on the
  // reused agent scope and would otherwise mute Chat（轻量对话）as well.
  ctx.on('agent-preset/selected', (sessionId, preset) => {
    if (preset === 'chat-clean') return
    const agent = sessionAgents.get(sessionId)
    if (agent !== undefined) release(agent)
  })
}
