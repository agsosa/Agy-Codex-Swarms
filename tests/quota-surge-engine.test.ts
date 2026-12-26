import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_QUOTA_POLICY,
  effectiveSurgeWindowMins,
  evaluateQuotaPosture,
  forecastFleetHeadroom,
  forecastRuntimeHeadroom,
  isLongQuotaWindow,
  normalizeQuotaPolicy,
  resolveAutoRoutingAndBudget,
  type ForecastQuotaBucket,
  type ForecastQuotaWindow,
} from '../src/server/quota-policy.js';
import { QuotaTracker } from '../src/server/quota-tracker.js';
import type { QuotaBucketTelemetry, QuotaSnapshot, WorkerRuntime } from '../src/server/types.js';

function makeWindow(
  overrides: Partial<ForecastQuotaWindow> & { label: string; remainingPercent: number },
): ForecastQuotaWindow {
  const { label, remainingPercent, ...rest } = overrides;
  const windowDurationMins =
    rest.windowDurationMins ??
    (label.toLowerCase().includes('7d') || label.toLowerCase().includes('week') ? 10080 : 300);
  const usedPercent = rest.usedPercent ?? Math.round((100 - remainingPercent) * 100) / 100;
  return {
    id: rest.id ?? label,
    label,
    windowDurationMins,
    usedPercent,
    remainingPercent,
    resetsAt: rest.resetsAt ?? null,
    resetsAtUnix: rest.resetsAtUnix ?? null,
    secondsUntilReset: rest.secondsUntilReset !== undefined ? rest.secondsUntilReset : 3600,
    drainRatePerHour: rest.drainRatePerHour !== undefined ? rest.drainRatePerHour : null,
    recentRatePerHour: rest.recentRatePerHour !== undefined ? rest.recentRatePerHour : null,
    windowAvgRatePerHour: rest.windowAvgRatePerHour !== undefined ? rest.windowAvgRatePerHour : null,
    rateSource: rest.rateSource ?? 'idle',
    hoursToLimit: rest.hoursToLimit !== undefined ? rest.hoursToLimit : null,
    willExceedBeforeReset: rest.willExceedBeforeReset ?? false,
    sampleCount: rest.sampleCount ?? 0,
    ...(rest.runtime ? { runtime: rest.runtime } : {}),
    ...(rest.hourlyBurnRate !== undefined ? { hourlyBurnRate: rest.hourlyBurnRate } : {}),
    ...(rest.windowMinutes !== undefined ? { windowMinutes: rest.windowMinutes } : {}),
  };
}

function makeBucket(runtime: WorkerRuntime, windows: ForecastQuotaWindow[]): ForecastQuotaBucket {
  return {
    limitId: runtime,
    limitName: runtime,
    planType: 'pro',
    runtime,
    windows,
    credits: null,
    rateLimitReachedType: null,
    spendControlReached: null,
  };
}

function makeSnapshot(buckets: Partial<Record<WorkerRuntime, QuotaBucketTelemetry | null>>): QuotaSnapshot {
  const primary = buckets.codex ?? null;
  const gemini = buckets.gemini ?? null;
  const claude = buckets.claude ?? null;
  return {
    available: Boolean(primary),
    planType: 'pro',
    ordinaryUsageAllowed: true,
    resetCreditsAvailable: null,
    primary,
    buckets: [primary, gemini, claude].filter((b): b is QuotaBucketTelemetry => Boolean(b)),
    gemini,
    geminiAvailable: Boolean(gemini),
    claude,
    claudeAvailable: Boolean(claude),
    updatedAt: new Date(Date.UTC(2026, 11, 26, 20, 0, 0)).toISOString(),
  };
}

