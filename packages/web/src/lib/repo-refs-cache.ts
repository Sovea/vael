import type { DefaultBaseStrategy, RepoRefsResult } from "@vael/shared";
import { useEffect, useSyncExternalStore } from "react";
import { vaelApi } from "../api/client.js";

/** Reopening a branch picker within this window uses cached refs with zero network calls. */
export const REPO_REFS_FRESH_TTL_MS = 30_000;

export interface RepoRefsQueryOptions {
  nodeId?: string;
  excludeTaskId?: string;
}

export interface RepoRefsCacheEntry {
  data: RepoRefsResult | null;
  fetchedAt: number | null;
  /** True only during a cold load when no cached refs exist yet. */
  loading: boolean;
  /** True during a silent background refresh while cached refs stay interactive. */
  revalidating: boolean;
  /** True during an explicit user-triggered remote `git fetch`. */
  fetching: boolean;
  error: string | null;
}

const EMPTY_ENTRY: RepoRefsCacheEntry = Object.freeze({
  data: null,
  fetchedAt: null,
  loading: false,
  revalidating: false,
  fetching: false,
  error: null,
});

const cache = new Map<string, RepoRefsCacheEntry>();
const inFlight = new Map<string, Promise<RepoRefsResult | null>>();
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function repoRefsCacheKey(repoRef: string, options: RepoRefsQueryOptions = {}): string {
  return `${repoRef}::${options.nodeId ?? ""}::${options.excludeTaskId ?? ""}`;
}

function getBaseCacheEntry(repoRef: string, nodeId?: string): RepoRefsCacheEntry | undefined {
  return cache.get(repoRefsCacheKey(repoRef, { nodeId }));
}

export function getRepoRefsSnapshot(
  repoRef: string | null | undefined,
  options: RepoRefsQueryOptions = {},
): RepoRefsCacheEntry {
  if (!repoRef) return EMPTY_ENTRY;
  const key = repoRefsCacheKey(repoRef, options);
  const direct = cache.get(key);
  if (direct) return direct;
  // Seed task-scoped pickers from the shared base cache so reopening never flashes empty.
  if (options.excludeTaskId) {
    const base = getBaseCacheEntry(repoRef, options.nodeId);
    if (base?.data) {
      const filtered: RepoRefsCacheEntry = {
        ...base,
        data: {
          ...base.data,
          refs: base.data.refs.filter((r) => r.taskId !== options.excludeTaskId),
        },
      };
      cache.set(key, filtered);
      return filtered;
    }
  }
  return EMPTY_ENTRY;
}

export function subscribeRepoRefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setEntry(key: string, next: RepoRefsCacheEntry): void {
  cache.set(key, next);
  emitChange();
}

export function ensureRepoRefs(
  repoRef: string,
  options: RepoRefsQueryOptions & { force?: boolean; fetchRemote?: boolean } = {},
): Promise<RepoRefsResult | null> {
  const key = repoRefsCacheKey(repoRef, options);
  const fetchRemote = Boolean(options.fetchRemote);
  const existing = getRepoRefsSnapshot(repoRef, options);
  const now = Date.now();

  if (
    !fetchRemote &&
    !options.force &&
    existing.data &&
    existing.fetchedAt !== null &&
    now - existing.fetchedAt < REPO_REFS_FRESH_TTL_MS
  ) {
    return Promise.resolve(existing.data);
  }

  const flightKey = fetchRemote ? `${key}::fetch` : key;
  const inflightPromise = inFlight.get(flightKey);
  if (inflightPromise) return inflightPromise;

  const hasData = Boolean(existing.data);
  setEntry(key, {
    ...existing,
    loading: !hasData && !fetchRemote,
    revalidating: hasData && !fetchRemote,
    fetching: fetchRemote,
    error: null,
  });

  const job = vaelApi
    .listRepoRefs(repoRef, {
      fetch: fetchRemote,
      nodeId: options.nodeId,
      excludeTaskId: options.excludeTaskId,
    })
    .then((result) => {
      const completedAt = Date.now();
      setEntry(key, {
        data: result,
        fetchedAt: completedAt,
        loading: false,
        revalidating: false,
        fetching: false,
        error: null,
      });
      // Keep the base entry in sync when an explicit fetch completes from a task-scoped picker.
      if (options.excludeTaskId && fetchRemote) {
        const baseKey = repoRefsCacheKey(repoRef, { nodeId: options.nodeId });
        const basePrev = cache.get(baseKey);
        if (basePrev) {
          cache.set(baseKey, {
            ...basePrev,
            data: result,
            fetchedAt: completedAt,
            loading: false,
            revalidating: false,
            fetching: false,
            error: null,
          });
          emitChange();
        }
      }
      return result;
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const latest = cache.get(key) ?? existing;
      setEntry(key, {
        ...latest,
        loading: false,
        revalidating: false,
        fetching: false,
        error: message,
      });
      return null;
    })
    .finally(() => {
      inFlight.delete(flightKey);
    });

  inFlight.set(flightKey, job);
  return job;
}

