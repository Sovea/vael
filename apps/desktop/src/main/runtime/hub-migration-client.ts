import { buildNodeReattachCommand } from "@vael/shared";
import { normalizeHubUrl } from "../../common/utils/window.js";

export interface DownloadedHubBundle {
  readonly buffer: Buffer;
  readonly sourceNodeId: string | null;
  readonly remappedFromLegacy: boolean;
  readonly bundleSha256: string | null;
}

export interface UploadedHubBundleResult {
  readonly targetUrl?: string;
  readonly importedSourceNodeId: string | null;
  readonly newMachineNodeId: string;
  readonly promotedExistingNode?: boolean;
  readonly reattachPairingCode: string;
  readonly reattachCommand?: string;
  readonly tasksImported: number;
  readonly nodesImported: number;
  readonly reposImported: number;
  readonly attachmentsRestored: number;
  readonly reloaded?: boolean;
  readonly restartRequired: boolean;
}

export async function downloadHubBundle(
  hubUrl: string,
  options: {
    readonly token?: string;
    readonly allowActiveRuns?: boolean;
    readonly signal?: AbortSignal;
    readonly fetchFn?: typeof fetch;
  } = {},
): Promise<DownloadedHubBundle> {
  const normalized = normalizeHubUrl(hubUrl);
  if (!normalized) {
    throw new Error("Invalid source Hub URL.");
  }
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const headers: Record<string, string> = {};
  if (options.token?.trim()) {
    headers.Authorization = `Bearer ${options.token.trim()}`;
  }
  const qs = options.allowActiveRuns ? "?allowActiveRuns=1" : "";
  const res = await fetchFn(`${normalized}/api/system/hub-bundle/export${qs}`, {
    method: "POST",
    headers,
    signal: options.signal,
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new Error(errBody?.error?.message ?? `Hub export failed (HTTP ${res.status}).`);
  }
  const arrayBuf = await res.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuf),
    sourceNodeId: res.headers.get("x-vael-source-node-id"),
    remappedFromLegacy: res.headers.get("x-vael-remapped-legacy") === "1",
    bundleSha256: res.headers.get("x-vael-bundle-sha256"),
  };
}

export async function uploadHubBundle(
  hubUrl: string,
  bundle: Buffer,
  options: {
    readonly token?: string;
    readonly handoffCode?: string;
    readonly force?: boolean;
    readonly signal?: AbortSignal;
    readonly fetchFn?: typeof fetch;
  } = {},
): Promise<UploadedHubBundleResult> {
  const normalized = normalizeHubUrl(hubUrl);
  if (!normalized) {
    throw new Error("Invalid target Hub URL.");
  }
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
  };
  if (options.handoffCode?.trim()) {
    headers["X-Vael-Handoff-Code"] = options.handoffCode.trim();
  }
  if (options.token?.trim()) {
    headers.Authorization = `Bearer ${options.token.trim()}`;
  }
  const qs = options.force ? "?force=1" : "";
  const res = await fetchFn(`${normalized}/api/system/hub-bundle/import${qs}`, {
    method: "POST",
    headers,
    body: new Uint8Array(bundle),
    signal: options.signal,
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new Error(errBody?.error?.message ?? `Hub import failed (HTTP ${res.status}).`);
  }
  const payload = (await res.json()) as UploadedHubBundleResult;
  return {
    ...payload,
    targetUrl: normalized,
    promotedExistingNode: Boolean(payload.promotedExistingNode),
    reloaded: Boolean(payload.reloaded),
    reattachCommand:
      payload.reattachCommand ??
      buildNodeReattachCommand({
        hubUrl: normalized,
        pairingCode: payload.reattachPairingCode,
        nodeId: payload.importedSourceNodeId,
      }),
  };
}

/**
 * Preferred Hub handoff flow: delegates export, encrypted-first probing, server-to-server push,
 * and split-brain locking to the source Hub's `POST /api/system/hub-handoff/push` endpoint.
 * Falls back transparently to client-relayed download+upload only if the source Hub is an older
 * version that returns `404` for `/api/system/hub-handoff/push`.
 */
