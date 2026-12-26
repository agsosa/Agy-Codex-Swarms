#!/usr/bin/env node
/**
 * Unified Compute Runner (`cc-run`) — Phase 2 of Global Compute Broker.
 * Reads `compute.json` + live PC/Cloud telemetry, acquires a cross-tool global lease,
 * and dispatches cleanly to:
 *   - Google Cloud CPU (`~/.cache/brielu-v3/remoto.sh` for brielu, `~/.local/bin/remote-run` for others)
 *   - Google Cloud GPU L4 (`~/.local/bin/remote-run --placa`)
 *   - Carbon VPS (`~/.local/bin/remote-run --vps`)
 *   - Local PC bounded inside a systemd-run user cgroup (`CPUQuota`, `MemoryMax`, `MemorySwapMax=0`, `OOMPolicy=continue`)
 *
 * Usage:
 *   cc-run <project> <light|heavy-cpu|heavy-gpu|auto> [options] -- <cmd...>
 *   cc-run <project> <light|heavy-cpu|heavy-gpu|auto> [options] <repo> '<cmd>'
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredDataDir, defaultDataDir } from './data-paths.js';
import {
  buildComputeDoctorReport,
  formatBurnSummaryLine,
  type ComputeBurnAnalytics,
  type ComputeDoctorFinding,
  type ComputeDoctorReport,
} from './compute-analytics.js';
import {
  ComputeStore,
  isVpsCompatibleCommand,
  type CloudBudgetGuardStatus,
  type ComputeConfig,
  type ComputeProfile,
  type ComputeSnapshot,
  type ComputeTarget,
  type LeasePoolName,
  type RouteRecommendation,
} from './compute-store.js';

export interface CcRunParsedArgs {
  project: string;
  profile: ComputeProfile;
  repo: string;
  traer: string[];
  holder: string;
  tool: string;
  ttlSeconds: number;
  waitSeconds: number;
  dryRun: boolean;
  asJson: boolean;
  allowLocalFallback: boolean;
  forceTarget?: Exclude<ComputeTarget, 'auto'>;
  /** Command tokens when invoked after `--`, OR single shell command string when invoked as `<repo> '<cmd>'`. */
  commandArgs: string[];
  shellCommand: string;
}

export interface CcRunExecutionPlan {
  project: string;
  profile: ComputeProfile;
  target: Exclude<ComputeTarget, 'auto'>;
  pool: LeasePoolName;
  repo: string;
  traer: string[];
  bin: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  cgroup: {
    enabled: boolean;
    cpuQuotaPct: number;
    memoryMaxGb: number;
    swapMax: 0;
  } | null;
  warnings: string[];
  reason: string;
}

export interface CcRunDryRunJsonPayload extends CcRunExecutionPlan {
  budgetGuard: CloudBudgetGuardStatus;
  analytics: ComputeBurnAnalytics;
  doctor: {
    health: ComputeDoctorReport['health'];
    findings: ComputeDoctorFinding[];
  };
}

const PREFLIGHT_CLOUD_DOCTOR_CODES = new Set([
  'IDLE_GPU_VM_BURNING',
  'BUDGET_HARD_STOP_HIT',
  'PROMO_RUNWAY_RISK',
]);

export function buildDryRunJsonPayload(
  plan: CcRunExecutionPlan,
  snapshot: ComputeSnapshot,
  report: ComputeDoctorReport = buildComputeDoctorReport(snapshot),
): CcRunDryRunJsonPayload {
  return {
    ...plan,
    budgetGuard: snapshot.budgetGuard,
    analytics: snapshot.analytics,
    doctor: {
      health: report.health,
      findings: report.findings
        .filter((f) => f.severity === 'critical' || f.severity === 'warn')
        .slice(0, 5),
    },
  };
}

export function selectPreflightDoctorWarnings(report: ComputeDoctorReport): string[] {
  const relevant = report.findings.filter(
    (f) =>
      (f.severity === 'critical' || f.severity === 'warn') &&
      PREFLIGHT_CLOUD_DOCTOR_CODES.has(f.code),
  );
  if (relevant.length === 0) return [];
  const summary = relevant
    .map((f) => `[${f.severity.toUpperCase()}] ${f.code}: ${f.detail}`)
    .join(' | ');
  return [`cc-run doctor (${report.health.toUpperCase()}): ${summary}`];
}

