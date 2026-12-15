import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acpV1 from "@agentclientprotocol/sdk";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2";
import {
  type AgentAuthEnvVar,
  type AgentAuthMethod,
  type AgentConfigOption,
  type AgentConfigOptionChoice,
  type AgentProbeResult,
  type AgentSlashCommand,
  type AuthElicitationField,
  type AuthLoopbackTarget,
  type AuthSessionState,
  createPrefixedId,
  type PendingPermissionRequest,
  type RelayAuthCallbackResult,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
  VaelError,
} from "@vael/shared";
import { formatAttachedFilesPromptBlock } from "../../attachments.js";
import { terminateProcessGroup } from "../../process-groups.js";
import type { AgentRunExecutionContext, AgentRuntimeAdapter } from "../types.js";
import type { AcpRegistryManager } from "./registry.js";

const NESTED_HARNESS_ENV_KEYS = new Set([
  "CLAUDECODE",
  "CODEX_THREAD_ID",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_AGENTAPI_EXE",
  "ANTIGRAVITY_APP_DATA_DIR",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_LS_VERSION",
  "ANTIGRAVITY_SOURCE_METADATA",
  "ANTIGRAVITY_TRAJECTORY_ID",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "T3_ACP_MCP_ENDPOINT",
  "T3_ACP_MCP_AUTHORIZATION",
  "T3_ACP_MCP_NODE",
  "T3CODE_THREAD_ID",
]);

