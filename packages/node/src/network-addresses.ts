import { execFile } from "node:child_process";
import dgram from "node:dgram";
import os from "node:os";
import { promisify } from "node:util";
import {
  assessTransportSecurity,
  type NetworkAddressCandidate,
  type NetworkAddressKind,
} from "@vael/shared";

const execFileAsync = promisify(execFile);

export interface DiscoveredHostAddresses {
  readonly loopbackOnly: boolean;
  readonly candidates: NetworkAddressCandidate[];
  readonly skippedInterfaces: string[];
}

export interface DiscoverHostAddressOptions {
  boundHost: string;
  port: number;
  protocol?: "http" | "https";
  configuredUrl?: string | null;
  preferredInterface?: string | null;
  /** Optional test seams */
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  defaultRouteIpv4?: string | null;
  verifiedTailscaleIps?: ReadonlySet<string> | null;
}

const VIRTUAL_INTERFACE_PATTERNS: readonly RegExp[] = [
  /^lo\d*$/i,
  /^docker\d*$/i,
  /^br-[0-9a-f]+$/i,
  /^veth[0-9a-f]*$/i,
  /^cni\d*$/i,
  /^flannel\.\d+$/i,
  /^cali[0-9a-f]+$/i,
  /^kube-?ipvs\d*$/i,
  /^virbr\d*$/i,
  /^lxcbr\d*$/i,
  /^podman\d*$/i,
  /^vmnet\d*$/i,
  /^vboxnet\d*$/i,
  /^awdl\d*$/i,
  /^llw\d*$/i,
  /^anpi\d*$/i,
  /^bridge\d*$/i,
  /^gif\d*$/i,
  /^stf\d*$/i,
  /^vEthernet\s*\((?:WSL|Default Switch|DockerNAT|nat)/i,
  /^Hyper-V/i,
  /^Npcap/i,
  /^Loopback/i,
  /^(?:Clash|Mihomo|Meta|sing-?box|Shadowrocket)/i,
];

const TAILSCALE_INTERFACE_PATTERN = /tailscale/i;
const MACOS_TUN_PATTERN = /^utun\d+$/i;

let cachedTailscaleIps: { ips: ReadonlySet<string>; expiresAt: number } | null = null;

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map(Number);
  if (!nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function isLinkLocalIpv4(octets: [number, number, number, number]): boolean {
  return octets[0] === 169 && octets[1] === 254;
}

function isFakeProxyIpv4(octets: [number, number, number, number]): boolean {
  // RFC 2544 benchmark range 198.18.0.0/15, widely used by Clash/Mihomo/Sing-Box Fake-IP TUN
  return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

function isReservedOrMulticastIpv4(octets: [number, number, number, number]): boolean {
  return octets[0] === 0 || octets[0] === 127 || octets[0] >= 224;
}

function isCgnatIpv4(octets: [number, number, number, number]): boolean {
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isPrivateLanIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isVirtualInterfaceName(ifaceName: string): boolean {
  const trimmed = ifaceName.trim();
  if (!trimmed) return false;
  return VIRTUAL_INTERFACE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isLoopbackBindHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function isWildcardBindHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return normalized === "" || normalized === "0.0.0.0" || normalized === "::";
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function formatCandidateUrl(protocol: "http" | "https", host: string, port: number): string {
  return `${protocol}://${formatHostForUrl(host)}:${port}`;
}

/**
 * Queries the OS routing table via a zero-packet UDP connect to find the local IPv4 address
 * that owns the default outbound route. Cross-platform (macOS/Linux/Windows) and completes in <2ms.
 */
export async function detectDefaultRouteIpv4(): Promise<string | null> {
  const probes: Array<[string, number]> = [
    ["1.1.1.1", 80],
    ["10.255.255.254", 80],
  ];
  for (const [targetIp, targetPort] of probes) {
    const resolved = await new Promise<string | null>((resolve) => {
      let settled = false;
      const sock = dgram.createSocket("udp4");
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          sock.close();
        } catch {
          // Ignore close errors
        }
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 150);
      timer.unref();
      sock.once("error", () => finish(null));
      try {
        sock.connect(targetPort, targetIp, () => {
          try {
            const addr = sock.address().address;
            finish(addr && addr !== "0.0.0.0" && addr !== "127.0.0.1" ? addr : null);
          } catch {
            finish(null);
          }
        });
      } catch {
        finish(null);
      }
    });
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Verifies Tailscale IPv4 addresses via `tailscale ip -4` when a host has ambiguous `utun*`
 * CGNAT interfaces (e.g. macOS where both Tailscale and proxy TUN adapters use `utunN`).
 * Cached for 30s and fails closed in <=400ms so pairing output is never delayed.
 */
export async function detectVerifiedTailscaleIps(): Promise<ReadonlySet<string>> {
  const now = Date.now();
  if (cachedTailscaleIps && cachedTailscaleIps.expiresAt > now) {
    return cachedTailscaleIps.ips;
  }
  const found = new Set<string>();
  try {
    const { stdout } = await execFileAsync("tailscale", ["ip", "-4"], {
      timeout: 400,
      windowsHide: true,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const ip = line.trim();
      if (parseIpv4Octets(ip)) found.add(ip);
    }
  } catch {
    // Tailscale CLI unavailable or not running
  }
  cachedTailscaleIps = { ips: found, expiresAt: now + 30_000 };
  return found;
}

function rankKind(kind: NetworkAddressKind): number {
  switch (kind) {
    case "configured":
      return 0;
    case "tailscale":
      return 1;
    case "lan_default":
      return 2;
    case "public":
      return 3;
    case "lan":
      return 4;
    case "cgnat":
      return 5;
    case "loopback":
      return 6;
  }
}

function labelForCandidate(kind: NetworkAddressKind, iface: string | null): string {
  switch (kind) {
    case "configured":
      return "Configured advertise URL";
    case "tailscale":
      return iface ? `${iface} · Tailscale` : "Tailscale";
    case "lan_default":
      return iface ? `${iface} · default route` : "Default route LAN";
    case "public":
      return iface ? `${iface} · public` : "Public IP";
    case "lan":
      return iface ? `${iface} · LAN` : "LAN";
    case "cgnat":
      return iface ? `${iface} · tunnel/CGNAT` : "Tunnel / CGNAT";
    case "loopback":
      return "Loopback (this machine only)";
  }
}

/**
 * Pure ranking function for host address discovery (unit-testable with mocked OS snapshots).
 */
export function rankHostAddresses(options: DiscoverHostAddressOptions): DiscoveredHostAddresses {
  const protocol = options.protocol ?? "http";
  const skippedInterfaces: string[] = [];
  const candidates: NetworkAddressCandidate[] = [];
  const seenUrls = new Set<string>();

  const pushCandidate = (candidate: NetworkAddressCandidate) => {
    if (seenUrls.has(candidate.url)) return;
    seenUrls.add(candidate.url);
    candidates.push(candidate);
  };

  if (options.configuredUrl?.trim()) {
    const cleanUrl = options.configuredUrl.trim().replace(/\/+$/, "");
    let host = cleanUrl;
    try {
      host = new URL(cleanUrl).hostname;
    } catch {
      // Keep raw host fallback
    }
    const sec = assessTransportSecurity(cleanUrl);
    pushCandidate({
      url: cleanUrl,
      host,
      iface: null,
      kind: "configured",
      label: labelForCandidate("configured", null),
      defaultRoute: false,
      encrypted: Boolean(sec?.encrypted),
    });
  }

  if (!isWildcardBindHost(options.boundHost)) {
    const loopbackOnly = isLoopbackBindHost(options.boundHost);
    const url = formatCandidateUrl(protocol, options.boundHost, options.port);
    const sec = assessTransportSecurity(url);
    const kind: NetworkAddressKind = loopbackOnly
      ? "loopback"
      : sec?.kind === "tailscale"
        ? "tailscale"
        : sec?.kind === "lan_http"
          ? "lan_default"
          : "public";
    pushCandidate({
      url,
      host: options.boundHost,
      iface: null,
      kind,
      label: labelForCandidate(kind, null),
      defaultRoute: !loopbackOnly,
      encrypted: Boolean(sec?.encrypted),
    });
    return { loopbackOnly, candidates, skippedInterfaces };
  }

  const nets = options.interfaces ?? os.networkInterfaces();
  const preferredIface = options.preferredInterface?.trim().toLowerCase() || null;
  const defaultRouteIp = options.defaultRouteIpv4 ?? null;
  const verifiedTailscale = options.verifiedTailscaleIps ?? new Set<string>();

  interface ScoredCandidate {
    candidate: NetworkAddressCandidate;
    score: number;
    preferredMatch: boolean;
  }
  const scored: ScoredCandidate[] = [];

  for (const [ifaceName, entries] of Object.entries(nets)) {
    if (!entries) continue;
    const isPreferred = preferredIface !== null && ifaceName.toLowerCase() === preferredIface;

    for (const info of entries) {
      if (info.internal || info.family !== "IPv4") continue;
      const octets = parseIpv4Octets(info.address);
      if (!octets) continue;

      if (isReservedOrMulticastIpv4(octets)) continue;

      if (!isPreferred) {
        if (isLinkLocalIpv4(octets)) {
          skippedInterfaces.push(`${ifaceName} (${info.address})`);
          continue;
        }
        if (isFakeProxyIpv4(octets)) {
          skippedInterfaces.push(`${ifaceName} (${info.address})`);
          continue;
        }
        if (isVirtualInterfaceName(ifaceName)) {
          skippedInterfaces.push(`${ifaceName} (${info.address})`);
          continue;
        }
      }

      const isDefaultRoute = defaultRouteIp !== null && info.address === defaultRouteIp;
      const isTailscaleByName = TAILSCALE_INTERFACE_PATTERN.test(ifaceName);
      const isTailscaleVerified =
        isCgnatIpv4(octets) && (isTailscaleByName || verifiedTailscale.has(info.address));

      let kind: NetworkAddressKind;
      if (isTailscaleVerified) {
        kind = "tailscale";
      } else if (isCgnatIpv4(octets)) {
        kind = "cgnat";
      } else if (isPrivateLanIpv4(octets)) {
        kind = isDefaultRoute ? "lan_default" : "lan";
      } else {
        kind = "public";
      }

      // Skip unverified macOS utun CGNAT proxies only when recording them as low-priority cgnat:
      // we keep them ranked behind real default-route LAN so proxy TUN never hijacks #1,
      // and exclude proxy TUNs whose IP ends in `.1` (classic Clash/Sing-Box local TUN gateway).
      if (
        !isPreferred &&
        kind === "cgnat" &&
        MACOS_TUN_PATTERN.test(ifaceName) &&
        octets[3] === 1
      ) {
        skippedInterfaces.push(`${ifaceName} (${info.address})`);
        continue;
      }

      const url = formatCandidateUrl(protocol, info.address, options.port);
      const encrypted = protocol === "https" || kind === "tailscale";
      const candidate: NetworkAddressCandidate = {
        url,
        host: info.address,
        iface: ifaceName,
        kind,
        label: labelForCandidate(kind, ifaceName),
        defaultRoute: isDefaultRoute,
        encrypted,
      };

      // Default-route public IP gets promoted ahead of secondary private LANs
      const baseRank =
        kind === "public" && isDefaultRoute ? rankKind("lan_default") - 0.1 : rankKind(kind);

      scored.push({
        candidate,
        score: baseRank,
        preferredMatch: isPreferred,
      });
    }
  }

  scored.sort((a, b) => {
    if (a.preferredMatch !== b.preferredMatch) return a.preferredMatch ? -1 : 1;
    if (a.score !== b.score) return a.score - b.score;
    return a.candidate.url.localeCompare(b.candidate.url);
  });

  for (const item of scored) {
    if (preferredIface && !item.preferredMatch) {
      // Keep non-matching interfaces only as secondary fallbacks after the pinned interface
    }
    pushCandidate(item.candidate);
  }

  if (candidates.length === 0) {
    const loopbackUrl = formatCandidateUrl(protocol, "127.0.0.1", options.port);
    pushCandidate({
      url: loopbackUrl,
      host: "127.0.0.1",
      iface: "lo",
      kind: "loopback",
      label: labelForCandidate("loopback", "lo"),
      defaultRoute: false,
      encrypted: true,
    });
  }

  return {
    loopbackOnly: false,
    candidates,
    skippedInterfaces: [...new Set(skippedInterfaces)],
  };
}

/**
 * Discovers and ranks reachable addresses for a listening Vael service (`vaeld` or `vael-node`).
 * Performs zero-packet default-route probing and verifies ambiguous `utun*` Tailscale interfaces.
 */
export async function discoverHostAddresses(
  options: Omit<DiscoverHostAddressOptions, "defaultRouteIpv4" | "verifiedTailscaleIps">,
): Promise<DiscoveredHostAddresses> {
  if (!isWildcardBindHost(options.boundHost)) {
    return rankHostAddresses(options);
  }

  const nets = options.interfaces ?? os.networkInterfaces();
  let hasAmbiguousCgnat = false;
  for (const [ifaceName, entries] of Object.entries(nets)) {
    if (!entries || TAILSCALE_INTERFACE_PATTERN.test(ifaceName)) continue;
    for (const info of entries) {
      if (info.internal || info.family !== "IPv4") continue;
      const octets = parseIpv4Octets(info.address);
      if (octets && isCgnatIpv4(octets)) {
        hasAmbiguousCgnat = true;
        break;
      }
    }
    if (hasAmbiguousCgnat) break;
  }

  const [defaultRouteIpv4, verifiedTailscaleIps] = await Promise.all([
    detectDefaultRouteIpv4(),
    hasAmbiguousCgnat ? detectVerifiedTailscaleIps() : Promise.resolve(new Set<string>()),
  ]);

  return rankHostAddresses({
    ...options,
    interfaces: nets,
    defaultRouteIpv4,
    verifiedTailscaleIps,
  });
}

/**
 * Selects up to `maxAlts` alternate candidate URLs covering distinct network planes
 * (e.g. Tailscale + default-route LAN + secondary LAN/public) for compact multi-candidate URIs/QRs.
 */
export function selectAlternateCandidateUrls(
  candidates: readonly NetworkAddressCandidate[],
  primaryUrl: string,
  maxAlts = 3,
): string[] {
  const alts: string[] = [];
  const seenUrls = new Set<string>([primaryUrl]);
  const seenKinds = new Set<NetworkAddressKind>();

  const primary = candidates.find((c) => c.url === primaryUrl);
  if (primary) seenKinds.add(primary.kind);

  // First pass: prefer distinct network kinds (Tailscale vs default LAN vs public vs secondary LAN)
  for (const cand of candidates) {
    if (alts.length >= maxAlts) break;
    if (cand.kind === "loopback" || seenUrls.has(cand.url)) continue;
    if (!seenKinds.has(cand.kind)) {
      seenKinds.add(cand.kind);
      seenUrls.add(cand.url);
      alts.push(cand.url);
    }
  }

  // Second pass: fill remaining slots with next highest-ranked non-loopback candidates
  for (const cand of candidates) {
    if (alts.length >= maxAlts) break;
    if (cand.kind === "loopback" || seenUrls.has(cand.url)) continue;
    seenUrls.add(cand.url);
    alts.push(cand.url);
  }

  return alts;
}
