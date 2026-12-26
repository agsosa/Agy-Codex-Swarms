# Manual de Uso — Agy-Codex-Swarms (Codex + Gemini + Claude)

Guía rápida y directa para trabajar día a día centralizando tus proyectos desde **Antigravity** usando tus 3 suscripciones juntas (**Codex**, **Gemini** y **Claude Opus 5.6 / Sonnet 5.6 / Haiku 5.5**) con optimización de cuota y worktrees aislados.

---

## 1. Activación inicial (una sola vez)

1. El plugin ya quedó instalado en `~/.gemini/config/plugins/agy-codex-swarms/`.
2. **Reiniciá Antigravity** (o recargá plugins) y verificá que **Agy-Codex-Swarms** esté habilitado en **Plugins**.
3. Vas a ver dos superficies:
   - **Panel lateral por chat (`Codex Swarm`)**: Board con canales (`#main`, `#leads`, `#<team>`, `#overseer`), Members, Progress Reports (imágenes/videos), Inspector con diffs y Grafo Neural en vivo.
   - **Barra izquierda (`Codex Swarms` — Command Center)**: Vista global de **todos** tus proyectos/swarms, aprobaciones pendientes, mapa de flota y **Usage & Drain** unificado para **Codex + Gemini + Claude**.

---

## 2. Cómo se trabaja día a día

En cualquier chat de Antigravity (idealmente **1 chat por frente/proyecto** para no mezclar contextos):

- **Arrancar un frente rápido:**
  > *"Iniciá un swarm en `/ruta/del/repo`. Armá un worker en Claude Sonnet 5.6 para el backend (`src/api/**`) y otro en Codex Astra 6.3 para el frontend (`src/ui/**`) en worktrees separados, con `completion_gate` corriendo tests."*
- **Revisar y mergear:**
  > *"Mostrame el estado del swarm, los diffs (`stat_only`) y si pasan los checks mergeá ambos worktrees."*
- **Modo autónomo / mejora continua (cerebro + cuerpo):**
  - Activá **`/goal`** en el chat de Antigravity y pedí trabajar con **`director-general`** o **`goal-persistent`** usando `Agy-Codex-Swarms` como motor de workers.
  - Regla de oro anti-humo (**Cross-Family Anti-Goodhart**): el que construye NO es el que da el OK final. Ej.: construye **Claude Sonnet/Opus**, valida visual/funcionalmente **Codex Astra 6.3** (visión/video nativo) o **Gemini Neon**.

---

## 3. Qué modelo usar para cada cosa (sin quemar cuota al pedo)

El plugin ya aplica **routing por tiers** y calcula automáticamente la **postura de cuota** en `codex_swarm_status`:

| Nivel | Modelos | Cuándo usarlos |
|---|---|---|
| **Rápido / Barato** | `claude-haiku-5-5` (`low`/`medium`) · `gemini-helium` (`medium`/`high`) | Exploración rápida, búsquedas, scouters, resúmenes, tareas mecánicas con tests claros, monitores. |
| **Builder diario** | `claude-sonnet-5-6` (`medium`) · `gemini-4-neon` (`medium`) · `gpt-6.3-astra` (`medium`/`high`) | Features del día a día, refactors normales, tests, trabajo paralelo en worktrees. |
| **Top tier** | `claude-opus-5-6` (`high`) · `gpt-6.3-astra` (`xhigh` / `ultra`) · `gemini-4-neon` (`high`/`xhigh`) | Arquitectura difícil, bugs duros, pagos/auth/migraciones, shaders/3D, visión/video, merges complejos y juicio final. |

> **Evitar de rutina:** `max` en Claude (consume ~5× más), `/fast` en Codex (2× cuota) y `xhigh` para tareas simples.

---

## 4. Bandas automáticas de cuota (3 suscripciones juntas)

Cada vez que el coordinador consulta `codex_swarm_status`, el fork evalúa tus 3 suscripciones y sugiere el **`Healthiest runtime`**:

- **`NORMAL_OPTIMIZED` (> 40% libre):** routing normal por tiers; matar workers `[done]` ni bien terminan.
- **`CONSERVATION_MODE` (21%–40% libre, > 45 min al reset):** tope `<= 2` workers activos en ese proveedor, bajar tareas rutinarias a Sonnet/Haiku/Neon `medium` y derivar nuevas tareas al proveedor con más margen.
- **`PRE_RESET_SURGE` (<= 45 min al reset y >= 12% libre):** la cuota que no usás se pierde al resetear — aprovecharla a fondo en el cuello de botella de mayor ROI.
- **`CRITICAL_SURVIVAL_MODE` (<= 20% libre, > 45 min al reset):** alerta automática en el board, congelar spawns nuevos en ese runtime y pasar el trabajo a los otros dos proveedores hasta el reset.

---

## 5. Convivencia y migración sin romper T3 Code ni Codex Desktop

- **Cero conflictos con lo que ya está corriendo:**
  - Los worktrees de este fork viven aislados en ramas `agy-codex-swarms/<swarm>/<worker>` (no pisan `~/.t3/worktrees` ni los hilos activos de Codex Desktop).
  - El tracker de cuota detecta automáticamente tus sesiones activas de **T3 Code** (via `~/.claude/projects/`) y **Codex Desktop** (`thread/list`) para atribuir bien el gasto a **"This PC"** vs remoto.
- **Cómo migrar de a poco (sin cortar turnos en vuelo):**
  1. Dejá terminar y mergeá los worktrees abiertos de T3 Code y Codex Desktop antes de cerrarlos.
  2. Abrí **1 chat de Antigravity por frente** (los 5 frentes top del Mapa Maestro) y centralizalos desde el **Command Center**.
  3. Mantené el trabajo de **Fravega** (`~/hubs/fravega` + `~/Github Repos`) en chats/swarms aparte para no mezclar identidad git ni contextos personales.
- **Workloads pesados (UE5 / builds largos / GPU):** seguí delegando los builds pesados por `remote-run` para que tu PC quede liviana.

---

## 6. Comandos rápidos que podés pedirle al coordinador

- *"Listá modelos disponibles y postura de cuota"* → `codex_swarm_models` + `codex_swarm_status`
- *"Reciclá a `@worker` con esta nueva tarea"* → `recycle` (reusa contexto caliente en vez de empezar de cero)
- *"Compactá el contexto de `@worker`"* → `compact` (funciona en Codex, Gemini y Claude `/compact`)
- *"Subí `@worker` a `claude-opus-5-6` effort `high`"* → `set_model` en caliente sin perder historial
- *"Limpiá los workers idle que ya terminaron"* → `kill_standby` (baja a 0 el gasto ocioso)
