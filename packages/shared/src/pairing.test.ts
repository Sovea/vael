import { describe, expect, it } from "vitest";
import { BRAND } from "./brand.js";
import {
  assessTransportSecurity,
  buildPairingUri,
  formatPairingCodeInput,
  generatePairingCode,
  httpUrlToNodeWsUrl,
  normalizeNodeHttpUrl,
  normalizePairingCode,
  parsePairingInput,
} from "./pairing.js";

describe("pairing helpers", () => {
  it("generates and normalizes unambiguous 12-char pairing codes", () => {
    const code = generatePairingCode();
    expect(code).toMatch(
      /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/,
    );
    const brandPrefix = BRAND.envPrefix.replace(/_+$/, "").toLowerCase();
    expect(normalizePairingCode(code.toLowerCase())).toBe(code);
    expect(normalizePairingCode(`vael-${code.replace(/-/g, " ")}`)).toBe(code);
    expect(normalizePairingCode(`${brandPrefix}-${code.replace(/-/g, " ")}`)).toBe(code);
    expect(normalizePairingCode("too-short")).toBeNull();
    // Ambiguous characters (0, O, 1, I) are rejected
    expect(normalizePairingCode("0000-1111-OOOO")).toBeNull();
  });

  it("formats progressive pairing code input cleanly", () => {
    const brandPrefix = BRAND.envPrefix.replace(/_+$/, "").toLowerCase();
    expect(formatPairingCodeInput("ab23cd45ef67")).toBe("AB23-CD45-EF67");
    expect(formatPairingCodeInput("vael-ab23-cd45-ef67")).toBe("AB23-CD45-EF67");
    expect(formatPairingCodeInput(`${brandPrefix}-ab23-cd45-ef67`)).toBe("AB23-CD45-EF67");
    expect(formatPairingCodeInput("ab23-0o1i-cd45")).toBe("AB23-CD45");
  });

  it("normalizes machine URLs and converts them to /ws/node URLs", () => {
    expect(normalizeNodeHttpUrl("gpu-box.ts.net:7421/")).toBe("http://gpu-box.ts.net:7421");
    expect(normalizeNodeHttpUrl("https://node.example.com:7421/ws/node")).toBe(
      "https://node.example.com:7421",
    );
    expect(normalizeNodeHttpUrl("wss://node.example.com/ws/node")).toBe("https://node.example.com");
    expect(httpUrlToNodeWsUrl("https://node.example.com:7421")).toBe(
      "wss://node.example.com:7421/ws/node",
    );
  });

  it("builds and parses combined pairing URIs, multi-candidate alt URIs, and URL+code pairs", () => {
    const code = "ABCD-EFGH-JKLM";
    const httpUri = buildPairingUri("http://100.64.12.3:7421", code);
    expect(httpUri).toBe(`${BRAND.pairScheme}://100.64.12.3:7421#ABCD-EFGH-JKLM`);
    expect(parsePairingInput(httpUri)).toEqual({
      url: "http://100.64.12.3:7421",
      urls: ["http://100.64.12.3:7421"],
      code,
      matchedCombined: true,
    });

    const multiUri = buildPairingUri("http://100.64.12.3:7421", code, [
      "http://192.168.1.42:7421",
      "http://100.64.12.3:7421",
      "https://gpu.example.com:7421",
    ]);
    expect(multiUri).toBe(
      `${BRAND.pairScheme}://100.64.12.3:7421?alt=192.168.1.42:7421,https://gpu.example.com:7421#ABCD-EFGH-JKLM`,
    );
    expect(parsePairingInput(multiUri)).toEqual({
      url: "http://100.64.12.3:7421",
      urls: ["http://100.64.12.3:7421", "http://192.168.1.42:7421", "https://gpu.example.com:7421"],
      code,
      matchedCombined: true,
    });

    const httpsUri = buildPairingUri("https://gpu.example.com:7421", code);
    expect(httpsUri).toBe(`${BRAND.pairScheme}s://gpu.example.com:7421#ABCD-EFGH-JKLM`);
    expect(parsePairingInput(httpsUri)).toEqual({
      url: "https://gpu.example.com:7421",
      urls: ["https://gpu.example.com:7421"],
      code,
      matchedCombined: true,
    });

    expect(parsePairingInput("http://10.0.0.5:7421\nABCD-EFGH-JKLM")).toEqual({
      url: "http://10.0.0.5:7421",
      urls: ["http://10.0.0.5:7421"],
      code,
      matchedCombined: true,
    });

    expect(parsePairingInput("ABCD-EFGH-JKLM")).toEqual({
      urls: [],
      code,
      matchedCombined: false,
    });
  });

  it("classifies transport security accurately for https, loopback, tailscale, and plain http", () => {
    expect(assessTransportSecurity("https://gpu.example.com:7421")).toEqual({
      kind: "https",
      encrypted: true,
      shouldWarn: false,
    });
    expect(assessTransportSecurity("http://127.0.0.1:7421")).toEqual({
      kind: "loopback",
      encrypted: true,
      shouldWarn: false,
    });
    expect(assessTransportSecurity("http://gpu-box.tail9a2b.ts.net:7421")).toEqual({
      kind: "tailscale",
      encrypted: true,
      shouldWarn: false,
    });
    expect(assessTransportSecurity("http://100.101.202.3:7421")).toEqual({
      kind: "tailscale",
      encrypted: true,
      shouldWarn: false,
    });
    expect(assessTransportSecurity("http://192.168.1.40:7421")).toEqual({
      kind: "lan_http",
      encrypted: false,
      shouldWarn: true,
    });
    expect(assessTransportSecurity("http://203.0.113.10:7421")).toEqual({
      kind: "public_http",
      encrypted: false,
      shouldWarn: true,
    });
  });
});
