import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { HubBundleImportResponse, HubTlsStatus } from "@vael/shared";
import type { WebSocket } from "ws";
import { parseByteRangeHeader } from "../attachments.js";
import type { RunTokenClaims, VaelControlPlane } from "../control-plane.js";
import type { HubOutboundNodeManager } from "../outbound-node-manager.js";
import type { HubHandoffService } from "../services/hub-handoff-service.js";
import type { UpdateService } from "../services/update-service.js";

/**
 * Shared read/action surface passed to modular HTTP route registrars under `routes/*`.
 * `controlPlane` is accessed via a getter so in-place Hub hot-reload swaps take effect
 * immediately across every route without stale closures.
 */
export interface ServerRouteContext {
  readonly controlPlane: VaelControlPlane;
  readonly host: string;
  readonly port: number;
  readonly webDistDir: string | null;
  readonly updateService: UpdateService;
  readonly hubHandoff: HubHandoffService;
  readonly outboundNodes: HubOutboundNodeManager;
  readonly wsNodeById: Map<string, WebSocket>;
  readonly pairExchangeAttempts: number[];
  getListenPort(): number;
  isTlsEnabled(): boolean;
  getTlsStatus(): HubTlsStatus;
  reloadTlsCertificate(): Promise<HubTlsStatus>;
  importAndReloadHubBundle(
    bundleBuffer: Buffer,
    options: { force: boolean },
  ): Promise<HubBundleImportResponse>;
  authenticateMcpHeader(
    authHeader: string | undefined,
    options?: { allowAdviser?: boolean; allowIntegration?: boolean },
  ): RunTokenClaims;
}

export function buildSafeContentDisposition(
  disposition: "inline" | "attachment",
  filename: string,
): string {
  const asciiFallback =
    filename
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_")
      .trim() || "attachment";
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function streamAttachmentResponse(
  filePath: string,
  sizeBytes: number,
  rangeHeader: string | undefined,
  baseHeaders: Record<string, string>,
): Response {
  const parsedRange = parseByteRangeHeader(rangeHeader, sizeBytes);
  if (parsedRange?.kind === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: {
        ...baseHeaders,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes */${sizeBytes}`,
      },
    });
  }
  if (parsedRange?.kind === "valid") {
    const { start, end } = parsedRange;
    const chunkLen = end - start + 1;
    const webStream = Readable.toWeb(
      createReadStream(filePath, { start, end }),
    ) as ReadableStream<Uint8Array>;
    return new Response(webStream, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${sizeBytes}`,
        "Content-Length": String(chunkLen),
      },
    });
  }
  const webStream = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
  return new Response(webStream, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Accept-Ranges": "bytes",
      "Content-Length": String(sizeBytes),
    },
  });
}
