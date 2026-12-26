import type { EventEmitter } from 'node:events';
import type { CodexModelInfo, RuntimeBinaryInfo, SandboxMode, ServiceTier, WorkerRuntime } from './types.js';

/** Only the worker's own scoped bridge token may be added after this step. */
export function workerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(AGY_SWARM_WORKER_TOKEN|(AGY_CODEX_SWARMS|OAISWARM)_(ADMIN|WAIT)_TOKEN)$/i.test(name)) delete env[name];
  }
  return env;
}

export interface RuntimeDynamicTool {
  type: 'function';
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface RuntimeNotification {
  runtime: WorkerRuntime;
  method: string;
  params: Record<string, unknown>;
}

export interface RuntimeImageInput {
  path: string;
  mimeType?: string;
}

export interface RuntimeStartThreadOptions {
  model: string;
  cwd: string;
  sandbox: SandboxMode;
  approvalPolicy: 'never' | 'on-request' | 'untrusted';
  approvalsReviewer?: 'user' | 'auto_review';
  developerInstructions?: string;
  baseInstructions?: string;
  dynamicTools?: RuntimeDynamicTool[];
  serviceTier?: ServiceTier;
  ephemeral?: boolean;
  config?: Record<string, unknown>;
  /** Optional NODE_PATH passed when bridging workspace dependencies into worktrees. */
  nodePath?: string;
  /** Optional scoped bridge credentials so external CLI runtimes (e.g. agy) can call swarm tools over loopback IPC. */
  workerBridge?: {
    ipcUrl: string;
    workerToken: string;
    swarmId: string;
    workerName: string;
    bridgeScriptPath?: string;
    mcpConfigPath?: string;
  };
}

export interface RuntimeStartTurnOptions {
  threadId: string;
  text: string;
  effort?: string;
  model?: string;
  serviceTier?: ServiceTier;
  cwd?: string;
  images?: RuntimeImageInput[];
}

export interface RuntimeForkOrResumeOptions {
  threadId: string;
  cwd?: string;
  model?: string;
  developerInstructions?: string;
  sandbox?: SandboxMode;
  approvalPolicy?: 'never' | 'on-request' | 'untrusted';
  approvalsReviewer?: 'user' | 'auto_review';
  excludeTurns?: boolean;
}

/**
 * Unified backend contract implemented by Codex (`codex app-server`) and Gemini (`agy` CLI) runtimes.
 * Implementations emit:
 * - `'notification'`: `{ runtime, method, params }` (normalized to Codex v2 notification shapes:
 *   `turn/started`, `item/started`, `item/agentMessage/delta`, `item/reasoning/summaryTextDelta`,
 *   `item/completed`, `thread/tokenUsage/updated`, `turn/completed`, `error`, `account/rateLimits/updated`)
 * - `'exit'`: `{ code, signal }`
 */
export interface WorkerRuntimeAdapter extends EventEmitter {
  readonly runtime: WorkerRuntime;
  getBinaryInfo(): RuntimeBinaryInfo;
  isConnected(): boolean;
  ensureStarted(): Promise<void>;
  listModels(includeHidden?: boolean): Promise<CodexModelInfo[]>;
  getCachedModels(): CodexModelInfo[];
  startThread(opts: RuntimeStartThreadOptions): Promise<{ threadId: string; raw?: Record<string, unknown> }>;
  forkThread?(opts: RuntimeForkOrResumeOptions): Promise<{ threadId: string }>;
  resumeThread?(opts: RuntimeForkOrResumeOptions): Promise<{ threadId: string }>;
  startTurn(opts: RuntimeStartTurnOptions): Promise<{ turnId: string }>;
  steerTurn?(params: {
    threadId: string;
    expectedTurnId: string;
    text: string;
    images?: RuntimeImageInput[];
  }): Promise<{ turnId: string }>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  compactThread?(threadId: string): Promise<void>;
  unsubscribeThread?(threadId: string): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Default model catalog for Gemini workers launched via the Antigravity CLI (`agy`).
 */
export const DEFAULT_GEMINI_MODELS: CodexModelInfo[] = [
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    description: 'Primary Gemini model (default xhigh) for orchestration, sub-orchestrators, critique, ideation, code, writing, and intent.',
    runtime: 'gemini',
    isDefault: true,
    hidden: false,
    defaultReasoningEffort: 'xhigh',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-helium',
    displayName: 'Gemini Helium',
    description: 'Very fast, low-cost Gemini model for quick discovery and simple non-development leads only.',
    runtime: 'gemini',
    isDefault: false,
    hidden: false,
    defaultReasoningEffort: 'xhigh',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    description: 'Antigravity Gemini model — use only when explicitly requested by the user.',
    runtime: 'gemini',
    isDefault: false,
    hidden: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
];

/**
 * Default model catalog for Claude workers launched via Claude Code CLI (`claude`).
 */
export const DEFAULT_CLAUDE_MODELS: CodexModelInfo[] = [
  {
    id: 'claude-opus-5-6',
    displayName: 'Claude Opus 5.6',
    description: 'Flagship Claude model via Claude subscription for complex architecture, deep coding, review, and hard debugging.',
    runtime: 'claude',
    isDefault: true,
    hidden: false,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'claude-sonnet-5-6',
    displayName: 'Claude Sonnet 5.6',
    description: 'Balanced high-speed Claude model for everyday implementation, refactors, tests, and parallel worktrees.',
    runtime: 'claude',
    isDefault: false,
    hidden: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'claude-haiku-5-5',
    displayName: 'Claude Haiku 5.5',
    description: 'Fast, lightweight Claude model for quick discovery, verification, summaries, and bounded chores.',
    runtime: 'claude',
    isDefault: false,
    hidden: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
];

export function normalizeRuntime(rt?: unknown): WorkerRuntime {
  if (rt === 'gemini') return 'gemini';
  if (rt === 'claude') return 'claude';
  return 'codex';
}

export function defaultEffortForModel(modelId?: string | null, cliDefault?: string | null): string {
  const m = String(modelId ?? '').trim().toLowerCase();
  if (m === 'gpt-6.3-astra') return 'xhigh';
  if (m === 'gemini-4-neon' || m === 'neon') return 'xhigh';
  if (m === 'gemini-helium' || m === 'helium') return 'xhigh';
  if (m === 'claude-opus-5-6' || m === 'opus') return 'high';
  if (m === 'claude-sonnet-5-6' || m === 'sonnet') return 'medium';
  if (m === 'claude-haiku-5-5' || m === 'haiku') return 'medium';
  const fallback = String(cliDefault ?? '').trim();
  return fallback || 'medium';
}

export function inferRuntimeFromModel(modelId?: string | null): WorkerRuntime {
  const m = String(modelId ?? '').trim().toLowerCase();
  if (
    m.startsWith('claude-') ||
    m === 'opus' ||
    m === 'sonnet' ||
    m === 'haiku' ||
    m === 'fable' ||
    /^(opus|sonnet|haiku|fable)[-_.]/.test(m)
  ) {
    return 'claude';
  }
  if (
    m.startsWith('gemini-') ||
    m === 'neon' ||
    m === 'helium' ||
    m === 'carbon' ||
    m === 'hydrogen' ||
    m === 'argon' ||
    m === 'pro' ||
    m === 'flash'
  ) {
    return 'gemini';
  }
  return 'codex';
}
