import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { VaelControlPlane, VaelServer } from "@vael/daemon";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { BRAND } from "@vael/shared";
import { expect, it, vi } from "vitest";

it("runs the CLI and a private decision conversation against an authenticated Hub with Web disabled", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "bot-cli-"));
  const mock = new MockProviderAdapter();
  const node = new LocalInProcessNode({
    dataDir,
    mockAdapter: mock,
    registryUrl: "http://127.0.0.1:1/offline",
  });
  const cp = new VaelControlPlane({ dataDir, localNode: node, enableMockAgent: true });
  const authToken = "admin-only";
  const server = new VaelServer(cp, {
    host: "127.0.0.1",
    port: 0,
    webDistDir: null,
    disableAutoUpdateCheck: true,
    authToken,
  });
  const tokenFile = path.join(dataDir, "bot", "token");
  try {
    const { url } = await server.start();
    const args = [
      "--import",
      "tsx",
      fileURLToPath(new URL("../src/bin.ts", import.meta.url)),
      "--url",
      url,
      "--json",
      "bot",
    ];
    const admin = async (...extra: string[]) => {
      const result = await promisify(execFile)(process.execPath, [...args, ...extra], {
        env: { ...process.env, [`${BRAND.envPrefix}AUTH_TOKEN`]: authToken },
      });
      return JSON.parse(result.stdout);
    };
    const grant = await admin("grant", "local-test", "--token-file", tokenFile);
    const token = (await readFile(tokenFile, "utf8")).trim();
    expect(grant.client).toMatchObject({ id: "local-test", permissionMode: "ask", readOnly: true });
    expect(token).not.toEqual(authToken);
    expect(JSON.stringify(grant)).not.toContain(token);
    expect((await admin("list")).clients).toEqual([grant.client]);
    if (process.platform !== "win32") expect((await stat(tokenFile)).mode & 0o077).toBe(0);
    await expect(admin("grant", "another", "--token-file", tokenFile)).rejects.toThrow("EEXIST");
    expect((await readFile(tokenFile, "utf8")).trim()).toEqual(token);
    let calls = 0;
    mock.setHandler(async ({ request, onEvent }) => {
      if (++calls === 1) {
        cp.requestDecision(request.taskId, request.runId, {
          title: "Pick one",
          contextMd: "Private context",
          options: [{ id: "one", label: "First", description: "" }],
          allowFreeform: false,
        });
      } else {
        await onEvent({ kind: "delta", channel: "thought", text: "Private reasoning" });
        await onEvent({ kind: "delta", channel: "assistant", text: `Answer ${calls}` });
      }
      await onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const child = spawn(
      process.execPath,
      [...args, "serve", "--token-file", tokenFile, "--channel", "mock"],
      { env: { ...process.env, [`${BRAND.envPrefix}AUTH_TOKEN`]: "" } },
    );
    const closed = once(child, "close");
    try {
      let text = "",
        log = "";
      child.stdout.on("data", (data) => {
        text += data;
      });
      child.stderr.on("data", (data) => {
        log += data;
      });
      const waitFor = async (value: string) =>
        vi.waitFor(() => expect(text, log).toContain(value), { timeout: 9000 });
      child.stdin.write("Start a task\n");
      await waitFor("/answer ");
      const code = text.match(/\/answer ([\da-f]{16})/)?.[1];
      expect(code).toBeTruthy();
      child.stdin.write(`/answer ${code} 1\n`);
      await waitFor("Answer 2");
      child.stdin.write("Please continue\n");
      await waitFor("Answer 3");
      expect(text.match(/^Answer \d+$/gm)).toEqual(["Answer 2", "Answer 3"]);
      expect(text).not.toMatch(/#1|Started ·|· completed|Start a task|Please continue/);
      expect(text).not.toContain("Private reasoning");
      expect(text + log).not.toContain(token);
      expect(mock.traces.at(-1)?.resumed).toBe(true);
      expect(cp.listTasks()).toHaveLength(1);
      expect(calls).toBe(3);
      await admin("revoke", "local-test");
      await vi.waitFor(() => expect(log).toContain("401"), { timeout: 6000 });
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
    }
  } finally {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
