/**
 * Pure, key-stable chunking for the conversation timeline.
 *
 * Groups timeline items into chunks (default 20 items, aligned with the daemon's
 * pagination page size) while preserving existing chunk identities across both
 * tail appends (new turns) and head prepends (`Load earlier turns`, including
 * partial oldest pages). Stable chunk keys ensure already-mounted `<RunTurn>`
 * subtrees and measured offscreen chunk heights are never churned unnecessarily.
 */

export const TIMELINE_CHUNK_SIZE = 20;

/**
 * When a timeline has at most this many chunks (60 turns at chunkSize=20),
 * every chunk stays mounted unconditionally in standard document flow.
 */
export const TIMELINE_ALWAYS_MOUNT_CHUNKS = 3;

export interface TimelineChunkEntry<T> {
  item: T;
  index: number;
  key: string;
}

export interface TimelineChunk<T> {
  /** Stable React key anchored to the chunk's first item key at creation. */
  id: string;
  entries: TimelineChunkEntry<T>[];
}

function sliceIntoChunks<T>(
  entries: TimelineChunkEntry<T>[],
  chunkSize: number,
  alignFromEnd = false,
): TimelineChunk<T>[] {
  if (entries.length === 0) return [];
  const size = Math.max(1, chunkSize);
  const chunks: TimelineChunk<T>[] = [];
  if (alignFromEnd) {
    // When prepending an arbitrary number of older items (e.g. 7 oldest turns),
    // align full chunks from the end of the prefix so the remainder sits at index 0.
    const remainder = entries.length % size;
    let cursor = 0;
    if (remainder > 0) {
      const slice = entries.slice(0, remainder);
      const first = slice[0];
      if (first) {
        chunks.push({ id: `chunk:${first.key}`, entries: slice });
      }
      cursor = remainder;
    }
    while (cursor < entries.length) {
      const slice = entries.slice(cursor, cursor + size);
      const first = slice[0];
      if (first) {
        chunks.push({ id: `chunk:${first.key}`, entries: slice });
      }
      cursor += size;
    }
    return chunks;
  }

  for (let i = 0; i < entries.length; i += size) {
    const slice = entries.slice(i, i + size);
    const first = slice[0];
    if (first) {
      chunks.push({ id: `chunk:${first.key}`, entries: slice });
    }
  }
  return chunks;
}

/**
 * Builds stable chunks for `items`, preserving the chunk boundaries of `prevChunks`
 * whenever `items` is a pure head-prepend and/or tail-append evolution of `prevChunks`.
 * Falls back to a clean fresh chunking if items were edited, rewound, or replaced.
 */
export function buildStableTimelineChunks<T>(
  items: readonly T[],
  getItemKey: (item: T) => string,
  prevChunks: readonly TimelineChunk<T>[] = [],
  chunkSize: number = TIMELINE_CHUNK_SIZE,
): TimelineChunk<T>[] {
  if (items.length === 0) return [];
  const size = Math.max(1, chunkSize);
  const entries: TimelineChunkEntry<T>[] = items.map((item, index) => ({
    item,
    index,
    key: getItemKey(item),
  }));

  if (prevChunks.length === 0) {
    return sliceIntoChunks(entries, size, false);
  }

  const firstPrevChunk = prevChunks[0];
  const firstPrevKey = firstPrevChunk?.entries[0]?.key;
  if (!firstPrevKey) {
    return sliceIntoChunks(entries, size, false);
  }

  const prevStartIdx = entries.findIndex((e) => e.key === firstPrevKey);
  if (prevStartIdx === -1) {
    return sliceIntoChunks(entries, size, false);
  }

  // Verify that all previously chunked keys appear contiguously starting at prevStartIdx.
  let cursor = prevStartIdx;
  for (const prevChunk of prevChunks) {
    for (const prevEntry of prevChunk.entries) {
      const candidate = entries[cursor];
      if (!candidate || candidate.key !== prevEntry.key) {
        return sliceIntoChunks(entries, size, false);
      }
      cursor += 1;
    }
  }

  const result: TimelineChunk<T>[] = [];

  // 1. Head-prepended items become new leading chunks without disturbing existing chunks.
  if (prevStartIdx > 0) {
    const prepended = entries.slice(0, prevStartIdx);
    result.push(...sliceIntoChunks(prepended, size, true));
  }

  // 2. Existing chunks keep their exact id and item boundaries, with fresh item references & indices.
  let existingCursor = prevStartIdx;
  for (const prevChunk of prevChunks) {
    const len = prevChunk.entries.length;
    const updatedEntries = entries.slice(existingCursor, existingCursor + len);
    result.push({
      id: prevChunk.id,
      entries: updatedEntries,
    });
    existingCursor += len;
  }

  // 3. Tail-appended items fill the last chunk up to `size`, then start new trailing chunks.
  if (existingCursor < entries.length) {
    let tailCursor = existingCursor;
    const lastChunk = result[result.length - 1];
    if (lastChunk && lastChunk.entries.length < size) {
      const space = size - lastChunk.entries.length;
      const toMerge = entries.slice(tailCursor, tailCursor + space);
      result[result.length - 1] = {
        id: lastChunk.id,
        entries: [...lastChunk.entries, ...toMerge],
      };
      tailCursor += toMerge.length;
    }
    if (tailCursor < entries.length) {
      result.push(...sliceIntoChunks(entries.slice(tailCursor), size, false));
    }
  }

  return result;
}

export function findChunkIdForItemKey<T>(
  chunks: readonly TimelineChunk<T>[],
  itemKey: string,
): string | null {
  for (const chunk of chunks) {
    for (const entry of chunk.entries) {
      if (entry.key === itemKey) return chunk.id;
    }
  }
  return null;
}
