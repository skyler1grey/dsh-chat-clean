# Chat（无提醒）— @skyler1grey/dsh-chat-clean

给 DSH 的 `chat-clean` 预设：**出站请求只保留可见聊天正文和最小协议字段**。没有系统提示、运行时 reminder、工具 schema、思考配置、自动标题请求、会话日志或插件清单。

适合只想直接和模型聊天、不希望客户端附带任何额外上下文的场景。当前版本：`0.1.5`，适配 DSH `0.4.0-rc.1`；在 0.4.0-rc.1 上通过实际加载和单元测试验证。下面记录的实抓样本采集自 0.3.0-rc.3，用来展示线格式；0.4 的兼容性核对见「更新记录」。

## 最终发出的请求

### DeepSeek 官方 Messages 路由

主对话（第 1 轮）的实际 HTTP body：

```json
{"model":"deepseek-flash","stream":true,"messages":[{"role":"user","content":[{"type":"text","text":"hello"}]}]}
```

主对话（第 2 轮）只回传可见历史：

```json
{"model":"deepseek-flash","stream":true,"messages":[{"role":"user","content":[{"type":"text","text":"hello"}]},{"role":"assistant","content":[{"type":"text","text":"Hello! How can I help you today?"}]},{"role":"user","content":[{"type":"text","text":"thanks, reply only DONE"}]}]}
```

顶层只有 `model`、`stream`、`messages`。已从请求中删除：

- `system`（主对话和标题等辅助调用都没有）；
- 工作目录、PTC 环境等 `<system-reminder>`；
- `tools`（包括 computer-use 全局注入的 `cua_run_code`）；
- `thinking`、`output_config`、`temperature` 等采样/思考控制；
- `max_tokens`（实测 DeepSeek Messages 端点接受省略，两轮均 HTTP 200）；
- `dsh_session_log` 与 `dsh_plugin_packages` 这两个默认上传的非模型字段；
- chat-clean 会话的自动标题 LLM 请求（界面保留本地 fallback 标题，不联网）。

### 自定义 OpenAI-compatible 模型（pi-ai）

同一套规则也覆盖 `@deepseek-ai/dsh-llm-pi-ai` 的 `openai-completions` 路由。以桌面配置里的自定义 `deepseek-6`（provider `new-api`、model id `gpt-6`、`POST https://zergnewapi.gd.ddnsto.com/v1/chat/completions`）为例：

过滤前实际抓到 233 字节（含 pi-ai 自动附加字段）：

```json
{"model":"gpt-6","messages":[{"role":"user","content":[{"type":"text","text":"custom deepseek-6 capture: reply DEEPSEEK6-OK only"}]}],"stream":true,"stream_options":{"include_usage":true},"store":false,"max_completion_tokens":128000}
```

过滤后实际抓到 148 字节，HTTP 200，模型正常回 `DEEPSEEK6-OK`：

```json
{"model":"gpt-6","messages":[{"role":"user","content":[{"type":"text","text":"custom deepseek-6 capture: reply DEEPSEEK6-OK only"}]}],"stream":true}
```

第二轮 311 字节，assistant 历史只留可见正文：

```json
{"model":"gpt-6","messages":[{"role":"user","content":[{"type":"text","text":"custom deepseek-6 capture: reply DEEPSEEK6-OK only"}]},{"role":"assistant","content":"DEEPSEEK6-OK"},{"role":"user","content":[{"type":"text","text":"second custom deepseek-6 capture: reply DEEPSEEK6-TURN2-OK only"}]}],"stream":true}
```

`wire-minimal.js` 通过包装 `PiAiAdapter.prototype.current` 拿到每个 pi-ai 请求的 `models.streamSimple`，只为 chat-clean 会话注入 `onPayload`：白名单只留 `model, messages, stream`，并清理 assistant 的 `reasoning_content` / `reasoning` / `reasoning_text` / `reasoning_details` / `reasoning_opaque` 字段及隐藏推理内容块。自定义端点接受了省略 `max_completion_tokens`、`store`、`stream_options`。其它预设的 pi-ai 请求不注入 `onPayload`，完全不受影响。

## 它做了什么

普通 `chat-mode` 已经用 `complete: true` + `suppressRuntimeContext()` 去掉了大部分提示，但旧版在 DSH 0.3 上仍有几处残留：

1. 工作目录和 PTC reminder 会追加到首条 user 消息。
2. 默认 `reasoningEffort: low` 下，请求带着 `thinking: enabled` 和 `output_config`。
3. `cua_run_code` 是 computer-use 的直接注入，不归预设工具树管；`tools.restrict()` 清不掉。
4. 每次官方 DeepSeek 请求还附带 `dsh_session_log`、`dsh_plugin_packages`；首轮之后还会多发一笔自动标题请求。
5. 请求仍会序列化 `max_tokens`。
6. 自定义 pi-ai 路由还会自动带 `stream_options.include_usage`、`store:false`、`max_completion_tokens` 等客户端生成字段。

