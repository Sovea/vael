# AGENTS.md — Repository Guidelines for Vael

This file defines engineering standards, architectural invariants, and workflow rules for coding agents contributing to **Vael**.

---

## 1. Language & Documentation Policy

- **English only across the repository**: All documentation (`README.md`, `AGENTS.md`, `docs/**`), code comments, identifiers, UI copy, error messages, test descriptions, and commit messages MUST be written in clear, idiomatic English.

---

## 2. Core Architectural Invariants

1. **Orchestrator, Not Harness**:
   - Do not build custom LLM tool loops or model-specific prompt harnesses.
   - Integrate external coding agents via **ACP (`@agentclientprotocol/sdk`) + Official ACP Registry** inside `packages/node/src/providers/acp/`, translating wire messages into Vael's stable `NormalizedRunEvent` union.
2. **Control Plane / Brain / Hand Decoupling**:
   - `packages/daemon` (`vaeld`) owns SQLite state, append-only `events(seq)`, Transactional Outbox (`outbox_commands`), and client/node transports.
   - `packages/node` (`vael-node`) MUST NOT depend on SQLite; it implements `NodeExecutor` identically for both `LocalInProcessNode` and outbound `VaelNodeWsClient`.
   - `packages/web` is a plain browser SPA served same-origin by `vaeld`; it MUST NOT depend on a native shell. Use standard Web platform APIs (Notifications, Badging, Service Worker Web Push) for OS integration.
3. **Atomic State + Event + Outbox Transactions**:
   - Every control-plane state mutation, `events` insertion, and `outbox_commands` enqueue MUST commit inside a single synchronous `better-sqlite3` transaction. Broadcast events to subscribers only after the transaction succeeds.
4. **Concurrency & Fault Tolerance**:
   - Use `KeyedAsyncLock` from `@vael/shared` for per-repo Git operations and per-task lifecycle mutations.
   - Enforce `currentDispatchId` fencing on run events and run-scoped MCP tokens (`verifyDispatchFence`).
5. **Security Boundary (Credentials Never Enter the Sandbox)**:
   - Hub auth tokens, node pairing tokens, and agent API keys (`node_agent_configs.env_json`) MUST NEVER be written into `.env.task` or returned in plaintext by API endpoints (expose `envKeys` only).
   - Every Run receives an ephemeral, run-scoped `VAEL_RUN_TOKEN` bound to `(taskId, runId, dispatchId)` that is revoked on completion or cancellation.
6. **Multi-Repo `cwd` & Skills Isolation**:
   - Never merge full `CLAUDE.md`/`AGENTS.md` files from different repos into one blob.
   - Project an index + namespaced skill symlinks (`<repoSlug>--<skillName>`) in `workspace/`, and guide deep repo-specific work into repo-scoped worker runs (`cwdScope: "repos/<slug>"`).
7. **Centralized Product Branding (`BRAND`)**:
   - Read user-facing product names, CLI binary names, default data directories/ports, service names, pairing URI schemes, token prefixes, environment variable lookups (`readBrandEnv`), and internal MCP server/tool names (`mcpToolName`) from `packages/shared/src/brand.ts` instead of scattering hardcoded `"Vael"` / `"vael_*"` literals.
   - Keep internal monorepo scopes (`@vael/*`), TypeScript symbols, wire event names (`vael.*`), and SQLite schema names stable across branded builds.

---

## 3. Code Style & UI Standards

- **Runtime & Types**: Node.js 24 LTS, pure ESM (`"type": "module"`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`.
- **Lint & Format**: Biome (`biome.json`). Zero errors and zero warnings required. Avoid non-null assertions (`!`) and prefer explicit guards or optional chaining.
- **UI System (`packages/web`)**:
  - Use React 19 + `@base-ui/react` headless primitives + CSS Modules + semantic tokens in `packages/web/src/styles/tokens.css`.
  - Do not introduce Tailwind CSS or shadcn/ui templates.
  - Maintain Vael's brand palette: **Forged Iron (`#1C1E21`)**, **Parchment (`#F3EFE6`)**, **Deep Moss (`#233D32`)**, and **Amber Gold (`#D49A3A`)** across both `dark` (Forged Iron) and `light` (Parchment) themes.

---

## 4. Verification Commands

Run all checks before considering any change complete:

```bash
pnpm format
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

- Keep tests fast, deterministic, and zero-token using `MockProviderAdapter` and temporary Git repositories / SQLite directories (`mkdtemp`).
- Database schema changes MUST be added as new numbered migrations in `packages/daemon/src/db/migrations.ts` (never edit previously shipped migration versions).
