# Vael v1 Architecture Blueprint

> **Vael** is a **Task-Centric**, local and multi-device AI engineering orchestrator.  
> It combines **Task-First Workspaces**, Anthropic's [Scaling Managed Agents](https://www.anthropic.com/engineering/managed-agents) decoupling (Control Plane / Brain / Hand), **ACP v2/v1 + Official ACP Registry** (zero-adapter integration for 46+ coding agents), and production fault-tolerance patterns from **T3 Code / Orca** (Transactional Outbox, Dispatch ID Fencing, and Dual-Layer Session Delta Sync).

---

## 1. Product Positioning, Design Philosophy & v1 Scope

### Core Principles

1. **Task-Centric, Not Repo-Centric**: Tasks start without requiring a repository (just intent and acceptance criteria). The Lead Agent searches the cross-device repository registry and mounts 1–N repositories on demand, eliminating upfront provisioning TTFT latency.
2. **Don't Adopt a Pet (Control Plane / Brain / Hand Decoupling)**:
   - **Control Plane (`vaeld`)**: Owns durable state and the append-only `events(seq)` ledger. **The Task Log is not a single agent's context window**—agent crashes, model switches, or device sleep never lose task state or decision history.
   - **Brain (`Run`)**: Underlying coding agents (Claude, Codex, Gemini, OpenCode, Antigravity, etc.) are interchangeable cattle. A single task can mix multiple agents/models while preserving each session's prompt cache via Dual-Layer Delta Sync.
   - **Hand (`vael-node`)**: Every execution machine (always-on VPS, MacBook, GPU workstation) is a pluggable execution node. A single task can span multiple devices simultaneously.
