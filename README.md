# Feishu AI Bridge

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
