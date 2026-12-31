import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runCli } from '../bin/fastphide-bot.mjs';
import { maskSecret, mergeConfig, ROOT_DIR } from '../src/config.mjs';
import { McpTokenStore } from '../src/mcp-auth.mjs';
import { runSetup, SetupError } from '../src/setup.mjs';

const appId = 'cli_offline';
const appSecret = 'fake-app-secret-for-test';
const apiKey = 'fake-ai-key-for-test';
const baseArgs = ['--non-interactive', '--app-id', appId, '--app-secret', appSecret];
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastphide setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const personasDir = path.join(dir, 'personas');
  fs.mkdirSync(personasDir);
  for (const id of ['default', 'offline']) fs.writeFileSync(path.join(personasDir, id + '.md'), '# ' + id);
  return {
    configPath: path.join(dir, 'local.json'), dataDir: path.join(dir, 'state'), personasDir,
    env: {}, fetchImpl: t.mock.fn(() => { throw new Error('Unexpected network request'); }),
  };
}

// Exercise the real entry point while keeping its one-time output entirely in memory.
async function cli(ctx, ...args) {
  const worker = new Worker(path.join(ROOT_DIR, 'bin/fastphide-bot.mjs'), {
    argv: ['setup', '--config', ctx.configPath, ...args], execArgv: [], stdout: true, stderr: true,
    env: { ...process.env, FASTPHIDE_DATA_DIR: ctx.dataDir, FEISHU_APP_ID: '', FEISHU_APP_SECRET: '',
      FEISHU_DOMAIN: '', AI_API_KEY: '', ...ctx.env },
  });
  let stdout = '', stderr = '';
  worker.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [status] = await once(worker, 'exit');
  for (const secret of [appSecret, apiKey]) assert.ok(!(stdout + stderr).includes(secret));
  return { status, stdout, stderr };
}

test('setup command defaults to the single host inbox, normalized loopback config and no token', async t => {
  const ctx = sandbox(t);
  const result = await cli(ctx, ...baseArgs);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.mode, 'host-inbox');
  assert.equal(summary.feishuVerified, false);
  assert.equal(summary.appSecret, maskSecret(appSecret));
  assert.equal(summary.configPath, ctx.configPath);
  assert.ok(!('mcp' in summary));
  const config = readJson(ctx.configPath);
  assert.deepEqual(config, mergeConfig(config));
  assert.deepEqual(config.feishu, { appId, appSecret, domain: 'feishu' });
  assert.deepEqual(config.server, { host: '127.0.0.1', port: 3789 });
  assert.equal(config.bot.requireMentionInGroup, true);
  assert.deepEqual(config.routes, []);
  assert.deepEqual(config.defaultAi, { ...mergeConfig().defaultAi, type: 'custom-http',
    endpointUrl: 'http://127.0.0.1:3790/chat', name: 'Local Host Conversation', model: 'host-session' });
  assert.equal(fs.existsSync(ctx.dataDir), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(ctx.configPath).mode & 0o077, 0);
});

for (const mode of ['openai', 'custom-http', 'command']) {
  test('setup CLI writes a usable ' + mode + ' profile without echoing the target or credentials', async t => {
    const ctx = sandbox(t);
    const command = mode === 'command';
    const target = command ? 'node local-agent.mjs --stdin' : 'https://offline.invalid/private/v1';
    const args = [...baseArgs, '--mode', mode, '--ai-url', target, '--port', '5050', '--persona', 'analyst'];
    if (!command) args.push('--ai-model', 'my-model', '--ai-key', apiKey);
    const result = await cli(ctx, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(target));
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.apiKey, maskSecret(command ? '' : apiKey));
    const { defaultAi: ai, server } = readJson(ctx.configPath);
    assert.equal(server.port, 5050);
    assert.equal(ai.type, mode === 'openai' ? 'openai-compatible' : mode);
    assert.equal(ai.personaId, 'analyst');
    assert.equal(ai.endpointUrl, command ? '' : target);
    assert.equal(ai.command, command ? target : '');
    assert.equal(ai.model, command ? '' : 'my-model');
    assert.equal(ai.apiKey, command ? '' : apiKey);
  });
}

