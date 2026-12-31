import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { LOCAL_CONFIG_PATH, maskSecret, mergeConfig } from './config.mjs';
import { McpTokenStore, SCOPES } from './mcp-auth.mjs';
import { listPersonas } from './personas.mjs';

const HOST_URL = 'http://127.0.0.1:3790/chat';
const MODES = ['host-inbox', 'openai', 'custom-http', 'command'];
const options = {
  ...Object.fromEntries(['app-id', 'app-secret', 'domain', 'mode', 'ai-url', 'ai-key',
    'ai-model', 'persona', 'port', 'mcp-scopes', 'mcp-chats', 'config'].map(k => [k, { type: 'string' }])),
  'verify-feishu': { type: 'boolean' },
  'issue-mcp-token': { type: 'boolean' },
  'non-interactive': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

export const setupUsage = [
  'fastphide-bot setup [--non-interactive] [--config PATH]',
  '  --app-id ID --app-secret SECRET [--domain feishu|lark] [--verify-feishu]',
  '  --mode host-inbox|openai|custom-http|command [--persona ID] [--port PORT]',
  '  --ai-url URL_OR_COMMAND [--ai-key KEY] [--ai-model MODEL]',
  '  --issue-mcp-token [--mcp-scopes read,reply,download,stats] [--mcp-chats ID,ID]',
  '默认接入本机对话。command 的 --ai-url 为可信本地命令。详见 AGENT_INSTALL.md。',
  '建议用隐藏输入或 FEISHU_APP_ID、FEISHU_APP_SECRET、AI_API_KEY，避免在命令行中留下密钥。',
].join('\n');

// Only errors with locally authored text may be shown by the CLI.
export class SetupError extends Error {}

function parseOptions(args) {
  try {
    return parseArgs({ args, options }).values;
  } catch {
    throw new SetupError('Invalid setup arguments. Run setup --help.');
  }
}

function openWizard(input, output) {
  let hidden = false;
  const display = new Writable({
    write(chunk, encoding, done) {
      if (!hidden) output.write(chunk);
      done();
    },
  });
  // Keep readline in raw terminal mode, but suppress all redraws and history for secrets.
  const rl = createInterface({ input, output: display, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  rl.once('SIGINT', () => rl.close());
  rl.once('close', () => cancel.abort());
  return {
    async ask(label, fallback, secret, key) {
      // A previously configured URL or command can itself contain sensitive text.
      const displayValue = key === 'ai-url' ? '回车保留已有配置' : secret ? maskSecret(fallback) : fallback;
      const hint = fallback ? ' [' + displayValue + ']' : '';
      const prompt = label + hint + (secret ? ' (输入隐藏)' : '') + '> ';
      hidden = secret;
      if (secret) output.write(prompt);
      try {
        const answer = await rl.question(secret ? '' : prompt, { signal: cancel.signal });
        return answer.trim() || fallback;
      } catch {
        throw new SetupError('Setup cancelled.');
      } finally {
        if (secret) output.write('\n');
        hidden = false;
      }
    },
    close: () => rl.close(),
  };
}

function readExisting(file) {
  if (!fs.existsSync(file)) return mergeConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || Array.isArray(raw) || typeof raw !== 'object') throw new Error();
    const sections = ['feishu', 'server', 'bot', 'defaultAi', 'routes'];
    if (Object.keys(raw).length && !sections.some(key => Object.hasOwn(raw, key))) {
      throw new Error();
    }
    return mergeConfig(raw);
  } catch {
    throw new SetupError('Cannot read existing config. Check --config and JSON syntax.');
  }
}

function writeConfig(file, config) {
  // Keep credentials private even while the replacement file is being written.
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    throw new SetupError('Cannot write config. Check --config and directory permissions.');
  }
}

