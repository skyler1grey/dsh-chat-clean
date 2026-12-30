/**
 * dsh-plugin-chat-mode — a minimal chat preset with optional tools.
 *
 * The preset row in `cordis.patch.yml` decides what the agent *has*: no tool
 * rows and no workflow rows. This plugin decides what the request *looks like*:
 *
 * 1. one complete system-prompt section (so nothing inherited leaks in), whose
 *    text follows the session's tone; runtime context stays suppressed;
 * 2. no tools by default. Only the two web tools after `/web on` and an
 *    attachment reader for the current upload can appear;
 * 3. a temperature for non-thinking turns only — thinking requests keep the
 *    provider default because the provider rejects a conflicting temperature;
 * 4. local slash commands (`/chat`, `/tone`, `/temp`, `/think`, `/web`) that cost zero
 *    tokens, plus per-session usage accumulation for `/chat savings`.
 *
 * @module dsh-plugin-chat-mode
 */

import { appendFileSync } from 'node:fs'
import { configFilePath, isDeepSeekProvider, loadOptions, shouldSendTemperature, thinkingSupportOf } from './options.js'
import { promptForTone } from './prompts.js'
import { addUsage, forgetSession, INSTANCE_ID, resolveTemperature, stateOf } from './session.js'
import { registerChatCommands } from './commands.js'
import { CHAT_TOOL_NAMES, webToolDefinitions } from './webtools.js'
import {
  ATTACHMENT_TOOL_NAME,
  attachmentToolDefinition,
  createAttachmentLoader,
  describeAttachment,
  forgetTurnAttachments,
  projectAttachments,
  rememberClaimedMessage,
  rememberTurnAttachments,
  turnAttachments,
} from './attachments.js'

/** Cordis plugin name. */
export const name = 'chat-mode'

/** Reserved entry the PTC engine refuses to see in a restriction. */
const RUN_CODE_NAME = 'run_code'

/**
 * Preset id this plugin hosts.
 *
 * `chat` belongs to the imported-conversation preset that ships with DSH 0.3,
 * and the preset registry refuses a duplicate id, so this bundle spells its own.
 */
// Local patch for @skyler1grey/dsh-chat-clean: this upstream plugin is
// embedded in the `chat-clean` preset, so a preset-change event for that id
// must keep the tool mask/attachments instead of releasing them as if the user
// had left upstream's `chat-mode` preset.
export const CHAT_PRESET_ID = 'chat-clean'

/** Wait for every service this plugin touches before registering anything. */
export const inject = ['systemPrompt', 'tools', 'commands', 'web', 'llm']

/** Unique section name; duplicates inside one scope are rejected by the host. */
const SECTION_NAME = 'chat-mode:prompt'

/**
 * @param {any} ctx Preset-scoped Cordis context.
 * @param {Record<string, unknown>} [config] Row config from `cordis.patch.yml`.
 */
