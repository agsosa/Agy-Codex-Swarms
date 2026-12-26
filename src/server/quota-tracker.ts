import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicTempPath } from './data-paths.js';
import type {
  MachineDialogueStatus,
  QuotaBucketTelemetry,
  QuotaSnapshot,
  QuotaWindowTelemetry,
  WorkerRuntime,
} from './types.js';
import type { QuotaDeltaInput, UsageAnalyticsStore } from './usage-analytics.js';

interface RawRateLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

interface RawCreditsSnapshot {
  hasCredits?: boolean;
  unlimited?: boolean;
  balance?: string | null;
}

interface RawRateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  planType?: string | null;
  runtime?: WorkerRuntime;
  precision?: 'integer' | 'float';
  primary?: RawRateLimitWindow | null;
  secondary?: RawRateLimitWindow | null;
  credits?: RawCreditsSnapshot | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
}

interface StoredWindowState {
  id: string;
  label: string;
  windowDurationMins: number;
  usedPercent: number;
  resetsAtUnix: number | null;
  precision?: 'integer' | 'float';
}

interface StoredBucketState {
  limitId: string;
  limitName: string | null;
  planType: string | null;
  runtime?: WorkerRuntime;
  windows: StoredWindowState[];
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  rateLimitReachedType: string | null;
  spendControlReached: boolean | null;
}

export interface QuotaSample {
  at: number; // epoch ms
  limitId: string;
  windowDurationMins: number;
  usedPercent: number;
  resetsAtUnix: number | null;
}

export interface ActiveSessionAnchor {
  startedAt: number;
  lastActivityAt: number;
  baselines: Record<
    string,
    {
      usedPercent: number;
      resetsAtUnix: number | null;
      capturedAt: number;
    }
  >;
}

interface HighWaterState {
  usedPercent: number;
  resetsAtUnix: number | null;
  lastObservedAt: number;
}

interface PersistedQuotaFile {
  version: 1 | 2;
  updatedAt: string;
  planType: string | null;
  ordinaryUsageAllowed: boolean | null;
  resetCreditsAvailable: number | null;
  geminiUpdatedAt?: string | null;
  claudeUpdatedAt?: string | null;
  buckets: Record<string, StoredBucketState>;
  samples: QuotaSample[];
  activeSessions?: Partial<Record<WorkerRuntime, ActiveSessionAnchor>>;
  highWaterMarks?: Record<string, HighWaterState>;
}

export interface DialogueActivityCheck {
  /** True if THIS local machine had an active dialogue for this runtime during the delta interval (including grace). */
  isLocal: boolean;
  /** True if only swarm workers (no external local CLI/chat) were active during the delta interval. */
  isSwarmOnly: boolean;
}

const MAX_SAMPLES = 2000;
const MAX_SAMPLE_AGE_MS = 7 * 24 * 3600 * 1000;
const SAMPLE_MIN_PERIOD_MS = 5 * 60 * 1000;
const RESET_CYCLE_TOLERANCE_SEC = 180;
const SAVE_DEBOUNCE_MS = 2000;
/** Idle gap that separates two distinct active chat sessions (45 minutes). */
export const SESSION_IDLE_GAP_MS = 45 * 60_000;
/** Minimum effective window when an integer-1% step ticks right after chat start (prevents 50%/h quantization spikes). */
const INTEGER_ONE_PCT_WARMUP_MS = 10 * 60_000;
const INTEGER_ONE_PCT_FLOOR_MS = 15 * 60_000;

