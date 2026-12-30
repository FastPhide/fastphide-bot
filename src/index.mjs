import fs from 'node:fs';
import * as lark from '@larksuiteoapi/node-sdk';
import {
  LOCAL_CONFIG_PATH,
  loadConfig,
  maskSecret,
  removeUserRoute,
  resolveAiProfile,
  saveConfig,
  upsertUserRoute,
} from './config.mjs';
import { generateAiReply } from './ai-client.mjs';
import { resolveAckText } from './ack.mjs';
import { collectMessageAttachments } from './attachments.mjs';
import { ChatMemory, EventDeduplicator } from './memory.mjs';
import { StatsStore } from './stats.mjs';
import { startAdminServer } from './admin-ui.mjs';

let config = loadConfig();
const dedup = new EventDeduplicator();
const memory = new ChatMemory();
const stats = new StatsStore();
const logs = [];
const state = {
  wsReady: false,
  botOpenId: '',
  botName: '',
};

function addLog(level, message) {
  const entry = {
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    level,
    message,
  };
  logs.push(entry);
  if (logs.length > 100) logs.shift();
  console.log(`[${entry.time}] [${level}] ${message}`);
}

function getAdminUrl() {
  return `http://${config.server.host}:${config.server.port}`;
}

function extractMessageText(message) {
  if (!message?.content) return '';
  let parsed = null;
  try {
    parsed = JSON.parse(message.content);
  } catch {
    return String(message.content).trim();
  }

  if (message.message_type === 'text') {
    return String(parsed?.text || '');
  }

  if (message.message_type === 'post') {
    const blocks = parsed?.content || parsed?.zh_cn?.content || parsed?.en_us?.content || [];
    const lines = [];
    for (const row of blocks) {
      if (!Array.isArray(row)) continue;
      const line = row
        .map((item) => {
          if (item.tag === 'text') return item.text || '';
          if (item.tag === 'a') return item.text || item.href || '';
          if (item.tag === 'at') return '';
          return '';
        })
        .join('');
      if (line.trim()) lines.push(line.trim());
    }
    return lines.join('\n');
  }

  return '';
}

function cleanMentions(text, mentions = []) {
  let cleaned = String(text || '');
  for (const mention of mentions) {
    if (mention?.key) {
      cleaned = cleaned.split(mention.key).join(' ');
    }
  }
  cleaned = cleaned.replace(/@_user_\d+/g, ' ');
  return cleaned.replace(/\s+/g, ' ').trim();
}

function isBotMentioned(mentions = []) {
  if (!Array.isArray(mentions) || mentions.length === 0) return false;
  if (state.botOpenId) {
    return mentions.some((m) => m?.id?.open_id === state.botOpenId);
  }
  return true;
}

function watchConfigFile() {
  if (!fs.existsSync(LOCAL_CONFIG_PATH)) return;
  let debounceTimer = null;
  fs.watch(LOCAL_CONFIG_PATH, () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      try {
        config = loadConfig();
        addLog('INFO', '检测到 config.local.json 变动，已自动热重载配置');
      } catch (err) {
        addLog('ERROR', `热重载配置失败: ${err.message}`);
      }
    }, 200);
  });
}

