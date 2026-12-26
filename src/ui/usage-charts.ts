import {
  forecastRuntimeHeadroom,
  type RuntimeHeadroomForecast,
} from '../server/quota-policy.js';
import type {
  QuotaBucketTelemetry,
  QuotaWindowTelemetry,
  TokensPerPercentMetric,
  UsageAnalyticsResponse,
  UsageGranularity,
  UsageSeriesBucket,
  WeeklyAttributionPoint,
  WeeklyLocalCycleSummary,
} from '../server/types.js';

export type UsageChartMode = 'total' | 'io';
export type UsageQuotaWindow = '7d' | '5h';
export type LocalGraphRuntime = 'codex' | 'gemini' | 'claude' | 'both' | 'all';
export type EfficiencyScope = 'range' | 'all_time';
export type UsagePaceRange = '24h' | '7d' | '8w';
export type UsageDeepScope = 'all' | 'codex' | 'gemini' | 'claude';

export interface UsageViewState {
  paceRange: UsagePaceRange;
  compareLastWeek: boolean;
  breakdownOpen: boolean;
  deepScope: UsageDeepScope;
  granularity: UsageGranularity;
  preset: string; // '12h' | '24h' | '48h' | '7d' | '14d' | '30d' | '90d' | '8w' | '16w' | 'all' | 'custom'
  startMs: number | null;
  endMs: number | null;
  showCodex: boolean;
  showGemini: boolean;
  showClaude: boolean;
  chartMode: UsageChartMode;
  quotaWindow: UsageQuotaWindow;
  efficiencyScope: EfficiencyScope;
  localRuntime: LocalGraphRuntime;
  codexCycleKey: string | null;
  geminiCycleKey: string | null;
  claudeCycleKey: string | null;
  loading: boolean;
  error: string | null;
  data: UsageAnalyticsResponse | null;
}

export function createInitialUsageState(): UsageViewState {
  return {
    paceRange: '7d',
    compareLastWeek: false,
    breakdownOpen: false,
    deepScope: 'all',
    granularity: 'day',
    preset: '14d',
    startMs: null,
    endMs: null,
    showCodex: true,
    showGemini: true,
    showClaude: true,
    chartMode: 'total',
    quotaWindow: '7d',
    efficiencyScope: 'range',
    localRuntime: 'codex',
    codexCycleKey: null,
    geminiCycleKey: null,
    claudeCycleKey: null,
    loading: false,
    error: null,
    data: null,
  };
}

export const CODEX_ICON_SVG =
  '<svg class="rt-ic" viewBox="-10 -10 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><circle cx="0" cy="0" r="2.8"/><path d="M-2.8 1.6V-5a2.8 2.8 0 0 1 5.6 0M2.8 -1.6V5a2.8 2.8 0 0 1 -5.6 0" transform="rotate(0)"/><path d="M-2.8 1.6V-5a2.8 2.8 0 0 1 5.6 0M2.8 -1.6V5a2.8 2.8 0 0 1 -5.6 0" transform="rotate(60)"/><path d="M-2.8 1.6V-5a2.8 2.8 0 0 1 5.6 0M2.8 -1.6V5a2.8 2.8 0 0 1 -5.6 0" transform="rotate(120)"/></svg>';

export const GEMINI_ICON_SVG =
  '<svg class="rt-ic" viewBox="-10 -10 20 20" fill="currentColor" aria-hidden="true"><path d="M0-9C1.2-1.2 1.2-1.2 9 0 1.2 1.2 1.2 1.2 0 9-1.2 1.2-1.2 1.2-9 0-1.2-1.2-1.2-1.2 0-9Z"/></svg>';

export const CLAUDE_ICON_SVG =
  '<svg class="rt-ic" viewBox="-10 -10 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M0-8.5V-2.5M0 2.5V8.5M-8.5 0H-2.5M2.5 0H8.5M-5.8-5.8L-1.8-1.8M1.8 1.8L5.8 5.8M5.8-5.8L1.8-1.8M-1.8 1.8L-5.8 5.8"/></svg>';

const MONITOR_SVG =
  '<svg class="uc-ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3.5" width="20" height="14" rx="2.4"/><path d="M12 17.5V21m-4 0h8"/></svg>';

const CLOUD_SVG =
  '<svg class="uc-ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 19h10a5 5 0 1 0-.5-10A7 7 0 0 0 3.5 11a4.7 4.7 0 0 0 4 8Z"/></svg>';

const INFO_SVG =
  '<svg class="uc-ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.2"/></svg>';

const ARROW_UP_SVG =
  '<svg class="uc-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 19 19 5M6 5h13v13"/></svg>';

const ARROW_DOWN_SVG =
  '<svg class="uc-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 5 19 19M19 6v13H6"/></svg>';

const CHART_SVG =
  '<svg class="uc-ic" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M8 16v-3m4 3V8m4 8v-5"/></svg>';

const CHECK_SVG =
  '<svg class="uc-ic" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>';

const CHEV_SVG =
  '<svg class="uc-ic uc-chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

