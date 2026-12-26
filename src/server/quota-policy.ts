import type {
  BudgetGuardMode,
  ModelTier,
  QuotaBucketTelemetry,
  QuotaSnapshot,
  QuotaWindowTelemetry,
  WorkerRuntime,
} from './types.js';

export type QuotaBand =
  | 'NORMAL_OPTIMIZED'
  | 'PRE_RESET_SURGE'
  | 'CONSERVATION_MODE'
  | 'CRITICAL_SURVIVAL_MODE'
  | 'UNKNOWN';

export interface RuntimeQuotaPosture {
  runtime: WorkerRuntime;
  band: QuotaBand;
  /** Lowest remaining percent across active windows (5h / 7d), or null if unavailable. */
  minRemainingPct: number | null;
  /** Window label driving the posture (e.g. "5h" or "7d"). */
  limitingWindow: string | null;
  /** Seconds until the limiting window resets, when known. */
  secondsUntilReset: number | null;
  /** Suggested max concurrent active workers on this runtime under current posture. */
  recommendedMaxWorkers: number | null;
  /** Concise actionable guidance for the coordinator. */
  guidance: string;
}

export interface FleetQuotaPosture {
  runtimes: Record<WorkerRuntime, RuntimeQuotaPosture>;
  /** Healthiest runtime with known quota (highest remaining headroom), or null if none reported. */
  healthiestRuntime: WorkerRuntime | null;
  /** Runtimes currently in CONSERVATION_MODE or CRITICAL_SURVIVAL_MODE. */
  constrainedRuntimes: WorkerRuntime[];
  /** Runtimes in PRE_RESET_SURGE (unused quota expires within configured surge window). */
  surgeRuntimes: WorkerRuntime[];
}

export interface TierModelChoice {
  model: string;
  effort: string;
}

export interface QuotaBandsConfig {
  /** Remaining % at or below which a runtime enters CONSERVATION_MODE (default 40). */
  conservationThresholdPct: number;
  /** Remaining % at or below which a runtime enters CRITICAL_SURVIVAL_MODE (default 20). */
  criticalThresholdPct: number;
  /** Max concurrent active workers allowed per constrained runtime under CONSERVATION_MODE (default 2). */
  conservationMaxActiveWorkers: number;
  /** Minutes before reset when unused quota activates PRE_RESET_SURGE (default 45). */
  preResetWindowMins: number;
  /** Minimum remaining % required to trigger PRE_RESET_SURGE (default 12). */
  preResetMinRemainingPct: number;
}

export interface QuotaPolicyConfig {
  /** Global default budget_guard used when a swarm does not explicitly override it. */
  defaultBudgetGuard: BudgetGuardMode;
  /** Tie-breaker preference order for runtime="auto" when runtimes are equally healthy. */
  runtimePriority: WorkerRuntime[];
  /** Editable band thresholds & worker caps. */
  bands: QuotaBandsConfig;
  /** Tier -> model/effort matrix under NORMAL_OPTIMIZED / PRE_RESET_SURGE / UNKNOWN. */
  normalModels: Record<WorkerRuntime, Record<ModelTier, TierModelChoice>>;
  /** Step-down matrix applied under CONSERVATION_MODE / CRITICAL_SURVIVAL_MODE. */
  conservationModels: Record<WorkerRuntime, Record<ModelTier, TierModelChoice>>;
  /** Default blind cross-family reviewer model/effort per runtime. */
  crossFamilyModels: Record<WorkerRuntime, TierModelChoice>;
  updatedAt?: string;
}

/**
 * Default tiered model matrix under NORMAL_OPTIMIZED quota posture.
 * Note: Under normal Claude Max posture, `claude-opus-5-6 (medium)` is enabled as daily builder
 * alongside `claude-sonnet-5-6`; under CONSERVATION_MODE builders automatically step down to Sonnet 5.6.
 */
export const TIER_MODEL_MAP: Record<WorkerRuntime, Record<ModelTier, TierModelChoice>> = {
  codex: {
    cheap: { model: 'gpt-6.3-astra', effort: 'low' },
    builder: { model: 'gpt-6.3-astra', effort: 'medium' },
    top: { model: 'gpt-6.3-astra', effort: 'xhigh' },
  },
  gemini: {
    cheap: { model: 'gemini-helium', effort: 'medium' },
    builder: { model: 'gemini-4-neon', effort: 'medium' },
    top: { model: 'gemini-4-neon', effort: 'high' },
  },
  claude: {
    cheap: { model: 'claude-haiku-5-5', effort: 'low' },
    builder: { model: 'claude-opus-5-6', effort: 'medium' },
    top: { model: 'claude-opus-5-6', effort: 'high' },
  },
};

/** Step-down matrix applied when a runtime enters CONSERVATION_MODE for non-top tasks. */
export const CONSERVATION_MODEL_MAP: Record<WorkerRuntime, Record<ModelTier, TierModelChoice>> = {
  codex: {
    cheap: { model: 'gpt-6.3-astra', effort: 'low' },
    builder: { model: 'gpt-6.3-astra', effort: 'medium' },
    top: { model: 'gpt-6.3-astra', effort: 'high' },
  },
  gemini: {
    cheap: { model: 'gemini-helium', effort: 'low' },
    builder: { model: 'gemini-4-neon', effort: 'medium' },
    top: { model: 'gemini-4-neon', effort: 'high' },
  },
  claude: {
    cheap: { model: 'claude-haiku-5-5', effort: 'low' },
    builder: { model: 'claude-sonnet-5-6', effort: 'medium' },
    top: { model: 'claude-opus-5-6', effort: 'high' },
  },
};

export const DEFAULT_CROSS_FAMILY_MODELS: Record<WorkerRuntime, TierModelChoice> = {
  codex: { model: 'gpt-6.3-astra', effort: 'high' },
  gemini: { model: 'gemini-4-neon', effort: 'high' },
  claude: { model: 'claude-opus-5-6', effort: 'high' },
};

export const CONSERVATION_MAX_ACTIVE_WORKERS = 2;
export const LONG_WINDOW_MIN_DURATION_MINS = 1440;
export const LONG_WINDOW_MIN_SURGE_HORIZON_MINS = 120;

export type QuotaRecommendedAction =
  | 'SURGE_NOW'
  | 'PACE_NORMAL'
  | 'CONSERVE'
  | 'SWITCH_RUNTIME'
  | 'UNKNOWN';

export type ForecastQuotaWindow = QuotaWindowTelemetry & {
  /** Optional alias for drainRatePerHour. */
  hourlyBurnRate?: number | null;
  /** Optional alias for windowDurationMins. */
  windowMinutes?: number;
};

export type ForecastQuotaBucket = Omit<QuotaBucketTelemetry, 'windows'> & {
  windows: ForecastQuotaWindow[];
};

export interface RuntimeHeadroomForecast {
  runtime: WorkerRuntime;
  band: QuotaBand;
  /** Window label driving this forecast (e.g. "7d" or "5h"), or null if unavailable. */
  windowLabel: string | null;
  /** Remaining % on the driving window (0..100), or null if unavailable. */
  remainingPercent: number | null;
  /** Seconds until the driving window resets, or null if unavailable. */
  secondsUntilReset: number | null;
  /** Effective burn rate in %/hour used for projection, or null if unavailable. */
  hourlyBurnRate: number | null;
  /** Estimated % of quota that will expire unused at reset at current burn pace (0..100), or null if unavailable. */
  willExpireUnusedPct: number | null;
  /** Estimated hours until 0% remaining at current burn pace, or null if idle or unavailable. */
  hoursToExhaustion: number | null;
  /** Actionable routing recommendation for this runtime. */
  recommendedAction: QuotaRecommendedAction;
  /** 0..100 score ranking how attractive it is to route work to this runtime right now. */
  surgeReadinessScore: number;
  /** Concise actionable 1-line summary. */
  summary: string;
}

