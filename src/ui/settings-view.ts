import type { QuotaPolicyConfig, TierModelChoice } from '../server/quota-policy.js';
import type { BudgetGuardMode, ModelTier, WorkerRuntime } from '../server/types.js';

export interface ModelOptionInfo {
  id: string;
  displayName: string;
  efforts: string[];
}

export interface PolicyApiResponse {
  policy: QuotaPolicyConfig;
  defaults: QuotaPolicyConfig;
  filePath: string;
  availableModels: Record<WorkerRuntime, ModelOptionInfo[]>;
}

export interface SettingsViewState {
  loading: boolean;
  saving: boolean;
  data: PolicyApiResponse | null;
  draft: QuotaPolicyConfig | null;
  dirty: boolean;
  error: string | null;
  lastFetchedAt: number;
}

export function createInitialSettingsState(): SettingsViewState {
  return {
    loading: false,
    saving: false,
    data: null,
    draft: null,
    dirty: false,
    error: null,
    lastFetchedAt: 0,
  };
}

export function clonePolicy(p: QuotaPolicyConfig): QuotaPolicyConfig {
  return JSON.parse(JSON.stringify(p)) as QuotaPolicyConfig;
}

const FALLBACK_MODELS: Record<WorkerRuntime, string[]> = {
  claude: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'],
  codex: ['gpt-6.3-astra'],
  gemini: ['gemini-4-neon', 'gemini-helium'],
};

const EFFORTS_BY_RUNTIME: Record<WorkerRuntime, string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'ultra'],
  gemini: ['low', 'medium', 'high', 'xhigh'],
};

const RT_LABEL: Record<WorkerRuntime, string> = {
  claude: 'Claude Max 20x',
  codex: 'Codex',
  gemini: 'Gemini',
};

const TIER_META: Record<ModelTier, { label: string; badge: string; hint: string }> = {
  cheap: { label: 'cheap', badge: 'pf-badge-ok', hint: 'Discovery, auditoría, tareas mecánicas' },
  builder: { label: 'builder', badge: 'pf-badge-info', hint: 'Implementación diaria en worktrees' },
  top: { label: 'top', badge: 'pf-badge-surge', hint: 'Arquitectura, bugs duros, QA/3D, pagos' },
};

function esc(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function modelOptionsFor(
  rt: WorkerRuntime,
  currentModel: string,
  available?: Record<WorkerRuntime, ModelOptionInfo[]>,
): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  const push = (id: string) => {
    const clean = id.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    list.push(clean);
  };
  for (const id of FALLBACK_MODELS[rt]) push(id);
  for (const item of available?.[rt] ?? []) push(item.id);
  push(currentModel);
  return list;
}

function effortOptionsFor(rt: WorkerRuntime, currentEffort: string): string[] {
  const list = [...EFFORTS_BY_RUNTIME[rt]];
  if (currentEffort && !list.includes(currentEffort)) list.push(currentEffort);
  return list;
}

function renderCellSelectors(
  section: 'normalModels' | 'conservationModels' | 'crossFamilyModels',
  rt: WorkerRuntime,
  tier: ModelTier | null,
  choice: TierModelChoice,
  available?: Record<WorkerRuntime, ModelOptionInfo[]>,
): string {
  const models = modelOptionsFor(rt, choice.model, available);
  const efforts = effortOptionsFor(rt, choice.effort);
  const keyBase = tier ? `${section}.${rt}.${tier}` : `${section}.${rt}`;
  return `
    <div class="set-cell">
      <select class="select set-select-model mono" data-set-field="${esc(`${keyBase}.model`)}" aria-label="Modelo ${esc(rt)} ${esc(tier ?? 'review')}">
        ${models.map((m) => `<option value="${esc(m)}"${m === choice.model ? ' selected' : ''}>${esc(m)}</option>`).join('')}
      </select>
      <select class="select set-select-effort mono" data-set-field="${esc(`${keyBase}.effort`)}" aria-label="Effort ${esc(rt)} ${esc(tier ?? 'review')}">
        ${efforts.map((ef) => `<option value="${esc(ef)}"${ef === choice.effort ? ' selected' : ''}>${esc(ef)}</option>`).join('')}
      </select>
    </div>
  `;
}

