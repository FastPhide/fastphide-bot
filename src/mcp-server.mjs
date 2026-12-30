import { allowsChat } from './mcp-auth.mjs';
import { ReceiptStore } from './batcher.mjs';
import { listArtifacts } from './attachments.mjs';
import { listPersonas } from './personas.mjs';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const string = { type: 'string', minLength: 1 };
const chatId = string;
const limit = { type: 'integer', minimum: 1, maximum: 100 };
const after = { type: 'integer', minimum: 0, description: 'Exclusive event cursor' };

function tool(name, scope, description, properties = {}, required = []) {
  return { name, scope, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const tools = [
  tool('list_feishu_chats', 'read', 'List chats with recent bot-visible events.', { limit }),
  tool('get_recent_messages', 'read', 'Read retained messages in arrival order.', { chatId, after, limit }),
  tool('wait_feishu_messages', 'read', 'Wait for events after a cursor, or new events if omitted.',
    { chatId, after, limit, timeoutMs: { type: 'integer', minimum: 0, maximum: 30000 } }),
  tool('reply_feishu_message', 'reply', 'Reply to a retained message in its original chat.',
    { chatId, messageId: string, text: { ...string, maxLength: 15000 }, idempotencyKey: string },
    ['chatId', 'messageId', 'text']),
  tool('list_artifacts', 'download', 'List downloaded attachment metadata and local paths.', { chatId, limit }),
  tool('list_personas', 'read', 'List available persona IDs and names.'),
  tool('get_bot_stats', 'stats', 'Get bot statistics. Restricted tokens see recent allowed sessions only.'),
];

export async function readJsonBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 2 * 1024 * 1024) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function validArgs({ properties, required }, args) {
  if (!isObject(args) || required.some(key => !Object.hasOwn(args, key))) return false;
  return Object.entries(args).every(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return false;
    const rule = properties[key];
    return rule.type === 'string'
      ? typeof value === 'string' && value.trim().length >= rule.minLength && value.length <= (rule.maxLength ?? 512)
      : Number.isSafeInteger(value) && value >= rule.minimum && value <= (rule.maximum ?? Number.MAX_SAFE_INTEGER);
  });
}

function scopedStats(stats, token) {
  const recentSessions = (stats.recentSessions || []).filter(s => allowsChat(token, s.chatId))
    .map(({ question, error, ...session }) => session);
  if (!token.allowedChatIds.length) return { ...stats, recentSessions };
  return { recentSessions, recentRequests: recentSessions.length };
}

export function createMcpHandler({ tokens, batcher, replyFeishuMessage, getStats, dataDir, personasDir,
  receipts = new ReceiptStore(dataDir) }) {
  async function call(name, args, token, signal) {
    const filter = { ...args, allowedChatIds: token.allowedChatIds };
    switch (name) {
      case 'list_feishu_chats':
        return { chats: batcher.listChats().filter(c => allowsChat(token, c.chatId)).slice(0, args.limit ?? 100) };
      case 'get_recent_messages':
        return { messages: batcher.getRecentMessages(filter) };
      case 'wait_feishu_messages':
        return { messages: await batcher.waitForMessages({ ...filter, signal }) };
      case 'reply_feishu_message': {
        const { chatId, messageId, text, idempotencyKey } = args;
        const identity = [token.id, chatId, messageId, idempotencyKey ? ['key', idempotencyKey] : ['text', text]];
        return receipts.replyOnce(identity, async () => {
          // Never trust the supplied chat ID alone. Check the actual Feishu target.
          if (!batcher.hasMessage(chatId, messageId)) throw new Error('Unknown target');
          return replyFeishuMessage(messageId, text);
        });
      }
      case 'list_artifacts':
        return { artifacts: listArtifacts({ ...filter, dataDir }) };
      case 'list_personas':
        return { personas: listPersonas(personasDir) };
      case 'get_bot_stats':
        return scopedStats(await getStats(), token);
    }
  }

  return async function handleMcp(req, res) {
    let id = null;
    const error = (code, message, status = 200) => sendJson(res, status, { jsonrpc: '2.0', id, error: { code, message } });
    const result = value => sendJson(res, 200, { jsonrpc: '2.0', id, result: value });
    const unauthorized = () => {
      res.setHeader('WWW-Authenticate', 'Bearer realm="fastphide-bot"');
      return error(-32001, 'Unauthorized', 401);
    };
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' });
      return res.end();
    }
    const bearer = req.headers.authorization?.match(/^Bearer +(\S+)$/i)?.[1];
    if (!tokens.verify(bearer)) return unauthorized();
    const version = req.headers['mcp-protocol-version'];
    if (version && !VERSIONS.includes(version)) return error(-32600, 'Unsupported MCP version', 400);
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return error(-32700, 'Parse error', 400);
    }
    // A token can be revoked while a slow request body is still arriving.
    const token = tokens.verify(bearer);
    if (!token) return unauthorized();
    if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' ||
        (body.id !== undefined && !['string', 'number'].includes(typeof body.id))) {
      return error(-32600, 'Invalid Request', 400);
    }
    if (body.id === undefined) {
      if (!body.method.startsWith('notifications/')) return error(-32600, 'Missing request id', 400);
      res.writeHead(202);
      return res.end();
    }
    id = body.id;
    const { method, params = {} } = body;
    if (!isObject(params)) return error(-32602, 'Invalid params');
    if (method === 'initialize') {
      return result({
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'fastphide-bot', version: '1.1.0' },
      });
    }
    if (method === 'ping') return result({});
    if (method === 'tools/list') {
      return result({ tools: tools.filter(t => token.scopes.includes(t.scope)).map(({ scope, ...schema }) => schema) });
    }
    if (method !== 'tools/call') return error(-32601, 'Method not found');
    const spec = tools.find(t => t.name === params.name);
    if (!spec) return error(-32602, 'Unknown tool');
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!token.scopes.includes(spec.scope)) return error(-32003, 'Missing scope: ' + spec.scope);
    if (!validArgs(spec.inputSchema, args)) return error(-32602, 'Invalid tool arguments');
    if (args.chatId && !allowsChat(token, args.chatId)) return error(-32003, 'Chat not allowed');

    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const value = await call(spec.name, args, token, controller.signal);
      if (res.destroyed) return;
      if (spec.name === 'wait_feishu_messages' && !tokens.verify(bearer)) return unauthorized();
      return result({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
    } catch {
      const message = spec.name === 'reply_feishu_message'
        ? 'Reply failed. Check the recent message and chat IDs.' : 'Tool execution failed';
      return result({ isError: true, content: [{ type: 'text', text: message }] });
    }
  };
}
