import {
  appendFileSync,
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { extname, join, resolve } from 'node:path';
import { atomicTempPath } from './data-paths.js';
import type {
  ArtifactKind,
  BoardAttachment,
  BudgetGuardMode,
  PinnedContract,
  SplitProposal,
  SwarmArtifact,
  BoardMemberState,
  BoardMessage,
  ChannelSummary,
  HierarchyPolicy,
  MemberTier,
  MentionEdge,
  MergeStrategy,
  StorageStats,
  SwarmGroup,
  SwarmMember,
  SwarmMeta,
  SwarmSummaryItem,
  WorkerEvent,
} from './types.js';

interface IndexFile {
  activeSwarmId: string | null;
  swarmIds: string[];
}

type StoredSwarm = SwarmMeta & {
  reportCounts?: ReportCounts;
  retiredWorktreePaths?: string[];
  retiredWorktrees?: Array<string | { path?: string; worktreePath?: string }>;
};

interface SwarmSummaryCache {
  postCount: number;
  headSeq: number;
  lastPost: { seq: number; agent: string; text: string; time: string } | null;
}

interface EdgeCacheEntry {
  rosterSig: string;
  msgCount: number;
  headSeq: number;
  edgeMap: Map<string, MentionEdge>;
  sorted: MentionEdge[];
}

const MENTION_RE = /(^|[^A-Za-z0-9_-])@([A-Za-z0-9][A-Za-z0-9_-]{0,31})\b/g;
const GROUP_MENTION_RE = /(^|[^A-Za-z0-9_-])@#([a-z0-9][a-z0-9_-]{0,23})\b/gi;
const GROUP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_GROUPS = new Set(['all', 'main', 'here', 'unassigned', 'leads', 'overseer']);
const OBSERVER_ROLES = new Set(['monitor', 'narrator', 'observer']);

export const DEFAULT_HIERARCHY_POLICY: HierarchyPolicy = {
  maxDepth: 2,
  maxChildrenPerLead: 6,
  maxTotalWorkers: 24,
  mergeStrategy: 'team_branch',
};

type ChannelMember = Pick<SwarmMember, 'name' | 'role' | 'group' | 'tier'>;

const SAVE_DEBOUNCE_MS = 200;
const MAX_EVENTS_IN_RAM = 300;
const MAX_EVENT_BUFFERS_IN_RAM = 64;
const EVENT_DISK_COMPACT_LINES = 450;
const EVENT_DISK_COMPACT_BYTES = 1_200_000;
const EVENT_DISK_KEEP_LINES = 250;
const EVENT_TAIL_READ_BYTES = 512 * 1024;
const MAX_ARCHIVED_BOARDS_IN_RAM = 12;
const STORAGE_STATS_TTL_MS = 30_000;

const GROUP_PALETTE = [
  '#5ea2ff', // blue
  '#34d399', // emerald
  '#c084fc', // violet
  '#f59e0b', // amber
  '#fb7185', // rose
  '#22d3ee', // cyan
  '#a3e635', // lime
  '#f97316', // orange
];

export function isObserverRole(role?: string | null, name?: string | null): boolean {
  const r = String(role ?? '').trim().toLowerCase();
  if (OBSERVER_ROLES.has(r)) return true;
  if ((!r || r === 'worker') && name) {
    return /^(?:narrator|monitor|observer)(?:-\d+)?$/i.test(name);
  }
  return false;
}

export function isOverseerOrObserver(member: Pick<SwarmMember, 'name' | 'role' | 'tier'>): boolean {
  return member.tier === 'overseer' || isObserverRole(member.role, member.name);
}

export function getMemberTier(member: Pick<SwarmMember, 'tier'>): MemberTier {
  return member.tier ?? 'worker';
}

export function hasActiveSubOrchestrators(meta: SwarmMeta): boolean {
  const leads = new Set(Object.values(meta.groups).map(g => g.lead).filter(Boolean));
  return Object.values(meta.members).some(m =>
    !m.killed && m.status !== 'killed' && (m.tier === 'sub_orchestrator' || leads.has(m.name)));
}

export function isSwarmHierarchical(meta: SwarmMeta): boolean {
  return Boolean(meta.hierarchy) ||
    Object.values(meta.members).some((m) => m.tier === 'sub_orchestrator' || m.tier === 'overseer') ||
    Object.values(meta.groups).some((g) => g.lead);
}

export function getMemberDepth(meta: SwarmMeta, memberName: string): number {
  const visited = new Set<string>();
  let current = memberName;
  while (current !== 'coordinator' && !visited.has(current)) {
    visited.add(current);
    current = meta.members[current]?.parent || 'coordinator';
  }
  return visited.size;
}

export function normalizeGroupId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/^#/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  if (!GROUP_ID_RE.test(clean) || RESERVED_GROUPS.has(clean)) {
    throw new Error(
      `Invalid group id "${raw}". Use 1-24 lowercase letters, digits, hyphens, or underscores (reserved: ${[...RESERVED_GROUPS].join(', ')}).`,
    );
  }
  return clean;
}

