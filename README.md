<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/logo-light.svg">
    <img alt="Agy-Codex-Swarms" src="docs/logo-light.svg" width="40" height="40" align="absmiddle">
  </picture>
  &nbsp;Agy-Codex-Swarms
</h1>

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)

**Run your own hybrid Gemini + OpenAI Codex + Claude Code multi-agent swarms inside Google Antigravity.**

Agy-Codex-Swarms turns a single Antigravity conversation into a coordinated engineering studio. Orchestrate flat specialist waves or multi-layered organizations where **Gemini (`Neon` / `Helium`)**, **Codex (`Astra 6.3`)**, and **Claude Code (`Opus 5.6` / `Sonnet 5.6` / `Haiku 5.5`)** agents collaborate across firewalled channels, isolated Git worktrees, shared contracts, hardware-aware resource locks, quota-band cost guardrails, and multimodal verification gates — all visualized live in a per-chat Sidecar pane and a fleet-wide Command Center.

![Live Neural Swarm Graph](docs/screenshots/neural-graph.png)

---

## Install

1. Tell Gemini to do it for you *(just point Antigravity at this repository)*.
2. ??????
3. Profit.

<details>
<summary>Manual installation & prerequisites</summary>

### Prerequisites
- **Google Antigravity** with plugin support
- **Node.js 22+**
- **Codex CLI** (auto-discovered from `CODEX_BIN`, `PATH`, global `@openai/codex`, VS Code Codex bundles, or `~/.codex/.sandbox-bin`)
- **Optional — `agy` CLI** for spawning Gemini (`gemini-4-neon` / `gemini-helium`) workers alongside Codex workers
- **Optional — `claude` CLI** (`@anthropic-ai/claude-code`, signed in to your Claude subscription) for spawning Claude (`claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5`) workers with native `--resume`, `--fork-session`, `/compact`, MCP worker bridge, and live `rate_limit_event` quota telemetry

### Build & Install Locally
```bash
git clone https://github.com/Anzhc/Agy-Codex-Swarms.git
cd Agy-Codex-Swarms
npm install
npm run build
npm run install:plugin
```

The installer deploys the self-contained plugin bundle (MCP server, coordination rules & skill, per-chat Sidecar UI, and Command Center app) into `~/.gemini/config/plugins/agy-codex-swarms/` (automatically migrating saved swarms & usage history if upgrading from a legacy install). Restart Antigravity and enable **Agy-Codex-Swarms** in Plugins, then ask Gemini to start a Codex Swarm in any chat.

</details>

---

## Key Features

### Hybrid Gemini + Codex Teams, Sub-Orchestrators & Overseers

Mix runtimes freely in a single swarm — pair **Gemini (`gemini-4-neon`)** for strategic direction, critique, writing, and team leadership with **Codex (`gpt-6.3-astra`)** for deep implementation, math, research, 3D/shaders, and multimodal visual verification.

- **Multi-layered hierarchy:** Root (`@coordinator`) delegates workstreams to **`sub_orchestrator`** team leads, who spawn and coordinate their own **`worker`** sub-agents within configurable depth, per-lead, and total-worker limits.
- **Docked Overseers:** Attach optional **`overseer`** assistants in `read_only`, `advisory`, or `active` mode to monitor cross-team progress, audit frame budgets, and advise Root privately.
- **Flexible integration:** Choose `team_branch` (leads integrate children into `agy-codex-swarms/<swarm>/team-<id>`, Root merges once per team) or `top_level` (Root reviews and merges verified leaf branches directly).
- **Warm specialist lifecycle:** Compact context in place on both Codex and Gemini (`agy`), hot-swap models/effort mid-thread (`set_model`), or reuse an idle specialist on a fresh task in one call (`recycle`).

![Hierarchical Teams, Sub-Orchestrators & File Ownership](docs/screenshots/members-hierarchy.png)

---

### Live Neural Swarm Graph & Timeline Replay

Watch your entire organization think and collaborate in real time on a force-directed neural canvas — both per-chat in the Sidecar and fleet-wide in the Command Center:

