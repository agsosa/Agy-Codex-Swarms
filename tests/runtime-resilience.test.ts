import assert from 'node:assert/strict';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  AgyCliClient,
  NdjsonLineReader as AgyNdjsonLineReader,
  classifyAgyError,
} from '../src/server/agy-client.js';
import {
  ClaudeCliClient,
  NdjsonLineReader as ClaudeNdjsonLineReader,
  classifyClaudeError,
} from '../src/server/claude-client.js';
import type { RuntimeNotification } from '../src/server/runtime-adapter.js';

interface MockChildProcess extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  killCalls: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  pid: number;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

function createMockProc(opts: { autoEmitOnKill?: boolean; pid?: number } = {}): MockChildProcess {
  const autoEmit = opts.autoEmitOnKill ?? false;
  const proc = new EventEmitter() as MockChildProcess;
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.killCalls = 0;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.pid = opts.pid ?? 7000;
  proc.kill = (sig?: NodeJS.Signals | number) => {
    proc.killCalls += 1;
    if (!proc.killed) {
      proc.killed = true;
      const signal: NodeJS.Signals = typeof sig === 'string' ? sig : 'SIGTERM';
      if (autoEmit) {
        proc.signalCode = signal;
        if (!proc.stdout.writableEnded && !proc.stdout.destroyed) proc.stdout.end();
        if (!proc.stderr.writableEnded && !proc.stderr.destroyed) proc.stderr.end();
        proc.emit('exit', null, signal);
        proc.emit('close', null, signal);
      }
    }
    return true;
  };
  return proc;
}

function waitTurnCompleted(
  client: EventEmitter,
  threadId: string,
  timeoutMs = 3000,
): Promise<RuntimeNotification> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off('notification', handler);
      reject(new Error(`Timed out waiting for turn/completed on ${threadId}`));
    }, timeoutMs);
    const handler = (ev: RuntimeNotification) => {
      if (ev.method === 'turn/completed' && ev.params.threadId === threadId) {
        clearTimeout(timer);
        client.off('notification', handler);
        resolve(ev);
      }
    };
    client.on('notification', handler);
  });
}

function writeSplitUtf8Buffers(stream: PassThrough, payload: string, chunkSizes: number[]): void {
  const raw = Buffer.from(payload, 'utf8');
  let offset = 0;
  let idx = 0;
  while (offset < raw.length) {
    const step = chunkSizes[idx % chunkSizes.length] ?? 3;
    idx += 1;
    stream.write(raw.subarray(offset, Math.min(raw.length, offset + step)));
    offset += step;
  }
}

const QUOTA_RE = /RESOURCE_EXHAUSTED|rate.?limit|quota|\b429\b|capacity|too many requests|insufficient_quota/i;

test('NdjsonLineReader handles byte-split multi-byte UTF-8, CRLF, trailing line without newline, and bounded oversized-line drops', async () => {
  for (const Reader of [ClaudeNdjsonLineReader, AgyNdjsonLineReader]) {
    const stream = new PassThrough();
    const lines: string[] = [];
    const oversized: Array<{ dropped: number; limit: number }> = [];
    let ended = 0;

    const endPromise = new Promise<void>((resolve) => {
      const reader = new Reader(stream, {
        maxLineBytes: 128,
        onLine: (line) => lines.push(line),
        onOversizedLine: (dropped, limit) => oversized.push({ dropped, limit }),
        onEnd: () => {
          ended += 1;
          reader.close();
          resolve();
        },
      });
    });

    const msg1 = JSON.stringify({ text: '¡Hola España! Niño acción 🚀🔥' });
    const huge = JSON.stringify({ huge: 'X'.repeat(400) });
    const msg2 = JSON.stringify({ text: 'Recuperado tras línea gigante ✅' });
    const trailingNoNl = JSON.stringify({ text: 'Última línea sin salto 🎉' });

    // Split across 1-byte and 2-byte slices so multi-byte UTF-8 characters are cut mid-codepoint!
    writeSplitUtf8Buffers(stream, `${msg1}\r\n\n${huge}\n${msg2}\n${trailingNoNl}`, [1, 2, 1, 3, 2]);
    stream.end();
    await endPromise;

    assert.deepEqual(lines, [msg1, msg2, trailingNoNl]);
    assert.equal(oversized.length, 1);
    assert.ok(oversized[0].dropped > 400);
    assert.equal(oversized[0].limit, 128);
    assert.equal(ended, 1);

    // Also test oversized trailing line at EOF with no newline (must drop cleanly, never emit tail)
    const stream2 = new PassThrough();
    const lines2: string[] = [];
    const oversized2: number[] = [];
    const endPromise2 = new Promise<void>((resolve) => {
      const reader2 = new Reader(stream2, {
        maxLineBytes: 64,
        onLine: (l) => lines2.push(l),
        onOversizedLine: (dropped) => oversized2.push(dropped),
        onEnd: () => {
          reader2.close();
          resolve();
        },
      });
    });
    stream2.write(Buffer.from('{"oversized":"' + 'z'.repeat(100), 'utf8'));
    stream2.write(Buffer.from('z'.repeat(100) + '"}', 'utf8'));
    stream2.end();
    await endPromise2;
    assert.deepEqual(lines2, []);
    assert.equal(oversized2.length, 1);
    assert.ok(oversized2[0] > 200);
  }
});

