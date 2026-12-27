import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AcpRegistryDocument,
  AcpRegistryManager,
  currentAcpPlatformKey,
  purgeNpxCacheForPackage,
  resolveNpxCacheRoots,
} from "../src/providers/acp/registry.js";
import {
  buildAcpChildEnv,
  extractLoopbackRedirectTarget,
  extractSessionCapabilities,
} from "../src/providers/acp/runner.js";

const execFileAsync = promisify(execFile);

describe("ACP Registry Manager (offline fixtures)", () => {
  let tmpRoot: string;
  let dataDir: string;
  let agentsDir: string;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-acp-"));
    dataDir = path.join(tmpRoot, "data");
    agentsDir = path.join(dataDir, "agents");
    await mkdir(agentsDir, { recursive: true });
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function writeDiskRegistryCache(doc: AcpRegistryDocument, fetchedAt = Date.now()) {
    await writeFile(
      path.join(agentsDir, "registry.json"),
      JSON.stringify({ fetchedAt, doc }, null, 2),
      "utf8",
    );
  }

  it("currentAcpPlatformKey matches current Node platform and arch", () => {
    const key = currentAcpPlatformKey();
    const expectedOs =
      process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
    const expectedArch = process.arch === "arm64" ? "aarch64" : "x86_64";
    expect(key).toBe(`${expectedOs}-${expectedArch}`);
  });

  it("reads fresh disk cache without hitting fetch, falls back to stale cache on fetch error, and returns empty list when uncached", async () => {
    const fixture: AcpRegistryDocument = {
      version: "1",
      agents: [
        {
          id: "demo-npx",
          name: "Demo NPX",
          version: "1.0.0",
          distribution: { npx: { package: "@demo/acp@1.0.0", args: ["--stdio"] } },
        },
      ],
    };

    // 1. Fresh cache -> zero network calls
    const fetchSpy = vi.fn(() => Promise.reject(new Error("network disabled")));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await writeDiskRegistryCache(fixture, Date.now());
    const mgr = new AcpRegistryManager(dataDir, {
      registryUrl: "https://offline.invalid/registry.json",
      cacheTtlMs: 60_000,
    });

    const first = await mgr.getRegistry();
    expect(first.agents.map((a) => a.id)).toEqual(["demo-npx"]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Subsequent call hits memory cache without touching fetch
    const second = await mgr.getRegistry();
    expect(second.agents.map((a) => a.id)).toEqual(["demo-npx"]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Stale cache + fetch failure -> falls back to stale disk cache
    await writeDiskRegistryCache(fixture, Date.now() - 120_000);
    const mgrStale = new AcpRegistryManager(dataDir, {
      registryUrl: "https://offline.invalid/registry.json",
      cacheTtlMs: 10_000,
    });
    const staleRes = await mgrStale.getRegistry();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(staleRes.agents.map((a) => a.id)).toEqual(["demo-npx"]);

    // 3. No cache + fetch failure -> empty agents array
    const emptyDataDir = path.join(tmpRoot, "empty-data");
    const mgrEmpty = new AcpRegistryManager(emptyDataDir, {
      registryUrl: "https://offline.invalid/registry.json",
    });
    expect(await mgrEmpty.getRegistry()).toEqual({ agents: [] });
  });

  it("lists catalog with builtin mock toggle, custom.json override, malformed custom.json resilience, and highest-semver binary detection", async () => {
    const platKey = currentAcpPlatformKey();
    const fixture: AcpRegistryDocument = {
      agents: [
        {
          id: "bin-agent",
          name: "Binary Agent",
          version: "2.0.0",
          description: "Native binary agent",
          distribution: {
            binary: {
              [platKey]: {
                archive: "https://offline.invalid/bin.tar.gz",
                cmd: "./bin-agent",
                args: ["--acp"],
              },
            },
          },
        },
        {
          id: "overridden",
          name: "Upstream Name",
          version: "1.0.0",
          distribution: { npx: { package: "upstream-pkg" } },
        },
        {
          id: "uvx-agent",
          name: "UVX Agent",
          version: "0.5.0",
          distribution: { uvx: { package: "uvx-acp", args: ["--serve"] } },
        },
      ],
    };
    await writeDiskRegistryCache(fixture);

    // Pre-install two older versions (1.2.0 and 1.10.0) of bin-agent to verify semver fallback picks 1.10.0
    for (const ver of ["1.2.0", "1.10.0"]) {
      const dir = path.join(agentsDir, "bin", "bin-agent", ver);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "bin-agent"), "#!/bin/sh\n", "utf8");
    }

    // Override 'overridden' via custom.json
    await writeFile(
      path.join(agentsDir, "custom.json"),
      JSON.stringify({
        agents: [
          {
            id: "overridden",
            name: "Custom Override",
            version: "9.9.9",
            distribution: {
              command: { cmd: "/usr/local/bin/my-agent", args: ["--custom"], env: { FOO: "bar" } },
            },
          },
        ],
      }),
      "utf8",
    );

    globalThis.fetch = vi.fn(() =>
      Promise.reject(new Error("no network")),
    ) as unknown as typeof fetch;

    const mgr = new AcpRegistryManager(dataDir, { enableMockAgent: true });
    const catalog = await mgr.listCatalog();

    expect(catalog.find((c) => c.id === "mock")).toMatchObject({
      source: "builtin",
      installed: true,
    });
    expect(catalog.find((c) => c.id === "overridden")).toMatchObject({
      name: "Custom Override",
      source: "custom",
      installed: true,
      installPath: "/usr/local/bin/my-agent",
    });
    expect(catalog.find((c) => c.id === "uvx-agent")).toMatchObject({
      source: "acp_registry",
      installed: true,
    });
    expect(catalog.find((c) => c.id === "bin-agent")).toMatchObject({
      installed: true,
      installPath: path.resolve(agentsDir, "bin", "bin-agent", "1.10.0", "bin-agent"),
    });

    // Malformed custom.json does not break catalog loading
    await writeFile(path.join(agentsDir, "custom.json"), "{not-json", "utf8");
    const mgrNoMock = new AcpRegistryManager(dataDir, { enableMockAgent: false });
    const catalogNoMock = await mgrNoMock.listCatalog();
    expect(catalogNoMock.find((c) => c.id === "mock")).toBeUndefined();
    expect(catalogNoMock.find((c) => c.id === "overridden")?.source).toBe("acp_registry");
  });

  // Regression: a release must outrank its own prereleases (SemVer precedence).
  it("prefers stable release over prerelease of the same version during binary fallback", async () => {
    const platKey = currentAcpPlatformKey();
    await writeDiskRegistryCache({
      agents: [
        {
          id: "semver-agent",
          name: "Semver Agent",
          version: "2.0.0",
          distribution: {
            binary: {
              [platKey]: {
                archive: "https://offline.invalid/semver.tar.gz",
                cmd: "./semver-agent",
              },
            },
          },
        },
      ],
    });

    for (const ver of ["1.2.0", "1.2.0-beta.1"]) {
      const dir = path.join(agentsDir, "bin", "semver-agent", ver);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "semver-agent"), "#!/bin/sh\n", "utf8");
    }

    const mgr = new AcpRegistryManager(dataDir);
    const spec = await mgr.resolveLaunchSpec("semver-agent");
    expect(spec.command).toBe(
      path.resolve(agentsDir, "bin", "semver-agent", "1.2.0", "semver-agent"),
    );
  });

  it("resolveLaunchSpec enforces distribution priority, handles overrides, and surfaces NOT_FOUND / VALIDATION_ERROR", async () => {
    const platKey = currentAcpPlatformKey();
    const fixture: AcpRegistryDocument = {
      agents: [
        {
          id: "multi",
          name: "Multi Dist",
          version: "1.0.0",
          distribution: {
            binary: {
              [platKey]: {
                archive: "https://offline.invalid/multi.tar.gz",
                cmd: "./multi-bin",
                args: ["--bin-flag"],
              },
            },
            npx: { package: "@multi/acp", args: ["--npx-flag"] },
            uvx: { package: "multi-uvx", args: ["--uvx-flag"] },
          },
        },
        {
          id: "uvx-only",
          name: "UVX Only",
          version: "1.0.0",
          distribution: { uvx: { package: "py-acp", args: ["--mode", "acp"] } },
        },
        {
          id: "bin-only",
          name: "Binary Only",
          version: "1.0.0",
          distribution: {
            binary: {
              [platKey]: {
                archive: "https://offline.invalid/bin-only.tar.gz",
                cmd: "./bin-only",
              },
            },
          },
        },
        {
          id: "other-os",
          name: "Other OS",
          version: "1.0.0",
          distribution: {
            binary: {
              "plan9-riscv": {
                archive: "https://offline.invalid/plan9.tar.gz",
                cmd: "./plan9",
              },
            },
          },
        },
        {
          id: "cmd-agent",
          name: "Command Agent",
          version: "1.0.0",
          distribution: {
            command: { cmd: "/opt/agent", args: ["--serve"], env: { AGENT_KEY: "1" } },
            npx: { package: "ignored-when-command-present" },
          },
        },
      ],
    };
    await writeDiskRegistryCache(fixture);

    const mgr = new AcpRegistryManager(dataDir);

    // 1. Explicit commandOverride bypasses registry lookup completely
    expect(
      await mgr.resolveLaunchSpec("does-not-even-exist", {
        commandOverride: "/custom/bin",
        argsOverride: ["--flag"],
      }),
    ).toEqual({
      agentId: "does-not-even-exist",
      command: "/custom/bin",
      args: ["--flag"],
      env: {},
    });

    // 2. Direct command takes precedence over npx
    expect(await mgr.resolveLaunchSpec("cmd-agent")).toEqual({
      agentId: "cmd-agent",
      command: "/opt/agent",
      args: ["--serve"],
      env: { AGENT_KEY: "1" },
    });

    // 3. When binary is not yet installed, falls back to npx
    expect(await mgr.resolveLaunchSpec("multi")).toEqual({
      agentId: "multi",
      command: "npx",
      args: ["-y", "@multi/acp", "--npx-flag"],
      env: {},
    });

    // 4. Once binary is installed on disk, binary takes precedence over npx
    const binDir = path.join(agentsDir, "bin", "multi", "1.0.0");
    await mkdir(binDir, { recursive: true });
    const binPath = path.join(binDir, "multi-bin");
    await writeFile(binPath, "#!/bin/sh\n", "utf8");
    expect(await mgr.resolveLaunchSpec("multi")).toEqual({
      agentId: "multi",
      command: path.resolve(binPath),
      args: ["--bin-flag"],
      env: {},
    });
    // argsOverride overrides binary args
    expect(await mgr.resolveLaunchSpec("multi", { argsOverride: ["--override"] })).toEqual({
      agentId: "multi",
      command: path.resolve(binPath),
      args: ["--override"],
      env: {},
    });

    // 5. uvx distribution
    expect(await mgr.resolveLaunchSpec("uvx-only")).toEqual({
      agentId: "uvx-only",
      command: "uvx",
      args: ["py-acp", "--mode", "acp"],
      env: {},
    });

    // 6. Binary-only agent not yet installed -> NOT_FOUND with reason: "not_installed"
    await expect(mgr.resolveLaunchSpec("bin-only")).rejects.toMatchObject({
      code: "NOT_FOUND",
      details: expect.objectContaining({ reason: "not_installed" }),
    });

    // 7. Unknown agent -> NOT_FOUND
    await expect(mgr.resolveLaunchSpec("unknown-agent")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // 8. Unsupported platform -> VALIDATION_ERROR
    await expect(mgr.resolveLaunchSpec("other-os")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("installBinaryAgent verifies SHA-256, extracts tar.gz, sets executable mode, and rejects checksum mismatches", async () => {
    const platKey = currentAcpPlatformKey();

    // Build a real .tar.gz archive locally in tmpRoot (no network)
    const stageDir = path.join(tmpRoot, "tar-stage");
    await mkdir(stageDir, { recursive: true });
    await writeFile(path.join(stageDir, "fake-acp"), "#!/bin/sh\necho ok\n", "utf8");
    const archivePath = path.join(tmpRoot, "fake-acp.tar.gz");
    await execFileAsync("tar", ["-czf", archivePath, "-C", stageDir, "fake-acp"]);
    const archiveBuf = await readFile(archivePath);
    const validSha256 = crypto.createHash("sha256").update(archiveBuf).digest("hex");

    const registryUrl = "https://offline.invalid/registry.json";
    const archiveUrl = "https://offline.invalid/fake-acp.tar.gz";

    const buildRegistryDoc = (sha256: string): AcpRegistryDocument => ({
      agents: [
        {
          id: "fake-bin",
          name: "Fake Bin",
          version: "1.2.3",
          distribution: {
            binary: {
              [platKey]: {
                archive: archiveUrl,
                cmd: "./fake-acp",
                sha256,
              },
            },
          },
        },
      ],
    });

    // 1. Checksum mismatch rejected with VALIDATION_ERROR
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === registryUrl) {
        return new Response(JSON.stringify(buildRegistryDoc("0".repeat(64))), { status: 200 });
      }
      return new Response(new Uint8Array(archiveBuf), {
        status: 200,
        headers: { "content-length": String(archiveBuf.byteLength) },
      });
    }) as unknown as typeof fetch;

    const mgr = new AcpRegistryManager(dataDir, { registryUrl });
    await expect(mgr.installBinaryAgent("fake-bin")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });

    // 2. Valid SHA-256 succeeds, extracts binary, sets 0o755, emits progress stages
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === registryUrl) {
        return new Response(JSON.stringify(buildRegistryDoc(validSha256)), { status: 200 });
      }
      return new Response(new Uint8Array(archiveBuf), {
        status: 200,
        headers: { "content-length": String(archiveBuf.byteLength) },
      });
    }) as unknown as typeof fetch;

    const stages: string[] = [];
    const result = await mgr.installBinaryAgent("fake-bin", (p) => {
      stages.push(p.stage);
    });

    expect(result.agentId).toBe("fake-bin");
    expect(result.version).toBe("1.2.3");
    expect(result.platform).toBe(platKey);
    expect(result.sha256Verified).toBe(true);
    expect(stages).toEqual(expect.arrayContaining(["downloading", "verifying", "extracting"]));

    const st = await stat(result.binaryPath);
    if (process.platform !== "win32") {
      expect((st.mode & 0o111) !== 0).toBe(true);
    }
    expect(await readFile(result.binaryPath, "utf8")).toContain("echo ok");
  });

  it("installBinaryAgent installs raw executable binaries (Windows PE MZ) directly without invoking tar and extracts .tar.bz2 archives", async () => {
    const platKey = currentAcpPlatformKey();

    // 1. Raw executable binary (simulating antigravity-acp cli_windows_x64.exe with MZ header)
    const rawPeBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00]);
    const rawPeSha256 = crypto.createHash("sha256").update(rawPeBytes).digest("hex");

    // 2. Real .tar.bz2 archive (simulating goose)
    const bz2SrcDir = path.join(tmpRoot, "bz2-src");
    await mkdir(bz2SrcDir, { recursive: true });
    await writeFile(path.join(bz2SrcDir, "goose"), "#!/bin/sh\necho goose-ok\n", "utf8");
    const bz2ArchivePath = path.join(tmpRoot, "goose.tar.bz2");
    await execFileAsync("tar", ["-cjf", bz2ArchivePath, "-C", bz2SrcDir, "goose"]);
    const bz2Bytes = await readFile(bz2ArchivePath);
    const bz2Sha256 = crypto.createHash("sha256").update(bz2Bytes).digest("hex");

    const registryDoc: AcpRegistryDocument = {
      agents: [
        {
          id: "antigravity-acp",
          name: "Antigravity ACP",
          version: "1.6.2",
          distribution: {
            binary: {
              [platKey]: {
                archive: "https://offline.invalid/antigravity/cli_windows_x64.exe",
                cmd: "./cli_windows_x64.exe",
                sha256: rawPeSha256,
              },
            },
          },
        },
        {
          id: "goose",
          name: "Goose",
          version: "1.64.0",
          distribution: {
            binary: {
              [platKey]: {
                archive: "https://offline.invalid/goose/goose-release.tar.bz2",
                cmd: "./goose",
                sha256: bz2Sha256,
              },
            },
          },
        },
      ],
    };

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("registry.json")) {
        return new Response(JSON.stringify(registryDoc), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("cli_windows_x64.exe")) {
        return new Response(rawPeBytes, { status: 200 });
      }
      if (url.endsWith("goose-release.tar.bz2")) {
        return new Response(bz2Bytes, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const mgr = new AcpRegistryManager(dataDir, {
      registryUrl: "https://offline.invalid/registry.json",
    });

    // Raw PE binary installs directly without tar/unzip and preserves exact bytes
    const rawRes = await mgr.installBinaryAgent("antigravity-acp");
    expect(rawRes.sha256Verified).toBe(true);
    expect(rawRes.binaryPath).toBe(
      path.resolve(agentsDir, "bin", "antigravity-acp", "1.6.2", "cli_windows_x64.exe"),
    );
    expect(await readFile(rawRes.binaryPath)).toEqual(rawPeBytes);

    // .tar.bz2 archive extracts cleanly using tar -xjf
    const bz2Res = await mgr.installBinaryAgent("goose");
    expect(bz2Res.sha256Verified).toBe(true);
    expect(bz2Res.binaryPath).toBe(path.resolve(agentsDir, "bin", "goose", "1.64.0", "goose"));
    expect(await readFile(bz2Res.binaryPath, "utf8")).toContain("goose-ok");
  });

  it("installBinaryAgent allows slow healthy streams past stallTimeoutMs, aborts true stalls with countdown, and supports cancellation", async () => {
    const platKey = currentAcpPlatformKey();

    const stageDir = path.join(tmpRoot, "tar-stall-stage");
    await mkdir(stageDir, { recursive: true });
    await writeFile(path.join(stageDir, "slow-acp"), "#!/bin/sh\necho slow-ok\n", "utf8");
    const archivePath = path.join(tmpRoot, "slow-acp.tar.gz");
    await execFileAsync("tar", ["-czf", archivePath, "-C", stageDir, "slow-acp"]);
    const archiveBuf = await readFile(archivePath);
    const validSha256 = crypto.createHash("sha256").update(archiveBuf).digest("hex");

    const registryUrl = "https://offline.invalid/stall-registry.json";
    const archiveUrl = "https://offline.invalid/slow-acp.tar.gz";
    const registryDoc: AcpRegistryDocument = {
      agents: [
        {
          id: "slow-bin",
          name: "Slow Bin",
          version: "2.0.0",
          distribution: {
            binary: {
              [platKey]: {
                archive: archiveUrl,
                cmd: "./slow-acp",
                sha256: validSha256,
              },
            },
          },
        },
      ],
    };

    const mgr = new AcpRegistryManager(dataDir, {
      registryUrl,
      downloadTimeouts: {
        connectTimeoutMs: 500,
        stallGraceMs: 60,
        stallTimeoutMs: 180,
        stallCheckIntervalMs: 25,
      },
    });

    // 1. Slow steady download whose total duration (~320ms) exceeds stallTimeoutMs (180ms) MUST succeed
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === registryUrl) {
        return new Response(JSON.stringify(registryDoc), { status: 200 });
      }
      const chunkCount = 8;
      const chunkSize = Math.ceil(archiveBuf.byteLength / chunkCount);
      let idx = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (idx >= chunkCount) {
            controller.close();
            return;
          }
          await new Promise((r) => setTimeout(r, 40));
          const start = idx * chunkSize;
          const end = Math.min(archiveBuf.byteLength, start + chunkSize);
          idx += 1;
          controller.enqueue(new Uint8Array(archiveBuf.subarray(start, end)));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(archiveBuf.byteLength) },
      });
    }) as unknown as typeof fetch;

    const slowRes = await mgr.installBinaryAgent("slow-bin");
    expect(slowRes.sha256Verified).toBe(true);
    expect(await readFile(slowRes.binaryPath, "utf8")).toContain("slow-ok");

    // 2. Truly stalled stream emits stalled=true with stallDeadlineAt and aborts with stall_timeout
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === registryUrl) {
        return new Response(JSON.stringify(registryDoc), { status: 200 });
      }
      let sentFirst = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          }
          // Stall indefinitely after first chunk
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(archiveBuf.byteLength) },
      });
    }) as unknown as typeof fetch;

    const stallUpdates: Array<{ stalled?: boolean; stallDeadlineAt?: number | null }> = [];
    await expect(
      mgr.installBinaryAgent("slow-bin", (p) => {
        if (p.stalled) {
          stallUpdates.push({ stalled: p.stalled, stallDeadlineAt: p.stallDeadlineAt });
        }
      }),
    ).rejects.toMatchObject({
      details: expect.objectContaining({ reason: "stall_timeout" }),
    });
    expect(stallUpdates.length).toBeGreaterThan(0);
    expect(stallUpdates[0]?.stallDeadlineAt).toBeGreaterThan(0);

    // 3. Cancellation via AbortSignal aborts immediately with reason=cancelled
    const ac = new AbortController();
    const cancelPromise = mgr.installBinaryAgent("slow-bin", undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await expect(cancelPromise).rejects.toMatchObject({
      details: expect.objectContaining({ reason: "cancelled" }),
    });
  });

  it("pre-installs npx-distributed agents into managed npm prefix with proxy forwarding, progress streaming, direct node launch, and abort cleanup", async () => {
    const fixture: AcpRegistryDocument = {
      agents: [
        {
          id: "qoder",
          name: "Qoder CLI",
          version: "1.2.3",
          distribution: {
            npx: { package: "@qoder-ai/qodercli@1.2.3", args: ["--acp"] },
          },
        },
      ],
    };
    await writeDiskRegistryCache(fixture);

    let observedProxyEnv: string | undefined;
    let observedNoProxy: string | undefined;
    const progressStages: string[] = [];
    const progressDetails: string[] = [];

    const mgr = new AcpRegistryManager(dataDir, {
      registryUrl: "http://127.0.0.1:1/unreachable",
      npmInstallRunner: async ({ installDir, env, onLogLine }) => {
        observedProxyEnv = env.HTTPS_PROXY;
        observedNoProxy = env.NO_PROXY;
        onLogLine?.("npm http fetch GET 200 https://registry.npmjs.org/@qoder-ai/qodercli");
        const pkgDir = path.join(installDir, "node_modules", "@qoder-ai", "qodercli");
        await mkdir(path.join(pkgDir, "bin"), { recursive: true });
        await writeFile(
          path.join(pkgDir, "package.json"),
          JSON.stringify({
            name: "@qoder-ai/qodercli",
            version: "1.2.3",
            bin: { qodercli: "./bin/qodercli.mjs" },
          }),
          "utf8",
        );
        await writeFile(path.join(pkgDir, "bin", "qodercli.mjs"), "#!/usr/bin/env node\n", "utf8");
      },
    });

    // Before install: catalog reports installed=false and resolveLaunchSpec falls back to npx
    const beforeCatalog = await mgr.listCatalog();
    expect(beforeCatalog.find((a) => a.id === "qoder")).toMatchObject({
      installed: false,
      installPath: null,
    });
    expect(await mgr.resolveLaunchSpec("qoder")).toEqual({
      agentId: "qoder",
      command: "npx",
      args: ["-y", "@qoder-ai/qodercli@1.2.3", "--acp"],
      env: {},
    });

    // Install with custom proxy -> verifies proxy env forwarding & progress streaming
    const result = await mgr.installBinaryAgent(
      "qoder",
      (p) => {
        progressStages.push(p.stage);
        if (p.detail) progressDetails.push(p.detail);
      },
      {
        proxy: { mode: "custom", url: "http://127.0.0.1:7890", noProxy: "internal.local" },
      },
    );

    const expectedEntry = path.resolve(
      agentsDir,
      "npm",
      "qoder",
      "1.2.3",
      "node_modules",
      "@qoder-ai",
      "qodercli",
      "bin",
      "qodercli.mjs",
    );
    expect(observedProxyEnv).toBe("http://127.0.0.1:7890");
    expect(observedNoProxy).toContain("internal.local");
    expect(progressStages).toContain("downloading");
    expect(progressStages).toContain("verifying");
    expect(progressStages).toContain("completed");
    expect(progressDetails.some((d) => d.includes("npm http fetch GET 200"))).toBe(true);
    expect(result.binaryPath).toBe(expectedEntry);

    // After install: catalog reports installed=true and resolveLaunchSpec launches node directly (no npx)
    const afterCatalog = await mgr.listCatalog();
    expect(afterCatalog.find((a) => a.id === "qoder")).toMatchObject({
      installed: true,
      installPath: expectedEntry,
    });
    expect(await mgr.resolveLaunchSpec("qoder")).toEqual({
      agentId: "qoder",
      command: process.execPath,
      args: [expectedEntry, "--acp"],
      env: {},
    });

    // Cancellation during npm install removes partial installDir cleanly
    const ac = new AbortController();
    const mgrCancel = new AcpRegistryManager(dataDir, {
      registryUrl: "http://127.0.0.1:1/unreachable",
      npmInstallRunner: async ({ installDir, signal }) => {
        await writeFile(path.join(installDir, "partial.tmp"), "incomplete", "utf8");
        ac.abort();
        if (signal?.aborted) {
          throw new Error("aborted");
        }
      },
    });
    await expect(
      mgrCancel.installBinaryAgent("qoder", undefined, { signal: ac.signal }),
    ).rejects.toMatchObject({
      details: expect.objectContaining({ reason: "cancelled" }),
    });
    // Partial directory was cleaned up so catalog reflects not installed
    expect((await mgrCancel.listCatalog()).find((a) => a.id === "qoder")?.installed).toBe(false);
  });

  it("resolves and purges cross-platform _npx cache directories (POSIX, Windows LOCALAPPDATA, and npm_config_cache)", async () => {
    expect(
      resolveNpxCacheRoots({
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: {
          LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
          npm_config_cache: "D:\\npm-cache",
        },
      }),
    ).toEqual([
      "D:\\npm-cache\\_npx",
      "C:\\Users\\alice\\AppData\\Local\\npm-cache\\_npx",
      "C:\\Users\\alice\\.npm\\_npx",
    ]);

    expect(
      resolveNpxCacheRoots({
        platform: "linux",
        homeDir: "/home/alice",
        env: {},
      }),
    ).toEqual(["/home/alice/.npm/_npx"]);

    // Verify purgeNpxCacheForPackage removes only the matching package entry under npm_config_cache
    const fakeCache = path.join(tmpRoot, "custom-npm-cache");
    const targetDir = path.join(fakeCache, "_npx", "hash-qoder");
    const otherDir = path.join(fakeCache, "_npx", "hash-other");
    await mkdir(targetDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    await writeFile(
      path.join(targetDir, "package.json"),
      JSON.stringify({ dependencies: { "@qoder-ai/qodercli": "1.2.3" } }),
      "utf8",
    );
    await writeFile(
      path.join(otherDir, "package.json"),
      JSON.stringify({ dependencies: { "@other/tool": "1.0.0" } }),
      "utf8",
    );

    await purgeNpxCacheForPackage("@qoder-ai/qodercli@1.2.3", {
      env: { npm_config_cache: fakeCache },
      homeDir: path.join(tmpRoot, "empty-home"),
    });

    await expect(stat(targetDir)).rejects.toThrow();
    expect((await stat(otherDir)).isDirectory()).toBe(true);
  });
});

