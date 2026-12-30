# FastPhide Bot · 飞书 AI 桥接服务

基于飞书开放平台 **WebSocket 长连接**的群聊机器人桥接服务，支持自由替换任意 AI 接口链接，并支持按同事（`open_id`）或按群（`chat_id`）绑定不同的 AI 后端。

## 核心能力

- **长连接实时监听**：无需公网 IP、无需域名、无需内网穿透，本地运行即可持续接收 `@机器人` 和单聊消息。
- **可自由替换 AI 链接**：不写死任何 AI 厂商，内置三种协议适配器：
  - `openai-compatible`：兼容 OpenAI / DeepSeek / Gemini OpenAI 兼容层 / Ollama / OneAPI / NewAPI / LiteLLM 等。
  - `custom-http`：转发标准 JSON 到任意自定义 HTTP POST 接口，自动提取 `reply` / `text` / `answer` / `content` / `output` 或纯文本。
  - `command`：调用任意本地 CLI 脚本或 Agent（stdin 输入、stdout 输出）。
- **开放给同事自助使用**：
  - **可视化配置面板**：启动后访问 `http://127.0.0.1:3789`，支持修改配置并热生效、测试 AI 链接、管理同事路由、查看实时日志。
  - **私聊自助绑定**：同事直接私聊机器人发送 `/bind openai <AI链接> <模型> [API_KEY]` 或 `/bind http <自定义AI链接>`，即可把自己的 `@机器人` 请求路由到自己的 AI 服务，互不干扰。
  - **独立部署**：也可以把本目录（不含 `config.local.json`）直接发给同事，复制 `config.example.json` 为 `config.local.json` 后填入自己的飞书应用和 AI 链接即可启动。

## 快速启动

需要 Node.js 20 或更高版本。在飞书开放平台启用机器人和事件长连接，订阅 `im.message.receive_v1`，授权接收消息、回复和读取所需资源。将 `config.example.json` 复制为 `config.local.json`，填写自己的飞书凭据，也可通过 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET` 提供。

```bash
npm install
npm start
```

启动后打开浏览器访问：`http://127.0.0.1:3789`

### 可选：接入本地 Antigravity 作为 AI 后端

如果不接外部 API Key，也可以在 Antigravity 环境中启动内置的本地 HTTP 适配器（默认监听 `http://127.0.0.1:3790/chat`）：

```bash
npm run start:antigravity
```

然后在配置面板中选择 **自定义 HTTP AI 链接 (`custom-http`)**，填入 `http://127.0.0.1:3790/chat` 即可。适配器遵循标准 `custom-http` 协议，随时可无缝替换为其他 AI 链接。

## 常用群内 / 私聊指令

- `/persona` 查看当前角色，`/persona list` 列出可选角色，`/persona analyst` 切换角色
- `/stats` 查看调用统计与最近会话
- `/deep <问题>` 与 `/fast <问题>` 分别为本次请求选择 pro 和 flash
- `/help`：查看全部指令
- `/status`：查看当前生效的 AI 路由和链接状态
- `/id`：获取当前用户的 `open_id` 和当前会话的 `chat_id`
- `/clear`：清空当前会话上下文记忆
- `/bind openai <AI链接> <模型名> [API_KEY]`：仅限私聊，绑定个人 OpenAI 兼容 AI
- `/bind http <自定义AI接口URL> [API_KEY]`：仅限私聊，绑定个人自定义 HTTP AI
- `/unbind`：解除个人绑定，恢复使用群默认或全局默认 AI

## 自定义 HTTP 接口约定 (`custom-http`)

服务向你的 URL 发送 `POST` 请求（`Content-Type: application/json`）：

```json
{
  "message": "用户发的内容",
  "prompt": "用户发的内容",
  "text": "用户发的内容",
  "chatId": "oc_xxx",
  "chatType": "group",
  "senderOpenId": "ou_xxx",
  "messageId": "om_xxx",
  "model": "",
  "systemPrompt": "",
  "history": [
    { "role": "user", "content": "..." },
    { "role": "assistant", "content": "..." }
  ]
}
```

你的服务返回纯文本，或任意包含 `reply` / `text` / `answer` / `content` / `output` 字段的 JSON 即可。

## 角色、消息合并与附件

