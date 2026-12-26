import { existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  registerAppResource,
  RESOURCE_URI_META_KEY,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { ensureImageThumbnailAsync } from './artifact-media.js';
import { inferArtifactKind, isReservedChannel } from './board-store.js';
import { SwarmOrchestrator } from './orchestrator.js';
import {
  DEFAULT_QUOTA_POLICY,
  forecastFleetHeadroom,
  formatQuotaPostureLines,
  type QuotaPolicyConfig,
} from './quota-policy.js';
import {
  buildComputeDoctorReport,
  formatBurnSummaryLine,
  formatComputeDoctorReport,
} from './compute-analytics.js';
import { loadOrSyncPortfolio } from './portfolio-sync.js';
import { ALL_LEASE_POOLS, type ComputeProfile, type LeasePoolName } from './compute-store.js';
import { assertNoUnknownKeys } from './schema-strict.js';
import type { BoardMessage, SwarmArtifact, SwarmMember, SwarmSnapshot, WorkerEvent } from './types.js';
import type { WorktreeDiffResult } from './worktree-manager.js';

// The SDK wraps raw shapes in a stripping object. Keep a strict object for
// tools/list and customize only unknown-key issues, including nested objects.
function strictInput<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape, {
    errorMap(issue, ctx) {
      if (issue.code === 'unrecognized_keys') {
        try {
          assertNoUnknownKeys(ctx.data, Object.keys(shape), 'Input');
        } catch (err) {
          if (err instanceof Error) return { message: err.message.replaceAll('(did you mean', '(Did you mean') };
          throw err;
        }
      }
      return { message: ctx.defaultError };
    },
  });
}

const artifactKind = z.enum(['image', 'video', 'markdown', 'report', 'file']);
const shareDeps = z.enum(['junction', 'node_path', 'none']);
const ownershipMode = z.enum(['warn', 'block']);
const includeKilled = z.boolean().optional().describe('Include killed workers (default false).');
const statusOptions = {
  include_killed: includeKilled,
  include_other_swarms: z.boolean().optional().describe('Include fleet summaries and cross-swarm approvals (default false).'),
  compact: z.boolean().optional().describe('Show a short roster with alerts and approvals (default false).'),
};
type StatusOptions = { include_killed?: boolean; include_other_swarms?: boolean; compact?: boolean };
const scopedSnapshot = { tail: 5, includeMemberStates: false, includeOtherSwarms: false, compactSwarms: true };
const leadsOnly = z.boolean().optional().describe('Only main, leads, overseer and @coordinator or @all mentions (default false).');
const runtime = z.enum(['codex', 'gemini', 'claude']);
const spawnRuntime = z.enum(['codex', 'gemini', 'claude', 'auto']);
const budgetGuard = z.enum(['off', 'warn', 'enforce']);
const modelTier = z.enum(['cheap', 'builder', 'top']);
const priorityMode = z.enum(['p0', 'normal']);
const crossFamilyReviewSchema = strictInput({
  enabled: z.boolean().optional().describe('Enable blind independent cross-family review before completion passes.'),
  runtime: z.enum(['codex', 'gemini', 'claude', 'auto_other']).optional().describe('Reviewer runtime (must differ from worker runtime; default "auto_other").'),
  model: z.string().optional().describe('Optional explicit reviewer model ID.'),
  effort: z.string().optional().describe('Optional reviewer reasoning effort.'),
  rubric: z.string().optional().describe('Custom acceptance rubric for the blind cross-family reviewer.'),
  include_artifacts: z.boolean().optional().describe('Include worker artifacts/images in the review packet (default true).'),
  timeout_seconds: z.number().int().min(15).max(240).optional().describe('Timeout in seconds for cross-family review (default 90, max 240).'),
});
const completionGateSchema = strictInput({
  require_artifact: z.boolean().optional(),
  required_tags: z.array(z.string()).optional(),
  visual_checklist: z.string().optional(),
  verify_command: z.string().optional().describe('Shell command run automatically in the worker cwd before completion passes (auto-retries worker on non-zero exit).'),
  verify_timeout_seconds: z.number().int().min(5).max(300).optional().describe('Timeout in seconds for verify_command (default 90, max 300).'),
  cross_family_review: crossFamilyReviewSchema.optional().describe('Run a blind 1-shot review on a distinct model family before completion passes.'),
  max_retries: z.number().int().min(0).max(5).optional(),
});

function gateFromInput(g?: z.infer<typeof completionGateSchema>) {
  if (!g) return undefined;
  return {
    requireArtifact: g.require_artifact,
    requiredTags: g.required_tags,
    visualChecklist: g.visual_checklist,
    verifyCommand: g.verify_command,
    verifyTimeoutSeconds: g.verify_timeout_seconds,
    ...(g.cross_family_review
      ? {
          crossFamilyReview: {
            enabled: g.cross_family_review.enabled ?? true,
            runtime: g.cross_family_review.runtime,
            model: g.cross_family_review.model,
            effort: g.cross_family_review.effort,
            rubric: g.cross_family_review.rubric,
            includeArtifacts: g.cross_family_review.include_artifacts,
            timeoutSeconds: g.cross_family_review.timeout_seconds,
          },
        }
      : {}),
    maxRetries: g.max_retries,
  };
}

const splitOverrides = strictInput({
  model: z.string().optional(),
  effort: z.string().optional(),
  runtime: runtime.optional(),
  workspace: z.enum(['inherit', 'worktree']).optional(),
  ownership_mode: ownershipMode.optional(),
});
const sharedActions = ['handoff', 'approve_split', 'reject_split', 'unlock', 'bypass_gate'] as const;
const overseerMode = z.enum(['read_only', 'advisory', 'active']);
const mergeStrategy = z.enum(['team_branch', 'top_level']);

const batchWorkerSchema = strictInput({
  name: z.string().describe('Lowercase roster name for this worker.'),
  brief: z.string().describe('Clear assignment for this worker.'),
  focus: z.string().optional(),
  role: z.string().optional(),
  runtime: spawnRuntime.optional(),
  model_tier: modelTier.optional(),
  budget_guard: budgetGuard.optional(),
  priority: priorityMode.optional(),
  tier: z.enum(['sub_orchestrator', 'worker', 'overseer']).optional(),
  parent: z.string().optional(),
  overseer_mode: overseerMode.optional(),
  merge_strategy: mergeStrategy.optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  service_tier: z.enum(['default', 'fast']).optional(),
  group: z.string().optional(),
  group_label: z.string().optional(),
  group_description: z.string().optional(),
  workspace: z.enum(['inherit', 'worktree']).optional(),
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
  approval_mode: z.enum(['auto_review', 'never', 'escalate']).optional(),
  wake_mode: z.enum(['mentions', 'any', 'none']).optional(),
  fork_from: z.string().optional(),
  owned_files: z.array(z.string()).optional(),
  ownership_mode: ownershipMode.optional(),
  completion_gate: completionGateSchema.optional(),
  auto_compact: z.boolean().optional(),
  share_deps: shareDeps.optional(),
  share_paths: z.array(z.string()).optional(),
  contracts: z.array(z.string()).optional(),
});
const hierarchy = strictInput({
  max_depth: z.number().int().positive(),
  max_children_per_lead: z.number().int().nonnegative(),
  max_total_workers: z.number().int().nonnegative(),
  allowed_child_models: z.array(z.string()),
  allowed_child_runtimes: z.array(runtime),
  merge_strategy: mergeStrategy,
}).partial();

function policyFromInput(input: z.infer<typeof hierarchy>) {
  return {
    ...(input.max_depth !== undefined && { maxDepth: input.max_depth }),
    ...(input.max_children_per_lead !== undefined && { maxChildrenPerLead: input.max_children_per_lead }),
    ...(input.max_total_workers !== undefined && { maxTotalWorkers: input.max_total_workers }),
    ...(input.allowed_child_models && { allowedChildModels: input.allowed_child_models }),
    ...(input.allowed_child_runtimes && { allowedChildRuntimes: input.allowed_child_runtimes }),
    ...(input.merge_strategy && { mergeStrategy: input.merge_strategy }),
  };
}

export const CENTER_APP_URI = 'ui://agy-codex-swarms/center.html';
const SIDECAR_PILL = '[Codex Swarm](sidecar://agy-codex-swarms/board/)';

const __dirname = dirname(fileURLToPath(import.meta.url));

function resolveUiFilePath(filename: string, explicitPath?: string, envKey?: string): string {
  const candidates = [
    explicitPath,
    envKey ? process.env[envKey] : undefined,
    resolve(__dirname, `../ui/${filename}`),
    resolve(__dirname, `../../dist/ui/${filename}`),
    join(process.cwd(), 'dist', 'ui', filename),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0] ?? resolve(__dirname, `../ui/${filename}`);
}

function loadUiHtml(filename: string, explicitPath?: string, envKey?: string): string {
  const p = resolveUiFilePath(filename, explicitPath, envKey);
  if (!existsSync(p)) {
    return `<!doctype html><html><body style="font-family:system-ui;padding:16px;">Missing <code>${p}</code>. Run <code>npm run build</code>.</body></html>`;
  }
  return readFileSync(p, 'utf8');
}

function buildFooterHint(snap: SwarmSnapshot): string {
  const sw = snap.swarm;
  if (!sw) return '';
  const alive = sw.members.filter((m) => !m.killed);
  if (alive.length === 0) return '';
  const working = alive.filter((m) => m.status === 'working' || m.status === 'starting').length;
  const standby = alive.filter((m) => m.status === 'waiting').length;
  const approvals = sw.approvals.length;
  const errored = alive.filter((m) => m.status === 'errored').length;
  const parts = [
    working > 0 ? `${working} working` : null,
    standby > 0 ? `${standby} standby` : null,
    approvals > 0 ? `${approvals} needs approval` : null,
    errored > 0 ? `${errored} error` : null,
  ].filter(Boolean);
  return `Footer to append: Swarm "${sw.title}": ${parts.join(', ')} · ${SIDECAR_PILL}`;
}

