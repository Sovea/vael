import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, VaelNodeWsClient } from "@vael/node";
import type { TerminalSessionRecord } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

function waitForTerminalMatch(
  ws: WebSocket,
  pattern: string | RegExp,
  timeoutMs = 8_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(
        new Error(`Timed out waiting for terminal output matching ${pattern}; got: ${buffer}`),
      );
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return;
      const chunk = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      buffer += chunk;
      const matched = typeof pattern === "string" ? buffer.includes(pattern) : pattern.test(buffer);
      if (matched) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(buffer);
      }
    };

    ws.on("message", onMessage);
  });
}

describe("Integrated PTY Terminals (local + remote WS node, replay & env sanitization)", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-term-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("spawns PTY with .env.task, strips control-plane tokens, replays ring buffer on reattach, and cleans up", async () => {
    const prevAuthEnv = process.env.VAEL_AUTH_TOKEN;
    process.env.VAEL_AUTH_TOKEN = "super-secret-hub-token";

    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      const task = await cp.createTask({ title: "Local terminal test" });

      const createRes = await fetch(`${listening.url}/api/tasks/${task.id}/terminals`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwdScope: ".", cols: 90, rows: 24 }),
      });
      expect(createRes.status).toBe(201);
      const { terminal } = (await createRes.json()) as { terminal: TerminalSessionRecord };
      expect(terminal.taskId).toBe(task.id);
      expect(terminal.status).toBe("running");

      const wsBase = listening.url.replace(/^http/, "ws");
      const ws1 = new WebSocket(
        `${wsBase}/ws/terminal?taskId=${encodeURIComponent(task.id)}&sessionId=${encodeURIComponent(terminal.id)}`,
      );
      await new Promise<void>((resolve, reject) => {
        ws1.once("open", () => resolve());
        ws1.once("error", reject);
      });

      const matchPromise = waitForTerminalMatch(ws1, `VAEL_ECHO_${task.id}_TOKEN__END`);
      ws1.send(JSON.stringify({ type: "resize", cols: 110, rows: 30 }));
      const echoCmd =
        process.platform === "win32"
          ? `"${process.execPath}" -e "console.log('VAEL_ECHO_' + process.env.VAEL_TASK_ID + '_TOKEN_' + (process.env.VAEL_AUTH_TOKEN || '') + '_END')"\r`
          : 'printf "VAEL_ECHO_%s_TOKEN_%s_END\\n" "$VAEL_TASK_ID" "$VAEL_AUTH_TOKEN"\n';
      ws1.send(
        JSON.stringify({
          type: "input",
          data: echoCmd,
        }),
      );
      const output1 = await matchPromise;
      expect(output1).toContain(`VAEL_ECHO_${task.id}_TOKEN__END`);
      expect(output1).not.toContain("super-secret-hub-token");
      ws1.close();

      // Reattach with a fresh WebSocket and confirm ring buffer replays previous screen output
      const ws2 = new WebSocket(
        `${wsBase}/ws/terminal?taskId=${encodeURIComponent(task.id)}&sessionId=${encodeURIComponent(terminal.id)}`,
      );
      const replayPromise = waitForTerminalMatch(ws2, `VAEL_ECHO_${task.id}_TOKEN__END`);
      await new Promise<void>((resolve, reject) => {
        ws2.once("open", () => resolve());
        ws2.once("error", reject);
      });
      const replayed = await replayPromise;
      expect(replayed).toContain(`VAEL_ECHO_${task.id}_TOKEN__END`);
      ws2.close();

      // Delete terminal cleanly
      const delRes = await fetch(`${listening.url}/api/tasks/${task.id}/terminals/${terminal.id}`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);

      const listRes = await fetch(`${listening.url}/api/tasks/${task.id}/terminals`);
      const { terminals } = (await listRes.json()) as { terminals: TerminalSessionRecord[] };
      expect(terminals).toHaveLength(0);
    } finally {
      if (prevAuthEnv === undefined) {
        delete process.env.VAEL_AUTH_TOKEN;
      } else {
        process.env.VAEL_AUTH_TOKEN = prevAuthEnv;
      }
      await server.stop();
      cp.stop();
    }
  });

  it("streams PTY terminals over outbound remote WS node and closes them on task close", async () => {
    const hubDataDir = path.join(tmpRoot, "hub-data");
    const nodeDataDir = path.join(tmpRoot, "node-data");

    const cp = new VaelControlPlane({
      dataDir: hubDataDir,
      disableLocalNode: true,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    const wsBase = listening.url.replace(/^http/, "ws");
    const remoteNode = new VaelNodeWsClient({
      nodeId: "node_remote_term",
      name: "remote-term-box",
      dataDir: nodeDataDir,
      hubWsUrl: `${wsBase}/ws/node`,
      autoReconnect: false,
      enableMockAgent: true,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });

    try {
      await remoteNode.connect();
      const task = await cp.createTask({
        title: "Remote node terminal test",
        preferredNodeId: "node_remote_term",
      });

      const createRes = await fetch(`${listening.url}/api/tasks/${task.id}/terminals`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwdScope: ".", cols: 80, rows: 24, nodeId: "node_remote_term" }),
      });
      expect(createRes.status).toBe(201);
      const { terminal } = (await createRes.json()) as { terminal: TerminalSessionRecord };
      expect(terminal.nodeId).toBe("node_remote_term");

      const ws = new WebSocket(
        `${wsBase}/ws/terminal?taskId=${encodeURIComponent(task.id)}&sessionId=${encodeURIComponent(terminal.id)}`,
      );
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const matchPromise = waitForTerminalMatch(ws, "REMOTE_PTY_ALIVE_OK");
      const eol = process.platform === "win32" ? "\r" : "\n";
      ws.send(JSON.stringify({ type: "input", data: `echo REMOTE_PTY_ALIVE_OK${eol}` }));
      const output = await matchPromise;
      expect(output).toContain("REMOTE_PTY_ALIVE_OK");
      ws.close();

      await cp.closeTask(task.id, { mode: "completed", deleteBranches: true });
      expect(remoteNode.localNode.terminalManager.listTerminals(task.id)).toHaveLength(0);
    } finally {
      await remoteNode.disconnect();
      await server.stop();
      cp.stop();
    }
  });
});
