import type {
  BoardMemberState,
  BoardMessage,
  SwarmGroup,
  SwarmMember,
  SwarmSnapshot,
  SwarmSummaryItem,
  WorkerPreview,
  WorkerRuntime,
} from '../server/types.js';
import type {
  NeuralEdgeSpec,
  NeuralGraphInput,
  NeuralNodeSpec,
  NeuralTaskTabulaSpec,
  NeuralTeamSpec,
  TeamRuntimeMix,
} from '../sidecar-ui/neural-graph.js';

const SWARM_PALETTE = [
  '#5ea2ff',
  '#34d399',
  '#c084fc',
  '#f59e0b',
  '#fb7185',
  '#22d3ee',
  '#a3e635',
  '#f97316',
];

const OBSERVER_ROLE_RE = /\b(monitor|narrator|observer)\b/i;

function isObserver(role?: string | null, tier?: string | null): boolean {
  if (tier === 'overseer' || tier === 'sub_orchestrator') return false;
  return OBSERVER_ROLE_RE.test((role || '').trim());
}

function normalizeRt(rt?: WorkerRuntime): WorkerRuntime {
  return rt === 'gemini' ? 'gemini' : rt === 'claude' ? 'claude' : 'codex';
}

function teamRuntimeMix(runtimes: WorkerRuntime[]): TeamRuntimeMix {
  let hasCodex = false;
  let hasGemini = false;
  let hasClaude = false;
  for (const rt of runtimes) {
    if (rt === 'gemini') hasGemini = true;
    else if (rt === 'claude') hasClaude = true;
    else hasCodex = true;
  }
  if (Number(hasCodex) + Number(hasGemini) + Number(hasClaude) > 1) return 'mixed';
  if (hasClaude) return 'claude';
  return hasGemini ? 'gemini' : 'codex';
}

function swarmColor(s: SwarmSummaryItem, idx: number): string {
  if (s.approvalCount > 0) return '#f59e0b';
  if (s.erroredCount > 0) return '#f87171';
  if (s.activeCount > 0) return '#34d399';
  return SWARM_PALETTE[idx % SWARM_PALETTE.length];
}

export interface FleetGraphNodeMeta {
  swarmId: string;
  swarmTitle: string;
  workerName: string | null; // null if fleet hub or collapsed swarm orb
  isSwarmHub?: boolean;
}

/**
 * Build a unified panoramic NeuralGraphInput for the Global Command Center Fleet Map.
 * Center = `@fleet` (golden-orange hub), each swarm = collapsible NeuralTeam cluster
 * with Codex/Gemini logos, diagonal splits for mixed teams/swarms, and outer Task Tabulas!
 */
