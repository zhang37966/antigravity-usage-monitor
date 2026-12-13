export interface MonitorSettings {
  autoRefresh: boolean;
  refreshIntervalSec: number;
  rolling5hTokenLimit: number;
  dailyTokenLimit: number;
  includeCacheInLimit: boolean;
  enableExternalQuota: boolean;
  externalCommand: string;
  hideExternalHint: boolean;
}

export const DEFAULT_SETTINGS: MonitorSettings = {
  autoRefresh: true,
  refreshIntervalSec: 60,
  rolling5hTokenLimit: 2_000_000,
  dailyTokenLimit: 8_000_000,
  includeCacheInLimit: false,
  enableExternalQuota: true,
  externalCommand: 'antigravity-usage',
  hideExternalHint: false,
};

export interface WindowUsage {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  billableTokens: number;
  totalTokens: number;
  calls: number;
  cacheHitRate: number;
}

export interface DailyUsagePoint {
  date: string; // YYYY-MM-DD (local timezone)
  label: string; // MM-DD
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  billableTokens: number;
  totalTokens: number;
  calls: number;
}

export interface ModelUsageSummary {
  model: string;
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  billableTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  sharePercent: number;
}

export interface ConversationUsageSummary {
  conversationId: string;
  title: string;
  lastActiveAt: string;
  latestModel: string;
  latestContextTokens: number;
  latestInputTokens: number;
  latestCacheReadTokens: number;
  latestOutputTokens: number;
  totalBillableTokens: number;
  totalTokens: number;
  calls: number;
}

export interface LocalUsageSnapshot {
  brainDir: string;
  scannedConversations: number;
  fiveHourWindowMode: 'official_cycle' | 'rolling';
  fiveHourWindowStartAt: string;
  rolling5h: WindowUsage;
  today: WindowUsage;
  last7Days: WindowUsage;
  dailySeries: DailyUsagePoint[];
  byModel: ModelUsageSummary[];
  recentConversations: ConversationUsageSummary[];
}

export interface ExternalQuotaModel {
  model: string;
  windowLabel?: string | null;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetText: string | null;
  resetAtMs?: number | null;
  status: 'ok' | 'warning' | 'critical' | 'unknown';
}

export interface ExternalQuotaSnapshot {
  enabled: boolean;
  available: boolean;
  command: string;
  fetchedAt: string | null;
  fromCache: boolean;
  models: ExternalQuotaModel[];
  rawSummary: string | null;
  error: string | null;
  installHint: string;
}

export interface UsageSnapshot {
  updatedAt: string;
  localUsage: LocalUsageSnapshot;
  externalQuota: ExternalQuotaSnapshot;
  settings: MonitorSettings;
}
