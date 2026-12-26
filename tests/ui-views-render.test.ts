import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInitialPortfolioState,
  renderPortfolioTabHtml,
  type PortfolioViewState,
  type VerifiedBillingSnapshot,
} from '../src/ui/portfolio-view.js';
import {
  clonePolicy,
  createInitialSettingsState,
  renderSettingsTabHtml,
  type PolicyApiResponse,
  type SettingsViewState,
} from '../src/ui/settings-view.js';
import { renderManualTabHtml } from '../src/ui/manual-view.js';
import {
  cloneComputeConfig,
  createInitialResourcesState,
  renderResourcesTabHtml,
  type ResourcesViewState,
} from '../src/ui/resources-view.js';
import { DEFAULT_QUOTA_POLICY } from '../src/server/quota-policy.js';
import {
  DEFAULT_COMPUTE_CONFIG,
  type ComputeSnapshot,
} from '../src/server/compute-store.js';
import type {
  PortfolioFrontManifest,
  PortfolioManifest,
  PortfolioSyncResult,
  SharedComputePolicy,
} from '../src/server/portfolio-sync.js';

const XSS_SCRIPT = '<script>alert(1)</script>';
const XSS_ATTR = '" onmouseover="alert(2)';

function assertNoRawXss(html: string): void {
  assert.equal(html.includes('<script>'), false, 'HTML must not contain raw <script> tag');
  assert.equal(/<script\b/i.test(html), false, 'HTML must not contain any unescaped <script tag');
  assert.equal(html.includes('" onmouseover="'), false, 'HTML must not contain raw attribute-breaking onmouseover');
}

function makeFront(
  overrides: Partial<PortfolioFrontManifest> & Pick<PortfolioFrontManifest, 'id' | 'name'>,
): PortfolioFrontManifest {
  return {
    rank: 1,
    absorption_order: 1,
    category: 'Producto',
    status: 'ready_to_absorb',
    migration_label: 'Listo para absorber ya',
    primary_repo: '/home/agsos/repos/kernel',
    owned_scope: ['productos/example/**'],
    auxiliary_paths: [],
    external_inflight: {
      t3_claude_sessions: 0,
      codex_desktop_threads: 0,
    },
    worktree_audit: {
      source: '~/.t3/worktrees/example',
      total: 1,
      dirty: 0,
      ahead_unmerged: 0,
      highlights: ['Todo limpio.'],
    },
    recommended_swarm: {
      lead: 'gemini-4-neon (medium)',
      builders: ['claude-opus-5-6 (medium)'],
      qa_cross_family: 'gpt-6.3-astra (high)',
      cheap_discovery: 'claude-haiku-5-5 (low)',
    },
    next_action: 'Continuar con el siguiente hito.',
    kickoff_prompt: 'Iniciá un swarm de prueba.',
    ...overrides,
  };
}

