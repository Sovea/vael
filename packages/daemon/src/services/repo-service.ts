import type {
  BrowseDirectoryInput,
  BrowseDirectoryResult,
  CloneRepoInput,
  CreateRepoInput,
  NodeRepoRecord,
  RegisterRepoInput,
  RepoCoChangeNeighbor,
  RepoEdgeRecord,
  RepoRecord,
  RepoWithLocations,
  UpdateRepoInput,
} from "@vael/shared";
import { createPrefixedId, slugify, VaelError } from "@vael/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { nodeRepos, repoEdges, repos, taskRepos } from "../db/index.js";
import { ControlPlaneService } from "./base.js";
import { normalizeRemoteUrl, parseJsonArray } from "./support.js";

function normalizeLocalPath(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "/" || /^[A-Za-z]:[\\/]?$/.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

function derivePathSegments(raw: string): string[] {
  const normalized = raw.replace(/[\\/]+$/, "");
  const colonIdx = normalized.indexOf(":");
  const tail =
    colonIdx !== -1 && !normalized.includes("://") && !/^[A-Za-z]:/.test(normalized)
      ? normalized.slice(colonIdx + 1)
      : normalized;
  return tail.split(/[\\/]/).filter(Boolean);
}

function deriveBasename(raw: string): string | undefined {
  const segment = derivePathSegments(raw).pop();
  return segment ? segment.replace(/\.git$/i, "") : undefined;
}

function deriveParentSegment(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const segments = derivePathSegments(raw);
  if (segments.length < 2) return null;
  const parent = segments[segments.length - 2];
  return parent ? parent.replace(/\.git$/i, "") : null;
}

function deriveRemoteOwner(rawRemote: string | null | undefined): string | null {
  if (!rawRemote) return null;
  const trimmed = rawRemote.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;

  // Handle SCP-style git@host:owner/repo.git
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1 && !trimmed.includes("://") && !/^[A-Za-z]:/.test(trimmed)) {
    const pathPart = trimmed.slice(colonIdx + 1);
    const parts = pathPart.split(/[\\/]/).filter(Boolean);
    if (parts.length >= 2) {
      return parts[parts.length - 2] ?? null;
    }
    return null;
  }

  // Handle URL-style https://host/owner/repo.git
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length >= 2) {
        return parts[parts.length - 2] ?? null;
      }
    } catch {
      return null;
    }
    return null;
  }

  return null;
}

function toSafeSlugSegment(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : null;
}

function allocateUniqueSlug({
  preferredSlug,
  existingSlugs,
  localParentSlug,
  collidingParentSlug,
  remoteOwnerSlug,
  collidingRemoteOwnerSlug,
}: {
  preferredSlug: string;
  existingSlugs: ReadonlySet<string>;
  localParentSlug: string | null;
  collidingParentSlug: string | null;
  remoteOwnerSlug: string | null;
  collidingRemoteOwnerSlug: string | null;
}): string {
  if (!existingSlugs.has(preferredSlug)) {
    return preferredSlug;
  }

  if (
    remoteOwnerSlug &&
    remoteOwnerSlug !== preferredSlug &&
    remoteOwnerSlug !== collidingRemoteOwnerSlug
  ) {
    const remoteCandidate = `${remoteOwnerSlug}-${preferredSlug}`;
    if (!existingSlugs.has(remoteCandidate)) {
      return remoteCandidate;
    }
  }

  if (
    localParentSlug &&
    localParentSlug !== preferredSlug &&
    localParentSlug !== "repo" &&
    localParentSlug !== collidingParentSlug
  ) {
    const parentCandidate = `${localParentSlug}-${preferredSlug}`;
    if (!existingSlugs.has(parentCandidate)) {
      return parentCandidate;
    }
  }

  let suffix = 2;
  while (existingSlugs.has(`${preferredSlug}-${suffix}`)) {
    suffix += 1;
  }
  return `${preferredSlug}-${suffix}`;
}

export class RepoService extends ControlPlaneService {
  // --- Repo Registry & Filesystem Browser ---

