// main.js -- boots the survey table and wires input, camera, panels and store.

import { createStore } from "./store.js";
import { createCamera } from "./camera.js";
import { createRenderer } from "./render.js";
import { createPanels, fmtDist, h } from "./panels.js";
import { tokensOf } from "./names.js";
import { sectorForWorldPoint } from "./place.js";

const $ = (id) => document.getElementById(id);
const canvas = $("table");
const store = createStore();
const cam = createCamera();
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } };

const view = {
  skin: lsGet("arrakisSurvey.skin") === "thumper" ? "thumper" : "survey",
  layers: { cats: { npc: false, civilian: false, vehicle: false, player: false }, subs: {}, grid: true, trails: true, rings: true, labels: true, iceShelf: true },
  mine: [], focus: null, tokens: [], query: "", selectedUid: null, hoverUid: null, followUid: null, origin: null,
  reduced: motion.matches, selectedWorld: null, selectedItem: null
};
motion.addEventListener?.("change", () => { view.reduced = motion.matches; dirty = true; });

let dirty = true;
let panels = null;
let renderer = null;
let pendingSel = null;
let toastTimer = null;

const app = {
  store, view, cam,
  invalidate() { dirty = true; },
  toast(text) {
    const el = $("toast"); el.textContent = text; el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  },
  copy(text, message) { navigator.clipboard?.writeText(text).then(() => app.toast(message), () => app.toast("Copy blocked by the browser")); },
  copyLink() { writeHash(); app.copy(location.href, "Link copied"); },
  select(uid) {
    view.selectedUid = uid; view.selectedWorld = null;
    if (!uid) { view.followUid = null; panels.showDossier(null); } else {
      const item = store.s.byUid.get(uid) || [...store.s.live.values()].find((o) => o.uid === uid);
      if (item) panels.showDossier(item);
    }
    dirty = true;
  },
  selectItem(item, { fly = false } = {}) {
    view.selectedUid = item.uid; view.selectedWorld = null;
    panels.showDossier(item);
    if (fly) {
      const live = item.live ? store.s.live.get(item.id) : null;
      app.flyTo(live ? live.x : item.x, live ? live.y : item.y, item);
    }
    if (window.innerWidth <= 900) { document.body.classList.remove("sheet-atlas", "sheet-chron"); }
    dirty = true;
  },
  flyTo(x, y, item, { zoomBoost } = {}) {
    const target = Math.max(cam.zoom, cam.fitZoom * (zoomBoost || (item?.live ? 5 : 9)));
    cam.flyTo(x, y, target, { reduced: view.reduced });
    dirty = true;
  },
  follow(item) { view.followUid = item ? item.uid : null; if (item) store.followTrail(item.id, true); dirty = true; },
  setOrigin(pt) { view.origin = pt; app.toast("Origin set. Distances now measure from here."); panels.refreshResults(); dirty = true; }
};

