# Vael

**Vael** is a task-centric, multi-device AI engineering orchestrator.

Instead of wrapping a single IDE or repository, Vael separates the durable task ledger (`vaeld`), swappable coding agents via ACP, and local or remote execution machines (`vael-node`)—supporting repo-less task launch, cross-repository Git worktrees, multi-model handoff, cross-family reviews, and asynchronous human decisions.

---

## Quick Start

Requires **Node.js `>= 22`** (tested on Node 24 LTS), **pnpm**, and **git**.

```bash
pnpm install
pnpm build
pnpm vael daemon start
```

Open **`http://127.0.0.1:7420`** in your browser. `vael daemon start` includes a built-in local execution host and runs persistently in the background (`systemd --user`, `launchd`, or detached).

- **Remote Hub access** (LAN / Tailscale / VPS): start with `pnpm vael daemon start --host 0.0.0.0` and read the generated login token with `pnpm vael daemon token`.
- **Manage the daemon**: `pnpm vael daemon status | logs -f | restart | stop` (pass `--foreground` in containers).

---

## Add a Remote Machine

On any VPS, GPU box, or Tailscale machine:

```bash
pnpm vael node serve
```

It starts `vael-node` in the background and prints a machine URL, a one-time pairing code, and a `vael-pair://...` string. In the Hub UI, open **Settings → Machines → Connect machine** and paste it (or run `pnpm vael node connect <vael-pair://...>`).

- **Machine behind NAT**: generate a one-time code in **Settings → Machines → Connect machine → Behind NAT**, then run `pnpm vael node join <hubUrl> --code <CODE>` on the remote machine.
- **Manage a node**: `pnpm vael node pair | status | logs -f | stop | leave`.

---

## Core Capabilities

- **[Bot connections](docs/bot.md)** pair a DingTalk group or direct chat from **Settings → Bots → Channels** or `vael bot connect dingtalk`. Set instructions, Markdown and streaming in [Behavior & replies](docs/bot.md#behavior-and-replies). Find topics and pending requests in **Bot conversations**. The Hub runs the gateway in the background. Only the approved owner can start tasks and respond to approvals. [Feishu direct messages](docs/bot.md#run-feishu-in-the-foreground) are available through the foreground gateway.
- **Task-First & Repo-Less Launch**: Start a task from plain intent and mount repositories on demand into isolated Git worktrees with per-repo locks and port slots.
- **Multi-Repo Context & Skills**: Discovers `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and skills across mounted repos, projecting collision-free `<repo>--<skill>` symlinks.
- **46+ ACP Agents**: Integrates coding agents (`claude-acp`, `codex-acp`, `antigravity-acp`, `gemini`, `opencode`, etc.) via `@agentclientprotocol/sdk` and the Official ACP Registry.
- **Multi-Model Handoff, Review & Counsel**: Preserves prompt caches across model switches, runs automatic cross-family commit reviews, and lets you ask up to two other model families for independent counsel.
- **Fault-Tolerant & Secure**: Atomic SQLite transactions with a Transactional Outbox, scoped per-machine pairing credentials, WS-tunneled MCP/attachments, and ephemeral run-scoped tokens.
- **Browser-Native Mission Control**: React 19 + `@base-ui/react` + CSS Modules PWA served same-origin by `vaeld` with browser notifications, badges, and Web Push.

---

## Workspace & Development

```text
packages/
├── shared/   # Zod schemas, domain types, pairing helpers, JSON-RPC contracts
├── node/     # Worktree engine, workspace projection, ACP runner, node server/client
├── mcp/      # vael-mcp stdio bridge for agent orchestration tools
├── daemon/   # vaeld control plane (SQLite WAL + Drizzle, Outbox, Hono HTTP + WS)
├── bot/      # Standalone gateway, durable message queues, mock, DingTalk and Feishu adapters
├── cli/      # vael CLI (daemon, node, repo, task, run, inbox, decide, agent, bot)
└── web/      # React 19 + Vite Mission Control UI
```

```bash
pnpm format     # Biome format
pnpm typecheck  # TypeScript strict check
pnpm lint       # Biome lint
pnpm test       # Deterministic zero-token Vitest suite
```

## Documentation

- [Architecture Blueprint](docs/architecture.md)
- [Tech Stack & ADRs](docs/tech-stack.md)
- [Agent Guidelines](AGENTS.md)
