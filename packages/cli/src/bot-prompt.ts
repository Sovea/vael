import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import {
  BOT_LEAD_SETUP,
  type BotConnection,
  type BotList,
  type BotPolicy,
  BRAND,
  readBrandEnv,
} from "@vael/shared";

const cli = `${BRAND.cli} bot`;

// A platform display name can contain terminal control sequences or fake line breaks.
function field(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

async function prompt(label: string, hidden = false) {
  const output = hidden
    ? new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      })
    : process.stderr;
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const abort = new AbortController();
  rl.once("SIGINT", () => abort.abort());
  rl.once("close", () => abort.abort());
  try {
    if (hidden) process.stderr.write(label);
    return (await rl.question(hidden ? "" : label, { signal: abort.signal })).trim();
  } catch {
    throw new Error("Prompt cancelled.");
  } finally {
    rl.close();
    if (hidden) process.stderr.write("\n");
  }
}

export async function confirm(label: string) {
  return /^y(es)?$/i.test(await prompt(`${label} [y/N] `));
}

export async function clientSecret(interactive: boolean) {
  const value =
    readBrandEnv("DINGTALK_CLIENT_SECRET")?.trim() ||
    (interactive && (await prompt("Client secret (hidden)  ", true)));
  if (!value) throw new Error(`Set ${BRAND.envPrefix}DINGTALK_CLIENT_SECRET to the app secret.`);
  return value;
}

function describePolicy(policy: BotPolicy) {
  return [
    policy.readOnly ? "Read-only" : "Writes subject to approval",
    `Agent  ${field(policy.profileId ?? "default")}`,
    `Machine  ${field(policy.nodeId ?? "default")}`,
    `Repositories  ${policy.initialRepos.map(field).join(", ") || "none"}`,
  ].join("  ·  ");
}

export function showGrants(grants: BotList["reusable"]) {
  if (!grants.length) return;
  console.log("\nVerified grants available for reuse");
  for (const grant of grants) {
    console.log(`  ${field(grant.id)}   ${field(grant.label)}\n  ${describePolicy(grant.policy)}`);
  }
}

export async function setupInput(
  options: { clientId?: string; reuse?: string; label?: string },
  grants: BotList["reusable"],
  interactive: boolean,
) {
  const id =
    options.clientId?.trim() ||
    readBrandEnv("DINGTALK_CLIENT_ID")?.trim() ||
    (interactive && (await prompt("DingTalk client ID  ")));
  if (!id) throw new Error("Use --client-id to specify your DingTalk application.");
  let reuse = options.reuse;
  if (interactive && !reuse && grants.length) {
    showGrants(grants);
    console.log(
      "Stop the foreground gateway before reusing its grant. Access settings stay unchanged.",
    );
    reuse = (await prompt("Grant ID to reuse (Enter for a new grant)  ")) || undefined;
  }
  if (reuse && !grants.some((g) => g.id === reuse))
    throw new Error(`Grant unavailable. Check '${cli} status' for verified grants.`);
  return {
    channel: "dingtalk" as const,
    clientId: id,
    label: options.label,
    reuse,
    clientSecret: await clientSecret(interactive),
  };
}

function bindingInstructions(bot: BotConnection) {
  const { pairing } = bot;
  if (!bot.owner && (!pairing || pairing.expiresAt <= Date.now())) {
    console.log(`Get a new pairing code with '${cli} refresh ${bot.id}'.`);
    return;
  }
  const command = pairing ? `/bind ${pairing.code}` : "/bind";
  console.log(`In a group, mention the robot and send ${command}`);
  console.log(`In a direct message, send ${command}`);
  if (pairing) console.log(`Code expires at ${new Date(pairing.expiresAt).toLocaleTimeString()}.`);
}

function heading(bot: BotConnection) {
  console.log(`\n${field(bot.label)}  ·  ${field(bot.id)}  ·  ${bot.status}`);
  console.log(`DingTalk app  ${field(bot.clientId)}`);
  if (!bot.policy.profileId && bot.defaultLeadAgentId === "")
    console.log(`New tasks cannot start. ${BOT_LEAD_SETUP}`);
}

function pendingRequest(bot: BotConnection) {
  if (!bot.pending) return;
  const { chat, owner, requestId } = bot.pending;
  console.log(`\nRequest  ${field(requestId)}`);
  console.log(`Expires  ${new Date(bot.pending.expiresAt).toLocaleString()}`);
  console.log(
    `Owner    ${field(owner.name)}  (employee ${field(owner.sender)}, organization ${field(owner.tenant)})`,
  );
  console.log(`Chat     ${field(chat.name)}  (${chat.kind}, ${field(chat.id)})`);
  console.log(`Access   ${describePolicy(bot.policy)}`);
  if (chat.kind === "group")
    console.log(
      "All group members can see replies and approval prompts. Only the owner can operate the bot.",
    );
}

