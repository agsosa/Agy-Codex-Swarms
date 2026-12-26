import type { PortfolioFrontManifest, PortfolioSyncResult } from '../server/portfolio-sync.js';

export type PortfolioFilter = 'all' | 'ready_to_absorb' | 'triage_worktrees' | 'coexist_inflight';

export interface PortfolioViewState {
  loading: boolean;
  refreshing: boolean;
  data: PortfolioSyncResult | null;
  error: string | null;
  filter: PortfolioFilter;
  selectedId: string | null;
  lastFetchedAt: number;
}

export function createInitialPortfolioState(): PortfolioViewState {
  return {
    loading: false,
    refreshing: false,
    data: null,
    error: null,
    filter: 'all',
    selectedId: null,
    lastFetchedAt: 0,
  };
}

function esc(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function statusMeta(status: PortfolioFrontManifest['status']): { cls: string; short: string } {
  if (status === 'ready_to_absorb') return { cls: 'pf-badge-ok', short: 'Listo ya' };
  if (status === 'triage_worktrees') return { cls: 'pf-badge-warn', short: 'Triage' };
  if (status === 'coexist_inflight') return { cls: 'pf-badge-info', short: 'En vuelo T3' };
  if (status === 'coexist_smart') return { cls: 'pf-badge-surge', short: 'Convivencia Codex' };
  return { cls: 'pf-badge-ok', short: 'Absorbido' };
}

function fmtIsoShort(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function bandPillClass(band?: string): string {
  if (band === 'NORMAL_OPTIMIZED') return 'pf-badge-ok';
  if (band === 'PRE_RESET_SURGE') return 'pf-badge-surge';
  if (band === 'CONSERVATION_MODE') return 'pf-badge-warn';
  if (band === 'CRITICAL_SURVIVAL_MODE') return 'pf-badge-err';
  return 'pf-badge-muted';
}

export function renderPortfolioTabHtml(s: PortfolioViewState): string {
  if (s.loading && !s.data) {
    return `
      <div class="pf-empty">
        <div class="pf-empty-title">Cargando Portfolio HQ…</div>
        <div class="text-xs muted">Leyendo el manifiesto maestro en modo solo lectura.</div>
      </div>
    `;
  }

  if (s.error && !s.data?.manifest) {
    return `
      <div class="pf-empty">
        <div class="pf-empty-title">No se pudo cargar Portfolio HQ</div>
        <div class="text-xs muted" style="margin-bottom:10px;">${esc(s.error)}</div>
        <button type="button" class="btn btn-primary btn-sm" data-portfolio-refresh="1">Reintentar</button>
      </div>
    `;
  }

  const manifest = s.data?.manifest;
  if (!manifest) {
    return `
      <div class="pf-empty">
        <div class="pf-empty-title">Sin manifiesto de Portfolio HQ todavía</div>
        <div class="text-xs muted" style="margin-bottom:10px;">
          No se encontró <code>PORTFOLIO_MANIFEST.json</code> en <code>${esc(s.data?.hqDir ?? '~/.gemini/antigravity/scratch/portfolio-hq')}</code>.
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-portfolio-refresh="1">Buscar de nuevo</button>
      </div>
    `;
  }

  const allFronts = [...manifest.fronts].sort((a, b) => a.absorption_order - b.absorption_order);
  const filtered =
    s.filter === 'all'
      ? allFronts
      : s.filter === 'coexist_inflight'
        ? allFronts.filter((f) => f.status === 'coexist_inflight' || f.status === 'coexist_smart')
        : allFronts.filter((f) => f.status === s.filter);
  const selected =
    filtered.find((f) => f.id === s.selectedId) ??
    allFronts.find((f) => f.id === s.selectedId) ??
    filtered[0] ??
    allFronts[0] ??
    null;

  const readyCount = allFronts.filter((f) => f.status === 'ready_to_absorb').length;
  const triageCount = allFronts.filter((f) => f.status === 'triage_worktrees').length;
  const inflightFrontCount = allFronts.filter((f) => f.status === 'coexist_inflight' || f.status === 'coexist_smart').length;
  const totalT3 = allFronts.reduce((acc, f) => acc + (f.external_inflight?.t3_claude_sessions ?? 0), 0);
  const totalCodexExt = allFronts.reduce((acc, f) => acc + (f.external_inflight?.codex_desktop_threads ?? 0), 0);
  const totalWt = allFronts.reduce((acc, f) => acc + (f.worktree_audit?.total ?? 0), 0);
  const totalDirty = allFronts.reduce((acc, f) => acc + (f.worktree_audit?.dirty ?? 0), 0);
  const totalAhead = allFronts.reduce((acc, f) => acc + (f.worktree_audit?.ahead_unmerged ?? 0), 0);

  const lq = (manifest.live_quota_snapshot ?? {}) as Record<
    string,
    { window?: string; remaining_pct?: number | null; resets_in?: string | null; band?: string; five_hour_remaining_pct?: number | null }
  >;

  const quotaCards = (['claude', 'gemini', 'codex'] as const)
    .map((rt) => {
      const q = lq[rt];
      const rem = q?.remaining_pct != null ? `${Math.round(q.remaining_pct)}% libre` : 'sin dato';
      const band = q?.band ?? 'UNKNOWN';
      const extra5h = q?.five_hour_remaining_pct != null ? ` · 5h ${Math.round(q.five_hour_remaining_pct)}%` : '';
      const reset = q?.resets_in ? ` · reset ${q.resets_in}` : '';
      return `
        <div class="pf-qchip">
          <div class="pf-qchip-head">
            <strong class="pf-qchip-rt pf-rt-${rt}">${rt.toUpperCase()}</strong>
            <span class="pf-badge ${bandPillClass(band)}">${esc(band)}</span>
          </div>
          <div class="text-xs mono muted">${esc(q?.window ?? '7d')}: ${esc(rem)}${esc(extra5h)}${esc(reset)}</div>
        </div>
      `;
    })
    .join('');

  const listHtml = filtered
    .map((f) => {
      const sm = statusMeta(f.status);
      const active = selected?.id === f.id;
      const t3 = f.external_inflight?.t3_claude_sessions ?? 0;
      const cdx = f.external_inflight?.codex_desktop_threads ?? 0;
      return `
        <button type="button" class="pf-front-card${active ? ' is-selected' : ''}" data-portfolio-select="${esc(f.id)}">
          <div class="pf-front-top">
            <span class="pf-order mono">#${f.absorption_order}</span>
            <span class="pf-front-name">${esc(f.name)}</span>
            <span class="pf-badge ${sm.cls}">${esc(sm.short)}</span>
          </div>
          <div class="pf-front-sub text-xs muted">${esc(f.category)} · ${esc(f.migration_label)}</div>
          <div class="pf-front-metrics mono text-xs">
            <span class="pf-metric${t3 > 0 ? ' is-info' : ''}">T3: ${t3}</span>
            ${cdx > 0 ? `<span class="pf-metric is-warn">Codex Ext: ${cdx}</span>` : ''}
            <span class="pf-metric">WT: ${f.worktree_audit.total}</span>
            <span class="pf-metric${f.worktree_audit.dirty > 0 ? ' is-warn' : ''}">dirty: ${f.worktree_audit.dirty}</span>
            <span class="pf-metric${f.worktree_audit.ahead_unmerged > 0 ? ' is-accent' : ''}">ahead: ${f.worktree_audit.ahead_unmerged}</span>
          </div>
        </button>
      `;
    })
    .join('');

  const detailHtml = selected
    ? (() => {
        const sm = statusMeta(selected.status);
        const activeDetails = selected.external_inflight?.active_details ?? [];
        const builders = selected.recommended_swarm?.builders ?? [];
        const highlights = selected.worktree_audit?.highlights ?? [];
        return `
          <div class="pf-detail-card">
            <div class="pf-detail-head">
              <div>
                <div class="pf-detail-title-row">
                  <span class="pf-order mono">Orden #${selected.absorption_order}</span>
                  <h3>${esc(selected.name)}</h3>
                  <span class="pf-badge ${sm.cls}">${esc(sm.short)}</span>
                </div>
                <div class="text-xs muted">${esc(selected.category)} · Prioridad #${selected.rank} · ${esc(selected.migration_label)}</div>
              </div>
              <button type="button" class="btn btn-primary btn-sm" data-copy-text="${esc(selected.kickoff_prompt)}">
                Copiar prompt kickoff
              </button>
            </div>

            <div class="pf-detail-grid">
              <div class="pf-box">
                <div class="pf-box-label">Repo &amp; Scope</div>
                <div class="mono text-xs pf-path">${esc(selected.primary_repo)}</div>
                <div class="pf-tags">
                  ${selected.owned_scope.map((sc) => `<span class="pf-tag mono">${esc(sc)}</span>`).join('')}
                </div>
                ${
                  selected.auxiliary_paths && selected.auxiliary_paths.length > 0
                    ? `<div class="text-xs muted" style="margin-top:6px;">Aux: ${selected.auxiliary_paths.map((p) => `<code class="mono">${esc(p)}</code>`).join(', ')}</div>`
                    : ''
                }
                ${
                  selected.compute_offload
                    ? `<div class="pf-note text-xs" style="margin-top:8px;">${esc(selected.compute_offload)}</div>`
                    : ''
                }
              </div>

              <div class="pf-box">
                <div class="pf-box-label">Equipo multi-runtime sugerido</div>
                <div class="pf-team-row"><span class="muted">Lead:</span> <code class="mono">${esc(selected.recommended_swarm.lead)}</code></div>
                <div class="pf-team-row"><span class="muted">Builders:</span> ${builders.map((b) => `<code class="mono">${esc(b)}</code>`).join(' · ')}</div>
                <div class="pf-team-row"><span class="muted">QA cross-family:</span> <code class="mono">${esc(selected.recommended_swarm.qa_cross_family)}</code></div>
                <div class="pf-team-row"><span class="muted">Discovery barato:</span> <code class="mono">${esc(selected.recommended_swarm.cheap_discovery)}</code></div>
              </div>
            </div>

            <div class="pf-box">
              <div class="pf-box-label">Auditoría read-only de Worktrees (${esc(selected.worktree_audit.source)})</div>
              <div class="pf-front-metrics mono text-xs" style="margin-bottom:8px;">
                <span class="pf-metric">Total: ${selected.worktree_audit.total}</span>
                <span class="pf-metric${selected.worktree_audit.dirty > 0 ? ' is-warn' : ''}">Dirty: ${selected.worktree_audit.dirty}</span>
                <span class="pf-metric${selected.worktree_audit.ahead_unmerged > 0 ? ' is-accent' : ''}">Ahead unmerged: ${selected.worktree_audit.ahead_unmerged}</span>
                <span class="pf-metric${selected.external_inflight.t3_claude_sessions > 0 ? ' is-info' : ''}">T3 activos: ${selected.external_inflight.t3_claude_sessions}</span>
                <span class="pf-metric${selected.external_inflight.codex_desktop_threads > 0 ? ' is-warn' : ''}">Codex Desktop: ${selected.external_inflight.codex_desktop_threads}</span>
              </div>
              <ul class="pf-ul text-xs">
                ${highlights.map((h) => `<li>${esc(h)}</li>`).join('')}
              </ul>
              ${
                activeDetails.length > 0
                  ? `<div class="pf-box-label" style="margin-top:10px;">Sesiones T3 activas detectadas (NO tocar hasta que cierren)</div>
                     <div class="pf-tags">${activeDetails.map((d) => `<span class="pf-tag pf-tag-info mono">${esc(d)}</span>`).join('')}</div>`
                  : ''
              }
            </div>

            <div class="pf-box">
              <div class="pf-box-label">Próximo paso seguro (sin absorber todavía)</div>
              <div class="text-xs">${esc(selected.next_action)}</div>
            </div>

            <div class="pf-box">
              <div class="pf-box-head">
                <span class="pf-box-label" style="margin:0;">Prompt de arranque (para cuando decidas absorber)</span>
                <button type="button" class="btn btn-ghost btn-sm" data-copy-text="${esc(selected.kickoff_prompt)}">Copiar</button>
              </div>
              <pre class="pf-code mono text-xs">${esc(selected.kickoff_prompt)}</pre>
            </div>
          </div>
        `;
      })()
    : `<div class="pf-empty">Seleccioná un frente de la lista.</div>`;

  const cp = manifest.guardrails?.shared_compute_policy;
  const sep = manifest.guardrails?.separate_work_context;

  return `
    <div class="pf-wrap">
      <div class="pf-toolbar">
        <div>
          <div class="pf-title-row">
            <h2>Portfolio HQ — Mapa Maestro</h2>
            <span class="pf-badge pf-badge-info">Coexistencia pasiva (read-only)</span>
          </div>
          <div class="text-xs muted">
            Último escaneo: <span class="mono">${esc(fmtIsoShort(s.data?.scannedAt ?? manifest.updated_at))}</span> ·
            No se cierra ni modifica ningún turno activo de T3 Code ni Codex Desktop.
          </div>
        </div>
        <div class="pf-toolbar-actions">
          <button type="button" class="btn btn-primary btn-sm" data-portfolio-refresh="1"${s.refreshing ? ' disabled' : ''}>
            ${s.refreshing ? 'Escaneando…' : '↻ Re-escanear en vivo'}
          </button>
        </div>
      </div>

      ${s.error ? `<div class="pf-warn-banner text-xs">${esc(s.error)}</div>` : ''}

      <div class="pf-kpi-row">
        <div class="pf-kpi">
          <span class="kpi-label">Frentes totales</span>
          <strong class="kpi-val">${allFronts.length}</strong>
          <span class="text-xs muted">${readyCount} listos · ${triageCount} triage · ${inflightFrontCount} en vuelo</span>
        </div>
        <div class="pf-kpi">
          <span class="kpi-label">Sesiones externas activas</span>
          <strong class="kpi-val">${totalT3 + totalCodexExt}</strong>
          <span class="text-xs muted">${totalT3} T3 Claude · ${totalCodexExt} Codex Desktop</span>
        </div>
        <div class="pf-kpi">
          <span class="kpi-label">Worktrees auditados</span>
          <strong class="kpi-val mono">${totalWt}</strong>
          <span class="text-xs muted">${totalDirty} dirty · ${totalAhead} ahead sin mergear</span>
        </div>
        <div class="pf-kpi">
          <span class="kpi-label">Tope nube compartido</span>
          <strong class="kpi-val mono" style="font-size:16px;">${cp ? `USD ${cp.monthly_budget_cap_usd}/mes` : 'Coexistencia'}</strong>
          <span class="text-xs muted">${cp ? `${cp.cpu_vm_total_vcpu} vCPU CPU + ${cp.gpu_reserved_vcpu} vCPU GPU · solo créditos` : 'Absorción pausada por decisión tuya'}</span>
        </div>
      </div>

      <div class="pf-quota-row">${quotaCards}</div>

      <div class="pf-filter-row">
        <div class="filter-pills" role="tablist" aria-label="Filtrar frentes del portfolio">
          <button type="button" class="filter-pill${s.filter === 'all' ? ' active' : ''}" data-portfolio-filter="all">Todos <span class="cnt">${allFronts.length}</span></button>
          <button type="button" class="filter-pill${s.filter === 'ready_to_absorb' ? ' active' : ''}" data-portfolio-filter="ready_to_absorb">Listos ya <span class="cnt">${readyCount}</span></button>
          <button type="button" class="filter-pill${s.filter === 'triage_worktrees' ? ' active' : ''}" data-portfolio-filter="triage_worktrees">Triage <span class="cnt">${triageCount}</span></button>
          <button type="button" class="filter-pill${s.filter === 'coexist_inflight' ? ' active' : ''}" data-portfolio-filter="coexist_inflight">En vuelo T3 <span class="cnt">${inflightFrontCount}</span></button>
        </div>
      </div>

      <div class="pf-split">
        <div class="pf-list">${listHtml || '<div class="pf-empty text-xs muted">Sin frentes en este filtro.</div>'}</div>
        <div class="pf-detail">${detailHtml}</div>
      </div>

      ${
        cp
          ? `<div class="pf-box">
              <div class="pf-box-label">${esc(cp.title)}</div>
              <div class="pf-front-metrics mono text-xs" style="margin-bottom:6px;">
                <span class="pf-metric is-info">CPU VM: ${cp.cpu_vm_total_vcpu} vCPU (${Object.entries(cp.cpu_split).map(([k, v]) => `${esc(k)} ${v}`).join(' / ')})</span>
                <span class="pf-metric is-accent">Reserva GPU: ${cp.gpu_reserved_vcpu} vCPU</span>
                <span class="pf-metric is-warn">Tope: USD ${cp.monthly_budget_cap_usd}/mes (solo créditos)</span>
              </div>
              <div class="text-xs muted">${esc(cp.gpu_plan)} · ${esc(cp.funding_rule)} ${esc(cp.safety_rule)}</div>
            </div>`
          : ''
      }

      ${
        sep
          ? `<div class="pf-isolation-bar text-xs">
              <strong>Aislamiento estricto — ${esc(sep.name)}:</strong> ${esc(sep.rule)}
              <span class="mono muted">(${sep.paths.map((p) => esc(p)).join(', ')})</span>
            </div>`
          : ''
      }
    </div>
  `;
}
