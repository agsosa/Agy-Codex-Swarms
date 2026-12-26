import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { cpus, freemem, homedir, loadavg, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicTempPath } from './data-paths.js';
import { computeBurnAnalytics, type ComputeBurnAnalytics } from './compute-analytics.js';

export type { ComputeBurnAnalytics };

export type ComputeTarget = 'gcp-cpu' | 'gcp-gpu' | 'vps' | 'local' | 'auto';
export type ComputeProfile = 'light' | 'heavy-cpu' | 'heavy-gpu' | 'auto';
export type LeasePoolName = 'local-build' | 'local-browser' | 'local-gpu' | 'gcp-cpu' | 'gcp-gpu' | 'vps';

export interface LocalPcPolicy {
  /** Minimum CPU threads reserved for desktop/IDE/user responsiveness. */
  reserveCores: number;
  /** Minimum available RAM (GiB) kept free before offloading or throttling local heavy jobs. */
  reserveRamGb: number;
  /** Max simultaneous local heavy builds/tests across ALL projects & tools. */
  maxLocalBuilds: number;
  /** Max simultaneous local headless/UI browser automation runs. */
  maxLocalBrowsers: number;
  /** Max simultaneous local GPU jobs (e.g. GTX 1060). */
  maxLocalGpuJobs: number;
  /** Informational free disk target (GB). */
  diskGoalFreeGb: number;
}

export interface CloudBudgetPolicy {
  /** Monthly shared cap across all GCP VMs (USD, promotional credits only). */
  monthlyCapUsd: number;
  /** Hard stop limit matching machine-keeper LIMIT (USD). */
  hardStopUsd: number;
  /** Never allow out-of-pocket billing beyond promotional credits. */
  creditsOnly: boolean;
  /** Warning threshold (% of monthlyCapUsd). */
  warnPct: number;
  /** Critical threshold (% of monthlyCapUsd). */
  criticalPct: number;
  /** Default shared GCP CPU pool lanes (for projects sharing cores 10+). */
  gcpSharedLanes: number;
  /** Dedicated GCP CPU pool lanes for projects pinned to cores 0-9 (e.g. brielu). */
  gcpBrieluLanes: number;
  /** Auto-shutdown idle window (minutes) for on-demand GPU L4. */
  gpuIdleStopMins: number;
  /** Verified remaining promotional credit balance in GCP Billing (0 = disabled). */
  promoCreditsRemainingUsd: number;
  /** Cumulative gcp/use/* spend at the moment promoCreditsRemainingUsd was observed. */
  promoCreditsBaselineSpendUsd: number;
  /** Safety cushion (USD) kept untouched to absorb billing lag / egress variance. */
  promoCreditsSafetyBufferUsd: number;
  /** Promotional credit expiration date (YYYY-MM-DD), empty if none. */
  promoCreditsExpiresAt: string;
  /** Date when promoCreditsRemainingUsd was last verified (YYYY-MM-DD). */
  promoCreditsObservedAt: string;
}

export interface CloudBudgetGuardStatus {
  monthlySpendUsd: number;
  monthlyCapUsd: number;
  monthlyHardStopUsd: number;
  cumulativeSpendUsd: number;
  promoEnabled: boolean;
  estimatedCreditsRemainingUsd: number | null;
  safeCreditsSpendableNowUsd: number | null;
  effectiveMonthlyHardStopUsd: number;
  expiresAt: string | null;
  expired: boolean;
  blocked: boolean;
  blockReason: string | null;
}

export interface ProjectComputeAllocation {
  id: string;
  label: string;
  priority: number; // 1 (highest) .. 5 (lowest)
  preferredTarget: ComputeTarget;
  gcpCpuCores: number;
  gcpCpuPin: string;
  allowGpuL4: boolean;
  allowVps: boolean;
  localMaxCpuPct: number;
  localMaxRamGb: number;
  monthlyBudgetShareUsd: number;
  cloudPaused: boolean;
  notes?: string;
}

export interface ComputeConfig {
  schemaVersion: string;
  localPc: LocalPcPolicy;
  cloudBudget: CloudBudgetPolicy;
  projects: ProjectComputeAllocation[];
  updatedAt?: string;
}

export type GcpCpuPinGroup = '0-9' | '10-15';

export interface GlobalComputeLease {
  id: string;
  pool: LeasePoolName;
  pinGroup?: GcpCpuPinGroup;
  project: string;
  holder: string;
  tool: string; // e.g. 'antigravity' | 't3' | 'codex' | 'cli'
  pid: number | null;
  command?: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface GlobalComputeWaiter {
  id: string;
  pool: LeasePoolName;
  pinGroup?: GcpCpuPinGroup;
  project: string;
  holder: string;
  tool: string;
  pid: number | null;
  command?: string;
  queuedAt: string;
  expiresAt: string;
}

export interface LocalGpuTelemetry {
  name: string;
  memoryTotalMb: number;
  memoryUsedMb: number;
  utilizationPct: number;
}

export interface LiveLocalPcTelemetry {
  cpuCount: number;
  load1m: number;
  load5m: number;
  load15m: number;
  memTotalGb: number;
  memAvailableGb: number;
  memUsedGb: number;
  memUsedPct: number;
  swapTotalGb: number;
  swapUsedGb: number;
  swapUsedPct: number;
  diskTotalGb: number;
  diskFreeGb: number;
  diskUsedPct: number;
  gpu: LocalGpuTelemetry | null;
  pressure: 'healthy' | 'elevated' | 'saturated';
  pressureReasons: string[];
}

export interface LiveGcpNodeTelemetry {
  name: string;
  kind: 'cpu' | 'gpu';
  status: 'up' | 'making' | 'none' | 'unknown';
  rawState: string;
  vcpu: number | null;
  zone: string | null;
  rateUsdPerHour: number | null;
  activeRequesters: string[];
  stateAgeSec: number | null;
}

export interface LiveCloudTelemetry {
  gcpCpu: LiveGcpNodeTelemetry;
  gcpGpu: LiveGcpNodeTelemetry;
  vps: {
    name: string;
    paused: boolean;
    pauseReason: string | null;
    vcpu: number;
    ramGb: number;
  };
  monthlySpendUsd: number;
  cumulativeSpendUsd: number;
  monthlyMonthKey: string;
  spendByRequester: Record<string, number>;
  externalQueues: {
    brieluCloudClosed: boolean;
    brieluQueueCount: number;
    a3dQueueCount: number;
  };
}

export interface RouteRecommendation {
  project: string;
  profile: ComputeProfile;
  target: Exclude<ComputeTarget, 'auto'>;
  pool: LeasePoolName;
  pinGroup?: GcpCpuPinGroup;
  allowed: boolean;
  reason: string;
  warnings: string[];
  suggestedPrefix: string;
  poolUsed: number;
  poolCapacity: number;
  spilledOverFrom?: Exclude<ComputeTarget, 'auto'>;
}

export interface PoolStatusSummary {
  used: number;
  capacity: number;
  queued: number;
  holders: string[];
}

export interface ComputeSnapshot {
  config: ComputeConfig;
  defaults: ComputeConfig;
  filePath: string;
  leasesPath: string;
  capturedAt: string;
  localPc: LiveLocalPcTelemetry;
  cloud: LiveCloudTelemetry;
  budgetGuard: CloudBudgetGuardStatus;
  analytics: ComputeBurnAnalytics;
  leases: GlobalComputeLease[];
  waiters: GlobalComputeWaiter[];
  poolStatus: Record<LeasePoolName, PoolStatusSummary>;
  gcpCpuPins: Record<GcpCpuPinGroup, PoolStatusSummary>;
}

export const ALL_LEASE_POOLS: LeasePoolName[] = [
  'local-build',
  'local-browser',
  'local-gpu',
  'gcp-cpu',
  'gcp-gpu',
  'vps',
];

export const DEFAULT_COMPUTE_CONFIG: ComputeConfig = {
  schemaVersion: '1.0.0',
  localPc: {
    reserveCores: 4,
    reserveRamGb: 8,
    maxLocalBuilds: 2,
    maxLocalBrowsers: 1,
    maxLocalGpuJobs: 1,
    diskGoalFreeGb: 400,
  },
  cloudBudget: {
    monthlyCapUsd: 200,
    hardStopUsd: 190,
    creditsOnly: true,
    warnPct: 60,
    criticalPct: 80,
    gcpSharedLanes: 4,
    gcpBrieluLanes: 3,
    gpuIdleStopMins: 20,
    promoCreditsRemainingUsd: 0,
    promoCreditsBaselineSpendUsd: 0,
    promoCreditsSafetyBufferUsd: 10,
    promoCreditsExpiresAt: '',
    promoCreditsObservedAt: '',
  },
  projects: [
    {
      id: 'brielu',
      label: 'brielu',
      priority: 1,
      preferredTarget: 'gcp-cpu',
      gcpCpuCores: 10,
      gcpCpuPin: '0-9',
      allowGpuL4: false,
      allowVps: true,
      localMaxCpuPct: 400,
      localMaxRamGb: 6,
      monthlyBudgetShareUsd: 80,
      cloudPaused: false,
      notes: '10 vCPU reservados en VM CPU (0-9 vía remoto.sh); fallback VPS si pasa 10m.',
    },
    {
      id: 'mmorpg-assets-3d',
      label: 'Aethelion + Assets 3D',
      priority: 1,
      preferredTarget: 'gcp-cpu',
      gcpCpuCores: 6,
      gcpCpuPin: '10-15',
      allowGpuL4: true,
      allowVps: false,
      localMaxCpuPct: 500,
      localMaxRamGb: 8,
      monthlyBudgetShareUsd: 90,
      cloudPaused: false,
      notes: '6 vCPU en VM CPU (10-15) + GPU L4 (prueba 2h y luego por demanda; preservar outputs antes de cambios).',
    },
    {
      id: 'bay9',
      label: 'bay9',
      priority: 2,
      preferredTarget: 'auto',
      gcpCpuCores: 6,
      gcpCpuPin: '10-15',
      allowGpuL4: false,
      allowVps: true,
      localMaxCpuPct: 400,
      localMaxRamGb: 6,
      monthlyBudgetShareUsd: 15,
      cloudPaused: false,
      notes: 'Builds .NET/Godot vía remote-run (pool 10+) o local acotado.',
    },
    {
      id: 'fabricas-kernel',
      label: 'Fábricas + Kernel',
      priority: 3,
      preferredTarget: 'gcp-cpu',
      gcpCpuCores: 6,
      gcpCpuPin: '10-15',
      allowGpuL4: false,
      allowVps: true,
      localMaxCpuPct: 300,
      localMaxRamGb: 4,
      monthlyBudgetShareUsd: 10,
      cloudPaused: false,
      notes: 'Suites Go vía remote-run / remote-test en pool compartido 10+.',
    },
    {
      id: 'investigaciones',
      label: 'Investigaciones R&D',
      priority: 4,
      preferredTarget: 'local',
      gcpCpuCores: 0,
      gcpCpuPin: '10-15',
      allowGpuL4: false,
      allowVps: false,
      localMaxCpuPct: 200,
      localMaxRamGb: 3,
      monthlyBudgetShareUsd: 5,
      cloudPaused: false,
      notes: 'Workload liviano (análisis, docs, scripts cortos) en PC local.',
    },
  ],
};

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clampNum(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampUsd(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, round2(n)));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeIsoDate(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return fallback;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return fallback;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return fallback;
  }
  return trimmed;
}

