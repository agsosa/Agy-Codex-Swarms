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
  ComputeStore,
  isVpsCompatibleCommand,
  type ComputeConfig,
  type ComputeProfile,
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

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

export function buildShellCommand(args: string[]): string {
  if (args.length === 1) return args[0];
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
  const traerFlags = parsed.traer.flatMap((r) => ['--traer', r]);
  const remoteRunBin = join(home, '.local', 'bin', 'remote-run');
  const brieluRemotoBin = join(home, '.cache', 'brielu-v3', 'remoto.sh');

  if (target === 'gcp-gpu') {
    if (parsed.traer.length === 0) {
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
      traer: parsed.traer,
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
      traer: parsed.traer,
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
      traer: parsed.traer,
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
      traer: parsed.traer,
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
    traer: parsed.traer,
    bin: '/usr/bin/nice',
    args: ['-n', '10', ...innerCmd],
    cwd: parsed.repo,
    cgroup: { enabled: false, cpuQuotaPct, memoryMaxGb, swapMax: 0 },
    warnings,
    reason: recommendation.reason,
  };
}

function usage(): never {
  console.error(
    [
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
      '  --ttl <sec>              Lease TTL seconds (default: 3600)',
      '  --wait <sec>             Max wait seconds for busy pool (default: 600)',
      '  --allow-local-fallback   If cloud returns exit 75 (unavailable), retry bounded on local PC',
      '  --dry-run                Print resolved target, pool, cgroup limits & command without executing',
      '  --json                   JSON output for --dry-run',
    ].join('\n'),
  );
  process.exit(2);
}

export function parseCcRunArgs(argv: string[], defaultCwd = process.cwd()): CcRunParsedArgs {
  if (argv.length < 2 || argv[0] === '-h' || argv[0] === '--help') usage();
  const dashIdx = argv.indexOf('--');
  const head = dashIdx >= 0 ? argv.slice(0, dashIdx) : argv;
  const rest = dashIdx >= 0 ? argv.slice(dashIdx + 1) : [];

  const project = head[0].trim().toLowerCase();
  const profileRaw = head[1].trim().toLowerCase();
  if (
    profileRaw !== 'light' &&
    profileRaw !== 'heavy-cpu' &&
    profileRaw !== 'heavy-gpu' &&
    profileRaw !== 'auto'
  ) {
    console.error(`cc-run: invalid profile "${head[1]}". Use light, heavy-cpu, heavy-gpu, or auto.`);
    process.exit(2);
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
      if (!v) usage();
      traer.push(v.replace(/\/+$/, ''));
    } else if (a === '--repo') {
      const v = head[++i];
      if (!v) usage();
      repo = resolve(v);
    } else if (a === '--target') {
      const v = head[++i];
      if (v !== 'gcp-cpu' && v !== 'gcp-gpu' && v !== 'vps' && v !== 'local') usage();
      forceTarget = v;
    } else if (a === '--holder') {
      holder = head[++i] || holder;
    } else if (a === '--tool') {
      tool = head[++i] || tool;
    } else if (a === '--ttl') {
      ttlSeconds = Number(head[++i]) || 3600;
    } else if (a === '--wait') {
      waitSeconds = Number(head[++i]) || 600;
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--json') {
      asJson = true;
    } else if (a === '--allow-local-fallback') {
      allowLocalFallback = true;
    } else if (a.startsWith('--')) {
      console.error(`cc-run: unknown option "${a}"`);
      process.exit(2);
    } else {
      positional.push(a);
    }
  }

  let commandArgs: string[];
  let shellCommand: string;
  if (rest.length > 0) {
    if (positional.length === 1 && repo === defaultCwd) {
      repo = resolve(positional[0]);
    }
    commandArgs = rest;
    shellCommand = buildShellCommand(rest);
  } else if (positional.length === 2) {
    repo = resolve(positional[0]);
    commandArgs = [positional[1]];
    shellCommand = positional[1];
  } else if (positional.length === 1) {
    commandArgs = [positional[0]];
    shellCommand = positional[0];
  } else {
    usage();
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

async function acquireWithWait(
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
  },
) {
  const deadline = Date.now() + Math.max(0, opts.waitSeconds) * 1000;
  let notified = false;
  let waiterId: string | null = null;
  const clearWaiter = () => {
    if (waiterId) {
      try {
        store.unregisterWaiter(waiterId);
      } catch {
        // ignore
      }
      waiterId = null;
    }
  };
  process.once('exit', clearWaiter);
  try {
    while (true) {
      const res = store.acquireLease(opts);
      if (res.acquired && res.lease) return { ...res, spilledToPool: undefined as LeasePoolName | undefined };
      if (opts.spilloverPool && opts.spilloverPool !== opts.pool) {
        const spill = store.acquireLease({ ...opts, pool: opts.spilloverPool });
        if (spill.acquired && spill.lease) {
          console.error(
            `cc-run: ${opts.pool} ocupado (${res.reason ?? 'lleno'}) — desbordando automático a ${opts.spilloverPool}...`,
          );
          return { ...spill, spilledToPool: opts.spilloverPool };
        }
      }
      if (
        Date.now() >= deadline ||
        res.reason?.includes('Tope cloud') ||
        res.reason?.includes('Créditos promocionales') ||
        res.reason?.includes('pausado') ||
        res.reason?.includes('no tiene habilitado')
      ) {
        return { ...res, spilledToPool: undefined as LeasePoolName | undefined };
      }
      if (!waiterId) {
        try {
          waiterId = store.registerWaiter({
            pool: opts.pool,
            project: opts.project,
            holder: opts.holder,
            tool: opts.tool,
            pid: opts.pid,
            command: opts.command,
            waitSeconds: opts.waitSeconds,
          }).id;
        } catch {
          // ignore
        }
      }
      if (!notified) {
        console.error(`cc-run: esperando slot en ${opts.pool} (${res.reason ?? 'ocupado'})...`);
        notified = true;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally {
    process.off('exit', clearWaiter);
    clearWaiter();
  }
}

function runSpawned(bin: string, args: string[], cwd: string, envOverlay?: Record<string, string>): Promise<number> {
  return new Promise((done) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: 'inherit',
      env: envOverlay ? { ...process.env, ...envOverlay } : process.env,
    });
    const onSig = (sig: NodeJS.Signals) => {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    const cleanup = () => {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    };
    child.on('exit', (code, signal) => {
      cleanup();
      done(signal ? 128 : (code ?? 1));
    });
    child.on('error', (err) => {
      cleanup();
      console.error(`cc-run: failed to spawn ${bin}: ${err.message}`);
      done(127);
    });
  });
}

async function main() {
  const parsed = parseCcRunArgs(process.argv.slice(2));
  const store = new ComputeStore(configuredDataDir() ?? defaultDataDir());
  const config = store.getConfig();
  const recommendation = store.recommendRoute(parsed.project, parsed.profile, { command: parsed.shellCommand });
  const plan = buildExecutionPlan({ parsed, recommendation, config });
  const proj = config.projects.find((p) => p.id === parsed.project);
  const canSpillGcpToVps =
    !parsed.forceTarget &&
    plan.target === 'gcp-cpu' &&
    (!proj || proj.allowVps) &&
    isVpsCompatibleCommand(parsed.shellCommand) &&
    !store.getSnapshot().cloud.vps.paused;

  if (parsed.dryRun) {
    if (parsed.asJson) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(`cc-run [dry-run] project=${plan.project} profile=${plan.profile} → target=${plan.target} (pool=${plan.pool})`);
      console.log(`Reason: ${plan.reason}`);
      if (plan.cgroup) {
        console.log(
          `Local cgroup: enabled=${plan.cgroup.enabled} CPUQuota=${plan.cgroup.cpuQuotaPct}% MemoryMax=${plan.cgroup.memoryMaxGb}G MemorySwapMax=0`,
        );
      }
      for (const w of plan.warnings) console.log(`Warning: ${w}`);
      console.log(`Exec: ${plan.bin} ${plan.args.map(shellQuote).join(' ')}`);
    }
    return;
  }

  for (const w of plan.warnings) console.error(`cc-run warning: ${w}`);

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
    });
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
    const leaseId = leaseRes.lease.id;
    const release = () => {
      try {
        store.releaseLease(leaseId);
      } catch {
        // ignore
      }
    };
    process.once('exit', release);
    try {
      return await runSpawned(activePlan.bin, activePlan.args, activePlan.cwd, activePlan.env);
    } finally {
      process.off('exit', release);
      release();
    }
  };

  let code = await executePlan(plan, canSpillGcpToVps ? 'vps' : undefined);

  // Safe local fallback if cloud returned exit 75 (unavailable/busy) and workload is non-GPU (or explicit fallback requested)
  if (
    code === 75 &&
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

  process.exit(code);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  void main();
}
