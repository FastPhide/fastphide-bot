export class EventDeduplicator {
  constructor(ttlMs = 10 * 60 * 1000) {
    this.ttlMs = ttlMs;
    this.seen = new Map();
  }

  isDuplicate(eventKey) {
    if (!eventKey) return false;
    const now = Date.now();
    this.prune(now);
    if (this.seen.has(eventKey)) {
      return true;
    }
    this.seen.set(eventKey, now);
    return false;
  }

  prune(now = Date.now()) {
    for (const [key, ts] of this.seen.entries()) {
      if (now - ts > this.ttlMs) {
        this.seen.delete(key);
      }
    }
  }
}

export class ChatMemory {
  constructor() {
    this.sessions = new Map();
  }

  getHistory(sessionKey, ttlMinutes = 120) {
    const entry = this.sessions.get(sessionKey);
    if (!entry) return [];
    if (Date.now() - entry.updatedAt > ttlMinutes * 60 * 1000) {
      this.sessions.delete(sessionKey);
      return [];
    }
    return [...entry.messages];
  }

  appendTurn(sessionKey, userText, assistantText, maxHistoryMessages = 12) {
    if (maxHistoryMessages <= 0) return;
    const existing = this.sessions.get(sessionKey)?.messages || [];
    const next = [
      ...existing,
      { role: 'user', content: userText },
      { role: 'assistant', content: assistantText },
    ];
    const trimmed = next.slice(-maxHistoryMessages);
    this.sessions.set(sessionKey, {
      updatedAt: Date.now(),
      messages: trimmed,
    });
  }

  clear(sessionKey) {
    this.sessions.delete(sessionKey);
  }
}