export interface FleetHeadroomForecast {
  runtimes: Record<WorkerRuntime, RuntimeHeadroomForecast>;
  /** All runtimes sorted from highest to lowest surgeReadinessScore. */
  rankedRuntimes: WorkerRuntime[];
  /** Top recommended runtime to route work to right now, or null if all runtimes are UNKNOWN. */
  recommendedRuntime: WorkerRuntime | null;
  /** Runtimes whose recommendedAction is SURGE_NOW, in ranked order. */
  surgeCandidates: WorkerRuntime[];
  /** Runtimes whose recommendedAction is SWITCH_RUNTIME, in ranked order. */
  avoidRuntimes: WorkerRuntime[];
  /** Concise fleet-level 1-line summary. */
  summary: string;
}

export const DEFAULT_QUOTA_POLICY: QuotaPolicyConfig = {
  defaultBudgetGuard: 'off',
  runtimePriority: ['claude', 'codex', 'gemini'],
  bands: {
    conservationThresholdPct: 40,
    criticalThresholdPct: 20,
    conservationMaxActiveWorkers: CONSERVATION_MAX_ACTIVE_WORKERS,
    preResetWindowMins: 45,
    preResetMinRemainingPct: 12,
  },
  normalModels: cloneMatrix(TIER_MODEL_MAP),
  conservationModels: cloneMatrix(CONSERVATION_MODEL_MAP),
  crossFamilyModels: {
    codex: { ...DEFAULT_CROSS_FAMILY_MODELS.codex },
    gemini: { ...DEFAULT_CROSS_FAMILY_MODELS.gemini },
    claude: { ...DEFAULT_CROSS_FAMILY_MODELS.claude },
  },
};

const ALL_RUNTIMES: WorkerRuntime[] = ['claude', 'codex', 'gemini'];
const ALL_TIERS: ModelTier[] = ['cheap', 'builder', 'top'];

function cloneMatrix(
  src: Record<WorkerRuntime, Record<ModelTier, TierModelChoice>>,
): Record<WorkerRuntime, Record<ModelTier, TierModelChoice>> {
  return {
    codex: { cheap: { ...src.codex.cheap }, builder: { ...src.codex.builder }, top: { ...src.codex.top } },
    gemini: { cheap: { ...src.gemini.cheap }, builder: { ...src.gemini.builder }, top: { ...src.gemini.top } },
    claude: { cheap: { ...src.claude.cheap }, builder: { ...src.claude.builder }, top: { ...src.claude.top } },
  };
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeChoice(raw: unknown, fallback: TierModelChoice): TierModelChoice {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim().slice(0, 80) : fallback.model;
  const effort = typeof obj.effort === 'string' && obj.effort.trim() ? obj.effort.trim().slice(0, 24) : fallback.effort;
  return { model, effort };
}

function sanitizeMatrix(
  raw: unknown,
  fallback: Record<WorkerRuntime, Record<ModelTier, TierModelChoice>>,
): Record<WorkerRuntime, Record<ModelTier, TierModelChoice>> {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out = cloneMatrix(fallback);
  for (const rt of ALL_RUNTIMES) {
    const rtObj = root[rt] && typeof root[rt] === 'object' ? (root[rt] as Record<string, unknown>) : {};
    for (const tier of ALL_TIERS) {
      out[rt][tier] = sanitizeChoice(rtObj[tier], fallback[rt][tier]);
    }
  }
  return out;
}

export function normalizeQuotaPolicy(raw?: unknown, base: QuotaPolicyConfig = DEFAULT_QUOTA_POLICY): QuotaPolicyConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawGuard = obj.defaultBudgetGuard;
  const defaultBudgetGuard: BudgetGuardMode =
    rawGuard === 'off' || rawGuard === 'warn' || rawGuard === 'enforce' ? rawGuard : base.defaultBudgetGuard;

  const rawPriority = Array.isArray(obj.runtimePriority) ? obj.runtimePriority : base.runtimePriority;
  const seen = new Set<WorkerRuntime>();
  const runtimePriority: WorkerRuntime[] = [];
  for (const item of rawPriority) {
    if ((item === 'claude' || item === 'codex' || item === 'gemini') && !seen.has(item)) {
      seen.add(item);
      runtimePriority.push(item);
    }
  }
  for (const rt of base.runtimePriority) {
    if (!seen.has(rt)) {
      seen.add(rt);
      runtimePriority.push(rt);
    }
  }

  const rawBands = obj.bands && typeof obj.bands === 'object' ? (obj.bands as Record<string, unknown>) : {};
  const conservationThresholdPct = clampInt(rawBands.conservationThresholdPct, base.bands.conservationThresholdPct, 5, 95);
  const rawCritical = clampInt(rawBands.criticalThresholdPct, base.bands.criticalThresholdPct, 1, 90);
  const criticalThresholdPct = Math.min(rawCritical, Math.max(1, conservationThresholdPct - 1));
  const conservationMaxActiveWorkers = clampInt(
    rawBands.conservationMaxActiveWorkers,
    base.bands.conservationMaxActiveWorkers,
    1,
    24,
  );
  const preResetWindowMins = clampInt(rawBands.preResetWindowMins, base.bands.preResetWindowMins, 5, 240);
  const preResetMinRemainingPct = clampInt(
    rawBands.preResetMinRemainingPct,
    base.bands.preResetMinRemainingPct,
    1,
    95,
  );

  const rawCf = obj.crossFamilyModels && typeof obj.crossFamilyModels === 'object'
    ? (obj.crossFamilyModels as Record<string, unknown>)
    : {};

  return {
    defaultBudgetGuard,
    runtimePriority,
    bands: {
      conservationThresholdPct,
      criticalThresholdPct,
      conservationMaxActiveWorkers,
      preResetWindowMins,
      preResetMinRemainingPct,
    },
    normalModels: sanitizeMatrix(obj.normalModels, base.normalModels),
    conservationModels: sanitizeMatrix(obj.conservationModels, base.conservationModels),
    crossFamilyModels: {
      codex: sanitizeChoice(rawCf.codex, base.crossFamilyModels.codex),
      gemini: sanitizeChoice(rawCf.gemini, base.crossFamilyModels.gemini),
      claude: sanitizeChoice(rawCf.claude, base.crossFamilyModels.claude),
    },
    ...(typeof obj.updatedAt === 'string' && obj.updatedAt ? { updatedAt: obj.updatedAt } : base.updatedAt ? { updatedAt: base.updatedAt } : {}),
  };
}

const BAND_PRIORITY: Record<QuotaBand, number> = {
  PRE_RESET_SURGE: 4,
  NORMAL_OPTIMIZED: 3,
  UNKNOWN: 2,
  CONSERVATION_MODE: 1,
  CRITICAL_SURVIVAL_MODE: 0,
};

const EFFORT_RANK: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function isLongQuotaWindow(
  win: Pick<QuotaWindowTelemetry, 'label' | 'windowDurationMins'> & { windowMinutes?: number },
): boolean {
  const label = (win.label || '').toLowerCase();
  const durationMins =
    typeof win.windowDurationMins === 'number' && Number.isFinite(win.windowDurationMins) && win.windowDurationMins > 0
      ? win.windowDurationMins
      : typeof win.windowMinutes === 'number' && Number.isFinite(win.windowMinutes)
        ? win.windowMinutes
        : 0;
  return durationMins >= LONG_WINDOW_MIN_DURATION_MINS || label.includes('7d') || label.includes('week');
}

