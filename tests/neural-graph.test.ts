import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeDistanceTiers,
  computeBoundingBox,
  computeFilledDiscAnchors,
  computeOrganicTeamHull,
  computeQuadControl,
  computeTabulaOuterAnchor,
  computeTeamMemberOffsets,
  computeTeamRingAnchors,
  distToQuadratic,
  hullBoundaryPoint,
  messagePullStrength,
  nodeRadiusFor,
  parseColorToRgba,
  pointInPolygon,
  quadPointAt,
  rectsOverlap,
  resolveTeamHeaderPlacements,
  shouldUseCompactTaskPill,
  simulateNeuralGraph,
  teamFootprintRadius,
  teamRuntimeMix,
  wrapLinesWithMeasure,
  type NeuralEdgeSpec,
  type NeuralGraphInput,
  type NeuralNodeSpec,
  type NeuralTeamSpec,
} from '../src/sidecar-ui/neural-graph.js';

test('parseColorToRgba converts #rgb, #rrggbb, rgb() and clamps alpha', () => {
  assert.equal(parseColorToRgba('#f80', 0.5), 'rgba(255, 136, 0, 0.5)');
  assert.equal(parseColorToRgba('#5ea2ff', 0.25), 'rgba(94, 162, 255, 0.25)');
  assert.equal(parseColorToRgba('rgb(52, 211, 153)', 1.4), 'rgba(52, 211, 153, 1)');
  assert.equal(parseColorToRgba('rgba(245, 158, 11, 0.9)', -0.2), 'rgba(245, 158, 11, 0)');
});

test('computeQuadControl bows opposite ways for bidirectional edges', () => {
  const ab = computeQuadControl(0, 0, 200, 0, true);
  const ba = computeQuadControl(200, 0, 0, 0, true);
  assert.equal(ab.mx, 100);
  assert.equal(ba.mx, 100);
  assert.ok(ab.my > 0, 'A->B should bow to +y');
  assert.ok(ba.my < 0, 'B->A should bow symmetrically to -y');
  assert.equal(Math.round(ab.my), Math.round(-ba.my));
});

test('distToQuadratic hits curve midpoint accurately and rejects distant points', () => {
  const { mx, my } = computeQuadControl(0, 0, 160, 0, false);
  const mid = quadPointAt(0, 0, mx, my, 160, 0, 0.5);
  assert.ok(distToQuadratic(mid.x, mid.y, 0, 0, mx, my, 160, 0) < 0.5);
  assert.ok(distToQuadratic(mid.x, mid.y + 6, 0, 0, mx, my, 160, 0) <= 6.5);
  assert.ok(distToQuadratic(mid.x, mid.y + 40, 0, 0, mx, my, 160, 0) > 35);
});

test('computeBoundingBox frames bodies with padding and returns null for empty list', () => {
  assert.equal(computeBoundingBox([]), null);
  const box = computeBoundingBox([
    { x: -100, y: 20, r: 12 },
    { x: 140, y: -60, r: 17 },
  ]);
  assert.ok(box);
  assert.ok(box.minX <= -128);
  assert.ok(box.maxX >= 179);
  assert.ok(box.minY <= -99);
  assert.ok(box.maxY >= 48);
});

test('rectsOverlap detects overlapping and disjoint label boxes', () => {
  assert.equal(rectsOverlap({ x: 0, y: 0, w: 60, h: 16 }, { x: 40, y: 8, w: 50, h: 16 }), true);
  assert.equal(rectsOverlap({ x: 0, y: 0, w: 60, h: 16 }, { x: 65, y: 0, w: 50, h: 16 }), false);
  assert.equal(rectsOverlap({ x: 0, y: 0, w: 60, h: 16 }, { x: 0, y: 18, w: 60, h: 16 }), false);
});

test('nodeRadiusFor scales hierarchy tiers and activity from steps and exchanges', () => {
  const coordR = nodeRadiusFor({ kind: 'actor', tier: 'coordinator', steps: 0, posts: 0, exchanges: 20 });
  const idleLeadR = nodeRadiusFor({ kind: 'actor', tier: 'sub_orchestrator', steps: 0, posts: 0, exchanges: 0 });
  const activeLeadR = nodeRadiusFor({ kind: 'actor', tier: 'sub_orchestrator', steps: 20, posts: 8, exchanges: 25 });
  const idleWorkerR = nodeRadiusFor({ kind: 'actor', tier: 'worker', steps: 0, posts: 0, exchanges: 0 });
  const midWorkerR = nodeRadiusFor({ kind: 'actor', tier: 'worker', steps: 8, posts: 2, exchanges: 6 });
  const busyWorkerR = nodeRadiusFor({ kind: 'actor', tier: 'worker', steps: 60, posts: 14, exchanges: 40 });
  const smallClusterR = nodeRadiusFor({
    kind: 'cluster',
    tier: 'sub_orchestrator',
    steps: 0,
    posts: 0,
    clusterMeta: { teamId: 'a', label: 'A', runtimeMix: 'codex', memberCount: 1, workingCount: 0, pastCount: 0 },
  });
  const bigClusterR = nodeRadiusFor({
    kind: 'cluster',
    tier: 'sub_orchestrator',
    steps: 0,
    posts: 0,
    clusterMeta: { teamId: 'b', label: 'B', runtimeMix: 'mixed', memberCount: 16, workingCount: 0, pastCount: 0 },
  });
  assert.ok(coordR > activeLeadR, 'coordinator should remain largest actor');
  assert.ok(activeLeadR > idleLeadR, 'active sub-orchestrator should grow with activity');
  assert.ok(activeLeadR > busyWorkerR, 'active sub-orchestrator should stay larger than busy workers');
  assert.ok(busyWorkerR > midWorkerR && midWorkerR > idleWorkerR, 'worker radius should scale smoothly with tasks & exchanges');
  assert.ok(busyWorkerR <= 21.5);
  assert.ok(bigClusterR > smallClusterR, 'larger teams should produce larger collapsed orbs');
});

test('computeTeamRingAnchors separates 16 varied-size teams without overlapping footprints', () => {
  const slots = Array.from({ length: 16 }, (_, i) => ({
    id: `team-${i}`,
    footprintR: i === 0 ? 154 : i % 3 === 0 ? 110 : 72,
  }));
  const { ringR, anchors } = computeTeamRingAnchors(slots, 34);
  assert.ok(ringR > 400, `Expected spacious ringR for 16 teams, got ${ringR}`);
  assert.equal(anchors.size, 16);

  // Every adjacent pair on the ring should be separated by at least their combined footprints
  for (let i = 0; i < slots.length; i++) {
    const j = (i + 1) % slots.length;
    const a = anchors.get(slots[i].id)!;
    const b = anchors.get(slots[j].id)!;
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const minNeeded = slots[i].footprintR + slots[j].footprintR;
    assert.ok(
      dist >= minNeeded * 0.96,
      `Adjacent teams ${slots[i].id} and ${slots[j].id} too close: ${dist.toFixed(1)} < ${minNeeded}`,
    );
  }
});

