import { createWriteStream } from "node:fs";
import { copyFile, link, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BRAND, type NodeExecuteRunRequest, VaelError } from "@vael/shared";
import type { MaterializedRunAttachment } from "./providers/types.js";

const MATERIALIZE_CONCURRENCY = 4;
export const ATTACHMENT_MANIFEST_THRESHOLD = 12;
export const ATTACHMENT_MANIFEST_REL_PATH = ".vael/attachments/_manifest.json";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

/**
 * Materialize all attachments for a run into `<workspaceDir>/.vael/attachments/`
 * on the execution node (never inside Git repo worktrees).
 *
 * - Runs with bounded concurrency (`MATERIALIZE_CONCURRENCY = 4`).
 * - For local hub paths (`hubLocalPath` provided): zero-copy hardlink first, falling back to `copyFile`.
 * - For remote/separate-process WS nodes: authenticated HTTP streaming pull to disk (O(1) RAM).
 * - For high-volume turns (> 12 files): writes `.vael/attachments/_manifest.json` for compact agent access.
 */
export async function materializeRunAttachments(
  workspaceDir: string,
  resolvedCwd: string,
  request: NodeExecuteRunRequest,
): Promise<MaterializedRunAttachment[]> {
  const list = request.attachments ?? [];
  if (list.length === 0) return [];

  const resolvedWorkspace = path.resolve(workspaceDir);
  const attachmentsRoot = path.resolve(resolvedWorkspace, ".vael", "attachments");
  await mkdir(attachmentsRoot, { recursive: true });

  const hubUrl = request.env.VAEL_HUB_URL?.replace(/\/+$/, "");
  const runToken = request.env.VAEL_RUN_TOKEN;

  const materialized: Array<MaterializedRunAttachment | undefined> = new Array(list.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= list.length) return;
      const att = list[idx];
      if (!att) return;

      const cleanRel = att.workspaceRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const targetAbsPath = path.resolve(resolvedWorkspace, cleanRel);
      if (
        targetAbsPath !== attachmentsRoot &&
        !targetAbsPath.startsWith(`${attachmentsRoot}${path.sep}`)
      ) {
        throw new VaelError(
          "VALIDATION_ERROR",
          `Attachment path '${att.workspaceRelPath}' escapes .vael/attachments/`,
        );
      }

      await mkdir(path.dirname(targetAbsPath), { recursive: true });

      let alreadyPresent = false;
      try {
        const existing = await stat(targetAbsPath);
        if (existing.isFile() && existing.size === att.sizeBytes) {
          alreadyPresent = true;
        }
      } catch {
        // File not materialized yet
      }

      if (!alreadyPresent) {
        const tmpPath = `${targetAbsPath}.tmp-${process.pid}-${Date.now()}-${idx}`;
        try {
          if (att.hubLocalPath) {
            try {
              await link(att.hubLocalPath, tmpPath);
            } catch {
              await copyFile(att.hubLocalPath, tmpPath);
            }
          } else if (hubUrl && runToken) {
            const res = await fetch(`${hubUrl}/api/mcp/attachments/${encodeURIComponent(att.id)}`, {
              method: "GET",
              headers: {
                Authorization: `Bearer ${runToken}`,
              },
            });
            if (!res.ok) {
              const errText = await res.text().catch(() => "");
              throw new VaelError(
                "INTERNAL_ERROR",
                `Failed to download attachment '${att.name}' (${att.id}) from hub: HTTP ${res.status} ${errText.slice(0, 200)}`,
              );
            }
            if (res.body) {
              const nodeReadable = Readable.fromWeb(
                res.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
              );
              await pipeline(nodeReadable, createWriteStream(tmpPath));
            } else {
              const arrayBuf = await res.arrayBuffer();
              await writeFile(tmpPath, Buffer.from(arrayBuf));
            }
          } else {
            throw new VaelError(
              "INTERNAL_ERROR",
              `Cannot materialize attachment '${att.name}' (${att.id}): neither hubLocalPath nor VAEL_HUB_URL/VAEL_RUN_TOKEN is available`,
            );
          }
          await rename(tmpPath, targetAbsPath);
        } catch (err) {
          await unlink(tmpPath).catch(() => {});
          throw err;
        }
      }

      const cwdRel = toPosixPath(path.relative(resolvedCwd, targetAbsPath)) || cleanRel;
      materialized[idx] = {
        id: att.id,
        kind: att.kind,
        source: att.source,
        name: att.name,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        lineCount: att.lineCount ?? null,
        workspaceRelPath: cleanRel,
        cwdRelativePath: cwdRel,
        absolutePath: targetAbsPath,
      };
    }
  };

  const workerCount = Math.min(MATERIALIZE_CONCURRENCY, list.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const ordered = materialized.filter(
    (item): item is MaterializedRunAttachment => item !== undefined,
  );

  if (ordered.length > ATTACHMENT_MANIFEST_THRESHOLD) {
    const manifestAbs = path.resolve(resolvedWorkspace, ATTACHMENT_MANIFEST_REL_PATH);
    const tmpManifest = `${manifestAbs}.tmp-${process.pid}-${Date.now()}`;
    const totalBytes = ordered.reduce((sum, a) => sum + a.sizeBytes, 0);
    const payload = {
      runId: request.runId,
      totalCount: ordered.length,
      totalBytes,
      files: ordered.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        source: a.source,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        lineCount: a.lineCount,
        workspaceRelPath: a.workspaceRelPath,
        cwdRelativePath: a.cwdRelativePath,
        absolutePath: a.absolutePath,
      })),
    };
    try {
      await writeFile(tmpManifest, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await rename(tmpManifest, manifestAbs);
    } catch {
      await unlink(tmpManifest).catch(() => {});
    }
  }

  return ordered;
}

