import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { mergeConfig, resolveAiProfile } from '../src/config.mjs';
import { applyPersona, listPersonas } from '../src/personas.mjs';
import { MessageBatcher, ReceiptStore } from '../src/batcher.mjs';
import { collectMessageAttachments, downloadSingleResource, listArtifacts, MAX_ATTACHMENT_BYTES } from '../src/attachments.mjs';
import { createMessageProcessor } from '../src/index.mjs';
import { fetchRecentGroupMessages, isGroupHistoryQuestion } from '../src/group-history.mjs';
import { StatsStore } from '../src/stats.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastphide-core-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return { dataDir: dir, downloadsDir: path.join(dir, 'downloads') };
}

test('personas discover changes, skip hidden, nested, README, invalid UTF-8 and oversized files', t => {
  const { dataDir: dir } = temp(t);
  const write = (name, body) => fs.writeFileSync(path.join(dir, name), body);
  write('default.md', '# 通用\n内容');
  write('README.md', 'no');
  write('.hidden.md', 'no');
  write('broken.md', Buffer.from([0xff]));
  write('large.md', 'a'.repeat(65537));
  write('edge.md', 'a'.repeat(65536));
  fs.mkdirSync(path.join(dir, 'nested'));
  write('nested/test.md', 'no');
  assert.deepEqual(listPersonas(dir).map(p => p.id), ['default', 'edge']);
  write('新角色.md', '# 标题\nfirst');
  const ai = { personaId: '新角色', systemPrompt: 'base' };
  assert.equal(applyPersona(ai, dir).systemPrompt, 'base\n\n# 标题\nfirst');
  write('新角色.md', 'second');
  assert.equal(applyPersona(ai, dir).systemPrompt, 'base\n\nsecond');
  assert.equal(ai.systemPrompt, 'base');
  fs.unlinkSync(path.join(dir, '新角色.md'));
  assert.equal(applyPersona(ai, dir).personaId, 'default');
  assert.equal(applyPersona({ personaId: '../no' }, dir).personaId, 'default');
  for (const id of ['analyst', 'default', 'xingmiao']) assert.ok(listPersonas().some(p => p.id === id));
});

test('routing defaults to chat first, supports user first and skips disabled routes in either mode', () => {
  const config = mergeConfig({ routes: [
    { matchType: 'chat', matchValue: 'c', enabled: false },
    { matchType: 'chat', matchValue: 'c', ai: { type: 'custom-http', personaId: 'analyst' } },
    { matchValue: 'u', enabled: false },
    { matchValue: 'u', ai: { type: 'command', commandArgs: ['file'], personaId: 'xingmiao' } },
  ] });
  assert.equal(config.bot.quietWindowMs, 1500);
  assert.equal(config.bot.maxCollectMs, 6000);
  assert.equal(config.bot.routePriority, 'chat-first');
  assert.equal(config.bot.groupSharedMemory, true);
  assert.equal(config.bot.enableGroupHistorySummary, true);
  assert.throws(() => mergeConfig({ bot: { routePriority: 'first' } }), /bot\.routePriority/);
  assert.equal(mergeConfig({ bot: { quietWindowMs: 0 } }).bot.quietWindowMs, 0);
  assert.throws(() => mergeConfig({ bot: { quietWindowMs: -1 } }));
  const resolve = (chatId, senderOpenId) => resolveAiProfile(config, { chatId, senderOpenId }).ai;
  assert.equal(resolve('c', 'u').type, 'custom-http');
  assert.equal(resolve('other', 'u').type, 'command');
  config.routes[1].enabled = false;
  assert.equal(resolve('c', 'u').type, 'command');
  assert.equal(resolve('c', 'other'), config.defaultAi);
  config.routes[1].enabled = true;
  config.bot = mergeConfig({ bot: { routePriority: 'user-first' } }).bot;
  assert.equal(resolve('c', 'u').type, 'command');
  assert.deepEqual(resolve('c', 'u').commandArgs, ['file']);
  assert.equal(resolve('c', 'u').personaId, 'xingmiao');
  assert.equal(resolve('c', 'other').type, 'custom-http');
  assert.equal(resolve('c', 'other').personaId, 'analyst');
  assert.equal(resolve('other', 'other').personaId, 'default');
  assert.equal(resolve('other', 'other').type, 'openai-compatible');
});

