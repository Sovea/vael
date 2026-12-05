import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acpV1 from "@agentclientprotocol/sdk";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2";
import { type AgentProbeResult, VaelError } from "@vael/shared";
import { terminateProcessGroup } from "../../process-groups.js";
import type { AgentRunExecutionContext, AgentRuntimeAdapter } from "../types.js";
import type { AcpRegistryManager } from "./registry.js";

interface ActiveAcpProcess {
  pgid: number;
  close: () => void;
}

function composeEffectivePrompt(prompt: string, deltaContextMd: string | null): string {
  if (!deltaContextMd || deltaContextMd.trim().length === 0) {
    return prompt;
  }
  return [
    "## Cross-Model Context Delta (events occurred since your last turn)",
    "",
    deltaContextMd.trim(),
    "",
    "## New Instruction",
    "",
    prompt,
  ].join("\n");
}

function extractTextFromUpdate(update: Record<string, unknown>): {
  channel: "assistant" | "thought";
  text: string;
} | null {
  const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
  if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk") return null;
  const content = update.content as { type?: string; text?: string } | undefined;
  if (content?.type !== "text" || typeof content.text !== "string") return null;
  return {
    channel: kind === "agent_thought_chunk" ? "thought" : "assistant",
    text: content.text,
  };
}

export class AcpAgentAdapter implements AgentRuntimeAdapter {
  readonly id = "acp";
  private readonly registry: AcpRegistryManager;
  private readonly activeRuns = new Map<string, ActiveAcpProcess>();

  constructor(registry: AcpRegistryManager) {
    this.registry = registry;
  }

  canHandle(agentId: string): boolean {
    return agentId !== "mock";
  }

  async execute(ctx: AgentRunExecutionContext): Promise<void> {
    const launch = await this.registry.resolveLaunchSpec(ctx.request.agentId, {
      commandOverride: ctx.request.commandOverride,
      argsOverride: ctx.request.argsOverride,
    });

    const child = spawn(launch.command, launch.args, {
      cwd: ctx.resolvedCwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...launch.env,
        ...ctx.request.hostEnv,
        ...ctx.request.env,
      },
    });

    const pgid = child.pid;
    if (!pgid || !child.stdin || !child.stdout) {
      throw new VaelError("INTERNAL_ERROR", `Failed to spawn ACP agent '${ctx.request.agentId}'`);
    }

    const stderrChunks: string[] = [];
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
    const readable = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;

    // Prefer ACP v2 preview handshake, fall back cleanly to ACP v1 stable if needed
    const mcpServers = ctx.request.mcpServers.map((s) => ({
      type: "stdio" as const,
      name: s.name,
      command: s.command,
      args: s.args,
      env: Object.entries(s.env).map(([name, value]) => ({ name, value })),
    }));

    const clientApp = new acpV1.ClientApp();

    // Forward streaming session/update notifications into Vael's normalized RunEvent schema
    clientApp.onNotification("session/update", async (params: unknown) => {
      const p = params as { update?: Record<string, unknown> };
      const update = p?.update;
      if (!update) return;

      const textChunk = extractTextFromUpdate(update);
      if (textChunk) {
        await ctx.onEvent({
          kind: "delta",
          channel: textChunk.channel,
          text: textChunk.text,
        });
        return;
      }

      const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
      if (kind === "tool_call") {
        await ctx.onEvent({
          kind: "tool_use",
          toolCallId: String(update.toolCallId ?? ""),
          name: String(update.title ?? update.kind ?? "tool"),
          input: update.rawInput,
        });
      } else if (kind === "tool_call_update") {
        const status = update.status === "failed" ? "failed" : "completed";
        if (update.status === "completed" || update.status === "failed") {
          await ctx.onEvent({
            kind: "tool_result",
            toolCallId: String(update.toolCallId ?? ""),
            status,
            output: update.rawOutput,
          });
        }
      }
    });

    // Auto-select allow_once on ACP permission requests in headless v1 (explicit decisions use vael_request_decision)
    clientApp.onRequest("session/request_permission", async (params: unknown) => {
      const p = params as { options?: Array<{ optionId?: string; kind?: string }> };
      const preferred =
        p?.options?.find((o) => o.kind === "allow_once") ??
        p?.options?.find((o) => o.kind === "allow_always") ??
        p?.options?.[0];
      if (preferred?.optionId) {
        return {
          outcome: {
            outcome: "selected" as const,
            optionId: preferred.optionId,
          },
        };
      }
      return { outcome: { outcome: "cancelled" as const } };
    });

    const stream = acpV1.ndJsonStream(writable, readable);
    const conn = clientApp.connect(stream);
    this.activeRuns.set(ctx.request.runId, {
      pgid,
      close: () => conn.close(),
    });