export function signalExitCode(sig: NodeJS.Signals): number {
  if (sig === 'SIGINT') return 130;
  if (sig === 'SIGTERM') return 143;
  return 128;
}

export interface SignalTarget {
  on(event: 'SIGINT' | 'SIGTERM' | 'exit', listener: (...args: unknown[]) => void): unknown;
  once(event: 'SIGINT' | 'SIGTERM' | 'exit', listener: (...args: unknown[]) => void): unknown;
  off(event: 'SIGINT' | 'SIGTERM' | 'exit', listener: (...args: unknown[]) => void): unknown;
}

export interface SignalCleanupGuard {
  setWaiterId(id: string | null): void;
  setLeaseId(id: string | null): void;
  onSignal(cb: ((sig: NodeJS.Signals) => void) | null): void;
  getSignal(): NodeJS.Signals | null;
  cleanupWaiter(): boolean;
  cleanupLease(): boolean;
  cleanupResources(): { waiterRemoved: boolean; leaseReleased: boolean };
  dispose(cleanup?: boolean): void;
}

export function createSignalCleanupGuard(
  store: Pick<ComputeStore, 'unregisterWaiter' | 'releaseLease'>,
  target: SignalTarget = process as unknown as SignalTarget,
): SignalCleanupGuard {
  let waiterId: string | null = null;
  let leaseId: string | null = null;
  let signalCb: ((sig: NodeJS.Signals) => void) | null = null;
  let receivedSignal: NodeJS.Signals | null = null;
  let disposed = false;

  const cleanupWaiter = (): boolean => {
    if (!waiterId) return false;
    const id = waiterId;
    waiterId = null;
    try {
      return store.unregisterWaiter(id).removed;
    } catch {
      return false;
    }
  };

  const cleanupLease = (): boolean => {
    if (!leaseId) return false;
    const id = leaseId;
    leaseId = null;
    try {
      return store.releaseLease(id).released;
    } catch {
      return false;
    }
  };

  const cleanupResources = () => ({
    waiterRemoved: cleanupWaiter(),
    leaseReleased: cleanupLease(),
  });

  const handleSignal = (sig: NodeJS.Signals) => {
    const firstSignal = receivedSignal === null;
    receivedSignal = sig;
    cleanupWaiter();
    if (signalCb) {
      try {
        signalCb(sig);
      } catch {
        // ignore callback errors during teardown
      }
      if (!firstSignal) {
        cleanupLease();
      }
    } else {
      cleanupLease();
    }
  };

  const onSigInt = () => handleSignal('SIGINT');
  const onSigTerm = () => handleSignal('SIGTERM');
  const onExit = () => {
    cleanupResources();
  };

  target.on('SIGINT', onSigInt);
  target.on('SIGTERM', onSigTerm);
  target.once('exit', onExit);

  return {
    setWaiterId(id) {
      waiterId = id;
    },
    setLeaseId(id) {
      leaseId = id;
    },
    onSignal(cb) {
      signalCb = cb;
    },
    getSignal() {
      return receivedSignal;
    },
    cleanupWaiter,
    cleanupLease,
    cleanupResources,
    dispose(cleanup = true) {
      if (disposed) return;
      disposed = true;
      target.off('SIGINT', onSigInt);
      target.off('SIGTERM', onSigTerm);
      target.off('exit', onExit);
      if (cleanup) cleanupResources();
    },
  };
}

export class CcRunArgError extends Error {
  readonly exitCode = 2;
  readonly showUsage: boolean;

  constructor(message: string, showUsage = false) {
    super(message);
    this.name = 'CcRunArgError';
    this.showUsage = showUsage;
  }
}

const VALID_PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function validateProjectSlug(raw: string): string {
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (!normalized || CONTROL_CHAR_RE.test(normalized) || !VALID_PROJECT_SLUG_RE.test(normalized)) {
    throw new CcRunArgError(
      `cc-run: invalid project slug "${raw}". Use lowercase alphanumeric characters, hyphens, or underscores (e.g. bay9, brielu, mmorpg-assets-3d).`,
    );
  }
  return normalized;
}

