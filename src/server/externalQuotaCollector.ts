import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  ExternalQuotaModel,
  ExternalQuotaSnapshot,
  MonitorSettings,
} from '../shared/types.js';

const execFileAsync = promisify(execFile);

const INSTALL_HINT =
  '如需显示官方剩余配额与刷新倒计时，可先安装开源工具 antigravity-usage（或在设置中填写自定义查询命令）。';

function classifyStatus(remainingPercent: number | null): ExternalQuotaModel['status'] {
  if (remainingPercent === null) return 'unknown';
  if (remainingPercent <= 15) return 'critical';
  if (remainingPercent <= 35) return 'warning';
  return 'ok';
}

function clampPercent(val: number): number {
  return Math.max(0, Math.min(100, Math.round(val * 10) / 10));
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const totalMinutes = Math.floor(ms / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

function detectPoolName(rawModelName: string): string {
  const lower = rawModelName.toLowerCase();
  if (/(gemini|nano\s*banana|imagen|veo|gemma)/i.test(lower)) {
    return 'Gemini';
  }
  if (/(claude|opus|sonnet|haiku|gpt|openai|\bo1\b|\bo3\b|\bo4\b)/i.test(lower)) {
    return 'Claude & GPT';
  }
  return rawModelName;
}

function inferWindowLabel(resetMs: number | null, remaining: number | null): string {
  if (resetMs !== null && resetMs > 0) {
    // <= 6 hours => rolling 5h limit; > 6 hours => weekly limit
    return resetMs <= 6 * 60 * 60 * 1000 ? '5h' : '周限额';
  }
  if (remaining !== null && remaining >= 100) {
    return '5h（满额）';
  }
  return '当前窗口';
}

interface RawParsedQuota {
  pool: string;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetMs: number | null;
  resetText: string | null;
}

function aggregateByPool(rawItems: RawParsedQuota[], nowMs: number = Date.now()): ExternalQuotaModel[] {
  const groups = new Map<string, RawParsedQuota[]>();
  for (const item of rawItems) {
    const arr = groups.get(item.pool) ?? [];
    arr.push(item);
    groups.set(item.pool, arr);
  }

  const orderWeight = (name: string): number => {
    if (name === 'Gemini') return 0;
    if (name === 'Claude & GPT') return 1;
    return 2;
  };

  return Array.from(groups.entries())
    .sort(([a], [b]) => orderWeight(a) - orderWeight(b) || a.localeCompare(b))
    .map(([pool, list]) => {
      const validRems = list
        .map((x) => x.remainingPercent)
        .filter((v): v is number => v !== null);
      const remaining = validRems.length > 0 ? Math.min(...validRems) : null;
      const used = remaining !== null ? clampPercent(100 - remaining) : null;

      const validResetMs = list
        .map((x) => x.resetMs)
        .filter((v): v is number => v !== null && v > 0);
      const minResetMs = validResetMs.length > 0 ? Math.min(...validResetMs) : null;

      const fallbackResetText = list.find((x) => x.resetText)?.resetText ?? null;
      const resetText = minResetMs !== null ? formatDurationMs(minResetMs) : fallbackResetText;
      const resetAtMs = minResetMs !== null ? nowMs + minResetMs : null;
      const windowLabel = inferWindowLabel(minResetMs, remaining);

      return {
        model: pool,
        windowLabel,
        remainingPercent: remaining,
        usedPercent: used,
        resetText,
        resetAtMs,
        status: classifyStatus(remaining),
      };
    });
}

export function parseExternalQuotaOutput(rawOutput: string): ExternalQuotaModel[] {
  const trimmed = rawOutput.trim();
  if (!trimmed) return [];

  // 1. Try JSON parsing first
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' && parsed !== null
          ? ((parsed as Record<string, unknown>).models ??
            (parsed as Record<string, unknown>).quotas ??
            (parsed as Record<string, unknown>).data ??
            [])
          : [];

      if (Array.isArray(items)) {
        const rawParsed: RawParsedQuota[] = [];
        const nowMs = Date.now();
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          if (rec.isAutocompleteOnly === true) continue;

          const name = String(
            rec.label ?? rec.displayName ?? rec.model ?? rec.name ?? rec.id ?? '',
          ).trim();
          if (!name) continue;

          let remaining: number | null = null;
          let used: number | null = null;

          if (typeof rec.remainingPercent === 'number') {
            remaining = clampPercent(
              rec.remainingPercent <= 1 && rec.remainingPercent > 0
                ? rec.remainingPercent * 100
                : rec.remainingPercent,
            );
            used = clampPercent(100 - remaining);
          } else if (typeof rec.remainingPercentage === 'number') {
            remaining = clampPercent(
              rec.remainingPercentage <= 1 && rec.remainingPercentage > 0
                ? rec.remainingPercentage * 100
                : rec.remainingPercentage,
            );
            used = clampPercent(100 - remaining);
          } else if (typeof rec.remainingFraction === 'number') {
            remaining = clampPercent(rec.remainingFraction * 100);
            used = clampPercent(100 - remaining);
          } else if (typeof rec.remaining === 'number') {
            remaining = clampPercent(
              rec.remaining <= 1 && rec.remaining > 0 ? rec.remaining * 100 : rec.remaining,
            );
            used = clampPercent(100 - remaining);
          } else if (typeof rec.usedPercent === 'number') {
            used = clampPercent(rec.usedPercent);
            remaining = clampPercent(100 - used);
          } else if (typeof rec.usedPercentage === 'number') {
            used = clampPercent(rec.usedPercentage);
            remaining = clampPercent(100 - used);
          }

          let resetMs: number | null = null;
          if (typeof rec.timeUntilResetMs === 'number' && rec.timeUntilResetMs > 0) {
            resetMs = rec.timeUntilResetMs;
          } else if (typeof rec.resetTime === 'string' && rec.resetTime.trim()) {
            const parsedTs = Date.parse(rec.resetTime);
            if (Number.isFinite(parsedTs) && parsedTs > nowMs) {
              resetMs = parsedTs - nowMs;
            }
          } else if (typeof rec.resetAt === 'string' && rec.resetAt.trim()) {
            const parsedTs = Date.parse(rec.resetAt);
            if (Number.isFinite(parsedTs) && parsedTs > nowMs) {
              resetMs = parsedTs - nowMs;
            }
          }

          const resetText =
            resetMs !== null
              ? formatDurationMs(resetMs)
              : typeof rec.resetIn === 'string'
                ? rec.resetIn
                : typeof rec.reset === 'string'
                  ? rec.reset
                  : null;

          rawParsed.push({
            pool: detectPoolName(name),
            remainingPercent: remaining,
            usedPercent: used,
            resetMs,
            resetText,
          });
        }
        if (rawParsed.length > 0) return aggregateByPool(rawParsed);
      }
    } catch {
      // Fall through to text parser
    }
  }

  // 2. Fallback: strip ANSI escape codes and parse tabular/line output
  const clean = trimmed.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
  const lines = clean.split(/\r?\n/);
  const rawParsed: RawParsedQuota[] = [];

  for (const line of lines) {
    const percentMatch = line.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!percentMatch) continue;

    const pct = clampPercent(Number(percentMatch[1]));
    const isUsed = /\bused\b|已用/i.test(line);
    const remaining = isUsed ? clampPercent(100 - pct) : pct;
    const used = clampPercent(100 - remaining);

    const beforePct = line
      .slice(0, percentMatch.index ?? 0)
      .replace(/[│|•▪▸\[\]()█▓▒░─═\-]+/g, ' ')
      .trim();
    const modelName = beforePct.split(/\s{2,}/)[0]?.trim() || '';
    if (!modelName || modelName.length < 2 || /^(model|quota|total|status)$/i.test(modelName)) {
      continue;
    }

    const resetMatch = line.match(
      /(?:reset(?:s)?(?:\s+in|\s+at)?|刷新|重置)\s*[:：]?\s*([0-9]+[dhms](?:\s*[0-9]+[dhms])*|\d{1,2}:\d{2}(?::\d{2})?)/i,
    );

    rawParsed.push({
      pool: detectPoolName(modelName.slice(0, 48)),
      remainingPercent: remaining,
      usedPercent: used,
      resetMs: null,
      resetText: resetMatch ? resetMatch[1].trim() : null,
    });
  }

  return rawParsed.length > 0 ? aggregateByPool(rawParsed) : [];
}

