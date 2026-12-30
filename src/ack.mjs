export const DEFAULT_ACK_TEMPLATES = [
  '已收到问题，正在收集信息与深度思考中，请稍候…',
  '收到啦，正在梳理思路并核对相关细节，稍等片刻…',
  '问题已收到，正在认真分析中，马上整理回复给你…',
  '已接单，正在整合上下文并深入推演，稍后给出完整答复…',
  '收到你的提问，正在查阅与分析相关信息中…',
];

const CONTEXTUAL_HINTS = [
  {
    pattern: /(报错|bug|错误|异常|代码|脚本|函数|接口|api|debug|崩溃|失败)/i,
    messages: [
      '已收到问题，正在排查逻辑与定位关键细节中，请稍候…',
      '收到，正在分析代码与报错上下文，稍后给出排查结论…',
    ],
  },
  {
    pattern: /(对比|方案|架构|设计|选型|建议|规划|优化|怎么选)/i,
    messages: [
      '已收到需求，正在综合评估方案利弊并进行深度思考中…',
      '收到啦，正在拆解需求并梳理可行方案，请稍等片刻…',
    ],
  },
  {
    pattern: /(查|搜索|调研|资料|总结|汇总|新闻|文档|是什么|原理)/i,
    messages: [
      '已收到问题，正在收集与交叉核对相关信息中，稍等片刻…',
      '收到，正在检索资料并整理重点，马上回复你…',
    ],
  },
];

let lastPick = '';

function pickWithoutRepeat(list) {
  const candidates = list.filter((item) => item && item.trim());
  if (candidates.length === 0) return DEFAULT_ACK_TEMPLATES[0];
  if (candidates.length === 1) return candidates[0];
  const filtered = candidates.filter((item) => item !== lastPick);
  const pool = filtered.length > 0 ? filtered : candidates;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  lastPick = chosen;
  return chosen;
}

export function pickPresetAck(userMessage, customTemplates) {
  const templates =
    Array.isArray(customTemplates) && customTemplates.length > 0
      ? customTemplates
      : DEFAULT_ACK_TEMPLATES;

  const text = String(userMessage || '');
  // 50% chance to use contextual hint when keywords match, otherwise rotate through templates.
  for (const rule of CONTEXTUAL_HINTS) {
    if (rule.pattern.test(text) && Math.random() < 0.65) {
      return pickWithoutRepeat(rule.messages);
    }
  }
  return pickWithoutRepeat(templates);
}

function buildAckEndpointUrl(ai) {
  const raw = String(ai?.endpointUrl || '').trim();
  if (!raw) return '';
  if (ai?.type === 'custom-http') {
    if (raw.endsWith('/chat')) {
      return `${raw.slice(0, -5)}/ack`;
    }
    return '';
  }
  return '';
}

async function generateFreeformAck(ai, userMessage, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (ai?.type === 'custom-http') {
      const ackUrl = buildAckEndpointUrl(ai);
      if (!ackUrl) return '';
      const headers = {
        'Content-Type': 'application/json',
        ...(ai.extraHeaders || {}),
      };
      if (ai.apiKey && !headers.Authorization && !headers.authorization) {
        headers.Authorization = `Bearer ${ai.apiKey}`;
      }
      const res = await fetch(ackUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: userMessage }),
        signal: controller.signal,
      });
      if (!res.ok) return '';
      const data = await res.json();
      return String(data?.ack || data?.reply || '').trim();
    }

    if (ai?.type === 'openai-compatible' && ai?.endpointUrl) {
      const base = String(ai.endpointUrl).trim().replace(/\/+$/, '');
      const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
      const headers = {
        'Content-Type': 'application/json',
        ...(ai.extraHeaders || {}),
      };
      if (ai.apiKey) {
        headers.Authorization = `Bearer ${ai.apiKey}`;
      }
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: ai.model || 'gpt-4o-mini',
          max_tokens: 60,
          temperature: 0.9,
          messages: [
            {
              role: 'system',
              content:
                '你正在飞书群里给用户发一条简短的“已收到、正在处理中”的过渡提示。只输出 1 句自然的话（15~32字），体现你已收到并正在收集信息或深度思考，不要直接回答问题本身，也不要加引号。',
            },
            { role: 'user', content: userMessage },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) return '';
      const data = await res.json();
      return String(data?.choices?.[0]?.message?.content || '').trim();
    }
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
  return '';
}

export async function resolveAckText(config, ai, userMessage) {
  const mode = config?.bot?.ackMode || 'ai';
  if (mode === 'off') return '';

  const fallback = pickPresetAck(userMessage, config?.bot?.ackTemplates);
  if (mode === 'preset') {
    return fallback;
  }

  // mode === 'ai': try fast free-form generation with tight timeout, fallback to varied preset.
  const freeform = await generateFreeformAck(
    ai,
    userMessage,
    Number(config?.bot?.ackTimeoutMs) || 3500
  );
  if (freeform && freeform.length <= 120) {
    return freeform;
  }
  return fallback;
}
