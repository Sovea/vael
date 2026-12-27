import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as acpV1 from "@agentclientprotocol/sdk";
import {
  type AgentConfigOption,
  type AgentProbeResult,
  type AgentSetupProgress,
  type AgentSlashCommand,
  type AuthElicitationField,
  type AuthLoopbackTarget,
  type AuthSessionState,
  BRAND,
  createPrefixedId,
  formatAcpOptionError,
  isReadOnlyMcpToolTitle,
  type NodeCompleteTextRequest,
  type NodeCompleteTextResult,
  type NormalizedRunEvent,
  type PendingPermissionRequest,
  type PermissionMode,
  type ProviderSessionContinuity,
  type RelayAuthCallbackResult,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import {
  formatAttachedFilesPromptBlock,
  resolveInlineAttachmentTokens,
} from "../../attachments.js";
import type { AgentRunExecutionContext, AgentRuntimeAdapter } from "../types.js";
import {
  type AcpConnection,
  type AcpProcessHandle,
  createAcpConnection,
  extractAvailableCommands,
  extractSessionCapabilities,
  getJsonRpcErrorCode,
  isJsonRpcMethodNotFound,
} from "./connection.js";
import type { AcpRegistryManager } from "./registry.js";
import { extractUsageFromPayload, SessionUpdateNormalizer } from "./session-updates.js";

interface OpenedSession {
  sessionId: string;
  sessionRes: unknown;
  continuity: ProviderSessionContinuity;
  fallbackReason?: string;
}

/** Per-run `session/update` routing state. */
interface SessionUpdateState {
  normalizer: SessionUpdateNormalizer;
  /** True while `session/load` replays the session history, which must not reach the run. */
  replayingHistory: boolean;
  /** Serializes run event emission (session updates and lifecycle events) in stream order. */
  chain: Promise<void>;
}

/** Queues run events behind everything emitted before; resolves once they are delivered. */
function emitInOrder(
  state: SessionUpdateState,
  ctx: AgentRunExecutionContext,
  events: NormalizedRunEvent[],
): Promise<void> {
  const next = state.chain.then(async () => {
    for (const event of events) await ctx.onEvent(event);
  });
  // Observed so a failure surfaces at the next awaited emit instead of as an unhandled rejection.
  next.catch(() => {});
  state.chain = next;
  return next;
}

/**
 * Whether a failed session request was rejected by the agent itself (a JSON-RPC error
 * response, e.g. unsupported method or unknown session). Only such rejections may fall back to
 * another session strategy; transport failures (closed stream, exited process, timeouts) would
 * hit the fallback too and must fail the run instead.
 */
function isAgentRejection(err: unknown): boolean {
  return getJsonRpcErrorCode(err) !== null;
}

function describeRejection(method: string, err: unknown): string {
  const code = getJsonRpcErrorCode(err);
  const msg = err instanceof Error ? err.message : String(err);
  return `${method} rejected${code !== null ? ` (${code})` : ""}: ${msg}`.slice(0, 300);
}

export { buildAcpChildEnv, extractSessionCapabilities } from "./connection.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isAuthRequiredError(err: unknown, hasAuthMethods: boolean): boolean {
  const code = getJsonRpcErrorCode(err);
  if (code === -32000 || code === -32001 || code === 401 || code === 403) {
    return true;
  }
  if (isRecord(err) && isRecord(err.data)) {
    if (err.data.authRequired === true || err.data.code === "AUTH_REQUIRED") {
      return true;
    }
  }
  if (!hasAuthMethods) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(unauthenticated|unauthorized|authentication required|auth required|api[_ ]?key)\b/i.test(
    msg,
  );
}

