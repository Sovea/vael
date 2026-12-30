# Vael Tech Stack & Architecture Decision Records (ADR)

This document records the foundational technology decisions for **Vael v1**, serving as the engineering baseline for implementation, review, and evolution across the monorepo.

---

## ADR-001: Runtime, Language & Tooling

- **Decision**: **Node.js 24 LTS + TypeScript (`strict: true`) + Pure ESM (`"type": "module"`) + pnpm Workspace + Biome + Vitest**.
- **Rationale**:
  - Vael relies heavily on OS process groups (`PGID`), native addons (`better-sqlite3`, `node-pty`), `@modelcontextprotocol/sdk`, and `@agentclientprotocol/sdk`—all first-class citizens on Node.js LTS.
  - `pnpm` enforces strict dependency isolation and hard-links packages cleanly across the eight workspace packages (plus the standalone `apps/desktop` shell).
  - **Biome** replaces ESLint + Prettier with a single zero-conflict, sub-100ms check/format toolchain.
  - **Vitest** natively runs TypeScript ESM unit and real Git/SQLite/WebSocket integration tests.

---

## ADR-002: Persistence & Transactional Guarantees

- **Decision**: **SQLite (`better-sqlite3` in WAL mode) + Drizzle ORM + timestamp-prefixed immutable SQL migrations** on the Control Plane (`vaeld`). Execution nodes (`vael-node`) do not depend on SQLite. A standalone bot gateway uses its own private SQLite file for routing and message delivery. It accesses control-plane state through HTTP.
- **Invariants**:
  1. Always enable `PRAGMA journal_mode = WAL;`, `PRAGMA foreign_keys = ON;`, and `PRAGMA busy_timeout = 5000;`.
  2. Business state mutations, `events(seq)` insertions, and `outbox_commands` dispatches MUST commit inside the same synchronous SQLite transaction.
  3. Every execution dispatch mints a unique `dispatch_id` fencing token to reject stale worker reports.

---

## ADR-003: Wire Protocol (Client ↔ Hub & Node ↔ Hub)

- **Decision**: **Hono (HTTP) + Bidirectional JSON-RPC 2.0 over WebSocket + Monotonic `seq` Event Sync + Dedicated Binary Channels**.
  - **HTTP (Hono)**: Same-origin static Web UI hosting, artifact streaming, health checks, and run-scoped `/api/mcp/*` bridge endpoints.
  - **WebSocket Signaling (`/ws/client` & `/ws/node`)**: Bidirectional JSON-RPC 2.0 with `protocolVersion` negotiation, heartbeats, idempotent `clientRequestId` writes, and single-socket multiplexing—aligned with ACP and MCP.
  - **State Sync**: Global monotonic `seq` cursor allows reconnect replay (`hello({ lastSeq })`) without gaps or duplicate UI updates.
  - **Binary Bypass**: Interactive PTY sessions use dedicated raw binary WebSocket frames (`/ws/terminal`) so terminal output never blocks JSON-RPC control traffic.
  - **Polyglot Headroom**: Shared Zod schemas in `packages/shared` export clean JSON Schema, leaving the door open for future Rust/Go `vael-node` binaries or native clients without protocol changes.

---

## ADR-004: Concurrency & Observability

- **Decision**: **Standard async TypeScript + `KeyedAsyncLock` (per-repo & per-task mutexes) + Typed `VaelError` + `pino` structured logging** (no `Effect-TS`).
- **Rationale**:
  - Concentrating concurrency safety into four explicit primitives (Keyed Locks, Atomic State+Event Tx, Transactional Outbox, Dispatch Fencing) maximizes readability, maintainability, and AI-assisted development speed without the learning curve of a custom functional runtime.
  - Structured logs carry correlation IDs (`taskId`, `runId`, `nodeId`, `dispatchId`) for multi-device debugging.

---

## ADR-005: Agent Integration Engine (ACP-First + Official Registry)

