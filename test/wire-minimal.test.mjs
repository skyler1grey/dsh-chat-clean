import assert from 'node:assert/strict';
import { installWireMinimal } from '../wire-minimal.js';

const agents = new Map();
const presets = { composedPreset: ctx => ctx.preset };
const warnings = [];
let exclusion;
let disposedExclusion = false;
let accepted = 0;
const pendingStarted = [];
const refreshed = [];
const logs = {
  registerExclusion(fn) {
    exclusion = fn;
    return () => { disposedExclusion = true; };
  },
};
const titles = {
  get(session) { return session.title ?? null; },
  startPending(session, state, pending, route) {
    pendingStarted.push(session.id);
    delete state.pending;
  },
  refresh(session) {
    refreshed.push(session.id);
    return Promise.resolve('original');
  },
};
const originalStart = titles.startPending;
const originalRefresh = titles.refresh;
const originalPrepare = async () => ({
  fields: Object.freeze({ dsh_session_log: { version: 1 }, dsh_plugin_packages: { version: 1 }, hypothetical: 7 }),
  accept: async () => { accepted += 1; },
});
const registry = { prepare: originalPrepare };
const root = { get: name => ({ agents, agentPresets: presets, sessionLogDeepSeek: logs, deepseekLlmApiExtensions: registry, sessionTitle: titles })[name] };
const ctx = { root };
const cleanAgent = { ctx: { preset: 'chat-clean' } };
const standardAgent = { ctx: { preset: 'standard' } };
agents.set('session-clean', cleanAgent);
agents.set('session-standard', standardAgent);

const dispose = installWireMinimal(ctx, message => warnings.push(message));
assert.equal(warnings.length, 0);
assert.equal(exclusion({ sessionId: 'session-clean' }), true);
assert.equal(exclusion({ sessionId: 'session-standard' }), false);

// Main request: only model/stream/messages and visible assistant text survive.
const cleanBody = {
  model: 'deepseek-flash',
  stream: true,
  max_tokens: 256000,
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'u1' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret', signature: 's' }, { type: 'redacted_thinking', data: 'x' }, { type: 'text', text: 'a1' }] },
    { role: 'user', content: [{ type: 'text', text: 'u2' }] },
  ],
  thinking: { type: 'enabled' },
  output_config: { effort: 'low' },
  tools: [{ name: 'x' }],
  system: 'bad',
  temperature: 1,
  top_p: 0.9,
};
const cleanOut = await registry.prepare({ sessionId: 'session-clean', body: cleanBody });
assert.deepEqual(Object.keys(cleanBody), ['model', 'stream', 'messages']);
assert.deepEqual(cleanBody.messages[1], { role: 'assistant', content: [{ type: 'text', text: 'a1' }] });
assert.deepEqual(Object.keys(cleanOut.fields), ['hypothetical']);
await cleanOut.accept();
assert.equal(accepted, 0);

// An assistant message with only hidden reasoning is omitted entirely.
const hiddenOnly = {
  model: 'deepseek-flash', stream: true, max_tokens: 1,
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'u1' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret' }] },
    { role: 'user', content: [{ type: 'text', text: 'u2' }] },
  ],
};
await registry.prepare({ sessionId: 'session-clean', body: hiddenOnly });
assert.deepEqual(hiddenOnly.messages.map(m => m.role), ['user', 'user']);

// Non-title auxiliary calls get the same minimization.
const titleBody = {
  model: 'deepseek-flash', stream: true, max_tokens: 4096,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'title' }] }],
  system: 'bad', thinking: { type: 'disabled' },
};
await registry.prepare({ sessionId: 'session-clean', purpose: 'session-title', body: titleBody });
assert.deepEqual(Object.keys(titleBody), ['model', 'stream', 'messages']);

// Other presets are untouched.
const stdBody = { model: 'deepseek-flash', stream: true, messages: [], max_tokens: 1, thinking: { type: 'enabled' }, tools: [], system: 'ok' };
const stdOut = await registry.prepare({ sessionId: 'session-standard', body: stdBody });
assert.deepEqual(Object.keys(stdBody), ['model', 'stream', 'messages', 'max_tokens', 'thinking', 'tools', 'system']);
assert.deepEqual(Object.keys(stdOut.fields), ['dsh_session_log', 'dsh_plugin_packages', 'hypothetical']);
await stdOut.accept();
assert.equal(accepted, 1);

// Automatic title scheduling is skipped only for chat-clean sessions.
const state = { pending: { x: 1 } };
titles.startPending({ id: 'session-clean' }, state, {}, {});
assert.equal(state.pending, undefined);
assert.deepEqual(pendingStarted, []);
titles.startPending({ id: 'session-standard' }, { pending: { y: 2 } }, {}, {});
assert.deepEqual(pendingStarted, ['session-standard']);
assert.equal(await titles.refresh({ id: 'session-clean', title: 'local' }), 'local');
assert.deepEqual(refreshed, []);
await titles.refresh({ id: 'session-standard' });
assert.deepEqual(refreshed, ['session-standard']);

// Disposal restores every patched service method and removes the exclusion.
dispose();
assert.equal(registry.prepare, originalPrepare);
assert.equal(titles.startPending, originalStart);
assert.equal(titles.refresh, originalRefresh);
assert.equal(disposedExclusion, true);
console.log('wire-minimal unit checks passed');
