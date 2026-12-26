import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcess, spawn } from 'node:child_process';
import {
  ClaudeCliClient,
  normalizeClaudeEffort,
  parseClaudeRateLimitEvent,
  resolveClaudeModelFlag,
} from '../src/server/claude-client.js';
import { evaluateQuotaPosture, formatQuotaPostureLines } from '../src/server/quota-policy.js';
import { QuotaTracker } from '../src/server/quota-tracker.js';
import {
  DEFAULT_CLAUDE_MODELS,
  defaultEffortForModel,
  inferRuntimeFromModel,
  normalizeRuntime,
  type RuntimeNotification,
} from '../src/server/runtime-adapter.js';
import { UsageAnalyticsStore } from '../src/server/usage-analytics.js';
import { teamRuntimeMix } from '../src/sidecar-ui/neural-graph.js';

function fakeClaudeProcess(
  onSpawn: (args: string[], stdinText: string) => { lines: string[]; exitCode?: number; stderr?: string },
): typeof spawn {
  return ((_cmd: string, args: readonly string[]) => {
    const proc = new EventEmitter() as unknown as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(proc, {
      stdin,
      stdout,
      stderr,
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      pid: 4242,
      kill() {
        (proc as unknown as { killed: boolean }).killed = true;
        return true;
      },
    });
    let inputBuf = '';
    stdin.on('data', (chunk) => {
      inputBuf += chunk.toString('utf8');
    });
    stdin.on('end', () => {
      const outcome = onSpawn([...args], inputBuf);
      setImmediate(() => {
        if (outcome.stderr) stderr.write(outcome.stderr);
        for (const l of outcome.lines) stdout.write(l + '\n');
        stdout.end();
        stderr.end();
        const code = outcome.exitCode ?? 0;
        (proc as unknown as { exitCode: number }).exitCode = code;
        proc.emit('exit', code, null);
        proc.emit('close', code, null);
      });
    });
    return proc;
  }) as unknown as typeof spawn;
}

test('runtime-adapter infers Claude models, aliases, defaults, and mixed team badges', () => {
  assert.equal(inferRuntimeFromModel('claude-opus-5-6'), 'claude');
  assert.equal(inferRuntimeFromModel('claude-sonnet-5-6'), 'claude');
  assert.equal(inferRuntimeFromModel('claude-haiku-5-5'), 'claude');
  assert.equal(inferRuntimeFromModel('opus'), 'claude');
  assert.equal(inferRuntimeFromModel('sonnet'), 'claude');
  assert.equal(inferRuntimeFromModel('haiku'), 'claude');
  assert.equal(inferRuntimeFromModel('gemini-4-neon'), 'gemini');
  assert.equal(inferRuntimeFromModel('gpt-6.3-astra'), 'codex');

  assert.equal(resolveClaudeModelFlag('opus'), 'claude-opus-5-6');
  assert.equal(resolveClaudeModelFlag('sonnet'), 'claude-sonnet-5-6');
  assert.equal(resolveClaudeModelFlag('haiku'), 'claude-haiku-5-5');
  assert.equal(resolveClaudeModelFlag('claude-opus-5-6'), 'claude-opus-5-6');

  assert.equal(normalizeClaudeEffort('ultra'), 'max');
  assert.equal(normalizeClaudeEffort('xhigh'), 'xhigh');
  assert.equal(normalizeClaudeEffort('bogus'), undefined);
  assert.equal(defaultEffortForModel('claude-opus-5-6'), 'high');
  assert.equal(defaultEffortForModel('claude-sonnet-5-6'), 'medium');
  assert.equal(normalizeRuntime('claude'), 'claude');
  assert.equal(normalizeRuntime('gemini'), 'gemini');
  assert.equal(normalizeRuntime(undefined), 'codex');

  assert.equal(DEFAULT_CLAUDE_MODELS.length, 3);
  assert.equal(teamRuntimeMix(['claude', 'claude']), 'claude');
  assert.equal(teamRuntimeMix(['claude', 'codex']), 'mixed');
  assert.equal(teamRuntimeMix(['claude', 'gemini']), 'mixed');
});

