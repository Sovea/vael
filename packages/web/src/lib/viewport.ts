import { useSyncExternalStore } from "react";
import { installMobileViewportSync } from "./pwa.js";

/**
 * Single source of truth for Vael's orthogonal 3D viewport contract across
 * phones, wide-aspect phones, foldables (cover / dual-fold / tri-fold),
 * tablets, and desktop viewports.
 *
 * Syncs root `<html>` data attributes:
 * - `data-layout`: `"compact"` (`<= 900px`) | `"expanded"` (`> 900px`)
 * - `data-width-tier`: `"compact"` (`<= 640px`) | `"medium"` (`641–900px`) | `"expanded"` (`> 900px`)
 * - `data-narrow`: `"true"` when `<= 640px`
 * - `data-short-viewport`: `"true"` when `height <= 540px` (landscape phones / foldable split-screen)
 * - `data-input`: `"coarse"` (touch-primary, even on >900px tri-folds/iPads) | `"fine"` (pointer/mouse)
 * - `data-hover-input`: `"true"` when the active pointer supports true hover (mouse/trackpad) | `"false"` on touch/pen
 * - `data-keyboard-open`: `"true"` when software keyboard is open (managed by `pwa.ts`)
 */
export const LAYOUT_COMPACT_MAX_PX = 900;
export const LAYOUT_NARROW_MAX_PX = 640;
export const LAYOUT_SHORT_MAX_PX = 540;
export const DESKTOP_COMPACT_SIDEBAR_MAX_PX = 1280;

export const COMPACT_MEDIA_QUERY = `(max-width: ${LAYOUT_COMPACT_MAX_PX}px)`;
export const NARROW_MEDIA_QUERY = `(max-width: ${LAYOUT_NARROW_MAX_PX}px)`;
export const SHORT_VIEWPORT_MEDIA_QUERY = `(max-height: ${LAYOUT_SHORT_MAX_PX}px)`;
export const COARSE_POINTER_MEDIA_QUERY = "(pointer: coarse)";
export const HOVER_INPUT_MEDIA_QUERY = "(hover: hover) and (pointer: fine)";

export const VIEWPORT_SYNC_EVENT = "vael:viewport-sync";

export type LayoutTier = "compact" | "expanded";
export type WidthTier = "compact" | "medium" | "expanded";
export type InputModality = "coarse" | "fine";

export interface ViewportSnapshot {
  layout: LayoutTier;
  widthTier: WidthTier;
  isCompact: boolean;
  isMedium: boolean;
  isNarrow: boolean;
  isShort: boolean;
  isCoarsePointer: boolean;
  canHover: boolean;
  inputModality: InputModality;
  isKeyboardOpen: boolean;
  width: number;
  height: number;
}

const SERVER_SNAPSHOT: ViewportSnapshot = Object.freeze({
  layout: "expanded",
  widthTier: "expanded",
  isCompact: false,
  isMedium: false,
  isNarrow: false,
  isShort: false,
  isCoarsePointer: false,
  canHover: true,
  inputModality: "fine",
  isKeyboardOpen: false,
  width: 1280,
  height: 800,
});

export function classifyViewport({
  width,
  height = 800,
  isCompact,
  isNarrow,
  isShort,
  isCoarsePointer,
  canHover,
  isKeyboardOpen,
}: {
  width: number;
  height?: number;
  isCompact?: boolean;
  isNarrow?: boolean;
  isShort?: boolean;
  isCoarsePointer: boolean;
  canHover?: boolean;
  isKeyboardOpen: boolean;
}): ViewportSnapshot {
  const compact = isCompact ?? width <= LAYOUT_COMPACT_MAX_PX;
  const narrow = isNarrow ?? width <= LAYOUT_NARROW_MAX_PX;
  const medium = compact && !narrow;
  const short = isShort ?? height <= LAYOUT_SHORT_MAX_PX;
  const widthTier: WidthTier = narrow ? "compact" : compact ? "medium" : "expanded";

  return {
    layout: compact ? "compact" : "expanded",
    widthTier,
    isCompact: compact,
    isMedium: medium,
    isNarrow: narrow,
    isShort: short,
    isCoarsePointer,
    canHover: canHover ?? !isCoarsePointer,
    inputModality: isCoarsePointer ? "coarse" : "fine",
    isKeyboardOpen,
    width,
    height,
  };
}

