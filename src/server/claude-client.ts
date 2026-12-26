import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { inferMimeType } from './board-store.js';
import type { JsonRpcServerRequest } from './codex-client.js';
import { locateClaudeBinary } from './claude-locator.js';
import { DEFAULT_CLAUDE_MODELS, workerEnv } from './runtime-adapter.js';
import type {
  RuntimeForkOrResumeOptions,
  RuntimeImageInput,
  RuntimeNotification,
  RuntimeStartThreadOptions,
  RuntimeStartTurnOptions,
  WorkerRuntimeAdapter,
} from './runtime-adapter.js';
import type { CodexModelInfo, RuntimeBinaryInfo } from './types.js';

type Json = Record<string, unknown>;
type Bridge = NonNullable<RuntimeStartThreadOptions['workerBridge']>;
type Notify = (method: string, params: Json) => void;

interface UsageCounters {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

const EMPTY_USAGE: UsageCounters = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
};

const VALID_CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_PERSISTENT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STDOUT_CLOSE_GRACE_MS = 250;
const MAX_STDERR_HEAD_CHARS = 2048;
const MAX_STDERR_TAIL_CHARS = 2048;
const MAX_ERROR_EXCERPT_CHARS = 320;
const MAX_WARNINGS_PER_STREAM = 3;
export const DEFAULT_MAX_NDJSON_LINE_BYTES = 16 * 1024 * 1024;

class BoundedStderrBuffer {
  private readonly decoder = new StringDecoder('utf8');
  private head = '';
  private tail = '';
  private truncated = false;
  private flushed = false;

  constructor(
    private readonly headMax = MAX_STDERR_HEAD_CHARS,
    private readonly tailMax = MAX_STDERR_TAIL_CHARS,
  ) {}

  reset(): void {
    this.head = '';
    this.tail = '';
    this.truncated = false;
  }

  push(chunk: Buffer | string): void {
    const decoded = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (decoded) this.appendText(decoded);
  }

  private appendText(textChunk: string): void {
    if (!this.truncated) {
      const remainingHead = this.headMax - this.head.length;
      if (textChunk.length <= remainingHead) {
        this.head += textChunk;
        return;
      }
      this.head += textChunk.slice(0, remainingHead);
      const overflow = textChunk.slice(remainingHead);
      this.truncated = true;
      this.tail = overflow.length > this.tailMax ? overflow.slice(-this.tailMax) : overflow;
      return;
    }
    this.tail = (this.tail + textChunk).slice(-this.tailMax);
  }

  flush(): string {
    if (!this.flushed) {
      this.flushed = true;
      const rem = this.decoder.end();
      if (rem) this.appendText(rem);
    }
    return this.getText();
  }

  getText(): string {
    if (!this.truncated || !this.tail) return this.head;
    return `${this.head}\n${this.tail}`;
  }
}

export interface ClaudeErrorContext {
  streamError?: string;
  stderr?: string;
  cause?: unknown;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  reason?: string;
}

function defaultDiagnosticWarning(msg: string): void {
  process.stderr.write(`[agy-codex-swarms:claude] ${msg}\n`);
}

function sanitizeBoundedExcerpt(raw: string | undefined, maxLen = MAX_ERROR_EXCERPT_CHARS): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' | ');
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  const headLen = Math.ceil((maxLen - 3) * 0.58);
  const tailLen = Math.max(24, maxLen - 3 - headLen);
  return `${cleaned.slice(0, headLen).trimEnd()} … ${cleaned.slice(-tailLen).trimStart()}`;
}

export function classifyClaudeError(ctx: ClaudeErrorContext): string {
  const causeErr = ctx.cause instanceof Error ? ctx.cause : null;
  const causeCode = (ctx.cause as NodeJS.ErrnoException | null | undefined)?.code;
  const causeMsg = causeErr?.message ?? (typeof ctx.cause === 'string' ? ctx.cause : '');
  if (
    !ctx.stderr?.trim() &&
    !ctx.streamError?.trim() &&
    !ctx.signal &&
    !ctx.reason &&
    /^Claude /i.test(causeMsg)
  ) {
    return causeMsg;
  }
  const rawParts = [ctx.streamError?.trim(), ctx.stderr?.trim(), causeMsg.trim()].filter((s): s is string => Boolean(s));
  const combined = rawParts.join('\n');
  const excerpt = sanitizeBoundedExcerpt(ctx.streamError?.trim() || ctx.stderr?.trim() || causeMsg);
  const stderrOnlyExcerpt =
    ctx.streamError?.trim() && ctx.stderr?.trim() && !ctx.streamError.includes(ctx.stderr.trim().slice(0, 60))
      ? sanitizeBoundedExcerpt(ctx.stderr, 200)
      : '';

  if (
    causeCode === 'ENOENT' ||
    /\bENOENT\b|command not found|not recognized as an internal or external command/i.test(combined)
  ) {
    const detail = excerpt ? ` (${excerpt})` : '';
    return `Claude CLI binary not found (ENOENT). Install Claude Code CLI (\`claude\`) or set CLAUDE_BIN.${detail}`;
  }
  if (causeCode === 'EACCES' || /\bEACCES\b|permission denied.*claude/i.test(combined)) {
    const detail = excerpt ? ` (${excerpt})` : '';
    return `Claude CLI binary is not executable (EACCES). Check permissions or CLAUDE_BIN.${detail}`;
  }
  if (
    /\b429\b|rate[\s_-]*limit|too many requests|quota[\s_-]*(exceeded|exhausted|reached)|insufficient[\s_-]*quota|RESOURCE_EXHAUSTED|usage limit|limit reached|overloaded_error|overloaded|capacity/i.test(
      combined,
    )
  ) {
    return excerpt
      ? `Claude rate limit / quota reached (429): ${excerpt}`
      : 'Claude rate limit / quota reached (429)';
  }
  if (
    /\b401\b|\b403\b|unauthenticated|unauthorized|authentication[\s_-]*(failed|error|required)|invalid[\s_-]*api[\s_-]*key|api key.*invalid|oauth.*(expired|invalid|revoked)|token[\s_-]*(expired|invalid|revoked)|not logged in|please log ?in|sign in|login required|credentials.*(expired|invalid|missing)|permission_error/i.test(
      combined,
    )
  ) {
    return excerpt
      ? `Claude authentication failed / expired — run \`claude login\` to re-authenticate: ${excerpt}`
      : 'Claude authentication failed / expired — run `claude login` to re-authenticate';
  }
  if (ctx.signal) {
    const detail = excerpt ? `: ${excerpt}` : '';
    return `Claude process terminated by signal ${ctx.signal}${detail}`;
  }
  if (ctx.reason) {
    const detail = excerpt ? `: ${excerpt}` : '';
    return `Claude ${ctx.reason}${detail}`;
  }
  if (ctx.streamError?.trim()) {
    const main = sanitizeBoundedExcerpt(ctx.streamError, MAX_ERROR_EXCERPT_CHARS);
    return stderrOnlyExcerpt ? `${main} (stderr: ${stderrOnlyExcerpt})` : main;
  }
  if (excerpt) {
    return excerpt;
  }
  return `claude exited unexpectedly (${ctx.signal ?? ctx.exitCode ?? 'unknown'})`;
}

function isStdinWritable(stdin: NodeJS.WritableStream | null | undefined): boolean {
  if (!stdin) return false;
  const w = stdin as NodeJS.WritableStream & {
    destroyed?: boolean;
    writableEnded?: boolean;
    writableFinished?: boolean;
    writable?: boolean;
    errored?: Error | null;
  };
  return !w.destroyed && !w.writableEnded && !w.writableFinished && w.writable !== false && !w.errored;
}

export interface NdjsonLineReaderOptions {
  maxLineBytes?: number;
  onLine: (line: string) => void;
  onOversizedLine?: (droppedBytes: number, maxLineBytes: number) => void;
  onEnd?: () => void;
  onError?: (err: Error) => void;
}

/**
 * Bounded, UTF-8 multi-byte safe NDJSON line reader built on StringDecoder.
 * - Reassembles split chunks (including multi-byte UTF-8 sequences split mid-codepoint).
 * - Drops oversized single lines without buffering unbounded memory, then resumes on next `\n`.
 * - Flushes trailing incomplete lines on stream end/close or explicit `flush()`.
 */
export class NdjsonLineReader {
  private readonly decoder = new StringDecoder('utf8');
  private readonly maxLineBytes: number;
  private buffer = '';
  private bufferedBytes = 0;
  private discardingOversized = false;
  private discardedBytes = 0;
  private closed = false;
  private flushed = false;
  private endNotified = false;
  private readonly onDataBound: (chunk: Buffer | string) => void;
  private readonly onEndBound: () => void;
  private readonly onCloseBound: () => void;
  private readonly onErrorBound: (err: Error) => void;

  constructor(
    private readonly stream: Readable,
    private readonly opts: NdjsonLineReaderOptions,
  ) {
    this.maxLineBytes = Math.max(64, opts.maxLineBytes ?? DEFAULT_MAX_NDJSON_LINE_BYTES);
    this.onDataBound = (chunk) => {
      if (this.closed) return;
      const decoded = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
      if (decoded) this.pushText(decoded);
    };
    this.onEndBound = () => {
      if (this.closed) return;
      this.flush();
      this.notifyEnd();
    };
    this.onCloseBound = () => {
      if (this.closed) return;
      this.flush();
      this.notifyEnd();
    };
    this.onErrorBound = (err) => {
      if (this.closed) return;
      this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
    };

    stream.on('data', this.onDataBound);
    stream.on('end', this.onEndBound);
    stream.on('close', this.onCloseBound);
    stream.on('error', this.onErrorBound);
  }

