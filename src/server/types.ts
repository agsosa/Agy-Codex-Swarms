export type WorkerStatus =
  | 'starting'
  | 'working'
  | 'waiting'
  | 'needs_approval'
  | 'errored'
  | 'killed';

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ApprovalMode = 'auto_review' | 'never' | 'escalate';
export type WorkspaceMode = 'inherit' | 'worktree';
export type WakeMode = 'mentions' | 'any' | 'none';
export type WorkerRuntime = 'codex' | 'gemini' | 'claude';
export type BudgetGuardMode = 'off' | 'warn' | 'enforce';
export type ModelTier = 'cheap' | 'builder' | 'top';
export type MemberTier = 'coordinator' | 'sub_orchestrator' | 'worker' | 'overseer';
export type OverseerMode = 'read_only' | 'advisory' | 'active';
export type MergeStrategy = 'team_branch' | 'top_level';
export type OwnershipMode = 'warn' | 'block';
export type ShareDepsMode = 'junction' | 'node_path' | 'none';
export type ServiceTier = 'default' | 'fast';
export type ArtifactKind = 'image' | 'video' | 'markdown' | 'report' | 'file';
export type GateStatus = 'pending' | 'passed' | 'bypassed';
export type SplitProposalStatus = 'pending' | 'approved' | 'rejected';

export interface BoardAttachment {
  id?: string;
  artifactId?: string;
  path?: string;
  kind: ArtifactKind;
  mimeType?: string;
  caption?: string;
  title?: string;
  tag?: string;
  version?: number;
}

export interface CrossFamilyReviewConfig {
  enabled?: boolean;
  /** Target reviewer runtime ('auto_other' picks the healthiest available runtime from a different family than the author). */
  runtime?: WorkerRuntime | 'auto_other';
  model?: string;
  effort?: string;
  /** Optional custom rubric / acceptance criteria for the blind reviewer. */
  rubric?: string;
  /** Include latest worker artifact metadata / image attachments in the blind review (default true). */
  includeArtifacts?: boolean;
  /** Max seconds to wait for the 1-shot blind review (default 90, max 240). */
  timeoutSeconds?: number;
}

export interface CompletionGate {
  requireArtifact?: boolean;
  requiredTags?: string[];
  visualChecklist?: string;
  /** Shell command executed automatically in the worker's cwd before completion passes (e.g. "npm run typecheck"). */
  verifyCommand?: string;
  /** Max seconds for verifyCommand before timing out (default 90, max 300). */
  verifyTimeoutSeconds?: number;
  /** Optional 1-shot blind cross-family review triggered after verifyCommand/tags pass. */
  crossFamilyReview?: CrossFamilyReviewConfig;
  maxRetries?: number;
}

export interface PinnedContract {
  id: string;
  title: string;
  content: string;
  tags?: string[];
  version: number;
  updatedBy: string;
  updatedAt: string;
}

export interface ResourceLockInfo {
  name: string;
  holder: string;
  acquiredAt: string;
  expiresAt: string;
  releaseOnTurnEnd: boolean;
  waiters: string[];
}

export interface SplitProposalSlice {
  name: string;
  focus: string;
  brief: string;
  ownedFiles: string[];
  contractNote?: string;
  model?: string;
  effort?: string;
  serviceTier?: ServiceTier;
  runtime?: WorkerRuntime;
  workspace?: WorkspaceMode;
}

export interface SplitProposal {
  id: string;
  proposer: string;
  group: string | null;
  targetApprover: string;
  rationale: string;
  continueSlice?: number;
  forkFromSelf?: boolean;
  slices: SplitProposalSlice[];
  conflicts: string[];
  budgetWarning?: string | null;
  status: SplitProposalStatus;
  spawnedWorkers?: string[];
  decisionNote?: string | null;
  decidedBy?: string | null;
  createdAt: string;
  decidedAt?: string | null;
}

export interface SwarmArtifact {
  id: string;
  swarmId: string;
  worker: string;
  group: string | null;
  title: string;
  summary?: string;
  kind: ArtifactKind;
  tag?: string;
  version: number;
  step?: string | number;
  metrics?: Record<string, number | string>;
  compareTo?: string | null;
  sourcePath?: string | null;
  storedFilename?: string | null;
  referenceOnly?: boolean;
  mimeType?: string | null;
  sizeBytes?: number;
  flagged?: boolean;
  flagNote?: string | null;
  boardSeq?: number | null;
  createdAt: string;
}