// ---- hash state ---------------------------------------------------------------------
function readHash() {
  const p = new URLSearchParams(location.hash.replace(/^#/, ""));
  return { map: p.get("map"), x: Number(p.get("x")), y: Number(p.get("y")), z: Number(p.get("z")), sel: p.get("sel"), skin: p.get("skin"), q: p.get("q") };
}
let hashTimer = null;
function writeHash() {
  const p = new URLSearchParams();
  if (!store.s.mapKey) return;
  p.set("map", store.s.mapKey);
  p.set("x", Math.round(cam.cx)); p.set("y", Math.round(cam.cy)); p.set("z", (cam.zoom / cam.fitZoom).toFixed(2));
  if (view.selectedUid && !view.selectedUid.startsWith("l:")) p.set("sel", view.selectedUid);
  if (view.skin !== "survey") p.set("skin", view.skin);
  if (view.query) p.set("q", view.query);
  history.replaceState(null, "", `#${p}`);
}
const scheduleHash = () => { clearTimeout(hashTimer); hashTimer = setTimeout(writeHash, 500); };

// ---- skin ------------------------------------------------------------------------------
function setSkin(skin) {
  view.skin = skin; lsSet("arrakisSurvey.skin", skin);
  document.body.classList.toggle("skin-survey", skin === "survey");
  document.body.classList.toggle("skin-thumper", skin === "thumper");
  $("skin-survey").setAttribute("aria-pressed", String(skin === "survey"));
  $("skin-thumper").setAttribute("aria-pressed", String(skin === "thumper"));
  document.querySelector('meta[name="theme-color"]').content = skin === "survey" ? "#cdb685" : "#03100c";
  dirty = true; scheduleHash();
}

// ---- maps ---------------------------------------------------------------------------------
function buildTabs() {
  const tabs = $("tabs");
  tabs.replaceChildren(...store.s.config.maps.map((m) => h("button", { type: "button", role: "tab", dataset: null, "aria-selected": "false", id: `tab-${m.key}`, onclick: () => switchMap(m.key) }, m.label)));
}
async function switchMap(key, { keepView = false } = {}) {
  const def = store.s.config.maps.find((m) => m.key === key) || store.s.config.maps[0];
  for (const b of $("tabs").children) b.setAttribute("aria-selected", String(b.id === `tab-${def.key}`));
  view.selectedUid = null; view.followUid = null; panels?.showDossier(null);
  cam.setBounds(def.bounds);
  if (!keepView) cam.fit();
  const opening = store.openMap(def.key);
  panels.refreshAll();
  if (!def.image && !app.warnedNoArt) { app.warnedNoArt = true; app.toast("Map pictures are not installed on this server. Showing places on a blank chart."); }
  dirty = true;
  await opening;
  panels.refreshAll();
  scheduleHash();
}

// ---- pointer input ---------------------------------------------------------------------------
const pointers = new Map();
let drag = null;
let pinch = null;
let press = null;

function localXY(e) { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }

canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  const [x, y] = localXY(e);
  pointers.set(e.pointerId, { x, y });
  if (pointers.size === 1) {
    drag = { x, y, sx: x, sy: y, moved: false };
    if (e.pointerType === "touch") press = setTimeout(() => { if (drag && !drag.moved) { const [wx, wy] = cam.toWorld(x, y); app.setOrigin({ x: wx, y: wy }); drag = null; } }, 600);
  } else if (pointers.size === 2) {
    clearTimeout(press); drag = null;
    const [a, b] = [...pointers.values()];
    pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) };
  }
  canvas.focus({ preventScroll: true });
});

canvas.addEventListener("pointermove", (e) => {
  const [x, y] = localXY(e);
  const p = pointers.get(e.pointerId);
  if (p) { p.x = x; p.y = y; }
  if (pinch && pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    cam.zoomAt(d / pinch.d, (a.x + b.x) / 2, (a.y + b.y) / 2); pinch.d = d; view.followUid = null; dirty = true; scheduleHash();
    return;
  }
  if (drag) {
    if (Math.hypot(x - drag.sx, y - drag.sy) > 4) { drag.moved = true; clearTimeout(press); canvas.classList.add("dragging"); hideTip(); }
    if (drag.moved) { cam.panBy(x - drag.x, y - drag.y); view.followUid = null; dirty = true; scheduleHash(); }
    drag.x = x; drag.y = y;
    return;
  }
  hover(x, y, e);
});

function endPointer(e) {
  const [x, y] = localXY(e);
  clearTimeout(press);
  const wasClick = drag && !drag.moved && pointers.size === 1;
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;
  canvas.classList.remove("dragging");
  if (wasClick) {
    const hit = renderer.pick(x, y);
    if (hit) app.selectItem(hit.item); else if (view.selectedUid) app.select(null);
  }
  drag = pointers.size === 1 ? { ...[...pointers.values()][0], sx: 0, sy: 0, moved: true } : null;
}
canvas.addEventListener("pointerup", endPointer);
canvas.addEventListener("pointercancel", (e) => { clearTimeout(press); pointers.delete(e.pointerId); pinch = null; drag = null; canvas.classList.remove("dragging"); });
canvas.addEventListener("pointerleave", () => { hideTip(); if (view.hoverUid) { view.hoverUid = null; dirty = true; } });
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const [x, y] = localXY(e);
  cam.zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)), x, y);
  view.followUid = null; dirty = true; scheduleHash();
}, { passive: false });
canvas.addEventListener("dblclick", (e) => { const [x, y] = localXY(e); cam.zoomAt(2, x, y); dirty = true; scheduleHash(); });
canvas.addEventListener("contextmenu", (e) => { e.preventDefault(); const [x, y] = localXY(e); const [wx, wy] = cam.toWorld(x, y); app.setOrigin({ x: wx, y: wy }); });