type Runtime = 'codex' | 'gemini' | 'claude';
const PROVIDERS: Runtime[] = ['codex', 'gemini', 'claude'];
const HOUR_MS = 3_600_000;
const DAY_MS = HOUR_MS * 24;
const WEEK_MS = DAY_MS * 7;
const ICON_BY_RT: Record<Runtime, string> = {
  codex: CODEX_ICON_SVG,
  gemini: GEMINI_ICON_SVG,
  claude: CLAUDE_ICON_SVG,
};
const NAME_BY_RT: Record<Runtime, string> = { codex: 'Codex', gemini: 'Gemini', claude: 'Claude' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function esc(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtHeadroomHours(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return '0';
  if (hours >= 10) return String(Math.round(hours));
  const rounded = Math.round(hours * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function renderHeadroomPill(forecast: RuntimeHeadroomForecast): string {
  if (forecast.recommendedAction === 'UNKNOWN') return '';
  const action = forecast.recommendedAction;
  const toneCls =
    action === 'SURGE_NOW'
      ? 'uc-headroom-surge'
      : action === 'CONSERVE'
        ? 'uc-headroom-warn'
        : action === 'SWITCH_RUNTIME'
          ? 'uc-headroom-crit'
          : 'uc-headroom-normal';

  let detail = '';
  if (action === 'CONSERVE' || action === 'SWITCH_RUNTIME') {
    if (forecast.hoursToExhaustion !== null) {
      detail = `~${fmtHeadroomHours(forecast.hoursToExhaustion)}h hasta tope`;
    } else if (forecast.remainingPercent !== null) {
      detail = `${Math.round(forecast.remainingPercent)}% libre`;
    }
  } else if (forecast.willExpireUnusedPct !== null && forecast.willExpireUnusedPct > 0) {
    detail = `~${Math.round(forecast.willExpireUnusedPct)}% vence sin usar`;
  } else if (forecast.band === 'PRE_RESET_SURGE' && forecast.remainingPercent !== null) {
    detail = `~${Math.round(forecast.remainingPercent)}% vence sin usar`;
  } else if (forecast.hoursToExhaustion !== null) {
    detail = `~${fmtHeadroomHours(forecast.hoursToExhaustion)}h hasta tope`;
  } else if (forecast.remainingPercent !== null) {
    detail = `${Math.round(forecast.remainingPercent)}% libre`;
  }

  return `<span class="uc-headroom-pill ${toneCls}" tabindex="0" data-uc-headroom-action="${esc(action)}" data-uc-hint="${esc(forecast.summary)}"><strong class="mono">${esc(action)}</strong>${detail ? `<span class="uc-headroom-sep">·</span><span>${esc(detail)}</span>` : ''}</span>`;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function fmtTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 100_000_000) return `${(n / 1_000_000).toFixed(0)}M`;
  if (abs >= 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(0)}k`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${Math.round(n)}`;
}

export function fmtPct(n: number | null | undefined, precision: 'integer' | 'float' = 'float'): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (precision === 'integer') return `${Math.round(n)}%`;
  if (n === 0) return '0%';
  if (Math.abs(n) >= 1) return `${n.toFixed(1)}%`;
  return `${n.toFixed(2)}%`;
}

function fmtTrimPct(n: number | null | undefined, precision: 'integer' | 'float' = 'float'): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (precision === 'integer') return `${Math.round(n)}%`;
  const r = round1(n);
  return `${r}%`;
}

function fmtHeroNumber(n: number | null | undefined, precision: 'integer' | 'float' = 'float'): string | null {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  if (precision === 'integer') return String(Math.round(clamp(n, 0, 100)));
  const r = round1(clamp(n, 0, 100));
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function fmtExactPct(n: number | null | undefined, precision: 'integer' | 'float' = 'float'): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (precision === 'integer') return `${Math.round(n)}%`;
  return `${Number(n.toFixed(2))}%`;
}

function reconcileUsageSplit(
  usedVal: number,
  rawBase: number,
  rawLocal: number,
  rawRemote: number,
): { showBase: boolean; base: number; local: number; remote: number } {
  const showBase = rawBase >= 0.5;
  const base = showBase ? Math.min(rawBase, usedVal) : 0;
  const avail = Math.max(0, usedVal - base);
  const sumLR = rawLocal + rawRemote;
  let local = rawLocal;
  let remote = rawRemote;
  if (sumLR > avail && sumLR > 0) {
    const ratio = avail / sumLR;
    local = rawLocal * ratio;
    remote = rawRemote * ratio;
  } else if (sumLR > 100 - base && sumLR > 0) {
    const ratio = (100 - base) / sumLR;
    local = rawLocal * ratio;
    remote = rawRemote * ratio;
  }
  return { showBase, base, local, remote };
}

function fmtTablePct(n: number): string {
  if (n > 0 && n < 0.005) return '&lt;0.01%';
  return `${Number(n.toFixed(2))}%`;
}

function fmtMinutes(mins: number): string {
  if (!mins || mins <= 0) return '0m';
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  if (h === 0) return `${m}m`;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function fmtDurSec(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return '—';
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const rm = mins % 60;
  if (h < 24) return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? `${d}d ${rh}h` : `${d}d`;
}

function fmtRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  if (rate >= 10) return `${rate.toFixed(1)}%`;
  if (rate >= 1) return `${rate.toFixed(1)}%`;
  return `${Number(rate.toFixed(2))}%`;
}

function exact(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtUtcDate(ms: number, withHour = false, withYear = false): string {
  const dt = new Date(ms);
  const day = `${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}`;
  return (
    day +
    (withYear ? `, ${dt.getUTCFullYear()}` : '') +
    (withHour ? ` ${String(dt.getUTCHours()).padStart(2, '0')}:00` : '')
  );
}

function fmtPlanLabel(raw: string | null | undefined, rt: Runtime): string {
  if (!raw || !raw.trim()) {
    return rt === 'codex'
      ? 'Codex · 7-day quota'
      : rt === 'claude'
        ? 'Claude Code · 7-day quota'
        : 'Agy · 7-day quota';
  }
  const cleaned = raw.trim().toLowerCase();
  const known: Record<string, string> = {
    pro: 'Pro',
    promax: 'Pro Max',
    plus: 'Plus',
    team: 'Team',
    enterprise: 'Enterprise',
    free: 'Free',
    agy: 'Agy',
  };
  const label = known[cleaned] ?? raw.trim().charAt(0).toUpperCase() + raw.trim().slice(1);
  return `${label} · 7-day quota`;
}

const EMPTY_BUCKET_RT = {
  tokens: { input: 0, cachedInput: 0, uncachedInput: 0, output: 0, reasoning: 0, total: 0, turns: 0 },
  quota: {
    weeklyTotalPct: 0,
    weeklyLocalPct: 0,
    weeklyRemotePct: 0,
    fiveHourTotalPct: 0,
    fiveHourLocalPct: 0,
    fiveHourRemotePct: 0,
    endWeeklyUsedPct: null,
    endFiveHourUsedPct: null,
  },
  localActiveMinutes: 0,
  tokensPerWeeklyPct: null,
  inputPerWeeklyPct: null,
  outputPerWeeklyPct: null,
};

function bucketRt(b: UsageSeriesBucket, rt: Runtime) {
  return b[rt] ?? EMPTY_BUCKET_RT;
}

function selectedCycleOf(d: UsageAnalyticsResponse, rt: Runtime) {
  return d.selectedWeeklyCycle[rt] ?? { summary: null, points: [] };
}

function getBucket(d: UsageAnalyticsResponse, rt: Runtime): QuotaBucketTelemetry | null {
  if (rt === 'codex') return d.quota?.primary ?? null;
  if (rt === 'claude') return d.quota?.claude ?? null;
  return d.quota?.gemini ?? null;
}

function findWindow(bucket: QuotaBucketTelemetry | null, kind: '7d' | '5h'): QuotaWindowTelemetry | null {
  const wins = bucket?.windows ?? [];
  if (!wins.length) return null;
  if (kind === '7d') {
    return (
      wins.find((w) => w.windowDurationMins >= 1440 || /7d|week/i.test(w.label)) ??
      (wins.length === 1 && wins[0].windowDurationMins >= 720 ? wins[0] : null)
    );
  }
  return wins.find((w) => (w.windowDurationMins > 0 && w.windowDurationMins < 1440) || /5h|hour/i.test(w.label)) ?? null;
}

function bucketTokens(b: UsageSeriesBucket, rt: Runtime): number {
  if (rt === 'codex') return Math.max(b.codex.tokens.total, b.codex.accountTotalTokens ?? 0);
  return bucketRt(b, rt).tokens.total;
}

function bucketDrain(b: UsageSeriesBucket, rt: Runtime, win: UsageQuotaWindow) {
  const q = bucketRt(b, rt).quota;
  return win === '7d'
    ? { total: q.weeklyTotalPct, local: q.weeklyLocalPct, remote: q.weeklyRemotePct, end: q.endWeeklyUsedPct }
    : { total: q.fiveHourTotalPct, local: q.fiveHourLocalPct, remote: q.fiveHourRemotePct, end: q.endFiveHourUsedPct };
}

function scopedRuntimes(scope: UsageDeepScope): Runtime[] {
  return scope === 'all' ? PROVIDERS : [scope];
}

function resolveCycleWindowStart(summary: WeeklyLocalCycleSummary | null, win7d: QuotaWindowTelemetry | null, nowMs: number): number {
  if (summary?.resetsAtMs != null) {
    return summary.resetsAtMs - WEEK_MS;
  }
  if (win7d?.resetsAtUnix != null) {
    return win7d.resetsAtUnix * 1000 - WEEK_MS;
  }
  if (summary) return summary.startedAtMs;
  return nowMs;
}

function renderControlButtons(
  label: string,
  attr: string,
  activeValue: string,
  items: Array<[string, string, string]>,
): string {
  return `<div class="uc-control" role="group" aria-label="${esc(label)}">${items
    .map(
      ([val, text, title]) =>
        `<button type="button" data-${attr}="${esc(val)}" aria-pressed="${val === activeValue}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</button>`,
    )
    .join('')}</div>`;
}

function renderPacePanel(
  series: 'all' | Runtime,
  s: UsageViewState,
  deep = false,
): string {
  const single = series !== 'all';
  const title = deep
    ? 'Quota comparison'
    : s.paceRange === '7d'
      ? 'Weekly pace'
      : s.paceRange === '24h'
        ? 'Last 24 hours'
        : 'Weekly usage';
  const rangeCtrl = renderControlButtons('Quota chart range', 'uc-pace-range', s.paceRange, [
    ['24h', '24h', 'Last 24 hours'],
    ['7d', '7d', 'Current weekly quota period'],
    ['8w', '8w', 'Last 8 weeks'],
  ]);
  const legendLeft = single
    ? `<span class="uc-item uc-${series}"><i class="uc-stroke"></i>Quota used</span>`
    : PROVIDERS.map((rt) => `<span class="uc-item uc-${rt}"><i class="uc-stroke"></i>${NAME_BY_RT[rt]}</span>`).join('');
  const evenPace = s.paceRange === '7d' ? '<span class="uc-item"><i class="uc-dash"></i>Time elapsed</span>' : '';
  const compareCtrl =
    s.paceRange !== '8w'
      ? `<button type="button" class="uc-compare" data-uc-compare="1" aria-pressed="${s.compareLastWeek}"><span class="uc-check">${CHECK_SVG}</span>Last week</button>`
      : '<span class="uc-compare uc-static">This week so far</span>';

  const plotLabel =
    series === 'all' ? 'Quota use by provider. Use arrow keys for values.' : `${NAME_BY_RT[series]} quota use. Use arrow keys for values.`;

  return `<section class="uc-pace${deep ? ' uc-pace-deep' : ''}" data-uc-pace-panel="${series}">
    <div class="uc-row">
      <h3>${title}</h3>
      ${rangeCtrl}
    </div>
    <div class="uc-legend">
      ${legendLeft}
      ${evenPace}
      ${compareCtrl}
    </div>
    <div class="uc-plot" data-uc-plot="pace" data-uc-series="${series}" tabindex="0" role="slider" aria-label="${esc(plotLabel)}"></div>
  </section>`;
}

function buildEfficiencyTooltip(
  rt: Runtime,
  cur: TokensPerPercentMetric | null,
  allTime: TokensPerPercentMetric | null,
): string {
  const lines = [
    'Average tokens per 1% of weekly quota used on this PC.',
  ];
  if (cur?.totalPerPct != null) {
    lines.push(
      `This week · New input ${fmtTokens(cur.uncachedInputPerPct)} · Cached ${fmtTokens(cur.cachedInputPerPct)} · Output ${fmtTokens(cur.outputPerPct)}`,
    );
  } else if (allTime?.totalPerPct != null) {
    lines.push(
      `Not enough local ${NAME_BY_RT[rt]} data this week.\nAll-time average · ${fmtTokens(allTime.totalPerPct)} per 1%`,
    );
  } else {
    lines.push(`Not enough local ${NAME_BY_RT[rt]} data this week.`);
  }
  return lines.join('\n');
}

function renderSanctuaryCard(d: UsageAnalyticsResponse, s: UsageViewState, rt: Runtime): string {
  const bucket = getBucket(d, rt);
  const win7d = findWindow(bucket, '7d');
  const win5h = findWindow(bucket, '5h');
  const summary = selectedCycleOf(d, rt).summary;
  const nowMs = Date.parse(d.generatedAt) || Date.now();

  const precision: 'integer' | 'float' = win7d?.precision ?? (rt === 'codex' ? 'integer' : 'float');
  const usedPct = win7d?.usedPercent ?? summary?.globalUsedPct ?? null;
  const remPct = win7d?.remainingPercent ?? (usedPct != null ? clamp(100 - usedPct, 0, 100) : null);
  const heroNum = fmtHeroNumber(remPct, precision);

  // Forecast right-hand lines
  const resetSec =
    win7d?.secondsUntilReset ??
    (summary?.resetsAtMs != null && summary.resetsAtMs > nowMs ? Math.round((summary.resetsAtMs - nowMs) / 1000) : null);
  const resetText = resetSec != null ? `Resets in ${fmtDurSec(resetSec)}` : 'Reset time unknown';
  const resetAtHint = win7d?.resetsAt
    ? `Weekly reset · ${new Date(win7d.resetsAt).toLocaleString()}`
    : `Weekly quota · ${resetText}`;

  let subLine = '';
  let subHint = '';
  if (rt === 'gemini' && win5h) {
    const rem5 = fmtTrimPct(win5h.remainingPercent, win5h.precision ?? 'float');
    subLine = `${rem5} left · 5h quota`;
    const r5 = fmtDurSec(win5h.secondsUntilReset);
    const rateNote = win7d?.drainRatePerHour != null ? ` · 7d usage ${fmtRate(win7d.drainRatePerHour)}/h` : '';
    subHint = `5h quota resets in ${r5}${rateNote}`;
  } else if (win7d?.hoursToLimit != null && Number.isFinite(win7d.hoursToLimit) && win7d.hoursToLimit > 0) {
    const hrs = win7d.hoursToLimit;
    subLine = hrs >= 24 ? `≈ ${(hrs / 24).toFixed(1)} days at this pace` : `≈ ${Math.max(1, Math.round(hrs))}h at this pace`;
    const rateStr = win7d.drainRatePerHour != null ? `${fmtRate(win7d.drainRatePerHour)} per active hour` : 'this pace';
    subHint = `At ${rateStr}, ${fmtTrimPct(remPct, precision)} lasts about ${Math.round(hrs)} active hours.`;
  } else if ((rt === 'codex' || rt === 'claude') && win5h) {
    const rem5 = fmtTrimPct(win5h.remainingPercent, win5h.precision ?? 'float');
    subLine = `${rem5} left · 5h quota`;
    subHint = `5h quota resets in ${fmtDurSec(win5h.secondsUntilReset)}`;
  } else if (summary && summary.localActiveMinutes > 0) {
    subLine = `${fmtMinutes(summary.localActiveMinutes)} active this week`;
    subHint = 'Active time on this PC this week.';
  } else {
    subLine = 'Idle';
    subHint = 'No recent quota usage recorded.';
  }

  // Unified horizontal bar segments (reconciled once against live usage so bars, keys, and hints always agree)
  const usedVal = clamp(usedPct ?? 0, 0, 100);
  const rawLocal = Math.max(0, summary?.localUsedPct ?? win7d?.localUsedPercent ?? 0);
  const rawRemote = Math.max(0, summary?.remoteUsedPct ?? win7d?.remoteUsedPercent ?? 0);
  const rawBase = Math.max(0, summary?.baselineUsedPct ?? 0);
  const split = reconcileUsageSplit(usedVal, rawBase, rawLocal, rawRemote);

  // Integer displays reconcile rounded labels so This PC + Remote (+ Prior) matches rounded Used
  let dispBase = split.base;
  let dispLocal = split.local;
  let dispRemote = split.remote;
  if (precision === 'integer' && usedPct != null) {
    const targetInt = Math.round(usedVal);
    const bInt = split.showBase ? Math.round(split.base) : 0;
    let lInt = Math.round(split.local);
    let rInt = Math.round(split.remote);
    const diff = bInt + lInt + rInt - targetInt;
    if (diff !== 0 && split.local + split.remote > 0 && Math.abs(split.base + split.local + split.remote - usedVal) < 0.25) {
      if (lInt >= rInt && lInt - diff >= 0) lInt -= diff;
      else if (rInt - diff >= 0) rInt -= diff;
    }
    dispBase = bInt;
    dispLocal = lInt;
    dispRemote = rInt;
  }

  const barHintParts = [
    split.showBase ? `${fmtExactPct(split.base, precision)} prior` : null,
    `${fmtExactPct(split.local, precision)} on this PC`,
    `${fmtExactPct(split.remote, precision)} remote`,
  ].filter(Boolean);
  const barHint =
    usedPct != null
      ? `${NAME_BY_RT[rt]} · ${fmtExactPct(usedVal, precision)} used · ${fmtExactPct(remPct, precision)} left\n${barHintParts.join(' · ')}`
      : `${NAME_BY_RT[rt]} · Quota unavailable`;

  // Tokens per 1% of quota (current week vs last week)
  const effWeek = d.weekEfficiency?.[rt];
  const curEff = effWeek?.current ?? null;
  const prevEff = effWeek?.previous ?? null;
  const allTimeEff =
    d.efficiency[rt === 'codex' ? 'allTimeCodex' : rt === 'claude' ? 'allTimeClaude' : 'allTimeGemini']?.weekly ?? null;
  const curPerPct = curEff?.totalPerPct ?? null;
  const prevPerPct = prevEff?.totalPerPct ?? null;
  let deltaHtml = '';
  if (curPerPct != null && curPerPct > 0 && prevPerPct != null && prevPerPct > 0) {
    const delta = ((curPerPct - prevPerPct) / prevPerPct) * 100;
    const isUp = delta >= 0;
    deltaHtml = `<span class="uc-rise ${isUp ? 'uc-up' : 'uc-down'}" tabindex="0" data-uc-hint="${esc(
      `${NAME_BY_RT[rt]} · ${fmtTokens(curPerPct)} this week vs ${fmtTokens(prevPerPct)} last week (${isUp ? '+' : ''}${delta.toFixed(1)}%).`,
    )}">${isUp ? ARROW_UP_SVG : ARROW_DOWN_SVG}${isUp ? '+' : ''}${delta.toFixed(1)}%</span>`;
  }
  const effTooltip = buildEfficiencyTooltip(rt, curEff, allTimeEff);

  const planNote = fmtPlanLabel(rt === 'codex' ? (bucket?.planType ?? d.quota?.planType) : bucket?.planType, rt);
  const headroomForecast = forecastRuntimeHeadroom(bucket, undefined, nowMs, rt);
  const headroomPillHtml = renderHeadroomPill(headroomForecast);

  return `<article class="uc-panel uc-sanctuary uc-${rt}">
    <div class="uc-row uc-brand-row">
      <span class="uc-brand uc-${rt}">${ICON_BY_RT[rt]}<span>${NAME_BY_RT[rt]}</span></span>
      <span class="uc-head-note">${esc(planNote)}</span>
    </div>

    <div class="uc-row uc-quota">
      <div class="uc-hero">
        ${heroNum != null ? `<div class="uc-number">${heroNum}<small>%</small></div><span class="uc-suffix">left</span>` : '<div class="uc-number">—</div>'}
      </div>
      <div class="uc-forecast">
        <span class="uc-lead" tabindex="0" data-uc-hint="${esc(resetAtHint)}">${esc(resetText)}</span>
        <span class="uc-sub-note" tabindex="0" data-uc-hint="${esc(subHint)}">${esc(subLine)}</span>
        ${headroomPillHtml}
      </div>
    </div>

    <div class="uc-meter">
      <div class="uc-track" role="img" tabindex="0" data-uc-hint="${esc(barHint)}" aria-label="${esc(barHint)}">
        ${split.base > 0 ? `<span class="uc-seg-base" style="width:${split.base.toFixed(2)}%"></span>` : ''}
        ${split.local > 0 ? `<span class="uc-seg-local" style="width:${split.local.toFixed(2)}%"></span>` : ''}
        ${split.remote > 0 ? `<span class="uc-seg-remote" style="width:${split.remote.toFixed(2)}%"></span>` : ''}
      </div>
      <div class="uc-row uc-meter-keys">
        <div class="uc-group">
          <span class="uc-key uc-local">${MONITOR_SVG}This PC<b>${fmtTrimPct(dispLocal, precision)}</b></span>
          <span class="uc-key uc-remote">${CLOUD_SVG}Remote<b>${fmtTrimPct(dispRemote, precision)}</b></span>
          ${
            split.showBase
              ? `<span class="uc-key uc-base" tabindex="0" data-uc-hint="${esc(`${fmtExactPct(split.base, precision)} used before local tracking started.`)}"><i></i>Prior<b>${fmtTrimPct(dispBase, precision)}</b></span>`
              : ''
          }
        </div>
        <span class="uc-used">${usedPct != null ? `${fmtTrimPct(usedVal, precision)} used` : '—'}</span>
      </div>
    </div>

    <section class="uc-score">
      <h3 class="uc-score-title">Tokens per 1% of quota <span class="uc-help" tabindex="0" data-uc-hint="${esc(effTooltip)}">${INFO_SVG}</span></h3>
      <div class="uc-eff-metrics">
        <div class="uc-value">${fmtTokens(curPerPct)}<small>This week</small></div>
        ${deltaHtml}
        <div class="uc-old">${fmtTokens(prevPerPct)}<small>Last week</small></div>
      </div>
    </section>

    ${renderPacePanel(rt, s, false)}
  </article>`;
}

