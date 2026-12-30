/**
 * Local slash commands for the chat preset. They never reach the model: the
 * command service runs the handler in-process and answers with text, so using
 * them costs zero tokens and adds no tool schema.
 *
 * Commands: `/chat [help|savings|save]`, `/tone <web|empty|concise|creative|custom [text]>`,
 * `/temp <0-1.5|auto|off>`, `/think <on|off|low|high|max|auto>`, `/web <on|off>`.
 *
 * @module dsh-plugin-chat-mode/commands
 */

import { clampTemperature, isDeepSeekProvider, PROMPT_MODES, saveConfigFile, TEMPERATURE_MAX, TEMPERATURE_MIN } from './options.js'
import { promptForTone, TONES } from './prompts.js'
import { INSTANCE_ID, resolveTemperature, savingsOf, usageOf } from './session.js'

/**
 * Thinking levels the DeepSeek Messages adapter accepts. `on` is the user-facing
 * alias for `high`, which is what the official web client uses for its deep
 * thinking toggle and what the adapter defaults to when no level is recorded.
 * @type {readonly string[]}
 */
export const THINK_LEVELS = ['off', 'low', 'high', 'max']

/** Text returned by `/chat help`. */
export const HELP_TEXT = [
  'Chat 是本地会话模式：/chat 下的命令都在本地执行，不消耗 token，也不发送工具定义。',
  '/chat            查看当前会话状态',
  '/chat help       显示本说明',
  '/chat savings    用本次会话的 usage 对照 Standard 基线估算省下的输入 token',
  '/chat save       把当前会话的语气、温度、联网开关写入 ~/.dsh/chat-mode.json',
  '/tone web|empty|concise|creative  切换语气档位（custom 需跟一段文案：/tone custom 你的提示词）',
  '/temp 0.9        设置温度（0–1.5）',
  '/temp auto       恢复预设默认温度（creative 档自动用 1.28）',
  '/temp off        不发送 temperature',
  '/think on|off    深度思考开关；on = high（与 DeepSeek 网页端同一档）',
  '/think low|high|max  细调思考强度；max 最慢最贵，low 最快',
  '/think auto      清掉本会话的思考 pin，回到适配器默认',
  '/web on|off      开关联网搜索与网页抓取（开启后只多 web_search / web_fetch 两个工具）',
].join('\n')

/**
 * @typedef {object} CommandDeps
 * @property {import('./options.js').ChatOptions} options
 * @property {(message: string) => void} warn
 * @property {(line: Record<string, unknown>) => void} [trace]
 * @property {string} savePath
 * @property {(agent: any) => import('./session.js').ChatSessionState} stateOf
 * @property {Record<string, string | undefined>} [env]
 */

/**
 * Describe the current session in one compact block.
 *
 * @param {import('./session.js').ChatSessionState} state
 * @param {import('./options.js').ChatOptions} options
 * @param {string} thinking
 * @returns {string}
 */
export function statusText(state, options, thinking) {
  const temperature = resolveTemperature(state, options)
  const temperatureText = temperature === null ? 'off' : String(temperature)
  const prompt = promptText(state, options)
  return [
    `会话状态：tone=${state.tone}  temp=${temperatureText}  web=${state.web ? 'on' : 'off'}  thinking=${thinking}`,
    `系统提示：${prompt.length} 字符（${describePromptLength(prompt)}）`,
  ].join('\n')
}

/**
 * Render the system prompt this session would send.
 *
 * @param {import('./session.js').ChatSessionState} state
 * @param {import('./options.js').ChatOptions} options
 * @returns {string}
 */
function promptText(state, options) {
  return promptForTone({ ...state, includeDate: options.includeDate })
}

/**
 * @param {string} text
 * @returns {string}
 */
function describePromptLength(text) {
  if (text.length === 0) return '当前语气不添加提示文本'
  return 'complete 段，其余工程提示词全部丢弃'
}

/**
 * Answer `/chat savings` from locally accumulated usage.
 *
 * @param {import('./session.js').ChatSessionState} state
 * @param {import('./options.js').ChatOptions} options
 * @param {string | undefined} sessionId
 * @returns {string}
 */
