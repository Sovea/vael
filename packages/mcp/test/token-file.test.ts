import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpRunToken } from "../src/server.js";

describe("resolveMcpRunToken dynamic token file", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads rotated run tokens from runTokenFile and fails closed when empty or missing", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vael-mcp-token-"));
    dirs.push(dir);
    const tokenFile = path.join(dir, "session.token");

    // Missing file fails closed
    expect(() =>
      resolveMcpRunToken({ hubUrl: "http://127.0.0.1:4319", runTokenFile: tokenFile }),
    ).toThrow(/UNAUTHORIZED/);

    // Turn 1 active token
    await writeFile(tokenFile, "tok_turn_1\n", { encoding: "utf8", mode: 0o600 });
    expect(resolveMcpRunToken({ hubUrl: "http://127.0.0.1:4319", runTokenFile: tokenFile })).toBe(
      "tok_turn_1",
    );

    // Idle truncation fails closed immediately
    await writeFile(tokenFile, "", { encoding: "utf8", mode: 0o600 });
    expect(() =>
      resolveMcpRunToken({ hubUrl: "http://127.0.0.1:4319", runTokenFile: tokenFile }),
    ).toThrow(/UNAUTHORIZED/);

    // Turn 2 rotated token
    await writeFile(tokenFile, "tok_turn_2", { encoding: "utf8", mode: 0o600 });
    expect(resolveMcpRunToken({ hubUrl: "http://127.0.0.1:4319", runTokenFile: tokenFile })).toBe(
      "tok_turn_2",
    );

    // Legacy static runToken still works when runTokenFile is omitted
    expect(resolveMcpRunToken({ hubUrl: "http://127.0.0.1:4319", runToken: "tok_static" })).toBe(
      "tok_static",
    );
  });
});