function renderSplitCard(d: UsageAnalyticsResponse, rt: Runtime): string {
  const pair = d.weekEfficiency?.[rt];
  const cur = pair?.current ?? null;
  const prev = pair?.previous ?? null;
  const total = cur?.totalPerPct ?? null;
  const uncached = cur?.uncachedInputPerPct ?? 0;
  const cached = cur?.cachedInputPerPct ?? 0;
  const output = cur?.outputPerPct ?? 0;
  const sumParts = Math.max(1, uncached + cached + output);

  const deltaStr =
    total != null && total > 0 && prev?.totalPerPct != null && prev.totalPerPct > 0
      ? (() => {
          const pct = ((total - prev.totalPerPct) / prev.totalPerPct) * 100;
          return ` · ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% vs last week`;
        })()
      : '';

  const chunks: Array<[string, string, number]> = [
    ['uc-seg-uncached', 'New input', uncached],
    ['uc-seg-cached', 'Cached', cached],
    ['uc-seg-output', 'Output', output],
  ];

  return `<section class="uc-split-card uc-${rt}">
    <div class="uc-row">
      <span class="uc-brand uc-brand-sm uc-${rt}">${ICON_BY_RT[rt]}<span>${NAME_BY_RT[rt]}</span></span>
      <span class="uc-sum">${fmtTokens(total)} this week · ${fmtTokens(prev?.totalPerPct)} last week</span>
    </div>
    ${
      total != null && total > 0
        ? `<div class="uc-track uc-track-sm">
            ${chunks
              .map(([cls, label, n]) =>
                n > 0
                  ? `<span class="${cls}" style="width:${((n / sumParts) * 100).toFixed(2)}%" tabindex="0" data-uc-hint="${esc(`${NAME_BY_RT[rt]} · ${label}: ${fmtTokens(n)} per 1% of weekly quota`)}"></span>`
                  : '',
              )
              .join('')}
          </div>
          <div class="uc-legend uc-split-legend">
            ${chunks
              .map(([cls, label, n]) => `<span class="uc-key ${cls}"><i></i>${label} <b>${fmtTokens(n)}</b></span>`)
              .join('')}
          </div>
          <div class="uc-meta">${fmtTokens(cur?.inputPerPct)} input tokens including cache${deltaStr}</div>`
        : '<div class="uc-meta">Not enough local data this week.</div>'
    }
  </section>`;
}

function renderPeriodTable(d: UsageAnalyticsResponse, s: UsageViewState): string {
  const rts = scopedRuntimes(s.deepScope);
  const win = s.quotaWindow;

  const bodyRows: string[] = [];
  for (let i = d.buckets.length - 1; i >= 0; i--) {
    const b = d.buckets[i];
    for (const rt of rts) {
      const tok = bucketTokens(b, rt);
      const t = bucketRt(b, rt).tokens;
      const q = bucketDrain(b, rt, win);
      const mins = bucketRt(b, rt).localActiveMinutes;
      const isIdle = tok <= 0 && q.total <= 0 && q.local <= 0 && q.remote <= 0 && mins <= 0 && q.end == null;
      if (isIdle) continue;
      const tracked = q.end != null || q.total > 0 || q.local > 0 || q.remote > 0;
      const periodLabel = fmtUtcDate(b.startMs, d.granularity === 'hour');
      const endHintAttr =
        q.end != null
          ? ` tabindex="0" data-uc-hint="${esc(`${NAME_BY_RT[rt]} · ${fmtTablePct(q.end)} of ${win} quota used by period end`)}"`
          : '';
      bodyRows.push(`<tr class="uc-${rt}">
        <td>${esc(periodLabel)}</td>
        <td class="uc-col-prov"><span class="uc-prov-cell">${ICON_BY_RT[rt]}${NAME_BY_RT[rt]}</span></td>
        <td${endHintAttr}>${tracked ? fmtTablePct(q.total) : '—'}</td>
        <td class="uc-local">${tracked ? fmtTablePct(q.local) : '—'}</td>
        <td class="uc-remote">${tracked ? fmtTablePct(q.remote) : '—'}</td>
        <td>${mins > 0 ? fmtMinutes(mins) : '—'}</td>
        <td>${t.total > 0 ? exact(t.uncachedInput) : '—'}</td>
        <td>${t.total > 0 ? exact(t.cachedInput) : '—'}</td>
        <td>${t.total > 0 ? exact(t.output) : '—'}</td>
        <td><strong>${tok > 0 ? exact(tok) : '—'}</strong></td>
      </tr>`);
    }
  }

  // Exact full-range totals across ALL buckets in range (never affected by omitted idle rows)
  const footRows = rts
    .map((rt) => {
      let tokSum = 0,
        uncachedSum = 0,
        cachedSum = 0,
        outSum = 0,
        localSum = 0,
        remoteSum = 0,
        totalDrain = 0,
        minsSum = 0,
        tracked = false;
      for (const b of d.buckets) {
        tokSum += bucketTokens(b, rt);
        const bt = bucketRt(b, rt);
        uncachedSum += bt.tokens.uncachedInput;
        cachedSum += bt.tokens.cachedInput;
        outSum += bt.tokens.output;
        const q = bucketDrain(b, rt, win);
        localSum += q.local;
        remoteSum += q.remote;
        totalDrain += q.total;
        minsSum += bt.localActiveMinutes;
        if (q.end != null || q.total > 0) tracked = true;
      }
      return `<tr class="uc-${rt}">
        <td>Range total</td>
        <td class="uc-col-prov"><span class="uc-prov-cell">${ICON_BY_RT[rt]}${NAME_BY_RT[rt]}</span></td>
        <td>${tracked ? fmtTablePct(totalDrain) : '—'}</td>
        <td class="uc-local">${tracked ? fmtTablePct(localSum) : '—'}</td>
        <td class="uc-remote">${tracked ? fmtTablePct(remoteSum) : '—'}</td>
        <td>${minsSum > 0 ? fmtMinutes(minsSum) : '—'}</td>
        <td>${exact(uncachedSum)}</td>
        <td>${exact(cachedSum)}</td>
        <td>${exact(outSum)}</td>
        <td><strong>${exact(tokSum)}</strong></td>
      </tr>`;
    })
    .join('');

  return `<div class="uc-table-scroll" tabindex="0" role="region" aria-label="Usage by period">
    <table class="uc-table">
      <thead>
        <tr>
          <th scope="col">Period</th>
          <th scope="col">Provider</th>
          <th scope="col">Used</th>
          <th scope="col">This PC</th>
          <th scope="col">Remote</th>
          <th scope="col">Active</th>
          <th scope="col">New input</th>
          <th scope="col">Cached input</th>
          <th scope="col">Output</th>
          <th scope="col">Total tokens</th>
        </tr>
      </thead>
      <tbody>
        ${bodyRows.length ? bodyRows.join('') : '<tr><td colspan="10" class="uc-empty-cell">No activity in this range.</td></tr>'}
      </tbody>
      <tfoot>${footRows}</tfoot>
    </table>
  </div>`;
}

