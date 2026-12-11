import { useMemo } from "react";
import { type PromptReferenceCatalog, tokenizePromptReferences } from "../lib/prompt-tokens.js";
import { ReferenceToken } from "./ReferenceToken.js";

export function PromptRichText({
  text,
  catalog,
  onOpenFile,
  onOpenRepoFiles,
  onOpenTopology,
}: {
  text: string;
  catalog: PromptReferenceCatalog;
  onOpenFile?: (filePath: string) => void;
  onOpenRepoFiles?: (mountSlug: string) => void;
  onOpenTopology?: () => void;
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

        const handleClick =
          isClickableFile || isClickableRepo || isClickableStack
            ? () => {
                if (seg.workspaceFilePath && onOpenFile) {
                  onOpenFile(seg.workspaceFilePath);
                } else if (seg.mountedRepoSlug && onOpenRepoFiles) {
                  onOpenRepoFiles(seg.mountedRepoSlug);
                } else if (seg.kind === "stack" && onOpenTopology) {
                  onOpenTopology();
                }
              }
            : undefined;

        const tooltip = isClickableFile
          ? `${seg.tooltip} — Click to preview SKILL.md`
          : isClickableRepo
            ? `${seg.tooltip} — Click to browse files`
            : isClickableStack
              ? `${seg.tooltip} — Click to open Topology`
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
