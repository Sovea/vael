import {
  type BotChat,
  type BotConnection,
  type BotTaskOrigin,
  BotTaskOriginSchema,
} from "@vael/shared";
import { botActor, botConversationId, botInstallation } from "@vael/shared/bot-identity";
import type Database from "better-sqlite3";
import { z } from "zod";
import { parseJsonRecord } from "./services/support.js";

type Connection = Pick<
  BotConnection,
  "id" | "channel" | "clientId" | "label" | "grantId" | "owner"
>;

export function pairedChat(connection: Connection, chat: BotChat) {
  const { id, channel, clientId, label, grantId, owner } = connection;
  if (!owner || !grantId) return;
  const { tenant, sender } = owner;
  const installation = botInstallation(channel, clientId, tenant, sender);
  const actorId = botActor(installation, tenant, sender, chat.id);
  const origin: BotTaskOrigin = {
    connectionId: id,
    channel,
    botLabel: label,
    conversationId: botConversationId(id, grantId, actorId),
    chatName: chat.name,
    chatKind: chat.kind,
  };
  return { actorId, origin, grantId };
}

export function readBotOrigin(json: string | null | undefined) {
  if (!json) return;
  return BotTaskOriginSchema.safeParse(parseJsonRecord(json)).data;
}

// Only a verified pairing can attribute a legacy grant. Never replace a saved snapshot,
// even if the chat is later unbound and paired again under another name.
// A reservation with no first run is created atomically with the task before workspace I/O.
export function backfillPairedChat(
  sqlite: Database.Database,
  connection: Connection,
  chat: BotChat,
) {
  const pairing = pairedChat(connection, chat);
  if (!pairing) return [];
  return sqlite
    .prepare<{ origin: string; grant: string; actor: string }, { id: string }>(`
      UPDATE tasks SET bot_origin_json = @origin
      WHERE bot_origin_json IS NULL AND id IN (
        SELECT t.task_id FROM integration_turns t
        WHERE t.client_id = @grant AND t.actor_id = @actor
          AND (t.first_run_id IS NULL OR EXISTS (
            SELECT 1 FROM runs r WHERE r.id = t.first_run_id AND r.task_id = t.task_id
              AND r.integration_turn_id = t.id AND r.role = 'lead' AND r.parent_run_id IS NULL
              AND r.trigger_kind = 'user'
          ))
          AND NOT EXISTS (
            SELECT 1 FROM integration_turns other WHERE other.task_id = t.task_id
              AND (other.client_id <> @grant OR other.actor_id <> @actor)
          )
      ) RETURNING id
    `)
    .all({
      origin: JSON.stringify(pairing.origin),
      grant: pairing.grantId,
      actor: pairing.actorId,
    });
}

const field = z.string().min(1);
const historicalPairing = z.object({
  channel: z.literal("dingtalk"),
  clientId: field,
  label: field,
  owner: z.object({ tenant: field, sender: field, name: field }),
  chats: z.array(z.object({ id: field, kind: z.enum(["group", "direct"]), name: field })),
});

export function backfillBotOrigins(sqlite: Database.Database) {
  const rows = sqlite
    .prepare<[], { id: string; installation: string; grant_id: string; state_json: string }>(`
      SELECT id, installation, grant_id, state_json FROM bot_connections WHERE grant_id IS NOT NULL
    `)
    .all();
  for (const row of rows) {
    const state = historicalPairing.safeParse(parseJsonRecord(row.state_json)).data;
    if (!state || row.installation !== JSON.stringify([state.channel, state.clientId])) continue;
    const connection = { ...state, id: row.id, grantId: row.grant_id };
    // Pausing affects admission only. Removed chats have no verifiable actor mapping.
    for (const chat of state.chats) backfillPairedChat(sqlite, connection, chat);
  }
}
