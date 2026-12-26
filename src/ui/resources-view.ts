import type {
  ComputeBurnAnalytics,
  ComputeDoctorFinding,
  ComputeDoctorReport,
} from '../server/compute-analytics.js';
import type {
  ComputeConfig,
  ComputeSnapshot,
  ComputeTarget,
  LeasePoolName,
  LiveGcpNodeTelemetry,
} from '../server/compute-store.js';

export interface ResourcesViewState {
  loading: boolean;
  saving: boolean;
  refreshing: boolean;
  data: ComputeSnapshot | null;
  draft: ComputeConfig | null;
  dirty: boolean;
  error: string | null;
  lastFetchedAt: number;
}

export function createInitialResourcesState(): ResourcesViewState {
  return {
    loading: false,
    saving: false,
    refreshing: false,
    data: null,
    draft: null,
    dirty: false,
    error: null,
    lastFetchedAt: 0,
  };
}

export function cloneComputeConfig(cfg: ComputeConfig): ComputeConfig {
  return JSON.parse(JSON.stringify(cfg)) as ComputeConfig;
}

function esc(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function activeNodeHourlyRate(node: LiveGcpNodeTelemetry): number {
  if (node.status !== 'up' && node.status !== 'making') return 0;
  if (typeof node.rateUsdPerHour === 'number' && Number.isFinite(node.rateUsdPerHour) && node.rateUsdPerHour > 0) {
    return node.rateUsdPerHour;
  }
  return 0;
}

function resolveBurnAnalytics(snap: ComputeSnapshot): ComputeBurnAnalytics {
  if (snap.analytics) return snap.analytics;
  return {
    last24hUsd: 0,
    last7dUsd: 0,
    avgDailyUsd7d: 0,
    activeHourlyBurnUsd: round2(activeNodeHourlyRate(snap.cloud.gcpCpu) + activeNodeHourlyRate(snap.cloud.gcpGpu)),
    projectedMonthEndUsd: round2(snap.cloud.monthlySpendUsd),
    daysUntilPromoExpiry: null,
    safeDailyBudgetUsd: null,
    estimatedRunwayDays: null,
  };
}

/**
 * Browser-safe Compute Doctor diagnostic report derived purely from ComputeSnapshot
 * (no Node built-ins so esbuild bundles src/ui/* cleanly for browser webviews).
 */
function buildBrowserComputeDoctor(snap: ComputeSnapshot, cfg: ComputeConfig): ComputeDoctorReport {
  const burn = resolveBurnAnalytics(snap);
  const findings: ComputeDoctorFinding[] = [];
  const bg = snap.budgetGuard;
  const cl = snap.cloud;
  const pc = snap.localPc;

  // 1. Hard stop hit
  if (bg.blocked) {
    findings.push({
      severity: 'critical',
      code: 'BUDGET_HARD_STOP_HIT',
      title: 'Hard stop de presupuesto cloud activo',
      detail:
        bg.blockReason ??
        `El gasto mensual USD ${bg.monthlySpendUsd.toFixed(2)} alcanzó el hard stop efectivo USD ${bg.effectiveMonthlyHardStopUsd.toFixed(2)}.`,
      recommendation:
        'Desviá cargas a Carbon VPS (--target vps) o PC local con cgroups (--target local) y revisá saldo/vencimiento de créditos en GCP Billing.',
    });
  }

  // 2. Idle GPU VM burning
  const gpuLeases = Math.max(
    snap.poolStatus['gcp-gpu']?.used ?? 0,
    snap.leases.filter((l) => l.pool === 'gcp-gpu').length,
  );
  if (cl.gcpGpu.status === 'up' && cl.gcpGpu.activeRequesters.length === 0 && gpuLeases === 0) {
    const rate = cl.gcpGpu.rateUsdPerHour ?? 0.56;
    findings.push({
      severity: 'warn',
      code: 'IDLE_GPU_VM_BURNING',
      title: 'VM GPU L4 encendida sin solicitantes ni leases',
      detail: `${cl.gcpGpu.name}${cl.gcpGpu.zone ? ` (${cl.gcpGpu.zone})` : ''} está UP a $${rate.toFixed(2)}/h (~$${(rate * 24).toFixed(2)}/día) con 0 solicitantes activos y 0 leases gcp-gpu.`,
      recommendation: `Confirmá que los outputs bajaron (--traer) y apagá ${cl.gcpGpu.name} para ahorrar $${rate.toFixed(2)}/h de inmediato.`,
    });
  }

  // 3. Idle CPU VM burning
  const cpuLeases = Math.max(
    snap.poolStatus['gcp-cpu']?.used ?? 0,
    snap.leases.filter((l) => l.pool === 'gcp-cpu').length,
  );
  if (cl.gcpCpu.status === 'up' && cl.gcpCpu.activeRequesters.length === 0 && cpuLeases === 0) {
    const rate = cl.gcpCpu.rateUsdPerHour ?? 0.35;
    findings.push({
      severity: 'warn',
      code: 'IDLE_CPU_VM_BURNING',
      title: 'VM GCP CPU encendida sin solicitantes ni leases',
      detail: `${cl.gcpCpu.name}${cl.gcpCpu.vcpu ? ` (${cl.gcpCpu.vcpu} vCPU` : ''}${cl.gcpCpu.zone ? `${cl.gcpCpu.vcpu ? ', ' : ' ('}${cl.gcpCpu.zone})` : cl.gcpCpu.vcpu ? ')' : ''} está UP a $${rate.toFixed(2)}/h con 0 solicitantes activos y 0 leases gcp-cpu.`,
      recommendation: `Verificá que no queden shells abiertos y dejá que machine-keeper apague ${cl.gcpCpu.name} para ahorrar $${rate.toFixed(2)}/h.`,
    });
  }

  // 4. Promo runway risk or projected month-end overshoot
  const runwayShorterThanExpiry =
    burn.estimatedRunwayDays !== null &&
    burn.daysUntilPromoExpiry !== null &&
    burn.estimatedRunwayDays < burn.daysUntilPromoExpiry;
  const projectedOverHardStop = burn.projectedMonthEndUsd > bg.effectiveMonthlyHardStopUsd;
  if (runwayShorterThanExpiry || projectedOverHardStop) {
    const details: string[] = [];
    if (runwayShorterThanExpiry) {
      details.push(
        `A $${burn.avgDailyUsd7d.toFixed(2)}/día (prom. 7d), los créditos seguros (~USD ${bg.safeCreditsSpendableNowUsd?.toFixed(2) ?? '0.00'}) alcanzan ~${burn.estimatedRunwayDays}d vs ${burn.daysUntilPromoExpiry}d hasta vencimiento${bg.expiresAt ? ` (${bg.expiresAt})` : ''}${burn.safeDailyBudgetUsd !== null ? ` (ritmo seguro $${burn.safeDailyBudgetUsd.toFixed(2)}/día)` : ''}.`,
      );
    }
    if (projectedOverHardStop) {
      details.push(
        `El cierre proyectado de mes USD ${burn.projectedMonthEndUsd.toFixed(2)} supera el hard stop efectivo USD ${bg.effectiveMonthlyHardStopUsd.toFixed(2)}.`,
      );
    }
    const isCritical =
      (burn.estimatedRunwayDays !== null && burn.estimatedRunwayDays <= 5) ||
      burn.projectedMonthEndUsd > bg.monthlyCapUsd;
    const targetDaily = burn.safeDailyBudgetUsd ?? round2(bg.effectiveMonthlyHardStopUsd / 30);
    findings.push({
      severity: isCritical ? 'critical' : 'warn',
      code: 'PROMO_RUNWAY_RISK',
      title: 'Ritmo de gasto amenaza el runway o hard stop mensual',
      detail: details.join(' '),
      recommendation: `Reducí tiempo ocioso de VMs, derivá builds livianos a Carbon VPS y mantené el gasto <= $${targetDaily.toFixed(2)}/día.`,
    });
  }

  // 5. Local swap saturation
  if (pc.swapUsedPct >= 90) {
    findings.push({
      severity: pc.swapUsedPct >= 95 ? 'critical' : 'warn',
      code: 'LOCAL_SWAP_SATURATED',
      title: 'Swap de PC local saturada',
      detail: `Uso de swap en ${pc.swapUsedPct}% (${pc.swapUsedGb}/${pc.swapTotalGb} GiB; RAM libre ${pc.memAvailableGb}/${pc.memTotalGb} GiB).`,
      recommendation:
        'Enviá builds pesados a gcp-cpu o Carbon VPS vía cc-run, mantené MemorySwapMax=0 en cgroups locales y cerrá apps ociosas en memoria.',
    });
  }

  // 6. Local disk free below goal
  const diskGoal = cfg.localPc.diskGoalFreeGb;
  if ((pc.diskTotalGb > 0 || pc.diskFreeGb > 0) && pc.diskFreeGb < diskGoal) {
    const criticalDisk = pc.diskFreeGb < 100;
    findings.push({
      severity: criticalDisk ? 'critical' : 'warn',
      code: 'LOCAL_DISK_LOW',
      title: criticalDisk ? 'Espacio libre en disco críticamente bajo' : 'Espacio libre en disco debajo de la meta',
      detail: `Disco libre: ${pc.diskFreeGb} GB (meta: ${diskGoal} GB${pc.diskTotalGb > 0 ? `, ${pc.diskUsedPct}% usado de ${pc.diskTotalGb} GB` : ''}).`,
      recommendation: `Limpiá cachés regenerables inactivas (dist/, target/, .cache/) para acercarte a ${diskGoal} GB libres.`,
    });
  }

  // 7. Queued waiters (highlighting idle sibling pool capacity)
  if (snap.waiters && snap.waiters.length > 0) {
    const queueCounts = new Map<string, number>();
    let hasPin09Waiter = false;
    let hasPin1015Waiter = false;
    let hasLocalWaiter = false;

    for (const w of snap.waiters) {
      const label = w.pool === 'gcp-cpu' && w.pinGroup ? `gcp-cpu(${w.pinGroup})` : w.pool;
      queueCounts.set(label, (queueCounts.get(label) ?? 0) + 1);
      if (w.pool === 'gcp-cpu' && w.pinGroup === '0-9') hasPin09Waiter = true;
      else if (w.pool === 'gcp-cpu' && w.pinGroup === '10-15') hasPin1015Waiter = true;
      else if (w.pool === 'local-build') hasLocalWaiter = true;
    }

    const idleAlternatives: string[] = [];
    const pin09 = snap.gcpCpuPins?.['0-9'];
    const pin1015 = snap.gcpCpuPins?.['10-15'];
    const vpsPool = snap.poolStatus.vps;
    const vpsIdle = !cl.vps.paused && vpsPool && vpsPool.used < vpsPool.capacity;

    if (hasPin09Waiter && pin1015 && pin1015.used < pin1015.capacity) {
      idleAlternatives.push(`gcp-cpu(10-15) ${pin1015.used}/${pin1015.capacity}`);
    }
    if (hasPin1015Waiter && pin09 && pin09.used < pin09.capacity) {
      idleAlternatives.push(`gcp-cpu(0-9) ${pin09.used}/${pin09.capacity}`);
    }
    if ((hasPin09Waiter || hasPin1015Waiter || hasLocalWaiter) && vpsIdle) {
      idleAlternatives.push(`vps ${vpsPool.used}/${vpsPool.capacity}`);
    }
    if (hasLocalWaiter && !bg.blocked && pin1015 && pin1015.used < pin1015.capacity) {
      idleAlternatives.push(`gcp-cpu(10-15) ${pin1015.used}/${pin1015.capacity}`);
    }

    const uniqueAlternatives = [...new Set(idleAlternatives)];
    const queueSummary = [...queueCounts.entries()].map(([k, n]) => `${k}: ${n}`).join(', ');
    findings.push({
      severity: uniqueAlternatives.length > 0 ? 'warn' : 'info',
      code: 'POOL_WAITERS_QUEUED',
      title: 'Hay procesos esperando turno en colas de cómputo',
      detail: `${snap.waiters.length} en cola (${queueSummary})${uniqueAlternatives.length > 0 ? ` mientras hay capacidad libre en ${uniqueAlternatives.join(', ')}` : ''}.`,
      recommendation:
        uniqueAlternatives.length > 0
          ? `Derivá cargas compatibles o rebalanceá carriles para aprovechar capacidad ociosa (${uniqueAlternatives.join(', ')}).`
          : 'La cola avanzará automáticamente al liberarse los leases activos; revisá holders con cc-lease status.',
    });
  }

  const severityRank: Record<ComputeDoctorFinding['severity'], number> = {
    critical: 0,
    warn: 1,
    info: 2,
  };
  findings.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

  const health: ComputeDoctorReport['health'] = findings.some((f) => f.severity === 'critical')
    ? 'critical'
    : findings.some((f) => f.severity === 'warn')
      ? 'degraded'
      : 'healthy';

  return {
    generatedAt: snap.capturedAt,
    health,
    burn,
    findings,
  };
}

function doctorHealthBadge(health: ComputeDoctorReport['health']): { cls: string; text: string } {
  if (health === 'critical') return { cls: 'pf-badge-err', text: 'CRITICAL' };
  if (health === 'degraded') return { cls: 'pf-badge-warn', text: 'DEGRADED' };
  return { cls: 'pf-badge-ok', text: 'HEALTHY' };
}

function findingSeverityBadge(severity: ComputeDoctorFinding['severity']): { cls: string; text: string } {
  if (severity === 'critical') return { cls: 'pf-badge-err', text: 'CRITICAL' };
  if (severity === 'warn') return { cls: 'pf-badge-warn', text: 'WARN' };
  return { cls: 'pf-badge-info', text: 'INFO' };
}

function nodeBadge(status: string): { cls: string; text: string } {
  if (status === 'up') return { cls: 'pf-badge-ok', text: 'ENCENDIDA' };
  if (status === 'making') return { cls: 'pf-badge-warn', text: 'INICIANDO' };
  if (status === 'none') return { cls: 'pf-badge-muted', text: 'APAGADA' };
  return { cls: 'pf-badge-err', text: 'SIN DATOS' };
}

function pressureBadge(pressure: string): { cls: string; text: string } {
  if (pressure === 'healthy') return { cls: 'pf-badge-ok', text: 'SALUDABLE' };
  if (pressure === 'elevated') return { cls: 'pf-badge-warn', text: 'PRESIÓN MEDIA' };
  return { cls: 'pf-badge-err', text: 'SATURADA' };
}

function fmtIsoShort(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const TARGET_OPTIONS: Array<{ val: ComputeTarget; label: string }> = [
  { val: 'gcp-cpu', label: 'Google CPU' },
  { val: 'gcp-gpu', label: 'Google GPU L4' },
  { val: 'vps', label: 'Carbon VPS' },
  { val: 'local', label: 'PC Local' },
  { val: 'auto', label: 'Auto' },
];

const POOL_LABELS: Record<LeasePoolName, string> = {
  'local-build': 'PC Builds/Tests',
  'local-browser': 'PC Browser/QA',
  'local-gpu': 'PC GPU (GTX 1060)',
  'gcp-cpu': 'GCP CPU (0-9 · 10-15)',
  'gcp-gpu': 'GCP GPU (L4)',
  vps: 'Carbon VPS',
};

export function renderResourcesTabHtml(s: ResourcesViewState): string {
  if (s.loading && !s.data) {
    return `
      <div class="pf-empty">
        <div class="pf-empty-title">Cargando telemetría de PC + Cloud…</div>
        <div class="text-xs muted">Leyendo memoria/CPU local, estado de <code>machine-keeper</code> y leases globales.</div>
      </div>
    `;
  }

  if (!s.data || !s.draft) {
    return `
      <div class="pf-empty">
        <div class="pf-empty-title">No se pudo cargar Resources</div>
        <div class="text-xs muted" style="margin-bottom:10px;">${esc(s.error || 'Sin conexión con ui_compute.')}</div>
        <button type="button" class="btn btn-primary btn-sm" data-res-refresh="1">Reintentar</button>
      </div>
    `;
  }

  const snap = s.data;
  const cfg = s.draft;
  const pc = snap.localPc;
  const cl = snap.cloud;
  const pb = pressureBadge(pc.pressure);
  const cpuBadge = nodeBadge(cl.gcpCpu.status);
  const gpuBadge = nodeBadge(cl.gcpGpu.status);

  const bg = snap.budgetGuard;
  const burn = resolveBurnAnalytics(snap);
  const doctor = buildBrowserComputeDoctor(snap, cfg);
  const doctorBadge = doctorHealthBadge(doctor.health);
  const eomOverHardStop = burn.projectedMonthEndUsd > bg.effectiveMonthlyHardStopUsd;
  const runwayRisk =
    burn.estimatedRunwayDays !== null &&
    burn.daysUntilPromoExpiry !== null &&
    burn.estimatedRunwayDays < burn.daysUntilPromoExpiry;
  const safePaceExceeded = burn.safeDailyBudgetUsd !== null && burn.avgDailyUsd7d > burn.safeDailyBudgetUsd;

  const runwayChipHtml =
    burn.estimatedRunwayDays !== null && burn.daysUntilPromoExpiry !== null
      ? `<span class="pf-metric${runwayRisk ? ' is-warn' : ' is-ok'}">runway ~${burn.estimatedRunwayDays}d vs exp ${burn.daysUntilPromoExpiry}d</span>`
      : burn.estimatedRunwayDays !== null
        ? `<span class="pf-metric">runway ~${burn.estimatedRunwayDays}d</span>`
        : burn.daysUntilPromoExpiry !== null
          ? `<span class="pf-metric">exp ${burn.daysUntilPromoExpiry}d</span>`
          : '';

  const doctorFindingsHtml =
    doctor.findings.length === 0
      ? '<div class="res-doctor-ok text-xs">Todo saludable — sin VMs ociosas quemando créditos, presupuesto/runway en rango, PC local y colas despejadas.</div>'
      : `<div class="res-doctor-grid">
          ${doctor.findings
            .map((f) => {
              const sb = findingSeverityBadge(f.severity);
              return `
                <article class="res-doctor-card is-${f.severity}">
                  <div class="res-doctor-card-head">
                    <span class="pf-badge ${sb.cls}">${sb.text}</span>
                    <code class="mono text-xs muted">${esc(f.code)}</code>
                  </div>
                  <strong class="text-xs">${esc(f.title)}</strong>
                  <div class="text-xs muted">${esc(f.detail)}</div>
                  <div class="res-doctor-rec text-xs"><strong>Acción:</strong> ${esc(f.recommendation)}</div>
                </article>
              `;
            })
            .join('')}
        </div>`;
  const budgetPct = cfg.cloudBudget.monthlyCapUsd > 0
    ? Math.min(100, Math.round((cl.monthlySpendUsd / cfg.cloudBudget.monthlyCapUsd) * 1000) / 10)
    : 0;
  const budgetTone =
    bg.blocked || cl.monthlySpendUsd >= bg.effectiveMonthlyHardStopUsd || budgetPct >= cfg.cloudBudget.criticalPct
      ? 'is-crit'
      : budgetPct >= cfg.cloudBudget.warnPct
        ? 'is-cons'
        : 'is-norm';

  const totalGcpAllocated = cfg.projects.reduce((acc, p) => acc + (p.gcpCpuCores > 0 && p.id !== 'bay9' && p.id !== 'fabricas-kernel' ? p.gcpCpuCores : 0), 0);
  const totalBudgetShare = cfg.projects.reduce((acc, p) => acc + p.monthlyBudgetShareUsd, 0);

  const poolsHtml = (Object.keys(POOL_LABELS) as LeasePoolName[])
    .map((pool) => {
      const st = snap.poolStatus[pool];
      const pin0 = pool === 'gcp-cpu' ? snap.gcpCpuPins?.['0-9'] : null;
      const pin10 = pool === 'gcp-cpu' ? snap.gcpCpuPins?.['10-15'] : null;
      const busy =
        pool === 'gcp-cpu' && pin0 && pin10
          ? pin0.used >= pin0.capacity && pin10.used >= pin10.capacity
          : st.used >= st.capacity;
      const pinLine =
        pin0 && pin10
          ? `<div class="text-xs mono muted" style="margin-top:2px;">0–9: ${pin0.used}/${pin0.capacity}${pin0.queued ? ` (+${pin0.queued} cola)` : ''} · 10–15: ${pin10.used}/${pin10.capacity}${pin10.queued ? ` (+${pin10.queued} cola)` : ''}</div>`
          : '';
      const qBadge =
        st.queued > 0
          ? `<span class="mono text-xs pf-badge pf-badge-warn" style="margin-left:4px;">cola ${st.queued}</span>`
          : '';
      return `
        <div class="res-pool-chip${busy ? ' is-full' : ''}">
          <div class="res-pool-head">
            <strong class="text-xs">${esc(POOL_LABELS[pool])}</strong>
            <span>
              <span class="mono text-xs pf-badge ${busy ? 'pf-badge-warn' : st.used > 0 ? 'pf-badge-info' : 'pf-badge-muted'}">${st.used}/${st.capacity}</span>${qBadge}
            </span>
          </div>
          ${pinLine}
          <div class="text-xs muted mono">${st.holders.length > 0 ? esc(st.holders.join(' · ')) : 'libre'}</div>
        </div>
      `;
    })
    .join('');

  const waitersHtml =
    snap.waiters && snap.waiters.length > 0
      ? `<div class="res-lease-list" style="margin-top:8px;">
          ${snap.waiters
            .map(
              (w) => `
              <div class="res-lease-row">
                <div class="text-xs">
                  <span class="pf-badge pf-badge-warn mono">COLA · ${esc(w.pool)}${w.pinGroup ? ` (${esc(w.pinGroup)})` : ''}</span>
                  <strong style="margin-left:5px;">${esc(w.project)}</strong> · <span class="mono">${esc(w.holder)}</span>
                  <span class="pill" style="margin-left:4px;">${esc(w.tool)}</span>
                  ${w.command ? `<div class="mono muted" style="margin-top:2px;">${esc(w.command)}</div>` : ''}
                </div>
                <span class="mono text-xs muted">desde ${esc(fmtIsoShort(w.queuedAt))}</span>
              </div>
            `,
            )
            .join('')}
        </div>`
      : '';

  const activeLeasesHtml =
    snap.leases.length === 0
      ? '<div class="text-xs muted">No hay leases globales activos en <code>leases.json</code> en este momento.</div>'
      : `<div class="res-lease-list">
          ${snap.leases
            .map(
              (l) => `
              <div class="res-lease-row">
                <div class="text-xs">
                  <span class="pf-badge pf-badge-info mono">${esc(l.pool)}</span>
                  <strong style="margin-left:5px;">${esc(l.project)}</strong> · <span class="mono">${esc(l.holder)}</span>
                  <span class="pill" style="margin-left:4px;">${esc(l.tool)}</span>
                  ${l.command ? `<div class="mono muted" style="margin-top:2px;">${esc(l.command)}</div>` : ''}
                </div>
                <div style="display:flex;align-items:center;gap:8px;">
                  <span class="mono text-xs muted">vence ${esc(fmtIsoShort(l.expiresAt))}</span>
                  <button type="button" class="btn btn-danger btn-sm" data-res-release-lease="${esc(l.id)}">Liberar</button>
                </div>
              </div>
            `,
            )
            .join('')}
        </div>`;

  const spendBreakdown = Object.entries(cl.spendByRequester)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([k, v]) => `<span class="pf-tag mono">${esc(k)}: $${v.toFixed(2)}</span>`)
    .join('');

  const projectRowsHtml = cfg.projects
    .map(
      (p, idx) => `
      <tr class="${p.cloudPaused ? 'res-row-paused' : ''}">
        <td>
          <strong>${esc(p.label)}</strong>
          <div class="mono text-xs muted">${esc(p.id)}</div>
        </td>
        <td>
          <input class="input res-mini-num mono" type="number" min="1" max="5" value="${p.priority}" data-res-proj="${idx}.priority" aria-label="Prioridad ${esc(p.id)}" />
        </td>
        <td>
          <select class="select res-mini-sel" data-res-proj="${idx}.preferredTarget" aria-label="Destino ${esc(p.id)}">
            ${TARGET_OPTIONS.map((o) => `<option value="${o.val}"${p.preferredTarget === o.val ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}
          </select>
        </td>
        <td>
          <div class="set-cell">
            <input class="input res-mini-num mono" type="number" min="0" max="64" value="${p.gcpCpuCores}" data-res-proj="${idx}.gcpCpuCores" title="vCPU nominales en GCP" />
            <input class="input res-pin-input mono" type="text" value="${esc(p.gcpCpuPin)}" data-res-proj="${idx}.gcpCpuPin" title="Pin taskset (ej. 0-9 o 10-15)" />
          </div>
        </td>
        <td style="text-align:center;">
          <input type="checkbox" ${p.allowGpuL4 ? 'checked' : ''} data-res-proj-bool="${idx}.allowGpuL4" aria-label="L4 permitida para ${esc(p.id)}" />
        </td>
        <td style="text-align:center;">
          <input type="checkbox" ${p.allowVps ? 'checked' : ''} data-res-proj-bool="${idx}.allowVps" aria-label="VPS permitido para ${esc(p.id)}" />
        </td>
        <td>
          <div class="set-cell">
            <input class="input res-mini-num mono" type="number" min="50" max="1200" step="50" value="${p.localMaxCpuPct}" data-res-proj="${idx}.localMaxCpuPct" title="Tope CPU local (%)" />
            <input class="input res-mini-num mono" type="number" min="1" max="64" value="${p.localMaxRamGb}" data-res-proj="${idx}.localMaxRamGb" title="Tope RAM local (GiB)" />
          </div>
        </td>
        <td>
          <input class="input res-mini-num mono" type="number" min="0" max="${cfg.cloudBudget.monthlyCapUsd}" value="${p.monthlyBudgetShareUsd}" data-res-proj="${idx}.monthlyBudgetShareUsd" title="Cuota sugerida USD/mes" />
        </td>
        <td style="text-align:center;">
          <input type="checkbox" ${p.cloudPaused ? 'checked' : ''} data-res-proj-bool="${idx}.cloudPaused" aria-label="Pausar cloud para ${esc(p.id)}" />
        </td>
      </tr>
    `,
    )
    .join('');

  const cliExample = `cc-run bay9 heavy-cpu --repo /home/agsos/repos/kernel -- dotnet test
cc-run mmorpg-assets-3d heavy-gpu --traer out/renders --repo /home/agsos/.gemini/antigravity/scratch/aethelion-hq -- <cmd>
cc-run brielu heavy-cpu --repo /home/agsos/repos/brielu -- npm test
cc-run bay9 light -- npm test
cc-lease status
cc-lease doctor`;

  return `
    <div class="set-wrap">
      <div class="pf-toolbar">
        <div>
          <div class="pf-title-row">
            <h2>Resources — Cómputo Global (PC Local + Cloud + VPS)</h2>
            ${s.dirty ? '<span class="pf-badge pf-badge-warn">Cambios sin guardar</span>' : '<span class="pf-badge pf-badge-ok">Broker unificado activo</span>'}
          </div>
          <div class="text-xs muted">
            Telemetría: <span class="mono">${esc(fmtIsoShort(snap.capturedAt))}</span> ·
            Config: <code class="mono">${esc(snap.filePath)}</code> ·
            Compartido por <strong>Antigravity</strong>, <strong>T3 Code</strong> y <strong>Codex Desktop</strong> vía <code>cc-run</code> y <code>cc-lease</code>.
          </div>
        </div>
        <div class="pf-toolbar-actions">
          <button type="button" class="btn btn-sm" data-res-refresh="1"${s.refreshing ? ' disabled' : ''}>
            ${s.refreshing ? 'Leyendo…' : '↻ Actualizar telemetría'}
          </button>
          <button type="button" class="btn btn-ghost btn-sm" data-res-reset="1"${s.saving ? ' disabled' : ''}>Defaults</button>
          ${s.dirty ? `<button type="button" class="btn btn-sm" data-res-discard="1"${s.saving ? ' disabled' : ''}>Descartar</button>` : ''}
          <button type="button" class="btn btn-primary btn-sm" data-res-save="1"${s.saving || !s.dirty ? ' disabled' : ''}>
            ${s.saving ? 'Guardando…' : 'Guardar asignación'}
          </button>
        </div>
      </div>

      ${s.error ? `<div class="pf-warn-banner text-xs">${esc(s.error)}</div>` : ''}

      <!-- Live 4-Node Telemetry Strip -->
      <div class="res-node-grid">
        <div class="pf-box res-node-card">
          <div class="pf-qchip-head">
            <strong>PC Local (${pc.cpuCount} hilos · ${pc.memTotalGb} GiB)</strong>
            <span class="pf-badge ${pb.cls}">${pb.text}</span>
          </div>
          <div class="res-meter-row text-xs mono">
            <span>RAM ${pc.memUsedGb}/${pc.memTotalGb} GiB (${pc.memAvailableGb} GiB libre)</span>
            <span>${pc.memUsedPct}%</span>
          </div>
          <div class="res-bar"><div class="res-bar-fill ${pc.memAvailableGb < cfg.localPc.reserveRamGb ? 'is-crit' : 'is-norm'}" style="width:${Math.min(100, pc.memUsedPct)}%;"></div></div>
          <div class="pf-front-metrics mono text-xs" style="margin-top:6px;">
            <span class="pf-metric">load ${pc.load1m}</span>
            <span class="pf-metric${pc.swapUsedPct >= 85 ? ' is-warn' : ''}">swap ${pc.swapUsedPct}%</span>
            <span class="pf-metric${pc.diskFreeGb < cfg.localPc.diskGoalFreeGb ? ' is-warn' : ''}">disco ${Math.round(pc.diskFreeGb)} GB libre</span>
            ${pc.gpu ? `<span class="pf-metric is-info">${esc(pc.gpu.name.replace(/^NVIDIA GeForce /i, ''))} ${pc.gpu.memoryUsedMb}/${pc.gpu.memoryTotalMb} MiB (${pc.gpu.utilizationPct}%)</span>` : ''}
          </div>
          ${pc.pressureReasons.length > 0 ? `<div class="text-xs muted" style="margin-top:5px;">${esc(pc.pressureReasons.join(' · '))}</div>` : ''}
        </div>

        <div class="pf-box res-node-card">
          <div class="pf-qchip-head">
            <strong>Google Cloud CPU (${esc(cl.gcpCpu.name)})</strong>
            <span class="pf-badge ${cpuBadge.cls}">${cpuBadge.text}</span>
          </div>
          <div class="pf-front-metrics mono text-xs" style="margin:6px 0;">
            <span class="pf-metric is-info">${cl.gcpCpu.vcpu ?? '?'} vCPU</span>
            <span class="pf-metric">${esc(cl.gcpCpu.zone ?? '—')}</span>
            <span class="pf-metric">$${cl.gcpCpu.rateUsdPerHour ?? '?'}/h</span>
            <span class="pf-metric">Brielu 0–9 · Resto 10+</span>
          </div>
          <div class="text-xs muted">${esc(cl.gcpCpu.rawState)}</div>
          <div class="text-xs muted" style="margin-top:4px;">
            Pidieron (últ. 20m): <span class="mono">${cl.gcpCpu.activeRequesters.length ? esc(cl.gcpCpu.activeRequesters.join(', ')) : 'nadie'}</span>
          </div>
        </div>

        <div class="pf-box res-node-card">
          <div class="pf-qchip-head">
            <strong>Google Cloud GPU L4 (${esc(cl.gcpGpu.name)})</strong>
            <span class="pf-badge ${gpuBadge.cls}">${gpuBadge.text}</span>
          </div>
          <div class="pf-front-metrics mono text-xs" style="margin:6px 0;">
            <span class="pf-metric is-accent">L4 24GB · 8 vCPU</span>
            <span class="pf-metric">${esc(cl.gcpGpu.zone ?? '—')}</span>
            <span class="pf-metric">$${cl.gcpGpu.rateUsdPerHour ?? '?'}/h</span>
          </div>
          <div class="text-xs muted">${esc(cl.gcpGpu.rawState)}</div>
          <div class="text-xs muted" style="margin-top:4px;">
            Solo por demanda (auto-apagado ${cfg.cloudBudget.gpuIdleStopMins}m idle) · Requiere <code>allowGpuL4</code>.
          </div>
        </div>

        <div class="pf-box res-node-card">
          <div class="pf-qchip-head">
            <strong>Presupuesto Cloud (${esc(cl.monthlyMonthKey)})</strong>
            <span class="pf-badge ${budgetTone === 'is-crit' ? 'pf-badge-err' : budgetTone === 'is-cons' ? 'pf-badge-warn' : 'pf-badge-ok'}">${budgetPct}% usado</span>
          </div>
          <div class="res-meter-row text-xs mono">
            <span>USD ${cl.monthlySpendUsd.toFixed(2)} / USD ${cfg.cloudBudget.monthlyCapUsd}</span>
            <span>hard stop ef. $${bg.effectiveMonthlyHardStopUsd.toFixed(2)}</span>
          </div>
          <div class="res-bar"><div class="res-bar-fill ${budgetTone}" style="width:${budgetPct}%;"></div></div>
          ${
            bg.promoEnabled && bg.estimatedCreditsRemainingUsd !== null && bg.safeCreditsSpendableNowUsd !== null
              ? `<div class="text-xs mono muted" style="margin-top:5px;">
                  Créditos reales: <strong>~$${bg.estimatedCreditsRemainingUsd.toFixed(2)}</strong> rest. (utilizable $${bg.safeCreditsSpendableNowUsd.toFixed(2)} · colchón $${cfg.cloudBudget.promoCreditsSafetyBufferUsd.toFixed(2)}${bg.expiresAt ? ` · vence ${esc(bg.expiresAt)}` : ''})
                </div>`
              : ''
          }
          <div class="res-burn-strip">
            <div class="res-burn-title text-xs">Burn &amp; Runway</div>
            <div class="pf-front-metrics mono text-xs">
              <span class="pf-metric${burn.activeHourlyBurnUsd > 0 ? ' is-info' : ''}">live $${burn.activeHourlyBurnUsd.toFixed(2)}/h</span>
              <span class="pf-metric">24h $${burn.last24hUsd.toFixed(2)}</span>
              <span class="pf-metric">7d $${burn.last7dUsd.toFixed(2)} ($${burn.avgDailyUsd7d.toFixed(2)}/d)</span>
              <span class="pf-metric${eomOverHardStop ? ' is-warn' : ''}">proj EOM $${burn.projectedMonthEndUsd.toFixed(2)}</span>
              ${runwayChipHtml}
              ${burn.safeDailyBudgetUsd !== null ? `<span class="pf-metric${safePaceExceeded ? ' is-warn' : ' is-ok'}">safe $${burn.safeDailyBudgetUsd.toFixed(2)}/d</span>` : ''}
            </div>
          </div>
          <div class="pf-front-metrics mono text-xs" style="margin-top:6px;">
            <span class="pf-metric is-warn">${cfg.cloudBudget.creditsOnly ? 'Solo créditos ($0 bolsillo)' : 'Créditos + billing'}</span>
            <span class="pf-metric${cl.vps.paused ? ' is-warn' : ''}">VPS: ${cl.vps.paused ? 'pausado' : `${cl.vps.vcpu}c / ${cl.vps.ramGb}G`}</span>
          </div>
          ${spendBreakdown ? `<div class="pf-tags" style="margin-top:6px;">${spendBreakdown}</div>` : ''}
        </div>
      </div>

      <!-- Compute Doctor Diagnostics -->
      <section class="pf-box res-doctor-panel" data-res-doctor="1">
        <div class="pf-box-head">
          <div class="res-doctor-head-left">
            <span class="pf-box-label" style="margin:0;">Compute Doctor</span>
            <span class="pf-badge ${doctorBadge.cls}">${doctorBadge.text}</span>
            <span class="text-xs muted mono">${doctor.findings.length} hallazgo${doctor.findings.length === 1 ? '' : 's'}</span>
          </div>
          <code class="mono text-xs muted">cc-lease doctor</code>
        </div>
        ${doctorFindingsHtml}
      </section>

      <!-- Global Cross-Tool Lease Pools & External Queues -->
      <section class="pf-box">
        <div class="pf-box-head">
          <span class="pf-box-label" style="margin:0;">Pools de Leases Globales y Colas Externas (Cero Choques entre Proyectos)</span>
          <div class="pf-front-metrics mono text-xs">
            <span class="pf-metric${cl.externalQueues.brieluCloudClosed ? ' is-warn' : ''}">Brielu nube: ${cl.externalQueues.brieluCloudClosed ? 'CERRADA' : 'abierta'}</span>
            <span class="pf-metric">Cola Brielu: ${cl.externalQueues.brieluQueueCount}</span>
            <span class="pf-metric">Cola A3D: ${cl.externalQueues.a3dQueueCount}</span>
          </div>
        </div>
        <div class="res-pool-grid">${poolsHtml}</div>
        <div style="margin-top:10px;">${activeLeasesHtml}${waitersHtml}</div>
      </section>

      <!-- Per-Project Compute Allocation Matrix -->
      <section class="pf-box">
        <div class="pf-box-head">
          <div>
            <div class="pf-box-label" style="margin-bottom:2px;">Asignación de Recursos por Proyecto (<code>compute.json</code>)</div>
            <div class="text-xs muted">
              Editá prioridad, destino preferido, vCPU/pin en GCP, permiso de GPU L4, techos locales (CPU%/RAM GiB para cgroups) y cuota mensual sugerida (suma proyectos: <strong>USD ${totalBudgetShare}</strong> / USD ${cfg.cloudBudget.monthlyCapUsd}; nominal CPU Brielu+Aethelion: <strong>${totalGcpAllocated} vCPU</strong>).
            </div>
          </div>
        </div>
        <div class="set-table-wrap">
          <table class="man-table res-table text-xs">
            <thead>
              <tr>
                <th>Proyecto</th>
                <th>Prio</th>
                <th>Destino</th>
                <th>GCP vCPU / Pin</th>
                <th style="text-align:center;">L4</th>
                <th style="text-align:center;">VPS</th>
                <th>PC Tope (CPU% / GiB)</th>
                <th>Cupo USD</th>
                <th style="text-align:center;">Pausar Cloud</th>
              </tr>
            </thead>
            <tbody>${projectRowsHtml}</tbody>
          </table>
        </div>
      </section>

      <!-- Guardrails Editors -->
      <div class="man-grid">
        <section class="pf-box">
          <div class="pf-box-label">Reserva Protegida de tu PC Local</div>
          <div class="set-num-grid">
            <label class="set-num-item">
              <span class="text-xs"><strong>Cores reservados</strong></span>
              <input class="input set-num-input mono" type="number" min="1" max="12" value="${cfg.localPc.reserveCores}" data-res-num="localPc.reserveCores" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>RAM libre mín. (GiB)</strong></span>
              <input class="input set-num-input mono" type="number" min="1" max="64" value="${cfg.localPc.reserveRamGb}" data-res-num="localPc.reserveRamGb" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Máx. builds locales</strong></span>
              <input class="input set-num-input mono" type="number" min="1" max="8" value="${cfg.localPc.maxLocalBuilds}" data-res-num="localPc.maxLocalBuilds" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Máx. browsers QA</strong></span>
              <input class="input set-num-input mono" type="number" min="1" max="4" value="${cfg.localPc.maxLocalBrowsers}" data-res-num="localPc.maxLocalBrowsers" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Meta disco libre (GB)</strong></span>
              <input class="input set-num-input mono" type="number" min="50" max="2000" value="${cfg.localPc.diskGoalFreeGb}" data-res-num="localPc.diskGoalFreeGb" />
            </label>
          </div>
        </section>

        <section class="pf-box">
          <div class="pf-box-label">Guardrails de Presupuesto Cloud y Carriles</div>
          <div class="set-num-grid">
            <label class="set-num-item">
              <span class="text-xs"><strong>Tope mensual (USD)</strong></span>
              <input class="input set-num-input mono" type="number" min="20" max="2000" value="${cfg.cloudBudget.monthlyCapUsd}" data-res-num="cloudBudget.monthlyCapUsd" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Hard stop mes (USD)</strong></span>
              <input class="input set-num-input mono" type="number" min="10" max="2000" value="${cfg.cloudBudget.hardStopUsd}" data-res-num="cloudBudget.hardStopUsd" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Créditos rest. (USD)</strong></span>
              <input class="input set-num-input mono" type="number" min="0" max="50000" step="0.01" value="${cfg.cloudBudget.promoCreditsRemainingUsd}" data-res-num="cloudBudget.promoCreditsRemainingUsd" title="Saldo promocional real reportado por Google Billing (0 = sin tope acumulado)" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Colchón seg. (USD)</strong></span>
              <input class="input set-num-input mono" type="number" min="0" max="1000" step="0.01" value="${cfg.cloudBudget.promoCreditsSafetyBufferUsd}" data-res-num="cloudBudget.promoCreditsSafetyBufferUsd" title="Reserva de seguridad para no pasar nunca a gasto de bolsillo" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Alerta (% tope)</strong></span>
              <input class="input set-num-input mono" type="number" min="10" max="95" value="${cfg.cloudBudget.warnPct}" data-res-num="cloudBudget.warnPct" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Carriles Brielu (0–9)</strong></span>
              <input class="input set-num-input mono" type="number" min="1" max="12" value="${cfg.cloudBudget.gcpBrieluLanes}" data-res-num="cloudBudget.gcpBrieluLanes" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Carriles GCP (10+)</strong></span>
              <input class="input set-num-input mono" type="number" min="1" max="16" value="${cfg.cloudBudget.gcpSharedLanes}" data-res-num="cloudBudget.gcpSharedLanes" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Auto-stop L4 (min)</strong></span>
              <input class="input set-num-input mono" type="number" min="5" max="120" value="${cfg.cloudBudget.gpuIdleStopMins}" data-res-num="cloudBudget.gpuIdleStopMins" />
            </label>
          </div>
        </section>
      </div>

      <!-- Cross-tool CLI quick reference -->
      <section class="pf-box">
        <div class="pf-box-head">
          <span class="pf-box-label" style="margin:0;">Uso unificado desde Antigravity, T3 Code y Codex Desktop (<code>cc-run</code> + <code>cc-lease</code>)</span>
          <button type="button" class="btn btn-ghost btn-sm" data-copy-text="${esc(cliExample)}">Copiar comandos</button>
        </div>
        <pre class="pf-code mono text-xs">${esc(cliExample)}</pre>
      </section>
    </div>
  `;
}