当前实现只在 `agentPresets.composedPreset(agent.ctx) === 'chat-clean'` 时生效：

| 模块 | 作用 |
|---|---|
| `cordis.patch.yml` + `vendor/chat-mode/` | 声明 `chat-clean` 预设（id `chat-clean`，显示名 Chat（无提醒）），使用空的 system prompt、无工具行、隔离 web runtime、compaction |
| `index.js` → `cua-visibility.js` | 隐藏 chat-clean 的全局 `cua_run_code`，从源头阻止 PTC reminder |
| `index.js` → `wire-minimal.js` | 官方路由：包装 DeepSeek 请求扩展把最终 body 白名单收敛到 `model, stream, messages`，剥离 assistant 历史里的隐藏 thinking 块，拒绝会话日志/插件清单上传并屏蔽标题 LLM 调用；自定义路由：包装 `PiAiAdapter` 的 `models.streamSimple` 注入 `onPayload`，执行同样的白名单与历史清理 |

### 实抓验证结果（2026-12-20，DSH 0.3.0-rc.3）

| 请求 | 实际 body | 顶层键 | 响应 |
|---|---:|---|---|
| 官方 `deepseek-flash` 第 1 轮 `hello` | 112 字节 | `model, stream, messages` | HTTP 200，`Hello! How can I help you today?` |
| 官方 `deepseek-flash` 第 2 轮 | 280 字节 | `model, stream, messages` | HTTP 200，`DONE` |
| 自定义 `deepseek-6`（`new-api/gpt-6`）第 1 轮 | 148 字节 | `model, stream, messages` | HTTP 200，`DEEPSEEK6-OK` |
| 自定义 `deepseek-6`（`new-api/gpt-6`）第 2 轮 | 311 字节 | `model, stream, messages` | HTTP 200，`DEEPSEEK6-TURN2-OK` |

两条路由都只抓到两笔对话请求，没有标题请求。旧版本（Chat 轻量对话）首轮是 29,849 字节。

### 一个协议事实：省略 `thinking` 后服务端默认开启思考

本补丁不发任何 `thinking` 字段，也不强制本地显示“Off”。实际测试中 DeepSeek 服务端在缺少 `thinking` 键时**默认开启思考**，响应里会带隐藏 `thinking` 块并计入 thinking tokens（官方路由两轮分别是 23、10）。

- 客户端不会把服务端返回的隐藏 thinking / signature 回传：`wire-minimal.js` 在后续请求的 assistant 历史里把它们剥掉，只留下可见正文。pi-ai 路由同样清理隐藏推理字段。
- 因此客户端“发出去的内容”确实只剩聊天正文和最小协议信封；但无法在**不发送任何控制字段**的前提下要求服务端关闭思考。若必须保证服务端不思考，需要允许发送 `"thinking":{"type":"disabled"}`（或其他路由/模型），这与“其它什么都不要”冲突。
- `max_tokens` / `max_completion_tokens` 的省略在本次 DeepSeek 官方 Messages 端点和自定义 new-api 端点上均返回 200，但这是服务端当前行为，不是所有兼容端点的保证；其它 provider 可能仍要求该字段。

## 与 Chat（轻量对话）的差异

- 没有「深度思考 / 联网」输入框开关；`/tone`、`/temp`、`/web on` 等继承的斜杠命令即使存在也不会改变出站 body：prompt 为空、tools 被删、思考/温度字段被删。`/web on` 在该预设下不可用（这是只保留聊天正文的直接结果）。
- 无自动模型标题，只有本地 fallback。
- 对于从其它预设中途切进 chat-clean 的旧会话，历史里若已有 reminder/工具内容不在旧记录中回溯删除；但后续请求 body 的顶层字段会被白名单删除，assistant 隐藏 thinking 也会被剥离。建议用新会话获取最干净历史。
- 改动只影响 `chat-clean`。Standard、PTC、极简、创造等预设以及其它会话完全不受影响。

## 兼容性与版本

