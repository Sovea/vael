import { useMemo } from "react";
import { type PromptReferenceCatalog, tokenizePromptReferences } from "../lib/prompt-tokens.js";
import { useVaelStore } from "../store/vael-store.js";
import { ReferenceToken } from "./ReferenceToken.js";

export function PromptRichText({
  text,
  catalog,
  onOpenFile,
  onOpenRepoFiles,
  onOpenTopology,
  onOpenTask,
}: {
  text: string;
  catalog: PromptReferenceCatalog;
  onOpenFile?: (filePath: string) => void;
  onOpenRepoFiles?: (mountSlug: string) => void;
  onOpenTopology?: () => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const segments = useMemo(() => tokenizePromptReferences(text, catalog), [text, catalog]);

  return (
    <>
      {segments.map((seg) => {
        if (seg.kind === "text") {
          return <span key={`t-${seg.start}`}>{seg.raw}</span>;
        }

        const isClickableFile = Boolean(seg.workspaceFilePath && onOpenFile);
        const isClickableRepo = Boolean(seg.mountedRepoSlug && onOpenRepoFiles);
        const isClickableStack = Boolean(seg.kind === "stack" && onOpenTopology);
        const isClickableTask = Boolean(seg.kind === "task" && seg.taskId);

        const handleClick =
          isClickableFile || isClickableRepo || isClickableStack || isClickableTask
            ? () => {
                if (seg.workspaceFilePath && onOpenFile) {
                  onOpenFile(seg.workspaceFilePath);
                } else if (seg.mountedRepoSlug && onOpenRepoFiles) {
                  onOpenRepoFiles(seg.mountedRepoSlug);
                } else if (seg.kind === "stack" && onOpenTopology) {
                  onOpenTopology();
                } else if (seg.taskId) {
                  if (onOpenTask) {
                    onOpenTask(seg.taskId);
                  } else {
                    useVaelStore.getState().selectTask(seg.taskId);
                  }
                }
              }
            : undefined;

        const tooltip = isClickableFile
          ? `${seg.tooltip} — Click to preview SKILL.md`
          : isClickableRepo
            ? `${seg.tooltip} — Click to browse files`
            : isClickableStack
              ? `${seg.tooltip} — Click to open Topology`
              : isClickableTask
                ? `${seg.tooltip} — Click to open task`
                : seg.tooltip;

        return (
          <ReferenceToken
            key={`r-${seg.start}`}
            kind={seg.kind}
            name={seg.name}
            tooltip={tooltip}
            onClick={handleClick}
          />
        );
      })}
    </>
  );
}
