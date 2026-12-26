import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAgyCodexSwarmsMcpServer, MAX_MCP_UI_RESPONSE_BYTES } from '../src/server/mcp-server.js';
import { SwarmOrchestrator } from '../src/server/orchestrator.js';
import { parseAgyUsageBuckets, QuotaTracker } from '../src/server/quota-tracker.js';
import type { UsageAnalyticsResponse } from '../src/server/types.js';
import { UsageAnalyticsStore } from '../src/server/usage-analytics.js';
import {
  buildDrawerSwarmNeuralInput,
  buildFleetMapNeuralInput,
  buildSummarySwarmNeuralInput,
} from '../src/ui/center-graph.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

test('legacy quota percentages retain their attribution and upgrade to canonical keys on flush', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-usage-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'usage-history.json');
  const nowMs = Date.UTC(2026, 11, 20, 10);
  const legacy = { pureOaiswarmWeeklyPct: 1.25, pureOaiswarmFiveHourPct: 2.5, pureTotal: 5000, total: 5000 };
  writeFileSync(file, JSON.stringify({
    version: 1,
    hours: {
      [nowMs]: {
        hourStartMs: nowMs,
        codex: legacy,
        gemini: { ...legacy, pureSwarmWeeklyPct: 0, pureSwarmFiveHourPct: 4 },
      },
    },
  }));

  const store = new UsageAnalyticsStore(dir);
  const idle = { active: false, swarmWorkers: 0, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null };
  const query = {
    nowMs, quota: new QuotaTracker(dir).getSnapshot(nowMs),
    machineActivity: { codex: idle, gemini: idle, checkedAt: new Date(nowMs).toISOString() },
  };
  const { efficiency } = store.queryAnalytics(query);
  assert.equal(efficiency.codex.weekly.pureSwarm, true);
  assert.equal(efficiency.codex.weekly.totalPerPct, 4000);
  assert.equal(efficiency.codex.fiveHour.totalPerPct, 2000);
  store.flush();

  const saved = readFileSync(file, 'utf8');
  assert.doesNotMatch(saved, /pureOaiswarm/);
  const { codex, gemini } = JSON.parse(saved).hours[nowMs];
  assert.equal(codex.pureSwarmWeeklyPct, 1.25);
  assert.equal(codex.pureSwarmFiveHourPct, 2.5);
  assert.equal(gemini.pureSwarmWeeklyPct, 0);
  assert.equal(gemini.pureSwarmFiveHourPct, 4);
  assert.deepEqual(new UsageAnalyticsStore(dir).queryAnalytics(query).efficiency, efficiency);
});

