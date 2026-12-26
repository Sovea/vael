import { describe, expect, it } from "vitest";
import { LAUNCHER_ORIGIN } from "../src/common/constants/window.js";
import { OriginAuthorizer } from "../src/main/security/origin-authorizer.js";

function makeEvent(url: string | undefined) {
  return {
    senderFrame: url ? { url } : null,
  } as unknown as Parameters<OriginAuthorizer["authorizeIpc"]>[0]["event"];
}

describe("OriginAuthorizer", () => {
  const trustedOrigins = new Set<string>(["http://127.0.0.1:7420", "https://mac-mini.ts.net"]);
  const authorizer = new OriginAuthorizer({
    devLauncherUrl: "http://localhost:5173/index.html",
    getTrustedHubOrigins: () => trustedOrigins,
  });

  it("classifies app://page, dev launcher, trusted hubs, and untrusted origins", () => {
    expect(authorizer.classifyUrl(`${LAUNCHER_ORIGIN}/index.html`)).toBe("launcher");
    expect(authorizer.classifyUrl("http://localhost:5173/")).toBe("launcher");
    expect(authorizer.classifyUrl("http://127.0.0.1:7420/?task=tsk_1")).toBe("hub");
    expect(authorizer.classifyUrl("https://mac-mini.ts.net/")).toBe("hub");
    expect(authorizer.classifyUrl("https://evil.example/")).toBe("untrusted");
    expect(authorizer.classifyUrl("file:///etc/passwd")).toBe("untrusted");
    expect(authorizer.classifyUrl(undefined)).toBe("untrusted");
  });

  it("grants launcher admin + host IPC, restricts hubs to host IPC only, and denies untrusted origins", () => {
    expect(
      authorizer.authorizeIpc({
        action: "request",
        channel: "admin:addHub",
        event: makeEvent(`${LAUNCHER_ORIGIN}/index.html`),
      }),
    ).toBe(true);
    expect(
      authorizer.authorizeIpc({
        action: "request",
        channel: "host:notify",
        event: makeEvent(`${LAUNCHER_ORIGIN}/index.html`),
      }),
    ).toBe(true);

    // Hub origin: host:* allowed, admin:* forbidden
    expect(
      authorizer.authorizeIpc({
        action: "request",
        channel: "host:notify",
        event: makeEvent("http://127.0.0.1:7420/"),
      }),
    ).toBe(true);
    expect(
      authorizer.authorizeIpc({
        action: "request",
        channel: "admin:addHub",
        event: makeEvent("http://127.0.0.1:7420/"),
      }),
    ).toBe(false);

    // Untrusted origin: everything forbidden
    expect(
      authorizer.authorizeIpc({
        action: "request",
        channel: "host:notify",
        event: makeEvent("https://evil.example/"),
      }),
    ).toBe(false);

    // Renderer-initiated broadcast / routing disabled
    expect(
      authorizer.authorizeIpc({
        action: "broadcast",
        channel: "focusTask",
        event: makeEvent(`${LAUNCHER_ORIGIN}/index.html`),
      }),
    ).toBe(false);
  });

  it("restricts Mirel stores to launcher origin while allowing UNSUBSCRIBE/CANCEL_ACTION cleanup", () => {
    expect(
      authorizer.authorizeMirel({
        url: `${LAUNCHER_ORIGIN}/index.html`,
        type: "SUBSCRIBE",
      }),
    ).toBe(true);
    expect(
      authorizer.authorizeMirel({
        url: "http://127.0.0.1:7420/",
        type: "SUBSCRIBE",
      }),
    ).toBe(false);
    expect(
      authorizer.authorizeMirel({
        url: "http://127.0.0.1:7420/",
        type: "ACTION",
      }),
    ).toBe(false);
    expect(
      authorizer.authorizeMirel({
        url: "http://127.0.0.1:7420/",
        type: "UNSUBSCRIBE",
      }),
    ).toBe(true);
    expect(
      authorizer.authorizeMirel({
        url: "https://evil.example/",
        type: "CANCEL_ACTION",
      }),
    ).toBe(true);
  });
});
