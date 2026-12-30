import type { IcuValues } from "@vael/i18n";
import type {
  AgentCatalogEntry,
  AgentConfigInput,
  AgentInstallResult,
  AgentProbeResult,
  AgentProfile,
  AgentSetupProgress,
  AttachmentRecord,
  AttachmentSource,
  AuthSessionState,
  BotAction,
  BotConnect,
  BotConnection,
  BotConversationTurn,
  BotList,
  BotScan,
  BranchCleanupPolicy,
  BrowseDirectoryResult,
  ConnectNodeInput,
  CounselOptions,
  CounselRecord,
  DecisionRecord,
  EnqueueMessageInput,
  ForkTaskInput,
  ForkTaskResult,
  GlobalSettings,
  GlobalSettingsPatch,
  GlobalSkillRecord,
  HubAddressesResponse,
  HubAuthStatus,
  HubBundleImportResponse,
  HubDrainStatus,
  HubHandoffPushInput,
  HubHandoffPushResult,
  HubHandoffReceiveCodeResponse,
  HubHandoffStatusResponse,
  HubMigrationState,
  HubPairingCodeRecord,
  HubTlsStatus,
  InitialRepoMountSpec,
  MountGitStatus,
  MountMode,
  NodeDrainResult,
  NodeListTaskFilesResult,
  NodeProxyTestInput,
  NodeProxyTestResult,
  NodePruneMergedBranchesResult,
  NodeReadTaskFileResult,
  NodeRecord,
  NodeRetargetMountResult,
  NodeSelfUpdateResult,
  OrchestratorPreview,
  OrchestratorStats,
  PendingElicitationRequest,
  PendingPermissionRequest,
  ProbeNodeEndpointsResponse,
  PromptReferenceInput,
  PushStatus,
  PushSubscribeInput,
  PushSubscriptionSummary,
  PushTestResult,
  QueuedMessageRecord,
  RelayAuthCallbackResult,
  ReopenTaskRestoredMount,
  ReopenTaskSkippedMount,
  RepoEdgeRecord,
  RepoRefsResult,
  RepoWithLocations,
  RespondAuthElicitationInput,
  RespondPermissionInput,
  RespondRunElicitationInput,
  RetargetMountMode,
  ReviewRecord,
  RewindRunInput,
  RunLiveSnapshot,
  RunRecord,
  RunRewindPreview,
  RunToolCallRecord,
  SeekCounselInput,
  StartAgentAuthInput,
  SteerTaskInput,
  SystemStorageReport,
  SystemUpdateStatus,
  TaskDetail,
  TaskForkSummaryResult,
  TaskRepoDiff,
  TaskRepoRecord,
  TaskRewindRecord,
  TerminalSessionRecord,
  UndoRewindPreview,
  UpdateNodeInput,
  UpdateQueuedMessageInput,
  UpdateRepoInput,
  UpsertAgentProfileInput,
  VaelErrorI18nMeta,
  VaelEvent,
} from "@vael/shared";

import { BOT_API } from "@vael/shared";

const TOKEN_STORAGE_KEY = "vael_auth_token";

export function getSavedAuthToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setSavedAuthToken(token: string): void {
  try {
    if (token.trim()) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

type ApiErrorTranslator = (key: string, params?: IcuValues, fallback?: string) => string;

let activeApiErrorTranslator: ApiErrorTranslator | null = null;

/**
 * Registers the active UI locale's `tDynamic` translator so `ApiError` instances
 * constructed by `apiFetch` automatically expose localized `err.message` across all
 * call sites while preserving the original server text on `err.rawMessage`.
 */
export function setApiErrorTranslator(translator: ApiErrorTranslator | null): void {
  activeApiErrorTranslator = translator;
}

const GENERIC_LOCALIZED_ERROR_CODES = new Set([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NODE_OFFLINE",
  "SLOT_EXHAUSTED",
  "STALE_DISPATCH",
  "PROTOCOL_INCOMPATIBLE",
  "CAPABILITY_UNSUPPORTED",
]);

function resolveLocalizedApiErrorMessage(
  rawMessage: string,
  code: string | undefined,
  i18n: VaelErrorI18nMeta | undefined,
  tDynamic: ApiErrorTranslator | null,
): string {
  if (!tDynamic) return rawMessage;
  if (i18n?.key) {
    return tDynamic(i18n.key, i18n.params, rawMessage);
  }
  if (code === "PROXY_AUTH_REQUIRED") {
    return tDynamic("errors.auth.proxyExpired", undefined, rawMessage);
  }
  if (
    code &&
    (GENERIC_LOCALIZED_ERROR_CODES.has(code) || !rawMessage || /^HTTP \d+$/.test(rawMessage))
  ) {
    const byCode = tDynamic(`errors.code.${code}`, undefined, "");
    if (byCode) return byCode;
  }
  return rawMessage;
}

export class ApiError extends Error {
  readonly rawMessage: string;

  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
    readonly status?: number,
    readonly code?: string,
    readonly i18n?: VaelErrorI18nMeta,
  ) {
    super(resolveLocalizedApiErrorMessage(message, code, i18n, activeApiErrorTranslator));
    this.rawMessage = message;
  }
}

/**
 * Formats an API / runtime error in the active UI locale:
 * 1. Structured `err.i18n` payload from `VaelError` (highest fidelity)
 * 2. Known `PROXY_AUTH_REQUIRED` / `VaelErrorCode` fallback message
 * 3. Original error message
 */
export function formatApiError(
  err: unknown,
  tDynamic: (key: string, params?: IcuValues, fallback?: string) => string,
): string {
  if (err instanceof ApiError) {
    return resolveLocalizedApiErrorMessage(err.rawMessage, err.code, err.i18n, tDynamic);
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

export function isUnauthorizedError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.code === "UNAUTHORIZED");
}

export function isProxyAuthError(err: unknown): boolean {
  return err instanceof ApiError && err.code === "PROXY_AUTH_REQUIRED";
}

const proxyAuthListeners = new Set<() => void>();

/** Registers a listener fired whenever any API call detects an expired upstream auth proxy session. */
export function subscribeProxyAuthRequired(listener: () => void): () => void {
  proxyAuthListeners.add(listener);
  return () => {
    proxyAuthListeners.delete(listener);
  };
}

function notifyProxyAuthRequired(): void {
  for (const listener of proxyAuthListeners) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors
    }
  }
}

async function detectProxyAuthRedirectOnHealth(signal?: AbortSignal): Promise<boolean> {
  if (typeof window === "undefined") return false;
  try {
    const probe = await fetch("/health", {
      method: "GET",
      redirect: "manual",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    });
    if (probe.type === "opaqueredirect") return true;
    if (probe.status === 401 || probe.status === 403) return true;
    const ct = (probe.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("text/html") || ct.includes("application/xhtml")) return true;
    return false;
  } catch {
    return false;
  }
}

