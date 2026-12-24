# Bot gateway

Connect a terminal or a DingTalk enterprise bot to an existing Vael Hub. The gateway is a foreground process. The Hub and the selected execution node must be available for a task to run. A browser, a Web session and a public callback server are unnecessary.

## Try it locally

Build the workspace with `pnpm install` and `pnpm build`. Use a Hub with authentication enabled, an online node and a configured lead agent. An unauthenticated loopback Hub rejects integration grants. For a new local Hub, `pnpm vael daemon start --token "$HUB_SECRET"` enables authentication with a secret supplied by the operator.

In an **administrator shell**, set `VAEL_AUTH_TOKEN` to the Hub bearer using your secret manager. Use a directory outside repositories and task workspaces.

```sh
pnpm vael bot grant trial --token-file "$HOME/.vael-bots/trial.token"
pnpm vael bot list
```

The CLI creates a fresh private file and registers its SHA-256 digest. It refuses to overwrite an existing file. If the HTTP response is lost, check `bot list` and keep the credential. Each grant has its own permanent ID. Use a fresh ID and file when replacing a revoked grant.

In a **gateway shell** with no Hub administrator credentials, run the following command.

```sh
pnpm vael bot serve --channel mock --token-file "$HOME/.vael-bots/trial.token"
```

The mock channel reads one message per line. It uses your actual Hub and agent, so prompts can consume tokens. Send `/tasks`, a short question, then a follow-up. Press Ctrl+C to stop. Restart with the same credential and database to resume delivery. For a remote Hub, pass `--url https://hub.example.org` before `bot` in both shells. HTTP is accepted on loopback only.

### Choose the execution scope

The default grant starts without a repository, uses the Hub's default lead and requests read-only execution with permission mode `ask`. Use an explicit profile and node for a stable provider and machine. Grant only the registered repository IDs or slugs that the bot needs.

```sh
pnpm vael bot grant engineering --label "Engineering assistant" \
  --profile "$PROFILE_ID" --node "$NODE_ID" --repo backend docs \
  --token-file "$HOME/.vael-bots/engineering.token"
```

Every new task mounts the granted repositories as worktrees. Only the administrator can enable write requests with `--allow-writes`. The permission mode remains `ask` on subsequent turns and delegated runs. A write-enabled bot does not automatically dispatch reviews to other providers. Run the agent on an appropriately isolated node. Read-only mode and Hub tool restrictions cannot provide operating-system isolation.

## Connect DingTalk

1. Create an internal enterprise application, enable its robot, choose [Stream mode](https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/) for receiving messages, and publish the application to the intended employee. Enable robot file downloads and interactive cards if needed.
2. Obtain the client ID, secret, enterprise ID and the owner's employee user ID. The identity check uses the [incoming message fields](https://open.dingtalk.com/document/development/robot-message-type.md) `senderCorpId` and `senderStaffId`. The gateway ignores other users and enterprises. By default, only direct messages can start tasks.
3. Issue a dedicated grant such as `engineering` above. Supply `VAEL_DINGTALK_CLIENT_SECRET` only to the gateway process. Start a single instance for the application.

```sh
pnpm vael bot serve --channel dingtalk \
  --token-file "$HOME/.vael-bots/engineering.token" \
  --client-id "$APP_KEY" --corp-id "$CORP_ID" --staff-id "$STAFF_ID"
```

If the Hub uses a custom port, set `VAEL_URL` to its origin in both shells or pass `--url` before `bot`. The adapter opens an outbound WebSocket and renews tickets on reconnect. The application needs outbound connectivity to the DingTalk APIs, the returned Stream endpoint and any signed attachment hosts. For incoming images and files, the adapter downloads a single file up to 25 MiB and uploads it to the Hub. A file alone submits a request to inspect it on the selected task. Send additional instructions as a follow-up.

### Enable group mentions

1. Add the published **application robot** to a trusted group. A send-only custom webhook cannot receive commands. All members can read the bot's replies, including task titles, results and approval prompts.
2. With the gateway running, use the configured employee account to mention the robot with `@bot /group-id`. Select the actual robot in DingTalk's mention picker. The gateway prints `DingTalk group ID: ...` in its local terminal. This command works before enrollment, creates no task and sends nothing to the group.
3. Stop the gateway and run it again with the same token file and the exact ID, including any trailing `=` characters. Supply multiple IDs after `--group-id` to allow multiple groups.

```sh
pnpm vael bot serve --channel dingtalk \
  --token-file "$HOME/.vael-bots/engineering.token" \
  --client-id "$APP_KEY" --corp-id "$CORP_ID" --staff-id "$STAFF_ID" \
  --group-id "$GROUP_ID"
```

Try `@bot /tasks` and then `@bot /new Summarize this week's changes`. Mention the bot on **every** message. Only the configured employee can submit prompts, stop a task or respond to an approval. Each group and the direct conversation have independent task lists, selections and answer codes. Group choices always use text commands such as `@bot /answer <code> 1`.

Removing an ID and restarting pauses queued commands and deliveries for that group. Re-enabling it resumes pending work. Use `/stop` before removal to cancel an active turn.

