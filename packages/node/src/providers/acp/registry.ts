import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { access, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  type AgentCatalogEntry,
  type AgentInstallResult,
  type AgentSetupProgress,
  VaelError,
} from "@vael/shared";

const execFileAsync = promisify(execFile);

export const OFFICIAL_ACP_REGISTRY_URL =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export interface AcpBinaryPlatformEntry {
  archive: string;
  cmd: string;
  args?: string[];
  sha256?: string;
}

export interface AcpRegistryAgentRecord {
  id: string;
  name: string;
  version: string;
  description?: string;
  icon?: string;
  distribution?: {
    binary?: Record<string, AcpBinaryPlatformEntry>;
    npx?: { package: string; args?: string[] };
    uvx?: { package: string; args?: string[] };
    command?: { cmd: string; args?: string[]; env?: Record<string, string> };
  };
}

export interface AcpRegistryDocument {
  version?: string;
  agents: AcpRegistryAgentRecord[];
}

export interface ResolvedAcpLaunchSpec {
  agentId: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export function currentAcpPlatformKey(): string {
  const osPart =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  const archPart = process.arch === "arm64" ? "aarch64" : "x86_64";
  return `${osPart}-${archPart}`;
}

export class AcpRegistryManager {
  private readonly agentsDir: string;
  private readonly binDir: string;
  private readonly cacheFilePath: string;
  private readonly customFilePath: string;
  private readonly registryUrl: string;
  private readonly cacheTtlMs: number;
  private readonly enableMockAgent: boolean;
  private memoryCache: { fetchedAt: number; doc: AcpRegistryDocument } | null = null;

  constructor(
    dataDir: string,
    options: { registryUrl?: string; cacheTtlMs?: number; enableMockAgent?: boolean } = {},
  ) {
    this.agentsDir = path.join(path.resolve(dataDir), "agents");
    this.binDir = path.join(this.agentsDir, "bin");
    this.cacheFilePath = path.join(this.agentsDir, "registry.json");
    this.customFilePath = path.join(this.agentsDir, "custom.json");
    this.registryUrl = options.registryUrl ?? OFFICIAL_ACP_REGISTRY_URL;
    this.cacheTtlMs = options.cacheTtlMs ?? 6 * 60 * 60 * 1000;
    this.enableMockAgent = Boolean(options.enableMockAgent);
  }

  private async loadCustomAgents(): Promise<AcpRegistryAgentRecord[]> {
    if (!(await fileExists(this.customFilePath))) return [];
    try {
      const raw = await readFile(this.customFilePath, "utf8");
      const parsed = JSON.parse(raw) as { agents?: AcpRegistryAgentRecord[] };
      return Array.isArray(parsed.agents) ? parsed.agents : [];
    } catch {
      return [];
    }
  }

