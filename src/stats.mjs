import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';

const MAX_RECENT_SESSIONS = 100;

function todayKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function emptyUsage() {
  return { requests: 0, success: 0, errors: 0, totalLatencyMs: 0, inputTokens: 0, outputTokens: 0 };
}

function createChat(previous) {
  return { ...emptyUsage(), chatType: '', lastActiveAt: '', ...previous, users: Object.assign(Object.create(null), previous?.users) };
}

function summarizeChat(chatId, chat) {
  const measured = chat.success + chat.errors;
  return {
    chatId, ...chat, users: { ...chat.users }, uniqueUsers: Object.keys(chat.users).length,
    avgLatencyMs: measured ? Math.round(chat.totalLatencyMs / measured) : 0,
    successRate: measured ? `${(100 * chat.success / measured).toFixed(1)}%` : '—',
  };
}

function createEmptyStore() {
  return {
    startedAt: new Date().toISOString(),
    totals: emptyUsage(),
    byDay: {},
    byUser: {},
    byChat: Object.create(null),
    byRoute: {},
    recentSessions: [],
  };
}

export class StatsStore {
  constructor(dataDir = DATA_DIR) {
    this.file = path.join(dataDir, 'stats.json');
    this.data = this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        const byChat = Object.create(null);
        for (const [chatId, chat] of Object.entries(parsed.byChat || {})) byChat[chatId] = createChat(chat);
        return {
          ...createEmptyStore(),
          ...parsed,
          totals: { ...emptyUsage(), ...(parsed.totals || {}) },
          byDay: parsed.byDay || {},
          byUser: parsed.byUser || {},
          byChat,
          byRoute: parsed.byRoute || {},
          recentSessions: Array.isArray(parsed.recentSessions) ? parsed.recentSessions : [],
        };
      }
    } catch {
      // Fall back to fresh stats store if corrupted
    }
    return createEmptyStore();
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      // Avoid crashing message loop on disk write error
    }
  }

  record(entry) {
    const nowIso = new Date().toISOString();
    const day = todayKey();
    const ok = Boolean(entry.ok);
    const latencyMs = Number(entry.latencyMs) || 0;
    const inputTokens = Number(entry.inputTokens) || 0;
    const outputTokens = Number(entry.outputTokens) || 0;

    function recordUsage(usage) {
      usage.requests += 1;
      if (ok) usage.success += 1;
      else usage.errors += 1;
      usage.totalLatencyMs += latencyMs;
      usage.inputTokens += inputTokens;
      usage.outputTokens += outputTokens;
    }

    recordUsage(this.data.totals);

    if (!this.data.byDay[day]) {
      this.data.byDay[day] = { requests: 0, success: 0, errors: 0 };
    }
    this.data.byDay[day].requests += 1;
    if (ok) this.data.byDay[day].success += 1;
    else this.data.byDay[day].errors += 1;

    if (entry.senderOpenId) {
      const u = this.data.byUser[entry.senderOpenId] || {
        requests: 0,
        errors: 0,
        totalLatencyMs: 0,
        lastActiveAt: '',
        lastRoute: '',
      };
      u.requests += 1;
      if (!ok) u.errors += 1;
      u.totalLatencyMs += latencyMs;
      u.lastActiveAt = nowIso;
      u.lastRoute = entry.route || '';
      this.data.byUser[entry.senderOpenId] = u;
    }

    if (entry.chatId) {
      const chat = this.data.byChat[entry.chatId] ??= createChat();
      recordUsage(chat);
      chat.chatType = entry.chatType || chat.chatType;
      chat.lastActiveAt = nowIso;
      if (entry.senderOpenId) {
        chat.users[entry.senderOpenId] = (chat.users[entry.senderOpenId] || 0) + 1;
      }
    }

    const routeKey = entry.route || 'Default AI';
    const r = this.data.byRoute[routeKey] || {
      requests: 0,
      errors: 0,
      totalLatencyMs: 0,
    };
    r.requests += 1;
    if (!ok) r.errors += 1;
    r.totalLatencyMs += latencyMs;
    this.data.byRoute[routeKey] = r;

    this.data.recentSessions.unshift({
      time: nowIso,
      chatType: entry.chatType || '',
      chatId: entry.chatId || '',
      senderOpenId: entry.senderOpenId || '',
      question: String(entry.question || '').slice(0, 80),
      route: routeKey,
      model: entry.model || '',
      conversationId: entry.conversationId || '',
      latencyMs,
      inputTokens,
      outputTokens,
      ok,
      error: entry.error ? String(entry.error).slice(0, 160) : '',
    });
    if (this.data.recentSessions.length > MAX_RECENT_SESSIONS) {
      this.data.recentSessions.length = MAX_RECENT_SESSIONS;
    }

    this.save();
  }

  getSummary() {
    const t = this.data.totals;
    const today = this.data.byDay[todayKey()] || { requests: 0, success: 0, errors: 0 };
    const avgLatencyMs = t.requests > 0 ? Math.round(t.totalLatencyMs / t.requests) : 0;
    const successRate =
      t.requests > 0 ? `${((t.success / t.requests) * 100).toFixed(1)}%` : '100%';

    return {
      startedAt: this.data.startedAt,
      totalRequests: t.requests,
      successCount: t.success,
      errorCount: t.errors,
      successRate,
      todayRequests: today.requests,
      avgLatencyMs,
      totalInputTokens: t.inputTokens,
      totalOutputTokens: t.outputTokens,
      uniqueUsers: Object.keys(this.data.byUser).length,
      uniqueChats: Object.keys(this.data.byChat).length,
      byChat: Object.entries(this.data.byChat)
        .map(([chatId, chat]) => summarizeChat(chatId, chat))
        .sort((first, second) => second.lastActiveAt.localeCompare(first.lastActiveAt)),
      byRoute: Object.entries(this.data.byRoute).map(([name, v]) => ({
        name,
        requests: v.requests,
        errors: v.errors,
        avgLatencyMs: v.requests > 0 ? Math.round(v.totalLatencyMs / v.requests) : 0,
      })),
      recentSessions: this.data.recentSessions.slice(0, 30),
    };
  }

  formatChatReport(chatId) {
    const chat = this.data.byChat[chatId];
    if (!chat) return '当前会话暂无机器人调用记录。';
    const summary = summarizeChat(chatId, chat);
    const lines = [
      `当前${chat.chatType === 'group' ? '群聊' : '会话'}调用统计：`,
      `- 累计处理：${chat.requests} 次（成功 ${chat.success} 次，失败 ${chat.errors} 次，成功率 ${summary.successRate}）`,
      `- 平均耗时：${summary.avgLatencyMs} ms`,
      `- 累计 Token：输入 ${chat.inputTokens} / 输出 ${chat.outputTokens}`,
      `- 活跃成员：${summary.uniqueUsers} 人`,
    ];
    const top = Object.entries(chat.users).sort((first, second) => second[1] - first[1]).slice(0, 5);
    for (const [openId, count] of top) lines.push(`  • [user:${openId.slice(-6)}] ${count} 次`);
    if (chat.requests > chat.success + chat.errors) lines.push('升级前的调用仅计入累计处理次数。');
    return lines.join('\n');
  }

  formatTextReport() {
    const s = this.getSummary();
    const lines = [
      `机器人运行统计：`,
      `- 累计处理：${s.totalRequests} 次（今日 ${s.todayRequests} 次，成功率 ${s.successRate}）`,
      `- 平均耗时：${(s.avgLatencyMs / 1000).toFixed(1)} 秒`,
      `- 活跃维度：${s.uniqueUsers} 位用户 / ${s.uniqueChats} 个会话`,
    ];
    if (s.totalInputTokens > 0 || s.totalOutputTokens > 0) {
      lines.push(
        `- 累计 Token：输入 ${s.totalInputTokens} / 输出 ${s.totalOutputTokens}`
      );
    }
    if (s.byRoute.length > 0) {
      lines.push(`- 路由分布：`);
      for (const r of s.byRoute.slice(0, 5)) {
        lines.push(
          `  • ${r.name}: ${r.requests} 次 (平均 ${(r.avgLatencyMs / 1000).toFixed(1)}s)`
        );
      }
    }
    const recentConvs = s.recentSessions.filter((x) => x.conversationId).slice(0, 3);
    if (recentConvs.length > 0) {
      lines.push(`- 最近独立会话 ID：`);
      for (const c of recentConvs) {
        lines.push(`  • ${c.conversationId} (${c.model || 'default'}, ${(c.latencyMs / 1000).toFixed(1)}s)`);
      }
    }
    return lines.join('\n');
  }
}