test('live Gemini regression: 5h 63% (64m) + 7d 12% (71m) classifies as PRE_RESET_SURGE, not CRITICAL_SURVIVAL_MODE', () => {
  const geminiBucket = makeBucket('gemini', [
    makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 63, secondsUntilReset: 64 * 60 }),
    makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 12, secondsUntilReset: 71 * 60 }),
  ]);
  const claudeBucket = makeBucket('claude', [
    makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 72, secondsUntilReset: 4 * 86400 }),
  ]);

  const snap = makeSnapshot({ gemini: geminiBucket, claude: claudeBucket });
  const posture = evaluateQuotaPosture(snap);

  assert.equal(posture.runtimes.gemini.band, 'PRE_RESET_SURGE');
  assert.equal(posture.runtimes.gemini.limitingWindow, '7d');
  assert.equal(posture.runtimes.gemini.minRemainingPct, 12);
  assert.equal(posture.runtimes.gemini.secondsUntilReset, 71 * 60);
  assert.equal(posture.runtimes.gemini.recommendedMaxWorkers, 6);
  assert.ok(posture.runtimes.gemini.guidance.includes('PRE_RESET_SURGE'));
  assert.equal(posture.healthiestRuntime, 'gemini');
  assert.deepEqual(posture.surgeRuntimes, ['gemini']);
  assert.deepEqual(posture.constrainedRuntimes, []);

  // End-to-end check through QuotaTracker.recordGeminiUsageResponse
  const dir = mkdtempSync(join(tmpdir(), 'agy-gemini-surge-reg-'));
  try {
    const tracker = new QuotaTracker(dir);
    const nowMs = Date.UTC(2026, 11, 26, 20, 0, 0);
    const liveSnap = tracker.recordGeminiUsageResponse(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.63, reset_time: new Date(nowMs + 64 * 60_000).toISOString() },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.12, reset_time: new Date(nowMs + 71 * 60_000).toISOString() },
            ],
          },
        ],
      },
      nowMs,
    );
    const livePosture = evaluateQuotaPosture(liveSnap);
    assert.equal(livePosture.runtimes.gemini.band, 'PRE_RESET_SURGE');
    assert.equal(livePosture.runtimes.gemini.limitingWindow, '7d');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('window-aware surge horizons expand long windows to >=120m while keeping exact bands.preResetWindowMins on 5h', () => {
  const defaultBands = DEFAULT_QUOTA_POLICY.bands;
  assert.equal(isLongQuotaWindow({ label: '5h', windowDurationMins: 300 }), false);
  assert.equal(isLongQuotaWindow({ label: '7d', windowDurationMins: 10080 }), true);
  assert.equal(isLongQuotaWindow({ label: 'weekly', windowDurationMins: 0 }), true);
  assert.equal(isLongQuotaWindow({ label: '1d', windowDurationMins: 1440 }), true);
  assert.equal(effectiveSurgeWindowMins({ label: '5h', windowDurationMins: 300 }, defaultBands), 45);
  assert.equal(effectiveSurgeWindowMins({ label: '7d', windowDurationMins: 10080 }, defaultBands), 120);
  assert.equal(effectiveSurgeWindowMins({ label: '1d', windowDurationMins: 1440 }, defaultBands), 120);

  // Custom preResetWindowMins > 120 expands both short & long windows to the custom value
  const widePolicy = normalizeQuotaPolicy({ bands: { preResetWindowMins: 180 } });
  assert.equal(effectiveSurgeWindowMins({ label: '5h', windowDurationMins: 300 }, widePolicy.bands), 180);
  assert.equal(effectiveSurgeWindowMins({ label: '7d', windowDurationMins: 10080 }, widePolicy.bands), 180);

  // 5h window at 60m (> 45m) MUST NOT surge
  const shortOutsideHealthy = evaluateQuotaPosture(
    makeSnapshot({
      gemini: makeBucket('gemini', [
        makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 60, secondsUntilReset: 60 * 60 }),
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 80, secondsUntilReset: 5 * 86400 }),
      ]),
    }),
  );
  assert.equal(shortOutsideHealthy.runtimes.gemini.band, 'NORMAL_OPTIMIZED');

  const shortOutsideConstrained = evaluateQuotaPosture(
    makeSnapshot({
      gemini: makeBucket('gemini', [
        makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 25, secondsUntilReset: 60 * 60 }),
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 80, secondsUntilReset: 5 * 86400 }),
      ]),
    }),
  );
  assert.equal(shortOutsideConstrained.runtimes.gemini.band, 'CONSERVATION_MODE');

  // 5h window at exact 45m boundary DOES surge
  const shortAtBoundary = evaluateQuotaPosture(
    makeSnapshot({
      gemini: makeBucket('gemini', [
        makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 25, secondsUntilReset: 45 * 60 }),
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 80, secondsUntilReset: 5 * 86400 }),
      ]),
    }),
  );
  assert.equal(shortAtBoundary.runtimes.gemini.band, 'PRE_RESET_SURGE');
  assert.equal(shortAtBoundary.runtimes.gemini.limitingWindow, '5h');

  // 7d window at exact 120m boundary surges; at 121m enters CRITICAL_SURVIVAL_MODE (for 12% left)
  const longAtBoundary = evaluateQuotaPosture(
    makeSnapshot({
      gemini: makeBucket('gemini', [
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 12, secondsUntilReset: 120 * 60 }),
      ]),
    }),
  );
  assert.equal(longAtBoundary.runtimes.gemini.band, 'PRE_RESET_SURGE');

  const longOutsideBoundary = evaluateQuotaPosture(
    makeSnapshot({
      gemini: makeBucket('gemini', [
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 12, secondsUntilReset: 121 * 60 }),
      ]),
    }),
  );
  assert.equal(longOutsideBoundary.runtimes.gemini.band, 'CRITICAL_SURVIVAL_MODE');

  // Short 5h surge window must NOT override a starved non-imminent 7d window
  const starvedWeeklyProtected = evaluateQuotaPosture(
    makeSnapshot({
      codex: makeBucket('codex', [
        makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 60, secondsUntilReset: 20 * 60 }),
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 15, secondsUntilReset: 4 * 86400 }),
      ]),
    }),
  );
  assert.equal(starvedWeeklyProtected.runtimes.codex.band, 'CRITICAL_SURVIVAL_MODE');
  assert.equal(starvedWeeklyProtected.runtimes.codex.limitingWindow, '7d');
});

