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

test('config defaults, zero delay, disabled routes, user > chat > default, swappable AI', () => {
  const config = mergeConfig({ routes: [
    { matchType: 'chat', matchValue: 'c', ai: { type: 'custom-http', personaId: 'analyst' } },
    { matchValue: 'u', enabled: false },
    { matchValue: 'u', ai: { type: 'command', commandArgs: ['file'], personaId: 'xingmiao' } },
  ] });
  assert.equal(config.bot.quietWindowMs, 1500);
  assert.equal(config.bot.maxCollectMs, 6000);
  assert.equal(mergeConfig({ bot: { quietWindowMs: 0 } }).bot.quietWindowMs, 0);
  assert.throws(() => mergeConfig({ bot: { quietWindowMs: -1 } }));
  const resolve = (chatId, senderOpenId) => resolveAiProfile(config, { chatId, senderOpenId }).ai;
  assert.equal(resolve('c', 'u').type, 'command');
  assert.deepEqual(resolve('c', 'u').commandArgs, ['file']);
  assert.equal(resolve('c', 'u').personaId, 'xingmiao');
  assert.equal(resolve('c', 'other').type, 'custom-http');
  assert.equal(resolve('c', 'other').personaId, 'analyst');
  assert.equal(resolve('other', 'other').personaId, 'default');
  assert.equal(resolve('other', 'other').type, 'openai-compatible');
});

const event = (text, chatId = 'c', senderOpenId = 'u') => ({ chatId, senderOpenId, text, messageId: 'm' + text });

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
  assert.equal(sent.at(-1), '收到');
  assert.equal(updates.length, 4);
  assert.equal(records[0].inputTokens, 4);
  assert.equal(bot.batcher.getRecentMessages().length, 4);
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
