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
import {
  evaluateQuotaPosture,
  formatQuotaPostureLines,
  pickCrossFamilyReviewer,
  resolveAutoRoutingAndBudget,
} from '../src/server/quota-policy.js';
import { loadOrSyncPortfolio } from '../src/server/portfolio-sync.js';
import { PolicyStore } from '../src/server/policy-store.js';
import {
  ComputeStore,
  evaluateCloudBudgetGuard,
  isVpsCompatibleCommand,
  resolveGcpPinGroup,
} from '../src/server/compute-store.js';
import { buildExecutionPlan, parseCcRunArgs } from '../src/server/cc-run-cli.js';
import { createInitialResourcesState, renderResourcesTabHtml } from '../src/ui/resources-view.js';
import { SwarmOrchestrator } from '../src/server/orchestrator.js';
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
  assert.equal(teamRuntimeMix(['claude', 'codex']), 'codex+claude');
  assert.equal(teamRuntimeMix(['claude', 'gemini']), 'gemini+claude');
  assert.equal(teamRuntimeMix(['codex', 'gemini']), 'codex+gemini');
  assert.equal(teamRuntimeMix(['codex', 'gemini', 'claude']), 'all3');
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
    disablePersistent: true,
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

test('ClaudeCliClient persistent stream-json reuses single process, supports live steer, interactive approvals, and on-demand quota probe', async () => {
  let spawnCount = 0;
  const receivedUserMsgs: unknown[] = [];
  const receivedControlResponses: Array<Record<string, unknown>> = [];

  const persistentSpawn = ((_cmd: string, args: readonly string[]) => {
    spawnCount += 1;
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
      pid: 5100 + spawnCount,
      kill() {
        (proc as unknown as { killed: boolean }).killed = true;
        stdout.end();
        stderr.end();
        (proc as unknown as { exitCode: number }).exitCode = 0;
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
        return true;
      },
    });

    // On-demand quota probe path (--max-turns 1)
    if (args.includes('--max-turns')) {
      setImmediate(() => {
        stdout.write(
          JSON.stringify({
            type: 'rate_limit_event',
            rate_limit_info: {
              status: 'allowed',
              unifiedWindows: {
                five_hour: { utilization: 0.1, resetsAt: 1798800000, status: 'allowed' },
                seven_day: { utilization: 0.42, resetsAt: 1798819200, status: 'allowed' },
              },
            },
          }) +
            '\n' +
            JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK' }) +
            '\n',
        );
        if (!stdout.writableEnded) stdout.end();
        (proc as unknown as { exitCode: number }).exitCode = 0;
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
      return proc;
    }

    let buf = '';
    let turnNum = 0;
    stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.type === 'user') {
          receivedUserMsgs.push(msg);
          const content = String((msg.message as { content?: string })?.content ?? '');
          if (content.includes('STEER_NOW')) {
            // Live steer arrived during active turn 1 -> emit result completing turn 1
            stdout.write(
              JSON.stringify({
                type: 'result',
                subtype: 'success',
                is_error: false,
                session_id: 'sess-persist-1',
                result: 'Steered and completed!',
                usage: { input_tokens: 40, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 20 },
              }) + '\n',
            );
            continue;
          }
          turnNum += 1;
          if (turnNum === 1) {
            stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-persist-1', model: 'claude-opus-5-6' }) + '\n');
            // 1) Internal swarm MCP tool must auto-allow without escalating to host
            stdout.write(
              JSON.stringify({
                type: 'control_request',
                request_id: 'req-mcp-1',
                request: { subtype: 'can_use_tool', tool_name: 'mcp__swarm__swarm_post', input: { text: 'hi' } },
              }) + '\n',
            );
            // 2) Write tool under escalate must escalate to host as serverRequest
            stdout.write(
              JSON.stringify({
                type: 'control_request',
                request_id: 'req-write-1',
                request: {
                  subtype: 'can_use_tool',
                  tool_name: 'Write',
                  input: { file_path: 'demo.txt', content: 'hello' },
                  permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
                },
              }) + '\n',
            );
          } else {
            // Turn 2 on SAME persistent process
            stdout.write(
              JSON.stringify({
                type: 'result',
                subtype: 'success',
                is_error: false,
                session_id: 'sess-persist-1',
                result: 'Turn 2 reused process!',
                usage: { input_tokens: 30, cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 15 },
              }) + '\n',
            );
          }
        } else if (msg.type === 'control_response') {
          receivedControlResponses.push(msg);
        }
      }
    });
    return proc;
  }) as unknown as typeof spawn;

  const client = new ClaudeCliClient({
    binaryInfo: { runtime: 'claude', available: true, path: '/fake/claude', version: '2.1.358', source: 'test' },
    spawnFn: persistentSpawn,
    claudeHomeDir: join(tmpdir(), 'nonexistent-claude-persist-' + Date.now()),
  });

  const serverReqs: Array<{ id: string | number; method: string; params: Record<string, unknown> }> = [];
  const approvalArrived = new Promise<{ id: string | number; method: string; params: Record<string, unknown> }>((resolve) => {
    client.on('serverRequest', (req) => {
      serverReqs.push(req);
      resolve(req);
    });
  });

  const waitDone = (threadId: string) =>
    new Promise<RuntimeNotification>((resolve) => {
      const h = (ev: RuntimeNotification) => {
        if (ev.method === 'turn/completed' && ev.params.threadId === threadId) {
          client.off('notification', h);
          resolve(ev);
        }
      };
      client.on('notification', h);
    });

  const { threadId } = await client.startThread({
    model: 'claude-opus-5-6',
    cwd: process.cwd(),
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });

  const done1 = waitDone(threadId);
  const { turnId } = await client.startTurn({ threadId, text: 'Start turn 1', effort: 'medium' });

  // Wait for escalated Write approval (internal mcp__swarm__ should have auto-allowed!)
  const req = await approvalArrived;
  assert.equal(serverReqs.length, 1);
  assert.equal(req.method, 'item/fileChange/requestApproval');
  assert.equal(req.params.runtime, 'claude');

  // Approve for session -> verify updatedPermissions forwarded
  client.respondToServerRequest(req.id, { decision: 'acceptForSession' });

  // Send live steer while turn 1 is still open!
  await client.steerTurn({ threadId, expectedTurnId: turnId, text: 'STEER_NOW finish up' });
  await done1;

  // Verify both auto-allowed MCP response and host-approved Write response arrived on stdin
  assert.equal(receivedControlResponses.length, 2);
  const writeResp = receivedControlResponses.find(
    (r) => (r.response as { request_id?: string })?.request_id === 'req-write-1',
  );
  assert.ok(writeResp);
  const inner = (writeResp.response as { response?: Record<string, unknown> })?.response;
  assert.equal(inner?.behavior, 'allow');
  assert.ok(Array.isArray(inner?.updatedPermissions));

  // Turn 2 with identical config MUST reuse the exact same persistent child process!
  const done2 = waitDone(threadId);
  await client.startTurn({ threadId, text: 'Second turn same process', effort: 'medium' });
  await done2;
  assert.equal(spawnCount, 1);
  assert.equal(receivedUserMsgs.length, 3); // turn1 + live steer + turn2

  // On-demand quota probe spawns 1-shot minimal probe and parses 5h + 7d windows
  const limits = await client.readUsageLimits();
  assert.equal(limits.limitId, 'claude');
  assert.equal((limits.primary as { usedPercent: number }).usedPercent, 10);
  assert.equal((limits.secondary as { usedPercent: number }).usedPercent, 42);
  assert.equal(spawnCount, 2);

  await client.shutdown();
});

