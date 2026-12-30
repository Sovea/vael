# @vael/desktop

Cross-platform Electron desktop shell for **Vael** (macOS & Windows), built on:

- [`Sovea/electron-react-boilerplate`](https://github.com/Sovea/electron-react-boilerplate) (Vite 8 + `vite-plugin-electron` + `app://` privileged protocol + `electron-builder`)
- [`@sovea/electron-ipc-service`](https://github.com/Sovea/electron-ipc-service) (type-safe IPC RPC, window routing, scoped broadcasts, origin authorization)
- [`@sovea/mirel`](https://github.com/Sovea/mirel) (Main-authoritative desktop state stores for hubs, runtime status, and preferences)

## Isolation from Headless Builds

`apps/desktop` is intentionally excluded from the root `pnpm-workspace.yaml` (`packages/*`) so headless Linux servers and CI jobs running `pnpm build`, `pnpm test`, or `pnpm pack:npm` at the repo root never download Electron binaries.

## Development

```bash
# 1. Build core workspace packages at least once (for @vael/shared and @vael/i18n)
pnpm build:core

# 2. Install desktop dependencies (first time)
pnpm --dir apps/desktop install

# 3. Run typecheck, Electron-free tests, and production bundle build
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop test
pnpm --dir apps/desktop build

# 4. Launch desktop dev mode (with a local vaeld running or via Launcher)
pnpm --dir apps/desktop dev
```
