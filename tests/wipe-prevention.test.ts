import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BoardStore } from '../src/server/board-store.js';
import { ControlIpcServer } from '../src/server/control-ipc.js';
import { SwarmOrchestrator, type SpawnWorkerOptions } from '../src/server/orchestrator.js';
import type { SwarmMember } from '../src/server/types.js';

function directory(...parts: string[]) {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

function fixture(t: TestContext, init?: (dataDir: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'agy-codex-swarms-wipe-prevention-'));
  const dataDir = directory(root, 'store');
  const workspaceDir = directory(root, 'repo');
  init?.(dataDir);
  const orch = new SwarmOrchestrator({ dataDir, defaultWorkspaceDir: workspaceDir });
  t.after(async () => {
    await orch.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const swarm = orch.initSwarm({ workspaceDir, conversationId: 'first', shareDeps: 'none',
    groups: [{ id: 'api' }, { id: 'qa' }], hierarchy: { maxTotalWorkers: 16, maxChildrenPerLead: 8 } });
  const adapter = orch.getRuntimeAdapter('codex');
  const instructions: string[] = [];
  adapter.ensureStarted = async () => {};
  adapter.startThread = async opts => ({ threadId: 'thread-' + instructions.push(opts.developerInstructions ?? '') });
  adapter.startTurn = async ({ threadId }) => ({ turnId: 'turn-' + threadId });
  adapter.unsubscribeThread = async () => {};
  adapter.interruptTurn = async () => {};
  const spawn = async (name: string, opts: Partial<SpawnWorkerOptions> = {}) =>
    (await orch.spawnWorkers({ swarmId: swarm.id, name, brief: 'Test', group: 'api', ...opts })).spawned[0];
  const complete = (member: SwarmMember) => orch.codex.emit('notification', {
    method: 'turn/completed', params: { threadId: member.threadId, turn: { status: 'completed' } },
  });
  const team = (tool: string, args: Record<string, unknown>) => orch.executeWorkerTool(swarm.id, 'lead', tool, args);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceDir, encoding: 'utf8', windowsHide: true }).trim();
  const initRepo = () => {
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'base');
  };
  return { orch, swarm, adapter, dataDir, workspaceDir, spawn, complete, team, instructions, initRepo, git };
}

test('startup and Codex exit leave unreferenced worktrees untouched', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sentinel = '';
  const { orch } = fixture(t, dataDir => {
    sentinel = join(directory(dataDir, 'worktrees', 'old', 'writer'), 'uncommitted.txt');
    writeFileSync(sentinel, 'keep');
  });
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  orch.codex.emit('exit');
  t.mock.timers.tick(1000);
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  t.mock.timers.reset();
});

test('prune fails closed on corrupt index, corrupt members and earlier load errors', async t => {
  const { dataDir, orch, swarm, workspaceDir } = fixture(t);
  const keep = directory(dataDir, 'worktrees', 'old', 'draft');
  orch.store.flushAll();
  for (const file of [join(dataDir, 'index.json'), join(dataDir, 'swarms', swarm.id, 'members.json')]) {
    const saved = readFileSync(file);
    writeFileSync(file, '{');
    const cold = new SwarmOrchestrator({ dataDir, defaultWorkspaceDir: workspaceDir });
    try {
      for (const dryRun of [true, false]) {
        const result = orch.pruneWorktrees({ dryRun });
        assert.match(result.summary, /^Prune aborted: unreadable or incomplete swarm state on disk/);
        assert.equal(result.removedCount, 0);
        assert.equal(result.freedBytes, 0);
        assert.equal(result.prunedGitWorktrees, false);
        assert.deepEqual(result.stillLocked, []);
        if (dryRun) assert.deepEqual(result.candidates, []);
      }
      writeFileSync(file, saved);
      assert.equal(cold.store.hasLoadErrors(), true);
      assert.match(cold.pruneWorktrees().summary, /^Prune aborted/);
      assert.ok(existsSync(keep));
    } finally {
      await cold.shutdown();
    }
  }
});

