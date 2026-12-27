import { describe, expect, it } from "vitest";
import {
  buildNodeProxyChildEnv,
  defaultNodeProxyConfig,
  detectSystemProxyFromEnv,
  mergeNodeProxyConfig,
  mergeNoProxyList,
  normalizeProxyUrl,
  parseCustomHttpHeadersJson,
  parseHttpHeaderEntry,
  sanitizeCustomHttpHeaders,
  sanitizeProxyUrl,
  shouldBypassProxy,
  toPublicNodeProxyConfig,
} from "./proxy.js";

describe("shared node proxy helpers", () => {
  it("validates and normalizes supported proxy protocols", () => {
    expect(normalizeProxyUrl("  http://127.0.0.1:7890/  ")).toBe("http://127.0.0.1:7890");
    expect(normalizeProxyUrl("https://proxy.corp.internal:8443")).toBe(
      "https://proxy.corp.internal:8443",
    );
    expect(normalizeProxyUrl("socks5://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
    expect(normalizeProxyUrl("socks5h://user:pass@127.0.0.1:1080")).toBe(
      "socks5h://user:pass@127.0.0.1:1080",
    );

    expect(() => normalizeProxyUrl("")).toThrow();
    expect(() => normalizeProxyUrl("not-a-url")).toThrow();
    expect(() => normalizeProxyUrl("ftp://proxy.example.com:21")).toThrow(/Unsupported proxy/);
  });

  it("sanitizes proxy credentials and preserves them across partial merges", () => {
    expect(sanitizeProxyUrl("http://127.0.0.1:7890")).toEqual({
      displayUrl: "http://127.0.0.1:7890",
      hasCredentials: false,
    });
    expect(sanitizeProxyUrl("http://alice:s3cr3t@proxy.corp:8080")).toEqual({
      displayUrl: "http://alice:***@proxy.corp:8080",
      hasCredentials: true,
    });

    const initial = mergeNodeProxyConfig(defaultNodeProxyConfig(), {
      mode: "custom",
      url: "http://alice:s3cr3t@proxy.corp:8080",
      noProxy: "*.corp.internal",
      applyToAgents: true,
    });
    const publicView = toPublicNodeProxyConfig(initial);
    expect(publicView).toEqual({
      mode: "custom",
      url: "http://alice:***@proxy.corp:8080",
      hasCredentials: true,
      noProxy: "*.corp.internal",
      applyToAgents: true,
    });

    // Echoing back the redacted display URL keeps the stored password intact
    const updatedNoProxy = mergeNodeProxyConfig(initial, {
      mode: "custom",
      url: publicView.url,
      noProxy: "*.corp.internal,10.0.0.0/8",
    });
    expect(updatedNoProxy.url).toBe("http://alice:s3cr3t@proxy.corp:8080");
    expect(updatedNoProxy.noProxy).toBe("*.corp.internal,10.0.0.0/8");

    // Replacing URL updates stored credentials
    const replaced = mergeNodeProxyConfig(initial, {
      url: "socks5://127.0.0.1:1080",
    });
    expect(replaced.url).toBe("socks5://127.0.0.1:1080");

    // Custom mode without URL throws
    expect(() =>
      mergeNodeProxyConfig(defaultNodeProxyConfig(), { mode: "custom", url: null }),
    ).toThrow(/required/);
  });

  it("always bypasses loopback hosts and evaluates NO_PROXY rules", () => {
    expect(mergeNoProxyList("example.com, localhost, .corp.internal")).toBe(
      "127.0.0.1,localhost,::1,example.com,.corp.internal",
    );

    expect(shouldBypassProxy("http://127.0.0.1:7420/api/tasks", null)).toBe(true);
    expect(shouldBypassProxy("http://localhost:3000/callback", null)).toBe(true);
    expect(shouldBypassProxy("http://[::1]:8080/health", null)).toBe(true);
    expect(shouldBypassProxy("https://cdn.agentclientprotocol.com/registry.json", null)).toBe(
      false,
    );

    expect(shouldBypassProxy("https://api.corp.internal/v1", ".corp.internal")).toBe(true);
    expect(shouldBypassProxy("https://corp.internal/v1", ".corp.internal")).toBe(true);
    expect(shouldBypassProxy("https://evilcorp.internal/v1", ".corp.internal")).toBe(false);
    expect(shouldBypassProxy("https://internal.local:8443/x", "internal.local:8443")).toBe(true);
    expect(shouldBypassProxy("https://internal.local:9443/x", "internal.local:8443")).toBe(false);
    expect(shouldBypassProxy("https://anything.example.com/", "*")).toBe(true);
  });

  it("detects system proxy env and generates agent child-process proxy env", () => {
    const detected = detectSystemProxyFromEnv({
      HTTPS_PROXY: "http://user:pw@127.0.0.1:7890",
      NO_PROXY: "internal.local",
    });
    expect(detected).toEqual({
      url: "http://user:pw@127.0.0.1:7890",
      displayUrl: "http://user:***@127.0.0.1:7890",
      noProxy: "internal.local",
    });

    expect(
      buildNodeProxyChildEnv({
        mode: "direct",
        url: null,
        noProxy: null,
        applyToAgents: true,
      }),
    ).toEqual({
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      all_proxy: "",
    });

    expect(
      buildNodeProxyChildEnv({
        mode: "custom",
        url: "http://127.0.0.1:7890",
        noProxy: "corp.internal",
        applyToAgents: true,
      }),
    ).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      ALL_PROXY: "http://127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:7890",
      https_proxy: "http://127.0.0.1:7890",
      all_proxy: "http://127.0.0.1:7890",
      NO_PROXY: "127.0.0.1,localhost,::1,corp.internal",
      no_proxy: "127.0.0.1,localhost,::1,corp.internal",
    });

    expect(
      buildNodeProxyChildEnv({
        mode: "custom",
        url: "http://127.0.0.1:7890",
        noProxy: null,
        applyToAgents: false,
      }),
    ).toEqual({});
  });

  it("sanitizes and parses custom proxy authentication HTTP headers", () => {
    expect(
      sanitizeCustomHttpHeaders({
        " CF-Access-Client-Id ": " id.access ",
        "cf-access-client-secret": "secret-1",
        Host: "evil.example",
        "X-Injected": "bad\r\nvalue",
        "X-Empty": "   ",
      }),
    ).toEqual({
      "CF-Access-Client-Id": "id.access",
      "cf-access-client-secret": "secret-1",
    });

    expect(parseHttpHeaderEntry("CF-Access-Client-Id: abc.access")).toEqual([
      "CF-Access-Client-Id",
      "abc.access",
    ]);
    expect(() => parseHttpHeaderEntry("MissingColon")).toThrow(/Expected 'Name: Value'/);
    expect(() => parseHttpHeaderEntry("Host: evil.example")).toThrow(/cannot be overridden/);

    expect(
      parseCustomHttpHeadersJson('{"X-Gateway-Key":"tok_123","Connection":"keep-alive"}'),
    ).toEqual({
      "X-Gateway-Key": "tok_123",
    });
    expect(parseCustomHttpHeadersJson("not-json")).toEqual({});
  });
});