export interface HierarchyPolicy {
  /** Max nesting depth below root coordinator (default 2: coordinator -> sub_orchestrator -> worker). */
  maxDepth: number;
  /** Max active child workers a single sub-orchestrator may own concurrently (default 6). */
  maxChildrenPerLead: number;
  /** Max active non-killed workers across the entire swarm (default 24). */
  maxTotalWorkers: number;
  /** Optional allow-list of model IDs a sub-orchestrator may spawn (empty/omitted = any). */
  allowedChildModels?: string[];
  /** Optional allow-list of runtimes a sub-orchestrator may spawn (empty/omitted = any). */
  allowedChildRuntimes?: WorkerRuntime[];
  /** Default git integration strategy for teams ('team_branch' or 'top_level'). */
  mergeStrategy: MergeStrategy;
}

export interface ChannelSummary {
  id: string;
  label: string;
  kind: 'main' | 'leads' | 'overseer' | 'team';
  color?: string;
  count: number;
}

export interface TokenUsageSummary {
  input: number;
  output: number;
  cachedInput: number;
  reasoning: number;
  total: number;
  /** Current thread context fill from the latest turn (`tokenUsage.last.totalTokens`). */
  contextUsed?: number;
  /** Model max context window (`tokenUsage.modelContextWindow`), when reported by Codex. */
  contextMax?: number | null;
}

export interface SwarmGroup {
  id: string;
  label: string;
  description: string;
  color?: string;
  /** Roster name of the sub-orchestrator leading this team, when hierarchical. */
  lead?: string | null;
  /** Shared team integration branch (e.g. agy-codex-swarms/<swarm>/team-<id>) when mergeStrategy is 'team_branch'. */
  integrationBranch?: string | null;
  /** Per-team override for worktree merge strategy. */
  mergeStrategy?: MergeStrategy;
  createdAt: string;
}

export interface BoardMemberState {
  status: WorkerStatus;
  group: string | null;
  model: string;
  runtime?: WorkerRuntime;
  tier?: MemberTier;
  parent?: string | null;
  contextUsed?: number;
  contextMax?: number | null;
  steps?: number;
  posts?: number;
}

export interface BoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  /** Channel scope: omitted/'main' = whole swarm; 'leads' = coordinators; 'overseer' = root+overseers; '<groupId>' = team channel. */
  channel?: string;
  mentions: string[];
  groupMentions?: string[];
  viaGroup?: string[];
  all: boolean;
  kind?: 'brief' | 'post' | 'question' | 'system' | 'approval' | 'group_change' | 'audit' | 'proposal';
  attachments?: BoardAttachment[];
  proposalId?: string;
  /** Timeline keyframe or changed members. A null entry removes a member. */
  memberStates?: Record<string, BoardMemberState | null>;
  /** A delta with no memberStates means no changes since the previous post. */
  memberStatesIsDelta?: boolean;
}

export interface SystemAttentionItem {
  id: string;
  kind: 'stuck' | 'quota' | 'error' | 'high_context';
  severity: 'high' | 'med';
  worker: string;
  summary: string;
  detail?: string;
  since: string;
}

export interface StorageStats {
  swarms: number;
  archived: number;
  loadedBoards: number;
  boardMessagesInMemory: number;
  diskBytes: number;
  worktreeCount: number;
}

export interface QuotaWindowTelemetry {
  id: string;
  label: string;
  windowDurationMins: number;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: string | null;
  resetsAtUnix: number | null;
  secondsUntilReset: number | null;
  /** Primary displayed burn rate in %/hour. */
  drainRatePerHour: number | null;
  /** Observed recent active burn rate in %/hour. */
  recentRatePerHour: number | null;
  /** Average burn rate over elapsed portion of this window (usedPercent / elapsedHours). */
  windowAvgRatePerHour: number | null;
  rateSource: 'recent' | 'window_avg' | 'idle';
  /** Estimated hours until 100% at current burn rate (null when idle or already at 100%). */
  hoursToLimit: number | null;
  /** True if projected to hit 100% before resetsAt at current burn rate. */
  willExceedBeforeReset: boolean;
  sampleCount: number;
  runtime?: WorkerRuntime;
  /** Integer (1% steps like Codex) vs high-precision float (like Gemini remaining_fraction). */
  precision?: 'integer' | 'float';
  /** ISO timestamp when the first chat/dialogue started in the active burn session timeline. */
  sessionStartedAt?: string | null;
  /** Seconds elapsed since sessionStartedAt. */
  sessionElapsedSec?: number | null;
  /** True when an integer-quantized window only has 1% tick in the first few minutes and is smoothed. */
  warmingUp?: boolean;
  /** Cumulative quota % attributed to active dialogues on THIS machine in the current reset cycle. */
  localUsedPercent?: number;
  /** Cumulative quota % attributed to remote/other machines in the current reset cycle. */
  remoteUsedPercent?: number;
}

