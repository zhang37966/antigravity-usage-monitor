import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ExternalQuotaCollector } from './externalQuotaCollector.js';
import { LocalTranscriptCollector, getDefaultBrainDir } from './localTranscriptCollector.js';
import { SettingsStore } from './settingsStore.js';
import type { UsageSnapshot } from '../shared/types.js';

const APP_URI = 'ui://usage-monitor/app.html';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgValue(prefix: string): string | undefined {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : undefined;
}

const dataDir =
  parseArgValue('--data-dir=') ??
  process.env.USAGE_MONITOR_DATA_DIR ??
  path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'usage-monitor');

const brainDir =
  parseArgValue('--brain-dir=') ?? process.env.USAGE_MONITOR_BRAIN_DIR ?? getDefaultBrainDir();

const appHtmlPath =
  parseArgValue('--app-html=') ??
  process.env.USAGE_MONITOR_APP_HTML ??
  path.join(__dirname, 'app.html');

const settingsStore = new SettingsStore(dataDir);
const localCollector = new LocalTranscriptCollector(brainDir);
const externalCollector = new ExternalQuotaCollector();

function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

let cachedSnapshot: UsageSnapshot | null = null;
let bgTimer: ReturnType<typeof setInterval> | null = null;
let bgIntervalSec = 0;

async function refreshSnapshot(forceExternalRefresh = false): Promise<UsageSnapshot> {
  const settings = await settingsStore.load();
  const [localUsage, externalQuota] = await Promise.all([
    localCollector.collect(new Date()),
    externalCollector.collect(settings, forceExternalRefresh),
  ]);
  const snapshot: UsageSnapshot = {
    updatedAt: new Date().toISOString(),
    localUsage,
    externalQuota,
    settings,
  };
  cachedSnapshot = snapshot;
  scheduleBackgroundRefresh(settings.autoRefresh, settings.refreshIntervalSec);
  return snapshot;
}

function scheduleBackgroundRefresh(enabled: boolean, intervalSec: number): void {
  if (!enabled) {
    if (bgTimer) {
      clearInterval(bgTimer);
      bgTimer = null;
      bgIntervalSec = 0;
    }
    return;
  }
  if (bgTimer && bgIntervalSec === intervalSec) {
    return;
  }
  if (bgTimer) {
    clearInterval(bgTimer);
  }
  bgIntervalSec = intervalSec;
  bgTimer = setInterval(() => {
    void refreshSnapshot(false).catch(() => {
      // Background refresh errors are non-fatal
    });
  }, intervalSec * 1000);
  bgTimer.unref?.();
}

async function buildSnapshot(forceExternalRefresh = false): Promise<UsageSnapshot> {
  if (!forceExternalRefresh && cachedSnapshot) {
    return cachedSnapshot;
  }
  return refreshSnapshot(forceExternalRefresh);
}

function summarizeSnapshotText(snapshot: UsageSnapshot): string {
  const { localUsage, externalQuota } = snapshot;
  const lines = [
    `用量监控快照 (${new Date(snapshot.updatedAt).toLocaleString('zh-CN')})`,
    `- 滚动 5 小时：${formatTokensCompact(localUsage.rolling5h.billableTokens)} 有效 Token（含缓存总计 ${formatTokensCompact(localUsage.rolling5h.totalTokens)}，调用 ${localUsage.rolling5h.calls} 次，缓存命中率 ${localUsage.rolling5h.cacheHitRate}%）`,
    `- 今日累计：${formatTokensCompact(localUsage.today.billableTokens)} 有效 Token（含缓存总计 ${formatTokensCompact(localUsage.today.totalTokens)}，调用 ${localUsage.today.calls} 次）`,
    `- 近 7 天累计：${formatTokensCompact(localUsage.last7Days.billableTokens)} 有效 Token（已扫描 ${localUsage.scannedConversations} 个对话）`,
  ];
  if (externalQuota.available && externalQuota.models.length > 0) {
    const extSummary = externalQuota.models
      .slice(0, 4)
      .map((m) => `${m.model}: 剩余 ${m.remainingPercent ?? '?'}%`)
      .join(' | ');
    lines.push(`- 官方配额：${extSummary}`);
  }
  return lines.join('\n');
}

const server = new McpServer({
  name: 'usage-monitor',
  version: '1.0.0',
});

server.registerResource(
  'usage-monitor-app',
  APP_URI,
  {
    title: '用量监控面板',
    description: 'Antigravity 2.0 侧边栏与全局用量监控交互式界面',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const html = await fs.readFile(appHtmlPath, 'utf8');
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: html,
        },
      ],
    };
  },
);

server.registerTool(
  'open_usage_monitor',
  {
    title: '用量监控',
    description: '打开 Antigravity 2.0 用量监控面板，查看滚动 5 小时/今日/近 7 天精确 Token 消耗、上下文占用、缓存命中率及可选官方配额。',
    inputSchema: {
      forceExternalRefresh: z.boolean().optional().describe('是否强制刷新外部配额命令缓存'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '用量监控' },
          { type: 'global', title: '用量监控' },
        ],
      },
    },
  },
  async (args) => {
    const snapshot = await buildSnapshot(Boolean(args?.forceExternalRefresh));
    return {
      content: [{ type: 'text', text: summarizeSnapshotText(snapshot) }],
      structuredContent: snapshot as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'get_usage_snapshot',
  {
    title: '获取用量快照',
    description: '供前端用量监控面板轮询或手动刷新时拉取最新用量数据。',
    inputSchema: {
      forceExternalRefresh: z.boolean().optional(),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    const snapshot = await buildSnapshot(Boolean(args?.forceExternalRefresh));
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: snapshot as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'update_monitor_settings',
  {
    title: '更新监控设置',
    description: '持久化更新用量监控面板的刷新频率、预警阈值与外部命令配置。',
    inputSchema: {
      autoRefresh: z.boolean().optional(),
      refreshIntervalSec: z.number().optional(),
      rolling5hTokenLimit: z.number().optional(),
      dailyTokenLimit: z.number().optional(),
      includeCacheInLimit: z.boolean().optional(),
      enableExternalQuota: z.boolean().optional(),
      externalCommand: z.string().optional(),
      hideExternalHint: z.boolean().optional(),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    await settingsStore.update(args ?? {});
    const snapshot = await buildSnapshot(true);
    return {
      content: [{ type: 'text', text: 'settings updated' }],
      structuredContent: snapshot as unknown as Record<string, unknown>,
    };
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Warm up snapshot and start silent background refresh timer
  void refreshSnapshot(false).catch(() => {});
}

main().catch((err) => {
  console.error('[usage-monitor] fatal error:', err);
  process.exit(1);
});
