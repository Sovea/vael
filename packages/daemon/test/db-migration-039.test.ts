import { expect, it } from "vitest";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";

it("keeps main's 035 task titles while installing integrations and bot connections", () => {
  const handle = openVaelDatabase(":memory:");
  try {
    const { sqlite } = handle;
    sqlite.exec(`
      ALTER TABLE runs DROP COLUMN integration_turn_id;
      ALTER TABLE tasks DROP COLUMN bot_origin_json;
      ALTER TABLE tasks DROP COLUMN bot_instructions;
      DROP TABLE bot_connections;
      DROP TABLE integration_attachments;
      DROP TABLE integration_turns;
      DROP TABLE integration_clients;
      DELETE FROM _vael_migrations WHERE id IN (
        '202612231945_integration_clients', '202612240550_bot_connections',
        '202612240754_task_bot_origin', '202612240917_task_bot_instructions'
      );
      INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at,
                         title_source, title_version, title_context_hash)
        VALUES ('task', 'Pinned', '', 'active', 1, 1, 'user', 3, 'context');
    `);
    expect(runMigrations(sqlite).appliedCount).toBe(4);
    expect(runMigrations(sqlite).appliedCount).toBe(0);
    expect(sqlite.prepare("SELECT name FROM _vael_migrations WHERE version = 35").get()).toEqual({
      name: "task_title_lifecycle",
    });
    expect(
      sqlite
        .prepare("SELECT version FROM _vael_migrations WHERE id = '202612240550_bot_connections'")
        .get(),
    ).toEqual({
      version: null,
    });
    expect(sqlite.prepare("SELECT * FROM tasks WHERE id = 'task'").get()).toMatchObject({
      title: "Pinned",
      title_source: "user",
      title_version: 3,
      title_context_hash: "context",
      bot_origin_json: null,
      bot_instructions: "",
    });
    expect(sqlite.prepare("SELECT grant_id FROM bot_connections").all()).toEqual([]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    handle.close();
  }
});

it("adds title defaults to existing bot topics without replaying 035 bot connections", () => {
  const handle = openVaelDatabase(":memory:");
  try {
    const { sqlite } = handle;
    sqlite.exec(`
      ALTER TABLE tasks DROP COLUMN title_source;
      ALTER TABLE tasks DROP COLUMN title_version;
      ALTER TABLE tasks DROP COLUMN title_context_hash;
      DELETE FROM _vael_migrations WHERE version = 35;
      UPDATE _vael_migrations SET version = 35, id = '035_bot_connections',
        name = '035_bot_connections' WHERE id = '202612240550_bot_connections';
      INSERT INTO integration_clients (id, token_hash, config_json, repo_ids_json, created_at)
        VALUES ('grant', 'hash', '{}', '[]', 1);
      INSERT INTO bot_connections (id, installation, grant_id, state_json)
        VALUES ('bot', 'installation', 'grant', '{}');
      INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at, bot_instructions)
        VALUES ('task', 'Topic', '', 'active', 1, 1, 'Use English');
    `);
    expect(runMigrations(sqlite).appliedCount).toBe(1);
    expect(runMigrations(sqlite).appliedCount).toBe(0);
    expect(sqlite.prepare("SELECT name FROM _vael_migrations WHERE version = 35").get()).toEqual({
      name: "035_bot_connections",
    });
    expect(sqlite.prepare("SELECT grant_id FROM bot_connections").get()).toEqual({
      grant_id: "grant",
    });
    expect(sqlite.prepare("SELECT * FROM tasks WHERE id = 'task'").get()).toMatchObject({
      title: "Topic",
      title_source: "heuristic",
      title_version: 0,
      title_context_hash: null,
      bot_instructions: "Use English",
    });
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    handle.close();
  }
});
