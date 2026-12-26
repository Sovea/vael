import type { RepoRefsResult } from "@vael/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { vaelApi } from "../api/client.js";
import {
  clearRepoRefsCache,
  ensureRepoRefs,
  getRepoRefsSnapshot,
  REPO_REFS_FRESH_TTL_MS,
  resolveEffectiveDefaultBaseRef,
} from "./repo-refs-cache.js";

function makeRefsResult(patch: Partial<RepoRefsResult> = {}): RepoRefsResult {
  return {
    repoId: "repo_1",
    repoSlug: "vael",
    nodeId: "node_1",
    defaultBranch: "main",
    primaryRemote: "origin",
    resolvedDefaultRef: "origin/main",
    localHeadBranch: "feat/mobile-sync",
    localHeadDirtyCount: 0,
    fetched: false,
    fetchWarning: null,
    refs: [
      {
        ref: "feat/mobile-sync",
        name: "feat/mobile-sync",
        kind: "local_head",
        sha: "abc1234",
        subject: "polish branch picker",
        committedAt: 1_700_000_000_000,
        isDefault: false,
        isCurrentLocalHead: true,
        dirty: false,
        dirtyFilesCount: 0,
      },
      {
        ref: "origin/main",
        name: "origin/main",
        kind: "default",
        sha: "def5678",
        subject: "mainline",
        committedAt: 1_699_900_000_000,
        isDefault: true,
        isCurrentLocalHead: false,
        dirty: false,
        dirtyFilesCount: 0,
      },
    ],
    ...patch,
  };
}

describe("repo-refs SWR cache", () => {
  afterEach(() => {
    clearRepoRefsCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reuses fresh cached refs without refetching on reopen, revalidates silently when stale, and supports explicit remote fetch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T10:00:00Z"));

    const first = makeRefsResult();
    const refreshed = makeRefsResult({ localHeadBranch: "feat/new-branch" });
    const listRepoRefs = vi
      .spyOn(vaelApi, "listRepoRefs")
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(refreshed)
      .mockResolvedValueOnce(makeRefsResult({ fetched: true }));

    // Cold fetch
    const res1 = await ensureRepoRefs("repo_1", { nodeId: "node_1" });
    expect(res1?.localHeadBranch).toBe("feat/mobile-sync");
    expect(listRepoRefs).toHaveBeenCalledTimes(1);

    // Reopen within TTL -> 0 network requests, instant cache hit
    vi.advanceTimersByTime(REPO_REFS_FRESH_TTL_MS - 1_000);
    const res2 = await ensureRepoRefs("repo_1", { nodeId: "node_1" });
    expect(res2?.localHeadBranch).toBe("feat/mobile-sync");
    expect(listRepoRefs).toHaveBeenCalledTimes(1);

    // Reopen past TTL -> cached data stays present while silently revalidating
    vi.advanceTimersByTime(2_000);
    const revalPromise = ensureRepoRefs("repo_1", { nodeId: "node_1" });
    const duringReval = getRepoRefsSnapshot("repo_1", { nodeId: "node_1" });
    expect(duringReval.loading).toBe(false);
    expect(duringReval.revalidating).toBe(true);
    expect(duringReval.data?.localHeadBranch).toBe("feat/mobile-sync");

    await revalPromise;
    expect(listRepoRefs).toHaveBeenCalledTimes(2);
    expect(getRepoRefsSnapshot("repo_1", { nodeId: "node_1" }).data?.localHeadBranch).toBe(
      "feat/new-branch",
    );

    // Explicit Fetch bypasses TTL and passes fetch: true
    await ensureRepoRefs("repo_1", { nodeId: "node_1", fetchRemote: true });
    expect(listRepoRefs).toHaveBeenLastCalledWith(
      "repo_1",
      expect.objectContaining({ fetch: true, nodeId: "node_1" }),
    );
  });

  it("resolves effective default base ref for local_head, detached HEAD, remote-only repos, and remote_default", () => {
    const localData = makeRefsResult({ localHeadBranch: "feat/auth", localHeadDirtyCount: 2 });
    expect(
      resolveEffectiveDefaultBaseRef({
        data: localData,
        defaultBranch: "main",
        baseStrategy: "local_head",
        hasLocalCheckout: true,
      }),
    ).toEqual({
      ref: "feat/auth",
      label: "feat/auth",
      isLocalCheckout: true,
      dirtyCount: 2,
    });

    // Detached HEAD in local checkout
    const detachedData = makeRefsResult({
      localHeadBranch: null,
      localHeadDirtyCount: 1,
      refs: [
        {
          ref: "HEAD",
          name: "HEAD (9f8e7d6)",
          kind: "local_head",
          sha: "9f8e7d6",
          subject: "tag release",
          committedAt: 1_700_000_000_000,
          isDefault: false,
          isCurrentLocalHead: true,
          dirty: true,
          dirtyFilesCount: 1,
        },
      ],
    });
    expect(
      resolveEffectiveDefaultBaseRef({
        data: detachedData,
        defaultBranch: "main",
        baseStrategy: "local_head",
        hasLocalCheckout: true,
      }),
    ).toEqual({
      ref: "HEAD",
      label: "HEAD (9f8e7d6)",
      isLocalCheckout: true,
      dirtyCount: 1,
    });

    // Remote-only repo under local_head gracefully falls back to main
    expect(
      resolveEffectiveDefaultBaseRef({
        data: null,
        defaultBranch: "main",
        baseStrategy: "local_head",
        hasLocalCheckout: false,
      }),
    ).toEqual({
      ref: "main",
      label: "main",
      isLocalCheckout: false,
      dirtyCount: 0,
    });

    // Explicit remote_default strategy always uses origin/main
    expect(
      resolveEffectiveDefaultBaseRef({
        data: localData,
        defaultBranch: "main",
        baseStrategy: "remote_default",
        hasLocalCheckout: true,
      }),
    ).toEqual({
      ref: "origin/main",
      label: "main",
      isLocalCheckout: false,
      dirtyCount: 0,
    });
  });
});
