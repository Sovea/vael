import type os from "node:os";
import { describe, expect, it } from "vitest";
import { rankHostAddresses, selectAlternateCandidateUrls } from "../src/network-addresses.js";

function ipv4(address: string, internal = false): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:11:22:33:44:55",
    internal,
    cidr: `${address}/24`,
  };
}

describe("network-addresses NIC filtering and ranking", () => {
  it("skips Docker, WSL, VM, link-local, and proxy Fake-IP interfaces and ranks verified Tailscale ahead of default-route LAN", () => {
    const interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      lo: [ipv4("127.0.0.1", true)],
      docker0: [ipv4("172.17.0.1")],
      "br-9c12ab34": [ipv4("172.19.0.1")],
      "vEthernet (WSL)": [ipv4("172.24.16.1")],
      utun4: [ipv4("198.18.0.1")],
      utun5: [ipv4("100.64.0.1")],
      en1: [ipv4("169.254.12.34")],
      eth1: [ipv4("10.20.0.5")],
      en0: [ipv4("192.168.1.42")],
      tailscale0: [ipv4("100.92.1.8")],
    };

    const result = rankHostAddresses({
      boundHost: "0.0.0.0",
      port: 7421,
      interfaces,
      defaultRouteIpv4: "192.168.1.42",
    });

    expect(result.loopbackOnly).toBe(false);
    expect(result.candidates.map((c) => c.url)).toEqual([
      "http://100.92.1.8:7421",
      "http://192.168.1.42:7421",
      "http://10.20.0.5:7421",
    ]);
    expect(result.candidates[0]?.kind).toBe("tailscale");
    expect(result.candidates[1]?.kind).toBe("lan_default");
    expect(result.candidates[1]?.defaultRoute).toBe(true);
    expect(result.candidates[2]?.kind).toBe("lan");
    expect(result.skippedInterfaces).toContain("docker0 (172.17.0.1)");
    expect(result.skippedInterfaces).toContain("utun4 (198.18.0.1)");
    expect(result.skippedInterfaces).toContain("utun5 (100.64.0.1)");

    const alts = selectAlternateCandidateUrls(result.candidates, "http://100.92.1.8:7421", 3);
    expect(alts).toEqual(["http://192.168.1.42:7421", "http://10.20.0.5:7421"]);
  });

  it("does not let an unverified 100.64/10 CGNAT interface beat the default-route LAN", () => {
    const interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      utun7: [ipv4("100.64.10.25")],
      en0: [ipv4("192.168.1.42")],
    };

    const unverified = rankHostAddresses({
      boundHost: "0.0.0.0",
      port: 7421,
      interfaces,
      defaultRouteIpv4: "192.168.1.42",
      verifiedTailscaleIps: new Set(),
    });
    expect(unverified.candidates[0]?.url).toBe("http://192.168.1.42:7421");
    expect(unverified.candidates[1]?.kind).toBe("cgnat");

    const verified = rankHostAddresses({
      boundHost: "0.0.0.0",
      port: 7421,
      interfaces,
      defaultRouteIpv4: "192.168.1.42",
      verifiedTailscaleIps: new Set(["100.64.10.25"]),
    });
    expect(verified.candidates[0]?.url).toBe("http://100.64.10.25:7421");
    expect(verified.candidates[0]?.kind).toBe("tailscale");
  });

  it("honors explicit preferredInterface (--iface) and configuredUrl (--advertise-url)", () => {
    const interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      tailscale0: [ipv4("100.92.1.8")],
      en0: [ipv4("192.168.1.42")],
      eth1: [ipv4("10.20.0.5")],
    };

    const pinned = rankHostAddresses({
      boundHost: "0.0.0.0",
      port: 7421,
      interfaces,
      defaultRouteIpv4: "192.168.1.42",
      preferredInterface: "eth1",
    });
    expect(pinned.candidates[0]?.url).toBe("http://10.20.0.5:7421");

    const explicit = rankHostAddresses({
      boundHost: "0.0.0.0",
      port: 7421,
      interfaces,
      configuredUrl: "https://gpu.example.com:7421/",
    });
    expect(explicit.candidates[0]?.url).toBe("https://gpu.example.com:7421");
    expect(explicit.candidates[0]?.kind).toBe("configured");
  });

  it("flags loopbackOnly when bound explicitly to 127.0.0.1", () => {
    const res = rankHostAddresses({
      boundHost: "127.0.0.1",
      port: 7420,
    });
    expect(res.loopbackOnly).toBe(true);
    expect(res.candidates[0]?.url).toBe("http://127.0.0.1:7420");
    expect(res.candidates[0]?.kind).toBe("loopback");
  });
});
