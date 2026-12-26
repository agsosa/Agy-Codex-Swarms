import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { atomicTempPath } from './data-paths.js';
import { z } from 'zod';
import {
  buildArtifactCacheHeaders,
  ensureImageThumbnailAsync,
  matchesIfNoneMatch,
  MAX_UNRANGED_VIDEO_BYTES,
  MAX_VIDEO_RANGE_CHUNK_BYTES,
  parseByteRange,
  readFileSliceAsync,
  VIDEO_OPEN_RANGE_MAX_BYTES,
} from './artifact-media.js';
import type { SwarmOrchestrator } from './orchestrator.js';

const nonempty = z.string().trim().min(1);
const scopedSnapshot = { tail: 80, includeMemberStates: false, includeOtherSwarms: false } as const;
const names = z.array(nonempty);
const rosterId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,23}$/);
const groupFilter = nonempty.transform(v => v.toLowerCase().replace(/^#/, '')).pipe(rosterId);
const workerFilter = nonempty.transform(v => v.toLowerCase().replace(/^@/, '')).pipe(rosterId);
const standbyFilters = z.object({
  onlyGroups: z.array(groupFilter).min(1).transform(ids => [...new Set(ids)]).optional(),
  excludeGroups: z.array(groupFilter).transform(ids => [...new Set(ids)]).optional(),
  excludeWorkers: z.array(workerFilter).transform(ids => [...new Set(ids)]).optional(),
});
const controlOptions = z.object({
  removeWorktree: z.boolean(), forceDeleteBranch: z.boolean(), forceDeleteBranches: z.boolean(),
  dryRun: z.boolean(), force: z.boolean(), squash: z.boolean(), removeBranch: z.boolean(),
}).partial();
const shareDeps = z.enum(['junction', 'node_path', 'none']);
const budgetGuard = z.enum(['off', 'warn', 'enforce']);
const modelTier = z.enum(['cheap', 'builder', 'top']);
const priorityMode = z.enum(['p0', 'normal']);
const crossFamilyReview = z.object({
  enabled: z.boolean(),
  runtime: z.enum(['codex', 'gemini', 'claude', 'auto_other']),
  model: nonempty,
  effort: nonempty,
  rubric: nonempty,
  includeArtifacts: z.boolean(),
  timeoutSeconds: z.number().int().min(15).max(240),
}).partial().strict();
const gate = z.object({
  requireArtifact: z.boolean(),
  requiredTags: names,
  visualChecklist: nonempty,
  verifyCommand: nonempty,
  verifyTimeoutSeconds: z.number().int().min(5).max(300),
  crossFamilyReview: z.preprocess(camelKeys, crossFamilyReview),
  maxRetries: z.number().int().nonnegative(),
}).partial().strict();
const attachment = z.object({
  id: nonempty.optional(), artifactId: nonempty.optional(), path: nonempty.optional(),
  kind: z.enum(['image', 'video', 'markdown', 'report', 'file']),
  mimeType: nonempty.optional(), caption: z.string().optional(), title: z.string().optional(),
  tag: nonempty.optional(), version: z.number().optional(),
});
function camelKeys(value: unknown): Record<string, unknown> {
  const normalized: Record<string, unknown> = Object.create(null);
  for (const [key, val] of Object.entries(z.record(z.unknown()).parse(value))) {
    const name = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    // A snake_case alias must not silently override a flag or a target ID.
    if (Object.hasOwn(normalized, name)) {
      throw new z.ZodError([{ code: 'custom', path: [key], message: `Duplicate option: ${name}` }]);
    }
    normalized[name] = val;
  }
  return normalized;
}
const attachments = z.array(z.preprocess(camelKeys, attachment)).optional();
const overseerMode = z.enum(['read_only', 'advisory', 'active']);
const runtime = z.enum(['codex', 'gemini', 'claude']);
const spawnRuntime = z.enum(['codex', 'gemini', 'claude', 'auto']);
const mergeStrategy = z.enum(['team_branch', 'top_level']);
const hierarchy = z.object({
  maxDepth: z.number().int().positive(),
  maxChildrenPerLead: z.number().int().nonnegative(),
  maxTotalWorkers: z.number().int().nonnegative(),
  allowedChildModels: z.array(z.string()),
  allowedChildRuntimes: z.array(runtime),
  mergeStrategy,
}).partial().strict();

export interface ControlEndpointInfo {
  url: string;
  token: string;
  waitToken: string;
  pid: number;
  startedAt: string;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export class ControlIpcServer {
  private server: Server | null = null;
  private readonly waits = new Set<AbortController>();
  private readonly controlPath: string;
  private readonly token: string;
  private readonly waitToken = randomBytes(24).toString('hex');
  private readonly orchestrator: SwarmOrchestrator;

  private readonly workerTokens = new Map<string, { swarmId: string; workerName: string }>();

  getUrl(): string | null {
    const addr = this.server?.address();
    return addr && typeof addr !== 'string' ? `http://127.0.0.1:${addr.port}` : null;
  }

  issueWorkerToken(swarmId: string, workerName: string): string {
    this.revokeWorkerToken(swarmId, workerName);
    const token = randomBytes(24).toString('hex');
    this.workerTokens.set(token, { swarmId, workerName });
    return token;
  }

  revokeWorkerToken(swarmId: string, workerName: string): void {
    for (const [token, entry] of this.workerTokens) {
      if (entry.swarmId === swarmId && entry.workerName === workerName) this.workerTokens.delete(token);
    }
  }

  constructor(orchestrator: SwarmOrchestrator) {
    this.orchestrator = orchestrator;
    this.controlPath = join(orchestrator.store.dataDir, 'control.json');
    this.token = randomBytes(24).toString('hex');
  }

  async start(): Promise<ControlEndpointInfo> {
    mkdirSync(this.orchestrator.store.dataDir, { recursive: true });
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind control IPC server');
    }

    const info: ControlEndpointInfo = {
      url: `http://127.0.0.1:${addr.port}`,
      token: this.token,
      waitToken: this.waitToken,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };

    const tmpPath = atomicTempPath(this.controlPath);
    writeFileSync(tmpPath, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, this.controlPath);
    return info;
  }

  async stop(): Promise<void> {
    this.workerTokens.clear();
    for (const wait of this.waits) wait.abort();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    try {
      if (existsSync(this.controlPath)) {
        const cur = JSON.parse(readFileSync(this.controlPath, 'utf8')) as Partial<ControlEndpointInfo>;
        if (cur.pid === process.pid) {
          rmSync(this.controlPath, { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = req.headers.authorization;
    const method = (req.method ?? 'GET').toUpperCase();
    const path = req.url?.split('?')[0];
    if ((method === 'GET' && path === '/worker-tools') || (method === 'POST' && path === '/worker-tool')) {
      const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
      const entry = this.workerTokens.get(token);
      if (!entry) return sendJson(res, 401, { error: 'Worker authorization required' });
      try {
        const { swarmId, workerName } = entry;
        if (method === 'GET') {
          const tools = this.orchestrator.getWorkerToolsForMember(swarmId, workerName);
          return sendJson(res, 200, { tools });
        }
        const body = await readJsonBody(req);
        if (!this.workerTokens.has(token)) return sendJson(res, 403, { error: 'Worker token revoked' });
        const args = z.record(z.unknown()).parse(body.arguments ?? {});
        const result = await this.orchestrator.executeWorkerTool(swarmId, workerName, String(body.tool ?? ''), args);
        const { __codexContentItems, ...payload } = result;
        return sendJson(res, 200, payload);
      } catch (err) {
        return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    const waitAuthorized = method === 'GET' && (path === '/wait' || path === '/health') &&
      auth === `Bearer ${this.waitToken}`;
    if (!waitAuthorized && auth !== `Bearer ${this.token}`) return sendJson(res, 401, { error: 'Unauthorized' });

    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (method === 'GET' && path === '/health') {
        sendJson(res, 200, { ok: true, pid: process.pid });
        return;
      }

      if (method === 'GET' && path === '/wait') {
        const q = camelKeys(Object.fromEntries(url.searchParams));
        const flag = z.enum(['true', '1', 'false', '0']).optional().transform(v => v === 'true' || v === '1');
        const controller = new AbortController();
        const abort = () => controller.abort();
        this.waits.add(controller);
        res.once('close', abort);
        try {
          const wake = await this.orchestrator.waitForEvent({
            swarmId: nonempty.optional().parse(q.swarmId),
            sinceSeq: z.coerce.number().int().nonnegative().safe().optional().parse(q.sinceSeq),
            workers: typeof q.workers === 'string' ? q.workers.split(',').map(w => w.trim()).filter(Boolean) : undefined,
            channel: nonempty.optional().parse(q.channel),
            waitForAllIdle: flag.parse(q.waitForAllIdle), leadsOnly: flag.parse(q.leadsOnly), includeKilled: flag.parse(q.includeKilled),
            timeoutSeconds: Math.max(1, Math.min(1800, z.coerce.number().finite().parse(q.timeout ?? 90))),
            maxTimeoutSeconds: 1800, signal: controller.signal,
          });
          if (!res.destroyed) sendJson(res, 200, wake);
        } finally {
          this.waits.delete(controller);
          res.off('close', abort);
        }
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && path === '/artifact-file') {
        const swarmId = url.searchParams.get('swarmId') || url.searchParams.get('swarm_id');
        const id = url.searchParams.get('id');
        const wantThumb = url.searchParams.get('thumb') === '1' || url.searchParams.get('thumb') === 'true';
        const swarmMeta = swarmId ? this.orchestrator.store.getSwarm(swarmId) : null;
        const file = swarmMeta && id
          ? this.orchestrator.store.resolveArtifactFilePath(swarmMeta.id, id) : null;
        if (!file || !swarmMeta) return sendJson(res, 404, { error: 'Artifact file not found' });

        const sourceStat = await stat(file.filePath).catch(() => null);
        if (!sourceStat || !sourceStat.isFile()) return sendJson(res, 404, { error: 'Artifact file not found' });

        let servePath = file.filePath;
        let serveMime = file.mimeType;
        let serveSize = sourceStat.size;
        let serveMtime = sourceStat.mtimeMs;
        let isThumb = false;

        if (wantThumb) {
          const artifactsDir = join(this.orchestrator.store.dataDir, 'swarms', swarmMeta.id, 'artifacts');
          const thumb = await ensureImageThumbnailAsync({
            filePath: file.filePath,
            mimeType: file.mimeType,
            artifactsDir,
            artifactId: file.artifact.id,
            sourceSize: sourceStat.size,
            sourceMtimeMs: sourceStat.mtimeMs,
          });
          if (thumb) {
            servePath = thumb.filePath;
            serveMime = thumb.mimeType;
            serveSize = thumb.size;
            serveMtime = thumb.mtimeMs;
            isThumb = true;
          }
        }

        const { etag, cacheControl } = buildArtifactCacheHeaders({
          artifactId: file.artifact.id,
          referenceOnly: file.artifact.referenceOnly,
          isThumb,
          size: serveSize,
          mtimeMs: serveMtime,
        });
        const baseHeaders: Record<string, string | number> = {
          'Content-Type': serveMime,
          'Accept-Ranges': 'bytes',
          'Cache-Control': cacheControl,
          ETag: etag,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        };

        const queryRange = url.searchParams.get('range') || undefined;
        const rangeHeader = (typeof req.headers.range === 'string' && req.headers.range) ? req.headers.range : queryRange;
        const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined;
        if (!rangeHeader && matchesIfNoneMatch(ifNoneMatch, etag)) {
          res.writeHead(304, baseHeaders);
          res.end();
          return;
        }

        const isVideo = serveMime.startsWith('video/');
        const openRangeCap = isVideo ? VIDEO_OPEN_RANGE_MAX_BYTES : undefined;
        const maxChunkCap = isVideo ? MAX_VIDEO_RANGE_CHUNK_BYTES : undefined;
        const parsedRange = parseByteRange(rangeHeader, serveSize, openRangeCap, maxChunkCap);
        if (parsedRange.kind === 'unsatisfiable') {
          res.writeHead(416, {
            ...baseHeaders,
            'Content-Range': `bytes */${serveSize}`,
            'Content-Length': 0,
          });
          res.end();
          return;
        }

        if (parsedRange.kind === 'partial') {
          const chunkLen = parsedRange.end - parsedRange.start + 1;
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${serveSize}`,
            'Content-Length': chunkLen,
          });
          if (method === 'HEAD') {
            res.end();
            return;
          }
          const slice = await readFileSliceAsync(servePath, parsedRange.start, parsedRange.end);
          res.end(slice);
          return;
        }

        // Never stream huge un-ranged videos in one HTTP/1.1 200 OK body (protects gateway sockets).
        if (method === 'GET' && isVideo && serveSize > MAX_UNRANGED_VIDEO_BYTES) {
          const errBody = JSON.stringify({
            error: 'Video exceeds unranged transfer limit; request byte ranges',
            sizeBytes: serveSize,
            maxUnrangedBytes: MAX_UNRANGED_VIDEO_BYTES,
            chunkBytes: VIDEO_OPEN_RANGE_MAX_BYTES,
          });
          res.writeHead(413, {
            ...baseHeaders,
            'Content-Type': 'application/json; charset=utf-8',
            'X-Artifact-Size': String(serveSize),
            'Content-Length': Buffer.byteLength(errBody),
          });
          res.end(errBody);
          return;
        }

        res.writeHead(200, {
          ...baseHeaders,
          'Content-Length': serveSize,
        });
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const data = await readFile(servePath);
        res.end(data);
        return;
      }

      if (method === 'GET' && path === '/snapshot') {
        if (!this.orchestrator.codex.isConnected()) {
          void this.orchestrator.ensureCodexReady().catch(() => {});
        }
        const conversationId = url.searchParams.get('conversationId') || undefined;
        const swarmId = url.searchParams.get('swarmId') || undefined;
        const etag = url.searchParams.get('etag') || undefined;
        const sinceRaw = url.searchParams.get('sinceSeq');
        const knownRaw = url.searchParams.get('knownCount');
        const tailRaw = url.searchParams.get('tail');
        const sinceSeq = sinceRaw !== null && sinceRaw !== '' ? Number(sinceRaw) : undefined;
        const knownCount = knownRaw !== null && knownRaw !== '' ? Number(knownRaw) : undefined;
        const tail = tailRaw !== null && tailRaw !== '' ? Number(tailRaw) : undefined;

        const resolvedSinceSeq = Number.isFinite(sinceSeq) ? sinceSeq : undefined;
        const resolvedKnownCount = Number.isFinite(knownCount) ? knownCount : undefined;
        // Even a delta request needs a bounded fallback if the client's cursor is stale.
        const resolvedTail = tail !== undefined && Number.isFinite(tail) && tail >= 1
          ? Math.min(200, Math.floor(tail)) : scopedSnapshot.tail;
        const includeMemberStates = url.searchParams.get('includeMemberStates') === '1';
        const includeOtherSwarms = url.searchParams.has('includeOtherSwarms')
          ? url.searchParams.get('includeOtherSwarms') === '1' : !conversationId && !swarmId;
        const snap = this.orchestrator.getSnapshot({
          swarmId,
          conversationId,
          sinceSeq: resolvedSinceSeq,
          knownCount: resolvedKnownCount,
          tail: resolvedTail,
          includeMemberStates,
          includeOtherSwarms,
          compactSwarms: true,
        });
        if (etag && etag === snap.etag) {
          sendJson(res, 200, { unchanged: true, etag: snap.etag });
          return;
        }
        sendJson(res, 200, snap);
        return;
      }

      if (method === 'GET' && path === '/replay-states') {
        const swarmId = nonempty.parse(url.searchParams.get('swarmId'));
        const swarm = this.orchestrator.store.getSwarm(swarmId);
        if (!swarm) return sendJson(res, 404, { error: 'Swarm not found' });
        const seq = z.coerce.number().int().nonnegative().safe().optional();
        const sinceSeq = seq.parse(url.searchParams.get('sinceSeq') ?? undefined);
        const upToSeq = seq.parse(url.searchParams.get('upToSeq') ?? undefined);
        const states = this.orchestrator.store.getReplayStates(swarm.id, { sinceSeq, upToSeq });
        return sendJson(res, 200, { swarmId: swarm.id, head: this.orchestrator.store.getHeadSeq(swarm.id), states });
      }

      if (method === 'GET' && path === '/messages') {
        const swarmId = url.searchParams.get('swarmId') || undefined;
        const before = Number(url.searchParams.get('before') || '0');
        const limit = Number(url.searchParams.get('limit') || '200');
        const fromSeq = Number(url.searchParams.get('fromSeq') || '0');
        const swarm = this.orchestrator.store.getSwarm(swarmId);
        if (!swarm) {
          sendJson(res, 404, { error: 'Swarm not found' });
          return;
        }
        const slice = this.orchestrator.store.getEarlierMessages(swarm.id, {
          before,
          limit,
          fromSeq: fromSeq > 0 ? fromSeq : undefined,
        });
        // Older pages can still contain legacy per-post keyframes. Keep replay
        // separate from timeline paging just as for the initial snapshot.
        const messages = slice.messages.map(({ memberStates, memberStatesIsDelta, ...m }) => m);
        sendJson(res, 200, { swarmId: swarm.id, ...slice, messages });
        return;
      }

      if (method === 'GET' && path === '/worker') {
        const swarmId = url.searchParams.get('swarmId') || undefined;
        const worker = url.searchParams.get('worker') || '';
        const limit = Number(url.searchParams.get('eventLimit') || '120');
        if (!worker) {
          sendJson(res, 400, { error: 'worker is required' });
          return;
        }
        const detail = await this.orchestrator.getWorkerDetailAsync({ swarmId, worker, eventLimit: limit });
        sendJson(res, 200, detail);
        return;
      }

      if (method === 'GET' && path === '/usage-analytics') {
        const granRaw = url.searchParams.get('granularity') || 'day';
        const granularity = granRaw === 'hour' || granRaw === 'week' ? granRaw : 'day';
        const startRaw = url.searchParams.get('startMs');
        const endRaw = url.searchParams.get('endMs');
        const limitRaw = url.searchParams.get('limit');
        const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
        if (refresh) await this.orchestrator.refreshQuota(true).catch(() => {});
        const data = this.orchestrator.getUsageAnalytics({
          granularity,
          startMs: startRaw ? Number(startRaw) : undefined,
          endMs: endRaw ? Number(endRaw) : undefined,
          limit: limitRaw ? Number(limitRaw) : undefined,
          codexCycleKey: url.searchParams.get('codexCycleKey') || null,
          geminiCycleKey: url.searchParams.get('geminiCycleKey') || null,
          claudeCycleKey: url.searchParams.get('claudeCycleKey') || null,
        });
        sendJson(res, 200, data);
        return;
      }

      if (method === 'POST' && path === '/init') {
        const body = camelKeys(await readJsonBody(req));
        await this.orchestrator.ensureCodexReady().catch(() => {});
        const meta = this.orchestrator.initSwarm({
          hierarchy: hierarchy.optional().parse(body.hierarchy),
          swarmId: nonempty.optional().parse(body.swarmId),
          autoCompact: z.boolean().optional().parse(body.autoCompact),
          shareDeps: shareDeps.optional().parse(body.shareDeps),
          title: typeof body.title === 'string' ? body.title : undefined,
          workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
          worktreeRoot: nonempty.nullish().parse(body.worktreeRoot),
          conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
          conversationTitle: typeof body.conversationTitle === 'string' ? body.conversationTitle : undefined,
        });
        sendJson(res, 200, {
          swarm: meta,
          snapshot: this.orchestrator.getSnapshot({
            swarmId: meta.id,
            conversationId: meta.conversationId ?? undefined,
            ...scopedSnapshot,
          }),
        });
        return;
      }

      // Resolve the target before a mutation so a chat with no binding cannot
      // silently act on another conversation's active swarm.
      if (method !== 'POST' || (path !== '/post' && path !== '/spawn' && path !== '/control')) {
        return sendJson(res, 404, { error: 'Not found' });
      }
      const body = camelKeys(await readJsonBody(req));
      let swarmId = nonempty.optional().parse(body.swarmId);
      if (body.conversationId !== undefined) {
        const conversationId = nonempty.parse(body.conversationId);
        const boundId = this.orchestrator.getSwarmForConversation(conversationId)?.id;
        if (swarmId !== undefined && swarmId !== boundId) {
          return sendJson(res, 403, { error: 'swarmId does not match conversationId' });
        }
        if (!boundId) return sendJson(res, 404, { error: 'No swarm bound to this conversation' });
        swarmId = boundId;
      }

      if (path === '/post') {
        const text = String(body.text ?? '').trim();
        const agent = body.agent === 'user' ? 'user' : 'coordinator';
        const channel = typeof body.channel === 'string' && body.channel.trim() ? body.channel.trim() : undefined;
        if (!text) {
          sendJson(res, 400, { error: 'text is required' });
          return;
        }
        const posted = await this.orchestrator.postBoardMessage({
          swarmId, agent, text, channel, attachments: attachments.parse(body.attachments),
          deliver: z.enum(['steer', 'after_turn']).optional().parse(body.deliver),
        });
        sendJson(res, 200, {
          ...posted,
          snapshot: this.orchestrator.getSnapshot({ swarmId, ...scopedSnapshot }),
        });
        return;
      }

      if (path === '/spawn') {
        const resSpawn = await this.orchestrator.spawnWorkers({
          swarmId,
          runtime: spawnRuntime.optional().parse(body.runtime),
          modelTier: modelTier.optional().parse(body.modelTier),
          budgetGuard: budgetGuard.optional().parse(body.budgetGuard),
          priority: priorityMode.optional().parse(body.priority),
          ownedFiles: names.optional().parse(body.ownedFiles),
          ownershipMode: z.enum(['warn', 'block']).optional().parse(body.ownershipMode),
          completionGate: z.preprocess(camelKeys, gate).optional().parse(body.completionGate),
          autoCompact: z.boolean().optional().parse(body.autoCompact),
          shareDeps: shareDeps.optional().parse(body.shareDeps),
          contracts: names.optional().parse(body.contracts),
          tier: z.enum(['worker', 'sub_orchestrator', 'overseer']).optional().parse(body.tier),
          parent: typeof body.parent === 'string' ? body.parent : undefined,
          overseerMode: overseerMode.optional().parse(body.overseerMode),
          mergeStrategy: mergeStrategy.optional().parse(body.mergeStrategy),
          name: String(body.name ?? ''),
          brief: String(body.brief ?? ''),
          role: typeof body.role === 'string' ? body.role : undefined,
          group: typeof body.group === 'string' ? body.group : undefined,
          groupLabel: typeof body.groupLabel === 'string' ? body.groupLabel : undefined,
          groupDescription: typeof body.groupDescription === 'string' ? body.groupDescription : undefined,
          focus: typeof body.focus === 'string' ? body.focus : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          effort: typeof body.effort === 'string' ? body.effort : undefined,
          workspace: z.enum(['inherit', 'worktree']).default('inherit').parse(body.workspace),
          sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional().parse(body.sandbox),
          approvalMode: z.enum(['auto_review', 'never', 'escalate']).default('auto_review').parse(body.approvalMode),
        });
        sendJson(res, 200, {
          spawned: resSpawn.spawned,
          ownershipWarnings: resSpawn.ownershipWarnings,
          budgetWarnings: resSpawn.budgetWarnings,
          snapshot: this.orchestrator.getSnapshot({ swarmId: resSpawn.swarm.id, ...scopedSnapshot }),
        });
        return;
      }

      if (path === '/control') {
        controlOptions.parse(body);
        const action = nonempty.parse(body.action).replace(/[A-Z]/g, c => '_' + c.toLowerCase());
        if (body.dryRun === true && action !== 'prune' && action !== 'merge_many') {
          return sendJson(res, 400, { error: 'dryRun is only supported for merge_many and prune' });
        }
        const reason = typeof body.reason === 'string' ? body.reason : undefined;
        const removeWorktree = body.removeWorktree === true;
        const forceDeleteBranch = body.forceDeleteBranch === true;
        const worker = typeof body.worker === 'string' ? body.worker : undefined;
        const text = typeof body.text === 'string' ? body.text : undefined;
        const approvalId = typeof body.approvalId === 'string' ? body.approvalId : undefined;

        let result: unknown = {};
        if (action === 'steer' && worker && text) {
          result = await this.orchestrator.steerWorker({ swarmId, worker, text, attachments: attachments.parse(body.attachments) });
        } else if (action === 'pause' || action === 'resume') {
          if (body.workers !== undefined && body.worker !== undefined) {
            return sendJson(res, 400, { error: 'Specify worker or workers, not both' });
          }
          const targets = body.workers === undefined ? [nonempty.parse(worker)] : names.min(1).parse(body.workers);
          const results = await Promise.all([...new Set(targets)].map(async worker =>
            action === 'pause' ? this.orchestrator.pauseWorker({ swarmId, worker, reason: reason ?? text })
              : this.orchestrator.resumeWorker({ swarmId, worker, text })));
          result = body.workers === undefined ? results[0] : { results };
        } else if (action === 'set_scope') {
          result = this.orchestrator.setWorkerScope({
            swarmId, worker: nonempty.parse(worker),
            ownedFiles: names.optional().parse(body.ownedFiles),
            ownershipMode: z.enum(['warn', 'block']).optional().parse(body.ownershipMode),
            focus: z.string().optional().parse(body.focus),
          });
        } else if (action === 'handoff' && worker) {
          result = await this.orchestrator.handoffWorker({ swarmId, worker, reason: reason ?? text });
        } else if (action === 'approve_split') {
          result = await this.orchestrator.approveSplit({
            swarmId, proposalId: nonempty.parse(body.proposalId), approver: nonempty.optional().parse(body.approver),
            skipSlices: z.array(z.number().int().nonnegative()).optional().parse(body.skipSlices),
            overrides: z.preprocess(camelKeys, z.object({
              model: nonempty, effort: nonempty, runtime, workspace: z.enum(['inherit', 'worktree']),
              ownershipMode: z.enum(['warn', 'block']),
            }).partial().strict()).optional().parse(body.overrides),
          });
        } else if (action === 'reject_split') {
          result = this.orchestrator.rejectSplit({
            swarmId, proposalId: nonempty.parse(body.proposalId), approver: nonempty.optional().parse(body.approver),
            reason: reason ?? text,
          });
        } else if (action === 'unlock') {
          result = this.orchestrator.unlockResource({ swarmId, name: nonempty.parse(body.name ?? body.resourceName) });
        } else if (action === 'pin_contract') {
          result = this.orchestrator.pinContract({
            swarmId, id: nonempty.optional().parse(body.id ?? body.contractId), title: nonempty.parse(body.title),
            content: nonempty.parse(body.content), tags: names.optional().parse(body.tags),
            updatedBy: nonempty.optional().parse(body.updatedBy),
          });
        } else if (action === 'unpin_contract') {
          result = this.orchestrator.unpinContract({ swarmId, id: nonempty.parse(body.id ?? body.contractId) });
        } else if (action === 'bypass_gate' && worker) {
          result = this.orchestrator.bypassGate({ swarmId, worker, reason: reason ?? text });
        } else if (action === 'flag_artifact') {
          result = await this.orchestrator.flagArtifact({
            swarmId, worker, artifactId: nonempty.parse(body.artifactId), text: nonempty.parse(text),
            author: nonempty.optional().parse(body.author),
          });
        } else if (action === 'delete_artifact') {
          result = this.orchestrator.deleteArtifact({ swarmId, artifactId: nonempty.parse(body.artifactId) });
        } else if (action === 'kill_standby') {
          if (body.worker !== undefined || body.workers !== undefined || body.group !== undefined || body.groups !== undefined) {
            return sendJson(res, 400, { error: 'Use onlyGroups, excludeGroups or excludeWorkers to filter kill_standby' });
          }
          result = await this.orchestrator.killStandbyWorkers({
            swarmId, removeWorktree, forceDeleteBranch, ...standbyFilters.parse(body),
          });
        } else if (action === 'kill_batch' || (action === 'kill' && Array.isArray(body.workers))) {
          result = await this.orchestrator.killWorkersBatch({ swarmId, workers: names.parse(body.workers), removeWorktree, forceDeleteBranch });
        } else if (action === 'prune') {
          result = await this.orchestrator.pruneWorktreesAsync({
            swarmId, forceDeleteBranches: (body.forceDeleteBranches ?? body.forceDeleteBranch) === true,
            dryRun: body.dryRun === true,
          });
        } else if (action === 'reset_to_head' && worker) {
          result = await this.orchestrator.resetWorktreeToHeadAsync({ swarmId, worker, force: body.force === true });
        } else if (action === 'merge_many') {
          result = await this.orchestrator.mergeManyWorktreesAsync({
            swarmId, workers: names.min(1).parse(body.workers), force: body.force === true,
            squash: body.squash === true, dryRun: z.boolean().optional().parse(body.dryRun),
          });
        } else if (action === 'interrupt' && worker) {
          result = await this.orchestrator.interruptWorker({ swarmId, worker });
        } else if (action === 'kill' && worker) {
          result = await this.orchestrator.killWorker({
            swarmId,
            worker,
            removeWorktree, forceDeleteBranch,
          });
        } else if (action === 'kill_all' && swarmId) {
          result = await this.orchestrator.killAllWorkers(swarmId, removeWorktree, forceDeleteBranch);
        } else if (action === 'merge_team' && typeof body.team === 'string') {
          result = await this.orchestrator.mergeTeamBranchAsync({
            swarmId, team: body.team, squash: body.squash === true, removeBranch: body.removeBranch === true,
          });
        } else if (action === 'set_overseer_mode' && worker) {
          result = this.orchestrator.setOverseerMode({ swarmId, worker, mode: overseerMode.parse(body.overseerMode ?? body.mode) });
        } else if (action === 'set_hierarchy') {
          result = this.orchestrator.setHierarchyPolicy({ swarmId, policy: hierarchy.parse(body.hierarchy ?? body.policy) });
        } else if (action === 'set_budget_guard') {
          result = { budgetGuard: this.orchestrator.setBudgetGuard({ swarmId, mode: budgetGuard.parse(body.budgetGuard ?? body.mode) }) };
        } else if (action === 'merge' && worker) {
          result = await this.orchestrator.mergeWorktreeAsync({
            swarmId,
            worker,
            squash: body.squash === true, force: body.force === true,
          });
        } else if (action === 'sync' && worker) {
          result = await this.orchestrator.syncWorktreeAsync({
            swarmId,
            worker,
            mode: body.mode === 'rebase' ? 'rebase' : 'merge',
            preserveUncommitted: z.boolean().optional().parse(body.preserveUncommitted),
          });
        } else if (action === 'sync_from_worker') {
          result = await this.orchestrator.syncFromWorkerAsync({
            swarmId, worker: nonempty.parse(worker), fromWorker: nonempty.parse(body.fromWorker),
            files: names.optional().parse(body.files), force: body.force === true,
          });
        } else if (action === 'compact' && worker) {
          result = await this.orchestrator.compactWorker({ swarmId, worker });
        } else if (action === 'set_model' && worker && typeof body.model === 'string') {
          result = await this.orchestrator.setWorkerModel({
            swarmId,
            worker,
            model: body.model,
            effort: typeof body.effort === 'string' ? body.effort : undefined,
            reason: text,
          });
        } else if (
          action === 'set_wake_mode' &&
          worker &&
          (body.wakeMode === 'mentions' || body.wakeMode === 'any' || body.wakeMode === 'none')
        ) {
          result = this.orchestrator.setWorkerWakeMode({
            swarmId,
            worker,
            wakeMode: body.wakeMode,
          });
        } else if ((action === 'cleanup' || action === 'remove_worktree') && worker) {
          result = await this.orchestrator.cleanupWorktree({ swarmId, worker, forceDeleteBranch });
        } else if (action === 'refresh_quota') {
          result = await this.orchestrator.refreshQuota(true);
        } else if (action === 'archive' && swarmId) {
          result = this.orchestrator.archiveSwarm(swarmId, body.archived !== false);
        } else if (action === 'set_group') {
          result = this.orchestrator.setGroupOrAssignWorker({
            swarmId,
            worker,
            group: typeof body.group === 'string' ? body.group : body.group === null ? null : undefined,
            groupLabel: typeof body.groupLabel === 'string' ? body.groupLabel : undefined,
            groupDescription: typeof body.groupDescription === 'string' ? body.groupDescription : undefined,
            groupColor: typeof body.groupColor === 'string' ? body.groupColor : undefined,
            focus: typeof body.focus === 'string' ? body.focus : undefined,
          });
        } else if (approvalId) {
          const map: Record<string, 'accept' | 'acceptForSession' | 'decline' | 'cancel'> = {
            approve: 'accept',
            approve_session: 'acceptForSession',
            decline: 'decline',
            cancel_approval: 'cancel',
          };
          const dec = map[action];
          if (!dec) {
            sendJson(res, 400, { error: `Unknown approval action: ${action}` });
            return;
          }
          result = this.orchestrator.resolveApproval({
            swarmId,
            approvalId,
            decision: dec,
            answerText: text,
          });
        } else {
          sendJson(res, 400, { error: `Invalid control action "${action}"` });
          return;
        }

        sendJson(res, 200, {
          result,
          snapshot: this.orchestrator.getSnapshot({ swarmId, ...scopedSnapshot }),
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, err instanceof z.ZodError ? 400 : 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