/**
 * Strictly validate `--traer <relpath>` to prevent path traversal, absolute path escapes,
 * null/control byte injection, and leading `-` CLI option injection into `remote-run`/`rsync`.
 */
export function validateTraerRelPath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new CcRunArgError('cc-run: invalid --traer path: must be a non-empty relative path.');
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new CcRunArgError('cc-run: invalid --traer path: control characters and null bytes are not allowed.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CcRunArgError('cc-run: invalid --traer path: cannot be empty.');
  }
  if (trimmed.startsWith('-')) {
    throw new CcRunArgError(`cc-run: invalid --traer path "${trimmed}": leading "-" is not allowed (option injection).`);
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    throw new CcRunArgError(`cc-run: invalid --traer path "${trimmed}": absolute paths are not allowed.`);
  }
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new CcRunArgError(`cc-run: invalid --traer path "${trimmed}": home-relative paths are not allowed.`);
  }
  if (trimmed.includes('\\')) {
    throw new CcRunArgError(`cc-run: invalid --traer path "${trimmed}": backslashes are not allowed; use POSIX "/" relative paths.`);
  }

  const withoutTrailingSlash = trimmed.replace(/\/+$/, '');
  if (!withoutTrailingSlash) {
    throw new CcRunArgError(`cc-run: invalid --traer path "${trimmed}": must be a non-empty relative path.`);
  }

  const rawSegments = withoutTrailingSlash.split('/');
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '..') {
      throw new CcRunArgError(`cc-run: invalid --traer path "${trimmed}": path traversal ("..") is not allowed.`);
    }
    if (seg === '' || seg === '.') continue;
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new CcRunArgError(`cc-run: invalid --traer path "${trimmed}": must target a relative subpath, not "." or empty.`);
  }
  return cleanSegments.join('/');
}

