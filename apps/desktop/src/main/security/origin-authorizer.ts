import type { AuthorizeContext as IpcAuthorizeContext } from "@sovea/electron-ipc-service/main";
import type { AuthorizationContext as MirelAuthorizeContext } from "@sovea/mirel/main";
import { LAUNCHER_ORIGIN } from "../../common/constants/window.js";
import { ADMIN_ONLY_IPC_CHANNELS, HUB_ALLOWED_IPC_CHANNELS } from "../../common/ipc-schema.js";
import { extractOrigin } from "../../common/utils/window.js";

export type SenderOriginRole = "launcher" | "hub" | "untrusted";

export interface OriginAuthorizerOptions {
  /** Optional Vite dev server origin (`http://localhost:5173`) trusted as Launcher in dev mode. */
  readonly devLauncherUrl?: string | undefined;
  /** Returns the currently registered trusted Hub origins (`http(s)://host:port`). */
  readonly getTrustedHubOrigins: () => ReadonlySet<string>;
}

/**
 * Unified dynamic Origin authorization policy shared between `@sovea/electron-ipc-service`
 * and `@sovea/mirel`.
 *
 * Security invariants:
 * - `app://page` (and Vite dev server during local dev) has Launcher admin privileges.
 * - Registered Hub origins receive ONLY the narrow `host:*` IPC capabilities (no admin IPC, no Mirel access).
 * - Any other origin is unconditionally denied across both IPC and Mirel.
 */
export class OriginAuthorizer {
  private readonly launcherOrigins: ReadonlySet<string>;
  private readonly getTrustedHubOrigins: () => ReadonlySet<string>;

  constructor(options: OriginAuthorizerOptions) {
    const origins = new Set<string>([LAUNCHER_ORIGIN]);
    const devOrigin = extractOrigin(options.devLauncherUrl);
    if (devOrigin) {
      origins.add(devOrigin);
    }
    this.launcherOrigins = origins;
    this.getTrustedHubOrigins = options.getTrustedHubOrigins;
  }

  classifyUrl(url: string | null | undefined): SenderOriginRole {
    const origin = extractOrigin(url);
    if (!origin) return "untrusted";
    if (this.launcherOrigins.has(origin)) return "launcher";
    if (this.getTrustedHubOrigins().has(origin)) return "hub";
    return "untrusted";
  }

  isTrustedNavigationUrl(url: string | null | undefined): boolean {
    return this.classifyUrl(url) !== "untrusted";
  }

  authorizeIpc(ctx: Pick<IpcAuthorizeContext, "action" | "channel" | "event">): boolean {
    const senderUrl = ctx.event.senderFrame?.url;
    const role = this.classifyUrl(senderUrl);
    if (role === "untrusted") return false;

    if (ctx.action !== "request") {
      // Renderer-to-renderer routing and renderer-initiated broadcasts remain disabled in Phase 1.
      return false;
    }

    if (role === "launcher") {
      return ADMIN_ONLY_IPC_CHANNELS.has(ctx.channel) || HUB_ALLOWED_IPC_CHANNELS.has(ctx.channel);
    }

    // Trusted Hub origin: narrow HostBridge channels only.
    return HUB_ALLOWED_IPC_CHANNELS.has(ctx.channel);
  }

  authorizeMirel(ctx: Pick<MirelAuthorizeContext, "url" | "type">): boolean {
    // Allow cleanup requests regardless of navigation transition so disconnecting windows release leases cleanly.
    if (ctx.type === "UNSUBSCRIBE" || ctx.type === "CANCEL_ACTION") {
      return true;
    }
    // Only the desktop-owned Launcher UI directly accesses Mirel stores.
    return this.classifyUrl(ctx.url) === "launcher";
  }
}
