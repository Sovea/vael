import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acpV1 from "@agentclientprotocol/sdk";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2";
import {
  type AgentAuthEnvVar,
  type AgentAuthMethod,
  type AgentConfigOption,
  type AgentConfigOptionChoice,
  type AgentSlashCommand,
  BOT_SECRET_ENV_SUFFIXES,
  BRAND,
  mergeNoProxyList,
  PROXY_ENV_KEYS,
  VaelError,
} from "@vael/shared";
import {
  augmentRuntimeToolchainEnvSync,
  type DecodeOutputOptions,
  decodeProcessOutput,
  spawnManaged,
  terminateProcessTree,
} from "../../platform/index.js";
import { readSessionUpdateParams, type SessionUpdateParams } from "./session-updates.js";

/** Maximum number of trailing stderr bytes retained per ACP child process (64 KiB). */
export const ACP_STDERR_MAX_BYTES = 64 * 1024;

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
  "VAEL_RUN_ID",
  "VAEL_DISPATCH_ID",
  "VAEL_RUN_TOKEN",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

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
const STRIPPED_HOST_CREDENTIAL_SUFFIXES = [
  "AUTH_TOKEN",
  "HUB_TOKEN",
  "NODE_TOKEN",
  ...BOT_SECRET_ENV_SUFFIXES,
] as const;

export function isHostCredentialEnvKey(key: string): boolean {
  const prefixes = BRAND.envPrefix === "VAEL_" ? ["VAEL_"] : [BRAND.envPrefix, "VAEL_"];
  for (const prefix of prefixes) {
    if (!key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    if ((STRIPPED_HOST_CREDENTIAL_SUFFIXES as readonly string[]).includes(suffix)) {
      return true;
    }
  }
  return false;
}

const PROXY_ENV_KEY_LOWER_SET = new Set<string>(PROXY_ENV_KEYS.map((k) => k.toLowerCase()));

export function stripHostCredentialEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isHostCredentialEnvKey(key)) continue;
    clean[key] = value;
  }
  return clean;
}

export function buildAcpChildEnv(
  ...overrides: Array<Record<string, string> | undefined>
): Record<string, string> {
  const stripHarnessGeminiHome = isHarnessRedirectedGeminiHome(process.env);
  const augmented = augmentRuntimeToolchainEnvSync(process.env);
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(augmented)) {
    if (value === undefined) continue;
    if (NESTED_HARNESS_ENV_KEYS.has(key)) continue;
    if (isHostCredentialEnvKey(key)) continue;
    if (key === "GEMINI_HOME" && stripHarnessGeminiHome) continue;
    clean[key] = value;
  }
  for (const layer of overrides) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      const lowerKey = key.toLowerCase();
      if (value === "" && PROXY_ENV_KEY_LOWER_SET.has(lowerKey)) {
        for (const existingKey of Object.keys(clean)) {
          if (existingKey.toLowerCase() === lowerKey) {
            delete clean[existingKey];
          }
        }
      } else {
        if (PROXY_ENV_KEY_LOWER_SET.has(lowerKey)) {
          for (const existingKey of Object.keys(clean)) {
            if (existingKey !== key && existingKey.toLowerCase() === lowerKey) {
              delete clean[existingKey];
            }
          }
        }
        clean[key] = value;
      }
    }
  }
  // Guarantee loopback addresses bypass any active proxy so local hub/MCP/OAuth callbacks work.
  const hasAnyProxy = Object.entries(clean).some(
    ([k, v]) => PROXY_ENV_KEY_LOWER_SET.has(k.toLowerCase()) && Boolean(v.trim()),
  );
  if (hasAnyProxy) {
    const mergedNoProxy = mergeNoProxyList(clean.NO_PROXY, clean.no_proxy);
    clean.NO_PROXY = mergedNoProxy;
    clean.no_proxy = mergedNoProxy;
  }
  return clean;
}

/**
 * Trim any leading UTF-8 continuation bytes (`10xxxxxx`) after slicing the front of a
 * buffer so decoded text starts on a valid codepoint boundary without exceeding maxBytes.
 */
function stripLeadingUtf8ContinuationBytes(buf: Buffer): Buffer {
  let offset = 0;
  while (offset < buf.byteLength) {
    const byte = buf[offset];
    if (byte === undefined || (byte & 0xc0) !== 0x80) {
      break;
    }
    offset += 1;
  }
  return offset > 0 ? buf.subarray(offset) : buf;
}

