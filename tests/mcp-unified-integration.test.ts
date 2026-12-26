import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseClaudeRateLimitEvent } from '../src/server/claude-client.js';
import type { ComputeDoctorReport } from '../src/server/compute-analytics.js';
import { ComputeStore, type ComputeSnapshot } from '../src/server/compute-store.js';
import {
  createAgyCodexSwarmsMcpServer,
  MAX_MCP_RESPONSE_BYTES,
  MAX_MCP_UI_RESPONSE_BYTES,
} from '../src/server/mcp-server.js';
import { SwarmOrchestrator } from '../src/server/orchestrator.js';
import type { PortfolioSyncResult } from '../src/server/portfolio-sync.js';
import { DEFAULT_CLAUDE_MODELS, DEFAULT_GEMINI_MODELS } from '../src/server/runtime-adapter.js';

function textOf(res: unknown): string {
  const content = (res as { content?: Array<{ type?: string; text?: string }> })?.content ?? [];
  return content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}

function mockAllRuntimes(orch: SwarmOrchestrator) {
  let seq = 0;

  const stubClient = (client: unknown, runtime: 'codex' | 'gemini' | 'claude', models: unknown[]) => {
    const anyClient = client as Record<string, unknown>;
    anyClient.getBinaryInfo = () => ({
      runtime,
      available: true,
      path: `/fake/${runtime}`,
      version: '1.0.0-test',
      source: 'test',
    });
    anyClient.isConnected = () => true;
    anyClient.ensureStarted = async () => {};
    anyClient.getCachedModels = () => models;
    anyClient.startThread = async () => ({ threadId: `${runtime}-thread-${++seq}` });
    anyClient.startTurn = async ({ threadId }: { threadId: string }) => {
      const turnId = `${runtime}-turn-${++seq}`;
      setImmediate(() => {
        (client as { emit: (ev: string, data: unknown) => void }).emit('notification', {
          runtime,
          method: 'turn/started',
          params: { threadId, turn: { id: turnId } },
        });
        (client as { emit: (ev: string, data: unknown) => void }).emit('notification', {
          runtime,
          method: 'item/completed',
          params: { threadId, item: { type: 'agentMessage', id: `msg-${seq}`, text: `OK from ${runtime}` } },
        });
        (client as { emit: (ev: string, data: unknown) => void }).emit('notification', {
          runtime,
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed' } },
        });
      });
      return { turnId };
    };
    anyClient.unsubscribeThread = async () => {};
  };

  stubClient(orch.gemini, 'gemini', DEFAULT_GEMINI_MODELS);
  stubClient(orch.claude, 'claude', DEFAULT_CLAUDE_MODELS);
  stubClient(orch.codex, 'codex', [
    {
      id: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      description: 'Test model',
      runtime: 'codex',
      isDefault: true,
      hidden: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
  ]);
}

function formatGcpLogStamp(date: Date): string {
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${day}T${hour}:${minute}`;
}

test('codex_swarm_resources supports action="doctor" and enriches action="status" with burn/runway & findings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-resources-unified-'));
  const workDir = join(dir, 'repo');
  const gcpDir = join(dir, 'gcp');
  const placaDir = join(gcpDir, 'placa');
  const useDir = join(gcpDir, 'use');
  const wantDir = join(gcpDir, 'want');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(placaDir, { recursive: true });
  mkdirSync(useDir, { recursive: true });
  mkdirSync(wantDir, { recursive: true });

  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const twoHoursAgo = new Date(now.getTime() - 2 * 3_600_000);
  const twoHoursYm = `${twoHoursAgo.getFullYear()}-${String(twoHoursAgo.getMonth() + 1).padStart(2, '0')}`;

  // CPU down, GPU UP with NO requesters and NO leases -> triggers IDLE_GPU_VM_BURNING (warn)
  writeFileSync(join(gcpDir, 'state'), '26/12 19:00 none: nobody asks, USD 40.00 this month\n');
  writeFileSync(join(gcpDir, 'size'), '16\n');
  writeFileSync(join(gcpDir, 'zone'), 'us-central1-a\n');
  writeFileSync(join(gcpDir, 'rate'), '0.35\n');
  writeFileSync(join(placaDir, 'state'), '26/12 19:05 up, USD 40.00 this month\n');
  writeFileSync(join(placaDir, 'rate'), '0.56\n');
  // 120 min @ $0.56/h = $1.12 in last 24h
  writeFileSync(join(useDir, twoHoursYm), `120 ${formatGcpLogStamp(twoHoursAgo)} aethelion 0.56\n`);
  if (twoHoursYm !== ym) {
    writeFileSync(join(useDir, ym), `60 ${formatGcpLogStamp(now)} brielu 0.35\n`);
  }

  const orch = new SwarmOrchestrator({ dataDir: join(dir, 'data'), defaultWorkspaceDir: workDir });
  const isolatedCompute = new ComputeStore(join(dir, 'data'), {
    gcpDir,
    remoteRunCacheDir: join(dir, 'rr'),
    brieluCacheDir: join(dir, 'brielu'),
    a3dQueueDir: join(dir, 'a3d'),
  });
  // Keep local disk goal low in test fixture so host PC disk space never causes unrelated findings.
  const cfg = isolatedCompute.getConfig();
  isolatedCompute.updateConfig({
    localPc: { ...cfg.localPc, diskGoalFreeGb: 1 },
    cloudBudget: {
      ...cfg.cloudBudget,
      monthlyCapUsd: 200,
      hardStopUsd: 190,
      promoCreditsRemainingUsd: 250,
      promoCreditsBaselineSpendUsd: 0,
      promoCreditsSafetyBufferUsd: 10,
      promoCreditsExpiresAt: '2027-03-11',
    },
  });
  (orch as unknown as { compute: ComputeStore }).compute = isolatedCompute;

  const server = createAgyCodexSwarmsMcpServer({ orchestrator: orch });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-unified', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. action="doctor" returns structured ComputeDoctorReport and formatted text
    const doctorRes = await client.callTool({
      name: 'codex_swarm_resources',
      arguments: { action: 'doctor' },
    });
    assert.equal((doctorRes as { isError?: boolean }).isError, undefined);
    const doctorText = textOf(doctorRes);
    const doctorReport = (doctorRes as { structuredContent?: ComputeDoctorReport }).structuredContent!;
    assert.ok(doctorText.includes('Compute Doctor ['));
    assert.ok(doctorText.includes('Burn/Runway:'));
    assert.ok(doctorText.includes('IDLE_GPU_VM_BURNING'));
    assert.equal(doctorReport.burn.activeHourlyBurnUsd, 0.56);
    assert.ok(doctorReport.burn.last24hUsd >= 1.1, `Expected last24hUsd >= 1.1, got ${doctorReport.burn.last24hUsd}`);
    assert.ok(doctorReport.findings.some((f) => f.code === 'IDLE_GPU_VM_BURNING' && f.severity === 'warn'));

    // 2. action="status" keeps existing lines & ComputeSnapshot shape while adding Burn/Runway & Doctor counts
    const statusRes = await client.callTool({
      name: 'codex_swarm_resources',
      arguments: { action: 'status' },
    });
    assert.equal((statusRes as { isError?: boolean }).isError, undefined);
    const statusBytes = Buffer.byteLength(JSON.stringify(statusRes), 'utf8');
    assert.ok(statusBytes <= MAX_MCP_UI_RESPONSE_BYTES);
    const statusText = textOf(statusRes);
    const statusSnap = (statusRes as { structuredContent?: ComputeSnapshot }).structuredContent!;
    assert.ok(statusText.includes('PC Local ['));
    assert.ok(statusText.includes('GCP CPU ('));
    assert.ok(statusText.includes('GCP GPU ('));
    assert.ok(statusText.includes('Cloud Budget ('));
    assert.ok(statusText.includes('Burn/Runway: live $0.56/h'));
    assert.ok(statusText.includes('Doctor ['));
    assert.ok(statusText.includes('IDLE_GPU_VM_BURNING'));
    assert.ok(statusText.includes('Global Lease Pools:'));
    assert.equal(statusSnap.cloud.gcpGpu.status, 'up');
    assert.equal(statusSnap.analytics.activeHourlyBurnUsd, 0.56);

    // 3. Hard-stop breach escalates doctor to critical & surfaces BUDGET_HARD_STOP_HIT in both doctor and status
    writeFileSync(join(useDir, ym), `12000 ${formatGcpLogStamp(now)} aethelion 1.00\n`); // $200 > $190 hard stop
    const critDoctorRes = await client.callTool({
      name: 'codex_swarm_resources',
      arguments: { action: 'doctor' },
    });
    const critReport = (critDoctorRes as { structuredContent?: ComputeDoctorReport }).structuredContent!;
    assert.equal(critReport.health, 'critical');
    assert.ok(critReport.findings.some((f) => f.code === 'BUDGET_HARD_STOP_HIT' && f.severity === 'critical'));

    const critStatusRes = await client.callTool({
      name: 'codex_swarm_resources',
      arguments: { action: 'status' },
    });
    const critStatusText = textOf(critStatusRes);
    assert.ok(critStatusText.includes('Doctor [CRITICAL]:'));
    assert.ok(critStatusText.includes('BUDGET_HARD_STOP_HIT'));
  } finally {
    await client.close();
    await server.close();
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('codex_swarm_status includes compact Headroom forecast line when quota telemetry exists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-status-forecast-'));
  const workDir = join(dir, 'repo');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, 'README.md'), '# test\n');

  const orch = new SwarmOrchestrator({ dataDir: join(dir, 'data'), defaultWorkspaceDir: workDir });
  orch.ensureCodexReady = async () => {};
  const swarm = orch.initSwarm({ title: 'Forecast Status Test', workspaceDir: workDir });

  const server = createAgyCodexSwarmsMcpServer({ orchestrator: orch });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-status', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // Before quota data exists, Headroom forecast is omitted cleanly
    const noQuotaRes = await client.callTool({
      name: 'codex_swarm_status',
      arguments: { swarm_id: swarm.id },
    });
    assert.ok(!textOf(noQuotaRes).includes('Headroom forecast:'));

    const nowMs = Date.now();
    // Gemini in live PRE_RESET_SURGE (5h 63% / 64m, 7d 12% / 71m)
    orch.quota.recordGeminiUsageResponse(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.63, reset_time: new Date(nowMs + 64 * 60_000).toISOString() },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.12, reset_time: new Date(nowMs + 71 * 60_000).toISOString() },
            ],
          },
        ],
      },
      nowMs,
    );
    // Codex in CRITICAL_SURVIVAL_MODE (85% used / 15% left, 4d reset)
    orch.quota.recordReadResponse(
      {
        rateLimits: {
          limitId: 'codex',
          limitName: 'Codex',
          planType: 'pro',
          primary: { windowDurationMins: 10080, usedPercent: 85, resetsAt: Math.floor(nowMs / 1000) + 4 * 86400 },
        },
      },
      nowMs,
    );
    // Claude healthy (25% used / 75% left, 3d reset)
    orch.quota.recordSparseNotification(
      {
        rateLimits: parseClaudeRateLimitEvent({
          status: 'allowed',
          unifiedWindows: {
            seven_day: { utilization: 0.25, resetsAt: Math.floor(nowMs / 1000) + 3 * 86400, status: 'allowed' },
          },
        }),
      },
      nowMs,
    );

    const statusRes = await client.callTool({
      name: 'codex_swarm_status',
      arguments: { swarm_id: swarm.id },
    });
    const bytes = Buffer.byteLength(JSON.stringify(statusRes), 'utf8');
    assert.ok(bytes <= MAX_MCP_RESPONSE_BYTES, `codex_swarm_status exceeded byte budget: ${bytes}`);

    const statusText = textOf(statusRes);
    assert.ok(statusText.includes('Quota posture ('));
    assert.ok(statusText.includes('Headroom forecast:'));
    const forecastLine = statusText.split('\n').find((l) => l.startsWith('Headroom forecast:')) ?? '';
    assert.ok(forecastLine.includes('gemini=SURGE_NOW'), `Expected gemini=SURGE_NOW in: ${forecastLine}`);
    assert.ok(forecastLine.includes('codex=SWITCH_RUNTIME'), `Expected codex=SWITCH_RUNTIME in: ${forecastLine}`);
    assert.ok(forecastLine.includes('[best: gemini]'), `Expected [best: gemini] in: ${forecastLine}`);
    assert.ok(
      forecastLine.includes('unused at reset') || forecastLine.includes('to cap'),
      `Expected unused/exhaustion metric in: ${forecastLine}`,
    );
    assert.ok(forecastLine.length < 240, `Expected compact Headroom forecast line, got length ${forecastLine.length}`);

    // Compact status stays minimal and omits quota/forecast block
    const compactRes = await client.callTool({
      name: 'codex_swarm_status',
      arguments: { swarm_id: swarm.id, compact: true },
    });
    assert.ok(!textOf(compactRes).includes('Headroom forecast:'));
  } finally {
    await client.close();
    await server.close();
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('orchestrator.spawnWorkers auto-enables surgeBonus for PRE_RESET_SURGE builder -> gemini-4-neon xhigh without affecting normal/conservation routing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-orch-surge-spawn-'));
  const workDir = join(dir, 'repo');
  mkdirSync(workDir, { recursive: true });
  const orch = new SwarmOrchestrator({ dataDir: join(dir, 'data'), defaultWorkspaceDir: workDir });
  mockAllRuntimes(orch);

  const server = createAgyCodexSwarmsMcpServer({ orchestrator: orch });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-spawn', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const swarm = orch.initSwarm({ title: 'Unified Surge Spawn Test', workspaceDir: workDir });
    const nowMs = Date.now();

    // 1) Gemini in PRE_RESET_SURGE (7d 12% / 71m, 5h 63% / 64m), Claude healthy (75% left)
    orch.quota.recordGeminiUsageResponse(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.63, reset_time: new Date(nowMs + 64 * 60_000).toISOString() },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.12, reset_time: new Date(nowMs + 71 * 60_000).toISOString() },
            ],
          },
        ],
      },
      nowMs,
    );
    orch.quota.recordSparseNotification(
      {
        rateLimits: parseClaudeRateLimitEvent({
          status: 'allowed',
          unifiedWindows: {
            seven_day: { utilization: 0.25, resetsAt: Math.floor(nowMs / 1000) + 4 * 86400, status: 'allowed' },
          },
        }),
      },
      nowMs,
    );

    const surgeSpawn = await orch.spawnWorkers({
      swarmId: swarm.id,
      name: 'surge-builder',
      runtime: 'auto',
      modelTier: 'builder',
      brief: 'Ship high-ROI feature during Gemini surge',
    });
    const surgeMember = surgeSpawn.spawned[0];
    assert.equal(surgeMember.runtime, 'gemini');
    assert.equal(surgeMember.model, 'gemini-4-neon');
    assert.equal(surgeMember.effort, 'xhigh');
    assert.ok(surgeSpawn.routingReason?.includes('PRE_RESET_SURGE'));
    assert.ok(surgeSpawn.routingReason?.includes('xhigh'));

    // Verify decision.reason was logged cleanly on the board and in worker spawn event
    const sysPosts = orch.store.getAllMessages(swarm.id).filter((m) => m.kind === 'system');
    assert.ok(sysPosts.some((m) => m.text.includes('PRE_RESET_SURGE') && m.text.includes('xhigh')));
    const workerEvents = orch.store.getWorkerEvents(swarm.id, 'surge-builder');
    assert.ok(workerEvents.some((e) => e.detail?.includes('PRE_RESET_SURGE')));

    // Also verify MCP codex_swarm_add surfaces Routing reason cleanly
    const mcpSpawnRes = await client.callTool({
      name: 'codex_swarm_add',
      arguments: {
        swarm_id: swarm.id,
        name: 'surge-mcp',
        runtime: 'auto',
        model_tier: 'builder',
        brief: 'MCP surge spawn check',
      },
    });
    assert.equal((mcpSpawnRes as { isError?: boolean }).isError, undefined);
    const mcpSpawnText = textOf(mcpSpawnRes);
    assert.ok(mcpSpawnText.includes('gemini-4-neon (xhigh)'));
    assert.ok(mcpSpawnText.includes('Routing: PRE_RESET_SURGE'));

    // 2) Normal posture (no runtime in PRE_RESET_SURGE): builder picks healthiest Claude Opus 5.6 (medium)
    orch.quota.recordGeminiUsageResponse(
      {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.65, reset_time: new Date(nowMs + 4 * 3_600_000).toISOString() },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.60, reset_time: new Date(nowMs + 5 * 86_400_000).toISOString() },
            ],
          },
        ],
      },
      nowMs + 1000,
    );
    const normalSpawn = await orch.spawnWorkers({
      swarmId: swarm.id,
      name: 'normal-builder',
      runtime: 'auto',
      modelTier: 'builder',
      brief: 'Normal builder slice',
    });
    assert.equal(normalSpawn.spawned[0].runtime, 'claude');
    assert.equal(normalSpawn.spawned[0].model, 'claude-opus-5-6');
    assert.equal(normalSpawn.spawned[0].effort, 'medium');

    // 3) Conservation posture on Claude under budgetGuard="enforce": steps builder down to Sonnet 5.6 (medium)
    orch.quota.recordSparseNotification(
      {
        rateLimits: parseClaudeRateLimitEvent({
          status: 'allowed',
          unifiedWindows: {
            seven_day: { utilization: 0.72, resetsAt: Math.floor(nowMs / 1000) + 5 * 86400, status: 'allowed' },
          },
        }),
      },
      nowMs + 2000,
    );
    const consSpawn = await orch.spawnWorkers({
      swarmId: swarm.id,
      name: 'cons-builder',
      runtime: 'claude',
      modelTier: 'builder',
      budgetGuard: 'enforce',
      brief: 'Conservation builder slice',
    });
    assert.equal(consSpawn.spawned[0].runtime, 'claude');
    assert.equal(consSpawn.spawned[0].model, 'claude-sonnet-5-6');
    assert.equal(consSpawn.spawned[0].effort, 'medium');
  } finally {
    await client.close();
    await server.close();
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ui_compute includes doctor consistent with codex_swarm_resources(doctor) and ui_portfolio returns computeHealth + headroomForecast', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-ui-compute-portfolio-'));
  const workDir = join(dir, 'repo');
  const dataDir = join(dir, 'data');
  const gcpDir = join(dir, 'gcp');
  const placaDir = join(gcpDir, 'placa');
  const useDir = join(gcpDir, 'use');
  const hqDir = join(dir, 'portfolio-hq');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(placaDir, { recursive: true });
  mkdirSync(useDir, { recursive: true });
  mkdirSync(hqDir, { recursive: true });

  const now = new Date();
  const twoHoursAgo = new Date(now.getTime() - 2 * 3_600_000);
  const twoHoursYm = `${twoHoursAgo.getFullYear()}-${String(twoHoursAgo.getMonth() + 1).padStart(2, '0')}`;
  writeFileSync(join(gcpDir, 'state'), '26/12 19:00 none: nobody asks, USD 42.00 this month\n');
  writeFileSync(join(gcpDir, 'size'), '16\n');
  writeFileSync(join(gcpDir, 'zone'), 'us-central1-a\n');
  writeFileSync(join(gcpDir, 'rate'), '0.35\n');
  writeFileSync(join(placaDir, 'state'), '26/12 19:05 up, USD 42.00 this month\n');
  writeFileSync(join(placaDir, 'rate'), '0.56\n');
  writeFileSync(join(useDir, twoHoursYm), `90 ${formatGcpLogStamp(twoHoursAgo)} aethelion 0.56\n`);

  writeFileSync(
    join(hqDir, 'PORTFOLIO_MANIFEST.json'),
    JSON.stringify({
      schema_version: '1.0.0',
      updated_at: now.toISOString(),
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
          primary_repo: workDir,
          owned_scope: ['productos/bay9/**'],
          external_inflight: { t3_claude_sessions: 0, codex_desktop_threads: 0 },
          worktree_audit: { source: 'test', total: 1, dirty: 0, ahead_unmerged: 0, highlights: ['clean'] },
          recommended_swarm: {
            lead: 'gemini-4-neon (medium)',
            builders: ['claude-opus-5-6 (medium)'],
            qa_cross_family: 'gpt-6.3-astra (high)',
            cheap_discovery: 'claude-haiku-5-5 (low)',
          },
          next_action: 'Ready',
          kickoff_prompt: 'Start bay9',
        },
      ],
    }),
  );

  const prevHqEnv = process.env.AGY_PORTFOLIO_HQ_DIR;
  process.env.AGY_PORTFOLIO_HQ_DIR = hqDir;

  const orch = new SwarmOrchestrator({ dataDir, defaultWorkspaceDir: workDir });
  const isolatedCompute = new ComputeStore(dataDir, {
    gcpDir,
    remoteRunCacheDir: join(dir, 'rr'),
    brieluCacheDir: join(dir, 'brielu'),
    a3dQueueDir: join(dir, 'a3d'),
  });
  const cfg = isolatedCompute.getConfig();
  isolatedCompute.updateConfig({
    localPc: { ...cfg.localPc, diskGoalFreeGb: 1 },
    cloudBudget: {
      ...cfg.cloudBudget,
      monthlyCapUsd: 200,
      hardStopUsd: 190,
      promoCreditsRemainingUsd: 250,
      promoCreditsBaselineSpendUsd: 0,
      promoCreditsSafetyBufferUsd: 10,
      promoCreditsExpiresAt: '2027-03-11',
    },
  });
  (orch as unknown as { compute: ComputeStore }).compute = isolatedCompute;

  // Populate live quota across all 3 runtimes so headroomForecast is populated in ui_portfolio
  const nowMs = Date.now();
  orch.quota.recordGeminiUsageResponse(
    {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.63, reset_time: new Date(nowMs + 64 * 60_000).toISOString() },
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.12, reset_time: new Date(nowMs + 71 * 60_000).toISOString() },
          ],
        },
      ],
    },
    nowMs,
  );
  orch.quota.recordSparseNotification(
    {
      rateLimits: parseClaudeRateLimitEvent({
        status: 'allowed',
        unifiedWindows: {
          seven_day: { utilization: 0.25, resetsAt: Math.floor(nowMs / 1000) + 3 * 86400, status: 'allowed' },
        },
      }),
    },
    nowMs,
  );
  orch.quota.recordReadResponse(
    {
      rateLimits: {
        limitId: 'codex',
        limitName: 'Codex',
        planType: 'pro',
        primary: { windowDurationMins: 10080, usedPercent: 85, resetsAt: Math.floor(nowMs / 1000) + 4 * 86400 },
      },
    },
    nowMs,
  );

  const server = createAgyCodexSwarmsMcpServer({ orchestrator: orch });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-ui-compute-portfolio', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1) ui_compute returns all existing ComputeSnapshot fields PLUS doctor matching codex_swarm_resources(doctor)
    const uiComputeRes = await client.callTool({
      name: 'ui_compute',
      arguments: { action: 'get' },
    });
    assert.equal((uiComputeRes as { isError?: boolean }).isError, undefined);
    const uiComputeData = (uiComputeRes as {
      structuredContent?: ComputeSnapshot & { doctor?: ComputeDoctorReport };
    }).structuredContent!;
    assert.ok(uiComputeData.config && uiComputeData.cloud && uiComputeData.localPc && uiComputeData.budgetGuard);
    assert.ok(uiComputeData.analytics && uiComputeData.gcpCpuPins && uiComputeData.poolStatus);
    assert.ok(uiComputeData.doctor, 'ui_compute should include doctor report');
    assert.ok(['healthy', 'degraded', 'critical'].includes(uiComputeData.doctor.health));
    assert.ok(Array.isArray(uiComputeData.doctor.findings));
    assert.ok(uiComputeData.doctor.findings.some((f) => f.code === 'IDLE_GPU_VM_BURNING'));

    const resDoctor = await client.callTool({
      name: 'codex_swarm_resources',
      arguments: { action: 'doctor' },
    });
    assert.equal((resDoctor as { isError?: boolean }).isError, undefined);
    const doctorData = (resDoctor as { structuredContent?: ComputeDoctorReport }).structuredContent!;
    assert.equal(uiComputeData.doctor.health, doctorData.health);
    assert.deepEqual(uiComputeData.doctor.burn, doctorData.burn);
    assert.deepEqual(
      uiComputeData.doctor.findings.map((f) => f.code),
      doctorData.findings.map((f) => f.code),
    );

    // 2) ui_portfolio returns computeHealth and headroomForecast cleanly when quota is present
    const uiPortfolioRes = await client.callTool({
      name: 'ui_portfolio',
      arguments: { refresh: false },
    });
    assert.equal((uiPortfolioRes as { isError?: boolean }).isError, undefined);
    const portfolioData = (uiPortfolioRes as { structuredContent?: PortfolioSyncResult }).structuredContent!;
    assert.equal(portfolioData.available, true);
    assert.equal(portfolioData.manifest?.fronts.length, 1);

    assert.ok(portfolioData.computeHealth, 'ui_portfolio should include computeHealth');
    assert.ok(['healthy', 'degraded', 'critical'].includes(portfolioData.computeHealth.health));
    assert.equal(typeof portfolioData.computeHealth.activeHourlyBurnUsd, 'number');
    assert.equal(typeof portfolioData.computeHealth.monthlySpendUsd, 'number');
    assert.equal(typeof portfolioData.computeHealth.activeLeases, 'number');
    assert.equal(typeof portfolioData.computeHealth.activeWaiters, 'number');

    assert.ok(portfolioData.headroomForecast, 'ui_portfolio should include headroomForecast when quota is present');
    assert.equal(portfolioData.headroomForecast.recommendedRuntime, 'gemini');
    assert.equal(portfolioData.headroomForecast.rankedRuntimes[0], 'gemini');
    assert.equal(portfolioData.headroomForecast.runtimes.gemini.recommendedAction, 'SURGE_NOW');
    assert.equal(portfolioData.headroomForecast.runtimes.codex.recommendedAction, 'SWITCH_RUNTIME');
    assert.ok(portfolioData.headroomForecast.surgeCandidates.includes('gemini'));
    assert.ok(portfolioData.headroomForecast.avoidRuntimes.includes('codex'));
  } finally {
    if (prevHqEnv === undefined) {
      delete process.env.AGY_PORTFOLIO_HQ_DIR;
    } else {
      process.env.AGY_PORTFOLIO_HQ_DIR = prevHqEnv;
    }
    await client.close();
    await server.close();
    await orch.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
