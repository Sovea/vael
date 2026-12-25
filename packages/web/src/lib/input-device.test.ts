import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dismissVirtualKeyboard,
  getSendShortcutLabels,
  isVirtualKeyboardOpen,
  resolveComposerEnterAction,
  shouldDismissKeyboardOnSubmit,
} from "./input-device.js";

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;

function stubEnv({
  coarse = false,
  keyboardOpen = false,
  activeElement = null,
  selection = null,
}: {
  coarse?: boolean;
  keyboardOpen?: boolean;
  activeElement?: unknown;
  selection?: unknown;
}) {
  const dataset: Record<string, string> = keyboardOpen ? { keyboardOpen: "true" } : {};
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      matchMedia: (query: string) => ({
        matches: query === "(pointer: coarse)" ? coarse : false,
      }),
      getSelection: () => selection,
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      body: { tagName: "BODY" },
      documentElement: { dataset },
      activeElement,
    },
  });
}

afterEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: originalDocument,
  });
});

describe("input-device virtual keyboard helpers", () => {
  it("reports keyboard open state from document dataset", () => {
    stubEnv({ keyboardOpen: false });
    expect(isVirtualKeyboardOpen()).toBe(false);

    stubEnv({ keyboardOpen: true });
    expect(isVirtualKeyboardOpen()).toBe(true);
  });

  it("never dismisses keyboard on hardware keyboard submit", () => {
    stubEnv({ coarse: true, keyboardOpen: true });
    expect(shouldDismissKeyboardOnSubmit("keyboard")).toBe(false);
  });

  it("dismisses on pointer submit when virtual keyboard is open or pointer is coarse", () => {
    stubEnv({ coarse: false, keyboardOpen: false });
    expect(shouldDismissKeyboardOnSubmit("pointer")).toBe(false);

    stubEnv({ coarse: true, keyboardOpen: false });
    expect(shouldDismissKeyboardOnSubmit("pointer")).toBe(true);

    stubEnv({ coarse: false, keyboardOpen: true });
    expect(shouldDismissKeyboardOnSubmit("pointer")).toBe(true);
  });

  it("clears selection and blurs scoped contentEditable without touching external selections", () => {
    const editorBlur = vi.fn();
    const removeAllRanges = vi.fn();
    const innerTextNode = {} as Node;
    const outsideTextNode = {} as Node;

    const editorEl = {
      tagName: "DIV",
      isContentEditable: true,
      blur: editorBlur,
      contains: (node: Node | null) => node === innerTextNode,
    } as unknown as HTMLElement;

    // Selection inside editor -> cleared and blurred
    stubEnv({
      activeElement: editorEl,
      selection: { rangeCount: 1, anchorNode: innerTextNode, removeAllRanges },
    });
    dismissVirtualKeyboard(editorEl);
    expect(removeAllRanges).toHaveBeenCalledTimes(1);
    expect(editorBlur).toHaveBeenCalled();

    // Selection outside editor (e.g. timeline text) -> preserved while editor still blurs
    editorBlur.mockClear();
    removeAllRanges.mockClear();
    stubEnv({
      activeElement: editorEl,
      selection: { rangeCount: 1, anchorNode: outsideTextNode, removeAllRanges },
    });
    dismissVirtualKeyboard(editorEl);
    expect(removeAllRanges).not.toHaveBeenCalled();
    expect(editorBlur).toHaveBeenCalled();
  });

  it("blurs active editable control when called without scopeEl, ignoring non-editable active elements", () => {
    const inputBlur = vi.fn();
    const removeAllRanges = vi.fn();
    const inputEl = {
      tagName: "INPUT",
      blur: inputBlur,
      contains: () => false,
    } as unknown as HTMLElement;

    stubEnv({
      activeElement: inputEl,
      selection: { rangeCount: 1, anchorNode: inputEl, removeAllRanges },
    });
    dismissVirtualKeyboard();
    expect(removeAllRanges).toHaveBeenCalledTimes(1);
    expect(inputBlur).toHaveBeenCalledTimes(1);

    const buttonBlur = vi.fn();
    const buttonEl = { tagName: "BUTTON", blur: buttonBlur } as unknown as HTMLElement;
    removeAllRanges.mockClear();
    stubEnv({
      activeElement: buttonEl,
      selection: { rangeCount: 1, anchorNode: buttonEl, removeAllRanges },
    });
    dismissVirtualKeyboard();
    expect(removeAllRanges).not.toHaveBeenCalled();
    expect(buttonBlur).not.toHaveBeenCalled();
  });

  it("resolves composer Enter shortcuts for both mod_enter and enter modes", () => {
    // mod_enter mode (default): Enter inserts newline; Ctrl/Cmd+Enter sends; Ctrl/Cmd+Shift+Enter steers
    expect(
      resolveComposerEnterAction(
        { shiftKey: false, metaKey: false, ctrlKey: false },
        "mod_enter",
        false,
      ),
    ).toBe("newline");
    expect(
      resolveComposerEnterAction(
        { shiftKey: true, metaKey: false, ctrlKey: false },
        "mod_enter",
        false,
      ),
    ).toBe("newline");
    expect(
      resolveComposerEnterAction(
        { shiftKey: false, metaKey: false, ctrlKey: true },
        "mod_enter",
        false,
      ),
    ).toBe("default");
    expect(
      resolveComposerEnterAction(
        { shiftKey: false, metaKey: true, ctrlKey: false },
        "mod_enter",
        false,
      ),
    ).toBe("default");
    expect(
      resolveComposerEnterAction(
        { shiftKey: true, metaKey: false, ctrlKey: true },
        "mod_enter",
        false,
      ),
    ).toBe("steer");

    // enter mode: Enter sends; Shift+Enter inserts newline; Ctrl/Cmd+Enter steers
    expect(
      resolveComposerEnterAction(
        { shiftKey: false, metaKey: false, ctrlKey: false },
        "enter",
        false,
      ),
    ).toBe("default");
    expect(
      resolveComposerEnterAction(
        { shiftKey: true, metaKey: false, ctrlKey: false },
        "enter",
        false,
      ),
    ).toBe("newline");
    expect(
      resolveComposerEnterAction(
        { shiftKey: false, metaKey: false, ctrlKey: true },
        "enter",
        false,
      ),
    ).toBe("steer");

    // IME composition, Alt+Enter, and touch/coarse-pointer devices always insert a newline
    expect(
      resolveComposerEnterAction(
        { shiftKey: false, metaKey: false, ctrlKey: true, isComposing: true },
        "mod_enter",
        false,
      ),
    ).toBe("newline");
    expect(
      resolveComposerEnterAction(
        { shiftKey: false, metaKey: false, ctrlKey: false },
        "enter",
        true,
      ),
    ).toBe("newline");

    expect(getSendShortcutLabels("mod_enter", true)).toMatchObject({
      sendKey: "⌘↵",
      steerKey: "⌘⇧↵",
      sendTitle: "⌘+Enter",
    });
    expect(getSendShortcutLabels("mod_enter", false)).toMatchObject({
      sendKey: "Ctrl↵",
      steerKey: "Ctrl⇧↵",
      sendTitle: "Ctrl+Enter",
    });
    expect(getSendShortcutLabels("enter", false)).toMatchObject({
      sendKey: "↵",
      steerKey: "Ctrl↵",
      sendTitle: "Enter",
    });
  });
});