- 在 `personas/` 顶层放入 UTF-8 Markdown，文件名去掉扩展名就是 ID，首个一级标题作为名称。内置 `default`、`analyst`、`xingmiao`。每次使用时重新读取，忽略隐藏文件、README.md、子目录、空文件和超过 64 KiB 的文件。修改后刷新面板即可更新选项。
- 面板可分别设置 `defaultAi.personaId` 与 `routes[].ai.personaId`，缺省均为 `default`。个人路由优先于群路由，最后用默认 AI。飞书 `/persona` 只覆盖当前用户在当前会话中的选择，重启后恢复配置。找不到角色时回退到 default。角色正文追加在原 systemPrompt 后，命令后端仍从 stdin 收到原消息，可从环境变量 `FEISHU_MESSAGE_JSON` 读取 personaId、systemPrompt。
- `bot.requireMentionInGroup` 开启时，只有确认 @ 机器人自身的群消息会被处理。连续来自同一会话和发送者的消息按换行合并，最后一条收到回复。每条新消息重置 `bot.quietWindowMs`（默认 1500 毫秒，0 立即处理），从首条起最多等待 `bot.maxCollectMs`（默认 6000 毫秒）。切换发送者、模型或发指令会结束当前批次。每批保留引用和附件，发送一次收到提示并记录一次 AI 调用。提示模式为 ai、preset 或 off。
- 附件流式下载至 `downloads/`，单文件上限 32 MiB。相同 SHA-256 共用本地文件，每个会话单独保存最近来源。面板列出文件、哈希与路径。索引 `data/artifacts.json` 最多 500 条，淘汰索引不会删除本地文件。HTTP 后端会收到 quotedText 与 attachments 元数据，远端服务需另有文件访问能力。
- 单主机会话收件箱沿用 `npm run start:antigravity`。主机会话运行 `node src/wait-next-message.mjs` 领取任务，处理后运行 `node src/reply-job.mjs <jobId> "<回复>"`，也支持 `@文件路径`。适配器的 /ack 与 /chat 保持独立。

## MCP 客户端

服务随主程序启动。默认地址为 `http://127.0.0.1:3789/mcp`。本机管理面板可以读取配置凭据和执行本地命令，请保持回环监听，不要将面板或 /api 反向代理到公网。管理接口只接受本机连接。如需远程接入，只转发 /mcp 并保护传输安全。

在「MCP 访问令牌」选择最小权限，按需填写允许的 chat_id，创建后立即复制连接配置。令牌仅在创建响应中提供一次，关闭后无法恢复。只向受信任的客户端提供配置，勿提交或记录令牌。停用可恢复，撤销永久生效。CLI 与面板共用 `data/mcp-tokens.json`，只保存 SHA-256 摘要和授权信息。

使用 [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 的无状态 JSON 响应模式。每次 POST 发送一条 JSON-RPC 2.0 消息，带 `Authorization: Bearer <令牌>`、`Content-Type: application/json` 及 `Accept: application/json, text/event-stream`。先 initialize，再 notifications/initialized（返回 202），然后 tools/list、tools/call。令牌缺失、无效、停用或撤销返回 HTTP 401。权限或会话不匹配返回 JSON-RPC 错误 -32003。

| 工具 | 所需权限 | 参数与返回 |
| --- | --- | --- |
| list_feishu_chats | read | 可选 limit，返回近期会话 |
| get_recent_messages | read | 可选 chatId、after、limit，按到达顺序返回消息 |
| wait_feishu_messages | read | 同上，timeoutMs 默认 25000，最大 30000。省略 after 等待新消息 |
| reply_feishu_message | reply | chatId、messageId、text，可选 idempotencyKey。只能回复近期记录中属于该会话的消息 |
| list_artifacts | download | 可选 chatId、limit，返回附件元数据和本地路径 |
| list_personas | read | 返回角色名称和 ID |
| get_bot_stats | stats | 返回统计。限制会话时仅返回允许会话的近期记录与条数 |

消息缓冲区保留最近 100 个会话，每个会话最多 100 条，重启清空。读取结果中最后一条的 cursor 可作为下一次 after；首次可传 0。limit 范围为 1 到 100。空白会话列表表示不限制，非空列表也会过滤未指定 chatId 的查询。回复按令牌、会话、原消息和幂等键去重，未提供键时使用回复正文。最近 500 条成功回执保存在 `data/receipts.json`。MCP 回复与内置 AI 回复独立运行。

## 统一命令行

在项目目录执行，安装到 PATH 后可用 `fastphide-bot` 替代 `node bin/fastphide-bot.mjs`。status 和 stats 查询正在运行的本地服务，令牌管理无需启动服务。默认令牌只有 read 权限。

```bash
node bin/fastphide-bot.mjs start
node bin/fastphide-bot.mjs adapter
node bin/fastphide-bot.mjs status
node bin/fastphide-bot.mjs stats
node bin/fastphide-bot.mjs personas
node bin/fastphide-bot.mjs mcp-create-token --name desktop --scopes read,reply --chats oc_team
node bin/fastphide-bot.mjs mcp-list-tokens
node bin/fastphide-bot.mjs mcp-revoke-token <令牌ID>
node bin/fastphide-bot.mjs check
```

请勿提交 `config.local.json`、`.env`、`data/`、`downloads/` 或任何凭据。运行 `npm run check` 检查 src 与 bin 下每个模块的语法，`npm test` 使用临时目录、模拟的飞书与 AI 处理器及本地随机端口进行离线测试。
