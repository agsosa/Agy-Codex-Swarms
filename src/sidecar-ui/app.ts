import type {
  BoardAttachment,
  BoardMemberState,
  PinnedContract,
  ResourceLockInfo,
  SplitProposal,
  SwarmArtifact,
  BoardMessage,
  MemberTier,
  PendingApproval,
  QuotaWindowTelemetry,
  SwarmGroup,
  SwarmMember,
  SwarmSnapshot,
  SystemAttentionItem,
  WorkerEvent,
  WorkerRuntime,
} from '../server/types.js';
import type { WorktreeDiffResult } from '../server/worktree-manager.js';
import {
  NeuralForceGraph,
  teamRuntimeMix,
  type NeuralEdgeSpec,
  type NeuralGraphInput,
  type NeuralHoverState,
  type NeuralNodeSpec,
  type NeuralTaskTabulaSpec,
  type NeuralTeamSpec,
} from './neural-graph.js';
import {
  buildInspectorTimeline,
  formatActivityGroupLabel,
  formatOutputMeta,
  formatStepDuration,
  isFocusModeEntry,
  parseCommandEvent,
  renderChatMarkdown,
  structureReasoningTrace,
  type TimelineEntry,
} from './inspector-timeline.js';

declare global {
  interface Window {
    __ANTIGRAVITY_SIDECAR_SEARCH__?: string;
    sidecar?: {
      conversationId?: string;
      fetch?: typeof fetch;
      ui?: {
        toggleConversation?: (conversationId: string) => void;
        toggleAuxPane?: (opts: { tabType: string; uri: string }) => void;
      };
    };
  }
}

interface SidecarSnapshot extends SwarmSnapshot {
  liveControl?: boolean;
  unchanged?: boolean;
}

interface WorkerDetailPayload {
  member: SwarmMember;
  events: WorkerEvent[];
  liveDraft: string;
  diff: WorktreeDiffResult | null;
  approvals: PendingApproval[];
}

type TabName = 'board' | 'members' | 'reports' | 'inspector' | 'graph';

const rawSearch =
  (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
  window.location.search;
const urlParams = new URLSearchParams(rawSearch);
const currentConv = (): string => window.sidecar?.conversationId || urlParams.get('conversationId') || '';

const BOARD_CHUNK_SIZE = 200;
const INITIAL_TAIL = 80;
const REPORTS_PAGE_SIZE = 50;
const OBSERVER_ROLE_RE = /\b(monitor|narrator|observer)\b/i;
const boardMdCache = new Map<string, string>();

function renderBoardMarkdownCached(m: BoardMessage): string {
  const key = `${m.seq}:${m.text.length}`;
  const hit = boardMdCache.get(key);
  if (hit !== undefined) return hit;
  const html = renderChatMarkdown(m.text, { seqAttr: 'data-jump-seq', copyButtons: true });
  if (boardMdCache.size >= 1200) {
    const oldest = boardMdCache.keys().next().value;
    if (oldest !== undefined) boardMdCache.delete(oldest);
  }
  boardMdCache.set(key, html);
  return html;
}

function isObserverRole(role: string | null | undefined): boolean {
  return OBSERVER_ROLE_RE.test((role || '').trim());
}

type Swarm = NonNullable<SwarmSnapshot['swarm']>;
const runtimeOf = (m: { runtime?: WorkerRuntime }): WorkerRuntime =>
  m.runtime === 'gemini' ? 'gemini' : m.runtime === 'claude' ? 'claude' : 'codex';
const runtimeLabelOf = (rt: WorkerRuntime): string =>
  rt === 'gemini' ? 'Gemini' : rt === 'claude' ? 'Claude' : 'Codex';
const runtimeIconOf = (rt: WorkerRuntime): string =>
  rt === 'gemini' ? IC_GEMINI_SVG : rt === 'claude' ? IC_CLAUDE_SVG : IC_CODEX_SVG;
const runtimeClassOf = (rt: WorkerRuntime): string =>
  rt === 'gemini' ? 'is-gemini' : rt === 'claude' ? 'is-claude' : 'is-codex';
const tierOf = (m: { tier?: MemberTier }) => m.tier ?? 'worker';
const isTaskMember = (m: Pick<SwarmMember, 'tier' | 'role'>) =>
  tierOf(m) !== 'overseer' && !isObserverRole(m.role);

function runtimePill(m: SwarmMember, mixed: boolean): string {
  const rt = runtimeOf(m);
  if (rt === 'gemini') return '<span class="pill pill-gemini">Gemini</span>';
  if (rt === 'claude') return '<span class="pill pill-claude">Claude</span>';
  return mixed ? '<span class="pill pill-codex">Codex</span>' : '';
}

function tierPill(m: SwarmMember): string {
  if (tierOf(m) === 'sub_orchestrator') return '<span class="pill pill-lead">lead</span>';
  if (tierOf(m) === 'overseer') {
    return `<span class="pill pill-overseer">overseer · ${esc(m.overseerMode ?? 'read_only')}</span>`;
  }
  return '';
}

function basePill(m: SwarmMember): string {
  return m.baseBranch ? `<span class="pill mono">base · ${esc(m.baseBranch)}</span>` : '';
}

function pausedPill(m: SwarmMember): string {
  return m.paused === true ? '<span class="pill pill-warn" title="Messages queued until this worker resumes">paused</span>' : '';
}

const state: {
  conv: string;
  snapshot: SidecarSnapshot | null;
  etag: string | null;
  tab: TabName;
  selectedWorker: string | null;
  inspectorSubtab: 'timeline' | 'diff';
  inspectorHideTools: boolean;
  inspectorFollow: boolean;
  inspectorExpandedGroups: Set<string>;
  inspectorExpandedSteps: Set<string>;
  inspectorCollapsedProse: Set<string>;
  inspectorShellKey: string | null;
  inspectorHeaderSig: string;
  inspectorSubtabSig: string;
  inspectorContentSig: string;
  workerDetail: WorkerDetailPayload | null;
  workerDetailFetchSeq: number;
  workerDetailAbort: AbortController | null;
  searchQuery: string;
  boardFromFilter: string;
  boardToFilter: string;
  boardGroupFilter: string;
  boardChannelFilter: string;
  boardRenderLimit: number;
  boardRenderSig: string;
  collapsedTeams: Set<string>;
  collapsedTasks: Set<string>;
  expandedSeqs: Set<number>;
  messagesOffset: number;
  totalMessages: number;
  loadingEarlier: boolean;
  followBoard: boolean;
  membersByGroup: boolean;
  showKilled: boolean;
  membersSearch: string;
  membersStatusFilter: 'all' | 'working' | 'attention' | 'high_ctx';
  membersCollapsedGroups: Set<string>;
  membersVisibleGroupKeys: string[];
  // Graph + Timeline replay state
  graphGroupFilter: string;
  graphHideInactive: boolean;
  graphShowKilled: boolean;
  graphShowTasks: boolean;
  graphSearch: string;
  graphSelectedNode: string | null;
  graphSelectedEdge: string | null;
  graphSelectedLock: string | null;
  graphSelectedTask: string | null;
  graphPreviewSplit: boolean;
  graphWorkerCache: Map<
    string,
    { detail: WorkerDetailPayload | null; fetchedAt: number; swarmId: string; failedAt?: number }
  >;
  graphWorkerInFlight: string | null;
  graphWorkerFetchSeq: number;
  graphWorkerAbort: AbortController | null;
  graphDetailExpanded: Set<string>;
  graphDetailSelectionKey: string;
  graphDetailTopHtml: string;
  graphDetailChatHtml: string;
  expandAllEdges: boolean;
  replayLive: boolean;
  replayIdx: number; // 1-based index into messages (0 = no messages)
  replayPlaying: boolean;
  replaySpeed: number;
  replayPacing: 'even' | 'real';
  replayTimer: number | null;
  replayStates: Record<number, Record<string, BoardMemberState>>;
  replayStatesMinSeq: number;
  replayStatesMaxSeq: number;
  replayStatesSwarmId: string | null;
  loadingReplayStates: boolean;
  polling: boolean;
  pollStartedAt: number;
  pollAbort: AbortController | null;
} = {
  conv: '',
  snapshot: null,
  etag: null,
  tab: 'board',
  selectedWorker: null,
  inspectorSubtab: 'timeline',
  inspectorHideTools: false,
  inspectorFollow: true,
  inspectorExpandedGroups: new Set<string>(),
  inspectorExpandedSteps: new Set<string>(),
  inspectorCollapsedProse: new Set<string>(),
  inspectorShellKey: null,
  inspectorHeaderSig: '',
  inspectorSubtabSig: '',
  inspectorContentSig: '',
  workerDetail: null,
  workerDetailFetchSeq: 0,
  workerDetailAbort: null,
  searchQuery: '',
  boardFromFilter: '',
  boardToFilter: '',
  boardGroupFilter: '',
  boardChannelFilter: '',
  boardRenderLimit: BOARD_CHUNK_SIZE,
  boardRenderSig: '',
  collapsedTeams: new Set<string>(),
  collapsedTasks: new Set<string>(),
  expandedSeqs: new Set<number>(),
  messagesOffset: 0,
  totalMessages: 0,
  loadingEarlier: false,
  followBoard: true,
  membersByGroup: true,
  showKilled: false,
  membersSearch: '',
  membersStatusFilter: 'all',
  membersCollapsedGroups: new Set<string>(),
  membersVisibleGroupKeys: [],
  graphGroupFilter: '',
  graphHideInactive: false,
  graphShowKilled: false,
  graphShowTasks: true,
  graphSearch: '',
  graphSelectedNode: null,
  graphSelectedEdge: null,
  graphSelectedLock: null,
  graphSelectedTask: null,
  graphPreviewSplit: false,
  graphWorkerCache: new Map(),
  graphWorkerInFlight: null,
  graphWorkerFetchSeq: 0,
  graphWorkerAbort: null,
  graphDetailExpanded: new Set<string>(),
  graphDetailSelectionKey: '',
  graphDetailTopHtml: '',
  graphDetailChatHtml: '',
  expandAllEdges: false,
  replayLive: true,
  replayIdx: 0,
  replayPlaying: false,
  replaySpeed: 1,
  replayPacing: 'even',
  replayTimer: null,
  replayStates: {},
  replayStatesMinSeq: Infinity,
  replayStatesMaxSeq: 0,
  replayStatesSwarmId: null,
  loadingReplayStates: false,
  polling: false,
  pollStartedAt: 0,
  pollAbort: null,
};

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function fmtShortTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 100_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n > 0 ? `${(n / 1_000).toFixed(1)}k` : '0k';
}

function fmtContextLabel(used: number | undefined, max: number | null | undefined): string {
  const u = used ?? 0;
  if (max && max > 0) return `${fmtK(u)}/${fmtK(max)}`;
  if (u > 0) return `${fmtK(u)}`;
  return '0k';
}

function fmtDurShort(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || sec < 0) return '';
  if (sec < 60) return `${sec}s`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

function fmtDrainRate(rate: number | null | undefined, warmingUp?: boolean): string {
  if (rate === null || rate === undefined || rate <= 0) return '0%/h';
  const base = rate >= 10 ? `${rate.toFixed(0)}%/h` : rate >= 1 ? `${rate.toFixed(1)}%/h` : `${rate.toFixed(2)}%/h`;
  return warmingUp ? `~${base}` : base;
}

function quotaFillColor(w: QuotaWindowTelemetry, runtime: WorkerRuntime = 'codex'): string {
  if (w.usedPercent >= 90 || w.willExceedBeforeReset) return 'var(--err)';
  if (w.usedPercent >= 70) return 'var(--warn)';
  if (runtime === 'gemini') return 'var(--violet)';
  if (runtime === 'claude') return 'var(--claude)';
  return 'var(--ok)';
}