  private notifyEnd(): void {
    if (this.endNotified || this.closed) return;
    this.endNotified = true;
    this.opts.onEnd?.();
  }

  private emitRawLine(rawLine: string): void {
    if (this.closed) return;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) return;
    this.opts.onLine(line);
  }

  private pushText(textChunk: string): void {
    let start = 0;
    while (start < textChunk.length && !this.closed) {
      const nl = textChunk.indexOf('\n', start);
      if (nl === -1) {
        const frag = textChunk.slice(start);
        const fragBytes = Buffer.byteLength(frag, 'utf8');
        if (this.discardingOversized) {
          this.discardedBytes += fragBytes;
          return;
        }
        if (this.bufferedBytes + fragBytes > this.maxLineBytes) {
          this.discardedBytes = this.bufferedBytes + fragBytes;
          this.buffer = '';
          this.bufferedBytes = 0;
          this.discardingOversized = true;
          return;
        }
        this.buffer += frag;
        this.bufferedBytes += fragBytes;
        return;
      }

      const seg = textChunk.slice(start, nl);
      start = nl + 1;
      const segBytes = Buffer.byteLength(seg, 'utf8');
      if (this.discardingOversized) {
        this.discardedBytes += segBytes;
        const dropped = this.discardedBytes;
        this.discardingOversized = false;
        this.discardedBytes = 0;
        this.opts.onOversizedLine?.(dropped, this.maxLineBytes);
        continue;
      }
      if (this.bufferedBytes + segBytes > this.maxLineBytes) {
        const dropped = this.bufferedBytes + segBytes;
        this.buffer = '';
        this.bufferedBytes = 0;
        this.opts.onOversizedLine?.(dropped, this.maxLineBytes);
        continue;
      }
      const rawLine = this.buffer ? this.buffer + seg : seg;
      this.buffer = '';
      this.bufferedBytes = 0;
      this.emitRawLine(rawLine);
    }
  }

  flush(): void {
    if (this.flushed || this.closed) return;
    this.flushed = true;
    const tail = this.decoder.end();
    if (tail) this.pushText(tail);
    if (this.closed) return;
    if (this.discardingOversized) {
      const dropped = this.discardedBytes;
      this.discardingOversized = false;
      this.discardedBytes = 0;
      this.opts.onOversizedLine?.(dropped, this.maxLineBytes);
      return;
    }
    if (this.buffer) {
      const rawLine = this.buffer;
      this.buffer = '';
      this.bufferedBytes = 0;
      this.emitRawLine(rawLine);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    this.bufferedBytes = 0;
    this.discardingOversized = false;
    this.discardedBytes = 0;
    this.stream.off('data', this.onDataBound);
    this.stream.off('end', this.onEndBound);
    this.stream.off('close', this.onCloseBound);
    this.stream.off('error', this.onErrorBound);
    // Keep a no-op error listener so late stream teardown errors cannot go uncaught.
    if (this.stream.listenerCount('error') === 0) {
      this.stream.on('error', () => {});
    }
  }
}

const READ_ONLY_ALLOWED_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'LSP',
  'WebFetch',
  'WebSearch',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(rg:*)',
  'Bash(find:*)',
  'mcp__swarm__*',
];

const READ_ONLY_DISALLOWED_TOOLS = ['Edit', 'Write', 'NotebookEdit'];

interface PendingClaudeControlRequest {
  session: ClaudePersistentSession;
  threadId: string;
  turnId: string;
  requestId: string;
  input: Json;
  permissionSuggestions: Json[];
}

interface ActivePersistentTurn {
  turnId: string;
  output: ClaudeTurnOutput;
  resolve: () => void;
  reject: (err: Error) => void;
}

class ClaudePersistentSession {
  readonly proc: ChildProcess;
  readonly configKey: string;
  readonly reader: NdjsonLineReader | null;
  closed = false;
  activeTurn: ActivePersistentTurn | null = null;
  private readonly stderrBuf = new BoundedStderrBuffer();
  private warningCount = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private interruptTimer: NodeJS.Timeout | null = null;
  private stdoutCloseTimer: NodeJS.Timeout | null = null;
  private stopProcessEnd: (() => void) | null = null;

  constructor(
    proc: ChildProcess,
    configKey: string,
    private st: ClaudeThreadState,
    private idleTimeoutMs: number,
    private maxLineBytes: number,
    private stdoutCloseGraceMs: number,
    private onWarning: (msg: string) => void,
    private onControlRequest: (session: ClaudePersistentSession, ev: Json) => void,
    private onTurnSettled: (session: ClaudePersistentSession) => void,
    private onSessionClosed: (session: ClaudePersistentSession, reason: string) => void,
  ) {
    this.proc = proc;
    this.configKey = configKey;

    proc.once('error', (err) => {
      const msg = classifyClaudeError({ cause: err, stderr: this.stderrBuf.flush() });
      this.handleClose(new Error(msg));
    });
    proc.stdin?.on('error', (err) => {
      if (this.closed || this.st.interrupted) {
        this.handleClose();
        return;
      }
      const msg = classifyClaudeError({ cause: err, stderr: this.stderrBuf.flush(), reason: 'stdin error' });
      this.handleClose(new Error(msg));
    });
    proc.stderr?.on('error', () => {});
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderrBuf.push(chunk);
    });
    proc.stderr?.once('end', () => {
      this.stderrBuf.flush();
    });

    this.stopProcessEnd = onProcessEnd(proc, (code, signal) => {
      if (this.closed) return;
      this.reader?.flush();
      const stderrText = this.stderrBuf.flush();
      const turn = this.activeTurn;
      if (!turn) {
        this.close();
        return;
      }
      if (this.st.interrupted) {
        this.handleClose();
        return;
      }
      const msg = classifyClaudeError({
        streamError: turn.output.streamError,
        stderr: stderrText,
        exitCode: code,
        signal,
      });
      this.handleClose(new Error(msg));
    });

    if (!proc.stdout) {
      this.reader = null;
      queueMicrotask(() => this.handleClose(new Error('Claude process stdout unavailable')));
      return;
    }

    this.reader = new NdjsonLineReader(proc.stdout, {
      maxLineBytes: this.maxLineBytes,
      onLine: (line) => {
        if (this.closed) return;
        this.handleLine(line);
      },
      onOversizedLine: (droppedBytes, limit) => {
        this.warnBounded(`dropped oversized NDJSON stdout line (${droppedBytes} bytes > ${limit} byte cap)`);
      },
      onError: (err) => {
        const msg = classifyClaudeError({ cause: err, stderr: this.stderrBuf.flush(), reason: 'stdout read error' });
        this.handleClose(new Error(msg));
      },
      onEnd: () => {
        if (this.closed) return;
        if (!this.activeTurn) {
          this.close();
          return;
        }
        this.armStdoutCloseTimer();
      },
    });
  }

  private warnBounded(msg: string): void {
    if (this.warningCount < MAX_WARNINGS_PER_STREAM) {
      this.warningCount += 1;
      this.onWarning(msg);
    } else if (this.warningCount === MAX_WARNINGS_PER_STREAM) {
      this.warningCount += 1;
      this.onWarning('further NDJSON stream warnings suppressed for this session');
    }
  }

  private clearInterruptTimer(): void {
    if (this.interruptTimer) {
      clearTimeout(this.interruptTimer);
      this.interruptTimer = null;
    }
  }

  private clearStdoutCloseTimer(): void {
    if (this.stdoutCloseTimer) {
      clearTimeout(this.stdoutCloseTimer);
      this.stdoutCloseTimer = null;
    }
  }

  private armStdoutCloseTimer(): void {
    this.clearStdoutCloseTimer();
    const graceMs = Math.max(10, this.stdoutCloseGraceMs);
    this.stdoutCloseTimer = setTimeout(() => {
      this.stdoutCloseTimer = null;
      if (this.closed) return;
      if (!this.activeTurn) {
        this.close();
        return;
      }
      if (this.st.interrupted) {
        this.handleClose();
        return;
      }
      const msg = classifyClaudeError({
        streamError: this.activeTurn.output.streamError,
        stderr: this.stderrBuf.flush(),
        reason: 'stdout closed unexpectedly mid-turn',
      });
      this.handleClose(new Error(msg));
    }, graceMs);
    this.stdoutCloseTimer.unref?.();
  }

  isAlive(): boolean {
    return (
      !this.closed &&
      this.proc.exitCode == null &&
      this.proc.signalCode == null &&
      !this.proc.killed &&
      isStdinWritable(this.proc.stdin)
    );
  }

  clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => this.close(), this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  sendRaw(payload: Json): void {
    if (!this.isAlive() || !isStdinWritable(this.proc.stdin)) {
      throw new Error('claude stream-json stdin closed');
    }
    const serialized = JSON.stringify(payload) + '\n';
    try {
      this.proc.stdin!.write(serialized, (err) => {
        if (err && !this.closed) {
          if (this.st.interrupted) {
            this.handleClose();
          } else {
            const msg = classifyClaudeError({ cause: err, stderr: this.stderrBuf.flush(), reason: 'stdin write failed' });
            this.handleClose(new Error(msg));
          }
        }
      });
    } catch (err) {
      const msg = classifyClaudeError({ cause: err, stderr: this.stderrBuf.flush(), reason: 'stdin closed' });
      this.handleClose(this.st.interrupted ? undefined : new Error(msg));
      throw new Error('claude stream-json stdin closed');
    }
  }

  runTurn(turnId: string, prompt: string, output: ClaudeTurnOutput, images?: RuntimeImageInput[]): Promise<void> {
    if (!this.isAlive()) return Promise.reject(new Error('claude persistent session is closed'));
    if (this.activeTurn) return Promise.reject(new Error('claude persistent session already has an active turn'));
    this.clearIdleTimer();
    this.stderrBuf.reset();
    return new Promise<void>((resolve, reject) => {
      this.activeTurn = { turnId, output, resolve, reject };
      try {
        this.sendRaw(buildStreamUserMessage(prompt, images));
      } catch (err) {
        this.activeTurn = null;
        const wrapped = err instanceof Error ? err : new Error(String(err));
        this.handleClose(wrapped);
        reject(wrapped);
      }
    });
  }

  steer(prompt: string, images?: RuntimeImageInput[]): void {
    if (!this.isAlive() || !this.activeTurn) {
      throw new Error('No active persistent Claude turn to steer');
    }
    this.sendRaw(buildStreamUserMessage(prompt, images));
  }

  interruptActive(): void {
    const active = this.activeTurn;
    if (!active) return;
    this.clearInterruptTimer();
    if (this.isAlive()) {
      try {
        this.sendRaw({
          type: 'control_request',
          request_id: 'int-' + randomUUID().slice(0, 8),
          request: { subtype: 'interrupt' },
        });
      } catch {
        this.close();
        return;
      }
      this.interruptTimer = setTimeout(() => {
        this.interruptTimer = null;
        if (this.activeTurn === active) this.close();
      }, 1500);
      this.interruptTimer.unref?.();
    } else {
      this.close();
    }
  }

  closeWithError(err: Error): void {
    this.handleClose(err);
  }

  close(): void {
    this.handleClose();
  }

  private handleClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.clearInterruptTimer();
    this.clearStdoutCloseTimer();
    this.stopProcessEnd?.();
    this.stopProcessEnd = null;
    this.reader?.close();
    if (this.st.persistentSession === this) this.st.persistentSession = null;
    if (this.st.activeProc === this.proc) this.st.activeProc = null;

    const reason = err?.message ?? (this.st.interrupted ? 'turn interrupted' : 'claude persistent session closed');
    this.onSessionClosed(this, reason);

    const pending = this.activeTurn;
    this.activeTurn = null;
    if (pending) {
      if (this.st.interrupted) {
        pending.resolve();
      } else {
        pending.reject(err ?? new Error(reason));
      }
    }
    terminateProcessTree(this.proc);
  }

  private handleLine(line: string): void {
    const event = parseNdjsonLine(line, (bad) => {
      this.warnBounded(`ignored malformed NDJSON line: ${sanitizeBoundedExcerpt(bad, 160)}`);
    });
    if (!event) return;
    const sid = event.session_id ?? event.sessionId;
    if (typeof sid === 'string' && sid) {
      this.st.sessionId = sid;
      this.st.forkOnNextTurn = false;
    }

    if (event.type === 'control_request') {
      if (!this.closed && this.isAlive()) {
        this.onControlRequest(this, event);
      }
      return;
    }

    const active = this.activeTurn;
    if (!active) return;
    if (this.st.interrupted && event.type !== 'result') return;

    active.output.update(event);
    if (event.type === 'result') {
      this.activeTurn = null;
      this.clearInterruptTimer();
      this.clearStdoutCloseTimer();
      this.onTurnSettled(this);
      if (active.output.streamError && !this.st.interrupted) {
        const msg = classifyClaudeError({ streamError: active.output.streamError, stderr: this.stderrBuf.getText() });
        active.reject(new Error(msg));
      } else {
        this.armIdleTimer();
        active.resolve();
      }
    }
  }
}

