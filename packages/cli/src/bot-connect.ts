import { setTimeout as sleep } from "node:timers/promises";
import {
  BOT_API,
  type BotAction,
  type BotConnection,
  type BotList,
  BotPolicySchema,
  BRAND,
  IntegrationIdSchema,
  readBrandEnv,
} from "@vael/shared";
import type { Command } from "commander";
import type { PrintOutput } from "./bot.js";
import { botAdmin } from "./bot-hub.js";
import { preferenceAction, withReplyOptions } from "./bot-preferences.js";
import {
  clientSecret,
  confirm,
  setupInput,
  showConnection,
  showGrants,
  waitForPairing,
} from "./bot-prompt.js";
import { scanDingTalk } from "./bot-scan.js";
import type { VaelHttpClient } from "./client.js";

type Result = { connection: BotConnection | null };
type ConnectOptions = {
  clientId?: string;
  label?: string;
  reuse?: string;
  scan?: boolean;
  wait: boolean;
};

async function useScan(options: ConnectOptions, available: boolean, interactive: boolean) {
  const existing =
    options.clientId !== undefined ||
    options.reuse !== undefined ||
    options.label !== undefined ||
    readBrandEnv("DINGTALK_CLIENT_ID")?.trim() ||
    readBrandEnv("DINGTALK_CLIENT_SECRET")?.trim();
  if (options.scan) {
    if (!available)
      throw new Error(
        "QR registration is unavailable on this Hub. Connect an existing DingTalk application with --client-id.",
      );
    if (!interactive) throw new Error("Use --scan in an interactive terminal without --json.");
    if (existing)
      throw new Error(
        "QR registration creates a new app and grant. Remove --label, --reuse, --client-id and any DingTalk credentials from the environment.",
      );
    return true;
  }
  return (
    available &&
    interactive &&
    !existing &&
    confirm("Create a new DingTalk app and grant by scanning a QR code?")
  );
}

type PolicyOptions = {
  profile?: string;
  node?: string;
  repo?: string[];
  allowWrites?: boolean;
  reset?: boolean;
};

function withPolicy(command: Command) {
  return command
    .option("--profile <id>", "Agent profile")
    .option("--node <id>", "Execution machine")
    .option("--repo <repos...>", "Repositories to mount on new tasks")
    .option("--allow-writes", "Allow writes subject to permission checks");
}

function policy(options: PolicyOptions) {
  const { profile, node, repo, allowWrites, reset } = options;
  const hasOptions =
    profile !== undefined || node !== undefined || repo !== undefined || allowWrites;
  if (reset && hasOptions) throw new Error("Use --reset alone to restore the default policy.");
  if (!hasOptions && !reset) return undefined;
  return BotPolicySchema.parse({
    profileId: profile,
    nodeId: node,
    initialRepos: repo,
    readOnly: !allowWrites,
  });
}

async function getConnection(client: VaelHttpClient, id: string) {
  const list = await client.request<BotList>("GET", BOT_API);
  const connection = list.connections.find((bot) => bot.id === id);
  if (!connection) throw new Error(`Connection not found. Check '${BRAND.cli} bot status'.`);
  return connection;
}

function send(client: VaelHttpClient, id: string, body: BotAction) {
  return client.request<Result>("POST", `${BOT_API}/${IntegrationIdSchema.parse(id)}`, body);
}