test('ClaudeCliClient (persistent & one-shot) recovers from split UTF-8 chunks, malformed JSON, oversized lines, and trailing EOF lines', async () => {
  const warnings: string[] = [];
  const expectedText = '¡Éxito en producción! Año 2026 🚀🔥';

  const makeSpawn = (mode: 'persistent' | 'oneshot'): typeof spawn =>
    ((_cmd: string, _args: readonly string[]) => {
      const proc = createMockProc({ autoEmitOnKill: true });
      const triggerOutput = () => {
        const lines = [
          'plain text noise before JSON',
          '{"broken_json": true',
          '[1, 2, 3]',
          '"just a string"',
          JSON.stringify({ type: 'system', subtype: 'init', session_id: `sess-${mode}` }),
          JSON.stringify({ type: 'assistant', padding: 'A'.repeat(900) }), // > maxLineBytes (512) -> dropped!
          JSON.stringify({
            type: 'stream_event',
            api_message_id: 'm-utf8',
            event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: expectedText } },
          }),
        ];
        const finalResultNoNewline = JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: `sess-${mode}`,
          result: expectedText,
        });
        // Stream byte-sliced UTF-8 chunks with NO trailing newline on the final result!
        writeSplitUtf8Buffers(proc.stdout, lines.join('\n') + '\n' + finalResultNoNewline, [1, 2, 3, 1, 5]);
        proc.stdout.end();
        proc.stderr.end();
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      };

      if (mode === 'oneshot') {
        proc.stdin.resume();
        proc.stdin.on('end', () => setImmediate(triggerOutput));
      } else {
        proc.stdin.once('data', () => setImmediate(triggerOutput));
      }
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn;

  for (const mode of ['persistent', 'oneshot'] as const) {
    warnings.length = 0;
    const client = new ClaudeCliClient({
      binaryInfo: { runtime: 'claude', available: true, path: '/fake/claude', version: '2.1.358', source: 'test' },
      spawnFn: makeSpawn(mode),
      disablePersistent: mode === 'oneshot',
      maxLineBytes: 512,
      stdoutCloseGraceMs: 30,
      onWarning: (msg) => warnings.push(msg),
      claudeHomeDir: join(tmpdir(), 'nonexistent-claude-resilience-' + Date.now()),
    });

    const events: RuntimeNotification[] = [];
    client.on('notification', (ev: RuntimeNotification) => events.push(ev));

    const { threadId } = await client.startThread({
      model: 'claude-sonnet-5-6',
      cwd: process.cwd(),
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });

    const donePromise = waitTurnCompleted(client, threadId);
    await client.startTurn({ threadId, text: 'Test UTF-8 and malformed lines' });
    const completed = await donePromise;

    const turn = completed.params.turn as { status: string; error?: { message: string } };
    assert.equal(turn.status, 'completed', `${mode}: expected completed, got ${JSON.stringify(turn)}`);
    assert.equal(events.filter((e) => e.method === 'turn/completed').length, 1);

    const deltas = events
      .filter((e) => e.method === 'item/agentMessage/delta')
      .map((e) => String(e.params.delta))
      .join('');
    assert.equal(deltas, expectedText);

    // Malformed & oversized warnings were logged cleanly (bounded!)
    assert.ok(warnings.some((w) => w.includes('malformed')));
    assert.ok(warnings.length <= 4, `Warnings should be rate-limited, got ${warnings.length}`);

    await client.shutdown();
  }
});