describe("ACP runner pure helpers", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeysToRestore = [
    "CLAUDECODE",
    "CODEX_THREAD_ID",
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_APP_DATA_DIR",
    "T3CODE_HOME",
    "T3CODE_THREAD_ID",
    "GEMINI_HOME",
    "VAEL_USER_CUSTOM_VAR",
    "VAEL_DINGTALK_CLIENT_SECRET",
    "VAEL_FEISHU_APP_SECRET",
  ];

  beforeEach(() => {
    for (const k of envKeysToRestore) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of envKeysToRestore) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
  });

  it("buildAcpChildEnv strips nested harness vars and harness-redirected GEMINI_HOME while preserving user env & overrides", () => {
    process.env.CLAUDECODE = "1";
    process.env.CODEX_THREAD_ID = "thread_x";
    process.env.ANTIGRAVITY_AGENT = "1";
    process.env.T3CODE_THREAD_ID = "t3_1";
    process.env.ANTIGRAVITY_APP_DATA_DIR = "/tmp/fake-gemini/antigravity";
    process.env.GEMINI_HOME = "/tmp/fake-gemini";
    process.env.VAEL_USER_CUSTOM_VAR = "keep-me";
    process.env.VAEL_DINGTALK_CLIENT_SECRET = "gateway-only";
    process.env.VAEL_FEISHU_APP_SECRET = "gateway-only";

    const env = buildAcpChildEnv(
      { LAYER_ONE: "a", VAEL_USER_CUSTOM_VAR: "overridden" },
      { LAYER_TWO: "b" },
    );
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CODEX_THREAD_ID).toBeUndefined();
    expect(env.ANTIGRAVITY_AGENT).toBeUndefined();
    expect(env.T3CODE_THREAD_ID).toBeUndefined();
    expect(env.GEMINI_HOME).toBeUndefined();
    expect(env.VAEL_USER_CUSTOM_VAR).toBe("overridden");
    expect(env.VAEL_DINGTALK_CLIENT_SECRET).toBeUndefined();
    expect(env.VAEL_FEISHU_APP_SECRET).toBeUndefined();
    expect(env.LAYER_ONE).toBe("a");
    expect(env.LAYER_TWO).toBe("b");

    // User's own GEMINI_HOME (not matching ANTIGRAVITY_APP_DATA_DIR or T3CODE_HOME) must be kept
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.GEMINI_HOME = "/home/user/.my-gemini";
    const userEnv = buildAcpChildEnv();
    expect(userEnv.GEMINI_HOME).toBe("/home/user/.my-gemini");

    // GEMINI_HOME under T3CODE_HOME must be stripped
    process.env.T3CODE_HOME = "/home/user/.t3";
    process.env.GEMINI_HOME = "/home/user/.t3/userdata/gemini";
    const t3Env = buildAcpChildEnv();
    expect(t3Env.GEMINI_HOME).toBeUndefined();
  });

  it("extractLoopbackRedirectTarget extracts valid loopback callbacks and rejects remote or malformed URLs", () => {
    expect(
      extractLoopbackRedirectTarget(
        "https://auth.example.com/oauth?redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback",
      ),
    ).toEqual({
      origin: "http://127.0.0.1:54321",
      host: "127.0.0.1",
      port: 54321,
      pathname: "/callback",
    });

    expect(
      extractLoopbackRedirectTarget(
        "https://auth.example.com/login?callback_url=http%3A%2F%2Flocalhost%3A8080%2Fdone",
      ),
    ).toEqual({
      origin: "http://localhost:8080",
      host: "localhost",
      port: 8080,
      pathname: "/done",
    });

    // Direct loopback URL fallback
    expect(extractLoopbackRedirectTarget("http://127.0.0.1:9999/auth")).toEqual({
      origin: "http://127.0.0.1:9999",
      host: "127.0.0.1",
      port: 9999,
      pathname: "/auth",
    });

    // Rejects remote redirect_uri, https loopback, missing port, and invalid URLs
    expect(
      extractLoopbackRedirectTarget(
        "https://auth.example.com/oauth?redirect_uri=https%3A%2F%2Fevil.example.com%2Fcb",
      ),
    ).toBeNull();
    expect(
      extractLoopbackRedirectTarget(
        "https://auth.example.com/oauth?redirect_uri=https%3A%2F%2F127.0.0.1%3A8443%2Fcb",
      ),
    ).toBeNull();
    expect(
      extractLoopbackRedirectTarget(
        "https://auth.example.com/oauth?redirect_uri=http%3A%2F%2Flocalhost%2Fcb",
      ),
    ).toBeNull();
    expect(extractLoopbackRedirectTarget("not-a-url")).toBeNull();
  });

  it("extractSessionCapabilities parses ACP v2 configOptions and falls back to ACP v1 models/modes without duplication", () => {
    expect(extractSessionCapabilities(null)).toEqual({ models: [], configOptions: [] });

    // ACP v2 grouped + flat configOptions
    const v2 = extractSessionCapabilities({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          currentValue: "claude-4",
          options: [
            {
              name: "Anthropic",
              options: [
                { value: "claude-4", name: "Claude 4", description: "Flagship" },
                { value: "claude-fast", name: "Claude Fast" },
              ],
            },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          options: [{ value: "low" }, { value: "high" }],
        },
      ],
      // v1 models should NOT create a duplicate "model" configOption, though new model IDs merge into models[]
      models: {
        currentModelId: "claude-4",
        availableModels: [
          { modelId: "claude-4", name: "Claude 4" },
          { modelId: "extra-v1", name: "Extra V1" },
        ],
      },
      // v1 modes should be synthesized because no "mode" configOption existed in v2
      modes: {
        currentModeId: "plan",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan", description: "Read-only planning" },
        ],
      },
    });

    expect(v2.models).toEqual(["claude-4", "claude-fast", "extra-v1"]);
    expect(v2.configOptions.map((o) => o.id)).toEqual(["model", "thought_level", "mode"]);
    expect(v2.configOptions[0]?.options[0]).toEqual({
      value: "claude-4",
      name: "Claude 4",
      description: "Flagship",
      group: "Anthropic",
    });
    expect(v2.configOptions[1]?.currentValue).toBe("low");
    expect(v2.configOptions[2]).toMatchObject({
      id: "mode",
      category: "mode",
      currentValue: "plan",
    });
  });
});