function renderDeepFooter(d: UsageAnalyticsResponse, s: UsageViewState): string {
  const rts = scopedRuntimes(s.deepScope);
  const parts = rts.map((rt) => {
    const summary = selectedCycleOf(d, rt).summary;
    const bucket = getBucket(d, rt);
    const win7d = findWindow(bucket, '7d');
    const win5h = findWindow(bucket, '5h');
    const wkTok = summary?.tokens.total ?? 0;
    const wkHrs = summary ? fmtMinutes(summary.localActiveMinutes) : '0m';
    const rateStr = win7d?.drainRatePerHour != null ? `${fmtRate(win7d.drainRatePerHour)}/h drain` : null;

    const pieces = [`<b>${NAME_BY_RT[rt]}</b>`, `${fmtTokens(wkTok)} this week`, `${wkHrs} active`];
    if (rateStr) pieces.push(rateStr);

    if (rt === 'codex' && d.codexAccount) {
      const acc = d.codexAccount;
      if (acc.lifetimeTokens != null) pieces.push(`${fmtTokens(acc.lifetimeTokens)} lifetime`);
      if (acc.peakDailyTokens != null) pieces.push(`Peak day ${fmtTokens(acc.peakDailyTokens)}`);
      if (acc.currentStreakDays != null && acc.currentStreakDays > 0) pieces.push(`${acc.currentStreakDays}-day streak`);
    }
    if (rt === 'gemini' && win5h?.secondsUntilReset != null) {
      pieces.push(`5h reset in ${fmtDurSec(win5h.secondsUntilReset)}`);
    }
    return `<span>${pieces.join(' &nbsp;·&nbsp; ')}</span>`;
  });
  return `<div class="uc-foot">${parts.join('')}</div>`;
}

function renderDeepBreakdown(d: UsageAnalyticsResponse, s: UsageViewState): string {
  const rts = scopedRuntimes(s.deepScope);
  const presets =
    s.granularity === 'hour'
      ? ['12h', '24h', '48h', '7d']
      : s.granularity === 'day'
        ? ['7d', '14d', '30d', '90d', 'all']
        : ['8w', '16w', 'all'];
  const hourly = d.granularity === 'hour';
  const crossYear = new Date(d.rangeStartMs).getUTCFullYear() !== new Date(Math.max(0, d.rangeEndMs - 1)).getUTCFullYear();
  const rangeLabel =
    (d.buckets.length <= 1 && d.granularity !== 'week' ? '' : `${fmtUtcDate(d.rangeStartMs, hourly, crossYear)} – `) +
    `${fmtUtcDate(Math.max(0, d.rangeEndMs - 1), hourly, true)} UTC`;

  const hasBackfill =
    s.chartMode === 'io' &&
    rts.includes('codex') &&
    d.buckets.some((b) => bucketTokens(b, 'codex') > b.codex.tokens.total);

  const volLegend =
    s.chartMode === 'io'
      ? `<span class="uc-item"><i class="uc-dot" style="--fill:var(--uc-fresh)"></i>New input</span>
         <span class="uc-item"><i class="uc-dot" style="--fill:var(--uc-cache)"></i>Cached</span>
         <span class="uc-item"><i class="uc-dot" style="--fill:var(--uc-out)"></i>Output</span>
         ${hasBackfill ? '<span class="uc-item"><i class="uc-dot" style="--fill:var(--uc-other)"></i>Account</span>' : ''}`
      : rts
          .map(
            (rt) =>
              `<span class="uc-item"><i class="uc-dot" style="--fill:var(--${rt})"></i>${NAME_BY_RT[rt]}</span>`,
          )
          .join('');

  return `
    ${renderPacePanel('all', s, true)}

    <section class="uc-volume-section">
      <div class="uc-row uc-volume-head">
        <div>
          <h3>Token volume</h3>
          <div class="uc-meta">${esc(rangeLabel)}</div>
        </div>
        <div class="uc-group uc-volume-controls">
          <select class="uc-scope" data-uc-deep-scope="1" aria-label="Filter by provider">
            ${(
              [
                ['all', 'All providers'],
                ['codex', 'Codex'],
                ['gemini', 'Gemini'],
                ['claude', 'Claude'],
              ] as const
            )
              .map(([val, label]) => `<option value="${val}"${val === s.deepScope ? ' selected' : ''}>${label}</option>`)
              .join('')}
          </select>
          ${renderControlButtons('Group by time', 'uc-gran', s.granularity, [
            ['hour', 'Hourly', ''],
            ['day', 'Daily', ''],
            ['week', 'Weekly', ''],
          ])}
          ${renderControlButtons(
            'Time range',
            'uc-preset',
            s.preset,
            presets.map((p) => [p, p === 'all' ? 'All' : p, p === 'all' ? 'All recorded history' : '']),
          )}
          <div class="uc-nav" role="group" aria-label="Browse periods">
            <button type="button" data-uc-page="older" aria-label="Older periods"${!d.hasOlder || s.loading ? ' disabled' : ''}>←</button>
            <button type="button" data-uc-page="newer" aria-label="Newer periods"${!d.hasNewer || s.loading ? ' disabled' : ''}>→</button>
          </div>
          ${renderControlButtons('Token breakdown', 'uc-mode', s.chartMode, [
            ['total', 'Total', 'Total tokens by provider'],
            ['io', 'In / Out', 'New, cached, and output tokens'],
          ])}
          ${renderControlButtons('Quota window for table', 'uc-qwin', s.quotaWindow, [
            ['7d', '7d', '7-day quota usage'],
            ['5h', '5h', '5-hour quota usage'],
          ])}
        </div>
      </div>

      <div class="uc-legend uc-vol-legend">
        ${volLegend}
        <span class="uc-muted">${d.buckets.length} ${d.granularity}${d.buckets.length === 1 ? '' : 's'}</span>
      </div>

      <div class="uc-plot uc-bars" data-uc-plot="volume" data-uc-series="${s.deepScope}" tabindex="0" role="slider" aria-label="Token volume. Use arrow keys for values."></div>
    </section>

    <section class="uc-split-section">
      <div class="uc-split-title">
        <h3>Tokens per 1% of quota</h3>
        <span class="uc-muted">Input &amp; output this week</span>
      </div>
      <div class="uc-pair uc-split${rts.length === 1 ? ' uc-split-one' : ''}">
        ${rts.map((rt) => renderSplitCard(d, rt)).join('')}
      </div>
    </section>

    <section class="uc-table-section">
      <div class="uc-row uc-log-head">
        <h3>Period breakdown</h3>
        <span class="uc-meta">${esc(rangeLabel)} · ${s.quotaWindow} quota · Idle periods hidden</span>
      </div>
      ${renderPeriodTable(d, s)}
    </section>

    ${renderDeepFooter(d, s)}
  `;
}

function renderHeader(d: UsageAnalyticsResponse, s: UsageViewState): string {
  const pills = PROVIDERS.map((rt) => {
    const ma = d.machineActivity?.[rt];
    const isActive = !!ma?.active;
    const detail = ma
      ? `${NAME_BY_RT[rt]} · This PC ${isActive ? 'active' : 'idle'} · ${ma.swarmWorkers} worker${ma.swarmWorkers === 1 ? '' : 's'} · ${ma.externalSessions} external session${ma.externalSessions === 1 ? '' : 's'}`
      : `${NAME_BY_RT[rt]} · Local activity unknown`;
    return `<span class="uc-activity-pill" tabindex="0" data-uc-hint="${esc(detail)}"><i class="uc-light${isActive ? ' uc-on' : ''}"></i>${NAME_BY_RT[rt]}</span>`;
  }).join('');

  return `<header class="uc-header">
    <div class="uc-header-left">
      <h2 class="uc-title">Usage &amp; Drain</h2>
      <div class="uc-activity" aria-label="Activity on this PC">${pills}</div>
    </div>
    <button type="button" class="uc-refresh" data-usage-refresh="1" aria-label="Refresh usage and quota"${s.loading ? ' disabled' : ''}>
      <span class="uc-refresh-ic" aria-hidden="true">↻</span>
      <span>${s.loading ? 'Refreshing…' : 'Refresh'}</span>
    </button>
  </header>`;
}

export function renderUsageTabHtml(s: UsageViewState): string {
  const d = s.data;
  if (!d) {
    return `<div class="empty-box">${
      s.error
        ? `${esc(s.error)} <button type="button" class="btn btn-sm" data-usage-refresh="1">Retry</button>`
        : 'Loading usage and quota…'
    }</div>`;
  }

  return `<div class="uc-shell">
    ${renderHeader(d, s)}
    ${s.error ? `<div class="uc-error-banner" role="alert">${esc(s.error)}</div>` : ''}
    <div class="uc-pair">
      ${renderSanctuaryCard(d, s, 'codex')}
      ${renderSanctuaryCard(d, s, 'gemini')}
      ${renderSanctuaryCard(d, s, 'claude')}
    </div>
    <details class="uc-more" data-uc-more="1"${s.breakdownOpen ? ' open' : ''}>
      <summary>
        ${CHART_SVG}
        <span>Usage history</span>
        <span class="uc-hint">Compare providers and view token totals</span>
        ${CHEV_SVG}
      </summary>
      <div class="uc-deep">${s.breakdownOpen ? renderDeepBreakdown(d, s) : ''}</div>
    </details>
  </div>`;
}

// ============================================================================
// Monotone Cubic Interpolation & SVG Chart Plotting
// ============================================================================

type XY = [number, number];

function sampleMonotone(points: XY[], x: number): number {
  if (!points.length) return 0;
  if (points.length === 1 || x <= points[0][0]) return points[0][1];
  const last = points[points.length - 1];
  if (x >= last[0]) return last[1];

  let hi = 1;
  while (hi < points.length && points[hi][0] < x) hi++;
  const lo = hi - 1;
  const [x0, y0] = points[lo];
  const [x1, y1] = points[hi];
  const dx = x1 - x0;
  if (dx <= 1e-9) return y1;

  // If a sharp downward reset occurred between consecutive points, step cleanly instead of curving.
  if (y1 < y0 - 5) {
    const t = (x - x0) / dx;
    return t < 0.5 ? y0 : y1;
  }

  const slope = (j: number): number => {
    const d = points[j + 1][0] - points[j][0];
    return d > 1e-9 ? (points[j + 1][1] - points[j][1]) / d : 0;
  };
  const tangent = (j: number): number => {
    if (j <= 0) return slope(0);
    if (j >= points.length - 1) return slope(points.length - 2);
    const a = slope(j - 1);
    const b = slope(j);
    return a * b > 0 ? (2 * a * b) / (a + b) : 0;
  };

  const t = (x - x0) / dx;
  const t2 = t * t;
  const t3 = t2 * t;
  const val =
    (1 - 3 * t2 + 2 * t3) * y0 +
    (3 * t2 - 2 * t3) * y1 +
    t * (1 - t) * dx * ((1 - t) * tangent(lo) - t * tangent(hi));
  return clamp(val, Math.min(y0, y1), Math.max(y0, y1));
}

function cleanSeriesPoints(raw: XY[], enforceMonotonic = true): XY[] {
  const sorted = [...raw].sort((a, b) => a[0] - b[0]);
  const merged: XY[] = [];
  for (const [x, y] of sorted) {
    const cy = clamp(y, 0, 100);
    if (merged.length && Math.abs(x - merged[merged.length - 1][0]) < 0.02) {
      merged[merged.length - 1][1] = enforceMonotonic ? Math.max(merged[merged.length - 1][1], cy) : cy;
    } else {
      const nextY = enforceMonotonic && merged.length ? Math.max(merged[merged.length - 1][1], cy) : cy;
      merged.push([x, nextY]);
    }
  }
  return merged;
}

interface PaceSeriesModel {
  rt: Runtime;
  colorVar: string;
  /** Disjoint continuous point segments (multiple segments in 24h when a reset occurs or gaps split). */
  segments: XY[][];
  /** Flattened points (used for 8w node lookup and endpoints). */
  solidPts: XY[];
  /** Optional dotted lead-in from (0,0) when tracking started mid-cycle with baseline >= 0.5%. */
  rampFromZero: XY | null;
  /** Known reset X coordinates inside (0, 24) for 24h mode. */
  resetMarkers: number[];
  endX: number;
  endY: number | null;
  ghostPts: XY[];
  /** Slot -> cycle metadata for 8w mode so gaps and expired cycles are never mislabeled. */
  weekSlotMeta?: Map<number, { label: string; shortDate: string; isCurrent: boolean }>;
}

