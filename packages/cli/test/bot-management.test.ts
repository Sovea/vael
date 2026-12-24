import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeDaemonPidFile, writePersistedDaemonAuthToken } from "@vael/daemon";
import { BOT_API, type BotConnection, BRAND, defaultHubUrl, readBrandEnv } from "@vael/shared";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerBotCommands } from "../src/bot.js";
import { showConnection, waitForPairing } from "../src/bot-prompt.js";

const local = "http://127.0.0.1:10375";
const auth = "test-admin-only";
const secret = "test-dingtalk-secret";
const policy = { readOnly: true, initialRepos: [] };
const draft: BotConnection = {
  id: "bot-1",
  channel: "dingtalk",
  clientId: "app",
  label: "My bot",
  status: "online",
  chats: [],
  policy,
  reused: true,
  grantId: "legacy",
  pairing: { code: "123456", expiresAt: Date.now() + 300000 },
};
const paired: BotConnection = {
  ...draft,
  pairing: undefined,
  owner: { name: "User", tenant: "corp", sender: "staff" },
  chats: [{ kind: "group", name: "My group", id: "group:abc=", paused: false }],
};

let scanAvailable = false;
const api = vi.fn(async (url: string, init: RequestInit) => {
  expect(init.redirect).toBe("error");
  const token = new Headers(init.headers).get("authorization");
  if (url.endsWith("/health")) {
    expect(token).toBeNull();
    return Response.json({ ok: true, pid: process.pid });
  }
  if (url.endsWith("/api/auth/status"))
    return Response.json({ authRequired: true, authenticated: token === `Bearer ${auth}` });
  expect(token).toBe(`Bearer ${auth}`);
  if (url === `${local}/api/integration-clients`) return Response.json({ clients: [] });
  if (url === local + BOT_API && init.method === "GET")
    return Response.json({
      scanAvailable,
      connections: [draft],
      reusable: [{ id: "legacy", label: "Legacy grant", policy }],
    });
  if (url === local + BOT_API && init.method === "POST")
    return Response.json({ connection: draft });
  if (url === `${local}${BOT_API}/bot-1` && init.method === "POST")
    return Response.json({ connection: paired });
  throw new Error("Unexpected request");
});

