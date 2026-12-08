// panels.js -- the DOM around the table: Atlas, Dossier, Chronicle, Prescience.
// Everything from the server is placed with textContent, never as markup.

import { CATEGORIES, GROUP_ORDER, iconFor, matchesQuery } from "./names.js";
import { compassWord, sectorForWorldPoint } from "./place.js";
import { breachLabel } from "./breach.js";

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}

const $ = (id) => document.getElementById(id);

export function fmtDist(uu) {
  const m = uu / 100;
  return m < 1000 ? `${Math.round(m / 5) * 5 || Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
}
const BEARINGS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
export function bearing(dx, dy) {
  const deg = (Math.atan2(dx, -dy) * 180) / Math.PI; // +Y is south
  return BEARINGS[Math.round(((deg + 360) % 360) / 45) % 8];
}
export function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 45) return "now";
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}
const clock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };

const CHIPS = [
  ["Testing Stations", ["station"]], ["Caves", ["cave"]], ["Spice", ["spice", "spice_active", "flour"]], ["Ore", ["ore"]],
  ["Sietches", ["sietch"]], ["Shipwrecks", ["wreck"]], ["Trainers", ["trainer"]], ["Enemy camps", ["enemy"]],
  ["Fortresses", ["fortress"]], ["Worms", ["worm", "breach"]], ["Storms", ["storm", "coriolis"]]
];
const DESTINATIONS = new Set(Object.entries(CATEGORIES).filter(([, c]) => c.landmark && !c.live).map(([k]) => k));
const NESTED = new Set(["ore", "npc", "poi", "enemy", "hazard", "trainer", "house", "vehicle"]);

export function createPanels(app) {
  const { store, view, cam } = app;
  const s = store.s;
  let chipSets = new Map();
  let origin = null; // { x, y } mirrored from view.origin for distance sorting

  const def = () => s.mapDef;
  function where(item, x, y) {
    if (def()?.grid) { const sec = item?.sector || sectorForWorldPoint(x, y); if (sec) return `sector ${sec}`; }
    const w = compassWord(def().bounds, x, y);
    return w ? `${w} ${def().label}` : `centre of ${def().label}`;
  }
  // A very short place for list rows: the sector on the Deep Desert, a compass point elsewhere.
  const SHORT = { "north-west": "NW", north: "N", "north-east": "NE", west: "W", east: "E", "south-west": "SW", south: "S", "south-east": "SE" };
  function whereShort(item, x, y) {
    if (def()?.grid) { const sec = item?.sector || sectorForWorldPoint(x, y); if (sec) return sec; }
    return SHORT[compassWord(def().bounds, x, y)] || "centre";
  }
  const refPoint = () => view.origin || { x: cam.cx, y: cam.cy };

  function iconEl(item, big) {
    const avail = new Set(Object.keys(s.config.icons || {}));
    const key = iconFor(item, avail);
    const el = h("span", { class: `ico${key ? "" : " dot"}`, "aria-hidden": "true" });
    if (key) el.style.backgroundImage = `url(/assets/${s.config.icons[key]})`;
    else el.style.setProperty("--dot", CATEGORIES[item.cat].color);
    if (big) el.classList.add("big");
    return el;
  }

  // ---- candidate list -------------------------------------------------------------
  function candidates() {
    const out = [];
    for (const item of s.items) out.push({ item, x: item.x, y: item.y });
    for (const o of s.live.values()) { const [x, y] = store.livePos(o, Date.now()); out.push({ item: o, x, y }); }
    return out;
  }

  function refreshChips() {
    const counts = new Map();
    for (const c of candidates()) counts.set(c.item.cat, (counts.get(c.item.cat) || 0) + 1);
    const box = $("chips");
    box.replaceChildren(...CHIPS.map(([label, cats]) => {
      const n = cats.reduce((a, c) => a + (counts.get(c) || 0), 0);
      const on = view.focus && cats.every((c) => view.focus.has(c)) && view.focus.size === cats.length;
      return h("button", { type: "button", class: "chip", "aria-pressed": on ? "true" : "false", disabled: n === 0 && !on, onclick: () => toggleFocus(cats) }, label, h("b", {}, n));
    }));
  }

  function toggleFocus(cats) {
    const same = view.focus && cats.length === view.focus.size && cats.every((c) => view.focus.has(c));
    view.focus = same ? null : new Set(cats);
    if (view.focus) for (const c of cats) view.layers.cats[c] = true; // finding something shows it
    app.invalidate();
    refreshChips(); refreshResults(); refreshLayers();
    $("clear-focus").hidden = !view.focus;
  }

  function refreshResults() {
    const ref = refPoint();
    const searching = Boolean(view.focus) || view.tokens.length > 0;
    let pool = candidates().filter(({ item }) => (view.focus ? view.focus.has(item.cat) : true) && (view.tokens.length ? matchesQuery(item, view.tokens) : true));
    if (!searching) pool = pool.filter(({ item }) => DESTINATIONS.has(item.cat) || item.cat === "spice_active" || item.cat === "worm");
    pool.forEach((c) => { c.d = Math.hypot(c.x - ref.x, c.y - ref.y); });
    pool.sort((a, b) => a.d - b.d);
    $("results-title").textContent = `${searching ? `${pool.length} found` : "Destinations"} · nearest to ${view.origin ? "your origin" : "the centre of your view"}`;
    const rows = pool.slice(0, 80).map((c) => h("li", {}, h("button", { type: "button", title: `${c.item.title}, ${c.item.kind}, ${where(c.item, c.x, c.y)}`, onclick: () => app.selectItem(c.item, { fly: true }) },
      iconEl(c.item),
      h("span", { class: "txt" }, h("span", { class: "t" }, c.item.title), h("span", { class: "s" }, `${c.item.kind} · ${whereShort(c.item, c.x, c.y)}`)),
      h("span", { class: "d" }, `${fmtDist(c.d)} ${bearing(c.x - ref.x, c.y - ref.y)}`))));
    if (pool.length > 80) rows.push(h("li", { class: "more" }, `+${pool.length - 80} more. Zoom in or narrow the search.`));
    if (!pool.length) rows.push(h("li", { class: "more" }, searching ? "Nothing matches. The server may not have recorded it yet." : "No destinations recorded for this map yet."));
    $("results").replaceChildren(...rows);
    updateFade();
  }

  // A soft fade at the foot of the list while more rows wait below, so no row is cut off without a hint.
  function updateFade() {
    const el = $("results");
    el.classList.toggle("more-below", el.scrollHeight - el.scrollTop - el.clientHeight > 6);
  }
  $("results").addEventListener("scroll", updateFade, { passive: true });
  if (typeof ResizeObserver === "function") new ResizeObserver(updateFade).observe($("results"));

  // ---- layers & saved sets ------------------------------------------------------------
  function refreshLayers() {
    const counts = new Map();
    const subs = new Map();
    for (const { item } of candidates()) {
      counts.set(item.cat, (counts.get(item.cat) || 0) + 1);
      if (item.sub) { const m = subs.get(item.cat) || subs.set(item.cat, new Map()).get(item.cat); m.set(item.sub, { title: item.title, n: (m.get(item.sub)?.n || 0) + 1 }); }
    }
    const L = view.layers;
    const body = [];
    for (const group of GROUP_ORDER) {
      const cats = Object.entries(CATEGORIES).filter(([, c]) => c.group === group);
      const shown = cats.filter(([k, c]) => counts.get(k) || c.live);
      if (!shown.length) continue;
      body.push(h("div", { class: "grp" }, group));
      for (const [k, c] of shown) {
        body.push(h("label", {}, h("input", { type: "checkbox", checked: L.cats[k] !== false, onchange: (e) => { L.cats[k] = e.target.checked; app.invalidate(); } }), c.label, h("span", { class: "n" }, counts.get(k) || 0)));
        const m = subs.get(k);
        if (NESTED.has(k) && m && m.size > 1 && m.size <= 24) {
          for (const [sk, v] of [...m].sort((a, b) => b[1].n - a[1].n)) {
            body.push(h("label", { class: "sub" }, h("input", { type: "checkbox", checked: L.subs[k]?.[sk] !== false, onchange: (e) => { (L.subs[k] ||= {})[sk] = e.target.checked; app.invalidate(); } }), v.title, h("span", { class: "n" }, v.n)));
          }
        }
      }
    }
    body.push(h("div", { class: "grp" }, "Overlays"));
    const opt = (key, text) => h("label", {}, h("input", { type: "checkbox", checked: L[key] !== false, onchange: (e) => { L[key] = e.target.checked; app.invalidate(); } }), text);
    if (def()?.grid) body.push(opt("grid", "Sector grid"));
    if (def()?.overlays?.iceShelf) body.push(opt("iceShelf", "Ice shelf"));
    body.push(opt("trails", "Trails"), opt("rings", "Seismic rings"), opt("labels", "Labels"));
    $("layers").replaceChildren(...body);
    refreshSets();
  }

  const SETS_KEY = "arrakisSurvey.sets";
  const loadSets = () => { try { return JSON.parse(localStorage.getItem(SETS_KEY)) || { list: [], def: null }; } catch { return { list: [], def: null }; } };
  const saveSets = (v) => { try { localStorage.setItem(SETS_KEY, JSON.stringify(v)); } catch { /* storage blocked */ } };
  function applySet(set) { view.layers.cats = { ...set.cats }; view.layers.subs = JSON.parse(JSON.stringify(set.subs || {})); app.invalidate(); refreshLayers(); }
  function refreshSets() {
    const data = loadSets();
    const name = h("input", { type: "text", placeholder: "Name this view…", maxlength: "30", "aria-label": "Name for saved filter set" });
    const save = h("button", { type: "button", class: "btn", onclick: () => {
      const n = name.value.trim().slice(0, 30); if (!n) return;
      data.list = data.list.filter((x) => x.name !== n).concat({ name: n, cats: { ...view.layers.cats }, subs: JSON.parse(JSON.stringify(view.layers.subs)) }).slice(-12);
      saveSets(data); refreshSets();
    } }, "Save");
    const chips = data.list.map((set) => h("span", {},
      h("button", { type: "button", class: "chip", onclick: () => applySet(set) }, set.name),
      h("button", { type: "button", class: "link", title: "Use at start", "aria-label": `Use ${set.name} at start`, onclick: () => { data.def = data.def === set.name ? null : set.name; saveSets(data); refreshSets(); } }, data.def === set.name ? "★" : "☆"),
      h("button", { type: "button", class: "link", "aria-label": `Delete ${set.name}`, onclick: () => { data.list = data.list.filter((x) => x.name !== set.name); if (data.def === set.name) data.def = null; saveSets(data); refreshSets(); } }, "×")));
    $("sets").replaceChildren(name, save, ...chips);
  }
  function applyDefaultSet() { const d = loadSets(); const set = d.list.find((x) => x.name === d.def); if (set) applySet(set); }

  // ---- dossier ---------------------------------------------------------------------------
  let dossierTimer = null;
  function nearby(item, x, y) {
    const R = 100000;
    const counts = new Map();
    const dest = [];
    for (const o of s.items) {
      if (o.uid === item.uid) continue;
      const d = Math.hypot(o.x - x, o.y - y);
      if (d <= R) counts.set(o.cat, (counts.get(o.cat) || 0) + 1);
      if (DESTINATIONS.has(o.cat) && o.cat !== item.cat) dest.push({ o, d });
      else if (o.cat === item.cat && DESTINATIONS.has(o.cat)) dest.push({ o, d });
    }
    dest.sort((a, b) => a.d - b.d);
    return { counts, dest: dest.slice(0, 4) };
  }

  function showDossier(item) {
    const box = $("dossier");
    let showWorld = false;
    clearInterval(dossierTimer);
    if (!item) { box.hidden = true; document.body.classList.remove("sheet-dossier"); return; }
    const render = () => {
      const w = view.selectedWorld || { x: item.x, y: item.y };
      const x = w.x; const y = w.y;
      const info = CATEGORIES[item.cat];
      const dd = [];
      dd.push(h("dt", {}, "Where"), h("dd", {}, where(item, x, y)));
      dd.push(h("dt", {}, "Metres"), h("dd", {}, `${Math.round(x / 100)}, ${Math.round(y / 100)}`));
      if (view.origin) { const dx = x - view.origin.x; const dy = y - view.origin.y; dd.push(h("dt", {}, "From origin"), h("dd", {}, `${fmtDist(Math.hypot(dx, dy))} ${bearing(dx, dy)}`)); }
      if (item.confidence) dd.push(h("dt", {}, "Position"), h("dd", {}, item.confidence));
      if (item.cat === "spice" || item.cat === "spice_active" || item.cat === "flour") {
        const left = s.nextCycleAt ? Date.parse(s.nextCycleAt) - Date.now() : null;
        dd.push(h("dt", {}, "Coriolis"), h("dd", {}, left && left > 0 ? `resets in ${clock(left)}` : "reset time unknown"));
      }
      if (item.cat === "field" || item.cat === "ship") {
        const left = item.e ? item.e - store.serverNow() : null;
        const phase = { pre: "Bubbling: about to erupt", bloom: "Erupted: harvestable", post: "Settled", falling: "Falling from the sky", landed: "Landed: loot is open", waiting: "Waiting for a traveller to come near" }[item.st] || item.st;
        dd.push(h("dt", {}, "State"), h("dd", {}, phase));
        if (item.st === "pre") dd.push(h("dt", {}, "Erupts in"), h("dd", {}, left !== null ? (left > 0 ? clock(left) : "any moment") : "soon"));
        if (item.st === "bloom" && left !== null && left > 0) dd.push(h("dt", {}, "Expires in"), h("dd", {}, clock(left)));
        if (item.cat === "field" && item.st === "bloom" && item.f >= 0) dd.push(h("dt", {}, "Yield left"), h("dd", {}, `${Math.round(item.f * 100)}%`));
      }
      if (item.cat === "breach") {
        dd.push(h("dt", {}, "State"), h("dd", {}, breachLabel(item.st)));
        if (item.e) dd.push(h("dt", {}, "Reported"), h("dd", {}, ago(store.serverNow() - item.e) === "now" ? "just now" : `${ago(store.serverNow() - item.e)} ago`));
      }
      const live = item.live;
      const nb = live ? null : nearby(item, x, y);
      const kids = [
        h("div", { class: "grab", "aria-hidden": "true" }, h("i")),
        h("header", {}, iconEl(item, true), h("div", {}, h("div", { class: "kind" }, info.label), h("h3", {}, item.title)), h("button", { type: "button", class: "close", "aria-label": "Close dossier", onclick: () => app.select(null) }, "×")),
        h("dl", {}, dd),
        // One main action, the rest quieter, and the raw world numbers behind a link: players think in sectors and metres.
        h("div", { class: "actions" },
          h("button", { type: "button", class: "btn primary", onclick: () => app.flyTo(x, y, item) }, "Fly to"),
          h("div", { class: "row" },
            live && item.cat !== "breach" && h("button", { type: "button", class: "btn", "aria-pressed": view.followUid === item.uid ? "true" : "false", onclick: () => { app.follow(view.followUid === item.uid ? null : item); render(); } }, view.followUid === item.uid ? "Following" : "Follow"),
            h("button", { type: "button", class: "btn", onclick: () => { app.setOrigin({ x, y }); render(); } }, "Set origin"),
            h("button", { type: "button", class: "btn", onclick: () => app.copyLink() }, "Copy link")),
          h("button", { type: "button", class: "link", "aria-expanded": showWorld ? "true" : "false", onclick: () => { showWorld = !showWorld; render(); } }, showWorld ? "Hide world coordinates" : "Show world coordinates"),
          showWorld && h("div", { class: "raw" }, h("span", {}, `World ${Math.round(x)}, ${Math.round(y)}`), h("button", { type: "button", class: "btn", onclick: () => app.copy(`${Math.round(x)}, ${Math.round(y)}`, "Coordinates copied") }, "Copy")))
      ];
      if (item.cat === "storm" || item.cat === "coriolis") kids.push(h("p", { class: "note" }, "Extent is approximate. The game does not report a storm's size."));
      if (item.cat === "worm") kids.push(h("p", { class: "note" }, "The ring is a visual aid for where the ground carries its passing, not a game-reported danger radius."));
      if (item.cat === "breach") kids.push(h("p", { class: "note" }, "Drawn at the exact point the game reported, as it happened. A breach is shown for about a minute and a half."));
      if (nb) {
        const parts = [...nb.counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([c, n]) => `${n} ${CATEGORIES[c].short.toLowerCase()}`);
        kids.push(h("h4", {}, "Within 1 km"), h("p", { class: "note" }, parts.length ? parts.join(" · ") : "Nothing recorded nearby."));
        if (nb.dest.length) kids.push(h("h4", {}, "Nearest destinations"), h("ul", {}, nb.dest.map(({ o, d }) => h("li", {}, h("button", { type: "button", onclick: () => app.selectItem(o, { fly: true }) }, h("span", {}, o.title), h("span", { class: "muted" }, `${fmtDist(d)} ${bearing(o.x - x, o.y - y)}`))))));
      }
      box.replaceChildren(...kids);
    };
    render();
    box.hidden = false;
    document.body.classList.add("sheet-dossier");
    if (item.live) dossierTimer = setInterval(render, 700);
  }

  // ---- chronicle ---------------------------------------------------------------------------
  function refreshChronicle(fresh) {
    const list = $("chron-list");
    const rows = s.chronicle.slice(0, 40).map((e, i) => h("li", { class: fresh && i === 0 ? "fresh" : "" },
      h("button", { type: "button", onclick: () => { if (e.x || e.y) app.flyTo(e.x, e.y, null, { zoomBoost: 4 }); } }, h("time", {}, ago(Date.now() - e.t)), h("span", {}, e.text))));
    list.replaceChildren(...rows);
    $("chron-empty").hidden = rows.length > 0;
    const top = s.chronicle[0];
    $("chron-latest").textContent = top ? `${ago(Date.now() - top.t)} · ${top.text}` : "Quiet since the table was lit";
  }

  // ---- prescience dock -----------------------------------------------------------------------
  const scrub = $("scrub");
  let playing = null;
  function setLive() {
    store.setScrub(null); scrub.value = "1000"; stopPlay();
    $("live-btn").classList.add("on"); $("scrub-now").textContent = "now"; app.invalidate();
  }
  function stopPlay() { if (playing) { cancelAnimationFrame(playing); playing = null; document.body.classList.remove("replaying"); $("play-btn").textContent = "▶"; } }
  function scrubTo(v) {
    const span = store.span();
    if (!span || v >= 995) return setLive();
    const t = span.to - ((1000 - v) / 1000) * (span.to - span.from);
    store.setScrub(t);
    $("live-btn").classList.remove("on");
    $("scrub-now").textContent = `${ago(Date.now() - t)} ago · ${new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
    app.invalidate();
  }
  scrub.addEventListener("input", () => { stopPlay(); scrubTo(Number(scrub.value)); });
  $("live-btn").addEventListener("click", setLive);
  $("play-btn").addEventListener("click", () => {
    if (playing) return stopPlay();
    const span = store.span();
    if (!span || span.to - span.from < 10000) return app.toast("Not enough history yet. The table has only just been lit.");
    let t = s.scrub ?? span.from;
    let last = performance.now();
    document.body.classList.add("replaying"); $("play-btn").textContent = "❚❚"; $("live-btn").classList.remove("on");
    const tick = (now) => {
      t += (now - last) * 30; last = now;
      const sp = store.span();
      if (!sp || t >= sp.to) return setLive();
      scrub.value = String(1000 - ((sp.to - t) / (sp.to - sp.from)) * 1000);
      store.setScrub(t);
      $("scrub-now").textContent = `replay · ${new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
      app.invalidate();
      playing = requestAnimationFrame(tick);
    };
    playing = requestAnimationFrame(tick);
  });
  function refreshDock() {
    const span = store.span();
    $("scrub-from").textContent = span ? `−${Math.max(1, Math.round((Date.now() - span.from) / 60000))} min` : "no history yet";
    // A tick on the timeline for each breach in the recording, where the scrubber would take you to see it.
    if (span && span.to > span.from) {
      const ticks = store.breachMarks().filter((m) => m.t >= span.from && m.t <= span.to).slice(-60);
      $("scrub-marks").replaceChildren(...ticks.map((m) => { const el = h("i", {}); el.style.left = `${(((m.t - span.from) / (span.to - span.from)) * 100).toFixed(2)}%`; return el; }));
    } else $("scrub-marks").replaceChildren();
    const left = s.nextCycleAt ? Date.parse(s.nextCycleAt) - Date.now() : null;
    const f = $("future");
    f.replaceChildren(...(left && left > 0 ? ["Coriolis ", h("b", {}, clock(left))] : []));
  }

  function refreshStatus() {
    const st = s.status;
    const el = $("status");
    el.classList.toggle("live", Boolean(st.connected));
    el.textContent = st.connected ? `Live · ${st.objects}` : st.reason === "connecting" || st.reason === "reconnecting" ? "Connecting…" : "Live feed paused · known places only";
    el.title = st.connected ? "Positions are read from the running game servers." : "Fixed places are still shown from the last record.";
  }

  function refreshAll() { refreshChips(); refreshResults(); refreshLayers(); refreshChronicle(false); refreshDock(); refreshStatus(); }

  return { updateFade, refreshAll, refreshChips, refreshResults, refreshLayers, refreshChronicle, refreshDock, refreshStatus, showDossier, applyDefaultSet, setLive, toggleFocus, clearFocus() { view.focus = null; $("clear-focus").hidden = true; refreshChips(); refreshResults(); app.invalidate(); } };
}
