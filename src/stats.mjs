import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './config.mjs';

const DATA_DIR = path.join(ROOT_DIR, 'data');
const STATS_PATH = path.join(DATA_DIR, 'stats.json');
const MAX_RECENT_SESSIONS = 100;

function todayKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function createEmptyStore() {
  return {
    startedAt: new Date().toISOString(),
    totals: {
      requests: 0,
      success: 0,
      errors: 0,
      totalLatencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
    byDay: {},
    byUser: {},
    byChat: {},
    byRoute: {},
    recentSessions: [],
  };
}

export class StatsStore {
  constructor() {
    this.data = this.load();
  }

  load() {
    try {
      if (fs.existsSync(STATS_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
        return {
          ...createEmptyStore(),
          ...parsed,
          totals: { ...createEmptyStore().totals, ...(parsed.totals || {}) },
          byDay: parsed.byDay || {},
          byUser: parsed.byUser || {},
          byChat: parsed.byChat || {},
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
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${STATS_PATH}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, STATS_PATH);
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

    this.data.totals.requests += 1;
    if (ok) this.data.totals.success += 1;
    else this.data.totals.errors += 1;
    this.data.totals.totalLatencyMs += latencyMs;
    this.data.totals.inputTokens += inputTokens;
    this.data.totals.outputTokens += outputTokens;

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
      const c = this.data.byChat[entry.chatId] || {
        requests: 0,
        chatType: entry.chatType || '',
        lastActiveAt: '',
      };
      c.requests += 1;
      c.chatType = entry.chatType || c.chatType;
      c.lastActiveAt = nowIso;
      this.data.byChat[entry.chatId] = c;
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
      byRoute: Object.entries(this.data.byRoute).map(([name, v]) => ({
        name,
        requests: v.requests,
        errors: v.errors,
        avgLatencyMs: v.requests > 0 ? Math.round(v.totalLatencyMs / v.requests) : 0,
      })),
      recentSessions: this.data.recentSessions.slice(0, 30),
    };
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
