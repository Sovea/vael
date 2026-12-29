import { spawn } from "node:child_process";
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { open, stat } from "node:fs/promises";
import { systemdUserBackend } from "./backends/systemd-user.js";
import type { ManagedServiceSpec } from "./types.js";

const TAIL_CHUNK_BYTES = 64 * 1024;
const MAX_TAIL_SCAN_BYTES = 4 * 1024 * 1024; // Cap backward scan to 4 MiB so huge logs never OOM

const PINO_LEVEL_NUMBERS: Record<string, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

const PINO_LEVEL_LABELS: Record<number, string> = {
  10: "TRACE",
  20: "DEBUG",
  30: "INFO ",
  40: "WARN ",
  50: "ERROR",
  60: "FATAL",
};

const OMITTED_PRETTY_KEYS = new Set([
  "level",
  "time",
  "pid",
  "hostname",
  "name",
  "component",
  "msg",
]);

export interface LogFilterOptions {
  minLevel?: number | null;
  grep?: string | null;
}

export interface ViewManagedLogsOptions {
  lines: number;
  follow: boolean;
  pretty?: boolean;
  raw?: boolean;
  level?: string;
  grep?: string;
}

export function parseLogLevelThreshold(level?: string | null): number | null {
  const normalized = level?.trim().toLowerCase();
  if (!normalized) return null;
  return PINO_LEVEL_NUMBERS[normalized] ?? null;
}

function tryParseJsonLog(rawLine: string): Record<string, unknown> | null {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function matchesLogFilter(rawLine: string, filter: LogFilterOptions): boolean {
  if (!rawLine.trim()) return false;
  if (filter.grep) {
    if (!rawLine.toLowerCase().includes(filter.grep.toLowerCase())) {
      return false;
    }
  }
  if (filter.minLevel != null) {
    const parsed = tryParseJsonLog(rawLine);
    if (parsed && typeof parsed.level === "number") {
      return parsed.level >= filter.minLevel;
    }
    // Non-JSON lines (e.g. raw stderr stack traces) stay visible for warn/error troubleshooting
    // unless filtering strictly for fatal.
    return filter.minLevel < 60;
  }
  return true;
}

function formatPrettyValue(val: unknown): string {
  if (typeof val === "string") {
    const singleLine = val.replace(/\s+/g, " ");
    const truncated = singleLine.length > 120 ? `${singleLine.slice(0, 117)}...` : singleLine;
    return /\s/.test(truncated) ? JSON.stringify(truncated) : truncated;
  }
  if (typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  if (val === null) return "null";
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.message === "string") {
      return formatPrettyValue(obj.message);
    }
    try {
      const json = JSON.stringify(val);
      return json.length > 120 ? `${json.slice(0, 117)}...` : json;
    } catch {
      return "[Object]";
    }
  }
  return String(val);
}

/**
 * Renders a Pino NDJSON log line into a concise human-readable line when `pretty` is enabled,
 * preserving raw non-JSON lines verbatim.
 */
export function formatLogLine(rawLine: string, options: { pretty: boolean }): string {
  if (!options.pretty) return rawLine;
  const parsed = tryParseJsonLog(rawLine);
  if (!parsed) return rawLine;

  const ts =
    typeof parsed.time === "number" && Number.isFinite(parsed.time)
      ? new Date(parsed.time).toISOString()
      : "";
  const levelNum = typeof parsed.level === "number" ? parsed.level : 30;
  const levelLabel = PINO_LEVEL_LABELS[levelNum] ?? `L${String(levelNum).padEnd(4)}`;
  const name = typeof parsed.name === "string" ? parsed.name : "";
  const component = typeof parsed.component === "string" ? parsed.component : "";
  const scope = name && component ? `${name}/${component}` : name || component;
  const msg = typeof parsed.msg === "string" ? parsed.msg : "";

  const extras: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (OMITTED_PRETTY_KEYS.has(key) || value === undefined) continue;
    extras.push(`${key}=${formatPrettyValue(value)}`);
  }

  const headParts = [ts, levelLabel, scope ? `[${scope}]` : "", msg].filter(Boolean);
  return extras.length > 0 ? `${headParts.join(" ")}  ${extras.join(" ")}` : headParts.join(" ");
}

/**
 * Reads trailing lines from a potentially huge log file by scanning backward in fixed 64 KiB
 * chunks (bounded by `maxScanBytes`), avoiding loading multi-hundred-MB logs into memory.
 */