const event = (text, chatId = 'c', senderOpenId = 'u') => ({ chatId, senderOpenId, text, messageId: 'm' + text });

function historyItem(messageId, text, extra = {}) {
  return {
    message_id: messageId, msg_type: 'text', create_time: '1704067200000',
    sender: { id: 'ou_member123456', sender_type: 'user' }, body: { content: JSON.stringify({ text }) }, ...extra,
  };
}

test('group history follows Feishu cursors, filters messages, redacts tokens and formats oldest first', async () => {
  const params = [];
  const pages = [
    { has_more: true, page_token: 'next', items: [
      historyItem('cmd', 'exclude me'), historyItem('gone', 'deleted', { deleted: true }),
      historyItem('empty', '  '), historyItem('elsewhere', 'other chat', { chat_id: 'b' }),
      historyItem('credential', '@_user_1 /bind http https://example.invalid private'),
      historyItem('new', 'latest fp_' + 'a'.repeat(43)),
    ] },
    { items: [historyItem('new', 'duplicate'), historyItem('old', '', {
      msg_type: 'post', sender: { id: 'cli_abcdef', sender_type: 'app' },
      body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: 'earlier' }]] } }) },
    })] },
  ];
  const list = async request => { params.push(request.params); return { data: pages.shift() }; };
  const result = await fetchRecentGroupMessages({ im: { v1: { message: { list } } } }, 'a', { excludeMessageId: 'cmd' });
  assert.deepEqual(params[0], { container_id_type: 'chat', container_id: 'a', page_size: 50, sort_type: 'ByCreateTimeDesc' });
  assert.equal(params[1].page_token, 'next');
  assert.equal(result.error, null);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.messages.map(row => row.messageId), ['old', 'new']);
  assert.match(result.formatted, /2024-01-01 08:00:00\] \[app:abcdef\] earlier\n.*\[user:123456\] latest \[已隐藏\]$/);
  assert.doesNotMatch(JSON.stringify(result), /member|private|fp_|duplicate|other chat|exclude me|deleted/);
});

test('group history bounds page size, message count, repeat cursors and prompt size; failures expose no SDK details', async () => {
  const fetchHistory = (list, options) => fetchRecentGroupMessages({ im: { v1: { message: { list } } } }, 'a', options);
  const sizes = [];
  const full = await fetchHistory(async ({ params }) => {
    const offset = sizes.length * 50;
    sizes.push(params.page_size);
    return { data: { items: Array.from({ length: 50 }, (_, index) => historyItem(String(100 - offset - index), 'note')),
      has_more: true, page_token: String(offset) } };
  }, { limit: 300 });
  assert.deepEqual(sizes, [50, 50]);
  assert.equal(full.messages.length, 100);
  assert.equal(full.messages[0].messageId, '1');
  assert.equal(full.truncated, true);
  let calls = 0;
  const repeated = await fetchHistory(async () => {
    calls++;
    return { data: { items: [], has_more: true, page_token: 'stuck' } };
  });
  assert.equal(calls, 2);
  assert.equal(repeated.truncated, true);
  const capped = await fetchHistory(async () => ({ data: { items: [historyItem('1', 'latest'.repeat(50)), historyItem('2', 'old')] } }), { maxChars: 55 });
  assert.ok(capped.formatted.length <= 55);
  assert.match(capped.formatted, /latest/);
  assert.equal(capped.truncated, true);
  for (const list of [async () => ({ code: 99991672, msg: 'private' }), async () => { throw new Error('private'); }]) {
    const failed = await fetchHistory(list);
    assert.deepEqual(failed.messages, []);
    assert.equal(failed.formatted, '');
    assert.match(failed.error, /授权/);
    assert.doesNotMatch(failed.error, /private/);
  }
});

test('history detection requires both a chat subject and a summary or counting intent', () => {
  for (const text of ['统计今天群里谁发言最多', '帮我总结一下聊天记录', '本群最近聊了什么？', 'Summarize this group chat',
    '刚才大家都聊了些什么', '总结最近 20 条消息', '谁在群里发言最活跃？', 'What did we discuss in this chat?']) {
    assert.ok(isGroupHistoryQuestion(text), text);
  }
  for (const text of ['帮我分析这个表格', '总结报告', '群里有人吗', 'count apples', '分析本群最新上传的表格', '帮我总结一下群里的这个文件']) {
    assert.ok(!isGroupHistoryQuestion(text), text);
  }
});