export function buildFleetMapNeuralInput(opts: {
  swarms: SwarmSummaryItem[];
  showKilled: boolean;
  expandAll: boolean;
  showTasks: boolean;
  searchQuery: string;
  collapsedSwarms: Set<string>;
  collapsedTasks: Set<string>;
  selectedNodeId: string | null;
  selectedEdgeKey: string | null;
  selectedTaskId: string | null;
}): {
  input: NeuralGraphInput;
  nodeMeta: Map<string, FleetGraphNodeMeta>;
} {
  const {
    swarms,
    showKilled,
    expandAll,
    showTasks,
    searchQuery,
    collapsedSwarms,
    collapsedTasks,
    selectedNodeId,
    selectedEdgeKey,
    selectedTaskId,
  } = opts;

  const nodeMeta = new Map<string, FleetGraphNodeMeta>();
  const teams: NeuralTeamSpec[] = [];
  const nodes: NeuralNodeSpec[] = [];
  const edges: NeuralEdgeSpec[] = [];
  const tasks: NeuralTaskTabulaSpec[] = [];
  const searchQ = searchQuery.trim().toLowerCase();

  const totalWorking = swarms.reduce((acc, s) => acc + s.activeCount, 0);
  const totalPosts = swarms.reduce((acc, s) => acc + s.postCount, 0);

  let anyCodex = false;
  let anyGemini = false;
  let anyClaude = false;

  // Root Fleet Hub node (renders in golden-orange coordinator style!)
  nodes.push({
    id: 'coordinator',
    name: 'Antigravity Fleet',
    kind: 'actor',
    tier: 'coordinator',
    runtime: 'gemini',
    parent: null,
    teamId: '',
    teamColor: 'var(--accent)',
    status: totalWorking > 0 ? 'working' : 'waiting',
    model: `${swarms.length} swarm${swarms.length === 1 ? '' : 's'}`,
    effort: '',
    focus: `${totalWorking} working · ${totalPosts} post${totalPosts === 1 ? '' : 's'}`,
    activity: null,
    steps: 0,
    posts: totalPosts,
    exchanges: swarms.length * 2,
    contextUsed: 0,
    contextMax: null,
    totalTokens: swarms.reduce((acc, s) => acc + (s.tokenTotals?.total ?? 0), 0),
    presentAtStep: true,
    killed: false,
    isActiveSender: false,
    isActiveTarget: false,
    isActiveGroupTarget: false,
    broadcastCount: 0,
    ownedFiles: [],
    branchName: null,
    baseBranch: null,
    gateStatus: null,
    locksHeld: [],
    locksWaiting: [],
    pendingProposalIds: [],
    artifactCount: swarms.reduce((acc, s) => acc + (s.artifactCount ?? 0), 0),
  });

  swarms.forEach((s, sIdx) => {
    const color = swarmColor(s, sIdx);
    const alive = (s.workerPreviews ?? []).filter((w) => !isObserver(w.role, w.tier));
    const killed = (s.killedPreviews ?? []).filter((w) => !isObserver(w.role, w.tier));
    const effectiveShowKilled = showKilled || (alive.length === 0 && killed.length > 0);
    const visibleWorkers: Array<WorkerPreview & { killed: boolean }> = [
      ...alive.map((w) => ({ ...w, killed: false })),
      ...(effectiveShowKilled ? killed.map((w) => ({ ...w, killed: true })) : []),
    ];
    const pastCount = effectiveShowKilled ? 0 : killed.length;
    const allForMix = [...alive, ...killed];
    const runtimes = allForMix.map((w) => normalizeRt(w.runtime));
    for (const r of runtimes) {
      if (r === 'gemini') anyGemini = true;
      else if (r === 'claude') anyClaude = true;
      else anyCodex = true;
    }
    const rMix = runtimes.length > 0 ? teamRuntimeMix(runtimes) : 'codex';
    const collapsed = collapsedSwarms.has(s.id) || (visibleWorkers.length === 0 && s.workerCount === 0);
    const swarmHubId = `swarm:${s.id}`;
    const orbId = `#${s.id}`;

    teams.push({
      id: s.id,
      label: s.title,
      description: s.workspaceDir,
      color,
      runtimeMix: rMix,
      leadName: collapsed ? null : swarmHubId,
      collapsed,
      targetedNow: s.approvalCount > 0,
      pastCount,
      memberCount: visibleWorkers.length || s.workerCount,
      workingCount: s.activeCount,
      approvalCount: s.approvalCount,
      errorCount: s.erroredCount,
    });

    const nodeIdFor = (workerName: string) => `${s.id}::${workerName}`;
    const localExchanges = new Map<string, number>();

    if (collapsed) {
      nodeMeta.set(orbId, { swarmId: s.id, swarmTitle: s.title, workerName: null });
      nodes.push({
        id: orbId,
        name: s.title,
        kind: 'cluster',
        tier: 'sub_orchestrator',
        runtime: rMix === 'gemini' ? 'gemini' : rMix === 'claude' ? 'claude' : 'codex',
        parent: 'coordinator',
        teamId: s.id,
        teamColor: color,
        status: s.approvalCount > 0 ? 'needs_approval' : s.activeCount > 0 ? 'working' : s.erroredCount > 0 ? 'errored' : 'waiting',
        model: `${s.activeCount} working · ${s.waitingCount} idle`,
        effort: '',
        focus: s.workspaceDir,
        activity: s.lastPost?.text.slice(0, 120) ?? null,
        steps: visibleWorkers.reduce((sum, w) => sum + (w.steps ?? 0), 0),
        posts: s.postCount,
        exchanges: s.postCount,
        contextUsed: 0,
        contextMax: null,
        totalTokens: s.tokenTotals?.total ?? 0,
        presentAtStep: true,
        killed: Boolean(s.archived),
        isActiveSender: false,
        isActiveTarget: s.approvalCount > 0,
        isActiveGroupTarget: false,
        broadcastCount: 0,
        ownedFiles: [],
        branchName: null,
        baseBranch: null,
        gateStatus: null,
        locksHeld: [],
        locksWaiting: [],
        pendingProposalIds: [],
        artifactCount: s.artifactCount ?? 0,
        clusterMeta: {
          teamId: s.id,
          label: s.title,
          runtimeMix: rMix,
          memberCount: visibleWorkers.length || s.workerCount,
          workingCount: s.activeCount,
          pastCount,
          leadName: null,
        },
      });
      edges.push({
        key: `coordinator\0${orbId}`,
        from: 'coordinator',
        to: orbId,
        count: Math.max(1, s.postCount),
        direct: Math.max(1, s.postCount),
        viaGroup: 0,
        viaAll: 0,
        activeNow: s.activeCount > 0,
        activeViaGroup: false,
        channelColor: color,
        hasReverse: false,
        hasArtifactAttachment: (s.artifactCount ?? 0) > 0,
      });
    } else {
      // Swarm lead / orchestrator node inside the swarm cluster (golden-orange sub-hub!)
      nodeMeta.set(swarmHubId, { swarmId: s.id, swarmTitle: s.title, workerName: null, isSwarmHub: true });
      const visibleWorkerNames = new Set(visibleWorkers.map((w) => w.name));

      // Aggregate intra-swarm mention edges
      const edgeMap = new Map<string, NeuralEdgeSpec>();
      for (const e of s.edges ?? []) {
        const eff = expandAll ? e.count : e.direct + e.viaGroup;
        if (eff <= 0) continue;
        const fromId = e.from === 'coordinator' ? swarmHubId : visibleWorkerNames.has(e.from) ? nodeIdFor(e.from) : null;
        const toId = e.to === 'coordinator' ? swarmHubId : visibleWorkerNames.has(e.to) ? nodeIdFor(e.to) : null;
        if (!fromId || !toId || fromId === toId) continue;
        const key = `${fromId}\0${toId}`;
        edgeMap.set(key, {
          key,
          from: fromId,
          to: toId,
          count: eff,
          direct: e.direct,
          viaGroup: e.viaGroup,
          viaAll: expandAll ? e.viaAll : 0,
          activeNow: false,
          activeViaGroup: e.viaGroup > 0 && e.direct === 0,
          channelColor: color,
          hasReverse: false,
          hasArtifactAttachment: false,
        });
        localExchanges.set(fromId, (localExchanges.get(fromId) ?? 0) + eff);
        localExchanges.set(toId, (localExchanges.get(toId) ?? 0) + eff);
      }
      for (const e of edgeMap.values()) {
        e.hasReverse = edgeMap.has(`${e.to}\0${e.from}`);
        edges.push(e);
      }

      // Connect Fleet Hub -> Swarm Coordinator Hub
      edges.push({
        key: `coordinator\0${swarmHubId}`,
        from: 'coordinator',
        to: swarmHubId,
        count: Math.max(1, Math.min(20, Math.ceil(s.postCount / 10))),
        direct: Math.max(1, Math.min(20, Math.ceil(s.postCount / 10))),
        viaGroup: 0,
        viaAll: 0,
        activeNow: s.activeCount > 0,
        activeViaGroup: false,
        channelColor: color,
        hasReverse: false,
        hasArtifactAttachment: (s.artifactCount ?? 0) > 0,
      });

      nodes.push({
        id: swarmHubId,
        name: s.title.length > 22 ? `${s.title.slice(0, 21)}…` : s.title,
        kind: 'actor',
        tier: 'sub_orchestrator',
        runtime: 'gemini',
        parent: 'coordinator',
        teamId: s.id,
        teamColor: color,
        status: s.approvalCount > 0 ? 'needs_approval' : s.activeCount > 0 ? 'working' : s.erroredCount > 0 ? 'errored' : 'waiting',
        model: s.conversationTitle || 'orchestrator',
        effort: '',
        focus: s.workspaceDir,
        activity: s.lastPost ? `#${s.lastPost.seq} @${s.lastPost.agent}: ${s.lastPost.text.slice(0, 90)}` : null,
        steps: 0,
        posts: s.postCount,
        exchanges: localExchanges.get(swarmHubId) ?? 0,
        contextUsed: 0,
        contextMax: null,
        totalTokens: s.tokenTotals?.total ?? 0,
        presentAtStep: true,
        killed: Boolean(s.archived),
        isActiveSender: false,
        isActiveTarget: s.approvalCount > 0,
        isActiveGroupTarget: false,
        broadcastCount: 0,
        ownedFiles: [],
        branchName: null,
        baseBranch: null,
        gateStatus: null,
        locksHeld: [],
        locksWaiting: [],
        pendingProposalIds: [],
        artifactCount: s.artifactCount ?? 0,
      });

      for (const w of visibleWorkers) {
        const wid = nodeIdFor(w.name);
        nodeMeta.set(wid, { swarmId: s.id, swarmTitle: s.title, workerName: w.name });
        const parentId =
          w.parent && w.parent !== 'coordinator' && visibleWorkerNames.has(w.parent)
            ? nodeIdFor(w.parent)
            : swarmHubId;
        nodes.push({
          id: wid,
          name: w.name,
          kind: 'actor',
          tier: w.tier ?? 'worker',
          runtime: normalizeRt(w.runtime),
          parent: parentId,
          teamId: s.id,
          teamColor: color,
          status: w.status,
          model: w.model,
          effort: w.effort,
          focus: w.focus,
          activity: w.activity,
          steps: w.steps ?? 0,
          posts: w.posts ?? 0,
          exchanges: localExchanges.get(wid) ?? 0,
          contextUsed: w.tokenUsage?.contextUsed ?? w.tokenUsage?.total ?? 0,
          contextMax: w.tokenUsage?.contextMax ?? null,
          totalTokens: w.tokenUsage?.total ?? 0,
          presentAtStep: true,
          killed: w.killed,
          isActiveSender: false,
          isActiveTarget: false,
          isActiveGroupTarget: false,
          broadcastCount: 0,
          ownedFiles: [],
          branchName: w.branchName,
          baseBranch: null,
          gateStatus: null,
          locksHeld: [],
          locksWaiting: [],
          pendingProposalIds: [],
          artifactCount: 0,
        });
      }
    }

    // Outer-edge Task Tabula per swarm
    const taskId = `task:swarm:${s.id}`;
    const connected = collapsed
      ? [orbId]
      : [swarmHubId, ...visibleWorkers.slice(0, 3).map((w) => nodeIdFor(w.name))];
    const st: NeuralTaskTabulaSpec['status'] =
      s.approvalCount > 0
        ? 'approval'
        : s.activeCount > 0
          ? 'working'
          : s.erroredCount > 0
            ? 'error'
            : s.archived
              ? 'done'
              : 'standby';
    tasks.push({
      id: taskId,
      title: s.title,
      subtitle: s.lastPost
        ? `#${s.lastPost.seq} @${s.lastPost.agent}: ${s.lastPost.text.slice(0, 140)}`
        : s.workspaceDir,
      teamId: s.id,
      color,
      status: st,
      collapsed: collapsedTasks.has(taskId),
      connectedNodeIds: connected,
      workerCount: s.workerCount,
      workingCount: s.activeCount,
      stepsTotal: visibleWorkers.reduce((sum, w) => sum + (w.steps ?? 0), 0),
      artifactCount: s.artifactCount ?? 0,
      locksCount: s.activeLockCount ?? 0,
      gateStatus: null,
      ownedFiles: [],
    });
  });

  return {
    input: {
      swarmId: `fleet:${swarms.map((s) => s.id).join(',')}`,
      isLive: true,
      isScrubbing: false,
      mixedRuntime: anyCodex && anyGemini,
      showTasks,
      searchQuery: searchQ,
      selectedNodeId,
      selectedEdgeKey,
      selectedLockName: null,
      selectedTaskId: showTasks ? selectedTaskId : null,
      teams,
      nodes,
      edges,
      tasks,
      locks: [],
    },
    nodeMeta,
  };
}

