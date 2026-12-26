import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  BoardMemberState,
  BoardMessage,
  QuotaWindowTelemetry,
  SwarmArtifact,
  SwarmGroup,
  SwarmMember,
  SwarmSnapshot,
  SwarmSummaryItem,
  SystemAttentionItem,
  UsageAnalyticsResponse,
  UsageGranularity,
  WorkerEvent,
  WorkerPreview,
  WorkerRuntime,
} from '../server/types.js';
import type { WorktreeDiffResult } from '../server/worktree-manager.js';
import {
  buildInspectorTimeline,
  formatActivityGroupLabel,
  formatOutputMeta,
  formatStepDuration,
  isFocusModeEntry,
  parseCommandEvent,
  renderChatMarkdown,
  type TimelineEntry,
} from '../sidecar-ui/inspector-timeline.js';
import {
  NeuralForceGraph,
  type NeuralEdgeSpec,
  type NeuralHoverState,
  type NeuralNodeSpec,
  type NeuralTaskTabulaSpec,
  type NeuralTeamSpec,
} from '../sidecar-ui/neural-graph.js';
import {
  buildDrawerSwarmNeuralInput,
  buildFleetMapNeuralInput,
  buildSummarySwarmNeuralInput,
  type FleetGraphNodeMeta,
} from './center-graph.js';
import {
  CLAUDE_ICON_SVG,
  CODEX_ICON_SVG,
  createInitialUsageState,
  fmtPct,
  fmtTokens,
  GEMINI_ICON_SVG,
  renderUsageTabHtml,
  wireUsageChartInteractions,
  type EfficiencyScope,
  type LocalGraphRuntime,
  type UsageChartMode,
  type UsageDeepScope,
  type UsagePaceRange,
  type UsageQuotaWindow,
} from './usage-charts.js';
import type { PortfolioSyncResult } from '../server/portfolio-sync.js';
import {
  createInitialPortfolioState,
  renderPortfolioTabHtml,
  type PortfolioFilter,
} from './portfolio-view.js';
import { renderManualTabHtml } from './manual-view.js';
import {
  clonePolicy,
  createInitialSettingsState,
  renderSettingsTabHtml,
  type PolicyApiResponse,
} from './settings-view.js';
import type { ComputeSnapshot, ComputeTarget } from '../server/compute-store.js';
import {
  cloneComputeConfig,
  createInitialResourcesState,
  renderResourcesTabHtml,
} from './resources-view.js';
import type { BudgetGuardMode, ModelTier } from '../server/types.js';

type FilterMode = 'active' | 'all' | 'attention' | 'archived';
type CenterView = 'cards' | 'graph' | 'usage' | 'portfolio' | 'resources' | 'settings' | 'manual';
type GraphLayout = 'map' | 'grid';
type DrawerTab = 'board' | 'members' | 'reports' | 'graph' | 'worker';
type MembersStatusFilter = 'all' | 'working' | 'attention' | 'high_ctx';
type GraphSidebarFeedMode = 'turns' | 'board';

interface WorkerDetailPayload {
  member: SwarmMember;
  events: WorkerEvent[];
  liveDraft: string;
  diff: WorktreeDiffResult | null;
}

interface OptionalReasoningMeta {
  headline?: string;
  paragraphs?: string[];
  eventCount?: number;
  wordCount?: number;
}

type AugmentedTimelineEntry =
  | Exclude<TimelineEntry, { type: 'reasoning' }>
  | (Extract<TimelineEntry, { type: 'reasoning' }> & OptionalReasoningMeta);

interface ResolvedReasoning {
  text: string;
  headline: string;
  paragraphs: string[];
  eventCount: number;
  wordCount: number;
}

interface GraphWorkerCacheEntry {
  key: string;
  detail: WorkerDetailPayload | null;
  fetchedAt: number;
  loading: boolean;
  error: string | null;
  reqToken: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const CONNECT_TIMEOUT_MS = 15_000;
const POLL_TIMEOUT_MS = 15_000;
const POLL_STUCK_MS = 20_000;
const ACTION_TIMEOUT_MS = 35_000;
const REPORTS_PAGE_SIZE = 50;
const GRAPH_CACHE_FRESH_WORKING_MS = 8_000;
const GRAPH_CACHE_FRESH_IDLE_MS = 25_000;

const state = {
  snapshot: null as SwarmSnapshot | null,
  etag: null as string | null,
  filter: 'active' as FilterMode,
  centerView: 'cards' as CenterView,
  graphLayout: 'map' as GraphLayout,
  ggShowKilled: false,
  ggExpandAll: false,
  ggShowTasks: true,
  search: '',
  // Fleet Map Neural Graph UI state
  fleetSearch: '',
  fleetCollapsedSwarms: new Set<string>(),
  fleetCollapsedTasks: new Set<string>(),
  fleetSelectedNode: null as string | null,
  fleetSelectedEdge: null as string | null,
  fleetSelectedTask: null as string | null,
  fleetNodeMeta: new Map<string, FleetGraphNodeMeta>(),
  fleetNodeById: new Map<string, NeuralNodeSpec>(),
  fleetEdgeById: new Map<string, NeuralEdgeSpec>(),
  fleetTaskById: new Map<string, NeuralTaskTabulaSpec>(),
  fleetDetailSig: '',
  fleetDetailTargetKey: '',
  // Drawer state
  drawerSwarmId: null as string | null,
  drawerWide: false,
  drawerTab: 'board' as DrawerTab,
  drawerChannelFilter: '',
  drawerLoadingEarlier: false,
  drawerMembersByGroup: true,
  drawerMembersShowKilled: false,
  drawerMembersStatus: 'all' as MembersStatusFilter,
  drawerCollapsedMemberGroups: new Set<string>(),
  drawerReportKind: '',
  drawerReportTag: '',
  drawerReportWorker: '',
  drawerReportLatest: true,
  drawerReportPage: 0,
  drawerWorker: null as string | null,
  drawerInspectorHideTools: false,
  inspectorCollapsedReasoning: new Set<string>(),
  inspectorExpandedReasoning: new Set<string>(),
  drawerInspectorSig: '',
  // Drawer Neural Graph + Replay state
  drawerReplayLive: true,
  drawerReplayIdx: 0,
  drawerReplayPlaying: false,
  drawerReplayTimer: null as number | null,
  drawerReplayStates: new Map<number, Record<string, BoardMemberState>>(),
  drawerReplayLoading: false,
  drawerShowKilled: false,
  drawerHideInactive: false,
  drawerExpandAll: false,
  drawerShowTasks: true,
  drawerGraphSearch: '',
  drawerCollapsedTeams: new Set<string>(),
  drawerCollapsedTasks: new Set<string>(),
  drawerSelectedNode: null as string | null,
  drawerSelectedEdge: null as string | null,
  drawerSelectedTask: null as string | null,
  drawerNodeById: new Map<string, NeuralNodeSpec>(),
  drawerEdgeById: new Map<string, NeuralEdgeSpec>(),
  drawerTaskById: new Map<string, NeuralTaskTabulaSpec>(),
  drawerTeamById: new Map<string, NeuralTeamSpec>(),
  drawerTeamIds: [] as string[],
  drawerSlicedMsgs: [] as BoardMessage[],
  drawerDetailSig: '',
  drawerDetailTargetKey: '',
  // Graph left-side overlay lazy worker detail cache
  graphWorkerCache: new Map<string, GraphWorkerCacheEntry>(),
  graphWorkerReqCounter: 0,
  graphSidebarFeedMode: 'turns' as GraphSidebarFeedMode,
  graphExpandedReasons: new Set<string>(),
  // Worker detail & poll state
  workerDetail: null as WorkerDetailPayload | null,
  usage: createInitialUsageState(),
  usageLastFetchedAt: 0,
  portfolio: createInitialPortfolioState(),
  resources: createInitialResourcesState(),
  settings: createInitialSettingsState(),
  manualRendered: false,
  polling: false,
  pollStartedAt: 0,
  connected: false,
  connecting: false,
};

const app = new App({ name: 'Command Center', version: '1.0.0' }, {});
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

let fleetGraph: NeuralForceGraph | null = null;
let drawerGraph: NeuralForceGraph | null = null;
const gridGraphs = new Map<
  string,
  {
    graph: NeuralForceGraph;
    card: HTMLElement;
    collapsedTeams: Set<string>;
    collapsedTasks: Set<string>;
    isIntersecting: boolean;
  }
>();
let gridObserver: IntersectionObserver | null = null;

function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function relTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (Number.isNaN(diffSec)) return '';
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function dotClass(status: string): string {
  if (status === 'working' || status === 'starting') return 'dot-working';
  if (status === 'needs_approval') return 'dot-approval';
  if (status === 'errored') return 'dot-error';
  if (status === 'killed') return 'dot-killed';
  return 'dot-waiting';
}

function swarmDot(s: SwarmSummaryItem): string {
  if (s.archived) return 'dot-killed';
  if (s.approvalCount > 0) return 'dot-approval';
  if (s.activeCount > 0) return 'dot-working';
  if (s.erroredCount > 0) return 'dot-error';
  if ((s.attentionCount ?? 0) > 0) return 'dot-approval';
  return 'dot-waiting';
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function fmtDurLong(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || sec < 0) return '—';
  if (sec < 60) return `${sec}s`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function fmtHoursEst(hours: number): string {
  if (hours >= 48) return `${(hours / 24).toFixed(1)}d`;
  if (hours >= 10) return `${Math.round(hours)}h`;
  return `${hours.toFixed(1)}h`;
}

function fmtDrainRate(rate: number | null | undefined, warmingUp?: boolean): string {
  if (rate === null || rate === undefined || rate <= 0) return '0%/h';
  const base = rate >= 10 ? `${rate.toFixed(0)}%/h` : rate >= 1 ? `${rate.toFixed(1)}%/h` : `${rate.toFixed(2)}%/h`;
  return warmingUp ? `~${base}` : base;
}

function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n > 0 ? `${(n / 1_000).toFixed(1)}k` : '0k';
}

function fmtCtx(used: number, max: number | null): string {
  if (max && max > 0) return `${fmtK(used)}/${fmtK(max)}`;
  return used > 0 ? fmtK(used) : '0k';
}

function channelStyle(id: string): string {
  return id === 'leads' ? 'pill-lead' : id === 'overseer' ? 'pill-overseer' : id === 'main' ? '' : 'pill-accent';
}

function telemetryBadges(counts: Pick<SwarmSummaryItem, 'artifactCount' | 'pendingProposalCount' | 'activeLockCount'>): string {
  const { artifactCount = 0, pendingProposalCount = 0, activeLockCount = 0 } = counts;
  return [
    artifactCount > 0 && `<span class="pill">${artifactCount} report${artifactCount === 1 ? '' : 's'}</span>`,
    pendingProposalCount > 0 && `<span class="pill pill-warn">${pendingProposalCount} split${pendingProposalCount === 1 ? '' : 's'}</span>`,
    activeLockCount > 0 && `<span class="pill">🔒 ${activeLockCount} lock${activeLockCount === 1 ? '' : 's'}</span>`,
  ]
    .filter(Boolean)
    .join(' ');
}

let toastTimer: number | null = null;
function showToast(msg: string): void {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.add('hidden'), 3000);
}

function extractStructured<T>(res: unknown): T | null {
  if (!res || typeof res !== 'object') return null;
  const r = res as { structuredContent?: unknown; isError?: boolean; content?: Array<{ text?: string }> };
  if (r.isError) {
    showToast(r.content?.[0]?.text || 'Action failed');
    return null;
  }
  return (r.structuredContent as T) ?? null;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: number | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) window.clearTimeout(timer);
  });
}

async function ensureConnected(): Promise<boolean> {
  if (state.connected) return true;
  if (state.connecting) return false;
  state.connecting = true;
  try {
    await withTimeout(app.connect(), CONNECT_TIMEOUT_MS, 'Host connection');
    state.connected = true;
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    return true;
  } catch (err) {
    showToast(`Connection error: ${(err as Error).message}`);
    return false;
  } finally {
    state.connecting = false;
  }
}

async function callServer<T>(
  name: string,
  args: Record<string, unknown> = {},
  opts?: { timeoutMs?: number; silent?: boolean },
): Promise<T | null> {
  try {
    const res = await withTimeout(
      app.callServerTool({ name, arguments: args }),
      opts?.timeoutMs ?? ACTION_TIMEOUT_MS,
      name,
    );
    return extractStructured<T>(res);
  } catch (err) {
    if (!opts?.silent) showToast((err as Error).message || `Failed calling ${name}`);
    return null;
  }
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`Copied ${label}`);
  } catch {
    showToast(text);
  }
}

// ============================================================================
// Concurrent Codex + Gemini Quota Monitor Panel (Top Bar)
// ============================================================================

function rtOf(rt?: WorkerRuntime): WorkerRuntime {
  return rt === 'gemini' ? 'gemini' : rt === 'claude' ? 'claude' : 'codex';
}
function rtIcon(rt: WorkerRuntime): string {
  return rt === 'gemini' ? GEMINI_ICON_SVG : rt === 'claude' ? CLAUDE_ICON_SVG : CODEX_ICON_SVG;
}
function rtLabel(rt: WorkerRuntime): string {
  return rt === 'gemini' ? 'Gemini' : rt === 'claude' ? 'Claude' : 'Codex';
}
function rtColor(rt: WorkerRuntime): string {
  return rt === 'gemini' ? 'var(--violet)' : rt === 'claude' ? 'var(--claude)' : 'var(--accent)';
}

function renderQuotaCardHtml(
  label: string,
  rt: WorkerRuntime,
  w: QuotaWindowTelemetry,
  extraPill?: string,
): string {
  const prec = w.precision ?? (rt === 'codex' ? 'integer' : 'float');
  const isErr = w.usedPercent >= 90 || w.willExceedBeforeReset;
  const isWarn = !isErr && w.usedPercent >= 70;
  const fillCol = isErr ? 'var(--err)' : isWarn ? 'var(--warn)' : rtColor(rt);
  const icon = rtIcon(rt);
  const statusPill =
    w.willExceedBeforeReset && w.hoursToLimit !== null
      ? `<span class="pill pill-err">Cap in ~${esc(fmtHoursEst(w.hoursToLimit))}</span>`
      : w.usedPercent >= 90
        ? '<span class="pill pill-err">Near cap</span>'
        : (w.drainRatePerHour ?? 0) > 0
          ? `<span class="pill pill-ok">${w.warmingUp ? 'Estimating' : 'On pace'}</span>`
          : '<span class="pill">Idle</span>';
  const rateLabel =
    w.rateSource === 'window_avg'
      ? `${fmtDrainRate(w.drainRatePerHour)} (avg)`
      : fmtDrainRate(w.drainRatePerHour, w.warmingUp);
  const resetTitle = w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : 'Reset time unknown';
  const sessTip = w.sessionStartedAt
    ? `${label} session started at ${new Date(w.sessionStartedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${fmtDurLong(w.sessionElapsedSec)} elapsed`
    : `${w.sampleCount} reading${w.sampleCount === 1 ? '' : 's'} this cycle`;
  const localBadge =
    w.localUsedPercent !== undefined && (w.localUsedPercent > 0 || (w.remoteUsedPercent ?? 0) > 0)
      ? `<span class="uc-local-chip" title="Weekly usage by device">This PC ${esc(fmtPct(w.localUsedPercent))}${(w.remoteUsedPercent ?? 0) > 0 ? ` · Remote ${esc(fmtPct(w.remoteUsedPercent))}` : ''}</span>`
      : '';

  return `
    <div class="quota-card is-${rt}${isErr ? ' is-err' : isWarn ? ' is-warn' : ''}">
      <div class="quota-card-top">
        <div class="title-row">
          <span class="rt-badge is-${rt}">${icon}<span>${esc(label)}</span></span>
          <span class="pill mono">${esc(w.label)}</span>
          ${extraPill ?? ''}
          <strong class="mono">${esc(fmtPct(w.usedPercent, prec))}</strong>
          <span class="muted text-xs">(${esc(fmtPct(w.remainingPercent, prec))} left)</span>
        </div>
        ${statusPill}
      </div>
      <div class="quota-progress-track">
        <div class="quota-progress-fill" style="width:${Math.max(w.usedPercent > 0 ? 2 : 0, Math.min(100, w.usedPercent))}%;background:${fillCol};"></div>
      </div>
      <div class="quota-stats-row mono">
        <span title="${esc(sessTip)}">Drain: <strong style="color:${isErr ? 'var(--err)' : isWarn ? 'var(--warn)' : 'var(--fg)'};">${esc(rateLabel)}</strong></span>
        ${localBadge}
        <span>ETA: ${w.hoursToLimit !== null ? `~${esc(fmtHoursEst(w.hoursToLimit))}` : '∞'}</span>
        <span title="${esc(resetTitle)}">↻ ${esc(fmtDurLong(w.secondsUntilReset))}</span>
      </div>
    </div>
  `;
}

function renderQuotaPanel(snap: SwarmSnapshot): void {
  const panel = $('quota-panel');
  if (
    state.centerView === 'usage' ||
    state.centerView === 'portfolio' ||
    state.centerView === 'resources' ||
    state.centerView === 'settings' ||
    state.centerView === 'manual'
  ) {
    // Dedicated views render their own header / quota strips without clutter.
    panel.classList.add('hidden');
    return;
  }
  const q = snap.quota;
  const cards: string[] = [];
  if (q?.buckets?.length) {
    for (const b of q.buckets) {
      for (const w of b.windows) {
        cards.push(
          renderQuotaCardHtml(
            b.limitName || 'Codex',
            'codex',
            w,
            q.planType && b.limitId === 'codex' ? `<span class="pill pill-accent">${esc(q.planType)}</span>` : '',
          ),
        );
      }
    }
  }
  if (q?.gemini?.windows?.length) {
    for (const w of q.gemini.windows) {
      cards.push(renderQuotaCardHtml('Gemini', 'gemini', w));
    }
  }
  if (q?.claude?.windows?.length) {
    for (const w of q.claude.windows) {
      cards.push(renderQuotaCardHtml('Claude', 'claude', w));
    }
  }

  if (cards.length === 0) {
    if (snap.codexConnected || snap.runtimes?.gemini?.available || snap.runtimes?.claude?.available) {
      panel.classList.remove('hidden');
      panel.innerHTML = `
        <div class="quota-panel-head">
          <div class="title-row">
            <strong style="font-size:12.5px;">Quotas</strong>
            <span class="muted text-xs">${q?.error || q?.geminiError || q?.claudeError ? esc(q.error || q.geminiError || q.claudeError || '') : 'Refresh to load current limits.'}</span>
          </div>
          <div class="card-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-center-view="usage">Usage &amp; Drain →</button>
            <button type="button" class="btn btn-sm" data-refresh-quota="1">↻ Refresh</button>
          </div>
        </div>
      `;
    } else {
      panel.classList.add('hidden');
      panel.innerHTML = '';
    }
    return;
  }

  const cEff = q?.efficiency?.codex?.weekly?.totalPerPct;
  const gEff = q?.efficiency?.gemini?.weekly?.totalPerPct;
  const clEff = q?.efficiency?.claude?.weekly?.totalPerPct;
  panel.classList.remove('hidden');
  panel.innerHTML = `
    <div class="quota-panel-head">
      <div class="title-row">
        <strong style="font-size:12.5px;">Quotas</strong>
        ${cEff ? `<span class="pill mono" title="Codex tokens per 1% of weekly quota">${CODEX_ICON_SVG} ${esc(fmtTokens(cEff))}/1%</span>` : ''}
        ${gEff ? `<span class="pill pill-gemini mono" title="Gemini tokens per 1% of weekly quota">${GEMINI_ICON_SVG} ${esc(fmtTokens(gEff))}/1%</span>` : ''}
        ${clEff ? `<span class="pill pill-claude mono" title="Claude tokens per 1% of weekly quota">${CLAUDE_ICON_SVG} ${esc(fmtTokens(clEff))}/1%</span>` : ''}
        ${q?.updatedAt ? `<span class="muted text-xs">Updated ${esc(relTime(q.updatedAt))}</span>` : ''}
      </div>
      <div class="card-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-center-view="usage">Usage &amp; Drain →</button>
        <button type="button" class="btn btn-ghost btn-sm" data-refresh-quota="1">↻ Refresh</button>
      </div>
    </div>
    <div class="quota-windows-grid">${cards.join('')}</div>
  `;
}

// ============================================================================
// Usage & Drain Analytics Data Fetching & Controls
// ============================================================================

function computeUsageQueryArgs(refresh = false): Record<string, unknown> {
  const u = state.usage;
  const args: Record<string, unknown> = {
    granularity: u.granularity,
    codex_cycle_key: u.codexCycleKey ?? undefined,
    gemini_cycle_key: u.geminiCycleKey ?? undefined,
    claude_cycle_key: u.claudeCycleKey ?? undefined,
    refresh: refresh || undefined,
  };
  if (u.startMs !== null && u.endMs !== null) {
    args.start_ms = u.startMs;
    args.end_ms = u.endMs;
  } else if (u.preset === 'all') {
    const earliest = u.data?.earliestMs;
    if (earliest) {
      args.start_ms = earliest;
      args.end_ms = Date.now();
    }
    args.limit = u.granularity === 'hour' ? 168 : u.granularity === 'day' ? 180 : 104;
  } else {
    const presetLimit: Record<string, number> = {
      '12h': 12,
      '24h': 24,
      '48h': 48,
      '7d': u.granularity === 'hour' ? 168 : 7,
      '14d': 14,
      '30d': 30,
      '90d': 90,
      '8w': 8,
      '16w': 16,
      '26w': 26,
    };
    args.limit = presetLimit[u.preset] ?? (u.granularity === 'hour' ? 24 : u.granularity === 'day' ? 14 : 8);
  }
  return args;
}

let usageRequest = 0;
async function loadUsageAnalytics(refresh = false): Promise<void> {
  const request = ++usageRequest;
  if (!state.connected) {
    const ok = await ensureConnected();
    if (!ok || request !== usageRequest) return;
  }
  state.usage.loading = true;
  state.usage.error = null;
  if (state.centerView === 'usage') renderUsageView();
  const data = await callServer<UsageAnalyticsResponse>(
    'ui_usage_analytics',
    computeUsageQueryArgs(refresh),
    { timeoutMs: 25_000, silent: !refresh },
  );
  // A newer range or reset cycle may have been selected in the meantime.
  if (request !== usageRequest) return;
  state.usage.loading = false;
  if (data) {
    state.usage.data = data;
    state.usageLastFetchedAt = Date.now();
    if (state.snapshot && data.quota) {
      state.snapshot = { ...state.snapshot, quota: data.quota };
    }
  } else {
    state.usage.error = state.usage.data ? 'Refresh failed. Showing previous data.' : 'Could not load usage data.';
  }
  if (state.centerView === 'usage') renderUsageView();
}

let portfolioRequest = 0;
function renderPortfolioView(): void {
  const el = $('portfolio-view');
  if (!el) return;
  el.innerHTML = renderPortfolioTabHtml(state.portfolio);
}

async function loadPortfolioData(refresh = false): Promise<void> {
  const request = ++portfolioRequest;
  if (!state.connected) {
    const ok = await ensureConnected();
    if (!ok || request !== portfolioRequest) return;
  }
  state.portfolio.loading = !state.portfolio.data;
  state.portfolio.refreshing = refresh;
  state.portfolio.error = null;
  if (state.centerView === 'portfolio') renderPortfolioView();

  const data = await callServer<PortfolioSyncResult>(
    'ui_portfolio',
    { refresh },
    { timeoutMs: refresh ? 35_000 : 15_000, silent: !refresh },
  );
  if (request !== portfolioRequest) return;
  state.portfolio.loading = false;
  state.portfolio.refreshing = false;
  if (data) {
    state.portfolio.data = data;
    state.portfolio.lastFetchedAt = Date.now();
    if (data.error) state.portfolio.error = data.error;
    if (data.manifest?.fronts?.length && !state.portfolio.selectedId) {
      state.portfolio.selectedId = data.manifest.fronts[0].id;
    }
    if (refresh) showToast('Portfolio HQ re-escaneado (solo lectura)');
  } else {
    state.portfolio.error = state.portfolio.data
      ? 'Falló el re-escaneo. Mostrando el último estado guardado.'
      : 'No se pudo leer Portfolio HQ.';
  }
  if (state.centerView === 'portfolio') renderPortfolioView();
}

function renderManualView(): void {
  const el = $('manual-view');
  if (!el) return;
  if (!state.manualRendered) {
    el.innerHTML = renderManualTabHtml();
    state.manualRendered = true;
  }
}

let settingsRequest = 0;
function renderSettingsView(): void {
  const el = $('settings-view');
  if (!el) return;
  el.innerHTML = renderSettingsTabHtml(state.settings);
}

async function loadSettingsData(force = false): Promise<void> {
  const request = ++settingsRequest;
  if (!state.connected) {
    const ok = await ensureConnected();
    if (!ok || request !== settingsRequest) return;
  }
  if (!force && state.settings.dirty && state.settings.draft) {
    renderSettingsView();
    return;
  }
  state.settings.loading = !state.settings.draft;
  state.settings.error = null;
  if (state.centerView === 'settings') renderSettingsView();

  const data = await callServer<PolicyApiResponse>('ui_policy', { action: 'get' }, { timeoutMs: 15_000, silent: true });
  if (request !== settingsRequest) return;
  state.settings.loading = false;
  if (data?.policy) {
    state.settings.data = data;
    state.settings.draft = clonePolicy(data.policy);
    state.settings.dirty = false;
    state.settings.lastFetchedAt = Date.now();
  } else {
    state.settings.error = 'No se pudo cargar policy.json desde el servidor MCP.';
  }
  if (state.centerView === 'settings') renderSettingsView();
}

async function saveSettingsData(action: 'save' | 'reset'): Promise<void> {
  if (!state.settings.draft && action === 'save') return;
  state.settings.saving = true;
  state.settings.error = null;
  renderSettingsView();

  const data = await callServer<PolicyApiResponse>(
    'ui_policy',
    action === 'save' ? { action: 'save', policy: state.settings.draft } : { action: 'reset' },
    { timeoutMs: 15_000 },
  );
  state.settings.saving = false;
  if (data?.policy) {
    state.settings.data = data;
    state.settings.draft = clonePolicy(data.policy);
    state.settings.dirty = false;
    state.settings.lastFetchedAt = Date.now();
    showToast(action === 'reset' ? 'Defaults restaurados en policy.json' : 'Política guardada y aplicada en vivo');
  } else {
    state.settings.error = 'No se pudieron guardar los cambios.';
  }
  renderSettingsView();
}

function updateSettingsField(path: string, value: string | number): void {
  const draft = state.settings.draft;
  if (!draft) return;
  const parts = path.split('.');
  if (path === 'defaultBudgetGuard' && (value === 'off' || value === 'warn' || value === 'enforce')) {
    draft.defaultBudgetGuard = value as BudgetGuardMode;
  } else if (parts[0] === 'bands' && parts[1]) {
    const key = parts[1] as keyof typeof draft.bands;
    const num = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(num)) {
      draft.bands[key] = Math.round(num);
      if (draft.bands.criticalThresholdPct >= draft.bands.conservationThresholdPct) {
        if (key === 'criticalThresholdPct') {
          draft.bands.conservationThresholdPct = Math.min(95, draft.bands.criticalThresholdPct + 1);
        } else {
          draft.bands.criticalThresholdPct = Math.max(1, draft.bands.conservationThresholdPct - 1);
        }
      }
    }
  } else if ((parts[0] === 'normalModels' || parts[0] === 'conservationModels') && parts.length === 4) {
    const sec = parts[0];
    const rt = parts[1] as WorkerRuntime;
    const tier = parts[2] as ModelTier;
    const field = parts[3] as 'model' | 'effort';
    if (draft[sec]?.[rt]?.[tier]) {
      draft[sec][rt][tier][field] = String(value);
    }
  } else if (parts[0] === 'crossFamilyModels' && parts.length === 3) {
    const rt = parts[1] as WorkerRuntime;
    const field = parts[2] as 'model' | 'effort';
    if (draft.crossFamilyModels?.[rt]) {
      draft.crossFamilyModels[rt][field] = String(value);
    }
  }
  state.settings.dirty = true;
  renderSettingsView();
}

let resourcesRequest = 0;
function renderResourcesView(): void {
  const el = $('resources-view');
  if (!el) return;
  el.innerHTML = renderResourcesTabHtml(state.resources);
}

async function loadResourcesData(force = false): Promise<void> {
  const request = ++resourcesRequest;
  if (!state.connected) {
    const ok = await ensureConnected();
    if (!ok || request !== resourcesRequest) return;
  }
  state.resources.loading = !state.resources.data;
  state.resources.refreshing = force && Boolean(state.resources.data);
  state.resources.error = null;
  if (state.centerView === 'resources') renderResourcesView();

  const data = await callServer<ComputeSnapshot>('ui_compute', { action: 'get' }, { timeoutMs: 15_000, silent: !force });
  if (request !== resourcesRequest) return;
  state.resources.loading = false;
  state.resources.refreshing = false;
  if (data?.config) {
    state.resources.data = data;
    if (!state.resources.dirty || !state.resources.draft) {
      state.resources.draft = cloneComputeConfig(data.config);
      state.resources.dirty = false;
    }
    state.resources.lastFetchedAt = Date.now();
    if (force) showToast('Telemetría de PC + Cloud actualizada');
  } else {
    state.resources.error = 'No se pudo cargar ui_compute desde el servidor MCP.';
  }
  if (state.centerView === 'resources') renderResourcesView();
}

