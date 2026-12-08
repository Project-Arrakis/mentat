// trails.js -- how much of a worm's path is shown, and how strongly.
// Pure: no DOM, no canvas. The renderer draws what this returns.

export const TRAIL_MAX_AGE_MS = 150000; // about two and a half minutes of path behind a worm
export const TRAIL_MAX_POINTS = 40; // and never more than this many points
export const TRAIL_DIM = 0.3; // strength of the other trails while one worm is picked

// pts: [[t, x, y], ...] oldest first. Returns [{ x, y, k }] oldest first, k = freshness in (0, 1], newest = 1.
// With a finite maxAgeMs, k falls with age and points older than the limit are dropped.
// With an unlimited age (an object followed on purpose), k only ramps along the path.
export function fadeTrail(pts, { maxAgeMs = TRAIL_MAX_AGE_MS, maxPoints = TRAIL_MAX_POINTS } = {}) {
  if (!Array.isArray(pts) || pts.length === 0) return [];
  const head = pts[pts.length - 1][0];
  const aged = Number.isFinite(maxAgeMs) && maxAgeMs > 0;
  const kept = [];
  for (let i = pts.length - 1; i >= 0 && kept.length < maxPoints; i -= 1) {
    const age = head - pts[i][0];
    if (aged && age > maxAgeMs) break;
    kept.push({ x: pts[i][1], y: pts[i][2], age });
  }
  kept.reverse();
  const n = kept.length;
  return kept.map((p, i) => ({ x: p.x, y: p.y, k: aged ? Math.max(0.02, 1 - p.age / maxAgeMs) : (i + 1) / n }));
}

// The stroke for the piece of path ending at a point of freshness k. Thin and faint; the head of the path is the strongest.
// focus: "on" (this worm is the picked one), "off" (another worm is picked), or "none".
export function trailStroke(k, { worm = true, focus = "none" } = {}) {
  const base = worm ? 0.5 : 0.4;
  let alpha = base * k * k;
  let width = worm ? 1.3 : 1;
  if (focus === "off") alpha *= TRAIL_DIM;
  else if (focus === "on") { alpha = Math.min(0.9, alpha * 1.6 + 0.1 * k); width += 0.8; }
  return { alpha, width };
}
