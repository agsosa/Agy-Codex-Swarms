#!/usr/bin/env node
/**
 * Cross-tool Global Compute Lease & Routing CLI (`cc-lease`).
 * Shared across Antigravity, T3 Code, Codex Desktop, and terminal sessions.
 *
 * Usage:
 *   cc-lease status [--json]
 *   cc-lease doctor [--json]
 *   cc-lease disk-audit [--json]
 *   cc-lease route <project> [light|heavy-cpu|heavy-gpu|auto] [--json]
 *   cc-lease acquire <pool> --project <id> [--holder <name>] [--tool <name>] [--ttl <sec>] [--wait <sec>]
 *   cc-lease release <leaseId|holder>
 *   cc-lease run <pool> --project <id> [--holder <name>] [--ttl <sec>] [--wait <sec>] -- <cmd...>
 */
import { spawn } from 'node:child_process';
import { configuredDataDir, defaultDataDir } from './data-paths.js';
import {
  ALL_LEASE_POOLS,
  ComputeStore,
  type ComputeProfile,
  type LeasePoolName,
} from './compute-store.js';
import {
  buildComputeDoctorReport,
  formatBurnSummaryLine,
  formatComputeDoctorReport,
} from './compute-analytics.js';
import {
  formatDiskHygieneReport,
  scanDiskHygiene,
} from './disk-hygiene.js';

function usage(): never {
  console.error(
    [
      'cc-lease — Global Compute Broker (Antigravity + T3 Code + Codex Desktop)',
      'Usage:',
      '  cc-lease status [--json]',
      '  cc-lease doctor [--json]',
      '  cc-lease disk-audit [--json]',
      '  cc-lease route <project> [light|heavy-cpu|heavy-gpu|auto] [--json]',
      `  cc-lease acquire <pool> --project <id> [--holder <name>] [--tool <name>] [--ttl 1800] [--wait 0]`,
      '  cc-lease release <leaseId|holder>',
      '  cc-lease run <pool> --project <id> [--holder <name>] [--ttl 3600] [--wait 600] -- <cmd...>',
      `Pools: ${ALL_LEASE_POOLS.join(', ')}`,
    ].join('\n'),
  );
  process.exit(2);
}

function parseFlags(args: string[]): { flags: Record<string, string | boolean>; positional: string[]; rest: string[] } {
  const dashIdx = args.indexOf('--');
  const head = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
  const rest = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = head[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional, rest };
}

function isPool(s: string): s is LeasePoolName {
  return (ALL_LEASE_POOLS as string[]).includes(s);
}