test('messagePullStrength increases smoothly with exchanges and caps cleanly', () => {
  assert.equal(messagePullStrength(0), 0);
  const k1 = messagePullStrength(1);
  const k5 = messagePullStrength(5);
  const k20 = messagePullStrength(20);
  const k500 = messagePullStrength(500);
  assert.ok(k1 > 0);
  assert.ok(k5 > k1);
  assert.ok(k20 > k5);
  assert.ok(k500 >= k20);
  assert.equal(k500, 0.022);
});

test('teamRuntimeMix classifies pure runtimes, 2-way pairs, and 3-way mixed teams', () => {
  assert.equal(teamRuntimeMix(['codex', 'codex']), 'codex');
  assert.equal(teamRuntimeMix(['gemini', 'gemini']), 'gemini');
  assert.equal(teamRuntimeMix(['claude', 'claude']), 'claude');
  assert.equal(teamRuntimeMix(['codex', 'gemini']), 'codex+gemini');
  assert.equal(teamRuntimeMix(['codex', 'claude']), 'codex+claude');
  assert.equal(teamRuntimeMix(['gemini', 'claude']), 'gemini+claude');
  assert.equal(teamRuntimeMix(['codex', 'gemini', 'claude']), 'all3');
  assert.equal(teamRuntimeMix([]), 'codex');
});

test('computeTabulaOuterAnchor places task tabulas radially outside team hulls', () => {
  const anchor = computeTabulaOuterAnchor(300, 0, 120, 205);
  assert.ok(anchor.x >= 624, `Expected outer anchor well past hull edge, got x=${anchor.x}`);
  assert.ok(Math.abs(anchor.y) < 0.01);

  const fallback = computeTabulaOuterAnchor(0, 0, 80, 200, Math.PI / 2);
  assert.ok(Math.abs(fallback.x) < 0.01);
  assert.ok(fallback.y >= 279);
});

test('wrapLinesWithMeasure wraps full task descriptions across lines and adds ellipsis only past maxLines', () => {
  const measure = (s: string) => s.length * 7;
  const full = wrapLinesWithMeasure(
    'Persistent Neon helper, QA, visual verification and regression critique across builds',
    160,
    measure,
    10,
  );
  assert.ok(full.length >= 3, `Expected multi-line wrap, got ${full.length}`);
  assert.equal(full.join(' '), 'Persistent Neon helper, QA, visual verification and regression critique across builds');
  assert.ok(!full[full.length - 1].endsWith('…'));

  const capped = wrapLinesWithMeasure('one two three four five six seven eight nine ten', 70, measure, 2);
  assert.equal(capped.length, 2);
  assert.ok(capped[1].endsWith('…'));
});

function makeActorNode(overrides: Partial<NeuralNodeSpec> & { id: string; teamId: string }): NeuralNodeSpec {
  return {
    name: overrides.id,
    kind: 'actor',
    tier: 'worker',
    runtime: 'codex',
    parent: 'coordinator',
    teamColor: '#5ea2ff',
    status: 'waiting',
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
    focus: null,
    activity: null,
    steps: 4,
    posts: 2,
    exchanges: 2,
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
    ...overrides,
  };
}

function makeEdge(from: string, to: string, direct: number, viaGroup = 0): NeuralEdgeSpec {
  return {
    key: `${from}->${to}`,
    from,
    to,
    count: direct + viaGroup,
    direct,
    viaGroup,
    viaAll: 0,
    activeNow: false,
    activeViaGroup: false,
    channelColor: null,
    hasReverse: false,
    hasArtifactAttachment: false,
  };
}

test('computeFilledDiscAnchors fills a compact disc for 32 varied-size teams with radial spread and zero overlaps', () => {
  const slots = Array.from({ length: 32 }, (_, i) => ({
    id: `team-${i}`,
    footprintR: i % 8 === 0 ? 220 : i % 4 === 0 ? 155 : i % 3 === 0 ? 115 : 85,
    activityWeight: i < 8 ? 35 - i * 2 : i < 20 ? 12 : -4,
  }));

  const gap = 26;
  const centerClearance = 92;
  const ring = computeTeamRingAnchors(slots, gap);
  const disc = computeFilledDiscAnchors(slots, [], { gap, centerClearance });

  assert.equal(disc.anchors.size, 32);
  assert.ok(
    disc.outerR < ring.ringR * 0.78,
    `Expected compact filled disc outerR (${disc.outerR.toFixed(1)}) to be far smaller than single-ring ringR (${ring.ringR.toFixed(1)})`,
  );

  // Verify radial spread (inner + outer bands, not a single hollow ring)
  const radii = slots.map((s) => {
    const pt = disc.anchors.get(s.id)!;
    return Math.hypot(pt.x, pt.y);
  });
  const minR = Math.min(...radii);
  const maxR = Math.max(...radii);
  assert.ok(maxR / minR >= 2.2, `Expected strong radial spread across disc, got minR=${minR.toFixed(1)} maxR=${maxR.toFixed(1)}`);

  const innerCount = radii.filter((r) => r < maxR * 0.58).length;
  const outerCount = radii.filter((r) => r > maxR * 0.78).length;
  assert.ok(innerCount >= 5, `Expected multiple teams in inner disc, got ${innerCount}`);
  assert.ok(outerCount >= 5, `Expected multiple teams in outer disc, got ${outerCount}`);

  // High-activity teams should average closer to the center than quiet teams
  const avgActiveR = radii.slice(0, 8).reduce((s, r) => s + r, 0) / 8;
  const avgQuietR = radii.slice(20).reduce((s, r) => s + r, 0) / 12;
  assert.ok(
    avgActiveR < avgQuietR,
    `Expected active teams closer to inner-mid disc (${avgActiveR.toFixed(1)}) than quiet teams (${avgQuietR.toFixed(1)})`,
  );

  // Zero overlapping team footprints & clean clearance from root @coordinator at (0, 0)
  for (let i = 0; i < slots.length; i++) {
    const a = disc.anchors.get(slots[i].id)!;
    const distOrigin = Math.hypot(a.x, a.y);
    assert.ok(
      distOrigin >= centerClearance + slots[i].footprintR - 1,
      `Team ${slots[i].id} intruded into coordinator clearance: ${distOrigin.toFixed(1)} < ${centerClearance + slots[i].footprintR}`,
    );
    for (let j = i + 1; j < slots.length; j++) {
      const b = disc.anchors.get(slots[j].id)!;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      const minNeeded = slots[i].footprintR + slots[j].footprintR + gap * 0.96;
      assert.ok(
        d >= minNeeded,
        `Teams ${slots[i].id} and ${slots[j].id} overlap: ${d.toFixed(1)} < ${minNeeded.toFixed(1)}`,
      );
    }
  }
});

