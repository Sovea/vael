/**
 * Pure gesture math for mobile bottom sheets:
 * - Rubber-band resistance when pulling upward past the resting edge
 * - Velocity calculation from recent pointer samples
 * - Momentum projection (exponential decay) to decide dismiss vs. snap-back
 */

export interface PointerSample {
  y: number;
  t: number;
}

const DEFAULT_RUBBERBAND_CONSTANT = 0.35;
const DEFAULT_DECELERATION_RATE = 0.992;
const DISMISS_DISTANCE_RATIO = 0.34;
const DISMISS_VELOCITY_PX_PER_SEC = 650;

/**
 * Progressive resistance when dragging past a hard boundary (e.g. pulling a
 * bottom sheet further upward past y = 0).
 */
export function rubberbandOvershoot(
  overshoot: number,
  dimension: number,
  constant = DEFAULT_RUBBERBAND_CONSTANT,
): number {
  if (overshoot === 0 || dimension <= 0) return 0;
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

/**
 * Maps raw pointer deltaY (positive = downward drag) to visual translateY.
 * Downward drags track 1:1; upward drags rubber-band softly.
 */
export function computeSheetTranslateY(deltaY: number, sheetHeight: number): number {
  if (deltaY >= 0) return deltaY;
  return -rubberbandOvershoot(-deltaY, Math.max(sheetHeight, 120));
}

/**
 * Computes pointer vertical velocity in px/sec from a short rolling sample buffer.
 */
export function computeVerticalVelocity(samples: readonly PointerSample[]): number {
  if (samples.length < 2) return 0;
  const newest = samples[samples.length - 1];
  if (!newest) return 0;

  // Prefer a sample ~40-100ms prior for stable velocity without stale history.
  let anchor = samples[0];
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    const candidate = samples[i];
    if (!candidate) continue;
    anchor = candidate;
    if (newest.t - candidate.t >= 40) break;
  }
  if (!anchor) return 0;
  const dt = newest.t - anchor.t;
  if (dt <= 0) return 0;
  return ((newest.y - anchor.y) / dt) * 1000;
}

/**
 * Exponential-decay projection of where a moving sheet would coast to rest.
 */
export function projectSheetOffset(
  currentOffsetY: number,
  velocityPxPerSec: number,
  decelerationRate = DEFAULT_DECELERATION_RATE,
): number {
  const projectedDelta =
    ((velocityPxPerSec / 1000) * decelerationRate) / Math.max(1 - decelerationRate, 1e-4);
  return currentOffsetY + projectedDelta;
}

/**
 * Decides whether releasing a dragged sheet should dismiss it or snap back open.
 */
export function shouldDismissSheet({
  offsetY,
  velocityPxPerSec,
  sheetHeight,
}: {
  offsetY: number;
  velocityPxPerSec: number;
  sheetHeight: number;
}): boolean {
  if (offsetY <= 0) return false;
  // An intentional upward flick always cancels dismissal.
  if (velocityPxPerSec < -250) return false;
  if (velocityPxPerSec >= DISMISS_VELOCITY_PX_PER_SEC && offsetY > 24) {
    return true;
  }
  const threshold = Math.max(72, sheetHeight * DISMISS_DISTANCE_RATIO);
  const projected = projectSheetOffset(offsetY, velocityPxPerSec);
  return projected >= threshold;
}