export interface QuotaBucketTelemetry {
  limitId: string;
  limitName: string | null;
  planType: string | null;
  runtime?: WorkerRuntime;
  windows: QuotaWindowTelemetry[];
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  rateLimitReachedType: string | null;
  spendControlReached: boolean | null;
}

export interface RuntimeDialogueState {
  active: boolean;
  swarmWorkers: number;
  externalSessions: number;
  lastActiveAt: string | null;
  sessionStartedAt: string | null;
}

export interface MachineDialogueStatus {
  codex: RuntimeDialogueState;
  gemini: RuntimeDialogueState;
  claude?: RuntimeDialogueState;
  checkedAt: string;
}

export interface RuntimeTokenCounts {
  input: number;
  cachedInput: number;
  uncachedInput: number;
  output: number;
  reasoning: number;
  total: number;
  turns: number;
}

export interface RuntimeQuotaDrain {
  weeklyTotalPct: number;
  weeklyLocalPct: number;
  weeklyRemotePct: number;
  fiveHourTotalPct: number;
  fiveHourLocalPct: number;
  fiveHourRemotePct: number;
  endWeeklyUsedPct: number | null;
  endFiveHourUsedPct: number | null;
}

export interface TokensPerPercentMetric {
  /** Quota window this efficiency ratio applies to ('7d' or '5h'). */
  window: '7d' | '5h';
  totalPerPct: number | null;
  inputPerPct: number | null;
  uncachedInputPerPct: number | null;
  cachedInputPerPct: number | null;
  outputPerPct: number | null;
  reasoningPerPct: number | null;
  /** Total matched local quota % used to compute this ratio. */
  matchedPct: number;
  /** Total matched local tokens used to compute this ratio. */
  matchedTokens: number;
  /** True if computed exclusively from swarm-only intervals (highest accuracy). */
  pureSwarm: boolean;
}

export interface TokensPerPercentSummary {
  weekly: TokensPerPercentMetric;
  fiveHour: TokensPerPercentMetric;
}

export type UsageGranularity = 'hour' | 'day' | 'week';

export interface UsageSeriesBucket {
  startMs: number;
  endMs: number;
  label: string;
  codex: {
    tokens: RuntimeTokenCounts;
    /** Optional account-wide daily token total from Codex account/usage/read when higher/backfilled. */
    accountTotalTokens?: number;
    quota: RuntimeQuotaDrain;
    localActiveMinutes: number;
    tokensPerWeeklyPct: number | null;
    inputPerWeeklyPct: number | null;
    outputPerWeeklyPct: number | null;
  };
  gemini: {
    tokens: RuntimeTokenCounts;
    quota: RuntimeQuotaDrain;
    localActiveMinutes: number;
    tokensPerWeeklyPct: number | null;
    inputPerWeeklyPct: number | null;
    outputPerWeeklyPct: number | null;
  };
  claude?: {
    tokens: RuntimeTokenCounts;
    quota: RuntimeQuotaDrain;
    localActiveMinutes: number;
    tokensPerWeeklyPct: number | null;
    inputPerWeeklyPct: number | null;
    outputPerWeeklyPct: number | null;
  };
}

export interface WeeklyAttributionPoint {
  atMs: number;
  label: string;
  globalUsedPct: number;
  localCumPct: number;
  remoteCumPct: number;
  deltaLocalPct: number;
  deltaRemotePct: number;
  localActiveMinutes: number;
  localTokens: number;
}

