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

function pickLimitingWindow(bucket: QuotaBucketTelemetry | null | undefined): QuotaWindowTelemetry | null {
  if (!bucket || !Array.isArray(bucket.windows) || bucket.windows.length === 0) return null;
  let limiting = bucket.windows[0];
  for (const w of bucket.windows) {
    if (w.remainingPercent < limiting.remainingPercent) limiting = w;
  }
  return limiting;
}

function findSurgeWindow(
  bucket: QuotaBucketTelemetry | null | undefined,
  bands: QuotaBandsConfig,
): QuotaWindowTelemetry | null {
  if (!bucket || !Array.isArray(bucket.windows)) return null;
  const preResetWindowSec = bands.preResetWindowMins * 60;
  let best: QuotaWindowTelemetry | null = null;
  for (const w of bucket.windows) {
    if (
      w.secondsUntilReset !== null &&
      w.secondsUntilReset > 0 &&
      w.secondsUntilReset <= preResetWindowSec &&
      w.remainingPercent >= bands.preResetMinRemainingPct
    ) {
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
  bucket: QuotaBucketTelemetry | null | undefined,
  policy: QuotaPolicyConfig,
): RuntimeQuotaPosture {
  const { bands } = policy;
  const limiting = pickLimitingWindow(bucket);
  if (!limiting) {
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

  const surgeWin = findSurgeWindow(bucket, bands);
  // Only trigger PRE_RESET_SURGE if no other window is already in extreme starvation (<= 10%).
  if (surgeWin && limiting.remainingPercent > 10) {
    return {
      runtime,
      band: 'PRE_RESET_SURGE',
      minRemainingPct: limiting.remainingPercent,
      limitingWindow: surgeWin.label,
      secondsUntilReset: surgeWin.secondsUntilReset,
      recommendedMaxWorkers: 6,
      guidance: `${runtime} ${surgeWin.label} has ${Math.round(surgeWin.remainingPercent)}% unused quota resetting in ${formatResetShort(surgeWin.secondsUntilReset)} — PRE_RESET_SURGE: spend on high-ROI bottleneck sprints now.`,
    };
  }

  const rem = limiting.remainingPercent;
  const resetSec = limiting.secondsUntilReset;
  const nearReset = resetSec !== null && resetSec <= bands.preResetWindowMins * 60;

  if (rem <= bands.criticalThresholdPct && !nearReset) {
    return {
      runtime,
      band: 'CRITICAL_SURVIVAL_MODE',
      minRemainingPct: rem,
      limitingWindow: limiting.label,
      secondsUntilReset: resetSec,
      recommendedMaxWorkers: 1,
      guidance: `${runtime} ${limiting.label} at ${Math.round(rem)}% left (resets in ${formatResetShort(resetSec)}) — CRITICAL_SURVIVAL_MODE: freeze non-P0 spawns on ${runtime}, shift work to a healthier runtime, kill finished workers.`,
    };
  }

  if (rem <= bands.conservationThresholdPct && !nearReset) {
    return {
      runtime,
      band: 'CONSERVATION_MODE',
      minRemainingPct: rem,
      limitingWindow: limiting.label,
      secondsUntilReset: resetSec,
      recommendedMaxWorkers: bands.conservationMaxActiveWorkers,
      guidance: `${runtime} ${limiting.label} at ${Math.round(rem)}% left (resets in ${formatResetShort(resetSec)}) — CONSERVATION_MODE: cap <=${bands.conservationMaxActiveWorkers} active workers, step down routine builders, kill idle done workers.`,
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
): FleetQuotaPosture {
  const codex = evaluateRuntime('codex', quota?.primary, policy);
  const gemini = evaluateRuntime('gemini', quota?.gemini, policy);
  const claude = evaluateRuntime('claude', quota?.claude, policy);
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
}

export interface AutoRoutingDecision {
  runtime: WorkerRuntime;
  model?: string;
  effort?: string;
  tier: ModelTier;
  reroutedFrom?: WorkerRuntime;
  warnings: string[];
  blockedReason?: string;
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
    return { runtime: targetRuntime, model: chosenModel, effort: chosenEffort, tier, warnings };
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
        warnings.push(
          `[budget_guard=enforce] Rerouted from ${reroutedFrom} (CRITICAL_SURVIVAL_MODE) to healthier ${targetRuntime} (${chosenModel}, ${chosenEffort}).`,
        );
      } else {
        const hint = healthyFallback
          ? `Retry with runtime="auto" or runtime="${healthyFallback}", or set priority="p0" for urgent checkpointing.`
          : 'No healthy sibling runtime available; wait for reset or set priority="p0".';
        return {
          runtime: targetRuntime,
          model: chosenModel,
          effort: chosenEffort,
          tier,
          warnings,
          blockedReason: `Blocked by budget_guard=enforce: ${targetPosture.guidance} ${hint}`,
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
          warnings.push(
            `[budget_guard=enforce] ${reroutedFrom} hit CONSERVATION_MODE cap (${cap}); rerouted to ${targetRuntime} (${chosenModel}, ${chosenEffort}).`,
          );
        } else {
          return {
            runtime: targetRuntime,
            model: chosenModel,
            effort: chosenEffort,
            tier,
            warnings,
            blockedReason: `Blocked by budget_guard=enforce: ${targetRuntime} is in CONSERVATION_MODE (cap <=${cap} active workers, projected ${projectedActive}). Kill idle workers, route to ${sibling ?? 'another runtime'}, or set priority="p0".`,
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

  return {
    runtime: targetRuntime,
    model: chosenModel,
    effort: chosenEffort,
    tier,
    reroutedFrom,
    warnings,
  };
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
