# FastPhide Bot

## 同事 1 分钟上手（一键接入自己的对话）

在 Antigravity、Codex 或 Claude Code **新对话**中，选一段直接粘贴。自建应用的发布和审批时间取决于所在团队。

**已有团队机器人，零部署绑定个人 AI 接口**

```text
团队已经在用 FastPhide Bot。请帮我用飞书私聊 /bind 绑定自己的 AI 接口。
先确认接口类型、机器人主机能访问的地址和模型名，再生成可复制的 /bind openai 或 /bind http 指令。
密钥只留占位符，不要让我发到这个对话里。带我用 /status 和一道普通问题验证，再告诉我如何 /unbind。
```

**让本次对话直接接收和回答飞书消息**

```text
请在本机克隆或复用 https://github.com/FastPhide/fastphide-bot，阅读 AGENTS.md、AGENT_INSTALL.md 和 skills/fastphide-bot-setup/SKILL.md。
请实际安装依赖并运行离线检查，带我创建飞书自建应用、启用机器人，在本机用 setup --mode host-inbox --verify-feishu 隐藏输入凭据。
启动收件箱和主服务，指导我保存长连接、订阅接收消息事件并发布。请在本次对话中领取我的测试消息并回传短码，直到我在飞书看到最终回复。
不要在聊天或日志中输出密钥，不要签发 MCP 令牌。最后告诉我如何继续接收消息和停止服务。
```

`/bind` 需要共享主机能访问的接口，密钥会经过飞书并保存在共享主机。接入当前对话请选第二段，并保持对话运行。详见[安装与验收手册](AGENT_INSTALL.md)。

## 项目简介

基于飞书开放平台 **WebSocket 长连接**的可插拔 AI 机器人与本地 **Streamable HTTP MCP** 网关。无需公网 IP、域名或内网穿透，开箱即支持**自由替换任意 AI 接口**、**按同事/群独立路由**、**聊天附件自动下载分析**、**热加载 Markdown 人格**以及 **Antigravity / Codex / Claude Code 等外部 Agent 通过 MCP 接入**。

> **运行要求**：Node.js `>= 20.0.0`（除 `@larksuiteoapi/node-sdk` 外零第三方运行时依赖）

---

## 目录