function isHarnessRedirectedGeminiHome(env: NodeJS.ProcessEnv): boolean {
  const geminiHome = env.GEMINI_HOME;
  if (!geminiHome) return false;
  const resolvedGemini = path.resolve(geminiHome);
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR;
  if (appDataDir && path.dirname(path.resolve(appDataDir)) === resolvedGemini) {
    return true;
  }
  const t3Home = env.T3CODE_HOME;
  if (t3Home) {
    const resolvedT3 = path.resolve(t3Home);
    if (resolvedGemini === resolvedT3 || resolvedGemini.startsWith(`${resolvedT3}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Strip nested parent-harness session/isolation variables (such as Claude Code, Codex,
 * Antigravity, or T3 Code host session bindings) without stripping genuine user-configured
 * provider settings (e.g. CLAUDE_CODE_USE_BEDROCK or a user's own GEMINI_HOME).
 */
export function buildAcpChildEnv(
  ...overrides: Array<Record<string, string> | undefined>
): Record<string, string> {
  const stripHarnessGeminiHome = isHarnessRedirectedGeminiHome(process.env);
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (NESTED_HARNESS_ENV_KEYS.has(key)) continue;
    if (key === "GEMINI_HOME" && stripHarnessGeminiHome) continue;
    clean[key] = value;
  }
  for (const layer of overrides) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      clean[key] = value;
    }
  }
  return clean;
}

function getJsonRpcErrorCode(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof rec.code === "number") return rec.code;
  if (typeof rec.cause?.code === "number") return rec.cause.code;
  return null;
}

function isJsonRpcMethodNotFound(err: unknown): boolean {
  const code = getJsonRpcErrorCode(err);
  if (code === -32601) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("-32601") || /\bmethod not found\b/i.test(msg);
}

function isJsonRpcInvalidParams(err: unknown): boolean {
  const code = getJsonRpcErrorCode(err);
  if (code === -32602) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("-32602") || /\binvalid params\b/i.test(msg) || /\bprotocolVersion\b/i.test(msg)
  );
}

/**
 * Negotiate ACP initialize with ACP v2 Preview first and transparently fall back
 * to ACP v1 (protocolVersion: 1) when an agent strictly validates protocolVersion
 * (for example, codex-acp rejecting v2 with JSON-RPC -32602 Invalid params).
 */
async function initializeAcpWithFallback<T = Record<string, unknown>>(
  conn: ReturnType<acpV1.ClientApp["connect"]>,
  params: {
    clientInfo: { name: string; version: string };
    clientCapabilities: Record<string, unknown>;
  },
): Promise<T> {
  try {
    return (await conn.agent.request("initialize", {
      protocolVersion: acpV2.PROTOCOL_VERSION as unknown as typeof acpV1.PROTOCOL_VERSION,
      clientInfo: params.clientInfo,
      clientCapabilities: params.clientCapabilities as unknown as Record<string, never>,
    })) as T;
  } catch (err) {
    if (
      String(acpV2.PROTOCOL_VERSION) !== String(acpV1.PROTOCOL_VERSION) &&
      isJsonRpcInvalidParams(err)
    ) {
      try {
        return (await conn.agent.request("initialize", {
          protocolVersion: acpV1.PROTOCOL_VERSION,
          clientInfo: params.clientInfo,
          clientCapabilities: params.clientCapabilities as unknown as Record<string, never>,
        })) as T;
      } catch (v1Err) {
        if (Object.keys(params.clientCapabilities).length > 0 && isJsonRpcInvalidParams(v1Err)) {
          return (await conn.agent.request("initialize", {
            protocolVersion: acpV1.PROTOCOL_VERSION,
            clientInfo: params.clientInfo,
            clientCapabilities: {} as Record<string, never>,
          })) as T;
        }
        throw v1Err;
      }
    }
    throw err;
  }
}

function isAuthRequiredError(err: unknown, hasAuthMethods: boolean): boolean {
  const code = getJsonRpcErrorCode(err);
  if (code === -32000 || code === -32001 || code === 401 || code === 403) {
    return true;
  }
  if (err && typeof err === "object") {
    const data = (err as { data?: Record<string, unknown> }).data;
    if (data?.authRequired === true || data?.code === "AUTH_REQUIRED") {
      return true;
    }
  }
  if (!hasAuthMethods) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(unauthenticated|unauthorized|authentication required|auth required|api[_ ]?key)\b/i.test(
    msg,
  );
}

function extractAvailableCommands(payload: unknown): AgentSlashCommand[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const raw =
    obj.sessionUpdate === "available_commands_update"
      ? obj.availableCommands
      : (obj.availableCommands ?? obj.commands);
  if (!Array.isArray(raw)) return [];
  const out: AgentSlashCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawName = typeof rec.name === "string" ? rec.name.trim() : "";
    const name = rawName.replace(/^\/+/, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof rec.description === "string" ? rec.description.trim() : "";
    const inputObj = rec.input as { hint?: unknown } | undefined;
    const inputHint =
      typeof inputObj?.hint === "string" && inputObj.hint.trim() ? inputObj.hint.trim() : null;
    out.push({ name, description, inputHint });
  }
  return out;
}

function normalizeAuthMethods(raw: unknown): AgentAuthMethod[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentAuthMethod[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id =
      typeof obj.id === "string" ? obj.id : typeof obj.methodId === "string" ? obj.methodId : null;
    if (!id) continue;
    const name = typeof obj.name === "string" ? obj.name : id;
    const description = typeof obj.description === "string" ? obj.description : null;
    const type = typeof obj.type === "string" ? obj.type : "agent";
    const args = Array.isArray(obj.args)
      ? obj.args.filter((x): x is string => typeof x === "string")
      : undefined;
    let env: Record<string, string> | undefined;
    if (obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)) {
      env = {};
      for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
        if (typeof v === "string") env[k] = v;
      }
    }
    let vars: AgentAuthEnvVar[] | undefined;
    if (Array.isArray(obj.vars)) {
      vars = [];
      for (const v of obj.vars) {
        if (!v || typeof v !== "object") continue;
        const vo = v as Record<string, unknown>;
        if (typeof vo.name === "string") {
          vars.push({
            name: vo.name,
            label: typeof vo.label === "string" ? vo.label : null,
            secret: typeof vo.secret === "boolean" ? vo.secret : true,
            optional: typeof vo.optional === "boolean" ? vo.optional : false,
          });
        }
      }
    }
    const link = typeof obj.link === "string" ? obj.link : null;
    out.push({ id, name, description, type, args, env, vars, link });
  }
  return out;
}

function extractElicitationFields(schema: unknown): AuthElicitationField[] {
  if (!schema || typeof schema !== "object") return [];
  const s = schema as {
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
  };
  const props = s.properties;
  if (!props || typeof props !== "object") return [];
  const requiredSet = new Set(Array.isArray(s.required) ? s.required : []);
  const fields: AuthElicitationField[] = [];
  for (const [name, def] of Object.entries(props)) {
    if (!def || typeof def !== "object") continue;
    const rawType = typeof def.type === "string" ? def.type : "string";
    const enumVals = Array.isArray(def.enum)
      ? def.enum.filter((x): x is string => typeof x === "string")
      : undefined;
    const type: AuthElicitationField["type"] = enumVals
      ? "enum"
      : rawType === "number" || rawType === "integer"
        ? "number"
        : rawType === "boolean"
          ? "boolean"
          : "string";
    const title = typeof def.title === "string" ? def.title : name;
    const description = typeof def.description === "string" ? def.description : null;
    const secret =
      def.format === "password" ||
      def.writeOnly === true ||
      /key|token|secret|password|credential/i.test(name);
    const defaultValue =
      typeof def.default === "string" ||
      typeof def.default === "number" ||
      typeof def.default === "boolean"
        ? def.default
        : undefined;
    fields.push({
      name,
      title,
      description,
      type,
      secret,
      required: requiredSet.has(name),
      options: enumVals,
      defaultValue,
    });
  }
  return fields;
}

function extractLoopbackOAuthUrlFromText(text: string): {
  url: string;
  loopbackTarget: AuthLoopbackTarget;
} | null {
  const matches = text.match(/https?:\/\/[^\s"'<>)\]]+/gi);
  if (!matches) return null;
  for (const candidate of matches) {
    const loopbackTarget = extractLoopbackRedirectTarget(candidate);
    if (loopbackTarget) {
      return { url: candidate, loopbackTarget };
    }
  }
  return null;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function normalizeCallbackPath(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

export function extractLoopbackRedirectTarget(authUrl: string): AuthLoopbackTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(authUrl);
  } catch {
    return null;
  }

  const candidateParams = ["redirect_uri", "redirect_url", "callback", "callback_url"];
  for (const key of candidateParams) {
    const raw = parsed.searchParams.get(key);
    if (!raw) continue;
    try {
      const redirectUrl = new URL(raw);
      const portNum = Number(redirectUrl.port);
      if (
        redirectUrl.protocol === "http:" &&
        isLoopbackHost(redirectUrl.hostname) &&
        Number.isInteger(portNum) &&
        portNum > 0 &&
        portNum <= 65535
      ) {
        return {
          origin: redirectUrl.origin,
          host: redirectUrl.hostname,
          port: portNum,
          pathname: redirectUrl.pathname || "/",
        };
      }
    } catch {
      // Ignore malformed redirect parameter
    }
  }

  // Fallback if the detected URL itself points directly to a local loopback listener
  const directPort = Number(parsed.port);
  if (
    parsed.protocol === "http:" &&
    isLoopbackHost(parsed.hostname) &&
    Number.isInteger(directPort) &&
    directPort > 0 &&
    directPort <= 65535
  ) {
    return {
      origin: parsed.origin,
      host: parsed.hostname,
      port: directPort,
      pathname: parsed.pathname || "/",
    };
  }

  return null;
}

function stripHtmlSnippet(raw: string): string | null {
  const cleaned = raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, 200) : null;
}

function normalizeConfigChoices(rawOptions: unknown): AgentConfigOptionChoice[] {
  if (!Array.isArray(rawOptions)) return [];
  const out: AgentConfigOptionChoice[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (Array.isArray(obj.options)) {
      const groupName = typeof obj.name === "string" ? obj.name : null;
      for (const sub of obj.options) {
        if (!sub || typeof sub !== "object") continue;
        const s = sub as Record<string, unknown>;
        if (typeof s.value === "string") {
          out.push({
            value: s.value,
            name: typeof s.name === "string" ? s.name : s.value,
            description: typeof s.description === "string" ? s.description : null,
            group: groupName,
          });
        }
      }
    } else if (typeof obj.value === "string") {
      out.push({
        value: obj.value,
        name: typeof obj.name === "string" ? obj.name : obj.value,
        description: typeof obj.description === "string" ? obj.description : null,
        group: null,
      });
    }
  }
  return out;
}

export function extractSessionCapabilities(raw: unknown): {
  models: string[];
  configOptions: AgentConfigOption[];
} {
  if (!raw || typeof raw !== "object") {
    return { models: [], configOptions: [] };
  }
  const obj = raw as Record<string, unknown>;
  const configOptions: AgentConfigOption[] = [];
  const models: string[] = [];

  if (Array.isArray(obj.configOptions)) {
    for (const item of obj.configOptions) {
      if (!item || typeof item !== "object") continue;
      const opt = item as Record<string, unknown>;
      if (typeof opt.id !== "string") continue;
      const choices = normalizeConfigChoices(opt.options);
      const category = typeof opt.category === "string" ? opt.category : null;
      const currentValue =
        typeof opt.currentValue === "string" ? opt.currentValue : (choices[0]?.value ?? "");
      configOptions.push({
        id: opt.id,
        name: typeof opt.name === "string" ? opt.name : opt.id,
        category,
        description: typeof opt.description === "string" ? opt.description : null,
        currentValue,
        options: choices,
      });
      if (category === "model" || opt.id === "model") {
        for (const c of choices) {
          if (!models.includes(c.value)) models.push(c.value);
        }
      }
    }
  }

  // Fallback: ACP v1 models / modes shapes
  const rawModels = obj.models as
    | {
        currentModelId?: string;
        availableModels?: Array<{ modelId?: string; name?: string; description?: string | null }>;
      }
    | undefined;
  if (rawModels && Array.isArray(rawModels.availableModels)) {
    const modelChoices: AgentConfigOptionChoice[] = [];
    for (const m of rawModels.availableModels) {
      if (typeof m.modelId === "string") {
        if (!models.includes(m.modelId)) models.push(m.modelId);
        modelChoices.push({
          value: m.modelId,
          name: typeof m.name === "string" ? m.name : m.modelId,
          description: typeof m.description === "string" ? m.description : null,
          group: null,
        });
      }
    }
    if (
      modelChoices.length > 0 &&
      !configOptions.some((o) => o.category === "model" || o.id === "model")
    ) {
      configOptions.push({
        id: "model",
        name: "Model",
        category: "model",
        description: null,
        currentValue: rawModels.currentModelId ?? modelChoices[0]?.value ?? "",
        options: modelChoices,
      });
    }
  }

  const rawModes = obj.modes as
    | {
        currentModeId?: string;
        availableModes?: Array<{ id?: string; name?: string; description?: string | null }>;
      }
    | undefined;
  if (rawModes && Array.isArray(rawModes.availableModes)) {
    const modeChoices: AgentConfigOptionChoice[] = [];
    for (const m of rawModes.availableModes) {
      if (typeof m.id === "string") {
        modeChoices.push({
          value: m.id,
          name: typeof m.name === "string" ? m.name : m.id,
          description: typeof m.description === "string" ? m.description : null,
          group: null,
        });
      }
    }
    if (
      modeChoices.length > 0 &&
      !configOptions.some((o) => o.category === "mode" || o.id === "mode")
    ) {
      configOptions.push({
        id: "mode",
        name: "Mode",
        category: "mode",
        description: null,
        currentValue: rawModes.currentModeId ?? modeChoices[0]?.value ?? "",
        options: modeChoices,
      });
    }
  }

  return { models, configOptions };
}

interface ActiveAcpProcess {
  pgid: number;
  close: () => void;
  alwaysAllowedKeys: Set<string>;
  pendingPermissions: Map<string, (resp: RespondPermissionInput) => void>;
}

function extractUsageFromPayload(raw: unknown): {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const usageObj = (obj.usage && typeof obj.usage === "object" ? obj.usage : obj) as Record<
    string,
    unknown
  >;

  const num = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = usageObj[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        return Math.round(v);
      }
    }
    return undefined;
  };

  const inputTokens = num("inputTokens", "input_tokens", "promptTokens", "prompt_tokens", "used");
  const outputTokens = num(
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
  );
  const cachedInputTokens = num(
    "cachedInputTokens",
    "cached_input_tokens",
    "cachedReadTokens",
    "cacheReadInputTokens",
    "cache_read_input_tokens",
  );

  if (inputTokens === undefined && outputTokens === undefined && cachedInputTokens === undefined) {
    return null;
  }
  return { inputTokens, outputTokens, cachedInputTokens };
}

interface ActiveAuthFlow {
  pgid: number;
  close: () => void;
  resolveElicitation: ((resp: RespondAuthElicitationInput) => void) | null;
  elicitationMode: "url" | "form" | null;
  loopbackTarget: AuthLoopbackTarget | null;
}

function composeEffectivePrompt(prompt: string, deltaContextMd: string | null): string {
  const trimmedContext = deltaContextMd?.trim() ?? "";
  if (trimmedContext.length === 0) {
    return prompt;
  }
  const hasOwnHeading = /^#{1,3}\s+/m.test(trimmedContext.split(/\r?\n/, 1)[0] ?? "");
  if (hasOwnHeading) {
    return [trimmedContext, "", "## New Instruction", "", prompt].join("\n");
  }
  return [
    "## Cross-Model Context Delta (events occurred since your last turn)",
    "",
    trimmedContext,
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
  private readonly activeAuthFlows = new Map<string, ActiveAuthFlow>();

  constructor(registry: AcpRegistryManager) {
    this.registry = registry;
  }

  canHandle(agentId: string): boolean {
    return agentId !== "mock" && !agentId.startsWith("mock:");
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
      env: buildAcpChildEnv(launch.env, ctx.request.hostEnv, ctx.request.env),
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
    clientApp.onNotification("session/update", async (rawCtx: unknown) => {
      const ctxObj = rawCtx as {
        params?: { update?: Record<string, unknown> };
        update?: Record<string, unknown>;
      };
      const update = ctxObj?.params?.update ?? ctxObj?.update;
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
      } else if (kind === "usage_update" || kind === "usage") {
        const usage = extractUsageFromPayload(update);
        if (usage) {
          await ctx.onEvent({ kind: "usage", ...usage });
        }
      } else if (kind === "cursor_update") {
        const cursorId = typeof update.cursorId === "string" ? update.cursorId : "";
        const caps =
          update.capabilities && typeof update.capabilities === "object"
            ? (update.capabilities as Record<string, unknown>)
            : null;
        const canFork = Boolean(caps && caps.fork !== undefined && caps.fork !== null);
        if (cursorId) {
          await ctx.onEvent({ kind: "cursor", cursorId, canFork });
        }
      }
    });

    const activeProc: ActiveAcpProcess = {
      pgid,
      close: () => conn.close(),
      alwaysAllowedKeys: new Set<string>(),
      pendingPermissions: new Map<string, (resp: RespondPermissionInput) => void>(),
    };

    // Enforce hard read-only guardrails first, then permissionMode ("full_auto" | "auto_edits" | "ask")
    clientApp.onRequest("session/request_permission", async (rawCtx: unknown) => {
      const ctxObj = rawCtx as {
        params?: {
          toolCall?: { title?: string; kind?: string; rawInput?: unknown };
          options?: Array<{ optionId?: string; kind?: string; name?: string }>;
        };
        toolCall?: { title?: string; kind?: string; rawInput?: unknown };
        options?: Array<{ optionId?: string; kind?: string; name?: string }>;
      };
      const p = ctxObj?.params ?? ctxObj;
      const options = Array.isArray(p?.options) ? p.options : [];
      const readOnly = Boolean(ctx.request.readOnly);
      const mode = ctx.request.permissionMode ?? "auto_edits";
      const toolTitle = String(p?.toolCall?.title ?? p?.toolCall?.kind ?? "Tool execution");
      const toolKind = String(p?.toolCall?.kind ?? "").toLowerCase();
      const allowKey = toolKind || toolTitle.toLowerCase();

      const pickAllow = (preferAlways = true) =>
        (preferAlways
          ? (options.find((o) => o.kind === "allow_always") ??
            options.find((o) => o.kind === "allow_once"))
          : (options.find((o) => o.kind === "allow_once") ??
            options.find((o) => o.kind === "allow_always"))) ?? options[0];

      const pickReject = () =>
        options.find((o) => o.kind === "reject_once") ??
        options.find((o) => o.kind === "reject_always");

      if (readOnly) {
        const isSafeReadOnlyTool =
          toolKind === "read" ||
          toolKind === "search" ||
          toolKind === "think" ||
          toolKind === "fetch" ||
          /^vael_(list|get|search)_/i.test(toolTitle.trim());
        if (isSafeReadOnlyTool) {
          const chosen = pickAllow(false);
          if (chosen?.optionId) {
            return { outcome: { outcome: "selected" as const, optionId: chosen.optionId } };
          }
          return { outcome: { outcome: "cancelled" as const } };
        }
        const rejected = pickReject();
        if (rejected?.optionId) {
          return { outcome: { outcome: "selected" as const, optionId: rejected.optionId } };
        }
        return { outcome: { outcome: "cancelled" as const } };
      }

      if (mode === "full_auto" || activeProc.alwaysAllowedKeys.has(allowKey)) {
        const chosen = pickAllow(true);
        if (chosen?.optionId) {
          return { outcome: { outcome: "selected" as const, optionId: chosen.optionId } };
        }
        return { outcome: { outcome: "cancelled" as const } };
      }

      if (mode === "auto_edits") {
        // Fail-closed: empty/unknown toolKind MUST require interactive human approval.
        const isSafeEditOrRead =
          toolKind === "read" ||
          toolKind === "search" ||
          toolKind === "edit" ||
          toolKind === "write" ||
          toolKind === "think" ||
          toolKind === "fetch";
        if (isSafeEditOrRead) {
          const chosen = pickAllow(false);
          if (chosen?.optionId) {
            return { outcome: { outcome: "selected" as const, optionId: chosen.optionId } };
          }
        }
      }

      // Interactive approval path for "ask" mode or privileged tools under "auto_edits"
      if (ctx.onPermissionRequest) {
        const requestId = createPrefixedId("perm");
        const normalizedOptions = options
          .filter((o): o is { optionId: string; kind?: string; name?: string } =>
            Boolean(o?.optionId),
          )
          .map((o) => ({
            optionId: o.optionId,
            name: o.name ?? o.kind ?? o.optionId,
            kind: o.kind ?? "allow_once",
          }));

        const permRequest: PendingPermissionRequest = {
          requestId,
          taskId: ctx.request.taskId,
          runId: ctx.request.runId,
          nodeId: ctx.nodeId,
          toolTitle,
          toolKind: toolKind || null,
          rawInput: p?.toolCall?.rawInput,
          options: normalizedOptions,
          createdAt: Date.now(),
        };

        const humanDecision = await new Promise<RespondPermissionInput>((resolve) => {
          activeProc.pendingPermissions.set(requestId, resolve);
          void Promise.resolve(ctx.onPermissionRequest?.(permRequest)).catch(() => {
            if (activeProc.pendingPermissions.delete(requestId)) {
              resolve({ decision: "reject" });
            }
          });
        });

        if (humanDecision.optionId) {
          const matched = normalizedOptions.find((o) => o.optionId === humanDecision.optionId);
          if (matched?.kind === "allow_always") {
            activeProc.alwaysAllowedKeys.add(allowKey);
          }
          return { outcome: { outcome: "selected" as const, optionId: humanDecision.optionId } };
        }
        if (humanDecision.decision === "allow_always") {
          activeProc.alwaysAllowedKeys.add(allowKey);
          const chosen = pickAllow(true);
          if (chosen?.optionId) {
            return { outcome: { outcome: "selected" as const, optionId: chosen.optionId } };
          }
        } else if (humanDecision.decision === "allow_once") {
          const chosen = pickAllow(false);
          if (chosen?.optionId) {
            return { outcome: { outcome: "selected" as const, optionId: chosen.optionId } };
          }
        }
      }

      const rejected = pickReject();
      if (rejected?.optionId) {
        return { outcome: { outcome: "selected" as const, optionId: rejected.optionId } };
      }
      return { outcome: { outcome: "cancelled" as const } };
    });

    const stream = acpV1.ndJsonStream(writable, readable);
    const conn = clientApp.connect(stream);
    this.activeRuns.set(ctx.request.runId, activeProc);

    try {
      const initRes = await initializeAcpWithFallback<{ protocolVersion?: string | number }>(conn, {
        clientInfo: {
          name: "vael-node",
          version: "0.1.0",
        },
        clientCapabilities: {
          session: {
            cursors: {},
          },
        },
      });

      const negotiatedVersion = String(initRes?.protocolVersion ?? acpV1.PROTOCOL_VERSION);

      let sessionId: string;
      let sessionRes: Record<string, unknown>;
      let usedForkFallback = false;

      if (ctx.request.forkFromSessionId && ctx.request.forkCursorId) {
        try {
          const forked = (await conn.agent.request(
            "session/fork" as Parameters<typeof conn.agent.request>[0],
            {
              sessionId: ctx.request.forkFromSessionId,
              cursor: ctx.request.forkCursorId,
              cwd: ctx.resolvedCwd,
              mcpServers,
            } as unknown as Parameters<typeof conn.agent.request>[1],
          )) as Record<string, unknown>;
          if (typeof forked?.sessionId === "string" && forked.sessionId) {
            sessionId = forked.sessionId;
            sessionRes = forked;
          } else {
            throw new Error("ACP session/fork response omitted sessionId");
          }
        } catch {
          usedForkFallback = true;
          const created = (await conn.agent.request("session/new", {
            cwd: ctx.resolvedCwd,
            mcpServers,
          })) as Record<string, unknown>;
          sessionId = String(created.sessionId);
          sessionRes = created;
        }
      } else if (ctx.request.resumeProviderSessionId) {
        try {
          const resumed = (await conn.agent.request("session/resume", {
            sessionId: ctx.request.resumeProviderSessionId,
            cwd: ctx.resolvedCwd,
            mcpServers,
          })) as Record<string, unknown>;
          sessionId =
            typeof resumed?.sessionId === "string"
              ? resumed.sessionId
              : ctx.request.resumeProviderSessionId;
          sessionRes = resumed ?? {};
        } catch {
          // Graceful fallback to ACP v1 session/load before creating a brand-new session
          try {
            const loaded = (await conn.agent.request(
              "session/load" as Parameters<typeof conn.agent.request>[0],
              {
                sessionId: ctx.request.resumeProviderSessionId,
                cwd: ctx.resolvedCwd,
                mcpServers,
              } as unknown as Parameters<typeof conn.agent.request>[1],
            )) as Record<string, unknown>;
            sessionId =
              typeof loaded?.sessionId === "string"
                ? loaded.sessionId
                : ctx.request.resumeProviderSessionId;
            sessionRes = loaded ?? {};
          } catch {
            const created = (await conn.agent.request("session/new", {
              cwd: ctx.resolvedCwd,
              mcpServers,
            })) as Record<string, unknown>;
            sessionId = String(created.sessionId);
            sessionRes = created;
          }
        }
      } else {
        const created = (await conn.agent.request("session/new", {
          cwd: ctx.resolvedCwd,
          mcpServers,
        })) as Record<string, unknown>;
        sessionId = String(created.sessionId);
        sessionRes = created;
      }

      let { configOptions } = extractSessionCapabilities(sessionRes);

      // Apply requested model & provider-native ACP config options before sending the prompt
      const desiredOptions: Record<string, string> = {
        ...(ctx.request.providerOptions ?? {}),
      };
      if (ctx.request.model && ctx.request.model !== "default") {
        const modelOpt = configOptions.find((o) => o.category === "model" || o.id === "model");
        const modelConfigId = modelOpt?.id ?? "model";
        if (!desiredOptions[modelConfigId]) {
          desiredOptions[modelConfigId] = ctx.request.model;
        }
      }

      for (const [configId, value] of Object.entries(desiredOptions)) {
        if (!value) continue;
        const currentOpt = configOptions.find((o) => o.id === configId);
        if (currentOpt && currentOpt.currentValue === value) continue;
        try {
          const updated = (await conn.agent.request(
            "session/set_config_option" as Parameters<typeof conn.agent.request>[0],
            {
              sessionId,
              configId,
              value,
            } as unknown as Parameters<typeof conn.agent.request>[1],
          )) as Record<string, unknown>;
          const nextCaps = extractSessionCapabilities(updated);
          if (nextCaps.configOptions.length > 0) {
            configOptions = nextCaps.configOptions;
          }
        } catch {
          // Graceful fallback to ACP v1 session/set_mode or session/set_model if supported
          if (configId === "mode") {
            try {
              await conn.agent.request(
                "session/set_mode" as Parameters<typeof conn.agent.request>[0],
                { sessionId, modeId: value } as unknown as Parameters<typeof conn.agent.request>[1],
              );
            } catch {
              // Ignore unsupported legacy option
            }
          } else if (configId === "model") {
            try {
              await conn.agent.request(
                "session/set_model" as Parameters<typeof conn.agent.request>[0],
                { sessionId, modelId: value } as unknown as Parameters<
                  typeof conn.agent.request
                >[1],
              );
            } catch {
              // Ignore unsupported legacy option
            }
          }
        }
      }

      await ctx.onEvent({
        kind: "started",
        providerSessionId: sessionId,
        acpProtocolVersion: negotiatedVersion,
        pgid,
        configOptions: configOptions.length > 0 ? configOptions : undefined,
      });

      const effectiveDeltaContext = usedForkFallback
        ? [ctx.request.forkFallbackContextMd, ctx.request.deltaContextMd]
            .filter((part): part is string => Boolean(part && part.trim().length > 0))
            .join("\n\n") || null
        : ctx.request.deltaContextMd;

      const attachmentsBlock = formatAttachedFilesPromptBlock(ctx.materializedAttachments ?? []);
      const userPromptWithAttachments = attachmentsBlock
        ? ctx.request.prompt.trim().length > 0
          ? `${attachmentsBlock}\n\n${ctx.request.prompt}`
          : `${attachmentsBlock}\n\nInspect the attached files above.`
        : ctx.request.prompt;

      const effectivePrompt = composeEffectivePrompt(
        userPromptWithAttachments,
        effectiveDeltaContext,
      );

      const promptRes = (await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: effectivePrompt }],
      })) as { stopReason?: string; usage?: unknown };

      const promptUsage = extractUsageFromPayload(promptRes);
      if (promptUsage) {
        await ctx.onEvent({ kind: "usage", ...promptUsage });
      }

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
      for (const resolve of activeProc.pendingPermissions.values()) {
        resolve({ decision: "reject" });
      }
      activeProc.pendingPermissions.clear();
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
      const isNotInstalled =
        err instanceof VaelError &&
        err.code === "NOT_FOUND" &&
        (err.details as Record<string, unknown> | undefined)?.reason === "not_installed";
      return {
        agentId,
        status: isNotInstalled ? "not_installed" : "error",
        protocolVersion: null,
        agentName: null,
        agentVersion: null,
        authMethods: [],
        supportsLogout: false,
        models: [],
        configOptions: [],
        commands: [],
        error: msg,
      };
    }

    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildAcpChildEnv(launch.env, overrides?.hostEnv),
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
        supportsLogout: false,
        models: [],
        configOptions: [],
        commands: [],
        error: `Failed to spawn '${launch.command}'`,
      };
    }

    const stderrChunks: string[] = [];
    child.stderr?.on("data", (c: Buffer) => stderrChunks.push(c.toString("utf8")));

    const clientApp = new acpV1.ClientApp();
    let streamedModels: string[] = [];
    let streamedOptions: AgentConfigOption[] = [];
    let streamedCommands: AgentSlashCommand[] = [];
    let notifyUpdateArrived: (() => void) | null = null;

    // Capture asynchronous config_option_update & available_commands_update emitted right after session/new
    clientApp.onNotification("session/update", async (rawCtx: unknown) => {
      const ctxObj = rawCtx as {
        params?: { update?: Record<string, unknown> };
        update?: Record<string, unknown>;
      };
      const update = ctxObj?.params?.update ?? ctxObj?.update;
      if (!update) return;
      let changed = false;
      const caps = extractSessionCapabilities(update);
      if (caps.configOptions.length > 0) {
        streamedOptions = caps.configOptions;
        changed = true;
      }
      if (caps.models.length > 0) {
        streamedModels = caps.models;
        changed = true;
      }
      const cmds = extractAvailableCommands(update);
      if (cmds.length > 0) {
        streamedCommands = cmds;
        changed = true;
      }
      if (changed) {
        notifyUpdateArrived?.();
      }
    });

    const stream = acpV1.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const conn = clientApp.connect(stream);

    try {
      const initPromise = initializeAcpWithFallback<{
        protocolVersion?: string | number;
        agentInfo?: { name?: string; version?: string };
        agentCapabilities?: { auth?: { logout?: unknown } };
        authMethods?: unknown;
        models?: unknown;
        configOptions?: unknown;
      }>(conn, {
        clientInfo: { name: "vael-probe", version: "0.1.0" },
        clientCapabilities: {
          elicitation: { form: {}, url: {} },
        },
      });

      // Allow 30s on initialize to cover cold npx package downloads
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("ACP initialize probe timed out after 30s")), 30_000),
      );

      const res = await Promise.race([initPromise, timeoutPromise]);
      const authMethods = normalizeAuthMethods(res.authMethods);
      const supportsLogout = Boolean(res.agentCapabilities?.auth?.logout);
      const initCaps = extractSessionCapabilities(res);

      // Attempt a lightweight session/new to discover models, ACP configOptions & slash commands
      let models: string[] = [...initCaps.models];
      let configOptions: AgentConfigOption[] = [...initCaps.configOptions];
      let commands: AgentSlashCommand[] = extractAvailableCommands(res);
      let status: AgentProbeResult["status"] = "ready";
      let probeNote: string | null = null;

      try {
        const sessionPromise = conn.agent.request("session/new", {
          cwd: os.tmpdir(),
          mcpServers: [],
        }) as Promise<Record<string, unknown>>;
        const sessionTimeout = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("session/new discovery timeout")), 15_000),
        );
        const sessionRes = await Promise.race([sessionPromise, sessionTimeout]);
        // Event-driven settle: return quickly after immediate session/update notifications finish, capped at 500ms
        const initialCaps = extractSessionCapabilities(sessionRes);
        const initialCmds = extractAvailableCommands(sessionRes);
        const alreadyHaveBoth =
          (streamedOptions.length > 0 || initialCaps.configOptions.length > 0) &&
          (streamedCommands.length > 0 || initialCmds.length > 0);
        if (!alreadyHaveBoth) {
          await new Promise<void>((resolve) => {
            let idleTimer: ReturnType<typeof setTimeout> | null = null;
            const finish = () => {
              if (idleTimer) clearTimeout(idleTimer);
              clearTimeout(maxTimer);
              notifyUpdateArrived = null;
              resolve();
            };
            const maxTimer = setTimeout(finish, 500);
            notifyUpdateArrived = () => {
              if (idleTimer) clearTimeout(idleTimer);
              if (streamedOptions.length > 0 && streamedCommands.length > 0) {
                finish();
                return;
              }
              idleTimer = setTimeout(finish, 80);
            };
            if (streamedOptions.length > 0 || streamedCommands.length > 0) {
              idleTimer = setTimeout(finish, 80);
            }
          });
        }

        const caps = initialCaps;
        const mergedOptions = streamedOptions.length > 0 ? streamedOptions : caps.configOptions;
        const mergedModels = Array.from(new Set([...models, ...caps.models, ...streamedModels]));
        const sessionCmds = initialCmds;
        models = mergedModels;
        if (mergedOptions.length > 0) {
          configOptions = mergedOptions;
        }
        if (streamedCommands.length > 0) {
          commands = streamedCommands;
        } else if (sessionCmds.length > 0) {
          commands = sessionCmds;
        }
      } catch (sessionErr) {
        const errMsg = sessionErr instanceof Error ? sessionErr.message : String(sessionErr);
        if (isAuthRequiredError(sessionErr, authMethods.length > 0)) {
          status = "auth_required";
          probeNote = errMsg;
        } else {
          probeNote = errMsg;
        }
      }

      return {
        agentId,
        status,
        protocolVersion: res.protocolVersion !== undefined ? String(res.protocolVersion) : null,
        agentName: res.agentInfo?.name ?? null,
        agentVersion: res.agentInfo?.version ?? null,
        authMethods,
        supportsLogout,
        models,
        configOptions,
        commands,
        error: probeNote,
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
        supportsLogout: false,
        models: [],
        configOptions: [],
        commands: [],
        error: stderr ? `${msg} | stderr: ${stderr.slice(0, 300)}` : msg,
      };
    } finally {
      conn.close();
      await terminateProcessGroup(pgid, 1_500);
    }
  }

  async startAuth(
    input: {
      sessionId: string;
      nodeId: string;
      agentId: string;
      methodId: string;
      methodName: string;
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
    onUpdate: (state: AuthSessionState) => void,
  ): Promise<AuthSessionState> {
    const launch = await this.registry.resolveLaunchSpec(input.agentId, {
      commandOverride: input.commandOverride,
      argsOverride: input.argsOverride,
    });

    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildAcpChildEnv(launch.env, input.hostEnv),
    });
    const pgid = child.pid;
    if (!pgid || !child.stdin || !child.stdout) {
      throw new VaelError("INTERNAL_ERROR", `Failed to spawn '${launch.command}' for auth`);
    }

    let currentState: AuthSessionState = {
      sessionId: input.sessionId,
      agentId: input.agentId,
      nodeId: input.nodeId,
      methodId: input.methodId,
      methodName: input.methodName,
      status: "starting",
      message: `Starting ${input.methodName}...`,
      elicitation: null,
      detectedUrl: null,
      loopbackTarget: null,
      error: null,
    };
    const emit = (patch: Partial<AuthSessionState>) => {
      currentState = { ...currentState, ...patch };
      onUpdate(currentState);
    };
    emit({});

    const activeFlow: ActiveAuthFlow = {
      pgid,
      close: () => conn.close(),
      resolveElicitation: null,
      elicitationMode: null,
      loopbackTarget: null,
    };

    const stderrChunks: string[] = [];
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
      const detected = extractLoopbackOAuthUrlFromText(stderrChunks.join(""));
      if (detected && detected.url !== currentState.detectedUrl) {
        activeFlow.loopbackTarget = detected.loopbackTarget;
        emit({
          status: "awaiting_input",
          detectedUrl: detected.url,
          loopbackTarget: detected.loopbackTarget,
          message: `Open the sign-in link in your browser to finish ${input.methodName}.`,
        });
      }
    });

    const clientApp = new acpV1.ClientApp();

    // Handle ACP interactive elicitation/create (both URL OAuth & Form JSON-Schema inputs)
    // Pass a passthrough parser as 2nd arg because v1 stable ClientApp requires one for extension/v2 methods.
    (
      clientApp as unknown as {
        onRequest: (
          method: string,
          parseParams: (raw: unknown) => unknown,
          handler: (params: unknown) => Promise<unknown>,
        ) => void;
      }
    ).onRequest(
      "elicitation/create",
      (raw: unknown) => raw,
      async (rawCtx: unknown) => {
        const ctxObj = rawCtx as { params?: Record<string, unknown> } & Record<string, unknown>;
        const p = (ctxObj?.params ?? ctxObj ?? {}) as Record<string, unknown>;
        const mode = p.mode === "url" ? "url" : "form";
        const message =
          typeof p.message === "string" ? p.message : `Input required for ${input.methodName}`;
        const url = typeof p.url === "string" ? p.url : null;
        const fields = mode === "form" ? extractElicitationFields(p.requestedSchema) : [];
        const requestId =
          typeof p.elicitationId === "string" ? p.elicitationId : createPrefixedId("elc");

        const resolvedUrl = url ?? currentState.detectedUrl;
        const loopbackTarget = resolvedUrl
          ? (extractLoopbackRedirectTarget(resolvedUrl) ?? activeFlow.loopbackTarget)
          : activeFlow.loopbackTarget;
        activeFlow.loopbackTarget = loopbackTarget;

        const userResp = await new Promise<RespondAuthElicitationInput>((resolve) => {
          activeFlow.resolveElicitation = resolve;
          activeFlow.elicitationMode = mode;
          emit({
            status: "awaiting_input",
            message,
            detectedUrl: resolvedUrl,
            loopbackTarget,
            elicitation: {
              requestId,
              mode,
              message,
              url,
              fields,
            },
          });
        });

        activeFlow.resolveElicitation = null;
        activeFlow.elicitationMode = null;
        emit({
          status: userResp.action === "cancel" ? "cancelled" : "starting",
          message:
            userResp.action === "accept"
              ? `Completing ${input.methodName}...`
              : "Authentication cancelled.",
          elicitation: null,
        });

        if (userResp.action === "accept") {
          return {
            action: "accept",
            ...(userResp.content ? { content: userResp.content } : {}),
          };
        }
        return { action: userResp.action };
      },
    );

    const stream = acpV1.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const conn = clientApp.connect(stream);
    this.activeAuthFlows.set(input.sessionId, activeFlow);

    try {
      const initRes = await initializeAcpWithFallback<{ protocolVersion?: string | number }>(conn, {
        clientInfo: { name: "vael-auth", version: "0.1.0" },
        clientCapabilities: {
          elicitation: { form: {}, url: {} },
        },
      });

      const isV2 = String(initRes?.protocolVersion ?? "").startsWith("2");
      const primaryMethod = isV2 ? "auth/login" : "authenticate";
      const fallbackMethod = isV2 ? "authenticate" : "auth/login";

      try {
        await conn.agent.request(
          primaryMethod as Parameters<typeof conn.agent.request>[0],
          { methodId: input.methodId } as unknown as Parameters<typeof conn.agent.request>[1],
        );
      } catch (firstErr) {
        if (isJsonRpcMethodNotFound(firstErr)) {
          await conn.agent.request(
            fallbackMethod as Parameters<typeof conn.agent.request>[0],
            { methodId: input.methodId } as unknown as Parameters<typeof conn.agent.request>[1],
          );
        } else {
          throw firstErr;
        }
      }

      emit({
        status: "completed",
        message: `Authenticated via ${input.methodName}.`,
        elicitation: null,
        error: null,
      });
      return currentState;
    } catch (err) {
      const stderr = stderrChunks.join("").trim();
      const msg = err instanceof Error ? err.message : String(err);
      const wasCancelled = currentState.status === "cancelled";
      emit({
        status: wasCancelled ? "cancelled" : "error",
        detectedUrl: currentState.detectedUrl,
        elicitation: null,
        error: wasCancelled ? null : stderr ? `${msg} | ${stderr.slice(0, 300)}` : msg,
      });
      return currentState;
    } finally {
      this.activeAuthFlows.delete(input.sessionId);
      conn.close();
      await terminateProcessGroup(pgid, 1_500);
    }
  }

  async respondAuth(sessionId: string, response: RespondAuthElicitationInput): Promise<void> {
    const flow = this.activeAuthFlows.get(sessionId);
    if (!flow?.resolveElicitation) {
      throw new VaelError("NOT_FOUND", `No pending auth prompt for session '${sessionId}'`);
    }
    flow.resolveElicitation(response);
  }

  async cancelAuth(sessionId: string): Promise<void> {
    const flow = this.activeAuthFlows.get(sessionId);
    if (!flow) return;
    if (flow.resolveElicitation) {
      flow.resolveElicitation({ action: "cancel" });
    }
    this.activeAuthFlows.delete(sessionId);
    flow.close();
    await terminateProcessGroup(flow.pgid, 1_500);
  }

  async relayAuthCallback(
    sessionId: string,
    rawCallbackUrl: string,
  ): Promise<RelayAuthCallbackResult> {
    const flow = this.activeAuthFlows.get(sessionId);
    if (!flow) {
      throw new VaelError("NOT_FOUND", `No active authentication session '${sessionId}'`);
    }
    const target = flow.loopbackTarget;
    if (!target) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "This sign-in session does not expose a loopback OAuth callback listener",
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(rawCallbackUrl.trim());
    } catch {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Paste the full callback URL from your browser address bar (starting with http://127.0.0.1 or http://localhost)",
      );
    }

    if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname)) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Callback URL must target the local loopback listener (http://127.0.0.1 or http://localhost)",
      );
    }

    const submittedPort = Number(parsed.port);
    if (submittedPort !== target.port) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Callback URL port (${parsed.port || "default"}) does not match the active sign-in listener port (${target.port})`,
      );
    }

    if (normalizeCallbackPath(parsed.pathname) !== normalizeCallbackPath(target.pathname)) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Callback URL path '${parsed.pathname}' does not match expected '${target.pathname}'`,
      );
    }

    // Reconstruct the local request strictly from the pinned loopback target + query string (SSRF-proof)
    const forwardUrl = new URL(target.origin);
    forwardUrl.pathname = target.pathname;
    forwardUrl.search = parsed.search;

    let res: Response;
    try {
      res = await fetch(forwardUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new VaelError(
        "INTERNAL_ERROR",
        `Could not reach the local sign-in callback listener on port ${target.port}: ${msg}`,
      );
    }

    let snippet: string | null = null;
    try {
      const bodyText = await res.text();
      snippet = stripHtmlSnippet(bodyText);
    } catch {
      // Ignore unread body
    }

    if (res.status < 400 && flow.resolveElicitation && flow.elicitationMode === "url") {
      flow.resolveElicitation({ action: "accept" });
    }

    return {
      relayed: res.status < 400,
      status: res.status,
      message: snippet,
    };
  }

  async logout(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
  ): Promise<void> {
    const launch = await this.registry.resolveLaunchSpec(agentId, overrides);
    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildAcpChildEnv(launch.env, overrides?.hostEnv),
    });
    const pgid = child.pid;
    if (!pgid || !child.stdin || !child.stdout) {
      throw new VaelError("INTERNAL_ERROR", `Failed to spawn '${launch.command}' for logout`);
    }
    const clientApp = new acpV1.ClientApp();
    const stream = acpV1.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const conn = clientApp.connect(stream);
    try {
      await initializeAcpWithFallback(conn, {
        clientInfo: { name: "vael-auth", version: "0.1.0" },
        clientCapabilities: {},
      });
      await conn.agent.request(
        "auth/logout" as Parameters<typeof conn.agent.request>[0],
        {} as unknown as Parameters<typeof conn.agent.request>[1],
      );
    } finally {
      conn.close();
      await terminateProcessGroup(pgid, 1_500);
    }
  }

  async respondPermission(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<void> {
    const active = this.activeRuns.get(runId);
    const resolve = active?.pendingPermissions.get(requestId);
    if (!active || !resolve) {
      throw new VaelError(
        "NOT_FOUND",
        `No pending permission request '${requestId}' for run '${runId}'`,
      );
    }
    active.pendingPermissions.delete(requestId);
    resolve(response);
  }

  async cancel(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (!active) return;
    for (const resolve of active.pendingPermissions.values()) {
      resolve({ decision: "reject" });
    }
    active.pendingPermissions.clear();
    this.activeRuns.delete(runId);
    active.close();
    await terminateProcessGroup(active.pgid, 2_000);
  }
}
