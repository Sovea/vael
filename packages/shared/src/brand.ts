import { z } from "zod";
import { normalizeRegistryUrl } from "./version.js";

/**
 * Global product branding and OS-isolation configuration.
 *
 * Centralizes every user-facing product identifier (app name, CLI binaries,
 * data directories, default ports, systemd/launchd service names, internal MCP
 * server/tool prefix, pairing URI scheme, bearer token prefix, and env prefix)
 * so a single codebase can ship both Vael and rebranded internal packages
 * without touching internal types, wire events, or database schemas.
 */
export const BrandConfigInputSchema = z.object({
  /** Human-facing application name, e.g. "Vael" or "Forge". */
  name: z.string().min(1).max(64).optional(),
  /** Package and PWA description. */
  description: z.string().min(1).max(240).optional(),
  /** Primary CLI binary name, e.g. "vael" or "forge". */
  cli: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}$/)
    .optional(),
  /** Daemon binary and systemd service base name, e.g. "vaeld". */
  daemonBin: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}$/)
    .optional(),
  /** Remote node binary and systemd service base name, e.g. "vael-node". */
  nodeBin: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}$/)
    .optional(),
  /** Published npm package name, e.g. "@sovea/vael" or "@acme/forge". */
  packageName: z.string().min(1).max(128).optional(),
  /** Optional default npm registry written into publishConfig.registry. */
  publishRegistry: z.string().nullable().optional(),
  /** Reverse-DNS prefix for macOS launchd labels, e.g. "io.vael". */
  reverseDomain: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,63}$/i)
    .optional(),
  /** Default hub data directory basename under $HOME, e.g. ".vael". */
  dataDirName: z.string().min(2).max(64).optional(),
  /** Default standalone node data directory basename under $HOME, e.g. ".vael-node". */
  nodeDataDirName: z.string().min(2).max(64).optional(),
  /** Default Hub HTTP/WS listen port. */
  defaultHubPort: z.number().int().min(1024).max(65535).optional(),
  /** Default standalone Node server listen port. */
  defaultNodePort: z.number().int().min(1024).max(65535).optional(),
  /** Internal MCP server name injected into ACP sessions. */
  mcpServerName: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .optional(),
  /** Prefix for internal MCP tool names (must end with "_"), e.g. "vael_". */
  mcpToolPrefix: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,24}_$/)
    .optional(),
  /** Pairing URI scheme base, e.g. "vael-pair" -> `vael-pair://` and `vael-pairs://`. */
  pairScheme: z
    .string()
    .regex(/^[a-z][a-z0-9+-]{1,31}$/)
    .optional(),
  /** Generated bearer token prefix, e.g. "vael_tok_". */
  tokenPrefix: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,24}_$/)
    .optional(),
  /** Primary environment variable prefix (must end with "_"), e.g. "VAEL_". */
  envPrefix: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,24}_$/)
    .optional(),
  /** Git worktree branch prefix (without trailing slash), e.g. "vael". */
  branchPrefix: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}$/)
    .optional(),
  /**
   * Optional directory containing custom web/PWA icon overrides
   * (`icon.svg`, `icon-512.png`, `icon-maskable-512.png`, `icon-192.png`, `apple-touch-icon.png`).
   * Resolved relative to the directory containing `brand.json` (or the repository root).
   */
  iconsDir: z.string().min(1).max(240).nullable().optional(),
});

export type BrandConfigInput = z.infer<typeof BrandConfigInputSchema>;

export interface BrandConfig {
  readonly name: string;
  readonly description: string;
  readonly cli: string;
  readonly daemonBin: string;
  readonly nodeBin: string;
  readonly packageName: string;
  readonly publishRegistry: string | null;
  readonly reverseDomain: string;
  readonly dataDirName: string;
  readonly nodeDataDirName: string;
  readonly defaultHubPort: number;
  readonly defaultNodePort: number;
  readonly mcpServerName: string;
  readonly mcpToolPrefix: string;
  readonly pairScheme: string;
  readonly tokenPrefix: string;
  readonly envPrefix: string;
  readonly branchPrefix: string;
  readonly iconsDir: string | null;
}

function toCliSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug && /^[a-z]/.test(slug) ? slug.slice(0, 32) : "vael";
}

function toIdentifierBase(cli: string): string {
  return cli.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "") || "vael";
}

/**
 * Resolves a complete BrandConfig from optional partial overrides.
 * Providing only `{ name: "Forge" }` derives sensible defaults for every other field.
 */
export function resolveBrandConfig(input?: BrandConfigInput | null): BrandConfig {
  const parsed = input ? BrandConfigInputSchema.parse(input) : {};
  const name = parsed.name?.trim() || "Vael";
  const cli = parsed.cli ?? toCliSlug(name);
  const identLower = toIdentifierBase(cli).toLowerCase();
  const identUpper = identLower.toUpperCase();

  const daemonBin = parsed.daemonBin ?? `${cli}d`;
  const nodeBin = parsed.nodeBin ?? `${cli}-node`;
  const packageName =
    parsed.packageName?.trim() || (name === "Vael" && cli === "vael" ? "@sovea/vael" : cli);
  const publishRegistry = normalizeRegistryUrl(parsed.publishRegistry ?? null);
  const reverseDomain = parsed.reverseDomain ?? `io.${cli}`;
  const dataDirName = parsed.dataDirName ?? `.${cli}`;
  const nodeDataDirName = parsed.nodeDataDirName ?? `.${cli}-node`;
  const defaultHubPort = parsed.defaultHubPort ?? 7420;
  const defaultNodePort = parsed.defaultNodePort ?? 7421;
  const mcpServerName = parsed.mcpServerName ?? cli;
  const mcpToolPrefix = parsed.mcpToolPrefix ?? `${identLower}_`;
  const pairScheme = parsed.pairScheme ?? `${cli}-pair`;
  const envPrefix = parsed.envPrefix ?? `${identUpper}_`;
  const tokenPrefix = parsed.tokenPrefix ?? `${identLower}_tok_`;
  const branchPrefix = parsed.branchPrefix ?? cli;
  const iconsDir = parsed.iconsDir?.trim() || null;
  const description =
    parsed.description?.trim() || `${name} — Task-Centric Multi-Agent & Multi-Device Orchestrator`;

  return Object.freeze({
    name,
    description,
    cli,
    daemonBin,
    nodeBin,
    packageName,
    publishRegistry,
    reverseDomain,
    dataDirName,
    nodeDataDirName,
    defaultHubPort,
    defaultNodePort,
    mcpServerName,
    mcpToolPrefix,
    pairScheme,
    tokenPrefix,
    envPrefix,
    branchPrefix,
    iconsDir,
  });
}

export const DEFAULT_BRAND: BrandConfig = resolveBrandConfig();

interface MinimalProcess {
  env?: Record<string, string | undefined>;
  getBuiltinModule?: (id: string) => unknown;
}

interface MinimalFs {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string, enc: "utf8") => string;
}

interface MinimalPath {
  resolve: (...parts: string[]) => string;
  dirname: (p: string) => string;
  join: (...parts: string[]) => string;
}

interface MinimalUrl {
  fileURLToPath: (u: string) => string;
}

