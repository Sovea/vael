import type { MirelBridge } from "@sovea/mirel";
import type { HostPlatform, HostTitleBarThemeInput } from "@vael/shared";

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
  /** Optional direct Node endpoint URL for `Mount as Node` (e.g. LAN/Tailscale when Panel sits behind SSO). */
  readonly nodeUrl?: string | null;
  readonly hasStoredToken?: boolean;
  readonly hasProxyHeaders?: boolean;
  /** Non-secret header names currently stored in OS Keychain for this Hub (values never leave Main). */
  readonly proxyHeaderNames?: string[];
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

export type DesktopThemePreference = "system" | "dark" | "light";

export interface DesktopPrefsState {
  readonly closeToTray: boolean;
  readonly keepLocalServiceOnQuit: boolean;
  readonly reopenLastHubOnStartup: boolean;
  readonly theme: DesktopThemePreference;
  readonly locale: string;
  readonly preferredEditor: string;
}

export type HubProbeStatus =
  | "ready"
  | "auth_required"
  | "tls_untrusted"
  | "not_vael_or_auth"
  | "unreachable";

export type HubAuthHint =
  | "sso_redirect"
  | "http_basic"
  | "waf_or_forbidden"
  | "html_response"
  | null;

export interface HubProbeResult {
  readonly reachable: boolean;
  readonly status: HubProbeStatus;
  readonly authRequired: boolean;
  readonly authHint: HubAuthHint;
  readonly url: string;
  /** Canonical origin after following safe same-host redirects (e.g. `http://` -> `https://`). */
  readonly resolvedUrl: string;
  readonly redirectTarget: string | null;
  readonly httpStatus: number | null;
  readonly latencyMs: number | null;
  readonly appVersion: string | null;
  readonly protocolVersion: number | null;
  readonly localNodeId: string | null;
  readonly mode: "embedded" | "hub-only" | null;
  readonly tlsEnabled: boolean;
  readonly error: string | null;
}

export interface UpdateHubTransportInput {
  readonly hubId: string;
  /** Optional direct endpoint URL for `Mount as Node`; pass `null` or `""` to clear. */
  readonly nodeUrl?: string | null;
  /**
   * Custom HTTP headers stored encrypted in OS Keychain and scoped strictly to this Hub origin.
   * Pass `null` or `{}` to remove stored proxy headers; omit to keep existing headers unchanged.
   */
  readonly proxyHeaders?: Record<string, string> | null;
}

export interface AuthenticateHubResult {
  readonly authenticated: boolean;
  readonly probe?: HubProbeResult;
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
  readonly brandCli: string;
  readonly defaultHubPort: number;
  readonly mirel: MirelBridge;
  probeHub(url: string, hubId?: string): Promise<HubProbeResult>;
  probeLocalHub(): Promise<HubProbeResult>;
  startLocalHub(input: StartLocalHubInput): Promise<void>;
  stopLocalHub(): Promise<void>;
  upgradeLocalService(): Promise<UpgradeLocalServiceResult>;
  enableLocalNodeForHub(input: EnableLocalNodeForHubInput): Promise<void>;
  disableLocalNode(): Promise<void>;
  addHub(input: AddHubInput): Promise<DesktopHubEntry>;
  removeHub(hubId: string): Promise<void>;
  connectHub(hubId: string): Promise<void>;
  authenticateHub(hubId: string): Promise<AuthenticateHubResult>;
  clearHubSession(hubId: string): Promise<void>;
  updateHubTransport(input: UpdateHubTransportInput): Promise<DesktopHubEntry>;
  openNewWindow(hubId?: string): Promise<void>;
  setHubToken(input: SetHubTokenInput): Promise<void>;
  deleteHubToken(hubId: string): Promise<void>;
  trustPendingCertificate(): Promise<void>;
  dismissPendingCertificate(): Promise<void>;
  revokeCertificate(origin: string): Promise<void>;
  exportLocalHubBundle(): Promise<ExportHubBundleUiResult>;
  migrateLocalHubToRemote(input: MigrateHubToRemoteInput): Promise<MigrateHubToRemoteResult>;
  openExternalUrl(url: string): Promise<void>;
  setTitleBarTheme(input: HostTitleBarThemeInput): Promise<void>;
}
