// render.js -- draws the table. Canvas 2D, one pass per frame.
//
// Two instruments share every datum and differ in how they show it:
//   survey   a cartographer's chart: parchment, ink, a neatline, brass accents
//   thumper  a seismic radar: dark glass, phosphor, range rings, a sweep that
//            makes live things ping as it passes
//
// Motion (sand streaming through a storm, ripples from worms, eruptions) is
// drawn from real positions; under prefers-reduced-motion it becomes static.

import { CATEGORIES, iconFor, matchesQuery } from "./names.js";
import { SECTOR_GRID } from "./place.js";
import { breachLook, breachLabel } from "./breach.js";
import { drawBreach } from "./breachDraw.js";
import { fadeTrail, trailStroke, TRAIL_MAX_POINTS } from "./trails.js";
import { chartNotice } from "./notice.js";

export const SKINS = {
  survey: {
    base: "#cdb685", ink: "#3a2a14", faint: "rgba(58,42,20,.34)", accent: "#a85d14", label: "#2c1f0e", labelHalo: "rgba(236,220,180,.9)",
    gridLine: "rgba(58,42,20,.16)", chipBg: "#f0e4c2", chipInk: "#2c1f0e", chipEdge: "rgba(58,42,20,.55)", font: "Georgia, serif",
    wash: "rgba(96,60,22,.26)", stormA: "rgba(196,140,70,.46)", stormB: "rgba(196,140,70,0)", sand: "rgba(120,78,30,.75)", worm: "#7d2410", ripple: "rgba(125,36,16,"
  },
  thumper: {
    base: "#03100c", ink: "#7dffd0", faint: "rgba(80,255,190,.22)", accent: "#37ffa8", label: "#c9ffee", labelHalo: "rgba(2,14,10,.9)",
    gridLine: "rgba(80,255,190,.15)", chipBg: "#021a12", chipInk: "#c9ffee", chipEdge: "rgba(80,255,190,.5)", font: "ui-monospace, monospace",
    wash: "rgba(40,255,170,.38)", stormA: "rgba(255,196,90,.30)", stormB: "rgba(255,196,90,0)", sand: "rgba(255,214,140,.8)", worm: "#ff6a3d", ripple: "rgba(255,106,61,"
  }
};

const TAU = Math.PI * 2;
const hash = (n) => { let x = Math.imul(n | 0, 0x9e3779b1) ^ 0x85ebca6b; x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d); return ((x ^ (x >>> 12)) >>> 0) / 4294967296; };

