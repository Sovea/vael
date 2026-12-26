import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter, VaelNodeWsClient } from "@vael/node";
import { type AttachmentRecord, BRAND } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

const SAMPLE_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

describe("Two-stage attachments, workspace materialization, remote WS pull, and handoff", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-attachments-"));
    dataDir = path.join(tmpRoot, "hub-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("uploads, previews safely, discards pending, binds on attachment-only task, materializes into workspace/.vael/attachments, and propagates to handoff", async () => {
    const mock = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: mock,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      enableMockAgent: true,
    });
    const cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
      enableMockAgent: true,
    });
    await cp.start();

    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      authToken: "secret-user-token",
      webDistDir: null,
    });
    const { url: baseUrl } = await server.start();

    try {
      const authHeaders = { Authorization: "Bearer secret-user-token" };

      // 1. Multipart upload of a pasted PNG image
      const imgForm = new FormData();
      imgForm.append("file", new Blob([SAMPLE_PNG_BYTES], { type: "image/png" }), "bug-shot.png");
      imgForm.append("name", "bug-shot.png");
      imgForm.append("source", "paste");

      const imgRes = await fetch(`${baseUrl}/api/attachments`, {
        method: "POST",
        headers: authHeaders,
        body: imgForm,
      });
      expect(imgRes.status).toBe(201);
      const { attachment: imgAtt } = (await imgRes.json()) as { attachment: AttachmentRecord };
      expect(imgAtt.kind).toBe("image");
      expect(imgAtt.source).toBe("paste");
      expect(imgAtt.name).toBe("bug-shot.png");
      expect(imgAtt.mimeType).toBe("image/png");
      expect(imgAtt.sizeBytes).toBe(SAMPLE_PNG_BYTES.byteLength);
      expect(imgAtt.taskId).toBeNull();
      expect(imgAtt.runId).toBeNull();

      // Verify authenticated image preview serves inline PNG
      const getImgRes = await fetch(`${baseUrl}/api/attachments/${imgAtt.id}`, {
        headers: authHeaders,
      });
      expect(getImgRes.status).toBe(200);
      expect(getImgRes.headers.get("content-type")).toBe("image/png");
      expect(getImgRes.headers.get("content-disposition")).toContain("inline");
      const downloadedImg = Buffer.from(await getImgRes.arrayBuffer());
      expect(downloadedImg.equals(SAMPLE_PNG_BYTES)).toBe(true);

      // Verify Unicode / Chinese filenames encode safely via RFC 5987 without ByteString errors
      const cnForm = new FormData();
      cnForm.append("file", new Blob([SAMPLE_PNG_BYTES], { type: "image/png" }), "截屏 2026.png");
      const cnUploadRes = await fetch(`${baseUrl}/api/attachments`, {
        method: "POST",
        headers: authHeaders,
        body: cnForm,
      });
      expect(cnUploadRes.status).toBe(201);
      const { attachment: cnAtt } = (await cnUploadRes.json()) as { attachment: AttachmentRecord };
      const cnGetRes = await fetch(`${baseUrl}/api/attachments/${cnAtt.id}`, {
        headers: authHeaders,
      });
      expect(cnGetRes.status).toBe(200);
      expect(cnGetRes.headers.get("content-disposition")).toContain("filename*=UTF-8''");
      await fetch(`${baseUrl}/api/attachments/${cnAtt.id}`, {
        method: "DELETE",
        headers: authHeaders,
      });

      // 2. Upload SVG and verify Content-Disposition forces attachment (stored XSS protection)
      const svgRes = await fetch(`${baseUrl}/api/attachments`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "image/svg+xml",
          "X-Vael-Filename": "diagram.svg",
        },
        body: "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
      });
      expect(svgRes.status).toBe(201);
      const { attachment: svgAtt } = (await svgRes.json()) as { attachment: AttachmentRecord };
      const getSvgRes = await fetch(`${baseUrl}/api/attachments/${svgAtt.id}`, {
        headers: authHeaders,
      });
      expect(getSvgRes.status).toBe(200);
      expect(getSvgRes.headers.get("content-disposition")).toContain("attachment");

      // Discard pending SVG successfully
      const delSvgRes = await fetch(`${baseUrl}/api/attachments/${svgAtt.id}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delSvgRes.status).toBe(200);
      expect(await delSvgRes.json()).toEqual({ removed: true });

      // 3. Upload folded long pasted text
      const longLines = Array.from({ length: 180 }, (_, idx) => `ERROR line ${idx + 1}: timeout`);
      const longText = longLines.join("\n");
      const txtRes = await fetch(`${baseUrl}/api/attachments`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "text/plain; charset=utf-8",
          "X-Vael-Filename": "pasted-text.txt",
          "X-Vael-Source": "pasted_text",
        },
        body: longText,
      });
      expect(txtRes.status).toBe(201);
      const { attachment: txtAtt } = (await txtRes.json()) as { attachment: AttachmentRecord };
      expect(txtAtt.kind).toBe("file");
      expect(txtAtt.source).toBe("pasted_text");
      expect(txtAtt.lineCount).toBe(180);
      expect(txtAtt.previewText).toContain("ERROR line 1: timeout");

      // 4. Create an attachment-only task (empty prompt + autoStart)
      const createRes = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "",
          attachmentIds: [imgAtt.id, txtAtt.id],
          defaultAgentId: "mock",
          defaultModel: "alpha",
          autoStart: true,
        }),
      });
      expect(createRes.status).toBe(201);
      const { task } = (await createRes.json()) as {
        task: {
          id: string;
          title: string;
          runs: Array<{ id: string; attachments: AttachmentRecord[] }>;
        };
      };
      expect(task.title).toBe("Attached 2 files");
      const firstRun = task.runs[0];
      expect(firstRun).toBeDefined();
      const firstDone = await cp.waitForRun(firstRun?.id ?? "");
      expect(firstDone.status).toBe("completed");
      expect(firstDone.attachments).toHaveLength(2);
      expect(firstDone.attachments[0]?.workspaceRelPath).toMatch(
        /^\.vael\/attachments\/att_.*-bug-shot\.png$/,
      );

      // Cannot discard an already-bound attachment
      const discardBound = await fetch(`${baseUrl}/api/attachments/${imgAtt.id}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(discardBound.status).toBe(409);

      // Verify files materialized on disk inside workspace/.vael/attachments/ with exact bytes
      const firstTrace = mock.traces[0];
      expect(firstTrace?.attachments).toHaveLength(2);
      expect(firstTrace?.effectivePrompt).toContain(`[${BRAND.name} Attached Files]`);
      expect(firstTrace?.effectivePrompt).toContain("bug-shot.png");
      expect(firstTrace?.effectivePrompt).toContain("pasted-text.txt");
      expect(firstTrace?.effectivePrompt).toContain("180 lines");

      const matImgPath = firstTrace?.attachments[0]?.absolutePath ?? "";
      const matTxtPath = firstTrace?.attachments[1]?.absolutePath ?? "";
      expect((await readFile(matImgPath)).equals(SAMPLE_PNG_BYTES)).toBe(true);
      expect(await readFile(matTxtPath, "utf8")).toBe(longText);

      // Verify sandboxed file reader can inspect .vael/attachments/...
      const relPath = firstDone.attachments[1]?.workspaceRelPath ?? "";
      const readRes = await cp.readTaskFile(task.id, { filePath: relPath });
      expect(readRes.kind).toBe("text");
      expect(readRes.content).toContain("ERROR line 180: timeout");

      // 5. Switch to a different model -> provider handoff includes attachment paths
      const r2 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "beta",
        cwdScope: ".",
        prompt: "What did the screenshot and pasted log show?",
        providerOptions: {},
        reuseSession: true,
      });
      const r2Done = await cp.waitForRun(r2.id);
      expect(r2Done.status).toBe("completed");
      const betaTrace = mock.traces[1];
      expect(betaTrace?.deltaContextMd).toContain("Attachments (2):");
      expect(betaTrace?.deltaContextMd).toContain("bug-shot.png");
      expect(betaTrace?.deltaContextMd).toContain("pasted-text.txt");
      expect(betaTrace?.deltaContextMd).toContain(".vael/attachments/");

      // 6. Retrying a run carries forward its attachments without error
      const retried = await cp.retryRun(firstDone.id);
      const retriedDone = await cp.waitForRun(retried.id);
      expect(retriedDone.status).toBe("completed");
      expect(retriedDone.attachments).toHaveLength(2);
      expect(retriedDone.attachments.map((a) => a.name)).toEqual([
        "bug-shot.png",
        "pasted-text.txt",
      ]);
    } finally {
      await server.stop();
      await cp.stop();
    }
  });

  it("streams attachments over run-scoped HTTP to a remote WS node and enforces cross-task isolation", async () => {
    const remoteDataDir = path.join(tmpRoot, "remote-node-data");
    const remoteMock = new MockProviderAdapter();

    const cp = new VaelControlPlane({
      dataDir,
      enableLocalNode: false,
      outboxPollIntervalMs: 60_000,
      enableMockAgent: true,
    });
    await cp.start();

    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      authToken: "hub-secret",
      webDistDir: null,
    });
    const { url: baseUrl } = await server.start();
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/node`;

    const remoteClient = new VaelNodeWsClient({
      nodeId: "node_remote_att",
      name: "Remote Worker",
      dataDir: remoteDataDir,
      hubWsUrl: wsUrl,
      authToken: "hub-secret",
      mockAdapter: remoteMock,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      enableMockAgent: true,
      autoReconnect: false,
    });
    await remoteClient.connect();

    try {
      const att = await cp.createAttachment({
        buffer: SAMPLE_PNG_BYTES,
        name: "remote-capture.png",
        mimeType: "image/png",
        source: "paste",
      });

      const task = await cp.createTask({
        title: "Remote node attachment test",
        preferredNodeId: "node_remote_att",
        specMd: "",
        providerOptions: {},
        initialRepos: [],
        autoStart: false,
        cwdScope: ".",
      });

      const run = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        nodeId: "node_remote_att",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        prompt: "Inspect the remote capture.",
        attachmentIds: [att.id],
        providerOptions: {},
        reuseSession: true,
      });
      const done = await cp.waitForRun(run.id);
      expect(done.status, done.errorMessage ?? undefined).toBe("completed");
      expect(remoteMock.traces).toHaveLength(1);

      const mat = remoteMock.traces[0]?.attachments[0];
      expect(mat).toBeDefined();
      expect(mat?.absolutePath.startsWith(remoteDataDir)).toBe(true);
      expect(mat?.workspaceRelPath).toMatch(/^\.vael\/attachments\/.*-remote-capture\.png$/);
      expect((await readFile(mat?.absolutePath ?? "")).equals(SAMPLE_PNG_BYTES)).toBe(true);

      // Verify cross-task isolation: another task's run token cannot fetch this task's attachment
      const otherTask = await cp.createTask({
        title: "Other task",
        preferredNodeId: "node_remote_att",
        specMd: "",
        providerOptions: {},
        initialRepos: [],
        autoStart: false,
        cwdScope: ".",
      });
      let capturedOtherToken = "";
      remoteMock.setHandler(async (ctx) => {
        capturedOtherToken = ctx.request.env.VAEL_RUN_TOKEN ?? "";
        const forbiddenRes = await fetch(
          `${baseUrl}/api/mcp/attachments/${encodeURIComponent(att.id)}`,
          {
            headers: { Authorization: `Bearer ${capturedOtherToken}` },
          },
        );
        expect(forbiddenRes.status).toBe(401);
        await ctx.onEvent({ kind: "delta", channel: "assistant", text: "checked" });
        await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "checked" });
      });

      const otherRun = await cp.startRun(otherTask.id, {
        alias: "lead",
        role: "lead",
        nodeId: "node_remote_att",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        prompt: "Try cross-task access",
        providerOptions: {},
        reuseSession: true,
      });
      const otherDone = await cp.waitForRun(otherRun.id);
      expect(otherDone.status, otherDone.errorMessage ?? undefined).toBe("completed");
      expect(capturedOtherToken.length).toBeGreaterThan(10);
    } finally {
      await remoteClient.disconnect();
      await server.stop();
      await cp.stop();
    }
  });

  it("streams uploads with configurable size & turn limits, supports HTTP Range, batch-discard, inline citation resolution, and >12 file manifests", async () => {
    const dir = path.join(tmpRoot, "stream-hub");
    const mock = new MockProviderAdapter();
    const cp = new VaelControlPlane({
      dataDir: dir,
      localNode: new LocalInProcessNode({
        dataDir: dir,
        mockAdapter: mock,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        enableMockAgent: true,
      }),
    });
    await cp.start();

    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
    });
    const { url: baseUrl } = await server.start();

    try {
      // 1. Default settings expose configurable attachment ceilings
      expect(cp.getSettings().maxAttachmentSizeMb).toBe(100);
      expect(cp.getSettings().maxAttachmentsPerTurn).toBe(50);

      // 2. Lower maxAttachmentSizeMb to 1 MB and verify streaming guard rejects > 1 MB payloads
      cp.updateSettings({ maxAttachmentSizeMb: 1 });
      const oversizedPayload = Buffer.alloc(1024 * 1024 + 512, 0x41);
      const rejectRes = await fetch(`${baseUrl}/api/attachments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Vael-Filename": encodeURIComponent("too-big.bin"),
        },
        body: oversizedPayload,
      });
      expect(rejectRes.status).toBe(400);

      // 3. Stream upload a 10-byte file and test HTTP Range (206 Partial Content + 416)
      const streamRes = await fetch(`${baseUrl}/api/attachments`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "X-Vael-Filename": encodeURIComponent("range-sample.txt"),
        },
        body: Buffer.from("0123456789"),
      });
      expect(streamRes.status).toBe(201);
      const { attachment: rangeAtt } = (await streamRes.json()) as {
        attachment: { id: string; sizeBytes: number };
      };
      expect(rangeAtt.sizeBytes).toBe(10);

      const partialRes = await fetch(`${baseUrl}/api/attachments/${rangeAtt.id}`, {
        headers: { Range: "bytes=2-5" },
      });
      expect(partialRes.status).toBe(206);
      expect(partialRes.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(await partialRes.text()).toBe("2345");

      const badRangeRes = await fetch(`${baseUrl}/api/attachments/${rangeAtt.id}`, {
        headers: { Range: "bytes=99-120" },
      });
      expect(badRangeRes.status).toBe(416);

      // 4. Batch discard unbound attachments in a single call
      const extraA = await cp.createAttachment({
        buffer: Buffer.from("a"),
        name: "a.txt",
        mimeType: "text/plain",
      });
      const extraB = await cp.createAttachment({
        buffer: Buffer.from("b"),
        name: "b.txt",
        mimeType: "text/plain",
      });
      const batchDiscardRes = await fetch(`${baseUrl}/api/attachments/batch-discard`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [rangeAtt.id, extraA.id, extraB.id, "att_missing"] }),
      });
      expect(batchDiscardRes.status).toBe(200);
      const batchResult = (await batchDiscardRes.json()) as {
        removedIds: string[];
        skippedIds: string[];
      };
      expect(batchResult.removedIds.sort()).toEqual([extraA.id, extraB.id, rangeAtt.id].sort());
      expect(batchResult.skippedIds).toEqual(["att_missing"]);

      // 5. High-volume turn (14 attachments > 12 threshold) generates _manifest.json AND resolves inline @att_... citations
      cp.updateSettings({ maxAttachmentsPerTurn: 14 });
      const createdIds: string[] = [];
      for (let i = 0; i < 14; i += 1) {
        const att = await cp.createAttachment({
          buffer: Buffer.from(`file-content-${i}`),
          name: `artifact-${String(i + 1).padStart(2, "0")}.txt`,
          mimeType: "text/plain",
        });
        createdIds.push(att.id);
      }

      const task = await cp.createTask({
        title: "High-volume manifest & inline citation test",
        specMd: "",
        providerOptions: {},
        initialRepos: [],
        autoStart: false,
        cwdScope: ".",
      });

      // Exceeding maxAttachmentsPerTurn (15 > 14) is rejected
      const fifteenth = await cp.createAttachment({
        buffer: Buffer.from("overflow"),
        name: "overflow.txt",
        mimeType: "text/plain",
      });
      await expect(
        cp.startRun(task.id, {
          alias: "lead",
          role: "lead",
          agentId: "mock",
          model: "alpha",
          cwdScope: ".",
          prompt: "Too many files",
          attachmentIds: [...createdIds, fifteenth.id],
          providerOptions: {},
          reuseSession: true,
        }),
      ).rejects.toThrow(/maximum is 14 per turn/i);

      // Exactly 14 succeeds, resolves inline @att_... citation, and writes _manifest.json
      const citedId = createdIds[0] ?? "";
      const run = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        prompt: `Inspect @${citedId} first among this batch.`,
        attachmentIds: createdIds,
        providerOptions: {},
        reuseSession: true,
      });
      const done = await cp.waitForRun(run.id);
      expect(done.status, done.errorMessage ?? undefined).toBe("completed");

      const trace = mock.traces[0];
      expect(trace?.attachments).toHaveLength(14);
      expect(trace?.effectivePrompt).toContain(".vael/attachments/_manifest.json");
      expect(trace?.effectivePrompt).toContain(
        `Inspect \`artifact-01.txt\` (\`.vael/attachments/${citedId.slice(0, 14)}-artifact-01.txt\`) first among this batch.`,
      );

      const firstAbs = trace?.attachments[0]?.absolutePath ?? "";
      const manifestPath = path.resolve(path.dirname(firstAbs), "_manifest.json");
      const manifestRaw = JSON.parse(await readFile(manifestPath, "utf8")) as {
        totalCount: number;
        files: Array<{ id: string }>;
      };
      expect(manifestRaw.totalCount).toBe(14);
      expect(manifestRaw.files).toHaveLength(14);
    } finally {
      await server.stop();
      await cp.stop();
    }
  });
});
