import crypto from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { BRAND } from "@vael/shared";
import { constantTimeHexEquals } from "./one-time-code.js";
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
  readonly descriptorPath: string | null;
  readonly close: () => Promise<void>;
}

/**
 * Persisted Windows loopback TCP control descriptor written to `<dataDir>/<kind>.ctl.json`
 * and hardened to the current user's SID via NTFS ACL (`hardenSecretPath`).
 *
 * Why loopback TCP + per-instance token on Windows instead of Named Pipe alone:
 * - Windows Named Pipes inherit the creator's token DACL/Integrity Level, causing a non-elevated
 *   terminal (Medium IL) of the same user to hit `EACCES` when talking to an elevated (High IL)
 *   service.
 * - Loopback TCP (`127.0.0.1:0`) works identically across Medium/High IL without administrator
 *   privileges, requires zero PowerShell/CIM inspection to prove ownership, and avoids stale
 *   `EADDRINUSE` pipe collisions across restarts while isolating other local users via per-instance
 *   256-bit token + user-SID NTFS ACLs.
 */
export interface LocalControlDescriptor {
  version: 1;
  transport: "tcp";
  host: "127.0.0.1";
  port: number;
  token: string;
  pid: number;
  startedAt: number;
}

const MAX_UNIX_SOCKET_BYTES = 96;

/**
 * Computes the legacy/POSIX IPC endpoint for a local daemon or node instance:
 * - Windows (legacy fallback): Named Pipe `\\.\pipe\<cli>-<kind>-<hash>`.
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

/**
 * Path to the Windows loopback control descriptor (`<dataDir>/<kind>.ctl.json`).
 */
export function controlIpcDescriptorPath(
  kind: LocalControlKind,
  dataDir: string,
  options?: { platform?: NodeJS.Platform },
): string {
  const platform = options?.platform ?? process.platform;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const resolvedDir =
    platform === process.platform ? path.resolve(dataDir) : pathMod.resolve(dataDir);
  return pathMod.join(resolvedDir, `${kind}.ctl.json`);
}

function isUnixSocketPath(endpoint: string): boolean {
  return !endpoint.startsWith("\\\\.\\pipe\\");
}

function parseLocalControlDescriptor(raw: string): LocalControlDescriptor | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LocalControlDescriptor>;
    if (
      parsed.version !== 1 ||
      parsed.transport !== "tcp" ||
      parsed.host !== "127.0.0.1" ||
      typeof parsed.port !== "number" ||
      !Number.isInteger(parsed.port) ||
      parsed.port <= 0 ||
      parsed.port > 65535 ||
      typeof parsed.token !== "string" ||
      parsed.token.length < 32 ||
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return null;
    }
    return {
      version: 1,
      transport: "tcp",
      host: "127.0.0.1",
      port: parsed.port,
      token: parsed.token,
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function readLocalControlDescriptor(
  kind: LocalControlKind,
  dataDir: string,
  options?: { platform?: NodeJS.Platform },
): Promise<LocalControlDescriptor | null> {
  const descriptorPath = controlIpcDescriptorPath(kind, dataDir, options);
  try {
    const raw = await readFile(descriptorPath, "utf8");
    return parseLocalControlDescriptor(raw);
  } catch {
    return null;
  }
}

function createControlServer(options: {
  kind: LocalControlKind;
  handlers: LocalControlHandlers;
  requiredToken: string | null;
}): { server: net.Server; closeServer: () => Promise<void> } {
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.once("close", () => {
      activeSockets.delete(socket);
    });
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
      let parsed: { action?: unknown; params?: unknown; token?: unknown };
      try {
        parsed = JSON.parse(line) as { action?: unknown; params?: unknown; token?: unknown };
      } catch {
        reply({ ok: false, error: "Invalid JSON request" });
        return;
      }

      if (options.requiredToken !== null) {
        const provided = typeof parsed.token === "string" ? parsed.token : "";
        if (!provided || !constantTimeHexEquals(provided, options.requiredToken)) {
          reply({ ok: false, error: "Unauthorized" });
          return;
        }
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

  const closeServer = async () => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        for (const sock of activeSockets) {
          try {
            sock.destroy();
          } catch {
            // Ignore already-closed sockets
          }
        }
        resolve();
      }, 500);
      timer.unref();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return { server, closeServer };
}