  private getInstalledBinaryPath(
    agentId: string,
    version: string,
    cmdRel: string,
  ): { installDir: string; binaryPath: string } {
    const installDir = path.join(this.binDir, agentId, version);
    const cleaned = cmdRel.replace(/^\.\//, "");
    return { installDir, binaryPath: path.resolve(installDir, cleaned) };
  }

  async getRegistry(options: { refresh?: boolean } = {}): Promise<AcpRegistryDocument> {
    const now = Date.now();
    if (
      !options.refresh &&
      this.memoryCache &&
      now - this.memoryCache.fetchedAt < this.cacheTtlMs
    ) {
      return this.memoryCache.doc;
    }

    if (!options.refresh && (await fileExists(this.cacheFilePath))) {
      try {
        const raw = await readFile(this.cacheFilePath, "utf8");
        const parsed = JSON.parse(raw) as { fetchedAt?: number; doc?: AcpRegistryDocument };
        if (parsed.doc && Array.isArray(parsed.doc.agents)) {
          const age = now - (parsed.fetchedAt ?? 0);
          if (age < this.cacheTtlMs) {
            this.memoryCache = { fetchedAt: parsed.fetchedAt ?? now, doc: parsed.doc };
            return parsed.doc;
          }
        }
      } catch {
        // Fall through to remote fetch
      }
    }

    try {
      const res = await fetch(this.registryUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const doc = (await res.json()) as AcpRegistryDocument;
      if (!Array.isArray(doc.agents)) {
        throw new Error("Invalid ACP registry payload");
      }
      await mkdir(path.dirname(this.cacheFilePath), { recursive: true });
      await writeFile(this.cacheFilePath, JSON.stringify({ fetchedAt: now, doc }, null, 2), "utf8");
      this.memoryCache = { fetchedAt: now, doc };
      return doc;
    } catch {
      if (await fileExists(this.cacheFilePath)) {
        try {
          const raw = await readFile(this.cacheFilePath, "utf8");
          const parsed = JSON.parse(raw) as { doc?: AcpRegistryDocument };
          if (parsed.doc && Array.isArray(parsed.doc.agents)) {
            this.memoryCache = { fetchedAt: now, doc: parsed.doc };
            return parsed.doc;
          }
        } catch {
          // Ignore corrupted cache
        }
      }
      return { agents: [] };
    }
  }

  async listCatalog(options: { refresh?: boolean } = {}): Promise<AgentCatalogEntry[]> {
    const [reg, custom] = await Promise.all([
      this.getRegistry({ refresh: options.refresh }),
      this.loadCustomAgents(),
    ]);

    const platKey = currentAcpPlatformKey();
    const entries = new Map<string, AgentCatalogEntry>();
    if (this.enableMockAgent) {
      entries.set("mock", {
        id: "mock",
        name: "Vael Mock Agent",
        version: "0.1.0",
        description: "Zero-token deterministic agent runtime for testing & offline development",
        source: "builtin",
        distributionKinds: ["builtin"],
        icon: null,
        installed: true,
        installPath: null,
        configured: false,
        enabled: false,
        permissionMode: "auto_edits",
        defaultModel: "default",
        models: ["default", "claude-opus-4-6", "gpt-5.3-codex", "gemini-3-pro"],
        customModels: [],
        configOptions: [],
        commands: [],
        defaultOptions: {},
        authMethods: [],
        supportsLogout: false,
        lastProbeStatus: null,
        lastProbeError: null,
        lastProbedAt: null,
        commandOverride: null,
        argsOverride: null,
        envKeys: [],
      });
    }

    const addRecord = async (agent: AcpRegistryAgentRecord, source: "acp_registry" | "custom") => {
      const dist = agent.distribution ?? {};
      const distKinds = Object.keys(dist);
      let installed = Boolean(dist.npx || dist.uvx || dist.command);
      let installPath: string | null = dist.command?.cmd ?? null;

      const binEntry = dist.binary?.[platKey];
      if (binEntry) {
        const { binaryPath } = this.getInstalledBinaryPath(agent.id, agent.version, binEntry.cmd);
        if (await fileExists(binaryPath)) {
          installed = true;
          installPath = binaryPath;
        }
      }

      entries.set(agent.id, {
        id: agent.id,
        name: agent.name,
        version: agent.version,
        description: agent.description ?? "",
        source,
        distributionKinds: distKinds,
        icon: agent.icon ?? null,
        installed,
        installPath,
        configured: false,
        enabled: false,
        permissionMode: "auto_edits",
        defaultModel: null,
        models: [],
        customModels: [],
        configOptions: [],
        commands: [],
        defaultOptions: {},
        authMethods: [],
        supportsLogout: false,
        lastProbeStatus: null,
        lastProbeError: null,
        lastProbedAt: null,
        commandOverride: null,
        argsOverride: null,
        envKeys: [],
      });
    };

    for (const agent of reg.agents) {
      await addRecord(agent, "acp_registry");
    }
    for (const agent of custom) {
      await addRecord(agent, "custom");
    }

    return Array.from(entries.values());
  }

  async installBinaryAgent(
    agentId: string,
    onProgress?: (progress: AgentSetupProgress) => void,
  ): Promise<AgentInstallResult> {
    const [reg, custom] = await Promise.all([this.getRegistry(), this.loadCustomAgents()]);
    const record = custom.find((a) => a.id === agentId) ?? reg.agents.find((a) => a.id === agentId);
    if (!record) {
      throw new VaelError("NOT_FOUND", `ACP agent '${agentId}' not found in registry`);
    }

    const platKey = currentAcpPlatformKey();
    const binEntry = record.distribution?.binary?.[platKey];
    if (!binEntry) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Agent '${agentId}' does not provide a binary archive for platform '${platKey}'`,
      );
    }

    const { installDir, binaryPath } = this.getInstalledBinaryPath(
      agentId,
      record.version,
      binEntry.cmd,
    );

    const fmtMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

    onProgress?.({
      agentId,
      stage: "downloading",
      message: `Downloading ${record.name} v${record.version}...`,
      downloadedBytes: 0,
      totalBytes: null,
      percent: 0,
    });

    const res = await fetch(binEntry.archive, { signal: AbortSignal.timeout(180_000) });
    if (!res.ok) {
      throw new VaelError(
        "INTERNAL_ERROR",
        `Failed to download archive for '${agentId}': HTTP ${res.status}`,
      );
    }

    const contentLengthHeader = res.headers.get("content-length");
    const totalBytes =
      contentLengthHeader && Number.isFinite(Number(contentLengthHeader))
        ? Number(contentLengthHeader)
        : null;

    let archiveBytes: Buffer;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let downloadedBytes = 0;
      let lastReportAt = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          downloadedBytes += value.byteLength;
          const now = Date.now();
          if (now - lastReportAt >= 150) {
            lastReportAt = now;
            const percent =
              totalBytes && totalBytes > 0
                ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
                : null;
            onProgress?.({
              agentId,
              stage: "downloading",
              message: totalBytes
                ? `Downloading ${record.name} (${fmtMb(downloadedBytes)} / ${fmtMb(totalBytes)})`
                : `Downloading ${record.name} (${fmtMb(downloadedBytes)})`,
              downloadedBytes,
              totalBytes,
              percent,
            });
          }
        }
      }
      archiveBytes = Buffer.concat(chunks);
    } else {
      archiveBytes = Buffer.from(await res.arrayBuffer());
    }

    onProgress?.({
      agentId,
      stage: "verifying",
      message: `Verifying SHA-256 checksum (${fmtMb(archiveBytes.byteLength)})...`,
      downloadedBytes: archiveBytes.byteLength,
      totalBytes: totalBytes ?? archiveBytes.byteLength,
      percent: 100,
    });

    // Verify SHA-256 checksum when provided by registry
    let sha256Verified = false;
    if (binEntry.sha256) {
      const actualHash = crypto.createHash("sha256").update(archiveBytes).digest("hex");
      if (actualHash.toLowerCase() !== binEntry.sha256.toLowerCase()) {
        throw new VaelError(
          "VALIDATION_ERROR",
          `SHA-256 mismatch for '${agentId}': expected ${binEntry.sha256}, got ${actualHash}`,
          { agentId, expected: binEntry.sha256, actual: actualHash },
        );
      }
      sha256Verified = true;
    }

    onProgress?.({
      agentId,
      stage: "extracting",
      message: `Extracting ${record.name} v${record.version}...`,
      downloadedBytes: archiveBytes.byteLength,
      totalBytes: totalBytes ?? archiveBytes.byteLength,
      percent: 100,
    });

    await rm(installDir, { recursive: true, force: true });
    await mkdir(installDir, { recursive: true });

    const archiveLower = binEntry.archive.toLowerCase();
    const tmpArchivePath = path.join(
      installDir,
      archiveLower.endsWith(".zip") ? "__archive.zip" : "__archive.tar.gz",
    );
    await writeFile(tmpArchivePath, archiveBytes);

    try {
      if (archiveLower.endsWith(".zip")) {
        await execFileAsync("unzip", ["-o", tmpArchivePath, "-d", installDir], {
          timeout: 60_000,
        });
      } else {
        await execFileAsync("tar", ["-xzf", tmpArchivePath, "-C", installDir], {
          timeout: 60_000,
        });
      }
    } finally {
      await rm(tmpArchivePath, { force: true });
    }

    if (!(await fileExists(binaryPath))) {
      throw new VaelError(
        "INTERNAL_ERROR",
        `Extracted archive for '${agentId}' did not contain expected binary '${binEntry.cmd}'`,
      );
    }
    await chmod(binaryPath, 0o755);

    return {
      agentId,
      version: record.version,
      platform: platKey,
      installDir,
      binaryPath,
      sha256Verified,
    };
  }

  async resolveLaunchSpec(
    agentId: string,
    overrides?: { commandOverride?: string | null; argsOverride?: string[] | null },
  ): Promise<ResolvedAcpLaunchSpec> {
    if (overrides?.commandOverride) {
      return {
        agentId,
        command: overrides.commandOverride,
        args: overrides.argsOverride ?? [],
        env: {},
      };
    }

    const [reg, custom] = await Promise.all([this.getRegistry(), this.loadCustomAgents()]);
    const record = custom.find((a) => a.id === agentId) ?? reg.agents.find((a) => a.id === agentId);

    if (!record) {
      throw new VaelError(
        "NOT_FOUND",
        `ACP agent '${agentId}' not found in registry or custom.json`,
      );
    }

    const dist = record.distribution ?? {};

    // 1. Custom direct command override
    if (dist.command) {
      return {
        agentId,
        command: dist.command.cmd,
        args: overrides?.argsOverride ?? dist.command.args ?? [],
        env: dist.command.env ?? {},
      };
    }

    // 2. Installed platform binary (fast native startup!)
    const platKey = currentAcpPlatformKey();
    const binEntry = dist.binary?.[platKey];
    if (binEntry) {
      const { binaryPath } = this.getInstalledBinaryPath(agentId, record.version, binEntry.cmd);
      if (await fileExists(binaryPath)) {
        return {
          agentId,
          command: binaryPath,
          args: overrides?.argsOverride ?? binEntry.args ?? [],
          env: {},
        };
      }
    }

    // 3. npx distribution
    if (dist.npx) {
      return {
        agentId,
        command: "npx",
        args: overrides?.argsOverride ?? ["-y", dist.npx.package, ...(dist.npx.args ?? [])],
        env: {},
      };
    }

    // 4. uvx distribution
    if (dist.uvx) {
      return {
        agentId,
        command: "uvx",
        args: overrides?.argsOverride ?? [dist.uvx.package, ...(dist.uvx.args ?? [])],
        env: {},
      };
    }

    // 5. Binary-only agent not yet installed
    if (binEntry) {
      throw new VaelError(
        "NOT_FOUND",
        `Agent '${agentId}' binary is not installed yet. Call installAgent('${agentId}') first.`,
        { agentId, platform: platKey, archive: binEntry.archive, reason: "not_installed" },
      );
    }

    throw new VaelError(
      "VALIDATION_ERROR",
      `Agent '${agentId}' has no supported distribution for platform '${platKey}'`,
    );
  }
}