export function effectiveSurgeWindowMins(
  win: Pick<QuotaWindowTelemetry, 'label' | 'windowDurationMins'> & { windowMinutes?: number },
  bands: QuotaBandsConfig = DEFAULT_QUOTA_POLICY.bands,
): number {
  return isLongQuotaWindow(win)
    ? Math.max(bands.preResetWindowMins, LONG_WINDOW_MIN_SURGE_HORIZON_MINS)
    : bands.preResetWindowMins;
}

function resolveSecondsUntilReset(win: QuotaWindowTelemetry, nowMs?: number): number | null {
  if (nowMs !== undefined && Number.isFinite(nowMs)) {
    if (typeof win.resetsAtUnix === 'number' && Number.isFinite(win.resetsAtUnix) && win.resetsAtUnix > 0) {
      return Math.max(0, Math.round(win.resetsAtUnix - nowMs / 1000));
    }
    if (typeof win.resetsAt === 'string' && win.resetsAt) {
      const parsed = Date.parse(win.resetsAt);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.max(0, Math.round((parsed - nowMs) / 1000));
      }
    }
  }
  if (typeof win.secondsUntilReset === 'number' && Number.isFinite(win.secondsUntilReset)) {
    return Math.max(0, Math.round(win.secondsUntilReset));
  }
  const refMs = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : Date.now();
  if (typeof win.resetsAtUnix === 'number' && Number.isFinite(win.resetsAtUnix) && win.resetsAtUnix > 0) {
    return Math.max(0, Math.round(win.resetsAtUnix - refMs / 1000));
  }
  if (typeof win.resetsAt === 'string' && win.resetsAt) {
    const parsed = Date.parse(win.resetsAt);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(0, Math.round((parsed - refMs) / 1000));
    }
  }
  return null;
}

function isWithinSurgeHorizon(win: ForecastQuotaWindow, bands: QuotaBandsConfig, nowMs?: number): boolean {
  const resetSec = resolveSecondsUntilReset(win, nowMs);
  if (resetSec === null) return false;
  return resetSec >= 0 && resetSec <= effectiveSurgeWindowMins(win, bands) * 60;
}

function isSurgeEligible(win: ForecastQuotaWindow, bands: QuotaBandsConfig, nowMs?: number): boolean {
  const resetSec = resolveSecondsUntilReset(win, nowMs);
  if (resetSec === null || resetSec <= 0) return false;
  return (
    resetSec <= effectiveSurgeWindowMins(win, bands) * 60 &&
    win.remainingPercent >= bands.preResetMinRemainingPct
  );
}

function pickLimitingWindow(bucket: ForecastQuotaBucket | null | undefined): ForecastQuotaWindow | null {
  if (!bucket || !Array.isArray(bucket.windows) || bucket.windows.length === 0) return null;
  let limiting = bucket.windows[0];
  for (const w of bucket.windows) {
    if (w.remainingPercent < limiting.remainingPercent) limiting = w;
  }
  return limiting;
}

function findSurgeWindow(
  bucket: ForecastQuotaBucket | null | undefined,
  bands: QuotaBandsConfig,
  nowMs?: number,
): ForecastQuotaWindow | null {
  if (!bucket || !Array.isArray(bucket.windows)) return null;
  let best: ForecastQuotaWindow | null = null;
  for (const w of bucket.windows) {
    if (isSurgeEligible(w, bands, nowMs)) {
      if (!best || w.remainingPercent > best.remainingPercent) best = w;
    }
  }
  return best;
}

function formatResetShort(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return 'unknown reset';
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  const mins = Math.round(sec / 60);
  if (mins < 120) return `${mins}m`;
  const hrs = Math.round((mins / 60) * 10) / 10;
  if (hrs < 48) return `${hrs}h`;
  return `${Math.round((hrs / 24) * 10) / 10}d`;
}

function evaluateRuntime(
  runtime: WorkerRuntime,
  bucket: ForecastQuotaBucket | null | undefined,
  policy: QuotaPolicyConfig,
  nowMs?: number,
): RuntimeQuotaPosture {
  const { bands } = policy;
  const limiting = pickLimitingWindow(bucket);
  if (!limiting || !bucket) {
    return {
      runtime,
      band: 'UNKNOWN',
      minRemainingPct: null,
      limitingWindow: null,
      secondsUntilReset: null,
      recommendedMaxWorkers: null,
      guidance: `${runtime}: quota not yet observed — follow tiered routing (cheap models for mechanical/discovery tasks).`,
    };
  }

  const rem = limiting.remainingPercent;
  const resetSec = resolveSecondsUntilReset(limiting, nowMs);

  // Completely exhausted quota (<= 0%) cannot execute even if a reset is imminent.
  if (rem <= 0) {
    return {
      runtime,
      band: 'CRITICAL_SURVIVAL_MODE',
      minRemainingPct: rem,
      limitingWindow: limiting.label,
      secondsUntilReset: resetSec,
      recommendedMaxWorkers: 1,
      guidance: `${runtime} ${limiting.label} exhausted at 0% left (resets in ${formatResetShort(resetSec)}) — CRITICAL_SURVIVAL_MODE: freeze non-P0 spawns on ${runtime} until reset.`,
    };
  }

  // Check whether any NON-imminent window is already constrained (prevents a short 5h window from masking 7d starvation).
  let worstNonImminent: ForecastQuotaWindow | null = null;
  for (const w of bucket.windows) {
    if (!isWithinSurgeHorizon(w, bands, nowMs)) {
      if (!worstNonImminent || w.remainingPercent < worstNonImminent.remainingPercent) {
        worstNonImminent = w;
      }
    }
  }

  if (worstNonImminent && worstNonImminent.remainingPercent <= bands.criticalThresholdPct) {
    const worstResetSec = resolveSecondsUntilReset(worstNonImminent, nowMs);
    return {
      runtime,
      band: 'CRITICAL_SURVIVAL_MODE',
      minRemainingPct: rem,
      limitingWindow: worstNonImminent.label,
      secondsUntilReset: worstResetSec,
      recommendedMaxWorkers: 1,
      guidance: `${runtime} ${worstNonImminent.label} at ${Math.round(worstNonImminent.remainingPercent)}% left (resets in ${formatResetShort(worstResetSec)}) — CRITICAL_SURVIVAL_MODE: freeze non-P0 spawns on ${runtime}, shift work to a healthier runtime, kill finished workers.`,
    };
  }

  if (worstNonImminent && worstNonImminent.remainingPercent <= bands.conservationThresholdPct) {
    const worstResetSec = resolveSecondsUntilReset(worstNonImminent, nowMs);
    return {
      runtime,
      band: 'CONSERVATION_MODE',
      minRemainingPct: rem,
      limitingWindow: worstNonImminent.label,
      secondsUntilReset: worstResetSec,
      recommendedMaxWorkers: bands.conservationMaxActiveWorkers,
      guidance: `${runtime} ${worstNonImminent.label} at ${Math.round(worstNonImminent.remainingPercent)}% left (resets in ${formatResetShort(worstResetSec)}) — CONSERVATION_MODE: cap <=${bands.conservationMaxActiveWorkers} active workers, step down routine builders, kill idle done workers.`,
    };
  }

  // Window-aware PRE_RESET_SURGE: prefer the limiting window itself when it is surging so headroom and reset match.
  const surgeWin = isSurgeEligible(limiting, bands, nowMs)
    ? limiting
    : rem >= bands.preResetMinRemainingPct
      ? findSurgeWindow(bucket, bands, nowMs)
      : null;

  if (surgeWin) {
    const surgeResetSec = resolveSecondsUntilReset(surgeWin, nowMs);
    return {
      runtime,
      band: 'PRE_RESET_SURGE',
      minRemainingPct: rem,
      limitingWindow: surgeWin.label,
      secondsUntilReset: surgeResetSec,
      recommendedMaxWorkers: 6,
      guidance: `${runtime} ${surgeWin.label} has ${Math.round(surgeWin.remainingPercent)}% unused quota resetting in ${formatResetShort(surgeResetSec)} — PRE_RESET_SURGE: spend on high-ROI bottleneck sprints now.`,
    };
  }

  // Anti-false-freeze: limiting window is inside its effective surge horizon with usable quota (> 0%),
  // below preResetMinRemainingPct (or reset ticking to 0s) — never freeze/conserve an imminently resetting window.
  if (isWithinSurgeHorizon(limiting, bands, nowMs)) {
    const horizonMins = effectiveSurgeWindowMins(limiting, bands);
    return {
      runtime,
      band: 'NORMAL_OPTIMIZED',
      minRemainingPct: rem,
      limitingWindow: limiting.label,
      secondsUntilReset: resetSec,
      recommendedMaxWorkers: null,
      guidance: `${runtime} ${limiting.label} at ${Math.round(rem)}% left, resetting imminently in ${formatResetShort(resetSec)} (within ${horizonMins}m horizon) — NORMAL_OPTIMIZED: skipping freeze/conservation while reset is imminent.`,
    };
  }

  return {
    runtime,
    band: 'NORMAL_OPTIMIZED',
    minRemainingPct: rem,
    limitingWindow: limiting.label,
    secondsUntilReset: resetSec,
    recommendedMaxWorkers: null,
    guidance: `${runtime} ${limiting.label} at ${Math.round(rem)}% left — NORMAL_OPTIMIZED: tiered routing active.`,
  };
}

