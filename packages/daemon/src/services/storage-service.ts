import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import type {
  HubStorageReport,
  NodePruneMergedBranchesResult,
  NodeStorageReportEntry,
  NodeStorageRepoSpec,
  SystemStorageReport,
} from "@vael/shared";
import { BRAND, VaelError } from "@vael/shared";
import { eq } from "drizzle-orm";
import {
  type CompactVaelDatabaseOptions,
  type CompactVaelDatabaseResult,
  compactVaelDatabase,
  nodeRepos,
  repos,
  taskRepos,
  tasks,
} from "../db/index.js";
import { ControlPlaneService } from "./base.js";

function safeFileSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function safeDirBytes(dirPath: string): number {
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += safeDirBytes(full);
      } else if (entry.isFile()) {
        total += safeFileSize(full);
      }
    }
  } catch {
    // Missing or unreadable directory contributes 0 bytes.
  }
  return total;
}

function readPragmaInt(sqlite: import("better-sqlite3").Database, pragma: string): number {
  const val = sqlite.pragma(pragma, { simple: true });
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function readScalarBytes(sqlite: import("better-sqlite3").Database, sql: string): number {
  const row = sqlite.prepare(sql).get() as { sz?: number | null } | undefined;
  return typeof row?.sz === "number" && Number.isFinite(row.sz) ? Math.max(0, row.sz) : 0;
}

/**
 * Provides multi-node storage observability and safe maintenance operations across the Hub
 * (SQLite, WAL, hot/cold transcripts, attachments, backups) and online Execution Nodes
 * (active worktrees, agent binaries, bare repo pool, and prunable merged `vael/*` branches).
 */
export class StorageService extends ControlPlaneService {
  getHubStorageReport(): HubStorageReport {
    const dbBase = `${BRAND.cli}.db`;
    const dbPath = path.join(this.ctx.dataDir, dbBase);
    const pageSize = readPragmaInt(this.ctx.sqlite, "page_size") || 4096;
    const pageCount = readPragmaInt(this.ctx.sqlite, "page_count");
    const freelistCount = readPragmaInt(this.ctx.sqlite, "freelist_count");
    const autoVacuumMode = readPragmaInt(this.ctx.sqlite, "auto_vacuum");

    const dbBytes = safeFileSize(dbPath) || pageCount * pageSize;
    const walBytes = safeFileSize(`${dbPath}-wal`);
    const freelistBytes = freelistCount * pageSize;
    const freelistRatio = pageCount > 0 ? Math.min(1, freelistCount / pageCount) : 0;

    const hotTranscriptBytes = readScalarBytes(
      this.ctx.sqlite,
      "SELECT COALESCE(SUM(LENGTH(COALESCE(compact_blob, '')) + LENGTH(transcript_json)), 0) AS sz FROM run_transcripts",
    );
    const coldToolBlobBytes = readScalarBytes(
      this.ctx.sqlite,
      "SELECT COALESCE(SUM(LENGTH(payload_gz)), 0) AS sz FROM run_tool_blobs",
    );
    const eventsBytes = readScalarBytes(
      this.ctx.sqlite,
      "SELECT COALESCE(SUM(LENGTH(payload_json)), 0) AS sz FROM events",
    );
    const outboxBytes = readScalarBytes(
      this.ctx.sqlite,
      "SELECT COALESCE(SUM(LENGTH(payload_json)), 0) AS sz FROM outbox_commands",
    );
    const attachmentsBytes = safeDirBytes(path.join(this.ctx.dataDir, "attachments"));

    let backupsBytes = 0;
    let backupCount = 0;
    try {
      const backupPrefix = `${dbBase}.bak-`;
      for (const name of readdirSync(this.ctx.dataDir)) {
        if (!name.startsWith(backupPrefix) || name.endsWith("-wal") || name.endsWith("-shm")) {
          continue;
        }
        backupsBytes += safeFileSize(path.join(this.ctx.dataDir, name));
        backupCount += 1;
      }
    } catch {
      // Ignore unreadable data directory.
    }

    return {
      dbBytes,
      walBytes,
      freelistBytes,
      freelistRatio,
      autoVacuumMode,
      hotTranscriptBytes,
      coldToolBlobBytes,
      eventsBytes,
      outboxBytes,
      attachmentsBytes,
      backupsBytes,
      backupCount,
    };
  }

  private collectKnownReposForNode(nodeId: string): NodeStorageRepoSpec[] {
    const locRows = this.ctx.db
      .select({
        repoId: nodeRepos.repoId,
        slug: repos.slug,
        defaultBranch: repos.defaultBranch,
      })
      .from(nodeRepos)
      .innerJoin(repos, eq(repos.id, nodeRepos.repoId))
      .where(eq(nodeRepos.nodeId, nodeId))
      .all();

    const specs: NodeStorageRepoSpec[] = [];
    for (const loc of locRows) {
      try {
        const sourceGitDir = this.services.repos.resolveSourceGitDir(nodeId, loc.repoId);
        specs.push({
          repoId: loc.repoId,
          slug: loc.slug,
          sourceGitDir,
          defaultBranch: loc.defaultBranch,
        });
      } catch {
        // Skip repo locations without a resolvable source git dir on this node.
      }
    }
    return specs;
  }

  async getSystemStorageReport(): Promise<SystemStorageReport> {
    const hub = this.getHubStorageReport();
    const allNodes = this.services.nodes.listNodes();
    const activeTaskIds = this.ctx.db
      .select({ id: tasks.id, status: tasks.status })
      .from(tasks)
      .all()
      .filter((t) => t.status !== "completed" && t.status !== "killed")
      .map((t) => t.id);

    const nodeReports = await Promise.all(
      allNodes.map(async (node): Promise<NodeStorageReportEntry> => {
        const executor = this.ctx.executors.get(node.id);
        const supportsStorage =
          node.status === "online" &&
          Boolean(executor?.getStorageUsage) &&
          this.services.nodes.hasNodeCapability(node.id, "node.storage_maintenance.v1");

        if (!supportsStorage || !executor?.getStorageUsage) {
          return {
            nodeId: node.id,
            nodeName: node.name,
            status: node.status,
            supported: Boolean(
              this.services.nodes.hasNodeCapability(node.id, "node.storage_maintenance.v1"),
            ),
            error: node.status !== "online" ? "Node is offline" : null,
            usage: null,
          };
        }

        try {
          const knownRepos = this.collectKnownReposForNode(node.id);
          const usage = await executor.getStorageUsage({ activeTaskIds, knownRepos });
          return {
            nodeId: node.id,
            nodeName: node.name,
            status: node.status,
            supported: true,
            error: null,
            usage,
          };
        } catch (err) {
          return {
            nodeId: node.id,
            nodeName: node.name,
            status: node.status,
            supported: true,
            error: err instanceof Error ? err.message : String(err),
            usage: null,
          };
        }
      }),
    );

    return {
      generatedAt: Date.now(),
      hub,
      nodes: nodeReports,
    };
  }

  compactDatabase(options?: CompactVaelDatabaseOptions): CompactVaelDatabaseResult {
    return compactVaelDatabase(this.ctx.sqlite, options);
  }

  async pruneNodeMergedBranches(nodeId: string): Promise<NodePruneMergedBranchesResult> {
    const executor = this.ctx.executors.get(nodeId);
    if (!executor?.pruneMergedBranches) {
      throw new VaelError(
        "NODE_OFFLINE",
        `Execution node '${nodeId}' is offline or unsupported`,
        undefined,
        { key: "errors.node.offline", params: { nodeName: nodeId } },
      );
    }
    this.services.nodes.assertNodeCapability(
      nodeId,
      "node.storage_maintenance.v1",
      "pruning merged branches",
    );
    const activeBranches = this.ctx.db
      .select({ branchName: taskRepos.branchName })
      .from(taskRepos)
      .where(eq(taskRepos.status, "mounted"))
      .all()
      .map((r) => r.branchName);
    const knownRepos = this.collectKnownReposForNode(nodeId);
    return executor.pruneMergedBranches({ activeBranches, knownRepos });
  }
}
