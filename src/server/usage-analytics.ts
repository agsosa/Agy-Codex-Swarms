import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicTempPath } from './data-paths.js';
import type {
  CodexAccountUsageSummary,
  MachineDialogueStatus,
  QuotaSnapshot,
  RuntimeQuotaDrain,
  RuntimeTokenCounts,
  SwarmMember,
  TokensPerPercentMetric,
  TokensPerPercentSummary,
  UsageAnalyticsResponse,
  UsageGranularity,
  UsageSeriesBucket,
  WeeklyAttributionPoint,
  WeeklyLocalCycleSummary,
  WorkerRuntime,
} from './types.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const SAVE_DEBOUNCE_MS = 2_500;
const RESET_CYCLE_TOLERANCE_SEC = 180;

export interface TokenDeltaInput {
  input: number;
  cachedInput?: number;
  output: number;
  reasoning?: number;
  total: number;
  turns?: number;
}

export interface QuotaDeltaInput {
  runtime: WorkerRuntime;
  window: '5h' | '7d';
  deltaPct: number;
  currentUsedPct: number;
  resetsAtUnix: number | null;
  isLocal: boolean;
  isSwarmOnly: boolean;
  atMs: number;
}

interface StoredRuntimeHour {
  input: number;
  cachedInput: number;
  output: number;
  reasoning: number;
  total: number;
  turns: number;
  weeklyTotalPct: number;
  weeklyLocalPct: number;
  weeklyRemotePct: number;
  fiveHourTotalPct: number;
  fiveHourLocalPct: number;
  fiveHourRemotePct: number;
  endWeeklyUsedPct: number | null;
  endFiveHourUsedPct: number | null;
  /** Matched local quota % during hours where swarm workers were actively producing tokens. */
  matchedWeeklyPct: number;
  matchedFiveHourPct: number;
  pureSwarmWeeklyPct: number;
  pureSwarmFiveHourPct: number;
  /** Matched tokens recorded during swarm-only intervals (for cleanest tokens/1% calculation). */
  pureInput: number;
  pureCachedInput: number;
  pureOutput: number;
  pureReasoning: number;
  pureTotal: number;
  /** Distinct active minutes recorded in this hour (0..60). */
  localActiveMinutes: number;
  /** Last minute stamp counted toward localActiveMinutes (internal dedupe). */
  lastActiveMin?: number;
}

interface StoredHourlyBucket {
  hourStartMs: number;
  codex: StoredRuntimeHour;
  gemini: StoredRuntimeHour;
  claude: StoredRuntimeHour;
}

interface StoredWeeklyCycle {
  cycleKey: string;
  runtime: WorkerRuntime;
  startedAtMs: number;
  resetsAtMs: number | null;
  baselineUsedPct: number;
  globalUsedPct: number;
  localUsedPct: number;
  remoteUsedPct: number;
  localActiveMinutes: number;
  tokens: {
    input: number;
    cachedInput: number;
    output: number;
    reasoning: number;
    total: number;
    turns: number;
  };
  /** Keyed by UTC hourStartMs for bounded, smooth hourly resolution (<= 175 points per week). */
  hourlyPoints: Record<
    string,
    {
      atMs: number;
      globalUsedPct: number;
      localCumPct: number;
      remoteCumPct: number;
      deltaLocalPct: number;
      deltaRemotePct: number;
      localActiveMinutes: number;
      localTokens: number;
      localInput?: number;
      localCachedInput?: number;
      localOutput?: number;
      localReasoning?: number;
    }
  >;
}

interface PersistedUsageFile {
  version: 1;
  updatedAt: string;
  seededSwarmMembers: Record<string, boolean>;
  seededInitialSwarms?: boolean;
  seededQuotaHistory: boolean;
  /** Indefinite UTC hourly buckets keyed by String(hourStartMs). Never pruned. */
  hours: Record<string, StoredHourlyBucket>;
  /** Indefinite weekly local-vs-global cycles keyed by cycleKey. Never pruned. */
  weeklyCycles: Record<string, StoredWeeklyCycle>;
  /** Latest active cycle key per runtime. */
  currentCycleKey: Partial<Record<WorkerRuntime, string>>;
  /** Official Codex account daily token backfill from `account/usage/read` (YYYY-MM-DD -> total tokens). */
  codexAccountDaily: Record<string, number>;
  codexAccountSummary: CodexAccountUsageSummary | null;
}

function emptyRuntimeHour(): StoredRuntimeHour {
  return {
    input: 0,
    cachedInput: 0,
    output: 0,
    reasoning: 0,
    total: 0,
    turns: 0,
    weeklyTotalPct: 0,
    weeklyLocalPct: 0,
    weeklyRemotePct: 0,
    fiveHourTotalPct: 0,
    fiveHourLocalPct: 0,
    fiveHourRemotePct: 0,
    endWeeklyUsedPct: null,
    endFiveHourUsedPct: null,
    matchedWeeklyPct: 0,
    matchedFiveHourPct: 0,
    pureSwarmWeeklyPct: 0,
    pureSwarmFiveHourPct: 0,
    pureInput: 0,
    pureCachedInput: 0,
    pureOutput: 0,
    pureReasoning: 0,
    pureTotal: 0,
    localActiveMinutes: 0,
  };
}

export function emptyTokenCounts(): RuntimeTokenCounts {
  return {
    input: 0,
    cachedInput: 0,
    uncachedInput: 0,
    output: 0,
    reasoning: 0,
    total: 0,
    turns: 0,
  };
}