let activePointerHoverOverride: boolean | null = null;

function readWindowViewport(): ViewportSnapshot {
  if (typeof window === "undefined") {
    return SERVER_SNAPSHOT;
  }
  const width = Math.round(window.innerWidth || 1280);
  const height = Math.round(window.visualViewport?.height || window.innerHeight || 800);
  const mm = typeof window.matchMedia === "function" ? window.matchMedia.bind(window) : null;
  const isCompact = mm ? mm(COMPACT_MEDIA_QUERY).matches : width <= LAYOUT_COMPACT_MAX_PX;
  const isNarrow = mm ? mm(NARROW_MEDIA_QUERY).matches : width <= LAYOUT_NARROW_MAX_PX;
  const isShort = mm ? mm(SHORT_VIEWPORT_MEDIA_QUERY).matches : height <= LAYOUT_SHORT_MAX_PX;
  const isCoarsePointer = mm ? mm(COARSE_POINTER_MEDIA_QUERY).matches : false;
  const staticCanHover = mm ? mm(HOVER_INPUT_MEDIA_QUERY).matches : !isCoarsePointer;
  const canHover = activePointerHoverOverride ?? staticCanHover;
  const isKeyboardOpen =
    typeof document !== "undefined" && document.documentElement?.dataset?.keyboardOpen === "true";

  return classifyViewport({
    width,
    height,
    isCompact,
    isNarrow,
    isShort,
    isCoarsePointer,
    canHover,
    isKeyboardOpen,
  });
}

function snapshotsEqual(a: ViewportSnapshot, b: ViewportSnapshot): boolean {
  return (
    a.layout === b.layout &&
    a.widthTier === b.widthTier &&
    a.isCompact === b.isCompact &&
    a.isMedium === b.isMedium &&
    a.isNarrow === b.isNarrow &&
    a.isShort === b.isShort &&
    a.isCoarsePointer === b.isCoarsePointer &&
    a.canHover === b.canHover &&
    a.isKeyboardOpen === b.isKeyboardOpen &&
    a.width === b.width &&
    a.height === b.height
  );
}

export function syncDocumentViewportAttributes(snapshot: ViewportSnapshot): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const { dataset } = document.documentElement;
  dataset.layout = snapshot.layout;
  dataset.widthTier = snapshot.widthTier;
  dataset.input = snapshot.inputModality;
  dataset.hoverInput = snapshot.canHover ? "true" : "false";
  if (snapshot.isNarrow) {
    dataset.narrow = "true";
  } else {
    delete dataset.narrow;
  }
  if (snapshot.isShort) {
    dataset.shortViewport = "true";
  } else {
    delete dataset.shortViewport;
  }
}

let cachedSnapshot: ViewportSnapshot | null = null;
const listeners = new Set<() => void>();
let detachDomListeners: (() => void) | null = null;