export function savingsText(state, options, sessionId) {
  const usage = usageOf(sessionId)
  if (usage.calls === 0) return '还没有请求记录；先聊一句，再用 /chat savings 看估算。'
  const stats = savingsOf(usage, options.savingsBaseline)
  const sign = stats.saved >= 0 ? '省下' : '多用'
  return [
    `本次会话：${stats.calls} 次请求，输入 ${stats.input} tokens，输出 ${stats.output} tokens。`,
    `按 Standard 基线 ${options.savingsBaseline}/次 估算，${sign}约 ${Math.abs(stats.saved).toLocaleString('en-US')} 输入 tokens` +
      `${stats.ratio > 0 ? `（约 ${stats.ratio.toFixed(1)} 倍）` : ''}。`,
    '输入包含缓存读取和写入。节省量是估算值，未按缓存或思考的费率折算。',
  ].join('\n')
}

/**
 * Parse `/tone ...`; returns a change or an error message.
 *
 * @param {string} raw
 * @returns {{ tone?: string, customPrompt?: string, error?: string }}
 */
export function parseTone(raw) {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { error: `用法：/tone ${TONES.join('|')}` }
  const head = trimmed.split(/\s+/, 1)[0]
  const alias = head === 'web' ? 'web-tone' : head
  if (!TONES.includes(alias)) return { error: `未知语气 "${head}"，可选：${TONES.join(', ')}` }
  if (alias === 'custom') {
    const text = trimmed.slice(head.length).trim()
    if (text.length === 0) return { error: 'custom 需要跟一段提示词，例如：/tone custom 你是简洁的助手' }
    return { tone: 'custom', customPrompt: text }
  }
  if (trimmed !== head) return { error: '只有 /tone custom 可以附带提示词。' }
  return { tone: alias }
}

/**
 * Parse `/temp ...`.
 *
 * @param {string} raw
 * @param {(message: string) => void} warn
 * @returns {{ temperature?: import('./session.js').TemperatureChoice, error?: string }}
 */
export function parseTemperature(raw, warn) {
  const value = raw.trim().toLowerCase()
  if (value.length === 0) return { error: `用法：/temp ${TEMPERATURE_MIN}-${TEMPERATURE_MAX} | auto | off` }
  if (value === 'auto') return { temperature: 'auto' }
  if (value === 'off' || value === 'none') return { temperature: 'off' }
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return { error: `温度需要是 ${TEMPERATURE_MIN}–${TEMPERATURE_MAX} 的数字，或 auto / off` }
  return { temperature: clampTemperature(parsed, warn, '/temp') }
}

/**
 * Parse `/think ...`.
 *
 * `on` is the same level the DeepSeek web client uses for its deep-thinking
 * toggle, so it maps to `high`; `off` disables thinking entirely. `auto` clears
 * the per-session pin and lets the adapter default apply.
 *
 * @param {string} raw
 * @returns {{ thinking?: import('./session.js').ThinkChoice, effort?: string, error?: string }}
 */
export function parseThink(raw) {
  const value = raw.trim().toLowerCase()
  if (value.length === 0) return { error: '用法：/think on | off | low | high | max | auto' }
  if (value === 'auto') return { thinking: 'auto' }
  if (value === 'on' || value === 'true' || value === 'yes') return { thinking: 'high', effort: 'high' }
  if (value === 'off' || value === 'false' || value === 'no' || value === 'none') return { thinking: 'off', effort: 'off' }
  if (THINK_LEVELS.includes(value)) return { thinking: /** @type {any} */ (value), effort: value }
  return { error: `未知思考档位 "${value}"，可选：on, off, low, high, max, auto` }
}

/**
 * Register all chat commands on the preset scope.
 *
 * @param {any} ctx Preset-scoped Cordis context.
 * @param {CommandDeps} deps
 * @returns {void}
 */
