import crypto from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isLocalePreference } from "@vael/i18n";
import type {
  DesktopHubEntry,
  DesktopPrefsState,
  DesktopThemePreference,
  HubProbeResult,
} from "../../common/types.js";
import { normalizeHubUrl } from "../../common/utils/window.js";
import { defaultLocalHubUrl } from "./hub-probe.js";

export const LOCAL_HUB_ID = "hub_local";

export const DEFAULT_DESKTOP_PREFS: DesktopPrefsState = {
  closeToTray: true,
  keepLocalServiceOnQuit: false,
  reopenLastHubOnStartup: true,
  theme: "system",
  locale: "system",
  preferredEditor: "vscode",
};

function isDesktopThemePreference(value: unknown): value is DesktopThemePreference {
  return value === "system" || value === "dark" || value === "light";
}

export interface StartupHubResolutionInput {
  readonly forceLauncher: boolean;
  readonly reopenLastHubOnStartup: boolean;
  readonly lastActiveHubId: string | null;
  readonly hubs: readonly DesktopHubEntry[];
  readonly localProbeReachable: boolean;
  readonly localHubIncompatible: boolean;
  readonly probeRemoteHub?: (hub: DesktopHubEntry) => Promise<HubProbeResult>;
}

/**
 * Decides whether Desktop startup should open directly into a Hub workspace or fall back
 * to the Launcher:
 * - Honors `--launcher` and the `reopenLastHubOnStartup` preference.
 * - If the last active Hub is a saved remote Hub, probes it with a bounded timeout and
 *   opens straight into it when reachable (falling back to Launcher if offline/auth-gated).
 * - Otherwise preserves Attach-first behavior for a compatible local `vaeld`.
 */
export async function resolveStartupHubTarget(
  input: StartupHubResolutionInput,
): Promise<DesktopHubEntry | null> {
  if (input.forceLauncher || !input.reopenLastHubOnStartup) {
    return null;
  }

  const lastHub = input.lastActiveHubId
    ? (input.hubs.find((h) => h.id === input.lastActiveHubId) ?? null)
    : null;

  if (lastHub && lastHub.kind !== "local") {
    if (!input.probeRemoteHub) {
      return lastHub;
    }
    try {
      const probe = await input.probeRemoteHub(lastHub);
      if (probe.reachable) {
        return lastHub;
      }
    } catch {
      // Fall back cleanly to Launcher if the remote probe fails or times out.
    }
    return null;
  }

  const localEntry = input.hubs.find((h) => h.id === LOCAL_HUB_ID) ?? null;
  if (input.localProbeReachable && localEntry && !input.localHubIncompatible) {
    return localEntry;
  }

  return null;
}

export function createDefaultLocalHubEntry(url = defaultLocalHubUrl()): DesktopHubEntry {
  return {
    id: LOCAL_HUB_ID,
    label: "This Machine (Local Hub)",
    url,
    kind: "local",
    lastConnectedAt: null,
    lastVersion: null,
    lastLocalNodeId: null,
  };
}

interface PersistedDesktopConfig {
  readonly hubs: DesktopHubEntry[];
  readonly lastActiveHubId: string | null;
  readonly prefs: DesktopPrefsState;
}

function writeJsonAtomicSync(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export class DesktopConfigStore {
  private readonly filePath: string;

  constructor(userDataDir: string) {
    this.filePath = path.join(path.resolve(userDataDir), "vael-desktop.json");
  }

  load(): PersistedDesktopConfig {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedDesktopConfig>;
      const hubs: DesktopHubEntry[] = [];
      const seenIds = new Set<string>();
      if (Array.isArray(parsed.hubs)) {
        for (const item of parsed.hubs) {
          if (!item || typeof item !== "object") continue;
          const id = typeof item.id === "string" ? item.id.trim() : "";
          const url = typeof item.url === "string" ? normalizeHubUrl(item.url) : null;
          if (!id || !url || seenIds.has(id)) continue;
          seenIds.add(id);
          const nodeUrl =
            typeof item.nodeUrl === "string" && item.nodeUrl.trim()
              ? normalizeHubUrl(item.nodeUrl)
              : null;
          hubs.push({
            id,
            label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : url,
            url,
            kind: item.kind === "local" ? "local" : "remote",
            ...(nodeUrl ? { nodeUrl } : {}),
            lastConnectedAt: typeof item.lastConnectedAt === "number" ? item.lastConnectedAt : null,
            lastVersion: typeof item.lastVersion === "string" ? item.lastVersion : null,
            lastLocalNodeId: typeof item.lastLocalNodeId === "string" ? item.lastLocalNodeId : null,
          });
        }
      }
      if (!seenIds.has(LOCAL_HUB_ID)) {
        hubs.unshift(createDefaultLocalHubEntry());
      }
      const rawPrefs = parsed.prefs;
      const prefs: DesktopPrefsState = {
        closeToTray:
          typeof rawPrefs?.closeToTray === "boolean"
            ? rawPrefs.closeToTray
            : DEFAULT_DESKTOP_PREFS.closeToTray,
        keepLocalServiceOnQuit:
          typeof rawPrefs?.keepLocalServiceOnQuit === "boolean"
            ? rawPrefs.keepLocalServiceOnQuit
            : DEFAULT_DESKTOP_PREFS.keepLocalServiceOnQuit,
        reopenLastHubOnStartup:
          typeof rawPrefs?.reopenLastHubOnStartup === "boolean"
            ? rawPrefs.reopenLastHubOnStartup
            : DEFAULT_DESKTOP_PREFS.reopenLastHubOnStartup,
        theme: isDesktopThemePreference(rawPrefs?.theme)
          ? rawPrefs.theme
          : DEFAULT_DESKTOP_PREFS.theme,
        locale: isLocalePreference(rawPrefs?.locale)
          ? rawPrefs.locale
          : DEFAULT_DESKTOP_PREFS.locale,
        preferredEditor:
          typeof rawPrefs?.preferredEditor === "string" && rawPrefs.preferredEditor.trim()
            ? rawPrefs.preferredEditor.trim()
            : DEFAULT_DESKTOP_PREFS.preferredEditor,
      };
      return {
        hubs,
        lastActiveHubId:
          typeof parsed.lastActiveHubId === "string" && seenIds.has(parsed.lastActiveHubId)
            ? parsed.lastActiveHubId
            : null,
        prefs,
      };
    } catch {
      return {
        hubs: [createDefaultLocalHubEntry()],
        lastActiveHubId: null,
        prefs: { ...DEFAULT_DESKTOP_PREFS },
      };
    }
  }

  save(config: PersistedDesktopConfig): void {
    writeJsonAtomicSync(this.filePath, config);
  }
}