async function apiFetch<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: Pick<RequestInit, "signal" | "redirect" | "cache">,
): Promise<T> {
  const token = getSavedAuthToken();
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...options,
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    // A cross-origin redirect from an expired SSO reverse proxy (e.g. Cloudflare Access)
    // frequently surfaces as a CORS TypeError on fetch(); probe `/health` with manual redirect
    // to distinguish proxy auth expiry from genuine offline states.
    if (err instanceof TypeError && path.startsWith("/") && !options?.signal?.aborted) {
      const isProxyRedirect = await detectProxyAuthRedirectOnHealth(options?.signal ?? undefined);
      if (isProxyRedirect) {
        notifyProxyAuthRequired();
        throw new ApiError(
          "Proxy authentication session expired. Sign in again to resume.",
          undefined,
          401,
          "PROXY_AUTH_REQUIRED",
        );
      }
    }
    throw err;
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
  const redirectedCrossOrigin = (() => {
    if (!res.redirected || typeof window === "undefined" || !res.url) return false;
    try {
      return new URL(res.url, window.location.origin).origin !== window.location.origin;
    } catch {
      return false;
    }
  })();

  if (
    redirectedCrossOrigin ||
    (res.status === 403 && (Boolean(res.headers.get("cf-mitigated")) || isHtml)) ||
    (res.status !== 204 && res.status !== 205 && isHtml)
  ) {
    notifyProxyAuthRequired();
    throw new ApiError(
      "Proxy authentication session expired. Sign in again to resume.",
      { redirectUrl: res.url || undefined, contentType },
      res.status || 401,
      "PROXY_AUTH_REQUIRED",
    );
  }

  const payload = (await res.json().catch(() => ({}))) as T & {
    error?: {
      code?: string;
      message?: string;
      details?: Record<string, unknown>;
      i18n?: VaelErrorI18nMeta;
    };
  };
  if (!res.ok) {
    throw new ApiError(
      payload.error?.message ?? `HTTP ${res.status}`,
      payload.error?.details,
      res.status,
      payload.error?.code,
      payload.error?.i18n,
    );
  }
  return payload;
}

/**
 * Returns query parameters that authenticate a `/ws/*` connection. Browsers cannot send an
 * `Authorization` header on a WebSocket handshake, so the saved token is exchanged for a
 * short-lived single-use ticket instead of being placed in the URL.
 */
export async function buildWsAuthParams(options?: {
  signal?: AbortSignal;
}): Promise<Record<string, string>> {
  if (!getSavedAuthToken()) return {};
  const { ticket } = await apiFetch<{ ticket: string; expiresAt: number }>(
    "POST",
    "/api/ws-tickets",
    undefined,
    options,
  );
  return { ticket };
}

const attachmentBlobUrlCache = new Map<string, string>();
const attachmentBlobInflight = new Map<string, Promise<string>>();

function storeAttachmentBlobUrl(attachmentId: string, url: string): string {
  const existing = attachmentBlobUrlCache.get(attachmentId);
  if (existing && existing !== url) {
    URL.revokeObjectURL(existing);
  }
  if (attachmentBlobUrlCache.size >= 120 && !attachmentBlobUrlCache.has(attachmentId)) {
    const oldestKey = attachmentBlobUrlCache.keys().next().value;
    if (oldestKey) {
      const oldestUrl = attachmentBlobUrlCache.get(oldestKey);
      attachmentBlobUrlCache.delete(oldestKey);
      if (oldestUrl) URL.revokeObjectURL(oldestUrl);
    }
  }
  attachmentBlobUrlCache.set(attachmentId, url);
  return url;
}

/**
 * Seed the local blob URL cache right after uploading a file so the sent message
 * renders in 0ms without re-downloading multi-megabyte images from the daemon.
 */
export function seedAttachmentBlobUrl(attachmentId: string, blob: Blob): string {
  const existing = attachmentBlobUrlCache.get(attachmentId);
  if (existing) return existing;
  return storeAttachmentBlobUrl(attachmentId, URL.createObjectURL(blob));
}

/**
 * Return a synchronously usable image URL when available:
 * - Local cached blob URL (seeded on upload or fetched earlier), OR
 * - Direct `/api/attachments/:id` URL when no Bearer auth token is configured
 *   (enables native progressive decoding & browser HTTP cache).
 */
export function getCachedOrDirectAttachmentUrl(attachmentId: string): string | null {
  const cached = attachmentBlobUrlCache.get(attachmentId);
  if (cached) return cached;
  if (!getSavedAuthToken()) {
    return `/api/attachments/${encodeURIComponent(attachmentId)}`;
  }
  return null;
}

export async function fetchAuthenticatedAttachmentUrl(attachmentId: string): Promise<string> {
  const cached = attachmentBlobUrlCache.get(attachmentId);
  if (cached) return cached;
  if (!getSavedAuthToken()) {
    return `/api/attachments/${encodeURIComponent(attachmentId)}`;
  }
  const inflight = attachmentBlobInflight.get(attachmentId);
  if (inflight) return inflight;

  const task = (async () => {
    const token = getSavedAuthToken();
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(`/api/attachments/${encodeURIComponent(attachmentId)}`, {
      method: "GET",
      headers,
    });
    if (!res.ok) {
      throw new Error(`Failed to load attachment (${res.status})`);
    }
    const blob = await res.blob();
    return storeAttachmentBlobUrl(attachmentId, URL.createObjectURL(blob));
  })();

  attachmentBlobInflight.set(attachmentId, task);
  try {
    return await task;
  } finally {
    attachmentBlobInflight.delete(attachmentId);
  }
}

export interface CachedTaskImageEntry {
  blobUrl: string;
  resolvedPath: string;
  absolutePath?: string | null;
  mimeType: string;
  sizeBytes: number;
  mountSlug?: string | null;
  repoRelativePath?: string | null;
  width?: number;
  height?: number;
}

const PREVIEWABLE_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".avif",
]);

export function isPreviewableImagePath(filePath: string): boolean {
  const stripped = filePath.trim().split("#")[0]?.split("?")[0] ?? "";
  const dotIdx = stripped.lastIndexOf(".");
  if (dotIdx === -1) return false;
  return PREVIEWABLE_IMAGE_EXTENSIONS.has(stripped.slice(dotIdx).toLowerCase());
}

function decodeHeaderValue(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface TaskImageDimensions {
  width: number;
  height: number;
}

const MAX_CACHED_TASK_IMAGES = 80;
const MAX_CACHED_IMAGE_DIMENSIONS = 320;
const taskImageCache = new Map<string, CachedTaskImageEntry>();
const taskImageDimensionsCache = new Map<string, TaskImageDimensions>();
const taskImageInflight = new Map<string, Promise<CachedTaskImageEntry>>();

function taskImageKey(taskId: string, keyPath: string): string {
  return `${taskId}::${keyPath}`;
}

function revokeBlobUrlIfUnused(blobUrl: string): void {
  for (const entry of taskImageCache.values()) {
    if (entry.blobUrl === blobUrl) return;
  }
  URL.revokeObjectURL(blobUrl);
}

function storeTaskImageEntry(
  taskId: string,
  keys: readonly string[],
  entry: CachedTaskImageEntry,
): CachedTaskImageEntry {
  for (const k of keys) {
    const fullKey = taskImageKey(taskId, k);
    const prev = taskImageCache.get(fullKey);
    if (prev && prev.blobUrl !== entry.blobUrl) {
      taskImageCache.delete(fullKey);
      revokeBlobUrlIfUnused(prev.blobUrl);
    }
    taskImageCache.delete(fullKey);
    taskImageCache.set(fullKey, entry);
  }

  while (taskImageCache.size > MAX_CACHED_TASK_IMAGES) {
    const oldestKey = taskImageCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = taskImageCache.get(oldestKey);
    taskImageCache.delete(oldestKey);
    if (oldest) revokeBlobUrlIfUnused(oldest.blobUrl);
  }

  return entry;
}

export function getCachedTaskImage(
  taskId: string,
  candidates: readonly string[],
): CachedTaskImageEntry | null {
  if (candidates.length === 0) return null;
  const candidateKey = candidates.join("|");
  const exact = taskImageCache.get(taskImageKey(taskId, candidateKey));
  if (exact) return exact;
  for (const candidate of candidates) {
    const hit = taskImageCache.get(taskImageKey(taskId, candidate));
    if (hit) return hit;
  }
  return null;
}

export function getCachedTaskImageDimensions(
  taskId: string,
  candidates: readonly string[],
): TaskImageDimensions | null {
  const cached = getCachedTaskImage(taskId, candidates);
  if (cached?.width && cached?.height) {
    return { width: cached.width, height: cached.height };
  }
  for (const candidate of candidates) {
    const hit = taskImageDimensionsCache.get(taskImageKey(taskId, candidate));
    if (hit) return hit;
  }
  return null;
}

export function recordTaskImageDimensions(
  taskId: string,
  paths: readonly string[],
  width: number,
  height: number,
): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  const dims: TaskImageDimensions = { width: Math.round(width), height: Math.round(height) };
  for (const path of paths) {
    if (!path) continue;
    const fullKey = taskImageKey(taskId, path);
    const cached = taskImageCache.get(fullKey);
    if (cached) {
      cached.width = dims.width;
      cached.height = dims.height;
    }
    taskImageDimensionsCache.delete(fullKey);
    taskImageDimensionsCache.set(fullKey, dims);
  }
  while (taskImageDimensionsCache.size > MAX_CACHED_IMAGE_DIMENSIONS) {
    const oldestKey = taskImageDimensionsCache.keys().next().value;
    if (!oldestKey) break;
    taskImageDimensionsCache.delete(oldestKey);
  }
}

