import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.resolve(process.env.FASTPHIDE_DATA_DIR || path.join(ROOT_DIR, 'data'));
export const LOCAL_CONFIG_PATH = path.resolve(
  process.env.FASTPHIDE_CONFIG_PATH || path.join(ROOT_DIR, 'config.local.json')
);
export const EXAMPLE_CONFIG_PATH = path.join(ROOT_DIR, 'config.example.json');

const DEFAULTS = {
  feishu: {
    appId: '',
    appSecret: '',
    domain: 'feishu',
  },
  server: {
    host: '127.0.0.1',
    port: 3789,
  },
  bot: {
    quietWindowMs: 1500,
    maxCollectMs: 6000,
    replyInThread: false,
    requireMentionInGroup: true,
    allowP2P: true,
    routePriority: 'chat-first',
    groupSharedMemory: true,
    enableGroupHistorySummary: true,
    maxHistoryMessages: 12,
    historyTtlMinutes: 120,
    timeoutMs: 180000,
    allowDmBindCommand: true,
    ackMode: 'ai',
    ackTimeoutMs: 3500,
    ackTemplates: [
      '已收到问题，正在收集信息与深度思考中，请稍候…',
      '收到啦，正在梳理思路并核对相关细节，稍等片刻…',
      '问题已收到，正在认真分析中，马上整理回复给你…',
      '已接单，正在整合上下文并深入推演，稍后给出完整答复…',
      '收到你的提问，正在查阅与分析相关信息中…',
    ],
  },
  defaultAi: {
    personaId: 'default',
    type: 'openai-compatible',
    name: 'Default AI',
    endpointUrl: '',
    apiKey: '',
    model: 'gpt-4o-mini',
    systemPrompt: '你是一位在飞书群里协助团队的智能助手，回答简洁、清晰、靠谱。',
    temperature: 0.7,
    extraHeaders: {},
    command: '',
    commandArgs: [],
  },
  routes: [],
};

export function mergeConfig(raw = {}) {
  const bot = { ...DEFAULTS.bot, ...(raw.bot || {}) };
  if (!['chat-first', 'user-first'].includes(bot.routePriority)) {
    throw new RangeError('Invalid bot.routePriority');
  }
  for (const field of ['quietWindowMs', 'maxCollectMs']) {
    if (!Number.isInteger(bot[field]) || bot[field] < 0 || bot[field] > 2147483647) {
      throw new RangeError('Invalid bot.' + field);
    }
  }
  return {
    feishu: { ...DEFAULTS.feishu, ...(raw.feishu || {}) },
    server: { ...DEFAULTS.server, ...(raw.server || {}) },
    bot,
    defaultAi: {
      ...DEFAULTS.defaultAi,
      ...(raw.defaultAi || {}),
      extraHeaders: {
        ...DEFAULTS.defaultAi.extraHeaders,
        ...(raw.defaultAi?.extraHeaders || {}),
      },
      commandArgs: Array.isArray(raw.defaultAi?.commandArgs)
        ? raw.defaultAi.commandArgs
        : [...DEFAULTS.defaultAi.commandArgs],
    },
    routes: Array.isArray(raw.routes)
      ? raw.routes.map((route, idx) => ({
          id: route.id || `route-${idx + 1}`,
          enabled: route.enabled !== false,
          label: route.label || `Route ${idx + 1}`,
          matchType: route.matchType === 'chat' ? 'chat' : 'user',
          matchValue: String(route.matchValue || '').trim(),
          ai: {
            ...DEFAULTS.defaultAi,
            ...(route.ai || {}),
            extraHeaders: { ...(route.ai?.extraHeaders || {}) },
            commandArgs: Array.isArray(route.ai?.commandArgs) ? route.ai.commandArgs : [],
          },
        }))
      : [],
  };
}