  async browseNodeDirectory(input: BrowseDirectoryInput): Promise<BrowseDirectoryResult> {
    const nodeId = this.services.nodes.resolveTargetNodeId(input.nodeId);
    const executor = this.services.nodes.getOnlineExecutor(nodeId);
    return executor.browseDirectory({
      path: input.path,
      showHidden: input.showHidden,
    });
  }

  async cloneAndRegisterRepo(input: CloneRepoInput): Promise<RepoWithLocations> {
    const nodeId = this.services.nodes.resolveTargetNodeId(input.nodeId);
    const executor = this.services.nodes.getOnlineExecutor(nodeId);
    const inspected = await executor.cloneRepo({
      remoteUrl: input.remoteUrl,
      parentDir: input.parentDir,
      folderName: input.folderName,
    });
    return this.registerRepo({
      nodeId,
      localPath: inspected.localPath,
      name: inspected.name,
      slug: input.slug,
      remoteUrl: inspected.remoteUrl ?? input.remoteUrl,
      defaultBranch: inspected.defaultBranch,
      summary: inspected.summary,
    });
  }

  async createAndRegisterRepo(input: CreateRepoInput): Promise<RepoWithLocations> {
    const nodeId = this.services.nodes.resolveTargetNodeId(input.nodeId);
    const executor = this.services.nodes.getOnlineExecutor(nodeId);
    const inspected = await executor.createLocalRepo({
      parentDir: input.parentDir,
      name: input.name,
    });
    return this.registerRepo({
      nodeId,
      localPath: inspected.localPath,
      name: inspected.name,
      slug: input.slug,
      remoteUrl: inspected.remoteUrl ?? undefined,
      defaultBranch: inspected.defaultBranch,
      summary: inspected.summary,
    });
  }

  async registerLocalOrRemoteRepo(input: RegisterRepoInput): Promise<RepoWithLocations> {
    if (input.localPath) {
      const nodeId = this.services.nodes.resolveTargetNodeId(input.nodeId);
      const executor = this.services.nodes.getOnlineExecutor(nodeId);
      const inspected = await executor.inspectLocalRepo(input.localPath);
      return this.registerRepo({
        ...input,
        nodeId,
        localPath: inspected.localPath,
        name: input.name ?? inspected.name,
        slug: input.slug,
        remoteUrl: input.remoteUrl ?? inspected.remoteUrl ?? undefined,
        defaultBranch: input.defaultBranch ?? inspected.defaultBranch,
        summary: input.summary ?? inspected.summary,
      });
    }
    return this.registerRepo(input);
  }