// ---- hover, tooltip, readout ---------------------------------------------------------------------
const tip = $("tip");
function hideTip() { tip.hidden = true; }
function hover(x, y, e) {
  const [wx, wy] = cam.toWorld(x, y);
  const b = store.s.mapDef?.bounds;
  const inside = b && wx >= b.minX && wx <= b.maxX && wy >= b.minY && wy <= b.maxY;
  const sector = store.s.mapDef?.grid ? sectorForWorldPoint(wx, wy) : null;
  $("readout").textContent = inside ? `${sector ? `${sector} · ` : ""}${Math.round(wx)}, ${Math.round(wy)} · ${Math.round(wx / 100)} m, ${Math.round(wy / 100)} m` : "—";
  const hit = renderer?.pick(x, y);
  const uid = hit?.item.uid || null;
  if (uid !== view.hoverUid) { view.hoverUid = uid; dirty = true; }
  canvas.classList.toggle("pick", Boolean(hit));
  if (hit && e.pointerType !== "touch") {
    tip.replaceChildren(h("b", {}, hit.item.title), hit.item.kind + (hit.item.sector ? ` · ${hit.item.sector}` : ""));
    tip.hidden = false;
    tip.style.left = `${Math.min(window.innerWidth - 270, e.clientX + 14)}px`;
    tip.style.top = `${Math.min(window.innerHeight - 60, e.clientY + 14)}px`;
  } else hideTip();
}

// ---- keyboard ---------------------------------------------------------------------------------------
document.addEventListener("keydown", (e) => {
  const typing = e.target instanceof HTMLElement && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA");
  if (e.key === "Escape") {
    if (typing) { $("q").value = ""; setQuery(""); $("q").blur(); }
    else if (view.selectedUid) app.select(null);
    else if (view.focus) panels.clearFocus();
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  const step = 60;
  const cx = cam.w / 2; const cy = cam.h / 2;
  switch (e.key) {
    case "ArrowLeft": cam.panBy(step, 0); break;
    case "ArrowRight": cam.panBy(-step, 0); break;
    case "ArrowUp": cam.panBy(0, step); break;
    case "ArrowDown": cam.panBy(0, -step); break;
    case "+": case "=": cam.zoomAt(1.4, cx, cy); break;
    case "-": case "_": cam.zoomAt(1 / 1.4, cx, cy); break;
    case "0": cam.fit(); break;
    case "/": e.preventDefault(); $("q").focus(); return;
    case "s": case "S": setSkin(view.skin === "survey" ? "thumper" : "survey"); return;
    case "l": case "L": panels.setLive(); return;
    case "?": $("help").showModal(); return;
    case "[": case "]": {
      const keys = store.s.config.maps.map((m) => m.key);
      const i = keys.indexOf(store.s.mapKey);
      switchMap(keys[(i + (e.key === "]" ? 1 : keys.length - 1)) % keys.length]);
      return;
    }
    default: return;
  }
  view.followUid = null; dirty = true; scheduleHash();
});

function setQuery(q) {
  view.query = q.trim().slice(0, 60); view.tokens = tokensOf(view.query);
  panels.refreshResults(); dirty = true; scheduleHash();
}
let qTimer = null;
$("q").addEventListener("input", (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => setQuery(e.target.value), 120); });
$("clear-focus").addEventListener("click", () => panels.clearFocus());
$("skin-survey").addEventListener("click", () => setSkin("survey"));
$("skin-thumper").addEventListener("click", () => setSkin("thumper"));
$("help-btn").addEventListener("click", () => $("help").showModal());
for (const b of document.querySelectorAll("#mobile-nav button")) {
  b.addEventListener("click", () => {
    const name = `sheet-${b.dataset.sheet}`;
    const open = document.body.classList.contains(name);
    document.body.classList.remove("sheet-atlas", "sheet-chron");
    if (!open) document.body.classList.add(name);
  });
}