export function createRenderer({ canvas, cam, store, view, onNeedFrame }) {
  const ctx = canvas.getContext("2d", { alpha: false });
  const imgs = new Map(); // url -> HTMLImageElement
  const tinted = new Map(); // `${key}|${skin}` -> canvas
  const bgCache = new Map(); // `${map}|${skin}` -> canvas
  const eruptions = [];
  let drawn = [];
  let grain = null;
  let scan = null;
  let dpr = 1;
  let selectedSince = 0;
  let lastSelected = null;

  function image(url) {
    let img = imgs.get(url);
    if (!img) {
      img = new Image();
      img.decoding = "async";
      img.onload = () => { bgCache.clear(); onNeedFrame?.(); };
      img.src = url;
      imgs.set(url, img);
    }
    return img.complete && img.naturalWidth ? img : null;
  }

  function icon(key, skin) {
    const file = store.s.config?.icons?.[key];
    if (!file) return null;
    const cacheKey = `${key}|${skin}`;
    let t = tinted.get(cacheKey);
    if (t) return t;
    const img = image(`/assets/${file}`);
    if (!img) return null;
    t = document.createElement("canvas");
    const side = 64;
    t.width = side; t.height = side;
    const c = t.getContext("2d");
    const ratio = Math.min(side / img.naturalWidth, side / img.naturalHeight);
    const w = img.naturalWidth * ratio; const h = img.naturalHeight * ratio;
    c.drawImage(img, (side - w) / 2, (side - h) / 2, w, h);
    c.globalCompositeOperation = "source-atop";
    c.fillStyle = SKINS[skin].wash;
    c.fillRect(0, 0, side, side);
    tinted.set(cacheKey, t);
    return t;
  }

  function noise(size, alpha, tone) {
    const c = document.createElement("canvas");
    c.width = size; c.height = size;
    const g = c.getContext("2d");
    const data = g.createImageData(size, size);
    for (let i = 0; i < data.data.length; i += 4) {
      const v = 128 + (Math.random() - 0.5) * 120;
      data.data[i] = v * tone[0]; data.data[i + 1] = v * tone[1]; data.data[i + 2] = v * tone[2]; data.data[i + 3] = alpha;
    }
    g.putImageData(data, 0, 0);
    return c;
  }

  // The picture, treated for the skin once and kept.
  function background(skin) {
    const def = store.s.mapDef;
    if (!def?.image) return null;
    const key = `${def.key}|${skin}`;
    if (bgCache.has(key)) return bgCache.get(key);
    const img = image(def.image);
    if (!img) return null;
    const c = document.createElement("canvas");
    const k = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, c.width, c.height);
    if (skin === "survey") {
      g.globalCompositeOperation = "saturation"; g.fillStyle = "hsl(36,22%,52%)"; g.fillRect(0, 0, c.width, c.height);
      g.globalCompositeOperation = "multiply"; g.fillStyle = "#e3c88d"; g.fillRect(0, 0, c.width, c.height);
    } else {
      g.globalCompositeOperation = "saturation"; g.fillStyle = "hsl(0,0%,50%)"; g.fillRect(0, 0, c.width, c.height);
      g.globalCompositeOperation = "multiply"; g.fillStyle = "#0e3b2c"; g.fillRect(0, 0, c.width, c.height);
      g.globalCompositeOperation = "lighten"; g.fillStyle = "#031a12"; g.fillRect(0, 0, c.width, c.height);
    }
    bgCache.set(key, c);
    return c;
  }

  function resize(w, h, ratio, inset) {
    dpr = ratio;
    canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
    cam.resize(w, h, inset);
  }

  // ---- visibility / spotlight -----------------------------------------------------
  function visible(item) {
    const L = view.layers;
    if (L.cats[item.cat] === false) return false;
    const sub = L.subs[item.cat];
    if (sub && item.sub && sub[item.sub] === false) return false;
    return true;
  }
  function lit(item) {
    if (view.focus && !view.focus.has(item.cat)) return false;
    if (view.tokens.length && !matchesQuery(item, view.tokens)) return false;
    return true;
  }
  const spotlightOn = () => Boolean(view.focus) || view.tokens.length > 0;

  function stormsNow(list) {
    return list.filter((d) => d.item.cat === "storm" || d.item.cat === "coriolis");
  }

  // ---- the frame ----------------------------------------------------------------------
  function draw(perf, wall) {
    const skin = view.skin;
    const S = SKINS[skin];
    const reduced = view.reduced;
    const { w, h } = cam;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = S.base; ctx.fillRect(0, 0, w, h);
    const def = store.s.mapDef;
    if (!def) return;
    const b = def.bounds;
    const [x0, y0] = cam.toScreen(b.minX, b.minY);
    const [x1, y1] = cam.toScreen(b.maxX, b.maxY);

    // The table under the chart: faint ruled lines on the survey desk, so the margins read as a chart table, not as an empty strip.
    if (skin === "survey") drawDesk();

    // The picture, lifted off the table by a soft shadow.
    const bg = background(skin);
    ctx.imageSmoothingQuality = "high";
    ctx.save();
    ctx.shadowColor = skin === "survey" ? "rgba(40,24,6,.4)" : "rgba(55,255,168,.35)";
    ctx.shadowBlur = skin === "survey" ? 18 : 14; ctx.shadowOffsetY = skin === "survey" ? 4 : 0;
    ctx.fillStyle = skin === "survey" ? "#bfa570" : "#06241b";
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
    if (bg) ctx.drawImage(bg, x0, y0, x1 - x0, y1 - y0);
    if (view.layers.iceShelf && def.overlays?.iceShelf) {
      const ice = image(def.overlays.iceShelf);
      if (ice) { ctx.globalAlpha = 0.9; ctx.drawImage(ice, x0, y0, x1 - x0, y1 - y0); ctx.globalAlpha = 1; }
    }
    if (!def.image) drawNoArt(S, x0, y0, x1, y1);

    // One clean rule round the chart.
    ctx.lineWidth = 1.5; ctx.strokeStyle = skin === "survey" ? S.ink : "rgba(55,255,168,.7)";
    ctx.strokeRect(x0 - 0.75, y0 - 0.75, x1 - x0 + 1.5, y1 - y0 + 1.5);

    if (skin === "thumper") { drawRadarRings(S, perf, reduced); drawVignette(S, perf, reduced, "under"); }
    if (def.grid && view.layers.grid) drawSectorGrid(S);

    const objects = store.drawable(wall);
    const storms = stormsNow(objects);
    drawStorms(storms, S, perf, reduced);
    if (view.layers.trails) drawTrails(objects, S, wall);

    drawn = [];
    drawStatic(S, perf, storms, reduced);
    plates = [];
    const chips = def.grid && view.layers.grid && view.layers.labels !== false ? sectorChips(S) : [];
    drawLive(objects, S, perf, wall, storms, reduced, chips);
    drawMine(S);
    drawEruptions(S, perf, reduced);
    drawSelection(S, perf, objects, wall, reduced);
    drawOrigin(S);
    if (skin === "survey") drawVignette(S, perf, reduced, "over");
    if (chips.length) drawSectorLabels(S, chips);
    drawPlates(S);
    const notice = chartNotice({ hasPicture: Boolean(def.image), points: store.s.items.length + store.s.live.size, loaded: store.s.loadedStaticOnce || store.s.noStatic });
    if (notice) drawNotice(S, x0, x1, y0, notice);
  }

  // Ruled lines across the whole table, anchored on the chart centre.
  function drawDesk() {
    const step = 56;
    ctx.save();
    ctx.strokeStyle = "rgba(58,42,20,.075)"; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = cam.ox % step; x < cam.w; x += step) { ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, cam.h); }
    for (let y = cam.oy % step; y < cam.h; y += step) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(cam.w, Math.round(y) + 0.5); }
    ctx.stroke();
    ctx.restore();
  }

  // No picture installed for this map (or none charted yet): a plain chart with contour-like rings and a plain caption.
  function drawNoArt(S, x0, y0, x1, y1) {
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, y0, x1 - x0, y1 - y0); ctx.clip();
    ctx.fillStyle = view.skin === "survey" ? "#bfa570" : "#06241b"; ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.strokeStyle = S.gridLine; ctx.lineWidth = 1;
    const cx = (x0 + x1) / 2; const cy = (y0 + y1) / 2; const R = Math.hypot(x1 - x0, y1 - y0) / 2;
    for (let i = 1; i <= 12; i += 1) {
      ctx.beginPath(); ctx.ellipse(cx, cy, (R * i) / 12, (R * i * 0.86) / 12, 0.4, 0, TAU); ctx.stroke();
    }
    ctx.restore();
  }

  // The notice goes on last, above the markers, at the top of the chart.
  function drawNotice(S, x0, x1, y0, text) {
    ctx.save();
    ctx.font = `700 13px ${S.font}`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    const tw = ctx.measureText(text).width + 20;
    const cx = (x0 + x1) / 2; const top = Math.max(y0, cam.inset.t) + 10;
    ctx.fillStyle = S.chipBg; ctx.globalAlpha = 0.96; ctx.fillRect(cx - tw / 2, top, tw, 26);
    ctx.globalAlpha = 1; ctx.strokeStyle = S.chipEdge; ctx.lineWidth = 1; ctx.strokeRect(cx - tw / 2 + 0.5, top + 0.5, tw - 1, 25);
    ctx.fillStyle = S.chipInk; ctx.fillText(text, cx, top + 13.5);
    ctx.restore();
  }

  function drawRadarRings(S, perf, reduced) {
    const { w, h } = cam;
    const cx = cam.ox; const cy = cam.oy;
    ctx.save();
    ctx.strokeStyle = S.faint; ctx.fillStyle = S.ink; ctx.lineWidth = 1; ctx.font = "12px ui-monospace, monospace";
    const diag = Math.hypot(w, h);
    for (const m of [250, 500, 1000, 2000, 5000, 10000, 25000, 50000, 100000]) {
      const r = m * 100 * cam.zoom;
      if (r < 36 || r > diag) continue;
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, TAU); ctx.stroke();
      ctx.fillText(m >= 1000 ? `${m / 1000} km` : `${m} m`, cx + 4, cy - r - 3);
    }
    if (!reduced) {
      const a = ((perf / 7000) % 1) * TAU;
      if (ctx.createConicGradient) {
        const g = ctx.createConicGradient(a - 0.9, cx, cy);
        g.addColorStop(0, "rgba(55,255,168,0)"); g.addColorStop(0.14, "rgba(55,255,168,.16)"); g.addColorStop(0.1425, "rgba(55,255,168,0)"); g.addColorStop(1, "rgba(55,255,168,0)");
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, diag, 0, TAU); ctx.fill();
      }
      ctx.strokeStyle = "rgba(55,255,168,.5)";
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a) * diag, cy + Math.sin(a) * diag); ctx.stroke();
    }
    ctx.restore();
  }

  function drawSectorGrid(S) {
    const { x0, yTop, cellX, cellY, divisions } = SECTOR_GRID;
    const yBottom = yTop - divisions * cellY;
    ctx.save();
    ctx.strokeStyle = S.gridLine; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= divisions; i += 1) {
      const [sx] = cam.toScreen(x0 + i * cellX, 0);
      const [, sy] = cam.toScreen(0, yBottom + i * cellY);
      const [ax, ay] = cam.toScreen(x0, yBottom + i * cellY);
      const [bx] = cam.toScreen(x0 + divisions * cellX, 0);
      const [, ty] = cam.toScreen(0, yBottom);
      const [, by] = cam.toScreen(0, yTop);
      ctx.moveTo(sx, ty); ctx.lineTo(sx, by);
      ctx.moveTo(ax, ay); ctx.lineTo(bx, sy);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Sector names (H2, G2, ...) as small chips at the corner of each sector. They are drawn last, so no marker
  // can hide one, and they slide along while a sector is partly off screen so the name stays readable when zoomed in.
  function sectorChips(S) {
    const { x0, yTop, cellX, cellY, divisions } = SECTOR_GRID;
    const cellPx = cellX * cam.zoom;
    const chips = [];
    if (cellPx < 30) return chips;
    const vl = cam.inset.l + 4; const vt = cam.inset.t + 4; const vr = cam.w - cam.inset.r - 4; const vb = cam.h - cam.inset.b - 4;
    ctx.save();
    ctx.font = `700 12px ${S.font}`;
    for (let r = 0; r < divisions; r += 1) {
      for (let c = 0; c < divisions; c += 1) {
        const [left, top] = cam.toScreen(x0 + c * cellX, yTop - (r + 1) * cellY);
        const right = left + cellPx; const bottom = top + cellY * cam.zoom;
        if (right < vl || left > vr || bottom < vt || top > vb) continue;
        const text = `${String.fromCharCode(65 + r)}${c + 1}`;
        const w = Math.ceil(ctx.measureText(text).width) + 10; const hgt = 18;
        const px = Math.min(right - w - 3, Math.max(left + 3, vl));
        const py = Math.min(bottom - hgt - 3, Math.max(top + 3, vt));
        chips.push({ text, px, py, w, hgt });
      }
    }
    ctx.restore();
    return chips;
  }

  function drawSectorLabels(S, chips) {
    ctx.save();
    ctx.font = `700 12px ${S.font}`; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    for (const { text, px, py, w, hgt } of chips) {
      ctx.globalAlpha = 0.95; ctx.fillStyle = S.chipBg;
      ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(px, py, w, hgt, 4); else ctx.rect(px, py, w, hgt); ctx.fill();
      ctx.globalAlpha = 1; ctx.strokeStyle = S.chipEdge; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = S.chipInk; ctx.fillText(text, px + 5, py + hgt / 2 + 0.5);
    }
    ctx.restore();
  }

  // The word beside a breach ("Breaching", "Has breached", "Gone") on a solid plate in the sector chips' style, so it reads over
  // the picture. It takes the first spot (below, above, beside, then the corners) that keeps clear of the other labels and the
  // sector chips and stays inside the chart. When the view is so wide that no such spot exists (a phone showing a whole map: a
  // sector is narrower than the plate), it takes the spot with the least overlap. Plates are drawn after the chips, so a plate is
  // never hidden under one.
  let plates = [];
  function breachPlate(text, sx, sy, r, S, boxes, chips, alpha) {
    ctx.save();
    ctx.font = `700 12px ${S.font}`;
    const w = Math.ceil(ctx.measureText(text).width) + 10; const hgt = 18;
    ctx.restore();
    const d = r * 0.7 + 2;
    const spots = [[sx - w / 2, sy + r + 3], [sx - w / 2, sy - r - 3 - hgt], [sx + r + 4, sy - hgt / 2], [sx - r - 4 - w, sy - hgt / 2],
      [sx + d, sy + d], [sx - d - w, sy + d], [sx + d, sy - d - hgt], [sx - d - w, sy - d - hgt], [sx - w / 2, sy + r + 3 + hgt + 3], [sx - w / 2, sy - r - 3 - 2 * hgt - 3]];
    const rects = [...boxes, ...chips.map((c) => ({ l: c.px, t: c.py, r: c.px + c.w, b: c.py + c.hgt }))];
    const area = (p, o) => Math.max(0, Math.min(p.r, o.r) - Math.max(p.l, o.l)) * Math.max(0, Math.min(p.b, o.b) - Math.max(p.t, o.t));
    const lo = { x: cam.inset.l + 2, y: cam.inset.t + 2 }; const hi = { x: cam.w - cam.inset.r - 2, y: cam.h - cam.inset.b - 2 };
    let best = null;
    for (const [x, y] of spots) {
      const px = Math.min(hi.x - w, Math.max(lo.x, x)); const py = Math.min(hi.y - hgt, Math.max(lo.y, y));
      const box = { l: px, t: py, r: px + w, b: py + hgt };
      const cost = rects.reduce((n, o) => n + area({ l: box.l - 2, t: box.t - 2, r: box.r + 2, b: box.b + 2 }, o), 0) + Math.hypot(px + w / 2 - sx, py + hgt / 2 - sy) * 0.01;
      if (!best || cost < best.cost) best = { cost, px, py, box };
      if (cost < 1) break;
    }
    boxes.push(best.box);
    plates.push({ text, px: best.px, py: best.py, w, hgt, a: ctx.globalAlpha * alpha });
  }

  function drawPlates(S) {
    ctx.save();
    ctx.font = `700 12px ${S.font}`; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    for (const { text, px, py, w, hgt, a } of plates) {
      ctx.globalAlpha = a; ctx.fillStyle = S.chipBg;
      ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(px, py, w, hgt, 4); else ctx.rect(px, py, w, hgt); ctx.fill();
      ctx.strokeStyle = S.chipEdge; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = S.chipInk; ctx.fillText(text, px + 5, py + hgt / 2 + 0.5);
    }
    ctx.restore();
    plates = [];
  }

  function storm_heading(id, wall) {
    const pts = store.trail(id, store.s.scrub === null ? null : wall);
    if (pts.length < 2) return 0;
    const a = pts[Math.max(0, pts.length - 6)]; const z = pts[pts.length - 1];
    return Math.hypot(z[0] - a[0], z[1] - a[1]) < 50 ? 0 : Math.atan2(z[1] - a[1], z[0] - a[0]);
  }

  function drawStorms(storms, S, perf, reduced) {
    if (!view.layers.cats.storm && !view.layers.cats.coriolis) return;
    const R = (store.s.config?.stormRadiusUu || 60000) * cam.zoom;
    for (const d of storms) {
      if (view.layers.cats[d.item.cat] === false) continue;
      const [sx, sy] = cam.toScreen(d.x, d.y);
      if (sx < -R || sy < -R || sx > cam.w + R || sy > cam.h + R) continue;
      const g = ctx.createRadialGradient(sx, sy, R * 0.1, sx, sy, R);
      g.addColorStop(0, S.stormA); g.addColorStop(0.7, S.stormA.replace(/[\d.]+\)$/, ".18)")); g.addColorStop(1, S.stormB);
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(sx, sy, R, 0, TAU); ctx.fill();
      const heading = storm_heading(d.item.id, 0);
      const n = reduced ? 0 : Math.min(160, Math.floor(R / 3));
      ctx.strokeStyle = S.sand; ctx.lineWidth = 1;
      const cos = Math.cos(heading); const sin = Math.sin(heading);
      for (let i = 0; i < n; i += 1) {
        const speed = 0.00005 + hash(i * 3 + 1) * 0.00007;
        const p = (perf * speed + hash(i)) % 1;
        const along = (p * 2 - 1) * R;
        const across = (hash(i * 7 + 2) * 2 - 1) * R;
        if (along * along + across * across > R * R) continue;
        const px = sx + along * cos - across * sin; const py = sy + along * sin + across * cos;
        const len = 6 + hash(i + 9) * 16;
        ctx.globalAlpha = Math.sin(p * Math.PI) * 0.7;
        ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px + cos * len, py + sin * len); ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  }

  // Paths behind worms and storms: faint, thin, fading with age, and capped. One picked or hovered worm keeps its path
  // strong while the others dim. Objects followed on purpose keep their whole path, ramped along its length.
  function drawTrails(objects, S, wall) {
    const until = store.s.scrub === null ? null : wall;
    const shown = [];
    for (const d of objects) {
      const history = d.item.cat === "worm" || d.item.cat === "storm";
      if (!(history || store.s.followTrails.has(d.item.id)) || view.layers.cats[d.item.cat] === false) continue;
      shown.push({ d, history });
    }
    const pick = view.hoverUid || view.selectedUid;
    const dimming = Boolean(pick) && shown.some((e) => e.d.item.uid === pick);
    ctx.save();
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    for (const { d, history } of shown) {
      const worm = d.item.cat === "worm";
      const pts = history
        ? fadeTrail(store.trailTimed(d.item.id, until, TRAIL_MAX_POINTS))
        : fadeTrail(store.trailTimed(d.item.id, until), { maxAgeMs: Infinity, maxPoints: 600 });
      if (pts.length < 2) continue;
      const focus = !dimming ? "none" : d.item.uid === pick ? "on" : "off";
      ctx.strokeStyle = d.item.cat === "storm" ? S.sand : S.worm;
      ctx.setLineDash(worm || !history ? [] : [4, 5]);
      let [px, py] = cam.toScreen(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i += 1) {
        const [sx, sy] = cam.toScreen(pts[i].x, pts[i].y);
        const { alpha, width } = trailStroke(pts[i].k, { worm, focus });
        if (alpha >= 0.02) {
          ctx.globalAlpha = alpha; ctx.lineWidth = width;
          ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(sx, sy); ctx.stroke();
        }
        px = sx; py = sy;
      }
    }
    ctx.restore();
  }

  function labelFor(item) { return item.title; }

  function drawStatic(S, perf, storms, reduced) {
    const z = cam.zoom / cam.fitZoom;
    const avail = new Set(Object.keys(store.s.config?.icons || {}));
    const rect = { l: -40, t: -40, r: cam.w + 40, b: cam.h + 40 };
    const labelBoxes = [];
    const spotlight = spotlightOn();
    const list = store.s.items;
    // Hierarchy: places of interest are always drawn. The small dots are grouped into counted bubbles while the view is
    // wide, and appear one by one only when it is close enough to tell them apart.
    const pass = (landmarks) => {
      const grouping = !landmarks && !spotlight && z < 2.2;
      const span = Math.min(cam.fw, cam.fh);
      const cell = z < 1.5 ? Math.max(56, span * 0.15) : Math.max(36, span * 0.07);
      const cells = grouping ? new Map() : null;
      for (const item of list) {
        const info = CATEGORIES[item.cat];
        if (info.landmark !== landmarks) continue;
        if (!visible(item)) continue;
        const [sx, sy] = cam.toScreen(item.x, item.y);
        if (sx < rect.l || sy < rect.t || sx > rect.r || sy > rect.b) continue;
        if (grouping && view.selectedUid !== item.uid && view.hoverUid !== item.uid) {
          const key = `${Math.floor(sx / cell)},${Math.floor(sy / cell)}`;
          let c = cells.get(key);
          if (!c) { c = { n: 0, sx: 0, sy: 0, x: 0, y: 0, first: item, items: [] }; cells.set(key, c); }
          if (c.items.length < 3) c.items.push(item);
          c.n += 1; c.sx += sx; c.sy += sy; c.x += item.x; c.y += item.y;
          continue;
        }
        const on = !spotlight || lit(item);
        const iconKey = iconFor(item, avail);
        const asIcon = landmarks || z >= 2.2 || (spotlight && on);
        const size = landmarks ? 22 + Math.min(14, 5 * Math.log2(z + 1)) : 13 + Math.min(14, 4 * Math.log2(z / 2.2 + 1));
        let alpha = on ? 1 : 0.16;
        for (const st of storms) {
          const R = (store.s.config?.stormRadiusUu || 60000);
          if (Math.hypot(item.x - st.x, item.y - st.y) < R) alpha *= reduced ? 0.6 : 0.55 + 0.25 * Math.sin(perf / 90 + hashStr(item.uid));
        }
        ctx.globalAlpha = alpha;
        let r;
        if (asIcon && iconKey) {
          const pic = icon(iconKey, view.skin);
          if (pic) {
            if (on && spotlight) halo(sx, sy, size, info.color, perf, reduced);
            ctx.drawImage(pic, sx - size / 2, sy - size / 2, size, size);
            r = size / 2;
          }
        }
        if (r === undefined) {
          r = asIcon ? 5.5 : 3.2;
          ctx.fillStyle = info.color; ctx.strokeStyle = S.ink; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.arc(sx, sy, r, 0, TAU); ctx.fill();
          if (asIcon) ctx.stroke();
          if (on && spotlight) halo(sx, sy, r * 2.4, info.color, perf, reduced);
        }
        ctx.globalAlpha = 1;
        drawn.push({ item, sx, sy, r: Math.max(r, 7) });
        const wantLabel = view.layers.labels && alpha > 0.5 && ((landmarks && z >= 2.6) || (spotlight && on && z >= 1.2) || view.hoverUid === item.uid || view.selectedUid === item.uid);
        if (wantLabel) label(labelFor(item), sx, sy + r + 3, S, labelBoxes);
      }
      if (cells) drawClusters(cells, S, z);
    };
    pass(false);
    pass(true);
  }

  function drawClusters(cells, S, z) {
    ctx.save();
    ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.font = `700 12px ${S.font}`;
    for (const c of cells.values()) {
      const sx = c.sx / c.n; const sy = c.sy / c.n;
      if (c.n < 3) {
        if (z < 1.5) continue; // a few small dots are not worth a mark in a wide view; zoom in and they appear
        if (c.n === 2) { // two together: draw both where they are
          for (const it of c.items) {
            const [ix, iy] = cam.toScreen(it.x, it.y);
            ctx.fillStyle = CATEGORIES[it.cat].color; ctx.strokeStyle = S.ink; ctx.lineWidth = 1;
            ctx.beginPath(); ctx.arc(ix, iy, 3.2, 0, TAU); ctx.fill();
            drawn.push({ item: it, sx: ix, sy: iy, r: 7 });
          }
          continue;
        }
        ctx.fillStyle = CATEGORIES[c.first.cat].color; ctx.strokeStyle = S.ink; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(sx, sy, 3.2, 0, TAU); ctx.fill();
        drawn.push({ item: c.first, sx, sy, r: 7 });
        continue;
      }
      const r = 9 + Math.min(6, Math.log2(c.n) * 1.6);
      ctx.globalAlpha = 0.94; ctx.fillStyle = S.chipBg; ctx.strokeStyle = S.ink; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(sx, sy, r, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.globalAlpha = 1; ctx.fillStyle = S.chipInk;
      ctx.fillText(String(c.n), sx, sy + 0.5);
      drawn.push({ cluster: true, n: c.n, sx, sy, r, x: c.x / c.n, y: c.y / c.n });
    }
    ctx.restore();
  }

  function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i += 1) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0; return (h >>> 0) % 628 / 100; }

  function halo(sx, sy, r, color, perf, reduced) {
    const pulse = reduced ? 0.5 : (Math.sin(perf / 380 + sx * 0.01) + 1) / 2;
    ctx.save();
    ctx.strokeStyle = color; ctx.globalAlpha = 0.5 + 0.35 * pulse; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(sx, sy, r * (0.62 + 0.12 * pulse), 0, TAU); ctx.stroke();
    ctx.restore();
  }

  function label(text, sx, sy, S, boxes) {
    ctx.font = `600 12px ${S.font}`;
    const w = ctx.measureText(text).width + 6;
    const box = { l: sx - w / 2, t: sy, r: sx + w / 2, b: sy + 15 };
    for (const o of boxes) if (box.l < o.r && box.r > o.l && box.t < o.b && box.b > o.t) return;
    boxes.push(box);
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    ctx.lineWidth = 3; ctx.strokeStyle = S.labelHalo; ctx.strokeText(text, sx, sy + 1);
    ctx.fillStyle = S.label; ctx.fillText(text, sx, sy + 1);
  }

  function wormGlyph(sx, sy, size, S, heading) {
    ctx.save();
    ctx.translate(sx, sy); ctx.rotate(heading);
    ctx.fillStyle = S.worm; ctx.strokeStyle = S.ink; ctx.lineWidth = 1;
    // a segmented body trailing behind a toothed mouth
    for (let i = 4; i >= 1; i -= 1) { ctx.beginPath(); ctx.arc(-i * size * 0.2, Math.sin(i * 1.3) * size * 0.12, size * (0.17 - i * 0.012), 0, TAU); ctx.fill(); }
    ctx.beginPath(); ctx.arc(0, 0, size * 0.28, 0, TAU); ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#fff4d6";
    for (let i = 0; i < 6; i += 1) { const a = (i / 6) * TAU; ctx.beginPath(); ctx.moveTo(Math.cos(a) * size * 0.2, Math.sin(a) * size * 0.2); ctx.lineTo(Math.cos(a + 0.18) * size * 0.34, Math.sin(a + 0.18) * size * 0.34); ctx.lineTo(Math.cos(a - 0.18) * size * 0.34, Math.sin(a - 0.18) * size * 0.34); ctx.fill(); }
    ctx.restore();
  }

  function drawLive(objects, S, perf, wall, storms, reduced, chips = []) {
    const z = cam.zoom / cam.fitZoom;
    const avail = new Set(Object.keys(store.s.config?.icons || {}));
    const sweep = view.skin === "thumper" && !reduced ? ((perf / 7000) % 1) * TAU : null;
    const spotlight = spotlightOn();
    const boxes = [];
    for (const d of objects) {
      const item = d.item;
      if (view.layers.cats[item.cat] === false) continue;
      const sub = view.layers.subs[item.cat];
      if (sub && item.sub && sub[item.sub] === false) continue;
      if (item.cat === "storm" || item.cat === "coriolis") {
        const [sx, sy] = cam.toScreen(d.x, d.y);
        ctx.fillStyle = S.sand; ctx.beginPath(); ctx.arc(sx, sy, 4, 0, TAU); ctx.fill();
        drawn.push({ item, sx, sy, r: 14, x: d.x, y: d.y });
        if (view.layers.labels) label(item.title, sx, sy + 8, S, boxes);
        continue;
      }
      const [sx, sy] = cam.toScreen(d.x, d.y);
      if (sx < -60 || sy < -60 || sx > cam.w + 60 || sy > cam.h + 60) continue;
      if (item.cat === "field" && item.st === "post") continue; // settled: nothing to see
      const on = !spotlight || lit(item);
      ctx.globalAlpha = on ? 1 : 0.16;
      let r = 4;
      if (item.cat === "breach") {
        const look = breachLook(item.st, store.breachAge(item, wall));
        if (look.phase === "none") continue;
        r = drawBreach(ctx, S, look, sx, sy, perf, reduced, on ? 1 : 0.16);
        if (view.layers.labels) breachPlate(breachLabel(item.st), sx, sy, r, S, boxes, chips, Math.min(1, look.alpha * 2));
        drawn.push({ item, sx, sy, r: 22, x: d.x, y: d.y });
        ctx.globalAlpha = 1;
        continue;
      }
      if (item.cat === "worm") {
        const size = 26 + Math.min(10, 4 * Math.log2(z + 1));
        const trail = store.trail(item.id, store.s.scrub === null ? null : wall);
        let heading = 0;
        if (trail.length > 1) { const a = trail[Math.max(0, trail.length - 4)]; heading = Math.atan2(sy - cam.toScreen(a[0], a[1])[1], sx - cam.toScreen(a[0], a[1])[0]); }
        if (view.layers.rings) ripples(d, sx, sy, S, perf, reduced);
        wormGlyph(sx, sy, size, S, heading);
        r = size / 2;
      } else {
        const key = iconFor(item, avail);
        const pic = key && icon(key, view.skin);
        if (pic) { const size = item.cat === "player" ? 22 : 18; ctx.drawImage(pic, sx - size / 2, sy - size / 2, size, size); r = size / 2; }
        else {
          ctx.fillStyle = item.sub === "infected" ? "#8fd14f" : CATEGORIES[item.cat].color;
          ctx.strokeStyle = S.ink; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.arc(sx, sy, 3.4, 0, TAU); ctx.fill(); ctx.stroke();
          r = 3.4;
        }
      }
      if (item.cat === "field") r = Math.max(r, fieldMarks(item, sx, sy, S, perf, reduced));
      else if (item.cat === "ship") r = Math.max(r, shipMarks(item, sx, sy, S, perf, reduced));
      if (sweep !== null) {
        const ang = Math.atan2(sy - cam.h / 2, sx - cam.w / 2);
        const behind = ((sweep - ang) % TAU + TAU) % TAU / TAU; // 0 just swept
        ctx.globalAlpha = (1 - behind) * 0.9 * (on ? 1 : 0.2);
        ctx.strokeStyle = S.accent; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(sx, sy, r + 4 + behind * 12, 0, TAU); ctx.stroke();
      }
      ctx.globalAlpha = 1;
      if (on && spotlight && item.cat !== "worm") halo(sx, sy, r * 2.4, CATEGORIES[item.cat].color, perf, reduced);
      drawn.push({ item, sx, sy, r: Math.max(r, 9), x: d.x, y: d.y });
      if (view.layers.labels && (item.cat === "worm" || view.hoverUid === item.uid || view.selectedUid === item.uid)) label(item.title, sx, sy + r + 3, S, boxes);
    }
  }

  // A spice field in the feed. Bubbling: pulsing rings and a ring that fills
  // toward the eruption (the phase is 302 s). Erupted: a ring that drains with
  // the yield left. Returns the radius the marker takes up.
  function fieldMarks(item, sx, sy, S, perf, reduced) {
    const colour = CATEGORIES.field.color;
    ctx.save();
    ctx.lineWidth = 2.4; ctx.strokeStyle = colour;
    if (item.st === "pre") {
      const left = item.e ? Math.max(0, item.e - store.serverNow()) : null;
      const frac = left === null ? 0 : 1 - Math.min(1, left / 302000);
      const rings = reduced ? [0.5] : [0, 0.5].map((o) => ((perf / 1500) + o) % 1);
      for (const p of rings) { ctx.globalAlpha = (1 - p) * 0.7; ctx.beginPath(); ctx.arc(sx, sy, 9 + p * 22, 0, TAU); ctx.stroke(); }
      ctx.globalAlpha = 0.25; ctx.beginPath(); ctx.arc(sx, sy, 15, 0, TAU); ctx.stroke();
      ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(sx, sy, 15, -Math.PI / 2, -Math.PI / 2 + frac * TAU); ctx.stroke();
      if (left !== null && cam.zoom / cam.fitZoom > 1.4) {
        const m = Math.floor(left / 60000); const sec = String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
        ctx.font = "700 12px ui-monospace, monospace"; ctx.textAlign = "center"; ctx.textBaseline = "top";
        ctx.lineWidth = 3; ctx.strokeStyle = S.labelHalo; ctx.strokeText(`${m}:${sec}`, sx, sy + 18);
        ctx.fillStyle = S.label; ctx.fillText(`${m}:${sec}`, sx, sy + 18);
      }
    } else if (item.st === "bloom") {
      if (item.f >= 0) {
        ctx.globalAlpha = 0.3; ctx.beginPath(); ctx.arc(sx, sy, 15, 0, TAU); ctx.stroke();
        ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(sx, sy, 15, -Math.PI / 2, -Math.PI / 2 + item.f * TAU); ctx.stroke();
      }
    }
    ctx.restore();
    return 15;
  }

  // A fallen ship in the feed: a streak while it falls, a ring when it has landed.
  function shipMarks(item, sx, sy, S, perf, reduced) {
    ctx.save();
    ctx.strokeStyle = CATEGORIES.ship.color; ctx.lineWidth = 2;
    if (item.st === "falling") {
      const p = reduced ? 0.5 : (perf / 900) % 1;
      const g = ctx.createLinearGradient(sx - 60, sy - 90, sx, sy);
      g.addColorStop(0, "rgba(255,200,120,0)"); g.addColorStop(1, "rgba(255,200,120,.95)");
      ctx.strokeStyle = g; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(sx - 60, sy - 90); ctx.lineTo(sx, sy); ctx.stroke();
      ctx.strokeStyle = CATEGORIES.ship.color; ctx.globalAlpha = 1 - p; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(sx, sy, 8 + p * 26, 0, TAU); ctx.stroke();
    } else if (item.st === "landed") {
      ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.arc(sx, sy, 13, 0, TAU); ctx.stroke();
    } else {
      ctx.globalAlpha = 0.5; ctx.setLineDash([3, 4]); ctx.beginPath(); ctx.arc(sx, sy, 13, 0, TAU); ctx.stroke();
    }
    ctx.restore();
    return 13;
  }

  // Seismic rings: the ground carries a worm's passing outward.
  function ripples(d, sx, sy, S, perf, reduced) {
    const maxR = Math.max(24, (store.s.config?.wormRingUu || 20000) * cam.zoom);
    ctx.save();
    ctx.lineWidth = 1.6;
    const rings = reduced ? [0.92] : [0, 0.5].map((o) => ((perf / 2600) + d.item.id * 0.37 + o) % 1);
    for (const p of rings) {
      ctx.strokeStyle = `${S.ripple}${(reduced ? 0.5 : (1 - p) * 0.6).toFixed(3)})`;
      ctx.beginPath(); ctx.arc(sx, sy, 8 + p * maxR, 0, TAU); ctx.stroke();
    }
    ctx.restore();
  }

  // The signed-in player's own bases (square) and vehicles (diamond). Private: it is
  // never part of the public data and is not searchable or shared in a link.
  function drawMine(S) {
    const mine = view.mine;
    if (!mine?.length || !store.s.mapKey) return;
    ctx.save();
    ctx.lineWidth = 2; ctx.strokeStyle = S.ink; ctx.fillStyle = S.accent;
    const boxes = [];
    for (const p of mine) {
      if (p.map !== store.s.mapKey) continue;
      const [sx, sy] = cam.toScreen(p.x, p.y);
      if (sx < -40 || sy < -40 || sx > cam.w + 40 || sy > cam.h + 40) continue;
      ctx.beginPath();
      if (p.kind === "base") ctx.rect(sx - 7, sy - 7, 14, 14);
      else { ctx.moveTo(sx, sy - 9); ctx.lineTo(sx + 8, sy); ctx.lineTo(sx, sy + 9); ctx.lineTo(sx - 8, sy); ctx.closePath(); }
      ctx.fill(); ctx.stroke();
      if (view.layers.labels && p.name) label(p.name, sx, sy + 16, S, boxes);
    }
    ctx.restore();
  }

  function drawEruptions(S, perf, reduced) {
    for (let i = eruptions.length - 1; i >= 0; i -= 1) {
      const e = eruptions[i];
      const age = (perf - e.t0) / 2600;
      if (age >= 1) { eruptions.splice(i, 1); continue; }
      const [sx, sy] = cam.toScreen(e.x, e.y);
      ctx.save();
      ctx.strokeStyle = "#ffb347"; ctx.lineWidth = 3 * (1 - age);
      ctx.globalAlpha = 1 - age;
      ctx.beginPath(); ctx.arc(sx, sy, 10 + age * 90, 0, TAU); ctx.stroke();
      if (!reduced) {
        ctx.fillStyle = "#ffcf7a";
        for (let k = 0; k < 28; k += 1) {
          const a = hash(k + 11) * TAU; const sp = 20 + hash(k) * 70;
          ctx.globalAlpha = (1 - age) * 0.9;
          ctx.fillRect(sx + Math.cos(a) * sp * age, sy + Math.sin(a) * sp * age * 0.5 - age * 60 * hash(k + 5) + age * age * 40, 2, 2);
        }
      }
      ctx.restore();
    }
  }

  function selectedPos(objects, wall) {
    const uid = view.selectedUid;
    if (!uid) return null;
    const staticItem = store.s.byUid.get(uid);
    if (staticItem) return { x: staticItem.x, y: staticItem.y, item: staticItem };
    const d = objects.find((o) => o.item.uid === uid);
    return d ? { x: d.x, y: d.y, item: d.item } : null;
  }

  function drawSelection(S, perf, objects, wall, reduced) {
    const sel = selectedPos(objects, wall);
    if (view.selectedUid !== lastSelected) { lastSelected = view.selectedUid; selectedSince = perf; }
    view.selectedWorld = sel ? { x: sel.x, y: sel.y } : null;
    if (!sel) return;
    const [sx, sy] = cam.toScreen(sel.x, sel.y);
    const pulse = reduced ? 0.4 : (Math.sin(perf / 260) + 1) / 2;
    ctx.save();
    ctx.strokeStyle = S.accent; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(sx, sy, 20 + pulse * 4, 0, TAU); ctx.stroke();
    ctx.globalAlpha = 0.6; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(sx, sy, 30 + pulse * 8, 0, TAU); ctx.stroke();
    // corner brackets: a target being surveyed
    ctx.globalAlpha = 1; ctx.lineWidth = 2;
    for (const [dx, dy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      ctx.beginPath(); ctx.moveTo(sx + dx * 38, sy + dy * 26); ctx.lineTo(sx + dx * 38, sy + dy * 38); ctx.lineTo(sx + dx * 26, sy + dy * 38); ctx.stroke();
    }
    if (view.origin) {
      const [ox, oy] = cam.toScreen(view.origin.x, view.origin.y);
      ctx.setLineDash([6, 6]); ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(sx, sy); ctx.stroke();
    }
    ctx.restore();
    view.selectedItem = sel.item;
    // The rest of the table dims while one thing is under study.
    const fade = reduced ? 1 : Math.min(1, (perf - selectedSince) / 700);
    const g = ctx.createRadialGradient(sx, sy, 90, sx, sy, Math.max(cam.w, cam.h) * 0.75);
    g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, `rgba(0,0,0,${(0.5 * fade).toFixed(3)})`);
    ctx.fillStyle = g; ctx.fillRect(0, 0, cam.w, cam.h);
  }

  function drawOrigin(S) {
    if (!view.origin) return;
    const [sx, sy] = cam.toScreen(view.origin.x, view.origin.y);
    ctx.save();
    ctx.strokeStyle = S.accent; ctx.fillStyle = S.base; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(sx, sy - 9); ctx.lineTo(sx + 9, sy); ctx.lineTo(sx, sy + 9); ctx.lineTo(sx - 9, sy); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  // The survey's grain and vignette go over everything; the thumper's scanlines go UNDER the markers and labels
  // so that small text stays crisp.
  function drawVignette(S, perf, reduced, phase) {
    const { w, h } = cam;
    ctx.save();
    if (view.skin === "survey" && phase === "over") {
      grain ||= noise(256, 255, [1, 0.92, 0.78]);
      ctx.globalCompositeOperation = "multiply"; ctx.globalAlpha = 0.22;
      ctx.fillStyle = ctx.createPattern(grain, "repeat"); ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = "source-over"; ctx.globalAlpha = 1;
      const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.hypot(w, h) * 0.62);
      g.addColorStop(0, "rgba(40,24,6,0)"); g.addColorStop(1, "rgba(40,24,6,.42)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    } else if (view.skin === "thumper" && phase === "under") {
      scan ||= (() => { const c = document.createElement("canvas"); c.width = 4; c.height = 4; const g = c.getContext("2d"); g.fillStyle = "rgba(0,0,0,.2)"; g.fillRect(0, 0, 4, 1); return c; })();
      ctx.fillStyle = ctx.createPattern(scan, "repeat"); ctx.fillRect(0, 0, w, h);
      const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.4, w / 2, h / 2, Math.hypot(w, h) * 0.6);
      g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,.6)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    }
    ctx.restore();
  }

  // Nearest drawn thing to a screen point, or null.
  function pick(sx, sy) {
    let best = null; let bestD = Infinity;
    for (let i = drawn.length - 1; i >= 0; i -= 1) {
      const d = drawn[i];
      const dist = Math.hypot(d.sx - sx, d.sy - sy);
      if (dist <= d.r + 5 && dist < bestD) { best = d; bestD = dist; }
    }
    return best;
  }

  return {
    resize, draw, pick,
    erupt(x, y, perf) { eruptions.push({ x, y, t0: perf }); if (eruptions.length > 12) eruptions.shift(); },
    animating: () => eruptions.length > 0 || [...store.s.live.values()].some((o) => o.st === "pre" || o.st === "falling" || (o.cat === "breach" && breachLook(o.st, store.serverNow() - o.e).phase !== "none")),
    visibleCount: () => drawn.length
  };
}