- 当前版本 `0.1.5` 面向 DSH `0.4.0-rc.1` 及 0.4.x（`engines.dsh` 为 `^0.4.0-rc.1`）。0.3 及更早版本不在本版本的兼容声明内，请使用 `0.1.4`。
- **没有上游运行时依赖。** `vendor/chat-mode/` 是 `dsh-plugin-chat-mode@0.7.11` 的完整运行时代码快照（7 个 JS 文件、LICENSE、NOTICE 与 `SOURCE.json`），随本包直接发布；`cordis.patch.yml` 用相对路径加载它。上游后续版本不会自动进入本包，只有本仓库决定同步时才需要更新这份快照并重新验证。
- **本地补丁只有一个。** 快照中的 `CHAT_PRESET_ID` 从上游的 `chat-mode` 改为 `chat-clean`，使它和本包实际的 preset id 一致；这样切换预设时才能按「chat-clean」保留或释放工具 mask 与附件状态。补丁位置和原因记录在 `vendor/chat-mode/SOURCE.json`。
- 0.4 的逐项 API 核对见下文 `0.1.5`。这个插件有意依赖少量 DSH 内部挂钩（`deepseekLlmApiExtensions.prepare()`、`SessionTitleService.startPending/refresh`、`PiAiAdapter.current` 等），它们不是稳定 API；以后升级 DSH 时应先读安装包内的 `docs/upgrade-guide/README.md`，再对照这些挂钩重新验证。代码中的相关注释说明了每个挂钩为什么在 0.4 仍然成立。

## 安装

```sh
dsh plugin --profile desktop add https://github.com/skyler1grey/dsh-chat-clean/releases/download/v0.1.5/skyler1grey-dsh-chat-clean-0.1.5.tgz
```

也可以在桌面插件面板里安装该 release 直链。安装/升级后需**完全退出并重开 DSH NEXT**（插件 host 部分不会热重载）。在模式选择器选「Chat（无提醒）」。

本包自带 `vendor/chat-mode/`（`dsh-plugin-chat-mode@0.7.11` 源码快照，MIT，见 `SOURCE.json`）；**不需要另外安装 `dsh-plugin-chat-mode`**，`package.json` 也没有它的运行时依赖。上游后续更新不会自动进入本包，只有本仓库主动同步这份快照时才会变化。如果以前装过原始 Chat（轻量对话）插件，可以在插件管理器里移除它。

前提：DSH `0.4.0-rc.1`（本版本只声明并验证 0.4 系列；仍在使用 0.3 的机器请装 `0.1.4`）；能访问 GitHub Release；`dsh headless` 不组合预设，用不了。

## 开发与验证

```sh
node --check index.js
node --check wire-minimal.js
node --test test/*.test.mjs
```

`test/wire-minimal.test.mjs` 覆盖：只保留 `model/stream/messages`、删除 `max_tokens/tools/thinking/output_config/system`、剥离 assistant 隐藏 thinking 块、删除空 assistant 消息、跳过 chat-clean 自动/手动标题 provider、过滤日志与包清单字段、pi-ai `openai-completions` 负载过滤与 `onPayload` 只注入 chat-clean、其它预设不受影响、dispose 恢复所有原服务方法。

发布由 tag 触发：推 `v*` tag 后 `.github/workflows/release.yml` 用 `pnpm pack` 打包并上传到 GitHub Release 资产。

## 更新记录

### 0.1.5 — DSH 0.4 兼容

- `engines.dsh` 改为 `^0.4.0-rc.1`，0.4.0-rc.1 及之后的 0.4.x 不再被版本校验拒绝；0.3 请继续使用 `0.1.4`。
- 内置的 `vendor/chat-mode/` 从 `dsh-plugin-chat-mode@0.4.1` 升级为 `0.7.11` 的完整运行时源码快照；没有新增 npm 依赖，`cordis.patch.yml` 仍直接加载本地 `vendor/chat-mode/index.js`。0.7.11 带来了 0.4 需要的 `tools.setRoot()` 工具白名单（CUA 会把 `cua_run_code` 直接注册到 Agent，普通 inherited restriction 看不到它），以及更完整的 `agent/pre-step` 过期断言和工作目录 shadow。
- 本地补丁：`vendor/chat-mode/index.js` 的 `CHAT_PRESET_ID` 从上游的 `chat-mode` 改为 `chat-clean`，这样切到本预设或离开本预设时，工具 mask、附件状态和会话状态会按「chat-clean」这个实际预设 id 保留/释放。
- `index.js` 删除了自己重复注册的 `working-directory:current` context——0.7.11 已在预设作用域内用空文本 shadow 了它；本插件继续在 Agent 作用域注册空的 `chat-mode:prompt` complete section，解决桌面端先在默认预设建会话再切换时残留 `web-tone` 的问题。
- 注释说明了三处 0.4 关键约定：`deepseekLlmApiExtensions.prepare()` 的类型把 request body 标成 readonly，但内置 DeepSeek adapter 在构造 HTTP payload 前仍把新序列化、可扩展的请求对象传进来，所以这里只重写这个请求局部对象；标题改由 `auxiliary-model` 调度，但自动和手动刷新仍走 `SessionTitleService.startPending/refresh`；`cua_run_code` 在 0.4 可直接注册到 Agent，`cua-visibility.js` 继续作为 chat-clean 专属的可见性兜底。
- 验证：`node --check` 覆盖本包和全部 vendor 文件；`node --test test/*.test.mjs` 通过；在 DSH `0.4.0-rc.1` 桌面 profile 中安装本版本后确认 bundle/plugin 为 active，并确认 `chat-clean` 预设已注册。
- 兼容性核对（对照安装包 `@deepseek-ai/dsh@0.4.0-rc.1`）：本包和 chat-mode 0.7.11 使用的 `systemPrompt.context/section/getContextOrder`、`ctx.tools`（含 `setRoot`）、`ctx.commands`、`ctx.web`、`ctx.llm`，以及 `agent/created`、`agent/disposed`、`agent/inbox/claimed`、`agent/pre-step`、`agent/request`、`session/disposed`、`agent-preset/selected`、`session/event` 均仍存在；`deepseekLlmApiExtensions` 仍导出 `fields/accept`；`PiAiAdapter.prototype.current`、`streamWithSnapshot` 与 `llm.adapters` 的注册形状未变。0.4 新增的 `agent/request-finish` 是另一条事件（它替代的是旧 `agent/request-error`），本包没有用到。