export function useRepoRefs(
  repoRef: string | null | undefined,
  options: RepoRefsQueryOptions & { enabled?: boolean } = {},
): RepoRefsCacheEntry {
  const { nodeId, excludeTaskId, enabled = true } = options;
  const entry = useSyncExternalStore(
    subscribeRepoRefs,
    () => getRepoRefsSnapshot(repoRef, { nodeId, excludeTaskId }),
    () => EMPTY_ENTRY,
  );

  useEffect(() => {
    if (!enabled || !repoRef) return;
    void ensureRepoRefs(repoRef, { nodeId, excludeTaskId });
  }, [enabled, repoRef, nodeId, excludeTaskId]);

  return entry;
}

/**
 * Resolves the effective implicit base ref that `mountRepo` will branch from when no explicit
 * override is chosen, keeping the staged chip, mount dialog, and branch picker 100% consistent.
 */
export function resolveEffectiveDefaultBaseRef(input: {
  data: RepoRefsResult | null;
  defaultBranch?: string;
  baseStrategy: DefaultBaseStrategy;
  hasLocalCheckout: boolean;
}): {
  /** Exact Git ref matched against `RepoRefEntry.ref` (null while cold-loading local HEAD). */
  ref: string | null;
  /** Short readable label for chips and buttons. */
  label: string;
  /** True when the resolved default is the repo's currently checked-out local branch/HEAD. */
  isLocalCheckout: boolean;
  /** Count of uncommitted files on local checkout when `isLocalCheckout` is true. */
  dirtyCount: number;
} {
  const fallbackMain = input.defaultBranch || "main";
  const remoteDefault = input.data?.resolvedDefaultRef ?? fallbackMain;

  if (input.baseStrategy === "local_head" && input.hasLocalCheckout) {
    if (input.data?.localHeadBranch) {
      return {
        ref: input.data.localHeadBranch,
        label: input.data.localHeadBranch,
        isLocalCheckout: true,
        dirtyCount: input.data.localHeadDirtyCount,
      };
    }
    const detached = input.data?.refs.find((r) => r.kind === "local_head" && r.ref === "HEAD");
    if (detached) {
      return {
        ref: "HEAD",
        label: detached.sha ? `HEAD (${detached.sha})` : "HEAD",
        isLocalCheckout: true,
        dirtyCount: input.data?.localHeadDirtyCount ?? 0,
      };
    }
    if (input.data) {
      return {
        ref: remoteDefault,
        label: remoteDefault.replace(/^(origin|upstream)\//, "") || fallbackMain,
        isLocalCheckout: false,
        dirtyCount: 0,
      };
    }
    // Cold load before first local HEAD read completes: show quiet fallback without flashing "main".
    return {
      ref: null,
      label: "current branch",
      isLocalCheckout: true,
      dirtyCount: 0,
    };
  }

  return {
    ref: remoteDefault,
    label: remoteDefault.replace(/^(origin|upstream)\//, "") || fallbackMain,
    isLocalCheckout: false,
    dirtyCount: 0,
  };
}

export function clearRepoRefsCache(): void {
  cache.clear();
  inFlight.clear();
  emitChange();
}