export function normalizeChannelId(raw?: string | null): string | undefined {
  const ch = raw?.trim().toLowerCase().replace(/^#/, '');
  if (!ch || ch === 'main') return undefined;
  if (ch === 'leads' || ch === 'overseer') return ch;
  return normalizeGroupId(ch.replace(/^team:/, ''));
}

export function isReservedChannel(ch?: string | null): boolean {
  return ch === 'main' || ch === 'leads' || ch === 'overseer';
}

export function canMemberReadChannel(
  channel: string | undefined,
  member: ChannelMember,
  hierarchical: boolean,
): boolean {
  return canReadNormalizedChannel(normalizeChannelId(channel) ?? 'main', member, hierarchical);
}

function canReadNormalizedChannel(ch: string, member: ChannelMember, hierarchical: boolean): boolean {
  if (isOverseerOrObserver(member)) return true;
  if (ch === 'overseer') return false;
  if (ch === 'leads') return member.tier === 'sub_orchestrator';
  if (ch === 'main') return !hierarchical || !member.group || member.tier === 'sub_orchestrator';
  return member.group === ch;
}

export function canMemberPostChannel(
  channel: string | undefined,
  member: ChannelMember & Pick<SwarmMember, 'overseerMode'>,
  hierarchical: boolean,
): boolean {
  const ch = normalizeChannelId(channel) ?? 'main';
  if (member.tier === 'overseer') {
    const mode = member.overseerMode ?? 'read_only';
    return ch === 'overseer' || mode === 'active' || (mode === 'advisory' && ch === 'leads');
  }
  if (ch === 'overseer') return false;
  if (ch === 'leads') return member.tier === 'sub_orchestrator';
  if (ch === 'main') return !hierarchical || (!member.group && getMemberTier(member) === 'worker');
  return member.group === ch;
}

export function isMessageVisibleToMember(
  msg: BoardMessage,
  member: ChannelMember,
  hierarchical = false,
): boolean {
  if (msg.agent === member.name) return true;
  const ch = normalizeChannelId(msg.channel) ?? 'main';
  if (canReadNormalizedChannel(ch, member, hierarchical)) return true;
  // Mentions and broadcasts never grant access to private channels.
  if (ch === 'leads' || ch === 'overseer' || (hierarchical && ch !== 'main')) return false;
  return msg.all || msg.mentions.includes(member.name) ||
    (!hierarchical && Boolean(msg.viaGroup?.includes(member.name)));
}

export function parseMentions(
  text: string,
  knownMembers: Iterable<string> | Record<string, SwarmMember>,
  knownGroups?: Iterable<string>,
): { mentions: string[]; groupMentions: string[]; viaGroup: string[]; all: boolean } {
  const memberList: Array<{ name: string; group: string | null; killed: boolean }> = [];
  if (Symbol.iterator in Object(knownMembers)) {
    for (const name of knownMembers as Iterable<string>) {
      memberList.push({ name, group: null, killed: false });
    }
  } else {
    for (const m of Object.values(knownMembers as Record<string, SwarmMember>)) {
      memberList.push({ name: m.name, group: m.group ?? null, killed: Boolean(m.killed) });
    }
  }

  const lowerToCanonical = new Map<string, string>();
  const prefixToShards = new Map<string, string[]>();
  for (const m of memberList) {
    lowerToCanonical.set(m.name.toLowerCase(), m.name);
    const shard = /^(.+)-\d+$/.exec(m.name.toLowerCase());
    if (shard) {
      const list = prefixToShards.get(shard[1]) ?? [];
      list.push(m.name);
      prefixToShards.set(shard[1], list);
    }
  }
  lowerToCanonical.set('coordinator', 'coordinator');
  lowerToCanonical.set('user', 'user');

  const found = new Set<string>();
  let all = false;
  let match: RegExpExecArray | null;
  MENTION_RE.lastIndex = 0;

  while ((match = MENTION_RE.exec(text)) !== null) {
    const token = match[2].toLowerCase();
    if (token === 'all') {
      all = true;
      continue;
    }
    const canonical = lowerToCanonical.get(token);
    if (canonical) {
      found.add(canonical);
      continue;
    }
    // Support numbered shard prefix mentions (e.g. @worker -> worker-1, worker-2)
    const shards = prefixToShards.get(token);
    if (shards && shards.length > 0) {
      for (const s of shards) found.add(s);
    }
  }

  // Parse @#group mentions
  const validGroups = new Set<string>();
  if (knownGroups) {
    for (const g of knownGroups) validGroups.add(g.toLowerCase());
  }
  for (const m of memberList) {
    if (m.group) validGroups.add(m.group.toLowerCase());
  }

  const groupMentions: string[] = [];
  const viaGroupSet = new Set<string>();
  GROUP_MENTION_RE.lastIndex = 0;
  while ((match = GROUP_MENTION_RE.exec(text)) !== null) {
    const gId = match[2].toLowerCase();
    if (!validGroups.has(gId)) continue;
    if (!groupMentions.includes(gId)) groupMentions.push(gId);
    for (const m of memberList) {
      if (!m.killed && m.group && m.group.toLowerCase() === gId && !found.has(m.name)) {
        viaGroupSet.add(m.name);
      }
    }
  }

  return {
    mentions: Array.from(found),
    groupMentions,
    viaGroup: Array.from(viaGroupSet),
    all,
  };
}

function applyMessageToEdges(
  msg: BoardMessage,
  allTargets: Set<string>,
  edgeMap: Map<string, MentionEdge>,
): void {
  const bump = (from: string, to: string, mode: 'direct' | 'group' | 'all') => {
    if (from === to) return;
    const key = `${from}\0${to}`;
    let edge = edgeMap.get(key);
    if (!edge) {
      edge = { from, to, count: 0, direct: 0, viaGroup: 0, viaAll: 0 };
      edgeMap.set(key, edge);
    }
    edge.count += 1;
    if (mode === 'direct') edge.direct += 1;
    else if (mode === 'group') edge.viaGroup += 1;
    else edge.viaAll += 1;
  };

  const directSet = new Set(msg.mentions);
  for (const target of msg.mentions) {
    bump(msg.agent, target, 'direct');
  }
  const viaGroup = msg.viaGroup ?? [];
  for (const target of viaGroup) {
    if (!directSet.has(target)) {
      bump(msg.agent, target, 'group');
    }
  }
  if (msg.all) {
    for (const target of allTargets) {
      if (target !== msg.agent && !directSet.has(target) && !viaGroup.includes(target)) {
        bump(msg.agent, target, 'all');
      }
    }
  }
}

export function computeMentionEdges(
  messages: BoardMessage[],
  memberNames: string[],
): MentionEdge[] {
  const edgeMap = new Map<string, MentionEdge>();
  const allTargets = new Set<string>(['coordinator', ...memberNames]);
  for (const msg of messages) {
    applyMessageToEdges(msg, allTargets, edgeMap);
  }
  return Array.from(edgeMap.values()).sort((a, b) => b.count - a.count);
}

function atomicWriteText(filePath: string, text: string): void {
  const tmpPath = atomicTempPath(filePath);
  writeFileSync(tmpPath, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Briefly back off for Windows reader/AV locks. Keep both copies on failure.
      if (process.platform !== 'win32' || attempt >= 5 ||
          (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
    }
  }
}

function atomicWriteJson(filePath: string, data: unknown, compact = true): void {
  const text = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  atomicWriteText(filePath, text);
}

function readJsonlTail<T>(filePath: string, maxBytes: number): T[] {
  if (!existsSync(filePath)) return [];
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    if (st.size === 0) return [];
    const start = st.size > maxBytes ? st.size - maxBytes : 0;
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    let readTotal = 0;
    while (readTotal < len) {
      const n = readSync(fd, buf, readTotal, len - readTotal, start + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    let text = buf.subarray(0, readTotal).toString('utf8');
    if (start > 0) {
      const firstNl = text.indexOf('\n');
      text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
    }
    const items: T[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed) as T);
      } catch {
        // Ignore malformed trailing line
      }
    }
    return items;
  } catch {
    return [];
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Ignore
      }
    }
  }
}

function dirSizeBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  try {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const full = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += dirSizeBytes(full);
      } else if (entry.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          // Ignore transient unlink
        }
      }
    }
  } catch {
    // Ignore permission/missing errors
  }
  return total;
}

const mediaTypes = new Map<string, string>(Object.entries({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/mp4',
  '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg',
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain',
  '.json': 'application/json', '.csv': 'text/csv', '.pdf': 'application/pdf',
}));

export function inferMimeType(path?: string, kind?: ArtifactKind): string {
  const mime = mediaTypes.get(extname(path ?? '').toLowerCase());
  if (mime) return mime;
  switch (kind) {
    case 'image': return 'image/png';
    case 'video': return 'video/mp4';
    case 'markdown': return 'text/markdown';
    case 'report': return 'text/plain';
    default: return 'application/octet-stream';
  }
}

export function inferArtifactKind(path?: string, explicit?: ArtifactKind): ArtifactKind {
  if (explicit) return explicit;
  if (!path) return 'report';
  const mime = inferMimeType(path);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'text/markdown') return 'markdown';
  return 'file';
}

interface ReportCounts {
  artifactCount: number;
  pendingProposalCount: number;
}

function sameMemberState(a: BoardMemberState, b: BoardMemberState): boolean {
  return a.status === b.status && a.group === b.group && a.model === b.model &&
    a.runtime === b.runtime && a.tier === b.tier && a.parent === b.parent &&
    a.contextUsed === b.contextUsed && a.contextMax === b.contextMax &&
    a.steps === b.steps && a.posts === b.posts;
}

/** Replay in board order. Apply earlier changes even when only returning a slice. */
function replayRange(
  messages: BoardMessage[],
  { sinceSeq = 0, upToSeq = Infinity }: { sinceSeq?: number; upToSeq?: number } = {},
): Record<number, Record<string, BoardMemberState>> {
  const states: Record<number, Record<string, BoardMemberState>> = {};
  let current: Record<string, BoardMemberState> = Object.create(null);
  // Incremental Graph requests usually need only the last keyframe and its deltas.
  let start = 0;
  if (sinceSeq > 0 && messages.length) {
    start = messages.length - 1;
    while (start > 0 && (messages[start].seq > sinceSeq || messages[start].memberStatesIsDelta)) start--;
  }
  for (let i = start; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.seq > upToSeq) break;
    if (!msg.memberStatesIsDelta) current = Object.create(null);
    if (msg.memberStates) {
      for (const [name, state] of Object.entries(msg.memberStates)) {
        if (state === null) delete current[name];
        else current[name] = state;
      }
    }
    if (msg.seq >= sinceSeq) states[msg.seq] = { ...current };
  }
  return states;
}

export function reconstructMemberStates(messages: BoardMessage[]): Record<number, Record<string, BoardMemberState>> {
  return replayRange(messages);
}

