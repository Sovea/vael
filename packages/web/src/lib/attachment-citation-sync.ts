import {
  type ComposerInlineReference,
  extractCitedAttachmentIds,
  extractCitedAttachmentIdsFromReferences,
} from "./prompt-tokens.js";

export type AutoCitedAttachmentState = "pending_insert" | "synced";

export interface TrackableAttachmentIdentity {
  readonly localId: string;
  readonly recordId: string | null;
}

export interface AttachmentCitationSyncPlan {
  /** Local IDs whose tracked state should transition from `pending_insert` to `synced`. */
  readonly markSynced: string[];
  /** Local IDs that were previously synced and now have zero remaining inline references. */
  readonly softDeleteLocalIds: string[];
  /** Local IDs in the soft-delete buffer whose inline reference reappeared (e.g. Undo / Cut-Paste). */
  readonly restoreLocalIds: string[];
  /** Stale tracked local IDs that no longer exist in `activeAttachments` (e.g. manually removed). */
  readonly pruneTrackedLocalIds: string[];
}

/**
 * Computes bidirectional synchronization actions between inline `@att_...` / `@loc_...` citations
 * in the composer and attachments that were auto-cited on paste.
 *
 * - Prefers structured `editorReferences` read directly from the Lexical AST so typing ASCII
 *   or IME composition text immediately before an inline chip never triggers false soft-deletes.
 * - Falls back to regex extraction over `prompt` only when `editorReferences` is unavailable.
 * - Attachments uploaded via picker/drop/bulk-paste are never placed in `autoCitedMap` and
 *   therefore remain unaffected when inline references are edited or removed.
 * - Auto-cited paste attachments start as `"pending_insert"` until Lexical commits the inserted
 *   node, preventing premature removal on the render immediately after paste.
 * - Removing all inline citations for a `"synced"` auto-cited attachment schedules a soft-delete
 *   so Undo (`Ctrl+Z`) or Cut+Paste (`Ctrl+X` → `Ctrl+V`) within the grace window restores it.
 */
export function computeAttachmentCitationSync(input: {
  readonly prompt: string;
  /** Structured inline ReferenceNodes from Lexical AST (source of truth when mounted). */
  readonly editorReferences?: ReadonlyArray<Pick<ComposerInlineReference, "kind" | "raw">> | null;
  readonly activeAttachments: readonly TrackableAttachmentIdentity[];
  readonly autoCitedMap: ReadonlyMap<string, AutoCitedAttachmentState>;
  readonly softDeletedAttachments: readonly TrackableAttachmentIdentity[];
}): AttachmentCitationSyncPlan {
  const markSynced: string[] = [];
  const softDeleteLocalIds: string[] = [];
  const restoreLocalIds: string[] = [];
  const pruneTrackedLocalIds: string[] = [];

  if (input.autoCitedMap.size === 0 && input.softDeletedAttachments.length === 0) {
    return { markSynced, softDeleteLocalIds, restoreLocalIds, pruneTrackedLocalIds };
  }

  const activeByLocalId = new Map<string, TrackableAttachmentIdentity>();
  for (const att of input.activeAttachments) {
    activeByLocalId.set(att.localId, att);
  }

  const allCandidates: Array<{ id: string | null; localId: string }> = [];
  for (const att of input.activeAttachments) {
    allCandidates.push({ id: att.recordId, localId: att.localId });
  }
  for (const att of input.softDeletedAttachments) {
    allCandidates.push({ id: att.recordId, localId: att.localId });
  }

  const citedIds =
    input.editorReferences != null
      ? extractCitedAttachmentIdsFromReferences(input.editorReferences, allCandidates)
      : extractCitedAttachmentIds(input.prompt, allCandidates);

  for (const [localId, state] of input.autoCitedMap.entries()) {
    const active = activeByLocalId.get(localId);
    if (!active) {
      pruneTrackedLocalIds.push(localId);
      continue;
    }
    const isCited =
      citedIds.has(active.localId) || (active.recordId !== null && citedIds.has(active.recordId));
    if (isCited) {
      if (state !== "synced") {
        markSynced.push(localId);
      }
    } else if (state === "synced") {
      softDeleteLocalIds.push(localId);
    }
  }

  for (const stashed of input.softDeletedAttachments) {
    if (activeByLocalId.has(stashed.localId)) continue;
    const isCitedAgain =
      citedIds.has(stashed.localId) ||
      (stashed.recordId !== null && citedIds.has(stashed.recordId));
    if (isCitedAgain) {
      restoreLocalIds.push(stashed.localId);
    }
  }

  return { markSynced, softDeleteLocalIds, restoreLocalIds, pruneTrackedLocalIds };
}