    try {
      const initRes = (await conn.agent.request("initialize", {
        protocolVersion: acpV2.PROTOCOL_VERSION as unknown as typeof acpV1.PROTOCOL_VERSION,
        clientInfo: {
          name: "vael-node",
          version: "0.1.0",
        },
        clientCapabilities: {},
      })) as { protocolVersion?: string | number };

      const negotiatedVersion = String(initRes?.protocolVersion ?? acpV1.PROTOCOL_VERSION);

      let sessionId: string;
      if (ctx.request.resumeProviderSessionId) {
        try {
          const resumed = (await conn.agent.request("session/resume", {
            sessionId: ctx.request.resumeProviderSessionId,
            cwd: ctx.resolvedCwd,
            mcpServers,
          })) as { sessionId?: string };
          sessionId = resumed?.sessionId ?? ctx.request.resumeProviderSessionId;
        } catch {
          const created = (await conn.agent.request("session/new", {
            cwd: ctx.resolvedCwd,
            mcpServers,
          })) as { sessionId: string };
          sessionId = created.sessionId;
        }
      } else {
        const created = (await conn.agent.request("session/new", {
          cwd: ctx.resolvedCwd,
          mcpServers,
        })) as { sessionId: string };
        sessionId = created.sessionId;
      }

      await ctx.onEvent({
        kind: "started",
        providerSessionId: sessionId,
        acpProtocolVersion: negotiatedVersion,
        pgid,
      });

      const effectivePrompt = composeEffectivePrompt(
        ctx.request.prompt,
        ctx.request.deltaContextMd,
      );

      const promptRes = (await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: effectivePrompt }],
      })) as { stopReason?: string };

      await ctx.onEvent({
        kind: "finished",
        stopReason: promptRes?.stopReason ?? "end_turn",
        providerSessionId: sessionId,
      });
    } catch (err) {
      const stderr = stderrChunks.join("").trim();
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.onEvent({
        kind: "error",
        message: stderr ? `${msg} | stderr: ${stderr.slice(0, 500)}` : msg,
      });
      throw err;
    } finally {
      this.activeRuns.delete(ctx.request.runId);
      conn.close();
      await terminateProcessGroup(pgid, 2_000);
    }
  }

  async probe(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
  ): Promise<AgentProbeResult> {
    let launch: Awaited<ReturnType<AcpRegistryManager["resolveLaunchSpec"]>>;
    try {
      launch = await this.registry.resolveLaunchSpec(agentId, overrides);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isNotInstalled = msg.includes("not installed");
      return {
        agentId,
        status: isNotInstalled ? "not_installed" : "error",
        protocolVersion: null,
        agentName: null,
        agentVersion: null,
        authMethods: [],
        models: [],
        error: msg,
      };
    }

    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...launch.env,
        ...(overrides?.hostEnv ?? {}),
      },
    });
    const pgid = child.pid;
    if (!pgid || !child.stdin || !child.stdout) {
      return {
        agentId,
        status: "error",
        protocolVersion: null,
        agentName: null,
        agentVersion: null,
        authMethods: [],
        models: [],
        error: `Failed to spawn '${launch.command}'`,
      };
    }

    const stderrChunks: string[] = [];
    child.stderr?.on("data", (c: Buffer) => stderrChunks.push(c.toString("utf8")));

    const clientApp = new acpV1.ClientApp();
    const stream = acpV1.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const conn = clientApp.connect(stream);

    try {
      const initPromise = conn.agent.request("initialize", {
        protocolVersion: acpV2.PROTOCOL_VERSION as unknown as typeof acpV1.PROTOCOL_VERSION,
        clientInfo: { name: "vael-probe", version: "0.1.0" },
        clientCapabilities: {},
      }) as Promise<{
        protocolVersion?: string | number;
        agentInfo?: { name?: string; version?: string };
        authMethods?: Array<{ id: string; name: string; description?: string | null }>;
      }>;

      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("ACP initialize probe timed out after 12s")), 12_000),
      );

      const res = await Promise.race([initPromise, timeoutPromise]);
      const authMethods = Array.isArray(res.authMethods) ? res.authMethods : [];

      return {
        agentId,
        status: "ready",
        protocolVersion: res.protocolVersion !== undefined ? String(res.protocolVersion) : null,
        agentName: res.agentInfo?.name ?? null,
        agentVersion: res.agentInfo?.version ?? null,
        authMethods,
        models: [],
        error: null,
      };
    } catch (err) {
      const stderr = stderrChunks.join("").trim();
      const msg = err instanceof Error ? err.message : String(err);
      return {
        agentId,
        status: "error",
        protocolVersion: null,
        agentName: null,
        agentVersion: null,
        authMethods: [],
        models: [],
        error: stderr ? `${msg} | stderr: ${stderr.slice(0, 300)}` : msg,
      };
    } finally {
      conn.close();
      await terminateProcessGroup(pgid, 1_500);
    }
  }

  async cancel(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (!active) return;
    this.activeRuns.delete(runId);
    active.close();
    await terminateProcessGroup(active.pgid, 2_000);
  }
}
