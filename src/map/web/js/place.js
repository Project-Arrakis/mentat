// place.js -- where things are, in words. Pure functions, no DOM: the server
// (Chronicle text) and the browser (cards, grid) share this one file.

// The Deep Desert's 9x9 lettered sector grid, measured in game (Console
// liveMapSectorGrid.ts). I is at the top, A at the bottom; world +Y is down.
const X0 = -1268450;
const Y_TOP = 1163467;
const CELL_X = 269650;
const CELL_Y = 269217;
export const SECTOR_GRID = Object.freeze({ x0: X0, yTop: Y_TOP, cellX: CELL_X, cellY: CELL_Y, divisions: 9 });

export function sectorForWorldPoint(x, y) {
  const column = Math.floor((x - X0) / CELL_X);
  const row = Math.floor((Y_TOP - y) / CELL_Y);
  if (!(column >= 0 && column < 9 && row >= 0 && row < 9)) return null;
  return `${String.fromCharCode(65 + row)}${column + 1}`;
}

const DIRECTIONS = [
  ["north-west", "north", "north-east"],
  ["west", "", "east"],
  ["south-west", "south", "south-east"]
];

// "the north-east of Hagga Basin". World +Y is south on the picture.
export function compassWord(map, x, y) {
  const u = (x - map.minX) / (map.maxX - map.minX);
  const v = (y - map.minY) / (map.maxY - map.minY);
  const col = Math.min(2, Math.max(0, Math.floor(u * 3)));
  const row = Math.min(2, Math.max(0, Math.floor(v * 3)));
  return DIRECTIONS[row][col];
}

// A phrase that fits after a verb: "in sector F6", "in the north of Polar Sink".
export function placePhrase(map, x, y) {
  if (!map || !Number.isFinite(x) || !Number.isFinite(y)) return "somewhere on Arrakis";
  if (map.grid) {
    const sector = sectorForWorldPoint(x, y);
    if (sector) return `in sector ${sector}`;
  }
  const word = compassWord(map, x, y);
  return word ? `in the ${word} of ${map.label}` : `at the heart of ${map.label}`;
}

export function metres(uu) {
  return uu / 100;
}
