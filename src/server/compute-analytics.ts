import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CloudBudgetGuardStatus,
  CloudBudgetPolicy,
  ComputeSnapshot,
  LiveCloudTelemetry,
  LiveGcpNodeTelemetry,
} from './compute-store.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;
const DEFAULT_GCP_RATE_USD_PER_HOUR = 0.61;

export interface ComputeBurnAnalytics {
  last24hUsd: number;
  last7dUsd: number;
  avgDailyUsd7d: number;
  activeHourlyBurnUsd: number;
  projectedMonthEndUsd: number;
  daysUntilPromoExpiry: number | null;
  safeDailyBudgetUsd: number | null;
  estimatedRunwayDays: number | null;
}

export interface ComputeDoctorFinding {
  severity: 'critical' | 'warn' | 'info';
  code: string;
  title: string;
  detail: string;
  recommendation: string;
}

export interface ComputeDoctorReport {
  generatedAt: string;
  health: 'healthy' | 'degraded' | 'critical';
  burn: ComputeBurnAnalytics;
  findings: ComputeDoctorFinding[];
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function activeNodeHourlyRate(node: LiveGcpNodeTelemetry): number {
  if (node.status !== 'up' && node.status !== 'making') return 0;
  if (typeof node.rateUsdPerHour === 'number' && Number.isFinite(node.rateUsdPerHour) && node.rateUsdPerHour > 0) {
    return node.rateUsdPerHour;
  }
  return 0;
}

/**
 * Parses all `YYYY-MM` usage logs in `<gcpDir>/use/` to compute rolling 24h,
 * rolling 7d, and 7d daily-average GCP spend. Never throws on missing or
 * malformed files; skips non-timestamped entries (e.g. `base`) cleanly.
 */
export function parseRecentGcpUse(
  gcpDir: string,
  nowMs = Date.now(),
): { last24hUsd: number; last7dUsd: number; avgDailyUsd7d: number } {
  const useDir = join(gcpDir, 'use');
  if (!existsSync(useDir)) {
    return { last24hUsd: 0, last7dUsd: 0, avgDailyUsd7d: 0 };
  }

  let entries: string[];
  try {
    entries = readdirSync(useDir);
  } catch {
    return { last24hUsd: 0, last7dUsd: 0, avgDailyUsd7d: 0 };
  }

  const windowStartMs = nowMs - SEVEN_DAYS_MS;
  let last24hRaw = 0;
  let last7dRaw = 0;

  for (const name of entries) {
    const ymMatch = /^(\d{4})-(\d{2})$/.exec(name);
    if (!ymMatch) continue;
    const year = Number(ymMatch[1]);
    const month = Number(ymMatch[2]);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) continue;

    // Prefilter files strictly outside [windowStartMs - 1d, nowMs + 1d] to avoid unnecessary reads.
    const fileStartMs = new Date(year, month - 1, 1, 0, 0, 0, 0).getTime();
    const fileEndMs = new Date(year, month, 1, 0, 0, 0, 0).getTime();
    if (fileEndMs + ONE_DAY_MS < windowStartMs || fileStartMs - ONE_DAY_MS > nowMs) continue;

    let raw: string;
    try {
      raw = readFileSync(join(useDir, name), 'utf8');
    } catch {
      continue;
    }

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;

      const mins = Number(parts[0]);
      if (!Number.isFinite(mins) || mins <= 0) continue;

      const tsMatch = /^(\d{1,2})T(\d{2}):(\d{2})$/.exec(parts[1]);
      if (!tsMatch) continue;

      const day = Number(tsMatch[1]);
      const hour = Number(tsMatch[2]);
      const minute = Number(tsMatch[3]);
      if (day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) continue;

      const dt = new Date(year, month - 1, day, hour, minute, 0, 0);
      if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) continue;

      const entryMs = dt.getTime();
      if (entryMs > nowMs) continue;
      const ageMs = nowMs - entryMs;
      if (ageMs > SEVEN_DAYS_MS) continue;

