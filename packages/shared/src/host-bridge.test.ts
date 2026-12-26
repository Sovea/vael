import { describe, expect, it } from "vitest";
import {
  DEFAULT_HOST_WINDOW_CHROME_STATE,
  HOST_BRIDGE_PROTOCOL_VERSION,
  type HostBridge,
  isHostBridge,
} from "./host-bridge.js";

function makeValidBridge(): HostBridge {
  return {
    protocolVersion: HOST_BRIDGE_PROTOCOL_VERSION,
    capabilities: {
      kind: "electron",
      platform: "macos",
      customTitlebar: true,
      nativeNotifications: true,
      nativeBadge: true,
      nativeDirectoryPicker: true,
      nativeFileDropPath: true,
      openInExternalApp: true,
      multiHubManagement: true,
      skipWebServiceWorker: true,
    },
    getChromeState: () => DEFAULT_HOST_WINDOW_CHROME_STATE,
    subscribeChromeState: () => () => {},
    subscribeNavigation: () => () => {},
    openExternalUrl: async () => {},
    notify: async () => {},
    setBadgeCount: async () => {},
  };
}

describe("host-bridge contract", () => {
  it("accepts a structurally valid HostBridge object", () => {
    expect(isHostBridge(makeValidBridge())).toBe(true);
  });

  it("rejects null, primitives, invalid protocol versions, and missing methods or capabilities", () => {
    expect(isHostBridge(null)).toBe(false);
    expect(isHostBridge(undefined)).toBe(false);
    expect(isHostBridge("electron")).toBe(false);
    expect(isHostBridge({})).toBe(false);

    const badVersion = { ...makeValidBridge(), protocolVersion: 0 };
    expect(isHostBridge(badVersion)).toBe(false);

    const badKind = {
      ...makeValidBridge(),
      capabilities: { ...makeValidBridge().capabilities, kind: "tauri" },
    };
    expect(isHostBridge(badKind)).toBe(false);

    const missingCap = {
      ...makeValidBridge(),
      capabilities: {
        ...makeValidBridge().capabilities,
        skipWebServiceWorker: "yes",
      },
    };
    expect(isHostBridge(missingCap)).toBe(false);

    const missingMethod = { ...makeValidBridge(), notify: undefined };
    expect(isHostBridge(missingMethod)).toBe(false);
  });
});