async function verifyFeishu({ domain, appId, appSecret }, fetchImpl) {
  const base = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  try {
    const response = await fetchImpl(base + '/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok && (await response.json())?.code === 0) return;
  } catch {
    // Neither network errors nor the provider's response body are safe to print.
  }
  throw new SetupError('Feishu verification failed. Check App ID, App Secret, domain and connectivity.');
}

function tokenGrants(flags) {
  const scopes = flags['mcp-scopes']?.split(',').map(s => s.trim());
  const allowedChatIds = flags['mcp-chats']?.split(',').map(s => s.trim());
  if (!flags['issue-mcp-token'] && (scopes || allowedChatIds)) {
    throw new SetupError('MCP grants require --issue-mcp-token.');
  }
  if (scopes?.some(s => !SCOPES.includes(s))) throw new SetupError('Invalid --mcp-scopes.');
  if (allowedChatIds?.some(id => !id)) throw new SetupError('Invalid --mcp-chats.');
  return { scopes, allowedChatIds };
}

function currentMode(ai) {
  if (ai.type === 'command' && ai.command) return 'command';
  if (!ai.endpointUrl || (ai.type === 'custom-http' && ai.endpointUrl === HOST_URL)) return 'host-inbox';
  return ai.type === 'openai-compatible' ? 'openai' : 'custom-http';
}

async function configureAi(field, ai, mode, env) {
  const defaults = mergeConfig().defaultAi;
  const previous = mode === currentMode(ai) ? ai : defaults;
  if (mode === 'host-inbox') {
    return {
      ...defaults, type: 'custom-http', name: 'Local Host Conversation',
      endpointUrl: HOST_URL, model: 'host-session',
      systemPrompt: previous.systemPrompt, temperature: previous.temperature,
    };
  }
  if (mode === 'command') {
    const command = await field('ai-url', '本地命令（仅使用可信命令）', previous.command);
    if (!command) throw new SetupError('Command mode requires --ai-url with a local command.');
    if (command === previous.command) return previous;
    return { ...defaults, type: 'command', name: 'Local Command', command, model: '' };
  }

  const endpointUrl = await field('ai-url', 'AI HTTP(S) 地址', previous.endpointUrl);
  const url = URL.canParse(endpointUrl) ? new URL(endpointUrl) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new SetupError('Invalid --ai-url. Use an HTTP(S) URL without embedded credentials.');
  }
  // Changing targets must not forward a saved key, Authorization header or private prompt.
  const openai = mode === 'openai';
  const profile = endpointUrl === previous.endpointUrl ? previous : {
    ...defaults,
    type: openai ? 'openai-compatible' : 'custom-http',
    name: openai ? 'OpenAI Compatible' : 'Custom HTTP',
    model: openai ? defaults.model : '',
    endpointUrl,
  };
  const apiKey = await field('ai-key', 'AI API Key（可留空）', env.AI_API_KEY || profile.apiKey, true);
  const model = await field('ai-model', '模型名', profile.model);
  return { ...profile, apiKey, model };
}

export async function runSetup(args = [], {
  configPath = LOCAL_CONFIG_PATH, dataDir, personasDir, fetchImpl = globalThis.fetch,
  input = process.stdin, output = process.stderr, env = process.env, store = new McpTokenStore(dataDir),
} = {}) {
  const flags = parseOptions(args);
  if (flags.help) {
    output.write(setupUsage + '\n');
    return;
  }
  const grants = tokenGrants(flags);
  const target = flags.config?.trim() ?? configPath;
  if (!target) throw new SetupError('Invalid --config path.');
  const file = path.resolve(target);
  const config = readExisting(file);
  const personas = listPersonas(personasDir).map(p => p.id);
  const wizard = !flags['non-interactive'] && input.isTTY && output.isTTY ? openWizard(input, output) : null;
  const field = (key, label, fallback = '', secret = false) =>
    flags[key]?.trim() ?? (wizard ? wizard.ask(label, fallback, secret, key) : fallback);
  let mode;
  try {
    const domain = await field('domain', '飞书域（feishu / lark）', env.FEISHU_DOMAIN || config.feishu.domain);
    if (!['feishu', 'lark'].includes(domain)) throw new SetupError('Invalid --domain. Use feishu or lark.');
    const appId = await field('app-id', 'App ID', env.FEISHU_APP_ID || config.feishu.appId);
    const sameApp = appId === config.feishu.appId && domain === config.feishu.domain;
    const appSecret = await field('app-secret', 'App Secret',
      env.FEISHU_APP_SECRET || (sameApp ? config.feishu.appSecret : ''), true);
    if (!appId || !appSecret || appId === 'cli_your_app_id' || appSecret === 'your_app_secret') {
      throw new SetupError('Provide --app-id and --app-secret or FEISHU_APP_ID and FEISHU_APP_SECRET.');
    }
    config.feishu = { domain, appId, appSecret };
    mode = await field('mode', '接入模式（' + MODES.join(' / ') + '）', currentMode(config.defaultAi));
    if (!MODES.includes(mode)) throw new SetupError('Invalid --mode. Run setup --help.');
    const personaId = await field('persona', '人格（' + personas.join(' / ') + '）', config.defaultAi.personaId);
    if (!personas.includes(personaId)) throw new SetupError('Invalid --persona. Run fastphide-bot personas.');
    config.defaultAi = { ...await configureAi(field, config.defaultAi, mode, env), personaId };
    const port = String(await field('port', '控制台端口', config.server.port));
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 ||
        (mode === 'host-inbox' && Number(port) === 3790)) {
      throw new SetupError('Invalid --port. Use 1-65535 and reserve 3790 for host-inbox.');
    }
    config.server.port = Number(port);
  } finally {
    wizard?.close();
  }

  if (flags['verify-feishu']) await verifyFeishu(config.feishu, fetchImpl);
  writeConfig(file, config);
  const summary = {
    configPath: file, mode, port: config.server.port, persona: config.defaultAi.personaId,
    domain: config.feishu.domain, feishuVerified: Boolean(flags['verify-feishu']),
    appSecret: maskSecret(config.feishu.appSecret), apiKey: maskSecret(config.defaultAi.apiKey),
    next: mode === 'host-inbox' ? ['npm run start:antigravity', 'npm start', 'node src/wait-next-message.mjs'] : ['npm start'],
  };
  if (flags['issue-mcp-token']) {
    try {
      summary.mcp = store.create(grants);
    } catch {
      throw new SetupError('Config saved, but MCP token creation failed. Check the data directory.');
    }
  }
  return summary;
}