test('chat stats persist separate outcomes, token counts and member activity; legacy counts do not bias rates', t => {
  const { dataDir } = temp(t);
  fs.writeFileSync(path.join(dataDir, 'stats.json'), JSON.stringify({ byChat: { legacy: { requests: 12, chatType: 'group' } } }));
  const stats = new StatsStore(dataDir);
  const base = { chatId: 'team', chatType: 'group', senderOpenId: 'ou_first1', ok: true, latencyMs: 120 };
  stats.record({ ...base, inputTokens: 6, outputTokens: 12 });
  stats.record({ ...base, ok: false, latencyMs: 240 });
  stats.record({ ...base, senderOpenId: 'ou_second', inputTokens: 3, outputTokens: 9 });
  stats.record({ ...base, chatId: 'other', senderOpenId: 'ou_hidden', inputTokens: 900 });
  stats.record({ ...base, chatId: 'legacy' });
  const restored = new StatsStore(dataDir);
  const { byChat, totalRequests, totalInputTokens } = restored.getSummary();
  assert.equal(totalRequests, 5);
  assert.equal(totalInputTokens, 909);
  const team = byChat.find(chat => chat.chatId === 'team');
  assert.ok(Date.parse(team.lastActiveAt));
  assert.deepEqual(team, {
    chatId: 'team', chatType: 'group', requests: 3, success: 2, errors: 1, successRate: '66.7%',
    totalLatencyMs: 480, avgLatencyMs: 160, inputTokens: 9, outputTokens: 21,
    users: { ou_first1: 2, ou_second: 1 }, uniqueUsers: 2, lastActiveAt: team.lastActiveAt,
  });
  const report = restored.formatChatReport('team');
  assert.match(report, /66\.7%/);
  assert.match(report, /160 ms/);
  assert.match(report, /输入 9 \/ 输出 21/);
  assert.match(report, /活跃成员：2 人/);
  assert.match(report, /\[user:first1\] 2 次/);
  assert.doesNotMatch(report, /hidden|900/);
  assert.match(restored.formatChatReport('unknown'), /暂无/);
  const legacy = byChat.find(chat => chat.chatId === 'legacy');
  assert.equal(legacy.requests, 13);
  assert.equal(legacy.avgLatencyMs, 120);
  assert.equal(legacy.successRate, '100.0%');
  assert.match(restored.formatChatReport('legacy'), /升级前/);
});

test('tail timer resets, preserves order and targets the last message', async () => {
  const calls = [];
  const batcher = new MessageBatcher({ quietWindowMs: 80, onBatch: b => calls.push(b) });
  batcher.push(event('one'));
  await delay(50);
  batcher.push(event('two'));
  await delay(45);
  assert.equal(calls.length, 0);
  await delay(65);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, 'one\ntwo');
  assert.equal(calls[0].messageId, 'mtwo');
  assert.equal(calls[0].items.length, 2);
});

test('maxCollectMs forces a flush, interleaved senders split bursts and zero dispatches immediately', async () => {
  const calls = [];
  const batcher = new MessageBatcher({ quietWindowMs: 1000, maxCollectMs: 30, onBatch: b => calls.push(b.text) });
  batcher.push(event('1'));
  batcher.push(event('2', 'other'));
  batcher.push(event('3', 'c', 'other'));
  assert.deepEqual(calls, ['1']);
  await delay(70);
  assert.deepEqual(calls.sort(), ['1', '2', '3']);
  batcher.push(event('4'), { quietWindowMs: 0 });
  assert.equal(calls.at(-1), '4');
});