async function mutateResources(
  action: 'save' | 'reset' | 'release_lease',
  leaseId?: string,
): Promise<void> {
  if (action === 'save' && !state.resources.draft) return;
  state.resources.saving = true;
  state.resources.error = null;
  renderResourcesView();

  const payload: Record<string, unknown> = { action };
  if (action === 'save') payload.config = state.resources.draft;
  if (action === 'release_lease' && leaseId) payload.lease_id = leaseId;

  const data = await callServer<ComputeSnapshot>('ui_compute', payload, { timeoutMs: 15_000 });
  state.resources.saving = false;
  if (data?.config) {
    state.resources.data = data;
    if (action !== 'release_lease' || !state.resources.dirty) {
      state.resources.draft = cloneComputeConfig(data.config);
      state.resources.dirty = false;
    }
    state.resources.lastFetchedAt = Date.now();
    showToast(
      action === 'reset'
        ? 'Asignación de cómputo restaurada a defaults'
        : action === 'release_lease'
          ? 'Lease global liberado'
          : 'compute.json guardado y aplicado en vivo',
    );
  } else {
    state.resources.error = 'No se pudo aplicar el cambio en compute.json.';
  }
  renderResourcesView();
}

function updateResourcesField(kind: 'num' | 'proj' | 'projBool', path: string, value: string | number | boolean): void {
  const draft = state.resources.draft;
  if (!draft) return;
  const parts = path.split('.');
  if (kind === 'num' && parts.length === 2) {
    const num = Number(value);
    if (!Number.isFinite(num)) return;
    if (parts[0] === 'localPc') {
      const k = parts[1] as keyof typeof draft.localPc;
      draft.localPc[k] = Math.round(num);
    } else if (parts[0] === 'cloudBudget') {
      const k = parts[1];
      if (
        k === 'promoCreditsRemainingUsd' ||
        k === 'promoCreditsBaselineSpendUsd' ||
        k === 'promoCreditsSafetyBufferUsd'
      ) {
        draft.cloudBudget[k] = Math.round(num * 100) / 100;
      } else if (
        k === 'monthlyCapUsd' ||
        k === 'hardStopUsd' ||
        k === 'warnPct' ||
        k === 'criticalPct' ||
        k === 'gcpSharedLanes' ||
        k === 'gcpBrieluLanes' ||
        k === 'gpuIdleStopMins'
      ) {
        draft.cloudBudget[k] = Math.round(num);
      }
    }
  } else if ((kind === 'proj' || kind === 'projBool') && parts.length === 2) {
    const idx = Number(parts[0]);
    const proj = draft.projects[idx];
    if (!proj) return;
    const key = parts[1];
    if (kind === 'projBool') {
      if (key === 'allowGpuL4') proj.allowGpuL4 = Boolean(value);
      else if (key === 'allowVps') proj.allowVps = Boolean(value);
      else if (key === 'cloudPaused') proj.cloudPaused = Boolean(value);
    } else if (key === 'preferredTarget') {
      proj.preferredTarget = value as ComputeTarget;
    } else if (key === 'gcpCpuPin') {
      proj.gcpCpuPin = String(value);
    } else {
      const num = Number(value);
      if (!Number.isFinite(num)) return;
      if (key === 'priority') proj.priority = Math.round(num);
      else if (key === 'gcpCpuCores') proj.gcpCpuCores = Math.round(num);
      else if (key === 'localMaxCpuPct') proj.localMaxCpuPct = Math.round(num);
      else if (key === 'localMaxRamGb') proj.localMaxRamGb = Math.round(num);
      else if (key === 'monthlyBudgetShareUsd') proj.monthlyBudgetShareUsd = Math.round(num);
    }
  }
  state.resources.dirty = true;
  renderResourcesView();
}

function captureUsageFocusSelector(root: HTMLElement): string | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  const panel = active.closest<HTMLElement>('[data-uc-pace-panel]')?.dataset.ucPacePanel;
  const prefix = panel ? `[data-uc-pace-panel="${panel}"] ` : '';
  const attrs: Array<[keyof DOMStringMap, string]> = [
    ['ucPaceRange', 'data-uc-pace-range'],
    ['ucCompare', 'data-uc-compare'],
    ['ucGran', 'data-uc-gran'],
    ['ucPreset', 'data-uc-preset'],
    ['ucPage', 'data-uc-page'],
    ['ucMode', 'data-uc-mode'],
    ['ucQwin', 'data-uc-qwin'],
    ['ucDeepScope', 'data-uc-deep-scope'],
    ['usageRefresh', 'data-usage-refresh'],
  ];
  for (const [key, attr] of attrs) {
    const val = active.dataset[key];
    if (val !== undefined) return `${prefix}[${attr}="${val}"]`;
  }
  if (active.dataset.ucPlot && active.dataset.ucSeries) {
    return `${prefix}[data-uc-plot="${active.dataset.ucPlot}"][data-uc-series="${active.dataset.ucSeries}"]`;
  }
  if (active.tagName === 'SUMMARY' && active.closest('[data-uc-more]')) {
    return '[data-uc-more] > summary';
  }
  return null;
}

function renderUsageView(): void {
  const el = $('usage-view');
  const table = el.querySelector('.uc-table-scroll') ?? el.querySelector('.uc-breakdown');
  const scroll = table ? { left: table.scrollLeft, top: table.scrollTop } : null;
  const focusSelector = captureUsageFocusSelector(el);
  el.innerHTML = renderUsageTabHtml(state.usage);
  wireUsageChartInteractions(el, state.usage, () => renderUsageView());
  if (scroll) (el.querySelector('.uc-table-scroll') ?? el.querySelector('.uc-breakdown'))?.scrollTo(scroll);
  if (focusSelector) {
    const target = el.querySelector<HTMLElement>(focusSelector);
    if (target) {
      target.focus({ preventScroll: true });
    } else {
      const panelMatch = focusSelector.match(/^\[data-uc-pace-panel="([^"]+)"\]/);
      if (panelMatch) {
        el.querySelector<HTMLElement>(`[data-uc-pace-panel="${panelMatch[1]}"] [data-uc-pace-range][aria-pressed="true"]`)?.focus({
          preventScroll: true,
        });
      }
    }
  }
}

// ============================================================================
// Defensive Reasoning Structuring Helpers (ui-upgrade-contract v1)
// ============================================================================

function truncateHeadline(raw: string, maxLen = 96): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.55) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[,:;—–-]+$/, '').trimEnd()}…`;
}

function stripInlineMd(str: string): string {
  return str
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s?/, '')
    .replace(/^[-*•]\s+/, '')
    .trim();
}

function extractReasoningHeadline(text: string): string {
  const normalized = (text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return 'Thinking…';

  // Prefer leading bold header (common in Gemini thought traces)
  const boldLead = /^\*\*([^*\n]{2,140})\*\*/.exec(normalized);
  if (boldLead) {
    const cleaned = stripInlineMd(boldLead[1]);
    if (cleaned) return truncateHeadline(cleaned, 96);
  }

  // Or leading Markdown heading
  const headingLead = /^#{1,6}\s+([^\n]+)/.exec(normalized);
  if (headingLead) {
    const cleaned = stripInlineMd(headingLead[1]);
    if (cleaned) return truncateHeadline(cleaned, 96);
  }

  // Fallback to first sentence of first non-empty line
  const firstLine = normalized.split('\n').find((l) => l.trim().length > 0) ?? normalized;
  const cleaned = stripInlineMd(firstLine);
  if (!cleaned) return 'Thinking…';
  const sentenceMatch = /^(.{12,120}?[.!?])(?:\s|$)/.exec(cleaned);
  return truncateHeadline(sentenceMatch ? sentenceMatch[1] : cleaned, 96);
}

function splitReasoningParagraphs(raw: string): string[] {
  const normalized = (raw || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const lines = normalized.split('\n');
  const rawParas: string[] = [];
  let buf: string[] = [];
  let inFence = false;

  const flush = (): void => {
    const joined = buf.join('\n').trim();
    if (joined) rawParas.push(joined);
    buf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      buf.push(line);
      continue;
    }
    if (inFence) {
      buf.push(line);
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    // Start a fresh paragraph on standalone Gemini bold section titles or ATX headings
    const isSectionHeader =
      (/^\*\*[^*\n]{2,96}\*\*\s*$/.test(trimmed) || /^#{1,6}\s+/.test(trimmed)) && buf.length > 0;
    if (isSectionHeader) {
      flush();
    }
    buf.push(line);
  }
  flush();

  // If Gemini emitted one giant single-newline wall of text without blank lines, break cleanly
  const finalParas: string[] = [];
  for (const p of rawParas) {
    if (p.length > 650 && !p.includes('```') && p.includes('\n')) {
      const subLines = p
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (subLines.length >= 2) {
        finalParas.push(...subLines);
        continue;
      }
    }
    finalParas.push(p);
  }
  return finalParas;
}

function structureReasoningFallback(rawTexts: string[]): ResolvedReasoning {
  const deduped: string[] = [];
  for (const raw of rawTexts) {
    const t = (raw || '').replace(/\r\n/g, '\n').trim();
    if (!t) continue;
    const prev = deduped[deduped.length - 1];
    if (prev) {
      if (t === prev) continue;
      if (t.startsWith(prev) && t.length >= prev.length) {
        deduped[deduped.length - 1] = t;
        continue;
      }
      if (prev.startsWith(t)) continue;
    }
    deduped.push(t);
  }

  const text = deduped.join('\n\n').trim();
  const paragraphs = splitReasoningParagraphs(text);
  const headline = extractReasoningHeadline(paragraphs[0] ?? text);
  const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;

  return {
    text,
    headline,
    paragraphs: paragraphs.length > 0 ? paragraphs : text ? [text] : [],
    eventCount: Math.max(1, rawTexts.length),
    wordCount,
  };
}

function resolveReasoningEntry(
  entry: Extract<TimelineEntry, { type: 'reasoning' }> & OptionalReasoningMeta,
): ResolvedReasoning {
  const hasHeadline = typeof entry.headline === 'string' && entry.headline.trim().length > 0;
  const hasParas = Array.isArray(entry.paragraphs) && entry.paragraphs.length > 0;
  const hasWords = typeof entry.wordCount === 'number' && Number.isFinite(entry.wordCount) && entry.wordCount >= 0;
  const eventCount =
    typeof entry.eventCount === 'number' && Number.isFinite(entry.eventCount) && entry.eventCount >= 1
      ? Math.round(entry.eventCount)
      : 1;

  if (hasHeadline && hasParas && hasWords) {
    return {
      text: entry.text,
      headline: truncateHeadline(entry.headline!.trim(), 96),
      paragraphs: entry.paragraphs!,
      eventCount,
      wordCount: Math.round(entry.wordCount!),
    };
  }

  const fb = structureReasoningFallback([entry.text]);
  return {
    text: entry.text || fb.text,
    headline: hasHeadline ? truncateHeadline(entry.headline!.trim(), 96) : fb.headline,
    paragraphs: hasParas ? entry.paragraphs! : fb.paragraphs,
    eventCount,
    wordCount: hasWords ? Math.round(entry.wordCount!) : fb.wordCount,
  };
}

function consolidateTimelineReasoning(entries: TimelineEntry[]): AugmentedTimelineEntry[] {
  const out: AugmentedTimelineEntry[] = [];
  let i = 0;
  while (i < entries.length) {
    const cur = entries[i];
    if (cur.type !== 'reasoning') {
      out.push(cur);
      i += 1;
      continue;
    }
    const run: Array<Extract<TimelineEntry, { type: 'reasoning' }> & OptionalReasoningMeta> = [
      cur as Extract<TimelineEntry, { type: 'reasoning' }> & OptionalReasoningMeta,
    ];
    let j = i + 1;
    while (j < entries.length && entries[j].type === 'reasoning') {
      run.push(entries[j] as Extract<TimelineEntry, { type: 'reasoning' }> & OptionalReasoningMeta);
      j += 1;
    }
    if (run.length === 1) {
      out.push(run[0]);
    } else {
      const merged = structureReasoningFallback(run.map((r) => r.text));
      const totalEvents = run.reduce(
        (acc, r) => acc + (typeof r.eventCount === 'number' && r.eventCount >= 1 ? r.eventCount : 1),
        0,
      );
      out.push({
        type: 'reasoning',
        id: run[0].id,
        event: run[run.length - 1].event,
        text: merged.text,
        headline: merged.headline,
        paragraphs: merged.paragraphs,
        eventCount: totalEvents,
        wordCount: merged.wordCount,
      });
    }
    i = j;
  }
  return out;
}

function stripDuplicateReasoningHeading(source: string, headline: string): string {
  const trimmed = source.replace(/\r\n/g, '\n').trim();
  const normHeadline = headline.replace(/…$/, '').trim().toLowerCase();
  if (!trimmed || !normHeadline) return trimmed;

  const nlIdx = trimmed.indexOf('\n');
  if (nlIdx < 0) return trimmed;
  const firstLine = trimmed.slice(0, nlIdx).trim();
  const rest = trimmed.slice(nlIdx + 1).trim();
  if (!rest) return trimmed;

  const isStandaloneHeading =
    /^#{1,6}\s+/.test(firstLine) || /^\*\*[^*\n]+\*\*:?$/.test(firstLine);
  if (!isStandaloneHeading) return trimmed;

  const plainFirst = stripInlineMd(firstLine).replace(/:$/, '').trim().toLowerCase();
  if (plainFirst === normHeadline || plainFirst.startsWith(normHeadline)) {
    return rest;
  }
  return trimmed;
}

function reasoningMarkdownSource(resolved: ResolvedReasoning): string {
  const base =
    resolved.text.includes('```') || /\n\|?[\s:-]+\|[\s:-]+/.test(resolved.text)
      ? resolved.text
      : resolved.paragraphs.length > 0
        ? resolved.paragraphs.join('\n\n')
        : resolved.text;
  return stripDuplicateReasoningHeading(base, resolved.headline);
}

function syncGraphHudClearance(stageEl: HTMLElement | null): void {
  if (!stageEl) return;
  const hud = stageEl.querySelector<HTMLElement>('.ng-hud-top');
  if (!hud) return;
  const h = hud.offsetHeight;
  if (h <= 0) return;
  const topPx = Math.max(54, Math.ceil(hud.offsetTop + h + 8));
  stageEl.style.setProperty('--ng-detail-top', `${topPx}px`);
}

function observeGraphHudClearance(stageEl: HTMLElement): void {
  syncGraphHudClearance(stageEl);
  if (typeof ResizeObserver === 'undefined') return;
  const hud = stageEl.querySelector<HTMLElement>('.ng-hud-top');
  if (!hud) return;
  const ro = new ResizeObserver(() => syncGraphHudClearance(stageEl));
  ro.observe(hud);
}

// ============================================================================
// Graph Left-Side Chat Overlay Sidebar (Shared Cache + Renderers)
// ============================================================================

function getGraphWorkerCache(swarmId: string, worker: string): GraphWorkerCacheEntry | null {
  return state.graphWorkerCache.get(`${swarmId}::${worker}`) ?? null;
}

function cacheGraphWorkerDetail(swarmId: string, worker: string, detail: WorkerDetailPayload): void {
  const key = `${swarmId}::${worker}`;
  const reqToken = ++state.graphWorkerReqCounter;
  state.graphWorkerCache.set(key, {
    key,
    detail,
    fetchedAt: Date.now(),
    loading: false,
    error: null,
    reqToken,
  });
}

function ensureGraphWorkerDetail(
  swarmId: string,
  worker: string,
  target: 'fleet' | 'drawer',
  isWorking: boolean,
  force = false,
): void {
  const key = `${swarmId}::${worker}`;
  const existing = state.graphWorkerCache.get(key);
  const ttl =
    existing?.error && !existing.detail
      ? GRAPH_CACHE_FRESH_IDLE_MS
      : isWorking
        ? GRAPH_CACHE_FRESH_WORKING_MS
        : GRAPH_CACHE_FRESH_IDLE_MS;
  if (!force && existing) {
    if (existing.loading) return;
    if ((existing.detail || existing.error) && Date.now() - existing.fetchedAt < ttl) return;
  }

  const reqToken = ++state.graphWorkerReqCounter;
  state.graphWorkerCache.set(key, {
    key,
    detail: existing?.detail ?? null,
    fetchedAt: existing?.fetchedAt ?? 0,
    loading: true,
    error: null,
    reqToken,
  });

  void callServer<WorkerDetailPayload>(
    'ui_worker_detail',
    { swarm_id: swarmId, worker, event_limit: 60 },
    { timeoutMs: 15_000, silent: true },
  ).then((detail) => {
    const latest = state.graphWorkerCache.get(key);
    // Ignore stale response if a newer request for this same worker was already issued
    if (latest && latest.reqToken > reqToken) return;

    state.graphWorkerCache.set(key, {
      key,
      detail: detail ?? latest?.detail ?? null,
      fetchedAt: Date.now(),
      loading: false,
      error: detail ? null : 'Could not load turn history.',
      reqToken,
    });

    // Race-condition guard: only update visible sidebar if this agent is still selected
    if (target === 'fleet') {
      if (state.centerView === 'graph' && state.graphLayout === 'map' && state.fleetSelectedNode === key) {
        renderFleetGraphDetail();
      }
    } else if (
      state.drawerSwarmId === swarmId &&
      state.drawerTab === 'graph' &&
      state.drawerSelectedNode === worker
    ) {
      renderDrawerGraphDetail(state.snapshot?.swarm ?? null);
    }
  });
}

function patchDetailSidebar(
  det: HTMLElement,
  targetKey: string,
  sig: string,
  html: string,
  opts: { isFleet: boolean; autoScrollBottom: boolean },
): void {
  const prevTargetKey = opts.isFleet ? state.fleetDetailTargetKey : state.drawerDetailTargetKey;
  const prevSig = opts.isFleet ? state.fleetDetailSig : state.drawerDetailSig;
  const wasHidden = det.classList.contains('hidden');
  det.classList.remove('hidden');

  if (!wasHidden && prevTargetKey === targetKey && prevSig === sig && det.childElementCount > 0) {
    return;
  }

  const prevChat = det.querySelector<HTMLElement>('.ng-detail-chat');
  const prevScrollTop = prevChat?.scrollTop ?? 0;
  const wasNearBottom = prevChat
    ? prevChat.scrollHeight - prevChat.scrollTop - prevChat.clientHeight < 44
    : true;
  const targetChanged = wasHidden || prevTargetKey !== targetKey;

  det.innerHTML = html;
  if (opts.isFleet) {
    state.fleetDetailTargetKey = targetKey;
    state.fleetDetailSig = sig;
  } else {
    state.drawerDetailTargetKey = targetKey;
    state.drawerDetailSig = sig;
  }

  const nextChat = det.querySelector<HTMLElement>('.ng-detail-chat');
  if (!nextChat) return;
  if (opts.autoScrollBottom && (targetChanged || wasNearBottom)) {
    nextChat.scrollTop = nextChat.scrollHeight;
  } else if (targetChanged) {
    nextChat.scrollTop = 0;
  } else {
    nextChat.scrollTop = prevScrollTop;
  }
}

function renderGraphActivityChipHtml(
  entry: Extract<AugmentedTimelineEntry, { type: 'activity_group' | 'step' }>,
): string {
  if (entry.type === 'activity_group') {
    const label = formatActivityGroupLabel(entry.counts);
    const dur = formatStepDuration(entry.durationSec);
    const failed = entry.counts.failed > 0;
    const rows = entry.events
      .slice(-8)
      .map((ev) => {
        if (ev.kind === 'command') {
          const p = parseCommandEvent(ev.summary, ev.status);
          return `<div class="ng-activity-line"><span class="ng-activity-cmd" title="${esc(p.rawCommand)}">$ ${esc(p.displayCommand)}</span>${p.exitCode !== null ? `<span class="ic-exit ${p.failed ? 'is-fail' : 'is-ok'}">${p.exitCode}</span>` : ''}</div>`;
        }
        if (ev.kind === 'file_change') {
          const paths = (ev.files ?? []).map((f) => f.path.split(/[\\/]/).pop() || f.path);
          return `<div class="ng-activity-line"><span class="ng-activity-cmd">✎ ${esc(paths.slice(0, 3).join(', ') || ev.summary)}</span></div>`;
        }
        return `<div class="ng-activity-line"><span class="ng-activity-cmd">⚙ ${esc(ev.summary)}</span></div>`;
      })
      .join('');
    return `
      <details class="ng-activity-chip${failed ? ' is-fail' : ''}">
        <summary class="ng-activity-chip-sum" title="${esc(entry.preview.join(' · ') || label)}">
          <span class="ng-activity-chip-label">${esc(label)}</span>
          ${failed ? `<span class="ic-exit is-fail">${entry.counts.failed} err</span>` : ''}
          <span class="muted mono text-xs" style="flex:none;">${dur ? `${esc(dur)} · ` : ''}${esc(relTime(entry.endTime))}</span>
        </summary>
        <div class="ng-activity-chip-body">${rows}${entry.events.length > 8 ? `<div class="muted text-xs">+${entry.events.length - 8} earlier steps</div>` : ''}</div>
      </details>`;
  }

  const ev = entry.event;
  if (ev.kind === 'command') {
    const p = parseCommandEvent(ev.summary, ev.status);
    return `
      <details class="ng-activity-chip${p.failed ? ' is-fail' : ''}">
        <summary class="ng-activity-chip-sum" title="${esc(p.rawCommand)}">
          <span class="ng-activity-chip-label mono">Ran ${esc(p.displayCommand)}</span>
          ${p.exitCode !== null ? `<span class="ic-exit ${p.failed ? 'is-fail' : 'is-ok'}">${p.exitCode}</span>` : ''}
          <span class="muted mono text-xs" style="flex:none;">${esc(relTime(ev.time))}</span>
        </summary>
        ${ev.detail ? `<div class="ng-activity-chip-body"><pre class="event-detail" style="margin:0;max-height:140px;">${esc(ev.detail.slice(0, 1200))}</pre></div>` : ''}
      </details>`;
  }
  if (ev.kind === 'file_change') {
    const files = ev.files ?? [];
    const names = files.map((f) => f.path.split(/[\\/]/).pop() || f.path);
    return `
      <details class="ng-activity-chip">
        <summary class="ng-activity-chip-sum">
          <span class="ng-activity-chip-label">Edited ${files.length || 1} file${files.length === 1 ? '' : 's'}${names.length ? ` · ${esc(names.slice(0, 2).join(', '))}` : ''}</span>
          <span class="muted mono text-xs" style="flex:none;">${esc(relTime(ev.time))}</span>
        </summary>
        ${files.length ? `<div class="ng-activity-chip-body">${files.map((f) => `<div class="ng-activity-cmd">${esc(f.path)}</div>`).join('')}</div>` : ''}
      </details>`;
  }
  const failed = (ev.status || '').toLowerCase() === 'failed';
  return `
    <details class="ng-activity-chip${failed ? ' is-fail' : ''}">
      <summary class="ng-activity-chip-sum">
        <span class="ng-activity-chip-label mono">${esc(ev.summary)}</span>
        ${failed ? '<span class="ic-exit is-fail">err</span>' : ''}
        <span class="muted mono text-xs" style="flex:none;">${esc(relTime(ev.time))}</span>
      </summary>
      ${ev.detail ? `<div class="ng-activity-chip-body"><pre class="event-detail" style="margin:0;max-height:140px;">${esc(ev.detail.slice(0, 1200))}</pre></div>` : ''}
    </details>`;
}

function renderGraphReasoningBubbleHtml(
  entry: Extract<AugmentedTimelineEntry, { type: 'reasoning' }>,
  scopePrefix: string,
): string {
  const resolved = resolveReasoningEntry(entry);
  const key = `${scopePrefix}:${entry.id}`;
  const isOpen = state.graphExpandedReasons.has(key);
  const statLabel = `${resolved.paragraphs.length}p · ${resolved.wordCount}w`;
  return `
    <details class="ng-chat-reason" data-graph-reason-id="${esc(key)}"${isOpen ? ' open' : ''}>
      <summary class="ng-chat-reason-head" data-toggle-graph-reason="${esc(key)}" title="${esc(resolved.headline)}">
        <span class="cc-tag-reason">Reasoning</span>
        <span class="ng-chat-reason-title">${esc(resolved.headline)}</span>
        <span class="cc-reasoning-meta">
          <span class="cc-reasoning-stat">${esc(statLabel)}</span>
          <span>${esc(relTime(entry.event.time))}</span>
        </span>
      </summary>
      <div class="ng-chat-reason-body">
        <div class="cc-md">${renderChatMarkdown(reasoningMarkdownSource(resolved), { copyButtons: false })}</div>
      </div>
    </details>`;
}

function renderGraphBoardMessagesHtml(
  msgs: BoardMessage[],
  groupMap: Map<string, SwarmGroup>,
  opts?: { showSeqJump?: boolean; emptyText?: string },
): string {
  if (msgs.length === 0) {
    return `<div class="ng-detail-empty">${esc(opts?.emptyText ?? 'No board messages yet.')}</div>`;
  }
  return msgs
    .map((m) => {
      const isCoord = m.agent === 'coordinator';
      const grpCol = m.channel ? groupMap.get(m.channel)?.color || 'var(--accent)' : 'var(--accent)';
      const seqEl = opts?.showSeqJump
        ? `<button type="button" class="seq-ref" data-open-board-seq="${m.seq}" title="View post on board">#${m.seq}</button>`
        : `<span class="mono muted">#${m.seq}</span>`;
      const recips = [
        ...(m.all ? ['@all'] : []),
        ...(m.groupMentions ?? []).map((g) => `@#${g}`),
        ...(m.mentions ?? []).map((x) => `@${x}`),
      ];
      return `
        <div class="ng-chat-bubble ${isCoord ? 'is-coord' : 'is-post'}" style="--bubble-col:${esc(grpCol)};">
          <div class="ng-chat-head">
            <span class="title-row" style="gap:5px;">
              <strong>@${esc(m.agent)}</strong>
              ${m.channel && m.channel !== 'main' ? `<span class="pill ${channelStyle(m.channel)}">#${esc(m.channel)}</span>` : ''}
              ${recips.length ? `<span class="muted text-xs">→ ${esc(recips.slice(0, 3).join(' '))}${recips.length > 3 ? ` +${recips.length - 3}` : ''}</span>` : ''}
            </span>
            <span class="title-row" style="gap:5px;">${seqEl}<span class="muted text-xs">${esc(relTime(m.time))}</span></span>
          </div>
          <div class="cc-md">${renderChatMarkdown(m.text, { copyButtons: false })}</div>
        </div>`;
    })
    .join('');
}

function renderGraphChatTurnsHtml(opts: {
  workerName: string;
  swarmId: string;
  cache: GraphWorkerCacheEntry | null;
  fallbackBoardMsgs: BoardMessage[];
  groupMap: Map<string, SwarmGroup>;
  scopePrefix: string;
  showSeqJump: boolean;
}): string {
  const { workerName, swarmId, cache, fallbackBoardMsgs, groupMap, scopePrefix, showSeqJump } = opts;
  const detail = cache?.detail ?? null;
  const loading = Boolean(cache?.loading);
  const error = cache?.error ?? null;

  if (!detail && loading) {
    return (
      `<div class="ng-chat-loading"><span class="status-dot dot-working"></span><span>Loading turns for @${esc(workerName)}…</span></div>` +
      (fallbackBoardMsgs.length > 0
        ? renderGraphBoardMessagesHtml(fallbackBoardMsgs, groupMap, { showSeqJump })
        : '')
    );
  }

  if (!detail && error) {
    return (
      `<div class="ng-chat-loading" style="justify-content:space-between;">
        <span>${esc(error)}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-retry-graph-worker="${esc(`${swarmId}::${workerName}`)}">Retry</button>
      </div>` +
      (fallbackBoardMsgs.length > 0
        ? renderGraphBoardMessagesHtml(fallbackBoardMsgs, groupMap, { showSeqJump })
        : '')
    );
  }

  if (!detail) {
    return fallbackBoardMsgs.length > 0
      ? renderGraphBoardMessagesHtml(fallbackBoardMsgs, groupMap, { showSeqJump })
      : `<div class="ng-detail-empty">No recent turns.</div>`;
  }

  const timeline = consolidateTimelineReasoning(buildInspectorTimeline(detail.events.slice(-60)));
  if (timeline.length === 0 && !detail.liveDraft) {
    return fallbackBoardMsgs.length > 0
      ? renderGraphBoardMessagesHtml(fallbackBoardMsgs, groupMap, { showSeqJump })
      : `<div class="ng-detail-empty">No turns yet for @${esc(workerName)}.</div>`;
  }

  const items = timeline.map((entry) => {
    switch (entry.type) {
      case 'turn_start':
        return `<div class="ng-turn-div"><span>Turn ${entry.turnNumber} · ${esc(relTime(entry.event.time))}</span></div>`;
      case 'turn_end': {
        const dur = formatStepDuration(entry.durationSec);
        const cls = entry.failed ? ' is-fail' : entry.interrupted ? ' is-warn' : '';
        const glyph = entry.failed ? '✕' : entry.interrupted ? '■' : '✓';
        return `<div class="ng-turn-end${cls}">${glyph} ${esc(entry.event.summary)}${dur ? ` · ${esc(dur)}` : ''}</div>`;
      }
      case 'reasoning':
        return renderGraphReasoningBubbleHtml(entry, scopePrefix);
      case 'message':
        return `
          <div class="ng-chat-bubble">
            <div class="ng-chat-head">
              <strong>@${esc(workerName)}</strong>
              <span class="muted text-xs">${esc(relTime(entry.event.time))}</span>
            </div>
            <div class="cc-md">${renderChatMarkdown(entry.text, { copyButtons: false })}</div>
          </div>`;
      case 'board_post': {
        const chCol = entry.channel ? groupMap.get(entry.channel)?.color || 'var(--accent)' : 'var(--accent)';
        const seqBadge = showSeqJump
          ? `<button type="button" class="seq-ref" data-open-board-seq="${entry.seq}">#${entry.seq}</button>`
          : `<span class="mono muted">#${entry.seq}</span>`;
        return `
          <div class="ng-chat-bubble is-post" style="--bubble-col:${esc(chCol)};">
            <div class="ng-chat-head">
              <span>Posted to <span class="mono">#${esc(entry.channel || 'main')}</span> ${seqBadge}</span>
              <span class="muted text-xs">${esc(relTime(entry.event.time))}</span>
            </div>
            <div class="cc-md">${renderChatMarkdown(entry.text, { copyButtons: false })}</div>
          </div>`;
      }
      case 'prompt': {
        const seqBadge = showSeqJump
          ? `<button type="button" class="seq-ref" data-open-board-seq="${entry.seq}">#${entry.seq}</button>`
          : `<span class="mono muted">#${entry.seq}</span>`;
        return `
          <div class="ng-chat-bubble is-prompt">
            <div class="ng-chat-head">
              <span>Board message ${seqBadge}</span>
              <span class="muted text-xs">${esc(relTime(entry.event.time))}</span>
            </div>
            <div class="cc-md">${renderChatMarkdown(entry.text, { copyButtons: false })}</div>
          </div>`;
      }
      case 'callout':
        return `
          <div class="ng-chat-bubble ${entry.severity === 'err' ? 'is-callout-err' : 'is-callout-warn'}">
            <div class="ng-chat-head">
              <span class="pill ${entry.severity === 'err' ? 'pill-err' : 'pill-warn'}">${esc(entry.event.kind)}</span>
              <span class="muted text-xs">${esc(relTime(entry.event.time))}</span>
            </div>
            <div class="text-xs">${esc(entry.event.summary)}</div>
          </div>`;
      case 'system':
        return `<div class="cc-system">${esc(entry.event.summary)} · ${esc(relTime(entry.event.time))}</div>`;
      case 'step':
      case 'activity_group':
        return renderGraphActivityChipHtml(entry);
    }
  });

  const liveHtml = detail.liveDraft
    ? `<div class="ng-chat-bubble is-live">
        <div class="ng-chat-head">
          <strong>@${esc(workerName)}</strong>
          <span class="pill pill-ok">streaming</span>
        </div>
        <div class="cc-md">${renderChatMarkdown(detail.liveDraft, { copyButtons: false })}</div>
      </div>`
    : '';

  return items.join('') + liveHtml;
}