function cloneDefaultConfig(): ComputeConfig {
  return JSON.parse(JSON.stringify(DEFAULT_COMPUTE_CONFIG)) as ComputeConfig;
}

function sanitizeTarget(raw: unknown, fallback: ComputeTarget): ComputeTarget {
  return raw === 'gcp-cpu' || raw === 'gcp-gpu' || raw === 'vps' || raw === 'local' || raw === 'auto'
    ? raw
    : fallback;
}

export function normalizeComputeConfig(raw?: unknown, base: ComputeConfig = DEFAULT_COMPUTE_CONFIG): ComputeConfig {
  const obj = isPlainObject(raw) ? raw : {};
  const lpRaw = isPlainObject(obj.localPc) ? obj.localPc : {};
  const cbRaw = isPlainObject(obj.cloudBudget) ? obj.cloudBudget : {};

  const monthlyCapUsd = clampNum(cbRaw.monthlyCapUsd, base.cloudBudget.monthlyCapUsd, 10, 5000);
  const hardStopUsd = Math.min(monthlyCapUsd, clampNum(cbRaw.hardStopUsd, base.cloudBudget.hardStopUsd, 5, monthlyCapUsd));
  const warnPct = clampNum(cbRaw.warnPct, base.cloudBudget.warnPct, 10, 95);
  const criticalPct = Math.max(warnPct + 1, clampNum(cbRaw.criticalPct, base.cloudBudget.criticalPct, 15, 99));

  const baseById = new Map(base.projects.map((p) => [p.id, p]));
  const rawProjects = Array.isArray(obj.projects) ? obj.projects : base.projects;
  const seen = new Set<string>();
  const projects: ProjectComputeAllocation[] = [];

  for (const item of rawProjects) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    const id = String(p.id ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const fb = baseById.get(id) ?? {
      id,
      label: id,
      priority: 3,
      preferredTarget: 'auto' as ComputeTarget,
      gcpCpuCores: 4,
      gcpCpuPin: '10-15',
      allowGpuL4: false,
      allowVps: true,
      localMaxCpuPct: 300,
      localMaxRamGb: 4,
      monthlyBudgetShareUsd: 10,
      cloudPaused: false,
    };
    projects.push({
      id,
      label: typeof p.label === 'string' && p.label.trim() ? p.label.trim().slice(0, 60) : fb.label,
      priority: clampNum(p.priority, fb.priority, 1, 5),
      preferredTarget: sanitizeTarget(p.preferredTarget, fb.preferredTarget),
      gcpCpuCores: clampNum(p.gcpCpuCores, fb.gcpCpuCores, 0, 64),
      gcpCpuPin: typeof p.gcpCpuPin === 'string' && p.gcpCpuPin.trim() ? p.gcpCpuPin.trim().slice(0, 24) : fb.gcpCpuPin,
      allowGpuL4: typeof p.allowGpuL4 === 'boolean' ? p.allowGpuL4 : fb.allowGpuL4,
      allowVps: typeof p.allowVps === 'boolean' ? p.allowVps : fb.allowVps,
      localMaxCpuPct: clampNum(p.localMaxCpuPct, fb.localMaxCpuPct, 50, 1600),
      localMaxRamGb: clampNum(p.localMaxRamGb, fb.localMaxRamGb, 1, 128),
      monthlyBudgetShareUsd: clampNum(p.monthlyBudgetShareUsd, fb.monthlyBudgetShareUsd, 0, monthlyCapUsd),
      cloudPaused: typeof p.cloudPaused === 'boolean' ? p.cloudPaused : fb.cloudPaused,
      ...(typeof p.notes === 'string' && p.notes.trim()
        ? { notes: p.notes.trim().slice(0, 240) }
        : fb.notes
          ? { notes: fb.notes }
          : {}),
    });
  }

  if (projects.length === 0) {
    projects.push(...cloneDefaultConfig().projects);
  }

  return {
    schemaVersion: '1.0.0',
    localPc: {
      reserveCores: clampNum(lpRaw.reserveCores, base.localPc.reserveCores, 1, 64),
      reserveRamGb: clampNum(lpRaw.reserveRamGb, base.localPc.reserveRamGb, 1, 256),
      maxLocalBuilds: clampNum(lpRaw.maxLocalBuilds, base.localPc.maxLocalBuilds, 1, 12),
      maxLocalBrowsers: clampNum(lpRaw.maxLocalBrowsers, base.localPc.maxLocalBrowsers, 1, 8),
      maxLocalGpuJobs: clampNum(lpRaw.maxLocalGpuJobs, base.localPc.maxLocalGpuJobs, 1, 4),
      diskGoalFreeGb: clampNum(lpRaw.diskGoalFreeGb, base.localPc.diskGoalFreeGb, 20, 4000),
    },
    cloudBudget: {
      monthlyCapUsd,
      hardStopUsd,
      creditsOnly: typeof cbRaw.creditsOnly === 'boolean' ? cbRaw.creditsOnly : base.cloudBudget.creditsOnly,
      warnPct,
      criticalPct,
      gcpSharedLanes: clampNum(cbRaw.gcpSharedLanes, base.cloudBudget.gcpSharedLanes, 1, 16),
      gcpBrieluLanes: clampNum(cbRaw.gcpBrieluLanes, base.cloudBudget.gcpBrieluLanes, 1, 12),
      gpuIdleStopMins: clampNum(cbRaw.gpuIdleStopMins, base.cloudBudget.gpuIdleStopMins, 5, 180),
      promoCreditsRemainingUsd: clampUsd(cbRaw.promoCreditsRemainingUsd, base.cloudBudget.promoCreditsRemainingUsd, 0, 50000),
      promoCreditsBaselineSpendUsd: clampUsd(cbRaw.promoCreditsBaselineSpendUsd, base.cloudBudget.promoCreditsBaselineSpendUsd, 0, 50000),
      promoCreditsSafetyBufferUsd: clampUsd(cbRaw.promoCreditsSafetyBufferUsd, base.cloudBudget.promoCreditsSafetyBufferUsd, 0, 1000),
      promoCreditsExpiresAt: sanitizeIsoDate(cbRaw.promoCreditsExpiresAt, base.cloudBudget.promoCreditsExpiresAt),
      promoCreditsObservedAt: sanitizeIsoDate(cbRaw.promoCreditsObservedAt, base.cloudBudget.promoCreditsObservedAt),
    },
    projects,
    ...(typeof obj.updatedAt === 'string' && obj.updatedAt
      ? { updatedAt: obj.updatedAt }
      : base.updatedAt
        ? { updatedAt: base.updatedAt }
        : {}),
  };
}

