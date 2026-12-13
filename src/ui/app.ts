import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  MonitorSettings,
  UsageSnapshot,
  WindowUsage,
} from '../shared/types.js';

const app = new App({ name: 'usage-monitor', version: '1.0.0' }, {});

let currentSnapshot: UsageSnapshot | null = null;
let isRefreshing = false;
let isSavingSettings = false;
let settingsOpen = false;
let hintExpanded = false;
let errorMessage: string | null = null;
let autoRefreshTimer: ReturnType<typeof setInterval> | null = null;
let activeIntervalSec = 0;
let lastSilentRefreshAt = 0;

function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function fmtTime(iso: string | null): string {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtRelative(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function usageLevel(percent: number): 'ok' | 'warn' | 'crit' {
  if (percent >= 90) return 'crit';
  if (percent >= 70) return 'warn';
  return 'ok';
}

function getCountedTokens(w: WindowUsage, settings: MonitorSettings): number {
  return settings.includeCacheInLimit ? w.totalTokens : w.billableTokens;
}

function syncAutoRefreshTimer(): void {
  const settings = currentSnapshot?.settings;
  if (!settings?.autoRefresh) {
    if (autoRefreshTimer) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
      activeIntervalSec = 0;
    }
    return;
  }
  const intervalSec = Math.max(10, settings.refreshIntervalSec || 60);
  if (autoRefreshTimer && activeIntervalSec === intervalSec) {
    return;
  }
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
  }
  activeIntervalSec = intervalSec;
  autoRefreshTimer = setInterval(() => {
    if (!settingsOpen && !isRefreshing) {
      void fetchSnapshot(false, true);
    }
  }, intervalSec * 1000);
}

function triggerFocusRefresh(): void {
  const now = Date.now();
  if (settingsOpen || isRefreshing || now - lastSilentRefreshAt < 5_000) {
    return;
  }
  lastSilentRefreshAt = now;
  void fetchSnapshot(false, true);
}

async function fetchSnapshot(forceExternalRefresh: boolean, silent = false): Promise<void> {
  if (isRefreshing) return;
  isRefreshing = true;
  if (!silent) {
    errorMessage = null;
    render();
  }
  try {
    const res = await app.callServerTool({
      name: 'get_usage_snapshot',
      arguments: { forceExternalRefresh },
    });
    const data = res.structuredContent as unknown as UsageSnapshot | undefined;
    if (data && data.localUsage) {
      currentSnapshot = data;
      errorMessage = null;
      syncAutoRefreshTimer();
    }
  } catch (err) {
    if (!silent) {
      errorMessage = `刷新失败：${err instanceof Error ? err.message : String(err)}`;
    }
  } finally {
    isRefreshing = false;
    if (!settingsOpen) {
      render();
    }
  }
}

