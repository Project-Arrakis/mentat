import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createCamera } from "../src/map/web/js/camera.js";
import { SKINS } from "../src/map/web/js/render.js";

const web = (name) => readFileSync(new URL(`../src/map/web/${name}`, import.meta.url), "utf8");
const SQUARE = { minX: 0, maxX: 1000, minY: 0, maxY: 1000 };

function luminance(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("camera: a square map fits inside the free area and is centred in it", () => {
  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(1440, 900, { l: 364, t: 64, r: 12, b: 74 });
  const [x0, y0] = cam.toScreen(0, 0);
  const [x1, y1] = cam.toScreen(1000, 1000);
  assert.ok(x0 >= 364 && x1 <= 1440 - 12, `map spans ${x0}..${x1} horizontally`);
  assert.ok(y0 >= 64 && y1 <= 900 - 74, `map spans ${y0}..${y1} vertically`);
  assert.ok(Math.abs((x0 + x1) / 2 - (364 + (1440 - 364 - 12) / 2)) < 1, "centred across the free width");
  assert.ok(Math.abs((y0 + y1) / 2 - (64 + (900 - 64 - 74) / 2)) < 1, "centred down the free height");
});

test("camera: on a phone the map fills the width", () => {
  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(390, 844, { l: 6, t: 106, r: 6, b: 114 });
  const [x0] = cam.toScreen(0, 0);
  const [x1] = cam.toScreen(1000, 1000);
  assert.ok(x1 - x0 >= (390 - 12) * 0.95, `map is ${x1 - x0}px wide`);
  assert.ok(x0 >= 6 && x1 <= 384);
});

test("camera: a resize refits an untouched view, but never one the visitor moved", () => {
  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(1440, 900, { l: 364, t: 64, r: 12, b: 74 });
  cam.resize(1920, 1080, { l: 364, t: 64, r: 12, b: 74 });
  const [x0] = cam.toScreen(0, 0);
  const [x1, y1] = cam.toScreen(1000, 1000);
  assert.ok(x1 - x0 > 800, "refitted to the larger window");
  assert.ok(y1 <= 1080 - 74);
  cam.panBy(40, 0);
  const cx = cam.cx;
  cam.resize(1440, 900, { l: 364, t: 64, r: 12, b: 74 });
  assert.equal(cam.cx, cx, "a moved view keeps its place");
});

test("camera: an untouched view refits above an open sheet, and a moved view does not jump", () => {
  const fitted = createCamera();
  fitted.setBounds(SQUARE);
  fitted.resize(390, 844, { l: 6, t: 106, r: 6, b: 114 });
  fitted.setSheet(300);
  const [, y1] = fitted.toScreen(1000, 1000);
  assert.ok(y1 <= 844 - 114 - 300 + 1, `the whole map sits above the sheet (bottom edge ${y1})`);
  fitted.setSheet(0);
  const [x0, , x1] = [...fitted.toScreen(0, 0), ...fitted.toScreen(1000, 1000)];
  assert.ok(x1 - x0 >= 360, "closing the sheet fits the map to the width again");

  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(390, 844, { l: 6, t: 106, r: 6, b: 114 });
  cam.zoomAt(2, 195, 400);
  const before = cam.toScreen(500, 500);
  const oy = cam.oy;
  cam.setSheet(300);
  const after = cam.toScreen(500, 500);
  assert.ok(Math.abs(before[0] - after[0]) < 0.001 && Math.abs(before[1] - after[1]) < 0.001, "map did not jump");
  assert.ok(cam.oy < oy, "the centre rose above the sheet");
  cam.setSheet(0);
  assert.ok(Math.abs(cam.oy - oy) < 0.001);
});

test("camera: screen and world round-trip", () => {
  const cam = createCamera();
  cam.setBounds(SQUARE);
  cam.resize(1000, 700, { l: 300, t: 50, r: 10, b: 60 });
  cam.zoomAt(2, 600, 300);
  const [sx, sy] = cam.toScreen(321, 654);
  const [wx, wy] = cam.toWorld(sx, sy);
  assert.ok(Math.abs(wx - 321) < 1e-6 && Math.abs(wy - 654) < 1e-6);
});

test("skins: sector label chips meet 4.5:1 contrast in both instruments", () => {
  for (const [name, S] of Object.entries(SKINS)) {
    const ratio = contrast(S.chipInk, S.chipBg);
    assert.ok(ratio >= 4.5, `${name}: chip ink on chip background is ${ratio.toFixed(2)}:1`);
  }
});

test("page: nothing is set below 12px, in the stylesheet or on the canvas", () => {
  const css = web("map.css");
  for (const m of css.matchAll(/font-size:\s*([\d.]+)px/g)) assert.ok(Number(m[1]) >= 12, `map.css has font-size ${m[1]}px`);
  for (const file of ["render.js", "main.js"]) {
    for (const line of web(`js/${file}`).split("\n").filter((l) => l.includes("font"))) {
      for (const m of line.matchAll(/(\d+(?:\.\d+)?)px/g)) assert.ok(Number(m[1]) >= 12, `${file}: ${line.trim()}`);
    }
  }
});

test("page: the strict CSP still holds (no inline script, no style attribute, no external resource)", () => {
  const html = web("index.html");
  assert.ok(!/<script(?![^>]*\ssrc=)/i.test(html), "inline script");
  assert.ok(!/\sstyle\s*=/i.test(html), "style attribute");
  assert.ok(!/(?:src|href)\s*=\s*"https?:/i.test(html), "external resource");
  for (const file of ["main.js", "panels.js", "render.js", "camera.js"]) {
    const src = web(`js/${file}`);
    assert.ok(!/setAttribute\(\s*["']style["']/.test(src), `${file} sets a style attribute`);
    assert.ok(!/cssText/.test(src), `${file} writes cssText`);
  }
});

test("page: every id the scripts look up exists in the page", () => {
  const html = web("index.html");
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const file of ["main.js", "panels.js"]) {
    for (const m of web(`js/${file}`).matchAll(/\$\("([^"]+)"\)/g)) {
      const id = m[1];
      // ids built by the scripts themselves
      if (id === "wind" || id.startsWith("tab-")) continue;
      assert.ok(ids.has(id), `${file} uses #${id}, which index.html does not have`);
    }
  }
});

test("page: the phone has a peek sheet with a handle, a close button and 44px targets", () => {
  const html = web("index.html");
  const css = web("map.css");
  assert.match(html, /id="atlas-handle"/);
  assert.match(html, /data-close="atlas"/);
  assert.match(html, /data-close="chron"/);
  assert.match(css, /--tap: 44px/);
  assert.match(css, /\.atlas \{ height: 36vh/);
});