function readMemInfoLinux(): {
  memTotalGb: number;
  memAvailableGb: number;
  swapTotalGb: number;
  swapFreeGb: number;
} | null {
  try {
    if (!existsSync('/proc/meminfo')) return null;
    const raw = readFileSync('/proc/meminfo', 'utf8');
    const vals: Record<string, number> = {};
    for (const line of raw.split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
      if (m) vals[m[1]] = Number(m[2]);
    }
    if (!vals.MemTotal) return null;
    const kbToGb = (kb: number) => kb / (1024 * 1024);
    return {
      memTotalGb: kbToGb(vals.MemTotal),
      memAvailableGb: kbToGb(vals.MemAvailable ?? vals.MemFree ?? 0),
      swapTotalGb: kbToGb(vals.SwapTotal ?? 0),
      swapFreeGb: kbToGb(vals.SwapFree ?? 0),
    };
  } catch {
    return null;
  }
}

function probeLocalGpu(): LocalGpuTelemetry | null {
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    ).trim();
    const first = out.split(/\r?\n/)[0];
    if (!first) return null;
    const parts = first.split(',').map((s) => s.trim());
    if (parts.length < 4) return null;
    const total = Number(parts[1]);
    const used = Number(parts[2]);
    const util = Number(parts[3]);
    if (!Number.isFinite(total)) return null;
    return {
      name: parts[0],
      memoryTotalMb: Math.round(total),
      memoryUsedMb: Number.isFinite(used) ? Math.round(used) : 0,
      utilizationPct: Number.isFinite(util) ? Math.round(util) : 0,
    };
  } catch {
    return null;
  }
}

export function readLiveLocalPcTelemetry(localPolicy: LocalPcPolicy, homePath = homedir()): LiveLocalPcTelemetry {
  const cpuCount = Math.max(1, cpus().length);
  const [l1, l5, l15] = loadavg();
  const mem = readMemInfoLinux();
  const memTotalGb = mem ? mem.memTotalGb : totalmem() / 1024 ** 3;
  const memAvailableGb = mem ? mem.memAvailableGb : freemem() / 1024 ** 3;
  const memUsedGb = Math.max(0, memTotalGb - memAvailableGb);
  const memUsedPct = memTotalGb > 0 ? round1((memUsedGb / memTotalGb) * 100) : 0;
  const swapTotalGb = mem ? mem.swapTotalGb : 0;
  const swapUsedGb = mem ? Math.max(0, mem.swapTotalGb - mem.swapFreeGb) : 0;
  const swapUsedPct = swapTotalGb > 0 ? round1((swapUsedGb / swapTotalGb) * 100) : 0;

  let diskTotalGb = 0;
  let diskFreeGb = 0;
  try {
    const fsStat = statfsSync(homePath);
    diskTotalGb = (fsStat.blocks * fsStat.bsize) / 1e9;
    diskFreeGb = (fsStat.bavail * fsStat.bsize) / 1e9;
  } catch {
    // Non-fatal
  }
  const diskUsedPct = diskTotalGb > 0 ? round1(((diskTotalGb - diskFreeGb) / diskTotalGb) * 100) : 0;
  const gpu = probeLocalGpu();

  const pressureReasons: string[] = [];
  if (memAvailableGb < localPolicy.reserveRamGb) {
    pressureReasons.push(`RAM disponible ${round1(memAvailableGb)} GiB < reserva ${localPolicy.reserveRamGb} GiB`);
  }
  if (swapTotalGb >= 1 && swapUsedPct >= 85) {
    pressureReasons.push(`Swap saturada (${swapUsedPct}%)`);
  }
  if (l1 >= Math.max(2, cpuCount - localPolicy.reserveCores)) {
    pressureReasons.push(`Carga CPU alta (load ${round1(l1)} / ${cpuCount} hilos)`);
  }
  if (diskFreeGb > 0 && diskFreeGb < localPolicy.diskGoalFreeGb) {
    pressureReasons.push(`Disco libre ${Math.round(diskFreeGb)} GB < meta ${localPolicy.diskGoalFreeGb} GB`);
  }

  const saturated =
    memAvailableGb < Math.max(2, localPolicy.reserveRamGb * 0.65) ||
    (swapTotalGb >= 1 && swapUsedPct >= 92) ||
    l1 >= cpuCount * 0.9;
  const pressure: LiveLocalPcTelemetry['pressure'] = saturated
    ? 'saturated'
    : pressureReasons.length > 0
      ? 'elevated'
      : 'healthy';

  return {
    cpuCount,
    load1m: round2(l1),
    load5m: round2(l5),
    load15m: round2(l15),
    memTotalGb: round1(memTotalGb),
    memAvailableGb: round1(memAvailableGb),
    memUsedGb: round1(memUsedGb),
    memUsedPct,
    swapTotalGb: round1(swapTotalGb),
    swapUsedGb: round1(swapUsedGb),
    swapUsedPct,
    diskTotalGb: round1(diskTotalGb),
    diskFreeGb: round1(diskFreeGb),
    diskUsedPct,
    gpu,
    pressure,
    pressureReasons,
  };
}

function readTrimmed(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    return readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function readGcpNode(dir: string, name: string, kind: 'cpu' | 'gpu', nowMs: number): LiveGcpNodeTelemetry {
  const statePath = join(dir, 'state');
  const rawState = readTrimmed(statePath) ?? 'sin estado (keeper no detectado)';
  let stateAgeSec: number | null = null;
  try {
    if (existsSync(statePath)) {
      stateAgeSec = Math.max(0, Math.round((nowMs - statSync(statePath).mtimeMs) / 1000));
    }
  } catch {
    stateAgeSec = null;
  }

  let status: LiveGcpNodeTelemetry['status'] = 'unknown';
  if (/\bup,/.test(rawState)) status = 'up';
  else if (/\bmaking,/.test(rawState)) status = 'making';
  else if (/\bnone:/.test(rawState)) status = 'none';

  const sizeRaw = readTrimmed(join(dir, 'size'));
  const vcpu = kind === 'gpu' ? 8 : sizeRaw && /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : null;
  const zone = readTrimmed(join(dir, 'zone'));
  const rateRaw = readTrimmed(join(dir, 'rate'));
  const rateUsdPerHour = rateRaw && /^[0-9]+(?:\.[0-9]+)?$/.test(rateRaw) ? Number(rateRaw) : null;

  const activeRequesters: string[] = [];
  const wantDir = join(dir, 'want');
  try {
    if (existsSync(wantDir)) {
      for (const f of readdirSync(wantDir)) {
        const full = join(wantDir, f);
        try {
          const st = statSync(full);
          if (st.isFile() && nowMs - st.mtimeMs <= 20 * 60_000) {
            activeRequesters.push(f);
          }
        } catch {
          continue;
        }
      }
      activeRequesters.sort();
    }
  } catch {
    // Non-fatal
  }

  return {
    name,
    kind,
    status,
    rawState,
    vcpu,
    zone,
    rateUsdPerHour,
    activeRequesters,
    stateAgeSec,
  };
}

function parseUseFile(usePath: string): { totalUsd: number; byRequester: Record<string, number> } {
  const byRequester: Record<string, number> = {};
  let totalUsd = 0;
  try {
    if (existsSync(usePath)) {
      const lines = readFileSync(usePath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+/);
        const mins = Number(parts[0]);
        if (!Number.isFinite(mins) || mins <= 0) continue;
        const whoRaw = parts[2] || 'unknown';
        const rateToken = parts[3] ?? '';
        const rate = /^[0-9]+(?:\.[0-9]+)?$/.test(rateToken) ? Number(rateToken) : 0.61;
        const usd = (mins * rate) / 60;
        totalUsd += usd;
        const names = whoRaw.split(',').filter(Boolean);
        const share = names.length > 0 ? usd / names.length : usd;
        for (const n of names.length > 0 ? names : ['unknown']) {
          byRequester[n] = round2((byRequester[n] ?? 0) + share);
        }
      }
    }
  } catch {
    // Non-fatal
  }
  return { totalUsd: round2(totalUsd), byRequester };
}

