import { afterEach, expect, it, vi } from "vitest";
import { scanDingTalk } from "../src/bot-scan.js";
import { VaelHttpClient } from "../src/client.js";

const sleep = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("node:timers/promises", () => ({ setTimeout: sleep }));
const client = new VaelHttpClient({ baseUrl: "https://example.invalid" });
const id = "qr-1";
const challenge = {
  id,
  status: "waiting",
  verificationUrl: "https://login.dingtalk.com/test?secret=one-time",
  expiresAt: Date.now() + 60000,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sleep.mockReset();
});

it("renders a QR code locally once and returns the new connection without printing a URL", async () => {
  const output = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const connection = { id: "paired-bot" };
  const api = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id, status: "starting" }))
    .mockResolvedValueOnce(Response.json(challenge))
    .mockResolvedValueOnce(Response.json(challenge))
    .mockResolvedValueOnce(Response.json({ id, status: "connected", connection }));
  vi.stubGlobal("fetch", api);
  expect(await scanDingTalk(client)).toEqual(connection);
  expect(sleep.mock.calls).toHaveLength(3);
  const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
  expect(text.match(/Scan with DingTalk/g)).toHaveLength(1);
  expect(text).toContain("█");
  expect(text).not.toContain("one-time");
  expect(api.mock.calls.map(([url]) => url)).toEqual([
    "https://example.invalid/api/bots/scan",
    ...Array(3).fill("https://example.invalid/api/bots/scan/qr-1"),
  ]);
});

it("cancels the registration when interrupted and removes the temporary signal handler", async () => {
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const existing = process.listeners("SIGINT");
  const api = vi
    .fn()
    .mockResolvedValueOnce(Response.json(challenge))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", api);
  sleep.mockImplementationOnce(async () => {
    const interrupt = process.listeners("SIGINT").find((fn) => !existing.includes(fn));
    interrupt?.("SIGINT");
    throw new Error("Aborted");
  });
  await expect(scanDingTalk(client)).rejects.toThrow("cancelled");
  expect(api).toHaveBeenLastCalledWith(
    "https://example.invalid/api/bots/scan/qr-1",
    expect.objectContaining({ method: "DELETE" }),
  );
  expect(process.listeners("SIGINT")).toEqual(existing);
});
