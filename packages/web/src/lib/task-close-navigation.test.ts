import { describe, expect, it } from "vitest";
import { resolvePostCloseNavigation } from "./task-close-navigation.js";

describe("resolvePostCloseNavigation", () => {
  const sampleTasks = [
    { id: "t1", status: "active" as const, updatedAt: 100 },
    { id: "t2", status: "active" as const, updatedAt: 300 },
    { id: "t3", status: "active" as const, updatedAt: 200 },
    { id: "t4", status: "completed" as const, updatedAt: 500 },
  ];

  it("stays on the current task when archiving a different task from the sidebar", () => {
    const decision = resolvePostCloseNavigation({
      selectedTaskId: "t1",
      closedTaskId: "t2",
      allTasks: sampleTasks,
      orderedVisibleOpenIds: ["t1", "t2", "t3"],
    });
    expect(decision).toEqual({ kind: "stay" });
  });

  it("advances to the next visible open task when archiving the selected task", () => {
    const decision = resolvePostCloseNavigation({
      selectedTaskId: "t1",
      closedTaskId: "t1",
      allTasks: sampleTasks,
      orderedVisibleOpenIds: ["t1", "t2", "t3"],
    });
    expect(decision).toEqual({ kind: "select_task", taskId: "t2" });
  });

  it("falls back to the previous visible open task when archiving the last visible row", () => {
    const decision = resolvePostCloseNavigation({
      selectedTaskId: "t3",
      closedTaskId: "t3",
      allTasks: sampleTasks,
      orderedVisibleOpenIds: ["t1", "t2", "t3"],
    });
    expect(decision).toEqual({ kind: "select_task", taskId: "t2" });
  });

  it("falls back to the most recently updated global open task when the filtered sidebar list is emptied", () => {
    const decision = resolvePostCloseNavigation({
      selectedTaskId: "t1",
      closedTaskId: "t1",
      allTasks: sampleTasks,
      orderedVisibleOpenIds: ["t1"],
    });
    // t2 has updatedAt 300 > t3 (200); t4 is completed so ignored
    expect(decision).toEqual({ kind: "select_task", taskId: "t2" });
  });

  it("navigates to New Task home when no open tasks remain", () => {
    const decision = resolvePostCloseNavigation({
      selectedTaskId: "t1",
      closedTaskId: "t1",
      allTasks: [
        { id: "t1", status: "active", updatedAt: 100 },
        { id: "t4", status: "completed", updatedAt: 500 },
        { id: "t5", status: "killed", updatedAt: 600 },
      ],
      orderedVisibleOpenIds: ["t1"],
    });
    expect(decision).toEqual({ kind: "new_task" });
  });
});
