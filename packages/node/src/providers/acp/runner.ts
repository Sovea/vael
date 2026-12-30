import crypto from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  type ElicitationOption,
  formatAcpOptionError,
  isReadOnlyMcpToolTitle,
  type NodeCompleteTextRequest,
  type NodeCompleteTextResult,
  type NodeMcpServerSpec,
  type NormalizedRunEvent,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  type PermissionMode,
  type ProviderSessionContinuity,
  type RelayAuthCallbackResult,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
  type RespondRunElicitationInput,
  type RunElicitationField,
  readBrandEnv,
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
  /** True once any content/tool/usage/cursor event has been queued for this turn. */
  emittedBodyEvent: boolean;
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

function parseElicitationEnumOptions(raw: unknown): ElicitationOption[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ElicitationOption[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      out.push({ value: item, label: item });
    } else if (isRecord(item) && typeof item.const === "string") {
      const title = typeof item.title === "string" && item.title.trim() ? item.title : item.const;
      const description =
        typeof item.description === "string" && item.description.trim() ? item.description : null;
      out.push({
        value: item.const,
        label: title,
        ...(description ? { description } : {}),
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

const VALID_ELICITATION_FORMATS = new Set(["email", "uri", "date", "date-time"]);

/**
 * Parses an ACP/MCP `requestedSchema` JSON Schema object into Vael's normalized
 * {@link RunElicitationField} descriptors, supporting text, number/integer, boolean,
 * untitled/titled single-select (`enum` / `oneOf`), and untitled/titled multi-select
 * (`type: "array"` with `items.enum` / `items.anyOf`).
 */
export function extractRunElicitationFields(schema: unknown): RunElicitationField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const props = schema.properties;
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const fields: RunElicitationField[] = [];
  for (const [name, def] of Object.entries(props)) {
    if (!isRecord(def)) continue;
    const rawType = typeof def.type === "string" ? def.type : "string";
    const singleOptions =
      parseElicitationEnumOptions(def.oneOf) ?? parseElicitationEnumOptions(def.enum);
    const itemsRec = isRecord(def.items) ? def.items : null;
    const multiOptions = itemsRec
      ? (parseElicitationEnumOptions(itemsRec.anyOf) ??
        parseElicitationEnumOptions(itemsRec.oneOf) ??
        parseElicitationEnumOptions(itemsRec.enum))
      : undefined;

    const type: RunElicitationField["type"] =
      rawType === "array"
        ? "multiselect"
        : singleOptions
          ? "enum"
          : rawType === "integer"
            ? "integer"
            : rawType === "number"
              ? "number"
              : rawType === "boolean"
                ? "boolean"
                : "string";

    const title = typeof def.title === "string" && def.title.trim() ? def.title : name;
    const description = typeof def.description === "string" ? def.description : null;
    const format =
      typeof def.format === "string" && VALID_ELICITATION_FORMATS.has(def.format)
        ? (def.format as NonNullable<RunElicitationField["format"]>)
        : null;
    const secret = def.format === "password" || def.writeOnly === true;

    let defaultValue: RunElicitationField["defaultValue"];
    if (type === "multiselect" && Array.isArray(def.default)) {
      defaultValue = def.default.filter((x): x is string => typeof x === "string");
    } else if (
      typeof def.default === "string" ||
      typeof def.default === "number" ||
      typeof def.default === "boolean"
    ) {
      defaultValue = def.default;
    }

    const numOrNull = (val: unknown): number | null =>
      typeof val === "number" && Number.isFinite(val) ? val : null;
    const nonNegIntOrNull = (val: unknown): number | null =>
      typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : null;

    fields.push({
      name,
      title,
      description,
      type,
      required: requiredSet.has(name),
      secret,
      format,
      minLength: nonNegIntOrNull(def.minLength),
      maxLength: nonNegIntOrNull(def.maxLength),
      pattern: typeof def.pattern === "string" ? def.pattern : null,
      minimum: numOrNull(def.minimum),
      maximum: numOrNull(def.maximum),
      minItems: nonNegIntOrNull(def.minItems),
      maxItems: nonNegIntOrNull(def.maxItems),
      options: type === "multiselect" ? multiOptions : singleOptions,
      defaultValue,
    });
  }
  return fields;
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

function buildMcpServersFromSpecs(specs: readonly NodeMcpServerSpec[]): acpV1.McpServer[] {
  return specs.map((s) => ({
    type: "stdio" as const,
    name: s.name,
    command: s.command,
    args: s.args,
    env: Object.entries(s.env).map(([name, value]) => ({ name, value })),
  }));
}

const EPHEMERAL_RUN_ENV_KEYS = new Set(["VAEL_RUN_ID", "VAEL_DISPATCH_ID", "VAEL_RUN_TOKEN"]);

function isEphemeralRunEnvKey(key: string): boolean {
  if (EPHEMERAL_RUN_ENV_KEYS.has(key)) return true;
  if (BRAND.envPrefix !== "VAEL_" && key.startsWith(BRAND.envPrefix)) {
    const suffix = key.slice(BRAND.envPrefix.length);
    return suffix === "RUN_ID" || suffix === "DISPATCH_ID" || suffix === "RUN_TOKEN";
  }
  return false;
}

function stripEphemeralRunEnv(env: Record<string, string> | undefined): Record<string, string> {
  if (!env) return {};
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (isEphemeralRunEnvKey(k)) continue;
    clean[k] = v;
  }
  return clean;
}

interface PreparedPooledMcpServers {
  activeRunToken: string | null;
  hasVaelTokenArg: boolean;
  normalizedSignature: string;
  buildSpecs: (tokenFilePath: string | null) => NodeMcpServerSpec[];
}

function isInternalVaelMcpName(name: string): boolean {
  return name === BRAND.mcpServerName || name === "vael";
}

function prepareMcpServersForPooling(
  specs: readonly NodeMcpServerSpec[],
  useDynamicTokenFile: boolean,
): PreparedPooledMcpServers {
  let activeRunToken: string | null = null;
  let hasVaelTokenArg = false;

  const normalizedForHash = specs.map((s) => {
    const sortedEnv = Object.keys(s.env)
      .sort()
      .map((k) => [k, s.env[k]]);
    if (!isInternalVaelMcpName(s.name)) {
      return { name: s.name, command: s.command, args: s.args, env: sortedEnv };
    }
    const normalizedArgs: string[] = [];
    for (let i = 0; i < s.args.length; i += 1) {
      const arg = s.args[i];
      const next = s.args[i + 1];
      if (arg === "--run-token" && next !== undefined) {
        activeRunToken = next;
        hasVaelTokenArg = true;
        normalizedArgs.push("--run-token-file", "<dynamic>");
        i += 1;
        continue;
      }
      if (arg !== undefined) normalizedArgs.push(arg);
    }
    return { name: s.name, command: s.command, args: normalizedArgs, env: sortedEnv };
  });

  const buildSpecs = (tokenFilePath: string | null): NodeMcpServerSpec[] => {
    if (!useDynamicTokenFile || !hasVaelTokenArg || !tokenFilePath) {
      return [...specs];
    }
    return specs.map((s) => {
      if (!isInternalVaelMcpName(s.name)) return s;
      const rewrittenArgs: string[] = [];
      for (let i = 0; i < s.args.length; i += 1) {
        const arg = s.args[i];
        const next = s.args[i + 1];
        if (arg === "--run-token" && next !== undefined) {
          rewrittenArgs.push("--run-token-file", tokenFilePath);
          i += 1;
          continue;
        }
        if (arg !== undefined) rewrittenArgs.push(arg);
      }
      return { ...s, args: rewrittenArgs };
    });
  };

  return {
    activeRunToken,
    hasVaelTokenArg,
    normalizedSignature: JSON.stringify(normalizedForHash),
    buildSpecs,
  };
}

function parseNonNegativeIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

interface PendingPermissionEntry {
  requestId: string;
  toolKind: string;
  toolTitle: string;
  allowKey: string;
  resolve: (resp: RespondPermissionInput) => void;
}

interface PendingElicitationEntry {
  requestId: string;
  elicitationId: string | null;
  resolve: (resp: RespondRunElicitationInput) => void;
}

interface RunPermissionState {
  readOnly: boolean;
  permissionMode: PermissionMode;
  alwaysAllowedKeys: Set<string>;
  pendingPermissions: Map<string, PendingPermissionEntry>;
}

const INTERACTIVE_QUESTION_TOOL_RE =
  /(?:^|[\s:./_-])(ask[_-]?question|ask[_-]?user(?:[_-]?question)?|request[_-]?user[_-]?input)(?:$|[\s:./_-])/i;

function isInteractiveQuestionTool(toolTitle: string, toolKind: string): boolean {
  return (
    INTERACTIVE_QUESTION_TOOL_RE.test(toolTitle) || INTERACTIVE_QUESTION_TOOL_RE.test(toolKind)
  );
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
  pendingElicitations: Map<string, PendingElicitationEntry>;
  cancelled: boolean;
  /** Sends a cooperative ACP `session/cancel` notification once a session is open. */
  requestCancel?: () => Promise<void>;
  /** Resolves once the in-flight `session/prompt` completes or exits. */
  promptDone?: Promise<void>;
}

interface InteractiveTurnBinding {
  ctx: AgentRunExecutionContext;
  permissionState: RunPermissionState;
  pendingElicitations: Map<string, PendingElicitationEntry>;
  updates: SessionUpdateState;
  emit: (...events: NormalizedRunEvent[]) => Promise<void>;
}

function botReplyMetadata(ctx: AgentRunExecutionContext, acp: AcpConnection) {
  return ctx.request.botReplyPhases
    ? { replyMode: acp.clientCapabilities._meta ? ("phased" as const) : ("unphased" as const) }
    : {};
}

interface PooledInteractiveSession {
  poolKey: string;
  taskId: string;
  sessionId: string;
  acp: AcpConnection;
  tokenFilePath: string | null;
  configOptions: AgentConfigOption[];
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUsedAt: number;
  turnSlot: { current: InteractiveTurnBinding | null };
  exitTracker: { pgid: number; tokenFilePath: string | null } | null;
}

const parkedInteractiveExitTrackers = new Set<{ pgid: number; tokenFilePath: string | null }>();
let parkedExitHookInstalled = false;

function ensureParkedExitHook(): void {
  if (parkedExitHookInstalled) return;
  parkedExitHookInstalled = true;
  process.once("exit", () => {
    for (const tracker of parkedInteractiveExitTrackers) {
      try {
        if (process.platform !== "win32") {
          process.kill(-tracker.pgid, "SIGTERM");
        } else {
          process.kill(tracker.pgid, "SIGTERM");
        }
      } catch {
        // Process already exited
      }
      if (tracker.tokenFilePath) {
        try {
          rmSync(tracker.tokenFilePath, { force: true });
        } catch {
          // Ignore cleanup errors on exit
        }
      }
    }
    parkedInteractiveExitTrackers.clear();
  });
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
const DEFAULT_INTERACTIVE_IDLE_TTL_MS = 180_000;
const DEFAULT_INTERACTIVE_POOL_MAX_SIZE = 4;

export interface AcpAgentAdapterOptions {
  /** Empty isolated directory used as cwd for stateless utility completions. */
  utilityCwd?: string;
  /** Idle TTL before a warm utility ACP process is disposed (default: 90s). */
  utilityIdleTtlMs?: number;
  /** Idle TTL before a warm interactive ACP session is disposed (default: 180s; 0 disables). */
  interactiveIdleTtlMs?: number;
  /** Maximum concurrent warm interactive ACP sessions kept idle in LRU cache (default: 4; 0 disables). */
  interactivePoolMaxSize?: number;
  /** Private directory used to store per-session 0600 dynamic MCP run-token files. */
  mcpTokenDir?: string;
}

export class AcpAgentAdapter implements AgentRuntimeAdapter {
  readonly id = "acp";
  private readonly registry: AcpRegistryManager;
  private readonly utilityCwd: string;
  private readonly utilityIdleTtlMs: number;
  private readonly interactiveIdleTtlMs: number;
  private readonly interactivePoolMaxSize: number;
  private readonly mcpTokenDir: string;
  private readonly activeRuns = new Map<string, ActiveAcpProcess>();
  private readonly activeAuthFlows = new Map<string, ActiveAuthFlow>();
  private readonly utilityPool = new Map<string, PooledUtilityConnection>();
  private readonly utilityLock = new KeyedAsyncLock();
  private readonly activeUtilityCalls = new Set<Promise<unknown>>();
  private readonly pendingUtilityDisposals = new Set<Promise<void>>();
  private readonly interactivePool = new Map<string, PooledInteractiveSession>();
  private readonly pendingInteractiveDisposals = new Set<Promise<void>>();
  private readonly taskSessionGeneration = new Map<string, number>();

  constructor(registry: AcpRegistryManager, options?: AcpAgentAdapterOptions) {
    this.registry = registry;
    this.utilityCwd = options?.utilityCwd ?? path.join(os.tmpdir(), `${BRAND.cli}-utility-cwd`);
    this.utilityIdleTtlMs = options?.utilityIdleTtlMs ?? DEFAULT_UTILITY_IDLE_TTL_MS;
    this.interactiveIdleTtlMs =
      options?.interactiveIdleTtlMs ??
      parseNonNegativeIntEnv(readBrandEnv("ACP_WARM_POOL_TTL_MS"), DEFAULT_INTERACTIVE_IDLE_TTL_MS);
    this.interactivePoolMaxSize =
      options?.interactivePoolMaxSize ??
      parseNonNegativeIntEnv(readBrandEnv("ACP_WARM_POOL_MAX"), DEFAULT_INTERACTIVE_POOL_MAX_SIZE);
    this.mcpTokenDir = options?.mcpTokenDir ?? path.join(os.tmpdir(), `${BRAND.cli}-mcp-tokens`);
  }

  canHandle(agentId: string): boolean {
    return agentId !== "mock" && !agentId.startsWith("mock:");
  }

  private isInteractivePoolEnabled(): boolean {
    return this.interactiveIdleTtlMs > 0 && this.interactivePoolMaxSize > 0;
  }

  private getTaskGeneration(taskId: string): number {
    return this.taskSessionGeneration.get(taskId) ?? 0;
  }

  private interactivePoolKey(
    ctx: AgentRunExecutionContext,
    launch: { command: string; args: readonly string[]; env?: Record<string, string> },
    normalizedMcpSignature: string,
  ): string {
    const hash = crypto.createHash("sha256");
    const sortedEnv = (env?: Record<string, string>) =>
      env
        ? Object.keys(env)
            .sort()
            .map((k) => [k, env[k]])
        : [];
    hash.update(ctx.request.taskId);
    hash.update("\0");
    hash.update(ctx.request.agentId);
    hash.update("\0");
    hash.update(launch.command);
    hash.update("\0");
    hash.update(JSON.stringify(launch.args));
    hash.update("\0");
    hash.update(ctx.resolvedCwd);
    hash.update("\0");
    // Both prompt injection and phase negotiation are fixed when a session is created.
    hash.update(
      JSON.stringify([
        Boolean(ctx.request.botReplyPhases),
        ctx.request.botInstructions?.trim() ?? "",
      ]),
    );
    hash.update("\0");
    hash.update(ctx.request.readOnly ? "ro" : "rw");
    hash.update("\0");
    hash.update(normalizedMcpSignature);
    hash.update("\0");
    hash.update(JSON.stringify(sortedEnv(launch.env)));
    hash.update("\0");
    hash.update(JSON.stringify(sortedEnv(ctx.request.hostEnv)));
    hash.update("\0");
    hash.update(JSON.stringify(sortedEnv(stripEphemeralRunEnv(ctx.request.env))));
    return hash.digest("hex");
  }

  private writeDynamicTokenFile(tokenFilePath: string | null, token: string): void {
    if (!tokenFilePath) return;
    mkdirSync(path.dirname(tokenFilePath), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFilePath, token, { encoding: "utf8", mode: 0o600 });
  }

  private removeDynamicTokenFile(tokenFilePath: string | null): void {
    if (!tokenFilePath) return;
    try {
      rmSync(tokenFilePath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  private isAcpConnectionAlive(acp: AcpConnection): boolean {
    return (
      acp.child.exitCode === null &&
      acp.child.signalCode === null &&
      !acp.child.killed &&
      Boolean(acp.child.stdin && !acp.child.stdin.destroyed && !acp.child.stdin.writableEnded)
    );
  }

  private untrackParkedExit(entry: PooledInteractiveSession): void {
    if (entry.exitTracker) {
      parkedInteractiveExitTrackers.delete(entry.exitTracker);
      entry.exitTracker = null;
    }
  }

  private disposeInteractiveEntry(entry: PooledInteractiveSession): Promise<void> {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    this.untrackParkedExit(entry);
    entry.turnSlot.current = null;
    this.removeDynamicTokenFile(entry.tokenFilePath);
    const disposal = entry.acp
      .dispose(2_000)
      .catch(() => {})
      .finally(() => {
        this.pendingInteractiveDisposals.delete(disposal);
      });
    this.pendingInteractiveDisposals.add(disposal);
    return disposal;
  }

  private async evictInteractivePoolKey(poolKey: string): Promise<void> {
    const entry = this.interactivePool.get(poolKey);
    if (!entry) return;
    this.interactivePool.delete(poolKey);
    await this.disposeInteractiveEntry(entry);
  }

  private parkInteractiveEntry(entry: PooledInteractiveSession): void {
    if (!this.isInteractivePoolEnabled() || !this.isAcpConnectionAlive(entry.acp)) {
      void this.disposeInteractiveEntry(entry);
      return;
    }

    // Replace any stale idle entry for the exact same poolKey first.
    const existing = this.interactivePool.get(entry.poolKey);
    if (existing && existing !== entry) {
      this.interactivePool.delete(entry.poolKey);
      void this.disposeInteractiveEntry(existing);
    }

    // Enforce global LRU capacity before inserting the newly parked session.
    while (this.interactivePool.size >= this.interactivePoolMaxSize) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [k, candidate] of this.interactivePool.entries()) {
        if (candidate.lastUsedAt < oldestAt) {
          oldestAt = candidate.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const evicted = this.interactivePool.get(oldestKey);
      this.interactivePool.delete(oldestKey);
      if (evicted) {
        void this.disposeInteractiveEntry(evicted);
      }
    }

    entry.turnSlot.current = null;
    entry.lastUsedAt = Date.now();
    this.writeDynamicTokenFile(entry.tokenFilePath, "");
    entry.acp.child.unref();
    ensureParkedExitHook();
    this.untrackParkedExit(entry);
    entry.exitTracker = { pgid: entry.acp.pgid, tokenFilePath: entry.tokenFilePath };
    parkedInteractiveExitTrackers.add(entry.exitTracker);

    // Auto-evict immediately if the idle child exits on its own.
    entry.acp.child.once("exit", () => {
      this.untrackParkedExit(entry);
      if (this.interactivePool.get(entry.poolKey) === entry) {
        this.interactivePool.delete(entry.poolKey);
        void this.disposeInteractiveEntry(entry);
      }
    });

    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
    }
    entry.idleTimer = setTimeout(() => {
      if (this.interactivePool.get(entry.poolKey) === entry && entry.turnSlot.current === null) {
        void this.evictInteractivePoolKey(entry.poolKey);
      }
    }, this.interactiveIdleTtlMs);
    entry.idleTimer.unref();

    this.interactivePool.set(entry.poolKey, entry);
  }

  /**
   * Evicts any parked interactive warm sessions belonging to `taskId` and bumps its invalidation
   * generation so an in-flight run on `taskId` will not re-park stale workspace/branch state.
   */
  async evictTaskSessions(taskId: string): Promise<void> {
    this.taskSessionGeneration.set(taskId, this.getTaskGeneration(taskId) + 1);
    const matchingKeys: string[] = [];
    for (const [key, entry] of this.interactivePool.entries()) {
      if (entry.taskId === taskId) {
        matchingKeys.push(key);
      }
    }
    await Promise.all(matchingKeys.map((key) => this.evictInteractivePoolKey(key)));
  }

  /** Tears down all parked interactive warm ACP sessions and awaits in-flight disposals. */
  async disposeInteractivePool(): Promise<void> {
    const keys = [...this.interactivePool.keys()];
    await Promise.all(keys.map((key) => this.evictInteractivePoolKey(key)));
    if (this.pendingInteractiveDisposals.size > 0) {
      await Promise.allSettled([...this.pendingInteractiveDisposals]);
    }
  }

  /** Tears down all warm ACP pools (interactive + utility). Called on node drain or shutdown. */
  async disposeWarmPools(): Promise<void> {
    await Promise.all([this.disposeInteractivePool(), this.disposeUtilityPool()]);
  }

  /** Exposed for diagnostics and unit tests. */
  getInteractivePoolSize(): number {
    return this.interactivePool.size;
  }

  async execute(ctx: AgentRunExecutionContext): Promise<void> {
    const launch = await this.registry.resolveLaunchSpec(ctx.request.agentId, {
      commandOverride: ctx.request.commandOverride,
      argsOverride: ctx.request.argsOverride,
    });

    const poolEnabled = this.isInteractivePoolEnabled() && !ctx.request.forkFromSessionId;
    const mcpPrep = prepareMcpServersForPooling(ctx.request.mcpServers, poolEnabled);
    const poolKey = this.interactivePoolKey(ctx, launch, mcpPrep.normalizedSignature);
    const startGeneration = this.getTaskGeneration(ctx.request.taskId);

    // Fast path: reuse an already-initialized, live ACP session for the same task & sessionId.
    const requestedResumeId = ctx.request.resumeProviderSessionId;
    if (poolEnabled && requestedResumeId) {
      const candidate = this.interactivePool.get(poolKey);
      if (candidate) {
        this.interactivePool.delete(poolKey);
        if (candidate.idleTimer) {
          clearTimeout(candidate.idleTimer);
          candidate.idleTimer = null;
        }
        if (candidate.sessionId === requestedResumeId && this.isAcpConnectionAlive(candidate.acp)) {
          this.untrackParkedExit(candidate);
          candidate.acp.child.ref();
          const fellBackToCold = await this.executeOnWarmSession(
            candidate,
            ctx,
            mcpPrep.activeRunToken,
            startGeneration,
          );
          if (!fellBackToCold) {
            return;
          }
        } else {
          await this.disposeInteractiveEntry(candidate);
        }
      }
    }

    await this.executeOnColdSession(ctx, launch, mcpPrep, poolEnabled, poolKey, startGeneration);
  }

  /**
   * Executes a turn on a checked-out warm interactive ACP session.
   * Returns `true` ONLY when the warm session failed before producing any turn output (and was
   * neither cancelled nor rejected by a user-facing `VALIDATION_ERROR`), signaling `execute()` to
   * transparently retry once on a fresh cold session.
   */
  private async executeOnWarmSession(
    entry: PooledInteractiveSession,
    ctx: AgentRunExecutionContext,
    activeRunToken: string | null,
    startGeneration: number,
  ): Promise<boolean> {
    const permissionState: RunPermissionState = {
      readOnly: Boolean(ctx.request.readOnly),
      permissionMode: ctx.request.permissionMode ?? "auto_edits",
      alwaysAllowedKeys: new Set<string>(),
      pendingPermissions: new Map<string, PendingPermissionEntry>(),
    };
    const pendingElicitations = new Map<string, PendingElicitationEntry>();
    const updates: SessionUpdateState = {
      normalizer: new SessionUpdateNormalizer(),
      replayingHistory: false,
      emittedBodyEvent: false,
      chain: Promise.resolve(),
    };
    const emit = (...events: NormalizedRunEvent[]) => emitInOrder(updates, ctx, events);

    entry.turnSlot.current = { ctx, permissionState, pendingElicitations, updates, emit };
    let resolvePromptDone = () => {};
    const promptDone = new Promise<void>((resolve) => {
      resolvePromptDone = resolve;
    });

    const activeEntry: ActiveAcpProcess = {
      dispose: () => this.disposeInteractiveEntry(entry),
      permissionState,
      pendingElicitations,
      cancelled: false,
      requestCancel: () =>
        entry.acp.connection.agent.notify("session/cancel", { sessionId: entry.sessionId }),
      promptDone,
    };
    this.activeRuns.set(ctx.request.runId, activeEntry);

    let finishedNormally = false;
    let shouldFallbackToCold = false;
    let discoveredConfigOptions = entry.configOptions;

    try {
      this.writeDynamicTokenFile(entry.tokenFilePath, activeRunToken ?? "");

      const configOptions = await this.applySessionConfigOptions(
        entry.acp.connection,
        entry.sessionId,
        ctx,
        entry.configOptions,
      );
      entry.configOptions = configOptions;
      discoveredConfigOptions = configOptions;

      await emit({
        kind: "started",
        providerSessionId: entry.sessionId,
        ...botReplyMetadata(ctx, entry.acp),
        acpProtocolVersion: entry.acp.capabilities.effectiveProtocolVersion,
        pgid: entry.acp.pgid,
        configOptions: configOptions.length > 0 ? configOptions : undefined,
        sessionContinuity: "resumed",
      });

      await this.submitPrompt(
        entry.acp.connection,
        entry.sessionId,
        ctx,
        "resumed",
        entry.acp.capabilities.supportsSystemPromptAppend
          ? undefined
          : ctx.request.botInstructions?.trim(),
        emit,
      );
      finishedNormally = true;
    } catch (err) {
      const isValidationError = err instanceof VaelError && err.code === "VALIDATION_ERROR";
      if (!activeEntry.cancelled && !isValidationError && !updates.emittedBodyEvent) {
        shouldFallbackToCold = true;
      } else {
        const stderr = entry.acp.getStderr().trim();
        const msg = err instanceof Error ? err.message : String(err);
        await updates.chain.catch(() => {});
        await ctx.onEvent({
          kind: "error",
          message: stderr ? `${msg} | stderr: ${stderr.slice(0, 500)}` : msg,
          ...(discoveredConfigOptions.length > 0 ? { configOptions: discoveredConfigOptions } : {}),
        });
        throw err;
      }
    } finally {
      resolvePromptDone();
      for (const pending of permissionState.pendingPermissions.values()) {
        pending.resolve({ decision: "reject" });
      }
      permissionState.pendingPermissions.clear();
      for (const pending of pendingElicitations.values()) {
        pending.resolve({ action: "cancel" });
      }
      pendingElicitations.clear();
      this.activeRuns.delete(ctx.request.runId);
      entry.turnSlot.current = null;
      this.writeDynamicTokenFile(entry.tokenFilePath, "");

      const canPark =
        finishedNormally &&
        !activeEntry.cancelled &&
        this.isInteractivePoolEnabled() &&
        this.getTaskGeneration(ctx.request.taskId) === startGeneration &&
        this.isAcpConnectionAlive(entry.acp);

      if (canPark) {
        this.parkInteractiveEntry(entry);
      } else {
        await this.disposeInteractiveEntry(entry);
      }
    }

    return shouldFallbackToCold;
  }

  private async executeOnColdSession(
    ctx: AgentRunExecutionContext,
    launch: { command: string; args: string[]; env?: Record<string, string> },
    mcpPrep: PreparedPooledMcpServers,
    poolEnabled: boolean,
    poolKey: string,
    startGeneration: number,
  ): Promise<void> {
    const tokenFilePath =
      poolEnabled && mcpPrep.hasVaelTokenArg
        ? path.join(this.mcpTokenDir, `mcptok_${crypto.randomUUID()}.token`)
        : null;
    if (tokenFilePath) {
      this.writeDynamicTokenFile(tokenFilePath, mcpPrep.activeRunToken ?? "");
    }

    const mcpServers = buildMcpServersFromSpecs(mcpPrep.buildSpecs(tokenFilePath));
    const permissionState: RunPermissionState = {
      readOnly: Boolean(ctx.request.readOnly),
      permissionMode: ctx.request.permissionMode ?? "auto_edits",
      alwaysAllowedKeys: new Set<string>(),
      pendingPermissions: new Map<string, PendingPermissionEntry>(),
    };
    const pendingElicitations = new Map<string, PendingElicitationEntry>();
    const updates: SessionUpdateState = {
      normalizer: new SessionUpdateNormalizer(),
      replayingHistory: false,
      emittedBodyEvent: false,
      chain: Promise.resolve(),
    };
    const emit = (...events: NormalizedRunEvent[]) => emitInOrder(updates, ctx, events);

    const turnSlot: { current: InteractiveTurnBinding | null } = {
      current: { ctx, permissionState, pendingElicitations, updates, emit },
    };

    const runtime: {
      proc: AcpProcessHandle | null;
      acp: AcpConnection | null;
      activeEntry: ActiveAcpProcess | null;
      openedSessionId: string | null;
      discoveredConfigOptions: AgentConfigOption[];
    } = {
      proc: null,
      acp: null,
      activeEntry: null,
      openedSessionId: null,
      discoveredConfigOptions: [],
    };

    let finishedNormally = false;
    const childRunEnv = poolEnabled ? stripEphemeralRunEnv(ctx.request.env) : ctx.request.env;

    try {
      const acp = await createAcpConnection({
        command: launch.command,
        args: launch.args,
        cwd: ctx.resolvedCwd,
        envOverrides: [launch.env, ctx.request.hostEnv, childRunEnv],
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
          elicitation: {
            form: {},
            url: {},
          },
        },
        spawnErrorMessage: `Failed to spawn ACP agent '${ctx.request.agentId}'`,
        disposeGraceMs: 2_000,
        // Forward session/update notifications through the mutable turn slot so a parked warm
        // session cleanly routes subsequent turns and drops any stray updates while idle.
        onSessionUpdate: ({ update }) => {
          const active = turnSlot.current;
          if (!active || active.updates.replayingHistory) return;
          const events = active.updates.normalizer.normalize(update);
          if (events.length > 0) {
            active.updates.emittedBodyEvent = true;
            void active.emit(...events);
          }
        },
        configureClient: (clientApp) => {
          // Enforce hard read-only guardrails first, then permissionMode ("full_auto" | "auto_edits" | "ask")
          clientApp.onRequest("session/request_permission", async (reqCtx) => {
            const active = turnSlot.current;
            if (!active) {
              return { outcome: { outcome: "cancelled" } };
            }
            return this.handlePermissionRequest(active.ctx, active.permissionState, reqCtx.params);
          });
          // Handle ACP interactive elicitation/create (form questionnaires & URL out-of-band flows)
          // using a passthrough parser so v2/extension shapes bypass strict v1 schema validation.
          clientApp.onRequest(
            "elicitation/create",
            (raw: unknown) => raw,
            async (reqCtx) => {
              const active = turnSlot.current;
              if (!active) {
                return { action: "cancel" };
              }
              return this.handleRunElicitationRequest(
                active.ctx,
                active.pendingElicitations,
                reqCtx.params,
              );
            },
          );
          clientApp.onNotification(
            "elicitation/complete",
            (raw: unknown) => raw,
            (notifCtx) => {
              const active = turnSlot.current;
              if (!active || !isRecord(notifCtx.params)) return;
              const elicitationId =
                typeof notifCtx.params.elicitationId === "string"
                  ? notifCtx.params.elicitationId
                  : null;
              if (!elicitationId) return;
              for (const [reqId, pending] of active.pendingElicitations.entries()) {
                if (pending.elicitationId === elicitationId || reqId === elicitationId) {
                  active.pendingElicitations.delete(reqId);
                  pending.resolve({ action: "accept" });
                  break;
                }
              }
            },
          );
        },
        onConnected: (handle) => {
          runtime.proc = handle;
          const activeEntry: ActiveAcpProcess = {
            dispose: async () => {
              this.removeDynamicTokenFile(tokenFilePath);
              await handle.dispose(2_000);
            },
            permissionState,
            pendingElicitations,
            cancelled: false,
          };
          runtime.activeEntry = activeEntry;
          this.activeRuns.set(ctx.request.runId, activeEntry);
        },
      });
      runtime.acp = acp;

      const sessionParams: acpV1.NewSessionRequest = { cwd: ctx.resolvedCwd, mcpServers };
      const instructions = ctx.request.botInstructions?.trim();
      if (instructions && acp.capabilities.supportsSystemPromptAppend) {
        sessionParams.systemPrompt = {
          mode: "append",
          content: [{ type: "text", text: instructions }],
        };
      }
      const opened = await this.openOrResumeSession(acp.connection, ctx, sessionParams, updates);
      const { sessionId, sessionRes } = opened;
      runtime.openedSessionId = sessionId;

      let resolvePromptDone = () => {};
      const promptDone = new Promise<void>((resolve) => {
        resolvePromptDone = resolve;
      });
      if (runtime.activeEntry) {
        runtime.activeEntry.requestCancel = () =>
          acp.connection.agent.notify("session/cancel", { sessionId });
        runtime.activeEntry.promptDone = promptDone;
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
          ...botReplyMetadata(ctx, acp),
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
        finishedNormally = true;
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
      for (const entry of permissionState.pendingPermissions.values()) {
        entry.resolve({ decision: "reject" });
      }
      permissionState.pendingPermissions.clear();
      for (const entry of pendingElicitations.values()) {
        entry.resolve({ action: "cancel" });
      }
      pendingElicitations.clear();
      this.activeRuns.delete(ctx.request.runId);
      turnSlot.current = null;
      this.writeDynamicTokenFile(tokenFilePath, "");

      const canPark =
        finishedNormally &&
        !runtime.activeEntry?.cancelled &&
        poolEnabled &&
        Boolean(runtime.acp) &&
        Boolean(runtime.openedSessionId) &&
        this.getTaskGeneration(ctx.request.taskId) === startGeneration &&
        Boolean(runtime.acp && this.isAcpConnectionAlive(runtime.acp));

      if (canPark && runtime.acp && runtime.openedSessionId) {
        const pooledEntry: PooledInteractiveSession = {
          poolKey,
          taskId: ctx.request.taskId,
          sessionId: runtime.openedSessionId,
          acp: runtime.acp,
          tokenFilePath,
          configOptions: runtime.discoveredConfigOptions,
          idleTimer: null,
          lastUsedAt: Date.now(),
          turnSlot,
          exitTracker: null,
        };
        this.parkInteractiveEntry(pooledEntry);
      } else {
        this.removeDynamicTokenFile(tokenFilePath);
        await runtime.proc?.dispose(2_000);
      }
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

    // Never auto-approve or auto-reject interactive user-question tools (fallback path for older
    // ACP agents that map ask_question / AskUserQuestion onto session/request_permission).
    const requiresInteractiveQuestionPrompt =
      Boolean(ctx.onPermissionRequest) && isInteractiveQuestionTool(toolTitle, toolKind);

    if (readOnly && !requiresInteractiveQuestionPrompt) {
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

    if (
      !requiresInteractiveQuestionPrompt &&
      (mode === "full_auto" || state.alwaysAllowedKeys.has(allowKey))
    ) {
      const chosen = pickAllow(true);
      if (chosen?.optionId) {
        return { outcome: { outcome: "selected", optionId: chosen.optionId } };
      }
      return { outcome: { outcome: "cancelled" } };
    }

    if (!requiresInteractiveQuestionPrompt && mode === "auto_edits") {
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

  private async handleRunElicitationRequest(
    ctx: AgentRunExecutionContext,
    pendingElicitations: Map<string, PendingElicitationEntry>,
    rawParams: unknown,
  ): Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }> {
    if (!ctx.onElicitationRequest) {
      return { action: "cancel" };
    }
    const p = isRecord(rawParams) ? rawParams : {};
    const mode: "form" | "url" = p.mode === "url" ? "url" : "form";
    const schema = isRecord(p.requestedSchema) ? p.requestedSchema : null;
    const fields = mode === "form" ? extractRunElicitationFields(schema) : [];
    const schemaTitle =
      schema && typeof schema.title === "string" && schema.title.trim()
        ? schema.title.trim()
        : null;
    const schemaDescription =
      schema && typeof schema.description === "string" && schema.description.trim()
        ? schema.description.trim()
        : null;
    const message =
      typeof p.message === "string" && p.message.trim()
        ? p.message.trim()
        : (schemaTitle ?? "Input requested by agent");
    const url = typeof p.url === "string" && p.url.trim() ? p.url.trim() : null;
    const toolCallId =
      typeof p.toolCallId === "string" && p.toolCallId.trim() ? p.toolCallId.trim() : null;
    const elicitationId =
      typeof p.elicitationId === "string" && p.elicitationId.trim() ? p.elicitationId.trim() : null;
    const requestId =
      elicitationId && !pendingElicitations.has(elicitationId)
        ? elicitationId
        : createPrefixedId("elc");

    const request: PendingElicitationRequest = {
      requestId,
      taskId: ctx.request.taskId,
      runId: ctx.request.runId,
      nodeId: ctx.nodeId,
      toolCallId,
      mode,
      title: schemaTitle,
      message,
      description: schemaDescription,
      url,
      fields,
      createdAt: Date.now(),
    };

    const userResp = await new Promise<RespondRunElicitationInput>((resolve) => {
      pendingElicitations.set(requestId, {
        requestId,
        elicitationId,
        resolve,
      });
      void Promise.resolve(ctx.onElicitationRequest?.(request)).catch(() => {
        if (pendingElicitations.delete(requestId)) {
          resolve({ action: "cancel" });
        }
      });
    });

    if (userResp.action === "accept") {
      return {
        action: "accept",
        ...(userResp.content ? { content: userResp.content } : {}),
      };
    }
    return { action: userResp.action };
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
    let fallbackContext = ctx.request.forkFallbackContextMd?.trim()
      ? ctx.request.forkFallbackContextMd
      : null;
    if (
      !fallbackContext &&
      (continuity === "fresh_after_resume" || continuity === "fresh_after_fork") &&
      ctx.resolveFallbackContext
    ) {
      try {
        const resolved = await ctx.resolveFallbackContext();
        if (resolved?.trim()) {
          fallbackContext = resolved;
        }
      } catch {
        // Best-effort lazy handoff: fall back to deltaContextMd if the hub RPC is unavailable.
      }
    }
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

  async respondElicitation(
    runId: string,
    requestId: string,
    response: RespondRunElicitationInput,
  ): Promise<void> {
    const active = this.activeRuns.get(runId);
    const entry = active?.pendingElicitations.get(requestId);
    if (!active || !entry) {
      throw new VaelError(
        "NOT_FOUND",
        `No pending elicitation request '${requestId}' for run '${runId}'`,
      );
    }
    active.pendingElicitations.delete(requestId);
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
      if (isInteractiveQuestionTool(entry.toolTitle, entry.toolKind)) {
        continue;
      }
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
    active.cancelled = true;
    for (const entry of active.permissionState.pendingPermissions.values()) {
      entry.resolve({ decision: "reject" });
    }
    active.permissionState.pendingPermissions.clear();
    for (const entry of active.pendingElicitations.values()) {
      entry.resolve({ action: "cancel" });
    }
    active.pendingElicitations.clear();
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

  private evictUtilityConnection(poolKey: string): Promise<void> {
    const entry = this.utilityPool.get(poolKey);
    if (!entry) return Promise.resolve();
    this.utilityPool.delete(poolKey);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.activeSessionId = null;
    entry.onUpdate = null;
    const disposal = entry.acp
      .dispose(1_500)
      .catch(() => {})
      .finally(() => {
        this.pendingUtilityDisposals.delete(disposal);
      });
    this.pendingUtilityDisposals.add(disposal);
    return disposal;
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

    const callPromise = this.utilityLock.withLock(poolKey, async () => {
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
    const tracked = callPromise.then(
      () => {
        this.activeUtilityCalls.delete(tracked);
      },
      () => {
        this.activeUtilityCalls.delete(tracked);
      },
    );
    this.activeUtilityCalls.add(tracked);
    return callPromise;
  }

  /**
   * Tears down all warm utility ACP child processes and waits for any in-flight utility calls
   * or evictions to finish releasing process handles (critical for Windows temp dir cleanup).
   */
  async disposeUtilityPool(): Promise<void> {
    const keys = [...this.utilityPool.keys()];
    await Promise.all(keys.map((key) => this.evictUtilityConnection(key)));
    if (this.activeUtilityCalls.size > 0 || this.pendingUtilityDisposals.size > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled([...this.activeUtilityCalls, ...this.pendingUtilityDisposals]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3_000);
          timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    if (this.utilityPool.size > 0) {
      const remaining = [...this.utilityPool.keys()];
      await Promise.all(remaining.map((key) => this.evictUtilityConnection(key)));
    }
  }
}