test('bounded chat history, cursor pagination, scoped long-poll, timeout and cancel cleanup', async () => {
  const b = new MessageBatcher({ perChatLimit: 2, maxChats: 2 });
  for (const n of ['1', '2', '3']) b.push(event(n));
  assert.deepEqual(b.getRecentMessages({ chatId: 'c' }).map(x => x.text), ['2', '3']);
  const after = b.getRecentMessages()[0].cursor;
  assert.equal((await b.waitForMessages({ after, limit: 1 }))[0].text, '3');
  const waiting = b.waitForMessages({ allowedChatIds: ['c'], timeoutMs: 500 });
  b.push(event('outside', 'other'));
  b.push(event('visible'));
  assert.deepEqual((await waiting).map(x => x.text), ['visible']);
  b.push(event('last', 'last'));
  assert.deepEqual(b.listChats().map(c => c.chatId), ['last', 'c']);
  assert.deepEqual(await b.waitForMessages({ timeoutMs: 5 }), []);
  const controller = new AbortController();
  const cancel = b.waitForMessages({ signal: controller.signal });
  controller.abort();
  assert.deepEqual(await cancel, []);
  assert.equal(b.waiters.size, 0);
});

test('receipts collapse concurrent sends, survive restart, retry failures and evict beyond 500', async t => {
  const { dataDir } = temp(t);
  const file = path.join(dataDir, 'receipts.json');
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 500 }, (_, key) => ({ key }))));
  const store = new ReceiptStore(dataDir);
  let sent = 0;
  const send = async () => 'r' + (++sent);
  const results = await Promise.all([store.replyOnce('key', send), store.replyOnce('key', send)]);
  assert.deepEqual(results.map(x => x.duplicate), [false, true]);
  assert.equal((await new ReceiptStore(dataDir).replyOnce('key', send)).messageId, 'r1');
  assert.equal(sent, 1);
  await assert.rejects(store.replyOnce('retry', async () => { throw new Error('offline'); }));
  assert.equal((await store.replyOnce('retry', send)).messageId, 'r2');
  assert.equal(JSON.parse(fs.readFileSync(file)).length, 500);
});

const desc = { fileName: '../one.png', fileKey: 'k', resourceType: 'image', messageId: 'm' };
function mockClient(response) {
  return { im: { v1: { messageResource: { get: async () => response } } } };
}

test('stream and writeFile downloads share one SHA-256 file, keep scoped metadata and bound cache index', async t => {
  const dirs = temp(t);
  const file = path.join(dirs.dataDir, 'artifacts.json');
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 500 }, (_, n) => ({ chatId: 'seed', n }))));
  const client = mockClient({ getReadableStream: () => Readable.from(['ab', 'c']), headers: { 'content-type': 'image/jpeg' } });
  const a = await downloadSingleResource(client, desc, { ...dirs, chatId: 'a' });
  const fallback = mockClient({ writeFile: async p => fs.writeFileSync(p, 'abc') });
  const b = await downloadSingleResource(fallback, { ...desc, fileName: 'two.png' }, { ...dirs, chatId: 'b' });
  await downloadSingleResource(client, desc, { ...dirs, chatId: 'a' });
  assert.equal(a.sha256, createHash('sha256').update('abc').digest('hex'));
  assert.equal(a.localPath, b.localPath);
  assert.match(a.fileName, /\.jpg$/);
  assert.equal(a.sizeBytes, 3);
  assert.equal(fs.readFileSync(a.localPath, 'utf8'), 'abc');
  assert.equal(fs.readdirSync(dirs.downloadsDir).length, 1);
  assert.equal(listArtifacts({ ...dirs, limit: 500 }).length, 500);
  assert.deepEqual(listArtifacts({ ...dirs, chatId: 'b' }), [b]);
  assert.equal(listArtifacts({ ...dirs, chatId: 'a' }).length, 1);
  assert.equal(listArtifacts({ ...dirs, limit: 1 })[0].chatId, 'a');
});

test('32 MiB guard checks declared size, actual chunks and fallback, cleaning partial files', async t => {
  const dirs = temp(t);
  assert.equal(MAX_ATTACHMENT_BYTES, 33554432);
  const chunk = Buffer.alloc(1024 * 1024);
  for (const res of [
    { headers: { 'content-length': MAX_ATTACHMENT_BYTES + 1 } },
    { getReadableStream: () => Readable.from([...Array(32).fill(chunk), 'x']) },
    { writeFile: async p => { fs.writeFileSync(p, ''); fs.truncateSync(p, MAX_ATTACHMENT_BYTES + 1); } },
  ]) {
    await assert.rejects(downloadSingleResource(mockClient(res), desc, dirs), /32 MiB/);
    assert.deepEqual(fs.readdirSync(dirs.downloadsDir), []);
    assert.deepEqual(listArtifacts(dirs), []);
  }
});

