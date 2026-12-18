# Vael

**Vael** is a **Task-Centric**, multi-device AI engineering orchestrator built around stable operating-system-style interfaces.

Instead of wrapping a single IDE or a single Git repository, Vael decouples **the durable Task ledger (Control Plane)**, **stateless/swappable coding agents (Brains)**, and **local or remote execution machines (Hands)**—enabling repo-less task delegation, cross-repository Git worktree workspaces, heterogeneous model mixing, and asynchronous human decision loops.

---

## Core Capabilities

- **Task-First & Repo-Less Launch**: Delegate a task with plain intent before mounting any repository. Vael provisions an isolated task container (`spec.md`, `.env.task`, dedicated 100-port slot) and lets the Lead Agent discover and mount repositories on demand.
- **Local-First Cross-Repo Worktrees + Bare Pool Fallback**: Reuses existing local Git clones with per-repository async mutexes (preserving working trees and copying configured `.env.local` files), falling back to a bare repository pool when only a remote URL is known.
- **Multi-Repo Instructions & Skills Projection**: Automatically scans mounted worktrees for `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/skills/`, and `.claude/skills/`, projects collision-free namespaced skill symlinks (`<repo>--<skill>`), and supports repo-scoped worker runs (`cwdScope: "repos/<slug>"`) so each repository's native context applies cleanly.
- **ACP-First Engine + Official ACP Registry**: Integrates 46+ coding agents (`claude-acp`, `codex-acp`, `antigravity-acp`, `gemini`, `opencode`, etc.) via `@agentclientprotocol/sdk` (ACP v2 Preview with v1 fallback), including SHA-256 verified binary installation, live `initialize` probing, and a zero-token `MockProviderAdapter`.
- **Multi-Model Handoff & Fault Tolerance**:
  - **Dual-Layer Session Delta Sync** (`provider_sessions`) preserves prompt caches when switching models back and forth inside the same task;
  - **Transactional Outbox + Dispatch ID Fencing** guarantees crash-safe delivery, offline-node delayed GC, and stale-worker isolation;
  - **Async Suspend & Resume Decisions** release the agent process while waiting for human input and automatically resume once answered.
- **Multi-Device Outbound Nodes (`vael node join`)**: Connect laptops, macOS build hosts, GPU boxes, or secondary servers outbound over WebSocket (`/ws/node`) with zero inbound ports required.
- **Attention-First Mission Control UI & Thin Desktop Shell**: Custom React 19 + `@base-ui/react` + CSS Modules interface styled in Vael's **Forged Iron (`#1C1E21`) / Parchment (`#F3EFE6`) / Deep Moss (`#233D32`) / Amber Gold (`#D49A3A`)** palette, served same-origin by `vaeld` and optionally wrapped by a thin Electron shell (`packages/desktop`) for tray badges, click-to-focus native notifications, and global `Cmd/Ctrl+Shift+V` delegation.

---

## Workspace Structure

```text
Vael/
├── docs/
│   ├── architecture.md      # System blueprint, domain model, and protocols
│   └── tech-stack.md        # Architecture Decision Records (ADRs)
├── packages/
│   ├── shared/              # Zod schemas, domain types, KeyedAsyncLock, JSON-RPC & NodeExecutor contracts
│   ├── node/                # Repo scanner, worktree+mutex+GC, workspace projection, ACP Registry/Runner, outbound WS client
│   ├── mcp/                 # vael-mcp stdio MCP bridge exposing orchestration primitives to agents
│   ├── daemon/              # vaeld control plane: SQLite WAL + Drizzle, Outbox, Hono HTTP + WS, same-origin Web hosting
│   ├── cli/                 # vael CLI (daemon, repo, task, run, inbox, decide, agent, node)
│   ├── web/                 # React 19 + Vite + @base-ui/react + CSS Modules Mission Control UI
│   └── desktop/             # Thin Electron shell (tray badge, native notifications, global hotkey, IDE launcher)
├── AGENTS.md                # Guidelines for AI coding agents working in this repo
└── package.json
```

---

## Quick Start

### Prerequisites

- Node.js `>= 22` (tested on Node 24 LTS)
- `pnpm` (`corepack enable pnpm`)
- `git`

### Install, Build, and Test

```bash
pnpm install
pnpm build
pnpm lint
pnpm test
```

### Start the Control Plane (`vaeld`)

```bash
pnpm vael daemon start --host 127.0.0.1 --port 7420
```

Open `http://127.0.0.1:7420` in your browser to access the Mission Control UI, or use the CLI:

```bash
# Index local repositories for repo-less planning
pnpm vael repo scan ~/dev

# Inspect available ACP Registry coding agents
pnpm vael agent list

# Delegate a repo-less task
pnpm vael new "Implement refresh token rotation" --spec "Coordinate web-app and auth-sdk"

# Check the Attention Inbox and answer pending decisions
pnpm vael inbox
pnpm vael decide <decision-id> --option cookie
```

### Join a Remote Device (NAT-Friendly Outbound Node)

```bash
pnpm vael node join https://<your-hub-host>:7420 \
  --name macbook-pro \
  --tags darwin,macos-gui,xcode \
  --ssh-host macbook.tailnet \
  --token <your-auth-token>
```

### Run the Electron Desktop Shell (macOS / Windows / Desktop Linux)

On a desktop workstation, enable Electron binary download in `pnpm-workspace.yaml` (`electron: true`), reinstall, and launch against your local or remote `vaeld` hub:

```bash
VAEL_HUB_URL=http://127.0.0.1:7420 pnpm --filter @vael/desktop start
```

---

## Documentation

- [Architecture Blueprint](docs/architecture.md)
- [Tech Stack & ADRs](docs/tech-stack.md)
- [Agent Guidelines](AGENTS.md)
