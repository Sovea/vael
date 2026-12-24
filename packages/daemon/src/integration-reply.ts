import { getTranscriptBlocks, type RunTranscript } from "@vael/shared";

// Keep the event feed and the conversation archive identical. A progress
// message before a tool must never become the answer on an otherwise empty turn.
export function integrationReply(transcript: RunTranscript | null) {
  const blocks = getTranscriptBlocks(transcript);
  const tail = blocks.slice(blocks.findLastIndex((block) => block.kind === "tool") + 1);
  const tagged = tail.some((block) => block.kind === "text" && block.phase === "final_answer");
  return tail
    .flatMap((block) => {
      if (block.kind !== "text" || block.phase === "commentary" || !block.text.trim()) return [];
      return tagged && !block.phase ? [] : [block.text.trim()];
    })
    .join("\n\n");
}
