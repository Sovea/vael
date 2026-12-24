import { afterEach, describe, expect, it, vi } from "vitest";
import { registerDingTalk } from "../src/dingtalk/registration.js";

const wait = vi.hoisted(() => vi.fn(async (_ms: number) => {}));
vi.mock("node:timers/promises", () => ({ setTimeout: wait }));
const begin = {
  device_code: "private-code",
  verification_uri_complete: "https://open.dingtalk.com/scan?code=visible",
  interval: 4,
  expires_in: 3600,
};
const ok = (data: Record<string, unknown>) => Response.json({ errcode: 0, ...data });
const start = () =>
  vi
    .fn()
    .mockResolvedValueOnce(ok({ nonce: "private-nonce" }))
    .mockResolvedValueOnce(ok(begin));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Platform application registration", () => {
  it("uses the configured source, keeps device credentials private and respects the poll interval", async () => {
    const request = start()
      .mockResolvedValueOnce(ok({ status: "WAITING" }))
      .mockResolvedValueOnce(
        ok({
          status: "SUCCESS",
          client_id: "app",
          client_secret: "channel-secret",
        }),
      );
    vi.stubGlobal("fetch", request);
    const send = vi.fn();
    await registerDingTalk("assigned-source", send);
    expect(
      request.mock.calls.map(([url, options]) => [url, JSON.parse(options.body), options.redirect]),
    ).toEqual([
      ["https://oapi.dingtalk.com/app/registration/init", { source: "assigned-source" }, "error"],
      ["https://oapi.dingtalk.com/app/registration/begin", { nonce: "private-nonce" }, "error"],
      ...Array(2).fill([
        "https://oapi.dingtalk.com/app/registration/poll",
        { device_code: "private-code" },
        "error",
      ]),
    ]);
    expect(wait.mock.calls).toEqual([[4000], [4000]]);
    expect(send.mock.calls[0]?.[0]).toEqual({
      type: "registration",
      verificationUrl: begin.verification_uri_complete,
      expiresAt: expect.any(Number),
    });
    expect(send.mock.calls[0]?.[0].expiresAt).toBeLessThanOrEqual(Date.now() + 180000);
    expect(send.mock.calls[1]?.[0]).toEqual({
      type: "registered",
      clientId: "app",
      clientSecret: "channel-secret",
    });
  });

  it.each(["EXPIRED", "FAIL"])("stops after %s", async (status) => {
    vi.stubGlobal("fetch", start().mockResolvedValueOnce(ok({ status })));
    const send = vi.fn();
    await registerDingTalk("assigned", send);
    expect(send).toHaveBeenLastCalledWith({
      type: "registrationEnded",
      status: status === "EXPIRED" ? "expired" : "failed",
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not expose an untrusted QR redirect", async () => {
    const send = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(ok({ nonce: "nonce" }))
        .mockResolvedValueOnce(
          ok({
            ...begin,
            verification_uri_complete: "https://dingtalk.com.invalid/register",
          }),
        ),
    );
    await expect(registerDingTalk("assigned", send)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});