async function acquireWithWait(
  store: ComputeStore,
  opts: {
    pool: LeasePoolName;
    project: string;
    holder: string;
    tool: string;
    pid: number | null;
    command?: string;
    ttlSeconds: number;
    waitSeconds: number;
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
      if (res.acquired && res.lease) return res;
      if (
        Date.now() >= deadline ||
        res.reason?.includes('Tope cloud') ||
        res.reason?.includes('Créditos promocionales') ||
        res.reason?.includes('pausado') ||
        res.reason?.includes('no tiene habilitado')
      ) {
        return res;
      }
      if (!waiterId) {
        try {
          waiterId = store.registerWaiter({
            pool: opts.pool,
            project: opts.project,
            holder: opts.holder,
            tool: opts.tool,
            pid: opts.pid ?? process.pid,
            command: opts.command,
            waitSeconds: opts.waitSeconds,
          }).id;
        } catch {
          // ignore
        }
      }
      if (!notified) {
        console.error(`cc-lease: waiting for ${opts.pool} (${res.reason ?? 'busy'})...`);
        notified = true;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally {
    process.off('exit', clearWaiter);
    clearWaiter();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') usage();

  const store = new ComputeStore(configuredDataDir() ?? defaultDataDir());
  const { flags, positional, rest } = parseFlags(argv.slice(1));
  const asJson = Boolean(flags.json);

  if (sub === 'status') {
    const snap = store.getSnapshot();
    if (asJson) {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    const pc = snap.localPc;
    const cl = snap.cloud;
    console.log(
      `PC Local [${pc.pressure.toUpperCase()}]: ${pc.cpuCount} CPUs (load ${pc.load1m}) | RAM ${pc.memUsedGb}/${pc.memTotalGb} GiB (avail ${pc.memAvailableGb} GiB) | Swap ${pc.swapUsedGb}/${pc.swapTotalGb} GiB (${pc.swapUsedPct}%) | Disk ${pc.diskFreeGb} GB free${pc.gpu ? ` | GPU ${pc.gpu.name} (${pc.gpu.memoryUsedMb}/${pc.gpu.memoryTotalMb} MiB, ${pc.gpu.utilizationPct}%)` : ''}`,
    );
    console.log(
      `GCP CPU (${cl.gcpCpu.name}): ${cl.gcpCpu.status} (${cl.gcpCpu.vcpu ?? '?'} vCPU, ${cl.gcpCpu.zone ?? '?'}, $${cl.gcpCpu.rateUsdPerHour ?? '?'}/h) | requesters: ${cl.gcpCpu.activeRequesters.join(', ') || 'none'}`,
    );
    console.log(
      `GCP GPU (${cl.gcpGpu.name}): ${cl.gcpGpu.status} (L4, ${cl.gcpGpu.zone ?? '?'}, $${cl.gcpGpu.rateUsdPerHour ?? '?'}/h) | requesters: ${cl.gcpGpu.activeRequesters.join(', ') || 'none'}`,
    );
    const bg = snap.budgetGuard;
    const promoPart =
      bg.promoEnabled && bg.estimatedCreditsRemainingUsd !== null && bg.safeCreditsSpendableNowUsd !== null
        ? ` | Promo: ~USD ${bg.estimatedCreditsRemainingUsd.toFixed(2)} rest. (utilizable USD ${bg.safeCreditsSpendableNowUsd.toFixed(2)}, colchón $${snap.config.cloudBudget.promoCreditsSafetyBufferUsd.toFixed(2)}${bg.expiresAt ? `, vence ${bg.expiresAt}` : ''})`
        : '';
    console.log(
      `Cloud Budget (${cl.monthlyMonthKey}): USD ${cl.monthlySpendUsd.toFixed(2)} / USD ${snap.config.cloudBudget.monthlyCapUsd} (hard stop ef. $${bg.effectiveMonthlyHardStopUsd.toFixed(2)}, credits-only)${promoPart} | VPS: ${cl.vps.paused ? `paused (${cl.vps.pauseReason})` : 'ready'}`,
    );
    if (snap.analytics.activeHourlyBurnUsd > 0 || bg.promoEnabled) {
      console.log(`Burn/Runway: ${formatBurnSummaryLine(snap.analytics)}`);
    }
    console.log('Global Pools:');
    for (const pool of ALL_LEASE_POOLS) {
      const p = snap.poolStatus[pool];
      const pinDetail =
        pool === 'gcp-cpu'
          ? ` [0-9: ${snap.gcpCpuPins['0-9'].used}/${snap.gcpCpuPins['0-9'].capacity}${snap.gcpCpuPins['0-9'].queued ? `+q${snap.gcpCpuPins['0-9'].queued}` : ''} · 10-15: ${snap.gcpCpuPins['10-15'].used}/${snap.gcpCpuPins['10-15'].capacity}${snap.gcpCpuPins['10-15'].queued ? `+q${snap.gcpCpuPins['10-15'].queued}` : ''}]`
          : '';
      const qDetail = p.queued > 0 && pool !== 'gcp-cpu' ? ` [cola: ${p.queued}]` : '';
      console.log(`  ${pool.padEnd(14)} ${p.used}/${p.capacity}${pinDetail}${qDetail}${p.holders.length ? ` — ${p.holders.join(', ')}` : ''}`);
    }
    if (snap.waiters.length > 0) {
      console.log(`Waiting Queue (${snap.waiters.length}):`);
      for (const w of snap.waiters) {
        console.log(
          `  ${w.pool}${w.pinGroup ? `(${w.pinGroup})` : ''}  ${w.project}/${w.holder} (${w.tool})${w.command ? ` — ${w.command}` : ''}`,
        );
      }
    }
    return;
  }

  if (sub === 'doctor') {
    const snap = store.getSnapshot();
    const report = buildComputeDoctorReport(snap);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatComputeDoctorReport(report));
    return;
  }

  if (sub === 'disk-audit') {
    const goalFreeGb = store.getConfig().localPc.diskGoalFreeGb;
    const report = scanDiskHygiene({ goalFreeGb });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatDiskHygieneReport(report));
    return;
  }

  if (sub === 'route') {
    const project = positional[0];
    if (!project) usage();
    const prof = (positional[1] ?? 'auto') as ComputeProfile;
    const rec = store.recommendRoute(project, prof);
    if (asJson) {
      console.log(JSON.stringify(rec, null, 2));
      return;
    }
    console.log(`Target: ${rec.target} (pool=${rec.pool} ${rec.poolUsed}/${rec.poolCapacity}, allowed=${rec.allowed})`);
    console.log(`Reason: ${rec.reason}`);
    for (const w of rec.warnings) console.log(`Warning: ${w}`);
    console.log(`Command: ${rec.suggestedPrefix}`);
    return;
  }

  if (sub === 'acquire') {
    const pool = positional[0];
    if (!pool || !isPool(pool)) usage();
    const project = String(flags.project || 'general');
    const holder = String(flags.holder || `cli-${process.pid}`);
    const tool = String(flags.tool || 'cli');
    const ttlSeconds = Number(flags.ttl ?? 1800) || 1800;
    const waitSeconds = Number(flags.wait ?? 0) || 0;
    const pid = flags.pid ? Number(flags.pid) : null;
    const res = await acquireWithWait(store, { pool, project, holder, tool, pid, ttlSeconds, waitSeconds });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else if (res.acquired && res.lease) console.log(res.lease.id);
    else console.error(res.reason || 'Failed to acquire lease');
    process.exit(res.acquired ? 0 : 75);
  }

  if (sub === 'release') {
    const id = positional[0];
    if (!id) usage();
    const res = store.releaseLease(id);
    if (asJson) console.log(JSON.stringify(res));
    else console.log(res.released ? `Released ${res.count} lease(s).` : `Lease "${id}" not found.`);
    return;
  }

  if (sub === 'run') {
    const pool = positional[0];
    if (!pool || !isPool(pool) || rest.length === 0) usage();
    const project = String(flags.project || 'general');
    const holder = String(flags.holder || `run-${process.pid}`);
    const tool = String(flags.tool || 'cli');
    const ttlSeconds = Number(flags.ttl ?? 3600) || 3600;
    const waitSeconds = Number(flags.wait ?? 600) || 600;
    const res = await acquireWithWait(store, {
      pool,
      project,
      holder,
      tool,
      pid: process.pid,
      command: rest.join(' '),
      ttlSeconds,
      waitSeconds,
    });
    if (!res.acquired || !res.lease) {
      console.error(`cc-lease: could not acquire ${pool}: ${res.reason}`);
      process.exit(75);
    }
    const leaseId = res.lease.id;
    const cleanup = () => {
      try {
        store.releaseLease(leaseId);
      } catch {
        // ignore
      }
    };
    const child = spawn(rest[0], rest.slice(1), { stdio: 'inherit' });
    const forward = (sig: NodeJS.Signals) => {
      child.kill(sig);
    };
    process.on('SIGINT', () => forward('SIGINT'));
    process.on('SIGTERM', () => forward('SIGTERM'));
    child.on('exit', (code, signal) => {
      cleanup();
      if (signal) process.exit(128);
      process.exit(code ?? 1);
    });
    child.on('error', (err) => {
      cleanup();
      console.error(`cc-lease: failed to spawn "${rest[0]}": ${err.message}`);
      process.exit(127);
    });
    return;
  }

  usage();
}

void main();