export function evaluateQuotaPosture(
  quota: QuotaSnapshot | null | undefined,
  policy: QuotaPolicyConfig = DEFAULT_QUOTA_POLICY,
  nowMs?: number,
): FleetQuotaPosture {
  const codex = evaluateRuntime('codex', quota?.primary, policy, nowMs);
  const gemini = evaluateRuntime('gemini', quota?.gemini, policy, nowMs);
  const claude = evaluateRuntime('claude', quota?.claude, policy, nowMs);
  const all = [codex, gemini, claude];

  const ranked = all
    .filter((p) => p.minRemainingPct !== null)
    .sort((a, b) => {
      const aSurge = a.band === 'PRE_RESET_SURGE' ? 1 : 0;
      const bSurge = b.band === 'PRE_RESET_SURGE' ? 1 : 0;
      if (aSurge !== bSurge) return bSurge - aSurge;
      return (b.minRemainingPct ?? -1) - (a.minRemainingPct ?? -1);
    });

  return {
    runtimes: { codex, gemini, claude },
    healthiestRuntime: ranked[0]?.runtime ?? null,
    constrainedRuntimes: all
      .filter((p) => p.band === 'CONSERVATION_MODE' || p.band === 'CRITICAL_SURVIVAL_MODE')
      .map((p) => p.runtime),
    surgeRuntimes: all.filter((p) => p.band === 'PRE_RESET_SURGE').map((p) => p.runtime),
  };
}

export function rankAvailableRuntimes(
  availableRuntimes: WorkerRuntime[],
  posture: FleetQuotaPosture,
  activeCountByRuntime: Partial<Record<WorkerRuntime, number>> = {},
  batchSize = 1,
  policy: QuotaPolicyConfig = DEFAULT_QUOTA_POLICY,
): WorkerRuntime[] {
  const unique = [...new Set(availableRuntimes)];
  const cap = policy.bands.conservationMaxActiveWorkers;
  const tieOrder: Record<WorkerRuntime, number> = { claude: 0, codex: 1, gemini: 2 };
  policy.runtimePriority.forEach((rt, idx) => {
    tieOrder[rt] = idx;
  });
  return unique.sort((a, b) => {
    const pa = posture.runtimes[a];
    const pb = posture.runtimes[b];
    const aOverCap = pa.band === 'CONSERVATION_MODE' && (activeCountByRuntime[a] ?? 0) + batchSize > cap ? 1 : 0;
    const bOverCap = pb.band === 'CONSERVATION_MODE' && (activeCountByRuntime[b] ?? 0) + batchSize > cap ? 1 : 0;
    if (aOverCap !== bOverCap) return aOverCap - bOverCap;
    const bandDiff = BAND_PRIORITY[pb.band] - BAND_PRIORITY[pa.band];
    if (bandDiff !== 0) return bandDiff;
    const remDiff = (pb.minRemainingPct ?? 50) - (pa.minRemainingPct ?? 50);
    if (Math.abs(remDiff) > 0.5) return remDiff;
    return tieOrder[a] - tieOrder[b];
  });
}

export function modelForTier(
  runtime: WorkerRuntime,
  tier: ModelTier,
  band?: QuotaBand,
  policy: QuotaPolicyConfig = DEFAULT_QUOTA_POLICY,
): TierModelChoice {
  const table =
    band === 'CONSERVATION_MODE' || band === 'CRITICAL_SURVIVAL_MODE'
      ? policy.conservationModels
      : policy.normalModels;
  return { ...table[runtime][tier] };
}

export interface AutoRoutingInput {
  quota: QuotaSnapshot | null | undefined;
  availableRuntimes: WorkerRuntime[];
  requestedRuntime?: WorkerRuntime | 'auto';
  requestedModel?: string;
  requestedEffort?: string;
  modelTier?: ModelTier;
  budgetGuard?: BudgetGuardMode;
  activeCountByRuntime?: Partial<Record<WorkerRuntime, number>>;
  batchSize?: number;
  priority?: 'p0' | 'normal';
  /** Inferred runtime if requestedModel was given without explicit runtime. */
  inferredRuntime?: WorkerRuntime;
  /** Optional custom quota policy (defaults to DEFAULT_QUOTA_POLICY). */
  policy?: QuotaPolicyConfig;
  /** When true, also apply PRE_RESET_SURGE effort boost to 'builder' tier (not only 'top'). */
  surgeBonus?: boolean;
}

export interface AutoRoutingDecision {
  runtime: WorkerRuntime;
  model?: string;
  effort?: string;
  tier: ModelTier;
  reroutedFrom?: WorkerRuntime;
  warnings: string[];
  blockedReason?: string;
  /** Concise human-readable reason explaining the routing/tier/surge decision. */
  reason?: string;
}

