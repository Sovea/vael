import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LocalInProcessNode } from "@vael/node";
import type { MountGitStatus, NodeShipMountResult, PendingPermissionRequest } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Vael Test",
      GIT_AUTHOR_EMAIL: "test@vael.local",
      GIT_COMMITTER_NAME: "Vael Test",
      GIT_COMMITTER_EMAIL: "test@vael.local",
    },
  });
  return stdout.trim();
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Vael M6 MVP Readiness (Interactive Permissions, Transcripts, session/load & Git Ship)", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m6-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("handles interactive ACP tool permissions, extracts usage, persists transcript, and falls back to session/load", async () => {
    await mkdir(path.join(dataDir, "agents"), { recursive: true });
    const fakeAgentScript = path.join(dataDir, "fake-mvp-acp.mjs");
    const sessionLogFile = path.join(dataDir, "session-methods.log");

    await writeFile(
      fakeAgentScript,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const logFile = ${JSON.stringify(sessionLogFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let pendingPromptId = null;
let currentSessionId = "sess_v1_load";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Fake MVP ACP", version: "1.0.0" },
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === "session/resume") {
    fs.appendFileSync(logFile, "resume\\n");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "Method not found: session/resume" },
    });
    return;
  }

  if (msg.method === "session/load") {
    fs.appendFileSync(logFile, "load:" + msg.params.sessionId + "\\n");
    currentSessionId = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: currentSessionId },
    });
    return;
  }

  if (msg.method === "session/new") {
    fs.appendFileSync(logFile, "new\\n");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: currentSessionId },
    });
    return;
  }

  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text ?? "";

    if (text.includes("second-turn")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: currentSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Resumed cleanly via session/load." },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: pendingPromptId,
        result: { stopReason: "end_turn", usage: { inputTokens: 210, outputTokens: 45 } },
      });
      pendingPromptId = null;
      return;
    }

    // Turn 1: emit thought + tool_call + request permission from user
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Need approval before running shell command." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_1",
          title: "Run test suite",
          kind: "execute",
          rawInput: { command: "pnpm test" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: "perm_req_1",
      method: "session/request_permission",
      params: {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: "tc_1",
          title: "Run test suite",
          kind: "execute",
          rawInput: { command: "pnpm test" },
        },
        options: [
          { optionId: "opt_allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "opt_reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return;
  }

  if (msg.id === "perm_req_1" && pendingPromptId !== null) {
    const approved = msg.result?.outcome?.optionId === "opt_allow_once";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_1",
          status: approved ? "completed" : "failed",
          rawOutput: approved ? { exitCode: 0, passed: 25 } : { error: "denied" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 640,
          size: 200000,
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: approved ? "Approved and tests passed!" : "Permission was rejected.",
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: pendingPromptId,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 512, outputTokens: 128, cachedReadTokens: 64 },
      },
    });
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
            id: "fake-mvp-acp",
            name: "Fake MVP ACP",
            version: "1.0.0",
            description: "Fake ACP agent testing interactive permissions and session/load",
            distribution: {
              command: { cmd: process.execPath, args: [fakeAgentScript] },
            },
          },
        ],
      }),
    );

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      cp.configureAgent("fake-mvp-acp", { enabled: true, permissionMode: "ask" });
      const task = await cp.createTask({
        prompt: "Run checks with ask-first approval",
        defaultAgentId: "fake-mvp-acp",
        defaultModel: "default",
        permissionMode: "ask",
        autoStart: true,
      });

      // Wait for live interactive permission request to appear on GET /api/permissions
      await waitUntil(() => cp.listPendingPermissions(task.id).length === 1);
      const permsRes = await fetch(`${listening.url}/api/permissions?taskId=${task.id}`);
      expect(permsRes.status).toBe(200);
      const permsJson = (await permsRes.json()) as { permissions: PendingPermissionRequest[] };
      const req = permsJson.permissions[0];
      expect(req?.toolTitle).toBe("Run test suite");
      expect(req?.toolKind).toBe("execute");
      expect(req?.options.map((o) => o.optionId)).toEqual(["opt_allow_once", "opt_reject"]);

      // Approve via REST API
      const approveRes = await fetch(
        `${listening.url}/api/runs/${req?.runId}/permissions/${req?.requestId}/respond`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ optionId: "opt_allow_once" }),
        },
      );
      expect(approveRes.status).toBe(200);

      // Wait for turn 1 to finish and verify persisted transcript + token usage!
      await waitUntil(() => cp.listRuns(task.id)[0]?.status === "completed");
      const run1 = cp.listRuns(task.id)[0];
      expect(run1?.transcript?.assistantText).toContain("Approved and tests passed!");
      expect(run1?.transcript?.thoughtText).toContain(
        "Need approval before running shell command.",
      );
      expect(run1?.transcript?.tools[0]?.name).toBe("Run test suite");
      expect(run1?.transcript?.tools[0]?.status).toBe("completed");
      expect(run1?.transcript?.tools[0]?.input).toEqual({ command: "pnpm test" });
      expect(run1?.transcript?.tools[0]?.output).toEqual({ exitCode: 0, passed: 25 });
      expect(run1?.tokenUsage?.inputTokens).toBe(512);
      expect(run1?.tokenUsage?.outputTokens).toBe(128);

      // Turn 2: verify session/resume -> session/load fallback and prompt-result usage extraction
      const run2 = await cp.startRun(task.id, {
        agentId: "fake-mvp-acp",
        model: "default",
        cwdScope: ".",
        prompt: "second-turn verification",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(run2.id);

      const settled2 = cp.getRun(run2.id);
      expect(settled2.status).toBe("completed");
      expect(settled2.transcript?.assistantText).toContain("Resumed cleanly via session/load.");
      expect(settled2.tokenUsage?.inputTokens).toBe(210);
      expect(settled2.tokenUsage?.outputTokens).toBe(45);

      const { readFile } = await import("node:fs/promises");
      const methodLog = await readFile(sessionLogFile, "utf8");
      expect(methodLog).toContain("load:sess_v1_load");
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("commits and pushes worktree changes via Ship API and guards completed close against dirty worktrees", async () => {
    const bareOrigin = path.join(tmpRoot, "origin.git");
    const localClone = path.join(tmpRoot, "demo-app");
    await mkdir(bareOrigin, { recursive: true });
    await git(["init", "--bare", "-b", "main"], bareOrigin);
    await git(["clone", bareOrigin, localClone], tmpRoot);
    await writeFile(path.join(localClone, "README.md"), "# Demo App\n", "utf8");
    await git(["add", "README.md"], localClone);
    await git(["commit", "-m", "initial commit"], localClone);
    await git(["push", "-u", "origin", "main"], localClone);

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      const repo = cp.registerRepo({ localPath: localClone, slug: "demo-app" });
      const task = await cp.createTask({ title: "Ship feature cleanly" });
      const mount = await cp.mountTaskRepo(task.id, { repoRef: repo.id });

      // Modify a file in the task worktree (uncommitted)
      await writeFile(path.join(mount.worktreePath, "feature.ts"), "export const ok = true;\n");

      // Ship status reports dirty uncommitted file
      const statusRes1 = await fetch(`${listening.url}/api/tasks/${task.id}/ship-status`);
      expect(statusRes1.status).toBe(200);
      const statusJson1 = (await statusRes1.json()) as { statuses: MountGitStatus[] };
      expect(statusJson1.statuses[0]?.dirtyFilesCount).toBe(1);
      expect(statusJson1.statuses[0]?.untrackedCount).toBe(1);

      // Closing task as completed without force is blocked with 409 CONFLICT
      const blockedClose = await fetch(`${listening.url}/api/tasks/${task.id}/close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "completed", deleteBranches: false }),
      });
      expect(blockedClose.status).toBe(409);

      // Commit via Ship API
      const commitRes = await fetch(
        `${listening.url}/api/tasks/${task.id}/mounts/${mount.id}/ship`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "commit",
            commitMessage: "feat(demo-app): add feature module",
          }),
        },
      );
      expect(commitRes.status).toBe(200);
      const commitJson = (await commitRes.json()) as { result: NodeShipMountResult };
      expect(commitJson.result.committed).toBe(true);
      expect(commitJson.result.commitSha).toBeTruthy();

      // Push via Ship API
      const pushRes = await fetch(`${listening.url}/api/tasks/${task.id}/mounts/${mount.id}/ship`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "push" }),
      });
      expect(pushRes.status).toBe(200);
      const pushJson = (await pushRes.json()) as { result: NodeShipMountResult };
      expect(pushJson.result.pushed).toBe(true);

      // Verify remote bare origin now has the pushed vael/* branch!
      const remoteHeads = await git(["branch", "--list"], bareOrigin);
      expect(remoteHeads).toContain(mount.branchName);

      // Ship status is now clean & pushed -> completed close succeeds without force!
      const statusRes2 = await fetch(`${listening.url}/api/tasks/${task.id}/ship-status`);
      const statusJson2 = (await statusRes2.json()) as { statuses: MountGitStatus[] };
      expect(statusJson2.statuses[0]?.dirtyFilesCount).toBe(0);
      expect(statusJson2.statuses[0]?.aheadCount).toBe(1);
      expect(statusJson2.statuses[0]?.hasUpstream).toBe(true);

      const okClose = await fetch(`${listening.url}/api/tasks/${task.id}/close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "completed", deleteBranches: false }),
      });
      expect(okClose.status).toBe(200);
    } finally {
      await server.stop();
      cp.stop();
    }
  });
});