export function registerChatCommands(ctx, deps) {
  const { options, warn, trace } = deps
  // Different agent wrappers can share one session. Even a new selection
  // identical to the old one must supersede a pending validation.
  /** @type {WeakMap<import('./session.js').ChatSessionState, symbol>} */
  const thinkTickets = new WeakMap()
  const channel = options.webSearchProvider === 'inherit'
    ? '搜索通道：跟随宿主设置（webSearchProvider: "inherit"）'
    : '搜索通道：预设内独立隔离（deepseek-official）'

  const handleStatus = (agent) => {
    const state = deps.stateOf(agent)
    const selection = agent?.model?.current?.()
    const actual = selection?.reasoningEffort
    // A model-seat or composer selection can supersede the last /think pin.
    const mode = state.thinking === 'auto' ? 'auto' : actual === state.thinking ? 'pin' : '模型选择'
    const defaultOff = !state.thinkingSelected && options.defaultThinking === 'off' && isDeepSeekProvider(selection?.provider)
    const current = actual ?? (defaultOff ? '关闭' : '适配器默认')
    const thinking = `${current}（${mode}）`
    const base = statusText(state, options, thinking)
    return `${base}\n${channel}`
  }

  const handleChat = (invocation) => {
    const agent = invocation?.agent
    const input = String(invocation?.rawInput ?? '').trim().toLowerCase()
    const state = deps.stateOf(agent)
    if (input === '' || input === 'status') return handleStatus(agent)
    if (input === 'help') return HELP_TEXT
    if (input === 'savings') return savingsText(state, options, agent?.session?.id)
    if (input === 'save') {
      /**
       * @type {Partial<import('./options.js').ChatOptions>}
       */
      const patch = {
        promptMode: /** @type {any} */ (state.tone),
        customPrompt: state.customPrompt,
        webSearch: state.web,
      }
      if (state.temperature === 'off') patch.temperature = null
      else if (typeof state.temperature === 'number') patch.temperature = state.temperature
      const ok = saveConfigFile(deps.savePath, patch, warn)
      trace?.({ via: 'command:save', ok, path: deps.savePath })
      return ok
        ? `已写入 ${deps.savePath}：tone=${state.tone} web=${state.web ? 'on' : 'off'}`
        : { kind: 'error', text: `写入 ${deps.savePath} 失败，详情见日志` }
    }
    return { kind: 'error', text: `未知子命令 "${input}"。可用：/chat、/chat help、/chat savings、/chat save` }
  }

  const handleTone = (invocation) => {
    const parsed = parseTone(String(invocation?.rawInput ?? ''))
    if (parsed.error !== undefined) return { kind: 'error', text: parsed.error }
    const state = deps.stateOf(invocation?.agent)
    if (parsed.tone !== undefined) state.tone = parsed.tone
    if (parsed.customPrompt !== undefined) state.customPrompt = parsed.customPrompt
    trace?.({ via: 'command:tone', instance: INSTANCE_ID, sessionId: invocation?.agent?.session?.id ?? null, tone: state.tone, customLength: state.customPrompt.length })
    return `语气切到 ${state.tone}。系统提示 ${promptText(state, options).length} 字符。`
  }

  const handleTemperature = (invocation) => {
    const parsed = parseTemperature(String(invocation?.rawInput ?? ''), warn)
    if (parsed.error !== undefined) return { kind: 'error', text: parsed.error }
    const state = deps.stateOf(invocation?.agent)
    if (parsed.temperature !== undefined) state.temperature = parsed.temperature
    const effective = resolveTemperature(state, options)
    trace?.({ via: 'command:temp', choice: state.temperature, effective })
    if (effective === null) return `温度设为 ${state.temperature}，不发送 temperature。`
    return `温度设为 ${state.temperature}（思考关闭时生效：${effective}）。`
  }

  const handleThink = async (invocation) => {
    const parsed = parseThink(String(invocation?.rawInput ?? ''))
    if (parsed.error !== undefined) return { kind: 'error', text: parsed.error }
    const agent = invocation?.agent
    const state = deps.stateOf(agent)
    const current = { ...agent?.model?.current?.() }
    if (current.provider === undefined || current.model === undefined) {
      return { kind: 'error', text: '请先选择模型，再切换思考档位。' }
    }
    const cancelled = { kind: 'error', text: '操作已取消或模型选择已更改，未切换思考档位。' }
    if (invocation.signal?.aborted) return cancelled
    const ticket = Symbol()
    thinkTickets.set(state, ticket)
    try {
      /** @type {{ provider: string, model: string, reasoningEffort?: string }} */
      const selection = { provider: current.provider, model: current.model }
      if (parsed.effort !== undefined) selection.reasoningEffort = parsed.effort
      // Like DSH's model picker, validate before recording. Keep the original
      // selection: the returned config materializes defaults even for /think auto.
      if (typeof ctx.llm?.resolveCallConfig === 'function') {
        await ctx.llm.resolveCallConfig(selection, invocation.signal)
        const latest = agent.model.current()
        if (thinkTickets.get(state) !== ticket || invocation.signal?.aborted
          || latest?.provider !== current.provider || latest.model !== current.model
          || latest.reasoningEffort !== current.reasoningEffort) {
          return cancelled
        }
      }
      agent.model.select(selection)
    } catch (error) {
      if (thinkTickets.get(state) !== ticket || invocation.signal?.aborted) return cancelled
      if (error instanceof Error && 'code' in error && error.code === 'UNSUPPORTED_REASONING_EFFORT') {
        return { kind: 'error', text: `当前模型不支持 ${parsed.effort} 档，请在模型选择器中查看可用档位。` }
      }
      warn(`could not switch thinking: ${error instanceof Error ? error.message : String(error)}`)
      return { kind: 'error', text: '思考档位切换失败，详情见日志。' }
    }
    if (parsed.thinking !== undefined) state.thinking = parsed.thinking
    state.thinkingSelected = true
    const applied = parsed.effort === undefined ? '已回到适配器默认档位' : `已切到 ${parsed.effort}`
    const actual = agent?.model?.current?.()?.reasoningEffort ?? '适配器默认'
    trace?.({ via: 'command:think', instance: INSTANCE_ID, sessionId: agent?.session?.id ?? null, choice: state.thinking, effort: parsed.effort ?? null })
    let temperatureHint = '思考开启时不发送 temperature，避免与思考模式冲突。'
    if (parsed.effort === 'off') {
      temperatureHint = resolveTemperature(state, options) === null
        ? '温度已关闭，不发送 temperature。' : '思考关闭时可发送 temperature。'
    }
    const text = [
      `思考档位：${state.thinking}（模型当前：${actual}）。${applied}。`,
      temperatureHint,
    ].join('\n')
    return { kind: 'success', text }
  }

  const handleWeb = (invocation) => {
    const value = String(invocation?.rawInput ?? '').trim().toLowerCase()
    if (value !== 'on' && value !== 'off') return { kind: 'error', text: '用法：/web on|off' }
    const state = deps.stateOf(invocation?.agent)
    state.web = value === 'on'
    trace?.({ via: 'command:web', instance: INSTANCE_ID, sessionId: invocation?.agent?.session?.id ?? null, web: state.web })
    if (!state.web) return '联网已关闭：不再提供 web_search 与 web_fetch。'
    return `联网已开启：本会话可以使用 web_search 与 web_fetch。\n${channel}`
  }

  const definitions = [
    { name: 'chat', description: '查看会话状态；/chat help | savings | save', input: { hint: 'help | savings | save' }, handler: handleChat },
    { name: 'tone', description: '切换语气：web | empty | concise | creative | custom <text>', input: { hint: 'web | empty | concise | creative | custom <text>' }, handler: handleTone },
    { name: 'temp', description: '设置温度：0–1.5 | auto | off', input: { hint: '0-1.5 | auto | off' }, handler: handleTemperature },
    { name: 'think', description: '深度思考开关：on(=high) | off | low | max | auto', input: { hint: 'on | off | low | high | max | auto' }, handler: handleThink },
    { name: 'web', description: '开关联网工具：on | off', input: { hint: 'on | off' }, handler: handleWeb },
  ]

  for (const definition of definitions) {
    try {
      ctx.commands.register({
        name: definition.name,
        description: definition.description,
        input: definition.input,
        // Avoid a second copy of custom prompts in the host's command/run log.
        ...(definition.name === 'tone' ? { recordInput: false } : {}),
        // The DSH command contract is `{ kind: 'success', text }` or
        // `{ kind: 'error', text }`; anything else is rejected by the gateway.
        handler: (/** @type {any} */ invocation) => {
          const result = definition.handler(invocation)
          return typeof result === 'string' ? { kind: 'success', text: result } : result
        },
      })
    } catch (error) {
      warn(`could not register /${definition.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** Re-exported so tests and callers can validate inputs without the registry. */
export { PROMPT_MODES }
