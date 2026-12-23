export const SIDEBAR_DEFAULT_WIDTH = 248;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 420;

export const INSPECTOR_DEFAULT_RATIO = 0.46;
export const INSPECTOR_MIN_WIDTH = 320;
export const INSPECTOR_MAX_RATIO = 0.72;
export const INSPECTOR_STORED_MAX_WIDTH = 1600;

export const DETAIL_MIN_WIDTH = 360;

export function clampSidebarWidth(raw: number, viewportWidth?: number): number {
  const finite = Number.isFinite(raw) ? Math.round(raw) : SIDEBAR_DEFAULT_WIDTH;
  const maxForViewport =
    typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0
      ? Math.max(
          SIDEBAR_MIN_WIDTH,
          Math.min(SIDEBAR_MAX_WIDTH, Math.floor(viewportWidth - DETAIL_MIN_WIDTH)),
        )
      : SIDEBAR_MAX_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(maxForViewport, finite));
}

export function computeInspectorBounds(stageWidth: number): {
  min: number;
  max: number;
  fallback: number;
} {
  if (!Number.isFinite(stageWidth) || stageWidth <= 0) {
    return { min: INSPECTOR_MIN_WIDTH, max: 640, fallback: 480 };
  }
  const byRatio = Math.floor(stageWidth * INSPECTOR_MAX_RATIO);
  const byDetailFloor = Math.floor(stageWidth - DETAIL_MIN_WIDTH);
  const max = Math.max(INSPECTOR_MIN_WIDTH, Math.min(byRatio, byDetailFloor));
  const min = Math.min(INSPECTOR_MIN_WIDTH, max);
  const defaultPx = Math.round(Math.max(420, stageWidth * INSPECTOR_DEFAULT_RATIO));
  const fallback = Math.max(min, Math.min(max, defaultPx));
  return { min, max, fallback };
}

export function clampInspectorWidth(raw: number | null, stageWidth: number): number {
  const bounds = computeInspectorBounds(stageWidth);
  if (raw === null || !Number.isFinite(raw)) {
    return bounds.fallback;
  }
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(raw)));
}

export function sanitizeStoredSidebarWidth(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return SIDEBAR_DEFAULT_WIDTH;
  }
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(raw)));
}

export function sanitizeStoredInspectorWidth(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_STORED_MAX_WIDTH, Math.round(raw)));
}