- **Decision**: **Agent Client Protocol (ACP v2 Preview with v1 compatibility) + Official ACP Registry (`cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) + Built-in `MockProviderAdapter`**.
- **Rationale**:
  - The official ACP Registry provides standardized metadata and distributions (`binary` + `sha256`, `npx`, `uvx`) for 46+ coding agents (`claude-acp`, `codex-acp`, `antigravity-acp`, `gemini`, `opencode`, `cursor`, etc.).
  - ACP natively supports `cwd` and `mcpServers` in `session/new`, `session/resume` for async suspend/resume, and `initialize` probing.
  - **Wire Isolation**: All `@agentclientprotocol/sdk` types stay confined inside `packages/node/src/providers/acp/` and map to Vael's stable `NormalizedRunEvent` union, protecting the control plane and UI from ACP v2 preview churn.
  - **Dual-Layer Session Delta Sync**: `provider_sessions` tracks `synced_until_seq` per `(task, node, alias, agent, model)` so cross-model switches preserve underlying prompt caches.

---

## ADR-006: Frontend UI, Rich Rendering & Browser-First Client Shells

- **Decision**:
  - **Core Web UI (`packages/web`)**: **React 19 + Vite 8 + `@base-ui/react` + semantic `tokens.css` + CSS Modules**, styled in Vael's **Forged Iron (`#1C1E21`) / Parchment (`#F3EFE6`) / Deep Moss (`#233D32`) / Amber Gold (`#D49A3A`)** palette.
  - **Diff & Streaming Markdown (Zero Tailwind)**: **`@pierre/diffs`** for the collapsible multi-repo Git Diff Inspector (virtualized, Unified/Split, Shiki highlighting) and **`@pierre/words`** (WASM incremental parser with native CJK support, isolated behind `<MarkdownView>`), sharing `@pierre/highlights`.
  - **State Management**: **Zustand** store consuming `/ws/client` monotonic event streams with fine-grained subscriptions.
  - **Browser-First PWA + Optional Desktop Shell (`apps/desktop`)**: `packages/web` MUST NOT depend on any native shell; it ships as a same-origin installable PWA using standard Web platform APIs (Badging API, browser notifications, Service Worker Web Push). For desktop users connecting to local or multiple remote Hubs, `apps/desktop` provides an optional Electron shell interacting exclusively through a `HostBridge` seam—adding a multi-Hub Launcher, opt-in local Hub / standalone Node sidecar supervisor, OS keychain credential storage, TOFU certificate pinning, authenticating reverse-proxy sessions, and Hub Handoff migration.
  - **Notifications & Extensibility**: Client notifications use the browser, Web Push or the desktop bridge. The [bot gateway](bot.md) runs in a separate process and polls the scoped Integration API for turn events, permissions and optional live reply snapshots. Platform protocols live in channel adapters. Managed credentials live in private files on the Hub and go to the worker over IPC.
  - **Multi-Device Reuse**: `vaeld` directly serves the built `packages/web/dist` bundle so desktop browsers, the optional Electron shell, and mobile devices over Tailscale share one exact UI codebase.

---

## Summary Matrix

| Layer              | Selection                                                      | Primary Benefit                                                |
| :----------------- | :------------------------------------------------------------- | :------------------------------------------------------------- |
| Runtime / Monorepo | Node.js 24 LTS + pnpm + ESM + TS `strict`                      | Stable native ecosystem, strict workspace isolation            |
| Lint / Test        | Biome + Vitest                                                 | Sub-100ms formatting/lint + fast real Git/WS tests             |
| Control Plane DB   | `better-sqlite3` (WAL) + Drizzle ORM                           | Synchronous atomic transactions + typed SQL migrations         |
| Wire Protocol      | Hono HTTP + Bidirectional JSON-RPC 2.0 over WS                 | NAT-friendly multi-device RPC, aligned with ACP/MCP            |
| Fault Tolerance    | Keyed Lock + Transactional Outbox + Dispatch Fencing           | Eliminates Git lock races, split-brain crashes & stale writes  |
| Agent Engine       | ACP v2/v1 + Official Registry + `vael-mcp` + `MockAdapter`     | 46+ coding agents out of the box + zero-token regression suite |
| Frontend UI        | React 19 + `@base-ui/react` + CSS Modules                      | Accessible headless primitives + bespoke visual identity       |
| Client Shell       | Browser-first PWA + optional Electron Desktop (`apps/desktop`) | One UI codebase across web/mobile + optional desktop launcher  |