interface ClaudeThreadState extends RuntimeStartThreadOptions {
  threadId: string;
  sessionId: string | null;
  forkOnNextTurn: boolean;
  effort?: string;
  activeProc: ChildProcess | null;
  persistentSession: ClaudePersistentSession | null;
  activeTurnId: string | null;
  mcpConfigPath: string | null;
  tempMcpConfig: boolean;
  instructionsSent: boolean;
  interrupted: boolean;
  committedUsage: UsageCounters | null;
  lastContextUsed: number;
  contextWindow?: number;
  cancel?: () => void;
}

export function resolveClaudeModelFlag(model: string): string {
  const m = String(model ?? '').trim();
  const low = m.toLowerCase();
  if (low === 'opus' || low === 'opus-5.6' || low === 'opus-5-6' || low === 'claude-opus') {
    return 'claude-opus-5-6';
  }
  if (low === 'sonnet' || low === 'sonnet-5.6' || low === 'sonnet-5-6' || low === 'claude-sonnet') {
    return 'claude-sonnet-5-6';
  }
  if (low === 'haiku' || low === 'haiku-5.5' || low === 'haiku-5-5' || low === 'claude-haiku') {
    return 'claude-haiku-5-5';
  }
  if (low === 'fable' || low === 'fable-5.2' || low === 'fable-5-2' || low === 'claude-fable') {
    return 'claude-fable-5-2';
  }
  return m || DEFAULT_CLAUDE_MODELS[0].id;
}

export function normalizeClaudeEffort(effort?: string | null): string | undefined {
  const e = String(effort ?? '').trim().toLowerCase();
  if (!e) return undefined;
  if (e === 'ultra') return 'max';
  return VALID_CLAUDE_EFFORTS.has(e) ? e : undefined;
}

function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

export function parseNdjsonLine(line: string, onMalformed?: (rawLine: string) => void): Json | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Json;
    }
    onMalformed?.(trimmed);
    return null;
  } catch {
    onMalformed?.(trimmed);
    return null;
  }
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(text).join('');
  const block = object(value);
  return text(block.text ?? block.content ?? '');
}

function finiteNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function addUsage(a: UsageCounters, b: UsageCounters): UsageCounters {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

function parseClaudeUsage(raw: unknown): UsageCounters | null {
  const u = object(raw);
  const directInput = finiteNumber(u.input_tokens ?? u.inputTokens);
  const cacheRead = finiteNumber(u.cache_read_input_tokens ?? u.cacheReadInputTokens) ?? 0;
  const cacheCreation = finiteNumber(u.cache_creation_input_tokens ?? u.cacheCreationInputTokens) ?? 0;
  const output = finiteNumber(u.output_tokens ?? u.outputTokens);
  const details = object(u.output_tokens_details);
  const thinking = finiteNumber(details.thinking_tokens ?? u.thinkingTokens ?? u.thinking_tokens) ?? 0;

  if (directInput == null && output == null && cacheRead === 0 && cacheCreation === 0) {
    return null;
  }
  const inputTokens = (directInput ?? 0) + cacheRead + cacheCreation;
  const outputTokens = output ?? 0;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: cacheRead,
    reasoningOutputTokens: thinking,
    totalTokens: inputTokens + outputTokens,
  };
}

function buildStreamUserMessage(prompt: string, images: RuntimeImageInput[] = []): Json {
  if (!images || images.length === 0) {
    return {
      type: 'user',
      message: {
        role: 'user',
        content: prompt,
      },
    };
  }
  const content: Json[] = [{ type: 'text', text: prompt }];
  for (const img of images) {
    try {
      const stat = statSync(img.path);
      if (!stat.isFile() || stat.size > 15 * 1024 * 1024) continue;
      const mimeType = img.mimeType || inferMimeType(img.path, 'image');
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: mimeType,
          data: readFileSync(img.path).toString('base64'),
        },
      });
    } catch {
      // Missing or unreadable attachment should not prevent sending the prompt.
    }
  }
  return {
    type: 'user',
    message: {
      role: 'user',
      content,
    },
  };
}

function bridgeEnv(bridge: Bridge) {
  return { AGY_SWARM_IPC_URL: bridge.ipcUrl, AGY_SWARM_WORKER_TOKEN: bridge.workerToken };
}

function bridgeServer(bridge: Bridge) {
  const script = bridge.bridgeScriptPath ?? fileURLToPath(new URL('./worker-bridge-mcp.mjs', import.meta.url));
  return { command: 'node', args: [script], env: bridgeEnv(bridge) };
}

function autoApprove(st: ClaudeThreadState): boolean {
  return (
    st.approvalPolicy === 'never' ||
    (st.approvalPolicy === 'on-request' && st.approvalsReviewer === 'auto_review')
  );
}

function interactiveApprovalsEnabled(st: ClaudeThreadState): boolean {
  return st.sandbox !== 'read-only' && !autoApprove(st);
}

function terminateProcessTree(proc: ChildProcess): void {
  const running = () => proc.exitCode == null && proc.signalCode == null && !proc.killed;
  if (!running()) return;
  const killChild = () => {
    if (!running()) return;
    try {
      if (isStdinWritable(proc.stdin)) proc.stdin!.end();
    } catch {
      /* pipe already closed */
    }
    try {
      proc.kill();
    } catch {
      /* process already gone */
    }
  };
  if (process.platform === 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      execFile(taskkill, ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, (err) => {
        if (err) killChild();
      });
      return;
    } catch {
      // Fall back to killing the direct child.
    }
  }
  killChild();
}

function onProcessEnd(
  proc: ChildProcess,
  callback: (code: number | null, signal: NodeJS.Signals | null) => void,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let fired = false;
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    proc.off('close', onClose);
    proc.off('exit', onExit);
  };
  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (fired) return;
    fired = true;
    cleanup();
    callback(code, signal);
  };
  const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
    finish(code, signal);
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (fired || timer) return;
    timer = setTimeout(finish, 250, code, signal);
    timer.unref?.();
  };
  proc.once('close', onClose);
  proc.once('exit', onExit);
  return cleanup;
}