function fmtDurationShort(sec: number | null): string {
  if (sec === null || sec < 0) return '';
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

function formatHeadroomForecastLine(
  quota: SwarmSnapshot['quota'],
  policy?: QuotaPolicyConfig,
): string | null {
  if (!quota) return null;
  const fleet = forecastFleetHeadroom(quota, policy);
  const parts: string[] = [];
  for (const rt of fleet.rankedRuntimes) {
    const f = fleet.runtimes[rt];
    if (f.recommendedAction === 'UNKNOWN') continue;
    let detail = '';
    if (
      (f.recommendedAction === 'CONSERVE' || f.recommendedAction === 'SWITCH_RUNTIME') &&
      f.hoursToExhaustion !== null
    ) {
      detail = ` (~${f.hoursToExhaustion}h to cap)`;
    } else if (f.willExpireUnusedPct !== null) {
      detail = ` (~${Math.round(f.willExpireUnusedPct)}% unused at reset)`;
    } else if (f.hoursToExhaustion !== null) {
      detail = ` (~${f.hoursToExhaustion}h to cap)`;
    }
    parts.push(`${rt}=${f.recommendedAction}${detail}`);
  }
  if (parts.length === 0) return null;
  const best = fleet.recommendedRuntime ? ` [best: ${fleet.recommendedRuntime}]` : '';
  return `Headroom forecast: ${parts.join(' | ')}${best}`;
}

function summarizeQuotaLine(snap: SwarmSnapshot, policy?: QuotaPolicyConfig): string | null {
  const q = snap.quota;
  if (!q) return null;
  const fmtBucket = (label: string, bucket: typeof q.primary | undefined, planSuffix = ''): string | null => {
    if (!bucket || bucket.windows.length === 0) return null;
    const parts = bucket.windows.map((w) => {
      const rate =
        w.drainRatePerHour !== null && w.drainRatePerHour > 0 ? `${w.drainRatePerHour.toFixed(1)}%/h` : '0%/h';
      const reset = w.secondsUntilReset !== null ? `, resets in ${fmtDurationShort(w.secondsUntilReset)}` : '';
      const warn = w.willExceedBeforeReset && w.hoursToLimit !== null ? ` [hits cap in ~${w.hoursToLimit}h]` : '';
      return `${w.label} ${w.usedPercent}% used (${rate}${reset})${warn}`;
    });
    return `${label}${planSuffix}: ${parts.join(' | ')}`;
  };
  const plan = q.planType ? ` (${q.planType})` : '';
  const rows = [
    q.available ? fmtBucket('Codex', q.primary, plan) : null,
    q.geminiAvailable ? fmtBucket('Gemini', q.gemini) : null,
    q.claudeAvailable ? fmtBucket('Claude', q.claude) : null,
  ].filter(Boolean) as string[];
  if (rows.length === 0) return null;
  const postureLines = formatQuotaPostureLines(q, policy);
  const forecastLine = formatHeadroomForecastLine(q, policy);
  return [`Quota — ${rows.join(' || ')}`, ...postureLines, ...(forecastLine ? [forecastLine] : [])].join('\n');
}

function artifactLabel(a: SwarmArtifact): string {
  const version = a.tag ? ` ${a.tag} v${a.version}` : '';
  return `${a.id} [${a.kind}${version}] @${a.worker}: ${a.title}${a.flagged ? ' (flagged)' : ''}`;
}

function formatMessage(m: BoardMessage): string {
  const channel = m.channel && m.channel !== 'main' ? '#' + m.channel + ' ' : '';
  const attachments = m.attachments?.map(a =>
    `${a.kind}:${a.artifactId ?? a.id ?? a.path ?? a.title ?? '?'}${a.caption ? ' ' + a.caption : ''}`);
  return `#${m.seq} [${channel}@${m.agent}]: ${m.text}${attachments?.length ? ' [attachments: ' + attachments.join(', ') + ']' : ''}`;
}

function omittedNote(count: number): string {
  return `${count} killed worker(s) omitted. Set include_killed=true to show them.`;
}

function visibleGroups(sw: NonNullable<SwarmSnapshot['swarm']>, includeKilled = false) {
  if (includeKilled) return sw.groups;
  const live = new Set(sw.members.filter(m => !m.killed && m.status !== 'killed').map(m => m.group));
  return sw.groups.filter(g => live.has(g.id));
}

function summarizeSnapshotForModel(snap: SwarmSnapshot, opts: StatusOptions, policy?: QuotaPolicyConfig): string {
  const { include_killed: includeKilled, include_other_swarms: fleet, compact } = opts;
  const agy = snap.runtimes?.gemini;
  const claudeBin = snap.runtimes?.claude;
  const gemini = `Gemini: ${agy?.available ? 'agy ' + (agy.version ?? '?') : 'not installed'}`;
  const claude = `Claude: ${claudeBin?.available ? 'claude ' + (claudeBin.version ?? '?') : 'not installed'}`;
  if (!snap.swarm) {
    const ver = snap.codex ? `codex ${snap.codex.version}` : 'codex idle';
    const info = [
      compact ? null : ver,
      compact ? null : gemini,
      compact ? null : claude,
      fleet ? `${snap.swarms.length} total swarm(s)` : null,
    ].filter(Boolean);
    const base = `No active Codex swarm selected${info.length ? ' (' + info.join(', ') + ')' : ''}. Call codex_swarm_init to start one.`;
    const quotaLine = compact ? null : summarizeQuotaLine(snap, policy);
    return quotaLine ? `${base}\n${quotaLine}` : base;
  }
  const live = snap.swarm.members.filter(m => !m.killed && m.status !== 'killed');
  const active = live.filter(m => m.status === 'working' || m.status === 'starting').length;
  const waiting = live.filter(m => m.status === 'waiting').length;
  const lines = [
    `Swarm "${snap.swarm.title}" (${snap.swarm.id})`,
    !compact && `Workspace: ${snap.swarm.workspaceDir}`,
    !compact && snap.swarm.conversationId && `Orchestrator Conversation: ${snap.swarm.conversationId}`,
    !compact && `Codex: ${snap.codex ? `${snap.codex.version} (${snap.codex.source})` : 'initializing'}`,
    !compact && gemini,
    !compact && claude,
    `Board head: #${snap.swarm.head} | Workers: ${live.length} live, ${active} working, ${waiting} waiting, ${snap.swarm.approvals.length} pending approval(s)${snap.swarm.budgetGuard && snap.swarm.budgetGuard !== 'off' ? ` | budget_guard=${snap.swarm.budgetGuard}` : ''}`,
    fleet && `Swarms: ${snap.swarms.length} total`,
  ].filter(Boolean) as string[];
  if (!compact) {
    const { locks, proposals, contracts, artifacts } = snap.swarm;
    const pending = proposals?.filter(p => p.status === 'pending');
    if (locks?.length) lines.push(`Active locks: ${locks.length} (${locks.map(l => l.name).join(', ')})`);
    if (pending?.length) lines.push(`Pending split proposals: ${pending.length} (${pending.map(p => p.id).join(', ')})`);
    if (contracts?.length) lines.push(`Pinned contracts: ${contracts.length}`);
    if (artifacts?.length) lines.push(`Artifacts: ${artifacts.length}`);
  }
  for (const m of includeKilled ? snap.swarm.members : live) {
    const grp = m.group ? ` #${m.group}` : '';
    const status = m.status + (m.paused ? ' [PAUSED]' : '');
    if (compact) {
      const activity = (m.error || m.activity || '').replace(/\s+/g, ' ').trim();
      lines.push(`- @${m.name}${grp} ${status} · ${m.steps} steps${activity ? ' · ' + truncateString(activity, 80) : ''}`);
      continue;
    }
    const wt = m.branchName ? ` [${m.branchName}]` : '';
    const foc = m.focus ? ` (${m.focus})` : '';
    const ctxUsed = m.tokenUsage?.contextUsed ?? 0;
    const ctxMax = m.tokenUsage?.contextMax ?? null;
    const ctx =
      ctxMax && ctxMax > 0
        ? `, ctx=${Math.round(ctxUsed / 1000)}k/${Math.round(ctxMax / 1000)}k (${Math.round((ctxUsed / ctxMax) * 100)}%)`
        : ctxUsed > 0
          ? `, ctx=${Math.round(ctxUsed / 1000)}k`
          : '';
    const wake = m.wakeMode !== 'mentions' ? `, wake=${m.wakeMode}` : '';
    const tierFlag = m.serviceTier === 'fast' ? ', fast' : '';
    const act = m.activity ? ` — ${m.activity}` : '';
    const labels = [
      m.tier === 'sub_orchestrator' ? 'lead' : m.tier === 'overseer' ? 'overseer' : '',
      m.runtime === 'gemini' ? 'gemini' : m.runtime === 'claude' ? 'claude' : '',
      m.parent ? `parent=@${m.parent}` : '',
      m.overseerMode ? `overseerMode=${m.overseerMode}` : '',
    ].filter(Boolean);
    lines.push(`- @${m.name}${grp}${labels.length ? ' ' + labels.join(' ') : ''} (${m.model}, ${m.effort}${tierFlag}, ${status}${wt}${ctx}${wake}, steps=${m.steps})${foc}${act}`);
  }
  const omitted = snap.swarm.members.length - live.length;
  if (!compact && !includeKilled && omitted) lines.push(omittedNote(omitted));
  for (const a of snap.swarm.approvals) {
    lines.push(`- Approval ${a.id} (@${a.worker}): ${truncateString(a.summary, compact ? 100 : 300)}`);
  }
  if (snap.swarm.systemAttention && snap.swarm.systemAttention.length > 0) {
    lines.push('System alerts:');
    for (const a of snap.swarm.systemAttention) {
      lines.push(`- [${a.kind.toUpperCase()}] ${compact ? truncateString(a.summary, 120) : a.summary}`);
    }
  }
  const groups = visibleGroups(snap.swarm, includeKilled);
  if (!compact && groups.length > 0) {
    lines.push(
      `Groups: ${groups.map((g) => `#${g.id}${g.description ? ` (${g.description})` : ''}`).join(', ')}`,
    );
  }
  const quotaLine = compact ? null : summarizeQuotaLine(snap, policy);
  if (quotaLine) lines.push(quotaLine);
  if (!compact && fleet && snap.storageStats) {
    const kb = Math.round(snap.storageStats.diskBytes / 1024);
    lines.push(
      `Storage: ${kb} KB across ${snap.storageStats.swarms} swarm(s) (${snap.storageStats.loadedBoards} board(s) in RAM, ${snap.storageStats.worktreeCount} worktree(s))`,
    );
  }
  const footer = buildFooterHint(snap);
  if (footer) lines.push(footer);
  return lines.join('\n');
}

function summarizeFleetForModel(snap: SwarmSnapshot, policy?: QuotaPolicyConfig): string {
  const activeSwarms = snap.swarms.filter((s) => !s.archived && (s.activeCount > 0 || s.approvalCount > 0));
  const totalWorking = snap.swarms.reduce((acc, s) => acc + s.activeCount, 0);
  const lines = [
    `Agy-Codex-Swarms Command Center (${snap.codex ? `codex ${snap.codex.version}` : 'codex idle'})`,
    `Swarms: ${snap.swarms.length} total (${activeSwarms.length} active) | Working Codex agents: ${totalWorking} | Pending approvals: ${snap.allApprovals.length}`,
  ];
  const quotaLine = summarizeQuotaLine(snap, policy);
  if (quotaLine) lines.push(quotaLine);
  for (const s of snap.swarms.slice(0, 12)) {
    const conv = s.conversationId ? ` conv=${s.conversationId}` : '';
    lines.push(
      `- [${s.archived ? 'archived' : s.activeCount > 0 ? 'active' : 'idle'}] "${s.title}" (${s.id}${conv}) — ${s.activeCount} working, ${s.waitingCount} waiting, ${s.approvalCount} approval(s), ${s.postCount} posts`,
    );
  }
  return lines.join('\n');
}

export const MAX_MCP_RESPONSE_BYTES = 240 * 1024;
export const MAX_MCP_UI_RESPONSE_BYTES = 360 * 1024;
const MAX_MCP_IMAGE_BASE64_BYTES = 3 * 1024 * 1024;
const DEFAULT_UI_TAIL = 80;
const fleetSnapshot = { tail: DEFAULT_UI_TAIL, includeMemberStates: false, includeOtherSwarms: true };
const newestFirst = new Set(['swarms', 'artifacts', 'allApprovals', 'approvals']);

function truncateString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const omitted = value.length - maxChars;
  return `${value.slice(0, Math.max(0, maxChars))}… [truncated ${omitted} chars]`;
}

function truncateTextByBytes(value: string, maxBytes: number, suffix: string): string {
  // MCP transports JSON. Count escaped newlines, quotes and controls in the
  // frame budget, excluding the surrounding quotes already in the envelope.
  if (value.length <= maxBytes && jsonBytes(value) - 2 <= maxBytes) return value;
  const suffixBytes = jsonBytes(suffix) - 2;
  if (suffixBytes > maxBytes) return '';
  const budget = Math.max(0, maxBytes - suffixBytes);
  let lo = 0;
  let hi = Math.min(value.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(value.slice(0, mid)) - 2 <= budget) lo = mid;
    else hi = mid - 1;
  }
  return value.slice(0, lo) + suffix;
}

function shrinkValue(
  val: unknown,
  opts: { maxStr: number; maxArr: number; depth?: number },
  key = '',
): unknown {
  const depth = opts.depth ?? 0;
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return truncateString(val, opts.maxStr);
  if (typeof val !== 'object') return val;
  if (depth >= 7) return '[truncated]';
  if (Array.isArray(val)) {
    // Board messages and worker events are chronological. Fleet and report lists put newest first.
    const keep = val.length <= opts.maxArr ? val
      : newestFirst.has(key) ? val.slice(0, opts.maxArr) : val.slice(-opts.maxArr);
    return keep.map((item) => shrinkValue(item, { ...opts, depth: depth + 1 }));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = shrinkValue(v, { ...opts, depth: depth + 1 }, k);
  }
  return out;
}

function compactMemberForStatus(m: SwarmMember & { unread?: number }): Record<string, unknown> {
  return {
    name: m.name,
    role: m.role,
    tier: m.tier,
    runtime: m.runtime,
    group: m.group,
    parent: m.parent,
    overseerMode: m.overseerMode,
    focus: m.focus ? truncateString(m.focus, 240) : m.focus,
    model: m.model,
    effort: m.effort,
    serviceTier: m.serviceTier,
    status: m.status,
    paused: m.paused,
    lastEventAt: m.lastEventAt,
    wakeMode: m.wakeMode,
    sandbox: m.sandbox,
    workspaceMode: m.workspaceMode,
    branchName: m.branchName,
    worktreePath: m.worktreePath,
    steps: m.steps,
    posts: m.posts,
    unread: m.unread ?? 0,
    tokenUsage: m.tokenUsage,
    activity: m.activity ? truncateString(m.activity, 200) : m.activity,
    activityKind: m.activityKind,
    error: m.error ? truncateString(m.error, 300) : m.error,
    errorKind: m.errorKind,
    gateStatus: m.gateStatus,
    killed: m.killed,
    updatedAt: m.updatedAt,
  };
}

