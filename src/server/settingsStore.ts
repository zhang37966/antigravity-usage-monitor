import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_SETTINGS, type MonitorSettings } from '../shared/types.js';

export function sanitizeSettings(
  input: Partial<MonitorSettings> | null | undefined,
  base: MonitorSettings = DEFAULT_SETTINGS,
): MonitorSettings {
  const src = input ?? {};

  const refreshIntervalSec =
    typeof src.refreshIntervalSec === 'number' && Number.isFinite(src.refreshIntervalSec)
      ? Math.min(600, Math.max(10, Math.round(src.refreshIntervalSec)))
      : base.refreshIntervalSec;

  const rolling5hTokenLimit =
    typeof src.rolling5hTokenLimit === 'number' && Number.isFinite(src.rolling5hTokenLimit)
      ? Math.min(1_000_000_000, Math.max(10_000, Math.round(src.rolling5hTokenLimit)))
      : base.rolling5hTokenLimit;

  const dailyTokenLimit =
    typeof src.dailyTokenLimit === 'number' && Number.isFinite(src.dailyTokenLimit)
      ? Math.min(5_000_000_000, Math.max(10_000, Math.round(src.dailyTokenLimit)))
      : base.dailyTokenLimit;

  const externalCommand =
    typeof src.externalCommand === 'string' && src.externalCommand.trim().length > 0
      ? src.externalCommand.trim().slice(0, 260)
      : base.externalCommand;

  return {
    autoRefresh: typeof src.autoRefresh === 'boolean' ? src.autoRefresh : base.autoRefresh,
    refreshIntervalSec,
    rolling5hTokenLimit,
    dailyTokenLimit,
    includeCacheInLimit:
      typeof src.includeCacheInLimit === 'boolean'
        ? src.includeCacheInLimit
        : base.includeCacheInLimit,
    enableExternalQuota:
      typeof src.enableExternalQuota === 'boolean'
        ? src.enableExternalQuota
        : base.enableExternalQuota,
    externalCommand,
    hideExternalHint:
      typeof src.hideExternalHint === 'boolean' ? src.hideExternalHint : base.hideExternalHint,
  };
}

export class SettingsStore {
  private readonly filePath: string;
  private cached: MonitorSettings | null = null;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'settings.json');
  }

  async load(): Promise<MonitorSettings> {
    if (this.cached) {
      return { ...this.cached };
    }
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<MonitorSettings>;
      this.cached = sanitizeSettings(parsed, DEFAULT_SETTINGS);
    } catch {
      this.cached = { ...DEFAULT_SETTINGS };
    }
    return { ...this.cached };
  }

  async update(patch: Partial<MonitorSettings>): Promise<MonitorSettings> {
    const current = await this.load();
    const next = sanitizeSettings(patch, current);
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8');
    await fs.rename(tmpPath, this.filePath);
    this.cached = next;
    return { ...next };
  }
}