function renderAgentPinnedHeaderHtml(opts: {
  node: NeuralNodeSpec;
  swarmId: string;
  swarmTitle?: string;
  closeAttr: string;
  actionsHtml: string;
}): string {
  const { node, swarmTitle, closeAttr, actionsHtml } = opts;
  const rt = rtOf(node.runtime);
  const isWorking = node.status === 'working' || node.status === 'starting';
  const ctxPct =
    node.contextMax && node.contextMax > 0
      ? Math.min(100, Math.round((node.contextUsed / node.contextMax) * 100))
      : null;
  const ctxCol =
    ctxPct !== null
      ? ctxPct >= 85
        ? 'var(--err)'
        : ctxPct >= 70
          ? 'var(--warn)'
          : rtColor(rt)
      : rtColor(rt);
  const tierBadge =
    node.tier === 'sub_orchestrator'
      ? '<span class="pill pill-lead">lead</span>'
      : node.tier === 'overseer'
        ? '<span class="pill pill-overseer">overseer</span>'
        : '';
  const metaPills = [
    node.branchName ? `<span class="pill mono">${esc(node.branchName)}</span>` : '',
    node.gateStatus ? `<span class="pill ${node.gateStatus === 'passed' ? 'pill-ok' : 'pill-warn'}">gate:${esc(node.gateStatus)}</span>` : '',
    ...node.locksHeld.map((l) => `<span class="pill pill-warn">🔒 ${esc(l)}</span>`),
    ...node.locksWaiting.map((l) => `<span class="pill">⏳ ${esc(l)}</span>`),
    node.ownedFiles.length > 0 ? `<span class="pill mono">${node.ownedFiles.length} owned</span>` : '',
  ].filter(Boolean);

  return `
    <div class="ng-detail-pinned">
      <div class="ng-detail-head">
        <div class="ng-detail-title">
          <span class="status-dot ${dotClass(node.status)}"></span>
          <span class="rt-badge is-${rt}" style="padding:1px 6px;">${rtIcon(rt)}<span>${rtLabel(rt)}</span></span>
          <strong>@${esc(node.name)}</strong>
          ${tierBadge}
          ${swarmTitle ? `<span class="pill">${esc(swarmTitle)}</span>` : node.teamId ? `<span class="pill mono" style="border-color:${esc(node.teamColor)};">#${esc(node.teamId)}</span>` : ''}
        </div>
        <button type="button" class="ng-detail-close" ${closeAttr}="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
      </div>
      <div class="ng-detail-stats mono">
        <span>${esc(node.model.replace(/^gpt-/, ''))}${node.effort ? ` · ${esc(node.effort)}` : ''}</span>
        <span>${esc(node.status)} · ${node.steps}s · ${node.posts}p${node.totalTokens > 0 ? ` · ${esc(fmtTokens(node.totalTokens))}` : ''}</span>
      </div>
      ${
        ctxPct !== null
          ? `<div class="ng-detail-ctx mono">
              <span class="ng-ctx-track"><span class="ng-ctx-fill" style="width:${Math.max(ctxPct > 0 ? 3 : 0, ctxPct)}%;background:${ctxCol};"></span></span>
              <span style="color:${ctxPct >= 70 ? ctxCol : 'var(--fg-2)'};">${esc(fmtCtx(node.contextUsed, node.contextMax))} (${ctxPct}%)</span>
            </div>`
          : node.contextUsed > 0
            ? `<div class="ng-detail-ctx mono muted"><span>Context ${esc(fmtCtx(node.contextUsed, null))}</span></div>`
            : ''
      }
      ${node.focus ? `<div class="ng-detail-focus" title="${esc(node.focus)}">${esc(node.focus)}</div>` : ''}
      ${
        isWorking && node.activity
          ? `<div class="ng-detail-activity" title="${esc(node.activity)}"><span class="status-dot dot-working" style="width:6px;height:6px;"></span><span class="ng-detail-activity-text">${esc(node.activity)}</span></div>`
          : ''
      }
      ${metaPills.length > 0 ? `<div class="ng-detail-pills">${metaPills.join('')}</div>` : ''}
      <div class="ng-detail-actions">${actionsHtml}</div>
    </div>`;
}

// ============================================================================
// Neural Force Graphs (Global Fleet Map, Global Grid, Drawer Graph)
// ============================================================================

function renderNeuralTooltip(
  el: HTMLElement,
  hover: NeuralHoverState | null,
  nodeById: Map<string, NeuralNodeSpec>,
  stageEl: HTMLElement,
): void {
  if (!hover || hover.kind !== 'node') {
    el.classList.add('hidden');
    return;
  }
  const n = nodeById.get(hover.id);
  if (!n) {
    el.classList.add('hidden');
    return;
  }
  const nRt = rtOf(n.runtime);
  const rtBadge = `<span class="rt-badge is-${nRt}">${rtIcon(nRt)} ${rtLabel(nRt)}</span>`;
  const ctxStr = n.contextUsed > 0 ? `Context ${fmtCtx(n.contextUsed, n.contextMax)}` : '';
  const tokStr = n.totalTokens > 0 ? `Tokens ${fmtTokens(n.totalTokens)}` : '';
  el.innerHTML = `
    <div class="title-row" style="margin-bottom:4px;">
      <strong>${n.kind === 'cluster' ? `#${esc(n.name)}` : `@${esc(n.name)}`}</strong>
      ${n.kind !== 'cluster' ? rtBadge : ''}
      <span class="pill">${esc(n.status)}</span>
    </div>
    ${n.model ? `<div class="mono text-xs muted">${esc(n.model)}${n.effort ? ` · ${esc(n.effort)}` : ''}</div>` : ''}
    ${n.focus ? `<div class="text-xs" style="margin-top:4px;">${esc(n.focus.slice(0, 140))}</div>` : ''}
    ${ctxStr || tokStr ? `<div class="mono text-xs muted" style="margin-top:4px;">${[ctxStr, tokStr, `${n.steps} steps`, `${n.posts} posts`].filter(Boolean).join(' · ')}</div>` : ''}
  `;
  el.classList.remove('hidden');
  const maxX = Math.max(8, stageEl.clientWidth - (el.offsetWidth || 240) - 10);
  const maxY = Math.max(8, stageEl.clientHeight - (el.offsetHeight || 110) - 10);
  el.style.left = `${Math.max(8, Math.min(maxX, hover.screenX + 14))}px`;
  el.style.top = `${Math.max(8, Math.min(maxY, hover.screenY + 14))}px`;
}

function ensureFleetGraph(): NeuralForceGraph {
  if (fleetGraph) return fleetGraph;
  const stage = $('fleet-graph-stage');
  observeGraphHudClearance(stage);
  fleetGraph = new NeuralForceGraph(stage, $<HTMLCanvasElement>('fleet-graph-canvas'), {
    onSelectNode: (id) => {
      if (state.fleetSelectedNode !== id) state.graphSidebarFeedMode = 'turns';
      state.fleetSelectedNode = id;
      state.fleetSelectedEdge = null;
      state.fleetSelectedTask = null;
      renderGlobalGraphView();
    },
    onSelectEdge: (key) => {
      state.fleetSelectedEdge = key;
      state.fleetSelectedNode = null;
      state.fleetSelectedTask = null;
      renderGlobalGraphView();
    },
    onSelectTask: (taskId) => {
      state.fleetSelectedTask = taskId;
      state.fleetSelectedNode = null;
      state.fleetSelectedEdge = null;
      renderGlobalGraphView();
    },
    onToggleTaskCollapse: (taskId) => {
      if (state.fleetCollapsedTasks.has(taskId)) state.fleetCollapsedTasks.delete(taskId);
      else state.fleetCollapsedTasks.add(taskId);
      renderGlobalGraphView();
    },
    onDoubleClickNode: (nodeId) => {
      const meta = state.fleetNodeMeta.get(nodeId);
      if (!meta) return;
      if (meta.workerName) {
        void openDrawerForWorker(meta.swarmId, meta.workerName);
      } else {
        openDrawerForSwarm(meta.swarmId, 'graph');
      }
    },
    onToggleTeamCollapse: (swarmId) => {
      if (state.fleetCollapsedSwarms.has(swarmId)) state.fleetCollapsedSwarms.delete(swarmId);
      else state.fleetCollapsedSwarms.add(swarmId);
      renderGlobalGraphView();
      fleetGraph?.settleAndFit();
    },
    onHoverChange: (hover) => {
      renderNeuralTooltip($('fg-tooltip'), hover, state.fleetNodeById, stage);
    },
    onZoomChange: (pct) => {
      $('fg-zoom-pct').textContent = `${pct}%`;
    },
    onFreezeChange: (frozen) => {
      $('fg-freeze').classList.toggle('is-on', frozen);
      $('fg-freeze').textContent = frozen ? 'Resume' : 'Freeze';
    },
  });
  return fleetGraph;
}

function disposeAllGridGraphs(): void {
  for (const item of gridGraphs.values()) {
    item.graph.destroy();
  }
  gridGraphs.clear();
  if (gridObserver) {
    gridObserver.disconnect();
    gridObserver = null;
  }
}

function getFilteredSwarms(): {
  allSwarms: SwarmSummaryItem[];
  nonArchived: SwarmSummaryItem[];
  activeSwarms: SwarmSummaryItem[];
  attentionSwarms: SwarmSummaryItem[];
  archivedSwarms: SwarmSummaryItem[];
  filtered: SwarmSummaryItem[];
} {
  const snap = state.snapshot;
  const allSwarms = (snap?.swarms ?? []).map((summary) => {
    const detail = snap?.swarm?.id === summary.id ? snap.swarm : null;
    return {
      ...summary,
      workerPreviews: summary.workerPreviews?.length ? summary.workerPreviews : detail?.members.filter((m) => !m.killed) ?? [],
      killedPreviews: summary.killedPreviews?.length ? summary.killedPreviews : detail?.members.filter((m) => m.killed) ?? [],
      edges: summary.edges?.length ? summary.edges : detail?.edges ?? [],
    };
  });
  const nonArchived = allSwarms.filter((s) => !s.archived);
  const activeSwarms = nonArchived.filter((s) => s.activeCount > 0 || s.approvalCount > 0 || s.workerCount > 0);
  const attentionSwarms = nonArchived.filter((s) => s.approvalCount > 0 || s.erroredCount > 0 || (s.attentionCount ?? 0) > 0);
  const archivedSwarms = allSwarms.filter((s) => s.archived);

  let list =
    state.filter === 'active'
      ? activeSwarms
      : state.filter === 'attention'
        ? attentionSwarms
        : state.filter === 'archived'
          ? archivedSwarms
          : nonArchived;

  const q = state.search.trim().toLowerCase();
  if (q) {
    list = list.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.workspaceDir.toLowerCase().includes(q) ||
        (s.conversationTitle ?? '').toLowerCase().includes(q) ||
        s.workerPreviews.some(
          (w) =>
            w.name.toLowerCase().includes(q) ||
            w.model.toLowerCase().includes(q) ||
            (w.group ?? '').toLowerCase().includes(q) ||
            (w.focus ?? '').toLowerCase().includes(q),
        ),
    );
  }
  return { allSwarms, nonArchived, activeSwarms, attentionSwarms, archivedSwarms, filtered: list };
}

function renderGlobalGraphView(): void {
  const { filtered, nonArchived } = getFilteredSwarms();
  const mapStage = $('fleet-graph-stage');
  const gridEl = $('global-graph-grid');
  const isGraphActive = state.centerView === 'graph' && !document.hidden;

  if (state.graphLayout === 'map') {
    disposeAllGridGraphs();
    gridEl.classList.add('hidden');
    gridEl.innerHTML = '';
    mapStage.classList.remove('hidden');

    const { input, nodeMeta } = buildFleetMapNeuralInput({
      swarms: filtered,
      showKilled: state.ggShowKilled,
      expandAll: state.ggExpandAll,
      showTasks: state.ggShowTasks,
      searchQuery: state.fleetSearch,
      collapsedSwarms: state.fleetCollapsedSwarms,
      collapsedTasks: state.fleetCollapsedTasks,
      selectedNodeId: state.fleetSelectedNode,
      selectedEdgeKey: state.fleetSelectedEdge,
      selectedTaskId: state.fleetSelectedTask,
    });
    state.fleetNodeMeta = nodeMeta;
    state.fleetNodeById = new Map(input.nodes.map((n) => [n.id, n]));
    state.fleetEdgeById = new Map(input.edges.map((e) => [e.key, e]));
    state.fleetTaskById = new Map(input.tasks.map((t) => [t.id, t]));

    const allCollapsed = filtered.length > 0 && filtered.every((s) => state.fleetCollapsedSwarms.has(s.id));
    const colBtn = $('fg-collapse-all');
    colBtn.classList.toggle('hidden', filtered.length === 0);
    colBtn.textContent = allCollapsed ? 'Expand all' : 'Collapse all';
    colBtn.classList.toggle('is-on', allCollapsed);

    $('fg-empty').classList.toggle('hidden', filtered.length > 0);
    const ng = ensureFleetGraph();
    syncGraphHudClearance(mapStage);
    ng.setVisible(isGraphActive);
    ng.setData(input);

    renderFleetGraphDetail();
    return;
  }

  // Neural Grid layout: one NeuralForceGraph per swarm with IntersectionObserver pausing offscreen canvases!
  fleetGraph?.setVisible(false);
  mapStage.classList.add('hidden');
  gridEl.classList.remove('hidden');

  if (filtered.length === 0) {
    disposeAllGridGraphs();
    gridEl.innerHTML = `
      <div class="empty-box">
        <div style="font-weight:600;color:var(--fg);margin-bottom:6px;">
          ${state.filter === 'active' && nonArchived.length > 0 ? 'No matching active swarms.' : 'No matching swarms.'}
        </div>
        ${state.filter === 'active' && nonArchived.length > 0 ? `<button class="btn btn-sm" data-set-filter="all">Show all (${nonArchived.length})</button>` : ''}
      </div>
    `;
    return;
  }

  if (!gridObserver) {
    gridObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const sid = (e.target as HTMLElement).dataset.gridSwarmId;
          if (!sid) continue;
          const rec = gridGraphs.get(sid);
          if (!rec) continue;
          rec.isIntersecting = e.isIntersecting;
          rec.graph.setVisible(e.isIntersecting && state.centerView === 'graph' && state.graphLayout === 'grid' && !document.hidden);
        }
      },
      { threshold: 0.05 },
    );
  }

  const wantedIds = new Set(filtered.map((s) => s.id));
  for (const [sid, rec] of Array.from(gridGraphs.entries())) {
    if (!wantedIds.has(sid)) {
      gridObserver.unobserve(rec.card);
      rec.graph.destroy();
      rec.card.remove();
      gridGraphs.delete(sid);
    }
  }
  // Remove stale empty box if transitioning from empty -> populated
  gridEl.querySelector('.empty-box')?.remove();

  for (const s of filtered) {
    let rec = gridGraphs.get(s.id);
    const convLabel = s.conversationTitle || (s.conversationId ? `chat ${s.conversationId.slice(0, 8)}…` : 'No linked chat');
    const headMeta = `${s.activeCount} working · ${s.waitingCount} idle · ${(s.groups ?? []).length} team${s.groups?.length === 1 ? '' : 's'} · ${s.postCount} posts · ${convLabel}`;

    if (!rec) {
      const card = document.createElement('article');
      card.className = `swarm-graph-card${s.archived ? ' is-archived' : ''}`;
      card.dataset.gridSwarmId = s.id;
      card.innerHTML = `
        <div class="swarm-graph-head">
          <div style="min-width:0;flex:1;">
            <div class="title-row">
              <span class="status-dot ${swarmDot(s)}" data-g-dot></span>
              <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" data-g-title>${esc(s.title)}</strong>
            </div>
            <div class="muted text-xs" style="margin-top:2px;" data-g-meta>${esc(headMeta)}</div>
          </div>
          <div class="card-actions">
            <button class="btn btn-sm" data-open-drawer-graph="${esc(s.id)}">Timeline</button>
            <button class="btn btn-primary btn-sm" data-open-drawer="${esc(s.id)}">Inspect</button>
          </div>
        </div>
        <div class="swarm-graph-canvas-wrap">
          <canvas class="ng-canvas"></canvas>
        </div>
      `;
      gridEl.appendChild(card);
      const wrap = card.querySelector<HTMLElement>('.swarm-graph-canvas-wrap')!;
      const canvas = card.querySelector<HTMLCanvasElement>('canvas')!;
      const collapsedTeams = new Set<string>();
      const collapsedTasks = new Set<string>();
      const g = new NeuralForceGraph(wrap, canvas, {
        onSelectNode: (nid) => {
          if (nid && nid !== 'coordinator' && !nid.startsWith('#')) {
            void openDrawerForWorker(s.id, nid);
          }
        },
        onSelectEdge: () => {},
        onDoubleClickNode: (nid) => {
          if (nid && nid !== 'coordinator' && !nid.startsWith('#')) {
            void openDrawerForWorker(s.id, nid);
          } else {
            openDrawerForSwarm(s.id, 'graph');
          }
        },
        onToggleTeamCollapse: (tid) => {
          if (collapsedTeams.has(tid)) collapsedTeams.delete(tid);
          else collapsedTeams.add(tid);
          renderGlobalGraphView();
        },
        onToggleTaskCollapse: (taskId) => {
          if (collapsedTasks.has(taskId)) collapsedTasks.delete(taskId);
          else collapsedTasks.add(taskId);
          renderGlobalGraphView();
        },
        onHoverChange: () => {},
        onZoomChange: () => {},
        onFreezeChange: () => {},
      });
      rec = { graph: g, card, collapsedTeams, collapsedTasks, isIntersecting: true };
      gridGraphs.set(s.id, rec);
      gridObserver.observe(card);
    } else {
      rec.card.className = `swarm-graph-card${s.archived ? ' is-archived' : ''}`;
      const dot = rec.card.querySelector('[data-g-dot]');
      if (dot) dot.className = `status-dot ${swarmDot(s)}`;
      const titleEl = rec.card.querySelector('[data-g-title]');
      if (titleEl) titleEl.textContent = s.title;
      const metaEl = rec.card.querySelector('[data-g-meta]');
      if (metaEl) metaEl.textContent = headMeta;
    }

    const input = buildSummarySwarmNeuralInput({
      swarm: s,
      showKilled: state.ggShowKilled,
      expandAll: state.ggExpandAll,
      showTasks: state.ggShowTasks,
      collapsedTeams: rec.collapsedTeams,
      collapsedTasks: rec.collapsedTasks,
    });
    rec.graph.setVisible(isGraphActive && rec.isIntersecting);
    rec.graph.setData(input);
  }
}

function renderFleetGraphDetail(): void {
  const det = $('fg-detail');
  syncGraphHudClearance($('fleet-graph-stage'));
  const snap = state.snapshot;
  if (!snap) {
    det.classList.add('hidden');
    state.fleetDetailSig = '';
    state.fleetDetailTargetKey = '';
    return;
  }

  const hide = (): void => {
    det.classList.add('hidden');
    det.innerHTML = '';
    state.fleetDetailSig = '';
    state.fleetDetailTargetKey = '';
  };

  if (state.fleetSelectedNode) {
    const sel = state.fleetNodeById.get(state.fleetSelectedNode);
    if (!sel) {
      state.fleetSelectedNode = null;
      hide();
      return;
    }
    const selMeta = state.fleetNodeMeta.get(state.fleetSelectedNode);

    // 1. Selected Worker Actor inside a Swarm
    if (sel.kind === 'actor' && selMeta?.workerName) {
      const swarmId = selMeta.swarmId;
      const workerName = selMeta.workerName;
      const isWorking = sel.status === 'working' || sel.status === 'starting';
      ensureGraphWorkerDetail(swarmId, workerName, 'fleet', isWorking);
      const cache = getGraphWorkerCache(swarmId, workerName);

      const loadedSwarm = snap.swarm?.id === swarmId ? snap.swarm : null;
      const summary = snap.swarms.find((s) => s.id === swarmId);
      const groupMap = new Map((loadedSwarm?.groups ?? summary?.groups ?? []).map((g) => [g.id, g]));
      let boardMsgs: BoardMessage[] = [];
      if (loadedSwarm) {
        boardMsgs = loadedSwarm.messages
          .filter(
            (m) =>
              m.agent === workerName ||
              m.mentions.includes(workerName) ||
              (m.viaGroup ?? []).includes(workerName),
          )
          .slice(-12);
      } else if (summary?.lastPost && (summary.lastPost.agent === workerName || summary.lastPost.text.includes(`@${workerName}`))) {
        boardMsgs = [
          {
            seq: summary.lastPost.seq,
            agent: summary.lastPost.agent,
            text: summary.lastPost.text,
            time: summary.lastPost.time,
            mentions: [],
            all: false,
          },
        ];
      }

      const actionsHtml = [
        `<button type="button" class="btn btn-primary btn-sm" data-graph-worker="${esc(workerName)}" data-graph-swarm="${esc(swarmId)}">Open Inspector →</button>`,
        `<button type="button" class="btn btn-ghost btn-sm" data-open-drawer="${esc(swarmId)}">Swarm Board</button>`,
        `<button type="button" class="btn btn-ghost btn-sm" data-open-drawer-graph="${esc(swarmId)}">Timeline</button>`,
        !sel.killed && !isWorking && sel.contextUsed > 0
          ? `<button type="button" class="btn btn-ghost btn-sm" data-worker-act="compact" data-worker="${esc(workerName)}" data-swarm-id="${esc(swarmId)}">Compact</button>`
          : '',
        isWorking
          ? `<button type="button" class="btn btn-sm" data-worker-act="interrupt" data-worker="${esc(workerName)}" data-swarm-id="${esc(swarmId)}">Stop</button>`
          : '',
      ]
        .filter(Boolean)
        .join('');

      const pinnedHtml = renderAgentPinnedHeaderHtml({
        node: sel,
        swarmId,
        swarmTitle: selMeta.swarmTitle,
        closeAttr: 'data-fg-close',
        actionsHtml,
      });

      const hasBoardTab = boardMsgs.length > 0;
      const feedMode: GraphSidebarFeedMode = hasBoardTab ? state.graphSidebarFeedMode : 'turns';
      const evCount = cache?.detail?.events.length ?? 0;
      const feedBarHtml = `
        <div class="ng-detail-feed-bar">
          <span>${feedMode === 'board' ? `Board mentions (${boardMsgs.length})` : `Recent turns${evCount > 0 ? ` · ${evCount} events` : ''}`}</span>
          ${
            hasBoardTab
              ? `<div class="segmented" role="group" aria-label="Agent activity">
                  <button type="button" class="seg-btn${feedMode === 'turns' ? ' active' : ''}" data-graph-feed-mode="turns">Turns</button>
                  <button type="button" class="seg-btn${feedMode === 'board' ? ' active' : ''}" data-graph-feed-mode="board">Board (${boardMsgs.length})</button>
                </div>`
              : ''
          }
        </div>`;

      const chatHtml =
        feedMode === 'board'
          ? renderGraphBoardMessagesHtml(boardMsgs, groupMap, { showSeqJump: false })
          : renderGraphChatTurnsHtml({
              workerName,
              swarmId,
              cache,
              fallbackBoardMsgs: boardMsgs,
              groupMap,
              scopePrefix: `fg:${swarmId}:${workerName}`,
              showSeqJump: false,
            });

      const lastEv = cache?.detail?.events[cache.detail.events.length - 1];
      const sig = JSON.stringify([
        'fg-worker',
        sel.id,
        sel.status,
        sel.steps,
        sel.posts,
        sel.contextUsed,
        sel.contextMax,
        sel.activity,
        sel.focus,
        feedMode,
        cache?.loading ?? false,
        cache?.error ?? '',
        evCount,
        lastEv?.id ?? '',
        cache?.detail?.liveDraft ?? '',
        boardMsgs.length,
        boardMsgs[boardMsgs.length - 1]?.seq ?? 0,
      ]);

      patchDetailSidebar(det, `worker:${sel.id}`, sig, `${pinnedHtml}${feedBarHtml}<div class="ng-detail-chat">${chatHtml}</div>`, {
        isFleet: true,
        autoScrollBottom: feedMode === 'turns',
      });
      return;
    }

    // 2. Selected Swarm Hub or Collapsed Swarm Cluster Orb
    if (selMeta) {
      const summary = snap.swarms.find((s) => s.id === selMeta.swarmId);
      const isCollapsed = state.fleetCollapsedSwarms.has(selMeta.swarmId);
      const workers = summary?.workerPreviews ?? [];
      const actionsHtml = [
        `<button type="button" class="btn btn-primary btn-sm" data-open-drawer="${esc(selMeta.swarmId)}">Swarm Board</button>`,
        `<button type="button" class="btn btn-sm" data-open-drawer-graph="${esc(selMeta.swarmId)}">Swarm Graph</button>`,
        `<button type="button" class="btn btn-ghost btn-sm" data-fg-toggle-swarm="${esc(selMeta.swarmId)}">${isCollapsed ? 'Expand swarm' : 'Collapse swarm'}</button>`,
      ].join('');

      const pinnedHtml = `
        <div class="ng-detail-pinned">
          <div class="ng-detail-head">
            <div class="ng-detail-title">
              <span class="status-dot ${summary ? swarmDot(summary) : dotClass(sel.status)}"></span>
              <strong>${esc(selMeta.swarmTitle)}</strong>
              <span class="pill">${esc(sel.status)}</span>
            </div>
            <button type="button" class="ng-detail-close" data-fg-close="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
          </div>
          ${
            summary
              ? `<div class="ng-detail-stats mono">
                  <span>${summary.activeCount} working · ${summary.waitingCount} idle · ${summary.postCount} posts</span>
                  ${summary.tokenTotals?.total ? `<span>${esc(fmtTokens(summary.tokenTotals.total))} tok</span>` : ''}
                </div>`
              : ''
          }
          ${sel.focus ? `<div class="ng-detail-focus mono" title="${esc(sel.focus)}">${esc(sel.focus)}</div>` : ''}
          <div class="ng-detail-actions">${actionsHtml}</div>
        </div>`;

      const workerRowsHtml = workers
        .map((w) => {
          const wid = `${selMeta.swarmId}::${w.name}`;
          const rt = rtOf(w.runtime);
          return `
            <div class="ng-member-row">
              <div class="ng-member-row-head">
                <span class="title-row" style="gap:5px;min-width:0;">
                  <span class="status-dot ${dotClass(w.status)}"></span>
                  <span class="rt-badge is-${rt}" style="padding:1px 5px;">${rtIcon(rt)}</span>
                  <strong>@${esc(w.name)}</strong>
                  ${w.group ? `<span class="group-tag">#${esc(w.group)}</span>` : ''}
                </span>
                <button type="button" class="btn btn-ghost btn-sm" data-fg-select-node="${esc(wid)}" data-fg-swarm-expand="${esc(selMeta.swarmId)}">Chat →</button>
              </div>
              <div class="muted text-xs mono">${esc(w.model.replace(/^gpt-/, ''))} · ${w.steps}s · ${w.posts ?? 0}p</div>
              ${w.focus ? `<div class="ng-detail-focus">${esc(w.focus)}</div>` : ''}
            </div>`;
        })
        .join('');

      const lastPostHtml = summary?.lastPost
        ? `<div class="ng-chat-bubble is-post">
            <div class="ng-chat-head">
              <strong>@${esc(summary.lastPost.agent)}</strong>
              <span class="muted text-xs mono">#${summary.lastPost.seq} · ${esc(relTime(summary.lastPost.time))}</span>
            </div>
            <div class="cc-md">${renderChatMarkdown(summary.lastPost.text, { copyButtons: false })}</div>
          </div>`
        : '';

      const sig = JSON.stringify([
        'fg-swarm',
        selMeta.swarmId,
        isCollapsed,
        summary?.activeCount,
        summary?.waitingCount,
        summary?.postCount,
        summary?.lastPost?.seq ?? 0,
        workers.map((w) => `${w.name}:${w.status}:${w.steps}`),
      ]);

      patchDetailSidebar(
        det,
        `swarm:${selMeta.swarmId}`,
        sig,
        `${pinnedHtml}<div class="ng-detail-feed-bar"><span>Agents (${workers.length})</span><span>Latest activity</span></div><div class="ng-detail-chat">${lastPostHtml}${workerRowsHtml || '<div class="ng-detail-empty">No active agents.</div>'}</div>`,
        { isFleet: true, autoScrollBottom: false },
      );
      return;
    }

    // 3. Selected Antigravity Fleet Root Hub
    const { filtered } = getFilteredSwarms();
    const pinnedHtml = `
      <div class="ng-detail-pinned">
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <span class="status-dot ${dotClass(sel.status)}"></span>
            <strong>${esc(sel.name)}</strong>
            <span class="pill pill-lead">overview</span>
          </div>
          <button type="button" class="ng-detail-close" data-fg-close="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
        </div>
        <div class="ng-detail-stats mono">
          <span>${esc(sel.focus || '')}</span>
          ${sel.totalTokens > 0 ? `<span>${esc(fmtTokens(sel.totalTokens))} tok</span>` : ''}
        </div>
      </div>`;
    const swarmRows = filtered
      .map(
        (s) => `
        <div class="ng-member-row">
          <div class="ng-member-row-head">
            <span class="title-row" style="gap:5px;min-width:0;">
              <span class="status-dot ${swarmDot(s)}"></span>
              <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(s.title)}</strong>
            </span>
            <button type="button" class="btn btn-ghost btn-sm" data-open-drawer="${esc(s.id)}">Open →</button>
          </div>
          <div class="muted text-xs mono">${s.activeCount} working · ${s.waitingCount} idle · ${s.postCount} posts</div>
          ${s.lastPost ? `<div class="ng-detail-focus"><strong>@${esc(s.lastPost.agent)}:</strong> ${esc(s.lastPost.text)}</div>` : ''}
        </div>`,
      )
      .join('');
    const sig = JSON.stringify(['fg-root', filtered.map((s) => `${s.id}:${s.activeCount}:${s.postCount}`)]);
    patchDetailSidebar(
      det,
      'fleet:root',
      sig,
      `${pinnedHtml}<div class="ng-detail-feed-bar"><span>Swarms (${filtered.length})</span></div><div class="ng-detail-chat">${swarmRows || '<div class="ng-detail-empty">No matching swarms.</div>'}</div>`,
      { isFleet: true, autoScrollBottom: false },
    );
    return;
  }

  // 4. Selected Edge in Fleet Map
  if (state.fleetSelectedEdge) {
    const edge = state.fleetEdgeById.get(state.fleetSelectedEdge);
    if (!edge) {
      state.fleetSelectedEdge = null;
      hide();
      return;
    }
    const fromNode = state.fleetNodeById.get(edge.from);
    const toNode = state.fleetNodeById.get(edge.to);
    const fromMeta = state.fleetNodeMeta.get(edge.from);
    const toMeta = state.fleetNodeMeta.get(edge.to);
    const swarmId = fromMeta?.swarmId ?? toMeta?.swarmId ?? null;
    const fromLabel = fromNode ? (fromNode.kind === 'cluster' ? `#${fromNode.name}` : `@${fromNode.name}`) : edge.from;
    const toLabel = toNode ? (toNode.kind === 'cluster' ? `#${toNode.name}` : `@${toNode.name}`) : edge.to;
    const parts = [
      edge.direct ? `${edge.direct} direct` : null,
      edge.viaGroup ? `${edge.viaGroup} @#group` : null,
      edge.viaAll ? `${edge.viaAll} @all` : null,
    ].filter(Boolean);

    const loadedSwarm = swarmId && snap.swarm?.id === swarmId ? snap.swarm : null;
    const groupMap = new Map((loadedSwarm?.groups ?? []).map((g) => [g.id, g]));
    const matchingMsgs = loadedSwarm
      ? loadedSwarm.messages
          .filter((m) => {
            const fName = fromMeta?.workerName ?? (fromMeta?.isSwarmHub ? 'coordinator' : null);
            const tName = toMeta?.workerName ?? (toMeta?.isSwarmHub ? 'coordinator' : null);
            if (!fName || !tName) return false;
            return m.agent === fName && (m.mentions.includes(tName) || (m.viaGroup ?? []).includes(tName));
          })
          .slice(-12)
      : [];

    const pinnedHtml = `
      <div class="ng-detail-pinned">
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <strong>${esc(fromLabel)} → ${esc(toLabel)}</strong>
            <span class="pill mono">${edge.count} msg${edge.count === 1 ? '' : 's'}</span>
          </div>
          <button type="button" class="ng-detail-close" data-fg-close="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
        </div>
        ${parts.length ? `<div class="ng-detail-stats">${esc(parts.join(' · '))}</div>` : ''}
        ${
          swarmId
            ? `<div class="ng-detail-actions">
                <button type="button" class="btn btn-primary btn-sm" data-open-drawer="${esc(swarmId)}">Open Swarm Board</button>
                <button type="button" class="btn btn-sm" data-open-drawer-graph="${esc(swarmId)}">Swarm Graph</button>
              </div>`
            : ''
        }
      </div>`;

    const bodyHtml =
      matchingMsgs.length > 0
        ? renderGraphBoardMessagesHtml(matchingMsgs, groupMap, { showSeqJump: false })
        : `<div class="ng-detail-empty">Open the board or graph for the full thread.</div>`;

    const sig = JSON.stringify(['fg-edge', edge.key, edge.count, matchingMsgs.length]);
    patchDetailSidebar(
      det,
      `edge:${edge.key}`,
      sig,
      `${pinnedHtml}<div class="ng-detail-chat">${bodyHtml}</div>`,
      { isFleet: true, autoScrollBottom: false },
    );
    return;
  }

  // 5. Selected Task Tabula in Fleet Map
  if (state.fleetSelectedTask) {
    const tk = state.fleetTaskById.get(state.fleetSelectedTask);
    if (!tk) {
      state.fleetSelectedTask = null;
      hide();
      return;
    }
    const swarmId = tk.teamId;
    const summary = snap.swarms.find((s) => s.id === swarmId);
    const workers = summary?.workerPreviews ?? [];
    const statusCls =
      tk.status === 'working' ? 'pill-ok' : tk.status === 'approval' ? 'pill-warn' : tk.status === 'error' ? 'pill-err' : '';

    const pinnedHtml = `
      <div class="ng-detail-pinned">
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <span style="width:9px;height:9px;border-radius:3px;background:${esc(tk.color)};flex:none;display:inline-block;"></span>
            <strong>${esc(tk.title)}</strong>
            <span class="pill ${statusCls}">${esc(tk.status)}</span>
          </div>
          <button type="button" class="ng-detail-close" data-fg-close="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
        </div>
        <div class="ng-detail-stats mono">
          <span>${tk.workerCount} agent${tk.workerCount === 1 ? '' : 's'} · ${tk.workingCount} working</span>
          <span>${tk.stepsTotal} steps${tk.artifactCount ? ` · ${tk.artifactCount} reports` : ''}</span>
        </div>
        ${tk.subtitle ? `<div class="ng-detail-focus" title="${esc(tk.subtitle)}">${esc(tk.subtitle)}</div>` : ''}
        <div class="ng-detail-actions">
          <button type="button" class="btn btn-primary btn-sm" data-open-drawer="${esc(swarmId)}">Swarm Board</button>
          <button type="button" class="btn btn-sm" data-open-drawer-graph="${esc(swarmId)}">Swarm Graph</button>
        </div>
      </div>`;

    const lastPostHtml = summary?.lastPost
      ? `<div class="ng-chat-bubble is-post" style="--bubble-col:${esc(tk.color)};">
          <div class="ng-chat-head">
            <strong>@${esc(summary.lastPost.agent)}</strong>
            <span class="muted text-xs mono">#${summary.lastPost.seq} · ${esc(relTime(summary.lastPost.time))}</span>
          </div>
          <div class="cc-md">${renderChatMarkdown(summary.lastPost.text, { copyButtons: false })}</div>
        </div>`
      : '';

    const workerRows = workers
      .map((w) => {
        const wid = `${swarmId}::${w.name}`;
        return `
          <div class="ng-member-row">
            <div class="ng-member-row-head">
              <span class="title-row" style="gap:5px;">
                <span class="status-dot ${dotClass(w.status)}"></span>
                <strong>@${esc(w.name)}</strong>
                <span class="muted text-xs mono">${w.steps}s · ${w.posts ?? 0}p</span>
              </span>
              <button type="button" class="btn btn-ghost btn-sm" data-fg-select-node="${esc(wid)}" data-fg-swarm-expand="${esc(swarmId)}">Chat →</button>
            </div>
            ${w.focus ? `<div class="ng-detail-focus">${esc(w.focus)}</div>` : ''}
          </div>`;
      })
      .join('');

    const sig = JSON.stringify(['fg-task', tk.id, tk.status, tk.stepsTotal, summary?.lastPost?.seq ?? 0, workers.length]);
    patchDetailSidebar(
      det,
      `task:${tk.id}`,
      sig,
      `${pinnedHtml}<div class="ng-detail-chat">${lastPostHtml}${workerRows || '<div class="ng-detail-empty">No workers.</div>'}</div>`,
      { isFleet: true, autoScrollBottom: false },
    );
    return;
  }

  hide();
}

