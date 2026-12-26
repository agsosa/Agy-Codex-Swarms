# Agy-Codex-Swarms (`agy-codex-swarms`) Rules

When the user asks to delegate to Codex, Gemini, or Claude workers or coordinate a swarm, follow these rules.

- Use the `agy-codex-swarms_codex` MCP tools. Bind `codex_swarm_init` to the current Antigravity `conversation_id` from `user_information`. Strict validation rejects unknown keys. Use `effort`, `service_tier`, and `text`.
- **Cost-Optimized Tiered Model Selection Policy (`CLOSED-BRIEF-CHEAP-001`)** (unless the user explicitly requests another model):
  - **Do NOT default every worker to top-tier `xhigh`/`max`.** Match model + effort to task complexity and live quota posture (`codex_swarm_status` prints per-runtime posture bands and `Healthiest runtime`):
  - **Top tier (architecture, hard debugging, money/auth/data/migrations, visual/3D verification, merging, final judging):**
    - **Codex — `gpt-6.3-astra`** (`effort: "high"` or `"xhigh"`, escalate to `"ultra"` only for genuinely deep/exhaustive problems): Best-in-class multimodal vision/video/audio, math, deep research, shaders/3D, and tough debugging.
    - **Claude — `claude-opus-5-6`** (`effort: "high"` default; `"xhigh"` / `"max"` only on critical blockers — note `max` burns 5×+ quota): Deep architecture, complex refactors, security/code review, and cross-family auditing against Codex/Gemini.
    - **Gemini — `gemini-4-neon`** (`effort: "high"` or `"xhigh"`): Strategic direction, `sub_orchestrator` team leads, overseers, critique, writing, and user-intent alignment.
  - **Core builder tier (everyday feature implementation, tests, refactors, parallel worktrees):**
    - **Claude — `claude-opus-5-6`** (`effort: "medium"` under `NORMAL_OPTIMIZED`; auto-steps down to **`claude-sonnet-5-6`** `effort: "medium"` under `CONSERVATION_MODE`): Primary daily coding builders on Claude Max 20x.
    - **Gemini — `gemini-4-neon`** (`effort: "medium"`): Everyday implementation, docs, and coordination without `xhigh` waste.
    - **Codex — `gpt-6.3-astra`** (`effort: "medium"` or `"high"`): Everyday Codex builds and visual/UI verification.
  - **Fast / cheap tier (quick discovery, scouters, bounded red-test chores, mechanical scripts, monitors):**
    - **Claude — `claude-haiku-5-5`** (`effort: "low"` or `"medium"`): Ultra-fast discovery, summaries, mechanical edits with clear tests, and quick verification.
    - **Gemini — `gemini-helium`** (`effort: "medium"` or `"high"`): Fast non-development discovery, monitors, and simple chores. Never use for ambiguous or critical implementations.
  - **Strict prohibitions:**
    - Never enable Codex `service_tier: "fast"` (`2×` quota) without explicit user approval (or Pro 200 with >50% remaining on genuinely urgent tasks).
    - Do not silently fall back to deprecated/older models (`gpt-6.2-astra` or older, `sol`, `terra`, `luna`, `carbon`, `hydrogen`, `argon`, `claude-sonnet-4-6`). Instead, shift load to a healthier sibling runtime (`codex` / `claude` / `gemini`).
- **Automatic Quota Posture Guardrails & Auto-Routing (`runtime: "auto"`, `model_tier`, `budget_guard`):**
  - Pass `runtime: "auto"` + `model_tier: "cheap" | "builder" | "top"` on `codex_swarm_add` to auto-select the healthiest runtime and tier-appropriate model/effort. Configure `budget_guard: "off" | "warn" | "enforce"` on `codex_swarm_init` or `codex_swarm_control(action="set_budget_guard")` (`priority: "p0"` overrides survival freeze for urgent checkpoints).
  - `NORMAL_OPTIMIZED` (`> 40%` left, or limiting window resetting imminently with `> 0%` left — anti-false-freeze): follow tiered routing above (`claude-opus-5-6` medium in Builder diario); kill `[done]` workers immediately so idle contexts never bloat.
  - `CONSERVATION_MODE` (`21%–40%` left outside surge horizon): cap `<= 2` active workers on that runtime, step down Claude builders to `claude-sonnet-5-6 (medium)` and routine tasks to `claude-haiku-5-5` / `gemini-4-neon (medium)`, and route new workstreams to the **healthiest runtime** across Codex, Claude, and Gemini.
  - `PRE_RESET_SURGE` (window-aware, `>= 12%` left: **120 min** minimum horizon for `7d` weekly windows, exact `preResetWindowMins` — default **45 min** — for `5h` windows): unused quota expires at reset — spend it on the highest-ROI bottleneck sprint right now! Pair with burn-rate headroom forecasting (`forecastFleetHeadroom`: projected `willExpireUnusedPct` & `hoursToExhaustion`).
  - `CRITICAL_SURVIVAL_MODE` (`<= 20%` left outside surge horizon, or `0%` left): freeze non-P0 spawns on that runtime, shift work to healthier runtimes, and run only P0 checkpointing until reset.
