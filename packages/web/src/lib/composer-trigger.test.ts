import { describe, expect, it } from "vitest";
import {
  type CaretTextSnapshot,
  detectTriggerAtCaret,
  INITIAL_TRIGGER_SESSION,
  nextTriggerSession,
  rankTriggerMatch,
} from "./composer-trigger.js";

function caret(
  text: string,
  offset = text.length,
  extra: Partial<CaretTextSnapshot> = {},
): CaretTextSnapshot {
  return {
    isCollapsed: true,
    nodeKey: "n1",
    text,
    offset,
    hasNonEmptyPrevSibling: false,
    ...extra,
  };
}

describe("detectTriggerAtCaret", () => {
  it("triggers @ and $ directly after CJK characters and punctuation without requiring a space", () => {
    expect(detectTriggerAtCaret(caret("帮我看下@vael"))).toEqual({
      trigger: "@",
      query: "vael",
      nodeKey: "n1",
      startOffset: 4,
      endOffset: 9,
    });
    expect(detectTriggerAtCaret(caret("参考一下，@"))).toEqual({
      trigger: "@",
      query: "",
      nodeKey: "n1",
      startOffset: 5,
      endOffset: 6,
    });
    expect(detectTriggerAtCaret(caret("使用$front"))).toEqual({
      trigger: "$",
      query: "front",
      nodeKey: "n1",
      startOffset: 2,
      endOffset: 8,
    });
    expect(detectTriggerAtCaret(caret("详见：$"))).toEqual({
      trigger: "$",
      query: "",
      nodeKey: "n1",
      startOffset: 3,
      endOffset: 4,
    });
  });

  it("blocks email prefixes, identifier chains, escaped sigils, and mid-line slash triggers", () => {
    expect(detectTriggerAtCaret(caret("user@vael"))).toBeNull();
    expect(detectTriggerAtCaret(caret("foo.bar@"))).toBeNull();
    expect(detectTriggerAtCaret(caret("a\\@vael"))).toBeNull();
    expect(detectTriggerAtCaret(caret("foo$bar"))).toBeNull();
    expect(detectTriggerAtCaret(caret("100$"))).toBeNull();
    expect(detectTriggerAtCaret(caret("$$skill"))).toBeNull();
    expect(detectTriggerAtCaret(caret("hello /model"))).toBeNull();
    expect(detectTriggerAtCaret(caret("/model", 6, { hasNonEmptyPrevSibling: true }))).toBeNull();
    expect(detectTriggerAtCaret(caret("  /mod"))).toEqual({
      trigger: "/",
      query: "mod",
      nodeKey: "n1",
      startOffset: 2,
      endOffset: 6,
    });
  });
});