/**
 * Fixed-capacity byte ring/tail accumulator for child-process stderr output.
 * Always retains at most `maxBytes` of the newest UTF-8 bytes.
 */
export class BoundedStderrBuffer {
  readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private wasTruncated = false;

  constructor(maxBytes: number = ACP_STDERR_MAX_BYTES) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get truncated(): boolean {
    return this.wasTruncated;
  }

  append(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (buf.byteLength === 0) return;

    if (this.maxBytes === 0) {
      this.chunks = [];
      this.totalBytes = 0;
      this.wasTruncated = true;
      return;
    }

    if (buf.byteLength >= this.maxBytes) {
      const hadPriorBytes = this.totalBytes > 0;
      const sliced =
        buf.byteLength > this.maxBytes
          ? stripLeadingUtf8ContinuationBytes(buf.subarray(buf.byteLength - this.maxBytes))
          : buf;
      this.chunks = sliced.byteLength > 0 ? [sliced] : [];
      this.totalBytes = sliced.byteLength;
      if (buf.byteLength > this.maxBytes || hadPriorBytes) {
        this.wasTruncated = true;
      }
      return;
    }

    this.chunks.push(buf);
    this.totalBytes += buf.byteLength;

    while (this.totalBytes > this.maxBytes) {
      this.wasTruncated = true;
      const excess = this.totalBytes - this.maxBytes;
      const first = this.chunks[0];
      if (!first) break;
      if (first.byteLength <= excess) {
        this.chunks.shift();
        this.totalBytes -= first.byteLength;
      } else {
        const sliced = stripLeadingUtf8ContinuationBytes(first.subarray(excess));
        this.totalBytes -= first.byteLength - sliced.byteLength;
        if (sliced.byteLength > 0) {
          this.chunks[0] = sliced;
        } else {
          this.chunks.shift();
        }
      }
    }
  }

  toString(options?: DecodeOutputOptions): string {
    if (this.chunks.length === 0) return "";
    const combined =
      this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.totalBytes);
    return combined ? decodeProcessOutput(combined, options) : "";
  }
}

type AcpWireMessage =
  ReturnType<typeof acpV1.ndJsonStream>["readable"] extends ReadableStream<infer M> ? M : never;

function isSessionUpdateNotification(
  message: unknown,
): message is { method: string; params?: unknown } {
  return (
    isRecord(message) &&
    message.method === "session/update" &&
    !("id" in message && message.id !== undefined)
  );
}

export function getJsonRpcErrorCode(err: unknown): number | null {
  if (!isRecord(err)) return null;
  if (typeof err.code === "number") return err.code;
  if (isRecord(err.cause) && typeof err.cause.code === "number") return err.cause.code;
  return null;
}

export function isJsonRpcMethodNotFound(err: unknown): boolean {
  const code = getJsonRpcErrorCode(err);
  if (code === -32601) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("-32601") || /\bmethod not found\b/i.test(msg);
}

export function isJsonRpcInvalidParams(err: unknown): boolean {
  const code = getJsonRpcErrorCode(err);
  if (code === -32602) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("-32602") || /\binvalid params\b/i.test(msg) || /\bprotocolVersion\b/i.test(msg)
  );
}

export function extractAvailableCommands(payload: unknown): AgentSlashCommand[] {
  if (!isRecord(payload)) return [];
  const raw =
    payload.sessionUpdate === "available_commands_update"
      ? payload.availableCommands
      : (payload.availableCommands ?? payload.commands);
  if (!Array.isArray(raw)) return [];
  const out: AgentSlashCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const rawName = typeof item.name === "string" ? item.name.trim() : "";
    const name = rawName.replace(/^\/+/, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof item.description === "string" ? item.description.trim() : "";
    const inputObj = isRecord(item.input) ? item.input : undefined;
    const inputHint =
      typeof inputObj?.hint === "string" && inputObj.hint.trim() ? inputObj.hint.trim() : null;
    out.push({ name, description, inputHint });
  }
  return out;
}

