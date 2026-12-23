import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { normalizeCliArgv, resolveUpdateTargetVersion } from "../src/argv.js";

describe("normalizeCliArgv", () => {
  it("preserves root --version and -V before any subcommand", () => {
    expect(normalizeCliArgv(["node", "vael", "--version"])).toEqual(["node", "vael", "--version"]);
    expect(normalizeCliArgv(["node", "vael", "-V"])).toEqual(["node", "vael", "-V"]);
    expect(normalizeCliArgv(["node", "vael", "--json", "--version"])).toEqual([
      "node",
      "vael",
      "--json",
      "--version",
    ]);
  });

  it("rewrites --version to --target under the update subcommand", () => {
    expect(normalizeCliArgv(["node", "vael", "update", "--version", "0.1.0-beta.9"])).toEqual([
      "node",
      "vael",
      "update",
      "--target",
      "0.1.0-beta.9",
    ]);
    expect(
      normalizeCliArgv(["node", "vael", "update", "--version=0.1.0-beta.9", "--json"]),
    ).toEqual(["node", "vael", "update", "--target=0.1.0-beta.9", "--json"]);
  });

  it("handles root options before the update subcommand", () => {
    expect(
      normalizeCliArgv([
        "node",
        "vael",
        "--url",
        "http://127.0.0.1:7420",
        "--token=secret",
        "update",
        "--version",
        "0.1.0-beta.9",
        "--node",
        "node_remote",
      ]),
    ).toEqual([
      "node",
      "vael",
      "--url",
      "http://127.0.0.1:7420",
      "--token=secret",
      "update",
      "--target",
      "0.1.0-beta.9",
      "--node",
      "node_remote",
    ]);
  });

  it("does not alter other subcommands or tokens after --", () => {
    expect(normalizeCliArgv(["node", "vael", "daemon", "status", "--version"])).toEqual([
      "node",
      "vael",
      "daemon",
      "status",
      "--version",
    ]);
    expect(normalizeCliArgv(["node", "vael", "update", "--", "--version", "0.1.0-beta.9"])).toEqual(
      ["node", "vael", "update", "--", "--version", "0.1.0-beta.9"],
    );
  });

  it("prevents Commander root .version() from hijacking update --version", async () => {
    let capturedTarget: string | null = null;
    let capturedJson = false;

    const program = new Command();
    program.exitOverride();
    program.version("0.1.0-beta.5").option("--json", "Output raw JSON", false);
    program
      .command("update")
      .argument("[target]")
      .option("--target <target>")
      .option("--version <target>")
      .action((targetArg: string | undefined, opts: { target?: string; version?: string }) => {
        capturedTarget = resolveUpdateTargetVersion(targetArg, opts.target, opts.version);
        capturedJson = Boolean(program.opts<{ json: boolean }>().json);
      });

    await program.parseAsync(
      normalizeCliArgv(["node", "vael", "update", "--version", "0.1.0-beta.9", "--json"]),
    );

    expect(capturedTarget).toBe("0.1.0-beta.9");
    expect(capturedJson).toBe(true);
  });
});

describe("resolveUpdateTargetVersion", () => {
  it("defaults to latest and resolves single explicit target", () => {
    expect(resolveUpdateTargetVersion(undefined, undefined, undefined)).toBe("latest");
    expect(resolveUpdateTargetVersion("0.1.0-beta.9", undefined, undefined)).toBe("0.1.0-beta.9");
    expect(resolveUpdateTargetVersion(undefined, "0.1.0-beta.9", undefined)).toBe("0.1.0-beta.9");
    expect(resolveUpdateTargetVersion(undefined, undefined, "0.1.0-beta.9")).toBe("0.1.0-beta.9");
    expect(resolveUpdateTargetVersion("0.1.0-beta.9", "0.1.0-beta.9", undefined)).toBe(
      "0.1.0-beta.9",
    );
  });

  it("throws when conflicting targets are provided", () => {
    expect(() => resolveUpdateTargetVersion("0.1.0-beta.8", "0.1.0-beta.9", undefined)).toThrow(
      /Conflicting update targets/,
    );
  });
});