// ============================================================================
// Drawer Neural Graph + Lazy Replay Scrubber
// ============================================================================

function ensureDrawerGraph(): NeuralForceGraph {
  if (drawerGraph) return drawerGraph;
  const stage = $('drawer-graph-stage');
  observeGraphHudClearance(stage);
  drawerGraph = new NeuralForceGraph(stage, $<HTMLCanvasElement>('drawer-graph-canvas'), {
    onSelectNode: (id) => {
      if (state.drawerSelectedNode !== id) state.graphSidebarFeedMode = 'turns';
      state.drawerSelectedNode = id;
      state.drawerSelectedEdge = null;
      state.drawerSelectedTask = null;
      renderDrawerGraph();
    },
    onSelectEdge: (key) => {
      state.drawerSelectedEdge = key;
      state.drawerSelectedNode = null;
      state.drawerSelectedTask = null;
      renderDrawerGraph();
    },
    onSelectTask: (taskId) => {
      state.drawerSelectedTask = taskId;
      state.drawerSelectedNode = null;
      state.drawerSelectedEdge = null;
      renderDrawerGraph();
    },
    onToggleTaskCollapse: (taskId) => {
      if (state.drawerCollapsedTasks.has(taskId)) state.drawerCollapsedTasks.delete(taskId);
      else state.drawerCollapsedTasks.add(taskId);
      renderDrawerGraph();
    },
    onDoubleClickNode: (id) => {
      if (id && id !== 'coordinator' && !id.startsWith('#') && state.drawerSwarmId) {
        void loadDrawerWorker(state.drawerSwarmId, id);
      }
    },
    onToggleTeamCollapse: (tid) => {
      if (state.drawerCollapsedTeams.has(tid)) state.drawerCollapsedTeams.delete(tid);
      else state.drawerCollapsedTeams.add(tid);
      renderDrawerGraph();
      drawerGraph?.settleAndFit();
    },
    onHoverChange: (hover) => {
      renderNeuralTooltip($('dg-tooltip'), hover, state.drawerNodeById, stage);
    },
    onZoomChange: (pct) => {
      $('dg-zoom-pct').textContent = `${pct}%`;
    },
    onFreezeChange: (frozen) => {
      $('dg-freeze').classList.toggle('is-on', frozen);
      $('dg-freeze').textContent = frozen ? 'Resume' : 'Freeze';
    },
  });
  return drawerGraph;
}

async function ensureDrawerReplayStates(swarmId: string, msgs: BoardMessage[]): Promise<void> {
  if (state.drawerReplayLive || state.drawerReplayLoading || msgs.length === 0) return;
  const firstSeq = msgs[0].seq;
  const lastSeq = msgs[msgs.length - 1].seq;
  if (state.drawerReplayStates.has(firstSeq) && state.drawerReplayStates.has(lastSeq)) return;
  state.drawerReplayLoading = true;
  try {
    const res = await callServer<{ states?: Record<string, Record<string, BoardMemberState>> }>(
      'ui_replay_states',
      { swarm_id: swarmId, since_seq: firstSeq, up_to_seq: lastSeq },
      { timeoutMs: 15_000, silent: true },
    );
    if (res?.states && state.drawerSwarmId === swarmId) {
      for (const [seqStr, st] of Object.entries(res.states)) {
        state.drawerReplayStates.set(Number(seqStr), st);
      }
      if (state.drawerTab === 'graph') renderDrawerGraph();
    }
  } finally {
    state.drawerReplayLoading = false;
  }
}

function stopDrawerReplay(): void {
  state.drawerReplayPlaying = false;
  if (state.drawerReplayTimer !== null) {
    window.clearInterval(state.drawerReplayTimer);
    state.drawerReplayTimer = null;
  }
}

function startDrawerReplay(): void {
  const swarm = state.snapshot?.swarm;
  if (!swarm || swarm.messages.length === 0) return;
  if (state.drawerReplayLive || state.drawerReplayIdx >= swarm.messages.length) {
    state.drawerReplayIdx = 1;
  }
  state.drawerReplayLive = false;
  state.drawerReplayPlaying = true;
  void ensureDrawerReplayStates(swarm.id, swarm.messages);
  if (state.drawerReplayTimer !== null) window.clearInterval(state.drawerReplayTimer);
  state.drawerReplayTimer = window.setInterval(() => {
    const list = state.snapshot?.swarm?.messages ?? [];
    if (state.drawerReplayIdx >= list.length) {
      stopDrawerReplay();
      state.drawerReplayLive = true;
      renderDrawerGraph();
      return;
    }
    state.drawerReplayIdx += 1;
    renderDrawerGraph();
  }, 1050);
  renderDrawerGraph();
}

function setDrawerReplayIdx(idx: number): void {
  const swarm = state.snapshot?.swarm;
  const len = swarm?.messages.length ?? 0;
  stopDrawerReplay();
  if (len === 0) {
    state.drawerReplayIdx = 0;
    state.drawerReplayLive = true;
  } else {
    state.drawerReplayIdx = Math.max(1, Math.min(idx, len));
    state.drawerReplayLive = state.drawerReplayIdx >= len;
    if (!state.drawerReplayLive && swarm) {
      void ensureDrawerReplayStates(swarm.id, swarm.messages);
    }
  }
  renderDrawerGraph();
}

