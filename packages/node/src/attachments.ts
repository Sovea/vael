import { copyFile, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BRAND, type NodeExecuteRunRequest, VaelError } from "@vael/shared";
import type { MaterializedRunAttachment } from "./providers/types.js";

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
 * - For in-process local nodes (`hubLocalPath` provided): direct file copy.
 * - For remote/separate-process WS nodes: authenticated HTTP binary pull using
 *   the run-scoped `VAEL_RUN_TOKEN` (zero base64 / zero WS frame bloat).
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

  const materialized: MaterializedRunAttachment[] = [];

  for (const att of list) {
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
      const tmpPath = `${targetAbsPath}.tmp-${process.pid}-${Date.now()}`;
      try {
        if (att.hubLocalPath) {
          await copyFile(att.hubLocalPath, tmpPath);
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
          const arrayBuf = await res.arrayBuffer();
          await writeFile(tmpPath, Buffer.from(arrayBuf));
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
    materialized.push({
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
    });
  }

  return materialized;
}

export function formatAttachedFilesPromptBlock(
  attachments: readonly MaterializedRunAttachment[],
): string | null {
  if (attachments.length === 0) return null;
  const lines: string[] = [
    `[${BRAND.name} Attached Files]`,
    "The user attached the following files for this turn, stored in the task workspace (outside Git repository worktrees):",
  ];
  for (const att of attachments) {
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
    lines.push(`- \`${att.name}\` (${metaParts.join(", ")}) — ${pathPart}`);
  }
  lines.push(
    "Inspect these files directly with your file/image reading or shell tools as needed. Do not commit them into repository worktrees unless explicitly asked.",
  );
  return lines.join("\n");
}