test('anti-false-freeze: imminent reset with low usable quota (< preResetMinRemainingPct) never triggers CRITICAL_SURVIVAL_MODE', () => {
  // 7d at 6% left (< 12%) resetting in 55m (inside 120m long horizon) -> NORMAL_OPTIMIZED, not CRITICAL!
  const longImminentLow = evaluateQuotaPosture(
    makeSnapshot({
      gemini: makeBucket('gemini', [
        makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 75, secondsUntilReset: 3 * 3600 }),
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 6, secondsUntilReset: 55 * 60 }),
      ]),
    }),
  );
  assert.equal(longImminentLow.runtimes.gemini.band, 'NORMAL_OPTIMIZED');
  assert.ok(longImminentLow.runtimes.gemini.guidance.toLowerCase().includes('imminent'));
  assert.deepEqual(longImminentLow.constrainedRuntimes, []);

  // 5h at 5% left resetting in 20m (inside 45m short horizon), 7d healthy -> NORMAL_OPTIMIZED
  const shortImminentLow = evaluateQuotaPosture(
    makeSnapshot({
      claude: makeBucket('claude', [
        makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 5, secondsUntilReset: 20 * 60 }),
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 65, secondsUntilReset: 4 * 86400 }),
      ]),
    }),
  );
  assert.equal(shortImminentLow.runtimes.claude.band, 'NORMAL_OPTIMIZED');

  // Exhausted (0% left) still triggers CRITICAL_SURVIVAL_MODE even when resetting soon (no usable quota left)
  const exhausted = evaluateQuotaPosture(
    makeSnapshot({
      gemini: makeBucket('gemini', [
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 0, secondsUntilReset: 15 * 60 }),
      ]),
    }),
  );
  assert.equal(exhausted.runtimes.gemini.band, 'CRITICAL_SURVIVAL_MODE');

  // Imminent 5h low % must NOT mask a non-imminent starved 7d window
  const imminentShortWithStarvedLong = evaluateQuotaPosture(
    makeSnapshot({
      codex: makeBucket('codex', [
        makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 5, secondsUntilReset: 10 * 60 }),
        makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 15, secondsUntilReset: 4 * 86400 }),
      ]),
    }),
  );
  assert.equal(imminentShortWithStarvedLong.runtimes.codex.band, 'CRITICAL_SURVIVAL_MODE');
  assert.equal(imminentShortWithStarvedLong.runtimes.codex.limitingWindow, '7d');
});

