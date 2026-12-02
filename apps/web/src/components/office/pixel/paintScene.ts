// Static scenery: the night floor.
//
// Painted once into an offscreen canvas by the floor component (see
// `buildStaticLayer`) and blitted every frame, because 2 800 fillRect calls per
// frame on a phone is a waste of battery for a picture that does not change.
//
// The office reads as a top-floor room at night, drawn from above the way the 3D
// diorama is drawn in perspective: a city panorama runs along the whole north
// wall, the rooms are split by slim dark-framed glass instead of masonry, the
// floor is warm wood under rugs, and the only light is what the building itself
// makes — window spill, desk monitors, standing lamps.
import {
  BUILDING,
  ENTRANCE,
  FURNITURE,
  MAP_COLS,
  MAP_ROWS,
  MAP_W,
  MAP_H,
  ROOMS,
  TILE,
  isEntranceAt,
  isWallAt,
  tilesOf,
  type FurnitureDef,
  type ZoneDef,
  type ZoneId,
  zoneAt,
} from './officeMap.js';

// ─── palette ──────────────────────────────────────────────────────────────

const VOID = '#070a10';
const VOID_GRID = '#0d131c';

/** Exterior wall: dark composite panel, not the cream plaster of a day office. */
const EXT_FACE = '#242c39';
const EXT_FACE_LIGHT = '#38424f';
const EXT_FACE_DARK = '#151b25';

/** Partition and window frames: dark anodised aluminium. */
const FRAME = '#1b212a';
const FRAME_MID = '#2b3440';
const FRAME_LIGHT = '#4a5563';

interface WoodTone {
  base: string;
  light: string;
  seam: string;
  grain: string;
}

/** Warm oak, tinted per room so the floor still says which room you are in. */
const WOOD: Record<'corridor' | 'ceo' | 'meeting' | 'dev' | 'archive', WoodTone> = {
  corridor: { base: '#7a5e45', light: '#83674c', seam: 'rgba(30,19,11,0.18)', grain: 'rgba(255,228,186,0.05)' },
  ceo: { base: '#6a5038', light: '#72573d', seam: 'rgba(24,15,8,0.20)', grain: 'rgba(255,222,178,0.05)' },
  meeting: { base: '#7e5f44', light: '#88684b', seam: 'rgba(30,18,10,0.18)', grain: 'rgba(255,224,182,0.055)' },
  dev: { base: '#70543a', light: '#795c40', seam: 'rgba(27,17,9,0.19)', grain: 'rgba(255,216,174,0.05)' },
  archive: { base: '#755a3f', light: '#7e6245', seam: 'rgba(28,17,10,0.18)', grain: 'rgba(255,218,180,0.05)' },
};

function box(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string): void {
  if (w <= 0 || h <= 0) return;
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
}