function resolveSurgeUpgrade(params: {
  runtime: WorkerRuntime;
  model: string | undefined;
  effort: string | undefined;
  explicitEffort: string | undefined;
  tier: ModelTier;
  surgeBonus: boolean;
  posture: RuntimeQuotaPosture;
  policy: QuotaPolicyConfig;
}): { effort: string | undefined; note: string | null } {
  const { runtime, model, explicitEffort, tier, surgeBonus, posture, policy } = params;
  let effort = params.effort;
  if (posture.band !== 'PRE_RESET_SURGE') return { effort, note: null };
  if (!(tier === 'top' || (tier === 'builder' && surgeBonus))) return { effort, note: null };

  const policyChoice = policy.normalModels[runtime][tier];
  const effectiveModel = model ?? policyChoice.model;
  const baseEffort = effort ?? policyChoice.effort;
  const baseRank = EFFORT_RANK[baseEffort.toLowerCase()] ?? 0;

  if (runtime === 'gemini' && effectiveModel === 'gemini-4-neon') {
    if (!explicitEffort && baseRank < EFFORT_RANK.xhigh) {
      effort = 'xhigh';
      return { effort, note: `upgraded gemini-4-neon effort ${baseEffort} -> xhigh` };
    }
    if (baseRank >= EFFORT_RANK.xhigh) {
      effort = baseEffort;
      return { effort, note: `kept custom higher gemini-4-neon effort ${baseEffort}` };
    }
  } else if (tier === 'builder' && surgeBonus && !explicitEffort && baseRank < EFFORT_RANK.high) {
    effort = 'high';
    return { effort, note: `boosted ${effectiveModel} effort ${baseEffort} -> high` };
  }
  return { effort, note: null };
}

function finalizeRoutingDecision(params: {
  runtime: WorkerRuntime;
  model: string | undefined;
  effort: string | undefined;
  explicitEffort: string | undefined;
  tier: ModelTier;
  surgeBonus: boolean;
  reroutedFrom: WorkerRuntime | undefined;
  warnings: string[];
  posture: RuntimeQuotaPosture;
  policy: QuotaPolicyConfig;
}): AutoRoutingDecision {
  const { runtime, model, explicitEffort, tier, surgeBonus, reroutedFrom, warnings, posture, policy } = params;
  const isSurge = posture.band === 'PRE_RESET_SURGE';
  const upgraded = resolveSurgeUpgrade({
    runtime,
    model,
    effort: params.effort,
    explicitEffort,
    tier,
    surgeBonus,
    posture,
    policy,
  });
  const effort = upgraded.effort;

  let reason: string;
  if (isSurge) {
    const pctText = posture.minRemainingPct !== null ? `${Math.round(posture.minRemainingPct)}% left` : 'expiring quota';
    const resetText = posture.secondsUntilReset !== null ? `, reset ${formatResetShort(posture.secondsUntilReset)}` : '';
    const detail = upgraded.note ?? `routed ${model ?? policy.normalModels[runtime][tier].model} (${effort ?? policy.normalModels[runtime][tier].effort})`;
    const reroutePrefix = reroutedFrom ? `Rerouted from ${reroutedFrom} to ${runtime} — ` : '';
    reason = `${reroutePrefix}PRE_RESET_SURGE on ${runtime} (${posture.limitingWindow ?? 'quota'}: ${pctText}${resetText}): ${detail} (${tier} tier).`;
  } else if (reroutedFrom) {
    reason = `Rerouted from ${reroutedFrom} to ${runtime} (${posture.band}) for ${tier} tier.`;
  } else {
    const pctText = posture.minRemainingPct !== null ? `, ${Math.round(posture.minRemainingPct)}% left` : '';
    reason = `Selected ${runtime} (${posture.band}${pctText}) for ${tier} tier.`;
  }

  return {
    runtime,
    model,
    effort,
    tier,
    ...(reroutedFrom ? { reroutedFrom } : {}),
    warnings,
    reason,
  };
}

export function resolveAutoRoutingAndBudget(input: AutoRoutingInput): AutoRoutingDecision {
  const policy = input.policy ?? DEFAULT_QUOTA_POLICY;
  const cap = policy.bands.conservationMaxActiveWorkers;
  const posture = evaluateQuotaPosture(input.quota, policy);
  const avail: WorkerRuntime[] =
    input.availableRuntimes.length > 0 ? input.availableRuntimes : ['codex', 'gemini', 'claude'];
  const active = input.activeCountByRuntime ?? {};
  const batchSize = Math.max(1, input.batchSize ?? 1);
  const guard: BudgetGuardMode = input.budgetGuard ?? policy.defaultBudgetGuard;
  const tier: ModelTier = input.modelTier ?? 'builder';
  const priority = input.priority ?? 'normal';
  const surgeBonus = Boolean(input.surgeBonus);
  const warnings: string[] = [];

  const ranked = rankAvailableRuntimes(avail, posture, active, batchSize, policy);
  const isAuto = input.requestedRuntime === 'auto';
  const explicitModel = input.requestedModel?.trim() || undefined;
  const explicitEffort = input.requestedEffort?.trim() || undefined;

  let targetRuntime: WorkerRuntime;
  let chosenModel = explicitModel;
  let chosenEffort = explicitEffort;
  let reroutedFrom: WorkerRuntime | undefined;

  if (isAuto) {
    targetRuntime = ranked[0] ?? 'codex';
    const band = posture.runtimes[targetRuntime].band;
    const choice = modelForTier(targetRuntime, tier, band, policy);
    chosenModel = chosenModel ?? choice.model;
    chosenEffort = chosenEffort ?? choice.effort;
    if (band === 'CONSERVATION_MODE' || band === 'CRITICAL_SURVIVAL_MODE') {
      warnings.push(`runtime=auto selected ${targetRuntime} (${band}) — no healthier available runtime.`);
    }
  } else {
    targetRuntime =
      input.requestedRuntime && input.requestedRuntime !== 'auto'
        ? input.requestedRuntime
        : input.inferredRuntime ?? 'codex';
    if (!chosenModel && input.modelTier) {
      const choice = modelForTier(targetRuntime, tier, posture.runtimes[targetRuntime].band, policy);
      chosenModel = choice.model;
      chosenEffort = chosenEffort ?? choice.effort;
    }
  }

  if (guard === 'off') {
    return finalizeRoutingDecision({
      runtime: targetRuntime,
      model: chosenModel,
      effort: chosenEffort,
      explicitEffort,
      tier,
      surgeBonus,
      reroutedFrom,
      warnings,
      posture: posture.runtimes[targetRuntime],
      policy,
    });
  }

  const targetPosture = posture.runtimes[targetRuntime];
  const healthyFallback = ranked.find(
    (rt) =>
      rt !== targetRuntime &&
      posture.runtimes[rt].band !== 'CRITICAL_SURVIVAL_MODE' &&
      !(posture.runtimes[rt].band === 'CONSERVATION_MODE' && (active[rt] ?? 0) + batchSize > cap),
  );

  // 1. CRITICAL_SURVIVAL_MODE
  if (targetPosture.band === 'CRITICAL_SURVIVAL_MODE' && priority !== 'p0') {
    if (guard === 'warn') {
      warnings.push(
        `[budget_guard=warn] ${targetPosture.guidance}${healthyFallback ? ` Consider routing to ${healthyFallback}.` : ''}`,
      );
    } else if (guard === 'enforce') {
      if (healthyFallback && (!explicitModel || isAuto)) {
        reroutedFrom = targetRuntime;
        targetRuntime = healthyFallback;
        const choice = modelForTier(targetRuntime, tier, posture.runtimes[targetRuntime].band, policy);
        chosenModel = choice.model;
        chosenEffort = explicitEffort ?? choice.effort;
        const effectiveEffort = resolveSurgeUpgrade({
          runtime: targetRuntime,
          model: chosenModel,
          effort: chosenEffort,
          explicitEffort,
          tier,
          surgeBonus,
          posture: posture.runtimes[targetRuntime],
          policy,
        }).effort;
        warnings.push(
          `[budget_guard=enforce] Rerouted from ${reroutedFrom} (CRITICAL_SURVIVAL_MODE) to healthier ${targetRuntime} (${chosenModel}, ${effectiveEffort}).`,
        );
      } else {
        const hint = healthyFallback
          ? `Retry with runtime="auto" or runtime="${healthyFallback}", or set priority="p0" for urgent checkpointing.`
          : 'No healthy sibling runtime available; wait for reset or set priority="p0".';
        const blockedReason = `Blocked by budget_guard=enforce: ${targetPosture.guidance} ${hint}`;
        return {
          runtime: targetRuntime,
          model: chosenModel,
          effort: chosenEffort,
          tier,
          warnings,
          blockedReason,
          reason: blockedReason,
        };
      }
    }
  }

  // 2. CONSERVATION_MODE
  const finalPosture = posture.runtimes[targetRuntime];
  if (finalPosture.band === 'CONSERVATION_MODE') {
    const projectedActive = (active[targetRuntime] ?? 0) + batchSize;
    if (projectedActive > cap && priority !== 'p0') {
      const sibling = ranked.find(
        (rt) =>
          rt !== targetRuntime &&
          posture.runtimes[rt].band !== 'CRITICAL_SURVIVAL_MODE' &&
          !(posture.runtimes[rt].band === 'CONSERVATION_MODE' && (active[rt] ?? 0) + batchSize > cap),
      );
      if (guard === 'warn') {
        warnings.push(
          `[budget_guard=warn] ${targetRuntime} is in CONSERVATION_MODE (${projectedActive} active > cap ${cap}).${sibling ? ` Consider shifting load to ${sibling}.` : ''}`,
        );
      } else if (guard === 'enforce') {
        if (sibling && (!explicitModel || isAuto)) {
          reroutedFrom = targetRuntime;
          targetRuntime = sibling;
          const choice = modelForTier(targetRuntime, tier, posture.runtimes[targetRuntime].band, policy);
          chosenModel = choice.model;
          chosenEffort = explicitEffort ?? choice.effort;
          const effectiveEffort = resolveSurgeUpgrade({
            runtime: targetRuntime,
            model: chosenModel,
            effort: chosenEffort,
            explicitEffort,
            tier,
            surgeBonus,
            posture: posture.runtimes[targetRuntime],
            policy,
          }).effort;
          warnings.push(
            `[budget_guard=enforce] ${reroutedFrom} hit CONSERVATION_MODE cap (${cap}); rerouted to ${targetRuntime} (${chosenModel}, ${effectiveEffort}).`,
          );
        } else {
          const blockedReason = `Blocked by budget_guard=enforce: ${targetRuntime} is in CONSERVATION_MODE (cap <=${cap} active workers, projected ${projectedActive}). Kill idle workers, route to ${sibling ?? 'another runtime'}, or set priority="p0".`;
          return {
            runtime: targetRuntime,
            model: chosenModel,
            effort: chosenEffort,
            tier,
            warnings,
            blockedReason,
            reason: blockedReason,
          };
        }
      }
    } else if (guard === 'enforce' && tier !== 'top') {
      const stepped = modelForTier(targetRuntime, tier, 'CONSERVATION_MODE', policy);
      if (!explicitModel) {
        chosenModel = stepped.model;
      } else if (
        targetRuntime === 'claude' &&
        chosenModel === policy.normalModels.claude.builder.model &&
        stepped.model !== chosenModel &&
        input.modelTier === 'builder'
      ) {
        chosenModel = stepped.model;
        warnings.push(
          `[budget_guard=enforce] Stepped down Claude builder to ${stepped.model} under CONSERVATION_MODE.`,
        );
      }
      if (chosenEffort && /^(xhigh|max|ultra)$/i.test(chosenEffort)) {
        chosenEffort = stepped.effort;
        warnings.push(
          `[budget_guard=enforce] Stepped down ${targetRuntime} effort to "${chosenEffort}" under CONSERVATION_MODE.`,
        );
      }
    }
  }

  return finalizeRoutingDecision({
    runtime: targetRuntime,
    model: chosenModel,
    effort: chosenEffort,
    explicitEffort,
    tier,
    surgeBonus,
    reroutedFrom,
    warnings,
    posture: posture.runtimes[targetRuntime],
    policy,
  });
}

