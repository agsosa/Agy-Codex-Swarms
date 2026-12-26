import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildComputeDoctorReport,
  computeBurnAnalytics,
} from './compute-analytics.js';
import {
  ALL_LEASE_POOLS,
  DEFAULT_COMPUTE_CONFIG,
  evaluateCloudBudgetGuard,
  normalizeComputeConfig,
  readLiveCloudTelemetry,
  readLiveLocalPcTelemetry,
  resolveGcpPinGroup,
  type ComputeConfig,
  type ComputeSnapshot,
  type GcpCpuPinGroup,
  type GlobalComputeLease,
  type GlobalComputeWaiter,
  type LeasePoolName,
} from './compute-store.js';
import { configuredDataDir, defaultDataDir } from './data-paths.js';
import {
  evaluateQuotaPosture,
  forecastFleetHeadroom,
  type FleetHeadroomForecast,
  type QuotaPolicyConfig,
} from './quota-policy.js';
import type { QuotaSnapshot } from './types.js';

export interface PortfolioFrontManifest {
  id: string;
  rank: number;
  absorption_order: number;
  name: string;
  category: string;
  status: 'ready_to_absorb' | 'triage_worktrees' | 'coexist_inflight' | 'coexist_smart' | 'absorbed';
  migration_label: string;
  primary_repo: string;
  owned_scope: string[];
  auxiliary_paths?: string[];
  compute_offload?: string;
  external_inflight: {
    t3_claude_sessions: number;
    codex_desktop_threads: number;
    active_details?: string[];
  };
  worktree_audit: {
    source: string;
    total: number;
    dirty: number;
    ahead_unmerged: number;
    highlights: string[];
  };
  recommended_swarm: {
    lead: string;
    builders: string[];
    qa_cross_family: string;
    cheap_discovery: string;
  };
  next_action: string;
  kickoff_prompt: string;
}

export interface SharedComputePolicy {
  title: string;
  cpu_vm_total_vcpu: number;
  cpu_split: Record<string, number>;
  gpu_reserved_vcpu: number;
  gpu_plan: string;
  monthly_budget_cap_usd: number;
  funding_rule: string;
  safety_rule: string;
}

export interface PortfolioManifest {
  schema_version: string;
  updated_at: string;
  owner: string;
  orchestration_stack?: Record<string, unknown>;
  live_quota_snapshot?: Record<string, unknown>;
  guardrails?: {
    never_kill_inflight_external_turns?: boolean;
    audit_unmerged_worktrees_before_cleanup?: boolean;
    shared_compute_policy?: SharedComputePolicy;
    separate_work_context?: {
      name: string;
      paths: string[];
      rule: string;
    };
  };
  fronts: PortfolioFrontManifest[];
}

export interface PortfolioComputeHealth {
  health: 'healthy' | 'degraded' | 'critical';
  activeHourlyBurnUsd: number;
  monthlySpendUsd: number;
  estimatedCreditsRemainingUsd: number | null;
  activeLeases: number;
  activeWaiters: number;
  topFinding?: string;
}

export interface PortfolioSyncResult {
  available: boolean;
  hqDir: string;
  manifestPath: string;
  scannedAt: string;
  refreshed: boolean;
  manifest: PortfolioManifest | null;
  computeHealth?: PortfolioComputeHealth;
  headroomForecast?: FleetHeadroomForecast;
  error?: string;
}