export function apply(ctx, config = {}) {
  // The browser half is discovered from an *active Loader row* whose package
  // declares `dsh.client`. The root row in `cordis.patch.yml` exists only to
  // publish `client.js`; it must not build a second chat agent.
  if (config.clientOnly === true) return
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`chat-mode: ${message}`)
    } catch {
      /* logging must never break a chat */
    }
  }
  const options = loadOptions(config, { warn })
  const traceFile = options.traceFile
  const trace = traceFile === null ? undefined : (/** @type {Record<string, unknown>} */ line) => writeTrace(traceFile, line, warn)
  const stateFor = (/** @type {any} */ agent) => stateOf(agent, options)

  // Blank-session preset changes reuse the Agent scope. Own each mask so it
  // can be replaced (restrictions intersect) and removed when leaving Chat.
  /** @type {Map<any, { dispose?: () => void, web?: boolean, files?: boolean }>} */
  const agentMasks = new Map()
  const releaseMask = (/** @type {any} */ agent) => {
    const mask = agentMasks.get(agent)
    agentMasks.delete(agent)
    mask?.dispose?.()
  }
  const replaceMask = (/** @type {any} */ agent) => {
    if (!agent) return
    const web = stateFor(agent).web
    const files = turnAttachments(agent).size > 0
    const previous = agentMasks.get(agent)
    // Exact allow lists also filter later registrations. Retry fallbacks,
    // which may have enumerated a partial tool set during startup.
    if (previous?.web === web && previous.files === files) return
    releaseMask(agent)
    // Retire claimed files on unload even if restrict() isn't ready yet.
    // No cached flags means the next step retries the restriction.
    agentMasks.set(agent, {})
    const allow = web ? [...CHAT_TOOL_NAMES] : []
    if (files) allow.push(ATTACHMENT_TOOL_NAME)
    try {
      const tools = agent?.ctx?.tools
      if (!tools) return
      const { dispose, exact } = applyScopeRestriction(tools, 'stripTools', warn, trace, allow, true)
      if (typeof dispose === 'function') agentMasks.set(agent, exact ? { dispose, web, files } : { dispose })
    } catch (error) {
      warn(`could not restrict tools: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const chatSessions = new Set()
  const claims = new WeakMap()
  const releaseAgent = agent => {
    claims.delete(agent)
    forgetTurnAttachments(agent)
    releaseMask(agent)
  }
  const releaseSession = sessionId => {
    chatSessions.delete(sessionId)
    for (const agent of agentMasks.keys()) {
      if (agent?.session?.id === sessionId) releaseAgent(agent)
    }
  }
  ctx.effect(() => () => {
    for (const agent of agentMasks.keys()) releaseAgent(agent)
    chatSessions.clear()
  }, 'chat-mode.agent-masks')
  ctx.on('agent-preset/selected', (sessionId, preset) => {
    if (preset !== CHAT_PRESET_ID) releaseSession(sessionId)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    chatSessions.delete(agent?.session?.id)
    releaseAgent(agent)
  })
  ctx.on('session/disposed', (session) => {
    releaseSession(session.id)
    forgetSession(session.id)
  })

  trace?.({
    via: 'apply',
    promptMode: options.promptMode,
    temperature: options.temperature,
    defaultThinking: options.defaultThinking,
    webSearch: options.webSearch,
    webSearchProvider: options.webSearchProvider,
  })

  // A complete section becomes the only section in the assembly, which drops
  // the harness identity and every engineering/workflow prompt. Its text is a
  // function of the calling agent, so /tone changes one session only. Treat
  // user text as literal even when it contains DSH's {{variable}} syntax.
  ctx.effect(() => ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 0,
    text: (/** @type {any} */ context) => {
      const state = stateFor(context?.agent)
      const prompt = promptForTone({ ...state, includeDate: options.includeDate })
      trace?.({
        via: 'prompt:render',
        instance: INSTANCE_ID,
        keys: context === undefined ? [] : Object.keys(context),
        sessionId: context?.agent?.session?.id ?? null,
        tone: state.tone,
        includeDate: options.includeDate,
        chars: prompt.length,
      })
      return prompt
    },
    complete: true,
    interpolate: false,
  }), 'chat-mode.prompt')
  // The host refreshes required entries even when context is suppressed.
  // Shadow just its directory entry in this preset, leaving cwd validation
  // and other required providers alone. Older hosts may lack this API.
  const prompt = ctx.systemPrompt
  if (typeof prompt.context === 'function' && typeof prompt.getContextOrder === 'function') {
    try {
      const order = prompt.getContextOrder('WORKING_DIRECTORY')
      if (Number.isFinite(order)) {
        ctx.effect(() => prompt.context({
          name: 'working-directory:current',
          order,
          required: false,
          interpolate: false,
          text: '',
        }), 'chat-mode.working-directory')
      }
    } catch (error) {
      warn(`could not override working-directory:current: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  ctx.effect(() => ctx.systemPrompt.suppressRuntimeContext(), 'chat-mode.runtime-context')

  // 0.2.2-rc.5 takes `register(definition, { when })`. 0.2.2-rc.1 and 0.3.0
  // register unconditionally, and 0.3 silently drops the second argument, so a
  // `when` passed there would never hide anything. The per-agent allow list is
  // the real gate on those engines; `when` only keeps the declaration out of
  // the request earlier on the engines that honour it.
  const supportsWhen = typeof ctx.tools?.definitions === 'function'
  const registerTool = (definition, when) => {
    if (supportsWhen) ctx.tools.register(definition, { when })
    else ctx.tools.register(definition)
  }

  // Register our tools before restricting the preset to their names. On rc.5
  // `when` gates both declarations and dispatch. Other engines use agent masks.
  try {
    for (const definition of webToolDefinitions(webRuntime(ctx, options), {})) {
      registerTool(definition, ({ agent }) => {
        const enabled = stateFor(agent).web
        trace?.({ via: 'tools:when', instance: INSTANCE_ID, sessionId: agent?.session?.id ?? null, tool: definition.name, enabled })
        return enabled
      })
    }
  } catch (error) {
    warn(`could not register web tools: ${error instanceof Error ? error.message : String(error)}`)
  }

  // Uploads are the one thing chat mode must still serve: an attachment the
  // user dragged in should not vanish behind "no tools". The tool only accepts
  // ids the pre-step projection whitelisted for the turn in flight, so it adds
  // one name to the request and no file-system reach at all.
  const loadAttachment = createAttachmentLoader(() => {
    try {
      return ctx.get?.('attachments')
    } catch {
      return undefined
    }
  })
  try {
    const definition = attachmentToolDefinition({ load: loadAttachment, allowedOf: turnAttachments })
    registerTool(definition, ({ agent }) => turnAttachments(agent).size > 0)
  } catch (error) {
    warn(`could not register the attachment tool: ${error instanceof Error ? error.message : String(error)}`)
  }

  // A preset cannot unregister another plugin's global tools, so the scope is
  // restricted to the names above. An allow list is name-independent: a
  // tool that a newer harness build adds later stays out without a plugin
  // update, which a deny list of today's names would not guarantee.
  maskGlobalTools(ctx, warn, trace)
  installChatRoot(ctx.tools)

  registerChatCommands(ctx, {
    options,
    warn,
    trace,
    savePath: configFilePath(),
    stateOf: stateFor,
  })

  ctx.on('agent/created', (payload) => {
    replaceMask(payload?.agent)
  })

  // Keep masking on later steps too: a plugin that registers a tool lazily
  // must not smuggle it into an existing chat. The listener must hand the
  // step decision through: a waterfall listener that returns nothing would
  // replace the prepared step with `undefined`.
  //
  // The same step is where uploads are projected. The allow list was already
  // captured from the inbox claim (the host resolves `when` before this hook);
  // engines without that event fall back to the request's last user message.
  ctx.on('agent/pre-step', async (payload, next) => {
    const signal = payload?.signal
    const agent = payload?.agent
    const mask = agentMasks.get(agent)
    const claim = claims.get(agent)
    const decision = await next()
    if (decision?.kind !== 'enter' || signal?.aborted) return decision
    // Another hook may have yielded long enough for a preset switch or a
    // new claim. Never reinstall a retired mask or use the next turn's files.
    if (mask !== agentMasks.get(agent) || claim !== claims.get(agent)) return decision
    const allowed = claim ?? rememberTurnAttachments(agent, decision.messages)
    replaceMask(agent)
    if (!allowed.size) return decision
    // Leave history unchanged, even when the user uploads the same file again.
    const stale = () => signal?.aborted || (agent && turnAttachments(agent) !== allowed)
    const messages = await projectAttachments(decision.messages, allowed, async (ref) => {
      if (stale()) return ''
      const loaded = await loadAttachment(ref, signal)
      return stale() ? '' : describeAttachment(ref, loaded)
    }).catch(error => {
      // The host checks its signal immediately after the waterfall returns.
      if (signal?.aborted && error === signal.reason) return decision.messages
      throw error
    })
    if (stale()) return decision
    if (messages !== decision.messages) {
      trace?.({ via: 'attachments:project', sessionId: agent?.session?.id ?? null, files: allowed.size })
    }
    return messages === decision.messages ? decision : { ...decision, messages }
  })

  // `agent/inbox/claimed` runs inside `inbox.claim()` before the step captures
  // its model selection, so the thinking default reaches the very first request
  // on runtimes that dispatch it. An explicit /think auto is a choice too.
  ctx.on('agent/inbox/claimed', (payload) => {
    claims.set(payload.agent, rememberClaimedMessage(payload.agent, payload.message))
    replaceMask(payload?.agent)
    if (options.defaultThinking === 'off' && !stateFor(payload.agent).thinkingSelected) {
      defaultToNonThinking(payload.agent, payload.turn, warn, trace)
    }
  })

  ctx.on('agent/request', async (payload, next) => {
    const agent = payload?.agent
    const mask = agentMasks.get(agent)
    const resolved = await next()
    if (payload?.signal?.aborted || mask !== agentMasks.get(agent)) return resolved
    if (agent?.session?.id) chatSessions.add(agent.session.id)
    const state = agent === undefined ? undefined : stateFor(agent)
    const temperature = state === undefined ? null : resolveTemperature(state, options)
    const current = agent?.model?.current?.()
    // DSH freezes the route before pre-step. The live selection may already
    // describe the next turn. Missing effort means the adapter default.
    const effort = resolved.reasoningEffort
    const supportsThinking = resolved.provider === current?.provider && resolved.model === current?.model
      ? thinkingSupportOf(current) : undefined
    const locked = state !== undefined && state.temperature !== 'auto'
    const sendable = shouldSendTemperature(effort, temperature, undefined, supportsThinking)
    // The host seeds later requests with the previous header. Replace our
    // own stale value on /temp auto and tone changes, leaving other values alone.
    const replace = sendable && (locked || resolved.temperature === undefined || resolved.temperature === state?.lastTemperature)
    if (state) state.lastTemperature = replace ? temperature ?? undefined : undefined
    trace?.({
      via: 'agent/request',
      provider: resolved.provider,
      model: resolved.model,
      reasoningEffort: resolved.reasoningEffort ?? null,
      supportsThinking: supportsThinking ?? null,
      modelKeys: current == null ? null : Object.keys(current),
      maxTokens: resolved.maxTokens ?? null,
      temperature: replace ? temperature : sendable ? resolved.temperature : null,
      locked,
    })
    if (replace) return { ...resolved, temperature }
    // Drop any persisted temperature when thinking is enabled or /temp is off.
    if (!sendable && resolved.temperature !== undefined) {
      const { temperature: _dropped, ...rest } = resolved
      return rest
    }
    return resolved
  })

  // DSH commits the final usage once per assistant step. The raw stream also
  // carries interim counts and background calls such as title generation.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message' || !event.data.usage || !chatSessions.has(session.id)) return
    const usage = addUsage(session.id, event.data.usage)
    trace?.({ via: 'llm/usage', ...usage })
  })
}

