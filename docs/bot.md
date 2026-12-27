# Bot gateway

Connect a DingTalk enterprise robot from **Settings → Bots** or a terminal. The Hub starts and supervises a separate gateway process for each managed connection. You can close the browser or terminal after setup. The Hub and execution node must be available to run tasks.

For a standalone Feishu direct-message bot, see [Run Feishu in the foreground](#run-feishu-in-the-foreground).

## Pair your first chat

Use a running, authenticated Hub with a configured lead agent. Bind the Hub to loopback or a wildcard address so the worker can reach it locally. Use HTTPS for remote administration. After upgrading, restart the Hub to load the new API and worker. In a source checkout, run `pnpm build` and prefix the CLI commands below with `pnpm`.

1. In DingTalk, publish an internal enterprise app with the robot enabled and [Stream mode](https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/) selected. A custom webhook cannot receive messages. Stop any foreground gateway for this application.
2. Open **Settings → Bots → Channels**, choose **Connect bot** under DingTalk, or run `vael bot connect dingtalk`. Enter the app's client ID and secret. The terminal hides the secret. Choose an existing verified grant if you have one. Otherwise the Hub creates a scoped grant when you approve.
3. Wait for the robot to come online. For a group, add it to the group, select the robot in DingTalk's @ picker and send the displayed `/bind` command with its six-digit code. For a direct chat send the same command to the robot. Either can be the first chat. You do not have to copy enterprise, employee or conversation IDs.
4. Check the sender, employee ID, enterprise and chat on the trusted Hub or terminal. Everyone in a group can see the bot's replies and approval prompts. Only the approved owner can issue commands. Reject an unexpected request and use the replacement code.
5. Confirm the execution policy and approve. The default is read-only with no repositories and the Hub's default lead and machine. **Test connection** sends a visible message without starting a task. In a group, mention the bot on every request.

When the Hub accepts a valid request, the bot tries to acknowledge it in the same chat. The receipt includes the remaining review time. The sidebar shows **Connection requests** separately from task decisions and permissions. Open it to review one request or find several under **Channels**, earliest expiry first. Use **Verify identity** to check the IDs. **Review later** leaves the request open with its original deadline.

Each code is single-use. Both codes and requests have their own five-minute lifetime. Resending a valid command can produce one reminder. Messages sent before approval are never queued for later execution. Refreshing the code invalidates the previous request. Pairing requests are transient across Hub restarts. Approved chats, permissions and pauses persist.

The gateway uses only the original temporary DingTalk session for receipts, declines and expiry notices. If that session is unavailable, check **Settings → Bots** or `vael bot status`. Approval takes effect independently of message delivery. The bot sends a ready message once the authorized gateway is online. If delivery is unconfirmed, use **Test delivery** for that chat. The test sends a visible message without starting a task.

### When a connection test passes but a task cannot start

The test checks message delivery without running an agent. Unless the bot has an agent preset, new tasks use the Hub's **Default Lead Provider**. The provider you last used in the browser can differ from this setting.

On a fresh Hub with one machine, the first enabled provider becomes the Hub default once its probe reports it is ready and it is the only candidate. This also sets the lead model for new tasks. **Undo** in **Settings → Providers** clears the automatic choice and prevents another automatic selection. Older Hubs, concurrent installations, multiple machines and explicit choices (including clearing the default) require manual selection. Bot tasks using an automatic default require that provider to remain enabled and ready on the original machine.

Open **Settings → Providers → Defaults**, choose a provider available on the bot's execution machine, select a model and click **Save Defaults**. This changes the Hub default for other new tasks too. To limit the choice to a bot with editable access, select an **Agent preset** under **Bots → Execution access → Edit** instead. Reused grants keep their original policy.

Check **Settings → Bots** or `vael bot status`. After correcting the configuration, mention the robot in the group and send `Reply with OK`. The new task uses the saved settings immediately, without a restart or another pairing.

### Connect with a previous grant

The local CLI verifies the live Hub's PID and port before using a persisted administrator credential. Explicit `--url`, `--token`, `VAEL_URL` and `VAEL_AUTH_TOKEN` take precedence. If authentication fails, check those overrides and `vael daemon status`. Bot management requires bearer authentication even on loopback. A failed authentication check happens before `bot grant` creates a token file.

The Hub recognizes private `*.token` files in `<dataDir>-bots` (normally `~/.vael-bots`) that match active, unused grants on this Hub. It ignores failed attempts and refuses shared credential files. For example, a verified `dingtalk-2.token` for the `dingtalk` grant can be reused with

```sh
vael bot connect dingtalk --reuse dingtalk
```

Use the same Hub origin, application and owner as the original gateway. The existing `<token-file>.sqlite` database retains task routing and queued work. Custom `--database` locations stay with the foreground deployment. Reused grants retain their existing access policy. Cancelling setup keeps that grant. Disconnecting an approved bot revokes its grant, including a reused one.

### Optional QR registration

The Hub offers **Scan QR code** and the interactive `vael bot connect dingtalk --scan` flow only when the Hub process has `VAEL_DINGTALK_REGISTRATION_SOURCE` set to a registration source authorized for your deployment. This experimental flow follows the [DingTalk connector's registration exchange](https://github.com/DingTalk-Real-AI/dingtalk-openclaw-connector/blob/main/src/device-auth.ts). Vael supplies no default source. Without one, use an existing application.

The QR is generated locally. The registration worker holds the device code in memory and stops after success, cancellation or expiry. A successful scan creates a new connection awaiting chat approval. Use the existing-app flow for grant reuse.

## Manage a connection

Send `/bind` without a code from the paired owner's account in another chat. Mention the robot in a group. Approve the request in **Settings → Bots** or `vael bot pair <id>`. The new chat has an independent task selection and approval history. All chats share the bot's execution policy.

| Command                                               | Effect                                                                                                                                                                      |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vael bot status [id]`                                | Show connections, chat IDs, pending requests and diagnostics.                                                                                                               |
| `vael bot pair <id>`                                  | Wait for and review a request interactively.                                                                                                                                |
| `vael bot refresh <id>`                               | Replace the initial pairing code.                                                                                                                                           |
| `vael bot approve <id> <request-id>` or `reject`      | Resolve one specific request. The first approval for a new grant supports `--profile`, `--node`, `--repo` and `--allow-writes`.                                             |
| `vael bot policy <id> --repo backend`                 | Replace the managed policy. Omitted options return to defaults. Use `--reset` for read-only with no repositories. Start a new task after changing machines or repositories. |
| `vael bot check-chat <id> <chat-id>`                  | Check whether the bot is in this group without sending a message.                                                                                                           |
| `vael bot test <id> <chat-id>`                        | Send a short test message to an active chat.                                                                                                                                |
| `vael bot pause-chat <id> <chat-id>` or `resume-chat` | Suspend or restore one chat.                                                                                                                                                |
| `vael bot unbind <id> <chat-id>`                      | Stop serving this chat until it pairs again.                                                                                                                                |
| `vael bot pause <id>` or `resume`                     | Stop or restart this bot while retaining its configuration.                                                                                                                 |
| `vael bot retry <id>` or `credentials <id>`           | Reconnect or replace the application secret.                                                                                                                                |
| `vael bot disconnect <id>`                            | Stop the worker, remove its private credential copy and revoke its approved grant. The DingTalk app and stored task history remain.                                         |

Pausing, unbinding and disconnecting do not cancel running tasks. Paused or unbound chats keep their local queues. Pending commands and replies can resume after reactivation or re-pairing. Use `/withdraw` or `/stop` first when needed. If a group reply is delayed, mention the robot again and check [delivery permissions](#enable-group-mentions).

For automation, supply `VAEL_DINGTALK_CLIENT_ID` and `VAEL_DINGTALK_CLIENT_SECRET` through a secret manager. `vael --json bot connect dingtalk` or `--no-wait` returns the draft. Use `bot status` to inspect the exact request before approving. Protect these outputs because they include short-lived codes and identity information.

## Behavior and replies

Open **Settings → Bots → Channels → Manage → Behavior & replies**. The local preview demonstrates layout, tone, detail and timing with a fixed English example. It does not run the instructions, contact a model or post to a chat.

- **Bot instructions** accept up to 4,000 characters. Set a language, tone and detail level independently. Defaults leave the provider's behavior unchanged. The Hub saves the resulting instructions when a topic starts. Existing topics, follow-ups and resumed decisions keep their original instructions. Use `/new <request>` for a fresh topic after an edit.
- **Group instructions** are under the paired group’s menu. They replace the custom text for that group. Language, tone and detail still apply. Clear the field to inherit the bot instructions again.
- **Execution access** remains independent. Instructions cannot grant access to a machine, repository or tool. The lead receives them through [ACP system prompt append](https://agentclientprotocol.com/protocol/v1/session-setup) when advertised, or as a separate section in each provider request. They are stored on the Hub and sent to the provider. Keep secrets out of them.
- **Reply format** defaults to **Auto**. DingTalk uses [Markdown](https://open.dingtalk.com/document/development/robot-message-type) for formatted answers and plain text for simple messages. Choose **Markdown** or **Plain text** to set a preference. With Auto or Markdown, a complete table or fenced code sample can start a [result card](https://open.dingtalk.com/document/development/json-build-card) even when the answer arrives immediately or streaming is off. Short tables use native cells. Wide or long tables use labeled rows. Short code samples offer local copying. Ordinary messages keep code verbatim and split long answers at block or line boundaries where possible. Commands and approvals keep their literal text.
- **Streaming** defaults to **Automatic**. Fast, simple answers arrive directly. For longer turns the bot can [create a DingTalk AI card](https://open.dingtalk.com/document/development/robot-send-aicard) and [update it in place](https://open.dingtalk.com/document/development/robot-update-aicard). Enable `AICard.Instance.Write` on the DingTalk app and publish the permission change. No card template is required. The optional `--card-template` flag controls direct-message approval buttons separately.
- **Conversation preview** uses a fixed “AI reply” label for new streaming cards, prefixed with the product name in groups. The bot sets both the list preview and the fallback summary when it creates the card. Progress and reply text stay inside the card. Finishing the turn does not post a duplicate message to refresh the list.
- **Show progress** controls status messages and the collapsed **Recent activity** panel. With streaming off it only affects result cards. Turn it off to omit activity and start a streaming card with the first available answer text. The panel shows up to six recent tool categories and their states. A completed command does not certify a build, test or deployment.

For providers that distinguish commentary from answers, the bot streams only text labeled as a final answer. Other providers can stream unmarked assistant text as drafts. Everyone in the chat may see a draft before a tool call. After a tool starts or finishes, the bot replaces the draft with a status or clears it if **Show progress** is off. The next reply updates the same card. Choose **Streaming → Off** to send only completed replies. A card already sent still receives its final update.

Upgrade both the Hub and any remote execution nodes. Older nodes can still deliver completed replies and explicitly labeled answers. The Hub waits for completion before releasing unmarked text from a node that does not report its reply mode. Providers that send the entire answer at once cannot show partial text.

If DingTalk declines the card, the gateway sends an ordinary reply when the turn finishes. The settings panel shows the last known card issue separately from group membership. A permission denial pauses new card attempts for 15 minutes. Other explicit refusals pause them for one minute. An unknown delivery outcome keeps the same card ID so a timeout cannot create a second card.

Use `vael bot status` to find the managed connection and chat IDs. Each command below updates only the specified preferences. The foreground `bot serve` command accepts `--format`, `--streaming` and `--progress`. Only the administrator of a managed connection can set instructions.

```sh
vael bot preferences "$BOT_ID" --instructions-file ./instructions.txt --language zh --tone professional --detail concise
vael bot preferences "$BOT_ID" --format auto --streaming auto --progress on
vael bot preferences "$BOT_ID" --chat-id "$GROUP_CHAT_ID" --instructions-file ./group.txt
vael bot preferences "$BOT_ID" --chat-id "$GROUP_CHAT_ID" --clear-instructions
```

## Foreground gateway

The original `grant`, `serve`, `list` and `revoke` commands support standalone deployments and the local mock channel.

### Try it locally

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

### Run Feishu in the foreground

Use an internal Feishu app with bot capability, permission to [receive direct messages](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) and permission to [send messages as the app](https://open.feishu.cn/document/server-docs/im-v1/message/create). Select the long connection mode, subscribe to `im.message.receive_v1` and publish the changes. Use the app's tenant key and the owner's open ID for that app.

Issue a dedicated grant from the administrator shell.

```sh
pnpm vael bot grant feishu --token-file "$HOME/.vael-bots/feishu.token"
```

In a separate gateway shell, supply `VAEL_FEISHU_APP_SECRET` through your secret manager. Keep the Hub administrator token out of this shell.

```sh
pnpm vael bot serve --channel feishu --token-file "$HOME/.vael-bots/feishu.token" \
  --client-id "$FEISHU_APP_ID" --tenant-key "$FEISHU_TENANT_KEY" --open-id "$FEISHU_OPEN_ID"
```

Keep this process running. The adapter uses the [official Node SDK](https://github.com/larksuite/node-sdk) for outbound WebSocket reception. It accepts text from one owner in direct messages. Group, bot and attachment events are ignored. It sends final replies, uses [native tables](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/table) when they fit, and uses text for commands, decisions and other answers. Use `--format plain` to disable cards. Feishu deduplicates the same send UUID for one hour. A later retry may duplicate the message. Managed pairing and editable replies are currently available on DingTalk only.

### Run DingTalk in the foreground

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

**Delivery permissions.** A group reply first uses the [temporary session webhook](https://open.dingtalk.com/document/dingstart/robot-reply-and-send-messages.md) from an accepted mention. The URL stays in memory for that group and never enters the gateway database or Hub. When the session is missing or expired, including after a restart, the adapter uses the [group send API](https://open.dingtalk.com/document/development/the-robot-sends-a-group-message.md). Both that API and the [direct message API](https://open.dingtalk.com/document/development/chatbots-send-one-on-one-chat-messages-in-batches.md) require `qyapi_robot_sendmsg`. Enable this permission for direct messages and reliable delivery of delayed group results. If DingTalk permanently rejects a reply, read it in **Bot conversations**. A new mention can refresh the session for future replies. The adapter never redirects a group reply to a private chat.

### Direct message cards

**Decision cards.** With AI card access, an owner can select one of up to six short options and press **Confirm** in the original direct chat. The [robot callback](https://open.dingtalk.com/document/development/api-createanddeliveraicard) uses Stream. No template is needed. The gateway checks the owner, card and pending decision before submitting the same command as a numbered answer. The card closes after confirmation, an answer elsewhere or turn completion. Open **Reply by message** to enter a command, or use `/status` if a client cannot display the controls. Group decisions, plain replies, tool permissions and oversized prompts keep command controls.

**Legacy template buttons.** To keep an existing two-button setup, publish a [Stream callback card template](https://opensource.dingtalk.com/developerpedia/docs/explore/tutorials/stream/bot/go/card-callback/) with three string variables `text`, `first` and `second`. Display `text` as the body. Bind the labels of the two callback buttons to `first` and `second`, with action IDs `1` and `2` respectively. Add `--card-template "$TEMPLATE_ID"`. The gateway checks the callback employee, enterprise, card identifier and pending choice. Other choice counts, long prompts and failed card deliveries use text commands.

## Manage channels and conversations

**Settings → Bots → Channels** groups connections by channel. Use **Connect bot** for another app, **Pair chat** for another group or direct chat on an existing connection, or **Manage** to change access. Expand a bot to see its paired chats, including ones without messages.

**Bot conversations** in the sidebar opens the same history as **Settings → Bots → Conversations**. The number counts pending decisions and permission requests, including those in earlier topics. Use **Needs you** to find them. Confirm a decision in the conversation or open the task to review a tool approval. A resumed run can post its answer to the group.

Search by chat, bot or topic. One chat can have several topics. Each topic opens its original task. Switching topics in the browser does not change where chat messages go. History shows requests accepted by the Hub and final generated answers, without delivery receipts, internal tool activity or separate Web prompts. Opening a task gives you the full workspace.

Archiving a task preserves its chat binding for reopening. Permanently deleting a task removes the topic from `/tasks` and discards queued follow-ups. If it was the selected topic, the next message starts a new one. Old topic numbers and quoted replies cannot target the new task.

Managed bot topics stay out of personal task groups, counts and automatic selection. The command palette lists matching chats separately. Unpairing or disconnecting preserves attributed history. On upgrade the Hub links old tasks only where it can verify both the grant and chat identity. Unmatched historical tasks and standalone integrations stay in the regular task list.

### Check a group

**Online** describes the bot’s Stream connection. Each paired group has a separate status. In **Channels**, open the group’s menu and choose **Check membership** to refresh it silently. The CLI equivalent is `vael bot check-chat <id> <chat-id>`. Use `vael bot status` to find both IDs. **Send test message** posts a visible message and requires a separate action.

| Status                | What to do                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Available             | The bot recently received a mention, sent a reply or appeared in the group’s bot list. A membership check alone cannot verify send permissions. |
| Unverified            | Check the time of the last confirmation. The paired owner can mention the bot, or an administrator can check membership again.                  |
| Not in group          | Add the same bot back to the original group. If the group was disbanded, pair the new group.                                                    |
| Waiting for a mention | The bot is listed again. The paired owner can mention it with a new message to continue the existing topic.                                     |
| Delivery issue        | Review the conversation here and check the bot’s permissions. A failed send alone does not prove removal.                                       |
| Paused                | Resume the bot or chat explicitly. A mention cannot override a pause or restore an unpaired chat.                                               |

For DingTalk enterprise apps, the [group bot list](https://open.dingtalk.com/document/development/obtain-the-list-of-robots-in-the-group.md) requires the optional `qyapi_chat_manage` permission. Pairing and normal chat work without it. The gateway checks quiet groups after 30 minutes without new evidence, spacing background checks at least 30 seconds apart. If DingTalk denies access, automatic checks for that group back off for 12 hours. A manual check remains available. Some send failures also trigger a check. The browser reads stored results and never contacts DingTalk.

Detection is best effort. Removal and re-addition between checks can go unnoticed, especially without list access. Silence, denied access and incomplete responses cannot establish removal. On a complete list missing this app’s robot code or a confirmed group disbandment, the gateway retires pending commands, queued replies and approval prompts for just that group. Running tasks continue in the Hub. Check their results and pending approvals in **Bot conversations**. Earlier results stay out of the group even after a restart. A send already accepted by DingTalk cannot be recalled.

The existing pairing and topic selection survive removal. A fresh mention works without another pairing when the app, enterprise, group ID and owner are unchanged. A different group with the same name requires its own pairing.

## Conversation

For a normal request, the bot sends the answer without an admission notification, task number or repeated prompt. Earlier topics can finish in the background. A late answer from a different topic has a short subject. Ask for `/status` or `/tasks` to see task numbers. If the Hub rejects the first request, fix the problem and send a regular message. The gateway does not replay rejected work or return to an older topic.

| Message                | Effect                                                                         |
| ---------------------- | ------------------------------------------------------------------------------ |
| A prompt               | Start the first task or continue the selected one.                             |
| `/new`                 | Clear the current selection. The next prompt starts a new topic.               |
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

- **Control plane.** The Hub owns tasks, runs, approvals and dispatch. Administrator operations use `/api/bots` and `/api/integration-clients`. A scoped bearer authorizes only `/api/integrations/v1/me`, `/commands`, `/events` and `/attachments` under that prefix. Each task is bound to a client and an opaque actor ID. The gateway authenticates the platform sender. Treat it and the integration token as trusted for that installation. The pilot supports one owner per installation.
- **Runtime.** A channel supplies an authenticated address, business message ID and content. The gateway commits deduplication, target selection and queued work before acknowledging delivery. It submits at most one prompt per idle task and lets control messages pass waiting prompts. The Hub binds the submission ID to the original request and durable turn. A repeated submission returns the original admission, including after a restart.
- **Results.** The gateway polls a scoped projection of the durable event log, with a snapshot of live permissions. It commits the cursor and pending deliveries together. Decision resumes and child wakeups retain a turn ID. The Hub revalidates actions, including ones already answered elsewhere.
- **Deletion.** Add `deleted=1` to the events query to receive `deletedTaskIds` for the current grant and cursor range. Clear these bindings and queued messages before saving the cursor. Permanent deletion removes the run history and retains hashed request keys so a retry cannot recreate the task.
- **Live updates.** Editable channels opt into `GET /api/integrations/v1/events?after=<cursor>&live=1`. Add `&watch=` for a `liveRevision` and pass it back in `watch` to wait up to one second for a change on an active lead. The Hub checks access again before returning a fresh page. Only use the last page’s live snapshots. Revisions are transient and independent of the replay cursor. The gateway coalesces updates and falls back to regular polling on older Hubs. Append `&activity=1` to opt into bounded activity on live and completed lead replies. Only fixed categories and states are exposed. Clients without this flag keep the original response shape.
- **Reply selection.** The node reports the reply mode after ACP initialization. Observing an explicit phase also restricts previews to `final_answer` for the rest of that dispatch. A tool start or result begins a new segment. Message revisions retain their original position. Previews, completed replies and conversation history use the same segment and paragraph boundaries. At completion, unmarked text can supply the answer if the final segment has no labeled answer. Raw tool calls, provider errors, thoughts, explicit commentary, unrelated tasks and independent Web runs are excluded.
- **Storage.** New managed bots use private JSON credential files and separate gateway databases in `<dataDir>/bots`. Keep this directory private. The foreground gateway defaults to `<token-file>.sqlite`. Override with `--database <path>`. Keep this private database with its original Hub, grant and channel. It contains contact IDs, task titles, pending prompts, temporary download codes, approval details and unsent replies. Back it up as sensitive data. Losing it loses local routing and pending deliveries.
- **Hub migration.** A Hub bundle includes grants, chat bindings and task history. Bot credentials and gateway databases stay on the source machine. A retired Hub stops its managed workers and rejects new integration commands and uploads. Stop any foreground gateway separately. On the new Hub, restore the matching private bot files from a secure backup before retrying the connection, or disconnect and pair again. Keep only one gateway active for each installation.
- **Delivery.** Transient failures retry with capped exponential delays. Group delivery stops after eight attempts or a permanent rejection. Sent chunks are checkpointed individually. A platform may receive a duplicate when it accepts a message and the gateway loses the acknowledgement. The retry does not start another run. Check the foreground log if Stream credentials or message permissions are invalid.
- **Revocation.** Run `pnpm vael bot revoke engineering` in the administrator shell. The gateway stops on failed authentication. Already running agents may continue. Stop work before revocation if execution also needs to end. Access to an existing task cannot be transferred by reusing its short number.

## Add a channel

Implement [Channel](../packages/bot/src/channel.ts) and expose it in the [CLI](../packages/cli/src/bot.ts). Use a stable installation identity, authenticate incoming events, and acknowledge only after the synchronous accept callback succeeds. Implement the synchronous `allows(address)` check if installation settings can restrict access to previously accepted conversations. Supply a stable receipt ID only when native quotes can refer back to it. Declare button, reply and text-size capabilities and provide a download method for supported attachments. Keep platform credentials, APIs, payload parsing and retries in the adapter. The [shared protocol](../packages/shared/src/integrations.ts) contains no platform or browser state.

The [content parser](../packages/bot/src/content.ts) turns each answer into ordered blocks with text alternatives. The [presentation policy](../packages/bot/src/presentation.ts) chooses between ordinary messages, an existing card and a new result card. Implement `renderReply` for channel-specific formatting. Declare `tables`, `code`, `details` and `editable` on supported channels. Use `presentation(address)` for conversation-specific capabilities such as verified direct decisions. Implement `renderCard` for rich replies and handle `Delivery.card` in `send`. A final-only channel can set `editable: false` and send with a stable platform deduplication ID. Use the turn's `trackId` for the entire reply and `Delivery.id` for each idempotent update. Reject with `CardRejected` only after a definitive refusal. Keep all message layout and platform-specific permission handling inside the adapter.

For groups, expose authorized addresses through `groups()` and optionally implement a silent `checkMembership`. Report confirmed absence only from authoritative evidence. Use `GroupDeliveryError` for classified failures. Honor the delivery guard after asynchronous token refresh, clear temporary sessions in `forgetGroup` and skip session refresh when the accept callback returns `false`.

Run `pnpm build:core` followed by `pnpm exec vitest run packages/bot/test packages/daemon/test/integrations.test.ts packages/daemon/test/bots.test.ts packages/cli/test/bot*.test.ts packages/web/src/lib/bots.test.ts` for a zero-token check. Before rolling out to an enterprise, verify a real direct message, an authorized group mention, isolation across groups, a delayed proactive reply, an attachment, a card click, text fallback, reconnection and rejection of another employee's messages.