test('scoped prune previews only orphans and protects other servers, preserved trees and nested workspaces', async t => {
  const { dataDir, orch, swarm, spawn } = fixture(t);
  const bucket = directory(dataDir, 'worktrees', swarm.id.slice(-8));
  const orphan = directory(bucket, 'orphan');
  writeFileSync(join(orphan, 'old'), 'unused');
  const elsewhere = directory(dataDir, 'worktrees', 'other', 'orphan');
  const preserved = directory(bucket, 'preserved');
  const cwd = directory(bucket, 'active', 'nested');
  const otherWorkspace = directory(bucket, 'project', 'nested');
  const otherTree = directory(bucket, 'remote');
  const member = await spawn('local');
  Object.assign(member, { cwd: preserved, worktreePath: preserved, branchName: 'local' });
  await orch.killWorker({ worker: member.name });
  const active = await spawn('active');
  orch.store.flushAll();
  active.cwd = cwd; // in-memory only
  const second = new BoardStore(dataDir);
  const remote = second.createSwarm({ id: 'remote', title: 'Another server', workspaceDir: otherWorkspace });
  second.upsertMember(remote.id, { ...active, name: 'remote', worktreePath: otherTree, cwd: otherTree }, { immediate: true });
  second.flushAll();
  assert.equal(orch.store.getSwarm(remote.id), null);

  const preview = orch.pruneWorktrees({ swarmId: swarm.id, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.candidates, [orphan]);
  assert.equal(preview.removedCount, 0);
  assert.ok(existsSync(orphan));
  assert.equal(orch.pruneWorktrees({ swarmId: swarm.id }).removedCount, 1);
  assert.ok(!existsSync(orphan));
  for (const path of [elsewhere, preserved, cwd, otherWorkspace, otherTree]) assert.ok(existsSync(path), path);
});

test('working cleanup is refused and standby filters are case insensitive with no empty allowlist', async t => {
  const { orch, spawn, complete } = fixture(t);
  const working = await spawn('busy');
  await assert.rejects(orch.cleanupWorktree({ worker: working.name }), /while worker @busy is working/);
  const skip = await spawn('w');
  const qa = await spawn('qa-worker', { group: 'qa' });
  for (const m of [skip, qa, await spawn('done')]) complete(m);
  await assert.rejects(orch.killStandbyWorkers({ onlyGroups: [] }), /only_groups cannot be empty/);
  assert.deepEqual(await orch.killStandbyWorkers({ onlyGroups: ['API', 'QA'], excludeWorkers: ['W'], excludeGroups: ['QA'] }),
    { killed: ['done'], errors: [] });
  assert.ok(!skip.killed && !qa.killed && !working.killed);
});

test('cleanup refuses a directory containing another active worker and retains its references', async t => {
  const { orch, dataDir, spawn, complete } = fixture(t);
  const owner = await spawn('owner');
  const guest = await spawn('guest');
  complete(owner);
  const target = directory(dataDir, 'worktrees', 'scope', 'owner');
  owner.worktreePath = owner.cwd = target;
  owner.branchName = 'agy-codex-swarms/scope/owner';
  guest.cwd = directory(target, 'project');
  const result = await orch.cleanupWorktree({ worker: owner.name });
  assert.equal(result.removed, false);
  assert.equal(owner.worktreePath, target);
  assert.equal(owner.branchName, 'agy-codex-swarms/scope/owner');
  assert.ok(existsSync(guest.cwd));
});

test('cleanup rechecks member identity after unsubscribe and preserves the replacement', async t => {
  const { orch, swarm, dataDir, spawn, adapter } = fixture(t);
  const old = await spawn('worker');
  await orch.killWorker({ worker: old.name });
  const original = directory(dataDir, 'worktrees', 'old', 'worker');
  const replacement = directory(dataDir, 'worktrees', 'new', 'worker');
  old.worktreePath = original;
  adapter.isConnected = () => true;
  adapter.unsubscribeThread = async () => {
    orch.store.upsertMember(swarm.id, { ...old, killed: false, status: 'working', worktreePath: replacement });
  };
  await assert.rejects(orch.cleanupWorktree({ worker: old.name }), /changed during cleanup/);
  assert.equal(swarm.members.worker.worktreePath, replacement);
  assert.ok(existsSync(original) && existsSync(replacement));
});

test('late compaction cannot overwrite a newly spawned namesake', async t => {
  const { orch, swarm, adapter, spawn, complete } = fixture(t);
  const old = await spawn('worker');
  complete(old);
  adapter.compactThread = async () => {
    await orch.killWorker({ worker: old.name });
    await spawn(old.name);
  };
  await assert.rejects(orch.compactWorker({ worker: old.name }), /killed or replaced/);
  assert.notEqual(swarm.members.worker.threadId, old.threadId);
  assert.equal(swarm.members.worker.status, 'working');
});

test('respawn preserves the killed worker’s edits, branch and prune protection across reload', async t => {
  const { orch, swarm, dataDir, spawn, initRepo, git } = fixture(t);
  initRepo();
  const original = await spawn('writer', { workspace: 'worktree' });
  const edit = join(original.worktreePath!, 'draft.txt');
  writeFileSync(edit, 'unsaved');
  await orch.killWorker({ worker: original.name });
  const replacement = await spawn(original.name, { workspace: 'worktree' });
  assert.equal(replacement.worktreePath, original.worktreePath + '-g2');
  assert.equal(replacement.branchName, original.branchName + '-g2');
  assert.ok(git('branch', '--list', original.branchName!).includes(original.branchName!));
  assert.ok(orch.store.getAllMessages(swarm.id).some(m => m.kind === 'system' && m.text.includes(original.worktreePath!)));
  assert.equal(orch.pruneWorktrees().removedCount, 0);
  const restored = new SwarmOrchestrator({ dataDir });
  try {
    assert.deepEqual(restored.pruneWorktrees({ dryRun: true }).candidates, []);
    assert.equal(readFileSync(edit, 'utf8'), 'unsaved');
  } finally {
    await restored.shutdown();
  }
  await orch.killWorker({ worker: replacement.name, removeWorktree: true });
  assert.equal(replacement.worktreePath, null);
  assert.equal(readFileSync(edit, 'utf8'), 'unsaved');
});

test('a lead cannot grant host commands, unrestricted sandbox, sharing, force reset or unscoped ownership', async t => {
  const { spawn, swarm, team, initRepo, git } = fixture(t);
  initRepo();
  await spawn('lead', { tier: 'sub_orchestrator' });
  const request = { name: 'child', brief: 'Implement', owned_files: ['src/**'] };
  await assert.rejects(team('team_spawn_worker', { ...request, completion_gate: { verify_command: 'echo blocked' } }), /verify_command/);
  await assert.rejects(team('team_spawn_worker', { ...request, sandbox: 'danger-full-access' }), /danger-full-access/);
  await assert.rejects(team('team_spawn_worker', { ...request, share_deps: 'junction' }), /junction/);
  await assert.rejects(team('team_spawn_worker', { ...request, share_paths: ['cache'] }), /share_paths/);
  await team('team_spawn_worker', request);
  const child = swarm.members.child;
  assert.equal(child.workspaceMode, 'worktree');
  assert.notEqual(child.cwd, swarm.workspaceDir);
  assert.equal(child.sandbox, 'workspace-write');
  await assert.rejects(team('team_worktree', { worker: 'child', action: 'cleanup' }), /working/);
  const recycle = { worker: 'child', action: 'recycle', text: 'Next' };
  await assert.rejects(team('team_control', { ...recycle, force: true }), /force/);
  await assert.rejects(team('team_control', { ...recycle, owned_files: [] }), /owned_files/);
  assert.deepEqual(child.ownedFiles, ['src/**']);
  git('switch', '-q', swarm.groups.api.integrationBranch!);
  await assert.rejects(team('team_worktree', { worker: 'child', action: 'merge' }), /checked out/);
});

test('lead split approval binds the original proposer, preserves scope and defaults new slices to worktrees', async t => {
  const { orch, spawn, team, swarm, initRepo } = fixture(t);
  initRepo();
  await spawn('lead', { tier: 'sub_orchestrator' });
  const options = { parent: 'lead', ownedFiles: ['src/**'] };
  await spawn('dev', options);
  const propose = (ownedFiles: string[]) => orch.proposeSplit({
    proposer: 'dev', rationale: 'Parallel changes', continueSlice: 0,
    slices: [
      { name: 'dev', brief: 'Keep', focus: 'Keep', ownedFiles },
      { name: 'other', brief: 'New', focus: 'New', ownedFiles: ['test/**'] },
    ],
  }).proposalId;
  const approve = (id: string) => team('team_control', { action: 'approve_split', proposal_id: id });
  const stale = propose(['src/lib/**']);
  await orch.killWorker({ worker: 'dev' });
  const replacement = await spawn('dev', options);
  await assert.rejects(approve(stale), /replaced/);
  await assert.rejects(approve(propose([])), /owned_files/);
  assert.deepEqual(replacement.ownedFiles, options.ownedFiles);
  const current = propose(['src/lib/**']);
  replacement.group = 'qa';
  await assert.rejects(approve(current), /team/);
  replacement.group = 'api';
  await approve(current);
  assert.deepEqual(replacement.ownedFiles, ['src/lib/**']);
  assert.equal(swarm.members.other.workspaceMode, 'worktree');
});

test('worktree instructions warn about actual shared junctions', async t => {
  const { spawn, workspaceDir, initRepo, instructions } = fixture(t);
  initRepo();
  writeFileSync(join(workspaceDir, '.gitignore'), 'node_modules/\n');
  directory(workspaceDir, 'node_modules');
  const member = await spawn('writer', { workspace: 'worktree', shareDeps: 'junction' });
  if (!existsSync(join(member.cwd, 'node_modules'))) return t.skip('Directory links unavailable');
  assert.ok(instructions[0].includes('SAFETY: Bridged shared directories (node_modules) link to the parent repo — NEVER run npm ci, pnpm install, rm -rf, or modify files inside them.'));
});

for (const action of ['kill', 'shutdown', 'timeout'] as const) {
  test(`${action} stops the verifier subprocess and its control tokens are stripped`, async t => {
    const { orch, swarm, spawn, complete, dataDir } = fixture(t);
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    server.unref();
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const worker = await spawn('verifier', { completionGate: {
      verifyCommand: 'node verify.cjs', verifyTimeoutSeconds: 5, maxRetries: action === 'timeout' ? 0 : 1,
    } });
    const cwd = directory(dataDir, 'worktrees', 'verification', 'child');
    worker.cwd = worker.worktreePath = cwd;
    const names = [
      'AGY_SWARM_WORKER_TOKEN', 'AGY_CODEX_SWARMS_ADMIN_TOKEN', 'AGY_CODEX_SWARMS_WAIT_TOKEN',
      'OAISWARM_ADMIN_TOKEN', 'OAISWARM_WAIT_TOKEN',
    ];
    // A pipe held by the shell alone cannot prove its descendant has exited.
    // Have the actual test runner report its environment and keep a socket open.
    writeFileSync(join(cwd, 'verify.cjs'), `
      const socket = require('node:net').connect(${address.port}, '127.0.0.1', () => {
        socket.write(${JSON.stringify(names)}.filter(name => name in process.env).join(',') || 'clear');
      });
      socket.on('close', () => process.exit(0));
      socket.resume();
      setTimeout(() => process.exit(1), 15000).unref();
    `);
    const connection = once(server, 'connection', { signal: AbortSignal.timeout(8000) });
    const original = names.map(name => process.env[name]);
    if (action === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      for (const name of names) process.env[name] = 'test-token';
      complete(worker);
    } finally {
      names.forEach((name, i) => {
        if (original[i] === undefined) delete process.env[name];
        else process.env[name] = original[i];
      });
    }
    const [socket] = await connection as [Socket];
    t.after(() => { socket.destroy(); });
    socket.on('error', () => { /* Windows may reset the connection on forced exit. */ });
    const [tokens] = await once(socket, 'data', { signal: AbortSignal.timeout(2000) });
    assert.equal(String(tokens), 'clear');
    const restricted = process.platform === 'win32' &&
      spawnSync('tasklist.exe', ['/FI', 'PID eq ' + process.pid], { windowsHide: true }).status !== 0;
    const closed = new Promise<void>(done => socket.once('close', () => done()));
    if (action === 'kill') {
      const result = await orch.killWorker({ worker: worker.name, removeWorktree: true });
      assert.equal(worker.status, 'killed');
      if (restricted && result.worktreeNote?.includes('Could not confirm')) {
        assert.ok(existsSync(cwd));
        assert.equal(worker.worktreePath, cwd);
      } else {
        assert.ok(!existsSync(cwd), result.worktreeNote);
      }
    } else if (action === 'timeout') {
      t.mock.timers.tick(5000);
      await Promise.resolve();
      t.mock.timers.tick(300);
      t.mock.timers.reset();
    } else {
      await orch.shutdown();
    }
    if (restricted) {
      t.diagnostic('Windows denies process enumeration. Verified the restricted cleanup path.');
      socket.destroy();
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; socket.destroy(); }, 3000);
    await closed;
    clearTimeout(timer);
    assert.ok(!timedOut, 'verifier subprocess remained connected');
    if (action === 'timeout') {
      const failed = () => orch.store.getWorkerEvents(swarm.id, worker.name)
        .some(e => e.status === 'failed' && e.summary.includes('(timeout)'));
      for (let i = 0; i < 300 && !failed(); i++) await delay(20);
      assert.ok(failed(), 'verifier did not report a timeout');
    }
    assert.equal(worker.gateRetries, 0);
  });
}