export interface WeeklyLocalCycleSummary {
  cycleKey: string;
  runtime: WorkerRuntime;
  startedAtMs: number;
  resetsAtMs: number | null;
  label: string;
  isCurrent: boolean;
  /** Starting account used% when this cycle was first observed (usually 0 on a fresh reset). */
  baselineUsedPct: number;
  /** Latest global used% observed in this weekly cycle. */
  globalUsedPct: number;
  /** Total quota % drained on THIS local machine during this weekly cycle. */
  localUsedPct: number;
  /** Total quota % drained on OTHER/remote machines during this weekly cycle. */
  remoteUsedPct: number;
  localActiveMinutes: number;
  tokens: RuntimeTokenCounts;
}

export interface CodexAccountUsageSummary {
  lifetimeTokens: number | null;
  peakDailyTokens: number | null;
  longestRunningTurnSec: number | null;
  currentStreakDays: number | null;
  longestStreakDays: number | null;
  firstRecordedDate: string | null;
  updatedAt: string;
}

export interface UsageAnalyticsResponse {
  granularity: UsageGranularity;
  generatedAt: string;
  earliestMs: number | null;
  latestMs: number | null;
  rangeStartMs: number;
  rangeEndMs: number;
  hasOlder: boolean;
  hasNewer: boolean;
  buckets: UsageSeriesBucket[];
  totals: {
    codex: { tokens: RuntimeTokenCounts; quota: RuntimeQuotaDrain; localActiveMinutes: number };
    gemini: { tokens: RuntimeTokenCounts; quota: RuntimeQuotaDrain; localActiveMinutes: number };
    claude?: { tokens: RuntimeTokenCounts; quota: RuntimeQuotaDrain; localActiveMinutes: number };
  };
  efficiency: {
    codex: TokensPerPercentSummary;
    gemini: TokensPerPercentSummary;
    claude?: TokensPerPercentSummary;
    allTimeCodex: TokensPerPercentSummary;
    allTimeGemini: TokensPerPercentSummary;
    allTimeClaude?: TokensPerPercentSummary;
  };
  weeklyCycles: {
    codex: WeeklyLocalCycleSummary[];
    gemini: WeeklyLocalCycleSummary[];
    claude?: WeeklyLocalCycleSummary[];
  };
  selectedWeeklyCycle: {
    codex: { summary: WeeklyLocalCycleSummary | null; points: WeeklyAttributionPoint[] };
    gemini: { summary: WeeklyLocalCycleSummary | null; points: WeeklyAttributionPoint[] };
    claude?: { summary: WeeklyLocalCycleSummary | null; points: WeeklyAttributionPoint[] };
  };
  /** Immediately preceding weekly cycle for ghost pace comparison ("Last week"). */
  previousWeeklyCycle?: {
    codex: { summary: WeeklyLocalCycleSummary | null; points: WeeklyAttributionPoint[] };
    gemini: { summary: WeeklyLocalCycleSummary | null; points: WeeklyAttributionPoint[] };
    claude?: { summary: WeeklyLocalCycleSummary | null; points: WeeklyAttributionPoint[] };
  };
  /** Current vs previous weekly cycle tokens-per-1% efficiency for side-by-side comparison. */
  weekEfficiency?: {
    codex: { current: TokensPerPercentMetric; previous: TokensPerPercentMetric };
    gemini: { current: TokensPerPercentMetric; previous: TokensPerPercentMetric };
    claude?: { current: TokensPerPercentMetric; previous: TokensPerPercentMetric };
  };
  codexAccount: CodexAccountUsageSummary | null;
  machineActivity: MachineDialogueStatus;
  quota: QuotaSnapshot;
}

export interface QuotaSnapshot {
  available: boolean;
  planType: string | null;
  ordinaryUsageAllowed: boolean | null;
  resetCreditsAvailable: number | null;
  primary: QuotaBucketTelemetry | null;
  buckets: QuotaBucketTelemetry[];
  /** Live Gemini quota bucket from `agy usage --json`. */
  gemini?: QuotaBucketTelemetry | null;
  geminiAvailable?: boolean;
  geminiUpdatedAt?: string | null;
  geminiError?: string | null;
  /** Live Claude Code quota bucket captured from `rate_limit_event` stream notifications. */
  claude?: QuotaBucketTelemetry | null;
  claudeAvailable?: boolean;
  claudeUpdatedAt?: string | null;
  claudeError?: string | null;
  /** Optional 3P models quota bucket from Antigravity (`agy usage --json`). */
  thirdParty?: QuotaBucketTelemetry | null;
  machineActivity?: MachineDialogueStatus;
  efficiency?: {
    codex: TokensPerPercentSummary | null;
    gemini: TokensPerPercentSummary | null;
    claude?: TokensPerPercentSummary | null;
  };
  updatedAt: string;
  error?: string | null;
}