### 0.1.4 — 自定义 OpenAI-compatible 路由也只剩聊天正文

- 实测发现 `deepseek-6`（`new-api/gpt-6`，`openai-completions`）不经过官方 DeepSeek 扩展管线；pi-ai 会自动给请求附加 `stream_options.include_usage`、`store:false`、`max_completion_tokens:128000`，0.1.3 的白名单覆盖不到它。
- 新增 pi-ai 适配器过滤：`wire-minimal.js` 包装 `PiAiAdapter.prototype.current` 捕获每个新快照的 `models.streamSimple`，只为 chat-clean 会话注入 `onPayload`，把自定义请求体收敛到 `model, messages, stream`，并剥离 assistant 历史中的隐藏推理字段/块。
- 实抓 `deepseek-6` 两轮：233 → 148 字节、311 字节，均 HTTP 200；没有标题请求，也没有 tools/system/reasoning/max tokens 或上传元数据。
- 扩展单元测试覆盖 pi-ai 负载清理和其它预设不受影响。

### 0.1.3 — 只发送聊天正文（wire-minimal）

- 新增 `wire-minimal.js`：对 chat-clean 的最终请求做白名单，只保留 `model, stream, messages`；移除 `max_tokens`、`tools`、`thinking`、`output_config`、`temperature`、`system` 等所有其它 body 字段。
- 从后续 assistant 历史中剥离隐藏 `thinking` / `redacted_thinking` 块和 signature，只回传可见正文。
- 对 chat-clean 会话停止上传 `dsh_session_log`（官方 `registerExclusion` + 不确认被删字段）和 `dsh_plugin_packages`（从扩展字段过滤）。
- 对 chat-clean 会话屏蔽自动标题 LLM 请求（`sessionTitle.startPending` / `refresh`），保留本地 fallback 标题。
- 实测确认 DeepSeek Messages 端点接受省略 `max_tokens`（HTTP 200）。省略 `thinking` 时服务端默认开启思考，这是服务端行为；客户端不回传隐藏 thinking。
- 新增单元测试与实抓验证说明。

### 0.1.2 — 真正隐藏 CUA 工具与 PTC reminder

修复旧版在 DSH 0.3 上仍向主对话注入 `cua_run_code`、工具 schema 和 PTC reminder 的问题。新增 `cua-visibility.js`，并把它加入 npm 发布文件列表；同时补充基于实际 HTTP 请求体的验证说明。

### 0.1.1 — DSH 0.3 兼容

只改了 `engines.dsh`：原来写死 `>=0.2.2-rc.1 <0.3.0-0`，DSH 升到 `0.3.0-rc.1` 后会被判为不兼容而拒绝加载；现在额外接受 `>=0.3.0-rc.1 <0.4.0-0`，0.2.x 仍然支持。插件代码没有改动。

兼容性核对（对照安装包 `@deepseek-ai/dsh` 0.3.0-rc.1）：本包与内置的 `dsh-plugin-chat-mode` v0.4.1 用到的 `systemPrompt.context/section/getContextOrder`、`ctx.commands`、`ctx.tools`、`ctx.web`，以及 `agent/created`、`agent/disposed`、`agent/inbox/claimed`、`agent/pre-step`、`agent/request`、`llm/stream`、`agent-preset/selected` 这些事件在 0.3.0-rc.1 里都仍然存在（`agent/request` 由 `dsh-agent-loop` 分发、`dsh-timeline` 监听），预设 patch 的 `insert` / `cordis:group` / `isolate` 写法也照旧。

### 0.1.0

首个版本：`chat-clean` 预设，移除 system prompt 与运行时上下文，并修复桌面先建会话再切预设时 `web-tone` 残留的问题。
