import { describe, expect, it } from "vitest";
import type { InspectorTabInstance } from "../store/vael-store.js";
import { getVisibleInspectorTabs, shouldCloseInspectorAfterTabClose } from "./inspector-tabs.js";

function makeToolTab(id: string, tool: "diff" | "files" | "terminal"): InspectorTabInstance {
  return { id, tool };
}

function makePreviewTab(id: string, taskId: string, filePath = "README.md"): InspectorTabInstance {
  return {
    id,
    tool: "preview",
    isPreviewSlot: true,
    preview: {
      kind: "file",
      taskId,
      filePath,
      label: filePath,
    },
  };
}

describe("inspector-tabs", () => {
  it("filters task-scoped preview tabs while preserving shared tool tabs", () => {
    const tabs: InspectorTabInstance[] = [
      makeToolTab("tab_diff", "diff"),
      makePreviewTab("tab_prev_a", "tsk_a", "a.ts"),
      makePreviewTab("tab_prev_b", "tsk_b", "b.ts"),
    ];

    expect(getVisibleInspectorTabs(tabs, "tsk_a").map((t) => t.id)).toEqual([
      "tab_diff",
      "tab_prev_a",
    ]);
    expect(getVisibleInspectorTabs(tabs, "tsk_b").map((t) => t.id)).toEqual([
      "tab_diff",
      "tab_prev_b",
    ]);
    expect(getVisibleInspectorTabs(tabs, "tsk_c").map((t) => t.id)).toEqual(["tab_diff"]);
  });

  it("closes the drawer when closing the only visible tab", () => {
    const tabs = [makeToolTab("tab_diff", "diff")];
    expect(shouldCloseInspectorAfterTabClose(tabs, "tsk_a", "tab_diff")).toBe(true);
  });

  it("keeps the drawer open when another visible tab remains", () => {
    const tabs = [makeToolTab("tab_diff", "diff"), makePreviewTab("tab_prev_a", "tsk_a")];
    expect(shouldCloseInspectorAfterTabClose(tabs, "tsk_a", "tab_diff")).toBe(false);
    expect(shouldCloseInspectorAfterTabClose(tabs, "tsk_a", "tab_prev_a")).toBe(false);
  });

  it("closes the drawer when closing the last visible tab even if another task has hidden preview tabs", () => {
    const tabs = [makePreviewTab("tab_prev_a", "tsk_a"), makeToolTab("tab_diff", "diff")];
    // On tsk_b, only tab_diff is visible; closing it leaves tsk_b with zero visible tabs.
    expect(shouldCloseInspectorAfterTabClose(tabs, "tsk_b", "tab_diff")).toBe(true);
    // On tsk_a, tab_prev_a is also visible, so closing tab_diff keeps the drawer open.
    expect(shouldCloseInspectorAfterTabClose(tabs, "tsk_a", "tab_diff")).toBe(false);
  });

  it("does not close the drawer when closing an unknown or non-visible tab id", () => {
    const tabs = [makePreviewTab("tab_prev_a", "tsk_a")];
    expect(shouldCloseInspectorAfterTabClose(tabs, "tsk_b", "tab_prev_a")).toBe(false);
    expect(shouldCloseInspectorAfterTabClose(tabs, "tsk_a", "tab_missing")).toBe(false);
  });
});
