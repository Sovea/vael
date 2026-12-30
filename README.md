<p align="center">
  <img src="packages/web/public/icons/icon-512.png" width="96" height="96" alt="Vael icon" />
</p>

<h1 align="center">Vael</h1>

<p align="center">
  Task-centric AI engineering orchestrator.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> &nbsp;/&nbsp;
  <a href="#connect-a-remote-machine">Remote machines</a> &nbsp;/&nbsp;
  <a href="#what-vael-does">Capabilities</a> &nbsp;/&nbsp;
  <a href="#development--packaging">Development</a> &nbsp;/&nbsp;
  <a href="#documentation">Docs</a>
</p>

<br />

Vael separates the durable task ledger (`vaeld`), interchangeable coding agents over [ACP](https://agentclientprotocol.com), and local or remote execution machines (`vael-node`). Start work from plain intent on any device, mount one or many repositories on demand, switch models mid-task while preserving reusable provider sessions and prompt-cache locality, and steer active runs in real time.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/topology-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/topology-light.svg" />
    <img src="docs/assets/topology-dark.svg" width="880" alt="Vael architecture: Browser PWA and CLI connect over WebSocket JSON-RPC to the vaeld control plane, which orchestrates local and remote vael-node hosts running ACP agents." />
  </picture>
</p>

---

## Quick start

Requires **Node.js `>= 22`** (tested on Node 24 LTS) and **git**. Runs on macOS, Linux, and Windows.

```bash
npm install -g @sovea/vael        # stable releases (or @sovea/vael@next for prereleases)
vael daemon start
```

Open **`http://127.0.0.1:7420`** in your browser. `vael daemon start` bundles a built-in local execution node and registers a background service (`launchd`, `systemd --user`, Windows Task Scheduler, or detached).

- **Expose across LAN / Tailscale / VPS**: start with `vael daemon start --host 0.0.0.0` and print the generated login token with `vael daemon token`.
- **Enable native HTTPS / WSS** (for LAN PWA install & Web Push without an external proxy): pass `--tls-cert <fullchain.pem> --tls-key <privkey.pem>` (optional `--tls-ca <ca.pem>`, or `--no-tls` to revert). Renewed certificates hot-reload automatically without dropping connections (`SIGHUP` and **Settings → General → Reload cert** are also supported).
- **Operate the hub**: `vael daemon status | logs -f | restart | stop` (pass `--foreground` in containers).
- **Upgrade a global install**: run `vael update` (or `vael update next` for prereleases) to install from npm and restart active services cleanly.

---

## Connect a remote machine

On any VPS, GPU workstation, or Tailscale host:

```bash
npm install -g @sovea/vael
vael node serve
```

This starts `vael-node` in the background and prints ranked candidate endpoints, a scannable terminal QR code, a one-time pairing code, and a `vael-pair://...` URI. Open **Settings → Machines → Connect machine** in the Hub UI to scan or paste it—or run:

```bash
vael node connect <vael-pair://...>
```

- **Machine behind NAT**: generate an outbound join code in **Settings → Machines → Connect machine → Behind NAT**, then run `vael node join <hubUrl> --code <CODE>` on the remote host.
- **Manage a node**: `vael node pair | status | logs -f | restart | stop | leave`.

---

## What Vael does

| Area                               | Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| :--------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Task-first workspaces**          | Start tasks without picking a repo first. Mount one or multiple repositories on demand—defaulting to direct local checkouts with automatic Git worktree fallback, per-repo locks, and isolated port slots.                                                                                                                                                                                                                                   |
| **Multi-repo context & skills**    | Discovers `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and repo skills automatically, projecting collision-free `<repo>--<skill>` symlinks while keeping deep repo work scoped to its own directory.                                                                                                                                                                                                                                               |
| **ACP agents & routing**           | Integrates `claude-acp`, `codex-acp`, `antigravity-acp`, `gemini`, `opencode`, and other agents from the Official ACP Registry via `@agentclientprotocol/sdk`. Route work with `@preset` chips, live schedulability filtering, parallel fan-out, on-demand cross-family review, and session-preserving model handoffs.                                                                                                                       |
| **Live run control**               | Follow streaming work through the Living Ledger and Active Frontier timeline. Queue follow-ups or steer active runs mid-flight, adjust run permissions live, resolve inline tool approvals, track commit-anchored evidence artifacts with staleness detection, and preview or download workspace files, diffs, images, and sandboxed HTML deliverables.                                                                                      |
| **[Bot connections](docs/bot.md)** | Pair a DingTalk group or direct chat in **Settings → Bots → Channels** or with `vael bot connect dingtalk`. Configure [replies](docs/bot.md#behavior-and-replies) and review requests in **Bot conversations**. [Feishu](docs/bot.md#run-feishu-in-the-foreground) supports direct messages in the foreground gateway.                                                                                                                       |
| **Browser-first PWA & Desktop**    | Installable React 19 + `@base-ui/react` Mission Control UI served same-origin by `vaeld` over HTTP or native HTTPS/WSS (with zero-downtime cert hot-reload), standalone desktop & mobile windows, browser badges, Web Push, curated or custom OKLCH themes, plus an optional Electron desktop shell (`apps/desktop`) with multi-Hub Launcher, sidecar supervisor, OS keychain, TOFU cert pinning, and authenticating reverse-proxy sessions. |
| **Fault-tolerant & isolated**      | Synchronous SQLite WAL transactions with a Transactional Outbox, dispatch fencing, timestamped migrations with atomic pre-migration backups, Hub-to-Hub Handoff migration with split-brain locking, per-machine outbound proxies, WS-tunneled MCP/attachments, and ephemeral run-scoped tokens so credentials never enter the sandbox.                                                                                                       |

> **Experimental:** Cross-family **Counsel** (querying independent model families side-by-side on a Lead answer) can be enabled in **Settings → Experimental**.

---

## Development & packaging

```text
packages/
├── shared/   # Zod schemas, domain contracts, branding, pairing & JSON-RPC types
├── i18n/     # Typed ICU MessageFormat catalogs and locale loaders (en, zh-CN)
├── node/     # Repo mounts & worktrees, workspace projection, ACP runner, node client/server
├── mcp/      # vael-mcp stdio bridge for agent orchestration tools
├── daemon/   # vaeld control plane (SQLite WAL + Drizzle, Outbox, Hono HTTP/HTTPS + WS/WSS)
├── bot/      # Standalone gateway, durable message queues, mock, DingTalk and Feishu adapters
├── cli/      # vael CLI (daemon, node, repo, task, run, inbox, decide, agent, bot, update)
└── web/      # React 19 + Vite Mission Control PWA
apps/
└── desktop/  # Optional Electron shell (multi-Hub Launcher, sidecar supervisor, OS keychain)
```

Run from source (requires **pnpm**):

```bash
pnpm install
pnpm build
pnpm vael daemon start
```

Run the full verification suite before submitting changes:

```bash
pnpm version:check  # Verify all workspace manifests share one version
pnpm format         # Biome format
pnpm build          # Build core packages and Web UI
pnpm typecheck      # Strict TypeScript check
pnpm lint           # Biome lint
pnpm test           # Deterministic zero-token Vitest suite
pnpm pack:npm       # Stage minified single-package npm bundle into dist-pkg/
pnpm pack:smoke     # Verify tarball manifest, static import closure, and isolated install E2E
```

- **Isolated dev instance**: `pnpm dev:isolated` runs a separate hub on port `7421` against `~/.vael-dev`.
- **Single-package npm build & rebranding**: `pnpm pack:npm` bundles and minifies the CLI, daemon, node, MCP bridge, and Web UI into `dist-pkg/` (pass `VAEL_PACK_MINIFY=0` for unminified debugging). Copy [`brand.example.json`](brand.example.json) to `brand.json` (with optional `iconsDir`) to produce a white-labeled distribution without editing source code.
- **Releases**: Bump all manifests with `pnpm version:set <x.y.z>`, commit to `main`, and publish a GitHub Release tagged `v<x.y.z>` (or `v<x.y.z>-rc.1` marked as pre-release without modifying source) to trigger OIDC Trusted Publishing to `@sovea/vael`.

---

## Documentation & License

- [Architecture Blueprint](docs/architecture.md)
- [Tech Stack & ADRs](docs/tech-stack.md)
- [Agent Guidelines](AGENTS.md)
- [MIT License](LICENSE)