export function invalidateTaskImageCache(taskId?: string, filePath?: string): void {
  const removedUrls = new Set<string>();
  for (const [key, entry] of [...taskImageCache.entries()]) {
    const matchesTask = !taskId || key.startsWith(`${taskId}::`);
    const matchesPath =
      !filePath ||
      entry.resolvedPath === filePath ||
      key === (taskId ? taskImageKey(taskId, filePath) : "");
    if (matchesTask && matchesPath) {
      taskImageCache.delete(key);
      removedUrls.add(entry.blobUrl);
    }
  }
  for (const url of removedUrls) {
    revokeBlobUrlIfUnused(url);
  }
}

export async function fetchTaskImage(
  taskId: string,
  candidates: readonly string[],
  options?: { forceReload?: boolean },
): Promise<CachedTaskImageEntry> {
  if (candidates.length === 0) {
    throw new Error("No image path provided");
  }
  const forceReload = Boolean(options?.forceReload);
  if (!forceReload) {
    const existing = getCachedTaskImage(taskId, candidates);
    if (existing) return existing;
  }

  const candidateKey = candidates.join("|");
  const inflightKey = taskImageKey(taskId, candidateKey);
  if (!forceReload) {
    const inflight = taskImageInflight.get(inflightKey);
    if (inflight) return inflight;
  }

  const job = (async () => {
    let lastError: Error | null = null;
    const token = getSavedAuthToken();
    for (const filePath of candidates) {
      try {
        const headers: Record<string, string> = {};
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
        const url = `/api/tasks/${encodeURIComponent(taskId)}/files/raw?path=${encodeURIComponent(filePath)}`;
        const res = await fetch(url, {
          method: "GET",
          headers,
          credentials: "same-origin",
          cache: forceReload ? "reload" : "default",
        });

        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as {
            error?: { code?: string; message?: string };
          };
          const apiErr = new ApiError(
            errBody.error?.message ?? `HTTP ${res.status}`,
            undefined,
            res.status,
            errBody.error?.code,
          );
          if (res.status === 404 || apiErr.code === "NOT_FOUND") {
            lastError = apiErr;
            continue;
          }
          throw apiErr;
        }

        const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
        if (!contentType.startsWith("image/")) {
          throw new Error(`File is not an image (${contentType || "unknown"})`);
        }

        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        const resolvedPath = decodeHeaderValue(res.headers.get("x-vael-display-path")) ?? filePath;
        const absolutePath = decodeHeaderValue(res.headers.get("x-vael-absolute-path"));
        const sizeHeader = Number(res.headers.get("x-vael-size-bytes"));
        const sizeBytes = Number.isFinite(sizeHeader) && sizeHeader >= 0 ? sizeHeader : blob.size;
        const mountSlug = decodeHeaderValue(res.headers.get("x-vael-mount-slug"));
        const repoRelativePath = decodeHeaderValue(res.headers.get("x-vael-repo-relative-path"));

        return storeTaskImageEntry(taskId, [candidateKey, filePath, resolvedPath], {
          blobUrl,
          resolvedPath,
          absolutePath,
          mimeType: contentType || blob.type || "image/png",
          sizeBytes,
          mountSlug,
          repoRelativePath,
        });
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const isNotFound =
          err instanceof ApiError && (err.status === 404 || err.code === "NOT_FOUND");
        if (!isNotFound) {
          throw lastError;
        }
      }
    }
    throw lastError ?? new Error(`Image not found: ${candidates[0]}`);
  })();

  if (!forceReload) {
    taskImageInflight.set(inflightKey, job);
  }
  try {
    return await job;
  } finally {
    if (taskImageInflight.get(inflightKey) === job) {
      taskImageInflight.delete(inflightKey);
    }
  }
}

function triggerBrowserDownload(href: string, filename: string): void {
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

/**
 * Downloads a task workspace/repo/artifact file via `GET /api/tasks/:id/files/raw?download=1`.
 * Streams directly via browser navigation for large unauthenticated local files (>25 MB), and
 * uses authenticated `fetch` + `Blob` otherwise so Bearer auth and HTTP error toasts work cleanly.
 */
export async function downloadTaskFile(
  taskId: string,
  filePath: string,
  options?: { filename?: string; sizeBytes?: number | null; maxBytes?: number; nodeId?: string },
): Promise<{ filename: string; sizeBytes: number | null }> {
  if (
    typeof options?.maxBytes === "number" &&
    typeof options?.sizeBytes === "number" &&
    options.sizeBytes > options.maxBytes
  ) {
    const maxMb = Number((options.maxBytes / (1024 * 1024)).toFixed(1));
    throw new ApiError(
      `File exceeds the ${maxMb} MB download limit.`,
      undefined,
      400,
      "VALIDATION_ERROR",
      {
        key: "errors.fileDownload.sizeExceeded",
        params: { maxMb },
      },
    );
  }

  const fallbackName =
    options?.filename?.trim() || filePath.trim().split(/[\\/]/).filter(Boolean).pop() || "download";
  const nodeParam = options?.nodeId ? `&nodeId=${encodeURIComponent(options.nodeId)}` : "";
  const url = `/api/tasks/${encodeURIComponent(taskId)}/files/raw?path=${encodeURIComponent(filePath)}&download=1${nodeParam}`;
  const token = getSavedAuthToken();

  if (!token && typeof options?.sizeBytes === "number" && options.sizeBytes > 25_000_000) {
    triggerBrowserDownload(url, fallbackName);
    return { filename: fallbackName, sizeBytes: options.sizeBytes };
  }

  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(url, {
    method: "GET",
    headers,
    credentials: "same-origin",
    cache: "no-cache",
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string; i18n?: VaelErrorI18nMeta };
    };
    throw new ApiError(
      errBody.error?.message ?? `Failed to download file (HTTP ${res.status})`,
      undefined,
      res.status,
      errBody.error?.code,
      errBody.error?.i18n,
    );
  }

  const displayPath = decodeHeaderValue(res.headers.get("x-vael-display-path"));
  const resolvedName =
    options?.filename?.trim() || displayPath?.split(/[\\/]/).filter(Boolean).pop() || fallbackName;
  const sizeHeader = Number(res.headers.get("x-vael-size-bytes"));
  const blob = await res.blob();
  const sizeBytes = Number.isFinite(sizeHeader) && sizeHeader >= 0 ? sizeHeader : blob.size;

  const blobUrl = URL.createObjectURL(blob);
  triggerBrowserDownload(blobUrl, resolvedName);
  window.setTimeout(() => {
    URL.revokeObjectURL(blobUrl);
  }, 60_000);

  return { filename: resolvedName, sizeBytes };
}

