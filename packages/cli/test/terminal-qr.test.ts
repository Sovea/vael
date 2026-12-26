import { buildPairingUri } from "@vael/shared";
import { describe, expect, it } from "vitest";
import { renderTerminalQr } from "../src/terminal-qr.js";

describe("renderTerminalQr", () => {
  it("renders a compact UTF-8 half-block QR with black-on-bright-white ANSI escapes", () => {
    const uri = buildPairingUri("http://100.92.1.8:7421", "K7M4-9PQR-W2X8", [
      "http://192.168.1.42:7421",
      "http://10.20.0.5:7421",
    ]);
    const ansiQr = renderTerminalQr(uri);
    const lines = ansiQr.split("\n");

    expect(lines.length).toBeGreaterThanOrEqual(14);
    expect(lines.length).toBeLessThanOrEqual(28);
    for (const line of lines) {
      expect(line.startsWith("\x1b[30;107m")).toBe(true);
      expect(line.endsWith("\x1b[0m")).toBe(true);
    }
    expect(ansiQr).toMatch(/[▀▄█]/);
  });

  it("supports plain output without ANSI escape sequences", () => {
    const plain = renderTerminalQr("vael-pair://192.168.1.42:7421#ABCD-EFGH-JKLM", {
      ansi: false,
    });
    expect(plain).not.toContain("\x1b[");
    expect(plain).toMatch(/[▀▄█]/);
  });
});
