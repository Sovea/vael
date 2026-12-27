import type { VaelEvent } from "@vael/shared";
import { ArrowRightLeft, FolderGit2, FolderOpen, GitBranch } from "lucide-react";
import { fileBasename } from "../../lib/live-activity.js";
import type { InspectorToolId } from "../../store/vael-store.js";
import ui from "../../styles/ui.module.css";
import ws from "../../styles/workspace-strip.module.css";
import type { ParsedFileReference } from "../MarkdownView.js";

export function WorkspaceMountEventCard({
  event,
  skillPathByNamespacedName,
  onOpenFile,
  onOpenInspectorTool,
}: {
  event: VaelEvent;
  skillPathByNamespacedName?: Map<string, string>;
  onOpenFile?: (ref: ParsedFileReference) => void;
  onOpenInspectorTool?: (tool: InspectorToolId) => void;
}) {
  const isUnmounted = event.type === "task.repo.unmounted";
  const isRetargeted = event.type === "task.repo.retargeted";
  const slug = String(event.payload.mountSlug ?? "");
  const branch = String(event.payload.branchName ?? "");
  const baseRef = String(event.payload.baseRef ?? "");
  const mountMode = event.payload.mountMode === "direct" ? "direct" : "worktree";
  const fallbackReason =
    typeof event.payload.mountModeFallbackReason === "string"
      ? event.payload.mountModeFallbackReason
      : null;
  const previousBaseRef = String(event.payload.previousBaseRef ?? "");
  const strategyUsed = String(event.payload.strategyUsed ?? "");
  const skills = Array.isArray(event.payload.discoveredSkills)
    ? (event.payload.discoveredSkills as string[])
    : [];
  const instructions = Array.isArray(event.payload.discoveredInstructions)
    ? (event.payload.discoveredInstructions as string[])
    : [];
  const fallbackLabel =
    fallbackReason === "local_mount_in_use"
      ? "Auto-switched to worktree (local checkout in use by another task)"
      : fallbackReason === "no_local_checkout"
        ? "Auto-switched to worktree (no local checkout on target machine)"
        : fallbackReason === "custom_base_ref"
          ? "Using worktree for custom base branch"
          : fallbackReason === "node_unsupported"
            ? "Auto-switched to worktree (node does not support local mounts)"
            : null;
  return (
    <div className={ws.mountEventCard} data-kind={isUnmounted ? "unmounted" : "mounted"}>
      <div className={ws.mountEventTop}>
        <span className={ui.row} style={{ gap: 7 }}>
          {isRetargeted ? (
            <ArrowRightLeft size={13} color="var(--brand-gold)" />
          ) : mountMode === "direct" && !isUnmounted ? (
            <FolderOpen size={13} color="var(--status-review)" />
          ) : (
            <FolderGit2
              size={13}
              color={isUnmounted ? "var(--status-closed)" : "var(--status-review)"}
            />
          )}
          <span style={{ fontWeight: 580 }}>
            {isUnmounted ? "Unmounted" : isRetargeted ? "Switched base for" : "Mounted"}{" "}
            {!isUnmounted && onOpenInspectorTool ? (
              <button
                type="button"
                className="mono"
                style={{
                  border: 0,
                  background: "transparent",
                  color: "inherit",
                  padding: 0,
                  fontWeight: 580,
                  cursor: "pointer",
                  textDecoration: "underline",
                  textDecorationColor: "var(--border-strong)",
                  textUnderlineOffset: 2,
                }}
                title={`Browse files in repos/${slug}`}
                onClick={() => onOpenInspectorTool("files")}
              >
                repos/{slug}
              </button>
            ) : (
              <span className="mono">repos/{slug}</span>
            )}
          </span>
          {!isUnmounted && !isRetargeted && mountMode === "direct" && (
            <span className={ui.monoChip} style={{ fontSize: 10.5, padding: "1px 6px" }}>
              local
            </span>
          )}
        </span>
        {branch && (
          <span className={ui.monoChip}>
            <GitBranch size={10} style={{ marginRight: 4, verticalAlign: "middle" }} />
            {branch}
          </span>
        )}
      </div>
      {!isUnmounted && (
        <div className={ws.mountEventMeta}>
          {isRetargeted && previousBaseRef && baseRef ? (
            <span>
              <span className="mono">{previousBaseRef}</span> to{" "}
              <span className="mono">{baseRef}</span>
              {strategyUsed ? ` (${strategyUsed})` : ""}
            </span>
          ) : mountMode === "direct" ? (
            <span>local checkout</span>
          ) : (
            baseRef && <span>from {baseRef}</span>
          )}
          {fallbackLabel && <span>{fallbackLabel}</span>}
          {instructions.map((inst) =>
            onOpenFile ? (
              <button
                key={inst}
                type="button"
                className={ui.monoChip}
                style={{ cursor: "pointer", fontSize: 11, padding: "1px 6px" }}
                title={`Preview ${inst}`}
                onClick={() => onOpenFile({ path: inst })}
              >
                {fileBasename(inst)}
              </button>
            ) : (
              <span key={inst} className="mono">
                {fileBasename(inst)}
              </span>
            ),
          )}
          {skills.map((skillName) => {
            const skillPath = skillPathByNamespacedName?.get(skillName);
            return skillPath && onOpenFile ? (
              <button
                key={skillName}
                type="button"
                className={ui.monoChip}
                style={{ cursor: "pointer", fontSize: 11, padding: "1px 6px" }}
                title={`Preview skill ${skillName}`}
                onClick={() => onOpenFile({ path: skillPath })}
              >
                ${skillName}
              </button>
            ) : (
              <span key={skillName} className="mono">
                ${skillName}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
