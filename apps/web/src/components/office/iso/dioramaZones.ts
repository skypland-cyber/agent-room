// The rooms and teams the artwork draws, named on top of it.
//
// The painting already separates the floor into a glass CEO room, the boss's
// study and four team zones; those words are the only text in the picture, so
// they are drawn as DOM instead of pixels — crisp at any size, translated with
// the rest of the office, and never baked into the image.
//
// Each label is centred on a place the artwork leaves empty: the pale floor in
// front of a rug, or the wall of a room. That is deliberate. The tags and the
// speech bubbles are laid out around these boxes (see OfficeDiorama), so a zone
// name never prints on somebody's name or on a line they just said.
import type { MessageKey } from '../../../i18n/index.js';

export interface DioramaZone {
  id: string;
  /** Percent of the stage width/height where the label is centred. */
  x: number;
  y: number;
  labelKey: MessageKey;
}

/** Back rooms first, then the four team rugs from the back wall to the front. */
export const DIORAMA_ZONES: DioramaZone[] = [
  { id: 'ceo', x: 8.5, y: 14, labelKey: 'diorama.zone.ceo' },
  { id: 'boss', x: 76.5, y: 13, labelKey: 'diorama.zone.boss' },
  { id: 'research', x: 26, y: 36, labelKey: 'diorama.zone.research' },
  { id: 'content', x: 70, y: 40, labelKey: 'diorama.zone.content' },
  { id: 'dev', x: 19, y: 56, labelKey: 'diorama.zone.dev' },
  { id: 'ops', x: 66, y: 62, labelKey: 'diorama.zone.ops' },
];

/** A label is one line of 10px text; the box is the room the bubbles keep out of. */
export interface ZoneLabel {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Where a zone label lands on a stage of this size. The width is estimated from
 * the words themselves (a Korean glyph at 10px is about 10px wide) rather than
 * measured, because the bubbles need the boxes on the very first frame — before
 * the labels have been laid out — and a box a few pixels too wide only keeps a
 * bubble a little further away.
 */
export function zoneLabelBox(zone: DioramaZone, text: string, size: { width: number; height: number }, compact = false): ZoneLabel {
  const font = compact ? 8 : 10;
  const width = Math.min(size.width * 0.4, text.length * font + (compact ? 10 : 14));
  const height = compact ? 14 : 18;
  return {
    left: (zone.x / 100) * size.width - width / 2,
    top: (zone.y / 100) * size.height - height / 2,
    width,
    height,
  };
}
