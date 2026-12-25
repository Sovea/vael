import { describe, expect, it } from "vitest";
import {
  buildStableTimelineChunks,
  findChunkIdForItemKey,
  type TimelineChunk,
} from "./timeline-chunks.js";

interface StubItem {
  id: string;
  label?: string;
}

const getKey = (item: StubItem) => item.id;

function makeItems(start: number, count: number): StubItem[] {
  return Array.from({ length: count }, (_, i) => ({ id: `r${start + i}` }));
}

function summarize(chunks: readonly TimelineChunk<StubItem>[]) {
  return chunks.map((c) => ({
    id: c.id,
    keys: c.entries.map((e) => e.key),
    indices: c.entries.map((e) => e.index),
  }));
}

describe("buildStableTimelineChunks", () => {
  it("chunks initial items cleanly by chunkSize", () => {
    const chunks = buildStableTimelineChunks(makeItems(1, 5), getKey, [], 2);
    expect(summarize(chunks)).toEqual([
      { id: "chunk:r1", keys: ["r1", "r2"], indices: [0, 1] },
      { id: "chunk:r3", keys: ["r3", "r4"], indices: [2, 3] },
      { id: "chunk:r5", keys: ["r5"], indices: [4] },
    ]);
  });

  it("preserves existing chunk ids when appending into the last chunk and overflowing", () => {
    const initial = buildStableTimelineChunks(makeItems(1, 3), getKey, [], 2);
    const afterOne = buildStableTimelineChunks(makeItems(1, 4), getKey, initial, 2);
    expect(summarize(afterOne)).toEqual([
      { id: "chunk:r1", keys: ["r1", "r2"], indices: [0, 1] },
      { id: "chunk:r3", keys: ["r3", "r4"], indices: [2, 3] },
    ]);

    const afterMore = buildStableTimelineChunks(makeItems(1, 6), getKey, afterOne, 2);
    expect(summarize(afterMore)).toEqual([
      { id: "chunk:r1", keys: ["r1", "r2"], indices: [0, 1] },
      { id: "chunk:r3", keys: ["r3", "r4"], indices: [2, 3] },
      { id: "chunk:r5", keys: ["r5", "r6"], indices: [4, 5] },
    ]);
  });

  it("preserves existing chunk ids and boundaries when prepending partial or full pages", () => {
    // Start with the newest 3 items: r10, r11, r12
    const initial = buildStableTimelineChunks(makeItems(10, 3), getKey, [], 4);
    expect(summarize(initial)).toEqual([
      { id: "chunk:r10", keys: ["r10", "r11", "r12"], indices: [0, 1, 2] },
    ]);

    // Prepend a full page of 4 older items (r6..r9)
    const afterFullPrepend = buildStableTimelineChunks(makeItems(6, 7), getKey, initial, 4);
    expect(summarize(afterFullPrepend)).toEqual([
      { id: "chunk:r6", keys: ["r6", "r7", "r8", "r9"], indices: [0, 1, 2, 3] },
      { id: "chunk:r10", keys: ["r10", "r11", "r12"], indices: [4, 5, 6] },
    ]);

    // Prepend a partial oldest page of 3 items (r3..r5) — existing chunks stay untouched!
    const afterPartialPrepend = buildStableTimelineChunks(
      makeItems(3, 10),
      getKey,
      afterFullPrepend,
      4,
    );
    expect(summarize(afterPartialPrepend)).toEqual([
      { id: "chunk:r3", keys: ["r3", "r4", "r5"], indices: [0, 1, 2] },
      { id: "chunk:r6", keys: ["r6", "r7", "r8", "r9"], indices: [3, 4, 5, 6] },
      { id: "chunk:r10", keys: ["r10", "r11", "r12"], indices: [7, 8, 9] },
    ]);
  });

  it("updates item references inside existing chunks without changing chunk ids", () => {
    const initial = buildStableTimelineChunks(
      [
        { id: "r1", label: "v1" },
        { id: "r2", label: "v1" },
      ],
      getKey,
      [],
      4,
    );
    const updated = buildStableTimelineChunks(
      [
        { id: "r1", label: "v1" },
        { id: "r2", label: "v2" },
      ],
      getKey,
      initial,
      4,
    );
    expect(updated[0]?.id).toBe("chunk:r1");
    expect(updated[0]?.entries[1]?.item.label).toBe("v2");
  });

  it("rebuilds cleanly when items are removed or replaced (e.g. rewind / edit)", () => {
    const initial = buildStableTimelineChunks(makeItems(1, 5), getKey, [], 2);
    // Simulate rewinding r4, r5 and replacing with r6
    const rewound = buildStableTimelineChunks(
      [{ id: "r1" }, { id: "r2" }, { id: "r3" }, { id: "r6" }],
      getKey,
      initial,
      2,
    );
    expect(summarize(rewound)).toEqual([
      { id: "chunk:r1", keys: ["r1", "r2"], indices: [0, 1] },
      { id: "chunk:r3", keys: ["r3", "r6"], indices: [2, 3] },
    ]);
  });

  it("finds chunk id for any item key", () => {
    const chunks = buildStableTimelineChunks(makeItems(1, 5), getKey, [], 2);
    expect(findChunkIdForItemKey(chunks, "r4")).toBe("chunk:r3");
    expect(findChunkIdForItemKey(chunks, "missing")).toBeNull();
  });
});
