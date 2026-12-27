import { access, chmod, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import {
  BOT_SECRET_ENV_SUFFIXES,
  BRAND,
  type BrandConfig,
  type NodeOpenTerminalRequest,
  type NodeTerminalAttachResult,
  type NodeTerminalEventListener,
  type NodeTerminalExitEvent,
  type NodeTerminalOutputEvent,
  type TerminalSessionRecord,
  VaelError,
} from "@vael/shared";
import { resolveDefaultShell } from "./platform/shell.js";
import { resolveSafeCwdScope } from "./providers/types.js";

const MAX_REPLAY_BYTES = 256 * 1024;
const OUTPUT_FLUSH_INTERVAL_MS = 12;
const OUTPUT_FLUSH_HIGH_WATER_BYTES = 8 * 1024;
const EXITED_SESSION_TTL_MS = 15 * 60 * 1000;

interface PtyProcessLike {
  readonly pid: number;
  write(data: string): void;
  resize(columns: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): { dispose(): void };
}

interface NodePtyModuleLike {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): PtyProcessLike;
}

interface ManagedTerminalSession {
  record: TerminalSessionRecord;
  pty: PtyProcessLike | null;
  replayChunks: Buffer[];
  replayBytes: number;
  pendingChunks: Buffer[];
  pendingBytes: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

const STRIPPED_BRAND_ENV_SUFFIXES = [
  ...BOT_SECRET_ENV_SUFFIXES,
  "AUTH_TOKEN",
  "HUB_TOKEN",
  "NODE_TOKEN",
  "RUN_TOKEN",
  "DB_PATH",
  "DATA_DIR",
] as const;

export function shouldStripTerminalEnvKey(key: string, brand: BrandConfig = BRAND): boolean {
  if (key === "ELECTRON_RUN_AS_NODE") return true;
  const prefixes = brand.envPrefix === "VAEL_" ? ["VAEL_"] : [brand.envPrefix, "VAEL_"];
  for (const prefix of prefixes) {
    if (!key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    if (
      (STRIPPED_BRAND_ENV_SUFFIXES as readonly string[]).includes(suffix) ||
      key.includes("TOKEN")
    ) {
      return true;
    }
  }
  return false;
}

let checkedDarwinSpawnHelper = false;

/**
 * `node-pty@1.1.0` ships `prebuilds/darwin-{arm64,x64}/spawn-helper` without the
 * executable bit set, causing `posix_spawnp failed` on macOS. Ensure `+x` once
 * best-effort before spawning any PTY.
 */
async function ensureDarwinSpawnHelperExecutable(): Promise<void> {
  if (checkedDarwinSpawnHelper || process.platform !== "darwin") return;
  checkedDarwinSpawnHelper = true;
  try {
    const req = createRequire(import.meta.url);
    const pkgDir = path.dirname(req.resolve("node-pty/package.json"));
    const candidates = [
      path.join(pkgDir, "prebuilds", `darwin-${process.arch}`, "spawn-helper"),
      path.join(pkgDir, "build", "Release", "spawn-helper"),
    ];
    for (const helperPath of candidates) {
      try {
        const info = await stat(helperPath);
        if ((info.mode & 0o111) === 0) {
          await chmod(helperPath, info.mode | 0o755);
        }
      } catch {
        // Ignore missing candidates or read-only global installs
      }
    }
  } catch {
    // Ignore if node-pty package.json cannot be resolved
  }
}

async function loadNodePty(): Promise<NodePtyModuleLike> {
  try {
    await ensureDarwinSpawnHelperExecutable();
    const mod = (await import("node-pty")) as unknown as {
      default?: NodePtyModuleLike;
      spawn?: NodePtyModuleLike["spawn"];
    };
    const resolved = mod.default && typeof mod.default.spawn === "function" ? mod.default : mod;
    if (typeof resolved.spawn !== "function") {
      throw new Error("node-pty module does not export spawn()");
    }
    return resolved as NodePtyModuleLike;
  } catch (err) {
    throw new VaelError(
      "INTERNAL_ERROR",
      `Interactive terminal PTY is unavailable on this node: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function readTaskEnvFile(envFilePath: string): Promise<Record<string, string>> {
  const parsed: Record<string, string> = {};
  try {
    const raw = await readFile(envFilePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!key || shouldStripTerminalEnvKey(key)) continue;
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      parsed[key] = val;
    }
  } catch {
    // .env.task may not exist yet for freshly created tasks
  }
  return parsed;
}

export function buildSanitizedTerminalEnv(
  taskEnv: Record<string, string>,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  brand: BrandConfig = BRAND,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (shouldStripTerminalEnvKey(k, brand)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(taskEnv)) {
    if (shouldStripTerminalEnvKey(k, brand)) continue;
    env[k] = v;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = brand.name;
  return env;
}

export class TerminalManager {
  private readonly nodeId: string;
  private readonly getTaskDir: (taskId: string) => string;
  private readonly getWorkspaceDir: (taskId: string) => string;
  private readonly sessions = new Map<string, ManagedTerminalSession>();
  private readonly listeners = new Set<NodeTerminalEventListener>();

  constructor(options: {
    nodeId: string;
    getTaskDir: (taskId: string) => string;
    getWorkspaceDir: (taskId: string) => string;
  }) {
    this.nodeId = options.nodeId;
    this.getTaskDir = options.getTaskDir;
    this.getWorkspaceDir = options.getWorkspaceDir;
  }

  subscribe(listener: NodeTerminalEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async openTerminal(input: NodeOpenTerminalRequest): Promise<TerminalSessionRecord> {
    this.pruneExpiredExited();
    const existing = this.sessions.get(input.sessionId);
    if (existing) {
      return { ...existing.record };
    }

    const ptyMod = await loadNodePty();
    const workspaceDir = this.getWorkspaceDir(input.taskId);
    const scopedCwd = resolveSafeCwdScope(workspaceDir, input.cwdScope || ".");

    try {
      await access(scopedCwd);
    } catch {
      throw new VaelError("NOT_FOUND", `Terminal working directory does not exist: ${scopedCwd}`);
    }
    const cwdPath =
      scopedCwd !== workspaceDir ? await realpath(scopedCwd).catch(() => scopedCwd) : scopedCwd;

    const envFilePath = path.join(this.getTaskDir(input.taskId), ".env.task");
    const taskEnv = await readTaskEnvFile(envFilePath);
    const env = buildSanitizedTerminalEnv(taskEnv);
    const { shell, args } = await resolveDefaultShell();

    const cols = Math.max(10, Math.min(500, Math.floor(input.cols || 100)));
    const rows = Math.max(4, Math.min(200, Math.floor(input.rows || 28)));
    const scopeLabel =
      !input.cwdScope || input.cwdScope === "."
        ? "workspace"
        : input.cwdScope.replace(/^repos\//, "");

    const record: TerminalSessionRecord = {
      id: input.sessionId,
      taskId: input.taskId,
      nodeId: this.nodeId,
      title: input.title?.trim() || scopeLabel,
      cwdScope: input.cwdScope || ".",
      cwdPath,
      shell: path.basename(shell),
      cols,
      rows,
      status: "running",
      exitCode: null,
      createdAt: Date.now(),
      exitedAt: null,
    };

    const pty = ptyMod.spawn(shell, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd: cwdPath,
      env,
    });

    const entry: ManagedTerminalSession = {
      record,
      pty,
      replayChunks: [],
      replayBytes: 0,
      pendingChunks: [],
      pendingBytes: 0,
      flushTimer: null,
    };
    this.sessions.set(record.id, entry);

    pty.onData((data) => {
      const buf = Buffer.from(data, "utf8");
      if (buf.length === 0) return;
      this.appendReplay(entry, buf);
      entry.pendingChunks.push(buf);
      entry.pendingBytes += buf.length;
      if (entry.pendingBytes >= OUTPUT_FLUSH_HIGH_WATER_BYTES) {
        this.flushPendingOutput(entry);
      } else if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(() => {
          entry.flushTimer = null;
          this.flushPendingOutput(entry);
        }, OUTPUT_FLUSH_INTERVAL_MS);
      }
    });

    pty.onExit(({ exitCode }) => {
      this.flushPendingOutput(entry);
      entry.pty = null;
      entry.record.status = "exited";
      entry.record.exitCode = Number.isFinite(exitCode) ? exitCode : null;
      entry.record.exitedAt = Date.now();
      const exitEv: NodeTerminalExitEvent = {
        sessionId: entry.record.id,
        exitCode: entry.record.exitCode,
        exitedAt: entry.record.exitedAt,
      };
      for (const listener of this.listeners) {
        listener.onExit(exitEv);
      }
    });

    return { ...record };
  }

  listTerminals(taskId?: string): TerminalSessionRecord[] {
    this.pruneExpiredExited();
    const out: TerminalSessionRecord[] = [];
    for (const entry of this.sessions.values()) {
      if (taskId && entry.record.taskId !== taskId) continue;
      out.push({ ...entry.record });
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  attachTerminal(sessionId: string): NodeTerminalAttachResult {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new VaelError("NOT_FOUND", `Terminal session '${sessionId}' not found`);
    }
    this.flushPendingOutput(entry);
    const replayBuf =
      entry.replayChunks.length === 0
        ? Buffer.alloc(0)
        : entry.replayChunks.length === 1
          ? (entry.replayChunks[0] ?? Buffer.alloc(0))
          : Buffer.concat(entry.replayChunks, entry.replayBytes);
    return {
      session: { ...entry.record },
      replayBase64: replayBuf.toString("base64"),
    };
  }

  writeTerminal(sessionId: string, dataBase64: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new VaelError("NOT_FOUND", `Terminal session '${sessionId}' not found`);
    }
    if (!entry.pty || entry.record.status !== "running") return;
    const text = Buffer.from(dataBase64, "base64").toString("utf8");
    if (text.length > 0) {
      entry.pty.write(text);
    }
  }

  resizeTerminal(sessionId: string, cols: number, rows: number): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const safeCols = Math.max(10, Math.min(500, Math.floor(cols)));
    const safeRows = Math.max(4, Math.min(200, Math.floor(rows)));
    entry.record.cols = safeCols;
    entry.record.rows = safeRows;
    if (entry.pty && entry.record.status === "running") {
      try {
        entry.pty.resize(safeCols, safeRows);
      } catch {
        // Ignore transient resize race if PTY exited concurrently
      }
    }
  }

  closeTerminal(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (entry.pty) {
      try {
        entry.pty.kill();
      } catch {
        // Ignore already-dead PTY
      }
      entry.pty = null;
    }
    this.sessions.delete(sessionId);
  }

  closeTaskTerminals(taskId: string): void {
    const ids: string[] = [];
    for (const entry of this.sessions.values()) {
      if (entry.record.taskId === taskId) {
        ids.push(entry.record.id);
      }
    }
    for (const id of ids) {
      this.closeTerminal(id);
    }
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.closeTerminal(id);
    }
  }

  private appendReplay(entry: ManagedTerminalSession, buf: Buffer): void {
    if (buf.length >= MAX_REPLAY_BYTES) {
      const sliced = buf.subarray(buf.length - MAX_REPLAY_BYTES);
      entry.replayChunks = [Buffer.from(sliced)];
      entry.replayBytes = sliced.length;
      return;
    }
    entry.replayChunks.push(buf);
    entry.replayBytes += buf.length;
    while (entry.replayBytes > MAX_REPLAY_BYTES && entry.replayChunks.length > 0) {
      const head = entry.replayChunks[0];
      if (!head) break;
      const overflow = entry.replayBytes - MAX_REPLAY_BYTES;
      if (head.length <= overflow) {
        entry.replayChunks.shift();
        entry.replayBytes -= head.length;
      } else {
        entry.replayChunks[0] = head.subarray(overflow);
        entry.replayBytes -= overflow;
      }
    }
  }

  private flushPendingOutput(entry: ManagedTerminalSession): void {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (entry.pendingBytes === 0) return;
    const payloadBuf =
      entry.pendingChunks.length === 1
        ? (entry.pendingChunks[0] ?? Buffer.alloc(0))
        : Buffer.concat(entry.pendingChunks, entry.pendingBytes);
    entry.pendingChunks = [];
    entry.pendingBytes = 0;

    if (payloadBuf.length === 0 || this.listeners.size === 0) return;
    const ev: NodeTerminalOutputEvent = {
      sessionId: entry.record.id,
      dataBase64: payloadBuf.toString("base64"),
    };
    for (const listener of this.listeners) {
      listener.onOutput(ev);
    }
  }

  private pruneExpiredExited(): void {
    const cutoff = Date.now() - EXITED_SESSION_TTL_MS;
    for (const [id, entry] of this.sessions.entries()) {
      if (
        entry.record.status === "exited" &&
        entry.record.exitedAt &&
        entry.record.exitedAt < cutoff
      ) {
        this.sessions.delete(id);
      }
    }
  }
}