function applyEnvOverrides(cfg) {
  if (process.env.FEISHU_APP_ID) cfg.feishu.appId = process.env.FEISHU_APP_ID;
  if (process.env.FEISHU_APP_SECRET) cfg.feishu.appSecret = process.env.FEISHU_APP_SECRET;
  if (process.env.FEISHU_DOMAIN) cfg.feishu.domain = process.env.FEISHU_DOMAIN;
  if (process.env.HOST) cfg.server.host = process.env.HOST;
  if (process.env.PORT) cfg.server.port = Number(process.env.PORT) || cfg.server.port;

  if (process.env.AI_TYPE) cfg.defaultAi.type = process.env.AI_TYPE;
  if (process.env.AI_ENDPOINT_URL) cfg.defaultAi.endpointUrl = process.env.AI_ENDPOINT_URL;
  if (process.env.AI_API_KEY) cfg.defaultAi.apiKey = process.env.AI_API_KEY;
  if (process.env.AI_MODEL) cfg.defaultAi.model = process.env.AI_MODEL;
  if (process.env.AI_SYSTEM_PROMPT) cfg.defaultAi.systemPrompt = process.env.AI_SYSTEM_PROMPT;
  return cfg;
}

export function loadConfig() {
  let filePath = LOCAL_CONFIG_PATH;
  if (!fs.existsSync(filePath)) {
    filePath = EXAMPLE_CONFIG_PATH;
  }
  let parsed = {};
  if (fs.existsSync(filePath)) {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }
  return applyEnvOverrides(mergeConfig(parsed));
}

export function saveConfig(nextConfig, filePath = LOCAL_CONFIG_PATH) {
  const normalized = mergeConfig(nextConfig);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
  return normalized;
}

export function resolveAiProfile(config, { chatId, senderOpenId }) {
  const order = config.bot?.routePriority === 'user-first' ? ['user', 'chat'] : ['chat', 'user'];
  for (const type of order) {
    const value = type === 'chat' ? chatId : senderOpenId;
    if (!value) continue;
    const route = (config.routes || []).find(
      candidate => candidate.enabled !== false && candidate.matchType === type && candidate.matchValue === value
    );
    if (route) {
      return {
        source: `${type === 'chat' ? '群' : '个人'}路由 (${route.label || route.id})`,
        routeId: route.id,
        ai: route.ai,
      };
    }
  }

  return {
    source: `默认配置 (${config.defaultAi.name || 'Default AI'})`,
    routeId: null,
    ai: config.defaultAi,
  };
}

export function maskSecret(value) {
  if (!value) return '(未配置)';
  const str = String(value);
  if (str.length <= 8) return '****';
  return `${str.slice(0, 4)}...${str.slice(-4)}`;
}

export function upsertUserRoute(config, senderOpenId, aiPatch, label, filePath) {
  const routes = [...(config.routes || [])];
  const existingIdx = routes.findIndex(
    (r) => r.matchType === 'user' && r.matchValue === senderOpenId
  );
  const nextRoute = {
    id: existingIdx >= 0 ? routes[existingIdx].id : `user-${senderOpenId.slice(-8)}`,
    enabled: true,
    label: label || (existingIdx >= 0 ? routes[existingIdx].label : `Colleague ${senderOpenId.slice(-6)}`),
    matchType: 'user',
    matchValue: senderOpenId,
    ai: {
      ...DEFAULTS.defaultAi,
      ...(existingIdx >= 0 ? routes[existingIdx].ai : {}),
      ...aiPatch,
    },
  };
  if (existingIdx >= 0) {
    routes[existingIdx] = nextRoute;
  } else {
    routes.push(nextRoute);
  }
  return saveConfig({ ...config, routes }, filePath);
}

export function removeUserRoute(config, senderOpenId, filePath) {
  const routes = (config.routes || []).filter(
    (r) => !(r.matchType === 'user' && r.matchValue === senderOpenId)
  );
  return saveConfig({ ...config, routes }, filePath);
}
