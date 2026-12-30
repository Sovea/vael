import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  primeToolchainEnvIfStripped,
  queryLatestPackageVersion,
  type RuntimePackageMetadata,
  readRuntimePackageMetadata,
  spawnDetachedPackageUpdater,
} from "@vael/node";
import {
  BRAND,
  isNewerVersion,
  isValidUpdateVersionTarget,
  MIN_PROTOCOL_VERSION,
  type NodeProxyConfig,
  PROTOCOL_VERSION,
  readBrandEnv,
  type SystemUpdateStatus,
  VaelError,
} from "@vael/shared";

const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const UPDATE_CACHE_FILENAME = "update-check.json";

interface CachedUpdateCheck {
  latestVersion: string | null;
  checkedAt: number;
  registryUrl: string;
}

export interface UpdateServiceOptions {
  dataDir: string;
  webDistDir?: string | null;
  packageMeta?: RuntimePackageMetadata;
  env?: NodeJS.ProcessEnv;
  disableAutoCheck?: boolean;
  checkIntervalMs?: number;
  getProxyConfig?: () => NodeProxyConfig | undefined;
  queryLatestFn?: (options: {
    packageName: string;
    registryUrl: string;
    updateStrategy: RuntimePackageMetadata["updateStrategy"];
    currentVersion?: string;
    proxy?: NodeProxyConfig;
  }) => Promise<string | null>;
  spawnHubUpdaterFn?: (options: {
    packageName: string;
    targetVersion: string;
    registryUrl: string;
    updateStrategy: "npm" | "pnpm";
    dataDir: string;
    coLocatedNodeDataDir?: string | null;
    proxy?: NodeProxyConfig;
  }) => void;
}

export interface ApplyHubUpdateResult {
  ok: boolean;
  status: "scheduled" | "up_to_date" | "unsupported";
  currentVersion: string;
  targetVersion: string;
  message: string;
}

export function computeWebBuildHash(webDistDir: string | null | undefined): string {
  if (!webDistDir) return "dev";
  const indexPath = path.join(webDistDir, "index.html");
  if (!existsSync(indexPath)) return "dev";
  try {
    const content = readFileSync(indexPath);
    return crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
  } catch {
    return "dev";
  }
}

/**
 * Manages Vael Hub version metadata, npm registry update checks (respecting `publishConfig.registry`
 * with `VAEL_UPDATE_REGISTRY` override and public npm default), web build hash detection, and
 * detached self-updates.
 */
export class UpdateService {
  private readonly dataDir: string;
  private readonly cachePath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly meta: RuntimePackageMetadata;
  private readonly webBuildHash: string;
  private readonly disableAutoCheck: boolean;
  private readonly checkIntervalMs: number;
  private readonly getProxyConfig?: () => NodeProxyConfig | undefined;
  private readonly queryLatestFn: NonNullable<UpdateServiceOptions["queryLatestFn"]>;
  private readonly spawnHubUpdaterFn: NonNullable<UpdateServiceOptions["spawnHubUpdaterFn"]>;

