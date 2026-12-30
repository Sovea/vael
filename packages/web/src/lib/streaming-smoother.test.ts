import { describe, expect, it } from "vitest";
import { advanceSyntaxAwareReveal, computeNextRevealLength } from "./streaming-smoother.js";

describe("computeNextRevealLength", () => {
  it("returns targetLen immediately when already caught up", () => {
    expect(computeNextRevealLength(20, 20, 16, "a".repeat(20))).toBe(20);
    expect(computeNextRevealLength(25, 20, 16, "a".repeat(20))).toBe(20);
  });

  it("advances smoothly at low backlog and accelerates at high backlog", () => {
    const lowTarget = "word ".repeat(8);
    const highTarget = "word ".repeat(80);
    const lowStep = computeNextRevealLength(0, lowTarget.length, 16, lowTarget);
    const highStep = computeNextRevealLength(0, highTarget.length, 16, highTarget);
    expect(lowStep).toBeGreaterThanOrEqual(1);
    expect(lowStep).toBeLessThan(lowTarget.length);
    expect(highStep).toBeGreaterThan(lowStep);
  });

  it("snaps immediately on very large backlogs (e.g. background tab wakeup)", () => {
    const huge = "a".repeat(1500);
    expect(computeNextRevealLength(0, huge.length, 16, huge)).toBe(1500);
  });

  it("never splits UTF-16 surrogate pairs (emoji)", () => {
    // "Hi 🚀 ok": emoji starts at index 3 (high surrogate at 3, low surrogate at 4)
    const text = "Hi 🚀 ok";
    const next = computeNextRevealLength(2, text.length, 16, text);
    expect(next).not.toBe(4);
    expect(text.slice(0, next)).not.toMatch(/[\uD800-\uDBFF]$/);
  });
});

describe("advanceSyntaxAwareReveal", () => {
  it("atomically skips invisible Markdown link URLs without stalling visible cadence", () => {
    const link =
      "[vael-store.ts](file:///home/ubuntu/dev/Vael/packages/web/src/store/vael-store.ts#L3275-L3278)";
    const text = `${link} next`;
    // Cursor sitting right at `](`
    const atOpener = "[vael-store.ts".length;
    const res = advanceSyntaxAwareReveal(atOpener, text, 2);
    expect(res.heldForIncompleteUrl).toBe(false);
    expect(res.nextLen).toBeGreaterThanOrEqual(link.length);
  });

  it("holds cleanly right after ]( while an in-flight link URL has not closed yet", () => {
    const partial = "See [server.ts](file:///home/ubuntu/dev/Vael/packages/daemon/src/ser";
    const atOpener = "See [server.ts".length;
    const first = advanceSyntaxAwareReveal(atOpener, partial, 2);
    expect(first.heldForIncompleteUrl).toBe(true);
    expect(partial.slice(0, first.nextLen)).toBe("See [server.ts](");

    // Further partial URL bytes still hold without churning
    const morePartial = `${partial}ver.ts`;
    const second = advanceSyntaxAwareReveal(first.nextLen, morePartial, 2);
    expect(second.heldForIncompleteUrl).toBe(true);
    expect(second.nextLen).toBe(first.nextLen);

    // Once ')' arrives, it jumps past the entire URL immediately
    const complete = `${morePartial}) done`;
    const third = advanceSyntaxAwareReveal(second.nextLen, complete, 2);
    expect(third.heldForIncompleteUrl).toBe(false);
    expect(third.nextLen).toBeGreaterThanOrEqual(`${morePartial})`.length);

    // During drain (allowHoldForIncompleteUrl: false), an unclosed URL never stalls
    const drained = advanceSyntaxAwareReveal(first.nextLen, partial, 200, {
      allowHoldForIncompleteUrl: false,
    });
    expect(drained.heldForIncompleteUrl).toBe(false);
    expect(drained.nextLen).toBe(partial.length);
  });

  it("avoids stopping on bare empty inline code backticks or empty list markers when text is buffered", () => {
    const codeText = "Call `probe()` now";
    const afterSpace = "Call ".length;
    // Budget of 0.5 would normally stop right after `` ` `` (0.25 cost)
    const codeRes = advanceSyntaxAwareReveal(afterSpace, codeText, 0.5);
    expect(codeText.slice(0, codeRes.nextLen)).not.toBe("Call `");
    expect(codeRes.nextLen).toBeGreaterThan(afterSpace + 1);

    const listText = "Intro\n- first item";
    const listRes = advanceSyntaxAwareReveal("Intro\n".length, listText, 2);
    expect(listText.slice(0, listRes.nextLen)).not.toBe("Intro\n- ");
  });

  it("finishes short ASCII words cleanly without splitting mid-word", () => {
    const text = "hello world";
    const res = advanceSyntaxAwareReveal(0, text, 2);
    expect(text.slice(0, res.nextLen)).toBe("hello");
  });

  it("weights CJK characters heavier than ASCII so visual pixel speed stays balanced", () => {
    const cjk = "这是一个用于测试中文流式输出速度的句子";
    const ascii = "this is an ascii sentence for testing speed";
    const cjkRes = advanceSyntaxAwareReveal(0, cjk, 6);
    const asciiRes = advanceSyntaxAwareReveal(0, ascii, 6);
    expect(cjkRes.nextLen).toBeLessThan(asciiRes.nextLen);
  });
});
