import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createVaelLogger, rotateLogFileIfOversizedSync } from "../src/platform/logger.js";

describe("Local structured logger (redaction & size-capped rotation)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-logger-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("rotates oversized log files and enforces maxBackups cap", async () => {
    const logPath = path.join(tmpRoot, "vaeld.log");
    await writeFile(logPath, "a".repeat(200), "utf8");

    // Below threshold -> no rotation
    expect(rotateLogFileIfOversizedSync(logPath, { maxBytes: 500, maxBackups: 2 })).toBe(false);
    expect(existsSync(`${logPath}.1`)).toBe(false);

    // At/above threshold -> rotates to .1
    expect(rotateLogFileIfOversizedSync(logPath, { maxBytes: 100, maxBackups: 2 })).toBe(true);
    expect(existsSync(logPath)).toBe(false);
    expect(await readFile(`${logPath}.1`, "utf8")).toBe("a".repeat(200));

    // Second rotation shifts .1 -> .2 and writes new .1
    await writeFile(logPath, "b".repeat(150), "utf8");
    expect(rotateLogFileIfOversizedSync(logPath, { maxBytes: 100, maxBackups: 2 })).toBe(true);
    expect(await readFile(`${logPath}.1`, "utf8")).toBe("b".repeat(150));
    expect(await readFile(`${logPath}.2`, "utf8")).toBe("a".repeat(200));

    // Third rotation drops oldest beyond maxBackups=2
    await writeFile(logPath, "c".repeat(150), "utf8");
    expect(rotateLogFileIfOversizedSync(logPath, { maxBytes: 100, maxBackups: 2 })).toBe(true);
    expect(await readFile(`${logPath}.1`, "utf8")).toBe("c".repeat(150));
    expect(await readFile(`${logPath}.2`, "utf8")).toBe("b".repeat(150));
    expect(existsSync(`${logPath}.3`)).toBe(false);
  });

  it("redacts sensitive fields automatically when writing local structured logs", async () => {
    const logPath = path.join(tmpRoot, "redacted.log");
    const logger = createVaelLogger({
      name: "vaeld-test",
      level: "info",
      logFile: logPath,
    });

    logger.info(
      {
        taskId: "tsk_123",
        authToken: "vael_super_secret_token",
        nested: { apiKey: "sk-secret-key", safeField: "visible" },
        headers: { authorization: "Bearer top_secret" },
      },
      "Test redaction",
    );
    logger.flush();

    // Wait briefly for sonic-boom flush
    await new Promise((r) => setTimeout(r, 40));
    const raw = await readFile(logPath, "utf8");
    expect(raw).toContain("tsk_123");
    expect(raw).toContain("visible");
    expect(raw).toContain("[REDACTED]");
    expect(raw).not.toContain("vael_super_secret_token");
    expect(raw).not.toContain("sk-secret-key");
    expect(raw).not.toContain("Bearer top_secret");
  });
});
