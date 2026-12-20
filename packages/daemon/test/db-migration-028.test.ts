import { expect, it } from "vitest";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";

it("upgrades pre-028 decisions and mounts without scheduling historical work", () => {
  const handle = openVaelDatabase(":memory:");
  try {
    const { sqlite } = handle;
    sqlite.exec(`
      DROP INDEX idx_decisions_resume_pending;
      ALTER TABLE decisions DROP COLUMN resume_pending;
      ALTER TABLE task_repos DROP COLUMN pending_review_run_id;
      DELETE FROM _vael_migrations WHERE version = 28;

      INSERT INTO nodes (id, name, transport, os, arch, status, created_at, updated_at)
        VALUES ('local', 'local', 'in_process', 'linux', 'x64', 'online', 1, 1);
      INSERT INTO repos (id, slug, name, default_branch, created_at, updated_at)
        VALUES ('repo', 'app', 'app', 'main', 1, 1);
      INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at)
        VALUES ('task', 'Example', '', 'active', 1, 1);
      INSERT INTO task_repos (id, task_id, node_id, repo_id, mount_slug, worktree_path, branch_name, base_ref, status, mounted_at)
        VALUES ('mount', 'task', 'local', 'repo', 'app', '/w/app', 'vael/task/app', 'main', 'mounted', 1);
      INSERT INTO runs (id, task_id, node_id, alias, role, agent_id, model, cwd_scope, prompt, status, created_at)
        VALUES ('run', 'task', 'local', 'lead', 'lead', 'mock', 'default', '.', 'Inspect', 'completed', 1);
      INSERT INTO decisions (id, task_id, run_id, title, context_md, options_json, status, answer_text, created_at, answered_at)
        VALUES ('decision', 'task', 'run', 'Choose', '', '[]', 'answered', 'Proceed', 1, 2);
    `);
    runMigrations(sqlite);
    runMigrations(sqlite);
    expect(sqlite.prepare("SELECT answer_text, resume_pending FROM decisions").get()).toEqual({
      answer_text: "Proceed",
      resume_pending: 0,
    });
    expect(sqlite.prepare("SELECT status, pending_review_run_id FROM task_repos").get()).toEqual({
      status: "mounted",
      pending_review_run_id: null,
    });
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    handle.close();
  }
});
