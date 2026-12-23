import { describe, expect, it } from "vitest";
import {
  assertPostRestartHealth,
  evaluateDaemonReadiness,
  evaluateNodeServerReadiness,
  fetchNodeServerHealth,
} from "../src/runtime/health.js";

describe("health & post-upgrade readiness verification", () => {
  it("rejects false-positive readiness when an outdated node version responds on the port", () => {
    const res = evaluateNodeServerReadiness(
      {
        ok: true,
        mode: "node_server",
        nodeId: "node_win_1",
        pid: 4200,
        appVersion: "0.1.0-beta.5",
      },
      {
        port: 7421,
        expectedNodeId: "node_win_1",
        expectedVersion: "0.1.0-beta.9",
        previousPid: 4200,
      },
    );

    expect(res.status).toBe("conflict");
    if (res.status === "conflict") {
      expect(res.reason).toContain("0.1.0-beta.5");
      expect(res.reason).toContain("0.1.0-beta.9");
      expect(res.reason).toContain("Port 7421");
    }
  });

  it("rejects readiness when the previous PID is still responding even on same version", () => {
    const res = evaluateNodeServerReadiness(
      {
        ok: true,
        mode: "node_server",
        nodeId: "node_win_1",
        pid: 4200,
        appVersion: "0.1.0-beta.9",
      },
      {
        port: 7421,
        expectedNodeId: "node_win_1",
        expectedVersion: "0.1.0-beta.9",
        previousPid: 4200,
      },
    );

    expect(res.status).toBe("conflict");
    if (res.status === "conflict") {
      expect(res.reason).toContain("pid=4200");
    }
  });

  it("rejects readiness when a different nodeId or non-node service holds the port", () => {
    const wrongNode = evaluateNodeServerReadiness(
      {
        ok: true,
        mode: "node_server",
        nodeId: "node_other",
        pid: 9001,
        appVersion: "0.1.0-beta.9",
      },
      { port: 7421, expectedNodeId: "node_win_1", expectedVersion: "0.1.0-beta.9" },
    );
    expect(wrongNode.status).toBe("conflict");

    const wrongMode = evaluateNodeServerReadiness(
      { ok: true, mode: "embedded", pid: 9001, appVersion: "0.1.0-beta.9" },
      { port: 7421, expectedNodeId: "node_win_1", expectedVersion: "0.1.0-beta.9" },
    );
    expect(wrongMode.status).toBe("conflict");
  });

  it("accepts readiness only when ok, identity, version, and new PID match", () => {
    const res = evaluateNodeServerReadiness(
      {
        ok: true,
        mode: "node_server",
        nodeId: "node_win_1",
        pid: 5100,
        appVersion: "0.1.0-beta.9",
      },
      {
        port: 7421,
        expectedNodeId: "node_win_1",
        expectedVersion: "0.1.0-beta.9",
        previousPid: 4200,
      },
    );
    expect(res).toEqual({ status: "ready" });
  });

  it("evaluates daemon readiness against outdated version and previous PID", () => {
    const stale = evaluateDaemonReadiness(
      { ok: true, pid: 100, appVersion: "0.1.0-beta.5" },
      { expectedVersion: "0.1.0-beta.9", previousPid: 100 },
    );
    expect(stale.status).toBe("conflict");

    const fresh = evaluateDaemonReadiness(
      { ok: true, pid: 200, appVersion: "0.1.0-beta.9" },
      { expectedVersion: "0.1.0-beta.9", previousPid: 100 },
    );
    expect(fresh).toEqual({ status: "ready" });
  });

  it("throws explicit actionable errors from assertPostRestartHealth on conflict or crashed startup", () => {
    expect(() =>
      assertPostRestartHealth({
        serviceLabel: "vael-node",
        ready: false,
        evaluation: {
          status: "conflict",
          reason:
            "Port 7421 is still occupied by an outdated node process (v0.1.0-beta.5, pid=4200); expected v0.1.0-beta.9",
        },
        newPid: null,
        isNewPidAlive: false,
        logPath: "C:\\Users\\admin\\.vael-node\\vael-node.log",
        expectedVersion: "0.1.0-beta.9",
      }),
    ).toThrow(/outdated node process.*0\.1\.0-beta\.5/);

    expect(() =>
      assertPostRestartHealth({
        serviceLabel: "vael-node",
        ready: false,
        evaluation: { status: "waiting" },
        newPid: 5100,
        isNewPidAlive: false,
        logPath: "C:\\Users\\admin\\.vael-node\\vael-node.log",
        expectedVersion: "0.1.0-beta.9",
      }),
    ).toThrow(/replacement process is not running/);

    // Does not throw when ready is true
    expect(() =>
      assertPostRestartHealth({
        serviceLabel: "vael-node",
        ready: true,
        evaluation: { status: "ready" },
        newPid: 5100,
        isNewPidAlive: true,
        logPath: "C:\\Users\\admin\\.vael-node\\vael-node.log",
        expectedVersion: "0.1.0-beta.9",
      }),
    ).not.toThrow();
  });

  it("parses structured node server health responses safely", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          mode: "node_server",
          nodeId: "node_win",
          pid: 7777,
          appVersion: "0.1.0-beta.9",
          paired: true,
          connected: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const parsed = await fetchNodeServerHealth(7421, { fetchFn: fakeFetch });
    expect(parsed).toEqual({
      ok: true,
      mode: "node_server",
      nodeId: "node_win",
      pid: 7777,
      appVersion: "0.1.0-beta.9",
      paired: true,
      connected: true,
    });
  });
});