function renderTierMatrix(
  section: 'normalModels' | 'conservationModels',
  matrix: QuotaPolicyConfig['normalModels'],
  available?: Record<WorkerRuntime, ModelOptionInfo[]>,
): string {
  const rts: WorkerRuntime[] = ['claude', 'codex', 'gemini'];
  const tiers: ModelTier[] = ['cheap', 'builder', 'top'];
  return `
    <div class="set-table-wrap">
      <table class="man-table set-table text-xs">
        <thead>
          <tr>
            <th style="width:155px;">Tier</th>
            ${rts.map((rt) => `<th><span class="pf-rt-${rt}">${esc(RT_LABEL[rt])}</span></th>`).join('')}
          </tr>
        </thead>
        <tbody>
          ${tiers
            .map((tier) => {
              const tm = TIER_META[tier];
              return `
                <tr>
                  <td>
                    <span class="pf-badge ${tm.badge}">${esc(tm.label)}</span>
                    <div class="text-xs muted" style="margin-top:3px;">${esc(tm.hint)}</div>
                  </td>
                  ${rts.map((rt) => `<td>${renderCellSelectors(section, rt, tier, matrix[rt][tier], available)}</td>`).join('')}
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

export function renderSettingsTabHtml(s: SettingsViewState): string {
  if (s.loading && !s.draft) {
    return `
      <div class="pf-empty">
        <div class="pf-empty-title">Cargando configuración de políticas…</div>
        <div class="text-xs muted">Leyendo <code>policy.json</code> desde el servidor MCP.</div>
      </div>
    `;
  }

  if (!s.draft) {
    return `
      <div class="pf-empty">
        <div class="pf-empty-title">No se pudo cargar Settings</div>
        <div class="text-xs muted" style="margin-bottom:10px;">${esc(s.error || 'Sin conexión con ui_policy.')}</div>
        <button type="button" class="btn btn-primary btn-sm" data-settings-reload="1">Reintentar</button>
      </div>
    `;
  }

  const p = s.draft;
  const b = p.bands;
  const avail = s.data?.availableModels;
  const thresholdInverted = b.criticalThresholdPct >= b.conservationThresholdPct;
  const effectiveConsPreview = Math.max(5, Math.min(95, Math.round(b.conservationThresholdPct)));
  const clampedCritPreview = Math.max(1, Math.min(90, effectiveConsPreview - 1));
  const critPct = Math.max(1, Math.min(89, b.criticalThresholdPct));
  const consPct = Math.max(critPct + 1, Math.min(95, b.conservationThresholdPct));
  const consSpan = Math.max(1, consPct - critPct);
  const normSpan = Math.max(1, 100 - consPct);

  const guardDescriptions: Record<BudgetGuardMode, string> = {
    off: 'Solo informativo: no frena ni re-rutea spawns automáticamente.',
    warn: 'Emite alertas en el board y sugiere runtime alternativo cuando un proveedor entra en conservación o crítico.',
    enforce: 'Re-rutea automático a otro runtime sano, aplica tope de workers en conservation, baja builders a Step-Down y congela spawns no-P0 en crítico.',
  };

  const priorityHtml = p.runtimePriority
    .map(
      (rt, idx) => `
      <div class="set-prio-chip">
        <span class="mono muted">#${idx + 1}</span>
        <strong class="pf-rt-${esc(rt)}">${esc(rt.toUpperCase())}</strong>
        <div class="set-prio-btns">
          <button type="button" class="btn btn-ghost btn-sm" data-settings-move-rt="${esc(rt)}" data-dir="-1"${idx === 0 ? ' disabled' : ''} title="Subir prioridad">←</button>
          <button type="button" class="btn btn-ghost btn-sm" data-settings-move-rt="${esc(rt)}" data-dir="1"${idx === p.runtimePriority.length - 1 ? ' disabled' : ''} title="Bajar prioridad">→</button>
        </div>
      </div>
    `,
    )
    .join('');

  return `
    <div class="set-wrap">
      <div class="pf-toolbar">
        <div>
          <div class="pf-title-row">
            <h2>Settings — Cuotas, Guardrails y Ruteo por Tiers</h2>
            ${s.dirty ? '<span class="pf-badge pf-badge-warn">Cambios sin guardar</span>' : '<span class="pf-badge pf-badge-ok">En vivo (sin recompilar)</span>'}
          </div>
          <div class="text-xs muted">
            Persistido en <code class="mono">${esc(s.data?.filePath ?? '~/.gemini/agy-codex-swarms/policy.json')}</code> ·
            Cada guardado impacta al instante en <code>runtime="auto"</code>, <code>model_tier</code>, <code>budget_guard</code> y <code>codex_swarm_status</code>.
          </div>
        </div>
        <div class="pf-toolbar-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-settings-reset="1"${s.saving ? ' disabled' : ''}>Restaurar defaults</button>
          ${s.dirty ? `<button type="button" class="btn btn-sm" data-settings-discard="1"${s.saving ? ' disabled' : ''}>Descartar</button>` : ''}
          <button type="button" class="btn btn-primary btn-sm" data-settings-save="1"${s.saving || !s.dirty ? ' disabled' : ''}>
            ${s.saving ? 'Guardando…' : 'Guardar cambios'}
          </button>
        </div>
      </div>

      ${s.error ? `<div class="pf-warn-banner text-xs">${esc(s.error)}</div>` : ''}

      <div class="man-grid">
        <section class="pf-box">
          <div class="pf-box-label">1. Guardrail Global por Defecto y Prioridad de Desempate</div>
          <div class="set-field-row">
            <label class="set-label" for="set-default-guard">
              <strong><code>budget_guard</code> por defecto</strong>
              <span class="text-xs muted">Se aplica a swarms que no definen su propio guard.</span>
            </label>
            <select id="set-default-guard" class="select" data-set-field="defaultBudgetGuard">
              <option value="off"${p.defaultBudgetGuard === 'off' ? ' selected' : ''}>off (informativo)</option>
              <option value="warn"${p.defaultBudgetGuard === 'warn' ? ' selected' : ''}>warn (avisar en el board)</option>
              <option value="enforce"${p.defaultBudgetGuard === 'enforce' ? ' selected' : ''}>enforce (re-rutear / frenar)</option>
            </select>
          </div>
          <div class="pf-note text-xs" style="margin:8px 0 12px;">${esc(guardDescriptions[p.defaultBudgetGuard] ?? '')}</div>

          <div class="set-label" style="margin-bottom:6px;">
            <strong>Orden de preferencia en <code>runtime="auto"</code></strong>
            <span class="text-xs muted">Desempate cuando dos proveedores tienen la misma banda y margen similar.</span>
          </div>
          <div class="set-prio-row">${priorityHtml}</div>
        </section>

        <section class="pf-box">
          <div class="pf-box-label">2. Bandas Automáticas de Cuota (Umbrales en Vivo)</div>
          <div class="set-band-head">
            <span class="text-xs muted">Escala de cuota libre (0%–100%)</span>
            <span class="pf-badge pf-badge-surge mono set-surge-badge" title="Activa PRE_RESET_SURGE cuando queda cuota sin usar cerca del reset">
              Ventana surge: &lt;= ${b.preResetWindowMins} min · &gt;= ${b.preResetMinRemainingPct}% libre
            </span>
          </div>
          <div class="set-band-bar" title="Distribución de bandas según % libre de cuota">
            <div class="set-band-seg is-crit" style="width:${critPct}%;">≤${critPct}% Crítico</div>
            <div class="set-band-seg is-cons" style="width:${consSpan}%;">≤${consPct}% Conservación</div>
            <div class="set-band-seg is-norm" style="width:${normSpan}%;">&gt;${consPct}% Normal</div>
          </div>
          ${
            thresholdInverted
              ? `<div class="pf-warn-banner set-validation-alert text-xs" role="alert">
                  <strong>Umbrales solapados:</strong> <code>CRITICAL (${b.criticalThresholdPct}%)</code> debe ser menor que <code>CONSERVATION (${b.conservationThresholdPct}%)</code>. Al guardar, el sistema ajusta automáticamente <code>critical &lt; conservation</code> (crítico quedará en <strong>${clampedCritPreview}%</strong>).
                </div>`
              : ''
          }
          <div class="set-num-grid">
            <label class="set-num-item">
              <span class="text-xs"><strong>CONSERVATION</strong> (% libre ≤)</span>
              <input class="input set-num-input mono" type="number" min="5" max="95" value="${b.conservationThresholdPct}" data-set-num="bands.conservationThresholdPct" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>CRITICAL</strong> (% libre ≤)</span>
              <input class="input set-num-input mono" type="number" min="1" max="90" value="${b.criticalThresholdPct}" data-set-num="bands.criticalThresholdPct" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>Tope workers</strong> en conservation</span>
              <input class="input set-num-input mono" type="number" min="1" max="24" value="${b.conservationMaxActiveWorkers}" data-set-num="bands.conservationMaxActiveWorkers" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>PRE_RESET_SURGE</strong> (≤ min)</span>
              <input class="input set-num-input mono" type="number" min="5" max="240" value="${b.preResetWindowMins}" data-set-num="bands.preResetWindowMins" />
            </label>
            <label class="set-num-item">
              <span class="text-xs"><strong>SURGE</strong> (% libre ≥)</span>
              <input class="input set-num-input mono" type="number" min="1" max="95" value="${b.preResetMinRemainingPct}" data-set-num="bands.preResetMinRemainingPct" />
            </label>
          </div>
          <div class="pf-note set-cheatsheet text-xs">
            <strong>Guía rápida de salud:</strong>
            <code>NORMAL</code> (&gt;${consPct}%) usa matriz normal ·
            <code>CONSERVATION</code> (≤${consPct}% y &gt;${b.preResetWindowMins}m) limita a ≤${b.conservationMaxActiveWorkers} workers + Step-Down ·
            <code>CRITICAL</code> (≤${critPct}% y &gt;${b.preResetWindowMins}m) congela no-P0 bajo <code>enforce</code> ·
            <code>PRE_RESET_SURGE</code> (&lt;=${b.preResetWindowMins}m y &gt;=${b.preResetMinRemainingPct}% libre) prioriza el proveedor antes del reset.
          </div>
        </section>
      </div>

      <section class="pf-box">
        <div class="pf-box-label">3. Matriz de Modelos por Tier — Modo Normal (<code>NORMAL_OPTIMIZED</code> / <code>PRE_RESET_SURGE</code>)</div>
        ${renderTierMatrix('normalModels', p.normalModels, avail)}
      </section>

      <section class="pf-box">
        <div class="pf-box-label">4. Matriz de Step-Down — Modo Conservación (<code>CONSERVATION_MODE</code>)</div>
        <div class="text-xs muted" style="margin-bottom:8px;">
          Cuando un proveedor cae por debajo de <strong>${consPct}% libre</strong>, los spawns con <code>runtime="auto"</code> o <code>budget_guard="enforce"</code> bajan automáticamente a estos modelos/efforts.
        </div>
        ${renderTierMatrix('conservationModels', p.conservationModels, avail)}
      </section>

      <section class="pf-box">
        <div class="pf-box-label">5. Revisor Ciego Cross-Family por Defecto (<code>completion_gate.cross_family_review</code>)</div>
        <div class="set-cf-grid">
          ${(['claude', 'codex', 'gemini'] as const)
            .map(
              (rt) => `
              <div class="set-cf-card">
                <div class="text-xs" style="margin-bottom:6px;"><strong class="pf-rt-${rt}">${esc(RT_LABEL[rt])}</strong></div>
                ${renderCellSelectors('crossFamilyModels', rt, null, p.crossFamilyModels[rt], avail)}
              </div>
            `,
            )
            .join('')}
        </div>
      </section>
    </div>
  `;
}