test('computeFilledDiscAnchors keeps small swarms (<= 5 teams) compact and non-overlapping', () => {
  const slots = Array.from({ length: 4 }, (_, i) => ({
    id: `t-${i}`,
    footprintR: 105,
    activityWeight: 10 - i,
  }));
  const disc = computeFilledDiscAnchors(slots, [{ from: 't-0', to: 't-2', weight: 12 }], {
    gap: 26,
    centerClearance: 92,
  });
  assert.equal(disc.anchors.size, 4);
  assert.ok(disc.outerR < 360, `Expected compact 4-team disc, got outerR=${disc.outerR.toFixed(1)}`);

  for (let i = 0; i < slots.length; i++) {
    const a = disc.anchors.get(slots[i].id)!;
    for (let j = i + 1; j < slots.length; j++) {
      const b = disc.anchors.get(slots[j].id)!;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      assert.ok(d >= 210 + 24, `Small-swarm teams overlap: ${d.toFixed(1)}`);
    }
  }
});

test('computeTeamMemberOffsets seeds 25-member teams snugly without overlaps and keeps lead anchored', () => {
  const members = Array.from({ length: 25 }, (_, i) => ({
    id: `m-${i}`,
    isLead: i === 0,
    activity: 25 - i,
    preferredAngle: i === 1 ? 0 : i === 2 ? Math.PI : null,
  }));
  const offsets = computeTeamMemberOffsets(members);
  assert.equal(offsets.size, 25);
  assert.deepEqual(offsets.get('m-0'), { x: 0, y: 0 });

  const pts = Array.from(offsets.values());
  let minPairDist = Infinity;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const d = Math.hypot(pts[j].x - pts[i].x, pts[j].y - pts[i].y);
      if (d < minPairDist) minPairDist = d;
    }
  }
  assert.ok(minPairDist >= 48, `Expected snug non-overlapping member spacing >= 48px, got ${minPairDist.toFixed(1)}`);
  assert.ok(minPairDist <= 68, `Expected snug (non-sparse) member spacing <= 68px, got ${minPairDist.toFixed(1)}`);
});

test('cross-team cooperation edges pull collaborating teams and agents measurably closer without overlap', () => {
  const buildSwarm = (withCoop: boolean): NeuralGraphInput => {
    const teams: NeuralTeamSpec[] = [];
    const nodes: NeuralNodeSpec[] = [
      makeActorNode({ id: 'coordinator', name: 'coordinator', tier: 'coordinator', runtime: 'gemini', parent: null, teamId: '' }),
    ];
    const edges: NeuralEdgeSpec[] = [];

    for (let t = 0; t < 10; t++) {
      const tid = `team-${t}`;
      teams.push({
        id: tid,
        label: tid,
        description: tid,
        color: '#5ea2ff',
        runtimeMix: 'codex',
        leadName: `lead-${t}`,
        collapsed: false,
        targetedNow: false,
        pastCount: 0,
        memberCount: 4,
        workingCount: t === 0 ? 1 : 0,
        approvalCount: 0,
        errorCount: 0,
      });
      nodes.push(
        makeActorNode({ id: `lead-${t}`, tier: 'sub_orchestrator', parent: 'coordinator', teamId: tid }),
      );
      for (let w = 0; w < 3; w++) {
        nodes.push(makeActorNode({ id: `w-${t}-${w}`, tier: 'worker', parent: `lead-${t}`, teamId: tid }));
      }
    }

    if (withCoop) {
      // Strong cross-team collaboration between team-1 and team-7
      edges.push(makeEdge('w-1-0', 'w-7-0', 14));
      edges.push(makeEdge('w-7-0', 'w-1-0', 12));
      edges.push(makeEdge('w-1-1', 'w-7-1', 8));
      edges.push(makeEdge('lead-1', 'lead-7', 6));
    }

    return {
      swarmId: withCoop ? 'coop-on' : 'coop-off',
      isLive: true,
      isScrubbing: false,
      mixedRuntime: true,
      showTasks: false,
      searchQuery: '',
      selectedNodeId: null,
      selectedEdgeKey: null,
      selectedLockName: null,
      selectedTaskId: null,
      teams,
      nodes,
      edges,
      tasks: [],
      locks: [],
    };
  };

  const baseline = simulateNeuralGraph(buildSwarm(false), 90);
  const cooperating = simulateNeuralGraph(buildSwarm(true), 90);

  const distBetween = (sim: ReturnType<typeof simulateNeuralGraph>, idA: string, idB: string) => {
    const a = sim.bodies.get(idA)!;
    const b = sim.bodies.get(idB)!;
    return Math.hypot(b.x - a.x, b.y - a.y);
  };

  const basePeerDist = distBetween(baseline, 'w-1-0', 'w-7-0');
  const coopPeerDist = distBetween(cooperating, 'w-1-0', 'w-7-0');
  assert.ok(
    coopPeerDist < basePeerDist * 0.72,
    `Expected cooperating cross-team agents much closer (${coopPeerDist.toFixed(1)}) than baseline (${basePeerDist.toFixed(1)})`,
  );

  // Ensure zero node overlap across the entire settled cooperating graph while honoring snug intra-team spacing
  const allBodies = Array.from(cooperating.bodies.values());
  for (let i = 0; i < allBodies.length; i++) {
    for (let j = i + 1; j < allBodies.length; j++) {
      const a = allBodies[i];
      const b = allBodies[j];
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      const sameTeam = a.teamId !== '' && a.teamId === b.teamId;
      const minGap = sameTeam ? 18 : 28;
      assert.ok(
        d >= a.r + b.r + minGap,
        `Nodes ${a.id} and ${b.id} collided after cooperation pull: ${d.toFixed(1)} < ${(a.r + b.r + minGap).toFixed(1)}`,
      );
    }
  }
});

