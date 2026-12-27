import { describe, expect, it } from "vitest";
import { downloadHubBundle, uploadHubBundle } from "../src/main/runtime/hub-migration-client.js";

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
  });
});
