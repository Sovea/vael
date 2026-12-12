import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  AcpRegistryManager,
  currentAcpPlatformKey,
  LocalInProcessNode,
  MockProviderAdapter,
} from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe("Vael M2a Provider Config, Binary Installer & Same-Origin Web UI", () => {
  let tmpRoot: string;
  let dataDir: string;
  let fixtureServer: Server;
  let fixtureUrl: string;
  let archiveBytes: Buffer;
  let archiveSha256: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m2a-"));
    dataDir = path.join(tmpRoot, "vael-data");

    // Build a real .tar.gz containing a mock executable binary
    const pkgSrc = path.join(tmpRoot, "bin-src");
    await mkdir(pkgSrc, { recursive: true });
    await writeFile(path.join(pkgSrc, "fake-acp-bin"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const archivePath = path.join(tmpRoot, "fake-acp.tar.gz");
    await execFileAsync("tar", ["-czf", archivePath, "-C", pkgSrc, "fake-acp-bin"]);
    archiveBytes = await readFile(archivePath);
    archiveSha256 = crypto.createHash("sha256").update(archiveBytes).digest("hex");

    const platKey = currentAcpPlatformKey();

    fixtureServer = createServer((req, res) => {
      if (req.url === "/registry.json") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            version: "1.0.0",
            agents: [
              {
                id: "fake-binary-acp",
                name: "Fake Binary ACP",
                version: "1.2.3",
                description: "Test binary agent",
                distribution: {
                  binary: {
                    [platKey]: {
                      archive: `${fixtureUrl}/fake-acp.tar.gz`,
                      cmd: "./fake-acp-bin",
                      sha256: archiveSha256,
                    },
                  },
                },
              },
              {
                id: "tampered-acp",
                name: "Tampered ACP",
                version: "0.0.1",
                distribution: {
                  binary: {
                    [platKey]: {
                      archive: `${fixtureUrl}/fake-acp.tar.gz`,
                      cmd: "./fake-acp-bin",
                      sha256: "0".repeat(64),
                    },
                  },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/fake-acp.tar.gz") {
        res.setHeader("Content-Type", "application/gzip");
        res.end(archiveBytes);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      fixtureServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = fixtureServer.address() as AddressInfo;
    fixtureUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("downloads, verifies sha256, extracts ACP binary, and rejects tampered checksums", async () => {
    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: `${fixtureUrl}/registry.json`,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    try {
      // Before install: fake-binary-acp is listed as not installed
      const before = await cp.listAgents({ refreshRegistry: true });
      const fakeBefore = before.find((a) => a.id === "fake-binary-acp");
      expect(fakeBefore?.installed).toBe(false);

      // Tampered checksum MUST be rejected
      await expect(cp.installAgent("tampered-acp")).rejects.toThrow(/SHA-256 mismatch/);

      // Valid checksum installs cleanly
      const installed = await cp.installAgent("fake-binary-acp");
      expect(installed.sha256Verified).toBe(true);
      expect(await exists(installed.binaryPath)).toBe(true);

      // Catalog now marks it ready with installPath
      const after = await cp.listAgents();
      const fakeAfter = after.find((a) => a.id === "fake-binary-acp");
      expect(fakeAfter?.installed).toBe(true);
      expect(fakeAfter?.installPath).toBe(installed.binaryPath);
    } finally {
      cp.stop();
    }
  });

  it("persists global settings & per-node agent secrets without leaking values to API or .env.task", async () => {
    const mockAdapter = new MockProviderAdapter();
    let observedHostEnv: Record<string, string> = {};
    mockAdapter.setHandler(async (ctx) => {
      observedHostEnv = ctx.request.hostEnv;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: `${fixtureUrl}/registry.json`,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    try {
      const updated = cp.updateSettings({
        defaultLeadAgentId: "mock",
        defaultLeadModel: "claude-opus-4-6",
      });
      expect(updated.defaultLeadModel).toBe("claude-opus-4-6");

      cp.configureAgent("mock", {
        defaultModel: "claude-opus-4-6",
        envVars: { ANTHROPIC_API_KEY: "sk-ant-super-secret" },
      });

      // Catalog exposes ONLY envKeys, never the secret value!
      const agents = await cp.listAgents();
      const mockEntry = agents.find((a) => a.id === "mock");
      expect(mockEntry?.envKeys).toEqual(["ANTHROPIC_API_KEY"]);
      expect(JSON.stringify(mockEntry)).not.toContain("sk-ant-super-secret");

      // Starting a run passes hostEnv to adapter, while .env.task stays free of secrets!
      const task = await cp.createTask({
        title: "Secret boundary check",
        specMd: "",
        autoStart: true,
      });
      await cp.waitForRun(task.runs[0]?.id ?? "");

      expect(observedHostEnv.ANTHROPIC_API_KEY).toBe("sk-ant-super-secret");
      const envTaskFile = await readFile(path.join(dataDir, "tasks", task.id, ".env.task"), "utf8");
      expect(envTaskFile).not.toContain("sk-ant-super-secret");
      expect(envTaskFile).not.toContain("ANTHROPIC_API_KEY");

      // Probe mock agent works cleanly
      const probe = await cp.probeAgent("mock");
      expect(probe.status).toBe("ready");
      expect(probe.protocolVersion).toBe("mock-v2");
    } finally {
      cp.stop();
    }
  });

  it("serves same-origin built Web UI from vaeld alongside /api/*", async () => {
    const fakeWebDist = path.join(tmpRoot, "web-dist");
    await mkdir(path.join(fakeWebDist, "assets"), { recursive: true });
    await writeFile(path.join(fakeWebDist, "index.html"), "<!doctype html><title>Vael UI</title>");
    await writeFile(path.join(fakeWebDist, "assets", "app.js"), "console.log('vael');");

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: `${fixtureUrl}/registry.json`,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: fakeWebDist,
    });
    const bound = await server.start();

    try {
      const rootRes = await fetch(`${bound.url}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("content-type")).toContain("text/html");
      expect(await rootRes.text()).toContain("Vael UI");

      const assetRes = await fetch(`${bound.url}/assets/app.js`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toContain("application/javascript");

      const settingsRes = await fetch(`${bound.url}/api/settings`);
      expect(settingsRes.status).toBe(200);
    } finally {
      await server.stop();
    }
  });

  it("falls back to ACP v1 initialize when an agent rejects protocolVersion v2 with -32602 Invalid params", async () => {
    const fakeAgentScript = path.join(tmpRoot, "strict-v1-agent.mjs");
    await writeFile(
      fakeAgentScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    if (req.params?.protocolVersion !== 1) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32602, message: "Invalid params", data: "initialize.protocolVersion must be a valid ACP protocol version" }
      }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "strict-v1-codex", version: "2.14.0" },
        authMethods: [{ id: "api-key", name: "API Key" }]
      }
    }) + "\\n");
  } else if (req.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "sess_v1_ok",
        models: { availableModels: [{ modelId: "gpt-5.3-codex", name: "GPT 5.3 Codex" }] }
      }
    }) + "\\n");
  }
});
`,
      "utf8",
    );

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: `${fixtureUrl}/registry.json`,
    });
    const probe = await localNode.probeAgent("strict-v1-agent", {
      commandOverride: process.execPath,
      argsOverride: [fakeAgentScript],
    });

    expect(probe.status).toBe("ready");
    expect(probe.protocolVersion).toBe("1");
    expect(probe.agentName).toBe("strict-v1-codex");
    expect(probe.models).toContain("gpt-5.3-codex");
    expect(probe.authMethods.map((m) => m.id)).toEqual(["api-key"]);
  });

  it("keeps an existing installed binary agent usable when upstream ACP Registry bumps its version", async () => {
    const legacyDir = path.join(dataDir, "agents", "bin", "fake-binary-acp", "1.0.0");
    await mkdir(legacyDir, { recursive: true });
    const legacyBin = path.join(legacyDir, "fake-acp-bin");
    await writeFile(legacyBin, "#!/bin/sh\necho legacy\n", { mode: 0o755 });

    const registry = new AcpRegistryManager(dataDir, {
      registryUrl: `${fixtureUrl}/registry.json`,
    });

    // Registry advertises 1.2.3, while only 1.0.0 exists on disk
    const catalog = await registry.listCatalog({ refresh: true });
    const entry = catalog.find((a) => a.id === "fake-binary-acp");
    expect(entry?.version).toBe("1.2.3");
    expect(entry?.installed).toBe(true);
    expect(entry?.installPath).toBe(legacyBin);

    const launch = await registry.resolveLaunchSpec("fake-binary-acp");
    expect(launch.command).toBe(legacyBin);
  });
});
