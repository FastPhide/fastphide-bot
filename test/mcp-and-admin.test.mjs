import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runCli } from '../bin/fastphide-bot.mjs';
import { Script } from 'node:vm';
import { startAdminServer } from '../src/admin-ui.mjs';
import { MessageBatcher } from '../src/batcher.mjs';
import { McpTokenStore, SCOPES } from '../src/mcp-auth.mjs';
import { mergeConfig } from '../src/config.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastphide-http-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('tokens persist only hashes, reject invalid grants and respect changes across store instances', t => {
  const dir = temp(t);
  const store = new McpTokenStore(dir);
  assert.throws(() => store.create({ scopes: ['admin'] }));
  assert.throws(() => store.create({ scopes: [] }));
  assert.throws(() => store.create({ allowedChatIds: [' '] }));
  const { token, id } = store.create({ scopes: ['read'], allowedChatIds: ['c'] });
  const file = fs.readFileSync(path.join(dir, 'mcp-tokens.json'), 'utf8');
  assert.ok(!file.includes(token));
  assert.equal(JSON.parse(file)[0].hash, createHash('sha256').update(token).digest('hex'));
  assert.ok(!('hash' in store.list()[0]));
  const second = new McpTokenStore(dir);
  assert.equal(second.verify(token).id, id);
  store.toggle(id);
  assert.equal(second.verify(token), null);
  second.toggle(id);
  assert.equal(store.verify(token).id, id);
  store.revoke(id);
  assert.equal(second.verify(token), null);
  assert.throws(() => second.toggle(id));
});

