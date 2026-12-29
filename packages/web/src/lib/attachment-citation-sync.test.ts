import { describe, expect, it } from "vitest";
import {
  type AutoCitedAttachmentState,
  computeAttachmentCitationSync,
} from "./attachment-citation-sync.js";

describe("computeAttachmentCitationSync", () => {
  it("waits until pending_insert token appears in prompt before enabling bidirectional removal", () => {
    const autoCited = new Map<string, AutoCitedAttachmentState>([["loc_1", "pending_insert"]]);
    const active = [{ localId: "loc_1", recordId: null }];

    // Lexical has not committed @loc_1 yet — must not soft-delete prematurely
    expect(
      computeAttachmentCitationSync({
        prompt: "look at this ",
        activeAttachments: active,
        autoCitedMap: autoCited,
        softDeletedAttachments: [],
      }),
    ).toEqual({
      markSynced: [],
      softDeleteLocalIds: [],
      restoreLocalIds: [],
      pruneTrackedLocalIds: [],
    });

    // Once Lexical commits @loc_1, transition to synced
    expect(
      computeAttachmentCitationSync({
        prompt: "look at this @loc_1 ",
        activeAttachments: active,
        autoCitedMap: autoCited,
        softDeletedAttachments: [],
      }),
    ).toEqual({
      markSynced: ["loc_1"],
      softDeleteLocalIds: [],
      restoreLocalIds: [],
      pruneTrackedLocalIds: [],
    });
  });

  it("soft-deletes a synced auto-cited attachment only when all inline citations (local or server ID) are gone", () => {
    const autoCited = new Map<string, AutoCitedAttachmentState>([["loc_1", "synced"]]);
    const active = [
      { localId: "loc_1", recordId: "att_abc" },
      // Uploaded via picker/drop — not in autoCitedMap
      { localId: "loc_2", recordId: "att_def" },
    ];

    // Still cited by upgraded server ID @att_abc — keep it
    expect(
      computeAttachmentCitationSync({
        prompt: "compare @att_abc and details",
        activeAttachments: active,
        autoCitedMap: autoCited,
        softDeletedAttachments: [],
      }).softDeleteLocalIds,
    ).toEqual([]);

    // All citations removed — soft-delete only loc_1, never touch picker attachment loc_2
    expect(
      computeAttachmentCitationSync({
        prompt: "compare and details",
        activeAttachments: active,
        autoCitedMap: autoCited,
        softDeletedAttachments: [],
      }).softDeleteLocalIds,
    ).toEqual(["loc_1"]);
  });

  it("restores a soft-deleted attachment when Undo or Cut+Paste brings back its @loc_ or @att_ token", () => {
    const softDeleted = [{ localId: "loc_1", recordId: "att_abc" }];

    // Undo restores the pre-upgrade @loc_1 token
    expect(
      computeAttachmentCitationSync({
        prompt: "check @loc_1 please",
        activeAttachments: [],
        autoCitedMap: new Map(),
        softDeletedAttachments: softDeleted,
      }).restoreLocalIds,
    ).toEqual(["loc_1"]);

    // Cut + Paste restores the upgraded @att_abc token
    expect(
      computeAttachmentCitationSync({
        prompt: "moved to end @att_abc",
        activeAttachments: [],
        autoCitedMap: new Map(),
        softDeletedAttachments: softDeleted,
      }).restoreLocalIds,
    ).toEqual(["loc_1"]);
  });

  it("prunes stale tracked entries that were already removed manually from the tray", () => {
    const autoCited = new Map<string, AutoCitedAttachmentState>([["loc_gone", "synced"]]);
    expect(
      computeAttachmentCitationSync({
        prompt: "",
        activeAttachments: [],
        autoCitedMap: autoCited,
        softDeletedAttachments: [],
      }),
    ).toEqual({
      markSynced: [],
      softDeleteLocalIds: [],
      restoreLocalIds: [],
      pruneTrackedLocalIds: ["loc_gone"],
    });
  });

  it("never soft-deletes when AST editorReferences still contain the inline chip during ASCII/IME typing before it", () => {
    const autoCited = new Map<string, AutoCitedAttachmentState>([["loc_1", "synced"]]);
    const active = [{ localId: "loc_1", recordId: "att_abc" }];

    // Even if raw prompt temporarily looks like "kan@att_abc " (pinyin before chip), AST still holds the node
    expect(
      computeAttachmentCitationSync({
        prompt: "kan@att_abc ",
        editorReferences: [{ kind: "attachment", raw: "@att_abc" }],
        activeAttachments: active,
        autoCitedMap: autoCited,
        softDeletedAttachments: [],
      }),
    ).toEqual({
      markSynced: [],
      softDeleteLocalIds: [],
      restoreLocalIds: [],
      pruneTrackedLocalIds: [],
    });

    // When the inline ReferenceNode is actually removed from AST, soft-delete fires cleanly
    expect(
      computeAttachmentCitationSync({
        prompt: "kan ",
        editorReferences: [],
        activeAttachments: active,
        autoCitedMap: autoCited,
        softDeletedAttachments: [],
      }).softDeleteLocalIds,
    ).toEqual(["loc_1"]);
  });
});