/** Parse Claude Code's `rate_limit_event` payload into a normalized rateLimits notification. */
export function parseClaudeRateLimitEvent(infoRaw: unknown): Json | null {
  const info = object(infoRaw);
  const unified = object(info.unifiedWindows);
  const windows: Array<{ windowDurationMins: number; usedPercent: number; resetsAt: number | null }> = [];
  const seen = new Set<number>();

  const pushWin = (mins: number, winObj: Json) => {
    const util = finiteNumber(winObj.utilization);
    if (util == null || seen.has(mins)) return;
    seen.add(mins);
    const clamped = Math.max(0, Math.min(1, util));
    const resetsAt = finiteNumber(winObj.resetsAt ?? winObj.resets_at ?? info.resetsAt);
    windows.push({
      windowDurationMins: mins,
      usedPercent: round2(clamped * 100),
      resetsAt: resetsAt != null && resetsAt > 0 ? Math.round(resetsAt) : null,
    });
  };

  for (const [key, rawWin] of Object.entries(unified)) {
    const k = key.toLowerCase();
    const mins =
      k.includes('five') || k.includes('5h')
        ? 300
        : k.includes('seven') || k.includes('week') || k.includes('7d')
          ? 10080
          : 0;
    if (mins > 0) pushWin(mins, object(rawWin));
  }

  if (!seen.has(10080) && info.fastWeeklyPace && typeof info.fastWeeklyPace === 'object') {
    pushWin(10080, object(info.fastWeeklyPace));
  }
  if (windows.length === 0) {
    const rt = String(info.rateLimitType ?? '').toLowerCase();
    const mins = rt.includes('five') || rt.includes('5h') ? 300 : rt.includes('seven') || rt.includes('week') ? 10080 : 0;
    const util = finiteNumber(info.utilization);
    if (mins > 0 && util != null) {
      pushWin(mins, { utilization: util, resetsAt: info.resetsAt });
    }
  }

  if (windows.length === 0) return null;
  windows.sort((a, b) => a.windowDurationMins - b.windowDurationMins);

  return {
    limitId: 'claude',
    limitName: 'Claude',
    runtime: 'claude',
    precision: 'float',
    primary: windows[0],
    ...(windows[1] ? { secondary: windows[1] } : {}),
    rateLimitReachedType:
      info.status === 'rejected' || info.status === 'rate_limited'
        ? String(info.rateLimitType ?? 'rate_limit')
        : null,
  };
}

interface TrackedTool {
  id: string;
  name: string;
  kind: 'commandExecution' | 'fileChange' | 'mcpToolCall';
  command?: string;
  files?: Array<{ path: string; kind?: string }>;
}

function classifyTool(id: string, name: string, inputRaw: unknown): TrackedTool {
  const input = object(inputRaw);
  if (name === 'Bash' || name === 'PowerShell') {
    return {
      id,
      name,
      kind: 'commandExecution',
      command: String(input.command ?? '').trim(),
    };
  }
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit' || name === 'MultiEdit') {
    const filePath = String(input.file_path ?? input.notebook_path ?? input.path ?? '').trim();
    return {
      id,
      name,
      kind: 'fileChange',
      files: filePath ? [{ path: filePath, kind: name === 'Write' ? 'add' : 'update' }] : [],
    };
  }
  return { id, name, kind: 'mcpToolCall' };
}

function startedItemPayload(t: TrackedTool): Json {
  if (t.kind === 'commandExecution') {
    return { type: 'commandExecution', id: t.id, command: t.command ?? '' };
  }
  if (t.kind === 'fileChange') {
    return { type: 'fileChange', id: t.id, changes: t.files ?? [] };
  }
  return { type: 'mcpToolCall', id: t.id, name: t.name };
}

function completedItemPayload(t: TrackedTool, outputText: string, failed: boolean): Json {
  const status = failed ? 'failed' : 'completed';
  if (t.kind === 'commandExecution') {
    return {
      type: 'commandExecution',
      id: t.id,
      command: t.command ?? '',
      aggregatedOutput: outputText,
      status,
    };
  }
  if (t.kind === 'fileChange') {
    return {
      type: 'fileChange',
      id: t.id,
      changes: t.files ?? [],
      status,
    };
  }
  return {
    type: 'mcpToolCall',
    id: t.id,
    name: t.name,
    ...(outputText ? { output: outputText } : {}),
    status,
  };
}

class ClaudeTurnOutput {
  finalText = '';
  turnUsage: UsageCounters | null = null;
  streamError = '';
  private tools = new Map<string, TrackedTool>();
  private startedTools = new Set<string>();
  private streamedMessageIds = new Set<string>();
  private streamedThoughtMessageIds = new Set<string>();
  private thoughtBuffer = '';
  private activeBlockTypes = new Map<number, string>();

  constructor(
    private notify: Notify,
    private notifyGlobal: Notify,
    private baseUsage: UsageCounters | null = null,
    public lastContextUsed = 0,
    public contextWindow?: number,
  ) {}

  flushThought() {
    const cleaned = this.thoughtBuffer.trim();
    this.thoughtBuffer = '';
    if (cleaned) {
      this.notify('item/completed', {
        item: { type: 'reasoning', id: 'rsn-' + randomUUID().slice(0, 8), summary: [cleaned] },
      });
    }
  }

  private emitUsage(last?: Json | null) {
    const tokenUsage: Json = {};
    if (this.baseUsage || this.turnUsage) {
      tokenUsage.total = addUsage(this.baseUsage ?? EMPTY_USAGE, this.turnUsage ?? EMPTY_USAGE);
    }
    if (last) tokenUsage.last = last;
    else if (this.lastContextUsed > 0) tokenUsage.last = { totalTokens: this.lastContextUsed };
    if (this.contextWindow != null && this.contextWindow > 0) {
      tokenUsage.modelContextWindow = this.contextWindow;
    }
    if (tokenUsage.total || tokenUsage.last || tokenUsage.modelContextWindow != null) {
      this.notify('thread/tokenUsage/updated', { tokenUsage });
    }
  }

  private handleStreamEvent(wrapper: Json) {
    const ev = object(wrapper.event);
    const evType = String(ev.type ?? '');
    const apiMessageId = typeof wrapper.api_message_id === 'string' ? wrapper.api_message_id : '';

    if (evType === 'message_start') {
      const msg = object(ev.message);
      const u = parseClaudeUsage(msg.usage);
      if (u && u.totalTokens > 0) {
        this.lastContextUsed = u.totalTokens;
        this.emitUsage({ ...u });
      }
      return;
    }

    if (evType === 'content_block_start') {
      const idx = finiteNumber(ev.index) ?? -1;
      const block = object(ev.content_block);
      const bType = String(block.type ?? '');
      if (idx >= 0) this.activeBlockTypes.set(idx, bType);
      if (bType === 'tool_use') {
        this.flushThought();
        const id = String(block.id ?? randomUUID());
        const name = String(block.name ?? 'tool');
        const tracked = classifyTool(id, name, block.input);
        this.tools.set(id, tracked);
        if (!this.startedTools.has(id)) {
          this.startedTools.add(id);
          this.notify('item/started', { item: startedItemPayload(tracked) });
        }
      }
      return;
    }

    if (evType === 'content_block_delta') {
      const delta = object(ev.delta);
      const dType = String(delta.type ?? '');
      if (dType === 'text_delta') {
        const chunk = typeof delta.text === 'string' ? delta.text : '';
        if (chunk) {
          this.flushThought();
          if (apiMessageId) this.streamedMessageIds.add(apiMessageId);
          this.finalText += chunk;
          this.notify('item/agentMessage/delta', { delta: chunk });
        }
      } else if (dType === 'thinking_delta') {
        const chunk = typeof delta.thinking === 'string' ? delta.thinking : '';
        if (chunk) {
          if (apiMessageId) this.streamedThoughtMessageIds.add(apiMessageId);
          this.thoughtBuffer = (this.thoughtBuffer + chunk).slice(-12000);
          this.notify('item/reasoning/summaryTextDelta', { delta: chunk });
        }
      }
      return;
    }

    if (evType === 'content_block_stop') {
      const idx = finiteNumber(ev.index) ?? -1;
      const bType = this.activeBlockTypes.get(idx);
      this.activeBlockTypes.delete(idx);
      if (bType === 'thinking') this.flushThought();
      return;
    }

    if (evType === 'message_delta') {
      const u = parseClaudeUsage(ev.usage);
      if (u && u.totalTokens > 0) {
        this.lastContextUsed = Math.max(this.lastContextUsed, u.totalTokens);
        this.emitUsage({ ...u });
      }
    }
  }

  update(event: Json) {
    const type = String(event.type ?? '');

    if (type === 'stream_event') {
      this.handleStreamEvent(event);
      return;
    }

    if (type === 'rate_limit_event') {
      const rateLimits = parseClaudeRateLimitEvent(event.rate_limit_info);
      if (rateLimits) {
        this.notifyGlobal('account/rateLimits/updated', { rateLimits });
      }
      return;
    }

    if (type === 'assistant') {
      const message = object(event.message);
      const msgId = typeof message.id === 'string' ? message.id : '';
      const u = parseClaudeUsage(message.usage);
      if (u && u.totalTokens > 0) {
        this.lastContextUsed = u.totalTokens;
        this.emitUsage({ ...u });
      }
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const rawBlock of blocks) {
        const block = object(rawBlock);
        const bType = String(block.type ?? '');
        if (bType === 'thinking') {
          const t = typeof block.thinking === 'string' ? block.thinking : '';
          if (t && (!msgId || !this.streamedThoughtMessageIds.has(msgId))) {
            this.thoughtBuffer = (this.thoughtBuffer + t).slice(-12000);
            this.notify('item/reasoning/summaryTextDelta', { delta: t });
            this.flushThought();
          }
        } else if (bType === 'text') {
          const t = typeof block.text === 'string' ? block.text : '';
          if (t && (!msgId || !this.streamedMessageIds.has(msgId))) {
            this.flushThought();
            this.finalText += t;
            this.notify('item/agentMessage/delta', { delta: t });
          }
        } else if (bType === 'tool_use') {
          this.flushThought();
          const id = String(block.id ?? randomUUID());
          const name = String(block.name ?? 'tool');
          const tracked = classifyTool(id, name, block.input);
          this.tools.set(id, tracked);
          this.startedTools.add(id);
          this.notify('item/started', { item: startedItemPayload(tracked) });
        }
      }
      return;
    }