function compactSnapshotForStatus(snap: SwarmSnapshot, opts: StatusOptions): Record<string, unknown> {
  const { include_killed: includeKilled, include_other_swarms: fleet, compact } = opts;
  const sw = snap.swarm;
  const summaries = fleet ? snap.swarms : snap.swarms.filter(s => s.id === sw?.id);
  const approvals = fleet ? snap.allApprovals : snap.allApprovals.filter(a => a.swarmId === sw?.id);
  const swarms = summaries.slice(0, 30).map((s) => ({
    id: s.id,
    title: s.title,
    conversationId: s.conversationId,
    archived: s.archived,
    workerCount: s.workerCount,
    activeCount: s.activeCount,
    waitingCount: s.waitingCount,
    erroredCount: s.erroredCount,
    approvalCount: s.approvalCount,
    postCount: s.postCount,
    artifactCount: s.artifactCount,
    pendingProposalCount: s.pendingProposalCount,
    updatedAt: s.updatedAt,
  }));
  const base = {
    etag: snap.etag,
    conversationId: snap.conversationId,
    activeSwarmId: fleet ? snap.activeSwarmId : sw?.id ?? null,
    swarms,
    ...(fleet && { totalSwarms: snap.swarms.length }),
    allApprovals: approvals.slice(0, 25).map(a => compact
      ? { id: a.id, swarmId: a.swarmId, worker: a.worker, kind: a.kind, summary: truncateString(a.summary, 100) } : a),
    ...(!compact && {
      codex: snap.codex,
      codexConnected: snap.codexConnected,
      geminiConnected: snap.geminiConnected,
      claudeConnected: snap.claudeConnected,
      runtimes: snap.runtimes,
      ...(fleet && { storageStats: snap.storageStats }),
      quota: snap.quota,
    }),
  };
  if (!sw) return { ...base, swarm: null };
  const visibleMembers = includeKilled
    ? sw.members
    : sw.members.filter((m) => !m.killed && m.status !== 'killed');
  const killedOmittedCount = sw.members.length - visibleMembers.length;
  const groups = visibleGroups(sw, includeKilled);
  const groupIds = new Set(groups.map(g => g.id));
  const pendingProposals = (sw.proposals ?? []).filter((p) => p.status === 'pending');
  return {
    ...base,
    swarm: {
      id: sw.id,
      title: sw.title,
      ...(!compact && { workspaceDir: sw.workspaceDir, worktreeRoot: sw.worktreeRoot }),
      conversationId: sw.conversationId,
      conversationTitle: sw.conversationTitle,
      archived: sw.archived,
      hierarchical: sw.hierarchical,
      hierarchy: sw.hierarchy,
      head: sw.head,
      totalMessages: sw.totalMessages ?? sw.messages.length,
      groups: compact ? groups.map(({ id }) => ({ id })) : groups,
      channels: compact ? undefined : sw.channels?.filter(c => c.kind !== 'team' || includeKilled || groupIds.has(c.id)),
      members: compact ? visibleMembers.map(({ name, group, status, steps, paused, unread }) =>
        ({ name, group, status, steps, paused, unread })) : visibleMembers.map(compactMemberForStatus),
      ...(killedOmittedCount > 0 ? { killedOmittedCount } : {}),
      locks: sw.locks ?? [],
      approvals: compact ? sw.approvals.map(({ id, worker, kind, summary }) =>
        ({ id, worker, kind, summary: truncateString(summary, 100) })) : sw.approvals,
      systemAttention: compact ? (sw.systemAttention ?? []).map(({ worker, kind, summary }) =>
        ({ worker, kind, summary: truncateString(summary, 120) })) : sw.systemAttention ?? [],
      artifactCount: sw.artifacts?.length ?? 0,
      contractCount: sw.contracts?.length ?? 0,
      proposalCount: sw.proposals?.length ?? 0,
      pendingProposals: pendingProposals.slice(0, 10).map((p) => ({
        id: p.id,
        proposer: p.proposer,
        rationale: truncateString(p.rationale, 240),
        sliceCount: p.slices.length,
        conflicts: p.conflicts,
      })),
    },
  };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function compactKilledMemberForUi(m: SwarmMember): Record<string, unknown> {
  return {
    name: m.name,
    role: m.role,
    group: m.group,
    focus: m.focus ? truncateString(m.focus, 100) : m.focus,
    runtime: m.runtime,
    tier: m.tier,
    parent: m.parent,
    model: m.model,
    effort: m.effort,
    status: m.status,
    killed: true,
    steps: m.steps,
    posts: m.posts,
    tokenUsage: m.tokenUsage,
    queuedMessages: [],
  };
}

function compactSnapshotForUi(snap: SwarmSnapshot, budget: number): Record<string, unknown> {
  const sw = snap.swarm;
  const swarms = snap.swarms.slice(0, 30).map(({ killedPreviews, edges, workerPreviews, ...s }) => ({
    ...s,
    edges: s.archived ? [] : (edges?.slice(-20) ?? []),
    workerPreviews: s.archived ? [] : (workerPreviews?.slice(0, 24) ?? []),
  }));
  const killedCount = sw ? sw.members.filter((m) => m.killed).length : 0;
  const payload = {
    ...snap,
    swarms,
    swarm: sw && {
      ...sw,
      members: sw.members.map((m) =>
        m.killed && killedCount > 8
          ? compactKilledMemberForUi(m)
          : {
              ...m,
              lastAssistantMessage: m.lastAssistantMessage ? truncateString(m.lastAssistantMessage, 600) : m.lastAssistantMessage,
              queuedMessages: m.queuedMessages.slice(-5).map((q) => truncateString(q, 300)),
            },
      ),
      messages: sw.messages.slice(-DEFAULT_UI_TAIL).map(({ memberStates, memberStatesIsDelta, ...m }) => ({
        ...m, text: truncateString(m.text, 8000),
      })),
      artifacts: (sw.artifacts ?? []).slice(0, 80).map((a) => ({
        ...a,
        summary: a.summary ? truncateString(a.summary, 600) : a.summary,
      })),
    },
  };
  const detail = payload.swarm;
  if (sw && detail) {
    // Measure the roster and fleet once, reserving space for a possible delta
    // reset. The array byte counts below already include their own brackets.
    const fixedBytes = jsonBytes({
      ...payload,
      swarm: { ...detail, messages: [], artifacts: [], delta: false, messagesOffset: Number.MAX_SAFE_INTEGER },
    }) - 4;
    for (const limit of [DEFAULT_UI_TAIL, 40, 15, 5]) {
      detail.messages = detail.messages.slice(-limit);
      if (limit < DEFAULT_UI_TAIL) detail.artifacts = detail.artifacts.slice(0, limit <= 15 ? 10 : 30);
      if (detail.messages.length < sw.messages.length) {
        // A shortened delta would leave a gap if appended to the previous poll.
        detail.delta = false;
        detail.messagesOffset = (sw.totalMessages ?? sw.messages.length) - detail.messages.length;
      }
      if (fixedBytes < budget && fixedBytes + jsonBytes(detail.messages) + jsonBytes(detail.artifacts) <= budget) {
        return payload;
      }
    }
  } else if (jsonBytes(payload) <= budget) return payload;

  // Intermediate compaction: trim idle fleet edges and heavy drawer metadata while
  // keeping workerPreviews and active fleet edges intact across the Command Center.
  const preservedFleet = {
    ...payload,
    swarms: swarms.map((s) => ({
      ...s,
      edges: s.activeCount > 0 ? s.edges.slice(-12) : [],
      workerPreviews: s.workerPreviews.slice(0, 16),
    })),
    swarm: detail && {
      ...detail,
      contracts: [],
      edges: [],
      artifacts: detail.artifacts.slice(0, 15),
      messages: detail.messages.slice(-15),
      members: sw!.members.map((m) => (m.killed ? compactKilledMemberForUi(m) : compactMemberForStatus(m))),
    },
  };
  if (jsonBytes(preservedFleet) <= budget) return preservedFleet;

  // Fleet previews, contracts or approval details alone may exceed a frame.
  // Preserve the selected board and fleet before the generic guard drops objects.
  const lean = shrinkValue({
    ...payload,
    swarms: swarms.map(s => ({ ...s, workerPreviews: [], edges: [] })),
    swarm: detail && {
      ...detail, contracts: [], edges: [],
      members: sw!.members.filter(m => !m.killed).map(compactMemberForStatus),
    },
    _truncated: true,
  }, { maxStr: 400, maxArr: 30 }) as Record<string, unknown>;
  if (jsonBytes(lean) <= budget) return lean;

  // Fixed-size fallback for pathological nested metadata. Keep drawer IDs, counts
  // and the latest messages so the Center can render and continue polling.
  return shrinkValue({
    etag: snap.etag, activeSwarmId: snap.activeSwarmId, conversationId: snap.conversationId,
    codex: null, codexConnected: snap.codexConnected, models: [], allApprovals: [], _truncated: true,
    swarms: swarms.map(s => ({
      id: s.id, title: s.title, workspaceDir: s.workspaceDir, archived: s.archived, updatedAt: s.updatedAt,
      workerCount: s.workerCount, activeCount: s.activeCount, waitingCount: s.waitingCount,
      erroredCount: s.erroredCount, approvalCount: s.approvalCount, postCount: s.postCount,
      groups: [], workerPreviews: [], edges: [], lastPost: null,
    })),
    swarm: detail && {
      id: detail.id, title: detail.title, workspaceDir: detail.workspaceDir, head: detail.head,
      totalMessages: detail.totalMessages, messagesOffset: detail.messagesOffset, delta: detail.delta,
      messages: detail.messages.map(({ seq, agent, time, text }) => ({ seq, agent, time, text, mentions: [], all: false })),
      groups: [], members: [], edges: [], approvals: [],
    },
  }, { maxStr: 160, maxArr: 30 }) as Record<string, unknown>;
}

function uiSnapshotResult(snap: SwarmSnapshot, summary = 'ok', result?: Record<string, unknown>) {
  const text = truncateString(summary, 8000);
  // Archive, approval and other control actions may return an entire roster or diff.
  if (result && jsonBytes(result) > 24 * 1024) {
    result = shrinkValue(result, { maxStr: 400, maxArr: 10 }) as Record<string, unknown>;
    if (jsonBytes(result) > 24 * 1024) result = { _truncated: true };
  }
  const wrap = (snapshot: Record<string, unknown>) => result ? { result, snapshot } : snapshot;
  const overhead = jsonBytes({ content: [{ type: 'text', text }], structuredContent: wrap({}) });
  const snapshot = compactSnapshotForUi(snap, MAX_MCP_UI_RESPONSE_BYTES - overhead);
  return okJson(text, wrap(snapshot), MAX_MCP_UI_RESPONSE_BYTES);
}

function compactWorkerDetailForMcp(
  detail: {
    member: SwarmMember;
    events: WorkerEvent[];
    liveDraft: string;
    diff: WorktreeDiffResult | null;
    approvals: unknown[];
  },
  includeDiff: boolean,
): Record<string, unknown> {
  const maxEventDetail = 1500;
  return {
    member: {
      ...detail.member,
      lastAssistantMessage: detail.member.lastAssistantMessage
        ? truncateString(detail.member.lastAssistantMessage, 4000)
        : detail.member.lastAssistantMessage,
      queuedMessages: detail.member.queuedMessages.slice(-5).map((q) => truncateString(q, 300)),
    },
    events: detail.events.map((e) => ({
      ...e,
      summary: truncateString(e.summary, 500),
      detail: e.detail ? truncateString(e.detail, maxEventDetail) : e.detail,
    })),
    liveDraft: truncateString(detail.liveDraft, 2500),
    diff: detail.diff
      ? {
          ...detail.diff,
          statusShort: truncateString(detail.diff.statusShort, 6000),
          stat: truncateString(detail.diff.stat, 8000),
          changedFiles: detail.diff.changedFiles.slice(0, 200),
          diff: includeDiff ? truncateString(detail.diff.diff, 40000) : '',
        }
      : null,
    approvals: detail.approvals,
  };
}

export function boundMcpResult(
  summaryText: string,
  payload: Record<string, unknown>,
  opts: { maxBytes?: number; hint?: string } = {},
) {
  const maxBytes = opts.maxBytes ?? MAX_MCP_RESPONSE_BYTES;
  const hint =
    opts.hint ??
    'Response truncated to stay within MCP stdio frame limit. Use limit, since_seq, offset, or channel filters to paginate.';

  const build = (text: string, structuredContent: Record<string, unknown>) => ({
    content: [{ type: 'text' as const, text }],
    structuredContent,
  });

  const initial = build(summaryText, payload);
  const initialBytes = jsonBytes(initial);
  if (initialBytes <= maxBytes) return initial;

  // Stage 1: shrink structuredContent strings/arrays while preserving full summary if it fits.
  const shrunk1 = {
    ...(shrinkValue(payload, { maxStr: 1600, maxArr: 50 }) as Record<string, unknown>),
    _truncated: true,
    _originalBytes: initialBytes,
    _hint: hint,
  };
  const stage1Text = `${summaryText}\n\n[Note: structured payload trimmed from ${Math.round(initialBytes / 1024)} KB to stay within MCP stdio frame limit.]`;
  const stage1 = build(stage1Text, shrunk1);
  if (jsonBytes(stage1) <= maxBytes) return stage1;

  // Stage 2: tighter cap on both summaryText and structuredContent.
  const textNotice = `\n\n… [${hint}]`;
  const textBudget2 = Math.floor(maxBytes * 0.42);
  const stage2Text = truncateTextByBytes(summaryText, textBudget2, textNotice);
  const shrunk2 = {
    ...(shrinkValue(payload, { maxStr: 400, maxArr: 20 }) as Record<string, unknown>),
    _truncated: true,
    _originalBytes: initialBytes,
    _hint: hint,
  };
  const stage2 = build(stage2Text, shrunk2);
  if (jsonBytes(stage2) <= maxBytes) return stage2;

  // Stage 3 (guaranteed hard ceiling): keep only scalar metadata in structuredContent + capped summaryText.
  const minimalStructured: Record<string, unknown> = {
    truncated: true,
    originalBytes: initialBytes,
    maxBytes,
    hint,
  };
  for (const [k, v] of Object.entries(payload)) {
    if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      minimalStructured[k] = v;
    } else if (typeof v === 'string') {
      minimalStructured[k] = truncateString(v, 160);
    }
  }
  const metadata = jsonBytes(build('', minimalStructured)) <= maxBytes
    ? minimalStructured : { truncated: true, originalBytes: initialBytes };
  const finalTextBudget = maxBytes - jsonBytes(build('', metadata));
  return build(truncateTextByBytes(summaryText, finalTextBudget, textNotice), metadata);
}

function okJson(summaryText: string, payload: Record<string, unknown>, maxBytes = MAX_MCP_RESPONSE_BYTES) {
  return boundMcpResult(summaryText, payload, { maxBytes });
}