function splitAtDrops(pts: XY[]): XY[][] {
  if (!pts.length) return [];
  const segs: XY[][] = [];
  let cur: XY[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = cur[cur.length - 1];
    const next = pts[i];
    if (next[1] < prev[1] - 5) {
      segs.push(cur);
      cur = [next];
    } else {
      cur.push(next);
    }
  }
  if (cur.length) segs.push(cur);
  return segs;
}

function buildPaceModel(d: UsageAnalyticsResponse, rt: Runtime, range: UsagePaceRange): PaceSeriesModel {
  const nowMs = Date.parse(d.generatedAt) || Date.now();
  const bucket = getBucket(d, rt);
  const win7d = findWindow(bucket, '7d');
  const curObj = selectedCycleOf(d, rt);
  const prevObj = d.previousWeeklyCycle?.[rt] ?? null;
  const summary = curObj.summary;
  const colorVar = `var(--${rt})`;
  const liveUsed = win7d?.usedPercent ?? summary?.globalUsedPct ?? null;

  if (range === '8w') {
    const cycles = [...(d.weeklyCycles[rt] ?? [])].sort((a, b) => a.startedAtMs - b.startedAtMs);
    const activeCycle = cycles.find(
      (c) => c.isCurrent && (c.resetsAtMs == null || c.resetsAtMs >= nowMs),
    );
    let refStartMs: number;
    if (activeCycle) {
      refStartMs = activeCycle.resetsAtMs != null ? activeCycle.resetsAtMs - WEEK_MS : activeCycle.startedAtMs;
    } else if (win7d?.resetsAtUnix != null) {
      refStartMs = win7d.resetsAtUnix * 1000 - WEEK_MS;
    } else if (cycles.length) {
      const latest = cycles[cycles.length - 1];
      const latestStart = latest.resetsAtMs != null ? latest.resetsAtMs - WEEK_MS : latest.startedAtMs;
      const latestEnd = latest.resetsAtMs ?? latestStart + WEEK_MS;
      const elapsedWeeks = Math.max(1, Math.round((nowMs - latestEnd) / WEEK_MS) + 1);
      refStartMs = latestStart + elapsedWeeks * WEEK_MS;
    } else {
      refStartMs = nowMs - WEEK_MS;
    }

    const slotMap = new Map<number, { y: number; label: string; shortDate: string; isCurrent: boolean }>();
    for (const c of cycles) {
      const cStart = c.resetsAtMs != null ? c.resetsAtMs - WEEK_MS : c.startedAtMs;
      const cEnd = c.resetsAtMs ?? cStart + WEEK_MS;
      const trulyCurrent = c.isCurrent && cEnd >= nowMs;
      const weeksAgo = trulyCurrent ? 0 : Math.max(1, Math.round((refStartMs - cStart) / WEEK_MS));
      if (weeksAgo < 0 || weeksAgo > 7) continue;
      const slot = 7 - weeksAgo;
      const used = trulyCurrent && win7d ? win7d.usedPercent : c.globalUsedPct;
      slotMap.set(slot, {
        y: clamp(used, 0, 100),
        label: trulyCurrent ? `This week (${c.label})` : c.label,
        shortDate: fmtUtcDate(cStart),
        isCurrent: trulyCurrent,
      });
    }

    const sortedSlots = Array.from(slotMap.keys()).sort((a, b) => a - b);
    const pts: XY[] = sortedSlots.map((slot) => [slot, slotMap.get(slot)!.y]);
    const meta = new Map<number, { label: string; shortDate: string; isCurrent: boolean }>();
    for (const slot of sortedSlots) {
      const entry = slotMap.get(slot)!;
      meta.set(slot, { label: entry.label, shortDate: entry.shortDate, isCurrent: entry.isCurrent });
    }
    const last = pts[pts.length - 1];
    return {
      rt,
      colorVar,
      segments: pts.length ? [pts] : [],
      solidPts: pts,
      rampFromZero: null,
      resetMarkers: [],
      endX: last ? last[0] : 7,
      endY: last ? last[1] : null,
      ghostPts: [],
      weekSlotMeta: meta,
    };
  }

  const cycleStartMs = resolveCycleWindowStart(summary, win7d, nowMs);
  const cycleIsActive =
    (!summary || summary.isCurrent) &&
    (summary?.resetsAtMs == null || summary.resetsAtMs >= nowMs);
  const nowElapsedH = !cycleIsActive
    ? curObj.points.length
      ? clamp((curObj.points[curObj.points.length - 1].atMs - cycleStartMs) / HOUR_MS, 0, 168)
      : 168
    : clamp((nowMs - cycleStartMs) / HOUR_MS, 0, 168);

  if (range === '7d') {
    const capLive = cycleIsActive && liveUsed != null ? clamp(liveUsed, 0, 100) : null;
    const rawPts: XY[] = curObj.points.map((pt) => [
      clamp((pt.atMs - cycleStartMs) / HOUR_MS, 0, 168),
      capLive != null ? Math.min(clamp(pt.globalUsedPct, 0, 100), capLive) : clamp(pt.globalUsedPct, 0, 100),
    ]);
    if (capLive != null) {
      rawPts.push([nowElapsedH, capLive]);
    }
    let solidPts = cleanSeriesPoints(rawPts, true);
    if (capLive != null && solidPts.length) {
      solidPts[solidPts.length - 1] = [solidPts[solidPts.length - 1][0], capLive];
    }
    let rampFromZero: XY | null = null;
    const baseline = summary?.baselineUsedPct ?? 0;

    if (solidPts.length >= 1) {
      const first = solidPts[0];
      if (first[0] > 1 && baseline >= 0.5) {
        rampFromZero = [first[0], first[1]];
      } else if (first[0] > 0.05 && baseline < 0.5) {
        solidPts = [[0, 0], ...solidPts];
      }
    }

    // Previous week ghost curve (0..168h)
    let ghostPts: XY[] = [];
    if (prevObj?.summary && prevObj.points.length >= 2) {
      const prevStartMs = resolveCycleWindowStart(prevObj.summary, null, nowMs - WEEK_MS);
      const rawGhost: XY[] = prevObj.points.map((pt) => [
        clamp((pt.atMs - prevStartMs) / HOUR_MS, 0, 168),
        clamp(pt.globalUsedPct, 0, 100),
      ]);
      ghostPts = cleanSeriesPoints(rawGhost, true);
      if (ghostPts.length && ghostPts[0][0] > 0.05 && prevObj.summary.baselineUsedPct < 0.5) {
        ghostPts = [[0, 0], ...ghostPts];
      }
    }

    const last = solidPts[solidPts.length - 1];
    return {
      rt,
      colorVar,
      segments: solidPts.length ? [solidPts] : [],
      solidPts,
      rampFromZero,
      resetMarkers: [],
      endX: last ? last[0] : nowElapsedH,
      endY: last ? last[1] : null,
      ghostPts,
    };
  }

  // range === '24h' (X-axis 0..24 representing -24h .. Now)
  // Split explicitly at known cycle reset timestamps so sparse samples never drop midway.
  const start24Ms = nowMs - DAY_MS;
  const resetAtMs =
    summary && summary.startedAtMs > start24Ms && summary.startedAtMs <= nowMs
      ? summary.startedAtMs
      : prevObj?.summary?.resetsAtMs != null &&
          prevObj.summary.resetsAtMs > start24Ms &&
          prevObj.summary.resetsAtMs <= nowMs
        ? prevObj.summary.resetsAtMs
        : null;

  const capLive = cycleIsActive && liveUsed != null ? clamp(liveUsed, 0, 100) : null;
  const segments: XY[][] = [];
  const resetMarkers: number[] = [];

  if (resetAtMs != null) {
    const resetX = clamp((resetAtMs - start24Ms) / HOUR_MS, 0, 24);
    resetMarkers.push(resetX);

    // Pre-reset segment from prior cycle points only
    const preRaw: XY[] = [];
    let preAnchor: WeeklyAttributionPoint | null = null;
    for (const pt of prevObj?.points ?? []) {
      if (pt.atMs < start24Ms) preAnchor = pt;
      else if (pt.atMs < resetAtMs) {
        preRaw.push([clamp((pt.atMs - start24Ms) / HOUR_MS, 0, resetX), clamp(pt.globalUsedPct, 0, 100)]);
      }
    }
    if (preAnchor && (!preRaw.length || preRaw[0][0] > 0.05)) {
      preRaw.unshift([0, clamp(preAnchor.globalUsedPct, 0, 100)]);
    }
    const preClean = cleanSeriesPoints(preRaw, true);
    if (preClean.length) segments.push(preClean);

    // Post-reset segment from current cycle points starting cleanly at resetX
    const postRaw: XY[] = [];
    for (const pt of curObj.points ?? []) {
      if (pt.atMs >= resetAtMs && pt.atMs <= nowMs) {
        const y = capLive != null ? Math.min(clamp(pt.globalUsedPct, 0, 100), capLive) : clamp(pt.globalUsedPct, 0, 100);
        postRaw.push([clamp((pt.atMs - start24Ms) / HOUR_MS, resetX, 24), y]);
      }
    }
    if (capLive != null) postRaw.push([24, capLive]);
    let postClean = cleanSeriesPoints(postRaw, true);
    if (capLive != null && postClean.length) {
      postClean[postClean.length - 1] = [postClean[postClean.length - 1][0], capLive];
    }
    if (postClean.length && postClean[0][0] > resetX + 0.05 && (summary?.baselineUsedPct ?? 0) < 0.5) {
      postClean = [[resetX, 0], ...postClean];
    }
    if (postClean.length) segments.push(postClean);
  } else {
    const combinedPts: WeeklyAttributionPoint[] = [
      ...(prevObj?.points ?? []),
      ...(curObj.points ?? []),
    ].sort((a, b) => a.atMs - b.atMs);
    let anchorBefore: WeeklyAttributionPoint | null = null;
    const inWindow: XY[] = [];
    for (const pt of combinedPts) {
      if (pt.atMs < start24Ms) {
        anchorBefore = pt;
      } else if (pt.atMs <= nowMs) {
        const y = capLive != null ? Math.min(clamp(pt.globalUsedPct, 0, 100), capLive) : clamp(pt.globalUsedPct, 0, 100);
        inWindow.push([clamp((pt.atMs - start24Ms) / HOUR_MS, 0, 24), y]);
      }
    }
    if (anchorBefore && (!inWindow.length || inWindow[0][0] > 0.05)) {
      inWindow.unshift([0, clamp(anchorBefore.globalUsedPct, 0, 100)]);
    }
    if (capLive != null) inWindow.push([24, capLive]);
    const cleaned = cleanSeriesPoints(inWindow, false);
    for (const seg of splitAtDrops(cleaned)) {
      if (seg.length) segments.push(seg);
    }
  }

  const solidPts = segments.flat();

  // Previous week ghost over the matching relative 24h window in the prior cycle
  let ghostPts: XY[] = [];
  if (prevObj?.summary && prevObj.points.length >= 2) {
    const prevStartMs = resolveCycleWindowStart(prevObj.summary, null, nowMs - WEEK_MS);
    const prevWinEndH = nowElapsedH;
    const prevWinStartH = prevWinEndH - 24;
    const rawPrev: XY[] = prevObj.points.map((pt) => [
      (pt.atMs - prevStartMs) / HOUR_MS,
      clamp(pt.globalUsedPct, 0, 100),
    ]);
    const prevClean = cleanSeriesPoints(rawPrev, true);
    const prevFirstH = prevClean[0]?.[0] ?? Infinity;
    const prevLastH = prevClean[prevClean.length - 1]?.[0] ?? -Infinity;
    const sampled: XY[] = [];
    for (let h = 0; h <= 24; h++) {
      const targetH = prevWinStartH + h;
      if (targetH >= prevFirstH && targetH <= prevLastH) {
        sampled.push([h, sampleMonotone(prevClean, targetH)]);
      }
    }
    if (sampled.length >= 2) ghostPts = sampled;
  }

  const last = solidPts[solidPts.length - 1];
  return {
    rt,
    colorVar,
    segments,
    solidPts,
    rampFromZero: null,
    resetMarkers,
    endX: last ? last[0] : 24,
    endY: last ? last[1] : null,
    ghostPts,
  };
}

