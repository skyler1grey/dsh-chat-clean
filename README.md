# Chat（无提醒）— @skyler1grey/dsh-chat-clean

给 DSH 的 **Chat（轻量对话）** 做的干净版预设：主对话里不发送系统提示、不注入运行时 reminder、不向模型暴露工具。适合只想直接和模型对话的场景。

## 它改了什么

Chat 模式本来就用 `complete: true` + `suppressRuntimeContext()` 清掉了大部分系统提示和可选上下文，但旧版还有三处泄漏：

1. **工作目录 reminder**：`@deepseek-ai/dsh-working-directory` 注册的 `working-directory:current` 带 `required: true`，普通清理拦不住，会在新会话开头注入：

   ```text
   <system-reminder>
   The following information describes your current session:

   Current working directory: "C:\...".
   </system-reminder>
   ```

2. **聊天语气提示**：桌面端新建会话时先按默认预设创建，再切换到所选预设。由于 `chat-mode` 的 tone 按 session id 播种，`promptMode: empty` 可能被先前的 `web-tone` 覆盖。

3. **全局 `cua_run_code`（0.1.2 修复）**：DSH 的 computer-use 会对每个非 raw 预设注入 `cua_run_code`（Persistent PTC）。它不属于本预设自己的工具列表，预设的 `restrict` 清不掉。工具可见时，schema 会进入模型请求，而且 PTC 会继续插入 `This session has a fresh persistent PTC environment...` 的 `<system-reminder>`。

### 三项对应处理

| 泄漏 | 处理 |
|---|---|
| 工作目录 reminder | `index.js` 在同一 preset scope 注册同名空条目 `working-directory:current`，空文本在渲染时被过滤 |
| 聊天语气提示 | `index.js` 在 agent scope 注册同名空 `complete` section `chat-mode:prompt`，无论会话最初由哪个预设创建都渲染为空 |
| 全局 `cua_run_code` | `cua-visibility.js` 只对 `chat-clean` 隐藏该工具，PTC 的可见性检查随之失败，提醒也不再生成 |

`cua-visibility.js` 包装 `ToolsService.getAll()` / `get()`，仅当 `agentPresets.composedPreset(agent.ctx) === 'chat-clean'` 时过滤 `cua_run_code`。它由 `index.js` 在 preset scope 安装，并通过 `ctx.effect()` 管理生命周期。其它预设以及本预设的其它普通工具/提示逻辑不受影响。

### 为什么还要遮蔽 `chat-mode:prompt`

`dsh-plugin-chat-mode` 的会话状态（tone）按 **session id** 存在模块级 `SESSION_STATES` 里，第一次访问时用当时的 `promptMode` 播种，而 `stripTools` 在 agent 创建时就会访问它。桌面端“先建会话再切预设”的流程会让 `stateOf` 先按 `chat` 的 `web-tone` 播种，随后再设 `promptMode: empty` 也覆盖不掉。

所以 `index.js` 在 **agent scope** 里注册同名空 `complete` section。副作用：本预设里 `/tone` 不会改变提示词。

## 预设内容

| 项 | 值 |
|---|---|
| 预设 id | `chat-clean` |
| 显示名 | Chat（无提醒） |
| 顺序 | 5（Chat 4 之后、聊天模式 6 之前） |
| 插件树 | `dsh-plugin-chat-mode` + 隔离的 deepseek-official web runtime + compaction-basic + 本包的 `chat-clean-context` |

`chat-mode` 子行的配置与 Chat（轻量对话）有两处不同：

| 选项 | Chat | Chat（无提醒） | 效果 |
|---|---|---|---|
| `promptMode` | `web-tone` | `empty` | 主对话请求不发送语气提示 |
| `temperature` | `1` | `null` | 永不发送 `temperature` |

其余一致：`defaultThinking: off`（思考关闭）、同一份 `~/.dsh/chat-mode.json`。

## 验证

新建对话 → 预设选「Chat（无提醒）」→ 发消息。用全新会话验证，旧的已污染历史不会被回溯改写。