test('parseClaudeRateLimitEvent normalizes unifiedWindows and fastWeeklyPace', () => {
  const parsed = parseClaudeRateLimitEvent({
    status: 'allowed',
    resetsAt: 1798819200,
    rateLimitType: 'seven_day',
    unifiedWindows: {
      five_hour: { utilization: 0.1234, resetsAt: 1798800000, status: 'allowed' },
      seven_day: { utilization: 0.4567, resetsAt: 1798819200, status: 'allowed' },
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.limitId, 'claude');
  assert.equal(parsed.runtime, 'claude');
  assert.equal(parsed.precision, 'float');
  assert.deepEqual(parsed.primary, { windowDurationMins: 300, usedPercent: 12.34, resetsAt: 1798800000 });
  assert.deepEqual(parsed.secondary, { windowDurationMins: 10080, usedPercent: 45.67, resetsAt: 1798819200 });

  const fallback = parseClaudeRateLimitEvent({
    status: 'rejected',
    rateLimitType: 'seven_day',
    fastWeeklyPace: { utilization: 1, resetsAt: 1798819200 },
  });
  assert.ok(fallback);
  assert.equal(fallback.rateLimitReachedType, 'seven_day');
  assert.deepEqual(fallback.primary, { windowDurationMins: 10080, usedPercent: 100, resetsAt: 1798819200 });
});

test('ClaudeCliClient streams deltas without duplication, emits tool/usage/rate-limit events, resumes, forks, and enforces read-only', async () => {
  const calls: Array<{ args: string[]; stdin: Record<string, unknown> }> = [];
  let turnIndex = 0;

  const spawnFn = fakeClaudeProcess((args, stdinText) => {
    turnIndex += 1;
    calls.push({ args, stdin: JSON.parse(stdinText.trim()) as Record<string, unknown> });

    if (args.includes('--fork-session')) {
      return {
        lines: [
          JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-forked-2', model: 'claude-sonnet-5-6' }),
          JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'sess-forked-2',
            result: 'Forked OK',
            usage: { input_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, output_tokens: 5 },
            modelUsage: { 'claude-sonnet-5-6': { contextWindow: 1000000 } },
          }),
        ],
      };
    }

    if (turnIndex === 1) {
      return {
        lines: [
          JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-claude-1', model: 'claude-opus-5-6' }),
          JSON.stringify({
            type: 'stream_event',
            api_message_id: 'msg-1',
            event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
          }),
          JSON.stringify({
            type: 'stream_event',
            api_message_id: 'msg-1',
            event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking files...' } },
          }),
          JSON.stringify({
            type: 'stream_event',
            api_message_id: 'msg-1',
            event: { type: 'content_block_stop', index: 0 },
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              id: 'msg-1',
              content: [
                { type: 'thinking', thinking: 'Checking files...' },
                { type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'npm test' } },
              ],
              usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 200, output_tokens: 40 },
            },
          }),
          JSON.stringify({
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu-bash', content: 'all passed', is_error: false }],
            },
          }),
          JSON.stringify({
            type: 'stream_event',
            api_message_id: 'msg-2',
            event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done ' } },
          }),
          JSON.stringify({
            type: 'stream_event',
            api_message_id: 'msg-2',
            event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cleanly!' } },
          }),
          // Duplicate text in full assistant envelope for msg-2 must NOT re-emit deltas
          JSON.stringify({
            type: 'assistant',
            message: {
              id: 'msg-2',
              content: [{ type: 'text', text: 'Done cleanly!' }],
              usage: { input_tokens: 120, cache_read_input_tokens: 1100, cache_creation_input_tokens: 0, output_tokens: 20 },
            },
          }),
          JSON.stringify({
            type: 'rate_limit_event',
            rate_limit_info: {
              status: 'allowed',
              resetsAt: 1798819200,
              rateLimitType: 'seven_day',
              unifiedWindows: {
                seven_day: { utilization: 0.45, resetsAt: 1798819200, status: 'allowed' },
              },
            },
          }),
          JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'sess-claude-1',
            result: 'Done cleanly!',
            usage: {
              input_tokens: 220,
              cache_read_input_tokens: 2000,
              cache_creation_input_tokens: 200,
              output_tokens: 60,
              output_tokens_details: { thinking_tokens: 15 },
            },
            modelUsage: { 'claude-opus-5-6': { contextWindow: 1000000 } },
          }),
        ],
      };
    }

    return {
      lines: [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-claude-1', model: 'claude-sonnet-5-6' }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'sess-claude-1',
          result: 'Second turn OK',
          usage: { input_tokens: 50, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 25 },
          modelUsage: { 'claude-sonnet-5-6': { contextWindow: 1000000 } },
        }),
      ],
    };
  });

  const client = new ClaudeCliClient({
    binaryInfo: { runtime: 'claude', available: true, path: '/fake/claude', version: '2.1.358', source: 'test' },
    spawnFn,
    claudeHomeDir: join(tmpdir(), 'nonexistent-claude-home-' + Date.now()),
  });

  const events: RuntimeNotification[] = [];
  client.on('notification', (ev: RuntimeNotification) => events.push(ev));

  const waitCompleted = (threadId: string) =>
    new Promise<RuntimeNotification>((resolve) => {
      const handler = (ev: RuntimeNotification) => {
        if (ev.method === 'turn/completed' && ev.params.threadId === threadId) {
          client.off('notification', handler);
          resolve(ev);
        }
      };
      client.on('notification', handler);
    });

  const { threadId } = await client.startThread({
    model: 'opus',
    cwd: process.cwd(),
    sandbox: 'read-only',
    approvalPolicy: 'never',
    developerInstructions: 'Follow swarm protocol.',
  });

  const done1 = waitCompleted(threadId);
  await client.startTurn({ threadId, text: 'Run checks', effort: 'high' });
  const end1 = await done1;
  assert.equal((end1.params.turn as { status: string }).status, 'completed');

  // Verify read-only args enforced
  assert.ok(calls[0].args.includes('--permission-mode'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(calls[0].args.includes('--disallowedTools'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--model') + 1], 'claude-opus-5-6');
  assert.equal(calls[0].args[calls[0].args.indexOf('--effort') + 1], 'high');

  // Verify deltas were NOT duplicated
  const deltas = events
    .filter((e) => e.method === 'item/agentMessage/delta')
    .map((e) => String(e.params.delta));
  assert.equal(deltas.join(''), 'Done cleanly!');

  // Verify Bash mapped to commandExecution completed
  const cmdDone = events.find(
    (e) => e.method === 'item/completed' && (e.params.item as { type?: string })?.type === 'commandExecution',
  );
  assert.ok(cmdDone);
  assert.equal((cmdDone.params.item as { command?: string }).command, 'npm test');

  // Verify rate_limit_event forwarded as account/rateLimits/updated
  const rlEv = events.find((e) => e.method === 'account/rateLimits/updated');
  assert.ok(rlEv);
  assert.equal((rlEv.params.rateLimits as { limitId?: string }).limitId, 'claude');

  // Verify second turn uses --resume with hot-swapped model
  const done2 = waitCompleted(threadId);
  await client.startTurn({ threadId, text: 'Follow-up', model: 'sonnet', effort: 'medium' });
  await done2;
  assert.ok(calls[1].args.includes('--resume'));
  assert.equal(calls[1].args[calls[1].args.indexOf('--resume') + 1], 'sess-claude-1');
  assert.equal(calls[1].args[calls[1].args.indexOf('--model') + 1], 'claude-sonnet-5-6');

  // Verify native forkThread passes --resume + --fork-session
  const { threadId: forkedId } = await client.forkThread({ threadId, model: 'claude-sonnet-5-6' });
  const doneFork = waitCompleted(forkedId);
  await client.startTurn({ threadId: forkedId, text: 'Work on slice 2' });
  await doneFork;
  assert.ok(calls[2].args.includes('--resume'));
  assert.ok(calls[2].args.includes('--fork-session'));

  await client.shutdown();
});

test('QuotaTracker, UsageAnalyticsStore, and evaluateQuotaPosture support Claude and recommend healthiest runtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-claude-quota-'));
  try {
    const tracker = new QuotaTracker(dir);
    const analytics = new UsageAnalyticsStore(dir);
    const nowMs = Date.UTC(2026, 11, 26, 15, 0, 0);
    tracker.attachAnalytics(analytics, () => ({ isLocal: true, isSwarmOnly: true }));

    // Codex at 85% used (15% left, resets in 4 days -> CRITICAL_SURVIVAL_MODE)
    tracker.recordReadResponse(
      {
        rateLimits: {
          limitId: 'codex',
          limitName: 'Codex',
          planType: 'pro',
          primary: { windowDurationMins: 300, usedPercent: 30, resetsAt: Math.floor(nowMs / 1000) + 3 * 3600 },
          secondary: { windowDurationMins: 10080, usedPercent: 85, resetsAt: Math.floor(nowMs / 1000) + 4 * 86400 },
        },
      },
      nowMs,
    );

    // Gemini at 70% used (30% left, resets in 8h -> CONSERVATION_MODE)
    tracker.recordGeminiUsageResponse(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.30, reset_time: new Date(nowMs + 8 * 3600_000).toISOString() },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.95, reset_time: new Date(nowMs + 4 * 3600_000).toISOString() },
            ],
          },
        ],
      },
      nowMs,
    );

    // Claude at 45% used (55% left, resets in 5 days -> NORMAL_OPTIMIZED, healthiest!)
    const claudeRl = parseClaudeRateLimitEvent({
      status: 'allowed',
      unifiedWindows: {
        seven_day: { utilization: 0.45, resetsAt: Math.floor(nowMs / 1000) + 5 * 86400, status: 'allowed' },
      },
    });
    tracker.recordSparseNotification({ rateLimits: claudeRl }, nowMs);
    analytics.recordTokenDelta('claude', { input: 20_000, cachedInput: 12_000, output: 4_000, reasoning: 500, total: 24_000, turns: 1 }, { isSwarmOnly: true, atMs: nowMs });

    const snap = tracker.getSnapshot(nowMs);
    assert.equal(snap.claudeAvailable, true);
    assert.equal(snap.claude?.windows[0].usedPercent, 45);
    assert.equal(snap.claude?.windows[0].remainingPercent, 55);

    const posture = evaluateQuotaPosture(snap);
    assert.equal(posture.runtimes.codex.band, 'CRITICAL_SURVIVAL_MODE');
    assert.equal(posture.runtimes.gemini.band, 'CONSERVATION_MODE');
    assert.equal(posture.runtimes.claude.band, 'NORMAL_OPTIMIZED');
    assert.equal(posture.healthiestRuntime, 'claude');
    assert.deepEqual(posture.constrainedRuntimes, ['codex', 'gemini']);

    const lines = formatQuotaPostureLines(snap);
    assert.ok(lines[0].includes('Healthiest runtime: claude'));

    // Now simulate PRE_RESET_SURGE on Gemini (25 min left to reset with 30% remaining)
    const surgeSnap = tracker.getSnapshot(nowMs + 7.5 * 3600_000);
    const surgePosture = evaluateQuotaPosture(surgeSnap);
    assert.equal(surgePosture.runtimes.gemini.band, 'PRE_RESET_SURGE');
    assert.equal(surgePosture.healthiestRuntime, 'gemini');
    assert.deepEqual(surgePosture.surgeRuntimes, ['gemini']);

    // Verify UsageAnalyticsStore returns Claude totals & buckets
    const report = analytics.queryAnalytics({
      granularity: 'day',
      nowMs,
      quota: snap,
      machineActivity: {
        codex: { active: false, swarmWorkers: 0, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null },
        gemini: { active: false, swarmWorkers: 0, externalSessions: 0, lastActiveAt: null, sessionStartedAt: null },
        claude: { active: true, swarmWorkers: 1, externalSessions: 0, lastActiveAt: new Date(nowMs).toISOString(), sessionStartedAt: null },
        checkedAt: new Date(nowMs).toISOString(),
      },
    });
    assert.equal(report.totals.claude?.tokens.total, 24_000);
    assert.equal(report.totals.claude?.tokens.uncachedInput, 8_000);
    assert.ok(report.weeklyCycles.claude && report.weeklyCycles.claude.length >= 1);

    // Verify external Claude session detection helper
    const fakeClaudeHome = join(dir, 'claude-home');
    const projDir = join(fakeClaudeHome, 'projects', 'demo-proj');
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, 'ext-session-abc.jsonl'), '{"type":"assistant"}\n');
    const claudeClient = new ClaudeCliClient({ claudeHomeDir: fakeClaudeHome });
    const ext = claudeClient.probeExternalActiveSessions(Date.now());
    assert.equal(ext.activeCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