function isPidAliveReadOnly(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function poolCapacityFor(pool: LeasePoolName, cfg: ComputeConfig): number {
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

function readJsonArrayReadOnly<T>(filePath: string): T[] {
  try {
    if (!existsSync(filePath)) return [];
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * Strictly read-only compute health summary for Portfolio HQ.
 * Never writes `compute.json`, `leases.json`, `waiters.json`, or lock files,
 * and never throws on missing/unreadable directories.
 */
function readComputeHealthReadOnly(opts?: {
  dataDir?: string;
  telemetryOpts?: {
    gcpDir?: string;
    remoteRunCacheDir?: string;
    brieluCacheDir?: string;
    a3dQueueDir?: string;
  };
  nowMs?: number;
}): PortfolioComputeHealth | undefined {
  try {
    const nowMs = opts?.nowMs ?? Date.now();
    const dataDir = opts?.dataDir ?? configuredDataDir() ?? defaultDataDir();
    const filePath = join(dataDir, 'compute.json');
    const leasesPath = join(dataDir, 'leases.json');
    const waitersPath = join(dataDir, 'waiters.json');

    let config: ComputeConfig = JSON.parse(JSON.stringify(DEFAULT_COMPUTE_CONFIG)) as ComputeConfig;
    try {
      if (existsSync(filePath)) {
        config = normalizeComputeConfig(JSON.parse(readFileSync(filePath, 'utf8')), DEFAULT_COMPUTE_CONFIG);
      }
    } catch {
      // Keep default config on parse error
    }

    const leases = readJsonArrayReadOnly<GlobalComputeLease>(leasesPath).filter((l) => {
      const exp = Date.parse(l.expiresAt);
      if (Number.isFinite(exp) && exp <= nowMs) return false;
      if (l.pid !== null && !isPidAliveReadOnly(l.pid)) return false;
      return true;
    });
    const waiters = readJsonArrayReadOnly<GlobalComputeWaiter>(waitersPath).filter((w) => {
      const exp = Date.parse(w.expiresAt);
      if (Number.isFinite(exp) && exp <= nowMs) return false;
      if (w.pid !== null && !isPidAliveReadOnly(w.pid)) return false;
      return true;
    });

    const localPc = readLiveLocalPcTelemetry(config.localPc);
    const cloud = readLiveCloudTelemetry({ ...opts?.telemetryOpts, nowMs });
    const budgetGuard = evaluateCloudBudgetGuard(cloud, config.cloudBudget, nowMs);
    const gcpDir = opts?.telemetryOpts?.gcpDir ?? join(homedir(), '.cache', 'kernel-plan', 'gcp');
    const analytics = computeBurnAnalytics({
      gcpDir,
      cloud,
      budgetGuard,
      budgetPolicy: config.cloudBudget,
      nowMs,
    });

    const poolStatus = {} as ComputeSnapshot['poolStatus'];
    for (const pool of ALL_LEASE_POOLS) {
      const active = leases.filter((l) => l.pool === pool);
      const queued = waiters.filter((w) => w.pool === pool).length;
      poolStatus[pool] = {
        used: active.length,
        capacity: poolCapacityFor(pool, config),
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
        capacity: pin === '0-9' ? config.cloudBudget.gcpBrieluLanes : config.cloudBudget.gcpSharedLanes,
        queued: queuedPin,
        holders: activePin.map((l) => `${l.project}/${l.holder} (${l.tool})`),
      };
    }

    const snapshot: ComputeSnapshot = {
      config,
      defaults: JSON.parse(JSON.stringify(DEFAULT_COMPUTE_CONFIG)) as ComputeConfig,
      filePath,
      leasesPath,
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

    const report = buildComputeDoctorReport(snapshot, { nowMs });
    const top = report.findings[0];
    return {
      health: report.health,
      activeHourlyBurnUsd: report.burn.activeHourlyBurnUsd,
      monthlySpendUsd: cloud.monthlySpendUsd,
      estimatedCreditsRemainingUsd: budgetGuard.estimatedCreditsRemainingUsd,
      activeLeases: leases.length,
      activeWaiters: waiters.length,
      ...(top ? { topFinding: `[${top.severity.toUpperCase()}] ${top.code} — ${top.title}` } : {}),
    };
  } catch {
    return undefined;
  }
}

function execFileText(cmd: string, args: string[], cwd?: string, timeoutMs = 2500): Promise<string | null> {
  return new Promise((done) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 512 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return done(null);
        done(String(stdout ?? ''));
      },
    );
  });
}

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let idx = 0;
  const run = async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]);
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => run());
  await Promise.all(workers);
  return out;
}

export function resolvePortfolioHqDir(explicitDir?: string): string {
  if (explicitDir?.trim()) return resolve(explicitDir.trim());
  const envDir = process.env.AGY_PORTFOLIO_HQ_DIR?.trim();
  if (envDir) return resolve(envDir);
  return join(homedir(), '.gemini', 'antigravity', 'scratch', 'portfolio-hq');
}

function listImmediateDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .map((entry) => join(dir, entry))
      .filter((full) => {
        try {
          return statSync(full).isDirectory();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

interface RepoCheckResult {
  name: string;
  path: string;
  isGit: boolean;
  dirtyCount: number;
  aheadCount: number;
  branch: string | null;
}

async function inspectGitDir(dir: string): Promise<RepoCheckResult> {
  const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
  const hasGit = existsSync(join(dir, '.git'));
  if (!hasGit) {
    return { name, path: dir, isGit: false, dirtyCount: 0, aheadCount: 0, branch: null };
  }
  const [statusOut, branchOut] = await Promise.all([
    execFileText('git', ['--no-optional-locks', 'status', '--porcelain'], dir, 2000),
    execFileText('git', ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], dir, 1500),
  ]);
  const dirtyLines = (statusOut ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const branch = branchOut?.trim() || null;
  let aheadCount = 0;
  if (branch && branch !== 'main' && branch !== 'master') {
    const revOut =
      (await execFileText('git', ['--no-optional-locks', 'rev-list', '--count', 'main..HEAD'], dir, 1500)) ??
      (await execFileText('git', ['--no-optional-locks', 'rev-list', '--count', 'origin/main..HEAD'], dir, 1500));
    const parsed = Number.parseInt((revOut ?? '').trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) aheadCount = parsed;
  }
  return { name, path: dir, isGit: true, dirtyCount: dirtyLines.length, aheadCount, branch };
}

interface ProcessScan {
  t3ByFront: Record<string, string[]>;
  codexDesktopCount: number;
}

async function scanExternalProcessesReadOnly(): Promise<ProcessScan> {
  const t3ByFront: Record<string, string[]> = {
    bay9: [],
    brielu: [],
    'mmorpg-assets-3d': [],
    'fabricas-kernel': [],
    investigaciones: [],
  };
  if (process.platform === 'win32') return { t3ByFront, codexDesktopCount: 0 };

  // Strictly read-only inspection via `ps` + `/proc/<pid>/cwd` on Linux.
  // Match ONLY real `comm === 'claude'` processes (skip `sh` / `systemd-run` wrappers & Electron claude-desktop)
  // and deduplicate by session/worktree so each active T3 Code session is counted once.
  const psOut = await execFileText('ps', ['-eo', 'pid=,comm=,args='], undefined, 2500);
  if (!psOut) return { t3ByFront, codexDesktopCount: 0 };

  const lines = psOut.split(/\r?\n/);
  const claudePids: Array<{ pid: string; args: string }> = [];
  const codexThreads = new Set<string>();
  let standaloneCodexServers = 0;

  for (const line of lines) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, pid, comm, args] = m;
    if (comm === 'claude' && !args.includes('agy-codex-swarms') && !args.includes('agyswarm')) {
      claudePids.push({ pid, args });
      continue;
    }
    const threadMatch = /codex:\/\/threads\/([A-Za-z0-9_-]+)/.exec(args);
    if (threadMatch) {
      codexThreads.add(threadMatch[1]);
      continue;
    }
    if (
      comm === 'codex' &&
      /app-server/.test(args) &&
      !args.includes('agy-codex-swarms') &&
      !args.includes('agyswarm')
    ) {
      standaloneCodexServers += 1;
    }
  }

  const seenT3Keys = new Set<string>();
  for (const proc of claudePids) {
    let cwd = '';
    try {
      const link = await execFileText('readlink', ['-f', `/proc/${proc.pid}/cwd`], undefined, 500);
      cwd = (link ?? '').trim();
    } catch {
      cwd = '';
    }
    const hay = `${proc.args} ${cwd}`;
    if (!hay.includes('.t3/worktrees/')) continue;
    const wtMatch = /\.t3\/worktrees\/([^/\s'"]+)(?:\/([^/\s'"]+))?/.exec(hay);
    if (!wtMatch) continue;
    const bucket = wtMatch[1].toLowerCase();
    const leaf = wtMatch[2] || bucket;
    const sidMatch = /--(?:session-id|resume)(?:=|\s+)([^\s]+)/.exec(proc.args);
    const dedupKey = sidMatch ? `sid:${sidMatch[1]}` : `wt:${bucket}/${leaf}:${proc.pid}`;
    if (seenT3Keys.has(dedupKey)) continue;
    seenT3Keys.add(dedupKey);

    const modelMatch = /--model(?:=|\s+)([^\s]+)/.exec(proc.args);
    const label = `${bucket}/${leaf}${modelMatch ? ` (${modelMatch[1]})` : ''}`;
    if (bucket === 'brielu') t3ByFront.brielu.push(label);
    else if (bucket === 'bay9') t3ByFront.bay9.push(label);
    else if (bucket === 'assets-3d') t3ByFront['mmorpg-assets-3d'].push(label);
    else t3ByFront['fabricas-kernel'].push(label);
  }

  return {
    t3ByFront,
    codexDesktopCount: codexThreads.size > 0 ? codexThreads.size : standaloneCodexServers,
  };
}

function getWorktreeTargetsForFront(frontId: string): { dirs: string[]; source: string } {
  const home = homedir();
  const t3 = join(home, '.t3', 'worktrees');
  if (frontId === 'bay9') {
    return { dirs: listImmediateDirs(join(t3, 'bay9')), source: '~/.t3/worktrees/bay9' };
  }
  if (frontId === 'brielu') {
    return { dirs: listImmediateDirs(join(t3, 'brielu')), source: '~/.t3/worktrees/brielu' };
  }
  if (frontId === 'mmorpg-assets-3d') {
    const dirs = [
      join(home, '.gemini', 'antigravity', 'scratch', 'aethelion-hq'),
      ...listImmediateDirs(join(t3, 'assets-3d')),
    ].filter((d) => existsSync(d));
    return { dirs, source: '~/.t3/worktrees/assets-3d + aethelion-hq' };
  }
  if (frontId === 'investigaciones') {
    const dirs = [
      join(home, '.gemini', 'antigravity', 'scratch', 'aethelion-research-v2'),
      join(home, '.gemini', 'antigravity', 'scratch', 'mmorpg-product-definition'),
    ].filter((d) => existsSync(d));
    return { dirs, source: 'scratch repos' };
  }
  if (frontId === 'fabricas-kernel') {
    const buckets = ['kernel', 'diseno', 'posicionamiento', 'contenido', 'audiovisual', 'crecimiento', 'software'];
    const dirs = buckets.flatMap((b) => listImmediateDirs(join(t3, b)));
    return { dirs, source: '~/.t3/worktrees/{kernel,diseno,posicionamiento,contenido,audiovisual,crecimiento,software}' };
  }
  return { dirs: [], source: '' };
}

function formatResetHuman(sec: number | null): string | null {
  if (sec === null || !Number.isFinite(sec)) return null;
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  const mins = Math.round(sec / 60);
  if (mins < 120) return `${mins}m`;
  const hrs = Math.round((mins / 60) * 10) / 10;
  if (hrs < 48) return `${hrs}h`;
  return `${Math.round((hrs / 24) * 10) / 10}d`;
}

function renderPortfolioMarkdown(manifest: PortfolioManifest): string {
  const lines: string[] = [
    '# Portfolio HQ — Mapa Maestro',
    '',
    `- **Actualizado:** ${manifest.updated_at}`,
    `- **Stack:** Agy-Codex-Swarms (**Command Center**: Codex + Gemini + Claude Max 20x)`,
    `- **Modo actual:** Coexistencia pasiva (auditoría read-only; no se mata ningún turno activo de T3 Code ni Codex Desktop).`,
    '',
    '## Los 5 Frentes Principales',
    '',
    '| Orden | Frente | Estado | T3 activos | Codex Desktop | Worktrees (total / dirty / ahead) |',
    '|---:|---|---|---:|---:|---|',
  ];
  const sorted = [...manifest.fronts].sort((a, b) => a.absorption_order - b.absorption_order);
  for (const f of sorted) {
    const wt = f.worktree_audit;
    lines.push(
      `| #${f.absorption_order} | **${f.name}** | ${f.migration_label} | ${f.external_inflight.t3_claude_sessions} | ${f.external_inflight.codex_desktop_threads} | ${wt.total} total · ${wt.dirty} dirty · ${wt.ahead_unmerged} ahead |`,
    );
  }
  lines.push('', '## Detalle por Frente', '');
  for (const f of sorted) {
    lines.push(`### #${f.absorption_order} · ${f.name} (${f.category})`);
    lines.push(`- **Repo:** \`${f.primary_repo}\``);
    lines.push(`- **Scope:** ${f.owned_scope.map((s) => `\`${s}\``).join(', ')}`);
    lines.push(`- **Estado:** ${f.migration_label}`);
    lines.push(`- **Equipo sugerido:** Lead \`${f.recommended_swarm.lead}\` · Builders ${f.recommended_swarm.builders.map((b) => `\`${b}\``).join(', ')} · QA \`${f.recommended_swarm.qa_cross_family}\` · Cheap \`${f.recommended_swarm.cheap_discovery}\``);
    if (f.worktree_audit.highlights.length > 0) {
      lines.push('- **Hallazgos worktrees:**');
      for (const h of f.worktree_audit.highlights) lines.push(`  - ${h}`);
    }
    lines.push(`- **Próximo paso:** ${f.next_action}`);
    lines.push('');
  }
  if (manifest.guardrails?.shared_compute_policy) {
    const cp = manifest.guardrails.shared_compute_policy;
    const splitStr = Object.entries(cp.cpu_split)
      .map(([k, v]) => `${k}: ${v} vCPU`)
      .join(' · ');
    lines.push(
      '## Política Compartida de Cómputo y Créditos',
      '',
      `- **${cp.title}**`,
      `- **CPU VM (${cp.cpu_vm_total_vcpu} vCPU):** ${splitStr} · **Reserva GPU:** ${cp.gpu_reserved_vcpu} vCPU`,
      `- **Plan GPU:** ${cp.gpu_plan}`,
      `- **Tope mensual compartido:** USD ${cp.monthly_budget_cap_usd}/mes (${cp.funding_rule})`,
      `- **Regla de seguridad:** ${cp.safety_rule}`,
      '',
    );
  }
  if (manifest.guardrails?.separate_work_context) {
    const sep = manifest.guardrails.separate_work_context;
    lines.push('## Aislamiento Laboral', '', `- **${sep.name}:** ${sep.rule} (${sep.paths.map((p) => `\`${p}\``).join(', ')})`, '');
  }
  return lines.join('\n');
}

function writeAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

export async function loadOrSyncPortfolio(opts?: {
  refresh?: boolean;
  hqDir?: string;
  quota?: QuotaSnapshot | null;
  policy?: QuotaPolicyConfig;
  computeDataDir?: string;
  computeTelemetryOpts?: {
    gcpDir?: string;
    remoteRunCacheDir?: string;
    brieluCacheDir?: string;
    a3dQueueDir?: string;
  };
}): Promise<PortfolioSyncResult> {
  const hqDir = resolvePortfolioHqDir(opts?.hqDir);
  const manifestPath = join(hqDir, 'PORTFOLIO_MANIFEST.json');
  const nowIso = new Date().toISOString();

  if (!existsSync(manifestPath)) {
    return {
      available: false,
      hqDir,
      manifestPath,
      scannedAt: nowIso,
      refreshed: false,
      manifest: null,
      error: `Portfolio manifest not found at ${manifestPath}`,
    };
  }

  let manifest: PortfolioManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PortfolioManifest;
  } catch (err) {
    return {
      available: false,
      hqDir,
      manifestPath,
      scannedAt: nowIso,
      refreshed: false,
      manifest: null,
      error: `Failed to parse PORTFOLIO_MANIFEST.json: ${(err as Error).message}`,
    };
  }

  // Always inject live quota snapshot into the returned object (in-memory) if supplied
  const applyLiveQuota = (target: PortfolioManifest) => {
    if (!opts?.quota) return;
    const posture = evaluateQuotaPosture(opts.quota, opts.policy);
    const prev = (target.live_quota_snapshot ?? {}) as Record<string, Record<string, unknown>>;
    const next: Record<string, unknown> = { ...prev, observed_at: nowIso };
    for (const rt of ['claude', 'gemini', 'codex'] as const) {
      const bucket = rt === 'claude' ? opts.quota.claude : rt === 'gemini' ? opts.quota.gemini : opts.quota.primary;
      const p = posture.runtimes[rt];
      if (bucket && bucket.windows.length > 0) {
        const w7 = bucket.windows.find((w) => w.windowDurationMins >= 1440) ?? bucket.windows[0];
        const w5 = bucket.windows.find((w) => w.windowDurationMins > 0 && w.windowDurationMins < 1440);
        next[rt] = {
          ...(prev[rt] ?? {}),
          window: w7.label,
          remaining_pct: Math.round(w7.remainingPercent),
          used_pct: Math.round(w7.usedPercent),
          ...(w5 ? { five_hour_remaining_pct: Math.round(w5.remainingPercent) } : {}),
          resets_in: formatResetHuman(w7.secondsUntilReset) ?? (prev[rt]?.resets_in ?? null),
          band: p.band,
        };
      }
    }
    target.live_quota_snapshot = next;
  };

  const computeHealth = readComputeHealthReadOnly({
    dataDir: opts?.computeDataDir,
    telemetryOpts: opts?.computeTelemetryOpts,
  });
  const headroomForecast = opts?.quota ? forecastFleetHeadroom(opts.quota, opts.policy) : undefined;

  if (!opts?.refresh) {
    applyLiveQuota(manifest);
    return {
      available: true,
      hqDir,
      manifestPath,
      scannedAt: manifest.updated_at || nowIso,
      refreshed: false,
      manifest,
      ...(computeHealth ? { computeHealth } : {}),
      ...(headroomForecast ? { headroomForecast } : {}),
    };
  }

  // Strictly read-only live scan of external T3/Codex processes + worktree audit
  const procScan = await scanExternalProcessesReadOnly();

  for (const front of manifest.fronts) {
    const t3List = procScan.t3ByFront[front.id] ?? [];
    front.external_inflight.t3_claude_sessions = t3List.length;
    if (t3List.length > 0) {
      front.external_inflight.active_details = t3List.slice(0, 12);
    } else if (front.external_inflight.active_details) {
      delete front.external_inflight.active_details;
    }
    if (front.id === 'mmorpg-assets-3d') {
      front.external_inflight.codex_desktop_threads =
        front.status === 'coexist_smart'
          ? Math.max(procScan.codexDesktopCount, front.external_inflight.codex_desktop_threads || 0)
          : procScan.codexDesktopCount;
    }

    const targets = getWorktreeTargetsForFront(front.id);
    if (targets.dirs.length > 0) {
      const checks = await mapLimited(targets.dirs, 10, inspectGitDir);
      const dirtyItems = checks.filter((c) => c.dirtyCount > 0).sort((a, b) => b.dirtyCount - a.dirtyCount);
      const aheadItems = checks.filter((c) => c.aheadCount > 0).sort((a, b) => b.aheadCount - a.aheadCount);
      const nonGit = checks.filter((c) => !c.isGit);

      front.worktree_audit.source = targets.source;
      front.worktree_audit.total = checks.length;
      front.worktree_audit.dirty = dirtyItems.length;
      front.worktree_audit.ahead_unmerged = aheadItems.length;

      const highlights: string[] = [];
      if (dirtyItems.length > 0) {
        highlights.push(
          `DIRTY (${dirtyItems.length}): ${dirtyItems
            .slice(0, 4)
            .map((d) => `${d.name} (${d.dirtyCount} files)`)
            .join(', ')}`,
        );
      }
      if (aheadItems.length > 0) {
        highlights.push(
          `AHEAD (${aheadItems.length}): ${aheadItems
            .slice(0, 4)
            .map((a) => `${a.name} (+${a.aheadCount})`)
            .join(', ')}`,
        );
      }
      if (nonGit.length > 0) {
        highlights.push(`Sin git init aún: ${nonGit.map((n) => n.name).join(', ')}`);
      }
      if (highlights.length === 0) {
        highlights.push(`Todo limpio (${checks.length} repos/worktrees revisados, 0 dirty, 0 ahead).`);
      }
      front.worktree_audit.highlights = highlights;
    }

    if (front.status !== 'absorbed' && front.status !== 'coexist_smart') {
      if (front.external_inflight.t3_claude_sessions > 0) {
        front.status = 'coexist_inflight';
        front.migration_label = `${front.external_inflight.t3_claude_sessions} sesiones T3 activas — esperar cierre de turnos`;
      } else if (
        front.external_inflight.codex_desktop_threads > 0 ||
        front.worktree_audit.dirty > 5 ||
        front.worktree_audit.ahead_unmerged > 5
      ) {
        front.status = 'triage_worktrees';
        front.migration_label =
          front.external_inflight.codex_desktop_threads > 0
            ? `0 T3 · ${front.external_inflight.codex_desktop_threads} Codex Desktop — triagear worktrees`
            : `0 sesiones T3 — triagear ${front.worktree_audit.dirty} dirty / ${front.worktree_audit.ahead_unmerged} ahead`;
      } else {
        front.status = 'ready_to_absorb';
        front.migration_label = 'Listo para absorber ya';
      }
    }
  }

  manifest.updated_at = nowIso;
  applyLiveQuota(manifest);

  try {
    writeAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    writeAtomic(join(hqDir, 'PORTFOLIO_HQ.md'), renderPortfolioMarkdown(manifest));
  } catch (err) {
    return {
      available: true,
      hqDir,
      manifestPath,
      scannedAt: nowIso,
      refreshed: true,
      manifest,
      ...(computeHealth ? { computeHealth } : {}),
      ...(headroomForecast ? { headroomForecast } : {}),
      error: `Scanned live state, but failed to persist files: ${(err as Error).message}`,
    };
  }

  return {
    available: true,
    hqDir,
    manifestPath,
    scannedAt: nowIso,
    refreshed: true,
    manifest,
    ...(computeHealth ? { computeHealth } : {}),
    ...(headroomForecast ? { headroomForecast } : {}),
  };
}
