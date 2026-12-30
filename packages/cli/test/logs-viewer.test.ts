import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatLogLine,
  matchesLogFilter,
  parseLogLevelThreshold,
  readTailLinesFromFile,
} from "../src/runtime-manager.js";

describe("CLI managed log viewer (bounded tail, level/grep filters, pretty formatting)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-logs-viewer-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("reads only trailing lines using chunked backward scan and applies level + grep filters", async () => {
    const logFile = path.join(tmpRoot, "vaeld.log");
    const entries: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      entries.push(
        JSON.stringify({
          level: i % 10 === 0 ? 40 : 30,
          time: 1_700_000_000_000 + i * 1000,
          name: "vaeld",
          component: "worktree",
          taskId: i % 2 === 0 ? "tsk_alpha" : "tsk_beta",
          durationMs: i * 10,
          msg: i % 10 === 0 ? "Slow git command" : "Mounted repository",
        }),
      );
    }
    await writeFile(logFile, `${entries.join("\n")}\n`, "utf8");

    const plainTail = await readTailLinesFromFile(logFile, 5);
    expect(plainTail.lines).toHaveLength(5);
    expect(plainTail.lines[4]).toContain('"durationMs":3990');

    const warnAlpha = await readTailLinesFromFile(logFile, 3, {
      filter: {
        minLevel: parseLogLevelThreshold("warn"),
        grep: "tsk_alpha",
      },
    });
    expect(warnAlpha.lines).toHaveLength(3);
    for (const line of warnAlpha.lines) {
      expect(line).toContain('"level":40');
      expect(line).toContain("tsk_alpha");
    }
  });

  it("formats Pino JSON log lines concisely in pretty mode and preserves raw non-JSON lines", () => {
    const jsonLine = JSON.stringify({
      level: 40,
      time: 1_735_478_400_000,
      pid: 1234,
      hostname: "devbox",
      name: "vael-node",
      component: "worktree",
      taskId: "tsk_abc",
      totalMs: 142,
      msg: "Mounted repository",
    });

    const pretty = formatLogLine(jsonLine, { pretty: true });
    expect(pretty).toContain("2024-12-29T13:20:00.000Z");
    expect(pretty).toContain("WARN ");
    expect(pretty).toContain("[vael-node/worktree]");
    expect(pretty).toContain("Mounted repository");
    expect(pretty).toContain("taskId=tsk_abc");
    expect(pretty).toContain("totalMs=142");
    expect(pretty).not.toContain("pid=1234");

    expect(formatLogLine(jsonLine, { pretty: false })).toBe(jsonLine);
    expect(formatLogLine("plain stderr line", { pretty: true })).toBe("plain stderr line");
    expect(matchesLogFilter("plain stderr line", { minLevel: 40, grep: "stderr" })).toBe(true);
    expect(matchesLogFilter("plain stderr line", { minLevel: 60 })).toBe(false);
  });
});
