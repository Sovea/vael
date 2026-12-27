import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BRAND } from "@vael/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractDeepLinkFromArgv, parseDesktopDeepLink } from "../src/main/native/deep-links.js";
import { launchExternalEditor, launchExternalTerminal } from "../src/main/native/external-apps.js";
import { CertTrustStore } from "../src/main/security/cert-trust-store.js";
import { HubKeychainStore, type SafeStorageLike } from "../src/main/security/keychain-store.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("HubKeychainStore (OS safeStorage)", () => {
  const xorStorage: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(Buffer.from(plain, "utf8").map((b) => b ^ 0x5a)),
    decryptString: (buf) => Buffer.from(buf.map((b) => b ^ 0x5a)).toString("utf8"),
  };

  it("encrypts, persists, reads, and deletes per-Hub bearer tokens without storing plaintext", async () => {
    const dir = await makeTempDir("vael-keychain-");
    const store = new HubKeychainStore(dir, xorStorage);

    expect(store.isAvailable()).toBe(true);
    expect(store.hasHubToken("hub_1")).toBe(false);

    store.setHubToken("hub_1", "vael_tok_super_secret");
    expect(store.hasHubToken("hub_1")).toBe(true);
    expect(store.getHubToken("hub_1")).toBe("vael_tok_super_secret");

    // Re-instantiating reads persisted encrypted secrets
    const reloaded = new HubKeychainStore(dir, xorStorage);
    expect(reloaded.getHubToken("hub_1")).toBe("vael_tok_super_secret");

    reloaded.deleteHubToken("hub_1");
    expect(reloaded.hasHubToken("hub_1")).toBe(false);
    expect(reloaded.getHubToken("hub_1")).toBeNull();
  });

  it("encrypts, sanitizes, reads, and deletes per-Hub proxy headers in OS Keychain", async () => {
    const dir = await makeTempDir("vael-keychain-hdrs-");
    const store = new HubKeychainStore(dir, xorStorage);

    expect(store.hasHubProxyHeaders("hub_cf")).toBe(false);
    store.setHubProxyHeaders("hub_cf", {
      "CF-Access-Client-Id": "abc.access",
      "CF-Access-Client-Secret": "super-secret",
      Host: "ignored-blocked-header",
    });

    expect(store.hasHubProxyHeaders("hub_cf")).toBe(true);
    expect(store.getHubProxyHeaderNames("hub_cf")).toEqual([
      "CF-Access-Client-Id",
      "CF-Access-Client-Secret",
    ]);

    const reloaded = new HubKeychainStore(dir, xorStorage);
    expect(reloaded.getHubProxyHeaders("hub_cf")).toEqual({
      "CF-Access-Client-Id": "abc.access",
      "CF-Access-Client-Secret": "super-secret",
    });

    reloaded.deleteHubProxyHeaders("hub_cf");
    expect(reloaded.hasHubProxyHeaders("hub_cf")).toBe(false);
    expect(reloaded.getHubProxyHeaders("hub_cf")).toBeNull();
  });

  it("refuses to write plaintext when OS encryption is unavailable", async () => {
    const dir = await makeTempDir("vael-keychain-off-");
    const unavailable: SafeStorageLike = {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => "",
    };
    const store = new HubKeychainStore(dir, unavailable);
    expect(() => store.setHubToken("hub_1", "tok")).toThrow(/unavailable/);
  });
});

describe("CertTrustStore (LAN HTTPS TOFU pinning)", () => {
  it("denies unregistered origins, prompts on first use, allows pinned match, and flags fingerprint mismatch", async () => {
    const dir = await makeTempDir("vael-cert-trust-");
    const store = new CertTrustStore(dir);
    const registeredHubs = new Set(["https://192.168.1.50:7420"]);

    // Unregistered origin is always denied
    const unregistered = store.evaluate(
      "https://evil.example/",
      { fingerprint: "sha256/AAAA" },
      registeredHubs,
    );
    expect(unregistered.decision).toBe("deny");

    // Registered Hub on first sight triggers TOFU prompt (mismatch = false)
    const firstSeen = store.evaluate(
      "https://192.168.1.50:7420/api/tasks",
      { fingerprint: "SHA256/AA:BB:CC", subjectName: "192.168.1.50", issuerName: "mkcert" },
      registeredHubs,
    );
    expect(firstSeen.decision).toBe("prompt");
    if (firstSeen.decision === "prompt") {
      expect(firstSeen.prompt.mismatch).toBe(false);
      expect(firstSeen.prompt.fingerprint).toBe("sha256/aa:bb:cc");
      store.trustCertificate({
        origin: firstSeen.prompt.origin,
        fingerprint: firstSeen.prompt.fingerprint,
        subjectName: firstSeen.prompt.subjectName,
        issuerName: firstSeen.prompt.issuerName,
        validExpiry: 0,
      });
    }

    // Matching pinned certificate is allowed (including after reload)
    const reloaded = new CertTrustStore(dir);
    expect(
      reloaded.evaluate(
        "https://192.168.1.50:7420/",
        { fingerprint: "sha256/aa:bb:cc" },
        registeredHubs,
      ),
    ).toEqual({ decision: "allow" });

    // Rotated or MITM certificate triggers mismatch warning prompt
    const changed = reloaded.evaluate(
      "https://192.168.1.50:7420/",
      { fingerprint: "sha256/dd:ee:ff" },
      registeredHubs,
    );
    expect(changed.decision).toBe("prompt");
    if (changed.decision === "prompt") {
      expect(changed.prompt.mismatch).toBe(true);
      expect(changed.prompt.previousFingerprint).toBe("sha256/aa:bb:cc");
    }

    reloaded.revokeCertificate("https://192.168.1.50:7420");
    expect(reloaded.listTrusted()).toHaveLength(0);
  });
});