function parseMonthlyUse(gcpDir: string, now = new Date()): {
  monthKey: string;
  totalUsd: number;
  cumulativeUsd: number;
  byRequester: Record<string, number>;
} {
  const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const useDir = join(gcpDir, 'use');
  const current = parseUseFile(join(useDir, monthKey));
  let cumulativeUsd = current.totalUsd;

  try {
    if (existsSync(useDir)) {
      cumulativeUsd = 0;
      for (const name of readdirSync(useDir)) {
        if (!/^\d{4}-\d{2}$/.test(name)) continue;
        cumulativeUsd += name === monthKey ? current.totalUsd : parseUseFile(join(useDir, name)).totalUsd;
      }
    }
  } catch {
    cumulativeUsd = current.totalUsd;
  }

  return {
    monthKey,
    totalUsd: current.totalUsd,
    cumulativeUsd: round2(cumulativeUsd),
    byRequester: current.byRequester,
  };
}

export function evaluateCloudBudgetGuard(
  cloud: LiveCloudTelemetry,
  budget: CloudBudgetPolicy,
  nowMs = Date.now(),
): CloudBudgetGuardStatus {
  const monthlySpendUsd = Number.isFinite(cloud.monthlySpendUsd) ? Math.max(0, round2(cloud.monthlySpendUsd)) : 0;
  const cumulativeSpendUsd = Number.isFinite(cloud.cumulativeSpendUsd)
    ? Math.max(0, round2(cloud.cumulativeSpendUsd))
    : monthlySpendUsd;
  const monthlyCapUsd = Number.isFinite(budget.monthlyCapUsd) && budget.monthlyCapUsd > 0 ? budget.monthlyCapUsd : 200;
  const monthlyHardStopUsd = Math.min(
    monthlyCapUsd,
    Number.isFinite(budget.hardStopUsd) && budget.hardStopUsd > 0 ? budget.hardStopUsd : monthlyCapUsd,
  );
  const promoRemaining = Number.isFinite(budget.promoCreditsRemainingUsd)
    ? Math.max(0, round2(budget.promoCreditsRemainingUsd))
    : 0;
  const promoBaseline = Number.isFinite(budget.promoCreditsBaselineSpendUsd)
    ? Math.max(0, round2(budget.promoCreditsBaselineSpendUsd))
    : 0;
  const promoBuffer = Number.isFinite(budget.promoCreditsSafetyBufferUsd)
    ? Math.max(0, round2(budget.promoCreditsSafetyBufferUsd))
    : 0;

  const promoEnabled = Boolean(budget.creditsOnly) && promoRemaining > 0;
  let estimatedCreditsRemainingUsd: number | null = null;
  let safeCreditsSpendableNowUsd: number | null = null;
  let effectiveMonthlyHardStopUsd = monthlyHardStopUsd;
  let expired = false;
  let blockReason: string | null = null;
  const validExpiresAt = sanitizeIsoDate(budget.promoCreditsExpiresAt, '');
  const expiresAt = validExpiresAt || null;

  if (promoEnabled) {
    const spendSinceSnapshot = Math.max(0, round2(cumulativeSpendUsd - promoBaseline));
    estimatedCreditsRemainingUsd = Math.max(0, round2(promoRemaining - spendSinceSnapshot));
    safeCreditsSpendableNowUsd = Math.max(0, round2(estimatedCreditsRemainingUsd - promoBuffer));
    effectiveMonthlyHardStopUsd = round2(
      Math.min(monthlyHardStopUsd, round2(monthlySpendUsd + safeCreditsSpendableNowUsd)),
    );

    if (expiresAt) {
      const expMs = Date.parse(`${expiresAt}T23:59:59Z`);
      if (Number.isFinite(expMs) && nowMs > expMs) {
        expired = true;
        blockReason = `Créditos promocionales vencidos el ${expiresAt} (política solo créditos / USD 0 bolsillo).`;
      }
    }
    if (!blockReason && safeCreditsSpendableNowUsd <= 0) {
      blockReason = `Créditos promocionales en colchón de seguridad: quedan ~USD ${estimatedCreditsRemainingUsd.toFixed(2)} (colchón USD ${promoBuffer.toFixed(2)}; vencen ${expiresAt ?? 'sin fecha'}).`;
    }
  }

  if (!blockReason && monthlySpendUsd >= effectiveMonthlyHardStopUsd) {
    blockReason = `Tope cloud alcanzado: USD ${monthlySpendUsd.toFixed(2)} >= hard stop efectivo USD ${effectiveMonthlyHardStopUsd.toFixed(2)} (límite mensual USD ${monthlyCapUsd} solo créditos).`;
  }

  return {
    monthlySpendUsd,
    monthlyCapUsd,
    monthlyHardStopUsd,
    cumulativeSpendUsd,
    promoEnabled,
    estimatedCreditsRemainingUsd,
    safeCreditsSpendableNowUsd,
    effectiveMonthlyHardStopUsd,
    expiresAt,
    expired,
    blocked: Boolean(blockReason),
    blockReason,
  };
}

function countLiveQueueFiles(dir: string): number {
  try {
    if (!existsSync(dir)) return 0;
    let count = 0;
    for (const name of readdirSync(dir)) {
      const pidMatch = /-(\d+)$/.exec(name);
      if (pidMatch) {
        const pid = Number(pidMatch[1]);
        if (!isPidAlive(pid)) continue;
      }
      count += 1;
    }
    return count;
  } catch {
    return 0;
  }
}