// ============================================================================
// Floating Tooltip Manager (#uc-tip)
// ============================================================================

function getOrCreateTooltip(): HTMLElement {
  let el = document.getElementById('uc-tip');
  if (!el) {
    el = document.createElement('div');
    el.id = 'uc-tip';
    el.className = 'uc-tip';
    el.setAttribute('role', 'status');
    el.hidden = true;
    document.body.appendChild(el);
  }
  return el;
}

function hideTooltip(): void {
  const el = document.getElementById('uc-tip');
  if (el) el.hidden = true;
}

function showTooltip(html: string, clientX: number, clientY: number): void {
  const el = getOrCreateTooltip();
  el.innerHTML = html;
  el.hidden = false;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const left = clamp(clientX + 16 + w < window.innerWidth ? clientX + 16 : clientX - w - 16, 8, Math.max(8, window.innerWidth - w - 8));
  const top = clamp(clientY - h / 2, 8, Math.max(8, window.innerHeight - h - 8));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function tipRow(label: string, value: string, colorVar = ''): string {
  return `<div class="uc-tip-row"><span class="uc-item">${colorVar ? `<i class="uc-dot" style="--fill:${colorVar}"></i>` : ''}${esc(label)}</span><strong>${esc(value)}</strong></div>`;
}

// ============================================================================
// Pace & Volume SVG Renderers (Measured Pixel Geometry, Zero Distortion)
// ============================================================================

function drawPacePlot(
  el: HTMLElement,
  d: UsageAnalyticsResponse,
  s: UsageViewState,
  plotIdx: number,
  signal: AbortSignal,
): () => void {
  const seriesKey = (el.dataset.ucSeries || 'all') as 'all' | Runtime;
  const rts: Runtime[] = seriesKey === 'all' ? PROVIDERS : [seriesKey];
  const models = rts.map((rt) => buildPaceModel(d, rt, s.paceRange));
  const isCycle = s.paceRange === '7d';
  const isWeekly = s.paceRange === '8w';

  // For 8w mode, slots are real week offsets (0 = 7w ago ... 7 = current week) so gaps are never mislabeled.
  let startX = 0;
  let end = isCycle ? 168 : 24;
  if (isWeekly) {
    const allSlots = models.flatMap((m) => m.solidPts.map((p) => p[0]));
    if (allSlots.length) {
      startX = Math.min(...allSlots);
      const maxSlot = Math.max(...allSlots);
      // Always preserve true distance to current week (slot 7) when older weeks exist
      end = Math.max(maxSlot, startX < 7 ? 7 : maxSlot);
    } else {
      startX = 0;
      end = 7;
    }
  }

  let cursor = isCycle ? Math.round(models[0]?.endX ?? 0) : models[0]?.endX ?? end;
  let probing = false;

  const renderSvg = () => {
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (!w || !h) return;

    const left = w < 390 ? 38 : 44;
    const right = w - 16;
    const top = 14;
    const bottom = h - 26;
    const plotW = Math.max(1, right - left);
    const plotH = Math.max(1, bottom - top);
    const spanX = Math.max(0, end - startX);

    const X = (x: number) => (spanX === 0 ? left + plotW * 0.5 : left + ((x - startX) / spanX) * plotW);
    const Y = (v: number) => bottom - (clamp(v, 0, 100) / 100) * plotH;

    let svg = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">`;

    // Horizontal grid lines (0, 25, 50, 75, 100%)
    for (let j = 0; j <= 4; j++) {
      const v = j * 25;
      const y = Y(v);
      svg += `<line x1="${left}" x2="${right}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${j === 0 ? 'var(--uc-grid-base)' : 'var(--uc-grid)'}" stroke-width="1"/>`;
      svg += `<text x="${left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end">${v}%</text>`;
    }

    // X-axis ticks
    const ticks = isWeekly
      ? Array.from({ length: spanX + 1 }, (_, i) => startX + i)
      : isCycle
        ? [0, 24, 48, 72, 96, 120, 144, 168]
        : [0, 4, 8, 12, 16, 20, 24];

    ticks.forEach((tx, idx) => {
      if (w < 430 && ticks.length > 5 && idx % 2 === 1 && tx !== end) return;
      if (w < 340 && ticks.length > 4 && idx === ticks.length - 2) return;
      let caption = '';
      if (isWeekly) {
        const meta = models.map((m) => m.weekSlotMeta?.get(tx)).find(Boolean);
        if (tx === 7) caption = meta?.isCurrent ? 'Now' : 'This wk';
        else caption = spanX === 0 && meta ? meta.shortDate : `${7 - tx}w`;
      } else if (isCycle) {
        caption = tx === 0 ? 'Start' : tx === 168 ? 'Reset' : `${w < 540 ? 'D' : 'Day '}${tx / 24}`;
      } else {
        caption = tx === 24 ? 'Now' : `-${24 - tx}h`;
      }
      const anchor = spanX === 0 ? 'middle' : tx === startX ? 'start' : tx === end ? 'end' : 'middle';
      svg += `<text x="${X(tx).toFixed(1)}" y="${h - 4}" text-anchor="${anchor}">${esc(caption)}</text>`;
    });

    // Even pace diagonal in 7d mode
    if (isCycle) {
      svg += `<path d="M${left} ${bottom} L${right} ${top}" stroke="var(--uc-even)" stroke-dasharray="5 6" stroke-width="1.35"/>`;
    }

    const traceCurve = (pts: XY[], sampleSteps: boolean): string => {
      if (pts.length < 2) return '';
      if (!sampleSteps) {
        return pts.map(([px, py], i) => `${i ? 'L' : 'M'}${X(px).toFixed(2)} ${Y(py).toFixed(2)}`).join(' ');
      }
      const xStart = pts[0][0];
      const xEnd = pts[pts.length - 1][0];
      const steps = Math.max(12, Math.min(180, Math.round((xEnd - xStart) * 2)));
      const out: string[] = [];
      for (let i = 0; i <= steps; i++) {
        const sx = xStart + ((xEnd - xStart) * i) / steps;
        const sy = sampleMonotone(pts, sx);
        out.push(`${i ? 'L' : 'M'}${X(sx).toFixed(2)} ${Y(sy).toFixed(2)}`);
      }
      return out.join(' ');
    };

    // Draw 24h reset boundary markers when a cycle reset fell inside the last 24h
    const seenResets = new Set<string>();
    for (const m of models) {
      for (const rx of m.resetMarkers) {
        const key = rx.toFixed(2);
        if (seenResets.has(key)) continue;
        seenResets.add(key);
        const sx = X(rx).toFixed(1);
        svg += `<line x1="${sx}" x2="${sx}" y1="${top}" y2="${bottom}" stroke="var(--uc-even)" stroke-dasharray="3 4" stroke-width="1.15"/>`;
      }
    }

    // Draw ghost curves first (behind solid curves)
    if (s.compareLastWeek && !isWeekly) {
      for (const m of models) {
        if (m.ghostPts.length >= 2) {
          const gd = traceCurve(m.ghostPts, true);
          svg += `<path d="${gd}" fill="none" stroke="${m.colorVar}" stroke-width="1.75" opacity="0.52" stroke-linecap="round" stroke-dasharray="3 5"/>`;
        }
      }
    }

    // Draw solid curves, areas, and live endpoints
    for (const m of models) {
      if (!m.solidPts.length) continue;
      const gradId = `uc-grad-${plotIdx}-${m.rt}`;
      if (m.rampFromZero) {
        svg += `<path d="M${X(0).toFixed(2)} ${Y(0).toFixed(2)} L${X(m.rampFromZero[0]).toFixed(2)} ${Y(m.rampFromZero[1]).toFixed(2)}" fill="none" stroke="${m.colorVar}" stroke-width="1.8" stroke-dasharray="2 4" opacity="0.5"/>`;
      }

      if (isWeekly) {
        // Connect adjacent weeks with solid line + area; bridge multi-week gaps with a subtle dashed line
        svg += `<defs><linearGradient id="${gradId}" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stop-color="${m.colorVar}" stop-opacity="0.18"/>
          <stop offset="100%" stop-color="${m.colorVar}" stop-opacity="0.005"/>
        </linearGradient></defs>`;
        let run: XY[] = [];
        const flushRun = (r: XY[]) => {
          if (r.length < 2) return;
          const dRun = traceCurve(r, false);
          svg += `<path d="${dRun} L${X(r[r.length - 1][0]).toFixed(2)} ${bottom} L${X(r[0][0]).toFixed(2)} ${bottom} Z" fill="url(#${gradId})"/>`;
          svg += `<path d="${dRun}" fill="none" stroke="${m.colorVar}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`;
        };
        for (let i = 0; i < m.solidPts.length; i++) {
          const curPt = m.solidPts[i];
          if (run.length && curPt[0] - run[run.length - 1][0] > 1) {
            flushRun(run);
            const prevPt = run[run.length - 1];
            svg += `<path d="M${X(prevPt[0]).toFixed(2)} ${Y(prevPt[1]).toFixed(2)} L${X(curPt[0]).toFixed(2)} ${Y(curPt[1]).toFixed(2)}" fill="none" stroke="${m.colorVar}" stroke-width="1.6" stroke-dasharray="3 5" opacity="0.45"/>`;
            run = [curPt];
          } else {
            run.push(curPt);
          }
        }
        flushRun(run);
        for (let i = 0; i < m.solidPts.length - 1; i++) {
          const [wx, wy] = m.solidPts[i];
          svg += `<circle cx="${X(wx).toFixed(1)}" cy="${Y(wy).toFixed(1)}" r="3.2" fill="${m.colorVar}"/>`;
        }
      } else if (m.segments.length) {
        svg += `<defs><linearGradient id="${gradId}" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stop-color="${m.colorVar}" stop-opacity="0.18"/>
          <stop offset="100%" stop-color="${m.colorVar}" stop-opacity="0.005"/>
        </linearGradient></defs>`;
        for (const seg of m.segments) {
          if (seg.length >= 2) {
            const dPath = traceCurve(seg, true);
            const firstX = seg[0][0];
            const lastX = seg[seg.length - 1][0];
            svg += `<path d="${dPath} L${X(lastX).toFixed(2)} ${bottom} L${X(firstX).toFixed(2)} ${bottom} Z" fill="url(#${gradId})"/>`;
            svg += `<path d="${dPath}" fill="none" stroke="${m.colorVar}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`;
          } else if (seg.length === 1) {
            svg += `<circle cx="${X(seg[0][0]).toFixed(1)}" cy="${Y(seg[0][1]).toFixed(1)}" r="3.4" fill="${m.colorVar}"/>`;
          }
        }
      }

      // Live glowing halo dot + bold % endpoint label
      if (m.endY != null) {
        const ex = X(m.endX);
        const ey = Y(m.endY);
        svg += `<circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="9" fill="${m.colorVar}" fill-opacity="0.14"/>`;
        svg += `<circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="4.4" fill="${m.colorVar}" stroke="var(--uc-dot-ring)" stroke-width="1.7"/>`;
        if (isCycle || (isWeekly && m.solidPts.length === 1)) {
          const flipLeft = ex > right - 54;
          const lx = flipLeft ? ex - 12 : ex + 12;
          const anchor = flipLeft ? 'end' : 'start';
          const precision = m.rt === 'codex' ? 'integer' : 'float';
          svg += `<text class="uc-end" x="${lx.toFixed(1)}" y="${(ey + 4.5).toFixed(1)}" text-anchor="${anchor}" style="fill:${m.colorVar}">${fmtTrimPct(m.endY, precision)}</text>`;
        }
      }
    }

    if (models.every((m) => !m.solidPts.length)) {
      svg += `<text x="${(left + plotW / 2).toFixed(1)}" y="${(top + plotH / 2).toFixed(1)}" text-anchor="middle">No quota readings yet</text>`;
    }

    svg += '<g class="uc-probe" visibility="hidden"></g></svg>';
    el.innerHTML = svg;

    el.setAttribute('aria-valuemin', String(startX));
    el.setAttribute('aria-valuemax', String(end));
    el.setAttribute('aria-valuenow', String(clamp(Math.round(cursor), startX, end)));

    if (probing) {
      updateProbe(cursor, null);
    } else {
      const summaryText = models
        .filter((m) => m.endY != null)
        .map((m) => `${NAME_BY_RT[m.rt]} ${fmtTrimPct(m.endY, m.rt === 'codex' ? 'integer' : 'float')}`)
        .join(', ');
      if (summaryText) el.setAttribute('aria-valuetext', summaryText);
    }
  };

  const formatStamp = (x: number): string => {
    if (isWeekly) {
      for (const m of models) {
        const meta = m.weekSlotMeta?.get(Math.round(x));
        if (meta) return meta.label;
      }
      const ago = 7 - Math.round(x);
      return ago === 0 ? 'This week' : `${ago}w ago`;
    }
    if (isCycle) {
      if (x <= 0) return 'Start of cycle';
      if (x >= 168) return 'Reset (7d)';
      const dNum = Math.floor(x / 24);
      const hNum = Math.round(x % 24);
      return `${dNum}d ${hNum}h into cycle`;
    }
    return x >= 24 ? 'Now' : `${Math.round(24 - x)}h ago`;
  };

  const sampleModelAt = (m: PaceSeriesModel, x: number): number | null => {
    if (isWeekly) {
      const exactPt = m.solidPts.find((p) => Math.round(p[0]) === Math.round(x));
      return exactPt ? exactPt[1] : null;
    }
    // Check each continuous segment so sparse gaps across a reset never fabricate values
    for (const seg of m.segments) {
      if (!seg.length) continue;
      const minX = seg[0][0];
      const maxX = seg[seg.length - 1][0];
      if (seg.length === 1) {
        if (Math.abs(x - minX) <= 0.5) return seg[0][1];
      } else if (x >= minX - 0.5 && x <= maxX + 0.5) {
        return sampleMonotone(seg, clamp(x, minX, maxX));
      }
    }
    return null;
  };

  const sampleGhostAt = (pts: XY[], x: number): number | null => {
    if (!pts.length) return null;
    const minX = pts[0][0];
    const maxX = pts[pts.length - 1][0];
    if (x < minX - 0.5 || x > maxX + 0.5) return null;
    return sampleMonotone(pts, clamp(x, minX, maxX));
  };

  const updateProbe = (xRaw: number, clientY: number | null) => {
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (!w || !h) return;
    const probe = el.querySelector<SVGGElement>('.uc-probe');
    if (!probe) return;

    cursor = clamp(Math.round(xRaw), startX, end);
    probing = true;
    const left = w < 390 ? 38 : 44;
    const right = w - 16;
    const top = 14;
    const bottom = h - 26;
    const plotW = Math.max(1, right - left);
    const plotH = Math.max(1, bottom - top);
    const spanX = Math.max(0, end - startX);
    const X = (x: number) => (spanX === 0 ? left + plotW * 0.5 : left + ((x - startX) / spanX) * plotW);
    const Y = (v: number) => bottom - (clamp(v, 0, 100) / 100) * plotH;
    const sx = X(cursor);

    const stamp = formatStamp(cursor);
    let overlay = `<line x1="${sx.toFixed(1)}" y1="${top}" x2="${sx.toFixed(1)}" y2="${bottom}" stroke="var(--fg-2)" opacity="0.55" stroke-dasharray="3 3"/>`;
    let content = `<div class="uc-tip-stamp">${esc(stamp)}</div>`;
    const srParts: string[] = [stamp];

    for (const m of models) {
      const v = sampleModelAt(m, cursor);
      const precision = m.rt === 'codex' ? 'integer' : 'float';
      let valText =
        v != null
          ? fmtTrimPct(v, precision)
          : isWeekly
            ? 'No data for this week'
            : isCycle && cursor > m.endX
              ? 'Upcoming'
              : 'No reading';
      if (v == null && m.rampFromZero && cursor <= m.rampFromZero[0]) {
        const interp = (cursor / Math.max(0.1, m.rampFromZero[0])) * m.rampFromZero[1];
        valText = `~${fmtTrimPct(interp, precision)} (prior)`;
      }
      content += tipRow(NAME_BY_RT[m.rt], valText, m.colorVar);
      srParts.push(`${NAME_BY_RT[m.rt]} ${valText}`);
      if (v != null) {
        overlay += `<circle cx="${sx.toFixed(1)}" cy="${Y(v).toFixed(1)}" r="4.2" stroke="var(--fg)" stroke-width="1.5" fill="${m.colorVar}"/>`;
      }
      if (s.compareLastWeek && !isWeekly) {
        const gv = sampleGhostAt(m.ghostPts, cursor);
        const gLabel = rts.length > 1 ? `${NAME_BY_RT[m.rt]} last week` : 'Last week';
        const gVal = gv != null ? fmtTrimPct(gv, precision) : 'No prior data';
        content += tipRow(gLabel, gVal);
        srParts.push(`${gLabel} ${gVal}`);
      }
    }
    if (isCycle) {
      const evenStr = `${round1((cursor / 168) * 100)}%`;
      content += tipRow('Time elapsed', evenStr);
      srParts.push(`Time elapsed ${evenStr}`);
    }

    probe.innerHTML = overlay;
    probe.setAttribute('visibility', 'visible');
    const rect = el.getBoundingClientRect();
    showTooltip(content, rect.left + sx, clientY ?? rect.top + rect.height / 2);
    el.setAttribute('aria-valuenow', String(cursor));
    el.setAttribute('aria-valuetext', srParts.join(', '));
  };

  const clearProbe = () => {
    probing = false;
    const probe = el.querySelector<SVGGElement>('.uc-probe');
    if (probe) probe.setAttribute('visibility', 'hidden');
    hideTooltip();
  };

  const pointerToX = (ev: PointerEvent) => {
    const rect = el.getBoundingClientRect();
    const w = el.clientWidth;
    const left = w < 390 ? 38 : 44;
    const right = w - 16;
    const plotW = Math.max(1, right - left);
    const frac = clamp((ev.clientX - rect.left - left) / plotW, 0, 1);
    return startX + frac * Math.max(0, end - startX);
  };

  el.addEventListener('pointermove', (ev) => updateProbe(pointerToX(ev), ev.clientY), { signal });
  el.addEventListener('pointerdown', (ev) => updateProbe(pointerToX(ev), ev.clientY), { signal });
  el.addEventListener('focus', () => updateProbe(cursor, null), { signal });
  el.addEventListener('pointerleave', clearProbe, { signal });
  el.addEventListener('blur', clearProbe, { signal });
  el.addEventListener(
    'keydown',
    (ev) => {
      const step = isCycle ? 6 : 1;
      if (ev.key === 'Escape') {
        clearProbe();
        return;
      }
      let next = cursor;
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') next = cursor - step;
      else if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') next = cursor + step;
      else if (ev.key === 'Home') next = startX;
      else if (ev.key === 'End') next = end;
      else return;
      ev.preventDefault();
      updateProbe(next, null);
    },
    { signal },
  );

  return renderSvg;
}

function drawVolumePlot(
  el: HTMLElement,
  d: UsageAnalyticsResponse,
  s: UsageViewState,
  signal: AbortSignal,
): () => void {
  const rts = scopedRuntimes(s.deepScope);
  const buckets = d.buckets;
  const end = Math.max(0, buckets.length - 1);
  let cursor = end;
  let probing = false;

  const bucketTotal = (b: UsageSeriesBucket) => rts.reduce((sum, rt) => sum + bucketTokens(b, rt), 0);

  const renderSvg = () => {
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (!w || !h) return;

    const left = w < 390 ? 42 : 50;
    const right = w - 10;
    const top = 14;
    const bottom = h - 26;
    const plotW = Math.max(1, right - left);
    const plotH = Math.max(1, bottom - top);

    if (!buckets.length) {
      el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
        <text x="${(w / 2).toFixed(1)}" y="${(h / 2).toFixed(1)}" text-anchor="middle">No token data in this range</text>
      </svg>`;
      return;
    }

    const rawMax = Math.max(1, ...buckets.map(bucketTotal));
    const mag = 10 ** Math.max(0, Math.floor(Math.log10(rawMax)) - 1);
    const maxVal = Math.max(4, Math.ceil(rawMax / mag / 4) * mag * 4);

    const stepW = plotW / buckets.length;
    const X = (i: number) => left + (i + 0.5) * stepW;
    const Y = (v: number) => bottom - (clamp(v, 0, maxVal) / maxVal) * plotH;

    let svg = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">`;

    for (let j = 0; j <= 4; j++) {
      const val = (maxVal / 4) * j;
      const y = Y(val);
      svg += `<line x1="${left}" x2="${right}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${j === 0 ? 'var(--uc-grid-base)' : 'var(--uc-grid)'}" stroke-width="1"/>`;
      svg += `<text x="${left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end">${val > 0 ? fmtTokens(val) : '0'}</text>`;
    }

    // X ticks: use compact HH:00 on intraday hourly ticks and reserve exact width of the final tick to prevent overlap.
    const hourly = d.granularity === 'hour';
    const estWidth = (text: string) => text.length * 7.1 + 12;
    const formatTickLabel = (idx: number, prevDayKey: string | null): { text: string; dayKey: string } => {
      const ms = buckets[idx].startMs;
      const dt = new Date(ms);
      const dayKey = `${dt.getUTCFullYear()}-${dt.getUTCMonth()}-${dt.getUTCDate()}`;
      if (!hourly) return { text: fmtUtcDate(ms, false), dayKey };
      const hh = `${String(dt.getUTCHours()).padStart(2, '0')}:00`;
      const showDate = idx === 0 || (prevDayKey !== null && prevDayKey !== dayKey);
      return { text: showDate ? `${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()} ${hh}` : hh, dayKey };
    };

    const lastIdx = buckets.length - 1;
    const finalAnchor = w > 460 ? 'middle' : 'end';
    const lastDayKey = (() => {
      const dt = new Date(buckets[lastIdx].startMs);
      return `${dt.getUTCFullYear()}-${dt.getUTCMonth()}-${dt.getUTCDate()}`;
    })();
    const prevToLastDayKey =
      lastIdx > 0
        ? (() => {
            const dt = new Date(buckets[lastIdx - 1].startMs);
            return `${dt.getUTCFullYear()}-${dt.getUTCMonth()}-${dt.getUTCDate()}`;
          })()
        : null;
    const finalTickText = formatTickLabel(lastIdx, prevToLastDayKey).text;
    const finalX = X(lastIdx);
    const finalLeftEdge = finalAnchor === 'end' ? finalX - estWidth(finalTickText) : finalX - estWidth(finalTickText) / 2;

    const maxTicks = Math.max(2, Math.floor(plotW / (hourly ? 76 : 64)));
    const tickStep = Math.max(1, Math.ceil(buckets.length / maxTicks));
    let lastRightEdge = -Infinity;
    let lastShownDay: string | null = null;
    for (let i = 0; i < buckets.length; i++) {
      const isLast = i === lastIdx;
      if (i !== 0 && !isLast && i % tickStep !== 0) continue;
      const tx = X(i);
      const { text: lbl, dayKey } = formatTickLabel(i, lastShownDay);
      const lblW = estWidth(lbl);
      const anchor = w > 460 ? 'middle' : i === 0 ? 'start' : isLast ? 'end' : 'middle';
      const leftEdge = anchor === 'start' ? tx : anchor === 'end' ? tx - lblW : tx - lblW / 2;
      const rightEdge = anchor === 'start' ? tx + lblW : anchor === 'end' ? tx : tx + lblW / 2;

      if (!isLast) {
        if (leftEdge < lastRightEdge + 8) continue;
        if (lastIdx > 0 && rightEdge + 10 > finalLeftEdge) continue;
      } else if (leftEdge < lastRightEdge + 6 && buckets.length > 1) {
        // Fallback compact HH:mm if final label still tight on very narrow panes
        const dt = new Date(buckets[i].startMs);
        const compact = hourly ? `${String(dt.getUTCHours()).padStart(2, '0')}:00` : lbl;
        const compactLeft = anchor === 'end' ? tx - estWidth(compact) : tx - estWidth(compact) / 2;
        if (compactLeft >= lastRightEdge + 4) {
          svg += `<text x="${tx.toFixed(1)}" y="${h - 4}" text-anchor="${anchor}">${esc(compact)}</text>`;
        }
        continue;
      }
      svg += `<text x="${tx.toFixed(1)}" y="${h - 4}" text-anchor="${anchor}">${esc(lbl)}</text>`;
      lastRightEdge = rightEdge;
      lastShownDay = isLast ? lastDayKey : dayKey;
    }

    const bw = Math.min(54, Math.max(2, stepW * 0.62));
    const ioMode = s.chartMode === 'io';

    buckets.forEach((b, i) => {
      const cx = X(i);
      const bx = cx - bw / 2;
      let acc = 0;
      if (ioMode) {
        let fresh = 0,
          cached = 0,
          output = 0,
          other = 0;
        for (const rt of rts) {
          const tot = bucketTokens(b, rt);
          const t = bucketRt(b, rt).tokens;
          fresh += t.uncachedInput;
          cached += t.cachedInput;
          output += t.output;
          other += Math.max(0, tot - t.input - t.output);
        }
        const segs: Array<[string, number]> = [
          ['var(--uc-fresh)', fresh],
          ['var(--uc-cache)', cached],
          ['var(--uc-out)', output],
          ['var(--uc-other)', other],
        ];
        for (const [color, v] of segs) {
          if (v <= 0) continue;
          const y1 = Y(acc);
          const y2 = Y(acc + v);
          const bh = Math.max(1, y1 - y2 - 0.8);
          svg += `<rect x="${bx.toFixed(1)}" y="${y2.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="2.5" fill="${color}" opacity="0.88"/>`;
          acc += v;
        }
      } else {
        for (const rt of rts) {
          const v = bucketTokens(b, rt);
          if (v <= 0) continue;
          const y1 = Y(acc);
          const y2 = Y(acc + v);
          const bh = Math.max(1, y1 - y2 - 0.8);
          svg += `<rect x="${bx.toFixed(1)}" y="${y2.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="2.5" fill="var(--${rt})" opacity="0.86"/>`;
          acc += v;
        }
      }
    });

    svg += '<g class="uc-probe" visibility="hidden"></g></svg>';
    el.innerHTML = svg;

    el.setAttribute('aria-valuemin', '0');
    el.setAttribute('aria-valuemax', String(end));
    el.setAttribute('aria-valuenow', String(clamp(cursor, 0, end)));
    if (probing) {
      updateProbe(cursor, null);
    } else if (buckets.length) {
      const bLast = buckets[clamp(cursor, 0, end)];
      const srInit = [
        bLast.label || fmtUtcDate(bLast.startMs, d.granularity === 'hour', true),
        ...rts.map((rt) => `${NAME_BY_RT[rt]} ${fmtTokens(bucketTokens(bLast, rt))} tokens`),
      ].join(', ');
      el.setAttribute('aria-valuetext', srInit);
    }
  };

  const updateProbe = (idxRaw: number, clientY: number | null) => {
    if (!buckets.length) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (!w || !h) return;
    const probe = el.querySelector<SVGGElement>('.uc-probe');
    if (!probe) return;

    cursor = clamp(Math.round(idxRaw), 0, end);
    probing = true;
    const left = w < 390 ? 42 : 50;
    const right = w - 10;
    const top = 14;
    const bottom = h - 26;
    const stepW = Math.max(1, right - left) / buckets.length;
    const sx = left + (cursor + 0.5) * stepW;
    const b = buckets[cursor];

    probe.innerHTML = `<rect x="${(sx - stepW / 2).toFixed(1)}" y="${top}" width="${stepW.toFixed(1)}" height="${bottom - top}" fill="var(--fg)" opacity="0.06"/>
      <line x1="${sx.toFixed(1)}" y1="${top}" x2="${sx.toFixed(1)}" y2="${bottom}" stroke="var(--fg-2)" opacity="0.55" stroke-dasharray="3 3"/>`;
    probe.setAttribute('visibility', 'visible');

    const stamp = b.label || fmtUtcDate(b.startMs, d.granularity === 'hour', true);
    let content = `<div class="uc-tip-stamp">${esc(stamp)}</div>`;
    const srParts: string[] = [stamp];
    for (const rt of rts) {
      const tot = bucketTokens(b, rt);
      const t = bucketRt(b, rt).tokens;
      content += tipRow(NAME_BY_RT[rt], `${exact(tot)} tokens`, `var(--${rt})`);
      srParts.push(`${NAME_BY_RT[rt]} ${exact(tot)} tokens`);
      if (t.total > 0) {
        content += `<div class="uc-tip-sub">New input ${fmtTokens(t.uncachedInput)} · Cached ${fmtTokens(t.cachedInput)} · Output ${fmtTokens(t.output)}</div>`;
      } else if (tot > 0) {
        content += '<div class="uc-tip-sub">Total from account history</div>';
      }
    }
    const rect = el.getBoundingClientRect();
    showTooltip(content, rect.left + sx, clientY ?? rect.top + rect.height / 2);
    el.setAttribute('aria-valuenow', String(cursor));
    el.setAttribute('aria-valuetext', srParts.join(', '));
  };

  const clearProbe = () => {
    probing = false;
    const probe = el.querySelector<SVGGElement>('.uc-probe');
    if (probe) probe.setAttribute('visibility', 'hidden');
    hideTooltip();
  };

  const pointerToIndex = (ev: PointerEvent) => {
    const rect = el.getBoundingClientRect();
    const w = el.clientWidth;
    const left = w < 390 ? 42 : 50;
    const right = w - 10;
    const plotW = Math.max(1, right - left);
    const frac = clamp((ev.clientX - rect.left - left) / plotW, 0, 0.9999);
    return Math.floor(frac * buckets.length);
  };

  el.addEventListener('pointermove', (ev) => updateProbe(pointerToIndex(ev), ev.clientY), { signal });
  el.addEventListener('pointerdown', (ev) => updateProbe(pointerToIndex(ev), ev.clientY), { signal });
  el.addEventListener('focus', () => updateProbe(cursor, null), { signal });
  el.addEventListener('pointerleave', clearProbe, { signal });
  el.addEventListener('blur', clearProbe, { signal });
  el.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key === 'Escape') {
        clearProbe();
        return;
      }
      let next = cursor;
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') next = cursor - 1;
      else if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') next = cursor + 1;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = end;
      else return;
      ev.preventDefault();
      updateProbe(next, null);
    },
    { signal },
  );

  return renderSvg;
}