async function handleSlashCommand(text, ctx) {
  const parts = text.split(/\s+/).filter(Boolean);
  const cmd = (parts[0] || '').toLowerCase();

  if (cmd === '/help') {
    return (
      `可用指令：\n` +
      `/stats - 查看机器人调用统计与最近独立会话\n` +
      `/status - 查看当前生效的 AI 链接配置\n` +
      `/deep <问题> - 强制用深度思考档 (pro) 回答\n` +
      `/fast <问题> - 强制用快速响应档 (flash) 回答\n` +
      `/id - 获取你的 open_id 和当前群 chat_id\n` +
      `/clear - 清空当前对话上下文记忆\n` +
      `/bind openai <AI链接> <模型名> [API_KEY] - 私聊绑定个人 OpenAI 兼容 AI\n` +
      `/bind http <自定义AI接口URL> [API_KEY] - 私聊绑定个人自定义 HTTP AI\n` +
      `/unbind - 解除个人绑定，恢复默认配置`
    );
  }

  if (cmd === '/stats') {
    return `${stats.formatTextReport()}\n\n详细看板：${getAdminUrl()}`;
  }

  if (cmd === '/id') {
    return `你的 open_id: ${ctx.senderOpenId || '(未知)'}\n当前会话 chat_id: ${ctx.chatId || '(未知)'}`;
  }

  if (cmd === '/clear') {
    memory.clear(ctx.sessionKey);
    return '已清空当前会话上下文记忆。';
  }

  if (cmd === '/status') {
    const resolved = resolveAiProfile(config, ctx);
    const ai = resolved.ai;
    return (
      `当前路由：${resolved.source}\n` +
      `协议类型：${ai.type}\n` +
      `AI 链接：${ai.endpointUrl || ai.command || '(未配置)'}\n` +
      `模型：${ai.model || '(默认)'}\n` +
      `收到提示模式：${config.bot.ackMode || 'ai'}\n` +
      `密钥：${maskSecret(ai.apiKey)}\n` +
      `配置与统计面板：${getAdminUrl()}`
    );
  }

  if (cmd === '/unbind') {
    if (!ctx.senderOpenId) return '无法识别你的 open_id，解绑失败。';
    config = removeUserRoute(config, ctx.senderOpenId);
    addLog('INFO', `用户 ${ctx.senderOpenId} 已解除个人 AI 绑定`);
    return '已解除你的个人 AI 绑定，现在将使用群默认/全局默认配置。';
  }

  if (cmd === '/bind') {
    if (config.bot.allowDmBindCommand === false) {
      return '管理员未开启私聊绑定功能，请联系管理员在配置面板中设置。';
    }
    if (ctx.chatType !== 'p2p') {
      return '为了防止 API Key 在群里泄露，请私聊机器人发送 /bind 指令进行个人绑定。';
    }
    const mode = (parts[1] || '').toLowerCase();
    const url = parts[2] || '';
    if (!url || !/^https?:\/\//i.test(url)) {
      return (
        '格式不正确，请使用：\n' +
        '/bind openai <https://你的AI链接/v1> <模型名> [API_KEY]\n' +
        '/bind http <https://你的自定义AI接口> [API_KEY]'
      );
    }

    if (mode === 'openai' || mode === 'openai-compatible') {
      const model = parts[3] || 'gpt-4o-mini';
      const apiKey = parts[4] || '';
      config = upsertUserRoute(config, ctx.senderOpenId, {
        type: 'openai-compatible',
        endpointUrl: url,
        model,
        apiKey,
      });
      addLog('INFO', `用户 ${ctx.senderOpenId} 已绑定个人 OpenAI 链接: ${url} (${model})`);
      return `个人 OpenAI 兼容 AI 绑定成功！\n链接：${url}\n模型：${model}\n之后你在群里 @机器人 或私聊都会走你自己的 AI。`;
    }

    if (mode === 'http' || mode === 'custom-http') {
      const apiKey = parts[3] || '';
      config = upsertUserRoute(config, ctx.senderOpenId, {
        type: 'custom-http',
        endpointUrl: url,
        apiKey,
      });
      addLog('INFO', `用户 ${ctx.senderOpenId} 已绑定个人 HTTP AI 链接: ${url}`);
      return `个人自定义 HTTP AI 绑定成功！\n链接：${url}\n之后你在群里 @机器人 或私聊都会转发到你的接口。`;
    }

    return '不支持的类型，请用 openai 或 http，例如：/bind openai https://api.deepseek.com/v1 deepseek-chat sk-xxx';
  }

  return null;
}

