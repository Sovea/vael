import type { MirelBridge } from "@sovea/mirel";
import type { HostPlatform } from "@vael/shared";

export type HubKind = "local" | "remote";

export type DesktopRoleSummary = "panel-only" | "panel-node" | "all-in-one" | "panel-server";

export type LocalHubStatus =
  | "unknown"
  | "probing"
  | "starting"
  | "attached"
  | "managed"
  | "unavailable"
  | "error";

export type LocalNodeStatus = "idle" | "embedded_in_server" | "starting" | "managed" | "error";

export interface DesktopHubEntry {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly kind: HubKind;
  readonly hasStoredToken?: boolean;
  readonly lastConnectedAt: number | null;
  readonly lastVersion: string | null;
  readonly lastLocalNodeId: string | null;
}

export interface DesktopTrustedCert {
  readonly origin: string;
  readonly fingerprint: string;
  readonly subjectName: string;
  readonly issuerName: string;
  readonly validExpiry: number;
  readonly trustedAt: number;
}

export interface DesktopPendingCert {
  readonly origin: string;
  readonly fingerprint: string;
  readonly subjectName: string;
  readonly issuerName: string;
  readonly validExpiry: number;
  readonly mismatch: boolean;
  readonly previousFingerprint: string | null;
}

export interface DesktopRuntimeState {
  readonly roleSummary: DesktopRoleSummary;
  readonly localHubStatus: LocalHubStatus;
  readonly localHubSource: "external" | "managed" | null;
  readonly localHubUrl: string;
  readonly localHubVersion: string | null;
  readonly bundledVersion: string | null;
  readonly localHubUpdateAvailable: boolean;
  readonly localHubIncompatible: boolean;
  readonly localHubIncompatibilityReason: string | null;
  readonly localNodeId: string | null;
  readonly localHubMode: "embedded" | "hub-only" | null;
  readonly localNodeStatus: LocalNodeStatus;
  readonly localNodeTargetHubUrl: string | null;
  readonly localNodeError: string | null;
  readonly sidecarKind: "bundled" | "monorepo" | "none";
  readonly sidecarAvailable: boolean;
  readonly upgradingLocalService: boolean;
  readonly keychainAvailable: boolean;
  readonly trustedCerts: DesktopTrustedCert[];
  readonly pendingCert: DesktopPendingCert | null;
  readonly globalShortcut: string | null;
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

export interface StartLocalHubInput {
  readonly includeLocalNode: boolean;
}

export interface EnableLocalNodeForHubInput {
  readonly hubId: string;
  readonly pairingCode?: string;
  readonly hubToken?: string;
}

export interface UpgradeLocalServiceResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface SetHubTokenInput {
  readonly hubId: string;
  readonly token: string;
}

export interface ExportHubBundleUiResult {
  readonly canceled: boolean;
  readonly savedPath: string | null;
  readonly bytes: number;
  readonly sourceNodeId: string | null;
  readonly remappedFromLegacy: boolean;
}

export interface MigrateHubToRemoteInput {
  readonly targetHubId: string;
  readonly handoffCode?: string;
  readonly force?: boolean;
  readonly autoReattachNode?: boolean;
}

export interface MigrateHubToRemoteResult {
  readonly targetHubUrl: string;
  readonly importedSourceNodeId: string | null;
  readonly newMachineNodeId: string;
  readonly promotedExistingNode: boolean;
  readonly reattachPairingCode: string;
  readonly reattachCommand: string;
  readonly tasksImported: number;
  readonly reposImported: number;
  readonly nodesImported: number;
  readonly attachmentsRestored: number;
  readonly reloaded: boolean;
  readonly restartRequired: boolean;
  readonly autoReattachedNode: boolean;
}

export interface DesktopAdminApi {
  readonly platform: HostPlatform;
  readonly appVersion: string;
  readonly brandName: string;
  readonly defaultHubPort: number;
  readonly mirel: MirelBridge;
  probeHub(url: string): Promise<HubProbeResult>;
  probeLocalHub(): Promise<HubProbeResult>;
  startLocalHub(input: StartLocalHubInput): Promise<void>;
  stopLocalHub(): Promise<void>;
  upgradeLocalService(): Promise<UpgradeLocalServiceResult>;
  enableLocalNodeForHub(input: EnableLocalNodeForHubInput): Promise<void>;
  disableLocalNode(): Promise<void>;
  addHub(input: AddHubInput): Promise<DesktopHubEntry>;
  removeHub(hubId: string): Promise<void>;
  connectHub(hubId: string): Promise<void>;
  openNewWindow(hubId?: string): Promise<void>;
  setHubToken(input: SetHubTokenInput): Promise<void>;
  deleteHubToken(hubId: string): Promise<void>;
  trustPendingCertificate(): Promise<void>;
  dismissPendingCertificate(): Promise<void>;
  revokeCertificate(origin: string): Promise<void>;
  exportLocalHubBundle(): Promise<ExportHubBundleUiResult>;
  migrateLocalHubToRemote(input: MigrateHubToRemoteInput): Promise<MigrateHubToRemoteResult>;
  openExternalUrl(url: string): Promise<void>;
}
