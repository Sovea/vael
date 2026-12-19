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

  // 1. Tracked changes (committed on task branch + staged + unstaged relative to baseRef, or
  // only the committed range when a head ref is given)
  const [nameStatusRes, numstatRes, untrackedRes, logRes] = await Promise.all([
    tryExecGit(["diff", "-z", "--name-status", ...diffTarget], input.worktreePath),
    tryExecGit(["diff", "-z", "--numstat", ...diffTarget], input.worktreePath),
    headRef
      ? Promise.resolve(null)
      : tryExecGit(["ls-files", "--others", "--exclude-standard"], input.worktreePath),
    // Commits on the task branch: the reviewed range, or everything since the base ref.
    tryExecGit(
      [
        "log",
        `--max-count=${MAX_RANGE_COMMITS}`,
        "--format=%H%x1f%s",
        `${compareRef}..${headRef ?? "HEAD"}`,
      ],
      input.worktreePath,
    ),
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

  const files: TaskDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const entry of parseNumstatZ(numstatRes?.stdout ?? "")) {
    const { addStr, delStr, path: filePath, oldPath } = entry;
    const isBinary = addStr === "-" || delStr === "-";
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;
    totalAdditions += additions;
    totalDeletions += deletions;

    let patch = "";
    let truncated = false;
    if (!isBinary) {
      const patchRes = await tryExecGit(
        ["diff", "--no-color", ...diffTarget, "--", ...(oldPath ? [oldPath] : []), filePath],
        input.worktreePath,
      );
      const rawPatch = patchRes?.stdout ? `${patchRes.stdout}\n` : "";
      if (rawPatch.length > MAX_FILE_PATCH_BYTES) {
        patch = `${rawPatch.slice(0, MAX_FILE_PATCH_BYTES)}\n`;
        truncated = true;
      } else {
        patch = rawPatch;
      }
    }

    files.push({
      path: filePath,
      status: statusMap.get(filePath) ?? "modified",
      additions,
      deletions,
      isBinary,
      truncated,
      patch,
    });
  }

  // 2. Untracked new files -> synthesize valid unified diff patches for @pierre/diffs
  if (untrackedRes?.stdout) {
    for (const relPath of untrackedRes.stdout.split("\n").filter(Boolean)) {
      const fullPath = path.join(input.worktreePath, relPath);
      try {
        const st = await stat(fullPath);
        if (!st.isFile()) continue;
        if (st.size > MAX_FILE_PATCH_BYTES) {
          files.push({
            path: relPath,
            status: "untracked",
            additions: 0,
            deletions: 0,
            isBinary: false,
            truncated: true,
            patch: "",
          });
          continue;
        }
        const buf = await readFile(fullPath);
        const isBinary = buf.includes(0);
        if (isBinary) {
          files.push({
            path: relPath,
            status: "untracked",
            additions: 0,
            deletions: 0,
            isBinary: true,
            truncated: false,
            patch: "",
          });
          continue;
        }
        const { patch, lineCount } = buildUntrackedUnifiedPatch(relPath, buf.toString("utf8"));
        totalAdditions += lineCount;
        files.push({
          path: relPath,
          status: "untracked",
          additions: lineCount,
          deletions: 0,
          isBinary: false,
          truncated: false,
          patch,
        });
      } catch {
        // Ignore transient file read errors
      }
    }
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