async function setup(t) {
  const dataDir = temp(t);
  const batcher = new MessageBatcher();
  const tokens = new McpTokenStore(dataDir);
  const sent = [];
  const logs = [];
  let config = mergeConfig();
  const stats = {
    totalRequests: 10, recentSessions: [{ chatId: 'a', question: 'private' }, { chatId: 'b' }],
    byChat: [{ chatId: 'b', chatType: 'group', requests: 7, success: 6, errors: 1, successRate: '85.7%',
      avgLatencyMs: 125, inputTokens: 10, outputTokens: 15, users: { other: 7 }, uniqueUsers: 1, lastActiveAt: '2026-01-01T00:00:00Z' }],
  };
  const { server, address, url } = await startAdminServer({
    port: 0, dataDir, batcher, tokens,
    getConfig: () => config, updateConfig: next => (config = mergeConfig(next)),
    getStatus: () => ({ wsReady: true }), getStats: () => stats, getLogs: () => logs,
    addLog: (level, message) => logs.push({ level, message }),
    testAi: async ai => ({ reply: ai.personaId, meta: { prompt: ai.systemPrompt } }),
    replyFeishuMessage: async (id, text) => { sent.push({ id, text }); return 'reply-id'; },
  });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  assert.ok(address.port > 0);
  for (const chatId of ['a', 'b']) batcher.push({ chatId, messageId: 'm' + chatId, text: chatId });
  fs.writeFileSync(path.join(dataDir, 'artifacts.json'), JSON.stringify([{ chatId: 'a' }, { chatId: 'b' }]));
  async function request(route, body, headers = {}) {
    const response = await fetch(url + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const raw = await response.text();
    return { status: response.status, data: raw ? JSON.parse(raw) : null };
  }
  function rpc(token, method, params = {}, id = 1) {
    return request('/mcp', { jsonrpc: '2.0', method, params, id: id === null ? undefined : id },
      token ? { Authorization: 'Bearer ' + token } : {});
  }
  const call = async (token, name, args = {}) => (await rpc(token, 'tools/call', { name, arguments: args })).data;
  return { url, request, rpc, call, tokens, batcher, sent, logs };
}

test('admin UI, config, logs, stats, injected AI test, hot persona list, artifact filters and origin guard', async t => {
  const { url, request } = await setup(t);
  const html = await (await fetch(url)).text();
  new Script(html.match(/<script>([\s\S]+)<\/script>/)[1]);
  for (const id of ['personaId', 'copySnippet', 'tokensBody', 'artifactsBody', 'chatStatsBody', 'routePriority',
    'groupSharedMemory', 'enableGroupHistorySummary']) assert.ok(html.includes('id="' + id + '"'));
  assert.match(html, /群路由优先/);
  assert.match(html, /个人路由优先/);
  const config = (await request('/api/config')).data.config;
  assert.equal(config.bot.routePriority, 'chat-first');
  config.defaultAi.personaId = 'analyst';
  config.bot.quietWindowMs = 0;
  config.bot.routePriority = 'user-first';
  config.bot.groupSharedMemory = false;
  config.bot.enableGroupHistorySummary = false;
  assert.equal((await request('/api/config', config)).data.config.bot.quietWindowMs, 0);
  const saved = (await request('/api/config')).data.config;
  assert.equal(saved.defaultAi.personaId, 'analyst');
  assert.deepEqual(saved.bot, config.bot);
  assert.equal((await request('/api/config', { bot: { routePriority: 'invalid' } })).status, 400);
  const stats = (await request('/api/stats')).data.stats;
  assert.equal(stats.totalRequests, 10);
  assert.equal(stats.byChat[0].uniqueUsers, 1);
  assert.equal((await request('/api/logs')).data.status.wsReady, true);
  assert.equal((await request('/api/test-ai', { ai: config.defaultAi })).data.reply, 'analyst');
  assert.ok((await request('/api/personas')).data.personas.some(p => p.id === 'xingmiao'));
  assert.deepEqual((await request('/api/artifacts?chatId=b')).data.artifacts, [{ chatId: 'b' }]);
  assert.equal((await request('/api/mcp-tokens', {}, { Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await request('/missing')).status, 404);
});

test('HTTP auth applies to every POST, revocation is permanent, creation is the only plaintext response', async t => {
  const { rpc, request, logs } = await setup(t);
  for (const method of ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']) {
    assert.equal((await rpc('', method)).status, 401);
    assert.equal((await rpc('invalid', method)).status, 401);
  }
  const issued = await request('/api/mcp-tokens', { name: 'client', scopes: ['read'] });
  assert.equal(issued.status, 201);
  const { token, id } = issued.data;
  const list = (await request('/api/mcp-tokens')).data.tokens;
  assert.equal(list[0].id, id);
  assert.ok(!JSON.stringify({ logs, list }).includes(token));
  assert.ok(!('hash' in list[0]));
  const endpoint = '/api/mcp-tokens/' + id;
  assert.equal((await request(endpoint + '/toggle', {})).data.enabled, false);
  assert.equal((await rpc(token, 'tools/list')).status, 401);
  await request(endpoint + '/toggle', {});
  assert.equal((await rpc(token, 'tools/list')).status, 200);
  assert.ok((await request(endpoint + '/revoke', {})).data.revokedAt);
  assert.equal((await rpc(token, 'tools/call')).status, 401);
  assert.equal((await request(endpoint + '/toggle', {})).status, 400);
});

test('JSON-RPC negotiation, notification, schema discovery and invalid requests', async t => {
  const { rpc, tokens, request, call } = await setup(t);
  const { token } = tokens.create({ scopes: SCOPES });
  const headers = { Authorization: 'Bearer ' + token };
  const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18' }, 0);
  assert.equal(init.data.id, 0);
  assert.equal(init.data.result.protocolVersion, '2025-06-18');
  assert.deepEqual(await rpc(token, 'notifications/initialized', {}, null), { status: 202, data: null });
  assert.equal((await rpc(token, 'tools/list')).data.result.tools.length, 7);
  assert.equal((await rpc(token, 'no/method')).data.error.code, -32601);
  assert.equal((await request('/mcp', '{', headers)).data.error.code, -32700);
  assert.equal((await request('/mcp', [], headers)).data.error.code, -32600);
  assert.equal((await request('/mcp')).status, 405);
  assert.equal((await request('/mcp', {}, { ...headers, Origin: 'null' })).status, 403);
  assert.equal((await request('/mcp', {}, { ...headers, 'MCP-Protocol-Version': 'bad' })).status, 400);
  assert.equal((await call(token, 'unknown')).error.code, -32602);
  assert.equal((await call(token, 'reply_feishu_message', { chatId: 'a' })).error.code, -32602);
  assert.equal((await call(token, 'get_recent_messages', { limit: 0 })).error.code, -32602);
  assert.equal((await call(token, 'wait_feishu_messages', { allowedChatIds: [] })).error.code, -32602);
});

test('all seven tools work, scope list and calls agree, allowlist filters unscoped queries and binds reply targets', async t => {
  const { rpc, tokens, call, sent } = await setup(t);
  const read = tokens.create().token;
  const restricted = tokens.create({ scopes: SCOPES, allowedChatIds: ['a'] }).token;
  const stats = tokens.create({ scopes: ['stats'] }).token;
  assert.equal((await rpc(read, 'tools/list')).data.result.tools.length, 4);
  for (const name of ['get_bot_stats', 'list_artifacts', 'reply_feishu_message']) {
    assert.equal((await call(read, name)).error.code, -32003);
  }
  assert.equal((await call(stats, 'list_personas')).error.code, -32003);
  for (const name of ['get_recent_messages', 'wait_feishu_messages', 'list_artifacts']) {
    assert.equal((await call(restricted, name, { chatId: 'b' })).error.code, -32003);
  }
  const run = async (name, args) => {
    const { result } = await call(restricted, name, args);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  };
  assert.deepEqual((await run('list_feishu_chats')).chats.map(c => c.chatId), ['a']);
  assert.deepEqual((await run('get_recent_messages')).messages.map(m => m.text), ['a']);
  assert.deepEqual((await run('wait_feishu_messages', { after: 0 })).messages.map(m => m.text), ['a']);
  assert.deepEqual((await run('list_artifacts')).artifacts, [{ chatId: 'a' }]);
  assert.ok((await run('list_personas')).personas.some(p => p.id === 'default'));
  assert.deepEqual((await run('get_bot_stats')), { recentRequests: 1, recentSessions: [{ chatId: 'a' }] });
  const unrestricted = (await call(stats, 'get_bot_stats')).result.structuredContent;
  assert.equal(unrestricted.totalRequests, 10);
  assert.deepEqual(unrestricted.byChat[0].users, { other: 7 });
  const args = { chatId: 'a', messageId: 'mb', text: 'hello', idempotencyKey: 'job' };
  assert.equal((await call(restricted, 'reply_feishu_message', args)).result.isError, true);
  assert.equal((await call(restricted, 'reply_feishu_message', { ...args, chatId: 'b' })).error.code, -32003);
  args.messageId = 'ma';
  assert.equal((await run('reply_feishu_message', args)).duplicate, false);
  assert.equal((await run('reply_feishu_message', args)).duplicate, true);
  assert.deepEqual(sent, [{ id: 'ma', text: 'hello' }]);
});

test('long-poll checks revocation before returning new events', async t => {
  const { tokens, rpc, batcher } = await setup(t);
  const issued = tokens.create();
  const waiting = rpc(issued.token, 'tools/call', { name: 'wait_feishu_messages', arguments: { timeoutMs: 2000 } });
  for (let i = 0; i < 100 && !batcher.waiters.size; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(batcher.waiters.size, 1);
  tokens.revoke(issued.id);
  batcher.push({ chatId: 'a', messageId: 'm2', text: 'late' });
  assert.equal((await waiting).status, 401);
});

test('CLI reads local status, stats and personas and manages the same temporary token store', async t => {
  const { url, tokens: store } = await setup(t);
  const getConfig = () => ({ server: { host: '127.0.0.1', port: new URL(url).port } });
  const cli = (...args) => runCli(args, { getConfig, store });
  assert.equal((await cli('status')).wsReady, true);
  assert.equal((await cli('stats')).totalRequests, 10);
  assert.ok((await cli('personas')).some(p => p.id === 'analyst'));
  const { token, id } = await cli('mcp-create-token', '--name', 'local', '--scopes', 'read,reply', '--chats', 'a,b');
  assert.deepEqual(store.verify(token).allowedChatIds, ['a', 'b']);
  assert.ok(!('token' in (await cli('mcp-list-tokens'))[0]));
  await cli('mcp-revoke-token', id);
  assert.equal(store.verify(token), null);
});