3. **Orchestrator, Not Harness**: Vael does not implement custom LLM loops or code-editing harnesses. It drives external agents via **ACP-First + ACP Registry** and equips them with a small `vael-mcp` orchestration bridge ([§5.2](#52-the-vael-mcp-primitives)).
4. **Agents Plan, the Control Plane Routes**: Planning and judgment stay with the agents. Decisions a rule can make—who handles a turn, when a checkpoint fires, what a run is allowed to do—are made deterministically by `vaeld`, never left to prompt guidance. Vael still runs no LLM loop of its own and adopts no static workflow/gate DSL (see [Orchestration Principles](#orchestration-principles)).
5. **Delegate-and-Forget UX**: The browser UI provides app badges, high-signal notifications (Web Push on mobile), and keyboard-first delegation—interrupting humans only for decisions or failures.

### Orchestration Principles

Vael orchestrates only what a single agent cannot do on its own. Work that fits inside one agent session—planning, the tool loop, context compaction, native search, and native subagents—belongs to the agent: Vael neither duplicates it nor uses prompt guidance to pull it out of the agent. Vael's job is to cross the boundaries a single agent cannot:

| Boundary     | Why a single agent cannot cross it                                 | Vael capability                                           |
| :----------- | :----------------------------------------------------------------- | :-------------------------------------------------------- |
| Models       | It cannot see its own blind spots                                  | Cross-family review and counsel, per-turn model choice    |
| Devices      | It runs on one machine                                             | Multi-node execution, tag-based placement                 |
| Repositories | It loads only the instructions and skills of its startup `cwd`     | On-demand mounts, repo-scoped worker runs                 |
| Time         | Its context ends with its process                                  | Durable tasks, event log, async decisions, crash recovery |
| People       | It does not know when to stop and ask, or when its work is trusted | Decision cards, review findings to act on or dismiss      |

Every Orchestrator change is checked against these principles:

1. **Rules where rules suffice, agents where judgment is needed.** A decision a rule can make is not delegated to prompt guidance, and a decision that needs judgment is not encoded as a rule. The first failure mode leaves features unused; the second drifts toward a workflow DSL and a harness.
2. **Intelligence by composition, not by prompting.** Vael gets smarter by combining agents—such as a different model family reviewing a diff—not by growing injected prompts. A feature that only works by lengthening injected guidance is suspect.
3. **Attach to actions people already take.** Orchestration is triggered by actions that reliably happen (a turn ending with new commits, closing a task, naming a preset in a message), not by tools an agent must remember to call.
4. **Useful with zero configuration.** Defaults choose sensibly from ready providers; presets refine behavior rather than enable it. Capabilities such as network or write access are derived from provider configuration instead of being declared by hand.
5. **Every routing decision is visible and overridable.** The UI shows who handled a turn, why, and how to change it in one step. Vael never switches models silently.
6. **Agents are users too.** The `vael-mcp` surface stays small and sharp: tool descriptions say when to use a tool, results suggest the next step, and rejections explain how to fix the call.
7. **Evolve from evidence.** Orchestration outcomes—delegation rate, review findings acted on, routing overrides—are measured from the event log, and changes follow that data.

### Explicit v1 Non-Goals

- No custom coding-agent harness or model-specific prompt loop.
- No built-in test runner, E2E framework, or heavyweight code-review engine (only a lightweight `artifacts` evidence slot).
- No static multi-stage YAML workflow editor or rigid gate DSL.
- No vector database or embedding index (SQLite metadata + keyword search is instant and transparent for tens to hundreds of repositories).
- IM adapters live in the separate [bot gateway](bot.md). CLI and Web share the administrator API at `/api/bots`. The Hub persists the approved owner, chats and grant, supervises gateway processes, and sends their configuration over private IPC. The gateway uses a scoped, versioned HTTP contract at `/api/integrations/v1` for tasks. The Hub snapshots bot instructions at topic creation and passes them only to the integration lead. Editable replies use opt-in snapshots on the same scoped feed. Channel delivery and reconnection work without a Web session. Foreground deployments can still run the gateway independently.
- No full IDE file-tree editor or full-featured multi-pane terminal multiplexer (Vael provides a cross-repo Diff Inspector and an integrated per-worktree terminal).
- No full Actor P2P Mailbox routing engine in v1 (start with a clean RPC spawn tree while reserving `runs.alias` for purely additive v2 mailbox evolution).

---

## 2. System Topology & Layered Wire Protocol

```text
+---------------------------------------------------------------------------------+
|                                   Clients                                       |
|  +------------------------+   +----------------------+   +-------------------+  |
|  |  Web SPA (Primary)     |   |  Mobile PWA          |   |     vael CLI      |  |
|  |  React 19 + Vite       |   |  Same-origin React   |   | new/inbox/nodes   |  |
|  |  @base-ui/react + CSS  |   |  Web Push alerts     |   | scripting & ops   |  |
|  |  Notify / App Badge    |   +----------+-----------+   +---------+---------+  |
|  |  Keyboard-first (⌘K)   |              |                         |            |
|  +------------+-----------+              |                         |            |
+---------------|--------------------------|-------------------------|------------+
                | HTTP (Hono: Static/Artifacts) + WS (/ws/client: JSON-RPC 2.0 + seq)
                | + WS (/ws/pty/:id: Binary PTY escape hatch — planned M3)
                v                          v                         v
+---------------------------------------------------------------------------------+
|                 vaeld — Control Plane / Hub (VPS or Primary Host)               |
|  Node.js 24 + TS · SQLite (WAL) + Drizzle · Event Log · Transactional Outbox    |
|                                                                                 |
|  +-----------------+  +--------------------+  +------------------------------+  |
|  | Task & Run Mgr  |  | Node Registry &    |  | Security Vault &             |  |
|  | Outbox + Fencing|  | Affinity Scheduler |  | Run-Scoped MCP Token Issuer  |  |
|  +--------+--------+  +---------+----------+  +--------------+---------------+  |
|           +---------------------+----------------------------+                  |
|                                 | NodeExecutor (In-Process / Outbound WSS RPC)  |
+---------------------------------|-----------------------------------------------+
                                  |
          +-----------------------+-----------------------+
          | (Built-in local node) | (Outbound WS to /ws/node — NAT-friendly)
          v                       v                       v
+--------------------+  +--------------------+  +--------------------+
| vael-node: vps-01  |  | vael-node: macbook |  | vael-node: gpu-box |
| [linux, always-on, |  | [darwin, macos-gui,|  | [linux, gpu, cuda] |
| docker, bare-pool] |  |  xcode, ios-sim]   |  |                    |
|                    |  |                    |  |                    |
| · Local Repo Index |  | · Local Repo Index |  | · Local Repo Index |
| · Worktree + Mutex |  | · Worktree + Mutex |  | · Worktree + Mutex |
| · Port Slots/PGID  |  | · Port Slots/PGID  |  | · Port Slots/PGID  |
| · ACP Registry Mgr |  | · ACP Registry Mgr |  | · ACP Registry Mgr |
| · ACP v2/v1 Runner |  | · ACP v2/v1 Runner |  | · ACP v2/v1 Runner |
| · vael-mcp Bridge  |  | · vael-mcp Bridge  |  | · vael-mcp Bridge  |
+--------------------+  +--------------------+  +--------------------+
  [46+ ACP Agents: claude-acp / codex-acp / antigravity-acp / gemini / opencode...]
```

### Protocol Separation (Signaling / State Sync / Binary Bypass)

1. **Control Signaling (Client ↔ Hub & Node ↔ Hub)**: Bidirectional **JSON-RPC 2.0 over WebSocket** with `protocolVersion` handshake, heartbeats, single-socket multiplexing, and idempotency keys (`clientRequestId`). All contracts live in `packages/shared` as Zod schemas (exportable to JSON Schema for future Rust/Go/Swift polyglot nodes or native clients).
2. **State Sync (Monotonic Event Log)**: Every state write commits atomically with an `events(seq)` row in SQLite; clients reconnect with `hello({ lastSeq })` to replay missed events seamlessly.
   - **Summary vs. detail traffic.** A client may scope detail traffic to the tasks it shows, via `hello({ lastSeq, taskIds })` or later `subscribe({ taskIds })`: tool events (`run.tool_use` / `run.tool_result`) and run streams then reach it only for those tasks, live and in the hello replay, while every other event (lifecycle, status, summaries) still reaches all clients. Clients that never subscribe receive everything. The client protocol version is reported by `hello` (`CLIENT_PROTOCOL_VERSION`, currently 2), independent of the node protocol.
   - **Events carry snapshots.** Live broadcasts of summary events attach the records they touched (`snapshot.task` in summary form, `snapshot.run` without its transcript; never stored, so replayed events have none). The web client folds them into its state with a pure reducer (`packages/web/src/store/event-snapshots.ts`), fetches a settled run's transcript via `GET /api/runs/:id`, and refetches the task list only for events the snapshots do not cover (mounts, decisions, artifacts, rewinds) or for runs it does not know yet. Its event log is bounded globally and per task.
   - **Live run text is a stream, not events.** Agent text deltas never become `events` rows. The hub folds them into the run's in-memory transcript and broadcasts coalesced ops (deltas merged per ~50 ms, tool calls immediately) as transient `vael.runStream` messages carrying a hub-wide increasing `streamSeq`. A client loads `GET /api/runs/:id/live` (`{ transcript, streamSeq }`) and applies only stream messages with a higher `streamSeq`, re-snapshotting after a reconnect. Tool calls remain durable `run.tool_use` / `run.tool_result` events, capped at 4 KB (`truncated: true` with a preview; the full input/output stays in the transcript); the settled transcript lives in `runs.transcript_json`, and `run.delta` rows left by older hubs are pruned once it is persisted (migration 021 and every later settle).
3. **Binary & Large Payload Bypass**: Artifacts and static web assets travel over **HTTP (Hono)**; interactive PTY terminals use a dedicated raw binary WebSocket channel (`/ws/pty/:id`, M3) so high-throughput streams never block control RPCs.

### Security Boundary (Credentials Never Enter the Sandbox)

- Global Hub auth tokens, node pairing tokens, webhook secrets, and per-node agent API keys (`node_agent_configs.env_json`) remain strictly on the Control Plane / Node host and are **never written into `.env.task`** or returned in API responses (catalog endpoints expose `envKeys` only).
- Each dispatched Run receives an ephemeral, run-scoped `VAEL_RUN_TOKEN` bound to `(taskId, runId, dispatchId)` and revoked immediately on completion or cancellation. The token is derived as `HMAC(run-token.key, runId, dispatchId)` from a hub-local `0600` key in the data dir, so redelivering the same dispatch (after a lost response or a hub restart) hands the node the same token; only its SHA-256 hash is stored in `runs.run_token_hash`.
- Hub auth tokens are compared in constant time. The long-lived token is never accepted in a URL: nodes and the CLI send `Authorization: Bearer`, and browsers exchange it via `POST /api/ws-tickets` for a 30-second, single-use `?ticket=` to open `/ws/client` or `/ws/terminal`.

---

## 3. Core Domain Model & SQLite Schema

The domain cleanly separates **Node (Hand)**, **Task (Human Ledger)**, **ProviderSession (Cross-Model Cursor)**, **Run (Brain Execution)**, and **OutboxCommand (Reliable Dispatch Queue)**.

### 3.1 Decoupled State Machines

#### Task Status (Human Attention Model)

```text
active  <──>  needs_decision     (Pending decision card -> active notification)
  │
  ├────────>  failed             (Lead run failed or unrecoverable error -> active notification)
  │               │
  v               v
completed  /   killed            (Terminal: Transactional Outbox triggers burn-after-use GC)
```

#### Run Status (Per-Agent Execution)

```text
queued -> starting -> running -> waiting_decision   (Cleanly suspended, process released)
                        │     -> waiting_children   (Waiting on spawned child runs)
                        │     -> waiting_node       (Target node offline)
                        ├──────> completed
                        ├──────> failed
                        └──────> cancelled
```

### 3.2 Production Fault-Tolerance Mechanisms

1. **Transactional Outbox (`outbox_commands`)**: Node commands (`cleanup_task`, etc.) commit inside the same SQLite transaction as task state transitions. A background dispatcher delivers and retries them; if a target device is offline, commands remain queued and auto-execute the moment the node reconnects—unifying reliable dispatch and offline delayed GC.
   - Run dispatch also flows through the outbox: `startRun` admits the run as `queued` and enqueues `start_run` in the admission transaction, so a crash between admission and dispatch is recovered by redelivery on restart. Transient delivery failures (node offline, connection loss) are retried with backoff; a run whose start cannot be delivered within `RUN_DISPATCH_DEADLINE_MS` (120s), or whose delivery fails deterministically, is failed. `cancelRun` commits the cancellation and enqueues `cancel_run` atomically, so a node that missed the cancel stops the agent once it is reachable again.
   - All control-plane mutations go through a `UnitOfWork` (`packages/daemon/src/uow.ts`): state, events and outbox rows commit together, then after-commit hooks run, events are broadcast and the affected node outboxes are kicked.
   - Run and task status changes are validated against explicit state machines (`run-lifecycle.ts`); illegal transitions throw `INVALID_TRANSITION` and roll back the transaction.
   - **Run journal (`run_journal`)**: Partial transcripts of live runs are checkpointed for crash recovery — buffered deltas are written as coalesced rows at least every second (or every 8,000 characters), tool calls immediately. Remote nodes are acked only up to the last journaled event, so anything newer is replayed by the node after a hub restart; the hub rebuilds the transcript from the journal and drops replays it already holds. The journal is deleted when the run settles or suspends (its transcript is then persisted with the status change).
2. **Dispatch ID Fencing (`runs.current_dispatch_id`)**: Every dispatch mints a fresh `dispatch_id` bound to its `run_token`. Any stale event or MCP request carrying a superseded `dispatch_id` is rejected (`STALE_DISPATCH`).
3. **Dual-Layer Session Delta Sync (`provider_sessions`)**: Tracks `(task_id, node_id, alias, agent_id, model) → (provider_session_id, synced_until_seq)`. Switching Claude → Codex → back to Claude reuses the original Claude ACP session and injects only delta events (`seq > synced_until_seq`), preserving prompt caches and file-read context.
4. **Async Suspend & Resume Decisions**: `vael_request_decision` returns immediately (`status: "pending"`) so the agent ends its turn and releases its process cleanly. Hours later, answering the Decision Card automatically resumes that ACP session with the human's decision.

### 3.3 Control-Plane Services (`packages/daemon/src/services/`)

`VaelControlPlane` (`control-plane.ts`) is a thin facade: it wires the services below, owns `start`/`stop`, and keeps the public API used by `server.ts`, MCP endpoints and tests as one-line delegates.

| Service                              | Responsibility                                                                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ControlPlaneContext` (`context.ts`) | Storage, `UnitOfWork`, event insert/publish/query, per-task lifecycle lock, detached work, the only `runs.status`/`tasks.status` writers (`transitionRunInTx`/`transitionTaskInTx`), executors, hub settings |
| `NodeRegistry`                       | Executor registration, drain/offline/heartbeat, target-node resolution, reattach grace                                                                                                                       |
| `AgentCatalogService`                | Global settings, per-node agent configs, install/probe/setup/auth, profiles, orchestration capabilities                                                                                                      |
| `RepoService`                        | Repo registry, browse/clone/create, co-change edges                                                                                                                                                          |
| `TaskService`                        | Tasks, mounts, files, terminals, diff/git status, port leases, artifacts, close + burn-after-use GC, node reconciliation                                                                                     |
| `RunService`                         | Run admission/dispatch and routing record, event ingestion, permissions, run tokens and dispatch fencing, reattach, cancel/retry/wait                                                                        |
| `ReviewService`                      | On-demand cross-family review of new commits: reviewer selection, verdicts, hand-off to the Lead or dismissal                                                                                                |
| `CounselService`                     | Independent answers from other model families: adviser selection, blind context, weighing by the Lead or dismissal                                                                                           |
| `OrchestrationStatsService`          | Routing, review, and counsel statistics over a time window                                                                                                                                                   |
| `RewindService`                      | Turn checkpoints and rewind/undo                                                                                                                                                                             |
| `DecisionService`                    | `wait_runs` suspension, parent wakeup, decisions                                                                                                                                                             |
| `PromptComposer`                     | Session handoffs, referenced task/skill blocks, orchestrator guidance                                                                                                                                        |
| `TaskTitleService`                   | Stateless `utilityModel` text completion gateway (`completeUtilityText`) and dynamic task title lifecycle                                                                                                    |
| `HubHandoffService`                  | Hub-to-Hub bundle export/import, live handoff push, hot-reload, and default-deny split-brain lock                                                                                                            |
| `AttachmentService`                  | Two-stage attachment storage                                                                                                                                                                                 |
| `OutboxDispatcher`                   | Per-node delivery, retry/backoff, dead-lettering; command semantics are registered per type by their owning service                                                                                          |

Services extend `ControlPlaneService` and reach each other through the late-bound `this.services` registry; each piece of in-memory state is owned by exactly one service.

### 3.4 Core Tables (SQLite WAL + Drizzle ORM, Control Plane Only)

Migrations live in `packages/daemon/src/db/migrations.ts`:

- **Migration 001**: `nodes`, `repos`, `node_repos`, `tasks`, `task_repos`, `provider_sessions`, `runs`, `decisions`, `artifacts`, `port_slots`, `process_groups`, `outbox_commands`, `events`, `idempotency_keys`.
- **Migration 002**: `vael_settings` (global orchestrator defaults) and `node_agent_configs` (per-node enabled flag, default model, command/args overrides, host-only env secrets).
- **Migration 003–005**: Configured-provider isolation (`configured`, `discovered_config_options_json`, `discovered_auth_methods_json`, `supports_logout`), per-provider/task `permission_mode` (`ask` / `auto_edits` / `full_auto`) and `provider_options_json`, and persisted `discovered_instructions_json` / `discovered_skills_json` on `task_repos`.
- **Migration 006**: Universal Models Orchestrator (`agent_profiles` capability profiles with `node_tags_json`, `read_only`, `instructions`, and `runs.profile_id` / `waiting_for_run_ids_json` / `resume_note` for race-free reactive parent wakeup).
- **Migration 007**: Persisted structured `runs.transcript_json` (full assistant text, reasoning text, and tool call inputs/outputs surviving page refreshes and high event volume).
- **Migration 019**: Hot-path SQLite indexes across `runs`, `decisions`, `task_repos`, `process_groups`, `outbox_commands`, `tasks`, `artifacts`, and leased `port_slots` to eliminate full table scans on task loading, reconciliation, and per-node outbox delivery.
- **Migration 020**: `run_journal` — append-only crash-recovery journal of live runs (coalesced deltas and tool calls per dispatch), deleted when the run settles.
- **Migration 021**: One-time prune of `run.delta` events of settled runs whose transcript is persisted.
- **Migration 026**: `runs.routing_source` / `routing_reason` — who chose each run's agent and model, backfilled for existing runs from their trigger, preset, and parent.
- **Migration 027**: `reviews` — cross-family reviews (reviewed commit range, reviewer family, verdict, findings, and whether the user handed them to the Lead or dismissed them).
- **Migration 029**: `counsel_requests` and `counsel_answers` — a question put to other model families about one Lead answer, each adviser's reply, and the outcome (weighed by which run, with what position, or dismissed).
- **Migration 034–035**: `task_queued_messages` (follow-up queuing and live steering) and dynamic task title lifecycle metadata (`title_source`, `title_version`, `title_context_hash`).
- **Migration `202612251820_provider_session_profiles_sync`**: `provider_sessions.profiles_fingerprint` for cache-clean incremental preset synchronization.
- **Migration `202612271400_add_artifact_repo_heads`**: `artifacts.repo_head_shas_json` and `task_repos.last_head_sha` for automatic commit anchoring and deterministic artifact staleness detection.

---

## 4. Workspace Layout, Local-First Repo Engine & Multi-Repo Skills

### 4.1 Node Disk Layout

```text
~/.vael/                         # Shared root in single-machine mode (~/.vael-node on remote nodes)
├── vael.db                      # SQLite WAL (Control Plane only)
├── agents/                      # Cached ACP Registry, custom.json overrides, SHA-256 verified binaries
│   ├── registry.json
│   ├── custom.json
│   └── bin/<agent-id>/<ver>/
├── repo-pool/                   # Bare clones used only when a local clone is absent
│   └── <slug>.git/
└── tasks/
    └── tsk_20261205_a1b2/
        ├── spec.md              # Original delegation intent (preserved after GC)
        ├── .env.task            # Isolated ports & namespace (VAEL_SLOT_ID/PORT/API_PORT/TMPDIR/COMPOSE_PROJECT_NAME)
        ├── tmp/                 # Per-task TMPDIR (deleted on GC)
        ├── artifacts/           # Evidence archive (preserved after GC)
        └── workspace/           # Default Lead Agent cwd (deleted on GC)
            ├── .vael-context.md # Projected task context + mounted repo/skill index
            ├── AGENTS.md        # Projected index for Codex / generic agents
            ├── CLAUDE.md        # Projected index for Claude agents
            ├── .agents/skills/  # Namespaced skill symlinks (<repo>--<skill>)
            ├── .claude/skills/  # Namespaced skill symlinks (<repo>--<skill>)
            └── repos/           # Dynamically mounted Git worktrees
                ├── web-app/     # branch: vael/<short-id>/web-app
                └── shared-sdk/  # branch: vael/<short-id>/shared-sdk
```

### 4.2 Local-First Mounting, Per-Repo Mutex & Isolation

- **Per-Repo Async Mutex (`KeyedAsyncLock`)**: Serializes `git fetch`, `worktree add`, and `worktree remove` per `repo_id` on each node, preventing `.git/packed-refs.lock` races under high concurrency.
- **Local-First + Bare Pool Fallback**: Mounts directly from existing local clones without touching the user's working tree or active branch, copying configured untracked `envCopyPatterns` (such as `.env.local`). Falls back to `git clone --bare` in `repo-pool/` when only a remote URL is available.
- **Port Slots & PGID Tracking**: Each active task leases a dedicated 100-port block (`10000 + slot_id * 100`) per node. Agent processes spawn in detached process groups (`PGID`) for clean `SIGTERM → SIGKILL` teardown.
- **Burn-After-Use GC & Crash Reconciliation**: Closing a task (`completed` or `killed`) kills tracked PGIDs, removes worktrees (and temporary `vael/*` branches on `killed`), releases port slots, and removes `workspace/` & `tmp/` while keeping `spec.md` and `artifacts/`. Startup and reconnect reconciliation automatically prunes orphan processes, worktrees, and leaked slots.

### 4.3 Multi-Repo `cwd`, Instructions & Skills Discovery Strategy

Coding agents discover `CLAUDE.md`, `AGENTS.md`, `.claude/skills/`, `.agents/skills/`, `.mcp.json`, and Git roots relative to their startup `cwd`—and do not rescan newly mounted directories mid-session. Vael solves this with a three-layer model:

1. **Coordinate at `workspace/`, Execute Inside `repos/<slug>/`**:
   - The **Lead Agent** launches repo-less at `cwd = workspace/` to plan, align cross-repo contracts, mount repos, and review outputs.
   - For deep repo-specific work, the Lead spawns focused **Worker Runs** via `vael_spawn_run(cwdScope: "repos/<slug>")`. Each worker starts with `cwd = workspace/repos/<slug>`, inheriting 100% of that repository's native instructions, skills, `.mcp.json`, and `.git` root in isolation.
2. **Mount-Time Discovery & Root Projection**:
   - `mountRepo()` scans the mounted worktree for instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.github/copilot-instructions.md`) and skills (`.agents/skills/*/SKILL.md`, `.claude/skills/*/SKILL.md`).
   - Discovered paths are returned directly in the `vael_mount_repo` MCP response, indexed in `workspace/AGENTS.md` and `workspace/CLAUDE.md` (without concatenating conflicting full files), and symlinked under collision-free namespaced folders (`<repoSlug>--<skillName>`).
3. **Single-Repo Fast Path**:
   - Tasks scoped to a single known repository can start directly with `cwdScope: "repos/<slug>"`.

---

## 5. ACP-First Agent Engine & `vael-mcp` Primitives

### 5.1 ACP-First + Official Registry

- `AcpRegistryManager` fetches and caches `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` (46+ agents including `claude-acp`, `codex-acp`, `antigravity-acp`, `gemini`, `opencode`, `cursor`) alongside local `~/.vael/agents/custom.json` overrides.
- Supports `npx`, `uvx`, custom command overrides, and **SHA-256 verified binary archive installation** (`installAgent`) with live streaming download/verify/extract progress (`vael.agentProgress`), live ACP `initialize` + `session/new` capability probing (`probeAgent`), and dynamic **ACP Authentication, Elicitation & Remote Loopback OAuth Relay** (`authenticate`, `elicitation/create` URL/form flows, SSRF-pinned `POST /api/agents/auth/:sessionId/relay-callback`, `auth/logout`) over ephemeral WebSocket notifications (`vael.agentAuth`).
- `AcpAgentAdapter` negotiates ACP v2 Preview with v1 fallback via `@agentclientprotocol/sdk`, injects `vael-mcp` via standard `session/new` `mcpServers` (using an absolute `process.execPath` command per ACP v2 rules), and normalizes all stream updates into Vael's `NormalizedRunEvent` union.
  - `session/update` notifications are taken off the stream before the SDK sees them (its `ClientApp` validates them against ACP v1's closed schema and drops whole notifications it does not know) and normalized by `SessionUpdateNormalizer` for both v1 and v2 shapes: message chunks and `messageId` upserts, `tool_call` / `tool_call_update` upserts, usage, and `cursor_update`. Run events are emitted in stream order, with `finished` always last.
  - Session continuity: a requested `session/fork` or `session/resume` (then `session/load`, with its history replay kept out of the run) falls back to a fresh `session/new` only when the agent rejects the request with a JSON-RPC error; transport failures fail the run. The fresh session is seeded with the hub's fallback handoff (`forkFallbackContextMd`, a full task handoff for resumes), and the hub records `run.session_fallback` on the run's timeline. `started.sessionContinuity` reports how the session was obtained.
- Built-in `MockProviderAdapter` powers zero-token end-to-end integration tests.

### 5.2 The `vael-mcp` Primitives

The bridge exposes the following tools, registered in `packages/mcp/src/server.ts`:

| Tool                     | Purpose                                                                                                                                   |
| :----------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- |
| `vael_list_nodes`        | Discover registered execution nodes across devices (OS, tags, online status)                                                              |
| `vael_list_profiles`     | Discover the delegation policy, Execution Presets (`id`, agent/model, options, `readOnly`, `nodeTags`, `useFor`) & ready providers/models |
| `vael_search_repos`      | Search cross-device repository metadata for repo-less planning                                                                            |
| `vael_list_repo_refs`    | Inspect a repo's default, active-task, local, and remote branches before mounting with a `baseRef`                                        |
| `vael_mount_repo`        | Mount a repo worktree on demand; returns path, branch, instructions & skills                                                              |
| `vael_spawn_run`         | Delegate a child run by `profileId` or explicit `agentId`/`model`/`nodeId`/`alias`/`cwdScope`                                             |
| `vael_wait_runs`         | Suspend the parent run cleanly (`waiting_children`); Control Plane auto-resumes via Delta Sync                                            |
| `vael_get_run`           | Read status and summary of a run within the same task                                                                                     |
| `vael_get_task_events`   | Slice the durable task event log by `seq` for cross-brain context recovery                                                                |
| `vael_request_decision`  | Post a structured Decision Card and asynchronously suspend the current run                                                                |
| `vael_publish_artifact`  | Attach checks, PR links, diffs, logs, or screenshots to the evidence slot                                                                 |
| `vael_list_tasks`        | Search or list tasks by keyword, repo slug, or status, with in-app links                                                                  |
| `vael_read_task_history` | Read the turns of this or another task, or recover one run's prompt, reply, and tool calls                                                |

### 5.3 Routing Record, Cross-Family Review & Lead Guidance

- **Routing record**: every run stores who chose its agent and model (`routingSource`) and a one-line reason, decided once at admission: the user's composer pick or preset, a Lead's explicit model or preset, a delegated child inheriting its parent's model, a continuation (child wake-up, decision resume, retry), or a Vael policy. Delegated and review runs show it as a tag; top-level turns show it in the speaker tooltip. Settings → Orchestrator → _Routing activity_ aggregates the last 30 days: runs per routing source, the delegation rate of each top-level model, review outcomes, and how often counsel changed the Lead's position.
- **On-demand cross-family review**:
  - **Trigger**: explicitly requested by the user via the Diff Inspector's per-repository _Review_ button. Vael reviews the commit range from the last effective review's `headSha` (or the mount's base ref) to `HEAD`. Reviews are never triggered automatically on turn completion, keeping token spend and timeline noise under explicit human control.
  - **Reviewer**: chosen from the ready agents on the repository's node without configuration. Vael prefers a model family that none of the runs since the previous review used, then another model of the same family, and skips the review when only the implementers' exact models are ready. Families come from the model name, then the agent id (`modelFamilyOf`).
  - **Run shape**: a read-only child of the latest top-level turn (`triggerKind: "review"`, `cwdScope: "repos/<slug>"`, alias `review:<slug>` so later reviews reuse the session). Its prompt is self-contained (task title, latest user request, commit list, budgeted diff) and carries no task history or orchestrator guidance, so the Lead's reasoning cannot anchor it. It never changes the task status and never blocks the composer.
  - **Result**: the reviewer ends with `VERDICT: clean | issues | blocking`. The timeline shows a review card with the findings; _Hand to Lead_ starts a normal user turn quoting them (refused while the Lead is mid-turn) and _Dismiss_ records the decision. Until one of the two happens, the timeline scrubber marks the turn that produced the commits; clean and handled reviews collapse to their header. Findings never reach the Lead otherwise: review runs are excluded from context deltas.
- **Counsel** (on request, for questions a diff review cannot cover):
  - **Trigger**: _Seek counsel_ under the latest Lead answer. The user can edit the question and choose up to two advisers. Vael offers one ready model per family other than the Lead's, and never falls back to the Lead's own family.
  - **Independence**: advisers run in parallel as read-only children of the answer (`triggerKind: "counsel"`) in fresh sessions. They receive the conversation before the question, never the Lead's answer or each other's. They get no `vael-mcp`, and their run token is accepted only for attachments. Changes the Lead already made to the workspace remain visible to them.
  - **Result**: each adviser answers under four fixed headings (recommendation, deciding reasons, strongest case against, not verified), so the card compares them point by point. A first answer stays sealed until the others are in, unless the user opens it. A reply that ignores the headings is shown in full.
  - **Outcome**: _Ask Lead to weigh these_ starts a Lead turn that quotes the answers and ends with `RECOMMENDATION:` and `POSITION: kept | revised | changed`; _Dismiss_ folds the card. There is no debate round, and nothing reaches the Lead otherwise. Like reviews, advisers never change the task's decision state or block the composer.
- **Lead guidance**: a fresh Lead session receives about eight lines naming only what one session cannot do (another model family, another repository's native context, another machine, a human decision) and the enabled preset ids. How to call each tool lives in the MCP tool descriptions; `vael_list_profiles` lists ready models on demand. The `manual` delegation policy injects nothing.

---

## 6. Client Experience, Diff Inspector & Visual Identity

- **Visual System**: React 19 + `@base-ui/react` headless primitives + CSS Modules + semantic design tokens (`packages/web/src/styles/tokens.css`), paired with **Plus Jakarta Sans** and **JetBrains Mono**.
  - **Forged Obsidian (Default Dark)** & **Archival Paper (Light)** dual themes tuned for long engineering sessions, anchored by Vael's **Forged Iron**, **Parchment**, **Deep Moss**, and **Amber Gold / Forged Brass** palette—reserving brass strictly for human decisions and focal highlights, with inverted high-contrast monochrome primary actions.
- **Conversational Mission Control & Capability-Driven Providers**:
  - **Streamlined Single-Rail Mission Control & `⌘K` Command Palette**: Collapsible 248px left sidebar with live Attention-priority task groups (`Needs Decision` → `Running` → `Failed` → collapsible `Archive`), global `⌘K` command palette (`⌘N` for new task), and an Attention Focus bar for rapid cross-task triage. Opening the Diff Inspector auto-collapses the sidebar to maximize code-review space.
  - **Ghost Composer, Editorial `72ch` Timeline & Keyboard Decision Triage**: Starting a new task opens a centered Draft Composer with weightless Ghost controls. Active tasks render a calm editorial conversation timeline with `@pierre/words` streaming Markdown, quiet left-bordered Thinking & Tool Call disclosures, keyboard-driven Decision Triage (`1–9` to select options, `⌘↵` to confirm), **Multi-Brain Squad filter pills**, and inline **Delta Context Sync** handoff dividers.
  - **Unified Flat Settings & Interactive ACP Auth**: Providers, Repositories, and Machines live in a unified hairline-divided Settings workspace (with no nested card boxes). Guided `POST /api/agents/:id/setup` streams binary installation progress (`downloading` → `verifying` → `extracting` → `probing`), dynamically renders each adapter's advertised `authMethods` and interactive `elicitation/create` sign-in flows (URL OAuth or API-key forms), and populates selectable models and ACP `configOptions` alongside Vael's native Permission Policy (`ask` / `auto_edits` / `full_auto`).
  - **Unified Right Inspector Drawer**: Collapsible right-hand inspector housing the Cross-Repo Git Diff viewer (`@pierre/diffs`), Workspace panel (mounted worktrees, discovered `AGENTS.md`/`CLAUDE.md` & projected `<repo>--<skill>` entries, port leases, integrated terminal), and Activity panel (artifacts & event log).
- **Client-First Notifications & Optional Desktop Shell**:
  - `packages/web` stays strictly shell-agnostic and runs as a standalone browser PWA using standard Web platform APIs:
    1. **App Badge**: Badges the number of tasks needing a decision plus pending tool approvals (Badging API) without stealing focus.
    2. **High-Signal Client Notifications**: Fires only on `decision.requested` and `run.failed`, as browser notifications or Service Worker Web Push; clicking a push notification focuses the exact task. The separate bot gateway consumes scoped turn events and live permission snapshots.
  - **Optional Desktop Shell (`apps/desktop`)**: An Electron wrapper that hosts the exact same `packages/web` UI through `HostBridge` while adding a multi-Hub Launcher, opt-in local Hub / standalone Node sidecar supervision, OS keychain token storage, TOFU certificate pinning, authenticating reverse-proxy sessions, Hub Handoff migration UI, native editor/terminal/picker actions, and protocol deep links.

---

## 7. Implementation Roadmap

| Milestone  | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Status    |
| :--------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------- |
| **M0**     | Control plane skeleton, SQLite WAL + Drizzle, `LocalInProcessNode`, local-first + bare-pool worktrees, per-repo mutex, port slots, PGID GC, Transactional Outbox, Dispatch Fencing, HTTP + WS JSON-RPC 2.0, CLI                                                                                                                                                                                                                                                                                                                                                                                            | Completed |
| **M1**     | Multi-repo instructions/skills discovery & projection, ACP Registry + ACP v2/v1 runner + `MockProviderAdapter`, `vael-mcp` 9-tool bridge, async Suspend/Resume decision loop, Dual-Layer `provider_sessions` Delta Sync                                                                                                                                                                                                                                                                                                                                                                                    | Completed |
| **M2a**    | SHA-256 verified ACP binary auto-installer, live ACP `initialize` probe, host-isolated provider config persistence, React 19 + `@base-ui/react` Mission Control UI (Forged Iron / Parchment palette), same-origin `vaeld` hosting                                                                                                                                                                                                                                                                                                                                                                          | Completed |
| **M2b**    | Outbound multi-device `RemoteWsNode` (`/ws/node`, `vael node join`), offline-node delayed Outbox GC over WS (the original thin Electron desktop shell was later removed in favor of the browser PWA)                                                                                                                                                                                                                                                                                                                                                                                                       | Completed |
| **M3**     | Collapsible Cross-Repo Git Diff Inspector (`@pierre/diffs`, multi-device), WASM Markdown rendering (`@pierre/words`) (the desktop external-terminal escape hatch was later removed)                                                                                                                                                                                                                                                                                                                                                                                                                        | Completed |
| **M4**     | Conversational Draft Composer & editorial Chat Timeline, strict Configured-Provider isolation, streaming binary setup progress, dynamic ACP Auth & `elicitation/create` flows, remote OAuth loopback relay, ACP `configOptions` & permission policies, unified Settings, `⌘K` Command Palette, keyboard Decision Triage, and Forged Obsidian / Archival Paper UI polish                                                                                                                                                                                                                                    | Completed |
| **M5**     | Universal Models Orchestrator: extensible `AgentProfile` capability profiles (with `readOnly`, `nodeTags` affinity, custom instructions), `vael_list_profiles` & `vael_wait_runs` MCP primitives, race-free reactive `waiting_children` parent wakeup via Delta Sync, Settings Profiles UI, Composer Profile handoff, and collapsible Timeline Delegation Cards                                                                                                                                                                                                                                            | Completed |
| **M6**     | MVP delivery hardening: dirty-worktree close protection (the original Git Ship Loop and `vael_mark_ready` hand-off were later removed: agents commit themselves, and a finished turn hands control back), interactive ACP `session/request_permission` approvals, ACP usage extraction & `session/load` fallback, persisted structured run transcripts, per-task event history sync, expandable tool call inputs/outputs, startup orphan-run recovery & one-click Retry, Repo edit/delete & Task Unmount UI, `vael daemon status/stop`, and automatic `0600` bearer-token protection on non-loopback binds | Completed |
| **Future** | Out-of-process Event/RPC plugin system (IM notifications, custom verifiers, cross-repo PR orchestration) and optional on-demand single-session PTY drawer                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Planned   |
