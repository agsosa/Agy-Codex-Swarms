import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CcRunArgError,
  buildExecutionPlan,
  buildShellCommand,
  parseCcRunArgs,
  shellQuote,
  validateProjectSlug,
  validateTraerRelPath,
} from '../src/server/cc-run-cli.js';
import {
  ComputeStore,
  DEFAULT_COMPUTE_CONFIG,
  evaluateCloudBudgetGuard,
  isVpsCompatibleCommand,
  normalizeComputeConfig,
  resolveGcpPinGroup,
} from '../src/server/compute-store.js';
import { PolicyStore } from '../src/server/policy-store.js';
import { DEFAULT_QUOTA_POLICY } from '../src/server/quota-policy.js';

test('validateTraerRelPath and parseCcRunArgs reject path traversal, absolute paths, null bytes, and option injection while allowing valid relative paths', () => {
  // Valid relative paths must pass cleanly
  assert.equal(validateTraerRelPath('out/renders'), 'out/renders');
  assert.equal(validateTraerRelPath('out/renders/'), 'out/renders');
  assert.equal(validateTraerRelPath('artifacts/gen1'), 'artifacts/gen1');
  assert.equal(validateTraerRelPath('build/file.png'), 'build/file.png');
  assert.equal(validateTraerRelPath('./out/renders/'), 'out/renders');

  const maliciousPaths = [
    '',
    '   ',
    '/',
    '///',
    '.',
    './',
    '/etc/passwd',
    '/tmp/out',
    '../secret',
    '..',
    'foo/../../bar',
    'foo/./../bar',
    'a/b/..',
    'out\\..\\secret',
    'C:\\Windows\\System32',
    '\\\\server\\share\\file',
    '~/secret',
    '~',
    '-rf',
    '--delete',
    '--exclude=*',
    'out/renders\0.png',
    'out/renders\n--delete',
    'out/renders\rfoo',
  ];

  for (const bad of maliciousPaths) {
    assert.throws(
      () => validateTraerRelPath(bad),
      CcRunArgError,
      `Expected validateTraerRelPath to reject: ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => parseCcRunArgs(['mmorpg-assets-3d', 'heavy-gpu', '--traer', bad, '--', 'python3', 'render.py'], '/tmp'),
      CcRunArgError,
      `Expected parseCcRunArgs --traer to reject: ${JSON.stringify(bad)}`,
    );
  }

  // Defense in depth: buildExecutionPlan also validates parsed.traer even if constructed directly
  const storeDir = mkdtempSync(join(tmpdir(), 'agy-adv-traer-'));
  try {
    const store = new ComputeStore(join(storeDir, 'data'), { gcpDir: join(storeDir, 'gcp') });
    const parsed = parseCcRunArgs(
      ['mmorpg-assets-3d', 'heavy-gpu', '--traer', 'out/renders', '--repo', '/repos/aeth', '--', 'python3', 'render.py'],
      '/tmp',
    );
    parsed.traer = ['../escape'];
    assert.throws(
      () =>
        buildExecutionPlan({
          parsed,
          recommendation: store.recommendRoute('mmorpg-assets-3d', 'heavy-gpu'),
          config: store.getConfig(),
          homeDir: storeDir,
        }),
      CcRunArgError,
    );
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }

  // CLI subprocess exits with code 2 and crisp diagnostic on malicious --traer
  const cliPath = join(process.cwd(), 'src', 'server', 'cc-run-cli.ts');
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', cliPath, 'mmorpg-assets-3d', 'heavy-gpu', '--traer', '../secret', '--dry-run', '--', 'echo', 'hi'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(res.status, 2);
  assert.match(res.stderr, /invalid --traer path/i);
});

test('shellQuote and buildShellCommand safely preserve single/double quotes, spaces, $HOME, backticks, semicolons, newlines, and empty strings without shell expansion', () => {
  assert.equal(shellQuote(''), "''");
  assert.equal(buildShellCommand(['']), "''");
  assert.equal(buildShellCommand([]), '');
  assert.equal(shellQuote('plain_arg-1.2/foo:bar'), 'plain_arg-1.2/foo:bar');
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  assert.equal(shellQuote('say "hi"'), '\'say "hi"\'');
  assert.equal(shellQuote('hello world'), "'hello world'");
  assert.equal(shellQuote('$HOME'), "'$HOME'");
  assert.equal(shellQuote('`id`'), "'`id`'");
  assert.equal(shellQuote('a; echo PWNED'), "'a; echo PWNED'");
  assert.equal(shellQuote('line1\nline2'), "'line1\nline2'");
  assert.throws(() => shellQuote('bad\0arg'), CcRunArgError);

  // Real bash round-trip verification: ZERO expansion of $HOME, $(...), backticks, semicolons, or newlines!
  const adversarialTokens = [
    '',
    "single'quote'here",
    'double"quote"here',
    'spaces   and\ttabs',
    '$HOME',
    '$(touch /tmp/should-never-exist)',
    '`id`',
    'a; echo INJECTED; #',
    'multi\nline\nvalue',
    '~root',
  ];
  const cmd = buildShellCommand([
    process.execPath,
    '-e',
    'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
    ...adversarialTokens,
  ]);
  const roundTripped = execFileSync('/bin/bash', ['-c', cmd], { encoding: 'utf8', timeout: 10_000 });
  assert.deepEqual(JSON.parse(roundTripped), adversarialTokens);
});

test('parseCcRunArgs clamps invalid/negative --ttl and --wait safely and rejects dangerous project slugs', () => {
  // Negative, zero, huge, NaN, and Infinity --ttl / --wait clamp safely
  const neg = parseCcRunArgs(['bay9', 'light', '--ttl', '-50', '--wait', '-10', '--', 'npm', 'test'], '/tmp');
  assert.equal(neg.ttlSeconds, 30);
  assert.equal(neg.waitSeconds, 0);

  const zero = parseCcRunArgs(['bay9', 'light', '--ttl', '0', '--wait', '0', '--', 'npm', 'test'], '/tmp');
  assert.equal(zero.ttlSeconds, 30);
  assert.equal(zero.waitSeconds, 0);

  const huge = parseCcRunArgs(['bay9', 'light', '--ttl', '9999999', '--wait', '9999999', '--', 'npm', 'test'], '/tmp');
  assert.equal(huge.ttlSeconds, 86400);
  assert.equal(huge.waitSeconds, 86400);

  const nonFinite = parseCcRunArgs(['bay9', 'light', '--ttl', 'Infinity', '--wait', 'NaN', '--', 'npm', 'test'], '/tmp');
  assert.equal(nonFinite.ttlSeconds, 3600);
  assert.equal(nonFinite.waitSeconds, 600);

  const badStr = parseCcRunArgs(['bay9', 'light', '--ttl', 'not-a-number', '--wait', '-Infinity', '--', 'npm', 'test'], '/tmp');
  assert.equal(badStr.ttlSeconds, 3600);
  assert.equal(badStr.waitSeconds, 600);

  // Dangerous/invalid project slugs are rejected
  const badSlugs = [
    '',
    '   ',
    '-leading-dash',
    '--flag',
    '../escape',
    'bay9/sub',
    'bay9; rm -rf /',
    'bay9$(id)',
    'bay 9',
    'bay9\0null',
    'a'.repeat(100),
  ];
  for (const slug of badSlugs) {
    assert.throws(() => validateProjectSlug(slug), CcRunArgError, `Expected project slug rejection: ${JSON.stringify(slug)}`);
    assert.throws(() => parseCcRunArgs([slug, 'light', '--', 'npm', 'test'], '/tmp'), CcRunArgError);
  }

  // Valid slugs pass & normalize to lowercase
  assert.equal(validateProjectSlug('Bay9'), 'bay9');
  assert.equal(validateProjectSlug('mmorpg-assets-3d'), 'mmorpg-assets-3d');
  assert.equal(validateProjectSlug('fabricas_kernel'), 'fabricas_kernel');
});

test('ComputeStore & PolicyStore recover gracefully from empty, truncated, corrupted, and non-object JSON without wiping sibling state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-adv-corrupt-'));
  const dataDir = join(dir, 'data');
  const gcpDir = join(dir, 'gcp');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(gcpDir, { recursive: true });

  const corruptPayloads = ['', '   \n', '{ "truncated": ', 'null', '[]', '"oops"', '123', 'true'];

  try {
    // 1. PolicyStore handles every corrupt/non-object payload cleanly
    const policyPath = join(dataDir, 'policy.json');
    for (const payload of corruptPayloads) {
      writeFileSync(policyPath, payload, 'utf8');
      const ps = new PolicyStore(dataDir);
      const got = ps.get();
      assert.equal(got.defaultBudgetGuard, DEFAULT_QUOTA_POLICY.defaultBudgetGuard);
      assert.equal(got.bands.conservationThresholdPct, DEFAULT_QUOTA_POLICY.bands.conservationThresholdPct);
      assert.equal(got.bands.criticalThresholdPct, DEFAULT_QUOTA_POLICY.bands.criticalThresholdPct);
    }

    // PolicyStore.update handles non-object patches, NaN/Infinity, negative values, and inverted thresholds
    const ps = new PolicyStore(dataDir);
    ps.update({ defaultBudgetGuard: 'warn', bands: { conservationThresholdPct: 45, criticalThresholdPct: 15 } });
    const afterJunkPatch = ps.update(null);
    assert.equal(afterJunkPatch.defaultBudgetGuard, 'warn');
    assert.equal(afterJunkPatch.bands.conservationThresholdPct, 45);

    const afterArrayPatch = ps.update(['bad']);
    assert.equal(afterArrayPatch.defaultBudgetGuard, 'warn');

    const afterNumericEdge = ps.update({
      bands: {
        conservationThresholdPct: Number.NaN,
        criticalThresholdPct: Number.POSITIVE_INFINITY,
        conservationMaxActiveWorkers: Number.NEGATIVE_INFINITY,
        preResetWindowMins: -50,
        preResetMinRemainingPct: 999,
      },
      normalModels: 'corrupt-string',
    });
    assert.equal(afterNumericEdge.bands.conservationThresholdPct, 45);
    assert.equal(afterNumericEdge.bands.criticalThresholdPct, 15);
    assert.equal(afterNumericEdge.bands.conservationMaxActiveWorkers, 2);
    assert.equal(afterNumericEdge.bands.preResetWindowMins, 5); // clamped to min 5
    assert.equal(afterNumericEdge.bands.preResetMinRemainingPct, 95); // clamped to max 95
    assert.equal(afterNumericEdge.normalModels.claude.builder.model, 'claude-opus-5-6');

    // 2. ComputeStore handles corrupted compute.json WITHOUT wiping valid sibling leases.json or waiters.json!
    const store = new ComputeStore(dataDir, { gcpDir });
    const liveLease = store.acquireLease({
      pool: 'local-build',
      project: 'bay9',
      holder: 'keep-me-lease',
      tool: 'test',
      pid: process.pid,
      ttlSeconds: 300,
    });
    assert.equal(liveLease.acquired, true);
    const liveWaiter = store.registerWaiter({
      pool: 'gcp-cpu',
      project: 'brielu',
      holder: 'keep-me-waiter',
      tool: 'test',
      pid: process.pid,
      waitSeconds: 300,
    });

    const computePath = join(dataDir, 'compute.json');
    for (const payload of corruptPayloads) {
      writeFileSync(computePath, payload, 'utf8');
      const reloaded = new ComputeStore(dataDir, { gcpDir });
      const cfg = reloaded.getConfig();
      assert.equal(cfg.cloudBudget.monthlyCapUsd, DEFAULT_COMPUTE_CONFIG.cloudBudget.monthlyCapUsd);
      assert.ok(cfg.projects.length >= 5);
      // Sibling leases.json and waiters.json remain completely intact!
      assert.equal(reloaded.listLeases().some((l) => l.id === liveLease.lease!.id), true);
      assert.equal(reloaded.listWaiters().some((w) => w.id === liveWaiter.id), true);
    }

    // 3. Corrupted leases.json / waiters.json recover cleanly without crashing or wiping valid sibling config
    store.updateConfig({ cloudBudget: { monthlyCapUsd: 250, hardStopUsd: 220 } });
    for (const payload of corruptPayloads) {
      writeFileSync(store.leasesPath, payload, 'utf8');
      writeFileSync(store.waitersPath, payload, 'utf8');
      assert.deepEqual(store.listLeases(), []);
      assert.deepEqual(store.listWaiters(), []);
      // Sibling compute.json remained intact!
      assert.equal(store.getConfig().cloudBudget.monthlyCapUsd, 250);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ComputeStore recovers stale & dead-PID leases.lock, sanitizes malformed lease/waiter entries, and enforces numeric/date/auth boundaries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-adv-lock-'));
  const dataDir = join(dir, 'data');
  const gcpDir = join(dir, 'gcp');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(gcpDir, { recursive: true });

  try {
    const store = new ComputeStore(dataDir, { gcpDir });
    const lockPath = join(dataDir, 'leases.lock');

    // 1. Stale lock recovery (mtime > 10s in the past)
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'ancient-lock' }), 'utf8');
    const oldTime = new Date(Date.now() - 20_000);
    utimesSync(lockPath, oldTime, oldTime);
    const afterStale = store.acquireLease({
      pool: 'local-build',
      project: 'bay9',
      holder: 'after-stale-lock',
      tool: 'test',
      ttlSeconds: 300,
    });
    assert.equal(afterStale.acquired, true);
    assert.equal(existsSync(lockPath), false);

    // 2. Dead-PID lock recovery (lock is only 200ms old, NOT >10s, but owner PID is dead -> must break immediately!)
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, token: 'dead-pid-lock' }), 'utf8');
    const recentPast = new Date(Date.now() - 200);
    utimesSync(lockPath, recentPast, recentPast);
    const startMs = Date.now();
    const afterDeadPid = store.acquireLease({
      pool: 'local-browser',
      project: 'bay9',
      holder: 'after-dead-pid',
      tool: 'test',
      ttlSeconds: 300,
    });
    const elapsedMs = Date.now() - startMs;
    assert.equal(afterDeadPid.acquired, true);
    assert.ok(elapsedMs < 1500, `Dead-PID lock should recover immediately, took ${elapsedMs}ms`);
    assert.equal(existsSync(lockPath), false);

    // 3. Numeric & ISO date boundary validation in normalizeComputeConfig / updateConfig / evaluateCloudBudgetGuard
    const norm = normalizeComputeConfig(
      {
        localPc: {
          reserveCores: Number.NaN,
          reserveRamGb: Number.POSITIVE_INFINITY,
          maxLocalBuilds: -5,
        },
        cloudBudget: {
          monthlyCapUsd: 150,
          hardStopUsd: 300, // > monthlyCapUsd -> must clamp to <= 150!
          promoCreditsRemainingUsd: -42.5,
          promoCreditsBaselineSpendUsd: Number.NEGATIVE_INFINITY,
          promoCreditsSafetyBufferUsd: Number.NaN,
          promoCreditsExpiresAt: '2027-99-99', // invalid calendar date!
          promoCreditsObservedAt: '2027-02-30', // invalid Feb 30!
        },
      },
      DEFAULT_COMPUTE_CONFIG,
    );
    assert.equal(norm.localPc.reserveCores, DEFAULT_COMPUTE_CONFIG.localPc.reserveCores);
    assert.equal(norm.localPc.reserveRamGb, DEFAULT_COMPUTE_CONFIG.localPc.reserveRamGb);
    assert.equal(norm.localPc.maxLocalBuilds, 1);
    assert.equal(norm.cloudBudget.monthlyCapUsd, 150);
    assert.equal(norm.cloudBudget.hardStopUsd, 150);
    assert.equal(norm.cloudBudget.promoCreditsRemainingUsd, 0);
    assert.equal(norm.cloudBudget.promoCreditsBaselineSpendUsd, 0);
    assert.equal(norm.cloudBudget.promoCreditsSafetyBufferUsd, DEFAULT_COMPUTE_CONFIG.cloudBudget.promoCreditsSafetyBufferUsd);
    assert.equal(norm.cloudBudget.promoCreditsExpiresAt, '');
    assert.equal(norm.cloudBudget.promoCreditsObservedAt, '');

    // Valid leap-year date accepted, non-leap Feb 29 rejected
    const leapOk = normalizeComputeConfig({ cloudBudget: { promoCreditsExpiresAt: '2028-02-29' } });
    assert.equal(leapOk.cloudBudget.promoCreditsExpiresAt, '2028-02-29');
    const nonLeapBad = normalizeComputeConfig({ cloudBudget: { promoCreditsExpiresAt: '2027-02-29' } });
    assert.equal(nonLeapBad.cloudBudget.promoCreditsExpiresAt, '');

    // Direct evaluateCloudBudgetGuard call with invalid date & NaN spend never throws or exposes garbage date
    const directGuard = evaluateCloudBudgetGuard(
      {
        ...store.getSnapshot().cloud,
        monthlySpendUsd: Number.NaN,
        cumulativeSpendUsd: Number.NaN,
      },
      {
        ...DEFAULT_COMPUTE_CONFIG.cloudBudget,
        promoCreditsRemainingUsd: 100,
        promoCreditsExpiresAt: '2027-99-99',
      },
    );
    assert.equal(directGuard.expiresAt, null);
    assert.equal(directGuard.expired, false);
    assert.equal(Number.isFinite(directGuard.effectiveMonthlyHardStopUsd), true);

    // NaN / Infinity ttlSeconds / waitSeconds on acquireLease & registerWaiter never throw RangeError
    const nanLease = store.acquireLease({
      pool: 'vps',
      project: 'bay9',
      holder: 'nan-ttl',
      ttlSeconds: Number.NaN,
    });
    assert.equal(nanLease.acquired, true);
    assert.ok(Number.isFinite(Date.parse(nanLease.lease!.expiresAt)));

    const nanWaiter = store.registerWaiter({
      pool: 'vps',
      project: 'bay9',
      holder: 'nan-wait',
      waitSeconds: Number.NaN,
    });
    assert.ok(Number.isFinite(Date.parse(nanWaiter.expiresAt)));

    // Case-insensitive project lookup prevents bypassing allowGpuL4: false or cloudPaused: true
    const gpuBypassAttempt = store.acquireLease({
      pool: 'gcp-gpu',
      project: '  BAY9  ',
      holder: 'try-bypass-l4',
    });
    assert.equal(gpuBypassAttempt.acquired, false);
    assert.match(gpuBypassAttempt.reason ?? '', /no tiene habilitado/i);

    // 4. Malformed waiter & lease entries (null, primitives, invalid expiresAt, dead PID) are purged while preserving valid live entries
    const futureIso = new Date(Date.now() + 600_000).toISOString();
    writeFileSync(
      store.waitersPath,
      JSON.stringify([
        null,
        42,
        'corrupt',
        {},
        { id: 'w-bogus-pool', pool: 'nope', project: 'bay9', holder: 'x', expiresAt: futureIso },
        { id: 'w-bad-exp', pool: 'gcp-cpu', project: 'bay9', holder: 'zombie', pid: null, expiresAt: 'not-a-date' },
        { id: 'w-dead-pid', pool: 'gcp-cpu', project: 'bay9', holder: 'dead', pid: 999_999_999, expiresAt: futureIso },
        { id: 'w-valid', pool: 'gcp-cpu', pinGroup: '10-15', project: 'bay9', holder: 'alive', tool: 'cli', pid: process.pid, queuedAt: futureIso, expiresAt: futureIso },
      ]),
      'utf8',
    );
    const liveWaiters = store.listWaiters();
    assert.equal(liveWaiters.length, 1);
    assert.equal(liveWaiters[0].id, 'w-valid');
    // Pruned cleanly on disk too
    const persistedWaiters = JSON.parse(readFileSync(store.waitersPath, 'utf8')) as Array<{ id: string }>;
    assert.deepEqual(persistedWaiters.map((w) => w.id), ['w-valid']);

    writeFileSync(
      store.leasesPath,
      JSON.stringify([
        null,
        'junk',
        { id: 'l-zombie', pool: 'local-build', project: 'bay9', holder: 'z', pid: null, expiresAt: 'invalid' },
        { id: 'l-dead', pool: 'local-build', project: 'bay9', holder: 'd', pid: 999_999_999, expiresAt: futureIso },
        { id: 'l-alive', pool: 'local-build', project: 'bay9', holder: 'a', tool: 'cli', pid: process.pid, acquiredAt: futureIso, expiresAt: futureIso },
      ]),
      'utf8',
    );
    const liveLeases = store.listLeases();
    assert.equal(liveLeases.length, 1);
    assert.equal(liveLeases[0].id, 'l-alive');

    // 5. isVpsCompatibleCommand & resolveGcpPinGroup edge cases
    assert.equal(isVpsCompatibleCommand('dotnet test Bay9.sln'), false);
    assert.equal(isVpsCompatibleCommand('godot4 --headless --quit'), false);
    assert.equal(isVpsCompatibleCommand('godot-mono --export-release'), false);
    assert.equal(isVpsCompatibleCommand('msbuild App.csproj'), false);
    assert.equal(isVpsCompatibleCommand('cat project.godot'), false);
    assert.equal(isVpsCompatibleCommand('npm run test'), true);
    assert.equal(isVpsCompatibleCommand('go test ./...'), true);
    assert.equal(isVpsCompatibleCommand('python3 -m pytest'), true);
    assert.equal(isVpsCompatibleCommand(''), true);

    assert.equal(resolveGcpPinGroup('  BRIELU ', store.getConfig()), '0-9');
    assert.equal(resolveGcpPinGroup('unknown-project', store.getConfig()), '10-15');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
