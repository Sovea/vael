import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { BRAND, type NodeExecuteRunRequest, resolveBrandConfig } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatAttachedFilesPromptBlock, materializeRunAttachments } from "../src/attachments.js";
import { collectWorktreeDiff } from "../src/diff.js";
import {
  detectDefaultBranch,
  detectPrimaryRemote,
  execGit,
  getRemoteUrl,
  hasGitRef,
  listGitRefs,
  listWorktrees,
  resolveBaseRef,
  tryExecGit,
  tryFetchRemoteBestEffort,
} from "../src/git.js";
import {
  isProcessGroupAlive,
  spawnDetachedProcess,
  terminateProcessGroup,
} from "../src/process-groups.js";
import { resolveSafeCwdScope } from "../src/providers/types.js";
import { deriveFolderNameFromUrl, expandHomePath, isGitDirectory } from "../src/repo-fs.js";
import { buildSanitizedTerminalEnv, shouldStripTerminalEnvKey } from "../src/terminal-manager.js";
import { initTempGitRepo, pathExists } from "./helpers.js";

describe("git helpers", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-git-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("execGit throws VaelError(GIT_ERROR) on failure while tryExecGit returns null", async () => {
    const plainDir = path.join(tmpRoot, "not-git");
    await mkdir(plainDir, { recursive: true });

    await expect(execGit(["rev-parse", "HEAD"], plainDir)).rejects.toMatchObject({
      code: "GIT_ERROR",
    });
    expect(await tryExecGit(["rev-parse", "HEAD"], plainDir)).toBeNull();
  });

  it("detects primary remote, remote URL, default branch, refs, and base resolution strategies", async () => {
    const bareRemote = path.join(tmpRoot, "origin.git");
    await mkdir(bareRemote, { recursive: true });
    await execGit(["init", "--bare", "-b", "main"], bareRemote);

    const repoDir = path.join(tmpRoot, "repo");
    await initTempGitRepo(repoDir, { "a.txt": "v1\n" });

    expect(await detectPrimaryRemote(repoDir)).toBeNull();
    expect(await getRemoteUrl(repoDir)).toBeNull();
    expect(await detectDefaultBranch(repoDir)).toBe("main");

    // Add a non-origin remote first, then origin -> prefers origin unless branch has explicit remote
    await execGit(["remote", "add", "upstream", bareRemote], repoDir);
    expect(await detectPrimaryRemote(repoDir)).toBe("upstream");

    await execGit(["remote", "add", "origin", bareRemote], repoDir);
    expect(await detectPrimaryRemote(repoDir)).toBe("origin");
    expect(await getRemoteUrl(repoDir)).toBe(bareRemote);

    await execGit(["push", "-u", "origin", "main"], repoDir);
    await execGit(["remote", "set-head", "origin", "main"], repoDir);
    expect(await detectDefaultBranch(repoDir)).toBe("main");

    // Create a local feature branch with a dirty file
    await execGit(["checkout", "-b", "feat/demo"], repoDir);
    await writeFile(path.join(repoDir, "dirty.txt"), "dirty\n", "utf8");

    expect(await hasGitRef(repoDir, "origin/main")).toBe(true);
    expect(await hasGitRef(repoDir, "nonexistent-ref")).toBe(false);

    // resolveBaseRef: remote_default prefers origin/main, local_head prefers feat/demo
    expect(await resolveBaseRef(repoDir, undefined, "main", "remote_default")).toBe("origin/main");
    expect(await resolveBaseRef(repoDir, undefined, "main", "local_head")).toBe("feat/demo");
    // Explicit short ref resolved directly or via remote
    expect(await resolveBaseRef(repoDir, "feat/demo", "main")).toBe("feat/demo");
    await expect(resolveBaseRef(repoDir, "does-not-exist", "main")).rejects.toMatchObject({
      code: "GIT_ERROR",
    });

    // listGitRefs skips origin/HEAD and reports dirty local_head
    const listed = await listGitRefs(repoDir, "main");
    expect(listed.primaryRemote).toBe("origin");
    expect(listed.resolvedDefaultRef).toBe("origin/main");
    expect(listed.localHeadBranch).toBe("feat/demo");
    expect(listed.localHeadDirtyCount).toBe(1);
    expect(listed.refs.some((r) => r.ref === "origin/HEAD")).toBe(false);
    expect(listed.refs.find((r) => r.ref === "origin/main")?.kind).toBe("default");
    expect(listed.refs.find((r) => r.ref === "feat/demo")).toMatchObject({
      kind: "local_head",
      dirty: true,
      dirtyFilesCount: 1,
    });
  });

  it("tryFetchRemoteBestEffort succeeds on reachable local remote, returns warning on broken remote, and no-ops without remote", async () => {
    const repoNoRemote = path.join(tmpRoot, "no-remote");
    await initTempGitRepo(repoNoRemote, { "a.txt": "1\n" });
    expect(await tryFetchRemoteBestEffort(repoNoRemote)).toEqual({
      fetched: false,
      warning: null,
    });

    const bare = path.join(tmpRoot, "bare.git");
    await mkdir(bare, { recursive: true });
    await execGit(["init", "--bare", "-b", "main"], bare);
    await execGit(["remote", "add", "origin", bare], repoNoRemote);
    await execGit(["push", "-u", "origin", "main"], repoNoRemote);
    expect(await tryFetchRemoteBestEffort(repoNoRemote)).toEqual({
      fetched: true,
      warning: null,
    });

    // Point origin at a nonexistent local path -> warning instead of throwing
    await execGit(["remote", "set-url", "origin", path.join(tmpRoot, "missing.git")], repoNoRemote);
    const failed = await tryFetchRemoteBestEffort(repoNoRemote);
    expect(failed.fetched).toBe(false);
    expect(failed.warning).toContain("Fetch skipped (origin):");
  });

  it("listWorktrees parses main repo, attached branch worktrees, and detached worktrees", async () => {
    const repoDir = path.join(tmpRoot, "wt-main");
    await initTempGitRepo(repoDir, { "a.txt": "1\n" });

    const attachedPath = path.join(tmpRoot, "wt-attached");
    const detachedPath = path.join(tmpRoot, "wt-detached");
    await execGit(["worktree", "add", "-b", "vael/t1/app", attachedPath, "main"], repoDir);
    await execGit(["worktree", "add", "--detach", detachedPath, "main"], repoDir);

    const wts = await listWorktrees(repoDir);
    const canonicalAttached = await realpath(attachedPath);
    const canonicalDetached = await realpath(detachedPath);
    const canonicalWts = await Promise.all(
      wts.map(async (w) => ({
        ...w,
        canonicalPath: await realpath(w.path).catch(() => path.resolve(w.path)),
      })),
    );
    expect(wts).toHaveLength(3);
    expect(canonicalWts.find((w) => w.canonicalPath === canonicalAttached)).toMatchObject({
      branch: "vael/t1/app",
      bare: false,
    });
    expect(canonicalWts.find((w) => w.canonicalPath === canonicalDetached)).toMatchObject({
      branch: null,
      bare: false,
    });
  });
});

