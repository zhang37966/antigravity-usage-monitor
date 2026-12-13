import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ConversationUsageSummary,
  DailyUsagePoint,
  LocalUsageSnapshot,
  ModelUsageSummary,
  WindowUsage,
} from '../shared/types.js';

interface ParsedModelStep {
  timestampMs: number;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

interface CachedTranscript {
  mtimeMs: number;
  size: number;
  conversationId: string;
  title: string;
  steps: ParsedModelStep[];
}

function formatLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function emptyWindow(): WindowUsage {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    billableTokens: 0,
    totalTokens: 0,
    calls: 0,
    cacheHitRate: 0,
  };
}

function finalizeWindow(w: WindowUsage): WindowUsage {
  const promptTotal = w.inputTokens + w.cacheReadTokens;
  return {
    ...w,
    billableTokens: w.inputTokens + w.outputTokens,
    totalTokens: w.inputTokens + w.cacheReadTokens + w.outputTokens,
    cacheHitRate: promptTotal > 0 ? Math.round((w.cacheReadTokens / promptTotal) * 1000) / 10 : 0,
  };
}

function addStepToWindow(w: WindowUsage, step: ParsedModelStep): void {
  w.inputTokens += step.inputTokens;
  w.cacheReadTokens += step.cacheReadTokens;
  w.outputTokens += step.outputTokens;
  w.calls += 1;
}

function extractUserTitle(content: unknown): string | null {
  if (typeof content !== 'string' || !content.trim()) {
    return null;
  }
  const match = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const raw = (match ? match[1] : content).replace(/\s+/g, ' ').trim();
  if (!raw) {
    return null;
  }
  return raw.length > 42 ? `${raw.slice(0, 42)}…` : raw;
}

export function parseTranscriptLines(
  rawText: string,
  conversationId: string,
): { title: string; steps: ParsedModelStep[] } {
  const lines = rawText.split(/\r?\n/);
  let title: string | null = null;
  const steps: ParsedModelStep[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') {
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (!title && obj.type === 'USER_INPUT') {
      const candidate = extractUserTitle(obj.content);
      if (candidate) {
        title = candidate;
      }
    }

    const inputTokens =
      typeof obj.input_tokens === 'number' && Number.isFinite(obj.input_tokens)
        ? Math.max(0, obj.input_tokens)
        : 0;
    const cacheReadTokens =
      typeof obj.cache_read_tokens === 'number' && Number.isFinite(obj.cache_read_tokens)
        ? Math.max(0, obj.cache_read_tokens)
        : 0;
    const outputTokens =
      typeof obj.output_tokens === 'number' && Number.isFinite(obj.output_tokens)
        ? Math.max(0, obj.output_tokens)
        : 0;

    if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
      continue;
    }

    const createdAt = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
    const timestampMs = Number.isFinite(createdAt) ? createdAt : 0;
    const model =
      typeof obj.model === 'string' && obj.model.trim().length > 0 ? obj.model.trim() : 'unknown';

    steps.push({
      timestampMs,
      model,
      inputTokens,
      cacheReadTokens,
      outputTokens,
    });
  }

  return {
    title: title ?? `对话 ${conversationId.slice(0, 8)}`,
    steps,
  };
}