test('explicit token issuance returns plaintext once, persists only the hash and trims grants', async t => {
  const ctx = sandbox(t);
  const result = await cli(ctx, ...baseArgs, '--mode', 'host-inbox', '--issue-mcp-token',
    '--mcp-scopes', 'read, reply,read', '--mcp-chats', 'c1, c2,c1');
  assert.equal(result.status, 0, result.stderr);
  const { mcp } = JSON.parse(result.stdout);
  assert.match(mcp.token, /^fp_[\w-]{43}$/);
  assert.equal((result.stdout + result.stderr).split(mcp.token).length, 2);
  const store = new McpTokenStore(ctx.dataDir);
  assert.deepEqual(store.verify(mcp.token).scopes, ['read', 'reply']);
  assert.deepEqual(store.verify(mcp.token).allowedChatIds, ['c1', 'c2']);
  assert.equal(readJson(store.file)[0].hash, createHash('sha256').update(mcp.token).digest('hex'));
  for (const file of [store.file, ctx.configPath]) assert.ok(!fs.readFileSync(file, 'utf8').includes(mcp.token));
  const next = await cli(ctx, ...baseArgs);
  assert.equal(next.status, 0, next.stderr);
  assert.ok(!next.stdout.includes(mcp.token));
  assert.equal(store.list().length, 1);
});

test('CLI injects config, persona and token paths and uses environment secrets with read-only default grants', async t => {
  const ctx = sandbox(t);
  ctx.env = { FEISHU_APP_ID: appId, FEISHU_APP_SECRET: appSecret, AI_API_KEY: apiKey };
  const summary = await runCli(['setup', '--non-interactive', '--mode', 'custom-http',
    '--ai-url', 'http://localhost:9876', '--persona', 'offline', '--issue-mcp-token'], ctx);
  const cfg = readJson(ctx.configPath);
  assert.equal(cfg.feishu.appSecret, appSecret);
  assert.equal(cfg.defaultAi.personaId, 'offline');
  assert.equal(cfg.defaultAi.apiKey, apiKey);
  assert.equal(summary.apiKey, maskSecret(apiKey));
  assert.deepEqual(new McpTokenStore(ctx.dataDir).verify(summary.mcp.token).scopes, ['read']);
  assert.equal(ctx.fetchImpl.mock.callCount(), 0);
});

test('verification posts only app credentials to the selected Feishu or Lark host before writing', async t => {
  for (const [domain, host] of [['feishu', 'open.feishu.cn'], ['lark', 'open.larksuite.com']]) {
    const ctx = sandbox(t);
    const fetchImpl = t.mock.fn(async () => Response.json({ code: 0, tenant_access_token: 'one-time-provider-secret' }));
    const summary = await runCli(['setup', ...baseArgs, '--domain', domain, '--verify-feishu',
      '--issue-mcp-token'], { ...ctx, fetchImpl });
    assert.equal(fetchImpl.mock.callCount(), 1);
    const [url, req] = fetchImpl.mock.calls[0].arguments;
    assert.equal(url, 'https://' + host + '/open-apis/auth/v3/tenant_access_token/internal');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['Content-Type'], 'application/json');
    assert.equal(req.redirect, 'error');
    assert.ok(req.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(req.body), { app_id: appId, app_secret: appSecret });
    assert.equal(summary.feishuVerified, true);
    assert.equal(readJson(ctx.configPath).feishu.domain, domain);
    assert.ok(new McpTokenStore(ctx.dataDir).verify(summary.mcp.token));
    assert.doesNotMatch(JSON.stringify([summary, readJson(ctx.configPath)]), /one-time-provider-secret/);
  }
});

