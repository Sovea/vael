import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit } from "@vael/node";
import { BRAND } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";

describe("Migration 025: remove direct mounts", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-db-025-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("unmounts leftover direct mounts and drops the vcs_kind and mount_kind columns", () => {
    const handle = openVaelDatabase(path.join(tmpRoot, "vael.db"));
    try {
      const { sqlite } = handle;
      const columns = (table: string) =>
        (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        );

      // Rewind to the pre-025 shape with a non-Git repo mounted directly next to a worktree
      sqlite.exec(`
        ALTER TABLE repos ADD COLUMN vcs_kind TEXT NOT NULL DEFAULT 'git';
        ALTER TABLE task_repos ADD COLUMN mount_kind TEXT NOT NULL DEFAULT 'worktree';
        INSERT INTO nodes (id, name, transport, os, arch, status, created_at, updated_at)
          VALUES ('node_local', 'local', 'in_process', 'linux', 'x64', 'online', 1, 1);
        INSERT INTO repos (id, slug, name, default_branch, vcs_kind, created_at, updated_at) VALUES
          ('repo_git', 'api', 'api', 'main', 'git', 1, 1),
          ('repo_plain', 'notes', 'notes', '', 'none', 1, 1);
        INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at)
          VALUES ('tsk_1', 'Task', '', 'active', 1, 1);
        INSERT INTO task_repos (id, task_id, node_id, repo_id, mount_slug, mount_kind, worktree_path, branch_name, base_ref, status, mounted_at) VALUES
          ('mnt_wt', 'tsk_1', 'node_local', 'repo_git', 'api', 'worktree', '/w/api', 'vael/1/api', 'main', 'mounted', 1),
          ('mnt_direct', 'tsk_1', 'node_local', 'repo_plain', 'notes', 'direct', '/w/notes', '', '', 'mounted', 1);
      `);
      sqlite.prepare("DELETE FROM _vael_migrations WHERE version = 25").run();

      runMigrations(sqlite);

      expect(columns("repos")).not.toContain("vcs_kind");
      expect(columns("task_repos")).not.toContain("mount_kind");
      const mounts = sqlite
        .prepare("SELECT id, status, unmounted_at FROM task_repos ORDER BY id")
        .all() as Array<{ id: string; status: string; unmounted_at: number | null }>;
      expect(mounts.map((m) => [m.id, m.status])).toEqual([
        ["mnt_direct", "unmounted"],
        ["mnt_wt", "mounted"],
      ]);
      expect(mounts[0]?.unmounted_at).toBeGreaterThan(0);
      expect(mounts[1]?.unmounted_at).toBeNull();
      expect(sqlite.prepare("SELECT id, default_branch FROM repos ORDER BY id").all()).toEqual([
        { id: "repo_git", default_branch: "main" },
        { id: "repo_plain", default_branch: "main" },
      ]);
    } finally {
      handle.close();
    }
  });

  it("can remount a converted Git repository in a task that used a direct mount", async () => {
    const dataDir = path.join(tmpRoot, "vael-data");
    const repo = path.join(tmpRoot, "notes");
    const mountPath = path.join(dataDir, "tasks", "tsk_1", "workspace", "repos", "notes");
    await mkdir(repo);
    await writeFile(path.join(repo, "notes.txt"), "Original contents");
    await mkdir(path.dirname(mountPath), { recursive: true });
    await symlink(repo, mountPath, process.platform === "win32" ? "junction" : "dir");
    const handle = openVaelDatabase(path.join(dataDir, `${BRAND.cli}.db`));
    try {
      const { sqlite } = handle;
      sqlite.exec(`
        ALTER TABLE repos ADD COLUMN vcs_kind TEXT NOT NULL DEFAULT 'git';
        ALTER TABLE task_repos ADD COLUMN mount_kind TEXT NOT NULL DEFAULT 'worktree';
        INSERT INTO nodes (id,name,transport,os,arch,status,created_at,updated_at)
          VALUES ('node_local','local','in_process','linux','x64','online',1,1);
        INSERT INTO repos (id,slug,name,vcs_kind,default_branch,created_at,updated_at)
          VALUES ('r','notes','notes','none','',1,1);
        INSERT INTO tasks (id,title,spec_md,status,created_at,updated_at)
          VALUES ('tsk_1','Task','','active',1,1);
        DELETE FROM _vael_migrations WHERE version = 25;
      `);
      sqlite
        .prepare(`INSERT INTO node_repos (id,node_id,repo_id,source_mode,local_path)
        VALUES ('nr','node_local','r','local',?)`)
        .run(repo);
      sqlite
        .prepare(`INSERT INTO task_repos (id,task_id,node_id,repo_id,mount_slug,mount_kind,
        worktree_path,branch_name,base_ref,status,mounted_at)
        VALUES ('mnt_1','tsk_1','node_local','r','notes','direct',?,'','','mounted',1)`)
        .run(mountPath);
    } finally {
      handle.close();
    }
    const cp = new VaelControlPlane({ dataDir, enableMockAgent: true });
    try {
      await cp.start();
      await expect(lstat(mountPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(path.join(repo, "notes.txt"), "utf8")).toBe("Original contents");
      await execGit(["init", "-b", "main"], repo);
      await execGit(
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "Initial",
        ],
        repo,
      );
      const mount = await cp.mountTaskRepo("tsk_1", {
        repoRef: "notes",
        mountMode: "worktree",
        fetchRemote: false,
      });
      expect(mount.status).toBe("mounted");
      await cp.reconcileNode();
      expect((await lstat(mount.worktreePath)).isSymbolicLink()).toBe(false);
      expect(await readFile(path.join(repo, "notes.txt"), "utf8")).toBe("Original contents");
    } finally {
      cp.stop();
    }
  });
});