test('large team (24 members) keeps comfortable non-bunched internal spacing after physics settling', () => {
  const teams: NeuralTeamSpec[] = [
    {
      id: 'mega',
      label: 'mega',
      description: '24-agent engineering team',
      color: '#5ea2ff',
      runtimeMix: 'mixed',
      leadName: 'mega-lead',
      collapsed: false,
      targetedNow: false,
      pastCount: 0,
      memberCount: 24,
      workingCount: 6,
      approvalCount: 0,
      errorCount: 0,
    },
    ...Array.from({ length: 3 }, (_, t) => ({
      id: `side-${t}`,
      label: `side-${t}`,
      description: 'Neighbor team',
      color: '#34d399',
      runtimeMix: 'codex' as const,
      leadName: `side-lead-${t}`,
      collapsed: false,
      targetedNow: false,
      pastCount: 0,
      memberCount: 4,
      workingCount: 1,
      approvalCount: 0,
      errorCount: 0,
    })),
  ];

  const nodes: NeuralNodeSpec[] = [
    makeActorNode({ id: 'coordinator', name: 'coordinator', tier: 'coordinator', runtime: 'gemini', parent: null, teamId: '' }),
    makeActorNode({ id: 'mega-lead', tier: 'sub_orchestrator', runtime: 'gemini', parent: 'coordinator', teamId: 'mega', steps: 15, posts: 8 }),
  ];
  const edges: NeuralEdgeSpec[] = [];

  for (let i = 1; i < 24; i++) {
    nodes.push(
      makeActorNode({
        id: `mega-w-${i}`,
        tier: 'worker',
        parent: 'mega-lead',
        teamId: 'mega',
        steps: 6 + (i % 8),
        posts: 2 + (i % 4),
      }),
    );
    if (i > 1 && i % 3 === 0) {
      edges.push(makeEdge(`mega-w-${i}`, `mega-w-${i - 1}`, 5));
    }
  }
  for (let t = 0; t < 3; t++) {
    nodes.push(makeActorNode({ id: `side-lead-${t}`, tier: 'sub_orchestrator', parent: 'coordinator', teamId: `side-${t}` }));
    for (let w = 0; w < 3; w++) {
      nodes.push(makeActorNode({ id: `side-${t}-w-${w}`, tier: 'worker', parent: `side-lead-${t}`, teamId: `side-${t}` }));
    }
  }

  const sim = simulateNeuralGraph(
    {
      swarmId: 'large-team-spacing',
      isLive: true,
      isScrubbing: false,
      mixedRuntime: true,
      showTasks: false,
      searchQuery: '',
      selectedNodeId: null,
      selectedEdgeKey: null,
      selectedLockName: null,
      selectedTaskId: null,
      teams,
      nodes,
      edges,
      tasks: [],
      locks: [],
    },
    90,
  );

  const megaBodies = Array.from(sim.bodies.values()).filter((b) => b.teamId === 'mega');
  assert.equal(megaBodies.length, 24);

  let minClearance = Infinity;
  let minNonTalkingClearance = Infinity;
  const talkingSet = new Set(
    edges.map((e) => (e.from < e.to ? `${e.from}\0${e.to}` : `${e.to}\0${e.from}`)),
  );
  for (let i = 0; i < megaBodies.length; i++) {
    for (let j = i + 1; j < megaBodies.length; j++) {
      const a = megaBodies[i];
      const b = megaBodies[j];
      const clearance = Math.hypot(b.x - a.x, b.y - a.y) - (a.r + b.r);
      if (clearance < minClearance) minClearance = clearance;
      const key = a.id < b.id ? `${a.id}\0${b.id}` : `${b.id}\0${a.id}`;
      if (!talkingSet.has(key) && clearance < minNonTalkingClearance) {
        minNonTalkingClearance = clearance;
      }
    }
  }
  assert.ok(
    minClearance >= 12,
    `Expected zero overlaps with legible talking-pair clearance >= 12px for 24-agent team, got ${minClearance.toFixed(1)}`,
  );
  assert.ok(
    minNonTalkingClearance >= 20,
    `Expected snug non-talking live teammate clearance >= 20px, got ${minNonTalkingClearance.toFixed(1)}`,
  );

  // Team should stay a tight, cohesive constellation (much snugger than old sparse 440px spread)
  const cx = megaBodies.reduce((s, b) => s + b.x, 0) / megaBodies.length;
  const cy = megaBodies.reduce((s, b) => s + b.y, 0) / megaBodies.length;
  const maxSpread = Math.max(...megaBodies.map((b) => Math.hypot(b.x - cx, b.y - cy)));
  assert.ok(maxSpread < 320, `Expected compact cohesive team spread < 320px, got ${maxSpread.toFixed(1)}`);
});

test('234-member 32-team swarm settles rapidly into a compact filled disc without node collisions', () => {
  const teamSizes = [
    18, 16, 14, 12, 11, 10, 10, 9,
    8, 8, 8, 7, 7, 7, 6, 6,
    6, 6, 5, 5, 5, 5, 5, 5,
    5, 4, 4, 4, 4, 4, 4, 5,
  ];
  assert.equal(teamSizes.reduce((s, n) => s + n, 0), 233); // + 1 coordinator = 234 total

  const teams: NeuralTeamSpec[] = [];
  const nodes: NeuralNodeSpec[] = [
    makeActorNode({ id: 'coordinator', name: 'coordinator', tier: 'coordinator', runtime: 'gemini', parent: null, teamId: '' }),
  ];
  const edges: NeuralEdgeSpec[] = [];

  teamSizes.forEach((sz, t) => {
    const tid = `grp-${t}`;
    teams.push({
      id: tid,
      label: tid,
      description: tid,
      color: '#5ea2ff',
      runtimeMix: t % 3 === 0 ? 'mixed' : 'codex',
      leadName: `lead-${t}`,
      collapsed: false,
      targetedNow: false,
      pastCount: 0,
      memberCount: sz,
      workingCount: t < 6 ? 2 : 0,
      approvalCount: 0,
      errorCount: 0,
    });
    nodes.push(makeActorNode({ id: `lead-${t}`, tier: 'sub_orchestrator', parent: 'coordinator', teamId: tid, steps: 10, posts: 4 }));
    for (let w = 1; w < sz; w++) {
      nodes.push(makeActorNode({ id: `w-${t}-${w}`, tier: 'worker', parent: `lead-${t}`, teamId: tid, steps: 5, posts: 2 }));
    }
    if (t > 0 && t % 2 === 0) {
      edges.push(makeEdge(`w-${t}-1`, `w-${t - 1}-1`, 6));
      edges.push(makeEdge(`lead-${t}`, `lead-${t - 1}`, 4));
    }
  });
  assert.equal(nodes.length, 234);

  const ringBaseline = computeTeamRingAnchors(
    teams.map((tm) => ({ id: tm.id, footprintR: teamFootprintRadius(tm.memberCount, false) })),
    26,
  );

  const t0 = performance.now();
  const sim = simulateNeuralGraph(
    {
      swarmId: 'mega-234',
      isLive: true,
      isScrubbing: false,
      mixedRuntime: true,
      showTasks: false,
      searchQuery: '',
      selectedNodeId: null,
      selectedEdgeKey: null,
      selectedLockName: null,
      selectedTaskId: null,
      teams,
      nodes,
      edges,
      tasks: [],
      locks: [],
    },
    64,
  );
  const elapsedMs = performance.now() - t0;

  assert.equal(sim.bodies.size, 234);
  assert.ok(elapsedMs < 1200, `Expected 64 physics steps on 234 nodes to settle rapidly, took ${elapsedMs.toFixed(1)}ms`);
  assert.ok(
    sim.discOuterR < ringBaseline.ringR * 0.8,
    `Expected 32-team filled disc (${sim.discOuterR.toFixed(1)}) far more compact than single ring (${ringBaseline.ringR.toFixed(1)})`,
  );

  // Zero node-to-node overlaps across all 234 nodes
  const all = Array.from(sim.bodies.values());
  let minGap = Infinity;
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i];
      const b = all[j];
      const gap = Math.hypot(b.x - a.x, b.y - a.y) - (a.r + b.r);
      if (gap < minGap) minGap = gap;
    }
  }
  assert.ok(minGap >= 14, `Expected all 234 live nodes cleanly separated (gap >= 14px), min gap was ${minGap.toFixed(1)}`);
});