test('HTTP, provider, malformed JSON and transport failures leak nothing and leave existing state intact', async t => {
  const ctx = sandbox(t);
  const original = JSON.stringify({ server: { port: 4900 } });
  fs.writeFileSync(ctx.configPath, original);
  for (const fetchImpl of [
    async () => Response.json({ code: 0, msg: appSecret }, { status: 401 }),
    async () => Response.json({ code: 10003, msg: appSecret }),
    async () => Response.json({ code: '0' }),
    async () => new Response(appSecret),
    async () => { throw new Error('transport failure ' + appSecret); },
  ]) {
    await assert.rejects(runSetup([...baseArgs, '--verify-feishu', '--issue-mcp-token'], { ...ctx, fetchImpl }),
      err => err instanceof SetupError && /verification failed/.test(err.message) && !err.message.includes(appSecret));
    assert.equal(fs.readFileSync(ctx.configPath, 'utf8'), original);
    assert.equal(fs.existsSync(ctx.dataDir), false);
  }
});

test('invalid setup inputs fail before verification or writes, including malformed grant lists', async t => {
  const ctx = sandbox(t);
  const invalid = [
    [], ['--app-id', appId], ['--app-secret', appSecret],
    ...[
      ['--domain', 'unknown'], ['--mode', 'unknown'], ['--persona', 'analyst'],
      ['--mode', 'openai'], ['--mode', 'command'], ['--mode', 'custom-http', '--ai-url', 'file:///foo'],
      ['--mode', 'openai', '--ai-url', 'https://key:pass@offline.invalid/'],
      ['--mcp-scopes', 'read'], ['--issue-mcp-token', '--mcp-scopes', 'read,root'],
      ['--issue-mcp-token', '--mcp-chats', 'c, '], ['--config', ' '],
      ...['0', '-1', '65536', '12.3', '3790', '1e3'].map(p => ['--port', p]),
    ].map(extra => [...baseArgs, ...extra]),
  ];
  for (const args of invalid) {
    await assert.rejects(runSetup(['--non-interactive', '--verify-feishu', ...args], ctx), SetupError);
  }
  assert.equal(ctx.fetchImpl.mock.callCount(), 0);
  assert.equal(fs.existsSync(ctx.configPath), false);
  assert.equal(fs.existsSync(ctx.dataDir), false);
  const result = await cli(ctx, '--non-interactive', '--typo', appSecret);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /setup --help/);
});

test('rerunning setup preserves routing and bot settings but never reuses credentials at a new endpoint', async t => {
  const ctx = sandbox(t);
  const config = mergeConfig({
    bot: { ackMode: 'off', quietWindowMs: 0 },
    routes: [{ matchType: 'chat', matchValue: 'c', ai: { type: 'command', command: 'local' } }],
    defaultAi: { type: 'custom-http', name: 'My service', apiKey, systemPrompt: 'internal prompt',
      extraHeaders: { Authorization: 'old' }, endpointUrl: 'https://old.invalid' },
  });
  fs.writeFileSync(ctx.configPath, JSON.stringify(config));
  await runSetup([...baseArgs, '--port', '6000'], ctx);
  assert.deepEqual(readJson(ctx.configPath).defaultAi, config.defaultAi);
  await runSetup(['--non-interactive', '--ai-url', 'https://new.invalid'], ctx);
  const updated = readJson(ctx.configPath);
  assert.deepEqual(updated.routes, config.routes);
  assert.deepEqual(updated.bot, config.bot);
  assert.equal(updated.server.port, 6000);
  assert.equal(updated.defaultAi.apiKey, '');
  assert.deepEqual(updated.defaultAi.extraHeaders, {});
  assert.equal(updated.defaultAi.systemPrompt, mergeConfig().defaultAi.systemPrompt);
  await assert.rejects(runSetup(['--non-interactive', '--app-id', 'cli_another'], ctx), /--app-secret/);
  assert.deepEqual(readJson(ctx.configPath), updated);
});

