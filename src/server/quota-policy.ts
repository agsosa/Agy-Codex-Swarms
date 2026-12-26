import type { QuotaBucketTelemetry, QuotaSnapshot, QuotaWindowTelemetry, WorkerRuntime } from './types.js';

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
  /** Runtimes in PRE_RESET_SURGE (unused quota expires within 45 min). */
  surgeRuntimes: WorkerRuntime[];
}

const PRE_RESET_WINDOW_SEC = 45 * 60;
const PRE_RESET_MIN_REMAINING_PCT = 12;
const CONSERVATION_THRESHOLD_PCT = 40;
const CRITICAL_THRESHOLD_PCT = 20;

function pickLimitingWindow(bucket: QuotaBucketTelemetry | null | undefined): QuotaWindowTelemetry | null {
  if (!bucket || !Array.isArray(bucket.windows) || bucket.windows.length === 0) return null;
  let limiting = bucket.windows[0];
  for (const w of bucket.windows) {
    if (w.remainingPercent < limiting.remainingPercent) limiting = w;
  }
  return limiting;
}

function findSurgeWindow(bucket: QuotaBucketTelemetry | null | undefined): QuotaWindowTelemetry | null {
  if (!bucket || !Array.isArray(bucket.windows)) return null;
  let best: QuotaWindowTelemetry | null = null;
  for (const w of bucket.windows) {
    if (
      w.secondsUntilReset !== null &&
      w.secondsUntilReset > 0 &&
      w.secondsUntilReset <= PRE_RESET_WINDOW_SEC &&
      w.remainingPercent >= PRE_RESET_MIN_REMAINING_PCT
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
): RuntimeQuotaPosture {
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

  const surgeWin = findSurgeWindow(bucket);
  // Only trigger PRE_RESET_SURGE if no other window is already in critical starvation (<= 10%).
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
  const nearReset = resetSec !== null && resetSec <= PRE_RESET_WINDOW_SEC;

  if (rem <= CRITICAL_THRESHOLD_PCT && !nearReset) {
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

  if (rem <= CONSERVATION_THRESHOLD_PCT && !nearReset) {
    return {
      runtime,
      band: 'CONSERVATION_MODE',
      minRemainingPct: rem,
      limitingWindow: limiting.label,
      secondsUntilReset: resetSec,
      recommendedMaxWorkers: 2,
      guidance: `${runtime} ${limiting.label} at ${Math.round(rem)}% left (resets in ${formatResetShort(resetSec)}) — CONSERVATION_MODE: cap <=2 active workers, downgrade routine tasks to cheaper tier/effort, kill idle done workers.`,
    };
  }

  return {
    runtime,
    band: 'NORMAL_OPTIMIZED',
    minRemainingPct: rem,
    limitingWindow: limiting.label,
    secondsUntilReset: resetSec,
    recommendedMaxWorkers: null,
    guidance: `${runtime} ${limiting.label} at ${Math.round(rem)}% left — NORMAL_OPTIMIZED: keep tiered routing (cheap tier for mechanical/discovery, top tier for architecture/hard bugs/visual/judging).`,
  };
}

export function evaluateQuotaPosture(quota: QuotaSnapshot | null | undefined): FleetQuotaPosture {
  const codex = evaluateRuntime('codex', quota?.primary);
  const gemini = evaluateRuntime('gemini', quota?.gemini);
  const claude = evaluateRuntime('claude', quota?.claude);
  const all = [codex, gemini, claude];

  const ranked = all
    .filter((p) => p.minRemainingPct !== null)
    .sort((a, b) => {
      // Prioritize surge runtimes first, then highest remaining headroom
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

export function formatQuotaPostureLines(quota: QuotaSnapshot | null | undefined): string[] {
  const posture = evaluateQuotaPosture(quota);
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
  return [`Quota posture (${summaryParts.join(' · ')}):`, ...lines];
}