async function saveSettings(patch: Partial<MonitorSettings>): Promise<void> {
  if (isSavingSettings) return;
  isSavingSettings = true;
  errorMessage = null;
  render();
  try {
    const res = await app.callServerTool({
      name: 'update_monitor_settings',
      arguments: patch as Record<string, unknown>,
    });
    const data = res.structuredContent as unknown as UsageSnapshot | undefined;
    if (data && data.localUsage) {
      currentSnapshot = data;
      settingsOpen = false;
      syncAutoRefreshTimer();
    }
  } catch (err) {
    errorMessage = `保存设置失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    isSavingSettings = false;
    render();
  }
}

function renderExternalSection(snap: UsageSnapshot): string {
  const ext = snap.externalQuota;
  if (!ext.enabled) return '';

  if (ext.available && ext.models.length > 0) {
    const rows = ext.models
      .map((m) => {
        const rem = Math.max(0, Math.min(100, m.remainingPercent ?? 0));
        const ringColor =
          m.status === 'critical'
            ? 'var(--accent-crit)'
            : m.status === 'warning'
              ? 'var(--accent-warn)'
              : 'var(--accent-ok)';
        const r = 9;
        const c = 2 * Math.PI * r;
        const offset = c * (1 - rem / 100);
        const subParts = [
          m.windowLabel ? esc(m.windowLabel) : '',
          m.resetText ? `${esc(m.resetText)} 后重置` : '',
        ].filter(Boolean);
        return `
          <div class="quota-ring-row">
            <div class="quota-ring-left">
              <div class="quota-model-name">${esc(m.model)}</div>
              ${subParts.length > 0 ? `<div class="quota-reset-sub">${subParts.join(' · ')}</div>` : ''}
            </div>
            <div class="quota-ring-right">
              <span class="quota-pct-text">${m.remainingPercent !== null ? `${rem}% left` : '--'}</span>
              <svg class="quota-ring-svg" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="${r}" fill="none" stroke="var(--bg-3)" stroke-width="2.6" />
                <circle cx="12" cy="12" r="${r}" fill="none" stroke="${ringColor}" stroke-width="2.6"
                  stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"
                  stroke-linecap="round" transform="rotate(-90 12 12)" />
              </svg>
            </div>
          </div>`;
      })
      .join('');

    return `
      <section class="card span-2">
        <div class="card-header">
          <span class="card-title">官方配额（Usage）</span>
          <span class="card-badge">${ext.fromCache ? '缓存' : '实时'} · ${fmtTime(ext.fetchedAt)}</span>
        </div>
        <div class="quota-list">${rows}</div>
      </section>`;
  }

  if (ext.available && ext.rawSummary) {
    return `
      <section class="card span-2">
        <div class="card-header">
          <span class="card-title">外部配额输出</span>
          <span class="card-badge">${fmtTime(ext.fetchedAt)}</span>
        </div>
        <pre class="code-chip" style="margin:0;white-space:pre-wrap;overflow:auto;">${esc(ext.rawSummary)}</pre>
      </section>`;
  }

  if (snap.settings.hideExternalHint) {
    return '';
  }

  return `
    <div class="hint-banner span-2">
      <div class="hint-top">
        <span>官方配额未接入（${esc(ext.error ?? '可选')}）</span>
        <div class="hint-actions">
          <button class="link-btn" data-action="toggle-hint">${hintExpanded ? '收起' : '接入说明'}</button>
          <button class="link-btn" data-action="dismiss-hint">隐藏</button>
        </div>
      </div>
      ${
        hintExpanded
          ? `<div>${esc(ext.installHint)} 默认执行 <span class="code-chip">${esc(ext.command)}</span>，可在右上角「设置」中修改命令或关闭检测。</div>`
          : ''
      }
    </div>`;
}

function renderUsageCard(
  title: string,
  win: WindowUsage,
  limit: number,
  settings: MonitorSettings,
): string {
  const counted = getCountedTokens(win, settings);
  const pct = limit > 0 ? Math.min(100, Math.round((counted / limit) * 1000) / 10) : 0;
  const lvl = usageLevel(pct);
  const metricTag = settings.includeCacheInLimit ? '含缓存总计' : '有效 Token (输入+输出)';

  return `
    <section class="card">
      <div class="card-header">
        <span class="card-title">${esc(title)}</span>
        <span class="card-badge ${lvl}">${pct}% / ${fmtTokens(limit)}</span>
      </div>
      <div class="metric-row">
        <span class="metric-value">${fmtTokens(counted)}</span>
        <span class="metric-sub">${metricTag} · ${win.calls} 次调用</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill ${lvl}" style="width:${pct}%"></div>
      </div>
      <div class="breakdown-row">
        <span>输入 ${fmtTokens(win.inputTokens)}</span>
        <span>输出 ${fmtTokens(win.outputTokens)}</span>
        <span>缓存命中 ${fmtTokens(win.cacheReadTokens)} (${win.cacheHitRate}%)</span>
      </div>
    </section>`;
}

function renderDailyChart(snap: UsageSnapshot): string {
  const series = snap.localUsage.dailySeries;
  const useTotal = snap.settings.includeCacheInLimit;
  const values = series.map((p) => (useTotal ? p.totalTokens : p.billableTokens));
  const maxVal = Math.max(1, ...values);

  const cols = series
    .map((p, idx) => {
      const val = values[idx];
      const h = val > 0 ? Math.max(6, Math.round((val / maxVal) * 100)) : 2;
      return `
        <div class="chart-col" title="${p.date}: 有效 ${fmtTokens(p.billableTokens)} / 含缓存 ${fmtTokens(p.totalTokens)} (${p.calls} 次)">
          <span class="chart-col-val">${val > 0 ? fmtTokens(val) : '0'}</span>
          <div class="chart-bar-box">
            <div class="chart-bar-fill" style="height:${h}%"></div>
          </div>
          <span class="chart-col-label">${esc(p.label)}</span>
        </div>`;
    })
    .join('');

  return `
    <section class="card">
      <div class="card-header">
        <span class="card-title">近 7 天消耗趋势</span>
        <span class="card-badge">总计 ${fmtTokens(getCountedTokens(snap.localUsage.last7Days, snap.settings))}</span>
      </div>
      <div class="chart-wrap">
        <div class="chart-bars">${cols}</div>
      </div>
    </section>`;
}

function renderModelSection(snap: UsageSnapshot): string {
  const models = snap.localUsage.byModel;
  if (models.length === 0) {
    return `
      <section class="card">
        <div class="card-header"><span class="card-title">模型分布（近 7 天）</span></div>
        <div class="metric-sub">近 7 天暂无本地模型调用记录</div>
      </section>`;
  }

  const compactBars = models
    .slice(0, 5)
    .map(
      (m) => `
      <div class="model-bar-item">
        <div class="model-bar-top">
          <span class="quota-model-name">${esc(m.model)}</span>
          <span class="quota-meta">${fmtTokens(m.billableTokens)} · ${m.calls}次 · ${m.sharePercent}%</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill info" style="width:${Math.max(2, m.sharePercent)}%"></div>
        </div>
      </div>`,
    )
    .join('');

  const tableRows = models
    .map(
      (m) => `
      <tr>
        <td>${esc(m.model)}</td>
        <td class="num">${m.calls}</td>
        <td class="num">${fmtTokens(m.billableTokens)}</td>
        <td class="num">${fmtTokens(m.cacheReadTokens)}</td>
        <td class="num">${m.cacheHitRate}%</td>
        <td class="num">${m.sharePercent}%</td>
      </tr>`,
    )
    .join('');

  return `
    <section class="card">
      <div class="card-header">
        <span class="card-title">模型分布（近 7 天）</span>
        <span class="card-badge">${models.length} 个模型</span>
      </div>
      <div class="model-bars">${compactBars}</div>
      <div class="model-table-wrap">
        <table>
          <thead>
            <tr>
              <th>模型</th>
              <th class="num">调用</th>
              <th class="num">有效 Token</th>
              <th class="num">缓存读取</th>
              <th class="num">命中率</th>
              <th class="num">占比</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
    </section>`;
}

function renderConversations(snap: UsageSnapshot): string {
  const list = snap.localUsage.recentConversations;
  if (list.length === 0) {
    return '';
  }

  const items = list
    .slice(0, 6)
    .map(
      (c) => `
      <div class="conv-item">
        <div class="conv-left">
          <span class="conv-title" title="${esc(c.title)}">${esc(c.title)}</span>
          <span class="conv-meta">${esc(c.latestModel)} · ${c.calls} 步 · ${fmtRelative(c.lastActiveAt)}</span>
        </div>
        <div class="conv-right">
          <div class="conv-ctx" title="最近一步上下文窗口占用">上下文 ${fmtTokens(c.latestContextTokens)}</div>
          <div class="conv-total">累计有效 ${fmtTokens(c.totalBillableTokens)}</div>
        </div>
      </div>`,
    )
    .join('');

  return `
    <section class="card span-2">
      <div class="card-header">
        <span class="card-title">最近活跃对话与上下文占用</span>
        <span class="card-badge">已扫描 ${snap.localUsage.scannedConversations} 个会话</span>
      </div>
      <div class="conv-list">${items}</div>
    </section>`;
}

function renderSettingsDrawer(s: MonitorSettings): string {
  if (!settingsOpen) return '';
  return `
    <form id="settings-form" class="settings-panel">
      <div class="card-header">
        <span class="card-title">监控设置（保存到本地插件数据目录）</span>
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="f-interval">自动静默刷新间隔</label>
          <select id="f-interval" name="refreshIntervalSec">
            ${[
              [30, '每 30 秒'],
              [60, '每 1 分钟（推荐）'],
              [180, '每 3 分钟'],
              [300, '每 5 分钟'],
            ]
              .map(
                ([v, label]) =>
                  `<option value="${v}" ${s.refreshIntervalSec === v ? 'selected' : ''}>${label}</option>`,
              )
              .join('')}
          </select>
        </div>
        <div class="field">
          <label for="f-ext-cmd">外部配额查询命令</label>
          <input id="f-ext-cmd" name="externalCommand" type="text" value="${esc(s.externalCommand)}" placeholder="antigravity-usage" />
        </div>
        <div class="field">
          <label for="f-5h">5 小时 Token 预警线</label>
          <input id="f-5h" name="rolling5hTokenLimit" type="number" min="10000" step="1" value="${s.rolling5hTokenLimit}" />
        </div>
        <div class="field">
          <label for="f-daily">每日 Token 预警线</label>
          <input id="f-daily" name="dailyTokenLimit" type="number" min="10000" step="1" value="${s.dailyTokenLimit}" />
        </div>
      </div>
      <label class="checkbox-row">
        <input type="checkbox" name="autoRefresh" ${s.autoRefresh ? 'checked' : ''} />
        启用自动静默刷新（后台定时更新并自动刷新界面）
      </label>
      <label class="checkbox-row">
        <input type="checkbox" name="includeCacheInLimit" ${s.includeCacheInLimit ? 'checked' : ''} />
        将缓存命中 Token（cache_read）计入预警进度条
      </label>
      <label class="checkbox-row">
        <input type="checkbox" name="enableExternalQuota" ${s.enableExternalQuota ? 'checked' : ''} />
        启用外部配额命令检测（如 antigravity-usage）
      </label>
      <div class="settings-footer">
        <button type="button" class="icon-btn" data-action="close-settings">取消</button>
        <button type="submit" class="icon-btn primary" ${isSavingSettings ? 'disabled' : ''}>${isSavingSettings ? '保存中…' : '保存设置'}</button>
      </div>
    </form>`;
}

function render(): void {
  const root = document.getElementById('root');
  if (!root) return;

  if (!currentSnapshot) {
    root.innerHTML = errorMessage
      ? `<div class="error-box">${esc(errorMessage)}</div>`
      : `<div class="loading-state">正在读取本机用量数据…</div>`;
    return;
  }

  const snap = currentSnapshot;
  const s = snap.settings;
  const latestConv = snap.localUsage.recentConversations[0];

  const fiveHourTitle =
    snap.localUsage.fiveHourWindowMode === 'official_cycle'
      ? `本周期 5 小时消耗（始于 ${fmtTime(snap.localUsage.fiveHourWindowStartAt).slice(0, 5)}）`
      : '滚动 5 小时消耗';

  root.innerHTML = `
    <header class="topbar">
      <div class="topbar-left">
        <span class="status-dot ${s.autoRefresh ? '' : 'paused'}"></span>
        <div class="title-block">
          <div class="title-main">Antigravity 用量监控</div>
          <div class="title-sub">更新于 ${fmtTime(snap.updatedAt)}</div>
        </div>
      </div>
      <div class="topbar-actions">
        <button class="icon-btn" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>${isRefreshing ? '刷新中' : '刷新'}</button>
        <button class="icon-btn" data-action="toggle-settings">设置</button>
      </div>
    </header>

    ${errorMessage ? `<div class="error-box">${esc(errorMessage)}</div>` : ''}
    ${renderSettingsDrawer(s)}

    <div class="grid-main">
      ${renderExternalSection(snap)}
      ${renderUsageCard(fiveHourTitle, snap.localUsage.rolling5h, s.rolling5hTokenLimit, s)}
      ${renderUsageCard('今日累计消耗', snap.localUsage.today, s.dailyTokenLimit, s)}

      <div class="grid-2 span-2">
        <div class="kpi-card">
          <span class="kpi-label">最近活跃对话上下文</span>
          <span class="kpi-val">${latestConv ? fmtTokens(latestConv.latestContextTokens) : '0'}</span>
          <span class="kpi-note">${latestConv ? esc(latestConv.title) : '暂无对话记录'}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">5 小时缓存命中率</span>
          <span class="kpi-val">${snap.localUsage.rolling5h.cacheHitRate}%</span>
          <span class="kpi-note">今日命中率 ${snap.localUsage.today.cacheHitRate}% · 近 7 天 ${snap.localUsage.last7Days.calls} 次调用</span>
        </div>
      </div>

      ${renderDailyChart(snap)}
      ${renderModelSection(snap)}
      ${renderConversations(snap)}
    </div>
  `;

  bindEvents();
}

function bindEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      if (action === 'refresh') {
        void fetchSnapshot(true);
      } else if (action === 'toggle-settings') {
        settingsOpen = !settingsOpen;
        render();
      } else if (action === 'close-settings') {
        settingsOpen = false;
        render();
      } else if (action === 'toggle-hint') {
        hintExpanded = !hintExpanded;
        render();
      } else if (action === 'dismiss-hint') {
        void saveSettings({ hideExternalHint: true });
      }
    });
  });

  const form = document.getElementById('settings-form') as HTMLFormElement | null;
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      void saveSettings({
        autoRefresh: fd.get('autoRefresh') === 'on',
        includeCacheInLimit: fd.get('includeCacheInLimit') === 'on',
        enableExternalQuota: fd.get('enableExternalQuota') === 'on',
        refreshIntervalSec: Number(fd.get('refreshIntervalSec')) || 30,
        rolling5hTokenLimit: Number(fd.get('rolling5hTokenLimit')) || 2_000_000,
        dailyTokenLimit: Number(fd.get('dailyTokenLimit')) || 8_000_000,
        externalCommand: String(fd.get('externalCommand') ?? '').trim() || 'antigravity-usage',
        hideExternalHint: false,
      });
    });
  }
}

function applyHostContext(): void {
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  const data = result.structuredContent as unknown as UsageSnapshot | undefined;
  if (data && data.localUsage) {
    currentSnapshot = data;
    errorMessage = null;
    syncAutoRefreshTimer();
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
};

window.addEventListener('error', (ev) => {
  errorMessage = `前端异常：${ev.message || String(ev.error || 'unknown')}`;
  render();
});

window.addEventListener('unhandledrejection', (ev) => {
  errorMessage = `异步异常：${ev.reason instanceof Error ? ev.reason.message : String(ev.reason)}`;
  render();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    triggerFocusRefresh();
  }
});

window.addEventListener('focus', () => {
  triggerFocusRefresh();
});

async function init(): Promise<void> {
  render();
  await app.connect();
  applyHostContext();
  if (!currentSnapshot) {
    await fetchSnapshot(false);
  }
}

init().catch((err) => {
  errorMessage = `初始化失败：${err instanceof Error ? err.message : String(err)}`;
  render();
});