export function formatWindowLabel(mins: number): string {
  if (!Number.isFinite(mins) || mins <= 0) return 'quota';
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  if (mins >= 60) return `${(mins / 60).toFixed(1)}h`;
  return `${mins}m`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function sameResetCycle(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return true;
  return Math.abs(a - b) <= RESET_CYCLE_TOLERANCE_SEC;
}

function safeIsSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function windowKey(limitId: string, windowDurationMins: number): string {
  return `${limitId}:${windowDurationMins}`;
}

function runtimeOfLimit(limitId: string, explicit?: WorkerRuntime): WorkerRuntime {
  if (explicit) return explicit;
  if (limitId === 'gemini' || limitId.startsWith('gemini')) return 'gemini';
  if (limitId === 'claude' || limitId.startsWith('claude')) return 'claude';
  return 'codex';
}

function extractWindows(raw: RawRateLimitSnapshot): StoredWindowState[] {
  const out: StoredWindowState[] = [];
  const seenMins = new Set<number>();
  const precision: 'integer' | 'float' =
    raw.precision === 'float' || raw.runtime === 'claude' || raw.limitId === 'claude'
      ? 'float'
      : 'integer';
  for (const w of [raw.primary, raw.secondary]) {
    if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
    const mins =
      typeof w.windowDurationMins === 'number' && Number.isFinite(w.windowDurationMins) && w.windowDurationMins > 0
        ? Math.round(w.windowDurationMins)
        : out.length === 0
          ? 300
          : 10080;
    if (seenMins.has(mins)) continue;
    seenMins.add(mins);
    const label = formatWindowLabel(mins);
    const resetsAtUnix =
      typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt > 0
        ? Math.round(w.resetsAt)
        : null;
    const clampedPct = Math.max(0, Math.min(100, w.usedPercent));
    out.push({
      id: label,
      label,
      windowDurationMins: mins,
      usedPercent: precision === 'float' ? round2(clampedPct) : Math.round(clampedPct),
      resetsAtUnix,
      precision,
    });
  }
  // Shortest window first (e.g. 5h before 7d)
  out.sort((a, b) => a.windowDurationMins - b.windowDurationMins);
  return out;
}

function parseBucket(raw: RawRateLimitSnapshot, fallbackId = 'codex', prev?: StoredBucketState): StoredBucketState {
  const limitId = (raw.limitId && String(raw.limitId).trim()) || prev?.limitId || fallbackId;
  const windows = extractWindows(raw);
  const credits =
    raw.credits && typeof raw.credits === 'object'
      ? {
          hasCredits: Boolean(raw.credits.hasCredits),
          unlimited: Boolean(raw.credits.unlimited),
          balance: raw.credits.balance != null ? String(raw.credits.balance) : null,
        }
      : prev?.credits ?? null;

  return {
    limitId,
    limitName: raw.limitName !== undefined ? (raw.limitName ? String(raw.limitName) : null) : prev?.limitName ?? null,
    planType: raw.planType ? String(raw.planType) : prev?.planType ?? null,
    runtime: runtimeOfLimit(limitId, raw.runtime ?? prev?.runtime),
    windows: windows.length > 0 ? windows : prev?.windows ?? [],
    credits,
    rateLimitReachedType:
      raw.rateLimitReachedType !== undefined
        ? raw.rateLimitReachedType
          ? String(raw.rateLimitReachedType)
          : null
        : prev?.rateLimitReachedType ?? null,
    spendControlReached:
      raw.spendControlReached !== undefined
        ? raw.spendControlReached === null
          ? prev?.spendControlReached ?? null
          : Boolean(raw.spendControlReached)
        : prev?.spendControlReached ?? null,
  };
}

/** Parse `agy usage --json` output into Gemini + optional 3P StoredBucketStates. */
export function parseAgyUsageBuckets(raw: Record<string, unknown>): {
  gemini: StoredBucketState | null;
  thirdParty: StoredBucketState | null;
} {
  const cmd = raw.command && typeof raw.command === 'object' ? (raw.command as Record<string, unknown>) : raw;
  const data = cmd.data && typeof cmd.data === 'object' ? (cmd.data as Record<string, unknown>) : cmd;
  const groups = Array.isArray(data.groups) ? (data.groups as Array<Record<string, unknown>>) : [];

  let gemini: StoredBucketState | null = null;
  let thirdParty: StoredBucketState | null = null;

  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const name = String(g.name ?? '');
    const rawBuckets = Array.isArray(g.buckets) ? (g.buckets as Array<Record<string, unknown>>) : [];
    const windows: StoredWindowState[] = [];
    const seenMins = new Set<number>();

    for (const b of rawBuckets) {
      if (!b || typeof b !== 'object') continue;
      const frac = Number(b.remaining_fraction ?? b.remainingFraction);
      if (!Number.isFinite(frac)) continue;
      const clampedFrac = Math.max(0, Math.min(1, frac));
      const usedPct = round2((1 - clampedFrac) * 100);
      const winStr = String(b.window ?? b.id ?? '').toLowerCase();
      const mins = winStr.includes('5h') || winStr.includes('five') ? 300 : winStr.includes('week') || winStr.includes('7d') ? 10080 : 0;
      if (mins <= 0 || seenMins.has(mins)) continue;
      seenMins.add(mins);
      const resetIso = typeof b.reset_time === 'string' && b.reset_time ? b.reset_time : null;
      const parsedReset = resetIso ? Date.parse(resetIso) : NaN;
      const resetsAtUnix = Number.isFinite(parsedReset) && parsedReset > 0 ? Math.round(parsedReset / 1000) : null;
      const label = formatWindowLabel(mins);
      windows.push({
        id: label,
        label,
        windowDurationMins: mins,
        usedPercent: usedPct,
        resetsAtUnix,
        precision: 'float',
      });
    }

    if (windows.length === 0) continue;
    windows.sort((a, b) => a.windowDurationMins - b.windowDurationMins);

    const isGeminiGroup = /gemini/i.test(name) || rawBuckets.some((b) => String(b?.id ?? '').startsWith('gemini'));
    if (isGeminiGroup) {
      gemini = {
        limitId: 'gemini',
        limitName: name || 'Gemini Models',
        planType: null,
        runtime: 'gemini',
        windows,
        credits: null,
        rateLimitReachedType: null,
        spendControlReached: null,
      };
    } else if (!thirdParty) {
      thirdParty = {
        limitId: 'antigravity-3p',
        limitName: name || 'Third-Party Models',
        planType: null,
        runtime: 'gemini',
        windows,
        credits: null,
        rateLimitReachedType: null,
        spendControlReached: null,
      };
    }
  }

  return { gemini, thirdParty };
}