  private latestVersion: string | null = null;
  private checkedAt: number | null = null;
  private updating = false;
  private lastError: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: UpdateServiceOptions) {
    this.dataDir = options.dataDir;
    this.cachePath = path.join(options.dataDir, UPDATE_CACHE_FILENAME);
    this.env = options.env ?? process.env;
    this.meta =
      options.packageMeta ??
      readRuntimePackageMetadata({ fromModuleUrl: import.meta.url, env: this.env });
    this.webBuildHash = computeWebBuildHash(options.webDistDir);
    this.disableAutoCheck = Boolean(options.disableAutoCheck);
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.getProxyConfig = options.getProxyConfig;
    this.queryLatestFn = options.queryLatestFn ?? ((opts) => queryLatestPackageVersion(opts));
    this.spawnHubUpdaterFn =
      options.spawnHubUpdaterFn ??
      ((opts) =>
        spawnDetachedPackageUpdater({
          kind: "daemon",
          ...opts,
          coLocatedNodeDataDir:
            opts.coLocatedNodeDataDir !== undefined
              ? opts.coLocatedNodeDataDir
              : (readBrandEnv("NODE_DATA_DIR", this.env) ??
                path.join(os.homedir(), BRAND.nodeDataDirName)),
        }));

    this.loadCache();
  }

  get appVersion(): string {
    return this.meta.currentVersion;
  }

  get packageName(): string {
    return this.meta.packageName;
  }

  get registryUrl(): string {
    return this.meta.registryUrl;
  }

  get currentWebBuildHash(): string {
    return this.webBuildHash;
  }

  start(): void {
    if (this.timer) return;
    primeToolchainEnvIfStripped(this.env);
    if (this.disableAutoCheck) return;
    const noUpdateCheck = readBrandEnv("NO_UPDATE_CHECK", this.env);
    if (noUpdateCheck === "1" || noUpdateCheck === "true") {
      return;
    }
    // Never make unsolicited registry requests when running from a private/source checkout
    if (this.meta.updateStrategy === "manual") {
      return;
    }

    const stale = !this.checkedAt || Date.now() - this.checkedAt >= this.checkIntervalMs;
    if (stale) {
      void this.checkNow().catch(() => {});
    }

    this.timer = setInterval(() => {
      void this.checkNow().catch(() => {});
    }, this.checkIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus(): SystemUpdateStatus {
    return {
      packageName: this.meta.packageName,
      currentVersion: this.meta.currentVersion,
      latestVersion: this.latestVersion,
      updateAvailable: isNewerVersion(this.latestVersion, this.meta.currentVersion),
      registryUrl: this.meta.registryUrl,
      updateStrategy: this.meta.updateStrategy,
      protocolVersion: PROTOCOL_VERSION,
      minProtocolVersion: MIN_PROTOCOL_VERSION,
      webBuildHash: this.webBuildHash,
      checkedAt: this.checkedAt,
      updating: this.updating,
      error: this.lastError,
    };
  }

  async checkNow(): Promise<SystemUpdateStatus> {
    if (
      this.meta.isPrivate &&
      !readBrandEnv("UPDATE_REGISTRY", this.env) &&
      !this.meta.publishRegistry
    ) {
      this.lastError = null;
      this.checkedAt = Date.now();
      return this.getStatus();
    }
    try {
      const proxy = this.getProxyConfig?.();
      const latest = await this.queryLatestFn({
        packageName: this.meta.packageName,
        registryUrl: this.meta.registryUrl,
        updateStrategy: this.meta.updateStrategy,
        currentVersion: this.meta.currentVersion,
        ...(proxy ? { proxy } : {}),
      });
      this.latestVersion = latest;
      this.checkedAt = Date.now();
      this.lastError = null;
      this.saveCache();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.checkedAt = Date.now();
    }
    return this.getStatus();
  }

  applyHubUpdate(options?: {
    targetVersion?: string;
    force?: boolean;
    activeRuns?: number;
    mode?: "hub-only" | "embedded";
  }): ApplyHubUpdateResult {
    const requested = (options?.targetVersion ?? this.latestVersion ?? "latest").trim();
    if (!isValidUpdateVersionTarget(requested)) {
      throw new VaelError("VALIDATION_ERROR", `Invalid target version '${requested}'`);
    }

    if (this.meta.updateStrategy === "manual") {
      return {
        ok: false,
        status: "unsupported",
        currentVersion: this.meta.currentVersion,
        targetVersion: requested,
        message:
          "This hub is running from a local source checkout or non-npm install. Update it via git/pnpm build or 'pnpm upgrade:local'.",
      };
    }

    if (requested !== "latest" && !isNewerVersion(requested, this.meta.currentVersion)) {
      if (requested.replace(/^v/, "") === this.meta.currentVersion.replace(/^v/, "")) {
        return {
          ok: true,
          status: "up_to_date",
          currentVersion: this.meta.currentVersion,
          targetVersion: requested,
          message: `Hub is already on ${this.meta.currentVersion}.`,
        };
      }
    }

    if (this.updating) {
      return {
        ok: true,
        status: "scheduled",
        currentVersion: this.meta.currentVersion,
        targetVersion: requested,
        message: "A hub update is already in progress.",
      };
    }

    const activeRuns = options?.activeRuns ?? 0;
    if (options?.mode === "embedded" && activeRuns > 0 && !options.force) {
      throw new VaelError(
        "CONFLICT",
        `Refusing to restart embedded hub while ${activeRuns} run(s) are active. Wait for them to finish or force the update.`,
        { activeRuns },
      );
    }

    this.updating = true;
    this.lastError = null;
    const proxy = this.getProxyConfig?.();
    try {
      this.spawnHubUpdaterFn({
        packageName: this.meta.packageName,
        targetVersion: requested,
        registryUrl: this.meta.registryUrl,
        updateStrategy: this.meta.updateStrategy,
        dataDir: this.dataDir,
        ...(proxy ? { proxy } : {}),
      });
    } catch (err) {
      this.updating = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }

    // If the detached updater fails without restarting this process, clear the stuck updating
    // flag after 3 minutes so the user sees an actionable message and can retry.
    const watchdog = setTimeout(() => {
      if (this.updating) {
        this.updating = false;
        this.lastError = `Update to ${requested} did not complete within 3 minutes. Inspect updater.log in ${this.dataDir}.`;
      }
    }, 180_000);
    watchdog.unref();

    return {
      ok: true,
      status: "scheduled",
      currentVersion: this.meta.currentVersion,
      targetVersion: requested,
      message: `Installing ${this.meta.packageName}@${requested} from ${this.meta.registryUrl} and restarting hub.`,
    };
  }

  private loadCache(): void {
    if (!existsSync(this.cachePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, "utf8")) as Partial<CachedUpdateCheck>;
      if (parsed.registryUrl === this.meta.registryUrl && typeof parsed.checkedAt === "number") {
        this.latestVersion = typeof parsed.latestVersion === "string" ? parsed.latestVersion : null;
        this.checkedAt = parsed.checkedAt;
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private saveCache(): void {
    try {
      mkdirSync(path.dirname(this.cachePath), { recursive: true });
      const payload: CachedUpdateCheck = {
        latestVersion: this.latestVersion,
        checkedAt: this.checkedAt ?? Date.now(),
        registryUrl: this.meta.registryUrl,
      };
      writeFileSync(this.cachePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } catch {
      // Ignore cache write errors
    }
  }
}