export function pickCrossFamilyReviewer(opts: {
  authorRuntime: WorkerRuntime;
  availableRuntimes: WorkerRuntime[];
  preferredRuntime?: WorkerRuntime | 'auto_other';
  model?: string;
  effort?: string;
  quota?: QuotaSnapshot | null;
  policy?: QuotaPolicyConfig;
}): { runtime: WorkerRuntime; model: string; effort: string } | null {
  const policy = opts.policy ?? DEFAULT_QUOTA_POLICY;
  const posture = evaluateQuotaPosture(opts.quota, policy);
  const others = [...new Set(opts.availableRuntimes)].filter((rt) => rt !== opts.authorRuntime);
  if (others.length === 0) return null;

  let chosen: WorkerRuntime | undefined;
  if (opts.preferredRuntime && opts.preferredRuntime !== 'auto_other') {
    if (opts.preferredRuntime === opts.authorRuntime) {
      throw new Error(
        `cross_family_review runtime ("${opts.preferredRuntime}") must differ from author runtime ("${opts.authorRuntime}").`,
      );
    }
    if (others.includes(opts.preferredRuntime)) chosen = opts.preferredRuntime;
  }

  if (!chosen) {
    const ranked = rankAvailableRuntimes(others, posture, {}, 1, policy);
    if (opts.authorRuntime === 'claude' && others.includes('codex') && posture.runtimes.codex.band !== 'CRITICAL_SURVIVAL_MODE') {
      chosen = 'codex';
    } else if (opts.authorRuntime === 'codex' && others.includes('claude') && posture.runtimes.claude.band !== 'CRITICAL_SURVIVAL_MODE') {
      chosen = 'claude';
    } else {
      chosen = ranked[0];
    }
  }

  const band = posture.runtimes[chosen].band;
  const configured = policy.crossFamilyModels[chosen] ?? DEFAULT_CROSS_FAMILY_MODELS[chosen];
  const fallback =
    band === 'CONSERVATION_MODE'
      ? chosen === 'claude' && configured.model === 'claude-opus-5-6'
        ? { model: policy.conservationModels.claude.builder.model, effort: configured.effort }
        : chosen === 'codex' && /^(xhigh|ultra)$/i.test(configured.effort)
          ? { model: configured.model, effort: 'medium' }
          : configured
      : configured;

  return {
    runtime: chosen,
    model: opts.model?.trim() || fallback.model,
    effort: opts.effort?.trim() || fallback.effort,
  };
}

export function formatQuotaPostureLines(
  quota: QuotaSnapshot | null | undefined,
  policy: QuotaPolicyConfig = DEFAULT_QUOTA_POLICY,
): string[] {
  const posture = evaluateQuotaPosture(quota, policy);
  const lines: string[] = [];
  for (const rt of ['codex', 'gemini', 'claude'] as const) {
    const p = posture.runtimes[rt];
    if (p.band === 'UNKNOWN') continue;
    lines.push(
      `- [${p.band}] ${p.runtime} (${p.limitingWindow ?? 'quota'}: ${Math.round(p.minRemainingPct ?? 0)}% left${p.secondsUntilReset !== null ? `, reset ${formatResetShort(p.secondsUntilReset)}` : ''})`,
    );
  }
  if (lines.length === 0) return [];
  const summaryParts: string[] = [];
  if (posture.healthiestRuntime) {
    const h = posture.runtimes[posture.healthiestRuntime];
    summaryParts.push(
      `Healthiest runtime: ${h.runtime} (${Math.round(h.minRemainingPct ?? 0)}% left${h.band === 'PRE_RESET_SURGE' ? ', PRE_RESET_SURGE' : ''})`,
    );
  }
  if (posture.constrainedRuntimes.length > 0) {
    summaryParts.push(`Constrained: ${posture.constrainedRuntimes.join(', ')}`);
  }
  if (policy.defaultBudgetGuard !== 'off') {
    summaryParts.push(`Default guard: ${policy.defaultBudgetGuard}`);
  }
  return [`Quota posture (${summaryParts.join(' · ')}):`, ...lines];
}

