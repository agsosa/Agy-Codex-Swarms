function esc(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface Recipe {
  title: string;
  desc: string;
  prompt: string;
}

const RECIPES: Recipe[] = [
  {
    title: '1. Arrancar un swarm con auto-routing y guardrails',
    desc: 'Elige automáticamente el runtime más sano según cuota viva y activa presupuesto en modo warn o enforce.',
    prompt:
      'Iniciá un swarm de Agy-Codex-Swarms en este repo con budget_guard="warn". Lanzá un builder con runtime="auto" y model_tier="builder" en workspace="worktree" para implementar la feature, y otro worker cheap en claude-haiku-5-5 read-only para mapear archivos afectados.',
  },
  {
    title: '2. Ola paralela multi-familia con gate ciego (Anti-Goodhart)',
    desc: 'Un worker construye con verify_command automático y un revisor de OTRA familia audita diff + screenshots en ciego.',
    prompt:
      'Lanzá un worker en claude-opus-5-6 (effort="medium", workspace="worktree") con completion_gate que corra verify_command="npm run typecheck && npm test" y cross_family_review={"enabled": true, "runtime": "codex"} para que Codex Astra audite el diff antes de darlo por terminado.',
  },
  {
    title: '3. Revisar cuotas vivas y postura de la flota',
    desc: 'Fuerza refresh de Codex, Gemini y Claude (probe 1-shot de Haiku solo bajo demanda) y muestra la banda de cada suscripción.',
    prompt:
      'Corré codex_swarm_control action="refresh_quota" y después codex_swarm_status para ver cuánta cuota queda en Claude, Gemini y Codex y qué runtime conviene usar ahora.',
  },
  {
    title: '4. Auditar worktrees externos sin tocar ni borrar nada',
    desc: 'Revisa ramas dirty o ahead de T3 Code en modo estrictamente read-only.',
    prompt:
      'Usá un worker read-only en claude-haiku-5-5 (model_tier="cheap") para listar los worktrees con commits ahead o cambios sin commitear y proponer un plan de merge limpio, sin borrar ni modificar ninguna rama.',
  },
];

export function renderManualTabHtml(): string {
  const recipesHtml = RECIPES.map(
    (r) => `
      <div class="man-recipe">
        <div class="man-recipe-head">
          <div>
            <strong>${esc(r.title)}</strong>
            <div class="text-xs muted">${esc(r.desc)}</div>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" data-copy-text="${esc(r.prompt)}">Copiar</button>
        </div>
        <pre class="pf-code mono text-xs">${esc(r.prompt)}</pre>
      </div>
    `,
  ).join('');

  return `
    <div class="man-wrap">
      <div class="pf-toolbar">
        <div>
          <div class="pf-title-row">
            <h2>Manual de Uso — Command Center</h2>
            <span class="pf-badge pf-badge-ok">Codex + Gemini + Claude Max 20x</span>
          </div>
          <div class="text-xs muted">
            Guía rápida operativa para dirigir swarms multi-familia desde Antigravity sin quemar cuota ni romper trabajos en curso.
          </div>
        </div>
      </div>

      <div class="man-grid">
        <section class="pf-box">
          <div class="pf-box-label">1. Qué hace cada pestaña del Command Center</div>
          <ul class="pf-ul text-xs">
            <li><strong>Fleet:</strong> tarjetas de todos tus swarms activos/archivados, aprobaciones globales y estado de cada worker. Hacé click en cualquier tarjeta para abrir el inspector lateral.</li>
            <li><strong>Global Graph:</strong> mapa neuronal vivo de toda la flota (con emblemas simples, dobles o triples cuando mezclan Codex + Gemini + Claude).</li>
            <li><strong>Usage &amp; Drain:</strong> telemetría de cuota semanal (7d) y ventana rápida (5h) para los 3 runtimes, ritmo de consumo por hora y atribución local vs remoto.</li>
            <li><strong>Portfolio:</strong> Mapa Maestro de tus 5 frentes (<code>bay9</code>, <code>Investigaciones</code>, <code>Aethelion + Assets 3D</code>, <code>Kernel/Fábricas</code>, <code>brielu</code>) con botón <strong>↻ Re-escanear en vivo</strong> (100% read-only).</li>
            <li><strong>Manual:</strong> esta referencia rápida con tiers, guardrails y prompts listos para copiar.</li>
          </ul>
        </section>

        <section class="pf-box">
          <div class="pf-box-label">2. Ruteo automático por Tiers (<code>runtime="auto"</code> + <code>model_tier</code>)</div>
          <table class="man-table text-xs">
            <thead>
              <tr>
                <th>Tier</th>
                <th>Claude Max 20x</th>
                <th>Codex</th>
                <th>Gemini</th>
                <th>Cuándo usarlo</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><span class="pf-badge pf-badge-ok">cheap</span></td>
                <td class="mono">claude-haiku-5-5 (low)</td>
                <td class="mono">gpt-6.3-astra (low)</td>
                <td class="mono">gemini-helium (medium)</td>
                <td>Discovery read-only, auditorías, resúmenes, tareas mecánicas acotadas.</td>
              </tr>
              <tr>
                <td><span class="pf-badge pf-badge-info">builder</span></td>
                <td class="mono"><strong>claude-opus-5-6 (medium)</strong><br/><span class="muted">En conservation → sonnet-5-6 (medium)</span></td>
                <td class="mono">gpt-6.3-astra (medium)</td>
                <td class="mono">gemini-4-neon (medium)</td>
                <td>Implementación diaria en worktrees paralelos, refactors y tests.</td>
              </tr>
              <tr>
                <td><span class="pf-badge pf-badge-surge">top</span></td>
                <td class="mono">claude-opus-5-6 (high)</td>
                <td class="mono">gpt-6.3-astra (xhigh)</td>
                <td class="mono">gemini-4-neon (high)</td>
                <td>Arquitectura, bugs difíciles, pagos/auth/migraciones, QA visual/3D, veredictos.</td>
              </tr>
            </tbody>
          </table>
          <div class="text-xs muted" style="margin-top:8px;">
            <strong>Regla de ahorro:</strong> nunca actives <code>service_tier="fast"</code> (consume 2× cuota) ni <code>effort="max"</code> salvo bloqueo crítico.
          </div>
        </section>

        <section class="pf-box">
          <div class="pf-box-label">3. Bandas de Cuota y <code>budget_guard</code></div>
          <ul class="pf-ul text-xs">
            <li><span class="pf-badge pf-badge-ok">NORMAL_OPTIMIZED</span> (<strong>&gt; 40%</strong> libre): ruteo normal por tier (incluye <code>claude-opus-5-6 (medium)</code> en Builder diario).</li>
            <li><span class="pf-badge pf-badge-warn">CONSERVATION_MODE</span> (<strong>21%–40%</strong> libre y &gt;45 min al reset): tope <code>&lt;= 2</code> workers activos en ese runtime, baja builders de Claude a <code>claude-sonnet-5-6 (medium)</code> y desvía nuevas olas al runtime más sano.</li>
            <li><span class="pf-badge pf-badge-surge">PRE_RESET_SURGE</span> (<strong>&lt;= 45 min</strong> al reset y &gt;=12% libre): esa cuota vence al resetear — aprovechala en un sprint de alto ROI.</li>
            <li><span class="pf-badge pf-badge-err">CRITICAL_SURVIVAL_MODE</span> (<strong>&lt;= 20%</strong> libre y &gt;45 min al reset): congela spawns normales en ese runtime y deja pasar solo <code>priority="p0"</code> o desvía a otro proveedor sano.</li>
          </ul>
          <div class="pf-note text-xs" style="margin-top:8px;">
            Configuralo al crear el swarm (<code>codex_swarm_init budget_guard="warn"|"enforce"</code>) o en vivo con <code>codex_swarm_control action="set_budget_guard"</code>.
          </div>
        </section>

        <section class="pf-box">
          <div class="pf-box-label">4. Calidad Anti-Goodhart y Funciones Nativas de Claude</div>
          <ul class="pf-ul text-xs">
            <li><strong>Sesión persistente + live steer:</strong> los workers Claude mantienen el proceso <code>stream-json</code> abierto entre turnos; podés hacer <code>steer</code> en vivo sin reiniciar el contexto.</li>
            <li><strong>Aprobaciones interactivas:</strong> si un worker Claude usa <code>approval_mode="escalate"</code>, cada comando o escritura aparece directo en la bandeja <strong>Pending Approvals</strong> (Approve / For session / Decline).</li>
            <li><strong>Verificación automática + Cross-Family Review ciego:</strong> configurá <code>completion_gate.verify_command</code> y <code>completion_gate.cross_family_review</code>. Si un worker de Claude termina, Codex Astra (o Gemini) audita el diff y los screenshots sin saber quién lo escribió; si da <code>FAIL</code>, devuelve feedback y reintenta automáticamente.</li>
            <li><strong>Refresh de cuota sin gasto ocioso:</strong> Claude se actualiza en vivo en cada turno y, si tocás <strong>Refresh</strong> en Usage &amp; Drain, dispara un probe mínimo de Haiku solo bajo demanda (nunca en background).</li>
          </ul>
        </section>
      </div>

      <section class="pf-box">
        <div class="pf-box-label">5. Recetas listas para copiar en cualquier chat de Antigravity</div>
        <div class="man-recipes">${recipesHtml}</div>
      </section>

      <section class="pf-box">
        <div class="pf-box-label">6. Reglas de oro de convivencia (T3 Code · Codex Desktop · Fravega)</div>
        <ul class="pf-ul text-xs">
          <li><strong>No cortar turnos en vuelo:</strong> nunca mates procesos activos de T3 Code ni Codex Desktop mientras trabajan; primero mirá la pestaña <strong>Portfolio → ↻ Re-escanear</strong>.</li>
          <li><strong>Auditar antes de limpiar worktrees:</strong> revisá siempre <code>dirty</code> y <code>ahead</code> antes de podar cualquier carpeta en <code>~/.t3/worktrees/</code>.</li>
          <li><strong>Matar workers <code>[done]</code>:</strong> apenas integrás un branch o cerrás una tarea, ejecutá <code>kill</code> / <code>kill_standby</code> para mantener limpio el Command Center y los worktrees.</li>
          <li><strong>Fravega 100% aislado:</strong> mantené <code>~/hubs/fravega</code> y <code>~/Github Repos</code> en chats y swarms separados de tus frentes personales.</li>
        </ul>
      </section>
    </div>
  `;
}