export function normalizeAuthMethods(raw: unknown): AgentAuthMethod[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentAuthMethod[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id =
      typeof item.id === "string"
        ? item.id
        : typeof item.methodId === "string"
          ? item.methodId
          : null;
    if (!id) continue;
    const name = typeof item.name === "string" ? item.name : id;
    const description = typeof item.description === "string" ? item.description : null;
    const type = typeof item.type === "string" ? item.type : "agent";
    const args = Array.isArray(item.args)
      ? item.args.filter((x): x is string => typeof x === "string")
      : undefined;
    let env: Record<string, string> | undefined;
    if (isRecord(item.env) && !Array.isArray(item.env)) {
      env = {};
      for (const [k, v] of Object.entries(item.env)) {
        if (typeof v === "string") env[k] = v;
      }
    }
    let vars: AgentAuthEnvVar[] | undefined;
    if (Array.isArray(item.vars)) {
      vars = [];
      for (const v of item.vars) {
        if (!isRecord(v)) continue;
        if (typeof v.name === "string") {
          vars.push({
            name: v.name,
            label: typeof v.label === "string" ? v.label : null,
            secret: typeof v.secret === "boolean" ? v.secret : true,
            optional: typeof v.optional === "boolean" ? v.optional : false,
          });
        }
      }
    }
    const link = typeof item.link === "string" ? item.link : null;
    out.push({ id, name, description, type, args, env, vars, link });
  }
  return out;
}

function normalizeConfigChoices(rawOptions: unknown): AgentConfigOptionChoice[] {
  if (!Array.isArray(rawOptions)) return [];
  const out: AgentConfigOptionChoice[] = [];
  for (const item of rawOptions) {
    if (!isRecord(item)) continue;
    if (Array.isArray(item.options)) {
      const groupName = typeof item.name === "string" ? item.name : null;
      for (const sub of item.options) {
        if (!isRecord(sub)) continue;
        if (typeof sub.value === "string") {
          out.push({
            value: sub.value,
            name: typeof sub.name === "string" ? sub.name : sub.value,
            description: typeof sub.description === "string" ? sub.description : null,
            group: groupName,
          });
        }
      }
    } else if (typeof item.value === "string") {
      out.push({
        value: item.value,
        name: typeof item.name === "string" ? item.name : item.value,
        description: typeof item.description === "string" ? item.description : null,
        group: null,
      });
    }
  }
  return out;
}

export function extractSessionCapabilities(
  raw: unknown,
  { inferDefaults = true } = {},
): {
  models: string[];
  configOptions: AgentConfigOption[];
} {
  if (!isRecord(raw)) {
    return { models: [], configOptions: [] };
  }
  const configOptions: AgentConfigOption[] = [];
  const models: string[] = [];

  if (Array.isArray(raw.configOptions)) {
    for (const item of raw.configOptions) {
      if (!isRecord(item)) continue;
      if (typeof item.id !== "string") continue;
      const choices = normalizeConfigChoices(item.options);
      const category = typeof item.category === "string" ? item.category : null;
      const currentValue =
        typeof item.currentValue === "string"
          ? item.currentValue
          : inferDefaults
            ? (choices[0]?.value ?? "")
            : "";
      configOptions.push({
        id: item.id,
        name: typeof item.name === "string" ? item.name : item.id,
        category,
        description: typeof item.description === "string" ? item.description : null,
        currentValue,
        options: choices,
      });
      if (category === "model" || item.id === "model") {
        for (const c of choices) {
          if (!models.includes(c.value)) models.push(c.value);
        }
      }
    }
  }

  // Fallback: ACP v1 models / modes shapes
  if (isRecord(raw.models) && Array.isArray(raw.models.availableModels)) {
    const modelChoices: AgentConfigOptionChoice[] = [];
    for (const m of raw.models.availableModels) {
      if (!isRecord(m) || typeof m.modelId !== "string") continue;
      if (!models.includes(m.modelId)) models.push(m.modelId);
      modelChoices.push({
        value: m.modelId,
        name: typeof m.name === "string" ? m.name : m.modelId,
        description: typeof m.description === "string" ? m.description : null,
        group: null,
      });
    }
    if (
      modelChoices.length > 0 &&
      !configOptions.some((o) => o.category === "model" || o.id === "model")
    ) {
      const currentModelId =
        typeof raw.models.currentModelId === "string" ? raw.models.currentModelId : undefined;
      configOptions.push({
        id: "model",
        name: "Model",
        category: "model",
        description: null,
        currentValue: currentModelId ?? (inferDefaults ? modelChoices[0]?.value : undefined) ?? "",
        options: modelChoices,
      });
    }
  }

  if (isRecord(raw.modes) && Array.isArray(raw.modes.availableModes)) {
    const modeChoices: AgentConfigOptionChoice[] = [];
    for (const m of raw.modes.availableModes) {
      if (!isRecord(m) || typeof m.id !== "string") continue;
      modeChoices.push({
        value: m.id,
        name: typeof m.name === "string" ? m.name : m.id,
        description: typeof m.description === "string" ? m.description : null,
        group: null,
      });
    }
    if (
      modeChoices.length > 0 &&
      !configOptions.some((o) => o.category === "mode" || o.id === "mode")
    ) {
      const currentModeId =
        typeof raw.modes.currentModeId === "string" ? raw.modes.currentModeId : undefined;
      configOptions.push({
        id: "mode",
        name: "Mode",
        category: "mode",
        description: null,
        currentValue: currentModeId ?? (inferDefaults ? modeChoices[0]?.value : undefined) ?? "",
        options: modeChoices,
      });
    }
  }

  return { models, configOptions };
}