export function readLiveCloudTelemetry(opts?: {
  gcpDir?: string;
  remoteRunCacheDir?: string;
  brieluCacheDir?: string;
  a3dQueueDir?: string;
  nowMs?: number;
}): LiveCloudTelemetry {
  const home = homedir();
  const nowMs = opts?.nowMs ?? Date.now();
  const gcpDir = opts?.gcpDir ?? join(home, '.cache', 'kernel-plan', 'gcp');
  const remoteRunCacheDir = opts?.remoteRunCacheDir ?? join(home, '.cache', 'remote-run');
  const brieluCacheDir = opts?.brieluCacheDir ?? join(home, '.cache', 'brielu-v3');
  const a3dQueueDir = opts?.a3dQueueDir ?? join(home, '.cache', 'a3d', 'fila');

  const gcpCpu = readGcpNode(gcpDir, 'kernel-tests-1', 'cpu', nowMs);
  const gcpGpu = readGcpNode(join(gcpDir, 'placa'), 'kernel-placa-1', 'gpu', nowMs);
  const usage = parseMonthlyUse(gcpDir, new Date(nowMs));

  const sinVpsPath = join(remoteRunCacheDir, 'sin-vps');
  const vpsPaused = existsSync(sinVpsPath);
  const pauseReason = vpsPaused ? readTrimmed(sinVpsPath) || 'pausado' : null;

  return {
    gcpCpu,
    gcpGpu,
    vps: {
      name: 'carbon-vps',
      paused: vpsPaused,
      pauseReason,
      vcpu: 3,
      ramGb: 3.5,
    },
    monthlySpendUsd: usage.totalUsd,
    cumulativeSpendUsd: usage.cumulativeUsd,
    monthlyMonthKey: usage.monthKey,
    spendByRequester: usage.byRequester,
    externalQueues: {
      brieluCloudClosed: existsSync(join(brieluCacheDir, 'nube-cerrada')),
      brieluQueueCount: countLiveQueueFiles(join(brieluCacheDir, 'remoto.fila')),
      a3dQueueCount: countLiveQueueFiles(a3dQueueDir),
    },
  };
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function resolveGcpPinGroup(projectId: string, cfg: ComputeConfig): GcpCpuPinGroup {
  const normalized = projectId.trim().toLowerCase();
  const proj = cfg.projects.find((p) => p.id === normalized);
  const pin = proj?.gcpCpuPin?.trim() ?? '';
  if (pin.startsWith('0-') || pin === '0' || (!proj && normalized === 'brielu')) {
    return '0-9';
  }
  return '10-15';
}

/**
 * Carbon VPS (`remote-run --vps`) only provides Node, Go, and Python (no .NET 9 or Godot).
 * Commands that require .NET or Godot must stay on GCP CPU or local PC instead of auto-spilling to VPS.
 */
export function isVpsCompatibleCommand(shellCommand?: string): boolean {
  if (!shellCommand || !shellCommand.trim()) return true;
  if (
    /\b(dotnet|godot(?:4|-mono|-headless|_headless)?|msbuild|probar\.sh|capturar-matriz\.sh|export-(?:linux|windows|macos)\.(?:sh|ps1))\b/i.test(
      shellCommand,
    )
  ) {
    return false;
  }
  if (/\.(?:csproj|fsproj|vbproj|sln|godot)\b/i.test(shellCommand)) {
    return false;
  }
  return true;
}

const VALID_POOL_SET = new Set<string>(ALL_LEASE_POOLS);

function sanitizePid(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return null;
  return raw;
}

function sanitizeLeaseEntry(raw: unknown): GlobalComputeLease | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const pool = typeof raw.pool === 'string' ? raw.pool.trim() : '';
  const project = typeof raw.project === 'string' ? raw.project.trim().toLowerCase() : '';
  const holder = typeof raw.holder === 'string' ? raw.holder.trim() : '';
  const expiresAt = typeof raw.expiresAt === 'string' ? raw.expiresAt.trim() : '';
  if (!id || !VALID_POOL_SET.has(pool) || !project || !holder) return null;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return null;
  const acquiredAt =
    typeof raw.acquiredAt === 'string' && Number.isFinite(Date.parse(raw.acquiredAt))
      ? raw.acquiredAt
      : new Date(expMs).toISOString();
  const pinGroup: GcpCpuPinGroup | undefined =
    raw.pinGroup === '0-9' || raw.pinGroup === '10-15' ? raw.pinGroup : undefined;
  return {
    id,
    pool: pool as LeasePoolName,
    ...(pinGroup ? { pinGroup } : {}),
    project,
    holder,
    tool: typeof raw.tool === 'string' && raw.tool.trim() ? raw.tool.trim() : 'unknown',
    pid: sanitizePid(raw.pid),
    ...(typeof raw.command === 'string' && raw.command.trim() ? { command: raw.command.trim().slice(0, 160) } : {}),
    acquiredAt,
    expiresAt,
  };
}

function sanitizeWaiterEntry(raw: unknown): GlobalComputeWaiter | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const pool = typeof raw.pool === 'string' ? raw.pool.trim() : '';
  const project = typeof raw.project === 'string' ? raw.project.trim().toLowerCase() : '';
  const holder = typeof raw.holder === 'string' ? raw.holder.trim() : '';
  const expiresAt = typeof raw.expiresAt === 'string' ? raw.expiresAt.trim() : '';
  if (!id || !VALID_POOL_SET.has(pool) || !project || !holder) return null;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return null;
  const queuedAt =
    typeof raw.queuedAt === 'string' && Number.isFinite(Date.parse(raw.queuedAt))
      ? raw.queuedAt
      : new Date(expMs).toISOString();
  const pinGroup: GcpCpuPinGroup | undefined =
    raw.pinGroup === '0-9' || raw.pinGroup === '10-15' ? raw.pinGroup : undefined;
  return {
    id,
    pool: pool as LeasePoolName,
    ...(pinGroup ? { pinGroup } : {}),
    project,
    holder,
    tool: typeof raw.tool === 'string' && raw.tool.trim() ? raw.tool.trim() : 'unknown',
    pid: sanitizePid(raw.pid),
    ...(typeof raw.command === 'string' && raw.command.trim() ? { command: raw.command.trim().slice(0, 160) } : {}),
    queuedAt,
    expiresAt,
  };
}

function isActiveRecord(rec: { expiresAt: string; pid: number | null }, nowMs: number): boolean {
  const exp = Date.parse(rec.expiresAt);
  if (!Number.isFinite(exp) || exp <= nowMs) return false;
  if (rec.pid !== null && !isPidAlive(rec.pid)) return false;
  return true;
}

