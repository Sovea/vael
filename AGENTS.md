# AGENTS.md — Repository Guidelines for Vael

This file defines engineering standards, architectural invariants, and workflow rules for coding agents contributing to **Vael**.

---

## 1. Language, Documentation & Internationalization (i18n) Policy

- **English canonical source**: All documentation (`README.md`, `AGENTS.md`, `docs/**`), code comments, identifiers, structured logs, wire protocol events, LLM orchestrator prompts, test descriptions, commit messages, and canonical source UI copy (`packages/i18n/src/locales/en/*.ts`) MUST be written in clear, idiomatic English.
- **Localized message catalogs (`@vael/i18n`)**: Non-English UI translations live exclusively under `packages/i18n/src/locales/<locale>/*.json` (currently `zh-CN`).
  - Never hardcode `"Vael"` / `"vaeld"` inside translation strings; use `{brand}` / `{cli}` / `{daemonBin}` / `{nodeBin}` interpolation so branded builds work in every locale.
  - Follow `docs/i18n-glossary.md` for domain terminology consistency.
  - Whenever adding or updating user-facing copy, add the key to `en/*.ts` and all shipped target locale JSON files in alphabetical order, and run `pnpm i18n:check` alongside the verification suite.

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
  - Use React 19 + `@base-ui/react` headless primitives + `motion` (`LazyMotion` + `motion/react-m`, respecting `reducedMotion="user"`) + CSS Modules + semantic tokens in `packages/web/src/styles/tokens.css`.
  - Keep reusable UI primitives centralized under `packages/web/src/ui/` (`Button`, `Input`, `Textarea`, `Select`, `Switch`, `Checkbox`, `OptionCardGroup`, `SegmentedControl`, `ActionMenu`, `FloatingActionMenu`, `Tooltip`, `Dialog`, `AlertDialog`, `Toast`). Never use raw native `<select>` elements, raw `type="checkbox"` inputs, or hand-rolled `role="switch"` controls in `packages/web/src/components/**`; prefer extending `packages/web/src/ui/` over importing `@base-ui/react/*` ad hoc in business views.
  - Use unified neutral interaction-state tokens (`--border-focus`, `--shadow-focus-field`, `--surface-selected-*`) rather than loud accent glows so controls render cleanly on both Windows non-Retina and macOS Retina displays.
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

---

## 5. Database Migration & Release Discipline

All SQLite schema changes live in `packages/daemon/src/db/migrations.ts` and MUST match `packages/daemon/src/db/schema.ts` (enforced by `packages/daemon/test/db-migrations-resilience.test.ts`).

1. **Timestamp-Prefixed Immutable IDs (Never Sequential Integers)**:
   - Historical migrations `001`–`035` retain `legacyVersion` for backward compatibility.
   - Every **new** migration MUST omit `legacyVersion` and use a UTC timestamp ID matching `YYYYMMDDHHMM_<snake_case_slug>` (e.g., `202612261430_add_webhook_deliveries`). Never reuse or collide on numeric versions across branches.
   - Never edit or renumber a migration once merged to `main` or shipped in a release. During active work on an unmerged feature branch, iterate on a single migration file against an isolated data directory (`pnpm dev:isolated`).
2. **Expand-Contract Compatibility (`additive` vs `breaking`)**:
   - Prefer `kind: "additive"` changes (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN ... DEFAULT ...`) so adjacent minor versions remain rollback-safe.
   - When a destructive change (`DROP COLUMN`, `DROP TABLE`, incompatible semantic rewrite) is necessary after a release, set `kind: "breaking"`, increment `CURRENT_BREAKING_EPOCH`, and assign `breakingEpoch: CURRENT_BREAKING_EPOCH` so older binaries refuse to open the upgraded database cleanly instead of failing at runtime.
3. **Safe Table Rebuilds**:
   - Migrations that drop and recreate tables referenced by foreign keys MUST set `foreignKeysOff: true` so `runMigrations()` disables `PRAGMA foreign_keys` outside the transaction, validates `PRAGMA foreign_key_check` before commit (rolling back atomically on any violation), and restores foreign keys afterward.
4. **Release Tagging & Pre-Migration Backups**:
   - Do not squash or renumber `main` migrations when cutting a semver release; optionally stamp `release: "<semver>"` on included migrations.
   - Pre-migration snapshots use SQLite `VACUUM INTO` and fail closed by default (override only in emergencies via `VAEL_SKIP_MIGRATION_BACKUP=1`).