**Delivery permissions.** A group reply first uses the [temporary session webhook](https://open.dingtalk.com/document/dingstart/robot-reply-and-send-messages.md) from an accepted mention. The URL stays in memory for that group and never enters the gateway database or Hub. When the session is missing or expired, including after a restart, the adapter uses the [group send API](https://open.dingtalk.com/document/development/the-robot-sends-a-group-message.md). Both that API and the [direct message API](https://open.dingtalk.com/document/development/chatbots-send-one-on-one-chat-messages-in-batches.md) require `qyapi_robot_sendmsg`. Enable this permission for direct messages and reliable delivery of delayed group results. Without it, queued group replies can retry after a fresh authorized mention in the same group. The adapter never redirects a group reply to a private chat.

### Direct message cards

**Optional buttons.** Publish a [Stream callback card template](https://opensource.dingtalk.com/developerpedia/docs/explore/tutorials/stream/bot/go/card-callback/) with three string variables `text`, `first` and `second`. Display `text` as the body. Bind the labels of the two callback buttons to `first` and `second`, with action IDs `1` and `2` respectively. Add `--card-template "$TEMPLATE_ID"`. The gateway checks the callback employee, enterprise, card identifier and pending choice. Other choice counts, long prompts and failed card deliveries use text commands.

## Conversation

| Message                | Effect                                                                         |
| ---------------------- | ------------------------------------------------------------------------------ |
| A prompt               | Start the first task or continue the selected one.                             |
| `/new <prompt>`        | Start and select a separate task. Earlier tasks can finish independently.      |
| `/tasks`               | Show the 30 most recent local tasks. An asterisk marks the selected one.       |
| `/use #3`              | Select task 3 for later messages.                                              |
| `#3 <prompt>`          | Address task 3 once. Keep the current selection.                               |
| `/status`              | Show the selected task's local state, queue depth and pending choices.         |
| `/withdraw`            | Remove the last waiting follow-up on the selected task.                        |
| `/stop`                | Cancel the current turn and its live children. Waiting follow-ups stay queued. |
| `/answer <code> 1`     | Select the first option of a specific pending question or one-time permission. |
| `/reply <code> <text>` | Give a free-form answer when the decision permits it.                          |

A plain “yes” is a follow-up. Authorization requires a current code or a verified button. Only one-time permission choices are available. If the request is unclear, reject it or stop the turn. A late result never changes selection. For DingTalk, use explicit task numbers because proactive send receipts cannot establish a reliable quote relationship. Detected unresolved quotes prompt the sender to choose a task.

## Boundaries and recovery

- **Control plane.** The Hub owns tasks, runs, approvals and dispatch. Administrator operations use `/api/integration-clients`. A scoped bearer authorizes only `/api/integrations/v1/me`, `/commands`, `/events` and `/attachments` under that prefix. Each task is bound to a client and an opaque actor ID. The gateway authenticates the platform sender. Treat it and the integration token as trusted for that installation. The pilot supports one owner per installation.
- **Runtime.** A channel supplies an authenticated address, business message ID and content. The gateway commits deduplication, target selection and queued work before acknowledging delivery. It submits at most one prompt per idle task and lets control messages pass waiting prompts. The Hub binds the submission ID to the original request and durable turn. A repeated submission returns the original admission, including after a restart.
- **Results.** The gateway polls a scoped projection of the durable event log, with a snapshot of live permissions. It commits the cursor and pending deliveries together. Decision resumes and child wakeups retain a turn ID. Only the lead's final result is sent. Raw tool calls, provider errors, thoughts, unrelated tasks and independent Web runs are excluded. The Hub revalidates actions, including ones already answered elsewhere.
- **Storage.** The gateway defaults to `<token-file>.sqlite`. Override with `--database <path>`. Keep this private database with its original Hub, grant and channel. It contains contact IDs, task titles, pending prompts, temporary download codes, approval details and unsent replies. Back it up as sensitive data. Losing it loses local routing and pending deliveries.
- **Delivery.** Transient failures retry with capped exponential delays. Sent chunks are checkpointed individually. A platform may receive a duplicate when it accepts a message and the gateway loses the acknowledgement. The retry does not start another run. Check the foreground log if Stream credentials or message permissions are invalid.
- **Revocation.** Run `pnpm vael bot revoke engineering` in the administrator shell. The gateway stops on failed authentication. Already running agents may continue. Stop work before revocation if execution also needs to end. Access to an existing task cannot be transferred by reusing its short number.

## Add a channel

Implement [Channel](../packages/bot/src/channel.ts) and expose it in the [CLI](../packages/cli/src/bot.ts). Use a stable installation identity, authenticate incoming events, and acknowledge only after the synchronous accept callback succeeds. Implement the synchronous `allows(address)` check if installation settings can restrict access to previously accepted conversations. Supply a stable receipt ID only when native quotes can refer back to it. Declare button, reply and text-size capabilities and provide a download method for supported attachments. Keep platform credentials, APIs, payload parsing and retries in the adapter. The [shared protocol](../packages/shared/src/integrations.ts) contains no platform or browser state.

Run `pnpm build:core` followed by `pnpm exec vitest run packages/bot/test packages/daemon/test/integrations.test.ts packages/cli/test/bot.test.ts` for a zero-token check. Before rolling out to an enterprise, verify a real direct message, an authorized group mention, isolation across groups, a delayed proactive reply, an attachment, a card click, text fallback, reconnection and rejection of another employee's messages.