export type CommandRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: CommandRunner = async (command, args, timeoutMs) => {
  const isWin = process.platform === 'win32';
  const result = await execFileAsync(command, args, {
    timeout: timeoutMs,
    windowsHide: true,
    shell: isWin,
    maxBuffer: 512 * 1024,
  });
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
};

export class ExternalQuotaCollector {
  private readonly runner: CommandRunner;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private cached: { key: string; expiresAt: number; snapshot: ExternalQuotaSnapshot } | null =
    null;

  constructor(options?: {
    runner?: CommandRunner;
    cacheTtlMs?: number;
    timeoutMs?: number;
  }) {
    this.runner = options?.runner ?? defaultRunner;
    this.cacheTtlMs = options?.cacheTtlMs ?? 30_000;
    this.timeoutMs = options?.timeoutMs ?? 8_000;
  }

  async collect(
    settings: MonitorSettings,
    forceRefresh = false,
  ): Promise<ExternalQuotaSnapshot> {
    if (!settings.enableExternalQuota) {
      return {
        enabled: false,
        available: false,
        command: settings.externalCommand,
        fetchedAt: null,
        fromCache: false,
        models: [],
        rawSummary: null,
        error: null,
        installHint: INSTALL_HINT,
      };
    }

    const cacheKey = settings.externalCommand;
    const now = Date.now();
    if (!forceRefresh && this.cached && this.cached.key === cacheKey && now < this.cached.expiresAt) {
      return { ...this.cached.snapshot, fromCache: true };
    }

    const parts = settings.externalCommand.trim().split(/\s+/).filter(Boolean);
    const bin = parts[0] ?? 'antigravity-usage';
    const baseArgs = parts.slice(1);
    const args = baseArgs.length > 0 ? baseArgs : ['--json'];

    try {
      const { stdout, stderr } = await this.runner(bin, args, this.timeoutMs);
      const combined = stdout.trim() || stderr.trim();
      const models = parseExternalQuotaOutput(combined);
      const snapshot: ExternalQuotaSnapshot = {
        enabled: true,
        available: models.length > 0 || combined.length > 0,
        command: `${bin} ${args.join(' ')}`.trim(),
        fetchedAt: new Date().toISOString(),
        fromCache: false,
        models,
        rawSummary: models.length === 0 && combined ? combined.slice(0, 400) : null,
        error: null,
        installHint: INSTALL_HINT,
      };
      this.cached = { key: cacheKey, expiresAt: now + this.cacheTtlMs, snapshot };
      return snapshot;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isNotFound =
        /ENOENT|not recognized|无法将.*识别为|不是内部或外部命令|command not found|\uFFFD/i.test(
          message,
        );
      const snapshot: ExternalQuotaSnapshot = {
        enabled: true,
        available: false,
        command: `${bin} ${args.join(' ')}`.trim(),
        fetchedAt: new Date().toISOString(),
        fromCache: false,
        models: [],
        rawSummary: null,
        error: isNotFound ? `未检测到命令 "${bin}"` : `执行失败，请检查命令配置`,
        installHint: INSTALL_HINT,
      };
      this.cached = { key: cacheKey, expiresAt: now + this.cacheTtlMs, snapshot };
      return snapshot;
    }
  }
}
