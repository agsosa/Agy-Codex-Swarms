import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildComputeDoctorReport,
  computeBurnAnalytics,
  formatBurnSummaryLine,
  formatComputeDoctorReport,
  parseRecentGcpUse,
  type ComputeBurnAnalytics,
  type ComputeDoctorReport,
} from '../src/server/compute-analytics.js';
import {
  ComputeStore,
  DEFAULT_COMPUTE_CONFIG,
  evaluateCloudBudgetGuard,
  type ComputeSnapshot,
  type LiveCloudTelemetry,
} from '../src/server/compute-store.js';

function makeHealthySnapshot(overrides?: {
  cloud?: Partial<LiveCloudTelemetry>;
  localPc?: Partial<ComputeSnapshot['localPc']>;
  budgetGuard?: Partial<ComputeSnapshot['budgetGuard']>;
  analytics?: Partial<ComputeBurnAnalytics>;
  leases?: ComputeSnapshot['leases'];
  waiters?: ComputeSnapshot['waiters'];
  poolStatus?: Partial<ComputeSnapshot['poolStatus']>;
  gcpCpuPins?: Partial<ComputeSnapshot['gcpCpuPins']>;
  diskGoalFreeGb?: number;
}): ComputeSnapshot {
  const config = structuredClone(DEFAULT_COMPUTE_CONFIG);
  if (overrides?.diskGoalFreeGb !== undefined) {
    config.localPc.diskGoalFreeGb = overrides.diskGoalFreeGb;
  }
  const cloud: LiveCloudTelemetry = {
    gcpCpu: {
      name: 'kernel-tests-1',
      kind: 'cpu',
      status: 'up',
      rawState: '26/12 19:00 up, used by brielu, USD 30.00 this month',
      vcpu: 16,
      zone: 'us-central1-a',
      rateUsdPerHour: 0.35,
      activeRequesters: ['brielu'],
      stateAgeSec: 12,
    },
    gcpGpu: {
      name: 'kernel-placa-1',
      kind: 'gpu',
      status: 'none',
      rawState: '26/12 19:00 none: nobody asks, USD 30.00 this month',
      vcpu: 8,
      zone: 'us-central1-a',
      rateUsdPerHour: 0.56,
      activeRequesters: [],
      stateAgeSec: 15,
    },
    vps: {
      name: 'carbon-vps',
      paused: false,
      pauseReason: null,
      vcpu: 3,
      ramGb: 3.5,
    },
    monthlySpendUsd: 30,
    cumulativeSpendUsd: 30,
    monthlyMonthKey: '2026-12',
    spendByRequester: { brielu: 30 },
    externalQueues: {
      brieluCloudClosed: false,
      brieluQueueCount: 0,
      a3dQueueCount: 0,
    },
    ...overrides?.cloud,
  };

  const budgetGuard: ComputeSnapshot['budgetGuard'] = {
    monthlySpendUsd: cloud.monthlySpendUsd,
    monthlyCapUsd: config.cloudBudget.monthlyCapUsd,
    monthlyHardStopUsd: config.cloudBudget.hardStopUsd,
    cumulativeSpendUsd: cloud.cumulativeSpendUsd,
    promoEnabled: true,
    estimatedCreditsRemainingUsd: 250,
    safeCreditsSpendableNowUsd: 240,
    effectiveMonthlyHardStopUsd: 190,
    expiresAt: '2027-03-11',
    expired: false,
    blocked: false,
    blockReason: null,
    ...overrides?.budgetGuard,
  };

  const analytics: ComputeBurnAnalytics = {
    last24hUsd: 2.5,
    last7dUsd: 14,
    avgDailyUsd7d: 2,
    activeHourlyBurnUsd: 0.35,
    projectedMonthEndUsd: 40,
    daysUntilPromoExpiry: 75,
    safeDailyBudgetUsd: 3.2,
    estimatedRunwayDays: 120,
    ...overrides?.analytics,
  };

  const localPc: ComputeSnapshot['localPc'] = {
    cpuCount: 16,
    load1m: 1.2,
    load5m: 1.1,
    load15m: 1.0,
    memTotalGb: 32,
    memAvailableGb: 20,
    memUsedGb: 12,
    memUsedPct: 37.5,
    swapTotalGb: 8,
    swapUsedGb: 0.8,
    swapUsedPct: 10,
    diskTotalGb: 1000,
    diskFreeGb: 520,
    diskUsedPct: 48,
    gpu: null,
    pressure: 'healthy',
    pressureReasons: [],
    ...overrides?.localPc,
  };

  const poolStatus: ComputeSnapshot['poolStatus'] = {
    'local-build': { used: 0, capacity: 2, queued: 0, holders: [] },
    'local-browser': { used: 0, capacity: 1, queued: 0, holders: [] },
    'local-gpu': { used: 0, capacity: 1, queued: 0, holders: [] },
    'gcp-cpu': { used: 0, capacity: 7, queued: 0, holders: [] },
    'gcp-gpu': { used: 0, capacity: 1, queued: 0, holders: [] },
    vps: { used: 0, capacity: 1, queued: 0, holders: [] },
    ...overrides?.poolStatus,
  };

  const gcpCpuPins: ComputeSnapshot['gcpCpuPins'] = {
    '0-9': { used: 0, capacity: 3, queued: 0, holders: [] },
    '10-15': { used: 0, capacity: 4, queued: 0, holders: [] },
    ...overrides?.gcpCpuPins,
  };

  return {
    config,
    defaults: structuredClone(DEFAULT_COMPUTE_CONFIG),
    filePath: '/tmp/compute.json',
    leasesPath: '/tmp/leases.json',
    capturedAt: '2026-12-26T22:00:00.000Z',
    localPc,
    cloud,
    budgetGuard,
    analytics,
    leases: overrides?.leases ?? [],
    waiters: overrides?.waiters ?? [],
    poolStatus,
    gcpCpuPins,
  };
}

