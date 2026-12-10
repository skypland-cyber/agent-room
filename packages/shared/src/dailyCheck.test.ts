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
  isDay,
  isOverdue,
  normalizeDailyCheck,
  seedDailyCheck,
} from './dailyCheck.js';
import { kstDay } from './office.js';

const now = Date.parse('2026-11-30T03:00:00Z'); // 12:00 KST on 11-30

describe('seed', () => {
  it('carries the standing routines and one placeholder deadline, all pending', () => {
    const doc = seedDailyCheck(now);
    expect(doc).toMatchObject({ revision: 0, updatedAt: 0 });
    expect(doc.items).toHaveLength(DAILY_CHECK_SEED_DAILY.length + DAILY_CHECK_SEED_ONEOFF.length);
    expect(doc.items.every(item => item.status === 'pending')).toBe(true);
    expect(doc.items.find(item => item.id === 'blog')).toMatchObject({ kind: 'daily', when: '21:20' });
    // The only seeded deadline is a placeholder due a week after the first read.
    expect(doc.items.find(item => item.id === 'example-deadline')).toMatchObject({ kind: 'oneoff', dueAt: '2026-12-07' });
  });

  it('carries no real deadline: the repository is public', () => {
    expect(DAILY_CHECK_SEED_ONEOFF.every(row => row.title.startsWith('예시'))).toBe(true);
    const serialized = JSON.stringify(seedDailyCheck(now));
    expect(serialized).not.toMatch(/보험|대출|세금|소득세|마일리지|여행|계좌/);
  });

  it('shows the standby row as the hourly pass the office actually runs', () => {
    // "매 5분" was the cadence from before the free-tier budget decision; the
    // screen the boss reads has to say what really happens (T-63 S2).
    const standby = seedDailyCheck(now).items.find(item => item.id === 'standby')!;
    expect(standby).toMatchObject({ title: '🏢 AI 사무실 매시 점검', when: '매시 (회의 시간 제외)' });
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
    stored.items.find((item: any) => item.id === 'example-deadline').status = 'done';

    const view = dailyCheckView(stored, now);
    expect(view.items.find(item => item.id === 'brief')).toMatchObject({ status: 'pending' });
    expect(view.items.find(item => item.id === 'brief')!.note).toBeUndefined();
    expect(view.items.find(item => item.id === 'example-deadline')!.status).toBe('done');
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
    next = applyDailyCheckPatch(next, { id: 'example-deadline', status: 'done' }, 'owner', now);
    const counts = dailyCheckCounts(next, now);
    expect(counts.daily.total).toBe(DAILY_CHECK_SEED_DAILY.length);
    expect(counts.daily.done).toBe(1);
    expect(counts.daily.attention).toBe(1);
    expect(counts.daily.pending).toBe(DAILY_CHECK_SEED_DAILY.length - 2);
    expect(counts.oneoff.done).toBe(1);
    // The seeded deadline is a week out, so nothing is late yet.
    expect(counts.oneoff.overdue).toBe(0);
    expect(counts.oneoff.open).toBe(0);
  });

  it('marks a deadline past its day as overdue until it is closed', () => {
    const doc = seedDailyCheck(now);
    // A real deadline is one somebody put there. The seed's untouched example row
    // deliberately does not count (T-63 S1), so this one is renamed into a real
    // deadline the way the assistant writes one.
    const items = doc.items.map(item => (item.id === 'example-deadline'
      ? { ...item, id: 'tax-return', title: '종합소득세 신고', dueAt: '2026-12-01' }
      : item));
    const later = now + 10 * 86_400_000; // 12-10, nine days past the 12-01 deadline
    const counts = dailyCheckCounts({ ...doc, items }, later);
    expect(counts.oneoff.overdue).toBe(1);
    const closed = applyDailyCheckPatch({ ...doc, items }, { id: 'tax-return', status: 'done' }, 'owner', later);
    expect(dailyCheckCounts(closed, later).oneoff.overdue).toBe(0);
  });

  it('does not count an untouched example row as a deadline, however old it gets', () => {
    const doc = seedDailyCheck(now);
    const later = now + 10 * 86_400_000; // three days past the seeded 12-07
    const counts = dailyCheckCounts(doc, later);
    // The placeholder is not work anybody owes: it must not show up as an
    // overdue the boss can never clear (T-63 S1).
    expect(counts.oneoff.overdue).toBe(0);
    expect(counts.oneoff.open).toBe(0);
    const example = doc.items.find(item => item.id === 'example-deadline')!;
    expect(isOverdue(example, kstDay(later))).toBe(false);

    // Touching it makes it a real row again: `checkedBy` is what says "somebody
    // means this one".
    const adopted = applyDailyCheckPatch(doc, { id: 'example-deadline', title: '법인세 신고' }, 'owner', now);
    expect(isOverdue(adopted.items.find(item => item.id === 'example-deadline')!, kstDay(later))).toBe(true);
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

  it('refuses a due day that is not a real day, and keeps the one it had', () => {
    const doc = seedDailyCheck(now);
    for (const typo of ['2026-12-7', '2026-02-30', 'tomorrow', 20261207]) {
      expect(() => applyDailyCheckPatch(doc, { id: 'example-deadline', dueAt: typo }, 'owner', now)).toThrow(/real day/);
    }
    const moved = applyDailyCheckPatch(doc, { id: 'example-deadline', dueAt: '2026-12-24' }, 'owner', now);
    expect(moved.items.find(item => item.id === 'example-deadline')!.dueAt).toBe('2026-12-24');
    const cleared = applyDailyCheckPatch(moved, { id: 'example-deadline', dueAt: '' }, 'owner', now);
    expect(cleared.items.find(item => item.id === 'example-deadline')!.dueAt).toBeUndefined();
  });

  it('never leaves a due day on a routine', () => {
    const doc = seedDailyCheck(now);
    const items = doc.items.map(item => (item.id === 'brief' ? { ...item, dueAt: '2026-12-01' } : item));
    const next = applyDailyCheckPatch({ ...doc, items }, { id: 'brief', status: 'done' }, 'owner', now);
    expect(next.items.find(item => item.id === 'brief')).not.toHaveProperty('dueAt');
  });

  it('keeps a detail it was not asked to change, and can clear a note', () => {
    const doc = seedDailyCheck(now);
    const withDetail = applyDailyCheckPatch(doc, { id: 'standby', detail: 'ABC-DEF-GHJ' }, '망고', now);
    expect(withDetail.items.find(item => item.id === 'standby')!.detail).toBe('ABC-DEF-GHJ');
    const cleared = applyDailyCheckPatch(withDetail, { id: 'standby', note: '' }, 'owner', now);
    expect(cleared.items.find(item => item.id === 'standby')!.note).toBeUndefined();
    expect(cleared.items.find(item => item.id === 'standby')!.detail).toBe('ABC-DEF-GHJ');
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

describe('strict rows', () => {
  it('refuses an impossible due day sent by a caller, but reads a stored one leniently', () => {
    expect(() => normalizeDailyCheck({ items: [{ id: 'x', title: 'y', dueAt: '2026-02-30' }] }, now, { strict: true }))
      .toThrow(/real day/);
    const lenient = normalizeDailyCheck({ items: [{ id: 'x', title: 'y', dueAt: '2026-02-30' }] }, now);
    expect(lenient.items[0]!.dueAt).toBeUndefined();
  });
});

describe('isDay', () => {
  it('accepts real calendar days only', () => {
    expect(isDay('2026-12-31')).toBe(true);
    expect(isDay('2028-02-29')).toBe(true);
    expect(isDay('2026-02-29')).toBe(false);
    expect(isDay('2026-13-01')).toBe(false);
    expect(isDay('2026-1-01')).toBe(false);
  });
});
