import { spawn } from 'node:child_process';

function normalizeOpenAiUrl(endpointUrl) {
  const trimmed = String(endpointUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  if (trimmed.endsWith('/v1')) return `${trimmed}/chat/completions`;
  if (/\/v\d+(beta)?(\/openai)?$/i.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/chat/completions`;
}

function extractTextFromResponse(data) {
  if (typeof data === 'string') return data.trim();
  if (!data || typeof data !== 'object') return '';

  const directKeys = ['reply', 'text', 'answer', 'content', 'output', 'message'];
  for (const key of directKeys) {
    if (typeof data[key] === 'string' && data[key].trim()) {
      return data[key].trim();
    }
  }

  if (data.data && typeof data.data === 'object') {
    for (const key of directKeys) {
      if (typeof data.data[key] === 'string' && data.data[key].trim()) {
        return data.data[key].trim();
      }
    }
  }

  const choiceContent = data.choices?.[0]?.message?.content;
  if (typeof choiceContent === 'string' && choiceContent.trim()) {
    return choiceContent.trim();
  }
  if (Array.isArray(choiceContent)) {
    const joined = choiceContent
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('')
      .trim();
    if (joined) return joined;
  }

  return '';
}

async function callOpenAiCompatible(ai, context, timeoutMs) {
  const url = normalizeOpenAiUrl(ai.endpointUrl);
  if (!url) {
    return { ok: false, unconfigured: true };
  }

  const messages = [];
  if (ai.systemPrompt && ai.systemPrompt.trim()) {
    messages.push({ role: 'system', content: ai.systemPrompt.trim() });
  }
  for (const msg of context.history || []) {
    if (msg?.role && msg?.content) {
      messages.push({ role: msg.role, content: msg.content });
    }
  }
  let userContent = context.message;
  if (context.quotedText) {
    userContent = `[引用消息]\n${context.quotedText}\n\n[用户提问]\n${userContent}`;
  }
  if (Array.isArray(context.attachments) && context.attachments.length > 0) {
    const list = context.attachments
      .map((a) => `- ${a.fileName} (${a.sizeBytes} bytes, path: ${a.localPath})`)
      .join('\n');
    userContent += `\n\n[已下载到本地的附件]\n${list}`;
  }
  messages.push({ role: 'user', content: userContent });

  const headers = {
    'Content-Type': 'application/json',
    ...(ai.extraHeaders || {}),
  };
  if (ai.apiKey && ai.apiKey.trim()) {
    headers.Authorization = `Bearer ${ai.apiKey.trim()}`;
  }

  const model = context.modelOverride || ai.model || 'gpt-4o-mini';
  const body = {
    model,
    messages,
  };
  if (typeof ai.temperature === 'number' && Number.isFinite(ai.temperature)) {
    body.temperature = ai.temperature;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const errMsg = parsed?.error?.message || parsed?.message || rawText.slice(0, 300);
      throw new Error(`HTTP ${res.status}: ${errMsg}`);
    }

    const reply = extractTextFromResponse(parsed ?? rawText);
    if (!reply) {
      throw new Error('AI 接口返回为空，未找到可解析的回复文本');
    }
    return {
      ok: true,
      reply,
      meta: {
        model: parsed?.model || model,
        inputTokens: Number(parsed?.usage?.prompt_tokens) || 0,
        outputTokens: Number(parsed?.usage?.completion_tokens) || 0,
        conversationId: '',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callCustomHttp(ai, context, timeoutMs) {
  const url = String(ai.endpointUrl || '').trim();
  if (!url) {
    return { ok: false, unconfigured: true };
  }

  const headers = {
    'Content-Type': 'application/json',
    ...(ai.extraHeaders || {}),
  };
  if (ai.apiKey && ai.apiKey.trim() && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${ai.apiKey.trim()}`;
  }

  const model = context.modelOverride || ai.model || '';
  const payload = {
    message: context.message,
    prompt: context.message,
    text: context.message,
    chatId: context.chatId || '',
    chatType: context.chatType || '',
    senderOpenId: context.senderOpenId || '',
    messageId: context.messageId || '',
    model,
    systemPrompt: ai.systemPrompt || '',
    history: context.history || [],
    quotedText: context.quotedText || '',
    attachments: context.attachments || [],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const errMsg = parsed?.error?.message || parsed?.error || parsed?.message || rawText.slice(0, 300);
      throw new Error(`HTTP ${res.status}: ${errMsg}`);
    }

    const reply = extractTextFromResponse(parsed ?? rawText);
    if (!reply) {
      throw new Error('自定义 AI 接口返回为空');
    }
    return {
      ok: true,
      reply,
      meta: {
        model: parsed?.model || parsed?.meta?.model || model,
        inputTokens: Number(parsed?.inputTokens ?? parsed?.meta?.inputTokens) || 0,
        outputTokens: Number(parsed?.outputTokens ?? parsed?.meta?.outputTokens) || 0,
        conversationId: String(parsed?.conversationId || parsed?.meta?.conversationId || ''),
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callLocalCommand(ai, context, timeoutMs) {
  const command = String(ai.command || '').trim();
  if (!command) {
    return { ok: false, unconfigured: true };
  }
  const args = Array.isArray(ai.commandArgs) ? ai.commandArgs.map(String) : [];

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: true,
      env: {
        ...process.env,
        FEISHU_MESSAGE_JSON: JSON.stringify({
          message: context.message,
          personaId: ai.personaId || '',
          systemPrompt: ai.systemPrompt || '',
          chatId: context.chatId || '',
          chatType: context.chatType || '',
          senderOpenId: context.senderOpenId || '',
          history: context.history || [],
        }),
      },
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`本地命令执行超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`命令退出码 ${code}: ${stderr.trim().slice(0, 300)}`));
        return;
      }
      const reply = stdout.trim();
      if (!reply) {
        reject(new Error('本地命令未输出任何回复内容'));
        return;
      }
      resolve({
        ok: true,
        reply,
        meta: { model: command, inputTokens: 0, outputTokens: 0, conversationId: '' },
      });
    });

    child.stdin.write(context.message, 'utf8');
    child.stdin.end();
  });
}

export async function generateAiReply(ai, context, options = {}) {
  const timeoutMs = options.timeoutMs || 180000;
  const adminUrl = options.adminUrl || 'http://127.0.0.1:3789';
  const type = ai?.type || 'openai-compatible';

  let result;
  if (type === 'custom-http') {
    result = await callCustomHttp(ai, context, timeoutMs);
  } else if (type === 'command') {
    result = await callLocalCommand(ai, context, timeoutMs);
  } else {
    result = await callOpenAiCompatible(ai, context, timeoutMs);
  }

  if (result?.unconfigured) {
    return {
      reply:
        `收到你的消息：「${context.message}」\n\n` +
        `机器人长连接已在线，但当前还没有绑定 AI 接口链接。\n` +
        `1. 打开配置面板：${adminUrl} 填入任意 OpenAI 兼容或自定义 AI HTTP 链接即可热生效；\n` +
        `2. 或者直接私聊机器人发送：\n` +
        `/bind openai <你的AI链接> <模型名> <API_KEY>\n` +
        `/bind http <你的自定义AI接口URL>`,
      meta: { model: 'unconfigured', inputTokens: 0, outputTokens: 0, conversationId: '' },
    };
  }

  return {
    reply: result.reply,
    meta: result.meta || { model: ai?.model || '', inputTokens: 0, outputTokens: 0, conversationId: '' },
  };
}
