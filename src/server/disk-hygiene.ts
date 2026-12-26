import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_COMPUTE_CONFIG } from './compute-store.js';

export type DiskHygieneCategory = 'package-cache' | 'build-cache' | 'browser-cache' | 'model-cache';

export interface DiskHygieneTarget {
  id: string;
  label: string;
  path: string;
  category: DiskHygieneCategory;
  safeToClean: boolean;
  reviewFirst: boolean;
  suggestedCommand: string;
  note?: string;
}

export interface DiskHygieneCandidate {
  id: string;
  label: string;
  path: string;
  category: DiskHygieneCategory;
  sizeBytes: number;
  sizeMb: number;
  sizeGb: number;
  safeToClean: boolean;
  reviewFirst: boolean;
  suggestedCommand: string;
  truncated: boolean;
  note?: string;
}

export interface DiskHygieneReport {
  generatedAt: string;
  readOnly: true;
  homeDir: string;
  freeGb: number;
  totalGb: number;
  goalFreeGb: number;
  deficitGb: number;
  totalReclaimableGb: number;
  totalReviewableGb: number;
  candidates: DiskHygieneCandidate[];
}

export interface ScanDiskHygieneOptions {
  homeDir?: string;
  goalFreeGb?: number;
  targets?: DiskHygieneTarget[];
  perTargetTimeoutMs?: number;
  maxEntriesPerTarget?: number;
  measurementMode?: 'auto' | 'js' | 'du';
  diskStatsOverride?: { freeGb: number; totalGb: number };
  nowMs?: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function defaultDiskHygieneTargets(homeDir = homedir()): DiskHygieneTarget[] {
  const cacheDir = join(homeDir, '.cache');
  return [
    {
      id: 'npm-cache',
      label: 'npm cache',
      path: join(homeDir, '.npm'),
      category: 'package-cache',
      safeToClean: true,
      reviewFirst: false,
      suggestedCommand: 'npm cache clean --force',
      note: 'Regenerable npm tarball cache.',
    },
    {
      id: 'pip-cache',
      label: 'pip cache',
      path: join(cacheDir, 'pip'),
      category: 'package-cache',
      safeToClean: true,
      reviewFirst: false,
      suggestedCommand: 'pip cache purge',
      note: 'Regenerable Python wheel & HTTP cache.',
    },
    {
      id: 'uv-cache',
      label: 'uv cache',
      path: join(cacheDir, 'uv'),
      category: 'package-cache',
      safeToClean: true,
      reviewFirst: false,
      suggestedCommand: 'uv cache clean',
      note: 'Regenerable uv Python package cache.',
    },
    {
      id: 'go-build-cache',
      label: 'Go build cache',
      path: join(cacheDir, 'go-build'),
      category: 'build-cache',
      safeToClean: true,
      reviewFirst: false,
      suggestedCommand: 'go clean -cache',
      note: 'Regenerable Go compilation cache.',
    },
    {
      id: 'typescript-cache',
      label: 'TypeScript cache',
      path: join(cacheDir, 'typescript'),
      category: 'build-cache',
      safeToClean: true,
      reviewFirst: false,
      suggestedCommand: 'rm -rf ~/.cache/typescript',
      note: 'Regenerable TypeScript ATA/type acquisition cache.',
    },
    {
      id: 'esbuild-cache',
      label: 'esbuild cache',
      path: join(cacheDir, 'esbuild'),
      category: 'build-cache',
      safeToClean: true,
      reviewFirst: false,
      suggestedCommand: 'rm -rf ~/.cache/esbuild',
      note: 'Regenerable esbuild cache.',
    },
    {
      id: 'yarn-cache',
      label: 'Yarn cache',
      path: join(cacheDir, 'yarn'),
      category: 'package-cache',
      safeToClean: true,
      reviewFirst: false,
      suggestedCommand: 'yarn cache clean',
      note: 'Regenerable Yarn package cache.',
    },
    {
      id: 'pnpm-store',
      label: 'pnpm content store',
      path: join(homeDir, '.pnpm-store'),
      category: 'package-cache',
      safeToClean: true,
      reviewFirst: false,
      suggestedCommand: 'pnpm store prune',
      note: 'Prunes unreferenced packages from the global pnpm store.',
    },
    {
      id: 'ms-playwright',
      label: 'Playwright browser binaries',
      path: join(cacheDir, 'ms-playwright'),
      category: 'browser-cache',
      safeToClean: false,
      reviewFirst: true,
      suggestedCommand: 'npx playwright uninstall --all',
      note: 'Large browser binaries; review active E2E/QA jobs before removing (re-downloaded via npx playwright install).',
    },
    {
      id: 'huggingface-hub',
      label: 'HuggingFace model hub cache',
      path: join(cacheDir, 'huggingface', 'hub'),
      category: 'model-cache',
      safeToClean: false,
      reviewFirst: true,
      suggestedCommand: 'huggingface-cli delete-cache',
      note: 'Large downloaded ML weights; review interactively so active local models are not re-downloaded.',
    },
  ];
}

function measureDirBytesJs(
  rootPath: string,
  opts: { maxEntries: number; timeoutMs: number },
): { sizeBytes: number; truncated: boolean } {
  const deadline = Date.now() + Math.max(50, opts.timeoutMs);
  const stack: string[] = [rootPath];
  let sizeBytes = 0;
  let visited = 0;
  let truncated = false;

  while (stack.length > 0) {
    if (visited >= opts.maxEntries || Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const current = stack.pop()!;
    let st;
    try {
      st = lstatSync(current);
    } catch {
      continue;
    }
    visited += 1;
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      sizeBytes += st.size;
      continue;
    }
    if (st.isDirectory()) {
      let names: string[];
      try {
        names = readdirSync(current);
      } catch {
        continue;
      }
      for (const name of names) {
        stack.push(join(current, name));
      }
    }
  }

  return { sizeBytes, truncated };
}

function measureDirBytesDu(
  targetPath: string,
  timeoutMs: number,
): { ok: true; sizeBytes: number; truncated: boolean } | { ok: false; timedOut: boolean } {
  if (process.platform === 'win32') return { ok: false, timedOut: false };
  try {
    const out = execFileSync('du', ['-sk', targetPath], {
      encoding: 'utf8',
      timeout: Math.max(100, timeoutMs),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const m = /^\s*(\d+)\s/.exec(out);
    if (!m) return { ok: false, timedOut: false };
    return { ok: true, sizeBytes: Number(m[1]) * 1024, truncated: false };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string | Buffer; killed?: boolean };
    const stdoutText = typeof e.stdout === 'string' ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString('utf8') : '';
    const m = /^\s*(\d+)\s/.exec(stdoutText);
    const timedOut = e.code === 'ETIMEDOUT' || Boolean(e.killed);
    if (m) {
      return { ok: true, sizeBytes: Number(m[1]) * 1024, truncated: timedOut };
    }
    return { ok: false, timedOut };
  }
}

function measureTargetSize(
  targetPath: string,
  opts: { mode: 'auto' | 'js' | 'du'; timeoutMs: number; maxEntries: number },
): { sizeBytes: number; truncated: boolean } {
  if (opts.mode === 'js') {
    return measureDirBytesJs(targetPath, { maxEntries: opts.maxEntries, timeoutMs: opts.timeoutMs });
  }
  const duRes = measureDirBytesDu(targetPath, opts.timeoutMs);
  if (duRes.ok) {
    return { sizeBytes: duRes.sizeBytes, truncated: duRes.truncated };
  }
  const fallbackBudgetMs = duRes.timedOut ? Math.min(500, opts.timeoutMs) : opts.timeoutMs;
  const fallbackMaxEntries = duRes.timedOut ? Math.min(5000, opts.maxEntries) : opts.maxEntries;
  const jsRes = measureDirBytesJs(targetPath, { maxEntries: fallbackMaxEntries, timeoutMs: fallbackBudgetMs });
  return {
    sizeBytes: jsRes.sizeBytes,
    truncated: jsRes.truncated || duRes.timedOut,
  };
}

function readDiskSpaceGb(homeDir: string): { freeGb: number; totalGb: number } {
  try {
    const fsStat = statfsSync(homeDir);
    const totalGb = round1((fsStat.blocks * fsStat.bsize) / 1e9);
    const freeGb = round1((fsStat.bavail * fsStat.bsize) / 1e9);
    return { freeGb, totalGb };
  } catch {
    return { freeGb: 0, totalGb: 0 };
  }
}

/**
 * Strictly READ-ONLY disk hygiene planner.
 * Never deletes, modifies, creates, or touches any files or directories.
 */
export function scanDiskHygiene(opts?: ScanDiskHygieneOptions): DiskHygieneReport {
  const homeDir = opts?.homeDir ?? homedir();
  const nowMs = opts?.nowMs ?? Date.now();
  const goalFreeGb =
    typeof opts?.goalFreeGb === 'number' && Number.isFinite(opts.goalFreeGb) && opts.goalFreeGb > 0
      ? round1(opts.goalFreeGb)
      : DEFAULT_COMPUTE_CONFIG.localPc.diskGoalFreeGb;
  const perTargetTimeoutMs = Math.max(50, opts?.perTargetTimeoutMs ?? 2500);
  const maxEntriesPerTarget = Math.max(100, opts?.maxEntriesPerTarget ?? 25_000);
  const mode = opts?.measurementMode ?? 'auto';

  const disk = opts?.diskStatsOverride
    ? { freeGb: round1(opts.diskStatsOverride.freeGb), totalGb: round1(opts.diskStatsOverride.totalGb) }
    : readDiskSpaceGb(homeDir);
  const deficitGb = Math.max(0, round1(goalFreeGb - disk.freeGb));

  const targets = opts?.targets ?? defaultDiskHygieneTargets(homeDir);
  const candidates: DiskHygieneCandidate[] = [];
  let safeBytes = 0;
  let reviewBytes = 0;

  for (const target of targets) {
    if (!target.path || !existsSync(target.path)) continue;
    const { sizeBytes, truncated } = measureTargetSize(target.path, {
      mode,
      timeoutMs: perTargetTimeoutMs,
      maxEntries: maxEntriesPerTarget,
    });
    const sizeMb = round2(sizeBytes / 1e6);
    const sizeGb = round2(sizeBytes / 1e9);
    const safeToClean = Boolean(target.safeToClean) && !target.reviewFirst;
    const reviewFirst = Boolean(target.reviewFirst) || !safeToClean;

    if (safeToClean) safeBytes += sizeBytes;
    else if (reviewFirst) reviewBytes += sizeBytes;

    candidates.push({
      id: target.id,
      label: target.label,
      path: target.path,
      category: target.category,
      sizeBytes,
      sizeMb,
      sizeGb,
      safeToClean,
      reviewFirst,
      suggestedCommand: target.suggestedCommand,
      truncated,
      ...(target.note ? { note: target.note } : {}),
    });
  }

  candidates.sort((a, b) => {
    if (b.sizeMb !== a.sizeMb) return b.sizeMb - a.sizeMb;
    if (b.sizeBytes !== a.sizeBytes) return b.sizeBytes - a.sizeBytes;
    return a.id.localeCompare(b.id);
  });

  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    homeDir,
    freeGb: disk.freeGb,
    totalGb: disk.totalGb,
    goalFreeGb,
    deficitGb,
    totalReclaimableGb: round2(safeBytes / 1e9),
    totalReviewableGb: round2(reviewBytes / 1e9),
    candidates,
  };
}

function formatSizeHuman(c: Pick<DiskHygieneCandidate, 'sizeMb' | 'sizeGb' | 'truncated'>): string {
  const approx = c.truncated ? '>=' : '';
  if (c.sizeGb >= 1) return `${approx}${c.sizeGb.toFixed(2)} GB`;
  return `${approx}${c.sizeMb.toFixed(2)} MB`;
}

export function formatDiskHygieneReport(report: DiskHygieneReport): string {
  const deficitStr =
    report.deficitGb > 0 ? `${report.deficitGb.toFixed(1)} GB below goal` : '0 GB (goal met)';
  const lines: string[] = [
    `Disk Hygiene Audit [READ-ONLY] (${report.generatedAt})`,
    `Disk: ${report.freeGb.toFixed(1)} GB free / ${report.totalGb.toFixed(1)} GB total | Goal: ${report.goalFreeGb.toFixed(1)} GB | Deficit: ${deficitStr}`,
    `Reclaimable (safe): ${report.totalReclaimableGb.toFixed(2)} GB | Review first: ${report.totalReviewableGb.toFixed(2)} GB`,
  ];

  if (report.candidates.length === 0) {
    lines.push('Candidates (0): No configured regenerable cache directories found on disk.');
  } else {
    lines.push(`Candidates (${report.candidates.length}, ranked by size):`);
    for (const c of report.candidates) {
      const badge = c.safeToClean ? '[SAFE]  ' : '[REVIEW]';
      const sizeText = formatSizeHuman(c).padStart(11);
      lines.push(`  ${badge} ${sizeText}  ${c.label} (${c.path})`);
      lines.push(`             Suggested: ${c.suggestedCommand}`);
      if (c.note) {
        lines.push(`             Note: ${c.note}`);
      }
    }
  }

  lines.push('Read-only planner: zero files were modified or deleted.');
  return lines.join('\n');
}
