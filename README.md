# Chat（无提醒）— @local/dsh-chat-clean

在 **Chat（轻量对话）** 的基础上，去掉唯一还会出现的 `<system-reminder>`：工作目录那条运行时上下文。

## 它改了什么

Chat 模式本来就用 `complete: true` + `suppressRuntimeContext()` 清掉了系统提示和可选上下文，但 `@deepseek-ai/dsh-working-directory` 注册的 `working-directory:current` 带 `required: true`，两者都拦不住，所以每次新会话开头还会有一条：

```
<system-reminder>
The following information describes your current session:

Current working directory: "C:\...".
</system-reminder>
```

本包的 `index.js` 在同一 preset scope 里注册**同名空条目**：

```js
ctx.systemPrompt.context({ name: 'working-directory:current', required: true, text: () => '' })
```

scoped 条目会遮蔽同名全局条目（`dsh-system-prompt` 的约定），随后 `renderContextSections` 用 `filter(text.length > 0)` 丢掉空文本，于是整条 reminder（连外壳）都不进请求。工作目录服务本身照常跑，其它预设不受影响。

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
| `promptMode` | `web-tone` | `empty` | 那句 61 字语气提示也不发，请求里没有 `system` 字段 |
| `temperature` | `1` | `null` | 永不发送 `temperature` |

其余一致：零工具、`defaultThinking: off`（思考关闭）、同一份 `~/.dsh/chat-mode.json`。

### 为什么还要在 agent scope 里遮蔽 `chat-mode:prompt`

`dsh-plugin-chat-mode` 的会话状态（tone）按 **session id** 存在模块级 `SESSION_STATES` 里，第一次访问时用当时的 `promptMode` 播种，而 `stripTools` 在 agent 创建时就会访问它。桌面端新建会话的流程是「先按默认预设建会话，再切到你选的预设」，所以：会话先以 `chat` 建出来（tone 被播成 `web-tone`），再切到本预设时 `promptMode: empty` 再也覆盖不掉它。

实测就是这个现象：`temperature` 已经是 `null`（说明新配置生效），`system` 却仍是那 61 字。

所以 `index.js` 在 **agent scope** 里注册一个同名空 `complete` section（`chat-mode:prompt`）。agent 层的贡献会遮蔽外层同名贡献，空 `complete` section 让渲染结果为空，于是无论会话是怎么建出来的，`system` 都不存在。副作用：本预设里 `/tone` 不会改变提示词。

## 与 Chat（轻量对话）的已知差异

- 输入框上方的「深度思考 / 联网」按钮不会出现：`dsh-plugin-chat-mode` 的客户端半只在 `agentPreset === 'chat'` 时渲染。`/web on`、`/tone`、`/temp` 这些命令仍然可用。
- 会话中途切到这个预设时，可能会收到一次「当前运行时上下文已清空」的提示（`CLEARED`），因为上一个预设留下过快照；全新会话不会。

## 验证

新建对话 → 预设选「Chat（无提醒）」→ 发一条消息，然后看会话日志：

- 不应再有 `source.kind === 'runtime-context'` 的 `user/message`；
- `request/header` 里 `tools` 为空、`reasoningEffort: off`；
- `system/message` 不存在，请求体里没有 `system` 字段，也没有 `temperature`。

## 卸载

设置 → 插件 里停用 `@local/dsh-chat-clean`，或在 profile 目录执行 `dsh plugin remove @local/dsh-chat-clean`。

## 用 WebDAV 同步到其它电脑

这个目录本身就放在 `~/.dsh/local-bundles/dsh-chat-clean`（`~` 指各台电脑自己的 DSH 主目录），profile 里的依赖写成相对路径 `link:../../local-bundles/dsh-chat-clean`，所以两台机器都能解析到同一个位置。

1. WebDAV 同步卡片 → 同步内容 → **附加目录**：勾上开关，点「选择目录」选这个目录（主目录内的路径会自动记成 `~/local-bundles/dsh-chat-clean`）。
2. **已安装插件**保持开启：它带走 `package.json` 里的依赖和 `dsh.profile.bundles` 里的 `@local/dsh-chat-clean`。
3. 「立即同步」。
4. 另一台电脑同步后点「安装缺少的插件」，再重启 DSH，预设列表里就有「Chat（无提醒）」。

附加目录只增不删，且有上限（5 条 / 每目录 2000 文件 / 8 MiB），这个包只有四个文件，绰绰有余。改动这里的源码后，本机是即时生效的（profile 里是指向这里的 link），远端要再同步一次并重装插件。

## 安装（一条命令）

```sh
dsh plugin --profile desktop add https://github.com/skyler1grey/dsh-chat-clean/releases/download/v0.1.0/local-dsh-chat-clean-0.1.0.tgz
```

装完重启 DSH，新建对话时预设里选「Chat（无提醒）」。

这个包把 `dsh-plugin-chat-mode` 声明成了依赖，pnpm 用 hoisted 链接器会把它一起装到 profile 根上，所以不需要你先手动装 chat-mode。前提是：

- DSH `>=0.2.2-rc.1 <0.3.0`（需要 preset roster、`systemPrompt.section/context`、`agent/inbox/claimed`）；
- 能访问 GitHub 的 Release 直链；
- `dsh headless` 不组合预设，用不了。

打包：`pnpm pack`；推 `v*` tag 会触发 `.github/workflows/release.yml` 自动打包并挂到 Release。