function inferBucketRuntime(bucket: ForecastQuotaBucket | null | undefined, fallback?: WorkerRuntime): WorkerRuntime {
  if (bucket?.runtime === 'codex' || bucket?.runtime === 'gemini' || bucket?.runtime === 'claude') {
    return bucket.runtime;
  }
  const id = (bucket?.limitId || '').toLowerCase();
  if (id.includes('gemini')) return 'gemini';
  if (id.includes('claude')) return 'claude';
  if (id.includes('codex')) return 'codex';
  return fallback ?? 'codex';
}

function extractHourlyBurnRate(win: ForecastQuotaWindow): number | null {
  if (typeof win.hourlyBurnRate === 'number' && Number.isFinite(win.hourlyBurnRate) && win.hourlyBurnRate >= 0) {
    return round2(win.hourlyBurnRate);
  }
  if (typeof win.drainRatePerHour === 'number' && Number.isFinite(win.drainRatePerHour) && win.drainRatePerHour > 0) {
    return round2(win.drainRatePerHour);
  }
  if (typeof win.recentRatePerHour === 'number' && Number.isFinite(win.recentRatePerHour) && win.recentRatePerHour > 0) {
    return round2(win.recentRatePerHour);
  }
  if (
    typeof win.windowAvgRatePerHour === 'number' &&
    Number.isFinite(win.windowAvgRatePerHour) &&
    win.windowAvgRatePerHour > 0
  ) {
    return round2(win.windowAvgRatePerHour);
  }
  if (
    win.drainRatePerHour === 0 &&
    (win.recentRatePerHour === 0 || (typeof win.sampleCount === 'number' && win.sampleCount >= 2))
  ) {
    return 0;
  }
  return null;
}

interface WindowProjection {
  win: ForecastQuotaWindow;
  remainingPercent: number;
  secondsUntilReset: number | null;
  hourlyBurnRate: number | null;
  hoursToExhaustion: number | null;
  willExpireUnusedPct: number | null;
  willExhaustBeforeReset: boolean;
}

function projectWindow(win: ForecastQuotaWindow, nowMs?: number): WindowProjection {
  const remainingPercent = round2(Math.max(0, Math.min(100, win.remainingPercent)));
  const secondsUntilReset = resolveSecondsUntilReset(win, nowMs);
  const hourlyBurnRate = extractHourlyBurnRate(win);
  const hoursUntilReset = secondsUntilReset !== null ? secondsUntilReset / 3600 : null;

  let hoursToExhaustion: number | null = null;
  if (remainingPercent <= 0) {
    hoursToExhaustion = 0;
  } else if (hourlyBurnRate !== null && hourlyBurnRate > 0) {
    hoursToExhaustion = round2(remainingPercent / hourlyBurnRate);
  }

  let willExpireUnusedPct: number | null = null;
  if (hourlyBurnRate !== null && hoursUntilReset !== null) {
    const projectedRemaining = remainingPercent - hourlyBurnRate * hoursUntilReset;
    willExpireUnusedPct = round2(Math.max(0, Math.min(100, projectedRemaining)));
  }

  const willExhaustBeforeReset =
    hoursToExhaustion !== null &&
    hoursUntilReset !== null &&
    (remainingPercent <= 0 || hoursToExhaustion < hoursUntilReset);

  return {
    win,
    remainingPercent,
    secondsUntilReset,
    hourlyBurnRate,
    hoursToExhaustion,
    willExpireUnusedPct,
    willExhaustBeforeReset,
  };
}