export function registerBotManagement(program: Command, bot: Command, print: PrintOutput) {
  const interactive = () =>
    Boolean(process.stdin.isTTY && process.stderr.isTTY && !program.opts().json);
  const result = (value: Result) =>
    print(value, () => {
      if (value.connection) showConnection(value.connection);
      else console.log("Bot disconnected.");
    });
  const update = async (id: string, action: BotAction) => {
    const { client } = await botAdmin(program);
    const value = await send(client, id, action);
    if (action.action === "test") print(value, () => console.log("Test message sent."));
    else result(value);
  };
  async function pair(client: VaelHttpClient, connection: BotConnection) {
    const review = await waitForPairing(connection, async () => {
      await sleep(1200);
      return getConnection(client, connection.id);
    });
    if (!review.action) return result(review);
    const outcome = await send(client, connection.id, review);
    console.log(review.action === "approve" ? "Chat paired." : "Pairing declined.");
    result(outcome);
  }

  bot
    .command("connect <channel>")
    .description("Connect a DingTalk Stream application and pair the first chat")
    .option("--scan", "Create a new app by QR code if enabled on this Hub")
    .option("--client-id <id>", "DingTalk client ID")
    .option("--label <name>", "Display name")
    .option("--reuse <id>", "Keep an existing grant and its gateway database")
    .option("--no-wait", "Return after creating the connection")
    .action(async (channel: string, options: ConnectOptions) => {
      if (channel !== "dingtalk")
        throw new Error("Use 'bot connect dingtalk' to connect a Stream application.");
      const { client, origin } = await botAdmin(program);
      const { reusable, scanAvailable } = await client.request<BotList>("GET", BOT_API);
      const tty = interactive();
      if (tty) console.log(`${BRAND.name}  ·  Connect DingTalk\nHub verified  ${origin}`);
      const created = (await useScan(options, scanAvailable === true, tty))
        ? { connection: await scanDingTalk(client) }
        : await client.request<{ connection: BotConnection }>(
            "POST",
            BOT_API,
            await setupInput(options, reusable, tty),
          );
      if (tty && options.wait) await pair(client, created.connection);
      else result(created);
    });

  bot
    .command("status [id]")
    .description("Inspect managed connections, chats and pending pairings")
    .action(async (id?: string) => {
      const { client } = await botAdmin(program);
      if (id) return result({ connection: await getConnection(client, id) });
      const list = await client.request<BotList>("GET", BOT_API);
      print(list, () => {
        if (!list.connections.length)
          console.log(`No managed bots. Start with '${BRAND.cli} bot connect dingtalk'.`);
        for (const connection of list.connections) showConnection(connection);
        showGrants(list.reusable);
      });
    });

  withReplyOptions(
    bot
      .command("preferences <id>")
      .description("Update managed bot behavior without changing execution access"),
  )
    .option("--instructions-file <file>", "Read instructions from a UTF-8 text file")
    .option("--clear-instructions", "Remove custom instructions")
    .option("--chat-id <id>", "Apply only the instructions to one paired group")
    .option("--language <language>", "auto, en, zh, ja, ko, fr, es or de")
    .option("--tone <style>", "natural, professional or friendly")
    .option("--detail <level>", "balanced, concise or detailed")
    .action(async (id: string, options) => {
      const { client } = await botAdmin(program);
      const connection = await getConnection(client, id);
      result(await send(client, id, await preferenceAction(connection, options)));
    });

  bot
    .command("pair <id>")
    .description("Wait for a pairing request and review it in this terminal")
    .action(async (id: string) => {
      if (!interactive())
        throw new Error("Use bot status and bot approve or bot reject in non-interactive mode.");
      const { client } = await botAdmin(program);
      await pair(client, await getConnection(client, id));
    });

  withPolicy(
    bot
      .command("approve <id> <request-id>")
      .description("Approve the exact pairing request from bot status"),
  ).action(async (id: string, requestId: string, options: PolicyOptions) =>
    update(id, { action: "approve", requestId, policy: policy(options) }),
  );

  bot
    .command("reject <id> <request-id>")
    .description("Decline a pending pairing request")
    .action(async (id: string, requestId: string) => update(id, { action: "reject", requestId }));

  withPolicy(
    bot
      .command("policy <id>")
      .description("Replace execution access. Omitted settings return to their defaults"),
  )
    .option("--reset", "Restore read-only access with no repositories")
    .action(async (id: string, options: PolicyOptions) => {
      const next = policy(options);
      if (!next) throw new Error("Specify access options or use --reset to restore the defaults.");
      await update(id, { action: "policy", policy: next });
    });

  bot
    .command("credentials <id>")
    .description("Update the DingTalk client secret")
    .action(async (id: string) => {
      const { client } = await botAdmin(program);
      await getConnection(client, id);
      result(
        await send(client, id, {
          action: "credentials",
          clientSecret: await clientSecret(interactive()),
        }),
      );
    });

  for (const [action, label] of [
    ["refresh", "Refresh the initial pairing code"],
    ["retry", "Reconnect the bot"],
    ["pause", "Pause the bot and keep paired chats"],
    ["resume", "Resume the bot"],
  ] as const) {
    bot
      .command(`${action} <id>`)
      .description(label)
      .action(async (id: string) => update(id, { action }));
  }
  for (const [command, action, label] of [
    ["pause-chat", "pauseChat", "Pause a paired chat"],
    ["resume-chat", "resumeChat", "Resume a paired chat"],
    ["check-chat", "checkChat", "Check group membership without sending a message"],
    ["test", "test", "Send a visible test message to one paired chat"],
  ] as const) {
    bot
      .command(`${command} <id> <chat-id>`)
      .description(label)
      .action(async (id: string, chatId: string) => update(id, { action, chatId }));
  }

  async function remove(
    id: string,
    action: { action: "unbind"; chatId: string } | { action: "disconnect" },
    yes: boolean,
  ) {
    const { client } = await botAdmin(program);
    if (!yes) {
      if (!interactive()) throw new Error("Use --yes to confirm this operation.");
      const connection = await getConnection(client, id);
      showConnection(connection);
      const question =
        action.action === "disconnect"
          ? connection.owner
            ? "Stop this bot and revoke its grant? Running tasks will continue."
            : "Discard this connection? If it becomes active, its grant will be revoked."
          : `Unbind ${action.chatId}? Running tasks will continue. Pairing again can resume queued messages.`;
      if (!(await confirm(question))) return;
    }
    result(await send(client, id, action));
  }

  bot
    .command("unbind <id> <chat-id>")
    .description("Unpair a chat")
    .option("--yes", "Skip confirmation")
    .action(async (id: string, chatId: string, options: { yes: boolean }) =>
      remove(id, { action: "unbind", chatId }, options.yes),
    );
  bot
    .command("disconnect <id>")
    .description("Remove a connection and revoke its active grant")
    .option("--yes", "Skip confirmation")
    .action(async (id: string, options: { yes: boolean }) =>
      remove(id, { action: "disconnect" }, options.yes),
    );
}
