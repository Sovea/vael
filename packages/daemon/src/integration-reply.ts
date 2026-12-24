import {
  getTranscriptBlocks,
  type IntegrationLive,
  type ReplyMode,
  type RunStreamOp,
  type RunTranscript,
  type RunTranscriptBlock,
  type TranscriptAccumulator,
  toolBoundary,
} from "@vael/shared";

export type RunJournalOp = RunStreamOp | { kind: "reply_mode"; mode: ReplyMode };
type Preview = Pick<IntegrationLive, "state" | "text">;

/** Publish only coarse action types. A successful call says nothing about the task outcome. */
export function integrationActivity(blocks: readonly RunTranscriptBlock[], terminal = false) {
  const activity: NonNullable<IntegrationLive["activity"]> = [];
  for (let i = blocks.length - 1; i >= 0 && i >= blocks.length - 128 && activity.length < 6; i--) {
    const block = blocks[i];
    if (block?.kind !== "tool") continue;
    const { kind, status } = block.tool;
    if (kind === "think" || (terminal && status === "running")) continue;
    const safeKind =
      kind === "read" ||
      kind === "edit" ||
      kind === "search" ||
      kind === "execute" ||
      kind === "fetch"
        ? kind
        : "tool";
    activity.unshift({ kind: safeKind, status });
  }
  return activity.length ? { activity } : {};
}

/** Use the same selection and paragraph boundaries for previews, delivery and history. */
function selectText(blocks: readonly RunTranscriptBlock[], finalOnly = false, limit = Infinity) {
  const tagged =
    finalOnly ||
    blocks.some(
      (block) => block.kind === "text" && block.phase === "final_answer" && block.text.trim(),
    );
  let text = "";
  for (const block of blocks) {
    if (block.kind !== "text") continue;
    if (block.phase === "commentary") {
      // An unmarked draft discarded by a late phase must not return on completion.
      if (!tagged) text = "";
      continue;
    }
    if (tagged && block.phase !== "final_answer") continue;
    const part = block.text.trim();
    if (!part) continue;
    if (text) text += "\n\n";
    text += part.slice(0, Math.max(0, limit - text.length));
    if (text.length >= limit) return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  }
  return text;
}

/** Dispatch-local visibility. Text and message edits live only in the ordered transcript. */
export class ReplyProjector {
  private mode?: ReplyMode;
  private state: Preview["state"] = "working";

  /** True when the change can affect what a waiting client sees. */
  apply(op: RunJournalOp): boolean {
    if (op.kind === "reply_mode") {
      if (this.mode !== "phased") this.mode = op.mode;
      return false;
    }
    if (op.kind === "tool_use" || op.kind === "tool_result") {
      this.state = "tools";
      return true;
    }
    if (op.channel !== "assistant") return false;
    const firstLabel = op.phase !== undefined && this.mode !== "phased";
    if (firstLabel) this.mode = "phased";
    if (op.phase === "final_answer" || this.mode === "unphased") {
      this.state = "writing";
      return true;
    }
    // An otherwise hidden event can withdraw a draft or relabel a visible message.
    if (this.state !== "writing") return false;
    if (firstLabel) this.hide();
    return firstLabel || op.replace === true;
  }

  /** Recovery and permission prompts require a fresh eligible chunk before publishing again. */
  hide() {
    this.state = "working";
  }

  snapshot(transcript: TranscriptAccumulator): Preview {
    if (this.state !== "writing") return { state: this.state };
    const text = selectText(transcript.currentSegment(), this.mode !== "unphased", 64_000);
    return text ? { state: "writing", text } : { state: "working" };
  }

  finalize(transcript: TranscriptAccumulator): RunTranscript {
    const saved = transcript.toTranscript();
    const segment = transcript.currentSegment();
    if (segment.length > (saved.blocks?.length ?? 0)) {
      const answer = selectText(segment);
      if (answer !== integrationReply(saved)) saved.integrationReply = answer;
    }
    return saved;
  }
}

/** Completed turns may use unmarked text when the provider never labeled a final answer. */
export function integrationReply(transcript: RunTranscript | null) {
  if (transcript?.integrationReply !== undefined) return transcript.integrationReply;
  const blocks = getTranscriptBlocks(transcript);
  return selectText(blocks.slice(toolBoundary(blocks, transcript)));
}