function renderQuota(): void {
  const strip = $('quota-strip');
  const q = state.snapshot?.quota;
  const codexWindows = q?.primary?.windows ?? [];
  const geminiWindows = q?.gemini?.windows ?? [];
  const claudeWindows = q?.claude?.windows ?? [];
  if (codexWindows.length === 0 && geminiWindows.length === 0 && claudeWindows.length === 0) {
    if (
      state.snapshot?.codexConnected ||
      state.snapshot?.runtimes?.gemini?.available ||
      state.snapshot?.runtimes?.claude?.available
    ) {
      strip.classList.remove('hidden');
      strip.innerHTML = `<span class="muted">Loading quota…</span><button type="button" class="quota-refresh-btn" data-refresh-quota="1" title="Refresh quota" aria-label="Refresh quota">↻</button>`;
    } else {
      strip.classList.add('hidden');
      strip.innerHTML = '';
    }
    return;
  }

  strip.classList.remove('hidden');
  const planPill = q?.planType ? `<span class="pill" title="Codex plan">${esc(q.planType)}</span>` : '';
  const fmtPctVal = (n: number, prec?: 'integer' | 'float') =>
    prec === 'float' ? (n >= 10 ? `${n.toFixed(1)}%` : `${n.toFixed(2)}%`) : `${Math.round(n)}%`;
  const activeProviders =
    Number(codexWindows.length > 0) + Number(geminiWindows.length > 0) + Number(claudeWindows.length > 0);

  const renderChips = (list: QuotaWindowTelemetry[], rt: WorkerRuntime, prefix: string) =>
    list
      .map((w) => {
        const col = quotaFillColor(w, rt);
        const rateCls = w.willExceedBeforeReset
          ? 'quota-rate is-err'
          : (w.drainRatePerHour ?? 0) > 0 && w.usedPercent >= 65
            ? 'quota-rate is-warn'
            : 'quota-rate';
        const resetStr = w.secondsUntilReset !== null ? `↻ ${fmtDurShort(w.secondsUntilReset)}` : '';
        const effMetric =
          rt === 'codex'
            ? q?.efficiency?.codex?.weekly
            : rt === 'gemini'
              ? q?.efficiency?.gemini?.weekly
              : q?.efficiency?.claude?.weekly;
        const tip = [
          `${prefix} ${w.label} · ${fmtPctVal(w.usedPercent, w.precision)} used · ${fmtPctVal(w.remainingPercent, w.precision)} left`,
          `${fmtDrainRate(w.drainRatePerHour, w.warmingUp)} (${w.rateSource === 'window_avg' ? 'window average' : w.rateSource === 'recent' ? 'recent usage' : 'idle'})`,
          w.sessionStartedAt ? `Session started ${new Date(w.sessionStartedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : null,
          w.localUsedPercent !== undefined && (w.localUsedPercent > 0 || (w.remoteUsedPercent ?? 0) > 0)
            ? `This PC: ${w.localUsedPercent.toFixed(1)}% · Remote: ${(w.remoteUsedPercent ?? 0).toFixed(1)}%`
            : null,
          effMetric?.totalPerPct ? `~${fmtK(effMetric.totalPerPct)} tokens per 1% of weekly quota (${fmtK(effMetric.inputPerPct ?? 0)} in · ${fmtK(effMetric.outputPerPct ?? 0)} out)` : null,
          w.hoursToLimit !== null
            ? `Limit in ~${w.hoursToLimit}h${w.willExceedBeforeReset ? ' (before reset)' : ''}`
            : null,
          w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : null,
        ]
          .filter(Boolean)
          .join('\n');
        const tagPrefix = rt === 'gemini' ? 'G·' : rt === 'claude' ? 'Cl·' : 'C·';
        const lbl = activeProviders > 1 ? `${tagPrefix}${w.label}` : w.label;
        const lblStyle =
          rt === 'gemini' ? 'color:var(--violet);' : rt === 'claude' ? 'color:var(--claude);' : '';
        return `
        <span class="quota-chip" title="${esc(tip)}">
          <span class="quota-lbl" style="${lblStyle}">${esc(lbl)}</span>
          <span class="quota-bar-track"><span class="quota-bar-fill" style="width:${Math.max(w.usedPercent > 0 ? 4 : 0, Math.min(100, w.usedPercent))}%;background:${col};"></span></span>
          <span class="quota-pct" style="color:${w.usedPercent >= 70 || w.willExceedBeforeReset ? col : 'var(--fg)'};">${esc(fmtPctVal(w.usedPercent, w.precision))}</span>
          <span class="${rateCls}">${esc(fmtDrainRate(w.drainRatePerHour, w.warmingUp))}</span>
          ${resetStr ? `<span class="quota-reset">${esc(resetStr)}</span>` : ''}
        </span>
      `;
      })
      .join('');

  const codexHtml = renderChips(codexWindows, 'codex', 'Codex');
  const geminiHtml = renderChips(geminiWindows, 'gemini', 'Gemini');
  const claudeHtml = renderChips(claudeWindows, 'claude', 'Claude');
  strip.innerHTML = `${planPill}${codexHtml}${geminiHtml}${claudeHtml}<button type="button" class="quota-refresh-btn" data-refresh-quota="1" title="Refresh quota" aria-label="Refresh quota">↻</button>`;
}

function dotClass(status: string): string {
  if (status === 'working' || status === 'starting') return 'dot-working';
  if (status === 'needs_approval') return 'dot-approval';
  if (status === 'errored') return 'dot-error';
  if (status === 'killed') return 'dot-killed';
  return 'dot-waiting';
}

function statusColor(status: string): string {
  if (status === 'working' || status === 'starting') return 'var(--ok)';
  if (status === 'needs_approval') return 'var(--warn)';
  if (status === 'errored') return 'var(--err)';
  if (status === 'killed') return 'var(--fg-3)';
  return 'var(--fg-2)';
}

function groupColorOf(groups: SwarmGroup[], groupId: string | null): string {
  if (!groupId) return 'var(--fg-3)';
  const found = groups.find((g) => g.id === groupId);
  return found?.color || '#c084fc';
}

const ACTION_TOASTS: Record<string, string> = {
  approve: 'Approved',
  approve_session: 'Approved for this session',
  decline: 'Declined',
  compact: 'Context compacted',
  handoff: 'Handed off',
  sync: 'Worktree synced',
  merge: 'Changes merged',
  interrupt: 'Stopped',
  kill: 'Killed',
  bypass_gate: 'Gate bypassed',
};

let toastTimer: number | null = null;
function showToast(msg: string): void {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.add('hidden'), 2800);
}

const POLL_TIMEOUT_MS = 12_000;
const POLL_STUCK_MS = 18_000;
const API_TIMEOUT_MS = 20_000;
const POST_TIMEOUT_MS = 45_000;
const MEDIA_TIMEOUT_MS = 30_000;
const REPLAY_STATES_CHUNK = 200;
const MAX_CONCURRENT_ARTIFACT_IMAGES = 2;
const MAX_CONCURRENT_ARTIFACT_TEXT = 2;
const MAX_CACHED_IMAGE_BLOBS = 160;
const MAX_CACHED_VIDEO_BLOBS = 2;
const VIDEO_CHUNK_BYTES = 1024 * 1024; // 1 MiB sequential chunks read cleanly to EOF (zero socket leaks)
const MAX_INLINE_VIDEO_PREVIEW_BYTES = 35 * 1024 * 1024; // 35 MiB hard inline sidebar preview ceiling

function fmtMediaBytes(bytes: number | undefined | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

function sidecarFetch(input: string, init?: RequestInit, timeoutMs = API_TIMEOUT_MS): Promise<Response> {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : window.fetch.bind(window);
  const controller = new AbortController();
  const callerSignal = init?.signal;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  let timer: number | null = null;
  const cleanup = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  };
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => {
      const err = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  const fetchPromise = Promise.resolve().then(() => f(input, { ...init, signal: controller.signal }));
  // Prevent unhandled rejection if timeout settles first and the underlying fetch later rejects.
  fetchPromise.catch(() => {});
  return Promise.race([fetchPromise, timeoutPromise]).finally(cleanup);
}

async function apiGet<T>(path: string, backgroundPoll = false, signal?: AbortSignal): Promise<T | null> {
  try {
    const init: RequestInit = {
      method: 'GET',
      cache: 'no-store',
      signal,
      ...(backgroundPoll ? { headers: { 'X-Sidecar-Background-Poll': '1' } } : {}),
    };
    const res = await sidecarFetch(path, init, backgroundPoll ? POLL_TIMEOUT_MS : API_TIMEOUT_MS);
    const data = await res.json();
    if (!res.ok) {
      const errMsg = data.error || `HTTP ${res.status}`;
      $('meta-line').textContent = `Error: ${errMsg}`;
      if (!backgroundPoll) showToast(errMsg);
      return null;
    }
    return data as T;
  } catch (err) {
    if (signal?.aborted) return null;
    const errMsg = (err as Error).message || 'Request failed';
    if (!state.snapshot) $('meta-line').textContent = `Connection error: ${errMsg}`;
    if (!backgroundPoll) showToast(errMsg);
    return null;
  }
}

async function apiPost<T>(path: string, body: Record<string, unknown>): Promise<T | null> {
  try {
    const res = await sidecarFetch(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      POST_TIMEOUT_MS,
    );
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || `HTTP ${res.status}`);
      return null;
    }
    return data as T;
  } catch (err) {
    showToast((err as Error).message || 'Request failed');
    return null;
  }
}

function openFile(absPath: string): void {
  const norm = absPath.replace(/\\/g, '/');
  const uri = norm.startsWith('file://') ? norm : norm.startsWith('/') ? `file://${norm}` : `file:///${norm}`;
  if (window.sidecar?.ui?.toggleAuxPane) {
    window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
  } else {
    showToast(`File: ${absPath}`);
  }
}

function formatMessageHtml(text: string): string {
  let html = esc(text);
  // Highlight @#group mentions first
  html = html.replace(
    /(^|[^A-Za-z0-9_-])(@#[a-z0-9][a-z0-9_-]{0,23})\b/gi,
    (_m, pre: string, handle: string) => `${pre}<span class="mention-pill is-group">${handle}</span>`,
  );
  // Highlight @agent mentions
  html = html.replace(
    /(^|[^A-Za-z0-9_-])(@[A-Za-z0-9][A-Za-z0-9_-]{0,31})\b/g,
    (_m, pre: string, handle: string) => {
      const isCoord = handle.toLowerCase() === '@coordinator';
      return `${pre}<span class="mention-pill${isCoord ? ' is-coord' : ''}">${handle}</span>`;
    },
  );
  // Clickable #seq references
  html = html.replace(/(^|\s)#(\d+)\b/g, (_m, pre: string, seq: string) => {
    return `${pre}<button type="button" class="seq-ref" data-jump-seq="${seq}">#${seq}</button>`;
  });
  return html;
}

function stopReplay(): void {
  state.replayPlaying = false;
  if (state.replayTimer !== null) {
    window.clearTimeout(state.replayTimer);
    state.replayTimer = null;
  }
}

function nextReplayDelayMs(list: BoardMessage[], nextIdx1Based: number): number {
  if (state.replayPacing === 'real' && nextIdx1Based >= 2 && nextIdx1Based <= list.length) {
    const prevTs = Date.parse(list[nextIdx1Based - 2].time);
    const curTs = Date.parse(list[nextIdx1Based - 1].time);
    if (Number.isFinite(prevTs) && Number.isFinite(curTs)) {
      const gap = Math.max(0, curTs - prevTs);
      const clamped = Math.max(220, Math.min(3200, gap));
      return Math.max(140, Math.round(clamped / state.replaySpeed));
    }
  }
  return Math.max(220, Math.round(1400 / state.replaySpeed));
}

function scheduleReplayStep(): void {
  if (!state.replayPlaying) return;
  const list = state.snapshot?.swarm?.messages ?? [];
  if (state.replayIdx >= list.length) {
    stopReplay();
    state.replayLive = true;
    renderGraph();
    return;
  }
  const delay = nextReplayDelayMs(list, state.replayIdx + 1);
  state.replayTimer = window.setTimeout(() => {
    state.replayTimer = null;
    if (!state.replayPlaying) return;
    const curList = state.snapshot?.swarm?.messages ?? [];
    if (state.replayIdx >= curList.length) {
      stopReplay();
      state.replayLive = true;
      renderGraph();
      return;
    }
    state.replayIdx += 1;
    renderGraph();
    scheduleReplayStep();
  }, delay);
}

function startReplay(): void {
  if (state.messagesOffset > 0) {
    void loadEarlierMessages({ forReplay: true });
  }
  const msgs = state.snapshot?.swarm?.messages ?? [];
  if (msgs.length === 0) return;
  if (state.replayLive || state.replayIdx >= msgs.length) {
    state.replayIdx = 1;
  }
  state.replayLive = false;
  state.replayPlaying = true;
  if (state.replayTimer !== null) {
    window.clearTimeout(state.replayTimer);
    state.replayTimer = null;
  }
  renderGraph();
  void ensureReplayStatesLoaded();
  scheduleReplayStep();
}

function setReplayIndex(idx: number): void {
  if (state.messagesOffset > 0 && idx <= 2) {
    void loadEarlierMessages({ forReplay: true });
  }
  const len = state.snapshot?.swarm?.messages.length ?? 0;
  stopReplay();
  if (len === 0) {
    state.replayIdx = 0;
    state.replayLive = true;
  } else {
    state.replayIdx = Math.max(1, Math.min(idx, len));
    state.replayLive = state.replayIdx >= len;
  }
  renderGraph();
  if (!state.replayLive) void ensureReplayStatesLoaded();
}

function getReplayStatesForMsg(msg: BoardMessage): Record<string, BoardMemberState> | undefined {
  const cached = state.replayStates[msg.seq];
  if (cached || !msg.memberStates) return cached;
  return Object.fromEntries(
    Object.entries(msg.memberStates).filter((entry): entry is [string, BoardMemberState] => entry[1] !== null),
  );
}

function nextMissingReplayRange(msgs: BoardMessage[]): { sinceSeq: number; upToSeq: number } | null {
  if (msgs.length === 0) return null;
  const firstSeq = msgs[0].seq;
  const lastSeq = msgs[msgs.length - 1].seq;
  if (state.replayStatesMaxSeq === 0) {
    return { sinceSeq: Math.max(firstSeq, lastSeq - REPLAY_STATES_CHUNK + 1), upToSeq: lastSeq };
  }
  if (firstSeq < state.replayStatesMinSeq) {
    const upToSeq = state.replayStatesMinSeq - 1;
    return { sinceSeq: Math.max(firstSeq, upToSeq - REPLAY_STATES_CHUNK + 1), upToSeq };
  }
  if (lastSeq > state.replayStatesMaxSeq) {
    const sinceSeq = state.replayStatesMaxSeq + 1;
    return { sinceSeq, upToSeq: Math.min(lastSeq, sinceSeq + REPLAY_STATES_CHUNK - 1) };
  }
  return null;
}

async function ensureReplayStatesLoaded(): Promise<void> {
  const sw = state.snapshot?.swarm;
  // Never download historical replay states while in Live mode — renderGraph uses live roster directly.
  if (state.tab !== 'graph' || state.replayLive || !sw || state.loadingReplayStates) return;
  const range = nextMissingReplayRange(sw.messages);
  if (!range) return;
  const cache = state.replayStates;
  const qs = new URLSearchParams({
    swarmId: sw.id,
    sinceSeq: String(range.sinceSeq),
    upToSeq: String(range.upToSeq),
  });
  state.loadingReplayStates = true;
  try {
    const res = await apiGet<{ swarmId: string; head: number; states: typeof cache }>(
      `/api/replay-states?${qs.toString()}`,
    );
    // A switch away and back to the same swarm also creates a new cache.
    if (cache !== state.replayStates || !res?.states || res.swarmId !== state.replayStatesSwarmId) return;
    Object.assign(cache, res.states);
    state.replayStatesMinSeq = Math.min(state.replayStatesMinSeq, range.sinceSeq);
    state.replayStatesMaxSeq = Math.max(state.replayStatesMaxSeq, range.upToSeq);
    if (state.tab === 'graph') renderGraph();
  } finally {
    if (cache === state.replayStates) {
      state.loadingReplayStates = false;
      const curMsgs = state.snapshot?.swarm?.messages ?? [];
      if (state.tab === 'graph' && !state.replayLive && nextMissingReplayRange(curMsgs)) {
        void ensureReplayStatesLoaded();
      }
    }
  }
}

function applySnapshot(snap: SidecarSnapshot): void {
  const prevSwarm = state.snapshot?.swarm ?? null;
  const prevSwarmId = prevSwarm?.id ?? null;

  if (snap.swarm && prevSwarm && snap.swarm.id === prevSwarmId && snap.swarm.delta) {
    const existing = prevSwarm.messages;
    const lastSeq = existing.length > 0 ? existing[existing.length - 1].seq : 0;
    const appended = snap.swarm.messages.filter((m) => m.seq > lastSeq);
    const merged = appended.length > 0 ? [...existing, ...appended] : existing;
    const nextTotal = snap.swarm.totalMessages ?? state.messagesOffset + merged.length;
    snap = {
      ...snap,
      swarm: {
        ...snap.swarm,
        messages: merged,
        delta: false,
      },
    };
    state.totalMessages = nextTotal;
  } else if (snap.swarm && prevSwarm && snap.swarm.id === prevSwarmId && prevSwarm.messages.length > 0 && (snap.swarm.messagesOffset ?? 0) > 0) {
    // Preserve already-loaded earlier chunks when a control action returns a tailed snapshot for the same swarm.
    const incoming = snap.swarm.messages;
    const firstIncomingSeq = incoming[0]?.seq ?? Infinity;
    const preservedEarlier = prevSwarm.messages.filter((m) => m.seq < firstIncomingSeq);
    const merged = preservedEarlier.length > 0 ? [...preservedEarlier, ...incoming] : incoming;
    const nextTotal = snap.swarm.totalMessages ?? Math.max(state.totalMessages, merged.length);
    const nextOffset = Math.max(0, nextTotal - merged.length);
    snap = {
      ...snap,
      swarm: {
        ...snap.swarm,
        messages: merged,
        messagesOffset: nextOffset,
      },
    };
    state.messagesOffset = nextOffset;
    state.totalMessages = nextTotal;
  } else if (snap.swarm) {
    state.messagesOffset = snap.swarm.messagesOffset ?? 0;
    state.totalMessages = snap.swarm.totalMessages ?? state.messagesOffset + snap.swarm.messages.length;
  } else {
    state.messagesOffset = 0;
    state.totalMessages = 0;
  }

  state.snapshot = snap;
  state.etag = snap.etag;

  const swarmId = snap.swarm?.id ?? null;
  if (swarmId !== state.replayStatesSwarmId || (snap.swarm?.head ?? 0) < (prevSwarm?.head ?? 0)) {
    state.replayStates = {};
    state.replayStatesMinSeq = Infinity;
    state.replayStatesMaxSeq = 0;
    state.replayStatesSwarmId = swarmId;
    state.loadingReplayStates = false;
  }
  if (swarmId !== prevSwarmId) {
    closeModal();
    releaseVideos($('reports-grid'));
    clearArtifactMediaCaches();
    reportKind = '';
    reportsPage = 1;
    lastReports = '';
    contractsOpen = false;
    boardMdCache.clear();
    state.boardRenderLimit = BOARD_CHUNK_SIZE;
    $('report-tag').innerHTML = $('report-worker').innerHTML = '';
    $('reports-grid').replaceChildren();
    $('reports-pagination').classList.add('hidden');
    $<HTMLInputElement>('report-latest').checked = true;
    stopReplay();
    state.replayLive = true;
    state.graphGroupFilter = '';
    state.graphSearch = '';
    state.graphSelectedNode = null;
    state.graphSelectedEdge = null;
    state.graphSelectedLock = null;
    state.graphSelectedTask = null;
    state.graphPreviewSplit = false;
    state.graphShowKilled = false;
    resetGraphDetailState();
    const gsInput = document.getElementById('graph-search') as HTMLInputElement | null;
    if (gsInput) gsInput.value = '';
    const gskInput = document.getElementById('graph-show-killed') as HTMLInputElement | null;
    if (gskInput) gskInput.checked = false;
    state.boardFromFilter = '';
    state.boardToFilter = '';
    state.boardGroupFilter = '';
    state.boardRenderSig = '';
    state.membersSearch = '';
    state.membersStatusFilter = 'all';
    state.membersCollapsedGroups.clear();
    const msInput = document.getElementById('members-search') as HTMLInputElement | null;
    if (msInput) msInput.value = '';
    state.boardChannelFilter = '';
    state.collapsedTeams.clear();
    state.collapsedTasks.clear();
    state.workerDetail = null;
    state.expandedSeqs.clear();
    state.selectedWorker = null;
    resetInspectorViewState();
  }
  if (snap.swarm) {
    if (state.replayLive) {
      state.replayIdx = snap.swarm.messages.length;
    } else if (state.replayIdx > snap.swarm.messages.length) {
      state.replayIdx = snap.swarm.messages.length;
    }
    if (!state.selectedWorker) {
      const first = snap.swarm.members.find((m) => !m.killed) ?? snap.swarm.members[0];
      if (first) state.selectedWorker = first.name;
    }
  } else {
    stopReplay();
    state.selectedWorker = null;
    state.workerDetail = null;
    resetInspectorViewState();
  }
  renderAll();
  if (state.tab === 'graph' && !state.replayLive) void ensureReplayStatesLoaded();
}

function renderHeader(): void {
  const snap = state.snapshot;
  if (!snap) return;

  const badge = $('codex-badge');
  if (snap.codex) {
    badge.textContent = `codex ${snap.codex.version}`;
    badge.className = `pill ${snap.codexConnected ? 'pill-ok' : ''}`;
    badge.title = `${snap.codex.path} (${snap.codex.source})`;
  } else {
    badge.textContent = snap.liveControl ? 'codex ready' : 'read-only';
    badge.className = 'pill';
  }

  const gemini = snap.runtimes?.gemini;
  const geminiBadge = $('gemini-badge');
  geminiBadge.className = gemini?.available ? 'pill pill-gemini' : 'pill hidden';
  if (gemini?.available) {
    geminiBadge.textContent = `agy ${(gemini.version ?? '').replace(/^agy\s+/i, '')}`.trim();
    geminiBadge.title = `${gemini.path ?? 'agy'} (${gemini.source})`;
  }

  const claude = snap.runtimes?.claude;
  const claudeBadge = $('claude-badge');
  claudeBadge.className = claude?.available ? 'pill pill-claude' : 'pill hidden';
  if (claude?.available) {
    claudeBadge.textContent = `claude ${(claude.version ?? '').replace(/^claude\s+/i, '')}`.trim();
    claudeBadge.title = `${claude.path ?? 'claude'} (${claude.source})`;
  }

  const liveDot = $('live-dot');
  const titleEl = $('swarm-title');
  const metaLine = $('meta-line');

  if (!snap.swarm) {
    titleEl.textContent = 'Codex Swarm';
    metaLine.title = '';
    liveDot.className = 'status-dot dot-idle';
    metaLine.textContent = snap.conversationId
      ? 'No active swarm'
      : 'Waiting for chat…';
    return;
  }

  titleEl.textContent = snap.swarm.title;
  const alive = snap.swarm.members.filter((m) => !m.killed);
  const tasks = alive.filter(isTaskMember);
  const working = tasks.filter((m) => m.status === 'working' || m.status === 'starting').length;
  const waiting = tasks.filter((m) => m.status === 'waiting').length;
  const leads = alive.filter((m) => tierOf(m) === 'sub_orchestrator').length;
  const overseers = alive.filter((m) => tierOf(m) === 'overseer').length;
  const approvals = snap.swarm.approvals.length;
  const errored = alive.filter((m) => m.status === 'errored').length;
  const groupCount = (snap.swarm.groups ?? []).length;

  liveDot.className =
    approvals > 0
      ? 'status-dot dot-approval'
      : working > 0
        ? 'status-dot dot-working'
        : errored > 0
          ? 'status-dot dot-error'
          : 'status-dot dot-waiting';

  metaLine.textContent = [
    `${working} working`,
    `${waiting} idle`,
    snap.swarm.budgetGuard && snap.swarm.budgetGuard !== 'off' ? `guard:${snap.swarm.budgetGuard}` : null,
    snap.swarm.hierarchical ? `${leads} lead${leads === 1 ? '' : 's'}` : null,
    snap.swarm.hierarchical ? `${overseers} overseer${overseers === 1 ? '' : 's'}` : null,
    groupCount > 0 ? `${groupCount} group${groupCount === 1 ? '' : 's'}` : null,
    approvals > 0 ? `${approvals} approval${approvals === 1 ? '' : 's'}` : null,
    errored > 0 ? `${errored} error${errored === 1 ? '' : 's'}` : null,
    snap.swarm.workspaceDir,
  ]
    .filter(Boolean)
    .join(' · ');

  metaLine.title = metaLine.textContent;
  $('count-board').textContent = String(state.totalMessages || snap.swarm.messages.length);
  $('count-members').textContent = String(tasks.length);
}

function renderAttention(): void {
  const strip = $('attention-strip');
  const items: SystemAttentionItem[] = state.snapshot?.swarm?.systemAttention ?? [];
  if (items.length === 0) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  const members = state.snapshot?.swarm?.members ?? [];
  strip.innerHTML = items
    .map((item) => {
      const pillCls = item.severity === 'high' ? 'pill-err' : 'pill-warn';
      const label = item.kind === 'high_context' ? 'context' : item.kind;
      const member = members.find((m) => m.name === item.worker);
      const canCompact = item.kind === 'high_context' && member && !member.killed;
      return `
      <div class="attention-item${item.severity === 'med' ? ' is-med' : ''}">
        <div style="flex:1;min-width:0;">
          <span class="pill ${pillCls}">${esc(label)}</span>
          <strong style="margin-left:4px;">@${esc(item.worker)}</strong>
          <span style="margin-left:4px;">${esc(item.summary)}</span>
        </div>
        <div class="attention-actions">
          ${item.kind === 'high_context' && member && !member.killed ? handoffButton(member) : ''}
          ${
            canCompact
              ? `<button class="btn btn-sm" data-worker-act="compact" data-worker="${esc(item.worker)}">Compact</button>`
              : ''
          }
          <button class="btn btn-ghost btn-sm" data-inspect-worker="${esc(item.worker)}">Inspect</button>
        </div>
      </div>
    `;
    })
    .join('');
}

function renderApprovals(): void {
  const strip = $('approval-strip');
  const approvals = state.snapshot?.swarm?.approvals ?? [];
  if (approvals.length === 0) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = approvals
    .map(
      (a) => `
      <div class="approval-item">
        <div style="font-size:12px;flex:1;min-width:0;">
          <strong>@${esc(a.worker)}</strong>
          ${a.runtime ? ` <span class="pill ${a.runtime === 'claude' ? 'pill-claude' : a.runtime === 'gemini' ? 'pill-gemini' : ''}">${esc(a.runtime)}</span>` : ''}
          · <span class="pill pill-warn">${esc(a.kind)}</span> ${esc(a.summary)}
        </div>
        <div class="approval-actions">
          <button class="btn btn-primary btn-sm" data-appr-act="approve" data-appr-id="${esc(a.id)}">Approve</button>
          ${a.kind !== 'user_input' ? `<button class="btn btn-sm" data-appr-act="approve_session" data-appr-id="${esc(a.id)}" title="Approve for this session">For session</button>` : ''}
          <button class="btn btn-danger btn-sm" data-appr-act="decline" data-appr-id="${esc(a.id)}">Decline</button>
        </div>
      </div>
    `,
    )
    .join('');
}

function channelColor(swarm: Swarm, id: string): string {
  if (!id) return 'var(--accent)';
  if (id === 'main') return 'var(--fg-3)';
  if (id === 'leads') return 'var(--gold)';
  if (id === 'overseer') return 'var(--violet)';
  return swarm.channels?.find((ch) => ch.id === id)?.color || groupColorOf(swarm.groups, id);
}

// Mirror BoardStore's private channel scopes when visualizing broadcasts.
// The server enforces access. Main and legacy team broadcasts reach everyone.
function broadcastTo(msg: BoardMessage, member: SwarmMember, hierarchical?: boolean): boolean {
  if (!msg.all || msg.agent === member.name) return false;
  const hist = getReplayStatesForMsg(msg)?.[member.name];
  const tier = hist?.tier ?? tierOf(member);
  if (tier === 'overseer' || isObserverRole(member.role)) return true;
  if (msg.channel === 'overseer') return false;
  if (msg.channel === 'leads') return tier === 'sub_orchestrator';
  return !hierarchical || !msg.channel || msg.channel === 'main' || msg.channel === (hist ? hist.group : member.group);
}

function renderChannels(swarm: Swarm): void {
  const channels = swarm.channels ?? [];
  const bar = $('board-channels');
  const visible = channels.length > 1 || Boolean(swarm.hierarchical);
  bar.classList.toggle('hidden', !visible);
  const selected = state.boardChannelFilter;
  const tab = (id: string, count: number, label: string) => `
    <button type="button" role="tab" class="gchip" data-board-channel="${esc(id)}"
      aria-selected="${id === selected}" style="--channel:${esc(channelColor(swarm, id))}" title="${esc(label)}">
      ${id ? '<span class="channel-dot"></span>' : ''}${id ? '#' + esc(id) : 'All'}
      <span class="gcnt">${count}</span>
    </button>`;
  const html = visible
    ? tab('', swarm.messages.length, 'All posts') + channels.map((ch) => tab(ch.id, ch.count, ch.label)).join('')
    : '';
  if (bar.innerHTML !== html) bar.innerHTML = html;

  const target = $('composer-target');
  target.classList.toggle('hidden', !selected);
  target.style.setProperty('--channel', channelColor(swarm, selected));
  $('composer-destination').textContent = selected ? `Posting to #${selected}` : '';
}

function renderBoard(): void {
  const swarm = state.snapshot?.swarm;
  if (!swarm) return;

  const groups = swarm.groups ?? [];
  const memberByName = new Map(swarm.members.map((m) => [m.name, m]));

  renderChannels(swarm);
  renderContractsBar(swarm.contracts ?? []);
  // Populate From / To / Group filter dropdowns
  const senderSet = new Set<string>(['coordinator', ...swarm.members.map((m) => m.name)]);
  for (const m of swarm.messages) senderSet.add(m.agent);
  const senders = Array.from(senderSet).sort((a, b) => (a === 'coordinator' ? -1 : b === 'coordinator' ? 1 : a.localeCompare(b)));

  const fromSel = $<HTMLSelectElement>('board-from-filter');
  const fromOpts = [
    `<option value="">From: All</option>`,
    ...senders.map((s) => `<option value="${esc(s)}"${state.boardFromFilter === s ? ' selected' : ''}>From: @${esc(s)}</option>`),
  ].join('');
  if (fromSel.innerHTML !== fromOpts) fromSel.innerHTML = fromOpts;

  const toSel = $<HTMLSelectElement>('board-to-filter');
  const toOpts = [
    `<option value="">To: All</option>`,
    `<option value="__all__"${state.boardToFilter === '__all__' ? ' selected' : ''}>To: @all</option>`,
    ...groups.map((g) => `<option value="#${esc(g.id)}"${state.boardToFilter === `#${g.id}` ? ' selected' : ''}>To: @#${esc(g.id)}</option>`),
    ...senders.map((s) => `<option value="${esc(s)}"${state.boardToFilter === s ? ' selected' : ''}>To: @${esc(s)}</option>`),
  ].join('');
  if (toSel.innerHTML !== toOpts) toSel.innerHTML = toOpts;

  const grpSel = $<HTMLSelectElement>('board-group-filter');
  const desiredOpts = [
    `<option value="">All groups</option>`,
    ...groups.map((g) => `<option value="${esc(g.id)}"${state.boardGroupFilter === g.id ? ' selected' : ''}>#${esc(g.id)}</option>`),
  ].join('');
  if (grpSel.innerHTML !== desiredOpts) grpSel.innerHTML = desiredOpts;
  grpSel.classList.toggle('hidden', groups.length === 0);

  const feed = $('board-feed');
  const alive = swarm.members.filter((m) => !m.killed);
  $('mention-chips').innerHTML = [
    `<button type="button" class="chip" data-insert-mention="@all ">@all</button>`,
    ...groups.map(
      (g) =>
        `<button type="button" class="chip" style="border-color:${esc(g.color || '#c084fc')};" title="${esc(g.description || g.label)}" data-insert-mention="@#${esc(g.id)} ">@#${esc(g.id)}</button>`,
    ),
    ...alive.map(
      (m) =>
        `<button type="button" class="chip" title="${esc(m.focus || m.role)}" data-insert-mention="@${esc(m.name)} ">@${esc(m.name)}</button>`,
    ),
  ].join('');

  const q = state.searchQuery.trim().toLowerCase();
  const ff = state.boardFromFilter;
  const tf = state.boardToFilter;
  const gf = state.boardGroupFilter;
  const filtered = swarm.messages.filter((m) => {
    if (state.boardChannelFilter && (m.channel || 'main') !== state.boardChannelFilter) return false;
    if (ff && m.agent !== ff) return false;
    if (tf) {
      if (tf === '__all__') {
        if (!m.all) return false;
      } else if (tf.startsWith('#')) {
        const gId = tf.slice(1);
        if (!(m.groupMentions ?? []).includes(gId) && m.channel !== gId) return false;
      } else {
        const recipient = memberByName.get(tf);
        const hit = m.mentions.includes(tf) || (m.viaGroup ?? []).includes(tf) ||
          (recipient ? broadcastTo(m, recipient, swarm.hierarchical) : m.all);
        if (!hit) return false;
      }
    }
    if (gf) {
      const senderGroup = memberByName.get(m.agent)?.group ?? null;
      const inGroupMentions = (m.groupMentions ?? []).includes(gf);
      const inChannel = m.channel === gf;
      const targetsInGroup = [...m.mentions, ...(m.viaGroup ?? [])].some(
        (name) => memberByName.get(name)?.group === gf,
      );
      if (senderGroup !== gf && !inGroupMentions && !inChannel && !targetsInGroup) return false;
    }
    if (!q) return true;
    return (
      m.text.toLowerCase().includes(q) ||
      m.agent.toLowerCase().includes(q) ||
      (m.channel ?? '').toLowerCase().includes(q) ||
      m.mentions.some((x) => x.toLowerCase().includes(q)) ||
      (m.groupMentions ?? []).some((x) => x.toLowerCase().includes(q))
    );
  });

  const renderLimit = Math.max(BOARD_CHUNK_SIZE, state.boardRenderLimit);
  const visible = filtered.length > renderLimit ? filtered.slice(filtered.length - renderLimit) : filtered;
  const hiddenInMemory = filtered.length - visible.length;
  const hiddenTotal = hiddenInMemory + state.messagesOffset;
  const totalKnown = Math.max(filtered.length + state.messagesOffset, state.totalMessages);

  const lastMsg = visible[visible.length - 1];
  const firstMsg = visible[0];
  const boardSig = JSON.stringify([
    swarm.id,
    state.messagesOffset,
    renderLimit,
    state.loadingEarlier,
    state.boardChannelFilter,
    ff,
    tf,
    gf,
    q,
    filtered.length,
    visible.length,
    firstMsg?.seq ?? 0,
    lastMsg?.seq ?? 0,
    lastMsg?.time ?? '',
    [...state.expandedSeqs].sort((a, b) => a - b),
  ]);
  if (state.boardRenderSig === boardSig) return;
  state.boardRenderSig = boardSig;

  const wasAtBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
  const prevScrollTop = feed.scrollTop;
  const hasActiveFilter = Boolean(state.boardChannelFilter || ff || tf || gf || q);
  const nextChunk = Math.min(BOARD_CHUNK_SIZE, hiddenTotal);
  const loadEarlierHtml =
    hiddenTotal > 0 || renderLimit > BOARD_CHUNK_SIZE
      ? `<div class="load-earlier-wrap">
          <span class="load-earlier-info muted mono">${visible.length} of ${hasActiveFilter ? `${filtered.length} match${filtered.length === 1 ? '' : 'es'}${state.messagesOffset > 0 ? ` · ${state.messagesOffset} older` : ''}` : `${totalKnown} posts`}</span>
          ${
            hiddenTotal > 0
              ? `<button type="button" class="btn btn-ghost btn-sm" data-load-earlier="${BOARD_CHUNK_SIZE}"${state.loadingEarlier ? ' disabled' : ''}>${state.loadingEarlier ? 'Loading…' : `Load ${nextChunk} older post${nextChunk === 1 ? '' : 's'} (${hiddenTotal} left)`}</button>`
              : ''
          }
          ${
            renderLimit > BOARD_CHUNK_SIZE
              ? `<button type="button" class="btn btn-ghost btn-sm" data-collapse-board="1">Latest ${BOARD_CHUNK_SIZE}</button>`
              : ''
          }
        </div>`
      : '';

  if (visible.length === 0) {
    feed.innerHTML = `${loadEarlierHtml}<div class="muted text-sm" style="padding:20px;text-align:center;">${hasActiveFilter ? 'No matching posts.' : 'No posts yet.'}</div>`;
    return;
  }

  feed.innerHTML =
    loadEarlierHtml +
    visible
      .map((m: BoardMessage) => {
        const isSystem = m.kind === 'system' || m.kind === 'group_change';
        if (isSystem) {
          const isLargeSystem = m.text.length > 140 || m.text.includes('\n');
          return `
            <div class="msg-system-row" data-seq="${m.seq}">
              <span class="msg-system-pill${isLargeSystem ? ' is-multiline' : ''}">
                <span class="msg-system-agent">@${esc(m.agent)}</span>
                <span class="msg-system-text">${formatMessageHtml(m.text)}</span>
                <span class="msg-system-meta">#${m.seq} · ${esc(fmtShortTime(m.time))}</span>
              </span>
            </div>`;
        }

        const senderMember = memberByName.get(m.agent);
        const senderGroup = senderMember?.group ?? null;
        const isCoord = m.agent === 'coordinator';
        const isUser = m.agent === 'user';
        const isLead = senderMember ? tierOf(senderMember) === 'sub_orchestrator' : false;
        const senderRt: WorkerRuntime = isCoord ? 'gemini' : senderMember ? runtimeOf(senderMember) : 'codex';

        const railColor = isCoord
          ? 'var(--gold)'
          : m.kind === 'question' || m.kind === 'approval'
            ? 'var(--warn)'
            : m.kind === 'proposal'
              ? 'var(--violet)'
              : m.kind === 'audit'
                ? 'var(--violet)'
                : m.channel && m.channel !== 'main'
                  ? channelColor(swarm, m.channel)
                  : senderGroup
                    ? groupColorOf(groups, senderGroup)
                    : senderRt === 'gemini'
                      ? 'var(--violet)'
                      : senderRt === 'claude'
                        ? 'var(--claude)'
                        : 'var(--accent)';

        const rowCls = [
          'msg-row',
          isCoord ? 'msg-coord' : '',
          isUser ? 'msg-user' : '',
          isLead ? 'msg-lead' : '',
          m.mentions.includes('coordinator') && !isCoord ? 'msg-to-coord' : '',
          m.kind === 'question' || m.kind === 'approval' ? 'msg-question' : '',
          m.kind === 'proposal' ? 'msg-proposal' : '',
          m.kind === 'audit' ? 'msg-audit' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const recips = [
          ...(m.all ? ['@all'] : []),
          ...(m.groupMentions ?? []).map((g) => `@#${g}`),
          ...m.mentions.map((x) => `@${x}`),
        ];
        const isLong = m.text.length > 680 || m.text.split('\n').length > 10;
        const expanded = state.expandedSeqs.has(m.seq);
        const channelTag =
          m.channel && m.channel !== 'main'
            ? `<span class="msg-ch-pill" style="--channel:${esc(channelColor(swarm, m.channel))}" title="#${esc(m.channel)} channel">#${esc(m.channel)}</span>`
            : '';
        const senderGroupTag =
          senderGroup && senderGroup !== m.channel
            ? `<span class="msg-grp-pill" style="--grp:${esc(groupColorOf(groups, senderGroup))}">#${esc(senderGroup)}</span>`
            : '';
        const kindBadge =
          m.kind === 'question'
            ? '<span class="msg-kind-badge is-warn">question</span>'
            : m.kind === 'proposal'
              ? '<span class="msg-kind-badge is-violet">split proposal</span>'
              : m.kind === 'audit'
                ? '<span class="msg-kind-badge is-violet">audit</span>'
                : m.kind === 'brief'
                  ? '<span class="msg-kind-badge is-accent">brief</span>'
                  : '';

        const avatarHtml = isCoord
          ? `<span class="msg-avatar is-coord" title="Swarm coordinator">${IC_GEMINI_SVG}</span>`
          : isUser
            ? `<span class="msg-avatar is-user">U</span>`
            : `<span class="msg-avatar ${isLead ? 'is-lead' : runtimeClassOf(senderRt)}">${runtimeIconOf(senderRt)}</span>`;

        const senderEl =
          senderMember && !isCoord && !isUser
            ? `<button type="button" class="msg-sender-btn" data-inspect-worker="${esc(m.agent)}" title="Inspect @${esc(m.agent)}">@${esc(m.agent)}</button>`
            : `<span class="msg-sender${isCoord ? ' is-coord' : ''}">@${esc(m.agent)}</span>`;

        return `
          <article class="${rowCls}" data-seq="${m.seq}" style="--msg-rail:${esc(railColor)};">
            <div class="msg-head">
              <div class="msg-head-left">
                ${avatarHtml}
                ${senderEl}
                ${senderMember ? tierPill(senderMember) : ''}
                ${senderGroupTag}
                ${channelTag}
                ${kindBadge}
                ${
                  recips.length
                    ? `<span class="msg-recipients"><span class="msg-arrow">→</span> ${recips
                        .map((r) => `<span class="msg-recip${r === '@coordinator' ? ' is-coord' : ''}">${esc(r)}</span>`)
                        .join(' ')}</span>`
                    : ''
                }
              </div>
              <div class="msg-head-right">
                <button type="button" class="msg-copy-btn" data-copy-msg="${m.seq}" title="Copy Markdown">Copy</button>
                <span class="msg-seq-tag mono">#${m.seq}</span>
                <span class="msg-time" title="${esc(m.time)}">${esc(fmtShortTime(m.time))}</span>
              </div>
            </div>
            <div class="msg-body ic-md${isLong && !expanded ? ' is-clamped' : ''}">${renderBoardMarkdownCached(m)}</div>
            ${m.attachments?.map(renderAttachment).join('') ?? ''}
            ${
              isLong
                ? `<div class="msg-expand-row"><button type="button" class="msg-toggle-more" data-toggle-expand="${m.seq}">${expanded ? 'Show less ▴' : 'Show full post ▾'}</button></div>`
                : ''
            }
          </article>
        `;
      })
      .join('');

  hydrateArtifactImages(feed);

  if (state.followBoard && (wasAtBottom || filtered.length <= 5)) {
    feed.scrollTop = feed.scrollHeight;
  } else {
    feed.scrollTop = prevScrollTop;
  }
}

function handoffButton(m: SwarmMember): string {
  return `<button class="btn btn-sm" data-worker-act="handoff" data-worker="${esc(m.name)}">Handoff</button>`;
}

const GENERIC_ROLES = new Set(['worker', 'sub_orchestrator', 'overseer', 'coordinator', 'lead']);

function shortBranchLabel(branch: string): string {
  const parts = branch.split('/');
  if (parts.length <= 2) return branch;
  return `…/${parts[parts.length - 1]}`;
}

function memberStatusLabel(m: SwarmMember): { text: string; cls: string } {
  if (m.killed) return { text: 'killed', cls: 'is-killed' };
  if (m.status === 'working' || m.status === 'starting') return { text: m.status, cls: 'is-working' };
  if (m.status === 'needs_approval') return { text: 'approval', cls: 'is-warn' };
  if (m.status === 'errored') return { text: 'errored', cls: 'is-err' };
  return { text: 'idle', cls: 'is-idle' };
}

function renderMemberCardHtml(
  m: SwarmMember,
  groups: SwarmGroup[],
  opts: { showGroupPill: boolean; teamColor?: string; isLead?: boolean; parentLead?: string | null },
): string {
  const gate = m.gateStatus ?? (m.completionGate ? 'pending' : null);
  const isWorking = m.status === 'working' || m.status === 'starting';
  const rt = runtimeOf(m);
  const ctxUsed = m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0;
  const ctxMax = m.tokenUsage?.contextMax ?? null;
  const ctxPct = ctxMax && ctxMax > 0 ? Math.min(100, Math.round((ctxUsed / ctxMax) * 100)) : null;
  const ctxCol =
    ctxPct !== null && ctxPct >= 85 ? 'var(--err)' : ctxPct !== null && ctxPct >= 65 ? 'var(--warn)' : 'var(--ok)';
  const ctxToneCls =
    ctxPct !== null && ctxPct >= 85 ? ' is-err' : ctxPct !== null && ctxPct >= 65 ? ' is-warn' : '';
  const grpCol = groupColorOf(groups, m.group);
  const st = memberStatusLabel(m);
  const roleTrim = (m.role || '').trim();
  const showCustomRole = roleTrim && !GENERIC_ROLES.has(roleTrim.toLowerCase());

  const cardClasses = [
    'member-card',
    m.killed ? 'is-killed' : '',
    isWorking ? 'is-working' : '',
    m.status === 'needs_approval' ? 'is-approval' : '',
    m.status === 'errored' ? 'is-errored' : '',
    opts.isLead ? 'is-lead' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const badges: string[] = [];
  if (opts.showGroupPill && m.group) {
    badges.push(
      `<span class="mc-tag" style="border-color:color-mix(in srgb, ${esc(grpCol)} 45%, transparent);color:${esc(grpCol)};">#${esc(m.group)}</span>`,
    );
  }
  if (showCustomRole) {
    badges.push(`<span class="mc-tag" title="${esc(roleTrim)}">${esc(roleTrim)}</span>`);
  }
  if (m.parent && m.parent !== 'coordinator' && m.parent !== opts.parentLead) {
    badges.push(`<span class="mc-tag" title="Reports to @${esc(m.parent)}">↳ @${esc(m.parent)}</span>`);
  }
  if (m.branchName) {
    badges.push(
      `<span class="mc-tag mono" title="Branch: ${esc(m.branchName)}">${esc(shortBranchLabel(m.branchName))}</span>`,
    );
  }
  if (m.baseBranch) {
    badges.push(`<span class="mc-tag mono" title="Base branch: ${esc(m.baseBranch)}">base · ${esc(shortBranchLabel(m.baseBranch))}</span>`);
  }
  if (m.ownedFiles?.length) {
    badges.push(
      `<span class="mc-tag mono" title="${esc(m.ownedFiles.join('\n'))}">files:${m.ownedFiles.length}</span>`,
    );
  }
  if (gate) {
    badges.push(
      `<span class="mc-tag ${gate === 'passed' ? 'is-ok' : 'is-warn'}">gate:${esc(gate)}</span>`,
    );
  }
  if (m.wakeMode && m.wakeMode !== 'mentions') {
    badges.push(`<span class="mc-tag" title="Wake mode">wake:${esc(m.wakeMode)}</span>`);
  }
  if (tierOf(m) !== 'overseer' && isObserverRole(m.role)) {
    badges.push(`<span class="mc-tag" title="Excluded from the task graph">observer</span>`);
  }

  const cardStyle = opts.teamColor ? ` style="--card-team:${esc(opts.teamColor)}"` : '';

  return `
    <article class="${cardClasses}"${cardStyle}>
      <div class="mc-head">
        <div class="mc-id">
          <span class="status-dot ${dotClass(m.status)}"></span>
          <button type="button" class="mc-name" data-inspect-worker="${esc(m.name)}" title="Inspect @${esc(m.name)}">@${esc(m.name)}</button>
          ${tierPill(m)}${pausedPill(m)}
        </div>
        <span class="mc-model ${runtimeClassOf(rt)}" title="${esc(`${runtimeLabelOf(rt)} · ${m.model} (${m.effort}${m.serviceTier === 'fast' ? ', fast' : ''})`)}">
          ${runtimeIconOf(rt)}
          <span>${esc(m.model)} · ${esc(m.effort)}${m.serviceTier === 'fast' ? ' · fast' : ''}</span>
        </span>
      </div>
      ${m.focus ? `<div class="mc-focus" title="${esc(m.focus)}">${esc(m.focus)}</div>` : ''}
      ${badges.length > 0 ? `<div class="mc-tags">${badges.join('')}</div>` : ''}
      ${m.activity && (isWorking || m.activityKind === 'retrying') ? `<div class="mc-activity shimmer" title="${esc(m.activity)}">${esc(m.activity)}</div>` : ''}
      ${m.error ? `<div class="mc-error" title="${esc(m.error)}">${m.errorKind === 'quota' ? '<strong>[quota]</strong> ' : ''}${esc(m.error)}</div>` : ''}
      <div class="mc-stats">
        <span class="mc-stat-status ${st.cls}">${esc(st.text)}</span>
        <span class="mc-stat-sep">·</span>
        <span class="mc-stat-num" title="${m.steps} steps">${m.steps}s</span>
        <span class="mc-stat-sep">·</span>
        <span class="mc-stat-num" title="${m.posts} board posts">${m.posts}p</span>
        ${
          m.tokenUsage
            ? `<span class="mc-ctx${ctxToneCls}" title="${esc(`Context: ${fmtContextLabel(ctxUsed, ctxMax)}${ctxPct !== null ? ` (${ctxPct}%)` : ''} · Billed total: ${fmtTokens(m.tokenUsage.total)}`)}">
                <span class="mono">${esc(fmtContextLabel(ctxUsed, ctxMax))}</span>
                ${
                  ctxPct !== null
                    ? `<span class="mc-ctx-track"><span class="mc-ctx-fill" style="width:${Math.max(ctxPct > 0 ? 4 : 0, ctxPct)}%;background:${ctxCol};"></span></span><span class="mc-ctx-pct mono">${ctxPct}%</span>`
                    : ''
                }
              </span>`
            : ''
        }
      </div>
      <div class="mc-actions">
        <button type="button" class="mc-btn is-primary" data-inspect-worker="${esc(m.name)}">Inspect</button>
        ${isWorking ? `<button type="button" class="mc-btn is-warn" data-worker-act="interrupt" data-worker="${esc(m.name)}">Stop</button>` : ''}
        ${gate === 'pending' && !m.killed ? `<button type="button" class="mc-btn is-warn" data-worker-act="bypass_gate" data-worker="${esc(m.name)}">Bypass</button>` : ''}
        ${!m.killed && !isWorking && ctxUsed > 0 ? `<button type="button" class="mc-btn" data-worker-act="compact" data-worker="${esc(m.name)}" title="Compact thread context">Compact</button>` : ''}
        ${!m.killed && m.status === 'waiting' && ctxUsed > 0 ? `<button type="button" class="mc-btn" data-worker-act="handoff" data-worker="${esc(m.name)}" title="Start a new thread in this worktree">Handoff</button>` : ''}
        ${!m.killed && !isWorking && m.worktreePath ? `<button type="button" class="mc-btn" data-worker-act="sync" data-worker="${esc(m.name)}" title="Sync worktree with base branch">Sync</button>` : ''}
        ${!m.killed ? `<button type="button" class="mc-btn" data-assign-group="${esc(m.name)}" title="Set group and focus">Group</button>` : ''}
        ${!m.killed ? `<button type="button" class="mc-btn is-danger" data-worker-act="kill" data-worker="${esc(m.name)}">Kill</button>` : ''}
      </div>
    </article>
  `;
}

type TeamMember = Pick<SwarmMember, 'name' | 'group' | 'tier' | 'parent'>;

function teamOf(m: TeamMember, roster: TeamMember[], groups: SwarmGroup[]): string | null {
  const ownTeam = (member: TeamMember) =>
    member.group || groups.find((g) => g.lead === member.name)?.id || null;
  const parent = m.parent && m.parent !== 'coordinator' ? roster.find((p) => p.name === m.parent) : null;
  return ownTeam(m) || (parent ? ownTeam(parent) : null);
}

function teamLead<T extends TeamMember>(members: T[], group?: SwarmGroup): T | undefined {
  return members.find((m) => m.name === group?.lead) ?? members.find((m) => tierOf(m) === 'sub_orchestrator');
}

function memberCtxPercent(m: SwarmMember): number | null {
  const ctxMax = m.tokenUsage?.contextMax;
  if (!ctxMax || ctxMax <= 0) return null;
  const ctxUsed = m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0;
  return Math.min(100, Math.round((ctxUsed / ctxMax) * 100));
}

function renderMembers(): void {
  const swarm = state.snapshot?.swarm;
  if (!swarm) return;
  const groups = swarm.groups ?? [];
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const killedCount = swarm.members.filter((m) => m.killed).length;
  $('show-killed-label').textContent = `Show killed (${killedCount})`;

  const baseList = swarm.members.filter((m) => state.showKilled || !m.killed);
  const workingCount = baseList.filter((m) => !m.killed && (m.status === 'working' || m.status === 'starting')).length;
  const attentionCount = baseList.filter((m) => !m.killed && (m.status === 'needs_approval' || m.status === 'errored')).length;
  const highCtxCount = baseList.filter((m) => !m.killed && (memberCtxPercent(m) ?? 0) >= 75).length;

  const active = swarm.members.filter((m) => !m.killed && isTaskMember(m)).length;
  const activeTeams = new Set(
    swarm.members.filter((m) => !m.killed).map((m) => teamOf(m, swarm.members, groups)).filter(Boolean),
  ).size;
  $('members-summary').textContent =
    activeTeams > 0
      ? `${active} active · ${activeTeams}/${groups.length} teams`
      : `${active} active · ${groups.length} group${groups.length === 1 ? '' : 's'}`;

  // Status triage pills
  const pillsEl = $('members-status-pills');
  const statusPills: string[] = [];
  if (workingCount > 0 || attentionCount > 0 || highCtxCount > 0 || state.membersStatusFilter !== 'all') {
    statusPills.push(
      `<button type="button" class="ms-pill${state.membersStatusFilter === 'all' ? ' active' : ''}" data-members-status="all">All (${baseList.length})</button>`,
    );
    if (workingCount > 0 || state.membersStatusFilter === 'working') {
      statusPills.push(
        `<button type="button" class="ms-pill is-ok${state.membersStatusFilter === 'working' ? ' active' : ''}" data-members-status="working">Working (${workingCount})</button>`,
      );
    }
    if (attentionCount > 0 || state.membersStatusFilter === 'attention') {
      statusPills.push(
        `<button type="button" class="ms-pill is-err${state.membersStatusFilter === 'attention' ? ' active' : ''}" data-members-status="attention">Attention (${attentionCount})</button>`,
      );
    }
    if (highCtxCount > 0 || state.membersStatusFilter === 'high_ctx') {
      statusPills.push(
        `<button type="button" class="ms-pill is-warn${state.membersStatusFilter === 'high_ctx' ? ' active' : ''}" data-members-status="high_ctx">High ctx (${highCtxCount})</button>`,
      );
    }
  }
  pillsEl.innerHTML = statusPills.join('');

  const q = state.membersSearch.trim().toLowerCase();
  const rank = (m: SwarmMember) =>
    m.killed ? 5 : m.status === 'needs_approval' ? 0 : m.status === 'working' || m.status === 'starting' ? 1 : m.status === 'errored' ? 2 : 3;

  const list = baseList
    .filter((m) => {
      if (state.membersStatusFilter === 'working') return !m.killed && (m.status === 'working' || m.status === 'starting');
      if (state.membersStatusFilter === 'attention') return !m.killed && (m.status === 'needs_approval' || m.status === 'errored');
      if (state.membersStatusFilter === 'high_ctx') return !m.killed && (memberCtxPercent(m) ?? 0) >= 75;
      return true;
    })
    .filter((m) => {
      if (!q) return true;
      const g = m.group ? groupById.get(m.group) : undefined;
      const hay = [m.name, m.role, m.focus, m.model, m.effort, m.group, g?.label, m.branchName]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    })
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

  const container = $('members-list');
  const prevScrollTop = container.scrollTop;
  const collapseAllBtn = $('members-collapse-all');

  if (list.length === 0) {
    state.membersVisibleGroupKeys = [];
    collapseAllBtn.classList.add('hidden');
    container.className = 'members-list';
    container.innerHTML = `<div class="muted text-sm" style="padding:24px;text-align:center;">${
      baseList.length === 0 ? 'No workers yet.' : 'No matching members.'
    }</div>`;
    return;
  }

  const hierarchical =
    swarm.hierarchical ||
    swarm.members.some(
      (m) => tierOf(m) === 'sub_orchestrator' || tierOf(m) === 'overseer' || (m.parent && m.parent !== 'coordinator'),
    );

  if (!state.membersByGroup || (!hierarchical && !groups.length)) {
    state.membersVisibleGroupKeys = [];
    collapseAllBtn.classList.add('hidden');
    container.className = 'members-list is-flat';
    container.innerHTML = list
      .map((m) =>
        renderMemberCardHtml(m, groups, {
          showGroupPill: true,
          teamColor: m.group ? groupColorOf(groups, m.group) : undefined,
          isLead: tierOf(m) === 'sub_orchestrator',
        }),
      )
      .join('');
    container.scrollTop = prevScrollTop;
    return;
  }

  const sections: string[] = [];
  const visibleKeys: string[] = [];

  function section(key: string, members: SwarmMember[], label: string, color: string, group?: SwarmGroup): void {
    if (!members.length) return;
    visibleKeys.push(key);
    const collapsed = state.membersCollapsedGroups.has(key);
    const strategy = group?.mergeStrategy;
    const lead = group ? teamLead(members, group) : undefined;
    const ordered = lead ? [lead, ...members.filter((m) => m !== lead)] : members;
    const isSolo = collapsed || ordered.length === 1;
    const secWorking = members.filter((m) => !m.killed && (m.status === 'working' || m.status === 'starting')).length;
    const secErr = members.filter((m) => !m.killed && (m.status === 'errored' || m.status === 'needs_approval')).length;
    const showGroupPillOnCard = !group;

    sections.push(`
      <section class="group-section ${isSolo ? 'is-solo' : 'is-multi'}${collapsed ? ' is-collapsed' : ''}" style="--team:${esc(color)}">
        <button type="button" class="group-section-head" data-toggle-member-group="${esc(key)}" aria-expanded="${!collapsed}"${group?.description ? ` title="${esc(group.description)}"` : ''}>
          <span class="group-title-wrap">
            ${IC_CHEVRON_SVG}
            <span class="group-swatch" style="background:var(--team)"></span>
            <strong class="group-label">${esc(label)}</strong>
            ${group ? `<span class="mc-team-slug">#${esc(group.id)}</span>` : ''}
            ${strategy ? `<span class="mc-team-meta">${strategy === 'team_branch' ? 'team branch' : 'top-level'}</span>` : ''}
            ${group?.integrationBranch ? `<span class="mc-team-meta mono" title="${esc(group.integrationBranch)}">${esc(shortBranchLabel(group.integrationBranch))}</span>` : ''}
            ${!isSolo && group?.description ? `<span class="group-desc" title="${esc(group.description)}">${esc(group.description)}</span>` : ''}
          </span>
          <span class="group-head-right">
            ${secWorking > 0 ? `<span class="group-stat is-ok">${secWorking} active</span>` : ''}
            ${secErr > 0 ? `<span class="group-stat is-err">${secErr} alert${secErr === 1 ? '' : 's'}</span>` : ''}
            <span class="group-count">${members.length}</span>
          </span>
        </button>
        ${
          collapsed
            ? ''
            : `<div class="member-grid${ordered.length === 1 ? ' is-single' : ''}">
                ${ordered
                  .map((m) =>
                    renderMemberCardHtml(m, groups, {
                      showGroupPill: showGroupPillOnCard,
                      teamColor: color,
                      isLead: m === lead || tierOf(m) === 'sub_orchestrator',
                      parentLead: lead?.name ?? null,
                    }),
                  )
                  .join('')}
              </div>`
        }
      </section>
    `);
  }

  section('__overseers__', list.filter((m) => tierOf(m) === 'overseer'), 'Overseers', 'var(--violet)');
  const others = list.filter((m) => tierOf(m) !== 'overseer');
  const teams = new Map(others.map((m) => [m, teamOf(m, swarm.members, groups)]));
  for (const g of groups) {
    section(g.id, others.filter((m) => teams.get(m) === g.id), g.label, g.color || '#c084fc', g);
  }
  section(
    '__unassigned__',
    others.filter((m) => !groups.some((g) => g.id === teams.get(m))),
    'Unassigned',
    'var(--fg-3)',
  );

  state.membersVisibleGroupKeys = visibleKeys;
  if (visibleKeys.length >= 2) {
    const allCollapsed = visibleKeys.every((k) => state.membersCollapsedGroups.has(k));
    collapseAllBtn.textContent = allCollapsed ? 'Expand all' : 'Collapse all';
    collapseAllBtn.classList.remove('hidden');
  } else {
    collapseAllBtn.classList.add('hidden');
  }

  container.className = 'members-list is-grouped';
  container.innerHTML = sections.join('');
  container.scrollTop = prevScrollTop;
}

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

const IC_CHEVRON_SVG =
  '<svg class="ic-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const IC_TERM_SVG =
  '<svg class="ic-glyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5l3.5 3.5L3 11.5M8 11.5h5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const IC_EDIT_SVG =
  '<svg class="ic-glyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.3 2.7l2 2-7.6 7.6-2.7.7.7-2.7 7.6-7.6z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>';
const IC_TOOL_SVG =
  '<svg class="ic-glyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M10.8 2.6a3.2 3.2 0 0 0-3.9 4.2L3 10.7a1.3 1.3 0 0 0 1.8 1.8l3.9-3.9a3.2 3.2 0 0 0 4.2-3.9l-1.9 1.9-1.6-1.6 1.4-2.4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
const IC_REASON_SVG =
  '<svg class="ic-glyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8l1.4 3.8 3.8 1.4-3.8 1.4L8 12.2 6.6 8.4 2.8 7l3.8-1.4L8 1.8z" fill="currentColor"/></svg>';
const IC_POST_SVG =
  '<svg class="ic-glyph" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.6l-3.1 2.3v-2.3h-1a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>';
const IC_CODEX_SVG =
  '<svg class="ic-rt-svg" viewBox="0 0 16 16" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="4.4" r="2.2"/><circle cx="11.1" cy="6.2" r="2.2"/><circle cx="11.1" cy="9.8" r="2.2"/><circle cx="8" cy="11.6" r="2.2"/><circle cx="4.9" cy="9.8" r="2.2"/><circle cx="4.9" cy="6.2" r="2.2"/></g></svg>';
const IC_GEMINI_SVG =
  '<svg class="ic-rt-svg" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5C8.5 5.4 10.6 7.5 14.5 8c-3.9.5-6 2.6-6.5 6.5C7.5 10.6 5.4 8.5 1.5 8c3.9-.5 6-2.6 6.5-6.5z" fill="currentColor"/></svg>';
const IC_CLAUDE_SVG =
  '<svg class="ic-rt-svg" viewBox="0 0 16 16" aria-hidden="true"><g stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 1.8v3.6M8 10.6v3.6M1.8 8h3.6M10.6 8h3.6M3.6 3.6l2.5 2.5M9.9 9.9l2.5 2.5M12.4 3.6l-2.5 2.5M6.1 9.9l-2.5 2.5"/></g></svg>';

function resetInspectorViewState(): void {
  state.workerDetailAbort?.abort();
  state.workerDetailAbort = null;
  state.workerDetailFetchSeq += 1;
  state.inspectorExpandedGroups.clear();
  state.inspectorExpandedSteps.clear();
  state.inspectorCollapsedProse.clear();
  state.inspectorFollow = true;
  state.inspectorShellKey = null;
  state.inspectorHeaderSig = '';
  state.inspectorSubtabSig = '';
  state.inspectorContentSig = '';
}

function renderInspectorStepRow(ev: WorkerEvent, m: SwarmMember, inGroup: boolean): string {
  const stepKey = `ev:${ev.id}`;
  const isOpen = state.inspectorExpandedSteps.has(stepKey);

  if (ev.kind === 'command') {
    const parsed = parseCommandEvent(ev.summary, ev.status);
    const outMeta = formatOutputMeta(ev.detail);
    const hasBody = Boolean(ev.detail?.trim() || parsed.strippedWrapper || parsed.rawCommand.length > 90);
    const exitBadge =
      parsed.exitCode !== null
        ? `<span class="ic-exit ${parsed.failed ? 'is-fail' : 'is-ok'}">${parsed.failed ? '✕' : '✓'} ${parsed.exitCode}</span>`
        : parsed.failed
          ? '<span class="ic-exit is-fail">✕ failed</span>'
          : '';
    const catCls = parsed.category !== 'shell' ? ` is-cat-${parsed.category}` : '';
    const detailBlock = isOpen
      ? `
        <div class="ic-step-body">
          <div class="ic-cmd-raw-bar">
            <code class="ic-cmd-raw">${esc(parsed.displayCommand)}</code>
            <button type="button" class="ic-copy-btn" data-copy-block="cmd">Copy</button>
          </div>
          ${
            ev.detail && ev.detail.trim()
              ? `<div class="ic-term-wrap">
                  <div class="ic-term-bar">
                    <span>Output · ${esc(outMeta || 'stdout')}</span>
                    <button type="button" class="ic-copy-btn" data-copy-block="out">Copy output</button>
                  </div>
                  <pre class="ic-terminal">${esc(ev.detail)}</pre>
                </div>`
              : `<div class="ic-empty-out">No command output.</div>`
          }
        </div>`
      : '';
    return `
      <div class="ic-step is-command${inGroup ? ' in-group' : ''}${parsed.failed ? ' is-failed' : ''}${isOpen ? ' is-open' : ''}">
        <button type="button" class="ic-step-head" data-toggle-step="${esc(stepKey)}" aria-expanded="${isOpen}" title="${esc(parsed.rawCommand)}">
          ${hasBody ? IC_CHEVRON_SVG : '<span class="ic-chev-spacer"></span>'}
          <span class="ic-step-icon${catCls}">${IC_TERM_SVG}</span>
          <span class="ic-step-title mono">${esc(parsed.displayCommand)}</span>
          <span class="ic-step-meta">
            ${outMeta ? `<span class="ic-meta-hint">${esc(outMeta)}</span>` : ''}
            ${exitBadge}
            <span class="ic-time">${esc(fmtTime(ev.time))}</span>
          </span>
        </button>
        ${detailBlock}
      </div>`;
  }

  if (ev.kind === 'file_change') {
    const files = ev.files ?? [];
    const hasDiff = files.some((f) => Boolean(f.diff));
    const chips = files
      .slice(0, 4)
      .map((f) => {
        const abs = f.path.includes(':') || f.path.startsWith('/') ? f.path : `${m.cwd}\\${f.path}`;
        const shortName = f.path.split(/[\\/]/).pop() || f.path;
        return `<button type="button" class="ic-file-chip" data-open-file="${esc(abs)}" title="${esc(f.path)}">${esc(shortName)}</button>`;
      })
      .join('');
    const more = files.length > 4 ? `<span class="ic-meta-hint">+${files.length - 4}</span>` : '';
    const detailBlock = isOpen
      ? `
        <div class="ic-step-body">
          ${files
            .map((f) => {
              const abs = f.path.includes(':') || f.path.startsWith('/') ? f.path : `${m.cwd}\\${f.path}`;
              return `
                <div class="ic-file-detail">
                  <div class="ic-file-detail-head">
                    <button type="button" class="file-link" data-open-file="${esc(abs)}">${esc(f.path)}</button>
                    ${f.kind ? `<span class="pill">${esc(f.kind)}</span>` : ''}
                  </div>
                  ${f.diff ? `<div class="diff-block ic-inline-diff">${renderDiffHtml(f.diff)}</div>` : ''}
                </div>`;
            })
            .join('')}
        </div>`
      : '';
    return `
      <div class="ic-step is-file${inGroup ? ' in-group' : ''}${isOpen ? ' is-open' : ''}">
        <div class="ic-step-head-row">
          <button type="button" class="ic-step-head ic-step-head-grow" data-toggle-step="${esc(stepKey)}" aria-expanded="${isOpen}">
            ${files.length > 0 ? IC_CHEVRON_SVG : '<span class="ic-chev-spacer"></span>'}
            <span class="ic-step-icon is-cat-edit">${IC_EDIT_SVG}</span>
            <span class="ic-step-title">Edited ${files.length || 1} file${files.length === 1 ? '' : 's'}</span>
          </button>
          <span class="ic-step-files">${chips}${more}</span>
          <span class="ic-step-meta">
            ${hasDiff ? '<span class="ic-meta-hint">diff</span>' : ''}
            <span class="ic-time">${esc(fmtTime(ev.time))}</span>
          </span>
        </div>
        ${detailBlock}
      </div>`;
  }

  // Routine tool_call
  const failed = (ev.status || '').toLowerCase() === 'failed';
  const outMeta = formatOutputMeta(ev.detail);
  const hasDetail = Boolean(ev.detail?.trim());
  return `
    <div class="ic-step is-tool${inGroup ? ' in-group' : ''}${failed ? ' is-failed' : ''}${isOpen ? ' is-open' : ''}">
      <button type="button" class="ic-step-head" data-toggle-step="${esc(stepKey)}" aria-expanded="${isOpen}">
        ${hasDetail ? IC_CHEVRON_SVG : '<span class="ic-chev-spacer"></span>'}
        <span class="ic-step-icon is-cat-tool">${IC_TOOL_SVG}</span>
        <span class="ic-step-title mono">${esc(ev.summary)}</span>
        <span class="ic-step-meta">
          ${outMeta ? `<span class="ic-meta-hint">${esc(outMeta)}</span>` : ''}
          ${failed ? '<span class="ic-exit is-fail">failed</span>' : ''}
          <span class="ic-time">${esc(fmtTime(ev.time))}</span>
        </span>
      </button>
      ${
        isOpen && hasDetail
          ? `<div class="ic-step-body">
              <div class="ic-term-wrap">
                <div class="ic-term-bar">
                  <span>Tool output · ${esc(outMeta)}</span>
                  <button type="button" class="ic-copy-btn" data-copy-block="out">Copy</button>
                </div>
                <pre class="ic-terminal">${esc(ev.detail || '')}</pre>
              </div>
            </div>`
          : ''
      }
    </div>`;
}

function renderInspectorEntry(entry: TimelineEntry, m: SwarmMember, groups: SwarmGroup[]): string {
  switch (entry.type) {
    case 'turn_start': {
      const key = `turn:${entry.event.id}`;
      const hasPrompt = Boolean(entry.event.detail?.trim());
      const isOpen = hasPrompt && state.inspectorExpandedSteps.has(key);
      return `
        <div class="ic-turn-divider${isOpen ? ' is-open' : ''}">
          <div class="ic-turn-line"></div>
          ${
            hasPrompt
              ? `<button type="button" class="ic-turn-pill is-clickable" data-toggle-step="${esc(key)}" aria-expanded="${isOpen}" title="${isOpen ? 'Hide' : 'Show'} turn prompt">
                  ${IC_CHEVRON_SVG}
                  <span>Turn ${entry.turnNumber}</span>
                  <span class="ic-turn-time">${esc(fmtTime(entry.event.time))}</span>
                </button>`
              : `<span class="ic-turn-pill">
                  <span>Turn ${entry.turnNumber}</span>
                  <span class="ic-turn-time">${esc(fmtTime(entry.event.time))}</span>
                </span>`
          }
          <div class="ic-turn-line"></div>
        </div>
        ${
          isOpen && entry.event.detail
            ? `<div class="ic-turn-prompt"><div class="ic-prompt-label">Turn prompt</div><div class="ic-md">${renderChatMarkdown(entry.event.detail)}</div></div>`
            : ''
        }`;
    }

    case 'turn_end': {
      const dur = formatStepDuration(entry.durationSec);
      const cls = entry.failed ? 'is-fail' : entry.interrupted ? 'is-warn' : 'is-ok';
      const glyph = entry.failed ? '✕' : entry.interrupted ? '■' : '✓';
      return `
        <div class="ic-turn-end">
          <span class="ic-turn-end-pill ${cls}">
            <span>${glyph} ${esc(entry.event.summary)}</span>
            ${dur ? `<span class="ic-turn-dur">· ${esc(dur)}</span>` : ''}
            <span class="ic-turn-time">· ${esc(fmtTime(entry.event.time))}</span>
          </span>
        </div>`;
    }

    case 'reasoning': {
      const collapsed = state.inspectorCollapsedProse.has(entry.id);
      const fallback =
        !entry.headline || !entry.paragraphs ? structureReasoningTrace([entry.text]) : null;
      const headline =
        entry.headline || fallback?.headline || entry.text.replace(/\s+/g, ' ').slice(0, 96);
      const paragraphs = entry.paragraphs ?? fallback?.paragraphs ?? [entry.text];
      const wordCount =
        entry.wordCount ??
        fallback?.wordCount ??
        (entry.text.trim() ? entry.text.trim().split(/\s+/).length : 0);
      const eventCount = entry.eventCount ?? 1;
      const paraCount = paragraphs.length;

      const metaParts: string[] = [];
      if (eventCount > 1) metaParts.push(`${eventCount} thoughts`);
      else if (paraCount > 1) metaParts.push(`${paraCount}p`);
      if (wordCount > 0) metaParts.push(`${wordCount}w`);
      const metaPill =
        metaParts.length > 0
          ? `<span class="ic-reasoning-meta">${esc(metaParts.join(' · '))}</span>`
          : '';

      // Avoid echoing an identical standalone heading/bold line directly beneath the header
      let bodyText = entry.text;
      if (paragraphs.length > 1) {
        const firstBlock = paragraphs[0].trim();
        const isStandaloneHeading =
          /^#{1,6}\s+/.test(firstBlock) || /^\*\*[^*\n]+\*\*:?$/.test(firstBlock);
        if (isStandaloneHeading) {
          const plainFirst = firstBlock
            .replace(/^#{1,6}\s+/, '')
            .replace(/^\*\*([^*\n]+)\*\*:?$/, '$1')
            .trim();
          if (plainFirst.toLowerCase() === headline.toLowerCase()) {
            bodyText = paragraphs.slice(1).join('\n\n');
          }
        }
      }

      const isLong = bodyText.length > 900 || paraCount > 5;
      const fullKey = `reason-full:${entry.id}`;
      const isFullyExpanded = !isLong || state.inspectorExpandedSteps.has(fullKey);
      const expandLabel =
        paraCount > 1
          ? `Show full reasoning (${paraCount} paragraphs${wordCount > 0 ? ` · ${wordCount}w` : ''}) ▾`
          : `Show full reasoning (${wordCount}w) ▾`;

      return `
        <article class="ic-reasoning${collapsed ? ' is-collapsed' : ''}">
          <button type="button" class="ic-reasoning-head" data-toggle-prose="${esc(entry.id)}" aria-expanded="${!collapsed}" title="${esc(headline)}">
            <span class="ic-reasoning-badge">${IC_REASON_SVG}<span>Reasoning</span></span>
            <span class="ic-reasoning-headline">${esc(headline)}</span>
            ${metaPill}
            <span class="ic-time">${esc(fmtTime(entry.event.time))}</span>
            ${IC_CHEVRON_SVG}
          </button>
          ${
            collapsed
              ? ''
              : `<div class="ic-reasoning-body ic-md${isLong && !isFullyExpanded ? ' is-clamped' : ''}">${renderChatMarkdown(bodyText)}</div>${
                  isLong
                    ? `<div class="ic-reasoning-footer"><button type="button" class="ic-reasoning-expand" data-toggle-step="${esc(fullKey)}">${
                        isFullyExpanded ? 'Collapse reasoning ▴' : esc(expandLabel)
                      }</button></div>`
                    : ''
                }`
          }
        </article>`;
    }

    case 'message': {
      const rt = runtimeOf(m);
      return `
        <article class="ic-message">
          <div class="ic-msg-head">
            <span class="ic-msg-author">
              <span class="ic-author-icon ${runtimeClassOf(rt)}">${runtimeIconOf(rt)}</span>
              <strong>@${esc(m.name)}</strong>
              <span class="ic-role-tag">reply</span>
            </span>
            <span class="ic-time">${esc(fmtTime(entry.event.time))}</span>
          </div>
          <div class="ic-msg-body ic-md">${renderChatMarkdown(entry.text)}</div>
        </article>`;
    }

    case 'board_post': {
      const chColor = entry.channel ? groupColorOf(groups, entry.channel) : 'var(--accent)';
      const isLong = entry.text.length > 1200 || entry.text.split('\n').length > 14;
      const expanded = state.inspectorExpandedSteps.has(entry.id);
      return `
        <article class="ic-post" style="--post-accent:${esc(chColor)};">
          <div class="ic-post-head">
            <span class="ic-post-title">
              <span class="ic-post-icon">${IC_POST_SVG}</span>
              <span>Posted to</span>
              <span class="ic-post-ch">${entry.channel ? `#${esc(entry.channel)}` : '#main'}</span>
            </span>
            <span class="ic-post-right">
              <button type="button" class="ic-seq-jump" data-open-board-seq="${entry.seq}" title="Jump to #${entry.seq} on Board">#${entry.seq} ↗</button>
              <span class="ic-time">${esc(fmtTime(entry.event.time))}</span>
            </span>
          </div>
          <div class="ic-post-body ic-md${isLong && !expanded ? ' is-clamped' : ''}">${renderChatMarkdown(entry.text)}</div>
          ${
            isLong
              ? `<button type="button" class="msg-toggle-more" data-toggle-step="${esc(entry.id)}">${expanded ? 'Show less' : 'Show full post'}</button>`
              : ''
          }
        </article>`;
    }

    case 'prompt': {
      const isLong = entry.text.length > 650 || entry.text.split('\n').length > 9;
      const expanded = state.inspectorExpandedSteps.has(entry.id);
      return `
        <article class="ic-prompt">
          <div class="ic-prompt-head">
            <span class="ic-prompt-badge">Board message</span>
            <button type="button" class="ic-seq-jump" data-open-board-seq="${entry.seq}">#${entry.seq} ↗</button>
            <span class="spacer"></span>
            <span class="ic-time">${esc(fmtTime(entry.event.time))}</span>
          </div>
          <div class="ic-prompt-body ic-md${isLong && !expanded ? ' is-clamped' : ''}">${renderChatMarkdown(entry.text)}</div>
          ${
            isLong
              ? `<button type="button" class="msg-toggle-more" data-toggle-step="${esc(entry.id)}">${expanded ? 'Show less' : 'Show full message'}</button>`
              : ''
          }
        </article>`;
    }

    case 'callout': {
      const hasDetail = Boolean(entry.event.detail?.trim());
      const isOpen = state.inspectorExpandedSteps.has(entry.id);
      return `
        <div class="ic-callout ${entry.severity === 'err' ? 'is-err' : 'is-warn'}${isOpen ? ' is-open' : ''}">
          <div class="ic-callout-head">
            <span class="pill ${entry.severity === 'err' ? 'pill-err' : 'pill-warn'}">${entry.severity === 'err' ? 'error' : 'approval'}</span>
            <span class="ic-callout-summary">${esc(entry.event.summary)}</span>
            <span class="ic-time">${esc(fmtTime(entry.event.time))}</span>
            ${
              hasDetail
                ? `<button type="button" class="ic-mini-toggle" data-toggle-step="${esc(entry.id)}">${isOpen ? 'Hide' : 'Details'}</button>`
                : ''
            }
          </div>
          ${isOpen && hasDetail ? `<pre class="ic-terminal">${esc(entry.event.detail || '')}</pre>` : ''}
        </div>`;
    }

    case 'system': {
      const hasDetail = Boolean(entry.event.detail?.trim());
      const isOpen = state.inspectorExpandedSteps.has(entry.id);
      return `
        <div class="ic-system${isOpen ? ' is-open' : ''}">
          ${
            hasDetail
              ? `<button type="button" class="ic-system-pill is-clickable" data-toggle-step="${esc(entry.id)}" aria-expanded="${isOpen}">
                  ${IC_CHEVRON_SVG}
                  <span>${esc(entry.event.summary)}</span>
                  <span class="ic-time">${esc(fmtTime(entry.event.time))}</span>
                </button>`
              : `<span class="ic-system-pill">
                  <span>${esc(entry.event.summary)}</span>
                  <span class="ic-time">${esc(fmtTime(entry.event.time))}</span>
                </span>`
          }
          ${isOpen && hasDetail ? `<pre class="ic-terminal ic-system-detail">${esc(entry.event.detail || '')}</pre>` : ''}
        </div>`;
    }

    case 'step':
      return renderInspectorStepRow(entry.event, m, false);

    case 'activity_group': {
      const isOpen = state.inspectorExpandedGroups.has(entry.id);
      const label = formatActivityGroupLabel(entry.counts);
      const dur = formatStepDuration(entry.durationSec);
      const previewStr = entry.preview.length > 0 ? entry.preview.join(' · ') : '';
      return `
        <div class="ic-group${entry.counts.failed > 0 ? ' has-fail' : ''}${isOpen ? ' is-open' : ''}">
          <button type="button" class="ic-group-head" data-toggle-group="${esc(entry.id)}" aria-expanded="${isOpen}">
            ${IC_CHEVRON_SVG}
            <span class="ic-group-icon">${IC_TERM_SVG}</span>
            <span class="ic-group-label">${esc(label)}</span>
            ${entry.counts.failed > 0 ? `<span class="ic-exit is-fail">${entry.counts.failed} failed</span>` : ''}
            ${!isOpen && previewStr ? `<span class="ic-group-preview mono">${esc(previewStr)}</span>` : ''}
            <span class="ic-step-meta">
              ${dur ? `<span class="ic-meta-hint">${esc(dur)}</span>` : ''}
              <span class="ic-time">${esc(fmtTime(entry.endTime))}</span>
            </span>
          </button>
          ${
            isOpen
              ? `<div class="ic-group-body">${entry.events.map((ev) => renderInspectorStepRow(ev, m, true)).join('')}</div>`
              : ''
          }
        </div>`;
    }
  }
}

function updateInspectorJumpBtn(): void {
  const scroller = document.getElementById('inspector-scroll');
  const jumpBtn = document.getElementById('inspector-jump-latest');
  if (!scroller || !jumpBtn) return;
  const distFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  const show = state.inspectorSubtab === 'timeline' && distFromBottom > 96;
  jumpBtn.classList.toggle('hidden', !show);
}

function renderInspector(): void {
  const swarm = state.snapshot?.swarm;
  if (!swarm) return;
  const groups = swarm.groups ?? [];
  const picker = $('inspector-picker');
  const body = $('inspector-body');

  if (swarm.members.length === 0) {
    picker.innerHTML = '';
    state.inspectorShellKey = null;
    body.innerHTML = `<div class="muted text-sm" style="padding:18px;text-align:center;">Start a worker to see its chat and changes.</div>`;
    return;
  }

  picker.innerHTML = swarm.members
    .map((mem) => {
      const grpCol = mem.group ? groupColorOf(groups, mem.group) : '';
      const rt = runtimeOf(mem);
      return `
      <button type="button" class="picker-pill${mem.name === state.selectedWorker ? ' active' : ''}${mem.killed ? ' is-killed' : ''}" data-pick-worker="${esc(mem.name)}">
        <span class="status-dot ${dotClass(mem.status)}"></span>
        <span class="picker-rt ${runtimeClassOf(rt)}">${runtimeIconOf(rt)}</span>
        <span>@${esc(mem.name)}</span>
        ${mem.group ? `<span class="picker-grp" style="color:${esc(grpCol)};">#${esc(mem.group)}</span>` : ''}
      </button>
    `;
    })
    .join('');

  const detail = state.workerDetail;
  if (!detail || detail.member.name !== state.selectedWorker) {
    state.inspectorShellKey = null;
    body.innerHTML = `<div class="muted text-sm" style="padding:18px;">Loading worker details…</div>`;
    return;
  }

  const m = detail.member;
  const isWorking = m.status === 'working' || m.status === 'starting';
  const shellKey = `${swarm.id}:${m.name}:${m.killed ? 'killed' : 'live'}`;

  // Mount persistent Inspector shell once per worker so 1.5s polling preserves #steer-input focus & scroll position
  if (state.inspectorShellKey !== shellKey || !document.getElementById('inspector-scroll')) {
    state.inspectorShellKey = shellKey;
    state.inspectorHeaderSig = '';
    state.inspectorSubtabSig = '';
    state.inspectorContentSig = '';
    body.innerHTML = `
      <div class="inspector-header" id="inspector-header"></div>
      <div class="inspector-subtabs" id="inspector-subtabs"></div>
      <div class="inspector-stage">
        <div class="inspector-scroll" id="inspector-scroll"></div>
        <button type="button" id="inspector-jump-latest" class="inspector-jump-btn hidden">Jump to latest ↓</button>
      </div>
      ${
        !m.killed
          ? `<form id="steer-form" class="composer">
              <div class="composer-row">
                <input id="steer-input" class="input" aria-label="Message @${esc(m.name)}" placeholder="Message @${esc(m.name)}…" />
                <button type="submit" class="btn btn-primary">Send</button>
              </div>
            </form>`
          : ''
      }
    `;

    const scroller = document.getElementById('inspector-scroll');
    scroller?.addEventListener('scroll', () => {
      if (state.inspectorSubtab !== 'timeline') return;
      const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const atBottom = dist < 44;
      if (state.inspectorFollow !== atBottom) {
        state.inspectorFollow = atBottom;
        const followChk = document.getElementById('inspector-follow-chk') as HTMLInputElement | null;
        if (followChk) followChk.checked = atBottom;
      }
      updateInspectorJumpBtn();
    });

    document.getElementById('inspector-jump-latest')?.addEventListener('click', () => {
      state.inspectorFollow = true;
      const followChk = document.getElementById('inspector-follow-chk') as HTMLInputElement | null;
      if (followChk) followChk.checked = true;
      if (scroller) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
      updateInspectorJumpBtn();
    });

    document.getElementById('steer-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const inp = document.getElementById('steer-input') as HTMLInputElement | null;
      const text = inp?.value.trim() ?? '';
      if (!text) return;
      if (inp) inp.value = '';
      const activeSwarmId = state.snapshot?.swarm?.id;
      const activeWorker = state.selectedWorker;
      if (!activeSwarmId || !activeWorker) return;
      state.inspectorFollow = true;
      const res = await apiPost<{ snapshot?: SidecarSnapshot }>('/api/control', {
        swarmId: activeSwarmId,
        action: 'steer',
        worker: activeWorker,
        text,
      });
      if (res?.snapshot) applySnapshot({ ...res.snapshot, liveControl: true });
      await refreshWorkerDetail();
      if (res) showToast(`Message sent to @${activeWorker}`);
    });
  }

  // 1. Patch header when member metadata changes
  const ctxUsed = m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0;
  const ctxMax = m.tokenUsage?.contextMax ?? null;
  const ctxPct = ctxMax && ctxMax > 0 ? Math.min(100, Math.round((ctxUsed / ctxMax) * 100)) : null;
  const ctxColor = ctxPct !== null && ctxPct >= 85 ? 'var(--err)' : ctxPct !== null && ctxPct >= 65 ? 'var(--warn)' : 'var(--ok)';
  const headerSig = JSON.stringify([
    m.status,
    m.paused,
    m.model,
    m.effort,
    m.serviceTier,
    m.group,
    m.focus,
    m.branchName,
    m.baseBranch,
    m.threadId,
    m.steps,
    m.posts,
    m.killed,
    ctxUsed,
    ctxMax,
    m.tokenUsage?.total ?? 0,
    m.error,
  ]);
  if (state.inspectorHeaderSig !== headerSig) {
    state.inspectorHeaderSig = headerSig;
    const headerEl = document.getElementById('inspector-header');
    if (headerEl) {
      const grpCol = m.group ? groupColorOf(groups, m.group) : '';
      const rt = runtimeOf(m);
      headerEl.innerHTML = `
        <div class="member-top">
          <div class="member-id">
            <span class="status-dot ${dotClass(m.status)}"></span>
            <span class="ic-author-icon ${runtimeClassOf(rt)}">${runtimeIconOf(rt)}</span>
            <strong>@${esc(m.name)}</strong>
            ${tierPill(m)}${pausedPill(m)}${runtimePill(m, true)}
            ${m.parent ? `<span class="muted text-sm">→ @${esc(m.parent)}</span>` : ''}
            ${basePill(m)}
            <span class="pill pill-accent">${esc(m.model)} · ${esc(m.effort)}${m.serviceTier === 'fast' ? ' · fast' : ''}</span>
            ${m.group ? `<span class="pill" style="border-color:${esc(grpCol)};color:${esc(grpCol)};background:color-mix(in srgb, ${esc(grpCol)} 10%, transparent);">#${esc(m.group)}</span>` : ''}
            ${m.branchName ? `<span class="pill mono">${esc(m.branchName)}</span>` : ''}
            ${m.wakeMode && m.wakeMode !== 'mentions' ? `<span class="pill">wake:${esc(m.wakeMode)}</span>` : ''}
            ${tierOf(m) !== 'overseer' && isObserverRole(m.role) ? `<span class="pill">observer</span>` : ''}
          </div>
          <div class="member-actions">
            ${!m.killed && m.status === 'waiting' && ctxUsed > 0 ? handoffButton(m) : ''}
            ${!m.killed && !isWorking && ctxUsed > 0 ? `<button class="btn btn-ghost btn-sm" data-worker-act="compact" data-worker="${esc(m.name)}" title="Compact thread context">Compact</button>` : ''}
            ${!m.killed && !isWorking && m.worktreePath ? `<button class="btn btn-ghost btn-sm" data-worker-act="sync" data-worker="${esc(m.name)}" title="Sync worktree with base branch">Sync</button>` : ''}
            ${m.worktreePath ? `<button class="btn btn-primary btn-sm" data-worker-act="merge" data-worker="${esc(m.name)}">Merge</button>` : ''}
            ${isWorking ? `<button class="btn btn-sm" data-worker-act="interrupt" data-worker="${esc(m.name)}">Stop</button>` : ''}
            ${!m.killed ? `<button class="btn btn-danger btn-sm" data-worker-act="kill" data-worker="${esc(m.name)}">Kill</button>` : ''}
          </div>
        </div>
        ${m.focus ? `<div class="member-focus">${esc(m.focus)}</div>` : ''}
        <div class="inspector-meta-bar mono">
          ${
            m.tokenUsage
              ? `<span class="ic-ctx-meter" title="Context usage">
                  <span>ctx ${esc(fmtContextLabel(ctxUsed, ctxMax))}${ctxPct !== null ? ` (${ctxPct}%)` : ''}</span>
                  ${
                    ctxPct !== null
                      ? `<span class="ic-ctx-track"><span class="ic-ctx-fill" style="width:${Math.max(ctxPct > 0 ? 4 : 0, ctxPct)}%;background:${ctxColor};"></span></span>`
                      : ''
                  }
                </span>
                <span class="ic-meta-sep">·</span>
                <span>billed ${esc(fmtTokens(m.tokenUsage.total))}</span>
                <span class="ic-meta-sep">·</span>`
              : ''
          }
          <span>${m.steps} steps</span>
          <span class="ic-meta-sep">·</span>
          <span>${m.posts} posts</span>
          ${m.threadId ? `<span class="ic-meta-sep">·</span><span class="ic-thread-id" title="${esc(m.threadId)}">${esc(m.threadId.slice(0, 14))}</span>` : ''}
        </div>
      `;
    }
  }

  // 2. Build grouped chronological timeline entries
  const allEntries = buildInspectorTimeline(detail.events);
  const visibleEntries = state.inspectorHideTools ? allEntries.filter(isFocusModeEntry) : allEntries;
  const collapsibleGroupIds = visibleEntries
    .filter((e): e is Extract<TimelineEntry, { type: 'activity_group' }> => e.type === 'activity_group')
    .map((e) => e.id);
  const collapsibleStepIds = visibleEntries
    .filter((e): e is Extract<TimelineEntry, { type: 'step' }> => e.type === 'step')
    .map((e) => `ev:${e.event.id}`);
  const hasCollapsible = collapsibleGroupIds.length > 0 || collapsibleStepIds.length > 0;
  const anyExpanded =
    collapsibleGroupIds.some((id) => state.inspectorExpandedGroups.has(id)) ||
    collapsibleStepIds.some((id) => state.inspectorExpandedSteps.has(id));

  // 3. Patch subtabs & quick controls bar
  const subtabSig = JSON.stringify([
    state.inspectorSubtab,
    state.inspectorHideTools,
    state.inspectorFollow,
    detail.events.length,
    detail.diff?.changedFiles.length ?? -1,
    hasCollapsible,
    anyExpanded,
  ]);
  if (state.inspectorSubtabSig !== subtabSig) {
    state.inspectorSubtabSig = subtabSig;
    const subtabsEl = document.getElementById('inspector-subtabs');
    if (subtabsEl) {
      subtabsEl.innerHTML = `
        <div class="ic-seg">
          <button type="button" class="ic-seg-btn${state.inspectorSubtab === 'timeline' ? ' active' : ''}" data-subtab="timeline">Chat <span class="ic-seg-cnt">${detail.events.length}</span></button>
          <button type="button" class="ic-seg-btn${state.inspectorSubtab === 'diff' ? ' active' : ''}" data-subtab="diff">Git Diff${detail.diff ? ` <span class="ic-seg-cnt">${detail.diff.changedFiles.length}</span>` : ''}</button>
        </div>
        ${
          state.inspectorSubtab === 'timeline'
            ? `<div class="ic-toolbar-right">
                ${
                  hasCollapsible
                    ? `<button type="button" class="btn btn-ghost btn-sm ic-expand-btn" data-inspector-toggle-all="${anyExpanded ? 'collapse' : 'expand'}">${anyExpanded ? 'Collapse all' : 'Expand all'}</button>`
                    : ''
                }
                <label class="sw-switch" title="Hide commands, edits, tool calls, and system events">
                  <input type="checkbox" id="inspector-hide-tools-chk" ${state.inspectorHideTools ? 'checked' : ''} />
                  <span class="sw-track"></span>
                  <span>Hide tools</span>
                </label>
                <label class="sw-switch" title="Scroll to new events automatically">
                  <input type="checkbox" id="inspector-follow-chk" ${state.inspectorFollow ? 'checked' : ''} />
                  <span class="sw-track"></span>
                  <span>Follow</span>
                </label>
              </div>`
            : ''
        }
      `;
      const hideToolsChk = document.getElementById('inspector-hide-tools-chk') as HTMLInputElement | null;
      hideToolsChk?.addEventListener('change', () => {
        state.inspectorHideTools = hideToolsChk.checked;
        renderInspector();
      });
      const followChk = document.getElementById('inspector-follow-chk') as HTMLInputElement | null;
      followChk?.addEventListener('change', () => {
        state.inspectorFollow = followChk.checked;
        if (state.inspectorFollow) {
          const scroller = document.getElementById('inspector-scroll');
          if (scroller) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
        }
        updateInspectorJumpBtn();
      });
    }
  }

  // 4. Patch timeline or diff content ONLY when signature changes (preserves scroll & text selection!)
  const lastEv = detail.events[detail.events.length - 1];
  const contentSig =
    state.inspectorSubtab === 'timeline'
      ? JSON.stringify([
          'timeline',
          state.inspectorHideTools,
          detail.events.length,
          lastEv?.id ?? '',
          lastEv?.time ?? '',
          detail.liveDraft,
          isWorking ? m.activity ?? 'working' : m.status,
          [...state.inspectorExpandedGroups].sort(),
          [...state.inspectorExpandedSteps].sort(),
          [...state.inspectorCollapsedProse].sort(),
        ])
      : JSON.stringify([
          'diff',
          detail.diff?.branchName ?? '',
          detail.diff?.commitCountAhead ?? 0,
          detail.diff?.changedFiles ?? [],
          detail.diff?.stat?.length ?? 0,
          detail.diff?.diff?.length ?? 0,
        ]);

  if (state.inspectorContentSig === contentSig) return;
  const wasInitialRender = state.inspectorContentSig === '';
  state.inspectorContentSig = contentSig;

  const scroller = document.getElementById('inspector-scroll');
  if (!scroller) return;
  const prevScrollTop = scroller.scrollTop;
  const wasNearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;

  if (state.inspectorSubtab === 'timeline') {
    const rt = runtimeOf(m);
    const liveHtml = detail.liveDraft
      ? `<article class="ic-message is-live">
          <div class="ic-msg-head">
            <span class="ic-msg-author">
              <span class="ic-author-icon ${runtimeClassOf(rt)}">${runtimeIconOf(rt)}</span>
              <strong>@${esc(m.name)}</strong>
              <span class="pill pill-ok">streaming</span>
            </span>
          </div>
          <div class="ic-msg-body ic-md">${renderChatMarkdown(detail.liveDraft)}</div>
        </article>`
      : isWorking
        ? `<div class="ic-live-bar">
            <span class="status-dot dot-working"></span>
            <span class="ic-live-text">${esc(m.activity || 'Working…')}</span>
          </div>`
        : '';

    const bodyHtml =
      visibleEntries.length === 0 && !liveHtml
        ? `<div class="ic-empty">${
            state.inspectorHideTools && allEntries.length > 0
              ? 'Turn off <strong>Hide tools</strong> to see activity.'
              : 'No events yet.'
          }</div>`
        : `${visibleEntries.map((entry) => renderInspectorEntry(entry, m, groups)).join('')}${liveHtml}`;

    scroller.classList.add('is-chat');
    scroller.innerHTML = bodyHtml;

    if (wasInitialRender || (state.inspectorFollow && wasNearBottom)) {
      scroller.scrollTop = scroller.scrollHeight;
    } else {
      scroller.scrollTop = prevScrollTop;
    }
    updateInspectorJumpBtn();
  } else {
    scroller.classList.remove('is-chat');
    scroller.innerHTML = detail.diff
      ? `
        <div class="member-meta">
          <span>Branch: <strong class="mono">${esc(detail.diff.branchName ?? 'shared workspace')}</strong></span>
          <span>Commits ahead: ${detail.diff.commitCountAhead}</span>
          <span>Files: ${detail.diff.changedFiles.length}</span>
        </div>
        ${detail.diff.changedFiles.length ? `<div>${detail.diff.changedFiles.map((f) => `<button type="button" class="file-link" data-open-file="${esc(`${m.cwd}\\${f}`)}">${esc(f)}</button>`).join('')}</div>` : ''}
        ${detail.diff.stat ? `<pre class="event-detail">${esc(detail.diff.stat)}</pre>` : ''}
        ${detail.diff.diff ? `<div class="diff-block">${renderDiffHtml(detail.diff.diff)}</div>` : '<div class="muted text-sm">No changes.</div>'}
      `
      : `<div class="muted text-sm">Git diff unavailable.</div>`;
    scroller.scrollTop = prevScrollTop;
    updateInspectorJumpBtn();
  }
}

const PLAY_SVG =
  '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path class="fill" d="M5 3.6v8.8a.4.4 0 0 0 .62.34l7-4.4a.4.4 0 0 0 0-.68l-7-4.4A.4.4 0 0 0 5 3.6z"/></svg>';
const PAUSE_SVG =
  '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect class="fill" x="4" y="3.5" width="3" height="9" rx="0.8"/><rect class="fill" x="9" y="3.5" width="3" height="9" rx="0.8"/></svg>';

interface GraphRosterMember extends SwarmMember {
  contextUsed: number;
  contextMax: number | null;
  totalTokens: number;
  presentAtStep: boolean;
}

interface GraphViewContext {
  swarm: Swarm;
  input: NeuralGraphInput;
  slicedMsgs: BoardMessage[];
  rosterById: Map<string, GraphRosterMember>;
  nodeById: Map<string, NeuralNodeSpec>;
  teamById: Map<string, NeuralTeamSpec>;
  taskById: Map<string, NeuralTaskTabulaSpec>;
  edgeByKey: Map<string, NeuralEdgeSpec>;
  edgeMsgs: Map<string, BoardMessage[]>;
  teamMembersById: Map<string, GraphRosterMember[]>;
}

let neuralGraph: NeuralForceGraph | null = null;
let graphCtx: GraphViewContext | null = null;
let lastLandmarksSig = '';

function resetGraphDetailState(): void {
  state.graphWorkerAbort?.abort();
  state.graphWorkerAbort = null;
  state.graphWorkerInFlight = null;
  state.graphWorkerFetchSeq += 1;
  state.graphWorkerCache.clear();
  state.graphDetailExpanded.clear();
  state.graphDetailSelectionKey = '';
  state.graphDetailTopHtml = '';
  state.graphDetailChatHtml = '';
}

function getCachedGraphWorkerDetail(swarmId: string, workerName: string): WorkerDetailPayload | null {
  const key = `${swarmId}:${workerName}`;
  const hit = state.graphWorkerCache.get(key);
  if (hit?.detail && hit.swarmId === swarmId) return hit.detail;
  if (
    state.workerDetail &&
    state.workerDetail.member.name === workerName &&
    state.snapshot?.swarm?.id === swarmId
  ) {
    return state.workerDetail;
  }
  return null;
}

function maybeFetchGraphWorkerDetail(
  swarmId: string,
  workerName: string,
  opts: { force?: boolean; minAgeMs?: number } = {},
): void {
  const key = `${swarmId}:${workerName}`;
  if (state.graphWorkerInFlight === key) return;
  const existing = state.graphWorkerCache.get(key);
  const minAgeMs = opts.minAgeMs ?? 4000;
  const now = Date.now();
  if (!opts.force) {
    if (existing && existing.fetchedAt > 0 && now - existing.fetchedAt < minAgeMs) return;
    if (existing?.failedAt && now - existing.failedAt < 5000) return;
  }

  if (state.graphWorkerInFlight && state.graphWorkerInFlight !== key) {
    state.graphWorkerAbort?.abort();
  }
  const controller = new AbortController();
  const reqId = ++state.graphWorkerFetchSeq;
  state.graphWorkerInFlight = key;
  state.graphWorkerAbort = controller;

  const qs = new URLSearchParams({ swarmId, worker: workerName, eventLimit: '60' });
  void apiGet<WorkerDetailPayload>(`/api/worker?${qs.toString()}`, true, controller.signal)
    .then((detail) => {
      if (reqId !== state.graphWorkerFetchSeq) return;
      if (state.snapshot?.swarm?.id !== swarmId) return;
      if (detail && detail.member) {
        state.graphWorkerCache.set(key, { detail, fetchedAt: Date.now(), swarmId });
      } else if (!controller.signal.aborted) {
        state.graphWorkerCache.set(key, {
          detail: existing?.detail ?? null,
          fetchedAt: existing?.fetchedAt ?? 0,
          failedAt: Date.now(),
          swarmId,
        });
      }
    })
    .finally(() => {
      if (state.graphWorkerFetchSeq === reqId) {
        state.graphWorkerInFlight = null;
        state.graphWorkerAbort = null;
      }
      if (
        state.tab === 'graph' &&
        state.graphSelectedNode === workerName &&
        state.snapshot?.swarm?.id === swarmId &&
        graphCtx
      ) {
        renderGraphDetail(graphCtx);
      }
    });
}

function ensureNeuralGraph(): NeuralForceGraph {
  if (neuralGraph) return neuralGraph;
  neuralGraph = new NeuralForceGraph(
    $('graph-stage'),
    $<HTMLCanvasElement>('graph-canvas'),
    {
      onSelectNode(nodeId) {
        state.graphSelectedNode = nodeId;
        state.graphSelectedEdge = null;
        state.graphSelectedTask = null;
        state.graphSelectedLock = null;
        renderGraph();
      },
      onSelectEdge(edgeKey) {
        state.graphSelectedEdge = edgeKey;
        state.graphSelectedNode = null;
        state.graphSelectedLock = null;
        state.graphSelectedTask = null;
        renderGraph();
      },
      onSelectTask(taskId) {
        state.graphSelectedTask = taskId;
        state.graphSelectedNode = null;
        state.graphSelectedEdge = null;
        state.graphSelectedLock = null;
        renderGraph();
      },
      onToggleTaskCollapse(taskId) {
        if (!state.collapsedTasks.delete(taskId)) state.collapsedTasks.add(taskId);
        renderGraph();
      },
      onDoubleClickNode(nodeId) {
        if (nodeId === 'coordinator') return;
        stopReplay();
        if (state.selectedWorker !== nodeId) {
          state.selectedWorker = nodeId;
          resetInspectorViewState();
        }
        state.tab = 'inspector';
        renderAll();
        void refreshWorkerDetail();
      },
      onToggleTeamCollapse(teamId) {
        if (!state.collapsedTeams.delete(teamId)) state.collapsedTeams.add(teamId);
        if (state.graphSelectedNode && state.graphSelectedNode !== 'coordinator') {
          const cur = graphCtx?.nodeById.get(state.graphSelectedNode);
          if (cur && (cur.teamId === teamId || cur.id === '#' + teamId)) {
            state.graphSelectedNode = null;
          }
        }
        renderGraph();
      },
      onHoverChange(hover) {
        renderGraphTooltip(hover);
      },
      onZoomChange(zoomPct) {
        $('ng-zoom-pct').textContent = `${zoomPct}%`;
      },
      onFreezeChange(frozen) {
        const btn = $('ng-freeze');
        btn.classList.toggle('is-on', frozen);
        btn.textContent = frozen ? 'Resume' : 'Freeze';
      },
    },
  );
  return neuralGraph;
}

function renderGraphTooltip(hover: NeuralHoverState | null): void {
  const tipEl = $('ng-tooltip');
  if (!hover || !graphCtx) {
    tipEl.classList.add('hidden');
    return;
  }

  let html = '';
  if (hover.kind === 'node') {
    const node = graphCtx.nodeById.get(hover.id);
    if (!node) {
      tipEl.classList.add('hidden');
      return;
    }
    if (node.kind === 'cluster' && node.clusterMeta) {
      const cm = node.clusterMeta;
      html = `
        <div class="ng-tip-head">
          <span class="group-swatch" style="background:${esc(node.teamColor)};"></span>
          <span>#${esc(cm.teamId)}</span>
          <span class="pill">${esc(cm.label)}</span>
        </div>
        <div class="ng-tip-meta">
          <span>${cm.memberCount} members</span>
          ${cm.workingCount ? `<span style="color:var(--ok);">${cm.workingCount} working</span>` : ''}
          ${cm.pastCount ? `<span>+${cm.pastCount} past</span>` : ''}
          ${cm.leadName ? `<span>lead @${esc(cm.leadName)}</span>` : ''}
        </div>
        <div class="ng-tip-meta">Click to inspect · Double-click to expand</div>
      `;
    } else if (node.kind === 'ghost' && node.ghostMeta) {
      html = `
        <div class="ng-tip-head">
          <span class="pill pill-accent">proposed split</span>
          <span>@${esc(node.name)}</span>
        </div>
        <div class="ng-tip-meta">
          <span>by @${esc(node.ghostMeta.proposer)}</span>
          <span class="pill ${node.ghostMeta.conflict ? 'pill-warn' : 'pill-ok'}">${node.ghostMeta.conflict ? 'overlap' : 'no overlap'}</span>
        </div>
        ${node.focus ? `<div class="ng-tip-focus">${esc(node.focus)}</div>` : ''}
        ${node.ghostMeta.ownedFiles.length ? `<div class="ng-tip-meta mono">${esc(node.ghostMeta.ownedFiles.slice(0, 3).join(', '))}</div>` : ''}
      `;
    } else if (node.tier === 'coordinator') {
      html = `
        <div class="ng-tip-head">
          <span class="status-dot" style="background:var(--accent);"></span>
          <span>@coordinator</span>
          <span class="pill pill-accent">root</span>
        </div>
        <div class="ng-tip-meta">
          <span>Gemini</span>
          ${node.broadcastCount ? `<span>@all ×${node.broadcastCount}</span>` : ''}
        </div>
        <div class="ng-tip-meta">Click to view messages</div>
      `;
    } else {
      const ctxPct =
        node.contextMax && node.contextMax > 0
          ? Math.min(100, Math.round((node.contextUsed / node.contextMax) * 100))
          : null;
      const ctxLabel = fmtContextLabel(node.contextUsed, node.contextMax);
      const tierBadge =
        node.tier === 'sub_orchestrator'
          ? '<span class="pill pill-lead">lead</span>'
          : node.tier === 'overseer'
            ? '<span class="pill pill-overseer">overseer</span>'
            : '';
      const rtBadge =
        node.runtime === 'gemini'
          ? '<span class="pill pill-gemini">Gemini</span>'
          : node.runtime === 'claude'
            ? '<span class="pill pill-claude">Claude</span>'
            : graphCtx.input.mixedRuntime
              ? '<span class="pill pill-codex">Codex</span>'
              : '';
      html = `
        <div class="ng-tip-head">
          <span class="status-dot ${dotClass(node.status)}"></span>
          <span>@${esc(node.name)}</span>
          ${tierBadge}${rtBadge}
          ${node.teamId ? `<span class="pill" style="border-color:${esc(node.teamColor)};">#${esc(node.teamId)}</span>` : ''}
        </div>
        <div class="ng-tip-meta mono">
          <span>${esc(node.model.replace(/^gpt-/, ''))}·${esc(node.effort)}</span>
          <span>${node.steps}s·${node.posts}p</span>
          <span>ctx ${esc(ctxLabel)}${ctxPct !== null ? ` (${ctxPct}%)` : ''}</span>
        </div>
        ${node.focus ? `<div class="ng-tip-focus">${esc(node.focus)}</div>` : ''}
        ${node.activity && (node.status === 'working' || node.status === 'starting') ? `<div class="ng-tip-act">${esc(node.activity)}</div>` : ''}
        ${
          node.locksHeld.length || node.locksWaiting.length || node.artifactCount || node.pendingProposalIds.length
            ? `<div class="ng-tip-meta">
                ${node.locksHeld.map((l) => `<span class="pill pill-warn">🔒 ${esc(l)}</span>`).join('')}
                ${node.locksWaiting.map((l) => `<span class="pill">⏳ ${esc(l)}</span>`).join('')}
                ${node.pendingProposalIds.length ? `<span class="pill pill-accent">⑂ split</span>` : ''}
                ${node.artifactCount ? `<span class="pill pill-overseer">▣ ${node.artifactCount}</span>` : ''}
              </div>`
            : ''
        }
      `;
    }
  } else if (hover.kind === 'team') {
    const tm = graphCtx.teamById.get(hover.id);
    if (!tm) {
      tipEl.classList.add('hidden');
      return;
    }
    html = `
      <div class="ng-tip-head">
        <span class="group-swatch" style="background:${esc(tm.color)};"></span>
        <span>${esc(tm.label)}</span>
        <span class="pill mono">#${esc(tm.id)}</span>
      </div>
      <div class="ng-tip-meta">
        <span>${tm.memberCount} visible</span>
        ${tm.workingCount ? `<span style="color:var(--ok);">${tm.workingCount} working</span>` : ''}
        ${tm.pastCount ? `<span>+${tm.pastCount} past</span>` : ''}
      </div>
      ${tm.description ? `<div class="ng-tip-focus">${esc(tm.description)}</div>` : ''}
      <div class="ng-tip-meta">${tm.collapsed ? 'Click to expand team' : 'Click to collapse team'}</div>
    `;
  } else if (hover.kind === 'task') {
    const tk = graphCtx.taskById.get(hover.id);
    if (!tk) {
      tipEl.classList.add('hidden');
      return;
    }
    html = `
      <div class="ng-tip-head">
        <span class="group-swatch" style="background:${esc(tk.color)};"></span>
        <span>${esc(tk.title)}</span>
        ${tk.teamId ? `<span class="pill mono">#${esc(tk.teamId)}</span>` : ''}
        <span class="pill">${esc(tk.status)}</span>
      </div>
      ${tk.subtitle ? `<div class="ng-tip-focus">${esc(tk.subtitle)}</div>` : ''}
      <div class="ng-tip-meta mono">
        <span>${tk.workerCount} ${tk.workerCount === 1 ? 'agent' : 'agents'}</span>
        ${tk.workingCount ? `<span style="color:var(--ok);">${tk.workingCount} working</span>` : ''}
        ${tk.stepsTotal ? `<span>${tk.stepsTotal} steps</span>` : ''}
        ${tk.artifactCount ? `<span>▣ ${tk.artifactCount}</span>` : ''}
      </div>
      <div class="ng-tip-meta">${tk.collapsed ? 'Click to inspect · Double-click to expand' : 'Click to inspect · Drag to move'}</div>
    `;
  } else if (hover.kind === 'edge') {
    const edge = graphCtx.edgeByKey.get(hover.id);
    if (!edge) {
      tipEl.classList.add('hidden');
      return;
    }
    const msgs = graphCtx.edgeMsgs.get(edge.key) ?? [];
    const last = msgs[msgs.length - 1];
    const parts = [
      edge.direct ? `${edge.direct} direct` : null,
      edge.viaGroup ? `${edge.viaGroup} @#group` : null,
      edge.viaAll ? `${edge.viaAll} @all` : null,
    ].filter(Boolean);
    html = `
      <div class="ng-tip-head">
        <span>@${esc(edge.from.replace(/^#/, ''))} → @${esc(edge.to.replace(/^#/, ''))}</span>
        <span class="pill mono">${edge.count}</span>
      </div>
      <div class="ng-tip-meta">${esc(parts.join(' · '))}</div>
      ${last ? `<div class="ng-tip-focus">#${last.seq}: ${esc(last.text.slice(0, 120))}</div>` : ''}
      <div class="ng-tip-meta">Click to view messages</div>
    `;
  }

  tipEl.innerHTML = html;
  tipEl.classList.remove('hidden');

  const stage = $('graph-stage');
  const sw = stage.clientWidth || 380;
  const sh = stage.clientHeight || 300;
  const tw = tipEl.offsetWidth || 210;
  const th = tipEl.offsetHeight || 72;
  let left = hover.screenX + 14;
  let top = hover.screenY - 12;
  if (left + tw > sw - 8) left = Math.max(8, hover.screenX - tw - 14);
  if (top + th > sh - 8) top = Math.max(40, sh - th - 8);
  if (top < 40) top = Math.min(sh - th - 8, hover.screenY + 18);
  tipEl.style.left = `${Math.round(left)}px`;
  tipEl.style.top = `${Math.round(top)}px`;
}

function sliceRecentGraphTimeline(
  entries: TimelineEntry[],
  maxTurns = 5,
  maxEntries = 34,
): TimelineEntry[] {
  if (entries.length === 0) return [];
  let startIdx = 0;
  let seenTurns = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].type === 'turn_start') {
      seenTurns += 1;
      if (seenTurns >= maxTurns) {
        startIdx = i;
        break;
      }
    }
  }
  const byTurn = entries.slice(startIdx);
  return byTurn.length > maxEntries ? byTurn.slice(byTurn.length - maxEntries) : byTurn;
}

function renderGraphBoardBubble(
  msg: BoardMessage,
  swarm: Swarm,
  groups: SwarmGroup[],
  scopeKey: string,
): string {
  const chColor =
    msg.channel && msg.channel !== 'main' ? channelColor(swarm, msg.channel) : 'var(--accent)';
  const isLong = msg.text.length > 460 || msg.text.split('\n').length > 7;
  const toggleKey = `ng-bmsg:${scopeKey}:${msg.seq}`;
  const expanded = !isLong || state.graphDetailExpanded.has(toggleKey);
  const recips = [
    ...(msg.all ? ['@all'] : []),
    ...(msg.groupMentions ?? []).map((g) => `@#${g}`),
    ...msg.mentions.map((x) => `@${x}`),
  ];
  const senderGrp = swarm.members.find((m) => m.name === msg.agent)?.group ?? null;

  return `
    <article class="ng-chat-post" style="--post-accent:${esc(chColor)};">
      <div class="ng-chat-bubble-head">
        <span class="ng-chat-bubble-who">
          <strong>@${esc(msg.agent)}</strong>
          ${senderGrp && senderGrp !== msg.channel ? `<span class="pill" style="padding:0 5px;font-size:9.8px;border-color:${esc(groupColorOf(groups, senderGrp))};">#${esc(senderGrp)}</span>` : ''}
          ${msg.channel && msg.channel !== 'main' ? `<span class="pill mono" style="padding:0 5px;font-size:9.8px;">#${esc(msg.channel)}</span>` : ''}
          ${recips.length ? `<span class="muted">→ ${esc(recips.slice(0, 3).join(' '))}${recips.length > 3 ? ` +${recips.length - 3}` : ''}</span>` : ''}
        </span>
        <span class="ng-chat-bubble-right">
          <button type="button" class="ic-seq-jump" data-open-board-seq="${msg.seq}" title="Jump to #${msg.seq} on Board">#${msg.seq} ↗</button>
          <span class="ic-time">${esc(fmtShortTime(msg.time))}</span>
        </span>
      </div>
      <div class="ng-chat-body ic-md${isLong && !expanded ? ' is-clamped' : ''}">${renderChatMarkdown(msg.text, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div>
      ${
        isLong
          ? `<button type="button" class="ng-chat-more-btn" data-ng-toggle="${esc(toggleKey)}">${expanded ? 'Show less ▴' : 'Show full post ▾'}</button>`
          : ''
      }
    </article>`;
}

function renderGraphTimelineEntry(
  entry: TimelineEntry,
  node: NeuralNodeSpec,
  groups: SwarmGroup[],
): string {
  const scope = node.id;

  switch (entry.type) {
    case 'turn_start': {
      const hasPrompt = Boolean(entry.event.detail?.trim());
      const toggleKey = `ng-turn:${scope}:${entry.id}`;
      const isOpen = hasPrompt && state.graphDetailExpanded.has(toggleKey);
      return `
        <div class="ng-chat-turn">
          <div class="ng-chat-turn-line"></div>
          ${
            hasPrompt
              ? `<button type="button" class="ng-chat-turn-pill is-clickable" data-ng-toggle="${esc(toggleKey)}" aria-expanded="${isOpen}" title="${isOpen ? 'Hide' : 'Show'} turn prompt">
                  <span>Turn ${entry.turnNumber}</span>
                  <span class="ic-time">${esc(fmtShortTime(entry.event.time))}</span>
                </button>`
              : `<span class="ng-chat-turn-pill">
                  <span>Turn ${entry.turnNumber}</span>
                  <span class="ic-time">${esc(fmtShortTime(entry.event.time))}</span>
                </span>`
          }
          <div class="ng-chat-turn-line"></div>
        </div>
        ${
          isOpen && entry.event.detail
            ? `<div class="ng-chat-prompt"><div class="ic-prompt-label" style="margin-bottom:2px;">Turn prompt</div><div class="ng-chat-body ic-md">${renderChatMarkdown(entry.event.detail, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div></div>`
            : ''
        }`;
    }

    case 'turn_end': {
      const dur = formatStepDuration(entry.durationSec);
      const cls = entry.failed ? 'is-fail' : entry.interrupted ? 'is-warn' : 'is-ok';
      const glyph = entry.failed ? '✕' : entry.interrupted ? '■' : '✓';
      return `
        <div class="ng-chat-turn-end">
          <span class="ng-chat-turn-end-pill ${cls}">
            ${glyph} ${esc(entry.event.summary)}${dur ? ` · ${esc(dur)}` : ''}
          </span>
        </div>`;
    }

    case 'reasoning': {
      const fallback =
        !entry.headline || !entry.paragraphs ? structureReasoningTrace([entry.text]) : null;
      const headline =
        entry.headline || fallback?.headline || entry.text.replace(/\s+/g, ' ').slice(0, 96);
      const paragraphs = entry.paragraphs ?? fallback?.paragraphs ?? [entry.text];
      const wordCount =
        entry.wordCount ??
        fallback?.wordCount ??
        (entry.text.trim() ? entry.text.trim().split(/\s+/).length : 0);
      const toggleKey = `ng-rsn:${scope}:${entry.id}`;
      const isOpen = state.graphDetailExpanded.has(toggleKey);
      const meta = [
        (entry.eventCount ?? 1) > 1
          ? `${entry.eventCount}t`
          : paragraphs.length > 1
            ? `${paragraphs.length}p`
            : null,
        wordCount > 0 ? `${wordCount}w` : null,
      ]
        .filter(Boolean)
        .join('·');

      return `
        <article class="ng-chat-reason${isOpen ? ' is-open' : ''}">
          <button type="button" class="ng-chat-reason-head" data-ng-toggle="${esc(toggleKey)}" aria-expanded="${isOpen}" title="${esc(headline)}">
            <span class="ng-chat-reason-icon">${IC_REASON_SVG}</span>
            <span class="ng-chat-reason-headline">${esc(headline)}</span>
            ${meta ? `<span class="ic-reasoning-meta">${esc(meta)}</span>` : ''}
            ${IC_CHEVRON_SVG}
          </button>
          ${
            isOpen
              ? `<div class="ng-chat-reason-body ic-md">${renderChatMarkdown(entry.text, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div>`
              : ''
          }
        </article>`;
    }

    case 'message': {
      const rt = node.runtime;
      const isLong = entry.text.length > 520 || entry.text.split('\n').length > 8;
      const toggleKey = `ng-msg:${scope}:${entry.id}`;
      const expanded = !isLong || state.graphDetailExpanded.has(toggleKey);
      return `
        <article class="ng-chat-msg">
          <div class="ng-chat-bubble-head">
            <span class="ng-chat-bubble-who">
              <span class="ic-author-icon ${runtimeClassOf(rt)}">${runtimeIconOf(rt)}</span>
              <strong>@${esc(node.name)}</strong>
              <span class="ic-role-tag">reply</span>
            </span>
            <span class="ic-time">${esc(fmtShortTime(entry.event.time))}</span>
          </div>
          <div class="ng-chat-body ic-md${isLong && !expanded ? ' is-clamped' : ''}">${renderChatMarkdown(entry.text, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div>
          ${
            isLong
              ? `<button type="button" class="ng-chat-more-btn" data-ng-toggle="${esc(toggleKey)}">${expanded ? 'Show less ▴' : 'Show full reply ▾'}</button>`
              : ''
          }
        </article>`;
    }

    case 'board_post': {
      const chColor = entry.channel ? groupColorOf(groups, entry.channel) : 'var(--accent)';
      const isLong = entry.text.length > 480 || entry.text.split('\n').length > 7;
      const toggleKey = `ng-post:${scope}:${entry.id}`;
      const expanded = !isLong || state.graphDetailExpanded.has(toggleKey);
      return `
        <article class="ng-chat-post" style="--post-accent:${esc(chColor)};">
          <div class="ng-chat-bubble-head">
            <span class="ng-chat-bubble-who">
              <span class="ic-post-icon">${IC_POST_SVG}</span>
              <span>Posted to</span>
              <span class="pill mono" style="padding:0 5px;font-size:9.8px;">${entry.channel ? `#${esc(entry.channel)}` : '#main'}</span>
            </span>
            <span class="ng-chat-bubble-right">
              <button type="button" class="ic-seq-jump" data-open-board-seq="${entry.seq}" title="Jump to #${entry.seq} on Board">#${entry.seq} ↗</button>
              <span class="ic-time">${esc(fmtShortTime(entry.event.time))}</span>
            </span>
          </div>
          <div class="ng-chat-body ic-md${isLong && !expanded ? ' is-clamped' : ''}">${renderChatMarkdown(entry.text, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div>
          ${
            isLong
              ? `<button type="button" class="ng-chat-more-btn" data-ng-toggle="${esc(toggleKey)}">${expanded ? 'Show less ▴' : 'Show full post ▾'}</button>`
              : ''
          }
        </article>`;
    }

    case 'prompt': {
      const isLong = entry.text.length > 380 || entry.text.split('\n').length > 6;
      const toggleKey = `ng-prm:${scope}:${entry.id}`;
      const expanded = !isLong || state.graphDetailExpanded.has(toggleKey);
      return `
        <article class="ng-chat-prompt">
          <div class="ng-chat-bubble-head">
            <span class="ic-prompt-badge">Board message</span>
            <span class="ng-chat-bubble-right">
              <button type="button" class="ic-seq-jump" data-open-board-seq="${entry.seq}">#${entry.seq} ↗</button>
              <span class="ic-time">${esc(fmtShortTime(entry.event.time))}</span>
            </span>
          </div>
          <div class="ng-chat-body ic-md${isLong && !expanded ? ' is-clamped' : ''}">${renderChatMarkdown(entry.text, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div>
          ${
            isLong
              ? `<button type="button" class="ng-chat-more-btn" data-ng-toggle="${esc(toggleKey)}">${expanded ? 'Show less ▴' : 'Show full message ▾'}</button>`
              : ''
          }
        </article>`;
    }

    case 'activity_group': {
      const toggleKey = `ng-act:${scope}:${entry.id}`;
      const isOpen = state.graphDetailExpanded.has(toggleKey);
      const label = formatActivityGroupLabel(entry.counts);
      const dur = formatStepDuration(entry.durationSec);
      return `
        <div class="ng-chat-act${entry.counts.failed > 0 ? ' has-fail' : ''}${isOpen ? ' is-open' : ''}">
          <button type="button" class="ng-chat-act-head" data-ng-toggle="${esc(toggleKey)}" aria-expanded="${isOpen}">
            ${IC_CHEVRON_SVG}
            <span class="ic-group-icon">${IC_TERM_SVG}</span>
            <span class="ng-chat-act-label">${esc(label)}</span>
            ${entry.counts.failed > 0 ? `<span class="ic-exit is-fail">${entry.counts.failed} fail</span>` : ''}
            ${dur ? `<span class="ic-meta-hint">${esc(dur)}</span>` : ''}
          </button>
          ${
            isOpen
              ? `<div class="ng-chat-act-list">
                  ${entry.events
                    .slice(-10)
                    .map((ev) => {
                      if (ev.kind === 'command') {
                        const parsed = parseCommandEvent(ev.summary, ev.status);
                        return `<div class="ng-chat-act-item"><span class="ng-chat-act-cmd" title="${esc(parsed.rawCommand)}">$ ${esc(parsed.displayCommand)}</span>${
                          parsed.failed ? '<span class="ic-exit is-fail">✕</span>' : ''
                        }</div>`;
                      }
                      if (ev.kind === 'file_change') {
                        const names = (ev.files ?? [])
                          .map((f) => f.path.split(/[\\/]/).pop() || f.path)
                          .slice(0, 3)
                          .join(', ');
                        return `<div class="ng-chat-act-item"><span class="ng-chat-act-cmd">✎ ${esc(names || ev.summary)}</span></div>`;
                      }
                      return `<div class="ng-chat-act-item"><span class="ng-chat-act-cmd">⚙ ${esc(ev.summary)}</span></div>`;
                    })
                    .join('')}
                  ${entry.events.length > 10 ? `<div class="muted">+${entry.events.length - 10} more in Inspector</div>` : ''}
                </div>`
              : ''
          }
        </div>`;
    }

    case 'step': {
      const ev = entry.event;
      if (ev.kind === 'command') {
        const parsed = parseCommandEvent(ev.summary, ev.status);
        return `
          <div class="ng-chat-act${parsed.failed ? ' has-fail' : ''}">
            <div class="ng-chat-act-head" style="cursor:default;" title="${esc(parsed.rawCommand)}">
              <span class="ic-step-icon is-cat-${parsed.category}">${IC_TERM_SVG}</span>
              <span class="ng-chat-act-label mono">${esc(parsed.displayCommand)}</span>
              ${parsed.failed ? '<span class="ic-exit is-fail">✕</span>' : ''}
              <span class="ic-time">${esc(fmtShortTime(ev.time))}</span>
            </div>
          </div>`;
      }
      if (ev.kind === 'file_change') {
        const files = ev.files ?? [];
        const names = files
          .map((f) => f.path.split(/[\\/]/).pop() || f.path)
          .slice(0, 3)
          .join(', ');
        return `
          <div class="ng-chat-act">
            <div class="ng-chat-act-head" style="cursor:default;" title="${esc(ev.summary)}">
              <span class="ic-step-icon is-cat-edit">${IC_EDIT_SVG}</span>
              <span class="ng-chat-act-label">Edited ${files.length || 1} file${files.length === 1 ? '' : 's'}${names ? ` · ${esc(names)}` : ''}</span>
              <span class="ic-time">${esc(fmtShortTime(ev.time))}</span>
            </div>
          </div>`;
      }
      return `
        <div class="ng-chat-act">
          <div class="ng-chat-act-head" style="cursor:default;" title="${esc(ev.summary)}">
            <span class="ic-step-icon is-cat-tool">${IC_TOOL_SVG}</span>
            <span class="ng-chat-act-label mono">${esc(ev.summary)}</span>
            <span class="ic-time">${esc(fmtShortTime(ev.time))}</span>
          </div>
        </div>`;
    }

    case 'callout':
      return `
        <div class="ng-chat-callout ${entry.severity === 'err' ? 'is-err' : 'is-warn'}">
          <span class="pill ${entry.severity === 'err' ? 'pill-err' : 'pill-warn'}">${entry.severity === 'err' ? 'error' : 'approval'}</span>
          <span style="flex:1;min-width:0;word-break:break-word;">${esc(entry.event.summary)}</span>
        </div>`;

    case 'system':
      return `<div class="ng-chat-sys">${esc(entry.event.summary)} · ${esc(fmtShortTime(entry.event.time))}</div>`;
  }
}

function syncGraphHudClearance(): void {
  const stage = document.getElementById('graph-stage');
  if (!stage) return;
  const hud = stage.querySelector<HTMLElement>('.ng-hud-top');
  if (!hud) {
    stage.style.removeProperty('--ng-detail-top');
    return;
  }
  const h = hud.offsetHeight;
  if (h > 0) {
    const clearance = Math.max(52, Math.ceil(hud.offsetTop + h + 8));
    stage.style.setProperty('--ng-detail-top', `${clearance}px`);
  }
}

function renderGraphDetail(
  ctx: GraphViewContext,
  opts: { preserveScroll?: boolean } = {},
): void {
  syncGraphHudClearance();
  const detailEl = $('ng-detail');
  const { swarm, slicedMsgs, nodeById, taskById, edgeByKey, edgeMsgs, teamMembersById } = ctx;
  const groups = swarm.groups ?? [];
  const mixed = ctx.input.mixedRuntime;

  const hideDetail = () => {
    detailEl.classList.add('hidden');
    detailEl.innerHTML = '';
    state.graphDetailSelectionKey = '';
    state.graphDetailTopHtml = '';
    state.graphDetailChatHtml = '';
  };

  const hasSelection = Boolean(
    state.graphSelectedNode ||
      state.graphSelectedEdge ||
      state.graphSelectedTask ||
      (state.replayLive && state.graphSelectedLock),
  );
  if (!hasSelection) {
    hideDetail();
    return;
  }

  let selectionKey = '';
  let topHtml = '';
  let chatHtml = '';
  let scrollChatToBottomOnOpen = true;

  if (state.graphSelectedNode) {
    const node = nodeById.get(state.graphSelectedNode);
    if (!node) {
      state.graphSelectedNode = null;
      hideDetail();
      return;
    }
    selectionKey = `${swarm.id}:node:${node.id}`;

    if (node.kind === 'cluster' && node.clusterMeta) {
      const cm = node.clusterMeta;
      const members = teamMembersById.get(cm.teamId) ?? [];
      const memberSet = new Set(members.map((m) => m.name));
      const teamMsgs = slicedMsgs
        .filter(
          (msg) =>
            msg.channel === cm.teamId ||
            (msg.groupMentions ?? []).includes(cm.teamId) ||
            memberSet.has(msg.agent) ||
            msg.mentions.some((x) => memberSet.has(x)),
        )
        .slice(-12);

      topHtml = `
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <span class="group-swatch" style="background:${esc(node.teamColor)};"></span>
            <strong>${esc(cm.label)}</strong>
            <span class="pill mono">#${esc(cm.teamId)}</span>
          </div>
          <button type="button" class="icon-btn ng-detail-close" data-graph-clear="1" aria-label="Close detail">×</button>
        </div>
        <div class="ng-detail-stats">
          <span class="muted">${cm.memberCount} member${cm.memberCount === 1 ? '' : 's'}</span>
          ${cm.workingCount ? `<span class="ng-detail-stat-status is-working">${cm.workingCount} working</span>` : ''}
          ${cm.pastCount ? `<span class="muted">+${cm.pastCount} past</span>` : ''}
          ${cm.leadName ? `<span class="pill pill-lead">lead @${esc(cm.leadName)}</span>` : ''}
        </div>
        ${node.focus ? `<div class="ng-detail-focus" title="${esc(node.focus)}">${esc(node.focus)}</div>` : ''}
        <div class="ng-detail-chips">
          ${members
            .map(
              (m) =>
                `<button type="button" class="chip" data-graph-expand-pick="${esc(cm.teamId)}:${esc(m.name)}">
                  <span class="status-dot ${dotClass(m.status)}" style="width:6px;height:6px;animation:none;box-shadow:none;margin-right:3px;"></span>@${esc(m.name)}
                </button>`,
            )
            .join('')}
        </div>
        <div class="ng-detail-actions">
          <button type="button" class="btn btn-primary btn-sm" data-toggle-collapse-team="${esc(cm.teamId)}">Expand team</button>
          <button type="button" class="btn btn-ghost btn-sm" data-graph-group="${esc(cm.teamId)}">Filter #${esc(cm.teamId)}</button>
        </div>
      `;
      chatHtml = `
        <div class="ng-chat-section-bar">
          <span>Team thread</span>
          <span class="mono">${teamMsgs.length} recent</span>
        </div>
        ${
          teamMsgs.length > 0
            ? teamMsgs.map((msg) => renderGraphBoardBubble(msg, swarm, groups, `team:${cm.teamId}`)).join('')
            : '<div class="ng-chat-empty">No recent team messages.</div>'
        }
      `;
    } else if (node.kind === 'ghost' && node.ghostMeta) {
      scrollChatToBottomOnOpen = false;
      const prop = (swarm.proposals ?? []).find((p) => p.id === node.ghostMeta!.proposalId);
      topHtml = `
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <span class="pill pill-accent">proposed worker</span>
            <strong>@${esc(node.name)}</strong>
            <span class="pill ${node.ghostMeta.conflict ? 'pill-warn' : 'pill-ok'}">${node.ghostMeta.conflict ? 'file overlap' : 'no overlap'}</span>
          </div>
          <button type="button" class="icon-btn ng-detail-close" data-graph-clear="1" aria-label="Close detail">×</button>
        </div>
        <div class="muted text-sm">Proposed by <strong>@${esc(node.ghostMeta.proposer)}</strong></div>
        ${
          node.ghostMeta.ownedFiles.length
            ? `<div class="ng-detail-chips">${node.ghostMeta.ownedFiles.map((f) => `<span class="pill mono">${esc(f)}</span>`).join('')}</div>`
            : ''
        }
        ${
          prop && prop.status === 'pending'
            ? `<div class="ng-detail-actions">
                ${actionButton('approve_split', prop.id, 'Approve &amp; Spawn', 'btn-primary')}
                ${actionButton('reject_split', prop.id, 'Reject')}
              </div>`
            : ''
        }
      `;
      const slice = prop?.slices.find((s) => s.name === node.name);
      chatHtml = `
        <div class="ng-chat-section-bar"><span>Proposal brief</span></div>
        ${prop?.rationale ? `<div class="ng-chat-msg"><div class="ng-chat-bubble-head"><strong>Rationale</strong></div><div class="ng-chat-body ic-md">${renderChatMarkdown(prop.rationale, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div></div>` : ''}
        ${node.focus ? `<div class="ng-chat-msg"><div class="ng-chat-bubble-head"><strong>Focus</strong></div><div class="ng-chat-body ic-md">${renderChatMarkdown(node.focus, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div></div>` : ''}
        ${slice?.brief ? `<div class="ng-chat-msg"><div class="ng-chat-bubble-head"><strong>Assigned brief</strong></div><div class="ng-chat-body ic-md">${renderChatMarkdown(slice.brief, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div></div>` : ''}
      `;
    } else if (node.tier === 'coordinator') {
      const coordMsgs = slicedMsgs
        .filter(
          (msg) =>
            msg.agent === 'coordinator' ||
            msg.mentions.includes('coordinator'),
        )
        .slice(-14);

      topHtml = `
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <span class="status-dot" style="background:var(--accent);"></span>
            <span class="ic-author-icon is-gemini">${IC_GEMINI_SVG}</span>
            <strong>@coordinator</strong>
            <span class="pill pill-accent">root</span>
          </div>
          <button type="button" class="icon-btn ng-detail-close" data-graph-clear="1" aria-label="Close detail">×</button>
        </div>
        <div class="ng-detail-stats">
          <span class="muted">Gemini</span>
          <span class="mc-stat-sep">·</span>
          <span class="mono muted">${node.posts} posts</span>
          ${node.broadcastCount ? `<span class="mc-stat-sep">·</span><span class="mono muted">@all ×${node.broadcastCount}</span>` : ''}
        </div>
      `;
      chatHtml = `
        <div class="ng-chat-section-bar">
          <span>Coordinator messages</span>
          <span class="mono">${coordMsgs.length} recent</span>
        </div>
        ${
          coordMsgs.length > 0
            ? coordMsgs.map((msg) => renderGraphBoardBubble(msg, swarm, groups, 'coord')).join('')
            : '<div class="ng-chat-empty">No coordinator messages yet.</div>'
        }
      `;
    } else {
      // Non-coordinator Worker / Lead / Overseer actor node
      const m = ctx.rosterById.get(node.id);
      const isWorking = node.status === 'working' || node.status === 'starting';
      const rt = node.runtime;
      const st = m
        ? memberStatusLabel(m)
        : {
            text: node.killed ? 'killed' : node.status,
            cls: node.killed ? 'is-killed' : isWorking ? 'is-working' : 'is-idle',
          };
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
              : 'var(--ok)'
          : 'var(--accent)';
      const pendingProps = state.replayLive
        ? (swarm.proposals ?? []).filter((p) => p.status === 'pending' && p.proposer === node.id)
        : [];

      // Trigger lazy fetch of real recent worker turns (debounced/cached, race-protected)
      maybeFetchGraphWorkerDetail(swarm.id, node.id);
      const cachedDetail = getCachedGraphWorkerDetail(swarm.id, node.id);
      const isFetching = state.graphWorkerInFlight === `${swarm.id}:${node.id}`;

      const chips: string[] = [];
      if (node.branchName) {
        chips.push(`<span class="pill mono" title="${esc(node.branchName)}">${esc(shortBranchLabel(node.branchName))}</span>`);
      }
      if (node.gateStatus) {
        chips.push(`<span class="pill ${node.gateStatus === 'passed' ? 'pill-ok' : 'pill-warn'}">gate:${esc(node.gateStatus)}</span>`);
      }
      for (const l of node.locksHeld) {
        chips.push(`<button type="button" class="pill pill-warn" data-graph-lock="${esc(l)}" style="cursor:pointer;">🔒 ${esc(l)}</button>`);
      }
      for (const l of node.locksWaiting) {
        chips.push(`<button type="button" class="pill" data-graph-lock="${esc(l)}" style="cursor:pointer;">⏳ ${esc(l)}</button>`);
      }
      const filesToggleKey = `ng-files:${node.id}`;
      const showAllFiles = state.graphDetailExpanded.has(filesToggleKey);
      const visibleFiles = showAllFiles ? node.ownedFiles : node.ownedFiles.slice(0, 3);
      for (const f of visibleFiles) {
        chips.push(`<span class="pill mono" title="${esc(f)}">${esc(f.split(/[\\/]/).pop() || f)}</span>`);
      }
      if (node.ownedFiles.length > 3) {
        chips.push(
          `<button type="button" class="pill" data-ng-toggle="${esc(filesToggleKey)}" style="cursor:pointer;">${
            showAllFiles ? 'less' : `+${node.ownedFiles.length - 3} files`
          }</button>`,
        );
      }

      topHtml = `
        <div class="ng-detail-head">
          <div class="ng-detail-title">
            <span class="status-dot ${dotClass(node.status)}"></span>
            <span class="ic-author-icon ${runtimeClassOf(rt)}">${runtimeIconOf(rt)}</span>
            <strong>@${esc(node.name)}</strong>
            ${m ? tierPill(m) : ''}
            ${m ? runtimePill(m, mixed) : ''}
            ${node.teamId ? `<span class="pill" style="border-color:${esc(node.teamColor)};color:${esc(node.teamColor)};">#${esc(node.teamId)}</span>` : ''}
            <span class="pill mono">${esc(node.model.replace(/^gpt-/, ''))}${node.effort ? `·${esc(node.effort)}` : ''}</span>
          </div>
          <button type="button" class="icon-btn ng-detail-close" data-graph-clear="1" aria-label="Close detail">×</button>
        </div>
        <div class="ng-detail-stats">
          <span class="ng-detail-stat-status ${st.cls}">${esc(st.text)}</span>
          <span class="mc-stat-sep">·</span>
          <span class="mono muted" title="${node.steps} steps">${node.steps}s</span>
          <span class="mc-stat-sep">·</span>
          <span class="mono muted" title="${node.posts} board posts">${node.posts}p</span>
          ${
            ctxPct !== null
              ? `<span class="ng-detail-ctx" title="Context usage">
                  <span class="ng-ctx-track"><span class="ng-ctx-fill" style="width:${Math.max(4, ctxPct)}%;background:${ctxCol};"></span></span>
                  <span class="mono" style="color:${ctxPct >= 70 ? ctxCol : 'var(--fg-2)'};">${esc(fmtContextLabel(node.contextUsed, node.contextMax))} (${ctxPct}%)</span>
                </span>`
              : node.contextUsed > 0
                ? `<span class="mono muted">ctx ${esc(fmtContextLabel(node.contextUsed, null))}</span>`
                : ''
          }
        </div>
        ${node.focus ? `<div class="ng-detail-focus" title="${esc(node.focus)}">${esc(node.focus)}</div>` : ''}
        ${
          node.activity && isWorking
            ? `<div class="ng-detail-live-pill" title="${esc(node.activity)}"><span class="status-dot dot-working"></span><span class="shimmer">${esc(node.activity)}</span></div>`
            : ''
        }
        ${chips.length > 0 ? `<div class="ng-detail-chips">${chips.join('')}</div>` : ''}
        <div class="ng-detail-actions">
          <button type="button" class="btn btn-primary btn-sm" data-inspect-worker="${esc(node.id)}">Open Inspector →</button>
          ${node.artifactCount > 0 ? `<button type="button" class="btn btn-sm" data-open-worker-reports="${esc(node.id)}">Reports (${node.artifactCount})</button>` : ''}
          ${!node.killed && !isWorking && node.contextUsed > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-worker-act="compact" data-worker="${esc(node.id)}">Compact</button>` : ''}
          ${isWorking ? `<button type="button" class="btn btn-sm" data-worker-act="interrupt" data-worker="${esc(node.id)}">Stop</button>` : ''}
          ${pendingProps.map((p) => actionButton('approve_split', p.id, 'Approve Split', 'btn-primary')).join('')}
        </div>
      `;

      // Build chat-style recent turns from /api/worker, with immediate fallback to board messages
      const currentMsg = slicedMsgs.length > 0 ? slicedMsgs[slicedMsgs.length - 1] : null;
      let workerEvents = cachedDetail?.events ?? [];
      if (!state.replayLive && currentMsg && workerEvents.length > 0) {
        const cutoffMs = Date.parse(currentMsg.time);
        if (Number.isFinite(cutoffMs)) {
          workerEvents = workerEvents.filter((ev) => {
            const t = Date.parse(ev.time);
            return !Number.isFinite(t) || t <= cutoffMs + 2000;
          });
        }
      }
      const recentTimeline = sliceRecentGraphTimeline(buildInspectorTimeline(workerEvents));
      const fallbackMsgs = slicedMsgs
        .filter(
          (msg) =>
            msg.agent === node.id ||
            msg.mentions.includes(node.id) ||
            (msg.viaGroup ?? []).includes(node.id),
        )
        .slice(-8);

      const liveDraftHtml =
        state.replayLive && cachedDetail?.liveDraft
          ? `<article class="ng-chat-msg is-live">
              <div class="ng-chat-bubble-head">
                <span class="ng-chat-bubble-who">
                  <span class="ic-author-icon ${runtimeClassOf(rt)}">${runtimeIconOf(rt)}</span>
                  <strong>@${esc(node.name)}</strong>
                  <span class="pill pill-ok" style="padding:0 5px;font-size:9.8px;">streaming</span>
                </span>
              </div>
              <div class="ng-chat-body ic-md">${renderChatMarkdown(cachedDetail.liveDraft, { seqAttr: 'data-open-board-seq', copyButtons: false })}</div>
            </article>`
          : '';

      if (recentTimeline.length > 0 || liveDraftHtml) {
        chatHtml = `
          <div class="ng-chat-section-bar">
            <span>Recent turns</span>
            <span class="mono">${isFetching ? 'syncing…' : `${workerEvents.length} events`}</span>
          </div>
          ${recentTimeline.map((entry) => renderGraphTimelineEntry(entry, node, groups)).join('')}
          ${liveDraftHtml}
        `;
      } else {
        chatHtml = `
          <div class="ng-chat-section-bar">
            <span>${fallbackMsgs.length > 0 ? 'Board messages' : 'Recent turns'}</span>
            <span class="mono">${isFetching ? 'loading…' : `${fallbackMsgs.length} recent`}</span>
          </div>
          ${
            isFetching
              ? `<div class="ng-chat-loading"><span class="ng-shimmer-dot"></span><span class="shimmer">Loading turns for @${esc(node.name)}…</span></div>`
              : ''
          }
          ${
            fallbackMsgs.length > 0
              ? fallbackMsgs.map((msg) => renderGraphBoardBubble(msg, swarm, groups, `node:${node.id}`)).join('')
              : !isFetching
                ? '<div class="ng-chat-empty">No recent activity.</div>'
                : ''
          }
        `;
      }
    }
  } else if (state.graphSelectedEdge) {
    const edge = edgeByKey.get(state.graphSelectedEdge);
    if (!edge) {
      state.graphSelectedEdge = null;
      hideDetail();
      return;
    }
    selectionKey = `${swarm.id}:edge:${edge.key}`;
    const msgs = (edgeMsgs.get(edge.key) ?? []).slice(-16);
    const parts = [
      edge.direct ? `${edge.direct} direct` : null,
      edge.viaGroup ? `${edge.viaGroup} @#group` : null,
      edge.viaAll ? `${edge.viaAll} @all` : null,
    ].filter(Boolean);

    topHtml = `
      <div class="ng-detail-head">
        <div class="ng-detail-title">
          <strong>@${esc(edge.from.replace(/^#/, ''))} → @${esc(edge.to.replace(/^#/, ''))}</strong>
          <span class="pill mono">${edge.count} msg${edge.count === 1 ? '' : 's'}</span>
        </div>
        <button type="button" class="icon-btn ng-detail-close" data-graph-clear="1" aria-label="Close detail">×</button>
      </div>
      ${parts.length ? `<div class="muted text-sm">${esc(parts.join(' · '))}</div>` : ''}
    `;
    chatHtml = `
      <div class="ng-chat-section-bar">
        <span>Messages</span>
        <span class="mono">${msgs.length} shown</span>
      </div>
      ${
        msgs.length > 0
          ? msgs.map((msg) => renderGraphBoardBubble(msg, swarm, groups, `edge:${edge.key}`)).join('')
          : '<div class="ng-chat-empty">No messages yet.</div>'
      }
    `;
  } else if (state.graphSelectedTask) {
    const tk = taskById.get(state.graphSelectedTask);
    if (!tk) {
      state.graphSelectedTask = null;
      hideDetail();
      return;
    }
    selectionKey = `${swarm.id}:task:${tk.id}`;
    scrollChatToBottomOnOpen = false;
    const assigned = tk.teamId
      ? teamMembersById.get(tk.teamId) ?? []
      : tk.connectedNodeIds
          .map((id) => ctx.rosterById.get(id))
          .filter((m): m is GraphRosterMember => Boolean(m));
    const assignedSet = new Set(assigned.map((m) => m.name));
    const isCollapsed = Boolean(tk.teamId && state.collapsedTeams.has(tk.teamId));
    const singleSolo = !tk.teamId && assigned.length === 1 ? assigned[0] : null;
    const statusPillCls =
      tk.status === 'working'
        ? 'pill-ok'
        : tk.status === 'approval'
          ? 'pill-warn'
          : tk.status === 'error'
            ? 'pill-err'
            : '';

    const taskMsgs = slicedMsgs
      .filter(
        (msg) =>
          (tk.teamId && (msg.channel === tk.teamId || (msg.groupMentions ?? []).includes(tk.teamId))) ||
          assignedSet.has(msg.agent) ||
          msg.mentions.some((x) => assignedSet.has(x)),
      )
      .slice(-8);

    topHtml = `
      <div class="ng-detail-head">
        <div class="ng-detail-title">
          <span class="group-swatch" style="background:${esc(tk.color)};"></span>
          <strong>${esc(tk.title)}</strong>
          ${tk.teamId ? `<span class="pill mono">#${esc(tk.teamId)}</span>` : ''}
          <span class="pill ${statusPillCls}">${esc(tk.status)}</span>
        </div>
        <button type="button" class="icon-btn ng-detail-close" data-graph-clear="1" aria-label="Close detail">×</button>
      </div>
      <div class="ng-detail-stats">
        <span class="muted">${assigned.length} agent${assigned.length === 1 ? '' : 's'}</span>
        ${tk.workingCount ? `<span class="ng-detail-stat-status is-working">${tk.workingCount} working</span>` : ''}
        ${tk.stepsTotal ? `<span class="mono muted">${tk.stepsTotal} steps</span>` : ''}
      </div>
      ${tk.subtitle ? `<div class="ng-detail-focus" title="${esc(tk.subtitle)}">${esc(tk.subtitle)}</div>` : ''}
      ${
        tk.ownedFiles.length
          ? `<div class="ng-detail-chips">
              ${tk.ownedFiles.slice(0, 4).map((f) => `<span class="pill mono" title="${esc(f)}">${esc(f.split(/[\\/]/).pop() || f)}</span>`).join('')}
              ${tk.ownedFiles.length > 4 ? `<span class="pill">+${tk.ownedFiles.length - 4} files</span>` : ''}
            </div>`
          : ''
      }
      <div class="ng-detail-actions">
        <button type="button" class="btn btn-sm" data-toggle-collapse-task="${esc(tk.id)}">${tk.collapsed ? 'Expand card' : 'Collapse card'}</button>
        ${isCollapsed ? `<button type="button" class="btn btn-primary btn-sm" data-toggle-collapse-team="${esc(tk.teamId)}">Expand #${esc(tk.teamId)}</button>` : ''}
        ${singleSolo ? `<button type="button" class="btn btn-primary btn-sm" data-inspect-worker="${esc(singleSolo.name)}">Open Inspector →</button>` : ''}
        ${tk.artifactCount > 0 ? `<button type="button" class="btn btn-sm" data-open-worker-reports="${esc(singleSolo?.name ?? '')}">Reports (${tk.artifactCount})</button>` : ''}
      </div>
    `;

    chatHtml = `
      ${
        assigned.length
          ? `<div class="ng-chat-section-bar"><span>Assigned agents</span><span class="mono">${assigned.length}</span></div>
             <div class="ng-detail-list">
               ${assigned
                 .map((m) => {
                   const pickAttr = isCollapsed
                     ? `data-graph-expand-pick="${esc(tk.teamId)}:${esc(m.name)}"`
                     : `data-graph-select-node="${esc(m.name)}"`;
                   return `
                     <div class="ng-detail-msg">
                       <div class="ng-detail-msg-head">
                         <span>
                           <span class="status-dot ${dotClass(m.status)}" style="width:6px;height:6px;animation:none;box-shadow:none;margin-right:4px;"></span>
                           <strong>@${esc(m.name)}</strong>
                           <span class="muted mono"> · ${m.steps}s · ${m.posts}p</span>
                         </span>
                         <button type="button" class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:10.5px;" ${pickAttr}>Open chat</button>
                       </div>
                       ${m.focus ? `<div class="ng-detail-msg-body">${esc(m.focus)}</div>` : ''}
                     </div>`;
                 })
                 .join('')}
             </div>`
          : ''
      }
      ${
        taskMsgs.length
          ? `<div class="ng-chat-section-bar" style="margin-top:4px;"><span>Recent updates</span><span class="mono">${taskMsgs.length}</span></div>
             ${taskMsgs.map((msg) => renderGraphBoardBubble(msg, swarm, groups, `task:${tk.id}`)).join('')}`
          : ''
      }
    `;
  } else if (state.replayLive && state.graphSelectedLock) {
    const lk = (swarm.locks ?? []).find((l) => l.name === state.graphSelectedLock);
    if (!lk) {
      state.graphSelectedLock = null;
      hideDetail();
      return;
    }
    selectionKey = `${swarm.id}:lock:${lk.name}`;
    scrollChatToBottomOnOpen = false;
    const lockMsgs = slicedMsgs
      .filter(
        (msg) =>
          msg.agent === lk.holder ||
          lk.waiters.includes(msg.agent) ||
          msg.text.includes(lk.name),
      )
      .slice(-8);

    topHtml = `
      <div class="ng-detail-head">
        <div class="ng-detail-title">
          <span class="pill pill-warn">🔒 ${esc(lk.name)}</span>
          <span class="text-sm">held by <strong>@${esc(lk.holder)}</strong></span>
        </div>
        <button type="button" class="icon-btn ng-detail-close" data-graph-clear="1" aria-label="Close detail">×</button>
      </div>
      <div class="ng-detail-chips text-sm">
        <span class="muted">Waiting (${lk.waiters.length})</span>
        ${lk.waiters.length ? lk.waiters.map((w) => `<button type="button" class="chip" data-graph-select-node="${esc(w)}">⏳ @${esc(w)}</button>`).join('') : '<span class="muted">none</span>'}
      </div>
      <div class="ng-detail-actions">
        <button type="button" class="btn btn-sm" data-graph-select-node="${esc(lk.holder)}">Focus @${esc(lk.holder)}</button>
        ${actionButton('unlock', lk.name, 'Force unlock', 'btn-danger')}
      </div>
    `;
    chatHtml = `
      <div class="ng-chat-section-bar"><span>Related messages</span><span class="mono">${lockMsgs.length}</span></div>
      ${
        lockMsgs.length > 0
          ? lockMsgs.map((msg) => renderGraphBoardBubble(msg, swarm, groups, `lock:${lk.name}`)).join('')
          : '<div class="ng-chat-empty">No recent messages about this lock.</div>'
      }
    `;
  }

  const isNewSelection = selectionKey !== state.graphDetailSelectionKey;
  detailEl.classList.remove('hidden');

  let topEl = detailEl.querySelector<HTMLElement>('.ng-detail-top');
  let chatEl = detailEl.querySelector<HTMLElement>('.ng-detail-chat');
  if (!topEl || !chatEl) {
    detailEl.innerHTML = `<div class="ng-detail-top"></div><div class="ng-detail-chat" id="ng-detail-chat"></div>`;
    topEl = detailEl.querySelector<HTMLElement>('.ng-detail-top')!;
    chatEl = detailEl.querySelector<HTMLElement>('.ng-detail-chat')!;
    state.graphDetailTopHtml = '';
    state.graphDetailChatHtml = '';
  }

  if (isNewSelection || state.graphDetailTopHtml !== topHtml) {
    const prevTopScroll = isNewSelection ? 0 : topEl.scrollTop;
    topEl.innerHTML = topHtml;
    topEl.scrollTop = prevTopScroll;
    state.graphDetailTopHtml = topHtml;
  }

  if (isNewSelection || state.graphDetailChatHtml !== chatHtml) {
    const prevChatScroll = chatEl.scrollTop;
    const wasNearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 52;
    chatEl.innerHTML = chatHtml;
    state.graphDetailChatHtml = chatHtml;

    if (isNewSelection) {
      chatEl.scrollTop = scrollChatToBottomOnOpen ? chatEl.scrollHeight : 0;
    } else if (!opts.preserveScroll && scrollChatToBottomOnOpen && wasNearBottom) {
      chatEl.scrollTop = chatEl.scrollHeight;
    } else {
      chatEl.scrollTop = prevChatScroll;
    }
  }

  state.graphDetailSelectionKey = selectionKey;
}

function renderReplayLandmarks(allMessages: BoardMessage[]): void {
  const el = $('replay-landmarks');
  const total = allMessages.length;
  if (total <= 1) {
    if (lastLandmarksSig !== '') {
      lastLandmarksSig = '';
      el.innerHTML = '';
    }
    return;
  }
  const ticks: Array<{ idx: number; seq: number; cls: string; tip: string }> = [];
  allMessages.forEach((m, i) => {
    if (m.kind === 'proposal') {
      ticks.push({ idx: i + 1, seq: m.seq, cls: 't-proposal', tip: `#${m.seq} · Split proposal by @${m.agent}` });
    } else if ((m.attachments?.length ?? 0) > 0) {
      ticks.push({ idx: i + 1, seq: m.seq, cls: 't-artifact', tip: `#${m.seq} · Report attachment by @${m.agent}` });
    } else if (m.kind === 'approval') {
      ticks.push({ idx: i + 1, seq: m.seq, cls: 't-approval', tip: `#${m.seq} · Approval by @${m.agent}` });
    } else if (m.kind === 'question') {
      ticks.push({ idx: i + 1, seq: m.seq, cls: 't-question', tip: `#${m.seq} · Question by @${m.agent}` });
    } else if (m.kind === 'group_change') {
      ticks.push({ idx: i + 1, seq: m.seq, cls: 't-group', tip: `#${m.seq} · Group change` });
    }
  });
  // Cap landmark density on huge sessions so ticks remain distinct
  const step = ticks.length > 36 ? Math.ceil(ticks.length / 36) : 1;
  const shown = step > 1 ? ticks.filter((_, idx) => idx % step === 0) : ticks;
  const sig = `${total}:${shown.map((t) => `${t.idx}${t.cls}`).join(',')}`;
  if (sig === lastLandmarksSig) return;
  lastLandmarksSig = sig;

  el.innerHTML = shown
    .map((t) => {
      const pct = ((t.idx - 1) / (total - 1)) * 100;
      return `<button type="button" class="replay-tick ${t.cls}" style="left:${pct.toFixed(2)}%;" title="${esc(t.tip)}" data-replay-jump="${t.idx}" aria-label="${esc(t.tip)}"></button>`;
    })
    .join('');
}

function renderGraph(): void {
  const swarm = state.snapshot?.swarm;
  if (!swarm) return;

  const groups = swarm.groups ?? [];
  const allMessages = swarm.messages;
  const totalMsgs = allMessages.length;
  const effectiveIdx = state.replayLive ? totalMsgs : Math.min(state.replayIdx, totalMsgs);
  const slicedMsgs = effectiveIdx > 0 ? allMessages.slice(0, effectiveIdx) : [];
  const currentMsg = effectiveIdx > 0 ? allMessages[effectiveIdx - 1] : null;

  // Sync replay controls + event landmark ticks
  const slider = $<HTMLInputElement>('replay-slider');
  slider.min = totalMsgs > 0 ? '1' : '0';
  slider.max = String(totalMsgs);
  slider.value = String(effectiveIdx);
  slider.disabled = totalMsgs === 0;
  const pct = totalMsgs <= 1 ? (totalMsgs === 1 ? 100 : 0) : Math.round(((effectiveIdx - 1) / (totalMsgs - 1)) * 100);
  slider.style.setProperty('--pct', `${Math.max(0, Math.min(100, pct))}%`);
  renderReplayLandmarks(allMessages);

  const playBtn = $<HTMLButtonElement>('replay-play');
  playBtn.innerHTML = state.replayPlaying ? PAUSE_SVG : PLAY_SVG;
  playBtn.disabled = totalMsgs === 0;
  ($('replay-start') as HTMLButtonElement).disabled = totalMsgs === 0 || effectiveIdx <= 1;
  ($('replay-prev') as HTMLButtonElement).disabled = totalMsgs === 0 || effectiveIdx <= 1;
  ($('replay-next') as HTMLButtonElement).disabled = totalMsgs === 0 || effectiveIdx >= totalMsgs;

  $('replay-live').classList.toggle('on', state.replayLive);
  $('replay-counter').innerHTML =
    totalMsgs === 0
      ? '0 / 0'
      : `<strong>#${currentMsg?.seq ?? effectiveIdx}</strong> · ${effectiveIdx}/${totalMsgs}${currentMsg ? ` · ${esc(fmtShortTime(currentMsg.time))}` : ''}`;

  // Historical states during scrubbing; live values in Live mode
  const snapStates = state.replayLive || !currentMsg ? null : getReplayStatesForMsg(currentMsg);
  const roster: GraphRosterMember[] = swarm.members.map((m) => {
    const hist = snapStates?.[m.name];
    return {
      ...m,
      runtime: hist?.runtime ?? m.runtime,
      tier: hist?.tier ?? m.tier,
      parent: hist?.parent ?? m.parent,
      model: hist?.model ?? m.model,
      group: hist ? hist.group : m.group,
      status: hist?.status ?? m.status,
      steps: hist?.steps ?? m.steps,
      posts: hist?.posts ?? m.posts,
      contextUsed: hist?.contextUsed ?? m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0,
      contextMax: hist?.contextMax !== undefined ? hist.contextMax : m.tokenUsage?.contextMax ?? null,
      totalTokens: m.tokenUsage?.total ?? 0,
      presentAtStep: !snapStates || Boolean(hist),
      killed: hist ? hist.status === 'killed' : m.killed,
    };
  });
  const rosterById = new Map(roster.map((m) => [m.name, m]));
  const mixed = new Set(roster.map(runtimeOf)).size > 1;
  const teamIds = new Map(roster.map((m) => [m.name, teamOf(m, roster, groups) ?? '']));

  // Killed worker counter + smart folding (use swarm-level killed presence so scrubbing never shifts toolbar height)
  const totalKilledEver = swarm.members.filter((m) => (tierOf(m) === 'overseer' || isTaskMember(m)) && m.killed).length;
  const killedAtStep = roster.filter((m) => (tierOf(m) === 'overseer' || isTaskMember(m)) && m.killed).length;
  const aliveAtStep = roster.filter((m) => (tierOf(m) === 'overseer' || isTaskMember(m)) && !m.killed && m.presentAtStep).length;
  const killedWrap = $('graph-show-killed-wrap');
  killedWrap.classList.toggle('hidden', totalKilledEver === 0 && killedAtStep === 0);
  if (totalKilledEver > 0 || killedAtStep > 0) {
    $('graph-killed-label').textContent = `Killed (${killedAtStep})`;
  }
  const effectiveShowKilled = state.graphShowKilled || aliveAtStep === 0;

  // Group filter chips
  const chipsEl = $('graph-group-chips');
  if (groups.length === 0) {
    chipsEl.classList.add('hidden');
    if (chipsEl.innerHTML !== '') chipsEl.innerHTML = '';
  } else {
    chipsEl.classList.remove('hidden');
    const countByGroup = new Map<string, number>();
    for (const m of roster) {
      const id = teamIds.get(m.name);
      if (id && isTaskMember(m) && !m.killed && m.presentAtStep) {
        countByGroup.set(id, (countByGroup.get(id) ?? 0) + 1);
      }
    }
    const chipsHtml = [
      `<button type="button" class="gchip${state.graphGroupFilter === '' ? ' active' : ''}" data-graph-group="">All groups</button>`,
      ...groups.map((g) => {
        const cnt = countByGroup.get(g.id) ?? 0;
        return `
        <button type="button" class="gchip${state.graphGroupFilter === g.id ? ' active' : ''}" data-graph-group="${esc(g.id)}" title="${esc(g.description || g.label)}">
          <span class="group-swatch" style="background:${esc(g.color || '#c084fc')};"></span>
          <span>#${esc(g.id)}</span>
          <span class="gcnt">${cnt}</span>
        </button>
      `;
      }),
    ].join('');
    if (chipsEl.innerHTML !== chipsHtml) chipsEl.innerHTML = chipsHtml;
  }

  const activeSender = currentMsg?.agent ?? null;
  const activeDirectTargets = new Set<string>(currentMsg?.mentions ?? []);
  const activeGroupTargets = new Set<string>(currentMsg?.viaGroup ?? []);
  const isScrubbing = !state.replayLive && totalMsgs > 0;
  const searchQ = state.graphSearch.trim().toLowerCase();

  const activeInSlice = new Set<string>(['coordinator']);
  for (const m of slicedMsgs) {
    activeInSlice.add(m.agent);
    for (const t of m.mentions) activeInSlice.add(t);
    for (const t of m.viaGroup ?? []) activeInSlice.add(t);
  }

  // Track folded past counts per team
  const pastCountByTeam = new Map<string, number>();
  const visible = roster.filter((m) => {
    const isOverseer = tierOf(m) === 'overseer';
    if (!isOverseer && !isTaskMember(m)) return false;

    const targeted = m.name === activeSender || activeDirectTargets.has(m.name) || activeGroupTargets.has(m.name);
    const isWorkingNow =
      m.presentAtStep && !m.killed && (m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval');
    const selectedNow = state.graphSelectedNode === m.name;
    const searchHit =
      Boolean(searchQ) &&
      (m.name.toLowerCase().includes(searchQ) ||
        (m.focus ?? '').toLowerCase().includes(searchQ) ||
        (teamIds.get(m.name) ?? '').toLowerCase().includes(searchQ));

    // Fold killed workers cleanly into team nebula (+N past) badges
    if (m.killed && !effectiveShowKilled && !targeted && !selectedNow && !searchHit) {
      const tid = teamIds.get(m.name) ?? '';
      if (tid) pastCountByTeam.set(tid, (pastCountByTeam.get(tid) ?? 0) + 1);
      return false;
    }

    // Hide inactive never hides actively working or approval-blocked agents
    if (state.graphHideInactive && !targeted && !isWorkingNow && !selectedNow && (m.killed || !activeInSlice.has(m.name))) {
      return false;
    }

    if (isOverseer) return true;
    return !state.graphGroupFilter || teamIds.get(m.name) === state.graphGroupFilter || targeted || selectedNow;
  });

  // Live-only signal indexes (locks, pending splits, artifact counts)
  const liveLocks = state.replayLive ? swarm.locks ?? [] : [];
  const pendingProposals = state.replayLive
    ? (swarm.proposals ?? []).filter((p) => p.status === 'pending')
    : [];
  const artifactsByWorker = new Map<string, number>();
  for (const a of swarm.artifacts ?? []) {
    artifactsByWorker.set(a.worker, (artifactsByWorker.get(a.worker) ?? 0) + 1);
  }
  const locksHeldBy = new Map<string, string[]>();
  const locksWaitBy = new Map<string, string[]>();
  for (const lk of liveLocks) {
    locksHeldBy.set(lk.holder, [...(locksHeldBy.get(lk.holder) ?? []), lk.name]);
    for (const w of lk.waiters) {
      locksWaitBy.set(w, [...(locksWaitBy.get(w) ?? []), lk.name]);
    }
  }
  const proposalsByProposer = new Map<string, string[]>();
  for (const p of pendingProposals) {
    proposalsByProposer.set(p.proposer, [...(proposalsByProposer.get(p.proposer) ?? []), p.id]);
  }

  // Render live signal pills in top-right HUD
  const sigEl = $('ng-signals');
  if (!state.replayLive || (liveLocks.length === 0 && pendingProposals.length === 0)) {
    sigEl.classList.add('hidden');
    sigEl.innerHTML = '';
    if (!state.replayLive && state.graphSelectedLock) state.graphSelectedLock = null;
  } else {
    sigEl.classList.remove('hidden');
    const sigHtml = [
      ...liveLocks.map((lk) => {
        const active = state.graphSelectedLock === lk.name;
        return `<button type="button" class="ng-btn${active ? ' is-warn' : ''}" data-graph-lock="${esc(lk.name)}" title="Held by @${esc(lk.holder)} · ${lk.waiters.length} waiting">🔒 ${esc(lk.name)}${lk.waiters.length ? ` (+${lk.waiters.length})` : ''}</button>`;
      }),
      pendingProposals.length > 0
        ? `<button type="button" class="ng-btn${state.graphPreviewSplit ? ' is-on' : ''}" data-graph-toggle-split="1" title="Preview proposed workers">⑂ ${pendingProposals.length} split${pendingProposals.length > 1 ? 's' : ''}</button>`
        : '',
    ].join('');
    if (sigEl.innerHTML !== sigHtml) sigEl.innerHTML = sigHtml;
  }

  // Build teams & node specs (supporting collapsed team cluster orbs!)
  const teams: NeuralTeamSpec[] = [];
  const teamById = new Map<string, NeuralTeamSpec>();
  const teamMembersById = new Map<string, GraphRosterMember[]>();
  const aliases = new Map<string, string>();
  const visibleActorIds = new Set<string>(['coordinator']);

  for (const g of groups) {
    const members = visible.filter((m) => isTaskMember(m) && teamIds.get(m.name) === g.id);
    const pastCnt = pastCountByTeam.get(g.id) ?? 0;
    if (members.length === 0 && pastCnt === 0) continue;
    const collapsed = state.collapsedTeams.has(g.id);
    const lead = teamLead(members, g);
    const workingCount = members.filter((m) => m.presentAtStep && !m.killed && (m.status === 'working' || m.status === 'starting')).length;
    const approvalCount = members.filter((m) => m.presentAtStep && !m.killed && m.status === 'needs_approval').length;
    const errorCount = members.filter((m) => m.presentAtStep && !m.killed && m.status === 'errored').length;
    const targetedNow = (currentMsg?.groupMentions ?? []).includes(g.id) || currentMsg?.channel === g.id;
    const allGroupMembers = roster.filter((m) => isTaskMember(m) && teamIds.get(m.name) === g.id);
    const mixSource = members.length > 0 ? members : allGroupMembers;
    const runtimeMix = teamRuntimeMix(mixSource.map(runtimeOf));

    const spec: NeuralTeamSpec = {
      id: g.id,
      label: g.label,
      description: g.description,
      color: g.color || '#c084fc',
      runtimeMix,
      leadName: lead?.name ?? g.lead ?? null,
      collapsed,
      targetedNow,
      pastCount: pastCnt,
      memberCount: members.length,
      workingCount,
      approvalCount,
      errorCount,
    };
    teams.push(spec);
    teamById.set(g.id, spec);
    teamMembersById.set(g.id, members);

    if (collapsed) {
      const orbId = '#' + g.id;
      visibleActorIds.add(orbId);
      for (const m of members) aliases.set(m.name, orbId);
    } else {
      for (const m of members) visibleActorIds.add(m.name);
    }
  }

  for (const m of visible) {
    if (tierOf(m) === 'overseer' || !teamIds.get(m.name)) {
      visibleActorIds.add(m.name);
    }
  }

  // Build edges + per-edge message map up to effectiveIdx
  interface EdgeAgg extends NeuralEdgeSpec {}
  const edgeMap = new Map<string, EdgeAgg>();
  const edgeMsgs = new Map<string, BoardMessage[]>();
  const allBroadcastCounts = new Map<string, number>();
  const channelStroke =
    currentMsg?.channel && currentMsg.channel !== 'main' ? channelColor(swarm, currentMsg.channel) : null;

  const bump = (
    fromRaw: string,
    toRaw: string,
    mode: 'direct' | 'group' | 'all',
    isCurrent: boolean,
    msg: BoardMessage,
  ) => {
    const from = aliases.get(fromRaw) ?? fromRaw;
    const to = aliases.get(toRaw) ?? toRaw;
    if (from === to) return;
    if (!visibleActorIds.has(from) || !visibleActorIds.has(to)) return;
    if (mode === 'all' && !state.expandAllEdges) return;
    const key = `${from}\0${to}`;
    let e = edgeMap.get(key);
    if (!e) {
      e = {
        key,
        from,
        to,
        count: 0,
        direct: 0,
        viaGroup: 0,
        viaAll: 0,
        activeNow: false,
        activeViaGroup: false,
        channelColor: null,
        hasReverse: false,
        hasArtifactAttachment: false,
      };
      edgeMap.set(key, e);
    }
    e.count += 1;
    if (mode === 'direct') e.direct += 1;
    else if (mode === 'group') e.viaGroup += 1;
    else e.viaAll += 1;
    if ((msg.attachments?.length ?? 0) > 0) e.hasArtifactAttachment = true;
    if (isCurrent) {
      e.activeNow = true;
      if (mode === 'group') e.activeViaGroup = true;
      if (channelStroke) e.channelColor = channelStroke;
    }
    const list = edgeMsgs.get(key) ?? [];
    if (list[list.length - 1]?.seq !== msg.seq) {
      list.push(msg);
      edgeMsgs.set(key, list);
    }
  };

  slicedMsgs.forEach((msg, idx) => {
    const isCurrent = idx === slicedMsgs.length - 1;
    const directSet = new Set(msg.mentions);
    for (const t of msg.mentions) bump(msg.agent, t, 'direct', isCurrent, msg);
    const vg = msg.viaGroup ?? [];
    for (const t of vg) {
      if (!directSet.has(t)) bump(msg.agent, t, 'group', isCurrent, msg);
    }
    if (msg.all) {
      allBroadcastCounts.set(msg.agent, (allBroadcastCounts.get(msg.agent) ?? 0) + 1);
      if (!state.expandAllEdges) return;
      if (!directSet.has('coordinator')) bump(msg.agent, 'coordinator', 'all', isCurrent, msg);
      for (const m of visible) {
        if (directSet.has(m.name) || vg.includes(m.name) || !broadcastTo(msg, m, swarm.hierarchical)) continue;
        bump(msg.agent, m.name, 'all', isCurrent, msg);
      }
    }
  });

  const edges = Array.from(edgeMap.values());
  const exchangesByNode = new Map<string, number>();
  for (const e of edges) {
    e.hasReverse = edgeMap.has(`${e.to}\0${e.from}`);
    exchangesByNode.set(e.from, (exchangesByNode.get(e.from) ?? 0) + e.count);
    exchangesByNode.set(e.to, (exchangesByNode.get(e.to) ?? 0) + e.count);
  }
  const edgeByKey = new Map(edges.map((e) => [e.key, e]));

  // Build NeuralNodeSpecs: @coordinator + collapsed team orbs + visible actors + optional split ghost nodes
  const nodes: NeuralNodeSpec[] = [
    {
      id: 'coordinator',
      name: 'coordinator',
      kind: 'actor',
      tier: 'coordinator',
      runtime: 'gemini',
      parent: null,
      teamId: '',
      teamColor: 'var(--accent)',
      status: 'working',
      model: 'Gemini',
      effort: '',
      focus: 'Swarm coordinator',
      activity: null,
      steps: 0,
      posts: slicedMsgs.filter((m) => m.agent === 'coordinator').length,
      exchanges: exchangesByNode.get('coordinator') ?? 0,
      contextUsed: 0,
      contextMax: null,
      totalTokens: 0,
      presentAtStep: true,
      killed: false,
      isActiveSender: activeSender === 'coordinator',
      isActiveTarget: activeDirectTargets.has('coordinator'),
      isActiveGroupTarget: false,
      broadcastCount: !state.expandAllEdges ? allBroadcastCounts.get('coordinator') ?? 0 : 0,
      ownedFiles: [],
      branchName: null,
      baseBranch: null,
      gateStatus: null,
      locksHeld: locksHeldBy.get('coordinator') ?? [],
      locksWaiting: locksWaitBy.get('coordinator') ?? [],
      pendingProposalIds: [],
      artifactCount: 0,
    },
  ];

  // Add collapsed team cluster orbs
  for (const tm of teams) {
    if (!tm.collapsed) continue;
    const orbId = '#' + tm.id;
    const members = teamMembersById.get(tm.id) ?? [];
    const anySender = members.some((m) => m.name === activeSender);
    const anyTarget = members.some((m) => activeDirectTargets.has(m.name) || activeGroupTargets.has(m.name));
    nodes.push({
      id: orbId,
      name: tm.id,
      kind: 'cluster',
      tier: 'sub_orchestrator',
      runtime: 'codex',
      parent: 'coordinator',
      teamId: tm.id,
      teamColor: tm.color,
      status: tm.approvalCount > 0 ? 'needs_approval' : tm.workingCount > 0 ? 'working' : tm.errorCount > 0 ? 'errored' : 'waiting',
      model: '',
      effort: '',
      focus: tm.description || tm.label,
      activity: null,
      steps: members.reduce((s, m) => s + m.steps, 0),
      posts: members.reduce((s, m) => s + m.posts, 0),
      exchanges: exchangesByNode.get(orbId) ?? 0,
      contextUsed: 0,
      contextMax: null,
      totalTokens: 0,
      presentAtStep: true,
      killed: false,
      isActiveSender: anySender,
      isActiveTarget: anyTarget || tm.targetedNow,
      isActiveGroupTarget: tm.targetedNow,
      broadcastCount: 0,
      ownedFiles: [],
      branchName: null,
      baseBranch: null,
      gateStatus: null,
      locksHeld: [],
      locksWaiting: [],
      pendingProposalIds: [],
      artifactCount: members.reduce((s, m) => s + (artifactsByWorker.get(m.name) ?? 0), 0),
      clusterMeta: {
        teamId: tm.id,
        label: tm.label,
        runtimeMix: tm.runtimeMix,
        memberCount: tm.memberCount,
        workingCount: tm.workingCount,
        pastCount: tm.pastCount,
        leadName: tm.leadName,
      },
    });
  }

  // Add individual visible actors (excluding members inside collapsed teams)
  for (const m of visible) {
    const tid = tierOf(m) === 'overseer' ? '' : teamIds.get(m.name) ?? '';
    if (tid && state.collapsedTeams.has(tid)) continue;

    const tm = tid ? teamById.get(tid) : undefined;
    const isGroupHit = activeGroupTargets.has(m.name);
    const isTarget =
      activeDirectTargets.has(m.name) ||
      isGroupHit ||
      Boolean(currentMsg && broadcastTo(currentMsg, m, swarm.hierarchical));

    // Resolve visible structural parent cleanly (ensures leads connect to @coordinator!)
    let parentId: string = 'coordinator';
    if (tierOf(m) === 'overseer') {
      parentId = 'coordinator';
    } else if (m.parent && m.parent !== m.name) {
      const resolvedParent = aliases.get(m.parent) ?? m.parent;
      if (visibleActorIds.has(resolvedParent)) parentId = resolvedParent;
    } else if (tm?.leadName && tm.leadName !== m.name && visibleActorIds.has(tm.leadName)) {
      parentId = tm.leadName;
    }

    nodes.push({
      id: m.name,
      name: m.name,
      kind: 'actor',
      tier: tierOf(m),
      runtime: runtimeOf(m),
      parent: parentId,
      teamId: tid,
      teamColor: tm?.color ?? (tierOf(m) === 'overseer' ? 'var(--violet)' : 'var(--fg-3)'),
      status: m.status,
      model: m.model,
      effort: m.effort,
      focus: m.focus,
      activity: m.activity,
      steps: m.steps,
      posts: m.posts,
      exchanges: exchangesByNode.get(m.name) ?? 0,
      contextUsed: m.contextUsed,
      contextMax: m.contextMax,
      totalTokens: m.totalTokens,
      presentAtStep: m.presentAtStep,
      killed: m.killed,
      isActiveSender: activeSender === m.name,
      isActiveTarget: isTarget,
      isActiveGroupTarget: isGroupHit,
      broadcastCount: !state.expandAllEdges ? allBroadcastCounts.get(m.name) ?? 0 : 0,
      ownedFiles: m.ownedFiles ?? [],
      branchName: m.branchName ?? null,
      baseBranch: m.baseBranch ?? null,
      gateStatus: m.gateStatus ?? (m.completionGate ? 'pending' : null),
      locksHeld: locksHeldBy.get(m.name) ?? [],
      locksWaiting: locksWaitBy.get(m.name) ?? [],
      pendingProposalIds: proposalsByProposer.get(m.name) ?? [],
      artifactCount: artifactsByWorker.get(m.name) ?? 0,
    });
  }

  // Optional live Split Proposal ghost nodes (when preview toggled OR proposing node is selected)
  if (state.replayLive && pendingProposals.length > 0) {
    for (const prop of pendingProposals) {
      if (!state.graphPreviewSplit && state.graphSelectedNode !== prop.proposer) continue;
      const proposerNode = visibleActorIds.has(prop.proposer) ? prop.proposer : aliases.get(prop.proposer) ?? 'coordinator';
      const tm = prop.group ? teamById.get(prop.group) : undefined;
      prop.slices.forEach((sl, sIdx) => {
        if (prop.continueSlice === sIdx) return;
        const ghostId = `__ghost:${prop.id}:${sl.name}`;
        const conflict = prop.conflicts.some((c) => c.includes(sl.name));
        nodes.push({
          id: ghostId,
          name: sl.name,
          kind: 'ghost',
          tier: 'worker',
          runtime: sl.runtime ?? 'codex',
          parent: proposerNode,
          teamId: prop.group ?? '',
          teamColor: tm?.color ?? 'var(--accent)',
          status: 'starting',
          model: sl.model ?? '',
          effort: sl.effort ?? '',
          focus: sl.focus,
          activity: null,
          steps: 0,
          posts: 0,
          contextUsed: 0,
          contextMax: null,
          totalTokens: 0,
          presentAtStep: true,
          killed: false,
          isActiveSender: false,
          isActiveTarget: false,
          isActiveGroupTarget: false,
          broadcastCount: 0,
          ownedFiles: sl.ownedFiles ?? [],
          branchName: null,
          baseBranch: null,
          gateStatus: null,
          locksHeld: [],
          locksWaiting: [],
          pendingProposalIds: [],
          artifactCount: 0,
          ghostMeta: {
            proposalId: prop.id,
            proposer: prop.proposer,
            ownedFiles: sl.ownedFiles ?? [],
            conflict,
          },
        });
      });
    }
  }

  // Build outer-edge Task Tabulas (1 per team workstream + 1 per solo unassigned worker with focus)
  const tasks: NeuralTaskTabulaSpec[] = [];
  for (const tm of teams) {
    const members = teamMembersById.get(tm.id) ?? [];
    if (members.length === 0) continue;
    let connectedNodeIds: string[];
    if (tm.collapsed) {
      connectedNodeIds = ['#' + tm.id];
    } else if (members.length <= 5) {
      connectedNodeIds = members.map((m) => m.name);
    } else {
      const picked = new Set<string>();
      if (tm.leadName && members.some((m) => m.name === tm.leadName)) picked.add(tm.leadName);
      for (const m of members) {
        if (!m.killed && (m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval')) {
          picked.add(m.name);
        }
      }
      const byImpact = [...members].sort(
        (a, b) =>
          (b.steps + b.posts * 2 + (exchangesByNode.get(b.name) ?? 0)) -
          (a.steps + a.posts * 2 + (exchangesByNode.get(a.name) ?? 0)),
      );
      for (const m of byImpact) {
        if (picked.size >= 4) break;
        picked.add(m.name);
      }
      connectedNodeIds = Array.from(picked);
    }

    const leadMember = tm.leadName ? members.find((m) => m.name === tm.leadName) : undefined;
    const fallbackFocus = leadMember?.focus || members.find((m) => m.focus)?.focus || '';
    const allKilled = members.every((m) => m.killed);
    const status: NeuralTaskTabulaSpec['status'] =
      tm.approvalCount > 0
        ? 'approval'
        : tm.workingCount > 0
          ? 'working'
          : tm.errorCount > 0
            ? 'error'
            : allKilled
              ? 'done'
              : 'standby';

    const ownedSet = new Set<string>();
    let stepsTotal = 0;
    let artifactCount = 0;
    let locksCount = 0;
    let gateStatus: SwarmMember['gateStatus'] = null;
    for (const m of members) {
      stepsTotal += m.steps;
      artifactCount += artifactsByWorker.get(m.name) ?? 0;
      locksCount += (locksHeldBy.get(m.name)?.length ?? 0) + (locksWaitBy.get(m.name)?.length ?? 0);
      for (const f of m.ownedFiles ?? []) ownedSet.add(f);
      const gs = m.gateStatus ?? (m.completionGate ? 'pending' : null);
      if (gs === 'pending') gateStatus = 'pending';
      else if (gs === 'passed' && !gateStatus) gateStatus = 'passed';
    }

    const taskId = `task:team:${tm.id}`;
    tasks.push({
      id: taskId,
      title: tm.label || `#${tm.id}`,
      subtitle: tm.description || fallbackFocus || `#${tm.id} workstream`,
      teamId: tm.id,
      color: tm.color,
      status,
      collapsed: state.collapsedTasks.has(taskId),
      connectedNodeIds,
      workerCount: members.length + tm.pastCount,
      workingCount: tm.workingCount,
      stepsTotal,
      artifactCount,
      locksCount,
      gateStatus,
      ownedFiles: Array.from(ownedSet),
    });
  }

  // Also add outer Task Tabulas for solo unassigned task workers (flat swarms without groups)
  for (const m of visible) {
    if (!isTaskMember(m) || teamIds.get(m.name)) continue;
    const focusText = (m.focus || '').trim();
    if (!focusText && !m.role) continue;
    const st: NeuralTaskTabulaSpec['status'] =
      m.status === 'needs_approval'
        ? 'approval'
        : m.status === 'working' || m.status === 'starting'
          ? 'working'
          : m.status === 'errored'
            ? 'error'
            : m.killed
              ? 'done'
              : 'standby';
    const soloTaskId = `task:worker:${m.name}`;
    tasks.push({
      id: soloTaskId,
      title: `@${m.name} task`,
      subtitle: focusText || m.role,
      teamId: '',
      color:
        runtimeOf(m) === 'gemini'
          ? 'var(--violet)'
          : runtimeOf(m) === 'claude'
            ? 'var(--claude)'
            : 'var(--accent)',
      status: st,
      collapsed: state.collapsedTasks.has(soloTaskId),
      connectedNodeIds: [m.name],
      workerCount: 1,
      workingCount: st === 'working' ? 1 : 0,
      stepsTotal: m.steps,
      artifactCount: artifactsByWorker.get(m.name) ?? 0,
      locksCount: (locksHeldBy.get(m.name)?.length ?? 0) + (locksWaitBy.get(m.name)?.length ?? 0),
      gateStatus: m.gateStatus ?? (m.completionGate ? 'pending' : null),
      ownedFiles: m.ownedFiles ?? [],
    });
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const input: NeuralGraphInput = {
    swarmId: swarm.id,
    isLive: state.replayLive,
    isScrubbing,
    mixedRuntime: mixed,
    showTasks: state.graphShowTasks,
    searchQuery: state.graphSearch,
    selectedNodeId: state.graphSelectedNode,
    selectedEdgeKey: state.graphSelectedEdge,
    selectedLockName: state.replayLive ? state.graphSelectedLock : null,
    selectedTaskId: state.graphShowTasks ? state.graphSelectedTask : null,
    teams,
    nodes,
    edges,
    tasks,
    locks: liveLocks,
  };

  graphCtx = {
    swarm,
    input,
    slicedMsgs,
    rosterById,
    nodeById,
    teamById,
    taskById,
    edgeByKey,
    edgeMsgs,
    teamMembersById,
  };

  // Sync Collapse all / Expand all + Tasks buttons
  const tasksBtn = $('ng-tasks');
  tasksBtn.classList.toggle('hidden', tasks.length === 0);
  tasksBtn.classList.toggle('is-on', state.graphShowTasks);
  tasksBtn.textContent = tasks.length > 0 ? `Tasks (${tasks.length})` : 'Tasks';

  const collapseAllBtn = $('ng-collapse-all');
  const namedTeamIds = teams.map((t) => t.id).filter(Boolean);
  if (namedTeamIds.length === 0) {
    collapseAllBtn.classList.add('hidden');
  } else {
    const allCollapsed = namedTeamIds.every((id) => state.collapsedTeams.has(id));
    collapseAllBtn.classList.remove('hidden');
    collapseAllBtn.textContent = allCollapsed ? 'Expand all' : 'Collapse all';
    collapseAllBtn.classList.toggle('is-on', allCollapsed);
  }

  $('ng-empty').classList.toggle('hidden', nodes.length > 0);

  // Update bottom caption & top HUD clearance BEFORE sizing/fitting the graph stage
  renderReplayCaption(swarm, currentMsg, roster);
  syncGraphHudClearance();

  const ng = ensureNeuralGraph();
  ng.setVisible(state.tab === 'graph' && !document.hidden);
  ng.resize();
  ng.setData(input);
  renderGraphDetail(graphCtx);
}

function renderReplayCaption(swarm: Swarm, currentMsg: BoardMessage | null, roster: GraphRosterMember[]): void {
  // Replay caption bar at bottom of Graph tab (fixed user-resizable height => zero scrub shift!)
  const cap = $('replay-caption');
  const resizer = $('replay-resizer');
  if (!currentMsg) {
    cap.classList.add('hidden');
    resizer.classList.add('hidden');
    if (cap.innerHTML !== '') cap.innerHTML = '';
    return;
  }
  cap.classList.remove('hidden');
  resizer.classList.remove('hidden');

  const groups = swarm.groups ?? [];
  const states = getReplayStatesForMsg(currentMsg);
  const sender = states?.[currentMsg.agent];
  const senderGrp = sender ? sender.group : swarm.members.find((m) => m.name === currentMsg.agent)?.group;
  const recips = [
    ...(currentMsg.all ? ['@all'] : []),
    ...(currentMsg.groupMentions ?? []).map((g) => `@#${g}`),
    ...currentMsg.mentions.map((x) => `@${x}`),
  ];

  let stateSummary = '';
  if (states) {
    const vals = roster.filter((m) => isTaskMember(m) && m.presentAtStep);
    const w = vals.filter((v) => v.status === 'working' || v.status === 'starting').length;
    const s = vals.filter((v) => v.status === 'waiting').length;
    const a = vals.filter((v) => v.status === 'needs_approval').length;
    const k = vals.filter((v) => v.status === 'killed').length;
    stateSummary = [
      w ? `${w} working` : null,
      s ? `${s} idle` : null,
      a ? `${a} approval${a === 1 ? '' : 's'}` : null,
      k ? `${k} killed` : null,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  const rawBody =
    currentMsg.text.length > 2400 ? `${currentMsg.text.slice(0, 2400)}…` : currentMsg.text;
  const formattedCaptionBody = formatMessageHtml(rawBody)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

  const capHtml = `
    <div class="replay-caption-head">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <span class="pill mono">#${currentMsg.seq}</span>
        <strong>@${esc(currentMsg.agent)}</strong>
        ${senderGrp ? `<span class="pill" style="border-color:${esc(groupColorOf(groups, senderGrp))};">#${esc(senderGrp)}</span>` : ''}
        ${recips.length ? `<span class="muted">→ ${esc(recips.join(' '))}</span>` : ''}
        ${stateSummary ? `<span class="pill">${esc(stateSummary)}</span>` : ''}
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        <span class="muted">${esc(fmtTime(currentMsg.time))}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-open-board-seq="${currentMsg.seq}">Board →</button>
      </div>
    </div>
    <div class="replay-caption-body">${formattedCaptionBody}</div>
  `;
  if (cap.innerHTML !== capHtml) cap.innerHTML = capHtml;
}

let contractsOpen = false;
let reportKind = '';
let reportsPage = 1;
const loadedReportTextCache = new Map<string, string>();

const TEXT_DOC_EXT_RE = /\.(?:md|markdown|txt|json|jsonl|yaml|yml|toml|csv|tsv|log|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|c|cpp|h|hpp|cs|wgsl|glsl|hlsl|html|css|scss|xml|sql|sh|bash|ps1|ini|cfg|env)$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx|txt)$/i;

function isTextDocumentArtifact(a: SwarmArtifact): boolean {
  if (a.kind === 'report' || a.kind === 'markdown') return true;
  if (a.kind === 'image' || a.kind === 'video') return false;
  if (a.mimeType && (/^text\//i.test(a.mimeType) || /json|xml|yaml|javascript|typescript/i.test(a.mimeType))) return true;
  const candidate = a.sourcePath || a.storedFilename || '';
  return TEXT_DOC_EXT_RE.test(candidate);
}

function isMarkdownArtifact(a: SwarmArtifact): boolean {
  if (a.kind === 'report' || a.kind === 'markdown') return true;
  if (a.mimeType && /markdown|text\/plain/i.test(a.mimeType)) return true;
  const candidate = a.sourcePath || a.storedFilename || '';
  return !candidate || MARKDOWN_EXT_RE.test(candidate);
}

function codeLangForArtifact(a: SwarmArtifact): string {
  const candidate = a.sourcePath || a.storedFilename || '';
  const m = /\.([a-z0-9]+)$/i.exec(candidate);
  return m ? m[1].toLowerCase() : 'text';
}

function actionButton(action: string, key: string, label: string, style = ''): string {
  return `<button type="button" class="btn btn-sm ${style}" data-report-action="${action}" data-key="${esc(key)}">${label}</button>`;
}

let lastLocksSig = '';
let lastContractsBarSig = '';

function renderLocks(locks: ResourceLockInfo[], hasSwarm: boolean): void {
  const strip = $('locks-strip');
  strip.classList.toggle('hidden', !hasSwarm);
  if (!hasSwarm) {
    lastLocksSig = '';
    return;
  }
  const sig = JSON.stringify(locks.map((l) => [l.name, l.holder, l.waiters.join(','), l.expiresAt]));
  if (lastLocksSig === sig && strip.innerHTML !== '') return;
  lastLocksSig = sig;
  const labelHtml = `<span class="locks-strip-label${locks.length ? ' is-busy' : ''}">🔒 Locks${locks.length ? ` (${locks.length})` : ''}</span>`;
  if (locks.length === 0) {
    strip.innerHTML = `${labelHtml}<span class="locks-strip-empty">None active</span>`;
    return;
  }
  strip.innerHTML =
    labelHtml +
    locks
      .map((lock) => {
        const waitersTitle = lock.waiters.length
          ? `Waiting (${lock.waiters.length}) · ${lock.waiters.map((w) => '@' + w).join(', ')}`
          : 'No one waiting';
        const expiresTitle = lock.expiresAt ? ` · Expires ${fmtTime(lock.expiresAt)}` : '';
        return `<span class="lock-chip" title="${esc(`${lock.name} held by @${lock.holder} · ${waitersTitle}${expiresTitle}`)}">
          <span class="lock-chip-name">${esc(lock.name)}</span>
          <button type="button" class="lock-chip-owner" data-inspect-worker="${esc(lock.holder)}" title="Inspect @${esc(lock.holder)}">@${esc(lock.holder)}</button>
          ${lock.waiters.length ? `<span class="lock-chip-waiters">+${lock.waiters.length}</span>` : ''}
          <button type="button" class="icon-btn" title="Force unlock ${esc(lock.name)}" aria-label="Force unlock ${esc(lock.name)}" data-report-action="unlock" data-key="${esc(lock.name)}">×</button>
        </span>`;
      })
      .join('');
}

function renderProposals(proposals: SplitProposal[]): void {
  const strip = $('proposals-strip');
  const pending = proposals.filter(p => p.status === 'pending');
  strip.classList.toggle('hidden', !pending.length);
  strip.innerHTML = pending.map(p => `<article class="report-card">
    <div class="report-row"><strong>Split proposed by @${esc(p.proposer)}</strong>
      ${p.conflicts.length ? `<span class="pill pill-warn" title="${esc(p.conflicts.join('\n'))}">overlap</span>` : '<span class="pill pill-ok">no overlap</span>'}
    </div>
    <div>${esc(p.rationale)}</div>
    ${p.slices.map(s => `<div><strong>${esc(s.name)}</strong> · ${esc(s.focus)} <code>${esc(s.ownedFiles.join(', '))}</code></div>`).join('')}
    ${p.budgetWarning ? `<div class="budget-warning">${esc(p.budgetWarning)}</div>` : ''}
    <div class="report-row">${actionButton('approve_split', p.id, 'Approve &amp; Spawn', 'btn-primary')}
      ${actionButton('reject_split', p.id, 'Reject')}</div>
  </article>`).join('');
}

const CONTRACT_DOC_SVG =
  '<svg class="contract-hdr-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M9.5 2.5V6H13"/><path d="M5.5 9h5M5.5 11.5h3.5"/></svg>';

function renderContractsBar(contracts: PinnedContract[]): void {
  const bar = $('contracts-bar');
  bar.classList.remove('hidden');
  const sig = JSON.stringify([contractsOpen, contracts.map((c) => [c.id, c.title, c.version, c.updatedBy, c.updatedAt, (c.tags ?? []).join(',')])]);
  if (lastContractsBarSig === sig && bar.innerHTML !== '') return;
  lastContractsBarSig = sig;
  const listHtml =
    contractsOpen && contracts.length > 0
      ? `<div class="contracts-list" role="list">
          ${contracts
            .map(
              (c) => `<div class="contract-hdr-row" role="listitem">
                <button type="button" class="contract-hdr-main" data-report-action="open-contract" data-key="${esc(c.id)}" title="${esc(c.title)}">
                  ${CONTRACT_DOC_SVG}
                  <span class="contract-hdr-title">${esc(c.title)}</span>
                  <span class="contract-hdr-meta">
                    <span class="pill pill-accent mono">v${c.version}</span>
                    ${c.updatedBy ? `<span class="mono">@${esc(c.updatedBy)}</span>` : ''}
                  </span>
                </button>
                <div class="contract-hdr-actions">
                  ${actionButton('copy-contract', c.id, 'Copy', 'btn-ghost')}
                  ${actionButton('unpin_contract', c.id, 'Unpin', 'btn-ghost')}
                </div>
              </div>`,
            )
            .join('')}
        </div>`
      : contractsOpen
        ? `<div class="muted text-sm" style="padding:2px 4px;">No pinned contracts.</div>`
        : '';
  bar.innerHTML = `<div class="report-row">
    <button type="button" class="btn btn-sm btn-ghost" aria-expanded="${contractsOpen}" data-report-action="toggle">${contractsOpen ? '▾' : '▸'} Pinned contracts (${contracts.length})</button>
    ${actionButton('pin', '', '+ Pin')}
  </div>${listHtml}`;
}

function openContractModal(initialContract: PinnedContract, allContracts: PinnedContract[]): void {
  let contracts = allContracts.length > 0 ? allContracts : [initialContract];
  let idx = Math.max(0, contracts.findIndex((c) => c.id === initialContract.id));
  let mode: 'rendered' | 'raw' = 'rendered';

  const renderContractBody = (c: PinnedContract): string =>
    mode === 'raw' ? `<pre class="doc-raw-pre">${esc(c.content)}</pre>` : renderChatMarkdown(c.content);

  const renderModal = () => {
    const current = contracts[idx] ?? initialContract;
    const tagsHtml = (current.tags ?? []).map((t) => `<span class="pill">#${esc(t)}</span>`).join('');
    const pagerHtml =
      contracts.length > 1
        ? `<div class="doc-pager" role="group" aria-label="Switch pinned contract">
            <button type="button" class="btn btn-sm btn-ghost" data-contract-step="-1" ${idx <= 0 ? 'disabled' : ''} title="Previous contract">‹</button>
            <span class="doc-pager-pos">${idx + 1} / ${contracts.length}</span>
            <button type="button" class="btn btn-sm btn-ghost" data-contract-step="1" ${idx >= contracts.length - 1 ? 'disabled' : ''} title="Next contract">›</button>
          </div>`
        : '';

    openModal(
      current.title,
      `<div class="doc-viewer">
        <div class="doc-meta-bar">
          <div class="report-row">
            <span class="pill pill-accent">Contract</span>
            <span class="pill mono">v${current.version}</span>
            <span class="pill mono">${esc(current.id)}</span>
            ${tagsHtml}
            ${current.updatedBy ? `<span class="muted">@${esc(current.updatedBy)}</span>` : ''}
            ${current.updatedAt ? `<time class="muted" title="${esc(current.updatedAt)}">${fmtTime(current.updatedAt)}</time>` : ''}
          </div>
          <div class="doc-toolbar">
            ${pagerHtml}
            <div class="doc-mode-toggle" role="group" aria-label="Contract view mode">
              <button type="button" class="btn btn-sm${mode === 'rendered' ? ' btn-primary' : ' btn-ghost'}" data-doc-mode="rendered">Rendered</button>
              <button type="button" class="btn btn-sm${mode === 'raw' ? ' btn-primary' : ' btn-ghost'}" data-doc-mode="raw">Raw</button>
            </div>
            <button type="button" class="btn btn-sm" data-doc-copy="1">Copy</button>
            ${actionButton('unpin_contract', current.id, 'Unpin')}
          </div>
        </div>
        <div id="doc-content" class="doc-content ic-md">${renderContractBody(current)}</div>
      </div>`,
    );

    const modalBody = $('modal-body');
    modalBody.querySelectorAll<HTMLButtonElement>('[data-doc-mode]').forEach((btn) => {
      btn.onclick = () => {
        const nextMode = btn.dataset.docMode === 'raw' ? 'raw' : 'rendered';
        if (mode === nextMode) return;
        mode = nextMode;
        modalBody.querySelectorAll<HTMLButtonElement>('[data-doc-mode]').forEach((b) => {
          const active = b.dataset.docMode === mode;
          b.classList.toggle('btn-primary', active);
          b.classList.toggle('btn-ghost', !active);
        });
        const contentEl = document.getElementById('doc-content');
        if (contentEl) contentEl.innerHTML = renderContractBody(current);
      };
    });

    modalBody.querySelectorAll<HTMLButtonElement>('[data-contract-step]').forEach((btn) => {
      btn.onclick = () => {
        const delta = Number(btn.dataset.contractStep || 0);
        const next = idx + delta;
        if (next < 0 || next >= contracts.length) return;
        idx = next;
        renderModal();
      };
    });

    const copyBtn = modalBody.querySelector<HTMLButtonElement>('[data-doc-copy]');
    if (copyBtn) {
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(current.content);
          showToast('Contract copied');
        } catch {
          showToast('Copy failed');
        }
      };
    }
  };

  renderModal();
}

function artifactUrl(id: string, thumb = false): string {
  const qs = new URLSearchParams({ swarmId: state.snapshot?.swarm?.id ?? '', id });
  if (thumb) qs.set('thumb', '1');
  return '/api/artifact-file?' + qs.toString();
}

const artifactImageBlobCache = new Map<string, string>();
const artifactImageInFlight = new Map<string, Promise<string | null>>();
const artifactImageQueue: Array<() => void> = [];
let activeArtifactImageFetches = 0;
const artifactTextQueue: Array<() => void> = [];
let activeArtifactTextFetches = 0;
const artifactVideoBlobCache = new Map<string, string>();
let activeVideoLoadToken = 0;
let mediaGeneration = 0;

function clearArtifactMediaCaches(): void {
  mediaGeneration += 1;
  activeVideoLoadToken += 1;
  for (const url of artifactImageBlobCache.values()) URL.revokeObjectURL(url);
  artifactImageBlobCache.clear();
  for (const url of artifactVideoBlobCache.values()) URL.revokeObjectURL(url);
  artifactVideoBlobCache.clear();
  artifactImageInFlight.clear();
}

function releaseVideos(root: ParentNode | null | undefined): void {
  activeVideoLoadToken += 1;
  if (!root) return;
  root.querySelectorAll('video').forEach((video) => {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // Ignore detached media errors
    }
  });
}

function runBoundedTask<T>(
  queue: Array<() => void>,
  getActive: () => number,
  setActive: (n: number) => void,
  limit: number,
  task: () => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      setActive(getActive() + 1);
      task()
        .then(resolve, reject)
        .finally(() => {
          setActive(Math.max(0, getActive() - 1));
          const next = queue.shift();
          if (next) next();
        });
    };
    if (getActive() < limit) start();
    else queue.push(start);
  });
}

function fetchArtifactBlobUrl(url: string): Promise<string | null> {
  const cached = artifactImageBlobCache.get(url);
  if (cached) {
    artifactImageBlobCache.delete(url);
    artifactImageBlobCache.set(url, cached);
    return Promise.resolve(cached);
  }
  const existing = artifactImageInFlight.get(url);
  if (existing) return existing;
  const gen = mediaGeneration;
  const job = runBoundedTask(
    artifactImageQueue,
    () => activeArtifactImageFetches,
    (n) => { activeArtifactImageFetches = n; },
    MAX_CONCURRENT_ARTIFACT_IMAGES,
    async () => {
      try {
        const res = await sidecarFetch(url, { method: 'GET' }, MEDIA_TIMEOUT_MS);
        if (!res.ok) return null;
        const blob = await res.blob();
        if (gen !== mediaGeneration) return null;
        const objectUrl = URL.createObjectURL(blob);
        if (artifactImageBlobCache.size >= MAX_CACHED_IMAGE_BLOBS) {
          const oldest = artifactImageBlobCache.entries().next().value;
          if (oldest) {
            artifactImageBlobCache.delete(oldest[0]);
            URL.revokeObjectURL(oldest[1]);
          }
        }
        artifactImageBlobCache.set(url, objectUrl);
        return objectUrl;
      } catch {
        return null;
      }
    },
  ).finally(() => {
    artifactImageInFlight.delete(url);
  });
  artifactImageInFlight.set(url, job);
  return job;
}

function loadArtifactImageInto(img: HTMLImageElement, url: string): void {
  const cached = artifactImageBlobCache.get(url);
  if (cached) {
    img.src = cached;
    img.classList.add('is-loaded');
    return;
  }
  img.dataset.artifactSrc = url;
  void fetchArtifactBlobUrl(url).then((objectUrl) => {
    if (!img.isConnected || img.dataset.artifactSrc !== url) return;
    if (objectUrl) {
      img.src = objectUrl;
      img.classList.add('is-loaded');
    }
  });
}

const artifactImageObserver: IntersectionObserver | null =
  typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver(
        (entries, obs) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const img = entry.target as HTMLImageElement;
            obs.unobserve(img);
            const url = img.dataset.artifactSrc;
            if (url) loadArtifactImageInto(img, url);
          }
        },
        { rootMargin: '180px' },
      )
    : null;

function hydrateArtifactImages(root: ParentNode): void {
  root.querySelectorAll<HTMLImageElement>('img[data-artifact-src]').forEach((img) => {
    const url = img.dataset.artifactSrc;
    if (!url || img.getAttribute('src')) return;
    const cached = artifactImageBlobCache.get(url);
    if (cached) {
      img.src = cached;
      img.classList.add('is-loaded');
      return;
    }
    if (artifactImageObserver) {
      artifactImageObserver.observe(img);
    } else {
      loadArtifactImageInto(img, url);
    }
  });
}

function parseContentRangeTotal(header: string | null): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total) || total <= 0) {
    return null;
  }
  return { start, end, total };
}

function renderVideoTooLargeNotice(
  container: ParentNode,
  sizeBytes: number,
  artifactId: string,
  sourcePath?: string | null,
): void {
  const wrap = container.querySelector<HTMLElement>('.video-player-wrap');
  if (!wrap) return;
  const limitLabel = fmtMediaBytes(MAX_INLINE_VIDEO_PREVIEW_BYTES);
  const sizeLabel = fmtMediaBytes(sizeBytes);
  wrap.innerHTML = `<div class="video-too-large">
    <strong>Video too large to preview (${esc(sizeLabel)})</strong>
    <p class="muted text-sm">You can preview videos up to ${esc(limitLabel)}.</p>
    <div class="video-too-large-actions">
      ${sourcePath ? `<button type="button" class="btn btn-primary btn-sm" data-open-file="${esc(sourcePath)}">Open in editor</button>` : ''}
      ${sourcePath ? actionButton('copy', artifactId, 'Copy path', 'btn btn-sm') : ''}
    </div>
  </div>`;
}

async function loadVideoIntoElement(
  container: ParentNode,
  video: HTMLVideoElement,
  url: string,
  artifact?: SwarmArtifact,
): Promise<void> {
  const statusEl = container.querySelector<HTMLElement>('.video-loading');
  if (artifact?.sizeBytes && artifact.sizeBytes > MAX_INLINE_VIDEO_PREVIEW_BYTES) {
    renderVideoTooLargeNotice(container, artifact.sizeBytes, artifact.id, artifact.sourcePath);
    return;
  }
  const cached = artifactVideoBlobCache.get(url);
  if (cached) {
    artifactVideoBlobCache.delete(url);
    artifactVideoBlobCache.set(url, cached);
    video.src = cached;
    video.classList.remove('hidden');
    statusEl?.classList.add('hidden');
    return;
  }
  const loadToken = ++activeVideoLoadToken;
  const gen = mediaGeneration;
  const isStillWanted = () => video.isConnected && gen === mediaGeneration && loadToken === activeVideoLoadToken;
  try {
    // Always fetch sequentially in bounded 1 MiB Range chunks, reading EVERY chunk cleanly to EOF
    // (never abort mid-body and never assign video.src directly to /api/artifact-file).
    const chunks: ArrayBuffer[] = [];
    let offset = 0;
    let totalSize: number | null = artifact?.sizeBytes && artifact.sizeBytes > 0 ? artifact.sizeBytes : null;
    let mimeType = 'video/mp4';

    while (true) {
      if (!isStillWanted()) return;
      const chunkEnd = totalSize !== null
        ? Math.min(totalSize - 1, offset + VIDEO_CHUNK_BYTES - 1)
        : offset + VIDEO_CHUNK_BYTES - 1;
      const rangeSpec = `bytes=${offset}-${chunkEnd}`;
      const sep = url.includes('?') ? '&' : '?';
      const chunkUrl = `${url}${sep}range=${encodeURIComponent(rangeSpec)}`;
      const res = await sidecarFetch(
        chunkUrl,
        { method: 'GET', headers: { Range: rangeSpec } },
        MEDIA_TIMEOUT_MS,
      );
      if (res.status === 413) {
        const hdrSize = Number(res.headers.get('x-artifact-size') || '0');
        await res.text().catch(() => '');
        if (!isStillWanted()) return;
        renderVideoTooLargeNotice(
          container,
          hdrSize > 0 ? hdrSize : MAX_INLINE_VIDEO_PREVIEW_BYTES + 1,
          artifact?.id || '',
          artifact?.sourcePath,
        );
        return;
      }
      if (!res.ok && res.status !== 206) {
        await res.arrayBuffer().catch(() => {});
        throw new Error(`HTTP ${res.status}`);
      }
      const ct = res.headers.get('content-type');
      if (ct && ct.startsWith('video/')) mimeType = ct.split(';')[0].trim();
      const rangeInfo = parseContentRangeTotal(res.headers.get('content-range'));
      // Drain this small chunk completely to EOF before checking cancellation or limits.
      const buf = await res.arrayBuffer();
      if (!isStillWanted()) return;
      if (rangeInfo) {
        totalSize = rangeInfo.total;
      } else if (res.status === 200) {
        totalSize = offset + buf.byteLength;
      }
      if (totalSize !== null && totalSize > MAX_INLINE_VIDEO_PREVIEW_BYTES) {
        renderVideoTooLargeNotice(container, totalSize, artifact?.id || '', artifact?.sourcePath);
        return;
      }
      if (buf.byteLength === 0) break;
      chunks.push(buf);
      offset += buf.byteLength;
      if (statusEl && totalSize) {
        const pct = Math.min(100, Math.round((offset / totalSize) * 100));
        statusEl.textContent = `Loading video… ${fmtMediaBytes(offset)} / ${fmtMediaBytes(totalSize)} (${pct}%)`;
      }
      if (totalSize !== null && offset >= totalSize) break;
      if (res.status === 200 || offset > MAX_INLINE_VIDEO_PREVIEW_BYTES) break;
    }

    if (!isStillWanted()) return;
    if (offset > MAX_INLINE_VIDEO_PREVIEW_BYTES) {
      renderVideoTooLargeNotice(container, offset, artifact?.id || '', artifact?.sourcePath);
      return;
    }
    const blob = new Blob(chunks, { type: mimeType });
    const objectUrl = URL.createObjectURL(blob);
    if (artifactVideoBlobCache.size >= MAX_CACHED_VIDEO_BLOBS) {
      const oldest = artifactVideoBlobCache.entries().next().value;
      if (oldest) {
        artifactVideoBlobCache.delete(oldest[0]);
        URL.revokeObjectURL(oldest[1]);
      }
    }
    artifactVideoBlobCache.set(url, objectUrl);
    video.src = objectUrl;
    video.classList.remove('hidden');
    statusEl?.classList.add('hidden');
  } catch (err) {
    if (!isStillWanted()) return;
    if (statusEl) {
      statusEl.textContent = `Video unavailable (${(err as Error).message || 'load failed'})`;
      statusEl.classList.remove('hidden');
    }
  }
}

function renderAttachment(item: BoardAttachment): string {
  const id = item.artifactId || (item.path && state.snapshot?.swarm?.artifacts?.find(a => a.sourcePath === item.path)?.id) || item.id;
  const title = esc(item.caption || item.title || item.path || item.kind);
  if (!id && item.path) return actionButton('open-file', item.path, title, 'attachment');
  if (!id) return `<span class="pill">${title}</span>`;
  const thumb = item.kind === 'image' ? `<img class="lazy-artifact-img" data-artifact-src="${artifactUrl(id, true)}" alt="">` : '';
  return actionButton('expand', id, thumb + title, 'attachment');
}

function formattedReport(text: string, copyButtons = false): string {
  if (!text.trim()) return '';
  return renderChatMarkdown(text, { seqAttr: 'data-jump-seq', copyButtons });
}

function renderDocumentContent(content: string, a: SwarmArtifact, mode: 'rendered' | 'raw'): string {
  if (!content.trim()) return '<p class="muted">No text to display.</p>';
  if (mode === 'raw') {
    return `<pre class="doc-raw-pre"><code>${esc(content)}</code></pre>`;
  }
  if (!isMarkdownArtifact(a)) {
    const lang = codeLangForArtifact(a);
    return renderChatMarkdown(`\`\`\`${lang}\n${content}\n\`\`\``, { seqAttr: 'data-jump-seq', copyButtons: true });
  }
  return renderChatMarkdown(content, { seqAttr: 'data-jump-seq', copyButtons: true });
}

function versionsFor(a: SwarmArtifact): SwarmArtifact[] {
  if (!a.tag) return [a];
  return (state.snapshot?.swarm?.artifacts ?? []).filter(v => v.tag === a.tag).sort((x, y) => x.version - y.version);
}

function metrics(after: SwarmArtifact, before?: SwarmArtifact): string {
  return Object.entries(after.metrics ?? {}).map(([key, value]) => {
    const old = before?.metrics?.[key];
    const delta = typeof old === 'number' && typeof value === 'number' && old !== 0
      ? Math.round((value - old) / Math.abs(old) * 100) : null;
    return `<span class="pill mono">${esc(key)}: ${old !== undefined ? esc(String(old)) + ' → ' : ''}${esc(String(value))}${delta === null ? '' : ` (${delta > 0 ? '+' : ''}${delta}%)`}</span>`;
  }).join('');
}

function mediaPreview(a: SwarmArtifact, expanded = false): string {
  if (a.kind === 'image') {
    const url = artifactUrl(a.id, !expanded);
    const img = `<img class="lazy-artifact-img" data-artifact-src="${url}" alt="${esc(a.title)}">`;
    return expanded ? `<div class="lightbox">${img}</div>` : actionButton('expand', a.id, img, 'zoom-preview');
  }
  if (a.kind === 'video') {
    const sizeLabel = fmtMediaBytes(a.sizeBytes);
    const tooLarge = Boolean(a.sizeBytes && a.sizeBytes > MAX_INLINE_VIDEO_PREVIEW_BYTES);
    if (!expanded) {
      const fileHint = a.storedFilename || a.sourcePath?.split(/[\\/]/).pop() || 'MP4 video';
      const metaText = [fileHint, sizeLabel, tooLarge ? `Over the ${fmtMediaBytes(MAX_INLINE_VIDEO_PREVIEW_BYTES)} preview limit` : ''].filter(Boolean).join(' · ');
      return `<button type="button" class="video-card-placeholder${tooLarge ? ' is-external' : ''}" data-report-action="expand" data-key="${esc(a.id)}">
        <span class="video-play-icon" aria-hidden="true">${tooLarge ? '↗' : '▶'}</span>
        <span class="video-placeholder-meta"><strong>${tooLarge ? 'View video details' : 'Play video'}</strong><span class="muted mono" title="${esc(metaText)}">${esc(metaText)}</span></span>
      </button>`;
    }
    if (tooLarge) {
      const limitLabel = fmtMediaBytes(MAX_INLINE_VIDEO_PREVIEW_BYTES);
      return `<div class="video-player-wrap"><div class="video-too-large">
        <strong>Video too large to preview (${esc(sizeLabel)})</strong>
        <p class="muted text-sm">You can preview videos up to ${esc(limitLabel)}.</p>
        <div class="video-too-large-actions">
          ${a.sourcePath ? `<button type="button" class="btn btn-primary btn-sm" data-open-file="${esc(a.sourcePath)}">Open in editor</button>` : ''}
          ${a.sourcePath ? actionButton('copy', a.id, 'Copy path', 'btn btn-sm') : ''}
        </div>
      </div></div>`;
    }
    const url = artifactUrl(a.id, false);
    return `<div class="video-player-wrap"><div class="video-loading muted text-sm">Loading video${sizeLabel ? ` (${esc(sizeLabel)})` : ''}…</div><video controls preload="none" playsinline data-video-url="${url}" class="hidden"></video></div>`;
  }
  return '';
}

function renderCard(card: HTMLElement, a: SwarmArtifact): void {
  const versions = versionsFor(a);
  const compare = a.kind === 'image' && (a.compareTo || versions.filter(v => v.kind === 'image').length > 1);
  const canReadDoc = isTextDocumentArtifact(a);
  const canOpenRaw = Boolean(a.sourcePath || a.storedFilename || a.kind === 'video' || a.summary);
  card.innerHTML = `<div class="report-row"><button type="button" class="report-title-btn" data-report-action="expand" data-key="${esc(a.id)}"><strong>${esc(a.title)}</strong></button><span class="pill pill-accent">${esc(a.kind)}</span>
      ${a.flagged ? '<span class="pill pill-warn">Flagged</span>' : ''}
      ${a.tag ? `<span class="pill">#${esc(a.tag)}</span>` : ''}</div>
    <div class="report-row muted">@${esc(a.worker)} ${a.group ? `<span class="pill">#${esc(a.group)}</span>` : ''}
      <time title="${esc(a.createdAt)}">${fmtTime(a.createdAt)}</time></div>
    ${a.tag ? `<div class="report-row">${versions.map(v => actionButton('version', v.id, 'v' + v.version, v.id === a.id ? 'btn-primary' : '')).join('')}</div>` : ''}
    ${mediaPreview(a)}
    <div class="report-row">${metrics(a)}</div>
    <div class="report-text ic-md preview">${formattedReport(a.summary || '', false)}</div>
    <div class="report-row">
      ${compare ? actionButton('compare', a.id, 'Compare', 'btn-primary') : ''}
      ${canReadDoc ? actionButton('expand', a.id, 'Expand') : ''}
      ${actionButton('flag', a.id, 'Flag')}
      ${a.sourcePath ? actionButton('copy', a.id, 'Copy path') : ''}
      ${canOpenRaw ? actionButton('open-raw', a.id, 'Open raw') : ''}
    </div>`;
  hydrateArtifactImages(card);
  loadReportBody(card, a);
}

async function fetchArtifactText(a: SwarmArtifact): Promise<string | null> {
  if (!(a.sourcePath || a.storedFilename)) return a.summary || '';
  const cached = loadedReportTextCache.get(a.id);
  if (cached !== undefined) return cached;
  return runBoundedTask(
    artifactTextQueue,
    () => activeArtifactTextFetches,
    (n) => { activeArtifactTextFetches = n; },
    MAX_CONCURRENT_ARTIFACT_TEXT,
    async () => {
      const hit = loadedReportTextCache.get(a.id);
      if (hit !== undefined) return hit;
      try {
        const res = await sidecarFetch(artifactUrl(a.id), { method: 'GET' }, API_TIMEOUT_MS);
        if (!res.ok) return null;
        const content = await res.text();
        const resolved = content || a.summary || '';
        if (loadedReportTextCache.size >= 100) {
          const oldest = loadedReportTextCache.keys().next().value;
          if (oldest !== undefined) loadedReportTextCache.delete(oldest);
        }
        loadedReportTextCache.set(a.id, resolved);
        return resolved;
      } catch {
        return null;
      }
    },
  );
}

function loadReportBody(container: HTMLElement, a: SwarmArtifact): void {
  if (!isTextDocumentArtifact(a) || !(a.sourcePath || a.storedFilename)) return;
  const body = container.querySelector<HTMLElement>('.report-text');
  if (!body) return;
  if (body.classList.contains('preview') && a.summary) return;
  void fetchArtifactText(a).then((content) => {
    if (!body.isConnected) return;
    if (content === null) {
      body.innerHTML = `${formattedReport(a.summary || '', false)}<p class="muted text-sm" style="margin-top:8px;">Report file unavailable.</p>`;
      return;
    }
    body.innerHTML = renderDocumentContent(content, a, 'rendered');
  });
}

function buildReportPageNumbers(current: number, total: number): Array<number | 'ellipsis'> {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages: Array<number | 'ellipsis'> = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push('ellipsis');
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < total - 1) pages.push('ellipsis');
  pages.push(total);
  return pages;
}

function reportFilter(id: string, label: string, values: string[]): string {
  const select = $<HTMLSelectElement>(id);
  const previous = select.value;
  const options = [`<option value="">${label}</option>`, ...[...new Set(values)].sort().map(v => `<option value="${esc(v)}">${esc(v)}</option>`)].join('');
  if (select.innerHTML !== options) {
    select.innerHTML = options;
    select.value = values.includes(previous) ? previous : '';
  }
  return select.value;
}

let lastReports = '';
function renderReports(): void {
  const all = state.snapshot?.swarm?.artifacts ?? [];
  const tag = reportFilter('report-tag', 'All tags', all.flatMap(a => a.tag ? [a.tag] : []));
  const worker = reportFilter('report-worker', 'All workers', all.map(a => a.worker));
  const latest = $<HTMLInputElement>('report-latest').checked;
  const grid = $('reports-grid');
  const pager = $('reports-pagination');

  const seen = new Set<string>();
  const visible = all.filter(a => (!tag || a.tag === tag) && (!worker || a.worker === worker)
    && (!reportKind || a.kind === reportKind || (reportKind === 'report' && a.kind === 'markdown')))
    .sort((x, y) => y.version - x.version).filter(a => {
      if (!latest || !a.tag) return true;
      if (seen.has(a.tag)) return false;
      seen.add(a.tag);
      return true;
    }).sort((x, y) => y.createdAt.localeCompare(x.createdAt));

  const totalPages = Math.max(1, Math.ceil(visible.length / REPORTS_PAGE_SIZE));
  if (reportsPage > totalPages) reportsPage = totalPages;
  if (reportsPage < 1) reportsPage = 1;

  // Keep playback and manual version choices intact during unrelated snapshot updates.
  const pageStart = (reportsPage - 1) * REPORTS_PAGE_SIZE;
  const pageItems = visible.slice(pageStart, pageStart + REPORTS_PAGE_SIZE);
  const signature = JSON.stringify([
    visible.length,
    reportsPage,
    reportKind,
    tag,
    worker,
    latest,
    pageItems.map((a) => [a.id, a.version, a.flagged, a.flagNote, a.title, a.summary?.length ?? 0]),
  ]);
  if (grid.childElementCount && signature === lastReports) return;
  lastReports = signature;

  $('view-reports').querySelectorAll<HTMLButtonElement>('[data-kind]').forEach(btn =>
    btn.setAttribute('aria-pressed', String(btn.dataset.kind === reportKind)));
  releaseVideos(grid);
  grid.replaceChildren();
  if (!pageItems.length) {
    grid.innerHTML = `<p class="muted">${all.length ? 'No matching reports.' : 'No reports yet.'}</p>`;
    pager.classList.add('hidden');
    pager.innerHTML = '';
    return;
  }
  for (const a of pageItems) {
    const card = document.createElement('article');
    card.className = 'report-card';
    grid.append(card);
    renderCard(card, a);
  }

  if (totalPages > 1) {
    const fromIdx = pageStart + 1;
    const toIdx = pageStart + pageItems.length;
    const pageButtons = buildReportPageNumbers(reportsPage, totalPages)
      .map((item) =>
        item === 'ellipsis'
          ? '<span class="muted reports-page-ellipsis">…</span>'
          : `<button type="button" class="btn btn-sm${item === reportsPage ? ' btn-primary' : ' btn-ghost'}" data-reports-page="${item}" aria-current="${item === reportsPage ? 'page' : 'false'}">${item}</button>`,
      )
      .join('');
    pager.innerHTML = `
      <span class="muted mono reports-page-info">Showing ${fromIdx}–${toIdx} of ${visible.length} · Page ${reportsPage} / ${totalPages}</span>
      <div class="reports-page-controls">
        <button type="button" class="btn btn-sm btn-ghost" data-reports-page="${reportsPage - 1}"${reportsPage <= 1 ? ' disabled' : ''}>← Prev</button>
        ${pageButtons}
        <button type="button" class="btn btn-sm btn-ghost" data-reports-page="${reportsPage + 1}"${reportsPage >= totalPages ? ' disabled' : ''}>Next →</button>
      </div>`;
    pager.classList.remove('hidden');
  } else {
    pager.classList.add('hidden');
    pager.innerHTML = '';
  }
}

function openReportModal(initialArtifact: SwarmArtifact, initialMode: 'rendered' | 'raw' = 'rendered'): void {
  let current = initialArtifact;
  let mode: 'rendered' | 'raw' = initialMode;
  let activeContent = current.summary || '';

  const renderModal = () => {
    const versions = versionsFor(current);
    const canText = isTextDocumentArtifact(current);
    const hasFile = Boolean(current.sourcePath || current.storedFilename);
    const metricsHtml = metrics(current);
    const versionPills =
      current.tag && versions.length > 1
        ? `<div class="doc-versions">${versions
            .map(
              (v) =>
                `<button type="button" class="btn btn-sm${v.id === current.id ? ' btn-primary' : ' btn-ghost'}" data-doc-version="${esc(v.id)}">v${v.version}</button>`,
            )
            .join('')}</div>`
        : '';

    openModal(
      current.title,
      `<div class="doc-viewer">
        <div class="doc-meta-bar">
          <div class="report-row">
            <span class="pill pill-accent">${esc(current.kind)}</span>
            ${current.tag ? `<span class="pill">#${esc(current.tag)} v${current.version}</span>` : ''}
            ${current.flagged ? '<span class="pill pill-warn">Flagged</span>' : ''}
            <span class="muted">@${esc(current.worker)}${current.group ? ` · #${esc(current.group)}` : ''}</span>
            <time class="muted" title="${esc(current.createdAt)}">${fmtTime(current.createdAt)}</time>
          </div>
          <div class="doc-toolbar">
            ${versionPills}
            ${
              canText
                ? `<div class="doc-mode-toggle" role="group" aria-label="Document view mode">
                    <button type="button" class="btn btn-sm${mode === 'rendered' ? ' btn-primary' : ' btn-ghost'}" data-doc-mode="rendered">Rendered</button>
                    <button type="button" class="btn btn-sm${mode === 'raw' ? ' btn-primary' : ' btn-ghost'}" data-doc-mode="raw">Raw</button>
                  </div>`
                : ''
            }
            ${canText ? '<button type="button" class="btn btn-sm" data-doc-copy="1">Copy</button>' : ''}
            ${current.sourcePath ? `<button type="button" class="btn btn-sm" data-open-file="${esc(current.sourcePath)}" title="${esc(current.sourcePath)}">Open in editor</button>` : ''}
            ${actionButton('flag', current.id, 'Flag')}
          </div>
        </div>
        ${metricsHtml ? `<div class="report-row doc-metrics">${metricsHtml}</div>` : ''}
        ${current.sourcePath ? `<div class="doc-path mono muted" title="${esc(current.sourcePath)}">${esc(current.sourcePath)}</div>` : ''}
        ${mediaPreview(current, true)}
        ${
          canText
            ? `<div id="doc-content" class="doc-content ic-md">${
                hasFile
                  ? '<div class="muted text-sm" style="padding:12px 0;">Loading document…</div>'
                  : renderDocumentContent(activeContent, current, mode)
              }</div>`
            : current.summary
              ? `<div class="doc-content ic-md">${formattedReport(current.summary, true)}</div>`
              : ''
        }
      </div>`,
    );

    const img = document.querySelector<HTMLImageElement>('.lightbox img');
    if (img) {
      const fullUrl = img.dataset.artifactSrc;
      if (fullUrl) loadArtifactImageInto(img, fullUrl);
      img.onclick = () => img.classList.toggle('actual-size');
    }

    const modalBody = $('modal-body');
    const modalVideo = modalBody.querySelector<HTMLVideoElement>('video[data-video-url]');
    if (modalVideo?.dataset.videoUrl) {
      void loadVideoIntoElement(modalBody, modalVideo, modalVideo.dataset.videoUrl, current);
    }
    modalBody.querySelectorAll<HTMLButtonElement>('[data-doc-mode]').forEach((btn) => {
      btn.onclick = () => {
        const nextMode = btn.dataset.docMode === 'raw' ? 'raw' : 'rendered';
        if (mode === nextMode) return;
        mode = nextMode;
        modalBody.querySelectorAll<HTMLButtonElement>('[data-doc-mode]').forEach((b) => {
          const active = b.dataset.docMode === mode;
          b.classList.toggle('btn-primary', active);
          b.classList.toggle('btn-ghost', !active);
        });
        const contentEl = document.getElementById('doc-content');
        if (contentEl) contentEl.innerHTML = renderDocumentContent(activeContent, current, mode);
      };
    });

    modalBody.querySelectorAll<HTMLButtonElement>('[data-doc-version]').forEach((btn) => {
      btn.onclick = () => {
        const next = versions.find((v) => v.id === btn.dataset.docVersion);
        if (!next || next.id === current.id) return;
        current = next;
        activeContent = current.summary || '';
        renderModal();
      };
    });

    const copyBtn = modalBody.querySelector<HTMLButtonElement>('[data-doc-copy]');
    if (copyBtn) {
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(activeContent);
          showToast('Document copied');
        } catch {
          showToast('Copy failed');
        }
      };
    }

    if (canText && hasFile) {
      const targetId = current.id;
      void fetchArtifactText(current).then((text) => {
        if (current.id !== targetId) return;
        const contentEl = document.getElementById('doc-content');
        if (!contentEl) return;
        if (text === null) {
          activeContent = current.summary || '';
          contentEl.innerHTML =
            renderDocumentContent(activeContent, current, mode) +
            '<p class="muted text-sm" style="margin-top:10px;">Report file unavailable. Showing the saved summary.</p>';
          return;
        }
        activeContent = text;
        contentEl.innerHTML = renderDocumentContent(activeContent, current, mode);
      });
    }
  };

  renderModal();
}

function openCompare(a: SwarmArtifact): void {
  const versions = versionsFor(a).filter(v => v.kind === 'image');
  const linked = state.snapshot?.swarm?.artifacts?.find(v => v.id === a.compareTo && v.kind === 'image');
  if (linked && !versions.includes(linked)) versions.unshift(linked);
  if (versions.length < 2) return showToast('Comparison image unavailable');
  const index = versions.indexOf(a);
  const options = versions.map((v, i) => `<option value="${i}">v${v.version} · ${esc(v.title)}</option>`).join('');
  openModal('Before and after', `<div class="compare">
    <div class="report-row">
      <label>Before <select id="before" class="select select-sm">${options}</select></label>
      <label>After <select id="after" class="select select-sm">${options}</select></label>
    </div>
    <div class="report-row">
      <button class="btn btn-sm" id="split-view" aria-pressed="true">Slider</button>
      <button class="btn btn-sm" id="grid-view" aria-pressed="false">Side by side</button>
    </div>
    <div id="curtain" class="curtain">
      <img id="after-img" alt="After"><img id="before-img" alt="Before">
      <input id="divider" type="range" min="0" max="100" value="50" aria-label="Before and after comparison">
    </div>
    <div id="deltas" class="report-row"></div>
  </div>`);
  const before = $<HTMLSelectElement>('before');
  const after = $<HTMLSelectElement>('after');
  before.selectedIndex = linked ? versions.indexOf(linked) : Math.max(index - 1, 0);
  after.selectedIndex = before.selectedIndex === index ? 1 : index;
  function update(): void {
    const left = versions[before.selectedIndex];
    const right = versions[after.selectedIndex];
    loadArtifactImageInto($<HTMLImageElement>('before-img'), artifactUrl(left.id, false));
    loadArtifactImageInto($<HTMLImageElement>('after-img'), artifactUrl(right.id, false));
    $('deltas').innerHTML = metrics(right, left);
  }
  before.onchange = after.onchange = update;
  update();
  const slider = $<HTMLInputElement>('divider');
  slider.oninput = () => $('curtain').style.setProperty('--cut', slider.value + '%');
  for (const id of ['grid-view', 'split-view']) {
    $(id).onclick = () => {
      const grid = id === 'grid-view';
      $('curtain').classList.toggle('side-by-side', grid);
      $('grid-view').setAttribute('aria-pressed', String(grid));
      $('split-view').setAttribute('aria-pressed', String(!grid));
    };
  }
}

async function submitControl(button: HTMLButtonElement, data: Record<string, unknown>): Promise<void> {
  const swarmId = state.snapshot?.swarm?.id;
  button.disabled = true;
  const res = await apiPost<{ snapshot?: SidecarSnapshot }>('/api/control', { swarmId, ...data });
  button.disabled = false;
  if (!res || swarmId !== state.snapshot?.swarm?.id) return;
  if ($('modal-body').contains(button)) closeModal();
  if (data.action === 'pin_contract') contractsOpen = true;
  if (res.snapshot) applySnapshot({ ...res.snapshot, liveControl: true });
  else await pollSnapshot(true);
}

function openReportForm(a?: SwarmArtifact): void {
  openModal(a ? 'Flag · ' + a.title : 'Pin contract', `<form id="report-form">
    ${a ? '' : '<input class="input" id="pin-title" placeholder="Title" aria-label="Title" required>'}
    <textarea class="textarea" rows="5" required aria-label="${a ? 'Feedback' : 'Contract content'}" id="report-note">${a ? '@' + esc(a.worker) + ' ' : ''}</textarea>
    <div class="modal-footer"><button class="btn btn-primary" id="report-submit">${a ? 'Post to Board' : 'Pin contract'}</button></div>
  </form>`);
  const note = $<HTMLTextAreaElement>('report-note');
  (a ? note : $('pin-title')).focus();
  note.setSelectionRange(note.value.length, note.value.length);
  $('report-form').onsubmit = ev => {
    ev.preventDefault();
    const text = note.value.trim();
    const title = a ? a.title : $<HTMLInputElement>('pin-title').value.trim();
    if (!text || (!a && !title) || (a && text === '@' + a.worker)) return showToast(a ? 'Add feedback.' : 'Enter a title and contract text.');
    void submitControl($('report-submit'), a
      ? { action: 'flag_artifact', artifactId: a.id, text, worker: a.worker }
      : { action: 'pin_contract', title, content: note.value });
  };
}

async function handleReportAction(button: HTMLButtonElement): Promise<void> {
  const swarm = state.snapshot?.swarm;
  if (!swarm) return;
  const { reportAction: action, key = '' } = button.dataset;
  const contracts = swarm.contracts ?? [];
  const a = swarm.artifacts?.find(item => item.id === key);
  switch (action) {
    case 'open-file': return openFile(key);
    case 'toggle':
      contractsOpen = !contractsOpen;
      return renderContractsBar(contracts);
    case 'open-contract': {
      const targetContract = contracts.find((c) => c.id === key);
      if (!targetContract) return showToast('Contract unavailable');
      openContractModal(targetContract, contracts);
      return;
    }
    case 'pin': return openReportForm();
    case 'copy':
    case 'copy-contract': {
      const value = action === 'copy' ? a?.sourcePath : contracts.find(c => c.id === key)?.content;
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        showToast('Copied');
      } catch {
        openModal('Copy manually', `<textarea class="textarea" readonly>${esc(value)}</textarea>`);
      }
      return;
    }
    case 'unpin_contract': return submitControl(button, { action, id: key });
    case 'unlock': return submitControl(button, { action, name: key });
    case 'approve_split':
    case 'reject_split': return submitControl(button, { action, proposalId: key });
  }
  if (!a) return showToast('Artifact unavailable');
  if (action === 'version') renderCard(button.closest<HTMLElement>('.report-card')!, a);
  if (action === 'compare') openCompare(a);
  if (action === 'flag') openReportForm(a);
  if (action === 'expand') openReportModal(a, 'rendered');
  if (action === 'open-raw') {
    if (a.sourcePath && window.sidecar?.ui?.toggleAuxPane) {
      openFile(a.sourcePath);
    } else {
      openReportModal(a, 'raw');
    }
  }
}

function renderAll(): void {
  renderHeader();
  renderQuota();
  renderApprovals();
  renderAttention();
  const snap = state.snapshot;
  const hasSwarm = Boolean(snap?.swarm);
  renderLocks(snap?.swarm?.locks ?? [], hasSwarm);
  renderProposals(snap?.swarm?.proposals ?? []);
  $('count-reports').textContent = String(snap?.swarm?.artifacts?.length ?? 0);

  $('tabs-bar').classList.toggle('hidden', !hasSwarm);
  $('view-empty').classList.toggle('hidden', hasSwarm);

  for (const t of ['board', 'members', 'reports', 'inspector', 'graph'] as TabName[]) {
    $(`view-${t}`).classList.toggle('hidden', !hasSwarm || state.tab !== t);
  }
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
    const active = btn.dataset.tab === state.tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  if (!hasSwarm) {
    neuralGraph?.setVisible(false);
    return;
  }
  if (state.tab !== 'graph') {
    neuralGraph?.setVisible(false);
    renderGraphTooltip(null);
  }
  if (state.tab === 'board') renderBoard();
  else if (state.tab === 'reports') renderReports();
  if (state.tab !== 'reports') releaseVideos($('reports-grid'));
  if (state.tab === 'members') renderMembers();
  else if (state.tab === 'inspector') renderInspector();
  else if (state.tab === 'graph') renderGraph();
}

async function refreshWorkerDetail(): Promise<void> {
  const sw = state.snapshot?.swarm;
  const workerName = state.selectedWorker;
  if (!sw || !workerName) return;
  const swarmId = sw.id;
  const reqId = ++state.workerDetailFetchSeq;
  state.workerDetailAbort?.abort();
  const controller = new AbortController();
  state.workerDetailAbort = controller;

  const qs = new URLSearchParams({ swarmId, worker: workerName, eventLimit: '250' });
  try {
    const detail = await apiGet<WorkerDetailPayload>(`/api/worker?${qs.toString()}`, false, controller.signal);
    if (reqId !== state.workerDetailFetchSeq) return;
    if (state.snapshot?.swarm?.id !== swarmId || state.selectedWorker !== workerName) return;
    if (detail && detail.member) {
      state.workerDetail = detail;
      if (state.tab === 'inspector') renderInspector();
    }
  } finally {
    if (state.workerDetailAbort === controller) {
      state.workerDetailAbort = null;
    }
  }
}

async function loadEarlierMessages({ limit = BOARD_CHUNK_SIZE, forReplay = false } = {}): Promise<void> {
  const sw = state.snapshot?.swarm;
  if (!sw || state.loadingEarlier) return;
  const feed = $('board-feed');
  const prevScrollH = feed.scrollHeight;
  let fetchLimit = limit;
  if (!forReplay) {
    const hiddenInMemory = Math.max(0, sw.messages.length - state.boardRenderLimit);
    state.boardRenderLimit += limit;
    if (hiddenInMemory >= limit || state.messagesOffset <= 0) {
      renderBoard();
      const deltaH = feed.scrollHeight - prevScrollH;
      if (deltaH > 0) feed.scrollTop += deltaH;
      return;
    }
    fetchLimit -= hiddenInMemory;
  }
  state.loadingEarlier = true;
  if (!forReplay) renderBoard();
  try {
    const qs = new URLSearchParams({
      swarmId: sw.id,
      before: String(state.messagesOffset),
      limit: String(fetchLimit),
    });
    // Only playback requests the entire preceding history. Snapshot tails are capped.
    if (forReplay) qs.set('fromSeq', '1');
    const res = await apiGet<{ offset: number; before: number; totalMessages: number; messages: BoardMessage[] }>(
      `/api/messages?${qs.toString()}`,
    );
    const current = state.snapshot?.swarm;
    if (current?.id !== sw.id) return;
    if (!res || !Array.isArray(res.messages)) {
      showToast('Earlier messages unavailable');
      return;
    }
    const existing = current.messages;
    const seen = new Set(existing.map((m) => m.seq));
    const older = res.messages.filter((m) => !seen.has(m.seq));
    if (older.length > 0) {
      current.messages = [...older, ...existing];
      if (!forReplay && !state.replayLive) state.replayIdx += older.length;
    }
    state.totalMessages = Math.max(state.totalMessages, res.totalMessages ?? 0);
    state.messagesOffset = Math.max(0, res.offset ?? 0);
    if (state.tab === 'graph') {
      renderGraph();
      if (!state.replayLive) void ensureReplayStatesLoaded();
    }
    if (state.tab === 'board') {
      renderBoard();
      const deltaH = feed.scrollHeight - prevScrollH;
      if (deltaH > 0) feed.scrollTop += deltaH;
    }
  } finally {
    state.loadingEarlier = false;
    if (state.tab === 'board') renderBoard();
  }
}

async function pollSnapshot(force = false): Promise<void> {
  if (document.hidden && !force) return;
  if (state.polling) {
    if (Date.now() - state.pollStartedAt < POLL_STUCK_MS) return;
    // Recover from a wedged fetch rather than staying stuck forever.
    state.pollAbort?.abort(new Error('Poll watchdog reset'));
    state.pollAbort = null;
    state.polling = false;
  }
  const pollController = new AbortController();
  state.polling = true;
  state.pollStartedAt = Date.now();
  state.pollAbort = pollController;
  try {
    const conv = currentConv();
    const changedConversation = conv !== state.conv;
    if (changedConversation) {
      state.conv = conv;
      state.etag = null;
      state.messagesOffset = 0;
      state.totalMessages = 0;
      state.expandedSeqs.clear();
      state.selectedWorker = null;
      state.workerDetail = null;
      resetInspectorViewState();
      state.graphSelectedNode = null;
      state.graphSelectedEdge = null;
      state.graphSelectedLock = null;
      state.graphSelectedTask = null;
      state.graphPreviewSplit = false;
      state.graphSearch = '';
      resetGraphDetailState();
      stopReplay();
      state.replayLive = true;
    }
    const qs = new URLSearchParams();
    if (conv) qs.set('conversationId', conv);
    if (!force && state.etag) qs.set('etag', state.etag);
    const curMsgs = state.snapshot?.swarm?.messages ?? [];
    if (!force && !changedConversation && state.snapshot?.swarm && curMsgs.length > 0) {
      qs.set('sinceSeq', String(curMsgs[curMsgs.length - 1].seq));
      qs.set('knownCount', String(state.totalMessages || curMsgs.length));
    } else {
      qs.set('tail', String(INITIAL_TAIL));
    }
    const res = await apiGet<SidecarSnapshot>(`/api/swarm?${qs.toString()}`, !force, pollController.signal);
    if (state.pollAbort !== pollController) return;
    if (res && !res.unchanged) {
      applySnapshot(res);
      if (state.tab === 'inspector' && state.selectedWorker) {
        await refreshWorkerDetail();
      } else if (
        state.tab === 'graph' &&
        state.graphSelectedNode &&
        state.graphSelectedNode !== 'coordinator'
      ) {
        const sw = state.snapshot?.swarm;
        const m = sw?.members.find((x) => x.name === state.graphSelectedNode);
        if (sw && m) maybeFetchGraphWorkerDetail(sw.id, m.name, { minAgeMs: 2500 });
      }
    } else if (res?.unchanged) {
      if (state.tab === 'inspector' && state.selectedWorker) {
        const m = state.snapshot?.swarm?.members.find((x) => x.name === state.selectedWorker);
        if (m && (m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval')) {
          await refreshWorkerDetail();
        }
      } else if (
        state.tab === 'graph' &&
        state.graphSelectedNode &&
        state.graphSelectedNode !== 'coordinator'
      ) {
        const sw = state.snapshot?.swarm;
        const m = sw?.members.find((x) => x.name === state.graphSelectedNode);
        if (sw && m && (m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval')) {
          maybeFetchGraphWorkerDetail(sw.id, m.name, { minAgeMs: 2500 });
        }
      }
    }
  } finally {
    if (state.pollAbort === pollController) {
      state.pollAbort = null;
      state.polling = false;
      state.pollStartedAt = 0;
    }
  }
}

function openModal(title: string, html: string): void {
  releaseVideos($('modal-body'));
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = html;
  $('modal-backdrop').classList.remove('hidden');
}

function closeModal(): void {
  releaseVideos($('modal-body'));
  $('modal-backdrop').classList.add('hidden');
  $('modal-body').innerHTML = '';
}

function openAssignGroupModal(workerName: string): void {
  const swarm = state.snapshot?.swarm;
  if (!swarm) return;
  const member = swarm.members.find((m) => m.name === workerName);
  if (!member) return;
  const groups = swarm.groups ?? [];
  const datalist = groups.map((g) => `<option value="${esc(g.id)}">${esc(g.label)}</option>`).join('');

  openModal(
    `Assign group to @${workerName}`,
    `
    <form id="group-form" class="form-grid">
      <div class="field">
        <label for="gp-id">Group (clear to unassign)</label>
        <input id="gp-id" class="input" list="gp-list" value="${esc(member.group ?? '')}" placeholder="e.g. backend" />
        <datalist id="gp-list">${datalist}</datalist>
      </div>
      <div class="field">
        <label for="gp-desc">Description (optional)</label>
        <input id="gp-desc" class="input" placeholder="Group responsibilities (visible to all)" />
      </div>
      <div class="field">
        <label for="gp-focus">Focus</label>
        <input id="gp-focus" class="input" value="${esc(member.focus ?? '')}" placeholder="What @${esc(workerName)} works on" />
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-ghost" id="gp-cancel">Cancel</button>
        <button type="submit" class="btn btn-primary">Save</button>
      </div>
    </form>
  `,
  );
  $('gp-cancel').addEventListener('click', closeModal);
  $<HTMLFormElement>('group-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const gVal = $<HTMLInputElement>('gp-id').value.trim();
    const res = await apiPost<{ snapshot?: SidecarSnapshot }>('/api/control', {
      swarmId: swarm.id,
      action: 'set_group',
      worker: workerName,
      group: gVal || null,
      groupDescription: $<HTMLInputElement>('gp-desc').value.trim() || undefined,
      focus: $<HTMLInputElement>('gp-focus').value.trim(),
    });
    if (res?.snapshot) {
      applySnapshot({ ...res.snapshot, liveControl: true });
      closeModal();
      showToast(`Group updated for @${workerName}`);
    }
  });
}

function wireEvents(): void {
  for (const id of ['report-tag', 'report-worker', 'report-latest']) {
    $(id).onchange = () => {
      reportsPage = 1;
      renderReports();
    };
  }
  $('view-reports').querySelectorAll<HTMLButtonElement>('[data-kind]').forEach(btn => {
    btn.onclick = () => {
      reportKind = btn.dataset.kind || '';
      reportsPage = 1;
      renderReports();
    };
  });
  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.tab === 'graph' && btn.dataset.tab !== 'graph') stopReplay();
      state.tab = btn.dataset.tab as TabName;
      renderAll();
      if (state.tab === 'inspector') void refreshWorkerDetail();
      if (state.tab === 'graph' && !state.replayLive) void ensureReplayStatesLoaded();
    });
  });

  // Horizontal mouse-wheel scrolling on pill strips
  for (const id of ['inspector-picker', 'graph-group-chips', 'board-channels', 'mention-chips', 'tabs-bar', 'locks-strip']) {
    $(id).addEventListener(
      'wheel',
      (ev) => {
        const el = $(id);
        if (el.scrollWidth <= el.clientWidth) return;
        if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
          ev.preventDefault();
          el.scrollLeft += ev.deltaY;
        }
      },
      { passive: false },
    );
  }

  $('modal-close').addEventListener('click', closeModal);
  $('modal-backdrop').addEventListener('click', (ev) => {
    if (ev.target === $('modal-backdrop')) closeModal();
  });

  $<HTMLInputElement>('board-search').addEventListener('input', (ev) => {
    state.searchQuery = (ev.target as HTMLInputElement).value;
    state.boardRenderLimit = BOARD_CHUNK_SIZE;
    renderBoard();
  });
  $<HTMLSelectElement>('board-from-filter').addEventListener('change', (ev) => {
    state.boardFromFilter = (ev.target as HTMLSelectElement).value;
    state.boardRenderLimit = BOARD_CHUNK_SIZE;
    renderBoard();
  });
  $<HTMLSelectElement>('board-to-filter').addEventListener('change', (ev) => {
    state.boardToFilter = (ev.target as HTMLSelectElement).value;
    state.boardRenderLimit = BOARD_CHUNK_SIZE;
    renderBoard();
  });
  $<HTMLSelectElement>('board-group-filter').addEventListener('change', (ev) => {
    state.boardGroupFilter = (ev.target as HTMLSelectElement).value;
    state.boardRenderLimit = BOARD_CHUNK_SIZE;
    renderBoard();
  });
  $<HTMLInputElement>('board-follow').addEventListener('change', (ev) => {
    state.followBoard = (ev.target as HTMLInputElement).checked;
  });
  $<HTMLInputElement>('members-by-group').addEventListener('change', (ev) => {
    state.membersByGroup = (ev.target as HTMLInputElement).checked;
    renderMembers();
  });
  $<HTMLInputElement>('show-killed').addEventListener('change', (ev) => {
    state.showKilled = (ev.target as HTMLInputElement).checked;
    renderMembers();
  });
  $<HTMLInputElement>('members-search').addEventListener('input', (ev) => {
    state.membersSearch = (ev.target as HTMLInputElement).value;
    renderMembers();
  });
  $('members-collapse-all').addEventListener('click', () => {
    const keys = state.membersVisibleGroupKeys;
    const allCollapsed = keys.length > 0 && keys.every((k) => state.membersCollapsedGroups.has(k));
    if (allCollapsed) {
      state.membersCollapsedGroups.clear();
    } else {
      for (const k of keys) state.membersCollapsedGroups.add(k);
    }
    renderMembers();
  });

  // Graph & Timeline scrubber controls
  $<HTMLInputElement>('graph-show-killed').addEventListener('change', (ev) => {
    state.graphShowKilled = (ev.target as HTMLInputElement).checked;
    renderGraph();
  });
  $<HTMLInputElement>('graph-hide-inactive').addEventListener('change', (ev) => {
    state.graphHideInactive = (ev.target as HTMLInputElement).checked;
    renderGraph();
  });
  $<HTMLInputElement>('graph-expand-all').addEventListener('change', (ev) => {
    state.expandAllEdges = (ev.target as HTMLInputElement).checked;
    renderGraph();
  });
  $('ng-freeze').addEventListener('click', () => {
    ensureNeuralGraph().toggleFrozen();
  });
  $('ng-reheat').addEventListener('click', () => {
    ensureNeuralGraph().reheat();
  });
  $('ng-collapse-all').addEventListener('click', () => {
    const ids = (graphCtx?.input.teams ?? [])
      .map((t) => t.id)
      .filter(Boolean);
    if (ids.length === 0) return;
    const allCollapsed = ids.every((id) => state.collapsedTeams.has(id));
    if (allCollapsed) {
      for (const id of ids) state.collapsedTeams.delete(id);
    } else {
      for (const id of ids) state.collapsedTeams.add(id);
    }
    state.graphSelectedNode = null;
    state.graphSelectedEdge = null;
    state.graphSelectedTask = null;
    renderGraph();
    ensureNeuralGraph().settleAndFit();
  });
  $('ng-tasks').addEventListener('click', () => {
    state.graphShowTasks = !state.graphShowTasks;
    if (!state.graphShowTasks) state.graphSelectedTask = null;
    renderGraph();
    ensureNeuralGraph().settleAndFit();
  });
  $('ng-fit').addEventListener('click', () => {
    ensureNeuralGraph().fitToView(true);
  });
  $('ng-zin').addEventListener('click', () => {
    ensureNeuralGraph().zoomBy(1.18);
  });
  $('ng-zout').addEventListener('click', () => {
    ensureNeuralGraph().zoomBy(0.84);
  });
  const graphSearchEl = $<HTMLInputElement>('graph-search');
  graphSearchEl.addEventListener('input', (ev) => {
    state.graphSearch = (ev.target as HTMLInputElement).value;
    renderGraph();
  });
  graphSearchEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      graphSearchEl.value = '';
      state.graphSearch = '';
      graphSearchEl.blur();
      renderGraph();
      return;
    }
    if (ev.key === 'Enter' && graphCtx) {
      const q = state.graphSearch.trim().toLowerCase();
      if (!q) return;
      const match = graphCtx.input.nodes.find(
        (n) =>
          n.name.toLowerCase().includes(q) ||
          n.teamId.toLowerCase().includes(q) ||
          (n.focus ?? '').toLowerCase().includes(q),
      );
      if (match) {
        state.graphSelectedNode = match.id;
        state.graphSelectedEdge = null;
        state.graphSelectedLock = null;
        renderGraph();
        ensureNeuralGraph().focusNode(match.id);
      }
    }
  });
  $('replay-start').addEventListener('click', () => setReplayIndex(1));
  $('replay-prev').addEventListener('click', () => {
    const cur = state.replayLive ? (state.snapshot?.swarm?.messages.length ?? 0) : state.replayIdx;
    setReplayIndex(cur - 1);
  });
  $('replay-next').addEventListener('click', () => {
    const cur = state.replayLive ? (state.snapshot?.swarm?.messages.length ?? 0) : state.replayIdx;
    setReplayIndex(cur + 1);
  });
  $('replay-play').addEventListener('click', () => {
    if (state.replayPlaying) {
      stopReplay();
      renderGraph();
    } else {
      startReplay();
    }
  });
  $('replay-live').addEventListener('click', () => {
    stopReplay();
    state.replayLive = true;
    state.replayIdx = state.snapshot?.swarm?.messages.length ?? 0;
    renderGraph();
  });
  $<HTMLInputElement>('replay-slider').addEventListener('input', (ev) => {
    setReplayIndex(Number((ev.target as HTMLInputElement).value));
  });
  $<HTMLSelectElement>('replay-pacing').addEventListener('change', (ev) => {
    state.replayPacing = (ev.target as HTMLSelectElement).value === 'real' ? 'real' : 'even';
    if (state.replayPlaying) startReplay();
  });
  $<HTMLSelectElement>('replay-speed').addEventListener('change', (ev) => {
    state.replaySpeed = Number((ev.target as HTMLSelectElement).value) || 1;
    if (state.replayPlaying) startReplay();
  });

  // Drag-resize handle for bottom replay caption bar
  const replayResizer = $('replay-resizer');
  replayResizer.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const cap = $('replay-caption');
    const viewGraph = $('view-graph');
    const startY = ev.clientY;
    const startH = cap.getBoundingClientRect().height || 188;
    const maxH = Math.max(220, Math.floor((viewGraph.clientHeight || 600) * 0.58));
    replayResizer.classList.add('is-dragging');
    try {
      replayResizer.setPointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
    const onMove = (mev: PointerEvent) => {
      const nextH = Math.max(96, Math.min(maxH, Math.round(startH + (startY - mev.clientY))));
      cap.style.setProperty('--caption-h', `${nextH}px`);
      neuralGraph?.resize();
    };
    const onUp = (uev: PointerEvent) => {
      replayResizer.classList.remove('is-dragging');
      replayResizer.removeEventListener('pointermove', onMove);
      replayResizer.removeEventListener('pointerup', onUp);
      replayResizer.removeEventListener('pointercancel', onUp);
      try {
        replayResizer.releasePointerCapture(uev.pointerId);
      } catch {
        // ignore
      }
      neuralGraph?.resize();
    };
    replayResizer.addEventListener('pointermove', onMove);
    replayResizer.addEventListener('pointerup', onUp);
    replayResizer.addEventListener('pointercancel', onUp);
  });

  // Keyboard shortcuts while viewing Graph tab
  document.addEventListener('keydown', (ev) => {
    if (!$('modal-backdrop').classList.contains('hidden')) {
      if (ev.key === 'Escape') closeModal();
      return;
    }
    if (state.tab !== 'graph') return;
    if (ev.target instanceof SVGElement && ev.target.hasAttribute('data-toggle-collapse-team') &&
        (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      ev.target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return;
    }
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (ev.key === 'Escape') {
      if (state.graphSelectedNode || state.graphSelectedEdge || state.graphSelectedLock || state.graphSelectedTask) {
        ev.preventDefault();
        state.graphSelectedNode = null;
        state.graphSelectedEdge = null;
        state.graphSelectedLock = null;
        state.graphSelectedTask = null;
        renderGraph();
      }
      return;
    }
    const total = state.snapshot?.swarm?.messages.length ?? 0;
    if (total === 0) return;
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      setReplayIndex((state.replayLive ? total : state.replayIdx) - 1);
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      setReplayIndex((state.replayLive ? total : state.replayIdx) + 1);
    } else if (ev.key === ' ') {
      ev.preventDefault();
      if (state.replayPlaying) {
        stopReplay();
        renderGraph();
      } else {
        startReplay();
      }
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      setReplayIndex(1);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      stopReplay();
      state.replayLive = true;
      state.replayIdx = total;
      renderGraph();
    }
  });

  const composerInput = $<HTMLTextAreaElement>('composer-input');
  composerInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      $<HTMLFormElement>('board-composer').requestSubmit();
    }
  });

  $<HTMLFormElement>('board-composer').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const text = composerInput.value.trim();
    if (!text || !state.snapshot?.swarm) return;
    composerInput.value = '';
    const res = await apiPost<{ snapshot?: SidecarSnapshot }>('/api/post', {
      swarmId: state.snapshot.swarm.id,
      agent: 'coordinator',
      channel: state.boardChannelFilter || undefined,
      text,
    });
    if (res?.snapshot) applySnapshot({ ...res.snapshot, liveControl: true });
  });

  document.addEventListener('click', async (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const openFileBtn = target.closest<HTMLElement>('[data-open-file]');
    if (openFileBtn?.dataset.openFile) {
      openFile(openFileBtn.dataset.openFile);
      return;
    }

    const reportPageBtn = target.closest<HTMLButtonElement>('[data-reports-page]');
    if (reportPageBtn?.dataset.reportsPage) {
      const next = Number(reportPageBtn.dataset.reportsPage);
      if (Number.isFinite(next) && next >= 1 && next !== reportsPage) {
        reportsPage = next;
        renderReports();
        $('reports-grid').scrollTop = 0;
      }
      return;
    }

    const action = target.closest<HTMLButtonElement>('[data-report-action]');
    if (action) return handleReportAction(action);

    const channel = target.closest<HTMLElement>('[data-board-channel]')?.dataset.boardChannel;
    if (channel !== undefined) {
      state.boardChannelFilter = channel;
      state.boardRenderLimit = BOARD_CHUNK_SIZE;
      renderBoard();
      $('board-channels').querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
      return;
    }

    const team = target.closest<HTMLElement>('[data-toggle-collapse-team]')?.dataset.toggleCollapseTeam;
    if (team) {
      if (!state.collapsedTeams.delete(team)) state.collapsedTeams.add(team);
      if (state.tab === 'graph') renderGraph();
      else renderMembers();
      $(`view-${state.tab}`).querySelector<HTMLElement>(`[data-toggle-collapse-team="${CSS.escape(team)}"]`)?.focus({ preventScroll: true });
      return;
    }

    const memberGroup = target.closest<HTMLElement>('[data-toggle-member-group]')?.dataset.toggleMemberGroup;
    if (memberGroup) {
      if (!state.membersCollapsedGroups.delete(memberGroup)) state.membersCollapsedGroups.add(memberGroup);
      renderMembers();
      $('view-members').querySelector<HTMLElement>(`[data-toggle-member-group="${CSS.escape(memberGroup)}"]`)?.focus({ preventScroll: true });
      return;
    }

    const memberStatus = target.closest<HTMLElement>('[data-members-status]')?.dataset.membersStatus;
    if (memberStatus) {
      state.membersStatusFilter = memberStatus as 'all' | 'working' | 'attention' | 'high_ctx';
      renderMembers();
      return;
    }

    const quotaRefreshBtn = target.closest<HTMLElement>('[data-refresh-quota]');
    if (quotaRefreshBtn) {
      const res = await apiPost<{ snapshot?: SidecarSnapshot }>('/api/control', {
        swarmId: state.snapshot?.swarm?.id,
        action: 'refresh_quota',
      });
      if (res?.snapshot) applySnapshot({ ...res.snapshot, liveControl: true });
      if (res) showToast('Quota refreshed');
      return;
    }

    const loadEarlierBtn = target.closest<HTMLElement>('[data-load-earlier]');
    if (loadEarlierBtn) {
      const step = Number(loadEarlierBtn.dataset.loadEarlier) || BOARD_CHUNK_SIZE;
      await loadEarlierMessages({ limit: step });
      return;
    }

    const collapseBoardBtn = target.closest<HTMLElement>('[data-collapse-board]');
    if (collapseBoardBtn) {
      state.boardRenderLimit = BOARD_CHUNK_SIZE;
      renderBoard();
      const feed = $('board-feed');
      feed.scrollTop = feed.scrollHeight;
      return;
    }

    const expandBtn = target.closest<HTMLElement>('[data-toggle-expand]');
    if (expandBtn?.dataset.toggleExpand) {
      const seq = Number(expandBtn.dataset.toggleExpand);
      if (state.expandedSeqs.has(seq)) state.expandedSeqs.delete(seq);
      else state.expandedSeqs.add(seq);
      renderBoard();
      return;
    }

    const graphGrpBtn = target.closest<HTMLElement>('[data-graph-group]');
    if (graphGrpBtn && graphGrpBtn.dataset.graphGroup !== undefined) {
      state.graphGroupFilter = graphGrpBtn.dataset.graphGroup;
      renderGraph();
      return;
    }

    const replayJump = target.closest<HTMLElement>('[data-replay-jump]');
    if (replayJump?.dataset.replayJump) {
      setReplayIndex(Number(replayJump.dataset.replayJump));
      return;
    }

    const toggleTaskCard = target.closest<HTMLElement>('[data-toggle-collapse-task]')?.dataset.toggleCollapseTask;
    if (toggleTaskCard) {
      if (!state.collapsedTasks.delete(toggleTaskCard)) state.collapsedTasks.add(toggleTaskCard);
      renderGraph();
      return;
    }

    const clearGraphSel = target.closest<HTMLElement>('[data-graph-clear]');
    if (clearGraphSel) {
      state.graphSelectedNode = null;
      state.graphSelectedEdge = null;
      state.graphSelectedLock = null;
      state.graphSelectedTask = null;
      renderGraph();
      return;
    }

    const ngToggleBtn = target.closest<HTMLElement>('[data-ng-toggle]');
    if (ngToggleBtn?.dataset.ngToggle) {
      const id = ngToggleBtn.dataset.ngToggle;
      if (state.graphDetailExpanded.has(id)) state.graphDetailExpanded.delete(id);
      else state.graphDetailExpanded.add(id);
      if (graphCtx) renderGraphDetail(graphCtx, { preserveScroll: true });
      return;
    }

    const graphLockBtn = target.closest<HTMLElement>('[data-graph-lock]');
    if (graphLockBtn?.dataset.graphLock) {
      const name = graphLockBtn.dataset.graphLock;
      state.graphSelectedLock = state.graphSelectedLock === name ? null : name;
      state.graphSelectedNode = null;
      state.graphSelectedEdge = null;
      state.graphSelectedTask = null;
      renderGraph();
      return;
    }

    const toggleSplitBtn = target.closest<HTMLElement>('[data-graph-toggle-split]');
    if (toggleSplitBtn) {
      state.graphPreviewSplit = !state.graphPreviewSplit;
      renderGraph();
      return;
    }

    const selectGraphNode = target.closest<HTMLElement>('[data-graph-select-node]');
    if (selectGraphNode?.dataset.graphSelectNode) {
      const id = selectGraphNode.dataset.graphSelectNode;
      state.graphSelectedNode = id;
      state.graphSelectedEdge = null;
      state.graphSelectedLock = null;
      state.graphSelectedTask = null;
      renderGraph();
      ensureNeuralGraph().focusNode(id);
      return;
    }

    const expandPick = target.closest<HTMLElement>('[data-graph-expand-pick]');
    if (expandPick?.dataset.graphExpandPick) {
      const sep = expandPick.dataset.graphExpandPick.indexOf(':');
      if (sep > 0) {
        const teamId = expandPick.dataset.graphExpandPick.slice(0, sep);
        const workerName = expandPick.dataset.graphExpandPick.slice(sep + 1);
        state.collapsedTeams.delete(teamId);
        state.graphSelectedNode = workerName;
        state.graphSelectedEdge = null;
        state.graphSelectedLock = null;
        state.graphSelectedTask = null;
        renderGraph();
        ensureNeuralGraph().focusNode(workerName);
      }
      return;
    }

    const openWorkerReports = target.closest<HTMLElement>('[data-open-worker-reports]');
    if (openWorkerReports && openWorkerReports.dataset.openWorkerReports !== undefined) {
      const wName = openWorkerReports.dataset.openWorkerReports;
      stopReplay();
      state.tab = 'reports';
      renderAll();
      const sel = $<HTMLSelectElement>('report-worker');
      sel.value = wName;
      renderReports();
      return;
    }

    const openBoardSeq = target.closest<HTMLElement>('[data-open-board-seq]');
    if (openBoardSeq?.dataset.openBoardSeq) {
      if (!$('modal-backdrop').classList.contains('hidden')) closeModal();
      const seq = openBoardSeq.dataset.openBoardSeq;
      const msg = state.snapshot?.swarm?.messages.find((m) => String(m.seq) === seq);
      if (msg && state.boardChannelFilter && state.boardChannelFilter !== (msg.channel || 'main')) {
        state.boardChannelFilter = msg.channel || 'main';
      }
      stopReplay();
      state.tab = 'board';
      renderAll();
      window.setTimeout(() => {
        const row = document.querySelector<HTMLElement>(`.msg-row[data-seq="${seq}"]`);
        if (row) {
          row.scrollIntoView({ behavior: 'smooth', block: 'center' });
          row.classList.add('msg-flash');
          window.setTimeout(() => row.classList.remove('msg-flash'), 1200);
        }
      }, 40);
      return;
    }

    const assignBtn = target.closest<HTMLElement>('[data-assign-group]');
    if (assignBtn?.dataset.assignGroup) {
      openAssignGroupModal(assignBtn.dataset.assignGroup);
      return;
    }

    const chip = target.closest<HTMLElement>('[data-insert-mention]');
    if (chip) {
      const ins = chip.dataset.insertMention || '';
      composerInput.value = `${composerInput.value}${composerInput.value && !composerInput.value.endsWith(' ') ? ' ' : ''}${ins}`;
      composerInput.focus();
      return;
    }

    const seqBtn = target.closest<HTMLElement>('[data-jump-seq]');
    if (seqBtn?.dataset.jumpSeq) {
      const targetSeq = Number(seqBtn.dataset.jumpSeq);
      if (!$('modal-backdrop').classList.contains('hidden')) closeModal();
      if (state.tab !== 'board') {
        state.tab = 'board';
        renderAll();
      }
      let row = document.querySelector<HTMLElement>(`.msg-row[data-seq="${targetSeq}"], .msg-system-row[data-seq="${targetSeq}"]`);
      if (!row && state.snapshot?.swarm) {
        const idx = state.snapshot.swarm.messages.findIndex((m) => m.seq === targetSeq);
        if (idx >= 0) {
          const needed = state.snapshot.swarm.messages.length - idx;
          if (needed > state.boardRenderLimit) {
            state.boardRenderLimit = Math.ceil(needed / BOARD_CHUNK_SIZE) * BOARD_CHUNK_SIZE;
            renderBoard();
            row = document.querySelector<HTMLElement>(`.msg-row[data-seq="${targetSeq}"], .msg-system-row[data-seq="${targetSeq}"]`);
          }
        }
      }
      if (row) {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.classList.add('msg-flash');
        window.setTimeout(() => row?.classList.remove('msg-flash'), 1200);
      }
      return;
    }

    const inspectBtn = target.closest<HTMLElement>('[data-inspect-worker], [data-pick-worker], [data-graph-node]');
    if (inspectBtn) {
      const name = inspectBtn.dataset.inspectWorker || inspectBtn.dataset.pickWorker || inspectBtn.dataset.graphNode;
      if (name) {
        stopReplay();
        if (state.selectedWorker !== name) {
          state.selectedWorker = name;
          resetInspectorViewState();
        }
        state.tab = 'inspector';
        renderAll();
        await refreshWorkerDetail();
      }
      return;
    }

    const toggleGroupBtn = target.closest<HTMLElement>('[data-toggle-group]');
    if (toggleGroupBtn?.dataset.toggleGroup) {
      const id = toggleGroupBtn.dataset.toggleGroup;
      if (state.inspectorExpandedGroups.has(id)) state.inspectorExpandedGroups.delete(id);
      else state.inspectorExpandedGroups.add(id);
      renderInspector();
      return;
    }

    const toggleStepBtn = target.closest<HTMLElement>('[data-toggle-step]');
    if (toggleStepBtn?.dataset.toggleStep) {
      const id = toggleStepBtn.dataset.toggleStep;
      if (state.inspectorExpandedSteps.has(id)) state.inspectorExpandedSteps.delete(id);
      else state.inspectorExpandedSteps.add(id);
      renderInspector();
      return;
    }

    const toggleProseBtn = target.closest<HTMLElement>('[data-toggle-prose]');
    if (toggleProseBtn?.dataset.toggleProse) {
      const id = toggleProseBtn.dataset.toggleProse;
      if (state.inspectorCollapsedProse.has(id)) state.inspectorCollapsedProse.delete(id);
      else state.inspectorCollapsedProse.add(id);
      renderInspector();
      return;
    }

    const toggleAllBtn = target.closest<HTMLElement>('[data-inspector-toggle-all]');
    if (toggleAllBtn?.dataset.inspectorToggleAll) {
      const act = toggleAllBtn.dataset.inspectorToggleAll;
      if (act === 'collapse') {
        state.inspectorExpandedGroups.clear();
        state.inspectorExpandedSteps.clear();
      } else {
        const entries = buildInspectorTimeline(state.workerDetail?.events ?? []);
        for (const e of entries) {
          if (e.type === 'activity_group') {
            state.inspectorExpandedGroups.add(e.id);
          } else if (e.type === 'step') {
            state.inspectorExpandedSteps.add(`ev:${e.event.id}`);
          }
        }
      }
      renderInspector();
      return;
    }

    const copyMsgBtn = target.closest<HTMLButtonElement>('[data-copy-msg]');
    if (copyMsgBtn?.dataset.copyMsg) {
      const seq = Number(copyMsgBtn.dataset.copyMsg);
      const found = state.snapshot?.swarm?.messages.find((m) => m.seq === seq);
      if (found && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(found.text).then(() => {
          const orig = copyMsgBtn.textContent;
          copyMsgBtn.textContent = 'Copied ✓';
          window.setTimeout(() => {
            if (copyMsgBtn.isConnected) copyMsgBtn.textContent = orig;
          }, 1200);
        });
      }
      return;
    }

    const copyBtn = target.closest<HTMLButtonElement>('[data-copy-code], [data-copy-block]');
    if (copyBtn) {
      let textToCopy = '';
      if (copyBtn.dataset.copyCode) {
        textToCopy = copyBtn.closest('.ic-code-wrap')?.querySelector('code')?.textContent ?? '';
      } else if (copyBtn.dataset.copyBlock === 'cmd') {
        textToCopy = copyBtn.closest('.ic-cmd-raw-bar')?.querySelector('.ic-cmd-raw')?.textContent ?? '';
      } else if (copyBtn.dataset.copyBlock === 'out') {
        textToCopy = copyBtn.closest('.ic-term-wrap')?.querySelector('.ic-terminal')?.textContent ?? '';
      }
      if (textToCopy && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(textToCopy).then(() => {
          const orig = copyBtn.textContent;
          copyBtn.textContent = 'Copied ✓';
          window.setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = orig;
          }, 1200);
        });
      }
      return;
    }

    const subtabBtn = target.closest<HTMLElement>('[data-subtab]');
    if (subtabBtn?.dataset.subtab) {
      state.inspectorSubtab = subtabBtn.dataset.subtab as 'timeline' | 'diff';
      renderInspector();
      return;
    }

    const fileBtn = target.closest<HTMLElement>('[data-open-file]');
    if (fileBtn?.dataset.openFile) {
      openFile(fileBtn.dataset.openFile);
      return;
    }

    const apprBtn = target.closest<HTMLElement>('[data-appr-act]');
    if (apprBtn?.dataset.apprAct && apprBtn.dataset.apprId) {
      const res = await apiPost<{ snapshot?: SidecarSnapshot }>('/api/control', {
        swarmId: state.snapshot?.swarm?.id,
        action: apprBtn.dataset.apprAct,
        approvalId: apprBtn.dataset.apprId,
      });
      if (res?.snapshot) applySnapshot({ ...res.snapshot, liveControl: true });
      if (res) showToast(ACTION_TOASTS[apprBtn.dataset.apprAct] ?? 'Decision sent');
      return;
    }

    const wAct = target.closest<HTMLElement>('[data-worker-act]');
    if (wAct?.dataset.workerAct && wAct.dataset.worker) {
      const res = await apiPost<{ snapshot?: SidecarSnapshot }>('/api/control', {
        swarmId: state.snapshot?.swarm?.id,
        action: wAct.dataset.workerAct,
        worker: wAct.dataset.worker,
      });
      if (!res) return;
      if (res?.snapshot) applySnapshot({ ...res.snapshot, liveControl: true });
      if (state.tab === 'inspector') await refreshWorkerDetail();
      if (
        state.tab === 'graph' &&
        state.graphSelectedNode === wAct.dataset.worker &&
        state.snapshot?.swarm
      ) {
        maybeFetchGraphWorkerDetail(state.snapshot.swarm.id, wAct.dataset.worker, { force: true });
      }
      showToast(`@${wAct.dataset.worker} · ${ACTION_TOASTS[wAct.dataset.workerAct] ?? 'Updated'}`);
    }
  });
}

wireEvents();
if (typeof ResizeObserver !== 'undefined') {
  const stageEl = $('graph-stage');
  const hudEl = stageEl.querySelector<HTMLElement>('.ng-hud-top');
  const ro = new ResizeObserver(() => {
    if (state.tab !== 'graph') return;
    syncGraphHudClearance();
    neuralGraph?.resize();
  });
  ro.observe(stageEl);
  if (hudEl) ro.observe(hudEl);
}
if (typeof MutationObserver !== 'undefined') {
  const mo = new MutationObserver(() => {
    neuralGraph?.refreshTheme();
  });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
}
void pollSnapshot(true);
window.setInterval(() => void pollSnapshot(), 1500);
document.addEventListener('visibilitychange', () => {
  neuralGraph?.setVisible(!document.hidden && state.tab === 'graph' && Boolean(state.snapshot?.swarm));
  if (!document.hidden) void pollSnapshot();
});