export function shellQuote(arg: string): string {
  if (arg.includes('\0')) {
    throw new CcRunArgError('cc-run: command arguments cannot contain null bytes.');
  }
  if (arg.length === 0) return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

export function buildShellCommand(args: string[]): string {
  if (args.length === 0) return '';
  if (args.length === 1) {
    if (args[0].includes('\0')) {
      throw new CcRunArgError('cc-run: command arguments cannot contain null bytes.');
    }
    return args[0].length === 0 ? "''" : args[0];
  }
  return args.map(shellQuote).join(' ');
}

function hasUserSystemdBus(): boolean {
  if (process.platform !== 'linux') return false;
  if (!existsSync('/usr/bin/systemd-run')) return false;
  try {
    execFileSync('/usr/bin/systemd-run', ['--user', '--scope', '--quiet', '--collect', '/usr/bin/true'], {
      stdio: 'ignore',
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}

export function buildExecutionPlan(opts: {
  parsed: CcRunParsedArgs;
  recommendation: RouteRecommendation;
  config: ComputeConfig;
  homeDir?: string;
  systemdAvailable?: boolean;
  targetOverride?: Exclude<ComputeTarget, 'auto'>;
  poolOverride?: LeasePoolName;
}): CcRunExecutionPlan {
  const { parsed, recommendation, config } = opts;
  const home = opts.homeDir ?? homedir();
  const target = opts.targetOverride ?? parsed.forceTarget ?? recommendation.target;
  const pool: LeasePoolName =
    opts.poolOverride ??
    (target === 'gcp-gpu'
      ? 'gcp-gpu'
      : target === 'gcp-cpu'
        ? 'gcp-cpu'
        : target === 'vps'
          ? 'vps'
          : parsed.profile === 'heavy-gpu'
            ? 'local-gpu'
            : 'local-build');

  const proj = config.projects.find((p) => p.id === parsed.project);
  const warnings = [...recommendation.warnings];
  const validatedTraer = parsed.traer.map(validateTraerRelPath);
  const traerFlags = validatedTraer.flatMap((r) => ['--traer', r]);
  const remoteRunBin = join(home, '.local', 'bin', 'remote-run');
  const brieluRemotoBin = join(home, '.cache', 'brielu-v3', 'remoto.sh');

  if (target === 'gcp-gpu') {
    if (validatedTraer.length === 0) {
      warnings.push(
        'GPU L4 sin --traer: acordate de pasar --traer <ruta> o guardar resultados antes de apagar/cambiar la máquina.',
      );
    }
    return {
      project: parsed.project,
      profile: parsed.profile,
      target,
      pool,
      repo: parsed.repo,
      traer: validatedTraer,
      bin: remoteRunBin,
      args: ['--placa', ...traerFlags, parsed.repo, parsed.shellCommand],
      cwd: parsed.repo,
      cgroup: null,
      warnings,
      reason: recommendation.reason,
    };
  }

  if (target === 'gcp-cpu') {
    const useBrielu = parsed.project === 'brielu' && existsSync(brieluRemotoBin);
    return {
      project: parsed.project,
      profile: parsed.profile,
      target,
      pool,
      repo: parsed.repo,
      traer: validatedTraer,
      bin: useBrielu ? brieluRemotoBin : remoteRunBin,
      args: [...traerFlags, parsed.repo, parsed.shellCommand],
      cwd: parsed.repo,
      cgroup: null,
      warnings,
      reason: recommendation.reason,
    };
  }

  if (target === 'vps') {
    if (!isVpsCompatibleCommand(parsed.shellCommand)) {
      warnings.push(
        'Carbon VPS solo incluye Node, Go y Python (sin .NET ni Godot); verificá si este comando necesita gcp-cpu o local.',
      );
    }
    return {
      project: parsed.project,
      profile: parsed.profile,
      target,
      pool,
      repo: parsed.repo,
      traer: validatedTraer,
      bin: remoteRunBin,
      args: ['--vps', ...traerFlags, parsed.repo, parsed.shellCommand],
      cwd: parsed.repo,
      env: { SIN_GOOGLE: '1' },
      cgroup: null,
      warnings,
      reason: recommendation.reason,
    };
  }

  // Local execution bounded inside systemd-run user cgroup (or nice -n 10 fallback)
  const cpuQuotaPct = proj?.localMaxCpuPct ?? 400;
  const memoryMaxGb = proj?.localMaxRamGb ?? 6;
  const useSystemd = opts.systemdAvailable ?? hasUserSystemdBus();
  const innerCmd =
    parsed.commandArgs.length > 1
      ? parsed.commandArgs
      : ['/bin/bash', '-lc', parsed.shellCommand];

  if (useSystemd) {
    return {
      project: parsed.project,
      profile: parsed.profile,
      target: 'local',
      pool,
      repo: parsed.repo,
      traer: validatedTraer,
      bin: '/usr/bin/systemd-run',
      args: [
        '--user',
        '--scope',
        '--quiet',
        '--collect',
        '-p',
        `CPUQuota=${cpuQuotaPct}%`,
        '-p',
        `MemoryMax=${memoryMaxGb}G`,
        '-p',
        'MemorySwapMax=0',
        '-p',
        'OOMPolicy=continue',
        '--working-directory',
        parsed.repo,
        '--',
        ...innerCmd,
      ],
      cwd: parsed.repo,
      cgroup: { enabled: true, cpuQuotaPct, memoryMaxGb, swapMax: 0 },
      warnings,
      reason: recommendation.reason,
    };
  }

  warnings.push('Sin bus systemd --user disponible: usando fallback nice -n 10 sin límite duro de cgroup.');
  return {
    project: parsed.project,
    profile: parsed.profile,
    target: 'local',
    pool,
    repo: parsed.repo,
    traer: validatedTraer,
    bin: '/usr/bin/nice',
    args: ['-n', '10', ...innerCmd],
    cwd: parsed.repo,
    cgroup: { enabled: false, cpuQuotaPct, memoryMaxGb, swapMax: 0 },
    warnings,
    reason: recommendation.reason,
  };
}

const USAGE_TEXT = [
  'cc-run — Unified Compute Runner (PC cgroups + Google Cloud CPU/GPU + Carbon VPS)',
  'Usage:',
  '  cc-run <project> <light|heavy-cpu|heavy-gpu|auto> [options] -- <cmd...>',
  "  cc-run <project> <light|heavy-cpu|heavy-gpu|auto> [options] <repo> '<cmd>'",
  '',
  'Options:',
  '  --repo <dir>             Repository / working directory (default: current directory)',
  '  --traer <relpath>        Bring back output path from remote cloud VM (repeatable)',
  '  --target <target>        Override target (gcp-cpu|gcp-gpu|vps|local)',
  '  --holder <name>          Lease holder label (default: cc-run-<pid>)',
  '  --tool <name>            Caller tool tag (default: cli)',
  '  --ttl <sec>              Lease TTL seconds (default: 3600, clamped 30..86400)',
  '  --wait <sec>             Max wait seconds for busy pool (default: 600, clamped 0..86400)',
  '  --allow-local-fallback   If cloud returns exit 75 (unavailable), retry bounded on local PC',
  '  --dry-run                Print resolved target, pool, cgroup limits & command without executing',
  '  --json                   JSON output for --dry-run',
].join('\n');

function clampArgSeconds(raw: string | undefined, flag: string, fallback: number, min: number, max: number): number {
  if (raw === undefined) {
    throw new CcRunArgError(`cc-run: missing value for ${flag}.`, true);
  }
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function parseCcRunArgs(argv: string[], defaultCwd = process.cwd()): CcRunParsedArgs {
  if (argv.length < 2 || argv[0] === '-h' || argv[0] === '--help') {
    throw new CcRunArgError('cc-run: expected <project> <profile> and a command.', true);
  }
  const dashIdx = argv.indexOf('--');
  const head = dashIdx >= 0 ? argv.slice(0, dashIdx) : argv;
  const rest = dashIdx >= 0 ? argv.slice(dashIdx + 1) : [];

  if (head.length < 2) {
    throw new CcRunArgError('cc-run: expected <project> and <profile> before "--".', true);
  }

  const project = validateProjectSlug(head[0]);
  const profileRaw = head[1].trim().toLowerCase();
  if (
    profileRaw !== 'light' &&
    profileRaw !== 'heavy-cpu' &&
    profileRaw !== 'heavy-gpu' &&
    profileRaw !== 'auto'
  ) {
    throw new CcRunArgError(`cc-run: invalid profile "${head[1]}". Use light, heavy-cpu, heavy-gpu, or auto.`);
  }
  const profile: ComputeProfile = profileRaw;

  const traer: string[] = [];
  let repo = defaultCwd;
  let holder = `cc-run-${process.pid}`;
  let tool = process.env.AGY_SWARM_ID ? 'antigravity' : process.env.T3_THREAD_ID ? 't3' : 'cli';
  let ttlSeconds = 3600;
  let waitSeconds = 600;
  let dryRun = false;
  let asJson = false;
  let allowLocalFallback = false;
  let forceTarget: Exclude<ComputeTarget, 'auto'> | undefined;
  const positional: string[] = [];

  for (let i = 2; i < head.length; i++) {
    const a = head[i];
    if (a === '--traer') {
      const v = head[++i];
      if (v === undefined) {
        throw new CcRunArgError('cc-run: missing value for --traer.', true);
      }
      traer.push(validateTraerRelPath(v));
    } else if (a === '--repo') {
      const v = head[++i];
      if (!v || !v.trim() || CONTROL_CHAR_RE.test(v)) {
        throw new CcRunArgError('cc-run: invalid or missing value for --repo.', true);
      }
      repo = resolve(v);
    } else if (a === '--target') {
      const v = head[++i];
      if (v !== 'gcp-cpu' && v !== 'gcp-gpu' && v !== 'vps' && v !== 'local') {
        throw new CcRunArgError(`cc-run: invalid --target "${v ?? ''}". Use gcp-cpu, gcp-gpu, vps, or local.`, true);
      }
      forceTarget = v;
    } else if (a === '--holder') {
      const v = head[++i];
      if (v === undefined) throw new CcRunArgError('cc-run: missing value for --holder.', true);
      const clean = v.replace(CONTROL_CHAR_RE, '').trim().slice(0, 64);
      if (clean) holder = clean;
    } else if (a === '--tool') {
      const v = head[++i];
      if (v === undefined) throw new CcRunArgError('cc-run: missing value for --tool.', true);
      const clean = v.replace(CONTROL_CHAR_RE, '').trim().slice(0, 32);
      if (clean) tool = clean;
    } else if (a === '--ttl') {
      ttlSeconds = clampArgSeconds(head[++i], '--ttl', 3600, 30, 86400);
    } else if (a === '--wait') {
      waitSeconds = clampArgSeconds(head[++i], '--wait', 600, 0, 86400);
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--json') {
      asJson = true;
    } else if (a === '--allow-local-fallback') {
      allowLocalFallback = true;
    } else if (a.startsWith('--')) {
      throw new CcRunArgError(`cc-run: unknown option "${a}"`);
    } else {
      positional.push(a);
    }
  }

  let commandArgs: string[];
  let shellCommand: string;
  if (rest.length > 0) {
    if (positional.length === 1 && repo === defaultCwd) {
      if (CONTROL_CHAR_RE.test(positional[0])) {
        throw new CcRunArgError('cc-run: invalid repo path.');
      }
      repo = resolve(positional[0]);
    }
    if (rest.some((tok) => tok.includes('\0'))) {
      throw new CcRunArgError('cc-run: command arguments cannot contain null bytes.');
    }
    commandArgs = rest;
    shellCommand = buildShellCommand(rest);
  } else if (positional.length === 2) {
    if (CONTROL_CHAR_RE.test(positional[0]) || positional[1].includes('\0')) {
      throw new CcRunArgError('cc-run: invalid characters in repo or command.');
    }
    if (!positional[1].trim()) {
      throw new CcRunArgError('cc-run: command cannot be empty.', true);
    }
    repo = resolve(positional[0]);
    commandArgs = [positional[1]];
    shellCommand = positional[1];
  } else if (positional.length === 1) {
    if (positional[0].includes('\0') || !positional[0].trim()) {
      throw new CcRunArgError('cc-run: command cannot be empty or contain null bytes.', true);
    }
    commandArgs = [positional[0]];
    shellCommand = positional[0];
  } else {
    throw new CcRunArgError('cc-run: missing command to execute.', true);
  }

  return {
    project,
    profile,
    repo,
    traer,
    holder,
    tool,
    ttlSeconds,
    waitSeconds,
    dryRun,
    asJson,
    allowLocalFallback,
    forceTarget,
    commandArgs,
    shellCommand,
  };
}

export async function acquireWithWait(
  store: ComputeStore,
  opts: {
    pool: LeasePoolName;
    project: string;
    holder: string;
    tool: string;
    pid: number;
    command: string;
    ttlSeconds: number;
    waitSeconds: number;
    spilloverPool?: LeasePoolName;
    guard?: SignalCleanupGuard;
    pollIntervalMs?: number;
  },
) {
  const deadline = Date.now() + Math.max(0, opts.waitSeconds) * 1000;
  const pollMs = Math.max(10, opts.pollIntervalMs ?? 1500);
  const ownedGuard = opts.guard ? null : createSignalCleanupGuard(store);
  const guard = opts.guard ?? ownedGuard!;
  let notified = false;

  try {
    while (true) {
      const sigBefore = guard.getSignal();
      if (sigBefore) {
        return {
          acquired: false,
          reason: `Interrumpido por ${sigBefore}`,
          activeHolders: [] as string[],
          spilledToPool: undefined as LeasePoolName | undefined,
          abortedBySignal: sigBefore,
        };
      }

      const res = store.acquireLease(opts);
      if (res.acquired && res.lease) {
        const sigRace = guard.getSignal();
        if (sigRace) {
          try {
            store.releaseLease(res.lease.id);
          } catch {
            // ignore
          }
          return {
            acquired: false,
            reason: `Interrumpido por ${sigRace}`,
            activeHolders: [] as string[],
            spilledToPool: undefined as LeasePoolName | undefined,
            abortedBySignal: sigRace,
          };
        }
        return { ...res, spilledToPool: undefined as LeasePoolName | undefined, abortedBySignal: undefined as NodeJS.Signals | undefined };
      }

      if (opts.spilloverPool && opts.spilloverPool !== opts.pool) {
        const spill = store.acquireLease({ ...opts, pool: opts.spilloverPool });
        if (spill.acquired && spill.lease) {
          const sigRace = guard.getSignal();
          if (sigRace) {
            try {
              store.releaseLease(spill.lease.id);
            } catch {
              // ignore
            }
            return {
              acquired: false,
              reason: `Interrumpido por ${sigRace}`,
              activeHolders: [] as string[],
              spilledToPool: undefined as LeasePoolName | undefined,
              abortedBySignal: sigRace,
            };
          }
          console.error(
            `cc-run: ${opts.pool} ocupado (${res.reason ?? 'lleno'}) — desbordando automático a ${opts.spilloverPool}...`,
          );
          return { ...spill, spilledToPool: opts.spilloverPool, abortedBySignal: undefined as NodeJS.Signals | undefined };
        }
      }

      if (
        Date.now() >= deadline ||
        res.reason?.includes('Tope cloud') ||
        res.reason?.includes('Créditos promocionales') ||
        res.reason?.includes('pausado') ||
        res.reason?.includes('no tiene habilitado')
      ) {
        return { ...res, spilledToPool: undefined as LeasePoolName | undefined, abortedBySignal: undefined as NodeJS.Signals | undefined };
      }

      if (!notified) {
        try {
          const waiter = store.registerWaiter({
            pool: opts.pool,
            project: opts.project,
            holder: opts.holder,
            tool: opts.tool,
            pid: opts.pid,
            command: opts.command,
            waitSeconds: opts.waitSeconds,
          });
          guard.setWaiterId(waiter.id);
          if (guard.getSignal()) {
            guard.cleanupWaiter();
            continue;
          }
        } catch {
          // ignore
        }
        console.error(`cc-run: esperando slot en ${opts.pool} (${res.reason ?? 'ocupado'})...`);
        notified = true;
      }

      await new Promise<void>((resolveSleep) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          guard.onSignal(null);
          resolveSleep();
        };
        const timer = setTimeout(finish, pollMs);
        guard.onSignal(() => {
          finish();
        });
        if (guard.getSignal()) finish();
      });
    }
  } finally {
    guard.onSignal(null);
    guard.cleanupWaiter();
    if (ownedGuard) {
      ownedGuard.dispose(false);
    }
  }
}

function runSpawned(
  bin: string,
  args: string[],
  cwd: string,
  envOverlay: Record<string, string> | undefined,
  guard: SignalCleanupGuard,
): Promise<number> {
  return new Promise((done) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: 'inherit',
      env: envOverlay ? { ...process.env, ...envOverlay } : process.env,
    });
    let signalCount = 0;
    guard.onSignal((sig) => {
      signalCount += 1;
      try {
        child.kill(signalCount > 1 ? 'SIGKILL' : sig);
      } catch {
        // ignore
      }
      if (signalCount > 1) {
        guard.cleanupLease();
      }
    });
    const pendingSig = guard.getSignal();
    if (pendingSig) {
      signalCount = 1;
      try {
        child.kill(pendingSig);
      } catch {
        // ignore
      }
    }
    const finish = (code: number) => {
      guard.onSignal(null);
      done(code);
    };
    child.on('exit', (code, signal) => {
      const sig = guard.getSignal() ?? signal;
      finish(sig ? signalExitCode(sig) : (code ?? 1));
    });
    child.on('error', (err) => {
      console.error(`cc-run: failed to spawn ${bin}: ${err.message}`);
      finish(127);
    });
  });
}