test('resolveTeamHeaderPlacements avoids node icons and overlapping team headers cleanly', () => {
  const cam = { x: 480, y: 360, z: 0.75 };

  // 1. Direct top-slot obstruction by a neighboring node icon should shift header to a clear slot
  const blockedTop = resolveTeamHeaderPlacements(
    [{ teamId: 'alpha', cx: 0, cy: 180, hullR: 110, pillW: 132, pillH: 28, priority: 0 }],
    [
      { x: 0, y: 180, r: 22 }, // own lead at center
      { x: 0, y: 66, r: 26 }, // neighbor icon sitting right on alpha's top rim!
    ],
    cam,
  );
  assert.equal(blockedTop.length, 1);
  assert.notEqual(blockedTop[0].slot, 'top', 'Header should dodge the blocked top slot');
  assert.equal(blockedTop[0].overlapScore, 0, 'Header should find a completely collision-free slot');

  // 2. Two closely adjacent teams should avoid overlapping each other's headers and node icons
  const stacked = resolveTeamHeaderPlacements(
    [
      { teamId: 'upper', cx: 0, cy: -140, hullR: 110, pillW: 136, pillH: 28, priority: 0 },
      { teamId: 'lower', cx: 0, cy: 105, hullR: 110, pillW: 136, pillH: 28, priority: 1 },
    ],
    [
      { x: 0, y: -140, r: 22 },
      { x: 0, y: -32, r: 20 },
      { x: 0, y: 105, r: 22 },
      { x: 0, y: -2, r: 20 },
    ],
    cam,
  );
  assert.equal(stacked.length, 2);
  assert.equal(
    rectsOverlap(stacked[0].screenRect, stacked[1].screenRect),
    false,
    'Adjacent team headers must not overlap each other',
  );
  assert.equal(stacked[0].overlapScore, 0);
  assert.equal(stacked[1].overlapScore, 0);

  // 3. Stress check on a settled 32-team, 234-member swarm at zoomed-out overview scale
  const teamSizes = [
    18, 16, 14, 12, 11, 10, 10, 9,
    8, 8, 8, 7, 7, 7, 6, 6,
    6, 6, 5, 5, 5, 5, 5, 5,
    5, 4, 4, 4, 4, 4, 4, 5,
  ];
  const teams: NeuralTeamSpec[] = [];
  const nodes: NeuralNodeSpec[] = [
    makeActorNode({ id: 'coordinator', name: 'coordinator', tier: 'coordinator', runtime: 'gemini', parent: null, teamId: '' }),
  ];
  teamSizes.forEach((sz, t) => {
    const tid = `grp-${t}`;
    teams.push({
      id: tid,
      label: tid,
      description: tid,
      color: '#5ea2ff',
      runtimeMix: 'codex',
      leadName: `lead-${t}`,
      collapsed: false,
      targetedNow: false,
      pastCount: 0,
      memberCount: sz,
      workingCount: t < 6 ? 2 : 0,
      approvalCount: 0,
      errorCount: 0,
    });
    nodes.push(makeActorNode({ id: `lead-${t}`, tier: 'sub_orchestrator', parent: 'coordinator', teamId: tid }));
    for (let w = 1; w < sz; w++) {
      nodes.push(makeActorNode({ id: `w-${t}-${w}`, tier: 'worker', parent: `lead-${t}`, teamId: tid }));
    }
  });

  const sim = simulateNeuralGraph(
    {
      swarmId: 'header-stress',
      isLive: true,
      isScrubbing: false,
      mixedRuntime: false,
      showTasks: false,
      searchQuery: '',
      selectedNodeId: null,
      selectedEdgeKey: null,
      selectedLockName: null,
      selectedTaskId: null,
      teams,
      nodes,
      edges: [],
      tasks: [],
      locks: [],
    },
    64,
  );
  const allBodies = Array.from(sim.bodies.values());
  const headerInputs = teams.map((tm, idx) => {
    const ms = allBodies.filter((b) => b.teamId === tm.id);
    const cx = ms.reduce((s, b) => s + b.x, 0) / ms.length;
    const cy = ms.reduce((s, b) => s + b.y, 0) / ms.length;
    const hullR = Math.max(54, ...ms.map((b) => Math.hypot(b.x - cx, b.y - cy) + b.r + 30));
    return { teamId: tm.id, cx, cy, hullR, pillW: 120, pillH: 28.5, priority: idx };
  });

  const overviewCam = { x: 500, y: 400, z: 0.34 };
  const placements = resolveTeamHeaderPlacements(headerInputs, allBodies, overviewCam);
  assert.equal(placements.length, 32);

  let headerOverlaps = 0;
  for (let i = 0; i < placements.length; i++) {
    for (let j = i + 1; j < placements.length; j++) {
      if (rectsOverlap(placements[i].screenRect, placements[j].screenRect)) {
        headerOverlaps += 1;
      }
    }
  }
  assert.equal(headerOverlaps, 0, `Expected 0 overlapping team headers on 32-team disc, got ${headerOverlaps}`);

  const cleanHeaders = placements.filter((p) => p.overlapScore === 0).length;
  assert.ok(cleanHeaders >= 30, `Expected >= 30/32 completely icon-free team headers, got ${cleanHeaders}/32`);
});

test('shouldUseCompactTaskPill switches to compact pills at low zoom and expands on focus or zoom-in', () => {
  assert.equal(shouldUseCompactTaskPill(0.36, 8, false), true, 'Low zoom with many tasks should use compact pills');
  assert.equal(shouldUseCompactTaskPill(0.26, 2, false), true, 'Very low zoom should use compact pills even with few tasks');
  assert.equal(shouldUseCompactTaskPill(0.38, 2, false), false, 'Moderate low zoom with <= 3 tasks keeps full cards');
  assert.equal(shouldUseCompactTaskPill(0.26, 12, true), false, 'Focused/hovered/selected task always expands to full card');
  assert.equal(shouldUseCompactTaskPill(0.45, 12, false), false, 'Readable zoom >= 0.42 keeps full cards');
});

