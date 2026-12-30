import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, VaelNodeWsClient } from "@vael/node";
import { BRAND } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane, VaelServer } from "../src/index.js";

async function initTempGitRepo(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", "main"], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
}

describe("Task file browsing & sandboxed preview (local + remote WS)", () => {
  let tmpRoot: string;
  let dataDir: string;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-task-files-"));
    dataDir = path.join(tmpRoot, "data");
    await mkdir(dataDir, { recursive: true });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
      enableMockAgent: true,
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("lists workspace/repo/artifact files, reads text & image previews, and enforces strict sandbox boundaries", async () => {
    const repoDir = path.join(tmpRoot, "repos", "sample-lib");
    await initTempGitRepo(repoDir, {
      "src/index.ts": "export const answer = 42;\n",
      ".hidden-config": "secret=false\n",
      "README.md": "# Sample Lib\n",
    });

    await cp.registerLocalOrRemoteRepo({ localPath: repoDir });
    const task = await cp.createTask({ title: "Inspect sample-lib", specMd: "# Task Spec\n" });
    const mount = await cp.mountTaskRepo(task.id, {
      repoRef: "sample-lib",
      fetchRemote: false,
    });

    // Write a tiny valid PNG header in artifacts/ to test image preview
    const artifactPngPath = path.join(dataDir, "tasks", task.id, "artifacts", "preview.png");
    await writeFile(artifactPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // 1. Root listing exposes repos, artifacts, AGENTS.md, spec.md (and never .git / .env.task)
    const rootListing = await cp.listTaskFiles(task.id, { relativeDir: "", showHidden: false });
    const rootNames = rootListing.entries.map((e) => e.name);
    expect(rootNames).toContain("repos");
    expect(rootNames).toContain("artifacts");
    expect(rootNames).toContain("AGENTS.md");
    expect(rootNames).not.toContain(".env.task");
    expect(rootNames).not.toContain(".git");

    // 2. Repo listing respects showHidden and always skips .git
    const repoListing = await cp.listTaskFiles(task.id, {
      relativeDir: "repos/sample-lib",
      showHidden: false,
    });
    expect(repoListing.entries.map((e) => e.name)).toEqual(["src", "README.md"]);

    const repoListingHidden = await cp.listTaskFiles(task.id, {
      relativeDir: "repos/sample-lib",
      showHidden: true,
    });
    expect(repoListingHidden.entries.map((e) => e.name)).toContain(".hidden-config");
    expect(repoListingHidden.entries.map((e) => e.name)).not.toContain(".git");

    // 3. Reads by workspace-relative path, bare repo-relative path, and file:// URL
    const byWorkspaceRel = await cp.readTaskFile(task.id, {
      filePath: "repos/sample-lib/src/index.ts",
    });
    expect(byWorkspaceRel.kind).toBe("text");
    expect(byWorkspaceRel.mountSlug).toBe("sample-lib");
    expect(byWorkspaceRel.repoRelativePath).toBe("src/index.ts");
    expect(byWorkspaceRel.content).toContain("answer = 42");

    const byBareRepoRel = await cp.readTaskFile(task.id, {
      filePath: "src/index.ts",
    });
    expect(byBareRepoRel.displayPath).toBe("repos/sample-lib/src/index.ts");
    expect(byBareRepoRel.content).toContain("answer = 42");

    const byFileUrl = await cp.readTaskFile(task.id, {
      filePath: `file://${path.join(mount.worktreePath, "src/index.ts")}#L1`,
    });
    expect(byFileUrl.displayPath).toBe("repos/sample-lib/src/index.ts");

    // 4. Image artifact returns base64 data URL
    const imgRes = await cp.readTaskFile(task.id, { filePath: "artifacts/preview.png" });
    expect(imgRes.kind).toBe("image");
    expect(imgRes.mimeType).toBe("image/png");
    expect(imgRes.content?.startsWith("data:image/png;base64,")).toBe(true);

    // 5. Security invariants: allow host deliverables outside dataDir, but reject traversal, .env.task, and internal dataDir files
    const outsideFile = path.join(tmpRoot, "deliverable.html");
    await writeFile(outsideFile, "<h1>Deliverable</h1>\n", "utf8");
    const outsidePreview = await cp.readTaskFile(task.id, { filePath: outsideFile });
    expect(outsidePreview.kind).toBe("text");
    expect(outsidePreview.mimeType).toBe("text/html");
    expect(outsidePreview.content).toContain("Deliverable");

    await expect(cp.readTaskFile(task.id, { filePath: "../.env.task" })).rejects.toThrow(
      /restricted|not allowed|outside/i,
    );
    await expect(
      cp.readTaskFile(task.id, { filePath: path.join(dataDir, "tasks", task.id, ".env.task") }),
    ).rejects.toThrow(/restricted|outside/i);
    await expect(
      cp.readTaskFile(task.id, { filePath: path.join(dataDir, `${BRAND.cli}.db`) }),
    ).rejects.toThrow(/restricted/i);
    await expect(
      cp.readTaskFile(task.id, { filePath: path.join(dataDir, "missing-internal.token") }),
    ).rejects.toThrow(/restricted/i);
    await expect(
      cp.listTaskFiles(task.id, { relativeDir: "../..", showHidden: false }),
    ).rejects.toThrow(/not allowed|outside/i);
  });

  it("routes task file browsing and reading transparently to remote WS nodes", async () => {
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();
    const remoteDataDir = path.join(tmpRoot, "remote-data");
    const remoteRepoDir = path.join(tmpRoot, "remote-repos", "ios-client");
    await initTempGitRepo(remoteRepoDir, {
      "App.swift": "import SwiftUI\nstruct AppView {}\n",
    });

    const remoteClient = new VaelNodeWsClient({
      nodeId: "node_remote_files",
      name: "remote-mac",
      dataDir: remoteDataDir,
      hubWsUrl: `ws://${listening.host}:${listening.port}/ws/node`,
      autoReconnect: false,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    await remoteClient.connect();

    try {
      await cp.registerLocalOrRemoteRepo({
        localPath: remoteRepoDir,
        nodeId: "node_remote_files",
      });
      const task = await cp.createTask({ title: "Inspect remote iOS client", specMd: "" });
      await cp.mountTaskRepo(task.id, { repoRef: "ios-client", fetchRemote: false });

      const listed = await cp.listTaskFiles(task.id, {
        relativeDir: "repos/ios-client",
        showHidden: false,
      });
      expect(listed.entries.map((e) => e.name)).toEqual(["App.swift"]);
      expect(listed.entries[0]?.absolutePath).toBeTruthy();
      expect(path.isAbsolute(listed.entries[0]?.absolutePath ?? "")).toBe(true);

      const readRes = await cp.readTaskFile(task.id, {
        filePath: "repos/ios-client/App.swift",
      });
      expect(readRes.kind).toBe("text");
      expect(readRes.mountSlug).toBe("ios-client");
      expect(readRes.content).toContain("import SwiftUI");

      // Remote WS node binary image streaming + conditional 304
      const remoteImgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
      const remoteArtifactDir = path.join(remoteDataDir, "tasks", task.id, "artifacts");
      await mkdir(remoteArtifactDir, { recursive: true });
      await writeFile(path.join(remoteArtifactDir, "shot.png"), remoteImgBytes);

      const rawRemote = await fetch(
        `${listening.url}/api/tasks/${encodeURIComponent(task.id)}/files/raw?path=${encodeURIComponent("artifacts/shot.png")}&nodeId=node_remote_files`,
      );
      expect(rawRemote.status).toBe(200);
      expect(rawRemote.headers.get("content-type")).toBe("image/png");
      expect(rawRemote.headers.get("x-vael-display-path")).toBe(
        encodeURIComponent("artifacts/shot.png"),
      );
      const remoteEtag = rawRemote.headers.get("etag");
      expect(remoteEtag).toBeTruthy();
      expect(Buffer.from(await rawRemote.arrayBuffer())).toEqual(remoteImgBytes);

      const rawRemote304 = await fetch(
        `${listening.url}/api/tasks/${encodeURIComponent(task.id)}/files/raw?path=${encodeURIComponent("artifacts/shot.png")}&nodeId=node_remote_files`,
        { headers: { "If-None-Match": remoteEtag ?? "" } },
      );
      expect(rawRemote304.status).toBe(304);
    } finally {
      await remoteClient.disconnect();
      await server.stop();
    }
  });

  it("streams local task images over GET /api/tasks/:id/files/raw with ETag/304 revalidation and sandbox enforcement", async () => {
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();
    try {
      const task = await cp.createTask({ title: "Raw image streaming", specMd: "" });
      const artifactPath = path.join(dataDir, "tasks", task.id, "artifacts", "diagram.png");
      const pngV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb]);
      await writeFile(artifactPath, pngV1);

      const url = `${listening.url}/api/tasks/${encodeURIComponent(task.id)}/files/raw?path=${encodeURIComponent("artifacts/diagram.png")}`;
      const res1 = await fetch(url);
      expect(res1.status).toBe(200);
      expect(res1.headers.get("content-type")).toBe("image/png");
      expect(res1.headers.get("cache-control")).toBe("private, no-cache");
      expect(res1.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res1.headers.get("content-security-policy")).toContain("sandbox");
      expect(res1.headers.get("x-vael-size-bytes")).toBe(String(pngV1.byteLength));
      expect(decodeURIComponent(res1.headers.get("x-vael-absolute-path") ?? "")).toContain(
        "diagram.png",
      );
      const etag1 = res1.headers.get("etag");
      expect(etag1).toBeTruthy();
      expect(Buffer.from(await res1.arrayBuffer())).toEqual(pngV1);

      // Matching If-None-Match short-circuits with 304 Not Modified
      const res304 = await fetch(url, { headers: { "If-None-Match": etag1 ?? "" } });
      expect(res304.status).toBe(304);
      expect((await res304.arrayBuffer()).byteLength).toBe(0);

      // Updating the file changes ETag and streams fresh bytes
      const pngV2 = Buffer.concat([pngV1, Buffer.from([0xcc, 0xdd, 0xee])]);
      await writeFile(artifactPath, pngV2);
      const res2 = await fetch(url, { headers: { "If-None-Match": etag1 ?? "" } });
      expect(res2.status).toBe(200);
      expect(res2.headers.get("etag")).not.toBe(etag1);
      expect(Buffer.from(await res2.arrayBuffer())).toEqual(pngV2);

      // Explicit download=1 sets attachment Content-Disposition (including UTF-8 filenames) and streams full bytes
      const pdfBytes = Buffer.from("%PDF-1.7\n%binary-sample\n", "utf8");
      const utf8PdfPath = path.join(dataDir, "tasks", task.id, "artifacts", "季度报告.pdf");
      await writeFile(utf8PdfPath, pdfBytes);
      const dlRes = await fetch(
        `${listening.url}/api/tasks/${encodeURIComponent(task.id)}/files/raw?path=${encodeURIComponent("artifacts/季度报告.pdf")}&download=1`,
      );
      expect(dlRes.status).toBe(200);
      const disposition = dlRes.headers.get("content-disposition") ?? "";
      expect(disposition).toContain("attachment;");
      expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent("季度报告.pdf")}`);
      expect(Buffer.from(await dlRes.arrayBuffer())).toEqual(pdfBytes);

      // Sandbox restriction still blocks .env.task on raw route
      const forbiddenRes = await fetch(
        `${listening.url}/api/tasks/${encodeURIComponent(task.id)}/files/raw?path=${encodeURIComponent(".env.task")}`,
      );
      expect(forbiddenRes.status).toBe(403);

      // Download size limit is driven by settings.maxFileDownloadSizeMb
      expect(cp.getSettings().maxFileDownloadSizeMb).toBe(100);
      const largeBytes = Buffer.alloc(1_200_000, 0x61);
      const largePath = path.join(dataDir, "tasks", task.id, "artifacts", "bundle.bin");
      await writeFile(largePath, largeBytes);

      cp.updateSettings({ maxFileDownloadSizeMb: 1 });
      const blockedDl = await fetch(
        `${listening.url}/api/tasks/${encodeURIComponent(task.id)}/files/raw?path=${encodeURIComponent("artifacts/bundle.bin")}&download=1`,
      );
      expect(blockedDl.status).toBe(400);
      const blockedBody = (await blockedDl.json()) as {
        error?: { code?: string; i18n?: { key?: string; params?: Record<string, unknown> } };
      };
      expect(blockedBody.error?.code).toBe("VALIDATION_ERROR");
      expect(blockedBody.error?.i18n?.key).toBe("errors.fileDownload.sizeExceeded");
      expect(blockedBody.error?.i18n?.params?.maxMb).toBe(1);

      cp.updateSettings({ maxFileDownloadSizeMb: 2 });
      const allowedDl = await fetch(
        `${listening.url}/api/tasks/${encodeURIComponent(task.id)}/files/raw?path=${encodeURIComponent("artifacts/bundle.bin")}&download=1`,
      );
      expect(allowedDl.status).toBe(200);
      expect((await allowedDl.arrayBuffer()).byteLength).toBe(largeBytes.byteLength);
    } finally {
      await server.stop();
    }
  });
});
