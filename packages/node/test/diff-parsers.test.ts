import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectWorktreeDiff,
  parseNameStatusZ,
  parseNumstatZ,
  StreamingUnifiedDiffParser,
} from "../src/diff.js";
import { execGit } from "../src/git.js";
import { initTempGitRepo } from "./helpers.js";

describe("git -z diff output parsers", () => {
  it("parses numstat entries including renames and paths with spaces", () => {
    const out = "3\t1\tsrc/a b.ts\0" + "0\t0\t\0old.txt\0new.txt\0" + "-\t-\timg.png\0";
    expect(parseNumstatZ(out)).toEqual([
      { addStr: "3", delStr: "1", path: "src/a b.ts", oldPath: null },
      { addStr: "0", delStr: "0", path: "new.txt", oldPath: "old.txt" },
      { addStr: "-", delStr: "-", path: "img.png", oldPath: null },
    ]);
  });

  it("parses name-status entries keyed by the destination path", () => {
    const out =
      "M\0src/a b.ts\0" + "R087\0old.txt\0new.txt\0" + "C100\0x.ts\0y.ts\0" + "D\0gone.ts\0";
    expect(parseNameStatusZ(out)).toEqual([
      { code: "M", path: "src/a b.ts" },
      { code: "R087", path: "new.txt" },
      { code: "C100", path: "y.ts" },
      { code: "D", path: "gone.ts" },
    ]);
  });

  it("returns no entries for empty output", () => {
    expect(parseNumstatZ("")).toEqual([]);
    expect(parseNameStatusZ("")).toEqual([]);
  });

  it("streams multi-file diffs with per-file truncation caps without corrupting following files", () => {
    const lookup = new Map<string, string>([
      ["a/src/a b.ts b/src/a b.ts", "src/a b.ts"],
      ["a/huge.lock b/huge.lock", "huge.lock"],
      ["a/old name.ts b/new name.ts", "new name.ts"],
    ]);
    const parser = new StreamingUnifiedDiffParser(lookup, 220);
    const stream = [
      "diff --git a/src/a b.ts b/src/a b.ts",
      "--- a/src/a b.ts",
      "+++ b/src/a b.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/huge.lock b/huge.lock",
      "--- a/huge.lock",
      "+++ b/huge.lock",
      "@@ -1 +1,5 @@",
      `+${"A".repeat(250)}`,
      `+${"B".repeat(250)}`,
      "diff --git a/old name.ts b/new name.ts",
      "similarity index 90%",
      "rename from old name.ts",
      "rename to new name.ts",
      "--- a/old name.ts",
      "+++ b/new name.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");

    // Feed arbitrary small chunks to verify chunk boundary handling.
    for (let i = 0; i < stream.length; i += 17) {
      parser.pushChunk(stream.slice(i, i + 17));
    }
    const patches = parser.finish();
    expect(patches.get("src/a b.ts")?.truncated).toBe(false);
    expect(patches.get("src/a b.ts")?.patch).toContain("+new");
    expect(patches.get("huge.lock")?.truncated).toBe(true);
    expect((patches.get("huge.lock")?.patch.length ?? 0) <= 225).toBe(true);
    expect(patches.get("new name.ts")?.truncated).toBe(false);
    expect(patches.get("new name.ts")?.patch).toContain("+b");
  });

  it("supports lightweight summary mode (includePatches=false) and full streaming mode on a real repo", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-diff-stream-"));
    try {
      const repoDir = path.join(tmpDir, "repo");
      await initTempGitRepo(repoDir, {
        "a b.txt": "line1\n",
        "big.txt": "start\n",
      });
      await writeFile(path.join(repoDir, "a b.txt"), "line1\nline2\n", "utf8");
      await writeFile(
        path.join(repoDir, "big.txt"),
        `${"long-line-content\n".repeat(15_000)}`,
        "utf8",
      );
      await writeFile(path.join(repoDir, "untracked.txt"), "hello\nworld\n", "utf8");
      await execGit(["add", "a b.txt"], repoDir);

      const summary = await collectWorktreeDiff({
        mountId: "mnt_1",
        mountSlug: "repo",
        nodeId: "node_local",
        worktreePath: repoDir,
        branchName: "main",
        baseRef: "HEAD",
        includePatches: false,
      });
      expect(summary.error).toBeNull();
      expect(summary.commits).toEqual([]);
      expect(summary.files.map((f) => f.path)).toEqual(["a b.txt", "big.txt", "untracked.txt"]);
      expect(summary.files.every((f) => f.patch === "")).toBe(true);
      expect(summary.totalAdditions).toBeGreaterThan(15_000);

      const full = await collectWorktreeDiff({
        mountId: "mnt_1",
        mountSlug: "repo",
        nodeId: "node_local",
        worktreePath: repoDir,
        branchName: "main",
        baseRef: "HEAD",
        includePatches: true,
      });
      expect(full.error).toBeNull();
      const small = full.files.find((f) => f.path === "a b.txt");
      const big = full.files.find((f) => f.path === "big.txt");
      const untracked = full.files.find((f) => f.path === "untracked.txt");
      expect(small?.patch).toContain("+line2");
      expect(small?.truncated).toBe(false);
      expect(big?.truncated).toBe(true);
      expect((big?.patch.length ?? 0) <= 200_005).toBe(true);
      expect(untracked?.patch).toContain("+hello");
      expect(untracked?.additions).toBe(2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