describe("nextTriggerSession", () => {
  it("opens on freshly typed trigger, tracks query edits, and closes on space or deleting sigil", () => {
    // Type "@" right after Chinese text without space
    const opened = nextTriggerSession(INITIAL_TRIGGER_SESSION, {
      origin: "typing",
      prevCaret: caret("看下"),
      caret: caret("看下@"),
    });
    expect(opened.active).toMatchObject({ trigger: "@", query: "", startOffset: 2, endOffset: 3 });

    // Type query characters
    const filtered = nextTriggerSession(opened, {
      origin: "typing",
      prevCaret: caret("看下@"),
      caret: caret("看下@va"),
    });
    expect(filtered.active).toMatchObject({
      trigger: "@",
      query: "va",
      startOffset: 2,
      endOffset: 5,
    });

    // Backspace inside query keeps session active
    const shrunk = nextTriggerSession(filtered, {
      origin: "typing",
      prevCaret: caret("看下@va"),
      caret: caret("看下@v"),
    });
    expect(shrunk.active).toMatchObject({ trigger: "@", query: "v", startOffset: 2, endOffset: 4 });

    // Typing a space closes session
    const closed = nextTriggerSession(shrunk, {
      origin: "typing",
      prevCaret: caret("看下@v"),
      caret: caret("看下@v "),
    });
    expect(closed.active).toBeNull();
  });

  it("never opens on paste, historic undo/redo, hydration, or moving cursor back to existing @text", () => {
    const afterPaste = nextTriggerSession(INITIAL_TRIGGER_SESSION, {
      origin: "paste",
      prevCaret: caret("看看 "),
      caret: caret("看看 @vael"),
    });
    expect(afterPaste.active).toBeNull();

    // Moving caret back to pasted "@vael" does not open
    const afterMove = nextTriggerSession(afterPaste, {
      origin: "selection",
      prevCaret: caret("看看 @vael ", 9),
      caret: caret("看看 @vael ", 8),
    });
    expect(afterMove.active).toBeNull();

    // Editing pasted "@vael" (backspace or appending) does not ambush with popup
    const afterEditPasted = nextTriggerSession(afterMove, {
      origin: "typing",
      prevCaret: caret("看看 @vael"),
      caret: caret("看看 @vae"),
    });
    expect(afterEditPasted.active).toBeNull();

    // Undo / hydrate never open
    expect(
      nextTriggerSession(INITIAL_TRIGGER_SESSION, {
        origin: "historic",
        prevCaret: caret(""),
        caret: caret("@vael"),
      }).active,
    ).toBeNull();
    expect(
      nextTriggerSession(INITIAL_TRIGGER_SESSION, {
        origin: "hydrate",
        prevCaret: null,
        caret: caret("@vael"),
      }).active,
    ).toBeNull();

    // Typing a fresh "@" after pasted text DOES open immediately
    const freshAt = nextTriggerSession(afterPaste, {
      origin: "typing",
      prevCaret: caret("看看 @vael "),
      caret: caret("看看 @vael @"),
    });
    expect(freshAt.active).toMatchObject({
      trigger: "@",
      query: "",
      startOffset: 9,
      endOffset: 10,
    });
  });

  it("remembers Escape dismissal for the same trigger anchor until the user starts a new trigger", () => {
    const opened = nextTriggerSession(INITIAL_TRIGGER_SESSION, {
      origin: "typing",
      prevCaret: caret(""),
      caret: caret("@va"),
    });
    expect(opened.active).not.toBeNull();

    const dismissed = nextTriggerSession(opened, {
      origin: "dismiss",
      prevCaret: null,
      caret: null,
      rememberDismiss: true,
    });
    expect(dismissed.active).toBeNull();
    expect(dismissed.dismissed).toEqual({ nodeKey: "n1", startOffset: 0, trigger: "@" });

    // Continuing to type inside the dismissed token stays closed
    const continued = nextTriggerSession(dismissed, {
      origin: "typing",
      prevCaret: caret("@va"),
      caret: caret("@vael"),
    });
    expect(continued.active).toBeNull();

    // Typing a new trigger later opens normally
    const nextTrigger = nextTriggerSession(continued, {
      origin: "typing",
      prevCaret: caret("@vael "),
      caret: caret("@vael @"),
    });
    expect(nextTrigger.active).toMatchObject({
      trigger: "@",
      query: "",
      startOffset: 6,
      endOffset: 7,
    });
  });
});

describe("rankTriggerMatch", () => {
  it("orders exact > prefix > word-boundary > substring > secondary description and excludes non-matches", () => {
    expect(rankTriggerMatch("vael", ["vael"])).toBe(0);
    expect(rankTriggerMatch("vae", ["vael"])).toBe(1);
    expect(rankTriggerMatch("ipc", ["electron-ipc-service"])).toBe(2);
    expect(rankTriggerMatch("tron", ["electron-ipc-service"])).toBe(3);
    expect(rankTriggerMatch("orchestrator", ["vael"], ["AI engineering orchestrator"])).toBe(4);
    expect(rankTriggerMatch("orchestrator", ["vael"])).toBeNull();
    expect(rankTriggerMatch("", ["vael"])).toBe(0);
  });
});