test('resolveAutoRoutingAndBudget upgrades Gemini gemini-4-neon effort under PRE_RESET_SURGE, preserves custom higher effort, and notes PRE_RESET_SURGE in reason', () => {
  const surgeQuota = makeSnapshot({
    gemini: makeBucket('gemini', [
      makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 63, secondsUntilReset: 64 * 60 }),
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 12, secondsUntilReset: 71 * 60 }),
    ]),
    claude: makeBucket('claude', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 75, secondsUntilReset: 4 * 86400 }),
    ]),
    codex: makeBucket('codex', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 10, secondsUntilReset: 4 * 86400 }),
    ]),
  });

  // 1) runtime="auto" + modelTier="top" picks surging Gemini and upgrades gemini-4-neon high -> xhigh
  const topAuto = resolveAutoRoutingAndBudget({
    quota: surgeQuota,
    availableRuntimes: ['codex', 'claude', 'gemini'],
    requestedRuntime: 'auto',
    modelTier: 'top',
  });
  assert.equal(topAuto.runtime, 'gemini');
  assert.equal(topAuto.model, 'gemini-4-neon');
  assert.equal(topAuto.effort, 'xhigh');
  assert.ok(topAuto.reason?.includes('PRE_RESET_SURGE'));
  assert.ok(topAuto.reason?.includes('xhigh'));

  // 2) Custom policy with higher effort ("ultra") is preserved (never downgraded to xhigh)
  const customUltraPolicy = normalizeQuotaPolicy({
    normalModels: {
      gemini: { top: { model: 'gemini-4-neon', effort: 'ultra' } },
    },
  });
  const topUltra = resolveAutoRoutingAndBudget({
    quota: surgeQuota,
    availableRuntimes: ['gemini'],
    requestedRuntime: 'gemini',
    modelTier: 'top',
    policy: customUltraPolicy,
  });
  assert.equal(topUltra.effort, 'ultra');
  assert.ok(topUltra.reason?.includes('PRE_RESET_SURGE'));

  // 3) builder tier without surgeBonus stays at policy default ("medium"), still cites PRE_RESET_SURGE
  const builderDefault = resolveAutoRoutingAndBudget({
    quota: surgeQuota,
    availableRuntimes: ['gemini'],
    requestedRuntime: 'gemini',
    modelTier: 'builder',
  });
  assert.equal(builderDefault.model, 'gemini-4-neon');
  assert.equal(builderDefault.effort, 'medium');
  assert.ok(builderDefault.reason?.includes('PRE_RESET_SURGE'));

  // 4) builder tier WITH explicit surgeBonus upgrades gemini-4-neon to xhigh
  const builderSurge = resolveAutoRoutingAndBudget({
    quota: surgeQuota,
    availableRuntimes: ['gemini'],
    requestedRuntime: 'gemini',
    modelTier: 'builder',
    surgeBonus: true,
  });
  assert.equal(builderSurge.model, 'gemini-4-neon');
  assert.equal(builderSurge.effort, 'xhigh');
  assert.ok(builderSurge.reason?.includes('PRE_RESET_SURGE'));

  // 5) Rerouting from CRITICAL_SURVIVAL Codex under budget_guard=enforce into surging Gemini applies xhigh consistently
  const rerouted = resolveAutoRoutingAndBudget({
    quota: surgeQuota,
    availableRuntimes: ['codex', 'claude', 'gemini'],
    requestedRuntime: 'codex',
    modelTier: 'top',
    budgetGuard: 'enforce',
  });
  assert.equal(rerouted.runtime, 'gemini');
  assert.equal(rerouted.reroutedFrom, 'codex');
  assert.equal(rerouted.model, 'gemini-4-neon');
  assert.equal(rerouted.effort, 'xhigh');
  assert.ok(rerouted.reason?.includes('PRE_RESET_SURGE'));
  assert.ok(rerouted.warnings.some((w) => w.includes('gemini-4-neon, xhigh')));
});

