import { extractPlainTextFromAnyMessage } from './attachments.mjs';

const timestampFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
});
const historyError = '无法读取群历史消息，请检查机器人是否已入群并获授权读取群消息（im:message:readonly、im:message.group_msg），或稍后重试。';
const MAX_PAGES = 5;

export function senderTag(id, type = 'user') {
  return `[${type === 'app' ? 'app' : 'user'}:${id ? String(id).slice(-6) : '未知'}]`;
}

export function isGroupHistoryQuestion(text) {
  const history = /群消息|群聊记录|聊天记录|聊天内容|群发言|(?:最近|刚才|刚刚|今天|上面)的?\s*(?:\d+\s*条\s*)?(?:消息|对话|讨论|发言)|\bchat (?:history|messages)\b/i;
  const group = /群聊|群里|群内|群中|本群|这个群|群的(?:聊天|消息|讨论|发言)|(?:刚才|最近)大家|\b(?:group chat|this (?:chat|group|channel))\b/i;
  const attachment = /文件|附件|文档|表格|图片|截图|视频|\b(?:file|attachment|document|image|pdf|pptx?|xlsx?)\b/i;
  if (!history.test(text) && (!group.test(text) || attachment.test(text))) return false;
  const analysis = /总结|汇总|概括|归纳|梳理|回顾|摘要|分析|统计|盘点|数一数|多少(?:条|人|次)|几条|谁.{0,12}最(?:多|活跃)|(?:聊|讨论|说)了?些?(?:什么|啥|哪些)/;
  return analysis.test(text) || /\b(?:summari[sz]e|summary|recap|analy[sz]e|count|how many|most active|statistics|stats|what did we discuss)\b/i.test(text);
}

function readMessage(item) {
  if (!['text', 'post'].includes(item.msg_type)) return null;
  const text = extractPlainTextFromAnyMessage(item.msg_type, item.body?.content)
    .replace(/@_user_\d+/g, ' ').replace(/fp_[\w-]{43}/g, '[已隐藏]').replace(/\s+/g, ' ').trim();
  if (!text || /\/bind\b/i.test(text)) return null;
  const date = new Date(Number(item.create_time));
  return {
    messageId: item.message_id,
    timestamp: Number.isFinite(date.getTime()) ? timestampFormat.format(date) : '时间未知',
    senderTag: senderTag(item.sender?.id || item.sender?.open_id, item.sender?.sender_type),
    text,
  };
}

export async function fetchRecentGroupMessages(client, chatId, {
  limit = 50, excludeMessageId, excludeMessageIds = [], maxChars = 12000,
} = {}) {
  const count = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 50;
  const seen = new Set([excludeMessageId, ...excludeMessageIds]);
  const tokens = new Set();
  const messages = [];
  const lines = [];
  let remaining = Math.max(0, Math.trunc(maxChars) || 0);
  let pageToken;
  let truncated = false;
  try {
    while (messages.length < count) {
      const result = await client.im.v1.message.list({ params: {
        container_id_type: 'chat', container_id: chatId, sort_type: 'ByCreateTimeDesc',
        page_size: Math.min(50, count - messages.length),
        ...(pageToken ? { page_token: pageToken } : {}),
      } });
      if (result?.code || !result?.data) throw new Error(historyError);
      const { items = [], has_more, page_token } = result.data;
      for (const item of items) {
        if (!item || item.deleted || (item.chat_id && item.chat_id !== chatId)) continue;
        if (item.message_id && seen.has(item.message_id)) continue;
        if (item.message_id) seen.add(item.message_id);
        const message = readMessage(item);
        if (!message) continue;
        const prefix = `[${message.timestamp}] ${message.senderTag} `;
        const line = prefix + message.text;
        if (messages.length === count || line.length > remaining) {
          truncated = true;
          if (!messages.length && remaining > 0) {
            const label = prefix.length < remaining ? prefix : '';
            message.text = message.text.slice(0, remaining - label.length).replace(/[\uD800-\uDBFF]$/, '');
            messages.push(message);
            lines.push(label + message.text);
          }
          break;
        }
        messages.push(message);
        lines.push(line);
        remaining -= line.length + 1;
      }
      if (truncated || !has_more) break;
      if (messages.length === count || !page_token || tokens.has(page_token) || tokens.size >= MAX_PAGES - 1) {
        truncated = true;
        break;
      }
      tokens.add(page_token);
      pageToken = page_token;
    }
  } catch {
    return { messages: [], formatted: '', truncated: false, error: historyError };
  }
  return { messages: messages.reverse(), formatted: lines.reverse().join('\n'), truncated, error: null };
}