test('parseRecentGcpUse and computeBurnAnalytics handle multi-month YYYY-MM logs, defaults, malformed lines, projected EOM, and promo runway', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compute-analytics-'));
  const gcpDir = join(dir, 'gcp');
  const useDir = join(gcpDir, 'use');
  mkdirSync(useDir, { recursive: true });

  try {
    // Anchor at 2027-01-03 14:00:00 local time so 7d spans 2026-12-27 14:00 .. 2027-01-03 14:00
    const nowLocal = new Date(2027, 0, 3, 14, 0, 0, 0);
    const nowMs = nowLocal.getTime();

    // Older month outside 7d window — should be skipped completely
    writeFileSync(join(useDir, '2026-11'), '600 15T10:00 brielu 1.00\n');

    // Previous month spanning 7d boundary + real-world `base` line + invalid date
    writeFileSync(
      join(useDir, '2026-12'),
      [
        '60 26T10:00 brielu 1.00', // > 7d ago -> excluded
        '1441 base kernel (from the first machine, 22/12 10:30)', // non-timestamp -> safely skipped
        '60 32T10:00 bogus 1.00', // invalid day -> safely skipped
        '120 28T10:00 brielu 1.00', // 6d 4h ago -> $2.00 (7d only)
        '60 31T23:50 assets 0.56', // ~2.6d ago -> $0.56 (7d only)
      ].join('\n') + '\n',
    );

    // Current month spanning exact 24h boundary, missing rate (defaults to $0.61/h), and future entry
    writeFileSync(
      join(useDir, '2027-01'),
      [
        '60 02T13:59 assets 1.00', // 24h 1m ago -> $1.00 (7d only)
        '60 02T14:00 assets 1.00', // exact 24h ago -> $1.00 (24h + 7d)
        '120 03T10:00 brielu', // 4h ago, default rate $0.61/h -> $1.22 (24h + 7d)
        '60 03T16:00 future 5.00', // 2h in the future -> excluded
        'notanumber 03T11:00 broken 1.00', // malformed -> skipped
      ].join('\n') + '\n',
    );

    // Future month + non-YYYY-MM files — must be ignored cleanly
    writeFileSync(join(useDir, '2027-02'), '600 01T10:00 future 1.00\n');
    writeFileSync(join(useDir, '2027-13'), '600 01T10:00 badmonth 1.00\n');
    writeFileSync(join(useDir, 'README.txt'), 'not a usage log\n');

    const recent = parseRecentGcpUse(gcpDir, nowMs);
    assert.equal(recent.last24hUsd, 2.22);
    assert.equal(recent.last7dUsd, 5.78);
    assert.equal(recent.avgDailyUsd7d, 0.83); // round2(5.78 / 7)

    const baseSnap = makeHealthySnapshot({
      cloud: {
        monthlySpendUsd: 10,
        cumulativeSpendUsd: 60,
        gcpCpu: {
          name: 'kernel-tests-1',
          kind: 'cpu',
          status: 'up',
          rawState: 'up',
          vcpu: 16,
          zone: 'us-central1-a',
          rateUsdPerHour: 0.35,
          activeRequesters: ['brielu'],
          stateAgeSec: 5,
        },
        gcpGpu: {
          name: 'kernel-placa-1',
          kind: 'gpu',
          status: 'making',
          rawState: 'making',
          vcpu: 8,
          zone: 'us-central1-a',
          rateUsdPerHour: 0.56,
          activeRequesters: ['assets'],
          stateAgeSec: 5,
        },
      },
    });
    const budgetPolicy = {
      ...DEFAULT_COMPUTE_CONFIG.cloudBudget,
      promoCreditsRemainingUsd: 110,
      promoCreditsBaselineSpendUsd: 60,
      promoCreditsSafetyBufferUsd: 10,
      promoCreditsExpiresAt: '2027-01-23',
      promoCreditsObservedAt: '2027-01-03',
    };
    const budgetGuard = evaluateCloudBudgetGuard(baseSnap.cloud, budgetPolicy, nowMs);
    assert.equal(budgetGuard.safeCreditsSpendableNowUsd, 100);

    const analytics = computeBurnAnalytics({
      gcpDir,
      cloud: baseSnap.cloud,
      budgetGuard,
      budgetPolicy,
      nowMs,
    });

    assert.equal(analytics.last24hUsd, 2.22);
    assert.equal(analytics.last7dUsd, 5.78);
    assert.equal(analytics.avgDailyUsd7d, 0.83);
    assert.equal(analytics.activeHourlyBurnUsd, 0.91); // 0.35 (up) + 0.56 (making)

    // Remaining days in Jan 2027 from Jan 3 14:00 to Feb 1 00:00 = 28 + 10/24 days
    const nextMonthMs = new Date(2027, 1, 1, 0, 0, 0, 0).getTime();
    const expectedRemainingDays = (nextMonthMs - nowMs) / 86_400_000;
    const expectedProj = Math.round((10 + 0.83 * expectedRemainingDays) * 100) / 100;
    assert.equal(analytics.projectedMonthEndUsd, expectedProj);

    const expectedDaysUntilExp =
      Math.round(((Date.parse('2027-01-23T23:59:59Z') - nowMs) / 86_400_000) * 10) / 10;
    assert.equal(analytics.daysUntilPromoExpiry, expectedDaysUntilExp);
    assert.equal(
      analytics.safeDailyBudgetUsd,
      Math.round((100 / Math.max(1, expectedDaysUntilExp)) * 100) / 100,
    );
    assert.equal(analytics.estimatedRunwayDays, Math.round((100 / 0.83) * 10) / 10);

    // Missing gcpDir never fails and produces null runway when avgDailyUsd7d === 0
    const emptyAnalytics = computeBurnAnalytics({
      gcpDir: join(dir, 'non-existent-dir'),
      cloud: {
        ...baseSnap.cloud,
        gcpCpu: { ...baseSnap.cloud.gcpCpu, status: 'none' },
        gcpGpu: { ...baseSnap.cloud.gcpGpu, status: 'none' },
      },
      budgetGuard: {
        ...budgetGuard,
        expiresAt: null,
      },
      nowMs,
    });
    assert.equal(emptyAnalytics.last24hUsd, 0);
    assert.equal(emptyAnalytics.last7dUsd, 0);
    assert.equal(emptyAnalytics.avgDailyUsd7d, 0);
    assert.equal(emptyAnalytics.activeHourlyBurnUsd, 0);
    assert.equal(emptyAnalytics.projectedMonthEndUsd, 10);
    assert.equal(emptyAnalytics.daysUntilPromoExpiry, null);
    assert.equal(emptyAnalytics.safeDailyBudgetUsd, null);
    assert.equal(emptyAnalytics.estimatedRunwayDays, null);

    // Same-day expiry (< 1 day left) clamps denominator to max(1, daysUntilPromoExpiry)
    const expirySameDayMs = Date.parse('2027-01-23T12:00:00Z');
    const sameDayGuard = evaluateCloudBudgetGuard(baseSnap.cloud, budgetPolicy, expirySameDayMs);
    const sameDayAnalytics = computeBurnAnalytics({
      gcpDir,
      cloud: baseSnap.cloud,
      budgetGuard: sameDayGuard,
      budgetPolicy,
      nowMs: expirySameDayMs,
    });
    assert.equal(sameDayAnalytics.daysUntilPromoExpiry, 0.5);
    assert.equal(sameDayAnalytics.safeDailyBudgetUsd, 100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildComputeDoctorReport returns healthy baseline and detects all high-ROI issues accurately', () => {
  // 1. Healthy baseline
  const healthy = buildComputeDoctorReport(makeHealthySnapshot(), {
    nowMs: Date.parse('2026-12-26T22:00:00Z'),
  });
  assert.equal(healthy.health, 'healthy');
  assert.equal(healthy.findings.length, 0);
  assert.equal(healthy.generatedAt, '2026-12-26T22:00:00.000Z');
  assert.ok(formatComputeDoctorReport(healthy).includes('Compute Doctor [HEALTHY]'));

  // 2. IDLE_GPU_VM_BURNING (only when up + 0 activeRequesters + 0 gcp-gpu leases)
  const idleGpuSnap = makeHealthySnapshot({
    cloud: {
      gcpGpu: {
        name: 'kernel-placa-1',
        kind: 'gpu',
        status: 'up',
        rawState: '26/12 19:23 up, used by nobody, USD 53.11 this month',
        vcpu: 8,
        zone: 'us-central1-a',
        rateUsdPerHour: 0.56,
        activeRequesters: [],
        stateAgeSec: 10,
      },
    },
  });
  const idleGpuReport = buildComputeDoctorReport(idleGpuSnap);
  assert.equal(idleGpuReport.health, 'degraded');
  const gpuFinding = idleGpuReport.findings.find((f) => f.code === 'IDLE_GPU_VM_BURNING');
  assert.ok(gpuFinding);
  assert.equal(gpuFinding.severity, 'warn');
  assert.ok(gpuFinding.detail.includes('$0.56/h'));
  assert.ok(gpuFinding.recommendation.includes('$0.56/h'));

  // Active gcp-gpu lease prevents false IDLE_GPU_VM_BURNING even if activeRequesters is empty
  const busyGpuSnap = makeHealthySnapshot({
    cloud: idleGpuSnap.cloud,
    poolStatus: {
      ...idleGpuSnap.poolStatus,
      'gcp-gpu': { used: 1, capacity: 1, queued: 0, holders: ['mmorpg-assets-3d/render-1 (codex)'] },
    },
  });
  assert.equal(
    buildComputeDoctorReport(busyGpuSnap).findings.some((f) => f.code === 'IDLE_GPU_VM_BURNING'),
    false,
  );

  // 3. IDLE_CPU_VM_BURNING
  const idleCpuSnap = makeHealthySnapshot({
    cloud: {
      gcpCpu: {
        name: 'kernel-tests-1',
        kind: 'cpu',
        status: 'up',
        rawState: 'up, used by nobody',
        vcpu: 16,
        zone: 'us-central1-a',
        rateUsdPerHour: 0.35,
        activeRequesters: [],
        stateAgeSec: 30,
      },
    },
  });
  const idleCpuReport = buildComputeDoctorReport(idleCpuSnap);
  assert.equal(idleCpuReport.health, 'degraded');
  assert.ok(idleCpuReport.findings.some((f) => f.code === 'IDLE_CPU_VM_BURNING'));

  // 4. PROMO_RUNWAY_RISK (both runway < expiry AND projectedMonthEndUsd > effectiveMonthlyHardStopUsd)
  const runwayRiskSnap = makeHealthySnapshot({
    analytics: {
      avgDailyUsd7d: 12,
      estimatedRunwayDays: 20,
      daysUntilPromoExpiry: 75,
      safeDailyBudgetUsd: 3.2,
      projectedMonthEndUsd: 96,
    },
  });
  const runwayRiskReport = buildComputeDoctorReport(runwayRiskSnap);
  assert.equal(runwayRiskReport.health, 'degraded');
  const runwayFinding = runwayRiskReport.findings.find((f) => f.code === 'PROMO_RUNWAY_RISK');
  assert.ok(runwayFinding);
  assert.ok(runwayFinding.detail.includes('~20d vs 75d'));

  const projOvershootSnap = makeHealthySnapshot({
    budgetGuard: {
      promoEnabled: false,
      estimatedCreditsRemainingUsd: null,
      safeCreditsSpendableNowUsd: null,
      effectiveMonthlyHardStopUsd: 190,
      expiresAt: null,
    },
    analytics: {
      avgDailyUsd7d: 15,
      projectedMonthEndUsd: 215,
      estimatedRunwayDays: null,
      daysUntilPromoExpiry: null,
      safeDailyBudgetUsd: null,
    },
  });
  const projOvershootReport = buildComputeDoctorReport(projOvershootSnap);
  assert.equal(projOvershootReport.health, 'critical'); // projected > monthlyCapUsd (200)
  assert.ok(projOvershootReport.findings.some((f) => f.code === 'PROMO_RUNWAY_RISK' && f.severity === 'critical'));

  // 5. LOCAL_SWAP_SATURATED (warn at 90-94%, critical at >= 95%)
  const swapWarn = buildComputeDoctorReport(makeHealthySnapshot({ localPc: { swapUsedPct: 91, swapUsedGb: 7.3 } }));
  assert.ok(swapWarn.findings.some((f) => f.code === 'LOCAL_SWAP_SATURATED' && f.severity === 'warn'));
  const swapCrit = buildComputeDoctorReport(makeHealthySnapshot({ localPc: { swapUsedPct: 96, swapUsedGb: 7.7 } }));
  assert.equal(swapCrit.health, 'critical');
  assert.ok(swapCrit.findings.some((f) => f.code === 'LOCAL_SWAP_SATURATED' && f.severity === 'critical'));

  // 6. LOCAL_DISK_LOW (warn < goal, critical < 100 GB)
  const diskWarn = buildComputeDoctorReport(makeHealthySnapshot({ localPc: { diskFreeGb: 250 }, diskGoalFreeGb: 400 }));
  assert.equal(diskWarn.health, 'degraded');
  assert.ok(diskWarn.findings.some((f) => f.code === 'LOCAL_DISK_LOW' && f.severity === 'warn'));

  const diskCrit = buildComputeDoctorReport(makeHealthySnapshot({ localPc: { diskFreeGb: 82 }, diskGoalFreeGb: 400 }));
  assert.equal(diskCrit.health, 'critical');
  assert.ok(diskCrit.findings.some((f) => f.code === 'LOCAL_DISK_LOW' && f.severity === 'critical'));

  // 7. POOL_WAITERS_QUEUED (warns with idle sibling pools when 0-9 queued while 10-15 & VPS idle)
  const waitersSnap = makeHealthySnapshot({
    waiters: [
      {
        id: 'wait-1',
        pool: 'gcp-cpu',
        pinGroup: '0-9',
        project: 'brielu',
        holder: 'remoto-4',
        tool: 'cli',
        pid: process.pid,
        queuedAt: '2026-12-26T21:58:00.000Z',
        expiresAt: '2026-12-26T22:10:00.000Z',
      },
    ],
    gcpCpuPins: {
      '0-9': { used: 3, capacity: 3, queued: 1, holders: ['brielu/r1', 'brielu/r2', 'brielu/r3'] },
      '10-15': { used: 0, capacity: 4, queued: 0, holders: [] },
    },
  });
  const waitersReport = buildComputeDoctorReport(waitersSnap);
  assert.equal(waitersReport.health, 'degraded');
  const waiterFinding = waitersReport.findings.find((f) => f.code === 'POOL_WAITERS_QUEUED');
  assert.ok(waiterFinding);
  assert.equal(waiterFinding.severity, 'warn');
  assert.ok(waiterFinding.detail.includes('gcp-cpu(0-9): 1'));
  assert.ok(waiterFinding.detail.includes('gcp-cpu(10-15) 0/4'));
  assert.ok(waiterFinding.detail.includes('vps 0/1'));

  // Waiter on exclusive gcp-gpu with no sibling pool -> info (health stays healthy)
  const gpuWaiterSnap = makeHealthySnapshot({
    waiters: [
      {
        id: 'wait-gpu',
        pool: 'gcp-gpu',
        project: 'mmorpg-assets-3d',
        holder: 'render-2',
        tool: 'codex',
        pid: process.pid,
        queuedAt: '2026-12-26T21:58:00.000Z',
        expiresAt: '2026-12-26T22:10:00.000Z',
      },
    ],
  });
  const gpuWaiterReport = buildComputeDoctorReport(gpuWaiterSnap);
  assert.equal(gpuWaiterReport.health, 'healthy');
  assert.ok(gpuWaiterReport.findings.some((f) => f.code === 'POOL_WAITERS_QUEUED' && f.severity === 'info'));

  // 8. BUDGET_HARD_STOP_HIT sorted first as critical
  const blockedSnap = makeHealthySnapshot({
    budgetGuard: {
      blocked: true,
      blockReason: 'Tope cloud alcanzado: USD 195.00 >= hard stop efectivo USD 190.00.',
    },
    localPc: { diskFreeGb: 250 },
  });
  const blockedReport = buildComputeDoctorReport(blockedSnap);
  assert.equal(blockedReport.health, 'critical');
  assert.equal(blockedReport.findings[0]?.code, 'BUDGET_HARD_STOP_HIT');
  assert.equal(blockedReport.findings[0]?.severity, 'critical');
  assert.equal(blockedReport.findings[1]?.code, 'LOCAL_DISK_LOW');
});

test('ComputeStore.getSnapshot().analytics integrates burn/runway telemetry and cc-lease doctor CLI works end-to-end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compute-store-analytics-'));
  const gcpDir = join(dir, 'gcp');
  const placaDir = join(gcpDir, 'placa');
  const useDir = join(gcpDir, 'use');
  const wantDir = join(gcpDir, 'want');
  mkdirSync(placaDir, { recursive: true });
  mkdirSync(useDir, { recursive: true });
  mkdirSync(wantDir, { recursive: true });

  try {
    // Fixed timestamp: 2026-12-26 12:00 local -> 5.5 remaining days in Dec 2026
    const nowLocal = new Date(2026, 11, 26, 12, 0, 0, 0);
    const nowMs = nowLocal.getTime();

    writeFileSync(join(gcpDir, 'state'), '26/12 11:59 up, used by brielu, USD 70.00 this month\n');
    writeFileSync(join(gcpDir, 'size'), '16\n');
    writeFileSync(join(gcpDir, 'zone'), 'us-central1-a\n');
    writeFileSync(join(gcpDir, 'rate'), '0.35\n');
    writeFileSync(join(wantDir, 'brielu'), '');
    writeFileSync(join(placaDir, 'state'), '26/12 11:59 up, used by nobody, USD 70.00 this month\n');
    writeFileSync(join(placaDir, 'rate'), '0.56\n');

    // Dec 2026 spend:
    // - 20T10:00 (6d 2h ago): 1200 min * $1.00/h = $20.00 (7d)
    // - 26T10:00 (2h ago): 3000 min * $1.00/h = $50.00 (24h + 7d)
    // Total month = $70.00, last24h = $50.00, last7d = $70.00, avgDaily7d = $10.00/d
    writeFileSync(
      join(useDir, '2026-12'),
      '1200 20T10:00 brielu 1.00\n3000 26T10:00 aethelion 1.00\n',
    );

    const store = new ComputeStore(join(dir, 'data'), {
      gcpDir,
      remoteRunCacheDir: join(dir, 'rr'),
      brieluCacheDir: join(dir, 'brielu'),
      a3dQueueDir: join(dir, 'a3d'),
    });

    store.updateConfig({
      cloudBudget: {
        monthlyCapUsd: 200,
        hardStopUsd: 190,
        creditsOnly: true,
        promoCreditsRemainingUsd: 210,
        promoCreditsBaselineSpendUsd: 70,
        promoCreditsSafetyBufferUsd: 10,
        promoCreditsExpiresAt: '2027-03-11',
        promoCreditsObservedAt: '2026-12-26',
      },
    });

    const snap = store.getSnapshot(nowMs);
    assert.equal(snap.cloud.monthlySpendUsd, 70);
    assert.equal(snap.analytics.last24hUsd, 50);
    assert.equal(snap.analytics.last7dUsd, 70);
    assert.equal(snap.analytics.avgDailyUsd7d, 10);
    assert.equal(snap.analytics.activeHourlyBurnUsd, 0.91);
    assert.equal(snap.analytics.projectedMonthEndUsd, 125); // 70 + 10 * 5.5
    assert.equal(snap.analytics.estimatedRunwayDays, 20); // 200 safe / 10 per day
    assert.ok(snap.analytics.daysUntilPromoExpiry !== null && snap.analytics.daysUntilPromoExpiry > 70);
    assert.ok(snap.analytics.safeDailyBudgetUsd !== null && snap.analytics.safeDailyBudgetUsd > 2.5);

    const summaryLine = formatBurnSummaryLine(snap.analytics);
    assert.ok(summaryLine.includes('live $0.91/h'));
    assert.ok(summaryLine.includes('24h $50.00'));
    assert.ok(summaryLine.includes('proj EOM $125.00'));
    assert.ok(summaryLine.includes('runway ~20d'));

    // Doctor report catches both the idle GPU VM and the 20d runway vs ~75d promo expiry!
    const report = buildComputeDoctorReport(snap, { nowMs });
    assert.ok(report.findings.some((f) => f.code === 'IDLE_GPU_VM_BURNING'));
    assert.ok(report.findings.some((f) => f.code === 'PROMO_RUNWAY_RISK'));

    // Missing gcpDir does not throw inside ComputeStore.getSnapshot()
    const emptyStore = new ComputeStore(join(dir, 'empty-data'), {
      gcpDir: join(dir, 'missing-gcp'),
    });
    const emptySnap = emptyStore.getSnapshot(nowMs);
    assert.equal(emptySnap.analytics.last24hUsd, 0);
    assert.equal(emptySnap.analytics.last7dUsd, 0);
    assert.equal(emptySnap.analytics.activeHourlyBurnUsd, 0);

    // End-to-end CLI smoke test for `cc-lease doctor --json` and `cc-lease doctor`
    const cliPath = join(process.cwd(), 'src', 'server', 'cc-lease-cli.ts');
    const jsonOut = execFileSync(process.execPath, ['--import', 'tsx', cliPath, 'doctor', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, AGY_CODEX_SWARMS_DATA_DIR: join(dir, 'empty-data') },
      timeout: 15_000,
    });
    const parsed = JSON.parse(jsonOut) as ComputeDoctorReport;
    assert.ok(['healthy', 'degraded', 'critical'].includes(parsed.health));
    assert.equal(typeof parsed.burn.last24hUsd, 'number');
    assert.equal(typeof parsed.burn.projectedMonthEndUsd, 'number');
    assert.ok(Array.isArray(parsed.findings));

    const textOut = execFileSync(process.execPath, ['--import', 'tsx', cliPath, 'doctor'], {
      encoding: 'utf8',
      env: { ...process.env, AGY_CODEX_SWARMS_DATA_DIR: join(dir, 'empty-data') },
      timeout: 15_000,
    });
    assert.ok(textOut.includes('Compute Doctor ['));
    assert.ok(textOut.includes('Burn/Runway:'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