export interface AcpInitializeResponse {
  protocolVersion?: string | number;
  agentInfo?: { name?: string; version?: string } | null;
  agentCapabilities?: {
    auth?: { logout?: unknown };
    [key: string]: unknown;
  };
  authMethods?: unknown;
  models?: unknown;
  configOptions?: unknown;
  availableCommands?: unknown;
  commands?: unknown;
  [key: string]: unknown;
}

export interface AcpNegotiatedCapabilities {
  /** Negotiated protocol version reported by the agent, or null if omitted. */
  protocolVersion: string | null;
  /** Effective protocol version string, defaulting to ACP v1 when omitted. */
  effectiveProtocolVersion: string;
  agentName: string | null;
  agentVersion: string | null;
  authMethods: AgentAuthMethod[];
  supportsLogout: boolean;
  supportsSystemPromptAppend: boolean;
  models: string[];
  configOptions: AgentConfigOption[];
  commands: AgentSlashCommand[];
}

export interface AcpProcessHandle {
  readonly child: ChildProcess;
  readonly pgid: number;
  readonly connection: acpV1.ClientConnection;
  readonly getStderr: () => string;
  readonly dispose: (graceMs?: number) => Promise<void>;
}

export interface AcpConnection extends AcpProcessHandle {
  readonly initResponse: AcpInitializeResponse;
  /** Capabilities actually sent on the successful initialize attempt. */
  readonly clientCapabilities: Record<string, unknown>;
  readonly capabilities: AcpNegotiatedCapabilities;
}

export interface CreateAcpConnectionOptions {
  command: string;
  args: string[];
  cwd?: string;
  envOverrides?: Array<Record<string, string> | undefined>;
  clientInfo: { name: string; version: string };
  clientCapabilities?: Record<string, unknown>;
  /** Register ClientApp request/notification handlers before connecting the stream. */
  configureClient?: (clientApp: acpV1.ClientApp) => void;
  /**
   * Receives every `session/update` notification synchronously and in stream order (so before
   * the response that follows it is processed). These notifications bypass the SDK, whose
   * `ClientApp` validates them against ACP v1's closed schema and drops whole notifications it
   * does not recognize.
   */
  onSessionUpdate?: (params: SessionUpdateParams) => void;
  /** Invoked whenever stderr produces a new chunk, receiving both the chunk and bounded tail. */
  onStderr?: (chunk: string, tail: string) => void;
  /**
   * Invoked synchronously after the child spawns and the ACP stream connects,
   * before the `initialize` handshake begins (allowing callers to register cancellation handles).
   */
  onConnected?: (handle: AcpProcessHandle) => void;
  /** Optional timeout in milliseconds for the `initialize` handshake. */
  initializeTimeoutMs?: number;
  /**
   * When true, resets the `initializeTimeoutMs` deadline whenever stderr emits output
   * (e.g. cold `npx` / `uvx` package download activity).
   */
  initializeResetOnStderr?: boolean;
  /** Optional error message when `initializeTimeoutMs` elapses. */
  initializeTimeoutMessage?: string;
  /** Optional AbortSignal to cancel connection establishment immediately. */
  signal?: AbortSignal;
  /** Optional custom VaelError message when the child process fails to spawn. */
  spawnErrorMessage?: string;
  /** Maximum stderr bytes retained in memory (defaults to ACP_STDERR_MAX_BYTES). */
  maxStderrBytes?: number;
  /** Default grace period in ms passed to terminateProcessGroup by dispose() (default: 1500). */
  disposeGraceMs?: number;
}

/**
 * Negotiate ACP initialize with ACP v2 Preview first and transparently fall back
 * to ACP v1 (protocolVersion: 1) when an agent strictly validates protocolVersion
 * (for example, codex-acp rejecting v2 with JSON-RPC -32602 Invalid params).
 */
