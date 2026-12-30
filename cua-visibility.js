/**
 * Local chat-clean companion: hide CUA's program tool from chat-clean Agents.
 *
 * This module is both the helper imported by index.js and a tiny top-level
 * plugin. The top-level row lets HMR activate the filter immediately after
 * installation; loading index.js after a restart installs the same idempotent
 * filter on the preset itself.
 *
 * @module @skyler1grey/dsh-chat-clean/cua-visibility
 */

export const name = 'chat-clean-cua-visibility'
export const inject = ['tools']

/** CUA registers this tool for every Agent outside its own raw-CUA preset. */
const CUA_PROGRAM_TOOL = 'cua_run_code'

/** Process-wide state for the ToolsService visibility patch (survives HMR). */
const VISIBILITY_FILTER = Symbol.for('@skyler1grey/dsh-chat-clean/cua-visibility-filter')

/**
 * @param {any} ctx Cordis context.
 * @returns {any} The agent-preset registry when it is available.
 */
function presetRegistry(ctx) {
  try {
    return ctx.get?.('agentPresets') ?? ctx.root?.get?.('agentPresets')
  } catch {
    return undefined
  }
}

/**
 * Hide CUA's globally injected program tool from Agents currently using the
 * chat-clean preset. CUA registers the program as an own inclusion of the
 * Agent scope, which `tools.restrict()` deliberately leaves visible. Reading
 * through `ToolsService.getAll()` and `get()` gives the preset one narrow
 * place to remove that entry without disabling computer-use for other presets.
 *
 * PTC asks `ctx.tools.getAll(agent)` whether its program entry is visible
 * before it inserts a "fresh persistent PTC environment" reminder, so this
 * filter also stops that reminder at its source.
 *
 * DSH 0.4 can register `cua_run_code` directly on each Agent, outside the
 * inherited layer that `tools.restrict()` and the vendored chat-mode tool root
 * govern. Patching the public `get()`/`getAll()` views keeps that tool hidden
 * for chat-clean without touching other presets or disabling computer-use.
 *
 * @param {any} ctx Cordis context that can resolve `agentPresets`.
 * @param {(message: string) => void} warn
 * @returns {() => void} Removes this owner's visibility predicate.
 */
export function installCuaVisibilityFilter(ctx, warn) {
  try {
    const proto = Object.getPrototypeOf(ctx.tools)
    if (proto === null || typeof proto.getAll !== 'function') {
      warn('could not patch ToolsService.getAll: service shape is unexpected')
      return () => {}
    }

    let state = proto[VISIBILITY_FILTER]
    if (state === undefined) {
      const originalGetAll = proto.getAll
      const originalGet = proto.get
      state = { owners: new Set() }
      state.hiddenFor = (scope) => {
        for (const owner of state.owners) {
          try {
            if (owner.matches(scope)) return true
          } catch {
            /* a failing predicate must never hide tools or break a read */
          }
        }
        return false
      }
      state.getAll = function (scope) {
        const definitions = originalGetAll.call(this, scope)
        if (!state.hiddenFor(scope)) return definitions
        return definitions.filter((definition) => definition?.name !== CUA_PROGRAM_TOOL)
      }
      if (typeof originalGet === 'function') {
        state.get = function (name, scope) {
          if (name === CUA_PROGRAM_TOOL && state.hiddenFor(scope)) return undefined
          return originalGet.call(this, name, scope)
        }
        proto.get = state.get
      }
      proto.getAll = state.getAll
      Object.defineProperty(proto, VISIBILITY_FILTER, {
        value: state,
        configurable: true,
      })
    }

    const owner = {
      matches(scope) {
        if (scope === null || typeof scope !== 'object') return false
        if (scope.ctx === undefined || scope.session === undefined) return false
        return presetRegistry(ctx)?.composedPreset?.(scope.ctx) === 'chat-clean'
      },
    }
    state.owners.add(owner)
    return () => {
      state.owners.delete(owner)
    }
  } catch (error) {
    warn(`could not install the CUA visibility filter: ${error instanceof Error ? error.message : String(error)}`)
    return () => {}
  }
}

/**
 * Top-level host-plugin entry. The same filter is also installed from the
 * preset-scoped index.js so a plain restart does not depend on this row.
 *
 * @param {any} ctx Host Cordis context.
 */
export function apply(ctx) {
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`chat-clean: ${message}`)
    } catch {
      /* logging must never break a chat */
    }
  }
  ctx.effect(() => installCuaVisibilityFilter(ctx, warn), 'chat-clean.cua-visibility.host')
}
