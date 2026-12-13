/**
 * Helpers for distinguishing touch/coarse-pointer devices from desktop pointer/keyboard devices,
 * primarily to avoid unsolicited virtual keyboard popups on phones and tablets while preserving
 * instant keyboard-first focus ergonomics on desktop.
 */

export function isCoarsePointerDevice(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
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
