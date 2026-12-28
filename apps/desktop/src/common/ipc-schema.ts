import type {
  HostLifecycleEvent,
  HostNotificationInput,
  HostOpenInEditorInput,
  HostTitleBarThemeInput,
  HostWindowChromeState,
} from "@vael/shared";
import type {
  AddHubInput,
  AuthenticateHubResult,
  DesktopHubEntry,
  EnableLocalNodeForHubInput,
  ExportHubBundleUiResult,
  HubProbeResult,
  MigrateHubToRemoteInput,
  MigrateHubToRemoteResult,
  SetHubTokenInput,
  StartLocalHubInput,
  UpdateHubTransportInput,
  UpgradeLocalServiceResult,
} from "./types.js";

/**
 * Strongly-typed IPC contract for `@sovea/electron-ipc-service`.
 *
 * Channel privilege tiers (enforced at runtime by `OriginAuthorizer`):
 * - `admin:*` channels: restricted strictly to the desktop-owned `app://page` Launcher UI.
 * - `host:*` channels: allowed for both `app://page` and user-registered trusted Hub origins.
 */
export interface DesktopIpcSchema {
  main: {
    requests: {
      "admin:probeHub": (url: string, hubId?: string) => HubProbeResult;
      "admin:probeLocalHub": () => HubProbeResult;
      "admin:startLocalHub": (input: StartLocalHubInput) => void;
      "admin:stopLocalHub": () => void;
      "admin:upgradeLocalService": () => UpgradeLocalServiceResult;
      "admin:enableLocalNodeForHub": (input: EnableLocalNodeForHubInput) => void;
      "admin:disableLocalNode": () => void;
      "admin:addHub": (input: AddHubInput) => DesktopHubEntry;
      "admin:removeHub": (hubId: string) => void;
      "admin:connectHub": (hubId: string) => void;
      "admin:authenticateHub": (hubId: string) => AuthenticateHubResult;
      "admin:clearHubSession": (hubId: string) => void;
      "admin:updateHubTransport": (input: UpdateHubTransportInput) => DesktopHubEntry;
      "admin:openNewWindow": (hubId?: string) => void;
      "admin:setHubToken": (input: SetHubTokenInput) => void;
      "admin:deleteHubToken": (hubId: string) => void;
      "admin:trustPendingCertificate": () => void;
      "admin:dismissPendingCertificate": () => void;
      "admin:revokeCertificate": (origin: string) => void;
      "admin:exportLocalHubBundle": () => ExportHubBundleUiResult;
      "admin:migrateLocalHubToRemote": (input: MigrateHubToRemoteInput) => MigrateHubToRemoteResult;
      "host:getChromeState": () => HostWindowChromeState;
      "host:openExternalUrl": (url: string) => void;
      "host:notify": (input: HostNotificationInput) => void;
      "host:setBadgeCount": (count: number) => void;
      "host:openHubSwitcher": () => void;
      "host:pickLocalDirectory": (options?: { readonly title?: string }) => string | null;
      "host:revealInFileManager": (absolutePath: string) => void;
      "host:openInEditor": (input: HostOpenInEditorInput) => void;
      "host:openInTerminal": (absolutePath: string) => void;
      "host:reauthenticate": () => boolean;
      "host:setTitleBarTheme": (input: HostTitleBarThemeInput) => void;
      "host:getLocale": () => string;
      "host:setLocale": (preference: string) => void;
    };
  };
  renderer: {
    events: {
      lifecycleChanged: (event: HostLifecycleEvent) => void;
      localeChanged: (preference: string) => void;
    };
  };
  renderers: {
    workspace: {
      key: string;
      events: {
        focusTask: (taskId: string) => void;
        chromeChanged: (state: HostWindowChromeState) => void;
      };
    };
  };
  scopes: {
    hub: string;
  };
}

export const HUB_ALLOWED_IPC_CHANNELS: ReadonlySet<string> = new Set([
  "host:getChromeState",
  "host:openExternalUrl",
  "host:notify",
  "host:setBadgeCount",
  "host:openHubSwitcher",
  "host:pickLocalDirectory",
  "host:revealInFileManager",
  "host:openInEditor",
  "host:openInTerminal",
  "host:reauthenticate",
  "host:setTitleBarTheme",
  "host:getLocale",
  "host:setLocale",
]);

export const ADMIN_ONLY_IPC_CHANNELS: ReadonlySet<string> = new Set([
  "admin:probeHub",
  "admin:probeLocalHub",
  "admin:startLocalHub",
  "admin:stopLocalHub",
  "admin:upgradeLocalService",
  "admin:enableLocalNodeForHub",
  "admin:disableLocalNode",
  "admin:addHub",
  "admin:removeHub",
  "admin:connectHub",
  "admin:authenticateHub",
  "admin:clearHubSession",
  "admin:updateHubTransport",
  "admin:openNewWindow",
  "admin:setHubToken",
  "admin:deleteHubToken",
  "admin:trustPendingCertificate",
  "admin:dismissPendingCertificate",
  "admin:revokeCertificate",
  "admin:exportLocalHubBundle",
  "admin:migrateLocalHubToRemote",
]);