test('resolveAutoRoutingAndBudget enforces Opus 5.6 medium in normal builder, steps down in conservation, and blocks/reroutes in survival', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-routing-'));
  try {
    const tracker = new QuotaTracker(dir);
    const nowMs = Date.UTC(2026, 11, 26, 15, 0, 0);
    // Claude 60% left (NORMAL_OPTIMIZED), Gemini 30% left (CONSERVATION), Codex 15% left (CRITICAL_SURVIVAL)
    tracker.recordSparseNotification(
      {
        rateLimits: parseClaudeRateLimitEvent({
          status: 'allowed',
          unifiedWindows: { seven_day: { utilization: 0.4, resetsAt: Math.floor(nowMs / 1000) + 5 * 86400 } },
        }),
      },
      nowMs,
    );
    tracker.recordGeminiUsageResponse(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [{ id: 'g-w', window: 'weekly', remaining_fraction: 0.3, reset_time: new Date(nowMs + 8 * 3600_000).toISOString() }],
          },
        ],
      },
      nowMs,
    );
    tracker.recordReadResponse(
      {
        rateLimits: {
          limitId: 'codex',
          primary: { windowDurationMins: 10080, usedPercent: 85, resetsAt: Math.floor(nowMs / 1000) + 4 * 86400 },
        },
      },
      nowMs,
    );
    const snap = tracker.getSnapshot(nowMs);

    // 1) runtime="auto" + modelTier="builder" picks healthiest (claude) -> claude-opus-5-6 (medium)!
    const d1 = resolveAutoRoutingAndBudget({
      quota: snap,
      availableRuntimes: ['codex', 'gemini', 'claude'],
      requestedRuntime: 'auto',
      modelTier: 'builder',
      budgetGuard: 'enforce',
    });
    assert.equal(d1.runtime, 'claude');
    assert.equal(d1.model, 'claude-opus-5-6');
    assert.equal(d1.effort, 'medium');
    assert.equal(d1.blockedReason, undefined);

    // 2) Explicitly requesting Codex (CRITICAL_SURVIVAL) without explicit model under enforce -> reroutes to Claude!
    const d2 = resolveAutoRoutingAndBudget({
      quota: snap,
      availableRuntimes: ['codex', 'gemini', 'claude'],
      requestedRuntime: 'codex',
      modelTier: 'builder',
      budgetGuard: 'enforce',
    });
    assert.equal(d2.runtime, 'claude');
    assert.equal(d2.reroutedFrom, 'codex');
    assert.ok(d2.warnings.some((w) => w.includes('Rerouted from codex')));

    // 3) Explicitly requesting Codex with explicit model under enforce -> blocked unless priority="p0"
    const d3 = resolveAutoRoutingAndBudget({
      quota: snap,
      availableRuntimes: ['codex', 'gemini', 'claude'],
      requestedRuntime: 'codex',
      requestedModel: 'gpt-6.3-astra',
      budgetGuard: 'enforce',
    });
    assert.ok(d3.blockedReason?.includes('CRITICAL_SURVIVAL_MODE'));

    const d3p0 = resolveAutoRoutingAndBudget({
      quota: snap,
      availableRuntimes: ['codex', 'gemini', 'claude'],
      requestedRuntime: 'codex',
      requestedModel: 'gpt-6.3-astra',
      budgetGuard: 'enforce',
      priority: 'p0',
    });
    assert.equal(d3p0.blockedReason, undefined);
    assert.equal(d3p0.runtime, 'codex');

    // 4) Claude in CONSERVATION_MODE steps builder down from Opus 5.6 -> Sonnet 5.6 (medium) and caps <=2 active
    tracker.recordSparseNotification(
      {
        rateLimits: parseClaudeRateLimitEvent({
          status: 'allowed',
          unifiedWindows: { seven_day: { utilization: 0.72, resetsAt: Math.floor(nowMs / 1000) + 5 * 86400 } },
        }),
      },
      nowMs + 1000,
    );
    const snapCons = tracker.getSnapshot(nowMs + 1000);
    const d4 = resolveAutoRoutingAndBudget({
      quota: snapCons,
      availableRuntimes: ['claude'],
      requestedRuntime: 'claude',
      modelTier: 'builder',
      budgetGuard: 'enforce',
      activeCountByRuntime: { claude: 1 },
    });
    assert.equal(d4.model, 'claude-sonnet-5-6');
    assert.equal(d4.effort, 'medium');

    const d5 = resolveAutoRoutingAndBudget({
      quota: snapCons,
      availableRuntimes: ['claude'],
      requestedRuntime: 'claude',
      modelTier: 'builder',
      budgetGuard: 'enforce',
      activeCountByRuntime: { claude: 2 },
    });
    assert.ok(d5.blockedReason?.includes('CONSERVATION_MODE'));

    // 5) pickCrossFamilyReviewer refuses same runtime family and picks distinct family
    assert.throws(
      () =>
        pickCrossFamilyReviewer({
          authorRuntime: 'claude',
          availableRuntimes: ['claude', 'codex'],
          preferredRuntime: 'claude',
        }),
      /must differ from author runtime/,
    );
    const picked = pickCrossFamilyReviewer({
      authorRuntime: 'claude',
      availableRuntimes: ['claude', 'gemini', 'codex'],
      quota: snap,
    });
    assert.equal(picked?.runtime, 'gemini'); // Codex is CRITICAL_SURVIVAL, so Gemini wins!
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('completion_gate.crossFamilyReview triggers blind cross-family audit, auto-retries on FAIL, and passes on PASS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cf-gate-'));
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const orch = new SwarmOrchestrator({ dataDir: join(dir, 'data'), defaultWorkspaceDir: ws });
  try {
    // Mock Claude author runtime (2 turns) & Codex blind reviewer runtime (attempt 1 FAIL, attempt 2 PASS)
    let authorTurns = 0;
    let reviewAttempts = 0;
    const claudeAny = orch.claude as unknown as Record<string, unknown>;
    claudeAny.getBinaryInfo = () => ({ runtime: 'claude', available: true, path: '/fake/claude', version: '2.1.358', source: 'test' });
    claudeAny.isConnected = () => true;
    claudeAny.ensureStarted = async () => {};
    claudeAny.getCachedModels = () => DEFAULT_CLAUDE_MODELS;
    claudeAny.startThread = async () => ({ threadId: 'claude-author-1' });
    claudeAny.startTurn = async ({ threadId }: { threadId: string }) => {
      authorTurns += 1;
      const turnId = `author-turn-${authorTurns}`;
      setImmediate(() => {
        orch.claude.emit('notification', { runtime: 'claude', method: 'turn/started', params: { threadId, turn: { id: turnId } } });
        orch.claude.emit('notification', {
          runtime: 'claude',
          method: 'item/completed',
          params: { threadId, item: { type: 'agentMessage', id: `m-${authorTurns}`, text: `Implementation attempt ${authorTurns}` } },
        });
        orch.claude.emit('notification', {
          runtime: 'claude',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed' } },
        });
      });
      return { turnId };
    };
    claudeAny.unsubscribeThread = async () => {};

    const codexAny = orch.codex as unknown as Record<string, unknown>;
    codexAny.getBinaryInfo = () => ({ runtime: 'codex', available: true, path: '/fake/codex', version: '0.180.0', source: 'test' });
    codexAny.isConnected = () => true;
    codexAny.ensureStarted = async () => {};
    codexAny.startThread = async () => ({ threadId: `codex-review-${reviewAttempts + 1}` });
    codexAny.startTurn = async ({ threadId }: { threadId: string }) => {
      reviewAttempts += 1;
      const verdictText =
        reviewAttempts === 1
          ? 'VERDICT: FAIL\n- Missing null check in parser.'
          : 'VERDICT: PASS\n- Null check added and verified.';
      setImmediate(() => {
        orch.codex.emit('notification', { method: 'turn/started', params: { threadId, turn: { id: `rev-${reviewAttempts}` } } });
        orch.codex.emit('notification', {
          method: 'item/completed',
          params: { threadId, item: { type: 'agentMessage', id: `rm-${reviewAttempts}`, text: verdictText } },
        });
        orch.codex.emit('notification', {
          method: 'turn/completed',
          params: { threadId, turn: { id: `rev-${reviewAttempts}`, status: 'completed' } },
        });
      });
      return { turnId: `rev-${reviewAttempts}` };
    };
    codexAny.unsubscribeThread = async () => {};

    const swarm = orch.initSwarm({ title: 'Cross-Family Gate Test', workspaceDir: ws });
    await orch.spawnWorkers({
      swarmId: swarm.id,
      name: 'builder',
      runtime: 'claude',
      model: 'claude-opus-5-6',
      brief: 'Implement parser',
      completionGate: {
        crossFamilyReview: { enabled: true, runtime: 'codex', rubric: 'Check null safety' },
        maxRetries: 2,
      },
    });

    // Wait for both attempts to settle
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const m = orch.store.getMember(swarm.id, 'builder');
      if (m && m.gateStatus === 'passed' && m.status === 'waiting') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const finalMember = orch.store.getMember(swarm.id, 'builder');
    assert.equal(authorTurns, 2);
    assert.equal(reviewAttempts, 2);
    assert.equal(finalMember?.gateStatus, 'passed');
    assert.equal(finalMember?.gateRetries, 1);
    assert.equal(finalMember?.status, 'waiting');

    const auditPosts = orch.store.getAllMessages(swarm.id).filter((m) => m.kind === 'audit');
    assert.equal(auditPosts.length, 2);
    assert.ok(auditPosts[0].text.includes('FAIL'));
    assert.ok(auditPosts[1].text.includes('PASS'));
  } finally {
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadOrSyncPortfolio loads PORTFOLIO_MANIFEST.json cleanly in read-only mode and injects live quota', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-portfolio-test-'));
  try {
    writeFileSync(
      join(dir, 'PORTFOLIO_MANIFEST.json'),
      JSON.stringify({
        schema_version: '1.0.0',
        updated_at: '2026-12-26T15:00:00Z',
        owner: 'tester',
        fronts: [
          {
            id: 'bay9',
            rank: 1,
            absorption_order: 1,
            name: 'bay9',
            category: 'Producto',
            status: 'ready_to_absorb',
            migration_label: 'Listo para absorber ya',
            primary_repo: dir,
            owned_scope: ['productos/bay9/**'],
            external_inflight: { t3_claude_sessions: 0, codex_desktop_threads: 0 },
            worktree_audit: { source: 'test', total: 1, dirty: 0, ahead_unmerged: 0, highlights: ['clean'] },
            recommended_swarm: {
              lead: 'gemini-4-neon (medium)',
              builders: ['claude-opus-5-6 (medium)', 'claude-sonnet-5-6 (medium)'],
              qa_cross_family: 'gpt-6.3-astra (high)',
              cheap_discovery: 'claude-haiku-5-5 (low)',
            },
            next_action: 'Ready',
            kickoff_prompt: 'Start bay9',
          },
        ],
      }),
    );

    const res = await loadOrSyncPortfolio({ refresh: false, hqDir: dir });
    assert.equal(res.available, true);
    assert.equal(res.refreshed, false);
    assert.equal(res.manifest?.fronts.length, 1);
    assert.equal(res.manifest?.fronts[0].id, 'bay9');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PolicyStore persists custom thresholds, guard default, and tier models live without rebuild', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-policy-store-'));
  try {
    const store = new PolicyStore(dir);
    const initial = store.get();
    assert.equal(initial.defaultBudgetGuard, 'off');
    assert.equal(initial.bands.conservationThresholdPct, 40);
    assert.equal(initial.bands.criticalThresholdPct, 20);
    assert.equal(initial.normalModels.claude.builder.model, 'claude-opus-5-6');
    assert.equal(initial.conservationModels.claude.builder.model, 'claude-sonnet-5-6');

    // Save custom policy (including critical >= conservation which must auto-clamp safely)
    const updated = store.update({
      defaultBudgetGuard: 'enforce',
      runtimePriority: ['codex', 'claude', 'gemini'],
      bands: {
        conservationThresholdPct: 55,
        criticalThresholdPct: 60,
        conservationMaxActiveWorkers: 3,
        preResetWindowMins: 60,
        preResetMinRemainingPct: 15,
      },
      normalModels: {
        claude: { builder: { model: 'claude-sonnet-5-6', effort: 'high' } },
      },
    });

    assert.equal(updated.defaultBudgetGuard, 'enforce');
    assert.deepEqual(updated.runtimePriority, ['codex', 'claude', 'gemini']);
    assert.equal(updated.bands.conservationThresholdPct, 55);
    assert.equal(updated.bands.criticalThresholdPct, 54); // clamped below conservation
    assert.equal(updated.bands.conservationMaxActiveWorkers, 3);
    assert.equal(updated.normalModels.claude.builder.model, 'claude-sonnet-5-6');
    assert.equal(updated.normalModels.claude.builder.effort, 'high');

    // Update critical threshold to 25% so 52% remaining sits cleanly in CONSERVATION_MODE (26%..55%)
    store.update({ bands: { criticalThresholdPct: 25 } });

    // Reload from a fresh PolicyStore instance to prove disk persistence
    const reloaded = new PolicyStore(dir).get();
    assert.equal(reloaded.defaultBudgetGuard, 'enforce');
    assert.equal(reloaded.bands.conservationThresholdPct, 55);
    assert.equal(reloaded.bands.criticalThresholdPct, 25);
    assert.equal(reloaded.normalModels.claude.builder.model, 'claude-sonnet-5-6');

    // Verify resolveAutoRoutingAndBudget honors the custom policy (e.g. 52% left now triggers CONSERVATION_MODE!)
    const tracker = new QuotaTracker(dir);
    const nowMs = Date.UTC(2026, 11, 26, 15, 0, 0);
    tracker.recordSparseNotification(
      {
        rateLimits: parseClaudeRateLimitEvent({
          status: 'allowed',
          unifiedWindows: { seven_day: { utilization: 0.48, resetsAt: Math.floor(nowMs / 1000) + 5 * 86400 } },
        }),
      },
      nowMs,
    );
    const snap = tracker.getSnapshot(nowMs);
    const posture = evaluateQuotaPosture(snap, reloaded);
    assert.equal(posture.runtimes.claude.band, 'CONSERVATION_MODE'); // 52% <= custom 55%!

    const decision = resolveAutoRoutingAndBudget({
      quota: snap,
      availableRuntimes: ['claude'],
      requestedRuntime: 'auto',
      modelTier: 'builder',
      policy: reloaded,
    });
    assert.equal(decision.model, 'claude-sonnet-5-6');
    assert.equal(decision.effort, 'medium');

    // Reset restores factory defaults
    const reset = store.reset();
    assert.equal(reset.defaultBudgetGuard, 'off');
    assert.equal(reset.bands.conservationThresholdPct, 40);
    assert.equal(reset.normalModels.claude.builder.model, 'claude-opus-5-6');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ComputeStore manages compute.json, reads live GCP state/spend, enforces global leases & L4/budget guardrails, and routes workloads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compute-store-'));
  const gcpDir = join(dir, 'gcp');
  const placaDir = join(gcpDir, 'placa');
  const useDir = join(gcpDir, 'use');
  const wantDir = join(gcpDir, 'want');
  mkdirSync(placaDir, { recursive: true });
  mkdirSync(useDir, { recursive: true });
  mkdirSync(wantDir, { recursive: true });
  try {
    const now = new Date();
    const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    writeFileSync(join(gcpDir, 'state'), '26/12 15:23 up, used by brielu, USD 50.00 this month\n');
    writeFileSync(join(gcpDir, 'size'), '16\n');
    writeFileSync(join(gcpDir, 'zone'), 'us-central1-a\n');
    writeFileSync(join(gcpDir, 'rate'), '0.35\n');
    writeFileSync(join(wantDir, 'brielu'), '');
    writeFileSync(join(placaDir, 'state'), '26/12 15:22 none: nobody asks, USD 50.00 this month\n');
    writeFileSync(join(placaDir, 'rate'), '0.56\n');
    // 600 min * $0.50/h = $5.00 + 6000 min * $0.45/h = $45.00 => $50.00
    writeFileSync(join(useDir, ym), '600 25T10:00 brielu 0.50\n6000 26T10:00 aethelion 0.45\n');

    const store = new ComputeStore(join(dir, 'data'), {
      gcpDir,
      remoteRunCacheDir: join(dir, 'rr'),
      brieluCacheDir: join(dir, 'brielu'),
      a3dQueueDir: join(dir, 'a3d'),
    });

    const snap = store.getSnapshot();
    assert.equal(snap.cloud.gcpCpu.status, 'up');
    assert.equal(snap.cloud.gcpCpu.vcpu, 16);
    assert.equal(snap.cloud.monthlySpendUsd, 50);
    assert.deepEqual(snap.cloud.gcpCpu.activeRequesters, ['brielu']);

    // 1) Global lease capacity enforcement on local-browser (cap = 1)
    const l1 = store.acquireLease({ pool: 'local-browser', project: 'bay9', holder: 'qa-1', tool: 'antigravity', ttlSeconds: 300 });
    assert.equal(l1.acquired, true);
    const l2 = store.acquireLease({ pool: 'local-browser', project: 'brielu', holder: 'qa-2', tool: 't3', ttlSeconds: 300 });
    assert.equal(l2.acquired, false);
    assert.ok(l2.reason?.includes('ocupado'));

    // 2) GPU L4 denied for bay9 (allowGpuL4=false), allowed for mmorpg-assets-3d (allowGpuL4=true)
    const lGpuBay9 = store.acquireLease({ pool: 'gcp-gpu', project: 'bay9', holder: 'try-l4', tool: 'cli' });
    assert.equal(lGpuBay9.acquired, false);
    assert.ok(lGpuBay9.reason?.includes('no tiene habilitado'));

    const lGpuAeth = store.acquireLease({ pool: 'gcp-gpu', project: 'mmorpg-assets-3d', holder: 'aeth-l4', tool: 'codex' });
    assert.equal(lGpuAeth.acquired, true);

    // 3) Route recommendations match policy (heavy-gpu -> gcp-gpu for Aethelion, heavy-cpu -> gcp-cpu for bay9)
    const recGpu = store.recommendRoute('mmorpg-assets-3d', 'heavy-gpu');
    assert.equal(recGpu.target, 'gcp-gpu');
    assert.equal(recGpu.allowed, false); // because aeth-l4 holds the exclusive slot!

    const recCpu = store.recommendRoute('bay9', 'heavy-cpu');
    assert.equal(recCpu.target, 'gcp-cpu');
    assert.equal(recCpu.allowed, true);

    // 4) Release lease & verify persistence of updated compute.json (cloudPaused blocks cloud leases)
    assert.equal(store.releaseLease(l1.lease!.id).released, true);
    assert.equal(store.releaseLease(lGpuAeth.lease!.id).released, true);

    const updated = store.updateConfig({
      projects: snap.config.projects.map((p) => (p.id === 'bay9' ? { ...p, cloudPaused: true } : p)),
    });
    assert.equal(updated.projects.find((p) => p.id === 'bay9')?.cloudPaused, true);
    const lPaused = store.acquireLease({ pool: 'gcp-cpu', project: 'bay9', holder: 'build-1', tool: 'antigravity' });
    assert.equal(lPaused.acquired, false);
    assert.ok(lPaused.reason?.includes('cloud pausado'));

    // Reload from disk to prove persistence
    const reloaded = new ComputeStore(join(dir, 'data'), { gcpDir });
    assert.equal(reloaded.getConfig().projects.find((p) => p.id === 'bay9')?.cloudPaused, true);

    // 5) Real promo-credit balance guard tightens effective hard stop across months & blocks at buffer or expiration
    reloaded.updateConfig({
      projects: reloaded.getConfig().projects.map((p) => (p.id === 'bay9' ? { ...p, cloudPaused: false } : p)),
      cloudBudget: {
        monthlyCapUsd: 200,
        hardStopUsd: 190,
        creditsOnly: true,
        promoCreditsRemainingUsd: 253.24,
        promoCreditsBaselineSpendUsd: 50,
        promoCreditsSafetyBufferUsd: 13.24,
        promoCreditsExpiresAt: '2027-03-11',
        promoCreditsObservedAt: '2026-12-26',
      },
    });
    const snapNow = reloaded.getSnapshot();
    assert.equal(snapNow.budgetGuard.promoEnabled, true);
    assert.equal(snapNow.budgetGuard.estimatedCreditsRemainingUsd, 253.24);
    assert.equal(snapNow.budgetGuard.safeCreditsSpendableNowUsd, 240);
    assert.equal(snapNow.budgetGuard.effectiveMonthlyHardStopUsd, 190);
    assert.equal(snapNow.budgetGuard.blocked, false);

    // Simulate another month having spent USD 210 cumulative since baseline -> only 43.24 left -> safe spendable = 30 -> effective hard stop tightens to 80 (50 + 30)
    writeFileSync(join(useDir, '2027-01'), '12600 10T10:00 aethelion 1.00\n'); // 210 USD
    const snapTight = reloaded.getSnapshot();
    assert.equal(snapTight.cloud.cumulativeSpendUsd, 260);
    assert.equal(snapTight.budgetGuard.estimatedCreditsRemainingUsd, 43.24);
    assert.equal(snapTight.budgetGuard.safeCreditsSpendableNowUsd, 30);
    assert.equal(snapTight.budgetGuard.effectiveMonthlyHardStopUsd, 80);
    assert.equal(snapTight.budgetGuard.blocked, false);

    // Simulate another USD 30 spent -> hits safety buffer (13.24 left, 0 spendable) -> blocks cloud leases!
    writeFileSync(join(useDir, '2027-02'), '1800 05T10:00 brielu 1.00\n'); // 30 USD
    const blockedLease = reloaded.acquireLease({ pool: 'gcp-cpu', project: 'bay9', holder: 'over-credit', tool: 'cli' });
    assert.equal(blockedLease.acquired, false);
    assert.ok(blockedLease.reason?.includes('Créditos promocionales'));

    // Expiration date guard blocks even if credits remain
    const expiredGuard = evaluateCloudBudgetGuard(
      snapNow.cloud,
      reloaded.getConfig().cloudBudget,
      Date.parse('2027-03-12T00:00:01Z'),
    );
    assert.equal(expiredGuard.expired, true);
    assert.equal(expiredGuard.blocked, true);
    assert.ok(expiredGuard.blockReason?.includes('vencidos'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cc-run parses both `--` and `<repo> <cmd>` syntax and builds bounded local cgroup & cloud plans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cc-run-test-'));
  const fakeHome = join(dir, 'home');
  const brieluDir = join(fakeHome, '.cache', 'brielu-v3');
  mkdirSync(brieluDir, { recursive: true });
  writeFileSync(join(brieluDir, 'remoto.sh'), '#!/bin/bash\n');
  try {
    const store = new ComputeStore(join(dir, 'data'), { gcpDir: join(dir, 'gcp') });
    const config = store.getConfig();

    // 1) Brielu heavy-cpu routes to remoto.sh when available
    const brieluParsed = parseCcRunArgs(
      ['brielu', 'heavy-cpu', '--repo', '/repos/brielu', '--', 'npm', 'test'],
      '/tmp',
    );
    const brieluPlan = buildExecutionPlan({
      parsed: brieluParsed,
      recommendation: store.recommendRoute('brielu', 'heavy-cpu'),
      config,
      homeDir: fakeHome,
    });
    assert.equal(brieluPlan.target, 'gcp-cpu');
    assert.equal(brieluPlan.pool, 'gcp-cpu');
    assert.equal(brieluPlan.bin, join(fakeHome, '.cache', 'brielu-v3', 'remoto.sh'));
    assert.deepEqual(brieluPlan.args, ['/repos/brielu', 'npm test']);

    // 2) Aethelion heavy-gpu routes to remote-run --placa, forwards --traer, and warns when --traer is omitted
    const aethWithTraer = parseCcRunArgs(
      ['mmorpg-assets-3d', 'heavy-gpu', '--traer', 'out/renders/', '--repo', '/repos/aeth', '--', 'python', 'render.py'],
      '/tmp',
    );
    const aethPlan = buildExecutionPlan({
      parsed: aethWithTraer,
      recommendation: store.recommendRoute('mmorpg-assets-3d', 'heavy-gpu'),
      config,
      homeDir: fakeHome,
    });
    assert.equal(aethPlan.target, 'gcp-gpu');
    assert.equal(aethPlan.pool, 'gcp-gpu');
    assert.equal(aethPlan.bin, join(fakeHome, '.local', 'bin', 'remote-run'));
    assert.deepEqual(aethPlan.args, ['--placa', '--traer', 'out/renders', '/repos/aeth', 'python render.py']);
    assert.equal(aethPlan.warnings.some((w) => w.includes('sin --traer')), false);

    const aethNoTraer = parseCcRunArgs(
      ['mmorpg-assets-3d', 'heavy-gpu', '/repos/aeth', 'python render.py'],
      '/tmp',
    );
    const aethNoTraerPlan = buildExecutionPlan({
      parsed: aethNoTraer,
      recommendation: store.recommendRoute('mmorpg-assets-3d', 'heavy-gpu'),
      config,
      homeDir: fakeHome,
    });
    assert.equal(aethNoTraerPlan.warnings.some((w) => w.includes('sin --traer')), true);

    // 3) Forced VPS target dispatches to remote-run --vps (compat `<repo> '<cmd>'` syntax)
    const vpsParsed = parseCcRunArgs(
      ['bay9', 'heavy-cpu', '--target', 'vps', '/repos/kernel', 'dotnet test'],
      '/tmp',
    );
    const vpsPlan = buildExecutionPlan({
      parsed: vpsParsed,
      recommendation: store.recommendRoute('bay9', 'heavy-cpu'),
      config,
      homeDir: fakeHome,
    });
    assert.equal(vpsPlan.target, 'vps');
    assert.equal(vpsPlan.pool, 'vps');
    assert.deepEqual(vpsPlan.args, ['--vps', '/repos/kernel', 'dotnet test']);

    // 4) Local execution wraps in systemd-run user cgroup with project CPU%/RAM caps and SwapMax=0
    const localParsed = parseCcRunArgs(
      ['bay9', 'light', '--target', 'local', '--repo', '/repos/kernel', '--', 'npm', 'test'],
      '/tmp',
    );
    const localPlan = buildExecutionPlan({
      parsed: localParsed,
      recommendation: store.recommendRoute('bay9', 'light'),
      config,
      homeDir: fakeHome,
      systemdAvailable: true,
    });
    assert.equal(localPlan.target, 'local');
    assert.equal(localPlan.pool, 'local-build');
    assert.equal(localPlan.bin, '/usr/bin/systemd-run');
    assert.ok(localPlan.args.includes('CPUQuota=400%'));
    assert.ok(localPlan.args.includes('MemoryMax=6G'));
    assert.ok(localPlan.args.includes('MemorySwapMax=0'));
    assert.ok(localPlan.args.includes('OOMPolicy=continue'));
    assert.equal(localPlan.cgroup?.enabled, true);

    // 5) Fallback to nice -n 10 when systemd user bus is unavailable
    const fallbackPlan = buildExecutionPlan({
      parsed: localParsed,
      recommendation: store.recommendRoute('bay9', 'light'),
      config,
      homeDir: fakeHome,
      systemdAvailable: false,
    });
    assert.equal(fallbackPlan.bin, '/usr/bin/nice');
    assert.deepEqual(fallbackPlan.args, ['-n', '10', 'npm', 'test']);
    assert.equal(fallbackPlan.cgroup?.enabled, false);
    assert.ok(fallbackPlan.warnings.some((w) => w.includes('nice -n 10')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ComputeStore isolates gcp-cpu leases by CPU pin (0-9 vs 10-15), auto-spills VPS-compatible jobs, tracks waiters, and sets SIN_GOOGLE=1 for VPS', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compute-pins-'));
  const gcpDir = join(dir, 'gcp');
  const rrDir = join(dir, 'rr');
  mkdirSync(join(gcpDir, 'placa'), { recursive: true });
  mkdirSync(join(gcpDir, 'use'), { recursive: true });
  mkdirSync(rrDir, { recursive: true });
  writeFileSync(join(gcpDir, 'state'), '26/12 17:30 up, used by brielu, USD 51.00 this month\n');
  writeFileSync(join(gcpDir, 'size'), '16\n');
  writeFileSync(join(gcpDir, 'zone'), 'us-central1-a\n');
  writeFileSync(join(gcpDir, 'rate'), '0.35\n');
  try {
    const store = new ComputeStore(join(dir, 'data'), {
      gcpDir,
      remoteRunCacheDir: rrDir,
      brieluCacheDir: join(dir, 'brielu'),
      a3dQueueDir: join(dir, 'a3d'),
    });

    const cfg = store.getConfig();
    assert.equal(resolveGcpPinGroup('brielu', cfg), '0-9');
    assert.equal(resolveGcpPinGroup('bay9', cfg), '10-15');
    assert.equal(resolveGcpPinGroup('mmorpg-assets-3d', cfg), '10-15');
    assert.equal(isVpsCompatibleCommand('npm test'), true);
    assert.equal(isVpsCompatibleCommand('go test ./...'), true);
    assert.equal(isVpsCompatibleCommand('python3 scripts/check-audio-assets.py'), true);
    assert.equal(isVpsCompatibleCommand('dotnet test Bay9.sln'), false);
    assert.equal(isVpsCompatibleCommand('cd productos/bay9 && bash scripts/probar.sh'), false);

    // Fill pin 0-9 (brielu, cap = 3)
    for (let i = 1; i <= 3; i++) {
      const r = store.acquireLease({ pool: 'gcp-cpu', project: 'brielu', holder: `remoto-${i}`, tool: 'remoto' });
      assert.equal(r.acquired, true);
      assert.equal(r.lease?.pinGroup, '0-9');
    }
    // 4th brielu lease on 0-9 is rejected, while bay9 & aethelion on 10-15 are NOT blocked!
    const brielu4 = store.acquireLease({ pool: 'gcp-cpu', project: 'brielu', holder: 'remoto-4', tool: 'remoto' });
    assert.equal(brielu4.acquired, false);
    assert.ok(brielu4.reason?.includes('pin 0-9'));

    const bay9Lease = store.acquireLease({ pool: 'gcp-cpu', project: 'bay9', holder: 'cc-run-1', tool: 'antigravity' });
    assert.equal(bay9Lease.acquired, true);
    assert.equal(bay9Lease.lease?.pinGroup, '10-15');

    // Auto-spillover for brielu (pin 0-9 full, allowVps=true, Node command) -> vps!
    const brieluSpill = store.recommendRoute('brielu', 'heavy-cpu', { command: 'npm test' });
    assert.equal(brieluSpill.target, 'vps');
    assert.equal(brieluSpill.pool, 'vps');
    assert.equal(brieluSpill.spilledOverFrom, 'gcp-cpu');
    assert.equal(brieluSpill.allowed, true);

    // Fill remaining 3 lanes on pin 10-15 (total 4/4 on 10-15)
    for (let i = 2; i <= 4; i++) {
      assert.equal(
        store.acquireLease({ pool: 'gcp-cpu', project: 'bay9', holder: `cc-run-${i}`, tool: 'antigravity' }).acquired,
        true,
      );
    }

    // Now pin 10-15 is full: Go/Python spill to VPS, but dotnet/Godot stay on gcp-cpu, and allowVps=false stays on gcp-cpu
    const kernelSpill = store.recommendRoute('fabricas-kernel', 'heavy-cpu', { command: 'go test ./...' });
    assert.equal(kernelSpill.target, 'vps');
    assert.equal(kernelSpill.spilledOverFrom, 'gcp-cpu');

    const bay9PySpill = store.recommendRoute('bay9', 'heavy-cpu', { command: 'python3 scripts/check-audio-assets.py' });
    assert.equal(bay9PySpill.target, 'vps');

    const bay9Dotnet = store.recommendRoute('bay9', 'heavy-cpu', { command: 'dotnet test Bay9.sln' });
    assert.equal(bay9Dotnet.target, 'gcp-cpu');
    assert.equal(bay9Dotnet.allowed, false);

    const aethNoVps = store.recommendRoute('mmorpg-assets-3d', 'heavy-cpu', { command: 'python3 build.py' });
    assert.equal(aethNoVps.target, 'gcp-cpu');
    assert.equal(aethNoVps.allowed, false);

    // VPS execution plan always injects SIN_GOOGLE=1 so remote-run --vps targets Carbon VPS directly
    const vpsParsed = parseCcRunArgs(['fabricas-kernel', 'heavy-cpu', '--repo', '/repos/kernel', '--', 'go', 'test', './...'], '/tmp');
    const vpsPlan = buildExecutionPlan({
      parsed: vpsParsed,
      recommendation: kernelSpill,
      config: cfg,
      homeDir: join(dir, 'home'),
    });
    assert.equal(vpsPlan.target, 'vps');
    assert.equal(vpsPlan.env?.SIN_GOOGLE, '1');

    // Explicit --target vps with dotnet warns clearly
    const forcedDotnetVps = parseCcRunArgs(['bay9', 'heavy-cpu', '--target', 'vps', '--repo', '/repos/kernel', '--', 'dotnet', 'test'], '/tmp');
    const forcedPlan = buildExecutionPlan({
      parsed: forcedDotnetVps,
      recommendation: bay9Dotnet,
      config: cfg,
      homeDir: join(dir, 'home'),
    });
    assert.equal(forcedPlan.env?.SIN_GOOGLE, '1');
    assert.ok(forcedPlan.warnings.some((w) => w.includes('sin .NET ni Godot')));

    // Live waiter queue tracking + Resources UI rendering
    const waiter = store.registerWaiter({
      pool: 'gcp-cpu',
      project: 'bay9',
      holder: 'bay9-master-arch',
      tool: 'antigravity',
      pid: process.pid,
      command: 'gcp-cpu: dotnet test',
      waitSeconds: 300,
    });
    const snap = store.getSnapshot();
    assert.equal(snap.gcpCpuPins['0-9'].used, 3);
    assert.equal(snap.gcpCpuPins['0-9'].capacity, 3);
    assert.equal(snap.gcpCpuPins['10-15'].used, 4);
    assert.equal(snap.gcpCpuPins['10-15'].capacity, 4);
    assert.equal(snap.gcpCpuPins['10-15'].queued, 1);
    assert.equal(snap.poolStatus['gcp-cpu'].queued, 1);
    assert.equal(snap.waiters.length, 1);

    const uiState = createInitialResourcesState();
    uiState.data = snap;
    uiState.draft = snap.config;
    const html = renderResourcesTabHtml(uiState);
    assert.ok(html.includes('0–9: 3/3'));
    assert.ok(html.includes('10–15: 4/4 (+1 cola)'));
    assert.ok(html.includes('COLA · gcp-cpu (10-15)'));
    assert.ok(html.includes('cloudBudget.gcpBrieluLanes'));

    assert.equal(store.unregisterWaiter(waiter.id).removed, true);
    assert.equal(store.getSnapshot().waiters.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