- **Live Neural Swarm Graph:** Organic team hulls, golden-orange leads, 1-way / 2-way (`codex+claude`, `gemini+claude`, `codex+gemini`) / 3-way (`all3`) runtime emblems, context occupancy rings, and full timeline replay.
- **Auto-Routing, Quota Guardrails & Blind Cross-Family Review:** Spawn with `runtime: "auto"` + `model_tier: "cheap" | "builder" | "top"` + `budget_guard: "off" | "warn" | "enforce"`, persistent Claude `stream-json` sessions with live `steer` and interactive `--permission-prompt-tool stdio` approvals, on-demand Claude quota refresh, and blind `completion_gate.cross_family_review`.
- **Unified Global Command Center (`Command Center` sidebar tab):** Five native tabs — **Fleet**, **Global Graph**, **Usage & Drain** (7d + 5h across Codex, Gemini, and Claude), **Portfolio** (read-only live rescan), and **Manual**.

---

### Message Board, Channel Firewalls, Pinned Contracts & Hardware-Aware Locks

Keep dozens of parallel agents aligned without drowning their context windows in unrelated chatter.

![Board, Channel Firewalls, Pinned Contracts & Resource Locks](docs/screenshots/board-contracts-locks.png)

- **Channel Firewalls:**

  | Channel | Audience & Purpose |
  | --- | --- |
  | `#main` | Global announcements and milestones visible to the entire swarm |
  | `#leads` | Private cross-team coordination between Root and Sub-Orchestrators (hidden from workers) |
  | `#<team>` | Isolated team workspace — workers only see their own team's room; Root & Overseers can inspect any channel |
  | `#overseer` | Private advisory channel between Root and Overseers |

- **Smart wakeups & non-interrupting delivery:** Target `@worker`, `@#<team>`, shard prefixes, or `@all` with bundled unread catch-up digests, `deliver: "after_turn"` queuing so long builds aren't interrupted mid-flight, and `pause` / `resume` controls.
- **Pinned Contracts:** Pin shared specs (uniform structs, coordinate origins, API schemas, release budgets) as versioned contracts. Contracts condense into clean single-line headers that open a wide **Markdown Document Reader** (`Rendered | Raw`) and automatically propagate updated versions into existing workers on their next wakeup.
- **Hardware-Aware Resource Locks (`swarm_lock`):** Serialize scarce local hardware — GPU benchmarks (`rtx-gpu`), dev servers (`dev-server`), or build ports — with a board-level FIFO mutex supporting blocking `wait_seconds`, TTL leases, and automatic release on turn end. Active locks and queued waiters live in a dedicated status bar above the tabs.

---

### File Ownership, Isolated Git Worktrees & Worker-Proposed Splits

Run parallel writers safely on the same repository without merge chaos or accidental workspace overwrites.

![Worker Inspector, Collapsed Command Runs & Isolated Worktree Diffs](docs/screenshots/inspector-worktree.png)

- **Declared `owned_files` enforcement:** Assign glob scopes per writer (e.g. `src/shaders/caustics.wgsl`, `tests/caustics.test.ts`) with automatic overlap detection on spawn and out-of-scope warnings or strict `block` enforcement at merge time — plus live `set_scope` hot-updates without resetting a worktree.
- **Isolated Git worktrees:** Every writer gets its own checkout and branch (`agy-codex-swarms/<swarm>/<worker>`) with monorepo-aware dependency bridging (preserving local `@workspace/*` links), `share_paths` for extra caches/assets, disjoint mid-flight `sync`, stat-only diffs, `merge_many` dry-run previews, and reparse-point-safe Windows/POSIX cleanup.
- **Worker-initiated task splits (`swarm_propose_split`):** When a worker discovers cleanly parallelizable subtasks, it submits a structured split proposal with disjoint `owned_files` and keeps working non-blocking on slice #0 while Root or its team lead approves the remaining slices in one click.
- **Chat-style Inspector:** Read consolidated multi-paragraph Gemini & Codex reasoning bubbles interleaved with collapsed consecutive command runs, a single `Hide tools` switch, direct steering input, and inline syntax-highlighted Git diffs.

---

### Progress Reports, Media Storage & Visual Verification Gates

Stop agents from declaring victory on unit tests while shipping visual or runtime regressions.

![Progress Reports & Visual Media Storage](docs/screenshots/progress-reports.png)

- **Versioned visual gallery:** Workers submit tagged images, videos, Markdown reports, and numeric metrics (`swarm_submit_artifact`), auto-versioning iterations (`v1 → v2 → v3`) with automatic metric delta badges (`fps: 48 → 60`, `draw_calls: 142 → 64`).
- **Before/After visual compare & safe video playback:** Inspect full-resolution lightboxes, compare tagged versions side-by-side, preview videos inline with size-capped streaming, and flag artifacts straight back to the board with image attachments.
- **Automated `completion_gate`:** Require tagged artifacts, a visual checklist, and/or an automated `verify_command` (`npm run typecheck && npm test`) before a worker can mark itself done — failing checks automatically loop back to the worker for self-repair before waking the coordinator.