      const rateToken = parts[3] ?? '';
      const rate = /^[0-9]+(?:\.[0-9]+)?$/.test(rateToken) ? Number(rateToken) : DEFAULT_GCP_RATE_USD_PER_HOUR;
      const usd = (mins * rate) / 60;
      last7dRaw += usd;
      if (ageMs <= ONE_DAY_MS) {
        last24hRaw += usd;
      }
    }
  }

  const last24hUsd = round2(last24hRaw);
  const last7dUsd = round2(last7dRaw);
  const avgDailyUsd7d = round2(last7dUsd / 7);
  return { last24hUsd, last7dUsd, avgDailyUsd7d };
}

export function computeBurnAnalytics(params: {
  gcpDir?: string;
  cloud: LiveCloudTelemetry;
  budgetGuard: CloudBudgetGuardStatus;
  budgetPolicy?: CloudBudgetPolicy;
  nowMs?: number;
}): ComputeBurnAnalytics {
  const nowMs = params.nowMs ?? Date.now();
  const recent = params.gcpDir
    ? parseRecentGcpUse(params.gcpDir, nowMs)
    : { last24hUsd: 0, last7dUsd: 0, avgDailyUsd7d: 0 };

  const activeHourlyBurnUsd = round2(
    activeNodeHourlyRate(params.cloud.gcpCpu) + activeNodeHourlyRate(params.cloud.gcpGpu),
  );

  const nowDate = new Date(nowMs);
  const nextMonthStartMs = new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 1, 0, 0, 0, 0).getTime();
  const remainingDaysInMonth = Math.max(0, (nextMonthStartMs - nowMs) / ONE_DAY_MS);
  const projectedMonthEndUsd = round2(params.cloud.monthlySpendUsd + recent.avgDailyUsd7d * remainingDaysInMonth);

  const expiresAt = params.budgetGuard.expiresAt || params.budgetPolicy?.promoCreditsExpiresAt || null;
  let daysUntilPromoExpiry: number | null = null;
  let expiredByClock = params.budgetGuard.expired;
  if (expiresAt) {
    const expMs = Date.parse(`${expiresAt}T23:59:59Z`);
    if (Number.isFinite(expMs)) {
      if (nowMs > expMs) expiredByClock = true;
      daysUntilPromoExpiry = round1(Math.max(0, (expMs - nowMs) / ONE_DAY_MS));
    }
  }

  const spendable = params.budgetGuard.safeCreditsSpendableNowUsd;
  const safeDailyBudgetUsd =
    spendable !== null && daysUntilPromoExpiry !== null
      ? expiredByClock
        ? 0
        : round2(spendable / Math.max(1, daysUntilPromoExpiry))
      : null;

  const estimatedRunwayDays =
    spendable !== null && recent.avgDailyUsd7d > 0
      ? expiredByClock
        ? 0
        : round1(spendable / recent.avgDailyUsd7d)
      : null;

  return {
    last24hUsd: recent.last24hUsd,
    last7dUsd: recent.last7dUsd,
    avgDailyUsd7d: recent.avgDailyUsd7d,
    activeHourlyBurnUsd,
    projectedMonthEndUsd,
    daysUntilPromoExpiry,
    safeDailyBudgetUsd,
    estimatedRunwayDays,
  };
}