function renderDrawerGraph(): void {
  const swarm = state.snapshot?.swarm;
  const isVisible = Boolean(state.drawerSwarmId && swarm && swarm.id === state.drawerSwarmId && state.drawerTab === 'graph' && !document.hidden);
  if (!swarm || swarm.id !== state.drawerSwarmId) {
    drawerGraph?.setVisible(false);
    return;
  }

  const built = buildDrawerSwarmNeuralInput({
    swarm,
    replayLive: state.drawerReplayLive,
    replayIdx: state.drawerReplayIdx,
    replayStatesBySeq: state.drawerReplayStates,
    showKilled: state.drawerShowKilled,
    hideInactive: state.drawerHideInactive,
    expandAll: state.drawerExpandAll,
    showTasks: state.drawerShowTasks,
    searchQuery: state.drawerGraphSearch,
    collapsedTeams: state.drawerCollapsedTeams,
    collapsedTasks: state.drawerCollapsedTasks,
    selectedNodeId: state.drawerSelectedNode,
    selectedEdgeKey: state.drawerSelectedEdge,
    selectedTaskId: state.drawerSelectedTask,
  });

  state.drawerNodeById = new Map(built.input.nodes.map((n) => [n.id, n]));
  state.drawerEdgeById = new Map(built.input.edges.map((e) => [e.key, e]));
  state.drawerTaskById = new Map(built.input.tasks.map((t) => [t.id, t]));
  state.drawerTeamById = new Map(built.input.teams.map((t) => [t.id, t]));
  state.drawerTeamIds = built.teamIds;
  state.drawerSlicedMsgs = built.effectiveIdx > 0 ? swarm.messages.slice(0, built.effectiveIdx) : [];

  // Sync replay controls cleanly in place (zero DOM replacement of canvas!)
  const { currentMsg, effectiveIdx, totalMsgs, killedAtStep } = built;
  const slider = $<HTMLInputElement>('dr-slider');
  slider.min = totalMsgs > 0 ? '1' : '0';
  slider.max = String(totalMsgs);
  slider.value = String(effectiveIdx);
  slider.disabled = totalMsgs === 0;
  const pct = totalMsgs <= 1 ? (totalMsgs === 1 ? 100 : 0) : Math.round(((effectiveIdx - 1) / (totalMsgs - 1)) * 100);
  slider.style.setProperty('--pct', `${Math.max(0, Math.min(100, pct))}%`);

  $<HTMLButtonElement>('dr-start').disabled = totalMsgs === 0 || effectiveIdx <= 1;
  $<HTMLButtonElement>('dr-prev').disabled = totalMsgs === 0 || effectiveIdx <= 1;
  $<HTMLButtonElement>('dr-next').disabled = totalMsgs === 0 || effectiveIdx >= totalMsgs;
  const playBtn = $<HTMLButtonElement>('dr-play');
  playBtn.disabled = totalMsgs === 0;
  playBtn.innerHTML = state.drawerReplayPlaying
    ? '<svg class="ic" viewBox="0 0 16 16"><rect class="fill" x="4" y="3.5" width="3" height="9" rx="0.8"/><rect class="fill" x="9" y="3.5" width="3" height="9" rx="0.8"/></svg>'
    : '<svg class="ic" viewBox="0 0 16 16"><path class="fill" d="M5 3.6v8.8a.4.4 0 0 0 .62.34l7-4.4a.4.4 0 0 0 0-.68l-7-4.4A.4.4 0 0 0 5 3.6z"/></svg>';

  $('dr-live').classList.toggle('on', state.drawerReplayLive);
  $('dr-counter').textContent = totalMsgs === 0 ? '0 / 0' : `#${currentMsg?.seq ?? effectiveIdx} · ${effectiveIdx}/${totalMsgs}`;
  $('dr-killed-lbl').textContent = `Killed (${killedAtStep})`;

  // Sync Collapse all & Tasks buttons
  const colBtn = $('dg-collapse-all');
  if (built.teamIds.length === 0) {
    colBtn.classList.add('hidden');
  } else {
    const allCol = built.teamIds.every((id) => state.drawerCollapsedTeams.has(id));
    colBtn.classList.remove('hidden');
    colBtn.textContent = allCol ? 'Expand all' : 'Collapse all';
    colBtn.classList.toggle('is-on', allCol);
  }
  const tasksBtn = $('dg-tasks');
  tasksBtn.classList.toggle('hidden', built.input.tasks.length === 0);
  tasksBtn.classList.toggle('is-on', state.drawerShowTasks);
  tasksBtn.textContent = built.input.tasks.length > 0 ? `Tasks (${built.input.tasks.length})` : 'Tasks';

  $('dg-empty').classList.toggle('hidden', built.input.nodes.length > 0);

  // Update fixed-height bottom message caption bar BEFORE graph resize/setData so fitToView measures post-caption stage height!
  const cap = $('dr-caption');
  if (!currentMsg) {
    cap.classList.add('hidden');
  } else {
    cap.classList.remove('hidden');
    const recips = [
      ...(currentMsg.all ? ['@all'] : []),
      ...(currentMsg.groupMentions ?? []).map((g) => `@#${g}`),
      ...(currentMsg.mentions ?? []).map((x) => `@${x}`),
    ];
    cap.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px;flex-wrap:wrap;">
        <div class="title-row">
          <span class="pill mono">#${currentMsg.seq}</span>
          <strong>@${esc(currentMsg.agent)}</strong>
          ${currentMsg.channel && currentMsg.channel !== 'main' ? `<span class="pill ${channelStyle(currentMsg.channel)}">#${esc(currentMsg.channel)}</span>` : ''}
          ${recips.length ? `<span class="muted text-xs">→ ${esc(recips.join(' '))}</span>` : ''}
        </div>
        <span class="muted text-xs">${esc(relTime(currentMsg.time))}</span>
      </div>
      <div class="cc-md">${renderChatMarkdown(currentMsg.text.slice(0, 600), { copyButtons: false })}</div>
    `;
  }

  syncGraphHudClearance($('drawer-graph-stage'));
  const ng = ensureDrawerGraph();
  ng.setVisible(isVisible);
  if (isVisible) ng.resize();
  ng.setData(built.input);

  renderDrawerGraphDetail(swarm);
}

function renderDrawerGraphDetail(swarm: SwarmSnapshot['swarm'] | null): void {
  const det = $('dg-detail');
  syncGraphHudClearance($('drawer-graph-stage'));
  const hide = (): void => {
    det.classList.add('hidden');
    det.innerHTML = '';
    state.drawerDetailSig = '';
    state.drawerDetailTargetKey = '';
  };

  if (!swarm || swarm.id !== state.drawerSwarmId) {
    hide();
    return;
  }

  const groupMap = new Map((swarm.groups ?? []).map((g) => [g.id, g]));
  const slicedMsgs = state.drawerSlicedMsgs;

  // 1. Selected Node
  if (state.drawerSelectedNode) {
    const sel = state.drawerNodeById.get(state.drawerSelectedNode);
    if (!sel) {
      state.drawerSelectedNode = null;
      hide();
      return;
    }

    // 1a. Collapsed Team Orb
    if (sel.kind === 'cluster' && sel.clusterMeta) {
      const cm = sel.clusterMeta;
      const teamMembers = swarm.members.filter((m) => m.group === cm.teamId && (state.drawerShowKilled || !m.killed));
      const chMsgs = slicedMsgs
        .filter((m) => m.channel === cm.teamId || (m.groupMentions ?? []).includes(cm.teamId))
        .slice(-10);

      const pinnedHtml = `
        <div class="ng-detail-pinned">
          <div class="ng-detail-head">
            <div class="ng-detail-title">
              <span style="width:9px;height:9px;border-radius:3px;background:${esc(sel.teamColor)};flex:none;display:inline-block;"></span>
              <strong>${esc(cm.label)}</strong>
              <span class="pill mono">#${esc(cm.teamId)}</span>
            </div>
            <button type="button" class="ng-detail-close" data-dg-close="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
          </div>
          <div class="ng-detail-stats mono">
            <span>${cm.memberCount} visible${cm.workingCount ? ` · ${cm.workingCount} working` : ''}${cm.pastCount ? ` · +${cm.pastCount} past` : ''}</span>
            ${cm.leadName ? `<span>lead @${esc(cm.leadName)}</span>` : ''}
          </div>
          ${sel.focus ? `<div class="ng-detail-focus">${esc(sel.focus)}</div>` : ''}
          <div class="ng-detail-actions">
            <button type="button" class="btn btn-primary btn-sm" data-dg-expand-team="${esc(cm.teamId)}">Expand team</button>
            <button type="button" class="btn btn-ghost btn-sm" data-dg-open-board="1">Swarm Board</button>
          </div>
        </div>`;

      const membersHtml = teamMembers
        .map(
          (m) => `
          <div class="ng-member-row">
            <div class="ng-member-row-head">
              <span class="title-row" style="gap:5px;">
                <span class="status-dot ${dotClass(m.status)}"></span>
                <strong>@${esc(m.name)}</strong>
                <span class="muted text-xs mono">${m.steps}s · ${m.posts}p</span>
              </span>
              <button type="button" class="btn btn-ghost btn-sm" data-dg-expand-pick="${esc(`${cm.teamId}:${m.name}`)}">Chat →</button>
            </div>
            ${m.focus ? `<div class="ng-detail-focus">${esc(m.focus)}</div>` : ''}
          </div>`,
        )
        .join('');

      const msgsHtml =
        chMsgs.length > 0
          ? `<div class="ng-turn-div"><span>#${esc(cm.teamId)} recent posts</span></div>` +
            renderGraphBoardMessagesHtml(chMsgs, groupMap, { showSeqJump: true })
          : '';

      const sig = JSON.stringify([
        'dg-cluster',
        cm.teamId,
        cm.memberCount,
        cm.workingCount,
        teamMembers.map((m) => `${m.name}:${m.status}:${m.steps}`),
        chMsgs.length,
        chMsgs[chMsgs.length - 1]?.seq ?? 0,
      ]);
      patchDetailSidebar(
        det,
        `cluster:${cm.teamId}`,
        sig,
        `${pinnedHtml}<div class="ng-detail-feed-bar"><span>Team members (${teamMembers.length})</span></div><div class="ng-detail-chat">${membersHtml}${msgsHtml}</div>`,
        { isFleet: false, autoScrollBottom: false },
      );
      return;
    }

    // 1b. Root Coordinator Node
    if (sel.id === 'coordinator' || sel.tier === 'coordinator') {
      const coordMsgs = slicedMsgs
        .filter((m) => m.agent === 'coordinator' || m.mentions.includes('coordinator'))
        .slice(-16);

      const pinnedHtml = `
        <div class="ng-detail-pinned">
          <div class="ng-detail-head">
            <div class="ng-detail-title">
              <span class="status-dot dot-working"></span>
              <span class="rt-badge is-gemini" style="padding:1px 6px;">${GEMINI_ICON_SVG}<span>Gemini</span></span>
              <strong>@coordinator</strong>
              <span class="pill pill-lead">root</span>
            </div>
            <button type="button" class="ng-detail-close" data-dg-close="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
          </div>
          <div class="ng-detail-stats mono">
            <span>Swarm coordinator</span>
            <span>${sel.posts} posts${sel.broadcastCount ? ` · @all ×${sel.broadcastCount}` : ''}</span>
          </div>
          <div class="ng-detail-actions">
            <button type="button" class="btn btn-primary btn-sm" data-dg-open-board="1">Swarm Board</button>
          </div>
        </div>`;

      const sig = JSON.stringify(['dg-coord', sel.posts, coordMsgs.length, coordMsgs[coordMsgs.length - 1]?.seq ?? 0]);
      patchDetailSidebar(
        det,
        'node:coordinator',
        sig,
        `${pinnedHtml}<div class="ng-detail-feed-bar"><span>Board messages (${coordMsgs.length})</span></div><div class="ng-detail-chat">${renderGraphBoardMessagesHtml(coordMsgs, groupMap, { showSeqJump: true, emptyText: 'No messages with @coordinator yet.' })}</div>`,
        { isFleet: false, autoScrollBottom: true },
      );
      return;
    }

    // 1c. Worker Actor Node — Pinned Compact Stats + Scrollable Chat-Style Last Turns!
    const isWorking = sel.status === 'working' || sel.status === 'starting';
    ensureGraphWorkerDetail(swarm.id, sel.name, 'drawer', isWorking);
    const cache = getGraphWorkerCache(swarm.id, sel.name);
    const boardMsgs = slicedMsgs
      .filter(
        (m) =>
          m.agent === sel.name ||
          m.mentions.includes(sel.name) ||
          (m.viaGroup ?? []).includes(sel.name),
      )
      .slice(-14);

    const actionsHtml = [
      `<button type="button" class="btn btn-primary btn-sm" data-peek-worker="${esc(sel.name)}">Open Inspector →</button>`,
      `<button type="button" class="btn btn-ghost btn-sm" data-dg-open-board="1">Swarm Board</button>`,
      sel.artifactCount > 0
        ? `<button type="button" class="btn btn-ghost btn-sm" data-dg-open-reports="${esc(sel.name)}">Reports (${sel.artifactCount})</button>`
        : '',
      !sel.killed && !isWorking && sel.contextUsed > 0
        ? `<button type="button" class="btn btn-ghost btn-sm" data-worker-act="compact" data-worker="${esc(sel.name)}" data-swarm-id="${esc(swarm.id)}">Compact</button>`
        : '',
      isWorking
        ? `<button type="button" class="btn btn-sm" data-worker-act="interrupt" data-worker="${esc(sel.name)}" data-swarm-id="${esc(swarm.id)}">Stop</button>`
        : '',
    ]
      .filter(Boolean)
      .join('');

    const pinnedHtml = renderAgentPinnedHeaderHtml({
      node: sel,
      swarmId: swarm.id,
      closeAttr: 'data-dg-close',
      actionsHtml,
    });

    const hasBoardTab = boardMsgs.length > 0;
    const feedMode: GraphSidebarFeedMode = hasBoardTab ? state.graphSidebarFeedMode : 'turns';
    const evCount = cache?.detail?.events.length ?? 0;
    const feedBarHtml = `
      <div class="ng-detail-feed-bar">
        <span>${feedMode === 'board' ? `Board posts (${boardMsgs.length})` : `Recent turns${evCount > 0 ? ` · ${evCount} events` : ''}`}</span>
        ${
          hasBoardTab
            ? `<div class="segmented" role="group" aria-label="Agent activity">
                <button type="button" class="seg-btn${feedMode === 'turns' ? ' active' : ''}" data-graph-feed-mode="turns">Turns</button>
                <button type="button" class="seg-btn${feedMode === 'board' ? ' active' : ''}" data-graph-feed-mode="board">Board (${boardMsgs.length})</button>
              </div>`
            : ''
        }
      </div>`;

    const chatHtml =
      feedMode === 'board'
        ? renderGraphBoardMessagesHtml(boardMsgs, groupMap, { showSeqJump: true })
        : renderGraphChatTurnsHtml({
            workerName: sel.name,
            swarmId: swarm.id,
            cache,
            fallbackBoardMsgs: boardMsgs,
            groupMap,
            scopePrefix: `dg:${swarm.id}:${sel.name}`,
            showSeqJump: true,
          });

    const lastEv = cache?.detail?.events[cache.detail.events.length - 1];
    const sig = JSON.stringify([
      'dg-worker',
      swarm.id,
      sel.name,
      sel.status,
      sel.steps,
      sel.posts,
      sel.contextUsed,
      sel.contextMax,
      sel.activity,
      sel.focus,
      sel.artifactCount,
      feedMode,
      cache?.loading ?? false,
      cache?.error ?? '',
      evCount,
      lastEv?.id ?? '',
      cache?.detail?.liveDraft ?? '',
      boardMsgs.length,
      boardMsgs[boardMsgs.length - 1]?.seq ?? 0,
    ]);

    patchDetailSidebar(
      det,
      `node:${sel.name}`,
      sig,
      `${pinnedHtml}${feedBarHtml}<div class="ng-detail-chat">${chatHtml}</div>`,
      { isFleet: false, autoScrollBottom: feedMode === 'turns' },
    );
    return;
  }

  // 2. Selected Edge
  if (state.drawerSelectedEdge) {
    const edge = state.drawerEdgeById.get(state.drawerSelectedEdge);
    if (!edge) {
      state.drawerSelectedEdge = null;
      hide();
      return;
    }

    const memberTeam = new Map(swarm.members.map((m) => [m.name, m.group]));
    const matchesEnd = (actor: string, endpoint: string): boolean => {
      if (endpoint.startsWith('#')) {
        return memberTeam.get(actor) === endpoint.slice(1);
      }
      return actor === endpoint;
    };
    const edgeMsgs = slicedMsgs
      .filter((m) => {
        if (!matchesEnd(m.agent, edge.from)) return false;
        const targets = [
          ...m.mentions,
          ...(m.viaGroup ?? []),
          ...(state.drawerExpandAll && m.all
            ? ['coordinator', ...swarm.members.map((x) => x.name)]
            : []),
        ];
        return targets.some((t) => matchesEnd(t, edge.to));
      })
      .slice(-16);

    const parts = [
      edge.direct ? `${edge.direct} direct` : null,
      edge.viaGroup ? `${edge.viaGroup} @#group` : null,
      edge.viaAll ? `${edge.viaAll} @all` : null,
    ].filter(Boolean);

    const pinnedHtml = `
      <div class="ng-detail-pinned">
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <strong>${edge.from.startsWith('#') ? esc(edge.from) : `@${esc(edge.from)}`} → ${edge.to.startsWith('#') ? esc(edge.to) : `@${esc(edge.to)}`}</strong>
            <span class="pill mono">${edge.count} msg${edge.count === 1 ? '' : 's'}</span>
          </div>
          <button type="button" class="ng-detail-close" data-dg-close="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
        </div>
        ${parts.length ? `<div class="ng-detail-stats">${esc(parts.join(' · '))}</div>` : ''}
        <div class="ng-detail-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-dg-open-board="1">Swarm Board</button>
        </div>
      </div>`;

    const sig = JSON.stringify(['dg-edge', edge.key, edge.count, edgeMsgs.length, edgeMsgs[edgeMsgs.length - 1]?.seq ?? 0]);
    patchDetailSidebar(
      det,
      `edge:${edge.key}`,
      sig,
      `${pinnedHtml}<div class="ng-detail-feed-bar"><span>Messages (${edgeMsgs.length})</span></div><div class="ng-detail-chat">${renderGraphBoardMessagesHtml(edgeMsgs, groupMap, { showSeqJump: true, emptyText: 'No messages yet.' })}</div>`,
      { isFleet: false, autoScrollBottom: true },
    );
    return;
  }

  // 3. Selected Task Tabula
  if (state.drawerSelectedTask) {
    const tk = state.drawerTaskById.get(state.drawerSelectedTask);
    if (!tk) {
      state.drawerSelectedTask = null;
      hide();
      return;
    }
    const isCollapsedTeam = Boolean(tk.teamId && state.drawerCollapsedTeams.has(tk.teamId));
    const assigned = tk.teamId
      ? swarm.members.filter((m) => m.group === tk.teamId && (state.drawerShowKilled || !m.killed))
      : tk.connectedNodeIds
          .map((id) => swarm.members.find((m) => m.name === id))
          .filter((m): m is (typeof swarm.members)[number] => Boolean(m));
    const singleSolo = !tk.teamId && assigned.length === 1 ? assigned[0] : null;
    const statusCls =
      tk.status === 'working' ? 'pill-ok' : tk.status === 'approval' ? 'pill-warn' : tk.status === 'error' ? 'pill-err' : '';

    const actionsHtml = [
      singleSolo ? `<button type="button" class="btn btn-primary btn-sm" data-peek-worker="${esc(singleSolo.name)}">Open Inspector →</button>` : '',
      isCollapsedTeam ? `<button type="button" class="btn btn-primary btn-sm" data-dg-expand-team="${esc(tk.teamId)}">Expand team</button>` : '',
      `<button type="button" class="btn btn-ghost btn-sm" data-dg-open-board="1">Swarm Board</button>`,
    ]
      .filter(Boolean)
      .join('');

    const pinnedHtml = `
      <div class="ng-detail-pinned">
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <span style="width:9px;height:9px;border-radius:3px;background:${esc(tk.color)};flex:none;display:inline-block;"></span>
            <strong>${esc(tk.title)}</strong>
            ${tk.teamId ? `<span class="pill mono">#${esc(tk.teamId)}</span>` : ''}
            <span class="pill ${statusCls}">${esc(tk.status)}</span>
          </div>
          <button type="button" class="ng-detail-close" data-dg-close="1" aria-label="Close sidebar" title="Close (Esc)">×</button>
        </div>
        <div class="ng-detail-stats mono">
          <span>${tk.workerCount} agent${tk.workerCount === 1 ? '' : 's'} · ${tk.workingCount} working</span>
          <span>${tk.stepsTotal} steps${tk.artifactCount ? ` · ${tk.artifactCount} reports` : ''}</span>
        </div>
        ${tk.subtitle ? `<div class="ng-detail-focus" title="${esc(tk.subtitle)}">${esc(tk.subtitle)}</div>` : ''}
        ${
          tk.ownedFiles.length > 0
            ? `<div class="ng-detail-pills">${tk.ownedFiles.slice(0, 4).map((f) => `<span class="pill mono">${esc(f)}</span>`).join('')}${tk.ownedFiles.length > 4 ? `<span class="pill">+${tk.ownedFiles.length - 4}</span>` : ''}</div>`
            : ''
        }
        <div class="ng-detail-actions">${actionsHtml}</div>
      </div>`;

    const memberRows = assigned
      .map((m) => {
        const pickAttr = isCollapsedTeam
          ? `data-dg-expand-pick="${esc(`${tk.teamId}:${m.name}`)}"`
          : `data-dg-select-node="${esc(m.name)}"`;
        return `
          <div class="ng-member-row">
            <div class="ng-member-row-head">
              <span class="title-row" style="gap:5px;">
                <span class="status-dot ${dotClass(m.status)}"></span>
                <strong>@${esc(m.name)}</strong>
                <span class="muted text-xs mono">${m.steps}s · ${m.posts}p</span>
              </span>
              <button type="button" class="btn btn-ghost btn-sm" ${pickAttr}>Chat →</button>
            </div>
            ${m.focus ? `<div class="ng-detail-focus">${esc(m.focus)}</div>` : ''}
          </div>`;
      })
      .join('');

    const teamMsgs = tk.teamId
      ? slicedMsgs.filter((m) => m.channel === tk.teamId || (m.groupMentions ?? []).includes(tk.teamId)).slice(-8)
      : singleSolo
        ? slicedMsgs.filter((m) => m.agent === singleSolo.name || m.mentions.includes(singleSolo.name)).slice(-8)
        : [];
    const msgsHtml =
      teamMsgs.length > 0
        ? `<div class="ng-turn-div"><span>Recent updates</span></div>` +
          renderGraphBoardMessagesHtml(teamMsgs, groupMap, { showSeqJump: true })
        : '';

    const sig = JSON.stringify([
      'dg-task',
      tk.id,
      tk.status,
      tk.stepsTotal,
      assigned.map((m) => `${m.name}:${m.status}:${m.steps}`),
      teamMsgs.length,
      teamMsgs[teamMsgs.length - 1]?.seq ?? 0,
    ]);
    patchDetailSidebar(
      det,
      `task:${tk.id}`,
      sig,
      `${pinnedHtml}<div class="ng-detail-feed-bar"><span>Assigned agents (${assigned.length})</span></div><div class="ng-detail-chat">${memberRows}${msgsHtml}</div>`,
      { isFleet: false, autoScrollBottom: false },
    );
    return;
  }

  hide();
}

// ============================================================================
// Main Render (Header, KPIs, Quota, Fleet Cards, Global Graph, Usage, Drawer)
// ============================================================================

function renderAll(): void {
  const snap = state.snapshot;
  if (!snap) return;

  const { nonArchived, activeSwarms, attentionSwarms, archivedSwarms, filtered } = getFilteredSwarms();
  const totalWorking = nonArchived.reduce((acc, s) => acc + s.activeCount, 0);
  const totalFleetTokens = nonArchived.reduce((acc, s) => acc + (s.tokenTotals?.total ?? 0), 0);

  // Header & runtime pills
  const pill = $('codex-pill');
  if (snap.codex) {
    pill.innerHTML = `${CODEX_ICON_SVG} codex ${esc(snap.codex.version)}`;
    pill.className = `pill ${snap.codexConnected ? 'pill-ok' : ''}`;
    pill.title = `${snap.codex.path} (${snap.codex.source})`;
  } else {
    pill.textContent = 'codex standby';
  }
  const gemini = snap.runtimes?.gemini;
  const geminiPill = $('gemini-pill');
  geminiPill.className = gemini?.available ? 'pill pill-gemini' : 'pill hidden';
  geminiPill.innerHTML = `${GEMINI_ICON_SVG} agy ${esc(gemini?.version ?? '')}`.trim();
  geminiPill.title = gemini?.path ?? '';

  const claude = snap.runtimes?.claude;
  const claudePill = $('claude-pill');
  claudePill.className = claude?.available ? 'pill pill-claude' : 'pill hidden';
  claudePill.innerHTML = `${CLAUDE_ICON_SVG} claude ${esc(claude?.version ?? '')}`.trim();
  claudePill.title = claude?.path ?? '';

  const fleetDot = $('fleet-dot');
  fleetDot.className =
    snap.allApprovals.length > 0
      ? 'status-dot dot-approval'
      : totalWorking > 0
        ? 'status-dot dot-working'
        : 'status-dot dot-idle';

  const modelPart =
    snap.models.length > 0
      ? `Models: ${snap.models.slice(0, 3).map((m) => m.id).join(', ')}${snap.models.length > 3 ? ` +${snap.models.length - 3}` : ''}`
      : '';
  const storagePart = snap.storageStats
    ? `${fmtBytes(snap.storageStats.diskBytes)} on disk · ${snap.storageStats.loadedBoards}/${snap.storageStats.swarms} boards loaded${snap.storageStats.worktreeCount > 0 ? ` · ${snap.storageStats.worktreeCount} worktree${snap.storageStats.worktreeCount === 1 ? '' : 's'}` : ''}`
    : '';
  $('models-summary').textContent = [modelPart, storagePart].filter(Boolean).join(' · ');

  // KPIs
  $('kpi-active-swarms').textContent = String(activeSwarms.length);
  $('kpi-working-agents').textContent = String(totalWorking);
  $('kpi-approvals').textContent = String(snap.allApprovals.length);
  $('kpi-total-swarms').textContent = String(nonArchived.length);
  $('kpi-fleet-tokens').textContent = fmtTokens(totalFleetTokens);
  $('kpi-approvals-card').classList.toggle('is-warn', snap.allApprovals.length > 0);
  const isFleetOrGraph = state.centerView === 'cards' || state.centerView === 'graph';
  $('kpi-strip').classList.toggle('hidden', !isFleetOrGraph);

  renderQuotaPanel(snap);

  // Navigation & Filter visibility
  $('cnt-active').textContent = String(activeSwarms.length);
  $('cnt-all').textContent = String(nonArchived.length);
  $('cnt-attention').textContent = String(attentionSwarms.length);
  $('cnt-archived').textContent = String(archivedSwarms.length);

  document.querySelectorAll<HTMLButtonElement>('.filter-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.filter === state.filter);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-center-view]').forEach((btn) => {
    const active = btn.dataset.centerView === state.centerView;
    btn.classList.toggle('active', active);
    if (btn.getAttribute('role') === 'tab') btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-graph-layout]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.graphLayout === state.graphLayout);
  });

  const isUsage = state.centerView === 'usage';
  const isPortfolio = state.centerView === 'portfolio';
  const isResources = state.centerView === 'resources';
  const isSettings = state.centerView === 'settings';
  const isManual = state.centerView === 'manual';
  const enteringUsage = isUsage && $('usage-view').classList.contains('hidden');
  const enteringPortfolio = isPortfolio && $('portfolio-view').classList.contains('hidden');
  const enteringResources = isResources && $('resources-view').classList.contains('hidden');
  const enteringSettings = isSettings && $('settings-view').classList.contains('hidden');
  $('fleet-search').classList.toggle('hidden', !isFleetOrGraph);
  $('fleet-filter-bar').classList.toggle('hidden', !isFleetOrGraph);
  $('global-graph-bar').classList.toggle('hidden', state.centerView !== 'graph');
  $('fleet-list').classList.toggle('hidden', state.centerView !== 'cards');
  $('global-graph-view').classList.toggle('hidden', state.centerView !== 'graph');
  $('usage-view').classList.toggle('hidden', !isUsage);
  $('portfolio-view').classList.toggle('hidden', !isPortfolio);
  $('resources-view').classList.toggle('hidden', !isResources);
  $('settings-view').classList.toggle('hidden', !isSettings);
  $('manual-view').classList.toggle('hidden', !isManual);

  // Global Approvals Inbox
  const apprBox = $('global-approvals');
  if (snap.allApprovals.length === 0) {
    apprBox.classList.add('hidden');
    apprBox.innerHTML = '';
  } else {
    apprBox.classList.remove('hidden');
    apprBox.innerHTML = `
      <div class="approvals-title">Pending Approvals (${snap.allApprovals.length})</div>
      ${snap.allApprovals
        .map(
          (a) => `
          <div class="approval-row">
            <div>
              <strong>${esc(a.swarmTitle)}</strong> · <strong>@${esc(a.worker)}</strong>
              ${a.runtime ? `<span class="pill ${a.runtime === 'claude' ? 'pill-claude' : a.runtime === 'gemini' ? 'pill-gemini' : ''}">${esc(a.runtime)}</span>` : ''}
              <span class="pill pill-warn">${esc(a.kind)}</span>
              <div class="text-xs">${esc(a.summary)}</div>
            </div>
            <div class="approval-actions">
              <button class="btn btn-primary btn-sm" data-appr-act="approve" data-appr-id="${esc(a.id)}" data-swarm-id="${esc(a.swarmId)}">Approve</button>
              ${a.kind !== 'user_input' ? `<button class="btn btn-sm" data-appr-act="approve_session" data-appr-id="${esc(a.id)}" data-swarm-id="${esc(a.swarmId)}" title="Approve for this session">For session</button>` : ''}
              <button class="btn btn-danger btn-sm" data-appr-act="decline" data-appr-id="${esc(a.id)}" data-swarm-id="${esc(a.swarmId)}">Decline</button>
            </div>
          </div>
        `,
        )
        .join('')}
    `;
  }

  // View 1: Fleet Cards
  if (state.centerView === 'cards') {
    fleetGraph?.setVisible(false);
    for (const r of gridGraphs.values()) r.graph.setVisible(false);
    renderFleetCards(filtered, nonArchived.length);
  } else if (state.centerView === 'graph') {
    renderGlobalGraphView();
  } else if (state.centerView === 'usage') {
    fleetGraph?.setVisible(false);
    for (const r of gridGraphs.values()) r.graph.setVisible(false);
    // Fleet snapshots must not replace the chart while the user is inspecting it.
    if (enteringUsage) renderUsageView();
  } else if (state.centerView === 'portfolio') {
    fleetGraph?.setVisible(false);
    for (const r of gridGraphs.values()) r.graph.setVisible(false);
    if (enteringPortfolio) renderPortfolioView();
  } else if (state.centerView === 'resources') {
    fleetGraph?.setVisible(false);
    for (const r of gridGraphs.values()) r.graph.setVisible(false);
    if (enteringResources) renderResourcesView();
  } else if (state.centerView === 'settings') {
    fleetGraph?.setVisible(false);
    for (const r of gridGraphs.values()) r.graph.setVisible(false);
    if (enteringSettings) renderSettingsView();
  } else if (state.centerView === 'manual') {
    fleetGraph?.setVisible(false);
    for (const r of gridGraphs.values()) r.graph.setVisible(false);
    renderManualView();
  }

  if (state.drawerSwarmId) {
    renderDrawer();
  }
}

function renderFleetCards(list: SwarmSummaryItem[], nonArchivedCount: number): void {
  const fleetEl = $('fleet-list');
  if (list.length === 0) {
    fleetEl.innerHTML = `
      <div class="empty-box">
        <div style="font-weight:600;color:var(--fg);margin-bottom:6px;">
          ${state.filter === 'active' && nonArchivedCount > 0 ? 'No matching active swarms.' : 'No matching swarms.'}
        </div>
        <div class="text-xs">
          Start a swarm in any Antigravity chat.
        </div>
        ${state.filter === 'active' && nonArchivedCount > 0 ? `<div style="margin-top:12px;"><button class="btn btn-sm" data-set-filter="all">Show all (${nonArchivedCount})</button></div>` : ''}
      </div>
    `;
    return;
  }

  fleetEl.innerHTML = list
    .map((s) => {
      const convLabel = s.conversationTitle || (s.conversationId ? `chat ${s.conversationId.slice(0, 8)}…` : 'No linked chat');
      const workerChips =
        s.workerPreviews.length > 0
          ? s.workerPreviews
              .map((w: WorkerPreview) => {
                const rt = rtOf(w.runtime);
                const tip = [w.group ? `#${w.group}` : '', w.focus, w.activity || w.status].filter(Boolean).join(' · ');
                return `
                  <span class="worker-chip is-${rt}" title="${esc(tip)}">
                    <span class="status-dot ${dotClass(w.status)}"></span>
                    ${rtIcon(rt)}
                    <span>@${esc(w.name)}</span>
                    ${w.tier === 'sub_orchestrator' ? '<span class="pill pill-lead">lead</span>' : ''}
                    ${w.tier === 'overseer' ? '<span class="pill pill-overseer">overseer</span>' : ''}
                    ${w.group ? `<span class="group-tag">#${esc(w.group)}</span>` : ''}
                    <span class="muted">${esc(w.model.replace(/^gpt-/, ''))}</span>
                  </span>
                `;
              })
              .join('')
          : `<span class="muted text-xs">${s.workerCount ? `${s.workerCount} worker${s.workerCount === 1 ? '' : 's'}` : 'No active workers'}</span>`;

      const tokTotal = s.tokenTotals?.total ?? 0;

      return `
        <article class="swarm-card${s.archived ? ' is-archived' : ''}">
          <div class="card-head">
            <div style="min-width:0;">
              <div class="title-row">
                <span class="status-dot ${swarmDot(s)}"></span>
                <span class="card-title">${esc(s.title)}</span>
              </div>
              <div class="card-sub mono">${esc(s.workspaceDir)}</div>
            </div>
            <span class="muted text-xs" style="white-space:nowrap;">${esc(relTime(s.updatedAt))}</span>
          </div>

          <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
            <span class="pill ${s.activeCount > 0 ? 'pill-ok' : ''}">${s.activeCount} working · ${s.waitingCount} idle</span>
            ${s.approvalCount > 0 ? `<span class="pill pill-warn">${s.approvalCount} approval${s.approvalCount === 1 ? '' : 's'}</span>` : ''}
            ${s.erroredCount > 0 ? `<span class="pill pill-err">${s.erroredCount} error${s.erroredCount === 1 ? '' : 's'}</span>` : ''}
            ${(s.attentionCount ?? 0) > 0 ? `<span class="pill pill-warn">${s.attentionCount} alert${s.attentionCount === 1 ? '' : 's'}</span>` : ''}
            <span class="pill">${s.postCount} posts</span>
            ${s.budgetGuard && s.budgetGuard !== 'off' ? `<span class="pill ${s.budgetGuard === 'enforce' ? 'pill-warn' : 'pill-accent'}" title="Quota budget guardrail">guard: ${esc(s.budgetGuard)}</span>` : ''}
            ${tokTotal > 0 ? `<span class="pill mono" title="Total tokens across workers">${esc(fmtTokens(tokTotal))} tok</span>` : ''}
            ${telemetryBadges(s)}
            ${s.hierarchical && s.leadCount ? `<span class="pill pill-lead">${s.leadCount} lead${s.leadCount === 1 ? '' : 's'}</span>` : ''}
            ${s.hierarchical && s.overseerCount ? `<span class="pill pill-overseer">${s.overseerCount} overseer${s.overseerCount === 1 ? '' : 's'}</span>` : ''}
            ${
              s.runtimeCounts && (s.runtimeCounts.gemini > 0 || (s.runtimeCounts.claude ?? 0) > 0)
                ? `<span class="pill ${s.runtimeCounts.claude && !s.runtimeCounts.gemini ? 'pill-claude' : 'pill-gemini'}">${[
                    s.runtimeCounts.codex ? `${s.runtimeCounts.codex} Codex` : '',
                    s.runtimeCounts.gemini ? `${s.runtimeCounts.gemini} Gemini` : '',
                    s.runtimeCounts.claude ? `${s.runtimeCounts.claude} Claude` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}</span>`
                : ''
            }
            ${
              s.conversationId
                ? `<button class="pill pill-accent" style="cursor:pointer;" data-copy-conv="${esc(s.conversationId)}" title="Copy chat link">Chat: ${esc(convLabel)}</button>`
                : `<span class="pill">${esc(convLabel)}</span>`
            }
          </div>

          <div class="worker-chips">${workerChips}</div>

          ${s.lastPost ? `<div class="last-post"><strong>#${s.lastPost.seq} @${esc(s.lastPost.agent)}:</strong> ${esc(s.lastPost.text)}</div>` : ''}

          <div class="card-footer">
            <div class="card-actions">
              <button class="btn btn-primary btn-sm" data-open-drawer="${esc(s.id)}">Inspect</button>
              <button class="btn btn-sm" data-open-drawer-graph="${esc(s.id)}">Graph</button>
              ${(s.artifactCount ?? 0) > 0 ? `<button class="btn btn-sm" data-open-drawer-reports="${esc(s.id)}">Reports (${s.artifactCount})</button>` : ''}
              ${s.activeCount > 0 ? `<button class="btn btn-danger btn-sm" data-kill-all="${esc(s.id)}">Stop all</button>` : ''}
              <button class="btn btn-ghost btn-sm" data-toggle-archive="${esc(s.id)}" data-archived="${s.archived ? '1' : '0'}">${s.archived ? 'Restore' : 'Archive'}</button>
              <select class="select select-sm" data-swarm-budget-guard="${esc(s.id)}" aria-label="Budget guard for ${esc(s.title)}" title="Quota budget guard (off / warn / enforce)">
                <option value="off"${(s.budgetGuard ?? 'off') === 'off' ? ' selected' : ''}>Guard: off</option>
                <option value="warn"${s.budgetGuard === 'warn' ? ' selected' : ''}>Guard: warn</option>
                <option value="enforce"${s.budgetGuard === 'enforce' ? ' selected' : ''}>Guard: enforce</option>
              </select>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

// ============================================================================
// Upgraded Slide-Over Peek Drawer (Board / Members / Reports / Graph / Inspector)
// ============================================================================

function renderDiffHtml(diffText: string): string {
  return diffText
    .split('\n')
    .map((line) => {
      const safe = esc(line);
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${safe}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${safe}</span>`;
      if (line.startsWith('@@')) return `<span class="diff-hunk">${safe}</span>`;
      return safe;
    })
    .join('\n');
}

function renderDrawer(loading = false): void {
  const backdrop = $('drawer-backdrop');
  const panel = $('drawer-panel');
  const swarm = state.snapshot?.swarm;
  if (!state.drawerSwarmId) {
    backdrop.classList.add('hidden');
    drawerGraph?.setVisible(false);
    return;
  }
  backdrop.classList.remove('hidden');
  panel.classList.toggle('is-wide', state.drawerWide);

  const body = $('drawer-body');
  const graphPane = $('drawer-graph-pane');
  const summary = state.snapshot?.swarms.find((s) => s.id === state.drawerSwarmId);

  if (!swarm || swarm.id !== state.drawerSwarmId) {
    stopDrawerReplay();
    drawerGraph?.setVisible(false);
    graphPane.classList.add('hidden');
    body.classList.remove('hidden');
    $('drawer-title').textContent = summary?.title ?? 'Swarm';
    $('drawer-meta').textContent = summary?.workspaceDir ?? '';
    $('drawer-dot').className = 'status-dot dot-idle';
    $('drawer-conv-banner').classList.add('hidden');
    body.innerHTML = loading
      ? '<div class="muted text-xs">Loading swarm…</div>'
      : '<div class="muted text-xs">Swarm details unavailable. <button class="btn btn-sm" data-retry-drawer>Retry</button></div>';
    return;
  }

  $('drawer-title').textContent = swarm.title;
  const pending = swarm.proposals?.filter((p) => p.status === 'pending') ?? [];
  const aliveCount = swarm.members.filter((m) => !m.killed).length;
  $('dtab-cnt-board').textContent = String(swarm.totalMessages ?? swarm.messages.length);
  $('dtab-cnt-members').textContent = String(aliveCount);
  $('dtab-cnt-reports').textContent = String(swarm.artifacts?.length ?? 0);

  $('drawer-meta').innerHTML = `${esc(swarm.workspaceDir)} · #${swarm.head} ${telemetryBadges({
    artifactCount: summary?.artifactCount ?? swarm.artifacts?.length,
    pendingProposalCount: summary?.pendingProposalCount ?? pending.length,
    activeLockCount: summary?.activeLockCount ?? swarm.locks?.length,
  })}`;
  const working = swarm.members.filter((m) => !m.killed && (m.status === 'working' || m.status === 'starting')).length;
  $('drawer-dot').className = `status-dot ${swarm.approvals.length > 0 ? 'dot-approval' : working > 0 ? 'dot-working' : 'dot-waiting'}`;

  const banner = $('drawer-conv-banner');
  const guardMode = swarm.budgetGuard ?? 'off';
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <span style="display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;">
      ${swarm.conversationId ? `<span>Chat <strong>${esc(swarm.conversationTitle || swarm.conversationId)}</strong></span>` : '<span class="muted">Swarm controls</span>'}
      <select class="select select-sm" data-swarm-budget-guard="${esc(swarm.id)}" aria-label="Budget guard" title="Quota budget guard (off / warn / enforce)">
        <option value="off"${guardMode === 'off' ? ' selected' : ''}>Guard: off</option>
        <option value="warn"${guardMode === 'warn' ? ' selected' : ''}>Guard: warn</option>
        <option value="enforce"${guardMode === 'enforce' ? ' selected' : ''}>Guard: enforce</option>
      </select>
    </span>
    ${swarm.conversationId ? `<button class="btn btn-sm" data-copy-conv="${esc(swarm.conversationId)}">Copy chat link</button>` : ''}
  `;

  const locksStrip = $('drawer-locks-strip');
  const activeLocks = swarm.locks ?? [];
  const locksLabel = `<span class="locks-strip-label${activeLocks.length ? ' is-busy' : ''}">🔒 Locks${activeLocks.length ? ` (${activeLocks.length})` : ''}</span>`;
  const locksHtml =
    activeLocks.length === 0
      ? `${locksLabel}<span class="locks-strip-empty">None active</span>`
      : locksLabel +
        activeLocks
          .map((lock) => {
            const waitersTitle = lock.waiters.length
              ? `Waiting (${lock.waiters.length}) · ${lock.waiters.map((w) => '@' + w).join(', ')}`
              : 'No one waiting';
            return `<span class="lock-chip" title="${esc(`${lock.name} held by @${lock.holder} · ${waitersTitle}`)}">
              <span class="lock-chip-name">${esc(lock.name)}</span>
              <button type="button" class="lock-chip-owner" data-peek-worker="${esc(lock.holder)}" title="Inspect @${esc(lock.holder)}">@${esc(lock.holder)}</button>
              ${lock.waiters.length ? `<span class="lock-chip-waiters">+${lock.waiters.length}</span>` : ''}
              <button type="button" class="icon-btn" title="Force unlock ${esc(lock.name)}" aria-label="Force unlock ${esc(lock.name)}" data-unlock-name="${esc(lock.name)}" data-swarm-id="${esc(swarm.id)}">×</button>
            </span>`;
          })
          .join('');
  if (locksStrip.innerHTML !== locksHtml) locksStrip.innerHTML = locksHtml;

  document.querySelectorAll<HTMLButtonElement>('.dtab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.dtab === state.drawerTab);
  });

  if (state.drawerTab === 'graph') {
    body.classList.add('hidden');
    graphPane.classList.remove('hidden');
    renderDrawerGraph();
    return;
  }

  drawerGraph?.setVisible(false);
  graphPane.classList.add('hidden');
  body.classList.remove('hidden');

  const groupMap = new Map((swarm.groups ?? []).map((g) => [g.id, g]));
  const proposalHtml = pending.length
    ? `<div class="drawer-attention">
      ${pending
        .map(
          (p) => `
        <div class="drawer-attention-row">
          <div>
            <strong>@${esc(p.proposer)} proposes a split</strong> · ${esc(p.rationale)}
            <div class="muted text-xs">${p.slices.map((s) => esc(`${s.name} — ${s.focus}`)).join(' · ')}</div>
          </div>
          <div class="card-actions">
            <button class="btn btn-primary btn-sm" data-proposal-act="approve_split" data-proposal-id="${esc(p.id)}" data-swarm-id="${esc(swarm.id)}">Approve</button>
            <button class="btn btn-sm" data-proposal-act="reject_split" data-proposal-id="${esc(p.id)}" data-swarm-id="${esc(swarm.id)}">Reject</button>
          </div>
        </div>`,
        )
        .join('')}
    </div>`
    : '';

  const attentionItems: SystemAttentionItem[] = swarm.systemAttention ?? [];
  const attentionHtml =
    attentionItems.length > 0
      ? `<div class="drawer-attention">
          ${attentionItems
            .map((a) => {
              const member = swarm.members.find((m) => m.name === a.worker);
              const canCompact = a.kind === 'high_context' && member && !member.killed;
              return `
              <div class="drawer-attention-row">
                <div>
                  <span class="pill ${a.severity === 'high' ? 'pill-err' : 'pill-warn'}">${esc(a.kind === 'high_context' ? 'context' : a.kind)}</span>
                  <strong style="margin-left:4px;">@${esc(a.worker)}</strong>
                  <span style="margin-left:4px;">${esc(a.summary)}</span>
                </div>
                <div class="card-actions">
                  ${canCompact ? `<button class="btn btn-sm" data-worker-act="compact" data-worker="${esc(a.worker)}" data-swarm-id="${esc(swarm.id)}">Compact</button>` : ''}
                  <button class="btn btn-ghost btn-sm" data-peek-worker="${esc(a.worker)}">Inspector</button>
                </div>
              </div>`;
            })
            .join('')}
        </div>`
      : '';

  if (state.drawerTab === 'board') {
    state.drawerInspectorSig = '';
    renderDrawerBoard(body, swarm, groupMap, proposalHtml + attentionHtml);
  } else if (state.drawerTab === 'members') {
    state.drawerInspectorSig = '';
    renderDrawerMembers(body, swarm, groupMap, proposalHtml + attentionHtml);
  } else if (state.drawerTab === 'reports') {
    state.drawerInspectorSig = '';
    renderDrawerReports(body, swarm, proposalHtml);
  } else {
    renderDrawerInspector(body, swarm, groupMap, proposalHtml);
  }
}

