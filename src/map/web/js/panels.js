// panels.js -- the DOM around the table: Atlas, Dossier, Chronicle, Prescience.
// Everything from the server is placed with textContent, never as markup.

import { CATEGORIES, iconFor, iconForKind } from "./names.js";
import { DEFAULT_OFF } from "./kinds.js";
import { allKinds, buildTree, hideAll, loadRemembered, loadSets, openingState, rankResults, saveRemembered, saveSets, shownText, shownTitle, showAll, stateOfSet, switchState, toggleKeys, turnOn, withSet, withoutSet } from "./filters.js";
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

const DESTINATIONS = new Set(Object.entries(CATEGORIES).filter(([, c]) => c.landmark && !c.live).map(([k]) => k));
const RESULT_CAP = 40;
const DEFAULT_OPEN = ["live", "creatures", "weather", "spice"];

export function createPanels(app) {
  const { store, view, cam } = app;
  const s = store.s;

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

  const storage = (() => { try { return window.localStorage; } catch { return null; } })();
  const mapKey = () => s.mapKey;
  const avail = () => new Set(Object.keys(s.config?.icons || {}));
  let tree = buildTree({});
  let treeSig = "";
  let pickedSet = "";

  // What changed in the filters: draw again, remember it for this map, and put it in the page link.
  function changed({ rebuild = true } = {}) {
    saveRemembered(storage, mapKey(), { off: view.off, opts: view.layers }, view.open);
    app.filtersChanged();
    if (rebuild) { refreshLayers(true); refreshResults(); }
  }
  function setState(state) {
    view.off = new Set(state.off);
    Object.assign(view.layers, state.opts);
    view.hoverKind = null;
    changed();
    refreshSets();
  }

  // The state a map opens with: the page link (first load only), its default saved filter, what this browser remembered, else the default view.
  function openMap(key, link) {
    const opening = openingState({ link, sets: loadSets(storage, key), remembered: loadRemembered(storage, key) });
    view.off = new Set(opening.state.off);
    Object.assign(view.layers, opening.state.opts);
    const remembered = loadRemembered(storage, key);
    view.open = new Set(remembered?.open || DEFAULT_OPEN);
    view.hoverKind = null;
    pickedSet = "";
    treeSig = "";
    syncFolds();
    if (opening.from === "link") saveRemembered(storage, key, { off: view.off, opts: view.layers }, view.open);
  }

  // ---- search results -----------------------------------------------------------------
  const GO = "data-go";
  function refreshResults() {
    const ref = refPoint();
    const searching = view.tokens.length > 0;
    const list = $("results");
    $("search-note").hidden = !searching;
    list.hidden = !searching;
    if (!searching) { list.replaceChildren(); updateFade(); return; }
    const r = rankResults({ cands: candidates(), ref, tokens: view.tokens, off: view.off, cap: RESULT_CAP });
    $("search-note-text").textContent = r.total ? `The map shows the ${r.total} match${r.total === 1 ? "" : "es"} only` : "The map shows matches only";
    const rows = [];
    if (r.total && r.offCount) rows.push(h("li", { class: "more" }, r.offCount === r.total ? `All ${r.offCount} are off` : `${r.offCount} of ${r.total} are off`));
    for (const c of r.rows) {
      const item = c.item;
      const go = () => {
        if (!c.on) { view.off = turnOn(view.off, item.kk); changed(); }
        app.selectItem(item, { fly: true });
      };
      rows.push(h("li", { class: c.on ? "" : "off" }, h("button", { type: "button", [GO]: "1", title: c.on ? `${item.title}, ${item.kind}, ${where(item, c.x, c.y)}` : "Click to switch its kind on and go there", onclick: go },
        iconEl(item),
        h("span", { class: "txt" }, h("span", { class: "t" }, `${item.title}${c.on ? "" : " (off)"}`), h("span", { class: "s" }, `${item.kind} · ${whereShort(item, c.x, c.y)}`)),
        h("span", { class: "d" }, `${fmtDist(c.d)} ${bearing(c.x - ref.x, c.y - ref.y)}`))));
    }
    if (r.more) rows.push(h("li", { class: "more" }, `+${r.more} more. Narrow the search.`));
    if (!r.total) rows.push(h("li", { class: "more" }, "Nothing matches. The server may not have recorded it yet."));
    list.replaceChildren(...rows);
    updateFade();
  }

  // A soft fade at the foot of the list while more rows wait below, so no row is cut off without a hint.
  function updateFade() {
    const el = $("results");
    el.classList.toggle("more-below", el.scrollHeight - el.scrollTop - el.clientHeight > 6);
  }
  $("results").addEventListener("scroll", updateFade, { passive: true });
  if (typeof ResizeObserver === "function") new ResizeObserver(updateFade).observe($("results"));

  // ---- the filter tree --------------------------------------------------------------------
  function kindIcon(kk, sample, color) {
    const key = iconForKind(kk, sample, avail());
    const el = h("span", { class: `ico${key ? "" : " dot"}`, "aria-hidden": "true" });
    if (key) el.style.backgroundImage = `url(/assets/${s.config.icons[key]})`;
    else el.style.setProperty("--dot", color || "#9aa4b2");
    return el;
  }

  function toggleFold(key) {
    if (view.open.has(key)) view.open.delete(key); else view.open.add(key);
    changed({ rebuild: false });
    refreshLayers(true);
  }
  const chev = (key, label) => h("button", { type: "button", class: "chev-btn", "aria-expanded": view.open.has(key) ? "true" : "false", "aria-label": `${view.open.has(key) ? "Collapse" : "Expand"} ${label}`, onclick: () => toggleFold(key) }, h("i", { "aria-hidden": "true" }));

  // One switch for a set of kinds. Half on when some are off; a click on a half-on switch turns them all on.
  function groupSwitch(keys, label) {
    const st = switchState(keys, view.off);
    const cb = h("input", { type: "checkbox", class: "tsw", "aria-label": label, checked: st !== "off" });
    cb.indeterminate = st === "mixed";
    cb.addEventListener("change", () => { view.off = toggleKeys(keys, view.off); changed(); });
    return cb;
  }

  function kindRow(row, { emptyWords, color, live }) {
    const cb = h("input", { type: "checkbox", class: "tsw", checked: !view.off.has(row.key), onchange: (e) => { if (e.target.checked) view.off.delete(row.key); else view.off.add(row.key); changed(); } });
    const empty = row.n === 0;
    const count = live ? String(row.n) : shownText(row.v, row.n, emptyWords);
    const title = live ? (row.n ? shownTitle(row.v, row.n) : "None reported right now") : shownTitle(row.v, row.n, emptyWords);
    const label = h("label", { class: `sub${empty ? " empty" : ""}`, title: row.title || title },
      kindIcon(row.key, row.sample, color),
      h("span", { class: "name" }, row.label),
      h("span", { class: "n", title }, count),
      cb);
    label.addEventListener("pointerenter", () => { if (view.layers.hover) { view.hoverKind = row.key; app.invalidate(); } });
    label.addEventListener("pointerleave", () => { if (view.hoverKind) { view.hoverKind = null; app.invalidate(); } });
    return label;
  }

  function prefRow(key, text, title) {
    return h("label", { class: "sub pref", title }, h("span", { class: "name" }, text), h("input", { type: "checkbox", class: "tsw", checked: view.layers[key] !== false, onchange: (e) => { view.layers[key] = e.target.checked; changed({ rebuild: false }); } }));
  }

  function refreshLayers(force = false) {
    tree = buildTree({ items: s.items, live: [...s.live.values()], off: view.off });
    const sig = JSON.stringify([tree.groups.map((g) => [g.key, g.n, g.v, g.rows.map((r) => [r.key, r.n, r.v])]), tree.live.map((l) => l.rows.map((r) => [r.n, r.v])), [...view.off].sort(), [...view.open].sort(), view.layers.stormArea, Object.keys(s.config?.icons || {}).length]);
    if (!force && sig === treeSig) { refreshFcount(); return; }
    treeSig = sig;
    const host = $("layers");
    // Keep the scroll place and the focused control across the rebuild.
    const body = [];

    // Live layers: Creatures and Weather, with a live count per row.
    const liveKeys = tree.live.flatMap((l) => l.rows.map((r) => r.key));
    const liveOpen = view.open.has("live");
    const liveGrp = h("div", { class: "grp" }, h("div", { class: "head" }, chev("live", "Live layers"), h("span", { class: "name" }, "Live layers"), h("span", { class: "livedot", "aria-hidden": "true" }), groupSwitch(liveKeys, "Live layers")));
    if (liveOpen) {
      const items = h("div", { class: "items" });
      for (const layer of tree.live) {
        const keys = layer.rows.map((r) => r.key);
        const open = view.open.has(layer.key);
        const sub = h("div", { class: "lgroup" }, h("div", { class: "head sub-head" }, chev(layer.key, layer.label), h("span", { class: "name" }, layer.label), groupSwitch(keys, layer.label)));
        if (open) {
          const rows = h("div", { class: "items" }, layer.rows.map((r) => kindRow(r, { live: true })));
          if (layer.key === "weather") rows.append(prefRow("stormArea", "Show storm area", "Draws the area a storm covers, flat, from the storm radius the server publishes. The game does not report a storm's real shape."));
          sub.append(rows);
        }
        items.append(sub);
      }
      liveGrp.append(items);
    }
    body.push(liveGrp);

    // The category tree.
    for (const g of tree.groups) {
      const keys = g.rows.map((r) => r.key);
      const open = view.open.has(g.key);
      const count = shownText(g.v, g.n, g.key === "resource" ? "none yet" : "none");
      const head = h("div", { class: "head" }, g.rows.length > 1 ? chev(g.key, g.label) : h("span", { class: "chev-none" }), h("span", { class: "dot", style: null }), h("span", { class: "name", title: g.label }, g.label), h("span", { class: "n", title: shownTitle(g.v, g.n, g.emptyWords) }, count), groupSwitch(keys, g.label));
      head.querySelector(".dot").style.setProperty("--dot", g.color);
      const grp = h("div", { class: "grp" }, head);
      if (open && g.rows.length > 1) grp.append(h("div", { class: "items" }, g.rows.map((r) => kindRow(r, { emptyWords: g.emptyWords, color: g.color }))));
      body.push(grp);
    }
    const scroller = host.closest("#filters");
    const top = scroller ? scroller.scrollTop : 0;
    host.replaceChildren(...body);
    if (scroller) scroller.scrollTop = top;
    refreshDisplay();
    refreshFcount();
  }

  function refreshFcount() {
    const keys = allKinds(tree);
    const n = keys.filter((k) => view.off.has(k)).length;
    const isDefault = keys.filter((k) => view.off.has(k)).length === DEFAULT_OFF.length && DEFAULT_OFF.every((k) => view.off.has(k));
    $("fcount").textContent = isDefault ? "Default view" : n ? `${n} off` : "All on";
    $("fcount").title = isDefault ? "Idle spice fields are off to start with; the live and active ones are on" : "Press Show all to see every kind";
  }

  // ---- Map display ------------------------------------------------------------------------
  function refreshDisplay() {
    const rows = [];
    const opt = (key, text, title) => h("label", { title }, h("span", { class: "name" }, text), h("input", { type: "checkbox", class: "tsw", checked: view.layers[key] !== false, onchange: (e) => { view.layers[key] = e.target.checked; changed({ rebuild: false }); } }));
    rows.push(opt("picture", "Terrain picture", "The map's picture. Off draws the places on a plain chart."));
    if (def()?.grid) rows.push(opt("grid", "Sector grid", "The lettered sector grid of the Deep Desert."));
    if (def()?.overlays?.iceShelf) rows.push(opt("iceShelf", "Ice shelf", "The ice shelf picture over the polar map."));
    rows.push(opt("trails", "Trails", "The paths worms and storms have taken."), opt("rings", "Seismic rings", "The rings around a worm."), opt("labels", "Labels", "Names beside the markers."));
    rows.push(h("label", { title: "Pointing at a row in the list rings its markers on the map and dims the rest.", class: "pref" }, h("span", { class: "name" }, "Highlight on hover"), h("input", { type: "checkbox", class: "tsw", checked: Boolean(view.layers.hover), onchange: (e) => { view.layers.hover = e.target.checked; if (!e.target.checked) view.hoverKind = null; changed({ rebuild: false }); app.invalidate(); } })));
    rows.push(h("label", { class: "disabled", title: "Needs the resource feed (not published yet)" }, h("span", { class: "name" }, "Resource density", h("span", { class: "sub-note" }, "arrives with the resource feed")), h("input", { type: "checkbox", class: "tsw", disabled: true, "aria-label": "Resource density (not available yet)" })));
    $("display").replaceChildren(...rows);
  }

  // ---- Saved filters ---------------------------------------------------------------------------
  function refreshSets() {
    const data = loadSets(storage, mapKey());
    const pick = h("select", { "aria-label": "Saved filters", onchange: (e) => { pickedSet = e.target.value; const set = data.list.find((x) => x.name === pickedSet); if (set) setState(stateOfSet(set)); else refreshSets(); } },
      h("option", { value: "" }, data.list.length ? "Saved filters" : "No saved filters yet"),
      ...data.list.map((x) => h("option", { value: x.name, selected: x.name === pickedSet }, x.name + (data.def === x.name ? " (default)" : ""))));
    const name = h("input", { type: "text", placeholder: "Name this filter", maxlength: "30", "aria-label": "Name for the filter", autocomplete: "off", spellcheck: "false" });
    const nameRow = h("div", { class: "namerow", hidden: true }, name,
      h("button", { type: "button", class: "btn", onclick: () => { const n = name.value.trim().slice(0, 30); if (!n) return; saveSets(storage, mapKey(), withSet(data, n, { off: view.off, opts: view.layers })); pickedSet = n; refreshSets(); } }, "Save"),
      h("button", { type: "button", class: "btn", onclick: () => { nameRow.hidden = true; } }, "Cancel"));
    const saveBtn = h("button", { type: "button", class: "btn", onclick: () => { nameRow.hidden = false; name.focus(); } }, "Save as…");
    const del = h("button", { type: "button", class: "btn", disabled: !pickedSet, title: pickedSet ? `Delete ${pickedSet}` : "Pick a saved filter first", onclick: () => { saveSets(storage, mapKey(), withoutSet(data, pickedSet)); pickedSet = ""; refreshSets(); } }, "Delete");
    const def = h("input", { type: "checkbox", class: "tsw", disabled: !pickedSet, checked: Boolean(pickedSet) && data.def === pickedSet, "aria-label": "Default for this map", onchange: (e) => { saveSets(storage, mapKey(), { list: data.list, def: e.target.checked ? pickedSet : null }); refreshSets(); } });
    $("sets").replaceChildren(h("div", { class: "setsrow" }, pick, saveBtn, del), nameRow,
      h("label", { class: "setsdef", title: pickedSet ? "This map opens with the picked filter" : "Pick a saved filter first" }, h("span", { class: "name" }, "Default for this map"), def),
      h("p", { class: "note" }, "Kept in this browser, for this map only."));
  }

  $("show-all").addEventListener("click", () => { view.off = showAll(view.off, tree); changed(); });
  $("hide-all").addEventListener("click", () => { view.off = hideAll(view.off, tree); changed(); });
  let syncing = false;
  function syncFolds() {
    syncing = true;
    for (const f of document.querySelectorAll("#filters details.fold")) f.open = view.open.has(f.dataset.fold);
    syncing = false;
  }
  for (const f of document.querySelectorAll("#filters details.fold")) {
    f.addEventListener("toggle", () => { if (syncing) return; if (f.open) view.open.add(f.dataset.fold); else view.open.delete(f.dataset.fold); changed({ rebuild: false }); });
  }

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


  function refreshAll() { refreshResults(); refreshLayers(); refreshChronicle(false); refreshDock(); refreshStatus(); }

  return { updateFade, refreshAll, refreshResults, refreshLayers, refreshChronicle, refreshDock, refreshStatus, showDossier, setLive, openMap, resultButtons: () => [...document.querySelectorAll(`#results button[${GO}]`)] };
}