test('nodeRadiusFor and teamFootprintRadius render killed nodes compactly while keeping live agents dominant', () => {
  const killedIdleWorker = nodeRadiusFor({ kind: 'actor', tier: 'worker', steps: 0, posts: 0, exchanges: 0, killed: true });
  const killedBusyWorker = nodeRadiusFor({ kind: 'actor', tier: 'worker', steps: 45, posts: 12, exchanges: 30, killed: true });
  const liveIdleWorker = nodeRadiusFor({ kind: 'actor', tier: 'worker', steps: 0, posts: 0, exchanges: 0, killed: false, status: 'waiting' });
  const liveWorkingWorker = nodeRadiusFor({ kind: 'actor', tier: 'worker', steps: 0, posts: 0, exchanges: 0, killed: false, status: 'working' });
  const killedIdleLead = nodeRadiusFor({ kind: 'actor', tier: 'sub_orchestrator', steps: 0, posts: 0, exchanges: 0, killed: true });
  const killedBusyLead = nodeRadiusFor({ kind: 'actor', tier: 'sub_orchestrator', steps: 30, posts: 10, exchanges: 25, killed: true });
  const liveIdleLead = nodeRadiusFor({ kind: 'actor', tier: 'sub_orchestrator', steps: 0, posts: 0, exchanges: 0, killed: false });
  const liveWorkingLead = nodeRadiusFor({ kind: 'actor', tier: 'sub_orchestrator', steps: 15, posts: 8, exchanges: 20, killed: false, status: 'working' });

  assert.ok(killedIdleWorker >= 8.5 && killedIdleWorker <= 9.2, `Killed idle worker expected ~8.5px, got ${killedIdleWorker}`);
  assert.ok(killedBusyWorker > killedIdleWorker && killedBusyWorker <= 11.5, `Killed busy worker expected <=11.5px, got ${killedBusyWorker}`);
  assert.ok(liveIdleWorker >= 12 && liveIdleWorker > killedBusyWorker, 'Live worker should be visibly larger than killed worker');
  assert.ok(liveWorkingWorker > liveIdleWorker, 'Actively working worker should get a subtle live boost over waiting worker');

  assert.ok(killedIdleLead >= 14 && killedIdleLead <= 14.5, `Killed idle lead expected ~14px, got ${killedIdleLead}`);
  assert.ok(killedBusyLead > killedIdleLead && killedBusyLead <= 16.5, `Killed busy lead expected <=16.5px, got ${killedBusyLead}`);
  assert.ok(liveIdleLead >= 19.5 && liveIdleLead > killedBusyLead, 'Live sub-orchestrator should stay noticeably larger than killed lead');
  assert.ok(liveWorkingLead > liveIdleLead && liveWorkingLead <= 25);

  const live52Footprint = teamFootprintRadius(52, false, 0);
  const killed52Footprint = teamFootprintRadius(52, false, 50);
  assert.ok(
    killed52Footprint < live52Footprint * 0.72,
    `50-killed team footprint (${killed52Footprint.toFixed(1)}) should be far tighter than 52-live (${live52Footprint.toFixed(1)})`,
  );
});

test('computeOrganicTeamHull generates smooth closed padded convex hulls enclosing all members and hugs headers', () => {
  const pad = 20;
  const cases = [
    { name: 'single pebble', members: [{ x: 10, y: -5, r: 16 }] },
    { name: 'pair capsule', members: [{ x: -24, y: 0, r: 15 }, { x: 24, y: 8, r: 12 }] },
    { name: 'triad pod', members: [{ x: 0, y: -26, r: 20 }, { x: -30, y: 22, r: 14 }, { x: 32, y: 18, r: 10 }] },
    {
      name: 'asymmetric crescent (26 members)',
      members: [
        { x: 0, y: -32, r: 22 },
        ...Array.from({ length: 25 }, (_, i) => {
          const ang = -Math.PI * 0.1 + ((i - 12) / 12) * Math.PI * 0.65;
          const rad = 36 + (i % 4) * 26;
          return { x: Math.cos(ang) * rad, y: Math.sin(ang) * rad, r: 9.8 };
        }),
      ],
    },
  ];

  for (const tc of cases) {
    const hull = computeOrganicTeamHull(tc.members, pad, 1);
    assert.ok(hull.length >= 12, `${tc.name}: expected smooth hull with >=12 vertices, got ${hull.length}`);

    // Verify positive non-degenerate area & convexity (consistent turning direction)
    let area2 = 0;
    let negTurns = 0;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i];
      const b = hull[(i + 1) % hull.length];
      const c = hull[(i + 2) % hull.length];
      area2 += a.x * b.y - b.x * a.y;
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (cross < -1e-4) negTurns++;
    }
    assert.ok(Math.abs(area2) > 500, `${tc.name}: expected substantial closed area`);
    assert.equal(negTurns, 0, `${tc.name}: expected strictly convex smooth hull with 0 concave turns`);

    // Verify every member circle + padding (95% margin) lies strictly inside the closed hull
    for (const m of tc.members) {
      assert.equal(pointInPolygon(m.x, m.y, hull), true, `${tc.name}: member center must lie inside hull`);
      const checkR = m.r + pad * 0.95;
      for (let k = 0; k < 8; k++) {
        const ang = (k * Math.PI) / 4;
        const px = m.x + Math.cos(ang) * checkR;
        const py = m.y + Math.sin(ang) * checkR;
        assert.equal(
          pointInPolygon(px, py, hull),
          true,
          `${tc.name}: padded perimeter point (${px.toFixed(1)}, ${py.toFixed(1)}) must lie inside hull`,
        );
      }
    }

    // Verify hullBoundaryPoint + perimeter-hugging header placement
    const cx = tc.members.reduce((s, m) => s + m.x, 0) / tc.members.length;
    const cy = tc.members.reduce((s, m) => s + m.y, 0) / tc.members.length;
    const topEdge = hullBoundaryPoint(cx, cy, hull, -Math.PI / 2);
    assert.ok(topEdge.y < cy - 15, `${tc.name}: top boundary point should lie above centroid`);

    const placed = resolveTeamHeaderPlacements(
      [{ teamId: tc.name, cx, cy, hullR: 120, pillW: 110, pillH: 26, hullPolygon: hull }],
      tc.members,
      { x: 400, y: 300, z: 0.9 },
    );
    assert.equal(placed.length, 1);
    assert.equal(placed[0].overlapScore, 0, `${tc.name}: hull-hugging header should avoid all member icons`);
    assert.ok(
      Math.hypot(placed[0].x - topEdge.x, placed[0].y - topEdge.y) < 34,
      `${tc.name}: preferred top header should hug close to top organic hull perimeter`,
    );
  }
});

