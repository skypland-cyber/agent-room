// Where each face sits in the office artwork.
//
// The 3D diorama is a single drawn scene (`public/office-diorama-bg.png`): a
// night office with a floor-to-ceiling window onto the Han River, a glass CEO
// room and the boss's study along the back, four team zones on their own rugs,
// and a lounge in the corner. The scene cannot be re-arranged by the server, so
// the names have to find the seats that are already drawn there.
//
// The seats below are the desk fronts of the critters in that artwork (the
// critter's face stays above the tag), plus the lounge, in percent of the image,
// and the palette is the colour of the critter drawn at that seat — a name tag is
// always the same animal the artwork shows underneath, whoever the office happens
// to staff there.
import type { OfficeAgentView } from '@agent-room/shared';

export type DioramaPalette = 'leaf' | 'honey' | 'rose' | 'sky' | 'violet' | 'cream' | 'mint' | 'sand';

export interface DioramaSeat {
  id: string;
  /** Percent of the stage width/height where the tag is centred. */
  x: number;
  y: number;
  palette: DioramaPalette;
  /** Names that belong here; tested against the agent's name, role and id. */
  match?: RegExp;
  /**
   * Names that stay off this seat even when `match` hits. `match` sees the role
   * and id too, so a name that only mentions another tool in its role would
   * otherwise be pulled to the wrong desk before it reaches its own.
   */
  exclude?: RegExp;
}

/**
 * The eight drawn places, boss first. `match` is a preference only: a seat that
 * nobody claims is still used, so a differently-staffed office fills the floor
 * from left to right rather than leaving half the room empty.
 */
export const DIORAMA_SEATS: DioramaSeat[] = [
  // The boss's study at the back right, behind the bookshelf wall.
  { id: 'boss', x: 88.5, y: 33, palette: 'leaf', match: /망고|mango|orchestrat|총괄|오케스트/ },
  // The four team lead desks, one per rug: research, content, engineering, ops.
  { id: 'honey', x: 36, y: 45, palette: 'honey', match: /chatgpt|openai|gpt|챗지피티/ },
  // `exclude` keeps Duet off the Claude desk: this seat is read first, and a
  // Duet role that happens to mention Claude must not take it from Claude.
  {
    id: 'rose', x: 58.5, y: 49.5, palette: 'rose',
    match: /claude|anthropic|클로드/, exclude: /duet|듀엣/,
  },
  { id: 'sky', x: 24.5, y: 67.5, palette: 'sky', match: /codex|코덱스/ },
  { id: 'cream', x: 49.5, y: 76, palette: 'cream', match: /duet|듀엣/ },
  // The glass CEO room at the back left, where the lavender critter works.
  { id: 'violet', x: 17.5, y: 29, palette: 'violet', match: /muse|뮤즈/ },
  { id: 'lounge', x: 82.5, y: 79, palette: 'mint' },
  { id: 'meeting', x: 14, y: 89, palette: 'sand' },
];

/**
 * Seats past the eight drawn places: a walkway along the bottom edge, far enough
 * apart that six more tags still do not touch. A bigger office stays readable
 * instead of stacking tags on one desk.
 */
const OVERFLOW: Array<{ x: number; y: number }> = [
  { x: 14, y: 87 },
  { x: 28, y: 87 },
  { x: 42, y: 87 },
  { x: 56, y: 87 },
  { x: 70, y: 87 },
  { x: 84, y: 87 },
];

export interface DioramaPlacement {
  agent: OfficeAgentView;
  seat: DioramaSeat;
}

/**
 * Agent → seat, in three passes: a name that names a seat goes there first, then
 * everyone else fills what is left in the artwork's order, then the walkway. The
 * result is stable for a given list of agents, so a poll that returns the same
 * staff never makes the tags jump.
 */
export function placeAgents(agents: OfficeAgentView[]): DioramaPlacement[] {
  const taken = new Set<string>();
  const placements = new Map<string, DioramaSeat>();

  for (const agent of agents) {
    const haystack = `${agent.name} ${agent.role ?? ''} ${agent.id}`.toLowerCase();
    const seat = DIORAMA_SEATS.find(row =>
      !taken.has(row.id) && row.match?.test(haystack) && !row.exclude?.test(haystack));
    if (!seat) continue;
    taken.add(seat.id);
    placements.set(agent.id, seat);
  }

  const free = DIORAMA_SEATS.filter(row => !taken.has(row.id));
  let overflow = 0;
  for (const agent of agents) {
    if (placements.has(agent.id)) continue;
    const seat = free.shift();
    if (seat) {
      placements.set(agent.id, seat);
      continue;
    }
    const spot = OVERFLOW[overflow % OVERFLOW.length]!;
    overflow += 1;
    placements.set(agent.id, {
      id: `extra-${overflow}`,
      x: spot.x,
      y: spot.y,
      palette: 'sand',
    });
  }

  return agents.map(agent => ({ agent, seat: placements.get(agent.id)! }));
}