export async function readTailLinesFromFile(
  filePath: string,
  lineCount: number,
  options?: { filter?: LogFilterOptions; maxScanBytes?: number },
): Promise<{ lines: string[]; fileSize: number }> {
  const targetLines = Math.max(1, lineCount);
  const maxScanBytes = Math.max(TAIL_CHUNK_BYTES, options?.maxScanBytes ?? MAX_TAIL_SCAN_BYTES);
  const filter = options?.filter;
  const hasFilter = Boolean(filter && (filter.minLevel != null || filter.grep));

  const fh = await open(filePath, "r");
  try {
    const fileSize = (await fh.stat()).size;
    if (fileSize === 0) {
      return { lines: [], fileSize: 0 };
    }

    let pos = fileSize;
    let scanned = 0;
    let collected = "";
    let matchingCount = 0;

    while (pos > 0 && scanned < maxScanBytes) {
      const toRead = Math.min(TAIL_CHUNK_BYTES, pos, maxScanBytes - scanned);
      pos -= toRead;
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      scanned += bytesRead;
      collected = buf.subarray(0, bytesRead).toString("utf8") + collected;

      const split = collected.split(/\r?\n/);
      // If we haven't reached BOF yet, the first element may be a partial line.
      const completeLines = pos > 0 ? split.slice(1) : split;
      if (hasFilter && filter) {
        matchingCount = 0;
        for (const l of completeLines) {
          if (matchesLogFilter(l, filter)) matchingCount += 1;
        }
      } else {
        matchingCount = completeLines.filter((l) => l.length > 0).length;
      }
      if (matchingCount >= targetLines) {
        break;
      }
    }

    const rawSplit = collected.split(/\r?\n/);
    const candidates = pos > 0 ? rawSplit.slice(1) : rawSplit;
    const filtered = candidates.filter((line) =>
      filter ? matchesLogFilter(line, filter) : line.length > 0,
    );
    return {
      lines: filtered.slice(-targetLines),
      fileSize,
    };
  } finally {
    await fh.close();
  }
}

export async function viewManagedLogs(
  spec: ManagedServiceSpec,
  options: ViewManagedLogsOptions,
): Promise<void> {
  const hasLogFile = existsSync(spec.logPath);
  const installedSystemd = systemdUserBackend.isInstalled(spec).installed;
  const filter: LogFilterOptions = {
    minLevel: parseLogLevelThreshold(options.level),
    grep: options.grep?.trim() || null,
  };
  const hasFilter = filter.minLevel != null || Boolean(filter.grep);
  const pretty = options.raw ? false : Boolean(options.pretty ?? process.stdout.isTTY);

  if (!hasLogFile && installedSystemd) {
    const args = ["--user", "-u", spec.systemdUnit, "-n", String(options.lines), "--no-pager"];
    if (options.follow) args.push("-f");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("journalctl", args, { stdio: "inherit" });
      child.on("error", reject);
      child.on("exit", () => resolve());
    });
    return;
  }

  if (!hasLogFile) {
    console.log(`No log file found at ${spec.logPath}.`);
    return;
  }

  if (options.follow) {
    // Fast native `tail -f` only when emitting raw unfiltered lines on POSIX.
    if (process.platform !== "win32" && !pretty && !hasFilter) {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("tail", ["-n", String(options.lines), "-f", spec.logPath], {
            stdio: "inherit",
          });
          child.on("error", reject);
          child.on("exit", () => resolve());
        });
        return;
      } catch {
        // Fall through to cross-platform pure-Node follower
      }
    }

    const { lines: initialLines, fileSize } = await readTailLinesFromFile(
      spec.logPath,
      options.lines,
      { filter: hasFilter ? filter : undefined },
    );
    for (const line of initialLines) {
      process.stdout.write(`${formatLogLine(line, { pretty })}\n`);
    }

    let offset = fileSize || (await stat(spec.logPath)).size;
    let partialTail = "";
    await new Promise<void>((resolve) => {
      const cleanup = () => {
        unwatchFile(spec.logPath);
        process.off("SIGINT", cleanup);
        process.off("SIGTERM", cleanup);
        resolve();
      };
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      watchFile(spec.logPath, { interval: 400 }, (curr) => {
        if (curr.size < offset) {
          offset = 0;
          partialTail = "";
        }
        if (curr.size <= offset) return;
        const length = curr.size - offset;
        const start = offset;
        offset = curr.size;
        void open(spec.logPath, "r")
          .then(async (fh) => {
            try {
              const buf = Buffer.alloc(length);
              const { bytesRead } = await fh.read(buf, 0, length, start);
              const chunk = partialTail + buf.subarray(0, bytesRead).toString("utf8");
              const parts = chunk.split(/\r?\n/);
              partialTail = parts.pop() ?? "";
              for (const line of parts) {
                if (hasFilter ? matchesLogFilter(line, filter) : line.length > 0) {
                  process.stdout.write(`${formatLogLine(line, { pretty })}\n`);
                }
              }
            } finally {
              await fh.close();
            }
          })
          .catch(() => {});
      });
    });
    return;
  }

  const { lines } = await readTailLinesFromFile(spec.logPath, options.lines, {
    filter: hasFilter ? filter : undefined,
  });
  for (const line of lines) {
    console.log(formatLogLine(line, { pretty }));
  }
}