function listenNetServer(
  server: net.Server,
  target: string | { port: number; host: string },
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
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
    if (typeof target === "string") {
      server.listen(target);
    } else {
      server.listen(target.port, target.host);
    }
  });
}

async function writeDescriptorAtomically(
  descriptorPath: string,
  descriptor: LocalControlDescriptor,
  platform: NodeJS.Platform,
): Promise<void> {
  await mkdir(path.dirname(descriptorPath), { recursive: true });
  const content = `${JSON.stringify(descriptor, null, 2)}\n`;
  const tmpPath = `${descriptorPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tmpPath, descriptorPath);
  } catch {
    await rm(tmpPath, { force: true }).catch(() => {});
    await writeFile(descriptorPath, content, { encoding: "utf8", mode: 0o600 });
  }
  await hardenSecretPath(descriptorPath, { platform });
}

async function removeOwnDescriptor(descriptorPath: string, expectedToken: string): Promise<void> {
  try {
    const current = parseLocalControlDescriptor(await readFile(descriptorPath, "utf8"));
    if (current && !constantTimeHexEquals(current.token, expectedToken)) {
      return;
    }
  } catch {
    return;
  }
  await rm(descriptorPath, { force: true }).catch(() => {});
}

/**
 * Starts a lightweight newline-delimited JSON local control server:
 * - Linux/macOS: Unix Domain Socket (`<dataDir>/<kind>.ctl.sock`, `0600`).
 * - Windows: Authenticated loopback TCP (`127.0.0.1:0` + per-instance 256-bit token persisted in
 *   user-SID-hardened `<dataDir>/<kind>.ctl.json`) so non-elevated and elevated terminals of the
 *   same user can cleanly inspect, drain, and shut down services without administrator privileges
 *   or PowerShell/CIM inspection. Also starts a best-effort legacy Named Pipe listener on real
 *   Windows hosts for seamless upgrades from older CLI binaries.
 */
export async function startLocalControlServer(options: {
  kind: LocalControlKind;
  dataDir: string;
  handlers: LocalControlHandlers;
  platform?: NodeJS.Platform;
  tmpDir?: string;
}): Promise<LocalControlServerHandle> {
  const platform = options.platform ?? process.platform;

  if (platform === "win32") {
    const token = crypto.randomBytes(32).toString("hex");
    const primary = createControlServer({
      kind: options.kind,
      handlers: options.handlers,
      requiredToken: token,
    });
    await listenNetServer(primary.server, { port: 0, host: "127.0.0.1" });
    primary.server.unref();

    const addr = primary.server.address();
    if (!addr || typeof addr === "string" || addr.port <= 0) {
      await primary.closeServer();
      throw new Error("Failed to resolve bound loopback TCP port for local control IPC");
    }

    const descriptorPath = controlIpcDescriptorPath(options.kind, options.dataDir, {
      platform: process.platform,
    });
    const descriptor: LocalControlDescriptor = {
      version: 1,
      transport: "tcp",
      host: "127.0.0.1",
      port: addr.port,
      token,
      pid: process.pid,
      startedAt: Date.now(),
    };
    await writeDescriptorAtomically(descriptorPath, descriptor, process.platform);

    // Best-effort legacy Named Pipe listener on actual Windows hosts so an older CLI binary
    // invoking `update` against a newer running service can still reach it before installing.
    let legacyPipe: { server: net.Server; closeServer: () => Promise<void> } | null = null;
    if (process.platform === "win32") {
      const legacyEndpoint = controlIpcEndpoint(options.kind, options.dataDir, {
        platform: "win32",
        tmpDir: options.tmpDir,
      });
      const candidate = createControlServer({
        kind: options.kind,
        handlers: options.handlers,
        requiredToken: null,
      });
      try {
        await listenNetServer(candidate.server, legacyEndpoint);
        candidate.server.unref();
        legacyPipe = candidate;
      } catch {
        // Non-fatal: primary authenticated TCP endpoint is already active
      }
    }

    let closed = false;
    return {
      endpoint: `tcp://127.0.0.1:${addr.port}`,
      descriptorPath,
      close: async () => {
        if (closed) return;
        closed = true;
        await Promise.all([
          primary.closeServer(),
          legacyPipe ? legacyPipe.closeServer() : Promise.resolve(),
        ]);
        await removeOwnDescriptor(descriptorPath, token);
      },
    };
  }

  const endpoint = controlIpcEndpoint(options.kind, options.dataDir, {
    platform,
    tmpDir: options.tmpDir,
  });

  if (isUnixSocketPath(endpoint)) {
    await mkdir(path.dirname(endpoint), { recursive: true });
    await rm(endpoint, { force: true }).catch(() => {});
  }

  const uds = createControlServer({
    kind: options.kind,
    handlers: options.handlers,
    requiredToken: null,
  });
  await listenNetServer(uds.server, endpoint);

  // Never keep the Node event loop alive solely for the control socket if everything else closed
  uds.server.unref();

  if (isUnixSocketPath(endpoint)) {
    await hardenSecretPath(endpoint, { platform });
  }

  let closed = false;
  return {
    endpoint,
    descriptorPath: null,
    close: async () => {
      if (closed) return;
      closed = true;
      await uds.closeServer();
      if (isUnixSocketPath(endpoint)) {
        await rm(endpoint, { force: true }).catch(() => {});
      }
    },
  };
}