test('QuotaTracker anchors realtime drain timer to first Codex chat start and guards 1% quantization spikes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-quota-session-'));
  try {
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const reset7d = Math.floor((t0 + 5 * DAY_MS) / 1000);
    const tracker = new QuotaTracker(dir);

    // Baseline quota observed at 10:00 (40%) right as user starts first Codex chat
    tracker.recordReadResponse(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          planType: 'pro',
          primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: reset7d },
        },
      },
      t0,
    );
    tracker.noteDialogueActivity('codex', t0);

    // Unchanged periodic polls at 10:05 and 10:10 while chat is running
    tracker.recordReadResponse(
      { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: reset7d } } },
      t0 + 5 * 60_000,
    );
    tracker.noteDialogueActivity('codex', t0 + 5 * 60_000);
    tracker.recordReadResponse(
      { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: reset7d } } },
      t0 + 10 * 60_000,
    );
    tracker.noteDialogueActivity('codex', t0 + 10 * 60_000);

    // First 1% ticks at 10:12 (only 2 minutes after the 10:10 sample, but 12 minutes after chat started at 10:00!)
    const snap12 = tracker.recordReadResponse(
      { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: reset7d } } },
      t0 + 12 * 60_000,
    );
    const w12 = snap12.primary!.windows[0];
    assert.equal(w12.usedPercent, 41);
    assert.equal(w12.rateSource, 'recent');
    // 1% / (12/60 h) = 5.0 %/h (old code jumped to 30%/h by anchoring to 10:10!)
    assert.equal(w12.drainRatePerHour, 5);
    assert.equal(w12.sessionStartedAt, new Date(t0).toISOString());

    // Separate test: immediate 1% quantization boundary tick 1 minute after first chat start must NOT jump to 60%/h
    const dir2 = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-quota-warmup-'));
    try {
      const tr2 = new QuotaTracker(dir2);
      tr2.recordReadResponse(
        { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: reset7d } } },
        t0,
      );
      tr2.noteDialogueActivity('codex', t0);
      const snapWarm = tr2.recordReadResponse(
        { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: reset7d } } },
        t0 + 60_000,
      );
      const wWarm = snapWarm.primary!.windows[0];
      assert.equal(wWarm.warmingUp, true);
      assert.ok((wWarm.drainRatePerHour ?? 999) <= 5, `Expected smoothed warmup rate <= 5%/h, got ${wWarm.drainRatePerHour}`);

      // Genuine heavy burn (+5% in 10 min) is NOT clamped
      const snapHeavy = tr2.recordReadResponse(
        { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 45, windowDurationMins: 10080, resetsAt: reset7d } } },
        t0 + 10 * 60_000,
      );
      assert.equal(snapHeavy.primary!.windows[0].drainRatePerHour, 30);
      assert.equal(snapHeavy.primary!.windows[0].warmingUp, undefined);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QuotaTracker deduplicates Codex percentage jitter and parses live Gemini agy usage --json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-quota-jitter-'));
  try {
    const t0 = Date.UTC(2026, 11, 21, 8, 0, 0);
    const reset7d = Math.floor((t0 + 5 * DAY_MS) / 1000);
    const analytics = new UsageAnalyticsStore(dir);
    const tracker = new QuotaTracker(dir);
    tracker.attachAnalytics(analytics, () => ({ isLocal: true, isSwarmOnly: true }));

    // Oscillating Codex notifications: 36 -> 37 -> 36 -> 37 -> 36 -> 37 within 5 seconds
    const seq = [36, 37, 36, 37, 36, 37];
    seq.forEach((pct, i) => {
      tracker.recordSparseNotification(
        { rateLimits: { limitId: 'codex', primary: { usedPercent: pct, windowDurationMins: 10080, resetsAt: reset7d } } },
        t0 + i * 500,
      );
    });

    const attr = analytics.getCurrentWeeklyAttribution('codex', reset7d, t0 + 10_000);
    assert.equal(attr.localUsedPct, 1, 'Jitter 36<->37 must only count +1%, never +3%');

    // Parse exact agy usage --json output format
    const agySample = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  window: 'weekly',
                  remaining_fraction: 0.7084113359451294,
                  reset_time: '2026-12-26T21:51:27Z',
                },
                {
                  id: 'gemini-5h',
                  window: '5h',
                  remaining_fraction: 0.9623011350631714,
                  reset_time: '2026-12-22T09:35:58Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.88 },
                { id: '3p-5h', window: '5h', remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    };
    const parsed = parseAgyUsageBuckets(agySample);
    assert.ok(parsed.gemini);
    assert.equal(parsed.gemini!.windows.length, 2);
    assert.equal(parsed.gemini!.windows[0].label, '5h');
    assert.equal(parsed.gemini!.windows[0].usedPercent, 3.77);
    assert.equal(parsed.gemini!.windows[1].label, '7d');
    assert.equal(parsed.gemini!.windows[1].usedPercent, 29.16);
    assert.ok(parsed.thirdParty);

    const gSnap1 = tracker.recordGeminiUsageResponse(agySample, t0);
    assert.equal(gSnap1.geminiAvailable, true);
    assert.equal(gSnap1.gemini?.windows[0].usedPercent, 3.77);
    assert.equal(gSnap1.gemini?.windows[1].usedPercent, 29.16);

    // Gemini drops by 0.5% remaining (used rises 29.16 -> 29.66) over 15 minutes
    tracker.noteDialogueActivity('gemini', t0);
    const agySample2 = structuredClone(agySample);
    agySample2.command.data.groups[0].buckets[0].remaining_fraction = 0.7034113359451294;
    const gSnap2 = tracker.recordGeminiUsageResponse(agySample2, t0 + 15 * 60_000);
    const gWeekly = gSnap2.gemini!.windows[1];
    assert.equal(gWeekly.usedPercent, 29.66);
    assert.equal(gWeekly.drainRatePerHour, 2); // 0.5% / 0.25h = 2.0%/h
    assert.equal(gWeekly.localUsedPercent, 0.5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UsageAnalyticsStore tracks local vs remote weekly reset cycles, tokens per 1%, and indefinite history paging', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-usage-indef-'));
  try {
    const store = new UsageAnalyticsStore(dir);
    const tracker = new QuotaTracker(dir);
    let localCodexActive = true;
    let localGeminiActive = true;
    tracker.attachAnalytics(store, (rt) => ({
      isLocal: rt === 'codex' ? localCodexActive : localGeminiActive,
      isSwarmOnly: rt === 'codex' ? localCodexActive : localGeminiActive,
    }));

    // Historical record from 400 days ago (verifying indefinite retention!)
    const ancientMs = Date.UTC(2025, 9, 1, 14, 0, 0);
    const ancientReset = Math.floor((ancientMs + 4 * DAY_MS) / 1000);
    store.recordTokenDelta(
      'codex',
      { input: 20_000_000, cachedInput: 15_000_000, output: 2_000_000, reasoning: 500_000, total: 22_000_000, turns: 12 },
      { atMs: ancientMs, isSwarmOnly: true },
    );
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 2,
      currentUsedPct: 12,
      resetsAtUnix: ancientReset,
      isLocal: true,
      isSwarmOnly: true,
      atMs: ancientMs,
    });

    // Current week: Week 1 (local + remote usage) then rolls over to Week 2!
    const tWeek1 = Date.UTC(2026, 11, 15, 10, 0, 0);
    const resetWeek1 = Math.floor((tWeek1 + 2 * DAY_MS) / 1000);
    const resetWeek2 = resetWeek1 + 7 * 86400;

    // Week 1 baseline at 10%
    tracker.recordReadResponse(
      { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: resetWeek1 } } },
      tWeek1,
    );
    // Local Codex work: 40M input (30M cached, 10M uncached), 4M output (1M reasoning), +4% quota
    localCodexActive = true;
    store.recordTokenDelta(
      'codex',
      { input: 40_000_000, cachedInput: 30_000_000, output: 4_000_000, reasoning: 1_000_000, total: 44_000_000, turns: 20 },
      { atMs: tWeek1 + HOUR_MS, isSwarmOnly: true },
    );
    tracker.recordReadResponse(
      { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 14, windowDurationMins: 10080, resetsAt: resetWeek1 } } },
      tWeek1 + HOUR_MS,
    );

    // Remote Codex usage on another PC while this PC is idle: +6% quota (must NOT affect localUsedPct or shrink tokens/1%!)
    localCodexActive = false;
    tracker.recordReadResponse(
      { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: resetWeek1 } } },
      tWeek1 + 3 * HOUR_MS,
    );

    // Verify Week 1 attribution
    const w1Attr = store.getCurrentWeeklyAttribution('codex', resetWeek1, tWeek1 + 3 * HOUR_MS);
    assert.equal(w1Attr.localUsedPct, 4);
    assert.equal(w1Attr.remoteUsedPct, 6);

    // Tokens per 1% in Week 1 range: 44M / 4% = 11M total/1%, 10M input/1% (2.5M new, 7.5M cached), 1M output/1%
    const tWeek2 = (resetWeek1 + 600) * 1000;
    const effW1 = store.getEfficiencySummary('codex', tWeek1);
    assert.equal(effW1.weekly.totalPerPct, 11_000_000);
    assert.equal(effW1.weekly.inputPerPct, 10_000_000);
    assert.equal(effW1.weekly.uncachedInputPerPct, 2_500_000);
    assert.equal(effW1.weekly.cachedInputPerPct, 7_500_000);
    assert.equal(effW1.weekly.outputPerPct, 1_000_000);
    assert.equal(effW1.weekly.reasoningPerPct, 250_000);
    assert.equal(effW1.weekly.matchedPct, 4);

    // Weekly reset into Week 2! Local resets cleanly to 0, then +2% local in Week 2
    localCodexActive = true;
    tracker.recordReadResponse(
      { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: resetWeek2 } } },
      tWeek2,
    );
    tracker.recordReadResponse(
      { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 2, windowDurationMins: 10080, resetsAt: resetWeek2 } } },
      tWeek2 + HOUR_MS,
    );

    // Record Codex account daily history backfill
    store.recordCodexAccountUsage(
      {
        summary: { lifetimeTokens: 15_000_000_000, peakDailyTokens: 1_500_000_000, currentStreakDays: 8, longestStreakDays: 35 },
        dailyUsageBuckets: [{ startDate: '2025-09-08', tokens: 33_000_000 }],
      },
      tWeek2 + HOUR_MS,
    );

    // Flush and reload from disk to verify indefinite persistence
    store.flush();
    tracker.flush();
    const reloaded = new UsageAnalyticsStore(dir);
    const nowMs = tWeek2 + 2 * HOUR_MS;
    const dummyMachine = {
      codex: { active: true, swarmWorkers: 1, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null },
      gemini: { active: false, swarmWorkers: 0, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null },
      checkedAt: new Date(nowMs).toISOString(),
    };

    const dailyRes = reloaded.queryAnalytics({
      granularity: 'day',
      limit: 30,
      nowMs,
      quota: tracker.getSnapshot(nowMs),
      machineActivity: dummyMachine,
    });
    assert.equal(dailyRes.hasOlder, true, '400-day-old history must remain preserved with hasOlder=true');
    assert.equal(dailyRes.codexAccount?.firstRecordedDate, '2025-09-08');
    // Current Week 2 cycle reset to 2% local; Week 1 (4% local, 6% remote) preserved in weeklyCycles!
    assert.ok(dailyRes.weeklyCycles.codex.length >= 3);
    assert.equal(dailyRes.selectedWeeklyCycle.codex.summary?.localUsedPct, 2);
    assert.equal(dailyRes.selectedWeeklyCycle.codex.summary?.remoteUsedPct, 0);

    // Inspecting historical Week 1 cycle
    const w1Cycle = dailyRes.weeklyCycles.codex.find((c) => c.localUsedPct === 4 && c.remoteUsedPct === 6);
    assert.ok(w1Cycle, 'Previous weekly cycle must be preserved indefinitely');

    // Weekly granularity spanning ancient record
    const weekRes = reloaded.queryAnalytics({
      granularity: 'week',
      startMs: ancientMs,
      endMs: nowMs,
      nowMs,
      quota: tracker.getSnapshot(nowMs),
      machineActivity: dummyMachine,
    });
    assert.ok(weekRes.buckets.some((b) => b.codex.tokens.total === 22_000_000), 'Ancient week must still be queryable');
    // Verify previousWeeklyCycle & weekEfficiency populated cleanly
    assert.ok(dailyRes.previousWeeklyCycle?.codex.summary, 'Previous Codex weekly cycle must be exposed');
    assert.equal(dailyRes.previousWeeklyCycle?.codex.summary?.localUsedPct, 4);
    assert.equal(dailyRes.previousWeeklyCycle?.codex.summary?.remoteUsedPct, 6);
    assert.ok(dailyRes.previousWeeklyCycle!.codex.points.length >= 2);
    assert.equal(dailyRes.weekEfficiency?.codex.previous.totalPerPct, 11_000_000);
    assert.equal(dailyRes.previousWeeklyCycle?.gemini.summary, null);
    assert.equal(dailyRes.weekEfficiency?.gemini.previous.totalPerPct, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UsageAnalyticsStore clamps weekly cycle attribution and self-heals inflated persisted cycles on load', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-usage-clamp-'));
  try {
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    const resetUnix = Math.floor((t0 + 4 * DAY_MS) / 1000);
    const store = new UsageAnalyticsStore(dir);

    // First observation at 38% baseline, then climbs to 99% global (+61% headroom)
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 0,
      currentUsedPct: 38,
      resetsAtUnix: resetUnix,
      isLocal: true,
      isSwarmOnly: true,
      atMs: t0,
    });
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 40,
      currentUsedPct: 78,
      resetsAtUnix: resetUnix,
      isLocal: true,
      isSwarmOnly: true,
      atMs: t0 + HOUR_MS,
    });
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 21,
      currentUsedPct: 99,
      resetsAtUnix: resetUnix,
      isLocal: false,
      isSwarmOnly: false,
      atMs: t0 + 2 * HOUR_MS,
    });
    // Spurious extra delta at global=99 must be clamped to 0 headroom
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 50,
      currentUsedPct: 99,
      resetsAtUnix: resetUnix,
      isLocal: true,
      isSwarmOnly: true,
      atMs: t0 + 3 * HOUR_MS,
    });
    const attr = store.getCurrentWeeklyAttribution('codex', resetUnix, t0 + 3 * HOUR_MS);
    assert.equal(attr.localUsedPct, 40);
    assert.equal(attr.remoteUsedPct, 21);

    // Now test loading a corrupted legacy usage-history.json where local=316, remote=42, base=38, global=99
    const dirCorrupt = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-usage-heal-'));
    try {
      writeFileSync(
        join(dirCorrupt, 'usage-history.json'),
        JSON.stringify({
          version: 1,
          updatedAt: new Date(t0).toISOString(),
          seededSwarmMembers: {},
          seededInitialSwarms: true,
          seededQuotaHistory: true,
          hours: {
            [String(t0)]: {
              hourStartMs: t0,
              codex: {
                input: 650_000_000,
                cachedInput: 500_000_000,
                output: 70_000_000,
                reasoning: 15_000_000,
                total: 720_000_000,
                turns: 40,
                weeklyTotalPct: 358,
                weeklyLocalPct: 316,
                weeklyRemotePct: 42,
                fiveHourTotalPct: 0,
                fiveHourLocalPct: 0,
                fiveHourRemotePct: 0,
                endWeeklyUsedPct: 99,
                endFiveHourUsedPct: null,
                matchedWeeklyPct: 316,
                matchedFiveHourPct: 0,
                pureSwarmWeeklyPct: 316,
                pureSwarmFiveHourPct: 0,
                pureInput: 650_000_000,
                pureCachedInput: 500_000_000,
                pureOutput: 70_000_000,
                pureReasoning: 15_000_000,
                pureTotal: 720_000_000,
                localActiveMinutes: 60,
              },
              gemini: {},
            },
          },
          weeklyCycles: {
            'codex:r1798322400': {
              cycleKey: 'codex:r1798322400',
              runtime: 'codex',
              startedAtMs: t0 - 3 * DAY_MS,
              resetsAtMs: t0 + 4 * DAY_MS,
              baselineUsedPct: 38,
              globalUsedPct: 99,
              localUsedPct: 316,
              remoteUsedPct: 42,
              localActiveMinutes: 120,
              tokens: { input: 650_000_000, cachedInput: 500_000_000, output: 70_000_000, reasoning: 15_000_000, total: 720_000_000, turns: 40 },
              hourlyPoints: {
                [String(t0)]: {
                  atMs: t0,
                  globalUsedPct: 99,
                  localCumPct: 316,
                  remoteCumPct: 42,
                  deltaLocalPct: 316,
                  deltaRemotePct: 42,
                  localActiveMinutes: 60,
                  localTokens: 720_000_000,
                },
              },
            },
          },
          currentCycleKey: { codex: 'codex:r1798322400' },
          codexAccountDaily: {},
          codexAccountSummary: null,
        }),
        'utf8',
      );
      const healed = new UsageAnalyticsStore(dirCorrupt);
      const res = healed.queryAnalytics({
        granularity: 'day',
        limit: 7,
        nowMs: t0 + HOUR_MS,
        quota: new QuotaTracker(dirCorrupt).getSnapshot(t0 + HOUR_MS),
        machineActivity: {
          codex: { active: false, swarmWorkers: 0, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null },
          gemini: { active: false, swarmWorkers: 0, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null },
          checkedAt: new Date(t0 + HOUR_MS).toISOString(),
        },
      });
      const sum = res.selectedWeeklyCycle.codex.summary!;
      assert.equal(sum.baselineUsedPct, 38);
      assert.equal(sum.globalUsedPct, 99);
      assert.equal(Math.round((sum.localUsedPct + sum.remoteUsedPct) * 100) / 100, 61);
      assert.ok(sum.localUsedPct > 50 && sum.localUsedPct < 55, `Expected ~53.84% local, got ${sum.localUsedPct}`);
      assert.ok(sum.remoteUsedPct > 6 && sum.remoteUsedPct < 8, `Expected ~7.16% remote, got ${sum.remoteUsedPct}`);
      const pt = res.selectedWeeklyCycle.codex.points[0];
      assert.ok(pt.localCumPct + pt.remoteCumPct <= 61.01);
      // Hourly buckets & range totals must also self-heal instead of reporting 316% / 358%
      assert.ok(res.totals.codex.quota.weeklyTotalPct <= 61.01, `Expected healed range drain <= 61%, got ${res.totals.codex.quota.weeklyTotalPct}`);
      assert.ok(res.totals.codex.quota.weeklyLocalPct > 50 && res.totals.codex.quota.weeklyLocalPct < 55);
      assert.ok(res.totals.codex.quota.weeklyRemotePct > 6 && res.totals.codex.quota.weeklyRemotePct < 8);
      // Fallback cycle-level efficiency also works when hours map is empty
      assert.ok((res.weekEfficiency?.codex.current.totalPerPct ?? 0) > 10_000_000);
    } finally {
      rmSync(dirCorrupt, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UsageAnalyticsStore validates expired/gapped cycles and isolates mid-hour reset boundary efficiency', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-usage-boundary-'));
  try {
    const store = new UsageAnalyticsStore(dir);
    const dummyMachine = {
      codex: { active: true, swarmWorkers: 1, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null },
      gemini: { active: false, swarmWorkers: 0, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null },
      checkedAt: new Date().toISOString(),
    };

    // 1. Mid-hour reset at 08:30 UTC: 08:15 (10M/1% old week), 08:45 (90M/1% new week), 09:15 (10M/1% new week)
    const resetMidUnix = Math.floor(Date.UTC(2026, 11, 23, 8, 30, 0) / 1000);
    const nextResetUnix = resetMidUnix + 7 * 86400;
    const tBefore = Date.UTC(2026, 11, 23, 8, 15, 0);
    const tAfter = Date.UTC(2026, 11, 23, 8, 45, 0);
    const tLater = Date.UTC(2026, 11, 23, 9, 15, 0);

    // Pre-reset week: baseline 20%, +1% at 08:15 with 10M tokens
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 0,
      currentUsedPct: 20,
      resetsAtUnix: resetMidUnix,
      isLocal: true,
      isSwarmOnly: true,
      atMs: tBefore - HOUR_MS,
    });
    store.recordTokenDelta(
      'codex',
      { input: 9_000_000, cachedInput: 7_000_000, output: 1_000_000, reasoning: 200_000, total: 10_000_000, turns: 5 },
      { atMs: tBefore, isSwarmOnly: true },
    );
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 1,
      currentUsedPct: 21,
      resetsAtUnix: resetMidUnix,
      isLocal: true,
      isSwarmOnly: true,
      atMs: tBefore,
    });

    // Post-reset week: tokens arrive at 08:45 (even BEFORE quota tick opens new cycle!) + 1% at 08:46 + 10M/1% at 09:15
    store.recordTokenDelta(
      'codex',
      { input: 81_000_000, cachedInput: 60_000_000, output: 9_000_000, reasoning: 2_000_000, total: 90_000_000, turns: 25 },
      { atMs: tAfter, isSwarmOnly: true },
    );
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 1,
      currentUsedPct: 1,
      resetsAtUnix: nextResetUnix,
      isLocal: true,
      isSwarmOnly: true,
      atMs: tAfter + 60_000,
    });
    store.recordTokenDelta(
      'codex',
      { input: 9_000_000, cachedInput: 7_000_000, output: 1_000_000, reasoning: 200_000, total: 10_000_000, turns: 5 },
      { atMs: tLater, isSwarmOnly: true },
    );
    store.recordQuotaDelta({
      runtime: 'codex',
      window: '7d',
      deltaPct: 1,
      currentUsedPct: 2,
      resetsAtUnix: nextResetUnix,
      isLocal: true,
      isSwarmOnly: true,
      atMs: tLater,
    });

    const resBoundary = store.queryAnalytics({
      granularity: 'day',
      limit: 7,
      nowMs: tLater + HOUR_MS,
      quota: new QuotaTracker(dir).getSnapshot(tLater + HOUR_MS),
      machineActivity: dummyMachine,
    });
    assert.equal(resBoundary.weekEfficiency?.codex.previous.totalPerPct, 10_000_000);
    assert.equal(resBoundary.weekEfficiency?.codex.current.totalPerPct, 50_000_000);

    // 2. Gap validation: Dec 9–16 must NOT be marked current on Dec 25, nor "last week" next to Dec 23–30
    const dirGap = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-usage-gap-'));
    try {
      const gapStore = new UsageAnalyticsStore(dirGap);
      const dec16Reset = Math.floor(Date.UTC(2026, 11, 16, 0, 0, 0) / 1000);
      const dec30Reset = Math.floor(Date.UTC(2026, 11, 30, 0, 0, 0) / 1000);
      const dec12 = Date.UTC(2026, 11, 12, 12, 0, 0);
      const dec25 = Date.UTC(2026, 11, 25, 12, 0, 0);

      gapStore.recordQuotaDelta({
        runtime: 'codex',
        window: '7d',
        deltaPct: 10,
        currentUsedPct: 10,
        resetsAtUnix: dec16Reset,
        isLocal: true,
        isSwarmOnly: true,
        atMs: dec12,
      });

      // Only Dec 9-16 exists, queried on Dec 25 -> must NOT be marked current or last week!
      const resExpired = gapStore.queryAnalytics({
        granularity: 'day',
        limit: 7,
        nowMs: dec25,
        quota: new QuotaTracker(dirGap).getSnapshot(dec25),
        machineActivity: dummyMachine,
      });
      assert.equal(resExpired.weeklyCycles.codex[0].isCurrent, false);
      assert.equal(resExpired.selectedWeeklyCycle.codex.summary, null);
      assert.equal(resExpired.previousWeeklyCycle?.codex.summary, null);

      // Now add Dec 23-30 current cycle -> Dec 9-16 has a 7-day gap so previousWeeklyCycle MUST remain null
      gapStore.recordQuotaDelta({
        runtime: 'codex',
        window: '7d',
        deltaPct: 5,
        currentUsedPct: 5,
        resetsAtUnix: dec30Reset,
        isLocal: true,
        isSwarmOnly: true,
        atMs: dec25,
      });
      const resGapped = gapStore.queryAnalytics({
        granularity: 'day',
        limit: 7,
        nowMs: dec25,
        quota: new QuotaTracker(dirGap).getSnapshot(dec25),
        machineActivity: dummyMachine,
      });
      assert.equal(resGapped.selectedWeeklyCycle.codex.summary?.isCurrent, true);
      assert.equal(resGapped.previousWeeklyCycle?.codex.summary, null);
      assert.equal(resGapped.weekEfficiency?.codex.previous.totalPerPct, null);
    } finally {
      rmSync(dirGap, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP ui_usage_analytics & Control Center neural graph builders work within MCP frame limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-mcp-analytics-'));
  const workDir = join(dir, 'repo');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, 'readme.md'), '# test\n', 'utf8');

  const orch = new SwarmOrchestrator({ dataDir: dir, defaultWorkspaceDir: workDir });
  orch.ensureCodexReady = async () => {};
  orch.refreshQuota = async () => orch.quota.getSnapshot();
  const swarm = orch.initSwarm({ title: 'Analytics Fleet', workspaceDir: workDir });
  orch.store.upsertGroup(swarm.id, { id: 'core', label: 'Core Team', description: 'Main engineering' });

  const now = new Date().toISOString();
  const baseMember = {
    role: 'worker',
    focus: 'Build charts',
    tier: 'worker' as const,
    parent: 'coordinator',
    effort: 'xhigh',
    threadId: 'thr-1',
    activeTurnId: null,
    status: 'waiting' as const,
    wakeMode: 'mentions' as const,
    sandbox: 'workspace-write' as const,
    approvalMode: 'auto_review' as const,
    workspaceMode: 'inherit' as const,
    cwd: workDir,
    worktreePath: null,
    branchName: null,
    lastReadSeq: 0,
    steps: 12,
    posts: 3,
    lastPostSeq: 0,
    lastPostTime: null,
    activity: null,
    activityKind: null,
    lastAssistantMessage: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    killed: false,
    queuedMessages: [],
  };
  orch.store.upsertMember(swarm.id, {
    ...baseMember,
    name: 'astra-1',
    group: 'core',
    runtime: 'codex',
    model: 'gpt-6.3-astra',
    tokenUsage: { input: 500_000, cachedInput: 300_000, output: 50_000, reasoning: 10_000, total: 550_000, contextUsed: 80_000, contextMax: 272_000 },
  });
  orch.store.upsertMember(swarm.id, {
    ...baseMember,
    name: 'neon-lead',
    group: 'core',
    tier: 'sub_orchestrator',
    runtime: 'gemini',
    model: 'gemini-4-neon',
    threadId: 'agy-1',
    tokenUsage: { input: 400_000, cachedInput: 200_000, output: 40_000, reasoning: 8_000, total: 440_000, contextUsed: 90_000, contextMax: 1_048_576 },
  });

  const server = createAgyCodexSwarmsMcpServer({ orchestrator: orch });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const res = await client.callTool({ name: 'ui_usage_analytics', arguments: { granularity: 'day', limit: 30 } });
    const bytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
    assert.ok(bytes <= MAX_MCP_UI_RESPONSE_BYTES, `ui_usage_analytics response ${bytes} exceeded MCP UI cap`);
    const sc = (res as { structuredContent?: UsageAnalyticsResponse }).structuredContent!;
    assert.equal(sc.granularity, 'day');
    assert.equal(sc.buckets.length, 30);

    // Verify neural graph builders for Global Fleet Map, Grid, and Drawer
    const snap = orch.getSnapshot({ swarmId: swarm.id, includeOtherSwarms: true, includeSwarmDetail: true });
    assert.equal(snap.swarms[0].tokenTotals?.total, 990_000);

    const fleetBuilt = buildFleetMapNeuralInput({
      swarms: snap.swarms,
      showKilled: false,
      expandAll: false,
      showTasks: true,
      searchQuery: '',
      collapsedSwarms: new Set(),
      collapsedTasks: new Set(),
      selectedNodeId: null,
      selectedEdgeKey: null,
      selectedTaskId: null,
    });
    assert.equal(fleetBuilt.input.teams.length, 1);
    assert.equal(fleetBuilt.input.teams[0].runtimeMix, 'codex+gemini');
    assert.equal(fleetBuilt.input.tasks.length, 1);

    const gridBuilt = buildSummarySwarmNeuralInput({
      swarm: snap.swarms[0],
      showKilled: false,
      expandAll: false,
      showTasks: true,
      collapsedTeams: new Set(),
      collapsedTasks: new Set(),
    });
    assert.equal(gridBuilt.teams[0].runtimeMix, 'codex+gemini');

    const drawerBuilt = buildDrawerSwarmNeuralInput({
      swarm: snap.swarm!,
      replayLive: true,
      replayIdx: 0,
      replayStatesBySeq: new Map(),
      showKilled: false,
      hideInactive: false,
      expandAll: false,
      showTasks: true,
      searchQuery: '',
      collapsedTeams: new Set(),
      collapsedTasks: new Set(),
      selectedNodeId: null,
      selectedEdgeKey: null,
      selectedTaskId: null,
    });
    assert.equal(drawerBuilt.input.mixedRuntime, true);
    assert.equal(drawerBuilt.input.teams[0].runtimeMix, 'codex+gemini');
    assert.ok(drawerBuilt.input.nodes.some((n) => n.id === 'neon-lead' && n.tier === 'sub_orchestrator'));
  } finally {
    await client.close();
    await server.close();
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
