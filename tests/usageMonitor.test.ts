import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  LocalTranscriptCollector,
  parseTranscriptLines,
} from '../src/server/localTranscriptCollector.js';
import {
  ExternalQuotaCollector,
  parseExternalQuotaOutput,
} from '../src/server/externalQuotaCollector.js';
import { SettingsStore, sanitizeSettings } from '../src/server/settingsStore.js';
import { DEFAULT_SETTINGS } from '../src/shared/types.js';

test('parseTranscriptLines extracts user title and token metrics accurately', () => {
  const sample = [
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n帮我做一个侧边栏用量监控插件\n</USER_REQUEST>',
      created_at: '2026-12-13T08:00:00Z',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-medium',
      input_tokens: 10000,
      cache_read_tokens: 30000,
      output_tokens: 500,
      created_at: '2026-12-13T08:01:00Z',
    }),
    'not-json-line',
  ].join('\n');

  const parsed = parseTranscriptLines(sample, 'conv-12345678');
  assert.equal(parsed.title, '帮我做一个侧边栏用量监控插件');
  assert.equal(parsed.steps.length, 1);
  assert.equal(parsed.steps[0].inputTokens, 10000);
  assert.equal(parsed.steps[0].cacheReadTokens, 30000);
  assert.equal(parsed.steps[0].outputTokens, 500);
});

test('LocalTranscriptCollector aggregates rolling 5h, today, and 7-day windows', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-monitor-test-'));
  try {
    const convDir = path.join(tmpDir, 'conv-a', '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });

    const now = new Date('2026-12-13T10:00:00Z');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        content: '<USER_REQUEST>测试对话A</USER_REQUEST>',
        created_at: '2026-12-13T09:00:00Z',
      }),
      // Within 5h
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-pro',
        input_tokens: 2000,
        cache_read_tokens: 8000,
        output_tokens: 400,
        created_at: '2026-12-13T09:30:00Z',
      }),
      // Older than 5h, within 7 days
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-flash',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 200,
        created_at: '2026-12-11T10:00:00Z',
      }),
    ].join('\n');

    await fs.writeFile(path.join(convDir, 'transcript.jsonl'), lines, 'utf8');

    const collector = new LocalTranscriptCollector(tmpDir);
    const snap = await collector.collect(now);

    assert.equal(snap.scannedConversations, 1);
    assert.equal(snap.fiveHourWindowMode, 'rolling');
    assert.equal(snap.rolling5h.calls, 1);
    assert.equal(snap.rolling5h.billableTokens, 2400);
    assert.equal(snap.rolling5h.totalTokens, 10400);
    assert.equal(snap.rolling5h.cacheHitRate, 80);
    assert.equal(snap.last7Days.calls, 2);
    assert.equal(snap.byModel.length, 2);
    assert.equal(snap.recentConversations[0].title, '测试对话A');
    assert.equal(snap.recentConversations[0].latestContextTokens, 10400);

    // Simulate official 5h cycle reset 10 minutes ago (09:50): earlier 09:30 call should be excluded
    const alignedSnap = await collector.collect(now, {
      fiveHourWindowStartMs: Date.parse('2026-12-13T09:50:00Z'),
    });
    assert.equal(alignedSnap.fiveHourWindowMode, 'official_cycle');
    assert.equal(alignedSnap.rolling5h.calls, 0);
    assert.equal(alignedSnap.rolling5h.billableTokens, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseExternalQuotaOutput pools models and parses reset durations', () => {
  const jsonModels = parseExternalQuotaOutput(
    JSON.stringify({
      models: [
        { label: 'Gemini 3 Flash', remainingPercentage: 0.87, timeUntilResetMs: 8_100_000 },
        { label: 'Nano Banana 3', remainingPercentage: 0.87, timeUntilResetMs: 8_100_000 },
        { label: 'Claude Opus 5.5', remainingPercentage: 1, timeUntilResetMs: 0 },
        { label: 'Claude Sonnet 5.5', remainingPercentage: 1, timeUntilResetMs: 0 },
      ],
    }),
  );
  assert.equal(jsonModels.length, 2);
  assert.equal(jsonModels[0].model, 'Gemini');
  assert.equal(jsonModels[0].remainingPercent, 87);
  assert.equal(jsonModels[0].windowLabel, '5h');
  assert.equal(jsonModels[0].resetText, '2h 15m');
  assert.equal(typeof jsonModels[0].resetAtMs, 'number');
  assert.equal(jsonModels[1].model, 'Claude & GPT');
  assert.equal(jsonModels[1].remainingPercent, 100);
  assert.equal(jsonModels[1].status, 'ok');

  const textModels = parseExternalQuotaOutput(
    'Gemini 4 Pro   | 65% remaining | resets in 2h 15m\nClaude Sonnet  | 20% remaining | resets in 4h',
  );
  assert.equal(textModels.length, 2);
  assert.equal(textModels[0].model, 'Gemini');
  assert.equal(textModels[0].remainingPercent, 65);
  assert.equal(textModels[0].resetText, '2h 15m');
});

test('ExternalQuotaCollector degrades gracefully when command is missing', async () => {
  const collector = new ExternalQuotaCollector({
    runner: async () => {
      throw new Error('spawn antigravity-usage ENOENT');
    },
  });
  const snap = await collector.collect(DEFAULT_SETTINGS, true);
  assert.equal(snap.available, false);
  assert.match(snap.error ?? '', /未检测到命令/);
});

test('SettingsStore persists and sanitizes bounds', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-settings-test-'));
  try {
    const store = new SettingsStore(tmpDir);
    const initial = await store.load();
    assert.equal(initial.refreshIntervalSec, 60);

    const updated = await store.update({
      refreshIntervalSec: 2, // should clamp to 10
      rolling5hTokenLimit: 5_000_000,
      autoRefresh: false,
    });
    assert.equal(updated.refreshIntervalSec, 10);
    assert.equal(updated.rolling5hTokenLimit, 5_000_000);
    assert.equal(updated.autoRefresh, false);

    const reloaded = await new SettingsStore(tmpDir).load();
    assert.deepEqual(reloaded, updated);
    assert.equal(sanitizeSettings({ dailyTokenLimit: -50 }).dailyTokenLimit, 10_000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
