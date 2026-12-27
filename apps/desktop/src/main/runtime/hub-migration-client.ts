import { normalizeHubUrl } from "../../common/utils/window.js";

export interface DownloadedHubBundle {
  readonly buffer: Buffer;
  readonly sourceNodeId: string | null;
  readonly remappedFromLegacy: boolean;
  readonly bundleSha256: string | null;
}

export interface UploadedHubBundleResult {
  readonly importedSourceNodeId: string | null;
  readonly newMachineNodeId: string;
  readonly reattachPairingCode: string;
  readonly tasksImported: number;
  readonly nodesImported: number;
  readonly reposImported: number;
  readonly attachmentsRestored: number;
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
  return (await res.json()) as UploadedHubBundleResult;
}
