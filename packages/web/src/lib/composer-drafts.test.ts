import { beforeEach, describe, expect, it } from "vitest";
import type { ComposerAttachmentItem } from "../components/AttachmentGallery.js";
import {
  beginOptimisticComposerSubmit,
  deleteComposerDraft,
  EMPTY_COMPOSER_DRAFT,
  finalizeComposerSubmitSuccess,
  getComposerDraft,
  NEW_TASK_DRAFT_KEY,
  patchComposerDraft,
  resetComposerDraftStoreForTest,
  restoreComposerSubmitFailure,
  updateComposerDraftAttachments,
} from "./composer-drafts.js";

function makeAttachment(localId: string, name = "shot.png"): ComposerAttachmentItem {
  return {
    localId,
    name,
    mimeType: "image/png",
    sizeBytes: 128,
    kind: "image",
    source: "paste",
    previewUrl: null,
    rawPastedText: null,
    lineCount: null,
    previewText: null,
    status: "ready",
    record: null,
    error: null,
  };
}

describe("composer-drafts", () => {
  beforeEach(() => {
    resetComposerDraftStoreForTest();
  });

  it("isolates drafts across tasks and the new-task composer", () => {
    patchComposerDraft("tsk_a", { prompt: "Draft for task A", cwdScope: "repos/vael" });
    patchComposerDraft("tsk_b", { prompt: "Draft for task B" });
    patchComposerDraft(NEW_TASK_DRAFT_KEY, {
      prompt: "Brand new task",
      selectedRepos: ["vael"],
    });

    expect(getComposerDraft("tsk_a").prompt).toBe("Draft for task A");
    expect(getComposerDraft("tsk_a").cwdScope).toBe("repos/vael");
    expect(getComposerDraft("tsk_b").prompt).toBe("Draft for task B");
    expect(getComposerDraft("tsk_b").cwdScope).toBe(".");
    expect(getComposerDraft(NEW_TASK_DRAFT_KEY).prompt).toBe("Brand new task");
    expect(getComposerDraft(NEW_TASK_DRAFT_KEY).selectedRepos).toEqual(["vael"]);
    expect(getComposerDraft("tsk_unseen")).toBe(EMPTY_COMPOSER_DRAFT);
  });

  it("clears draft immediately on optimistic submit and finalizes cleanly on success", () => {
    const att = makeAttachment("loc_1");
    patchComposerDraft("tsk_a", { prompt: "Ship it", attachments: [att] });

    const snapshot = beginOptimisticComposerSubmit("tsk_a");
    expect(snapshot.prompt).toBe("Ship it");
    expect(snapshot.attachments).toEqual([att]);

    const midFlight = getComposerDraft("tsk_a");
    expect(midFlight.prompt).toBe("");
    expect(midFlight.attachments).toEqual([]);
    expect(midFlight.submitting).toBe(true);

    // User can immediately start typing a follow-up while the previous request is still in flight
    patchComposerDraft("tsk_a", { prompt: "Follow-up message" });
    finalizeComposerSubmitSuccess("tsk_a", snapshot);

    const settled = getComposerDraft("tsk_a");
    expect(settled.submitting).toBe(false);
    expect(settled.prompt).toBe("Follow-up message");
  });

  it("restores prompt, attachments, and repos on submit failure if the draft is still empty", () => {
    const att = makeAttachment("loc_2");
    patchComposerDraft(NEW_TASK_DRAFT_KEY, {
      prompt: "Create workspace",
      attachments: [att],
      selectedRepos: ["vael"],
      selectedRepoBases: { vael: { baseRef: "dev" } },
    });

    const snapshot = beginOptimisticComposerSubmit(NEW_TASK_DRAFT_KEY, { clearRepos: true });
    expect(getComposerDraft(NEW_TASK_DRAFT_KEY).prompt).toBe("");
    expect(getComposerDraft(NEW_TASK_DRAFT_KEY).selectedRepos).toEqual([]);

    const result = restoreComposerSubmitFailure(NEW_TASK_DRAFT_KEY, snapshot, "Network offline", {
      restoreRepos: true,
    });
    expect(result.restored).toBe(true);

    const afterError = getComposerDraft(NEW_TASK_DRAFT_KEY);
    expect(afterError.submitting).toBe(false);
    expect(afterError.error).toBe("Network offline");
    expect(afterError.prompt).toBe("Create workspace");
    expect(afterError.attachments).toEqual([att]);
    expect(afterError.selectedRepos).toEqual(["vael"]);
    expect(afterError.selectedRepoBases).toEqual({ vael: { baseRef: "dev" } });
  });

  it("does not clobber a newly typed message when an earlier submit fails", () => {
    patchComposerDraft("tsk_a", { prompt: "First attempt" });
    const snapshot = beginOptimisticComposerSubmit("tsk_a");
    patchComposerDraft("tsk_a", { prompt: "New draft typed while sending" });

    const result = restoreComposerSubmitFailure("tsk_a", snapshot, "Conflict");
    expect(result.restored).toBe(false);
    expect(getComposerDraft("tsk_a").prompt).toBe("New draft typed while sending");
    expect(getComposerDraft("tsk_a").error).toBe("Conflict");
  });

  it("updates background attachment uploads only for the originating task", () => {
    patchComposerDraft("tsk_a", {
      attachments: [{ ...makeAttachment("loc_a"), status: "uploading" }],
    });
    patchComposerDraft("tsk_b", { attachments: [makeAttachment("loc_b", "other.png")] });

    updateComposerDraftAttachments("tsk_a", (prev) =>
      prev.map((item) => (item.localId === "loc_a" ? { ...item, status: "ready" } : item)),
    );

    expect(getComposerDraft("tsk_a").attachments[0]?.status).toBe("ready");
    expect(getComposerDraft("tsk_b").attachments).toHaveLength(1);
    expect(getComposerDraft("tsk_b").attachments[0]?.localId).toBe("loc_b");

    deleteComposerDraft("tsk_a");
    expect(getComposerDraft("tsk_a")).toBe(EMPTY_COMPOSER_DRAFT);
  });

  it("isolates per-task configOverride, clears on submit, and restores on failure", () => {
    patchComposerDraft("tsk_a", {
      prompt: "Upgrade mode",
      configOverride: { permissionMode: "full_auto", providerOptions: { thought_level: "xhigh" } },
    });
    expect(getComposerDraft("tsk_a").configOverride).toEqual({
      permissionMode: "full_auto",
      providerOptions: { thought_level: "xhigh" },
    });
    expect(getComposerDraft("tsk_b").configOverride).toEqual({});

    const snapshot = beginOptimisticComposerSubmit("tsk_a");
    expect(snapshot.configOverride.permissionMode).toBe("full_auto");
    expect(getComposerDraft("tsk_a").configOverride).toEqual({});

    restoreComposerSubmitFailure("tsk_a", snapshot, "Timeout");
    expect(getComposerDraft("tsk_a").configOverride).toEqual({
      permissionMode: "full_auto",
      providerOptions: { thought_level: "xhigh" },
    });
  });
});
