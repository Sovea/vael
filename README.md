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
- **Cross-Family Review & Visible Routing**: When a turn ends with new commits, a read-only model from a different family reviews them, and you decide whether the Lead acts on the findings. Every run records who chose its model, and Settings shows routing and review activity over the last 30 days.
- **Counsel**: When an answer matters, ask up to two models from other families the same question. They answer independently without seeing the Lead's reply, you compare them point by point, and the Lead weighs them and says whether its position changed.
- **Multi-Device Machine Pairing (`vael node serve` / `vael node join`)**: Connect VPS hosts, GPU boxes, or Tailscale machines directly from the Hub UI via URL + one-time pairing code (no hub ports exposed), or link NAT-restricted laptops outbound with a single-use pairing code and scoped per-machine credentials. MCP tool calls and attachments tunnel back over the node WebSocket automatically.
- **Attention-First Mission Control UI**: Custom React 19 + `@base-ui/react` + CSS Modules interface styled in Vael's **Forged Iron (`#1C1E21`) / Parchment (`#F3EFE6`) / Deep Moss (`#233D32`) / Amber Gold (`#D49A3A`)** palette, served same-origin by `vaeld` to desktop and mobile browsers, with app badges, browser notifications, and Web Push for decisions and failures.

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
│   └── web/                 # React 19 + Vite + @base-ui/react + CSS Modules Mission Control UI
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
# Local-only loopback (no bearer token required)
pnpm vael daemon start --host 127.0.0.1 --port 7420

# Or bind for remote LAN / Tailscale / VPS access (auto-generates ~/.vael/auth.token)
pnpm vael daemon start --host 0.0.0.0 --port 7420
pnpm vael daemon token
```

`vael daemon start` runs persistently in the background by default (using `systemd --user` on Linux, `launchd` on macOS, or a detached background process on Windows/containers). Pass `--foreground` to stay attached in the current shell, or `--no-autostart` to skip login/boot auto-start.

```bash
# Check status, inspect logs, restart, or stop the daemon
pnpm vael daemon status
pnpm vael daemon logs -f
pnpm vael daemon restart
pnpm vael daemon stop
```

Open `http://127.0.0.1:7420` (or your remote hub URL) in your browser to access the Mission Control UI. On remote hosts, the browser prompts for the bearer token printed by `pnpm vael daemon token` (or `cat ~/.vael/auth.token`).

You can also drive tasks from the CLI:

```bash
# Register a local Git repository (or clone/create one)
pnpm vael repo add --path ~/dev/my-app

# Inspect available ACP Registry coding agents
pnpm vael agent list

# Delegate a repo-less task
pnpm vael new "Implement refresh token rotation" --spec "Coordinate web-app and auth-sdk"

# Check the Attention Inbox and answer pending decisions
pnpm vael inbox
pnpm vael decide <decision-id> --option cookie
```

### Connect a Remote Execution Machine

**Direct link (recommended — add from Hub UI via URL + pairing code):**

On the remote machine (VPS, GPU box, or Tailscale peer):

```bash
pnpm vael node serve --name gpu-box --tags linux,gpu --ssh-host gpu-box.tailnet
```

This starts `vael-node` persistently in the background and prints a machine URL, a 12-character one-time pairing code, and a single-line `vael-pair://...` quick-paste string. Open **Settings → Machines → Connect machine** in the Vael Hub UI (or run `pnpm vael node connect <url> --code <code>`) to pair it. Run `pnpm vael node pair` anytime on the machine for a fresh pairing code.

**Behind NAT (outbound node join with a one-time hub pairing code):**

When the remote machine sits behind a firewall or home NAT and cannot accept incoming connections, open **Settings → Machines → Connect machine → Behind NAT** to generate a 10-minute single-use pairing code, then run on the remote machine:

```bash
pnpm vael node join https://<your-hub-host>:7420 --code <PAIRING-CODE> \
  --name macbook-pro \
  --tags darwin,macos-gui,xcode \
  --ssh-host macbook.tailnet
```

Both modes save scoped per-machine credentials to `~/.vael-node/node.json` (`0600`) without copying the hub master token, tunnel `vael-mcp` and attachment fetches over the node WebSocket, and run persistently via the OS supervisor (`systemd --user` / `launchd`) or a detached daemon:

```bash
pnpm vael node status
pnpm vael node logs -f
pnpm vael node restart
pnpm vael node stop        # pass --drain to finish active runs before exiting
pnpm vael node leave       # stop node, remove OS service, and clear pairing config
```

---

## Documentation

- [Architecture Blueprint](docs/architecture.md)
- [Tech Stack & ADRs](docs/tech-stack.md)
- [Agent Guidelines](AGENTS.md)