function writeAtomicJson(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = atomicTempPath(filePath);
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export class ComputeStore {
  readonly filePath: string;
  readonly leasesPath: string;
  readonly waitersPath: string;
  private readonly leaseLockPath: string;
  private cached: ComputeConfig;
  private lastMtimeMs = 0;

  constructor(
    dataDir: string,
    private readonly telemetryOpts?: {
      gcpDir?: string;
      remoteRunCacheDir?: string;
      brieluCacheDir?: string;
      a3dQueueDir?: string;
    },
  ) {
    this.filePath = join(dataDir, 'compute.json');
    this.leasesPath = join(dataDir, 'leases.json');
    this.waitersPath = join(dataDir, 'waiters.json');
    this.leaseLockPath = join(dataDir, 'leases.lock');
    this.cached = cloneDefaultConfig();
    this.reloadFromDisk();
  }

  getConfig(): ComputeConfig {
    this.reloadIfChanged();
    return this.cached;
  }

  updateConfig(patch: unknown): ComputeConfig {
    const base = this.getConfig();
    const merged = normalizeComputeConfig(patch, base);
    merged.updatedAt = new Date().toISOString();
    this.saveConfig(merged);
    return this.cached;
  }

  resetConfig(): ComputeConfig {
    const fresh = cloneDefaultConfig();
    fresh.updatedAt = new Date().toISOString();
    this.saveConfig(fresh);
    return this.cached;
  }

  gcpPinCapacity(pinGroup: GcpCpuPinGroup, cfg = this.getConfig()): number {
    return pinGroup === '0-9' ? cfg.cloudBudget.gcpBrieluLanes : cfg.cloudBudget.gcpSharedLanes;
  }

  poolCapacity(pool: LeasePoolName, cfg = this.getConfig()): number {
    switch (pool) {
      case 'local-build':
        return cfg.localPc.maxLocalBuilds;
      case 'local-browser':
        return cfg.localPc.maxLocalBrowsers;
      case 'local-gpu':
        return cfg.localPc.maxLocalGpuJobs;
      case 'gcp-cpu':
        return cfg.cloudBudget.gcpBrieluLanes + cfg.cloudBudget.gcpSharedLanes;
      case 'gcp-gpu':
        return 1;
      case 'vps':
        return 1;
    }
  }

  listWaiters(nowMs = Date.now()): GlobalComputeWaiter[] {
    const { entries: raw, hadMalformed } = this.readWaitersRawChecked();
    const active = raw.filter((w) => isActiveRecord(w, nowMs));
    if (hadMalformed || active.length !== raw.length) {
      this.withLeaseLock(() => {
        const latest = this.readWaitersRaw().filter((w) => isActiveRecord(w, nowMs));
        this.writeWaitersRaw(latest);
      });
    }
    return active;
  }

  registerWaiter(params: {
    pool: LeasePoolName;
    project: string;
    holder: string;
    tool?: string;
    pid?: number | null;
    command?: string;
    waitSeconds?: number;
  }): GlobalComputeWaiter {
    const cfg = this.getConfig();
    const normalizedProject = params.project.trim().toLowerCase() || 'general';
    const pinGroup = params.pool === 'gcp-cpu' ? resolveGcpPinGroup(normalizedProject, cfg) : undefined;
    const waitSec = clampNum(params.waitSeconds, 600, 0, 24 * 3600);
    const ttlSec = clampNum(waitSec + 60, 660, 30, 24 * 3600);
    return this.withLeaseLock(() => {
      const nowMs = Date.now();
      const active = this.readWaitersRaw().filter((w) => isActiveRecord(w, nowMs));
      const waiter: GlobalComputeWaiter = {
        id: `wait-${randomUUID().slice(0, 8)}`,
        pool: params.pool,
        ...(pinGroup ? { pinGroup } : {}),
        project: normalizedProject,
        holder: params.holder.trim() || 'agent',
        tool: params.tool?.trim() || 'antigravity',
        pid: sanitizePid(params.pid),
        ...(params.command?.trim() ? { command: params.command.trim().slice(0, 160) } : {}),
        queuedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
      };
      active.push(waiter);
      this.writeWaitersRaw(active);
      return waiter;
    });
  }

  unregisterWaiter(idOrHolder: string): { removed: boolean; count: number } {
    return this.withLeaseLock(() => {
      const active = this.readWaitersRaw();
      const next = active.filter((w) => w.id !== idOrHolder && w.holder !== idOrHolder);
      const count = active.length - next.length;
      if (count > 0) this.writeWaitersRaw(next);
      return { removed: count > 0, count };
    });
  }

  listLeases(nowMs = Date.now()): GlobalComputeLease[] {
    const { entries: raw, hadMalformed } = this.readLeasesRawChecked();
    const active = raw.filter((l) => isActiveRecord(l, nowMs));
    if (hadMalformed || active.length !== raw.length) {
      this.withLeaseLock(() => {
        const latest = this.readLeasesRaw().filter((l) => isActiveRecord(l, nowMs));
        this.writeLeasesRaw(latest);
      });
    }
    return active;
  }

  acquireLease(params: {
    pool: LeasePoolName;
    project: string;
    holder: string;
    tool?: string;
    pid?: number | null;
    command?: string;
    ttlSeconds?: number;
  }): { acquired: boolean; lease?: GlobalComputeLease; reason?: string; activeHolders: string[] } {
    const cfg = this.getConfig();
    const normalizedProject = params.project.trim().toLowerCase() || 'general';
    const cap = this.poolCapacity(params.pool, cfg);
    const ttlSec = clampNum(params.ttlSeconds, 1800, 30, 24 * 3600);

    // Guardrail check for cloud pools
    if (params.pool === 'gcp-gpu' || params.pool === 'gcp-cpu') {
      const proj = cfg.projects.find((p) => p.id === normalizedProject);
      if (proj?.cloudPaused) {
        return {
          acquired: false,
          reason: `Proyecto "${normalizedProject}" tiene cloud pausado en compute.json.`,
          activeHolders: [],
        };
      }
      if (params.pool === 'gcp-gpu' && proj && !proj.allowGpuL4) {
        return {
          acquired: false,
          reason: `Proyecto "${normalizedProject}" no tiene habilitado el uso de GPU L4 en compute.json.`,
          activeHolders: [],
        };
      }
      const cloud = readLiveCloudTelemetry(this.telemetryOpts);
      const guard = evaluateCloudBudgetGuard(cloud, cfg.cloudBudget);
      if (guard.blocked) {
        return {
          acquired: false,
          reason: guard.blockReason ?? `Tope cloud alcanzado: USD ${cloud.monthlySpendUsd} >= hard stop USD ${guard.effectiveMonthlyHardStopUsd}.`,
          activeHolders: [],
        };
      }
    }

    return this.withLeaseLock(() => {
      const nowMs = Date.now();
      const active = this.readLeasesRaw().filter((l) => isActiveRecord(l, nowMs));
      const inPool = active.filter((l) => l.pool === params.pool);
      const pinGroup = params.pool === 'gcp-cpu' ? resolveGcpPinGroup(normalizedProject, cfg) : undefined;
      if (params.pool === 'gcp-cpu' && pinGroup) {
        const pinCap = this.gcpPinCapacity(pinGroup, cfg);
        const inPin = inPool.filter((l) => (l.pinGroup ?? resolveGcpPinGroup(l.project, cfg)) === pinGroup);
        if (inPin.length >= pinCap) {
          this.writeLeasesRaw(active);
          return {
            acquired: false,
            reason: `Pool "gcp-cpu" (pin ${pinGroup}) ocupado (${inPin.length}/${pinCap}): ${inPin.map((l) => `${l.project}/${l.holder}`).join(', ')}`,
            activeHolders: inPin.map((l) => `${l.project}/${l.holder}`),
          };
        }
      } else if (inPool.length >= cap) {
        this.writeLeasesRaw(active);
        return {
          acquired: false,
          reason: `Pool "${params.pool}" ocupado (${inPool.length}/${cap}): ${inPool.map((l) => `${l.project}/${l.holder}`).join(', ')}`,
          activeHolders: inPool.map((l) => `${l.project}/${l.holder}`),
        };
      }
      const lease: GlobalComputeLease = {
        id: `lease-${randomUUID().slice(0, 8)}`,
        pool: params.pool,
        ...(pinGroup ? { pinGroup } : {}),
        project: normalizedProject,
        holder: params.holder.trim() || 'agent',
        tool: params.tool?.trim() || 'antigravity',
        pid: sanitizePid(params.pid),
        ...(params.command?.trim() ? { command: params.command.trim().slice(0, 160) } : {}),
        acquiredAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
      };
      active.push(lease);
      this.writeLeasesRaw(active);
      return {
        acquired: true,
        lease,
        activeHolders: [...inPool, lease].map((l) => `${l.project}/${l.holder}`),
      };
    });
  }

  releaseLease(idOrHolder: string): { released: boolean; count: number } {
    return this.withLeaseLock(() => {
      const active = this.readLeasesRaw();
      const next = active.filter((l) => l.id !== idOrHolder && l.holder !== idOrHolder);
      const count = active.length - next.length;
      if (count > 0) this.writeLeasesRaw(next);
      return { released: count > 0, count };
    });
  }

  recommendRoute(
    projectId: string,
    profile: ComputeProfile = 'auto',
    opts?: { command?: string },
  ): RouteRecommendation {
    const normalizedProject = projectId.trim().toLowerCase() || 'general';
    const cfg = this.getConfig();
    const localPc = readLiveLocalPcTelemetry(cfg.localPc);
    const cloud = readLiveCloudTelemetry(this.telemetryOpts);
    const leases = this.listLeases();
    const proj = cfg.projects.find((p) => p.id === normalizedProject);
    const pinGroup = resolveGcpPinGroup(normalizedProject, cfg);
    const warnings: string[] = [];
    projectId = normalizedProject;

    const poolUsage = (pool: LeasePoolName) => {
      if (pool === 'gcp-cpu') {
        const used = leases.filter(
          (l) => l.pool === 'gcp-cpu' && (l.pinGroup ?? resolveGcpPinGroup(l.project, cfg)) === pinGroup,
        ).length;
        return { used, cap: this.gcpPinCapacity(pinGroup, cfg) };
      }
      return {
        used: leases.filter((l) => l.pool === pool).length,
        cap: this.poolCapacity(pool, cfg),
      };
    };

    const budgetGuard = evaluateCloudBudgetGuard(cloud, cfg.cloudBudget);
    const budgetRatioPct =
      cfg.cloudBudget.monthlyCapUsd > 0 ? (cloud.monthlySpendUsd / cfg.cloudBudget.monthlyCapUsd) * 100 : 0;
    const budgetBlocked = budgetGuard.blocked;
    const cloudClosedForProject =
      Boolean(proj?.cloudPaused) || (projectId === 'brielu' && cloud.externalQueues.brieluCloudClosed);

    if (budgetGuard.blocked && budgetGuard.blockReason) {
      warnings.push(budgetGuard.blockReason);
    } else if (budgetRatioPct >= cfg.cloudBudget.criticalPct) {
      warnings.push(
        `Presupuesto cloud en zona crítica: USD ${cloud.monthlySpendUsd} / USD ${cfg.cloudBudget.monthlyCapUsd} (${Math.round(budgetRatioPct)}%).`,
      );
    } else if (budgetRatioPct >= cfg.cloudBudget.warnPct) {
      warnings.push(
        `Presupuesto cloud en alerta: USD ${cloud.monthlySpendUsd} / USD ${cfg.cloudBudget.monthlyCapUsd} (${Math.round(budgetRatioPct)}%).`,
      );
    }
    if (
      budgetGuard.promoEnabled &&
      !budgetGuard.blocked &&
      budgetGuard.safeCreditsSpendableNowUsd !== null &&
      budgetGuard.safeCreditsSpendableNowUsd <= 30
    ) {
      warnings.push(
        `Saldo promocional bajo: ~USD ${budgetGuard.estimatedCreditsRemainingUsd?.toFixed(2)} restantes (utilizable seguro: USD ${budgetGuard.safeCreditsSpendableNowUsd.toFixed(2)} antes del colchón).`,
      );
    }
    if (localPc.pressure !== 'healthy') {
      warnings.push(`PC local ${localPc.pressure}: ${localPc.pressureReasons.join(' · ')}`);
    }

    const prefixFor = (target: Exclude<ComputeTarget, 'auto'>, pool: LeasePoolName): string => {
      if (target === 'gcp-gpu') {
        return `cc-lease run ${pool} --project ${projectId} -- remote-run --placa <repo> '<cmd>'`;
      }
      if (target === 'gcp-cpu') {
        if (projectId === 'brielu') {
          return `~/.cache/brielu-v3/remoto.sh <repo> '<cmd>'`;
        }
        return `cc-lease run ${pool} --project ${projectId} -- remote-run <repo> '<cmd>'`;
      }
      if (target === 'vps') {
        return `cc-lease run ${pool} --project ${projectId} -- remote-run --vps <repo> '<cmd>'`;
      }
      const cpuPct = proj?.localMaxCpuPct ?? 400;
      const ramGb = proj?.localMaxRamGb ?? 6;
      return `cc-lease run ${pool} --project ${projectId} -- systemd-run --user --scope --quiet -p CPUQuota=${cpuPct}% -p MemoryMax=${ramGb}G -p MemorySwapMax=0 -- <cmd>`;
    };

    // 1. GPU workload
    if (profile === 'heavy-gpu') {
      const canUseL4 = (!proj || proj.allowGpuL4) && !cloudClosedForProject && !budgetBlocked;
      if (canUseL4) {
        const u = poolUsage('gcp-gpu');
        return {
          project: projectId,
          profile,
          target: 'gcp-gpu',
          pool: 'gcp-gpu',
          allowed: u.used < u.cap,
          reason: `GPU L4 habilitada para ${projectId} (USD ${cloud.monthlySpendUsd}/${cfg.cloudBudget.monthlyCapUsd}; estado actual: ${cloud.gcpGpu.status}). Recordá usar --traer para preservar resultados.`,
          warnings,
          suggestedPrefix: prefixFor('gcp-gpu', 'gcp-gpu'),
          poolUsed: u.used,
          poolCapacity: u.cap,
        };
      }
      const uLocal = poolUsage('local-gpu');
      return {
        project: projectId,
        profile,
        target: 'local',
        pool: 'local-gpu',
        allowed: uLocal.used < uLocal.cap,
        reason: budgetBlocked
          ? `${budgetGuard.blockReason ?? `Tope cloud alcanzado (USD ${cloud.monthlySpendUsd}/${budgetGuard.effectiveMonthlyHardStopUsd})`} — fallback a GPU local por fila.`
          : `GPU L4 no habilitada o cloud pausado para ${projectId} — usar GPU local (GTX 1060) con lease exclusivo.`,
        warnings,
        suggestedPrefix: prefixFor('local', 'local-gpu'),
        poolUsed: uLocal.used,
        poolCapacity: uLocal.cap,
      };
    }

    // 2. Light workload -> local PC unless saturated and cloud is already up
    if (profile === 'light') {
      if (localPc.pressure === 'saturated' && !cloudClosedForProject && !budgetBlocked && cloud.gcpCpu.status === 'up') {
        const u = poolUsage('gcp-cpu');
        const canSpillVps =
          u.used >= u.cap &&
          (!proj || proj.allowVps) &&
          !cloud.vps.paused &&
          isVpsCompatibleCommand(opts?.command);
        if (canSpillVps) {
          const uVps = poolUsage('vps');
          if (uVps.used < uVps.cap) {
            return {
              project: projectId,
              profile,
              target: 'vps',
              pool: 'vps',
              allowed: true,
              spilledOverFrom: 'gcp-cpu',
              reason: `Auto-spillover a Carbon VPS: PC saturada y gcp-cpu (pin ${pinGroup}) lleno (${u.used}/${u.cap}), VPS libre (${uVps.used}/${uVps.cap}).`,
              warnings,
              suggestedPrefix: prefixFor('vps', 'vps'),
              poolUsed: uVps.used,
              poolCapacity: uVps.cap,
            };
          }
        }
        return {
          project: projectId,
          profile,
          target: 'gcp-cpu',
          pool: 'gcp-cpu',
          pinGroup,
          allowed: u.used < u.cap,
          reason: `PC local saturada (${localPc.pressureReasons.join(', ')}) y VM CPU ya encendida — derivar a gcp-cpu (pin ${pinGroup}).`,
          warnings,
          suggestedPrefix: prefixFor('gcp-cpu', 'gcp-cpu'),
          poolUsed: u.used,
          poolCapacity: u.cap,
        };
      }
      const u = poolUsage('local-build');
      return {
        project: projectId,
        profile,
        target: 'local',
        pool: 'local-build',
        allowed: u.used < u.cap,
        reason: `Tarea liviana en PC local bajo techo cgroup (${proj?.localMaxCpuPct ?? 400}% CPU, ${proj?.localMaxRamGb ?? 6}G RAM, swap 0).`,
        warnings,
        suggestedPrefix: prefixFor('local', 'local-build'),
        poolUsed: u.used,
        poolCapacity: u.cap,
      };
    }

    // 3. Heavy CPU or Auto: Google Cloud first -> VPS second -> local PC third (matching owner's rule!)
    const wantsCloudFirst =
      profile === 'heavy-cpu' ||
      proj?.preferredTarget === 'gcp-cpu' ||
      localPc.pressure !== 'healthy';

    if (wantsCloudFirst && !cloudClosedForProject && !budgetBlocked) {
      const u = poolUsage('gcp-cpu');
      const canSpillVps =
        u.used >= u.cap &&
        (!proj || proj.allowVps) &&
        !cloud.vps.paused &&
        isVpsCompatibleCommand(opts?.command);
      if (canSpillVps) {
        const uVps = poolUsage('vps');
        if (uVps.used < uVps.cap) {
          return {
            project: projectId,
            profile,
            target: 'vps',
            pool: 'vps',
            allowed: true,
            spilledOverFrom: 'gcp-cpu',
            reason: `Auto-spillover a Carbon VPS: gcp-cpu (pin ${pinGroup}) lleno (${u.used}/${u.cap}) y VPS libre (${uVps.used}/${uVps.cap}).`,
            warnings,
            suggestedPrefix: prefixFor('vps', 'vps'),
            poolUsed: uVps.used,
            poolCapacity: uVps.cap,
          };
        }
      }
      return {
        project: projectId,
        profile,
        target: 'gcp-cpu',
        pool: 'gcp-cpu',
        pinGroup,
        allowed: u.used < u.cap,
        reason: `Prioridad Google Cloud CPU (${cloud.gcpCpu.status}, ${cloud.gcpCpu.vcpu ?? 16} vCPU, pin ${pinGroup}, ${u.used}/${u.cap} carriles, gasto mes USD ${cloud.monthlySpendUsd}/${cfg.cloudBudget.monthlyCapUsd}).`,
        warnings,
        suggestedPrefix: prefixFor('gcp-cpu', 'gcp-cpu'),
        poolUsed: u.used,
        poolCapacity: u.cap,
      };
    }

    if ((!proj || proj.allowVps) && !cloudClosedForProject && !cloud.vps.paused) {
      const u = poolUsage('vps');
      return {
        project: projectId,
        profile,
        target: 'vps',
        pool: 'vps',
        allowed: u.used < u.cap,
        reason: `Fallback a Carbon VPS (${cloud.vps.vcpu} vCPU, ${cloud.vps.ramGb} GB RAM, 1 orden a la vez).`,
        warnings,
        suggestedPrefix: prefixFor('vps', 'vps'),
        poolUsed: u.used,
        poolCapacity: u.cap,
      };
    }

    const u = poolUsage('local-build');
    return {
      project: projectId,
      profile,
      target: 'local',
      pool: 'local-build',
      allowed: u.used < u.cap,
      reason: `Ejecución local controlada por lease (${u.used}/${u.cap}) y techo cgroup (${proj?.localMaxCpuPct ?? 400}% CPU, ${proj?.localMaxRamGb ?? 6}G RAM).`,
      warnings,
      suggestedPrefix: prefixFor('local', 'local-build'),
      poolUsed: u.used,
      poolCapacity: u.cap,
    };
  }

  getSnapshot(nowMs = Date.now()): ComputeSnapshot {
    const config = this.getConfig();
    const localPc = readLiveLocalPcTelemetry(config.localPc);
    const cloud = readLiveCloudTelemetry({ ...this.telemetryOpts, nowMs });
    const budgetGuard = evaluateCloudBudgetGuard(cloud, config.cloudBudget, nowMs);
    const gcpDir = this.telemetryOpts?.gcpDir ?? join(homedir(), '.cache', 'kernel-plan', 'gcp');
    const analytics = computeBurnAnalytics({
      gcpDir,
      cloud,
      budgetGuard,
      budgetPolicy: config.cloudBudget,
      nowMs,
    });
    const leases = this.listLeases(nowMs);
    const waiters = this.listWaiters(nowMs);
    const poolStatus = {} as ComputeSnapshot['poolStatus'];
    for (const pool of ALL_LEASE_POOLS) {
      const active = leases.filter((l) => l.pool === pool);
      const queued = waiters.filter((w) => w.pool === pool).length;
      poolStatus[pool] = {
        used: active.length,
        capacity: this.poolCapacity(pool, config),
        queued,
        holders: active.map((l) => `${l.project}/${l.holder} (${l.tool})`),
      };
    }
    const gcpCpuPins = {} as ComputeSnapshot['gcpCpuPins'];
    for (const pin of ['0-9', '10-15'] as GcpCpuPinGroup[]) {
      const activePin = leases.filter(
        (l) => l.pool === 'gcp-cpu' && (l.pinGroup ?? resolveGcpPinGroup(l.project, config)) === pin,
      );
      const queuedPin = waiters.filter(
        (w) => w.pool === 'gcp-cpu' && (w.pinGroup ?? resolveGcpPinGroup(w.project, config)) === pin,
      ).length;
      gcpCpuPins[pin] = {
        used: activePin.length,
        capacity: this.gcpPinCapacity(pin, config),
        queued: queuedPin,
        holders: activePin.map((l) => `${l.project}/${l.holder} (${l.tool})`),
      };
    }
    return {
      config,
      defaults: cloneDefaultConfig(),
      filePath: this.filePath,
      leasesPath: this.leasesPath,
      capturedAt: new Date(nowMs).toISOString(),
      localPc,
      cloud,
      budgetGuard,
      analytics,
      leases,
      waiters,
      poolStatus,
      gcpCpuPins,
    };
  }

  private reloadIfChanged(): void {
    try {
      if (!existsSync(this.filePath)) {
        if (this.lastMtimeMs !== 0) {
          this.cached = cloneDefaultConfig();
          this.lastMtimeMs = 0;
        }
        return;
      }
      const st = statSync(this.filePath);
      if (st.mtimeMs !== this.lastMtimeMs) this.reloadFromDisk();
    } catch {
      // Keep cached
    }
  }

  private reloadFromDisk(): void {
    try {
      if (!existsSync(this.filePath)) {
        this.cached = cloneDefaultConfig();
        this.lastMtimeMs = 0;
        return;
      }
      const st = statSync(this.filePath);
      const rawText = readFileSync(this.filePath, 'utf8');
      if (!rawText.trim()) {
        this.cached = cloneDefaultConfig();
        return;
      }
      const parsed: unknown = JSON.parse(rawText);
      if (!isPlainObject(parsed)) {
        this.cached = cloneDefaultConfig();
        return;
      }
      this.cached = normalizeComputeConfig(parsed, DEFAULT_COMPUTE_CONFIG);
      this.lastMtimeMs = st.mtimeMs;
    } catch {
      this.cached = cloneDefaultConfig();
    }
  }

  private saveConfig(cfg: ComputeConfig): void {
    writeAtomicJson(this.filePath, cfg);
    this.cached = cfg;
    try {
      this.lastMtimeMs = statSync(this.filePath).mtimeMs;
    } catch {
      this.lastMtimeMs = Date.now();
    }
  }

  private readLeasesRawChecked(): { entries: GlobalComputeLease[]; hadMalformed: boolean } {
    try {
      if (!existsSync(this.leasesPath)) return { entries: [], hadMalformed: false };
      const rawText = readFileSync(this.leasesPath, 'utf8');
      if (!rawText.trim()) return { entries: [], hadMalformed: true };
      const parsed: unknown = JSON.parse(rawText);
      if (!Array.isArray(parsed)) return { entries: [], hadMalformed: true };
      const entries: GlobalComputeLease[] = [];
      let hadMalformed = false;
      for (const item of parsed) {
        const clean = sanitizeLeaseEntry(item);
        if (clean) entries.push(clean);
        else hadMalformed = true;
      }
      return { entries, hadMalformed };
    } catch {
      return { entries: [], hadMalformed: false };
    }
  }

  private readLeasesRaw(): GlobalComputeLease[] {
    return this.readLeasesRawChecked().entries;
  }

  private writeLeasesRaw(leases: GlobalComputeLease[]): void {
    writeAtomicJson(this.leasesPath, leases);
  }

  private readWaitersRawChecked(): { entries: GlobalComputeWaiter[]; hadMalformed: boolean } {
    try {
      if (!existsSync(this.waitersPath)) return { entries: [], hadMalformed: false };
      const rawText = readFileSync(this.waitersPath, 'utf8');
      if (!rawText.trim()) return { entries: [], hadMalformed: true };
      const parsed: unknown = JSON.parse(rawText);
      if (!Array.isArray(parsed)) return { entries: [], hadMalformed: true };
      const entries: GlobalComputeWaiter[] = [];
      let hadMalformed = false;
      for (const item of parsed) {
        const clean = sanitizeWaiterEntry(item);
        if (clean) entries.push(clean);
        else hadMalformed = true;
      }
      return { entries, hadMalformed };
    } catch {
      return { entries: [], hadMalformed: false };
    }
  }

  private readWaitersRaw(): GlobalComputeWaiter[] {
    return this.readWaitersRawChecked().entries;
  }

  private writeWaitersRaw(waiters: GlobalComputeWaiter[]): void {
    writeAtomicJson(this.waitersPath, waiters);
  }

  private isLockStaleOrDead(): boolean {
    try {
      const st = statSync(this.leaseLockPath);
      const ageMs = Date.now() - st.mtimeMs;
      if (ageMs > 10_000) return true;
      // Avoid racing an active holder between openSync('wx') and writeSync(metadata).
      if (ageMs < 50) return false;
      const content = readFileSync(this.leaseLockPath, 'utf8').trim();
      if (!content) return false;
      const firstLine = content.split(/\r?\n/)[0]?.trim() ?? '';
      let ownerPid: number | null = null;
      if (/^\d+$/.test(firstLine)) {
        ownerPid = Number(firstLine);
      } else if (content.startsWith('{')) {
        const parsed: unknown = JSON.parse(content);
        if (isPlainObject(parsed) && typeof parsed.pid === 'number') {
          ownerPid = sanitizePid(parsed.pid);
        }
      }
      if (ownerPid !== null && !isPidAlive(ownerPid)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private withLeaseLock<T>(fn: () => T): T {
    mkdirSync(dirname(this.leaseLockPath), { recursive: true });
    const deadline = Date.now() + 3000;
    const token = randomUUID();
    let fd: number | null = null;
    while (fd === null) {
      try {
        fd = openSync(this.leaseLockPath, 'wx');
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() }) + '\n');
        } catch {
          // Best-effort metadata write
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        // Break stale lock (>10s) or lock held by a dead PID
        try {
          if (this.isLockStaleOrDead()) {
            unlinkSync(this.leaseLockPath);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for global compute lease lock');
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    try {
      return fn();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      try {
        // Only remove the lock file if it is still owned by this acquisition token.
        const current = readFileSync(this.leaseLockPath, 'utf8');
        if (current.includes(token)) {
          rmSync(this.leaseLockPath, { force: true });
        }
      } catch {
        // Already removed or replaced
      }
    }
  }
}