/** Deterministic 0..1 noise, so the skyline and the plank seams never move. */
function noise(a: number, salt = 0): number {
  let h = Math.imul(a + salt * 7919, 374761393) ^ 0x5bf03635;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function isPantry(x: number, y: number): boolean {
  return x >= 32 && x <= 39 && y >= 26 && y <= 41;
}

// ─── floors ───────────────────────────────────────────────────────────────

const PLANK_H = 8;
/** Vertical plank joints repeat every this many pixels, staggered per plank row. */
const PLANK_PERIOD = 64;

function woodTile(ctx: CanvasRenderingContext2D, x: number, y: number, tone: WoodTone): void {
  const px = x * TILE;
  const py = y * TILE;
  const rows = TILE / PLANK_H;
  for (let row = 0; row < rows; row += 1) {
    const plankRow = y * rows + row;
    const plankY = py + row * PLANK_H;
    // Boards run long and vary in tone, so the floor never tiles visibly.
    const warm = noise(plankRow * 3 + x * 7, 21) > 0.45;
    box(ctx, px, plankY, TILE, PLANK_H, warm ? tone.base : tone.light);
    box(ctx, px, plankY + 2, TILE, 1, tone.grain);
    box(ctx, px, plankY + 5, TILE, 1, 'rgba(0,0,0,0.04)');
    box(ctx, px, plankY + PLANK_H - 1, TILE, 1, tone.seam);
    // Ends of the boards, staggered so the floor never lines up into a grid.
    const offset = Math.floor(noise(plankRow, 11) * PLANK_PERIOD);
    const first = Math.ceil((px - offset) / PLANK_PERIOD) * PLANK_PERIOD + offset;
    for (let seam = first; seam < px + TILE; seam += PLANK_PERIOD) {
      box(ctx, seam, plankY, 1, PLANK_H - 1, tone.seam);
    }
  }
}

function floorTile(ctx: CanvasRenderingContext2D, x: number, y: number, zone: ZoneId): void {
  const px = x * TILE;
  const py = y * TILE;
  if (isPantry(x, y)) {
    // The pantry keeps its cool porcelain, but at night it is much darker.
    box(ctx, px, py, TILE, TILE, (x + y) % 2 === 0 ? '#333c47' : '#2e3641');
    box(ctx, px, py + TILE - 1, TILE, 1, 'rgba(0,0,0,0.28)');
    box(ctx, px + TILE - 1, py, 1, TILE, 'rgba(0,0,0,0.20)');
    return;
  }
  woodTile(ctx, x, y, WOOD[zone === 'corridor' ? 'corridor' : zone]);
}

// ─── walls ────────────────────────────────────────────────────────────────

type WallKind = 'panorama' | 'exterior' | 'partition-h' | 'partition-v' | 'post';

/**
 * What kind of wall a tile is.
 *
 * The building's own perimeter is the façade: the north face is the panorama
 * window, the other three sides are dark panel. Everything inside is a glass
 * partition, whose run direction comes from its neighbours.
 */
function wallKindAt(x: number, y: number): WallKind {
  const perimeter = x === BUILDING.x
    || y === BUILDING.y
    || x === BUILDING.x + BUILDING.w - 1
    || y === BUILDING.y + BUILDING.h - 1;
  if (perimeter) return y === BUILDING.y ? 'panorama' : 'exterior';
  const alongX = isWallAt(x - 1, y) || isWallAt(x + 1, y);
  const alongY = isWallAt(x, y - 1) || isWallAt(x, y + 1);
  if (alongX && alongY) return 'post';
  return alongY ? 'partition-v' : 'partition-h';
}

/** The north façade: a floor-to-ceiling curtain wall onto the city at night. */
function panoramaTile(ctx: CanvasRenderingContext2D, x: number): void {
  const px = x * TILE;
  const py = BUILDING.y * TILE;
  const glassTop = py + 1;
  const glassH = 14;
  const groundY = glassTop + glassH;

  box(ctx, px, py, TILE, TILE, FRAME);

  const sky = ctx.createLinearGradient(0, glassTop, 0, groundY);
  sky.addColorStop(0, '#0d2544');
  sky.addColorStop(0.38, '#173c60');
  sky.addColorStop(0.72, '#24587f');
  sky.addColorStop(1, '#3a74a3');
  ctx.fillStyle = sky;
  ctx.fillRect(px, glassTop, TILE, glassH);

  // A moon over the middle of the city, with its halo.
  if (x === 27) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const halo = ctx.createRadialGradient(px + 8, glassTop + 4, 1, px + 8, glassTop + 4, 14);
    halo.addColorStop(0, 'rgba(226,238,255,0.45)');
    halo.addColorStop(1, 'rgba(200,220,255,0)');
    ctx.fillStyle = halo;
    ctx.fillRect(px - 6, glassTop - 10, 28, 28);
    ctx.restore();
    box(ctx, px + 7, glassTop + 3, 3, 3, '#e9f1fd');
    box(ctx, px + 6, glassTop + 4, 5, 1, '#e9f1fd');
  }

  // Stars, only where the glass is still dark enough to show them.
  for (let star = 0; star < 2; star += 1) {
    const sx = px + Math.floor(noise(x * 17 + star, 13) * TILE);
    const sy = glassTop + Math.floor(noise(x * 23 + star, 17) * 4);
    box(ctx, sx, sy, 1, 1, star === 0 ? 'rgba(232,243,255,0.85)' : 'rgba(186,212,240,0.5)');
  }

  // The river the city stands on: a band of reflected light at the horizon.
  box(ctx, px, groundY - 2, TILE, 2, '#122c44');
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  box(ctx, px, groundY - 3, TILE, 2, 'rgba(110,170,220,0.20)');
  for (let refl = 0; refl < 3; refl += 1) {
    const rx = px + Math.floor(noise(x * 29 + refl, 7) * TILE);
    box(ctx, rx, groundY - 2 + (refl % 2), 2, 1, refl % 2 === 0 ? 'rgba(255,214,150,0.35)' : 'rgba(150,200,240,0.30)');
  }
  ctx.restore();

  // The skyline: blocks of buildings with lit windows, deterministic per column.
  let cursor = 0;
  while (cursor < TILE) {
    const seed = x * 31 + cursor;
    const width = 3 + Math.floor(noise(seed, 5) * 4);
    const height = 3 + Math.floor(noise(seed, 9) * 7);
    const bx = px + cursor;
    const visible = Math.min(width, px + TILE - bx);
    box(ctx, bx, groundY - 2 - height, visible, height, '#060c16');
    box(ctx, bx, groundY - 2 - height, visible, 1, '#16273a');
    for (let wy = 1; wy < height - 1; wy += 2) {
      for (let wx = 1; wx < visible - 1; wx += 2) {
        const lit = noise(seed + wx * 13 + wy * 7, 3);
        if (lit > 0.38) box(ctx, bx + wx, groundY - 2 - height + wy, 1, 1, lit > 0.74 ? '#ffe0a0' : '#8fc6ea');
      }
    }
    // A red aircraft light on the taller towers.
    if (height >= 8) box(ctx, bx + Math.floor(visible / 2), groundY - 3 - height, 1, 1, '#ff6b5e');
    cursor += width;
  }

  // Sill and mullion: a slim frame, doubled every fourth bay like a real curtain wall.
  box(ctx, px, groundY, TILE, 1, '#0d131c');
  box(ctx, px, glassTop, 1, glassH, 'rgba(18,25,34,0.85)');
  if (x % 4 === 0) {
    box(ctx, px, glassTop, 2, glassH, '#151c26');
    box(ctx, px + 1, glassTop, 1, glassH, 'rgba(78,92,108,0.55)');
  }
  // A sheen of glass across the pane, and a diagonal reflection.
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  box(ctx, px + 1, glassTop, TILE - 1, 2, 'rgba(120,168,210,0.07)');
  box(ctx, px + 3, glassTop + 6, 5, 1, 'rgba(206,236,250,0.08)');
  box(ctx, px + 2, glassTop + 7, 3, 1, 'rgba(206,236,250,0.05)');
  ctx.restore();
}

function exteriorTile(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  const px = x * TILE;
  const py = y * TILE;
  box(ctx, px, py, TILE, TILE, EXT_FACE);
  box(ctx, px, py, TILE, 2, EXT_FACE_LIGHT);
  box(ctx, px, py + 11, TILE, 4, EXT_FACE_DARK);
  box(ctx, px, py + 15, TILE, 1, '#0a0e15');
  box(ctx, px, py + 9, TILE, 1, 'rgba(0,0,0,0.18)');
  if ((x + y) % 2 === 0) box(ctx, px, py, 1, TILE, 'rgba(0,0,0,0.16)');
}