export function computeWindowTelemetry(
  win: StoredWindowState,
  limitId: string,
  samples: QuotaSample[],
  nowMs = Date.now(),
  opts?: {
    runtime?: WorkerRuntime;
    session?: ActiveSessionAnchor | null;
    highWaterPercent?: number | null;
    localUsedPercent?: number;
    remoteUsedPercent?: number;
  },
): QuotaWindowTelemetry {
  const precision =
    win.precision ?? (limitId === 'gemini' || limitId === 'antigravity-3p' || limitId === 'claude' ? 'float' : 'integer');
  const runtime = opts?.runtime ?? runtimeOfLimit(limitId);
  const currentUsed =
    opts?.highWaterPercent !== undefined && opts.highWaterPercent !== null
      ? Math.max(win.usedPercent, opts.highWaterPercent)
      : win.usedPercent;
  const displayUsed = precision === 'float' ? round2(currentUsed) : Math.round(currentUsed);
  const remainingPercent =
    precision === 'float' ? round2(Math.max(0, 100 - displayUsed)) : Math.max(0, 100 - displayUsed);
  const resetsAt = win.resetsAtUnix ? new Date(win.resetsAtUnix * 1000).toISOString() : null;
  const secondsUntilReset =
    win.resetsAtUnix !== null ? Math.max(0, Math.round(win.resetsAtUnix - nowMs / 1000)) : null;

  const winStartMs =
    win.resetsAtUnix !== null && win.windowDurationMins > 0
      ? win.resetsAtUnix * 1000 - win.windowDurationMins * 60_000
      : null;

  // Compute average rate over elapsed portion of the current window (works even on first launch)
  let windowAvgRatePerHour: number | null = null;
  if (winStartMs !== null && win.windowDurationMins > 0) {
    const elapsedHours = (nowMs - winStartMs) / 3_600_000;
    if (elapsedHours >= 5 / 60 && elapsedHours <= win.windowDurationMins / 60 + 0.25) {
      windowAvgRatePerHour = round2(displayUsed / elapsedHours);
    }
  }

  // Filter historical samples to same bucket, same window duration, same reset cycle,
  // and build a monotonic high-water-mark curve so out-of-order jitter (36->37->36->37) never creates false drops.
  const rawSameCycle = samples
    .filter(
      (s) =>
        s.limitId === limitId &&
        s.windowDurationMins === win.windowDurationMins &&
        s.at <= nowMs &&
        sameResetCycle(s.resetsAtUnix, win.resetsAtUnix),
    )
    .sort((a, b) => a.at - b.at);

  const sameCycle: QuotaSample[] = [];
  let runningMax = 0;
  for (const s of rawSameCycle) {
    runningMax = Math.max(runningMax, s.usedPercent);
    sameCycle.push({ ...s, usedPercent: Math.min(displayUsed, runningMax) });
  }

  // Recent burn rate lookback: 2h for <=6h windows, 6h for multi-day windows
  const horizonMs = win.windowDurationMins <= 480 ? 2 * 3_600_000 : 6 * 3_600_000;
  const minDelta = precision === 'float' ? 0.01 : 0.5;

  let recentRatePerHour: number | null = null;
  let warmingUp = false;
  let sessionStartedAt: string | null = null;
  let sessionElapsedSec: number | null = null;

  const session = opts?.session ?? null;
  const sessionIsActive = Boolean(session && nowMs - session.lastActivityAt <= SESSION_IDLE_GAP_MS);

  if (session && sessionIsActive) {
    const effectiveStartMs = winStartMs !== null ? Math.max(session.startedAt, winStartMs) : session.startedAt;
    sessionStartedAt = new Date(effectiveStartMs).toISOString();
    sessionElapsedSec = Math.max(0, Math.round((nowMs - effectiveStartMs) / 1000));

    const wKey = windowKey(limitId, win.windowDurationMins);
    const storedBase = session.baselines[wKey];
    const baseSameCycle = Boolean(storedBase && sameResetCycle(storedBase.resetsAtUnix, win.resetsAtUnix));
    const sessionAgeMs = Math.max(0, nowMs - effectiveStartMs);

    let anchorAt = effectiveStartMs;
    let anchorUsed: number;

    if (sessionAgeMs <= horizonMs) {
      // Anchor directly at the moment the FIRST chat in this active session started!
      if (baseSameCycle && storedBase) {
        anchorUsed = storedBase.usedPercent;
      } else {
        // Fallback to earliest same-cycle sample at or before/near session start
        const atOrBefore = [...sameCycle].reverse().find((s) => s.at <= effectiveStartMs + 60_000);
        const firstAfter = sameCycle.find((s) => s.at >= effectiveStartMs);
        anchorUsed = atOrBefore?.usedPercent ?? firstAfter?.usedPercent ?? displayUsed;
      }
      anchorAt = effectiveStartMs;
    } else {
      // Marathon session older than lookback horizon: slide anchor to ~now - horizonMs
      const targetAt = nowMs - horizonMs;
      const inHorizon = sameCycle.filter((s) => s.at >= targetAt && nowMs - s.at >= 2 * 60_000);
      if (inHorizon.length > 0) {
        anchorAt = inHorizon[0].at;
        anchorUsed = inHorizon[0].usedPercent;
      } else {
        anchorAt = effectiveStartMs;
        anchorUsed = baseSameCycle && storedBase ? storedBase.usedPercent : displayUsed;
      }
    }

    const deltaPct = Math.max(0, displayUsed - anchorUsed);
    const dtMs = Math.max(0, nowMs - anchorAt);

    if (deltaPct >= minDelta) {
      if (precision === 'integer' && deltaPct <= 1 && dtMs < INTEGER_ONE_PCT_WARMUP_MS) {
        // Guard against 1% integer quantization boundary crossing in the first few minutes of a chat!
        warmingUp = true;
        const effectiveDtHours = Math.max(dtMs, INTEGER_ONE_PCT_FLOOR_MS) / 3_600_000;
        recentRatePerHour = round2(deltaPct / effectiveDtHours);
      } else {
        const minFloorMs = precision === 'float' ? 2 * 60_000 : 3 * 60_000;
        const effectiveDtHours = Math.max(dtMs, minFloorMs) / 3_600_000;
        recentRatePerHour = round2(deltaPct / effectiveDtHours);
      }
    } else if (dtMs >= 5 * 60_000) {
      recentRatePerHour = 0;
    }
  } else {
    // No active local session: fall back to sample-based burst detection with idle-plateau awareness
    const inHorizon = sameCycle.filter((s) => nowMs - s.at <= horizonMs);
    const eligible = inHorizon.filter((s) => nowMs - s.at >= 2 * 60_000);

    if (eligible.length > 0) {
      const minUsed = Math.min(...eligible.map((s) => s.usedPercent));
      const deltaFromMin = displayUsed - minUsed;
      if (deltaFromMin >= minDelta) {
        // Walk backward from the latest sample at minUsed, keeping contiguous active samples
        // (< 45 min apart) while stopping at any >= 45m flat idle gap so prior idle plateaus don't dilute active bursts,
        // AND periodic 5-min unchanged polls during an active chat DO NOT shrink dt down to 2 minutes!
        const minSamples = eligible.filter((s) => s.usedPercent === minUsed);
        let anchor = minSamples[minSamples.length - 1];
        for (let i = minSamples.length - 2; i >= 0; i--) {
          if (anchor.at - minSamples[i].at < SESSION_IDLE_GAP_MS) {
            anchor = minSamples[i];
          } else {
            break;
          }
        }
        if (nowMs - anchor.at < 2 * 60_000) anchor = eligible[0];
        const dtMs = Math.max(0, nowMs - anchor.at);
        const deltaPct = Math.max(0, displayUsed - anchor.usedPercent);
        if (precision === 'integer' && deltaPct <= 1 && dtMs < INTEGER_ONE_PCT_WARMUP_MS) {
          warmingUp = true;
          recentRatePerHour = round2(deltaPct / (Math.max(dtMs, INTEGER_ONE_PCT_FLOOR_MS) / 3_600_000));
        } else if (dtMs > 0) {
          recentRatePerHour = round2(deltaPct / (dtMs / 3_600_000));
        }
      } else {
        const spanMs = nowMs - eligible[0].at;
        if (spanMs >= 5 * 60_000) {
          recentRatePerHour = 0;
        }
      }
    }
  }

  let drainRatePerHour: number | null = null;
  let rateSource: QuotaWindowTelemetry['rateSource'] = 'idle';
  if (recentRatePerHour !== null && recentRatePerHour > 0) {
    drainRatePerHour = recentRatePerHour;
    rateSource = 'recent';
  } else if (recentRatePerHour === 0) {
    drainRatePerHour = 0;
    rateSource = 'idle';
  } else if (windowAvgRatePerHour !== null && windowAvgRatePerHour > 0) {
    drainRatePerHour = windowAvgRatePerHour;
    rateSource = 'window_avg';
  } else {
    drainRatePerHour = 0;
    rateSource = 'idle';
  }

  const hoursToLimit =
    drainRatePerHour !== null && drainRatePerHour > 0 && remainingPercent > 0
      ? round1(remainingPercent / drainRatePerHour)
      : null;
  const willExceedBeforeReset =
    hoursToLimit !== null && secondsUntilReset !== null && hoursToLimit * 3600 < secondsUntilReset;

  return {
    id: win.id,
    label: win.label,
    windowDurationMins: win.windowDurationMins,
    usedPercent: displayUsed,
    remainingPercent,
    resetsAt,
    resetsAtUnix: win.resetsAtUnix,
    secondsUntilReset,
    drainRatePerHour,
    recentRatePerHour,
    windowAvgRatePerHour,
    rateSource,
    hoursToLimit,
    willExceedBeforeReset,
    sampleCount: sameCycle.length,
    runtime,
    precision,
    sessionStartedAt,
    sessionElapsedSec,
    ...(warmingUp ? { warmingUp: true } : {}),
    ...(opts?.localUsedPercent !== undefined ? { localUsedPercent: round2(opts.localUsedPercent) } : {}),
    ...(opts?.remoteUsedPercent !== undefined ? { remoteUsedPercent: round2(opts.remoteUsedPercent) } : {}),
  };
}

