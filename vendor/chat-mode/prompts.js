/**
 * System prompts for the chat preset: one short tone line per style, or none at
 * all for `empty`. Everything is written to stay under ~80 tokens and to follow
 * the language the user writes in.
 *
 * Since v0.5.0 the tone styles start with the local date (`今天是2026-12-10。`).
 * The prefix stops at day granularity on purpose: a date changes at most once a
 * day, so a long chat keeps hitting the same provider prefix cache, while an
 * hour- or minute-stamped prompt would invalidate that cache on every turn.
 *
 * @module dsh-plugin-chat-mode/prompts
 */

/** Tone bodies without the date prefix (kept exported for tests and docs). */
export const WEB_TONE_PROMPT = [
  '用用户提问的语言回答，自然真诚、有主见，',
  '日常交流简洁口语化，复杂问题再展开讲清，',
  '不同意就直说，不确定就坦白，别用客服腔。',
].join('')

/** Short, blunt direct-answer tone. */
export const CONCISE_PROMPT = [
  '你是一个直接了当的对话助手，用用户提问的语言回答。',
  '先给结论，再给必要的一两句解释；能一句说清就不说三句，不用客套和铺垫。',
].join('')

/** Brainstorming / polishing tone, paired with a higher temperature. */
export const CREATIVE_PROMPT = [
  '你是一个有想象力的对话伙伴，用用户提问的语言回答。',
  '多做联想、给多个思路和比喻，语气放松，可以俏皮；默认只给想法，不替用户做决定。',
].join('')

/** Tone ids accepted by `/tone`. */
export const TONES = Object.freeze(['web-tone', 'empty', 'concise', 'creative', 'custom'])

/** Tones that start with the local date prefix. `empty` and `custom` never do. */
export const TONES_WITH_DATE = Object.freeze(['web-tone', 'concise', 'creative'])

/**
 * Format a local date as `YYYY-MM-DD`.
 *
 * Local, not UTC: the model should answer "today" the way the user experiences
 * it. Immutable style (`Intl`) is avoided so the value is byte-identical on every
 * runtime the harness supports.
 *
 * @param {Date} [now]
 * @returns {string}
 */
export function localDate(now = new Date()) {
  const year = String(now.getFullYear()).padStart(4, '0')
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * @typedef {object} ToneInput
 * @property {string} tone One of {@link TONES}.
 * @property {string} customPrompt Text used by the `custom` tone.
 * @property {string} [date] `YYYY-MM-DD` override, mainly for tests.
 * @property {boolean} [includeDate] Defaults to `true`.
 */

/**
 * @param {ToneInput} input
 * @returns {string} The complete system prompt (possibly empty).
 */
export function promptForTone({ tone, customPrompt, date, includeDate = true }) {
  switch (tone) {
    case 'empty':
      return ''
    case 'custom':
      return customPrompt.trim()
    case 'concise':
      return withDate(CONCISE_PROMPT, date, includeDate)
    case 'creative':
      return withDate(CREATIVE_PROMPT, date, includeDate)
    case 'web-tone':
    default:
      return withDate(WEB_TONE_PROMPT, date, includeDate)
  }
}

/**
 * Prefix the tone body with the local date when enabled.
 *
 * @param {string} body
 * @param {string | undefined} date
 * @param {boolean} includeDate
 * @returns {string}
 */
function withDate(body, date, includeDate) {
  if (!includeDate) return body
  return `今天是${date ?? localDate()}。${body}`
}

/**
 * Backwards-compatible entry point used by the preset default.
 *
 * @param {{
 *   promptMode: string,
 *   customPrompt: string,
 *   includeDate?: boolean,
 *   date?: string,
 * }} options
 * @returns {string}
 */
export function promptFor(options) {
  return promptForTone({
    tone: options.promptMode,
    customPrompt: options.customPrompt,
    includeDate: options.includeDate,
    date: options.date,
  })
}
