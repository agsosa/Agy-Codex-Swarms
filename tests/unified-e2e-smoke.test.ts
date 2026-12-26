import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildExecutionPlan, parseCcRunArgs } from '../src/server/cc-run-cli.js';
import { parseClaudeRateLimitEvent } from '../src/server/claude-client.js';
import { buildComputeDoctorReport, formatComputeDoctorReport } from '../src/server/compute-analytics.js';
import { ComputeStore } from '../src/server/compute-store.js';
import { PolicyStore } from '../src/server/policy-store.js';
import { loadOrSyncPortfolio } from '../src/server/portfolio-sync.js';
import {
  DEFAULT_QUOTA_POLICY,
  evaluateQuotaPosture,
  forecastFleetHeadroom,
  resolveAutoRoutingAndBudget,
} from '../src/server/quota-policy.js';
import { QuotaTracker } from '../src/server/quota-tracker.js';
import { renderManualTabHtml } from '../src/ui/manual-view.js';
import { createInitialPortfolioState, renderPortfolioTabHtml } from '../src/ui/portfolio-view.js';
import { createInitialResourcesState, renderResourcesTabHtml } from '../src/ui/resources-view.js';
import { createInitialSettingsState, renderSettingsTabHtml } from '../src/ui/settings-view.js';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