export class BoardStore {
  readonly dataDir: string;
  private readonly indexPath: string;
  private readonly swarmsDir: string;
  private index: IndexFile = { activeSwarmId: null, swarmIds: [] };
  private loadErrors: string[] = [];
  private swarms = new Map<string, SwarmMeta>();
  /** Loaded boards in memory; archived swarms are lazy-loaded and LRU-evicted past MAX_ARCHIVED_BOARDS_IN_RAM. */
  private boards = new Map<string, BoardMessage[]>();
  private lastMemberStates = new Map<string, Record<string, BoardMemberState>>();
  private archivedBoardLru: string[] = [];
  private summaryCache = new Map<string, SwarmSummaryCache>();
  private edgeCache = new Map<string, EdgeCacheEntry>();
  /** LRU-bounded worker event buffers keyed by `${swarmId}\0${workerName}`. */
  private workerEvents = new Map<string, WorkerEvent[]>();
  private eventDiskMeta = new Map<string, { lines: number; bytes: number }>();
  private dirtySwarms = new Set<string>();
  private saveTimers = new Map<string, NodeJS.Timeout>();
  private cachedStats: { at: number; stats: StorageStats } | null = null;
  private revision = 1;
  private globalRevision = 1;
  private eventRevision = 1;
  private swarmRevisions = new Map<string, number>();
  private proposals = new Map<string, SplitProposal[]>();
  private artifacts = new Map<string, SwarmArtifact[]>();
  private reportCounts = new Map<string, ReportCounts>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.indexPath = join(dataDir, 'index.json');
    this.swarmsDir = join(dataDir, 'swarms');
    mkdirSync(this.swarmsDir, { recursive: true });
    this.loadAll();
  }

  hasLoadErrors(): boolean {
    return this.loadErrors.length > 0;
  }

  getLoadErrors(): string[] {
    return [...this.loadErrors];
  }

  readAllReferencedPathsFromDisk(): {
    ok: boolean; paths: Set<string>; workspaceDirs: Set<string>; worktreeRoots: Set<string>; errors: string[];
    worktreeRootOwners: Array<{ worktreeRoot: string; workspaceDir: string }>;
  } {
    const paths = new Set<string>();
    const workspaceDirs = new Set<string>();
    const worktreeRoots = new Set<string>();
    const worktreeRootOwners: Array<{ worktreeRoot: string; workspaceDir: string }> = [];
    const errors: string[] = [];
    // A different live MCP server may have added a swarm since we loaded.
    const swarmIds = new Set(this.readIndex(errors).swarmIds);
    try {
      // A missing or partially written index must not make an existing roster
      // look orphaned. Include its references, but block destructive cleanup.
      for (const entry of readdirSync(this.swarmsDir, { withFileTypes: true })) {
        if (swarmIds.has(entry.name) || !entry.isDirectory()) continue;
        const file = join(this.swarmsDir, entry.name, 'members.json');
        if (lstatSync(file, { throwIfNoEntry: false })) {
          errors.push(`${file} is missing from ${this.indexPath}`);
          swarmIds.add(entry.name);
        }
      }
    } catch (err) {
      errors.push(`${this.swarmsDir}: ${err}`);
    }
    for (const id of swarmIds) {
      const file = join(this.swarmDir(id), 'members.json');
      try {
        const swarm = this.readMembers(file);
        if (swarm.worktreeRoot) {
          worktreeRoots.add(swarm.worktreeRoot);
          // A shared root needs validation against every owning workspace.
          if (swarm.workspaceDir?.trim()) {
            worktreeRootOwners.push({ worktreeRoot: swarm.worktreeRoot, workspaceDir: swarm.workspaceDir });
          } else {
            errors.push(`${file}: Missing workspaceDir for custom worktreeRoot`);
          }
        }
        if (swarm.workspaceDir) {
          workspaceDirs.add(swarm.workspaceDir);
          paths.add(swarm.workspaceDir);
        }
        for (const member of Object.values(swarm.members)) {
          if (member.worktreePath) paths.add(member.worktreePath);
          if (member.killed !== true && member.cwd) paths.add(member.cwd);
        }
        for (const path of swarm.retiredWorktreePaths ?? []) paths.add(path);
        for (const entry of swarm.retiredWorktrees ?? []) {
          const path = typeof entry === 'string' ? entry : entry.worktreePath ?? entry.path;
          if (!path || typeof path !== 'string') throw new Error('Invalid retired worktree path');
          paths.add(path);
        }
      } catch (err) {
        errors.push(`${file}: ${err}`);
      }
    }
    return { ok: errors.length === 0, paths, workspaceDirs, worktreeRoots, worktreeRootOwners, errors };
  }

  getRevision(): number {
    return this.revision;
  }

  getGlobalRevision(): number {
    return this.globalRevision;
  }

  getEventRevision(): number {
    return this.eventRevision;
  }

  getSwarmRevision(swarmId?: string | null): number {
    if (!swarmId) return this.globalRevision;
    return Math.max(this.globalRevision, this.swarmRevisions.get(swarmId) ?? 1);
  }

  bumpRevision(swarmId?: string): number {
    this.revision += 1;
    if (swarmId) {
      this.swarmRevisions.set(swarmId, this.revision);
    } else {
      this.globalRevision = this.revision;
    }
    return this.revision;
  }

  flushAll(): void {
    for (const [swarmId, timer] of this.saveTimers) {
      clearTimeout(timer);
      this.saveTimers.delete(swarmId);
    }
    for (const swarmId of Array.from(this.dirtySwarms)) {
      this.flushSwarm(swarmId);
    }
  }

  getActiveSwarmId(): string | null {
    return this.index.activeSwarmId;
  }

  setActiveSwarmId(id: string | null): void {
    if (id !== null && !this.swarms.has(id)) {
      throw new Error(`Unknown swarm id: ${id}`);
    }
    this.index.activeSwarmId = id;
    this.saveIndex();
    this.bumpRevision();
  }

  getSwarm(id?: string | null): SwarmMeta | null {
    const targetId = id ?? this.index.activeSwarmId;
    if (!targetId) return null;
    return this.swarms.get(targetId) ?? null;
  }

  getSwarmByConversationId(conversationId: string): SwarmMeta | null {
    if (!conversationId) return null;
    const matches: SwarmMeta[] = [];
    for (const meta of this.swarms.values()) {
      if (meta.conversationId === conversationId) {
        matches.push(meta);
      }
    }
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return matches[0];
  }

  getCachedEdges(swarmId: string): MentionEdge[] {
    const meta = this.swarms.get(swarmId);
    if (!meta) return [];
    const taskMemberNames = Object.values(meta.members)
      .filter((m) => !isOverseerOrObserver(m))
      .map((m) => m.name)
      .sort();
    const rosterSig = taskMemberNames.join('\0');
    const summary = this.summaryCache.get(swarmId);
    const cached = this.edgeCache.get(swarmId);
    if (
      cached &&
      cached.rosterSig === rosterSig &&
      summary &&
      cached.msgCount === summary.postCount &&
      cached.headSeq === summary.headSeq
    ) {
      return cached.sorted;
    }

    const msgs = this.ensureBoardLoaded(swarmId);
    const allTargets = new Set<string>(['coordinator', ...taskMemberNames]);
    if (
      cached &&
      cached.rosterSig === rosterSig &&
      msgs.length >= cached.msgCount &&
      (cached.msgCount === 0 || msgs[cached.msgCount - 1]?.seq === cached.headSeq)
    ) {
      // Incremental O(delta) append fast-path
      for (let i = cached.msgCount; i < msgs.length; i++) {
        applyMessageToEdges(msgs[i], allTargets, cached.edgeMap);
      }
      cached.msgCount = msgs.length;
      cached.headSeq = msgs.length > 0 ? msgs[msgs.length - 1].seq : 0;
      cached.sorted = Array.from(cached.edgeMap.values(), (e) => ({ ...e })).sort((a, b) => b.count - a.count);
      return cached.sorted;
    }

    const edgeMap = new Map<string, MentionEdge>();
    for (const m of msgs) {
      applyMessageToEdges(m, allTargets, edgeMap);
    }
    const sorted = Array.from(edgeMap.values(), (e) => ({ ...e })).sort((a, b) => b.count - a.count);
    this.edgeCache.set(swarmId, {
      rosterSig,
      msgCount: msgs.length,
      headSeq: msgs.length > 0 ? msgs[msgs.length - 1].seq : 0,
      edgeMap,
      sorted,
    });
    return sorted;
  }

  getSwarmSummary(
    id: string,
    pendingApprovals?: number,
    attentionCount = 0,
    opts?: { compact?: boolean },
  ): SwarmSummaryItem | null {
    const meta = this.swarms.get(id);
    if (!meta) return null;
    const allMembers = Object.values(meta.members);
    const previewMembers = allMembers.filter(
      (m) => m.tier === 'overseer' || m.tier === 'sub_orchestrator' || !isObserverRole(m.role, m.name),
    );
    const livePreviews = previewMembers.filter((m) => !m.killed);
    const aliveMembers = livePreviews.filter((m) => !isOverseerOrObserver(m));
    const runtimeCounts = { codex: 0, gemini: 0, claude: 0 };
    for (const m of livePreviews) {
      const rt = m.runtime === 'gemini' ? 'gemini' : m.runtime === 'claude' ? 'claude' : 'codex';
      runtimeCounts[rt]++;
    }
    const tokenTotals = { codex: 0, gemini: 0, claude: 0, total: 0 };
    for (const m of allMembers) {
      const tok = m.tokenUsage?.total ?? 0;
      if (tok > 0) {
        const rt = m.runtime === 'gemini' ? 'gemini' : m.runtime === 'claude' ? 'claude' : 'codex';
        tokenTotals[rt] += tok;
        tokenTotals.total += tok;
      }
    }
    const activeCount = aliveMembers.filter(
      (m) => m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval',
    ).length;
    const waitingCount = aliveMembers.filter((m) => m.status === 'waiting').length;
    const erroredCount = aliveMembers.filter((m) => m.status === 'errored').length;
    const approvalCount =
      pendingApprovals ??
      aliveMembers.filter((m) => m.status === 'needs_approval').length;

    const summary = this.summaryCache.get(id) ?? { postCount: 0, headSeq: 0, lastPost: null };
    // For archived swarms whose board isn't loaded yet, only compute edges if already cached or non-archived
    const edges = !opts?.compact && (!meta.archived || this.edgeCache.has(id) || this.boards.has(id))
      ? this.getCachedEdges(id)
      : [];

    const toPreview = (m: SwarmMember) => ({
      name: m.name,
      role: m.role,
      group: m.group ?? null,
      focus: m.focus ?? null,
      runtime: m.runtime ?? 'codex',
      tier: getMemberTier(m),
      parent: m.parent ?? null,
      overseerMode: m.overseerMode,
      model: m.model,
      effort: m.effort,
      status: m.status,
      activity: m.activity,
      branchName: m.branchName,
      steps: m.steps,
      posts: m.posts,
      tokenUsage: m.tokenUsage,
      error: m.error,
      errorKind: m.errorKind ?? null,
      lastActivityAt: m.lastActivityAt,
    });

    return {
      id: meta.id,
      title: meta.title,
      workspaceDir: meta.workspaceDir,
      conversationId: meta.conversationId ?? null,
      conversationTitle: meta.conversationTitle ?? null,
      archived: Boolean(meta.archived),
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      hierarchy: meta.hierarchy,
      hierarchical: isSwarmHierarchical(meta),
      ...(meta.budgetGuard ? { budgetGuard: meta.budgetGuard } : {}),
      leadCount: livePreviews.filter((m) => m.tier === 'sub_orchestrator').length,
      overseerCount: livePreviews.filter((m) => m.tier === 'overseer').length,
      runtimeCounts,
      tokenTotals,
      workerCount: aliveMembers.length,
      activeCount,
      waitingCount,
      erroredCount,
      approvalCount,
      attentionCount,
      ...this.getReportCounts(id),
      postCount: summary.postCount,
      groups: Object.values(meta.groups),
      edges,
      workerPreviews: opts?.compact ? [] : livePreviews.map(toPreview),
      killedPreviews: opts?.compact ? [] : previewMembers.filter((m) => m.killed).map(toPreview),
      lastPost: summary.lastPost,
    };
  }

  listSwarms(
    approvalCountsBySwarm?: Map<string, number>,
    attentionCountsBySwarm?: Map<string, number>,
    opts?: { compact?: boolean },
  ): SwarmSummaryItem[] {
    const out: SwarmSummaryItem[] = [];
    for (const id of this.index.swarmIds) {
      const summary = this.getSwarmSummary(id, approvalCountsBySwarm?.get(id), attentionCountsBySwarm?.get(id), opts);
      if (summary) out.push(summary);
    }
    return out.sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      if (a.approvalCount !== b.approvalCount) return b.approvalCount - a.approvalCount;
      if (a.activeCount !== b.activeCount) return b.activeCount - a.activeCount;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }

  getStorageStats(force = false): StorageStats {
    const now = Date.now();
    if (!force && this.cachedStats && now - this.cachedStats.at < STORAGE_STATS_TTL_MS) {
      return this.cachedStats.stats;
    }
    let archived = 0;
    for (const m of this.swarms.values()) {
      if (m.archived) archived += 1;
    }
    let boardMessagesInMemory = 0;
    for (const msgs of this.boards.values()) {
      boardMessagesInMemory += msgs.length;
    }
    const wtRoot = join(this.dataDir, 'worktrees');
    let worktreeCount = 0;
    if (existsSync(wtRoot)) {
      try {
        for (const swarmDir of readdirSync(wtRoot, { withFileTypes: true })) {
          if (!swarmDir.isDirectory()) continue;
          const sub = join(wtRoot, swarmDir.name);
          for (const wDir of readdirSync(sub, { withFileTypes: true })) {
            if (wDir.isDirectory()) worktreeCount += 1;
          }
        }
      } catch {
        // Ignore
      }
    }
    const stats: StorageStats = {
      swarms: this.swarms.size,
      archived,
      loadedBoards: this.boards.size,
      boardMessagesInMemory,
      diskBytes: dirSizeBytes(this.swarmsDir),
      worktreeCount,
    };
    this.cachedStats = { at: now, stats };
    return stats;
  }

  createSwarm(params: {
    id: string;
    title: string;
    workspaceDir: string;
    worktreeRoot?: string | null;
    conversationId?: string | null;
    conversationTitle?: string | null;
    hierarchy?: Partial<HierarchyPolicy>;
    budgetGuard?: BudgetGuardMode;
    groups?: Array<{ id: string; label?: string; description?: string; color?: string }>;
  }): SwarmMeta {
    const now = new Date().toISOString();
    const groupsMap: Record<string, SwarmGroup> = {};
    if (params.groups) {
      params.groups.forEach((g, idx) => {
        const gId = normalizeGroupId(g.id);
        groupsMap[gId] = {
          id: gId,
          label: g.label?.trim() || gId,
          description: g.description?.trim() || '',
          color: g.color || GROUP_PALETTE[idx % GROUP_PALETTE.length],
          createdAt: now,
        };
      });
    }

    const meta: SwarmMeta = {
      id: params.id,
      title: params.title,
      workspaceDir: params.workspaceDir,
      worktreeRoot: params.worktreeRoot ?? null,
      conversationId: params.conversationId ?? null,
      conversationTitle: params.conversationTitle ?? null,
      archived: false,
      ...(params.hierarchy ? { hierarchy: { ...DEFAULT_HIERARCHY_POLICY, ...params.hierarchy } } : {}),
      ...(params.budgetGuard ? { budgetGuard: params.budgetGuard } : {}),
      createdAt: now,
      updatedAt: now,
      groups: groupsMap,
      members: {},
    };
    const dir = this.swarmDir(meta.id);
    mkdirSync(join(dir, 'events'), { recursive: true });
    this.swarms.set(meta.id, meta);
    this.boards.set(meta.id, []);
    this.lastMemberStates.delete(meta.id);
    this.summaryCache.set(meta.id, { postCount: 0, headSeq: 0, lastPost: null });
    if (!this.index.swarmIds.includes(meta.id)) {
      this.index.swarmIds.unshift(meta.id);
    }
    this.index.activeSwarmId = meta.id;
    this.flushSwarm(meta.id);
    this.saveIndex();
    this.bumpRevision();
    return meta;
  }

  setBudgetGuard(swarmId: string, mode: BudgetGuardMode): BudgetGuardMode {
    const meta = this.swarms.get(swarmId);
    if (!meta) throw new Error(`Swarm not found: ${swarmId}`);
    meta.budgetGuard = mode;
    meta.updatedAt = new Date().toISOString();
    this.flushSwarm(swarmId);
    this.bumpRevision(swarmId);
    return mode;
  }

  pinContract(swarmId: string, params: {
    id?: string; title: string; content: string; tags?: string[]; updatedBy: string;
  }): PinnedContract {
    const meta = this.requireSwarm(swarmId);
    const id = params.id?.trim() || params.title.trim().toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
    if (!id) throw new Error('Contract requires an id or a meaningful title.');
    const previous = meta.contracts && Object.hasOwn(meta.contracts, id) ? meta.contracts[id] : undefined;
    const contract: PinnedContract = {
      ...params, id, version: (previous?.version ?? 0) + 1, updatedAt: new Date().toISOString(),
    };
    meta.contracts = { ...meta.contracts, [id]: contract };
    this.saveReportChanges(meta);
    return contract;
  }

  unpinContract(swarmId: string, id: string): boolean {
    const meta = this.requireSwarm(swarmId);
    if (!meta.contracts || !Object.hasOwn(meta.contracts, id)) return false;
    delete meta.contracts[id];
    this.saveReportChanges(meta);
    return true;
  }

  listContracts(swarmId: string): PinnedContract[] {
    return Object.values(this.requireSwarm(swarmId).contracts ?? {});
  }

  private saveReportChanges(meta: SwarmMeta): void {
    meta.updatedAt = new Date().toISOString();
    this.cachedStats = null;
    this.bumpRevision(meta.id);
    this.flushSwarm(meta.id);
  }

  private loadRecords<T>(swarmId: string, name: string, cache: Map<string, T[]>): T[] {
    this.requireSwarm(swarmId);
    const cached = cache.get(swarmId);
    if (cached) return cached;
    const file = join(this.swarmDir(swarmId), name);
    const rows = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(rows)) throw new Error('Invalid swarm data in ' + file);
    cache.set(swarmId, rows);
    return rows;
  }

  // Counts travel with members.json so listing archived swarms needn't load report histories.
  private getReportCounts(swarmId: string): ReportCounts {
    const cached = this.reportCounts.get(swarmId);
    if (cached) return cached;
    const dir = this.swarmDir(swarmId);
    const counts = {
      artifactCount: existsSync(join(dir, 'artifacts.json')) ? this.artifactRows(swarmId).length : 0,
      pendingProposalCount: existsSync(join(dir, 'proposals.json')) ? this.listProposals(swarmId, 'pending').length : 0,
    };
    this.reportCounts.set(swarmId, counts);
    return counts;
  }

  private proposalRows(swarmId: string): SplitProposal[] {
    return this.loadRecords(swarmId, 'proposals.json', this.proposals);
  }

  private saveProposals(swarmId: string, rows: SplitProposal[]): void {
    const counts = this.getReportCounts(swarmId);
    atomicWriteJson(join(this.swarmDir(swarmId), 'proposals.json'), rows);
    this.proposals.set(swarmId, rows);
    counts.pendingProposalCount = rows.filter(p => p.status === 'pending').length;
    this.saveReportChanges(this.requireSwarm(swarmId));
  }

  addProposal(swarmId: string, proposal: SplitProposal): SplitProposal {
    const rows = this.proposalRows(swarmId);
    if (rows.some(p => p.id === proposal.id)) throw new Error('Duplicate proposal: ' + proposal.id);
    this.saveProposals(swarmId, [...rows, proposal]);
    return proposal;
  }

  updateProposal(swarmId: string, proposalId: string, patch: Partial<SplitProposal>): SplitProposal | null {
    const rows = this.proposalRows(swarmId).slice();
    const index = rows.findIndex(p => p.id === proposalId);
    if (index < 0) return null;
    rows[index] = { ...rows[index], ...patch, id: proposalId };
    this.saveProposals(swarmId, rows);
    return rows[index];
  }

  getProposal(swarmId: string, proposalId: string): SplitProposal | null {
    return this.proposalRows(swarmId).find(p => p.id === proposalId) ?? null;
  }

  listProposals(swarmId: string, status?: SplitProposal['status']): SplitProposal[] {
    return this.proposalRows(swarmId).filter(p => !status || p.status === status);
  }

  private artifactRows(swarmId: string): SwarmArtifact[] {
    return this.loadRecords(swarmId, 'artifacts.json', this.artifacts);
  }

  private saveArtifacts(swarmId: string, rows: SwarmArtifact[]): void {
    const counts = this.getReportCounts(swarmId);
    atomicWriteJson(join(this.swarmDir(swarmId), 'artifacts.json'), rows);
    this.artifacts.set(swarmId, rows);
    counts.artifactCount = rows.length;
    this.saveReportChanges(this.requireSwarm(swarmId));
  }

  submitArtifact(swarmId: string, params: {
    worker: string; group: string | null; title: string; summary?: string; kind?: ArtifactKind;
    path?: string; tag?: string; step?: string | number; metrics?: Record<string, number | string>;
    compareTo?: string | null; boardSeq?: number | null;
  }): SwarmArtifact {
    const rows = this.artifactRows(swarmId);
    const { path, worker, group, title, summary, step, metrics, boardSeq } = params;
    const tag = params.tag?.trim().toLowerCase() || undefined;
    const previous = tag ? rows.find(a => a.tag === tag) : undefined;
    const kind = inferArtifactKind(path, params.kind);
    const artifact: SwarmArtifact = {
      id: randomUUID(), swarmId, worker, group, title, summary, step, metrics, boardSeq,
      tag, kind, version: (previous?.version ?? 0) + 1,
      compareTo: params.compareTo === undefined ? previous?.id ?? null : params.compareTo,
      mimeType: inferMimeType(path, kind), createdAt: new Date().toISOString(),
    };
    if (path !== undefined) {
      if (!path || !existsSync(path)) throw new Error('Artifact file does not exist: ' + path);
      const stat = statSync(path);
      if (!stat.isFile()) throw new Error('Artifact path is not a file: ' + path);
      artifact.sourcePath = resolve(path);
      artifact.sizeBytes = stat.size;
      artifact.referenceOnly = stat.size > (kind === 'video' ? 50 : 15) * 1024 * 1024;
      if (!artifact.referenceOnly) {
        const dir = join(this.swarmDir(swarmId), 'artifacts');
        mkdirSync(dir, { recursive: true });
        if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe artifact directory');
        const ext = extname(path);
        artifact.storedFilename = artifact.id + (/^\.[a-z0-9_-]+$/i.test(ext) ? ext : '');
        copyFileSync(path, join(dir, artifact.storedFilename), constants.COPYFILE_EXCL);
      }
    }
    // Newest first, including multiple submissions within one millisecond.
    this.saveArtifacts(swarmId, [artifact, ...rows]);
    return artifact;
  }

  listArtifacts(swarmId: string, opts: {
    tag?: string; worker?: string; kind?: ArtifactKind; latestOnly?: boolean;
  } = {}): SwarmArtifact[] {
    const tag = opts.tag?.trim().toLowerCase();
    const seen = new Set<string>();
    return this.artifactRows(swarmId).filter(a => {
      if (tag && a.tag !== tag) return false;
      if (opts.worker && a.worker !== opts.worker) return false;
      if (opts.kind && a.kind !== opts.kind) return false;
      if (opts.latestOnly && a.tag) {
        if (seen.has(a.tag)) return false;
        seen.add(a.tag);
      }
      return true;
    });
  }

  getArtifact(swarmId: string, artifactId: string): SwarmArtifact | null {
    return this.artifactRows(swarmId).find(a => a.id === artifactId) ?? null;
  }

  resolveArtifactFilePath(swarmId: string, artifactId: string): {
    filePath: string; mimeType: string; artifact: SwarmArtifact;
  } | null {
    const artifact = this.getArtifact(swarmId, artifactId);
    if (!artifact) return null;
    let filePath: string;
    if (artifact.referenceOnly) {
      if (!artifact.sourcePath || !statSync(artifact.sourcePath, { throwIfNoEntry: false })?.isFile()) return null;
      filePath = artifact.sourcePath;
    } else {
      const dir = join(this.swarmDir(swarmId), 'artifacts');
      const name = artifact.storedFilename;
      if (!name || !/^[a-f0-9-]+(?:\.[a-z0-9_-]+)?$/i.test(name) || name !== artifact.id + extname(name)) return null;
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
      filePath = join(dir, name);
      if (!lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
    }
    return { filePath, mimeType: artifact.mimeType || inferMimeType(filePath, artifact.kind), artifact };
  }

  flagArtifact(swarmId: string, artifactId: string, note: string, boardSeq?: number | null): SwarmArtifact | null {
    const rows = this.artifactRows(swarmId).slice();
    const index = rows.findIndex(a => a.id === artifactId);
    if (index < 0) return null;
    rows[index] = { ...rows[index], flagged: true, flagNote: note,
      ...(boardSeq !== undefined ? { boardSeq } : {}) };
    this.saveArtifacts(swarmId, rows);
    return rows[index];
  }

  deleteArtifact(swarmId: string, artifactId: string): boolean {
    const artifact = this.getArtifact(swarmId, artifactId);
    if (!artifact) return false;
    const stored = artifact.referenceOnly ? null : this.resolveArtifactFilePath(swarmId, artifactId);
    this.saveArtifacts(swarmId, this.artifactRows(swarmId).filter(a => a.id !== artifactId));
    if (stored) rmSync(stored.filePath, { force: true });
    if (/^[a-f0-9-]+$/i.test(artifactId)) {
      const artDir = join(this.swarmDir(swarmId), 'artifacts');
      const artStat = lstatSync(artDir, { throwIfNoEntry: false });
      if (artStat && !artStat.isSymbolicLink() && artStat.isDirectory()) {
        const thumbsDir = join(artDir, '.thumbs');
        const dirStat = lstatSync(thumbsDir, { throwIfNoEntry: false });
        if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
          const thumbPath = join(thumbsDir, `${artifactId}-w480.jpg`);
          const thumbStat = lstatSync(thumbPath, { throwIfNoEntry: false });
          if (thumbStat && !thumbStat.isSymbolicLink() && thumbStat.isFile()) {
            rmSync(thumbPath, { force: true });
          }
        }
      }
    }
    return true;
  }

  setHierarchyPolicy(swarmId: string, patch: Partial<HierarchyPolicy>): HierarchyPolicy {
    const meta = this.requireSwarm(swarmId);
    meta.hierarchy = { ...DEFAULT_HIERARCHY_POLICY, ...meta.hierarchy, ...patch };
    meta.updatedAt = new Date().toISOString();
    this.flushSwarm(swarmId);
    this.bumpRevision(swarmId);
    return meta.hierarchy;
  }

  upsertGroup(
    swarmId: string,
    params: {
      id: string;
      label?: string;
      description?: string;
      color?: string;
      lead?: string | null;
      integrationBranch?: string | null;
      mergeStrategy?: MergeStrategy;
    },
  ): SwarmGroup {
    const meta = this.requireSwarm(swarmId);
    const gId = normalizeGroupId(params.id);
    const existing = meta.groups[gId];
    const now = new Date().toISOString();
    const colorIdx = Object.keys(meta.groups).length;
    const group: SwarmGroup = {
      id: gId,
      label: params.label?.trim() || existing?.label || gId,
      description:
        params.description !== undefined ? params.description.trim() : existing?.description || '',
      color: params.color || existing?.color || GROUP_PALETTE[colorIdx % GROUP_PALETTE.length],
      lead: params.lead !== undefined ? params.lead : existing?.lead,
      integrationBranch: params.integrationBranch !== undefined ? params.integrationBranch : existing?.integrationBranch,
      mergeStrategy: params.mergeStrategy ?? existing?.mergeStrategy,
      createdAt: existing?.createdAt || now,
    };
    meta.groups[gId] = group;
    meta.updatedAt = now;
    this.flushSwarm(swarmId);
    this.bumpRevision(swarmId);
    return group;
  }

  updateSwarmTitle(swarmId: string, title: string): SwarmMeta {
    return this.updateSwarm(swarmId, { title });
  }

  updateSwarm(swarmId: string, patch: Partial<Pick<SwarmMeta, 'title' | 'worktreeRoot'>>): SwarmMeta {
    const meta = this.requireSwarm(swarmId);
    if (patch.title !== undefined) meta.title = patch.title;
    if (patch.worktreeRoot !== undefined) meta.worktreeRoot = patch.worktreeRoot;
    meta.updatedAt = new Date().toISOString();
    this.flushSwarm(swarmId);
    this.bumpRevision(swarmId);
    return meta;
  }

  bindConversation(
    swarmId: string,
    conversationId: string,
    conversationTitle?: string | null,
  ): SwarmMeta {
    const meta = this.requireSwarm(swarmId);
    meta.conversationId = conversationId;
    if (conversationTitle !== undefined) meta.conversationTitle = conversationTitle;
    meta.updatedAt = new Date().toISOString();
    this.flushSwarm(swarmId);
    this.bumpRevision();
    return meta;
  }

  setArchived(swarmId: string, archived: boolean): SwarmMeta {
    const meta = this.requireSwarm(swarmId);
    meta.archived = archived;
    meta.updatedAt = new Date().toISOString();
    this.flushSwarm(swarmId);
    if (archived) {
      this.touchArchivedBoardLru(swarmId);
    } else {
      this.archivedBoardLru = this.archivedBoardLru.filter((id) => id !== swarmId);
    }
    this.bumpRevision();
    return meta;
  }

  upsertMember(swarmId: string, member: SwarmMember, opts?: { immediate?: boolean }): void {
    const meta = this.requireSwarm(swarmId);
    const now = new Date().toISOString();
    member.updatedAt = now;
    if (!member.lastActivityAt) member.lastActivityAt = now;
    meta.members[member.name] = member;
    meta.updatedAt = now;
    if (opts?.immediate) {
      this.flushSwarm(swarmId);
    } else {
      this.scheduleSaveSwarm(swarmId);
    }
    this.bumpRevision(swarmId);
  }

  getMember(swarmId: string, name: string): SwarmMember | null {
    const meta = this.swarms.get(swarmId);
    if (!meta) return null;
    if (meta.members[name]) return meta.members[name];
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(meta.members)) {
      if (k.toLowerCase() === lower) return v;
    }
    return null;
  }

  getAllMessages(swarmId: string): BoardMessage[] {
    return this.ensureBoardLoaded(swarmId);
  }

  getReplayStates(
    swarmId: string,
    opts?: { sinceSeq?: number; upToSeq?: number },
  ): Record<number, Record<string, BoardMemberState>> {
    this.requireSwarm(swarmId);
    return replayRange(this.ensureBoardLoaded(swarmId), opts);
  }

  getMessages(
    swarmId: string,
    opts?: {
      sinceSeq?: number;
      upToSeq?: number;
      limit?: number;
      agent?: string;
      channel?: string;
      channels?: string[];
      hierarchical?: boolean;
      forMember?: ChannelMember;
    },
  ): BoardMessage[] {
    let list = this.ensureBoardLoaded(swarmId);
    if (opts?.sinceSeq !== undefined && opts.sinceSeq > 0) {
      list = list.filter((m) => m.seq > opts.sinceSeq!);
    }
    if (opts?.upToSeq !== undefined && opts.upToSeq > 0) {
      list = list.filter((m) => m.seq <= opts.upToSeq!);
    }
    if (opts?.agent) {
      const target = opts.agent.toLowerCase();
      list = list.filter((m) => m.agent.toLowerCase() === target);
    }
    if (opts?.channel) {
      const ch = normalizeChannelId(opts.channel);
      list = list.filter((m) => normalizeChannelId(m.channel) === ch);
    }
    if (opts?.channels) {
      const channels = new Set(opts.channels.map(normalizeChannelId));
      list = list.filter((m) => channels.has(normalizeChannelId(m.channel)));
    }
    if (opts?.forMember) {
      const hierarchical = opts.hierarchical ?? isSwarmHierarchical(this.requireSwarm(swarmId));
      list = list.filter((m) => isMessageVisibleToMember(m, opts.forMember!, hierarchical));
    }
    if (opts?.limit !== undefined && opts.limit > 0 && list.length > opts.limit) {
      return list.slice(list.length - opts.limit);
    }
    return list;
  }

  getChannelSummaries(swarmId: string): ChannelSummary[] {
    const meta = this.requireSwarm(swarmId);
    const hierarchical = isSwarmHierarchical(meta);
    const counts = new Map<string, number>();
    for (const msg of this.ensureBoardLoaded(swarmId)) {
      const id = normalizeChannelId(msg.channel) ?? 'main';
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const channels: ChannelSummary[] = [];
    const add = (id: string, kind: ChannelSummary['kind'], color?: string) => {
      const count = counts.get(id) ?? 0;
      if (hierarchical || count || kind === 'main') {
        channels.push({ id, label: `#${id}`, kind, count, ...(color ? { color } : {}) });
      }
    };
    if (!hierarchical) add('main', 'main');
    add('leads', 'leads');
    add('overseer', 'overseer');
    const teamIds = new Set([...Object.keys(meta.groups), ...counts.keys()]);
    for (const id of teamIds) {
      if (!isReservedChannel(id)) add(id, 'team', meta.groups[id]?.color);
    }
    if (hierarchical) add('main', 'main');
    return channels;
  }

  getEarlierMessages(
    swarmId: string,
    opts: { before: number; limit?: number; fromSeq?: number },
  ): { offset: number; before: number; totalMessages: number; messages: BoardMessage[] } {
    const all = this.ensureBoardLoaded(swarmId);
    const before = Math.max(0, Math.min(opts.before, all.length));
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 500));
    let start = Math.max(0, before - limit);
    if (opts.fromSeq && opts.fromSeq > 0) {
      const idx = all.findIndex((m) => m.seq >= opts.fromSeq!);
      if (idx >= 0 && idx < before) {
        start = Math.min(start, idx);
      }
    }
    return {
      offset: start,
      before,
      totalMessages: all.length,
      messages: all.slice(start, before),
    };
  }

  getHeadSeq(swarmId: string): number {
    const sum = this.summaryCache.get(swarmId);
    if (sum) return sum.headSeq;
    const list = this.boards.get(swarmId);
    return list && list.length > 0 ? list[list.length - 1].seq : 0;
  }

  appendMessage(
    swarmId: string,
    agent: string,
    text: string,
    kind: BoardMessage['kind'] = 'post',
    opts?: { channel?: string; attachments?: BoardAttachment[]; proposalId?: string },
  ): BoardMessage {
    const meta = this.requireSwarm(swarmId);
    const list = this.ensureBoardLoaded(swarmId);
    const seq = list.length > 0 ? list[list.length - 1].seq + 1 : 1;
    const now = new Date().toISOString();
    const { mentions, groupMentions, viaGroup, all } = parseMentions(
      text,
      meta.members,
      Object.keys(meta.groups),
    );

    const previous = this.lastMemberStates.get(swarmId);
    const keyframe = !previous || seq % 50 === 1;
    const current: Record<string, BoardMemberState> = Object.create(null);
    const memberStates: NonNullable<BoardMessage['memberStates']> = Object.create(null);
    for (const m of Object.values(meta.members)) {
      if (m.killed || m.status === 'killed') continue;
      const used = m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0;
      const max = m.tokenUsage?.contextMax ?? null;
      const state: BoardMemberState = {
        status: m.status,
        group: m.group ?? null,
        model: m.model,
        ...(m.runtime ? { runtime: m.runtime } : {}),
        ...(m.tier ? { tier: m.tier } : {}),
        ...(m.parent !== undefined ? { parent: m.parent } : {}),
        ...(used > 0 ? { contextUsed: used } : {}),
        ...(max && max > 0 ? { contextMax: max } : {}),
        ...(m.steps > 0 ? { steps: m.steps } : {}),
        ...(m.posts > 0 ? { posts: m.posts } : {}),
      };
      const last = previous?.[m.name];
      current[m.name] = last && sameMemberState(last, state) ? last : state;
      if (keyframe || current[m.name] !== last) memberStates[m.name] = current[m.name];
    }
    if (previous) {
      for (const name of Object.keys(previous)) {
        if (!current[name]) memberStates[name] = null;
      }
    }

    const cleanChannel = normalizeChannelId(opts?.channel);

    const msg: BoardMessage = {
      seq,
      agent,
      text,
      time: now,
      ...(cleanChannel ? { channel: cleanChannel } : {}),
      mentions,
      ...(groupMentions.length > 0 ? { groupMentions } : {}),
      ...(viaGroup.length > 0 ? { viaGroup } : {}),
      all,
      kind,
      ...(opts?.attachments ? { attachments: opts.attachments } : {}),
      ...(opts?.proposalId !== undefined ? { proposalId: opts.proposalId } : {}),
      ...(!keyframe ? { memberStatesIsDelta: true } : {}),
      ...(keyframe || Object.keys(memberStates).length ? { memberStates: { ...memberStates } } : {}),
    };
    const boardPath = join(this.swarmDir(swarmId), 'board.jsonl');
    appendFileSync(boardPath, JSON.stringify(msg) + '\n', 'utf8');
    this.lastMemberStates.set(swarmId, current);
    list.push(msg);
    this.boards.set(swarmId, list);
    this.summaryCache.set(swarmId, {
      postCount: list.length,
      headSeq: seq,
      lastPost: { seq, agent, text: text.slice(0, 220), time: now },
    });

    const member = meta.members[agent];
    if (member) {
      member.posts += 1;
      member.lastPostSeq = seq;
      member.lastPostTime = now;
      member.lastReadSeq = Math.max(member.lastReadSeq, seq);
      member.lastActivityAt = now;
      member.updatedAt = now;
    }
    meta.updatedAt = now;
    this.flushSwarm(swarmId);
    this.bumpRevision(swarmId);
    return msg;
  }

  appendWorkerEvent(swarmId: string, workerName: string, event: WorkerEvent): void {
    const key = `${swarmId}\0${workerName}`;
    let list = this.workerEvents.get(key);
    if (!list) {
      list = [];
      this.workerEvents.set(key, list);
    } else {
      // Touch LRU
      this.workerEvents.delete(key);
      this.workerEvents.set(key, list);
    }
    list.push(event);
    if (list.length > MAX_EVENTS_IN_RAM) {
      list.splice(0, list.length - MAX_EVENTS_IN_RAM);
    }
    while (this.workerEvents.size > MAX_EVENT_BUFFERS_IN_RAM) {
      const oldest = this.workerEvents.keys().next().value;
      if (!oldest || oldest === key) break;
      this.workerEvents.delete(oldest);
    }

    const eventsDir = join(this.swarmDir(swarmId), 'events');
    mkdirSync(eventsDir, { recursive: true });
    const filePath = join(eventsDir, `${workerName}.jsonl`);
    const line = JSON.stringify(event) + '\n';
    appendFileSync(filePath, line, 'utf8');

    // Track disk size & compact automatically to prevent unbounded event-log bloat
    let meta = this.eventDiskMeta.get(key);
    const lineBytes = Buffer.byteLength(line, 'utf8');
    let diskLines: string[] | undefined;
    if (!meta) {
      meta = { lines: 1, bytes: lineBytes };
      try {
        meta.bytes = statSync(filePath).size;
        if (meta.bytes > lineBytes) {
          // First append after a restart, with history already on disk.
          diskLines = readFileSync(filePath, 'utf8').split(/\r?\n/).filter(l => l.trim());
          meta.lines = diskLines.length;
        }
      } catch {
        // Keep the append. Compaction will independently read the disk log.
      }
    } else {
      meta.lines += 1;
      meta.bytes += lineBytes;
    }
    if (meta.lines >= EVENT_DISK_COMPACT_LINES || meta.bytes >= EVENT_DISK_COMPACT_BYTES) {
      try {
        // The LRU may hold only the most recent append. Always compact the actual
        // log, including the event just appended, and never replace it on read error.
        diskLines ??= readFileSync(filePath, 'utf8').split(/\r?\n/).filter(l => l.trim());
        const kept = diskLines.slice(-EVENT_DISK_KEEP_LINES);
        const compactBody = kept.join('\n') + '\n';
        atomicWriteText(filePath, compactBody);
        if (list.length < kept.length) this.workerEvents.delete(key);
        meta = { lines: kept.length, bytes: Buffer.byteLength(compactBody, 'utf8') };
      } catch {
        // Non-fatal: keep appending if compaction hits a transient lock
      }
    }
    this.eventDiskMeta.set(key, meta);
    // Worker log events are fetched on-demand via /worker, not included in snapshots.
    // Bumping a dedicated event revision avoids busting snapshot etags on every worker step.
    this.eventRevision += 1;
  }

  getWorkerEvents(swarmId: string, workerName: string, limit = 100): WorkerEvent[] {
    const key = `${swarmId}\0${workerName}`;
    let list = this.workerEvents.get(key);
    if (!list) {
      const p = join(this.swarmDir(swarmId), 'events', `${workerName}.jsonl`);
      if (existsSync(p)) {
        list = readJsonlTail<WorkerEvent>(p, EVENT_TAIL_READ_BYTES);
        if (list.length > MAX_EVENTS_IN_RAM) {
          list = list.slice(list.length - MAX_EVENTS_IN_RAM);
        }
        this.workerEvents.set(key, list);
        while (this.workerEvents.size > MAX_EVENT_BUFFERS_IN_RAM) {
          const oldest = this.workerEvents.keys().next().value;
          if (!oldest || oldest === key) break;
          this.workerEvents.delete(oldest);
        }
      } else {
        list = [];
      }
    } else {
      this.workerEvents.delete(key);
      this.workerEvents.set(key, list);
    }
    if (limit > 0 && list.length > limit) {
      return list.slice(list.length - limit);
    }
    return list;
  }

  private ensureBoardLoaded(swarmId: string): BoardMessage[] {
    const existing = this.boards.get(swarmId);
    if (existing) {
      if (this.swarms.get(swarmId)?.archived) {
        this.touchArchivedBoardLru(swarmId);
      }
      return existing;
    }
    const boardPath = join(this.swarmDir(swarmId), 'board.jsonl');
    const msgs = this.readJsonl<BoardMessage>(boardPath);
    this.boards.set(swarmId, msgs);
    const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
    this.summaryCache.set(swarmId, {
      postCount: msgs.length,
      headSeq: last?.seq ?? 0,
      lastPost: last
        ? { seq: last.seq, agent: last.agent, text: last.text.slice(0, 220), time: last.time }
        : null,
    });
    if (this.swarms.get(swarmId)?.archived) {
      this.touchArchivedBoardLru(swarmId);
    }
    return msgs;
  }

  private touchArchivedBoardLru(swarmId: string): void {
    this.archivedBoardLru = this.archivedBoardLru.filter((id) => id !== swarmId);
    this.archivedBoardLru.push(swarmId);
    while (this.archivedBoardLru.length > MAX_ARCHIVED_BOARDS_IN_RAM) {
      const evictId = this.archivedBoardLru.shift();
      if (evictId && this.swarms.get(evictId)?.archived) {
        this.boards.delete(evictId);
        this.lastMemberStates.delete(evictId);
      }
    }
  }

  private swarmDir(swarmId: string): string {
    return join(this.swarmsDir, swarmId);
  }

  private requireSwarm(swarmId: string): SwarmMeta {
    const meta = this.swarms.get(swarmId);
    if (!meta) throw new Error(`Unknown swarm id: ${swarmId}`);
    return meta;
  }

  private saveIndex(): void {
    // Do not overwrite an unreadable index or drop swarms added by another server.
    const errors: string[] = [];
    const disk = this.readIndex(errors);
    if (errors.length) throw new Error(errors[0]);
    this.index.swarmIds = [...new Set([...this.index.swarmIds, ...disk.swarmIds])];
    atomicWriteJson(this.indexPath, this.index, false);
  }

  private scheduleSaveSwarm(swarmId: string): void {
    this.dirtySwarms.add(swarmId);
    if (this.saveTimers.has(swarmId)) return;
    const timer = setTimeout(() => {
      this.saveTimers.delete(swarmId);
      try {
        this.flushSwarm(swarmId);
      } catch (err) {
        // Leave it dirty for flushAll or the next mutation.
        console.error(`Failed to save swarm ${swarmId}:`, err);
      }
    }, SAVE_DEBOUNCE_MS);
    timer.unref?.();
    this.saveTimers.set(swarmId, timer);
  }

  private flushSwarm(swarmId: string): void {
    const pending = this.saveTimers.get(swarmId);
    if (pending) {
      clearTimeout(pending);
      this.saveTimers.delete(swarmId);
    }
    const meta = this.swarms.get(swarmId);
    if (!meta) return;
    this.dirtySwarms.add(swarmId);
    const dir = this.swarmDir(swarmId);
    mkdirSync(dir, { recursive: true });
    atomicWriteJson(join(dir, 'members.json'), { ...meta, reportCounts: this.reportCounts.get(swarmId) });
    this.dirtySwarms.delete(swarmId);
  }

  private readJsonl<T>(filePath: string): T[] {
    if (!existsSync(filePath)) return [];
    const content = readFileSync(filePath, 'utf8');
    const items: T[] = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed) as T);
      } catch {
        // Ignore malformed trailing line
      }
    }
    return items;
  }

  private cleanupOrphanTemps(dirPath: string): void {
    try {
      if (!lstatSync(dirPath, { throwIfNoEntry: false })?.isDirectory()) return;
      const cutoff = Date.now() - 60_000;
      for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.isFile() && /\.(?:agy-codex-swarms|oaiswarm)-[^/\\]+\.tmp$/.test(entry.name)) {
          const path = join(dirPath, entry.name);
          const stat = lstatSync(path, { throwIfNoEntry: false });
          if (stat?.isFile() && !stat.isSymbolicLink() && stat.mtimeMs < cutoff) rmSync(path, { force: true });
        }
      }
    } catch {
      // Ignore
    }
  }

  private readIndex(errors: string[]): IndexFile {
    try {
      if (lstatSync(this.indexPath, { throwIfNoEntry: false })) {
        const parsed = JSON.parse(readFileSync(this.indexPath, 'utf8')) as Partial<IndexFile>;
        if (!Array.isArray(parsed?.swarmIds) ||
            parsed.swarmIds.some(id => typeof id !== 'string' || !id.trim() || /[/\\:\0]/.test(id) || id === '.' || id === '..') ||
            (parsed.activeSwarmId != null && typeof parsed.activeSwarmId !== 'string')) {
          throw new Error('Invalid swarm index');
        }
        return { activeSwarmId: parsed.activeSwarmId ?? null, swarmIds: parsed.swarmIds };
      }
    } catch (err) {
      errors.push(`${this.indexPath}: ${err}`);
    }
    return { activeSwarmId: null, swarmIds: [] };
  }

  private readMembers(file: string): StoredSwarm {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as StoredSwarm;
    if (!raw?.members || typeof raw.members !== 'object' || Array.isArray(raw.members) ||
        (raw.workspaceDir != null && typeof raw.workspaceDir !== 'string') ||
        (raw.worktreeRoot != null && (typeof raw.worktreeRoot !== 'string' || !raw.worktreeRoot.trim())) ||
        (raw.retiredWorktreePaths != null && (!Array.isArray(raw.retiredWorktreePaths) ||
          raw.retiredWorktreePaths.some(path => typeof path !== 'string' || !path.trim()))) ||
        (raw.retiredWorktrees != null && !Array.isArray(raw.retiredWorktrees))) {
      throw new Error('Invalid swarm metadata');
    }
    for (const member of Object.values(raw.members)) {
      if (!member || typeof member !== 'object' || Array.isArray(member) ||
          (member.cwd != null && typeof member.cwd !== 'string') ||
          (member.worktreePath != null && typeof member.worktreePath !== 'string')) {
        throw new Error('Invalid swarm member metadata');
      }
    }
    return raw;
  }

  private loadAll(): void {
    this.cleanupOrphanTemps(this.dataDir);
    this.index = this.readIndex(this.loadErrors);

    for (const swarmId of this.index.swarmIds) {
      const sDir = this.swarmDir(swarmId);
      this.cleanupOrphanTemps(sDir);
      const membersPath = join(sDir, 'members.json');
      try {
        const raw = this.readMembers(membersPath);
        if (raw.reportCounts) this.reportCounts.set(swarmId, raw.reportCounts);
        const meta: StoredSwarm = {
          id: raw.id ?? swarmId,
          title: raw.title ?? 'Codex Swarm',
          workspaceDir: raw.workspaceDir ?? this.dataDir,
          worktreeRoot: raw.worktreeRoot ?? null,
          conversationId: raw.conversationId ?? null,
          conversationTitle: raw.conversationTitle ?? null,
          archived: Boolean(raw.archived),
          ...(raw.hierarchy ? { hierarchy: { ...DEFAULT_HIERARCHY_POLICY, ...raw.hierarchy } } : {}),
          createdAt: raw.createdAt ?? new Date().toISOString(),
          updatedAt: raw.updatedAt ?? new Date().toISOString(),
          contracts: raw.contracts,
          autoCompact: raw.autoCompact,
          shareDeps: raw.shareDeps,
          sharePaths: raw.sharePaths,
          retiredWorktreePaths: raw.retiredWorktreePaths,
          retiredWorktrees: raw.retiredWorktrees,
          groups: raw.groups ?? {},
          members: raw.members ?? {},
        };
        for (const member of Object.values(meta.members)) {
          if (member.group === undefined) member.group = null;
          if (member.focus === undefined) member.focus = null;
          if (!member.lastActivityAt) member.lastActivityAt = member.updatedAt || member.createdAt;
          if (
            !member.killed &&
            (member.status === 'working' ||
              member.status === 'starting' ||
              member.status === 'needs_approval')
          ) {
            member.status = 'waiting';
            member.activeTurnId = null;
            member.activity = null;
            member.activityKind = null;
          }
          if (!Array.isArray(member.queuedMessages)) {
            member.queuedMessages = [];
          }
        }
        this.swarms.set(swarmId, meta);
        const boardPath = join(sDir, 'board.jsonl');
        if (!meta.archived) {
          // Non-archived swarms load eagerly for instant sidecar/center reads
          const msgs = this.readJsonl<BoardMessage>(boardPath);
          this.boards.set(swarmId, msgs);
          const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
          this.summaryCache.set(swarmId, {
            postCount: msgs.length,
            headSeq: last?.seq ?? 0,
            lastPost: last
              ? { seq: last.seq, agent: last.agent, text: last.text.slice(0, 220), time: last.time }
              : null,
          });
        } else {
          // Archived swarms stay lazy: read only a tiny EOF tail for summary metadata
          const tail = readJsonlTail<BoardMessage>(boardPath, 32 * 1024);
          const last = tail.length > 0 ? tail[tail.length - 1] : null;
          this.summaryCache.set(swarmId, {
            postCount: last?.seq ?? tail.length,
            headSeq: last?.seq ?? 0,
            lastPost: last
              ? { seq: last.seq, agent: last.agent, text: last.text.slice(0, 220), time: last.time }
              : null,
          });
        }
      } catch (err) {
        this.loadErrors.push(`${membersPath}: ${err}`);
      }
    }

    if (this.index.activeSwarmId && !this.swarms.has(this.index.activeSwarmId)) {
      this.index.activeSwarmId = this.index.swarmIds.find((id) => this.swarms.has(id)) ?? null;
    }
  }
}
