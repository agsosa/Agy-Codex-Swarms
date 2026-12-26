import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  defaultDiskHygieneTargets,
  formatDiskHygieneReport,
  scanDiskHygiene,
  type DiskHygieneReport,
} from '../src/server/disk-hygiene.js';

test('scanDiskHygiene measures sizes, sorts descending, separates safeToClean vs reviewFirst, skips missing dirs, and never modifies files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-disk-hygiene-'));
  const fakeHome = join(dir, 'home');
  const npmDir = join(fakeHome, '.npm');
  const goBuildDir = join(fakeHome, '.cache', 'go-build', 'nested');
  const hfHubDir = join(fakeHome, '.cache', 'huggingface', 'hub', 'models--demo');
  const pipDir = join(fakeHome, '.cache', 'pip');
  mkdirSync(npmDir, { recursive: true });
  mkdirSync(goBuildDir, { recursive: true });
  mkdirSync(hfHubDir, { recursive: true });
  mkdirSync(pipDir, { recursive: true });

  try {
    // Write deterministic file sizes:
    // - huggingface/hub (reviewFirst): 6.0 MB
    // - go-build (safeToClean): 4.0 MB
    // - npm (safeToClean): 2.0 MB
    // - pip (safeToClean): 0.5 MB
    const hfFile = join(hfHubDir, 'weights.bin');
    const goFile = join(goBuildDir, 'build.a');
    const npmFile = join(npmDir, 'tarball.tgz');
    const pipFile = join(pipDir, 'wheel.whl');
    writeFileSync(hfFile, Buffer.alloc(6_000_000, 1));
    writeFileSync(goFile, Buffer.alloc(4_000_000, 2));
    writeFileSync(npmFile, Buffer.alloc(2_000_000, 3));
    writeFileSync(pipFile, Buffer.alloc(500_000, 4));

    // Add a self-referential symlink inside npmDir to ensure JS walker never loops
    symlinkSync(npmDir, join(npmDir, 'self-loop'));

    const fixedNow = Date.parse('2026-12-26T22:50:00.000Z');
    const reportJs = scanDiskHygiene({
      homeDir: fakeHome,
      goalFreeGb: 400,
      diskStatsOverride: { freeGb: 165.4, totalGb: 1966.7 },
      measurementMode: 'js',
      nowMs: fixedNow,
    });

    assert.equal(reportJs.readOnly, true);
    assert.equal(reportJs.generatedAt, '2026-12-26T22:50:00.000Z');
    assert.equal(reportJs.freeGb, 165.4);
    assert.equal(reportJs.totalGb, 1966.7);
    assert.equal(reportJs.goalFreeGb, 400);
    assert.equal(reportJs.deficitGb, 234.6);

    // Only the 4 existing cache roots are reported (6 missing targets skipped cleanly)
    assert.equal(reportJs.candidates.length, 4);
    assert.deepEqual(
      reportJs.candidates.map((c) => c.id),
      ['huggingface-hub', 'go-build-cache', 'npm-cache', 'pip-cache'],
    );

    // Exact JS byte sizes & MB conversions
    assert.equal(reportJs.candidates[0].sizeBytes, 6_000_000);
    assert.equal(reportJs.candidates[0].sizeMb, 6);
    assert.equal(reportJs.candidates[0].safeToClean, false);
    assert.equal(reportJs.candidates[0].reviewFirst, true);
    assert.equal(reportJs.candidates[0].suggestedCommand, 'huggingface-cli delete-cache');

    assert.equal(reportJs.candidates[1].sizeBytes, 4_000_000);
    assert.equal(reportJs.candidates[1].sizeMb, 4);
    assert.equal(reportJs.candidates[1].safeToClean, true);
    assert.equal(reportJs.candidates[1].reviewFirst, false);
    assert.equal(reportJs.candidates[1].suggestedCommand, 'go clean -cache');

    assert.equal(reportJs.candidates[2].sizeBytes, 2_000_000);
    assert.equal(reportJs.candidates[3].sizeBytes, 500_000);

    // Reclaimable (safe) = 6.5 MB -> 0.01 GB; Reviewable = 6.0 MB -> 0.01 GB
    assert.equal(reportJs.totalReclaimableGb, 0.01);
    assert.equal(reportJs.totalReviewableGb, 0.01);

    // Default auto mode (uses `du -sk` on POSIX) also orders identically and reports positive sizes
    const reportAuto = scanDiskHygiene({
      homeDir: fakeHome,
      goalFreeGb: 400,
      diskStatsOverride: { freeGb: 165.4, totalGb: 1966.7 },
      measurementMode: 'auto',
      nowMs: fixedNow,
    });
    assert.deepEqual(
      reportAuto.candidates.map((c) => c.id),
      ['huggingface-hub', 'go-build-cache', 'npm-cache', 'pip-cache'],
    );
    assert.ok(reportAuto.candidates[0].sizeMb >= 5.5);

    // Strictly read-only: every file still exists with exact original byte length
    assert.equal(existsSync(hfFile), true);
    assert.equal(readFileSync(hfFile).length, 6_000_000);
    assert.equal(readFileSync(goFile).length, 4_000_000);
    assert.equal(readFileSync(npmFile).length, 2_000_000);
    assert.equal(readFileSync(pipFile).length, 500_000);

    // Formatted human report includes header, deficit, safe/review badges, and read-only note
    const formatted = formatDiskHygieneReport(reportJs);
    assert.ok(formatted.includes('Disk Hygiene Audit [READ-ONLY]'));
    assert.ok(formatted.includes('Deficit: 234.6 GB below goal'));
    assert.ok(formatted.includes('[SAFE]'));
    assert.ok(formatted.includes('[REVIEW]'));
    assert.ok(formatted.includes('go clean -cache'));
    assert.ok(formatted.includes('huggingface-cli delete-cache'));
    assert.ok(formatted.includes('zero files were modified or deleted'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanDiskHygiene handles zero deficit, empty/missing dirs, custom targets, and bounded entry caps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-disk-hygiene-edges-'));
  const emptyHome = join(dir, 'empty-home');
  const cappedDir = join(dir, 'many-files');
  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(cappedDir, { recursive: true });

  try {
    // 1. Default target catalog covers all expected developer cache roots with safe/review flags
    const defaults = defaultDiskHygieneTargets(emptyHome);
    const byId = new Map(defaults.map((t) => [t.id, t]));
    for (const safeId of [
      'npm-cache',
      'pip-cache',
      'uv-cache',
      'go-build-cache',
      'typescript-cache',
      'esbuild-cache',
      'yarn-cache',
      'pnpm-store',
    ]) {
      assert.equal(byId.get(safeId)?.safeToClean, true, `${safeId} should be safeToClean`);
      assert.equal(byId.get(safeId)?.reviewFirst, false, `${safeId} should not be reviewFirst`);
    }
    assert.equal(byId.get('huggingface-hub')?.safeToClean, false);
    assert.equal(byId.get('huggingface-hub')?.reviewFirst, true);
    assert.equal(byId.get('ms-playwright')?.safeToClean, false);
    assert.equal(byId.get('ms-playwright')?.reviewFirst, true);

    // 2. Free space above goal yields deficitGb === 0 and empty candidates cleanly
    const metReport = scanDiskHygiene({
      homeDir: emptyHome,
      goalFreeGb: 400,
      diskStatsOverride: { freeGb: 525.3, totalGb: 1000 },
    });
    assert.equal(metReport.deficitGb, 0);
    assert.equal(metReport.candidates.length, 0);
    assert.equal(metReport.totalReclaimableGb, 0);
    assert.equal(metReport.totalReviewableGb, 0);
    assert.ok(formatDiskHygieneReport(metReport).includes('0 GB (goal met)'));
    assert.ok(formatDiskHygieneReport(metReport).includes('Candidates (0)'));

    // 3. Bounded JS walker enforces maxEntriesPerTarget and marks truncated=true cleanly
    for (let i = 0; i < 120; i++) {
      writeFileSync(join(cappedDir, `f-${i}.bin`), Buffer.alloc(1024));
    }
    const cappedReport = scanDiskHygiene({
      homeDir: emptyHome,
      diskStatsOverride: { freeGb: 300, totalGb: 1000 },
      measurementMode: 'js',
      maxEntriesPerTarget: 100,
      targets: [
        {
          id: 'custom-cache',
          label: 'Custom cache',
          path: cappedDir,
          category: 'build-cache',
          safeToClean: true,
          reviewFirst: false,
          suggestedCommand: 'echo clean',
        },
        {
          id: 'missing-cache',
          label: 'Missing cache',
          path: join(dir, 'does-not-exist'),
          category: 'build-cache',
          safeToClean: true,
          reviewFirst: false,
          suggestedCommand: 'echo noop',
        },
      ],
    });
    assert.equal(cappedReport.candidates.length, 1);
    assert.equal(cappedReport.candidates[0].id, 'custom-cache');
    assert.equal(cappedReport.candidates[0].truncated, true);
    assert.ok(cappedReport.candidates[0].sizeBytes > 0);
    assert.ok(formatDiskHygieneReport(cappedReport).includes('>='));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cc-lease disk-audit [--json] honors compute.json diskGoalFreeGb and outputs read-only audit end-to-end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cc-lease-disk-audit-'));
  const fakeHome = join(dir, 'home');
  const dataDir = join(dir, 'data');
  const esbuildCache = join(fakeHome, '.cache', 'esbuild');
  const playwrightCache = join(fakeHome, '.cache', 'ms-playwright');
  mkdirSync(esbuildCache, { recursive: true });
  mkdirSync(playwrightCache, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  try {
    writeFileSync(join(esbuildCache, 'bin'), Buffer.alloc(1_500_000, 7));
    writeFileSync(join(playwrightCache, 'chromium.bin'), Buffer.alloc(3_500_000, 9));
    writeFileSync(
      join(dataDir, 'compute.json'),
      JSON.stringify({ schemaVersion: '1.0.0', localPc: { diskGoalFreeGb: 450 } }, null, 2),
      'utf8',
    );

    const cliPath = join(process.cwd(), 'src', 'server', 'cc-lease-cli.ts');
    const env = {
      ...process.env,
      HOME: fakeHome,
      AGY_CODEX_SWARMS_DATA_DIR: dataDir,
    };

    const jsonOut = execFileSync(process.execPath, ['--import', 'tsx', cliPath, 'disk-audit', '--json'], {
      encoding: 'utf8',
      env,
      timeout: 15_000,
    });
    const parsed = JSON.parse(jsonOut) as DiskHygieneReport;
    assert.equal(parsed.readOnly, true);
    assert.equal(parsed.goalFreeGb, 450);
    assert.equal(parsed.homeDir, fakeHome);
    assert.deepEqual(
      parsed.candidates.map((c) => c.id),
      ['ms-playwright', 'esbuild-cache'],
    );
    assert.equal(parsed.candidates[0].reviewFirst, true);
    assert.equal(parsed.candidates[1].safeToClean, true);

    const textOut = execFileSync(process.execPath, ['--import', 'tsx', cliPath, 'disk-audit'], {
      encoding: 'utf8',
      env,
      timeout: 15_000,
    });
    assert.ok(textOut.includes('Disk Hygiene Audit [READ-ONLY]'));
    assert.ok(textOut.includes('Goal: 450.0 GB'));
    assert.ok(textOut.includes('Playwright browser binaries'));
    assert.ok(textOut.includes('esbuild cache'));

    // Still untouched on disk
    assert.equal(readFileSync(join(esbuildCache, 'bin')).length, 1_500_000);
    assert.equal(readFileSync(join(playwrightCache, 'chromium.bin')).length, 3_500_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