export function buildComputeDoctorReport(
  snapshot: ComputeSnapshot,
  opts?: { nowMs?: number; gcpDir?: string },
): ComputeDoctorReport {
  const nowMs = opts?.nowMs ?? Date.now();
  const burn = opts?.gcpDir
    ? computeBurnAnalytics({
        gcpDir: opts.gcpDir,
        cloud: snapshot.cloud,
        budgetGuard: snapshot.budgetGuard,
        budgetPolicy: snapshot.config.cloudBudget,
        nowMs,
      })
    : snapshot.analytics ??
      computeBurnAnalytics({
        cloud: snapshot.cloud,
        budgetGuard: snapshot.budgetGuard,
        budgetPolicy: snapshot.config.cloudBudget,
        nowMs,
      });

  const findings: ComputeDoctorFinding[] = [];
  const bg = snapshot.budgetGuard;
  const cl = snapshot.cloud;
  const pc = snapshot.localPc;

  // 1. Hard stop hit
  if (bg.blocked) {
    findings.push({
      severity: 'critical',
      code: 'BUDGET_HARD_STOP_HIT',
      title: 'Cloud budget hard stop is active',
      detail:
        bg.blockReason ??
        `Monthly cloud spend USD ${bg.monthlySpendUsd.toFixed(2)} reached effective hard stop USD ${bg.effectiveMonthlyHardStopUsd.toFixed(2)}.`,
      recommendation:
        'Route jobs to Carbon VPS (--target vps) or local PC cgroups (--target local). Verify GCP Billing promo credits and expiry before resuming cloud launches.',
    });
  }

  // 2. Idle GPU VM burning
  const gpuLeases = Math.max(
    snapshot.poolStatus['gcp-gpu']?.used ?? 0,
    snapshot.leases.filter((l) => l.pool === 'gcp-gpu').length,
  );
  if (cl.gcpGpu.status === 'up' && cl.gcpGpu.activeRequesters.length === 0 && gpuLeases === 0) {
    const rate = cl.gcpGpu.rateUsdPerHour ?? 0.56;
    findings.push({
      severity: 'warn',
      code: 'IDLE_GPU_VM_BURNING',
      title: 'Idle GCP GPU VM is running with no requesters or leases',
      detail: `${cl.gcpGpu.name}${cl.gcpGpu.zone ? ` (${cl.gcpGpu.zone})` : ''} is UP at $${rate.toFixed(2)}/h (~$${(rate * 24).toFixed(2)}/day) with 0 active requesters and 0 gcp-gpu leases.`,
      recommendation: `Confirm outputs were synced (--traer) and shut down ${cl.gcpGpu.name} to save $${rate.toFixed(2)}/h immediately.`,
    });
  }

  // 3. Idle CPU VM burning
  const cpuLeases = Math.max(
    snapshot.poolStatus['gcp-cpu']?.used ?? 0,
    snapshot.leases.filter((l) => l.pool === 'gcp-cpu').length,
  );
  if (cl.gcpCpu.status === 'up' && cl.gcpCpu.activeRequesters.length === 0 && cpuLeases === 0) {
    const rate = cl.gcpCpu.rateUsdPerHour ?? 0.35;
    findings.push({
      severity: 'warn',
      code: 'IDLE_CPU_VM_BURNING',
      title: 'Idle GCP CPU VM is running with no requesters or leases',
      detail: `${cl.gcpCpu.name}${cl.gcpCpu.vcpu ? ` (${cl.gcpCpu.vcpu} vCPU` : ''}${cl.gcpCpu.zone ? `${cl.gcpCpu.vcpu ? ', ' : ' ('}${cl.gcpCpu.zone})` : cl.gcpCpu.vcpu ? ')' : ''} is UP at $${rate.toFixed(2)}/h with 0 active requesters and 0 gcp-cpu leases.`,
      recommendation: `Verify no untracked shells are attached and let machine-keeper stop ${cl.gcpCpu.name} to save $${rate.toFixed(2)}/h.`,
    });
  }

  // 4. Promo runway risk or projected month-end overshoot
  const runwayShorterThanExpiry =
    burn.estimatedRunwayDays !== null &&
    burn.daysUntilPromoExpiry !== null &&
    burn.estimatedRunwayDays < burn.daysUntilPromoExpiry;
  const projectedOverHardStop = burn.projectedMonthEndUsd > bg.effectiveMonthlyHardStopUsd;
  if (runwayShorterThanExpiry || projectedOverHardStop) {
    const details: string[] = [];
    if (runwayShorterThanExpiry) {
      details.push(
        `At $${burn.avgDailyUsd7d.toFixed(2)}/day (7d avg), safe promo credits (~USD ${bg.safeCreditsSpendableNowUsd?.toFixed(2) ?? '0.00'}) last ~${burn.estimatedRunwayDays}d vs ${burn.daysUntilPromoExpiry}d until expiry${bg.expiresAt ? ` (${bg.expiresAt})` : ''}${burn.safeDailyBudgetUsd !== null ? ` (safe pace $${burn.safeDailyBudgetUsd.toFixed(2)}/day)` : ''}.`,
      );
    }
    if (projectedOverHardStop) {
      details.push(
        `Projected month-end spend USD ${burn.projectedMonthEndUsd.toFixed(2)} exceeds effective hard stop USD ${bg.effectiveMonthlyHardStopUsd.toFixed(2)}.`,
      );
    }
    const isCritical =
      (burn.estimatedRunwayDays !== null && burn.estimatedRunwayDays <= 5) ||
      burn.projectedMonthEndUsd > bg.monthlyCapUsd;
    const targetDaily = burn.safeDailyBudgetUsd ?? round2(bg.effectiveMonthlyHardStopUsd / 30);
    findings.push({
      severity: isCritical ? 'critical' : 'warn',
      code: 'PROMO_RUNWAY_RISK',
      title: 'Cloud burn rate threatens promo runway or monthly hard stop',
      detail: details.join(' '),
      recommendation: `Reduce idle VM uptime, offload Node/Go/Python builds to Carbon VPS, and keep daily spend <= $${targetDaily.toFixed(2)}/day.`,
    });
  }

  // 5. Local swap saturation
  if (pc.swapUsedPct >= 90) {
    findings.push({
      severity: pc.swapUsedPct >= 95 ? 'critical' : 'warn',
      code: 'LOCAL_SWAP_SATURATED',
      title: 'Local PC swap is saturated',
      detail: `Swap usage is ${pc.swapUsedPct}% (${pc.swapUsedGb}/${pc.swapTotalGb} GiB; RAM available ${pc.memAvailableGb}/${pc.memTotalGb} GiB).`,
      recommendation:
        'Offload heavy builds to gcp-cpu or Carbon VPS via cc-run, enforce MemorySwapMax=0 in local cgroups, and close idle memory-heavy local apps.',
    });
  }

  // 6. Local disk free below goal (critical if < 100 GB)
  const diskGoal = snapshot.config.localPc.diskGoalFreeGb;
  if ((pc.diskTotalGb > 0 || pc.diskFreeGb > 0) && pc.diskFreeGb < diskGoal) {
    const criticalDisk = pc.diskFreeGb < 100;
    findings.push({
      severity: criticalDisk ? 'critical' : 'warn',
      code: 'LOCAL_DISK_LOW',
      title: criticalDisk ? 'Local disk free space is critically low' : 'Local disk free space is below target',
      detail: `Free disk space is ${pc.diskFreeGb} GB (goal: ${diskGoal} GB${pc.diskTotalGb > 0 ? `, ${pc.diskUsedPct}% used of ${pc.diskTotalGb} GB` : ''}).`,
      recommendation: `Clean regenerable build artifacts and inactive caches (dist/, target/, .cache/) to restore free space toward ${diskGoal} GB.`,
    });
  }

  // 7. Active waiter queues (highlight idle sibling pools)
  if (snapshot.waiters.length > 0) {
    const queueCounts = new Map<string, number>();
    let hasPin09Waiter = false;
    let hasPin1015Waiter = false;
    let hasLocalWaiter = false;

    for (const w of snapshot.waiters) {
      const label = w.pool === 'gcp-cpu' && w.pinGroup ? `gcp-cpu(${w.pinGroup})` : w.pool;
      queueCounts.set(label, (queueCounts.get(label) ?? 0) + 1);
      if (w.pool === 'gcp-cpu' && w.pinGroup === '0-9') hasPin09Waiter = true;
      else if (w.pool === 'gcp-cpu' && w.pinGroup === '10-15') hasPin1015Waiter = true;
      else if (w.pool === 'local-build') hasLocalWaiter = true;
    }

    const idleAlternatives: string[] = [];
    const pin09 = snapshot.gcpCpuPins['0-9'];
    const pin1015 = snapshot.gcpCpuPins['10-15'];
    const vpsPool = snapshot.poolStatus.vps;
    const vpsIdle = !cl.vps.paused && vpsPool && vpsPool.used < vpsPool.capacity;

    if (hasPin09Waiter && pin1015 && pin1015.used < pin1015.capacity) {
      idleAlternatives.push(`gcp-cpu(10-15) ${pin1015.used}/${pin1015.capacity}`);
    }
    if (hasPin1015Waiter && pin09 && pin09.used < pin09.capacity) {
      idleAlternatives.push(`gcp-cpu(0-9) ${pin09.used}/${pin09.capacity}`);
    }
    if ((hasPin09Waiter || hasPin1015Waiter || hasLocalWaiter) && vpsIdle) {
      idleAlternatives.push(`vps ${vpsPool.used}/${vpsPool.capacity}`);
    }
    if (hasLocalWaiter && !bg.blocked && pin1015 && pin1015.used < pin1015.capacity) {
      idleAlternatives.push(`gcp-cpu(10-15) ${pin1015.used}/${pin1015.capacity}`);
    }

    const uniqueAlternatives = [...new Set(idleAlternatives)];
    const queueSummary = [...queueCounts.entries()].map(([k, n]) => `${k}: ${n}`).join(', ');
    findings.push({
      severity: uniqueAlternatives.length > 0 ? 'warn' : 'info',
      code: 'POOL_WAITERS_QUEUED',
      title: 'Compute pool waiters are currently queued',
      detail: `${snapshot.waiters.length} waiter(s) queued (${queueSummary})${uniqueAlternatives.length > 0 ? ` while idle capacity exists in ${uniqueAlternatives.join(', ')}` : ''}.`,
      recommendation:
        uniqueAlternatives.length > 0
          ? `Spill VPS-compatible Node/Go/Python workloads or rebalance lanes to use idle capacity (${uniqueAlternatives.join(', ')}).`
          : 'Waiters will proceed automatically as active leases finish; inspect active holders with `cc-lease status`.',
    });
  }

  const severityRank: Record<ComputeDoctorFinding['severity'], number> = {
    critical: 0,
    warn: 1,
    info: 2,
  };
  findings.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

  const health: ComputeDoctorReport['health'] = findings.some((f) => f.severity === 'critical')
    ? 'critical'
    : findings.some((f) => f.severity === 'warn')
      ? 'degraded'
      : 'healthy';

  return {
    generatedAt: new Date(nowMs).toISOString(),
    health,
    burn,
    findings,
  };
}

