import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod/v4';
import {
  BoardStore, DEFAULT_HIERARCHY_POLICY, canMemberPostChannel, getMemberDepth, getMemberTier,
  isMessageVisibleToMember, isOverseerOrObserver, isSwarmHierarchical, normalizeChannelId,
  normalizeGroupId, parseMentions, inferMimeType,
} from './board-store.js';
import { ResourceLockManager } from './resource-locks.js';
import { assertNoUnknownKeys } from './schema-strict.js';
import { AgyCliClient } from './agy-client.js';
import { ClaudeCliClient } from './claude-client.js';
import {
  defaultEffortForModel,
  inferRuntimeFromModel,
  normalizeRuntime,
  workerEnv,
  type RuntimeImageInput,
  type WorkerRuntimeAdapter,
} from './runtime-adapter.js';
import {
  CodexAppServerClient,
  CodexRuntimeAdapter,
  type DynamicToolDefinition,
  type JsonRpcNotification,
  type JsonRpcServerRequest,
} from './codex-client.js';
import { QuotaTracker, type DialogueActivityCheck } from './quota-tracker.js';
import { PolicyStore } from './policy-store.js';
import { ComputeStore } from './compute-store.js';
import {
  evaluateQuotaPosture,
  pickCrossFamilyReviewer,
  resolveAutoRoutingAndBudget,
  type QuotaPolicyConfig,
} from './quota-policy.js';
import { UsageAnalyticsStore } from './usage-analytics.js';
import type {
  ApprovalMode,
  BoardAttachment,
  BudgetGuardMode,
  CompletionGate,
  CrossFamilyReviewConfig,
  ModelTier,
  OwnershipMode,
  ServiceTier,
  ShareDepsMode,
  SplitProposal,
  SplitProposalSlice,
  BoardMessage,
  HierarchyPolicy,
  MachineDialogueStatus,
  MemberTier,
  MergeStrategy,
  OverseerMode,
  WorkerRuntime,
  GlobalPendingApproval,
  PendingApproval,
  QuotaSnapshot,
  SandboxMode,
  SwarmGroup,
  SwarmMember,
  SwarmMeta,
  SwarmSnapshot,
  SystemAttentionItem,
  UsageAnalyticsResponse,
  UsageGranularity,
  WakeMode,
  WorkerEvent,
  WorkerFileChange,
  WorkspaceMode,
} from './types.js';
import {
  cancelDeferredCleanup,
  createWorkerWorktreeAsync,
  globsOverlap, mergeManyWorktrees, pruneWorktrees, resetWorktreeToHead,
  ensureTeamIntegrationBranch,
  isGitRepoWithHead,
  mergeBranchIntoTarget,
  removeTeamIntegrationBranch,
  getWorktreeDiff,
  getWorktreeDiffAsync,
  invalidateWorktreeDiffCache,
  mergeWorkerWorktree,
  removeWorkerWorktreeAsync,
  syncWorkerWorktree,
  syncWorktreeFromWorker,
  validateWorktreeRoot,
  type WorktreeDiffResult,
  type WorktreeMergeResult,
  type WorktreePruneResult,
  type WorktreeSyncResult,
  type WorktreeSyncFromWorkerResult,
} from './worktree-manager.js';
import {
  isGitRepoWithHeadAsync,
  mergeBranchIntoTargetAsync,
  mergeManyWorktreesAsync,
  mergeWorkerWorktreeAsync,
  pruneWorktreesAsync,
  removeTeamIntegrationBranchAsync,
  resetWorktreeToHeadAsync,
  shutdownWorktreeRunner,
  syncWorkerWorktreeAsync,
  syncWorktreeFromWorkerAsync,
  validateWorktreeRootAsync,
  withRepoWriteLocks,
} from './worktree-runner.js';

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_NAMES = new Set(['all', 'coordinator', 'user', 'system']);
const QUOTA_RE = /RESOURCE_EXHAUSTED|rate.?limit|quota|\b429\b|capacity|too many requests|insufficient_quota/i;
const STUCK_MS = 10 * 60 * 1000;
const HIGH_CONTEXT_RATIO = 0.78;

export interface SpawnWorkerOptions {
  swarmId?: string;
  name: string;
  brief: string;
  role?: string;
  group?: string;
  groupLabel?: string;
  groupDescription?: string;
  focus?: string;
  model?: string;
  effort?: string;
  serviceTier?: ServiceTier;
  wakeMode?: WakeMode;
  workspace?: WorkspaceMode;
  sandbox?: SandboxMode;
  approvalMode?: ApprovalMode;
  runtime?: WorkerRuntime | 'auto';
  modelTier?: ModelTier;
  budgetGuard?: BudgetGuardMode;
  priority?: 'p0' | 'normal';
  tier?: MemberTier;
  parent?: string;
  overseerMode?: OverseerMode;
  mergeStrategy?: MergeStrategy;
  baseBranch?: string;
  forkFrom?: string;
  n?: number;
  tasks?: string[];
  ownedFiles?: string[];
  ownershipMode?: OwnershipMode;
  completionGate?: CompletionGate;
  autoCompact?: boolean;
  shareDeps?: ShareDepsMode;
  sharePaths?: string[];
  contracts?: string[];
}

export interface WaitOptions {
  swarmId?: string;
  sinceSeq?: number;
  workers?: string[];
  channel?: string;
  waitForAllIdle?: boolean;
  /** Wake early from wait_for_all_idle on worker errors, approvals, questions, or split proposals (default true). */
  wakeOnUrgent?: boolean;
  timeoutSeconds?: number;
  maxTimeoutSeconds?: number;
  includeKilled?: boolean;
  leadsOnly?: boolean;
  signal?: AbortSignal;
}

export interface WaitResult {
  killedOmittedCount?: number;
  hiddenTeamPostCount?: number;
  hiddenTeamChannels?: string[];
  reason:
    | 'mention'
    | 'worker_completed'
    | 'worker_errored'
    | 'worker_stalled'
    | 'approval_needed'
    | 'all_idle'
    | 'timeout'
    | 'no_active_workers';
  head: number;
  newMessages: BoardMessage[];
  pendingApprovals: PendingApproval[];
  systemAttention: SystemAttentionItem[];
  workers: Array<{
    name: string;
    model: string;
    effort: string;
    status: string;
    paused?: boolean;
    idleForSec?: number | null;
    activity: string | null;
    error: string | null;
    errorKind?: 'quota' | 'error' | null;
    branchName: string | null;
    steps: number;
    contextUsed?: number;
    contextMax?: number | null;
  }>;
}

function validateWorkerBaseName(name: string): string {
  const clean = name.trim().toLowerCase();
  if (!WORKER_NAME_RE.test(clean)) {
    throw new Error(
      `Invalid worker name "${name}". Use 1-24 chars: lowercase letters, digits, hyphens, or underscores, starting with a letter/digit.`,
    );
  }
  if (RESERVED_NAMES.has(clean) || clean.startsWith('coordinator-')) {
    throw new Error(`Worker name "${clean}" is reserved.`);
  }
  return clean;
}

function ownershipConflicts(proposed: Pick<SwarmMember, 'name' | 'ownedFiles'>[], active: SwarmMember[]) {
  const others: Pick<SwarmMember, 'name' | 'ownedFiles'>[] = [...active];
  const conflicts: string[] = [];
  for (const entry of proposed) {
    for (const other of others) {
      const overlaps = globsOverlap(entry.ownedFiles ?? [], other.ownedFiles ?? []);
      if (overlaps.length) conflicts.push(`@${entry.name} and @${other.name}: ${overlaps.join(', ')}`);
    }
    others.push(entry);
  }
  return conflicts;
}

function buildWorkerDynamicTools(): DynamicToolDefinition[] {
  return [
    {
      type: 'function',
      name: 'swarm_post',
      description:
        'Post a message to the shared Agy-Codex-Swarms board. Include @coordinator to notify Gemini, @<worker> to wake/steer a peer Codex worker, @#<group> to message an entire workstream group, or @all to broadcast. Set group_only=true for intra-group chatter that does not need to clutter other groups.',
      inputSchema: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: 'Message body. Use @coordinator, @<worker>, @#<group>, or @all for mentions.',
          },
          attachments: z.toJSONSchema(attachments.unwrap()),
          group_only: {
            type: 'boolean',
            description:
              'If true and you belong to a group, scopes this post to your group channel (still visible to @coordinator and any explicitly @mentioned peers).',
          },
        },
        required: ['text'],
      },
    },
    {
      type: 'function',
      name: 'swarm_read',
      description:
        'Read recent or unread messages from the swarm board. Defaults to main + your own group channel + posts mentioning you (keeping unrelated group chatter out of your context).',
      inputSchema: {
        type: 'object',
        properties: {
          since_seq: {
            type: 'integer',
            description: 'Only return messages with seq > since_seq. Omit to read unread posts.',
          },
          limit: {
            type: 'integer',
            description: 'Maximum number of messages to return (default 30).',
          },
          group: {
            type: 'string',
            description: 'Optional channel/group id to filter by (e.g. "main" or "backend").',
          },
          all_groups: {
            type: 'boolean',
            description: 'If true, return posts across all group channels regardless of your group.',
          },
          ...readOptionsSchema,
        },
      },
    },
    {
      type: 'function',
      name: 'swarm_status',
      description:
        'Discover who is working on what across the swarm: returns every workstream group (id, label, description, members) and every worker (name, group, focus, role, model, status, branch, live activity).',
      inputSchema: {
        type: 'object',
        properties: {
          group: {
            type: 'string',
            description: 'Optional group id to filter members by (e.g. "backend").',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'swarm_ask_coordinator',
      description:
        'Escalate a question or design decision directly to @coordinator (Gemini) and the human user.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Clear question or decision needed.' },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of recommended options.',
          },
        },
        required: ['question'],
      },
    },
  ];
}

const scope = z.enum(['team', 'leads']).optional();
const wakeMode = z.enum(['mentions', 'any', 'none']).optional();
const textField = z.string().trim().min(1);
const page = { since_seq: z.number().int().nonnegative().optional(), limit: z.number().int().positive().optional() };
const readOptions = {
  full: z.boolean().optional().describe('Return verbatim messages without truncation. Defaults to false.'),
  max_chars_per_message: z.number().int().min(1).max(24000).optional().describe('Characters per message. Defaults to 3000.'),
};
const readOptionsSchema = z.toJSONSchema(z.object(readOptions)).properties;
const question = z.object({ question: textField, options: z.array(z.string()).optional() });
const artifactKind = z.enum(['image', 'video', 'markdown', 'report', 'file']);
const attachments = z.array(z.strictObject({
  kind: artifactKind, id: textField.optional(), artifact_id: textField.optional(), artifactId: textField.optional(),
  path: textField.optional(), mime_type: textField.optional(), mimeType: textField.optional(),
  tag: textField.optional(), title: textField.optional(), caption: z.string().optional(), version: z.number().optional(),
})).optional();
const lockTool = z.object({
  action: z.enum(['acquire', 'release', 'list']).optional(), name: textField.optional(),
  ttl_seconds: z.number().optional(), wait_seconds: z.number().optional(), release_on_turn_end: z.boolean().optional(),
});
const submitTool = z.object({
  title: textField, summary: z.string().optional(), path: textField.optional(), tag: textField.optional(),
  kind: artifactKind.optional(), compare_to: textField.optional(), step: z.union([z.number(), z.string()]).optional(),
  metrics: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  post_to_board: z.boolean().optional(), channel: textField.optional(),
});
const listTool = z.object({
  worker: textField.optional(), kind: artifactKind.optional(), tag: textField.optional(), latest_only: z.boolean().optional(),
});
const inspectTool = z.object({ artifact_id: textField, include_image: z.boolean().optional() });
const contractTool = z.object({ ids: z.array(textField).optional() });
const splitOptions = {
  model: textField.optional(), effort: textField.optional(), runtime: z.enum(['codex', 'gemini', 'claude']).optional(),
  workspace: z.enum(['inherit', 'worktree']).optional(),
};
const splitTool = z.object({
  rationale: textField, continue_slice: z.number().int().nonnegative().optional(), fork_from_self: z.boolean().optional(),
  slices: z.array(z.strictObject({
    name: textField, brief: textField, focus: textField.optional(), owned_files: z.array(textField),
    contract_note: textField.optional(), ...splitOptions,
  })).min(1),
});
const spawnChild = z.object({
  owned_files: z.array(textField).optional(), ownership_mode: z.enum(['warn', 'block']).optional(),
  auto_compact: z.boolean().optional(), share_deps: z.enum(['junction', 'node_path', 'none']).optional(),
  share_paths: z.array(textField).optional(),
  contracts: z.array(textField).optional(),
  completion_gate: z.strictObject({
    require_artifact: z.boolean().optional(), required_tags: z.array(textField).optional(),
    visual_checklist: textField.optional(), verify_command: textField.optional(),
    verify_timeout_seconds: z.number().int().min(5).max(300).optional(),
    max_retries: z.number().int().nonnegative().optional(),
  }).optional(),
  name: textField, brief: textField,
  model: textField.optional(), effort: textField.optional(),
  service_tier: z.enum(['default', 'fast']).optional(),
  runtime: z.enum(['codex', 'gemini', 'claude']).optional(),
  workspace: z.enum(['inherit', 'worktree']).optional(),
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
  focus: z.string().optional(), role: z.string().optional(), wake_mode: wakeMode,
  tier: z.enum(['worker', 'sub_orchestrator']).optional(),
});
const overseerControl = z.object({
  action: z.enum(['steer', 'interrupt', 'compact']), worker: textField, text: textField.optional(),
});
const teamControl = overseerControl.extend({
  action: z.enum(['steer', 'interrupt', 'kill', 'set_model', 'compact', 'recycle', 'set_wake_mode', 'approve_split', 'reject_split']),
  worker: textField.optional(), proposal_id: textField.optional(), reason: textField.optional(),
  skip_slices: z.array(z.number().int().nonnegative()).optional(), overrides: z.strictObject(splitOptions).optional(),
  model: textField.optional(), effort: textField.optional(),
  service_tier: z.enum(['default', 'fast']).optional(),
  wake_mode: wakeMode,
  reset_worktree: z.boolean().optional(), compact: z.boolean().optional(),
  focus: z.string().optional(), owned_files: z.array(textField).optional(), force: z.boolean().optional(),
  remove_worktree: z.boolean().optional(), force_delete_branch: z.boolean().optional(),
});
const teamWorktree = z.object({
  action: z.enum(['diff', 'sync', 'sync_from_worker', 'merge', 'cleanup']), worker: textField,
  from_worker: textField.optional(), files: z.array(textField).optional(), force: z.boolean().optional(),
  preserve_uncommitted: z.boolean().optional(),
  mode: z.enum(['merge', 'rebase']).optional(), squash: z.boolean().optional(),
  force_delete_branch: z.boolean().optional(),
});

function tool(name: string, description: string, schema: z.ZodObject): DynamicToolDefinition {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema);
  return { name, description, type: 'function', inputSchema };
}

function buildToolsForMember(member: SwarmMember, hierarchical: boolean): DynamicToolDefinition[] {
  const common = [
    tool('swarm_lock', 'Acquire (default), release or list named locks. Set wait_seconds up to 270s to block in FIFO order until released, with no polling. Leases default to 180s and release on turn end.', lockTool),
    tool('swarm_read_contracts', 'Read all pinned contracts or selected IDs.', contractTool),
    tool('swarm_submit_artifact', 'Submit a progress report or a local file. Reuse a tag for a new version.', submitTool),
    tool('swarm_list_artifacts', 'List progress reports, newest first.', listTool),
    tool('swarm_inspect_artifact', 'Inspect a report. Set include_image for image content up to 15 MiB.', inspectTool),
  ];
  if (member.tier !== 'overseer') common.push(tool('swarm_propose_split',
    'Suggest parallel slices. continue_slice is the zero-based index you keep. Continue work while awaiting approval.', splitTool));
  if (!hierarchical) return [...buildWorkerDynamicTools(), ...common];
  if (member.tier === 'overseer') {
    const tools = [
      tool('overseer_list_teams', 'Audit teams, workers, context usage, alerts and quota.', z.object({})),
      tool('overseer_read_channel', 'Read main, leads, overseer or a team channel.', z.object({ channel: textField, ...page })),
      tool('overseer_inspect_worker', 'Inspect a worker and recent events.', z.object({
        worker: textField, event_limit: z.number().int().positive().optional(),
      })),
      tool('swarm_post', 'Post an audit update. Defaults to overseer.', z.object({ text: textField, attachments, channel: textField.optional() })),
    ];
    if (member.overseerMode === 'active') tools.push(tool('overseer_control', 'Steer, interrupt or compact a worker.', overseerControl));
    return [...tools, ...common];
  }
  const lead = member.tier === 'sub_orchestrator';
  const scoped = lead ? { scope } : {};
  const tools = [
    ...common,
    tool('swarm_post', 'Post to your team' + (lead ? ' or leads.' : '.'), z.object({ text: textField, attachments, ...scoped })),
    tool('swarm_read', 'Read recent posts in your channel.', z.object({ ...page, ...readOptions, ...scoped })),
    tool('swarm_status', 'List members in scope.', z.object(scoped)),
  ];
  if (!lead) return [...tools, tool('swarm_ask_lead', 'Ask your lead a question.', question)];
  return [
    ...tools,
    tool('swarm_ask_coordinator', 'Ask @coordinator on #leads.', question),
    tool('team_spawn_worker', 'Delegate a task within your team.', spawnChild),
    tool('team_control', 'Control a direct child or decide a proposal by proposal_id.', teamControl),
    tool('team_worktree', 'Manage a direct child worktree. Use sync_from_worker to copy changes between direct children of your team. Merge only into your team branch.', teamWorktree),
  ];
}

// A child-controlled name or role (e.g. "observer") must never grant audit access.
function channelIdentity(member: SwarmMember) {
  if (!member.parent || member.parent === 'coordinator' || member.tier === 'overseer') return member;
  return { name: member.name, group: member.group, tier: member.tier, role: 'team member' };
}

function reportingChannel(member: SwarmMember): string | undefined {
  if (member.tier === 'overseer') return 'overseer';
  if (member.tier === 'sub_orchestrator') return 'leads';
  return member.parent && member.parent !== 'coordinator' ? member.group ?? undefined : undefined;
}

// Persist per-worker instruction filters alongside the member for resume and handoff.
type WorkerSettings = SwarmMember & {
  contracts?: string[]; nodePath?: string; bridgedPaths?: string[]; queuedImages?: RuntimeImageInput[];
  injectedContractVersions?: Record<string, number>;
};
type SwarmWithRetiredPaths = SwarmMeta & { retiredWorktreePaths?: string[] };
type BoundProposal = SplitProposal & { proposerThreadId: string | null; proposerCreatedAt: string };

// Remember only the contracts that fit in the prompt. Older workers persisted this as seenContracts.
function contractUpdates(swarm: SwarmMeta, member: WorkerSettings, initial = false): string {
  const versions = member.injectedContractVersions ??= member.seenContracts ?? {};
  if (member.seenContracts) member.seenContracts = versions;
  const lines: string[] = [];
  let budget = initial ? 8000 : 6000;
  for (const c of Object.values(swarm.contracts ?? {})) {
    if (member.contracts && !member.contracts.includes(c.id)) continue;
    if (Object.hasOwn(versions, c.id) && c.version <= versions[c.id]) continue;
    const block = `[${c.id} v${c.version}] ${c.title}\n${c.content.slice(0, 1800)}`;
    if (block.length > budget && lines.length) break;
    lines.push(block.slice(0, budget));
    budget -= block.length + 2;
    Object.defineProperty(versions, c.id, { value: c.version, writable: true, enumerable: true, configurable: true });
  }
  if (!lines.length) return '';
  const title = initial ? 'Pinned contracts' : 'Updated pinned contract(s)';
  return `${title} (use swarm_read_contracts for full text):\n${lines.join('\n\n')}`;
}