async function initializeAcpWithFallback(
  conn: acpV1.ClientConnection,
  params: {
    clientInfo: { name: string; version: string };
    clientCapabilities: Record<string, unknown>;
  },
) {
  // Using a wider string binding selects the SDK's generic request<Response, Params> overload,
  // allowing v2/extension clientCapabilities (such as session.cursors) without unsafe casts.
  const initializeMethod: string = acpV1.methods.agent.initialize;

  const initialize = async (
    protocolVersion: number,
    clientCapabilities = params.clientCapabilities,
  ) => ({
    initResponse: await conn.agent.request<AcpInitializeResponse>(initializeMethod, {
      protocolVersion,
      clientInfo: params.clientInfo,
      clientCapabilities,
    }),
    clientCapabilities,
  });
  try {
    return await initialize(acpV2.PROTOCOL_VERSION);
  } catch (err) {
    if (
      String(acpV2.PROTOCOL_VERSION) !== String(acpV1.PROTOCOL_VERSION) &&
      isJsonRpcInvalidParams(err)
    ) {
      try {
        return await initialize(acpV1.PROTOCOL_VERSION);
      } catch (v1Err) {
        if (Object.keys(params.clientCapabilities).length > 0 && isJsonRpcInvalidParams(v1Err)) {
          return await initialize(acpV1.PROTOCOL_VERSION, {});
        }
        throw v1Err;
      }
    }
    throw err;
  }
}

function extractNegotiatedCapabilities(initRes: AcpInitializeResponse): AcpNegotiatedCapabilities {
  const initCaps = extractSessionCapabilities(initRes);
  const caps = initRes.agentCapabilities;
  // Both v1 and v2 guarantee append for any advertised systemPrompt object, including {}.
  const supportsSystemPromptAppend = [caps?.sessionCapabilities, caps?.session].some(
    (session) =>
      isRecord(session) && isRecord(session.systemPrompt) && !Array.isArray(session.systemPrompt),
  );
  const protocolVersion =
    initRes.protocolVersion !== undefined ? String(initRes.protocolVersion) : null;
  const effectiveProtocolVersion = String(initRes.protocolVersion ?? acpV1.PROTOCOL_VERSION);

  return {
    protocolVersion,
    effectiveProtocolVersion,
    agentName: initRes.agentInfo?.name ?? null,
    agentVersion: initRes.agentInfo?.version ?? null,
    authMethods: normalizeAuthMethods(initRes.authMethods),
    supportsLogout: Boolean(initRes.agentCapabilities?.auth?.logout),
    supportsSystemPromptAppend,
    models: initCaps.models,
    configOptions: initCaps.configOptions,
    commands: extractAvailableCommands(initRes),
  };
}

/**
 * Returns whether an ACP child process should be spawned with `detached: true`.
 * - POSIX: `true` so the child leads its own process group (`process.kill(-pgid)` cleans the whole tree).
 * - Windows: `false` because libuv maps `detached: true` to `DETACHED_PROCESS`, which disables
 *   `CREATE_NO_WINDOW` and causes child/grandchild console windows to pop up. Process-tree cleanup
 *   on Windows uses `taskkill /PID <pid> /T` and does not require `detached: true`.
 */