export function forecastRuntimeHeadroom(
  bucket: ForecastQuotaBucket | null | undefined,
  policy: QuotaPolicyConfig = DEFAULT_QUOTA_POLICY,
  nowMs?: number,
  runtimeHint?: WorkerRuntime,
): RuntimeHeadroomForecast {
  const runtime = inferBucketRuntime(bucket, runtimeHint);
  const posture = evaluateRuntime(runtime, bucket, policy, nowMs);

  if (posture.band === 'UNKNOWN' || !bucket || !Array.isArray(bucket.windows) || bucket.windows.length === 0) {
    return {
      runtime,
      band: 'UNKNOWN',
      windowLabel: null,
      remainingPercent: null,
      secondsUntilReset: null,
      hourlyBurnRate: null,
      willExpireUnusedPct: null,
      hoursToExhaustion: null,
      recommendedAction: 'UNKNOWN',
      surgeReadinessScore: 40,
      summary: `${runtime}: quota telemetry unavailable — monitor burn rate and use tiered routing.`,
    };
  }

  const projections = bucket.windows.map((w) => projectWindow(w, nowMs));
  const limiting = pickLimitingWindow(bucket)!;
  const minRemaining = round2(Math.max(0, Math.min(100, limiting.remainingPercent)));

  // Pick the driving projection:
  // - If posture is PRE_RESET_SURGE / CONSERVATION_MODE / CRITICAL_SURVIVAL_MODE, follow the posture's driving window.
  // - Otherwise (NORMAL_OPTIMIZED), prioritize any window projected to exhaust before reset (soonest exhaustion first),
  //   falling back to the tightest remaining window.
  let chosen: WindowProjection | undefined;
  if (posture.band !== 'NORMAL_OPTIMIZED' && posture.limitingWindow) {
    chosen = projections.find((p) => p.win.label === posture.limitingWindow);
  }
  if (!chosen && posture.band === 'NORMAL_OPTIMIZED') {
    const exhausting = projections
      .filter((p) => p.willExhaustBeforeReset)
      .sort((a, b) => (a.hoursToExhaustion ?? Infinity) - (b.hoursToExhaustion ?? Infinity));
    if (exhausting.length > 0) {
      chosen = exhausting[0];
    }
  }
  if (!chosen) {
    chosen = projections.find((p) => p.win === limiting) ?? projections[0];
  }

  // Cap projected unused quota at the tightest window's remaining headroom so multi-window buckets never over-report spendable waste.
  const willExpireUnusedPct =
    chosen.willExpireUnusedPct !== null ? round2(Math.min(chosen.willExpireUnusedPct, minRemaining)) : null;
  const hoursToExhaustion = chosen.hoursToExhaustion;
  const resetSec = chosen.secondsUntilReset;
  const hoursUntilReset = resetSec !== null ? resetSec / 3600 : null;
  const burnRate = chosen.hourlyBurnRate;
  const rem = chosen.remainingPercent;

  const severeBurnToCap =
    chosen.willExhaustBeforeReset &&
    hoursToExhaustion !== null &&
    hoursUntilReset !== null &&
    hoursUntilReset > 0 &&
    (hoursToExhaustion <= 1.5 ||
      (posture.band === 'CONSERVATION_MODE' && hoursToExhaustion < hoursUntilReset * 0.5) ||
      hoursToExhaustion < hoursUntilReset * 0.25);

  const highWasteEligible =
    willExpireUnusedPct !== null &&
    willExpireUnusedPct > 30 &&
    (posture.band === 'NORMAL_OPTIMIZED' ||
      (posture.band === 'CONSERVATION_MODE' && hoursUntilReset !== null && hoursUntilReset <= 24));

  let recommendedAction: QuotaRecommendedAction;
  if (posture.band === 'CRITICAL_SURVIVAL_MODE') {
    recommendedAction = 'SWITCH_RUNTIME';
  } else if (posture.band === 'PRE_RESET_SURGE') {
    recommendedAction = 'SURGE_NOW';
  } else if (severeBurnToCap) {
    recommendedAction = 'SWITCH_RUNTIME';
  } else if (chosen.willExhaustBeforeReset) {
    recommendedAction = 'CONSERVE';
  } else if (highWasteEligible) {
    recommendedAction = 'SURGE_NOW';
  } else if (posture.band === 'CONSERVATION_MODE') {
    recommendedAction = 'CONSERVE';
  } else {
    recommendedAction = 'PACE_NORMAL';
  }

  let score: number;
  if (posture.band === 'PRE_RESET_SURGE') {
    const horizonSec = effectiveSurgeWindowMins(chosen.win, policy.bands) * 60;
    const remBonus = Math.min(10, (minRemaining / 50) * 10);
    const urgencyBonus =
      resetSec !== null && horizonSec > 0 ? (1 - Math.min(1, resetSec / horizonSec)) * 5 : 0;
    score = Math.round(Math.max(85, Math.min(100, 85 + remBonus + urgencyBonus)));
  } else if (recommendedAction === 'SURGE_NOW') {
    const wasteBonus = Math.min(10, (((willExpireUnusedPct ?? 30) - 30) / 50) * 10);
    const remBonus = Math.min(4, (minRemaining / 100) * 4);
    score = Math.round(Math.max(70, Math.min(84, 70 + wasteBonus + remBonus)));
  } else if (recommendedAction === 'PACE_NORMAL') {
    const remScore = (minRemaining / 100) * 20;
    const wasteBonus =
      willExpireUnusedPct !== null && willExpireUnusedPct > 0 ? Math.min(4, (willExpireUnusedPct / 30) * 4) : 0;
    score = Math.round(Math.max(45, Math.min(69, 45 + remScore + wasteBonus)));
  } else if (recommendedAction === 'CONSERVE') {
    const remScore = Math.min(16, (minRemaining / 100) * 16);
    const ratioBonus =
      chosen.willExhaustBeforeReset && hoursToExhaustion !== null && hoursUntilReset !== null && hoursUntilReset > 0
        ? Math.min(5, (hoursToExhaustion / hoursUntilReset) * 5)
        : 5;
    score = Math.round(Math.max(18, Math.min(39, 18 + remScore + ratioBonus)));
  } else {
    // SWITCH_RUNTIME
    if (minRemaining <= 0) {
      score = 0;
    } else {
      const base = Math.max(1, (minRemaining / 25) * 15);
      const adjusted = chosen.willExhaustBeforeReset && hoursToExhaustion !== null && hoursToExhaustion <= 1.5 ? base * 0.5 : base;
      score = Math.round(Math.max(1, Math.min(17, adjusted)));
    }
  }

  let summary: string;
  if (posture.band === 'PRE_RESET_SURGE') {
    const wasteDetail =
      willExpireUnusedPct !== null ? ` (~${Math.round(willExpireUnusedPct)}% expiring unused)` : '';
    summary = `${runtime} ${chosen.win.label}: ${Math.round(rem)}% left resetting in ${formatResetShort(resetSec)}${wasteDetail} — SURGE_NOW (score ${score}/100).`;
  } else if (recommendedAction === 'SURGE_NOW') {
    summary = `${runtime} ${chosen.win.label}: ${Math.round(rem)}% left at ${burnRate ?? 0}%/h (~${Math.round(willExpireUnusedPct ?? 0)}% projected unused at reset in ${formatResetShort(resetSec)}) — SURGE_NOW (score ${score}/100).`;
  } else if (recommendedAction === 'SWITCH_RUNTIME' || recommendedAction === 'CONSERVE') {
    const paceDetail =
      chosen.willExhaustBeforeReset && hoursToExhaustion !== null
        ? ` (exhausts in ~${hoursToExhaustion}h vs ${formatResetShort(resetSec)} reset)`
        : ` (resets in ${formatResetShort(resetSec)})`;
    summary = `${runtime} ${chosen.win.label}: ${Math.round(rem)}% left${paceDetail} — ${recommendedAction} (score ${score}/100).`;
  } else {
    const paceDetail = burnRate !== null ? ` at ${burnRate}%/h` : ' (burn rate unavailable)';
    summary = `${runtime} ${chosen.win.label}: ${Math.round(rem)}% left${paceDetail}, resets in ${formatResetShort(resetSec)} — PACE_NORMAL (score ${score}/100).`;
  }

  return {
    runtime,
    band: posture.band,
    windowLabel: chosen.win.label,
    remainingPercent: rem,
    secondsUntilReset: resetSec,
    hourlyBurnRate: burnRate,
    willExpireUnusedPct,
    hoursToExhaustion,
    recommendedAction,
    surgeReadinessScore: score,
    summary,
  };
}

export function forecastFleetHeadroom(
  quota: QuotaSnapshot | null | undefined,
  policy: QuotaPolicyConfig = DEFAULT_QUOTA_POLICY,
  nowMs?: number,
): FleetHeadroomForecast {
  const codex = forecastRuntimeHeadroom(quota?.primary, policy, nowMs, 'codex');
  const gemini = forecastRuntimeHeadroom(quota?.gemini, policy, nowMs, 'gemini');
  const claude = forecastRuntimeHeadroom(quota?.claude, policy, nowMs, 'claude');

  const runtimes: Record<WorkerRuntime, RuntimeHeadroomForecast> = { codex, gemini, claude };
  const tieOrder: Record<WorkerRuntime, number> = { claude: 0, codex: 1, gemini: 2 };
  policy.runtimePriority.forEach((rt, idx) => {
    tieOrder[rt] = idx;
  });

  const rankedRuntimes = (['codex', 'gemini', 'claude'] as WorkerRuntime[]).sort((a, b) => {
    const fa = runtimes[a];
    const fb = runtimes[b];
    if (fb.surgeReadinessScore !== fa.surgeReadinessScore) {
      return fb.surgeReadinessScore - fa.surgeReadinessScore;
    }
    const remDiff = (fb.remainingPercent ?? -1) - (fa.remainingPercent ?? -1);
    if (Math.abs(remDiff) > 0.5) return remDiff;
    return tieOrder[a] - tieOrder[b];
  });

  const recommendedRuntime =
    rankedRuntimes.find((rt) => runtimes[rt].recommendedAction !== 'UNKNOWN') ?? null;
  const surgeCandidates = rankedRuntimes.filter((rt) => runtimes[rt].recommendedAction === 'SURGE_NOW');
  const avoidRuntimes = rankedRuntimes.filter((rt) => runtimes[rt].recommendedAction === 'SWITCH_RUNTIME');

  let summary: string;
  if (!recommendedRuntime) {
    summary = 'Fleet headroom unknown — no runtime quota telemetry available yet.';
  } else {
    const best = runtimes[recommendedRuntime];
    const parts = [`Best runtime: ${best.runtime} (${best.recommendedAction}, score ${best.surgeReadinessScore}/100)`];
    if (surgeCandidates.length > 0) parts.push(`Surge: ${surgeCandidates.join(', ')}`);
    if (avoidRuntimes.length > 0) parts.push(`Avoid: ${avoidRuntimes.join(', ')}`);
    summary = `${parts.join(' · ')}.`;
  }

  return {
    runtimes,
    rankedRuntimes,
    recommendedRuntime,
    surgeCandidates,
    avoidRuntimes,
    summary,
  };
}