test('Codex approvals decline stale threads and turns even in never mode', async t => {
  const { orch, spawn } = fixture(t);
  const member = await spawn('dev', { approvalMode: 'never' });
  const replies: unknown[] = [];
  orch.codex.respondToServerRequest = (_, result) => { replies.push(result.decision); };
  const request = (threadId: string, turnId?: string) => orch.codex.emit('serverRequest', {
    id: replies.length, method: 'item/commandExecution/requestApproval', params: { threadId, turnId },
  });
  const thread = member.threadId!;
  request('unknown');
  request(thread, 'stale');
  request(thread, member.activeTurnId!);
  member.threadId = 'replacement';
  request(thread);
  member.threadId = thread;
  member.approvalMode = 'auto_review';
  request(thread, member.activeTurnId!);
  const [{ id }] = orch.getWorkerDetail({ worker: member.name }).approvals;
  member.activeTurnId = 'next-turn';
  assert.equal(orch.resolveApproval({ approvalId: id, decision: 'accept' }).resolved, false);
  await orch.killWorker({ worker: member.name });
  request(thread);
  assert.deepEqual(replies, ['decline', 'decline', 'accept', 'decline', 'decline', 'decline']);
});

test('IPC validates destructive inputs, binds conversations and limits wait tokens to GET /wait and /health', async t => {
  const { orch, swarm, spawn, dataDir } = fixture(t);
  const first = await spawn('first');
  const second = orch.initSwarm({ conversationId: 'second' });
  const other = await spawn('second', { swarmId: second.id });
  const ipc = new ControlIpcServer(orch);
  try {
    const { url, token, waitToken } = await ipc.start();
    assert.ok(waitToken && waitToken !== token);
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'control.json'), 'utf8')).waitToken, waitToken);
    const status = async (path: string, bearer: string, payload?: object) => {
      const response = await fetch(url + path, {
        method: payload ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
        body: payload && JSON.stringify(payload),
      });
      await response.text();
      return response.status;
    };
    const kill = { action: 'kill_all', swarmId: swarm.id };
    assert.equal(await status('/control', token, { ...kill, removeWorktree: 'false' }), 400);
    assert.equal(await status('/control', token, { action: 'kill_all', conversationId: 'unknown' }), 404);
    assert.equal(await status('/control', waitToken, kill), 401);
    assert.equal(await status('/snapshot', waitToken), 401);
    assert.equal(await status('/health', waitToken), 200);
    assert.equal(await status('/health', waitToken, {}), 401);
    orch.store.appendMessage(swarm.id, first.name, '@coordinator finished', 'post');
    assert.equal(await status('/wait?swarm_id=' + swarm.id + '&since_seq=0&timeout=1', waitToken), 200);
    assert.ok(!first.killed && !other.killed);
    assert.equal(await status('/control', token, { action: 'kill_all', conversationId: 'first' }), 200);
    assert.ok(first.killed && !other.killed);
  } finally {
    await ipc.stop();
  }
});