describe("external-apps and deep-links", () => {
  it("launches allowlisted editors with line numbers and falls back to macOS open -a", async () => {
    const dir = await makeTempDir("vael-ext-app-");
    const filePath = path.join(dir, "index.ts");
    await writeFile(filePath, "export const x = 1;\n", "utf8");

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    await launchExternalEditor(
      { path: filePath, editorId: "cursor", line: 42 },
      {
        platform: "darwin",
        resolveEnv: async () => ({}),
        runCommand: async (cmd, args) => {
          calls.push({ cmd, args });
        },
      },
    );
    expect(calls[0]).toEqual({
      cmd: "cursor",
      args: ["--goto", `${filePath}:42`],
    });

    // Fallback when CLI binary is missing on macOS
    const fallbackCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    await launchExternalEditor(
      { path: filePath, editorId: "vscode" },
      {
        platform: "darwin",
        resolveEnv: async () => ({}),
        runCommand: async (cmd, args) => {
          fallbackCalls.push({ cmd, args });
          if (cmd === "code") throw new Error("ENOENT");
        },
      },
    );
    expect(fallbackCalls[1]).toEqual({
      cmd: "open",
      args: ["-a", "Visual Studio Code", filePath],
    });
  });

  it("opens native terminals on macOS and Windows (wt.exe with PowerShell fallback)", async () => {
    const dir = await makeTempDir("vael-ext-term-");
    const winCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    await launchExternalTerminal(dir, {
      platform: "win32",
      resolveEnv: async () => ({}),
      validatePath: (p) => p,
      runCommand: async (cmd, args) => {
        winCalls.push({ cmd, args });
        if (cmd === "wt.exe") throw new Error("wt missing");
      },
    });
    expect(winCalls[0]).toEqual({ cmd: "wt.exe", args: ["-d", dir] });
    expect(winCalls[1]?.cmd).toBe("powershell.exe");
    expect(winCalls[1]?.args[0]).toBe("-NoExit");

    const macRun = vi.fn(async () => {});
    await launchExternalTerminal(dir, {
      platform: "darwin",
      resolveEnv: async () => ({}),
      runCommand: macRun,
    });
    expect(macRun).toHaveBeenCalledWith("open", ["-a", "Terminal", dir], { env: {} });
  });

  it("parses branded task, hub, and pairing protocol deep links from URLs and argv", () => {
    expect(parseDesktopDeepLink(`${BRAND.cli}://task/tsk_20261226_abc`)).toEqual({
      kind: "open-task",
      taskId: "tsk_20261226_abc",
    });
    expect(parseDesktopDeepLink(`${BRAND.cli}://?task=tsk_999`)).toEqual({
      kind: "open-task",
      taskId: "tsk_999",
    });
    expect(parseDesktopDeepLink(`${BRAND.cli}://hub?url=https://mac-mini.ts.net/`)).toEqual({
      kind: "open-hub",
      url: "https://mac-mini.ts.net",
    });
    expect(parseDesktopDeepLink(`${BRAND.pairScheme}://192.168.1.9:7421#CODE123`)).toEqual({
      kind: "pair-machine",
      uri: `${BRAND.pairScheme}://192.168.1.9:7421#CODE123`,
    });
    expect(parseDesktopDeepLink("https://unrelated.example")).toBeNull();

    expect(extractDeepLinkFromArgv(["electron", ".", `${BRAND.cli}://task/tsk_from_argv`])).toEqual(
      {
        kind: "open-task",
        taskId: "tsk_from_argv",
      },
    );
  });
});
