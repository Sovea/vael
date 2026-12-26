import { expect, it } from "vitest";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";

it("adds integrations to a main database without replaying its 034 queue migration", () => {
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
      INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at, queue_paused_reason)
        VALUES ('task', 'Existing', '', 'active', 1, 1, 'run_cancelled');
      INSERT INTO task_queued_messages (id, task_id, position, prompt, agent_id, model, created_at, updated_at)
        VALUES ('queued', 'task', 1, 'Keep me', 'mock', 'default', 1, 1);
    `);
    expect(runMigrations(sqlite).appliedCount).toBe(4);
    expect(runMigrations(sqlite).appliedCount).toBe(0);
    expect(sqlite.prepare("SELECT name FROM _vael_migrations WHERE version = 34").get()).toEqual({
      name: "034_task_queue_and_steer",
    });
    expect(sqlite.prepare("SELECT prompt FROM task_queued_messages").get()).toEqual({
      prompt: "Keep me",
    });
    expect(sqlite.prepare("SELECT queue_paused_reason, bot_instructions FROM tasks").get()).toEqual(
      {
        queue_paused_reason: "run_cancelled",
        bot_instructions: "",
      },
    );
    expect(
      sqlite.prepare("SELECT integration_turn_id, steered_from_run_id FROM runs").all(),
    ).toEqual([]);
    expect(sqlite.prepare("SELECT id FROM integration_clients").all()).toEqual([]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    handle.close();
  }
});

it("adds Queue & Steer without touching existing bot grants, connections or instructions", () => {
  const handle = openVaelDatabase(":memory:");
  try {
    const { sqlite } = handle;
    sqlite.exec(`
      DROP TABLE task_queued_messages;
      ALTER TABLE tasks DROP COLUMN queue_paused_reason;
      ALTER TABLE runs DROP COLUMN steered_from_run_id;
      DELETE FROM _vael_migrations WHERE version = 34;
      UPDATE _vael_migrations SET version = 34, id = '034_integration_clients',
        name = '034_integration_clients' WHERE id = '202612231945_integration_clients';
      INSERT INTO integration_clients (id, token_hash, config_json, repo_ids_json, created_at)
        VALUES ('grant', 'hash', '{}', '[]', 1);
      INSERT INTO bot_connections (id, installation, grant_id, state_json)
        VALUES ('bot', 'installation', 'grant', '{}');
      INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at, bot_instructions)
        VALUES ('task', 'Existing', '', 'active', 1, 1, 'Be concise');
    `);
    expect(runMigrations(sqlite).appliedCount).toBe(1);
    expect(runMigrations(sqlite).appliedCount).toBe(0);
    expect(sqlite.prepare("SELECT grant_id FROM bot_connections").get()).toEqual({
      grant_id: "grant",
    });
    expect(sqlite.prepare("SELECT queue_paused_reason, bot_instructions FROM tasks").get()).toEqual(
      {
        queue_paused_reason: null,
        bot_instructions: "Be concise",
      },
    );
    expect(sqlite.prepare("SELECT id FROM task_queued_messages").all()).toEqual([]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    handle.close();
  }
});