/**
 * A glass partition tile.
 *
 * The tile is blocked, but it must not read as masonry: the floor keeps showing
 * through a thin shadow, and only a slim rail, a pane and a post sit on top.
 */
function partitionTile(ctx: CanvasRenderingContext2D, x: number, y: number, vertical: boolean): void {
  const px = x * TILE;
  const py = y * TILE;
  // The tile is blocked, but only a slim shadow shows on the floor: a glass wall
  // seen from above is a line, not a band of masonry.
  box(ctx, px, py, TILE, TILE, 'rgba(6,9,14,0.15)');
  const post = (x + y) % 3 === 0;
  if (!vertical) {
    box(ctx, px, py + 2, TILE, 1, 'rgba(0,0,0,0.20)');
    box(ctx, px, py + 7, TILE, 1, '#5c6878');
    box(ctx, px, py + 8, TILE, 5, 'rgba(162,208,240,0.30)');
    box(ctx, px, py + 8, TILE, 1, 'rgba(214,240,252,0.34)');
    box(ctx, px, py + 12, TILE, 1, '#222a35');
    box(ctx, px, py + 13, TILE, 1, 'rgba(0,0,0,0.22)');
    box(ctx, px + 4, py + 9, 5, 1, 'rgba(214,240,252,0.16)');
    box(ctx, px + 3, py + 10, 2, 1, 'rgba(214,240,252,0.10)');
    if (post) {
      box(ctx, px + 7, py + 6, 1, 7, '#2a323d');
      box(ctx, px + 7, py + 6, 1, 2, FRAME_LIGHT);
    }
  } else {
    box(ctx, px + 2, py, 1, TILE, 'rgba(0,0,0,0.20)');
    box(ctx, px + 7, py, 1, TILE, '#5c6878');
    box(ctx, px + 8, py, 5, TILE, 'rgba(162,208,240,0.30)');
    box(ctx, px + 8, py, 1, TILE, 'rgba(214,240,252,0.34)');
    box(ctx, px + 12, py, 1, TILE, '#222a35');
    box(ctx, px + 13, py, 1, TILE, 'rgba(0,0,0,0.22)');
    box(ctx, px + 9, py + 4, 1, 5, 'rgba(214,240,252,0.16)');
    box(ctx, px + 10, py + 3, 1, 2, 'rgba(214,240,252,0.10)');
    if (post) {
      box(ctx, px + 6, py + 7, 7, 1, '#2a323d');
      box(ctx, px + 6, py + 7, 2, 1, FRAME_LIGHT);
    }
  }
}

/** Where two partition runs meet, a structural column holds them. */
function postTile(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  const px = x * TILE;
  const py = y * TILE;
  box(ctx, px, py, TILE, TILE, 'rgba(6,9,14,0.16)');
  box(ctx, px + 4, py + 4, 8, 8, FRAME);
  box(ctx, px + 5, py + 5, 6, 6, FRAME_MID);
  box(ctx, px + 5, py + 5, 6, 1, FRAME_LIGHT);
  box(ctx, px + 3, py + 3, 1, 10, 'rgba(0,0,0,0.22)');
  box(ctx, px + 12, py + 3, 1, 10, 'rgba(0,0,0,0.22)');
}

function inDoor(room: ZoneDef, x: number, y: number): boolean {
  return room.doors.some(door => x >= door.x && x < door.x + door.w && y >= door.y && y < door.y + door.h);
}

/** A glass door in a partition: same frame, an opening, and a brass handle. */
function doorTile(ctx: CanvasRenderingContext2D, room: ZoneDef, tile: { x: number; y: number }): void {
  const px = tile.x * TILE;
  const py = tile.y * TILE;
  const horizontal = room.doors.some(door => door.w > door.h);
  box(ctx, px, py, TILE, TILE, 'rgba(6,9,14,0.20)');
  if (horizontal) {
    box(ctx, px, py + 3, TILE, 1, FRAME_LIGHT);
    box(ctx, px, py + 4, TILE, 8, 'rgba(132,186,218,0.20)');
    box(ctx, px, py + 4, TILE, 2, 'rgba(206,236,250,0.12)');
    box(ctx, px, py + 12, TILE, 2, FRAME);
    box(ctx, px, py + 14, TILE, 1, 'rgba(0,0,0,0.30)');
    if (!inDoor(room, tile.x - 1, tile.y)) box(ctx, px, py + 3, 2, 11, FRAME);
    if (!inDoor(room, tile.x + 1, tile.y)) box(ctx, px + TILE - 2, py + 3, 2, 11, FRAME);
    box(ctx, px + 5, py + 8, 2, 2, '#e0b979');
  } else {
    box(ctx, px + 3, py, 1, TILE, FRAME_LIGHT);
    box(ctx, px + 4, py, 8, TILE, 'rgba(132,186,218,0.20)');
    box(ctx, px + 4, py, 2, TILE, 'rgba(206,236,250,0.12)');
    box(ctx, px + 12, py, 2, TILE, FRAME);
    box(ctx, px + 14, py, 1, TILE, 'rgba(0,0,0,0.30)');
    if (!inDoor(room, tile.x, tile.y - 1)) box(ctx, px + 3, py, 11, 2, FRAME);
    if (!inDoor(room, tile.x, tile.y + 1)) box(ctx, px + 3, py + TILE - 2, 11, 2, FRAME);
    box(ctx, px + 8, py + 5, 2, 2, '#e0b979');
  }
}