function renderDrawerBoard(
  body: HTMLElement,
  swarm: NonNullable<SwarmSnapshot['swarm']>,
  groupMap: Map<string, SwarmGroup>,
  headerHtml: string,
): void {
  const channels = swarm.channels ?? [];
  if (channels.length < 2 || !channels.some((c) => c.id === state.drawerChannelFilter)) {
    state.drawerChannelFilter = '';
  }
  const selected = state.drawerChannelFilter;
  const messages = swarm.messages.filter((m) => !selected || (m.channel || 'main') === selected);
  const tabs =
    channels.length > 1
      ? `<div class="channel-tabs" role="group" aria-label="Board channels">
        <button class="pill" data-channel="" aria-pressed="${!selected}">All</button>
        ${channels
          .map(
            (c) => `<button class="pill ${channelStyle(c.id)}" data-channel="${esc(c.id)}" title="${esc(c.label)}" aria-pressed="${selected === c.id}">#${esc(c.id)} <span>${c.count}</span></button>`,
          )
          .join('')}
      </div>`
      : '';

  const contracts = swarm.contracts ?? [];
  const contractDocSvg =
    '<svg class="contract-hdr-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9.5 2.5V6H13"/><path d="M5.5 9h5M5.5 11.5h3.5"/></svg>';
  const contractsHtml =
    contracts.length > 0
      ? `<details class="contracts-strip">
          <summary>
            <span class="contracts-summary-title">Pinned Contracts (${contracts.length})</span>
          </summary>
          <div class="contracts-list" role="list">
            ${contracts
              .map(
                (c) => `
              <div class="contract-hdr-row" role="listitem">
                <button type="button" class="contract-hdr-main" data-open-contract="${esc(c.id)}" title="${esc(c.title)}">
                  ${contractDocSvg}
                  <span class="contract-hdr-title">${esc(c.title)}</span>
                  <span class="contract-hdr-meta">
                    <span class="pill pill-accent mono">v${c.version}</span>
                    ${c.updatedBy ? `<span class="mono">@${esc(c.updatedBy)}</span>` : ''}
                  </span>
                </button>
                <button type="button" class="btn btn-ghost btn-sm" data-copy-contract="${esc(c.id)}" style="padding:2px 6px;font-size:10.8px;">Copy</button>
              </div>`,
              )
              .join('')}
          </div>
        </details>`
      : '';

  const remainingOlder = swarm.messagesOffset ?? 0;
  const loadOlderHtml =
    remainingOlder > 0
      ? `<div style="text-align:center;">
          <button type="button" class="btn btn-sm" data-load-earlier="1"${state.drawerLoadingEarlier ? ' disabled' : ''}>
            ${state.drawerLoadingEarlier ? 'Loading…' : `Load earlier posts (${remainingOlder})`}
          </button>
        </div>`
      : '';

  const pageSlice = messages.slice(-200).reverse();
  const memberByName = new Map(swarm.members.map((m) => [m.name, m]));

  body.innerHTML =
    headerHtml +
    contractsHtml +
    tabs +
    (pageSlice.length === 0
      ? `<div class="muted text-xs">${selected ? 'No posts loaded in this channel.' : 'No board messages yet.'}</div>`
      : pageSlice
          .map((m) => {
            const mem = memberByName.get(m.agent);
            const grp = mem?.group ? groupMap.get(mem.group) : m.channel ? groupMap.get(m.channel) : undefined;
            const col = m.agent === 'coordinator' ? 'var(--gold)' : grp?.color || 'var(--accent)';
            const isCoord = m.agent === 'coordinator';
            const atts = m.attachments ?? [];
            return `
            <div class="msg-item${isCoord ? ' is-coord' : ''}" data-msg-seq="${m.seq}" style="--msg-col:${esc(col)}">
              <div class="msg-head">
                <div class="title-row">
                  <strong>@${esc(m.agent)}</strong>
                  ${m.channel && m.channel !== 'main' ? `<span class="pill ${channelStyle(m.channel)}">#${esc(m.channel)}</span>` : ''}
                  ${m.kind && m.kind !== 'post' ? `<span class="pill">${esc(m.kind)}</span>` : ''}
                  ${m.mentions.length > 0 ? `<span class="muted text-xs">→ ${m.mentions.map((x) => `@${esc(x)}`).join(' ')}</span>` : ''}
                </div>
                <span class="muted text-xs mono">#${m.seq} · ${esc(relTime(m.time))}</span>
              </div>
              <div class="cc-md">${renderChatMarkdown(m.text, { copyButtons: false })}</div>
              ${
                atts.length > 0
                  ? `<div class="msg-attach-row">
                      ${atts
                        .map((a) =>
                          a.artifactId
                            ? `<button type="button" class="pill pill-accent" style="cursor:pointer;" data-open-artifact="${esc(a.artifactId)}">📎 ${esc(a.title || a.tag || a.kind)}</button>`
                            : `<span class="pill">📎 ${esc(a.title || a.path || a.kind)}</span>`,
                        )
                        .join('')}
                    </div>`
                  : ''
              }
            </div>`;
          })
          .join('')) +
    loadOlderHtml;
}

function renderDrawerMembers(
  body: HTMLElement,
  swarm: NonNullable<SwarmSnapshot['swarm']>,
  groupMap: Map<string, SwarmGroup>,
  headerHtml: string,
): void {
  const killedCount = swarm.members.filter((m) => m.killed).length;
  const baseList = swarm.members.filter((m) => state.drawerMembersShowKilled || !m.killed);
  const workingCount = baseList.filter((m) => !m.killed && (m.status === 'working' || m.status === 'starting')).length;
  const attentionCount = baseList.filter((m) => !m.killed && (m.status === 'needs_approval' || m.status === 'errored')).length;
  const ctxPct = (m: SwarmMember) =>
    m.tokenUsage?.contextMax ? Math.round(((m.tokenUsage.contextUsed ?? 0) / m.tokenUsage.contextMax) * 100) : 0;
  const highCtxCount = baseList.filter((m) => !m.killed && ctxPct(m) >= 75).length;

  const filtered = baseList.filter((m) => {
    if (state.drawerMembersStatus === 'working') return !m.killed && (m.status === 'working' || m.status === 'starting');
    if (state.drawerMembersStatus === 'attention') return !m.killed && (m.status === 'needs_approval' || m.status === 'errored');
    if (state.drawerMembersStatus === 'high_ctx') return !m.killed && ctxPct(m) >= 75;
    return true;
  });

  const toolbar = `
    <div class="members-toolbar">
      <div class="filter-pills">
        <button type="button" class="filter-pill${state.drawerMembersStatus === 'all' ? ' active' : ''}" data-dm-status="all">All <span class="cnt">${baseList.length}</span></button>
        ${workingCount > 0 ? `<button type="button" class="filter-pill${state.drawerMembersStatus === 'working' ? ' active' : ''}" data-dm-status="working">Working <span class="cnt">${workingCount}</span></button>` : ''}
        ${attentionCount > 0 ? `<button type="button" class="filter-pill${state.drawerMembersStatus === 'attention' ? ' active' : ''}" data-dm-status="attention">Attention <span class="cnt">${attentionCount}</span></button>` : ''}
        ${highCtxCount > 0 ? `<button type="button" class="filter-pill${state.drawerMembersStatus === 'high_ctx' ? ' active' : ''}" data-dm-status="high_ctx">High context <span class="cnt">${highCtxCount}</span></button>` : ''}
      </div>
      <div style="display:flex;align-items:center;gap:10px;">
        <label class="sw-switch">
          <input id="dm-by-group" type="checkbox" ${state.drawerMembersByGroup ? 'checked' : ''} />
          <span class="sw-track" aria-hidden="true"></span>
          <span>By team</span>
        </label>
        <label class="sw-switch">
          <input id="dm-show-killed" type="checkbox" ${state.drawerMembersShowKilled ? 'checked' : ''} />
          <span class="sw-track" aria-hidden="true"></span>
          <span>Killed (${killedCount})</span>
        </label>
      </div>
    </div>
  `;

  const renderCard = (m: SwarmMember): string => {
    const rt = rtOf(m.runtime);
    const isWorking = m.status === 'working' || m.status === 'starting';
    const isLead = m.tier === 'sub_orchestrator';
    const used = m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0;
    const max = m.tokenUsage?.contextMax ?? null;
    const ratio = max && max > 0 ? Math.min(1, used / max) : 0;
    const barCol = ratio >= 0.85 ? 'var(--err)' : ratio >= 0.7 ? 'var(--warn)' : rtColor(rt);
    return `
      <div class="mc-card${isLead ? ' is-lead' : ''}${m.killed ? ' is-killed' : ''}">
        <div class="mc-head">
          <div class="title-row" style="gap:5px;min-width:0;">
            <span class="status-dot ${dotClass(m.status)}"></span>
            <span class="rt-badge is-${rt}" style="padding:1px 5px;">${rtIcon(rt)}</span>
            <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">@${esc(m.name)}</strong>
            ${isLead ? '<span class="pill pill-lead">lead</span>' : m.tier === 'overseer' ? '<span class="pill pill-overseer">overseer</span>' : ''}
          </div>
          <span class="muted text-xs mono">${esc(m.model.replace(/^gpt-/, ''))}</span>
        </div>
        ${m.focus ? `<div class="mc-focus" title="${esc(m.focus)}">${esc(m.focus)}</div>` : ''}
        <div class="mc-ctx-track" title="Context: ${esc(fmtCtx(used, max))}">
          <div class="mc-ctx-fill" style="width:${Math.round(ratio * 100)}%;background:${barCol};"></div>
        </div>
        <div class="muted text-xs mono" style="display:flex;justify-content:space-between;gap:6px;">
          <span>${m.steps}s · ${m.posts}p${m.tokenUsage?.total ? ` · ${fmtTokens(m.tokenUsage.total)}` : ''}</span>
          <span>${esc(fmtCtx(used, max))}</span>
        </div>
        <div class="mc-actions">
          <button class="btn btn-sm" data-peek-worker="${esc(m.name)}">Inspect</button>
          ${!m.killed && !isWorking && used > 0 ? `<button class="btn btn-ghost btn-sm" data-worker-act="compact" data-worker="${esc(m.name)}" data-swarm-id="${esc(swarm.id)}">Compact</button>` : ''}
          ${!m.killed && !isWorking && m.worktreePath ? `<button class="btn btn-ghost btn-sm" data-worker-act="sync" data-worker="${esc(m.name)}" data-swarm-id="${esc(swarm.id)}">Sync</button>` : ''}
          ${isWorking ? `<button class="btn btn-sm" data-worker-act="interrupt" data-worker="${esc(m.name)}" data-swarm-id="${esc(swarm.id)}">Stop</button>` : ''}
          ${!m.killed ? `<button class="btn btn-danger btn-sm" data-worker-act="kill" data-worker="${esc(m.name)}" data-swarm-id="${esc(swarm.id)}">Kill</button>` : ''}
        </div>
      </div>
    `;
  };

  let gridHtml = '';
  if (filtered.length === 0) {
    gridHtml = '<div class="muted text-xs" style="padding:18px;text-align:center;">No workers match this filter.</div>';
  } else if (!state.drawerMembersByGroup || (swarm.groups ?? []).length === 0) {
    gridHtml = `<div class="member-grid">${filtered.map(renderCard).join('')}</div>`;
  } else {
    const sections: string[] = [];
    const addSection = (key: string, label: string, color: string, members: SwarmMember[], slug?: string) => {
      if (members.length === 0) return;
      const collapsed = state.drawerCollapsedMemberGroups.has(key);
      const act = members.filter((m) => !m.killed && (m.status === 'working' || m.status === 'starting')).length;
      sections.push(`
        <section class="team-section${collapsed ? ' is-collapsed' : ''}" style="--team:${esc(color)}">
          <button type="button" class="team-section-head" data-dm-toggle-grp="${esc(key)}">
            <span class="title-row">
              <span>${collapsed ? '▸' : '▾'}</span>
              <span style="width:8px;height:8px;border-radius:50%;background:var(--team);display:inline-block;"></span>
              <strong>${esc(label)}</strong>
              ${slug ? `<span class="muted mono text-xs">#${esc(slug)}</span>` : ''}
            </span>
            <span class="title-row">
              ${act > 0 ? `<span class="pill pill-ok">${act} working</span>` : ''}
              <span class="pill mono">${members.length}</span>
            </span>
          </button>
          ${collapsed ? '' : `<div class="member-grid">${members.map(renderCard).join('')}</div>`}
        </section>
      `);
    };

    const overseers = filtered.filter((m) => m.tier === 'overseer');
    addSection('__overseers__', 'Overseers', 'var(--violet)', overseers);
    const assigned = new Set<string>(overseers.map((m) => m.name));
    for (const g of swarm.groups ?? []) {
      const ms = filtered.filter((m) => !assigned.has(m.name) && m.group === g.id);
      ms.forEach((m) => assigned.add(m.name));
      addSection(g.id, g.label, g.color || '#c084fc', ms, g.id);
    }
    addSection('__unassigned__', 'Unassigned', 'var(--fg-3)', filtered.filter((m) => !assigned.has(m.name)));
    gridHtml = sections.join('');
  }

  body.innerHTML = headerHtml + toolbar + gridHtml;
}

function renderDrawerReports(
  body: HTMLElement,
  swarm: NonNullable<SwarmSnapshot['swarm']>,
  headerHtml: string,
): void {
  const all = swarm.artifacts ?? [];
  const tags = Array.from(new Set(all.map((a) => a.tag).filter(Boolean) as string[])).sort();
  const workers = Array.from(new Set(all.map((a) => a.worker))).sort();

  let list = all.filter((a) => {
    if (state.drawerReportKind) {
      if (state.drawerReportKind === 'report' && a.kind !== 'report' && a.kind !== 'markdown') return false;
      if (state.drawerReportKind !== 'report' && a.kind !== state.drawerReportKind) return false;
    }
    if (state.drawerReportTag && a.tag !== state.drawerReportTag) return false;
    if (state.drawerReportWorker && a.worker !== state.drawerReportWorker) return false;
    return true;
  });

  if (state.drawerReportLatest) {
    const latestByTag = new Map<string, SwarmArtifact>();
    const untagged: SwarmArtifact[] = [];
    for (const a of list) {
      if (!a.tag) {
        untagged.push(a);
        continue;
      }
      const prev = latestByTag.get(a.tag);
      if (!prev || a.version > prev.version) latestByTag.set(a.tag, a);
    }
    list = [...latestByTag.values(), ...untagged].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  const totalPages = Math.max(1, Math.ceil(list.length / REPORTS_PAGE_SIZE));
  state.drawerReportPage = Math.max(0, Math.min(state.drawerReportPage, totalPages - 1));
  const slice = list.slice(state.drawerReportPage * REPORTS_PAGE_SIZE, (state.drawerReportPage + 1) * REPORTS_PAGE_SIZE);

  const toolbar = `
    <div class="reports-toolbar">
      <div class="segmented" role="group">
        ${['', 'image', 'video', 'report']
          .map((k) => `<button type="button" class="seg-btn${state.drawerReportKind === k ? ' active' : ''}" data-dr-kind="${k}">${k === '' ? 'All' : k === 'image' ? 'Images' : k === 'video' ? 'Videos' : 'Reports'}</button>`)
          .join('')}
      </div>
      <select id="dr-rep-tag">
        <option value="">All tags (${tags.length})</option>
        ${tags.map((t) => `<option value="${esc(t)}"${state.drawerReportTag === t ? ' selected' : ''}>#${esc(t)}</option>`).join('')}
      </select>
      <select id="dr-rep-worker">
        <option value="">All workers (${workers.length})</option>
        ${workers.map((w) => `<option value="${esc(w)}"${state.drawerReportWorker === w ? ' selected' : ''}>@${esc(w)}</option>`).join('')}
      </select>
      <label class="sw-switch">
        <input id="dr-rep-latest" type="checkbox" ${state.drawerReportLatest ? 'checked' : ''} />
        <span class="sw-track" aria-hidden="true"></span>
        <span>Latest per tag</span>
      </label>
    </div>
  `;

  const cardsHtml =
    slice.length === 0
      ? '<div class="muted text-xs" style="padding:20px;text-align:center;">No matching reports or files.</div>'
      : `<div class="reports-grid">
          ${slice
            .map((a) => {
              const metricsEntries = a.metrics ? Object.entries(a.metrics).slice(0, 6) : [];
              return `
              <article class="report-card">
                <div class="title-row" style="justify-content:space-between;">
                  <strong style="font-size:12.5px;">${esc(a.title)}</strong>
                  <span class="pill mono">v${a.version}</span>
                </div>
                <div class="title-row">
                  <span class="pill">${esc(a.kind)}</span>
                  ${a.tag ? `<span class="pill pill-accent">#${esc(a.tag)}</span>` : ''}
                  <span class="muted text-xs">@${esc(a.worker)} · ${esc(relTime(a.createdAt))}</span>
                </div>
                ${
                  metricsEntries.length > 0
                    ? `<div class="report-metrics">${metricsEntries.map(([k, v]) => `<span class="pill mono">${esc(k)}: ${esc(String(v))}</span>`).join('')}</div>`
                    : ''
                }
                ${a.summary ? `<div class="text-xs muted">${esc(a.summary)}</div>` : ''}
                <div class="card-actions" style="margin-top:auto;">
                  <button type="button" class="btn btn-primary btn-sm" data-open-artifact="${esc(a.id)}">${a.kind === 'image' ? 'Preview' : 'Read'}</button>
                  ${a.sourcePath ? `<button type="button" class="btn btn-ghost btn-sm" data-copy-path="${esc(a.sourcePath)}">Copy path</button>` : ''}
                </div>
              </article>`;
            })
            .join('')}
        </div>`;

  const pagerHtml =
    totalPages > 1
      ? `<div class="reports-pager">
          <button type="button" class="btn btn-sm" data-dr-page="${state.drawerReportPage - 1}" ${state.drawerReportPage <= 0 ? 'disabled' : ''}>← Prev</button>
          <span class="muted text-xs mono">Page ${state.drawerReportPage + 1} / ${totalPages} (${list.length} items)</span>
          <button type="button" class="btn btn-sm" data-dr-page="${state.drawerReportPage + 1}" ${state.drawerReportPage >= totalPages - 1 ? 'disabled' : ''}>Next →</button>
        </div>`
      : '';

  body.innerHTML = headerHtml + toolbar + cardsHtml + pagerHtml;
}

function renderDrawerInspector(
  body: HTMLElement,
  swarm: NonNullable<SwarmSnapshot['swarm']>,
  groupMap: Map<string, SwarmGroup>,
  headerHtml: string,
): void {
  const pickerHtml = `
    <div class="picker-bar">
      ${swarm.members
        .map((m) => {
          const active = state.drawerWorker === m.name;
          return `<button type="button" class="picker-pill${active ? ' active' : ''}" data-peek-worker="${esc(m.name)}">
            <span class="status-dot ${dotClass(m.status)}"></span>
            <span>@${esc(m.name)}</span>
            ${m.group ? `<span class="muted mono text-xs">#${esc(m.group)}</span>` : ''}
          </button>`;
        })
        .join('')}
    </div>
  `;

  const d = state.workerDetail;
  if (!d || d.member.name !== state.drawerWorker) {
    state.drawerInspectorSig = '';
    body.innerHTML = headerHtml + pickerHtml + '<div class="muted text-xs">Select a worker to see its timeline, token usage, and diff.</div>';
    return;
  }

  const allEntries = consolidateTimelineReasoning(buildInspectorTimeline(d.events.slice(-160)));
  const visibleEntries = state.drawerInspectorHideTools
    ? allEntries.filter((entry) => isFocusModeEntry(entry as TimelineEntry))
    : allEntries;

  const lastEv = d.events[d.events.length - 1];
  const inspectorSig = JSON.stringify([
    swarm.id,
    d.member.name,
    d.member.status,
    d.member.steps,
    d.member.posts,
    d.member.focus,
    d.member.group,
    d.member.killed,
    d.member.tokenUsage?.contextUsed ?? 0,
    d.member.tokenUsage?.contextMax ?? null,
    d.member.tokenUsage?.input ?? 0,
    d.member.tokenUsage?.output ?? 0,
    d.events.length,
    lastEv?.id ?? '',
    lastEv?.time ?? '',
    d.liveDraft,
    d.diff?.changedFiles.length ?? 0,
    d.diff?.diff?.length ?? 0,
    state.drawerInspectorHideTools,
    [...state.inspectorExpandedReasoning].sort(),
    headerHtml.length,
    swarm.members.map((m) => `${m.name}:${m.status}`).join(','),
  ]);
  if (state.drawerInspectorSig === inspectorSig && body.querySelector('.cc-chat-stream')) {
    return;
  }
  const prevScrollTop = body.scrollTop;
  const preserveScroll = state.drawerInspectorSig !== '' && Boolean(body.querySelector('.cc-chat-stream'));
  state.drawerInspectorSig = inspectorSig;

  const memberGrp = d.member.group ? groupMap.get(d.member.group) : undefined;
  const rt = rtOf(d.member.runtime);
  const renderStep = (ev: WorkerEvent): string => {
    if (ev.kind === 'command') {
      const p = parseCommandEvent(ev.summary, ev.status);
      const meta = formatOutputMeta(ev.detail);
      const exitBadge = p.exitCode !== null ? `<span class="ic-exit ${p.failed ? 'is-fail' : 'is-ok'}">${p.failed ? '✕' : '✓'} ${p.exitCode}</span>` : '';
      return `
        <details class="cc-step${p.failed ? ' is-fail' : ''}">
          <summary class="cc-step-sum" title="${esc(p.rawCommand)}">
            <span class="mono cc-step-cmd">${esc(p.displayCommand)}</span>
            <span class="cc-step-meta">${meta ? `<span class="muted">${esc(meta)}</span>` : ''}${exitBadge}<span class="muted">${esc(relTime(ev.time))}</span></span>
          </summary>
          <div class="cc-step-body">
            <div class="mono cc-cmd-line">${esc(p.displayCommand)}</div>
            ${ev.detail ? `<pre class="event-detail">${esc(ev.detail)}</pre>` : '<div class="muted text-xs">No command output.</div>'}
          </div>
        </details>`;
    }
    if (ev.kind === 'file_change') {
      const files = ev.files ?? [];
      return `
        <details class="cc-step">
          <summary class="cc-step-sum">
            <span>Edited ${files.length || 1} file${files.length === 1 ? '' : 's'}: <span class="mono">${esc(files.map((f) => f.path).slice(0, 3).join(', '))}</span></span>
            <span class="cc-step-meta"><span class="muted">${esc(relTime(ev.time))}</span></span>
          </summary>
          <div class="cc-step-body">
            ${files.map((f) => `<div class="mono text-xs">${esc(f.path)}</div>${f.diff ? `<pre class="event-detail">${renderDiffHtml(f.diff)}</pre>` : ''}`).join('')}
          </div>
        </details>`;
    }
    return `
      <details class="cc-step">
        <summary class="cc-step-sum">
          <span class="mono cc-step-cmd">${esc(ev.summary)}</span>
          <span class="cc-step-meta"><span class="muted">${esc(relTime(ev.time))}</span></span>
        </summary>
        ${ev.detail ? `<div class="cc-step-body"><pre class="event-detail">${esc(ev.detail)}</pre></div>` : ''}
      </details>`;
  };

  const renderEntry = (entry: AugmentedTimelineEntry): string => {
    switch (entry.type) {
      case 'turn_start':
        return `<div class="cc-divider"><span>Turn ${entry.turnNumber} · ${esc(relTime(entry.event.time))}</span></div>`;
      case 'turn_end': {
        const dur = formatStepDuration(entry.durationSec);
        return `<div class="cc-turn-end ${entry.failed ? 'is-fail' : ''}">${entry.failed ? '✕' : '✓'} ${esc(entry.event.summary)}${dur ? ` · ${esc(dur)}` : ''}</div>`;
      }
      case 'reasoning': {
        const resolved = resolveReasoningEntry(entry);
        const bodyMd = reasoningMarkdownSource(resolved);
        const isCollapsed = state.inspectorCollapsedReasoning.has(entry.id);
        const isLong = bodyMd.length > 900 || resolved.paragraphs.length > 5;
        const isExpanded = state.inspectorExpandedReasoning.has(entry.id);
        const paraLabel = `${resolved.paragraphs.length} para${resolved.paragraphs.length === 1 ? '' : 's'} · ${resolved.wordCount}w`;
        return `
          <details class="cc-reasoning" data-reasoning-id="${esc(entry.id)}"${isCollapsed ? '' : ' open'}>
            <summary class="cc-reasoning-head" data-toggle-reasoning="${esc(entry.id)}" title="${esc(resolved.headline)}">
              <span class="cc-tag-reason">Reasoning</span>
              <span class="cc-reasoning-headline">${esc(resolved.headline)}</span>
              <span class="cc-reasoning-meta">
                <span class="cc-reasoning-stat">${esc(paraLabel)}</span>
                <span>${esc(relTime(entry.event.time))}</span>
              </span>
            </summary>
            <div class="cc-reasoning-body">
              <div class="cc-reasoning-content${isLong && !isExpanded ? ' is-clamped' : ''}">
                <div class="cc-md">${renderChatMarkdown(bodyMd, { copyButtons: false })}</div>
              </div>
              ${
                isLong
                  ? `<button type="button" class="cc-reasoning-more" data-expand-reasoning="${esc(entry.id)}">${
                      isExpanded ? 'Show less' : 'Show more'
                    }</button>`
                  : ''
              }
            </div>
          </details>`;
      }
      case 'message':
        return `<div class="cc-message"><div class="cc-card-head"><strong>@${esc(d.member.name)}</strong><span class="muted text-xs">${esc(relTime(entry.event.time))}</span></div><div class="cc-md">${renderChatMarkdown(entry.text, { copyButtons: false })}</div></div>`;
      case 'board_post': {
        const chCol = entry.channel ? groupMap.get(entry.channel)?.color || '#5ea2ff' : '#5ea2ff';
        return `<div class="cc-post" style="--post-col:${esc(chCol)}"><div class="cc-card-head"><span>Posted to <span class="mono">#${esc(entry.channel || 'main')}</span> · <button type="button" class="seq-ref" data-open-board-seq="${entry.seq}">#${entry.seq}</button></span><span class="muted text-xs">${esc(relTime(entry.event.time))}</span></div><div class="cc-md">${renderChatMarkdown(entry.text, { copyButtons: false })}</div></div>`;
      }
      case 'prompt':
        return `<div class="cc-prompt"><div class="cc-card-head"><span>Board message · <button type="button" class="seq-ref" data-open-board-seq="${entry.seq}">#${entry.seq}</button></span><span class="muted text-xs">${esc(relTime(entry.event.time))}</span></div><div class="cc-md">${renderChatMarkdown(entry.text, { copyButtons: false })}</div></div>`;
      case 'callout':
        return `<div class="cc-callout ${entry.severity === 'err' ? 'is-err' : 'is-warn'}"><div class="cc-card-head"><span class="pill">${esc(entry.event.kind)}</span><span class="muted text-xs">${esc(relTime(entry.event.time))}</span></div><div>${esc(entry.event.summary)}</div>${entry.event.detail ? `<pre class="event-detail">${esc(entry.event.detail)}</pre>` : ''}</div>`;
      case 'system':
        return `<div class="cc-system">${esc(entry.event.summary)} · ${esc(relTime(entry.event.time))}</div>`;
      case 'step':
        return renderStep(entry.event);
      case 'activity_group': {
        const dur = formatStepDuration(entry.durationSec);
        return `
          <details class="cc-group${entry.counts.failed > 0 ? ' is-fail' : ''}">
            <summary class="cc-group-sum">
              <strong>${esc(formatActivityGroupLabel(entry.counts))}</strong>
              ${entry.counts.failed > 0 ? `<span class="ic-exit is-fail">${entry.counts.failed} failed</span>` : ''}
              ${entry.preview.length ? `<span class="mono cc-preview">${esc(entry.preview.join(' · '))}</span>` : ''}
              <span class="cc-step-meta">${dur ? `<span class="muted">${esc(dur)}</span>` : ''}<span class="muted">${esc(relTime(entry.endTime))}</span></span>
            </summary>
            <div class="cc-group-body">${entry.events.map(renderStep).join('')}</div>
          </details>`;
      }
    }
  };

  const tu = d.member.tokenUsage;
  const streamContent =
    visibleEntries.length === 0 && !d.liveDraft
      ? `<div class="muted text-xs" style="padding:18px;text-align:center;">${
          state.drawerInspectorHideTools && allEntries.length > 0
            ? 'Turn off <strong>Hide tools</strong> to see activity.'
            : 'No events yet.'
        }</div>`
      : visibleEntries.map(renderEntry).join('') +
        (d.liveDraft
          ? `<div class="cc-message"><div class="cc-card-head"><strong>@${esc(d.member.name)}</strong><span class="pill pill-ok">streaming</span></div><div class="cc-md">${renderChatMarkdown(d.liveDraft, { copyButtons: false })}</div></div>`
          : '');

  body.innerHTML =
    headerHtml +
    pickerHtml +
    `
    <div class="cc-inspector-head">
      <div class="title-row">
        <span class="rt-badge is-${rt}">${rtIcon(rt)} ${esc(d.member.model)}</span>
        <strong>@${esc(d.member.name)}</strong>
        ${d.member.group ? `<span class="group-tag" style="border-color:${esc(memberGrp?.color || '#5ea2ff')}55;color:${esc(memberGrp?.color || '#5ea2ff')};">#${esc(d.member.group)}</span>` : ''}
        ${tu ? `<span class="pill mono">Ctx ${esc(fmtCtx(tu.contextUsed ?? 0, tu.contextMax ?? null))} · ${esc(fmtTokens(tu.input))} in / ${esc(fmtTokens(tu.output))} out</span>` : ''}
      </div>
      <div class="cc-inspector-controls">
        <label class="sw-switch" title="Hide commands, edits, and system events">
          <input type="checkbox" id="dr-insp-hide-tools" ${state.drawerInspectorHideTools ? 'checked' : ''} />
          <span class="sw-track" aria-hidden="true"></span>
          <span>Hide tools</span>
        </label>
        ${!d.member.killed && d.member.status !== 'working' && (tu?.contextUsed ?? 0) > 0 ? `<button class="btn btn-ghost btn-sm" data-worker-act="compact" data-worker="${esc(d.member.name)}" data-swarm-id="${esc(swarm.id)}">Compact</button>` : ''}
        ${!d.member.killed && d.member.status !== 'working' && d.member.worktreePath ? `<button class="btn btn-ghost btn-sm" data-worker-act="sync" data-worker="${esc(d.member.name)}" data-swarm-id="${esc(swarm.id)}">Sync</button>` : ''}
        ${d.member.worktreePath ? `<button class="btn btn-primary btn-sm" data-worker-act="merge" data-worker="${esc(d.member.name)}" data-swarm-id="${esc(swarm.id)}">Merge Worktree</button>` : ''}
      </div>
    </div>
    ${d.member.focus ? `<div class="muted text-xs">${esc(d.member.focus)}</div>` : ''}
    ${
      d.diff?.diff
        ? `<details class="cc-group"><summary class="cc-group-sum"><strong>Git diff (${d.diff.changedFiles.length} file${d.diff.changedFiles.length === 1 ? '' : 's'})</strong></summary><div class="cc-group-body"><pre class="event-detail">${renderDiffHtml(d.diff.diff.slice(0, 25000))}</pre></div></details>`
        : ''
    }
    <div class="cc-chat-stream">
      ${streamContent}
    </div>
  `;

  if (preserveScroll) {
    body.scrollTop = prevScrollTop;
  }
}

function openContractDocModal(swarm: NonNullable<SwarmSnapshot['swarm']>, contractId: string): void {
  const contracts = swarm.contracts ?? [];
  let idx = contracts.findIndex((c) => c.id === contractId);
  if (idx < 0) return;
  let mode: 'rendered' | 'raw' = 'rendered';

  const modal = $('doc-modal-backdrop');
  const titleEl = $('doc-modal-title');
  const metaEl = $('doc-modal-meta');
  const bodyEl = $('doc-modal-body');

  const render = () => {
    const c = contracts[idx];
    if (!c) return;
    modal.classList.remove('hidden');
    titleEl.textContent = c.title;
    metaEl.textContent = [`Contract`, `v${c.version}`, c.id, c.updatedBy ? `@${c.updatedBy}` : '', c.updatedAt ? relTime(c.updatedAt) : '']
      .filter(Boolean)
      .join(' · ');

    const tagsHtml = (c.tags ?? []).map((t) => `<span class="pill">#${esc(t)}</span>`).join('');
    const pagerHtml =
      contracts.length > 1
        ? `<div class="segmented" role="group" aria-label="Switch contract">
            <button type="button" class="seg-btn" data-cc-contract-step="-1"${idx <= 0 ? ' disabled' : ''}>‹</button>
            <span class="mono text-xs" style="padding:0 6px;color:var(--fg-2);">${idx + 1} / ${contracts.length}</span>
            <button type="button" class="seg-btn" data-cc-contract-step="1"${idx >= contracts.length - 1 ? ' disabled' : ''}>›</button>
          </div>`
        : '';

    bodyEl.innerHTML = `
      <div class="doc-viewer-bar">
        <div class="title-row">${tagsHtml || '<span class="muted text-xs">Pinned contract</span>'}</div>
        <div class="doc-viewer-actions">
          ${pagerHtml}
          <div class="segmented" role="group" aria-label="View mode">
            <button type="button" class="seg-btn${mode === 'rendered' ? ' active' : ''}" data-cc-contract-mode="rendered">Rendered</button>
            <button type="button" class="seg-btn${mode === 'raw' ? ' active' : ''}" data-cc-contract-mode="raw">Raw</button>
          </div>
          <button type="button" class="btn btn-sm" data-cc-contract-copy="1">Copy</button>
        </div>
      </div>
      <div id="cc-contract-doc-body">
        ${mode === 'raw' ? `<pre class="doc-raw-pre">${esc(c.content)}</pre>` : `<div class="cc-md">${renderChatMarkdown(c.content, { copyButtons: false })}</div>`}
      </div>
    `;

    bodyEl.querySelectorAll<HTMLButtonElement>('[data-cc-contract-mode]').forEach((btn) => {
      btn.onclick = () => {
        const next = btn.dataset.ccContractMode === 'raw' ? 'raw' : 'rendered';
        if (next === mode) return;
        mode = next;
        render();
      };
    });
    bodyEl.querySelectorAll<HTMLButtonElement>('[data-cc-contract-step]').forEach((btn) => {
      btn.onclick = () => {
        const next = idx + Number(btn.dataset.ccContractStep || 0);
        if (next < 0 || next >= contracts.length) return;
        idx = next;
        render();
      };
    });
    const copyBtn = bodyEl.querySelector<HTMLButtonElement>('[data-cc-contract-copy]');
    if (copyBtn) {
      copyBtn.onclick = () => {
        void copyText(c.content, 'contract');
      };
    }
  };

  render();
}

async function openArtifactModal(swarmId: string, artifactId: string): Promise<void> {
  const modal = $('doc-modal-backdrop');
  const titleEl = $('doc-modal-title');
  const metaEl = $('doc-modal-meta');
  const bodyEl = $('doc-modal-body');
  modal.classList.remove('hidden');
  titleEl.textContent = 'Preview';
  metaEl.textContent = '';
  bodyEl.innerHTML = '<div class="muted text-xs">Loading preview…</div>';

  const res = await callServer<{
    artifact?: SwarmArtifact;
    kind?: string;
    sizeBytes?: number;
    truncated?: boolean;
    tooLargeForInline?: boolean;
    dataUrl?: string | null;
    text?: string | null;
    path?: string | null;
  }>('ui_artifact_content', { swarm_id: swarmId, artifact_id: artifactId, thumb: true });

  if (!res || !res.artifact) {
    bodyEl.innerHTML = '<div class="muted text-xs">Could not load preview.</div>';
    return;
  }
  const a = res.artifact;
  titleEl.textContent = a.title;
  metaEl.textContent = [`@${a.worker}`, a.tag ? `#${a.tag}` : '', `v${a.version}`, res.sizeBytes ? fmtBytes(res.sizeBytes) : '']
    .filter(Boolean)
    .join(' · ');

  if (res.dataUrl) {
    bodyEl.innerHTML = `
      <img class="doc-modal-img" src="${esc(res.dataUrl)}" alt="${esc(a.title)}" />
      ${a.summary ? `<div class="cc-md" style="margin-top:12px;">${renderChatMarkdown(a.summary, { copyButtons: false })}</div>` : ''}
    `;
  } else if (typeof res.text === 'string') {
    bodyEl.innerHTML = `
      ${res.truncated ? '<div class="pill pill-warn" style="margin-bottom:10px;">Showing the first 120 KB</div>' : ''}
      <div class="cc-md">${renderChatMarkdown(res.text, { copyButtons: false })}</div>
    `;
  } else {
    bodyEl.innerHTML = `
      <div class="muted text-xs">
        ${res.tooLargeForInline ? 'Image too large to preview. Open it in the Codex Swarm panel or copy the path below.' : 'Open this file in the Codex Swarm panel.'}
      </div>
      ${a.sourcePath || res.path ? `<div class="mono text-xs" style="margin-top:8px;">${esc(a.sourcePath || res.path || '')}</div>` : ''}
    `;
  }
}

function openDrawerForSwarm(swarmId: string, tab: DrawerTab): void {
  stopDrawerReplay();
  if (state.drawerSwarmId !== swarmId) {
    state.drawerChannelFilter = '';
    state.drawerReplayStates.clear();
    state.drawerCollapsedTeams.clear();
    state.drawerCollapsedTasks.clear();
    state.drawerSelectedNode = null;
    state.drawerSelectedEdge = null;
    state.drawerSelectedTask = null;
    state.drawerDetailSig = '';
    state.drawerDetailTargetKey = '';
    state.drawerWorker = null;
    state.workerDetail = null;
    state.inspectorCollapsedReasoning.clear();
    state.inspectorExpandedReasoning.clear();
    state.drawerInspectorSig = '';
  }
  state.drawerSwarmId = swarmId;
  state.drawerTab = tab;
  state.drawerReplayLive = true;
  renderDrawer(true);
  void pollSnapshot(true);
}

async function openDrawerForWorker(swarmId: string, worker: string): Promise<void> {
  openDrawerForSwarm(swarmId, 'worker');
  await pollSnapshot(true);
  await loadDrawerWorker(swarmId, worker);
}

async function loadDrawerWorker(swarmId: string, worker: string): Promise<void> {
  if (state.drawerWorker !== worker) {
    state.inspectorCollapsedReasoning.clear();
    state.inspectorExpandedReasoning.clear();
    state.drawerInspectorSig = '';
  }
  state.drawerWorker = worker;
  state.drawerTab = 'worker';
  renderDrawer();
  const detail = await callServer<WorkerDetailPayload>('ui_worker_detail', {
    swarm_id: swarmId,
    worker,
    event_limit: 160,
  });
  if (detail) {
    cacheGraphWorkerDetail(swarmId, worker, detail);
    if (state.drawerSwarmId === swarmId && state.drawerWorker === worker) {
      state.workerDetail = detail;
      renderDrawer();
    }
  }
}

// ============================================================================
// Snapshot Polling & State Application
// ============================================================================

function applySnapshot(snap: SwarmSnapshot): void {
  const prevSwarm = state.snapshot?.swarm ?? null;
  const detail = snap.swarm;
  snap = {
    ...snap,
    swarms: Array.isArray(snap.swarms) ? snap.swarms : [],
    allApprovals: Array.isArray(snap.allApprovals) ? snap.allApprovals : [],
    models: Array.isArray(snap.models) ? snap.models : [],
    swarm: detail?.id
      ? {
          ...detail,
          members: Array.isArray(detail.members) ? detail.members : [],
          messages: Array.isArray(detail.messages) ? detail.messages : [],
          approvals: Array.isArray(detail.approvals) ? detail.approvals : [],
        }
      : null,
  };
  if (snap.swarm && prevSwarm && snap.swarm.id === prevSwarm.id && snap.swarm.delta) {
    const existing = prevSwarm.messages;
    const lastSeq = existing.length > 0 ? existing[existing.length - 1].seq : 0;
    const appended = snap.swarm.messages.filter((m) => m.seq > lastSeq);
    snap = {
      ...snap,
      swarm: {
        ...snap.swarm,
        messages: appended.length > 0 ? [...existing, ...appended] : existing,
        messagesOffset: prevSwarm.messagesOffset,
        delta: false,
      },
    };
  }
  state.snapshot = snap;
  state.etag = state.drawerSwarmId && snap.swarm?.id !== state.drawerSwarmId ? null : snap.etag;
  if (snap.swarm && snap.swarm.id === state.drawerSwarmId && state.drawerReplayLive) {
    state.drawerReplayIdx = snap.swarm.messages.length;
  }
  renderAll();
}

async function pollSnapshot(force = false): Promise<void> {
  if (document.hidden && !force) return;
  if (!state.connected) {
    const ok = await ensureConnected();
    if (!ok) return;
    force = true;
  }
  if (state.polling) {
    if (Date.now() - state.pollStartedAt < POLL_STUCK_MS) return;
    state.polling = false;
  }
  const pollStarted = Date.now();
  state.polling = true;
  state.pollStartedAt = pollStarted;
  try {
    const curSwarm = state.snapshot?.swarm;
    const canDelta =
      !force &&
      Boolean(state.drawerSwarmId) &&
      curSwarm?.id === state.drawerSwarmId &&
      curSwarm.messages.length > 0;
    const lastSeq = canDelta ? curSwarm!.messages[curSwarm!.messages.length - 1].seq : undefined;
    const knownCount = canDelta ? curSwarm!.totalMessages ?? curSwarm!.messages.length : undefined;
    const res = await callServer<SwarmSnapshot & { unchanged?: boolean }>(
      'ui_snapshot',
      {
        swarm_id: state.drawerSwarmId ?? undefined,
        etag: force ? undefined : state.etag ?? undefined,
        since_seq: lastSeq,
        known_count: knownCount,
        tail: canDelta ? undefined : 80,
      },
      { timeoutMs: POLL_TIMEOUT_MS, silent: !force },
    );
    if (state.pollStartedAt !== pollStarted) return;
    if (res && !res.unchanged) {
      applySnapshot(res);
    }
    // Periodically refresh Usage & Drain analytics while viewing that tab (every 20s)
    if (state.centerView === 'usage' && Date.now() - state.usageLastFetchedAt >= 20_000 && !state.usage.loading) {
      void loadUsageAnalytics(false);
    }
  } finally {
    if (state.pollStartedAt === pollStarted) {
      state.polling = false;
      state.pollStartedAt = 0;
    }
    if (state.drawerSwarmId && state.snapshot?.swarm?.id !== state.drawerSwarmId) renderDrawer();
  }
}

// ============================================================================
// Event Wiring
// ============================================================================

function wireEvents(): void {
  $<HTMLInputElement>('fleet-search').addEventListener('input', (ev) => {
    state.search = (ev.target as HTMLInputElement).value;
    renderAll();
  });

  $<HTMLInputElement>('gg-show-killed').addEventListener('change', (ev) => {
    state.ggShowKilled = (ev.target as HTMLInputElement).checked;
    renderGlobalGraphView();
  });

  $<HTMLInputElement>('gg-expand-all').addEventListener('change', (ev) => {
    state.ggExpandAll = (ev.target as HTMLInputElement).checked;
    renderGlobalGraphView();
  });

  $<HTMLInputElement>('gg-show-tasks').addEventListener('change', (ev) => {
    state.ggShowTasks = (ev.target as HTMLInputElement).checked;
    renderGlobalGraphView();
  });

  // Fleet Neural Graph HUD buttons
  $('fg-freeze').addEventListener('click', () => ensureFleetGraph().toggleFrozen());
  $('fg-reheat').addEventListener('click', () => ensureFleetGraph().reheat());
  $('fg-fit').addEventListener('click', () => ensureFleetGraph().fitToView(true));
  $('fg-zin').addEventListener('click', () => ensureFleetGraph().zoomBy(1.18));
  $('fg-zout').addEventListener('click', () => ensureFleetGraph().zoomBy(0.84));
  $('fg-collapse-all').addEventListener('click', () => {
    const { filtered } = getFilteredSwarms();
    const allCol = filtered.every((s) => state.fleetCollapsedSwarms.has(s.id));
    if (allCol) state.fleetCollapsedSwarms.clear();
    else filtered.forEach((s) => state.fleetCollapsedSwarms.add(s.id));
    renderGlobalGraphView();
    ensureFleetGraph().settleAndFit();
  });
  $<HTMLInputElement>('fg-search').addEventListener('input', (ev) => {
    state.fleetSearch = (ev.target as HTMLInputElement).value;
    renderGlobalGraphView();
  });

  // Drawer Neural Graph HUD + Replay buttons
  $('dg-freeze').addEventListener('click', () => ensureDrawerGraph().toggleFrozen());
  $('dg-reheat').addEventListener('click', () => ensureDrawerGraph().reheat());
  $('dg-fit').addEventListener('click', () => ensureDrawerGraph().fitToView(true));
  $('dg-zin').addEventListener('click', () => ensureDrawerGraph().zoomBy(1.18));
  $('dg-zout').addEventListener('click', () => ensureDrawerGraph().zoomBy(0.84));
  $('dg-tasks').addEventListener('click', () => {
    state.drawerShowTasks = !state.drawerShowTasks;
    renderDrawerGraph();
  });
  $('dg-collapse-all').addEventListener('click', () => {
    const allCol = state.drawerTeamIds.every((id) => state.drawerCollapsedTeams.has(id));
    if (allCol) state.drawerCollapsedTeams.clear();
    else state.drawerTeamIds.forEach((id) => state.drawerCollapsedTeams.add(id));
    renderDrawerGraph();
    ensureDrawerGraph().settleAndFit();
  });
  $<HTMLInputElement>('dg-search').addEventListener('input', (ev) => {
    state.drawerGraphSearch = (ev.target as HTMLInputElement).value;
    renderDrawerGraph();
  });
  $<HTMLInputElement>('dr-slider').addEventListener('input', (ev) => {
    setDrawerReplayIdx(Number((ev.target as HTMLInputElement).value));
  });
  $<HTMLInputElement>('dr-show-killed').addEventListener('change', (ev) => {
    state.drawerShowKilled = (ev.target as HTMLInputElement).checked;
    renderDrawerGraph();
  });
  $<HTMLInputElement>('dr-hide-inactive').addEventListener('change', (ev) => {
    state.drawerHideInactive = (ev.target as HTMLInputElement).checked;
    renderDrawerGraph();
  });
  $<HTMLInputElement>('dr-expand-all').addEventListener('change', (ev) => {
    state.drawerExpandAll = (ev.target as HTMLInputElement).checked;
    renderDrawerGraph();
  });

  // Drawer & Document modal close/expand
  $('drawer-expand').addEventListener('click', () => {
    state.drawerWide = !state.drawerWide;
    $('drawer-panel').classList.toggle('is-wide', state.drawerWide);
    window.setTimeout(() => {
      syncGraphHudClearance($('drawer-graph-stage'));
      drawerGraph?.resize();
    }, 180);
  });
  const closeDrawer = () => {
    stopDrawerReplay();
    drawerGraph?.setVisible(false);
    state.drawerSwarmId = null;
    state.workerDetail = null;
    state.drawerInspectorSig = '';
    state.drawerDetailSig = '';
    state.drawerDetailTargetKey = '';
    state.etag = null;
    renderDrawer();
  };
  $('drawer-close').addEventListener('click', closeDrawer);
  $('drawer-backdrop').addEventListener('click', (ev) => {
    if (ev.target === $('drawer-backdrop')) closeDrawer();
  });
  $('doc-modal-close').addEventListener('click', () => $('doc-modal-backdrop').classList.add('hidden'));
  $('doc-modal-backdrop').addEventListener('click', (ev) => {
    if (ev.target === $('doc-modal-backdrop')) $('doc-modal-backdrop').classList.add('hidden');
  });

  // Layered Escape dismissal: Document Modal -> Drawer Graph Sidebar -> Drawer -> Fleet Graph Sidebar
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const docModal = $('doc-modal-backdrop');
    if (!docModal.classList.contains('hidden')) {
      docModal.classList.add('hidden');
      ev.preventDefault();
      return;
    }
    if (state.drawerSwarmId) {
      if (
        state.drawerTab === 'graph' &&
        (state.drawerSelectedNode || state.drawerSelectedEdge || state.drawerSelectedTask)
      ) {
        state.drawerSelectedNode = null;
        state.drawerSelectedEdge = null;
        state.drawerSelectedTask = null;
        renderDrawerGraph();
        ev.preventDefault();
        return;
      }
      closeDrawer();
      ev.preventDefault();
      return;
    }
    if (
      state.centerView === 'graph' &&
      state.graphLayout === 'map' &&
      (state.fleetSelectedNode || state.fleetSelectedEdge || state.fleetSelectedTask)
    ) {
      state.fleetSelectedNode = null;
      state.fleetSelectedEdge = null;
      state.fleetSelectedTask = null;
      renderGlobalGraphView();
      ev.preventDefault();
    }
  });

  // Delegated change events for dynamically rendered selects/switches
  document.addEventListener('change', (ev) => {
    const t = ev.target as HTMLElement | null;
    if (!t) return;
    if (t instanceof HTMLSelectElement && t.dataset.swarmBudgetGuard) {
      const swarmId = t.dataset.swarmBudgetGuard;
      const mode = t.value as 'off' | 'warn' | 'enforce';
      void callServer<{ snapshot?: SwarmSnapshot }>('ui_control', {
        swarm_id: swarmId,
        action: 'set_budget_guard',
        budget_guard: mode,
        include_swarm: state.drawerSwarmId === swarmId,
      }).then((res) => {
        if (res?.snapshot) applySnapshot(res.snapshot);
        if (res) showToast(`Budget guard → ${mode}`);
      });
      return;
    }
    if (t instanceof HTMLSelectElement && t.dataset.setField) {
      updateSettingsField(t.dataset.setField, t.value);
      return;
    }
    if (t instanceof HTMLInputElement && t.dataset.setNum) {
      updateSettingsField(t.dataset.setNum, Number(t.value));
      return;
    }
    if (t instanceof HTMLInputElement && t.dataset.resNum) {
      updateResourcesField('num', t.dataset.resNum, Number(t.value));
      return;
    }
    if ((t instanceof HTMLInputElement || t instanceof HTMLSelectElement) && t.dataset.resProj) {
      updateResourcesField('proj', t.dataset.resProj, t.value);
      return;
    }
    if (t instanceof HTMLInputElement && t.dataset.resProjBool) {
      updateResourcesField('projBool', t.dataset.resProjBool, t.checked);
      return;
    }
    if (t.id === 'dm-by-group') {
      state.drawerMembersByGroup = (t as HTMLInputElement).checked;
      renderDrawer();
    } else if (t.id === 'dm-show-killed') {
      state.drawerMembersShowKilled = (t as HTMLInputElement).checked;
      renderDrawer();
    } else if (t.id === 'dr-rep-tag') {
      state.drawerReportTag = (t as HTMLSelectElement).value;
      state.drawerReportPage = 0;
      renderDrawer();
    } else if (t.id === 'dr-rep-worker') {
      state.drawerReportWorker = (t as HTMLSelectElement).value;
      state.drawerReportPage = 0;
      renderDrawer();
    } else if (t.id === 'dr-rep-latest') {
      state.drawerReportLatest = (t as HTMLInputElement).checked;
      state.drawerReportPage = 0;
      renderDrawer();
    } else if (t.id === 'dr-insp-hide-tools') {
      state.drawerInspectorHideTools = (t as HTMLInputElement).checked;
      renderDrawer();
    } else if (t instanceof HTMLSelectElement && t.dataset.ucCycleSelect) {
      if (t.dataset.ucCycleSelect === 'gemini') state.usage.geminiCycleKey = t.value || null;
      else if (t.dataset.ucCycleSelect === 'claude') state.usage.claudeCycleKey = t.value || null;
      else state.usage.codexCycleKey = t.value || null;
      void loadUsageAnalytics(false);
    } else if (t instanceof HTMLSelectElement && t.dataset.ucDeepScope) {
      state.usage.deepScope = t.value as UsageDeepScope;
      renderUsageView();
    }
  });

  // Delegated click events
  document.addEventListener('click', async (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    // Usage & Drain tab controls
    if (target.closest('[data-usage-refresh]')) {
      await loadUsageAnalytics(true);
      if (!state.usage.error && !state.usage.loading) showToast('Usage and quotas refreshed');
      return;
    }
    const paceRangeBtn = target.closest<HTMLElement>('[data-uc-pace-range]');
    if (paceRangeBtn?.dataset.ucPaceRange) {
      state.usage.paceRange = paceRangeBtn.dataset.ucPaceRange as UsagePaceRange;
      renderUsageView();
      return;
    }
    const compareBtn = target.closest<HTMLElement>('[data-uc-compare]');
    if (compareBtn) {
      state.usage.compareLastWeek = !state.usage.compareLastWeek;
      renderUsageView();
      return;
    }
    const granBtn = target.closest<HTMLElement>('[data-uc-gran]');
    if (granBtn?.dataset.ucGran) {
      const g = granBtn.dataset.ucGran as UsageGranularity;
      state.usage.granularity = g;
      state.usage.preset = g === 'hour' ? '24h' : g === 'day' ? '14d' : '8w';
      state.usage.startMs = null;
      state.usage.endMs = null;
      await loadUsageAnalytics(false);
      return;
    }
    const presetBtn = target.closest<HTMLElement>('[data-uc-preset]');
    if (presetBtn?.dataset.ucPreset) {
      state.usage.preset = presetBtn.dataset.ucPreset;
      state.usage.startMs = null;
      state.usage.endMs = null;
      await loadUsageAnalytics(false);
      return;
    }
    const pageBtn = target.closest<HTMLElement>('[data-uc-page]');
    if (pageBtn?.dataset.ucPage && state.usage.data) {
      const d = state.usage.data;
      const step = state.usage.granularity === 'hour' ? HOUR_MS : state.usage.granularity === 'day' ? DAY_MS : WEEK_MS;
      const span = Math.max(step, d.rangeEndMs - d.rangeStartMs);
      if (pageBtn.dataset.ucPage === 'older') {
        state.usage.endMs = d.rangeStartMs - step;
        state.usage.startMs = d.rangeStartMs - span;
        state.usage.preset = 'custom';
      } else {
        const nextEnd = Math.min(Date.now(), d.rangeEndMs + span - step);
        state.usage.endMs = nextEnd;
        state.usage.startMs = nextEnd - span + step;
        state.usage.preset = 'custom';
      }
      await loadUsageAnalytics(false);
      return;
    }
    const modeBtn = target.closest<HTMLElement>('[data-uc-mode]');
    if (modeBtn?.dataset.ucMode) {
      state.usage.chartMode = modeBtn.dataset.ucMode as UsageChartMode;
      renderUsageView();
      return;
    }
    const toggleRt = target.closest<HTMLElement>('[data-uc-toggle-rt]');
    if (toggleRt?.dataset.ucToggleRt) {
      if (toggleRt.dataset.ucToggleRt === 'codex') {
        if (!state.usage.showCodex || state.usage.showGemini) state.usage.showCodex = !state.usage.showCodex;
      } else {
        if (!state.usage.showGemini || state.usage.showCodex) state.usage.showGemini = !state.usage.showGemini;
      }
      renderUsageView();
      return;
    }
    const qwinBtn = target.closest<HTMLElement>('[data-uc-qwin]');
    if (qwinBtn?.dataset.ucQwin) {
      state.usage.quotaWindow = qwinBtn.dataset.ucQwin as UsageQuotaWindow;
      renderUsageView();
      return;
    }
    const effScopeBtn = target.closest<HTMLElement>('[data-uc-eff-scope]');
    if (effScopeBtn?.dataset.ucEffScope) {
      state.usage.efficiencyScope = effScopeBtn.dataset.ucEffScope as EfficiencyScope;
      renderUsageView();
      return;
    }
    const localRtBtn = target.closest<HTMLElement>('[data-uc-local-rt]');
    if (localRtBtn?.dataset.ucLocalRt) {
      state.usage.localRuntime = localRtBtn.dataset.ucLocalRt as LocalGraphRuntime;
      renderUsageView();
      return;
    }
    // Center view switch
    const viewBtn = target.closest<HTMLElement>('[data-center-view]');
    if (viewBtn?.dataset.centerView) {
      const nextView = viewBtn.dataset.centerView as CenterView;
      if (state.centerView === 'usage' && nextView !== 'usage') {
        document.getElementById('uc-tip')?.remove();
      }
      state.centerView = nextView;
      renderAll();
      if (state.centerView === 'usage' && (!state.usage.data || Date.now() - state.usageLastFetchedAt >= 15_000)) {
        void loadUsageAnalytics(false);
      }
      if (state.centerView === 'portfolio' && (!state.portfolio.data || Date.now() - state.portfolio.lastFetchedAt >= 30_000)) {
        void loadPortfolioData(false);
      }
      if (state.centerView === 'resources' && (!state.resources.data || Date.now() - state.resources.lastFetchedAt >= 15_000)) {
        void loadResourcesData(false);
      }
      if (state.centerView === 'settings' && (!state.settings.draft || (!state.settings.dirty && Date.now() - state.settings.lastFetchedAt >= 30_000))) {
        void loadSettingsData(false);
      }
      if (state.centerView === 'graph' && state.graphLayout === 'map') {
        window.requestAnimationFrame(() => {
          syncGraphHudClearance($('fleet-graph-stage'));
          fleetGraph?.resize();
        });
      }
      return;
    }

    const manJumpBtn = target.closest<HTMLElement>('[data-man-jump]');
    if (manJumpBtn?.dataset.manJump) {
      document.getElementById(manJumpBtn.dataset.manJump)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    const copyPromptBtn = target.closest<HTMLElement>('[data-copy-text]');
    if (copyPromptBtn?.dataset.copyText) {
      await copyText(copyPromptBtn.dataset.copyText, 'prompt');
      return;
    }

    if (target.closest('[data-portfolio-refresh]')) {
      void loadPortfolioData(true);
      return;
    }

    const pfFilterBtn = target.closest<HTMLElement>('[data-portfolio-filter]');
    if (pfFilterBtn?.dataset.portfolioFilter) {
      state.portfolio.filter = pfFilterBtn.dataset.portfolioFilter as PortfolioFilter;
      renderPortfolioView();
      return;
    }

    const pfSelectBtn = target.closest<HTMLElement>('[data-portfolio-select]');
    if (pfSelectBtn?.dataset.portfolioSelect) {
      state.portfolio.selectedId = pfSelectBtn.dataset.portfolioSelect;
      renderPortfolioView();
      return;
    }

    if (target.closest('[data-settings-reload]')) {
      void loadSettingsData(true);
      return;
    }
    if (target.closest('[data-settings-save]')) {
      void saveSettingsData('save');
      return;
    }
    if (target.closest('[data-settings-reset]')) {
      void saveSettingsData('reset');
      return;
    }
    if (target.closest('[data-settings-discard]')) {
      if (state.settings.data?.policy) {
        state.settings.draft = clonePolicy(state.settings.data.policy);
        state.settings.dirty = false;
        renderSettingsView();
      }
      return;
    }
    const moveRtBtn = target.closest<HTMLElement>('[data-settings-move-rt]');
    if (moveRtBtn?.dataset.settingsMoveRt && state.settings.draft) {
      const rt = moveRtBtn.dataset.settingsMoveRt as WorkerRuntime;
      const dir = Number(moveRtBtn.dataset.dir ?? 0);
      const arr = [...state.settings.draft.runtimePriority];
      const idx = arr.indexOf(rt);
      const nextIdx = idx + dir;
      if (idx >= 0 && nextIdx >= 0 && nextIdx < arr.length) {
        [arr[idx], arr[nextIdx]] = [arr[nextIdx], arr[idx]];
        state.settings.draft.runtimePriority = arr;
        state.settings.dirty = true;
        renderSettingsView();
      }
      return;
    }

    if (target.closest('[data-res-refresh]')) {
      void loadResourcesData(true);
      return;
    }
    if (target.closest('[data-res-save]')) {
      void mutateResources('save');
      return;
    }
    if (target.closest('[data-res-reset]')) {
      void mutateResources('reset');
      return;
    }
    if (target.closest('[data-res-discard]')) {
      if (state.resources.data?.config) {
        state.resources.draft = cloneComputeConfig(state.resources.data.config);
        state.resources.dirty = false;
        renderResourcesView();
      }
      return;
    }
    const relLeaseBtn = target.closest<HTMLElement>('[data-res-release-lease]');
    if (relLeaseBtn?.dataset.resReleaseLease) {
      void mutateResources('release_lease', relLeaseBtn.dataset.resReleaseLease);
      return;
    }

    const layoutBtn = target.closest<HTMLElement>('[data-graph-layout]');
    if (layoutBtn?.dataset.graphLayout) {
      state.graphLayout = layoutBtn.dataset.graphLayout as GraphLayout;
      renderAll();
      return;
    }

    if (target.closest('[data-retry-drawer]')) {
      renderDrawer(true);
      await pollSnapshot(true);
      return;
    }

    if (target.closest('[data-refresh-quota]')) {
      const res = await callServer<{ snapshot?: SwarmSnapshot }>('ui_control', {
        swarm_id: state.drawerSwarmId || undefined,
        action: 'refresh_quota',
      });
      if (res?.snapshot) applySnapshot(res.snapshot);
      if (res) showToast('Quotas refreshed');
      return;
    }

    if (target.closest('[data-load-earlier]') && state.drawerSwarmId && state.snapshot?.swarm) {
      const sw = state.snapshot.swarm;
      const before = sw.messages.length > 0 ? sw.messages[0].seq : 0;
      state.drawerLoadingEarlier = true;
      renderDrawer();
      const res = await callServer<{ messages?: BoardMessage[]; hasMore?: boolean; remaining?: number }>('ui_messages', {
        swarm_id: sw.id,
        before,
        limit: 200,
      });
      state.drawerLoadingEarlier = false;
      if (res?.messages?.length && state.snapshot?.swarm?.id === sw.id) {
        const merged = [...res.messages, ...state.snapshot.swarm.messages];
        state.snapshot = {
          ...state.snapshot,
          swarm: {
            ...state.snapshot.swarm,
            messages: merged,
            messagesOffset: res.remaining ?? 0,
          },
        };
      }
      renderDrawer();
      return;
    }

    const openContractBtn = target.closest<HTMLElement>('[data-open-contract]');
    if (openContractBtn?.dataset.openContract && state.snapshot?.swarm) {
      openContractDocModal(state.snapshot.swarm, openContractBtn.dataset.openContract);
      return;
    }

    const copyContractBtn = target.closest<HTMLElement>('[data-copy-contract]');
    if (copyContractBtn?.dataset.copyContract && state.snapshot?.swarm) {
      const found = (state.snapshot.swarm.contracts ?? []).find((c) => c.id === copyContractBtn.dataset.copyContract);
      if (found) await copyText(found.content, 'contract');
      return;
    }

    const unlockBtn = target.closest<HTMLButtonElement>('[data-unlock-name]');
    if (unlockBtn?.dataset.unlockName && unlockBtn.dataset.swarmId) {
      unlockBtn.disabled = true;
      const res = await callServer<{ snapshot?: SwarmSnapshot }>('ui_control', {
        swarm_id: unlockBtn.dataset.swarmId,
        action: 'unlock',
        lock_name: unlockBtn.dataset.unlockName,
      });
      unlockBtn.disabled = false;
      if (res?.snapshot) applySnapshot(res.snapshot);
      if (res) showToast(`Unlocked ${unlockBtn.dataset.unlockName}`);
      return;
    }

    const artBtn = target.closest<HTMLElement>('[data-open-artifact]');
    if (artBtn?.dataset.openArtifact && state.drawerSwarmId) {
      await openArtifactModal(state.drawerSwarmId, artBtn.dataset.openArtifact);
      return;
    }

    const copyPathBtn = target.closest<HTMLElement>('[data-copy-path]');
    if (copyPathBtn?.dataset.copyPath) {
      await copyText(copyPathBtn.dataset.copyPath, 'artifact path');
      return;
    }

    const drKind = target.closest<HTMLElement>('[data-dr-kind]');
    if (drKind && drKind.dataset.drKind !== undefined) {
      state.drawerReportKind = drKind.dataset.drKind;
      state.drawerReportPage = 0;
      renderDrawer();
      return;
    }

    const drPage = target.closest<HTMLElement>('[data-dr-page]');
    if (drPage?.dataset.drPage) {
      state.drawerReportPage = Math.max(0, Number(drPage.dataset.drPage));
      renderDrawer();
      return;
    }

    const dmStatus = target.closest<HTMLElement>('[data-dm-status]');
    if (dmStatus?.dataset.dmStatus) {
      state.drawerMembersStatus = dmStatus.dataset.dmStatus as MembersStatusFilter;
      renderDrawer();
      return;
    }

    const dmToggle = target.closest<HTMLElement>('[data-dm-toggle-grp]');
    if (dmToggle?.dataset.dmToggleGrp) {
      const k = dmToggle.dataset.dmToggleGrp;
      if (state.drawerCollapsedMemberGroups.has(k)) state.drawerCollapsedMemberGroups.delete(k);
      else state.drawerCollapsedMemberGroups.add(k);
      renderDrawer();
      return;
    }

    const drAct = target.closest<HTMLElement>('[data-dr-act]');
    if (drAct?.dataset.drAct) {
      const act = drAct.dataset.drAct;
      const total = state.snapshot?.swarm?.messages.length ?? 0;
      const cur = state.drawerReplayLive ? total : state.drawerReplayIdx;
      if (act === 'start') setDrawerReplayIdx(1);
      else if (act === 'prev') setDrawerReplayIdx(cur - 1);
      else if (act === 'next') setDrawerReplayIdx(cur + 1);
      else if (act === 'play') {
        if (state.drawerReplayPlaying) {
          stopDrawerReplay();
          renderDrawerGraph();
        } else {
          startDrawerReplay();
        }
      } else if (act === 'live') {
        stopDrawerReplay();
        state.drawerReplayLive = true;
        state.drawerReplayIdx = total;
        renderDrawerGraph();
      }
      return;
    }

    // Left-side Graph Overlay Sidebar controls
    if (target.closest('[data-fg-close]')) {
      state.fleetSelectedNode = null;
      state.fleetSelectedEdge = null;
      state.fleetSelectedTask = null;
      renderGlobalGraphView();
      return;
    }

    if (target.closest('[data-dg-close]')) {
      state.drawerSelectedNode = null;
      state.drawerSelectedEdge = null;
      state.drawerSelectedTask = null;
      renderDrawerGraph();
      return;
    }

    const fgToggleSwarm = target.closest<HTMLElement>('[data-fg-toggle-swarm]');
    if (fgToggleSwarm?.dataset.fgToggleSwarm) {
      const sid = fgToggleSwarm.dataset.fgToggleSwarm;
      if (state.fleetCollapsedSwarms.has(sid)) {
        state.fleetCollapsedSwarms.delete(sid);
        state.fleetSelectedNode = `swarm:${sid}`;
      } else {
        state.fleetCollapsedSwarms.add(sid);
        state.fleetSelectedNode = `#${sid}`;
      }
      renderGlobalGraphView();
      fleetGraph?.settleAndFit();
      return;
    }

    const fgSelectNode = target.closest<HTMLElement>('[data-fg-select-node]');
    if (fgSelectNode?.dataset.fgSelectNode) {
      const nid = fgSelectNode.dataset.fgSelectNode;
      const expandSwarmId = fgSelectNode.dataset.fgSwarmExpand;
      if (expandSwarmId && state.fleetCollapsedSwarms.has(expandSwarmId)) {
        state.fleetCollapsedSwarms.delete(expandSwarmId);
      }
      state.graphSidebarFeedMode = 'turns';
      state.fleetSelectedNode = nid;
      state.fleetSelectedEdge = null;
      state.fleetSelectedTask = null;
      renderGlobalGraphView();
      fleetGraph?.focusNode(nid);
      return;
    }

    const dgSelectNode = target.closest<HTMLElement>('[data-dg-select-node]');
    if (dgSelectNode?.dataset.dgSelectNode) {
      const nid = dgSelectNode.dataset.dgSelectNode;
      state.graphSidebarFeedMode = 'turns';
      state.drawerSelectedNode = nid;
      state.drawerSelectedEdge = null;
      state.drawerSelectedTask = null;
      renderDrawerGraph();
      drawerGraph?.focusNode(nid);
      return;
    }

    const dgExpandTeam = target.closest<HTMLElement>('[data-dg-expand-team]');
    if (dgExpandTeam?.dataset.dgExpandTeam) {
      state.drawerCollapsedTeams.delete(dgExpandTeam.dataset.dgExpandTeam);
      state.drawerSelectedNode = null;
      renderDrawerGraph();
      drawerGraph?.settleAndFit();
      return;
    }

    const dgExpandPick = target.closest<HTMLElement>('[data-dg-expand-pick]');
    if (dgExpandPick?.dataset.dgExpandPick) {
      const sepIdx = dgExpandPick.dataset.dgExpandPick.indexOf(':');
      if (sepIdx > 0) {
        const tid = dgExpandPick.dataset.dgExpandPick.slice(0, sepIdx);
        const wname = dgExpandPick.dataset.dgExpandPick.slice(sepIdx + 1);
        state.drawerCollapsedTeams.delete(tid);
        state.graphSidebarFeedMode = 'turns';
        state.drawerSelectedNode = wname;
        state.drawerSelectedEdge = null;
        state.drawerSelectedTask = null;
        renderDrawerGraph();
        drawerGraph?.focusNode(wname);
      }
      return;
    }

    if (target.closest('[data-dg-open-board]')) {
      stopDrawerReplay();
      state.drawerTab = 'board';
      renderDrawer();
      return;
    }

    const dgOpenReports = target.closest<HTMLElement>('[data-dg-open-reports]');
    if (dgOpenReports?.dataset.dgOpenReports) {
      stopDrawerReplay();
      state.drawerReportWorker = dgOpenReports.dataset.dgOpenReports;
      state.drawerReportPage = 0;
      state.drawerTab = 'reports';
      renderDrawer();
      return;
    }

    const feedModeBtn = target.closest<HTMLElement>('[data-graph-feed-mode]');
    if (feedModeBtn?.dataset.graphFeedMode) {
      state.graphSidebarFeedMode = feedModeBtn.dataset.graphFeedMode as GraphSidebarFeedMode;
      if (state.drawerSwarmId && state.drawerTab === 'graph') renderDrawerGraphDetail(state.snapshot?.swarm ?? null);
      else renderFleetGraphDetail();
      return;
    }

    const retryGraphWorker = target.closest<HTMLElement>('[data-retry-graph-worker]');
    if (retryGraphWorker?.dataset.retryGraphWorker) {
      const sepIdx = retryGraphWorker.dataset.retryGraphWorker.indexOf('::');
      if (sepIdx > 0) {
        const sid = retryGraphWorker.dataset.retryGraphWorker.slice(0, sepIdx);
        const wname = retryGraphWorker.dataset.retryGraphWorker.slice(sepIdx + 2);
        const isDrawer = Boolean(state.drawerSwarmId === sid && state.drawerTab === 'graph');
        ensureGraphWorkerDetail(sid, wname, isDrawer ? 'drawer' : 'fleet', true, true);
        if (isDrawer) renderDrawerGraphDetail(state.snapshot?.swarm ?? null);
        else renderFleetGraphDetail();
      }
      return;
    }

    const toggleGraphReason = target.closest<HTMLElement>('[data-toggle-graph-reason]');
    if (toggleGraphReason?.dataset.toggleGraphReason) {
      ev.preventDefault();
      const key = toggleGraphReason.dataset.toggleGraphReason;
      const detailsEl = toggleGraphReason.closest('details');
      const willOpen = !state.graphExpandedReasons.has(key);
      if (willOpen) state.graphExpandedReasons.add(key);
      else state.graphExpandedReasons.delete(key);
      if (detailsEl) detailsEl.open = willOpen;
      return;
    }

    // Drawer Inspector Reasoning controls
    const toggleReasoning = target.closest<HTMLElement>('[data-toggle-reasoning]');
    if (toggleReasoning?.dataset.toggleReasoning) {
      ev.preventDefault();
      const id = toggleReasoning.dataset.toggleReasoning;
      const detailsEl = toggleReasoning.closest('details');
      const willCollapse = !state.inspectorCollapsedReasoning.has(id);
      if (willCollapse) state.inspectorCollapsedReasoning.add(id);
      else state.inspectorCollapsedReasoning.delete(id);
      if (detailsEl) detailsEl.open = !willCollapse;
      return;
    }

    const expandReasoning = target.closest<HTMLElement>('[data-expand-reasoning]');
    if (expandReasoning?.dataset.expandReasoning) {
      const id = expandReasoning.dataset.expandReasoning;
      if (state.inspectorExpandedReasoning.has(id)) state.inspectorExpandedReasoning.delete(id);
      else state.inspectorExpandedReasoning.add(id);
      renderDrawer();
      return;
    }

    const openBoardSeq = target.closest<HTMLElement>('[data-open-board-seq]');
    if (openBoardSeq?.dataset.openBoardSeq && state.drawerSwarmId) {
      $('doc-modal-backdrop').classList.add('hidden');
      const seqNum = Number(openBoardSeq.dataset.openBoardSeq);
      if (Number.isFinite(seqNum)) {
        stopDrawerReplay();
        const targetMsg = state.snapshot?.swarm?.messages.find((m) => m.seq === seqNum);
        if (targetMsg && state.drawerChannelFilter && (targetMsg.channel || 'main') !== state.drawerChannelFilter) {
          state.drawerChannelFilter = '';
        }
        state.drawerTab = 'board';
        renderDrawer();
        window.requestAnimationFrame(() => {
          const el = $('drawer-body').querySelector<HTMLElement>(`[data-msg-seq="${seqNum}"]`);
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.add('is-flash');
            window.setTimeout(() => el.classList.remove('is-flash'), 1600);
          }
        });
      }
      return;
    }

    const graphWorker = target.closest<HTMLElement>('[data-graph-worker]');
    if (graphWorker?.dataset.graphWorker && graphWorker.dataset.graphSwarm) {
      await openDrawerForWorker(graphWorker.dataset.graphSwarm, graphWorker.dataset.graphWorker);
      return;
    }

    const openDrawerGraph = target.closest<HTMLElement>('[data-open-drawer-graph]');
    if (openDrawerGraph?.dataset.openDrawerGraph) {
      openDrawerForSwarm(openDrawerGraph.dataset.openDrawerGraph, 'graph');
      return;
    }

    const openDrawerReports = target.closest<HTMLElement>('[data-open-drawer-reports]');
    if (openDrawerReports?.dataset.openDrawerReports) {
      openDrawerForSwarm(openDrawerReports.dataset.openDrawerReports, 'reports');
      return;
    }

    const openDrawerBtn = target.closest<HTMLElement>('[data-open-drawer]');
    if (openDrawerBtn?.dataset.openDrawer) {
      openDrawerForSwarm(openDrawerBtn.dataset.openDrawer, 'board');
      return;
    }

    const filterBtn = target.closest<HTMLElement>('[data-filter], [data-set-filter]');
    if (filterBtn) {
      state.filter = (filterBtn.dataset.filter || filterBtn.dataset.setFilter) as FilterMode;
      renderAll();
      return;
    }

    const channel = target.closest<HTMLElement>('[data-channel]');
    if (channel) {
      state.drawerChannelFilter = channel.dataset.channel ?? '';
      renderDrawer();
      $('drawer-body').scrollTop = 0;
      return;
    }

    const dtabBtn = target.closest<HTMLElement>('[data-dtab]');
    if (dtabBtn?.dataset.dtab) {
      if (state.drawerTab === 'graph' && dtabBtn.dataset.dtab !== 'graph') stopDrawerReplay();
      state.drawerTab = dtabBtn.dataset.dtab as DrawerTab;
      renderDrawer();
      if (state.drawerTab === 'graph') {
        window.requestAnimationFrame(() => {
          syncGraphHudClearance($('drawer-graph-stage'));
          drawerGraph?.resize();
        });
      } else if (state.drawerTab === 'worker' && !state.drawerWorker && state.snapshot?.swarm?.members.length) {
        const first = state.snapshot.swarm.members.find((m) => !m.killed) ?? state.snapshot.swarm.members[0];
        if (first && state.drawerSwarmId) await loadDrawerWorker(state.drawerSwarmId, first.name);
      }
      return;
    }

    const peekBtn = target.closest<HTMLElement>('[data-peek-worker]');
    if (peekBtn?.dataset.peekWorker && state.drawerSwarmId) {
      await loadDrawerWorker(state.drawerSwarmId, peekBtn.dataset.peekWorker);
      return;
    }

    const copyBtn = target.closest<HTMLElement>('[data-copy-conv]');
    if (copyBtn?.dataset.copyConv) {
      await copyText(`conversation://${copyBtn.dataset.copyConv}`, 'chat link');
      return;
    }

    const proposal = target.closest<HTMLButtonElement>('[data-proposal-act]');
    if (proposal?.dataset.proposalAct && proposal.dataset.proposalId && proposal.dataset.swarmId) {
      const action = proposal.dataset.proposalAct;
      proposal.disabled = true;
      const res = await callServer<{ snapshot?: SwarmSnapshot }>('ui_control', {
        swarm_id: proposal.dataset.swarmId,
        action,
        proposal_id: proposal.dataset.proposalId,
      });
      proposal.disabled = false;
      if (res?.snapshot) applySnapshot(res.snapshot);
      if (res) showToast(action === 'approve_split' ? 'Split approved' : 'Split rejected');
      return;
    }

    const apprBtn = target.closest<HTMLElement>('[data-appr-act]');
    if (apprBtn?.dataset.apprAct && apprBtn.dataset.apprId) {
      const res = await callServer<{ snapshot?: SwarmSnapshot }>('ui_control', {
        swarm_id: apprBtn.dataset.swarmId || undefined,
        action: apprBtn.dataset.apprAct,
        approval_id: apprBtn.dataset.apprId,
      });
      if (res?.snapshot) applySnapshot(res.snapshot);
      if (res) {
        const messages: Record<string, string> = {
          approve: 'Approved',
          approve_session: 'Approved for this session',
          decline: 'Declined',
        };
        showToast(messages[apprBtn.dataset.apprAct] ?? 'Response sent');
      }
      return;
    }

    const killAllBtn = target.closest<HTMLElement>('[data-kill-all]');
    if (killAllBtn?.dataset.killAll) {
      const res = await callServer<{ snapshot?: SwarmSnapshot }>('ui_control', {
        swarm_id: killAllBtn.dataset.killAll,
        action: 'kill_all',
      });
      if (res?.snapshot) applySnapshot(res.snapshot);
      if (res) showToast('Stopped all active workers');
      return;
    }

    const archBtn = target.closest<HTMLElement>('[data-toggle-archive]');
    if (archBtn?.dataset.toggleArchive) {
      const isArch = archBtn.dataset.archived === '1';
      const res = await callServer<{ snapshot?: SwarmSnapshot }>('ui_control', {
        swarm_id: archBtn.dataset.toggleArchive,
        action: isArch ? 'unarchive' : 'archive',
        include_swarm: Boolean(state.drawerSwarmId),
      });
      if (res?.snapshot) applySnapshot(res.snapshot);
      if (res) showToast(isArch ? 'Swarm restored' : 'Swarm archived');
      return;
    }

    const wAct = target.closest<HTMLElement>('[data-worker-act]');
    if (wAct?.dataset.workerAct && wAct.dataset.worker) {
      const targetSwarmId = wAct.dataset.swarmId || state.drawerSwarmId || undefined;
      const workerName = wAct.dataset.worker;
      const res = await callServer<{ snapshot?: SwarmSnapshot }>('ui_control', {
        swarm_id: targetSwarmId,
        action: wAct.dataset.workerAct,
        worker: workerName,
        include_swarm: Boolean(state.drawerSwarmId),
      });
      if (targetSwarmId) {
        state.graphWorkerCache.delete(`${targetSwarmId}::${workerName}`);
      }
      if (res?.snapshot) applySnapshot(res.snapshot);
      if (res) {
        const messages: Record<string, string> = {
          compact: `Compacted context for @${workerName}`,
          sync: `Synced worktree for @${workerName}`,
          merge: `Merged worktree for @${workerName}`,
          interrupt: `Stopped @${workerName}`,
          kill: `Killed @${workerName}`,
        };
        showToast(messages[wAct.dataset.workerAct] ?? `Updated @${workerName}`);
      }
      if (targetSwarmId && state.drawerSwarmId === targetSwarmId && state.drawerTab === 'worker' && state.drawerWorker === workerName) {
        void loadDrawerWorker(targetSwarmId, workerName);
      }
    }
  });
}