export interface PendingApproval {
  id: string;
  rpcId: string | number;
  runtime?: WorkerRuntime;
  worker: string;
  threadId: string;
  turnId: string;
  method: string;
  kind: 'command' | 'file_change' | 'permissions' | 'user_input';
  summary: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface GlobalPendingApproval extends PendingApproval {
  swarmId: string;
  swarmTitle: string;
  conversationId: string | null;
}

export interface WorkerFileChange {
  path: string;
  kind?: string;
  diff?: string;
}

export interface WorkerEvent {
  id: string;
  time: string;
  kind:
    | 'turn_start'
    | 'turn_end'
    | 'message'
    | 'reasoning'
    | 'command'
    | 'file_change'
    | 'tool_call'
    | 'approval'
    | 'error'
    | 'system';
  summary: string;
  detail?: string;
  files?: WorkerFileChange[];
  status?: string;
}

export interface SwarmMember {
  name: string;
  role: string;
  group: string | null;
  focus: string | null;
  /** Execution runtime backend (defaults to 'codex' for legacy persisted members). */
  runtime?: WorkerRuntime;
  /** Hierarchy tier (defaults to 'worker' for legacy persisted members). */
  tier?: MemberTier;
  /** Parent agent roster name ('coordinator' for top-level members, or a sub_orchestrator name). */
  parent?: string | null;
  /** Permission tier when tier === 'overseer' (defaults to 'read_only'). */
  overseerMode?: OverseerMode;
  model: string;
  effort: string;
  /** Codex service tier ('default' or 'fast' — fast uses 2x quota). */
  serviceTier?: ServiceTier;
  threadId: string | null;
  activeTurnId: string | null;
  status: WorkerStatus;
  paused?: boolean;
  lastEventAt?: string | null;
  wakeMode: WakeMode;
  sandbox: SandboxMode;
  approvalMode: ApprovalMode;
  workspaceMode: WorkspaceMode;
  cwd: string;
  worktreePath: string | null;
  branchName: string | null;
  /** Target/base branch this worktree branched from and merges into (e.g. team integration branch). */
  baseBranch?: string | null;
  /** Declared glob patterns this worker is expected to modify. */
  ownedFiles?: string[];
  ownershipMode?: OwnershipMode;
  completionGate?: CompletionGate | null;
  gateStatus?: GateStatus | null;
  gateRetries?: number;
  autoCompact?: boolean;
  shareDeps?: ShareDepsMode;
  sharePaths?: string[];
  /** Latest pinned contract versions already delivered to this worker. */
  seenContracts?: Record<string, number>;
  lastReadSeq: number;
  steps: number;
  posts: number;
  lastPostSeq: number;
  lastPostTime: string | null;
  activity: string | null;
  activityKind: string | null;
  lastAssistantMessage: string | null;
  tokenUsage: TokenUsageSummary | null;
  error: string | null;
  errorKind?: 'quota' | 'error' | null;
  lastActivityAt?: string;
  createdAt: string;
  updatedAt: string;
  killed: boolean;
  queuedMessages: string[];
}

export interface SwarmMeta {
  id: string;
  title: string;
  workspaceDir: string;
  worktreeRoot?: string | null;
  conversationId: string | null;
  conversationTitle: string | null;
  archived: boolean;
  /** Optional multi-layer hierarchy configuration & budgets. */
  hierarchy?: HierarchyPolicy;
  budgetGuard?: BudgetGuardMode;
  autoCompact?: boolean;
  shareDeps?: ShareDepsMode;
  sharePaths?: string[];
  contracts?: Record<string, PinnedContract>;
  createdAt: string;
  updatedAt: string;
  groups: Record<string, SwarmGroup>;
  members: Record<string, SwarmMember>;
}

export interface WorkerPreview {
  name: string;
  role: string;
  group: string | null;
  focus: string | null;
  runtime?: WorkerRuntime;
  tier?: MemberTier;
  parent?: string | null;
  overseerMode?: OverseerMode;
  model: string;
  effort: string;
  status: WorkerStatus;
  activity: string | null;
  branchName: string | null;
  steps: number;
  posts?: number;
  tokenUsage?: TokenUsageSummary | null;
  error: string | null;
  errorKind?: 'quota' | 'error' | null;
  lastActivityAt?: string;
}

export interface SwarmSummaryItem {
  id: string;
  title: string;
  workspaceDir: string;
  conversationId: string | null;
  conversationTitle: string | null;
  archived: boolean;
  /** Optional multi-layer hierarchy configuration & budgets. */
  hierarchy?: HierarchyPolicy;
  budgetGuard?: BudgetGuardMode;
  autoCompact?: boolean;
  shareDeps?: ShareDepsMode;
  sharePaths?: string[];
  contracts?: Record<string, PinnedContract>;
  createdAt: string;
  updatedAt: string;
  workerCount: number;
  activeCount: number;
  waitingCount: number;
  erroredCount: number;
  approvalCount: number;
  attentionCount?: number;
  artifactCount?: number;
  pendingProposalCount?: number;
  activeLockCount?: number;
  postCount: number;
  hierarchical?: boolean;
  leadCount?: number;
  overseerCount?: number;
  runtimeCounts?: { codex: number; gemini: number; claude?: number };
  tokenTotals?: { codex: number; gemini: number; claude?: number; total: number };
  groups: SwarmGroup[];
  edges: MentionEdge[];
  workerPreviews: WorkerPreview[];
  killedPreviews?: WorkerPreview[];
  lastPost: { seq: number; agent: string; text: string; time: string } | null;
}

export interface CodexModelInfo {
  id: string;
  displayName: string;
  description: string;
  runtime?: WorkerRuntime;
  isDefault: boolean;
  hidden: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: string[];
}

export interface CodexBinaryInfo {
  path: string;
  version: string;
  source: string;
  isCmdShim: boolean;
}

export interface RuntimeBinaryInfo {
  runtime: WorkerRuntime;
  available: boolean;
  path: string | null;
  version: string | null;
  source: string;
  isCmdShim?: boolean;
  error?: string | null;
}

export interface MentionEdge {
  from: string;
  to: string;
  count: number;
  direct: number;
  viaGroup: number;
  viaAll: number;
}

export interface SwarmSnapshot {
  etag: string;
  conversationId: string | null;
  activeSwarmId: string | null;
  swarms: SwarmSummaryItem[];
  allApprovals: GlobalPendingApproval[];
  codex: CodexBinaryInfo | null;
  codexConnected: boolean;
  geminiConnected?: boolean;
  claudeConnected?: boolean;
  runtimes?: { codex: RuntimeBinaryInfo; gemini: RuntimeBinaryInfo; claude?: RuntimeBinaryInfo };
  models: CodexModelInfo[];
  storageStats?: StorageStats;
  quota?: QuotaSnapshot | null;
  swarm: {
    id: string;
    title: string;
    workspaceDir: string;
    worktreeRoot?: string | null;
    hasReplayStates?: boolean;
    conversationId: string | null;
    conversationTitle: string | null;
    archived: boolean;
    hierarchical?: boolean;
    hierarchy?: HierarchyPolicy;
    budgetGuard?: BudgetGuardMode;
    channels?: ChannelSummary[];
    head: number;
    createdAt: string;
    updatedAt: string;
    groups: SwarmGroup[];
    members: Array<
      SwarmMember & {
        unread: number;
      }
    >;
    messages: BoardMessage[];
    /** True when messages[] contains only newly appended posts after the client's sinceSeq cursor. */
    delta?: boolean;
    /** Number of older posts omitted at the front when tail-sliced (use GET /messages to load earlier). */
    messagesOffset?: number;
    /** Total post count on the board before any tail/delta slicing. */
    totalMessages?: number;
    edges: MentionEdge[];
    approvals: PendingApproval[];
    systemAttention?: SystemAttentionItem[];
    contracts?: PinnedContract[];
    locks?: ResourceLockInfo[];
    proposals?: SplitProposal[];
    artifacts?: SwarmArtifact[];
  } | null;
}
