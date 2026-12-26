---
name: codex-swarm
description: >-
  Coordinate Codex, Gemini, and Claude (Opus 5.6 / Sonnet 5.6 / Haiku 5.5) workers,
  team leads, and overseers using Agy-Codex-Swarms (`agy-codex-swarms_codex` MCP server),
  the per-chat Antigravity sidecar pane, and the global Command Center. Includes
  quota-posture cost optimization and cross-family verification bridges for
  `director-general` and `goal-persistent`. Activate when the user wants to
  orchestrate multi-agent swarms across Codex, Gemini, and Claude worktrees.
---

# Coordinating a Multi-Runtime Swarm (`Agy-Codex-Swarms`)

You are `@coordinator` (Gemini), the Root of this swarm. Use the `agy-codex-swarms_codex` MCP server to coordinate **Codex** (`codex app-server`), **Gemini** (`agy`), and **Claude Code** (`claude` CLI subscription: `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5`) workers.

## Two-Surface UI Model

- Open [Codex Swarm](sidecar://agy-codex-swarms/board/) for Board channel tabs, the Members org tree, Inspector diffs, Progress Reports, and the Graph of nested teams and docked overseers.
- **Global Left-Sidebar Tab (`Command Center`):** Fleet-level Command Center across *all* conversations — **Fleet** cards & global Approvals Inbox (supporting both Codex and Claude interactive approvals), **Global Graph** (Fleet Map & Grid with 2-way and 3-way mixed-runtime emblems), **Usage & Drain** (unified Codex + Gemini + Claude 7d & 5h telemetry with on-demand Claude refresh), **Portfolio** (read-only Portfolio HQ & live rescan), **Resources** (live PC + GCP CPU/L4 + VPS telemetry, cross-tool leases & per-project `compute.json` editor), **Settings** (live `policy.json` thresholds & tier matrices), and **Manual** (in-app usage guide & copyable recipes).

## Workflow

Use the published parameter names. Strict schemas reject unknown keys, including misspellings such as `reasoning_effort` (use `effort`) or `message` (use `text`). Pass `swarm_id` when targeting a specific swarm.

### 1. Initialize Bound to This Conversation (with Optional Workstream Groups)
1. Call `codex_swarm_init` with:
   - `title`: short descriptive swarm title,
   - `workspace_dir`: absolute path of the active repository,
   - `conversation_id`: your current Antigravity Conversation ID (from `user_information`),
   - `conversation_title`: short human label for this chat,
   - `groups` (optional), an array of `{ id, label?, description? }` for workstreams such as `backend`, `frontend`, and `qa`.
   - For delegated teams, optionally pass `hierarchy` with `max_depth` (default 2 below Root), `max_children_per_lead` (6 active children), `max_total_workers` (24 active members), and `merge_strategy` (`team_branch` or `top_level`). Restrict lead delegation with `allowed_child_models` and `allowed_child_runtimes` (`["codex", "gemini", "claude"]`). Empty or omitted lists allow any value.
2. **Mandatory footer while a swarm exists:** At the very bottom of every reply while this chat has a swarm with any live (non-killed) workers, append a single compact status + navigation line:
   `Swarm "<title>": <working/standby/approval counts> · [Codex Swarm](sidecar://agy-codex-swarms/board/)`
   Omit it once all workers are killed.
3. Call `codex_swarm_models` to check live availability of Codex, Gemini (`agy`), and Claude (`claude`), and check `codex_swarm_status` for live **Quota posture** bands before spawning large waves.

### 2. Cost-Optimized Tiered Routing & Quota Guardrails
Call `codex_swarm_add` (or `codex_swarm_add(batch: [...])`) for each member or sharded group.
- **Runtime & Auto-Routing** — Set `runtime: "codex"`, `"gemini"`, `"claude"`, or **`"auto"`** (auto-picks the healthiest available runtime by live quota posture). Combine with `model_tier: "cheap" | "builder" | "top"` and `budget_guard: "off" | "warn" | "enforce"` (per-swarm via `codex_swarm_init` / `set_budget_guard`, or per-spawn override; `priority: "p0"` bypasses survival freeze for urgent checkpoints).
- **Tiered Model Policy (`CLOSED-BRIEF-CHEAP-001` — avoid burning top-tier `xhigh`/`max` on routine tasks):**
  - **Top tier (`top` — architecture, hard debugging, money/auth/data/migrations, shaders/3D, visual/video verification, merging, final judging):**
    - **Codex — `gpt-6.3-astra`** (`effort: "high"` or `"xhigh"`, `"ultra"` only for genuinely deep/exhaustive problems): Best-in-class native vision/video/audio understanding, math, deep research, shaders/3D, and tough debugging.
    - **Claude — `claude-opus-5-6`** (`effort: "high"` default; reserve `"xhigh"`/`"max"` for critical blockers — `max` uses 5×+ quota): Complex architecture, multi-file refactors, security/code review, and cross-family judging.
    - **Gemini — `gemini-4-neon`** (`effort: "high"` or `"xhigh"`): Strategic direction, `sub_orchestrator` leads, overseers, critique, and writing.
  - **Core builder tier (`builder` — feature implementation, refactors, tests, parallel worktrees):**
    - **Claude — `claude-opus-5-6` (`effort: "medium"`) & `claude-sonnet-5-6` (`effort: "medium"`)**: Under `NORMAL_OPTIMIZED`, Claude `builder` defaults to `claude-opus-5-6 (medium)`; under `CONSERVATION_MODE`, it automatically steps down to `claude-sonnet-5-6 (medium)`.
    - **Gemini — `gemini-4-neon`** (`effort: "medium"`): Balanced implementation and coordination.
    - **Codex — `gpt-6.3-astra`** (`effort: "medium"` or `"high"`): Balanced Codex coding & UI inspection.
  - **Fast / cheap tier (discovery, scouters, bounded red-test chores, monitors, mechanical scripts):**
    - **Claude — `claude-haiku-5-5`** (`effort: "low"` or `"medium"`): Very fast discovery, summaries, and mechanical tasks with clear verification tests.
    - **Gemini — `gemini-helium`** (`effort: "medium"` or `"high"`): Fast non-development discovery, monitors, and trivial chores. Never use for critical/ambiguous implementations.
  - **Quota-Band Auto-Throttling & Burn-Rate Forecasting (read from `codex_swarm_status`):**
    - `NORMAL_OPTIMIZED` (`> 40%` left, or limiting window resetting imminently with `> 0%` left — anti-false-freeze): follow tiered routing above; kill `[done]` workers immediately.
    - `CONSERVATION_MODE` (`21%–40%` left outside surge horizon): cap `<= 2` active workers on the constrained runtime, downgrade routine work to `claude-sonnet-5-6` / `claude-haiku-5-5` / `gemini-4-neon` (`medium`), and shift new waves to `Healthiest runtime`.
    - `PRE_RESET_SURGE` (window-aware, `>= 12%` left: **120 min** minimum horizon for `7d` weekly windows, exact `preResetWindowMins` — default **45 min** — for `5h` windows): unused quota expires at reset — unleash the highest-ROI bottleneck sprint on that runtime before reset! Burn-rate headroom forecasting (`forecastFleetHeadroom`) projects `willExpireUnusedPct` and `hoursToExhaustion` to rank `SURGE_NOW` / `PACE_NORMAL` / `CONSERVE` / `SWITCH_RUNTIME`.
    - `CRITICAL_SURVIVAL_MODE` (`<= 20%` left outside surge horizon, or `0%` left): freeze non-P0 spawns on that runtime and shift load to healthier runtimes until reset.
  - **Restricted models & `/fast`:** Never use Codex `service_tier: "fast"` (2× quota) without explicit user approval (or Pro 200 with >50% left on urgent tasks). Do not silently downgrade to older/superseded models (`gpt-6.2-astra` or older, `sol`, `terra`, `luna`, `carbon`, `hydrogen`, `argon`, `claude-sonnet-4-6`).
- **Parallel writers:** Set `workspace: "worktree"` and `sandbox: "workspace-write"` so each editing worker gets its own isolated Git worktree branch (`agy-codex-swarms/<swarm>/<worker>`). Workers leave edits uncommitted; the coordinator reviews diffs and commits during `sync` or `merge`.
- **Read-only reviewers / explorers:** Set `workspace: "inherit"` and `sandbox: "read-only"` (enforced on Codex via sandbox and on Claude via `dontAsk` + read-only tool allowlist + disallowed Edit/Write).
- **Sharding:** Use `tasks: ["slice 1...", "slice 2..."]` with a base `name` to spawn `<name>-1..<name>-K`.

### 3. Autonomous Continuous Improvement Bridge (`director-general` + `goal-persistent`)
`Agy-Codex-Swarms` provides the execution harness (worktrees, channels, locks, artifacts, quota telemetry). Combine it with `/goal`, `director-general`, and `goal-persistent` for recursive, autonomous improvement:
- **Cross-Family Anti-Goodhart Verification:** Enable native `completion_gate.cross_family_review: { enabled: true, runtime: "auto_other", rubric?: "..." }` so after `verify_command` passes, a blind read-only reviewer from a **different** runtime family (e.g. Codex `gpt-6.3-astra` auditing Claude's diff + screenshots, or `claude-opus-5-6` auditing Codex's diff) renders `VERDICT: PASS | FAIL` and auto-retries the worker on `FAIL`.
- **Automated Self-Repair Loops:** Set `completion_gate: { verify_command: "npm run typecheck && npm test", cross_family_review: { enabled: true }, max_retries: 2 }` (plus `require_artifact` / `required_tags` / `visual_checklist`) so failing checks or blind review critiques loop back automatically before waking `@coordinator`.
- **RSI & Discard Memory:** Log hypotheses, measured deltas, and rejected approaches in `<project>-hq/telemetry/rsi_improvements.jsonl` and `governance/DISCARDS.json` (or pin hard-won constraints with `codex_swarm_control(action="pin_contract")`) so recycled or fresh workers never repeat failed experiments.
- **Persistent Autonomy:** Run inside an Antigravity `/goal` loop (or alongside `wait-watcher.mjs` / `schedule`), parking idle completed workers (`kill_standby`) so 100% of active quota funnels into the true critical-path bottleneck until the Human Producer confirms the Golden Slice.

### 4. Define Scope, Pinned Contracts, Locks & Worker Splits
- **File ownership:** Set `owned_files: ["src/api/**", "tests/api*.ts"]` per writer and `ownership_mode: "block"` when strict isolation is required.
- **Dependencies:** `share_deps` defaults to `junction` (symlinks/bridges git-ignored `node_modules`) with `node_path` fallback and `share_paths` for extra caches/assets.
- **Pinned Contracts:** Use `codex_swarm_control(action="pin_contract", title="...", content="...", contract_id="...")` — version increments auto-propagate to existing workers on their next wakeup.
- **Shared resources & global compute:** Within a swarm, workers acquire FIFO leases with `swarm_lock({ name: "dev-server" })`. Across *all* projects and tools (Antigravity, T3 Code, Codex Desktop), inspect live PC/GCP/VPS budgets with `codex_swarm_resources` or `cc-lease status`, and run `cc-lease doctor [--json]` for burn-rate analytics (24h/7d/active $/h), promo runway vs expiry, idle GPU/CPU VM detection, and swap/disk/queue alerts. Launch heavy or local-bounded commands via `~/.local/bin/cc-run <project> <light|heavy-cpu|heavy-gpu|auto> [--traer <relpath>] [--repo <dir>] -- <cmd...>` — enforcing `compute.json` leases, `systemd-run` cgroup caps (`MemorySwapMax=0`) on local PC, pin-isolated `gcp-cpu` pools (**`0-9` Brielu** vs **`10-15` Aethelion/bay9/Kernel**) with automatic Carbon VPS spill (`SIN_GOOGLE=1`) for Node/Go/Python workloads, exclusive L4 GPU on-demand (`--traer`), and real promotional credit hard stops (`promoCreditsRemainingUsd`, `promoCreditsSafetyBufferUsd`, `promoCreditsExpiresAt`) preventing out-of-pocket spend across month boundaries.
- **Worker-proposed splits:** Workers call `swarm_propose_split` with disjoint slices (supporting `fork_from_self` on Codex and Claude via `--fork-session`). Approve with `codex_swarm_control(action="approve_split", proposal_id="...")`.

### 5. Park Reactively (Do Not Busy-Poll)
- Call `codex_swarm_wait` with `since_seq` set to the latest board head (`timeout_seconds: 90`, max `150`). With `wait_for_all_idle: true`, `wake_on_urgent: true` still wakes immediately on errors, approvals, questions, or split proposals.
- For longer waits in autonomous `/goal` sessions, run `node dist/server/wait-watcher.mjs --swarm-id <id> --since-seq <seq> --timeout 300 --json` as a background command.

### 6. Steer, Compact, Hot-Swap Models, Recycle, and Merge
- Use `codex_swarm_control` actions: `steer`, `set_model` (hot-swaps model/effort without losing thread history on Codex, Gemini, or Claude), `compact` (`thread/compact/start` on Codex; `/compact` on Gemini and Claude), `recycle` (reuses a warm idle specialist on a fresh task/worktree reset), `handoff`, `approve`/`decline`, `kill`/`kill_standby`.
- Review with `codex_swarm_worktree(action="diff", worker="<name>", stat_only=true)` first, preview with `merge_many(..., dry_run=true)`, and integrate via `merge` or `merge_team`.