async function boot(): Promise<void> {
  wireEvents();

  app.ontoolresult = (result) => {
    const snap = extractStructured<SwarmSnapshot>(result);
    if (snap && 'swarms' in snap) applySnapshot(snap);
  };
  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    fleetGraph?.refreshTheme();
    drawerGraph?.refreshTheme();
    for (const r of gridGraphs.values()) r.graph.refreshTheme();
  };

  window.addEventListener('resize', () => {
    syncGraphHudClearance($('fleet-graph-stage'));
    syncGraphHudClearance($('drawer-graph-stage'));
    fleetGraph?.resize();
    drawerGraph?.resize();
    for (const r of gridGraphs.values()) r.graph.resize();
  });

  window.setInterval(() => void pollSnapshot(), 1500);
  document.addEventListener('visibilitychange', () => {
    const visible = !document.hidden;
    fleetGraph?.setVisible(visible && state.centerView === 'graph' && state.graphLayout === 'map');
    drawerGraph?.setVisible(visible && Boolean(state.drawerSwarmId) && state.drawerTab === 'graph');
    for (const r of gridGraphs.values()) {
      r.graph.setVisible(visible && state.centerView === 'graph' && state.graphLayout === 'grid' && r.isIntersecting);
    }
    if (visible) void pollSnapshot();
  });

  if (await ensureConnected()) {
    await pollSnapshot(true);
  }
}

void boot();