export function getDefaultBrainDir(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

export class LocalTranscriptCollector {
  private readonly brainDir: string;
  private readonly cache = new Map<string, CachedTranscript>();

  constructor(brainDir: string = getDefaultBrainDir()) {
    this.brainDir = brainDir;
  }

  async collect(
    now: Date = new Date(),
    options?: { fiveHourWindowStartMs?: number | null },
  ): Promise<LocalUsageSnapshot> {
    let entries: string[] = [];
    try {
      const dirents = await fs.readdir(this.brainDir, { withFileTypes: true });
      entries = dirents.filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      entries = [];
    }

    const activePaths = new Set<string>();
    const transcripts: CachedTranscript[] = [];

    for (const conversationId of entries) {
      const filePath = path.join(
        this.brainDir,
        conversationId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      let stat;
      try {
        stat = await fs.stat(filePath);
      } catch {
        continue;
      }

      activePaths.add(filePath);
      const cached = this.cache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        transcripts.push(cached);
        continue;
      }

      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const parsed = parseTranscriptLines(raw, conversationId);
        const item: CachedTranscript = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          conversationId,
          title: parsed.title,
          steps: parsed.steps,
        };
        this.cache.set(filePath, item);
        transcripts.push(item);
      } catch {
        continue;
      }
    }

    for (const key of this.cache.keys()) {
      if (!activePaths.has(key)) {
        this.cache.delete(key);
      }
    }

    const nowMs = now.getTime();
    const defaultRollingStartMs = nowMs - 5 * 60 * 60 * 1000;
    const customStart = options?.fiveHourWindowStartMs;
    const useOfficialCycle =
      typeof customStart === 'number' &&
      Number.isFinite(customStart) &&
      customStart >= defaultRollingStartMs - 10 * 60 * 1000 &&
      customStart <= nowMs + 60_000;
    const fiveHoursAgoMs = useOfficialCycle ? customStart : defaultRollingStartMs;
    const fiveHourWindowMode = useOfficialCycle ? 'official_cycle' : 'rolling';
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const sevenDaysStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - 6,
    ).getTime();

    const rolling5h = emptyWindow();
    const today = emptyWindow();
    const last7Days = emptyWindow();

    const dailyMap = new Map<string, DailyUsagePoint>();
    for (let i = 6; i >= 0; i -= 1) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = formatLocalDateKey(d);
      dailyMap.set(key, {
        date: key,
        label: key.slice(5),
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        billableTokens: 0,
        totalTokens: 0,
        calls: 0,
      });
    }

    const modelMap = new Map<string, WindowUsage>();
    const convSummaries: ConversationUsageSummary[] = [];

    for (const t of transcripts) {
      if (t.steps.length === 0) {
        continue;
      }

      let convBillable = 0;
      let convTotal = 0;
      let latestStep = t.steps[t.steps.length - 1];

      for (const step of t.steps) {
        const ts = step.timestampMs || t.mtimeMs;
        if (ts >= latestStep.timestampMs) {
          latestStep = step;
        }
        convBillable += step.inputTokens + step.outputTokens;
        convTotal += step.inputTokens + step.cacheReadTokens + step.outputTokens;

        if (ts >= fiveHoursAgoMs && ts <= nowMs + 60_000) {
          addStepToWindow(rolling5h, step);
        }
        if (ts >= todayStart) {
          addStepToWindow(today, step);
        }
        if (ts >= sevenDaysStart) {
          addStepToWindow(last7Days, step);

          const dayKey = formatLocalDateKey(new Date(ts));
          const point = dailyMap.get(dayKey);
          if (point) {
            point.inputTokens += step.inputTokens;
            point.cacheReadTokens += step.cacheReadTokens;
            point.outputTokens += step.outputTokens;
            point.billableTokens += step.inputTokens + step.outputTokens;
            point.totalTokens += step.inputTokens + step.cacheReadTokens + step.outputTokens;
            point.calls += 1;
          }

          let mWin = modelMap.get(step.model);
          if (!mWin) {
            mWin = emptyWindow();
            modelMap.set(step.model, mWin);
          }
          addStepToWindow(mWin, step);
        }
      }

      const lastActiveMs = latestStep.timestampMs || t.mtimeMs;
      convSummaries.push({
        conversationId: t.conversationId,
        title: t.title,
        lastActiveAt: new Date(lastActiveMs).toISOString(),
        latestModel: latestStep.model,
        latestContextTokens:
          latestStep.inputTokens + latestStep.cacheReadTokens + latestStep.outputTokens,
        latestInputTokens: latestStep.inputTokens,
        latestCacheReadTokens: latestStep.cacheReadTokens,
        latestOutputTokens: latestStep.outputTokens,
        totalBillableTokens: convBillable,
        totalTokens: convTotal,
        calls: t.steps.length,
      });
    }

    const finalLast7Days = finalizeWindow(last7Days);
    const byModel: ModelUsageSummary[] = Array.from(modelMap.entries())
      .map(([model, rawWin]) => {
        const w = finalizeWindow(rawWin);
        const sharePercent =
          finalLast7Days.totalTokens > 0
            ? Math.round((w.totalTokens / finalLast7Days.totalTokens) * 1000) / 10
            : 0;
        return {
          model,
          calls: w.calls,
          inputTokens: w.inputTokens,
          cacheReadTokens: w.cacheReadTokens,
          outputTokens: w.outputTokens,
          billableTokens: w.billableTokens,
          totalTokens: w.totalTokens,
          cacheHitRate: w.cacheHitRate,
          sharePercent,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    convSummaries.sort((a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt));

    return {
      brainDir: this.brainDir,
      scannedConversations: transcripts.length,
      fiveHourWindowMode,
      fiveHourWindowStartAt: new Date(fiveHoursAgoMs).toISOString(),
      rolling5h: finalizeWindow(rolling5h),
      today: finalizeWindow(today),
      last7Days: finalLast7Days,
      dailySeries: Array.from(dailyMap.values()),
      byModel,
      recentConversations: convSummaries.slice(0, 10),
    };
  }
}
