import { useSyncExternalStore } from "react";
import { installMobileViewportSync } from "./pwa.js";

/**
 * Single source of truth for Vael's responsive layout tiers, pointer capability,
 * and virtual-keyboard state across both React components and root `<html>` data
 * attributes (`data-layout`, `data-narrow`, `data-input`, `data-keyboard-open`).
 *
 * Canonical breakpoints:
 * - `<= 900px` (`compact`): Mobile / narrow tablet shell (drawer sidebar, full-screen
 *   inspector, bottom-docked composer, bottom-sheet overlays).
 * - `<= 640px` (`narrow`): Dense phone refinements (circular primary send button,
 *   stacked multi-column pickers).
 * - `< 1280px` (desktop): Auto-collapse left sidebar when opening the right inspector.
 */
export const LAYOUT_COMPACT_MAX_PX = 900;
export const LAYOUT_NARROW_MAX_PX = 640;
export const DESKTOP_COMPACT_SIDEBAR_MAX_PX = 1280;

export const COMPACT_MEDIA_QUERY = `(max-width: ${LAYOUT_COMPACT_MAX_PX}px)`;
export const NARROW_MEDIA_QUERY = `(max-width: ${LAYOUT_NARROW_MAX_PX}px)`;
export const COARSE_POINTER_MEDIA_QUERY = "(pointer: coarse)";

export const VIEWPORT_SYNC_EVENT = "vael:viewport-sync";

export type LayoutTier = "compact" | "expanded";
export type InputModality = "coarse" | "fine";

export interface ViewportSnapshot {
  layout: LayoutTier;
  isCompact: boolean;
  isNarrow: boolean;
  isCoarsePointer: boolean;
  inputModality: InputModality;
  isKeyboardOpen: boolean;
  width: number;
}

const SERVER_SNAPSHOT: ViewportSnapshot = Object.freeze({
  layout: "expanded",
  isCompact: false,
  isNarrow: false,
  isCoarsePointer: false,
  inputModality: "fine",
  isKeyboardOpen: false,
  width: 1280,
});

export function classifyViewport({
  width,
  isCompact,
  isNarrow,
  isCoarsePointer,
  isKeyboardOpen,
}: {
  width: number;
  isCompact?: boolean;
  isNarrow?: boolean;
  isCoarsePointer: boolean;
  isKeyboardOpen: boolean;
}): ViewportSnapshot {
  const compact = isCompact ?? width <= LAYOUT_COMPACT_MAX_PX;
  const narrow = isNarrow ?? width <= LAYOUT_NARROW_MAX_PX;
  return {
    layout: compact ? "compact" : "expanded",
    isCompact: compact,
    isNarrow: narrow,
    isCoarsePointer,
    inputModality: isCoarsePointer ? "coarse" : "fine",
    isKeyboardOpen,
    width,
  };
}

function readWindowViewport(): ViewportSnapshot {
  if (typeof window === "undefined") {
    return SERVER_SNAPSHOT;
  }
  const width = Math.round(window.innerWidth || 1280);
  const mm = typeof window.matchMedia === "function" ? window.matchMedia.bind(window) : null;
  const isCompact = mm ? mm(COMPACT_MEDIA_QUERY).matches : width <= LAYOUT_COMPACT_MAX_PX;
  const isNarrow = mm ? mm(NARROW_MEDIA_QUERY).matches : width <= LAYOUT_NARROW_MAX_PX;
  const isCoarsePointer = mm ? mm(COARSE_POINTER_MEDIA_QUERY).matches : false;
  const isKeyboardOpen =
    typeof document !== "undefined" && document.documentElement?.dataset?.keyboardOpen === "true";

  return classifyViewport({
    width,
    isCompact,
    isNarrow,
    isCoarsePointer,
    isKeyboardOpen,
  });
}

function snapshotsEqual(a: ViewportSnapshot, b: ViewportSnapshot): boolean {
  return (
    a.layout === b.layout &&
    a.isCompact === b.isCompact &&
    a.isNarrow === b.isNarrow &&
    a.isCoarsePointer === b.isCoarsePointer &&
    a.isKeyboardOpen === b.isKeyboardOpen &&
    a.width === b.width
  );
}

export function syncDocumentViewportAttributes(snapshot: ViewportSnapshot): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const { dataset } = document.documentElement;
  dataset.layout = snapshot.layout;
  dataset.input = snapshot.inputModality;
  if (snapshot.isNarrow) {
    dataset.narrow = "true";
  } else {
    delete dataset.narrow;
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
  const coarseMq = mm ? mm(COARSE_POINTER_MEDIA_QUERY) : null;

  const onUpdate = () => refreshViewportSnapshot();

  compactMq?.addEventListener?.("change", onUpdate);
  narrowMq?.addEventListener?.("change", onUpdate);
  coarseMq?.addEventListener?.("change", onUpdate);
  window.addEventListener("resize", onUpdate, { passive: true });
  window.addEventListener(VIEWPORT_SYNC_EVENT, onUpdate);

  detachDomListeners = () => {
    compactMq?.removeEventListener?.("change", onUpdate);
    narrowMq?.removeEventListener?.("change", onUpdate);
    coarseMq?.removeEventListener?.("change", onUpdate);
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
  if (detachDomListeners) {
    detachDomListeners();
  }
  listeners.clear();
}