- [整体架构](#整体架构)
- [核心特性](#核心特性)
- [快速开始](#快速开始)
- [三种 AI 接入方式与团队共享](#三种-ai-接入方式与团队共享)
- [飞书聊天指令](#飞书聊天指令)
- [人格、消息合批与附件下载](#人格消息合批与附件下载)
- [MCP 接入与工具清单](#mcp-接入与工具清单)
- [命令行工具 (CLI)](#命令行工具-cli)
- [项目结构与配置项](#项目结构与配置项)
- [安全边界与离线测试](#安全边界与离线测试)

---

## 整体架构

```mermaid
flowchart LR
  Feishu["飞书群聊 / 单聊"] <-->|"WebSocket 长连接<br/>im.message.receive_v1"| Core["FastPhide Bot Core<br/>src/index.mjs"]

  Core --> Batcher["尾部静默合批 & 幂等回执<br/>src/batcher.mjs"]
  Core --> Attach["附件流式下载 & SHA-256 索引<br/>src/attachments.mjs"]
  Core --> Persona["热发现 Markdown 人格<br/>personas/*.md"]
  Core --> Stats["持久化统计看板<br/>data/stats.json"]

  Core --> History["群聊历史与摘要<br/>src/group-history.mjs"]
  Batcher --> Router["可插拔 AI 路由<br/>默认：群路由 > 个人路由 > 默认 AI"]
  Router --> OpenAI["OpenAI 兼容接口<br/>OpenAI / DeepSeek / Gemini / Ollama"]
  Router --> CustomHTTP["自定义 HTTP POST 服务<br/>Dify / FastGPT / 自建 Agent"]
  Router --> HostInbox["本地主机会话收件箱<br/>src/antigravity-adapter.mjs (:3790)"]
  Router --> LocalCmd["本地 CLI 命令<br/>stdin -> stdout"]

  Core --> Admin["本地控制台 & MCP 网关 (:3789)<br/>src/admin-ui.mjs + src/mcp-server.mjs"]
  Admin --> WebUI["可视化配置 / 统计 / 令牌管理"]
  Admin --> MCP["POST /mcp (Bearer Token)<br/>Antigravity / Codex / Claude Code"]
```

---

## 核心特性

| 模块 | 能力说明 |
| --- | --- |
| **飞书长连接** | 使用飞书官方 `WSClient` 出站建连，无需公网服务器或内网穿透；群聊严格按机器人 `open_id` 校验 `@机器人` 触发。 |
| **不写死 AI 链接** | 同时支持 `openai-compatible`、`custom-http`、`command` 三种协议；配置面板修改后热重载，无需重启长连接。 |
| **多同事 / 多群路由** | 默认 **群路由 (`chat_id`) > 个人路由 (`open_id`) > 默认 AI**，可切换为个人优先；同事可私聊 `/bind` 自助绑定自己的 AI。 |
| **群聊协作** | 同群成员可接续提问；用 `/summary` 或自然语言总结群消息、统计发言、提取待办。 |
| **Streamable HTTP MCP** | 同端口暴露 `POST /mcp`，支持 SHA-256 哈希令牌、细粒度权限（`read`/`reply`/`download`/`stats`）、会话白名单与永久撤销。 |
| **尾部静默合批** | 同一发送者短时间连发的多条拆句在静默窗内自动合并，只发一次“收到提示”与一次 AI 请求，完成后原地刷新回复。 |
| **聊天文件本地分析** | 支持群引用文件、近期群文件自动回溯与单聊直传，流式下载至 `downloads/`，32 MiB 防护 + SHA-256 内容去重。 |
| **热插拔 Markdown 人格** | 在 `personas/` 放入 `.md` 文件即时生效，无需重启；支持面板分配或群内 `/persona` 临时切换。 |
| **统计与可观测性** | 控制台按会话展示请求量、成功率、耗时、Token 和活跃人数。飞书 `/stats` 看全局，`/stats chat` 看当前会话。 |

---

## 快速开始

### 1. 配置飞书自建应用

在 [飞书开放平台](https://open.feishu.cn/app) 创建企业自建应用并获取 `App ID` 与 `App Secret`：

1. **添加应用能力**：开启 **机器人**。
2. **权限管理（应用身份权限）**：开通以下权限：

| 权限 Scope | 用途 | 必需 |
| --- | --- | --- |
| `im:message.p2p_msg:readonly` | 接收用户私聊机器人的消息 | 私聊必需 |
| `im:message.group_at_msg:readonly` | 接收群聊中 `@机器人` 的消息 | 群聊必需 |
| `im:message:send_as_bot` | 以机器人身份发送与更新消息 | 是 |
| `im:resource` | 下载聊天中的文件、图片、音视频附件 | 推荐 |
| `im:message:readonly` 和 `im:message.group_msg` | 读取群历史消息、引用文件与近期群内附件 | 群聊总结、统计发言和回溯群文件时需要 |

3. **启动本地服务后再保存长连接**：先完成下方第 2 步把本机服务跑起来，再到飞书后台 **事件与回调 → 事件配置**，将订阅方式设为 **「使用长连接接收事件」** 并添加事件 `im.message.receive_v1`（接收消息）。
4. **版本管理与发布**：创建版本并发布（如需开放给团队使用，在「可用范围」中勾选目标成员或全员），随后在飞书群设置中添加该应用机器人。

### 2. 安装并启动

```bash
git clone https://github.com/FastPhide/fastphide-bot.git
cd fastphide-bot
npm ci
node bin/fastphide-bot.mjs setup --verify-feishu
```

在本地终端按提示输入凭据并选择模式。默认 `host-inbox` 将消息交给当前 AI 对话。Windows 可一键启动所需服务。

```powershell
powershell.exe -NoProfile -File .\scripts\start-all.ps1
```

其他平台在独立终端分别执行以下命令。直接调用 AI 接口或本机命令时只需第二条。

```bash
npm run start:antigravity
npm start
```

启动后访问[本地控制台](http://127.0.0.1:3789)，返回飞书后台完成事件订阅和发布。主机模式还要在本次 AI 对话中运行 `node src/wait-next-message.mjs`，按[安装手册](AGENT_INSTALL.md)回传第一条测试消息。

---

## 三种 AI 接入方式与团队共享

### 方式一：自由替换 AI 链接（控制台 / 同事私聊自助绑定）

打开 **http://127.0.0.1:3789**，在默认 AI 或专属路由中选择协议并保存即可热生效：

- **`openai-compatible`**：兼容 OpenAI、DeepSeek、Gemini OpenAI 兼容层、Ollama、OneAPI / NewAPI / LiteLLM 等。填入 `endpointUrl`（填到 `/v1` 或 `/chat/completions` 均可）、`model` 和可选 `apiKey`。
- **`custom-http`**：向任意 `POST` URL 发送标准 JSON 并自动解析返回内容。
- **`command`**：调用本地脚本或 CLI Agent，用户文本通过 `stdin` 传入，同时环境变量 `FEISHU_MESSAGE_JSON` 携带 `message`、`personaId`、`systemPrompt`、`chatId`、`chatType`、`senderOpenId` 与 `history`，`stdout` 即为回复内容。

**自定义 HTTP (`custom-http`) 请求体约定：**

```json
{
  "message": "用户提问正文",
  "prompt": "用户提问正文",
  "text": "用户提问正文",
  "chatId": "oc_xxx",
  "chatType": "group",
  "senderOpenId": "ou_xxx",
  "messageId": "om_xxx",
  "model": "gpt-4o-mini",
  "systemPrompt": "系统提示词（已追加角色内容）",
  "history": [
    { "role": "user", "content": "[user:abc123] 上一轮提问" },
    { "role": "assistant", "content": "上一轮回复" }
  ],
  "quotedText": "被引用的原消息文本（如有）",
  "attachments": [
    {
      "sha256": "...",
      "fileName": "report.pdf",
      "localPath": "C:\\workspace\\fastphide-bot\\downloads\\...\\content.pdf",
      "resourceType": "file",
      "sizeBytes": 123456
    }
  ]
}
```

你的服务返回纯文本，或返回包含 `reply` / `text` / `answer` / `content` / `output`（支持嵌套在 `data.*` 或 OpenAI `choices[0].message.content`）的 JSON 即可。可选同时返回 `conversationId`、`model`、`inputTokens`、`outputTokens` 供统计面板记录。

**开放给同事自助使用：**
- **共享同一机器人**：同事私聊发送 `/bind openai <AI链接> <模型名> [API_KEY]` 或 `/bind http <自定义AI接口URL> [API_KEY]`（仅允许私聊执行）。默认情况下，群内已有启用的群路由时仍使用群 AI。发送 `/status` 查看当前路由，`/unbind` 解除个人绑定。
- **独立部署**可运行 `node bin/fastphide-bot.mjs setup --verify-feishu`，选择本机对话、兼容接口、自建 HTTP 或本地命令。

**群聊协作设置**（控制台或配置文件的 `bot` 字段，旧配置缺少字段时也使用以下默认值）：

| 设置 | 默认值 | 行为 |
| --- | --- | --- |
| `bot.routePriority` | `chat-first` | 先查群路由，再查个人路由；设为 `user-first` 恢复个人优先。只匹配启用的路由，同类按列表顺序取第一条，都未命中时使用 `defaultAi`。 |
| `bot.groupSharedMemory` | `true` | 以 `chat_id` 共享机器人问答，历史提问带 `[user:末六位]` 标签。设为 `false` 时按会话和成员隔离。私聊和 `/persona` 临时角色始终按成员隔离。 |
| `bot.enableGroupHistorySummary` | `true` | 允许群内 `/summary` 和明确要求总结、分析、统计群消息的自然语言提问读取飞书群历史。设为 `false` 不会关闭机器人问答记忆。 |

**数据发送范围**：共享记忆和拉取的群消息会随请求发往当次命中的 AI，包括可能命中的个人接口。团队群建议配置可信的群路由并保留群优先。若不希望发送其他成员的对话，请同时关闭共享记忆与群历史总结。

### 方式二：接入本地单主机会话收件箱（Antigravity 等交互式 Agent）

如果希望所有飞书提问汇总到**同一个正在运行的本地 Agent 对话**中做深度思考与本地文件分析（无需额外模型 API Key，也不产生零散子会话）：

1. 启动本地队列适配器（默认监听 `http://127.0.0.1:3790/chat`）：
   ```bash
   npm run start:antigravity
   ```
2. 在控制台将默认 AI 设为 `custom-http`，地址填 `http://127.0.0.1:3790/chat`。
3. 主机会话挂起长轮询等待脚本：
   ```bash
   node src/wait-next-message.mjs
   ```
4. 收到任务 JSON（包含 `jobId`、`message`、`quotedText`、`attachments` 本地路径）并完成分析后，回传回复：
   ```bash
   node src/reply-job.mjs <jobId> "你的完整回复内容"
   # 长文本也支持从文件读取：
   node src/reply-job.mjs <jobId> @reply.txt
   ```

### 方式三：外部 Agent 通过 Streamable HTTP MCP 接入

适用于希望用 **Antigravity / Codex / Claude Code / DeepSeek Harness** 等桌面 Agent 主动轮询群消息、读取附件和自主决定是否回复的场景。详见下方 [MCP 接入与工具清单](#mcp-接入与工具清单)。

---

## 飞书聊天指令

在群聊中 `@机器人 <指令>` 或私聊直接发送：

| 指令 | 适用场景 | 说明 |
| --- | --- | --- |
| `/help` | 群聊 / 私聊 | 查看全部可用指令 |
| `/status` | 群聊 / 私聊 | 查看当前生效的 AI 路由、角色、协议、模型与脱敏密钥 |
| `/stats` | 群聊 / 私聊 | 查看累计/今日请求数、成功率、平均耗时、Token 与最近会话 |
| `/stats chat` 或 `/stats here` | 群聊 / 私聊 | 只看当前会话的机器人请求数、成功/失败次数、成功率、平均耗时、输入/输出 Token、活跃人数及调用最多的五位成员 |
| `/summary [条数] [重点]` | 仅群聊 | 默认取最近 50 条，条数限制在 5～100；可省略条数直接指定重点，例如 `/summary 只列待办` |
| `/id` | 群聊 / 私聊 | 获取自己的 `open_id` 与当前会话 `chat_id`（用于配置路由或 MCP 白名单） |
| `/persona` | 群聊 / 私聊 | 查看当前角色 |
| `/persona list` | 群聊 / 私聊 | 列出 `personas/` 下所有可用角色 |
| `/persona <id>` | 群聊 / 私聊 | 临时切换当前用户在当前会话的角色（重启后恢复默认配置） |
| `/deep <问题>` | 群聊 / 私聊 | 仅本次请求切换模型覆盖为 `pro` |
| `/fast <问题>` | 群聊 / 私聊 | 仅本次请求切换模型覆盖为 `flash` |
| `/clear` | 群聊 / 私聊 | 清空当前问答记忆；共享模式下对本群所有成员生效，不删除飞书消息、统计或角色设置 |
| `/bind openai <URL> <模型> [KEY]` | **仅限私聊** | 绑定个人 OpenAI 兼容 AI 链接 |
| `/bind http <URL> [KEY]` | **仅限私聊** | 绑定个人自定义 HTTP AI 链接 |
| `/unbind` | 群聊 / 私聊 | 解除个人 AI 绑定，恢复使用群路由或全局默认 AI |

### 群历史和调用统计的区别

- `@机器人 /summary 80 提取本周发布的结论、负责人和截止日期`：按当前路由调用 AI，沿用收到提示和原地更新。`@机器人 统计一下群里谁发言最多` 等明确的群聊问题自动带上最近最多 40 条消息。开启 `requireMentionInGroup` 时，仍须 @机器人本身。
- 读取范围仅为当前群中机器人有权查看的近期文本和富文本，可能包含未 @ 机器人的发言。排除已删除、空白、本次提问及占位回复，按北京时间从早到晚排列，最多 12,000 字符，优先保留较新的消息。结果只代表这段记录，不代表全天或全群历史。无权限或无内容时直接提示，不让 AI 猜测。
- 共享记忆只保存机器人问答，受 `maxHistoryMessages` 和 `historyTtlMinutes` 限制。拉取的原始记录只用于本次 AI 请求，不追加到问答记忆、统计问题摘要或 MCP 事件列表。
- `/stats chat` 统计的是当前会话向机器人发起的请求，不是群内全部发言；同一批消息计一次，群历史读取失败或无可分析内容计为失败。旧版已有的会话请求数会保留，成功率、耗时、Token 和成员明细从升级后开始计算。

---

## 人格、消息合批与附件下载

### 1. 热发现 Markdown 人格 (`personas/*.md`)
- 内置角色：`default`（通用助手）、`analyst`（分析师）、`xingmiao`（星喵）。
- 在 `personas/` 顶层放入任意 UTF-8 `.md` 文件即可自动发现（无需重启）：文件名去后缀为 `id`，首个 `# 一级标题` 为显示名。
- 自动忽略隐藏文件、`README.md`、子目录、空文件及大于 `64 KiB` 的文件。
- 生效时角色正文会追加在原 `systemPrompt` 之后；如配置的角色文件不存在，自动回退至 `default`。

### 2. 尾部静默合批与过渡提示
- 同一会话同一发送者在 `bot.quietWindowMs`（默认 `1500ms`，设为 `0` 关闭合批）内连续发出的消息会被按换行合并为同一轮输入，最长等待 `bot.maxCollectMs`（默认 `6000ms`），避免拆句触发多次回复。
- 收到消息后，按 `bot.ackMode` 先回复一条过渡提示，待 AI 生成完毕后调用 `im.v1.message.update` **原地刷新**为最终答复（更新失败时自动降级为新回复）：
  - `ai`：优先请求适配器的 `/ack` 或轻量模型生成贴题过渡语（超时自动兜底到预设池）；
  - `preset`：立即从可编辑预设池 + 场景关键词规则中无重复轮换；
  - `off`：关闭过渡提示，直接输出最终回复。

### 3. 聊天文件与图片下载 (`downloads/` & `data/artifacts.json`)
支持三种触发方式自动将聊天附件下载到本机并传给 AI：
1. **群里引用回复（推荐）**：右键任意文件/图片消息点「回复」，输入 `@机器人 帮我分析这个文件`。
2. **近期文件自动回溯**：群里发完文件后 30 分钟内直接 `@机器人` 提及“文件/图片/表格/文档/刚才/分析”等关键词，自动查找并下载该群最近的一条附件消息。
3. **单聊直传**：直接私聊机器人发送文件、图片、音频或视频。

下载过程采用流式校验，单文件上限 **32 MiB**，按 **SHA-256** 去重共用本地文件，并按会话独立保存最近 500 条索引记录到 `data/artifacts.json`（可在控制台查看路径与哈希）。

---

## MCP 接入与工具清单

主服务启动后自动在 **`http://127.0.0.1:3789/mcp`** 提供无状态 JSON 响应模式的 [Streamable HTTP MCP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 接口。

### 1. 创建分权令牌

在控制台 **「4. MCP 访问令牌」** 勾选最小权限并可选填写 `allowedChatIds`，或使用 CLI 创建：

```bash
node bin/fastphide-bot.mjs mcp-create-token --name colleague-agent --scopes read,reply,download,stats --chats oc_xxx
```

> 令牌明文仅在创建时返回一次，服务端只保存 SHA-256 摘要在 `data/mcp-tokens.json`。停用可恢复，撤销永久生效。

### 2. 客户端配置示例

**通用 MCP JSON（Antigravity / Claude Code 等）：**

```json
{
  "mcpServers": {
    "fastphide": {
      "url": "http://127.0.0.1:3789/mcp",
      "headers": {
        "Authorization": "Bearer fp_你的令牌"
      }
    }
  }
}
```

**Codex (`~/.codex/config.toml`)：**

```toml
[mcp_servers.fastphide]
url = "http://127.0.0.1:3789/mcp"
http_headers = { Authorization = "Bearer fp_你的令牌" }
tool_timeout_sec = 60
```

### 3. MCP 工具清单

| 工具名 | 所需 Scope | 参数与说明 |
| --- | --- | --- |
| `list_feishu_chats` | `read` | 可选 `limit`（1–100），列出近期有事件的会话 |
| `get_recent_messages` | `read` | 可选 `chatId`、`after`（游标）、`limit`，按到达顺序读取缓冲消息 |
| `wait_feishu_messages` | `read` | 可选 `chatId`、`after`、`limit`、`timeoutMs`（默认 25000，上限 30000），长轮询等待新消息 |
| `reply_feishu_message` | `reply` | `chatId`、`messageId`、`text`、可选 `idempotencyKey`；强校验目标消息归属该 `chatId` 并通过 `data/receipts.json` 去重 |
| `list_artifacts` | `download` | 可选 `chatId`、`limit`，列出已下载附件的元数据、SHA-256 与本地路径 |
| `list_personas` | `read` | 列出当前 `personas/` 目录下的可用角色 ID 与名称 |
| `get_bot_stats` | `stats` | 读取调用统计；受会话白名单限制的令牌仅能看到白名单会话的近期记录 |

---

## 命令行工具 (CLI)

在项目目录运行（安装到全局 PATH 后可用 `fastphide-bot` 替代 `node bin/fastphide-bot.mjs`）：

```bash
# 查看向导参数，在本地终端配置并校验飞书凭据
node bin/fastphide-bot.mjs setup --help
node bin/fastphide-bot.mjs setup --mode host-inbox --verify-feishu

# 启动飞书长连接主服务 + 控制台 + MCP
node bin/fastphide-bot.mjs start

# 启动本地 Antigravity 单主机会话收件箱适配器
node bin/fastphide-bot.mjs adapter

# 查询正在运行的本地服务状态 / 统计 / 角色列表
node bin/fastphide-bot.mjs status
node bin/fastphide-bot.mjs stats
node bin/fastphide-bot.mjs personas

# 离线管理 MCP 访问令牌（无需先启动主服务）
node bin/fastphide-bot.mjs mcp-create-token --name desktop --scopes read,reply --chats oc_team
node bin/fastphide-bot.mjs mcp-list-tokens
node bin/fastphide-bot.mjs mcp-revoke-token <token-id>

# 检查全部源码模块语法
node bin/fastphide-bot.mjs check
```

---

## 项目结构与配置项

```text
fastphide-bot/
├── bin/
│   └── fastphide-bot.mjs        # 统一 CLI 入口
├── scripts/start-all.ps1         # Windows 后台启动器
├── skills/fastphide-bot-setup/   # 新对话安装技能
├── personas/                    # 热发现 Markdown 角色卡目录
│   ├── default.md
│   ├── analyst.md
│   └── xingmiao.md
├── src/
│   ├── index.mjs                # 飞书 WSClient 主入口、消息路由与指令处理
│   ├── setup.mjs                # 交互向导、非交互配置与可选凭据验证
│   ├── config.mjs               # 配置合并、环境变量覆盖与原子写入
│   ├── ai-client.mjs            # openai-compatible / custom-http / command 适配器
│   ├── batcher.mjs              # 尾部静默合批、有界事件缓冲与持久幂等回执
│   ├── group-history.mjs        # 群历史提问识别、分页读取与按时间格式化
│   ├── attachments.mjs          # 流式下载、32 MiB 限制与 SHA-256 附件索引
│   ├── ack.mjs                  # 多样化收到提示与模型自由发挥过渡语
│   ├── personas.mjs             # Markdown 人格扫描与 prompt 注入
│   ├── stats.mjs                # 持久化统计存储与文本摘要
│   ├── mcp-auth.mjs             # SHA-256 令牌存储、恒时比对与作用域校验
│   ├── mcp-server.mjs           # Streamable HTTP MCP JSON-RPC 2.0 处理器
│   ├── admin-ui.mjs             # 本地 Web 控制台与管理 API
│   ├── storage.mjs              # 原子 JSON 记录读写
│   ├── memory.mjs               # 会话短期记忆与消息去重
│   ├── antigravity-adapter.mjs  # 单主机会话收件箱 HTTP 适配器 (:3790)
│   ├── wait-next-message.mjs    # 主机会话长轮询领任务脚本
│   └── reply-job.mjs            # 主机会话回传回复脚本
├── test/
│   ├── core.test.mjs            # 核心模块离线测试
│   ├── mcp-and-admin.test.mjs   # MCP 协议、权限、控制台与 CLI 离线测试
│   └── setup.test.mjs           # 向导、CLI、凭据验证与令牌离线测试
├── AGENT_INSTALL.md             # 从克隆到飞书回传的操作手册
├── config.example.json          # 配置模板（可安全提交）
├── AGENTS.md                    # 仓库工程与安全规范
└── package.json
```

**常用环境变量覆盖：**
- `FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_DOMAIN`（`feishu` 或 `lark`）
- `HOST` / `PORT`（默认 `127.0.0.1` / `3789`）
- `AI_TYPE` / `AI_ENDPOINT_URL` / `AI_API_KEY` / `AI_MODEL` / `AI_SYSTEM_PROMPT`
- `FASTPHIDE_DATA_DIR`（自定义数据目录，默认 `./data`）

---

## 安全边界与离线测试

- **严禁提交敏感文件**：`config.local.json`、`.env`、`data/`、`downloads/`、`logs/` 均已在 `.gitignore` 中忽略。
- **管理面仅限回环访问**：控制台页面与 `/api/*` 强制校验回环来源、Host 与 Origin，请勿将控制台或 `/api` 暴露到公网；如确需远程接入，仅安全反代 `/mcp` 并开启 HTTPS。
- **令牌与日志脱敏**：MCP 令牌仅落盘 SHA-256 摘要，日志与状态输出不打印明文密钥。
- **开发验证**：

```bash
npm run check   # 语法检查全部 src/、bin/ 和 test/ 模块
npm test        # 全离线单测与集成测试（使用临时目录与模拟处理器，无真实飞书调用）
```
