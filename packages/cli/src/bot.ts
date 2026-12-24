import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { hardenSecretPath } from "@vael/node";
import {
  BRAND,
  type IntegrationClient,
  IntegrationGrantInputSchema,
  IntegrationIdSchema,
  readBrandEnv,
} from "@vael/shared";
import type { Command } from "commander";
import { registerBotManagement } from "./bot-connect.js";
import { botAdmin, botOrigin } from "./bot-hub.js";
import { type ReplyOptions, replyOptions, withReplyOptions } from "./bot-preferences.js";

type GrantOptions = {
  label?: string;
  node?: string;
  profile?: string;
  repo?: string[];
  allowWrites?: boolean;
  tokenFile: string;
};
type ServeOptions = ReplyOptions & {
  channel: string;
  tokenFile: string;
  database?: string;
  clientId?: string;
  corpId?: string;
  staffId?: string;
  groupId?: string[];
  cardTemplate?: string;
  tenantKey?: string;
  openId?: string;
};
export type PrintOutput = (data: unknown, human: () => void) => void;

async function readCredential(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error("Use a private integration token file with mode 0600.");
  }
  const token = (await readFile(file, "utf8")).trim();
  if (!token) throw new Error("Empty integration token file.");
  return token;
}

export function registerBotCommands(program: Command, print: PrintOutput) {
  const bot = program
    .command("bot")
    .description("Manage bot connections, integration grants and foreground gateways");
  const admin = "/api/integration-clients";
  registerBotManagement(program, bot, print);

  bot
    .command("grant <id>")
    .description("Create a new integration and save its credential locally")
    .requiredOption("--token-file <path>", "New credential file, created with mode 0600")
    .option("--label <label>", "Display name")
    .option("--profile <id>", "Agent profile")
    .option("--node <id>", "Execution node")
    .option("--repo <repos...>", "Registered repositories to mount on new tasks")
    .option("--allow-writes", "Allow write requests subject to agent permission checks")
    .action(async (id: string, opts: GrantOptions) => {
      const { client: hub } = await botAdmin(program);
      const token = BRAND.tokenPrefix + randomBytes(32).toString("base64url");
      const input = IntegrationGrantInputSchema.parse({
        id,
        label: opts.label ?? id,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        nodeId: opts.node,
        profileId: opts.profile,
        initialRepos: opts.repo,
        readOnly: !opts.allowWrites,
      });
      const tokenFile = path.resolve(opts.tokenFile);
      await mkdir(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
      await writeFile(tokenFile, `${token}\n`, { mode: 0o600, flag: "wx" });
      await hardenSecretPath(tokenFile);
      // A lost HTTP response can mean the grant succeeded. Never destroy its only credential.
      const { client } = await hub
        .request<{ client: IntegrationClient }>("POST", admin, input)
        .catch((error: Error) => {
          throw new Error(
            `${error.message}\nCredential retained at ${tokenFile}. Check bot list before retrying.`,
          );
        });
      print({ client, tokenFile }, () =>
        console.log(`Granted ${id}. Credential saved in ${tokenFile}`),
      );
    });
  bot
    .command("list")
    .description("List integration clients and their grants")
    .action(async () => {
      const { client } = await botAdmin(program);
      const result = await client.request<{ clients: IntegrationClient[] }>("GET", admin);
      print(result, () =>
        console.table(
          result.clients.map((c) => ({
            id: c.id,
            label: c.label,
            readOnly: c.readOnly,
            status: c.revokedAt === null ? "active" : "revoked",
          })),
        ),
      );
    });
  bot
    .command("revoke <id>")
    .description("Revoke integration access")
    .action(async (id: string) => {
      const { client } = await botAdmin(program);
      const result = await client.request("DELETE", `${admin}/${IntegrationIdSchema.parse(id)}`);
      print(result, () => console.log(`Revoked ${id}`));
    });
  withReplyOptions(
    bot
      .command("serve")
      .description("Run one gateway in the foreground with an integration credential")
      .requiredOption("--token-file <path>", "Private credential created by bot grant")
      .requiredOption(
        "--channel <name>",
        "mock (local stdin), dingtalk (Stream) or feishu (direct messages)",
      )
      .option("--database <path>", "Gateway state file, defaults to <token-file>.sqlite")
      .option("--client-id <id>", "DingTalk client ID or Feishu app ID")
      .option("--tenant-key <key>", "Feishu tenant key")
      .option("--open-id <id>", "Only this Feishu user may use the bot")
      .option("--corp-id <id>", "DingTalk enterprise ID")
      .option("--staff-id <id>", "Only this employee may use the bot")
      .option(
        "--group-id <ids...>",
        "Allow owner @mentions in these DingTalk groups (use @bot /group-id to identify one)",
      )
      .option("--card-template <id>", "Optional two-choice interactive card template"),
  ).action(async (opts: ServeOptions) => {
    const { Gateway, connectHub, MockChannel, DingTalkChannel, FeishuChannel } = await import(
      "@vael/bot"
    );
    const warn = (message: string) => console.error(message);
    const channels = new Map<string, () => import("@vael/bot").Channel>([
      ["mock", () => new MockChannel()],
      [
        "feishu",
        () => {
          const appSecret = readBrandEnv("FEISHU_APP_SECRET");
          if (!opts.clientId || !opts.tenantKey || !opts.openId || !appSecret)
            throw new Error(
              `Feishu requires --client-id, --tenant-key, --open-id and ${BRAND.envPrefix}FEISHU_APP_SECRET.`,
            );
          if (opts.groupId || opts.cardTemplate || opts.staffId || opts.corpId)
            throw new Error("Feishu supports direct messages only. Remove DingTalk options.");
          return new FeishuChannel({
            appId: opts.clientId,
            appSecret,
            tenantKey: opts.tenantKey,
            openId: opts.openId,
            warn,
          });
        },
      ],
      [
        "dingtalk",
        () => {
          const clientSecret = readBrandEnv("DINGTALK_CLIENT_SECRET");
          if (!opts.corpId || !opts.staffId || !opts.clientId || !clientSecret) {
            throw new Error(
              `DingTalk requires --client-id, --corp-id, --staff-id and ${BRAND.envPrefix}DINGTALK_CLIENT_SECRET.`,
            );
          }
          return new DingTalkChannel({
            clientId: opts.clientId,
            clientSecret,
            corpId: opts.corpId,
            staffId: opts.staffId,
            groupIds: opts.groupId,
            cardTemplate: opts.cardTemplate,
            warn,
          });
        },
      ],
    ]);
    const channel = channels.get(opts.channel);
    if (!channel)
      throw new Error(`Choose --channel from ${Array.from(channels.keys()).join(", ")}.`);
    const response = replyOptions(opts);
    const adapter = channel();
    const database = path.resolve(opts.database ?? `${opts.tokenFile}.sqlite`);
    const { origin } = await botOrigin(program);
    const hub = await connectHub(origin, await readCredential(opts.tokenFile));
    await mkdir(path.dirname(database), { recursive: true, mode: 0o700 });
    const gateway = new Gateway({
      hub,
      channel: adapter,
      database,
      warn,
      response: () => response,
      onCardStatus: (status) => {
        if (status === "permission")
          warn("DingTalk denied live cards. Check AICard.Instance.Write. Sending final replies.");
        if (status === "unavailable") warn("Cards unavailable. Sending ordinary replies.");
      },
    });
    await hardenSecretPath(database);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      console.error(`Starting ${opts.channel} gateway. Press Ctrl+C to stop.`);
      await gateway.run(controller.signal);
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  });
}