function refreshViewportSnapshot(): void {
  const next = readWindowViewport();
  syncDocumentViewportAttributes(next);
  if (cachedSnapshot && snapshotsEqual(cachedSnapshot, next)) {
    return;
  }
  cachedSnapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

function ensureDomListeners(): void {
  if (detachDomListeners || typeof window === "undefined") return;

  const mm = typeof window.matchMedia === "function" ? window.matchMedia.bind(window) : null;
  const compactMq = mm ? mm(COMPACT_MEDIA_QUERY) : null;
  const narrowMq = mm ? mm(NARROW_MEDIA_QUERY) : null;
  const shortMq = mm ? mm(SHORT_VIEWPORT_MEDIA_QUERY) : null;
  const coarseMq = mm ? mm(COARSE_POINTER_MEDIA_QUERY) : null;
  const hoverMq = mm ? mm(HOVER_INPUT_MEDIA_QUERY) : null;

  const onUpdate = () => refreshViewportSnapshot();
  const onPointerMediaChange = () => {
    // Reset runtime override when the OS/DevTools pointer capability changes.
    activePointerHoverOverride = null;
    refreshViewportSnapshot();
  };
  const applyPointerHover = (nextCanHover: boolean) => {
    if (activePointerHoverOverride === nextCanHover) return;
    activePointerHoverOverride = nextCanHover;
    // Update the root attribute synchronously in capture phase so CSS :hover
    // rules stop matching before touchend / iOS WebKit ContentChangeObserver runs.
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.dataset.hoverInput = nextCanHover ? "true" : "false";
    }
    refreshViewportSnapshot();
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === "mouse") {
      applyPointerHover(true);
    } else if (event.pointerType === "touch" || event.pointerType === "pen") {
      applyPointerHover(false);
    }
  };
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "mouse") {
      applyPointerHover(true);
    }
  };

  compactMq?.addEventListener?.("change", onUpdate);
  narrowMq?.addEventListener?.("change", onUpdate);
  shortMq?.addEventListener?.("change", onUpdate);
  coarseMq?.addEventListener?.("change", onPointerMediaChange);
  hoverMq?.addEventListener?.("change", onPointerMediaChange);
  window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
  window.addEventListener("resize", onUpdate, { passive: true });
  window.addEventListener(VIEWPORT_SYNC_EVENT, onUpdate);

  detachDomListeners = () => {
    compactMq?.removeEventListener?.("change", onUpdate);
    narrowMq?.removeEventListener?.("change", onUpdate);
    shortMq?.removeEventListener?.("change", onUpdate);
    coarseMq?.removeEventListener?.("change", onPointerMediaChange);
    hoverMq?.removeEventListener?.("change", onPointerMediaChange);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointermove", onPointerMove, true);
    window.removeEventListener("resize", onUpdate);
    window.removeEventListener(VIEWPORT_SYNC_EVENT, onUpdate);
    detachDomListeners = null;
  };
}

export function getViewportSnapshot(): ViewportSnapshot {
  if (typeof window === "undefined") return SERVER_SNAPSHOT;
  if (!cachedSnapshot) {
    cachedSnapshot = readWindowViewport();
    syncDocumentViewportAttributes(cachedSnapshot);
  }
  return cachedSnapshot;
}

export function subscribeViewport(listener: () => void): () => void {
  listeners.add(listener);
  ensureDomListeners();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && detachDomListeners) {
      detachDomListeners();
      cachedSnapshot = null;
    }
  };
}

/**
 * React hook subscribed to Vael's unified viewport state.
 * Prefer this over ad-hoc `window.matchMedia` or `window.innerWidth` checks.
 */
export function useViewport(): ViewportSnapshot {
  return useSyncExternalStore(subscribeViewport, getViewportSnapshot, () => SERVER_SNAPSHOT);
}

/**
 * Installs root viewport attribute sync and mobile virtual-keyboard viewport
 * tracking (`--app-height`, `--app-offset-top`, `data-keyboard-open`).
 * Call once from the application root.
 */
export function installViewportSync(): () => void {
  const stopMobileSync = installMobileViewportSync();
  ensureDomListeners();
  refreshViewportSnapshot();

  return () => {
    stopMobileSync();
    if (listeners.size === 0 && detachDomListeners) {
      detachDomListeners();
      cachedSnapshot = null;
    }
  };
}

export function isCompactViewportNow(): boolean {
  return getViewportSnapshot().isCompact;
}

/**
 * Resets cached viewport snapshot. Intended for unit tests.
 */
export function resetViewportCacheForTests(): void {
  cachedSnapshot = null;
  activePointerHoverOverride = null;
  if (detachDomListeners) {
    detachDomListeners();
  }
  listeners.clear();
}