export async function pushHubHandoffViaLocalHub(
  localHubUrl: string,
  options: {
    readonly targetUrl: string;
    readonly localToken?: string;
    readonly targetAuthToken?: string;
    readonly handoffCode?: string;
    readonly force?: boolean;
    readonly allowActiveRuns?: boolean;
    readonly signal?: AbortSignal;
    readonly fetchFn?: typeof fetch;
  },
): Promise<
  Required<
    Pick<
      UploadedHubBundleResult,
      | "targetUrl"
      | "promotedExistingNode"
      | "reloaded"
      | "reattachCommand"
      | "newMachineNodeId"
      | "reattachPairingCode"
      | "tasksImported"
      | "nodesImported"
      | "reposImported"
      | "attachmentsRestored"
      | "restartRequired"
    >
  > & { readonly importedSourceNodeId: string | null }
> {
  const normalizedLocal = normalizeHubUrl(localHubUrl);
  const normalizedTarget = normalizeHubUrl(options.targetUrl);
  if (!normalizedLocal) {
    throw new Error("Invalid local Hub URL.");
  }
  if (!normalizedTarget) {
    throw new Error("Invalid target Hub URL.");
  }

  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (options.localToken?.trim()) {
    headers.Authorization = `Bearer ${options.localToken.trim()}`;
  }

  const pushRes = await fetchFn(`${normalizedLocal}/api/system/hub-handoff/push`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      targetUrl: normalizedTarget,
      handoffCode: options.handoffCode?.trim() || undefined,
      targetAuthToken: options.targetAuthToken?.trim() || undefined,
      force: options.force ?? true,
      allowActiveRuns: options.allowActiveRuns ?? false,
      markMigrated: true,
    }),
    signal: options.signal,
  });

  if (pushRes.status === 404) {
    // Backwards-compatible fallback for older local Hubs without `/api/system/hub-handoff/push`.
    const downloaded = await downloadHubBundle(normalizedLocal, {
      token: options.localToken,
      allowActiveRuns: options.allowActiveRuns,
      signal: options.signal,
      fetchFn,
    });
    const uploaded = await uploadHubBundle(normalizedTarget, downloaded.buffer, {
      token: options.targetAuthToken,
      handoffCode: options.handoffCode,
      force: options.force ?? true,
      signal: options.signal,
      fetchFn,
    });
    return {
      targetUrl: uploaded.targetUrl ?? normalizedTarget,
      importedSourceNodeId: uploaded.importedSourceNodeId,
      newMachineNodeId: uploaded.newMachineNodeId,
      promotedExistingNode: Boolean(uploaded.promotedExistingNode),
      reattachPairingCode: uploaded.reattachPairingCode,
      reattachCommand:
        uploaded.reattachCommand ??
        buildNodeReattachCommand({
          hubUrl: normalizedTarget,
          pairingCode: uploaded.reattachPairingCode,
          nodeId: uploaded.importedSourceNodeId,
        }),
      tasksImported: uploaded.tasksImported,
      nodesImported: uploaded.nodesImported,
      reposImported: uploaded.reposImported,
      attachmentsRestored: uploaded.attachmentsRestored,
      reloaded: Boolean(uploaded.reloaded),
      restartRequired: uploaded.restartRequired,
    };
  }

  if (!pushRes.ok) {
    const errBody = (await pushRes.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new Error(errBody?.error?.message ?? `Hub handoff push failed (HTTP ${pushRes.status}).`);
  }

  const pushed = (await pushRes.json()) as {
    targetUrl: string;
    targetNodeId: string | null;
    importedSourceNodeId: string | null;
    promotedExistingNode: boolean;
    reattachPairingCode: string;
    reattachCommand: string;
    tasksImported: number;
    nodesImported: number;
    reposImported: number;
    attachmentsRestored: number;
    reloaded: boolean;
    restartRequired: boolean;
  };
  return {
    targetUrl: pushed.targetUrl || normalizedTarget,
    importedSourceNodeId: pushed.importedSourceNodeId ?? null,
    newMachineNodeId: pushed.targetNodeId ?? "",
    promotedExistingNode: Boolean(pushed.promotedExistingNode),
    reattachPairingCode: pushed.reattachPairingCode,
    reattachCommand: pushed.reattachCommand,
    tasksImported: pushed.tasksImported,
    nodesImported: pushed.nodesImported,
    reposImported: pushed.reposImported,
    attachmentsRestored: pushed.attachmentsRestored,
    reloaded: Boolean(pushed.reloaded),
    restartRequired: Boolean(pushed.restartRequired),
  };
}
