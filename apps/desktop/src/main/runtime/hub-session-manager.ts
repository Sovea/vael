import { sanitizeCustomHttpHeaders } from "@vael/shared";
import { type Session, session } from "electron";
import { extractOrigin, hubPartitionName } from "../../common/utils/window.js";

export interface HubSessionManagerOptions {
  /** Reads stored per-Hub custom proxy headers (encrypted in OS Keychain). */
  readonly getHubProxyHeaders: (hubId: string) => Record<string, string> | null;
}

interface ManagedHubSessionState {
  readonly partition: string;
  readonly electronSession: Session;
  registeredOrigin: string | null;
}

/**
 * Manages isolated Electron persistent sessions (`persist:vael-hub-<id>`) for each registered Hub.
 *
 * Guarantees:
 * - Cookies, localStorage, WAF clearances, and SSO sessions never bleed across different Hubs.
 * - Custom proxy headers (e.g. Cloudflare Access Service Token, HTTP Basic Auth, custom gateway
 *   secrets) are injected via `webRequest.onBeforeSendHeaders` strictly scoped to `<hubOrigin>/*`
 *   so credentials NEVER leak to third-party origins or OAuth redirect domains.
 * - `fetchForHub()` executes through the Hub's Electron session (`session.fetch`), sharing cookies,
 *   OS system proxy/PAC rules, OS root CAs, and TOFU trusted LAN certificates with workspace windows.
 */
export class HubSessionManager {
  private readonly sessionsByHubId = new Map<string, ManagedHubSessionState>();

  constructor(private readonly options: HubSessionManagerOptions) {}

  getPartitionForHub(hubId: string): string {
    return hubPartitionName(hubId);
  }

  getSessionForHub(hubId: string, hubUrl?: string): Session {
    let record = this.sessionsByHubId.get(hubId);
    if (!record) {
      const partition = this.getPartitionForHub(hubId);
      const electronSession = session.fromPartition(partition);
      record = {
        partition,
        electronSession,
        registeredOrigin: null,
      };
      this.sessionsByHubId.set(hubId, record);
    }
    if (hubUrl) {
      this.syncHubHeaders(hubId, hubUrl);
    }
    return record.electronSession;
  }

  /**
   * Re-binds the origin-scoped `onBeforeSendHeaders` listener for a Hub whenever its URL or
   * Keychain-stored proxy headers change.
   */
  syncHubHeaders(hubId: string, hubUrl: string): void {
    const record = this.sessionsByHubId.get(hubId) ?? {
      partition: this.getPartitionForHub(hubId),
      electronSession: session.fromPartition(this.getPartitionForHub(hubId)),
      registeredOrigin: null,
    };
    this.sessionsByHubId.set(hubId, record);

    const origin = extractOrigin(hubUrl);
    record.registeredOrigin = origin;

    const rawHeaders = this.options.getHubProxyHeaders(hubId);
    const proxyHeaders = sanitizeCustomHttpHeaders(rawHeaders);
    const headerEntries = Object.entries(proxyHeaders);

    if (!origin || headerEntries.length === 0) {
      record.electronSession.webRequest.onBeforeSendHeaders(null);
      return;
    }

    const wsOrigin = origin.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
    const urls = [`${origin}/*`, `${wsOrigin}/*`];

    record.electronSession.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
      const reqOrigin = extractOrigin(
        details.url.replace(/^ws:\/\//i, "http://").replace(/^wss:\/\//i, "https://"),
      );
      if (reqOrigin !== origin) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }

      const nextHeaders: Record<string, string> = { ...details.requestHeaders };
      const existingLower = new Map<string, string>();
      for (const existingKey of Object.keys(nextHeaders)) {
        existingLower.set(existingKey.toLowerCase(), existingKey);
      }

      for (const [name, value] of headerEntries) {
        const lower = name.toLowerCase();
        // Never overwrite an explicit Vael Bearer Authorization header with proxy Authorization
        // unless no Authorization header was sent on the request.
        if (lower === "authorization" && existingLower.has("authorization")) {
          const existingKey = existingLower.get("authorization");
          const existingVal = existingKey ? nextHeaders[existingKey] : undefined;
          if (existingVal && /^Bearer\s+/i.test(existingVal)) {
            continue;
          }
        }
        const prevKey = existingLower.get(lower);
        if (prevKey && prevKey !== name) {
          delete nextHeaders[prevKey];
        }
        nextHeaders[name] = value;
        existingLower.set(lower, name);
      }

      callback({ requestHeaders: nextHeaders });
    });
  }

  /**
   * Returns a `fetch`-compatible function bound to the Hub's isolated Electron session.
   * For ad-hoc probes of an unregistered URL, uses Electron's default session `net.fetch`
   * behavior (inheriting OS proxy, CAs, and TOFU trust without polluting Hub partitions).
   */
  createFetchForHub(hubId?: string, hubUrl?: string): typeof fetch {
    const targetSession = hubId ? this.getSessionForHub(hubId, hubUrl) : session.defaultSession;
    return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      targetSession.fetch(input as string | Request, init)) as typeof fetch;
  }

  /**
   * Clears cookies, auth cache, and storage for a single Hub partition without affecting other Hubs.
   */
  async clearHubSession(hubId: string): Promise<void> {
    const targetSession = this.getSessionForHub(hubId);
    await targetSession.clearAuthCache();
    await targetSession.clearStorageData({
      storages: ["cookies", "localstorage", "shadercache", "cachestorage", "serviceworkers"],
    });
  }

  async disposeHub(hubId: string): Promise<void> {
    const record = this.sessionsByHubId.get(hubId);
    if (record) {
      record.electronSession.webRequest.onBeforeSendHeaders(null);
      await this.clearHubSession(hubId).catch(() => {});
      this.sessionsByHubId.delete(hubId);
    } else {
      const orphan = session.fromPartition(this.getPartitionForHub(hubId));
      await orphan.clearAuthCache().catch(() => {});
      await orphan.clearStorageData({ storages: ["cookies", "localstorage"] }).catch(() => {});
    }
  }
}
