function esc(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface Recipe {
  num: string;
  title: string;
  tag: string;
  desc: string;
  prompt: string;
}

const RECIPES: Recipe[] = [
  {
    num: '01',
    title: 'Arrancar un swarm con auto-routing y guardrails',
    tag: 'runtime="auto"',
    desc: 'Elige automáticamente el runtime más sano según cuota viva y activa presupuesto en modo warn o enforce.',
    prompt:
      'Iniciá un swarm de Agy-Codex-Swarms en este repo con budget_guard="warn". Lanzá un builder con runtime="auto" y model_tier="builder" en workspace="worktree" para implementar la feature, y otro worker cheap en claude-haiku-5-5 read-only para mapear archivos afectados.',
  },
  {
    num: '02',
    title: 'Ola multi-familia con gate ciego (Anti-Goodhart)',
    tag: 'cross_family_review',
    desc: 'Un worker construye con verify_command automático y un revisor de OTRA familia audita diff + screenshots en ciego.',
    prompt:
      'Lanzá un worker en claude-opus-5-6 (effort="medium", workspace="worktree") con completion_gate que corra verify_command="npm run typecheck && npm test" y cross_family_review={"enabled": true, "runtime": "codex"} para que Codex Astra audite el diff antes de darlo por terminado.',
  },
  {
    num: '03',
    title: 'Revisar cuotas vivas y postura de la flota',
    tag: 'refresh_quota',
    desc: 'Fuerza refresh de Codex, Gemini y Claude (probe 1-shot de Haiku solo bajo demanda) y muestra la banda de cada suscripción.',
    prompt:
      'Corré codex_swarm_control action="refresh_quota" y después codex_swarm_status para ver cuánta cuota queda en Claude, Gemini y Codex y qué runtime conviene usar ahora.',
  },
  {
    num: '04',
    title: 'Auditar worktrees externos sin tocar ni borrar nada',
    tag: 'read-only',
    desc: 'Revisa ramas dirty o ahead de T3 Code en modo estrictamente read-only antes de decidir cualquier merge.',
    prompt:
      'Usá un worker read-only en claude-haiku-5-5 (model_tier="cheap") para listar los worktrees con commits ahead o cambios sin commitear y proponer un plan de merge limpio, sin borrar ni modificar ninguna rama.',
  },
  {
    num: '05',
    title: 'Ola PRE_RESET_SURGE en gemini-4-neon (xhigh) antes del reset',
    tag: 'PRE_RESET_SURGE',
    desc: 'Aprovecha la cuota remanente antes de que venza el ciclo lanzando una ola en paralelo con worktrees disjuntos y verify_command.',
    prompt:
      'Corré codex_swarm_status para confirmar que Gemini está en PRE_RESET_SURGE (<= 45 min del reset y >= 12% libre). Lanzá un batch paralelo con gemini-4-neon (effort="xhigh", workspace="worktree", owned_files disjuntos) sobre los cuellos de botella de mayor ROI con completion_gate.verify_command y matá workers [done] apenas se integren.',
  },
  {
    num: '06',
    title: 'Despacho seguro cross-tool con cc-run + --traer + cc-lease status',
    tag: 'cc-run · cc-lease',
    desc: 'Serializa builds/tests y turnos de GPU L4 entre Antigravity, T3 Code y Codex Desktop respetando cgroups locales y tope de créditos.',
    prompt:
      'Consultá primero ~/.local/bin/cc-lease status para ver pools, pines 0-9/10-15 y saldo de créditos. Despachá cargas pesadas con ~/.local/bin/cc-run <proyecto> heavy-cpu --repo <dir> -- <cmd>, pruebas locales acotadas con ~/.local/bin/cc-run <proyecto> light -- <cmd>, y corridas L4 exclusivas con ~/.local/bin/cc-run mmorpg-assets-3d heavy-gpu --traer <relpath> --repo <dir> -- <cmd>.',
  },
];

export function renderManualTabHtml(): string {
  const recipesHtml = RECIPES.map(
    (r) => `
      <article class="man-recipe">
        <div class="man-recipe-head">
          <div class="man-recipe-title-col">
            <div class="man-recipe-meta">
              <span class="man-num mono">${esc(r.num)}</span>
              <strong class="man-recipe-title">${esc(r.title)}</strong>
              <span class="pf-tag mono">${esc(r.tag)}</span>
            </div>
            <div class="text-xs muted">${esc(r.desc)}</div>
          </div>
          <button type="button" class="btn btn-primary btn-sm man-copy-btn" data-copy-text="${esc(r.prompt)}">Copiar</button>
        </div>
        <pre class="pf-code mono text-xs">${esc(r.prompt)}</pre>
      </article>
    `,
  ).join('');

  return `
    <div class="man-wrap">
      <header class="man-hero">
        <div class="man-hero-top">
          <div>
            <div class="pf-title-row">
              <h2>Manual de Uso — Command Center</h2>
              <span class="pf-badge pf-badge-ok">Codex + Gemini + Claude Max 20x</span>
            </div>
            <p class="man-hero-sub text-xs muted">
              Guía operativa rápida para dirigir swarms multi-familia desde Antigravity sin quemar cuota ni interrumpir trabajos activos.
            </p>
          </div>
          <nav class="man-toc" aria-label="Secciones del manual">
            <button type="button" class="man-toc-btn" data-man-jump="man-tiers">Modelos &amp; Tiers</button>
            <button type="button" class="man-toc-btn" data-man-jump="man-quotas">Bandas &amp; Guard</button>
            <button type="button" class="man-toc-btn" data-man-jump="man-compute">Compute Broker</button>
            <button type="button" class="man-toc-btn" data-man-jump="man-tabs">Pestañas &amp; Claude</button>
            <button type="button" class="man-toc-btn" data-man-jump="man-recipes">Recetas</button>
            <button type="button" class="man-toc-btn" data-man-jump="man-rules">Convivencia</button>
          </nav>
        </div>
      </header>

      <!-- 1. Full-width Models & Tiers matrix (never cramped or clipped) -->
      <section id="man-tiers" class="man-card">
        <div class="man-card-head" style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <div>
            <div class="pf-box-label" style="margin-bottom:2px;">1. Ruteo automático por Tiers</div>
            <div class="text-xs muted">
              Combiná <code>runtime="auto"</code> + <code>model_tier="cheap" | "builder" | "top"</code> para elegir el runtime más sano y el modelo justo para cada tarea.
            </div>
          </div>
          <button type="button" class="btn btn-sm" data-center-view="settings">Editar en Settings →</button>
        </div>

        <div class="man-table-wrap">
          <table class="man-table">
            <thead>
              <tr>
                <th class="col-tier">Tier</th>
                <th class="col-claude"><span class="man-rt-dot dot-claude"></span>Claude Max 20x</th>
                <th class="col-codex"><span class="man-rt-dot dot-codex"></span>Codex</th>
                <th class="col-gemini"><span class="man-rt-dot dot-gemini"></span>Gemini</th>
                <th class="col-use">Cuándo usarlo</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="col-tier">
                  <span class="pf-badge pf-badge-ok">cheap</span>
                  <div class="man-tier-sub muted">Rápido / Barato</div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-claude mono">claude-haiku-5-5 <span class="man-eff">low</span></div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-codex mono">gpt-6.3-astra <span class="man-eff">low</span></div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-gemini mono">gemini-helium <span class="man-eff">medium</span></div>
                </td>
                <td class="col-use">Discovery read-only, auditorías de worktrees, scouters, resúmenes y tareas mecánicas acotadas.</td>
              </tr>
              <tr>
                <td class="col-tier">
                  <span class="pf-badge pf-badge-info">builder</span>
                  <div class="man-tier-sub muted">Builder diario</div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-claude mono"><strong>claude-opus-5-6</strong> <span class="man-eff">medium</span></div>
                  <div class="man-stepdown text-xs muted">En <code>CONSERVATION_MODE</code> → <code>claude-sonnet-5-6 (medium)</code></div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-codex mono">gpt-6.3-astra <span class="man-eff">medium</span></div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-gemini mono">gemini-4-neon <span class="man-eff">medium</span></div>
                </td>
                <td class="col-use">Implementación diaria en worktrees paralelos, features, refactors y tests.</td>
              </tr>
              <tr>
                <td class="col-tier">
                  <span class="pf-badge pf-badge-surge">top</span>
                  <div class="man-tier-sub muted">Máxima calidad</div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-claude mono">claude-opus-5-6 <span class="man-eff">high</span></div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-codex mono">gpt-6.3-astra <span class="man-eff">xhigh</span></div>
                </td>
                <td class="col-model">
                  <div class="man-model-pill is-gemini mono">gemini-4-neon <span class="man-eff">high</span></div>
                </td>
                <td class="col-use">Arquitectura difícil, bugs complejos, pagos/auth/migraciones, shaders/3D, QA visual/video y veredictos finales.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="man-callout text-xs">
          <strong>Regla de ahorro:</strong> evitá <code>service_tier="fast"</code> en Codex (consume 2× cuota) y <code>effort="max"</code> en Claude (~5× cuota) salvo bloqueo crítico.
        </div>
      </section>

      <!-- 2. Visual Quota Bands & budget_guard -->
      <section id="man-quotas" class="man-card">
        <div class="man-card-head" style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <div>
            <div class="pf-box-label" style="margin-bottom:2px;">2. Bandas automáticas de cuota y <code>budget_guard</code></div>
            <div class="text-xs muted">
              Cambialo por swarm desde <strong>Guard: off | warn | enforce</strong> en <strong>Fleet</strong>/Drawer, o ajustá el default y los porcentajes globalmente en <strong>Settings</strong>.
            </div>
          </div>
          <button type="button" class="btn btn-sm" data-center-view="settings">Editar bandas en Settings →</button>
        </div>

        <div class="man-band-grid">
          <div class="man-band is-ok">
            <div class="man-band-head">
              <span class="pf-badge pf-badge-ok">NORMAL_OPTIMIZED</span>
              <span class="mono text-xs muted">&gt; 40% libre</span>
            </div>
            <p class="text-xs">Ruteo normal por tier (incluye <code>claude-opus-5-6 (medium)</code> en Builder diario). Matar workers <code>[done]</code> al terminar.</p>
          </div>
          <div class="man-band is-warn">
            <div class="man-band-head">
              <span class="pf-badge pf-badge-warn">CONSERVATION_MODE</span>
              <span class="mono text-xs muted">21%–40% · &gt;45m</span>
            </div>
            <p class="text-xs">Tope <code>&lt;= 2</code> workers activos en ese runtime, baja builders de Claude a <code>claude-sonnet-5-6 (medium)</code> y desvía olas al runtime más sano.</p>
          </div>
          <div class="man-band is-surge">
            <div class="man-band-head">
              <span class="pf-badge pf-badge-surge">PRE_RESET_SURGE</span>
              <span class="mono text-xs muted">&lt;=45m · &gt;=12%</span>
            </div>
            <p class="text-xs">Esa cuota vence al resetear — el router prioriza ese proveedor para aprovecharla en el cuello de botella de mayor ROI.</p>
          </div>
          <div class="man-band is-err">
            <div class="man-band-head">
              <span class="pf-badge pf-badge-err">CRITICAL_SURVIVAL</span>
              <span class="mono text-xs muted">&lt;= 20% · &gt;45m</span>
            </div>
            <p class="text-xs">Congela spawns normales en ese runtime bajo <code>enforce</code>; solo deja pasar <code>priority="p0"</code> o desvía a un proveedor sano.</p>
          </div>
        </div>
      </section>

      <!-- 3. Compute Broker (cc-run + cc-lease) Node Topology -->
      <section id="man-compute" class="man-card">
        <div class="man-card-head">
          <div>
            <div class="pf-box-label" style="margin-bottom:2px;">3. Compute Broker (<code>cc-run</code> + <code>cc-lease</code>)</div>
            <div class="text-xs muted">
              Despacho unificado de builds, tests y renders entre Antigravity, T3 Code y Codex Desktop usando <code>compute.json</code> + <code>leases.json</code> compartidos.
            </div>
          </div>
          <button type="button" class="btn btn-sm" data-center-view="resources">Abrir Resources →</button>
        </div>

        <div class="man-compute-grid">
          <div class="man-band is-info">
            <div class="man-band-head">
              <span class="pf-badge pf-badge-info">GCP CPU 16 vCPU</span>
              <span class="mono text-xs muted">0-9 · 10-15</span>
            </div>
            <p class="text-xs"><strong>GCP CPU 16 vCPU:</strong> <code>0-9</code> Brielu (10 vCPU) · <code>10-15</code> Aethelion / bay9 / Kernel (6 vCPU). Leases separados por pin bajo tope USD 200/mes solo créditos.</p>
          </div>
          <div class="man-band is-surge">
            <div class="man-band-head">
              <span class="pf-badge pf-badge-surge">GPU L4 exclusiva</span>
              <span class="mono text-xs muted">--traer</span>
            </div>
            <p class="text-xs"><strong>GPU L4 exclusiva Aethelion</strong> por demanda con <code>--traer &lt;relpath&gt;</code> obligatorio para preservar outputs antes del auto-apagado idle.</p>
          </div>
          <div class="man-band is-warn">
            <div class="man-band-head">
              <span class="pf-badge pf-badge-warn">Carbon VPS spill</span>
              <span class="mono text-xs muted">fallback</span>
            </div>
            <p class="text-xs"><strong>Carbon VPS spill</strong> para desbordar cargas secundarias cuando la PC local o los carriles GCP están ocupados (configurable por proyecto).</p>
          </div>
          <div class="man-band is-ok">
            <div class="man-band-head">
              <span class="pf-badge pf-badge-ok">PC Local cgroups</span>
              <span class="mono text-xs muted">MemorySwapMax=0</span>
            </div>
            <p class="text-xs"><strong>PC Local <code>systemd-run</code> cgroups</strong> con <code>CPUQuota</code>, <code>MemoryMax</code> y <code>MemorySwapMax=0</code> para proteger la fluidez del escritorio y el IDE.</p>
          </div>
        </div>

        <div class="man-callout text-xs">
          <strong>Chequeo rápido:</strong> corré <code>~/.local/bin/cc-lease status</code> para inspeccionar leases activos, colas y presupuesto efectivo antes de despachar con <code>~/.local/bin/cc-run</code>.
        </div>
      </section>

      <!-- 4. Two balanced wider cards: Command Center Tabs + Claude & Anti-Goodhart -->
      <div id="man-tabs" class="man-two-col">
        <section class="man-card">
          <div class="pf-box-label">4. Qué hace cada pestaña del Command Center</div>
          <div class="man-feature-list">
            <div class="man-feature-row">
              <button type="button" class="man-tab-jump" data-center-view="cards">Fleet</button>
              <span class="text-xs">Tarjetas de swarms activos/archivados, selector <code>Guard</code>, aprobaciones globales y drawer inspector lateral.</span>
            </div>
            <div class="man-feature-row">
              <button type="button" class="man-tab-jump" data-center-view="graph">Global Graph</button>
              <span class="text-xs">Mapa neuronal vivo con emblemas simples, dobles (<code>codex+claude</code>, <code>gemini+claude</code>, <code>codex+gemini</code>) y tríada <code>all3</code>.</span>
            </div>
            <div class="man-feature-row">
              <button type="button" class="man-tab-jump" data-center-view="usage">Usage &amp; Drain</button>
              <span class="text-xs">Cuota semanal (7d) y ventana rápida (5h) de Codex, Gemini y Claude, ritmo por hora y atribución local vs remoto.</span>
            </div>
            <div class="man-feature-row">
              <button type="button" class="man-tab-jump" data-center-view="portfolio">Portfolio</button>
              <span class="text-xs">Mapa Maestro de tus 5 frentes + política compartida de vCPU/L4/créditos con botón <strong>↻ Re-escanear en vivo</strong> (read-only).</span>
            </div>
            <div class="man-feature-row">
              <button type="button" class="man-tab-jump" data-center-view="resources">Resources</button>
              <span class="text-xs">Telemetría en vivo de tu PC + Google Cloud CPU/L4 + VPS, presupuestos, runner unificado con cgroups (<code>cc-run</code>), leases globales (<code>cc-lease</code>) y asignación editable por proyecto (<code>compute.json</code>).</span>
            </div>
            <div class="man-feature-row">
              <button type="button" class="man-tab-jump" data-center-view="settings">Settings</button>
              <span class="text-xs">Editor en vivo de bandas de cuota, <code>budget_guard</code> por defecto, prioridad de runtimes y matriz de modelos por tier (guardado en <code>policy.json</code> sin recompilar).</span>
            </div>
            <div class="man-feature-row">
              <span class="man-tab-jump is-static">Manual</span>
              <span class="text-xs">Esta guía operativa integrada con tiers, guardrails y prompts copiables en 1 click.</span>
            </div>
          </div>
        </section>

        <section class="man-card">
          <div class="pf-box-label">5. Calidad Anti-Goodhart y Funciones Nativas de Claude</div>
          <div class="man-feature-list">
            <div class="man-kv-row">
              <strong>Sesión persistente + live steer</strong>
              <div class="text-xs muted">Los workers Claude mantienen el proceso <code>stream-json</code> abierto entre turnos; podés enviar <code>steer</code> en vivo sin reiniciar el contexto.</div>
            </div>
            <div class="man-kv-row">
              <strong>Aprobaciones interactivas (<code>stdio</code>)</strong>
              <div class="text-xs muted">Con <code>approval_mode="escalate"</code>, comandos y escrituras de Claude llegan directo a <strong>Pending Approvals</strong> (Approve / For session / Decline).</div>
            </div>
            <div class="man-kv-row">
              <strong>Gate ciego Cross-Family</strong>
              <div class="text-xs muted">Con <code>completion_gate.verify_command</code> + <code>cross_family_review</code>, otra familia audita diff y screenshots sin saber el autor y reintenta en <code>FAIL</code>.</div>
            </div>
            <div class="man-kv-row">
              <strong>Refresh de cuota sin gasto ocioso</strong>
              <div class="text-xs muted">Claude reporta cuota gratis en cada turno y el botón <strong>Refresh</strong> dispara un probe mínimo de Haiku solo bajo demanda (nunca en background).</div>
            </div>
          </div>
        </section>
      </div>

      <!-- 5. Copyable Recipes -->
      <section id="man-recipes" class="man-card">
        <div class="pf-box-label">6. Recetas listas para copiar en cualquier chat de Antigravity</div>
        <div class="man-recipes">${recipesHtml}</div>
      </section>

      <!-- 6. Coexistence Rules -->
      <section id="man-rules" class="man-card">
        <div class="pf-box-label">7. Reglas de oro de convivencia (T3 Code · Codex Desktop · Fravega)</div>
        <div class="man-rules-grid">
          <div class="man-rule">
            <strong>No cortar turnos en vuelo</strong>
            <div class="text-xs muted">Nunca mates procesos activos de T3 Code ni Codex Desktop mientras trabajan; chequeá primero <strong>Portfolio → ↻ Re-escanear</strong>.</div>
          </div>
          <div class="man-rule">
            <strong>Auditar antes de podar worktrees</strong>
            <div class="text-xs muted">Revisá siempre <code>dirty</code> y <code>ahead</code> antes de borrar cualquier carpeta en <code>~/.t3/worktrees/</code>.</div>
          </div>
          <div class="man-rule">
            <strong>Matar workers <code>[done]</code></strong>
            <div class="text-xs muted">Apenas integrás un branch o cerrás una tarea, corré <code>kill</code> / <code>kill_standby</code> para mantener limpio el Command Center.</div>
          </div>
          <div class="man-rule">
            <strong>Fravega 100% aislado</strong>
            <div class="text-xs muted">Mantené <code>~/hubs/fravega</code> y <code>~/Github Repos</code> en chats y swarms aparte de tus frentes personales.</div>
          </div>
        </div>
      </section>
    </div>
  `;
}