async function main() {
  let parsed: CcRunParsedArgs;
  try {
    parsed = parseCcRunArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof CcRunArgError) {
      console.error(err.message);
      if (err.showUsage) console.error(USAGE_TEXT);
      process.exit(err.exitCode);
    }
    throw err;
  }
  const store = new ComputeStore(configuredDataDir() ?? defaultDataDir());
  const snapshot = store.getSnapshot();
  const config = snapshot.config;
  const recommendation = store.recommendRoute(parsed.project, parsed.profile, { command: parsed.shellCommand });
  const plan = buildExecutionPlan({ parsed, recommendation, config });
  const doctorReport = buildComputeDoctorReport(snapshot);
  const proj = config.projects.find((p) => p.id === parsed.project);
  const canSpillGcpToVps =
    !parsed.forceTarget &&
    plan.target === 'gcp-cpu' &&
    (!proj || proj.allowVps) &&
    isVpsCompatibleCommand(parsed.shellCommand) &&
    !snapshot.cloud.vps.paused;

  if (parsed.dryRun) {
    if (parsed.asJson) {
      console.log(JSON.stringify(buildDryRunJsonPayload(plan, snapshot, doctorReport), null, 2));
    } else {
      console.log(`cc-run [dry-run] project=${plan.project} profile=${plan.profile} → target=${plan.target} (pool=${plan.pool})`);
      console.log(`Reason: ${plan.reason}`);
      if (plan.cgroup) {
        console.log(
          `Local cgroup: enabled=${plan.cgroup.enabled} CPUQuota=${plan.cgroup.cpuQuotaPct}% MemoryMax=${plan.cgroup.memoryMaxGb}G MemorySwapMax=0`,
        );
      }
      if (snapshot.analytics.activeHourlyBurnUsd > 0 || snapshot.budgetGuard.promoEnabled) {
        console.log(`Burn/Runway: ${formatBurnSummaryLine(snapshot.analytics)}`);
      }
      for (const w of plan.warnings) console.log(`Warning: ${w}`);
      for (const w of selectPreflightDoctorWarnings(doctorReport)) console.log(w);
      console.log(`Exec: ${plan.bin} ${plan.args.map(shellQuote).join(' ')}`);
    }
    return;
  }

  for (const w of plan.warnings) console.error(`cc-run warning: ${w}`);
  for (const w of selectPreflightDoctorWarnings(doctorReport)) console.error(w);

  const guard = createSignalCleanupGuard(store);

  const executePlan = async (execPlan: CcRunExecutionPlan, spilloverPool?: LeasePoolName): Promise<number> => {
    const leaseRes = await acquireWithWait(store, {
      pool: execPlan.pool,
      project: execPlan.project,
      holder: parsed.holder,
      tool: parsed.tool,
      pid: process.pid,
      command: `${execPlan.target}: ${parsed.shellCommand.slice(0, 120)}`,
      ttlSeconds: parsed.ttlSeconds,
      waitSeconds: parsed.waitSeconds,
      spilloverPool,
      guard,
    });
    if (leaseRes.abortedBySignal) {
      return signalExitCode(leaseRes.abortedBySignal);
    }
    if (!leaseRes.acquired || !leaseRes.lease) {
      console.error(`cc-run: no se pudo adquirir lease en ${execPlan.pool}: ${leaseRes.reason}`);
      return 75;
    }
    const activePlan =
      leaseRes.spilledToPool === 'vps'
        ? buildExecutionPlan({
            parsed,
            recommendation,
            config,
            targetOverride: 'vps',
            poolOverride: 'vps',
          })
        : execPlan;
    guard.setLeaseId(leaseRes.lease.id);
    const sigNow = guard.getSignal();
    if (sigNow) {
      guard.cleanupResources();
      return signalExitCode(sigNow);
    }
    try {
      return await runSpawned(activePlan.bin, activePlan.args, activePlan.cwd, activePlan.env, guard);
    } finally {
      guard.onSignal(null);
      guard.cleanupResources();
    }
  };

  let code = 1;
  try {
    code = await executePlan(plan, canSpillGcpToVps ? 'vps' : undefined);

    // Safe local fallback if cloud returned exit 75 (unavailable/busy) and workload is non-GPU (or explicit fallback requested)
    if (
      code === 75 &&
      !guard.getSignal() &&
      plan.target !== 'local' &&
      (parsed.allowLocalFallback || (parsed.profile !== 'heavy-gpu' && !parsed.forceTarget))
    ) {
      console.error(`cc-run: destino ${plan.target} no disponible (exit 75) — pasando a PC local con techo cgroup...`);
      const localPlan = buildExecutionPlan({
        parsed,
        recommendation,
        config,
        targetOverride: 'local',
        poolOverride: parsed.profile === 'heavy-gpu' ? 'local-gpu' : 'local-build',
      });
      code = await executePlan(localPlan);
    }
  } finally {
    guard.dispose(true);
  }

  process.exit(code);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  void main();
}