// ============================================================================
// Lifecycle Wiring & Cleanup
// ============================================================================

const cleanups = new WeakMap<HTMLElement, () => void>();

export function wireUsageChartInteractions(
  root: HTMLElement,
  s: UsageViewState,
  onRerender?: () => void,
): void {
  cleanups.get(root)?.();
  cleanups.delete(root);
  hideTooltip();

  if (!s.data) return;
  const d = s.data;
  const events = new AbortController();
  const { signal } = events;
  const drawers: Array<() => void> = [];

  // Wire all pace & volume plots currently mounted
  const plots = Array.from(root.querySelectorAll<HTMLElement>('.uc-plot'));
  plots.forEach((plot, idx) => {
    const kind = plot.dataset.ucPlot;
    if (kind === 'pace') {
      drawers.push(drawPacePlot(plot, d, s, idx, signal));
    } else if (kind === 'volume') {
      drawers.push(drawVolumePlot(plot, d, s, signal));
    }
  });

  // Wire <details class="uc-more"> collapsible disclosure toggle
  const detailsEl = root.querySelector<HTMLDetailsElement>('[data-uc-more]');
  if (detailsEl) {
    detailsEl.addEventListener(
      'toggle',
      () => {
        if (detailsEl.open === s.breakdownOpen) return;
        hideTooltip();
        s.breakdownOpen = detailsEl.open;
        if (onRerender) {
          onRerender();
          if (s.breakdownOpen) {
            const nextDetails = root.querySelector<HTMLElement>('[data-uc-more]');
            const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            nextDetails?.scrollIntoView({ block: 'start', behavior: reduceMotion ? 'instant' : 'smooth' });
          }
        } else if (s.breakdownOpen) {
          const deep = detailsEl.querySelector<HTMLElement>('.uc-deep');
          if (deep) {
            deep.innerHTML = renderDeepBreakdown(d, s);
            wireUsageChartInteractions(root, s);
          }
        }
      },
      { signal },
    );
  }

  // Wire floating hover/focus hints ([data-uc-hint])
  const showHint = (ev: Event) => {
    const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-uc-hint]');
    if (!target) return;
    const raw = target.dataset.ucHint;
    if (!raw) return;
    const html = raw
      .split('\n')
      .map((line, i) => `<div class="${i === 0 ? 'uc-tip-line' : 'uc-tip-sub'}">${esc(line)}</div>`)
      .join('');
    const rect = target.getBoundingClientRect();
    const pe = ev as PointerEvent;
    const x = typeof pe.clientX === 'number' && pe.clientX > 0 ? pe.clientX : rect.left + rect.width / 2;
    const y = typeof pe.clientY === 'number' && pe.clientY > 0 ? pe.clientY : rect.bottom;
    showTooltip(html, x, y);
  };

  root.addEventListener('pointerover', showHint, { signal });
  root.addEventListener('focusin', showHint, { signal });
  root.addEventListener(
    'pointerout',
    (ev) => {
      if ((ev.target as HTMLElement | null)?.closest('[data-uc-hint]')) hideTooltip();
    },
    { signal },
  );
  root.addEventListener(
    'focusout',
    (ev) => {
      if ((ev.target as HTMLElement | null)?.closest('[data-uc-hint]')) hideTooltip();
    },
    { signal },
  );
  window.addEventListener('scroll', hideTooltip, { passive: true, signal });
  window.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key === 'Escape') hideTooltip();
    },
    { signal },
  );

  const resize = new ResizeObserver(() => {
    hideTooltip();
    drawers.forEach((fn) => fn());
  });
  plots.forEach((p) => resize.observe(p));
  drawers.forEach((fn) => fn());

  cleanups.set(root, () => {
    resize.disconnect();
    events.abort();
    const tipEl = document.getElementById('uc-tip');
    if (tipEl) tipEl.remove();
  });
}