export async function fetchAttachmentTextPreview(
  attachmentId: string,
  maxBytes = 512_000,
): Promise<{ text: string; truncated: boolean }> {
  const token = getSavedAuthToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`/api/attachments/${encodeURIComponent(attachmentId)}`, {
    method: "GET",
    headers,
  });
  if (!res.ok) {
    throw new Error(`Failed to load attachment (${res.status})`);
  }
  const buf = await res.arrayBuffer();
  const truncated = buf.byteLength > maxBytes;
  const slice = truncated ? buf.slice(0, maxBytes) : buf;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(slice);
  return { text, truncated };
}

export async function downloadAuthenticatedAttachment(
  attachmentId: string,
  filename: string,
): Promise<void> {
  const token = getSavedAuthToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`/api/attachments/${encodeURIComponent(attachmentId)}?download=1`, {
    method: "GET",
    headers,
  });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status})`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const botRequest = { cache: "no-store", redirect: "error" } as const;
export const vaelApi = {
  botTurns: (taskId: string, signal: AbortSignal) =>
    apiFetch<{ turns: BotConversationTurn[] }>(
      "GET",
      `${BOT_API}/tasks/${encodeURIComponent(taskId)}/turns`,
      undefined,
      { ...botRequest, signal },
    ),
  listBots: (signal: AbortSignal) =>
    apiFetch<BotList>("GET", BOT_API, undefined, { ...botRequest, signal }),
  startBotScan: () => apiFetch<BotScan>("POST", `${BOT_API}/scan`, undefined, botRequest),
  getBotScan: (id: string, signal: AbortSignal) =>
    apiFetch<BotScan>("GET", `${BOT_API}/scan/${encodeURIComponent(id)}`, undefined, {
      ...botRequest,
      signal,
    }),
  cancelBotScan: (id: string) =>
    apiFetch<unknown>("DELETE", `${BOT_API}/scan/${encodeURIComponent(id)}`, undefined, botRequest),
  connectBot: (input: BotConnect) =>
    apiFetch<{ connection: BotConnection }>("POST", BOT_API, input, botRequest),
  updateBot: (id: string, action: BotAction) =>
    apiFetch<{ connection: BotConnection | null }>(
      "POST",
      `${BOT_API}/${encodeURIComponent(id)}`,
      action,
      botRequest,
    ),
  getAuthStatus: async (overrideToken?: string): Promise<HubAuthStatus> => {
    const token = overrideToken !== undefined ? overrideToken.trim() : getSavedAuthToken();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch("/api/auth/status", {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new ApiError(`HTTP ${res.status}`, undefined, res.status);
      }
      return (await res.json()) as HubAuthStatus;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new Error("Connection timed out after 15s.");
      }
      throw err;
    } finally {
      globalThis.clearTimeout(timer);
    }
  },
  getSettings: () => apiFetch<{ settings: GlobalSettings }>("GET", "/api/settings"),
  undoAutomaticLead: () =>
    apiFetch<{ settings: GlobalSettings }>("POST", "/api/settings/undo-auto-lead", {}),
  updateSettings: (patch: GlobalSettingsPatch) =>
    apiFetch<{ settings: GlobalSettings }>("PUT", "/api/settings", patch),
  getPushStatus: (endpoint?: string) =>
    apiFetch<PushStatus>(
      "GET",
      `/api/push/status${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ""}`,
    ),
  subscribePush: (input: PushSubscribeInput) =>
    apiFetch<{ subscription: PushSubscriptionSummary; status: PushStatus }>(
      "POST",
      "/api/push/subscribe",
      input,
    ),
  unsubscribePush: (endpoint: string) =>
    apiFetch<{ removed: boolean; status: PushStatus }>("POST", "/api/push/unsubscribe", {
      endpoint,
    }),
  updatePushLocale: (endpoint: string, locale: string) =>
    apiFetch<{ updated: boolean }>("PATCH", "/api/push/locale", {
      endpoint,
      locale,
    }),
  sendTestPush: () => apiFetch<{ result: PushTestResult }>("POST", "/api/push/test", {}),
  getOrchestratorPreview: () =>
    apiFetch<{ preview: OrchestratorPreview }>("GET", "/api/orchestrator/preview"),
  startReview: (taskId: string, mountSlug: string, mountId?: string) =>
    apiFetch<{ review: ReviewRecord }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/reviews`, {
      mountSlug,
      ...(mountId ? { mountId } : {}),
    }),
  handReviewToLead: (reviewId: string) =>
    apiFetch<{ review: ReviewRecord }>(
      "POST",
      `/api/reviews/${encodeURIComponent(reviewId)}/hand-to-lead`,
      {},
    ),
  dismissReview: (reviewId: string) =>
    apiFetch<{ review: ReviewRecord }>(
      "POST",
      `/api/reviews/${encodeURIComponent(reviewId)}/dismiss`,
      {},
    ),
  getCounselOptions: (taskId: string) =>
    apiFetch<{ options: CounselOptions }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/counsel/options`,
    ),
  seekCounsel: (taskId: string, input: SeekCounselInput) =>
    apiFetch<{ counsel: CounselRecord }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/counsel`,
      input,
    ),
  weighCounsel: (counselId: string) =>
    apiFetch<{ counsel: CounselRecord }>(
      "POST",
      `/api/counsel/${encodeURIComponent(counselId)}/weigh`,
      {},
    ),
  dismissCounsel: (counselId: string) =>
    apiFetch<{ counsel: CounselRecord }>(
      "POST",
      `/api/counsel/${encodeURIComponent(counselId)}/dismiss`,
      {},
    ),
  getOrchestratorStats: (days = 30) =>
    apiFetch<{ stats: OrchestratorStats }>("GET", `/api/orchestrator/stats?days=${days}`),

  listNodes: () => apiFetch<{ nodes: NodeRecord[] }>("GET", "/api/nodes"),
  getHubAddresses: () => apiFetch<HubAddressesResponse>("GET", "/api/hub/addresses"),
  probeNodeEndpoints: (urls: string[]) =>
    apiFetch<ProbeNodeEndpointsResponse>("POST", "/api/nodes/probe", { urls }),
  connectNode: (input: ConnectNodeInput) =>
    apiFetch<{ node: NodeRecord }>("POST", "/api/nodes/connect", input),
  updateNode: (nodeId: string, input: UpdateNodeInput) =>
    apiFetch<{ node: NodeRecord }>("PATCH", `/api/nodes/${encodeURIComponent(nodeId)}`, input),
  testNodeProxy: (nodeId: string, input?: NodeProxyTestInput) =>
    apiFetch<{ result: NodeProxyTestResult }>(
      "POST",
      `/api/nodes/${encodeURIComponent(nodeId)}/proxy/test`,
      input ?? {},
    ),
  reconnectNode: (nodeId: string) =>
    apiFetch<{ node: NodeRecord }>(
      "POST",
      `/api/nodes/${encodeURIComponent(nodeId)}/reconnect`,
      {},
    ),
  removeNode: (nodeId: string) =>
    apiFetch<{ removed: boolean; id: string }>(
      "DELETE",
      `/api/nodes/${encodeURIComponent(nodeId)}`,
    ),
  createHubPairingCode: (ttlSeconds = 600) =>
    apiFetch<{ pairingCode: HubPairingCodeRecord }>("POST", "/api/nodes/pairing-codes", {
      ttlSeconds,
    }),
  drainNode: (nodeId: string, exitWhenIdle = false) =>
    apiFetch<{ result: NodeDrainResult }>(
      "POST",
      `/api/nodes/${encodeURIComponent(nodeId)}/drain`,
      { exitWhenIdle },
    ),
  triggerNodeUpdate: (
    nodeId: string,
    input?: { targetVersion?: string; registryUrl?: string; waitForIdle?: boolean },
  ) =>
    apiFetch<{ result: NodeSelfUpdateResult }>(
      "POST",
      `/api/nodes/${encodeURIComponent(nodeId)}/update`,
      input ?? {},
    ),
  getSystemUpdate: () => apiFetch<{ update: SystemUpdateStatus }>("GET", "/api/system/update"),
  checkSystemUpdate: () =>
    apiFetch<{ update: SystemUpdateStatus }>("POST", "/api/system/update/check", {}),
  getSystemTls: () => apiFetch<{ tls: HubTlsStatus }>("GET", "/api/system/tls"),
  reloadSystemTls: () => apiFetch<{ tls: HubTlsStatus }>("POST", "/api/system/tls/reload", {}),
  getSystemStorage: () => apiFetch<{ storage: SystemStorageReport }>("GET", "/api/system/storage"),
  compactSystemDatabase: (forceVacuum = false) =>
    apiFetch<{
      result: {
        pageSize: number;
        pageCountBefore: number;
        pageCountAfter: number;
        freelistPagesBefore: number;
        freelistPagesAfter: number;
        logicalBytesBefore: number;
        logicalBytesAfter: number;
        autoVacuumBefore: number;
        autoVacuumAfter: number;
        vacuumed: boolean;
        compactedTranscripts: number;
        prunedToolEvents: number;
        compactedEvents: number;
        scrubbedOutbox: number;
        deletedOutbox: number;
      };
      storage: SystemStorageReport;
    }>("POST", "/api/system/compact-db", { forceVacuum }),
  pruneNodeMergedBranches: (nodeId: string) =>
    apiFetch<{ result: NodePruneMergedBranchesResult }>(
      "POST",
      `/api/nodes/${encodeURIComponent(nodeId)}/prune-merged-branches`,
      {},
    ),
  getSystemDrain: () => apiFetch<{ drain: HubDrainStatus }>("GET", "/api/system/drain"),
  scheduleHubDrainRestart: (input?: { waitForIdle?: boolean; triggerExit?: boolean }) =>
    apiFetch<{ drain: HubDrainStatus }>("POST", "/api/system/drain-restart", input ?? {}),
  cancelHubDrainRestart: () =>
    apiFetch<{ drain: HubDrainStatus }>("DELETE", "/api/system/drain-restart"),
  applyHubUpdate: (input?: { targetVersion?: string; force?: boolean; waitForIdle?: boolean }) =>
    apiFetch<{
      result: {
        ok: boolean;
        status: string;
        currentVersion: string;
        targetVersion: string;
        message: string;
      };
      drain?: HubDrainStatus;
    }>("POST", "/api/system/update/apply", input ?? {}),

  listAgents: (refresh = false, nodeId?: string) => {
    const params = new URLSearchParams();
    if (refresh) params.set("refresh", "true");
    if (nodeId) params.set("nodeId", nodeId);
    const qs = params.toString();
    return apiFetch<{ agents: AgentCatalogEntry[] }>("GET", `/api/agents${qs ? `?${qs}` : ""}`);
  },
  getAgentSetupProgress: (nodeId?: string) =>
    apiFetch<{ progress: AgentSetupProgress[] }>(
      "GET",
      `/api/agents/setup-progress${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  installAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: AgentInstallResult }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/install${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  startAgentInstallAsync: (agentId: string, nodeId?: string) => {
    const params = new URLSearchParams({ async: "true" });
    if (nodeId) params.set("nodeId", nodeId);
    return apiFetch<{ accepted: boolean; agentId: string }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/install?${params.toString()}`,
    );
  },
  probeAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: AgentProbeResult }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/probe${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  setupAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{
      result: {
        installed: AgentInstallResult | null;
        probe: AgentProbeResult;
        agent: AgentCatalogEntry | null;
      };
    }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/setup${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  startAgentSetupAsync: (agentId: string, nodeId?: string) => {
    const params = new URLSearchParams({ async: "true" });
    if (nodeId) params.set("nodeId", nodeId);
    return apiFetch<{ accepted: boolean; agentId: string }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/setup?${params.toString()}`,
    );
  },
  cancelAgentSetup: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: { cancelled: boolean } }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/setup/cancel${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  startAgentAuth: (agentId: string, input: StartAgentAuthInput) =>
    apiFetch<{ session: AuthSessionState }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/auth/start`,
      input,
    ),
  respondAgentAuth: (sessionId: string, input: RespondAuthElicitationInput) =>
    apiFetch<{ session: AuthSessionState }>(
      "POST",
      `/api/agents/auth/${encodeURIComponent(sessionId)}/respond`,
      input,
    ),
  relayAgentAuthCallback: (sessionId: string, callbackUrl: string) =>
    apiFetch<{ result: RelayAuthCallbackResult; session: AuthSessionState }>(
      "POST",
      `/api/agents/auth/${encodeURIComponent(sessionId)}/relay-callback`,
      { callbackUrl },
    ),
  cancelAgentAuth: (sessionId: string) =>
    apiFetch<{ session: AuthSessionState }>(
      "POST",
      `/api/agents/auth/${encodeURIComponent(sessionId)}/cancel`,
    ),
  logoutAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: AgentProbeResult }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/auth/logout${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  configureAgent: (agentId: string, input: AgentConfigInput) =>
    apiFetch<{ result: { nodeId: string; agentId: string } }>(
      "PUT",
      `/api/agents/${encodeURIComponent(agentId)}/config`,
      input,
    ),
  unconfigureAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: { nodeId: string; agentId: string } }>(
      "DELETE",
      `/api/agents/${encodeURIComponent(agentId)}/config${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),

  listProfiles: (enabledOnly = false) =>
    apiFetch<{ profiles: AgentProfile[] }>(
      "GET",
      `/api/profiles${enabledOnly ? "?enabledOnly=true" : ""}`,
    ),
  upsertProfile: (input: UpsertAgentProfileInput) =>
    apiFetch<{ profile: AgentProfile }>("POST", "/api/profiles", input),
  deleteProfile: (profileId: string) =>
    apiFetch<{ deleted: boolean; id: string }>(
      "DELETE",
      `/api/profiles/${encodeURIComponent(profileId)}`,
    ),

  listSkills: (nodeId?: string) =>
    apiFetch<{ skills: GlobalSkillRecord[] }>(
      "GET",
      `/api/skills${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),

  listRepos: (q?: string) =>
    apiFetch<{ repos: RepoWithLocations[] }>(
      "GET",
      `/api/repos${q ? `?q=${encodeURIComponent(q)}` : ""}`,
    ),
  listRepoEdges: (repo?: string) =>
    apiFetch<{ edges: RepoEdgeRecord[] }>(
      "GET",
      `/api/repo-edges${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`,
    ),
  browseDirectory: (input?: { nodeId?: string; path?: string; showHidden?: boolean }) =>
    apiFetch<BrowseDirectoryResult>("POST", "/api/fs/browse", input ?? {}),
  registerRepo: (input: {
    repoId?: string;
    localPath?: string;
    remoteUrl?: string;
    slug?: string;
    defaultBranch?: string;
    envCopyPatterns?: string[];
    nodeId?: string;
  }) => apiFetch<{ repo: RepoWithLocations }>("POST", "/api/repos", input),
  cloneRepo: (input: {
    remoteUrl: string;
    parentDir: string;
    folderName?: string;
    slug?: string;
    nodeId?: string;
  }) => apiFetch<{ repo: RepoWithLocations }>("POST", "/api/repos/clone", input),
  createRepo: (input: { parentDir: string; name: string; slug?: string; nodeId?: string }) =>
    apiFetch<{ repo: RepoWithLocations }>("POST", "/api/repos/create", input),
  updateRepo: (repoId: string, input: UpdateRepoInput) =>
    apiFetch<{ repo: RepoWithLocations }>(
      "PATCH",
      `/api/repos/${encodeURIComponent(repoId)}`,
      input,
    ),
  deleteRepo: (repoId: string) =>
    apiFetch<{ deleted: boolean; id: string }>(
      "DELETE",
      `/api/repos/${encodeURIComponent(repoId)}`,
    ),
  removeRepoLocation: (repoId: string, nodeId: string) =>
    apiFetch<{ repo: RepoWithLocations }>(
      "DELETE",
      `/api/repos/${encodeURIComponent(repoId)}/locations/${encodeURIComponent(nodeId)}`,
    ),
  listRepoRefs: (
    repoIdOrSlug: string,
    options?: { fetch?: boolean; nodeId?: string; excludeTaskId?: string },
  ) => {
    const params = new URLSearchParams();
    if (options?.fetch) params.set("fetch", "true");
    if (options?.nodeId) params.set("nodeId", options.nodeId);
    if (options?.excludeTaskId) params.set("excludeTaskId", options.excludeTaskId);
    const qs = params.toString();
    return apiFetch<RepoRefsResult>(
      "GET",
      `/api/repos/${encodeURIComponent(repoIdOrSlug)}/refs${qs ? `?${qs}` : ""}`,
    );
  },

  listTasks: (options?: { summary?: boolean }) =>
    apiFetch<{ tasks: TaskDetail[]; hasBotConnections?: boolean }>(
      "GET",
      `/api/tasks${options?.summary ? "?summary=true" : ""}`,
    ),
  getTask: (
    taskId: string,
    options?: {
      runLimit?: number;
      includeRunIndex?: boolean;
      targetRunId?: string;
      signal?: AbortSignal;
    },
  ) => {
    const params = new URLSearchParams();
    if (options?.runLimit !== undefined) params.set("runLimit", String(options.runLimit));
    if (options?.includeRunIndex) params.set("includeRunIndex", "true");
    if (options?.targetRunId) params.set("targetRunId", options.targetRunId);
    const qs = params.toString();
    return apiFetch<{ task: TaskDetail }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}${qs ? `?${qs}` : ""}`,
      undefined,
      options?.signal ? { signal: options.signal } : undefined,
    );
  },
  listTaskRunsPage: (
    taskId: string,
    options: { beforeRunId?: string; upToRunId?: string; limit?: number },
  ) => {
    const params = new URLSearchParams();
    if (options.beforeRunId) params.set("beforeRunId", options.beforeRunId);
    if (options.upToRunId) params.set("upToRunId", options.upToRunId);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const qs = params.toString();
    return apiFetch<{ runs: RunRecord[]; hasMore: boolean; totalRuns: number }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/runs${qs ? `?${qs}` : ""}`,
    );
  },
  getTaskDiff: (taskId: string, options?: { includePatches?: boolean; signal?: AbortSignal }) => {
    const params = new URLSearchParams();
    if (options?.includePatches === false) {
      params.set("includePatches", "false");
    }
    const qs = params.toString();
    return apiFetch<{ diffs: TaskRepoDiff[] }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/diff${qs ? `?${qs}` : ""}`,
      undefined,
      options?.signal ? { signal: options.signal } : undefined,
    );
  },
  listTaskFiles: (
    taskId: string,
    input?: { relativeDir?: string; showHidden?: boolean; nodeId?: string },
  ) =>
    apiFetch<NodeListTaskFilesResult>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/files/list`,
      input ?? {},
    ),
  readTaskFile: (
    taskId: string,
    input: { filePath: string; maxBytes?: number; nodeId?: string },
    options?: { signal?: AbortSignal },
  ) =>
    apiFetch<{ file: NodeReadTaskFileResult }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/files/read`,
      input,
      options,
    ),
  listTaskTerminals: (taskId: string) =>
    apiFetch<{ terminals: TerminalSessionRecord[] }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/terminals`,
    ),
  createTaskTerminal: (
    taskId: string,
    input?: { cwdScope?: string; title?: string; cols?: number; rows?: number; nodeId?: string },
  ) =>
    apiFetch<{ terminal: TerminalSessionRecord }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/terminals`,
      input ?? {},
    ),
  closeTaskTerminal: (taskId: string, sessionId: string) =>
    apiFetch<{ ok: boolean }>(
      "DELETE",
      `/api/tasks/${encodeURIComponent(taskId)}/terminals/${encodeURIComponent(sessionId)}`,
    ),
  getTaskGitStatus: (taskId: string, options?: { signal?: AbortSignal }) =>
    apiFetch<{ statuses: MountGitStatus[] }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/git-status`,
      undefined,
      options?.signal ? { signal: options.signal } : undefined,
    ),
  listPendingPermissions: (taskId?: string) =>
    apiFetch<{ permissions: PendingPermissionRequest[] }>(
      "GET",
      `/api/permissions${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ""}`,
    ),
  respondRunPermission: (runId: string, requestId: string, input: RespondPermissionInput) =>
    apiFetch<{ ok: boolean }>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/permissions/${encodeURIComponent(requestId)}/respond`,
      input,
    ),
  listPendingElicitations: (taskId?: string) =>
    apiFetch<{ elicitations: PendingElicitationRequest[] }>(
      "GET",
      `/api/elicitations${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ""}`,
    ),
  respondRunElicitation: (runId: string, requestId: string, input: RespondRunElicitationInput) =>
    apiFetch<{ ok: boolean }>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/elicitations/${encodeURIComponent(requestId)}/respond`,
      input,
    ),
  updateRunPermissionMode: (runId: string, permissionMode: "ask" | "auto_edits" | "full_auto") =>
    apiFetch<{ run: RunRecord; autoApprovedCount: number }>(
      "PATCH",
      `/api/runs/${encodeURIComponent(runId)}/permission-mode`,
      { permissionMode },
    ),
  createTask: (input: {
    title?: string;
    prompt?: string;
    specMd?: string;
    preferredNodeId?: string;
    profileId?: string;
    defaultAgentId?: string;
    defaultModel?: string;
    permissionMode?: "ask" | "auto_edits" | "full_auto";
    readOnly?: boolean;
    providerOptions?: Record<string, string>;
    initialRepos?: InitialRepoMountSpec[];
    attachmentIds?: string[];
    references?: PromptReferenceInput[];
    autoStart?: boolean;
    asyncStart?: boolean;
    cwdScope?: string;
    clientRequestId?: string;
  }) => apiFetch<{ task: TaskDetail }>("POST", "/api/tasks", input),
  updateTask: (
    taskId: string,
    input: { title?: string; defaultAgentId?: string; defaultModel?: string },
  ) => apiFetch<{ task: TaskDetail }>("PATCH", `/api/tasks/${encodeURIComponent(taskId)}`, input),
  regenerateTaskTitle: (taskId: string) =>
    apiFetch<{ task: TaskDetail; updated: boolean }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/regenerate-title`,
    ),
  mountRepo: (
    taskId: string,
    input: {
      repoRef: string;
      nodeId?: string;
      mountMode?: MountMode;
      baseRef?: string;
      fetchRemote?: boolean;
    },
  ) =>
    apiFetch<{
      mount: unknown;
      discoveredInstructions: string[];
      discoveredSkills: Array<{ namespacedName: string }>;
      mountModeFallbackReason?: string;
    }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/mounts`, input),
  retargetMount: (
    taskId: string,
    slug: string,
    input: {
      baseRef: string;
      mode?: RetargetMountMode;
      fetchRemote?: boolean;
      mountId?: string;
      nodeId?: string;
    },
  ) =>
    apiFetch<{ mount: TaskRepoRecord; result: NodeRetargetMountResult }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/mounts/${encodeURIComponent(slug)}/retarget`,
      input,
    ),
  unmountRepo: (
    taskId: string,
    slug: string,
    deleteBranch = false,
    options?: { mountId?: string; nodeId?: string },
  ) => {
    const params = new URLSearchParams();
    if (deleteBranch) params.set("deleteBranch", "true");
    if (options?.mountId) params.set("mountId", options.mountId);
    if (options?.nodeId) params.set("nodeId", options.nodeId);
    const qs = params.toString();
    return apiFetch<{ ok: boolean }>(
      "DELETE",
      `/api/tasks/${encodeURIComponent(taskId)}/mounts/${encodeURIComponent(slug)}${qs ? `?${qs}` : ""}`,
    );
  },
  startRun: (
    taskId: string,
    input: {
      prompt: string;
      attachmentIds?: string[];
      references?: PromptReferenceInput[];
      profileId?: string;
      agentId?: string;
      model?: string;
      alias?: string;
      role?: "lead" | "worker" | "reviewer" | "researcher";
      cwdScope?: string;
      nodeId?: string;
      permissionMode?: "ask" | "auto_edits" | "full_auto";
      readOnly?: boolean;
      providerOptions?: Record<string, string>;
      reuseSession?: boolean;
      clientRequestId?: string;
    },
  ) => apiFetch<{ run: RunRecord }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/runs`, input),
  enqueueMessage: (taskId: string, input: EnqueueMessageInput) =>
    apiFetch<{
      queuedMessage: QueuedMessageRecord | null;
      run: RunRecord | null;
      task: TaskDetail;
    }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/queue`, input),
  updateQueuedMessage: (taskId: string, itemId: string, input: UpdateQueuedMessageInput) =>
    apiFetch<{ task: TaskDetail }>(
      "PATCH",
      `/api/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(itemId)}`,
      input,
    ),
  deleteQueuedMessage: (taskId: string, itemId: string) =>
    apiFetch<{ task: TaskDetail }>(
      "DELETE",
      `/api/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(itemId)}`,
    ),
  clearQueuedMessages: (taskId: string) =>
    apiFetch<{ task: TaskDetail }>("DELETE", `/api/tasks/${encodeURIComponent(taskId)}/queue`),
  steerFromQueuedMessage: (taskId: string, itemId: string) =>
    apiFetch<{ run: RunRecord; redirectedRunId: string | null; task: TaskDetail }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(itemId)}/steer`,
      {},
    ),
  resumeQueuedMessages: (taskId: string) =>
    apiFetch<{ run: RunRecord | null; task: TaskDetail }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/queue/resume`,
      {},
    ),
  steerTask: (taskId: string, input: SteerTaskInput) =>
    apiFetch<{ run: RunRecord; redirectedRunId: string | null }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/steer`,
      input,
    ),
  uploadAttachment: async (
    file: File | Blob,
    options?: {
      name?: string;
      source?: AttachmentSource;
      onProgress?: (percent: number) => void;
      signal?: AbortSignal;
    },
  ): Promise<{ attachment: AttachmentRecord }> => {
    const token = getSavedAuthToken();
    const filename =
      options?.name || (file instanceof File && file.name ? file.name : "attachment");
    const mimeType = file.type || "application/octet-stream";

    // Prefer streaming raw binary upload over XMLHttpRequest in browsers so large files
    // report accurate upload progress and support instant AbortController cancellation.
    if (typeof XMLHttpRequest !== "undefined") {
      return await new Promise<{ attachment: AttachmentRecord }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", "/api/attachments", true);
        xhr.responseType = "json";
        xhr.setRequestHeader("Accept", "application/json");
        xhr.setRequestHeader("Content-Type", mimeType);
        xhr.setRequestHeader("X-Vael-Filename", encodeURIComponent(filename));
        if (options?.source) {
          xhr.setRequestHeader("X-Vael-Source", options.source);
        }
        if (token) {
          xhr.setRequestHeader("Authorization", `Bearer ${token}`);
        }

        const onAbort = () => {
          xhr.abort();
        };
        if (options?.signal) {
          if (options.signal.aborted) {
            reject(new DOMException("Upload aborted", "AbortError"));
            return;
          }
          options.signal.addEventListener("abort", onAbort, { once: true });
        }

        const cleanup = () => {
          options?.signal?.removeEventListener("abort", onAbort);
        };

        xhr.upload.addEventListener("progress", (evt) => {
          if (!evt.lengthComputable || evt.total <= 0) return;
          const pct = Math.min(99, Math.max(1, Math.round((evt.loaded / evt.total) * 100)));
          options?.onProgress?.(pct);
        });

        xhr.addEventListener("load", () => {
          cleanup();
          const payload = (xhr.response ??
            (() => {
              try {
                return JSON.parse(xhr.responseText);
              } catch {
                return null;
              }
            })()) as {
            attachment?: AttachmentRecord;
            error?: { code?: string; message?: string };
          } | null;

          if (xhr.status >= 200 && xhr.status < 300 && payload?.attachment) {
            options?.onProgress?.(100);
            resolve({ attachment: payload.attachment });
            return;
          }
          reject(
            new Error(payload?.error?.message ?? `Upload failed (HTTP ${xhr.status || "error"})`),
          );
        });

        xhr.addEventListener("error", () => {
          cleanup();
          reject(new Error("Network error while uploading attachment"));
        });

        xhr.addEventListener("abort", () => {
          cleanup();
          reject(new DOMException("Upload aborted", "AbortError"));
        });

        xhr.send(file);
      });
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": mimeType,
      "X-Vael-Filename": encodeURIComponent(filename),
    };
    if (options?.source) {
      headers["X-Vael-Source"] = options.source;
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch("/api/attachments", {
      method: "POST",
      headers,
      body: file,
      signal: options?.signal,
    });
    const payload = (await res.json()) as {
      attachment: AttachmentRecord;
      error?: { code?: string; message?: string };
    };
    if (!res.ok) {
      throw new Error(payload.error?.message ?? `Upload failed (HTTP ${res.status})`);
    }
    options?.onProgress?.(100);
    return payload;
  },
  discardAttachment: (attachmentId: string) =>
    apiFetch<{ removed: boolean }>(
      "DELETE",
      `/api/attachments/${encodeURIComponent(attachmentId)}`,
    ),
  discardAttachmentsBatch: (ids: string[]) =>
    apiFetch<{ removedIds: string[]; skippedIds: string[] }>(
      "POST",
      "/api/attachments/batch-discard",
      { ids },
    ),
  cancelRun: (runId: string) =>
    apiFetch<{ run: RunRecord }>("POST", `/api/runs/${encodeURIComponent(runId)}/cancel`),
  retryRun: (runId: string) =>
    apiFetch<{ run: RunRecord }>("POST", `/api/runs/${encodeURIComponent(runId)}/retry`),
  getRunRewindPreview: (runId: string) =>
    apiFetch<{ preview: RunRewindPreview }>(
      "GET",
      `/api/runs/${encodeURIComponent(runId)}/rewind-preview`,
    ),
  rewindFromRun: (runId: string, input: RewindRunInput) =>
    apiFetch<{ rewind: TaskRewindRecord; run: RunRecord }>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/rewind`,
      input,
    ),
  getUndoRewindPreview: (rewindId: string) =>
    apiFetch<{ preview: UndoRewindPreview }>(
      "GET",
      `/api/rewinds/${encodeURIComponent(rewindId)}/undo-preview`,
    ),
  undoRewind: (rewindId: string) =>
    apiFetch<{ rewind: TaskRewindRecord; task: TaskDetail }>(
      "POST",
      `/api/rewinds/${encodeURIComponent(rewindId)}/undo`,
    ),
  respondDecision: (decisionId: string, input: { selectedOption?: string; answerText?: string }) =>
    apiFetch<{ decision: DecisionRecord; resumedRun: RunRecord | null }>(
      "POST",
      `/api/decisions/${encodeURIComponent(decisionId)}/respond`,
      input,
    ),
  supersedeDecision: (decisionId: string, reason?: string) =>
    apiFetch<{ decision: DecisionRecord }>(
      "POST",
      `/api/decisions/${encodeURIComponent(decisionId)}/supersede`,
      reason !== undefined ? { reason } : {},
    ),
  restoreDecision: (decisionId: string) =>
    apiFetch<{ decision: DecisionRecord }>(
      "POST",
      `/api/decisions/${encodeURIComponent(decisionId)}/restore`,
      {},
    ),
  closeTask: (
    taskId: string,
    mode: "completed" | "killed",
    deleteBranches = true,
    force = false,
    branchCleanupPolicy?: BranchCleanupPolicy,
  ) =>
    apiFetch<{ task: TaskDetail }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/close`, {
      mode,
      deleteBranches,
      force,
      ...(branchCleanupPolicy ? { branchCleanupPolicy } : {}),
    }),
  reopenTask: (taskId: string) =>
    apiFetch<{
      task: TaskDetail;
      restoredMounts: ReopenTaskRestoredMount[];
      skippedMounts: ReopenTaskSkippedMount[];
    }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/reopen`, {}),
  deleteTask: (taskId: string, input?: { deleteBranches?: boolean; force?: boolean }) =>
    apiFetch<{ deleted: true; taskId: string }>(
      "DELETE",
      `/api/tasks/${encodeURIComponent(taskId)}`,
      input ?? { deleteBranches: true, force: true },
    ),
  previewTaskForkSummary: (taskId: string) =>
    apiFetch<{ summary: TaskForkSummaryResult }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/fork-summary`,
      {},
    ),
  forkTask: (taskId: string, input: ForkTaskInput) =>
    apiFetch<ForkTaskResult>("POST", `/api/tasks/${encodeURIComponent(taskId)}/fork`, input),
  retractRun: (runId: string) =>
    apiFetch<{ retracted: true; task: TaskDetail }>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/retract`,
      {},
    ),

  getRun: (runId: string) =>
    apiFetch<{ run: RunRecord }>("GET", `/api/runs/${encodeURIComponent(runId)}`),
  getRunToolCall: (runId: string, toolId: string, options?: { signal?: AbortSignal }) =>
    apiFetch<{ tool: RunToolCallRecord }>(
      "GET",
      `/api/runs/${encodeURIComponent(runId)}/tools/${encodeURIComponent(toolId)}`,
      undefined,
      options?.signal ? { signal: options.signal } : undefined,
    ),
  getRunLiveSnapshot: (runId: string, options?: { sinceStreamSeq?: number }) => {
    const qs =
      options?.sinceStreamSeq !== undefined && options.sinceStreamSeq > 0
        ? `?sinceStreamSeq=${encodeURIComponent(String(options.sinceStreamSeq))}`
        : "";
    return apiFetch<{ snapshot: RunLiveSnapshot }>(
      "GET",
      `/api/runs/${encodeURIComponent(runId)}/live${qs}`,
    );
  },

  listEvents: (
    sinceSeq = 0,
    taskId?: string,
    limit = 1000,
    opts?: { runId?: string; tail?: boolean; signal?: AbortSignal },
  ) => {
    const params = new URLSearchParams({ sinceSeq: String(sinceSeq), limit: String(limit) });
    if (taskId) params.set("taskId", taskId);
    if (opts?.runId) params.set("runId", opts.runId);
    if (opts?.tail) params.set("tail", "true");
    return apiFetch<{ events: VaelEvent[] }>(
      "GET",
      `/api/events?${params.toString()}`,
      undefined,
      opts?.signal ? { signal: opts.signal } : undefined,
    );
  },

  // --- Hub Migration & Seamless Handoff ---
  getHubHandoffStatus: () =>
    apiFetch<HubHandoffStatusResponse>("GET", "/api/system/hub-handoff/status"),

  issueHubHandoffReceiveCode: (ttlSeconds?: number) =>
    apiFetch<HubHandoffReceiveCodeResponse>(
      "POST",
      "/api/system/hub-handoff/receive-code",
      ttlSeconds ? { ttlSeconds } : {},
    ),

  pushHubHandoff: (input: HubHandoffPushInput) =>
    apiFetch<HubHandoffPushResult>("POST", "/api/system/hub-handoff/push", input),

  clearHubMigrationState: () =>
    apiFetch<{ ok: true; cleared: boolean; migrated: HubMigrationState | null }>(
      "POST",
      "/api/system/hub-handoff/clear",
      {},
    ),

  exportHubBundle: async (options?: {
    allowActiveRuns?: boolean;
  }): Promise<{
    blob: Blob;
    filename: string;
    sourceNodeId: string | null;
    remappedFromLegacy: boolean;
  }> => {
    const token = getSavedAuthToken();
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const query = options?.allowActiveRuns ? "?allowActiveRuns=1" : "";
    const res = await fetch(`/api/system/hub-bundle/export${query}`, {
      method: "POST",
      headers,
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string; details?: Record<string, unknown> };
      };
      throw new ApiError(
        payload.error?.message ?? `HTTP ${res.status}`,
        payload.error?.details,
        res.status,
        payload.error?.code,
      );
    }
    const blob = await res.blob();
    const disposition = res.headers.get("content-disposition") ?? "";
    const filenameMatch = disposition.match(/filename="([^"]+)"/i);
    const defaultDate = new Date().toISOString().slice(0, 10);
    const filename = filenameMatch?.[1]
      ? filenameMatch[1].replace(/\.vael-hub$/i, `-${defaultDate}.vael-hub`)
      : `vael-hub-${defaultDate}.vael-hub`;
    return {
      blob,
      filename,
      sourceNodeId: res.headers.get("x-vael-source-node-id"),
      remappedFromLegacy: res.headers.get("x-vael-remapped-legacy") === "1",
    };
  },

  importHubBundle: async (
    file: File | Blob,
    options?: { force?: boolean },
  ): Promise<HubBundleImportResponse> => {
    const token = getSavedAuthToken();
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      Accept: "application/json",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const query = options?.force === false ? "?force=0" : "?force=1";
    const res = await fetch(`/api/system/hub-bundle/import${query}`, {
      method: "POST",
      headers,
      body: file,
    });
    const payload = (await res.json().catch(() => ({}))) as HubBundleImportResponse & {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    if (!res.ok) {
      throw new ApiError(
        payload.error?.message ?? `HTTP ${res.status}`,
        payload.error?.details,
        res.status,
        payload.error?.code,
      );
    }
    return payload;
  },
};