/**
 * Build a NeuralGraphInput for a single SwarmSummaryItem (used in Global Graph Grid cards!).
 */
export function buildSummarySwarmNeuralInput(opts: {
  swarm: SwarmSummaryItem;
  showKilled: boolean;
  expandAll: boolean;
  showTasks: boolean;
  collapsedTeams: Set<string>;
  collapsedTasks: Set<string>;
}): NeuralGraphInput {
  const { swarm: s, showKilled, expandAll, showTasks, collapsedTeams, collapsedTasks } = opts;
  const groups = s.groups ?? [];
  const alive = (s.workerPreviews ?? []).filter((w) => !isObserver(w.role, w.tier));
  const killed = (s.killedPreviews ?? []).filter((w) => !isObserver(w.role, w.tier));
  const effectiveShowKilled = showKilled || (alive.length === 0 && killed.length > 0);
  const visible = [
    ...alive.map((w) => ({ ...w, killed: false })),
    ...(effectiveShowKilled ? killed.map((w) => ({ ...w, killed: true })) : []),
  ];

  const teams: NeuralTeamSpec[] = [];
  const teamById = new Map<string, NeuralTeamSpec>();
  const aliases = new Map<string, string>();
  const visibleActorIds = new Set<string>(['coordinator']);

  for (const g of groups) {
    const members = visible.filter((w) => w.tier !== 'overseer' && w.group === g.id);
    const pastCount = effectiveShowKilled ? 0 : killed.filter((w) => w.tier !== 'overseer' && w.group === g.id).length;
    if (members.length === 0 && pastCount === 0) continue;
    const collapsed = collapsedTeams.has(g.id);
    const mixSrc = members.length > 0 ? members : killed.filter((w) => w.group === g.id);
    const rMix = teamRuntimeMix(mixSrc.map((w) => normalizeRt(w.runtime)));
    const lead = members.find((m) => m.name === g.lead || m.tier === 'sub_orchestrator');
    const spec: NeuralTeamSpec = {
      id: g.id,
      label: g.label,
      description: g.description,
      color: g.color || '#c084fc',
      runtimeMix: rMix,
      leadName: lead?.name ?? g.lead ?? null,
      collapsed,
      targetedNow: false,
      pastCount,
      memberCount: members.length,
      workingCount: members.filter((m) => !m.killed && (m.status === 'working' || m.status === 'starting')).length,
      approvalCount: members.filter((m) => !m.killed && m.status === 'needs_approval').length,
      errorCount: members.filter((m) => !m.killed && m.status === 'errored').length,
    };
    teams.push(spec);
    teamById.set(g.id, spec);
    if (collapsed) {
      const orbId = `#${g.id}`;
      visibleActorIds.add(orbId);
      for (const m of members) aliases.set(m.name, orbId);
    } else {
      for (const m of members) visibleActorIds.add(m.name);
    }
  }
  for (const m of visible) {
    if (m.tier === 'overseer' || !m.group || !teamById.has(m.group)) visibleActorIds.add(m.name);
  }

  const edgeMap = new Map<string, NeuralEdgeSpec>();
  const exchangesByNode = new Map<string, number>();
  for (const e of s.edges ?? []) {
    const eff = expandAll ? e.count : e.direct + e.viaGroup;
    if (eff <= 0) continue;
    const from = aliases.get(e.from) ?? e.from;
    const to = aliases.get(e.to) ?? e.to;
    if (from === to || !visibleActorIds.has(from) || !visibleActorIds.has(to)) continue;
    const key = `${from}\0${to}`;
    const prev = edgeMap.get(key);
    if (prev) {
      prev.count += eff;
      prev.direct += e.direct;
      prev.viaGroup += e.viaGroup;
      prev.viaAll += expandAll ? e.viaAll : 0;
    } else {
      edgeMap.set(key, {
        key,
        from,
        to,
        count: eff,
        direct: e.direct,
        viaGroup: e.viaGroup,
        viaAll: expandAll ? e.viaAll : 0,
        activeNow: false,
        activeViaGroup: e.viaGroup > 0 && e.direct === 0,
        channelColor: null,
        hasReverse: false,
        hasArtifactAttachment: false,
      });
    }
  }
  const edges = Array.from(edgeMap.values());
  for (const e of edges) {
    e.hasReverse = edgeMap.has(`${e.to}\0${e.from}`);
    exchangesByNode.set(e.from, (exchangesByNode.get(e.from) ?? 0) + e.count);
    exchangesByNode.set(e.to, (exchangesByNode.get(e.to) ?? 0) + e.count);
  }

  const nodes: NeuralNodeSpec[] = [
    {
      id: 'coordinator',
      name: 'coordinator',
      kind: 'actor',
      tier: 'coordinator',
      runtime: 'gemini',
      parent: null,
      teamId: '',
      teamColor: 'var(--accent)',
      status: s.activeCount > 0 ? 'working' : 'waiting',
      model: 'Gemini',
      effort: '',
      focus: s.title,
      activity: null,
      steps: 0,
      posts: s.postCount,
      exchanges: exchangesByNode.get('coordinator') ?? 0,
      contextUsed: 0,
      contextMax: null,
      totalTokens: 0,
      presentAtStep: true,
      killed: false,
      isActiveSender: false,
      isActiveTarget: false,
      isActiveGroupTarget: false,
      broadcastCount: 0,
      ownedFiles: [],
      branchName: null,
      baseBranch: null,
      gateStatus: null,
      locksHeld: [],
      locksWaiting: [],
      pendingProposalIds: [],
      artifactCount: 0,
    },
  ];

  for (const tm of teams) {
    if (!tm.collapsed) continue;
    const orbId = `#${tm.id}`;
    nodes.push({
      id: orbId,
      name: tm.id,
      kind: 'cluster',
      tier: 'sub_orchestrator',
      runtime: tm.runtimeMix === 'gemini' ? 'gemini' : tm.runtimeMix === 'claude' ? 'claude' : 'codex',
      parent: 'coordinator',
      teamId: tm.id,
      teamColor: tm.color,
      status: tm.approvalCount > 0 ? 'needs_approval' : tm.workingCount > 0 ? 'working' : tm.errorCount > 0 ? 'errored' : 'waiting',
      model: '',
      effort: '',
      focus: tm.description || tm.label,
      activity: null,
      steps: 0,
      posts: 0,
      exchanges: exchangesByNode.get(orbId) ?? 0,
      contextUsed: 0,
      contextMax: null,
      totalTokens: 0,
      presentAtStep: true,
      killed: false,
      isActiveSender: false,
      isActiveTarget: false,
      isActiveGroupTarget: false,
      broadcastCount: 0,
      ownedFiles: [],
      branchName: null,
      baseBranch: null,
      gateStatus: null,
      locksHeld: [],
      locksWaiting: [],
      pendingProposalIds: [],
      artifactCount: 0,
      clusterMeta: {
        teamId: tm.id,
        label: tm.label,
        runtimeMix: tm.runtimeMix,
        memberCount: tm.memberCount,
        workingCount: tm.workingCount,
        pastCount: tm.pastCount,
        leadName: tm.leadName,
      },
    });
  }

  for (const w of visible) {
    const tid = w.tier === 'overseer' ? '' : w.group && teamById.has(w.group) ? w.group : '';
    if (tid && collapsedTeams.has(tid)) continue;
    const tm = tid ? teamById.get(tid) : undefined;
    let parentId = 'coordinator';
    if (w.tier !== 'overseer') {
      if (w.parent && w.parent !== w.name && visibleActorIds.has(aliases.get(w.parent) ?? w.parent)) {
        parentId = aliases.get(w.parent) ?? w.parent;
      } else if (tm?.leadName && tm.leadName !== w.name && visibleActorIds.has(tm.leadName)) {
        parentId = tm.leadName;
      }
    }
    nodes.push({
      id: w.name,
      name: w.name,
      kind: 'actor',
      tier: w.tier ?? 'worker',
      runtime: normalizeRt(w.runtime),
      parent: parentId,
      teamId: tid,
      teamColor: tm?.color ?? (w.tier === 'overseer' ? 'var(--violet)' : 'var(--fg-3)'),
      status: w.status,
      model: w.model,
      effort: w.effort,
      focus: w.focus,
      activity: w.activity,
      steps: w.steps ?? 0,
      posts: w.posts ?? 0,
      exchanges: exchangesByNode.get(w.name) ?? 0,
      contextUsed: w.tokenUsage?.contextUsed ?? w.tokenUsage?.total ?? 0,
      contextMax: w.tokenUsage?.contextMax ?? null,
      totalTokens: w.tokenUsage?.total ?? 0,
      presentAtStep: true,
      killed: w.killed,
      isActiveSender: false,
      isActiveTarget: false,
      isActiveGroupTarget: false,
      broadcastCount: 0,
      ownedFiles: [],
      branchName: w.branchName,
      baseBranch: null,
      gateStatus: null,
      locksHeld: [],
      locksWaiting: [],
      pendingProposalIds: [],
      artifactCount: 0,
    });
  }

  const tasks: NeuralTaskTabulaSpec[] = [];
  if (showTasks) {
    for (const tm of teams) {
      const members = visible.filter((w) => w.tier !== 'overseer' && w.group === tm.id);
      if (members.length === 0) continue;
      const taskId = `task:team:${tm.id}`;
      tasks.push({
        id: taskId,
        title: tm.label || `#${tm.id}`,
        subtitle: tm.description || members.find((m) => m.focus)?.focus || `#${tm.id}`,
        teamId: tm.id,
        color: tm.color,
        status: tm.approvalCount > 0 ? 'approval' : tm.workingCount > 0 ? 'working' : tm.errorCount > 0 ? 'error' : 'standby',
        collapsed: collapsedTasks.has(taskId),
        connectedNodeIds: tm.collapsed ? [`#${tm.id}`] : members.slice(0, 4).map((m) => m.name),
        workerCount: members.length + tm.pastCount,
        workingCount: tm.workingCount,
        stepsTotal: members.reduce((acc, m) => acc + (m.steps ?? 0), 0),
        artifactCount: 0,
        locksCount: 0,
        gateStatus: null,
        ownedFiles: [],
      });
    }
  }

  const mixed = new Set(visible.map((w) => w.runtime ?? 'codex')).size > 1;
  return {
    swarmId: s.id,
    isLive: true,
    isScrubbing: false,
    mixedRuntime: mixed,
    showTasks,
    searchQuery: '',
    selectedNodeId: null,
    selectedEdgeKey: null,
    selectedLockName: null,
    selectedTaskId: null,
    teams,
    nodes,
    edges,
    tasks,
    locks: [],
  };
}

