/**
 * Helpers for distinguishing touch/coarse-pointer devices from desktop pointer/keyboard devices,
 * and managing virtual keyboard focus/dismissal consistently across editors and forms.
 */

export type SubmitTriggerSource = "pointer" | "keyboard";
export type SendShortcutMode = "mod_enter" | "enter";
export type ComposerEnterAction = "newline" | "default" | "steer";

export interface SendShortcutLabels {
  sendKey: string;
  steerKey: string;
  newlineKey: string;
  sendTitle: string;
  steerTitle: string;
}

export function isApplePlatformDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform ?? navigator.userAgent ?? "");
}

export function getSendShortcutLabels(
  mode: SendShortcutMode,
  isApplePlatform: boolean,
): SendShortcutLabels {
  const modSymbol = isApplePlatform ? "⌘" : "Ctrl";
  const modWord = isApplePlatform ? "⌘" : "Ctrl";
  if (mode === "enter") {
    return {
      sendKey: "↵",
      steerKey: `${modSymbol}↵`,
      newlineKey: "⇧↵",
      sendTitle: "Enter",
      steerTitle: `${modWord}+Enter`,
    };
  }
  return {
    sendKey: `${modSymbol}↵`,
    steerKey: `${modSymbol}⇧↵`,
    newlineKey: "↵",
    sendTitle: `${modWord}+Enter`,
    steerTitle: `${modWord}+Shift+Enter`,
  };
}

/**
 * Resolves what pressing Enter inside the composer should do given the user's
 * configured send shortcut preference (`mod_enter` vs `enter`) and pointer type.
 */
export function resolveComposerEnterAction(
  event: {
    shiftKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  },
  mode: SendShortcutMode,
  isCoarsePointer: boolean,
): ComposerEnterAction {
  if (event.isComposing || event.keyCode === 229 || event.altKey || isCoarsePointer) {
    return "newline";
  }
  const hasMod = event.metaKey || event.ctrlKey;
  if (mode === "enter") {
    if (event.shiftKey) return "newline";
    return hasMod ? "steer" : "default";
  }
  if (!hasMod) return "newline";
  return event.shiftKey ? "steer" : "default";
}

export function isCoarsePointerDevice(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

/**
 * Reflects the real-time virtual keyboard state synced by `installMobileViewportSync()`
 * in `pwa.ts` via `window.visualViewport`.
 */
export function isVirtualKeyboardOpen(): boolean {
  return (
    typeof document !== "undefined" && document.documentElement?.dataset?.keyboardOpen === "true"
  );
}

/**
 * Decides whether submitting an editor or form should dismiss the software keyboard.
 * Hardware keyboard shortcuts (`Enter`, `Cmd/Ctrl+Enter`) always preserve focus so
 * desktop and iPad hardware-keyboard users can continue typing without interruption.
 */
export function shouldDismissKeyboardOnSubmit(source: SubmitTriggerSource = "pointer"): boolean {
  if (source === "keyboard") return false;
  return isVirtualKeyboardOpen() || isCoarsePointerDevice();
}

function isEditableElement(el: Element | null | undefined): el is HTMLElement {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  const htmlEl = el as HTMLElement;
  return htmlEl.isContentEditable === true || htmlEl.getAttribute?.("contenteditable") === "true";
}

function nodeIsInside(container: Node, node: Node | null): boolean {
  if (!node) return false;
  if (node === container) return true;
  return typeof container.contains === "function" && container.contains(node);
}

/**
 * Safely dismisses the mobile virtual keyboard without disturbing text selections
 * outside `scopeEl` (or outside the currently focused editable control when `scopeEl` is omitted).
 */
export function dismissVirtualKeyboard(scopeEl?: HTMLElement | null): void {
  if (typeof document === "undefined") return;

  const active = document.activeElement;
  const selectionBoundary = scopeEl ?? (isEditableElement(active) ? active : null);

  if (
    selectionBoundary &&
    typeof window !== "undefined" &&
    typeof window.getSelection === "function"
  ) {
    const selection = window.getSelection();
    if (
      selection &&
      selection.rangeCount > 0 &&
      nodeIsInside(selectionBoundary, selection.anchorNode)
    ) {
      try {
        selection.removeAllRanges();
      } catch {
        // Ignore WebKit selection edge errors
      }
    }
  }

  if (scopeEl && typeof scopeEl.blur === "function") {
    scopeEl.blur();
  }

  if (active && active !== document.body && typeof (active as HTMLElement).blur === "function") {
    const shouldBlurActive = scopeEl ? nodeIsInside(scopeEl, active) : isEditableElement(active);
    if (shouldBlurActive) {
      (active as HTMLElement).blur();
    }
  }
}

export function focusIfFinePointer(el: { focus: () => void } | null | undefined): void {
  if (!el || isCoarsePointerDevice()) return;
  el.focus();
}

/**
 * Base UI Popover.Popup / Dialog.Popup `initialFocus` callback.
 * Prevents touch taps from auto-focusing the first search <input> inside popovers/dialogs.
 */
export function skipTouchInitialFocus(openType: string): boolean {
  return openType !== "touch" && !isCoarsePointerDevice();
}