function buildDeveloperInstructions(swarm: SwarmMeta, member: WorkerSettings, resume = false): string {
  const hierarchical = isSwarmHierarchical(swarm);
  const team = member.group ? swarm.groups[member.group] : undefined;
  const params = {
    swarmTitle: swarm.title, workerName: member.name, ...member,
    groups: Object.values(swarm.groups),
    peers: Object.values(swarm.members).filter((m) => m.name !== member.name && !m.killed),
  };
  const peerList =
    params.peers.length > 0
      ? params.peers
          .map((p) => `@${p.name}${p.group ? ` [#${p.group}]` : ''}${p.focus ? ` (${p.focus})` : ''}`)
          .join(', ')
      : '(none yet)';
  const groupList =
    params.groups.length > 0
      ? params.groups
          .map((g) => `#${g.id} (${g.label}${g.description ? `: ${g.description}` : ''})`)
          .join('; ')
      : '(no groups assigned yet)';
  const wtNote =
    params.workspaceMode === 'worktree' && params.branchName
      ? `You are working inside an isolated Git worktree at "${params.cwd}" on branch "${params.branchName}". Make edits freely and leave all changes as normal uncommitted working-tree files — do NOT run \`git add\`, \`git commit\`, or \`git push\` (the worktree gitdir/index.lock lives in the parent repo outside your sandbox). Use \`git --no-optional-locks status\` / \`git diff\` for read-only inspection; the coordinator will review your diff and auto-commit + merge your branch cleanly.`
      : `You are working in the shared workspace at "${params.cwd}". Coordinate via the board before touching files owned by another worker.`;

  const gate = member.completionGate;
  const instructions = [
    member.bridgedPaths?.length && `SAFETY: Bridged shared directories (${member.bridgedPaths.join(', ')}) link to the parent repo — NEVER run npm ci, pnpm install, rm -rf, or modify files inside them.`,
    member.ownedFiles?.length && `Owned files (${member.ownershipMode ?? 'warn'}): ${member.ownedFiles.join(', ')}. Keep edits inside this scope.`,
    gate && member.gateStatus !== 'bypassed' && [
      'Completion gate.',
      (gate.requireArtifact || gate.requiredTags?.length) && 'Use swarm_submit_artifact for required progress reports.',
      gate.requireArtifact && 'Submit at least one artifact.',
      gate.requiredTags?.length && 'Required tags: ' + gate.requiredTags.join(', '),
      gate.visualChecklist && 'Visual checklist: ' + gate.visualChecklist,
      gate.verifyCommand && `Automatic verification command will run on completion: \`${gate.verifyCommand}\`. Ensure it passes cleanly.`,
      gate.crossFamilyReview?.enabled && 'An independent cross-family blind reviewer will inspect your diff/artifacts on completion.',
    ].filter(Boolean).join(' '),
    !resume && contractUpdates(swarm, member, true),
  ].filter(Boolean).join('\n');

  if (hierarchical) {
    const intro = [
      `You are @${member.name} (${member.role}) in "${swarm.title}". Your sandbox is ${member.sandbox}.`,
      member.focus ? `Your assigned focus is ${member.focus}.` : '',
      wtNote, instructions,
    ];
    if (member.tier === 'sub_orchestrator') {
      intro.push(
        `Lead #${member.group}. Delegate with team_spawn_worker. Use team_control and team_worktree on direct children only.`,
        'Model policy: default to gpt-6.3-astra (effort "xhigh"; "ultra" for deep/thorough tasks) for code, math, research, vision/video/audio, design, motion, and 3D; claude-opus-5-6 (effort "high"), claude-sonnet-5-6 (effort "medium"), or claude-haiku-5-5 (fast chores) via Claude subscription; gemini-4-neon (effort "xhigh") for leads, critique, ideation, and writing; gemini-helium (effort "xhigh") ONLY for trivial non-dev discovery. Never use older Astras (<6.3), Sol, Terra, Luna, Carbon, Hydrogen, or Argon unless explicitly requested by the user. Never enable service_tier "fast" (2x quota) without explicit policy approval.',
        'Use swarm_read, swarm_status and swarm_post with scope team or leads. Report to @coordinator on #leads. Escalate via swarm_ask_coordinator.',
        'After delegating, end your turn cleanly. The harness wakes you on child mentions, errors or when all children finish. Do not poll.',
        team?.mergeStrategy === 'team_branch'
          ? `Review child diffs and merge approved work into the team_branch (${team.integrationBranch ?? 'unavailable'}). Ask Root to merge the team branch.`
          : 'Under top_level, review child diffs and ask Root to merge leaf branches.',
      );
    } else if (member.tier === 'overseer') {
      intro.push(
        `Audit in ${member.overseerMode ?? 'read_only'} mode with overseer_list_teams, overseer_read_channel and overseer_inspect_worker.`,
        'Report with swarm_post to #overseer mentioning @coordinator. Advisory mode also permits #leads. Active mode permits all channels and overseer_control.',
      );
    } else {
      intro.push(
        `Use swarm_post, swarm_read and swarm_status within #${member.group ?? 'main'} only. Report progress and results to @${member.parent ?? 'coordinator'}.`,
        'Ask questions with swarm_ask_lead. End your turn after reporting and wait for a wakeup.',
      );
    }
    return intro.filter(Boolean).join('\n');
  }

  const runtimeLabel = member.runtime === 'gemini' ? 'Gemini' : member.runtime === 'claude' ? 'Claude' : 'Codex';
  return [
    `You are ${runtimeLabel} swarm worker "@${params.workerName}" (role: ${params.role}${params.group ? `, group: #${params.group}` : ''}) in swarm "${params.swarmTitle}", coordinated by @coordinator (Gemini in Antigravity).`,
    params.focus ? `Your assigned focus: ${params.focus}` : null,
    wtNote, instructions || null,
    `Workstream groups: ${groupList}.`,
    `Current peer workers: ${peerList}.`,
    '',
    'Swarm collaboration protocol:',
    '- You have native board tools: `swarm_post`, `swarm_read`, `swarm_status`, `swarm_ask_coordinator`.',
    '- Call `swarm_status()` anytime you need to discover who is working on what (groups, focuses, branches, statuses) before messaging peers.',
    '- Post concise, high-signal updates with `swarm_post` mentioning `@coordinator` when you reach a milestone, finish your task, or hit a blocker.',
    '- To collaborate with a specific peer, mention `@<peer-name>`. To message an entire workstream group, mention `@#<group-id>`.',
    '- When you finish your assignment, call `swarm_post` with `@coordinator`, summarize files changed, verification/test commands run, and any follow-ups.',
    '- Do not loop waiting for replies; after posting or escalating via `swarm_ask_coordinator`, conclude your turn cleanly and the orchestrator will wake you when a reply arrives.',
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

interface WorkerBridgeProvider {
  ipcUrl: string;
  issueToken(swarmId: string, workerName: string): string;
  revokeToken(swarmId: string, workerName: string): void;
}

const ROOT_CHANNELS = ['main', 'leads', 'overseer'];

export class SwarmOrchestrator extends EventEmitter {
  readonly store: BoardStore;
  readonly codex: CodexAppServerClient;
  readonly quota: QuotaTracker;
  readonly policy: PolicyStore;
  readonly compute: ComputeStore;
  readonly usageAnalytics: UsageAnalyticsStore;
  readonly locks = new ResourceLockManager(() => this.store.bumpRevision());
  private readonly deferredRemovals = new Set<NodeJS.Timeout>();
  private readonly activeVerifiers = new Map<string, ChildProcess>();
  private readonly activeReviews = new Set<string>();
  private readonly verifierStops = new WeakMap<ChildProcess, Promise<boolean>>();
  private readonly stopping = new WeakSet<SwarmMember>();
  private readonly removing = new WeakSet<SwarmMember>();
  private readonly compactedThreads = new Set<string>();
  private readonly forkSeedTokenThreads = new Set<string>();
  private readonly handoffs = new Map<string, () => void>();
  private readonly approving = new Set<string>();
  private shuttingDown = false;
  readonly gemini = new AgyCliClient();
  readonly claude = new ClaudeCliClient();
  private readonly codexAdapter: CodexRuntimeAdapter;
  private workerBridgeProvider?: WorkerBridgeProvider;
  private threadIndex = new Map<string, { swarmId: string; workerName: string }>();
  private pendingApprovals = new Map<string, PendingApproval>();
  private turnPostedFlag = new Map<string, boolean>();
  private liveAssistantBuffers = new Map<string, string>();
  private pendingTurnPrompts = new Map<string, string>();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private alertedStuckKeys = new Set<string>();
  private lastQuotaPollAt = 0;
  private lastGeminiQuotaPollAt = 0;
  private lastClaudeQuotaPollAt = 0;
  private lastCodexAccountUsagePollAt = 0;
  private quotaPollInFlight: Promise<QuotaSnapshot> | null = null;
  private quotaPollForce = false;
  private lastSwarmActiveMs: Record<WorkerRuntime, number> = { codex: 0, gemini: 0, claude: 0 };
  private lastExternalActiveMs: Record<WorkerRuntime, number> = { codex: 0, gemini: 0, claude: 0 };
  private externalActiveCount: Record<WorkerRuntime, number> = { codex: 0, gemini: 0, claude: 0 };
  private externalCodexThreads = new Map<string, number>();
  private externalCodexInitialized = false;
  private defaultWorkspaceDir: string;

  constructor(opts: { dataDir: string; defaultWorkspaceDir?: string }) {
    super();
    this.store = new BoardStore(opts.dataDir);
    this.codex = new CodexAppServerClient();
    this.codexAdapter = new CodexRuntimeAdapter(this.codex);
    this.gemini.on('notification', (n: JsonRpcNotification) => this.handleNotification(n));
    this.claude.on('notification', (n: JsonRpcNotification) => this.handleNotification(n));
    this.quota = new QuotaTracker(opts.dataDir);
    this.policy = new PolicyStore(opts.dataDir);
    this.compute = new ComputeStore(opts.dataDir);
    this.usageAnalytics = new UsageAnalyticsStore(opts.dataDir);
    this.usageAnalytics.seedFromExistingDataDir();
    this.quota.attachAnalytics(
      this.usageAnalytics,
      (rt, sinceMs, nowMs) => this.checkLocalDialogueActivity(rt, sinceMs, nowMs),
      () => this.getMachineDialogueStatus(),
    );
    this.defaultWorkspaceDir = opts.defaultWorkspaceDir || process.cwd();

    this.codex.on('notification', (n: JsonRpcNotification) => this.handleNotification(n));
    this.codex.on('serverRequest', (req: JsonRpcServerRequest) => {
      void this.handleServerRequest(req);
    });
    this.claude.on('serverRequest', (req: JsonRpcServerRequest) => {
      void this.handleServerRequest(req);
    });
    const onExit = (runtime: WorkerRuntime) => {
      for (const s of this.store.listSwarms()) {
        const meta = this.store.getSwarm(s.id);
        if (!meta) continue;
        for (const member of Object.values(meta.members)) {
          if ((member.runtime ?? 'codex') !== runtime) continue;
          this.locks.releaseAllForHolder(s.id, member.name);
          if (member.threadId) this.handoffs.get(member.threadId)?.();
          if (!member.killed && (member.status === 'working' || member.status === 'starting' || member.status === 'needs_approval')) {
            member.status = 'errored';
            member.activeTurnId = null;
            member.activity = null;
            member.error = `${runtime} process exited unexpectedly`;
            member.errorKind = 'error';
            this.store.upsertMember(s.id, member, { immediate: true });
          }
        }
      }
      for (const [id, appr] of this.pendingApprovals) {
        if ((appr.runtime ?? 'codex') === runtime) {
          this.pendingApprovals.delete(id);
        }
      }
      this.notifyWaiters('worker_errored');
    };
    this.codex.on('exit', () => onExit('codex'));
    this.gemini.on('exit', () => onExit('gemini'));
    this.claude.on('exit', () => onExit('claude'));

    this.rebuildThreadIndex();
    this.startWatchdog();
  }

  private scheduleRemoval(delay: number, callback: () => void): void {
    if (this.shuttingDown) return;
    const timer = setTimeout(() => {
      this.deferredRemovals.delete(timer);
      callback();
    }, delay).unref();
    this.deferredRemovals.add(timer);
  }

  private get dataDir(): string {
    return this.store.dataDir;
  }

  // Only explicit initialization may edit Git excludes. Metadata loaded from disk
  // must still pass all path, repository and ignore checks at the point of use.
  private revalidateWorktreeRoot({ worktreeRoot, workspaceDir }: Pick<SwarmMeta, 'worktreeRoot' | 'workspaceDir'>) {
    return worktreeRoot == null ? null : validateWorktreeRoot(worktreeRoot, workspaceDir, this.dataDir, false);
  }

  private async revalidateWorktreeRootAsync({ worktreeRoot, workspaceDir }: Pick<SwarmMeta, 'worktreeRoot' | 'workspaceDir'>) {
    return worktreeRoot == null ? null : await validateWorktreeRootAsync(worktreeRoot, workspaceDir, this.dataDir, false);
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      const now = Date.now();
      let foundNewStall = false;
      for (const s of this.store.listSwarms()) {
        if (s.archived || s.activeCount === 0) continue;
        const meta = this.store.getSwarm(s.id);
        if (!meta) continue;
        for (const m of Object.values(meta.members)) {
          if (m.killed || (m.status !== 'working' && m.status !== 'starting')) continue;
          const lastMs = Date.parse(m.lastActivityAt || m.updatedAt || m.createdAt) || now;
          const stallKey = `${meta.id}:${m.name}:${m.activeTurnId ?? 'turn'}`;
          if (now - lastMs >= STUCK_MS) {
            if (!this.alertedStuckKeys.has(stallKey)) {
              this.alertedStuckKeys.add(stallKey);
              foundNewStall = true;
              this.store.bumpRevision();
            }
          } else {
            this.alertedStuckKeys.delete(stallKey);
          }
        }
      }
      if (foundNewStall) {
        this.notifyWaiters('worker_stalled');
      }
      const hasActiveCodex = this.countWorkingWorkers('codex') > 0;
      const hasActiveGemini = this.countWorkingWorkers('gemini') > 0;
      const hasActiveClaude = this.countWorkingWorkers('claude') > 0;
      if (hasActiveCodex) {
        this.noteSwarmRuntimeActivity('codex', now);
      }
      if (hasActiveGemini) {
        this.noteSwarmRuntimeActivity('gemini', now);
      }
      if (hasActiveClaude) {
        this.noteSwarmRuntimeActivity('claude', now);
      }
      const anyActive = hasActiveCodex || hasActiveGemini || hasActiveClaude || this.store.listSwarms().some((s) => !s.archived && s.activeCount > 0);
      const interval = anyActive ? 60_000 : 5 * 60_000;
      if (
        (this.codex.isConnected() || this.gemini.getBinaryInfo().available || this.claude.getBinaryInfo().available) &&
        now - this.lastQuotaPollAt >= interval
      ) {
        void this.refreshQuota(false).catch(() => {});
      }
    }, 30_000);
    this.watchdogTimer.unref?.();
  }

  private countWorkingWorkers(runtime: WorkerRuntime): number {
    let count = 0;
    const seen = new Set<string>();
    for (const loc of this.threadIndex.values()) {
      const key = `${loc.swarmId}:${loc.workerName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const m = this.store.getMember(loc.swarmId, loc.workerName);
      if (!m || m.killed) continue;
      if ((m.runtime ?? 'codex') !== runtime) continue;
      if (m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval') {
        count += 1;
      }
    }
    return count;
  }

  private noteSwarmRuntimeActivity(runtime: WorkerRuntime, nowMs = Date.now(), startedAt?: number): void {
    this.lastSwarmActiveMs[runtime] = Math.max(this.lastSwarmActiveMs[runtime], nowMs);
    this.quota.noteDialogueActivity(runtime, nowMs, startedAt ? { startedAt } : undefined);
    this.usageAnalytics.recordLocalActiveMinute(runtime, nowMs);
  }

  /** Called when the local Antigravity Gemini orchestrator chat invokes an MCP tool on this machine. */
  noteCoordinatorActivity(nowMs = Date.now()): void {
    this.lastExternalActiveMs.gemini = Math.max(this.lastExternalActiveMs.gemini, nowMs);
    this.quota.noteDialogueActivity('gemini', nowMs);
    this.usageAnalytics.recordLocalActiveMinute('gemini', nowMs);
  }

  private checkLocalDialogueActivity(runtime: WorkerRuntime, sinceMs: number, nowMs: number): DialogueActivityCheck {
    const GRACE_MS = 90_000;
    const swarmWorking = this.countWorkingWorkers(runtime) > 0;
    const swarmRecent =
      this.lastSwarmActiveMs[runtime] > 0 &&
      (this.lastSwarmActiveMs[runtime] >= sinceMs - 5_000 || nowMs - this.lastSwarmActiveMs[runtime] <= GRACE_MS);
    const externalWorking = this.externalActiveCount[runtime] > 0;
    const externalRecent =
      this.lastExternalActiveMs[runtime] > 0 &&
      (this.lastExternalActiveMs[runtime] >= sinceMs - 5_000 || nowMs - this.lastExternalActiveMs[runtime] <= GRACE_MS);

    const swarmActive = swarmWorking || swarmRecent;
    const externalActive = externalWorking || externalRecent;
    return {
      isLocal: swarmActive || externalActive,
      isSwarmOnly: swarmActive && !externalActive,
    };
  }

  getMachineDialogueStatus(nowMs = Date.now()): MachineDialogueStatus {
    const GRACE_MS = 90_000;
    const build = (rt: WorkerRuntime) => {
      const swarmWorkers = this.countWorkingWorkers(rt);
      const extActive =
        this.externalActiveCount[rt] > 0 ||
        (this.lastExternalActiveMs[rt] > 0 && nowMs - this.lastExternalActiveMs[rt] <= GRACE_MS);
      const externalSessions = this.externalActiveCount[rt] > 0 ? this.externalActiveCount[rt] : extActive ? 1 : 0;
      const lastMs = Math.max(this.lastSwarmActiveMs[rt], this.lastExternalActiveMs[rt]);
      const active =
        swarmWorkers > 0 ||
        externalSessions > 0 ||
        (lastMs > 0 && nowMs - lastMs <= GRACE_MS);
      const sessStart = this.quota.getActiveSessionStart(rt, nowMs);
      return {
        active,
        swarmWorkers,
        externalSessions,
        lastActiveAt: lastMs > 0 ? new Date(lastMs).toISOString() : null,
        sessionStartedAt: sessStart !== null ? new Date(sessStart).toISOString() : null,
      };
    };
    return {
      codex: build('codex'),
      gemini: build('gemini'),
      claude: build('claude'),
      checkedAt: new Date(nowMs).toISOString(),
    };
  }

  private async probeExternalLocalDialogues(nowMs: number): Promise<void> {
    const tasks: Array<Promise<void>> = [];

    // 1. Probe local Codex threads (CLI / VSCode / Desktop app) via official thread/list (state DB only, fast!)
    if (this.codex.isConnected()) {
      tasks.push(
        this.codex
          .listRecentThreads(20)
          .then((threads) => {
            let activeExternal = 0;
            let earliestRecentStart: number | null = null;
            for (const t of threads) {
              if (this.threadIndex.has(t.id)) continue;
              const updatedMs = t.updatedAt > 1e12 ? t.updatedAt : t.updatedAt * 1000;
              const createdMs = t.createdAt > 1e12 ? t.createdAt : t.createdAt * 1000;
              const prevUpdated = this.externalCodexThreads.get(t.id);
              const isRunning = t.statusType === 'active';
              const movedSinceLastPoll = prevUpdated !== undefined && updatedMs > prevUpdated;
              const veryRecentOnInit = !this.externalCodexInitialized && nowMs - updatedMs <= 120_000;
              this.externalCodexThreads.set(t.id, updatedMs);

              if (isRunning || movedSinceLastPoll || veryRecentOnInit) {
                activeExternal += 1;
                this.lastExternalActiveMs.codex = Math.max(this.lastExternalActiveMs.codex, nowMs);
                // Anchor session start to thread creation if created within the last 45m, else its recent update
                const candidateStart =
                  createdMs > 0 && nowMs - createdMs <= 45 * 60_000
                    ? createdMs
                    : Math.min(nowMs, updatedMs > 0 ? updatedMs : nowMs);
                if (earliestRecentStart === null || candidateStart < earliestRecentStart) {
                  earliestRecentStart = candidateStart;
                }
              }
            }
            this.externalCodexInitialized = true;
            this.externalActiveCount.codex = activeExternal;
            if (activeExternal > 0) {
              this.quota.noteDialogueActivity('codex', nowMs, {
                startedAt: earliestRecentStart ?? nowMs,
              });
              this.usageAnalytics.recordLocalActiveMinute('codex', nowMs);
            }
          })
          .catch(() => {
            // Non-fatal: older Codex builds may not support thread/list params
          }),
      );
    }

    // 2. Optional probe of local Antigravity interactive conversations via documented ConversationService
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (lsAddr && csrf) {
      tasks.push(
        fetch(`http://${lsAddr}/product.v1.ConversationService/ListConversations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
          },
          body: JSON.stringify({ pageSize: 20, includeArchived: false }),
          signal: AbortSignal.timeout(3000),
        })
          .then(async (res) => {
            if (!res.ok) return;
            const body = (await res.json()) as {
              conversations?: Array<{ state?: { runState?: string; updateTime?: string } }>;
            };
            let running = 0;
            for (const c of body.conversations ?? []) {
              const rs = c?.state?.runState;
              const upd = c?.state?.updateTime ? Date.parse(c.state.updateTime) : 0;
              if (rs === 'RUN_STATE_RUNNING' || (Number.isFinite(upd) && nowMs - upd <= 90_000)) {
                running += 1;
              }
            }
            this.externalActiveCount.gemini = running;
            if (running > 0) {
              this.lastExternalActiveMs.gemini = Math.max(this.lastExternalActiveMs.gemini, nowMs);
              this.quota.noteDialogueActivity('gemini', nowMs);
              this.usageAnalytics.recordLocalActiveMinute('gemini', nowMs);
            }
          })
          .catch(() => {
            // Non-fatal if host LS endpoint is unreachable
          }),
      );
    }

    // 3. Probe local external Claude Code sessions (e.g. T3 Code, standalone CLI) via project JSONL mtimes
    if (this.claude.getBinaryInfo().available) {
      const extClaude = this.claude.probeExternalActiveSessions(nowMs);
      this.externalActiveCount.claude = extClaude.activeCount;
      if (extClaude.activeCount > 0) {
        this.lastExternalActiveMs.claude = Math.max(this.lastExternalActiveMs.claude, nowMs);
        this.quota.noteDialogueActivity('claude', nowMs, {
          startedAt: extClaude.earliestRecentStart ?? nowMs,
        });
        this.usageAnalytics.recordLocalActiveMinute('claude', nowMs);
      }
    }

    if (tasks.length > 0) await Promise.allSettled(tasks);
  }

  async refreshQuota(force = false): Promise<QuotaSnapshot> {
    const now = Date.now();
    if (!force && now - this.lastQuotaPollAt < 15_000) {
      return this.quota.getSnapshot(now);
    }
    const geminiAvail = this.gemini.getBinaryInfo().available;
    const claudeAvail = this.claude.getBinaryInfo().available;
    if (!force && !this.codex.isConnected() && !geminiAvail && !claudeAvail) {
      return this.quota.getSnapshot(now);
    }
    if (this.quotaPollInFlight) {
      if (!force || this.quotaPollForce) {
        return this.quotaPollInFlight;
      }
      await this.quotaPollInFlight.catch(() => {});
    }
    this.quotaPollForce = force;
    this.quotaPollInFlight = (async () => {
      try {
        // First refresh local external dialogue state so any quota delta observed below gets accurate local attribution!
        await this.probeExternalLocalDialogues(Date.now());

        const tasks: Array<Promise<void>> = [];

        // 1. Codex rate limits (+ periodic official account daily usage history every 15m or on force)
        if (force || this.codex.isConnected()) {
          tasks.push(
            (async () => {
              try {
                await this.codex.ensureStarted();
                const raw = await this.codex.readAccountRateLimits();
                const ts = Date.now();
                this.quota.recordReadResponse(raw, ts);
                if (force || ts - this.lastCodexAccountUsagePollAt >= 15 * 60_000) {
                  this.lastCodexAccountUsagePollAt = ts;
                  const acct = await this.codex.readAccountTokenUsage().catch(() => null);
                  if (acct && typeof acct === 'object') {
                    this.usageAnalytics.recordCodexAccountUsage(acct, ts);
                  }
                }
              } catch (err) {
                this.quota.recordError((err as Error).message || String(err));
              }
            })(),
          );
        }

        // 2. Gemini live quota via non-interactive `agy usage --json`
        if (geminiAvail && (force || now - this.lastGeminiQuotaPollAt >= 30_000)) {
          tasks.push(
            (async () => {
              try {
                const raw = await this.gemini.readUsageLimits();
                this.lastGeminiQuotaPollAt = Date.now();
                this.quota.recordGeminiUsageResponse(raw, this.lastGeminiQuotaPollAt);
              } catch (err) {
                this.lastGeminiQuotaPollAt = Date.now();
                this.quota.recordGeminiError((err as Error).message || String(err));
              }
            })(),
          );
        }

        // 3. Claude on-demand quota probe (ONLY on explicit force refresh — never during background polling)
        if (force && claudeAvail) {
          const curClaude = this.quota.getSnapshot(now);
          const claudeFreshMs = curClaude.claudeUpdatedAt ? Date.now() - Date.parse(curClaude.claudeUpdatedAt) : Infinity;
          if (!curClaude.claudeAvailable || !Number.isFinite(claudeFreshMs) || claudeFreshMs >= 60_000 || now - this.lastClaudeQuotaPollAt >= 60_000) {
            tasks.push(
              (async () => {
                try {
                  const raw = await this.claude.readUsageLimits();
                  this.lastClaudeQuotaPollAt = Date.now();
                  this.quota.recordSparseNotification({ rateLimits: raw }, this.lastClaudeQuotaPollAt);
                } catch (err) {
                  this.lastClaudeQuotaPollAt = Date.now();
                  this.quota.recordClaudeError((err as Error).message || String(err));
                }
              })(),
            );
          }
        }

        if (tasks.length > 0) await Promise.allSettled(tasks);
        this.lastQuotaPollAt = Date.now();
        this.store.bumpRevision();
        return this.quota.getSnapshot(this.lastQuotaPollAt);
      } finally {
        this.quotaPollInFlight = null;
        this.quotaPollForce = false;
      }
    })();
    return this.quotaPollInFlight;
  }

  getUsageAnalytics(opts?: {
    granularity?: UsageGranularity;
    startMs?: number;
    endMs?: number;
    limit?: number;
    codexCycleKey?: string | null;
    geminiCycleKey?: string | null;
    claudeCycleKey?: string | null;
  }): UsageAnalyticsResponse {
    const nowMs = Date.now();
    return this.usageAnalytics.queryAnalytics({
      granularity: opts?.granularity,
      startMs: opts?.startMs,
      endMs: opts?.endMs,
      limit: opts?.limit,
      codexCycleKey: opts?.codexCycleKey,
      geminiCycleKey: opts?.geminiCycleKey,
      claudeCycleKey: opts?.claudeCycleKey,
      nowMs,
      quota: this.quota.getSnapshot(nowMs),
      machineActivity: this.getMachineDialogueStatus(nowMs),
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.locks.shutdown();
    for (const timer of this.deferredRemovals) clearTimeout(timer);
    this.deferredRemovals.clear();
    for (const finish of this.handoffs.values()) finish();
    this.emit('shutdown');
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    try {
      await Promise.all([
        ...Array.from(this.activeVerifiers.values(), child => this.stopVerifier(child)),
        this.codex.shutdown(), this.gemini.shutdown(), this.claude.shutdown(),
        shutdownWorktreeRunner(),
      ]);
    } finally {
      this.quota.flush();
      this.usageAnalytics.flush();
      this.store.flushAll();
    }
  }

  computeSystemAttention(swarmId: string): SystemAttentionItem[] {
    const meta = this.store.getSwarm(swarmId);
    if (!meta) return [];
    const now = Date.now();
    const out: SystemAttentionItem[] = [];
    for (const m of Object.values(meta.members)) {
      if (m.killed) continue;
      if (m.status === 'errored' && m.error) {
        const isQuota = m.errorKind === 'quota' || QUOTA_RE.test(m.error);
        out.push({
          id: `${isQuota ? 'quota' : 'error'}:${m.name}`,
          kind: isQuota ? 'quota' : 'error',
          severity: 'high',
          worker: m.name,
          summary: isQuota
            ? `@${m.name} hit rate-limit/quota — switch model (set_model) or retry`
            : `@${m.name} errored: ${m.error.slice(0, 120)}`,
          detail: m.error,
          since: m.updatedAt,
        });
      }
      if (m.status === 'working' || m.status === 'starting') {
        const lastMs = Date.parse(m.lastActivityAt || m.updatedAt || m.createdAt) || now;
        if (now - lastMs >= STUCK_MS) {
          const mins = Math.round((now - lastMs) / 60_000);
          out.push({
            id: `stuck:${m.name}`,
            kind: 'stuck',
            severity: 'high',
            worker: m.name,
            summary: `@${m.name} has had no new steps for ${mins}m (${m.activity || m.status})`,
            since: m.lastActivityAt || m.updatedAt,
          });
        }
      }
      const ctxUsed = m.tokenUsage?.contextUsed ?? 0;
      const ctxMax = m.tokenUsage?.contextMax ?? null;
      if (ctxMax && ctxMax > 0 && ctxUsed / ctxMax >= HIGH_CONTEXT_RATIO) {
        const pct = Math.min(100, Math.round((ctxUsed / ctxMax) * 100));
        const adapter = this.getRuntimeAdapter(m.runtime);
        const advice = adapter.compactThread
          ? 'compact recommended'
          : `manual compaction unavailable for ${adapter.runtime}; hand off to a fresh worker if needed`;
        out.push({
          id: `ctx:${m.name}`,
          kind: 'high_context',
          severity: pct >= 90 ? 'high' : 'med',
          worker: m.name,
          summary: `@${m.name} context at ${pct}% (${Math.round(ctxUsed / 1000)}k/${Math.round(ctxMax / 1000)}k) — ${advice}`,
          since: m.updatedAt,
        });
      }
    }
    const liveRuntimes = new Set<WorkerRuntime>(
      Object.values(meta.members)
        .filter((m) => !m.killed && m.status !== 'killed')
        .map((m) => normalizeRuntime(m.runtime)),
    );
    if (liveRuntimes.size > 0) {
      const posture = evaluateQuotaPosture(this.quota.getSnapshot(now), this.policy.get());
      for (const rt of liveRuntimes) {
        const rp = posture.runtimes[rt];
        if (rp.band === 'CRITICAL_SURVIVAL_MODE') {
          const shiftHint =
            posture.healthiestRuntime && posture.healthiestRuntime !== rt
              ? ` Shift work to ${posture.healthiestRuntime}.`
              : '';
          out.push({
            id: `quota-band:${rt}`,
            kind: 'quota',
            severity: 'high',
            worker: rt,
            summary: `${rp.guidance}${shiftHint}`,
            since: new Date(now).toISOString(),
          });
        }
      }
    }
    const order: Record<SystemAttentionItem['kind'], number> = {
      quota: 0,
      error: 1,
      stuck: 2,
      high_context: 3,
    };
    return out.sort((a, b) => order[a.kind] - order[b.kind] || a.worker.localeCompare(b.worker));
  }

  private rebuildThreadIndex(): void {
    this.threadIndex.clear();
    for (const s of this.store.listSwarms()) {
      const meta = this.store.getSwarm(s.id);
      if (!meta) continue;
      for (const m of Object.values(meta.members)) {
        if (m.threadId && !m.killed) {
          this.threadIndex.set(m.threadId, { swarmId: meta.id, workerName: m.name });
        }
      }
    }
  }

  async ensureCodexReady(): Promise<void> {
    await this.codex.ensureStarted();
    if (Date.now() - this.lastQuotaPollAt >= 30_000) {
      void this.refreshQuota(false).catch(() => {});
    }
  }

  getRuntimeAdapter(runtime?: WorkerRuntime): WorkerRuntimeAdapter {
    if (runtime === 'gemini') return this.gemini;
    if (runtime === 'claude') return this.claude;
    return this.codexAdapter;
  }

  setWorkerBridgeProvider(provider: WorkerBridgeProvider): void {
    this.workerBridgeProvider = provider;
  }

  private workerBridge(swarmId: string, member: SwarmMember) {
    const provider = this.workerBridgeProvider;
    if ((member.runtime !== 'gemini' && member.runtime !== 'claude') || !provider) return undefined;
    const bridgeScriptPath = resolve(dirname(fileURLToPath(import.meta.url)), 'worker-bridge-mcp.mjs');
    if (!existsSync(bridgeScriptPath)) throw new Error('Missing worker-bridge-mcp.mjs. Rebuild the server bundles.');
    return {
      ipcUrl: provider.ipcUrl, swarmId, workerName: member.name, bridgeScriptPath,
      workerToken: provider.issueToken(swarmId, member.name),
    };
  }

  private runtimeInfo() {
    return {
      codex: this.codex.getRuntimeBinaryInfo(),
      gemini: this.gemini.getBinaryInfo(),
      claude: this.claude.getBinaryInfo(),
    };
  }

  async listModels(includeHidden = false) {
    const catalogs = await Promise.all([this.codexAdapter, this.gemini, this.claude].map(async (adapter) => {
      try {
        await adapter.ensureStarted();
        return await adapter.listModels(includeHidden);
      } catch {
        return adapter.getCachedModels().filter((m) => includeHidden || !m.hidden);
      }
    }));
    return { codex: this.codex.getBinaryInfo(), runtimes: this.runtimeInfo(), models: catalogs.flat() };
  }

  initSwarm(params: {
    hierarchy?: Partial<HierarchyPolicy>;
    budgetGuard?: BudgetGuardMode;
    autoCompact?: boolean;
    shareDeps?: ShareDepsMode;
    sharePaths?: string[];
    title?: string;
    workspaceDir?: string;
    worktreeRoot?: string | null;
    swarmId?: string;
    conversationId?: string;
    conversationTitle?: string;
    groups?: Array<{ id: string; label?: string; description?: string; color?: string }>;
  }): SwarmMeta {
    if (params.swarmId) {
      const existing = this.store.getSwarm(params.swarmId);
      if (existing) {
        if (params.worktreeRoot !== undefined) {
          existing.worktreeRoot = params.worktreeRoot === null ? null
            : validateWorktreeRoot(params.worktreeRoot, existing.workspaceDir, this.dataDir);
        }
        this.store.setActiveSwarmId(existing.id);
        if (params.autoCompact !== undefined) existing.autoCompact = params.autoCompact;
        if (params.shareDeps !== undefined) existing.shareDeps = params.shareDeps;
        if (params.sharePaths !== undefined) existing.sharePaths = params.sharePaths;
        if (params.budgetGuard !== undefined) this.store.setBudgetGuard(existing.id, params.budgetGuard);
        if (params.title || params.autoCompact !== undefined || params.shareDeps !== undefined ||
            params.sharePaths !== undefined || params.worktreeRoot !== undefined) {
          this.store.updateSwarmTitle(existing.id, params.title || existing.title);
        }
        if (params.conversationId) {
          this.store.bindConversation(existing.id, params.conversationId, params.conversationTitle);
        }
        if (params.groups) {
          for (const g of params.groups) this.store.upsertGroup(existing.id, g);
        }
        if (params.hierarchy) this.store.setHierarchyPolicy(existing.id, params.hierarchy);
        return existing;
      }
    }

    const wsDir = params.workspaceDir ? resolve(params.workspaceDir) : this.defaultWorkspaceDir;
    if (!existsSync(wsDir)) {
      throw new Error(`Workspace directory does not exist: ${wsDir}`);
    }
    const id = `swarm-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const title = params.title?.trim() || 'Codex Swarm';
    const root = params.worktreeRoot === undefined
      ? process.env.AGY_CODEX_SWARMS_WORKTREE_ROOT?.trim() || process.env.OAISWARM_WORKTREE_ROOT?.trim() || null
      : params.worktreeRoot;
    const meta = this.store.createSwarm({
      id,
      title,
      workspaceDir: wsDir,
      worktreeRoot: root === null ? null : validateWorktreeRoot(root, wsDir, this.dataDir),
      conversationId: params.conversationId ?? null,
      conversationTitle: params.conversationTitle ?? null,
      groups: params.groups,
      hierarchy: params.hierarchy,
      budgetGuard: params.budgetGuard,
    });
    meta.autoCompact = params.autoCompact;
    meta.shareDeps = params.shareDeps;
    meta.sharePaths = params.sharePaths;
    const groupNote =
      Object.keys(meta.groups).length > 0
        ? ` Groups: ${Object.values(meta.groups)
            .map((g) => `#${g.id}`)
            .join(', ')}.`
        : '';
    this.store.appendMessage(
      meta.id,
      'coordinator',
      `Initialized Codex Swarm "${title}" in ${wsDir}.${groupNote}`,
      'system',
    );
    return meta;
  }

  setHierarchyPolicy(params: { swarmId?: string; policy: Partial<HierarchyPolicy> }): HierarchyPolicy {
    return this.store.setHierarchyPolicy(this.requireSwarm(params.swarmId).id, params.policy);
  }

  setBudgetGuard(params: { swarmId?: string; mode: BudgetGuardMode }): BudgetGuardMode {
    const swarm = this.requireSwarm(params.swarmId);
    const mode = this.store.setBudgetGuard(swarm.id, params.mode);
    this.store.appendMessage(swarm.id, 'system', `Updated swarm budget_guard to "${mode}".`, 'system');
    return mode;
  }

  getQuotaPolicy(): QuotaPolicyConfig {
    return this.policy.get();
  }

  updateQuotaPolicy(patch: unknown): QuotaPolicyConfig {
    const updated = this.policy.update(patch);
    this.store.bumpRevision();
    return updated;
  }

  resetQuotaPolicy(): QuotaPolicyConfig {
    const reset = this.policy.reset();
    this.store.bumpRevision();
    return reset;
  }

  setOverseerMode(params: { swarmId?: string; worker: string; mode: OverseerMode }): SwarmMember {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (member.tier !== 'overseer') throw new Error(`@${member.name} is not an overseer.`);
    member.overseerMode = params.mode;
    this.store.upsertMember(swarm.id, member, { immediate: true });
    return member;
  }

  setGroupOrAssignWorker(params: {
    swarmId?: string;
    worker?: string;
    group?: string | null;
    groupLabel?: string;
    groupDescription?: string;
    groupColor?: string;
    focus?: string;
  }): { group: SwarmGroup | null; member: SwarmMember | null } {
    const swarm = this.requireSwarm(params.swarmId);
    const member = params.worker ? this.requireMember(swarm.id, params.worker) : null;
    if (member && params.group !== undefined) {
      const next = params.group?.trim() ? normalizeGroupId(params.group) : null;
      if (next !== member.group && (member.tier === 'overseer' || member.tier === 'sub_orchestrator'
        || (member.parent && member.parent !== 'coordinator'))) {
        throw new Error('Cannot reassign a lead, overseer or delegated worker to a different team.');
      }
    }
    let groupObj: SwarmGroup | null = null;
    let groupId: string | null = null;
    if (params.group && params.group.trim()) {
      groupObj = this.store.upsertGroup(swarm.id, {
        id: params.group,
        label: params.groupLabel,
        description: params.groupDescription,
        color: params.groupColor,
      });
      groupId = groupObj.id;
    }

    if (member) {
      if (params.group !== undefined) {
        member.group = groupId;
      }
      if (params.focus !== undefined) {
        member.focus = params.focus.trim() || null;
      }
      this.store.upsertMember(swarm.id, member);
      this.store.appendMessage(
        swarm.id,
        'coordinator',
        `Assigned @${member.name}${member.group ? ` to group #${member.group}` : ' (unassigned)'}${member.focus ? ` — focus: ${member.focus}` : ''}.`,
        'group_change',
      );
    } else if (groupObj) {
      this.store.appendMessage(
        swarm.id,
        'coordinator',
        `Updated group #${groupObj.id} (${groupObj.label}${groupObj.description ? `: ${groupObj.description}` : ''}).`,
        'group_change',
      );
    }
    return { group: groupObj, member };
  }

  archiveSwarm(swarmId: string, archived = true): SwarmMeta {
    return this.store.setArchived(swarmId, archived);
  }

  getSwarmForConversation(conversationId: string): SwarmMeta | null {
    return this.store.getSwarmByConversationId(conversationId);
  }

  async killAllWorkers(swarmId: string, removeWorktree = false, forceDeleteBranch = false): Promise<{ killed: string[] }> {
    const swarm = this.requireSwarm(swarmId);
    const killed: string[] = [];
    for (const m of Object.values(swarm.members)) {
      if (!m.killed && swarm.members[m.name] === m) {
        await this.killWorker({ swarmId, worker: m.name, removeWorktree, forceDeleteBranch });
        killed.push(m.name);
      }
    }
    return { killed };
  }

  selectSwarm(swarmId: string): SwarmMeta {
    const meta = this.store.getSwarm(swarmId);
    if (!meta) throw new Error(`Swarm not found: ${swarmId}`);
    this.store.setActiveSwarmId(swarmId);
    return meta;
  }

  getOrCreateActiveSwarm(workspaceDir?: string, title?: string): SwarmMeta {
    const existing = this.store.getSwarm();
    if (existing) return existing;
    return this.initSwarm({ workspaceDir, title });
  }

  async spawnWorkers(opts: SpawnWorkerOptions): Promise<{
    swarm: SwarmMeta;
    spawned: SwarmMember[];
    briefPosts: BoardMessage[];
    ownershipWarnings: string[];
    budgetWarnings: string[];
    routingReason?: string;
  }> {
    const tier = opts.tier ?? 'worker';
    if (tier === 'coordinator') throw new Error('Cannot spawn another coordinator.');
    const parent = opts.parent?.trim().toLowerCase() || 'coordinator';
    const baseName = validateWorkerBaseName(opts.name);
    const swarm = opts.swarmId ? this.requireSwarm(opts.swarmId) : this.getOrCreateActiveSwarm();

    const targets: Array<{ name: string; brief: string; focus: string }> = [];
    const defaultFocus = opts.focus?.trim() || opts.brief.split(/\r?\n/)[0].trim().slice(0, 120);
    if (opts.tasks && opts.tasks.length > 0) {
      opts.tasks.forEach((slice, idx) => {
        const workerName = validateWorkerBaseName(`${baseName}-${idx + 1}`);
        targets.push({
          name: workerName,
          brief: `${opts.brief}\n\nAssigned slice:\n${slice}`,
          focus: opts.focus?.trim() || slice.split(/\r?\n/)[0].trim().slice(0, 120),
        });
      });
    } else if (opts.n && opts.n > 1) {
      const count = Math.min(opts.n, 12);
      for (let i = 1; i <= count; i++) {
        const workerName = validateWorkerBaseName(`${baseName}-${i}`);
        targets.push({ name: workerName, brief: opts.brief, focus: defaultFocus });
      }
    } else {
      targets.push({ name: baseName, brief: opts.brief, focus: defaultFocus });
    }

    const activePolicy = this.policy.get();
    const effectiveBudgetGuard: BudgetGuardMode =
      opts.budgetGuard ?? swarm.budgetGuard ?? activePolicy.defaultBudgetGuard;
    const inferredRuntime = inferRuntimeFromModel(opts.model);
    let runtime: WorkerRuntime =
      opts.runtime && opts.runtime !== 'auto' ? opts.runtime : inferredRuntime;
    let resolvedModelInput = opts.model?.trim() || undefined;
    let resolvedEffortInput = opts.effort?.trim() || undefined;
    let budgetWarnings: string[] = [];
    let routingReason: string | undefined;

    if (opts.runtime === 'auto' || opts.modelTier !== undefined || effectiveBudgetGuard !== 'off') {
      const availSet = new Set<WorkerRuntime>(
        (['codex', 'gemini', 'claude'] as const).filter((rt) => {
          const ad = this.getRuntimeAdapter(rt);
          return ad.isConnected() || ad.getBinaryInfo().available;
        }),
      );
      if (opts.runtime && opts.runtime !== 'auto') availSet.add(opts.runtime);
      if (availSet.size === 0) {
        availSet.add('codex');
        availSet.add('gemini');
        availSet.add('claude');
      }
      const quotaSnap = this.quota.getSnapshot();
      const posture = evaluateQuotaPosture(quotaSnap, activePolicy);
      const enableSurgeBonus =
        opts.modelTier !== undefined && posture.surgeRuntimes.some((rt) => availSet.has(rt));

      const decision = resolveAutoRoutingAndBudget({
        quota: quotaSnap,
        availableRuntimes: [...availSet],
        requestedRuntime: opts.runtime,
        requestedModel: resolvedModelInput,
        requestedEffort: resolvedEffortInput,
        modelTier: opts.modelTier,
        budgetGuard: effectiveBudgetGuard,
        activeCountByRuntime: {
          codex: this.countWorkingWorkers('codex'),
          gemini: this.countWorkingWorkers('gemini'),
          claude: this.countWorkingWorkers('claude'),
        },
        batchSize: targets.length,
        priority: opts.priority,
        inferredRuntime,
        policy: activePolicy,
        surgeBonus: enableSurgeBonus,
      });
      if (decision.blockedReason) {
        throw new Error(decision.blockedReason);
      }
      runtime = decision.runtime;
      resolvedModelInput = decision.model ?? resolvedModelInput;
      resolvedEffortInput = decision.effort ?? resolvedEffortInput;
      budgetWarnings = decision.warnings;
      routingReason = decision.reason;
      const notices = [...budgetWarnings];
      if (routingReason && posture.runtimes[runtime]?.band === 'PRE_RESET_SURGE') {
        notices.push(routingReason);
      }
      if (notices.length > 0) {
        this.store.appendMessage(swarm.id, 'system', notices.join(' | ').slice(0, 1200), 'system');
      }
    }

    const adapter = this.getRuntimeAdapter(runtime);
    const model =
      resolvedModelInput ||
      (runtime === 'gemini' ? 'gemini-4-neon' : runtime === 'claude' ? 'claude-opus-5-6' : 'gpt-6.3-astra');
    const role = opts.role?.trim() || tier;
    const workspaceMode = opts.workspace ?? 'inherit';
    const sandbox = opts.sandbox ?? (tier === 'worker' ? 'workspace-write' : 'read-only');
    const approvalMode = opts.approvalMode ?? 'auto_review';
    const overseerMode = tier === 'overseer' ? opts.overseerMode ?? 'read_only' : undefined;

    await adapter.ensureStarted();
    const matched = adapter.getCachedModels().find((m) => m.id === model);
    const effort = resolvedEffortInput || defaultEffortForModel(model, matched?.defaultReasoningEffort);
    const serviceTier: ServiceTier | undefined =
      runtime === 'codex' && opts.serviceTier === 'fast' ? 'fast' : opts.serviceTier === 'default' ? 'default' : undefined;
    const policy = { ...DEFAULT_HIERARCHY_POLICY, ...swarm.hierarchy };
    const active = Object.values(swarm.members).filter((m) => !m.killed);
    let group = opts.group?.trim();
    if (parent !== 'coordinator') {
      const lead = swarm.members[parent];
      if (!lead || lead.killed || this.stopping.has(lead) || getMemberTier(lead) !== 'sub_orchestrator' || !lead.group) {
        throw new Error(`Parent @${parent} must be an active sub_orchestrator with a team.`);
      }
      if (tier === 'overseer') throw new Error('Only the coordinator can spawn an overseer.');
      if (getMemberDepth(swarm, parent) + 1 > policy.maxDepth) throw new Error('Hierarchy maxDepth exceeded.');
      if (active.filter((m) => m.parent === parent).length + targets.length > policy.maxChildrenPerLead) {
        throw new Error(`@${parent} would exceed maxChildrenPerLead.`);
      }
      if (policy.allowedChildModels?.length && !policy.allowedChildModels.includes(model)) {
        throw new Error(`Child model ${model} is not allowed.`);
      }
      if (policy.allowedChildRuntimes?.length && !policy.allowedChildRuntimes.includes(runtime)) {
        throw new Error(`Child runtime ${runtime} is not allowed.`);
      }
      group = lead.group;
    }
    if ((isSwarmHierarchical(swarm) || tier !== 'worker') && active.length + targets.length > policy.maxTotalWorkers) {
      throw new Error('Hierarchy maxTotalWorkers exceeded.');
    }
    for (const t of targets) {
      const existing = swarm.members[t.name];
      if (existing?.killed && parent !== 'coordinator' && existing.parent !== parent) {
        throw new Error(`Worker name @${t.name} belongs to another team.`);
      }
      if (existing && (this.stopping.has(existing) || this.removing.has(existing))) {
        throw new Error(`Wait for @${t.name} cleanup to finish before reusing the name.`);
      }
      if (existing && !existing.killed) {
        throw new Error(`Worker "@${t.name}" already exists and is active. Choose another name or kill it first.`);
      }
    }

    const ownershipWarnings = ownershipConflicts(targets.map(t => ({ name: t.name, ownedFiles: opts.ownedFiles })), active);
    if (ownershipWarnings.length) {
      const notice = 'Ownership overlap: ' + ownershipWarnings.join('; ');
      if (opts.ownershipMode === 'block') throw new Error(notice);
      this.store.appendMessage(swarm.id, 'system', notice.slice(0, 1200), 'system');
    }

    let forkSourceThreadId: string | null = null;
    if (opts.forkFrom) {
      const source = this.store.getMember(swarm.id, opts.forkFrom);
      if (!source?.threadId) {
        throw new Error(`Cannot fork from "@${opts.forkFrom}": worker or threadId not found.`);
      }
      if (!adapter.forkThread || (source.runtime ?? 'codex') !== runtime) {
        throw new Error('Forking requires matching runtimes with thread fork support.');
      }
      forkSourceThreadId = source.threadId;
    }

    const assignedGroupId = tier === 'overseer' || (!group && tier !== 'sub_orchestrator')
      ? null : normalizeGroupId(group || baseName);
    if (assignedGroupId && parent === 'coordinator') {
      let leadInfo: Partial<SwarmGroup> = {};
      if (tier === 'sub_orchestrator') {
        const mergeStrategy = opts.mergeStrategy ?? swarm.groups[assignedGroupId]?.mergeStrategy ?? policy.mergeStrategy;
        const integrationBranch = mergeStrategy === 'team_branch' && isGitRepoWithHead(swarm.workspaceDir).hasHead
          ? ensureTeamIntegrationBranch(
              swarm.workspaceDir, swarm.id, assignedGroupId, undefined, swarm.groups[assignedGroupId]?.integrationBranch,
            )
          : null;
        leadInfo = { lead: targets[0].name, mergeStrategy, integrationBranch };
      }
      this.store.upsertGroup(swarm.id, {
        id: assignedGroupId, label: opts.groupLabel, description: opts.groupDescription, ...leadInfo,
      });
    }
    const team = assignedGroupId ? swarm.groups[assignedGroupId] : undefined;
    const baseBranch = workspaceMode === 'worktree' && tier === 'worker'
      ? opts.baseBranch?.trim() || (parent !== 'coordinator' && team?.mergeStrategy === 'team_branch'
          ? team.integrationBranch : null) : null;
    const wakeMode: WakeMode = opts.wakeMode ?? 'mentions';
    const approvalPolicy = approvalMode === 'never' ? 'never' : 'on-request';
    const approvalsReviewer = approvalMode === 'auto_review' ? 'auto_review' : 'user';

    // Reserve the whole batch before yielding to concurrent thread starts.
    const prepared = targets.map((target) => {
      const previous = swarm.members[target.name];
      if (previous?.killed && (previous.worktreePath || previous.branchName)) {
        this.preserveWorktree(swarm, previous);
      }
      const now = new Date().toISOString();
      const member: WorkerSettings = {
        name: target.name,
        ownedFiles: opts.ownedFiles, ownershipMode: opts.ownershipMode ?? 'warn',
        autoCompact: opts.autoCompact, shareDeps: opts.shareDeps ?? swarm.shareDeps,
        sharePaths: opts.sharePaths ?? swarm.sharePaths,
        injectedContractVersions: {},
        completionGate: opts.completionGate, gateStatus: opts.completionGate ? 'pending' : null, gateRetries: 0,
        contracts: opts.contracts,
        runtime, tier, parent, overseerMode, baseBranch,
        role,
        group: assignedGroupId,
        focus: target.focus || null,
        model,
        effort,
        serviceTier,
        threadId: null,
        activeTurnId: null,
        status: 'starting',
        wakeMode,
        sandbox,
        approvalMode,
        workspaceMode,
        cwd: swarm.workspaceDir,
        worktreePath: null,
        branchName: null,
        lastReadSeq: this.store.getHeadSeq(swarm.id),
        steps: 0,
        posts: 0,
        lastPostSeq: 0,
        lastPostTime: null,
        activity: `Starting ${runtime} thread...`,
        activityKind: 'system',
        lastAssistantMessage: null,
        tokenUsage: null,
        error: null,
        errorKind: null,
        lastActivityAt: now,
        lastEventAt: now,
        createdAt: now,
        updatedAt: now,
        killed: false,
        queuedMessages: [],
      };
      this.store.upsertMember(swarm.id, member, { immediate: true });
      return { target, member };
    });

    const hierarchical = isSwarmHierarchical(this.requireSwarm(swarm.id));
    const settled = await Promise.allSettled(
      prepared.map(async ({ target, member }) => {
        try {
          if (workspaceMode === 'worktree') {
            let replacedDuringCreate = false;
            const wt = await createWorkerWorktreeAsync({
              workspaceDir: swarm.workspaceDir,
              dataDir: this.store.dataDir,
              worktreeRoot: this.revalidateWorktreeRoot(swarm),
              swarmId: swarm.id,
              workerName: target.name,
              baseRef: member.baseBranch ?? undefined,
              shareDeps: member.shareDeps,
              sharePaths: member.sharePaths,
              allowPreclean: false,
              onCreated: (created) => {
                member.nodePath = created.nodePath;
                member.bridgedPaths = created.bridgedPaths;
                member.cwd = created.worktreePath;
                member.worktreePath = created.worktreePath;
                member.branchName = created.branchName;
                // Persist inside the repo write lock so a concurrent pruneWorktreesAsync cannot treat this fresh checkout as orphaned.
                if (swarm.members[member.name] !== member) {
                  this.preserveWorktree(swarm, member);
                  replacedDuringCreate = true;
                  return;
                }
                this.store.upsertMember(swarm.id, member, { immediate: true });
              },
            });
            void wt;
            if (replacedDuringCreate) throw new Error(`@${member.name} was replaced during startup.`);
            if (member.killed || this.stopping.has(member)) throw new Error(`@${member.name} was killed during startup.`);
          }

          const devInstructions = buildDeveloperInstructions(swarm, member);
          let threadId: string;
          if (forkSourceThreadId && adapter.forkThread) {
            const forked = await adapter.forkThread({
              threadId: forkSourceThreadId,
              cwd: member.cwd,
              model,
              developerInstructions: devInstructions,
              sandbox,
              approvalPolicy,
              approvalsReviewer,
              excludeTurns: true,
            });
            threadId = forked.threadId;
            this.forkSeedTokenThreads.add(threadId);
          } else {
            const started = await adapter.startThread({
              model,
              cwd: member.cwd,
              sandbox,
              approvalPolicy,
              approvalsReviewer,
              developerInstructions: devInstructions,
              dynamicTools: buildToolsForMember(member, hierarchical),
              serviceTier: member.serviceTier,
              workerBridge: this.workerBridge(swarm.id, member),
              ephemeral: false, nodePath: member.nodePath,
            });
            threadId = started.threadId;
          }

          if (member.killed || this.stopping.has(member) || swarm.members[member.name] !== member) {
            await adapter.unsubscribeThread?.(threadId);
            throw new Error(`@${member.name} was killed during startup.`);
          }
          member.threadId = threadId;
          this.threadIndex.set(threadId, { swarmId: swarm.id, workerName: member.name });
          this.store.upsertMember(swarm.id, member, { immediate: true });

          const briefMsg = this.store.appendMessage(
            swarm.id,
            tier === 'worker' ? parent : 'coordinator',
            `@${member.name} ${target.brief}`,
            'brief',
            { channel: hierarchical ? reportingChannel(member) : undefined },
          );
          member.lastReadSeq = briefMsg.seq;

          this.store.appendWorkerEvent(swarm.id, member.name, {
            id: randomUUID(),
            time: new Date().toISOString(),
            kind: 'system',
            summary: `Spawned ${model} (effort=${effort}, sandbox=${sandbox}, wake=${wakeMode}${member.branchName ? `, branch=${member.branchName}` : ''})`,
            ...(routingReason ? { detail: routingReason } : {}),
          });

          const assignment = [
            `Board assignment (#${briefMsg.seq} from @${briefMsg.agent}):`,
            target.brief,
            '',
            `Execute this assignment now. Use swarm_post to report progress and final results to @${briefMsg.agent}.`,
          ].join('\n');
          if (member.paused) {
            // A pause may have arrived while the runtime was starting the thread.
            member.queuedMessages.unshift(assignment);
            member.status = 'waiting';
            member.activity = member.activityKind = null;
            this.store.upsertMember(swarm.id, member, { immediate: true });
            this.notifyWaiters('worker_completed', swarm.id, member.name);
          } else {
            await this.startWorkerTurn(swarm.id, member, assignment);
          }
          return { member, briefMsg };
        } catch (err) {
          if (member.killed || this.stopping.has(member) || swarm.members[member.name] !== member) throw err;
          this.locks.releaseAllForHolder(swarm.id, member.name);
          if (!member.threadId) this.workerBridgeProvider?.revokeToken(swarm.id, member.name);
          const errMsg = (err as Error).message;
          member.status = 'errored';
          member.activity = null;
          member.error = errMsg;
          member.errorKind = QUOTA_RE.test(errMsg) ? 'quota' : 'error';
          this.store.upsertMember(swarm.id, member, { immediate: true });
          this.store.appendWorkerEvent(swarm.id, member.name, {
            id: randomUUID(),
            time: new Date().toISOString(),
            kind: 'error',
            summary: `Failed to start worker: ${member.error}`,
          });
          throw err;
        }
      }),
    );

    const spawned: SwarmMember[] = [];
    const briefPosts: BoardMessage[] = [];
    const errors: string[] = [];
    for (const r of settled) {
      if (r.status === 'fulfilled') {
        spawned.push(r.value.member);
        briefPosts.push(r.value.briefMsg);
      } else {
        errors.push((r.reason as Error)?.message ?? String(r.reason));
      }
    }
    if (spawned.length === 0 && errors.length > 0) {
      throw new Error(errors.join('; '));
    }

    return { swarm, spawned, briefPosts, ownershipWarnings, budgetWarnings, ...(routingReason ? { routingReason } : {}) };
  }

  async spawnWorkerBatch(items: SpawnWorkerOptions[]): Promise<{
    swarm: SwarmMeta;
    spawned: SwarmMember[];
    briefPosts: BoardMessage[];
    ownershipWarnings: string[];
    budgetWarnings: string[];
    routingReasons: string[];
    errors: string[];
  }> {
    if (items.length === 0) throw new Error('batch must contain at least one worker definition.');
    const swarm = items[0].swarmId
      ? this.requireSwarm(items[0].swarmId)
      : this.getOrCreateActiveSwarm();
    // Validate unique names & cross-batch ownership upfront before launching any worker
    const seen = new Set<string>();
    const active = Object.values(swarm.members).filter((m) => !m.killed);
    const proposed: Array<{ name: string; ownedFiles?: string[]; mode?: OwnershipMode }> = [];
    for (const item of items) {
      const clean = validateWorkerBaseName(item.name);
      if (seen.has(clean)) throw new Error(`Duplicate worker name "@${clean}" in batch.`);
      seen.add(clean);
      proposed.push({ name: clean, ownedFiles: item.ownedFiles, mode: item.ownershipMode });
    }
    const batchConflicts = ownershipConflicts(proposed, active);
    if (batchConflicts.length && items.some((i) => i.ownershipMode === 'block')) {
      throw new Error('Ownership overlap: ' + batchConflicts.join('; '));
    }

    const settled = await Promise.allSettled(
      items.map((item) => this.spawnWorkers({ ...item, swarmId: swarm.id })),
    );
    const spawned: SwarmMember[] = [];
    const briefPosts: BoardMessage[] = [];
    const warnings = new Set<string>(batchConflicts);
    const budgetWarnings: string[] = [];
    const routingReasons: string[] = [];
    const errors: string[] = [];
    for (const r of settled) {
      if (r.status === 'fulfilled') {
        spawned.push(...r.value.spawned);
        briefPosts.push(...r.value.briefPosts);
        for (const w of r.value.ownershipWarnings) warnings.add(w);
        for (const bw of r.value.budgetWarnings) budgetWarnings.push(bw);
        if (r.value.routingReason) routingReasons.push(r.value.routingReason);
      } else {
        errors.push((r.reason as Error)?.message ?? String(r.reason));
      }
    }
    if (spawned.length === 0 && errors.length > 0) {
      throw new Error(errors.join('; '));
    }
    return { swarm, spawned, briefPosts, ownershipWarnings: [...warnings], budgetWarnings, routingReasons, errors };
  }

  listLocks(swarmId?: string) {
    return this.locks.list(this.requireSwarm(swarmId).id);
  }

  unlockResource(params: { swarmId?: string; name: string }) {
    return this.locks.forceUnlock(this.requireSwarm(params.swarmId).id, params.name);
  }

  listContracts(swarmId?: string) {
    return this.store.listContracts(this.requireSwarm(swarmId).id);
  }

  pinContract(params: { swarmId?: string; title: string; content: string; id?: string; tags?: string[]; updatedBy?: string }) {
    const { swarmId, ...fields } = params;
    const swarm = this.requireSwarm(swarmId);
    const contract = this.store.pinContract(swarm.id, { ...fields, updatedBy: params.updatedBy ?? 'coordinator' });
    this.store.appendMessage(swarm.id, 'system',
      `${contract.version === 1 ? 'Pinned' : 'Updated'} contract ${contract.title} (v${contract.version}).`, 'system');
    return contract;
  }

  unpinContract(params: { swarmId?: string; id: string }) {
    const swarm = this.requireSwarm(params.swarmId);
    const unpinned = this.store.unpinContract(swarm.id, params.id);
    if (unpinned) this.store.appendMessage(swarm.id, 'system', 'Unpinned contract ' + params.id, 'system');
    return { unpinned };
  }

  proposeSplit(params: {
    swarmId?: string; proposer: string; rationale: string; slices: SplitProposalSlice[];
    continueSlice?: number; forkFromSelf?: boolean;
  }) {
    const swarm = this.requireSwarm(params.swarmId);
    const proposer = this.requireMember(swarm.id, params.proposer);
    if (proposer.killed || proposer.tier === 'overseer') throw new Error('Only active workers and leads can propose splits.');
    const continuingSlice = params.continueSlice;
    if (!params.slices.length || (continuingSlice != null &&
        (!Number.isInteger(continuingSlice) || !params.slices[continuingSlice]))) throw new Error('Invalid slices or continue_slice.');
    const names = new Set<string>();
    const slices = params.slices.map((slice, idx) => {
      const name = validateWorkerBaseName(slice.name);
      const isSelfContinuing = idx === continuingSlice && name === proposer.name;
      if (names.has(name) || (!isSelfContinuing && swarm.members[name] && !swarm.members[name].killed)) {
        throw new Error(`Duplicate or active slice name: ${name}`);
      }
      names.add(name);
      return { ...slice, name };
    });
    const active = Object.values(swarm.members).filter(m => !m.killed);
    const peers = continuingSlice != null ? active.filter(m => m.name !== proposer.name) : active;
    const conflicts = ownershipConflicts(slices, peers);
    const remaining = (swarm.hierarchy ?? DEFAULT_HIERARCHY_POLICY).maxTotalWorkers - active.length;
    const needed = slices.length - (continuingSlice != null ? 1 : 0);
    const budgetWarning = needed > remaining ? `Need ${needed} slots, only ${remaining} available under maxTotalWorkers.` : null;
    const targetApprover = proposer.parent || 'coordinator';
    const proposal: BoundProposal = {
      proposerCreatedAt: proposer.createdAt, proposerThreadId: proposer.threadId,
      id: randomUUID(), proposer: proposer.name, group: proposer.group, targetApprover, slices, conflicts, budgetWarning,
      rationale: params.rationale, continueSlice: continuingSlice, forkFromSelf: params.forkFromSelf,
      status: 'pending', createdAt: new Date().toISOString(),
    };
    this.store.addProposal(swarm.id, proposal);
    const channel = isSwarmHierarchical(swarm) ? reportingChannel(proposer) ?? proposer.group ?? undefined : undefined;
    // Persist and signal immediately, without waiting on a lead's runtime.
    void this.postBoardMessage({
      swarmId: swarm.id, agent: proposer.name, kind: 'proposal', proposalId: proposal.id, channel,
      text: [
        `@${targetApprover} Split proposal ${proposal.id} (${names.size} slices): ${params.rationale}`,
        ...slices.map((s, i) => `${i}. ${s.name}${i === continuingSlice ? ' (continuing)' : ''}: ${s.focus || s.brief} [${s.ownedFiles.join(', ')}]`),
        budgetWarning, conflicts.length ? `${conflicts.length} ownership conflict(s).` : '',
      ].filter(Boolean).join('\n').slice(0, 3000),
    }).catch(err => this.store.appendMessage(swarm.id, 'system', 'Proposal delivery failed: ' + err.message, 'system'));
    return { proposalId: proposal.id, status: proposal.status, continuingSlice, conflicts, budgetWarning };
  }

  private pendingSplit(swarm: SwarmMeta, proposalId: string, approver: string) {
    const proposal = this.store.getProposal(swarm.id, proposalId);
    if (!proposal || proposal.status !== 'pending' || this.approving.has(proposalId)) {
      throw new Error('Proposal not found, already decided or approval in progress.');
    }
    if (approver !== 'coordinator' && proposal.targetApprover !== approver) {
      throw new Error('Only the target approver or coordinator may decide this proposal.');
    }
    return proposal;
  }

  async approveSplit(params: {
    swarmId?: string; proposalId: string; approver?: string; skipSlices?: number[];
    overrides?: Pick<SpawnWorkerOptions, 'model' | 'effort' | 'runtime' | 'workspace' | 'ownershipMode'>;
  }) {
    const swarm = this.requireSwarm(params.swarmId);
    const approver = params.approver ?? 'coordinator';
    const proposal = this.pendingSplit(swarm, params.proposalId, approver) as BoundProposal;
    const proposer = this.requireMember(swarm.id, proposal.proposer);
    const lead = approver === 'coordinator' ? undefined : this.requireMember(swarm.id, approver);
    const checkProposer = () => {
      if (proposer.killed || this.stopping.has(proposer) || swarm.members[proposer.name] !== proposer ||
          proposer.createdAt !== proposal.proposerCreatedAt || proposer.threadId !== proposal.proposerThreadId) {
        throw new Error('Proposer is no longer active or has been replaced. Submit a new split proposal.');
      }
      if (proposal.group !== proposer.group || (proposer.parent || 'coordinator') !== proposal.targetApprover ||
          (lead && (lead.killed || this.stopping.has(lead) || swarm.members[approver] !== lead ||
            lead.tier !== 'sub_orchestrator' || !lead.group || lead.group !== proposer.group || proposer.parent !== lead.name))) {
        throw new Error('Split proposal is no longer in the approving team.');
      }
    };
    checkProposer();
    const spawnedWorkers = [...proposal.spawnedWorkers ?? []];
    const targets = proposal.slices.filter((slice, i) => i !== proposal.continueSlice &&
      !params.skipSlices?.includes(i) && !spawnedWorkers.includes(slice.name));
    const live = Object.values(swarm.members).filter(m => !m.killed);
    if (live.length + targets.length > (swarm.hierarchy ?? DEFAULT_HIERARCHY_POLICY).maxTotalWorkers) {
      throw new Error('Split exceeds maxTotalWorkers. Skip slices or free worker slots.');
    }
    for (const slice of targets) {
      if (live.some(m => m.name === slice.name)) throw new Error(`@${slice.name} is already active.`);
    }
    const keep = proposal.continueSlice != null ? proposal.slices[proposal.continueSlice] : undefined;
    if (lead) {
      // Check persisted slices too. They may have been written by an older server.
      const fields = ['name', 'focus', 'brief', 'ownedFiles', 'contractNote', 'serviceTier', ...Object.keys(splitOptions)];
      if (params.overrides) assertNoUnknownKeys(params.overrides, Object.keys(splitOptions), 'split overrides');
      for (const slice of keep ? [keep, ...targets] : targets) {
        assertNoUnknownKeys({ ...slice }, fields, 'split slice');
        if (proposer.ownedFiles?.length && !slice.ownedFiles?.length) {
          throw new Error('Sub-orchestrators cannot clear owned_files on a scoped split.');
        }
      }
    }
    const original = { ownedFiles: proposer.ownedFiles, focus: proposer.focus };
    this.approving.add(proposal.id);
    try {
      if (keep) {
        proposer.ownedFiles = keep.ownedFiles;
        proposer.focus = keep.focus || proposer.focus;
        this.store.upsertMember(swarm.id, proposer, { immediate: true });
      }
      for (const slice of targets) {
        const override = params.overrides;
        // Only the fields below may carry over. Split proposals cannot set a sandbox or host command.
        const { spawned } = await this.spawnWorkers({
          swarmId: swarm.id, name: slice.name, focus: slice.focus, ownedFiles: slice.ownedFiles,
          brief: [slice.brief, slice.contractNote].filter(Boolean).join('\n\n'),
          parent: approver === 'coordinator' ? undefined : approver, group: proposal.group ?? undefined,
          forkFrom: proposal.forkFromSelf ? proposer.name : undefined,
          runtime: override?.runtime ?? slice.runtime ?? (proposal.forkFromSelf ? proposer.runtime : undefined),
          model: override?.model ?? slice.model, effort: override?.effort ?? slice.effort,
          workspace: override?.workspace ?? slice.workspace ?? (lead ? 'worktree' : proposer.workspaceMode),
          ownershipMode: override?.ownershipMode ?? (lead ? proposer.ownershipMode : undefined),
        });
        spawnedWorkers.push(...spawned.map(m => m.name));
        checkProposer();
      }
    } catch (err) {
      if (!spawnedWorkers.length && keep && swarm.members[proposer.name] === proposer) {
        Object.assign(proposer, original);
        this.store.upsertMember(swarm.id, proposer, { immediate: true });
      }
      this.store.updateProposal(swarm.id, proposal.id, { spawnedWorkers });
      throw err;
    } finally {
      this.approving.delete(proposal.id);
    }
    const updated = this.store.updateProposal(swarm.id, proposal.id, {
      status: 'approved', spawnedWorkers, decidedBy: approver, decidedAt: new Date().toISOString(),
    })!;
    this.store.appendMessage(swarm.id, approver,
      `@${proposal.proposer} Split approved. Spawned: ${spawnedWorkers.join(', ') || 'none'}.`, 'system',
      { proposalId: proposal.id, channel: reportingChannel(proposer) });
    return { ...updated };
  }

  rejectSplit(params: { swarmId?: string; proposalId: string; approver?: string; reason?: string }) {
    const swarm = this.requireSwarm(params.swarmId);
    const approver = params.approver ?? 'coordinator';
    const proposal = this.pendingSplit(swarm, params.proposalId, approver);
    const updated = this.store.updateProposal(swarm.id, proposal.id, {
      status: 'rejected', decidedBy: approver, decisionNote: params.reason, decidedAt: new Date().toISOString(),
    })!;
    this.store.appendMessage(swarm.id, approver,
      `@${proposal.proposer} Split rejected. ${params.reason ?? ''}`.trim(), 'system',
      { proposalId: proposal.id, channel: reportingChannel(this.requireMember(swarm.id, proposal.proposer)) });
    return { ...updated };
  }

  // Worker tools must not turn a relative path or junction into an arbitrary host file read.
  private localFile(swarm: SwarmMeta, agent: string, path: string) {
    const member = this.store.getMember(swarm.id, agent);
    const roots = [...new Set([member?.cwd ?? swarm.workspaceDir, swarm.workspaceDir])];
    let file: string;
    try {
      file = realpathSync(resolve(roots[0], path));
    } catch (err) {
      if (isAbsolute(path) || roots.length === 1 || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      file = realpathSync(resolve(swarm.workspaceDir, path));
    }
    const allowed = roots.some(root => {
      try {
        const rel = relative(realpathSync(root), file);
        return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
      } catch {
        // A missing checkout cannot authorize a read. The parent workspace may still be valid.
        return false;
      }
    });
    if (!allowed) throw new Error('File outside worker workspace.');
    if (!statSync(file).isFile()) throw new Error('Expected a local file.');
    return file;
  }

  submitArtifact(params: Omit<Parameters<BoardStore['submitArtifact']>[1], 'group'> & { swarmId?: string; group?: string | null }) {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.store.getMember(swarm.id, params.worker);
    const artifact = this.store.submitArtifact(swarm.id, {
      ...params, group: member?.group ?? params.group ?? null,
      path: params.path === undefined ? undefined : this.localFile(swarm, params.worker, params.path),
    });
    if (member?.gateStatus === 'pending') this.checkCompletionGate(swarm.id, member);
    return artifact;
  }

  listArtifacts(params: { swarmId?: string } & NonNullable<Parameters<BoardStore['listArtifacts']>[1]> = {}) {
    return this.store.listArtifacts(this.requireSwarm(params.swarmId).id, params);
  }

  inspectArtifact(params: { swarmId?: string; artifactId: string; includeImage?: boolean }) {
    const swarm = this.requireSwarm(params.swarmId);
    const artifact = this.store.getArtifact(swarm.id, params.artifactId);
    if (!artifact) throw new Error('Artifact not found.');
    let image: { data: string; mimeType: string } | undefined;
    let summary = artifact.summary || artifact.title;
    if (params.includeImage && artifact.kind === 'image') {
      const file = this.store.resolveArtifactFilePath(swarm.id, artifact.id);
      if (file && file.mimeType.startsWith('image/') && statSync(file.filePath).size <= 15 * 1024 * 1024) {
        image = { mimeType: file.mimeType, data: readFileSync(file.filePath).toString('base64') };
      } else summary += ' (Image unavailable or exceeds 15 MiB.)';
    }
    return { artifact, summary, image };
  }

  async flagArtifact(params: { swarmId?: string; artifactId: string; text: string; author?: string; worker?: string }) {
    const swarm = this.requireSwarm(params.swarmId);
    const artifact = this.store.getArtifact(swarm.id, params.artifactId);
    if (!artifact) throw new Error('Artifact not found.');
    const member = this.requireMember(swarm.id, params.worker ?? artifact.worker);
    const text = parseMentions(params.text, swarm.members).mentions.includes(member.name)
      ? params.text : `@${member.name} ${params.text}`;
    const flagged = this.store.flagArtifact(swarm.id, artifact.id, params.text, this.store.getHeadSeq(swarm.id) + 1);
    const posted = await this.postBoardMessage({
      swarmId: swarm.id, agent: params.author ?? 'coordinator', text,
      channel: isSwarmHierarchical(swarm) ? reportingChannel(member) ?? member.group ?? undefined : undefined,
      attachments: [{ artifactId: artifact.id, kind: artifact.kind, title: artifact.title,
        tag: artifact.tag, version: artifact.version, mimeType: artifact.mimeType ?? undefined }],
    });
    return { artifact: flagged, ...posted };
  }

  deleteArtifact(params: { swarmId?: string; artifactId: string }) {
    return { deleted: this.store.deleteArtifact(this.requireSwarm(params.swarmId).id, params.artifactId) };
  }

  private attachmentImages(swarm: SwarmMeta, agent: string, items?: BoardAttachment[]): RuntimeImageInput[] {
    const images: RuntimeImageInput[] = [];
    for (const item of items ?? []) {
      const id = item.artifactId ?? item.id;
      const file = id && this.store.resolveArtifactFilePath(swarm.id, id);
      if (file && file.mimeType.startsWith('image/')) images.push({ path: file.filePath, mimeType: file.mimeType });
      else if (!file && item.path && item.kind === 'image') {
        const path = this.localFile(swarm, agent, item.path);
        const mimeType = item.mimeType ?? inferMimeType(path, item.kind);
        if (mimeType.startsWith('image/')) images.push({ path, mimeType });
      }
    }
    return images;
  }

  checkCompletionGate(swarmId: string, member: SwarmMember): string[] {
    const gate = member.completionGate;
    if (!gate || member.gateStatus === 'bypassed') return [];
    const reports = this.store.listArtifacts(swarmId, { worker: member.name });
    const missing: string[] = [];
    if (gate.requireArtifact && !reports.length) missing.push('at least one artifact');
    for (const tag of gate.requiredTags ?? []) {
      if (!reports.some(a => a.tag === tag.trim().toLowerCase())) missing.push('tag ' + tag);
    }
    if (!missing.length && !gate.verifyCommand && !gate.crossFamilyReview?.enabled && member.gateStatus !== 'passed') {
      member.gateStatus = 'passed';
      this.store.upsertMember(swarmId, member, { immediate: true });
    }
    return missing;
  }

  async runCrossFamilyReview(
    swarm: SwarmMeta,
    member: SwarmMember,
    config: CrossFamilyReviewConfig,
  ): Promise<{
    ok: boolean;
    skipped?: boolean;
    reviewerRuntime: WorkerRuntime | null;
    reviewerModel: string | null;
    summary: string;
    detail?: string;
  }> {
    const authorRuntime = normalizeRuntime(member.runtime);
    const availableRuntimes = (['codex', 'gemini', 'claude'] as const).filter((rt) => {
      const ad = this.getRuntimeAdapter(rt);
      return ad.isConnected() || ad.getBinaryInfo().available;
    });
    const picked = pickCrossFamilyReviewer({
      authorRuntime,
      availableRuntimes,
      preferredRuntime: config.runtime ?? 'auto_other',
      model: config.model,
      effort: config.effort,
      quota: this.quota.getSnapshot(),
      policy: this.policy.get(),
    });
    if (!picked) {
      return {
        ok: true,
        skipped: true,
        reviewerRuntime: null,
        reviewerModel: null,
        summary: `Skipped cross-family review: no distinct runtime available besides ${authorRuntime}.`,
      };
    }

    const reviewerAdapter = this.getRuntimeAdapter(picked.runtime);
    const emitter: EventEmitter =
      picked.runtime === 'claude' ? this.claude : picked.runtime === 'gemini' ? this.gemini : this.codex;

    let diffSection = '(no git diff available)';
    try {
      const diffRes = await this.getWorkerDiffAsync({
        swarmId: swarm.id,
        worker: member.name,
        statOnly: false,
        maxDiffChars: 6000,
      });
      if (diffRes.diff?.trim()) {
        diffSection = diffRes.diff.slice(0, 6000);
      } else if (diffRes.stat?.trim()) {
        diffSection = diffRes.stat.slice(0, 2000);
      }
    } catch {
      // Non-git workspace or read-only worker
    }

    const images: RuntimeImageInput[] = [];
    const artifactLines: string[] = [];
    if (config.includeArtifacts !== false) {
      const arts = this.store.listArtifacts(swarm.id, { worker: member.name }).slice(-4);
      for (const art of arts) {
        const metricsStr = art.metrics ? ` metrics=${JSON.stringify(art.metrics)}` : '';
        artifactLines.push(
          `- [${art.kind}${art.tag ? `/${art.tag}` : ''}] ${art.title}: ${art.summary ?? '(no summary)'}${metricsStr}`,
        );
        if (images.length < 2) {
          const resolved = this.store.resolveArtifactFilePath(swarm.id, art.id);
          if (resolved && resolved.mimeType.startsWith('image/')) {
            images.push({ path: resolved.filePath, mimeType: resolved.mimeType });
          }
        }
      }
    }

    const reviewPrompt = [
      'You are performing a BLIND independent cross-family quality review of a completed task.',
      'Do NOT assume the implementation is correct. Check for regressions, missing edge cases, broken types/logic, security risks, or incomplete requirements.',
      member.focus ? `Task focus: ${member.focus}` : '',
      member.completionGate?.visualChecklist ? `Visual checklist: ${member.completionGate.visualChecklist}` : '',
      config.rubric ? `Review rubric: ${config.rubric}` : '',
      member.lastAssistantMessage
        ? `Author final note (untrusted self-report — verify against diff/artifacts):\n${member.lastAssistantMessage.slice(0, 2000)}`
        : '',
      artifactLines.length > 0 ? `Submitted artifacts:\n${artifactLines.join('\n')}` : '',
      `Workspace diff:\n\`\`\`diff\n${diffSection}\n\`\`\``,
      '',
      'Respond concisely with:',
      '1) First line MUST be exactly `VERDICT: PASS` or `VERDICT: FAIL`.',
      '2) Up to 6 crisp bullet points justifying your verdict (and concrete fixes required if FAIL).',
    ]
      .filter(Boolean)
      .join('\n\n');

    await reviewerAdapter.ensureStarted();
    const { threadId: reviewThreadId } = await reviewerAdapter.startThread({
      model: picked.model,
      cwd: member.cwd,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      developerInstructions:
        'You are an independent blind cross-family code & artifact auditor. Never rubber-stamp. Always start your reply with VERDICT: PASS or VERDICT: FAIL.',
      ephemeral: true,
    });

    const timeoutSec = Math.max(15, Math.min(240, config.timeoutSeconds ?? 90));
    let deltaBuf = '';
    let finalMsg = '';
    let turnError: string | null = null;
    let activeTurnId: string | null = null;

    const donePromise = new Promise<void>((resolveReview) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        emitter.off('notification', onNotif);
        resolveReview();
      };
      const timer = setTimeout(() => {
        turnError = `Cross-family review timed out after ${timeoutSec}s`;
        if (activeTurnId) {
          void reviewerAdapter.interruptTurn(reviewThreadId, activeTurnId).catch(() => {});
        }
        finish();
      }, timeoutSec * 1000);
      timer.unref?.();

      const onNotif = (notif: JsonRpcNotification) => {
        const p = notif.params ?? {};
        const tid = String(p.threadId ?? (p.thread as { id?: string } | undefined)?.id ?? '');
        if (tid !== reviewThreadId) return;
        if (notif.method === 'turn/started') {
          const turn = p.turn as { id?: string } | undefined;
          if (turn?.id) activeTurnId = String(turn.id);
        } else if (notif.method === 'item/agentMessage/delta') {
          const d = String(p.delta ?? '');
          if (d) deltaBuf = (deltaBuf + d).slice(-16000);
        } else if (notif.method === 'item/completed') {
          const item = (p.item ?? {}) as Record<string, unknown>;
          if (String(item.type ?? '') === 'agentMessage') {
            const t = String(item.text ?? '').trim();
            if (t) finalMsg = t;
          }
        } else if (notif.method === 'turn/completed') {
          const turn = (p.turn ?? {}) as { status?: string; error?: { message?: string } };
          if (turn.status === 'failed' || turn.error?.message) {
            turnError = turn.error?.message || `Review turn ended with status=${turn.status}`;
          }
          finish();
        } else if (notif.method === 'error' && !p.willRetry) {
          const errObj = (p.error ?? p) as { message?: string };
          turnError = String(errObj.message ?? 'Cross-family reviewer error');
          finish();
        }
      };
      emitter.on('notification', onNotif);
    });

    try {
      const startedTurn = await reviewerAdapter.startTurn({
        threadId: reviewThreadId,
        text: reviewPrompt,
        images: images.length > 0 ? images : undefined,
        model: picked.model,
        effort: picked.effort,
        cwd: member.cwd,
      });
      activeTurnId = startedTurn.turnId;
      await donePromise;
    } catch (err) {
      turnError = (err as Error).message || String(err);
    } finally {
      await reviewerAdapter.unsubscribeThread?.(reviewThreadId).catch(() => {});
    }

    const reviewText = (finalMsg || deltaBuf).trim();
    if (turnError) {
      return {
        ok: false,
        reviewerRuntime: picked.runtime,
        reviewerModel: picked.model,
        summary: `Cross-family review (${picked.runtime}/${picked.model}) errored: ${turnError}`,
        detail: reviewText || turnError,
      };
    }

    const verdictMatch = /^\s*(?:\*\*|#+\s*)?VERDICT\s*:\s*(PASS|FAIL)\b/im.exec(reviewText);
    const passed = verdictMatch?.[1]?.toUpperCase() === 'PASS';
    const label = passed ? 'PASS' : verdictMatch?.[1]?.toUpperCase() === 'FAIL' ? 'FAIL' : 'AMBIGUOUS (treated as FAIL)';
    return {
      ok: passed,
      reviewerRuntime: picked.runtime,
      reviewerModel: picked.model,
      summary: `Cross-family review (${picked.runtime}/${picked.model}) → ${label}`,
      detail: reviewText || 'Reviewer produced no output.',
    };
  }

  // A timeout, shutdown and kill can race. Send signals once and wait for the
  // same tree teardown before allowing any checkout to be removed or reused.
  private stopVerifier(child: ChildProcess): Promise<boolean> {
    const pending = this.verifierStops.get(child);
    if (pending) return pending;
    const stopped = this.terminateVerifierTree(child);
    this.verifierStops.set(child, stopped);
    return stopped;
  }

  private async terminateVerifierTree(child: ChildProcess): Promise<boolean> {
    const pid = child.pid;
    if (!pid) return true; // spawn failed
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    let treeStopped = true;
    if (process.platform === 'win32') {
      if (exited()) return true;
      const taskkill = resolve(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killed = await new Promise<boolean>(done => {
        execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 },
          err => done(!err));
      });
      if (!killed) {
        // Wait for the shell even on restricted hosts. Its exit alone does not
        // establish that descendants have released the checkout.
        treeStopped = false;
        if (!exited()) child.kill('SIGKILL');
      }
    } else {
      const signal = (sig: NodeJS.Signals) => {
        try { process.kill(-pid, sig); }
        catch (err) { return (err as NodeJS.ErrnoException).code === 'ESRCH'; }
        return true;
      };
      if (!signal('SIGTERM')) return false;
      // A subprocess may ignore TERM even when its parent shell exits promptly.
      await new Promise(done => setTimeout(done, 250));
      if (!signal('SIGKILL')) return false;
    }
    if (exited()) return treeStopped;
    return new Promise(done => {
      const timer = setTimeout(() => { child.off('exit', onExit); done(treeStopped && exited()); }, 1500);
      const onExit = () => { clearTimeout(timer); done(treeStopped); };
      child.once('exit', onExit);
    });
  }

  private runVerifyCommand(
    key: string,
    cwd: string,
    command: string,
    timeoutSeconds?: number,
    nodePath?: string,
  ): Promise<{ ok: boolean; exitCode: number | null; output: string; timedOut: boolean }> {
    const timeoutSec = Math.max(5, Math.min(300, timeoutSeconds ?? 90));
    const env = workerEnv();
    if (nodePath) env.NODE_PATH = [nodePath, env.NODE_PATH].filter(Boolean).join(delimiter);
    const isWin = process.platform === 'win32';
    const bin = isWin
      ? resolve(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : '/bin/sh';
    const args = isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command];
    return new Promise(resolveRun => {
      let child: ChildProcess;
      try {
        child = spawn(bin, args, { cwd, env, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        resolveRun({ ok: false, exitCode: null, output: (err as Error).message, timedOut: false });
        return;
      }
      this.activeVerifiers.set(key, child);
      let output = '';
      let timedOut = false;
      const collect = (chunk: string) => { output = (output + chunk).slice(-3000); };
      child.stdout?.setEncoding('utf8').on('data', collect);
      child.stderr?.setEncoding('utf8').on('data', collect);
      child.once('error', err => collect(err.message));
      const timer = setTimeout(() => {
        timedOut = true;
        void this.stopVerifier(child);
      }, timeoutSec * 1000);
      child.once('close', async code => {
        clearTimeout(timer);
        await this.verifierStops.get(child);
        if (this.activeVerifiers.get(key) === child) this.activeVerifiers.delete(key);
        resolveRun({
          ok: !timedOut && code === 0, exitCode: timedOut ? null : code, timedOut,
          output: output.trim() || (timedOut ? `Verification timed out after ${timeoutSec}s.` : ''),
        });
      });
    });
  }

  bypassGate(params: { swarmId?: string; worker: string; reason?: string }) {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    member.gateStatus = 'bypassed';
    this.store.upsertMember(swarm.id, member, { immediate: true });
    this.store.appendMessage(swarm.id, 'system', `Bypassed completion gate for @${member.name}. ${params.reason ?? ''}`.trim(), 'system');
    return { worker: member.name, gateStatus: member.gateStatus };
  }

  async postBoardMessage(params: {
    swarmId?: string;
    agent: string;
    text: string;
    deliver?: 'steer' | 'after_turn';
    kind?: BoardMessage['kind'];
    attachments?: BoardAttachment[];
    proposalId?: string;
    channel?: string;
  }): Promise<{ message: BoardMessage; woken: string[]; steered: string[]; queued: string[] }> {
    const swarm = params.swarmId
      ? this.store.getSwarm(params.swarmId)
      : this.store.getSwarm();
    if (!swarm) {
      throw new Error('No active swarm. Call codex_swarm_init or codex_swarm_add first.');
    }

    const hierarchical = isSwarmHierarchical(swarm);
    const channel = normalizeChannelId(params.channel);
    const kind = params.kind ?? 'post';
    if (params.agent !== 'coordinator' && params.agent !== 'user') {
      const sender = this.requireMember(swarm.id, params.agent);
      if (sender.killed || !canMemberPostChannel(channel, sender, hierarchical)) {
        throw new Error(`@${sender.name} cannot post to #${channel ?? 'main'}.`);
      }
      if (sender.threadId) this.turnPostedFlag.set(sender.threadId, true);
    }
    const images = this.attachmentImages(swarm, params.agent, params.attachments);
    const msg = this.store.appendMessage(swarm.id, params.agent, params.text, kind, {
      channel, attachments: params.attachments, proposalId: params.proposalId,
    });
    if (msg.mentions.includes('coordinator') || (msg.all && params.agent !== 'coordinator' && params.agent !== 'user')) {
      this.notifyWaiters('mention', swarm.id);
    }
    const woken: string[] = [];
    const steered: string[] = [];
    const queued: string[] = [];

    const recipients = new Set<string>([...msg.mentions, ...(msg.viaGroup ?? [])]);
    if (msg.all) {
      for (const m of Object.values(swarm.members)) {
        if (!m.killed && m.name !== params.agent) {
          recipients.add(m.name);
        }
      }
    }
    // Honor wakeMode === 'any' for non-system posts visible to that member
    if (kind !== 'system' && kind !== 'group_change') {
      for (const m of Object.values(swarm.members)) {
        if (
          !m.killed &&
          m.name !== params.agent &&
          m.wakeMode === 'any'
        ) {
          recipients.add(m.name);
        }
      }
    }

    const targets: SwarmMember[] = [];
    for (const recipient of recipients) {
      if (recipient === 'coordinator' || recipient === 'user' || recipient === params.agent) continue;
      const member = this.store.getMember(swarm.id, recipient);
      if (!member || member.killed || (!member.paused && member.wakeMode === 'none')) continue;
      if (!isMessageVisibleToMember(msg, channelIdentity(member), hierarchical)) continue;
      targets.push(member);
    }

    // Wake / steer all recipients concurrently instead of serially
    const results = await Promise.allSettled(
      targets.map(async (member) => {
        const chTag = msg.channel && msg.channel !== 'main' ? ` in #${msg.channel}` : '';
        const deliveryText = `New board message (#${msg.seq} from @${msg.agent}${chTag}):\n${msg.text}`;
        const outcome = await this.deliverMessageToWorker(swarm.id, member, deliveryText, msg.seq, images, params.deliver);
        return { name: member.name, outcome };
      }),
    );
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      if (r.value.outcome === 'woken') woken.push(r.value.name);
      else if (r.value.outcome === 'steered') steered.push(r.value.name);
      else if (r.value.outcome === 'queued') queued.push(r.value.name);
    }

    return { message: msg, woken, steered, queued };
  }

  pauseWorker(params: { swarmId?: string; worker: string; reason?: string }) {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireLiveMember(swarm.id, params.worker);
    member.paused = true;
    this.store.upsertMember(swarm.id, member, { immediate: true });
    const reason = params.reason?.trim();
    const note = `Paused delivery to @${member.name}.${reason ? ' ' + reason : ''}`;
    this.store.appendMessage(swarm.id, 'system', note, 'system');
    return { worker: member.name, paused: true, note };
  }

  async resumeWorker(params: { swarmId?: string; worker: string; text?: string }) {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireLiveMember(swarm.id, params.worker);
    member.paused = false;
    const text = params.text?.trim();
    if (text) member.queuedMessages.push(text);
    this.store.upsertMember(swarm.id, member, { immediate: true });
    const note = `Resumed delivery to @${member.name}.`;
    this.store.appendMessage(swarm.id, 'system', note, 'system');
    const idle = member.status === 'waiting' && !(member.threadId && this.handoffs.has(member.threadId));
    const delivered = idle ? member.queuedMessages.length : 0;
    if (delivered) await this.startQueuedTurn(swarm.id, member);
    return { worker: member.name, paused: false, delivered, note };
  }

  setWorkerScope(params: {
    swarmId?: string; worker: string; ownedFiles?: string[]; ownershipMode?: OwnershipMode; focus?: string;
  }) {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireLiveMember(swarm.id, params.worker);
    const ownedFiles = params.ownedFiles ?? member.ownedFiles;
    const effectiveMode = params.ownershipMode ?? member.ownershipMode ?? 'warn';
    const ownershipWarnings = ownershipConflicts([{ name: member.name, ownedFiles }],
      Object.values(swarm.members).filter(m => !m.killed && m.status !== 'killed' && m !== member));
    const warning = ownershipWarnings.length ? 'Ownership overlap: ' + ownershipWarnings.join('; ') : '';
    if (effectiveMode === 'block' && warning) throw new Error(warning);
    member.ownedFiles = ownedFiles;
    member.ownershipMode = effectiveMode;
    if (params.focus !== undefined) member.focus = params.focus.trim() || null;
    this.store.upsertMember(swarm.id, member, { immediate: true });
    const note = `Updated scope for @${member.name} (${effectiveMode}).${warning ? ' ' + warning : ''}`.slice(0, 1200);
    this.store.appendMessage(swarm.id, 'system', note, 'system');
    return { member, ownershipWarnings, note };
  }

  async setWorkerModel(params: {
    swarmId?: string;
    worker: string;
    model: string;
    effort?: string;
    serviceTier?: ServiceTier;
    reason?: string;
  }): Promise<{ member: SwarmMember; prevModel: string; prevEffort: string }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (member.killed) throw new Error(`Worker "@${member.name}" has been killed.`);
    const prevModel = member.model;
    const prevEffort = member.effort;
    const nextModel = params.model.trim();
    if (!nextModel) throw new Error('model is required');
    const cached = this.getRuntimeAdapter(member.runtime).getCachedModels().find((m) => m.id === nextModel);
    member.model = nextModel;
    member.effort =
      params.effort?.trim() ||
      (nextModel !== prevModel ? defaultEffortForModel(nextModel, cached?.defaultReasoningEffort) : member.effort);
    if (params.serviceTier && member.runtime === 'codex') {
      member.serviceTier = params.serviceTier;
    }
    if (member.status === 'errored') {
      member.status = 'waiting';
      member.error = null;
      member.errorKind = null;
    }
    this.store.upsertMember(swarm.id, member, { immediate: true });
    this.store.appendWorkerEvent(swarm.id, member.name, {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind: 'system',
      summary: `Model switched: ${prevModel} (${prevEffort}) → ${member.model} (${member.effort})${params.reason ? ` — ${params.reason}` : ''}`,
    });
    this.store.appendMessage(
      swarm.id,
      'coordinator',
      `Switched @${member.name} from ${prevModel} (${prevEffort}) to ${member.model} (${member.effort})${params.reason ? `: ${params.reason}` : ''}.`,
      'system',
    );
    return { member, prevModel, prevEffort };
  }

  async handoffWorker(params: { swarmId?: string; worker: string; reason?: string }) {
    const swarm = this.requireSwarm(params.swarmId);
    const member: WorkerSettings = this.requireMember(swarm.id, params.worker);
    const old = member.threadId;
    if (member.killed || !old) throw new Error('Handoff requires a live worker thread.');
    if (member.paused) throw new Error('Resume delivery before handing off a worker.');
    if (member.status === 'working' || member.status === 'starting' || member.status === 'needs_approval' ||
        this.handoffs.has(old)) throw new Error('Wait for standby or interrupt before handoff.');
    const adapter = this.getRuntimeAdapter(member.runtime);
    const prompt = [
      'Write a structured handoff packet for your successor in at most 500 words. Reply directly, without tools or board posts.',
      'Cover completed edits and paths, findings, tests, remaining steps, blockers and invariants. Leave files untouched.',
      params.reason,
    ].filter(Boolean).join('\n');
    const previousMessage = member.lastAssistantMessage;
    const completed = new Promise<void>(finish => this.handoffs.set(old, finish));
    const timer = setTimeout(() => this.handoffs.get(old)?.(), 60_000);
    const stillCurrent = () => !this.shuttingDown && !member.killed && member.threadId === old &&
      swarm.members[member.name] === member && this.threadIndex.has(old);
    try {
      // Even a full or unavailable old context can be handed off using the board and diff.
      void this.startWorkerTurn(swarm.id, member, prompt).catch(err => {
        this.store.appendWorkerEvent(swarm.id, member.name, {
          id: randomUUID(), time: new Date().toISOString(), kind: 'system',
          summary: 'Handoff packet unavailable: ' + err.message,
        });
        this.handoffs.get(old)?.();
      });
      await completed;
      clearTimeout(timer);
      if (!stillCurrent()) throw new Error('Handoff cancelled.');
      if (member.activeTurnId) await adapter.interruptTurn(old, member.activeTurnId);
      let packet = member.lastAssistantMessage?.trim() ?? '';
      if (packet.length < 100) {
        const recent = this.store.getMessages(swarm.id, { agent: member.name, limit: 3 });
        const diff = await this.getWorkerDiffAsync({ swarmId: swarm.id, worker: member.name, statOnly: true }).catch(() => null);
        packet = [packet, member.focus, previousMessage?.slice(0, 600), ...recent.map(p => p.text.slice(0, 600)),
          diff?.stat || diff?.changedFiles.join(', ')].filter(Boolean).join('\n');
      }
      packet = packet.match(/\S+\s*/g)?.slice(0, 500).join('').slice(0, 6000).trim() ?? '';
      if (!stillCurrent()) throw new Error('Handoff cancelled.');
      const successor: WorkerSettings = { ...member, injectedContractVersions: {}, seenContracts: undefined };
      const { threadId } = await adapter.startThread({
        cwd: member.cwd, model: member.model, sandbox: member.sandbox, nodePath: member.nodePath,
        approvalPolicy: member.approvalMode === 'never' ? 'never' : 'on-request',
        approvalsReviewer: member.approvalMode === 'auto_review' ? 'auto_review' : 'user',
        developerInstructions: buildDeveloperInstructions(swarm, successor) + '\nHandoff from previous thread:\n' + packet,
        dynamicTools: buildToolsForMember(member, isSwarmHierarchical(swarm)),
        workerBridge: this.workerBridge(swarm.id, member), ephemeral: false,
      });
      if (!stillCurrent()) {
        await adapter.unsubscribeThread?.(threadId);
        throw new Error('Handoff cancelled.');
      }
      this.threadIndex.delete(old);
      this.turnPostedFlag.delete(old);
      this.liveAssistantBuffers.delete(old);
      this.compactedThreads.delete(old);
      this.threadIndex.set(threadId, { swarmId: swarm.id, workerName: member.name });
      Object.assign(member, {
        threadId, activeTurnId: null, status: 'waiting', tokenUsage: null, steps: 0,
        injectedContractVersions: successor.injectedContractVersions, seenContracts: undefined,
        lastActivityAt: new Date().toISOString(), activity: null, activityKind: null,
        error: null, errorKind: null, lastAssistantMessage: null,
      });
      this.store.upsertMember(swarm.id, member, { immediate: true });
      this.store.appendMessage(swarm.id, 'system',
        `Handed off @${member.name} to a fresh ${member.runtime ?? 'codex'} thread in the same workspace.`, 'system');
      const unsubscribe = adapter.unsubscribeThread?.(old).catch(() => {});
      if (!member.paused && member.queuedMessages.length) await this.startQueuedTurn(swarm.id, member);
      else this.notifyWaiters('worker_completed', swarm.id, member.name);
      await unsubscribe;
      return { worker: member.name, oldThreadId: old, threadId, summary: packet };
    } finally {
      clearTimeout(timer);
      this.handoffs.delete(old);
    }
  }

  async compactWorker(params: { swarmId?: string; worker: string }): Promise<{ compacted: boolean; note: string }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (member.killed) throw new Error(`Worker "@${member.name}" has been killed.`);
    if (!member.threadId) throw new Error(`Worker "@${member.name}" has no threadId.`);
    const adapter = this.getRuntimeAdapter(member.runtime);
    if (!adapter.compactThread) throw new Error(`Context compaction is unavailable for ${adapter.runtime} workers.`);
    const thread = member.threadId;
    const assertCurrent = () => {
      if (swarm.members[member.name] !== member || member.killed || member.threadId !== thread || this.stopping.has(member)) {
        throw new Error(`Compaction cancelled: @${member.name} was killed or replaced.`);
      }
    };
    await adapter.ensureStarted();
    assertCurrent();
    if (member.status === 'working') {
      throw new Error(`Worker "@${member.name}" is currently working. Wait until standby or interrupt before compacting.`);
    }
    try {
      await adapter.compactThread(member.threadId);
    } catch (err) {
      const msg = (err as Error).message || '';
      if (/not found|not loaded|unknown (?:(?:gemini|claude) )?thread/i.test(msg)) {
        assertCurrent();
        await this.resumeWorkerThread(swarm.id, member);
        assertCurrent();
        await adapter.compactThread(member.threadId);
      } else {
        throw err;
      }
    }
    assertCurrent();
    member.lastActivityAt = new Date().toISOString();
    this.store.upsertMember(swarm.id, member, { immediate: true });
    const isSlashCompact = adapter.runtime === 'gemini' || adapter.runtime === 'claude';
    const rtLabel = adapter.runtime === 'gemini' ? 'Gemini' : adapter.runtime === 'claude' ? 'Claude' : 'Codex';
    this.store.appendWorkerEvent(swarm.id, member.name, {
      id: randomUUID(),
      time: member.lastActivityAt,
      kind: 'system',
      summary: isSlashCompact ? 'Context compaction completed (/compact)' : 'Context compaction triggered (thread/compact/start)',
    });
    this.store.appendMessage(
      swarm.id,
      'coordinator',
      `Triggered context compaction on @${member.name}.`,
      'system',
    );
    return {
      compacted: true,
      note: isSlashCompact ? `Compacted ${rtLabel} context on @${member.name} via /compact.` : `Started context compaction on @${member.name}.`,
    };
  }

  async recycleWorker(params: {
    swarmId?: string;
    worker: string;
    text: string;
    resetWorktree?: boolean;
    compact?: boolean;
    focus?: string;
    ownedFiles?: string[];
    group?: string;
    completionGate?: CompletionGate | null;
    force?: boolean;
    agent?: string;
  }): Promise<{
    member: SwarmMember;
    boardPost: BoardMessage;
    resetSummary?: string;
    compacted?: boolean;
  }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker) as WorkerSettings;
    if (member.killed) throw new Error(`Worker "@${member.name}" has been killed.`);
    const assertRecyclable = () => {
      if (member.paused) throw new Error('Resume delivery before recycling a worker.');
      if (swarm.members[member.name] !== member || member.killed || this.stopping.has(member) || this.removing.has(member) ||
          this.activeVerifiers.has(`${swarm.id}:${member.name}`) ||
          member.status === 'working' || member.status === 'starting' || member.status === 'needs_approval') {
        throw new Error(`Worker "@${member.name}" is busy or unavailable (${member.status}). Wait or interrupt before recycling.`);
      }
    };
    assertRecyclable();
    const brief = params.text.trim();
    if (!brief) throw new Error('text (new assignment brief) is required for recycle.');

    let resetSummary: string | undefined;
    const shouldReset = params.resetWorktree ?? Boolean(member.worktreePath && member.branchName);
    if (shouldReset && member.worktreePath && member.branchName) {
      const resetRes = await this.resetWorktreeToHeadAsync({ swarmId: swarm.id, worker: member.name, force: params.force });
      assertRecyclable();
      if (!resetRes.ok) {
        const dirty = resetRes.dirtyFiles?.length ? ` (${resetRes.dirtyFiles.join(', ')})` : '';
        throw new Error(`Recycle aborted: ${resetRes.summary}${dirty}`);
      }
      resetSummary = resetRes.summary;
    }

    let compacted = false;
    if (params.compact) {
      await this.compactWorker({ swarmId: swarm.id, worker: member.name });
      assertRecyclable();
      compacted = true;
    }

    if (params.group !== undefined && params.group.trim()) {
      const nextGroup = normalizeGroupId(params.group);
      if (nextGroup !== member.group) {
        this.setGroupOrAssignWorker({ swarmId: swarm.id, worker: member.name, group: nextGroup });
      }
    }
    if (params.focus !== undefined) {
      member.focus = params.focus.trim() || null;
    }
    if (params.ownedFiles !== undefined) {
      member.ownedFiles = params.ownedFiles;
    }
    if (params.completionGate !== undefined) {
      member.completionGate = params.completionGate;
      member.gateStatus = params.completionGate ? 'pending' : null;
      member.gateRetries = 0;
    } else if (member.completionGate) {
      member.gateStatus = 'pending';
      member.gateRetries = 0;
    }
    member.error = null;
    member.errorKind = null;
    this.store.upsertMember(swarm.id, member, { immediate: true });

    const sender = params.agent ?? 'coordinator';
    const channel = isSwarmHierarchical(swarm) ? reportingChannel(member) : undefined;
    const boardPost = this.store.appendMessage(
      swarm.id,
      sender,
      `@${member.name} ${brief}`,
      'brief',
      { channel },
    );
    const assignmentText = [
      `Recycled assignment (#${boardPost.seq} from @${sender}):`,
      brief,
      '',
      `Execute this assignment now. Use swarm_post to report progress and final results to @${sender}.`,
    ].join('\n');
    const payload = this.buildCatchupEnvelope(swarm.id, member, assignmentText, boardPost.seq);
    this.store.appendWorkerEvent(swarm.id, member.name, {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind: 'system',
      summary: `Recycled for new assignment #${boardPost.seq}${resetSummary ? ' (worktree reset)' : ''}${compacted ? ' (compacted)' : ''}`,
    });
    await this.startWorkerTurn(swarm.id, member, payload);
    member.lastReadSeq = Math.max(member.lastReadSeq, boardPost.seq);
    this.store.upsertMember(swarm.id, member, { immediate: true });
    return { member, boardPost, resetSummary, compacted };
  }

  setWorkerWakeMode(params: { swarmId?: string; worker: string; wakeMode: WakeMode }): SwarmMember {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    member.wakeMode = params.wakeMode;
    this.store.upsertMember(swarm.id, member, { immediate: true });
    this.store.appendWorkerEvent(swarm.id, member.name, {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind: 'system',
      summary: `Wake mode set to "${params.wakeMode}"`,
    });
    return member;
  }

  async steerWorker(params: { swarmId?: string; worker: string; text: string; agent?: string; attachments?: BoardAttachment[] }): Promise<{
    outcome: 'steered' | 'woken' | 'queued';
    boardPost: BoardMessage;
  }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (member.killed) throw new Error(`Worker "@${member.name}" has been killed.`);

    const agent = params.agent ?? 'coordinator';
    const images = this.attachmentImages(swarm, agent, params.attachments);
    const boardPost = this.store.appendMessage(
      swarm.id,
      agent,
      `@${member.name} ${params.text}`,
      'post',
      { channel: isSwarmHierarchical(swarm) ? reportingChannel(member) : undefined, attachments: params.attachments },
    );
    const outcome = await this.deliverMessageToWorker(
      swarm.id,
      member,
      `Instruction (#${boardPost.seq} from @${agent}):\n${params.text}`,
      boardPost.seq, images,
    );
    return { outcome, boardPost };
  }

  async interruptWorker(params: { swarmId?: string; worker: string }): Promise<{ interrupted: boolean; note: string }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (!member.threadId || !member.activeTurnId) {
      return { interrupted: false, note: `Worker "@${member.name}" has no active turn to interrupt.` };
    }
    await this.getRuntimeAdapter(member.runtime).interruptTurn(member.threadId, member.activeTurnId);
    this.store.appendWorkerEvent(swarm.id, member.name, {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind: 'system',
      summary: 'Interrupt requested',
    });
    return { interrupted: true, note: `Interrupted active turn on "@${member.name}".` };
  }

  async killWorker(params: {
    swarmId?: string;
    worker: string;
    removeWorktree?: boolean;
    forceDeleteBranch?: boolean;
  }): Promise<{ killed: boolean; worktreeNote?: string }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (this.stopping.has(member) || this.removing.has(member)) throw new Error(`Cleanup already in progress for @${member.name}.`);
    this.stopping.add(member);
    try {
      return await this.stopWorker(swarm, member, params);
    } finally {
      this.stopping.delete(member);
    }
  }

  private async stopWorker(swarm: SwarmMeta, member: SwarmMember,
    params: { removeWorktree?: boolean; forceDeleteBranch?: boolean }) {
    const targetPath = member.worktreePath;
    const targetBranch = member.branchName;
    const verifier = this.activeVerifiers.get(`${swarm.id}:${member.name}`);
    const stopped = verifier && this.stopVerifier(verifier);
    const adapter = this.getRuntimeAdapter(member.runtime);
    this.workerBridgeProvider?.revokeToken(swarm.id, member.name);
    this.locks.releaseAllForHolder(swarm.id, member.name, { onlyTurnEnd: false });
    if (member.threadId) {
      this.handoffs.get(member.threadId)?.();
      this.compactedThreads.delete(member.threadId);
      this.threadIndex.delete(member.threadId);
      this.turnPostedFlag.delete(member.threadId);
      this.liveAssistantBuffers.delete(member.threadId);
    }
    const hadActiveThread = Boolean(member.threadId && adapter.isConnected());
    if (member.threadId && member.activeTurnId && adapter.isConnected()) {
      try {
        await adapter.interruptTurn(member.threadId, member.activeTurnId);
      } catch {
        // Ignore interrupt failure on kill
      }
    }

    if (member.threadId && adapter.isConnected()) {
      try {
        await adapter.unsubscribeThread?.(member.threadId);
      } catch {
        // Ignore unsubscribe failure if thread already unloaded
      }
    }

    // Auto-cancel any pending approvals for this worker
    for (const [id, appr] of this.pendingApprovals) {
      if (appr.worker === member.name && appr.threadId === member.threadId) {
        try {
          if (appr.kind === 'user_input') {
            this.respondApproval(appr.runtime ?? 'codex', appr.rpcId, { answers: {} });
          } else {
            this.respondApproval(appr.runtime ?? 'codex', appr.rpcId, { decision: 'cancel' });
          }
        } catch {
          // Ignore
        }
        this.pendingApprovals.delete(id);
      }
    }

    let worktreeNote: string | undefined;
    if (stopped && !(await stopped)) {
      worktreeNote = 'Could not confirm verification process tree exited. Worktree preserved.';
    } else if (params.removeWorktree && targetPath) {
      if (hadActiveThread) {
        // Give Codex child processes / Windows handles a brief beat to exit before removing worktree
        await new Promise((r) => setTimeout(r, 250));
      }
      if (swarm.members[member.name] !== member || targetPath !== member.worktreePath || targetBranch !== member.branchName) {
        throw new Error('Worktree changed during kill. Cleanup cancelled.');
      }
      const res = await this.removeMemberWorktree(swarm, member, Boolean(params.forceDeleteBranch)).catch((err: Error) => ({
        removed: false, deferred: false,
        note: 'Worktree cleanup failed: ' + err.message,
      }));
      worktreeNote = res.note;
      if (targetPath !== member.worktreePath || targetBranch !== member.branchName) {
        throw new Error('Worktree changed during cleanup.');
      }
      if (res.removed) {
        member.worktreePath = null;
        member.branchName = null;
      } else if (res.deferred) {
        this.deferRemoval(swarm, member, Boolean(params.forceDeleteBranch));
      }
    }

    if (swarm.members[member.name] !== member) throw new Error('Worker was replaced during kill.');
    member.killed = true;
    member.status = 'killed';
    member.activeTurnId = null;
    member.activity = null;
    member.activityKind = null;
    member.queuedMessages = [];
    delete (member as WorkerSettings).queuedImages;
    this.store.upsertMember(swarm.id, member, { immediate: true });
    this.store.appendWorkerEvent(swarm.id, member.name, {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind: 'system',
      summary: worktreeNote ? `Worker killed (${worktreeNote})` : 'Worker killed',
    });
    this.store.appendMessage(
      swarm.id,
      'coordinator',
      `Stopped worker @${member.name}.${worktreeNote ? ` (${worktreeNote})` : ''}`,
      'system',
    );
    this.notifyWaiters('all_idle', swarm.id);
    return { killed: true, worktreeNote };
  }

  private async removeMemberWorktree(swarm: SwarmMeta, member: SwarmMember, force: boolean) {
    return removeWorkerWorktreeAsync(swarm.workspaceDir, member.worktreePath, member.branchName, force, {
      dataDir: this.dataDir, worktreeRoot: this.revalidateWorktreeRoot(swarm),
      protectedPaths: this.collectProtectedPaths(member),
    });
  }

  private deferRemoval(swarm: SwarmMeta, member: SwarmMember, force: boolean) {
    const path = member.worktreePath;
    const worktreeRoot = swarm.worktreeRoot;
    if (!path) return;
    // Replace the manager's snapshot-based timers with retries that can also
    // observe a respawn, changed directory identity or newly protected cwd.
    cancelDeferredCleanup(path);
    const branch = member.branchName;
    const afterKill = this.stopping.has(member) || member.killed;
    const lastActivity = member.lastActivityAt;
    const status = member.status;
    const identity = () => {
      try {
        const st = lstatSync(path, { bigint: true });
        return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
      } catch { return undefined; }
    };
    const initial = identity();
    if (!initial) return;
    const current = () => swarm.worktreeRoot === worktreeRoot && swarm.members[member.name] === member &&
      member.worktreePath === path && member.branchName === branch;
    for (const delay of [5000, 20000]) {
      this.scheduleRemoval(delay, async () => {
        if (!current() || member.killed !== afterKill || this.removing.has(member) || this.stopping.has(member) ||
            (!afterKill && (member.lastActivityAt !== lastActivity || member.status !== status)) ||
            initial !== identity()) return;
        this.removing.add(member);
        try {
          const res = await this.removeMemberWorktree(swarm, member, force);
          if (res.deferred) cancelDeferredCleanup(path);
          if (res.removed && current()) {
            member.worktreePath = member.branchName = null;
            this.store.upsertMember(swarm.id, member, { immediate: true });
          }
        } catch {
          // Keep the references for explicit cleanup.
        } finally {
          this.removing.delete(member);
        }
      });
    }
  }

  async killWorkersBatch(params: {
    swarmId?: string; workers: string[]; removeWorktree?: boolean; forceDeleteBranch?: boolean;
  }) {
    const swarm = this.requireSwarm(params.swarmId);
    const targets = [...new Set(params.workers.map(name => this.requireMember(swarm.id, name)))];
    return this.killTargets(swarm, targets, params, false);
  }

  private async killTargets(swarm: SwarmMeta, targets: SwarmMember[],
    params: { removeWorktree?: boolean; forceDeleteBranch?: boolean }, standbyOnly: boolean) {
    const killed: string[] = [];
    const errors: string[] = [];
    for (const member of targets) {
      if (member.killed || swarm.members[member.name] !== member || (standbyOnly && member.status !== 'waiting')) continue;
      try {
        await this.killWorker({ ...params, swarmId: swarm.id, worker: member.name });
        killed.push(member.name);
      } catch (err) {
        errors.push(`@${member.name}: ${(err as Error).message}`);
      }
    }
    return { killed, errors };
  }

  async killStandbyWorkers(params: {
    swarmId?: string; excludeGroups?: string[]; excludeWorkers?: string[]; onlyGroups?: string[];
    removeWorktree?: boolean; forceDeleteBranch?: boolean;
  } = {}) {
    if (params.onlyGroups?.length === 0) throw new Error('only_groups cannot be empty');
    const swarm = this.requireSwarm(params.swarmId);
    const excludedWorkers = new Set(params.excludeWorkers?.map(name => name.toLowerCase()));
    const excludedGroups = new Set(params.excludeGroups?.map(group => group.toLowerCase()));
    const onlyGroups = params.onlyGroups && new Set(params.onlyGroups.map(group => group.toLowerCase()));
    const workers = Object.values(swarm.members).filter(m => !m.killed && m.status === 'waiting' &&
      !excludedWorkers.has(m.name.toLowerCase()) && !excludedGroups.has((m.group ?? '').toLowerCase()) &&
      (!onlyGroups || onlyGroups.has((m.group ?? '').toLowerCase())));
    return this.killTargets(swarm, workers, params, true);
  }

  private preserveWorktree(swarm: SwarmWithRetiredPaths, member: SwarmMember): void {
    if (member.worktreePath) {
      cancelDeferredCleanup(member.worktreePath);
      const retired = swarm.retiredWorktreePaths ??= [];
      if (!retired.includes(member.worktreePath)) retired.push(member.worktreePath);
    }
    this.store.appendMessage(swarm.id, 'system',
      `Preserved previous worktree for @${member.name} (${member.worktreePath ?? 'no directory'}, branch ${member.branchName ?? 'unknown'}). Review before manual cleanup.`,
      'system');
  }

  private collectProtectedPaths(target?: SwarmMember, disk = this.store.readAllReferencedPathsFromDisk()) {
    const paths = new Set(disk.workspaceDirs);
    // Individual cleanup must not delete a directory that contains another
    // swarm's root. During prune, the manager protects scan roots separately.
    if (target) for (const root of disk.worktreeRoots) paths.add(root);
    for (const path of disk.paths) if (path !== target?.worktreePath) paths.add(path);
    for (const { id } of this.store.listSwarms()) {
      const swarm: SwarmWithRetiredPaths = this.requireSwarm(id);
      paths.add(swarm.workspaceDir);
      if (target && swarm.worktreeRoot) paths.add(swarm.worktreeRoot);
      for (const path of swarm.retiredWorktreePaths ?? []) paths.add(path);
      for (const member of Object.values(swarm.members)) {
        if (member !== target && member.worktreePath) paths.add(member.worktreePath);
        if (!member.killed && (member !== target || member.cwd !== target.worktreePath)) paths.add(member.cwd);
      }
    }
    return paths;
  }

  pruneWorktrees(params: { swarmId?: string; forceDeleteBranches?: boolean; dryRun?: boolean } = {}): WorktreePruneResult {
    const diskRefs = this.store.readAllReferencedPathsFromDisk();
    const abort = (reason: string): WorktreePruneResult => ({
      removedCount: 0, freedBytes: 0, stillLocked: [], prunedGitWorktrees: false,
      ...(params.dryRun ? { dryRun: true, candidates: [] } : {}),
      summary: 'Prune aborted: ' + reason,
    });
    if (this.store.hasLoadErrors() || !diskRefs.ok) {
      return abort('unreadable or incomplete swarm state on disk. ' +
        [...this.store.getLoadErrors(), ...diskRefs.errors].join(' '));
    }
    if (params.swarmId) this.requireSwarm(params.swarmId);
    const activeWorktreePaths = new Set(diskRefs.paths);
    const workspaceDirs = new Set(diskRefs.workspaceDirs);
    const worktreeRoots = new Set([join(this.dataDir, 'worktrees')]);
    const swarms: SwarmWithRetiredPaths[] = this.store.listSwarms(undefined, undefined, { compact: true })
      .map(({ id }) => this.requireSwarm(id));
    // Validate all configured roots before scanning even the default bucket.
    // Another server may have created a swarm or changed its root since startup.
    const unchecked = new Set(diskRefs.worktreeRoots);
    const validated = new Set<string>();
    try {
      for (const owner of [...swarms, ...diskRefs.worktreeRootOwners]) {
        if (owner.worktreeRoot == null) continue;
        const key = JSON.stringify([owner.workspaceDir, owner.worktreeRoot]);
        if (validated.has(key)) continue;
        const root = this.revalidateWorktreeRoot(owner);
        if (!root) throw new Error('Missing worktree root.');
        worktreeRoots.add(root);
        unchecked.delete(owner.worktreeRoot);
        validated.add(key);
      }
      if (unchecked.size) throw new Error('Cannot identify the workspace for a persisted worktree root.');
    } catch (err) {
      return abort('invalid worktree root. ' + (err as Error).message);
    }
    for (const swarm of swarms) {
      workspaceDirs.add(swarm.workspaceDir);
      for (const path of swarm.retiredWorktreePaths ?? []) activeWorktreePaths.add(path);
      for (const member of Object.values(swarm.members)) {
        if (member.worktreePath) activeWorktreePaths.add(member.worktreePath);
      }
    }
    return pruneWorktrees({
      dataDir: this.dataDir, worktreeRoots, workspaceDirs: [...workspaceDirs], activeWorktreePaths,
      protectedPaths: this.collectProtectedPaths(undefined, diskRefs),
      swarmId: params.swarmId, dryRun: params.dryRun, forceDeleteBranches: params.forceDeleteBranches,
    });
  }

  async pruneWorktreesAsync(params: { swarmId?: string; forceDeleteBranches?: boolean; dryRun?: boolean } = {}): Promise<WorktreePruneResult> {
    const abort = (reason: string): WorktreePruneResult => ({
      removedCount: 0, freedBytes: 0, stillLocked: [], prunedGitWorktrees: false,
      ...(params.dryRun ? { dryRun: true, candidates: [] } : {}),
      summary: 'Prune aborted: ' + reason,
    });
    const preRefs = this.store.readAllReferencedPathsFromDisk();
    if (this.store.hasLoadErrors() || !preRefs.ok) {
      return abort('unreadable or incomplete swarm state on disk. ' +
        [...this.store.getLoadErrors(), ...preRefs.errors].join(' '));
    }
    if (params.swarmId) this.requireSwarm(params.swarmId);
    const preSwarms: SwarmWithRetiredPaths[] = this.store.listSwarms(undefined, undefined, { compact: true })
      .map(({ id }) => this.requireSwarm(id));
    const validatedByKey = new Map<string, string>();
    const uncheckedPre = new Set(preRefs.worktreeRoots);
    const lockWorkspaces = new Set<string>(preRefs.workspaceDirs);
    for (const s of preSwarms) lockWorkspaces.add(s.workspaceDir);
    try {
      for (const owner of [...preSwarms, ...preRefs.worktreeRootOwners]) {
        if (owner.worktreeRoot == null) continue;
        const key = JSON.stringify([owner.workspaceDir, owner.worktreeRoot]);
        if (validatedByKey.has(key)) continue;
        const root = await this.revalidateWorktreeRootAsync(owner);
        if (!root) throw new Error('Missing worktree root.');
        validatedByKey.set(key, root);
        uncheckedPre.delete(owner.worktreeRoot);
      }
      if (uncheckedPre.size) throw new Error('Cannot identify the workspace for a persisted worktree root.');
    } catch (err) {
      return abort('invalid worktree root. ' + (err as Error).message);
    }

    // Acquire repo write locks BEFORE snapshotting active worktree paths so a concurrent
    // spawnWorkers / createWorkerWorktreeAsync cannot create an unreferenced checkout mid-flight.
    return withRepoWriteLocks(lockWorkspaces, async () => {
      const diskRefs = this.store.readAllReferencedPathsFromDisk();
      if (this.store.hasLoadErrors() || !diskRefs.ok) {
        return abort('unreadable or incomplete swarm state on disk. ' +
          [...this.store.getLoadErrors(), ...diskRefs.errors].join(' '));
      }
      if (params.swarmId) this.requireSwarm(params.swarmId);
      const swarms: SwarmWithRetiredPaths[] = this.store.listSwarms(undefined, undefined, { compact: true })
        .map(({ id }) => this.requireSwarm(id));
      const worktreeRoots = new Set([join(this.dataDir, 'worktrees')]);
      const unchecked = new Set(diskRefs.worktreeRoots);
      for (const owner of [...swarms, ...diskRefs.worktreeRootOwners]) {
        if (owner.worktreeRoot == null) continue;
        const key = JSON.stringify([owner.workspaceDir, owner.worktreeRoot]);
        const cached = validatedByKey.get(key);
        if (!cached) {
          return abort('swarm worktree roots changed during prune preparation; retry.');
        }
        worktreeRoots.add(cached);
        unchecked.delete(owner.worktreeRoot);
      }
      if (unchecked.size) {
        return abort('invalid worktree root. Cannot identify the workspace for a persisted worktree root.');
      }
      const activeWorktreePaths = new Set(diskRefs.paths);
      const workspaceDirs = new Set(diskRefs.workspaceDirs);
      for (const swarm of swarms) {
        workspaceDirs.add(swarm.workspaceDir);
        for (const path of swarm.retiredWorktreePaths ?? []) activeWorktreePaths.add(path);
        for (const member of Object.values(swarm.members)) {
          if (member.worktreePath) activeWorktreePaths.add(member.worktreePath);
        }
      }
      return pruneWorktreesAsync(
        {
          dataDir: this.dataDir, worktreeRoots, workspaceDirs: [...workspaceDirs], activeWorktreePaths,
          protectedPaths: this.collectProtectedPaths(undefined, diskRefs),
          swarmId: params.swarmId, dryRun: params.dryRun, forceDeleteBranches: params.forceDeleteBranches,
        },
        { alreadyLocked: true },
      );
    });
  }

  resetWorktreeToHead(params: { swarmId?: string; worker: string; force?: boolean }) {
    const swarm = this.requireSwarm(params.swarmId);
    const m = this.requireMember(swarm.id, params.worker);
    if (m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval' ||
        this.stopping.has(m) || this.removing.has(m) || this.activeVerifiers.has(`${swarm.id}:${m.name}`)) {
      throw new Error(`@${m.name} is busy. Wait or interrupt before resetting.`);
    }
    if (!m.worktreePath || !m.branchName) throw new Error(`@${m.name} has no isolated worktree.`);
    const result = resetWorktreeToHead({
      dataDir: this.dataDir,
      worktreeRoot: this.revalidateWorktreeRoot(swarm),
      workspaceDir: swarm.workspaceDir, worktreePath: m.worktreePath, branchName: m.branchName,
      baseBranch: m.baseBranch, shareDeps: m.shareDeps, sharePaths: m.sharePaths ?? swarm.sharePaths, force: params.force,
    });
    this.store.appendMessage(swarm.id, 'system', `@${m.name}: ${result.summary}`, 'system');
    return result;
  }

  async resetWorktreeToHeadAsync(params: { swarmId?: string; worker: string; force?: boolean }) {
    const swarm = this.requireSwarm(params.swarmId);
    const m = this.requireMember(swarm.id, params.worker);
    const targetPath = m.worktreePath;
    const targetBranch = m.branchName;
    const assertResettable = () => {
      if (swarm.members[m.name] !== m || m.worktreePath !== targetPath || m.branchName !== targetBranch) {
        throw new Error(`@${m.name} changed during reset; reset cancelled.`);
      }
      if (m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval' ||
          this.stopping.has(m) || this.activeVerifiers.has(`${swarm.id}:${m.name}`)) {
        throw new Error(`@${m.name} is busy. Wait or interrupt before resetting.`);
      }
    };
    if (this.removing.has(m)) throw new Error(`@${m.name} is busy. Wait or interrupt before resetting.`);
    assertResettable();
    if (!targetPath || !targetBranch) throw new Error(`@${m.name} has no isolated worktree.`);
    this.removing.add(m);
    try {
      const worktreeRoot = await this.revalidateWorktreeRootAsync(swarm);
      assertResettable();
      const result = await resetWorktreeToHeadAsync({
        dataDir: this.dataDir,
        worktreeRoot,
        workspaceDir: swarm.workspaceDir, worktreePath: targetPath, branchName: targetBranch,
        baseBranch: m.baseBranch, shareDeps: m.shareDeps, sharePaths: m.sharePaths ?? swarm.sharePaths, force: params.force,
      });
      this.store.appendMessage(swarm.id, 'system', `@${m.name}: ${result.summary}`, 'system');
      return result;
    } finally {
      this.removing.delete(m);
    }
  }

  private isCurrentThread(member: SwarmMember | null, threadId: string, turnId: unknown): member is SwarmMember {
    return !!member && !member.killed && !this.stopping.has(member) && member.threadId === threadId &&
      (turnId == null || member.activeTurnId == null || turnId === member.activeTurnId);
  }

  private respondApproval(runtime: WorkerRuntime, rpcId: string | number, payload: Record<string, unknown>): void {
    if (runtime === 'claude') {
      this.claude.respondToServerRequest(rpcId, payload);
    } else {
      this.codex.respondToServerRequest(rpcId, payload);
    }
  }

  resolveApproval(params: {
    swarmId?: string;
    approvalId: string;
    decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel';
    answerText?: string;
  }): { resolved: boolean; approval: PendingApproval } {
    const appr = this.pendingApprovals.get(params.approvalId);
    if (!appr) {
      throw new Error(`No pending approval found with id "${params.approvalId}".`);
    }
    const located = this.threadIndex.get(appr.threadId);
    if (params.swarmId !== undefined && params.swarmId !== located?.swarmId) {
      throw new Error(`Approval ${params.approvalId} does not belong to swarm ${params.swarmId}`);
    }
    this.pendingApprovals.delete(params.approvalId);
    const member = located ? this.store.getMember(located.swarmId, located.workerName) : null;
    const apprRuntime: WorkerRuntime = appr.runtime ?? normalizeRuntime(member?.runtime);
    if (!located || !this.isCurrentThread(member, appr.threadId, appr.turnId || undefined)) {
      this.respondApproval(apprRuntime, appr.rpcId, { decision: 'decline' });
      this.store.bumpRevision();
      return { resolved: false, approval: appr };
    }

    if (appr.kind === 'user_input') {
      const questions = Array.isArray(appr.detail.questions)
        ? (appr.detail.questions as Array<{ id?: string }>)
        : [];
      const answers: Record<string, { answers: string[] }> = {};
      const val = params.answerText ?? (params.decision === 'accept' ? 'Approved' : 'Declined');
      for (const q of questions) {
        if (q.id) answers[q.id] = { answers: [val] };
      }
      this.respondApproval(apprRuntime, appr.rpcId, { answers });
    } else if (appr.kind === 'permissions') {
      this.respondApproval(apprRuntime, appr.rpcId, {
        decision: params.decision,
        permissions: params.decision === 'accept' || params.decision === 'acceptForSession' ? appr.detail.permissions ?? {} : {},
        scope: params.decision === 'acceptForSession' ? 'session' : 'turn',
      });
    } else {
      this.respondApproval(apprRuntime, appr.rpcId, { decision: params.decision });
    }

    member.status = 'working';
    member.activity = `Approval ${params.decision}: resuming...`;
    this.store.upsertMember(located.swarmId, member);
    this.store.appendWorkerEvent(located.swarmId, member.name, {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind: 'approval',
      summary: `Approval resolved: ${params.decision} (${appr.summary})`,
    });

    this.store.bumpRevision();
    return { resolved: true, approval: appr };
  }

  getWorkerDiff(params: { swarmId?: string; worker: string }): WorktreeDiffResult {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    return getWorktreeDiff(swarm.workspaceDir, member.worktreePath ?? member.cwd, member.branchName, member.baseBranch, { ownedFiles: member.ownedFiles });
  }

  async getWorkerDiffAsync(params: { swarmId?: string; worker: string; bypassCache?: boolean; statOnly?: boolean; maxDiffChars?: number }): Promise<WorktreeDiffResult> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    return getWorktreeDiffAsync(
      swarm.workspaceDir,
      member.worktreePath ?? member.cwd,
      member.branchName,
      Boolean(params.bypassCache),
      member.baseBranch,
      { ownedFiles: member.ownedFiles, statOnly: params.statOnly, maxDiffChars: params.maxDiffChars },
    );
  }

  syncWorktree(params: {
    swarmId?: string; worker: string; mode?: 'merge' | 'rebase'; preserveUncommitted?: boolean;
  }): WorktreeSyncResult {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (!member.worktreePath || !member.branchName) {
      throw new Error(`Worker "@${member.name}" is not using an isolated git worktree.`);
    }
    const res = syncWorkerWorktree({
      workspaceDir: swarm.workspaceDir,
      worktreePath: member.worktreePath,
      branchName: member.branchName,
      workerName: member.name,
      mode: params.mode ?? 'merge',
      baseBranch: member.baseBranch,
      preserveUncommitted: params.preserveUncommitted,
    });
    this.store.appendWorkerEvent(swarm.id, member.name, {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind: 'system',
      summary: res.ok ? `Synced worktree with ${res.baseBranch} (${res.mode})` : `Worktree sync failed: ${res.summary}`,
    });
    this.store.appendMessage(
      swarm.id,
      'coordinator',
      res.ok
        ? `Synced @${member.name}'s worktree (\`${member.branchName}\`) with latest \`${res.baseBranch}\` (${res.mode}).`
        : `Failed syncing @${member.name}'s worktree with \`${res.baseBranch}\`: ${res.summary}`,
      'system',
    );
    return res;
  }

  async syncWorktreeAsync(params: {
    swarmId?: string; worker: string; mode?: 'merge' | 'rebase'; preserveUncommitted?: boolean;
  }): Promise<WorktreeSyncResult> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (this.stopping.has(member) || this.removing.has(member)) {
      throw new Error(`@${member.name} is being cleaned up or reset.`);
    }
    if (!member.worktreePath || !member.branchName) {
      throw new Error(`Worker "@${member.name}" is not using an isolated git worktree.`);
    }
    const res = await syncWorkerWorktreeAsync({
      workspaceDir: swarm.workspaceDir,
      worktreePath: member.worktreePath,
      branchName: member.branchName,
      workerName: member.name,
      mode: params.mode ?? 'merge',
      baseBranch: member.baseBranch,
      preserveUncommitted: params.preserveUncommitted,
    });
    this.store.appendWorkerEvent(swarm.id, member.name, {
      id: randomUUID(),
      time: new Date().toISOString(),
      kind: 'system',
      summary: res.ok ? `Synced worktree with ${res.baseBranch} (${res.mode})` : `Worktree sync failed: ${res.summary}`,
    });
    this.store.appendMessage(
      swarm.id,
      'coordinator',
      res.ok
        ? `Synced @${member.name}'s worktree (\`${member.branchName}\`) with latest \`${res.baseBranch}\` (${res.mode}).`
        : `Failed syncing @${member.name}'s worktree with \`${res.baseBranch}\`: ${res.summary}`,
      'system',
    );
    return res;
  }

  syncFromWorker(params: {
    swarmId?: string; worker: string; fromWorker: string; files?: string[]; force?: boolean;
  }): WorktreeSyncFromWorkerResult {
    const swarm = this.requireSwarm(params.swarmId);
    const target = this.requireMember(swarm.id, params.worker);
    const source = this.requireMember(swarm.id, params.fromWorker);
    if (target === source) throw new Error('Source and target must be different workers.');
    const checkout = (m: SwarmMember) => {
      if (this.stopping.has(m) || this.removing.has(m)) throw new Error(`@${m.name} is being cleaned up.`);
      if (m.workspaceMode !== 'worktree' || !m.worktreePath || !m.branchName ||
          m.branchName === 'main' || !relative(swarm.workspaceDir, m.worktreePath)) {
        throw new Error(`@${m.name} must have an isolated worker worktree and branch.`);
      }
      return { path: m.worktreePath, branch: m.branchName };
    };
    const to = checkout(target);
    const from = checkout(source);
    if (to.branch === from.branch || !relative(to.path, from.path)) throw new Error('Workers must use distinct worktrees.');
    const result = syncWorktreeFromWorker({
      workspaceDir: swarm.workspaceDir,
      targetWorkerName: target.name, targetWorktreePath: to.path, targetBranchName: to.branch,
      sourceWorkerName: source.name, sourceWorktreePath: from.path, sourceBranchName: from.branch,
      files: params.files, force: params.force,
    });
    if (result.ok) invalidateWorktreeDiffCache(to.path);
    this.store.appendMessage(swarm.id, 'system', `Sync @${source.name} to @${target.name}: ${result.summary}`, 'system');
    return result;
  }

  async syncFromWorkerAsync(params: {
    swarmId?: string; worker: string; fromWorker: string; files?: string[]; force?: boolean;
  }): Promise<WorktreeSyncFromWorkerResult> {
    const swarm = this.requireSwarm(params.swarmId);
    const target = this.requireMember(swarm.id, params.worker);
    const source = this.requireMember(swarm.id, params.fromWorker);
    if (target === source) throw new Error('Source and target must be different workers.');
    const checkout = (m: SwarmMember) => {
      if (this.stopping.has(m) || this.removing.has(m)) throw new Error(`@${m.name} is being cleaned up.`);
      if (m.workspaceMode !== 'worktree' || !m.worktreePath || !m.branchName ||
          m.branchName === 'main' || !relative(swarm.workspaceDir, m.worktreePath)) {
        throw new Error(`@${m.name} must have an isolated worker worktree and branch.`);
      }
      return { path: m.worktreePath, branch: m.branchName };
    };
    const to = checkout(target);
    const from = checkout(source);
    if (to.branch === from.branch || !relative(to.path, from.path)) throw new Error('Workers must use distinct worktrees.');
    const result = await syncWorktreeFromWorkerAsync({
      workspaceDir: swarm.workspaceDir,
      targetWorkerName: target.name, targetWorktreePath: to.path, targetBranchName: to.branch,
      sourceWorkerName: source.name, sourceWorktreePath: from.path, sourceBranchName: from.branch,
      files: params.files, force: params.force,
    });
    this.store.appendMessage(swarm.id, 'system', `Sync @${source.name} to @${target.name}: ${result.summary}`, 'system');
    return result;
  }

  mergeManyWorktrees(params: { swarmId?: string; workers: string[]; squash?: boolean; dryRun?: boolean; force?: boolean }) {
    const swarm = this.requireSwarm(params.swarmId);
    const items = params.workers.map(worker => {
      const m = this.requireMember(swarm.id, worker);
      if (!m.branchName) throw new Error(`@${worker} has no worktree branch.`);
      return { workerName: m.name, worktreePath: m.worktreePath, branchName: m.branchName,
        ownedFiles: m.ownedFiles, ownershipMode: m.ownershipMode };
    });
    const result = mergeManyWorktrees({ ...params, workspaceDir: swarm.workspaceDir, items });
    if (!params.dryRun) this.store.appendMessage(swarm.id, 'system', result.summary, 'system');
    return result;
  }

  async mergeManyWorktreesAsync(params: { swarmId?: string; workers: string[]; squash?: boolean; dryRun?: boolean; force?: boolean }) {
    const swarm = this.requireSwarm(params.swarmId);
    const items = params.workers.map(worker => {
      const m = this.requireMember(swarm.id, worker);
      if (!m.branchName) throw new Error(`@${worker} has no worktree branch.`);
      return { workerName: m.name, worktreePath: m.worktreePath, branchName: m.branchName,
        ownedFiles: m.ownedFiles, ownershipMode: m.ownershipMode };
    });
    const result = await mergeManyWorktreesAsync({ ...params, workspaceDir: swarm.workspaceDir, items });
    if (!params.dryRun) this.store.appendMessage(swarm.id, 'system', result.summary, 'system');
    return result;
  }

  mergeWorktree(params: { swarmId?: string; worker: string; squash?: boolean; force?: boolean }, teamOnly = false): WorktreeMergeResult & { outOfScopeFiles?: string[] } {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (!member.worktreePath || !member.branchName) {
      throw new Error(`Worker "@${member.name}" is not using an isolated git worktree.`);
    }
    const outOfScopeFiles = member.ownedFiles?.length
      ? getWorktreeDiff(swarm.workspaceDir, member.worktreePath, member.branchName, member.baseBranch,
          { ownedFiles: member.ownedFiles, statOnly: true }).outOfScopeFiles ?? [] : [];
    if (outOfScopeFiles.length && member.ownershipMode === 'block' && !params.force) {
      return {
        ok: false, mergedBranch: member.branchName, autoCommitted: false, outOfScopeFiles,
        baseBranch: member.baseBranch ?? isGitRepoWithHead(swarm.workspaceDir).branch ?? 'HEAD',
        summary: 'Out-of-scope edits blocked for @' + member.name + ': ' + outOfScopeFiles.join(', '),
      };
    }
    const res = member.baseBranch && (teamOnly || member.baseBranch !== isGitRepoWithHead(swarm.workspaceDir).branch)
      ? mergeBranchIntoTarget({
          workspaceDir: swarm.workspaceDir, dataDir: this.store.dataDir,
          sourceWorktreePath: member.worktreePath, sourceBranch: member.branchName,
          targetBranch: member.baseBranch, workerName: member.name, squash: params.squash,
        })
      : mergeWorkerWorktree({
          workspaceDir: swarm.workspaceDir, worktreePath: member.worktreePath,
          branchName: member.branchName, workerName: member.name, squash: params.squash,
        });
    this.store.appendMessage(
      swarm.id,
      'coordinator',
      res.ok
        ? `Merged worktree branch \`${member.branchName}\` from @${member.name}: ${res.summary}`
        : `Worktree merge from @${member.name} failed: ${res.summary}`,
      'system',
    );
    return { ...res, outOfScopeFiles };
  }

  async mergeWorktreeAsync(params: { swarmId?: string; worker: string; squash?: boolean; force?: boolean }, teamOnly = false): Promise<WorktreeMergeResult & { outOfScopeFiles?: string[] }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    if (this.stopping.has(member) || this.removing.has(member)) {
      throw new Error(`@${member.name} is being cleaned up or reset.`);
    }
    const targetPath = member.worktreePath;
    const targetBranch = member.branchName;
    if (!targetPath || !targetBranch) {
      throw new Error(`Worker "@${member.name}" is not using an isolated git worktree.`);
    }
    const outOfScopeFiles = member.ownedFiles?.length
      ? (await getWorktreeDiffAsync(swarm.workspaceDir, targetPath, targetBranch, true, member.baseBranch,
          { ownedFiles: member.ownedFiles, statOnly: true })).outOfScopeFiles ?? [] : [];
    const repoInfo = await isGitRepoWithHeadAsync(swarm.workspaceDir);
    if (swarm.members[member.name] !== member || member.worktreePath !== targetPath || member.branchName !== targetBranch ||
        this.stopping.has(member) || this.removing.has(member)) {
      throw new Error(`@${member.name} changed during merge preparation; merge cancelled.`);
    }
    if (outOfScopeFiles.length && member.ownershipMode === 'block' && !params.force) {
      return {
        ok: false, mergedBranch: targetBranch, autoCommitted: false, outOfScopeFiles,
        baseBranch: member.baseBranch ?? repoInfo.branch ?? 'HEAD',
        summary: 'Out-of-scope edits blocked for @' + member.name + ': ' + outOfScopeFiles.join(', '),
      };
    }
    const res = member.baseBranch && (teamOnly || member.baseBranch !== repoInfo.branch)
      ? await mergeBranchIntoTargetAsync({
          workspaceDir: swarm.workspaceDir, dataDir: this.store.dataDir,
          sourceWorktreePath: targetPath, sourceBranch: targetBranch,
          targetBranch: member.baseBranch, workerName: member.name, squash: params.squash,
        })
      : await mergeWorkerWorktreeAsync({
          workspaceDir: swarm.workspaceDir, worktreePath: targetPath,
          branchName: targetBranch, workerName: member.name, squash: params.squash,
        });
    this.store.appendMessage(
      swarm.id,
      'coordinator',
      res.ok
        ? `Merged worktree branch \`${member.branchName}\` from @${member.name}: ${res.summary}`
        : `Worktree merge from @${member.name} failed: ${res.summary}`,
      'system',
    );
    return { ...res, outOfScopeFiles };
  }

  mergeTeamBranch(params: { swarmId?: string; team: string; squash?: boolean; removeBranch?: boolean }): WorktreeMergeResult {
    const swarm = this.requireSwarm(params.swarmId);
    const team = swarm.groups[normalizeGroupId(params.team)];
    if (!team?.integrationBranch || team.mergeStrategy !== 'team_branch') {
      throw new Error(`Team #${params.team} has no integration branch.`);
    }
    const targetBranch = isGitRepoWithHead(swarm.workspaceDir).branch;
    if (!targetBranch || targetBranch === 'HEAD') throw new Error('Check out a workspace branch before merging a team.');
    // Omit the source checkout so the merge cannot checkpoint user files.
    const result = mergeBranchIntoTarget({
      workspaceDir: swarm.workspaceDir, dataDir: this.store.dataDir,
      sourceBranch: team.integrationBranch, targetBranch, workerName: team.id, squash: params.squash,
    });
    if (result.ok && params.removeBranch && !params.squash) {
      const removal = removeTeamIntegrationBranch(swarm.workspaceDir, team.integrationBranch);
      if (removal.removed) this.store.upsertGroup(swarm.id, { id: team.id, integrationBranch: null });
      result.summary += ' ' + removal.note;
    }
    this.store.appendMessage(swarm.id, 'coordinator', result.summary, 'system', { channel: 'leads' });
    return result;
  }

  async mergeTeamBranchAsync(params: { swarmId?: string; team: string; squash?: boolean; removeBranch?: boolean }): Promise<WorktreeMergeResult> {
    const swarm = this.requireSwarm(params.swarmId);
    const team = swarm.groups[normalizeGroupId(params.team)];
    if (!team?.integrationBranch || team.mergeStrategy !== 'team_branch') {
      throw new Error(`Team #${params.team} has no integration branch.`);
    }
    const targetBranch = (await isGitRepoWithHeadAsync(swarm.workspaceDir)).branch;
    if (!targetBranch || targetBranch === 'HEAD') throw new Error('Check out a workspace branch before merging a team.');
    const result = await mergeBranchIntoTargetAsync({
      workspaceDir: swarm.workspaceDir, dataDir: this.store.dataDir,
      sourceBranch: team.integrationBranch, targetBranch, workerName: team.id, squash: params.squash,
    });
    if (result.ok && params.removeBranch && !params.squash) {
      const removal = await removeTeamIntegrationBranchAsync(swarm.workspaceDir, team.integrationBranch);
      if (removal.removed) this.store.upsertGroup(swarm.id, { id: team.id, integrationBranch: null });
      result.summary += ' ' + removal.note;
    }
    this.store.appendMessage(swarm.id, 'coordinator', result.summary, 'system', { channel: 'leads' });
    return result;
  }

  async cleanupWorktree(params: { swarmId?: string; worker: string; forceDeleteBranch?: boolean }): Promise<{
    removed: boolean;
    deferred?: boolean;
    note: string;
  }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    const targetPath = member.worktreePath;
    const targetBranch = member.branchName;
    const current = () => swarm.members[member.name] === member &&
      member.worktreePath === targetPath && member.branchName === targetBranch;
    const assertIdle = () => {
      if (!current()) throw new Error('Worker or worktree changed during cleanup. Cleanup cancelled.');
      if (member.status === 'working' || member.status === 'starting' || member.status === 'needs_approval' ||
          this.activeVerifiers.has(`${swarm.id}:${member.name}`)) {
        throw new Error(`Cannot clean up worktree while worker @${member.name} is ${member.status}; interrupt or kill it first.`);
      }
      if (this.stopping.has(member) || this.removing.has(member)) throw new Error(`Cleanup already in progress for @${member.name}.`);
    };
    assertIdle();
    const adapter = this.getRuntimeAdapter(member.runtime);
    if (member.threadId && adapter.isConnected() && member.killed) {
      await adapter.unsubscribeThread?.(member.threadId).catch(() => {});
      assertIdle();
    }
    this.removing.add(member);
    try {
      const res = await this.removeMemberWorktree(swarm, member, Boolean(params.forceDeleteBranch));
      if (!current()) throw new Error('Worker or worktree changed during cleanup.');
      if (res.removed) {
        member.worktreePath = null;
        member.branchName = null;
        this.store.upsertMember(swarm.id, member, { immediate: true });
      } else if (res.deferred) {
        this.deferRemoval(swarm, member, Boolean(params.forceDeleteBranch));
      }
      return res;
    } finally {
      this.removing.delete(member);
    }
  }

  getWorkerDetail(params: { swarmId?: string; worker: string; eventLimit?: number }): {
    member: SwarmMember;
    events: WorkerEvent[];
    liveDraft: string;
    diff: WorktreeDiffResult | null;
    approvals: PendingApproval[];
  } {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    const events = this.store.getWorkerEvents(swarm.id, member.name, params.eventLimit ?? 120);
    const liveDraft = member.threadId ? this.liveAssistantBuffers.get(member.threadId) ?? '' : '';
    let diff: WorktreeDiffResult | null = null;
    try {
      diff = getWorktreeDiff(swarm.workspaceDir, member.worktreePath ?? member.cwd, member.branchName, member.baseBranch, { ownedFiles: member.ownedFiles });
    } catch {
      diff = null;
    }
    const approvals = Array.from(this.pendingApprovals.values()).filter(
      (a) => a.worker === member.name && a.threadId === member.threadId,
    );
    return { member, events, liveDraft, diff, approvals };
  }

  async getWorkerDetailAsync(params: { swarmId?: string; worker: string; eventLimit?: number; statOnlyDiff?: boolean }): Promise<{
    member: SwarmMember;
    events: WorkerEvent[];
    liveDraft: string;
    diff: WorktreeDiffResult | null;
    approvals: PendingApproval[];
  }> {
    const swarm = this.requireSwarm(params.swarmId);
    const member = this.requireMember(swarm.id, params.worker);
    const events = this.store.getWorkerEvents(swarm.id, member.name, params.eventLimit ?? 120);
    const liveDraft = member.threadId ? this.liveAssistantBuffers.get(member.threadId) ?? '' : '';
    let diff: WorktreeDiffResult | null = null;
    try {
      diff = await this.getWorkerDiffAsync({
        swarmId: swarm.id,
        worker: member.name,
        statOnly: params.statOnlyDiff,
      });
    } catch {
      diff = null;
    }
    const approvals = Array.from(this.pendingApprovals.values()).filter(
      (a) => a.worker === member.name && a.threadId === member.threadId,
    );
    return { member, events, liveDraft, diff, approvals };
  }

  getSnapshot(
    opts?:
      | string
      | null
      | {
          swarmId?: string | null;
          conversationId?: string | null;
          sinceSeq?: number;
          knownCount?: number;
          tail?: number;
          includeMemberStates?: boolean;
          includeOtherSwarms?: boolean;
          compactSwarms?: boolean;
          includeSwarmDetail?: boolean;
        },
  ): SwarmSnapshot {
    const options = typeof opts === 'string' ? { swarmId: opts } : opts ?? {};
    const { swarmId: reqSwarmId, conversationId: reqConvId = null, sinceSeq, knownCount, tail,
      includeMemberStates = false, includeOtherSwarms = true, compactSwarms = false,
      includeSwarmDetail = true } = options;
    // Resolve first. An unbound chat must never fall through to a different active swarm,
    // and fleet-only views (includeSwarmDetail: false) must not serialize activeSwarmId.
    const meta = !includeSwarmDetail ? null
      : reqSwarmId ? this.store.getSwarm(reqSwarmId)
      : reqConvId ? this.store.getSwarmByConversationId(reqConvId) : this.store.getSwarm();
    const threadIds = new Set(Object.values(meta?.members ?? {}).map(m => m.threadId).filter(Boolean));

    // Build cross-swarm approval counts & global approval list
    const approvalCounts = new Map<string, number>();
    const allApprovals: GlobalPendingApproval[] = [];
    const approvals: PendingApproval[] = [];
    for (const appr of this.pendingApprovals.values()) {
      const loc = this.threadIndex.get(appr.threadId);
      const isLocal = meta && threadIds.has(appr.threadId) && (!loc || loc.swarmId === meta.id);
      if (isLocal) approvals.push(appr);
      else if (!includeOtherSwarms) continue;
      const sw = isLocal ? meta : loc ? this.store.getSwarm(loc.swarmId) : null;
      const sId = sw?.id ?? '';
      if (sId) {
        approvalCounts.set(sId, (approvalCounts.get(sId) ?? 0) + 1);
      }
      allApprovals.push({
        ...appr,
        swarmId: sId,
        swarmTitle: sw?.title ?? 'Codex Swarm',
        conversationId: sw?.conversationId ?? null,
      });
    }

    const systemAttention = meta ? this.computeSystemAttention(meta.id) : [];
    let swarms: SwarmSnapshot['swarms'];
    if (!includeOtherSwarms) {
      const summary = meta && this.store.getSwarmSummary(meta.id, allApprovals.length, systemAttention.length,
        { compact: compactSwarms });
      swarms = summary ? [summary] : [];
    } else {
      const attentionCounts = new Map<string, number>();
      for (const s of this.store.listSwarms(approvalCounts, undefined, { compact: true })) {
        if (!s.archived) {
          const items = s.id === meta?.id ? systemAttention : this.computeSystemAttention(s.id);
          if (items.length > 0) attentionCounts.set(s.id, items.length);
        }
      }
      swarms = this.store.listSwarms(approvalCounts, attentionCounts, { compact: compactSwarms });
    }

    swarms = swarms.map(s => ({ ...s, activeLockCount: this.locks.countActive(s.id) }));
    const rev = includeOtherSwarms
      ? this.store.getRevision()
      : meta
        ? this.store.getSwarmRevision(meta.id)
        : this.store.getGlobalRevision();
    const projection = `${Number(includeOtherSwarms)}${Number(compactSwarms)}${Number(includeMemberStates)}${Number(includeSwarmDetail)}-${tail ?? 'all'}`;
    const etagBase = `r${rev}-c${reqConvId ?? 'global'}-p${projection}`;
    const storageStats = includeOtherSwarms ? this.store.getStorageStats() : undefined;
    const quota = this.quota.getSnapshot();

    const runtimeSnapshot = {
      codex: this.codex.getBinaryInfo(),
      codexConnected: this.codex.isConnected(),
      geminiConnected: this.gemini.isConnected(),
      claudeConnected: this.claude.isConnected(),
      runtimes: this.runtimeInfo(),
      models: [
        ...this.codex.getCachedModels(),
        ...this.gemini.getCachedModels(),
        ...this.claude.getCachedModels(),
      ].filter((m) => !m.hidden),
    };
    if (!meta) {
      return {
        etag: `${etagBase}-empty-a${allApprovals.length}`,
        conversationId: reqConvId,
        activeSwarmId: includeOtherSwarms ? this.store.getActiveSwarmId() : null,
        swarms,
        allApprovals,
        ...runtimeSnapshot,
        storageStats,
        quota,
        swarm: null,
      };
    }

    const allMessages = this.store.getAllMessages(meta.id);
    const totalMessages = allMessages.length;
    const head = totalMessages > 0 ? allMessages[totalMessages - 1].seq : 0;

    // Delta & tail slicing for O(delta) polling payloads
    let messages = allMessages;
    let delta: boolean | undefined;
    let messagesOffset: number | undefined;
    const useTail = tail !== undefined && tail > 0 && totalMessages > tail;
    if (
      sinceSeq !== undefined &&
      knownCount !== undefined &&
      knownCount >= 0 &&
      knownCount <= totalMessages &&
      (knownCount === 0 ? sinceSeq === 0 && !useTail : allMessages[knownCount - 1]?.seq === sinceSeq)
    ) {
      messages = allMessages.slice(knownCount);
      delta = true;
    } else if (useTail) {
      messagesOffset = totalMessages - tail;
      messages = allMessages.slice(messagesOffset);
    }
    // Deltas are a storage detail. Explicit replay callers receive independent full maps.
    const states = includeMemberStates && messages.length
      ? this.store.getReplayStates(meta.id, { sinceSeq: messages[0].seq, upToSeq: head }) : null;
    messages = messages.map(({ memberStates, memberStatesIsDelta, ...message }) =>
      states ? { ...message, memberStates: states[message.seq] ?? {} } : message);

    const members = Object.values(meta.members).map((m) => ({
      ...m,
      unread: Math.max(0, head - m.lastReadSeq),
    }));
    const edges = this.store.getCachedEdges(meta.id);

    return {
      etag: `${etagBase}-${meta.id}-${head}-${allApprovals.length}-${systemAttention.length}`,
      conversationId: reqConvId ?? meta.conversationId ?? null,
      activeSwarmId: meta.id,
      swarms,
      allApprovals,
      ...runtimeSnapshot,
      storageStats,
      quota,
      swarm: {
        id: meta.id,
        title: meta.title,
        workspaceDir: meta.workspaceDir,
        worktreeRoot: meta.worktreeRoot ?? null,
        hasReplayStates: totalMessages > 0,
        conversationId: meta.conversationId ?? null,
        conversationTitle: meta.conversationTitle ?? null,
        archived: Boolean(meta.archived),
        hierarchical: isSwarmHierarchical(meta),
        hierarchy: meta.hierarchy,
        budgetGuard: meta.budgetGuard ?? 'off',
        channels: this.store.getChannelSummaries(meta.id),
        contracts: this.store.listContracts(meta.id),
        locks: this.locks.list(meta.id),
        proposals: this.store.listProposals(meta.id),
        artifacts: this.store.listArtifacts(meta.id),
        head,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        groups: Object.values(meta.groups ?? {}),
        members,
        messages,
        ...(delta ? { delta: true } : {}),
        ...(messagesOffset !== undefined ? { messagesOffset } : {}),
        totalMessages,
        edges,
        approvals,
        systemAttention,
      },
    };
  }

  async waitForEvent(opts: WaitOptions): Promise<WaitResult> {
    const swarm = this.requireSwarm(opts.swarmId);
    const sinceSeq = opts.sinceSeq ?? this.store.getHeadSeq(swarm.id);
    const timeoutMs = Math.max(1, Math.min(opts.timeoutSeconds ?? 90, opts.maxTimeoutSeconds ?? 150)) * 1000;
    const targetSet = opts.workers && opts.workers.length > 0
      ? new Set(opts.workers.map((w) => w.toLowerCase()))
      : null;

    const messages = () => {
      if (!opts.leadsOnly) return { newMessages: this.store.getMessages(swarm.id, { sinceSeq, channel: opts.channel }) };
      const hidden = new Set<string>();
      let hiddenTeamPostCount = 0;
      const channel = opts.channel ? normalizeChannelId(opts.channel) ?? 'main' : undefined;
      const newMessages = this.store.getMessages(swarm.id, { sinceSeq }).filter(m => {
        const ch = m.channel ?? 'main';
        if (m.mentions.includes('coordinator') || m.all || (channel ? ch === channel : ROOT_CHANNELS.includes(ch))) return true;
        if (!ROOT_CHANNELS.includes(ch)) {
          hidden.add(ch);
          hiddenTeamPostCount++;
        }
        return false;
      });
      return { newMessages, hiddenTeamPostCount, hiddenTeamChannels: [...hidden] };
    };

    const buildResult = (reason: WaitResult['reason']): WaitResult => {
      const current = this.requireSwarm(swarm.id);
      let killedOmittedCount = 0;
      const threadIds = new Set(
        Object.values(current.members)
          .map((m) => m.threadId)
          .filter(Boolean),
      );
      const pendingApprovals = Array.from(this.pendingApprovals.values()).filter((a) =>
        threadIds.has(a.threadId),
      );
      const workers = Object.values(current.members)
        .filter((m) => !targetSet || targetSet.has(m.name.toLowerCase()))
        .filter(m => {
          if (opts.includeKilled || (!m.killed && m.status !== 'killed')) return true;
          killedOmittedCount++;
          return false;
        })
        .map((m) => ({
          name: m.name,
          model: m.model,
          effort: m.effort,
          status: m.status,
          paused: Boolean(m.paused),
          idleForSec: m.status === 'working' || m.status === 'starting'
            ? Math.max(0, Math.round((Date.now() - Date.parse(m.lastEventAt || m.updatedAt)) / 1000)) : null,
          activity: m.activity,
          error: m.error,
          errorKind: m.errorKind ?? null,
          branchName: m.branchName,
          steps: m.steps,
          contextUsed: m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0,
          contextMax: m.tokenUsage?.contextMax ?? null,
        }));
      return {
        reason,
        head: this.store.getHeadSeq(swarm.id),
        ...messages(),
        killedOmittedCount,
        pendingApprovals,
        systemAttention: this.computeSystemAttention(swarm.id),
        workers,
      };
    };

    const checkImmediate = (): WaitResult['reason'] | null => {
      const current = this.requireSwarm(swarm.id);
      const watched = (member: SwarmMember) => {
        if (!targetSet || targetSet.has(member.name)) return true;
        if (!opts.waitForAllIdle) return false;
        let parent = member.parent;
        const visited = new Set<string>();
        while (parent && parent !== 'coordinator' && !visited.has(parent)) {
          if (targetSet.has(parent)) return true;
          visited.add(parent);
          parent = current.members[parent]?.parent;
        }
        return false;
      };
      const relevantMembers = Object.values(current.members).filter(
        (m) => !m.killed && !isOverseerOrObserver(m) && watched(m),
      );
      const threadIds = new Set(relevantMembers.map((m) => m.threadId).filter(Boolean));
      const hasApproval = Array.from(this.pendingApprovals.values()).some((a) =>
        threadIds.has(a.threadId),
      );
      if (hasApproval) return 'approval_needed';

      const wakeOnUrgent = opts.wakeOnUrgent !== false;
      const { newMessages: newMsgs } = messages();
      const hasMention = newMsgs.some(
        (m) =>
          m.agent !== 'coordinator' &&
          (m.mentions.includes('coordinator') || m.all) &&
          (!targetSet || targetSet.has(m.agent.toLowerCase())),
      );
      if (hasMention && !opts.waitForAllIdle) return 'mention';
      if (wakeOnUrgent && opts.waitForAllIdle) {
        const hasUrgentMsg = newMsgs.some(
          (m) =>
            m.agent !== 'coordinator' &&
            (m.kind === 'question' || m.kind === 'proposal') &&
            (m.mentions.includes('coordinator') || m.all) &&
            (!targetSet || targetSet.has(m.agent.toLowerCase())),
        );
        if (hasUrgentMsg) return 'mention';
      }
      if ((!opts.waitForAllIdle || wakeOnUrgent) && !opts.channel && opts.sinceSeq === undefined &&
          this.store.listProposals(swarm.id, 'pending').some(p =>
            p.targetApprover === 'coordinator' && (!targetSet || targetSet.has(p.proposer)))) return 'mention';

      const activeMembers = relevantMembers.filter(
        (m) => m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval',
      );
      if (relevantMembers.length === 0) return 'no_active_workers';
      if (activeMembers.length === 0) return 'all_idle';
      return null;
    };

    if (opts.signal?.aborted || this.shuttingDown) return buildResult('timeout');
    const imm = checkImmediate();
    if (imm) return buildResult(imm);

    return new Promise<WaitResult>((resolveWait) => {
      let done = false;
      const finish = (reason: WaitResult['reason']) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.off('waitSignal', onSignal);
        this.off('shutdown', abort);
        opts.signal?.removeEventListener('abort', abort);
        resolveWait(buildResult(reason));
      };

      const abort = () => finish('timeout');
      const onSignal = (kind: WaitResult['reason'], id?: string, worker?: string) => {
        if (id && id !== swarm.id) return;
        if (worker && targetSet && !targetSet.has(worker) && !opts.waitForAllIdle) return;
        if (kind === 'worker_stalled') {
          finish('worker_stalled');
          return;
        }
        if (opts.waitForAllIdle) {
          const wakeOnUrgent = opts.wakeOnUrgent !== false;
          if (wakeOnUrgent && kind === 'worker_errored') {
            finish('worker_errored');
            return;
          }
          const cur = checkImmediate();
          if (
            cur === 'all_idle' ||
            cur === 'approval_needed' ||
            cur === 'no_active_workers' ||
            (wakeOnUrgent && cur === 'mention')
          ) {
            finish(cur);
          }
          return;
        }
        const cur = checkImmediate();
        if (cur) {
          finish(cur);
        } else if (kind === 'worker_completed' || kind === 'worker_errored') {
          finish(kind);
        }
      };

      const timer = setTimeout(() => finish('timeout'), timeoutMs);
      this.on('waitSignal', onSignal);
      this.once('shutdown', abort);
      opts.signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private notifyWaiters(reason: WaitResult['reason'], swarmId?: string, worker?: string): void {
    this.emit('waitSignal', reason, swarmId, worker);
  }

  private buildCatchupEnvelope(swarmId: string, member: WorkerSettings, triggerText: string, msgSeq: number,
    includeContracts = true): string {
    const sections: string[] = [];
    if (includeContracts) {
      const updates = contractUpdates(this.requireSwarm(swarmId), member);
      if (updates) sections.push(updates);
    }

    // Include concise digest of visible board posts missed between member.lastReadSeq and msgSeq
    const missed =
      msgSeq > member.lastReadSeq + 1
        ? this.store.getMessages(swarmId, {
            sinceSeq: member.lastReadSeq,
            upToSeq: msgSeq - 1,
            forMember: channelIdentity(member),
            limit: 12,
          })
        : [];
    if (missed.length > 0) {
      let budget = 2800;
      const lines: string[] = [];
      for (const m of missed) {
        if (m.kind === 'system' || m.kind === 'group_change') continue;
        const ch = m.channel && m.channel !== 'main' ? ` [#${m.channel}]` : '';
        const entry = `#${m.seq} [@${m.agent}${ch}]: ${m.text.slice(0, 320)}`;
        if (budget - entry.length < 0 && lines.length > 0) break;
        lines.push(entry);
        budget -= entry.length;
      }
      if (lines.length > 0) {
        sections.push(`Unread board context since #${member.lastReadSeq} (${lines.length} post(s)):\n${lines.join('\n')}`);
      }
    }

    if (sections.length === 0) return triggerText;
    return `${sections.join('\n\n')}\n\n${triggerText}`;
  }

  private async deliverMessageToWorker(
    swarmId: string,
    member: WorkerSettings,
    text: string,
    msgSeq: number,
    images: RuntimeImageInput[] = [],
    deliver: 'steer' | 'after_turn' = 'steer',
  ): Promise<'woken' | 'steered' | 'queued'> {
    const adapter = this.getRuntimeAdapter(member.runtime);
    const handingOff = member.threadId && this.handoffs.has(member.threadId);
    const deferred = member.paused || handingOff || member.status === 'starting' || member.status === 'needs_approval' ||
      (member.status === 'working' && (deliver === 'after_turn' || !member.threadId || !member.activeTurnId || !adapter.steerTurn));
    // Queued turns should see the latest pinned versions when they actually start.
    const payload = this.buildCatchupEnvelope(swarmId, member, text, msgSeq, !deferred);
    if (!deferred && member.status === 'working' && member.threadId && member.activeTurnId && adapter.steerTurn) {
      try {
        await adapter.steerTurn({
          threadId: member.threadId,
          expectedTurnId: member.activeTurnId,
          text: payload, images,
        });
        member.lastReadSeq = Math.max(member.lastReadSeq, msgSeq);
        this.store.appendWorkerEvent(swarmId, member.name, {
          id: randomUUID(),
          time: new Date().toISOString(),
          kind: 'system',
          summary: `Steered active turn with board post #${msgSeq}`,
          detail: payload.slice(0, 3000),
        });
        this.store.upsertMember(swarmId, member);
        return 'steered';
      } catch {
        // If completion raced the steer, start a new turn instead of stranding the message.
      }
    }

    if (member.paused || handingOff || member.status === 'working' || member.status === 'starting' || member.status === 'needs_approval') {
      member.queuedMessages.push(payload);
      if (images.length) (member.queuedImages ??= []).push(...images);
      member.lastReadSeq = Math.max(member.lastReadSeq, msgSeq);
      this.store.upsertMember(swarmId, member, { immediate: Boolean(member.paused) });
      return 'queued';
    }

    await this.startWorkerTurn(swarmId, member, payload, images);
    member.lastReadSeq = Math.max(member.lastReadSeq, msgSeq);
    this.store.upsertMember(swarmId, member);
    return 'woken';
  }

  private async resumeWorkerThread(swarmId: string, member: SwarmMember) {
    const adapter = this.getRuntimeAdapter(member.runtime);
    if (!adapter.resumeThread || !member.threadId) throw new Error(`Cannot resume @${member.name}.`);
    const options = {
      threadId: member.threadId, cwd: member.cwd, model: member.model, sandbox: member.sandbox,
      approvalPolicy: member.approvalMode === 'never' ? 'never' : 'on-request',
      approvalsReviewer: member.approvalMode === 'auto_review' ? 'auto_review' : 'user',
      developerInstructions: buildDeveloperInstructions(this.requireSwarm(swarmId), member, true),
      nodePath: (member as WorkerSettings).nodePath,
      workerBridge: this.workerBridge(swarmId, member),
      excludeTurns: true,
    } as const;
    await adapter.resumeThread(options);
  }

  private async startQueuedTurn(swarmId: string, member: WorkerSettings) {
    if (member.paused || !member.queuedMessages.length) return;
    const updates = contractUpdates(this.requireSwarm(swarmId), member);
    const messages = member.queuedMessages.splice(0);
    if (updates) messages[0] = updates + '\n\n' + messages[0];
    const images = member.queuedImages?.splice(0);
    try {
      await this.startWorkerTurn(swarmId, member, messages.join('\n\n---\n\n'), images);
    } catch (err) {
      if (!member.killed && this.store.getMember(swarmId, member.name) === member) {
        member.queuedMessages.unshift(...messages);
        if (images?.length) (member.queuedImages ??= []).unshift(...images);
        this.store.upsertMember(swarmId, member, { immediate: true });
      }
      throw err;
    }
    if (!member.killed && this.store.getMember(swarmId, member.name) === member) {
      this.store.upsertMember(swarmId, member, { immediate: true });
    }
  }

  private async startWorkerTurn(swarmId: string, member: SwarmMember, promptText: string, images?: RuntimeImageInput[]): Promise<void> {
    if (this.stopping.has(member) || this.removing.has(member) || member.killed ||
        this.activeVerifiers.has(`${swarmId}:${member.name}`) || this.store.getMember(swarmId, member.name) !== member) {
      throw new Error(`Worker @${member.name} is unavailable for a new turn.`);
    }
    const adapter = this.getRuntimeAdapter(member.runtime);
    if (!member.threadId) {
      throw new Error(`Worker "@${member.name}" has no threadId.`);
    }

    // Ensure thread is loaded in the current app-server instance (important across restarts)
    if (!this.threadIndex.has(member.threadId)) {
      this.threadIndex.set(member.threadId, { swarmId, workerName: member.name });
    }

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const memberRuntime: WorkerRuntime = normalizeRuntime(member.runtime);
    this.noteSwarmRuntimeActivity(memberRuntime, nowMs);
    member.status = 'working';
    member.error = null;
    member.errorKind = null;
    member.lastAssistantMessage = null;
    member.activity = 'Starting turn...';
    member.activityKind = 'system';
    member.lastActivityAt = now;
    member.lastEventAt = now;
    this.turnPostedFlag.set(member.threadId, false);
    this.liveAssistantBuffers.set(member.threadId, '');
    if (promptText.trim()) {
      this.pendingTurnPrompts.set(member.threadId, promptText.trim().slice(0, 2500));
    }
    this.store.upsertMember(swarmId, member);

    const turn = {
      threadId: member.threadId,
      text: promptText,
      images,
      effort: member.effort,
      model: member.model,
      serviceTier: member.serviceTier,
      cwd: member.cwd,
    };
    try {
      await adapter.ensureStarted();
      if (member.killed) return;
      const res = await adapter.startTurn(turn).catch(async (err: Error) => {
        if (!/not found|not loaded|unknown (?:(?:gemini|claude) )?thread/i.test(err.message)) throw err;
        await this.resumeWorkerThread(swarmId, member);
        return adapter.startTurn(turn);
      });
      if (member.killed || member.status !== 'working' || member.threadId !== turn.threadId) return;
      member.activeTurnId = res.turnId || member.activeTurnId;
      this.store.upsertMember(swarmId, member);
    } catch (err) {
      if (member.killed || member.threadId !== turn.threadId) return;
      this.locks.releaseAllForHolder(swarmId, member.name);
      const msg = (err as Error).message;
      member.status = 'errored';
      member.activeTurnId = null;
      member.activity = null;
      member.error = msg;
      member.errorKind = QUOTA_RE.test(msg) ? 'quota' : 'error';
      this.store.upsertMember(swarmId, member, { immediate: true });
      throw err;
    }
  }

  private async handleServerRequest(req: JsonRpcServerRequest): Promise<void> {
    const params = req.params;
    const threadId = String(params.threadId ?? '');
    const located = this.threadIndex.get(threadId);
    const member = located ? this.store.getMember(located.swarmId, located.workerName) : null;
    const stale = !this.isCurrentThread(member, threadId, params.turnId);
    if (!stale) member.lastEventAt = member.lastActivityAt = new Date().toISOString();

    // Handle worker dynamic tool calls (swarm_post / swarm_read / swarm_status / swarm_ask_coordinator)
    if (req.method === 'item/tool/call') {
      const toolName = String(params.tool ?? '');
      const args = (params.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {}) as Record<string, unknown>;

      if (!located || stale) {
        this.codex.respondToServerRequest(req.id, {
          success: false,
          contentItems: [{ type: 'inputText', text: `Unknown swarm thread: ${threadId}` }],
        });
        return;
      }

      try {
        const result = await this.executeWorkerTool(located.swarmId, located.workerName, toolName, args);
        this.codex.respondToServerRequest(req.id, {
          success: true,
          contentItems: Array.isArray(result.__codexContentItems)
            ? result.__codexContentItems : [{ type: 'inputText', text: JSON.stringify(result) }],
        });
      } catch (err) {
        this.codex.respondToServerRequest(req.id, {
          success: false,
          contentItems: [{ type: 'inputText', text: `Tool ${toolName} failed: ${(err as Error).message}` }],
        });
      }
      return;
    }

    // Approval & user-input requests from Codex or Claude
    if (
      req.method === 'item/commandExecution/requestApproval' ||
      req.method === 'item/fileChange/requestApproval' ||
      req.method === 'item/permissions/requestApproval' ||
      req.method === 'item/tool/requestUserInput' ||
      req.method === 'execCommandApproval' ||
      req.method === 'applyPatchApproval'
    ) {
      const reqRuntime: WorkerRuntime = normalizeRuntime(
        typeof params.runtime === 'string' ? params.runtime : member?.runtime,
      );
      if (stale) {
        this.respondApproval(reqRuntime, req.id, { decision: 'decline' });
        return;
      }

      // Auto-accept when worker approvalMode === 'never'
      if (member.approvalMode === 'never' && req.method !== 'item/tool/requestUserInput') {
        this.respondApproval(reqRuntime, req.id, { decision: 'accept' });
        return;
      }

      let kind: PendingApproval['kind'] = 'command';
      let summary = req.method;
      if (req.method === 'item/commandExecution/requestApproval' || req.method === 'execCommandApproval') {
        kind = 'command';
        summary = `Run command: ${String(params.command ?? params.parsedCmd ?? '(command)')}`;
      } else if (req.method === 'item/fileChange/requestApproval' || req.method === 'applyPatchApproval') {
        kind = 'file_change';
        summary = `Apply file changes${params.reason ? `: ${String(params.reason)}` : ''}`;
      } else if (req.method === 'item/permissions/requestApproval') {
        kind = 'permissions';
        summary = `Request extra permissions${params.reason ? `: ${String(params.reason)}` : ''}`;
      } else if (req.method === 'item/tool/requestUserInput') {
        kind = 'user_input';
        const qs = Array.isArray(params.questions)
          ? (params.questions as Array<{ question?: string }>).map((q) => q.question).filter(Boolean)
          : [];
        summary = `Question: ${qs.join(' | ') || 'User input requested'}`;
      }

      const approval: PendingApproval = {
        id: `appr-${randomUUID().slice(0, 8)}`,
        rpcId: req.id,
        runtime: reqRuntime,
        worker: located?.workerName ?? 'unknown',
        threadId,
        turnId: String(params.turnId ?? ''),
        method: req.method,
        kind,
        summary,
        detail: params,
        createdAt: new Date().toISOString(),
      };
      this.pendingApprovals.set(approval.id, approval);

      if (located && member) {
        member.status = 'needs_approval';
        member.activity = summary;
        member.activityKind = 'approval';
        this.store.upsertMember(located.swarmId, member);
        this.store.appendWorkerEvent(located.swarmId, member.name, {
          id: randomUUID(),
          time: approval.createdAt,
          kind: 'approval',
          summary: `Waiting for approval (${approval.id}): ${summary}`,
          detail: JSON.stringify(params, null, 2),
        });
        this.store.appendMessage(
          located.swarmId,
          member.name,
          `@coordinator Approval needed (${approval.id}): ${summary}`,
          'approval',
        );
        if (member.parent && member.parent !== 'coordinator' && isSwarmHierarchical(this.requireSwarm(located.swarmId))) {
          this.alertLead(located.swarmId, member, `@${member.name} needs Root approval (${approval.id}).`);
        }
      }

      this.notifyWaiters('approval_needed', located?.swarmId, located?.workerName);
      return;
    }

    // Fallback for unhandled server requests so Codex never hangs indefinitely
    this.codex.respondErrorToServerRequest(req.id, -32601, `Unsupported server request: ${req.method}`);
  }

  getWorkerToolsForMember(swarmId: string, workerName: string): DynamicToolDefinition[] {
    const member = this.requireMember(swarmId, workerName);
    if (member.killed) throw new Error(`@${workerName} is no longer active.`);
    return buildToolsForMember(member, isSwarmHierarchical(this.requireSwarm(swarmId)));
  }

  async executeWorkerTool(
    swarmId: string,
    workerName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const swarm = this.requireSwarm(swarmId);
    const member = this.requireMember(swarmId, workerName);

    const definition = this.getWorkerToolsForMember(swarmId, workerName).find(t => t.name === toolName);
    member.lastEventAt = member.lastActivityAt = new Date().toISOString();
    if (!definition) {
      throw new Error(`Tool ${toolName} is not permitted for @${workerName}.`);
    }
    assertNoUnknownKeys(args, Object.keys(definition.inputSchema.properties ?? {}), toolName);
    workerName = member.name;
    const hierarchical = isSwarmHierarchical(swarm);
    const lead = member.tier === 'sub_orchestrator';
    const overseer = member.tier === 'overseer';
    const leadsScope = lead && args.scope === 'leads';
    const teamChannel = member.group ?? 'main';

    if (toolName === 'swarm_lock') {
      const opts = lockTool.parse(args);
      if (opts.action === 'list') return { locks: this.listLocks(swarmId) };
      const name = textField.parse(opts.name);
      if (opts.action === 'release') return this.locks.release(swarmId, name, workerName);
      return { ...await this.locks.acquire({ swarmId, name, holder: workerName,
        ttlSeconds: opts.ttl_seconds, waitSeconds: opts.wait_seconds, releaseOnTurnEnd: opts.release_on_turn_end }) };
    }
    if (toolName === 'swarm_read_contracts') {
      const { ids } = contractTool.parse(args);
      return { contracts: this.listContracts(swarmId).filter(c => !ids || ids.includes(c.id)) };
    }
    if (toolName === 'swarm_submit_artifact') {
      const { compare_to, post_to_board, channel: reqChannel, ...opts } = submitTool.parse(args);
      const artifact = this.submitArtifact({ ...opts, swarmId, worker: workerName, compareTo: compare_to });
      if (post_to_board) {
        const postChannel = hierarchical
          ? (lead && reqChannel === 'leads' ? 'leads' : reportingChannel(member))
          : (reqChannel ? normalizeChannelId(reqChannel) : member.group ?? undefined);
        const tagVer = artifact.tag ? ` [${artifact.tag} v${artifact.version}]` : '';
        const text = `Submitted progress report: ${artifact.title}${tagVer}${artifact.summary ? ` — ${artifact.summary}` : ''}`;
        const posted = await this.postBoardMessage({
          swarmId, agent: workerName, text, channel: postChannel,
          attachments: [{
            artifactId: artifact.id, kind: artifact.kind, title: artifact.title,
            tag: artifact.tag, version: artifact.version, mimeType: artifact.mimeType ?? undefined,
          }],
        });
        artifact.boardSeq = posted.message.seq;
      }
      return { artifact };
    }
    if (toolName === 'swarm_list_artifacts') {
      const { latest_only, ...opts } = listTool.parse(args);
      return { artifacts: this.listArtifacts({ ...opts, swarmId, latestOnly: latest_only }) };
    }
    if (toolName === 'swarm_inspect_artifact') {
      const opts = inspectTool.parse(args);
      const { image, ...meta } = this.inspectArtifact({ swarmId, artifactId: opts.artifact_id, includeImage: opts.include_image });
      if (!image) return meta;
      const text = JSON.stringify(meta, null, 2);
      return { ...meta,
        __mcpContent: [{ type: 'text', text }, { type: 'image', ...image }],
        __codexContentItems: [{ type: 'inputText', text },
          { type: 'inputImage', imageUrl: 'data:' + image.mimeType + ';base64,' + image.data }],
      };
    }
    if (toolName === 'swarm_propose_split') {
      if (Array.isArray(args.slices)) {
        for (const [index, slice] of args.slices.entries()) {
          if (slice && typeof slice === 'object' && !Array.isArray(slice)) {
            assertNoUnknownKeys(slice, Object.keys(splitTool.shape.slices.element.shape), `${toolName}.slices[${index}]`);
          }
        }
      }
      const opts = splitTool.parse(args);
      return this.proposeSplit({ swarmId, proposer: workerName, rationale: opts.rationale,
        continueSlice: opts.continue_slice, forkFromSelf: opts.fork_from_self,
        slices: opts.slices.map(({ owned_files, contract_note, ...slice }) => ({
          ...slice, focus: slice.focus ?? '', ownedFiles: owned_files, contractNote: contract_note,
        })),
      });
    }
    if (toolName === 'team_control' && (args.action === 'approve_split' || args.action === 'reject_split')) {
      const opts = teamControl.parse(args);
      const ref = { swarmId, approver: workerName, proposalId: textField.parse(opts.proposal_id) };
      return opts.action === 'approve_split'
        ? this.approveSplit({ ...ref, skipSlices: opts.skip_slices, overrides: opts.overrides })
        : this.rejectSplit({ ...ref, reason: opts.reason ?? opts.text });
    }
    if (toolName === 'team_spawn_worker') {
      const { wake_mode, owned_files, ownership_mode, completion_gate: gate, share_deps, share_paths, auto_compact, service_tier, ...child } = spawnChild.parse(args);
      if (gate?.verify_command !== undefined) {
        throw new Error('Sub-orchestrators cannot configure host-executed verify_command; ask @coordinator to set verification gates.');
      }
      if (child.sandbox === 'danger-full-access') {
        throw new Error('Sub-orchestrators cannot grant danger-full-access.');
      }
      if (share_paths !== undefined) throw new Error('Only @coordinator may configure share_paths.');
      if (share_deps === 'junction' && swarm.shareDeps === 'none') {
        throw new Error('Sub-orchestrators cannot enable share_deps junction when sharing is disabled.');
      }
      const sandbox = child.sandbox ?? (child.tier === 'sub_orchestrator' ? 'read-only' : 'workspace-write');
      const { spawned, ownershipWarnings } = await this.spawnWorkers({
        ...child, wakeMode: wake_mode, serviceTier: service_tier, swarmId, parent: workerName, group: member.group ?? undefined,
        workspace: child.workspace ?? (sandbox === 'read-only' ? 'inherit' : 'worktree'),
        ownedFiles: owned_files, ownershipMode: ownership_mode, autoCompact: auto_compact,
        shareDeps: share_deps,
        completionGate: gate && { requireArtifact: gate.require_artifact, requiredTags: gate.required_tags,
          visualChecklist: gate.visual_checklist, maxRetries: gate.max_retries },
      });
      return { ownershipWarnings, spawned: spawned.map(({ name, status, model, runtime, group }) => ({ name, status, model, runtime, group })) };
    }
    if (toolName === 'team_control' || toolName === 'overseer_control' || toolName === 'team_worktree') {
      const worker = textField.parse(args.worker);
      const target = this.requireMember(swarmId, worker);
      if (!overseer && (target.parent !== workerName || target.group !== member.group)) {
        throw new Error(`@${worker} is not a direct child of @${workerName} in this team.`);
      }
      const ref = { swarmId, worker };
      if (toolName === 'team_worktree') {
        const opts = teamWorktree.parse(args);
        if (opts.action === 'diff') return { ...await this.getWorkerDiffAsync({ ...ref, bypassCache: true }) };
        if (opts.action === 'sync') {
          return { ...await this.syncWorktreeAsync({ ...ref, mode: opts.mode, preserveUncommitted: opts.preserve_uncommitted }) };
        }
        if (opts.action === 'sync_from_worker') {
          const source = this.requireMember(swarmId, textField.parse(opts.from_worker));
          if (!lead || !member.group || target.killed || target.status === 'killed' || source.killed || source.status === 'killed' ||
              source.parent !== workerName || source.group !== member.group) {
            throw new Error('Sync requires two live direct children of your own team.');
          }
          return { ...await this.syncFromWorkerAsync({ ...ref, fromWorker: source.name, files: opts.files, force: opts.force }) };
        }
        if (opts.action === 'cleanup') return this.cleanupWorktree({ ...ref, forceDeleteBranch: opts.force_delete_branch });
        const team = swarm.groups[teamChannel];
        if (team?.mergeStrategy !== 'team_branch') {
          throw new Error('This team uses top_level. Ask Root to merge leaf branches.');
        }
        if (!team.integrationBranch || target.baseBranch !== team.integrationBranch) {
          throw new Error('This worktree does not target the team integration branch. Ask Root to review.');
        }
        const current = (await isGitRepoWithHeadAsync(swarm.workspaceDir)).branch;
        if (!current || current === team.integrationBranch) {
          throw new Error('Cannot merge when the team integration branch is checked out in the workspace or checkout is unknown.');
        }
        return { ...await this.mergeWorktreeAsync({ ...ref, squash: opts.squash }, true) };
      }

      const opts = overseer ? overseerControl.parse(args) : teamControl.parse(args);
      switch (opts.action) {
        case 'steer': {
          const { outcome, boardPost } = await this.steerWorker({ ...ref, agent: workerName, text: textField.parse(opts.text) });
          return { outcome, seq: boardPost.seq };
        }
        case 'interrupt': return this.interruptWorker(ref);
        case 'compact': return this.compactWorker(ref);
        case 'recycle': {
          if (opts.force) throw new Error('Only @coordinator may force a worktree reset.');
          if (opts.owned_files?.length === 0 && target.ownedFiles?.length) {
            throw new Error('Sub-orchestrators cannot clear owned_files on a scoped worker.');
          }
          const rec = await this.recycleWorker({
            ...ref,
            agent: workerName,
            text: textField.parse(opts.text),
            resetWorktree: opts.reset_worktree,
            compact: opts.compact,
            focus: opts.focus,
            ownedFiles: opts.owned_files,
          });
          return { worker, seq: rec.boardPost.seq, resetSummary: rec.resetSummary, compacted: rec.compacted };
        }
        case 'kill': return this.killWorker({
          ...ref, removeWorktree: opts.remove_worktree, forceDeleteBranch: opts.force_delete_branch,
        });
        case 'set_wake_mode': {
          if (!opts.wake_mode) throw new Error('wake_mode is required.');
          this.setWorkerWakeMode({ ...ref, wakeMode: opts.wake_mode });
          return { worker, wakeMode: opts.wake_mode };
        }
        case 'set_model': {
          const model = textField.parse(opts.model);
          const allowed = swarm.hierarchy?.allowedChildModels;
          if (allowed?.length && !allowed.includes(model)) throw new Error(`Child model ${model} is not allowed.`);
          const result = await this.setWorkerModel({ ...ref, model, effort: opts.effort, serviceTier: opts.service_tier });
          return { worker, model, effort: result.member.effort, serviceTier: result.member.serviceTier };
        }
      }
    }

    if (toolName === 'overseer_inspect_worker') {
      const eventLimit = typeof args.event_limit === 'number' ? Math.max(1, Math.min(args.event_limit, 200)) : 40;
      return this.getWorkerDetailAsync({ swarmId, worker: textField.parse(args.worker), eventLimit });
    }

    if (toolName === 'swarm_post') {
      const text = String(args.text ?? '').trim();
      if (!text) throw new Error('text is required');
      let channel = args.group_only ? member.group ?? undefined : undefined;
      if (overseer) {
        channel = textField.parse(args.channel ?? 'overseer');
      } else if (hierarchical) {
        channel = teamChannel;
        if (lead) {
          const { mentions } = parseMentions(text, swarm.members);
          const toRoot = mentions.includes('coordinator') && !mentions.some((name) => swarm.members[name]?.parent === workerName);
          if (leadsScope || (args.scope === undefined && toRoot)) channel = 'leads';
        }
      }
      const posted = await this.postBoardMessage({
        swarmId,
        agent: workerName,
        text,
        kind: 'post',
        attachments: attachments.parse(args.attachments)?.map(({ artifact_id, mime_type, ...item }) => ({
          ...item, artifactId: item.artifactId ?? artifact_id, mimeType: item.mimeType ?? mime_type,
        })),
        channel,
      });
      this.store.appendWorkerEvent(swarmId, workerName, {
        id: randomUUID(),
        time: new Date().toISOString(),
        kind: 'tool_call',
        summary: `swarm_post (#${posted.message.seq}${channel ? ` in #${channel}` : ''})`,
        detail: text.slice(0, 3000),
      });
      return {
        ok: true,
        seq: posted.message.seq,
        channel: posted.message.channel ?? 'main',
        head: this.store.getHeadSeq(swarmId),
        mentions: posted.message.mentions,
        groupMentions: posted.message.groupMentions ?? [],
        all: posted.message.all,
        woken: posted.woken,
        steered: posted.steered,
        queued: posted.queued,
      };
    }

    if (toolName === 'swarm_read' || toolName === 'overseer_read_channel') {
      const maxChars = args.full === true || overseer ? Infinity
        : typeof args.max_chars_per_message === 'number' && Number.isFinite(args.max_chars_per_message)
          ? Math.max(1, Math.min(24000, Math.floor(args.max_chars_per_message))) : 3000;
      const sinceSeq =
        typeof args.since_seq === 'number' ? args.since_seq : hierarchical ? 0 : Math.max(0, member.lastReadSeq);
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(args.limit, 100)) : 30;
      const explicitGroup = overseer ? textField.parse(args.channel)
        : hierarchical ? leadsScope ? 'leads' : teamChannel
        : typeof args.group === 'string' && args.group.trim()
          ? args.group.trim().toLowerCase().replace(/^#/, '')
          : undefined;
      const allGroups = !hierarchical && Boolean(args.all_groups);
      const msgs = this.store.getMessages(swarmId, {
        sinceSeq,
        limit,
        channel: explicitGroup,
        forMember: !hierarchical && (allGroups || explicitGroup) ? undefined : member,
        channels: !hierarchical && (allGroups || explicitGroup) ? ['main', ...Object.keys(swarm.groups)] : undefined,
      });
      const head = this.store.getHeadSeq(swarmId);
      if (!explicitGroup || hierarchical) {
        member.lastReadSeq = Math.max(member.lastReadSeq, head);
        this.store.upsertMember(swarmId, member);
      }
      return {
        head,
        scope: explicitGroup ? `#${explicitGroup}` : allGroups ? 'all' : member.group ? `main + #${member.group}` : 'main',
        messages: msgs.map((m) => ({
          seq: m.seq,
          agent: m.agent,
          channel: m.channel ?? 'main',
          time: m.time,
          mentions: m.mentions,
          groupMentions: m.groupMentions ?? [],
          all: m.all,
          ...(m.text.length > maxChars ? {
            text: `${m.text.slice(0, maxChars)}… [truncated ${m.text.length - maxChars} chars; pass full=true to read verbatim]`,
            truncated: true, fullChars: m.text.length,
          } : { text: m.text }),
          attachments: m.attachments, proposalId: m.proposalId, kind: m.kind,
        })),
      };
    }

    if (toolName === 'swarm_status' || toolName === 'overseer_list_teams') {
      const filterGroup =
        typeof args.group === 'string' && args.group.trim()
          ? args.group.trim().toLowerCase().replace(/^#/, '')
          : null;
      const allMembers = Object.values(swarm.members).filter((m) =>
        !hierarchical || overseer || (leadsScope ? m.tier === 'sub_orchestrator' : m.group === member.group));

      const filteredMembers = filterGroup && !hierarchical
        ? allMembers.filter((m) => (m.group ?? '').toLowerCase() === filterGroup)
        : allMembers;
      const head = this.store.getHeadSeq(swarmId);
      const groups = Object.values(swarm.groups ?? {})
        .filter((g) => !hierarchical || overseer || leadsScope || g.id === member.group)
        .map((g) => ({
          lead: g.lead,
          mergeStrategy: g.mergeStrategy,
          integrationBranch: g.integrationBranch,
          id: g.id,
          label: g.label,
          description: g.description,
          members: allMembers
            .filter((m) => !m.killed && m.group === g.id)
            .map((m) => ({ name: m.name, focus: m.focus, status: m.status, model: m.model })),
        }));
      return {
        title: swarm.title,
        head,
        workspaceDir: swarm.workspaceDir,
        ...(overseer && { alerts: this.computeSystemAttention(swarmId), quota: this.quota.getSnapshot() }),
        addressing: hierarchical ? 'Mention teammates by @name within the selected channel.' :
          'Mention @<worker> for a specific agent, @#<group> for an entire workstream group, @coordinator for Gemini, or @all. Use swarm_post(group_only=true) for intra-group chatter.',
        groups,
        members: filteredMembers.map((m) => ({
          runtime: m.runtime ?? 'codex', tier: getMemberTier(m), parent: m.parent,
          contextPercent: m.tokenUsage?.contextMax
            ? Math.round(100 * (m.tokenUsage.contextUsed ?? m.tokenUsage.total) / m.tokenUsage.contextMax) : null,
          name: m.name,
          role: m.role,
          group: m.group,
          focus: m.focus,
          model: m.model,
          effort: m.effort,
          status: m.status,
          wakeMode: m.wakeMode, ownedFiles: m.ownedFiles, ownershipMode: m.ownershipMode,
          unread: Math.max(0, head - m.lastReadSeq),
          contextUsed: m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0,
          contextMax: m.tokenUsage?.contextMax ?? null,
          branchName: m.branchName,
          activity: m.activity,
        })),
      };
    }

    if (toolName === 'swarm_ask_coordinator' || toolName === 'swarm_ask_lead') {
      const recipient = toolName === 'swarm_ask_lead' ? member.parent ?? 'coordinator' : 'coordinator';
      const channel = !hierarchical ? undefined : lead ? 'leads' : teamChannel;
      const question = textField.parse(args.question);
      const options = Array.isArray(args.options)
        ? (args.options as unknown[]).map((o) => String(o)).filter(Boolean)
        : [];
      const body =
        options.length > 0
          ? `@${recipient} Question: ${question}\nOptions:\n${options.map((o, i) => `${i + 1}. ${o}`).join('\n')}`
          : `@${recipient} Question: ${question}`;
      const posted = await this.postBoardMessage({ swarmId, agent: workerName, text: body, kind: 'question', channel });
      return {
        ok: true,
        seq: posted.message.seq,
        note: `Question posted to @${recipient}. End your turn and wait for a reply.`,
      };
    }

    throw new Error(`Unknown worker tool: ${toolName}`);
  }

  private alertLead(swarmId: string, member: SwarmMember, text: string, existing?: BoardMessage): void {
    const swarm = this.requireSwarm(swarmId);
    const lead = member.parent && member.parent !== 'coordinator' ? swarm.members[member.parent] : null;
    if (!lead || lead.killed || !member.group || lead.group !== member.group) return;
    const post = existing ?? this.store.appendMessage(swarmId, 'system', `@${lead.name} ${text}`, 'system', {
      channel: member.group,
    });
    const prompt = `Team update (#${post.seq} in #${member.group} from @${post.agent}):\n${post.text}`;
    void this.deliverMessageToWorker(swarmId, lead, prompt, post.seq).catch(() => {
      this.notifyWaiters('worker_errored', swarmId, lead.name);
    });
  }

  private handleNotification(notif: JsonRpcNotification): void {
    const p = notif.params;
    if (notif.method === 'account/rateLimits/updated') {
      this.quota.recordSparseNotification(p);
      this.store.bumpRevision();
      return;
    }

    const threadId = String(p.threadId ?? (p.thread as { id?: string } | undefined)?.id ?? '');
    if (!threadId) return;

    const located = this.threadIndex.get(threadId);
    if (!located) return;
    const member = this.store.getMember(located.swarmId, located.workerName);
    if (!member || member.killed || member.threadId !== threadId || this.stopping.has(member)) return;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const memberRuntime: WorkerRuntime = normalizeRuntime(member.runtime);
    member.lastActivityAt = now;
    member.lastEventAt = now;

    if (notif.method === 'turn/started') {
      this.noteSwarmRuntimeActivity(memberRuntime, nowMs);
      const turn = p.turn as { id?: string } | undefined;
      member.status = 'working';
      member.activeTurnId = turn?.id ?? member.activeTurnId;
      member.activity = 'Working...';
      member.activityKind = 'thinking';
      this.liveAssistantBuffers.set(threadId, '');
      this.store.upsertMember(located.swarmId, member);
      const turnPrompt = this.pendingTurnPrompts.get(threadId);
      if (turnPrompt !== undefined) this.pendingTurnPrompts.delete(threadId);
      this.store.appendWorkerEvent(located.swarmId, member.name, {
        id: randomUUID(),
        time: now,
        kind: 'turn_start',
        summary: `Turn started (${member.activeTurnId ?? 'turn'})`,
        detail: turnPrompt || undefined,
      });
      return;
    }

    if (notif.method === 'item/started') {
      const item = (p.item ?? {}) as Record<string, unknown>;
      const type = String(item.type ?? '');
      if (type === 'commandExecution') {
        const cmd = String(item.command ?? '');
        member.activity = cmd ? `Running: ${cmd.slice(0, 120)}` : 'Running command...';
        member.activityKind = 'command';
      } else if (type === 'fileChange') {
        const changes = Array.isArray(item.changes) ? (item.changes as Array<{ path?: string }>) : [];
        const paths = changes.map((c) => c.path).filter(Boolean).slice(0, 3).join(', ');
        member.activity = paths ? `Editing: ${paths}` : 'Editing files...';
        member.activityKind = 'file';
      } else if (type === 'dynamicToolCall' || type === 'mcpToolCall') {
        member.activity = `Calling tool: ${String(item.tool ?? item.name ?? 'tool')}`;
        member.activityKind = 'tool';
      } else if (type === 'reasoning') {
        member.activity = 'Reasoning...';
        member.activityKind = 'reasoning';
      } else if (type === 'agentMessage') {
        member.activity = 'Writing response...';
        member.activityKind = 'message';
      }
      this.store.upsertMember(located.swarmId, member);
      return;
    }

    if (notif.method === 'item/agentMessage/delta') {
      const delta = String(p.delta ?? '');
      if (delta) {
        const prev = this.liveAssistantBuffers.get(threadId) ?? '';
        this.liveAssistantBuffers.set(threadId, (prev + delta).slice(-16000));
        this.store.bumpRevision();
      }
      return;
    }

    if (notif.method === 'item/reasoning/summaryTextDelta') {
      const delta = String(p.delta ?? '');
      if (delta) {
        const clean = delta.replace(/\s+/g, ' ').trim();
        if (clean) {
          member.activity = `Reasoning: ${clean.slice(0, 110)}`;
          member.activityKind = 'reasoning';
          this.store.bumpRevision();
        }
      }
      return;
    }

    if (notif.method === 'item/completed') {
      const item = (p.item ?? {}) as Record<string, unknown>;
      const type = String(item.type ?? '');
      member.steps += 1;

      if (type === 'agentMessage') {
        const text = String(item.text ?? '').trim();
        if (text) {
          member.lastAssistantMessage = text;
          this.liveAssistantBuffers.set(threadId, '');
          this.store.appendWorkerEvent(located.swarmId, member.name, {
            id: String(item.id ?? randomUUID()),
            time: now,
            kind: 'message',
            summary: text.slice(0, 140),
            detail: text,
          });
        }
      } else if (type === 'reasoning') {
        const summaryArr = Array.isArray(item.summary) ? (item.summary as string[]) : [];
        const text = summaryArr.join('\n').trim();
        if (text) {
          this.store.appendWorkerEvent(located.swarmId, member.name, {
            id: String(item.id ?? randomUUID()),
            time: now,
            kind: 'reasoning',
            summary: text.slice(0, 140),
            detail: text,
          });
        }
      } else if (type === 'commandExecution') {
        const cmd = String(item.command ?? '');
        const exitCode = item.exitCode !== undefined && item.exitCode !== null ? ` (exit ${item.exitCode})` : '';
        const out = String(item.aggregatedOutput ?? '').slice(-3000);
        this.store.appendWorkerEvent(located.swarmId, member.name, {
          id: String(item.id ?? randomUUID()),
          time: now,
          kind: 'command',
          summary: `${cmd.slice(0, 320)}${exitCode}`,
          detail: out || undefined,
          status: String(item.status ?? ''),
        });
      } else if (type === 'fileChange') {
        const rawChanges = Array.isArray(item.changes) ? (item.changes as Array<Record<string, unknown>>) : [];
        const files: WorkerFileChange[] = rawChanges.map((c) => ({
          path: String(c.path ?? ''),
          kind: typeof c.kind === 'string' ? c.kind : typeof c.kind === 'object' && c.kind ? String((c.kind as { type?: string }).type ?? '') : undefined,
          diff: typeof c.diff === 'string' ? c.diff.slice(0, 3000) : undefined,
        }));
        invalidateWorktreeDiffCache(member.worktreePath ?? member.cwd);
        this.store.appendWorkerEvent(located.swarmId, member.name, {
          id: String(item.id ?? randomUUID()),
          time: now,
          kind: 'file_change',
          summary: `Edited ${files.length} file${files.length === 1 ? '' : 's'}: ${files.map((f) => f.path).slice(0, 4).join(', ')}`,
          files,
          status: String(item.status ?? ''),
        });
      } else if (type === 'mcpToolCall') {
        const name = String(item.name ?? item.tool ?? '').trim();
        if (name && !/swarm_post$/i.test(name)) {
          const rawOut = typeof item.output === 'string' ? item.output : typeof item.result === 'string' ? item.result : '';
          this.store.appendWorkerEvent(located.swarmId, member.name, {
            id: String(item.id ?? randomUUID()),
            time: now,
            kind: 'tool_call',
            summary: name.slice(0, 180),
            detail: rawOut ? rawOut.slice(-3000) : undefined,
            status: String(item.status ?? ''),
          });
        }
      } else if (type === 'contextCompaction') {
        this.store.appendWorkerEvent(located.swarmId, member.name, {
          id: String(item.id ?? randomUUID()),
          time: now,
          kind: 'system',
          summary: 'Context compacted automatically by Codex',
        });
      }

      this.store.upsertMember(located.swarmId, member);
      return;
    }

    if (notif.method === 'thread/tokenUsage/updated') {
      const tu = (p.tokenUsage ?? {}) as Record<string, unknown>;
      const prev = member.tokenUsage;
      const hasTotal = Boolean(tu.total && typeof tu.total === 'object');
      const hasLast = Boolean(tu.last && typeof tu.last === 'object');
      const total = (hasTotal ? tu.total : !hasLast ? tu : null) as Record<string, unknown> | null;
      const last = (hasLast ? tu.last : null) as Record<string, unknown> | null;
      const lastTotal = last
        ? Number(last.totalTokens ?? Number(last.inputTokens ?? 0) + Number(last.outputTokens ?? 0))
        : !hasTotal && total
          ? Number(total.totalTokens ?? 0)
          : null;
      const rawWindow = tu.modelContextWindow ?? p.modelContextWindow;
      const contextMax =
        typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
          ? rawWindow
          : prev?.contextMax ?? null;
      member.tokenUsage = {
        input: total ? Number(total.inputTokens ?? prev?.input ?? 0) : prev?.input ?? 0,
        output: total ? Number(total.outputTokens ?? prev?.output ?? 0) : prev?.output ?? 0,
        cachedInput: total ? Number(total.cachedInputTokens ?? prev?.cachedInput ?? 0) : prev?.cachedInput ?? 0,
        reasoning: total ? Number(total.reasoningOutputTokens ?? prev?.reasoning ?? 0) : prev?.reasoning ?? 0,
        total: total ? Number(total.totalTokens ?? prev?.total ?? 0) : prev?.total ?? 0,
        contextUsed:
          lastTotal !== null && Number.isFinite(lastTotal) && lastTotal > 0
            ? lastTotal
            : prev?.contextUsed ?? 0,
        contextMax,
      };
      // Record exact incremental token deltas into indefinite UsageAnalyticsStore (skipping initial fork baseline)
      if (this.forkSeedTokenThreads.has(threadId)) {
        this.forkSeedTokenThreads.delete(threadId);
      } else {
        const dIn = Math.max(0, member.tokenUsage.input - (prev?.input ?? 0));
        const dOut = Math.max(0, member.tokenUsage.output - (prev?.output ?? 0));
        const dCached = Math.max(0, member.tokenUsage.cachedInput - (prev?.cachedInput ?? 0));
        const dReason = Math.max(0, member.tokenUsage.reasoning - (prev?.reasoning ?? 0));
        const dTot = Math.max(0, member.tokenUsage.total - (prev?.total ?? 0));
        if (dTot > 0 || dIn > 0 || dOut > 0) {
          this.noteSwarmRuntimeActivity(memberRuntime, nowMs);
          const check = this.checkLocalDialogueActivity(memberRuntime, nowMs - 5_000, nowMs);
          this.usageAnalytics.recordTokenDelta(
            memberRuntime,
            { input: dIn, cachedInput: dCached, output: dOut, reasoning: dReason, total: Math.max(dTot, dIn + dOut) },
            { atMs: nowMs, isSwarmOnly: check.isSwarmOnly },
          );
        }
      }
      if (contextMax && (member.tokenUsage.contextUsed ?? 0) / contextMax < HIGH_CONTEXT_RATIO) {
        this.compactedThreads.delete(threadId);
      }
      this.store.upsertMember(located.swarmId, member);
      return;
    }

    if (notif.method === 'turn/completed') {
      this.noteSwarmRuntimeActivity(memberRuntime, nowMs);
      this.usageAnalytics.recordTokenDelta(
        memberRuntime,
        { input: 0, output: 0, total: 0, turns: 1 },
        { atMs: nowMs, isSwarmOnly: true },
      );
      const turn = (p.turn ?? {}) as Record<string, unknown>;
      const status = String(turn.status ?? 'completed');
      const errObj = turn.error as { message?: string } | undefined;
      this.locks.releaseAllForHolder(located.swarmId, member.name, { onlyTurnEnd: status !== 'failed' });
      const finishHandoff = this.handoffs.get(threadId);
      finishHandoff?.();

      member.activeTurnId = null;
      member.activity = null;
      member.activityKind = null;
      this.liveAssistantBuffers.set(threadId, '');

      if (status === 'failed') {
        const swarm = this.requireSwarm(located.swarmId);
        member.status = 'errored';
        member.error = errObj?.message || 'Turn failed';
        member.errorKind = QUOTA_RE.test(member.error) ? 'quota' : 'error';
        this.store.upsertMember(located.swarmId, member, { immediate: true });
        this.store.appendWorkerEvent(located.swarmId, member.name, {
          id: randomUUID(),
          time: now,
          kind: 'error',
          summary: `Turn failed: ${member.error}`,
        });
        const parentName = member.parent && member.parent !== 'coordinator' ? member.parent : null;
        const liveLead = parentName ? swarm.members[parentName] : null;
        const encapsulatedByLead = Boolean(
          liveLead && !liveLead.killed && liveLead.status !== 'errored' && member.group && liveLead.group === member.group,
        );
        if (encapsulatedByLead) {
          this.alertLead(
            located.swarmId,
            member,
            `@${member.name} failed${member.errorKind === 'quota' ? ' [quota/rate-limit]' : ''}: ${member.error}. Handle recovery or escalate to @coordinator on #leads.`,
          );
        } else {
          this.store.appendMessage(
            located.swarmId,
            member.name,
            `@coordinator Turn failed${member.errorKind === 'quota' ? ' [quota/rate-limit]' : ''}: ${member.error}`,
            'system',
          );
          this.alertLead(located.swarmId, member, `@${member.name} failed: ${member.error}`);
          this.notifyWaiters('worker_errored', located.swarmId, member.name);
        }
        return;
      }

      if (finishHandoff) {
        member.status = 'waiting';
        this.store.upsertMember(located.swarmId, member, { immediate: true });
        return;
      }
      if (Date.now() - this.lastQuotaPollAt >= 20_000) {
        void this.refreshQuota(false).catch(() => {});
      }
      this.store.appendWorkerEvent(located.swarmId, member.name, {
        id: randomUUID(),
        time: now,
        kind: 'turn_end',
        summary: `Turn ${status}`,
      });

      const postedDuringTurn = this.turnPostedFlag.get(threadId) ?? false;
      this.turnPostedFlag.set(threadId, false);
      const swarm = this.requireSwarm(located.swarmId);
      const parent = member.parent && member.parent !== 'coordinator' ? member.parent : undefined;
      const latest = postedDuringTurn ? this.store.getMessages(swarm.id, { agent: member.name, limit: 1 })[0] : undefined;
      const gate = member.completionGate;

      const finalizeTurn = (retryingGate: boolean, verifyFailureNote?: string) => {
        if (member.killed) return;
        member.status = 'waiting';
        member.activity = null;
        member.activityKind = null;
        this.store.upsertMember(swarm.id, member, { immediate: true });

        let mentionedLead = parent && latest?.mentions.includes(parent);
        if (verifyFailureNote) {
          const recipient = member.tier === 'sub_orchestrator' ? 'coordinator' : parent ?? 'coordinator';
          const post = this.store.appendMessage(swarm.id, member.name, `@${recipient} ${verifyFailureNote}`, 'system', {
            channel: isSwarmHierarchical(swarm) ? reportingChannel(member) : undefined,
          });
          if (parent && recipient === parent) {
            this.alertLead(swarm.id, member, verifyFailureNote, post);
            mentionedLead = true;
          }
        } else if (!postedDuringTurn && !retryingGate && status === 'completed' && member.lastAssistantMessage) {
          const snippet =
            member.lastAssistantMessage.length > 2500
              ? member.lastAssistantMessage.slice(0, 2500) + '\n... [truncated; see Inspector for full message]'
              : member.lastAssistantMessage;
          const recipient = member.tier === 'sub_orchestrator' ? 'coordinator' : parent ?? 'coordinator';
          const post = this.store.appendMessage(swarm.id, member.name, `@${recipient} ${snippet}`, 'post', {
            channel: isSwarmHierarchical(swarm) ? reportingChannel(member) : undefined,
          });
          if (parent && recipient === parent) {
            this.alertLead(swarm.id, member, snippet, post);
            mentionedLead = true;
          }
        }

        if (!member.paused && member.queuedMessages.length > 0 && status !== 'interrupted') {
          void this.startQueuedTurn(located.swarmId, member).catch((err) => {
            const eMsg = (err as Error).message;
            member.status = 'errored';
            member.error = eMsg;
            member.errorKind = QUOTA_RE.test(eMsg) ? 'quota' : 'error';
            this.store.upsertMember(located.swarmId, member, { immediate: true });
            const liveLead = parent ? swarm.members[parent] : null;
            if (liveLead && !liveLead.killed && liveLead.status !== 'errored' && member.group && liveLead.group === member.group) {
              this.alertLead(swarm.id, member, `@${member.name} could not start the queued turn: ${eMsg}`);
            } else {
              this.alertLead(swarm.id, member, `@${member.name} could not start the queued turn: ${eMsg}`);
              this.notifyWaiters('worker_errored', swarm.id, member.name);
            }
          });
          return;
        }

        const ctxMax = member.tokenUsage?.contextMax ?? 0;
        const ctxUsed = member.tokenUsage?.contextUsed ?? member.tokenUsage?.total ?? 0;
        if (ctxMax > 0 && ctxUsed / ctxMax < HIGH_CONTEXT_RATIO) this.compactedThreads.delete(threadId);
        if (status === 'completed' && (member.autoCompact ?? swarm.autoCompact) &&
            ctxMax > 0 && ctxUsed / ctxMax >= HIGH_CONTEXT_RATIO && !this.compactedThreads.has(threadId)) {
          this.compactedThreads.add(threadId);
          void this.compactWorker({ swarmId: swarm.id, worker: member.name }).catch(err => {
            this.store.appendWorkerEvent(swarm.id, member.name, {
              id: randomUUID(), time: now, kind: 'system', summary: 'Automatic compaction failed: ' + err.message,
            });
          });
        }
        if (status === 'completed' && parent && !mentionedLead) {
          const children = Object.values(swarm.members).filter((m) => !m.killed && m.parent === parent);
          if (children.every((m) => m.status === 'waiting' || m.status === 'errored')) {
            this.alertLead(swarm.id, member,
              `All ${children.length} worker(s) in #${member.group} are now idle (latest: @${member.name} finished). Review outputs and update @coordinator on #leads.`);
          }
        }
        this.notifyWaiters('worker_completed', swarm.id, member.name);
      };

      const runCrossFamilyStage = () => {
        const cfCfg = gate?.crossFamilyReview;
        if (!cfCfg?.enabled) {
          member.gateStatus = 'passed';
          this.store.upsertMember(swarm.id, member, { immediate: true });
          finalizeTurn(false);
          return;
        }
        const key = `${swarm.id}:${member.name}`;
        if (this.shuttingDown || this.activeReviews.has(key)) return;
        this.activeReviews.add(key);
        member.status = 'working';
        member.activity = 'Running blind cross-family review...';
        member.activityKind = 'system';
        this.store.upsertMember(swarm.id, member, { immediate: true });
        void this.runCrossFamilyReview(swarm, member, cfCfg)
          .then((rev) => {
            this.activeReviews.delete(key);
            if (
              this.shuttingDown ||
              member.killed ||
              this.stopping.has(member) ||
              swarm.members[member.name] !== member ||
              member.threadId !== threadId
            ) {
              return;
            }
            const rNow = new Date().toISOString();
            this.store.appendWorkerEvent(swarm.id, member.name, {
              id: randomUUID(),
              time: rNow,
              kind: 'system',
              summary: rev.summary,
              detail: rev.detail,
              status: rev.ok ? 'completed' : 'failed',
            });
            this.store.appendMessage(
              swarm.id,
              'system',
              `@${member.name} ${rev.summary}${rev.detail ? `\n${rev.detail.slice(0, 800)}` : ''}`,
              'audit',
              { channel: isSwarmHierarchical(swarm) ? reportingChannel(member) : undefined },
            );
            if (rev.ok) {
              member.gateStatus = 'passed';
              this.store.upsertMember(swarm.id, member, { immediate: true });
              finalizeTurn(false);
              return;
            }
            const maxR = gate?.maxRetries ?? 2;
            if ((member.gateRetries ?? 0) < maxR) {
              member.gateRetries = (member.gateRetries ?? 0) + 1;
              const retryPrompt = [
                `Blind cross-family review retry ${member.gateRetries}/${maxR} (${rev.reviewerRuntime ?? 'reviewer'}/${rev.reviewerModel ?? '?'}):`,
                rev.detail ? rev.detail.slice(0, 2200) : rev.summary,
                'Address every finding above in your workspace and report once fixed.',
              ].join('\n\n');
              member.queuedMessages.push(retryPrompt);
              finalizeTurn(true);
            } else {
              finalizeTurn(
                false,
                `Cross-family review gate failed after ${maxR} retries (${rev.summary}):\n${(rev.detail ?? '').slice(0, 1200)}`,
              );
            }
          })
          .catch((err) => {
            this.activeReviews.delete(key);
            if (
              this.shuttingDown ||
              member.killed ||
              this.stopping.has(member) ||
              swarm.members[member.name] !== member ||
              member.threadId !== threadId
            ) {
              return;
            }
            finalizeTurn(false, `Cross-family review gate errored: ${(err as Error).message}`);
          });
      };

      let retryingGate = false;
      if (status === 'completed' && gate && member.gateStatus === 'pending' && latest?.kind !== 'question') {
        const missing = this.checkCompletionGate(swarm.id, member);
        if (missing.length) {
          if ((member.gateRetries ?? 0) < (gate.maxRetries ?? 2)) {
            member.gateRetries = (member.gateRetries ?? 0) + 1;
            const prompt = `Completion gate retry ${member.gateRetries}. Submit via swarm_submit_artifact: ${missing.join(', ')}.`;
            this.store.appendWorkerEvent(swarm.id, member.name, { id: randomUUID(), time: now, kind: 'system', summary: prompt });
            retryingGate = true;
            member.queuedMessages.push(prompt);
          }
        } else if (gate.verifyCommand) {
          // Run automated verification command in worker's cwd before declaring completion
          member.status = 'working';
          member.activity = `Verifying: ${gate.verifyCommand.slice(0, 100)}`;
          member.activityKind = 'command';
          this.store.upsertMember(swarm.id, member, { immediate: true });
          const verifyCmd = gate.verifyCommand;
          const nodePath = (member as WorkerSettings).nodePath;
          const key = `${swarm.id}:${member.name}`;
          if (this.shuttingDown || this.activeVerifiers.has(key)) return;
          void this.runVerifyCommand(key, member.cwd, verifyCmd, gate.verifyTimeoutSeconds, nodePath).then((res) => {
            if (this.shuttingDown || member.killed || this.stopping.has(member) ||
                swarm.members[member.name] !== member || member.threadId !== threadId) return;
            const vNow = new Date().toISOString();
            const exitSuffix = res.exitCode !== null ? ` (exit ${res.exitCode})` : res.timedOut ? ' (timeout)' : '';
            this.store.appendWorkerEvent(swarm.id, member.name, {
              id: randomUUID(),
              time: vNow,
              kind: 'command',
              summary: `[verify] ${verifyCmd.slice(0, 260)}${exitSuffix}`,
              detail: res.output || undefined,
              status: res.ok ? 'completed' : 'failed',
            });
            if (res.ok) {
              if (gate.crossFamilyReview?.enabled) {
                runCrossFamilyStage();
              } else {
                member.gateStatus = 'passed';
                this.store.upsertMember(swarm.id, member, { immediate: true });
                finalizeTurn(false);
              }
              return;
            }
            const maxR = gate.maxRetries ?? 2;
            if ((member.gateRetries ?? 0) < maxR) {
              member.gateRetries = (member.gateRetries ?? 0) + 1;
              const retryPrompt = [
                `Verification gate retry ${member.gateRetries}/${maxR}: \`${verifyCmd}\` failed${exitSuffix}.`,
                res.output ? `Output:\n${res.output.slice(-2200)}` : '',
                'Fix the failure in your workspace and report once it passes.',
              ].filter(Boolean).join('\n\n');
              this.store.appendWorkerEvent(swarm.id, member.name, {
                id: randomUUID(),
                time: vNow,
                kind: 'system',
                summary: `Verification failed (${member.gateRetries}/${maxR}) — auto-retrying worker`,
              });
              member.queuedMessages.push(retryPrompt);
              finalizeTurn(true);
            } else {
              finalizeTurn(
                false,
                `Verification gate failed after ${maxR} retries (\`${verifyCmd}\`${exitSuffix}):\n${res.output.slice(-1200)}`,
              );
            }
          });
          return;
        } else if (gate.crossFamilyReview?.enabled) {
          runCrossFamilyStage();
          return;
        }
      }

      finalizeTurn(retryingGate);
      return;
    }

    if (notif.method === 'error') {
      const errObj = (p.error ?? p) as { message?: string };
      const msg = String(errObj.message ?? JSON.stringify(p));
      const kind = QUOTA_RE.test(msg) ? 'quota' : 'error';
      if (p.willRetry) {
        member.activity = `Retrying (${kind}): ${msg.slice(0, 95)}`;
        member.activityKind = 'system';
        this.store.upsertMember(located.swarmId, member);
      } else {
        this.locks.releaseAllForHolder(located.swarmId, member.name, { onlyTurnEnd: false });
        member.error = msg;
        member.errorKind = kind;
        this.store.appendWorkerEvent(located.swarmId, member.name, {
          id: randomUUID(),
          time: now,
          kind: 'error',
          summary: msg,
        });
        this.store.upsertMember(located.swarmId, member, { immediate: true });
        this.notifyWaiters('worker_errored', located.swarmId, member.name);
      }
    }
  }

  private requireSwarm(swarmId?: string): SwarmMeta {
    const s = this.store.getSwarm(swarmId);
    if (!s) throw new Error('No active swarm. Call codex_swarm_init or codex_swarm_add first.');
    return s;
  }

  private requireLiveMember(swarmId: string, workerName: string): SwarmMember {
    const member = this.requireMember(swarmId, workerName);
    if (member.killed || member.status === 'killed' || this.stopping.has(member)) {
      throw new Error(`Worker "@${member.name}" is being stopped or has been killed.`);
    }
    return member;
  }

  private requireMember(swarmId: string, workerName: string): SwarmMember {
    const m = this.store.getMember(swarmId, workerName);
    if (!m || typeof m !== 'object') throw new Error(`Worker "@${workerName}" not found in swarm.`);
    return m;
  }
}