async function run(...args: string[]) {
  const program = new Command()
    .exitOverride()
    .option("--url <url>", "Hub", readBrandEnv("URL") || defaultHubUrl())
    .option("--token <token>", "Bearer", readBrandEnv("AUTH_TOKEN"))
    .option("--json", "JSON", true);
  let output: unknown;
  registerBotCommands(program, (data) => {
    output = data;
  });
  await program.parseAsync(args, { from: "user" });
  return output;
}
function env(key: string, value: string | undefined) {
  vi.stubEnv(BRAND.envPrefix + key, value);
}
let dir: string;
beforeEach(async () => {
  scanAvailable = false;
  dir = await mkdtemp(path.join(os.tmpdir(), "bot-management-"));
  env("DATA_DIR", dir);
  env("URL", undefined);
  env("RUN_TOKEN", undefined);
  env("AUTH_TOKEN", undefined);
  env("DINGTALK_CLIENT_SECRET", secret);
  await writePersistedDaemonAuthToken(dir, auth);
  await writeDaemonPidFile(dir, {
    pid: process.pid,
    host: "0.0.0.0",
    port: 10375,
    url: "https://untrusted.invalid",
    startedAt: Date.now(),
  });
  api.mockClear();
  vi.stubGlobal("fetch", api);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("checks the live local PID and uses its loopback endpoint and administrator token", async () => {
  expect(await run("bot", "list")).toEqual({ clients: [] });
  expect(api.mock.calls.map(([url]) => url)).toEqual(
    ["/health", "/api/auth/status", "/api/integration-clients"].map((endpoint) => local + endpoint),
  );
  expect(await run("--url", local, "bot", "list")).toEqual({ clients: [] });
});

it("never sends persisted credentials to an explicit different origin or a run-scoped shell", async () => {
  env("URL", "https://hub.invalid");
  await expect(run("bot", "list")).rejects.toThrow("Missing administrator token");
  await expect(run("--url", "http://127.0.0.1:10376", "bot", "list")).rejects.toThrow(
    "Missing administrator token",
  );
  await expect(run("--url", "http://external.invalid", "bot", "list")).rejects.toThrow("HTTPS");
  env("URL", undefined);
  env("RUN_TOKEN", "run-token");
  await expect(run("bot", "list")).rejects.toThrow("Missing administrator token");
  for (const [, init] of api.mock.calls)
    expect(new Headers(init.headers).has("authorization")).toBe(false);
});

it("fails closed when the PID at the target port changes", async () => {
  api.mockResolvedValueOnce(Response.json({ ok: true, pid: 0 }));
  await expect(run("bot", "list")).rejects.toThrow("Cannot verify");
  expect(api).toHaveBeenCalledTimes(1);
  expect(new Headers(api.mock.calls[0]?.[1].headers).has("authorization")).toBe(false);
});

it("honors explicit credentials and fails preflight before writing a grant file", async () => {
  const file = path.join(dir, "unused.token");
  env("AUTH_TOKEN", "wrong-token");
  await expect(run("bot", "grant", "trial", "--token-file", file)).rejects.toThrow(
    "Invalid administrator token",
  );
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await run("--token", auth, "bot", "list")).toEqual({ clients: [] });
});

it("never starts QR registration on a Hub without the capability or with JSON output", async () => {
  await expect(run("bot", "connect", "dingtalk", "--scan")).rejects.toThrow("--client-id");
  scanAvailable = true;
  await expect(run("bot", "connect", "dingtalk", "--scan")).rejects.toThrow("interactive terminal");
  expect(api.mock.calls.some(([, init]) => init.method === "POST")).toBe(false);
});

it("creates a headless draft with a verified grant and sends only the requested action", async () => {
  scanAvailable = true;
  await expect(
    run("bot", "connect", "dingtalk", "--client-id", "app", "--reuse", "stale"),
  ).rejects.toThrow("Grant unavailable");
  const value = await run("bot", "connect", "dingtalk", "--client-id", "app", "--reuse", "legacy");
  expect(value).toEqual({ connection: draft });
  expect(JSON.stringify(value)).not.toContain(secret);
  expect(await run("bot", "status", draft.id)).toEqual(value);
  expect(await run("bot", "approve", draft.id, "request-1")).toEqual({ connection: paired });
  await run("bot", "pause-chat", draft.id, "group:abc=");
  await run("bot", "check-chat", draft.id, "group:abc=");
  await run("bot", "test", draft.id, "group:abc=");
  await expect(run("bot", "disconnect", draft.id)).rejects.toThrow("--yes");
  await run("bot", "disconnect", draft.id, "--yes");
  const sent = api.mock.calls
    .filter(([, i]) => i.method === "POST")
    .map(([, i]) => JSON.parse(String(i.body)));
  expect(sent).toEqual([
    { channel: "dingtalk", clientId: "app", reuse: "legacy", clientSecret: secret },
    { action: "approve", requestId: "request-1" },
    { action: "pauseChat", chatId: "group:abc=" },
    { action: "checkChat", chatId: "group:abc=" },
    { action: "test", chatId: "group:abc=" },
    { action: "disconnect" },
  ]);
});

it("distinguishes cached group membership and optional access from connection status", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  showConnection({
    ...paired,
    chats: paired.chats.map((chat) => ({
      ...chat,
      health: { state: "absent", lastConfirmedAt: 1000, checkIssue: "permission" },
    })),
  });
  const output = log.mock.calls.flat().join("\n");
  expect(output).toContain("not in group");
  expect(output).toContain("1970-01-01T00:00:01.000Z");
  expect(output).toContain("qyapi_chat_manage");
});

it("shows stable tenant, employee and chat IDs even for untrusted screen names", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  showConnection({
    ...draft,
    pairing: undefined,
    pairingDelivery: {
      requestId: "request-1",
      stage: "pending",
      status: "failed",
      chatId: "group:abc=",
    },
    pending: {
      owner: { name: "Staff\n\u001b[2K", tenant: "org-id", sender: "employee-id" },
      chat: { name: "Group", kind: "group", id: "group:abc=" },
      requestId: "request-1",
      expiresAt: Date.now() + 60_000,
    },
  });
  const output = log.mock.calls.flat().join("\n");
  expect(output).toContain("Expires");
  expect(output).toContain("DingTalk did not confirm the request receipt");
  expect(output).toContain("org-id");
  expect(output).toContain("employee-id");
  expect(output).toContain("group:abc=");
  expect(output).toContain("All group members");
  expect(output).toContain("approve bot-1 request-1");
  expect(output).not.toContain("\u001b");
});