function errResult(err: unknown) {
  const msg = truncateString(err instanceof Error ? err.message : String(err), 8192);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Error: ${msg}` }],
  };
}

function required(value: string | undefined, key: string, action: string): string {
  if (!value?.trim()) throw new Error(`${key} is required for ${action}.`);
  return value;
}

async function controlTargets(
  args: { action: string; worker?: string; workers?: string[] },
  run: (worker: string) => Promise<ReturnType<typeof okJson>>,
) {
  if (!args.workers) return run(required(args.worker, 'worker', args.action));
  const results = [];
  const lines = [];
  for (const worker of new Set(args.workers)) {
    try {
      const res = await run(worker);
      results.push({ worker, ...res.structuredContent });
      lines.push(`@${worker}: ${res.content[0].text}`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      results.push({ worker, error });
      lines.push(`@${worker}: Error: ${error}`);
    }
  }
  return okJson(lines.join('\n'), { results });
}

async function sharedControl(orchestrator: SwarmOrchestrator, args: {
  action: string;
  swarm_id?: string;
  worker?: string;
  text?: string;
  lock_name?: string;
  proposal_id?: string;
  skip_slices?: number[];
  overrides?: z.infer<typeof splitOverrides>;
}) {
  const { action, swarm_id: swarmId, text: reason } = args;
  if (action === 'handoff' || action === 'bypass_gate') {
    const worker = required(args.worker, 'worker', action);
    if (action === 'handoff') {
      const result = await orchestrator.handoffWorker({ swarmId, worker, reason });
      return okJson(`Handed off @${worker} to thread ${result.threadId}.`, result);
    }
    return okJson(`Bypassed completion gate for @${worker}.`, orchestrator.bypassGate({ swarmId, worker, reason }));
  }
  if (action === 'unlock') {
    const result = orchestrator.unlockResource({ swarmId, name: required(args.lock_name, 'lock_name', action) });
    return okJson(result.note, result);
  }
  if (action === 'approve_split' || action === 'reject_split') {
    const proposalId = required(args.proposal_id, 'proposal_id', action);
    const overrides = args.overrides;
    const result = action === 'reject_split'
      ? orchestrator.rejectSplit({ swarmId, proposalId, reason })
      : await orchestrator.approveSplit({
          swarmId, proposalId, skipSlices: args.skip_slices,
          overrides: overrides && {
            model: overrides.model, effort: overrides.effort, runtime: overrides.runtime,
            workspace: overrides.workspace, ownershipMode: overrides.ownership_mode,
          },
        });
    const spawned = result.spawnedWorkers?.length ? ` Spawned: ${result.spawnedWorkers.join(', ')}.` : '';
    return okJson(`Split ${proposalId} ${result.status}.${spawned}`, result);
  }
}

export function createAgyCodexSwarmsMcpServer(opts: {
  orchestrator: SwarmOrchestrator;
  centerHtmlPath?: string;
}): McpServer {
  const { orchestrator, centerHtmlPath } = opts;

  const server = new McpServer(
    {
      name: 'agy-codex-swarms',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // Automatically record local Antigravity (Gemini) coordinator dialogue activity whenever
  // the local host chat invokes any codex_swarm_* coordination tool (excluding passive UI opens).
  const rawRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, cb: (...cbArgs: unknown[]) => unknown) => {
    if (name.startsWith('codex_swarm_') && name !== 'codex_swarm_center') {
      return rawRegisterTool(name, config as never, ((...cbArgs: unknown[]) => {
        orchestrator.noteCoordinatorActivity();
        return cb(...cbArgs);
      }) as never);
    }
    return rawRegisterTool(name, config as never, cb as never);
  }) as typeof server.registerTool;

  // =========================================================================
  // Global Sidebar MCP App Resource (Fleet Command Center)
  // =========================================================================
  registerAppResource(
    server,
    'Command Center',
    CENTER_APP_URI,
    {
      description: 'Global sidebar Command Center monitoring all active and recent swarms, cross-swarm approvals, fleet quota, Portfolio HQ, and user manual.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: CENTER_APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadUiHtml(
            'center.html',
            centerHtmlPath || process.env.AGY_CODEX_SWARMS_CENTER_HTML || process.env.OAISWARM_CENTER_HTML,
          ),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    }),
  );

  // =========================================================================
  // Global Command Center Entrypoint (Left Sidebar ONLY)
  // =========================================================================
  server.registerTool(
    'codex_swarm_center',
    {
      title: 'Command Center',
      description:
        'Open the global Command Center showing all active/recent swarms, cross-swarm approvals, fleet worker health, Portfolio HQ, and usage manual across conversations.',
      inputSchema: strictInput({
        swarm_id: z.string().optional().describe('Optional swarm ID to inspect in the center drawer.'),
      }),
      _meta: {
        [RESOURCE_URI_META_KEY]: CENTER_APP_URI,
        ui: {
          resourceUri: CENTER_APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'global', title: 'Command Center' }],
        },
      },
    },
    async (args) => {
      try {
        try {
          await orchestrator.ensureCodexReady();
          await orchestrator.refreshQuota(false);
        } catch {
          // Center opens even before codex app-server connects
        }
        const snap = orchestrator.getSnapshot({
          ...fleetSnapshot,
          swarmId: args.swarm_id ?? null,
          includeSwarmDetail: Boolean(args.swarm_id),
        });
        return uiSnapshotResult(snap, summarizeFleetForModel(snap, orchestrator.getQuotaPolicy()));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // =========================================================================
  // Model-facing Coordinator Tools (for Gemini 4 Neon inside each chat)
  // =========================================================================

  // 1. Open / surface the per-chat Sidecar link & current chat swarm status
  server.registerTool(
    'codex_swarm_open',
    {
      title: 'Codex Swarm Panel Info',
      description:
        `Inspect or bind the current conversation’s Codex Swarm and get the clickable Antigravity side-pane pill link (${SIDECAR_PILL}).`,
      inputSchema: strictInput({
        swarm_id: z.string().optional().describe('Optional existing swarm ID.'),
        conversation_id: z
          .string()
          .optional()
          .describe('Current Antigravity conversation ID so the per-chat side pane binds to this swarm.'),
        conversation_title: z.string().optional().describe('Optional human-readable title of this orchestrator chat.'),
        ...statusOptions,
      }),
    },
    async (args) => {
      try {
        try {
          await orchestrator.ensureCodexReady();
        } catch {
          // Non-fatal
        }
        if (args.swarm_id && args.conversation_id) {
          orchestrator.store.bindConversation(args.swarm_id, args.conversation_id, args.conversation_title);
        }
        const snap = orchestrator.getSnapshot({
          ...scopedSnapshot,
          swarmId: args.swarm_id ?? null,
          conversationId: args.conversation_id ?? null,
          includeOtherSwarms: Boolean(args.include_other_swarms),
        });
        const summary = [
          summarizeSnapshotForModel(snap, args, orchestrator.getQuotaPolicy()),
          '',
          `Tip: Include \`${SIDECAR_PILL}\` in your reply to surface a one-click pill that opens this conversation’s Codex Swarm side pane.`,
        ].join('\n');
        return okJson(summary, {
          ...compactSnapshotForStatus(snap, args),
          sidecarPill: SIDECAR_PILL,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. List Codex models & active Codex binary version
  server.registerTool(
    'codex_swarm_models',
    {
      title: 'List Codex, Gemini, and Claude Models',
      description: 'List local Codex, Gemini (agy), and Claude Code runtime availability and model reasoning efforts.',
      inputSchema: strictInput({
        include_hidden: z.boolean().optional().describe('Include hidden/internal models.'),
      }),
    },
    async (args) => {
      try {
        const res = await orchestrator.listModels(Boolean(args.include_hidden));
        const lines = [
          ...Object.values(res.runtimes).flatMap((info) => [
            `${info.runtime}: ${info.available ? 'available' : 'not-found'} (${info.version ?? '?'}) ${info.path ?? ''}`,
            ...res.models.filter((m) => (m.runtime ?? 'codex') === info.runtime).map((m) =>
              `- [${info.runtime}] ${m.id}${m.isDefault ? ' [default]' : ''} (${m.displayName}) — default effort ${m.defaultReasoningEffort}, supported ${m.supportedReasoningEfforts.join(', ')}`),
          ]),
        ];
        return okJson(lines.join('\n'), res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. Initialize / bind a swarm to the current orchestrator conversation
  server.registerTool(
    'codex_swarm_init',
    {
      title: 'Initialize Codex Swarm',
      description:
        'Create a new Codex swarm session bound to the current Antigravity conversation and workspace directory, or rename/rebind an existing swarm.',
      inputSchema: strictInput({
        title: z.string().describe('Short descriptive title for the swarm.'),
        workspace_dir: z
          .string()
          .describe('Absolute path to the workspace/repository root that Codex workers operate on.'),
        worktree_root: z.string().optional().describe('Optional absolute directory for this swarm’s worker worktrees.'),
        conversation_id: z
          .string()
          .optional()
          .describe('Current Antigravity Conversation ID (from user_information) so the side pane binds strictly to this chat.'),
        conversation_title: z
          .string()
          .optional()
          .describe('Optional short label for this orchestrator chat shown in the global Command Center.'),
        hierarchy: hierarchy.optional().describe('Enable team channels and set delegation budgets.'),
        budget_guard: budgetGuard.optional().describe('Quota guardrail mode for spawns: "off" (default), "warn" (emit posture warnings), or "enforce" (auto-reroute / cap CONSERVATION_MODE / freeze CRITICAL_SURVIVAL_MODE).'),
        auto_compact: z.boolean().optional().describe('Optional early 78% between-turn compaction trigger (default false; Codex and agy already run native auto-compaction).'),
        share_deps: shareDeps.optional().describe('Worktree dependency bridging: "junction" (default, bridges root & monorepo node_modules + .venv), "node_path", or "none".'),
        share_paths: z.array(z.string()).optional().describe('Optional extra relative directories (e.g. read-only assets, dist caches, .venv) to junction into isolated worktrees.'),
        groups: z
          .array(
            strictInput({
              id: z.string().describe('Lowercase group slug, e.g. "backend", "frontend", "qa".'),
              label: z.string().optional().describe('Human-readable group title.'),
              description: z.string().optional().describe('What this workstream group owns.'),
            }),
          )
          .optional()
          .describe('Optional initial workstream groups so workers can be organized and addressed via @#<group>.'),
        swarm_id: z.string().optional().describe('Optional existing swarm ID to re-select/rename.'),
      }),
    },
    async (args) => {
      try {
        if (!orchestrator.codex.isConnected()) await orchestrator.ensureCodexReady().catch(() => {});
        const swarm = orchestrator.initSwarm({
          hierarchy: args.hierarchy ? policyFromInput(args.hierarchy) : undefined,
          budgetGuard: args.budget_guard,
          autoCompact: args.auto_compact,
          shareDeps: args.share_deps,
          sharePaths: args.share_paths,
          title: args.title,
          workspaceDir: args.workspace_dir,
          worktreeRoot: args.worktree_root,
          swarmId: args.swarm_id,
          conversationId: args.conversation_id,
          conversationTitle: args.conversation_title,
          groups: args.groups,
        });
        const { id, title, workspaceDir, worktreeRoot, conversationId, conversationTitle, archived } = swarm;
        return okJson(
          `Initialized Codex Swarm "${swarm.title}" (id=${swarm.id}${swarm.conversationId ? `, conv=${swarm.conversationId}` : ''}) in ${swarm.workspaceDir}. Emit ${SIDECAR_PILL} in your message so the user can open the live side pane in one click.`,
          {
            activeSwarmId: id, conversationId,
            swarm: {
              id, title, workspaceDir, worktreeRoot, conversationId, conversationTitle, archived,
              head: orchestrator.store.getHeadSeq(id),
              groups: Object.values(swarm.groups).map(({ id, label }) => ({ id, label })),
            },
          },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 4. Spawn workers
  server.registerTool(
    'codex_swarm_add',
    {
      title: 'Add Codex, Gemini or Claude Workers',
      description:
        'Spawn one worker, a sharded set (n/tasks), or a heterogeneous wave (batch: [...]) in parallel, post their briefs on the board, and start them working immediately. Use workspace="worktree" for parallel code writers. Supports runtime="auto" + model_tier ("cheap"|"builder"|"top") + budget_guard ("off"|"warn"|"enforce").',
      inputSchema: strictInput({
        runtime: spawnRuntime.optional().describe('Target runtime: "codex", "gemini", "claude", or "auto" (auto-selects healthiest runtime by live quota posture).'),
        model_tier: modelTier.optional().describe('Optional complexity tier ("cheap", "builder", "top") mapped to the optimal model/effort for the chosen runtime and quota posture.'),
        budget_guard: budgetGuard.optional().describe('Optional per-spawn override for quota budget guard ("off", "warn", "enforce"). Defaults to the swarm budget_guard.'),
        priority: priorityMode.optional().describe('Set "p0" to allow urgent checkpointing even when budget_guard="enforce" freezes a runtime in CRITICAL_SURVIVAL_MODE.'),
        tier: z.enum(['sub_orchestrator', 'worker', 'overseer']).optional(),
        parent: z.string().optional(),
        overseer_mode: overseerMode.optional(),
        merge_strategy: mergeStrategy.optional(),
        owned_files: z.array(z.string()).optional().describe('File globs this worker owns.'),
        ownership_mode: ownershipMode.optional(),
        completion_gate: completionGateSchema.optional(),
        auto_compact: z.boolean().optional(),
        share_deps: shareDeps.optional(),
        share_paths: z.array(z.string()).optional().describe('Optional extra relative directories (assets, dist caches, .venv) to junction into worktrees.'),
        contracts: z.array(z.string()).optional().describe('Pinned contract IDs to include in the brief.'),
        batch: z
          .array(batchWorkerSchema)
          .min(1)
          .max(12)
          .optional()
          .describe('Spawn a heterogeneous wave of specialists in 1 call (each entry inherits top-level defaults for group, model, effort, workspace, sandbox, share_deps, share_paths, completion_gate).'),
        name: z
          .string()
          .optional()
          .describe(
            'Lowercase roster name (required unless batch is provided). When n>1 or tasks is provided, spawns <name>-1..<name>-k.',
          ),
        brief: z
          .string()
          .optional()
          .describe('Clear assignment describing what the worker owns, constraints, and what done looks like (required unless batch is provided).'),
        model: z
          .string()
          .optional()
          .describe('Defaults to gpt-6.3-astra (Codex) or gemini-4-neon (Gemini). Avoid deprecated/older models unless explicitly requested by the user.'),
        effort: z
          .string()
          .optional()
          .describe('Reasoning effort (e.g. "xhigh", "ultra", "high", "medium", "low"). Defaults to "xhigh" for gpt-6.3-astra, gemini-4-neon, and gemini-helium.'),
        service_tier: z
          .enum(['default', 'fast'])
          .optional()
          .describe('Codex service tier. "fast" uses 2x quota — reserve for urgent, critical time-sensitive tasks only (autonomous only on Pro 200 with >50% quota left; otherwise ask the user first).'),
        role: z.string().optional().describe('Optional role label (default "worker", e.g. "reviewer", "architect").'),
        group: z
          .string()
          .optional()
          .describe('Workstream group slug (e.g. "backend", "frontend", "tests") so workers cluster in the graph and can be addressed via @#<group>.'),
        group_label: z.string().optional().describe('Optional display title for the group if creating it.'),
        group_description: z
          .string()
          .optional()
          .describe('Optional description of what the group owns (discoverable by all workers via swarm_status).'),
        focus: z
          .string()
          .optional()
          .describe('Concise 1-line summary of what this specific worker owns (shown to peers in swarm_status and tooltips).'),
        workspace: z
          .enum(['inherit', 'worktree'])
          .optional()
          .describe('"inherit" shares workspaceDir; "worktree" creates an isolated Git worktree branch per worker.'),
        sandbox: z
          .enum(['read-only', 'workspace-write', 'danger-full-access'])
          .optional()
          .describe('Defaults to workspace-write for workers and read-only for leads and overseers.'),
        approval_mode: z
          .enum(['auto_review', 'never', 'escalate'])
          .optional()
          .describe('"auto_review" (default) uses Codex review subagent; "never" auto-approves inside sandbox; "escalate" routes approvals to coordinator/UI.'),
        wake_mode: z
          .enum(['mentions', 'any', 'none'])
          .optional()
          .describe('When an idle worker auto-wakes: "mentions" (default, on @name/@#group/@all), "any" (every visible post), or "none" (manual only).'),
        fork_from: z
          .string()
          .optional()
          .describe('Optional existing worker name whose Codex conversation thread to fork from.'),
        n: z.number().int().min(1).max(12).optional().describe('Spawn N identical workers (<name>-1..<name>-N).'),
        tasks: z
          .array(z.string())
          .optional()
          .describe('Sharded per-worker task slices (<name>-1..<name>-K), each appended to the shared brief.'),
        swarm_id: z.string().optional().describe('Optional swarm ID (defaults to active swarm).'),
      }),
    },
    async (args) => {
      try {
        let swarm: Awaited<ReturnType<typeof orchestrator.spawnWorkers>>['swarm'];
        let spawned: Awaited<ReturnType<typeof orchestrator.spawnWorkers>>['spawned'];
        let briefPosts: Awaited<ReturnType<typeof orchestrator.spawnWorkers>>['briefPosts'];
        let ownershipWarnings: string[];
        let budgetWarnings: string[] = [];
        let routingReasons: string[] = [];
        let batchErrors: string[] = [];

        if (args.batch && args.batch.length > 0) {
          if (args.name || args.n || args.tasks) {
            throw new Error('Pass either batch:[...] or name+brief (not both).');
          }
          const defaults = {
            swarmId: args.swarm_id,
            runtime: args.runtime,
            modelTier: args.model_tier,
            budgetGuard: args.budget_guard,
            priority: args.priority,
            tier: args.tier,
            parent: args.parent,
            overseerMode: args.overseer_mode,
            mergeStrategy: args.merge_strategy,
            ownershipMode: args.ownership_mode,
            completionGate: gateFromInput(args.completion_gate),
            autoCompact: args.auto_compact,
            shareDeps: args.share_deps,
            sharePaths: args.share_paths,
            contracts: args.contracts,
            model: args.model,
            effort: args.effort,
            serviceTier: args.service_tier,
            role: args.role,
            group: args.group,
            groupLabel: args.group_label,
            groupDescription: args.group_description,
            workspace: args.workspace,
            sandbox: args.sandbox,
            approvalMode: args.approval_mode,
            wakeMode: args.wake_mode,
          };
          const res = await orchestrator.spawnWorkerBatch(
            args.batch.map((item) => ({
              ...defaults,
              name: item.name,
              brief: item.brief,
              focus: item.focus,
              role: item.role ?? defaults.role,
              runtime: item.runtime ?? defaults.runtime,
              modelTier: item.model_tier ?? defaults.modelTier,
              budgetGuard: item.budget_guard ?? defaults.budgetGuard,
              priority: item.priority ?? defaults.priority,
              tier: item.tier ?? defaults.tier,
              parent: item.parent ?? defaults.parent,
              overseerMode: item.overseer_mode ?? defaults.overseerMode,
              mergeStrategy: item.merge_strategy ?? defaults.mergeStrategy,
              model: item.model ?? defaults.model,
              effort: item.effort ?? defaults.effort,
              serviceTier: item.service_tier ?? defaults.serviceTier,
              group: item.group ?? defaults.group,
              groupLabel: item.group_label ?? defaults.groupLabel,
              groupDescription: item.group_description ?? defaults.groupDescription,
              workspace: item.workspace ?? defaults.workspace,
              sandbox: item.sandbox ?? defaults.sandbox,
              approvalMode: item.approval_mode ?? defaults.approvalMode,
              wakeMode: item.wake_mode ?? defaults.wakeMode,
              forkFrom: item.fork_from,
              ownedFiles: item.owned_files,
              ownershipMode: item.ownership_mode ?? defaults.ownershipMode,
              completionGate: item.completion_gate ? gateFromInput(item.completion_gate) : defaults.completionGate,
              autoCompact: item.auto_compact ?? defaults.autoCompact,
              shareDeps: item.share_deps ?? defaults.shareDeps,
              sharePaths: item.share_paths ?? defaults.sharePaths,
              contracts: item.contracts ?? defaults.contracts,
            })),
          );
          ({ swarm, spawned, briefPosts, ownershipWarnings, budgetWarnings, routingReasons, errors: batchErrors } = res);
        } else {
          const name = required(args.name, 'name', 'codex_swarm_add');
          const brief = required(args.brief, 'brief', 'codex_swarm_add');
          const res = await orchestrator.spawnWorkers({
            swarmId: args.swarm_id,
            name,
            runtime: args.runtime,
            modelTier: args.model_tier,
            budgetGuard: args.budget_guard,
            priority: args.priority,
            tier: args.tier,
            parent: args.parent,
            overseerMode: args.overseer_mode,
            mergeStrategy: args.merge_strategy,
            ownedFiles: args.owned_files,
            ownershipMode: args.ownership_mode,
            completionGate: gateFromInput(args.completion_gate),
            autoCompact: args.auto_compact,
            shareDeps: args.share_deps,
            sharePaths: args.share_paths,
            contracts: args.contracts,
            brief,
            model: args.model,
            effort: args.effort,
            serviceTier: args.service_tier,
            role: args.role,
            group: args.group,
            groupLabel: args.group_label,
            groupDescription: args.group_description,
            focus: args.focus,
            workspace: args.workspace,
            sandbox: args.sandbox,
            approvalMode: args.approval_mode,
            wakeMode: args.wake_mode,
            forkFrom: args.fork_from,
            n: args.n,
            tasks: args.tasks,
          });
          ({ swarm, spawned, briefPosts, ownershipWarnings, budgetWarnings } = res);
          if (res.routingReason) routingReasons = [res.routingReason];
        }

        const head = orchestrator.store.getHeadSeq(swarm.id);
        const lines = [
          `Spawned ${spawned.length} worker(s) in "${swarm.title}":`,
          ...spawned.map(
            (m) =>
              `- @${m.name} | ${m.tier} | ${m.runtime} | model=${m.model} (${m.effort}${m.serviceTier === 'fast' ? ', fast' : ''}) | sandbox=${m.sandbox}${m.branchName ? ` | branch=${m.branchName}` : ''} | thread=${m.threadId}`,
          ),
          ...routingReasons.map((r) => `Routing: ${r}`),
          ...ownershipWarnings.map((w) => `Ownership warning: ${w}`),
          ...budgetWarnings.map((w) => `Budget guard: ${w}`),
          ...batchErrors.map((e) => `Spawn error: ${e}`),
          `Board head is now #${head}.`,
        ];
        const snap = orchestrator.getSnapshot({
          ...scopedSnapshot,
          swarmId: swarm.id,
          conversationId: swarm.conversationId ?? undefined,
          tail: 1,
        });
        const footer = buildFooterHint(snap);
        if (footer) lines.push(footer);
        return okJson(lines.join('\n'), {
          swarmId: swarm.id,
          head,
          spawned,
          briefPosts,
          ownershipWarnings,
          ...(routingReasons.length ? { routingReasons } : {}),
          ...(budgetWarnings.length ? { budgetWarnings } : {}),
          ...(batchErrors.length ? { errors: batchErrors } : {}),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 5. Status
  server.registerTool(
    'codex_swarm_status',
    {
      title: 'Codex Swarm Status',
      description:
        'Check roster status, live activity, step counts, token usage, worktree branches, and pending approvals for a Codex swarm (or by conversation_id).',
      inputSchema: strictInput({
        swarm_id: z.string().optional().describe('Optional swarm ID.'),
        conversation_id: z.string().optional().describe('Optional conversation ID to resolve this chat’s swarm.'),
        ...statusOptions,
      }),
    },
    async (args) => {
      try {
        const snap = orchestrator.getSnapshot({
          ...scopedSnapshot,
          swarmId: args.swarm_id ?? null,
          conversationId: args.conversation_id ?? null,
          includeOtherSwarms: Boolean(args.include_other_swarms),
        });
        return okJson(summarizeSnapshotForModel(snap, args, orchestrator.getQuotaPolicy()), compactSnapshotForStatus(snap, args));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 6. Post to board (wakes / steers @mentioned Codex workers)
  server.registerTool(
    'codex_swarm_post',
    {
      title: 'Post to Swarm Board',
      description:
        'Post a message as @coordinator onto the shared swarm board. Mentioning @<worker> or @all automatically wakes idle workers or steers active workers mid-turn.',
      inputSchema: strictInput({
        text: z.string().describe('Message text (include @<worker>, @#<group>, or @all to wake/steer workers).'),
        deliver: z.enum(['steer', 'after_turn']).optional().describe('Use after_turn to queue mentions without interrupting active workers. Defaults to steer.'),
        attachments: z.array(strictInput({
          artifact_id: z.string().optional(),
          path: z.string().optional(),
          kind: artifactKind.optional(),
          caption: z.string().optional(),
        })).optional(),
        channel: z
          .string()
          .optional()
          .describe('Post to main (default), leads, overseer or a team slug.'),
        swarm_id: z.string().optional().describe('Optional swarm ID (defaults to active swarm).'),
      }),
    },
    async (args) => {
      try {
        const swarmId = args.swarm_id ?? orchestrator.store.getSwarm()?.id;
        const res = await orchestrator.postBoardMessage({
          swarmId,
          agent: 'coordinator',
          text: args.text,
          deliver: args.deliver,
          channel: args.channel,
          attachments: args.attachments?.map(({ artifact_id, path, kind, caption }) => ({
            artifactId: artifact_id, path, caption,
            kind: kind ?? (artifact_id && swarmId ? orchestrator.store.getArtifact(swarmId, artifact_id)?.kind : undefined)
              ?? inferArtifactKind(path),
          })),
          kind: 'post',
        });
        const delivery = [
          res.woken.length ? `woken: ${res.woken.join(', ')}` : null,
          res.steered.length ? `steered: ${res.steered.join(', ')}` : null,
          res.queued.length ? `queued: ${res.queued.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join(' | ');
        return okJson(
          `Posted #${res.message.seq} to board${delivery ? ` (${delivery})` : ''}.`,
          res as unknown as Record<string, unknown>,
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 7. Read board messages or inspect a worker's event transcript
  server.registerTool(
    'codex_swarm_read',
    {
      title: 'Read Board or Worker Log',
      description:
        'Read messages from the shared swarm board (since_seq / limit / agent filter), or inspect a specific Codex worker transcript and current diff.',
      inputSchema: strictInput({
        since_seq: z.number().int().min(0).optional().describe('Return only board messages with seq > since_seq.'),
        limit: z.number().int().min(1).max(200).optional().describe('Max messages/events to return (default 40).'),
        max_chars_per_message: z
          .number()
          .int()
          .min(200)
          .max(24000)
          .optional()
          .describe('Max characters per board message before truncation (default 4000 for multi-message reads, 24000 when limit=1).'),
        include_teams: z.boolean().optional().describe('Legacy option. All channels are included by default.'),
        leads_only: leadsOnly,
        agent: z.string().optional().describe('Filter board posts by sender name.'),
        channel: z.string().optional().describe('Filter by channel/group slug. Omit or pass "all" for all channels.'),
        worker: z
          .string()
          .optional()
          .describe('If set, returns that worker’s detailed event timeline, live draft, and diff summary.'),
        include_diff: z
          .boolean()
          .optional()
          .describe('With worker set, include full raw git diff in response (default false; stat summary only to save coordinator context).'),
        swarm_id: z.string().optional().describe('Optional swarm ID (defaults to active swarm).'),
      }),
    },
    async (args) => {
      try {
        const swarm = orchestrator.store.getSwarm(args.swarm_id);
        if (!swarm) throw new Error('No active swarm.');

        if (args.worker) {
          const includeDiff = Boolean(args.include_diff);
          const detail = await orchestrator.getWorkerDetailAsync({
            swarmId: swarm.id,
            worker: args.worker,
            eventLimit: args.limit ?? 40,
            statOnlyDiff: !includeDiff,
          });
          const lines = [
            `Worker @${detail.member.name} (${detail.member.model}, ${detail.member.status}, steps=${detail.member.steps})`,
            `CWD: ${detail.member.cwd}${detail.member.branchName ? ` | Branch: ${detail.member.branchName}` : ''}`,
            detail.member.error ? `Error: ${detail.member.error}` : null,
            detail.diff?.changedFiles.length
              ? `Changed files (${detail.diff.changedFiles.length}): ${detail.diff.changedFiles.join(', ')}`
              : null,
            detail.diff?.stat ? `Diff stat:\n${detail.diff.stat}` : null,
            'Recent events:',
            ...detail.events.slice(-25).map((e) => `[${e.kind}] ${truncateString(e.summary, 400)}`),
            detail.liveDraft ? `\nLive draft:\n${detail.liveDraft.slice(-1500)}` : null,
          ].filter(Boolean);
          return okJson(lines.join('\n'), compactWorkerDetailForMcp(detail, includeDiff));
        }

        const limit = args.limit ?? 40;
        const allMatchingRaw = orchestrator.store.getMessages(swarm.id, {
          sinceSeq: args.since_seq,
          agent: args.agent,
          channel: args.channel === 'all' ? undefined : args.channel,
        });
        const allMatching = args.leads_only
          ? allMatchingRaw.filter(m => isReservedChannel(m.channel ?? 'main') || m.mentions.includes('coordinator') || m.all)
          : allMatchingRaw;
        const forwardPage = args.since_seq !== undefined && args.since_seq > 0;
        const sliced = allMatching.length > limit
          ? (forwardPage ? allMatching.slice(0, limit) : allMatching.slice(-limit))
          : allMatching;
        const hasMore = allMatching.length > sliced.length;
        const maxPerMsg = args.max_chars_per_message ?? (sliced.length === 1 ? 24000 : 4000);
        let truncatedMessages = 0;
        const msgs = sliced.map((m) => {
          if (m.text.length <= maxPerMsg) return m;
          truncatedMessages++;
          return {
            ...m,
            text: truncateString(m.text, maxPerMsg),
            truncated: true,
            fullChars: m.text.length,
          };
        });
        const head = orchestrator.store.getHeadSeq(swarm.id);
        const nextSinceSeq = msgs.length > 0 ? msgs[msgs.length - 1].seq : (args.since_seq ?? head);
        const pageNote = hasMore
          ? forwardPage
            ? ` (${allMatching.length - msgs.length} more after #${nextSinceSeq}; call codex_swarm_read with since_seq=${nextSinceSeq})`
            : ` (${allMatching.length - msgs.length} older post(s) omitted; pass since_seq to page forward)`
          : '';
        const lines = [
          `Board "${swarm.title}" (head=#${head}, showing ${msgs.length} of ${allMatching.length} matching post(s))${pageNote}:`,
          ...msgs.map(formatMessage),
        ];
        return okJson(lines.join('\n'), {
          swarmId: swarm.id,
          head,
          totalMatching: allMatching.length,
          returned: msgs.length,
          hasMore,
          nextSinceSeq,
          ...(truncatedMessages > 0 ? { truncatedMessages } : {}),
          messages: msgs,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 8. Wait for board events / worker completion / approvals
  server.registerTool(
    'codex_swarm_wait',
    {
      title: 'Wait for Swarm Workers',
      description:
        'Park until an @coordinator mention arrives, a worker finishes or errors, an approval is requested, or all target workers become idle (up to timeout_seconds).',
      inputSchema: strictInput({
        since_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Board sequence cursor from your last read/post; defaults to current head.'),
        workers: z
          .array(z.string())
          .optional()
          .describe('Optional list of specific worker names to watch.'),
        channel: z.string().optional().describe('Watch a specific channel (default all).'),
        include_killed: includeKilled,
        leads_only: leadsOnly,
        wait_for_all_idle: z
          .boolean()
          .optional()
          .describe('If true, wait until every watched worker finishes (still wakes early on urgent events when wake_on_urgent is true).'),
        wake_on_urgent: z
          .boolean()
          .optional()
          .describe('With wait_for_all_idle=true, still wake early on worker errors, approvals, questions, or split proposals (default true).'),
        timeout_seconds: z
          .number()
          .int()
          .min(1)
          .max(150)
          .optional()
          .describe('Max seconds to wait before returning current progress (default 90, max 150).'),
        swarm_id: z.string().optional().describe('Optional swarm ID (defaults to active swarm).'),
      }),
    },
    async (args) => {
      try {
        const res = await orchestrator.waitForEvent({
          swarmId: args.swarm_id,
          sinceSeq: args.since_seq,
          workers: args.workers,
          waitForAllIdle: args.wait_for_all_idle,
          wakeOnUrgent: args.wake_on_urgent,
          channel: args.channel === 'all' ? undefined : args.channel,
          includeKilled: args.include_killed ?? false,
          leadsOnly: args.leads_only ?? false,
          timeoutSeconds: Math.min(150, args.timeout_seconds ?? 90),
        });
        const mentionedAgents = new Set(res.newMessages.map((m) => m.agent));
        const watchSet = args.workers?.length ? new Set(args.workers.map((w) => w.toLowerCase())) : null;
        const standbyQuiet: typeof res.workers = [];
        const highlightWorkers: typeof res.workers = [];
        for (const w of res.workers) {
          const isQuietStandby =
            w.status === 'waiting' &&
            !w.paused &&
            !w.error &&
            !mentionedAgents.has(w.name) &&
            (!watchSet || !watchSet.has(w.name.toLowerCase()));
          if (isQuietStandby) standbyQuiet.push(w);
          else highlightWorkers.push(w);
        }
        const compactStandby = standbyQuiet.length > 4;
        const detailedWorkers = compactStandby ? highlightWorkers : res.workers;
        const lines = [
          `Wake reason: ${res.reason} | Board head: #${res.head}`,
          'Workers:',
          ...detailedWorkers.map((w) => {
            const ctx =
              w.contextMax && w.contextMax > 0
                ? `, ctx=${Math.round((w.contextUsed ?? 0) / 1000)}k/${Math.round(w.contextMax / 1000)}k`
                : '';
            const idle = (w.status === 'working' || w.status === 'starting') && w.idleForSec != null
              ? `, idle ${w.idleForSec}s` : '';
            return `- @${w.name} (${w.model}${ctx}): ${w.status}${w.paused ? ' [PAUSED]' : ''}${idle}${w.activity ? ` — ${w.activity}` : ''}${w.error ? ` [ERR${w.errorKind === 'quota' ? '/QUOTA' : ''}: ${w.error}]` : ''}`;
          }),
        ];
        if (compactStandby) {
          const compactItems = standbyQuiet.map((w) => {
            const pct =
              w.contextMax && w.contextMax > 0
                ? ` (${Math.min(100, Math.round(((w.contextUsed ?? 0) / w.contextMax) * 100))}%)`
                : '';
            return `@${w.name}${pct}`;
          });
          lines.push(`- Standby (${standbyQuiet.length}): ${compactItems.join(', ')}`);
        }
        if (res.killedOmittedCount) lines.push(omittedNote(res.killedOmittedCount));
        if (res.hiddenTeamPostCount) {
          lines.push(`Hidden team posts: ${res.hiddenTeamPostCount}. Use leads_only=false to include them.`);
        }
        if (res.systemAttention && res.systemAttention.length > 0) {
          lines.push('System alerts:');
          for (const a of res.systemAttention) {
            lines.push(`- [${a.kind.toUpperCase()}] ${a.summary}`);
          }
        }
        if (res.pendingApprovals.length > 0) {
          lines.push('Pending approvals:');
          for (const a of res.pendingApprovals) {
            lines.push(`- ${a.id} (@${a.worker}, ${a.kind}): ${a.summary}`);
          }
        }
        const maxWaitMessages = 40;
        const omittedNewMessages = Math.max(0, res.newMessages.length - maxWaitMessages);
        const shownNewMessages = (omittedNewMessages > 0 ? res.newMessages.slice(-maxWaitMessages) : res.newMessages).map(
          ({ memberStates, memberStatesIsDelta, ...m }) => (m.text.length > 3000
            ? { ...m, text: truncateString(m.text, 3000), truncated: true, fullChars: m.text.length } : m),
        );
        if (shownNewMessages.length > 0) {
          lines.push(
            omittedNewMessages > 0
              ? `New board messages (showing latest ${shownNewMessages.length} of ${res.newMessages.length}; ${omittedNewMessages} earlier post(s) omitted — call codex_swarm_read(since_seq=${args.since_seq ?? 0}) to read all):`
              : 'New board messages:',
          );
          lines.push(...shownNewMessages.map(formatMessage));
        }
        const snap = orchestrator.getSnapshot({ ...scopedSnapshot, swarmId: args.swarm_id ?? null });
        const liveGroups = new Set(snap.swarm && visibleGroups(snap.swarm, args.include_killed).map(g => g.id));
        const footer = buildFooterHint(snap);
        if (footer) lines.push(footer);
        return okJson(lines.join('\n'), {
          ...res,
          hiddenTeamChannels: res.hiddenTeamChannels?.filter(channel => liveGroups.has(channel)),
          workers: res.workers.map((w) => ({
            ...w,
            activity: w.activity ? truncateString(w.activity, 200) : w.activity,
            error: w.error ? truncateString(w.error, 300) : w.error,
          })),
          newMessages: shownNewMessages,
          ...(omittedNewMessages > 0 ? { omittedNewMessages, totalNewMessages: res.newMessages.length } : {}),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 9. Control a worker (steer, interrupt, kill, resolve approval)
  server.registerTool(
    'codex_swarm_control',
    {
      title: 'Control Swarm Workers',
      description:
        'Control workers individually or in batches, manage split proposals, contracts, locks and gates, or resolve approvals.',
      inputSchema: strictInput({
        action: z
          .enum([
            'steer',
            'pause',
            'resume',
            'set_scope',
            'interrupt',
            'kill',
            'kill_standby',
            'pin_contract',
            'unpin_contract',
            'list_contracts',
            'list_locks',
            ...sharedActions,
            'set_group',
            'set_overseer_mode',
            'set_hierarchy',
            'set_budget_guard',
            'set_model',
            'compact',
            'recycle',
            'set_wake_mode',
            'refresh_quota',
            'approve',
            'approve_session',
            'decline',
            'cancel_approval',
          ])
          .describe(
            'kill_standby stops all waiting workers unless narrowed by group or worker filters.',
          ),
        worker: z
          .string()
          .optional()
          .describe('Single target worker name.'),
        workers: z.array(z.string()).optional().describe('Batch targets for kill, interrupt, steer, pause, resume, compact or set_wake_mode.'),
        exclude_groups: z.array(z.string()).optional().describe('Groups to spare in kill_standby.'),
        exclude_workers: z.array(z.string()).optional().describe('Workers to spare in kill_standby.'),
        only_groups: z.array(z.string()).min(1).optional().describe('Restrict kill_standby to these groups.'),
        proposal_id: z.string().optional(),
        skip_slices: z.array(z.number().int().nonnegative()).optional().describe('Zero-based slice indexes to skip in approve_split.'),
        overrides: splitOverrides.optional(),
        contract_id: z.string().optional(),
        title: z.string().optional(),
        content: z.string().optional(),
        tags: z.array(z.string()).optional(),
        lock_name: z.string().optional(),
        hierarchy: hierarchy.optional(),
        budget_guard: budgetGuard.optional().describe('New budget_guard mode for action="set_budget_guard" ("off", "warn", "enforce").'),
        overseer_mode: overseerMode.optional(),
        model: z.string().optional().describe('New model ID for action="set_model" (e.g. "gpt-6.3-astra", "gemini-4-neon", "gemini-helium").'),
        effort: z.string().optional().describe('Optional new reasoning effort for action="set_model" (e.g. "xhigh", "ultra", "high", "low").'),
        service_tier: z
          .enum(['default', 'fast'])
          .optional()
          .describe('Optional Codex service tier for action="set_model" ("default" or "fast"; fast uses 2x quota).'),
        wake_mode: z.enum(['mentions', 'any', 'none']).optional().describe('New wake mode for action="set_wake_mode".'),
        group: z.string().optional().describe('Group slug for action="set_group" (e.g. "backend").'),
        group_label: z.string().optional().describe('Optional group display label for action="set_group".'),
        group_description: z.string().optional().describe('Optional group ownership description for action="set_group".'),
        focus: z.string().optional().describe('Update the worker focus for set_scope, set_group or recycle.'),
        owned_files: z.array(z.string()).optional().describe('Update owned file globs for set_scope or recycle.'),
        ownership_mode: ownershipMode.optional().describe('For set_scope, warn or block on ownership conflicts.'),
        reason: z.string().optional().describe('Optional reason for pausing delivery to a worker.'),
        completion_gate: completionGateSchema.optional().describe('Optional updated completion gate for action="recycle".'),
        reset_worktree: z.boolean().optional().describe('For action="recycle", reset worktree to base HEAD before starting the new task (default true when worker has a worktree).'),
        compact: z.boolean().optional().describe('For action="recycle", compact thread context before starting the new task (default false).'),
        force: z.boolean().optional().describe('For action="recycle", force worktree reset even if dirty/unmerged.'),
        text: z
          .string()
          .optional()
          .describe('Steering instruction, resume message, recycle brief, user input answer, or reason for pause, handoff, bypass_gate or reject_split.'),
        approval_id: z
          .string()
          .optional()
          .describe('Pending approval ID (required for approve, approve_session, decline, cancel_approval).'),
        remove_worktree: z
          .boolean()
          .optional()
          .describe('When action="kill", also remove the worker’s git worktree directory.'),
        force_delete_branch: z
          .boolean()
          .optional()
          .describe('When removing a worktree, force-delete its branch even if unmerged.'),
        swarm_id: z.string().optional().describe('Optional swarm ID (defaults to active swarm).'),
      }),
    },
    async (args) => {
      try {
        const { action, workers } = args;
        if (workers && (!workers.length || args.worker || !['kill', 'steer', 'pause', 'resume', 'compact', 'interrupt', 'set_wake_mode'].includes(action))) {
          throw new Error('Use workers instead of worker for a non-empty batch of kill, steer, pause, resume, interrupt, compact or set_wake_mode targets.');
        }
        if (action === 'kill_standby' && (args.worker || args.group)) {
          throw new Error('Use only_groups, exclude_groups or exclude_workers to filter kill_standby.');
        }
        // Keep all batch calls on the same swarm even if the active selection changes.
        const swarmId = args.swarm_id ?? (workers ? orchestrator.store.getSwarm()?.id : undefined);
        const shared = await sharedControl(orchestrator, args);
        if (shared) return shared;

        if (action === 'kill' || action === 'kill_standby') {
          const options = { swarmId, removeWorktree: args.remove_worktree, forceDeleteBranch: args.force_delete_branch };
          if (action === 'kill' && !workers) {
            const worker = required(args.worker, 'worker', action);
            const res = await orchestrator.killWorker({ ...options, worker });
            return okJson(`Killed @${worker}.${res.worktreeNote ? ' ' + res.worktreeNote : ''}`, res);
          }
          const res = workers
            ? await orchestrator.killWorkersBatch({ ...options, workers })
            : await orchestrator.killStandbyWorkers({
                ...options, excludeGroups: args.exclude_groups, excludeWorkers: args.exclude_workers, onlyGroups: args.only_groups,
              });
          return okJson([`Killed: ${res.killed.join(', ') || 'none'}.`, ...res.errors].join('\n'), res);
        }

        if (action === 'steer') {
          const text = required(args.text, 'text', action);
          return await controlTargets(args, async worker => {
            const res = await orchestrator.steerWorker({ swarmId, worker, text });
            return okJson(`Sent instruction to @${worker} (${res.outcome}, board #${res.boardPost.seq}).`, res);
          });
        }
        if (action === 'pause' || action === 'resume') {
          return await controlTargets(args, async worker => {
            const res = action === 'pause'
              ? orchestrator.pauseWorker({ swarmId, worker, reason: args.reason ?? args.text })
              : await orchestrator.resumeWorker({ swarmId, worker, text: args.text });
            return okJson(res.note, res);
          });
        }
        if (action === 'set_scope') {
          const worker = required(args.worker, 'worker', action);
          const res = orchestrator.setWorkerScope({
            swarmId, worker, ownedFiles: args.owned_files, ownershipMode: args.ownership_mode, focus: args.focus,
          });
          return okJson([res.note, ...res.ownershipWarnings].join('\n'), res);
        }
        if (action === 'set_wake_mode') {
          const wakeMode = args.wake_mode;
          if (!wakeMode) throw new Error('wake_mode is required for set_wake_mode.');
          return await controlTargets(args, async worker => {
            const member = orchestrator.setWorkerWakeMode({ swarmId, worker, wakeMode });
            return okJson(`Set @${member.name} wake_mode="${member.wakeMode}".`, { member });
          });
        }
        if (action === 'interrupt' || action === 'compact') {
          return await controlTargets(args, async worker => {
            const res = action === 'interrupt'
              ? await orchestrator.interruptWorker({ swarmId, worker })
              : await orchestrator.compactWorker({ swarmId, worker });
            return okJson(res.note, res);
          });
        }

        if (action === 'recycle') {
          const worker = required(args.worker, 'worker', action);
          const text = required(args.text, 'text', action);
          const res = await orchestrator.recycleWorker({
            swarmId,
            worker,
            text,
            resetWorktree: args.reset_worktree,
            compact: args.compact,
            focus: args.focus,
            ownedFiles: args.owned_files,
            group: args.group,
            completionGate: args.completion_gate ? gateFromInput(args.completion_gate) : undefined,
            force: args.force,
          });
          const notes = [
            res.resetSummary ? 'worktree reset' : null,
            res.compacted ? 'compacted' : null,
          ].filter(Boolean);
          return okJson(
            `Recycled @${worker} for new assignment #${res.boardPost.seq}${notes.length ? ` (${notes.join(', ')})` : ''}.`,
            { worker, seq: res.boardPost.seq, resetSummary: res.resetSummary, compacted: res.compacted },
          );
        }

        if (action === 'list_locks') {
          const locks = orchestrator.listLocks(swarmId);
          return okJson(locks.map(l => `${l.name}: @${l.holder} until ${l.expiresAt}`).join('\n') || 'No active locks.', { locks });
        }
        if (action === 'list_contracts') {
          const contracts = orchestrator.listContracts(swarmId);
          return okJson(contracts.map(c => `${c.id} (v${c.version}) ${c.title}\n${c.content}`).join('\n') || 'No pinned contracts.', { contracts });
        }
        if (action === 'pin_contract') {
          const contract = orchestrator.pinContract({
            swarmId, id: args.contract_id, title: required(args.title, 'title', action),
            content: required(args.content, 'content', action), tags: args.tags,
          });
          return okJson(`Pinned ${contract.id} (v${contract.version}): ${contract.title}`, { contract });
        }
        if (action === 'unpin_contract') {
          const id = required(args.contract_id, 'contract_id', action);
          const res = orchestrator.unpinContract({ swarmId, id });
          return okJson(res.unpinned ? `Unpinned ${id}.` : `Contract ${id} not found.`, res);
        }

        if (args.action === 'set_hierarchy') {
          if (!args.hierarchy) throw new Error('hierarchy is required.');
          const policy = orchestrator.setHierarchyPolicy({ swarmId: args.swarm_id, policy: policyFromInput(args.hierarchy) });
          return okJson('Updated hierarchy policy.', { policy });
        }
        if (args.action === 'set_budget_guard') {
          if (!args.budget_guard) throw new Error('budget_guard is required for action="set_budget_guard".');
          const mode = orchestrator.setBudgetGuard({ swarmId: args.swarm_id, mode: args.budget_guard });
          return okJson(`Updated swarm budget_guard to "${mode}".`, { budgetGuard: mode });
        }
        if (args.action === 'set_overseer_mode') {
          if (!args.worker || !args.overseer_mode) throw new Error('worker and overseer_mode are required.');
          const member = orchestrator.setOverseerMode({ swarmId: args.swarm_id, worker: args.worker, mode: args.overseer_mode });
          return okJson(`Updated @${member.name} to ${member.overseerMode}.`, { member });
        }
        if (args.action === 'set_group') {
          const res = orchestrator.setGroupOrAssignWorker({
            swarmId: args.swarm_id,
            worker: args.worker,
            group: args.group,
            groupLabel: args.group_label,
            groupDescription: args.group_description,
            focus: args.focus,
          });
          const summary = res.member
            ? `Assigned @${res.member.name} to ${res.member.group ? `#${res.member.group}` : 'unassigned'}${res.member.focus ? ` (${res.member.focus})` : ''}.`
            : `Updated group #${res.group?.id} (${res.group?.label}).`;
          return okJson(summary, res as unknown as Record<string, unknown>);
        }
        if (args.action === 'set_model') {
          if (!args.worker || !args.model) throw new Error('worker and model are required for action="set_model"');
          const res = await orchestrator.setWorkerModel({
            swarmId: args.swarm_id,
            worker: args.worker,
            model: args.model,
            effort: args.effort,
            serviceTier: args.service_tier,
            reason: args.text,
          });
          const tierNote = res.member.serviceTier === 'fast' ? ', fast' : '';
          return okJson(
            `Switched @${res.member.name} from ${res.prevModel} (${res.prevEffort}) to ${res.member.model} (${res.member.effort}${tierNote}) while preserving its thread.`,
            res as unknown as Record<string, unknown>,
          );
        }
        if (args.action === 'refresh_quota') {
          const q = await orchestrator.refreshQuota(true);
          const snap = orchestrator.getSnapshot({ ...scopedSnapshot, swarmId: args.swarm_id ?? null });
          return okJson(summarizeQuotaLine(snap, orchestrator.getQuotaPolicy()) || 'Quota telemetry unavailable.', { quota: q });
        }

        if (!args.approval_id) throw new Error('approval_id is required for approval actions');
        const map: Record<string, 'accept' | 'acceptForSession' | 'decline' | 'cancel'> = {
          approve: 'accept',
          approve_session: 'acceptForSession',
          decline: 'decline',
          cancel_approval: 'cancel',
        };
        const res = orchestrator.resolveApproval({
          swarmId: args.swarm_id,
          approvalId: args.approval_id,
          decision: map[args.action],
          answerText: args.text,
        });
        return okJson(
          `Resolved approval ${args.approval_id} on @${res.approval.worker} with "${map[args.action]}".`,
          res as unknown as Record<string, unknown>,
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 10. Worktree diff / merge / cleanup
  server.registerTool(
    'codex_swarm_worktree',
    {
      title: 'Inspect or Merge Worker Worktree',
      description:
        'Inspect, sync, merge or clean up worktrees. Use dry_run to preview merge_many or prune, or merge_team for a team branch.',
      inputSchema: strictInput({
        action: z.enum(['diff', 'sync', 'sync_from_worker', 'merge', 'cleanup', 'merge_team', 'merge_many', 'prune', 'reset_to_head']),
        worker: z.string().optional().describe('Worker roster name.'),
        from_worker: z.string().optional().describe('Source worker for sync_from_worker. The worker argument is the target.'),
        files: z.array(z.string()).optional().describe('Optional source paths to apply with sync_from_worker.'),
        preserve_uncommitted: z.boolean().optional().describe('For sync in merge mode, keep disjoint uncommitted changes without checkpointing.'),
        workers: z.array(z.string()).min(1).optional().describe('Ordered worker names for merge_many.'),
        stat_only: z.boolean().optional().describe('Skip patch text for diff.'),
        max_diff_chars: z.number().int().min(200).max(120000).optional().describe('Patch character limit (default 16000).'),
        dry_run: z.boolean().optional().describe('Preview merge_many or prune without making changes.'),
        force: z.boolean().optional().describe('Override ownership blocks on merge, allow overlapping edits on sync_from_worker or discard edits on reset_to_head.'),
        team: z.string().optional().describe('Team id for merge_team.'),
        remove_branch: z.boolean().optional(),
        mode: z.enum(['merge', 'rebase']).optional().describe('For sync: merge (default) or rebase onto current base branch.'),
        squash: z.boolean().optional().describe('For merge: squash-merge instead of creating a merge commit.'),
        force_delete_branch: z.boolean().optional().describe('For cleanup or prune: delete branches even if unmerged.'),
        force_delete_branches: z.boolean().optional().describe('For prune: delete branches even if unmerged.'),
        swarm_id: z.string().optional().describe('Defaults to the active swarm, except prune which defaults to all swarms.'),
      }),
    },
    async (args) => {
      try {
        if (args.dry_run === true && args.action !== 'merge_many' && args.action !== 'prune') {
          throw new Error('dry_run is only supported for merge_many and prune');
        }
        if (args.action === 'prune') {
          const result = await orchestrator.pruneWorktreesAsync({
            swarmId: args.swarm_id, forceDeleteBranches: args.force_delete_branches ?? args.force_delete_branch,
            dryRun: args.dry_run === true,
          });
          return okJson(result.summary, { ...result });
        }
        if (args.action === 'merge_many') {
          if (!args.workers) throw new Error('workers is required for merge_many.');
          const result = await orchestrator.mergeManyWorktreesAsync({
            swarmId: args.swarm_id, workers: args.workers, squash: args.squash, dryRun: args.dry_run, force: args.force,
          });
          const lines = [
            result.summary,
            ...result.ownershipViolations.map(v => `Out-of-scope files: @${v.worker}: ${v.files.join(', ')}`),
            ...result.conflicts.map(c => `@${c.worker}: ${c.reason} ${c.files.join(', ')}`),
          ];
          return okJson(lines.join('\n'), { ...result });
        }
        if (args.action === 'merge_team') {
          if (!args.team) throw new Error('team is required for merge_team.');
          const result = await orchestrator.mergeTeamBranchAsync({
            swarmId: args.swarm_id, team: args.team, squash: args.squash, removeBranch: args.remove_branch,
          });
          return okJson(result.summary, { ...result });
        }
        if (!args.worker) throw new Error(`worker is required for ${args.action}.`);
        if (args.action === 'reset_to_head') {
          const result = await orchestrator.resetWorktreeToHeadAsync({ swarmId: args.swarm_id, worker: args.worker, force: args.force });
          return okJson(result.summary, { ...result });
        }
        if (args.action === 'diff') {
          const diff = await orchestrator.getWorkerDiffAsync({
            swarmId: args.swarm_id,
            worker: args.worker,
            bypassCache: true,
            statOnly: args.stat_only,
            maxDiffChars: args.max_diff_chars ?? 16000,
          });
          const text = [
            `Worker @${args.worker} (${diff.branchName ?? 'shared workspace'})`,
            `Commits ahead: ${diff.commitCountAhead} | Changed files: ${diff.changedFiles.length}`,
            diff.statusShort ? `Status:\n${diff.statusShort}` : 'Working tree clean.',
            diff.stat ? `Diff stat:\n${diff.stat}` : '',
            diff.outOfScopeFiles?.length ? `Out-of-scope files: ${diff.outOfScopeFiles.join(', ')}` : '',
            diff.diff ? `\nDiff:\n${diff.diff}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          return okJson(text, diff as unknown as Record<string, unknown>);
        }
        if (args.action === 'sync_from_worker') {
          const res = await orchestrator.syncFromWorkerAsync({
            swarmId: args.swarm_id, worker: args.worker,
            fromWorker: required(args.from_worker, 'from_worker', args.action),
            files: args.files, force: args.force,
          });
          return okJson(res.summary, { ...res });
        }
        if (args.action === 'sync') {
          const res = await orchestrator.syncWorktreeAsync({
            swarmId: args.swarm_id,
            worker: args.worker,
            mode: args.mode,
            preserveUncommitted: args.preserve_uncommitted,
          });
          return okJson(res.summary, res as unknown as Record<string, unknown>);
        }
        if (args.action === 'merge') {
          const res = await orchestrator.mergeWorktreeAsync({
            swarmId: args.swarm_id,
            worker: args.worker,
            squash: args.squash,
            force: args.force,
          });
          const scope = res.outOfScopeFiles?.length ? `\nOut-of-scope files: ${res.outOfScopeFiles.join(', ')}` : '';
          return okJson(res.summary + scope, { ...res });
        }
        const res = await orchestrator.cleanupWorktree({
          swarmId: args.swarm_id,
          worker: args.worker,
          forceDeleteBranch: args.force_delete_branch,
        });
        return okJson(res.note, res as unknown as Record<string, unknown>);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 11. Progress reports and media
  server.registerTool(
    'codex_swarm_artifacts',
    {
      title: 'Manage Swarm Artifacts',
      description:
        'List progress reports and files, inspect an artifact by ID, submit a new version, flag it with feedback for a worker, or delete it.',
      inputSchema: strictInput({
        action: z.enum(['list', 'inspect', 'submit', 'flag', 'delete']),
        swarm_id: z.string().optional(),
        artifact_id: z.string().optional().describe('Required for inspect, flag and delete.'),
        tag: z.string().optional(),
        worker: z.string().optional().describe('List filter, submit author (default coordinator), or feedback recipient.'),
        kind: artifactKind.optional(),
        latest_only: z.boolean().optional().describe('List only the newest version per tag.'),
        limit: z.number().int().min(1).max(100).optional().describe('Max artifacts per page for list (default 50, max 100).'),
        offset: z.number().int().min(0).optional().describe('Offset into matching artifacts for list pagination (default 0).'),
        include_image: z.boolean().optional().describe('Include image content on inspect (default false).'),
        title: z.string().optional().describe('Required for submit.'),
        summary: z.string().optional(),
        path: z.string().optional(),
        step: z.union([z.string(), z.number()]).optional(),
        metrics: z.record(z.union([z.string(), z.number()])).optional(),
        compare_to: z.string().optional().describe('Reference artifact ID for comparison.'),
        post_to_board: z.boolean().optional().describe('Announce a submission on the board (default false).'),
        channel: z.string().optional().describe('Channel for a submission announcement.'),
        text: z.string().optional().describe('Required feedback for flag or optional announcement for submit.'),
      }),
    },
    async (args) => {
      try {
        const { action, swarm_id: swarmId, tag, worker, kind } = args;
        if (action === 'list') {
          const allArtifacts = orchestrator.listArtifacts({ swarmId, tag, worker, kind, latestOnly: args.latest_only });
          const limit = args.limit ?? 50;
          const offset = args.offset ?? 0;
          const page = allArtifacts.slice(offset, offset + limit).map((a) => ({
            ...a,
            summary: a.summary ? truncateString(a.summary, 300) : a.summary,
          }));
          const hasMore = offset + page.length < allArtifacts.length;
          const nextOffset = hasMore ? offset + page.length : null;
          const header = allArtifacts.length > 0
            ? `Artifacts (showing ${offset + 1}-${offset + page.length} of ${allArtifacts.length}${hasMore ? `; pass offset=${nextOffset} for next page` : ''}):`
            : 'No matching artifacts.';
          return okJson(
            page.length ? `${header}\n${page.map(artifactLabel).join('\n')}` : header,
            { total: allArtifacts.length, offset, limit, hasMore, nextOffset, artifacts: page },
          );
        }
        if (action === 'submit') {
          const title = required(args.title, 'title', action);
          const id = swarmId ?? orchestrator.store.getSwarm()?.id;
          const artifact = orchestrator.submitArtifact({
            swarmId: id, worker: worker ?? 'coordinator', title, kind, tag, path: args.path,
            summary: args.summary, step: args.step, metrics: args.metrics, compareTo: args.compare_to,
            boardSeq: args.post_to_board && id ? orchestrator.store.getHeadSeq(id) + 1 : undefined,
          });
          if (!args.post_to_board) return okJson(`Submitted ${artifactLabel(artifact)}`, { artifact });
          const posted = await orchestrator.postBoardMessage({
            swarmId: artifact.swarmId, agent: 'coordinator', channel: args.channel,
            text: args.text ?? [title, args.summary].filter(Boolean).join('\n'),
            attachments: [{
              artifactId: artifact.id, kind: artifact.kind, title, tag: artifact.tag,
              version: artifact.version, mimeType: artifact.mimeType ?? undefined,
            }],
          });
          return okJson(`Posted #${posted.message.seq}: ${artifactLabel(artifact)}`, { artifact, ...posted });
        }
        const artifactId = required(args.artifact_id, 'artifact_id', action);
        if (action === 'inspect') {
          const { image, artifact, summary } = orchestrator.inspectArtifact({
            swarmId, artifactId, includeImage: args.include_image ?? false,
          });
          const text = [artifactLabel(artifact), summary !== artifact.title && summary, artifact.flagNote,
            artifact.metrics && JSON.stringify(artifact.metrics)].filter(Boolean).join('\n');
          if (!args.include_image || !image) return okJson(text, { artifact, summary });
          if (Buffer.byteLength(image.data, 'utf8') > MAX_MCP_IMAGE_BASE64_BYTES) {
            const note = `Image omitted from MCP stdio frame (${Math.round(Buffer.byteLength(image.data, 'utf8') / 1024)} KB base64 exceeds safe frame cap). Read directly from ${artifact.sourcePath ?? 'Progress Reports tab'}.`;
            return okJson(`${text}\n${note}`, { artifact, summary, imageOmittedForFrameLimit: true });
          }
          const result = okJson(text, { artifact, summary });
          return {
            ...result,
            content: [...result.content, { type: 'image' as const, data: image.data, mimeType: image.mimeType }],
          };
        }
        if (action === 'flag') {
          const result = await orchestrator.flagArtifact({ swarmId, artifactId, worker, text: required(args.text, 'text', action) });
          return okJson(`Flagged ${artifactId} on board #${result.message.seq}.`, result);
        }
        const result = orchestrator.deleteArtifact({ swarmId, artifactId });
        return okJson(result.deleted ? `Deleted ${artifactId}.` : `Artifact ${artifactId} not found.`, result);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // =========================================================================
  // App-Only Tools (Global Command Center MCP App UI)
  // =========================================================================
  const APP_ONLY = { ui: { visibility: ['app'] } };

  server.registerTool(
    'ui_snapshot',
    {
      title: 'UI Fleet Snapshot',
      description: 'App-only polling snapshot for the Global Command Center.',
      inputSchema: {
        swarm_id: z.string().optional(),
        etag: z.string().optional(),
        since_seq: z.number().int().min(0).optional(),
        known_count: z.number().int().min(0).optional(),
        tail: z.number().int().min(10).max(1000).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        if (!orchestrator.codex.isConnected()) {
          void orchestrator.ensureCodexReady().catch(() => {});
        }
        const curQuota = orchestrator.quota.getSnapshot();
        if (!curQuota.available || (!curQuota.geminiAvailable && orchestrator.gemini.getBinaryInfo().available)) {
          void orchestrator.refreshQuota(false).catch(() => {});
        }
        const snap = orchestrator.getSnapshot({
          ...fleetSnapshot,
          swarmId: args.swarm_id ?? null,
          includeSwarmDetail: Boolean(args.swarm_id),
          sinceSeq: args.since_seq,
          knownCount: args.known_count,
          tail: Math.min(args.tail ?? DEFAULT_UI_TAIL, DEFAULT_UI_TAIL),
        });
        if (args.etag && args.etag === snap.etag) {
          return okJson('unchanged', { unchanged: true, etag: snap.etag });
        }
        return uiSnapshotResult(snap);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_control',
    {
      title: 'UI Fleet Control',
      description: 'App-only tool for approving, interrupting, killing, merging, or archiving swarms from the Global Center.',
      inputSchema: {
        swarm_id: z.string().optional(),
        action: z.enum([
          'interrupt',
          'kill',
          'kill_all',
          ...sharedActions,
          'compact',
          'sync',
          'refresh_quota',
          'approve',
          'approve_session',
          'decline',
          'cancel_approval',
          'merge',
          'archive',
          'unarchive',
          'merge_team',
          'set_overseer_mode',
          'set_budget_guard',
        ]),
        worker: z.string().optional(),
        team: z.string().optional(),
        overseer_mode: overseerMode.optional(),
        budget_guard: budgetGuard.optional(),
        text: z.string().optional(),
        approval_id: z.string().optional(),
        proposal_id: z.string().optional(),
        lock_name: z.string().optional(),
        remove_worktree: z.boolean().optional(),
        squash: z.boolean().optional(),
        include_swarm: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        let result: Record<string, unknown> = {};
        const shared = await sharedControl(orchestrator, args);
        if (shared) {
          result = shared.structuredContent;
        } else if (args.action === 'interrupt' && args.worker) {
          result = (await orchestrator.interruptWorker({
            swarmId: args.swarm_id,
            worker: args.worker,
          })) as unknown as Record<string, unknown>;
        } else if (args.action === 'kill' && args.worker) {
          result = (await orchestrator.killWorker({
            swarmId: args.swarm_id,
            worker: args.worker,
            removeWorktree: args.remove_worktree,
          })) as unknown as Record<string, unknown>;
        } else if (args.action === 'kill_all' && args.swarm_id) {
          result = (await orchestrator.killAllWorkers(
            args.swarm_id,
            args.remove_worktree === true,
          )) as unknown as Record<string, unknown>;
        } else if (args.action === 'merge_team' && args.team) {
          result = { ...await orchestrator.mergeTeamBranchAsync({ swarmId: args.swarm_id, team: args.team, squash: args.squash }) };
        } else if (args.action === 'set_overseer_mode' && args.worker && args.overseer_mode) {
          result = { member: orchestrator.setOverseerMode({ swarmId: args.swarm_id, worker: args.worker, mode: args.overseer_mode }) };
        } else if (args.action === 'set_budget_guard' && args.budget_guard) {
          result = { budgetGuard: orchestrator.setBudgetGuard({ swarmId: args.swarm_id, mode: args.budget_guard }) };
        } else if (args.action === 'merge' && args.worker) {
          result = (await orchestrator.mergeWorktreeAsync({
            swarmId: args.swarm_id,
            worker: args.worker,
            squash: args.squash,
          })) as unknown as Record<string, unknown>;
        } else if (args.action === 'sync' && args.worker) {
          result = (await orchestrator.syncWorktreeAsync({
            swarmId: args.swarm_id,
            worker: args.worker,
          })) as unknown as Record<string, unknown>;
        } else if (args.action === 'compact' && args.worker) {
          result = (await orchestrator.compactWorker({
            swarmId: args.swarm_id,
            worker: args.worker,
          })) as unknown as Record<string, unknown>;
        } else if (args.action === 'refresh_quota') {
          result = (await orchestrator.refreshQuota(true)) as unknown as Record<string, unknown>;
        } else if ((args.action === 'archive' || args.action === 'unarchive') && args.swarm_id) {
          result = orchestrator.archiveSwarm(
            args.swarm_id,
            args.action === 'archive',
          ) as unknown as Record<string, unknown>;
        } else if (args.approval_id) {
          const map: Record<string, 'accept' | 'acceptForSession' | 'decline' | 'cancel'> = {
            approve: 'accept',
            approve_session: 'acceptForSession',
            decline: 'decline',
            cancel_approval: 'cancel',
          };
          result = orchestrator.resolveApproval({
            swarmId: args.swarm_id,
            approvalId: args.approval_id,
            decision: map[args.action],
            answerText: args.text,
          }) as unknown as Record<string, unknown>;
        } else {
          throw new Error(`Missing required arguments for action "${args.action}"`);
        }

        const snap = orchestrator.getSnapshot({
          ...fleetSnapshot,
          swarmId: args.swarm_id ?? null,
          includeSwarmDetail: args.include_swarm ?? Boolean(args.swarm_id),
        });
        return uiSnapshotResult(snap, 'ok', result);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_worker_detail',
    {
      title: 'UI Worker Detail',
      description: 'App-only tool fetching a worker’s event timeline and git diff for the Global Center peek drawer.',
      inputSchema: {
        swarm_id: z.string(),
        worker: z.string(),
        event_limit: z.number().int().min(10).max(200).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const detail = await orchestrator.getWorkerDetailAsync({
          swarmId: args.swarm_id,
          worker: args.worker,
          eventLimit: args.event_limit ?? 80,
        });
        return okJson('ok', compactWorkerDetailForMcp(detail, true), MAX_MCP_UI_RESPONSE_BYTES);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_usage_analytics',
    {
      title: 'UI Usage & Quota Analytics',
      description: 'App-only tool returning bounded historical token usage, tokens-per-1% efficiency, and weekly local-vs-global quota attribution.',
      inputSchema: {
        granularity: z.enum(['hour', 'day', 'week']).optional(),
        start_ms: z.number().optional(),
        end_ms: z.number().optional(),
        limit: z.number().int().min(1).max(180).optional(),
        codex_cycle_key: z.string().optional(),
        gemini_cycle_key: z.string().optional(),
        claude_cycle_key: z.string().optional(),
        refresh: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        if (args.refresh) {
          await orchestrator.refreshQuota(true);
        } else {
          const q = orchestrator.quota.getSnapshot();
          if (!q.available || (!q.geminiAvailable && orchestrator.gemini.getBinaryInfo().available)) {
            void orchestrator.refreshQuota(false).catch(() => {});
          }
        }
        const data = orchestrator.getUsageAnalytics({
          granularity: args.granularity,
          startMs: args.start_ms,
          endMs: args.end_ms,
          limit: args.limit,
          codexCycleKey: args.codex_cycle_key ?? null,
          geminiCycleKey: args.gemini_cycle_key ?? null,
          claudeCycleKey: args.claude_cycle_key ?? null,
        });
        return okJson('ok', data as unknown as Record<string, unknown>, MAX_MCP_UI_RESPONSE_BYTES);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_replay_states',
    {
      title: 'UI Graph Replay States',
      description: 'App-only lazy loader for historical member states when scrubbing a swarm timeline in the Control Center.',
      inputSchema: {
        swarm_id: z.string(),
        since_seq: z.number().int().min(0).optional(),
        up_to_seq: z.number().int().min(0).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const swarm = orchestrator.store.getSwarm(args.swarm_id);
        if (!swarm) throw new Error(`Unknown swarm "${args.swarm_id}"`);
        const sinceSeq = args.since_seq ?? 0;
        const upToSeq = args.up_to_seq ?? Math.min(sinceSeq + 199, orchestrator.store.getHeadSeq(swarm.id));
        const states = orchestrator.store.getReplayStates(swarm.id, { sinceSeq, upToSeq });
        return okJson(
          'ok',
          { swarmId: swarm.id, head: orchestrator.store.getHeadSeq(swarm.id), states },
          MAX_MCP_UI_RESPONSE_BYTES,
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_messages',
    {
      title: 'UI Earlier Board Messages',
      description: 'App-only paginated board message loader for Control Center drawer history.',
      inputSchema: {
        swarm_id: z.string(),
        before: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const swarm = orchestrator.store.getSwarm(args.swarm_id);
        if (!swarm) throw new Error(`Unknown swarm "${args.swarm_id}"`);
        const slice = orchestrator.store.getEarlierMessages(swarm.id, {
          before: args.before ?? 0,
          limit: Math.min(200, args.limit ?? 200),
        });
        const messages = slice.messages.map(({ memberStates, memberStatesIsDelta, ...m }) => ({
          ...m,
          text: truncateString(m.text, 8000),
        }));
        return okJson('ok', { swarmId: swarm.id, ...slice, messages }, MAX_MCP_UI_RESPONSE_BYTES);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_artifact_content',
    {
      title: 'UI Artifact Preview Content',
      description: 'App-only bounded artifact reader (markdown/text or resized image thumbnail data URL) for Control Center Reports tab.',
      inputSchema: {
        swarm_id: z.string(),
        artifact_id: z.string(),
        thumb: z.boolean().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const swarm = orchestrator.store.getSwarm(args.swarm_id);
        if (!swarm) throw new Error(`Unknown swarm "${args.swarm_id}"`);
        const resolved = orchestrator.store.resolveArtifactFilePath(swarm.id, args.artifact_id);
        if (!resolved) throw new Error(`Artifact "${args.artifact_id}" not found`);
        const st = await stat(resolved.filePath).catch(() => null);
        if (!st || !st.isFile()) throw new Error('Artifact file does not exist on disk');

        if (resolved.mimeType.startsWith('image/')) {
          const artifactsDir = join(orchestrator.store.dataDir, 'swarms', swarm.id, 'artifacts');
          let servePath = resolved.filePath;
          let serveMime = resolved.mimeType;
          let serveSize = st.size;
          if (args.thumb !== false || st.size > 140 * 1024) {
            const thumb = await ensureImageThumbnailAsync({
              filePath: resolved.filePath,
              mimeType: resolved.mimeType,
              artifactsDir,
              artifactId: resolved.artifact.id,
              sourceSize: st.size,
              sourceMtimeMs: st.mtimeMs,
            });
            if (thumb) {
              servePath = thumb.filePath;
              serveMime = thumb.mimeType;
              serveSize = thumb.size;
            }
          }
          if (serveSize > 180 * 1024) {
            return okJson('ok', {
              artifact: resolved.artifact,
              kind: 'image',
              mimeType: serveMime,
              sizeBytes: st.size,
              tooLargeForInline: true,
              dataUrl: null,
            });
          }
          const buf = await readFile(servePath);
          return okJson(
            'ok',
            {
              artifact: resolved.artifact,
              kind: 'image',
              mimeType: serveMime,
              sizeBytes: st.size,
              dataUrl: `data:${serveMime};base64,${buf.toString('base64')}`,
            },
            MAX_MCP_UI_RESPONSE_BYTES,
          );
        }

        if (
          resolved.mimeType.startsWith('text/') ||
          resolved.mimeType.includes('json') ||
          resolved.artifact.kind === 'markdown' ||
          resolved.artifact.kind === 'report'
        ) {
          const rawBuf = await readFile(resolved.filePath);
          const maxChars = 120_000;
          const fullText = rawBuf.toString('utf8');
          return okJson(
            'ok',
            {
              artifact: resolved.artifact,
              kind: resolved.artifact.kind,
              mimeType: resolved.mimeType,
              sizeBytes: st.size,
              truncated: fullText.length > maxChars,
              text: fullText.slice(0, maxChars),
            },
            MAX_MCP_UI_RESPONSE_BYTES,
          );
        }

        return okJson('ok', {
          artifact: resolved.artifact,
          kind: resolved.artifact.kind,
          mimeType: resolved.mimeType,
          sizeBytes: st.size,
          path: resolved.filePath,
          text: null,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_portfolio',
    {
      title: 'UI Portfolio HQ',
      description: 'App-only read-only Portfolio HQ manifest loader and live worktree/T3 rescan for the Command Center Portfolio tab.',
      inputSchema: {
        refresh: z.boolean().optional().describe('Run a read-only live scan of worktrees and active T3/Codex sessions before returning.'),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await loadOrSyncPortfolio({
          refresh: Boolean(args.refresh),
          quota: orchestrator.quota.getSnapshot(),
          policy: orchestrator.getQuotaPolicy(),
          computeDataDir: orchestrator.store.dataDir,
        });
        return okJson('ok', res as unknown as Record<string, unknown>, MAX_MCP_UI_RESPONSE_BYTES);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'codex_swarm_resources',
    {
      title: 'Global Compute Resources & Leases',
      description:
        'Inspect live PC + Google Cloud CPU/GPU + VPS telemetry, run compute doctor diagnostics (burn/runway, idle VMs, swap/disk/queues), ask the central compute router where a project should run a workload (light|heavy-cpu|heavy-gpu|auto), or acquire/release cross-project global leases shared with T3 Code and Codex Desktop.',
      inputSchema: strictInput({
        action: z.enum(['status', 'route', 'acquire', 'release', 'doctor']).optional().describe('Action (default "status"). Use "doctor" for compute burn/runway and idle-VM/budget diagnostics.'),
        project: z.string().optional().describe('Project slug (e.g. "brielu", "mmorpg-assets-3d", "bay9", "fabricas-kernel", "investigaciones").'),
        profile: z.enum(['light', 'heavy-cpu', 'heavy-gpu', 'auto']).optional().describe('Workload profile for action="route".'),
        pool: z.enum(['local-build', 'local-browser', 'local-gpu', 'gcp-cpu', 'gcp-gpu', 'vps']).optional().describe('Global lease pool for action="acquire".'),
        holder: z.string().optional().describe('Short label for the lease holder (e.g. "bay9-build").'),
        command: z.string().optional().describe('Optional command summary attached to the lease.'),
        ttl_seconds: z.number().int().min(30).max(86400).optional().describe('Lease TTL in seconds (default 1800).'),
        lease_id: z.string().optional().describe('Lease ID or holder name to release for action="release".'),
      }),
    },
    async (args) => {
      try {
        const act = args.action ?? 'status';
        if (act === 'doctor') {
          const report = buildComputeDoctorReport(orchestrator.compute.getSnapshot());
          return okJson(formatComputeDoctorReport(report), report as unknown as Record<string, unknown>);
        }
        if (act === 'route') {
          const project = required(args.project, 'project', 'codex_swarm_resources(route)');
          const rec = orchestrator.compute.recommendRoute(project, (args.profile ?? 'auto') as ComputeProfile);
          const lines = [
            `Route for ${rec.project} (${rec.profile}) → ${rec.target} [pool=${rec.pool} ${rec.poolUsed}/${rec.poolCapacity}, allowed=${rec.allowed}]`,
            `Reason: ${rec.reason}`,
            ...rec.warnings.map((w) => `Warning: ${w}`),
            `Suggested command: ${rec.suggestedPrefix}`,
          ];
          return okJson(lines.join('\n'), rec as unknown as Record<string, unknown>);
        }
        if (act === 'acquire') {
          const pool = required(args.pool, 'pool', 'codex_swarm_resources(acquire)') as LeasePoolName;
          const project = args.project?.trim() || 'general';
          const holder = args.holder?.trim() || 'coordinator';
          const res = orchestrator.compute.acquireLease({
            pool,
            project,
            holder,
            tool: 'antigravity',
            command: args.command,
            ttlSeconds: args.ttl_seconds,
          });
          return okJson(
            res.acquired && res.lease
              ? `Acquired global lease ${res.lease.id} on ${pool} for ${project}/${holder} (expires ${res.lease.expiresAt}).`
              : `Could not acquire ${pool}: ${res.reason}`,
            res as unknown as Record<string, unknown>,
          );
        }
        if (act === 'release') {
          const id = required(args.lease_id ?? args.holder, 'lease_id', 'codex_swarm_resources(release)');
          const res = orchestrator.compute.releaseLease(id);
          return okJson(
            res.released ? `Released ${res.count} global compute lease(s) matching "${id}".` : `No active lease matching "${id}".`,
            res as unknown as Record<string, unknown>,
          );
        }
        const snap = orchestrator.compute.getSnapshot();
        const pc = snap.localPc;
        const cl = snap.cloud;
        const poolLines = ALL_LEASE_POOLS.map((p) => {
          const st = snap.poolStatus[p];
          return `- ${p}: ${st.used}/${st.capacity}${st.holders.length ? ` (${st.holders.join(', ')})` : ''}`;
        });
        const bg = snap.budgetGuard;
        const doctorReport = buildComputeDoctorReport(snap);
        const critCount = doctorReport.findings.filter((f) => f.severity === 'critical').length;
        const warnCount = doctorReport.findings.filter((f) => f.severity === 'warn').length;
        const topCodes = doctorReport.findings
          .filter((f) => f.severity === 'critical' || f.severity === 'warn')
          .slice(0, 3)
          .map((f) => f.code);
        const promoSummary =
          bg.promoEnabled && bg.estimatedCreditsRemainingUsd !== null && bg.safeCreditsSpendableNowUsd !== null
            ? ` | Promo: ~USD ${bg.estimatedCreditsRemainingUsd.toFixed(2)} rest. (utilizable USD ${bg.safeCreditsSpendableNowUsd.toFixed(2)}${bg.expiresAt ? `, vence ${bg.expiresAt}` : ''})`
            : '';
        const text = [
          `PC Local [${pc.pressure}]: ${pc.cpuCount} CPUs (load ${pc.load1m}) | RAM ${pc.memUsedGb}/${pc.memTotalGb} GiB (avail ${pc.memAvailableGb} GiB) | Swap ${pc.swapUsedPct}% | Disk ${pc.diskFreeGb} GB free${pc.gpu ? ` | GPU ${pc.gpu.name} ${pc.gpu.memoryUsedMb}/${pc.gpu.memoryTotalMb} MiB (${pc.gpu.utilizationPct}%)` : ''}`,
          `GCP CPU (${cl.gcpCpu.name}): ${cl.gcpCpu.status} (${cl.gcpCpu.vcpu ?? '?'} vCPU, ${cl.gcpCpu.zone ?? '?'}, $${cl.gcpCpu.rateUsdPerHour ?? '?'}/h) | requesters: ${cl.gcpCpu.activeRequesters.join(', ') || 'none'}`,
          `GCP GPU (${cl.gcpGpu.name}): ${cl.gcpGpu.status} (L4, ${cl.gcpGpu.zone ?? '?'}, $${cl.gcpGpu.rateUsdPerHour ?? '?'}/h)`,
          `Cloud Budget (${cl.monthlyMonthKey}): USD ${cl.monthlySpendUsd.toFixed(2)} / USD ${snap.config.cloudBudget.monthlyCapUsd} (hard stop ef. $${bg.effectiveMonthlyHardStopUsd.toFixed(2)}, credits-only)${promoSummary} | VPS: ${cl.vps.paused ? 'paused' : 'ready'}`,
          `Burn/Runway: ${formatBurnSummaryLine(doctorReport.burn)}`,
          `Doctor [${doctorReport.health.toUpperCase()}]: ${critCount} critical, ${warnCount} warn${topCodes.length ? ` (${topCodes.join(', ')})` : ''}`,
          'Global Lease Pools:',
          ...poolLines,
        ].join('\n');
        return okJson(text, snap as unknown as Record<string, unknown>, MAX_MCP_UI_RESPONSE_BYTES);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_policy',
    {
      title: 'UI Routing & Quota Policy Settings',
      description: 'App-only tool to read, save, or reset persistent quota bands, default budget_guard, and tiered model routing (policy.json).',
      inputSchema: {
        action: z.enum(['get', 'save', 'reset']).optional(),
        policy: z.record(z.unknown()).optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const act = args.action ?? 'get';
        const policy =
          act === 'save'
            ? orchestrator.updateQuotaPolicy(args.policy)
            : act === 'reset'
              ? orchestrator.resetQuotaPolicy()
              : orchestrator.getQuotaPolicy();
        const availableModels = {
          codex: orchestrator.codex.getCachedModels().filter((m) => !m.hidden).map((m) => ({
            id: m.id,
            displayName: m.displayName,
            efforts: m.supportedReasoningEfforts,
          })),
          gemini: orchestrator.gemini.getCachedModels().filter((m) => !m.hidden).map((m) => ({
            id: m.id,
            displayName: m.displayName,
            efforts: m.supportedReasoningEfforts,
          })),
          claude: orchestrator.claude.getCachedModels().filter((m) => !m.hidden).map((m) => ({
            id: m.id,
            displayName: m.displayName,
            efforts: m.supportedReasoningEfforts,
          })),
        };
        return okJson('ok', {
          policy,
          defaults: DEFAULT_QUOTA_POLICY,
          filePath: orchestrator.policy.filePath,
          availableModels,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'ui_compute',
    {
      title: 'UI Global Compute Resources',
      description: 'App-only tool for the Command Center Resources tab: live PC + GCP + VPS telemetry, compute.json editor, and global lease management.',
      inputSchema: {
        action: z.enum(['get', 'save', 'reset', 'release_lease']).optional(),
        config: z.record(z.unknown()).optional(),
        lease_id: z.string().optional(),
      },
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const act = args.action ?? 'get';
        if (act === 'save' && args.config) {
          orchestrator.compute.updateConfig(args.config);
        } else if (act === 'reset') {
          orchestrator.compute.resetConfig();
        } else if (act === 'release_lease' && args.lease_id) {
          orchestrator.compute.releaseLease(args.lease_id);
        }
        const snap = orchestrator.compute.getSnapshot();
        const doctor = buildComputeDoctorReport(snap);
        return okJson(
          'ok',
          { ...(snap as unknown as Record<string, unknown>), doctor },
          MAX_MCP_UI_RESPONSE_BYTES,
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  return server;
}
