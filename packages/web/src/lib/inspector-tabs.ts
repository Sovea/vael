import type { InspectorTabInstance } from "../store/vael-store.js";

/**
 * Filter global inspector tabs down to the ones visible for a specific task.
 * Preview tabs are task-scoped; standard tool tabs (diff, files, topology, etc.)
 * are shared across tasks.
 */
export function getVisibleInspectorTabs(
  tabs: readonly InspectorTabInstance[],
  taskId: string,
): InspectorTabInstance[] {
  return tabs.filter(
    (tab) => tab.tool !== "preview" || Boolean(tab.preview && tab.preview.taskId === taskId),
  );
}

/**
 * Return whether closing `closingTabId` leaves zero visible inspector tabs for `taskId`,
 * in which case the side panel drawer should collapse automatically.
 */
export function shouldCloseInspectorAfterTabClose(
  tabs: readonly InspectorTabInstance[],
  taskId: string,
  closingTabId: string,
): boolean {
  const visible = getVisibleInspectorTabs(tabs, taskId);
  return visible.some((tab) => tab.id === closingTabId) && visible.length <= 1;
}