it("requires an explicit action to replace a policy and defaults to read-only", async () => {
  await expect(run("bot", "policy", draft.id)).rejects.toThrow("Specify access options");
  await run("bot", "policy", draft.id, "--repo", "project");
  await run("bot", "policy", draft.id, "--reset");
  await run(
    "bot",
    "approve",
    draft.id,
    "request-2",
    "--profile",
    "profile",
    "--node",
    "node",
    "--allow-writes",
  );
  const sent = api.mock.calls
    .filter(([, i]) => i.method === "POST")
    .map(([, i]) => JSON.parse(String(i.body)));
  expect(sent).toEqual([
    { action: "policy", policy: { readOnly: true, initialRepos: ["project"] } },
    { action: "policy", policy },
    {
      action: "approve",
      requestId: "request-2",
      policy: { nodeId: "node", profileId: "profile", readOnly: false, initialRepos: [] },
    },
  ]);
});

it("warns when an online bot needs a default lead unless it uses a preset", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const shown = () => log.mock.calls.flat().join("\n");
  showConnection({ ...paired, defaultLeadAgentId: "" });
  expect(shown()).toContain("Default Lead Provider");
  log.mockClear();
  showConnection({ ...paired, defaultLeadAgentId: "test-provider" });
  showConnection({ ...paired, defaultLeadAgentId: "", policy: { ...policy, profileId: "preset" } });
  expect(shown()).not.toContain("Default Lead Provider");
});

it("reports an expired code without polling or displaying it again", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const poll = vi.fn(async () => draft);
  const expired = { ...draft, pairing: { code: "123456", expiresAt: 0 } };
  expect(await waitForPairing(expired, poll)).toEqual({ connection: expired });
  expect(poll).not.toHaveBeenCalled();
  showConnection(expired);
  const text = log.mock.calls.flat().join("\n");
  expect(text).toContain("bot refresh bot-1");
  expect(text).not.toContain(expired.pairing.code);
});

it("waits for an online channel before asking the user to send a pairing code", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const shown = () => log.mock.calls.flat().join("\n");
  const poll = vi
    .fn(async (): Promise<BotConnection> => ({ ...draft, status: "error" }))
    .mockImplementationOnce(async () => {
      expect(shown()).not.toContain("/bind");
      return draft;
    });
  const value = await waitForPairing({ ...draft, status: "connecting" }, poll);
  expect(shown()).toContain("/bind 123456");
  expect(value.connection?.status).toBe("error");
});

it("edits behavior and group instructions with the admin API without touching grants", async () => {
  const file = path.join(dir, "instructions.txt");
  await writeFile(file, "Summarize first.");
  await run(
    "bot",
    "preferences",
    draft.id,
    "--format",
    "plain",
    "--progress",
    "off",
    "--tone",
    "professional",
    "--language",
    "zh",
    "--instructions-file",
    file,
  );
  await run("bot", "preferences", draft.id, "--chat-id", "group:abc=", "--clear-instructions");
  await expect(
    run("bot", "preferences", draft.id, "--chat-id", "group:abc=", "--detail", "concise"),
  ).rejects.toThrow("instructions only");
  await expect(run("bot", "preferences", draft.id, "--progress", "yes")).rejects.toThrow(
    "on or off",
  );
  expect(
    api.mock.calls
      .filter(([, i]) => i.method === "POST")
      .map(([, i]) => JSON.parse(String(i.body))),
  ).toEqual([
    {
      action: "preferences",
      preferences: {
        instructions: "Summarize first.",
        language: "zh",
        style: "professional",
        detail: "balanced",
        response: { format: "plain", streaming: "auto", progress: false },
      },
    },
    { action: "chatInstructions", chatId: "group:abc=", instructions: "" },
  ]);
});
