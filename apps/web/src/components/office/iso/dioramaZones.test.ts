// The zone labels: on the artwork, inside it, and never on a name tag.
//
// The words themselves are translated, so this checks the geometry only: six
// labels for six drawn areas, every box inside the stage, no two labels printed
// on each other, and — at the desk width where they are drawn — none of them
// under a name tag. A phone hides them, so the phone only has to keep the seats
// themselves apart (that lives in dioramaSeats.test.ts).
//
// The box arithmetic over-states a Latin word (it counts every glyph as a full
// em, which is how wide Korean is), so English passing here means the narrower
// word that is actually painted is clear as well.
import { describe, expect, it } from 'vitest';
import type { MessageKey } from '../../../i18n/index.js';
import { ko } from '../../../i18n/ko.js';
import { en } from '../../../i18n/en.js';
import { DIORAMA_SEATS } from './dioramaSeats.js';
import { DIORAMA_ZONES, zoneLabelBox } from './dioramaZones.js';

const DESK = { width: 1120, height: 747 };

/** A tag with a connection badge, which is the tallest a tag gets. */
const TAG = { width: 80, height: 100 };

type Lang = 'ko' | 'en';
const DICTIONARIES: Record<Lang, Record<MessageKey, string>> = { ko, en };

function overlap(a: { left: number; top: number; width: number; height: number }, b: { left: number; top: number; width: number; height: number }) {
  return a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
}

function labelBoxes(size: { width: number; height: number }, lang: Lang = 'ko', compact = false) {
  return DIORAMA_ZONES.map(zone => ({ id: zone.id, box: zoneLabelBox(zone, DICTIONARIES[lang][zone.labelKey], size, compact) }));
}

function tagBox(seat: (typeof DIORAMA_SEATS)[number], size: { width: number; height: number }) {
  return {
    left: (seat.x / 100) * size.width - TAG.width / 2,
    top: (seat.y / 100) * size.height - TAG.height / 2,
    width: TAG.width,
    height: TAG.height,
  };
}

describe('diorama zone labels', () => {
  it('names the two back rooms and the four team rugs, in both languages', () => {
    expect(DIORAMA_ZONES.map(zone => zone.id)).toEqual(['ceo', 'boss', 'research', 'content', 'dev', 'ops']);
    expect(new Set(DIORAMA_ZONES.map(zone => zone.id)).size).toBe(DIORAMA_ZONES.length);
    for (const zone of DIORAMA_ZONES) {
      expect(ko[zone.labelKey]).toBeTruthy();
      expect(en[zone.labelKey]).toBeTruthy();
    }
  });

  it('keeps every label inside the artwork', () => {
    for (const lang of ['ko', 'en'] as Lang[]) {
      for (const { id, box } of labelBoxes(DESK, lang)) {
        expect(box.left, `${lang} ${id}`).toBeGreaterThanOrEqual(0);
        expect(box.top, `${lang} ${id}`).toBeGreaterThanOrEqual(0);
        expect(box.left + box.width, `${lang} ${id}`).toBeLessThanOrEqual(DESK.width);
        expect(box.top + box.height, `${lang} ${id}`).toBeLessThanOrEqual(DESK.height);
      }
    }
  });

  it('does not print one zone name on another', () => {
    for (const lang of ['ko', 'en'] as Lang[]) {
      const boxes = labelBoxes(DESK, lang);
      for (const [index, row] of boxes.entries()) {
        for (const other of boxes.slice(index + 1)) {
          expect(overlap(row.box, other.box), `${lang} ${row.id} covers ${other.id}`).toBe(false);
        }
      }
    }
  });

  it('stays clear of every name tag at desk width', () => {
    for (const lang of ['ko', 'en'] as Lang[]) {
      const boxes = labelBoxes(DESK, lang);
      for (const seat of DIORAMA_SEATS) {
        const tag = tagBox(seat, DESK);
        for (const row of boxes) {
          expect(overlap(row.box, tag), `${lang} ${row.id} label covers the ${seat.id} tag`).toBe(false);
        }
      }
    }
  });
});
