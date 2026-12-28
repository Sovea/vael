import { useT } from "@vael/i18n/react";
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
  const { t, rich } = useT();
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
      ? t("tasks.mount.event.fallbackInUse")
      : fallbackReason === "no_local_checkout"
        ? t("tasks.mount.event.fallbackNoLocal")
        : fallbackReason === "custom_base_ref"
          ? t("tasks.mount.event.fallbackCustomBase")
          : fallbackReason === "node_unsupported"
            ? t("tasks.mount.event.fallbackNodeUnsupported")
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
            {isUnmounted
              ? t("tasks.mount.event.unmounted")
              : isRetargeted
                ? t("tasks.mount.event.switchedBase")
                : t("tasks.mount.event.mounted")}{" "}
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
                title={t("tasks.mount.event.browseFilesTitle", { slug })}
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
              {t("tasks.mount.event.localChip")}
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
              {rich(
                "tasks.mount.event.retargetedRange",
                { from: previousBaseRef, to: baseRef },
                {
                  from: (children) => <span className="mono">{children}</span>,
                  to: (children) => <span className="mono">{children}</span>,
                },
              )}
              {strategyUsed ? ` (${strategyUsed})` : ""}
            </span>
          ) : mountMode === "direct" ? (
            <span>{t("tasks.mount.event.localCheckout")}</span>
          ) : (
            baseRef && <span>{t("tasks.mount.event.fromBase", { baseRef })}</span>
          )}
          {fallbackLabel && <span>{fallbackLabel}</span>}
          {instructions.map((inst) =>
            onOpenFile ? (
              <button
                key={inst}
                type="button"
                className={ui.monoChip}
                style={{ cursor: "pointer", fontSize: 11, padding: "1px 6px" }}
                title={t("tasks.mount.event.previewFileTitle", { path: inst })}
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
                title={t("tasks.mount.event.previewSkillTitle", { name: skillName })}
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