  registerRepo(input: RegisterRepoInput): RepoWithLocations {
    if (!input.localPath && !input.remoteUrl) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Either localPath or remoteUrl must be provided to register a repo",
      );
    }

    const nodeId = this.services.nodes.resolveTargetNodeId(input.nodeId);
    const normRemote = normalizeRemoteUrl(input.remoteUrl);
    const normLocalPath = normalizeLocalPath(input.localPath);
    const derivedName =
      input.name?.trim() ||
      (normLocalPath
        ? deriveBasename(normLocalPath)
        : normRemote
          ? deriveBasename(normRemote)
          : undefined) ||
      "repo";

    // Prefer an explicit slug, then the ASCII slug of derivedName; if a non-ASCII
    // folder name collapses to "repo", fall back to the remote basename when available.
    const rawSlugSource =
      input.slug?.trim() ||
      (toSafeSlugSegment(derivedName)
        ? derivedName
        : normRemote
          ? (deriveBasename(normRemote) ?? derivedName)
          : derivedName);
    const preferredSlug = slugify(rawSlugSource);
    const resolvedDefaultBranch = input.defaultBranch !== undefined ? input.defaultBranch : "main";
    const now = Date.now();

    let repoId!: string;
    let allocatedSlug!: string;

    this.ctx.uow.run(() => {
      // 0. Explicit link to an existing logical repo (e.g. binding a local checkout on another machine)
      let existing: typeof repos.$inferSelect | undefined;
      if (input.repoId) {
        const target = this.ctx.db.select().from(repos).where(eq(repos.id, input.repoId)).get();
        if (!target) {
          throw new VaelError("NOT_FOUND", `Repository '${input.repoId}' not found`, undefined, {
            key: "errors.repo.notFound",
          });
        }
        if (normLocalPath) {
          const nodeLocs = this.ctx.db
            .select()
            .from(nodeRepos)
            .where(eq(nodeRepos.nodeId, nodeId))
            .all();
          const samePathLoc = nodeLocs.find(
            (loc) => normalizeLocalPath(loc.localPath) === normLocalPath,
          );
          if (samePathLoc && samePathLoc.repoId !== target.id) {
            const conflictingRepo = this.ctx.db
              .select({ slug: repos.slug })
              .from(repos)
              .where(eq(repos.id, samePathLoc.repoId))
              .get();
            throw new VaelError(
              "CONFLICT",
              `Local path '${normLocalPath}' is already linked to repository '${conflictingRepo?.slug ?? samePathLoc.repoId}' on this machine.`,
            );
          }
        }
        existing = target;
      }

      // 1. Identity match: exact (nodeId, normalized localPath) -> same local checkout
      if (!existing && normLocalPath) {
        const nodeLocs = this.ctx.db
          .select()
          .from(nodeRepos)
          .where(eq(nodeRepos.nodeId, nodeId))
          .all();
        const samePathLoc = nodeLocs.find(
          (loc) => normalizeLocalPath(loc.localPath) === normLocalPath,
        );
        if (samePathLoc) {
          existing = this.ctx.db.select().from(repos).where(eq(repos.id, samePathLoc.repoId)).get();
        }
      }

      // 2. Identity match: same remoteUrl across machines or upgrading a bare_pool entry.
      //    Never overwrite a different localPath already registered on the SAME machine.
      if (!existing && normRemote) {
        const remoteMatches = this.ctx.db
          .select()
          .from(repos)
          .where(eq(repos.remoteUrl, normRemote))
          .all();
        if (!normLocalPath) {
          existing = remoteMatches[0];
        } else {
          for (const candidate of remoteMatches) {
            const locOnNode = this.ctx.db
              .select()
              .from(nodeRepos)
              .where(and(eq(nodeRepos.nodeId, nodeId), eq(nodeRepos.repoId, candidate.id)))
              .get();
            if (!locOnNode || !normalizeLocalPath(locOnNode.localPath)) {
              existing = candidate;
              break;
            }
          }
        }
      }

      if (existing) {
        repoId = existing.id;
        allocatedSlug = existing.slug;
        const explicitLink = Boolean(input.repoId);
        this.ctx.db
          .update(repos)
          .set({
            name: explicitLink ? existing.name : input.name?.trim() || existing.name,
            remoteUrl: explicitLink
              ? (existing.remoteUrl ?? normRemote)
              : (normRemote ?? existing.remoteUrl),
            defaultBranch: explicitLink
              ? existing.defaultBranch
              : input.defaultBranch !== undefined
                ? input.defaultBranch
                : existing.defaultBranch,
            summary: explicitLink ? existing.summary : (input.summary ?? existing.summary),
            envCopyPatterns: input.envCopyPatterns
              ? JSON.stringify(input.envCopyPatterns)
              : existing.envCopyPatterns,
            updatedAt: now,
          })
          .where(eq(repos.id, repoId))
          .run();
      } else {
        const allRepos = this.ctx.db.select().from(repos).all();
        const existingSlugs = new Set(allRepos.map((r) => r.slug));
        const collidingRepo = allRepos.find((r) => r.slug === preferredSlug);
        let collidingParentSlug: string | null = null;
        if (collidingRepo) {
          const collidingLoc = this.ctx.db
            .select()
            .from(nodeRepos)
            .where(and(eq(nodeRepos.nodeId, nodeId), eq(nodeRepos.repoId, collidingRepo.id)))
            .get();
          collidingParentSlug = toSafeSlugSegment(deriveParentSegment(collidingLoc?.localPath));
        }
        const collidingRemoteOwnerSlug = toSafeSlugSegment(
          deriveRemoteOwner(collidingRepo?.remoteUrl),
        );

        allocatedSlug = allocateUniqueSlug({
          preferredSlug,
          existingSlugs,
          localParentSlug: toSafeSlugSegment(deriveParentSegment(normLocalPath)),
          collidingParentSlug,
          remoteOwnerSlug: toSafeSlugSegment(deriveRemoteOwner(normRemote)),
          collidingRemoteOwnerSlug,
        });

        repoId = createPrefixedId("repo");
        this.ctx.db
          .insert(repos)
          .values({
            id: repoId,
            slug: allocatedSlug,
            name: derivedName,
            remoteUrl: normRemote,
            defaultBranch: resolvedDefaultBranch,
            stackJson: "[]",
            summary: input.summary ?? "",
            envCopyPatterns: JSON.stringify(input.envCopyPatterns ?? []),
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      const sourceMode = normLocalPath ? "local" : "bare_pool";
      const existingLoc = this.ctx.db
        .select()
        .from(nodeRepos)
        .where(and(eq(nodeRepos.nodeId, nodeId), eq(nodeRepos.repoId, repoId)))
        .get();

      if (existingLoc) {
        this.ctx.db
          .update(nodeRepos)
          .set({
            sourceMode,
            localPath: normLocalPath ?? existingLoc.localPath,
            lastIndexedAt: now,
          })
          .where(eq(nodeRepos.id, existingLoc.id))
          .run();
      } else {
        this.ctx.db
          .insert(nodeRepos)
          .values({
            id: createPrefixedId("nrepo"),
            nodeId,
            repoId,
            sourceMode,
            localPath: normLocalPath,
            barePath: null,
            lastIndexedAt: now,
          })
          .run();
      }

      this.ctx.insertEventInTx({
        nodeId,
        type: "repo.registered",
        payload: { repoId, slug: allocatedSlug, sourceMode },
        now,
      });
    });

    return this.getRepo(repoId);
  }

  updateRepo(repoIdOrSlug: string, input: UpdateRepoInput): RepoWithLocations {
    const existing = this.getRepo(repoIdOrSlug);
    const now = Date.now();

    this.ctx.uow.run(() => {
      this.ctx.db
        .update(repos)
        .set({
          name: input.name?.trim() ?? existing.name,
          defaultBranch: input.defaultBranch?.trim() ?? existing.defaultBranch,
          summary: input.summary !== undefined ? input.summary.trim() : existing.summary,
          stackJson:
            input.stack !== undefined
              ? JSON.stringify(input.stack)
              : JSON.stringify(existing.stack),
          envCopyPatterns:
            input.envCopyPatterns !== undefined
              ? JSON.stringify(input.envCopyPatterns.map((p) => p.trim()).filter(Boolean))
              : JSON.stringify(existing.envCopyPatterns),
          updatedAt: now,
        })
        .where(eq(repos.id, existing.id))
        .run();

      this.ctx.insertEventInTx({
        type: "repo.updated",
        payload: { repoId: existing.id, slug: existing.slug },
        now,
      });
    });

    return this.getRepo(existing.id);
  }

  deleteRepo(repoIdOrSlug: string): { deleted: boolean; id: string } {
    const existing = this.getRepo(repoIdOrSlug);
    const activeMounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.repoId, existing.id), eq(taskRepos.status, "mounted")))
      .all();
    if (activeMounts.length > 0) {
      throw new VaelError(
        "CONFLICT",
        `Cannot remove repository '${existing.slug}' while it is mounted on ${activeMounts.length} active task(s). Unmount or close those tasks first.`,
      );
    }

    const now = Date.now();
    this.ctx.uow.run(() => {
      // Remove historical unmounted/cleaned mount records so FK constraints do not block repo removal
      this.ctx.db.delete(taskRepos).where(eq(taskRepos.repoId, existing.id)).run();
      this.ctx.db.delete(repos).where(eq(repos.id, existing.id)).run();
      this.ctx.insertEventInTx({
        type: "repo.deleted",
        payload: { repoId: existing.id, slug: existing.slug },
        now,
      });
    });

    return { deleted: true, id: existing.id };
  }

  removeRepoLocation(repoIdOrSlug: string, nodeId: string): RepoWithLocations {
    const existing = this.getRepo(repoIdOrSlug);
    const targetLoc = existing.locations.find((loc) => loc.nodeId === nodeId);
    if (!targetLoc) {
      throw new VaelError(
        "NOT_FOUND",
        `Repository '${existing.slug}' has no location registered on node '${nodeId}'.`,
      );
    }

    const activeMounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(
        and(
          eq(taskRepos.repoId, existing.id),
          eq(taskRepos.nodeId, nodeId),
          eq(taskRepos.status, "mounted"),
        ),
      )
      .all();
    if (activeMounts.length > 0) {
      throw new VaelError(
        "CONFLICT",
        `Cannot unlink '${existing.slug}' on node '${nodeId}' while it is mounted on ${activeMounts.length} active task(s). Unmount or close those tasks first.`,
      );
    }

    if (existing.locations.length <= 1 && !existing.remoteUrl) {
      throw new VaelError(
        "CONFLICT",
        `Cannot unlink the only local checkout of '${existing.slug}' because it has no remote URL. Remove the repository instead.`,
      );
    }

    const now = Date.now();
    this.ctx.uow.run(() => {
      this.ctx.db
        .delete(nodeRepos)
        .where(and(eq(nodeRepos.repoId, existing.id), eq(nodeRepos.nodeId, nodeId)))
        .run();
      this.ctx.db.update(repos).set({ updatedAt: now }).where(eq(repos.id, existing.id)).run();
      this.ctx.insertEventInTx({
        type: "repo.updated",
        payload: { repoId: existing.id, slug: existing.slug, unlinkedNodeId: nodeId },
        now,
      });
    });

    return this.getRepo(existing.id);
  }

  getRepo(repoIdOrSlug: string): RepoWithLocations {
    const row =
      this.ctx.db.select().from(repos).where(eq(repos.id, repoIdOrSlug)).get() ??
      this.ctx.db.select().from(repos).where(eq(repos.slug, repoIdOrSlug)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Repo '${repoIdOrSlug}' not found`, undefined, {
        key: "errors.repo.notFound",
      });
    }
    const locs = this.ctx.db.select().from(nodeRepos).where(eq(nodeRepos.repoId, row.id)).all();
    return {
      ...this.mapRepoRow(row),
      locations: locs.map((l) => this.mapNodeRepoRow(l)),
    };
  }

  listRepos(query?: string): RepoWithLocations[] {
    const allRepos = this.ctx.db.select().from(repos).orderBy(asc(repos.slug)).all();
    const allLocs = this.ctx.db.select().from(nodeRepos).all();
    const locsByRepo = new Map<string, NodeRepoRecord[]>();
    for (const loc of allLocs) {
      const mapped = this.mapNodeRepoRow(loc);
      const list = locsByRepo.get(loc.repoId) ?? [];
      list.push(mapped);
      locsByRepo.set(loc.repoId, list);
    }

    const q = query?.trim().toLowerCase();
    return allRepos
      .map((r) => ({
        ...this.mapRepoRow(r),
        locations: locsByRepo.get(r.id) ?? [],
      }))
      .filter((r) => {
        if (!q) return true;
        return (
          r.slug.toLowerCase().includes(q) ||
          r.name.toLowerCase().includes(q) ||
          r.summary.toLowerCase().includes(q) ||
          r.stack.some((s) => s.toLowerCase().includes(q))
        );
      });
  }

  // --- M8: Repo Co-change Edges ---

  private resolveRepoByRef(repoRef: string): typeof repos.$inferSelect {
    const trimmed = repoRef.trim();
    const row =
      this.ctx.db.select().from(repos).where(eq(repos.id, trimmed)).get() ??
      this.ctx.db.select().from(repos).where(eq(repos.slug, trimmed)).get() ??
      this.ctx.db.select().from(repos).where(eq(repos.name, trimmed)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Repository '${repoRef}' not found`, undefined, {
        key: "errors.repo.notFound",
      });
    }
    return row;
  }

  listRepoEdges(repoIdOrSlug?: string): RepoEdgeRecord[] {
    const allRepos = this.ctx.db.select().from(repos).all();
    const slugById = new Map(allRepos.map((r) => [r.id, r.slug]));
    const filterRepoId = repoIdOrSlug ? this.resolveRepoByRef(repoIdOrSlug).id : null;

    const rows = this.ctx.db
      .select()
      .from(repoEdges)
      .orderBy(desc(repoEdges.weight), desc(repoEdges.updatedAt))
      .all();

    return rows
      .filter((row) =>
        filterRepoId
          ? row.sourceRepoId === filterRepoId || row.targetRepoId === filterRepoId
          : true,
      )
      .map((row) => ({
        id: row.id,
        sourceRepoId: row.sourceRepoId,
        targetRepoId: row.targetRepoId,
        sourceSlug: slugById.get(row.sourceRepoId) ?? row.sourceRepoId,
        targetSlug: slugById.get(row.targetRepoId) ?? row.targetRepoId,
        weight: row.weight,
        lastSeenTaskId: row.lastSeenTaskId ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }));
  }

  recordCoChangeEdgesInTx(taskId: string, repoIds: string[], now: number): void {
    const uniqueIds = Array.from(new Set(repoIds));
    if (uniqueIds.length < 2) return;

    const repoRows = this.ctx.db
      .select()
      .from(repos)
      .where(inArray(repos.id, uniqueIds))
      .all()
      .sort((a, b) => a.slug.localeCompare(b.slug));

    for (let i = 0; i < repoRows.length; i++) {
      const left = repoRows[i];
      if (!left) continue;
      for (let j = i + 1; j < repoRows.length; j++) {
        const right = repoRows[j];
        if (!right) continue;
        const existing = this.ctx.db
          .select()
          .from(repoEdges)
          .where(and(eq(repoEdges.sourceRepoId, left.id), eq(repoEdges.targetRepoId, right.id)))
          .get();

        if (existing) {
          this.ctx.db
            .update(repoEdges)
            .set({
              weight: existing.weight + 1,
              lastSeenTaskId: taskId,
              updatedAt: now,
            })
            .where(eq(repoEdges.id, existing.id))
            .run();
        } else {
          this.ctx.db
            .insert(repoEdges)
            .values({
              id: createPrefixedId("redge"),
              sourceRepoId: left.id,
              targetRepoId: right.id,
              weight: 1,
              lastSeenTaskId: taskId,
              createdAt: now,
              updatedAt: now,
            })
            .run();
        }
      }
    }
  }

  searchReposWithTopology(query?: string): {
    repos: Array<RepoWithLocations & { coChangedWith: RepoCoChangeNeighbor[] }>;
  } {
    const repoList = this.listRepos(query);
    const allEdges = this.listRepoEdges();

    const enriched = repoList.map((repo) => {
      const coChangedWith = allEdges
        .filter((e) => e.sourceRepoId === repo.id || e.targetRepoId === repo.id)
        .map((e) => {
          const isSource = e.sourceRepoId === repo.id;
          return {
            repoId: isSource ? e.targetRepoId : e.sourceRepoId,
            slug: isSource ? e.targetSlug : e.sourceSlug,
            taskCount: e.weight,
          };
        });
      return { ...repo, coChangedWith };
    });

    return { repos: enriched };
  }

  // --- Internal Mappers ---

  resolveSourceGitDir(nodeId: string, repoId: string): string {
    const loc = this.ctx.db
      .select()
      .from(nodeRepos)
      .where(and(eq(nodeRepos.nodeId, nodeId), eq(nodeRepos.repoId, repoId)))
      .get();
    return loc?.localPath ?? loc?.barePath ?? "";
  }

  private mapRepoRow(row: typeof repos.$inferSelect): RepoRecord {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      remoteUrl: row.remoteUrl,
      defaultBranch: row.defaultBranch,
      stack: parseJsonArray(row.stackJson),
      summary: row.summary,
      envCopyPatterns: parseJsonArray(row.envCopyPatterns),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapNodeRepoRow(row: typeof nodeRepos.$inferSelect): NodeRepoRecord {
    return {
      id: row.id,
      nodeId: row.nodeId,
      repoId: row.repoId,
      sourceMode: row.sourceMode as NodeRepoRecord["sourceMode"],
      localPath: row.localPath,
      barePath: row.barePath,
      lastIndexedAt: row.lastIndexedAt,
    };
  }
}
