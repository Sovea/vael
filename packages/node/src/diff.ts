import { spawn } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  NodeGetRepoDiffRequest,
  TaskDiffCommit,
  TaskDiffFile,
  TaskDiffFileStatus,
  TaskRepoDiff,
} from "@vael/shared";
import { hasGitRef, tryExecGit } from "./git.js";
import { isGitDirectory } from "./repo-fs.js";

const MAX_FILE_PATCH_BYTES = 200_000;
const MAX_RANGE_COMMITS = 200;
const DIFF_STREAM_TIMEOUT_MS = 45_000;
const UNTRACKED_READ_CONCURRENCY = 8;

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function mapGitStatusLetter(letter: string): TaskDiffFileStatus {
  switch (letter[0]) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    default:
      return "modified";
  }
}

function buildUntrackedUnifiedPatch(
  relPath: string,
  content: string,
): {
  patch: string;
  lineCount: number;
} {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const lineCount = lines.length;
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${relPath}`,
    ...(lineCount > 0 ? [`@@ -0,0 +1,${lineCount} @@`] : []),
    ...lines.map((l) => `+${l}`),
    "",
  ];
  return { patch: header.join("\n"), lineCount };
}

export interface ParsedPatchEntry {
  patch: string;
  truncated: boolean;
}

/**
 * Unquotes a Git C-style quoted path if present (fallback when a filename contains control chars
 * or double quotes even under `-c core.quotePath=false`).
 */
function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) break;
    i += 1;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "\\" || next === '"') out += next;
    else out += next;
  }
  return out;
}

/**
 * Resolves the destination path of a `diff --git ...` header line.
 * Uses the exact `(oldPath, path)` pairs from `git diff -z --numstat` first so paths containing
 * spaces or ` b/` tokens are always matched unambiguously.
 */
function resolveDiffHeaderPath(
  headerRest: string,
  headerLookup: ReadonlyMap<string, string>,
): string | null {
  const direct = headerLookup.get(headerRest);
  if (direct) return direct;

  // Fallback for paths not in the lookup (e.g. direct parser unit tests):
  // For identical old/new paths `a/<X> b/<X>`, check exact midpoint split first.
  if (headerRest.startsWith("a/") && headerRest.length >= 5) {
    const mid = (headerRest.length - 1) / 2;
    if (Number.isInteger(mid) && headerRest[mid] === " ") {
      const left = headerRest.slice(2, mid);
      const rightPart = headerRest.slice(mid + 1);
      if (rightPart === `b/${left}`) {
        return left;
      }
    }
  }

  const markerIdx = headerRest.lastIndexOf(" b/");
  if (markerIdx >= 0) {
    return unquoteGitPath(headerRest.slice(markerIdx + 3));
  }
  return null;
}

/**
 * Stateful streaming parser for a single multi-file `git diff --no-color` output.
 * Caps each file's buffered patch at `maxPatchBytes` on the fly and discards overflow bytes
 * immediately so one giant generated/lock file never blows memory or `maxBuffer`.
 */
export class StreamingUnifiedDiffParser {
  private readonly patches = new Map<string, ParsedPatchEntry>();
  private readonly headerLookup: ReadonlyMap<string, string>;
  private readonly maxPatchBytes: number;
  private pendingFragment = "";
  private currentPath: string | null = null;
  private currentChunks: string[] = [];
  private currentLength = 0;
  private currentTruncated = false;
  private inFileHeader = false;

  constructor(
    headerLookup: ReadonlyMap<string, string> = new Map(),
    maxPatchBytes = MAX_FILE_PATCH_BYTES,
  ) {
    this.headerLookup = headerLookup;
    this.maxPatchBytes = maxPatchBytes;
  }

  pushChunk(chunk: string): void {
    const combined = this.pendingFragment + chunk;
    const lines = combined.split("\n");
    this.pendingFragment = lines.pop() ?? "";
    for (const rawLine of lines) {
      this.processLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
    }
  }

  finish(): Map<string, ParsedPatchEntry> {
    if (this.pendingFragment.length > 0) {
      const line = this.pendingFragment.endsWith("\r")
        ? this.pendingFragment.slice(0, -1)
        : this.pendingFragment;
      this.pendingFragment = "";
      this.processLine(line);
    }
    this.commitCurrent();
    return this.patches;
  }

  private commitCurrent(): void {
    if (!this.currentPath) return;
    const patch = this.currentChunks.length > 0 ? `${this.currentChunks.join("")}` : "";
    this.patches.set(this.currentPath, {
      patch,
      truncated: this.currentTruncated,
    });
    this.currentPath = null;
    this.currentChunks = [];
    this.currentLength = 0;
    this.currentTruncated = false;
    this.inFileHeader = false;
  }

  private processLine(line: string): void {
    if (line.startsWith("diff --git ")) {
      this.commitCurrent();
      const rest = line.slice("diff --git ".length);
      this.currentPath = resolveDiffHeaderPath(rest, this.headerLookup);
      this.currentChunks = [];
      this.currentLength = 0;
      this.currentTruncated = false;
      this.inFileHeader = true;
      this.appendLine(line);
      return;
    }

    if (this.currentPath === null && !this.inFileHeader) {
      return;
    }

    if (this.inFileHeader) {
      if (line.startsWith("@@ ")) {
        this.inFileHeader = false;
      } else if (line.startsWith("rename to ")) {
        this.currentPath = unquoteGitPath(line.slice("rename to ".length));
      } else if (line.startsWith("copy to ")) {
        this.currentPath = unquoteGitPath(line.slice("copy to ".length));
      } else if (line.startsWith("+++ b/") && !this.currentPath) {
        this.currentPath = unquoteGitPath(line.slice("+++ b/".length));
      } else if (line.startsWith("--- a/") && !this.currentPath) {
        this.currentPath = unquoteGitPath(line.slice("--- a/".length));
      }
    }

    this.appendLine(line);
  }

  private appendLine(line: string): void {
    if (this.currentTruncated) return;
    const withNewline = `${line}\n`;
    if (this.currentLength + withNewline.length > this.maxPatchBytes) {
      const remaining = this.maxPatchBytes - this.currentLength;
      if (remaining > 0) {
        this.currentChunks.push(`${withNewline.slice(0, remaining)}\n`);
        this.currentLength = this.maxPatchBytes;
      }
      this.currentTruncated = true;
      return;
    }
    this.currentChunks.push(withNewline);
    this.currentLength += withNewline.length;
  }
}

/**
 * Streams a single `git diff --no-color -M` invocation for the entire worktree so collecting
 * patches across dozens or hundreds of files takes O(1) process spawns with bounded memory.
 */
async function collectTrackedPatchesStreaming(
  worktreePath: string,
  diffTarget: string[],
  headerLookup: ReadonlyMap<string, string>,
  maxPatchBytes = MAX_FILE_PATCH_BYTES,
): Promise<Map<string, ParsedPatchEntry>> {
  return new Promise((resolve) => {
    const parser = new StreamingUnifiedDiffParser(headerLookup, maxPatchBytes);
    const child = spawn(
      "git",
      ["-c", "core.quotePath=false", "diff", "--no-color", "-M", ...diffTarget],
      {
        cwd: worktreePath,
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );

    let settled = false;
    const finishOnce = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(parser.finish());
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill failures on already-exited processes
      }
      finishOnce();
    }, DIFF_STREAM_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      parser.pushChunk(chunk);
    });
    child.once("error", () => {
      finishOnce();
    });
    child.once("close", () => {
      finishOnce();
    });
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  const runWorker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await worker(item);
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

export async function collectWorktreeDiff(input: NodeGetRepoDiffRequest): Promise<TaskRepoDiff> {
  if (!(await exists(input.worktreePath))) {
    return {
      mountId: input.mountId,
      mountSlug: input.mountSlug,
      nodeId: input.nodeId,
      branchName: input.branchName,
      baseRef: input.baseRef,
      worktreePath: input.worktreePath,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      commits: [],
      error: `Worktree path does not exist: ${input.worktreePath}`,
    };
  }

  if (!(await isGitDirectory(input.worktreePath))) {
    return {
      mountId: input.mountId,
      mountSlug: input.mountSlug,
      nodeId: input.nodeId,
      branchName: input.branchName,
      baseRef: input.baseRef,
      worktreePath: input.worktreePath,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      commits: [],
      error: `Not a Git worktree: ${input.worktreePath}`,
    };
  }

  const compareRef = (await hasGitRef(input.worktreePath, input.baseRef)) ? input.baseRef : "HEAD";
  const headRef = input.headRef;
  if (headRef && !(await hasGitRef(input.worktreePath, `${headRef}^{commit}`))) {
    return {
      mountId: input.mountId,
      mountSlug: input.mountSlug,
      nodeId: input.nodeId,
      branchName: input.branchName,
      baseRef: input.baseRef,
      worktreePath: input.worktreePath,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      commits: [],
      error: `Unknown commit: ${headRef}`,
    };
  }
  // A commit range diffs from the merge base so a moved base ref does not show up as reverts.
  const diffTarget = headRef ? [`${compareRef}...${headRef}`] : [compareRef];
  const includePatches = input.includePatches !== false;

  // 1. Tracked metadata + untracked file list (+ commit log when full diff is requested).
  const [nameStatusRes, numstatRes, untrackedRes, logRes] = await Promise.all([
    tryExecGit(["diff", "-z", "--name-status", ...diffTarget], input.worktreePath),
    tryExecGit(["diff", "-z", "--numstat", ...diffTarget], input.worktreePath),
    headRef
      ? Promise.resolve(null)
      : tryExecGit(["ls-files", "--others", "--exclude-standard"], input.worktreePath),
    includePatches
      ? tryExecGit(
          [
            "log",
            `--max-count=${MAX_RANGE_COMMITS}`,
            "--format=%H%x1f%s",
            `${compareRef}..${headRef ?? "HEAD"}`,
          ],
          input.worktreePath,
        )
      : Promise.resolve(null),
  ]);

  const commits: TaskDiffCommit[] = [];
  for (const line of (logRes?.stdout ?? "").split("\n")) {
    const [sha, subject] = line.split("\u001f");
    if (sha?.trim()) commits.push({ sha: sha.trim(), subject: subject?.trim() ?? "" });
  }

  const statusMap = new Map<string, TaskDiffFileStatus>();
  for (const entry of parseNameStatusZ(nameStatusRes?.stdout ?? "")) {
    statusMap.set(entry.path, mapGitStatusLetter(entry.code));
  }

  const numstatEntries = parseNumstatZ(numstatRes?.stdout ?? "");
  const headerLookup = new Map<string, string>();
  let hasNonBinaryTracked = false;
  for (const entry of numstatEntries) {
    const isBinary = entry.addStr === "-" || entry.delStr === "-";
    if (!isBinary) hasNonBinaryTracked = true;
    const oldSide = entry.oldPath ?? entry.path;
    headerLookup.set(`a/${oldSide} b/${entry.path}`, entry.path);
  }

  const untrackedPaths = (untrackedRes?.stdout ?? "").split("\n").filter(Boolean);

  // 2. When full patches are requested, stream all tracked patches in a SINGLE git process
  // while reading untracked files with bounded concurrency in parallel.
  const [trackedPatches, untrackedFileEntries] = await Promise.all([
    includePatches && hasNonBinaryTracked
      ? collectTrackedPatchesStreaming(input.worktreePath, diffTarget, headerLookup)
      : Promise.resolve(new Map<string, ParsedPatchEntry>()),
    includePatches && untrackedPaths.length > 0
      ? mapWithConcurrency(
          untrackedPaths,
          UNTRACKED_READ_CONCURRENCY,
          async (relPath): Promise<TaskDiffFile | null> => {
            const fullPath = path.join(input.worktreePath, relPath);
            try {
              const st = await stat(fullPath);
              if (!st.isFile()) return null;
              if (st.size > MAX_FILE_PATCH_BYTES) {
                return {
                  path: relPath,
                  status: "untracked",
                  additions: 0,
                  deletions: 0,
                  isBinary: false,
                  truncated: true,
                  patch: "",
                };
              }
              const buf = await readFile(fullPath);
              if (buf.includes(0)) {
                return {
                  path: relPath,
                  status: "untracked",
                  additions: 0,
                  deletions: 0,
                  isBinary: true,
                  truncated: false,
                  patch: "",
                };
              }
              const { patch, lineCount } = buildUntrackedUnifiedPatch(
                relPath,
                buf.toString("utf8"),
              );
              return {
                path: relPath,
                status: "untracked",
                additions: lineCount,
                deletions: 0,
                isBinary: false,
                truncated: false,
                patch,
              };
            } catch {
              return null;
            }
          },
        )
      : Promise.resolve(
          untrackedPaths.map(
            (relPath): TaskDiffFile => ({
              path: relPath,
              status: "untracked",
              additions: 0,
              deletions: 0,
              isBinary: false,
              truncated: false,
              patch: "",
            }),
          ),
        ),
  ]);

  const files: TaskDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const entry of numstatEntries) {
    const { addStr, delStr, path: filePath } = entry;
    const isBinary = addStr === "-" || delStr === "-";
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;
    totalAdditions += additions;
    totalDeletions += deletions;

    const streamed = !isBinary && includePatches ? trackedPatches.get(filePath) : undefined;
    files.push({
      path: filePath,
      status: statusMap.get(filePath) ?? "modified",
      additions,
      deletions,
      isBinary,
      truncated: streamed?.truncated ?? false,
      patch: streamed?.patch ?? "",
    });
  }

  for (const untrackedFile of untrackedFileEntries) {
    if (!untrackedFile) continue;
    totalAdditions += untrackedFile.additions;
    files.push(untrackedFile);
  }

  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    mountId: input.mountId,
    mountSlug: input.mountSlug,
    nodeId: input.nodeId,
    branchName: input.branchName,
    baseRef: compareRef,
    worktreePath: input.worktreePath,
    totalAdditions,
    totalDeletions,
    files,
    commits,
    error: null,
  };
}

interface NumstatEntry {
  addStr: string;
  delStr: string;
  path: string;
  /** Source path when Git detected a rename or copy. */
  oldPath: string | null;
}

/** Parses `git diff -z --numstat`, where renames are `add\tdel\t\0old\0new\0`. */
export function parseNumstatZ(stdout: string): NumstatEntry[] {
  const tokens = stdout.split("\0");
  const entries: NumstatEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const head = tokens[i] ?? "";
    i += 1;
    if (!head.trim()) continue;
    const parts = head.split("\t");
    const addStr = parts[0] ?? "0";
    const delStr = parts[1] ?? "0";
    const inlinePath = parts.slice(2).join("\t");
    if (inlinePath) {
      entries.push({ addStr, delStr, path: inlinePath, oldPath: null });
      continue;
    }
    const oldPath = tokens[i] ?? "";
    const newPath = tokens[i + 1] ?? "";
    i += 2;
    if (newPath) {
      entries.push({ addStr, delStr, path: newPath, oldPath: oldPath || null });
    }
  }
  return entries;
}

/** Parses `git diff -z --name-status`, where renames/copies are `R100\0old\0new\0`. */
export function parseNameStatusZ(stdout: string): Array<{ code: string; path: string }> {
  const tokens = stdout.split("\0");
  const entries: Array<{ code: string; path: string }> = [];
  let i = 0;
  while (i < tokens.length) {
    const code = (tokens[i] ?? "").trim();
    i += 1;
    if (!code) continue;
    const hasSource = code.startsWith("R") || code.startsWith("C");
    const filePath = hasSource ? tokens[i + 1] : tokens[i];
    i += hasSource ? 2 : 1;
    if (filePath) entries.push({ code, path: filePath });
  }
  return entries;
}