    if (type === 'user') {
      const message = object(event.message);
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const rawBlock of blocks) {
        const block = object(rawBlock);
        if (block.type !== 'tool_result') continue;
        const id = String(block.tool_use_id ?? block.id ?? '');
        const tracked = this.tools.get(id) ?? { id: id || randomUUID(), name: 'tool', kind: 'mcpToolCall' as const };
        this.tools.delete(id);
        this.startedTools.delete(id);
        const out = text(block.content);
        this.notify('item/completed', { item: completedItemPayload(tracked, out, Boolean(block.is_error)) });
      }
      return;
    }

    if (type === 'result') {
      this.flushThought();
      const modelUsage = object(event.modelUsage);
      for (const entry of Object.values(modelUsage)) {
        const ctx = finiteNumber(object(entry).contextWindow);
        if (ctx != null && ctx > 0) {
          this.contextWindow = ctx;
          break;
        }
      }
      const counters = parseClaudeUsage(event.usage);
      if (counters) {
        this.turnUsage = counters;
        if (this.lastContextUsed === 0 && counters.totalTokens > 0) {
          this.lastContextUsed = counters.totalTokens;
        }
      }
      if (counters || this.contextWindow != null) {
        this.emitUsage();
      }
      if (event.is_error || String(event.subtype ?? '').startsWith('error')) {
        const errList = Array.isArray(event.errors) ? event.errors.map(String).join('; ') : '';
        this.streamError =
          errList ||
          text(event.result ?? event.error ?? event.message) ||
          `claude turn failed (${String(event.subtype ?? 'error')})`;
      } else {
        const resText = text(event.result);
        if (resText && !this.finalText) {
          this.finalText = resText;
        }
      }
      return;
    }

    if (type === 'error') {
      this.streamError =
        text(event.message ?? object(event.error).message ?? event.error) || 'claude turn failed';
    }
  }
}

export class ClaudeCliClient extends EventEmitter implements WorkerRuntimeAdapter {
  readonly runtime = 'claude' as const;
  private threads = new Map<string, ClaudeThreadState>();
  private pendingControlRequests = new Map<string, PendingClaudeControlRequest>();
  private models = [...DEFAULT_CLAUDE_MODELS];
  private started = false;
  private spawnFn: typeof spawn;
  private claudeHomeDir: string;
  private persistentIdleTimeoutMs: number;
  private disablePersistent: boolean;
  private maxLineBytes: number;
  private stdoutCloseGraceMs: number;
  private onWarning: (msg: string) => void;

  constructor(
    private opts: {
      binaryInfo?: RuntimeBinaryInfo;
      spawnFn?: typeof spawn;
      claudeHomeDir?: string;
      persistentIdleTimeoutMs?: number;
      disablePersistent?: boolean;
      maxLineBytes?: number;
      stdoutCloseGraceMs?: number;
      onWarning?: (msg: string) => void;
    } = {},
  ) {
    super();
    this.spawnFn = opts.spawnFn ?? spawn;
    this.claudeHomeDir = opts.claudeHomeDir ?? join(homedir(), '.claude');
    this.persistentIdleTimeoutMs = opts.persistentIdleTimeoutMs ?? DEFAULT_PERSISTENT_IDLE_TIMEOUT_MS;
    this.disablePersistent = Boolean(opts.disablePersistent);
    this.maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_NDJSON_LINE_BYTES;
    this.stdoutCloseGraceMs = opts.stdoutCloseGraceMs ?? DEFAULT_STDOUT_CLOSE_GRACE_MS;
    this.onWarning = opts.onWarning ?? defaultDiagnosticWarning;
  }

  /** Return IDs of currently pending interactive approval requests (for diagnostics/tests). */
  getPendingControlRequestIds(): string[] {
    return [...this.pendingControlRequests.keys()];
  }

  getBinaryInfo(forceRefresh = false): RuntimeBinaryInfo {
    return this.opts.binaryInfo ?? locateClaudeBinary(forceRefresh);
  }

  isConnected(): boolean {
    return this.started && this.getBinaryInfo().available;
  }

  async ensureStarted(): Promise<void> {
    if (this.isConnected()) return;
    const info = this.getBinaryInfo();
    if (!info.available || !info.path) {
      throw new Error(
        info.error || 'Install Claude Code CLI (`claude`), sign in with Claude, or set CLAUDE_BIN.',
      );
    }
    this.started = true;
    this.refreshModelsFromLocalCatalog();
  }

  getCachedModels(): CodexModelInfo[] {
    return this.models;
  }

  async listModels(includeHidden = false): Promise<CodexModelInfo[]> {
    this.refreshModelsFromLocalCatalog();
    return includeHidden ? this.models : this.models.filter((m) => !m.hidden);
  }

