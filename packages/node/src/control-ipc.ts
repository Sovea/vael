import crypto from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { BRAND } from "@vael/shared";
import { hardenSecretPath } from "./platform/fs-security.js";

export type LocalControlKind = "daemon" | "node";
export type LocalControlAction = "status" | "drain" | "undrain" | "shutdown";

export interface LocalControlDrainOptions {
  exitWhenIdle?: boolean;
  restartOnExit?: boolean;
}

export interface LocalControlStatusPayload {
  kind: LocalControlKind;
  pid: number;
  dataDir?: string;
  host?: string;
  port?: number;
  activeRuns?: number;
  draining?: boolean;
  mode?: string;
  nodeId?: string;
  appVersion?: string | null;
}

export interface LocalControlDrainPayload {
  draining: boolean;
  activeRuns: number;
  exiting: boolean;
}

export interface LocalControlResponse {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

export interface LocalControlHandlers {
  status: () => LocalControlStatusPayload | Promise<LocalControlStatusPayload>;
  drain?: (
    options?: LocalControlDrainOptions,
  ) => LocalControlDrainPayload | Promise<LocalControlDrainPayload>;
  undrain?: () => LocalControlDrainPayload | Promise<LocalControlDrainPayload>;
  shutdown: () => void | Promise<void>;
}

export interface LocalControlServerHandle {
  readonly endpoint: string;
  readonly close: () => Promise<void>;
}

const MAX_UNIX_SOCKET_BYTES = 96;

/**
 * Computes the cross-platform IPC endpoint for a local daemon or node instance:
 * - Windows: Named Pipe `\\.\pipe\<cli>-<kind>-<hash>` (isolated to current user session).
 * - Linux/macOS: `<dataDir>/<kind>.ctl.sock` (falling back to `os.tmpdir()` if path exceeds
 *   Unix `sun_path` length limits).
 */
export function controlIpcEndpoint(
  kind: LocalControlKind,
  dataDir: string,
  options?: { platform?: NodeJS.Platform; tmpDir?: string; cliName?: string },
): string {
  const platform = options?.platform ?? process.platform;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const resolvedDir =
    platform === process.platform ? path.resolve(dataDir) : pathMod.resolve(dataDir);
  const hashInput = platform === "win32" ? resolvedDir.toLowerCase() : resolvedDir;
  const cliSlug = (options?.cliName ?? BRAND.cli).replace(/[^a-z0-9_-]+/gi, "-");
  const hash = crypto.createHash("sha256").update(hashInput).digest("hex").slice(0, 12);

  if (platform === "win32") {
    return `\\\\.\\pipe\\${cliSlug}-${kind}-${hash}`;
  }

  const direct = pathMod.join(resolvedDir, `${kind}.ctl.sock`);
  if (Buffer.byteLength(direct, "utf8") <= MAX_UNIX_SOCKET_BYTES) {
    return direct;
  }
  const tmpBase = options?.tmpDir ?? os.tmpdir();
  return pathMod.join(tmpBase, `${cliSlug}-${kind}-${hash}.sock`);
}

function isUnixSocketPath(endpoint: string): boolean {
  return !endpoint.startsWith("\\\\.\\pipe\\");
}

/**
 * Starts a lightweight newline-delimited JSON local control server over Unix Domain Socket
 * (Linux/macOS) or Named Pipe (Windows), enabling uniform graceful `shutdown`, `drain`,
 * and `status` commands without relying on POSIX signals.
 */
export async function startLocalControlServer(options: {
  kind: LocalControlKind;
  dataDir: string;
  handlers: LocalControlHandlers;
  platform?: NodeJS.Platform;
  tmpDir?: string;
}): Promise<LocalControlServerHandle> {
  const platform = options.platform ?? process.platform;
  const endpoint = controlIpcEndpoint(options.kind, options.dataDir, {
    platform,
    tmpDir: options.tmpDir,
  });

  if (isUnixSocketPath(endpoint)) {
    await mkdir(path.dirname(endpoint), { recursive: true });
    await rm(endpoint, { force: true }).catch(() => {});
  }

  const server = net.createServer((socket) => {
    let buffer = "";
    let handled = false;

    const reply = (payload: LocalControlResponse, afterFlush?: () => void) => {
      if (handled) return;
      handled = true;
      socket.end(`${JSON.stringify(payload)}\n`, "utf8", () => {
        afterFlush?.();
      });
    };

    const handleLine = async (line: string) => {
      let parsed: { action?: unknown; params?: unknown };
      try {
        parsed = JSON.parse(line) as { action?: unknown; params?: unknown };
      } catch {
        reply({ ok: false, error: "Invalid JSON request" });
        return;
      }

      const action = parsed.action;
      const params =
        parsed.params && typeof parsed.params === "object"
          ? (parsed.params as Record<string, unknown>)
          : undefined;
      try {
        if (action === "status") {
          const data = await options.handlers.status();
          reply({ ok: true, data: { ...data } });
          return;
        }
        if (action === "drain") {
          if (!options.handlers.drain) {
            reply({ ok: false, error: `Drain is not supported for '${options.kind}'` });
            return;
          }
          const drainOpts: LocalControlDrainOptions = {};
          if (typeof params?.exitWhenIdle === "boolean") {
            drainOpts.exitWhenIdle = params.exitWhenIdle;
          }
          if (typeof params?.restartOnExit === "boolean") {
            drainOpts.restartOnExit = params.restartOnExit;
          }
          const data = await options.handlers.drain(drainOpts);
          reply({ ok: true, data: { ...data } });
          return;
        }
        if (action === "undrain") {
          if (!options.handlers.undrain) {
            reply({ ok: false, error: `Undrain is not supported for '${options.kind}'` });
            return;
          }
          const data = await options.handlers.undrain();
          reply({ ok: true, data: { ...data } });
          return;
        }
        if (action === "shutdown") {
          reply({ ok: true, data: { shuttingDown: true } }, () => {
            void options.handlers.shutdown();
          });
          return;
        }
        reply({ ok: false, error: `Unknown control action '${String(action)}'` });
      } catch (err) {
        reply({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    socket.on("data", (chunk) => {
      if (handled) return;
      buffer += chunk.toString("utf8");
      if (buffer.length > 16 * 1024) {
        reply({ ok: false, error: "Request too large" });
        return;
      }
      const nl = buffer.indexOf("\n");
      if (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        void handleLine(line);
      }
    });
    socket.on("error", () => {
      // Ignore client disconnects
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });

  // Never keep the Node event loop alive solely for the control socket if everything else closed
  server.unref();

  if (isUnixSocketPath(endpoint)) {
    await hardenSecretPath(endpoint, { platform });
  }

  let closed = false;
  return {
    endpoint,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (isUnixSocketPath(endpoint)) {
        await rm(endpoint, { force: true }).catch(() => {});
      }
    },
  };
}

/**
 * Sends a single control command (`status`, `drain`, `undrain`, or `shutdown`) to a running local
 * daemon or node process over its Unix Domain Socket or Windows Named Pipe.
 */
export async function sendLocalControlCommand(
  kind: LocalControlKind,
  dataDir: string,
  action: LocalControlAction,
  options?: {
    timeoutMs?: number;
    platform?: NodeJS.Platform;
    tmpDir?: string;
    params?: Record<string, unknown>;
  },
): Promise<{ reachable: true; response: LocalControlResponse } | { reachable: false }> {
  const endpoint = controlIpcEndpoint(kind, dataDir, {
    platform: options?.platform,
    tmpDir: options?.tmpDir,
  });
  const timeoutMs = options?.timeoutMs ?? 2_000;

  return await new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (
      result: { reachable: true; response: LocalControlResponse } | { reachable: false },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const socket = net.createConnection(endpoint);
    const timer = setTimeout(() => {
      finish({ reachable: false });
    }, timeoutMs);
    timer.unref();

    socket.once("connect", () => {
      const payload = options?.params ? { action, params: options.params } : { action };
      socket.write(`${JSON.stringify(payload)}\n`, "utf8");
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        try {
          const response = JSON.parse(line) as LocalControlResponse;
          finish({ reachable: true, response });
        } catch {
          finish({ reachable: true, response: { ok: false, error: "Malformed IPC response" } });
        }
      }
    });

    socket.once("end", () => {
      if (settled) return;
      const trimmed = buffer.trim();
      if (trimmed) {
        try {
          finish({ reachable: true, response: JSON.parse(trimmed) as LocalControlResponse });
          return;
        } catch {
          // Fall through
        }
      }
      finish({ reachable: false });
    });

    socket.once("error", () => {
      finish({ reachable: false });
    });
  });
}
