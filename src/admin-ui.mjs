import http from 'node:http';
import { generateAiReply } from './ai-client.mjs';

import { once } from 'node:events';
import { listArtifacts } from './attachments.mjs';
import { MessageBatcher } from './batcher.mjs';
import { McpTokenStore } from './mcp-auth.mjs';
import { createMcpHandler, readJsonBody, sendJson } from './mcp-server.mjs';
import { applyPersona, listPersonas } from './personas.mjs';

const HTML_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FastPhide 飞书机器人控制台</title>
  <style>
    :root {
      --bg: #0f172a;
      --card: #1e293b;
      --border: #334155;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --ok: #22c55e;
      --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 24px 16px 48px; }
    header {
      display: flex; justify-content: space-between; align-items: center;
      flex-wrap: wrap; gap: 12px; margin-bottom: 20px;
    }
    h1 { margin: 0; font-size: 22px; }
    .badge {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 6px 12px; border-radius: 999px;
      background: #0b2942; border: 1px solid #1e4b75; font-size: 13px;
    }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--ok); }
    .dot.off { background: #f59e0b; }
    .card {
      background: var(--card); border: 1px solid var(--border);
      border-radius: 12px; padding: 18px; margin-bottom: 18px;
    }
    .card h2 { margin: 0 0 12px; font-size: 16px; color: var(--accent); }
    .card h3 { margin: 18px 0 6px; font-size: 14px; }
    #chatStatsBody { font-variant-numeric: tabular-nums; }
    .grid > * { min-width: 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 12px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 14px; }
    .kpi {
      background: #0f172a; border: 1px solid var(--border);
      border-radius: 10px; padding: 12px;
    }
    .kpi .k { font-size: 12px; color: var(--muted); }
    .kpi .v { font-size: 20px; font-weight: 700; margin-top: 4px; color: #f8fafc; }
    label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    input, select, textarea {
      width: 100%; padding: 9px 10px; border-radius: 8px;
      border: 1px solid var(--border); background: #0f172a; color: var(--text);
      font-size: 13px; font-family: inherit;
    }
    textarea { min-height: 76px; resize: vertical; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-top: 12px; }
    button {
      padding: 9px 14px; border-radius: 8px; border: 1px solid transparent;
      background: var(--accent); color: #082f49; font-weight: 600;
      cursor: pointer; font-size: 13px;
    }
    button.secondary { background: transparent; color: var(--text); border-color: var(--border); }
    button.danger { background: transparent; color: #fca5a5; border-color: #7f1d1d; }
    .hint { font-size: 12px; color: var(--muted); margin-top: 6px; }
    .status-msg { font-size: 13px; margin-top: 8px; white-space: pre-wrap; }
    .ok { color: #86efac; }
    .err { color: #fca5a5; }
    .route-item {
      border: 1px solid var(--border); border-radius: 10px;
      padding: 12px; margin-bottom: 12px; background: #162033;
    }
    .logs {
      max-height: 260px; overflow: auto; font-family: Consolas, monospace;
      font-size: 12px; background: #0b1220; border: 1px solid var(--border);
      border-radius: 8px; padding: 10px; white-space: pre-wrap;
    }
    .check-inline { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text); }
    .check-inline input { width: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; }
    code { font-family: Consolas, monospace; font-size: 12px; color: #7dd3fc; }
    .scroll { overflow: auto; max-height: 320px; margin-top: 12px; }
    .scroll th { position: sticky; top: 0; background: var(--card); white-space: nowrap; }
    td, .hint, .status-msg, .logs { overflow-wrap: anywhere; }
    .actions { white-space: nowrap; }
    .actions button { padding: 6px 10px; margin-right: 6px; }
    button:disabled { opacity: .6; cursor: wait; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    #snippet { font: 12px/1.5 Consolas, monospace; min-height: 11em; margin-top: 8px; }
    #issued { margin-top: 16px; }
    @media (max-width: 520px) {
      .wrap { padding: 14px 10px; }
      .card { padding: 12px; }
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); overflow-wrap: anywhere; }
      .scroll table { min-width: 600px; }
      .actions button { min-height: 40px; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>FastPhide 飞书机器人控制台</h1>
        <div class="hint" id="botMeta">加载中...</div>
      </div>
      <div class="badge"><span class="dot off" id="wsDot"></span><span id="wsText">连接中</span></div>
    </header>

    <div class="card">
      <h2>1. 统计看板与独立会话记录</h2>
      <div class="kpi-grid" id="kpiGrid"></div>
      <h3 id="chatStatsTitle">各会话调用统计</h3>
      <div class="scroll">
        <table aria-labelledby="chatStatsTitle">
          <thead><tr>
            <th>会话 / chat_id</th><th>请求</th><th>成功 / 失败</th><th>成功率</th>
            <th>平均耗时</th><th>Token (入/出)</th><th>活跃成员</th><th>最近活跃</th>
          </tr></thead>
          <tbody id="chatStatsBody"><tr><td colspan="8" class="hint">暂无会话统计</td></tr></tbody>
        </table>
      </div>
      <h3 id="sessionsTitle">最近调用</h3>
      <div class="scroll">
        <table aria-labelledby="sessionsTitle">
          <thead>
            <tr>
              <th>时间</th>
              <th>场景</th>
              <th>提问摘要</th>
              <th>模型 / 路由</th>
              <th>独立会话 ID</th>
              <th>耗时</th>
              <th>Token</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody id="sessionsBody">
            <tr><td colspan="8" class="hint">暂无调用记录</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h2>2. 默认 AI 链接与收到提示配置（保存即热生效，无需重启）</h2>
      <div class="grid">
        <div>
          <label>AI 协议类型</label>
          <select id="aiType">
            <option value="openai-compatible">OpenAI 兼容接口 (OpenAI / DeepSeek / Gemini / Ollama / OneAPI)</option>
            <option value="custom-http">自定义 HTTP AI 链接 (任意 POST URL / 本地 Antigravity)</option>
            <option value="command">本地 CLI 命令 (stdin -> stdout)</option>
          </select>
        </div>
        <div>
          <label>显示名称</label>
          <input id="aiName" placeholder="例如：Antigravity (星喵)" />
        </div>
        <div>
          <label>AI 接口链接 (Endpoint URL)</label>
          <input id="aiUrl" placeholder="http://127.0.0.1:3790/chat 或 OpenAI URL" />
        </div>
        <div>
          <label>模型名 (Model，Antigravity 可填 pro / flash)</label>
          <input id="aiModel" placeholder="pro / flash / gpt-4o-mini / deepseek-chat" />
        </div>
        <div>
          <label>API Key / Token (可选)</label>
          <input id="aiKey" type="password" placeholder="sk-..." />
        </div>
        <div>
          <label for="personaId">默认角色 (Persona)</label>
          <select id="personaId"></select>
        </div>
        <div>
          <label for="quietWindowMs">合并等待时间 (毫秒，0 立即发送)</label>
          <input type="number" id="quietWindowMs" min="0" />
        </div>
        <div>
          <label for="maxCollectMs">最长收集时间 (毫秒)</label>
          <input type="number" id="maxCollectMs" min="0" />
        </div>
        <div>
          <label>收到过渡提示模式</label>
          <select id="ackMode">
            <option value="ai">模型自由发挥（超时自动兜底到多样预设）</option>
            <option value="preset">仅多样预设池轮换（零等待）</option>
            <option value="off">关闭过渡提示</option>
          </select>
        </div>
      </div>
      <div style="margin-top:12px;">
        <label>系统提示词 (System Prompt)</label>
        <textarea id="aiPrompt"></textarea>
      </div>
      <div style="margin-top:12px;">
        <label>收到提示预设池（每行一条，preset 模式或自由发挥超时兜底时随机轮换）</label>
        <textarea id="ackTemplates"></textarea>
      </div>
      <div class="grid" style="margin-top:12px;">
        <div>
          <label>本地命令 (仅 command 模式)</label>
          <input id="aiCommand" placeholder="例如：python my_agent.py" />
        </div>
        <div>
          <label>额外 HTTP 请求头 (JSON，可选)</label>
          <input id="aiHeaders" placeholder='{"X-Custom-Key": "value"}' />
        </div>
        <div>
          <label>超时时间 (毫秒)</label>
          <input id="timeoutMs" type="number" min="10000" max="600000" step="5000" value="180000" />
        </div>
      </div>
      <div class="row">
        <label class="check-inline"><input type="checkbox" id="requireMention" /> 群聊仅响应 @机器人</label>
        <label class="check-inline"><input type="checkbox" id="allowP2P" /> 允许单聊直接回复</label>
        <label class="check-inline"><input type="checkbox" id="replyInThread" /> 以话题形式回复</label>
        <label class="check-inline"><input type="checkbox" id="allowDmBind" /> 允许同事私聊 /bind 绑定自己的 AI 链接</label>
      </div>
      <h3>群聊协作</h3>
      <div class="grid">
        <div>
          <label for="routePriority">路由优先级</label>
          <select id="routePriority">
            <option value="chat-first">群路由优先</option>
            <option value="user-first">个人路由优先</option>
          </select>
        </div>
        <label class="check-inline"><input type="checkbox" id="groupSharedMemory" /> 同群成员共享对话记忆</label>
        <label class="check-inline"><input type="checkbox" id="enableGroupHistorySummary" /> 允许 /summary 和自动群聊分析</label>
      </div>
      <div class="hint">共享记忆和群历史会发送给当前路由的 AI，可能包括成员绑定的个人接口。群聊分析需要群消息读取权限。</div>
      <div class="row">
        <button id="saveBtn">保存配置并立即生效</button>
        <button class="secondary" id="testBtn">测试当前 AI 链接</button>
      </div>
      <div class="status-msg" id="saveStatus"></div>
    </div>

    <div class="card">
      <h2>3. 同事 / 群专属 AI 路由（开放给同事各自绑定独立 AI）</h2>
      <div class="hint" style="margin-bottom:12px;">
        <span id="priorityHint" aria-live="polite"></span> 在飞书里发 <code>/id</code> 获取 ID，发 <code>/stats chat</code> 查看当前会话统计。
      </div>
      <div id="routesBox"></div>
      <div class="row">
        <button class="secondary" id="addRouteBtn">+ 添加同事/群路由</button>
      </div>
    </div>

    <div class="card">
      <h2>4. MCP 访问令牌</h2>
      <div class="grid">
        <div><label for="tokenName">客户端名称</label><input id="tokenName" maxlength="100" placeholder="例如：本地助手" /></div>
        <div><label for="allowedChats">允许的 chat_id（逗号分隔，留空允许全部）</label><input id="allowedChats" placeholder="oc_..." /></div>
      </div>
      <div class="row" id="scopes">
        <label class="check-inline"><input type="checkbox" checked value="read" /> 读取消息和角色</label>
        <label class="check-inline"><input type="checkbox" value="reply" /> 回复消息</label>
        <label class="check-inline"><input type="checkbox" value="download" /> 查看附件</label>
        <label class="check-inline"><input type="checkbox" value="stats" /> 查看统计</label>
        <button id="issueToken">创建令牌</button>
      </div>
      <div id="issued" hidden>
        <label for="snippet">连接配置只显示一次，请妥善保管令牌。</label>
        <textarea id="snippet" autocomplete="off" spellcheck="false" readonly></textarea>
        <div class="row"><button id="copySnippet">复制连接配置</button><button id="dismiss" class="secondary">清除并关闭</button></div>
      </div>
      <div id="tokenStatus" class="status-msg" role="status"></div>
      <div class="scroll"><table>
        <thead><tr><th>名称</th><th>权限</th><th>允许的会话</th><th>状态</th><th>操作</th></tr></thead>
        <tbody id="tokensBody"></tbody>
      </table></div>
    </div>

    <div class="card">
      <h2>5. 已下载附件</h2>
      <div class="hint">最近 50 条记录 · 单个附件最大 32 MiB · 相同内容共用本地文件</div>
      <div class="scroll"><table>
        <thead><tr><th>文件名 / 本地路径</th><th>会话</th><th>大小</th><th>SHA-256</th><th>下载时间</th></tr></thead>
        <tbody id="artifactsBody"></tbody>
      </table></div>
    </div>

    <div class="card">
      <h2>6. 实时日志</h2>
      <div class="row" style="margin-top:0; margin-bottom:10px;">
        <button class="secondary" id="refreshLogsBtn">刷新日志与统计</button>
      </div>
      <div class="logs" id="logsBox">暂无日志</div>
    </div>
  </div>

  <script>
    let currentConfig = null;
    let personas = [];
    const byId = id => document.getElementById(id);

    function personaOptions(id = 'default') {
      const choices = personas.slice();
      if (!choices.some(p => p.id === id)) choices.push({ id, name: '角色文件缺失' });
      return choices.map(p => '<option value="' + esc(p.id) + '"' +
        (id === p.id ? ' selected' : '') + '>' + esc(p.name) + ' · ' + esc(p.id) + '</option>').join('');
    }

    async function api(path, body) {
      const response = await fetch(path, body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '请求失败');
      return data;
    }

    function tokenStatus(text, failed = false) {
      byId('tokenStatus').textContent = text;
      byId('tokenStatus').className = 'status-msg ' + (failed ? 'err' : 'ok');
    }

    async function refreshTokens() {
      const { tokens } = await api('/api/mcp-tokens');
      byId('tokensBody').innerHTML = tokens.map(t => {
        const actions = t.revokedAt ? '' : '<button class="secondary" data-action="toggle">' +
          (t.enabled ? '停用' : '启用') + '</button><button class="danger" data-action="revoke">撤销</button>';
        return '<tr data-id="' + esc(t.id) + '"><td>' + esc(t.name) + '</td><td>' +
          esc(t.scopes.join(' · ')) + '</td><td>' + esc(t.allowedChatIds.join(', ') || '全部') +
          '</td><td>' + (t.revokedAt ? '已撤销' : t.enabled ? '启用中' : '已停用') +
          '</td><td class="actions">' + actions + '</td></tr>';
      }).join('') || '<tr><td colspan="5">暂无令牌</td></tr>';
    }

    function dismissSnippet() {
      byId('issued').hidden = true;
      byId('snippet').value = '';
      byId('issueToken').disabled = false;
    }
    byId('dismiss').onclick = dismissSnippet;
    window.addEventListener('pagehide', dismissSnippet);
    byId('issueToken').onclick = async () => {
      byId('issueToken').disabled = true;
      try {
        const scopes = Array.from(document.querySelectorAll('#scopes input:checked'), box => box.value);
        const allowedChatIds = byId('allowedChats').value.split(/[,，\\s]+/).filter(Boolean);
        const data = await api('/api/mcp-tokens', { name: byId('tokenName').value.trim() || 'MCP', scopes, allowedChatIds });
        byId('snippet').value = JSON.stringify({ mcpServers: { fastphide: {
          url: location.origin + '/mcp', headers: { Authorization: 'Bearer ' + data.token },
        } } }, null, 2);
        byId('issued').hidden = false;
        tokenStatus('令牌已创建');
        await refreshTokens();
      } catch (err) {
        byId('issueToken').disabled = !byId('issued').hidden;
        tokenStatus(err.message, true);
      }
    };
    byId('copySnippet').onclick = async () => {
      try {
        await navigator.clipboard.writeText(byId('snippet').value);
        tokenStatus('连接配置已复制');
      } catch {
        byId('snippet').select();
        tokenStatus('请手动复制选中的连接配置', true);
      }
    };
    byId('tokensBody').onclick = async event => {
      const button = event.target.closest('button');
      if (!button) return;
      const action = button.dataset.action;
      if (action === 'revoke' && !confirm('永久撤销这个令牌？此操作无法恢复。')) return;
      button.disabled = true;
      try {
        await api('/api/mcp-tokens/' + button.closest('tr').dataset.id + '/' + action, {});
        dismissSnippet();
        tokenStatus('令牌状态已更新');
        await refreshTokens();
      } catch (err) {
        tokenStatus(err.message, true);
        button.disabled = false;
      }
    };

    async function refreshArtifacts() {
      const { artifacts } = await api('/api/artifacts');
      byId('artifactsBody').innerHTML = artifacts.map(a =>
        '<tr><td>' + esc(a.fileName) + '<br><span class="hint">' + esc(a.localPath) +
        '</span></td><td>' + esc(a.chatId) + '</td><td>' + Number(a.sizeBytes).toLocaleString() +
        ' B</td><td><code title="' + esc(a.sha256) + '">' + esc(a.sha256.slice(0, 12)) +
        '…</code></td><td>' + esc(new Date(a.downloadedAt).toLocaleString('zh-CN')) + '</td></tr>'
      ).join('') || '<tr><td colspan="5">暂无下载记录</td></tr>';
    }

    function esc(v) {
      return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    }

    function renderStats(stats) {
      if (!stats) return;
      const kpis = [
        { k: '累计处理', v: stats.totalRequests },
        { k: '今日请求', v: stats.todayRequests },
        { k: '成功率', v: stats.successRate },
        { k: '平均耗时', v: (stats.avgLatencyMs / 1000).toFixed(1) + 's' },
        { k: '活跃用户 / 会话', v: stats.uniqueUsers + ' / ' + stats.uniqueChats },
        { k: '累计 Token (入/出)', v: stats.totalInputTokens + ' / ' + stats.totalOutputTokens },
      ];
      document.getElementById('kpiGrid').innerHTML = kpis
        .map((x) => \`<div class="kpi"><div class="k">\${esc(x.k)}</div><div class="v">\${esc(x.v)}</div></div>\`)
        .join('');

      byId('chatStatsBody').innerHTML = (stats.byChat || []).map(chat => \`
        <tr>
          <td>\${chat.chatType === 'group' ? '群聊' : '私聊'} <code>\${esc(chat.chatId)}</code></td>
          <td>\${esc(chat.requests)}</td>
          <td>\${esc(chat.success)} / \${esc(chat.errors)}</td>
          <td>\${esc(chat.successRate)}</td>
          <td>\${chat.success + chat.errors ? esc(chat.avgLatencyMs) + ' ms' : '—'}</td>
          <td>\${esc(chat.inputTokens)} / \${esc(chat.outputTokens)}</td>
          <td>\${esc(chat.uniqueUsers)}</td>
          <td>\${esc(new Date(chat.lastActiveAt).toLocaleString('zh-CN', { hour12: false }))}</td>
        </tr>
      \`).join('') || '<tr><td colspan="8" class="hint">暂无会话统计</td></tr>';

      const rows = stats.recentSessions || [];
      const tbody = document.getElementById('sessionsBody');
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="8" class="hint">暂无调用记录，去飞书 @机器人 试一句吧</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map((s) => \`
        <tr>
          <td>\${esc(new Date(s.time).toLocaleTimeString('zh-CN', { hour12: false }))}</td>
          <td>\${esc(s.chatType || '-')}</td>
          <td>\${esc(s.question)}</td>
          <td>\${esc(s.model || '-')} <span class="hint">(\${esc(s.route)})</span></td>
          <td><code>\${esc(s.conversationId ? s.conversationId.slice(0, 12) : '-')}</code></td>
          <td>\${(s.latencyMs / 1000).toFixed(1)}s</td>
          <td>\${s.inputTokens || 0} / \${s.outputTokens || 0}</td>
          <td class="\${s.ok ? 'ok' : 'err'}">\${s.ok ? '成功' : '失败'}</td>
        </tr>
      \`).join('');
    }

    function renderPriority() {
      byId('priorityHint').textContent = byId('routePriority').value === 'user-first'
        ? '优先级：个人路由 (open_id) > 群路由 (chat_id) > 默认 AI 配置。'
        : '优先级：群路由 (chat_id) > 个人路由 (open_id) > 默认 AI 配置。';
    }
    byId('routePriority').onchange = renderPriority;

    function renderRoutes() {
      const box = document.getElementById('routesBox');
      const routes = currentConfig.routes || [];
      if (!routes.length) {
        box.innerHTML = '<div class="hint">暂无专属路由。点击下方按钮或让同事私聊机器人发 /bind 即可添加。</div>';
        return;
      }
      box.innerHTML = routes.map((r, i) => \`
        <div class="route-item" data-idx="\${i}">
          <div class="grid">
            <div><label>备注名称</label><input data-field="label" value="\${esc(r.label)}" /></div>
            <div>
              <label>匹配维度</label>
              <select data-field="matchType">
                <option value="user" \${r.matchType === 'user' ? 'selected' : ''}>按同事 (open_id)</option>
                <option value="chat" \${r.matchType === 'chat' ? 'selected' : ''}>按群组 (chat_id)</option>
              </select>
            </div>
            <div><label>open_id 或 chat_id</label><input data-field="matchValue" value="\${esc(r.matchValue)}" /></div>
            <div>
              <label>AI 协议类型</label>
              <select data-field="ai.type">
                <option value="openai-compatible" \${r.ai?.type === 'openai-compatible' ? 'selected' : ''}>OpenAI 兼容</option>
                <option value="custom-http" \${r.ai?.type === 'custom-http' ? 'selected' : ''}>自定义 HTTP</option>
                <option value="command" \${r.ai?.type === 'command' ? 'selected' : ''}>本地命令</option>
              </select>
            </div>
            <div><label>AI 接口链接</label><input data-field="ai.endpointUrl" value="\${esc(r.ai?.endpointUrl)}" /></div>
            <div><label>Model</label><input data-field="ai.model" value="\${esc(r.ai?.model)}" /></div>
            <div><label>API Key (可选)</label><input data-field="ai.apiKey" type="password" value="\${esc(r.ai?.apiKey)}" /></div>
            <div><label>角色 (Persona)<select data-field="ai.personaId">\${personaOptions(r.ai?.personaId)}</select></label></div>
            <div><label>本地命令<input data-field="ai.command" value="\${esc(r.ai?.command)}" /></label></div>
            <div><label>System Prompt (可选)</label><input data-field="ai.systemPrompt" value="\${esc(r.ai?.systemPrompt)}" /></div>
          </div>
          <div class="row">
            <label class="check-inline"><input type="checkbox" data-field="enabled" \${r.enabled !== false ? 'checked' : ''} /> 启用</label>
            <button class="danger" onclick="deleteRoute(\${i})">删除</button>
          </div>
        </div>
      \`).join('');
    }

    function collectRoutesFromDom() {
      const items = document.querySelectorAll('.route-item');
      return Array.from(items).map((el, idx) => {
        const get = (f) => el.querySelector(\`[data-field="\${f}"]\`);
        return {
          id: currentConfig.routes?.[idx]?.id || \`route-\${Date.now()}-\${idx}\`,
          enabled: get('enabled').checked,
          label: get('label').value.trim(),
          matchType: get('matchType').value,
          matchValue: get('matchValue').value.trim(),
          ai: {
            ...currentConfig.routes[idx].ai,
            type: get('ai.type').value,
            personaId: get('ai.personaId').value,
            name: get('label').value.trim() || 'Custom AI',
            endpointUrl: get('ai.endpointUrl').value.trim(),
            model: get('ai.model').value.trim(),
            apiKey: get('ai.apiKey').value.trim(),
            systemPrompt: get('ai.systemPrompt').value.trim(),
            command: get('ai.command').value.trim(),
          },
        };
      });
    }

    window.deleteRoute = (idx) => {
      currentConfig.routes = collectRoutesFromDom();
      currentConfig.routes.splice(idx, 1);
      renderRoutes();
    };

    document.getElementById('addRouteBtn').onclick = () => {
      currentConfig.routes = collectRoutesFromDom();
      currentConfig.routes.push({
        id: \`route-\${Date.now()}\`,
        enabled: true,
        label: '同事自定义 AI',
        matchType: 'user',
        matchValue: '',
        ai: { type: 'openai-compatible', endpointUrl: '', model: '', apiKey: '', systemPrompt: '' },
      });
      renderRoutes();
    };

    function buildConfigPayload() {
      let extraHeaders = {};
      const rawHeaders = document.getElementById('aiHeaders').value.trim();
      if (rawHeaders) extraHeaders = JSON.parse(rawHeaders);

      const ackTemplates = document.getElementById('ackTemplates').value
        .split(/\\r?\\n/)
        .map((s) => s.trim())
        .filter(Boolean);

      return {
        ...currentConfig,
        bot: {
          ...currentConfig.bot,
          quietWindowMs: Number(byId('quietWindowMs').value),
          maxCollectMs: Number(byId('maxCollectMs').value),
          routePriority: byId('routePriority').value,
          groupSharedMemory: byId('groupSharedMemory').checked,
          enableGroupHistorySummary: byId('enableGroupHistorySummary').checked,
          requireMentionInGroup: document.getElementById('requireMention').checked,
          allowP2P: document.getElementById('allowP2P').checked,
          replyInThread: document.getElementById('replyInThread').checked,
          allowDmBindCommand: document.getElementById('allowDmBind').checked,
          ackMode: document.getElementById('ackMode').value,
          ackTemplates,
          timeoutMs: Number(document.getElementById('timeoutMs').value) || 180000,
        },
        defaultAi: {
          ...currentConfig.defaultAi,
          personaId: byId('personaId').value,
          type: document.getElementById('aiType').value,
          name: document.getElementById('aiName').value.trim() || 'Default AI',
          endpointUrl: document.getElementById('aiUrl').value.trim(),
          model: document.getElementById('aiModel').value.trim(),
          apiKey: document.getElementById('aiKey').value.trim(),
          systemPrompt: document.getElementById('aiPrompt').value,
          command: document.getElementById('aiCommand').value.trim(),
          extraHeaders,
        },
        routes: collectRoutesFromDom(),
      };
    }

    async function loadState() {
      const res = await fetch('/api/config');
      const data = await res.json();
      currentConfig = data.config;
      const ai = currentConfig.defaultAi || {};
      personas = (await api('/api/personas')).personas;
      byId('personaId').innerHTML = personaOptions(ai.personaId);
      byId('quietWindowMs').value = currentConfig.bot?.quietWindowMs ?? 1500;
      byId('maxCollectMs').value = currentConfig.bot?.maxCollectMs ?? 6000;
      byId('routePriority').value = currentConfig.bot?.routePriority || 'chat-first';
      byId('groupSharedMemory').checked = currentConfig.bot?.groupSharedMemory !== false;
      byId('enableGroupHistorySummary').checked = currentConfig.bot?.enableGroupHistorySummary !== false;
      renderPriority();
      document.getElementById('aiType').value = ai.type || 'openai-compatible';
      document.getElementById('aiName').value = ai.name || '';
      document.getElementById('aiUrl').value = ai.endpointUrl || '';
      document.getElementById('aiModel').value = ai.model || '';
      document.getElementById('aiKey').value = ai.apiKey || '';
      document.getElementById('aiPrompt').value = ai.systemPrompt || '';
      document.getElementById('aiCommand').value = ai.command || '';
      document.getElementById('aiHeaders').value =
        ai.extraHeaders && Object.keys(ai.extraHeaders).length ? JSON.stringify(ai.extraHeaders) : '';

      document.getElementById('ackMode').value = currentConfig.bot?.ackMode || 'ai';
      document.getElementById('ackTemplates').value = (currentConfig.bot?.ackTemplates || []).join('\\n');
      document.getElementById('timeoutMs').value = currentConfig.bot?.timeoutMs || 180000;
      document.getElementById('requireMention').checked = currentConfig.bot?.requireMentionInGroup !== false;
      document.getElementById('allowP2P').checked = currentConfig.bot?.allowP2P !== false;
      document.getElementById('replyInThread').checked = Boolean(currentConfig.bot?.replyInThread);
      document.getElementById('allowDmBind').checked = currentConfig.bot?.allowDmBindCommand !== false;

      const dot = document.getElementById('wsDot');
      dot.classList.toggle('off', !data.status.wsReady);
      document.getElementById('wsText').textContent = data.status.wsReady ? '飞书长连接在线' : '飞书连接初始化中';
      document.getElementById('botMeta').textContent =
        \`App ID: \${currentConfig.feishu?.appId || '(未填)'}  |  Bot Open ID: \${data.status.botOpenId || '待获取'}\`;

      renderRoutes();
      renderStats(data.stats);
      renderLogs(data.logs || []);
    }

    function renderLogs(logs) {
      const box = document.getElementById('logsBox');
      if (!logs.length) {
        box.textContent = '暂无消息记录。在飞书群 @机器人 后这里会实时显示。';
        return;
      }
      box.textContent = logs.map((l) => \`[\${l.time}] [\${l.level}] \${l.message}\`).join('\\n');
    }

    document.getElementById('saveBtn').onclick = async () => {
      const el = document.getElementById('saveStatus');
      try {
        const payload = buildConfigPayload();
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '保存失败');
        currentConfig = data.config;
        renderRoutes();
        el.className = 'status-msg ok';
        el.textContent = '配置已保存并立即生效！';
      } catch (err) {
        el.className = 'status-msg err';
        el.textContent = '保存失败: ' + err.message;
      }
    };

    document.getElementById('testBtn').onclick = async () => {
      const el = document.getElementById('saveStatus');
      el.className = 'status-msg';
      el.textContent = '正在测试 AI 链接（深度思考模式可能需要几秒）...';
      try {
        const payload = buildConfigPayload();
        const res = await fetch('/api/test-ai', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ai: payload.defaultAi }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '测试失败');
        el.className = 'status-msg ok';
        el.textContent = \`测试成功 (\${(data.latencyMs / 1000).toFixed(1)}s\${data.meta?.conversationId ? ', 会话: ' + data.meta.conversationId : ''})：\\n\${data.reply}\`;
      } catch (err) {
        el.className = 'status-msg err';
        el.textContent = '测试失败: ' + err.message;
      }
    };

    async function refreshLive() {
      const [logsRes, statsRes] = await Promise.all([fetch('/api/logs'), fetch('/api/stats')]);
      const logsData = await logsRes.json();
      const statsData = await statsRes.json();
      renderLogs(logsData.logs || []);
      renderStats(statsData.stats);
    }

    document.getElementById('refreshLogsBtn').onclick = refreshLive;
    loadState().catch(err => { byId('botMeta').textContent = '加载配置失败 ' + err.message; });
    refreshTokens().catch(err => tokenStatus(err.message, true));
    refreshArtifacts().catch(() => { byId('artifactsBody').innerHTML = '<tr><td colspan="5">无法加载附件</td></tr>'; });
    setInterval(() => refreshArtifacts().catch(() => {}), 15000);
    setInterval(() => refreshLive().catch(() => {}), 5000);
  </script>
</body>
</html>`;

export async function startAdminServer({
  getConfig, updateConfig, getStatus = () => ({}), getLogs = () => [], getStats = () => ({}),
  addLog = () => {}, host = getConfig().server.host, port = getConfig().server.port,
  dataDir, personasDir, tokens = new McpTokenStore(dataDir), batcher = new MessageBatcher(),
  replyFeishuMessage, testAi = generateAiReply,
}) {
  const handleMcp = createMcpHandler({ tokens, batcher, replyFeishuMessage, getStats, dataDir, personasDir });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const authority = req.headers.host;
      const origin = req.headers.origin;
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      const localHosts = ['localhost', '127.0.0.1', '[::1]', host, req.socket.localAddress];
      if ((origin && origin !== 'http://' + authority) ||
          (local && !localHosts.includes(new URL('http://' + authority).hostname))) {
        return sendJson(res, 403, { error: 'Invalid origin or host' });
      }
      if (url.pathname === '/mcp') return await handleMcp(req, res);
      // The admin API can issue unrestricted tokens and configure local commands.
      if (!local) return sendJson(res, 403, { error: 'Local administration only' });

      if (req.method === 'GET' && url.pathname === '/api/personas') {
        return sendJson(res, 200, { personas: listPersonas(personasDir) });
      }
      if (req.method === 'GET' && url.pathname === '/api/artifacts') {
        const chatId = url.searchParams.get('chatId');
        const limit = Number(url.searchParams.get('limit') ?? 50);
        return sendJson(res, 200, { artifacts: listArtifacts({ chatId, limit, dataDir }) });
      }
      if (url.pathname === '/api/mcp-tokens') {
        if (req.method === 'GET') return sendJson(res, 200, { tokens: tokens.list() });
        if (req.method === 'POST') return sendJson(res, 201, tokens.create(await readJsonBody(req)));
      }
      const action = url.pathname.match(/^\/api\/mcp-tokens\/([^/]+)\/(toggle|revoke)$/);
      if (req.method === 'POST' && action) {
        return sendJson(res, 200, tokens[action[2]](action[1]));
      }

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(HTML_PAGE);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/config') {
        sendJson(res, 200, {
          config: getConfig(),
          status: getStatus(),
          stats: getStats ? getStats() : null,
          logs: getLogs(),
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/stats') {
        sendJson(res, 200, { stats: getStats ? getStats() : null });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/logs') {
        sendJson(res, 200, { logs: getLogs(), status: getStatus() });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/config') {
        const body = await readJsonBody(req);
        const saved = updateConfig(body);
        addLog('INFO', `配置已更新 (defaultAi=${saved.defaultAi.type}, ackMode=${saved.bot.ackMode}, routes=${saved.routes.length})`);
        sendJson(res, 200, { ok: true, config: saved });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/test-ai') {
        const body = await readJsonBody(req);
        const started = Date.now();
        const result = await testAi(
          applyPersona(body.ai, personasDir),
          { message: '请用一句话确认你已连通飞书机器人并启用了深度思考模式。', history: [] },
          { timeoutMs: getConfig().bot.timeoutMs, adminUrl: 'http://' + authority }
        );
        sendJson(res, 200, {
          ok: true,
          latencyMs: Date.now() - started,
          reply: result.reply,
          meta: result.meta,
        });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        const safe = /^(Invalid (scopes|allowedChatIds|token name|bot\.)|Token revoked|Unknown token ID)/.test(err.message);
        sendJson(res, 400, { error: safe ? err.message : '请求失败，请检查参数和服务配置' });
      }
    }
  });

  server.listen(port, host);
  await once(server, 'listening');
  const address = server.address();
  const url = 'http://' + (address.family === 'IPv6' ? '[' + address.address + ']' : address.address) + ':' + address.port;
  addLog('INFO', '配置与统计面板已启动 ' + url);
  return { server, address, url };
}