export function formatBurnSummaryLine(burn: ComputeBurnAnalytics): string {
  const parts = [
    `live $${burn.activeHourlyBurnUsd.toFixed(2)}/h`,
    `24h $${burn.last24hUsd.toFixed(2)}`,
    `7d $${burn.last7dUsd.toFixed(2)} ($${burn.avgDailyUsd7d.toFixed(2)}/d)`,
    `proj EOM $${burn.projectedMonthEndUsd.toFixed(2)}`,
  ];
  if (burn.estimatedRunwayDays !== null) {
    parts.push(`runway ~${burn.estimatedRunwayDays}d`);
  }
  if (burn.daysUntilPromoExpiry !== null) {
    parts.push(`promo exp ${burn.daysUntilPromoExpiry}d`);
  }
  if (burn.safeDailyBudgetUsd !== null) {
    parts.push(`safe $${burn.safeDailyBudgetUsd.toFixed(2)}/d`);
  }
  return parts.join(' | ');
}

export function formatComputeDoctorReport(report: ComputeDoctorReport): string {
  const lines: string[] = [
    `Compute Doctor [${report.health.toUpperCase()}] (${report.generatedAt})`,
    `Burn/Runway: ${formatBurnSummaryLine(report.burn)}`,
  ];
  if (report.findings.length === 0) {
    lines.push('Findings (0): All checks healthy — no idle VMs burning, budget/runway on track, local PC and queues clear.');
    return lines.join('\n');
  }
  lines.push(`Findings (${report.findings.length}):`);
  for (const f of report.findings) {
    lines.push(`  [${f.severity.toUpperCase()}] ${f.code} — ${f.title}`);
    lines.push(`    Detail: ${f.detail}`);
    lines.push(`    Action: ${f.recommendation}`);
  }
  return lines.join('\n');
}
