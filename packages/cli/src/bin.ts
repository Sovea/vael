#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import {
  isPidAlive,
  readDaemonPidFile,
  removeDaemonPidFile,
  resolveDaemonAuthToken,
  VaelControlPlane,
  VaelServer,
  writeDaemonPidFile,
} from "@vael/daemon";
import { VaelNodeWsClient } from "@vael/node";
import type {
  AgentCatalogEntry,
  DecisionRecord,
  NodeRecord,
  RepoWithLocations,
  RunRecord,
  TaskDetail,
  TaskRepoRecord,
} from "@vael/shared";
import { slugify } from "@vael/shared";
import { Command } from "commander";
import { VaelHttpClient } from "./client.js";

function createProgram(): Command {
  const program = new Command();
  program
    .name("vael")
    .description("Vael — Task-Centric Multi-Agent & Multi-Device Orchestrator CLI")
    .version("0.1.0")
    .option("--url <url>", "vaeld HTTP URL", process.env.VAEL_URL ?? "http://127.0.0.1:7420")
    .option("--token <token>", "Auth bearer token", process.env.VAEL_AUTH_TOKEN)
    .option("--json", "Output raw JSON", false);

  const getClient = () => {
    const opts = program.opts<{ url: string; token?: string }>();
    return new VaelHttpClient({ baseUrl: opts.url, authToken: opts.token });
  };

  const printOutput = (data: unknown, humanFormatter: () => void) => {
    const opts = program.opts<{ json: boolean }>();
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      humanFormatter();
    }
  };

  // --- daemon ---
  const daemonCmd = program.command("daemon").description("Manage the local vaeld control plane");
  daemonCmd
    .command("start")
    .description("Start vaeld in the foreground")
    .option("--host <host>", "Bind host", process.env.VAEL_HOST ?? "127.0.0.1")
    .option("--port <port>", "Bind port", process.env.VAEL_PORT ?? "7420")
    .option(
      "--data-dir <dir>",
      "Data directory",
      process.env.VAEL_DATA_DIR ?? path.join(os.homedir(), ".vael"),
    )
    .option(
      "--allow-insecure-no-auth",
      "Allow unauthenticated binding on non-loopback hosts",
      false,
    )
    .action(
      async (opts: {
        host: string;
        port: string;
        dataDir: string;
        allowInsecureNoAuth: boolean;
      }) => {
        const globalOpts = program.opts<{ token?: string }>();
        const auth = await resolveDaemonAuthToken({
          host: opts.host,
          dataDir: opts.dataDir,
          explicitToken: globalOpts.token,
          allowInsecureNoAuth: opts.allowInsecureNoAuth,
        });
        const cp = new VaelControlPlane({ dataDir: opts.dataDir });
        const server = new VaelServer(cp, {
          host: opts.host,
          port: Number(opts.port),
          authToken: auth.token,
        });
        const bound = await server.start();
        await writeDaemonPidFile(opts.dataDir, {
          pid: process.pid,
          host: bound.host,
          port: bound.port,
          url: bound.url,
          startedAt: Date.now(),
        });
        console.log(`vaeld listening on ${bound.url} (ws: ${bound.wsUrl})`);
        console.log(`dataDir: ${opts.dataDir}`);
        if (auth.source === "generated" || auth.source === "persisted") {
          console.log(`Auth token (${auth.source}, required for non-loopback bind): ${auth.token}`);
          if (auth.tokenFilePath) {
            console.log(`Token file: ${auth.tokenFilePath}`);
          }
        }

        const shutdown = async () => {
          await removeDaemonPidFile(opts.dataDir, process.pid);
          await server.stop();
          process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
      },
    );

  daemonCmd
    .command("status")
    .description("Check local vaeld daemon status")
    .option(
      "--data-dir <dir>",
      "Data directory",
      process.env.VAEL_DATA_DIR ?? path.join(os.homedir(), ".vael"),
    )
    .action(async (opts: { dataDir: string }) => {
      const info = await readDaemonPidFile(opts.dataDir);
      const running = info ? isPidAlive(info.pid) : false;
      printOutput({ running, info }, () => {
        if (running && info) {
          console.log(`vaeld is running (pid=${info.pid}, url=${info.url})`);
        } else {
          console.log("vaeld is not running.");
        }
      });
    });

  daemonCmd
    .command("stop")
    .description("Stop the local vaeld daemon tracked in vaeld.pid")
    .option(
      "--data-dir <dir>",
      "Data directory",
      process.env.VAEL_DATA_DIR ?? path.join(os.homedir(), ".vael"),
    )
    .action(async (opts: { dataDir: string }) => {
      const info = await readDaemonPidFile(opts.dataDir);
      if (!info || !isPidAlive(info.pid)) {
        await removeDaemonPidFile(opts.dataDir);
        console.log("vaeld is not running.");
        return;
      }
      process.kill(info.pid, "SIGTERM");
      console.log(`Sent SIGTERM to vaeld (pid=${info.pid}).`);
    });

  // --- health ---
  program
    .command("health")
    .description("Check vaeld health")
    .action(async () => {
      const res = await getClient().request<{
        ok: boolean;
        protocolVersion: number;
        nodes: number;
      }>("GET", "/health");
      printOutput(res, () => {
        console.log(`ok=${res.ok} protocol=v${res.protocolVersion} nodes=${res.nodes}`);
      });
    });

  // --- new (Quick repo-less task delegate + auto-start Lead Agent) ---
  program
    .command("new <title>")
    .description("Delegate a new repo-less task and launch the Lead Agent")
    .option("--spec <md>", "Task specification markdown", "")
    .option("--agent <agentId>", "Lead ACP agent ID (defaults to configured hub lead agent)")
    .option("--model <model>", "Lead model name", "default")
    .option("--cwd-scope <scope>", "Initial cwd scope ('.' or 'repos/<slug>')", ".")
    .action(
      async (
        title: string,
        opts: { spec: string; agent?: string; model: string; cwdScope: string },
      ) => {
        const res = await getClient().request<{ task: TaskDetail }>("POST", "/api/tasks", {
          title,
          specMd: opts.spec,
          ...(opts.agent ? { defaultAgentId: opts.agent } : {}),
          defaultModel: opts.model,
          cwdScope: opts.cwdScope,
          autoStart: true,
        });
        printOutput(res, () => {
          console.log(
            `Delegated ${res.task.id} [${res.task.status}] lead=${res.task.defaultAgentId ?? "default"}/${opts.model} — ${res.task.title}`,
          );
        });
      },
    );

  // --- inbox (Attention-First view) ---
  program
    .command("inbox")
    .description("Show the Attention-First Decision & Review Inbox")
    .action(async () => {
      const res = await getClient().request<{
        inbox: {
          needsDecision: TaskDetail[];
          readyForReview: TaskDetail[];
          failed: TaskDetail[];
          active: TaskDetail[];
          idle: TaskDetail[];
        };
      }>("GET", "/api/inbox");
      printOutput(res, () => {
        const { inbox } = res;
        const printSection = (label: string, list: TaskDetail[]) => {
          console.log(`${label} (${list.length})`);
          for (const t of list) {
            const pendingDecs = t.decisions.filter((d) => d.status === "pending");
            const decSuffix =
              pendingDecs.length > 0
                ? `  -> pending decisions: ${pendingDecs.map((d) => `${d.id}("${d.title}")`).join(", ")}`
                : "";
            console.log(`  ${t.id}  ${t.title}${decSuffix}`);
          }
        };
        printSection("NEEDS DECISION", inbox.needsDecision);
        printSection("READY FOR REVIEW", inbox.readyForReview);
        printSection("FAILED", inbox.failed);
        printSection("ACTIVE", inbox.active);
      });
    });

  // --- decide ---
  program
    .command("decide <decisionId>")
    .description("Answer a pending Decision Card and resume the suspended agent session")
    .option("--option <optionId>", "Selected option ID")
    .option("--answer <text>", "Freeform answer or guidance")
    .action(async (decisionId: string, opts: { option?: string; answer?: string }) => {
      const res = await getClient().request<{
        decision: DecisionRecord;
        resumedRun: RunRecord | null;
      }>("POST", `/api/decisions/${encodeURIComponent(decisionId)}/respond`, {
        selectedOption: opts.option,
        answerText: opts.answer,
      });
      printOutput(res, () => {
        console.log(
          `Answered ${res.decision.id} -> resumed run: ${res.resumedRun?.id ?? "none"} (${res.resumedRun?.status ?? "-"})`,
        );
      });
    });

  // --- agent ---
  const agentCmd = program.command("agent").description("Inspect available ACP Registry agents");
  agentCmd
    .command("list")
    .description("List builtin & ACP Registry coding agents")
    .option("--refresh", "Force refresh from official ACP Registry CDN", false)
    .action(async (opts: { refresh: boolean }) => {
      const qs = opts.refresh ? "?refresh=true" : "";
      const res = await getClient().request<{ agents: AgentCatalogEntry[] }>(
        "GET",
        `/api/agents${qs}`,
      );
      printOutput(res, () => {
        console.log(`Available agents (${res.agents.length}):`);
        for (const a of res.agents) {
          console.log(
            `  ${a.id.padEnd(22)} v${a.version.padEnd(10)} [${a.source}] (${a.distributionKinds.join(",")}) — ${a.name}`,
          );
        }
      });
    });

  // --- node ---
  const nodeCmd = program.command("node").description("Inspect and join execution nodes");
  nodeCmd
    .command("list")
    .description("List registered execution nodes")
    .action(async () => {
      const res = await getClient().request<{ nodes: NodeRecord[] }>("GET", "/api/nodes");
      printOutput(res, () => {
        for (const n of res.nodes) {
          console.log(
            `${n.id}  ${n.name}  [${n.status}]  ${n.os}/${n.arch}  transport=${n.transport}  tags=${n.tags.join(",")}`,
          );
        }
      });
    });

  nodeCmd
    .command("join <hubUrl>")
    .description("Join this machine as an outbound WebSocket execution node (NAT-friendly)")
    .option("--id <nodeId>", "Stable node ID (default derived from hostname)")
    .option("--name <name>", "Human-readable node alias", os.hostname())
    .option("--tags <csv>", "Comma-separated capability tags", `${process.platform},remote`)
    .option("--ssh-host <host>", "Optional SSH host alias for remote IDE open")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      process.env.VAEL_NODE_DATA_DIR ?? path.join(os.homedir(), ".vael-node"),
    )
    .action(
      async (
        hubUrl: string,
        opts: { id?: string; name: string; tags: string; sshHost?: string; dataDir: string },
      ) => {
        const globalOpts = program.opts<{ token?: string }>();
        const wsBase = hubUrl
          .replace(/^http:\/\//i, "ws://")
          .replace(/^https:\/\//i, "wss://")
          .replace(/\/+$/, "");
        const hubWsUrl = wsBase.endsWith("/ws/node") ? wsBase : `${wsBase}/ws/node`;
        const nodeId = opts.id ?? `node_${slugify(opts.name)}`;
        const tags = opts.tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);

        const client = new VaelNodeWsClient({
          nodeId,
          name: opts.name,
          dataDir: opts.dataDir,
          sshHost: opts.sshHost ?? null,
          tags,
          hubWsUrl,
          authToken: globalOpts.token,
        });

        await client.connect();
        console.log(
          `Joined vaeld hub at ${hubWsUrl} as ${nodeId} (${opts.name}) [tags: ${tags.join(",")}]`,
        );

        const shutdown = async () => {
          await client.disconnect();
          process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
      },
    );

  // --- repo ---
  const repoCmd = program.command("repo").description("Manage local & remote repository registry");

  repoCmd
    .command("add")
    .description("Register a local directory (Git repo or plain folder) or remote URL")
    .option("--path <dir>", "Local directory path")
    .option("--remote <url>", "Git remote URL")
    .option("--slug <slug>", "Custom slug")
    .option("--branch <branch>", "Default branch override")
    .option("--env-copy <files...>", "Untracked env files to copy into worktrees")
    .action(
      async (opts: {
        path?: string;
        remote?: string;
        slug?: string;
        branch?: string;
        envCopy?: string[];
      }) => {
        const res = await getClient().request<{ repo: RepoWithLocations }>("POST", "/api/repos", {
          localPath: opts.path ? path.resolve(opts.path) : undefined,
          remoteUrl: opts.remote,
          slug: opts.slug,
          defaultBranch: opts.branch,
          envCopyPatterns: opts.envCopy,
        });
        printOutput(res, () => {
          console.log(`Registered ${res.repo.slug} (${res.repo.id})`);
        });
      },
    );

  repoCmd
    .command("clone <url>")
    .description("Clone a Git repository into a local folder and register it")
    .option("--into <dir>", "Parent directory to clone into", process.cwd())
    .option("--name <folder>", "Target folder name override")
    .option("--slug <slug>", "Custom slug")
    .action(async (url: string, opts: { into: string; name?: string; slug?: string }) => {
      const res = await getClient().request<{ repo: RepoWithLocations }>(
        "POST",
        "/api/repos/clone",
        {
          remoteUrl: url,
          parentDir: path.resolve(opts.into),
          folderName: opts.name,
          slug: opts.slug,
        },
      );
      printOutput(res, () => {
        console.log(`Cloned and registered ${res.repo.slug} (${res.repo.id})`);
      });
    });

  repoCmd
    .command("create <name>")
    .description("Create a new local folder (with optional Git init) and register it")
    .option("--into <dir>", "Parent directory to create the folder in", process.cwd())
    .option("--no-git", "Create a plain directory without initializing Git")
    .option("--slug <slug>", "Custom slug")
    .action(async (name: string, opts: { into: string; git: boolean; slug?: string }) => {
      const res = await getClient().request<{ repo: RepoWithLocations }>(
        "POST",
        "/api/repos/create",
        {
          parentDir: path.resolve(opts.into),
          name,
          initGit: opts.git,
          slug: opts.slug,
        },
      );
      printOutput(res, () => {
        console.log(`Created and registered ${res.repo.slug} (${res.repo.id})`);
      });
    });

  repoCmd
    .command("list")
    .description("List registered repositories")
    .option("-q, --query <q>", "Filter query")
    .action(async (opts: { query?: string }) => {
      const qs = opts.query ? `?q=${encodeURIComponent(opts.query)}` : "";
      const res = await getClient().request<{ repos: RepoWithLocations[] }>(
        "GET",
        `/api/repos${qs}`,
      );
      printOutput(res, () => {
        if (res.repos.length === 0) {
          console.log(
            "No repositories registered. Run `vael repo add --path <dir>` or `vael repo clone <url>`.",
          );
          return;
        }
        for (const r of res.repos) {
          const locs = r.locations
            .map((l) => `${l.nodeId}:${l.sourceMode}(${l.localPath ?? l.barePath ?? "remote"})`)
            .join(", ");
          const vcsLabel = r.vcsKind === "none" ? "no-git" : r.defaultBranch;
          console.log(`${r.slug}  (${vcsLabel})  ${locs}`);
        }
      });
    });

  // --- task ---
  const taskCmd = program.command("task").description("Manage Task-First containers and mounts");
  taskCmd
    .command("create <title>")
    .description("Create a repo-less Task container")
    .option("--spec <md>", "Task specification markdown", "")
    .action(async (title: string, opts: { spec: string }) => {
      const res = await getClient().request<{ task: TaskDetail }>("POST", "/api/tasks", {
        title,
        specMd: opts.spec,
      });
      printOutput(res, () => {
        const slot = res.task.portLeases[0];
        const portInfo = slot ? `ports=${slot.portBase}-${slot.portEnd} (slot ${slot.slotId})` : "";
        console.log(`Created ${res.task.id}  [${res.task.status}]  ${portInfo}`);
      });
    });

  taskCmd
    .command("list")
    .description("List tasks")
    .option("--status <status>", "Filter by task status")
    .action(async (opts: { status?: string }) => {
      const qs = opts.status ? `?status=${encodeURIComponent(opts.status)}` : "";
      const res = await getClient().request<{ tasks: TaskDetail[] }>("GET", `/api/tasks${qs}`);
      printOutput(res, () => {
        if (res.tasks.length === 0) {
          console.log("No tasks found.");
          return;
        }
        for (const t of res.tasks) {
          const mounted = t.mounts
            .filter((m) => m.status === "mounted")
            .map((m) => m.mountSlug)
            .join(",");
          const slot = t.portLeases[0];
          const ports = slot ? `${slot.portBase}-${slot.portEnd}` : "-";
          console.log(`${t.id}  [${t.status}]  ports=${ports}  repos=[${mounted}]  ${t.title}`);
        }
      });
    });

  taskCmd
    .command("show <taskId>")
    .description("Show task details")
    .action(async (taskId: string) => {
      const res = await getClient().request<{ task: TaskDetail }>("GET", `/api/tasks/${taskId}`);
      printOutput(res, () => {
        const t = res.task;
        console.log(`${t.id} — ${t.title} [${t.status}]`);
        for (const l of t.portLeases) {
          console.log(`  Port Lease (${l.nodeId}): slot=${l.slotId} (${l.portBase}-${l.portEnd})`);
        }
        for (const m of t.mounts) {
          console.log(
            `  Mount (${m.status}): ${m.mountSlug} -> ${m.worktreePath} [${m.branchName} @ ${m.baseRef}]`,
          );
        }
        for (const r of t.runs) {
          console.log(
            `  Run ${r.id} (${r.alias}/${r.role}) [${r.status}] ${r.agentId}/${r.model} cwd=${r.cwdScope}`,
          );
        }
        for (const d of t.decisions) {
          console.log(`  Decision ${d.id} [${d.status}]: ${d.title}`);
        }
        for (const a of t.artifacts) {
          console.log(`  Artifact ${a.id} [${a.kind}/${a.status ?? "-"}]: ${a.title}`);
        }
      });
    });

  taskCmd
    .command("mount <taskId> <repoRef>")
    .description("Dynamically mount a repo worktree into a task workspace")
    .option("--base <ref>", "Base git ref")
    .option("--slug <slug>", "Custom mount folder slug")
    .option("--fetch", "Fetch origin before mounting", false)
    .action(
      async (
        taskId: string,
        repoRef: string,
        opts: { base?: string; slug?: string; fetch: boolean },
      ) => {
        const res = await getClient().request<{
          mount: TaskRepoRecord;
          discoveredInstructions: string[];
          discoveredSkills: Array<{ namespacedName: string }>;
        }>("POST", `/api/tasks/${taskId}/mounts`, {
          repoRef,
          baseRef: opts.base,
          mountSlug: opts.slug,
          fetchRemote: opts.fetch,
        });
        printOutput(res, () => {
          console.log(
            `Mounted ${res.mount.mountSlug} -> ${res.mount.worktreePath} (branch: ${res.mount.branchName})`,
          );
          if (res.discoveredInstructions.length > 0) {
            console.log(`  Instructions: ${res.discoveredInstructions.join(", ")}`);
          }
          if (res.discoveredSkills.length > 0) {
            console.log(
              `  Skills: ${res.discoveredSkills.map((s) => s.namespacedName).join(", ")}`,
            );
          }
        });
      },
    );

  taskCmd
    .command("unmount <taskId> <mountSlug>")
    .description("Unmount a single repo worktree from a task")
    .option("--delete-branch", "Also delete the worktree branch", false)
    .action(async (taskId: string, mountSlug: string, opts: { deleteBranch: boolean }) => {
      const qs = opts.deleteBranch ? "?deleteBranch=true" : "";
      const res = await getClient().request<{ ok: boolean }>(
        "DELETE",
        `/api/tasks/${taskId}/mounts/${encodeURIComponent(mountSlug)}${qs}`,
      );
      printOutput(res, () => {
        console.log(`Unmounted ${mountSlug} from ${taskId}`);
      });
    });

  taskCmd
    .command("complete <taskId>")
    .description("Mark task completed and trigger burn-after-use GC")
    .option("--reason <text>", "Completion note")
    .action(async (taskId: string, opts: { reason?: string }) => {
      const res = await getClient().request<{ task: TaskDetail }>(
        "POST",
        `/api/tasks/${taskId}/close`,
        { mode: "completed", reason: opts.reason, deleteBranches: false },
      );
      printOutput(res, () => {
        console.log(`Completed ${res.task.id} (workspace cleaned, artifacts preserved).`);
      });
    });

  taskCmd
    .command("kill <taskId>")
    .description("Kill task and trigger burn-after-use GC")
    .option("--reason <text>", "Kill reason")
    .option("--keep-branches", "Keep temporary vael/* git branches", false)
    .action(async (taskId: string, opts: { reason?: string; keepBranches: boolean }) => {
      const res = await getClient().request<{ task: TaskDetail }>(
        "POST",
        `/api/tasks/${taskId}/close`,
        { mode: "killed", reason: opts.reason, deleteBranches: !opts.keepBranches },
      );
      printOutput(res, () => {
        console.log(`Killed ${res.task.id} (processes terminated, worktrees & slots released).`);
      });
    });

  // --- run ---
  const runCmd = program.command("run").description("Inspect and start agent runs within a task");
  runCmd
    .command("start <taskId> <prompt>")
    .description("Start a new agent run inside a task (supports mixing agents/models & cwdScope)")
    .option("--agent <agentId>", "ACP agent ID (defaults to task or hub lead agent)")
    .option("--model <model>", "Model name", "default")
    .option("--alias <alias>", "Logical role handle", "worker")
    .option("--role <role>", "Role: lead|worker|reviewer|researcher", "worker")
    .option("--cwd-scope <scope>", "'.' or 'repos/<slug>'", ".")
    .action(
      async (
        taskId: string,
        prompt: string,
        opts: { agent?: string; model: string; alias: string; role: string; cwdScope: string },
      ) => {
        const res = await getClient().request<{ run: RunRecord }>(
          "POST",
          `/api/tasks/${encodeURIComponent(taskId)}/runs`,
          {
            prompt,
            ...(opts.agent ? { agentId: opts.agent } : {}),
            model: opts.model,
            alias: opts.alias,
            role: opts.role,
            cwdScope: opts.cwdScope,
          },
        );
        printOutput(res, () => {
          console.log(
            `Started run ${res.run.id} (${res.run.alias}) ${res.run.agentId}/${res.run.model} cwd=${res.run.cwdScope}`,
          );
        });
      },
    );

  runCmd
    .command("list <taskId>")
    .description("List runs for a task")
    .action(async (taskId: string) => {
      const res = await getClient().request<{ runs: RunRecord[] }>(
        "GET",
        `/api/tasks/${encodeURIComponent(taskId)}/runs`,
      );
      printOutput(res, () => {
        for (const r of res.runs) {
          console.log(
            `${r.id}  [${r.status}]  ${r.alias}/${r.role}  ${r.agentId}/${r.model}  cwd=${r.cwdScope}`,
          );
        }
      });
    });

  // --- reconcile ---
  program
    .command("reconcile")
    .description("Run crash-recovery reconciliation on the local node")
    .action(async () => {
      const res = await getClient().request<{ result: Record<string, unknown> }>(
        "POST",
        "/api/reconcile",
      );
      printOutput(res, () => {
        console.log("Reconciliation complete:", JSON.stringify(res.result));
      });
    });

  return program;
}

async function main() {
  const program = createProgram();
  await program.parseAsync(process.argv);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