function extractElicitationFields(schema: unknown): AuthElicitationField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const props = schema.properties;
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const fields: AuthElicitationField[] = [];
  for (const [name, def] of Object.entries(props)) {
    if (!isRecord(def)) continue;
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

function buildMcpServers(ctx: AgentRunExecutionContext): acpV1.McpServer[] {
  return ctx.request.mcpServers.map((s) => ({
    type: "stdio" as const,
    name: s.name,
    command: s.command,
    args: s.args,
    env: Object.entries(s.env).map(([name, value]) => ({ name, value })),
  }));
}

interface PendingPermissionEntry {
  requestId: string;
  toolKind: string;
  toolTitle: string;
  allowKey: string;
  resolve: (resp: RespondPermissionInput) => void;
}

interface RunPermissionState {
  readOnly: boolean;
  permissionMode: PermissionMode;
  alwaysAllowedKeys: Set<string>;
  pendingPermissions: Map<string, PendingPermissionEntry>;
}

function isSafeAutoEditToolKind(toolKind: string): boolean {
  return (
    toolKind === "read" ||
    toolKind === "search" ||
    toolKind === "edit" ||
    toolKind === "write" ||
    toolKind === "think" ||
    toolKind === "fetch"
  );
}

interface ActiveAcpProcess {
  dispose: () => Promise<void>;
  permissionState: RunPermissionState;
  /** Sends a cooperative ACP `session/cancel` notification once a session is open. */
  requestCancel?: () => Promise<void>;
  /** Resolves once the in-flight `session/prompt` completes or exits. */
  promptDone?: Promise<void>;
}

interface ActiveAuthFlow {
  dispose: () => Promise<void>;
  resolveElicitation: ((resp: RespondAuthElicitationInput) => void) | null;
  elicitationMode: "url" | "form" | null;
  loopbackTarget: AuthLoopbackTarget | null;
  /** Set by `cancelAuth`, so a flow torn down mid-handshake reports `cancelled`, not `error`. */
  cancelled: boolean;
}

/** Aliases can launch the same ACP executable under a different registry ID. */
function supportsAirPhases(agentId: string, command: string, args: string[]): boolean {
  return (
    agentId === "codex-acp" ||
    /(?:^|[\\/])codex-acp(?:\.exe|\.cmd)?$/i.test(command) ||
    args.some((arg) => /^@zed-industries\/codex-acp(?:@[^/]+)?$/.test(arg))
  );
}

interface PooledUtilityConnection {
  acp: AcpConnection;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeSessionId: string | null;
  onUpdate: ((update: Record<string, unknown>) => void) | null;
}

function supportsSessionClose(initResponse: Record<string, unknown>): boolean {
  const v1Caps = isRecord(initResponse.agentCapabilities)
    ? initResponse.agentCapabilities.sessionCapabilities
    : null;
  if (isRecord(v1Caps) && v1Caps.close !== undefined && v1Caps.close !== null) {
    return true;
  }
  const v2Caps = isRecord(initResponse.capabilities) ? initResponse.capabilities.session : null;
  return isRecord(v2Caps) && v2Caps.close !== undefined && v2Caps.close !== null;
}

const DEFAULT_UTILITY_IDLE_TTL_MS = 90_000;
const DEFAULT_UTILITY_TIMEOUT_MS = 25_000;
const DEFAULT_UTILITY_MAX_OUTPUT_CHARS = 2_000;

export interface AcpAgentAdapterOptions {
  /** Empty isolated directory used as cwd for stateless utility completions. */
  utilityCwd?: string;
  /** Idle TTL before a warm utility ACP process is disposed (default: 90s). */
  utilityIdleTtlMs?: number;
}

export class AcpAgentAdapter implements AgentRuntimeAdapter {
  readonly id = "acp";
  private readonly registry: AcpRegistryManager;
  private readonly utilityCwd: string;
  private readonly utilityIdleTtlMs: number;
  private readonly activeRuns = new Map<string, ActiveAcpProcess>();
  private readonly activeAuthFlows = new Map<string, ActiveAuthFlow>();
  private readonly utilityPool = new Map<string, PooledUtilityConnection>();
  private readonly utilityLock = new KeyedAsyncLock();

  constructor(registry: AcpRegistryManager, options?: AcpAgentAdapterOptions) {
    this.registry = registry;
    this.utilityCwd = options?.utilityCwd ?? path.join(os.tmpdir(), `${BRAND.cli}-utility-cwd`);
    this.utilityIdleTtlMs = options?.utilityIdleTtlMs ?? DEFAULT_UTILITY_IDLE_TTL_MS;
  }

  canHandle(agentId: string): boolean {
    return agentId !== "mock" && !agentId.startsWith("mock:");
  }

  async execute(ctx: AgentRunExecutionContext): Promise<void> {
    const launch = await this.registry.resolveLaunchSpec(ctx.request.agentId, {
      commandOverride: ctx.request.commandOverride,
      argsOverride: ctx.request.argsOverride,
    });

    const sessionParams: acpV1.NewSessionRequest = {
      cwd: ctx.resolvedCwd,
      mcpServers: buildMcpServers(ctx),
    };
    const permissionState: RunPermissionState = {
      readOnly: Boolean(ctx.request.readOnly),
      permissionMode: ctx.request.permissionMode ?? "auto_edits",
      alwaysAllowedKeys: new Set<string>(),
      pendingPermissions: new Map<string, PendingPermissionEntry>(),
    };
    const runtime: { proc: AcpProcessHandle | null; discoveredConfigOptions: AgentConfigOption[] } =
      {
        proc: null,
        discoveredConfigOptions: [],
      };
    const updates: SessionUpdateState = {
      normalizer: new SessionUpdateNormalizer(),
      replayingHistory: false,
      chain: Promise.resolve(),
    };
    const emit = (...events: NormalizedRunEvent[]) => emitInOrder(updates, ctx, events);

    try {
      const acp = await createAcpConnection({
        command: launch.command,
        args: launch.args,
        cwd: ctx.resolvedCwd,
        envOverrides: [launch.env, ctx.request.hostEnv, ctx.request.env],
        clientInfo: {
          name: BRAND.nodeBin,
          version: "0.1.0",
        },
        initializeTimeoutMs: 60_000,
        initializeResetOnStderr: true,
        initializeTimeoutMessage: "ACP agent initialization timed out after 60s of inactivity",
        clientCapabilities: {
          // Codex ACP gates message phases on the AIR metadata dialect. Keep
          // our own clientInfo and request none of its optional UI extensions.
          ...(ctx.request.botReplyPhases &&
          supportsAirPhases(ctx.request.agentId, launch.command, launch.args)
            ? { _meta: { jetbrains: { air: { version: 1, capabilities: [] } } } }
            : {}),
          session: {
            cursors: {},
          },
        },
        spawnErrorMessage: `Failed to spawn ACP agent '${ctx.request.agentId}'`,
        disposeGraceMs: 2_000,
        // Forward session/update notifications as normalized run events. Called in stream order,
        // so a `session/load` history replay arrives while `replayingHistory` is still set.
        onSessionUpdate: ({ update }) => {
          if (updates.replayingHistory) return;
          const events = updates.normalizer.normalize(update);
          if (events.length > 0) void emit(...events);
        },
        configureClient: (clientApp) => {
          // Enforce hard read-only guardrails first, then permissionMode ("full_auto" | "auto_edits" | "ask")
          clientApp.onRequest("session/request_permission", async (reqCtx) =>
            this.handlePermissionRequest(ctx, permissionState, reqCtx.params),
          );
        },
        onConnected: (handle) => {
          runtime.proc = handle;
          this.activeRuns.set(ctx.request.runId, {
            dispose: () => handle.dispose(2_000),
            permissionState,
          });
        },
      });

      const instructions = ctx.request.botInstructions?.trim();
      if (instructions && acp.capabilities.supportsSystemPromptAppend) {
        sessionParams.systemPrompt = {
          mode: "append",
          content: [{ type: "text", text: instructions }],
        };
      }
      const opened = await this.openOrResumeSession(acp.connection, ctx, sessionParams, updates);
      const { sessionId, sessionRes } = opened;
      let resolvePromptDone = () => {};
      const promptDone = new Promise<void>((resolve) => {
        resolvePromptDone = resolve;
      });
      const activeEntry = this.activeRuns.get(ctx.request.runId);
      if (activeEntry) {
        activeEntry.requestCancel = () =>
          acp.connection.agent.notify("session/cancel", { sessionId });
        activeEntry.promptDone = promptDone;
      }

      try {
        // A display default inferred from the first choice is not a session acknowledgement.
        const initialCaps = extractSessionCapabilities(sessionRes, { inferDefaults: false });
        runtime.discoveredConfigOptions = initialCaps.configOptions;
        const configOptions = await this.applySessionConfigOptions(
          acp.connection,
          sessionId,
          ctx,
          initialCaps.configOptions,
        );
        runtime.discoveredConfigOptions = configOptions;

        await emit({
          kind: "started",
          providerSessionId: sessionId,
          ...(ctx.request.botReplyPhases && {
            replyMode: acp.clientCapabilities._meta ? ("phased" as const) : ("unphased" as const),
          }),
          acpProtocolVersion: acp.capabilities.effectiveProtocolVersion,
          pgid: acp.pgid,
          configOptions: configOptions.length > 0 ? configOptions : undefined,
          sessionContinuity: opened.continuity,
          ...(opened.fallbackReason ? { sessionFallbackReason: opened.fallbackReason } : {}),
        });

        await this.submitPrompt(
          acp.connection,
          sessionId,
          ctx,
          opened.continuity,
          sessionParams.systemPrompt ? undefined : instructions,
          emit,
        );
      } finally {
        resolvePromptDone();
      }
    } catch (err) {
      if (!runtime.proc) {
        throw err;
      }
      const stderr = runtime.proc.getStderr().trim();
      const msg = err instanceof Error ? err.message : String(err);
      // Deliver the updates received before the failure first (even if one of them failed).
      await updates.chain.catch(() => {});
      await ctx.onEvent({
        kind: "error",
        message: stderr ? `${msg} | stderr: ${stderr.slice(0, 500)}` : msg,
        ...(runtime.discoveredConfigOptions.length > 0
          ? { configOptions: runtime.discoveredConfigOptions }
          : {}),
      });
      throw err;
    } finally {
      await this.cleanupActiveRun(ctx.request.runId, permissionState, runtime.proc);
    }
  }

  private async handlePermissionRequest(
    ctx: AgentRunExecutionContext,
    state: RunPermissionState,
    params: acpV1.RequestPermissionRequest,
  ): Promise<acpV1.RequestPermissionResponse> {
    const options = Array.isArray(params.options) ? params.options : [];
    const readOnly = state.readOnly;
    const mode = state.permissionMode;
    const toolTitle = String(params.toolCall?.title ?? params.toolCall?.kind ?? "Tool execution");
    const toolKind = String(params.toolCall?.kind ?? "").toLowerCase();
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
        isReadOnlyMcpToolTitle(toolTitle);
      if (isSafeReadOnlyTool) {
        const chosen = pickAllow(false);
        if (chosen?.optionId) {
          return { outcome: { outcome: "selected", optionId: chosen.optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
      }
      const rejected = pickReject();
      if (rejected?.optionId) {
        return { outcome: { outcome: "selected", optionId: rejected.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    }

    if (mode === "full_auto" || state.alwaysAllowedKeys.has(allowKey)) {
      const chosen = pickAllow(true);
      if (chosen?.optionId) {
        return { outcome: { outcome: "selected", optionId: chosen.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    }

    if (mode === "auto_edits") {
      // Fail-closed: empty/unknown toolKind MUST require interactive human approval.
      if (isSafeAutoEditToolKind(toolKind)) {
        const chosen = pickAllow(false);
        if (chosen?.optionId) {
          return { outcome: { outcome: "selected", optionId: chosen.optionId } };
        }
      }
    }

    // Interactive approval path for "ask" mode or privileged tools under "auto_edits"
    if (ctx.onPermissionRequest) {
      const requestId = createPrefixedId("perm");
      const normalizedOptions = options
        .filter((o) => Boolean(o?.optionId))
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
        rawInput: params.toolCall?.rawInput,
        options: normalizedOptions,
        createdAt: Date.now(),
      };

      const humanDecision = await new Promise<RespondPermissionInput>((resolve) => {
        state.pendingPermissions.set(requestId, {
          requestId,
          toolKind,
          toolTitle,
          allowKey,
          resolve,
        });
        void Promise.resolve(ctx.onPermissionRequest?.(permRequest)).catch(() => {
          if (state.pendingPermissions.delete(requestId)) {
            resolve({ decision: "reject" });
          }
        });
      });

      if (humanDecision.optionId) {
        const matched = normalizedOptions.find((o) => o.optionId === humanDecision.optionId);
        if (matched?.kind === "allow_always") {
          state.alwaysAllowedKeys.add(allowKey);
        }
        return { outcome: { outcome: "selected", optionId: humanDecision.optionId } };
      }
      if (humanDecision.decision === "allow_always") {
        state.alwaysAllowedKeys.add(allowKey);
        const chosen = pickAllow(true);
        if (chosen?.optionId) {
          return { outcome: { outcome: "selected", optionId: chosen.optionId } };
        }
      } else if (humanDecision.decision === "allow_once") {
        const chosen = pickAllow(false);
        if (chosen?.optionId) {
          return { outcome: { outcome: "selected", optionId: chosen.optionId } };
        }
      }
    }

    const rejected = pickReject();
    if (rejected?.optionId) {
      return { outcome: { outcome: "selected", optionId: rejected.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  /**
   * Opens the run's provider session: forks or resumes when requested, otherwise creates one.
   * A requested fork/resume that the agent rejects falls back to a fresh session (the prompt then
   * carries the hub's fallback handoff); transport failures propagate and fail the run.
   */
  private async openOrResumeSession(
    conn: acpV1.ClientConnection,
    ctx: AgentRunExecutionContext,
    sessionParams: acpV1.NewSessionRequest,
    updates: SessionUpdateState,
  ): Promise<OpenedSession> {
    const newSession = async (
      continuity: ProviderSessionContinuity,
      fallbackReason?: string,
    ): Promise<OpenedSession> => {
      const created = await conn.agent.request("session/new", sessionParams);
      return {
        sessionId: String(created.sessionId),
        sessionRes: created,
        continuity,
        ...(fallbackReason ? { fallbackReason } : {}),
      };
    };
    const sessionIdOf = (res: unknown, fallback: string): string =>
      isRecord(res) && typeof res.sessionId === "string" && res.sessionId
        ? res.sessionId
        : fallback;

    const forkFrom = ctx.request.forkFromSessionId;
    const forkCursor = ctx.request.forkCursorId;
    if (forkFrom && forkCursor) {
      try {
        const forked = await conn.agent.request<unknown>("session/fork", {
          sessionId: forkFrom,
          cursor: forkCursor,
          ...sessionParams,
        });
        if (!isRecord(forked) || typeof forked.sessionId !== "string" || !forked.sessionId) {
          return newSession("fresh_after_fork", "session/fork response omitted sessionId");
        }
        return { sessionId: forked.sessionId, sessionRes: forked, continuity: "forked" };
      } catch (err) {
        if (!isAgentRejection(err)) throw err;
        return newSession("fresh_after_fork", describeRejection("session/fork", err));
      }
    }

    const resumeId = ctx.request.resumeProviderSessionId;
    if (!resumeId) {
      return newSession("new");
    }

    const params = { sessionId: resumeId, ...sessionParams };
    let rejection: string;
    try {
      const resumed: unknown = await conn.agent.request("session/resume", params);
      return {
        sessionId: sessionIdOf(resumed, resumeId),
        sessionRes: resumed ?? {},
        continuity: "resumed",
      };
    } catch (err) {
      if (!isAgentRejection(err)) throw err;
      rejection = describeRejection("session/resume", err);
    }

    // ACP v1 `session/load` (tried even when `loadSession` is not advertised: an agent without it
    // just rejects the request). It replays the whole history as session/update notifications
    // first; keep them out of this run, the hub already holds that history.
    updates.replayingHistory = true;
    try {
      const loaded: unknown = await conn.agent.request("session/load", params);
      return {
        sessionId: sessionIdOf(loaded, resumeId),
        sessionRes: loaded ?? {},
        continuity: "loaded",
      };
    } catch (err) {
      if (!isAgentRejection(err)) throw err;
      rejection = `${rejection}; ${describeRejection("session/load", err)}`;
    } finally {
      // Replay notifications precede the response in the stream: all of them were skipped.
      updates.replayingHistory = false;
    }

    return newSession("fresh_after_resume", rejection);
  }

  private async applySessionConfigOptions(
    conn: acpV1.ClientConnection,
    sessionId: string,
    ctx: AgentRunExecutionContext,
    initialOptions: AgentConfigOption[],
  ): Promise<AgentConfigOption[]> {
    let configOptions = initialOptions;

    // Apply requested model & provider-native ACP config options before sending the prompt
    const desiredOptions: Record<string, string> = {
      ...(ctx.request.providerOptions ?? {}),
    };
    if (ctx.request.model && ctx.request.model !== "default") {
      const modelOpt = configOptions.find((o) => o.category === "model" || o.id === "model");
      const modelConfigId = modelOpt?.id ?? "model";
      // Provider defaults must not silently override the model recorded for the run.
      if (modelConfigId !== "model") delete desiredOptions.model;
      desiredOptions[modelConfigId] = ctx.request.model;
    }

    for (const [configId, value] of Object.entries(desiredOptions)) {
      if (!value) continue;
      const currentOpt = configOptions.find((o) => o.id === configId);
      if (currentOpt?.currentValue === value) continue;
      const category = currentOpt?.category ?? configId;
      const allowedValues = currentOpt?.options.map((c) => c.value) ?? [];
      let updated: unknown;
      try {
        updated = await conn.agent.request("session/set_config_option", {
          sessionId,
          configId,
          value,
        });
      } catch (err) {
        if (!isAgentRejection(err)) throw err;
        // Older agents may only implement the dedicated setter.
        try {
          if (category === "mode") {
            await conn.agent.request("session/set_mode", { sessionId, modeId: value });
          } else if (category === "model") {
            await conn.agent.request("session/set_model", { sessionId, modelId: value });
          } else {
            throw err;
          }
        } catch (legacyError) {
          if (!isAgentRejection(legacyError)) throw legacyError;
          const rawReason =
            legacyError instanceof Error && !isJsonRpcMethodNotFound(legacyError)
              ? legacyError.message
              : err instanceof Error && !isJsonRpcMethodNotFound(err)
                ? err.message
                : undefined;
          throw new VaelError(
            "VALIDATION_ERROR",
            formatAcpOptionError("rejected", configId, value, allowedValues, rawReason),
          );
        }
        configOptions = configOptions.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt,
        );
        continue;
      }
      const next = extractSessionCapabilities(updated, { inferDefaults: false }).configOptions;
      const applied = next.find((opt) => opt.id === configId);
      if (applied?.currentValue !== value) {
        const nextAllowed = (applied?.options ?? currentOpt?.options ?? []).map((c) => c.value);
        const detail = applied?.currentValue
          ? `active value remained '${applied.currentValue}'`
          : undefined;
        throw new VaelError(
          "VALIDATION_ERROR",
          formatAcpOptionError("unconfirmed", configId, value, nextAllowed, detail),
        );
      }
      configOptions = next;
    }

    return configOptions;
  }

  private async submitPrompt(
    conn: acpV1.ClientConnection,
    sessionId: string,
    ctx: AgentRunExecutionContext,
    continuity: ProviderSessionContinuity,
    fallbackInstructions: string | undefined,
    emit: (...events: NormalizedRunEvent[]) => Promise<void>,
  ): Promise<void> {
    const fallbackContext = ctx.request.forkFallbackContextMd?.trim()
      ? ctx.request.forkFallbackContextMd
      : null;
    // A fresh session after a rejected fork gets the prior context plus this turn's delta; after
    // a rejected resume the full handoff already covers the delta.
    const effectiveDeltaContext =
      continuity === "fresh_after_fork"
        ? [fallbackContext, ctx.request.deltaContextMd]
            .filter((part): part is string => Boolean(part && part.trim().length > 0))
            .join("\n\n") || null
        : continuity === "fresh_after_resume"
          ? (fallbackContext ?? ctx.request.deltaContextMd)
          : ctx.request.deltaContextMd;

    const materializedAttachments = ctx.materializedAttachments ?? [];
    const attachmentsBlock = formatAttachedFilesPromptBlock(materializedAttachments);
    const resolvedUserPrompt = resolveInlineAttachmentTokens(
      ctx.request.prompt,
      materializedAttachments,
    );
    const userPromptWithAttachments = attachmentsBlock
      ? resolvedUserPrompt.trim().length > 0
        ? `${attachmentsBlock}\n\n${resolvedUserPrompt}`
        : `${attachmentsBlock}\n\nInspect the attached files above.`
      : resolvedUserPrompt;

    const composedPrompt = composeEffectivePrompt(userPromptWithAttachments, effectiveDeltaContext);
    const effectivePrompt = fallbackInstructions
      ? `<bot_instructions>\n${fallbackInstructions}\n</bot_instructions>\n\n${composedPrompt}`
      : composedPrompt;

    const promptRes = await conn.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: effectivePrompt }],
    });

    const promptUsage = extractUsageFromPayload(promptRes);
    if (promptUsage) {
      await emit({ kind: "usage", ...promptUsage });
    }

    // Queued behind every session update of the turn, so `finished` is always the last event.
    await emit({
      kind: "finished",
      stopReason: promptRes?.stopReason ?? "end_turn",
      providerSessionId: sessionId,
    });
  }

  private async cleanupActiveRun(
    runId: string,
    state: RunPermissionState,
    proc: AcpProcessHandle | null,
  ): Promise<void> {
    for (const entry of state.pendingPermissions.values()) {
      entry.resolve({ decision: "reject" });
    }
    state.pendingPermissions.clear();
    this.activeRuns.delete(runId);
    await proc?.dispose(2_000);
  }

  async probe(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
    onProgress?: (progress: AgentSetupProgress) => void,
    options?: { signal?: AbortSignal },
  ): Promise<AgentProbeResult> {
    if (options?.signal?.aborted) {
      throw new VaelError("INTERNAL_ERROR", `Probe cancelled for '${agentId}'`, {
        reason: "cancelled",
        agentId,
      });
    }

    let launch: Awaited<ReturnType<AcpRegistryManager["resolveLaunchSpec"]>>;
    try {
      launch = await this.registry.resolveLaunchSpec(agentId, overrides);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isNotInstalled =
        err instanceof VaelError &&
        err.code === "NOT_FOUND" &&
        isRecord(err.details) &&
        err.details.reason === "not_installed";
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

    let streamedModels: string[] = [];
    let streamedOptions: AgentConfigOption[] = [];
    let streamedCommands: AgentSlashCommand[] = [];
    let notifyUpdateArrived: (() => void) | null = null;
    const runtime: { proc: AcpProcessHandle | null; discoveredConfigOptions: AgentConfigOption[] } =
      {
        proc: null,
        discoveredConfigOptions: [],
      };

    const isPackageRunner = launch.command === "npx" || launch.command === "uvx";
    const initIdleTimeoutMs = isPackageRunner ? 120_000 : 30_000;
    const probeStallGraceMs = 5_000;
    // Emit npm HTTP progress logs on stderr (never stdout, keeping ACP JSON-RPC clean) so
    // cold npx downloads reset the initialize idle watchdog instead of timing out silently.
    const packageRunnerEnv = launch.command === "npx" ? { npm_config_loglevel: "http" } : undefined;
    let lastActivityAt = Date.now();
    let lastStderrLine: string | null = null;
    let probeHeartbeat: ReturnType<typeof setInterval> | null = null;

    if (onProgress) {
      onProgress({
        agentId,
        stage: "probing",
        message: isPackageRunner
          ? `Probing ${agentId} via ACP (preparing ${launch.command} package)`
          : `Probing ${agentId} via ACP`,
        detail: null,
        stalled: false,
        stallDeadlineAt: null,
        cancellable: true,
      });
      probeHeartbeat = setInterval(() => {
        const now = Date.now();
        const idleMs = now - lastActivityAt;
        const stalled = idleMs >= probeStallGraceMs;
        const remainingSec = Math.max(1, Math.ceil((initIdleTimeoutMs - idleMs) / 1_000));
        onProgress({
          agentId,
          stage: "probing",
          message: isPackageRunner
            ? `Probing ${agentId} via ACP (preparing ${launch.command} package)`
            : `Probing ${agentId} via ACP`,
          detail: stalled
            ? `Waiting for agent response (${Math.floor(idleMs / 1_000)}s idle · timing out in ${remainingSec}s)`
            : lastStderrLine,
          stalled,
          stalledForMs: stalled ? idleMs : 0,
          stallDeadlineAt: stalled ? lastActivityAt + initIdleTimeoutMs : null,
          cancellable: true,
        });
      }, 1_000);
      probeHeartbeat.unref();
    }

    try {
      const acp = await createAcpConnection({
        command: launch.command,
        args: launch.args,
        envOverrides: [launch.env, packageRunnerEnv, overrides?.hostEnv],
        clientInfo: { name: `${BRAND.cli}-probe`, version: "0.1.0" },
        clientCapabilities: {
          elicitation: { form: {}, url: {} },
        },
        // Resettable idle timeout so slow cold npx/uvx downloads stay alive while producing output
        initializeTimeoutMs: initIdleTimeoutMs,
        initializeResetOnStderr: true,
        initializeTimeoutMessage: `ACP initialize probe timed out after ${Math.round(initIdleTimeoutMs / 1_000)}s of inactivity`,
        spawnErrorMessage: `Failed to spawn '${launch.command}'`,
        disposeGraceMs: 1_500,
        signal: options?.signal,
        onStderr: (chunk) => {
          lastActivityAt = Date.now();
          const lines = chunk
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          const newest = lines[lines.length - 1];
          if (newest) {
            lastStderrLine = newest.slice(0, 140);
            onProgress?.({
              agentId,
              stage: "probing",
              message: isPackageRunner
                ? `Probing ${agentId} via ACP (preparing ${launch.command} package)`
                : `Probing ${agentId} via ACP`,
              detail: lastStderrLine,
              stalled: false,
              stalledForMs: 0,
              stallDeadlineAt: null,
              cancellable: true,
            });
          }
        },
        // Capture asynchronous config_option_update & available_commands_update emitted right after session/new
        onSessionUpdate: ({ update }) => {
          lastActivityAt = Date.now();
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
        },
        onConnected: (handle) => {
          runtime.proc = handle;
        },
      });

      if (probeHeartbeat) {
        clearInterval(probeHeartbeat);
        probeHeartbeat = null;
      }

      const { authMethods, supportsLogout } = acp.capabilities;
      // Attempt a lightweight session/new to discover models, ACP configOptions & slash commands
      let models: string[] = [...acp.capabilities.models];
      let configOptions: AgentConfigOption[] = [...acp.capabilities.configOptions];
      let commands: AgentSlashCommand[] = [...acp.capabilities.commands];
      let status: AgentProbeResult["status"] = "ready";
      let probeNote: string | null = null;

      let sessionTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        const sessionPromise = acp.connection.agent.request("session/new", {
          cwd: os.tmpdir(),
          mcpServers: [],
        });
        const sessionTimeout = new Promise<never>((_, reject) => {
          sessionTimer = setTimeout(
            () => reject(new Error("session/new discovery timeout")),
            15_000,
          );
        });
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

        const mergedOptions =
          streamedOptions.length > 0 ? streamedOptions : initialCaps.configOptions;
        const mergedModels = Array.from(
          new Set([...models, ...initialCaps.models, ...streamedModels]),
        );
        models = mergedModels;
        if (mergedOptions.length > 0) {
          configOptions = mergedOptions;
        }
        if (streamedCommands.length > 0) {
          commands = streamedCommands;
        } else if (initialCmds.length > 0) {
          commands = initialCmds;
        }
      } catch (sessionErr) {
        const errMsg = sessionErr instanceof Error ? sessionErr.message : String(sessionErr);
        if (isAuthRequiredError(sessionErr, authMethods.length > 0)) {
          status = "auth_required";
          probeNote = errMsg;
        } else {
          probeNote = errMsg;
        }
      } finally {
        if (sessionTimer) {
          clearTimeout(sessionTimer);
        }
      }

      return {
        agentId,
        status,
        protocolVersion: acp.capabilities.protocolVersion,
        agentName: acp.capabilities.agentName,
        agentVersion: acp.capabilities.agentVersion,
        authMethods,
        supportsLogout,
        models,
        configOptions,
        commands,
        error: probeNote,
      };
    } catch (err) {
      if (probeHeartbeat) {
        clearInterval(probeHeartbeat);
        probeHeartbeat = null;
      }
      if (
        options?.signal?.aborted ||
        (err instanceof VaelError && isRecord(err.details) && err.details.reason === "cancelled")
      ) {
        throw new VaelError("INTERNAL_ERROR", `Probe cancelled for '${agentId}'`, {
          reason: "cancelled",
          agentId,
        });
      }
      const stderr = runtime.proc?.getStderr().trim() ?? "";
      const msg = err instanceof Error ? err.message : String(err);
      const stderrExcerpt = stderr ? ` | stderr: ${stderr.slice(-500)}` : "";
      const customCmdHint = isPackageRunner
        ? " (Tip: if this CLI is already installed locally, set Advanced -> Custom Command to invoke it directly.)"
        : "";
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
        error: `${msg}${stderrExcerpt}${customCmdHint}`,
      };
    } finally {
      await runtime.proc?.dispose(1_500);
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

    const runtime: { proc: AcpProcessHandle | null; flow: ActiveAuthFlow | null } = {
      proc: null,
      flow: null,
    };

    try {
      const acp = await createAcpConnection({
        command: launch.command,
        args: launch.args,
        envOverrides: [launch.env, input.hostEnv],
        clientInfo: { name: `${BRAND.cli}-auth`, version: "0.1.0" },
        initializeTimeoutMs: 45_000,
        initializeResetOnStderr: true,
        initializeTimeoutMessage: "ACP auth initialization timed out after 45s of inactivity",
        clientCapabilities: {
          elicitation: { form: {}, url: {} },
        },
        spawnErrorMessage: `Failed to spawn '${launch.command}' for auth`,
        disposeGraceMs: 1_500,
        onStderr: (_chunk, tail) => {
          const detected = extractLoopbackOAuthUrlFromText(tail);
          if (detected && detected.url !== currentState.detectedUrl) {
            if (runtime.flow) {
              runtime.flow.loopbackTarget = detected.loopbackTarget;
            }
            emit({
              status: "awaiting_input",
              detectedUrl: detected.url,
              loopbackTarget: detected.loopbackTarget,
              message: `Open the sign-in link in your browser to finish ${input.methodName}.`,
            });
          }
        },
        configureClient: (clientApp) => {
          // Handle ACP interactive elicitation/create (both URL OAuth & Form JSON-Schema inputs).
          // Pass a passthrough parser as 2nd arg so v2/extension shapes bypass strict v1 schema parsing.
          clientApp.onRequest(
            "elicitation/create",
            (raw: unknown) => raw,
            async (reqCtx) => {
              const p = isRecord(reqCtx.params) ? reqCtx.params : {};
              const mode = p.mode === "url" ? "url" : "form";
              const message =
                typeof p.message === "string"
                  ? p.message
                  : `Input required for ${input.methodName}`;
              const url = typeof p.url === "string" ? p.url : null;
              const fields = mode === "form" ? extractElicitationFields(p.requestedSchema) : [];
              const requestId =
                typeof p.elicitationId === "string" ? p.elicitationId : createPrefixedId("elc");

              const resolvedUrl = url ?? currentState.detectedUrl;
              const loopbackTarget = resolvedUrl
                ? (extractLoopbackRedirectTarget(resolvedUrl) ??
                  runtime.flow?.loopbackTarget ??
                  null)
                : (runtime.flow?.loopbackTarget ?? null);
              if (runtime.flow) {
                runtime.flow.loopbackTarget = loopbackTarget;
              }

              const userResp = await new Promise<RespondAuthElicitationInput>((resolve) => {
                if (runtime.flow) {
                  runtime.flow.resolveElicitation = resolve;
                  runtime.flow.elicitationMode = mode;
                }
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

              if (runtime.flow) {
                runtime.flow.resolveElicitation = null;
                runtime.flow.elicitationMode = null;
              }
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
        },
        onConnected: (handle) => {
          runtime.proc = handle;
          emit({});
          const activeFlow: ActiveAuthFlow = {
            dispose: () => handle.dispose(1_500),
            resolveElicitation: null,
            elicitationMode: null,
            loopbackTarget: null,
            cancelled: false,
          };
          runtime.flow = activeFlow;
          this.activeAuthFlows.set(input.sessionId, activeFlow);
        },
      });

      const isV2 = acp.capabilities.protocolVersion?.startsWith("2") ?? false;
      const primaryMethod = isV2 ? "auth/login" : "authenticate";
      const fallbackMethod = isV2 ? "authenticate" : "auth/login";

      try {
        await acp.connection.agent.request<unknown>(primaryMethod, {
          methodId: input.methodId,
        });
      } catch (firstErr) {
        if (isJsonRpcMethodNotFound(firstErr)) {
          await acp.connection.agent.request<unknown>(fallbackMethod, {
            methodId: input.methodId,
          });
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
      if (!runtime.proc) {
        throw err;
      }
      const stderr = runtime.proc.getStderr().trim();
      const msg = err instanceof Error ? err.message : String(err);
      const wasCancelled = currentState.status === "cancelled" || runtime.flow?.cancelled === true;
      emit({
        status: wasCancelled ? "cancelled" : "error",
        detectedUrl: currentState.detectedUrl,
        elicitation: null,
        error: wasCancelled ? null : stderr ? `${msg} | ${stderr.slice(0, 300)}` : msg,
      });
      return currentState;
    } finally {
      this.activeAuthFlows.delete(input.sessionId);
      await runtime.proc?.dispose(1_500);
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
    flow.cancelled = true;
    if (flow.resolveElicitation) {
      flow.resolveElicitation({ action: "cancel" });
    }
    this.activeAuthFlows.delete(sessionId);
    await flow.dispose();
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
    const acp = await createAcpConnection({
      command: launch.command,
      args: launch.args,
      envOverrides: [launch.env, overrides?.hostEnv],
      clientInfo: { name: `${BRAND.cli}-auth`, version: "0.1.0" },
      initializeTimeoutMs: 30_000,
      initializeResetOnStderr: true,
      initializeTimeoutMessage: "ACP logout initialization timed out after 30s of inactivity",
      clientCapabilities: {},
      spawnErrorMessage: `Failed to spawn '${launch.command}' for logout`,
      disposeGraceMs: 1_500,
    });
    try {
      // ACP v2 names it `auth/logout`, v1 `logout`. `auth/logout` stays first (agents that
      // negotiate v1 but only implement `auth/logout` exist and may ignore unknown methods);
      // spec-compliant v1 agents answer -32601 and get `logout`.
      try {
        await acp.connection.agent.request<unknown>("auth/logout", {});
      } catch (err) {
        if (!isJsonRpcMethodNotFound(err)) throw err;
        await acp.connection.agent.request<unknown>("logout", {});
      }
    } finally {
      await acp.dispose(1_500);
    }
  }

  async respondPermission(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<void> {
    const active = this.activeRuns.get(runId);
    const entry = active?.permissionState.pendingPermissions.get(requestId);
    if (!active || !entry) {
      throw new VaelError(
        "NOT_FOUND",
        `No pending permission request '${requestId}' for run '${runId}'`,
      );
    }
    active.permissionState.pendingPermissions.delete(requestId);
    entry.resolve(response);
  }

  async updatePermissionMode(
    runId: string,
    permissionMode: PermissionMode,
  ): Promise<{ autoApprovedRequestIds: string[] }> {
    const active = this.activeRuns.get(runId);
    if (!active) {
      return { autoApprovedRequestIds: [] };
    }
    const state = active.permissionState;
    if (state.readOnly) {
      throw new VaelError("CONFLICT", "Cannot change permission mode on a read-only run");
    }
    state.permissionMode = permissionMode;

    const autoApprovedRequestIds: string[] = [];
    for (const [requestId, entry] of [...state.pendingPermissions.entries()]) {
      if (permissionMode === "full_auto") {
        state.pendingPermissions.delete(requestId);
        entry.resolve({ decision: "allow_always" });
        autoApprovedRequestIds.push(requestId);
      } else if (permissionMode === "auto_edits" && isSafeAutoEditToolKind(entry.toolKind)) {
        state.pendingPermissions.delete(requestId);
        entry.resolve({ decision: "allow_once" });
        autoApprovedRequestIds.push(requestId);
      }
    }
    return { autoApprovedRequestIds };
  }

  async cancel(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (!active) return;
    for (const entry of active.permissionState.pendingPermissions.values()) {
      entry.resolve({ decision: "reject" });
    }
    active.permissionState.pendingPermissions.clear();
    this.activeRuns.delete(runId);

    // Give cooperative ACP agents a short grace window to checkpoint their session via
    // `session/cancel` before tearing down the process.
    if (active.requestCancel) {
      await active.requestCancel().catch(() => {});
      if (active.promptDone) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          active.promptDone.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_200);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
    }

    await active.dispose();
  }

  private utilityPoolKey(
    agentId: string,
    command: string,
    args: readonly string[],
    launchEnv: Record<string, string> | undefined,
    hostEnv: Record<string, string> | undefined,
  ): string {
    const hash = crypto.createHash("sha256");
    hash.update(agentId);
    hash.update("\0");
    hash.update(command);
    hash.update("\0");
    hash.update(JSON.stringify(args));
    hash.update("\0");
    const sortedEnv = (env?: Record<string, string>) =>
      env
        ? Object.keys(env)
            .sort()
            .map((k) => [k, env[k]])
        : [];
    hash.update(JSON.stringify(sortedEnv(launchEnv)));
    hash.update("\0");
    hash.update(JSON.stringify(sortedEnv(hostEnv)));
    return hash.digest("hex");
  }

  private async evictUtilityConnection(poolKey: string): Promise<void> {
    const entry = this.utilityPool.get(poolKey);
    if (!entry) return;
    this.utilityPool.delete(poolKey);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.activeSessionId = null;
    entry.onUpdate = null;
    await entry.acp.dispose(1_500).catch(() => {});
  }

  private async closeUtilitySession(acp: AcpConnection, sessionId: string): Promise<void> {
    if (!supportsSessionClose(acp.initResponse)) return;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        acp.connection.agent.request<unknown>("session/close", { sessionId }).catch(() => {}),
        new Promise<void>((resolve) => {
          closeTimer = setTimeout(resolve, 1_000);
          closeTimer.unref();
        }),
      ]);
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
    }
  }

  private armUtilityIdleTimer(poolKey: string, entry: PooledUtilityConnection): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.utilityIdleTtlMs <= 0) {
      void this.evictUtilityConnection(poolKey);
      return;
    }
    entry.idleTimer = setTimeout(() => {
      if (this.utilityPool.get(poolKey) === entry && entry.onUpdate === null) {
        void this.evictUtilityConnection(poolKey);
      }
    }, this.utilityIdleTtlMs);
    entry.idleTimer.unref();
  }

  private async applyUtilityConfigOptions(
    conn: acpV1.ClientConnection,
    sessionId: string,
    model: string | null | undefined,
    providerOptions: Record<string, string> | undefined,
    initialOptions: AgentConfigOption[],
  ): Promise<void> {
    const desiredOptions: Record<string, string> = { ...(providerOptions ?? {}) };
    if (model && model !== "default") {
      const modelOpt = initialOptions.find((o) => o.category === "model" || o.id === "model");
      const modelConfigId = modelOpt?.id ?? "model";
      if (modelConfigId !== "model") delete desiredOptions.model;
      desiredOptions[modelConfigId] = model;
    }

    for (const [configId, value] of Object.entries(desiredOptions)) {
      if (!value) continue;
      const currentOpt = initialOptions.find((o) => o.id === configId);
      if (currentOpt?.currentValue === value) continue;
      const category = currentOpt?.category ?? configId;
      try {
        await conn.agent.request("session/set_config_option", {
          sessionId,
          configId,
          value,
        });
      } catch (err) {
        if (!isAgentRejection(err)) throw err;
        // Best-effort fallback for older ACP v1 adapters; ignore rejected utility hints.
        if (category === "model") {
          await conn.agent
            .request("session/set_model", { sessionId, modelId: value })
            .catch(() => {});
        } else if (category === "mode") {
          await conn.agent
            .request("session/set_mode", { sessionId, modeId: value })
            .catch(() => {});
        }
      }
    }
  }

  /**
   * Stateless, tool-less ACP text completion running in an isolated empty directory with zero
   * MCP servers and a short-TTL warm process pool. Designed for lightweight control-plane
   * utilities (e.g. dynamic task titles, repo summaries) without touching task runs or workspaces.
   */
  async completeText(
    input: NodeCompleteTextRequest,
    options?: { signal?: AbortSignal },
  ): Promise<NodeCompleteTextResult> {
    if (options?.signal?.aborted) {
      throw new VaelError("INTERNAL_ERROR", "Utility completion aborted before start");
    }

    const launch = await this.registry.resolveLaunchSpec(input.agentId, {
      commandOverride: input.commandOverride,
      argsOverride: input.argsOverride,
    });
    const poolKey = this.utilityPoolKey(
      input.agentId,
      launch.command,
      launch.args,
      launch.env,
      input.hostEnv,
    );
    const timeoutMs = Math.max(2_000, input.timeoutMs ?? DEFAULT_UTILITY_TIMEOUT_MS);
    const maxOutputChars = Math.max(64, input.maxOutputChars ?? DEFAULT_UTILITY_MAX_OUTPUT_CHARS);
    const effectiveModel = input.model?.trim() || "default";

    return this.utilityLock.withLock(poolKey, async () => {
      if (options?.signal?.aborted) {
        throw new VaelError("INTERNAL_ERROR", "Utility completion aborted");
      }

      mkdirSync(this.utilityCwd, { recursive: true });

      let entry = this.utilityPool.get(poolKey);
      if (entry && (entry.acp.child.exitCode !== null || entry.acp.child.killed)) {
        await this.evictUtilityConnection(poolKey);
        entry = undefined;
      }

      if (entry?.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }

      if (!entry) {
        const createdEntry: PooledUtilityConnection = {
          acp: undefined as unknown as AcpConnection,
          idleTimer: null,
          activeSessionId: null,
          onUpdate: null,
        };
        const acp = await createAcpConnection({
          command: launch.command,
          args: launch.args,
          cwd: this.utilityCwd,
          envOverrides: [launch.env, input.hostEnv],
          clientInfo: {
            name: BRAND.nodeBin,
            version: "0.1.0",
          },
          initializeTimeoutMs: Math.min(timeoutMs, 30_000),
          initializeResetOnStderr: true,
          initializeTimeoutMessage: `Utility ACP initialization timed out for '${input.agentId}'`,
          // Advertise structured notices so ACP agents route warnings/notices out-of-band
          // instead of falling back to injecting them as assistant `agent_message_chunk` text.
          clientCapabilities: {
            session: {
              notices: {},
            },
          },
          spawnErrorMessage: `Failed to spawn ACP agent '${input.agentId}' for utility completion`,
          disposeGraceMs: 1_500,
          signal: options?.signal,
          onSessionUpdate: ({ sessionId: updateSessionId, update }) => {
            if (!createdEntry.onUpdate) return;
            if (
              createdEntry.activeSessionId !== null &&
              updateSessionId !== null &&
              updateSessionId !== createdEntry.activeSessionId
            ) {
              return;
            }
            createdEntry.onUpdate(update);
          },
          configureClient: (clientApp) => {
            // Hard-block all tool execution in stateless utility completions.
            clientApp.onRequest("session/request_permission", async (reqCtx) => {
              const opts = Array.isArray(reqCtx.params.options) ? reqCtx.params.options : [];
              const reject =
                opts.find((o) => o.kind === "reject_once") ??
                opts.find((o) => o.kind === "reject_always");
              if (reject?.optionId) {
                return { outcome: { outcome: "selected", optionId: reject.optionId } };
              }
              return { outcome: { outcome: "cancelled" } };
            });
          },
        });
        createdEntry.acp = acp;
        this.utilityPool.set(poolKey, createdEntry);
        entry = createdEntry;
      }

      const normalizer = new SessionUpdateNormalizer();
      let collected = "";
      let sessionId: string | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onAbort: (() => void) | null = null;

      try {
        const work = async (): Promise<void> => {
          const created = await entry.acp.connection.agent.request("session/new", {
            cwd: this.utilityCwd,
            mcpServers: [],
          });
          sessionId = String(created.sessionId);
          const initialCaps = extractSessionCapabilities(created, { inferDefaults: false });
          await this.applyUtilityConfigOptions(
            entry.acp.connection,
            sessionId,
            effectiveModel,
            input.providerOptions,
            initialCaps.configOptions,
          );

          // Collect assistant deltas strictly during the `session/prompt` turn for this sessionId,
          // preventing setup-phase or stale pooled-session updates from polluting output.
          entry.activeSessionId = sessionId;
          entry.onUpdate = (update) => {
            if (collected.length >= maxOutputChars) return;
            const normalized = normalizer.normalize(update);
            for (const ev of normalized) {
              if (ev.kind === "delta" && ev.channel === "assistant") {
                const remaining = maxOutputChars - collected.length;
                if (remaining > 0) {
                  collected += ev.text.slice(0, remaining);
                }
              }
            }
          };

          try {
            await entry.acp.connection.agent.request("session/prompt", {
              sessionId,
              prompt: [{ type: "text", text: input.prompt }],
            });
          } finally {
            entry.onUpdate = null;
            entry.activeSessionId = null;
          }
        };

        const guard = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new VaelError(
                "INTERNAL_ERROR",
                `Utility completion timed out after ${timeoutMs}ms for '${input.agentId}'`,
              ),
            );
          }, timeoutMs);
          timer.unref();
          if (options?.signal) {
            onAbort = () => reject(new VaelError("INTERNAL_ERROR", "Utility completion aborted"));
            if (options.signal.aborted) {
              onAbort();
            } else {
              options.signal.addEventListener("abort", onAbort, { once: true });
            }
          }
        });

        await Promise.race([work(), guard]);
        entry.onUpdate = null;
        entry.activeSessionId = null;
        if (sessionId) {
          await this.closeUtilitySession(entry.acp, sessionId);
        }
        this.armUtilityIdleTimer(poolKey, entry);
        return {
          text: collected.trim(),
          agentId: input.agentId,
          model: effectiveModel,
        };
      } catch (err) {
        entry.onUpdate = null;
        entry.activeSessionId = null;
        if (sessionId) {
          await entry.acp.connection.agent.notify("session/cancel", { sessionId }).catch(() => {});
        }
        // Evict tainted/timed-out connections rather than reusing unknown protocol state.
        await this.evictUtilityConnection(poolKey);
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        if (options?.signal && onAbort) {
          options.signal.removeEventListener("abort", onAbort);
        }
      }
    });
  }

  /** Tears down all warm utility ACP child processes (called on node shutdown). */
  async disposeUtilityPool(): Promise<void> {
    const keys = [...this.utilityPool.keys()];
    await Promise.all(keys.map((key) => this.evictUtilityConnection(key)));
  }
}