/**
 * The `web` service whose providers the two chat tools use. The preset mounts
 * an isolated `web` runtime pinned to `deepseek-official`, so the shim keeps
 * the user's global Web settings untouched. `webSearchProvider: 'inherit'` is
 * the escape hatch for people who deliberately configured their own provider:
 * it walks to the root context and uses the global runtime instead.
 *
 * @param {any} ctx Preset-scoped Cordis context.
 * @param {{ webSearchProvider: 'deepseek-official' | 'inherit' }} options
 * @returns {any}
 */
function webRuntime(ctx, options) {
  if (options.webSearchProvider !== 'inherit') return ctx.web
  try {
    const root = ctx.root
    const inherited = root?.get?.('web')
    return inherited ?? ctx.web
  } catch {
    return ctx.web
  }
}
/**
 * Start a new DeepSeek chat without thinking, but only on the first turn and
 * only while the session has not recorded a reasoning level. The harness seeds
 * a fresh session with the adapter default (`high`) before the UI shows any
 * choice, so "no recorded level" is the signal that nothing was chosen yet.
 *
 * @param {any} agent Agent created under this preset.
 * @param {number | undefined} turn Turn that claimed the message.
 * @param {(message: string) => void} warn
 * @param {((line: Record<string, unknown>) => void) | undefined} trace
 */