describe("collectWorktreeDiff", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-diff-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("collects modified, added, deleted, binary, and untracked files (including CRLF, empty, binary, and oversized)", async () => {
    const repoDir = path.join(tmpRoot, "repo-diff");
    await initTempGitRepo(repoDir, {
      "keep.txt": "line1\nline2\n",
      "remove.txt": "bye\n",
    });
    await execGit(["checkout", "-b", "vael/t1/diff"], repoDir);

    // Tracked modified, added, deleted, and binary
    await writeFile(path.join(repoDir, "keep.txt"), "line1\nline2-edited\nline3\n", "utf8");
    await rm(path.join(repoDir, "remove.txt"));
    await writeFile(path.join(repoDir, "committed-new.txt"), "hello\nworld\n", "utf8");
    await writeFile(path.join(repoDir, "tracked.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await execGit(["add", "committed-new.txt", "tracked.bin"], repoDir);
    await execGit(["commit", "-m", "add files"], repoDir);

    // Untracked: text with CRLF, empty file, binary file, oversized (>200KB) file
    await writeFile(path.join(repoDir, "untracked.txt"), "first\r\nsecond\r\n", "utf8");
    await writeFile(path.join(repoDir, "empty.txt"), "", "utf8");
    await writeFile(path.join(repoDir, "untracked.bin"), Buffer.from([0x7f, 0x00, 0x45]));
    await writeFile(path.join(repoDir, "huge.txt"), "a".repeat(205_000), "utf8");

    const diff = await collectWorktreeDiff({
      mountId: "m1",
      mountSlug: "diff",
      nodeId: "node_local",
      worktreePath: repoDir,
      branchName: "vael/t1/diff",
      baseRef: "main",
    });

    expect(diff.error).toBeNull();
    expect(diff.baseRef).toBe("main");

    const byPath = new Map(diff.files.map((f) => [f.path, f]));
    expect(byPath.get("keep.txt")).toMatchObject({
      status: "modified",
      additions: 2,
      deletions: 1,
    });
    expect(byPath.get("remove.txt")).toMatchObject({ status: "deleted", deletions: 1 });
    expect(byPath.get("committed-new.txt")).toMatchObject({ status: "added", additions: 2 });
    expect(byPath.get("tracked.bin")).toMatchObject({ status: "added", isBinary: true, patch: "" });
    expect(byPath.get("untracked.txt")).toMatchObject({
      status: "untracked",
      additions: 2,
      deletions: 0,
      isBinary: false,
    });
    expect(byPath.get("untracked.txt")?.patch).toContain("@@ -0,0 +1,2 @@\n+first\n+second");
    expect(byPath.get("empty.txt")).toMatchObject({
      status: "untracked",
      additions: 0,
      isBinary: false,
    });
    expect(byPath.get("untracked.bin")).toMatchObject({
      status: "untracked",
      isBinary: true,
      patch: "",
    });
    expect(byPath.get("huge.txt")).toMatchObject({
      status: "untracked",
      truncated: true,
      patch: "",
    });

    // Files are sorted alphabetically
    expect(diff.files.map((f) => f.path)).toEqual([...diff.files.map((f) => f.path)].sort());
  });

  it("diffs a committed range from its merge base and lists its commits", async () => {
    const repoDir = path.join(tmpRoot, "repo-range");
    await initTempGitRepo(repoDir, { "a.txt": "v1\n" });
    await execGit(["checkout", "-b", "vael/t1/range"], repoDir);
    await writeFile(path.join(repoDir, "a.txt"), "v2\n", "utf8");
    await execGit(["commit", "-am", "Bump a"], repoDir);
    const firstSha = (await execGit(["rev-parse", "HEAD"], repoDir)).stdout.trim();
    await writeFile(path.join(repoDir, "b.txt"), "new\n", "utf8");
    await execGit(["add", "b.txt"], repoDir);
    await execGit(["commit", "-m", "Add b"], repoDir);
    const headSha = (await execGit(["rev-parse", "HEAD"], repoDir)).stdout.trim();
    // Uncommitted work and a moved base must not leak into a range diff
    await writeFile(path.join(repoDir, "dirty.txt"), "wip\n", "utf8");
    await execGit(["checkout", "-q", "main"], repoDir);
    await writeFile(path.join(repoDir, "main-only.txt"), "main\n", "utf8");
    await execGit(["add", "main-only.txt"], repoDir);
    await execGit(["commit", "-m", "Advance main"], repoDir);
    await execGit(["checkout", "-q", "vael/t1/range"], repoDir);

    const request = {
      mountId: "m1",
      mountSlug: "range",
      nodeId: "node_local",
      worktreePath: repoDir,
      branchName: "vael/t1/range",
    };
    const full = await collectWorktreeDiff({ ...request, baseRef: "main", headRef: headSha });
    expect(full.error).toBeNull();
    expect(full.files.map((f) => [f.path, f.status])).toEqual([
      ["a.txt", "modified"],
      ["b.txt", "added"],
    ]);
    expect(full.commits.map((c) => c.subject)).toEqual(["Add b", "Bump a"]);
    expect(full.commits[0]?.sha).toBe(headSha);

    const incremental = await collectWorktreeDiff({
      ...request,
      baseRef: firstSha,
      headRef: headSha,
    });
    expect(incremental.files.map((f) => f.path)).toEqual(["b.txt"]);
    expect(incremental.commits.map((c) => c.subject)).toEqual(["Add b"]);

    // The working-tree diff also lists the branch commits, so the UI can tell whether a review has
    // anything to look at.
    const workingTree = await collectWorktreeDiff({ ...request, baseRef: "main" });
    expect(workingTree.files.map((f) => f.path)).toContain("dirty.txt");
    expect(workingTree.commits.map((c) => c.subject)).toEqual(["Add b", "Bump a"]);

    const unknown = await collectWorktreeDiff({
      ...request,
      baseRef: "main",
      headRef: "f".repeat(40),
    });
    expect(unknown.error).toContain("Unknown commit");
  });

  // Regression: renames must be keyed by the destination path (`-z` numstat/name-status).
  it("reports renamed tracked files with status 'renamed' and a non-empty patch", async () => {
    const repoDir = path.join(tmpRoot, "repo-rename");
    await initTempGitRepo(repoDir, {
      "old-name.txt": "same content line 1\nsame content line 2\n",
    });
    await execGit(["checkout", "-b", "vael/t1/rename"], repoDir);
    await execGit(["mv", "old-name.txt", "new-name.txt"], repoDir);
    await execGit(["commit", "-m", "rename file"], repoDir);

    const diff = await collectWorktreeDiff({
      mountId: "m_ren",
      mountSlug: "rename",
      nodeId: "node_local",
      worktreePath: repoDir,
      branchName: "vael/t1/rename",
      baseRef: "main",
    });

    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]).toMatchObject({
      path: "new-name.txt",
      status: "renamed",
    });
    expect(diff.files[0]?.patch).toContain("rename from old-name.txt");
  });

  it("handles missing worktrees, non-Git directories, and falls back to HEAD when baseRef does not exist", async () => {
    const missing = await collectWorktreeDiff({
      mountId: "m1",
      mountSlug: "missing",
      nodeId: "node_local",
      worktreePath: path.join(tmpRoot, "nope"),
      branchName: "vael/x/missing",
      baseRef: "main",
    });
    expect(missing.error).toContain("does not exist");
    expect(missing.files).toEqual([]);

    const plainDir = path.join(tmpRoot, "plain");
    await mkdir(plainDir, { recursive: true });
    const nonGit = await collectWorktreeDiff({
      mountId: "m2",
      mountSlug: "plain",
      nodeId: "node_local",
      worktreePath: plainDir,
      branchName: "",
      baseRef: "",
    });
    expect(nonGit.error).toContain("Not a Git worktree");
    expect(nonGit.files).toEqual([]);

    const repoDir = path.join(tmpRoot, "repo-fallback");
    await initTempGitRepo(repoDir, { "x.txt": "1\n" });
    const fallback = await collectWorktreeDiff({
      mountId: "m3",
      mountSlug: "fallback",
      nodeId: "node_local",
      worktreePath: repoDir,
      branchName: "main",
      baseRef: "origin/nonexistent",
    });
    expect(fallback.baseRef).toBe("HEAD");
    expect(fallback.error).toBeNull();
  });
});