// ─── the map ──────────────────────────────────────────────────────────────

export function drawArchitecture(ctx: CanvasRenderingContext2D): void {
  box(ctx, 0, 0, MAP_W, MAP_H, VOID);
  // A faint grid outside the building, so the map reads as a diorama.
  ctx.save();
  ctx.globalAlpha = 0.5;
  for (let x = 0; x < MAP_COLS; x += 1) box(ctx, x * TILE, 0, 1, MAP_H, VOID_GRID);
  for (let y = 0; y < MAP_ROWS; y += 1) box(ctx, 0, y * TILE, MAP_W, 1, VOID_GRID);
  ctx.restore();

  for (let y = BUILDING.y; y < BUILDING.y + BUILDING.h; y += 1) {
    for (let x = BUILDING.x; x < BUILDING.x + BUILDING.w; x += 1) {
      floorTile(ctx, x, y, zoneAt(x, y));
    }
  }

  // Shadow the floor just under every wall, so walls read as standing up.
  for (let y = BUILDING.y; y < BUILDING.y + BUILDING.h; y += 1) {
    for (let x = BUILDING.x; x < BUILDING.x + BUILDING.w; x += 1) {
      if (!isWallAt(x, y) || isWallAt(x, y + 1)) continue;
      box(ctx, x * TILE, (y + 1) * TILE, TILE, 2, 'rgba(10,8,6,0.16)');
    }
  }

  for (let y = BUILDING.y; y < BUILDING.y + BUILDING.h; y += 1) {
    for (let x = BUILDING.x; x < BUILDING.x + BUILDING.w; x += 1) {
      if (!isWallAt(x, y)) continue;
      switch (wallKindAt(x, y)) {
        case 'panorama': panoramaTile(ctx, x); break;
        case 'exterior': exteriorTile(ctx, x, y); break;
        case 'partition-h': partitionTile(ctx, x, y, false); break;
        case 'partition-v': partitionTile(ctx, x, y, true); break;
        case 'post': postTile(ctx, x, y); break;
      }
    }
  }

  for (const room of ROOMS) {
    for (const door of room.doors) {
      for (const tile of tilesOf(door)) doorTile(ctx, room, tile);
    }
  }

  // The front door: glass, with the office mark on the floor in front of it.
  for (const tile of tilesOf(ENTRANCE)) {
    const px = tile.x * TILE;
    const py = tile.y * TILE;
    box(ctx, px, py, TILE, TILE, '#1a2029');
    box(ctx, px + 1, py + 3, TILE - 2, TILE - 6, '#8fc6dd');
    box(ctx, px + 1, py + 3, TILE - 2, 2, '#cfeaf7');
    box(ctx, px, py, 2, TILE, FRAME);
    box(ctx, px + TILE - 2, py, 2, TILE, FRAME);
    box(ctx, px + 6, py + 5, 3, 7, '#e8f4fa');
  }
  box(ctx, 33 * TILE, 41 * TILE, 6 * TILE, TILE, '#191f29');
  ctx.save();
  ctx.fillStyle = '#f0e6d2';
  ctx.font = 'bold 7px ui-monospace, SFMono-Regular, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('AGENT ROOM', 36 * TILE, 41 * TILE + TILE / 2);
  ctx.restore();

  for (const item of FURNITURE) drawFurniture(ctx, item);
  // Labels last of the furniture pass: rugs and desks must not hide the room name.
  drawZoneLabels(ctx);
  drawNightLights(ctx);}

function drawZoneLabels(ctx: CanvasRenderingContext2D): void {
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const room of ROOMS) {
    const cx = (room.interior.x + room.interior.w / 2) * TILE;
    const cy = (room.interior.y + room.interior.h / 2) * TILE;
    // A shadow under the letters keeps them readable on wood and under a rug.
    ctx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
    ctx.fillStyle = 'rgba(8,6,4,0.35)';
    ctx.fillText(room.name, cx + 1, cy - 3);
    ctx.fillStyle = 'rgba(255,238,210,0.36)';
    ctx.fillText(room.name, cx, cy - 4);
    ctx.font = '7px ui-monospace, SFMono-Regular, monospace';
    ctx.fillStyle = 'rgba(8,6,4,0.30)';
    ctx.fillText(room.korean, cx + 1, cy + 7);
    ctx.fillStyle = 'rgba(255,238,210,0.30)';
    ctx.fillText(room.korean, cx, cy + 6);
  }
  ctx.restore();
}

/**
 * The light the building makes itself: what spills in through the panorama, and
 * the warm pools under the standing lamps. Additive, so it brightens the wood
 * without washing the colours out.
 */