- 会话日志里没有 `source.kind === 'runtime-context'` 的 `user/message`，没有 `cua_run_code`，也没有 PTC reminder 或 `[System instruction]`。
- `request/header` 里 `tools` 为空、`reasoningEffort: off`。
- **实际 HTTP 请求体**：模型 `messages` 只有 user / assistant 正文；`tools` 是空数组 `[]`，没有 `system`、`temperature`，`thinking` 为 `disabled`。空 `system/message` 节点可能仍在本地事件日志里，但不会被序列化进 `messages`。
- 第一轮结束前 DSH 还会单独发一次**自动标题生成**请求：它有自己的标题 `system` 指令和封装后的首条用户消息，不会混入主对话的 `messages`。
- 走 DeepSeek 官方路由时，HTTP 顶层还可能携带 DSH 的非模型字段（例如 `dsh_session_log`、`dsh_plugin_packages`）；它们不进入 `messages`，但确实会增加请求内容。想完全关闭这些元数据，可在 profile 中禁用对应插件。“无提醒”指模型主对话里没有提醒，不等于没有任何其他外发。

## 与 Chat（轻量对话）的已知差异

- 输入框上方的「深度思考 / 联网」按钮不会出现：`dsh-plugin-chat-mode` 的客户端半只在 `agentPreset === 'chat'` 时渲染。`/web on`、`/tone`、`/temp` 这些命令仍然可用。
- 会话中途切到这个预设时，可能会收到一次「当前运行时上下文已清空」的提示（`CLEARED`），因为上一个预设留下过快照；全新会话不会。
- `cua_run_code` 以及其它预设可能用到的 computer-use 不会被注入本预设；其它预设照常可用。

## 安装（一条命令）

```sh
dsh plugin --profile desktop add https://github.com/skyler1grey/dsh-chat-clean/releases/download/v0.1.2/skyler1grey-dsh-chat-clean-0.1.2.tgz
```

装完重启 DSH，新建对话时预设里选「Chat（无提醒）」。不需要另外安装任何东西：`dsh-plugin-chat-mode` v0.4.1 的源码（MIT）已经内置在 `vendor/chat-mode/`，见那里的 `SOURCE.json`。

前提：

- DSH `>=0.2.2-rc.1 <0.4.0`（0.2.2 起，含 0.3.x；需要 preset roster、`systemPrompt.section/context`、`agent/inbox/claimed`）；
- 能访问 GitHub 的 Release 直链；
- `dsh headless` 不组合预设，用不了。

## 卸载

左侧栏的「插件」面板里停用 `@skyler1grey/dsh-chat-clean`（DSH 0.3 起插件管理在侧栏面板，不在设置里），或在 profile 目录执行：

```sh
dsh plugin --profile desktop remove @skyler1grey/dsh-chat-clean
```

## 开发与发布

打包前先检查 JavaScript 语法：`node --check index.js && node --check cua-visibility.js`。发布包由 `pnpm pack` 生成；推 `v*` tag 会触发 `.github/workflows/release.yml` 自动打包并挂到 GitHub Release。

## 更新记录

### 0.1.2 — 真正隐藏 CUA 工具与 PTC reminder

修复旧版在 DSH 0.3 上仍向主对话注入 `cua_run_code`、工具 schema 和 PTC reminder 的问题。新增 `cua-visibility.js`，并把它加入 npm 发布文件列表；同时补充基于实际 HTTP 请求体的验证说明。

### 0.1.1 — DSH 0.3 兼容

只改了 `engines.dsh`：原来写死 `>=0.2.2-rc.1 <0.3.0-0`，DSH 升到 `0.3.0-rc.1` 后会被判为不兼容而拒绝加载；现在额外接受 `>=0.3.0-rc.1 <0.4.0-0`，0.2.x 仍然支持。插件代码没有改动。

兼容性核对（对照安装包 `@deepseek-ai/dsh` 0.3.0-rc.1）：本包与内置的 `dsh-plugin-chat-mode` v0.4.1 用到的 `systemPrompt.context/section/getContextOrder`、`ctx.commands`、`ctx.tools`、`ctx.web`，以及 `agent/created`、`agent/disposed`、`agent/inbox/claimed`、`agent/pre-step`、`agent/request`、`llm/stream`、`agent-preset/selected` 这些事件在 0.3.0-rc.1 里都仍然存在（`agent/request` 由 `dsh-agent-loop` 分发、`dsh-timeline` 监听），预设 patch 的 `insert` / `cordis:group` / `isolate` 写法也照旧。
