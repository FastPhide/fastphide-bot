import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ROOT_DIR } from './config.mjs';

export const DOWNLOADS_DIR = path.join(ROOT_DIR, 'downloads');

const FILE_HINT_PATTERN =
  /(文件|附件|文档|表格|excel|xlsx|xls|csv|pdf|word|docx|ppt|pptx|图片|截图|照片|音频|视频|压缩包|zip|rar|日志|log|刚才|上面|这个|那份|那个|读一下|读取|看一下|看下|分析|总结|解析)/i;

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'video/mp4': '.mp4',
};

function sanitizeFileName(name, fallback = 'attachment') {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function extractPlainTextFromAnyMessage(msgType, rawContent) {
  const parsed = parseJsonSafe(rawContent);
  if (!parsed) return typeof rawContent === 'string' ? rawContent.trim() : '';

  if (msgType === 'text') {
    return String(parsed.text || '').trim();
  }
  if (msgType === 'post') {
    const body = parsed.content ? parsed : parsed.zh_cn || parsed.en_us || {};
    const title = body.title ? `${body.title}\n` : '';
    const blocks = Array.isArray(body.content) ? body.content : [];
    const lines = [];
    for (const row of blocks) {
      if (!Array.isArray(row)) continue;
      const line = row
        .map((item) => {
          if (item.tag === 'text') return item.text || '';
          if (item.tag === 'a') return item.text || item.href || '';
          if (item.tag === 'code_block') return item.text || '';
          return '';
        })
        .join('');
      if (line.trim()) lines.push(line.trim());
    }
    return `${title}${lines.join('\n')}`.trim();
  }
  if (msgType === 'file') {
    return `[文件] ${parsed.file_name || parsed.file_key || ''}`.trim();
  }
  if (msgType === 'image') {
    return `[图片] ${parsed.image_key || ''}`.trim();
  }
  if (msgType === 'media') {
    return `[视频] ${parsed.file_name || parsed.file_key || ''}`.trim();
  }
  if (msgType === 'audio') {
    return `[语音] ${parsed.file_key || ''}`.trim();
  }
  return '';
}

function extractResourceDescriptors(messageId, msgType, rawContent, source) {
  const parsed = parseJsonSafe(rawContent);
  if (!parsed || !messageId) return [];
  const items = [];

  if (msgType === 'file' && parsed.file_key) {
    items.push({
      messageId,
      fileKey: parsed.file_key,
      resourceType: 'file',
      fileName: parsed.file_name || `${parsed.file_key}.bin`,
      source,
    });
  } else if (msgType === 'image' && parsed.image_key) {
    items.push({
      messageId,
      fileKey: parsed.image_key,
      resourceType: 'image',
      fileName: `${parsed.image_key}.png`,
      source,
    });
  } else if (msgType === 'media' && parsed.file_key) {
    items.push({
      messageId,
      fileKey: parsed.file_key,
      resourceType: 'file',
      fileName: parsed.file_name || `${parsed.file_key}.mp4`,
      source,
    });
  } else if (msgType === 'audio' && parsed.file_key) {
    items.push({
      messageId,
      fileKey: parsed.file_key,
      resourceType: 'file',
      fileName: `${parsed.file_key}.opus`,
      source,
    });
  } else if (msgType === 'post') {
    const body = parsed.content ? parsed : parsed.zh_cn || parsed.en_us || {};
    const blocks = Array.isArray(body.content) ? body.content : [];
    let imgIndex = 1;
    for (const row of blocks) {
      if (!Array.isArray(row)) continue;
      for (const node of row) {
        if (node?.tag === 'img' && node.image_key) {
          items.push({
            messageId,
            fileKey: node.image_key,
            resourceType: 'image',
            fileName: `post_image_${imgIndex}_${node.image_key}.png`,
            source,
          });
          imgIndex += 1;
        }
      }
    }
  }

  return items;
}

async function downloadSingleResource(client, desc) {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
  const res = await client.im.v1.messageResource.get({
    path: {
      message_id: desc.messageId,
      file_key: desc.fileKey,
    },
    params: {
      type: desc.resourceType,
    },
  });

  const contentType = String(res?.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
  let safeName = sanitizeFileName(desc.fileName, desc.fileKey);
  if (!path.extname(safeName) && MIME_TO_EXT[contentType]) {
    safeName += MIME_TO_EXT[contentType];
  } else if (desc.resourceType === 'image' && contentType && MIME_TO_EXT[contentType]) {
    const ext = MIME_TO_EXT[contentType];
    if (!safeName.toLowerCase().endsWith(ext)) {
      safeName = safeName.replace(/\.[^.]+$/, '') + ext;
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const destPath = path.join(DOWNLOADS_DIR, `${stamp}_${safeName}`);

  if (typeof res?.writeFile === 'function') {
    await res.writeFile(destPath);
  } else if (typeof res?.getReadableStream === 'function') {
    await pipeline(res.getReadableStream(), fs.createWriteStream(destPath));
  } else {
    throw new Error('Unexpected messageResource.get response format');
  }

  const stat = fs.statSync(destPath);
  return {
    fileName: safeName,
    localPath: destPath,
    resourceType: desc.resourceType,
    contentType: contentType || 'application/octet-stream',
    sizeBytes: stat.size,
    messageId: desc.messageId,
    source: desc.source,
  };
}

export async function collectMessageAttachments({ client, message, cleanText, addLog }) {
  const descriptors = [];
  let quotedText = '';

  // 1. Direct attachments on the current message (DM file/image or post with embedded images)
  descriptors.push(
    ...extractResourceDescriptors(
      message.message_id,
      message.message_type,
      message.content,
      'current-message'
    )
  );

  // 2. Quoted / replied parent message (most common in Feishu groups)
  if (message.parent_id) {
    try {
      const parentRes = await client.im.v1.message.get({
        path: { message_id: message.parent_id },
      });
      const parentItem = parentRes?.data?.items?.[0];
      if (parentItem) {
        const parentType = parentItem.msg_type || '';
        const parentContent = parentItem.body?.content || '';
        quotedText = extractPlainTextFromAnyMessage(parentType, parentContent);
        descriptors.push(
          ...extractResourceDescriptors(
            parentItem.message_id,
            parentType,
            parentContent,
            'quoted-message'
          )
        );
      }
    } catch (err) {
      addLog?.('WARN', `拉取引用消息 (${message.parent_id}) 失败: ${err.message}`);
    }
  }

  // 3. If no direct/quoted file yet, and user's text refers to a file/image, look up recent chat files
  if (descriptors.length === 0 && message.chat_id && FILE_HINT_PATTERN.test(cleanText || '')) {
    try {
      const listRes = await client.im.v1.message.list({
        params: {
          container_id_type: 'chat',
          container_id: message.chat_id,
          page_size: 12,
          sort_type: 'ByCreateTimeDesc',
        },
      });
      const items = listRes?.data?.items || [];
      const nowMs = Date.now();
      for (const item of items) {
        if (!item?.message_id || item.message_id === message.message_id) continue;
        const createMs = Number(item.create_time) || 0;
        if (createMs && nowMs - createMs > 30 * 60 * 1000) continue;
        const found = extractResourceDescriptors(
          item.message_id,
          item.msg_type,
          item.body?.content,
          'recent-chat-file'
        );
        if (found.length > 0) {
          descriptors.push(...found);
          break;
        }
      }
    } catch (err) {
      addLog?.('WARN', `回溯群聊最近文件失败: ${err.message}`);
    }
  }

  // Deduplicate by messageId + fileKey and download up to 5 attachments
  const unique = [];
  const seenKeys = new Set();
  for (const d of descriptors) {
    const key = `${d.messageId}:${d.fileKey}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    unique.push(d);
    if (unique.length >= 5) break;
  }

  const attachments = [];
  for (const desc of unique) {
    try {
      const downloaded = await downloadSingleResource(client, desc);
      attachments.push(downloaded);
      addLog?.(
        'INFO',
        `已下载聊天附件 [${desc.source}]: ${downloaded.fileName} (${downloaded.sizeBytes} bytes) -> ${downloaded.localPath}`
      );
    } catch (err) {
      addLog?.('WARN', `下载附件 ${desc.fileName} 失败: ${err.message}`);
    }
  }

  return { attachments, quotedText };
}
