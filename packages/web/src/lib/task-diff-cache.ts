import type { TaskRepoDiff } from "@vael/shared";
import { useEffect, useState } from "react";
import { vaelApi } from "../api/client.js";

interface TaskDiffSummaryEntry {
  refreshKey: number;
  diffs: TaskRepoDiff[];
}

interface InFlightSummary {
  refreshKey: number;
  controller: AbortController;
  subscribers: number;
}

const EMPTY_DIFFS: TaskRepoDiff[] = [];
const MAX_CACHED_TASKS = 40;

const summaryCache = new Map<string, TaskDiffSummaryEntry>();
const inFlightSummaries = new Map<string, InFlightSummary>();
const listenersByTask = new Map<string, Set<() => void>>();

function notifyTaskListeners(taskId: string): void {
  const set = listenersByTask.get(taskId);
  if (!set) return;
  for (const fn of set) {
    fn();
  }
}

function storeSummary(taskId: string, refreshKey: number, diffs: TaskRepoDiff[]): void {
  if (summaryCache.has(taskId)) {
    summaryCache.delete(taskId);
  } else if (summaryCache.size >= MAX_CACHED_TASKS) {
    const oldest = summaryCache.keys().next().value;
    if (oldest !== undefined) summaryCache.delete(oldest);
  }
  summaryCache.set(taskId, { refreshKey, diffs });
  notifyTaskListeners(taskId);
}

/**
 * Seeds the shared diff summary cache (e.g. from a full `DiffInspectorDrawer` load) so
 * ambient views and side panels update without firing a redundant summary request.
 */
export function seedTaskDiffSummary(
  taskId: string,
  refreshKey: number,
  diffs: TaskRepoDiff[],
): void {
  storeSummary(taskId, refreshKey, diffs);
}

/** Clears all cached and in-flight diff summaries (primarily for unit tests). */
export function resetTaskDiffSummaryCache(): void {
  for (const flight of inFlightSummaries.values()) {
    flight.controller.abort();
  }
  inFlightSummaries.clear();
  summaryCache.clear();
  listenersByTask.clear();
}

function acquireSummaryFetch(taskId: string, refreshKey: number): () => void {
  const cached = summaryCache.get(taskId);
  if (cached && cached.refreshKey === refreshKey) {
    return () => {};
  }

  const existing = inFlightSummaries.get(taskId);
  if (existing && existing.refreshKey === refreshKey) {
    existing.subscribers += 1;
    return () => {
      existing.subscribers -= 1;
      if (existing.subscribers <= 0 && inFlightSummaries.get(taskId) === existing) {
        existing.controller.abort();
        inFlightSummaries.delete(taskId);
      }
    };
  }

  if (existing) {
    existing.controller.abort();
    inFlightSummaries.delete(taskId);
  }

  const controller = new AbortController();
  const flight: InFlightSummary = {
    refreshKey,
    controller,
    subscribers: 1,
  };
  inFlightSummaries.set(taskId, flight);

  void vaelApi
    .getTaskDiff(taskId, { includePatches: false, signal: controller.signal })
    .then((res) => {
      if (controller.signal.aborted) return;
      if (inFlightSummaries.get(taskId) === flight) {
        inFlightSummaries.delete(taskId);
      }
      storeSummary(taskId, refreshKey, res.diffs);
    })
    .catch(() => {
      if (inFlightSummaries.get(taskId) === flight) {
        inFlightSummaries.delete(taskId);
      }
      if (!controller.signal.aborted) {
        storeSummary(taskId, refreshKey, []);
      }
    });

  return () => {
    flight.subscribers -= 1;
    if (flight.subscribers <= 0 && inFlightSummaries.get(taskId) === flight) {
      flight.controller.abort();
      inFlightSummaries.delete(taskId);
    }
  };
}

/**
 * Shared single-source-of-truth hook for lightweight per-task diff summaries (`includePatches=false`).
 * Coalesces concurrent subscribers (`TaskDetailView`, `TaskInspectorDrawer`, etc.) into a single
 * HTTP request and aborts in-flight work as soon as all subscribers unmount or switch tasks.
 */
export function useTaskDiffSummary(
  taskId: string,
  refreshKey: number,
  enabled: boolean,
): TaskRepoDiff[] {
  const [, setVersion] = useState(0);

  useEffect(() => {
    let set = listenersByTask.get(taskId);
    if (!set) {
      set = new Set();
      listenersByTask.set(taskId, set);
    }
    const onUpdate = () => setVersion((v) => v + 1);
    set.add(onUpdate);

    const releaseFetch = enabled ? acquireSummaryFetch(taskId, refreshKey) : undefined;
    return () => {
      releaseFetch?.();
      const current = listenersByTask.get(taskId);
      if (current) {
        current.delete(onUpdate);
        if (current.size === 0) listenersByTask.delete(taskId);
      }
    };
  }, [taskId, refreshKey, enabled]);

  if (!enabled) return EMPTY_DIFFS;
  return summaryCache.get(taskId)?.diffs ?? EMPTY_DIFFS;
}
