import { z } from "zod";
import { NodeProxyConfigSchema } from "./proxy.js";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

/**
 * Lowest node protocol version that this Hub/Node build can interoperate with.
 * Increment only when wire framing, auth, or core run semantics break irreversibly.
 */
export const MIN_PROTOCOL_VERSION = 1 as const;

export const NODE_CAPABILITIES = [
  "mcp.ws_tunnel.v1",
  "terminal.pty.v1",
  "checkpoints.rewind.v1",
  "repo.retarget_branch.v1",
  "agent.async_setup.v1",
  "node.proxy.v1",
  "node.self_update.v1",
  "mounts.direct.v1",
  "run.lazy_fallback_handoff.v1",
  "node.storage_maintenance.v1",
] as const;

export type NodeCapability = (typeof NODE_CAPABILITIES)[number];

export const HUB_CAPABILITIES = [
  "hub.mcp_proxy.v1",
  "hub.node_update.v1",
  "hub.lazy_fallback_handoff.v1",
] as const;
export type HubCapability = (typeof HUB_CAPABILITIES)[number];

export const UpdateStrategySchema = z.enum(["npm", "pnpm", "manual"]);
export type UpdateStrategy = z.infer<typeof UpdateStrategySchema>;

export const NodeSelfUpdateRequestSchema = z.object({
  targetVersion: z.string().min(1).max(64).default("latest"),
  registryUrl: z
    .string()
    .url()
    .refine((val) => /^https?:\/\//i.test(val), "registryUrl must use http:// or https://")
    .optional(),
  waitForIdle: z.boolean().default(true),
  proxy: NodeProxyConfigSchema.optional(),
});
export type NodeSelfUpdateRequest = z.infer<typeof NodeSelfUpdateRequestSchema>;

export const NodeSelfUpdateResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(["scheduled", "draining", "up_to_date", "unsupported"]),
  currentVersion: z.string(),
  targetVersion: z.string(),
  activeRuns: z.number().int().nonnegative().default(0),
  message: z.string(),
});
export type NodeSelfUpdateResult = z.infer<typeof NodeSelfUpdateResultSchema>;

export const SystemUpdateStatusSchema = z.object({
  packageName: z.string(),
  currentVersion: z.string(),
  latestVersion: z.string().nullable(),
  updateAvailable: z.boolean(),
  registryUrl: z.string(),
  updateStrategy: UpdateStrategySchema,
  protocolVersion: z.number().int(),
  minProtocolVersion: z.number().int(),
  webBuildHash: z.string(),
  checkedAt: z.number().int().nullable(),
  updating: z.boolean().default(false),
  error: z.string().nullable().default(null),
});
export type SystemUpdateStatus = z.infer<typeof SystemUpdateStatusSchema>;

const SEMVER_CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const VALID_DIST_TAG_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Validates that a requested update target is either a strict semver string (e.g. `0.4.0`, `1.2.3-beta.1`)
 * or a safe npm dist-tag (`latest`, `next`, `canary`), preventing shell/argument injection.
 */
export function isValidUpdateVersionTarget(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (trimmed.startsWith("-")) return false;
  return SEMVER_CORE_RE.test(trimmed) || VALID_DIST_TAG_RE.test(trimmed);
}

/**
 * Compares two semver strings (`a` vs `b`). Returns -1, 0, or 1.
 * Prerelease versions sort lower than their matching release (`1.0.0-rc.1 < 1.0.0`).
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const ma = SEMVER_CORE_RE.exec(a.trim());
  const mb = SEMVER_CORE_RE.exec(b.trim());
  if (!ma || !mb) {
    if (a.trim() === b.trim()) return 0;
    return a.trim() < b.trim() ? -1 : 1;
  }
  const numsA = [Number(ma[1]), Number(ma[2]), Number(ma[3])];
  const numsB = [Number(mb[1]), Number(mb[2]), Number(mb[3])];
  for (let i = 0; i < 3; i++) {
    const va = numsA[i] ?? 0;
    const vb = numsB[i] ?? 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  const preA = ma[4] ?? null;
  const preB = mb[4] ?? null;
  if (preA === preB) return 0;
  if (preA === null) return 1;
  if (preB === null) return -1;

  const partsA = preA.split(".");
  const partsB = preB.split(".");
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i++) {
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const numA = /^\d+$/.test(pa) ? Number(pa) : null;
    const numB = /^\d+$/.test(pb) ? Number(pb) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA < numB ? -1 : 1;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

export function isPrereleaseVersion(version: string | null | undefined): boolean {
  if (!version) return false;
  const match = SEMVER_CORE_RE.exec(version.trim());
  return Boolean(match?.[4]);
}

/**
 * Picks the target latest version from an npm package's `dist-tags` map:
 * - Stable installations only track `dist-tags.latest`.
 * - Prerelease installations (e.g. `0.1.0-alpha.0`) consider both `dist-tags.latest` and
 *   `dist-tags.next`, selecting whichever is higher so alpha/beta users receive newer
 *   prereleases and graduate automatically once a higher stable release is published.
 */
export function selectLatestVersionFromDistTags(
  distTags: Record<string, unknown> | null | undefined,
  options?: {
    currentVersion?: string | null;
    fallbackVersion?: unknown;
  },
): string | null {
  const latestRaw = distTags?.latest ?? options?.fallbackVersion;
  const latest = typeof latestRaw === "string" && latestRaw.trim() ? latestRaw.trim() : null;
  if (!isPrereleaseVersion(options?.currentVersion)) {
    return latest;
  }

  const nextRaw = distTags?.next;
  const next = typeof nextRaw === "string" && nextRaw.trim() ? nextRaw.trim() : null;
  if (!next) return latest;
  if (!latest) return next;
  return compareSemver(next, latest) > 0 ? next : latest;
}

export function isNewerVersion(
  candidate: string | null | undefined,
  current: string | null | undefined,
): boolean {
  if (!candidate || !current) return false;
  if (!SEMVER_CORE_RE.test(candidate.trim()) || !SEMVER_CORE_RE.test(current.trim())) {
    return false;
  }
  return compareSemver(candidate, current) > 0;
}

export function normalizeRegistryUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Resolves the effective npm registry with clear precedence:
 * 1. Explicit runtime override (`VAEL_UPDATE_REGISTRY`)
 * 2. Package `publishConfig.registry`
 * 3. Public npm registry (`https://registry.npmjs.org`)
 */
export function resolveEffectiveRegistry(options?: {
  envRegistry?: string | null;
  publishConfigRegistry?: string | null;
}): string {
  return (
    normalizeRegistryUrl(options?.envRegistry) ??
    normalizeRegistryUrl(options?.publishConfigRegistry) ??
    DEFAULT_NPM_REGISTRY
  );
}

export interface ProtocolCompatibilityResult {
  compatible: boolean;
  reason?: string;
}

export function isProtocolCompatible(params: {
  localProtocol: number;
  localMinProtocol: number;
  peerProtocol: number;
  peerMinProtocol?: number | null;
}): ProtocolCompatibilityResult {
  const peerMin = params.peerMinProtocol ?? 1;
  if (params.peerProtocol < params.localMinProtocol) {
    return {
      compatible: false,
      reason: `Machine uses protocol v${params.peerProtocol}, but hub requires at least v${params.localMinProtocol}. Update this machine.`,
    };
  }
  if (peerMin > params.localProtocol) {
    return {
      compatible: false,
      reason: `Machine requires protocol v${peerMin}+, but hub uses v${params.localProtocol}. Update the hub.`,
    };
  }
  return { compatible: true };
}