test('forecastRuntimeHeadroom covers high burn hitting cap, low burn wasting >30%, active surge, missing burn fallback, and nowMs', () => {
  // 1) Live Gemini PRE_RESET_SURGE (12% left, 71m reset, 1%/h burn) -> SURGE_NOW with high score
  const surgeForecast = forecastRuntimeHeadroom(
    makeBucket('gemini', [
      makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 63, secondsUntilReset: 64 * 60, drainRatePerHour: 4 }),
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 12, secondsUntilReset: 71 * 60, drainRatePerHour: 1 }),
    ]),
  );
  assert.equal(surgeForecast.runtime, 'gemini');
  assert.equal(surgeForecast.band, 'PRE_RESET_SURGE');
  assert.equal(surgeForecast.windowLabel, '7d');
  assert.equal(surgeForecast.hoursToExhaustion, 12);
  assert.ok(surgeForecast.willExpireUnusedPct !== null && surgeForecast.willExpireUnusedPct > 10 && surgeForecast.willExpireUnusedPct < 11);
  assert.equal(surgeForecast.recommendedAction, 'SURGE_NOW');
  assert.ok(surgeForecast.surgeReadinessScore >= 85 && surgeForecast.surgeReadinessScore <= 100);
  assert.ok(surgeForecast.summary.includes('SURGE_NOW'));

  // 2) Active surge burning fast (20%/h -> exhausts in 0.6h) MUST remain SURGE_NOW (not SWITCH_RUNTIME!)
  const fastSurge = forecastRuntimeHeadroom(
    makeBucket('gemini', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 12, secondsUntilReset: 71 * 60, drainRatePerHour: 20 }),
    ]),
  );
  assert.equal(fastSurge.recommendedAction, 'SURGE_NOW');
  assert.equal(fastSurge.willExpireUnusedPct, 0);
  assert.equal(fastSurge.hoursToExhaustion, 0.6);

  // 3) High burn rate hitting cap before reset: moderate overshoot -> CONSERVE, extreme overshoot -> SWITCH_RUNTIME
  const moderateOvershoot = forecastRuntimeHeadroom(
    makeBucket('claude', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 60, secondsUntilReset: 48 * 3600, drainRatePerHour: 2 }),
    ]),
  );
  assert.equal(moderateOvershoot.band, 'NORMAL_OPTIMIZED');
  assert.equal(moderateOvershoot.hoursToExhaustion, 30);
  assert.equal(moderateOvershoot.willExpireUnusedPct, 0);
  assert.equal(moderateOvershoot.recommendedAction, 'CONSERVE');
  assert.ok(moderateOvershoot.surgeReadinessScore >= 18 && moderateOvershoot.surgeReadinessScore <= 39);

  const extremeOvershoot = forecastRuntimeHeadroom(
    makeBucket('codex', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 50, secondsUntilReset: 100 * 3600, drainRatePerHour: 2.5 }),
    ]),
  );
  assert.equal(extremeOvershoot.hoursToExhaustion, 20);
  assert.equal(extremeOvershoot.willExpireUnusedPct, 0);
  assert.equal(extremeOvershoot.recommendedAction, 'SWITCH_RUNTIME');
  assert.ok(extremeOvershoot.surgeReadinessScore >= 1 && extremeOvershoot.surgeReadinessScore <= 17);

  // Multi-window burn trap: 7d healthy (45%, 5d, 0.2%/h), 5h burning 20%/h (50%, 4h -> exhausts in 2.5h) -> CONSERVE on 5h
  const multiWinTrap = forecastRuntimeHeadroom(
    makeBucket('codex', [
      makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 50, secondsUntilReset: 4 * 3600, drainRatePerHour: 20 }),
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 45, secondsUntilReset: 5 * 86400, drainRatePerHour: 0.2 }),
    ]),
  );
  assert.equal(multiWinTrap.windowLabel, '5h');
  assert.equal(multiWinTrap.hoursToExhaustion, 2.5);
  assert.equal(multiWinTrap.recommendedAction, 'CONSERVE');

  // 4) Low burn rate wasting >30% at reset (accepts hourlyBurnRate alias too) -> SURGE_NOW
  const wastefulLowBurn = forecastRuntimeHeadroom(
    makeBucket('claude', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 75, secondsUntilReset: 36 * 3600, hourlyBurnRate: 0.5 }),
    ]),
  );
  assert.equal(wastefulLowBurn.hourlyBurnRate, 0.5);
  assert.equal(wastefulLowBurn.hoursToExhaustion, 150);
  assert.equal(wastefulLowBurn.willExpireUnusedPct, 57);
  assert.equal(wastefulLowBurn.recommendedAction, 'SURGE_NOW');
  assert.ok(wastefulLowBurn.surgeReadinessScore >= 70 && wastefulLowBurn.surgeReadinessScore <= 84);

  // Exact 30% unused boundary stays PACE_NORMAL (only >30% escalates to SURGE_NOW)
  const boundary30 = forecastRuntimeHeadroom(
    makeBucket('claude', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 50, secondsUntilReset: 10 * 3600, drainRatePerHour: 2 }),
    ]),
  );
  assert.equal(boundary30.willExpireUnusedPct, 30);
  assert.equal(boundary30.recommendedAction, 'PACE_NORMAL');

  // 5) Missing burn rate fallback (null and uninitialized QuotaTracker zero-rate)
  const missingBurn = forecastRuntimeHeadroom(
    makeBucket('claude', [
      makeWindow({
        label: '7d',
        windowDurationMins: 10080,
        remainingPercent: 70,
        secondsUntilReset: 48 * 3600,
        drainRatePerHour: null,
        recentRatePerHour: null,
        windowAvgRatePerHour: null,
      }),
    ]),
  );
  assert.equal(missingBurn.hourlyBurnRate, null);
  assert.equal(missingBurn.willExpireUnusedPct, null);
  assert.equal(missingBurn.hoursToExhaustion, null);
  assert.equal(missingBurn.recommendedAction, 'PACE_NORMAL');
  assert.ok(missingBurn.surgeReadinessScore >= 45 && missingBurn.surgeReadinessScore <= 69);

  const initialZeroUnobserved = forecastRuntimeHeadroom(
    makeBucket('gemini', [
      makeWindow({
        label: '7d',
        windowDurationMins: 10080,
        remainingPercent: 80,
        secondsUntilReset: 5 * 86400,
        drainRatePerHour: 0,
        recentRatePerHour: null,
        windowAvgRatePerHour: null,
        sampleCount: 1,
      }),
    ]),
  );
  assert.equal(initialZeroUnobserved.hourlyBurnRate, null);
  assert.equal(initialZeroUnobserved.willExpireUnusedPct, null);
  assert.equal(initialZeroUnobserved.recommendedAction, 'PACE_NORMAL');

  // Null bucket -> UNKNOWN
  const unknownForecast = forecastRuntimeHeadroom(null, DEFAULT_QUOTA_POLICY, undefined, 'codex');
  assert.equal(unknownForecast.runtime, 'codex');
  assert.equal(unknownForecast.band, 'UNKNOWN');
  assert.equal(unknownForecast.recommendedAction, 'UNKNOWN');
  assert.equal(unknownForecast.willExpireUnusedPct, null);
  assert.equal(unknownForecast.hoursToExhaustion, null);
  assert.equal(unknownForecast.surgeReadinessScore, 40);

  // 6) nowMs recomputes secondsUntilReset from resetsAtUnix so time progression flips band & forecast cleanly
  const resetUnix = Math.floor(Date.UTC(2026, 11, 27, 12, 0, 0) / 1000);
  const dynamicBucket = makeBucket('gemini', [
    makeWindow({
      label: '7d',
      windowDurationMins: 10080,
      remainingPercent: 18,
      resetsAtUnix: resetUnix,
      secondsUntilReset: 6 * 3600,
      drainRatePerHour: 1,
    }),
  ]);
  const farBefore = forecastRuntimeHeadroom(dynamicBucket, DEFAULT_QUOTA_POLICY, (resetUnix - 6 * 3600) * 1000);
  assert.equal(farBefore.band, 'CRITICAL_SURVIVAL_MODE');
  assert.equal(farBefore.recommendedAction, 'SWITCH_RUNTIME');

  const nearReset = forecastRuntimeHeadroom(dynamicBucket, DEFAULT_QUOTA_POLICY, (resetUnix - 90 * 60) * 1000);
  assert.equal(nearReset.band, 'PRE_RESET_SURGE');
  assert.equal(nearReset.secondsUntilReset, 90 * 60);
  assert.equal(nearReset.recommendedAction, 'SURGE_NOW');
  assert.equal(nearReset.willExpireUnusedPct, 16.5);
});

