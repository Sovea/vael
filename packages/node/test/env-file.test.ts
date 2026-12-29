import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  dataDirEnvFilePath,
  extractDataDirFromArgv,
  loadDataDirEnvFileSync,
  parseEnvFileContent,
} from "../src/platform/env-file.js";

describe("Cross-platform <dataDir>/env loader", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-env-file-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("parses standard KEY=VALUE, export prefixes, comments, and single/double quotes", () => {
    const parsed = parseEnvFileContent(
      [
        "# User-managed runtime env overrides",
        "",
        "HTTP_PROXY=http://127.0.0.1:7890",
        'export HTTPS_PROXY="http://127.0.0.1:7891"',
        "NO_PROXY='localhost,127.0.0.1'",
        'QUOTED_ESCAPES="line1\\nline2\\t\\"ok\\""',
        "INLINE_COMMENT=hello # trailing comment",
        "INVALID LINE WITHOUT EQUALS",
        "123BAD=ignored",
        "EMPTY_VAL=",
      ].join("\n"),
    );

    expect(parsed).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7891",
      NO_PROXY: "localhost,127.0.0.1",
      QUOTED_ESCAPES: 'line1\nline2\t"ok"',
      INLINE_COMMENT: "hello",
      EMPTY_VAL: "",
    });
  });

  it("extracts --data-dir from argv in both separate and equals forms", () => {
    expect(extractDataDirFromArgv(["--port", "9400", "--data-dir", "/srv/vael"])).toBe("/srv/vael");
    expect(extractDataDirFromArgv(["--data-dir=/srv/vael-eq", "--host", "0.0.0.0"])).toBe(
      "/srv/vael-eq",
    );
    expect(extractDataDirFromArgv(["--port", "9400"])).toBeUndefined();
  });

  it("loads <dataDir>/env into targetEnv without overriding explicitly set variables", async () => {
    const dataDir = path.join(tmpRoot, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      dataDirEnvFilePath(dataDir),
      ["VAEL_LOG_LEVEL=debug", "HTTP_PROXY=http://from-file:7890", "CUSTOM_PORT=9555"].join("\n"),
      "utf8",
    );

    const targetEnv: Record<string, string | undefined> = {
      HTTP_PROXY: "http://explicit-shell:8888",
      CUSTOM_PORT: "",
    };

    const result = loadDataDirEnvFileSync(dataDir, targetEnv);
    expect(result.loadedKeys).toEqual(["VAEL_LOG_LEVEL"]);
    expect(targetEnv.VAEL_LOG_LEVEL).toBe("debug");
    expect(targetEnv.HTTP_PROXY).toBe("http://explicit-shell:8888");
    // Explicit empty env override in process.env is respected and not clobbered by <dataDir>/env
    expect(targetEnv.CUSTOM_PORT).toBe("");
  });

  it("returns empty loadedKeys cleanly when <dataDir>/env does not exist", () => {
    const targetEnv: Record<string, string | undefined> = {};
    const result = loadDataDirEnvFileSync(path.join(tmpRoot, "missing"), targetEnv);
    expect(result.loadedKeys).toEqual([]);
  });
});
