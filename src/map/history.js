// history.js -- a rolling record of where the things that matter have been,
// so the page can scrub backwards ("Prescience"). In memory only: it resets
// when the service restarts, and the page says so.
//
// Only the few objects worth replaying are kept (worms, storms, breaches); hundreds of
// NPCs would cost memory and tell nobody anything.

export function createHistory({ minutes = 60, intervalMs = 5000, kinds = ["worm", "storm", "coriolis", "breach"] } = {}) {
  const capacity = Math.max(2, Math.ceil((minutes * 60_000) / intervalMs));
  const keep = new Set(kinds);
  const frames = new Map(); // mapKey -> [{ t, o: [[id, kind, x, y], ...] }]

  return {
    intervalMs,
    capacity,
    record(mapKey, objects, t) {
      let ring = frames.get(mapKey);
      if (!ring) frames.set(mapKey, (ring = []));
      const o = [];
      // A breach also carries its state, so a replay can draw it as it was.
      for (const obj of objects) if (keep.has(obj.k)) o.push(obj.k === "breach" ? [obj.i, obj.k, Math.round(obj.x), Math.round(obj.y), obj.st] : [obj.i, obj.k, Math.round(obj.x), Math.round(obj.y)]);
      ring.push({ t, o });
      if (ring.length > capacity) ring.splice(0, ring.length - capacity);
    },
    // Frames at or after `sinceT`, oldest first.
    since(mapKey, sinceT = 0) {
      return (frames.get(mapKey) || []).filter((frame) => frame.t >= sinceT);
    },
    span(mapKey) {
      const ring = frames.get(mapKey) || [];
      return ring.length ? { from: ring[0].t, to: ring[ring.length - 1].t, frames: ring.length } : { from: 0, to: 0, frames: 0 };
    }
  };
}