test('quoted post and recent file lookup preserve attachment source and quoted text', async t => {
  const dirs = temp(t);
  const client = mockClient({ getReadableStream: () => Readable.from(['text']) });
  const message = { message_id: 'm', chat_id: 'c', message_type: 'text', parent_id: 'p' };
  const item = { message_id: 'p', msg_type: 'post', body: { content: JSON.stringify({
    content: [[{ tag: 'text', text: 'quote' }, { tag: 'img', image_key: 'img' }]],
  }) } };
  client.im.v1.message = { get: async () => ({ data: { items: [item] } }), list: async () => ({ data: { items: [item] } }) };
  const quoted = await collectMessageAttachments({ ...dirs, client, message });
  assert.equal(quoted.quotedText, 'quote');
  assert.equal(quoted.attachments[0].source, 'quoted-message');
  delete message.parent_id;
  const recent = await collectMessageAttachments({ ...dirs, client, message, cleanText: '附件' });
  assert.equal(recent.attachments[0].source, 'recent-chat-file');
});

test('mocked Feishu flow guards mentions, skips commands in MCP, scopes persona and keeps ack, history, stats and modes', async t => {
  const sent = [], updates = [], calls = [], records = [], logs = [];
  const state = { botOpenId: '' };
  const config = mergeConfig({ bot: { quietWindowMs: 0, ackMode: 'preset', ackTemplates: ['收到'] },
    defaultAi: { endpointUrl: 'mock', type: 'custom-http' } });
  const client = { im: { v1: { message: {
    reply: async ({ data }) => { sent.push(JSON.parse(data.content).text); return { data: { message_id: 'ack' } }; },
    update: async req => updates.push(req),
  } } } };
  const bot = createMessageProcessor({
    ...temp(t), config, client, state, addLog: (_, text) => logs.push(text),
    stats: { record: r => records.push(r), formatTextReport: () => 'report' },
    generate: async (ai, ctx) => { calls.push({ ai, ctx }); return { reply: 'result', meta: { inputTokens: 4 } }; },
  });
  let n = 0;
  const receive = (text, mention = 'bot', user = 'u', messageId = String(++n)) => bot.processIncomingMessage({
    message: { chat_type: 'group', chat_id: 'c', message_type: 'text', message_id: messageId,
      content: JSON.stringify({ text }), mentions: [{ id: { open_id: mention } }] },
    sender: { sender_id: { open_id: user } },
  });
  await receive('unknown bot');
  state.botOpenId = 'bot';
  await receive('wrong', 'other');
  await receive('/bind http https://example.invalid secret-value');
  await receive('/persona list');
  assert.match(sent.at(-1), /analyst/);
  await receive('/persona analyst');
  await receive('/persona');
  assert.match(sent.at(-1), /analyst/);
  for (const cmd of ['/help', '/status', '/stats', '/id']) await receive(cmd);
  assert.equal(bot.batcher.listChats().length, 0);
  assert.doesNotMatch(logs.join(''), /secret-value/);
  await receive('/deep first', 'bot', 'u', 'same');
  await receive('/deep first', 'bot', 'u', 'same');
  await receive('/fast next');
  await receive('/clear');
  await receive('after');
  await receive('another', 'bot', 'v');
  assert.equal(calls.length, 4);
  assert.equal(calls[0].ai.personaId, 'analyst');
  assert.equal(calls[0].ctx.modelOverride, 'pro');
  assert.equal(calls[1].ctx.modelOverride, 'flash');
  assert.equal(calls[1].ctx.history.length, 2);
  assert.equal(calls[2].ctx.history.length, 0);
  assert.equal(calls[3].ai.personaId, 'default');
  assert.deepEqual(calls[3].ctx.history, [
    { role: 'user', content: '[user:u] after' }, { role: 'assistant', content: 'result' },
  ]);
  assert.equal(sent.at(-1), '收到');
  assert.equal(updates.length, 4);
  assert.equal(records[0].inputTokens, 4);
  assert.equal(bot.batcher.getRecentMessages().length, 4);
});