test('AgyCliClient (ACP & stream-json) recovers from split UTF-8 chunks, malformed JSON, oversized lines, and trailing EOF lines', async () => {
  const warnings: string[] = [];
  const expectedText = 'Diagnóstico óptimo: señal clara 🌟🛠️';

  // 1) ACP persistent mode
  const acpClient = new AgyCliClient({
    binaryInfo: { runtime: 'gemini', available: true, path: '/fake/agy', version: '1.6.1', source: 'test' },
    maxLineBytes: 512,
    stdoutCloseGraceMs: 30,
    onWarning: (msg) => warnings.push(msg),
    spawnFn: ((_cmd: string, args: readonly string[] = []) => {
      const proc = createMockProc({ autoEmitOnKill: true });
      if (args[0] === 'models') {
        queueMicrotask(() => {
          proc.stdout.end('gemini-4-neon\n');
          proc.stderr.end();
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
        return proc as unknown as ChildProcess;
      }
      let inBuf = '';
      proc.stdin.on('data', (chunk: Buffer) => {
        inBuf += chunk.toString('utf8');
        let nl: number;
        while ((nl = inBuf.indexOf('\n')) >= 0) {
          const line = inBuf.slice(0, nl).trim();
          inBuf = inBuf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id?: number; method?: string };
          if (req.method === 'initialize') {
            proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } }) + '\n');
          } else if (req.method === 'session/new') {
            proc.stdout.write(
              JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'acp-utf8-1' } }) + '\n',
            );
          } else if (req.method === 'session/prompt') {
            const junkAndDelta = [
              'stderr-leaked-to-stdout warning',
              '{not-valid-json',
              JSON.stringify({ jsonrpc: '2.0', method: 'session/update', junk: 'B'.repeat(900) }),
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'acp-utf8-1',
                  update: { sessionUpdate: 'agent_message_chunk', text: expectedText },
                },
              }),
            ].join('\n');
            const finalRespNoNewline = JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              result: { stopReason: 'end_turn' },
            });
            writeSplitUtf8Buffers(proc.stdout, junkAndDelta + '\n' + finalRespNoNewline, [1, 2, 1, 4]);
            proc.stdout.end();
            proc.stderr.end();
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
            proc.emit('close', 0, null);
          }
        }
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const acpEvents: RuntimeNotification[] = [];
  acpClient.on('notification', (ev: RuntimeNotification) => acpEvents.push(ev));
  const { threadId: acpThread } = await acpClient.startThread({
    model: 'gemini-4-neon',
    cwd: process.cwd(),
    sandbox: 'read-only',
    approvalPolicy: 'never',
  });
  const acpDone = waitTurnCompleted(acpClient, acpThread);
  await acpClient.startTurn({ threadId: acpThread, text: 'Test ACP resilience' });
  const acpEnd = await acpDone;
  assert.equal((acpEnd.params.turn as { status: string }).status, 'completed');
  assert.equal(acpEvents.filter((e) => e.method === 'turn/completed').length, 1);
  assert.equal(
    acpEvents
      .filter((e) => e.method === 'item/agentMessage/delta')
      .map((e) => String(e.params.delta))
      .join(''),
    expectedText,
  );
  assert.ok(warnings.some((w) => w.includes('malformed')));
  await acpClient.shutdown();

  // 2) stream-json fallback mode
  warnings.length = 0;
  const sjClient = new AgyCliClient({
    binaryInfo: { runtime: 'gemini', available: true, path: '/fake/agy', version: '1.6.1', source: 'test' },
    preferStreamJson: true,
    maxLineBytes: 512,
    stdoutCloseGraceMs: 30,
    onWarning: (msg) => warnings.push(msg),
    spawnFn: ((_cmd: string, args: readonly string[] = []) => {
      const proc = createMockProc({ autoEmitOnKill: true });
      if (args[0] === 'models') {
        queueMicrotask(() => {
          proc.stdout.end('gemini-4-neon\n');
          proc.stderr.end();
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
        return proc as unknown as ChildProcess;
      }
      setImmediate(() => {
        const lines = [
          'non-json banner',
          '{broken',
          JSON.stringify({ type: 'delta', huge: 'C'.repeat(900) }),
          JSON.stringify({ sessionId: 'sj-utf8-1', type: 'delta', text: 'Parte 1 — ' }),
        ].join('\n');
        const tailNoNl = JSON.stringify({ sessionId: 'sj-utf8-1', type: 'delta', text: expectedText });
        writeSplitUtf8Buffers(proc.stdout, lines + '\n' + tailNoNl, [1, 3, 2]);
        proc.stdout.end();
        proc.stderr.end();
        proc.exitCode = 0;
        proc.emit('exit', 0, null);
        proc.emit('close', 0, null);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const sjEvents: RuntimeNotification[] = [];
  sjClient.on('notification', (ev: RuntimeNotification) => sjEvents.push(ev));
  const { threadId: sjThread } = await sjClient.startThread({
    model: 'gemini-4-neon',
    cwd: process.cwd(),
    sandbox: 'read-only',
    approvalPolicy: 'never',
  });
  const sjDone = waitTurnCompleted(sjClient, sjThread);
  await sjClient.startTurn({ threadId: sjThread, text: 'Test stream-json resilience' });
  const sjEnd = await sjDone;
  assert.equal((sjEnd.params.turn as { status: string }).status, 'completed');
  assert.equal(sjEvents.filter((e) => e.method === 'turn/completed').length, 1);
  assert.equal(
    sjEvents
      .filter((e) => e.method === 'item/agentMessage/delta')
      .map((e) => String(e.params.delta))
      .join(''),
    `Parte 1 — ${expectedText}`,
  );
  assert.ok(warnings.some((w) => w.includes('malformed')));
  assert.ok(warnings.some((w) => w.includes('oversized')));
  await sjClient.shutdown();
});

test('ClaudeCliClient unexpected crash (SIGKILL) and early stdout close mid-turn fail once without hanging and recover on next turn', async () => {
  let spawnCount = 0;
  let lastProc: MockChildProcess | null = null;

  const client = new ClaudeCliClient({
    binaryInfo: { runtime: 'claude', available: true, path: '/fake/claude', version: '2.1.358', source: 'test' },
    stdoutCloseGraceMs: 30,
    onWarning: () => {},
    claudeHomeDir: join(tmpdir(), 'nonexistent-claude-crash-' + Date.now()),
    spawnFn: (() => {
      spawnCount += 1;
      const run = spawnCount;
      const proc = createMockProc({ autoEmitOnKill: false, pid: 7100 + run });
      lastProc = proc;
      proc.stdin.on('data', () => {
        if (run === 1) {
          // Turn 1: SIGKILL mid-turn (even emits both exit and close -> must only emit 1 turn/completed)
          setImmediate(() => {
            proc.stdout.write(
              JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-crash-1' }) + '\n',
            );
            proc.stderr.write('fatal: out of memory');
            proc.signalCode = 'SIGKILL';
            proc.emit('exit', null, 'SIGKILL');
            proc.emit('close', null, 'SIGKILL');
          });
        } else if (run === 2) {
          // Turn 2: stdout destroyed early while child hangs without emitting exit/close!
          setImmediate(() => {
            proc.stdout.write(
              JSON.stringify({
                type: 'stream_event',
                api_message_id: 'm-partial',
                event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial...' } },
              }) + '\n',
            );
            proc.stdout.destroy();
          });
        } else {
          // Turn 3: recovers cleanly on fresh persistent process!
          setImmediate(() => {
            proc.stdout.write(
              JSON.stringify({
                type: 'result',
                subtype: 'success',
                is_error: false,
                session_id: 'sess-crash-1',
                result: 'Recovered cleanly!',
              }) + '\n',
            );
          });
        }
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const completedEvents: RuntimeNotification[] = [];
  client.on('notification', (ev: RuntimeNotification) => {
    if (ev.method === 'turn/completed') completedEvents.push(ev);
  });

  const { threadId } = await client.startThread({
    model: 'claude-opus-5-6',
    cwd: process.cwd(),
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
  });

  // Turn 1: SIGKILL mid-turn
  const p1 = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Trigger SIGKILL' });
  const end1 = await p1;
  const t1 = end1.params.turn as { status: string; error?: { message: string } };
  assert.equal(t1.status, 'failed');
  assert.match(t1.error?.message ?? '', /SIGKILL/i);
  assert.match(t1.error?.message ?? '', /out of memory/i);

  // Wait briefly to confirm no duplicate turn/completed fires
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(completedEvents.length, 1);

  // Turn 2: early stdout destroy without child exit -> fails cleanly after grace window and kills hung child
  const p2 = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Trigger early stdout close' });
  const end2 = await p2;
  const t2 = end2.params.turn as { status: string; error?: { message: string } };
  assert.equal(t2.status, 'failed');
  assert.match(t2.error?.message ?? '', /stdout closed unexpectedly/i);
  assert.equal(lastProc!.killed, true);
  assert.equal(completedEvents.length, 2);

  // Turn 3: fresh process spawns and succeeds cleanly
  const p3 = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Recover after crashes' });
  const end3 = await p3;
  assert.equal((end3.params.turn as { status: string }).status, 'completed');
  assert.equal(spawnCount, 3);
  assert.equal(completedEvents.length, 3);

  await client.shutdown();
});

test('AgyCliClient (ACP & stream-json) unexpected SIGKILL and early stdout close mid-turn fail once and recover', async () => {
  let acpSpawns = 0;
  let lastAcpProc: MockChildProcess | null = null;

  const client = new AgyCliClient({
    binaryInfo: { runtime: 'gemini', available: true, path: '/fake/agy', version: '1.6.1', source: 'test' },
    stdoutCloseGraceMs: 30,
    onWarning: () => {},
    spawnFn: ((_cmd: string, args: readonly string[] = []) => {
      const proc = createMockProc({ autoEmitOnKill: false });
      if (args[0] === 'models') {
        queueMicrotask(() => {
          proc.stdout.end('gemini-4-neon\n');
          proc.stderr.end();
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
        return proc as unknown as ChildProcess;
      }
      acpSpawns += 1;
      const run = acpSpawns;
      lastAcpProc = proc;
      let buf = '';
      proc.stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id?: number; method?: string };
          if (req.method === 'initialize') {
            proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } }) + '\n');
          } else if (req.method === 'session/new' || req.method === 'session/load') {
            proc.stdout.write(
              JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'acp-crash-1' } }) + '\n',
            );
          } else if (req.method === 'session/prompt') {
            if (run === 1) {
              // Crash mid-turn with SIGKILL
              setImmediate(() => {
                proc.stderr.write('killed by oom-killer');
                proc.signalCode = 'SIGKILL';
                proc.emit('exit', null, 'SIGKILL');
                proc.emit('close', null, 'SIGKILL');
              });
            } else if (run === 2) {
              // Close stdout early while child hangs without exiting
              setImmediate(() => {
                proc.stdout.end();
              });
            } else {
              // Recover cleanly!
              setImmediate(() => {
                proc.stdout.write(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: { sessionId: 'acp-crash-1', update: { sessionUpdate: 'agent_message_chunk', text: 'Back online' } },
                  }) +
                    '\n' +
                    JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } }) +
                    '\n',
                );
              });
            }
          }
        }
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const completedEvents: RuntimeNotification[] = [];
  client.on('notification', (ev: RuntimeNotification) => {
    if (ev.method === 'turn/completed') completedEvents.push(ev);
  });

  const { threadId } = await client.startThread({
    model: 'gemini-4-neon',
    cwd: process.cwd(),
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
  });

  // Turn 1: SIGKILL mid-prompt
  const p1 = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Crash ACP with SIGKILL' });
  const end1 = await p1;
  const t1 = end1.params.turn as { status: string; error?: { message: string } };
  assert.equal(t1.status, 'failed');
  assert.match(t1.error?.message ?? '', /SIGKILL/i);
  assert.match(t1.error?.message ?? '', /oom-killer/i);

  // Turn 2: early stdout EOF without exit -> fails fast and terminates hung child
  const p2 = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Close ACP stdout early' });
  const end2 = await p2;
  const t2 = end2.params.turn as { status: string; error?: { message: string } };
  assert.equal(t2.status, 'failed');
  assert.match(t2.error?.message ?? '', /stdout closed unexpectedly/i);
  assert.equal(lastAcpProc!.killed, true);

  // Turn 3: recovers seamlessly via session/load
  const p3 = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Recover ACP' });
  const end3 = await p3;
  assert.equal((end3.params.turn as { status: string }).status, 'completed');
  assert.equal(acpSpawns, 3);
  assert.equal(completedEvents.length, 3);

  await client.shutdown();

  // Also verify Agy stream-json early stdout close fails once without hanging
  let sjProc: MockChildProcess | null = null;
  const sjClient = new AgyCliClient({
    binaryInfo: { runtime: 'gemini', available: true, path: '/fake/agy', version: '1.6.1', source: 'test' },
    preferStreamJson: true,
    stdoutCloseGraceMs: 30,
    onWarning: () => {},
    spawnFn: ((_cmd: string, args: readonly string[] = []) => {
      const proc = createMockProc({ autoEmitOnKill: false });
      if (args[0] === 'models') {
        queueMicrotask(() => {
          proc.stdout.end('gemini-4-neon\n');
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
        return proc as unknown as ChildProcess;
      }
      sjProc = proc;
      setImmediate(() => {
        proc.stdout.destroy(); // closes stdout abruptly without exiting!
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const sjCompleted: RuntimeNotification[] = [];
  sjClient.on('notification', (ev: RuntimeNotification) => {
    if (ev.method === 'turn/completed') sjCompleted.push(ev);
  });
  const { threadId: sjThread } = await sjClient.startThread({
    model: 'gemini-4-neon',
    cwd: process.cwd(),
    sandbox: 'read-only',
    approvalPolicy: 'never',
  });
  const sjDone = waitTurnCompleted(sjClient, sjThread);
  await sjClient.startTurn({ threadId: sjThread, text: 'Destroy stream-json stdout' });
  const sjEnd = await sjDone;
  assert.equal((sjEnd.params.turn as { status: string }).status, 'failed');
  assert.match((sjEnd.params.turn as { error?: { message: string } }).error?.message ?? '', /stdout closed unexpectedly/i);
  assert.equal(sjProc!.killed, true);
  assert.equal(sjCompleted.length, 1);
  await sjClient.shutdown();
});

test('ClaudeCliClient cleans up pending interactive approvals on crash, early stdout close, unsubscribeThread, and dead stdin response', async () => {
  let activeProc: MockChildProcess | null = null;
  let spawnIdx = 0;

  const client = new ClaudeCliClient({
    binaryInfo: { runtime: 'claude', available: true, path: '/fake/claude', version: '2.1.358', source: 'test' },
    stdoutCloseGraceMs: 30,
    onWarning: () => {},
    claudeHomeDir: join(tmpdir(), 'nonexistent-claude-appr-' + Date.now()),
    spawnFn: (() => {
      spawnIdx += 1;
      const reqNum = spawnIdx;
      const proc = createMockProc({ autoEmitOnKill: false, pid: 7200 + reqNum });
      activeProc = proc;
      proc.stdin.once('data', () => {
        setImmediate(() => {
          proc.stdout.write(
            JSON.stringify({ type: 'system', subtype: 'init', session_id: `sess-appr-${reqNum}` }) +
              '\n' +
              JSON.stringify({
                type: 'control_request',
                request_id: `req-bash-${reqNum}`,
                request: {
                  subtype: 'can_use_tool',
                  tool_name: 'Bash',
                  input: { command: 'npm run deploy' },
                },
              }) +
              '\n',
          );
        });
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const cancelled: Array<{ id: string; threadId: string; requestId: string; reason: string }> = [];
  client.on('serverRequestCancelled', (ev) => cancelled.push(ev));

  const waitApproval = () =>
    new Promise<{ id: string | number; method: string; params: Record<string, unknown> }>((resolve) => {
      client.once('serverRequest', resolve);
    });

  const { threadId } = await client.startThread({
    model: 'claude-opus-5-6',
    cwd: process.cwd(),
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });

  // Scenario 1: Process crashes with SIGKILL mid-approval
  const appr1Promise = waitApproval();
  const done1Promise = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Run deploy 1' });
  const req1 = await appr1Promise;

  assert.deepEqual(client.getPendingControlRequestIds(), [String(req1.id)]);

  activeProc!.signalCode = 'SIGKILL';
  activeProc!.emit('exit', null, 'SIGKILL');
  activeProc!.emit('close', null, 'SIGKILL');

  const end1 = await done1Promise;
  assert.equal((end1.params.turn as { status: string }).status, 'failed');
  assert.match((end1.params.turn as { error?: { message: string } }).error?.message ?? '', /SIGKILL/i);
  assert.deepEqual(client.getPendingControlRequestIds(), []);
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].id, String(req1.id));

  // Late response after crash must be a safe no-op (zero ERR_STREAM_WRITE_AFTER_END)
  assert.doesNotThrow(() => client.respondToServerRequest(req1.id, { decision: 'accept' }));

  // Scenario 2: Process closes stdout early mid-approval without exiting
  const appr2Promise = waitApproval();
  const done2Promise = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Run deploy 2' });
  const req2 = await appr2Promise;
  assert.deepEqual(client.getPendingControlRequestIds(), [String(req2.id)]);

  activeProc!.stdout.end();
  const end2 = await done2Promise;
  assert.equal((end2.params.turn as { status: string }).status, 'failed');
  assert.deepEqual(client.getPendingControlRequestIds(), []);
  assert.equal(cancelled.length, 2);
  assert.equal(cancelled[1].id, String(req2.id));

  // Scenario 3: Stdin already ended when host calls respondToServerRequest -> fails cleanly without throwing
  const appr3Promise = waitApproval();
  const done3Promise = waitTurnCompleted(client, threadId);
  await client.startTurn({ threadId, text: 'Run deploy 3' });
  const req3 = await appr3Promise;
  activeProc!.stdin.end();
  assert.doesNotThrow(() => client.respondToServerRequest(req3.id, { decision: 'accept' }));
  const end3 = await done3Promise;
  assert.equal((end3.params.turn as { status: string }).status, 'failed');
  assert.deepEqual(client.getPendingControlRequestIds(), []);

  // Scenario 4: unsubscribeThread mid-approval purges pendingControlRequests cleanly
  const { threadId: thread2 } = await client.startThread({
    model: 'claude-opus-5-6',
    cwd: process.cwd(),
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });
  const appr4Promise = waitApproval();
  const done4Promise = waitTurnCompleted(client, thread2);
  await client.startTurn({ threadId: thread2, text: 'Run deploy 4' });
  const req4 = await appr4Promise;
  assert.deepEqual(client.getPendingControlRequestIds(), [String(req4.id)]);

  await client.unsubscribeThread(thread2);
  const end4 = await done4Promise;
  assert.equal((end4.params.turn as { status: string }).status, 'interrupted');
  assert.deepEqual(client.getPendingControlRequestIds(), []);
  assert.ok(cancelled.some((c) => c.id === String(req4.id)));

  await client.shutdown();
});

test('Safe steerTurn and interruptTurn when stdin is closed, destroyed, or throws ERR_STREAM_WRITE_AFTER_END (Claude & Agy)', async () => {
  // --- 1) Claude persistent: ended stdin, destroyed stdin, and throwing stdin.write ---
  const claudeRef: { current: MockChildProcess | null } = { current: null };
  let claudeSpawnNum = 0;

  const claude = new ClaudeCliClient({
    binaryInfo: { runtime: 'claude', available: true, path: '/fake/claude', version: '2.1.358', source: 'test' },
    stdoutCloseGraceMs: 30,
    onWarning: () => {},
    claudeHomeDir: join(tmpdir(), 'nonexistent-claude-stdin-' + Date.now()),
    spawnFn: (() => {
      claudeSpawnNum += 1;
      const proc = createMockProc({ autoEmitOnKill: false, pid: 7300 + claudeSpawnNum });
      claudeRef.current = proc;
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const claudeCompleted: RuntimeNotification[] = [];
  claude.on('notification', (ev: RuntimeNotification) => {
    if (ev.method === 'turn/completed') claudeCompleted.push(ev);
  });

  const { threadId: cThread } = await claude.startThread({
    model: 'claude-opus-5-6',
    cwd: process.cwd(),
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
  });

  // Case A: stdin.end() before steerTurn + rapid double interruptTurn
  const cDone1 = waitTurnCompleted(claude, cThread);
  const { turnId: cTurn1 } = await claude.startTurn({ threadId: cThread, text: 'Long turn 1' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(claudeRef.current);

  claudeRef.current.stdin.end();
  await assert.rejects(
    () => claude.steerTurn({ threadId: cThread, expectedTurnId: cTurn1, text: 'steer after end' }),
    /no live persistent turn to steer/i,
  );
  // Rapid double interruptTurn + unsubscribe race must never throw ERR_STREAM_WRITE_AFTER_END
  await Promise.all([claude.interruptTurn(cThread, cTurn1), claude.interruptTurn(cThread, cTurn1)]);
  const cEnd1 = await cDone1;
  assert.equal((cEnd1.params.turn as { status: string }).status, 'interrupted');
  assert.equal(claudeCompleted.length, 1);

  // Case B: stdin.destroy() before steerTurn + interruptTurn
  const cDone2 = waitTurnCompleted(claude, cThread);
  const { turnId: cTurn2 } = await claude.startTurn({ threadId: cThread, text: 'Long turn 2' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  claudeRef.current.stdin.destroy();
  await assert.rejects(
    () => claude.steerTurn({ threadId: cThread, expectedTurnId: cTurn2, text: 'steer after destroy' }),
    /no live persistent turn to steer/i,
  );
  await claude.interruptTurn(cThread, cTurn2);
  const cEnd2 = await cDone2;
  assert.equal((cEnd2.params.turn as { status: string }).status, 'interrupted');
  assert.equal(claudeCompleted.length, 2);

  // Case C: adversarial stdin whose write() throws synchronous ERR_STREAM_WRITE_AFTER_END despite looking writable
  const cDone3 = waitTurnCompleted(claude, cThread);
  const { turnId: cTurn3 } = await claude.startTurn({ threadId: cThread, text: 'Long turn 3' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const throwWrite = () => {
    throw Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' });
  };
  (claudeRef.current.stdin as unknown as { write: () => never }).write = throwWrite;
  await assert.rejects(
    () => claude.steerTurn({ threadId: cThread, expectedTurnId: cTurn3, text: 'steer throws sync' }),
    /stdin closed/i,
  );
  const cEnd3 = await cDone3;
  assert.equal((cEnd3.params.turn as { status: string }).status, 'failed');
  assert.equal(claudeCompleted.length, 3);
  await claude.shutdown();

  // --- 2) Agy ACP: destroyed/ended stdin during rapid interruptTurn + unsubscribe ---
  const agyRef: { current: MockChildProcess | null } = { current: null };
  let resolvePromptEntered!: () => void;
  const promptEntered = new Promise<void>((resolve) => {
    resolvePromptEntered = resolve;
  });

  const agy = new AgyCliClient({
    binaryInfo: { runtime: 'gemini', available: true, path: '/fake/agy', version: '1.6.1', source: 'test' },
    stdoutCloseGraceMs: 30,
    onWarning: () => {},
    spawnFn: ((_cmd: string, args: readonly string[] = []) => {
      const proc = createMockProc({ autoEmitOnKill: false });
      if (args[0] === 'models') {
        queueMicrotask(() => {
          proc.stdout.end('gemini-4-neon\n');
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
        return proc as unknown as ChildProcess;
      }
      agyRef.current = proc;
      let buf = '';
      proc.stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id?: number; method?: string };
          if (req.method === 'initialize') {
            proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } }) + '\n');
          } else if (req.method === 'session/new') {
            proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'agy-int-1' } }) + '\n');
          } else if (req.method === 'session/prompt') {
            resolvePromptEntered();
          }
        }
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const agyCompleted: RuntimeNotification[] = [];
  agy.on('notification', (ev: RuntimeNotification) => {
    if (ev.method === 'turn/completed') agyCompleted.push(ev);
  });

  const { threadId: gThread } = await agy.startThread({
    model: 'gemini-4-neon',
    cwd: process.cwd(),
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
  });
  const gDone = waitTurnCompleted(agy, gThread);
  const { turnId: gTurn } = await agy.startTurn({ threadId: gThread, text: 'Long ACP turn' });
  await promptEntered;
  assert.ok(agyRef.current);

  // Destroy stdin, then fire rapid concurrent interruptTurn + unsubscribeThread
  agyRef.current.stdin.destroy();
  await Promise.all([
    agy.interruptTurn(gThread, gTurn),
    agy.interruptTurn(gThread, gTurn),
    agy.unsubscribeThread(gThread),
  ]);
  const gEnd = await gDone;
  assert.equal((gEnd.params.turn as { status: string }).status, 'interrupted');
  assert.equal(agyCompleted.length, 1);
  await agy.shutdown();
});

test('Actionable error classification normalizes rate-limit/429, auth expired, and ENOENT with bounded stderr excerpts (Claude & Agy)', async () => {
  const hugeNoise = '\n' + 'at internal/frame.js:42\n'.repeat(250);

  // --- Direct classifier checks ---
  const c429 = classifyClaudeError({
    stderr: `\x1b[31mError: 429 Too Many Requests — rate_limit_error: weekly quota exceeded\x1b[0m${hugeNoise}`,
    exitCode: 1,
  });
  assert.match(c429, /rate limit|quota/i);
  assert.match(c429, /429/);
  assert.equal(QUOTA_RE.test(c429), true);
  assert.ok(c429.length < 450, `Expected bounded error length, got ${c429.length}`);

  const cAuth = classifyClaudeError({
    stderr: 'Error 401 Unauthorized: OAuth token expired, please run claude login',
    exitCode: 1,
  });
  assert.match(cAuth, /authentication failed|expired/i);
  assert.match(cAuth, /claude login/i);

  const cEnoent = classifyClaudeError({
    cause: Object.assign(new Error('spawn /missing/claude ENOENT'), { code: 'ENOENT' }),
  });
  assert.match(cEnoent, /binary not found/i);
  assert.match(cEnoent, /CLAUDE_BIN/);

  const g429 = classifyAgyError({
    stderr: `RESOURCE_EXHAUSTED: Quota exceeded for Gemini 4 Neon (HTTP 429)${hugeNoise}`,
    exitCode: 1,
  });
  assert.match(g429, /rate limit|quota/i);
  assert.match(g429, /429/);
  assert.equal(QUOTA_RE.test(g429), true);
  assert.ok(g429.length < 450, `Expected bounded error length, got ${g429.length}`);

  const gAuth = classifyAgyError({
    stderr: 'UNAUTHENTICATED: Google credentials expired (401). Please sign in again.',
    exitCode: 1,
  });
  assert.match(gAuth, /authentication failed|expired/i);
  assert.match(gAuth, /sign in with Google/i);

  const gEnoent = classifyAgyError({
    cause: Object.assign(new Error('spawn /missing/agy ENOENT'), { code: 'ENOENT' }),
  });
  assert.match(gEnoent, /binary.*not found/i);
  assert.match(gEnoent, /AGY_BIN/);

  // --- End-to-end Claude stderr 429 + Auth + ENOENT fault injection ---
  let claudeCase = 0;
  const claude = new ClaudeCliClient({
    binaryInfo: { runtime: 'claude', available: true, path: '/fake/claude', version: '2.1.358', source: 'test' },
    stdoutCloseGraceMs: 30,
    onWarning: () => {},
    claudeHomeDir: join(tmpdir(), 'nonexistent-claude-err-' + Date.now()),
    spawnFn: (() => {
      claudeCase += 1;
      const run = claudeCase;
      const proc = createMockProc({ autoEmitOnKill: false });
      if (run === 1) {
        // Rate limit on stderr
        proc.stdin.once('data', () => {
          setImmediate(() => {
            proc.stderr.end(`HTTP 429 Too Many Requests: rate_limit_error${hugeNoise}`);
            proc.stdout.end();
            proc.exitCode = 1;
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
        });
      } else if (run === 2) {
        // Auth expired at the TAIL of a huge Python-style traceback on stderr (proves head+tail capture!)
        proc.stdin.once('data', () => {
          setImmediate(() => {
            proc.stderr.end(`${hugeNoise}401 Unauthorized: OAuth token revoked`);
            proc.stdout.end();
            proc.exitCode = 1;
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          });
        });
      } else {
        // Binary ENOENT error event
        setImmediate(() => {
          proc.emit('error', Object.assign(new Error('spawn /fake/claude ENOENT'), { code: 'ENOENT' }));
        });
      }
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const { threadId: cTid } = await claude.startThread({
    model: 'claude-sonnet-5-6',
    cwd: process.cwd(),
    sandbox: 'read-only',
    approvalPolicy: 'never',
  });

  const cRes1 = waitTurnCompleted(claude, cTid);
  await claude.startTurn({ threadId: cTid, text: 'Trigger 429' });
  const cMsg1 = ((await cRes1).params.turn as { error?: { message: string } }).error?.message ?? '';
  assert.equal(QUOTA_RE.test(cMsg1), true);
  assert.match(cMsg1, /Claude rate limit \/ quota reached/i);
  assert.ok(cMsg1.length < 450);

  const cRes2 = waitTurnCompleted(claude, cTid);
  await claude.startTurn({ threadId: cTid, text: 'Trigger 401' });
  const cMsg2 = ((await cRes2).params.turn as { error?: { message: string } }).error?.message ?? '';
  assert.match(cMsg2, /authentication failed|expired/i);
  assert.match(cMsg2, /claude login/i);

  const cRes3 = waitTurnCompleted(claude, cTid);
  await claude.startTurn({ threadId: cTid, text: 'Trigger ENOENT' });
  const cMsg3 = ((await cRes3).params.turn as { error?: { message: string } }).error?.message ?? '';
  assert.match(cMsg3, /ENOENT/);
  assert.match(cMsg3, /CLAUDE_BIN/);
  await claude.shutdown();

  // --- End-to-end Agy ACP JSON-RPC 429 + stderr auth error + ENOENT (no redundant stream-json retry) ---
  let agyTurnSpawns = 0;
  let agyScenario: 'rpc429' | 'auth' | 'enoent' = 'rpc429';
  const agy = new AgyCliClient({
    binaryInfo: { runtime: 'gemini', available: true, path: '/fake/agy', version: '1.6.1', source: 'test' },
    stdoutCloseGraceMs: 30,
    onWarning: () => {},
    spawnFn: ((_cmd: string, args: readonly string[] = []) => {
      const proc = createMockProc({ autoEmitOnKill: false });
      if (args[0] === 'models') {
        queueMicrotask(() => {
          proc.stdout.end('gemini-4-neon\n');
          proc.emit('exit', 0, null);
          proc.emit('close', 0, null);
        });
        return proc as unknown as ChildProcess;
      }
      agyTurnSpawns += 1;
      if (agyScenario === 'enoent') {
        setImmediate(() => {
          proc.emit('error', Object.assign(new Error('spawn /fake/agy ENOENT'), { code: 'ENOENT' }));
        });
        return proc as unknown as ChildProcess;
      }
      let buf = '';
      proc.stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id?: number; method?: string };
          if (req.method === 'initialize') {
            proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } }) + '\n');
          } else if (req.method === 'session/new' || req.method === 'session/load') {
            proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'agy-err-1' } }) + '\n');
          } else if (req.method === 'session/prompt') {
            if (agyScenario === 'rpc429') {
              proc.stdout.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: req.id,
                  error: { code: 429, message: 'RESOURCE_EXHAUSTED: Gemini quota exhausted' },
                }) + '\n',
              );
            } else if (agyScenario === 'auth') {
              proc.stderr.end('401 UNAUTHENTICATED: credentials expired');
              proc.stdout.end();
              proc.exitCode = 1;
              proc.emit('exit', 1, null);
              proc.emit('close', 1, null);
            }
          }
        }
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof spawn,
  });

  const { threadId: gTid } = await agy.startThread({
    model: 'gemini-4-neon',
    cwd: process.cwd(),
    sandbox: 'read-only',
    approvalPolicy: 'never',
  });

  agyScenario = 'rpc429';
  const gRes1 = waitTurnCompleted(agy, gTid);
  await agy.startTurn({ threadId: gTid, text: 'Trigger ACP 429' });
  const gMsg1 = ((await gRes1).params.turn as { error?: { message: string } }).error?.message ?? '';
  assert.equal(QUOTA_RE.test(gMsg1), true);
  assert.match(gMsg1, /Gemini \(agy\) rate limit \/ quota reached/i);

  agyScenario = 'auth';
  const gRes2 = waitTurnCompleted(agy, gTid);
  await agy.startTurn({ threadId: gTid, text: 'Trigger ACP auth error' });
  const gMsg2 = ((await gRes2).params.turn as { error?: { message: string } }).error?.message ?? '';
  assert.match(gMsg2, /authentication failed|expired/i);
  assert.match(gMsg2, /sign in with Google/i);

  // Fresh thread with ENOENT must fail cleanly on the 1st spawn without falling back to stream-json!
  agyScenario = 'enoent';
  const spawnsBeforeEnoent = agyTurnSpawns;
  const { threadId: gTidEnoent } = await agy.startThread({
    model: 'gemini-4-neon',
    cwd: process.cwd(),
    sandbox: 'read-only',
    approvalPolicy: 'never',
  });
  const gRes3 = waitTurnCompleted(agy, gTidEnoent);
  await agy.startTurn({ threadId: gTidEnoent, text: 'Trigger ENOENT' });
  const gMsg3 = ((await gRes3).params.turn as { error?: { message: string } }).error?.message ?? '';
  assert.match(gMsg3, /ENOENT/);
  assert.match(gMsg3, /AGY_BIN/);
  assert.equal(agyTurnSpawns - spawnsBeforeEnoent, 1, 'ENOENT must not trigger redundant stream-json retry');

  await agy.shutdown();
});