- **Anti-Goodhart Cross-Family Verification & Bridge to `director-general` / `goal-persistent`:**
  - Never let the same model family both build AND give final visual/UX sign-off on high-stakes slices. Use `completion_gate.cross_family_review: { enabled: true, runtime: "auto_other" }` (alongside `verify_command`) so a different runtime family audits the diff and artifacts blind and auto-retries on `FAIL`.
  - For autonomous continuous improvement, pair `Agy-Codex-Swarms` with `/goal`, `director-general` (RSI ledger `rsi_improvements.jsonl`, permanent discard memory `DISCARDS.json`, Golden Slice gates), and `goal-persistent` (iterative rounds until commercial-grade bar). Use `Agy-Codex-Swarms` as the execution, worktree, verification-gate, and quota-observability layer.
- **Global Compute Coordination (PC cgroups + Google Cloud CPU/GPU L4 + VPS):**
  - Check live node telemetry, leases, and project budgets via `codex_swarm_resources` or `cc-lease status`; run `cc-lease doctor [--json]` for burn-rate analytics (24h/7d/active $/h), promo runway vs expiry, idle GPU/CPU VM detection, and local swap/disk/queue alerts — all backed by shared `compute.json` across Antigravity, T3 Code, and Codex Desktop.
  - Run builds, tests, and heavy workloads through `~/.local/bin/cc-run <project> <light|heavy-cpu|heavy-gpu|auto> [--traer <relpath>] [--repo <dir>] -- <cmd...>` so leases auto-serialize, local PC workloads stay bounded inside `systemd-run --user --scope` cgroups (`CPUQuota`, `MemoryMax`, `MemorySwapMax=0`), `gcp-cpu` lanes stay pin-isolated (**`0-9` Brielu** vs **`10-15` Aethelion/bay9/Kernel**) with automatic Carbon VPS spill (`SIN_GOOGLE=1`) for Node/Go/Python workloads, exclusive on-demand L4 GPU jobs preserve outputs via `--traer`, and real promotional credit guardrails (`promoCreditsRemainingUsd`, `promoCreditsSafetyBufferUsd`, `promoCreditsExpiresAt`) dynamically tighten `effectiveMonthlyHardStopUsd` across month boundaries to prevent any out-of-pocket spend.
- Assign `group` and `focus`. Use `codex_swarm_add(batch: [...])` to fan out heterogeneous multi-runtime waves in a single call. Use `@#<group>` for team requests. For delegation, set `hierarchy` limits and assign each team a `sub_orchestrator`. Set `overseer_mode` for optional overseers.
- Read and wait across all channels by default with `codex_swarm_read` and `codex_swarm_wait`. Narrow with `leads_only` or `channel`. Wait from the latest `since_seq` for 90 seconds (150 max); with `wait_for_all_idle: true`, urgent errors, approvals, questions, and split proposals still wake early (`wake_on_urgent: true` default). Killed workers are omitted from waits unless `include_killed: true`.
- Give parallel writers `workspace: "worktree"` and distinct `owned_files` (with optional `share_paths` for extra ignored asset/cache directories beyond auto-bridged root + monorepo `node_modules`). Leave edits uncommitted for coordinator integration. Share and update interfaces through Pinned Contracts (updated contract versions auto-propagate to existing workers on their next wakeup) and serialize shared resources with `swarm_lock`.
- Review worker split requests (`swarm_propose_split`) for overlap and capacity before `approve_split`. Require evidence or automated checks with `completion_gate` (including `verify_command` for automatic pre-completion verification + worker auto-retry). Inspect reports via `codex_swarm_artifacts` or the **Progress Reports** tab.
- Review `diff` with `stat_only: true` first (`codex_swarm_read(worker=...)` is stat-only by default; pass `include_diff: true` for raw patches). Preview `merge_many` with `dry_run: true` for direct branches. With `team_branch`, leads integrate children and Root uses `merge_team`.
- Reuse warm idle specialists in one call with `codex_swarm_control(action="recycle", worker="...", text="...")` (resets worktree to HEAD, updates focus/owned_files, and starts the next turn). Use `set_model` for model changes, `compact` for manual in-place compaction (works on Codex, Gemini `agy`, and Claude `/compact`), or `handoff` only when you want a brand-new thread on the same worktree.
- Retire workers with `kill` and `workers: [...]` or filter `kill_standby`. Check for unmerged work before `prune` or `reset_to_head`. Forced reset discards edits.

## Mandatory Swarm Status Footer

Whenever a Codex Swarm exists in the current conversation (whether workers are working, in standby, waiting for approval, or errored—until all workers are killed), **ALWAYS** append a single compact footer line at the very end of every response showing the live swarm status and the side-pane navigation pill:

`Swarm "<title>": <working/standby/approval counts> · [Codex Swarm](sidecar://agy-codex-swarms/board/)`

Examples:
- `Swarm "Auth Refactor": 2 working, 1 standby · [Codex Swarm](sidecar://agy-codex-swarms/board/)`
- `Swarm "Hybrid Build": 1 working (claude), 1 working (codex), 1 standby · [Codex Swarm](sidecar://agy-codex-swarms/board/)`
- `Swarm "API Migration": 1 needs approval, 1 working · [Codex Swarm](sidecar://agy-codex-swarms/board/)`

Omit the footer once no swarm exists in this chat or all workers in the swarm have been killed.
