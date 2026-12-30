import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode } from "@vael/node";
import type { PendingElicitationRequest } from "@vael/shared";
import { afterEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  }
});

describe("Daemon ACP run elicitation lifecycle", () => {
  it("surfaces live ACP ask_question elicitation via REST, task projections, inbox, sync delta, and resolves cleanly", async () => {
    const dataDir = await makeTempDir("vael-daemon-elicit-");
    await mkdir(path.join(dataDir, "agents"), { recursive: true });

    const fakeAgentScript = path.join(dataDir, "fake-antigravity-acp.mjs");
    await writeFile(
      fakeAgentScript,
      `#!/usr/bin/env node
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let sessionId = "sess_agy_1";
let pendingPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "antigravity-fake", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_ask_q1",
          title: "ask_question",
          kind: "other",
          rawInput: { questions: [{ question: "Which database?" }] },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: "elc_q1",
      method: "elicitation/create",
      params: {
        sessionId,
        toolCallId: "tc_ask_q1",
        mode: "form",
        message: "Select the database engine for the new service.",
        requestedSchema: {
          type: "object",
          title: "Choose database",
          required: ["db"],
          properties: {
            db: {
              type: "string",
              title: "Database engine",
              oneOf: [
                { const: "sqlite", title: "SQLite", description: "Embedded zero-config" },
                { const: "postgres", title: "PostgreSQL", description: "Networked relational DB" },
              ],
            },
          },
        },
      },
    });
    return;
  }

  if (msg.id === "elc_q1" && pendingPromptId !== null) {
    const db = msg.result?.content?.db ?? "none";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_ask_q1",
          status: "completed",
          rawOutput: { db },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Configured database: " + db },
        },
      },
    });
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
    pendingPromptId = null;
  }
});
`,
      "utf8",
    );
    await chmod(fakeAgentScript, 0o755);

    await writeFile(
      path.join(dataDir, "agents", "custom.json"),
      JSON.stringify({
        agents: [
          {
            id: "fake-antigravity",
            name: "Fake Antigravity",
            version: "1.0.0",
            distribution: {
              command: { cmd: process.execPath, args: [fakeAgentScript] },
            },
          },
        ],
      }),
    );

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      cp.configureAgent("fake-antigravity", { enabled: true, permissionMode: "full_auto" });
      const transientEvents: string[] = [];
      const unsub = cp.subscribeTransient((ev) => {
        transientEvents.push(ev.method);
      });

      const task = await cp.createTask({
        prompt: "Set up persistence layer",
        defaultAgentId: "fake-antigravity",
        defaultModel: "default",
        permissionMode: "full_auto",
        autoStart: true,
      });

      await waitUntil(() => cp.listPendingElicitations(task.id).length === 1);
      expect(transientEvents).toContain("vael.elicitationRequest");

      // REST list endpoint
      const listRes = await fetch(`${listening.url}/api/elicitations?taskId=${task.id}`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { elicitations: PendingElicitationRequest[] };
      const req = listJson.elicitations[0];
      expect(req?.mode).toBe("form");
      expect(req?.title).toBe("Choose database");
      expect(req?.fields[0]?.options?.map((o) => o.value)).toEqual(["sqlite", "postgres"]);

      // Task summary, full detail, inbox, and coalesced sync delta all include pendingElicitations
      const summaryTask = cp.getTask(task.id, { summary: true });
      expect(summaryTask.pendingElicitations).toHaveLength(1);
      expect(cp.getTask(task.id).pendingElicitations).toHaveLength(1);
      expect(cp.getInbox().needsAttention.map((t) => t.id)).toContain(task.id);
      const syncDelta = await cp.buildClientSyncDelta({ lastSeq: 0 });
      expect(syncDelta.pendingElicitations).toHaveLength(1);
      expect(syncDelta.pendingElicitations[0]?.requestId).toBe(req?.requestId);

      // Submit user's answer via REST API
      const respondRes = await fetch(
        `${listening.url}/api/runs/${req?.runId}/elicitations/${req?.requestId}/respond`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "accept", content: { db: "postgres" } }),
        },
      );
      expect(respondRes.status).toBe(200);
      expect(transientEvents).toContain("vael.elicitationResolved");
      expect(cp.listPendingElicitations(task.id)).toHaveLength(0);

      await waitUntil(() => cp.listRuns(task.id)[0]?.status === "completed");
      unsub();
      const settled = cp.listRuns(task.id)[0];
      expect(settled?.transcript?.assistantText).toContain("Configured database: postgres");
    } finally {
      await server.stop();
      cp.stop();
    }
  }, 20_000);
});