async function main() {
  if (!config.feishu.appId || !config.feishu.appSecret) {
    console.error('缺少飞书 App ID 或 App Secret，请先配置 config.local.json 或环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET');
    process.exit(1);
  }

  const domain = config.feishu.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
  const client = new lark.Client({
    appId: config.feishu.appId,
    appSecret: config.feishu.appSecret,
    domain,
  });

  startAdminServer({
    getConfig: () => config,
    updateConfig: (next) => {
      config = saveConfig(next);
      return config;
    },
    getStatus: () => ({ ...state }),
    getLogs: () => [...logs],
    getStats: () => stats.getSummary(),
    addLog,
  });

  watchConfigFile();

  try {
    const botRes = await client.request({
      method: 'GET',
      url: '/open-apis/bot/v3/info',
    });
    state.botOpenId = botRes?.bot?.open_id || '';
    state.botName = botRes?.bot?.app_name || '';
    addLog('INFO', `已获取机器人信息: name=${state.botName || '机器人'}, open_id=${state.botOpenId || '(未知)'}`);
  } catch (err) {
    addLog('WARN', `获取机器人 open_id 失败（不影响接收消息）: ${err.message}`);
  }

  async function replyFeishuMessage(messageId, text) {
    const safeText = String(text || '').slice(0, 15000);
    const res = await client.im.v1.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text: safeText }),
        reply_in_thread: Boolean(config.bot.replyInThread),
      },
    });
    return res?.data?.message_id || '';
  }

  async function updateOrReplyFeishuMessage(placeholderMessageId, originalMessageId, text) {
    const safeText = String(text || '').slice(0, 15000);
    if (placeholderMessageId) {
      try {
        await client.im.v1.message.update({
          path: { message_id: placeholderMessageId },
          data: {
            msg_type: 'text',
            content: JSON.stringify({ text: safeText }),
          },
        });
        return;
      } catch (err) {
        addLog('WARN', `原地更新占位消息失败，改用新回复发送: ${err.message}`);
      }
    }
    await replyFeishuMessage(originalMessageId, safeText);
  }

  async function processIncomingMessage(data) {
    const message = data?.message;
    const sender = data?.sender;
    if (!message || !message.message_id) return;
    if (sender?.sender_type === 'app') return;
    if (dedup.isDuplicate(message.message_id)) return;

    const chatType = message.chat_type || '';
    const chatId = message.chat_id || '';
    const senderOpenId = sender?.sender_id?.open_id || '';
    const mentions = message.mentions || [];

    if (chatType === 'group' && config.bot.requireMentionInGroup !== false) {
      if (!isBotMentioned(mentions)) return;
    } else if (chatType === 'p2p' && config.bot.allowP2P === false) {
      return;
    }

    const rawText = extractMessageText(message);
    let cleanText = cleanMentions(rawText, mentions);
    const hasDirectAttachment = ['file', 'image', 'media', 'audio', 'post'].includes(message.message_type);
    if (!cleanText && !hasDirectAttachment && !message.parent_id) return;

    const sessionKey = `${chatId}:${senderOpenId}`;
    const ctx = {
      chatId,
      chatType,
      senderOpenId,
      messageId: message.message_id,
      sessionKey,
    };

    // Check quick mode override prefixes: /deep <question> or /fast <question>
    let modelOverride = '';
    if (/^\/deep\s+/i.test(cleanText)) {
      modelOverride = 'pro';
      cleanText = cleanText.replace(/^\/deep\s+/i, '').trim();
    } else if (/^\/fast\s+/i.test(cleanText)) {
      modelOverride = 'flash';
      cleanText = cleanText.replace(/^\/fast\s+/i, '').trim();
    } else if (cleanText.startsWith('/')) {
      addLog('INFO', `收到指令 [${chatType}] chat=${chatId} user=${senderOpenId}: ${cleanText.slice(0, 120)}`);
      try {
        const commandReply = await handleSlashCommand(cleanText, ctx);
        if (commandReply !== null) {
          await replyFeishuMessage(message.message_id, commandReply);
          addLog('INFO', `已回复指令 [${cleanText.split(/\s+/)[0]}]`);
          return;
        }
      } catch (err) {
        addLog('ERROR', `指令处理失败: ${err.message}`);
        return;
      }
    }

    const { attachments, quotedText } = await collectMessageAttachments({
      client,
      message,
      cleanText,
      addLog,
    });

    if (!cleanText && attachments.length === 0) return;
    if (!cleanText && attachments.length > 0) {
      cleanText = '请读取并分析我发来的附件内容。';
    }

    addLog(
      'INFO',
      `收到消息 [${chatType}] chat=${chatId} user=${senderOpenId} attachments=${attachments.length}: ${cleanText.slice(0, 120)}`
    );

    const resolved = resolveAiProfile(config, ctx);
    const startedAt = Date.now();
    let placeholderMessageId = '';

    // Send a quick varied/free-form acknowledgement first when AI endpoint is configured.
    if (resolved.ai.endpointUrl || resolved.ai.command) {
      try {
        let ackText = '';
        if (attachments.length > 0 && config.bot.ackMode !== 'off') {
          const names = attachments.map((a) => `「${a.fileName}」`).join('、');
          ackText = `已收到附件 ${names} 并下载到本地，正在读取内容与深度分析中，请稍候…`;
        } else {
          ackText = await resolveAckText(config, resolved.ai, cleanText);
        }
        if (ackText) {
          placeholderMessageId = await replyFeishuMessage(message.message_id, ackText);
          addLog('INFO', `已发收到提示: ${ackText}`);
        }
      } catch (ackErr) {
        addLog('WARN', `发送收到提示失败（继续正常处理）: ${ackErr.message}`);
      }
    }

    try {
      const history = memory.getHistory(sessionKey, config.bot.historyTtlMinutes);

      const { reply: replyText, meta } = await generateAiReply(
        resolved.ai,
        {
          message: cleanText,
          chatId,
          chatType,
          senderOpenId,
          messageId: message.message_id,
          history,
          modelOverride,
          quotedText,
          attachments,
        },
        {
          timeoutMs: config.bot.timeoutMs,
          adminUrl: getAdminUrl(),
        }
      );

      if (resolved.ai.endpointUrl || resolved.ai.command) {
        memory.appendTurn(sessionKey, cleanText, replyText, config.bot.maxHistoryMessages);
      }

      await updateOrReplyFeishuMessage(placeholderMessageId, message.message_id, replyText);
      const latencyMs = Date.now() - startedAt;

      stats.record({
        ok: true,
        chatType,
        chatId,
        senderOpenId,
        question: cleanText,
        route: resolved.source,
        model: meta?.model || modelOverride || resolved.ai.model || '',
        conversationId: meta?.conversationId || '',
        latencyMs,
        inputTokens: meta?.inputTokens || 0,
        outputTokens: meta?.outputTokens || 0,
      });

      addLog(
        'INFO',
        `已回复 [${resolved.source}] (${(latencyMs / 1000).toFixed(1)}s${meta?.conversationId ? `, conv=${meta.conversationId.slice(0, 8)}` : ''}) -> ${replyText.slice(0, 120)}`
      );
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      stats.record({
        ok: false,
        chatType,
        chatId,
        senderOpenId,
        question: cleanText,
        route: resolved.source,
        model: modelOverride || resolved.ai.model || '',
        conversationId: '',
        latencyMs,
        error: err.message,
      });
      addLog('ERROR', `处理消息失败: ${err.message}`);
      try {
        await updateOrReplyFeishuMessage(
          placeholderMessageId,
          message.message_id,
          `抱歉，调用 AI 接口失败：${err.message}\n你可以检查配置面板 (${getAdminUrl()}) 或发送 /status 查看当前绑定。`
        );
      } catch (replyErr) {
        addLog('ERROR', `回复错误提示也失败: ${replyErr.message}`);
      }
    }
  }

  const eventDispatcher = new lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      // Return immediately so Feishu does not time out and retry the event.
      processIncomingMessage(data).catch((err) => {
        addLog('ERROR', `未捕获的消息处理异常: ${err.message}`);
      });
    },
  });

  const wsClient = new lark.WSClient({
    appId: config.feishu.appId,
    appSecret: config.feishu.appSecret,
    domain,
    loggerLevel: lark.LoggerLevel.info,
  });

  addLog('INFO', '正在建立飞书 WebSocket 长连接...');
  await wsClient.start({ eventDispatcher });
  state.wsReady = true;
  addLog('INFO', '飞书 WebSocket 长连接已建立，持续监控 @机器人 消息中');
}

main().catch((err) => {
  console.error('启动失败:', err);
  process.exit(1);
});