function makePortfolioResult(opts?: {
  fronts?: PortfolioFrontManifest[];
  billing?: VerifiedBillingSnapshot | null;
  includePolicy?: boolean;
}): PortfolioSyncResult {
  const fronts = opts?.fronts ?? [
    makeFront({
      id: 'bay9',
      name: 'bay9',
      absorption_order: 1,
      status: 'absorbed',
      migration_label: 'Absorbido en Command Center',
      primary_repo: '/home/agsos/repos/kernel',
    }),
    makeFront({
      id: 'investigaciones',
      name: 'Investigaciones R&D',
      absorption_order: 2,
      status: 'ready_to_absorb',
      primary_repo: '/home/agsos/.gemini/antigravity/scratch/aethelion-research-v2',
    }),
    makeFront({
      id: 'fabricas-kernel',
      name: 'Fábricas + Kernel',
      absorption_order: 3,
      status: 'triage_worktrees',
      worktree_audit: {
        source: '~/.t3/worktrees/kernel',
        total: 12,
        dirty: 2,
        ahead_unmerged: 4,
        highlights: ['DIRTY (2): wt-a, wt-b'],
      },
    }),
    makeFront({
      id: 'brielu',
      name: 'brielu',
      absorption_order: 4,
      status: 'coexist_inflight',
      external_inflight: {
        t3_claude_sessions: 3,
        codex_desktop_threads: 0,
        active_details: ['brielu/t3-session-1 (claude-opus-5-6)'],
      },
    }),
    makeFront({
      id: 'mmorpg-assets-3d',
      name: 'MMORPG (Aethelion) + Assets 3D',
      absorption_order: 5,
      status: 'coexist_smart',
      primary_repo: '/home/agsos/.gemini/antigravity/scratch/aethelion-hq',
      compute_offload: '6 vCPU GCP CPU (pin 10-15) + turno exclusivo GPU L4',
      external_inflight: {
        t3_claude_sessions: 0,
        codex_desktop_threads: 2,
      },
    }),
  ];

  const sharedPolicy: (SharedComputePolicy & { verified_billing_snapshot?: VerifiedBillingSnapshot | null }) | undefined =
    opts?.includePolicy === false
      ? undefined
      : {
          title: 'Coordinación de cómputo y créditos compartidos',
          cpu_vm_total_vcpu: 16,
          cpu_split: { brielu: 10, aethelion: 6 },
          gpu_reserved_vcpu: 16,
          gpu_plan: 'Prueba inicial de 2 horas con GPU L4 para Aethelion.',
          monthly_budget_cap_usd: 200,
          funding_rule: 'Exclusivamente con créditos promocionales.',
          safety_rule: 'Preservar resultados antes de cambiar de máquina.',
          ...(opts?.billing !== undefined
            ? { verified_billing_snapshot: opts.billing }
            : {
                verified_billing_snapshot: {
                  observed_at: '2026-12-26',
                  credits_remaining_usd: 253.24,
                  credits_expire_date: '2027-03-11',
                  compute_engine_net_usd: 0,
                  uncovered_spend_usd: 6.06,
                  uncovered_source: 'Gemini API (no Compute Engine)',
                  pending_checks: [
                    'Modalidad exacta de la próxima VM GPU L4 (Spot vs On-Demand)',
                    'Cobertura promocional de network egress (--traer)',
                  ],
                },
              }),
        };

  const manifest: PortfolioManifest = {
    schema_version: '1.0.0',
    updated_at: '2026-12-26T20:00:00.000Z',
    owner: 'agsosa',
    live_quota_snapshot: {
      claude: { window: '7d', remaining_pct: 55, resets_in: '5d', band: 'NORMAL_OPTIMIZED' },
      gemini: { window: '7d', remaining_pct: 22, five_hour_remaining_pct: 69, resets_in: '30m', band: 'PRE_RESET_SURGE' },
      codex: { window: '7d', remaining_pct: 14, resets_in: '6d', band: 'CRITICAL_SURVIVAL_MODE' },
    },
    guardrails: {
      ...(sharedPolicy ? { shared_compute_policy: sharedPolicy } : {}),
      separate_work_context: {
        name: 'Fravega (Laburo)',
        paths: ['/home/agsos/hubs/fravega'],
        rule: 'Mantener 100% separado.',
      },
    },
    fronts,
  };

  return {
    available: true,
    hqDir: '/home/agsos/.gemini/antigravity/scratch/portfolio-hq',
    manifestPath: '/home/agsos/.gemini/antigravity/scratch/portfolio-hq/PORTFOLIO_MANIFEST.json',
    scannedAt: '2026-12-26T20:00:00.000Z',
    refreshed: false,
    manifest,
  };
}

