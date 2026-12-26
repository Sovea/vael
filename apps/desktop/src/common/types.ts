import type { MirelBridge } from "@sovea/mirel";
import type { HostPlatform } from "@vael/shared";

export type HubKind = "local" | "remote";

export interface DesktopHubEntry {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly kind: HubKind;
  readonly lastConnectedAt: number | null;
  readonly lastVersion: string | null;
  readonly lastLocalNodeId: string | null;
}

export type LocalHubStatus = "unknown" | "probing" | "attached" | "unavailable";

export interface DesktopRuntimeState {
  readonly localHubStatus: LocalHubStatus;
  readonly localHubUrl: string;
  readonly localHubVersion: string | null;
  readonly localNodeId: string | null;
  readonly localHubMode: "embedded" | "hub-only" | null;
  readonly lastCheckedAt: number | null;
  readonly lastError: string | null;
}

export interface DesktopHubsState {
  readonly hubs: DesktopHubEntry[];
  readonly activeHubId: string | null;
  readonly activeWindowMode: "launcher" | "hub";
  readonly probing: boolean;
  readonly lastError: string | null;
}

export interface DesktopPrefsState {
  readonly closeToTray: boolean;
  readonly keepLocalServiceOnQuit: boolean;
  readonly preferredEditor: string;
}

export interface HubProbeResult {
  readonly reachable: boolean;
  readonly url: string;
  readonly latencyMs: number | null;
  readonly appVersion: string | null;
  readonly protocolVersion: number | null;
  readonly localNodeId: string | null;
  readonly mode: "embedded" | "hub-only" | null;
  readonly tlsEnabled: boolean;
  readonly error: string | null;
}

export interface AddHubInput {
  readonly label: string;
  readonly url: string;
  readonly kind?: HubKind;
}

export interface DesktopAdminApi {
  readonly platform: HostPlatform;
  readonly appVersion: string;
  readonly brandName: string;
  readonly defaultHubPort: number;
  readonly mirel: MirelBridge;
  probeHub(url: string): Promise<HubProbeResult>;
  probeLocalHub(): Promise<HubProbeResult>;
  addHub(input: AddHubInput): Promise<DesktopHubEntry>;
  removeHub(hubId: string): Promise<void>;
  connectHub(hubId: string): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
}
