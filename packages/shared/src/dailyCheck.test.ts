// The daily check's rules, without a store or a screen.
//
// The two that matter: a routine belongs to a day (yesterday's tick is not
// today's), and a deadline does not (it stays open until somebody closes it).
import { describe, expect, it } from 'vitest';
import {
  DAILY_CHECK_SEED_DAILY,
  DAILY_CHECK_SEED_ONEOFF,
  applyDailyCheckPatch,
  dailyCheckCounts,
  dailyCheckView,
  daysUntil,
  normalizeDailyCheck,
  seedDailyCheck,
} from './dailyCheck.js';
import { kstDay } from './office.js';

const now = Date.parse('2026-11-30T03:00:00Z'); // 12:00 KST on 11-30

describe('seed', () => {
  it('carries the standing routines and the known deadlines, all pending', () => {
    const doc = seedDailyCheck(now);
    expect(doc.items).toHaveLength(DAILY_CHECK_SEED_DAILY.length + DAILY_CHECK_SEED_ONEOFF.length);
    expect(doc.items.every(item => item.status === 'pending')).toBe(true);
    expect(doc.items.find(item => item.id === 'blog')).toMatchObject({ kind: 'daily', when: '21:20' });
    expect(doc.items.find(item => item.id === 'privacy-check')).toMatchObject({ kind: 'oneoff', dueAt: '2026-11-30' });
  });

  it('does not carry a room code into source', () => {
    // The repository is public and `/j/{code}` needs only the code.
    const serialized = JSON.stringify(seedDailyCheck(now));
    expect(serialized).not.toMatch(/[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}/);
  });
});

describe('a day is a day', () => {
  it('resets a routine whose status belongs to another day, and keeps the deadline', () => {
    const doc = seedDailyCheck(now);
    const marked = applyDailyCheckPatch(doc, { id: 'brief', status: 'done', note: '메일 7통' }, 'owner', now);
    expect(marked.items.find(item => item.id === 'brief')).toMatchObject({ status: 'done', day: kstDay(now) });

    const stored = JSON.parse(JSON.stringify(marked));
    stored.items.find((item: any) => item.id === 'brief').day = '2026-01-01';
    stored.items.find((item: any) => item.id === 'privacy-check').status = 'done';

    const view = dailyCheckView(stored, now);
    expect(view.items.find(item => item.id === 'brief')).toMatchObject({ status: 'pending' });
    expect(view.items.find(item => item.id === 'brief')!.note).toBeUndefined();
    expect(view.items.find(item => item.id === 'privacy-check')!.status).toBe('done');
  });

  it('stamps a status that was stored without a day, so it expires tomorrow', () => {
    const doc = seedDailyCheck(now);
    const items = doc.items.map(item => (item.id === 'news' ? { ...item, status: 'done' as const } : item));
    const view = dailyCheckView({ ...doc, items }, now);
    expect(view.items.find(item => item.id === 'news')).toMatchObject({ status: 'done', day: kstDay(now) });
  });
});

describe('counts', () => {
  it('counts routines by status and deadlines as open, done and overdue', () => {
    const doc = seedDailyCheck(now);
    let next = applyDailyCheckPatch(doc, { id: 'brief', status: 'done' }, 'owner', now);
    next = applyDailyCheckPatch(next, { id: 'news', status: 'attention', note: '5선 중 2건만 확인' }, 'owner', now);
    next = applyDailyCheckPatch(next, { id: 'privacy-check', status: 'done' }, 'owner', now);
    const counts = dailyCheckCounts(next, now);
    expect(counts.daily.total).toBe(DAILY_CHECK_SEED_DAILY.length);
    expect(counts.daily.done).toBe(1);
    expect(counts.daily.attention).toBe(1);
    expect(counts.daily.pending).toBe(DAILY_CHECK_SEED_DAILY.length - 2);
    expect(counts.oneoff.done).toBe(1);
    // 11-30 is the seed's first due day, so nothing is late yet.
    expect(counts.oneoff.overdue).toBe(0);
    expect(counts.oneoff.open).toBe(DAILY_CHECK_SEED_ONEOFF.length - 1);
  });

  it('marks a deadline past its day as overdue until it is closed', () => {
    const doc = seedDailyCheck(now);
    const later = now + 5 * 86_400_000; // 12-05
    const counts = dailyCheckCounts(dailyCheckView(doc, later), later);
    expect(counts.oneoff.overdue).toBeGreaterThan(0);
  });
});

describe('days until', () => {
  it('counts whole days both ways, and says nothing without a date', () => {
    expect(daysUntil('2026-11-30', '2026-11-30')).toBe(0);
    expect(daysUntil('2026-12-07', '2026-11-30')).toBe(7);
    expect(daysUntil('2026-11-29', '2026-11-30')).toBe(-1);
    expect(daysUntil(undefined, '2026-11-30')).toBeNull();
  });
});

describe('patch', () => {
  it('refuses a row that does not exist', () => {
    expect(() => applyDailyCheckPatch(seedDailyCheck(now), { id: 'nope', status: 'done' }, 'owner', now)).toThrow(/no daily check row/);
  });

  it('keeps a detail it was not asked to change, and can clear a note', () => {
    const doc = seedDailyCheck(now);
    const withDetail = applyDailyCheckPatch(doc, { id: 'standby', detail: 'FT9-7V4-MF8' }, '망고', now);
    expect(withDetail.items.find(item => item.id === 'standby')!.detail).toBe('FT9-7V4-MF8');
    const cleared = applyDailyCheckPatch(withDetail, { id: 'standby', note: '' }, 'owner', now);
    expect(cleared.items.find(item => item.id === 'standby')!.note).toBeUndefined();
    expect(cleared.items.find(item => item.id === 'standby')!.detail).toBe('FT9-7V4-MF8');
  });
});

describe('normalise', () => {
  it('refuses duplicate ids, unknown statuses and rows without a title', () => {
    expect(() => normalizeDailyCheck({ items: [{ id: 'a', title: 'x' }, { id: 'a', title: 'y' }] }, now)).toThrow(/twice/);
    expect(() => normalizeDailyCheck({ items: [{ id: 'a', title: 'x', status: 'maybe' }] }, now)).toThrow(/unknown status/);
    expect(() => normalizeDailyCheck({ items: [{ id: 'a' }] }, now)).toThrow(/title/);
  });

  it('drops fields it does not know instead of carrying them forward', () => {
    const doc = normalizeDailyCheck({ items: [{ id: 'a', title: 'x', secret: 'nope' }], updatedAt: now }, now);
    expect(doc.items[0]).not.toHaveProperty('secret');
    expect(doc.items[0]!.kind).toBe('daily');
    expect(doc.items[0]!.when).toBe('매일');
  });
});