function makePolicyResponse(): PolicyApiResponse {
  return {
    policy: clonePolicy(DEFAULT_QUOTA_POLICY),
    defaults: clonePolicy(DEFAULT_QUOTA_POLICY),
    filePath: '/home/agsos/.gemini/agy-codex-swarms/policy.json',
    availableModels: {
      claude: [
        { id: 'claude-opus-5-6', displayName: 'Claude Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'claude-sonnet-5-6', displayName: 'Claude Sonnet 5.6', efforts: ['low', 'medium', 'high'] },
      ],
      codex: [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'] }],
      gemini: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-helium', displayName: 'Gemini Helium', efforts: ['low', 'medium', 'high'] },
      ],
    },
  };
}

function makeComputeSnapshot(): ComputeSnapshot {
  const cfg = cloneComputeConfig(DEFAULT_COMPUTE_CONFIG);
  return {
    config: cfg,
    defaults: cloneComputeConfig(DEFAULT_COMPUTE_CONFIG),
    filePath: '/home/agsos/.gemini/agy-codex-swarms/compute.json',
    leasesPath: '/home/agsos/.gemini/agy-codex-swarms/leases.json',
    capturedAt: '2026-12-26T20:10:00.000Z',
    localPc: {
      cpuCount: 16,
      load1m: 1.4,
      load5m: 1.2,
      load15m: 0.9,
      memTotalGb: 32,
      memAvailableGb: 18.5,
      memUsedGb: 13.5,
      memUsedPct: 42,
      swapTotalGb: 8,
      swapUsedGb: 0.4,
      swapUsedPct: 5,
      diskTotalGb: 1000,
      diskFreeGb: 460,
      diskUsedPct: 54,
      gpu: {
        name: 'NVIDIA GeForce GTX 1060 6GB',
        memoryTotalMb: 6144,
        memoryUsedMb: 812,
        utilizationPct: 12,
      },
      pressure: 'healthy',
      pressureReasons: [],
    },
    cloud: {
      gcpCpu: {
        name: 'vm-cpu-16',
        kind: 'cpu',
        status: 'up',
        rawState: 'RUNNING (uptime 42m)',
        vcpu: 16,
        zone: 'us-central1-a',
        rateUsdPerHour: 0.64,
        activeRequesters: ['brielu', 'bay9'],
        stateAgeSec: 12,
      },
      gcpGpu: {
        name: 'vm-gpu-l4',
        kind: 'gpu',
        status: 'none',
        rawState: 'TERMINATED',
        vcpu: 8,
        zone: 'us-central1-a',
        rateUsdPerHour: 0.85,
        activeRequesters: [],
        stateAgeSec: 15,
      },
      vps: {
        name: 'carbon-vps',
        paused: false,
        pauseReason: null,
        vcpu: 4,
        ramGb: 8,
      },
      monthlySpendUsd: 42.5,
      cumulativeSpendUsd: 46.76,
      monthlyMonthKey: '2026-12',
      spendByRequester: { brielu: 28.4, 'mmorpg-assets-3d': 14.1 },
      externalQueues: {
        brieluCloudClosed: false,
        brieluQueueCount: 1,
        a3dQueueCount: 0,
      },
    },
    budgetGuard: {
      monthlySpendUsd: 42.5,
      monthlyCapUsd: 200,
      monthlyHardStopUsd: 190,
      cumulativeSpendUsd: 46.76,
      promoEnabled: true,
      estimatedCreditsRemainingUsd: 253.24,
      safeCreditsSpendableNowUsd: 238.24,
      effectiveMonthlyHardStopUsd: 190,
      expiresAt: '2027-03-11',
      expired: false,
      blocked: false,
      blockReason: null,
    },
    analytics: {
      last24hUsd: 4.2,
      last7dUsd: 28.0,
      avgDailyUsd7d: 4.0,
      activeHourlyBurnUsd: 0.64,
      projectedMonthEndUsd: 62.5,
      daysUntilPromoExpiry: 75,
      safeDailyBudgetUsd: 3.18,
      estimatedRunwayDays: 59.6,
    },
    leases: [
      {
        id: 'lease-1',
        pool: 'gcp-cpu',
        pinGroup: '10-15',
        project: 'bay9',
        holder: 'ui-cockpit',
        tool: 'antigravity',
        pid: 12345,
        command: 'dotnet test',
        acquiredAt: '2026-12-26T20:05:00.000Z',
        expiresAt: '2026-12-26T20:35:00.000Z',
      },
    ],
    waiters: [
      {
        id: 'wait-1',
        pool: 'gcp-cpu',
        pinGroup: '0-9',
        project: 'brielu',
        holder: 't3-director',
        tool: 't3',
        pid: 22222,
        command: 'npm test',
        queuedAt: '2026-12-26T20:08:00.000Z',
        expiresAt: '2026-12-26T20:28:00.000Z',
      },
    ],
    poolStatus: {
      'local-build': { used: 0, capacity: 2, queued: 0, holders: [] },
      'local-browser': { used: 0, capacity: 1, queued: 0, holders: [] },
      'local-gpu': { used: 0, capacity: 1, queued: 0, holders: [] },
      'gcp-cpu': { used: 1, capacity: 4, queued: 1, holders: ['bay9:ui-cockpit'] },
      'gcp-gpu': { used: 0, capacity: 1, queued: 0, holders: [] },
      vps: { used: 0, capacity: 2, queued: 0, holders: [] },
    },
    gcpCpuPins: {
      '0-9': { used: 0, capacity: 2, queued: 1, holders: [] },
      '10-15': { used: 1, capacity: 2, queued: 0, holders: ['bay9:ui-cockpit'] },
    },
  };
}

// ============================================================================
// 1. Portfolio View Tests
// ============================================================================

test('renderPortfolioTabHtml handles loading, error, and empty manifest states', () => {
  const loadingState: PortfolioViewState = { ...createInitialPortfolioState(), loading: true };
  const loadingHtml = renderPortfolioTabHtml(loadingState);
  assert.match(loadingHtml, /Cargando Portfolio HQ/);

  const errState: PortfolioViewState = {
    ...createInitialPortfolioState(),
    error: 'ENOENT: manifest unavailable',
  };
  const errHtml = renderPortfolioTabHtml(errState);
  assert.match(errHtml, /No se pudo cargar Portfolio HQ/);
  assert.match(errHtml, /ENOENT: manifest unavailable/);
  assert.match(errHtml, /data-portfolio-refresh="1"/);

  const emptyState: PortfolioViewState = {
    ...createInitialPortfolioState(),
    data: {
      available: false,
      hqDir: '/tmp/custom-hq',
      manifestPath: '/tmp/custom-hq/PORTFOLIO_MANIFEST.json',
      scannedAt: '2026-12-26T20:00:00.000Z',
      refreshed: false,
      manifest: null,
    },
  };
  const emptyHtml = renderPortfolioTabHtml(emptyState);
  assert.match(emptyHtml, /Sin manifiesto de Portfolio HQ todavía/);
  assert.match(emptyHtml, /\/tmp\/custom-hq/);
  assert.match(emptyHtml, /data-portfolio-refresh="1"/);
});

test('renderPortfolioTabHtml renders verified_billing_snapshot, absorbed filter, and tailored cc-run commands', () => {
  const data = makePortfolioResult();
  const state: PortfolioViewState = {
    ...createInitialPortfolioState(),
    data,
    selectedId: 'bay9',
  };
  const html = renderPortfolioTabHtml(state);

  // Verified billing snapshot details
  assert.match(html, /Snapshot de Billing verificado/);
  assert.match(html, /verificado 2026-12-26/);
  assert.match(html, /Créditos restantes: USD 253\.24/);
  assert.match(html, /Vence: 2027-03-11/);
  assert.match(html, /Compute Engine neto: USD 0\.00/);
  assert.match(html, /USD 6\.06/);
  assert.match(html, /Gemini API \(no Compute Engine\)/);
  assert.match(html, /Modalidad exacta de la próxima VM GPU L4/);
  assert.match(html, /Cobertura promocional de network egress \(--traer\)/);

  // Required data-* hooks
  assert.match(html, /data-portfolio-refresh="1"/);
  assert.match(html, /data-portfolio-filter="absorbed"/);
  assert.match(html, /data-portfolio-select="bay9"/);
  assert.match(html, /data-copy-text="/);

  // Tailored cc-run block for bay9 (no L4 --traer variant)
  assert.match(html, /cc-run bay9 heavy-cpu --repo \/home\/agsos\/repos\/kernel -- &lt;cmd&gt;/);
  assert.equal(html.includes('heavy-gpu --traer'), false);

  // Selecting mmorpg-assets-3d includes the L4 --traer variant
  const a3dHtml = renderPortfolioTabHtml({ ...state, selectedId: 'mmorpg-assets-3d' });
  assert.match(
    a3dHtml,
    /cc-run mmorpg-assets-3d heavy-cpu --repo \/home\/agsos\/\.gemini\/antigravity\/scratch\/aethelion-hq -- &lt;cmd&gt;/,
  );
  assert.match(
    a3dHtml,
    /cc-run mmorpg-assets-3d heavy-gpu --traer out\/renders --repo \/home\/agsos\/\.gemini\/antigravity\/scratch\/aethelion-hq -- &lt;cmd&gt;/,
  );
  assert.match(a3dHtml, /data-copy-text="cc-run mmorpg-assets-3d heavy-gpu --traer out\/renders/);

  // Filtering by 'absorbed' only renders absorbed front cards in the list
  const absorbedHtml = renderPortfolioTabHtml({ ...state, filter: 'absorbed', selectedId: 'bay9' });
  assert.match(absorbedHtml, /class="filter-pill active" data-portfolio-filter="absorbed"/);
  assert.match(absorbedHtml, /data-portfolio-select="bay9"/);
  assert.equal(absorbedHtml.includes('data-portfolio-select="brielu"'), false);

  // Manifest without verified_billing_snapshot renders cleanly without billing panel
  const noBillingHtml = renderPortfolioTabHtml({
    ...createInitialPortfolioState(),
    data: makePortfolioResult({ billing: null }),
  });
  assert.equal(noBillingHtml.includes('Snapshot de Billing verificado'), false);
  assert.match(noBillingHtml, /Coordinación de cómputo y créditos compartidos/);

  // Empty fronts list renders gracefully
  const emptyFrontsHtml = renderPortfolioTabHtml({
    ...createInitialPortfolioState(),
    data: makePortfolioResult({ fronts: [] }),
  });
  assert.match(emptyFrontsHtml, /Sin frentes en este filtro/);
  assert.match(emptyFrontsHtml, /Seleccioná un frente de la lista/);
});

test('renderPortfolioTabHtml escapes XSS payloads in manifest, billing snapshot, and error fields', () => {
  const maliciousFront = makeFront({
    id: `front-${XSS_SCRIPT}${XSS_ATTR}`,
    name: `Name ${XSS_SCRIPT} ${XSS_ATTR}`,
    category: `Cat ${XSS_SCRIPT}`,
    migration_label: `Label ${XSS_ATTR}`,
    primary_repo: `/repos/${XSS_SCRIPT}/${XSS_ATTR}`,
    owned_scope: [`scope/${XSS_SCRIPT}`],
    auxiliary_paths: [`/aux/${XSS_ATTR}`],
    compute_offload: `Offload ${XSS_SCRIPT}`,
    external_inflight: {
      t3_claude_sessions: 1,
      codex_desktop_threads: 0,
      active_details: [`sess/${XSS_SCRIPT}${XSS_ATTR}`],
    },
    worktree_audit: {
      source: `src/${XSS_SCRIPT}`,
      total: 1,
      dirty: 1,
      ahead_unmerged: 0,
      highlights: [`hi ${XSS_SCRIPT} ${XSS_ATTR}`],
    },
    recommended_swarm: {
      lead: `lead ${XSS_SCRIPT}`,
      builders: [`builder ${XSS_ATTR}`],
      qa_cross_family: `qa ${XSS_SCRIPT}`,
      cheap_discovery: `cheap ${XSS_ATTR}`,
    },
    next_action: `next ${XSS_SCRIPT}`,
    kickoff_prompt: `prompt ${XSS_SCRIPT} ${XSS_ATTR}`,
  });

  const data = makePortfolioResult({
    fronts: [maliciousFront],
    billing: {
      observed_at: `2026-12-26 ${XSS_SCRIPT}`,
      credits_remaining_usd: 100,
      credits_expire_date: `2027-03-11${XSS_ATTR}`,
      compute_engine_net_usd: 0,
      uncovered_spend_usd: 5,
      uncovered_source: `Gemini ${XSS_SCRIPT} ${XSS_ATTR}`,
      pending_checks: [`Check ${XSS_SCRIPT}`, `Check ${XSS_ATTR}`],
    },
  });

  const html = renderPortfolioTabHtml({
    ...createInitialPortfolioState(),
    data,
    error: `Banner error ${XSS_SCRIPT} ${XSS_ATTR}`,
    selectedId: maliciousFront.id,
  });

  assertNoRawXss(html);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&quot; onmouseover=&quot;alert\(2\)/);
});

// ============================================================================
// 2. Settings View Tests
// ============================================================================

test('renderSettingsTabHtml handles loading, error, normal, surge badge, and inverted threshold alert states', () => {
  const loadingHtml = renderSettingsTabHtml({ ...createInitialSettingsState(), loading: true });
  assert.match(loadingHtml, /Cargando configuración de políticas/);

  const errHtml = renderSettingsTabHtml({ ...createInitialSettingsState(), error: 'Timeout ui_policy' });
  assert.match(errHtml, /No se pudo cargar Settings/);
  assert.match(errHtml, /Timeout ui_policy/);
  assert.match(errHtml, /data-settings-reload="1"/);

  const api = makePolicyResponse();
  const normalState: SettingsViewState = {
    ...createInitialSettingsState(),
    data: api,
    draft: clonePolicy(api.policy),
    dirty: true,
  };
  const normalHtml = renderSettingsTabHtml(normalState);

  // Expected hooks
  assert.match(normalHtml, /data-set-field="defaultBudgetGuard"/);
  assert.match(normalHtml, /data-set-field="normalModels\.claude\.builder\.model"/);
  assert.match(normalHtml, /data-set-num="bands\.conservationThresholdPct"/);
  assert.match(normalHtml, /data-set-num="bands\.criticalThresholdPct"/);
  assert.match(normalHtml, /data-settings-save="1"/);
  assert.match(normalHtml, /data-settings-reset="1"/);
  assert.match(normalHtml, /data-settings-discard="1"/);
  assert.match(normalHtml, /data-settings-move-rt="claude"/);

  // Live PRE_RESET_SURGE summary badge & runtime health cheat-sheet note
  assert.match(normalHtml, /Ventana surge: &lt;= 45 min · &gt;= 12% libre/);
  assert.match(normalHtml, /Guía rápida de salud:/);
  assert.equal(normalHtml.includes('role="alert"'), false, 'No validation alert when critical < conservation');

  // Custom surge values propagate live
  const customDraft = clonePolicy(api.policy);
  customDraft.bands.preResetWindowMins = 60;
  customDraft.bands.preResetMinRemainingPct = 18;
  const customHtml = renderSettingsTabHtml({ ...normalState, draft: customDraft });
  assert.match(customHtml, /Ventana surge: &lt;= 60 min · &gt;= 18% libre/);

  // Equal thresholds trigger inline validation alert
  const equalDraft = clonePolicy(api.policy);
  equalDraft.bands.conservationThresholdPct = 35;
  equalDraft.bands.criticalThresholdPct = 35;
  const equalHtml = renderSettingsTabHtml({ ...normalState, draft: equalDraft });
  assert.match(equalHtml, /role="alert"/);
  assert.match(equalHtml, /critical &lt; conservation/);
  assert.match(equalHtml, /34%/);

  // Inverted thresholds (critical > conservation) also trigger alert
  const invertedDraft = clonePolicy(api.policy);
  invertedDraft.bands.conservationThresholdPct = 30;
  invertedDraft.bands.criticalThresholdPct = 50;
  const invertedHtml = renderSettingsTabHtml({ ...normalState, draft: invertedDraft });
  assert.match(invertedHtml, /role="alert"/);
  assert.match(invertedHtml, /CRITICAL \(50%\)/);
  assert.match(invertedHtml, /CONSERVATION \(30%\)/);
  assert.match(invertedHtml, /29%/);
});

test('renderSettingsTabHtml escapes XSS payloads in filePath, error, and model options', () => {
  const api = makePolicyResponse();
  api.filePath = `/etc/${XSS_SCRIPT}/${XSS_ATTR}/policy.json`;
  api.availableModels.claude.push({
    id: `model-${XSS_SCRIPT}${XSS_ATTR}`,
    displayName: 'Injected',
    efforts: ['low'],
  });
  const draft = clonePolicy(api.policy);
  draft.normalModels.claude.builder = {
    model: `m-${XSS_SCRIPT}`,
    effort: `eff-${XSS_ATTR}`,
  };
  const html = renderSettingsTabHtml({
    ...createInitialSettingsState(),
    data: api,
    draft,
    error: `Save failed ${XSS_SCRIPT} ${XSS_ATTR}`,
  });

  assertNoRawXss(html);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&quot; onmouseover=&quot;alert\(2\)/);
});

// ============================================================================
// 3. Manual View Tests
// ============================================================================

test('renderManualTabHtml includes Compute Broker topology, TOC jump, Resources hook, and recipes 01-06', () => {
  const html = renderManualTabHtml();

  // TOC jump buttons including new Compute Broker section
  assert.match(html, /data-man-jump="man-tiers"/);
  assert.match(html, /data-man-jump="man-quotas"/);
  assert.match(html, /data-man-jump="man-compute"/);
  assert.match(html, /data-man-jump="man-tabs"/);
  assert.match(html, /data-man-jump="man-recipes"/);
  assert.match(html, /data-man-jump="man-rules"/);

  // Compute Broker section & topology details
  assert.match(html, /id="man-compute"/);
  assert.match(html, /GCP CPU 16 vCPU/);
  assert.match(html, /0-9/);
  assert.match(html, /10-15/);
  assert.match(html, /GPU L4 exclusiva/);
  assert.match(html, /--traer/);
  assert.match(html, /Carbon VPS spill/);
  assert.match(html, /systemd-run/);
  assert.match(html, /MemorySwapMax=0/);
  assert.match(html, /data-center-view="resources">Abrir Resources →<\/button>/);

  // All 6 recipes with copy hooks, specifically 05 and 06
  for (const num of ['01', '02', '03', '04', '05', '06']) {
    assert.match(html, new RegExp(`<span class="man-num mono">${num}</span>`), `Missing recipe ${num}`);
  }
  const copyMatches = html.match(/data-copy-text="/g) ?? [];
  assert.ok(copyMatches.length >= 6, `Expected at least 6 copyable recipes, got ${copyMatches.length}`);
  assert.match(html, /PRE_RESET_SURGE/);
  assert.match(html, /gemini-4-neon/);
  assert.match(html, /xhigh/);
  assert.match(html, /cc-lease status/);
  assert.match(html, /cc-run/);

  // Cross-tab navigation hooks
  for (const tab of ['cards', 'graph', 'usage', 'portfolio', 'resources', 'settings']) {
    assert.match(html, new RegExp(`data-center-view="${tab}"`), `Missing tab hook ${tab}`);
  }
});

// ============================================================================
// 4. Resources View Tests (read-only import)
// ============================================================================

test('renderResourcesTabHtml handles loading, error, populated, and empty lease states', () => {
  const loadingHtml = renderResourcesTabHtml({ ...createInitialResourcesState(), loading: true });
  assert.match(loadingHtml, /Cargando telemetría de PC \+ Cloud/);

  const errHtml = renderResourcesTabHtml({ ...createInitialResourcesState(), error: 'RPC down' });
  assert.match(errHtml, /No se pudo cargar Resources/);
  assert.match(errHtml, /RPC down/);
  assert.match(errHtml, /data-res-refresh="1"/);

  const snap = makeComputeSnapshot();
  const state: ResourcesViewState = {
    ...createInitialResourcesState(),
    data: snap,
    draft: cloneComputeConfig(snap.config),
    dirty: true,
  };
  const html = renderResourcesTabHtml(state);
  assert.match(html, /Resources — Cómputo Global/);
  assert.match(html, /GTX 1060 6GB/);
  assert.match(html, /vm-cpu-16/);
  assert.match(html, /vm-gpu-l4/);
  assert.match(html, /253\.24/);
  assert.match(html, /data-res-refresh="1"/);
  assert.match(html, /data-res-save="1"/);
  assert.match(html, /data-res-release-lease="lease-1"/);
  assert.match(html, /data-res-proj="0\.priority"/);
  assert.match(html, /data-res-num="cloudBudget\.monthlyCapUsd"/);
  assert.match(html, /data-copy-text="/);
  assert.match(html, /COLA · gcp-cpu/);

  // Empty leases & waiters
  const emptyLeaseSnap = makeComputeSnapshot();
  emptyLeaseSnap.leases = [];
  emptyLeaseSnap.waiters = [];
  const emptyLeaseHtml = renderResourcesTabHtml({ ...state, data: emptyLeaseSnap });
  assert.match(emptyLeaseHtml, /No hay leases globales activos/);
});

test('renderResourcesTabHtml escapes XSS payloads in telemetry, leases, waiters, and projects', () => {
  const snap = makeComputeSnapshot();
  snap.filePath = `/cfg/${XSS_SCRIPT}/${XSS_ATTR}`;
  snap.localPc.gpu = {
    name: `GPU ${XSS_SCRIPT} ${XSS_ATTR}`,
    memoryTotalMb: 6144,
    memoryUsedMb: 512,
    utilizationPct: 10,
  };
  snap.localPc.pressureReasons = [`Reason ${XSS_SCRIPT} ${XSS_ATTR}`];
  snap.cloud.gcpCpu.name = `cpu-${XSS_SCRIPT}`;
  snap.cloud.gcpCpu.rawState = `state ${XSS_ATTR}`;
  snap.cloud.gcpCpu.activeRequesters = [`req-${XSS_SCRIPT}`];
  snap.cloud.spendByRequester = { [`proj-${XSS_SCRIPT}`]: 12.34 };
  snap.leases = [
    {
      id: `id-${XSS_ATTR}`,
      pool: 'gcp-cpu',
      project: `proj-${XSS_SCRIPT}`,
      holder: `holder-${XSS_ATTR}`,
      tool: `tool-${XSS_SCRIPT}`,
      pid: 99,
      command: `cmd ${XSS_SCRIPT} ${XSS_ATTR}`,
      acquiredAt: '2026-12-26T20:00:00.000Z',
      expiresAt: '2026-12-26T20:30:00.000Z',
    },
  ];
  snap.waiters = [
    {
      id: `w-${XSS_ATTR}`,
      pool: 'gcp-cpu',
      project: `wproj-${XSS_SCRIPT}`,
      holder: `wholder-${XSS_ATTR}`,
      tool: `wtool-${XSS_SCRIPT}`,
      pid: 100,
      command: `wcmd ${XSS_SCRIPT}`,
      queuedAt: '2026-12-26T20:05:00.000Z',
      expiresAt: '2026-12-26T20:25:00.000Z',
    },
  ];
  const draft = cloneComputeConfig(snap.config);
  draft.projects[0].id = `pid-${XSS_ATTR}`;
  draft.projects[0].label = `Label ${XSS_SCRIPT} ${XSS_ATTR}`;
  draft.projects[0].gcpCpuPin = `pin-${XSS_ATTR}`;

  const html = renderResourcesTabHtml({
    ...createInitialResourcesState(),
    data: snap,
    draft,
    error: `Err ${XSS_SCRIPT} ${XSS_ATTR}`,
  });

  assertNoRawXss(html);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&quot; onmouseover=&quot;alert\(2\)/);
});
