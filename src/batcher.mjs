import path from 'node:path';
import { createHash } from 'node:crypto';
import { DATA_DIR } from './config.mjs';
import { readRecords, updateRecords } from './storage.mjs';

export class MessageBatcher {
  constructor({ quietWindowMs = 1500, maxCollectMs = 6000, onBatch, onError = console.error,
    perChatLimit = 100, maxChats = 100 } = {}) {
    this.quietWindowMs = quietWindowMs;
    this.maxCollectMs = maxCollectMs;
    this.onBatch = onBatch;
    this.onError = onError;
    this.perChatLimit = perChatLimit;
    this.maxChats = maxChats;
    this.pending = new Map();
    this.events = new Map();
    this.waiters = new Set();
    this.cursor = 0;
  }

  push(item, options = {}) {
    const { chatId, chatType, senderOpenId, messageId, text } = item;
    const now = Date.now();
    const cursor = this.cursor = Math.max(now * 1000, this.cursor + 1);
    const events = this.events.get(chatId) || [];
    // Don't expose SDK objects, prompts, local paths or AI credentials to read clients.
    events.push({ cursor, time: now, chatId, chatType, senderOpenId, messageId, text });
    if (events.length > this.perChatLimit) events.shift();
    this.events.delete(chatId);
    this.events.set(chatId, events);
    if (this.events.size > this.maxChats) this.events.delete(this.events.keys().next().value);
    for (const wake of this.waiters) wake();

    if (!this.onBatch) return;
    const quiet = options.quietWindowMs ?? this.quietWindowMs;
    const max = options.maxCollectMs ?? this.maxCollectMs;
    let batch = this.pending.get(chatId);
    if (batch && (batch.senderOpenId !== senderOpenId || !senderOpenId ||
        batch.modelOverride !== item.modelOverride || now >= batch.expiresAt)) {
      this.flush(chatId);
      batch = null;
    }
    if (!batch) {
      batch = { senderOpenId, modelOverride: item.modelOverride, deadline: now + max, items: [] };
      this.pending.set(chatId, batch);
    }
    batch.items.push(item);
    clearTimeout(batch.timer);
    const delay = Math.min(quiet, batch.deadline - now);
    if (delay <= 0) return this.flush(chatId);
    batch.expiresAt = now + delay;
    batch.timer = setTimeout(() => this.flush(chatId), delay);
  }

  flush(chatId) {
    const batch = this.pending.get(chatId);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.pending.delete(chatId);
    const { items } = batch;
    const text = items.map(item => item.text).filter(Boolean).join('\n');
    try {
      return Promise.resolve(this.onBatch({ ...items.at(-1), items, text })).catch(this.onError);
    } catch (err) {
      this.onError(err);
    }
  }

  listChats() {
    return [...this.events.values()].reverse().map(events => {
      const { chatId, chatType, time, cursor } = events.at(-1);
      return { chatId, chatType, time, cursor, count: events.length };
    });
  }

  hasMessage(chatId, messageId) {
    return this.events.get(chatId)?.some(event => event.messageId === messageId) || false;
  }

  getRecentMessages({ chatId, after, limit = 20, allowedChatIds = [] } = {}) {
    const events = chatId ? this.events.get(chatId) || [] : [...this.events.values()]
      .filter(rows => !allowedChatIds.length || allowedChatIds.includes(rows[0].chatId))
      .flat().sort((a, b) => a.cursor - b.cursor);
    if (chatId && allowedChatIds.length && !allowedChatIds.includes(chatId)) return [];
    return after == null ? events.slice(-limit) : events.filter(e => e.cursor > after).slice(0, limit);
  }

  waitForMessages({ after = this.cursor, timeoutMs = 25000, signal, ...filter } = {}) {
    return new Promise(resolve => {
      const finish = (messages = []) => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        signal?.removeEventListener('abort', abort);
        resolve(messages);
      };
      const abort = () => finish();
      const wake = () => {
        const messages = this.getRecentMessages({ ...filter, after });
        if (messages.length) finish(messages);
      };
      const timer = setTimeout(abort, timeoutMs);
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      this.waiters.add(wake);
      wake();
    });
  }
}

export class ReceiptStore {
  constructor(dataDir = DATA_DIR) {
    this.file = path.join(dataDir, 'receipts.json');
    this.inflight = new Map();
  }

  async replyOnce(identity, send) {
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const receipt = readRecords(this.file).find(row => row.key === key);
    if (receipt) return { messageId: receipt.messageId, duplicate: true };
    const pending = this.inflight.get(key);
    if (pending) return { messageId: await pending, duplicate: true };

    const task = Promise.resolve().then(send).then(messageId => {
      updateRecords(this.file, rows => [{ key, messageId, time: Date.now() }, ...rows].slice(0, 500));
      return messageId;
    });
    this.inflight.set(key, task);
    try {
      return { messageId: await task, duplicate: false };
    } finally {
      this.inflight.delete(key);
    }
  }
}
