import crypto from 'node:crypto';
import http from 'node:http';
import { pickPresetAck } from './ack.mjs';

const HOST = process.env.AGY_ADAPTER_HOST || '127.0.0.1';
const PORT = Number(process.env.AGY_ADAPTER_PORT || 3790);
const HOST_CONVERSATION_ID = process.env.ANTIGRAVITY_CONVERSATION_ID || 'current-conversation';
const DEFAULT_MODEL_LABEL = process.env.AGY_ADAPTER_MODEL || 'antigravity-host-session';
const JOB_TIMEOUT_MS = Number(process.env.AGY_ADAPTER_TIMEOUT_MS || 240000);

// Pending jobs waiting to be picked up by the host conversation waiter.
const pendingQueue = [];
// Active jobs awaiting a reply from the host conversation (jobId -> { job, resolve, reject, timer }).
const inflightJobs = new Map();
// Active long-poll waiter response objects.
const waiters = [];

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function dispatchToWaiters() {
  while (pendingQueue.length > 0 && waiters.length > 0) {
    const waiterRes = waiters.shift();
    if (!waiterRes || waiterRes.writableEnded || waiterRes.destroyed) {
      continue;
    }
    const job = pendingQueue.shift();
    sendJson(waiterRes, 200, { job });
  }
}

function enqueueChatJob(payload) {
  const userMsg = String(payload.message || payload.prompt || payload.text || '').trim();
  if (!userMsg) {
    return Promise.reject(new Error('Empty message'));
  }

  const jobId = crypto.randomUUID();
  const job = {
    jobId,
    createdAt: new Date().toISOString(),
    message: userMsg,
    chatId: payload.chatId || '',
    chatType: payload.chatType || '',
    senderOpenId: payload.senderOpenId || '',
    messageId: payload.messageId || '',
    model: payload.model || DEFAULT_MODEL_LABEL,
    systemPrompt: payload.systemPrompt || '',
    history: Array.isArray(payload.history) ? payload.history.slice(-10) : [],
    quotedText: payload.quotedText || '',
    attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      inflightJobs.delete(jobId);
      const qIdx = pendingQueue.findIndex((j) => j.jobId === jobId);
      if (qIdx >= 0) pendingQueue.splice(qIdx, 1);
      reject(new Error(`等待当前主机对话回复超时 (${Math.round(JOB_TIMEOUT_MS / 1000)}s)`));
    }, JOB_TIMEOUT_MS);

    inflightJobs.set(jobId, { job, resolve, reject, timer });
    pendingQueue.push(job);
    console.log(
      `[antigravity-adapter] queued job=${jobId.slice(0, 8)} [${job.chatType || 'chat'}] "${job.message.slice(0, 60)}" (waiters=${waiters.length})`
    );
    dispatchToWaiters();
  });
}

function buildContextualAck(message) {
  const text = String(message || '').trim();
  const topicMatch = text.match(/[A-Za-z0-9_\-./]{2,24}|[\u4e00-\u9fa5]{2,10}/);
  const topic = topicMatch ? topicMatch[0] : '';
  const tailored = topic
    ? [
        `已收到关于「${topic}」的问题，正在收集信息并深度思考中，请稍候…`,
        `收到啦，正在围绕「${topic}」梳理思路与核对细节，马上回复你…`,
        `问题已收到，正在认真分析「${topic}」相关内容，稍等片刻…`,
      ]
    : [];

  if (tailored.length > 0 && Math.random() < 0.7) {
    return tailored[Math.floor(Math.random() * tailored.length)];
  }
  return pickPresetAck(text);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        mode: 'host-conversation-inbox',
        hostConversationId: HOST_CONVERSATION_ID,
        activeWaiters: waiters.length,
        pendingCount: pendingQueue.length,
        inflightCount: inflightJobs.size,
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/pending') {
      sendJson(res, 200, {
        pending: pendingQueue,
        inflight: Array.from(inflightJobs.values()).map((x) => x.job),
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/wait') {
      if (pendingQueue.length > 0) {
        const job = pendingQueue.shift();
        sendJson(res, 200, { job });
        return;
      }
      req.setTimeout(0);
      res.setTimeout(0);
      waiters.push(res);
      req.on('close', () => {
        const idx = waiters.indexOf(res);
        if (idx >= 0) waiters.splice(idx, 1);
      });
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/reply/')) {
      const jobId = decodeURIComponent(url.pathname.slice('/reply/'.length)).trim();
      const entry = inflightJobs.get(jobId);
      if (!entry) {
        sendJson(res, 404, { error: `Unknown or expired jobId: ${jobId}` });
        return;
      }
      const body = await readJsonBody(req);
      const reply = String(body.reply || body.text || '').trim();
      if (!reply) {
        sendJson(res, 400, { error: 'Reply text cannot be empty' });
        return;
      }
      clearTimeout(entry.timer);
      inflightJobs.delete(jobId);
      entry.resolve({
        reply,
        conversationId: HOST_CONVERSATION_ID,
        model: body.model || DEFAULT_MODEL_LABEL,
        inputTokens: Number(body.inputTokens) || 0,
        outputTokens: Number(body.outputTokens) || 0,
      });
      console.log(`[antigravity-adapter] completed job=${jobId.slice(0, 8)} (${reply.length} chars)`);
      sendJson(res, 200, { ok: true, jobId });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/ack') {
      const payload = await readJsonBody(req);
      sendJson(res, 200, { ack: buildContextualAck(payload.message) });
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/chat' || url.pathname === '/')) {
      const payload = await readJsonBody(req);
      const result = await enqueueChatJob(payload);
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    console.error('[antigravity-adapter] error:', err.message);
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

// Allow indefinite long-poll connections from the host conversation waiter.
server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 0;

server.listen(PORT, HOST, () => {
  console.log(
    `[antigravity-adapter] inbox mode listening on http://${HOST}:${PORT}/chat (hostConversation=${HOST_CONVERSATION_ID})`
  );
});