function groupHarness(t, { settings, list, routes } = {}) {
  const dirs = temp(t);
  const stats = new StatsStore(dirs.dataDir);
  const replies = [], updates = [], calls = [], requests = [], logs = [];
  const client = { im: { v1: { message: {
    reply: async ({ path, data }) => {
      replies.push({ target: path.message_id, text: JSON.parse(data.content).text });
      return { data: { message_id: 'reply-' + path.message_id } };
    },
    update: async ({ path, data }) => updates.push({ target: path.message_id, text: JSON.parse(data.content).text }),
    list: async ({ params }) => {
      requests.push(params);
      return list ? list(params) : { data: { items: [historyItem('before', '发布窗口定在周三')] } };
    },
  } } } };
  const config = mergeConfig({
    bot: { quietWindowMs: 0, ackMode: 'preset', ackTemplates: ['收到'], ...settings },
    defaultAi: { type: 'custom-http', endpointUrl: 'mock' }, routes,
  });
  const bot = createMessageProcessor({
    ...dirs, stats, client, config, state: { botOpenId: 'bot' }, addLog: (_, text) => logs.push(text),
    generate: async (ai, ctx) => {
      calls.push({ ai, ctx });
      if (ctx.message === 'fail') throw new Error('private');
      return { reply: 'done', meta: { inputTokens: 4, outputTokens: 7 } };
    },
  });
  let sequence = 0;
  const send = (text, user = 'ou_alice1', chat = 'team', type = 'group', mention = 'bot') => bot.processIncomingMessage({
    sender: { sender_id: { open_id: user } },
    message: { chat_id: chat, chat_type: type, message_type: 'text', message_id: 'req-' + ++sequence,
      content: JSON.stringify({ text }), mentions: [{ id: { open_id: mention } }] },
  });
  return { send, replies, updates, calls, requests, logs, stats, bot };
}

test('shared turns and /clear run in order, stay in their group and keep personal personas and DMs separate', async t => {
  const { send, calls, bot } = groupHarness(t, { settings: { ackMode: 'off' } });
  await send('/persona analyst');
  await Promise.all([send('first'), send('second', 'ou_robert'), send('third'), send('/clear', 'ou_robert'), send('reset')]);
  assert.equal(calls[0].ai.personaId, 'analyst');
  assert.equal(calls[1].ai.personaId, 'default');
  assert.deepEqual(calls[2].ctx.history.map(turn => turn.content), ['[user:alice1] first', 'done', '[user:robert] second', 'done']);
  assert.deepEqual(calls[3].ctx.history, []);
  await send('another group', 'ou_alice1', 'other');
  assert.deepEqual(calls.at(-1).ctx.history, []);
  assert.equal(calls.at(-1).ai.personaId, 'default');
  for (const type of ['p2p', 'group']) {
    if (type === 'group') bot.getConfig().bot.groupSharedMemory = false;
    await send('mine', 'ou_alice1', type, type);
    await send('separate', 'ou_robert', type, type);
    assert.deepEqual(calls.at(-1).ctx.history, []);
    await send('follow up', 'ou_alice1', type, type);
    assert.equal(calls.at(-1).ctx.history[0].content, 'mine');
  }
});

test('/clear waits for pending private batches and leaves the other member’s memory intact', async t => {
  const { send, calls, bot } = groupHarness(t, { settings: { quietWindowMs: 5000, groupSharedMemory: false } });
  await send('keep', 'ou_robert');
  await bot.batcher.flush('team');
  await send('pending');
  await send('/clear');
  await send('after');
  await bot.batcher.flush('team');
  assert.deepEqual(calls.at(-1).ctx.history, []);
  await send('follow up', 'ou_robert');
  await bot.batcher.flush('team');
  assert.equal(calls.at(-1).ctx.history[0].content, 'keep');
});