test('BoardStore cleans only stale owned temps and restores shared paths', t => {
  const { orch, dataDir, swarm } = fixture(t);
  orch.initSwarm({ swarmId: swarm.id, sharePaths: ['assets/cache', 'vendor'] });
  orch.store.flushAll();
  const dir = join(dataDir, 'swarms', swarm.id);
  const stale = join(dir, 'members.json.agy-codex-swarms-1234-deadbeef.tmp');
  const legacy = join(dir, 'members.json.oaiswarm-1234-deadbeef.tmp');
  const recent = join(dir, 'members.json.agy-codex-swarms-1234-aabbccdd.tmp');
  const unrelated = [join(dataDir, 'user.tmp'), join(dir, 'user.tmp')];
  for (const file of [stale, legacy, ...unrelated]) {
    writeFileSync(file, 'old');
    utimesSync(file, new Date(0), new Date(0));
  }
  writeFileSync(recent, 'pending');
  const restored = new BoardStore(dataDir);
  assert.deepEqual(restored.getSwarm(swarm.id)?.sharePaths, ['assets/cache', 'vendor']);
  assert.ok(!existsSync(stale));
  assert.ok(!existsSync(legacy));
  for (const file of unrelated) assert.equal(readFileSync(file, 'utf8'), 'old');
  assert.equal(readFileSync(recent, 'utf8'), 'pending');
});