// ---- HUD: scale bar + compass ---------------------------------------------------------------------------
const NICE = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
let lastScaleZoom = 0;
function updateScale() {
  if (cam.zoom === lastScaleZoom) return;
  lastScaleZoom = cam.zoom;
  const pxPerM = cam.zoom * 100;
  let pick = NICE[0];
  for (const m of NICE) if (m * pxPerM <= 140) pick = m;
  $("scale-bar").style.width = `${Math.max(8, pick * pxPerM)}px`;
  $("scale-label").textContent = fmtDist(pick * 100);
}
const NS = "http://www.w3.org/2000/svg";
function buildCompass() {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "-30 -30 60 60"); svg.setAttribute("role", "img"); svg.setAttribute("aria-label", "Compass");
  const mk = (tag, attrs) => { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); svg.append(el); return el; };
  mk("circle", { r: 26, fill: "none", stroke: "currentColor", "stroke-width": 1.5 });
  mk("circle", { r: 21, fill: "none", stroke: "currentColor", "stroke-width": .5, "stroke-dasharray": "2 3" });
  mk("path", { d: "M0,-24 L4,0 L0,4 L-4,0 Z", fill: "currentColor" });
  const n = mk("text", { y: -29, "text-anchor": "middle", "font-size": 9, fill: "currentColor", stroke: "none" }); n.textContent = "N"; n.setAttribute("y", "-14"); n.setAttribute("fill", "var(--bg)");
  const wind = mk("path", { d: "M0,-20 L5,-8 L0,-11 L-5,-8 Z", fill: "var(--accent)", id: "wind" });
  wind.style.display = "none";
  $("compass").replaceChildren(svg);
  $("compass").style.color = "var(--ink)";
}
function updateCompass() {
  const storm = [...store.s.live.values()].find((o) => o.cat === "storm" || o.cat === "coriolis");
  const arrow = document.getElementById("wind");
  if (!arrow) return;
  const pts = storm ? store.trail(storm.id) : [];
  if (pts.length < 2) { arrow.style.display = "none"; return; }
  const a = pts[Math.max(0, pts.length - 6)]; const z = pts[pts.length - 1];
  if (Math.hypot(z[0] - a[0], z[1] - a[1]) < 50) { arrow.style.display = "none"; return; }
  arrow.style.display = "";
  arrow.style.transformOrigin = "0 0";
  arrow.style.transform = `rotate(${(Math.atan2(z[1] - a[1], z[0] - a[0]) * 180) / Math.PI + 90}deg)`;
  $("compass").title = "North is up. The orange arrow shows the way the storm drifts.";
}

// ---- frame loop -----------------------------------------------------------------------------------------------
function frame(perf) {
  requestAnimationFrame(frame);
  if (document.hidden || !renderer) return;
  const moving = cam.step(perf);
  if (view.followUid) {
    const o = [...store.s.live.values()].find((l) => l.uid === view.followUid);
    if (o && !cam.anim && store.s.scrub === null) {
      const [x, y] = store.livePos(o, Date.now());
      cam.cx += (x - cam.cx) * 0.14; cam.cy += (y - cam.cy) * 0.14; dirty = true;
    }
  }
  if (view.reduced && !dirty && !moving && !renderer.animating()) return;
  dirty = false;
  renderer.draw(perf, store.s.scrub ?? Date.now());
  updateScale();
  if (moving) scheduleHash();
}

function resize() {
  renderer.resize(window.innerWidth, window.innerHeight, Math.min(2, window.devicePixelRatio || 1));
  lastScaleZoom = 0; dirty = true;
}