  /**
   * Explicit on-demand 1-shot Haiku quota probe (invoked ONLY on explicit user Refresh when
   * Claude has no fresh quota data yet — never called on background polling timers).
   */
  async readUsageLimits(timeoutMs = 20_000): Promise<Json> {
    const info = this.getBinaryInfo();
    if (!info.available || !info.path) {
      throw new Error(info.error || 'Claude Code CLI (`claude`) is not available');
    }
    const args = [
      '-p',
      'ok',
      '--model',
      'claude-haiku-5-5',
      '--effort',
      'low',
      '--tools',
      '',
      '--max-turns',
      '1',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--output-format',
      'stream-json',
      '--verbose',
    ];
    const isCmdShim = Boolean(info.isCmdShim);
    const cmd = isCmdShim && process.platform === 'win32' ? `"${info.path}"` : info.path;

    return new Promise<Json>((resolve, reject) => {
      let proc: ChildProcess;
      try {
        proc = this.spawnFn(cmd, args, {
          env: workerEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          shell: isCmdShim,
        });
      } catch (err) {
        reject(new Error(classifyClaudeError({ cause: err })));
        return;
      }
      let settled = false;
      const stderrBuf = new BoundedStderrBuffer();
      let captured: Json | null = null;
      let warningCount = 0;
      let reader: NdjsonLineReader | null = null;
      let stdoutCloseTimer: NodeJS.Timeout | null = null;
      let stopProcessEnd: (() => void) | null = null;

      const warn = (msg: string) => {
        if (warningCount < MAX_WARNINGS_PER_STREAM) {
          warningCount += 1;
          this.onWarning(msg);
        }
      };

      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (stdoutCloseTimer) {
          clearTimeout(stdoutCloseTimer);
          stdoutCloseTimer = null;
        }
        stopProcessEnd?.();
        stopProcessEnd = null;
        reader?.close();
        terminateProcessTree(proc);
        if (err) reject(err);
        else if (captured) resolve(captured);
        else reject(new Error(classifyClaudeError({ stderr: stderrBuf.flush(), reason: 'did not emit rate_limit_event' })));
      };

      const timer = setTimeout(() => done(new Error(`claude usage probe timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();

      proc.stderr?.on('error', () => {});
      proc.stderr?.on('data', (c: Buffer | string) => {
        stderrBuf.push(c);
      });
      proc.stderr?.once('end', () => {
        stderrBuf.flush();
      });
      proc.once('error', (err) => done(new Error(classifyClaudeError({ cause: err, stderr: stderrBuf.flush() }))));

      if (!proc.stdout) {
        done(new Error('Claude usage probe stdout unavailable'));
        return;
      }

      reader = new NdjsonLineReader(proc.stdout, {
        maxLineBytes: this.maxLineBytes,
        onLine: (line) => {
          const ev = parseNdjsonLine(line, (bad) => warn(`ignored malformed usage probe NDJSON: ${sanitizeBoundedExcerpt(bad, 120)}`));
          if (ev && ev.type === 'rate_limit_event') {
            const parsed = parseClaudeRateLimitEvent(ev.rate_limit_info);
            if (parsed) {
              captured = parsed;
              done();
            }
          }
        },
        onOversizedLine: (dropped, limit) => warn(`dropped oversized usage probe line (${dropped} > ${limit} bytes)`),
        onError: (err) => done(new Error(classifyClaudeError({ cause: err, stderr: stderrBuf.flush() }))),
        onEnd: () => {
          if (settled) return;
          if (captured) {
            done();
            return;
          }
          const graceMs = Math.max(10, this.stdoutCloseGraceMs);
          stdoutCloseTimer = setTimeout(() => {
            stdoutCloseTimer = null;
            if (settled) return;
            done(
              new Error(
                classifyClaudeError({
                  stderr: stderrBuf.flush(),
                  reason: 'usage probe stdout closed unexpectedly before emitting rate_limit_event',
                }),
              ),
            );
          }, graceMs);
          stdoutCloseTimer.unref?.();
        },
      });

      stopProcessEnd = onProcessEnd(proc, (code, signal) => {
        reader?.flush();
        setImmediate(() => {
          if (captured) done();
          else done(new Error(classifyClaudeError({ stderr: stderrBuf.flush(), exitCode: code, signal })));
        });
      });
    });
  }

  /**
   * Read Claude Code's local model-catalog cache (when present) to enrich defaults with
   * accurate effort levels and newly released main models without spawning any subprocess.
   */
  private refreshModelsFromLocalCatalog(): void {
    const catalogDir = join(this.claudeHomeDir, 'cache', 'model-catalog');
    if (!existsSync(catalogDir)) return;
    try {
      const files = readdirSync(catalogDir)
        .filter((f) => f.endsWith('-cc.json'))
        .map((f) => {
          const p = join(catalogDir, f);
          return { path: p, mtime: statSync(p).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length === 0) return;

      const parsed = JSON.parse(readFileSync(files[0].path, 'utf8')) as Json;
      const rawModels = Array.isArray(object(object(parsed.catalog).config).models)
        ? (object(object(parsed.catalog).config).models as Json[])
        : [];
      if (rawModels.length === 0) return;

      const byId = new Map<string, CodexModelInfo>(DEFAULT_CLAUDE_MODELS.map((m) => [m.id, { ...m }]));
      for (const raw of rawModels) {
        const id = typeof raw.id === 'string' ? raw.id.trim() : '';
        if (!id || raw.disabled || raw.section === 'deprecated') continue;
        const isMain = raw.section === 'main';
        const rt = object(raw.runtime);
        const efforts = Array.isArray(rt.effort_levels)
          ? (rt.effort_levels as unknown[]).map(String).filter((e) => VALID_CLAUDE_EFFORTS.has(e))
          : [];
        const defaultEff = typeof rt.default_effort === 'string' ? rt.default_effort : '';
        const existing = byId.get(id);
        if (existing) {
          if (efforts.length > 0) existing.supportedReasoningEfforts = efforts;
          continue;
        }
        if (!isMain) continue;
        byId.set(id, {
          id,
          displayName: typeof raw.name === 'string' && raw.name.trim() ? `Claude ${raw.name.trim()}` : id,
          description: 'Available via Claude Code CLI subscription',
          runtime: 'claude',
          isDefault: false,
          hidden: false,
          defaultReasoningEffort: defaultEff || 'medium',
          supportedReasoningEfforts: efforts.length > 0 ? efforts : ['low', 'medium', 'high', 'xhigh', 'max'],
        });
      }
      this.models = [...byId.values()];
    } catch {
      // Catalog cache is optional; fall back to DEFAULT_CLAUDE_MODELS.
    }
  }

  /**
   * Detect external local Claude Code sessions (e.g. T3 Code, standalone CLI) by inspecting
   * recent mtime updates on `~/.claude/projects/<project>/<session>.jsonl` without reading tokens/credentials.
   */
  probeExternalActiveSessions(nowMs = Date.now(), activeWindowMs = 90_000): {
    activeCount: number;
    earliestRecentStart: number | null;
  } {
    const projectsDir = join(this.claudeHomeDir, 'projects');
    if (!existsSync(projectsDir)) return { activeCount: 0, earliestRecentStart: null };
    const ownSessionIds = new Set<string>();
    for (const st of this.threads.values()) {
      if (st.sessionId) ownSessionIds.add(st.sessionId);
    }

    let activeCount = 0;
    let earliestRecentStart: number | null = null;
    try {
      const dirs = readdirSync(projectsDir);
      for (const dirName of dirs) {
        const subDir = join(projectsDir, dirName);
        let dirStat;
        try {
          dirStat = statSync(subDir);
        } catch {
          continue;
        }
        if (!dirStat.isDirectory()) continue;
        if (nowMs - dirStat.mtimeMs > 15 * 60_000) continue;
        let files: string[];
        try {
          files = readdirSync(subDir);
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.endsWith('.jsonl')) continue;
          const sid = f.slice(0, -6);
          if (ownSessionIds.has(sid)) continue;
          try {
            const st = statSync(join(subDir, f));
            if (nowMs - st.mtimeMs <= activeWindowMs) {
              activeCount += 1;
              const startCandidate =
                st.birthtimeMs > 0 && nowMs - st.birthtimeMs <= 45 * 60_000 ? st.birthtimeMs : st.mtimeMs;
              if (earliestRecentStart === null || startCandidate < earliestRecentStart) {
                earliestRecentStart = startCandidate;
              }
            }
          } catch {
            continue;
          }
        }
      }
    } catch {
      // Non-fatal filesystem inspection
    }
    return { activeCount, earliestRecentStart };
  }

  private clearPendingControlRequests(
    predicate: (pending: PendingClaudeControlRequest) => boolean,
    reason: string,
  ): void {
    for (const [rpcId, pending] of [...this.pendingControlRequests.entries()]) {
      if (!predicate(pending)) continue;
      this.pendingControlRequests.delete(rpcId);
      this.emit('serverRequestCancelled', {
        id: rpcId,
        runtime: this.runtime,
        threadId: pending.threadId,
        turnId: pending.turnId,
        requestId: pending.requestId,
        reason,
      });
    }
  }

  /** Respond to a pending Claude `--permission-prompt-tool=stdio` control_request. */
  respondToServerRequest(id: string | number, result: Record<string, unknown>): void {
    const key = String(id);
    const entry = this.pendingControlRequests.get(key);
    if (!entry) return;
    this.pendingControlRequests.delete(key);
    if (!entry.session.isAlive()) {
      if (!entry.session.closed && entry.session.proc.exitCode == null && entry.session.proc.signalCode == null) {
        entry.session.closeWithError(new Error('Claude stdin closed while delivering approval response'));
      }
      return;
    }

    const decision = typeof result.decision === 'string' ? result.decision : '';
    const hasPermissions =
      result.permissions && typeof result.permissions === 'object' && Object.keys(result.permissions as Json).length > 0;
    const allow =
      decision === 'accept' ||
      decision === 'acceptForSession' ||
      (!decision && (hasPermissions || result.behavior === 'allow'));
    const forSession = decision === 'acceptForSession' || result.scope === 'session';

    const inner: Json = allow
      ? {
          behavior: 'allow',
          updatedInput: entry.input,
          ...(forSession && entry.permissionSuggestions.length > 0
            ? { updatedPermissions: entry.permissionSuggestions }
            : {}),
        }
      : {
          behavior: 'deny',
          message: typeof result.message === 'string' ? result.message : 'Declined by user',
        };

    try {
      entry.session.sendRaw({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: entry.requestId,
          response: inner,
        },
      });
    } catch {
      entry.session.closeWithError(new Error('Claude stdin closed while delivering approval response'));
    }
  }

  respondErrorToServerRequest(id: string | number, _code: number, message: string): void {
    this.respondToServerRequest(id, { decision: 'decline', message });
  }

  private handleControlRequest(st: ClaudeThreadState, session: ClaudePersistentSession, ev: Json): void {
    const requestId = typeof ev.request_id === 'string' ? ev.request_id : '';
    const req = object(ev.request);
    if (!requestId) return;

    if (req.subtype !== 'can_use_tool') {
      try {
        session.sendRaw({
          type: 'control_response',
          response: { subtype: 'error', request_id: requestId, error: `Unsupported control subtype: ${String(req.subtype ?? '')}` },
        });
      } catch {
        session.close();
      }
      return;
    }

    const toolName = String(req.tool_name ?? req.display_name ?? 'tool');
    const input = object(req.input);
    const suggestions = Array.isArray(req.permission_suggestions)
      ? (req.permission_suggestions as unknown[]).map(object)
      : [];

    // Always auto-allow internal swarm bridge MCP tools or threads configured for auto-approve
    if (toolName.startsWith('mcp__swarm__') || autoApprove(st)) {
      try {
        session.sendRaw({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: { behavior: 'allow', updatedInput: input },
          },
        });
      } catch {
        session.close();
      }
      return;
    }

    const rpcId = `claude-ctl:${requestId}`;
    this.pendingControlRequests.set(rpcId, {
      session,
      threadId: st.threadId,
      turnId: st.activeTurnId ?? '',
      requestId,
      input,
      permissionSuggestions: suggestions,
    });

    let method = 'item/permissions/requestApproval';
    let command: string | undefined;
    let reason = String(req.description ?? '').trim();
    if (toolName === 'Bash' || toolName === 'PowerShell') {
      method = 'item/commandExecution/requestApproval';
      command = String(input.command ?? '').trim() || toolName;
    } else if (/^(Edit|Write|NotebookEdit|MultiEdit)$/.test(toolName)) {
      method = 'item/fileChange/requestApproval';
      const filePath = String(input.file_path ?? input.notebook_path ?? input.path ?? '').trim();
      reason = reason || (filePath ? `${toolName} ${filePath}` : toolName);
    } else {
      reason = reason ? `${toolName}: ${reason}` : toolName;
    }

    const serverReq: JsonRpcServerRequest = {
      id: rpcId,
      method,
      params: {
        runtime: 'claude',
        threadId: st.threadId,
        turnId: st.activeTurnId ?? '',
        toolName,
        ...(command ? { command } : {}),
        ...(reason ? { reason } : {}),
        input,
        permissions: suggestions,
      },
    };
    this.emit('serverRequest', serverReq);
  }

  async startThread(opts: RuntimeStartThreadOptions) {
    return this.resumeThread({ ...opts, threadId: 'claude-' + randomUUID().slice(0, 12) });
  }

  async forkThread(opts: RuntimeForkOrResumeOptions & Pick<RuntimeStartThreadOptions, 'workerBridge' | 'nodePath'>) {
    await this.ensureStarted();
    const source = this.threads.get(opts.threadId);
    const parentSessionId = source?.sessionId ?? (!opts.threadId.startsWith('claude-') ? opts.threadId : null);
    const newThreadId = 'claude-' + randomUUID().slice(0, 12);
    const bridge = opts.workerBridge ?? source?.workerBridge;
    const st: ClaudeThreadState = {
      threadId: newThreadId,
      sessionId: parentSessionId,
      forkOnNextTurn: Boolean(parentSessionId),
      model: opts.model ?? source?.model ?? DEFAULT_CLAUDE_MODELS[0].id,
      effort: source?.effort,
      cwd: opts.cwd ?? source?.cwd ?? process.cwd(),
      sandbox: opts.sandbox ?? source?.sandbox ?? 'workspace-write',
      approvalPolicy: opts.approvalPolicy ?? source?.approvalPolicy ?? 'on-request',
      approvalsReviewer: opts.approvalsReviewer ?? source?.approvalsReviewer,
      developerInstructions: opts.developerInstructions ?? source?.developerInstructions,
      nodePath: opts.nodePath ?? source?.nodePath,
      workerBridge: bridge,
      activeProc: null,
      persistentSession: null,
      activeTurnId: null,
      mcpConfigPath: bridge?.mcpConfigPath ?? null,
      tempMcpConfig: false,
      instructionsSent: Boolean(parentSessionId && !opts.developerInstructions),
      interrupted: false,
      committedUsage: null,
      lastContextUsed: source?.lastContextUsed ?? 0,
      contextWindow: source?.contextWindow,
    };
    this.prepareMcpConfig(st, bridge);
    this.threads.set(newThreadId, st);
    return { threadId: newThreadId };
  }

  async resumeThread(
    opts: RuntimeForkOrResumeOptions & Pick<RuntimeStartThreadOptions, 'workerBridge' | 'nodePath'>,
  ) {
    await this.ensureStarted();
    const { threadId } = opts;
    const prev = this.threads.get(threadId);
    if (prev?.activeTurnId) throw new Error('Cannot resume an active Claude thread');
    const bridge = opts.workerBridge ?? prev?.workerBridge;
    const st: ClaudeThreadState = {
      threadId,
      sessionId: prev?.sessionId ?? (threadId.startsWith('claude-') ? null : threadId),
      forkOnNextTurn: false,
      model: opts.model ?? prev?.model ?? DEFAULT_CLAUDE_MODELS[0].id,
      effort: prev?.effort,
      cwd: opts.cwd ?? prev?.cwd ?? process.cwd(),
      sandbox: opts.sandbox ?? prev?.sandbox ?? 'workspace-write',
      approvalPolicy: opts.approvalPolicy ?? prev?.approvalPolicy ?? 'on-request',
      approvalsReviewer: opts.approvalsReviewer ?? prev?.approvalsReviewer,
      developerInstructions: opts.developerInstructions ?? prev?.developerInstructions,
      nodePath: opts.nodePath ?? prev?.nodePath,
      workerBridge: bridge,
      activeProc: null,
      persistentSession: null,
      activeTurnId: null,
      mcpConfigPath: bridge?.mcpConfigPath ?? null,
      tempMcpConfig: false,
      instructionsSent: Boolean(prev?.instructionsSent),
      interrupted: false,
      committedUsage: prev?.committedUsage ?? null,
      lastContextUsed: prev?.lastContextUsed ?? 0,
      contextWindow: prev?.contextWindow,
    };
    this.prepareMcpConfig(st, bridge);
    if (prev) {
      prev.persistentSession?.close();
      this.removeConfig(prev);
    }
    this.threads.set(threadId, st);
    return { threadId };
  }

  private prepareMcpConfig(st: ClaudeThreadState, bridge?: Bridge) {
    if (bridge && (!bridge.mcpConfigPath || (bridge.bridgeScriptPath && existsSync(bridge.bridgeScriptPath)))) {
      const path = join(tmpdir(), 'agy-claude-swarm-' + randomUUID() + '.json');
      const config = { mcpServers: { swarm: bridgeServer(bridge) } };
      writeFileSync(path, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
      st.mcpConfigPath = path;
      st.tempMcpConfig = true;
    }
  }

  private removeConfig(st: ClaudeThreadState) {
    if (st.tempMcpConfig && st.mcpConfigPath) rmSync(st.mcpConfigPath, { force: true });
  }

  private sessionConfigKey(st: ClaudeThreadState): string {
    return JSON.stringify([
      resolveClaudeModelFlag(st.model),
      normalizeClaudeEffort(st.effort) ?? '',
      st.cwd,
      st.sandbox,
      st.approvalPolicy,
      st.approvalsReviewer ?? '',
      st.mcpConfigPath ?? '',
    ]);
  }

  async startTurn(opts: RuntimeStartTurnOptions) {
    const { threadId } = opts;
    const st = this.threads.get(threadId);
    if (!st) throw new Error('Unknown Claude thread: ' + threadId);
    if (st.activeTurnId) throw new Error('Claude thread already has an active turn');
    const turnId = 'turn-' + randomUUID().slice(0, 8);
    st.activeTurnId = turnId;
    st.interrupted = false;
    st.model = opts.model ?? st.model;
    st.cwd = opts.cwd ?? st.cwd;
    st.effort = opts.effort ?? st.effort;

    const notify: Notify = (method, params) => {
      this.emit('notification', {
        runtime: this.runtime,
        method,
        params: { threadId, ...params },
      } satisfies RuntimeNotification);
    };
    const notifyGlobal: Notify = (method, params) => {
      this.emit('notification', {
        runtime: this.runtime,
        method,
        params,
      } satisfies RuntimeNotification);
    };
    const output = new ClaudeTurnOutput(notify, notifyGlobal, st.committedUsage, st.lastContextUsed, st.contextWindow);
    let prompt = opts.text;
    if (!st.instructionsSent && st.developerInstructions) {
      prompt = '[System / Swarm Instructions]\n' + st.developerInstructions + '\n\n---\n\n' + prompt;
    }

    notify('turn/started', { turn: { id: turnId } });
    let completedEmitted = false;
    setImmediate(async () => {
      let error: { message: string } | undefined;
      try {
        if (!st.interrupted) await this.runTurn(st, turnId, prompt, output, opts.images);
      } catch (err) {
        if (!st.interrupted) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const alreadyClassified = /^Claude\b/i.test(rawMsg);
          error = { message: alreadyClassified ? rawMsg : classifyClaudeError({ cause: err }) };
        }
      }
      if (completedEmitted) return;
      completedEmitted = true;
      const status = st.interrupted ? 'interrupted' : error ? 'failed' : 'completed';
      if (output.turnUsage) st.committedUsage = addUsage(st.committedUsage ?? EMPTY_USAGE, output.turnUsage);
      if (output.lastContextUsed > 0) st.lastContextUsed = output.lastContextUsed;
      if (output.contextWindow != null && output.contextWindow > 0) st.contextWindow = output.contextWindow;
      if (st.activeTurnId === turnId) st.activeTurnId = null;
      output.flushThought();
      const finalText = output.finalText.trim();
      if (finalText) {
        notify('item/completed', {
          item: { type: 'agentMessage', id: 'msg-' + randomUUID().slice(0, 8), text: finalText },
        });
      }
      notify('turn/completed', { turn: { id: turnId, status, error } });
    });
    return { turnId };
  }

  /**
   * Live mid-turn steering over the active persistent Claude stream-json session.
   * Injects a new user message into stdin without waiting for process teardown.
   */
  async steerTurn(params: {
    threadId: string;
    expectedTurnId: string;
    text: string;
    images?: RuntimeImageInput[];
  }): Promise<{ turnId: string }> {
    const st = this.threads.get(params.threadId);
    if (!st) throw new Error('Unknown Claude thread: ' + params.threadId);
    const session = st.persistentSession;
    if (!session || !session.isAlive() || !session.activeTurn) {
      throw new Error('Claude thread has no live persistent turn to steer');
    }
    if (params.expectedTurnId && st.activeTurnId && params.expectedTurnId !== st.activeTurnId) {
      throw new Error('Claude active turn changed before steer could be delivered');
    }
    session.steer(params.text, params.images);
    return { turnId: st.activeTurnId ?? params.expectedTurnId };
  }

  private buildArgs(st: ClaudeThreadState): string[] {
    const model = resolveClaudeModelFlag(st.model);
    const effort = normalizeClaudeEffort(st.effort);
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--model',
      model,
    ];
    if (effort) args.push('--effort', effort);
    if (st.sessionId) {
      args.push('--resume', st.sessionId);
      if (st.forkOnNextTurn) args.push('--fork-session');
    }
    if (st.mcpConfigPath) {
      args.push('--strict-mcp-config', '--mcp-config', st.mcpConfigPath);
    }

    if (st.sandbox === 'read-only') {
      args.push(
        '--permission-mode',
        'dontAsk',
        '--allowedTools',
        READ_ONLY_ALLOWED_TOOLS.join(','),
        '--disallowedTools',
        READ_ONLY_DISALLOWED_TOOLS.join(','),
      );
    } else if (autoApprove(st)) {
      args.push('--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions', '--add-dir', st.cwd);
    } else if (interactiveApprovalsEnabled(st)) {
      args.push(
        '--permission-mode',
        'manual',
        '--permission-prompt-tool',
        'stdio',
        '--allowedTools',
        'mcp__swarm__*',
        '--add-dir',
        st.cwd,
      );
    } else {
      args.push(
        '--permission-mode',
        'acceptEdits',
        '--permission-prompts',
        'none',
        '--allowedTools',
        'mcp__swarm__*',
        '--add-dir',
        st.cwd,
      );
    }

    return args;
  }

  private launch(args: string[], st: ClaudeThreadState): ChildProcess {
    const info = this.getBinaryInfo();
    if (!info.path) throw new Error(info.error || 'Missing claude binary');
    const bridge = st.workerBridge;
    const env = workerEnv();
    if (st.nodePath) env.NODE_PATH = [st.nodePath, env.NODE_PATH].filter(Boolean).join(delimiter);
    if (bridge) {
      Object.assign(env, bridgeEnv(bridge), { AGY_SWARM_ID: bridge.swarmId, AGY_SWARM_WORKER: bridge.workerName });
    }

    let command = info.path;
    if (info.isCmdShim && process.platform === 'win32') {
      command = '"' + command + '"';
      const shim = readFileSync(info.path, 'utf8');
      const entry = /"%_prog%"\s+"%dp0%[\\/]([^"]+\.[cm]?js)"\s+%\*/i.exec(shim)?.[1];
      if (entry && /SET "_prog=node"/i.test(shim)) {
        return this.spawnFn(process.execPath, [join(dirname(info.path), entry), ...args], {
          cwd: st.cwd,
          env,
          stdio: 'pipe',
          windowsHide: true,
          shell: false,
        });
      }
      args = args.map((arg) => (/[\s"]/.test(arg) ? '"' + arg.replaceAll('"', '\\"') + '"' : arg));
    }
    return this.spawnFn(command, args, {
      cwd: st.cwd,
      env,
      stdio: 'pipe',
      windowsHide: true,
      shell: info.isCmdShim ?? false,
    });
  }

  private ensurePersistentSession(st: ClaudeThreadState): ClaudePersistentSession {
    const key = this.sessionConfigKey(st);
    const existing = st.persistentSession;
    if (existing && existing.isAlive() && !st.forkOnNextTurn && existing.configKey === key) {
      existing.clearIdleTimer();
      return existing;
    }
    existing?.close();

    const args = this.buildArgs(st);
    const proc = this.launch(args, st);
    const session = new ClaudePersistentSession(
      proc,
      key,
      st,
      this.persistentIdleTimeoutMs,
      this.maxLineBytes,
      this.stdoutCloseGraceMs,
      this.onWarning,
      (sess, ev) => this.handleControlRequest(st, sess, ev),
      (sess) => this.clearPendingControlRequests((p) => p.session === sess, 'turn completed'),
      (sess, reason) => this.clearPendingControlRequests((p) => p.session === sess, reason),
    );
    st.persistentSession = session;
    st.activeProc = proc;
    return session;
  }

  private async runTurn(
    st: ClaudeThreadState,
    turnId: string,
    prompt: string,
    output: ClaudeTurnOutput,
    images?: RuntimeImageInput[],
  ): Promise<void> {
    if (this.disablePersistent) {
      await this.runOneShotTurn(st, prompt, output, images);
      return;
    }

    const session = this.ensurePersistentSession(st);
    st.instructionsSent = true;
    st.cancel = () => session.interruptActive();
    try {
      await session.runTurn(turnId, prompt, output, images);
    } finally {
      st.cancel = undefined;
    }
  }

  private runOneShotTurn(
    st: ClaudeThreadState,
    prompt: string,
    output: ClaudeTurnOutput,
    images?: RuntimeImageInput[],
  ): Promise<void> {
    const args = this.buildArgs(st);
    const proc = this.launch(args, st);
    st.activeProc = proc;
    st.instructionsSent = true;
    const wasForking = st.forkOnNextTurn;

    return new Promise((resolve, reject) => {
      let settled = false;
      const stderrBuf = new BoundedStderrBuffer();
      let warningCount = 0;
      let reader: NdjsonLineReader | null = null;
      let stdoutCloseTimer: NodeJS.Timeout | null = null;
      let stopProcessEnd: (() => void) | null = null;

      const warn = (msg: string) => {
        if (warningCount < MAX_WARNINGS_PER_STREAM) {
          warningCount += 1;
          this.onWarning(msg);
        } else if (warningCount === MAX_WARNINGS_PER_STREAM) {
          warningCount += 1;
          this.onWarning('further NDJSON stream warnings suppressed for this turn');
        }
      };

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (stdoutCloseTimer) {
          clearTimeout(stdoutCloseTimer);
          stdoutCloseTimer = null;
        }
        stopProcessEnd?.();
        stopProcessEnd = null;
        reader?.close();
        if (st.activeProc === proc) st.activeProc = null;
        st.cancel = undefined;
        terminateProcessTree(proc);
        if (error && !st.interrupted) reject(error);
        else resolve();
      };

      proc.once('error', (err) => finish(new Error(classifyClaudeError({ cause: err, stderr: stderrBuf.flush() }))));
      proc.stdin?.on('error', (err) => {
        if (settled || st.interrupted) return;
        finish(new Error(classifyClaudeError({ cause: err, stderr: stderrBuf.flush(), reason: 'stdin error' })));
      });
      proc.stderr?.on('error', () => {});
      proc.stderr?.on('data', (chunk: Buffer | string) => {
        stderrBuf.push(chunk);
      });
      proc.stderr?.once('end', () => {
        stderrBuf.flush();
      });

      stopProcessEnd = onProcessEnd(proc, (code, signal) => {
        if (settled) return;
        reader?.flush();
        const stderrText = stderrBuf.flush();
        if (st.interrupted) {
          finish();
          return;
        }
        if (code === 0 && !signal && !output.streamError) {
          finish();
        } else {
          finish(
            new Error(
              classifyClaudeError({
                streamError: output.streamError,
                stderr: stderrText,
                exitCode: code,
                signal,
              }),
            ),
          );
        }
      });

      st.cancel = () => finish();

      if (!proc.stdout) {
        finish(new Error('Claude process stdout unavailable'));
        return;
      }

      reader = new NdjsonLineReader(proc.stdout, {
        maxLineBytes: this.maxLineBytes,
        onLine: (line) => {
          if (settled || st.interrupted) return;
          const event = parseNdjsonLine(line, (bad) => warn(`ignored malformed NDJSON line: ${sanitizeBoundedExcerpt(bad, 160)}`));
          if (!event) return;
          const sid = event.session_id ?? event.sessionId;
          if (typeof sid === 'string' && sid) {
            st.sessionId = sid;
            if (wasForking) st.forkOnNextTurn = false;
          }
          output.update(event);
        },
        onOversizedLine: (droppedBytes, limit) => {
          warn(`dropped oversized NDJSON stdout line (${droppedBytes} bytes > ${limit} byte cap)`);
        },
        onError: (err) => {
          finish(new Error(classifyClaudeError({ cause: err, stderr: stderrBuf.flush(), reason: 'stdout read error' })));
        },
        onEnd: () => {
          if (settled) return;
          const graceMs = Math.max(10, this.stdoutCloseGraceMs);
          stdoutCloseTimer = setTimeout(() => {
            stdoutCloseTimer = null;
            if (settled) return;
            finish(
              new Error(
                classifyClaudeError({
                  streamError: output.streamError,
                  stderr: stderrBuf.flush(),
                  reason: 'stdout closed unexpectedly before process exit',
                }),
              ),
            );
          }, graceMs);
          stdoutCloseTimer.unref?.();
        },
      });

      try {
        if (!isStdinWritable(proc.stdin)) {
          finish(new Error(classifyClaudeError({ stderr: stderrBuf.flush(), reason: 'stdin closed before prompt write' })));
          return;
        }
        const msg = buildStreamUserMessage(prompt, images);
        proc.stdin!.write(JSON.stringify(msg) + '\n', (err) => {
          if (err && !settled && !st.interrupted) {
            finish(new Error(classifyClaudeError({ cause: err, stderr: stderrBuf.flush(), reason: 'stdin write failed' })));
          }
        });
        if (isStdinWritable(proc.stdin)) {
          proc.stdin!.end();
        }
      } catch (err) {
        finish(new Error(classifyClaudeError({ cause: err, stderr: stderrBuf.flush(), reason: 'stdin write failed' })));
      }
    });
  }

  async compactThread(threadId: string) {
    const st = this.threads.get(threadId);
    if (!st) throw new Error('Unknown Claude thread: ' + threadId);
    if (st.activeTurnId) throw new Error('Claude thread already has an active turn');
    if (!st.sessionId) return;
    await this.ensureStarted();
    const compactId = 'compact-' + randomUUID().slice(0, 8);
    st.activeTurnId = compactId;
    st.interrupted = false;
    const notify: Notify = (method, params) => {
      if (method === 'thread/tokenUsage/updated') {
        this.emit('notification', {
          runtime: this.runtime,
          method,
          params: { threadId, ...params },
        } satisfies RuntimeNotification);
      }
    };
    const notifyGlobal: Notify = (method, params) => {
      if (method === 'account/rateLimits/updated') {
        this.emit('notification', {
          runtime: this.runtime,
          method,
          params,
        } satisfies RuntimeNotification);
      }
    };
    const output = new ClaudeTurnOutput(notify, notifyGlobal, st.committedUsage, st.lastContextUsed, st.contextWindow);
    try {
      await this.runTurn(st, compactId, '/compact', output);
      if (output.turnUsage) st.committedUsage = addUsage(st.committedUsage ?? EMPTY_USAGE, output.turnUsage);
      if (output.lastContextUsed > 0) st.lastContextUsed = output.lastContextUsed;
      if (output.contextWindow != null && output.contextWindow > 0) st.contextWindow = output.contextWindow;
    } finally {
      if (st.activeTurnId === compactId) st.activeTurnId = null;
    }
  }

  async interruptTurn(threadId: string, turnId: string) {
    const st = this.threads.get(threadId);
    if (!st || st.activeTurnId !== turnId || st.interrupted) return;
    st.interrupted = true;
    st.cancel?.();
  }

  async unsubscribeThread(threadId: string) {
    const st = this.threads.get(threadId);
    if (!st) return;
    const session = st.persistentSession;
    if (st.activeTurnId) await this.interruptTurn(threadId, st.activeTurnId);
    session?.close();
    this.clearPendingControlRequests(
      (pending) => pending.threadId === threadId || (session != null && pending.session === session),
      'thread unsubscribed',
    );
    this.threads.delete(threadId);
    this.removeConfig(st);
  }

  async shutdown() {
    this.started = false;
    await Promise.all([...this.threads.keys()].map((id) => this.unsubscribeThread(id)));
    this.clearPendingControlRequests(() => true, 'client shutdown');
  }
}