export function shouldDetachAcpChild(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

/**
 * Spawn an ACP child process, wire the `@agentclientprotocol/sdk` stdio ndJson connection,
 * run the ACP `initialize` handshake (with v2 -> v1 fallback), and extract negotiated capabilities.
 *
 * If `initialize` fails or times out, the child process group and listeners are disposed before
 * rethrowing so callers never leak orphan processes.
 */
export async function createAcpConnection(
  options: CreateAcpConnectionOptions,
): Promise<AcpConnection> {
  const child = spawnManaged(options.command, options.args, {
    cwd: options.cwd,
    detached: shouldDetachAcpChild(),
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: buildAcpChildEnv(...(options.envOverrides ?? [])),
  });

  // Prevent unhandled EventEmitter 'error' crashes when spawning a missing/unexecutable binary.
  const onChildError = () => {};
  child.on("error", onChildError);

  const pgid = child.pid;
  if (!pgid || !child.stdin || !child.stdout) {
    throw new VaelError(
      "INTERNAL_ERROR",
      options.spawnErrorMessage ?? `Failed to spawn '${options.command}'`,
    );
  }

  const stderrBuffer = new BoundedStderrBuffer(options.maxStderrBytes ?? ACP_STDERR_MAX_BYTES);
  let onInitActivity: (() => void) | null = null;
  const onStderrData = (chunk: Buffer) => {
    stderrBuffer.append(chunk);
    if (chunk.byteLength > 0 && options.initializeResetOnStderr) {
      onInitActivity?.();
    }
    if (options.onStderr) {
      options.onStderr(decodeProcessOutput(chunk), stderrBuffer.toString());
    }
  };
  child.stderr?.on("data", onStderrData);

  const clientApp = new acpV1.ClientApp();
  options.configureClient?.(clientApp);

  const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
  const readable = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const ndJson = acpV1.ndJsonStream(writable, readable);
  const onSessionUpdate = options.onSessionUpdate;
  const stream: typeof ndJson = onSessionUpdate
    ? {
        writable: ndJson.writable,
        readable: ndJson.readable.pipeThrough(
          new TransformStream<AcpWireMessage, AcpWireMessage>({
            transform(message, controller) {
              const params = isSessionUpdateNotification(message)
                ? readSessionUpdateParams(message.params)
                : null;
              if (!params) {
                controller.enqueue(message);
                return;
              }
              try {
                onSessionUpdate(params);
              } catch {
                // A faulty handler must not tear down the connection
              }
            },
          }),
        ),
      }
    : ndJson;
  const connection = clientApp.connect(stream);

  const childClosed = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once("close", () => resolve());
    child.once("exit", () => resolve());
  });

  const defaultGraceMs = options.disposeGraceMs ?? 1_500;
  let disposePromise: Promise<void> | null = null;
  const dispose = (graceMs: number = defaultGraceMs): Promise<void> => {
    if (!disposePromise) {
      disposePromise = (async () => {
        try {
          try {
            connection.close();
          } catch {
            // Connection may already be closed
          }
          try {
            child.stdin?.end();
          } catch {
            // Ignore closed pipe
          }
          await terminateProcessTree(pgid, graceMs);
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Process already exited
            }
          }
          try {
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // Ignore stream destroy errors
          }
          await Promise.race([
            childClosed,
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 1_500);
              t.unref();
            }),
          ]);
        } finally {
          child.stderr?.off("data", onStderrData);
          child.off("error", onChildError);
        }
      })();
    }
    return disposePromise;
  };

  const processHandle: AcpProcessHandle = {
    child,
    pgid,
    connection,
    getStderr: () => stderrBuffer.toString(),
    dispose,
  };

  options.onConnected?.(processHandle);

  const clientCapabilities = options.clientCapabilities ?? {};
  let initTimer: ReturnType<typeof setTimeout> | null = null;
  let onAbortSignal: (() => void) | null = null;
  try {
    if (options.signal?.aborted) {
      throw new VaelError("INTERNAL_ERROR", "ACP connection cancelled", { reason: "cancelled" });
    }
    const initPromise = initializeAcpWithFallback(connection, {
      clientInfo: options.clientInfo,
      clientCapabilities,
    });

    const racers: Array<typeof initPromise> = [initPromise];

    if (options.initializeTimeoutMs !== undefined) {
      const timeoutMs = options.initializeTimeoutMs;
      racers.push(
        new Promise<never>((_, reject) => {
          const armTimer = () => {
            if (initTimer) clearTimeout(initTimer);
            initTimer = setTimeout(
              () =>
                reject(
                  new Error(
                    options.initializeTimeoutMessage ??
                      `ACP initialize timed out after ${timeoutMs}ms`,
                  ),
                ),
              timeoutMs,
            );
          };
          onInitActivity = armTimer;
          armTimer();
        }),
      );
    }

    if (options.signal) {
      racers.push(
        new Promise<never>((_, reject) => {
          onAbortSignal = () => {
            reject(
              new VaelError("INTERNAL_ERROR", "ACP connection cancelled", { reason: "cancelled" }),
            );
          };
          options.signal?.addEventListener("abort", onAbortSignal, { once: true });
        }),
      );
    }

    const { initResponse, clientCapabilities: activeCapabilities } = await Promise.race(racers);

    const safeInitResponse: AcpInitializeResponse = isRecord(initResponse) ? initResponse : {};
    return {
      ...processHandle,
      initResponse: safeInitResponse,
      clientCapabilities: activeCapabilities,
      capabilities: extractNegotiatedCapabilities(safeInitResponse),
    };
  } catch (err) {
    await dispose();
    throw err;
  } finally {
    onInitActivity = null;
    if (initTimer) {
      clearTimeout(initTimer);
    }
    if (onAbortSignal && options.signal) {
      options.signal.removeEventListener("abort", onAbortSignal);
    }
  }
}
