import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  NodeGetRepoDiffRequest,
  TaskDiffFile,
  TaskDiffFileStatus,
  TaskRepoDiff,
} from "@vael/shared";
import { hasGitRef, tryExecGit } from "./git.js";
import { isGitDirectory } from "./repo-fs.js";

const MAX_FILE_PATCH_BYTES = 200_000;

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
  const mountKind = input.mountKind ?? "worktree";
  if (!(await exists(input.worktreePath))) {
    return {
      mountId: input.mountId,
      mountSlug: input.mountSlug,
      nodeId: input.nodeId,
      mountKind,
      branchName: input.branchName,
      baseRef: input.baseRef,
      worktreePath: input.worktreePath,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      error: `Worktree path does not exist: ${input.worktreePath}`,
    };
  }

  if (mountKind === "direct" || !(await isGitDirectory(input.worktreePath))) {
    return {
      mountId: input.mountId,
      mountSlug: input.mountSlug,
      nodeId: input.nodeId,
      mountKind: "direct",
      branchName: input.branchName,
      baseRef: input.baseRef,
      worktreePath: input.worktreePath,
      totalAdditions: 0,
      totalDeletions: 0,
      files: [],
      error: null,
    };
  }

  const compareRef = (await hasGitRef(input.worktreePath, input.baseRef)) ? input.baseRef : "HEAD";

  // 1. Tracked changes (committed on task branch + staged + unstaged relative to baseRef)
  const [nameStatusRes, numstatRes, untrackedRes] = await Promise.all([
    tryExecGit(["diff", "--name-status", compareRef], input.worktreePath),
    tryExecGit(["diff", "--numstat", compareRef], input.worktreePath),
    tryExecGit(["ls-files", "--others", "--exclude-standard"], input.worktreePath),
  ]);

  const statusMap = new Map<string, TaskDiffFileStatus>();
  if (nameStatusRes?.stdout) {
    for (const line of nameStatusRes.stdout.split("\n")) {
      const parts = line.split("\t");
      const code = parts[0];
      const filePath = parts[2] ?? parts[1];
      if (code && filePath) {
        statusMap.set(filePath, mapGitStatusLetter(code));
      }
    }
  }

  const files: TaskDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  if (numstatRes?.stdout) {
    for (const line of numstatRes.stdout.split("\n")) {
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const addStr = parts[0] ?? "0";
      const delStr = parts[1] ?? "0";
      const filePath = parts[2] ?? "";
      if (!filePath) continue;

      const isBinary = addStr === "-" || delStr === "-";
      const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
      const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;
      totalAdditions += additions;
      totalDeletions += deletions;

      let patch = "";
      let truncated = false;
      if (!isBinary) {
        const patchRes = await tryExecGit(
          ["diff", "--no-color", compareRef, "--", filePath],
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
    mountKind,
    branchName: input.branchName,
    baseRef: compareRef,
    worktreePath: input.worktreePath,
    totalAdditions,
    totalDeletions,
    files,
    error: null,
  };
}
