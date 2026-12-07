// camera.js -- world <-> screen, pan/zoom limits, and the cinematic fly-to.
// World +Y is down on the picture, as in the Console, so no flip is needed.
//
// The canvas covers the whole window, but panels, the bars and the dock sit on top of it. The camera
// therefore works on a "free area": the window minus those insets. The map is fitted to, and centred in,
// the free area, so nothing important lies under a panel.

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);

export function createCamera() {
  const cam = {
    cx: 0, cy: 0, zoom: 0.001, w: 800, h: 600, bounds: null, fitZoom: 0.001,
    // The free area: left/top/right/bottom insets in CSS px, plus an extra bottom inset while a phone sheet is open.
    inset: { l: 0, t: 0, r: 0, b: 0 }, sheet: 0,
    fw: 800, fh: 600, ox: 400, oy: 300,
    anim: null,
    // True while the view is still the automatic fit, so a resize refits it. Any pan or zoom clears it.
    fitted: true
  };

  // Fit zoom uses the free area without the sheet, so opening a sheet never changes the zoom scale of a shared link.
  cam.layout = () => {
    const i = cam.inset;
    cam.fw = Math.max(80, cam.w - i.l - i.r);
    cam.fh = Math.max(80, cam.h - i.t - i.b);
    cam.ox = i.l + cam.fw / 2;
    cam.oy = i.t + Math.max(40, cam.fh - cam.sheet) / 2;
  };
  cam.resize = (w, h, inset) => {
    cam.w = w; cam.h = h;
    if (inset) cam.inset = { l: inset.l || 0, t: inset.t || 0, r: inset.r || 0, b: inset.b || 0 };
    cam.layout();
    if (cam.bounds) { cam.recalcLimits(); if (cam.fitted) cam.fit(); }
  };
  // Open or close a bottom sheet. An automatic fit refits above a small (peek) sheet, so the whole map stays in view;
  // a view the visitor has moved, or a tall sheet, keeps the picture exactly where it is on screen (only the centre
  // that fly-to aims at moves).
  cam.setSheet = (px) => {
    const next = Math.max(0, Math.round(px));
    if (next === cam.sheet) return;
    const oy0 = cam.oy;
    cam.sheet = next;
    cam.layout();
    if (!cam.bounds) return;
    if (cam.fitted && (next === 0 || next <= cam.h * 0.4)) cam.fit(); // a peek keeps the whole map in sight
    else if (!cam.anim) cam.cy += (cam.oy - oy0) / cam.zoom;
  };
  cam.recalcLimits = () => {
    const b = cam.bounds;
    cam.fitZoom = Math.min(cam.fw / (b.maxX - b.minX), cam.fh / (b.maxY - b.minY));
    cam.minZoom = cam.fitZoom * 0.35;
    cam.maxZoom = cam.fitZoom * 30;
    cam.zoom = Math.min(cam.maxZoom, Math.max(cam.minZoom, cam.zoom));
  };
  cam.setBounds = (b) => { cam.bounds = b; cam.recalcLimits(); };
  cam.fit = () => {
    const b = cam.bounds;
    cam.cx = (b.minX + b.maxX) / 2;
    cam.cy = (b.minY + b.maxY) / 2;
    const b2 = cam.bounds;
    const room = Math.min(cam.fw / (b2.maxX - b2.minX), Math.max(60, cam.fh - cam.sheet) / (b2.maxY - b2.minY));
    cam.zoom = Math.min(cam.maxZoom, Math.max(cam.minZoom, room * 0.97));
    cam.anim = null;
    cam.fitted = true;
  };
  cam.toScreen = (x, y) => [(x - cam.cx) * cam.zoom + cam.ox, (y - cam.cy) * cam.zoom + cam.oy];
  cam.toWorld = (sx, sy) => [(sx - cam.ox) / cam.zoom + cam.cx, (sy - cam.oy) / cam.zoom + cam.cy];
  cam.clamp = () => {
    const b = cam.bounds;
    const padX = (b.maxX - b.minX) * 0.15;
    const padY = (b.maxY - b.minY) * 0.15;
    cam.cx = Math.min(b.maxX + padX, Math.max(b.minX - padX, cam.cx));
    cam.cy = Math.min(b.maxY + padY, Math.max(b.minY - padY, cam.cy));
  };
  cam.panBy = (dxPx, dyPx) => { cam.anim = null; cam.fitted = false; cam.cx -= dxPx / cam.zoom; cam.cy -= dyPx / cam.zoom; cam.clamp(); };
  // Zoom keeping the world point under (sx, sy) still.
  cam.zoomAt = (factor, sx, sy) => {
    cam.anim = null; cam.fitted = false;
    const [wx, wy] = cam.toWorld(sx, sy);
    cam.zoom = Math.min(cam.maxZoom, Math.max(cam.minZoom, cam.zoom * factor));
    cam.cx = wx - (sx - cam.ox) / cam.zoom;
    cam.cy = wy - (sy - cam.oy) / cam.zoom;
    cam.clamp();
  };

  // Cinematic move: the camera lifts away for a long trip, then settles in.
  cam.flyTo = (x, y, zoom, { ms = 1100, reduced = false, onDone } = {}) => {
    const target = Math.min(cam.maxZoom, Math.max(cam.minZoom, zoom));
    cam.fitted = false;
    if (reduced) { cam.cx = x; cam.cy = y; cam.zoom = target; cam.anim = null; onDone?.(); return; }
    const dist = Math.hypot(x - cam.cx, y - cam.cy) * Math.max(cam.zoom, target);
    const lift = Math.min(1.4, dist / Math.max(cam.fw, cam.fh)); // in e-folds of zoom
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