test('evicted worker history survives event compaction on the next append', t => {
  const { orch, dataDir, swarm } = fixture(t);
  const append = (worker: string, n: number) => orch.store.appendWorkerEvent(swarm.id, worker, {
    id: String(n), time: swarm.createdAt, kind: 'system', summary: 'entry ' + n,
  });
  for (let n = 1; n <= 449; n++) append('original', n);
  for (let n = 1; n <= 65; n++) append('peer-' + n, n);
  append('original', 450);
  const retained = Array.from({ length: 250 }, (_, i) => String(201 + i));
  for (const store of [orch.store, new BoardStore(dataDir)]) {
    assert.deepEqual(store.getWorkerEvents(swarm.id, 'original', 300).map(e => e.id), retained);
  }
});

test('plugin installer refuses a non-plugin .git directory without touching its hooks', t => {
  const { workspaceDir } = fixture(t);
  const target = directory(workspaceDir, '.git');
  const hook = join(directory(target, 'hooks'), 'pre-commit');
  writeFileSync(hook, 'my hook');
  const script = fileURLToPath(new URL('../scripts/install-plugin.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    env: { ...process.env, AGY_CODEX_SWARMS_PLUGIN_DIR: '', OAISWARM_PLUGIN_DIR: target },
    cwd: workspaceDir, encoding: 'utf8', windowsHide: true,
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing.*plugin/i);
  assert.equal(readFileSync(hook, 'utf8'), 'my hook');
  assert.ok(!existsSync(join(target, 'plugin.json')));
});

