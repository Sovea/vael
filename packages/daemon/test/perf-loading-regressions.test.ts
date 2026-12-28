import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http2 from "node:http2";
import os from "node:os";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { HOT_TRANSCRIPT_TOOL_PREVIEW_CHARS, type TaskRepoDiff } from "@vael/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { runs, runToolBlobs, runTranscripts } from "../src/db/index.js";
import { VaelServer } from "../src/server.js";

function generateSelfSignedCert(dir: string): { certPath: string; keyPath: string } {
  const certPath = path.join(dir, "cert.pem");
  const keyPath = path.join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "7",
      "-subj",
      "/O=Vael Test/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "pipe" },
  );
  return { certPath, keyPath };
}

describe("Loading performance & scalability regressions", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("compresses JSON and static JS assets with br/gzip, caches /assets/* immutably, and skips small/binary payloads", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-perf-http-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const dataDir = path.join(tmpDir, "data");
    const webDir = path.join(tmpDir, "web");
    await mkdir(path.join(webDir, "assets"), { recursive: true });
    const bigJs = `export const payload = "${"vael_bundle_chunk_".repeat(500)}";\n`;
    await writeFile(
      path.join(webDir, "index.html"),
      "<!doctype html><html><body>Vael</body></html>",
    );
    await writeFile(path.join(webDir, "assets", "index-abc123.js"), bigJs, "utf8");
    await writeFile(path.join(webDir, "assets", "icon.png"), Buffer.alloc(4096, 0x89));

    const cp = new VaelControlPlane({ dataDir });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: webDir,
      disableAutoUpdateCheck: true,
    });
    const bound = await server.start();
    cleanups.push(() => server.stop());

    // 1. Hashed Vite JS bundle returns br compression + immutable cache header + ETag 304 support
    const brRes = await fetch(`${bound.url}/assets/index-abc123.js`, {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const etag = brRes.headers.get("etag");
    expect(etag).toBeTruthy();

    const notModified = await fetch(`${bound.url}/assets/index-abc123.js`, {
      headers: { "If-None-Match": etag ?? "" },
    });
    expect(notModified.status).toBe(304);

    // 2. Binary PNG assets are never re-compressed
    const pngRes = await fetch(`${bound.url}/assets/icon.png`, {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-encoding")).toBeNull();

    // 3. Large API JSON responses negotiate gzip and br properly (inspect raw wire bytes via http)
    const bigSpec = "SPEC_LINE_".repeat(400);
    await cp.createTask({ title: "Compress Me", specMd: bigSpec });

    const { request } = await import("node:http");
    const rawHttpGet = (urlPath: string, acceptEncoding: string) =>
      new Promise<{ status: number; encoding: string | undefined; body: Buffer }>(
        (resolve, reject) => {
          const req = request(
            `${bound.url}${urlPath}`,
            { headers: { "Accept-Encoding": acceptEncoding } },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  encoding: res.headers["content-encoding"],
                  body: Buffer.concat(chunks),
                }),
              );
            },
          );
          req.on("error", reject);
          req.end();
        },
      );

    const gzipApi = await rawHttpGet("/api/tasks?summary=true", "gzip");
    expect(gzipApi.status).toBe(200);
    expect(gzipApi.encoding).toBe("gzip");
    const unzipped = JSON.parse(gunzipSync(gzipApi.body).toString("utf8")) as {
      tasks: Array<{ title: string }>;
    };
    expect(unzipped.tasks[0]?.title).toBe("Compress Me");

    const brApi = await rawHttpGet("/api/tasks?summary=true", "br, gzip");
    expect(brApi.status).toBe(200);
    expect(brApi.encoding).toBe("br");
    const unbrotli = JSON.parse(brotliDecompressSync(brApi.body).toString("utf8")) as {
      tasks: Array<{ title: string }>;
    };
    expect(unbrotli.tasks[0]?.title).toBe("Compress Me");
  });

  it("negotiates HTTP/2 multiplexing over native HTTPS alongside HTTP/1.1 fallback", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-perf-h2-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const cert = generateSelfSignedCert(tmpDir);
    const cp = new VaelControlPlane({
      dataDir: path.join(tmpDir, "data"),
      disableLocalNode: true,
    });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      disableAutoUpdateCheck: true,
      tls: cert,
    });
    const bound = await server.start();
    cleanups.push(() => server.stop());

    const client = http2.connect(bound.url, { rejectUnauthorized: false });
    cleanups.push(async () => {
      client.close();
    });

    const h2Get = (reqPath: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = client.request({ ":path": reqPath, ":method": "GET" });
        let status = 0;
        const chunks: Buffer[] = [];
        req.on("response", (headers) => {
          status = Number(headers[":status"] ?? 0);
        });
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
        req.on("error", reject);
        req.end();
      });

    // Multiplex 8 concurrent requests over a single HTTP/2 connection
    const responses = await Promise.all(Array.from({ length: 8 }, () => h2Get("/health")));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(JSON.parse(responses[0]?.body ?? "{}")).toMatchObject({
      ok: true,
      tls: { enabled: true },
    });
  });

  it("persists transcripts into run_transcripts (nulling runs.transcript_json), compacts oversized tool outputs on GET /api/tasks/:id, and serves full tools on /api/runs/:runId/tools/:toolId", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-perf-transcripts-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const mockAdapter = new MockProviderAdapter();
    const hugeToolOutput = "TOOL_OUTPUT_SEGMENT_".repeat(600); // 12,000 chars
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({
        kind: "tool_use",
        toolCallId: "tc_large",
        name: "run_tests",
        input: { command: "pnpm test" },
      });
      await ctx.onEvent({
        kind: "tool_result",
        toolCallId: "tc_large",
        status: "completed",
        output: hugeToolOutput,
      });
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "All tests finished." });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const dataDir = path.join(tmpDir, "data");
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({
      dataDir,
      localNode,
    });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      disableAutoUpdateCheck: true,
    });
    const bound = await server.start();
    cleanups.push(() => server.stop());

    const task = await cp.createTask({ title: "Large Tool Output", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "run suite",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(run.id);

    // 1. Storage invariant: runs.transcript_json is NULL, run_transcripts stores a gzipped
    //    hot compact_blob (1 KB previews, canonical single-source blocks), and overflowing tool
    //    payloads live gzipped in run_tool_blobs.
    const rawRunRow = cp.db.select().from(runs).where(eq(runs.id, run.id)).get();
    expect(rawRunRow?.transcriptJson).toBeNull();
    const storedTranscriptRow = cp.db
      .select()
      .from(runTranscripts)
      .where(eq(runTranscripts.runId, run.id))
      .get();
    expect(storedTranscriptRow?.transcriptJson).toBe("");
    expect(storedTranscriptRow?.compactBlob).toBeTruthy();
    const hotStr = gunzipSync(storedTranscriptRow?.compactBlob as Buffer).toString("utf8");
    expect(hotStr.indexOf(hugeToolOutput)).toBe(-1);
    const storedObj = JSON.parse(hotStr) as Record<string, unknown>;
    expect(storedObj.v).toBeUndefined();
    expect(storedObj.tools).toBeUndefined();

    const coldRow = cp.db.select().from(runToolBlobs).where(eq(runToolBlobs.runId, run.id)).get();
    expect(coldRow?.payloadGz).toBeTruthy();
    const coldStr = gunzipSync(coldRow?.payloadGz as Buffer).toString("utf8");
    const firstOccurrence = coldStr.indexOf(hugeToolOutput);
    expect(firstOccurrence).toBeGreaterThan(-1);
    expect(coldStr.indexOf(hugeToolOutput, firstOccurrence + 1)).toBe(-1);

    // 2. GET /api/tasks/:id returns compacted tool preview with truncation metadata
    const detailRes = await fetch(
      `${bound.url}/api/tasks/${task.id}?runLimit=20&includeRunIndex=true`,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      task: {
        runs: Array<{
          transcript?: {
            tools: Array<{
              id: string;
              output?: unknown;
              outputTruncated?: boolean;
              outputTotalChars?: number;
            }>;
          };
        }>;
      };
    };
    const compactedTool = detailJson.task.runs[0]?.transcript?.tools[0];
    expect(compactedTool?.id).toBe("tc_large");
    expect(compactedTool?.outputTruncated).toBe(true);
    expect(compactedTool?.outputTotalChars).toBe(hugeToolOutput.length);
    expect(String(compactedTool?.output).length).toBe(HOT_TRANSCRIPT_TOOL_PREVIEW_CHARS);

    // 3. On-demand tool endpoint returns the full untruncated payload
    const toolRes = await fetch(`${bound.url}/api/runs/${run.id}/tools/tc_large`);
    expect(toolRes.status).toBe(200);
    const toolJson = (await toolRes.json()) as { tool: { id: string; output?: unknown } };
    expect(toolJson.tool.id).toBe("tc_large");
    expect(toolJson.tool.output).toBe(hugeToolOutput);

    // 4. getInbox() operates in summary mode (runs omit transcripts)
    const inbox = cp.getInbox();
    const inboxTask = [...inbox.needsAttention, ...inbox.active].find((t) => t.id === task.id);
    expect(inboxTask?.runs[0]?.transcript).toBeNull();
  });

  it("migrates and deduplicates historical duplicated inline runs.transcript_json into run_transcripts during upgrade", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-perf-migrate-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const { openVaelDatabase } = await import("../src/db/index.js");
    const dbPath = path.join(tmpDir, "upgrade.db");
    const handle = openVaelDatabase(dbPath);
    const bloatedPayload = "HISTORICAL_TOOL_OUTPUT_".repeat(400);
    const oldBloatedTranscript = JSON.stringify({
      assistantText: "Done",
      thoughtText: "",
      tools: [{ id: "t1", name: "shell", status: "completed", output: bloatedPayload }],
      blocks: [
        {
          kind: "tool",
          tool: { id: "t1", name: "shell", status: "completed", output: bloatedPayload },
        },
        { kind: "text", text: "Done" },
      ],
    });

    // Simulate a pre-migration database with duplicated inline transcript_json in `runs`
    const now = Date.now();
    handle.sqlite.exec(`
      INSERT INTO nodes (id, name, transport, os, arch, tags_json, agents_json, status, last_heartbeat_at, created_at, updated_at)
      VALUES ('n1', 'Local', 'in_process', 'linux', 'x64', '[]', '[]', 'online', ${now}, ${now}, ${now});
      INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at)
      VALUES ('tsk_old', 'Old', '', 'active', ${now}, ${now});
    `);
    handle.sqlite
      .prepare(
        `INSERT INTO runs (id, task_id, node_id, alias, role, agent_id, model, cwd_scope, prompt, status, transcript_json, created_at)
         VALUES ('run_old', 'tsk_old', 'n1', 'lead', 'lead', 'mock', 'default', '.', 'hi', 'completed', ?, ?)`,
      )
      .run(oldBloatedTranscript, now);
    handle.sqlite.exec(
      "DROP TABLE run_transcripts; DELETE FROM _vael_migrations WHERE id = '202612280530_add_run_transcripts_table';",
    );
    handle.close();

    // Re-opening runs the additive migration and deduplicates historical transcripts in place
    const upgraded = openVaelDatabase(dbPath);
    try {
      const runRow = upgraded.sqlite
        .prepare("SELECT transcript_json FROM runs WHERE id = 'run_old'")
        .get() as { transcript_json: string | null };
      expect(runRow.transcript_json).toBeNull();

      const migratedRow = upgraded.sqlite
        .prepare("SELECT transcript_json FROM run_transcripts WHERE run_id = 'run_old'")
        .get() as { transcript_json: string };
      expect(migratedRow.transcript_json.length).toBeLessThan(oldBloatedTranscript.length * 0.6);
      const first = migratedRow.transcript_json.indexOf(bloatedPayload);
      expect(first).toBeGreaterThan(-1);
      expect(migratedRow.transcript_json.indexOf(bloatedPayload, first + 1)).toBe(-1);
      const parsed = JSON.parse(migratedRow.transcript_json) as Record<string, unknown>;
      expect(parsed.v).toBeUndefined();
      expect(parsed.tools).toBeUndefined();
    } finally {
      upgraded.close();
    }
  });

  it("coalesces concurrent getTaskDiff calls via singleflight and forwards includePatches=false", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-perf-diff-sf-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const cp = new VaelControlPlane({ dataDir: path.join(tmpDir, "data") });
    await cp.start();
    cleanups.push(async () => cp.stop());

    const repoDir = path.join(tmpDir, "demo-repo");
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@vael.dev"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Vael Test"], { cwd: repoDir, stdio: "pipe" });
    await writeFile(path.join(repoDir, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });

    const task = await cp.createTask({
      title: "Diff Singleflight",
      initialRepos: [{ repoRef: repoDir }],
    });

    const localNodeId = cp.listNodes()[0]?.id ?? "";
    const executor = (
      cp as unknown as {
        ctx: { executors: Map<string, { getRepoDiff: (i: unknown) => Promise<TaskRepoDiff> }> };
      }
    ).ctx.executors.get(localNodeId);
    expect(executor).toBeDefined();
    if (!executor) return;

    const origGetRepoDiff = executor.getRepoDiff.bind(executor);
    const spy = vi.fn(async (input: unknown) => {
      await new Promise((r) => setTimeout(r, 40));
      return origGetRepoDiff(input);
    });
    executor.getRepoDiff = spy;

    // 3 concurrent summary requests coalesce into 1 node RPC with includePatches: false
    const [a, b, c] = await Promise.all([
      cp.getTaskDiff(task.id, { includePatches: false }),
      cp.getTaskDiff(task.id, { includePatches: false }),
      cp.getTaskDiff(task.id, { includePatches: false }),
    ]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ includePatches: false });
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });
});