function drawNightLights(ctx: CanvasRenderingContext2D): void {
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';

  // Daylight would spill in from the city; at night it is a cold wash that
  // fades within a few metres of the glass.
  const spill = ctx.createLinearGradient(0, 2 * TILE, 0, 12 * TILE);
  spill.addColorStop(0, 'rgba(104,162,214,0.24)');
  spill.addColorStop(0.4, 'rgba(104,162,214,0.08)');
  spill.addColorStop(1, 'rgba(104,162,214,0)');
  ctx.fillStyle = spill;
  ctx.fillRect(BUILDING.x * TILE, 2 * TILE, BUILDING.w * TILE, 10 * TILE);

  // The panes throw a few brighter streaks down onto the floor.
  for (let sx = (BUILDING.x + 2) * TILE; sx < (BUILDING.x + BUILDING.w - 2) * TILE; sx += 4 * TILE) {
    box(ctx, sx, 2 * TILE, 10, 3 * TILE, 'rgba(120,178,226,0.05)');
  }

  // Standing lamps and the screens mounted on the walls.
  for (const item of FURNITURE) {
    if (item.kind !== 'lamp') continue;
    const cx = (item.rect.x + item.rect.w / 2) * TILE;
    const cy = (item.rect.y + item.rect.h / 2) * TILE;
    const glow = ctx.createRadialGradient(cx, cy, 2, cx, cy, 46);
    glow.addColorStop(0, 'rgba(255,198,124,0.20)');
    glow.addColorStop(0.5, 'rgba(255,186,110,0.08)');
    glow.addColorStop(1, 'rgba(255,180,100,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(cx - 48, cy - 48, 96, 96);
  }
  for (const item of FURNITURE) {
    if (item.kind !== 'screen') continue;
    const cx = (item.rect.x + item.rect.w / 2) * TILE;
    const cy = (item.rect.y + item.rect.h / 2) * TILE;
    const glow = ctx.createRadialGradient(cx, cy, 2, cx, cy, 40);
    glow.addColorStop(0, 'rgba(130,190,255,0.14)');
    glow.addColorStop(1, 'rgba(120,180,255,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(cx - 42, cy - 42, 84, 84);
  }

  // Ceiling downlights over the corridor, the pantry and the meeting table —
  // places with no floor lamp of their own.
  for (const [tileX, tileY, radius] of CEILING_POOLS) {
    const cx = tileX * TILE;
    const cy = tileY * TILE;
    const glow = ctx.createRadialGradient(cx, cy, 2, cx, cy, radius);
    glow.addColorStop(0, 'rgba(255,206,146,0.20)');
    glow.addColorStop(0.55, 'rgba(255,198,136,0.07)');
    glow.addColorStop(1, 'rgba(255,192,130,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
    // The fitting itself, so the pool has a source.
    const lens = ctx.createRadialGradient(cx, cy, 0, cx, cy, 7);
    lens.addColorStop(0, 'rgba(255,240,208,0.55)');
    lens.addColorStop(1, 'rgba(255,236,198,0)');
    ctx.fillStyle = lens;
    ctx.fillRect(cx - 7, cy - 7, 14, 14);
  }

  // The glazing edge: a cold line where the glass meets the room floor, so the
  // window reads as a wall of glass and not a painted stripe.
  box(ctx, BUILDING.x * TILE, 2 * TILE, BUILDING.w * TILE, 1, 'rgba(176,214,246,0.16)');
  box(ctx, BUILDING.x * TILE, (2 * TILE) + 1, BUILDING.w * TILE, 1, 'rgba(176,214,246,0.07)');

  // A cove light along the window sill: the warm line that makes the glazing
  // read even when the city outside is only a few pixels tall.
  const cove = ctx.createLinearGradient(0, 16 * TILE, 0, 21 * TILE);
  cove.addColorStop(0, 'rgba(255,226,178,0.20)');
  cove.addColorStop(1, 'rgba(255,220,168,0)');
  ctx.fillStyle = cove;
  ctx.fillRect(BUILDING.x * TILE, 16 * TILE, BUILDING.w * TILE, 5 * TILE);

  ctx.restore();
}

const CEILING_POOLS: Array<[number, number, number]> = [
  [36, 21, 58], // corridor in front of the entrance
  [11, 20, 50], // corridor under the CEO door
  [24, 21, 50], // corridor between the rooms
  [31, 21, 50],
  [50, 20, 50], // corridor under the meeting door
  [44, 21, 50],
  [16, 24, 48], // corridor turning into the pantry
  [35, 30, 46], // pantry
  [52, 8, 56], // meeting table
  [33, 12, 54], // lobby
  [8, 12, 48], // CEO office
  [58, 12, 44], // meeting room east
];

// ─── furniture ────────────────────────────────────────────────────────────

const RUG_TONES = {
  olive: { edge: '#41452f', body: '#4e5337', inner: '#575c3d' },
  sand: { edge: '#4e4335', body: '#6b5a47', inner: '#75634e' },
  slate: { edge: '#2a303a', body: '#3a4351', inner: '#434c5c' },
} as const;

export function drawFurniture(ctx: CanvasRenderingContext2D, item: FurnitureDef): void {
  const x = item.rect.x * TILE;
  const y = item.rect.y * TILE;
  const w = item.rect.w * TILE;
  const h = item.rect.h * TILE;
  switch (item.kind) {
    case 'rug': {
      const tone = RUG_TONES[item.tint ?? 'olive'];
      box(ctx, x + 1, y + 2, w - 2, h - 2, 'rgba(0,0,0,0.14)');
      box(ctx, x + 2, y + 1, w - 4, h - 2, tone.edge);
      box(ctx, x + 4, y + 3, w - 8, h - 6, tone.body);
      // A woven inner field, one shade up: no bright pattern to pull the eye.
      if (w > 36 && h > 28) box(ctx, x + 8, y + 7, w - 16, h - 14, tone.inner);
      break;
    }
    case 'runner': {
      box(ctx, x, y + 3, w, h - 6, '#3f4a58');
      box(ctx, x, y + 3, w, 2, '#5c6b7d');
      box(ctx, x, y + h - 5, w, 2, '#2c343f');
      for (let stripe = x + 4; stripe < x + w - 4; stripe += 10) box(ctx, stripe, y + 6, 5, h - 12, '#4c584f');
      break;
    }
    case 'mat': {
      box(ctx, x, y, w, h, '#232a33');
      box(ctx, x + 2, y + 2, w - 4, h - 4, '#2f3841');
      break;
    }
    case 'bookshelf': {
      box(ctx, x, y, w, h, '#3a2a1c');
      box(ctx, x + 1, y + 1, w - 2, h - 2, '#5c4229');
      const rows = Math.max(1, Math.floor((h - 4) / 12));
      for (let row = 0; row < rows; row += 1) {
        const shelfY = y + 3 + row * 12;
        box(ctx, x + 2, shelfY, w - 4, 10, '#33251a');
        const spines = ['#b8493a', '#3a7482', '#b9922a', '#5f8157', '#7b5da0', '#c9c4b6'];
        let cursor = x + 3;
        let index = row;
        while (cursor < x + w - 4) {
          const spine = 2 + ((index * 5) % 3);
          box(ctx, cursor, shelfY + 1, Math.min(spine, x + w - 4 - cursor), 8, spines[index % spines.length]!);
          cursor += spine + 1;
          index += 1;
        }
        box(ctx, x + 2, shelfY + 10, w - 4, 1, '#231809');
      }
      break;
    }
    case 'archiveShelf': {
      box(ctx, x, y, w, h, '#332a20');
      box(ctx, x + 1, y + 1, w - 2, h - 2, '#4e4030');
      for (let cursor = x + 4; cursor < x + w - 8; cursor += 13) {
        box(ctx, cursor, y + 3, 10, h - 7, '#b3a07c');
        box(ctx, cursor, y + 3, 10, 2, '#93815f');
        box(ctx, cursor + 5, y + 3, 1, h - 7, 'rgba(0,0,0,0.30)');
        box(ctx, cursor + 2, y + 6, 5, 2, '#7d6b4c');
      }
      break;
    }
    case 'whiteboard': {
      const horizontal = item.rect.w >= item.rect.h;
      box(ctx, x, y, w, h, '#8d949c');
      box(ctx, x + 1, y + 1, w - 2, h - 2, '#dfe6ec');
      if (horizontal) {
        box(ctx, x + 4, y + 4, Math.round(w * 0.45), 1, '#3b82f6');
        box(ctx, x + 4, y + 7, Math.round(w * 0.32), 1, '#ef4444');
        box(ctx, x + 4, y + 10, Math.round(w * 0.38), 1, '#22c55e');
        box(ctx, x + Math.round(w * 0.62), y + 4, Math.round(w * 0.25), 5, '#f1f5f9');
        box(ctx, x + 2, y + h - 2, w - 4, 2, '#6f767e');
      } else {
        box(ctx, x + 4, y + 4, w - 8, 1, '#3b82f6');
        box(ctx, x + 4, y + 8, w - 10, 1, '#ef4444');
        box(ctx, x + 4, y + 12, w - 6, 1, '#22c55e');
        box(ctx, x + 4, y + 16, w - 9, 1, '#f59e0b');
        box(ctx, x, y + h - 3, w, 3, '#6f767e');
      }
      break;
    }
    case 'screen': {
      if (item.rect.w >= item.rect.h) {
        box(ctx, x, y, w, h, '#10141b');
        box(ctx, x + 2, y + 2, w - 4, h - 4, '#2b4a72');
        box(ctx, x + 4, y + 4, Math.round(w * 0.5), 1, '#8ec5f0');
        box(ctx, x + 4, y + h - 6, Math.round(w * 0.2), 2, '#c8dcf0');
      } else {
        box(ctx, x, y, w, h, '#10141b');
        box(ctx, x + 2, y + 2, w - 4, h - 4, '#2b4a72');
        box(ctx, x + 4, y + 5, w - 8, 1, '#8ec5f0');
      }
      break;
    }
    case 'plant': {
      box(ctx, x + w / 2 - 4, y + h - 8, 8, 7, '#8f5433');
      box(ctx, x + w / 2 - 4, y + h - 8, 8, 2, '#a86a44');
      box(ctx, x + w / 2 - 2, y + 4, 4, 6, '#2b6f42');
      box(ctx, x + w / 2 - 5, y + 3, 4, 4, '#378a52');
      box(ctx, x + w / 2 + 1, y + 2, 4, 4, '#378a52');
      box(ctx, x + w / 2 - 6, y + 7, 4, 3, '#245c39');
      box(ctx, x + w / 2 + 2, y + 7, 4, 3, '#245c39');
      break;
    }
    case 'bigPlant': {
      box(ctx, x + w / 2 - 5, y + h - 10, 10, 9, '#8a4f2f');
      box(ctx, x + w / 2 - 5, y + h - 10, 10, 2, '#a5653e');
      box(ctx, x + w / 2 - 2, y + 4, 4, h - 14, '#286c40');
      box(ctx, x + w / 2 - 7, y + 4, 6, 6, '#327f4b');
      box(ctx, x + w / 2 + 1, y + 2, 6, 6, '#327f4b');
      box(ctx, x + w / 2 - 6, y + 11, 5, 5, '#225c39');
      box(ctx, x + w / 2 + 1, y + 13, 5, 5, '#225c39');
      break;
    }
    case 'sofa': {
      // The diorama's lounge is cream, not navy: warm upholstery against dark wood.
      if (item.rect.h >= item.rect.w) {
        box(ctx, x + 1, y + 2, w - 2, h - 4, '#b9ab8e');
        box(ctx, x + 1, y + 2, 5, h - 4, '#a2947a');
        box(ctx, x + 6, y + 4, w - 8, (h - 8) / 2 - 1, '#cfc2a5');
        box(ctx, x + 6, y + h / 2 + 1, w - 8, (h - 8) / 2 - 1, '#cfc2a5');
        box(ctx, x + 1, y, w - 2, 3, '#a2947a');
        box(ctx, x + 1, y + h - 3, w - 2, 3, '#a2947a');
      } else {
        box(ctx, x + 2, y, w - 4, h, '#b9ab8e');
        box(ctx, x + 2, y, w - 4, 8, '#a2947a');
        box(ctx, x + 4, y + 9, (w - 10) / 2, h - 12, '#cfc2a5');
        box(ctx, x + 6 + (w - 10) / 2, y + 9, (w - 10) / 2, h - 12, '#cfc2a5');
        box(ctx, x, y + 1, 3, h - 2, '#a2947a');
        box(ctx, x + w - 3, y + 1, 3, h - 2, '#a2947a');
      }
      break;
    }
    case 'coffeeTable': {
      box(ctx, x, y, w, h, '#6b4d31');
      box(ctx, x, y, w, 3, '#8a6642');
      box(ctx, x + 3, y + 5, 9, 7, '#d8d2c4');
      box(ctx, x + 6, y + 5, 1, 7, '#a89f8e');
      box(ctx, x + 15, y + 5, 6, 5, '#b8463a');
      box(ctx, x + 24, y + 5, 5, 5, '#e8e0cd');
      break;
    }
    case 'meetingTable': {
      // Chairs first, so the table overlaps their front edge.
      const chairCols = [10, 46, 82, 118, 154];
      for (const offset of chairCols) {
        box(ctx, x + offset, y - 8, 14, 4, '#171d26');
        box(ctx, x + offset + 1, y - 4, 12, 5, '#8c8069');
        box(ctx, x + offset + 2, y - 3, 10, 2, '#a89b80');
        box(ctx, x + offset + 1, y + h - 1, 12, 5, '#8c8069');
        box(ctx, x + offset + 2, y + h, 10, 2, '#a89b80');
        box(ctx, x + offset, y + h + 4, 14, 4, '#171d26');
      }
      box(ctx, x + 1, y + 1, w - 2, h - 2, '#2f2418');
      box(ctx, x + 2, y + 2, w - 4, h - 4, '#4c3826');
      for (let grain = y + 6; grain < y + h - 4; grain += 6) box(ctx, x + 4, grain, w - 8, 1, 'rgba(0,0,0,0.12)');
      box(ctx, x + 2, y + 2, w - 4, 2, '#63492f');
      for (const offset of chairCols) {
        box(ctx, x + offset + 2, y + 5, 12, 7, '#171d26');
        box(ctx, x + offset + 3, y + 6, 10, 5, '#8fb4d6');
        box(ctx, x + offset + 4, y + h - 13, 9, 6, '#e2d8c4');
        box(ctx, x + offset + 4, y + h - 12, 9, 1, '#bdb29c');
      }
      box(ctx, x + w / 2 - 10, y + h / 2 - 4, 20, 8, '#26303c');
      box(ctx, x + w / 2 - 8, y + h / 2 - 2, 16, 4, '#8fb4d6');
      break;
    }
    case 'bossDesk': {
      box(ctx, x + 1, y + 6, w - 2, h - 6, '#241b12');
      box(ctx, x, y + 2, w, h - 6, '#3f2f1f');
      box(ctx, x, y + 2, w, 3, '#5c452c');
      box(ctx, x + 4, y + 8, 30, 16, '#171c23');
      box(ctx, x + 5, y + 9, 28, 12, '#3a6a9f');
      box(ctx, x + 6, y + 10, 26, 2, '#5d92cc');
      box(ctx, x + 17, y + 24, 4, 2, '#252d38');
      box(ctx, x + 8, y + 26, 24, 3, '#cfc7b6');
      box(ctx, x + 38, y + 7, 13, 10, '#efe7d6');
      box(ctx, x + 40, y + 9, 9, 1, '#b9b0a0');
      box(ctx, x + 56, y + 7, 6, 6, '#8c2f2f');
      box(ctx, x + 57, y + 6, 4, 1, '#e8e0cd');
      box(ctx, x + 68, y + 6, 14, 9, '#222a36');
      box(ctx, x + 69, y + 7, 12, 4, '#5fa8d3');
      box(ctx, x + 94, y + 12, 26, 9, '#a87f34');
      box(ctx, x + 95, y + 13, 24, 7, '#d8b260');
      ctx.save();
      ctx.fillStyle = '#3a2b12';
      ctx.font = 'bold 6px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('CEO', x + 107, y + 17);
      ctx.restore();
      break;
    }
    case 'chair': {
      box(ctx, x + 2, y + 1, 12, 6, '#202833');
      box(ctx, x + 3, y + 2, 10, 3, '#2f3a49');
      box(ctx, x + 3, y + 7, 10, 7, '#2b3543');
      box(ctx, x + 7, y + 14, 2, 2, '#191f28');
      break;
    }
    case 'vault': {
      box(ctx, x, y, w, h, '#2d343e');
      box(ctx, x + 2, y + 2, w - 4, h - 4, '#4b5563');
      box(ctx, x + w / 2 - 11, y + h / 2 - 11, 22, 22, '#6d7a8b');
      box(ctx, x + w / 2 - 9, y + h / 2 - 9, 18, 18, '#586371');
      box(ctx, x + w / 2 - 3, y + h / 2 - 3, 6, 6, '#2f3742');
      for (let spoke = 0; spoke < 4; spoke += 1) {
        const angle = (Math.PI / 2) * spoke;
        const dx = Math.round(Math.cos(angle) * 7);
        const dy = Math.round(Math.sin(angle) * 7);
        box(ctx, x + w / 2 - 1 + dx, y + h / 2 - 1 + dy, 2, 2, '#2f3742');
      }
      box(ctx, x + 4, y + 4, 2, h - 8, '#3b444f');
      box(ctx, x + w - 6, y + 4, 2, h - 8, '#3b444f');
      break;
    }
    case 'readingTable': {
      for (const offset of [12, w - 30]) {
        box(ctx, x + offset, y + h + 1, 16, 7, '#202833');
        box(ctx, x + offset + 1, y + h + 2, 14, 4, '#2f3a49');
      }
      box(ctx, x, y, w, h, '#6a4c31');
      box(ctx, x + 1, y + 1, w - 2, h - 2, '#7d5c3d');
      box(ctx, x + 1, y + 1, w - 2, 2, '#96714b');
      box(ctx, x + 8, y + 5, 20, 12, '#efe6d2');
      box(ctx, x + 17, y + 5, 1, 12, '#b8ab92');
      box(ctx, x + 10, y + 8, 6, 1, '#9a9384');
      box(ctx, x + 19, y + 10, 6, 1, '#9a9384');
      box(ctx, x + w - 18, y + 4, 8, 10, '#c9a227');
      box(ctx, x + w - 16, y + 6, 4, 6, '#8a6f1c');
      break;
    }
    case 'serverRack': {
      box(ctx, x, y, w, h, '#141922');
      box(ctx, x + 1, y + 1, w - 2, h - 2, '#252d39');
      for (let unit = 0; unit < Math.floor((h - 6) / 7); unit += 1) {
        box(ctx, x + 3, y + 4 + unit * 7, w - 6, 5, '#323b48');
        box(ctx, x + 5, y + 6 + unit * 7, 2, 2, unit % 2 === 0 ? '#34d399' : '#fbbf24');
        box(ctx, x + w - 8, y + 6 + unit * 7, 2, 2, '#4a90d9');
      }
      break;
    }
    case 'counter': {
      box(ctx, x, y + 1, w, h - 2, '#63492f');
      box(ctx, x, y + 1, w, 4, '#b09a76');
      box(ctx, x, y + h - 3, w, 3, '#4a3624');
      box(ctx, x + 6, y + 2, 14, h - 7, '#7d838c');
      box(ctx, x + 8, y + 4, 10, 5, '#656e78');
      box(ctx, x + 11, y + 3, 4, 3, '#b7bec8');
      box(ctx, x + 30, y + 2, 18, 12, '#22282f');
      box(ctx, x + 32, y + 1, 14, 4, '#7d2a2a');
      box(ctx, x + 34, y + 6, 4, 4, '#b8372d');
      box(ctx, x + 40, y + 7, 6, 5, '#d6d0c2');
      box(ctx, x + 58, y + 3, 4, 4, '#efe7d6');
      box(ctx, x + 64, y + 3, 4, 4, '#efe7d6');
      box(ctx, x + 70, y + 3, 4, 4, '#efe7d6');
      break;
    }
    case 'fridge': {
      box(ctx, x + 1, y + 1, w - 2, h - 2, '#aeb4bc');
      box(ctx, x + 2, y + 2, w - 4, h / 2 - 3, '#c6cbd2');
      box(ctx, x + 2, y + h / 2, w - 4, h / 2 - 3, '#c6cbd2');
      box(ctx, x + w - 5, y + 4, 2, 10, '#767d86');
      box(ctx, x + w - 5, y + h / 2 + 3, 2, 10, '#767d86');
      box(ctx, x + 3, y + 5, 4, 2, '#d84a34');
      break;
    }
    case 'vending': {
      box(ctx, x + 1, y + 1, w - 2, h - 2, '#232b36');
      box(ctx, x + 2, y + 2, w - 4, h - 16, '#8fc7dd');
      for (let row = 0; row < 4; row += 1) {
        for (let col = 0; col < 2; col += 1) {
          box(ctx, x + 4 + col * 6, y + 4 + row * 7, 4, 5, ['#d6483a', '#e8b84a', '#3f88c5', '#44bba4'][(row * 2 + col) % 4]!);
        }
      }
      box(ctx, x + 3, y + h - 12, w - 6, 8, '#151b23');
      box(ctx, x + 5, y + h - 9, 3, 2, '#e8b84a');
      break;
    }
    case 'waterCooler': {
      box(ctx, x + 4, y + 1, 8, 8, '#8fc7dd');
      box(ctx, x + 4, y + 1, 8, 2, '#c9e6f2');
      box(ctx, x + 3, y + 9, 10, 6, '#c9ced5');
      box(ctx, x + 5, y + 11, 2, 3, '#3f88c5');
      box(ctx, x + 9, y + 11, 2, 3, '#d6483a');
      break;
    }
    case 'pantryTable': {
      box(ctx, x, y + 1, w, h - 1, '#75593b');
      box(ctx, x + 1, y + 2, w - 2, h - 3, '#8f7050');
      box(ctx, x + w / 2 - 6, y + h / 2 - 3, 12, 6, '#efe6d2');
      box(ctx, x + w / 2 - 4, y + h / 2 - 1, 8, 2, '#c6bda8');
      break;
    }
    case 'lamp': {
      box(ctx, x + 6, y + 9, 4, 6, '#6d5439');
      box(ctx, x + 4, y + 14, 8, 2, '#4d3a27');
      box(ctx, x + 2, y + 1, 12, 8, '#e8d9a0');
      box(ctx, x + 4, y + 2, 8, 5, '#fff3c4');
      box(ctx, x + 2, y + 8, 12, 1, '#c9b06d');
      break;
    }
    default:
      break;
  }
}

/** The static layer: one bitmap of everything that never moves. */
export function buildStaticLayer(): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = MAP_W;
  canvas.height = MAP_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = false;
  drawArchitecture(ctx);
  return canvas;
}

export { isEntranceAt };
