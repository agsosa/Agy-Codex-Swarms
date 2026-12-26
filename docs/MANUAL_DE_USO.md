# Manual de Uso — Command Center (Agy-Codex-Swarms)

Guía rápida y directa para trabajar día a día desde **Antigravity** usando tus 3 suscripciones juntas (**Codex**, **Gemini** y **Claude Max 20x**: `Opus 5.6` / `Sonnet 5.6` / `Haiku 5.5`) con auto-ruteo, guardrails de cuota, worktrees aislados y validación ciego cross-family.

> Este mismo manual vive integrado dentro de la pestaña **Manual** del **Command Center** en la barra izquierda de Antigravity.

---

## 1. Activación y Superficies

1. El plugin está instalado en `~/.gemini/config/plugins/agy-codex-swarms/`.
2. **Reiniciá Antigravity** (o recargá plugins) y verificá que **Agy-Codex-Swarms** esté habilitado.
3. Tenés dos superficies nativas:
   - **Panel lateral por chat (`Codex Swarm`)**: Board con canales (`#main`, `#leads`, `#<team>`, `#overseer`), Members, Progress Reports (imágenes/videos), Inspector con diffs y Grafo Neural.
   - **Barra izquierda (`Command Center`)**: Vista global con **7 pestañas**:
     1. **Fleet**: tarjetas de todos los swarms, selector `Guard`, aprobaciones globales (Codex y Claude) y drawer lateral.
     2. **Global Graph**: mapa neuronal de la flota con emblemas simples, dobles (`codex+claude`, `gemini+claude`, `codex+gemini`) y triples (`all3`).
     3. **Usage & Drain**: telemetría unificada 7d + 5h de Codex, Gemini y Claude (con botón **Refresh** on-demand).
     4. **Portfolio**: Mapa Maestro de tus 5 frentes con botón **↻ Re-escanear en vivo** (100% read-only).
     5. **Resources**: telemetría en vivo de PC Local + Google Cloud CPU/L4 + VPS, leases globales (`cc-lease`), runner unificado con cgroups (`cc-run`) y editor en vivo de `compute.json`.
     6. **Settings**: editor en vivo de bandas de cuota, `budget_guard` por defecto, prioridad de runtimes y matrices de modelos (`policy.json`).
     7. **Manual**: guía operativa y recetas copiables en 1 click.

---

## 2. Ruteo por Tiers (`runtime="auto"` + `model_tier`)

Podés elegir runtime/modelo explícito o delegarlo al router automático (`runtime="auto"` + `model_tier="cheap" | "builder" | "top"`):

| Tier (`model_tier`) | Claude Max 20x | Codex | Gemini | Cuándo usarlo |
|---|---|---|---|---|
| **`cheap`** (Rápido / Barato) | `claude-haiku-5-5` (`low`) | `gpt-6.3-astra` (`low`) | `gemini-helium` (`medium`) | Discovery read-only, auditorías, scouters, resúmenes, tareas mecánicas con tests claros. |
| **`builder`** (Builder diario) | **`claude-opus-5-6` (`medium`)**<br>*(en `CONSERVATION_MODE` baja automático a `claude-sonnet-5-6` `medium`)* | `gpt-6.3-astra` (`medium`) | `gemini-4-neon` (`medium`) | Implementación diaria, features en worktrees paralelos, refactors y tests. |
| **`top`** (Top tier) | `claude-opus-5-6` (`high`) | `gpt-6.3-astra` (`xhigh` / `ultra`) | `gemini-4-neon` (`high`) | Arquitectura difícil, bugs duros, pagos/auth/migraciones, shaders/3D, visión/video, merges y veredicto final. |

> **Evitar de rutina:** `effort="max"` en Claude (~5× cuota) y `service_tier="fast"` en Codex (2× cuota).

---

## 3. Bandas Automáticas de Cuota, Forecasting y `budget_guard`

Activá el guardrail en `codex_swarm_init(budget_guard="warn" | "enforce")` o en vivo con `codex_swarm_control(action="set_budget_guard", budget_guard="...")`:

- **`NORMAL_OPTIMIZED` (> 40% libre):** routing normal por tiers (incluye `claude-opus-5-6 (medium)` en Builder diario); matar workers `[done]` ni bien terminan. También se mantiene si la ventana limitante está por resetear dentro del horizonte de surge con saldo > 0% (anti-false-freeze).
- **`CONSERVATION_MODE` (21%–40% libre fuera del horizonte de surge):** tope `<= 2` workers activos en ese runtime, baja builders de Claude a `claude-sonnet-5-6 (medium)` y desvía nuevas olas al runtime más sano (`enforce` re-rutea o bloquea).
- **`PRE_RESET_SURGE` (window-aware, `>= 12%` libre):** usa un horizonte mínimo de **120 min** para ventanas semanales `7d` (evitando perder cuota semanal sin usar) y `preResetWindowMins` exacto (**45 min** por defecto) para ventanas `5h`. Esa cuota vence al resetear — priorizá ese runtime en el cuello de botella de mayor ROI.
- **`CRITICAL_SURVIVAL_MODE` (<= 20% libre fuera del horizonte de surge, o 0% restante):** congela spawns normales en ese runtime (solo deja pasar `priority="p0"` para checkpoints urgentes o desvía a otro runtime sano).
- **Pronóstico de headroom por burn-rate (`forecastFleetHeadroom`):** proyecta cuánto % vencería sin usar (`willExpireUnusedPct`), cuántas horas quedan hasta agotar (`hoursToExhaustion`) y asigna acciones (`SURGE_NOW` / `PACE_NORMAL` / `CONSERVE` / `SWITCH_RUNTIME`) para ordenar runtimes por atractivo real.

