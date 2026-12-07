// camera.js -- world <-> screen, pan/zoom limits, and the cinematic fly-to.
// World +Y is down on the picture, as in the Console, so no flip is needed.

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);

export function createCamera() {
  const cam = {
    cx: 0, cy: 0, zoom: 0.001, w: 800, h: 600, bounds: null, fitZoom: 0.001,
    anim: null
  };

  cam.resize = (w, h) => { cam.w = w; cam.h = h; if (cam.bounds) cam.recalcLimits(); };
  cam.recalcLimits = () => {
    const b = cam.bounds;
    cam.fitZoom = Math.min(cam.w / (b.maxX - b.minX), cam.h / (b.maxY - b.minY));
    cam.minZoom = cam.fitZoom * 0.6;
    cam.maxZoom = cam.fitZoom * 30;
    cam.zoom = Math.min(cam.maxZoom, Math.max(cam.minZoom, cam.zoom));
  };
  cam.setBounds = (b) => { cam.bounds = b; cam.recalcLimits(); };
  cam.fit = () => {
    const b = cam.bounds;
    cam.cx = (b.minX + b.maxX) / 2;
    cam.cy = (b.minY + b.maxY) / 2;
    cam.zoom = cam.fitZoom * 0.96;
    cam.anim = null;
  };
  cam.toScreen = (x, y) => [(x - cam.cx) * cam.zoom + cam.w / 2, (y - cam.cy) * cam.zoom + cam.h / 2];
  cam.toWorld = (sx, sy) => [(sx - cam.w / 2) / cam.zoom + cam.cx, (sy - cam.h / 2) / cam.zoom + cam.cy];
  cam.clamp = () => {
    const b = cam.bounds;
    const padX = (b.maxX - b.minX) * 0.15;
    const padY = (b.maxY - b.minY) * 0.15;
    cam.cx = Math.min(b.maxX + padX, Math.max(b.minX - padX, cam.cx));
    cam.cy = Math.min(b.maxY + padY, Math.max(b.minY - padY, cam.cy));
  };
  cam.panBy = (dxPx, dyPx) => { cam.anim = null; cam.cx -= dxPx / cam.zoom; cam.cy -= dyPx / cam.zoom; cam.clamp(); };
  // Zoom keeping the world point under (sx, sy) still.
  cam.zoomAt = (factor, sx, sy) => {
    cam.anim = null;
    const [wx, wy] = cam.toWorld(sx, sy);
    cam.zoom = Math.min(cam.maxZoom, Math.max(cam.minZoom, cam.zoom * factor));
    cam.cx = wx - (sx - cam.w / 2) / cam.zoom;
    cam.cy = wy - (sy - cam.h / 2) / cam.zoom;
    cam.clamp();
  };

  // Cinematic move: the camera lifts away for a long trip, then settles in.
  cam.flyTo = (x, y, zoom, { ms = 1100, reduced = false, onDone } = {}) => {
    const target = Math.min(cam.maxZoom, Math.max(cam.minZoom, zoom));
    if (reduced) { cam.cx = x; cam.cy = y; cam.zoom = target; cam.anim = null; onDone?.(); return; }
    const dist = Math.hypot(x - cam.cx, y - cam.cy) * Math.max(cam.zoom, target);
    const lift = Math.min(1.4, dist / Math.max(cam.w, cam.h)); // in e-folds of zoom
    cam.anim = { t0: performance.now(), ms, x0: cam.cx, y0: cam.cy, z0: Math.log(cam.zoom), x1: x, y1: y, z1: Math.log(target), lift, onDone };
  };
  // Returns true while a move is in progress.
  cam.step = (now) => {
    const a = cam.anim;
    if (!a) return false;
    const t = Math.min(1, (now - a.t0) / a.ms);
    const e = ease(t);
    cam.cx = a.x0 + (a.x1 - a.x0) * e;
    cam.cy = a.y0 + (a.y1 - a.y0) * e;
    cam.zoom = Math.exp(a.z0 + (a.z1 - a.z0) * e - a.lift * Math.sin(Math.PI * e));
    cam.zoom = Math.min(cam.maxZoom, Math.max(cam.minZoom * 0.9, cam.zoom));
    if (t >= 1) { cam.anim = null; a.onDone?.(); }
    return true;
  };
  // Metres across one CSS pixel, for the scale bar (100 uu = 1 m).
  cam.metresPerPx = () => 1 / (cam.zoom * 100);
  cam.viewRect = () => {
    const [x0, y0] = cam.toWorld(0, 0);
    const [x1, y1] = cam.toWorld(cam.w, cam.h);
    return { x0, y0, x1, y1 };
  };
  return cam;
}