function sendControlPayload(
  connectTarget: string | { host: string; port: number },
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ reachable: true; response: LocalControlResponse } | { reachable: false }> {
  return new Promise((resolve) => {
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

    const socket =
      typeof connectTarget === "string"
        ? net.createConnection(connectTarget)
        : net.createConnection(connectTarget.port, connectTarget.host);
    const timer = setTimeout(() => {
      finish({ reachable: false });
    }, timeoutMs);
    timer.unref();

    socket.once("connect", () => {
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

/**
 * Sends a single control command (`status`, `drain`, `undrain`, or `shutdown`) to a running local
 * daemon or node process:
 * - Windows: prefers the authenticated loopback TCP endpoint from `<dataDir>/<kind>.ctl.json`
 *   (works across UAC elevation boundaries without admin privileges), falling back to the legacy
 *   Named Pipe for older running binaries.
 * - Linux/macOS: connects over the `<dataDir>/<kind>.ctl.sock` Unix Domain Socket.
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
  const platform = options?.platform ?? process.platform;
  const timeoutMs = options?.timeoutMs ?? 2_000;
  const basePayload = options?.params ? { action, params: options.params } : { action };

  if (platform === "win32") {
    const descriptor = await readLocalControlDescriptor(kind, dataDir, {
      platform: process.platform,
    });
    if (descriptor) {
      const tcpRes = await sendControlPayload(
        { host: descriptor.host, port: descriptor.port },
        { ...basePayload, token: descriptor.token },
        timeoutMs,
      );
      if (tcpRes.reachable) {
        return tcpRes;
      }
    }

    if (process.platform !== "win32") {
      return { reachable: false };
    }
    const legacyEndpoint = controlIpcEndpoint(kind, dataDir, {
      platform: "win32",
      tmpDir: options?.tmpDir,
    });
    return await sendControlPayload(legacyEndpoint, basePayload, timeoutMs);
  }

  const endpoint = controlIpcEndpoint(kind, dataDir, {
    platform,
    tmpDir: options?.tmpDir,
  });
  return await sendControlPayload(endpoint, basePayload, timeoutMs);
}