test('36-team 234-member skewed swarm packs into compact organic disc with 3-tier distance contrast and zero overlaps', () => {
  const teamSpecs = [
    { id: 'arch-unification', sz: 52, live: 2, working: 1 },
    { id: 'parallel-engine', sz: 49, live: 0, working: 0 },
    { id: 'ui-upgrade', sz: 12, live: 4, working: 2 },
    { id: 'graph-physics', sz: 9, live: 2, working: 1 },
    { id: 'sidecar-ux', sz: 8, live: 2, working: 1 },
    { id: 'center-ux', sz: 7, live: 2, working: 0 },
    { id: 'audit', sz: 6, live: 1, working: 0 },
    { id: 'compiler', sz: 7, live: 0, working: 0 },
    { id: 'runtime', sz: 6, live: 0, working: 0 },
    { id: 'storage', sz: 6, live: 0, working: 0 },
    { id: 'network', sz: 5, live: 0, working: 0 },
    { id: 'scheduler', sz: 5, live: 0, working: 0 },
    { id: 'telemetry', sz: 4, live: 0, working: 0 },
    { id: 'testing', sz: 4, live: 0, working: 0 },
    { id: 'docs', sz: 4, live: 0, working: 0 },
    { id: 'security', sz: 4, live: 0, working: 0 },
    { id: 'auth', sz: 3, live: 0, working: 0 },
    { id: 'billing', sz: 3, live: 0, working: 0 },
    { id: 'search', sz: 3, live: 0, working: 0 },
    { id: 'cache', sz: 3, live: 0, working: 0 },
    { id: 'queue', sz: 3, live: 0, working: 0 },
    { id: 'metrics', sz: 3, live: 0, working: 0 },
    { id: 'alerts', sz: 2, live: 0, working: 0 },
    { id: 'deploy', sz: 2, live: 0, working: 0 },
    { id: 'infra', sz: 2, live: 0, working: 0 },
    { id: 'ci', sz: 2, live: 0, working: 0 },
    { id: 'lint', sz: 2, live: 0, working: 0 },
    { id: 'perf', sz: 2, live: 0, working: 0 },
    { id: 'bench', sz: 2, live: 0, working: 0 },
    { id: 'sdk', sz: 2, live: 0, working: 0 },
    { id: 'cli', sz: 2, live: 0, working: 0 },
    { id: 'web', sz: 2, live: 0, working: 0 },
    { id: 'mobile', sz: 2, live: 0, working: 0 },
    { id: 'desktop', sz: 2, live: 0, working: 0 },
    { id: 'plugins', sz: 2, live: 0, working: 0 },
    { id: 'misc', sz: 1, live: 0, working: 0 },
  ];

  const teams: NeuralTeamSpec[] = teamSpecs.map((ts) => ({
    id: ts.id,
    label: ts.id,
    description: ts.id,
    color: '#5ea2ff',
    runtimeMix: 'mixed',
    leadName: ts.sz > 1 ? `lead-${ts.id}` : null,
    collapsed: false,
    targetedNow: false,
    pastCount: ts.sz - ts.live,
    memberCount: ts.sz,
    workingCount: ts.working,
    approvalCount: 0,
    errorCount: 0,
  }));

  const nodes: NeuralNodeSpec[] = [
    makeActorNode({ id: 'coordinator', name: 'coordinator', tier: 'coordinator', runtime: 'gemini', parent: null, teamId: '' }),
  ];
  const edges: NeuralEdgeSpec[] = [];

  for (const ts of teamSpecs) {
    for (let i = 0; i < ts.sz; i++) {
      const isLead = i === 0 && ts.sz > 1;
      const isLive = i < ts.live;
      const isWorking = i < ts.working;
      const id = isLead ? `lead-${ts.id}` : `w-${ts.id}-${i}`;
      nodes.push(
        makeActorNode({
          id,
          tier: isLead ? 'sub_orchestrator' : 'worker',
          parent: isLead ? 'coordinator' : ts.sz > 1 ? `lead-${ts.id}` : 'coordinator',
          teamId: ts.id,
          killed: !isLive,
          status: !isLive ? 'killed' : isWorking ? 'working' : 'waiting',
          steps: isLive ? 18 : 5,
          posts: isLive ? 7 : 2,
          exchanges: isLive ? 12 : 2,
        }),
      );
    }
    if (ts.sz >= 4) {
      for (let i = 1; i + 1 < Math.min(ts.sz, 20); i += 3) {
        edges.push(makeEdge(`w-${ts.id}-${i}`, `w-${ts.id}-${i + 1}`, 8));
      }
    }
  }
  // Real cross-team cooperation bridges
  edges.push(makeEdge('w-ui-upgrade-1', 'w-graph-physics-1', 12));
  edges.push(makeEdge('w-sidecar-ux-1', 'w-center-ux-1', 16));
  edges.push(makeEdge('w-graph-physics-1', 'w-sidecar-ux-1', 7));
  edges.push(makeEdge('w-arch-unification-1', 'w-parallel-engine-1', 9));
  edges.push(makeEdge('w-ui-upgrade-2', 'w-audit-1', 5));
  edges.push(makeEdge('w-compiler-1', 'w-runtime-1', 6));

  assert.equal(teams.length, 36);
  assert.equal(nodes.length, 234);

  const sim = simulateNeuralGraph(
    {
      swarmId: 'skewed-36-234',
      isLive: true,
      isScrubbing: false,
      mixedRuntime: true,
      showTasks: false,
      searchQuery: '',
      selectedNodeId: null,
      selectedEdgeKey: null,
      selectedLockName: null,
      selectedTaskId: null,
      teams,
      nodes,
      edges,
      tasks: [],
      locks: [],
    },
    72,
  );

  assert.equal(sim.bodies.size, 234);
  assert.ok(sim.discOuterR < 860, `Expected compact skewed 36-team discOuterR < 860px, got ${sim.discOuterR.toFixed(1)}`);
  assert.ok(sim.liveOuterR < 860, `Expected compact settled liveOuterR < 860px, got ${sim.liveOuterR.toFixed(1)}`);

  const stats = analyzeDistanceTiers(sim.bodies.values(), edges);
  assert.ok(stats.minClearanceAll >= 7.5, `Expected zero overlapping circles across 234 nodes, minClearance=${stats.minClearanceAll.toFixed(1)}`);
  assert.ok(stats.talkingSameTeamMedianDist !== null && stats.nonTalkingSameTeamNearestDist !== null && stats.crossTeamNearestDist !== null);
  assert.ok(
    stats.talkingSameTeamMedianDist < stats.nonTalkingSameTeamNearestDist,
    `Tier 1 talking (${stats.talkingSameTeamMedianDist.toFixed(1)}) must be tighter than Tier 2 non-talking (${stats.nonTalkingSameTeamNearestDist.toFixed(1)})`,
  );
  assert.ok(
    stats.nonTalkingSameTeamNearestDist < stats.crossTeamNearestDist,
    `Tier 2 intra-team (${stats.nonTalkingSameTeamNearestDist.toFixed(1)}) must be tighter than Tier 3 cross-team (${stats.crossTeamNearestDist.toFixed(1)})`,
  );
  assert.ok(
    (stats.interToIntraDistRatio ?? 0) >= 1.8,
    `Expected interTeam / intraTeam distance ratio >= 1.8x, got ${stats.interToIntraDistRatio?.toFixed(2)}x`,
  );

  // Active core teams sit closer to @coordinator than quiet historical teams
  const activeCoreIds = ['ui-upgrade', 'graph-physics', 'sidecar-ux', 'center-ux', 'audit'];
  const quietIds = ['compiler', 'runtime', 'storage', 'network', 'scheduler', 'telemetry', 'testing', 'docs'];
  const avgDist = (ids: string[]) =>
    ids.reduce((s, id) => {
      const pt = sim.teamAnchors.get(id)!;
      return s + Math.hypot(pt.x, pt.y);
    }, 0) / ids.length;
  assert.ok(
    avgDist(activeCoreIds) < avgDist(quietIds),
    `Active teams (${avgDist(activeCoreIds).toFixed(1)}) should sit closer to @coordinator than quiet historical teams (${avgDist(quietIds).toFixed(1)})`,
  );

  // Inside #arch-unification (2 live + 50 killed), live members sit on the inward front vs killed crescent behind
  const archBodies = Array.from(sim.bodies.values()).filter((b) => b.teamId === 'arch-unification');
  const liveAvgR = archBodies.filter((b) => !b.killed).reduce((s, b) => s + Math.hypot(b.x, b.y), 0) / 2;
  const killedAvgR = archBodies.filter((b) => b.killed).reduce((s, b) => s + Math.hypot(b.x, b.y), 0) / 50;
  assert.ok(
    liveAvgR < killedAvgR,
    `Expected live members of #arch-unification closer inward (${liveAvgR.toFixed(1)}) than killed crescent (${killedAvgR.toFixed(1)})`,
  );

  // Organic hulls enclose 100% of team members and perimeter-hugging headers avoid collisions
  const allBodies = Array.from(sim.bodies.values());
  const headerInputs = teamSpecs.map((ts, idx) => {
    const ms = allBodies.filter((b) => b.teamId === ts.id);
    const hull = computeOrganicTeamHull(ms, ms.every((m) => m.killed) ? 17 : 19, 1);
    for (const m of ms) {
      assert.equal(pointInPolygon(m.x, m.y, hull), true, `Member ${m.id} must lie inside #${ts.id} organic hull`);
    }
    const cx = ms.reduce((s, b) => s + b.x, 0) / ms.length;
    const cy = ms.reduce((s, b) => s + b.y, 0) / ms.length;
    const hullR = Math.max(46, ...ms.map((b) => Math.hypot(b.x - cx, b.y - cy) + b.r + 19));
    return { teamId: ts.id, cx, cy, hullR, pillW: 112, pillH: 26, priority: idx, hullPolygon: hull };
  });

  const placements = resolveTeamHeaderPlacements(headerInputs, allBodies, { x: 640, y: 460, z: 0.44 });
  assert.equal(placements.length, 36);
  let headerOverlaps = 0;
  for (let i = 0; i < placements.length; i++) {
    for (let j = i + 1; j < placements.length; j++) {
      if (rectsOverlap(placements[i].screenRect, placements[j].screenRect)) headerOverlaps++;
    }
  }
  assert.equal(headerOverlaps, 0, `Expected 0 overlapping team headers on 36-team disc, got ${headerOverlaps}`);
});