// ---- sign-in: the player's own bases and vehicles (private; only when the server offers it) ------
let csrf = "";
let mineTimer = null;
async function loadMine() {
  try {
    const r = await fetch("/api/map/owned", { cache: "no-store", credentials: "same-origin" });
    if (r.status === 401) { setSignedOut(); return; }
    if (!r.ok) return;
    const body = await r.json();
    view.mine = Array.isArray(body.points) ? body.points : [];
    const n = view.mine.length;
    $("signout").textContent = n ? `Sign out · ${n} place${n === 1 ? "" : "s"}` : "Sign out";
    dirty = true;
  } catch { /* try again on the next tick */ }
}
function setSignedOut() {
  view.mine = []; csrf = ""; clearInterval(mineTimer); mineTimer = null;
  $("signin").hidden = false; $("signout").hidden = true; dirty = true;
}
async function initSignIn() {
  const q = new URLSearchParams(location.search);
  if (q.has("signin")) {
    const failed = q.get("signin") === "failed";
    history.replaceState(null, "", location.pathname + location.hash);
    setTimeout(() => app.toast(failed ? "Steam sign-in did not complete. Nothing was saved." : "Signed in. Your own bases and vehicles are marked."), 600);
  }
  let me;
  try { me = await (await fetch("/api/map/me", { cache: "no-store", credentials: "same-origin" })).json(); } catch { return; }
  if (!me.enabled) return;
  $("auth").hidden = false;
  if (!me.signedIn) { setSignedOut(); return; }
  csrf = me.csrf;
  $("signin").hidden = true; $("signout").hidden = false; $("signout").textContent = "Sign out";
  await loadMine();
  mineTimer = setInterval(loadMine, 60000);
}
$("signout").addEventListener("click", async () => {
  let ok = false;
  try { ok = (await fetch("/auth/logout", { method: "POST", credentials: "same-origin", headers: { "x-kynes-csrf": csrf } })).ok; } catch { ok = false; }
  // Say "signed out" only when the server said so: a refused request leaves the session cookie valid.
  if (!ok) { app.toast("Could not sign out. Reload the page and try again."); return; }
  setSignedOut(); app.toast("Signed out.");
});

// ---- boot -------------------------------------------------------------------------------------------------------------
async function boot() {
  try { await store.loadConfig(); } catch {
    $("status").textContent = "The table could not be lit. Try again shortly."; return;
  }
  const cfg = store.s.config;
  if (cfg.homeUrl) { const home = $("home"); home.href = cfg.homeUrl; home.hidden = false; }
  renderer = createRenderer({ canvas, cam, store, view, onNeedFrame: () => { dirty = true; } });
  panels = createPanels(app);
  buildTabs(); buildCompass();
  const hs = readHash();
  if (hs.skin === "thumper" || hs.skin === "survey") view.skin = hs.skin;
  setSkin(view.skin);
  if (hs.q) { $("q").value = hs.q; view.query = hs.q.slice(0, 60); view.tokens = tokensOf(view.query); }
  new ResizeObserver(resize).observe(document.body);
  const start = cfg.maps.find((m) => m.key === hs.map) ? hs.map : cfg.maps[0].key;
  const def = cfg.maps.find((m) => m.key === start);
  cam.setBounds(def.bounds);
  resize();
  const keep = Number.isFinite(hs.x) && Number.isFinite(hs.y) && Number.isFinite(hs.z) && hs.z > 0;
  if (keep) { cam.cx = hs.x; cam.cy = hs.y; cam.zoom = cam.fitZoom * hs.z; cam.zoom = Math.min(cam.maxZoom, Math.max(cam.minZoom, cam.zoom)); }
  pendingSel = hs.sel;

  store.on("static", () => {
    panels.refreshChips(); panels.refreshResults(); panels.refreshLayers(); dirty = true;
    if (pendingSel && store.s.byUid.has(pendingSel)) { const item = store.s.byUid.get(pendingSel); pendingSel = null; app.selectItem(item); }
    else if (pendingSel === null && !app.defaultApplied) { app.defaultApplied = true; panels.applyDefaultSet(); }
  });
  let liveTimer = null;
  store.on("live", () => { dirty = true; if (!liveTimer) liveTimer = setTimeout(() => { liveTimer = null; panels.refreshChips(); panels.refreshResults(); }, 2500); });
  store.on("status", () => { panels.refreshStatus(); panels.refreshChips(); dirty = true; });
  store.on("chron", (e) => panels.refreshChronicle(Boolean(e)));
  store.on("history", () => panels.refreshDock());
  store.on("bloom", (item) => { renderer.erupt(item.x, item.y, performance.now()); dirty = true; });
  store.on("scrub", () => { dirty = true; });
  setInterval(() => { panels.refreshDock(); panels.refreshChronicle(false); updateCompass(); }, 1000);

  requestAnimationFrame(frame);
  initSignIn();
  await switchMap(start, { keepView: keep });
  if (keep) { cam.cx = hs.x; cam.cy = hs.y; }
}

boot();