describe("attachments helpers", () => {
  let tmpRoot: string;
  let server: http.Server | null = null;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-att-"));
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  function baseRequest(overrides: Partial<NodeExecuteRunRequest> = {}): NodeExecuteRunRequest {
    return {
      taskId: "task_att",
      runId: "run_att",
      dispatchId: "disp_att",
      agentId: "mock",
      model: "default",
      alias: "worker",
      cwdScope: ".",
      prompt: "inspect",
      resumeProviderSessionId: null,
      deltaContextMd: null,
      permissionMode: "auto_edits",
      readOnly: false,
      providerOptions: {},
      hostEnv: {},
      mcpServers: [],
      env: {},
      ...overrides,
    };
  }

  it("materializes local attachments, skips unchanged existing files, and rejects path escapes or missing sources", async () => {
    const wsDir = path.join(tmpRoot, "workspace");
    const repoCwd = path.join(wsDir, "repos", "web");
    await mkdir(repoCwd, { recursive: true });

    const srcFile = path.join(tmpRoot, "hub-upload.txt");
    const body = "hello attachment\nsecond line\n";
    await writeFile(srcFile, body, "utf8");
    const sizeBytes = Buffer.byteLength(body, "utf8");

    expect(await materializeRunAttachments(wsDir, wsDir, baseRequest())).toEqual([]);

    const req = baseRequest({
      attachments: [
        {
          id: "att_1",
          kind: "file",
          source: "pasted_text",
          name: "snippet.txt",
          mimeType: "text/plain",
          sizeBytes,
          lineCount: 2,
          workspaceRelPath: ".vael/attachments/att_1-snippet.txt",
          hubLocalPath: srcFile,
        },
      ],
    });

    const materialized = await materializeRunAttachments(wsDir, repoCwd, req);
    expect(materialized).toHaveLength(1);
    const att = materialized[0];
    expect(att?.cwdRelativePath).toBe("../../.vael/attachments/att_1-snippet.txt");
    expect(await readFile(att?.absolutePath ?? "", "utf8")).toBe(body);

    // Calling again even after deleting srcFile reuses already-present file of matching size
    await rm(srcFile);
    const cached = await materializeRunAttachments(wsDir, wsDir, req);
    expect(cached[0]?.cwdRelativePath).toBe(".vael/attachments/att_1-snippet.txt");

    // Path escaping .vael/attachments/ is rejected
    await expect(
      materializeRunAttachments(
        wsDir,
        wsDir,
        baseRequest({
          attachments: [
            {
              id: "att_bad",
              kind: "file",
              source: "upload",
              name: "evil.txt",
              mimeType: "text/plain",
              sizeBytes: 3,
              workspaceRelPath: ".vael/attachments/../../repos/web/evil.txt",
              hubLocalPath: srcFile,
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Missing both hubLocalPath and VAEL_HUB_URL/VAEL_RUN_TOKEN fails with INTERNAL_ERROR
    await expect(
      materializeRunAttachments(
        wsDir,
        wsDir,
        baseRequest({
          attachments: [
            {
              id: "att_nosrc",
              kind: "file",
              source: "upload",
              name: "orphan.txt",
              mimeType: "text/plain",
              sizeBytes: 4,
              workspaceRelPath: ".vael/attachments/orphan.txt",
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("downloads attachments over loopback HTTP with Bearer token and surfaces HTTP errors cleanly", async () => {
    const wsDir = path.join(tmpRoot, "workspace-http");
    await mkdir(wsDir, { recursive: true });

    let receivedAuth = "";
    server = http.createServer((req, res) => {
      receivedAuth = req.headers.authorization ?? "";
      if (req.url === "/api/mcp/attachments/att_ok") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("from-hub");
        return;
      }
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("forbidden");
    });

    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    const hubUrl = `http://127.0.0.1:${addr.port}`;

    const res = await materializeRunAttachments(
      wsDir,
      wsDir,
      baseRequest({
        env: { VAEL_HUB_URL: hubUrl, VAEL_RUN_TOKEN: "tok_secret_123" },
        attachments: [
          {
            id: "att_ok",
            kind: "file",
            source: "upload",
            name: "ok.txt",
            mimeType: "text/plain",
            sizeBytes: 8,
            workspaceRelPath: ".vael/attachments/ok.txt",
          },
        ],
      }),
    );

    expect(receivedAuth).toBe("Bearer tok_secret_123");
    expect(await readFile(res[0]?.absolutePath ?? "", "utf8")).toBe("from-hub");

    // Failed HTTP response rejects with INTERNAL_ERROR and leaves no target file
    await expect(
      materializeRunAttachments(
        wsDir,
        wsDir,
        baseRequest({
          env: { VAEL_HUB_URL: hubUrl, VAEL_RUN_TOKEN: "tok_secret_123" },
          attachments: [
            {
              id: "att_403",
              kind: "file",
              source: "upload",
              name: "denied.txt",
              mimeType: "text/plain",
              sizeBytes: 5,
              workspaceRelPath: ".vael/attachments/denied.txt",
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(await pathExists(path.join(wsDir, ".vael", "attachments", "denied.txt"))).toBe(false);
  });

  it("formatAttachedFilesPromptBlock formats sizes, line counts, pasted_text labels, and relative paths", () => {
    expect(formatAttachedFilesPromptBlock([])).toBeNull();

    const block = formatAttachedFilesPromptBlock([
      {
        id: "a1",
        kind: "file",
        source: "pasted_text",
        name: "log.txt",
        mimeType: "text/plain",
        sizeBytes: 512,
        lineCount: 14,
        workspaceRelPath: ".vael/attachments/log.txt",
        cwdRelativePath: ".vael/attachments/log.txt",
        absolutePath: "/tmp/ws/.vael/attachments/log.txt",
      },
      {
        id: "a2",
        kind: "image",
        source: "upload",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 2_048,
        lineCount: null,
        workspaceRelPath: ".vael/attachments/shot.png",
        cwdRelativePath: "../../.vael/attachments/shot.png",
        absolutePath: "/tmp/ws/.vael/attachments/shot.png",
      },
      {
        id: "a3",
        kind: "file",
        source: "upload",
        name: "big.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 2 * 1024 * 1024,
        lineCount: null,
        workspaceRelPath: ".vael/attachments/big.bin",
        cwdRelativePath: ".vael/attachments/big.bin",
        absolutePath: "/tmp/ws/.vael/attachments/big.bin",
      },
    ]);

    expect(block).toContain(`[${BRAND.name} Attached Files]`);
    expect(block).toContain("`log.txt` (text/plain, 512 B, 14 lines, pasted text)");
    expect(block).toContain(
      "`shot.png` (image/png, 2.0 KB) — `../../.vael/attachments/shot.png` (workspace: `.vael/attachments/shot.png`, abs: `/tmp/ws/.vael/attachments/shot.png`)",
    );
    expect(block).toContain("`big.bin` (application/octet-stream, 2.00 MB)");
  });
});

describe("process-groups, cwdScope, and repo-fs pure helpers", () => {
  const spawnedPgids: number[] = [];

  afterEach(() => {
    for (const pgid of spawnedPgids.splice(0)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // Already gone
      }
    }
  });

  it("isProcessGroupAlive rejects invalid pgids and tracks live detached process groups", async () => {
    expect(isProcessGroupAlive(0)).toBe(false);
    expect(isProcessGroupAlive(-10)).toBe(false);
    expect(isProcessGroupAlive(1.5)).toBe(false);
    expect(isProcessGroupAlive(Number.NaN)).toBe(false);
    expect(await terminateProcessGroup(-1)).toBe(false);

    const { pgid } = spawnDetachedProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    spawnedPgids.push(pgid);
    expect(isProcessGroupAlive(pgid)).toBe(true);

    const killed = await terminateProcessGroup(pgid, 1_000);
    expect(killed).toBe(true);
    expect(isProcessGroupAlive(pgid)).toBe(false);
    // Terminating an already-dead process group returns false
    expect(await terminateProcessGroup(pgid, 100)).toBe(false);
  });

  it("terminateProcessGroup escalates to SIGKILL when a process group ignores SIGTERM", async () => {
    const { pgid } = spawnDetachedProcess(process.execPath, [
      "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
    ]);
    spawnedPgids.push(pgid);

    // Give Node a tiny moment to install its SIGTERM handler
    await new Promise((r) => setTimeout(r, 40));
    expect(isProcessGroupAlive(pgid)).toBe(true);

    const killed = await terminateProcessGroup(pgid, 80);
    expect(killed).toBe(true);
    expect(isProcessGroupAlive(pgid)).toBe(false);
  });

  it("resolveSafeCwdScope permits workspace subpaths and rejects traversal escapes", () => {
    const ws = "/tmp/vael-ws";
    expect(resolveSafeCwdScope(ws, "")).toBe(ws);
    expect(resolveSafeCwdScope(ws, ".")).toBe(ws);
    expect(resolveSafeCwdScope(ws, "repos/api")).toBe(path.resolve(ws, "repos/api"));
    expect(() => resolveSafeCwdScope(ws, "../outside")).toThrow(/escapes workspace/);
    expect(() => resolveSafeCwdScope(ws, "/etc")).toThrow(/escapes workspace/);
  });

  it("deriveFolderNameFromUrl, expandHomePath, and isGitDirectory handle edge cases", async () => {
    expect(deriveFolderNameFromUrl("https://github.com/org/vael-repo.git")).toBe("vael-repo");
    expect(deriveFolderNameFromUrl("git@github.com:org/vael-repo.git/")).toBe("vael-repo");
    expect(deriveFolderNameFromUrl("   ")).toBe("repo");

    expect(expandHomePath("~")).toBe(os.homedir());
    expect(expandHomePath("~/projects/vael")).toBe(path.join(os.homedir(), "projects/vael"));

    const tmp = await mkdtemp(path.join(os.tmpdir(), "vael-repofs-"));
    try {
      expect(await isGitDirectory(tmp)).toBe(false);
      await writeFile(path.join(tmp, ".git"), "gitdir: /some/worktree\n", "utf8");
      expect(await isGitDirectory(tmp)).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("sanitizes terminal env vars for both custom brand envPrefix and legacy VAEL_ prefixes", () => {
    const custom = resolveBrandConfig({ name: "Acme Forge", cli: "forge" });
    expect(shouldStripTerminalEnvKey("FORGE_AUTH_TOKEN", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("FORGE_NODE_TOKEN", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("FORGE_CUSTOM_TOKEN", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("FORGE_DATA_DIR", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("FORGE_DB_PATH", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("VAEL_AUTH_TOKEN", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("VAEL_RUN_TOKEN", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("VAEL_DINGTALK_CLIENT_SECRET", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("FORGE_FEISHU_APP_SECRET", custom)).toBe(true);
    expect(shouldStripTerminalEnvKey("FORGE_PORT_BASE", custom)).toBe(false);

    const env = buildSanitizedTerminalEnv(
      { PORT: "4100", FORGE_RUN_TOKEN: "leaked", VAEL_NODE_TOKEN: "leaked2" },
      {
        PATH: "/usr/bin",
        FORGE_AUTH_TOKEN: "secret1",
        FORGE_HUB_TOKEN: "secret2",
        FORGE_DATA_DIR: "/secret/dir",
        VAEL_AUTH_TOKEN: "secret3",
        SAFE_VAR: "ok",
      },
      custom,
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.PORT).toBe("4100");
    expect(env.SAFE_VAR).toBe("ok");
    expect(env.TERM_PROGRAM).toBe("Acme Forge");
    expect(env.FORGE_AUTH_TOKEN).toBeUndefined();
    expect(env.FORGE_HUB_TOKEN).toBeUndefined();
    expect(env.FORGE_DATA_DIR).toBeUndefined();
    expect(env.FORGE_RUN_TOKEN).toBeUndefined();
    expect(env.VAEL_AUTH_TOKEN).toBeUndefined();
    expect(env.VAEL_NODE_TOKEN).toBeUndefined();
  });
});