function readNodeBrandJson(): BrandConfigInput | null {
  const proc = (globalThis as { process?: MinimalProcess }).process;
  if (!proc || typeof proc.getBuiltinModule !== "function") return null;

  const fs = proc.getBuiltinModule("node:fs") as MinimalFs | undefined;
  const pathMod = proc.getBuiltinModule("node:path") as MinimalPath | undefined;
  const urlMod = proc.getBuiltinModule("node:url") as MinimalUrl | undefined;
  if (!fs || !pathMod || !urlMod) return null;

  const envFile = proc.env?.VAEL_BRAND_FILE?.trim();
  if (envFile) {
    const resolved = pathMod.resolve(envFile);
    if (fs.existsSync(resolved)) {
      try {
        return JSON.parse(fs.readFileSync(resolved, "utf8")) as BrandConfigInput;
      } catch {
        // Fall through to bundled brand.json
      }
    }
  }

  try {
    let dir = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    for (let i = 0; i < 8; i += 1) {
      const normalized = dir.replace(/\\/g, "/");
      if (!normalized.includes("/node_modules/@vael")) {
        const candidate = pathMod.join(dir, "brand.json");
        if (fs.existsSync(candidate)) {
          return JSON.parse(fs.readFileSync(candidate, "utf8")) as BrandConfigInput;
        }
      }
      const parent = pathMod.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Ignore file lookup errors and use DEFAULT_BRAND
  }
  return null;
}

declare const __VAEL_BRAND__: BrandConfigInput | undefined;

function loadActiveBrand(): BrandConfig {
  // 1. Browser / Vite build-time define injection
  if (typeof __VAEL_BRAND__ !== "undefined" && __VAEL_BRAND__ !== null) {
    return resolveBrandConfig(__VAEL_BRAND__);
  }
  // 2. Global override (tests or custom bootstrap)
  const globalOverride = (globalThis as { __VAEL_BRAND__?: BrandConfigInput }).__VAEL_BRAND__;
  if (globalOverride) {
    return resolveBrandConfig(globalOverride);
  }
  // 3. Node runtime lookup (VAEL_BRAND_FILE or packaged brand.json)
  const fileOverride = readNodeBrandJson();
  if (fileOverride) {
    return resolveBrandConfig(fileOverride);
  }
  return DEFAULT_BRAND;
}

export const BRAND: BrandConfig = loadActiveBrand();

/** Returns the branded internal MCP tool name for a canonical tool suffix (e.g. `mount_repo`). */
export function mcpToolName(suffix: string, brand: BrandConfig = BRAND): string {
  return `${brand.mcpToolPrefix}${suffix}`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches read-only internal MCP tool calls that are safe to auto-approve during read-only runs.
 * Accepts both the active brand's MCP prefix and legacy `vael_` for cross-version safety.
 */
export function isReadOnlyMcpToolTitle(toolTitle: string, brand: BrandConfig = BRAND): boolean {
  const trimmed = toolTitle.trim();
  const prefixes = brand.mcpToolPrefix === "vael_" ? ["vael_"] : [brand.mcpToolPrefix, "vael_"];
  const pattern = new RegExp(
    `^(?:${prefixes.map(escapeRegExp).join("|")})(list|get|search|read)_`,
    "i",
  );
  return pattern.test(trimmed);
}

/**
 * Reads a branded environment variable (`<ENV_PREFIX><SUFFIX>`) with automatic fallback to
 * `VAEL_<SUFFIX>` so existing scripts and documentation remain compatible.
 */
export function readBrandEnv(
  suffix: string,
  env?: Record<string, string | undefined>,
  brand: BrandConfig = BRAND,
): string | undefined {
  const source = env ?? (globalThis as { process?: MinimalProcess }).process?.env;
  if (!source) return undefined;
  const primary = source[`${brand.envPrefix}${suffix}`];
  if (primary !== undefined) return primary;
  if (brand.envPrefix !== "VAEL_") {
    return source[`VAEL_${suffix}`];
  }
  return undefined;
}

export function daemonServiceName(brand: BrandConfig = BRAND): string {
  return `${brand.daemonBin}.service`;
}

export function nodeServiceName(brand: BrandConfig = BRAND): string {
  return `${brand.nodeBin}.service`;
}

export function daemonLaunchdLabel(brand: BrandConfig = BRAND): string {
  return `${brand.reverseDomain}.daemon`;
}

export function nodeLaunchdLabel(brand: BrandConfig = BRAND): string {
  return `${brand.reverseDomain}.node`;
}

function sanitizeTaskSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "vael";
}

export function daemonWindowsTaskName(brand: BrandConfig = BRAND): string {
  return `${sanitizeTaskSegment(brand.name)}-${sanitizeTaskSegment(brand.daemonBin)}`;
}

export function nodeWindowsTaskName(brand: BrandConfig = BRAND): string {
  return `${sanitizeTaskSegment(brand.name)}-${sanitizeTaskSegment(brand.nodeBin)}`;
}

export function defaultHubUrl(brand: BrandConfig = BRAND): string {
  return `http://127.0.0.1:${brand.defaultHubPort}`;
}
