# fastphide-bot Workspace Rules

- Runtime: Node.js ESM (`>=20`). Keep runtime dependencies minimal (`@larksuiteoapi/node-sdk` only; use Node.js built-in modules `node:http`, `node:crypto`, `node:fs`, `node:path`, `node:test`, `node:assert`, `fetch` for everything else).
- Security & Secrets:
  - Never commit `config.local.json`, `.env`, `data/`, `downloads/`, or any Feishu `appSecret`, AI `apiKey`, or plaintext MCP tokens.
  - Store MCP Bearer tokens exclusively as SHA-256 hashes in `data/mcp-tokens.json`; return plaintext token only once at creation time.
  - Never log plaintext API keys, Feishu app secrets, or MCP Bearer tokens.
- Architecture:
  - Preserve full pluggability: `defaultAi` and per-user/per-chat `routes` must remain freely swappable (`openai-compatible`, `custom-http`, `command`) without hardcoding any vendor or AI endpoint.
  - Preserve single-conversation host inbox mode in `src/antigravity-adapter.mjs` alongside `src/wait-next-message.mjs` and `src/reply-job.mjs`.
  - Keep Feishu group mention safety: when `requireMentionInGroup` is true, only respond when the bot itself is mentioned.
- Verification:
  - Run `npm run check` and `npm test` after every change; all tests must run offline without calling live Feishu or external AI endpoints.