test('Unified E2E smoke: PolicyStore -> QuotaTracker -> posture/forecast, ComputeStore -> doctor -> cc-run, and all 4 Command Center UI renderers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-unified-e2e-'));
  const dataDir = join(root, 'data');
  const hqDir = join(root, 'portfolio-hq');
  const gcpDir = join(root, 'gcp');
  const placaDir = join(gcpDir, 'placa');
  const useDir = join(gcpDir, 'use');
  const wantDir = join(gcpDir, 'want');
  const fakeHome = join(root, 'home');
  const brieluCacheDir = join(fakeHome, '.cache', 'brielu-v3');

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(hqDir, { recursive: true });
  mkdirSync(placaDir, { recursive: true });
  mkdirSync(useDir, { recursive: true });
  mkdirSync(wantDir, { recursive: true });
  mkdirSync(brieluCacheDir, { recursive: true });
  writeFileSync(join(brieluCacheDir, 'remoto.sh'), '#!/bin/bash\n');

  try {
    // =========================================================================
    // 1. PolicyStore -> QuotaTracker -> evaluateQuotaPosture + forecastFleetHeadroom
    // =========================================================================
    const policyStore = new PolicyStore(dataDir);
    policyStore.update({
      defaultBudgetGuard: 'enforce',
      bands: {
        conservationThresholdPct: 40,
        criticalThresholdPct: 20,
        conservationMaxActiveWorkers: 2,
        preResetWindowMins: 45,
        preResetMinRemainingPct: 12,
      },
    });
    const policy = new PolicyStore(dataDir).get();
    assert.equal(policy.defaultBudgetGuard, 'enforce');
    assert.equal(policy.bands.preResetWindowMins, 45);

    const nowMs = Date.UTC(2026, 11, 26, 19, 30, 0);
    const tracker = new QuotaTracker(dataDir);

    // Gemini: 7d weekly window at 12% remaining resetting in 71m!
    // Even though 12% <= criticalThresholdPct (20%) and 71m > preResetWindowMins (45m),
    // window-aware PRE_RESET_SURGE uses a 120m horizon for 7d weekly windows -> PRE_RESET_SURGE!
    tracker.recordGeminiUsageResponse(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: 0.12,
                reset_time: new Date(nowMs + 71 * 60_000).toISOString(),
              },
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.92,
                reset_time: new Date(nowMs + 4 * 3600_000).toISOString(),
              },
            ],
          },
        ],
      },
      nowMs,
    );

    // Claude: 58% remaining resetting in 4 days -> NORMAL_OPTIMIZED
    tracker.recordSparseNotification(
      {
        rateLimits: parseClaudeRateLimitEvent({
          status: 'allowed',
          unifiedWindows: {
            five_hour: { utilization: 0.18, resetsAt: Math.floor(nowMs / 1000) + 3 * 3600, status: 'allowed' },
            seven_day: { utilization: 0.42, resetsAt: Math.floor(nowMs / 1000) + 4 * 86400, status: 'allowed' },
          },
        }),
      },
      nowMs,
    );

    // Codex: 14% remaining resetting in 3 days -> CRITICAL_SURVIVAL_MODE
    tracker.recordReadResponse(
      {
        rateLimits: {
          limitId: 'codex',
          limitName: 'Codex',
          planType: 'pro',
          primary: { windowDurationMins: 300, usedPercent: 30, resetsAt: Math.floor(nowMs / 1000) + 3 * 3600 },
          secondary: { windowDurationMins: 10080, usedPercent: 86, resetsAt: Math.floor(nowMs / 1000) + 3 * 86400 },
        },
      },
      nowMs,
    );

    const quotaSnap = tracker.getSnapshot(nowMs);
    const posture = evaluateQuotaPosture(quotaSnap, policy, nowMs);
    assert.equal(posture.runtimes.gemini.band, 'PRE_RESET_SURGE');
    assert.equal(posture.runtimes.claude.band, 'NORMAL_OPTIMIZED');
    assert.equal(posture.runtimes.codex.band, 'CRITICAL_SURVIVAL_MODE');
    assert.equal(posture.healthiestRuntime, 'gemini');
    assert.deepEqual(posture.surgeRuntimes, ['gemini']);
    assert.deepEqual(posture.constrainedRuntimes, ['codex']);

    const forecast = forecastFleetHeadroom(quotaSnap, policy, nowMs);
    assert.equal(forecast.recommendedRuntime, 'gemini');
    assert.equal(forecast.runtimes.gemini.band, 'PRE_RESET_SURGE');
    assert.equal(forecast.runtimes.gemini.recommendedAction, 'SURGE_NOW');
    assert.ok(forecast.surgeCandidates.includes('gemini'));
    assert.ok(forecast.avoidRuntimes.includes('codex'));
    assert.ok(
      forecast.runtimes.gemini.surgeReadinessScore > forecast.runtimes.claude.surgeReadinessScore &&
        forecast.runtimes.claude.surgeReadinessScore > forecast.runtimes.codex.surgeReadinessScore,
    );

    // Auto-routing picks surging Gemini and upgrades top-tier gemini-4-neon to xhigh
    const decision = resolveAutoRoutingAndBudget({
      quota: quotaSnap,
      availableRuntimes: ['codex', 'gemini', 'claude'],
      requestedRuntime: 'auto',
      modelTier: 'top',
      policy,
    });
    assert.equal(decision.runtime, 'gemini');
    assert.equal(decision.model, 'gemini-4-neon');
    assert.equal(decision.effort, 'xhigh');
    assert.equal(decision.blockedReason, undefined);

    // =========================================================================
    // 2. ComputeStore (promo credits + pin isolation + VPS spill) -> Doctor -> cc-run
    // =========================================================================
    const nowDate = new Date();
    const ym = `${nowDate.getFullYear()}-${pad2(nowDate.getMonth() + 1)}`;
    const recentEntryDate = new Date(nowDate.getTime() - 2 * 3600_000);
    const recentYm = `${recentEntryDate.getFullYear()}-${pad2(recentEntryDate.getMonth() + 1)}`;
    const recentStamp = `${pad2(recentEntryDate.getDate())}T${pad2(recentEntryDate.getHours())}:${pad2(recentEntryDate.getMinutes())}`;

    writeFileSync(join(gcpDir, 'state'), '26/12 19:20 up, used by brielu, USD 52.00 this month\n');
    writeFileSync(join(gcpDir, 'size'), '16\n');
    writeFileSync(join(gcpDir, 'zone'), 'us-central1-a\n');
    writeFileSync(join(gcpDir, 'rate'), '0.35\n');
    writeFileSync(join(wantDir, 'brielu'), '');
    // Idle GPU VM running with 0 active requesters & 0 leases -> doctor must flag IDLE_GPU_VM_BURNING!
    writeFileSync(join(placaDir, 'state'), '26/12 19:20 up, idle, USD 52.00 this month\n');
    writeFileSync(join(placaDir, 'zone'), 'us-central1-a\n');
    writeFileSync(join(placaDir, 'rate'), '0.56\n');

    // Write valid recent usage within 24h so burn analytics are non-zero (600m * $1.00/h = $10; 2520m * $1.00/h = $42 -> $52/mo)
    const useContent =
      recentYm === ym
        ? `600 ${recentStamp} brielu 1.00\n2520 ${recentStamp} aethelion 1.00\n`
        : `600 ${recentStamp} brielu 1.00\n`;
    writeFileSync(join(useDir, recentYm), useContent);
    if (recentYm !== ym) {
      writeFileSync(join(useDir, ym), `2520 01T10:00 aethelion 1.00\n`);
    }

    const computeStore = new ComputeStore(dataDir, {
      gcpDir,
      remoteRunCacheDir: join(root, 'rr'),
      brieluCacheDir,
      a3dQueueDir: join(root, 'a3d'),
    });

    const expDate = new Date(nowDate.getTime() + 60 * 86400_000).toISOString().slice(0, 10);
    computeStore.updateConfig({
      cloudBudget: {
        monthlyCapUsd: 200,
        hardStopUsd: 190,
        creditsOnly: true,
        promoCreditsRemainingUsd: 160,
        promoCreditsBaselineSpendUsd: 52,
        promoCreditsSafetyBufferUsd: 20,
        promoCreditsExpiresAt: expDate,
        promoCreditsObservedAt: nowDate.toISOString().slice(0, 10),
      },
    });

    // Saturate Brielu pin 0-9 (3/3) while keeping pin 10-15 free for bay9/Aethelion!
    for (let i = 1; i <= 3; i++) {
      const leaseRes = computeStore.acquireLease({
        pool: 'gcp-cpu',
        project: 'brielu',
        holder: `brielu-job-${i}`,
        tool: 'antigravity',
      });
      assert.equal(leaseRes.acquired, true);
      assert.equal(leaseRes.lease?.pinGroup, '0-9');
    }
    const brieluOverflow = computeStore.acquireLease({
      pool: 'gcp-cpu',
      project: 'brielu',
      holder: 'brielu-job-4',
      tool: 'antigravity',
    });
    assert.equal(brieluOverflow.acquired, false);
    assert.match(brieluOverflow.reason ?? '', /pin 0-9/);

    // Bay9 acquires pin 10-15 cleanly without being blocked by Brielu
    const bay9Lease = computeStore.acquireLease({
      pool: 'gcp-cpu',
      project: 'bay9',
      holder: 'bay9-build-1',
      tool: 'codex',
    });
    assert.equal(bay9Lease.acquired, true);
    assert.equal(bay9Lease.lease?.pinGroup, '10-15');

    // Register a queued waiter on gcp-cpu(0-9) so doctor + UI show queue alerts
    const waiter = computeStore.registerWaiter({
      pool: 'gcp-cpu',
      project: 'brielu',
      holder: 'brielu-waiter',
      tool: 't3',
      pid: process.pid,
      command: 'npm run build',
      waitSeconds: 300,
    });

    // Brielu Node command auto-spills to Carbon VPS with SIN_GOOGLE=1
    const brieluRec = computeStore.recommendRoute('brielu', 'heavy-cpu', { command: 'npm test' });
    assert.equal(brieluRec.target, 'vps');
    assert.equal(brieluRec.spilledOverFrom, 'gcp-cpu');
    assert.equal(brieluRec.allowed, true);

    const vpsParsed = parseCcRunArgs(['brielu', 'heavy-cpu', '--repo', '/repos/brielu', '--', 'npm', 'test'], '/tmp');
    const vpsPlan = buildExecutionPlan({
      parsed: vpsParsed,
      recommendation: brieluRec,
      config: computeStore.getConfig(),
      homeDir: fakeHome,
    });
    assert.equal(vpsPlan.target, 'vps');
    assert.equal(vpsPlan.env?.SIN_GOOGLE, '1');
    assert.deepEqual(vpsPlan.args, ['--vps', '/repos/brielu', 'npm test']);

    // Local light command wraps in systemd-run cgroup with MemorySwapMax=0
    const localParsed = parseCcRunArgs(
      ['bay9', 'light', '--target', 'local', '--repo', '/repos/bay9', '--', 'npm', 'run', 'lint'],
      '/tmp',
    );
    const localPlan = buildExecutionPlan({
      parsed: localParsed,
      recommendation: computeStore.recommendRoute('bay9', 'light'),
      config: computeStore.getConfig(),
      homeDir: fakeHome,
      systemdAvailable: true,
    });
    assert.equal(localPlan.bin, '/usr/bin/systemd-run');
    assert.ok(localPlan.args.includes('MemorySwapMax=0'));

    // Aethelion heavy-gpu preserves --traer
    const gpuParsed = parseCcRunArgs(
      ['mmorpg-assets-3d', 'heavy-gpu', '--traer', 'out/renders', '--repo', '/repos/aeth', '--', 'python3', 'bake.py'],
      '/tmp',
    );
    const gpuPlan = buildExecutionPlan({
      parsed: gpuParsed,
      recommendation: computeStore.recommendRoute('mmorpg-assets-3d', 'heavy-gpu'),
      config: computeStore.getConfig(),
      homeDir: fakeHome,
    });
    assert.equal(gpuPlan.target, 'gcp-gpu');
    assert.deepEqual(gpuPlan.args, ['--placa', '--traer', 'out/renders', '/repos/aeth', 'python3 bake.py']);

    // Build Compute Doctor report on live ComputeSnapshot
    const computeSnap = computeStore.getSnapshot();
    assert.equal(computeSnap.budgetGuard.promoEnabled, true);
    assert.equal(computeSnap.budgetGuard.safeCreditsSpendableNowUsd, 140);
    assert.equal(computeSnap.gcpCpuPins['0-9'].used, 3);
    assert.equal(computeSnap.gcpCpuPins['10-15'].used, 1);

    const doctorReport = buildComputeDoctorReport(computeSnap, { nowMs: nowDate.getTime(), gcpDir });
    assert.ok(doctorReport.burn.last24hUsd > 0);
    assert.ok(doctorReport.burn.last7dUsd > 0);
    assert.ok(doctorReport.burn.activeHourlyBurnUsd >= 0.91);
    assert.ok(doctorReport.burn.estimatedRunwayDays !== null);
    assert.ok(doctorReport.burn.safeDailyBudgetUsd !== null);
    assert.ok(
      doctorReport.findings.some((f) => f.code === 'IDLE_GPU_VM_BURNING'),
      'Doctor should flag idle GPU VM burning money',
    );
    assert.ok(
      doctorReport.findings.some((f) => f.code === 'POOL_WAITERS_QUEUED'),
      'Doctor should flag queued waiter with idle sibling capacity',
    );
    const formattedDoctor = formatComputeDoctorReport(doctorReport);
    assert.match(formattedDoctor, /IDLE_GPU_VM_BURNING/);
    assert.match(formattedDoctor, /Burn\/Runway:/);

    // =========================================================================
    // 3. All 4 Command Center UI Renderers on LIVE store outputs
    // =========================================================================
    writeFileSync(
      join(hqDir, 'PORTFOLIO_MANIFEST.json'),
      JSON.stringify({
        schema_version: '1.0.0',
        updated_at: new Date(nowMs).toISOString(),
        owner: 'smoke-tester',
        guardrails: {
          shared_compute_policy: {
            title: 'Política Compartida de Cómputo',
            cpu_vm_total_vcpu: 16,
            cpu_split: { 'brielu (0-9)': 10, 'shared (10-15)': 6 },
            gpu_reserved_vcpu: 4,
            monthly_budget_cap_usd: 200,
            gpu_plan: 'L4 on-demand con --traer',
            funding_rule: 'Solo créditos promocionales.',
            safety_rule: 'Hard stop automático al buffer.',
            verified_billing_snapshot: {
              observed_at: nowDate.toISOString().slice(0, 10),
              credits_remaining_usd: 160,
              credits_expire_date: expDate,
              compute_engine_net_usd: 0,
              uncovered_spend_usd: 0,
            },
          },
        },
        fronts: [
          {
            id: 'bay9',
            rank: 1,
            absorption_order: 1,
            name: 'Bay9',
            category: 'Producto',
            status: 'ready_to_absorb',
            migration_label: 'Listo para absorber ya',
            primary_repo: '/repos/bay9',
            owned_scope: ['productos/bay9/**'],
            external_inflight: { t3_claude_sessions: 0, codex_desktop_threads: 0 },
            worktree_audit: { source: 'smoke', total: 1, dirty: 0, ahead_unmerged: 0, highlights: ['clean'] },
            recommended_swarm: {
              lead: 'gemini-4-neon (xhigh)',
              builders: ['claude-opus-5-6 (medium)'],
              qa_cross_family: 'gpt-6.3-astra (high)',
              cheap_discovery: 'claude-haiku-5-5 (low)',
            },
            next_action: 'Run unified smoke wave',
            kickoff_prompt: 'Kick off Bay9 wave',
          },
          {
            id: 'mmorpg-assets-3d',
            rank: 2,
            absorption_order: 2,
            name: 'Aethelion 3D',
            category: 'Fábrica',
            status: 'coexist_smart',
            migration_label: 'Convivir',
            primary_repo: '/repos/aeth',
            owned_scope: ['assets/**'],
            external_inflight: { t3_claude_sessions: 1, codex_desktop_threads: 0 },
            worktree_audit: { source: 'smoke', total: 2, dirty: 0, ahead_unmerged: 1, highlights: ['active'] },
            recommended_swarm: {
              lead: 'gemini-4-neon (high)',
              builders: ['claude-sonnet-5-6 (medium)'],
              qa_cross_family: 'gpt-6.3-astra (xhigh)',
              cheap_discovery: 'claude-haiku-5-5 (low)',
            },
            next_action: 'Render batch on L4',
            kickoff_prompt: 'Kick off Aethelion L4 render',
          },
        ],
      }),
    );

    // 3a) Portfolio view on live loadOrSyncPortfolio output (with live quota + policy injected)
    const portfolioResult = await loadOrSyncPortfolio({
      refresh: false,
      hqDir,
      quota: quotaSnap,
      policy,
    });
    assert.equal(portfolioResult.available, true);
    const portfolioState = createInitialPortfolioState();
    portfolioState.data = portfolioResult;
    portfolioState.selectedId = 'bay9';
    const portfolioHtml = renderPortfolioTabHtml(portfolioState);
    assert.ok(portfolioHtml.includes('Bay9'));
    assert.ok(portfolioHtml.includes('PRE_RESET_SURGE'), 'Portfolio should render Gemini PRE_RESET_SURGE');
    assert.ok(portfolioHtml.includes('NORMAL_OPTIMIZED'), 'Portfolio should render Claude NORMAL_OPTIMIZED');
    assert.ok(portfolioHtml.includes('CRITICAL_SURVIVAL_MODE'), 'Portfolio should render Codex CRITICAL_SURVIVAL_MODE');
    assert.ok(portfolioHtml.includes('USD 160.00'), 'Portfolio should render verified promo billing snapshot');
    assert.ok(portfolioHtml.includes('cc-run bay9 heavy-cpu'));

    // Switching Portfolio selection to Aethelion 3D shows GPU L4 --traer recipe
    portfolioState.selectedId = 'mmorpg-assets-3d';
    const aethPortfolioHtml = renderPortfolioTabHtml(portfolioState);
    assert.ok(aethPortfolioHtml.includes('cc-run mmorpg-assets-3d heavy-gpu --traer out/renders'));

    // 3b) Settings view on live PolicyStore output
    const settingsState = createInitialSettingsState();
    settingsState.data = {
      policy,
      defaults: DEFAULT_QUOTA_POLICY,
      filePath: policyStore.filePath,
      availableModels: {
        claude: [
          { id: 'claude-opus-5-6', displayName: 'Claude Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { id: 'claude-sonnet-5-6', displayName: 'Claude Sonnet 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        ],
        codex: [{ id: 'gpt-6.3-astra', displayName: 'GPT 6.3 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'] }],
        gemini: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
      },
    };
    settingsState.draft = policy;
    const settingsHtml = renderSettingsTabHtml(settingsState);
    assert.ok(settingsHtml.includes('Settings — Cuotas, Guardrails y Ruteo por Tiers'));
    assert.ok(settingsHtml.includes('option value="enforce" selected'));
    assert.ok(settingsHtml.includes('claude-opus-5-6'));
    assert.ok(settingsHtml.includes('claude-sonnet-5-6'));

    // 3c) Manual view
    const manualHtml = renderManualTabHtml();
    assert.ok(manualHtml.includes('Manual de Uso — Command Center'));
    assert.ok(manualHtml.includes('PRE_RESET_SURGE'));
    assert.ok(manualHtml.includes('cross_family_review'));
    assert.ok(manualHtml.includes('cc-run'));

    // 3d) Resources view on live ComputeStore snapshot
    const resourcesState = createInitialResourcesState();
    resourcesState.data = computeSnap;
    resourcesState.draft = computeSnap.config;
    const resourcesHtml = renderResourcesTabHtml(resourcesState);
    assert.ok(resourcesHtml.includes('0–9: 3/3'));
    assert.ok(resourcesHtml.includes('10–15: 1/4'));
    assert.ok(resourcesHtml.includes('COLA · gcp-cpu (0-9)'));
    assert.ok(resourcesHtml.includes('USD 140.00') || resourcesHtml.includes('160'));

    // Also verify promo credit hard stop triggers BUDGET_HARD_STOP_HIT across month boundaries
    const nextMonthDate = new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 10, 12, 0, 0);
    const nextYm = `${nextMonthDate.getFullYear()}-${pad2(nextMonthDate.getMonth() + 1)}`;
    // Spend USD 140 more -> remaining credits drop from 160 to 20 (equals safety buffer 20 -> 0 spendable -> blocked!)
    writeFileSync(join(useDir, nextYm), '8400 10T10:00 aethelion 1.00\n');
    const blockedSnap = computeStore.getSnapshot();
    assert.equal(blockedSnap.budgetGuard.blocked, true);
    assert.equal(blockedSnap.budgetGuard.safeCreditsSpendableNowUsd, 0);
    const blockedDoctor = buildComputeDoctorReport(blockedSnap, { nowMs: nowDate.getTime(), gcpDir });
    assert.equal(blockedDoctor.health, 'critical');
    assert.ok(
      blockedDoctor.findings.some((f) => f.code === 'BUDGET_HARD_STOP_HIT' && f.severity === 'critical'),
      'Doctor should emit critical BUDGET_HARD_STOP_HIT when promo buffer is reached',
    );

    computeStore.unregisterWaiter(waiter.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