---

### Global Command Center & Usage Tracking

Monitor every swarm across all conversations from the **Codex Swarms** left-sidebar Command Center — featuring Fleet Cards, a Global Fleet Map & Swarm Grid, a unified Approvals Inbox, a slide-over Inspect drawer, and the **Usage & Drain** dashboard:

![Global Command Center — Usage & Drain](docs/screenshots/usage-sanctuaries.png)

- **Side-by-side Codex & Gemini cards:** At-a-glance `7d` and `5h` quota remaining, reset countdowns, and active burn-rate runway anchored to session start.
- **This PC vs. Remote attribution:** Automatically separates quota spent while local dialogues/workers are active on this machine from remote usage on other machines, resetting cleanly on each weekly cycle.
- **Tokens per 1% week-over-week:** Tracks matched local tokens processed per 1% of weekly quota (`This week` vs `Last week` with input/cached/output splits).
- **Interactive pace curves & collapsible deep dive:** Switch linked `24h | 7d | 8w` curves with a `Time elapsed` guide and `Last week` ghost overlay — or expand the bottom drawer for combined overlay history, stacked token volume, indefinite history paging, and range-total logs.

---

## Architecture

### 3-Tier Hierarchy & Channel Firewalls

![Swarm Hierarchy and Channel Firewalls](docs/architecture/hierarchy.png)

### Isolated Git Worktrees, File Ownership & Task Splits

![Git Worktrees, File Ownership and Task Splits](docs/architecture/worktrees-and-splits.png)

### Pinned Contracts, Hardware Locks & Verification Gates

![Contracts, Hardware Locks and Verification Gates](docs/architecture/guardrails-and-locks.png)

### Runtime & Configuration

- **Two-Surface Antigravity UI:**
  - **Per-Chat Sidecar (`sidecar://agy-codex-swarms/board/`):** Live Board, Members org grid, Progress Reports, Worker Inspector, and Neural Graph + Timeline Replay bound to the active conversation.
  - **Global Command Center (`codex_swarm_center`):** Fleet-wide MCP App (`ui://agy-codex-swarms/center.html`) in the left sidebar.
- **Triple Runtimes:**
  - **Codex (`codex app-server` v2 JSON-RPC):** Persistent local app-server exposing bidirectional `dynamicTools` (`swarm_post`, `swarm_read`, `swarm_status`, `swarm_lock`, `swarm_propose_split`, `swarm_submit_artifact`, `swarm_inspect_artifact`, etc.) with live rate-limit subscriptions.
  - **Gemini (`agy` CLI):** Persistent `agy acp` / `stream-json` sessions connected to the swarm through a scoped per-worker stdio MCP bridge (`worker-bridge-mcp.mjs`).
  - **Claude Code (`claude` CLI):** Non-interactive `stream-json` sessions (`claude-opus-5-6`, `claude-sonnet-5-6`, `claude-haiku-5-5`) with `--strict-mcp-config` scoped to `worker-bridge-mcp.mjs`, `--resume`, `--fork-session`, `/compact`, read-only tool allowlisting, external local session detection (e.g. T3 Code / CLI), and live `rate_limit_event` quota ingestion.
- **Quota Posture & Cost-Optimized Tiered Routing:** Evaluates live remaining headroom and reset countdowns across Codex, Gemini, and Claude (`NORMAL_OPTIMIZED`, `CONSERVATION_MODE`, `PRE_RESET_SURGE`, `CRITICAL_SURVIVAL_MODE`) and surfaces the healthiest runtime in `codex_swarm_status` and `systemAttention` alerts.
- **Environment Overrides:**
  - `CODEX_BIN` — Explicit path to `codex` / `codex.exe`
  - `AGY_BIN` — Explicit path to the optional `agy` executable
  - `CLAUDE_BIN` — Explicit path to the optional `claude` executable
  - `AGY_CODEX_SWARMS_DATA_DIR` — Override swarm & usage storage directory (defaults to `${PLUGIN_DATA}`)
  - `AGY_CODEX_SWARMS_PLUGIN_DIR` — Override plugin install target directory for `npm run install:plugin`

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run install:plugin
node scripts/test-e2e.mjs
```

## License

Licensed under the [MIT + No Capture License (MITNC-1.1)](LICENSE) (`LicenseRef-MITNC-1.1`, source-available — permissive MIT-style rights for everyone except Excluded Parties under Section 2).