test('forecastFleetHeadroom ranks runtimes accurately across PRE_RESET_SURGE, low-burn SURGE_NOW, PACE_NORMAL, CONSERVE, and SWITCH_RUNTIME', () => {
  // Scenario A: Gemini in PRE_RESET_SURGE > Claude with >30% unused waste > Codex in CRITICAL_SURVIVAL
  const snapA = makeSnapshot({
    gemini: makeBucket('gemini', [
      makeWindow({ label: '5h', windowDurationMins: 300, remainingPercent: 63, secondsUntilReset: 64 * 60, drainRatePerHour: 3 }),
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 12, secondsUntilReset: 71 * 60, drainRatePerHour: 1 }),
    ]),
    claude: makeBucket('claude', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 80, secondsUntilReset: 30 * 3600, drainRatePerHour: 0.5 }),
    ]),
    codex: makeBucket('codex', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 15, secondsUntilReset: 4 * 86400, drainRatePerHour: 1.5 }),
    ]),
  });

  const fleetA = forecastFleetHeadroom(snapA);
  assert.deepEqual(fleetA.rankedRuntimes, ['gemini', 'claude', 'codex']);
  assert.equal(fleetA.recommendedRuntime, 'gemini');
  assert.deepEqual(fleetA.surgeCandidates, ['gemini', 'claude']);
  assert.deepEqual(fleetA.avoidRuntimes, ['codex']);
  assert.ok(fleetA.runtimes.gemini.surgeReadinessScore > fleetA.runtimes.claude.surgeReadinessScore);
  assert.ok(fleetA.runtimes.claude.surgeReadinessScore > fleetA.runtimes.codex.surgeReadinessScore);
  assert.ok(fleetA.summary.includes('Best runtime: gemini'));

  // Scenario B: Claude normal healthy > Gemini UNKNOWN > Codex CONSERVE
  const snapB = makeSnapshot({
    claude: makeBucket('claude', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 65, secondsUntilReset: 48 * 3600, drainRatePerHour: 1.1 }),
    ]),
    gemini: null,
    codex: makeBucket('codex', [
      makeWindow({ label: '7d', windowDurationMins: 10080, remainingPercent: 32, secondsUntilReset: 72 * 3600, drainRatePerHour: 0.4 }),
    ]),
  });
  const fleetB = forecastFleetHeadroom(snapB);
  assert.deepEqual(fleetB.rankedRuntimes, ['claude', 'gemini', 'codex']);
  assert.equal(fleetB.recommendedRuntime, 'claude');
  assert.equal(fleetB.runtimes.claude.recommendedAction, 'PACE_NORMAL');
  assert.equal(fleetB.runtimes.gemini.recommendedAction, 'UNKNOWN');
  assert.equal(fleetB.runtimes.codex.recommendedAction, 'CONSERVE');

  // Scenario C: Empty/null quota snapshot returns recommendedRuntime = null
  const fleetEmpty = forecastFleetHeadroom(null);
  assert.equal(fleetEmpty.recommendedRuntime, null);
  assert.deepEqual(fleetEmpty.surgeCandidates, []);
  assert.deepEqual(fleetEmpty.avoidRuntimes, []);
  assert.ok(fleetEmpty.summary.toLowerCase().includes('unknown'));
});