export function showConnection(bot: BotConnection) {
  heading(bot);
  if (bot.issue) console.log(field(bot.issue));
  const delivery = bot.pairingDelivery;
  if (delivery?.status === "failed") {
    const message =
      delivery.stage === "approved"
        ? "ready message"
        : delivery.stage === "pending" || delivery.stage === "reminder"
          ? "request receipt"
          : "decision notice";
    console.log(`DingTalk did not confirm the ${message} for ${field(delivery.chatId)}.`);
  } else if (delivery?.status === "waiting") {
    console.log("Access approved. Waiting for the gateway before notifying the chat.");
  }
  if (bot.status === "error")
    console.log(
      `Retry with '${cli} retry ${bot.id}' or replace the app secret with '${cli} credentials ${bot.id}'.`,
    );
  if (bot.grantId) console.log(`${bot.reused ? "Reused grant" : "Grant"}  ${field(bot.grantId)}`);
  if (bot.owner) {
    console.log(
      `Owner  ${field(bot.owner.name)}  (${field(bot.owner.sender)}, ${field(bot.owner.tenant)})`,
    );
    console.log(describePolicy(bot.policy));
    if (bot.preferences) {
      const { response, language, style, detail, instructions } = bot.preferences;
      console.log(
        `Behavior  ${field(language)} · ${field(style)} · ${field(detail)}${instructions ? " · custom instructions" : ""}`,
      );
      console.log(
        `Replies  ${field(response.format)} · streaming ${field(response.streaming)} · progress ${response.progress ? "on" : "off"}`,
      );
      if (response.streaming === "auto" && bot.cardStatus === "permission")
        console.log("DingTalk card access denied. Check AICard.Instance.Write.");
    }
    for (const chat of bot.chats) {
      const health = chat.health;
      const state =
        chat.paused || bot.status === "paused"
          ? "paused"
          : chat.kind === "group"
            ? (health?.state ?? "unverified")
            : "";
      const label = state === "absent" ? "not in group" : state.replaceAll("_", " ");
      console.log(
        `  ${field(chat.id)}  ${field(chat.name)}  (${chat.kind}${label ? `, ${field(label)}` : ""})`,
      );
      if (chat.instructions) console.log("    Custom group instructions");
      if (health?.lastConfirmedAt)
        console.log(`    Last confirmed  ${new Date(health.lastConfirmedAt).toISOString()}`);
      if (health?.checkIssue === "permission")
        console.log("    Check group access and the optional qyapi_chat_manage permission.");
      if (health?.checkIssue === "unavailable")
        console.log("    Membership check unavailable. Try again later.");
      if (state === "absent" || state === "awaiting_mention")
        console.log(
          health?.issue === "disbanded"
            ? "    Group disbanded. Pair the new group."
            : "    Add the bot to the original group and mention it as the paired owner.",
        );
    }
  }
  if (bot.pending) {
    pendingRequest(bot);
    console.log(
      `Approve   ${cli} approve ${bot.id} ${bot.pending.requestId}\nReject    ${cli} reject ${bot.id} ${bot.pending.requestId}`,
    );
  } else if (bot.status === "online") {
    if (bot.owner) console.log("To add another chat, send /bind there. Mention the bot in groups.");
    else bindingInstructions(bot);
  } else if (!bot.owner && (bot.status === "connecting" || bot.status === "reconnecting")) {
    console.log(`Continue pairing with '${cli} pair ${bot.id}' when DingTalk connects.`);
  }
}

/** Pairing can be resumed from another trusted terminal with the same request ID. */
export async function waitForPairing(bot: BotConnection, poll: () => Promise<BotConnection>) {
  const until = bot.owner ? Date.now() + 300000 : (bot.pairing?.expiresAt ?? 0);
  if (!bot.pending && (until <= Date.now() || bot.status === "error" || bot.status === "paused"))
    return { connection: bot };
  heading(bot);
  if (!bot.pending) console.log(`Press Ctrl+C to finish later with '${cli} pair ${bot.id}'.`);
  let shown: BotConnection["status"] | undefined;
  while (!bot.pending && Date.now() < until && bot.status !== "error" && bot.status !== "paused") {
    if (bot.status !== shown) {
      shown = bot.status;
      if (bot.status === "online") bindingInstructions(bot);
      else console.log(bot.issue ? field(bot.issue) : "Waiting for DingTalk to connect…");
    }
    const previous = bot;
    bot = await poll();
    if (
      !bot.pending &&
      (bot.pairing?.code !== previous.pairing?.code ||
        Boolean(bot.owner) !== Boolean(previous.owner))
    )
      break;
  }
  if (!bot.pending) return { connection: bot };
  pendingRequest(bot);
  const approved = await confirm("Approve this chat?");
  return { action: approved ? "approve" : "reject", requestId: bot.pending.requestId } as const;
}