test('explicit --config supports a nested destination and malformed config is never overwritten or echoed', async t => {
  const ctx = sandbox(t);
  const file = path.join(path.dirname(ctx.configPath), 'nested', 'settings.json');
  await runSetup([...baseArgs, '--config', file], ctx);
  assert.equal(readJson(file).feishu.appId, appId);
  assert.equal(fs.existsSync(ctx.configPath), false);
  fs.writeFileSync(ctx.configPath, appSecret);
  const result = await cli(ctx, ...baseArgs);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /existing config/);
  assert.equal(fs.readFileSync(ctx.configPath, 'utf8'), appSecret);
  const unrelated = JSON.stringify({ name: 'another-project', dependencies: {} });
  fs.writeFileSync(ctx.configPath, unrelated);
  await assert.rejects(runSetup(baseArgs, ctx), /existing config/);
  assert.equal(fs.readFileSync(ctx.configPath, 'utf8'), unrelated);
});

function terminal(answers) {
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  let transcript = '';
  output.on('data', chunk => {
    transcript += chunk;
    if (chunk.toString().endsWith('> ') && answers.length) {
      const answer = answers.shift();
      setImmediate(() => input.write(answer + '\r'));
    }
  });
  return { input, output, transcript: () => transcript };
}

test('TTY wizard accepts defaults and optional inputs without echoing either secret', { timeout: 3000 }, async t => {
  const ctx = sandbox(t);
  const tty = terminal(['', appId, appSecret, 'openai', 'offline', 'https://test.invalid/v1', apiKey, 'testing', '']);
  const summary = await runSetup([], { ...ctx, ...tty });
  const config = readJson(ctx.configPath);
  assert.equal(config.feishu.appSecret, appSecret);
  assert.equal(config.defaultAi.apiKey, apiKey);
  assert.equal(config.defaultAi.personaId, 'offline');
  assert.equal(config.defaultAi.model, 'testing');
  assert.equal(config.server.port, 3789);
  assert.match(tty.transcript(), /App Secret/);
  for (const secret of [appSecret, apiKey]) {
    assert.ok(!(tty.transcript() + JSON.stringify(summary)).includes(secret));
  }
  assert.equal(ctx.fetchImpl.mock.callCount(), 0);
  assert.equal(fs.existsSync(ctx.dataDir), false);
});

test('TTY defaults keep saved credentials and never display a private URL', { timeout: 3000 }, async t => {
  const ctx = sandbox(t);
  const target = 'https://test.invalid/chat?private-value=123';
  await runSetup([...baseArgs, '--mode', 'custom-http', '--ai-url', target, '--ai-key', apiKey], ctx);
  const original = readJson(ctx.configPath);
  const tty = terminal(Array(9).fill(''));
  await runSetup([], { ...ctx, ...tty });
  assert.deepEqual(readJson(ctx.configPath), original);
  for (const secret of [target, apiKey, appSecret]) assert.ok(!tty.transcript().includes(secret));
});

test('cancelling a TTY setup leaves no config or token', { timeout: 3000 }, async t => {
  const ctx = sandbox(t);
  const tty = terminal(['\x03']);
  await assert.rejects(runSetup(['--issue-mcp-token'], { ...ctx, ...tty }), /cancelled/);
  assert.equal(fs.existsSync(ctx.configPath), false);
  assert.equal(fs.existsSync(ctx.dataDir), false);
});

if (process.platform === 'win32') {
  test('Windows PowerShell launcher reports missing config before starting any service', t => {
    const ctx = sandbox(t);
    const scripts = path.join(path.dirname(ctx.configPath), 'scripts');
    fs.mkdirSync(scripts);
    const file = path.join(scripts, 'start-all.ps1');
    fs.copyFileSync(path.join(ROOT_DIR, 'scripts', 'start-all.ps1'), file);
    const errors = path.join(scripts, 'stderr.txt');
    const fd = fs.openSync(errors, 'w');
    try {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', file],
        { stdio: ['ignore', 'ignore', fd], timeout: 10000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
    } finally {
      fs.closeSync(fd);
    }
    assert.match(fs.readFileSync(errors, 'utf8'), /Missing config\.local\.json.*setup/);
  });
}