---

## 4. Funciones Nativas de Claude & Validación Anti-Goodhart

- **Sesión persistente + live `steer`:** cada worker Claude mantiene un proceso `--input-format stream-json --output-format stream-json` vivo entre turnos para hacer `steer` en caliente sin reiniciar sesión.
- **Aprobaciones interactivas:** con `approval_mode="escalate"`, las escrituras y comandos de Claude llegan directo a **Pending Approvals** (Approve / For session / Decline) usando `--permission-prompt-tool stdio`.
- **Gate ciego Cross-Family (`completion_gate.cross_family_review`):** después de pasar `verify_command`, un revisor read-only de **otra familia** (ej. Codex Astra auditando a Claude, o Claude Opus auditando a Codex) inspecciona diff + artifacts sin saber qué modelo los escribió y devuelve `VERDICT: PASS` o `VERDICT: FAIL` (reintentando automáticamente al autor con el feedback).
- **Cuota Claude sin gasto ocioso:** se actualiza gratis en cada turno vía `rate_limit_event`, y al apretar **Refresh** en **Usage & Drain** dispara un probe mínimo 1-shot de Haiku solo bajo demanda (nunca en background).

---

## 5. Convivencia Segura (T3 Code · Codex Desktop · Fravega)

- **No matar turnos en vuelo:** nunca cierres procesos activos de T3 Code ni Codex Desktop mientras trabajan. Consultá primero **Command Center → Portfolio → ↻ Re-escanear en vivo**.
- **Worktrees aislados:** los worktrees de este sistema usan ramas `agy-codex-swarms/<swarm>/<worker>` y no pisan `~/.t3/worktrees`.
- **Fravega separado:** mantené `~/hubs/fravega` y `~/Github Repos` 100% aparte de tus 5 frentes personales.
- **Cómputo global unificado (`cc-run` + `cc-lease`):** usá `~/.local/bin/cc-run <proyecto> <light|heavy-cpu|heavy-gpu|auto> [--traer <ruta>] [--repo <dir>] -- <cmd...>` desde Antigravity, T3 Code o Codex Desktop.
  - **Pines aislados de `gcp-cpu` + spillover automático a VPS:** `gcp-cpu` separa los carriles por pin de CPU (**`0-9` para Brielu** y **`10-15` para Aethelion / Bay9 / Kernel**) para que ningún proyecto bloquee al otro. Cuando un pin se llena, las cargas compatibles **Node / Go / Python** derraman automáticamente a **Carbon VPS** inyectando `SIN_GOOGLE=1` (mientras `.NET` y Godot se mantienen en `gcp-cpu`).
  - **Hard stop real por créditos promocionales:** `compute.json` rastrea `promoCreditsRemainingUsd`, `promoCreditsSafetyBufferUsd` y `promoCreditsExpiresAt` a través de cambios de mes, ajustando dinámicamente `effectiveMonthlyHardStopUsd` y bloqueando lanzamientos cloud al llegar al buffer o al vencimiento para garantizar gasto 100% cubierto por créditos (sin cargos de bolsillo).
  - **Diagnóstico instantáneo (`cc-lease doctor [--json]`):** inspecciona burn rate (24h, 7d y costo activo $/h), proyección de fin de mes, runway estimado vs fecha de vencimiento de créditos, detección de VMs **GPU L4 / CPU prendidas ociosas**, saturación de swap, espacio libre en disco y colas de espera en pools.
  - **PC local acotada + L4 exclusiva:** cargas locales corren bajo cgroups `systemd-run --user --scope` con `CPUQuota`, `MemoryMax` y `MemorySwapMax=0`; las corridas L4 son exclusivas y requieren `--traer <ruta>` para sincronizar outputs antes del apagado de la VM.

---

## 6. Comandos Rápidos para el Coordinador

- *"Refrescá cuotas y decime el runtime más sano"* → `refresh_quota` + `codex_swarm_status`
- *"Chequeá salud de cómputo, burn rate y VMs ociosas"* → `cc-lease doctor` (o `cc-lease status`) / `codex_swarm_resources`
- *"Activá `budget_guard="enforce"` en este swarm"* → `codex_swarm_control(action="set_budget_guard")`
- *"Lanzá un builder con `runtime="auto"` y `model_tier="builder"` + `cross_family_review`"* → `codex_swarm_add`
- *"Reciclá a `@worker` con esta nueva tarea"* → `recycle`
- *"Compactá a `@worker`"* → `compact` (Codex, Gemini y Claude `/compact`)
- *"Limpiá los workers ociosos"* → `kill_standby`