export class QuotaTracker {
  private readonly filePath: string;
  private buckets = new Map<string, StoredBucketState>();
  private samples: QuotaSample[] = [];
  private activeSessions: Partial<Record<WorkerRuntime, ActiveSessionAnchor>> = {};
  private highWaterMarks = new Map<string, HighWaterState>();
  private planType: string | null = null;
  private ordinaryUsageAllowed: boolean | null = null;
  private resetCreditsAvailable: number | null = null;
  private updatedAt: string | null = null;
  private geminiUpdatedAt: string | null = null;
  private claudeUpdatedAt: string | null = null;
  private lastError: string | null = null;
  private geminiError: string | null = null;
  private claudeError: string | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private analytics: UsageAnalyticsStore | null = null;
  private dialogueChecker: ((runtime: WorkerRuntime, sinceMs: number, nowMs: number) => DialogueActivityCheck) | null = null;
  private machineActivityProvider: (() => MachineDialogueStatus) | null = null;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, 'quota-history.json');
    this.loadFromDisk();
  }

  attachAnalytics(
    analytics: UsageAnalyticsStore,
    dialogueChecker: (runtime: WorkerRuntime, sinceMs: number, nowMs: number) => DialogueActivityCheck,
    machineActivityProvider?: () => MachineDialogueStatus,
  ): void {
    this.analytics = analytics;
    this.dialogueChecker = dialogueChecker;
    this.machineActivityProvider = machineActivityProvider ?? null;
  }

  /**
   * Mark the start or continuation of a local dialogue (chat/worker turn) for `runtime`.
   * Anchors the realtime burn-rate timer at the moment the FIRST chat in the active session timeline started!
   */
  noteDialogueActivity(
    runtime: WorkerRuntime,
    nowMs = Date.now(),
    opts?: { startedAt?: number },
  ): void {
    const reqStart = opts?.startedAt && Number.isFinite(opts.startedAt) && opts.startedAt <= nowMs
      ? opts.startedAt
      : nowMs;
    const prev = this.activeSessions[runtime];
    const isFreshSession = !prev || nowMs - prev.lastActivityAt >= SESSION_IDLE_GAP_MS;

    if (isFreshSession) {
      const baselines: ActiveSessionAnchor['baselines'] = {};
      for (const b of this.buckets.values()) {
        if (runtimeOfLimit(b.limitId, b.runtime) !== runtime) continue;
        for (const w of b.windows) {
          const wKey = windowKey(b.limitId, w.windowDurationMins);
          const hwm = this.highWaterMarks.get(wKey);
          const baselinePct = this.findBaselinePercentAt(b.limitId, w, reqStart, hwm);
          baselines[wKey] = {
            usedPercent: baselinePct,
            resetsAtUnix: w.resetsAtUnix,
            capturedAt: reqStart,
          };
        }
      }
      this.activeSessions[runtime] = {
        startedAt: reqStart,
        lastActivityAt: nowMs,
        baselines,
      };
      this.scheduleSave();
      return;
    }

    // Continuing an active session
    prev.lastActivityAt = Math.max(prev.lastActivityAt, nowMs);
    // If an external local thread started slightly earlier in the same burst, anchor back to that earlier start
    if (reqStart < prev.startedAt && prev.startedAt - reqStart <= SESSION_IDLE_GAP_MS) {
      prev.startedAt = reqStart;
      for (const b of this.buckets.values()) {
        if (runtimeOfLimit(b.limitId, b.runtime) !== runtime) continue;
        for (const w of b.windows) {
          const wKey = windowKey(b.limitId, w.windowDurationMins);
          const hwm = this.highWaterMarks.get(wKey);
          const earlierPct = this.findBaselinePercentAt(b.limitId, w, reqStart, hwm);
          const curBase = prev.baselines[wKey];
          if (!curBase || !sameResetCycle(curBase.resetsAtUnix, w.resetsAtUnix) || earlierPct < curBase.usedPercent) {
            prev.baselines[wKey] = {
              usedPercent: earlierPct,
              resetsAtUnix: w.resetsAtUnix,
              capturedAt: reqStart,
            };
          }
        }
      }
      this.scheduleSave();
    } else {
      // Ensure any newly observed window gets a baseline on this active session
      let addedBaseline = false;
      for (const b of this.buckets.values()) {
        if (runtimeOfLimit(b.limitId, b.runtime) !== runtime) continue;
        for (const w of b.windows) {
          const wKey = windowKey(b.limitId, w.windowDurationMins);
          const existing = prev.baselines[wKey];
          if (!existing || !sameResetCycle(existing.resetsAtUnix, w.resetsAtUnix)) {
            const hwm = this.highWaterMarks.get(wKey);
            prev.baselines[wKey] = {
              usedPercent: !existing ? this.findBaselinePercentAt(b.limitId, w, prev.startedAt, hwm) : 0,
              resetsAtUnix: w.resetsAtUnix,
              capturedAt: nowMs,
            };
            addedBaseline = true;
          }
        }
      }
      if (addedBaseline) this.scheduleSave();
    }
  }

  getActiveSessionStart(runtime: WorkerRuntime, nowMs = Date.now()): number | null {
    const s = this.activeSessions[runtime];
    if (!s || nowMs - s.lastActivityAt > SESSION_IDLE_GAP_MS) return null;
    return s.startedAt;
  }

  private findBaselinePercentAt(
    limitId: string,
    win: StoredWindowState,
    atMs: number,
    hwm?: HighWaterState,
  ): number {
    // Look for latest same-cycle sample at or before `atMs`
    let best: QuotaSample | null = null;
    for (const s of this.samples) {
      if (
        s.limitId === limitId &&
        s.windowDurationMins === win.windowDurationMins &&
        sameResetCycle(s.resetsAtUnix, win.resetsAtUnix) &&
        s.at <= atMs + 30_000
      ) {
        if (!best || s.at > best.at) best = s;
      }
    }
    if (best) return best.usedPercent;
    if (hwm && sameResetCycle(hwm.resetsAtUnix, win.resetsAtUnix)) {
      return Math.max(hwm.usedPercent, win.usedPercent);
    }
    return win.usedPercent;
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath) || safeIsSymlink(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedQuotaFile>;
      if (parsed.planType) this.planType = String(parsed.planType);
      if (typeof parsed.ordinaryUsageAllowed === 'boolean') {
        this.ordinaryUsageAllowed = parsed.ordinaryUsageAllowed;
      }
      if (typeof parsed.resetCreditsAvailable === 'number') {
        this.resetCreditsAvailable = parsed.resetCreditsAvailable;
      }
      if (typeof parsed.updatedAt === 'string') this.updatedAt = parsed.updatedAt;
      if (typeof parsed.geminiUpdatedAt === 'string') this.geminiUpdatedAt = parsed.geminiUpdatedAt;
      if (typeof parsed.claudeUpdatedAt === 'string') this.claudeUpdatedAt = parsed.claudeUpdatedAt;
      if (parsed.buckets && typeof parsed.buckets === 'object') {
        for (const [k, b] of Object.entries(parsed.buckets)) {
          if (b && Array.isArray(b.windows)) this.buckets.set(k, b);
        }
      }
      if (Array.isArray(parsed.samples)) {
        const cutoff = Date.now() - MAX_SAMPLE_AGE_MS;
        this.samples = parsed.samples
          .filter(
            (s): s is QuotaSample =>
              Boolean(s) &&
              typeof s.at === 'number' &&
              s.at >= cutoff &&
              typeof s.windowDurationMins === 'number' &&
              typeof s.usedPercent === 'number',
          )
          .slice(-MAX_SAMPLES);
      }
      if (parsed.activeSessions && typeof parsed.activeSessions === 'object') {
        for (const rt of ['codex', 'gemini', 'claude'] as const) {
          const s = parsed.activeSessions[rt];
          if (s && typeof s.startedAt === 'number' && typeof s.lastActivityAt === 'number') {
            this.activeSessions[rt] = {
              startedAt: s.startedAt,
              lastActivityAt: s.lastActivityAt,
              baselines: s.baselines && typeof s.baselines === 'object' ? { ...s.baselines } : {},
            };
          }
        }
      }
      if (parsed.highWaterMarks && typeof parsed.highWaterMarks === 'object') {
        for (const [k, v] of Object.entries(parsed.highWaterMarks)) {
          if (v && typeof v.usedPercent === 'number' && typeof v.lastObservedAt === 'number') {
            this.highWaterMarks.set(k, v);
          }
        }
      } else {
        // Bootstrap highWaterMarks from loaded buckets
        const obsAt = this.updatedAt ? Date.parse(this.updatedAt) || Date.now() : Date.now();
        for (const b of this.buckets.values()) {
          for (const w of b.windows) {
            this.highWaterMarks.set(windowKey(b.limitId, w.windowDurationMins), {
              usedPercent: w.usedPercent,
              resetsAtUnix: w.resetsAtUnix,
              lastObservedAt: obsAt,
            });
          }
        }
      }
    } catch {
      // Ignore corrupt cache file
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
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
    if (!this.dirty || (!this.updatedAt && !this.geminiUpdatedAt && !this.claudeUpdatedAt)) return;
    this.dirty = false;
    let tmp: string | null = null;
    try {
      const parent = dirname(this.filePath);
      if (existsSync(parent) && safeIsSymlink(parent)) return;
      mkdirSync(parent, { recursive: true });
      if (existsSync(this.filePath) && safeIsSymlink(this.filePath)) return;
      const payload: PersistedQuotaFile = {
        version: 2,
        updatedAt: this.updatedAt ?? this.geminiUpdatedAt ?? this.claudeUpdatedAt ?? new Date().toISOString(),
        geminiUpdatedAt: this.geminiUpdatedAt,
        claudeUpdatedAt: this.claudeUpdatedAt,
        planType: this.planType,
        ordinaryUsageAllowed: this.ordinaryUsageAllowed,
        resetCreditsAvailable: this.resetCreditsAvailable,
        buckets: Object.fromEntries(this.buckets.entries()),
        samples: this.samples.slice(-MAX_SAMPLES),
        activeSessions: this.activeSessions,
        highWaterMarks: Object.fromEntries(this.highWaterMarks.entries()),
      };
      tmp = atomicTempPath(this.filePath);
      writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(tmp, this.filePath);
      tmp = null;
    } catch {
      if (tmp) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // Best-effort temp cleanup
        }
      }
    }
  }

  private appendSamplesForBucket(bucket: StoredBucketState, nowMs: number): void {
    const cutoff = nowMs - MAX_SAMPLE_AGE_MS;
    if (this.samples.length > 0 && this.samples[0].at < cutoff) {
      this.samples = this.samples.filter((s) => s.at >= cutoff);
    }

    const runtime = runtimeOfLimit(bucket.limitId, bucket.runtime);
    const trackInAnalytics = bucket.limitId === 'codex' || bucket.limitId === 'gemini' || bucket.limitId === 'claude';

    for (const win of bucket.windows) {
      const wKey = windowKey(bucket.limitId, win.windowDurationMins);
      const prevHwm = this.highWaterMarks.get(wKey);
      let deltaPct = 0;
      let effectivePct = win.usedPercent;
      let prevObservedAt = nowMs;

      if (!prevHwm) {
        this.highWaterMarks.set(wKey, {
          usedPercent: win.usedPercent,
          resetsAtUnix: win.resetsAtUnix,
          lastObservedAt: nowMs,
        });
      } else {
        prevObservedAt = prevHwm.lastObservedAt;
        const isSameCycle =
          sameResetCycle(prevHwm.resetsAtUnix, win.resetsAtUnix) &&
          // If resetsAtUnix is null, detect a clear reset drop (>= 5% downward drop)
          (win.resetsAtUnix !== null || win.usedPercent + 5 >= prevHwm.usedPercent);

        if (!isSameCycle) {
          // New quota reset cycle!
          const gapMs = nowMs - prevHwm.lastObservedAt;
          if (gapMs <= 30 * 60_000 && win.usedPercent > 0) {
            deltaPct = win.usedPercent;
          }
          this.highWaterMarks.set(wKey, {
            usedPercent: win.usedPercent,
            resetsAtUnix: win.resetsAtUnix,
            lastObservedAt: nowMs,
          });
          // Reset active session baseline for this window cleanly
          const sess = this.activeSessions[runtime];
          if (sess && nowMs - sess.lastActivityAt <= SESSION_IDLE_GAP_MS) {
            sess.baselines[wKey] = {
              usedPercent: 0,
              resetsAtUnix: win.resetsAtUnix,
              capturedAt: nowMs,
            };
          }
        } else {
          // Same reset cycle: enforce monotonic high-water-mark to kill 36<->37 jitter!
          if (win.usedPercent > prevHwm.usedPercent) {
            deltaPct = round2(win.usedPercent - prevHwm.usedPercent);
            prevHwm.usedPercent = win.usedPercent;
          } else {
            effectivePct = prevHwm.usedPercent;
          }
          if (win.resetsAtUnix !== null) prevHwm.resetsAtUnix = win.resetsAtUnix;
          prevHwm.lastObservedAt = nowMs;
        }
      }

      // Ensure active session has a baseline for newly discovered windows
      const sess = this.activeSessions[runtime];
      if (sess && nowMs - sess.lastActivityAt <= SESSION_IDLE_GAP_MS && !sess.baselines[wKey]) {
        sess.baselines[wKey] = {
          usedPercent: Math.max(0, effectivePct - deltaPct),
          resetsAtUnix: win.resetsAtUnix,
          capturedAt: sess.startedAt,
        };
      }

      // Record into indefinite UsageAnalyticsStore (with local vs remote attribution!)
      if (trackInAnalytics && this.analytics) {
        const winKind: '5h' | '7d' = win.windowDurationMins <= 480 ? '5h' : '7d';
        const activity: DialogueActivityCheck = this.dialogueChecker
          ? this.dialogueChecker(runtime, prevObservedAt, nowMs)
          : { isLocal: Boolean(sess && nowMs - sess.lastActivityAt <= SESSION_IDLE_GAP_MS), isSwarmOnly: false };
        const quotaDelta: QuotaDeltaInput = {
          runtime,
          window: winKind,
          deltaPct,
          currentUsedPct: effectivePct,
          resetsAtUnix: win.resetsAtUnix,
          isLocal: activity.isLocal,
          isSwarmOnly: activity.isSwarmOnly,
          atMs: nowMs,
        };
        this.analytics.recordQuotaDelta(quotaDelta);
      }

      // Append sample only when monotonic value truly changed, cycle changed, or periodic heartbeat due
      let last: QuotaSample | undefined;
      for (let i = this.samples.length - 1; i >= 0; i--) {
        const s = this.samples[i];
        if (s.limitId === bucket.limitId && s.windowDurationMins === win.windowDurationMins) {
          last = s;
          break;
        }
      }
      const changed =
        !last ||
        Math.abs(last.usedPercent - effectivePct) >= (win.precision === 'float' ? 0.01 : 0.5) ||
        !sameResetCycle(last.resetsAtUnix, win.resetsAtUnix);
      const due = !last || nowMs - last.at >= SAMPLE_MIN_PERIOD_MS;
      if (changed || due) {
        this.samples.push({
          at: nowMs,
          limitId: bucket.limitId,
          windowDurationMins: win.windowDurationMins,
          usedPercent: effectivePct,
          resetsAtUnix: win.resetsAtUnix,
        });
      }
    }
    if (this.samples.length > MAX_SAMPLES) {
      this.samples.splice(0, this.samples.length - MAX_SAMPLES);
    }
  }

  recordReadResponse(raw: Record<string, unknown>, nowMs = Date.now()): QuotaSnapshot {
    this.lastError = null;
    this.updatedAt = new Date(nowMs).toISOString();

    if (typeof raw.ordinaryUsageAllowed === 'boolean') {
      this.ordinaryUsageAllowed = raw.ordinaryUsageAllowed;
    }
    const rc = raw.rateLimitResetCredits as { availableCount?: number } | null | undefined;
    if (rc && typeof rc.availableCount === 'number') {
      this.resetCreditsAvailable = rc.availableCount;
    }

    const byId = raw.rateLimitsByLimitId as Record<string, RawRateLimitSnapshot> | null | undefined;
    if (byId && typeof byId === 'object' && Object.keys(byId).length > 0) {
      for (const [key, snap] of Object.entries(byId)) {
        if (!snap || typeof snap !== 'object') continue;
        const parsed = parseBucket(snap, key, this.buckets.get(key));
        this.buckets.set(parsed.limitId, parsed);
        if (parsed.planType) this.planType = parsed.planType;
        this.appendSamplesForBucket(parsed, nowMs);
      }
    }

    const primaryRaw = raw.rateLimits as RawRateLimitSnapshot | null | undefined;
    if (primaryRaw && typeof primaryRaw === 'object') {
      const id = (primaryRaw.limitId && String(primaryRaw.limitId).trim()) || 'codex';
      const parsed = parseBucket(primaryRaw, id, this.buckets.get(id));
      this.buckets.set(parsed.limitId, parsed);
      if (parsed.planType) this.planType = parsed.planType;
      this.appendSamplesForBucket(parsed, nowMs);
    }

    this.scheduleSave();
    return this.getSnapshot(nowMs);
  }

  recordSparseNotification(params: Record<string, unknown>, nowMs = Date.now()): QuotaSnapshot {
    const raw = (params.rateLimits ?? params) as RawRateLimitSnapshot | null | undefined;
    if (!raw || typeof raw !== 'object') return this.getSnapshot(nowMs);
    const id = (raw.limitId && String(raw.limitId).trim()) || 'codex';
    const parsed = parseBucket(raw, id, this.buckets.get(id));
    const tsIso = new Date(nowMs).toISOString();
    if (parsed.limitId === 'claude' || parsed.runtime === 'claude') {
      this.claudeError = null;
      this.claudeUpdatedAt = tsIso;
    } else {
      this.lastError = null;
      this.updatedAt = tsIso;
      if (parsed.planType) this.planType = parsed.planType;
    }
    this.buckets.set(parsed.limitId, parsed);
    this.appendSamplesForBucket(parsed, nowMs);
    this.scheduleSave();
    return this.getSnapshot(nowMs);
  }

  /** Record live Gemini (+ optional 3P) quota read from `agy usage --json`. */
  recordGeminiUsageResponse(raw: Record<string, unknown>, nowMs = Date.now()): QuotaSnapshot {
    const { gemini, thirdParty } = parseAgyUsageBuckets(raw);
    if (!gemini && !thirdParty) {
      this.geminiError = 'agy usage --json returned no quota buckets';
      return this.getSnapshot(nowMs);
    }
    this.geminiError = null;
    this.geminiUpdatedAt = new Date(nowMs).toISOString();
    if (gemini) {
      this.buckets.set(gemini.limitId, gemini);
      this.appendSamplesForBucket(gemini, nowMs);
    }
    if (thirdParty) {
      this.buckets.set(thirdParty.limitId, thirdParty);
      this.appendSamplesForBucket(thirdParty, nowMs);
    }
    this.scheduleSave();
    return this.getSnapshot(nowMs);
  }

  recordError(err: string): void {
    this.lastError = err;
  }

  recordGeminiError(err: string): void {
    this.geminiError = err;
  }

  recordClaudeError(err: string): void {
    this.claudeError = err;
  }

  private buildBucketTelemetry(b: StoredBucketState, nowMs: number): QuotaBucketTelemetry {
    const runtime = runtimeOfLimit(b.limitId, b.runtime);
    const session = this.activeSessions[runtime] ?? null;
    return {
      limitId: b.limitId,
      limitName: b.limitName,
      planType: b.planType ?? (runtime === 'codex' ? this.planType : null),
      runtime,
      windows: b.windows.map((w) => {
        const wKey = windowKey(b.limitId, w.windowDurationMins);
        const hwm = this.highWaterMarks.get(wKey);
        const highWaterPercent =
          hwm && sameResetCycle(hwm.resetsAtUnix, w.resetsAtUnix) ? hwm.usedPercent : null;
        const weeklyAttr =
          w.windowDurationMins > 480 &&
          (b.limitId === 'codex' || b.limitId === 'gemini' || b.limitId === 'claude') &&
          this.analytics
            ? this.analytics.getCurrentWeeklyAttribution(runtime, w.resetsAtUnix, nowMs)
            : null;
        return computeWindowTelemetry(w, b.limitId, this.samples, nowMs, {
          runtime,
          session,
          highWaterPercent,
          ...(weeklyAttr
            ? {
                localUsedPercent: weeklyAttr.localUsedPct,
                remoteUsedPercent: weeklyAttr.remoteUsedPct,
              }
            : {}),
        });
      }),
      credits: b.credits,
      rateLimitReachedType: b.rateLimitReachedType,
      spendControlReached: b.spendControlReached,
    };
  }

  getSnapshot(nowMs = Date.now()): QuotaSnapshot {
    const codexBucketsRaw = Array.from(this.buckets.values())
      .filter((b) => b.limitId !== 'gemini' && b.limitId !== 'antigravity-3p' && b.limitId !== 'claude')
      .sort((a, b) => {
        if (a.limitId === 'codex') return -1;
        if (b.limitId === 'codex') return 1;
        return a.limitId.localeCompare(b.limitId);
      });

    const buckets: QuotaBucketTelemetry[] = codexBucketsRaw.map((b) => this.buildBucketTelemetry(b, nowMs));
    const primary = buckets[0] ?? null;

    const geminiRaw = this.buckets.get('gemini');
    const gemini = geminiRaw ? this.buildBucketTelemetry(geminiRaw, nowMs) : null;
    const claudeRaw = this.buckets.get('claude');
    const claude = claudeRaw ? this.buildBucketTelemetry(claudeRaw, nowMs) : null;
    const tpRaw = this.buckets.get('antigravity-3p');
    const thirdParty = tpRaw ? this.buildBucketTelemetry(tpRaw, nowMs) : null;

    const efficiency = this.analytics
      ? {
          codex: this.analytics.getEfficiencySummary('codex'),
          gemini: this.analytics.getEfficiencySummary('gemini'),
          claude: this.analytics.getEfficiencySummary('claude'),
        }
      : undefined;

    return {
      available: Boolean(primary && primary.windows.length > 0),
      planType: this.planType ?? primary?.planType ?? null,
      ordinaryUsageAllowed: this.ordinaryUsageAllowed,
      resetCreditsAvailable: this.resetCreditsAvailable,
      primary,
      buckets,
      gemini,
      geminiAvailable: Boolean(gemini && gemini.windows.length > 0),
      geminiUpdatedAt: this.geminiUpdatedAt,
      geminiError: this.geminiError,
      claude,
      claudeAvailable: Boolean(claude && claude.windows.length > 0),
      claudeUpdatedAt: this.claudeUpdatedAt,
      claudeError: this.claudeError,
      thirdParty,
      machineActivity: this.machineActivityProvider?.(),
      efficiency,
      updatedAt: this.updatedAt ?? this.geminiUpdatedAt ?? this.claudeUpdatedAt ?? new Date(nowMs).toISOString(),
      error: this.lastError,
    };
  }
}