/**
 * Resolve inline attachment citation tokens (`@att_...`) inside the user's prompt so the
 * coding agent directly sees the filename and materialized workspace path in context.
 */
export function resolveInlineAttachmentTokens(
  prompt: string,
  attachments: readonly MaterializedRunAttachment[],
): string {
  if (!prompt || attachments.length === 0) return prompt;
  const byId = new Map(attachments.map((att) => [att.id.toLowerCase(), att]));
  return prompt.replace(/(?<![a-zA-Z0-9._%+-])@(att_[a-zA-Z0-9_-]+)/g, (match, id: string) => {
    const att = byId.get(id.toLowerCase());
    if (!att) return match;
    return `\`${att.name}\` (\`${att.cwdRelativePath}\`)`;
  });
}

function formatAttachmentLine(att: MaterializedRunAttachment): string {
  const metaParts: string[] = [att.mimeType, formatSize(att.sizeBytes)];
  if (att.lineCount !== null && att.lineCount > 0) {
    metaParts.push(`${att.lineCount} lines`);
  }
  if (att.source === "pasted_text") {
    metaParts.push("pasted text");
  }
  const pathPart =
    att.cwdRelativePath === att.workspaceRelPath
      ? `\`${att.workspaceRelPath}\` (abs: \`${att.absolutePath}\`)`
      : `\`${att.cwdRelativePath}\` (workspace: \`${att.workspaceRelPath}\`, abs: \`${att.absolutePath}\`)`;
  return `- \`${att.name}\` (${metaParts.join(", ")}) — ${pathPart}`;
}

export function formatAttachedFilesPromptBlock(
  attachments: readonly MaterializedRunAttachment[],
): string | null {
  if (attachments.length === 0) return null;
  const lines: string[] = [
    `[${BRAND.name} Attached Files]`,
    "The user attached the following files for this turn, stored in the task workspace (outside Git repository worktrees):",
  ];

  if (attachments.length > ATTACHMENT_MANIFEST_THRESHOLD) {
    const totalBytes = attachments.reduce((sum, a) => sum + a.sizeBytes, 0);
    const imageCount = attachments.filter((a) => a.kind === "image").length;
    const fileCount = attachments.length - imageCount;
    lines.push(
      `Summary: ${attachments.length} files (${imageCount} images, ${fileCount} other files; total ${formatSize(totalBytes)}).`,
    );
    lines.push(
      `Complete structured manifest: \`${ATTACHMENT_MANIFEST_REL_PATH}\` (read this file to inspect all ${attachments.length} paths and metadata).`,
    );
    lines.push("First 8 files:");
    for (const att of attachments.slice(0, 8)) {
      lines.push(formatAttachmentLine(att));
    }
    lines.push(
      `... and ${attachments.length - 8} more files listed in \`${ATTACHMENT_MANIFEST_REL_PATH}\`.`,
    );
  } else {
    for (const att of attachments) {
      lines.push(formatAttachmentLine(att));
    }
  }

  lines.push(
    "Inspect these files directly with your file/image reading or shell tools as needed. Do not commit them into repository worktrees unless explicitly asked.",
  );
  return lines.join("\n");
}
