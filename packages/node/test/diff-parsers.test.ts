import { describe, expect, it } from "vitest";
import { parseNameStatusZ, parseNumstatZ } from "../src/diff.js";

describe("git -z diff output parsers", () => {
  it("parses numstat entries including renames and paths with spaces", () => {
    const out = "3\t1\tsrc/a b.ts\0" + "0\t0\t\0old.txt\0new.txt\0" + "-\t-\timg.png\0";
    expect(parseNumstatZ(out)).toEqual([
      { addStr: "3", delStr: "1", path: "src/a b.ts", oldPath: null },
      { addStr: "0", delStr: "0", path: "new.txt", oldPath: "old.txt" },
      { addStr: "-", delStr: "-", path: "img.png", oldPath: null },
    ]);
  });

  it("parses name-status entries keyed by the destination path", () => {
    const out =
      "M\0src/a b.ts\0" + "R087\0old.txt\0new.txt\0" + "C100\0x.ts\0y.ts\0" + "D\0gone.ts\0";
    expect(parseNameStatusZ(out)).toEqual([
      { code: "M", path: "src/a b.ts" },
      { code: "R087", path: "new.txt" },
      { code: "C100", path: "y.ts" },
      { code: "D", path: "gone.ts" },
    ]);
  });

  it("returns no entries for empty output", () => {
    expect(parseNumstatZ("")).toEqual([]);
    expect(parseNameStatusZ("")).toEqual([]);
  });
});