test('/summary uses the selected route, excludes the request and ack, updates once and keeps raw history out of memory, stats and MCP', async t => {
  const { send, calls, replies, updates, requests, stats, bot, logs } = groupHarness(t, {
    routes: [
      { matchType: 'user', matchValue: 'ou_alice1', ai: { endpointUrl: 'personal' } },
      { matchType: 'chat', matchValue: 'team', label: 'Team', ai: { type: 'command', command: 'mock' } },
    ],
    list: () => ({ data: { items: [historyItem('reply-req-1', 'placeholder'),
      historyItem('req-1', 'command text'), historyItem('old', '发布窗口定在周三')] } }),
  });
  await send('/summary 2 仅列出 发布日期');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].container_id, 'team');
  assert.equal(requests[0].page_size, 5);
  assert.equal(calls[0].ai.command, 'mock');
  assert.match(calls[0].ctx.message, /发布窗口定在周三[\s\S]*仅列出 发布日期/);
  assert.doesNotMatch(calls[0].ctx.message, /placeholder|command text/);
  assert.deepEqual(replies, [{ target: 'req-1', text: '收到' }]);
  assert.deepEqual(updates, [{ target: 'reply-req-1', text: 'done' }]);
  assert.equal(bot.batcher.listChats().length, 0);
  const summary = stats.getSummary();
  assert.equal(summary.byChat[0].inputTokens, 4);
  assert.equal(summary.byChat[0].outputTokens, 7);
  assert.equal(summary.recentSessions[0].route, '群路由 (Team)');
  assert.equal(summary.recentSessions[0].question, '/summary 2 仅列出 发布日期');
  await send('/summary 只看负责人');
  assert.equal(requests[1].page_size, 50);
  assert.match(calls[1].ctx.message, /只看负责人/);
  assert.doesNotMatch(JSON.stringify([calls[1].ctx.history, stats.getSummary(), logs]), /发布窗口定在周三/);
});

test('/summary clamps to 100 and automatic chat questions use 40 without triggering recent attachment lookup', async t => {
  const { send, calls, requests, bot } = groupHarness(t, { list: params => ({ data: {
    has_more: true, page_token: 'more', items: Array.from({ length: params.page_size }, (_, index) =>
      historyItem((params.page_token || 'first') + index, 'item' + index)),
  } }) });
  await send('/summary 999');
  assert.deepEqual(requests.map(row => row.page_size), [50, 50]);
  assert.match(calls[0].ctx.message, /最近 100 条.*已截断/);
  assert.match(calls[0].ctx.message, /总结主要话题/);
  await send('总结一下本群的聊天记录');
  assert.deepEqual(requests.map(row => row.page_size), [50, 50, 40]);
  assert.match(calls[1].ctx.message, /item39[\s\S]*总结一下本群的聊天记录/);
  await send('统计群里谁发言最多');
  assert.equal(requests.at(-1).page_size, 40);
  assert.match(calls[2].ctx.message, /item0/);
  assert.doesNotMatch(JSON.stringify(bot.batcher.getRecentMessages()), /item0/);
  await send('你好');
  assert.equal(calls.at(-1).ctx.message, '你好');
  assert.equal(requests.length, 4);
});

test('group history honors mentions, disabled settings and DM boundaries, and reports denied or empty reads in place', async t => {
  const { send, calls, requests, replies, updates, bot, stats } = groupHarness(t, { list: () => ({ code: 403, msg: 'private' }) });
  await send('/summary', 'ou_alice1', 'team', 'group', 'other');
  assert.equal(replies.length, 0);
  await send('/summary', 'ou_alice1', 'dm', 'p2p');
  assert.match(replies.at(-1).text, /仅支持群聊/);
  await send('总结一下群聊记录', 'ou_alice1', 'dm', 'p2p');
  assert.equal(calls[0].ctx.message, '总结一下群聊记录');
  bot.getConfig().bot.enableGroupHistorySummary = false;
  await send('/summary');
  assert.match(replies.at(-1).text, /关闭/);
  await send('总结一下群聊记录');
  assert.equal(calls[1].ctx.message, '总结一下群聊记录');
  assert.equal(requests.length, 0);
  bot.getConfig().bot.enableGroupHistorySummary = true;
  await send('/summary');
  assert.match(updates.at(-1).text, /授权/);
  assert.doesNotMatch(updates.at(-1).text, /private/);
  assert.equal(calls.length, 2);
  assert.equal(stats.getSummary().errorCount, 1);
  const empty = groupHarness(t, { list: () => ({ data: { items: [] } }) });
  await empty.send('统计本群消息');
  assert.match(empty.updates[0].text, /暂无/);
  assert.equal(empty.calls.length, 0);
});

