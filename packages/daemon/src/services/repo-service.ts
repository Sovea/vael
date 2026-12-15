import type {
  BrowseDirectoryInput,
  BrowseDirectoryResult,
  CloneRepoInput,
  CreateRepoInput,
  CrossRepoContractHint,
  NodeRepoRecord,
  RegisterRepoInput,
  RepoEdgeOrigin,
  RepoEdgeRecord,
  RepoRecord,
  RepoRelationKind,
  RepoStackRecord,
  RepoVcsKind,
  RepoWithLocations,
  UpdateRepoInput,
  UpsertRepoEdgeInput,
  UpsertRepoStackInput,
} from "@vael/shared";
import { createPrefixedId, slugify, VaelError } from "@vael/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { nodeRepos, repoEdges, repoStacks, repos, taskRepos } from "../db/index.js";
import { ControlPlaneService } from "./base.js";
import { normalizeRemoteUrl, parseJsonArray } from "./support.js";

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
      slug: input.slug ?? inspected.slug,
      vcsKind: inspected.vcsKind,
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
      initGit: input.initGit,
    });
    return this.registerRepo({
      nodeId,
      localPath: inspected.localPath,
      name: inspected.name,
      slug: input.slug ?? inspected.slug,
      vcsKind: inspected.vcsKind,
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
        slug: input.slug ?? inspected.slug,
        vcsKind: input.vcsKind ?? inspected.vcsKind,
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
    const vcsKind: RepoVcsKind = input.vcsKind ?? "git";
    const normRemote = normalizeRemoteUrl(input.remoteUrl);
    const deriveBasename = (raw: string): string | undefined => {
      const normalized = raw.replace(/[\\/]+$/, "");
      const colonIdx = normalized.indexOf(":");
      const tail =
        colonIdx !== -1 && !normalized.includes("://") && !/^[A-Za-z]:/.test(normalized)
          ? normalized.slice(colonIdx + 1)
          : normalized;
      const segment = tail.split(/[\\/]/).filter(Boolean).pop();
      return segment ? segment.replace(/\.git$/i, "") : undefined;
    };
    const derivedName =
      input.name ??
      (input.localPath
        ? deriveBasename(input.localPath)
        : normRemote
          ? deriveBasename(normRemote)
          : undefined) ??
      "repo";
    const slug = slugify(input.slug ?? derivedName);
    const resolvedDefaultBranch =
      input.defaultBranch !== undefined ? input.defaultBranch : vcsKind === "git" ? "main" : "";
    const now = Date.now();

    let repoId!: string;

    this.ctx.uow.run(() => {
      const existing =
        (normRemote
          ? this.ctx.db.select().from(repos).where(eq(repos.remoteUrl, normRemote)).get()
          : undefined) ?? this.ctx.db.select().from(repos).where(eq(repos.slug, slug)).get();

      if (existing) {
        repoId = existing.id;
        this.ctx.db
          .update(repos)
          .set({
            name: input.name ?? existing.name,
            vcsKind: input.vcsKind ?? existing.vcsKind,
            remoteUrl: normRemote ?? existing.remoteUrl,
            defaultBranch:
              input.defaultBranch !== undefined ? input.defaultBranch : existing.defaultBranch,
            summary: input.summary ?? existing.summary,
            envCopyPatterns: input.envCopyPatterns
              ? JSON.stringify(input.envCopyPatterns)
              : existing.envCopyPatterns,
            updatedAt: now,
          })
          .where(eq(repos.id, repoId))
          .run();
      } else {
        repoId = createPrefixedId("repo");
        this.ctx.db
          .insert(repos)
          .values({
            id: repoId,
            slug,
            name: derivedName,
            vcsKind,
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

      const sourceMode = input.localPath ? "local" : "bare_pool";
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
            localPath: input.localPath ?? existingLoc.localPath,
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
            localPath: input.localPath ?? null,
            barePath: null,
            lastIndexedAt: now,
          })
          .run();
      }

      this.ctx.insertEventInTx({
        nodeId,
        type: "repo.registered",
        payload: { repoId, slug, sourceMode },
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

  getRepo(repoIdOrSlug: string): RepoWithLocations {
    const row =
      this.ctx.db.select().from(repos).where(eq(repos.id, repoIdOrSlug)).get() ??
      this.ctx.db.select().from(repos).where(eq(repos.slug, repoIdOrSlug)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Repo '${repoIdOrSlug}' not found`);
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

  // --- M8: Repo Topology Edges & Reusable Repo Stacks ---

  private resolveRepoByRef(repoRef: string): typeof repos.$inferSelect {
    const trimmed = repoRef.trim();
    const row =
      this.ctx.db.select().from(repos).where(eq(repos.id, trimmed)).get() ??
      this.ctx.db.select().from(repos).where(eq(repos.slug, trimmed)).get() ??
      this.ctx.db.select().from(repos).where(eq(repos.name, trimmed)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Repository '${repoRef}' not found`);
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
        relation: row.relation as RepoRelationKind,
        origin: row.origin as RepoEdgeOrigin,
        weight: row.weight,
        note: row.note,
        lastSeenTaskId: row.lastSeenTaskId ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }));
  }

  upsertRepoEdge(input: UpsertRepoEdgeInput, context?: { taskId?: string }): RepoEdgeRecord {
    const source = this.resolveRepoByRef(input.sourceRepoRef);
    const target = this.resolveRepoByRef(input.targetRepoRef);
    if (source.id === target.id) {
      throw new VaelError("VALIDATION_ERROR", "Source and target repositories must be different");
    }

    // Canonicalize symmetric co_changes_with ordering so (A, B) never duplicates (B, A)
    let src = source;
    let tgt = target;
    if (input.relation === "co_changes_with" && src.slug.localeCompare(tgt.slug) > 0) {
      [src, tgt] = [tgt, src];
    }

    const now = Date.now();
    const origin: RepoEdgeOrigin = input.origin ?? "manual";
    const note = input.note.trim();
    let edgeId = "";

    this.ctx.uow.run(() => {
      const existing = this.ctx.db
        .select()
        .from(repoEdges)
        .where(
          and(
            eq(repoEdges.sourceRepoId, src.id),
            eq(repoEdges.targetRepoId, tgt.id),
            eq(repoEdges.relation, input.relation),
          ),
        )
        .get();

      if (existing) {
        edgeId = existing.id;
        this.ctx.db
          .update(repoEdges)
          .set({
            origin: origin === "manual" ? "manual" : existing.origin,
            weight: existing.weight + (origin === "co_change" ? 1 : 0),
            note: note || existing.note,
            lastSeenTaskId: context?.taskId ?? existing.lastSeenTaskId,
            updatedAt: now,
          })
          .where(eq(repoEdges.id, existing.id))
          .run();
      } else {
        edgeId = createPrefixedId("redge");
        this.ctx.db
          .insert(repoEdges)
          .values({
            id: edgeId,
            sourceRepoId: src.id,
            targetRepoId: tgt.id,
            relation: input.relation,
            origin,
            weight: 1,
            note,
            lastSeenTaskId: context?.taskId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      this.ctx.insertEventInTx({
        taskId: context?.taskId,
        type: "repo.edge.upserted",
        payload: {
          edgeId,
          sourceSlug: src.slug,
          targetSlug: tgt.slug,
          relation: input.relation,
          origin,
          note,
        },
        now,
      });
    });

    const saved = this.listRepoEdges().find((e) => e.id === edgeId);
    if (!saved) {
      throw new VaelError("INTERNAL_ERROR", `Failed to load repo edge '${edgeId}'`);
    }
    return saved;
  }

  deleteRepoEdge(edgeId: string): { deleted: boolean; id: string } {
    const existing = this.ctx.db.select().from(repoEdges).where(eq(repoEdges.id, edgeId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Repo relation '${edgeId}' not found`);
    }
    const now = Date.now();
    this.ctx.uow.run(() => {
      this.ctx.db.delete(repoEdges).where(eq(repoEdges.id, edgeId)).run();
      this.ctx.insertEventInTx({
        type: "repo.edge.deleted",
        payload: { edgeId },
        now,
      });
    });
    return { deleted: true, id: edgeId };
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
          .where(
            and(
              eq(repoEdges.sourceRepoId, left.id),
              eq(repoEdges.targetRepoId, right.id),
              eq(repoEdges.relation, "co_changes_with"),
            ),
          )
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
              relation: "co_changes_with",
              origin: "co_change",
              weight: 1,
              note: "",
              lastSeenTaskId: taskId,
              createdAt: now,
              updatedAt: now,
            })
            .run();
        }
      }
    }
  }

  collectCrossRepoContractsForRepos(repoIds: string[]): CrossRepoContractHint[] {
    const idSet = new Set(repoIds);
    if (idSet.size < 2) return [];
    const allEdges = this.listRepoEdges();
    return allEdges
      .filter((edge) => idSet.has(edge.sourceRepoId) && idSet.has(edge.targetRepoId))
      .map((edge) => ({
        sourceSlug: edge.sourceSlug,
        targetSlug: edge.targetSlug,
        relation: edge.relation,
        weight: edge.weight,
        note: edge.note,
      }));
  }

  listRepoStacks(): RepoStackRecord[] {
    const allRepos = this.ctx.db.select().from(repos).all();
    const slugById = new Map(allRepos.map((r) => [r.id, r.slug]));
    const rows = this.ctx.db.select().from(repoStacks).orderBy(asc(repoStacks.name)).all();

    return rows.map((row) => {
      const repoIds = parseJsonArray(row.repoIdsJson).filter((id) => slugById.has(id));
      const repoSlugs = repoIds
        .map((id) => slugById.get(id))
        .filter((s): s is string => Boolean(s));
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        description: row.description,
        repoIds,
        repoSlugs,
        sourceTaskId: row.sourceTaskId ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
  }

  upsertRepoStack(input: UpsertRepoStackInput, stackId?: string): RepoStackRecord {
    const resolvedRepos = input.repoRefs.map((ref) => this.resolveRepoByRef(ref));
    const uniqueRepoIds = Array.from(new Set(resolvedRepos.map((r) => r.id)));
    if (uniqueRepoIds.length === 0) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "A repo stack requires at least one valid repository",
      );
    }

    const now = Date.now();
    const baseSlug = slugify(input.slug ?? input.name);
    let targetId = stackId ?? "";

    this.ctx.uow.run(() => {
      if (stackId) {
        const existing = this.ctx.db
          .select()
          .from(repoStacks)
          .where(eq(repoStacks.id, stackId))
          .get();
        if (!existing) {
          throw new VaelError("NOT_FOUND", `Repo stack '${stackId}' not found`);
        }
        this.ctx.db
          .update(repoStacks)
          .set({
            slug: baseSlug,
            name: input.name.trim(),
            description: input.description.trim(),
            repoIdsJson: JSON.stringify(uniqueRepoIds),
            updatedAt: now,
          })
          .where(eq(repoStacks.id, stackId))
          .run();
      } else {
        let candidateSlug = baseSlug;
        let suffix = 2;
        while (
          this.ctx.db.select().from(repoStacks).where(eq(repoStacks.slug, candidateSlug)).get()
        ) {
          candidateSlug = `${baseSlug}-${suffix}`;
          suffix += 1;
        }
        targetId = createPrefixedId("stk");
        this.ctx.db
          .insert(repoStacks)
          .values({
            id: targetId,
            slug: candidateSlug,
            name: input.name.trim(),
            description: input.description.trim(),
            repoIdsJson: JSON.stringify(uniqueRepoIds),
            sourceTaskId: input.sourceTaskId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      this.ctx.insertEventInTx({
        taskId: input.sourceTaskId,
        type: "repo.stack.upserted",
        payload: { stackId: targetId, name: input.name.trim(), repoCount: uniqueRepoIds.length },
        now,
      });
    });

    const saved = this.listRepoStacks().find((s) => s.id === targetId);
    if (!saved) {
      throw new VaelError("INTERNAL_ERROR", `Failed to load repo stack '${targetId}'`);
    }
    return saved;
  }

  deleteRepoStack(stackId: string): { deleted: boolean; id: string } {
    const existing = this.ctx.db.select().from(repoStacks).where(eq(repoStacks.id, stackId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Repo stack '${stackId}' not found`);
    }
    const now = Date.now();
    this.ctx.uow.run(() => {
      this.ctx.db.delete(repoStacks).where(eq(repoStacks.id, stackId)).run();
      this.ctx.insertEventInTx({
        type: "repo.stack.deleted",
        payload: { stackId, slug: existing.slug },
        now,
      });
    });
    return { deleted: true, id: stackId };
  }

  searchReposWithTopology(query?: string): {
    repos: Array<
      RepoWithLocations & {
        relatedRepos: Array<{
          repoId: string;
          slug: string;
          relation: RepoRelationKind;
          direction: "outbound" | "inbound" | "bidirectional";
          weight: number;
          note: string;
        }>;
      }
    >;
    stacks: RepoStackRecord[];
  } {
    const repoList = this.listRepos(query);
    const allEdges = this.listRepoEdges();
    const stacks = this.listRepoStacks();

    const enriched = repoList.map((repo) => {
      const relatedRepos = allEdges
        .filter((e) => e.sourceRepoId === repo.id || e.targetRepoId === repo.id)
        .map((e) => {
          const isSource = e.sourceRepoId === repo.id;
          return {
            repoId: isSource ? e.targetRepoId : e.sourceRepoId,
            slug: isSource ? e.targetSlug : e.sourceSlug,
            relation: e.relation,
            direction:
              e.relation === "co_changes_with"
                ? ("bidirectional" as const)
                : isSource
                  ? ("outbound" as const)
                  : ("inbound" as const),
            weight: e.weight,
            note: e.note,
          };
        });
      return {
        ...repo,
        relatedRepos,
      };
    });

    return { repos: enriched, stacks };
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
      vcsKind: (row.vcsKind as RepoVcsKind) || "git",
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