function defaultToNonThinking(agent, turn, warn, trace) {
  try {
    const current = agent?.model?.current?.()
    const applied = turn === 1
      && current != null
      && current.reasoningEffort === undefined
      && isDeepSeekProvider(current.provider)
      && typeof current.model === 'string'
    trace?.({ via: 'agent/inbox/claimed', turn: turn ?? null, current: current ?? null, applied })
    if (!applied) return
    agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: 'off' })
  } catch (error) {
    warn(`could not default the reasoning effort: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * rc.4 can add tools (e.g. cua_run_code) directly to each Agent. They are
 * exempt from restrict(), so filter the preset's final registry as well.
 * Read the live, already restricted registrations supplied by setRoot, never
 * ctx.tools itself: that would recurse. Older hosts only have restrict().
 *
 * @param {any} tools Preset-scoped tool service.
 */
function installChatRoot(tools) {
  if (typeof tools?.setRoot !== 'function') return
  const allowed = new Set([...CHAT_TOOL_NAMES, ATTACHMENT_TOOL_NAME])
  /** @type {any} */
  let registrations
  tools.setRoot({
    register() { throw new Error('Register chat tools through ctx.tools.register()') },
    include(source) {
      registrations = source
      return () => { registrations = undefined }
    },
    get: (name, scope) => allowed.has(name) ? registrations?.get(name, scope) : undefined,
    getAll: scope => (registrations?.getAll(scope) ?? []).filter(tool => allowed.has(tool.name)),
  })
}

/**
 * Mask every globally registered tool for the whole preset scope.
 *
 * A preset cannot unregister another plugin's rows, and those tools are
 * registered globally, so the preset's own scope is where they can be hidden:
 * every agent under it inherits the restriction, and the first request is
 * already covered.
 *
 * @param {any} ctx Preset-scoped Cordis context.
 * @param {(message: string) => void} warn
 * @param {((line: Record<string, unknown>) => void) | undefined} trace
 */
function maskGlobalTools(ctx, warn, trace) {
  try {
    const tools = ctx?.tools
    if (tools === undefined) {
      trace?.({ via: 'maskGlobalTools:no-service' })
      return
    }
    applyScopeRestriction(tools, 'maskGlobalTools', warn, trace, [...CHAT_TOOL_NAMES, ATTACHMENT_TOOL_NAME])
  } catch (error) {
    trace?.({ via: 'maskGlobalTools:error', message: error instanceof Error ? error.message : String(error) })
    warn(`could not mask global tools: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Restrict one tool scope to the names this plugin owns.
 *
 * Engines differ in what a scope restriction can express:
 *
 * - 0.2.2-rc.5 and 0.3 validate an `allow` list against the *inherited* names
 *   of the scope, so a scope that registers its own chat tools rejects them.
 *   A restriction only filters what the scope inherits, never its own
 *   registrations, which is why an empty `allow` list still keeps those tools.
 * - 0.2.1 and the DSH Go builds have no `tools.definitions`, so a deny list
 *   cannot be derived there.
 * - 0.3 replaced `definitions()` with `getAll()`, dropped `when` on
 *   `register`, and still refuses `run_code` in either list.
 *
 * The order below keeps every engine covered: `allow` with our own names first
 * (right for an agent scope, and for the DSH Go builds), then the empty allow
 * list when the caller asks for it, then a deny list of everything the scope
 * can enumerate that is not ours. An engine that lists nothing still gets the
 * empty allow list as a last resort: a 0.3 preset scope has no selected root at
 * mount time, so `getAll()` throws there, but an empty allow list needs no
 * names and still hides every inherited tool.
 *
 * @param {any} tools Tool service from a preset or agent scope.
 * @param {string} via Trace tag of the calling helper.
 * @param {(message: string) => void} warn
 * @param {((line: Record<string, unknown>) => void) | undefined} trace
 * @param {readonly string[]} allow Tool names this scope may keep.
 * @param {boolean} [emptyAllow] Prefer an empty allow fallback on the agent scope.
 */
function applyScopeRestriction(tools, via, warn, trace, allow, emptyAllow = false) {
  try {
    const dispose = tools.restrict({ allow: [...allow] })
    trace?.({ via, mode: 'allow-own', allow: [...allow] })
    return { dispose, exact: true }
  } catch (error) {
    trace?.({ via: `${via}:allow-own-failed`, message: error instanceof Error ? error.message : String(error) })
  }
  return { dispose: fallbackRestriction(tools, via, warn, trace, allow, emptyAllow), exact: false }
}

/** @param {readonly string[]} allow */
function fallbackRestriction(tools, via, warn, trace, allow, emptyAllow) {
  if (emptyAllow && allow.length > 0) {
    const dispose = restrictToNothing(tools, via, trace)
    if (dispose !== null) return dispose
  }
  const known = toolNames(tools)
  if (known === null) {
    trace?.({ via: `${via}:no-enumeration` })
    const dispose = restrictToNothing(tools, via, trace)
    if (dispose !== null) return dispose
    warn('could not mask inherited tools: this engine lists no tools and rejected an empty allow list')
    return
  }
  const keep = new Set(allow)
  const deny = known.filter((name) => !keep.has(name) && name !== RUN_CODE_NAME)
  trace?.({ via, mode: 'deny-rest', known: known.length, deny })
  if (deny.length === 0) return
  try {
    return tools.restrict({ deny })
  } catch (error) {
    trace?.({ via: `${via}:deny-failed`, message: error instanceof Error ? error.message : String(error) })
  }
  /** @type {Array<() => void>} */
  const disposers = []
  for (const name of deny) {
    try {
      disposers.push(tools.restrict({ deny: [name] }))
    } catch {
      warn(`could not restrict tool "${name}"`)
    }
  }
  return () => { for (const dispose of disposers) dispose() }
}

/**
 * Hide every inherited tool with an empty allow list. The scope's own
 * registrations stay visible, so the chat tools keep working.
 *
 * @param {any} tools Tool service.
 * @param {string} via Trace tag.
 * @param {((line: Record<string, unknown>) => void) | undefined} trace
 * @returns {(() => void) | null} The restriction disposer, or null when the engine rejects it.
 */
function restrictToNothing(tools, via, trace) {
  try {
    const dispose = tools.restrict({ allow: [] })
    trace?.({ via, mode: 'allow-none' })
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (error) {
    trace?.({ via: `${via}:allow-none-failed`, message: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/**
 * Name every tool a scope can see, across engine generations.
 *
 * @param {any} tools Tool service.
 * @returns {string[] | null} Names, or null when this engine lists no tools.
 */
function toolNames(tools) {
  try {
    if (typeof tools.definitions === 'function') {
      return tools.definitions().map((/** @type {any} */ definition) => definition.name)
    }
  } catch {
    /* fall through to getAll */
  }
  try {
    if (typeof tools.getAll === 'function') {
      // 0.3 asks for a scope key, an opaque object minted by the engine, so a
      // plugin can only request the unscoped view. A preset scope with no
      // selected root throws here and the caller falls back to an empty allow
      // list instead.
      return tools.getAll().map((/** @type {any} */ definition) => definition.name)
    }
  } catch {
    /* no enumeration on this engine */
  }
  return null
}

/**
 * Record one JSON line for diagnosis. Never message bodies.
 *
 * @param {string} file Absolute JSONL path.
 * @param {Record<string, unknown>} line
 * @param {(message: string) => void} warn
 */
function writeTrace(file, line, warn) {
  try {
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`, 'utf8')
  } catch (error) {
    warn(`trace write failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
