import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acquireWithWait,
  buildDryRunJsonPayload,
  buildExecutionPlan,
  createSignalCleanupGuard,
  parseCcRunArgs,
  selectPreflightDoctorWarnings,
  signalExitCode,
  type CcRunDryRunJsonPayload,
  type SignalTarget,
} from '../src/server/cc-run-cli.js';
import { buildComputeDoctorReport } from '../src/server/compute-analytics.js';
import { ComputeStore } from '../src/server/compute-store.js';
import { loadOrSyncPortfolio } from '../src/server/portfolio-sync.js';
import { QuotaTracker } from '../src/server/quota-tracker.js';
import { parseClaudeRateLimitEvent } from '../src/server/claude-client.js';

function waitForCondition(predicate: () => boolean, timeoutMs = 8000, intervalMs = 40): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error(`Timed out waiting for condition after ${timeoutMs}ms`));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test('cc-run --dry-run --json includes budgetGuard, analytics, and top doctor alerts while preserving plan shape and non-blocking pre-flight warnings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cc-run-dryrun-'));
  const dataDir = join(dir, 'data');
  const gcpDir = join(dir, 'gcp');
  const placaDir = join(gcpDir, 'placa');
  const useDir = join(gcpDir, 'use');
  const wantDir = join(gcpDir, 'want');
  mkdirSync(placaDir, { recursive: true });
  mkdirSync(useDir, { recursive: true });
  mkdirSync(wantDir, { recursive: true });

  try {
    const nowLocal = new Date(2026, 11, 26, 12, 0, 0, 0);
    const nowMs = nowLocal.getTime();
    writeFileSync(join(gcpDir, 'state'), '26/12 11:59 up, used by brielu, USD 70.00 this month\n');
    writeFileSync(join(gcpDir, 'size'), '16\n');
    writeFileSync(join(gcpDir, 'zone'), 'us-central1-a\n');
    writeFileSync(join(gcpDir, 'rate'), '0.35\n');
    writeFileSync(join(wantDir, 'brielu'), '');
    writeFileSync(join(placaDir, 'state'), '26/12 11:59 up, used by nobody, USD 70.00 this month\n');
    writeFileSync(join(placaDir, 'rate'), '0.56\n');
    writeFileSync(
      join(useDir, '2026-12'),
      '1200 20T10:00 brielu 1.00\n3000 26T10:00 aethelion 1.00\n',
    );

    const store = new ComputeStore(dataDir, {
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
    const parsed = parseCcRunArgs(['bay9', 'heavy-cpu', '--dry-run', '--json', '--repo', dir, '--', 'npm', 'test'], dir);
    const rec = store.recommendRoute('bay9', 'heavy-cpu', { command: parsed.shellCommand });
    const plan = buildExecutionPlan({ parsed, recommendation: rec, config: snap.config, homeDir: dir });
    const report = buildComputeDoctorReport(snap, { nowMs });
    const payload = buildDryRunJsonPayload(plan, snap, report);

    // 100% backward-compatible top-level plan fields
    assert.equal(payload.project, plan.project);
    assert.equal(payload.profile, plan.profile);
    assert.equal(payload.target, plan.target);
    assert.equal(payload.pool, plan.pool);
    assert.equal(payload.bin, plan.bin);
    assert.deepEqual(payload.args, plan.args);
    assert.equal(payload.cwd, plan.cwd);
    assert.equal(payload.reason, plan.reason);

    // Newly attached telemetry & doctor fields
    assert.equal(payload.budgetGuard.promoEnabled, true);
    assert.equal(payload.budgetGuard.safeCreditsSpendableNowUsd, 200);
    assert.equal(payload.analytics.last24hUsd, 50);
    assert.equal(payload.analytics.activeHourlyBurnUsd, 0.91);
    assert.equal(payload.analytics.estimatedRunwayDays, 20);
    assert.ok(['degraded', 'critical'].includes(payload.doctor.health));
    assert.ok(payload.doctor.findings.every((f) => f.severity === 'critical' || f.severity === 'warn'));
    assert.ok(payload.doctor.findings.some((f) => f.code === 'IDLE_GPU_VM_BURNING'));
    assert.ok(payload.doctor.findings.some((f) => f.code === 'PROMO_RUNWAY_RISK'));

    // Pre-flight doctor warnings emit a crisp single 1-line cloud alert and skip non-cloud findings
    const preflightLines = selectPreflightDoctorWarnings(report);
    assert.equal(preflightLines.length, 1);
    assert.ok(preflightLines[0].includes('IDLE_GPU_VM_BURNING'));
    assert.ok(preflightLines[0].includes('PROMO_RUNWAY_RISK'));
    assert.equal(preflightLines[0].includes('LOCAL_DISK_LOW'), false);

    const localOnlyLines = selectPreflightDoctorWarnings({
      generatedAt: new Date(nowMs).toISOString(),
      health: 'critical',
      burn: snap.analytics,
      findings: [
        {
          severity: 'critical',
          code: 'LOCAL_SWAP_SATURATED',
          title: 'Swap full',
          detail: 'Swap 98%',
          recommendation: 'Close apps',
        },
        {
          severity: 'info',
          code: 'POOL_WAITERS_QUEUED',
          title: 'Waiter queued',
          detail: '1 waiter',
          recommendation: 'Wait',
        },
      ],
    });
    assert.deepEqual(localOnlyLines, []);

    // End-to-end CLI `--dry-run --json` smoke test
    const cliPath = join(process.cwd(), 'src', 'server', 'cc-run-cli.ts');
    const jsonOut = execFileSync(
      process.execPath,
      ['--import', 'tsx', cliPath, 'bay9', 'heavy-cpu', '--dry-run', '--json', '--repo', dir, '--', 'npm', 'test'],
      {
        encoding: 'utf8',
        env: { ...process.env, AGY_CODEX_SWARMS_DATA_DIR: dataDir },
        timeout: 15_000,
      },
    );
    const cliPayload = JSON.parse(jsonOut) as CcRunDryRunJsonPayload;
    assert.equal(cliPayload.project, 'bay9');
    assert.equal(cliPayload.profile, 'heavy-cpu');
    assert.equal(typeof cliPayload.bin, 'string');
    assert.ok(Array.isArray(cliPayload.args));
    assert.equal(typeof cliPayload.budgetGuard.monthlyCapUsd, 'number');
    assert.equal(typeof cliPayload.analytics.projectedMonthEndUsd, 'number');
    assert.ok(['healthy', 'degraded', 'critical'].includes(cliPayload.doctor.health));
    assert.ok(Array.isArray(cliPayload.doctor.findings));

    // Pre-flight doctor warnings NEVER block local execution
    const localOut = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        cliPath,
        'investigaciones',
        'light',
        '--target',
        'local',
        '--repo',
        dir,
        '--',
        process.execPath,
        '-e',
        "console.log('LOCAL_OK')",
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, AGY_CODEX_SWARMS_DATA_DIR: dataDir },
        timeout: 15_000,
      },
    );
    assert.ok(localOut.includes('LOCAL_OK'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createSignalCleanupGuard and acquireWithWait clean up waiters and leases deterministically on SIGINT/SIGTERM (unit + live process)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cc-run-signals-'));
  const dataDir = join(dir, 'data');

  try {
    const store = new ComputeStore(dataDir, { gcpDir: join(dir, 'gcp') });

    // 1. Unit test: signal arriving while acquireWithWait is queued unregisters waiter immediately
    const hold1 = store.acquireLease({ pool: 'local-build', project: 'bay9', holder: 'hold-1', tool: 'test', ttlSeconds: 300 });
    const hold2 = store.acquireLease({ pool: 'local-build', project: 'bay9', holder: 'hold-2', tool: 'test', ttlSeconds: 300 });
    assert.equal(hold1.acquired, true);
    assert.equal(hold2.acquired, true);

    const emitter = new EventEmitter();
    const guard = createSignalCleanupGuard(store, emitter as unknown as SignalTarget);
    const waitPromise = acquireWithWait(store, {
      pool: 'local-build',
      project: 'investigaciones',
      holder: 'waiter-sig-test',
      tool: 'test',
      pid: process.pid,
      command: 'local: echo hi',
      ttlSeconds: 300,
      waitSeconds: 30,
      guard,
      pollIntervalMs: 50,
    });

    await waitForCondition(() => store.listWaiters().some((w) => w.holder === 'waiter-sig-test'));
    emitter.emit('SIGTERM');

    const res = await waitPromise;
    assert.equal(res.acquired, false);
    assert.equal(res.abortedBySignal, 'SIGTERM');
    assert.equal(signalExitCode('SIGTERM'), 143);
    assert.equal(signalExitCode('SIGINT'), 130);
    assert.equal(store.listWaiters().length, 0);
    const rawWaitersAfterUnit = JSON.parse(readFileSync(join(dataDir, 'waiters.json'), 'utf8')) as unknown[];
    assert.equal(rawWaitersAfterUnit.length, 0);
    guard.dispose(true);

    // 2. Unit test: signal arriving while holding an active lease without child handler releases lease immediately
    store.releaseLease(hold1.lease!.id);
    const activeLease = store.acquireLease({ pool: 'local-build', project: 'bay9', holder: 'lease-sig-test', tool: 'test', ttlSeconds: 300 });
    assert.equal(activeLease.acquired, true);
    const emitter2 = new EventEmitter();
    const guard2 = createSignalCleanupGuard(store, emitter2 as unknown as SignalTarget);
    guard2.setLeaseId(activeLease.lease!.id);
    emitter2.emit('SIGINT');
    assert.equal(guard2.getSignal(), 'SIGINT');
    assert.equal(store.listLeases().some((l) => l.id === activeLease.lease!.id), false);
    guard2.dispose(true);

    // 3. Live process test: SIGTERM while cc-run is queued as a waiter cleans waiters.json and exits 143
    const hold1Again = store.acquireLease({ pool: 'local-build', project: 'bay9', holder: 'hold-1b', tool: 'test', ttlSeconds: 300 });
    assert.equal(hold1Again.acquired, true);

    const cliPath = join(process.cwd(), 'src', 'server', 'cc-run-cli.ts');
    const waitingProc = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        cliPath,
        'investigaciones',
        'light',
        '--target',
        'local',
        '--holder',
        'live-waiter-proc',
        '--wait',
        '30',
        '--repo',
        dir,
        '--',
        process.execPath,
        '-e',
        "console.log('SHOULD_NOT_RUN')",
      ],
      {
        env: { ...process.env, AGY_CODEX_SWARMS_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let waitStderr = '';
    waitingProc.stderr.on('data', (chunk) => {
      waitStderr += String(chunk);
    });

    await waitForCondition(
      () => waitStderr.includes('esperando slot') && store.listWaiters().some((w) => w.holder === 'live-waiter-proc'),
      10_000,
    );
    waitingProc.kill('SIGTERM');

    const waitExitCode = await new Promise<number | null>((resolve) => {
      waitingProc.once('exit', (code) => resolve(code));
    });
    assert.equal(waitExitCode, 143);
    assert.equal(store.listWaiters().length, 0);
    const rawWaitersLive = JSON.parse(readFileSync(join(dataDir, 'waiters.json'), 'utf8')) as unknown[];
    assert.equal(rawWaitersLive.length, 0);

    // Release blocking holders so next live test can acquire a local-build lease cleanly
    store.releaseLease(hold1Again.lease!.id);
    store.releaseLease(hold2.lease!.id);
    assert.equal(store.listLeases().length, 0);

    // 4. Live process test: SIGTERM during active child execution releases lease cleanly before exit
    const activeProc = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        cliPath,
        'investigaciones',
        'light',
        '--target',
        'local',
        '--holder',
        'live-active-proc',
        '--repo',
        dir,
        '--',
        process.execPath,
        '-e',
        "console.log('CHILD_STARTED'); setTimeout(() => {}, 30000);",
      ],
      {
        env: { ...process.env, AGY_CODEX_SWARMS_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let activeStdout = '';
    activeProc.stdout.on('data', (chunk) => {
      activeStdout += String(chunk);
    });

    await waitForCondition(
      () => activeStdout.includes('CHILD_STARTED') && store.listLeases().some((l) => l.holder === 'live-active-proc'),
      10_000,
    );
    activeProc.kill('SIGTERM');

    const activeExitCode = await new Promise<number | null>((resolve) => {
      activeProc.once('exit', (code) => resolve(code));
    });
    assert.equal(activeExitCode, 143);
    assert.equal(store.listLeases().length, 0);
    const rawLeasesLive = JSON.parse(readFileSync(join(dataDir, 'leases.json'), 'utf8')) as unknown[];
    assert.equal(rawLeasesLive.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadOrSyncPortfolio populates computeHealth and headroomForecast strictly read-only without modifying PORTFOLIO_MANIFEST.json or compute files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-portfolio-hardening-'));
  const hqDir = join(dir, 'hq');
  const computeDataDir = join(dir, 'compute-data');
  const gcpDir = join(dir, 'gcp');
  const placaDir = join(gcpDir, 'placa');
  const useDir = join(gcpDir, 'use');
  const wantDir = join(gcpDir, 'want');
  mkdirSync(hqDir, { recursive: true });
  mkdirSync(computeDataDir, { recursive: true });
  mkdirSync(placaDir, { recursive: true });
  mkdirSync(useDir, { recursive: true });
  mkdirSync(wantDir, { recursive: true });

  try {
    const manifestPath = join(hqDir, 'PORTFOLIO_MANIFEST.json');
    const manifestContent = JSON.stringify(
      {
        schema_version: '1.0.0',
        updated_at: '2026-12-26T20:00:00Z',
        owner: 'test',
        fronts: [
          {
            id: 'bay9',
            rank: 1,
            absorption_order: 1,
            name: 'bay9',
            category: 'Producto',
            status: 'ready_to_absorb',
            migration_label: 'Listo para absorber ya',
            primary_repo: dir,
            owned_scope: ['productos/bay9/**'],
            external_inflight: { t3_claude_sessions: 0, codex_desktop_threads: 0 },
            worktree_audit: { source: 'test', total: 1, dirty: 0, ahead_unmerged: 0, highlights: ['clean'] },
            recommended_swarm: {
              lead: 'gemini-4-neon (medium)',
              builders: ['claude-opus-5-6 (medium)'],
              qa_cross_family: 'gpt-6.3-astra (high)',
              cheap_discovery: 'claude-haiku-5-5 (low)',
            },
            next_action: 'Ready',
            kickoff_prompt: 'Start bay9',
          },
        ],
      },
      null,
      2,
    );
    writeFileSync(manifestPath, manifestContent, 'utf8');

    const now = new Date();
    const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const dd = String(now.getDate()).padStart(2, '0');
    writeFileSync(join(gcpDir, 'state'), '26/12 19:20 up, used by brielu, USD 50.00 this month\n');
    writeFileSync(join(gcpDir, 'size'), '16\n');
    writeFileSync(join(gcpDir, 'zone'), 'us-central1-a\n');
    writeFileSync(join(gcpDir, 'rate'), '0.35\n');
    writeFileSync(join(wantDir, 'brielu'), '');
    writeFileSync(join(placaDir, 'state'), '26/12 19:20 up, used by nobody, USD 50.00 this month\n');
    writeFileSync(join(placaDir, 'rate'), '0.56\n');
    writeFileSync(join(useDir, ym), `3000 ${dd}T00:01 brielu 1.00\n`);

    const computeJsonContent = JSON.stringify(
      {
        schemaVersion: '1.0.0',
        cloudBudget: {
          monthlyCapUsd: 200,
          hardStopUsd: 190,
          creditsOnly: true,
          promoCreditsRemainingUsd: 250,
          promoCreditsBaselineSpendUsd: 50,
          promoCreditsSafetyBufferUsd: 10,
          promoCreditsExpiresAt: '2027-03-11',
          promoCreditsObservedAt: '2026-12-26',
        },
      },
      null,
      2,
    );
    const computeJsonPath = join(computeDataDir, 'compute.json');
    writeFileSync(computeJsonPath, computeJsonContent, 'utf8');

    // Include one live lease + one expired lease to verify read-only filtering NEVER rewrites leases.json
    const leasesPath = join(computeDataDir, 'leases.json');
    const futureIso = new Date(Date.now() + 600_000).toISOString();
    const pastIso = new Date(Date.now() - 600_000).toISOString();
    const leasesContent = JSON.stringify(
      [
        {
          id: 'lease-live',
          pool: 'gcp-cpu',
          pinGroup: '0-9',
          project: 'brielu',
          holder: 'remoto-1',
          tool: 'cli',
          pid: process.pid,
          acquiredAt: new Date().toISOString(),
          expiresAt: futureIso,
        },
        {
          id: 'lease-expired',
          pool: 'local-build',
          project: 'bay9',
          holder: 'old-job',
          tool: 'cli',
          pid: process.pid,
          acquiredAt: pastIso,
          expiresAt: pastIso,
        },
      ],
      null,
      2,
    );
    writeFileSync(leasesPath, leasesContent, 'utf8');

    const waitersPath = join(computeDataDir, 'waiters.json');
    const waitersContent = JSON.stringify(
      [
        {
          id: 'wait-live',
          pool: 'gcp-cpu',
          pinGroup: '0-9',
          project: 'brielu',
          holder: 'remoto-4',
          tool: 'cli',
          pid: process.pid,
          queuedAt: new Date().toISOString(),
          expiresAt: futureIso,
        },
      ],
      null,
      2,
    );
    writeFileSync(waitersPath, waitersContent, 'utf8');

    // Build a live QuotaSnapshot with Claude normal + Gemini surging on 7d window
    const tracker = new QuotaTracker(join(dir, 'quota'));
    const nowMs = Date.now();
    tracker.recordSparseNotification(
      {
        rateLimits: parseClaudeRateLimitEvent({
          status: 'allowed',
          unifiedWindows: {
            five_hour: { utilization: 0.25, resetsAt: Math.floor(nowMs / 1000) + 3 * 3600 },
            seven_day: { utilization: 0.35, resetsAt: Math.floor(nowMs / 1000) + 4 * 86400 },
          },
        }),
      },
      nowMs,
    );
    const quotaSnap = tracker.getSnapshot(nowMs);
    quotaSnap.gemini = {
      limitId: 'gemini-pro',
      limitName: 'Gemini Pro',
      runtime: 'gemini',
      planType: 'pro',
      credits: null,
      rateLimitReachedType: null,
      spendControlReached: null,
      windows: [
        {
          id: 'gemini:7d',
          label: '7d',
          usedPercent: 84,
          remainingPercent: 16,
          windowDurationMins: 10080,
          resetsAt: new Date(nowMs + 70 * 60_000).toISOString(),
          resetsAtUnix: Math.floor((nowMs + 70 * 60_000) / 1000),
          secondsUntilReset: 70 * 60,
          drainRatePerHour: 2,
          recentRatePerHour: 2,
          windowAvgRatePerHour: 1.5,
          rateSource: 'recent',
          hoursToLimit: 8,
          willExceedBeforeReset: false,
          sampleCount: 4,
          runtime: 'gemini',
        },
      ],
    };

    const res = await loadOrSyncPortfolio({
      refresh: false,
      hqDir,
      quota: quotaSnap,
      computeDataDir,
      computeTelemetryOpts: {
        gcpDir,
        remoteRunCacheDir: join(dir, 'rr'),
        brieluCacheDir: join(dir, 'brielu'),
        a3dQueueDir: join(dir, 'a3d'),
      },
    });

    assert.equal(res.available, true);
    assert.equal(res.refreshed, false);
    assert.equal(res.manifest?.fronts.length, 1);

    // computeHealth populated accurately
    assert.ok(res.computeHealth);
    assert.ok(['degraded', 'critical'].includes(res.computeHealth.health));
    assert.equal(res.computeHealth.activeHourlyBurnUsd, 0.91);
    assert.equal(res.computeHealth.monthlySpendUsd, 50);
    assert.equal(res.computeHealth.estimatedCreditsRemainingUsd, 250);
    assert.equal(res.computeHealth.activeLeases, 1);
    assert.equal(res.computeHealth.activeWaiters, 1);
    assert.ok(typeof res.computeHealth.topFinding === 'string' && res.computeHealth.topFinding.length > 0);

    // headroomForecast populated accurately from live quota
    assert.ok(res.headroomForecast);
    assert.equal(res.headroomForecast.recommendedRuntime, 'gemini');
    assert.equal(res.headroomForecast.runtimes.gemini.recommendedAction, 'SURGE_NOW');
    assert.equal(res.headroomForecast.runtimes.claude.band, 'NORMAL_OPTIMIZED');
    assert.ok(res.headroomForecast.surgeCandidates.includes('gemini'));

    // Strictly read-only: zero mutations to PORTFOLIO_MANIFEST.json, compute.json, leases.json, waiters.json, and no lock file
    assert.equal(readFileSync(manifestPath, 'utf8'), manifestContent);
    assert.equal(readFileSync(computeJsonPath, 'utf8'), computeJsonContent);
    assert.equal(readFileSync(leasesPath, 'utf8'), leasesContent);
    assert.equal(readFileSync(waitersPath, 'utf8'), waitersContent);
    assert.equal(existsSync(join(computeDataDir, 'leases.lock')), false);

    // Missing computeDataDir / gcpDir & no quota never fails and never creates compute.json
    const missingDataDir = join(dir, 'does-not-exist-compute');
    const resMinimal = await loadOrSyncPortfolio({
      refresh: false,
      hqDir,
      computeDataDir: missingDataDir,
      computeTelemetryOpts: {
        gcpDir: join(dir, 'does-not-exist-gcp'),
        remoteRunCacheDir: join(dir, 'rr-none'),
        brieluCacheDir: join(dir, 'brielu-none'),
        a3dQueueDir: join(dir, 'a3d-none'),
      },
    });
    assert.equal(resMinimal.available, true);
    assert.equal(resMinimal.headroomForecast, undefined);
    assert.ok(resMinimal.computeHealth);
    assert.equal(resMinimal.computeHealth.activeHourlyBurnUsd, 0);
    assert.equal(resMinimal.computeHealth.monthlySpendUsd, 0);
    assert.equal(resMinimal.computeHealth.activeLeases, 0);
    assert.equal(resMinimal.computeHealth.activeWaiters, 0);
    assert.equal(existsSync(missingDataDir), false);
    assert.equal(readFileSync(manifestPath, 'utf8'), manifestContent);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