/**
 * Build a full-featured NeuralGraphInput for a loaded Swarm detail (Control Center Peek Drawer Graph tab).
 * Supports replay scrubbing, team halos, collapse/expand all, Codex/Gemini + diagonal split logos,
 * message-exchange pull, golden-orange orchestrator/sub-orchestrators, and outer Task Tabulas!
 */
export function buildDrawerSwarmNeuralInput(opts: {
  swarm: NonNullable<SwarmSnapshot['swarm']>;
  replayLive: boolean;
  replayIdx: number;
  replayStatesBySeq: Map<number, Record<string, BoardMemberState>>;
  showKilled: boolean;
  hideInactive: boolean;
  expandAll: boolean;
  showTasks: boolean;
  searchQuery: string;
  collapsedTeams: Set<string>;
  collapsedTasks: Set<string>;
  selectedNodeId: string | null;
  selectedEdgeKey: string | null;
  selectedTaskId: string | null;
}): {
  input: NeuralGraphInput;
  currentMsg: BoardMessage | null;
  effectiveIdx: number;
  totalMsgs: number;
  killedAtStep: number;
  aliveAtStep: number;
  teamIds: string[];
} {
  const {
    swarm,
    replayLive,
    replayIdx,
    replayStatesBySeq,
    showKilled,
    hideInactive,
    expandAll,
    showTasks,
    searchQuery,
    collapsedTeams,
    collapsedTasks,
    selectedNodeId,
    selectedEdgeKey,
    selectedTaskId,
  } = opts;

  const groups: SwarmGroup[] = swarm.groups ?? [];
  const allMessages = swarm.messages;
  const totalMsgs = allMessages.length;
  const effectiveIdx = replayLive ? totalMsgs : Math.min(replayIdx, totalMsgs);
  const slicedMsgs = effectiveIdx > 0 ? allMessages.slice(0, effectiveIdx) : [];
  const currentMsg = effectiveIdx > 0 ? allMessages[effectiveIdx - 1] : null;
  const isScrubbing = !replayLive && totalMsgs > 0;
  const snapStates = replayLive || !currentMsg ? null : replayStatesBySeq.get(currentMsg.seq) ?? null;

  const roster = swarm.members.map((m) => {
    const hist = snapStates?.[m.name];
    return {
      ...m,
      runtime: (hist?.runtime ?? m.runtime ?? 'codex') as WorkerRuntime,
      tier: hist?.tier ?? m.tier ?? 'worker',
      parent: hist?.parent !== undefined ? hist.parent : m.parent ?? null,
      model: hist?.model ?? m.model,
      group: hist ? hist.group : m.group,
      status: hist?.status ?? m.status,
      steps: hist?.steps ?? m.steps,
      posts: hist?.posts ?? m.posts,
      contextUsed: hist?.contextUsed ?? m.tokenUsage?.contextUsed ?? m.tokenUsage?.total ?? 0,
      contextMax: hist?.contextMax !== undefined ? hist.contextMax : m.tokenUsage?.contextMax ?? null,
      totalTokens: m.tokenUsage?.total ?? 0,
      presentAtStep: !snapStates || Boolean(hist),
      killed: hist ? hist.status === 'killed' : m.killed,
    };
  });

  const isTaskMember = (m: Pick<SwarmMember, 'role' | 'tier'>) => !isObserver(m.role, m.tier);
  const killedAtStep = roster.filter((m) => (m.tier === 'overseer' || isTaskMember(m)) && m.killed).length;
  const aliveAtStep = roster.filter((m) => (m.tier === 'overseer' || isTaskMember(m)) && !m.killed && m.presentAtStep).length;
  const effectiveShowKilled = showKilled || aliveAtStep === 0;

  const activeSender = currentMsg?.agent ?? null;
  const activeDirectTargets = new Set<string>(currentMsg?.mentions ?? []);
  const activeGroupTargets = new Set<string>(currentMsg?.viaGroup ?? []);
  const searchQ = searchQuery.trim().toLowerCase();

  const activeInSlice = new Set<string>(['coordinator']);
  for (const msg of slicedMsgs) {
    activeInSlice.add(msg.agent);
    for (const t of msg.mentions) activeInSlice.add(t);
    for (const t of msg.viaGroup ?? []) activeInSlice.add(t);
  }

  const pastCountByTeam = new Map<string, number>();
  const visible = roster.filter((m) => {
    const isOverseer = m.tier === 'overseer';
    if (!isOverseer && !isTaskMember(m)) return false;
    const targeted = m.name === activeSender || activeDirectTargets.has(m.name) || activeGroupTargets.has(m.name);
    const workingNow = m.presentAtStep && !m.killed && (m.status === 'working' || m.status === 'starting' || m.status === 'needs_approval');
    const selectedNow = selectedNodeId === m.name;
    const searchHit = Boolean(searchQ) && (m.name.toLowerCase().includes(searchQ) || (m.focus ?? '').toLowerCase().includes(searchQ));

    if (m.killed && !effectiveShowKilled && !targeted && !selectedNow && !searchHit) {
      if (m.group) pastCountByTeam.set(m.group, (pastCountByTeam.get(m.group) ?? 0) + 1);
      return false;
    }
    if (hideInactive && !targeted && !workingNow && !selectedNow && (m.killed || !activeInSlice.has(m.name))) {
      return false;
    }
    return true;
  });

  const liveLocks = replayLive ? swarm.locks ?? [] : [];
  const artifactsByWorker = new Map<string, number>();
  for (const a of swarm.artifacts ?? []) {
    artifactsByWorker.set(a.worker, (artifactsByWorker.get(a.worker) ?? 0) + 1);
  }
  const locksHeldBy = new Map<string, string[]>();
  const locksWaitBy = new Map<string, string[]>();
  for (const lk of liveLocks) {
    locksHeldBy.set(lk.holder, [...(locksHeldBy.get(lk.holder) ?? []), lk.name]);
    for (const w of lk.waiters) locksWaitBy.set(w, [...(locksWaitBy.get(w) ?? []), lk.name]);
  }

  const teams: NeuralTeamSpec[] = [];
  const teamById = new Map<string, NeuralTeamSpec>();
  const teamMembersById = new Map<string, typeof visible>();
  const aliases = new Map<string, string>();
  const visibleActorIds = new Set<string>(['coordinator']);

  for (const g of groups) {
    const members = visible.filter((m) => m.tier !== 'overseer' && m.group === g.id);
    const pastCnt = pastCountByTeam.get(g.id) ?? 0;
    if (members.length === 0 && pastCnt === 0) continue;
    const collapsed = collapsedTeams.has(g.id);
    const allGroupMembers = roster.filter((m) => m.tier !== 'overseer' && m.group === g.id);
    const mixSrc = members.length > 0 ? members : allGroupMembers;
    const lead = members.find((m) => m.name === g.lead || m.tier === 'sub_orchestrator');
    const spec: NeuralTeamSpec = {
      id: g.id,
      label: g.label,
      description: g.description,
      color: g.color || '#c084fc',
      runtimeMix: teamRuntimeMix(mixSrc.map((m) => m.runtime)),
      leadName: lead?.name ?? g.lead ?? null,
      collapsed,
      targetedNow: (currentMsg?.groupMentions ?? []).includes(g.id) || currentMsg?.channel === g.id,
      pastCount: pastCnt,
      memberCount: members.length,
      workingCount: members.filter((m) => m.presentAtStep && !m.killed && (m.status === 'working' || m.status === 'starting')).length,
      approvalCount: members.filter((m) => m.presentAtStep && !m.killed && m.status === 'needs_approval').length,
      errorCount: members.filter((m) => m.presentAtStep && !m.killed && m.status === 'errored').length,
    };
    teams.push(spec);
    teamById.set(g.id, spec);
    teamMembersById.set(g.id, members);
    if (collapsed) {
      const orbId = `#${g.id}`;
      visibleActorIds.add(orbId);
      for (const m of members) aliases.set(m.name, orbId);
    } else {
      for (const m of members) visibleActorIds.add(m.name);
    }
  }
  for (const m of visible) {
    if (m.tier === 'overseer' || !m.group || !teamById.has(m.group)) visibleActorIds.add(m.name);
  }

  const edgeMap = new Map<string, NeuralEdgeSpec>();
  const allBroadcastCounts = new Map<string, number>();
  const bump = (fromRaw: string, toRaw: string, mode: 'direct' | 'group' | 'all', isCurrent: boolean, msg: BoardMessage) => {
    const from = aliases.get(fromRaw) ?? fromRaw;
    const to = aliases.get(toRaw) ?? toRaw;
    if (from === to || !visibleActorIds.has(from) || !visibleActorIds.has(to)) return;
    if (mode === 'all' && !expandAll) return;
    const key = `${from}\0${to}`;
    let e = edgeMap.get(key);
    if (!e) {
      e = {
        key,
        from,
        to,
        count: 0,
        direct: 0,
        viaGroup: 0,
        viaAll: 0,
        activeNow: false,
        activeViaGroup: false,
        channelColor: null,
        hasReverse: false,
        hasArtifactAttachment: false,
      };
      edgeMap.set(key, e);
    }
    e.count += 1;
    if (mode === 'direct') e.direct += 1;
    else if (mode === 'group') e.viaGroup += 1;
    else e.viaAll += 1;
    if ((msg.attachments?.length ?? 0) > 0) e.hasArtifactAttachment = true;
    if (isCurrent) {
      e.activeNow = true;
      if (mode === 'group') e.activeViaGroup = true;
    }
  };

  slicedMsgs.forEach((msg, idx) => {
    const isCur = idx === slicedMsgs.length - 1;
    const dSet = new Set(msg.mentions);
    for (const t of msg.mentions) bump(msg.agent, t, 'direct', isCur, msg);
    const vg = msg.viaGroup ?? [];
    for (const t of vg) {
      if (!dSet.has(t)) bump(msg.agent, t, 'group', isCur, msg);
    }
    if (msg.all) {
      allBroadcastCounts.set(msg.agent, (allBroadcastCounts.get(msg.agent) ?? 0) + 1);
      if (!expandAll) return;
      if (!dSet.has('coordinator')) bump(msg.agent, 'coordinator', 'all', isCur, msg);
      for (const m of visible) {
        if (!dSet.has(m.name) && !vg.includes(m.name)) bump(msg.agent, m.name, 'all', isCur, msg);
      }
    }
  });

  const edges = Array.from(edgeMap.values());
  const exchangesByNode = new Map<string, number>();
  for (const e of edges) {
    e.hasReverse = edgeMap.has(`${e.to}\0${e.from}`);
    exchangesByNode.set(e.from, (exchangesByNode.get(e.from) ?? 0) + e.count);
    exchangesByNode.set(e.to, (exchangesByNode.get(e.to) ?? 0) + e.count);
  }

  const nodes: NeuralNodeSpec[] = [
    {
      id: 'coordinator',
      name: 'coordinator',
      kind: 'actor',
      tier: 'coordinator',
      runtime: 'gemini',
      parent: null,
      teamId: '',
      teamColor: 'var(--accent)',
      status: 'working',
      model: 'Gemini',
      effort: '',
      focus: 'Swarm coordinator',
      activity: null,
      steps: 0,
      posts: slicedMsgs.filter((m) => m.agent === 'coordinator').length,
      exchanges: exchangesByNode.get('coordinator') ?? 0,
      contextUsed: 0,
      contextMax: null,
      totalTokens: 0,
      presentAtStep: true,
      killed: false,
      isActiveSender: activeSender === 'coordinator',
      isActiveTarget: activeDirectTargets.has('coordinator'),
      isActiveGroupTarget: false,
      broadcastCount: !expandAll ? allBroadcastCounts.get('coordinator') ?? 0 : 0,
      ownedFiles: [],
      branchName: null,
      baseBranch: null,
      gateStatus: null,
      locksHeld: locksHeldBy.get('coordinator') ?? [],
      locksWaiting: locksWaitBy.get('coordinator') ?? [],
      pendingProposalIds: [],
      artifactCount: 0,
    },
  ];

  for (const tm of teams) {
    if (!tm.collapsed) continue;
    const orbId = `#${tm.id}`;
    const members = teamMembersById.get(tm.id) ?? [];
    nodes.push({
      id: orbId,
      name: tm.id,
      kind: 'cluster',
      tier: 'sub_orchestrator',
      runtime: tm.runtimeMix === 'gemini' ? 'gemini' : tm.runtimeMix === 'claude' ? 'claude' : 'codex',
      parent: 'coordinator',
      teamId: tm.id,
      teamColor: tm.color,
      status: tm.approvalCount > 0 ? 'needs_approval' : tm.workingCount > 0 ? 'working' : tm.errorCount > 0 ? 'errored' : 'waiting',
      model: '',
      effort: '',
      focus: tm.description || tm.label,
      activity: null,
      steps: members.reduce((s, m) => s + m.steps, 0),
      posts: members.reduce((s, m) => s + m.posts, 0),
      exchanges: exchangesByNode.get(orbId) ?? 0,
      contextUsed: 0,
      contextMax: null,
      totalTokens: 0,
      presentAtStep: true,
      killed: false,
      isActiveSender: members.some((m) => m.name === activeSender),
      isActiveTarget: members.some((m) => activeDirectTargets.has(m.name) || activeGroupTargets.has(m.name)) || tm.targetedNow,
      isActiveGroupTarget: tm.targetedNow,
      broadcastCount: 0,
      ownedFiles: [],
      branchName: null,
      baseBranch: null,
      gateStatus: null,
      locksHeld: [],
      locksWaiting: [],
      pendingProposalIds: [],
      artifactCount: members.reduce((s, m) => s + (artifactsByWorker.get(m.name) ?? 0), 0),
      clusterMeta: {
        teamId: tm.id,
        label: tm.label,
        runtimeMix: tm.runtimeMix,
        memberCount: tm.memberCount,
        workingCount: tm.workingCount,
        pastCount: tm.pastCount,
        leadName: tm.leadName,
      },
    });
  }

  for (const m of visible) {
    const tid = m.tier === 'overseer' ? '' : m.group && teamById.has(m.group) ? m.group : '';
    if (tid && collapsedTeams.has(tid)) continue;
    const tm = tid ? teamById.get(tid) : undefined;
    let parentId = 'coordinator';
    if (m.tier !== 'overseer') {
      if (m.parent && m.parent !== m.name) {
        const res = aliases.get(m.parent) ?? m.parent;
        if (visibleActorIds.has(res)) parentId = res;
      } else if (tm?.leadName && tm.leadName !== m.name && visibleActorIds.has(tm.leadName)) {
        parentId = tm.leadName;
      }
    }
    const isGroupHit = activeGroupTargets.has(m.name);
    nodes.push({
      id: m.name,
      name: m.name,
      kind: 'actor',
      tier: m.tier,
      runtime: m.runtime,
      parent: parentId,
      teamId: tid,
      teamColor: tm?.color ?? (m.tier === 'overseer' ? 'var(--violet)' : 'var(--fg-3)'),
      status: m.status,
      model: m.model,
      effort: m.effort,
      focus: m.focus,
      activity: m.activity,
      steps: m.steps,
      posts: m.posts,
      exchanges: exchangesByNode.get(m.name) ?? 0,
      contextUsed: m.contextUsed,
      contextMax: m.contextMax,
      totalTokens: m.totalTokens,
      presentAtStep: m.presentAtStep,
      killed: m.killed,
      isActiveSender: activeSender === m.name,
      isActiveTarget: activeDirectTargets.has(m.name) || isGroupHit || Boolean(currentMsg?.all && activeSender !== m.name),
      isActiveGroupTarget: isGroupHit,
      broadcastCount: !expandAll ? allBroadcastCounts.get(m.name) ?? 0 : 0,
      ownedFiles: m.ownedFiles ?? [],
      branchName: m.branchName ?? null,
      baseBranch: m.baseBranch ?? null,
      gateStatus: m.gateStatus ?? (m.completionGate ? 'pending' : null),
      locksHeld: locksHeldBy.get(m.name) ?? [],
      locksWaiting: locksWaitBy.get(m.name) ?? [],
      pendingProposalIds: [],
      artifactCount: artifactsByWorker.get(m.name) ?? 0,
    });
  }

  const tasks: NeuralTaskTabulaSpec[] = [];
  for (const tm of teams) {
    const members = teamMembersById.get(tm.id) ?? [];
    if (members.length === 0) continue;
    const taskId = `task:team:${tm.id}`;
    const connected = tm.collapsed ? [`#${tm.id}`] : members.slice(0, 5).map((m) => m.name);
    tasks.push({
      id: taskId,
      title: tm.label || `#${tm.id}`,
      subtitle: tm.description || members.find((m) => m.focus)?.focus || `#${tm.id}`,
      teamId: tm.id,
      color: tm.color,
      status: tm.approvalCount > 0 ? 'approval' : tm.workingCount > 0 ? 'working' : tm.errorCount > 0 ? 'error' : members.every((m) => m.killed) ? 'done' : 'standby',
      collapsed: collapsedTasks.has(taskId),
      connectedNodeIds: connected,
      workerCount: members.length + tm.pastCount,
      workingCount: tm.workingCount,
      stepsTotal: members.reduce((s, m) => s + m.steps, 0),
      artifactCount: members.reduce((s, m) => s + (artifactsByWorker.get(m.name) ?? 0), 0),
      locksCount: members.reduce((s, m) => s + (locksHeldBy.get(m.name)?.length ?? 0), 0),
      gateStatus: null,
      ownedFiles: Array.from(new Set(members.flatMap((m) => m.ownedFiles ?? []))),
    });
  }

  for (const m of visible) {
    if (m.tier === 'overseer' || (m.group && teamById.has(m.group))) continue;
    if (!m.focus && !m.role) continue;
    const soloId = `task:worker:${m.name}`;
    tasks.push({
      id: soloId,
      title: `@${m.name} task`,
      subtitle: (m.focus || m.role).trim(),
      teamId: '',
      color: m.runtime === 'gemini' ? 'var(--violet)' : m.runtime === 'claude' ? 'var(--claude)' : 'var(--accent)',
      status: m.status === 'needs_approval' ? 'approval' : m.status === 'working' || m.status === 'starting' ? 'working' : m.status === 'errored' ? 'error' : m.killed ? 'done' : 'standby',
      collapsed: collapsedTasks.has(soloId),
      connectedNodeIds: [m.name],
      workerCount: 1,
      workingCount: m.status === 'working' || m.status === 'starting' ? 1 : 0,
      stepsTotal: m.steps,
      artifactCount: artifactsByWorker.get(m.name) ?? 0,
      locksCount: locksHeldBy.get(m.name)?.length ?? 0,
      gateStatus: m.gateStatus ?? null,
      ownedFiles: m.ownedFiles ?? [],
    });
  }

  return {
    input: {
      swarmId: swarm.id,
      isLive: replayLive,
      isScrubbing,
      mixedRuntime: new Set(roster.map((m) => m.runtime)).size > 1,
      showTasks,
      searchQuery: searchQ,
      selectedNodeId,
      selectedEdgeKey,
      selectedLockName: null,
      selectedTaskId: showTasks ? selectedTaskId : null,
      teams,
      nodes,
      edges,
      tasks,
      locks: liveLocks,
    },
    currentMsg,
    effectiveIdx,
    totalMsgs,
    killedAtStep,
    aliveAtStep,
    teamIds: teams.map((t) => t.id),
  };
}