export function emptyQuotaDrain(): RuntimeQuotaDrain {
  return {
    weeklyTotalPct: 0,
    weeklyLocalPct: 0,
    weeklyRemotePct: 0,
    fiveHourTotalPct: 0,
    fiveHourLocalPct: 0,
    fiveHourRemotePct: 0,
    endWeeklyUsedPct: null,
    endFiveHourUsedPct: null,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function roundInt(n: number): number {
  return Math.round(n);
}

function floorHourUtc(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function floorDayUtc(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/** ISO week Monday 00:00 UTC */
function floorWeekUtc(ms: number): number {
  const d = new Date(ms);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = (day + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon);
}

function formatUtcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function formatShortMonthDay(ms: number): string {
  const d = new Date(ms);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function formatBucketLabel(startMs: number, granularity: UsageGranularity): string {
  const d = new Date(startMs);
  if (granularity === 'hour') {
    const hh = String(d.getUTCHours()).padStart(2, '0');
    return `${formatShortMonthDay(startMs)} ${hh}:00`;
  }
  if (granularity === 'day') {
    return formatUtcDate(startMs);
  }
  const endMs = startMs + 6 * DAY_MS;
  return `${formatShortMonthDay(startMs)}–${formatShortMonthDay(endMs)}`;
}

function formatCycleLabel(startedAtMs: number, resetsAtMs: number | null): string {
  const endMs = resetsAtMs ?? startedAtMs + WEEK_MS;
  return `${formatShortMonthDay(startedAtMs)} – ${formatShortMonthDay(endMs)}`;
}

function computeCycleKey(runtime: WorkerRuntime, resetsAtUnix: number | null, atMs: number): {
  cycleKey: string;
  startedAtMs: number;
  resetsAtMs: number | null;
} {
  if (resetsAtUnix !== null && Number.isFinite(resetsAtUnix) && resetsAtUnix > 0) {
    // Round reset timestamp to 10-minute slots so minor backend drift (+-120s) stays in the same cycle.
    const snapped = Math.round(resetsAtUnix / 600) * 600;
    const resetsAtMs = resetsAtUnix * 1000;
    return {
      cycleKey: `${runtime}:r${snapped}`,
      startedAtMs: resetsAtMs - WEEK_MS,
      resetsAtMs,
    };
  }
  const weekStart = floorWeekUtc(atMs);
  return {
    cycleKey: `${runtime}:w${weekStart}`,
    startedAtMs: weekStart,
    resetsAtMs: weekStart + WEEK_MS,
  };
}

function safeIsSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function toTokenCounts(src: {
  input: number;
  cachedInput: number;
  output: number;
  reasoning: number;
  total: number;
  turns: number;
}): RuntimeTokenCounts {
  const input = Math.max(0, roundInt(src.input));
  const cachedInput = Math.max(0, Math.min(input, roundInt(src.cachedInput)));
  const output = Math.max(0, roundInt(src.output));
  const reasoning = Math.max(0, Math.min(output, roundInt(src.reasoning)));
  const total = Math.max(input + output, roundInt(src.total));
  return {
    input,
    cachedInput,
    uncachedInput: Math.max(0, input - cachedInput),
    output,
    reasoning,
    total,
    turns: Math.max(0, roundInt(src.turns)),
  };
}

function emptyEfficiencyMetric(win: '7d' | '5h'): TokensPerPercentMetric {
  return {
    window: win,
    totalPerPct: null,
    inputPerPct: null,
    uncachedInputPerPct: null,
    cachedInputPerPct: null,
    outputPerPct: null,
    reasoningPerPct: null,
    matchedPct: 0,
    matchedTokens: 0,
    pureSwarm: false,
  };
}

/**
 * Enforce physical weekly cycle bounds:
 *   0 <= baselineUsedPct <= globalUsedPct <= 100
 *   localUsedPct >= 0, remoteUsedPct >= 0
 *   baselineUsedPct + localUsedPct + remoteUsedPct <= globalUsedPct
 * Returns true if any persisted values were repaired.
 */
function sanitizeWeeklyCycle(cycle: StoredWeeklyCycle): boolean {
  let changed = false;
  const clampedGlobal = round2(Math.max(0, Math.min(100, Number(cycle.globalUsedPct) || 0)));
  if (clampedGlobal !== cycle.globalUsedPct) {
    cycle.globalUsedPct = clampedGlobal;
    changed = true;
  }
  const clampedBase = round2(Math.max(0, Math.min(clampedGlobal, Number(cycle.baselineUsedPct) || 0)));
  if (clampedBase !== cycle.baselineUsedPct) {
    cycle.baselineUsedPct = clampedBase;
    changed = true;
  }
  let local = round2(Math.max(0, Number(cycle.localUsedPct) || 0));
  let remote = round2(Math.max(0, Number(cycle.remoteUsedPct) || 0));
  const maxTracked = round2(Math.max(0, clampedGlobal - clampedBase));
  let scale = 1;
  if (local + remote > maxTracked + 0.005) {
    scale = local + remote > 0 ? maxTracked / (local + remote) : 0;
    local = round2(local * scale);
    remote = round2(Math.max(0, maxTracked - local));
    changed = true;
  }
  if (local !== cycle.localUsedPct) {
    cycle.localUsedPct = local;
    changed = true;
  }
  if (remote !== cycle.remoteUsedPct) {
    cycle.remoteUsedPct = remote;
    changed = true;
  }
  if (cycle.hourlyPoints && typeof cycle.hourlyPoints === 'object') {
    for (const pt of Object.values(cycle.hourlyPoints)) {
      if (!pt || typeof pt !== 'object') continue;
      const g = round2(Math.max(clampedBase, Math.min(clampedGlobal, Number(pt.globalUsedPct) || 0)));
      if (g !== pt.globalUsedPct) {
        pt.globalUsedPct = g;
        changed = true;
      }
      let lCum = round2(Math.max(0, (Number(pt.localCumPct) || 0) * scale));
      let rCum = round2(Math.max(0, (Number(pt.remoteCumPct) || 0) * scale));
      const ptMax = round2(Math.max(0, g - clampedBase));
      if (lCum + rCum > ptMax + 0.005) {
        const ptScale = lCum + rCum > 0 ? ptMax / (lCum + rCum) : 0;
        lCum = round2(lCum * ptScale);
        rCum = round2(Math.max(0, ptMax - lCum));
        changed = true;
      }
      if (lCum !== pt.localCumPct) {
        pt.localCumPct = lCum;
        changed = true;
      }
      if (rCum !== pt.remoteCumPct) {
        pt.remoteCumPct = rCum;
        changed = true;
      }
      if (scale < 1) {
        const dL = round2(Math.max(0, (Number(pt.deltaLocalPct) || 0) * scale));
        const dR = round2(Math.max(0, (Number(pt.deltaRemotePct) || 0) * scale));
        if (dL !== pt.deltaLocalPct) {
          pt.deltaLocalPct = dL;
          changed = true;
        }
        if (dR !== pt.deltaRemotePct) {
          pt.deltaRemotePct = dR;
          changed = true;
        }
      }
    }
  }
  return changed;
}

function computeEfficiencyFromHours(
  hours: StoredRuntimeHour[],
  win: '7d' | '5h',
): TokensPerPercentMetric {
  // Prefer swarm-only intervals where observed tokens map 1:1 to observed local quota deltas.
  let purePct = 0;
  let pureInput = 0;
  let pureCached = 0;
  let pureOutput = 0;
  let pureReasoning = 0;
  let pureTotal = 0;

  let matchedPct = 0;
  let matchedInput = 0;
  let matchedCached = 0;
  let matchedOutput = 0;
  let matchedReasoning = 0;
  let matchedTotal = 0;

  for (const h of hours) {
    const pPure = win === '7d' ? h.pureSwarmWeeklyPct : h.pureSwarmFiveHourPct;
    if (pPure > 0 && h.pureTotal > 0) {
      purePct += pPure;
      pureInput += h.pureInput;
      pureCached += h.pureCachedInput;
      pureOutput += h.pureOutput;
      pureReasoning += h.pureReasoning;
      pureTotal += h.pureTotal;
    }
    const pLocal = win === '7d' ? h.weeklyLocalPct : h.fiveHourLocalPct;
    if (pLocal > 0 && h.total > 0) {
      matchedPct += pLocal;
      matchedInput += h.input;
      matchedCached += h.cachedInput;
      matchedOutput += h.output;
      matchedReasoning += h.reasoning;
      matchedTotal += h.total;
    }
  }

  const usePure = purePct >= 0.25 && pureTotal > 0;
  const pct = usePure ? purePct : matchedPct;
  const inp = usePure ? pureInput : matchedInput;
  const cached = usePure ? pureCached : matchedCached;
  const out = usePure ? pureOutput : matchedOutput;
  const reason = usePure ? pureReasoning : matchedReasoning;
  const tot = usePure ? pureTotal : matchedTotal;

  if (pct <= 0.005 || tot <= 0) {
    return {
      window: win,
      totalPerPct: null,
      inputPerPct: null,
      uncachedInputPerPct: null,
      cachedInputPerPct: null,
      outputPerPct: null,
      reasoningPerPct: null,
      matchedPct: round2(pct),
      matchedTokens: roundInt(tot),
      pureSwarm: usePure,
    };
  }

  const uncached = Math.max(0, inp - cached);
  return {
    window: win,
    totalPerPct: roundInt(tot / pct),
    inputPerPct: roundInt(inp / pct),
    uncachedInputPerPct: roundInt(uncached / pct),
    cachedInputPerPct: roundInt(cached / pct),
    outputPerPct: roundInt(out / pct),
    reasoningPerPct: roundInt(reason / pct),
    matchedPct: round2(pct),
    matchedTokens: roundInt(tot),
    pureSwarm: usePure,
  };
}

export class UsageAnalyticsStore {
  private readonly filePath: string;
  private readonly dataDir: string;
  private hours = new Map<number, StoredHourlyBucket>();
  private weeklyCycles = new Map<string, StoredWeeklyCycle>();
  private currentCycleKey: Partial<Record<WorkerRuntime, string>> = {};
  private seededSwarmMembers: Record<string, boolean> = {};
  private seededInitialSwarms = false;
  private seededQuotaHistory = false;
  private codexAccountDaily: Record<string, number> = {};
  private codexAccountSummary: CodexAccountUsageSummary | null = null;
  private updatedAt: string = new Date().toISOString();
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.filePath = join(dataDir, 'usage-history.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath) || safeIsSymlink(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedUsageFile>;
      if (typeof parsed.updatedAt === 'string') this.updatedAt = parsed.updatedAt;
      if (parsed.seededSwarmMembers && typeof parsed.seededSwarmMembers === 'object') {
        this.seededSwarmMembers = { ...parsed.seededSwarmMembers };
      }
      if (typeof parsed.seededInitialSwarms === 'boolean') {
        this.seededInitialSwarms = parsed.seededInitialSwarms;
      }
      if (typeof parsed.seededQuotaHistory === 'boolean') {
        this.seededQuotaHistory = parsed.seededQuotaHistory;
      }
      let upgradedHours = false;
      function readRuntimeHour(raw: Partial<StoredRuntimeHour> & {
        pureOaiswarmWeeklyPct?: number;
        pureOaiswarmFiveHourPct?: number;
      }): StoredRuntimeHour {
        const { pureOaiswarmWeeklyPct, pureOaiswarmFiveHourPct, ...hour } = raw;
        if (pureOaiswarmWeeklyPct !== undefined || pureOaiswarmFiveHourPct !== undefined) upgradedHours = true;
        return {
          ...emptyRuntimeHour(),
          ...hour,
          pureSwarmWeeklyPct: raw.pureSwarmWeeklyPct ?? raw.pureOaiswarmWeeklyPct ?? 0,
          pureSwarmFiveHourPct: raw.pureSwarmFiveHourPct ?? raw.pureOaiswarmFiveHourPct ?? 0,
        };
      }
      if (parsed.hours && typeof parsed.hours === 'object') {
        for (const [k, raw] of Object.entries(parsed.hours)) {
          const hourStartMs = Number(raw?.hourStartMs ?? k);
          if (!Number.isFinite(hourStartMs) || hourStartMs <= 0) continue;
          this.hours.set(hourStartMs, {
            hourStartMs,
            codex: readRuntimeHour(raw?.codex ?? {}),
            gemini: readRuntimeHour(raw?.gemini ?? {}),
            claude: readRuntimeHour(raw?.claude ?? {}),
          });
        }
      }
      if (parsed.weeklyCycles && typeof parsed.weeklyCycles === 'object') {
        let repairedCycles = false;
        for (const [k, raw] of Object.entries(parsed.weeklyCycles)) {
          if (!raw || typeof raw !== 'object' || !raw.cycleKey) continue;
          const loadedCycle: StoredWeeklyCycle = {
            cycleKey: String(raw.cycleKey),
            runtime: raw.runtime === 'gemini' ? 'gemini' : raw.runtime === 'claude' ? 'claude' : 'codex',
            startedAtMs: Number(raw.startedAtMs ?? 0),
            resetsAtMs: typeof raw.resetsAtMs === 'number' ? raw.resetsAtMs : null,
            baselineUsedPct: Number(raw.baselineUsedPct ?? 0),
            globalUsedPct: Number(raw.globalUsedPct ?? 0),
            localUsedPct: Number(raw.localUsedPct ?? 0),
            remoteUsedPct: Number(raw.remoteUsedPct ?? 0),
            localActiveMinutes: Number(raw.localActiveMinutes ?? 0),
            tokens: {
              input: Number(raw.tokens?.input ?? 0),
              cachedInput: Number(raw.tokens?.cachedInput ?? 0),
              output: Number(raw.tokens?.output ?? 0),
              reasoning: Number(raw.tokens?.reasoning ?? 0),
              total: Number(raw.tokens?.total ?? 0),
              turns: Number(raw.tokens?.turns ?? 0),
            },
            hourlyPoints: raw.hourlyPoints && typeof raw.hourlyPoints === 'object' ? { ...raw.hourlyPoints } : {},
          };
          if (sanitizeWeeklyCycle(loadedCycle)) repairedCycles = true;
          this.weeklyCycles.set(k, loadedCycle);
        }
        // Also heal hourly buckets if legacy pre-clamp quota deltas exceed any cycle's real tracked headroom
        for (const cycle of this.weeklyCycles.values()) {
          const rt = cycle.runtime;
          const endMs = cycle.resetsAtMs ?? cycle.startedAtMs + WEEK_MS;
          const maxTracked = round2(Math.max(0, cycle.globalUsedPct - cycle.baselineUsedPct));
          const matchedHours: StoredRuntimeHour[] = [];
          let sumLocal = 0;
          let sumRemote = 0;
          for (const [hStart, bucket] of this.hours.entries()) {
            const isInterior = hStart >= cycle.startedAtMs && hStart + HOUR_MS <= endMs;
            const isOwnedBoundary =
              !isInterior &&
              hStart + HOUR_MS > cycle.startedAtMs &&
              hStart < endMs &&
              Boolean(cycle.hourlyPoints[String(hStart)]);
            if (!isInterior && !isOwnedBoundary) continue;
            const h = bucket[rt];
            if (h.weeklyLocalPct <= 0 && h.weeklyRemotePct <= 0) continue;
            matchedHours.push(h);
            sumLocal += h.weeklyLocalPct;
            sumRemote += h.weeklyRemotePct;
          }
          if (sumLocal + sumRemote > maxTracked + 0.5) {
            const scale = sumLocal + sumRemote > 0 ? maxTracked / (sumLocal + sumRemote) : 0;
            for (const h of matchedHours) {
              h.weeklyLocalPct = round2(h.weeklyLocalPct * scale);
              h.weeklyRemotePct = round2(h.weeklyRemotePct * scale);
              h.weeklyTotalPct = round2(h.weeklyLocalPct + h.weeklyRemotePct);
              h.matchedWeeklyPct = round2(Math.min(h.weeklyLocalPct, h.matchedWeeklyPct * scale));
              h.pureSwarmWeeklyPct = round2(Math.min(h.weeklyLocalPct, h.pureSwarmWeeklyPct * scale));
            }
            repairedCycles = true;
          }
        }
        if (repairedCycles) this.scheduleSave();
      }
      if (parsed.currentCycleKey && typeof parsed.currentCycleKey === 'object') {
        if (typeof parsed.currentCycleKey.codex === 'string') {
          this.currentCycleKey.codex = parsed.currentCycleKey.codex;
        }
        if (typeof parsed.currentCycleKey.gemini === 'string') {
          this.currentCycleKey.gemini = parsed.currentCycleKey.gemini;
        }
        if (typeof parsed.currentCycleKey.claude === 'string') {
          this.currentCycleKey.claude = parsed.currentCycleKey.claude;
        }
      }
      if (parsed.codexAccountDaily && typeof parsed.codexAccountDaily === 'object') {
        for (const [day, val] of Object.entries(parsed.codexAccountDaily)) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(day) && typeof val === 'number' && Number.isFinite(val) && val >= 0) {
            this.codexAccountDaily[day] = val;
          }
        }
      }
      if (parsed.codexAccountSummary && typeof parsed.codexAccountSummary === 'object') {
        this.codexAccountSummary = parsed.codexAccountSummary;
      }
      if (upgradedHours) this.scheduleSave();
    } catch {
      // Ignore corrupt file; starts clean without crashing MCP server
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    this.updatedAt = new Date().toISOString();
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return;
    this.dirty = false;
    let tmpPath: string | null = null;
    try {
      const parent = dirname(this.filePath);
      if (existsSync(parent) && safeIsSymlink(parent)) return;
      mkdirSync(parent, { recursive: true });
      if (existsSync(this.filePath) && safeIsSymlink(this.filePath)) return;
      const hoursObj: Record<string, StoredHourlyBucket> = {};
      for (const [k, v] of this.hours.entries()) {
        hoursObj[String(k)] = v;
      }
      const payload: PersistedUsageFile = {
        version: 1,
        updatedAt: this.updatedAt,
        seededSwarmMembers: this.seededSwarmMembers,
        seededInitialSwarms: this.seededInitialSwarms,
        seededQuotaHistory: this.seededQuotaHistory,
        hours: hoursObj,
        weeklyCycles: Object.fromEntries(this.weeklyCycles.entries()),
        currentCycleKey: this.currentCycleKey,
        codexAccountDaily: this.codexAccountDaily,
        codexAccountSummary: this.codexAccountSummary,
      };
      tmpPath = atomicTempPath(this.filePath);
      writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(tmpPath, this.filePath);
      tmpPath = null;
    } catch {
      if (tmpPath) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // Best-effort temp cleanup
        }
      }
    }
  }

  private getOrCreateHour(atMs: number): StoredHourlyBucket {
    const key = floorHourUtc(atMs);
    let bucket = this.hours.get(key);
    if (!bucket) {
      bucket = {
        hourStartMs: key,
        codex: emptyRuntimeHour(),
        gemini: emptyRuntimeHour(),
        claude: emptyRuntimeHour(),
      };
      this.hours.set(key, bucket);
    }
    return bucket;
  }

  private getOrCreateWeeklyCycle(
    runtime: WorkerRuntime,
    resetsAtUnix: number | null,
    atMs: number,
    initialUsedPct: number,
  ): StoredWeeklyCycle {
    const info = computeCycleKey(runtime, resetsAtUnix, atMs);
    // Also match an existing cycle if resetsAtUnix is within tolerance
    let existing = this.weeklyCycles.get(info.cycleKey);
    if (!existing && resetsAtUnix !== null) {
      const resetsAtMs = resetsAtUnix * 1000;
      for (const c of this.weeklyCycles.values()) {
        if (
          c.runtime === runtime &&
          c.resetsAtMs !== null &&
          Math.abs(c.resetsAtMs - resetsAtMs) <= RESET_CYCLE_TOLERANCE_SEC * 1000
        ) {
          existing = c;
          break;
        }
      }
    }
    if (existing) {
      if (resetsAtUnix !== null) {
        existing.resetsAtMs = resetsAtUnix * 1000;
        existing.startedAtMs = resetsAtUnix * 1000 - WEEK_MS;
      }
      this.currentCycleKey[runtime] = existing.cycleKey;
      return existing;
    }
    const created: StoredWeeklyCycle = {
      cycleKey: info.cycleKey,
      runtime,
      startedAtMs: info.startedAtMs,
      resetsAtMs: info.resetsAtMs,
      baselineUsedPct: round2(Math.max(0, Math.min(100, initialUsedPct))),
      globalUsedPct: round2(Math.max(0, Math.min(100, initialUsedPct))),
      localUsedPct: 0,
      remoteUsedPct: 0,
      localActiveMinutes: 0,
      tokens: { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0, turns: 0 },
      hourlyPoints: {},
    };
    this.weeklyCycles.set(created.cycleKey, created);
    this.currentCycleKey[runtime] = created.cycleKey;
    return created;
  }

  private isCycleActiveAt(c: StoredWeeklyCycle, atMs: number): boolean {
    const tol = RESET_CYCLE_TOLERANCE_SEC * 1000;
    const endMs = c.resetsAtMs ?? c.startedAtMs + WEEK_MS;
    return c.startedAtMs - tol <= atMs && endMs + tol >= atMs;
  }

  private getCurrentWeeklyCycle(runtime: WorkerRuntime, atMs = Date.now()): StoredWeeklyCycle | null {
    const key = this.currentCycleKey[runtime];
    if (key) {
      const found = this.weeklyCycles.get(key);
      if (found && this.isCycleActiveAt(found, atMs)) return found;
    }
    // Find latest active cycle covering atMs for runtime
    let best: StoredWeeklyCycle | null = null;
    for (const c of this.weeklyCycles.values()) {
      if (c.runtime !== runtime || !this.isCycleActiveAt(c, atMs)) continue;
      if (!best || c.startedAtMs > best.startedAtMs) best = c;
    }
    if (best) {
      this.currentCycleKey[runtime] = best.cycleKey;
      return best;
    }
    return null;
  }

  /** Record active local dialogue minute (idempotent per UTC minute). */
  recordLocalActiveMinute(runtime: WorkerRuntime, atMs = Date.now()): void {
    const bucket = this.getOrCreateHour(atMs);
    const rt = bucket[runtime];
    const minSlot = Math.floor(atMs / 60_000);
    if (rt.lastActiveMin === minSlot) return;
    rt.lastActiveMin = minSlot;
    rt.localActiveMinutes = Math.min(60, rt.localActiveMinutes + 1);

    const cycle = this.getCurrentWeeklyCycle(runtime, atMs);
    if (cycle) {
      cycle.localActiveMinutes += 1;
      const hKey = String(floorHourUtc(atMs));
      const pt = cycle.hourlyPoints[hKey];
      if (pt) {
        pt.localActiveMinutes = Math.min(60, pt.localActiveMinutes + 1);
      } else {
        cycle.hourlyPoints[hKey] = {
          atMs: floorHourUtc(atMs),
          globalUsedPct: cycle.globalUsedPct,
          localCumPct: cycle.localUsedPct,
          remoteCumPct: cycle.remoteUsedPct,
          deltaLocalPct: 0,
          deltaRemotePct: 0,
          localActiveMinutes: 1,
          localTokens: 0,
        };
      }
    }
    this.scheduleSave();
  }

  /** Record incremental observed token usage for Codex or Gemini workers. */
  recordTokenDelta(
    runtime: WorkerRuntime,
    delta: TokenDeltaInput,
    opts?: { atMs?: number; isSwarmOnly?: boolean },
  ): void {
    const input = Math.max(0, Number(delta.input) || 0);
    const cachedInput = Math.max(0, Math.min(input, Number(delta.cachedInput) || 0));
    const output = Math.max(0, Number(delta.output) || 0);
    const reasoning = Math.max(0, Math.min(output, Number(delta.reasoning) || 0));
    const total = Math.max(input + output, Number(delta.total) || 0);
    const turns = Math.max(0, Number(delta.turns) || 0);
    if (total <= 0 && turns <= 0) return;

    const atMs = opts?.atMs ?? Date.now();
    const bucket = this.getOrCreateHour(atMs);
    const rt = bucket[runtime];
    rt.input += input;
    rt.cachedInput += cachedInput;
    rt.output += output;
    rt.reasoning += reasoning;
    rt.total += total;
    rt.turns += turns;

    if (opts?.isSwarmOnly !== false) {
      rt.pureInput += input;
      rt.pureCachedInput += cachedInput;
      rt.pureOutput += output;
      rt.pureReasoning += reasoning;
      rt.pureTotal += total;
    }

    const cycle = this.getCurrentWeeklyCycle(runtime, atMs);
    if (cycle) {
      cycle.tokens.input += input;
      cycle.tokens.cachedInput += cachedInput;
      cycle.tokens.output += output;
      cycle.tokens.reasoning += reasoning;
      cycle.tokens.total += total;
      cycle.tokens.turns += turns;
      const hKey = String(floorHourUtc(atMs));
      const pt = cycle.hourlyPoints[hKey];
      if (pt) {
        pt.localTokens += total;
        pt.localInput = (pt.localInput ?? 0) + input;
        pt.localCachedInput = (pt.localCachedInput ?? 0) + cachedInput;
        pt.localOutput = (pt.localOutput ?? 0) + output;
        pt.localReasoning = (pt.localReasoning ?? 0) + reasoning;
      } else {
        cycle.hourlyPoints[hKey] = {
          atMs: floorHourUtc(atMs),
          globalUsedPct: cycle.globalUsedPct,
          localCumPct: cycle.localUsedPct,
          remoteCumPct: cycle.remoteUsedPct,
          deltaLocalPct: 0,
          deltaRemotePct: 0,
          localActiveMinutes: 0,
          localTokens: total,
          localInput: input,
          localCachedInput: cachedInput,
          localOutput: output,
          localReasoning: reasoning,
        };
      }
    }
    this.scheduleSave();
  }

  /** Record a quota observation & monotonic positive delta (with local vs remote attribution). */
  recordQuotaDelta(input: QuotaDeltaInput): void {
    const atMs = input.atMs;
    const bucket = this.getOrCreateHour(atMs);
    const rt = bucket[input.runtime];
    const delta = Math.max(0, Number(input.deltaPct) || 0);
    const curPct = Math.max(0, Math.min(100, Number(input.currentUsedPct) || 0));

    if (input.window === '7d') {
      rt.endWeeklyUsedPct = round2(curPct);
      const initialBaseline = round2(Math.max(0, curPct - delta));
      const cycle = this.getOrCreateWeeklyCycle(input.runtime, input.resetsAtUnix, atMs, initialBaseline);
      // Update cycle high-water global used %
      if (curPct > cycle.globalUsedPct) {
        cycle.globalUsedPct = round2(curPct);
      }
      // Enforce invariant: baselineUsedPct + localUsedPct + remoteUsedPct <= globalUsedPct <= 100
      const headroom = round2(
        Math.max(0, cycle.globalUsedPct - cycle.baselineUsedPct - cycle.localUsedPct - cycle.remoteUsedPct),
      );
      const effectiveDelta = delta > 0 ? round2(Math.min(delta, headroom)) : 0;
      if (effectiveDelta > 0) {
        rt.weeklyTotalPct = round2(rt.weeklyTotalPct + effectiveDelta);
        if (input.isLocal) {
          rt.weeklyLocalPct = round2(rt.weeklyLocalPct + effectiveDelta);
          rt.matchedWeeklyPct = round2(rt.matchedWeeklyPct + effectiveDelta);
          if (input.isSwarmOnly) {
            rt.pureSwarmWeeklyPct = round2(rt.pureSwarmWeeklyPct + effectiveDelta);
          }
          cycle.localUsedPct = round2(cycle.localUsedPct + effectiveDelta);
        } else {
          rt.weeklyRemotePct = round2(rt.weeklyRemotePct + effectiveDelta);
          cycle.remoteUsedPct = round2(cycle.remoteUsedPct + effectiveDelta);
        }
      }
      const hKey = String(floorHourUtc(atMs));
      const pt = cycle.hourlyPoints[hKey];
      if (pt) {
        pt.globalUsedPct = Math.max(pt.globalUsedPct, round2(curPct));
        pt.localCumPct = cycle.localUsedPct;
        pt.remoteCumPct = cycle.remoteUsedPct;
        if (effectiveDelta > 0) {
          if (input.isLocal) pt.deltaLocalPct = round2(pt.deltaLocalPct + effectiveDelta);
          else pt.deltaRemotePct = round2(pt.deltaRemotePct + effectiveDelta);
        }
      } else {
        cycle.hourlyPoints[hKey] = {
          atMs: floorHourUtc(atMs),
          globalUsedPct: round2(curPct),
          localCumPct: cycle.localUsedPct,
          remoteCumPct: cycle.remoteUsedPct,
          deltaLocalPct: input.isLocal ? round2(effectiveDelta) : 0,
          deltaRemotePct: !input.isLocal ? round2(effectiveDelta) : 0,
          localActiveMinutes: 0,
          localTokens: 0,
        };
      }
    } else {
      rt.endFiveHourUsedPct = round2(curPct);
      if (delta > 0) {
        rt.fiveHourTotalPct = round2(rt.fiveHourTotalPct + delta);
        if (input.isLocal) {
          rt.fiveHourLocalPct = round2(rt.fiveHourLocalPct + delta);
          rt.matchedFiveHourPct = round2(rt.matchedFiveHourPct + delta);
          if (input.isSwarmOnly) {
            rt.pureSwarmFiveHourPct = round2(rt.pureSwarmFiveHourPct + delta);
          }
        } else {
          rt.fiveHourRemotePct = round2(rt.fiveHourRemotePct + delta);
        }
      }
    }
    this.scheduleSave();
  }

  /** Record official Codex account daily token history from `account/usage/read`. */
  recordCodexAccountUsage(raw: Record<string, unknown>, nowMs = Date.now()): void {
    const summaryObj = (raw.summary ?? {}) as Record<string, unknown>;
    const buckets = Array.isArray(raw.dailyUsageBuckets)
      ? (raw.dailyUsageBuckets as Array<{ startDate?: string; tokens?: number }>)
      : [];
    let firstDate: string | null = this.codexAccountSummary?.firstRecordedDate ?? null;
    for (const b of buckets) {
      if (!b || typeof b.startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.startDate)) continue;
      const tok = Number(b.tokens ?? 0);
      if (!Number.isFinite(tok) || tok < 0) continue;
      this.codexAccountDaily[b.startDate] = Math.max(this.codexAccountDaily[b.startDate] ?? 0, roundInt(tok));
      if (!firstDate || b.startDate < firstDate) firstDate = b.startDate;
    }
    const numOrNull = (v: unknown): number | null => {
      const n = Number(v);
      return v !== null && v !== undefined && Number.isFinite(n) ? n : null;
    };
    this.codexAccountSummary = {
      lifetimeTokens: numOrNull(summaryObj.lifetimeTokens),
      peakDailyTokens: numOrNull(summaryObj.peakDailyTokens),
      longestRunningTurnSec: numOrNull(summaryObj.longestRunningTurnSec),
      currentStreakDays: numOrNull(summaryObj.currentStreakDays),
      longestStreakDays: numOrNull(summaryObj.longestStreakDays),
      firstRecordedDate: firstDate,
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.scheduleSave();
  }

  /**
   * One-time idempotent startup seed from existing `swarms/<id>/members.json` and `quota-history.json`
   * so users upgrading from earlier versions immediately have rich historical charts without double counting.
   */
  seedFromExistingDataDir(): void {
    if (this.seededInitialSwarms && this.seededQuotaHistory) return;
    let changed = false;

    // 1. One-time seed of token usage from legacy persisted swarm members
    const swarmsDir = join(this.dataDir, 'swarms');
    const activeWindows: Array<{ runtime: WorkerRuntime; startMs: number; endMs: number }> = [];
    if (!this.seededInitialSwarms) {
      this.seededInitialSwarms = true;
      changed = true;
      if (existsSync(swarmsDir) && !safeIsSymlink(swarmsDir)) {
        try {
          for (const entry of readdirSync(swarmsDir, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const membersPath = join(swarmsDir, entry.name, 'members.json');
            if (!existsSync(membersPath) || safeIsSymlink(membersPath)) continue;
            let membersObj: Record<string, SwarmMember>;
            try {
              membersObj = JSON.parse(readFileSync(membersPath, 'utf8')) as Record<string, SwarmMember>;
            } catch {
              continue;
            }
            if (!membersObj || typeof membersObj !== 'object') continue;
            for (const m of Object.values(membersObj)) {
              if (!m || typeof m !== 'object' || !m.name) continue;
              const rt: WorkerRuntime = m.runtime === 'gemini' ? 'gemini' : m.runtime === 'claude' ? 'claude' : 'codex';
              const startMs = Date.parse(m.createdAt || m.updatedAt || '');
              const endMs = Date.parse(m.lastActivityAt || m.updatedAt || m.createdAt || '');
              if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
                activeWindows.push({
                  runtime: rt,
                  startMs: Math.min(startMs, endMs),
                  endMs: Math.max(startMs, endMs) + 120_000,
                });
              }
              const seedKey = `${entry.name}:${m.name}`;
              if (this.seededSwarmMembers[seedKey]) continue;
              if (!m.killed && (m.status === 'working' || m.status === 'starting')) continue;
              this.seededSwarmMembers[seedKey] = true;
              const tu = m.tokenUsage;
              if (!tu || (tu.total <= 0 && tu.input <= 0 && tu.output <= 0)) continue;
              const ts = Number.isFinite(endMs) ? endMs : Number.isFinite(startMs) ? startMs : Date.now();
              const bucket = this.getOrCreateHour(ts);
              const h = bucket[rt];
              const inp = Math.max(0, Number(tu.input) || 0);
              const cached = Math.max(0, Math.min(inp, Number(tu.cachedInput) || 0));
              const out = Math.max(0, Number(tu.output) || 0);
              const reason = Math.max(0, Math.min(out, Number(tu.reasoning) || 0));
              const tot = Math.max(inp + out, Number(tu.total) || 0);
              h.input += inp;
              h.cachedInput += cached;
              h.output += out;
              h.reasoning += reason;
              h.total += tot;
              h.turns += Math.max(1, Number(m.steps) > 0 ? 1 : 0);
              h.pureInput += inp;
              h.pureCachedInput += cached;
              h.pureOutput += out;
              h.pureReasoning += reason;
              h.pureTotal += tot;
              changed = true;
            }
          }
        } catch {
          // Non-fatal seed scan error
        }
      }
    }

    // 2. One-time seed from legacy `quota-history.json` samples (monotonic high-water-mark jitter filter)
    if (!this.seededQuotaHistory) {
      const quotaPath = join(this.dataDir, 'quota-history.json');
      this.seededQuotaHistory = true;
      changed = true;
      if (existsSync(quotaPath) && !safeIsSymlink(quotaPath)) {
        try {
          const parsed = JSON.parse(readFileSync(quotaPath, 'utf8')) as {
            samples?: Array<{
              at: number;
              limitId: string;
              windowDurationMins: number;
              usedPercent: number;
              resetsAtUnix: number | null;
            }>;
          };
          const samples = Array.isArray(parsed.samples)
            ? [...parsed.samples].sort((a, b) => a.at - b.at)
            : [];
          const hwm = new Map<string, { resetsAtUnix: number | null; maxUsed: number }>();
          for (const s of samples) {
            if (!s || typeof s.at !== 'number' || typeof s.usedPercent !== 'number') continue;
            if (s.limitId !== 'codex' && s.limitId !== 'gemini' && s.limitId !== 'claude') continue;
            const rt: WorkerRuntime = s.limitId === 'gemini' ? 'gemini' : s.limitId === 'claude' ? 'claude' : 'codex';
            const win: '5h' | '7d' = s.windowDurationMins <= 480 ? '5h' : '7d';
            const k = `${rt}:${win}`;
            const prev = hwm.get(k);
            let delta = 0;
            if (!prev) {
              hwm.set(k, { resetsAtUnix: s.resetsAtUnix ?? null, maxUsed: s.usedPercent });
            } else {
              const sameCycle =
                prev.resetsAtUnix === null ||
                s.resetsAtUnix === null ||
                Math.abs(prev.resetsAtUnix - s.resetsAtUnix) <= RESET_CYCLE_TOLERANCE_SEC;
              if (!sameCycle) {
                hwm.set(k, { resetsAtUnix: s.resetsAtUnix ?? null, maxUsed: s.usedPercent });
                delta = s.usedPercent > 0 ? s.usedPercent : 0;
              } else if (s.usedPercent > prev.maxUsed) {
                delta = s.usedPercent - prev.maxUsed;
                prev.maxUsed = s.usedPercent;
              }
            }
            const wasLocal = activeWindows.some(
              (w) => w.runtime === rt && s.at >= w.startMs - 60_000 && s.at <= w.endMs,
            );
            this.recordQuotaDelta({
              runtime: rt,
              window: win,
              deltaPct: delta,
              currentUsedPct: s.usedPercent,
              resetsAtUnix: s.resetsAtUnix ?? null,
              isLocal: wasLocal,
              isSwarmOnly: wasLocal,
              atMs: s.at,
            });
          }
        } catch {
          // Non-fatal legacy seed error
        }
      }
    }

    if (changed) this.scheduleSave();
  }

  /** Get current weekly cycle local vs remote totals for live QuotaWindowTelemetry enrichment. */
  getCurrentWeeklyAttribution(runtime: WorkerRuntime, resetsAtUnix: number | null, nowMs = Date.now()): {
    localUsedPct: number;
    remoteUsedPct: number;
  } {
    const info = computeCycleKey(runtime, resetsAtUnix, nowMs);
    let cycle = this.weeklyCycles.get(info.cycleKey);
    if (!cycle && resetsAtUnix !== null) {
      const targetMs = resetsAtUnix * 1000;
      for (const c of this.weeklyCycles.values()) {
        if (
          c.runtime === runtime &&
          c.resetsAtMs !== null &&
          Math.abs(c.resetsAtMs - targetMs) <= RESET_CYCLE_TOLERANCE_SEC * 1000
        ) {
          cycle = c;
          break;
        }
      }
    }
    return {
      localUsedPct: cycle ? round2(cycle.localUsedPct) : 0,
      remoteUsedPct: cycle ? round2(cycle.remoteUsedPct) : 0,
    };
  }

  /** Get compact efficiency summary for live QuotaSnapshot top bar. */
  getEfficiencySummary(runtime: WorkerRuntime, sinceMs?: number): TokensPerPercentSummary {
    const list: StoredRuntimeHour[] = [];
    for (const [hourMs, b] of this.hours.entries()) {
      if (sinceMs !== undefined && hourMs < sinceMs) continue;
      list.push(b[runtime]);
    }
    return {
      weekly: computeEfficiencyFromHours(list, '7d'),
      fiveHour: computeEfficiencyFromHours(list, '5h'),
    };
  }

  /**
   * Build bounded UsageAnalyticsResponse for the Control Center Usage & Drain tab.
   * Supports indefinite history paging back to the first recorded day!
   */
  queryAnalytics(opts: {
    granularity?: UsageGranularity;
    startMs?: number;
    endMs?: number;
    limit?: number;
    codexCycleKey?: string | null;
    geminiCycleKey?: string | null;
    claudeCycleKey?: string | null;
    nowMs?: number;
    quota: QuotaSnapshot;
    machineActivity: MachineDialogueStatus;
  }): UsageAnalyticsResponse {
    const nowMs = opts.nowMs ?? Date.now();
    const granularity: UsageGranularity = opts.granularity ?? 'day';
    const maxLimit = granularity === 'hour' ? 168 : granularity === 'day' ? 180 : 104;
    const defaultSpanBuckets = granularity === 'hour' ? 48 : granularity === 'day' ? 30 : 16;
    const limit = Math.max(1, Math.min(maxLimit, opts.limit ?? defaultSpanBuckets));

    // Determine earliest & latest recorded timestamps across BOTH local hourly ledger AND Codex account daily history
    let earliestMs: number | null = null;
    let latestMs: number | null = null;
    for (const hMs of this.hours.keys()) {
      if (earliestMs === null || hMs < earliestMs) earliestMs = hMs;
      if (latestMs === null || hMs > latestMs) latestMs = hMs;
    }
    for (const dayStr of Object.keys(this.codexAccountDaily)) {
      const ms = Date.parse(`${dayStr}T00:00:00.000Z`);
      if (!Number.isFinite(ms)) continue;
      if (earliestMs === null || ms < earliestMs) earliestMs = ms;
      if (latestMs === null || ms > latestMs) latestMs = ms;
    }

    const stepMs = granularity === 'hour' ? HOUR_MS : granularity === 'day' ? DAY_MS : WEEK_MS;
    const floorFn = granularity === 'hour' ? floorHourUtc : granularity === 'day' ? floorDayUtc : floorWeekUtc;

    const rangeEndBucket = floorFn(opts.endMs ?? nowMs);
    const rangeEndMs = rangeEndBucket + stepMs;
    let rangeStartMs: number;
    if (opts.startMs !== undefined && Number.isFinite(opts.startMs)) {
      rangeStartMs = floorFn(opts.startMs);
      // Cap span to maxLimit buckets so MCP frame stays compact
      const maxStart = rangeEndBucket - (maxLimit - 1) * stepMs;
      if (rangeStartMs < maxStart) rangeStartMs = maxStart;
    } else {
      rangeStartMs = rangeEndBucket - (limit - 1) * stepMs;
    }
    if (rangeStartMs > rangeEndBucket) rangeStartMs = rangeEndBucket;

    // Aggregate hourly buckets into the requested granularity slots
    interface AccSlot {
      startMs: number;
      endMs: number;
      codexHours: StoredRuntimeHour[];
      geminiHours: StoredRuntimeHour[];
      claudeHours: StoredRuntimeHour[];
      codexAccTokens: number;
      codex: {
        tokens: { input: number; cachedInput: number; output: number; reasoning: number; total: number; turns: number };
        quota: RuntimeQuotaDrain;
        localActiveMinutes: number;
      };
      gemini: {
        tokens: { input: number; cachedInput: number; output: number; reasoning: number; total: number; turns: number };
        quota: RuntimeQuotaDrain;
        localActiveMinutes: number;
      };
      claude: {
        tokens: { input: number; cachedInput: number; output: number; reasoning: number; total: number; turns: number };
        quota: RuntimeQuotaDrain;
        localActiveMinutes: number;
      };
    }

    const slotMap = new Map<number, AccSlot>();
    for (let t = rangeStartMs; t <= rangeEndBucket; t += stepMs) {
      slotMap.set(t, {
        startMs: t,
        endMs: t + stepMs,
        codexHours: [],
        geminiHours: [],
        claudeHours: [],
        codexAccTokens: 0,
        codex: {
          tokens: { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0, turns: 0 },
          quota: emptyQuotaDrain(),
          localActiveMinutes: 0,
        },
        gemini: {
          tokens: { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0, turns: 0 },
          quota: emptyQuotaDrain(),
          localActiveMinutes: 0,
        },
        claude: {
          tokens: { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0, turns: 0 },
          quota: emptyQuotaDrain(),
          localActiveMinutes: 0,
        },
      });
    }

    const mergeRuntimeIntoSlot = (
      dst: AccSlot['codex'],
      dstHours: StoredRuntimeHour[],
      src: StoredRuntimeHour,
    ) => {
      dstHours.push(src);
      dst.tokens.input += src.input;
      dst.tokens.cachedInput += src.cachedInput;
      dst.tokens.output += src.output;
      dst.tokens.reasoning += src.reasoning;
      dst.tokens.total += src.total;
      dst.tokens.turns += src.turns;
      dst.quota.weeklyTotalPct = round2(dst.quota.weeklyTotalPct + src.weeklyTotalPct);
      dst.quota.weeklyLocalPct = round2(dst.quota.weeklyLocalPct + src.weeklyLocalPct);
      dst.quota.weeklyRemotePct = round2(dst.quota.weeklyRemotePct + src.weeklyRemotePct);
      dst.quota.fiveHourTotalPct = round2(dst.quota.fiveHourTotalPct + src.fiveHourTotalPct);
      dst.quota.fiveHourLocalPct = round2(dst.quota.fiveHourLocalPct + src.fiveHourLocalPct);
      dst.quota.fiveHourRemotePct = round2(dst.quota.fiveHourRemotePct + src.fiveHourRemotePct);
      if (src.endWeeklyUsedPct !== null) dst.quota.endWeeklyUsedPct = src.endWeeklyUsedPct;
      if (src.endFiveHourUsedPct !== null) dst.quota.endFiveHourUsedPct = src.endFiveHourUsedPct;
      dst.localActiveMinutes += src.localActiveMinutes;
    };

    const sortedHours = Array.from(this.hours.values()).sort((a, b) => a.hourStartMs - b.hourStartMs);
    const inRangeCodexHours: StoredRuntimeHour[] = [];
    const inRangeGeminiHours: StoredRuntimeHour[] = [];
    const inRangeClaudeHours: StoredRuntimeHour[] = [];
    const allCodexHours: StoredRuntimeHour[] = [];
    const allGeminiHours: StoredRuntimeHour[] = [];
    const allClaudeHours: StoredRuntimeHour[] = [];

    for (const h of sortedHours) {
      allCodexHours.push(h.codex);
      allGeminiHours.push(h.gemini);
      allClaudeHours.push(h.claude);
      if (h.hourStartMs < rangeStartMs || h.hourStartMs >= rangeEndMs) continue;
      inRangeCodexHours.push(h.codex);
      inRangeGeminiHours.push(h.gemini);
      inRangeClaudeHours.push(h.claude);
      const slotKey = floorFn(h.hourStartMs);
      const slot = slotMap.get(slotKey);
      if (!slot) continue;
      mergeRuntimeIntoSlot(slot.codex, slot.codexHours, h.codex);
      mergeRuntimeIntoSlot(slot.gemini, slot.geminiHours, h.gemini);
      mergeRuntimeIntoSlot(slot.claude, slot.claudeHours, h.claude);
    }

    // Overlay Codex official account daily token history onto Day / Week slots
    if (granularity !== 'hour') {
      for (const [dayStr, tok] of Object.entries(this.codexAccountDaily)) {
        const dayMs = Date.parse(`${dayStr}T00:00:00.000Z`);
        if (!Number.isFinite(dayMs) || dayMs < rangeStartMs || dayMs >= rangeEndMs) continue;
        const slotKey = floorFn(dayMs);
        const slot = slotMap.get(slotKey);
        if (slot) slot.codexAccTokens += tok;
      }
    }

    const totalCodex = { tokens: emptyTokenCounts(), quota: emptyQuotaDrain(), localActiveMinutes: 0 };
    const totalGemini = { tokens: emptyTokenCounts(), quota: emptyQuotaDrain(), localActiveMinutes: 0 };
    const totalClaude = { tokens: emptyTokenCounts(), quota: emptyQuotaDrain(), localActiveMinutes: 0 };

    const addTotals = (
      dst: { tokens: RuntimeTokenCounts; quota: RuntimeQuotaDrain; localActiveMinutes: number },
      tok: RuntimeTokenCounts,
      q: RuntimeQuotaDrain,
      mins: number,
    ) => {
      dst.tokens.input += tok.input;
      dst.tokens.cachedInput += tok.cachedInput;
      dst.tokens.uncachedInput += tok.uncachedInput;
      dst.tokens.output += tok.output;
      dst.tokens.reasoning += tok.reasoning;
      dst.tokens.total += tok.total;
      dst.tokens.turns += tok.turns;
      dst.quota.weeklyTotalPct = round2(dst.quota.weeklyTotalPct + q.weeklyTotalPct);
      dst.quota.weeklyLocalPct = round2(dst.quota.weeklyLocalPct + q.weeklyLocalPct);
      dst.quota.weeklyRemotePct = round2(dst.quota.weeklyRemotePct + q.weeklyRemotePct);
      dst.quota.fiveHourTotalPct = round2(dst.quota.fiveHourTotalPct + q.fiveHourTotalPct);
      dst.quota.fiveHourLocalPct = round2(dst.quota.fiveHourLocalPct + q.fiveHourLocalPct);
      dst.quota.fiveHourRemotePct = round2(dst.quota.fiveHourRemotePct + q.fiveHourRemotePct);
      if (q.endWeeklyUsedPct !== null) dst.quota.endWeeklyUsedPct = q.endWeeklyUsedPct;
      if (q.endFiveHourUsedPct !== null) dst.quota.endFiveHourUsedPct = q.endFiveHourUsedPct;
      dst.localActiveMinutes += mins;
    };

    const buckets: UsageSeriesBucket[] = [];
    for (const slot of slotMap.values()) {
      const cTok = toTokenCounts(slot.codex.tokens);
      const gTok = toTokenCounts(slot.gemini.tokens);
      const clTok = toTokenCounts(slot.claude.tokens);
      const cEff = computeEfficiencyFromHours(slot.codexHours, '7d');
      const gEff = computeEfficiencyFromHours(slot.geminiHours, '7d');
      const clEff = computeEfficiencyFromHours(slot.claudeHours, '7d');
      addTotals(totalCodex, cTok, slot.codex.quota, slot.codex.localActiveMinutes);
      addTotals(totalGemini, gTok, slot.gemini.quota, slot.gemini.localActiveMinutes);
      addTotals(totalClaude, clTok, slot.claude.quota, slot.claude.localActiveMinutes);
      buckets.push({
        startMs: slot.startMs,
        endMs: slot.endMs,
        label: formatBucketLabel(slot.startMs, granularity),
        codex: {
          tokens: cTok,
          ...(slot.codexAccTokens > 0 ? { accountTotalTokens: roundInt(slot.codexAccTokens) } : {}),
          quota: slot.codex.quota,
          localActiveMinutes: slot.codex.localActiveMinutes,
          tokensPerWeeklyPct: cEff.totalPerPct,
          inputPerWeeklyPct: cEff.inputPerPct,
          outputPerWeeklyPct: cEff.outputPerPct,
        },
        gemini: {
          tokens: gTok,
          quota: slot.gemini.quota,
          localActiveMinutes: slot.gemini.localActiveMinutes,
          tokensPerWeeklyPct: gEff.totalPerPct,
          inputPerWeeklyPct: gEff.inputPerPct,
          outputPerWeeklyPct: gEff.outputPerPct,
        },
        claude: {
          tokens: clTok,
          quota: slot.claude.quota,
          localActiveMinutes: slot.claude.localActiveMinutes,
          tokensPerWeeklyPct: clEff.totalPerPct,
          inputPerWeeklyPct: clEff.inputPerPct,
          outputPerWeeklyPct: clEff.outputPerPct,
        },
      });
    }

    // Build weekly local-vs-global cycle summaries (newest first, preserved indefinitely!)
    const mapCyclePoints = (cycle: StoredWeeklyCycle | null): WeeklyAttributionPoint[] =>
      cycle
        ? Object.values(cycle.hourlyPoints)
            .sort((a, b) => a.atMs - b.atMs)
            .map((p) => ({
              atMs: p.atMs,
              label: formatBucketLabel(p.atMs, 'hour'),
              globalUsedPct: round2(p.globalUsedPct),
              localCumPct: round2(p.localCumPct),
              remoteCumPct: round2(p.remoteCumPct),
              deltaLocalPct: round2(p.deltaLocalPct),
              deltaRemotePct: round2(p.deltaRemotePct),
              localActiveMinutes: p.localActiveMinutes,
              localTokens: roundInt(p.localTokens),
            }))
        : [];

    const computeCycleEfficiency = (
      runtime: WorkerRuntime,
      cycle: StoredWeeklyCycle | null,
      allRuntimeCycles: StoredWeeklyCycle[],
    ): TokensPerPercentMetric => {
      if (!cycle) return emptyEfficiencyMetric('7d');
      const endMs = cycle.resetsAtMs ?? cycle.startedAtMs + WEEK_MS;
      const cycleHours: StoredRuntimeHour[] = [];

      const synthesizeBoundaryHour = (
        hKey: string,
        hourBucket: StoredRuntimeHour | null,
        isStartBoundary: boolean,
      ): StoredRuntimeHour | null => {
        const pt = cycle.hourlyPoints[hKey];
        const deltaLocal = pt ? Math.max(0, Number(pt.deltaLocalPct) || 0) : 0;
        if (deltaLocal <= 0) return null;

        let tokTotal = pt ? Math.max(0, Number(pt.localTokens) || 0) : 0;
        let tokInput = pt?.localInput ?? 0;
        let tokCached = pt?.localCachedInput ?? 0;
        let tokOutput = pt?.localOutput ?? 0;
        let tokReason = pt?.localReasoning ?? 0;

        // If tokens arrived just after reset before the first quota poll opened the new cycle,
        // recover the unattributed slice of this shared boundary hour by subtracting sibling cycles.
        if (tokTotal <= 0 && isStartBoundary && hourBucket && hourBucket.total > 0) {
          let siblingTok = 0;
          let siblingIn = 0;
          let siblingCache = 0;
          let siblingOut = 0;
          let siblingReas = 0;
          for (const other of allRuntimeCycles) {
            if (other.cycleKey === cycle.cycleKey) continue;
            const opt = other.hourlyPoints[hKey];
            if (!opt) continue;
            siblingTok += Math.max(0, Number(opt.localTokens) || 0);
            siblingIn += Math.max(0, Number(opt.localInput) || 0);
            siblingCache += Math.max(0, Number(opt.localCachedInput) || 0);
            siblingOut += Math.max(0, Number(opt.localOutput) || 0);
            siblingReas += Math.max(0, Number(opt.localReasoning) || 0);
          }
          tokTotal = Math.max(0, hourBucket.total - siblingTok);
          if (siblingTok > 0 && siblingIn + siblingOut > 0) {
            tokInput = Math.max(0, hourBucket.input - siblingIn);
            tokCached = Math.max(0, Math.min(tokInput, hourBucket.cachedInput - siblingCache));
            tokOutput = Math.max(0, hourBucket.output - siblingOut);
            tokReason = Math.max(0, Math.min(tokOutput, hourBucket.reasoning - siblingReas));
          } else if (tokTotal > 0 && hourBucket.total > 0) {
            const ratio = Math.min(1, tokTotal / hourBucket.total);
            tokInput = roundInt(hourBucket.input * ratio);
            tokCached = roundInt(hourBucket.cachedInput * ratio);
            tokOutput = roundInt(hourBucket.output * ratio);
            tokReason = roundInt(hourBucket.reasoning * ratio);
          }
        } else if (tokTotal > 0 && tokInput + tokOutput <= 0) {
          // Legacy persisted point without split fields: derive split proportions from cycle or hour bucket
          const ref = cycle.tokens.total > 0 ? cycle.tokens : hourBucket;
          if (ref && ref.total > 0) {
            const ratio = tokTotal / ref.total;
            tokInput = roundInt(ref.input * ratio);
            tokCached = Math.min(tokInput, roundInt(ref.cachedInput * ratio));
            tokOutput = roundInt(ref.output * ratio);
            tokReason = Math.min(tokOutput, roundInt(ref.reasoning * ratio));
          }
        }

        if (tokTotal <= 0) return null;
        const synth = emptyRuntimeHour();
        synth.input = tokInput;
        synth.cachedInput = tokCached;
        synth.output = tokOutput;
        synth.reasoning = tokReason;
        synth.total = tokTotal;
        synth.weeklyLocalPct = deltaLocal;
        synth.weeklyTotalPct = deltaLocal;
        synth.matchedWeeklyPct = deltaLocal;
        if (!hourBucket || hourBucket.pureSwarmWeeklyPct > 0 || hourBucket.pureTotal > 0) {
          synth.pureSwarmWeeklyPct = deltaLocal;
          synth.pureInput = tokInput;
          synth.pureCachedInput = tokCached;
          synth.pureOutput = tokOutput;
          synth.pureReasoning = tokReason;
          synth.pureTotal = tokTotal;
        }
        return synth;
      };

      const handledBoundaryHours = new Set<number>();
      for (const h of sortedHours) {
        const hStart = h.hourStartMs;
        const hEnd = hStart + HOUR_MS;
        if (hEnd <= cycle.startedAtMs || hStart >= endMs) continue;
        const isInterior = hStart >= cycle.startedAtMs && hEnd <= endMs;
        if (isInterior) {
          cycleHours.push(h[runtime]);
        } else {
          handledBoundaryHours.add(hStart);
          const isStartBoundary = hStart < cycle.startedAtMs && hEnd > cycle.startedAtMs;
          const synth = synthesizeBoundaryHour(String(hStart), h[runtime], isStartBoundary);
          if (synth) cycleHours.push(synth);
        }
      }
      // Also include any boundary hour present in cycle.hourlyPoints that wasn't in sortedHours
      for (const [hKey, pt] of Object.entries(cycle.hourlyPoints)) {
        const hStart = pt.atMs;
        if (handledBoundaryHours.has(hStart)) continue;
        const hEnd = hStart + HOUR_MS;
        const isInterior = hStart >= cycle.startedAtMs && hEnd <= endMs;
        if (!isInterior && hEnd > cycle.startedAtMs && hStart < endMs) {
          const isStartBoundary = hStart < cycle.startedAtMs && hEnd > cycle.startedAtMs;
          const synth = synthesizeBoundaryHour(hKey, null, isStartBoundary);
          if (synth) cycleHours.push(synth);
        }
      }

      const fromHours = computeEfficiencyFromHours(cycleHours, '7d');
      if (fromHours.totalPerPct !== null) return fromHours;
      // Fallback to cycle-level totals when tokens and quota ticks landed in adjacent hours
      const pct = cycle.localUsedPct;
      const tot = toTokenCounts(cycle.tokens);
      if (pct >= 0.05 && tot.total > 0) {
        return {
          window: '7d',
          totalPerPct: roundInt(tot.total / pct),
          inputPerPct: roundInt(tot.input / pct),
          uncachedInputPerPct: roundInt(tot.uncachedInput / pct),
          cachedInputPerPct: roundInt(tot.cachedInput / pct),
          outputPerPct: roundInt(tot.output / pct),
          reasoningPerPct: roundInt(tot.reasoning / pct),
          matchedPct: round2(pct),
          matchedTokens: tot.total,
          pureSwarm: false,
        };
      }
      return fromHours;
    };

    const buildCycles = (runtime: WorkerRuntime, selectedKey?: string | null) => {
      const list = Array.from(this.weeklyCycles.values())
        .filter((c) => c.runtime === runtime)
        .sort((a, b) => b.startedAtMs - a.startedAtMs);
      const activeKey = this.currentCycleKey[runtime] ?? null;
      const currentCycle =
        (activeKey ? list.find((c) => c.cycleKey === activeKey && this.isCycleActiveAt(c, nowMs)) : null) ??
        list.find((c) => this.isCycleActiveAt(c, nowMs)) ??
        null;

      const summaries: WeeklyLocalCycleSummary[] = list.map((c) => ({
        cycleKey: c.cycleKey,
        runtime: c.runtime,
        startedAtMs: c.startedAtMs,
        resetsAtMs: c.resetsAtMs,
        label: formatCycleLabel(c.startedAtMs, c.resetsAtMs),
        isCurrent: currentCycle !== null && c.cycleKey === currentCycle.cycleKey,
        baselineUsedPct: round2(c.baselineUsedPct),
        globalUsedPct: round2(c.globalUsedPct),
        localUsedPct: round2(c.localUsedPct),
        remoteUsedPct: round2(c.remoteUsedPct),
        localActiveMinutes: c.localActiveMinutes,
        tokens: toTokenCounts(c.tokens),
      }));

      const chosen =
        (selectedKey ? list.find((c) => c.cycleKey === selectedKey) : null) ??
        currentCycle;
      const chosenSummary = chosen ? summaries.find((s) => s.cycleKey === chosen.cycleKey) ?? null : null;
      const points = mapCyclePoints(chosen);

      // Only treat an older cycle as "Last week" when it is genuinely the immediately preceding cycle
      // (no multi-week gap between resets; or ended within the past 7 days if current week has no readings yet).
      const tolMs = RESET_CYCLE_TOLERANCE_SEC * 1000;
      const maxAdjacentGapMs = 4 * DAY_MS;
      const prevCycle =
        list.find((c) => {
          if (currentCycle && c.cycleKey === currentCycle.cycleKey) return false;
          const cEnd = c.resetsAtMs ?? c.startedAtMs + WEEK_MS;
          if (currentCycle) {
            const gapMs = currentCycle.startedAtMs - cEnd;
            return gapMs >= -tolMs && gapMs <= maxAdjacentGapMs;
          }
          const ageSinceEnd = nowMs - cEnd;
          return ageSinceEnd >= -tolMs && ageSinceEnd <= WEEK_MS + tolMs;
        }) ?? null;
      const prevSummary = prevCycle ? summaries.find((s) => s.cycleKey === prevCycle.cycleKey) ?? null : null;
      const prevPoints = mapCyclePoints(prevCycle);

      return {
        summaries,
        chosenSummary,
        points,
        prevSummary,
        prevPoints,
        weekEfficiency: {
          current: computeCycleEfficiency(runtime, currentCycle, list),
          previous: computeCycleEfficiency(runtime, prevCycle, list),
        },
      };
    };

    const codexCycles = buildCycles('codex', opts.codexCycleKey);
    const geminiCycles = buildCycles('gemini', opts.geminiCycleKey);
    const claudeCycles = buildCycles('claude', opts.claudeCycleKey);

    const hasOlder = earliestMs !== null && floorFn(earliestMs) < rangeStartMs;
    const hasNewer = rangeEndBucket < floorFn(nowMs);

    return {
      granularity,
      generatedAt: new Date(nowMs).toISOString(),
      earliestMs,
      latestMs,
      rangeStartMs,
      rangeEndMs,
      hasOlder,
      hasNewer,
      buckets,
      totals: {
        codex: totalCodex,
        gemini: totalGemini,
        claude: totalClaude,
      },
      efficiency: {
        codex: {
          weekly: computeEfficiencyFromHours(inRangeCodexHours, '7d'),
          fiveHour: computeEfficiencyFromHours(inRangeCodexHours, '5h'),
        },
        gemini: {
          weekly: computeEfficiencyFromHours(inRangeGeminiHours, '7d'),
          fiveHour: computeEfficiencyFromHours(inRangeGeminiHours, '5h'),
        },
        claude: {
          weekly: computeEfficiencyFromHours(inRangeClaudeHours, '7d'),
          fiveHour: computeEfficiencyFromHours(inRangeClaudeHours, '5h'),
        },
        allTimeCodex: {
          weekly: computeEfficiencyFromHours(allCodexHours, '7d'),
          fiveHour: computeEfficiencyFromHours(allCodexHours, '5h'),
        },
        allTimeGemini: {
          weekly: computeEfficiencyFromHours(allGeminiHours, '7d'),
          fiveHour: computeEfficiencyFromHours(allGeminiHours, '5h'),
        },
        allTimeClaude: {
          weekly: computeEfficiencyFromHours(allClaudeHours, '7d'),
          fiveHour: computeEfficiencyFromHours(allClaudeHours, '5h'),
        },
      },
      weeklyCycles: {
        codex: codexCycles.summaries,
        gemini: geminiCycles.summaries,
        claude: claudeCycles.summaries,
      },
      selectedWeeklyCycle: {
        codex: { summary: codexCycles.chosenSummary, points: codexCycles.points },
        gemini: { summary: geminiCycles.chosenSummary, points: geminiCycles.points },
        claude: { summary: claudeCycles.chosenSummary, points: claudeCycles.points },
      },
      previousWeeklyCycle: {
        codex: { summary: codexCycles.prevSummary, points: codexCycles.prevPoints },
        gemini: { summary: geminiCycles.prevSummary, points: geminiCycles.prevPoints },
        claude: { summary: claudeCycles.prevSummary, points: claudeCycles.prevPoints },
      },
      weekEfficiency: {
        codex: codexCycles.weekEfficiency,
        gemini: geminiCycles.weekEfficiency,
        claude: claudeCycles.weekEfficiency,
      },
      codexAccount: this.codexAccountSummary,
      machineActivity: opts.machineActivity,
      quota: opts.quota,
    };
  }
}