test('all-live multi-team swarm enforces clear 3-tier distance separation (talking < teammates < cross-team >= 1.8x)', () => {
  const teams: NeuralTeamSpec[] = [];
  const nodes: NeuralNodeSpec[] = [
    makeActorNode({ id: 'coordinator', name: 'coordinator', tier: 'coordinator', runtime: 'gemini', parent: null, teamId: '' }),
  ];
  const edges: NeuralEdgeSpec[] = [];

  for (let t = 0; t < 8; t++) {
    const tid = `live-${t}`;
    teams.push({
      id: tid,
      label: tid,
      description: tid,
      color: '#5ea2ff',
      runtimeMix: 'codex',
      leadName: `lead-${t}`,
      collapsed: false,
      targetedNow: false,
      pastCount: 0,
      memberCount: 8,
      workingCount: 2,
      approvalCount: 0,
      errorCount: 0,
    });
    nodes.push(makeActorNode({ id: `lead-${t}`, tier: 'sub_orchestrator', parent: 'coordinator', teamId: tid, status: 'working' }));
    for (let w = 1; w < 8; w++) {
      nodes.push(makeActorNode({ id: `w-${t}-${w}`, tier: 'worker', parent: `lead-${t}`, teamId: tid, status: w === 1 ? 'working' : 'waiting' }));
    }
    edges.push(makeEdge(`w-${t}-1`, `w-${t}-2`, 10));
    edges.push(makeEdge(`w-${t}-3`, `w-${t}-4`, 6));
  }
  edges.push(makeEdge('w-0-5', 'w-1-5', 10));

  const sim = simulateNeuralGraph(
    {
      swarmId: 'all-live-3tier',
      isLive: true,
      isScrubbing: false,
      mixedRuntime: false,
      showTasks: false,
      searchQuery: '',
      selectedNodeId: null,
      selectedEdgeKey: null,
      selectedLockName: null,
      selectedTaskId: null,
      teams,
      nodes,
      edges,
      tasks: [],
      locks: [],
    },
    72,
  );

  const stats = analyzeDistanceTiers(sim.bodies.values(), edges);
  assert.ok(stats.minClearanceAll >= 12, `Expected zero overlaps across all-live swarm, minClearance=${stats.minClearanceAll.toFixed(1)}`);
  assert.ok(stats.talkingSameTeamMedianDist !== null && stats.nonTalkingSameTeamNearestDist !== null && stats.crossTeamNearestDist !== null);
  assert.ok(
    stats.talkingSameTeamMedianDist < stats.nonTalkingSameTeamNearestDist,
    `Talking live pairs (${stats.talkingSameTeamMedianDist.toFixed(1)}) must be closer than non-talking live teammates (${stats.nonTalkingSameTeamNearestDist.toFixed(1)})`,
  );
  assert.ok(
    (stats.interToIntraDistRatio ?? 0) >= 1.8,
    `Expected all-live inter/intra distance ratio >= 1.8x, got ${stats.interToIntraDistRatio?.toFixed(2)}x`,
  );
  assert.ok(
    (stats.interToIntraGapRatio ?? 0) >= 2.2,
    `Expected all-live inter/intra gap ratio >= 2.2x, got ${stats.interToIntraGapRatio?.toFixed(2)}x`,
  );
});

test('computeTeamMemberOffsets handles teams where every member has external preferences (zero internal nodes)', () => {
  const members = [
    { id: 'adv-1', r: 16, isLead: true, activity: 10, killed: false, active: true, preferredAngle: 0.4 },
    { id: 'adv-2', r: 14, isLead: false, activity: 8, killed: false, active: true, preferredAngle: 1.2 },
    { id: 'adv-3', r: 14, isLead: false, activity: 6, killed: false, active: true, preferredAngle: -0.9 },
  ];
  const offsets = computeTeamMemberOffsets(members, { baseAngle: 0.2 });
  assert.equal(offsets.size, 3);
  for (const m of members) {
    const pt = offsets.get(m.id);
    assert.ok(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y), `Expected finite offset for ${m.id}`);
  }
});
