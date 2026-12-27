import { BRAND } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  downloadHubBundle,
  pushHubHandoffViaLocalHub,
  uploadHubBundle,
} from "../src/main/runtime/hub-migration-client.js";

describe("hub-migration-client", () => {
  it("downloads and uploads .vael-hub bundles with bearer auth and metadata headers", async () => {
    const payload = Buffer.from("VHB1-test-payload", "utf8");
    const authSeen: string[] = [];

    const downloaded = await downloadHubBundle("http://127.0.0.1:7420/", {
      token: "vael_tok_local",
      fetchFn: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        authSeen.push(headers.Authorization ?? "");
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: {
            "X-Vael-Source-Node-Id": "node_macbook_1234",
            "X-Vael-Remapped-Legacy": "1",
            "X-Vael-Bundle-Sha256": "deadbeef",
          },
        });
      },
    });

    expect(authSeen[0]).toBe("Bearer vael_tok_local");
    expect(downloaded.buffer).toEqual(payload);
    expect(downloaded.sourceNodeId).toBe("node_macbook_1234");
    expect(downloaded.remappedFromLegacy).toBe(true);
    expect(downloaded.bundleSha256).toBe("deadbeef");

    const uploaded = await uploadHubBundle("https://mac-mini.ts.net/", downloaded.buffer, {
      token: "vael_tok_remote",
      force: true,
      fetchFn: async (url, init) => {
        expect(String(url)).toBe("https://mac-mini.ts.net/api/system/hub-bundle/import?force=1");
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe("Bearer vael_tok_remote");
        return new Response(
          JSON.stringify({
            importedSourceNodeId: "node_macbook_1234",
            newMachineNodeId: "node_macmini_5678",
            reattachPairingCode: "ABCD-EFGH-IJKL",
            tasksImported: 4,
            nodesImported: 1,
            reposImported: 2,
            attachmentsRestored: 3,
            restartRequired: true,
          }),
          { status: 201 },
        );
      },
    });

    expect(uploaded.reattachPairingCode).toBe("ABCD-EFGH-IJKL");
    expect(uploaded.tasksImported).toBe(4);
    expect(uploaded.restartRequired).toBe(true);
    expect(uploaded.reattachCommand).toContain(
      `${BRAND.cli} node join https://mac-mini.ts.net --code ABCD-EFGH-IJKL`,
    );
  });

  it("delegates migration to POST /api/system/hub-handoff/push and falls back on 404", async () => {
    const res = await pushHubHandoffViaLocalHub("http://127.0.0.1:7420", {
      targetUrl: "https://mac-mini.ts.net",
      localToken: "vael_local",
      handoffCode: "2345-6789-ABCD",
      fetchFn: async (url, init) => {
        expect(String(url)).toBe("http://127.0.0.1:7420/api/system/hub-handoff/push");
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.targetUrl).toBe("https://mac-mini.ts.net");
        expect(body.handoffCode).toBe("2345-6789-ABCD");
        return new Response(
          JSON.stringify({
            ok: true,
            targetUrl: "https://mac-mini.ts.net",
            targetNodeId: "node_macmini",
            importedSourceNodeId: "node_macbook",
            promotedExistingNode: true,
            reattachPairingCode: "WXYZ-2345-6789",
            reattachCommand: `${BRAND.cli} down && ${BRAND.cli} node join https://mac-mini.ts.net --code WXYZ-2345-6789 --id node_macbook --data-dir ~/${BRAND.dataDirName}`,
            tasksImported: 5,
            nodesImported: 2,
            reposImported: 3,
            attachmentsRestored: 1,
            reloaded: true,
            restartRequired: false,
          }),
          { status: 200 },
        );
      },
    });
    expect(res.reloaded).toBe(true);
    expect(res.promotedExistingNode).toBe(true);
    expect(res.reattachCommand).toContain(`${BRAND.cli} node join`);

    // Fallback when older local Hub returns 404 for /api/system/hub-handoff/push
    let calls = 0;
    const fallback = await pushHubHandoffViaLocalHub("http://127.0.0.1:7420", {
      targetUrl: "https://mac-mini.ts.net",
      handoffCode: "2345-6789-ABCD",
      fetchFn: async (url, init) => {
        calls += 1;
        if (String(url).endsWith("/api/system/hub-handoff/push")) {
          return new Response("Not Found", { status: 404 });
        }
        if (String(url).endsWith("/api/system/hub-bundle/export")) {
          return new Response(new Uint8Array(Buffer.from("VHB1")), {
            status: 200,
            headers: { "X-Vael-Source-Node-Id": "node_macbook" },
          });
        }
        const headers = init?.headers as Record<string, string>;
        expect(headers["X-Vael-Handoff-Code"]).toBe("2345-6789-ABCD");
        return new Response(
          JSON.stringify({
            importedSourceNodeId: "node_macbook",
            newMachineNodeId: "node_macmini",
            reattachPairingCode: "WXYZ-2345-6789",
            tasksImported: 2,
            nodesImported: 1,
            reposImported: 1,
            attachmentsRestored: 0,
            reloaded: true,
            restartRequired: false,
          }),
          { status: 201 },
        );
      },
    });
    expect(calls).toBe(3);
    expect(fallback.reloaded).toBe(true);
    expect(fallback.reattachCommand).toContain(`${BRAND.cli} node join`);
  });
});