test('/stats chat and /stats here report only this group, while /stats keeps global totals', async t => {
  const { send, replies, stats } = groupHarness(t);
  await send('one');
  await send('fail', 'ou_robert');
  await send('elsewhere', 'ou_hidden', 'another');
  for (const cmd of ['/stats chat', '/stats here']) {
    await send(cmd);
    const report = replies.at(-1).text;
    assert.match(report, /累计处理：2 次.*成功率 50\.0%/);
    assert.match(report, /活跃成员：2 人/);
    assert.match(report, /输入 4 \/ 输出 7/);
    assert.doesNotMatch(report, /hidden|another|private/);
  }
  await send('/stats');
  assert.match(replies.at(-1).text, /累计处理：3 次/);
  assert.equal(stats.getSummary().totalRequests, 3);
});

test('private bind and unbind persist only to the injected config file without echoing URL or key into logs or events', async t => {
  const dirs = temp(t);
  const configPath = path.join(dirs.dataDir, 'temporary-config.json');
  const logs = [];
  const bot = createMessageProcessor({
    ...dirs, configPath, state: {}, config: mergeConfig(), addLog: (_, text) => logs.push(text),
    client: { im: { v1: { message: { reply: async () => ({ data: { message_id: 'sent' } }) } } } },
  });
  let id = 0;
  const send = text => bot.processIncomingMessage({
    sender: { sender_id: { open_id: 'person' } },
    message: { chat_id: 'c', chat_type: 'p2p', message_type: 'text', message_id: String(++id), content: JSON.stringify({ text }) },
  });
  await send('/bind openai https://example.invalid/v1?param=sensitive mock-model test-only');
  assert.equal(bot.getConfig().routes[0].ai.type, 'openai-compatible');
  await send('/bind http https://example.invalid/chat test-only');
  assert.equal(bot.getConfig().routes[0].ai.type, 'custom-http');
  await send('/unbind');
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath)).routes, []);
  assert.deepEqual(bot.batcher.getRecentMessages(), []);
  assert.doesNotMatch(logs.join(''), /example\.invalid|sensitive|test-only/);
});

test('merged file and question use one custom HTTP request, one ack and a fallback reply on failed update', async t => {
  const dirs = temp(t);
  const replies = [], calls = [], records = [];
  const response = { getReadableStream: () => Readable.from(['content']) };
  const client = mockClient(response);
  client.im.v1.message = {
    reply: async ({ path, data }) => {
      replies.push({ target: path.message_id, text: JSON.parse(data.content).text });
      return { data: { message_id: 'sent' } };
    },
    update: async () => ({ code: 1 }),
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, payload: JSON.parse(options.body) });
    return Response.json({ reply: 'done', conversationId: 'local-host' });
  });
  const bot = createMessageProcessor({
    ...dirs, client, state: {}, stats: { record: row => records.push(row) }, addLog: () => {},
    config: mergeConfig({ bot: { quietWindowMs: 5000, ackMode: 'preset' },
      defaultAi: { type: 'custom-http', endpointUrl: 'http://mock.invalid/chat', personaId: 'analyst' } }),
  });
  const receive = (message_id, message_type, content) => bot.processIncomingMessage({
    sender: { sender_id: { open_id: 'person' } },
    message: { chat_id: 'c', chat_type: 'p2p', message_id, message_type, content: JSON.stringify(content) },
  });
  await receive('file', 'file', { file_name: 'note.txt', file_key: 'f' });
  await receive('question', 'text', { text: 'read it' });
  await bot.batcher.flush('c');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://mock.invalid/chat');
  const { payload } = calls[0];
  assert.equal(payload.message, 'read it');
  assert.match(payload.systemPrompt, /分析师/);
  assert.equal(payload.attachments[0].fileName, 'note.txt');
  assert.equal(payload.messageId, 'question');
  assert.match(replies[0].text, /note\.txt/);
  assert.deepEqual(replies[1], { target: 'question', text: 'done' });
  assert.equal(records.length, 1);
  assert.equal(records[0].conversationId, 'local-host');
  response.headers = { 'content-length': MAX_ATTACHMENT_BYTES + 1 };
  await receive('large', 'file', { file_name: 'big.txt', file_key: 'big' });
  await bot.batcher.flush('c');
  assert.match(replies.at(-1).text, /32 MiB/);
  assert.equal(calls.length, 1);
});
