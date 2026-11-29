// The daily check: the list of things that are supposed to happen every day,
// and the one-off deadlines that are not routine but must not be missed.
//
// It is a single small document, not a task board. The office's standing
// routines (morning brief, 07:00 news, 11:00/16:00 meetings, 21:00 sales scan,
// 21:20 blog card, the five-minute standby, the free-tier and SNS checks) never
// become tasks: nobody assigns them, nobody approves them, and they are true
// again tomorrow. What the boss needs is one screen that says, today, which of
// them already ran and what they found — so a routine is a row with a status, a
// note and the day the status belongs to, and the whole document is one Redis
// key (`office:v1:dailycheck`).
//
// The document is written by two callers: the boss in /office, and the person's
// assistant syncing each run's result through `dailyCheck.save`. Seeds therefore
// have to be useful on day one and honest about being editable afterwards.
import { OfficeInputError, kstDay } from './office.js';

/** How many rows one document may hold. Routines plus a few weeks of deadlines. */
export const DAILY_CHECK_LIMIT = 60;
/** Longest text a row may carry, in characters. */
export const DAILY_CHECK_TITLE_MAX = 160;
export const DAILY_CHECK_NOTE_MAX = 600;
export const DAILY_CHECK_MEMO_MAX = 1000;

export type DailyCheckKind = 'daily' | 'oneoff';

/**
 * What the row says right now.
 *
 * `pending` is "not yet today" for a routine and "still ahead" for a deadline;
 * `attention` is the one the boss should read (a run that found something, or a
 * deadline that passed without being closed); `skipped` is "deliberately not
 * today", which is different from not having run.
 */
export type DailyCheckStatus = 'pending' | 'running' | 'done' | 'attention' | 'skipped';

export const DAILY_CHECK_STATUSES: DailyCheckStatus[] = ['pending', 'running', 'done', 'attention', 'skipped'];

export interface DailyCheckItem {
  id: string;
  kind: DailyCheckKind;
  title: string;
  /** When it is supposed to run / be due, as a short human label ("07:00", "매 5분"). */
  when: string;
  status: DailyCheckStatus;
  /** What the last run found, or why it needs attention. */
  note?: string;
  /** A short extra the row shows after the title — a room code, a link label. */
  detail?: string;
  /** When the status was last changed, and by whom ('owner' or an assistant). */
  checkedAt?: number;
  checkedBy?: string;
  /** Daily rows only: the KST day (YYYY-MM-DD) the status belongs to. */
  day?: string;
  /** One-off rows only: the KST day it is due (YYYY-MM-DD). */
  dueAt?: string;
  /** Display order within its kind; lower first, ties keep document order. */
  order?: number;
}

export interface OfficeDailyCheck {
  version: number;
  updatedAt: number;
  updatedBy?: string;
  /** A free line the assistant can leave for the boss ("이번 주는 매출 0건"). */
  memo?: string;
  items: DailyCheckItem[];
}

export const DAILY_CHECK_VERSION = 1;

/**
 * The rows a brand-new office starts with.
 *
 * Deliberately no room code, no account, no insurer and no amount: this repo is
 * public, and a room code here would be an open door to `/j/{code}` while a bill
 * is nobody else's business. The assistant fills `detail` and `note` — and, if
 * the boss prefers his own wording, the titles — through the API, which keeps
 * them in Redis.
 */
export const DAILY_CHECK_SEED_DAILY: Array<Pick<DailyCheckItem, 'id' | 'title' | 'when'>> = [
  { id: 'brief', title: '☀️ 아침 브리핑 (메일·날씨·GitHub)', when: '아침 06:40' },
  { id: 'news', title: '📰 경제·사회 뉴스 5선 요약', when: '07:00' },
  { id: 'meeting', title: '💡 AI 사무실 자율 회의 (교차 검수)', when: '11:00 · 16:00' },
  { id: 'sales', title: '💰 디지털 상품 4곳 매출·심사 점검 (리틀리·크몽·포스타입·Gumroad)', when: '21:00' },
  { id: 'blog', title: '📝 네이버 블로그 매일 1편 승인 카드', when: '21:20' },
  { id: 'standby', title: '🏢 AI 사무실 상시 대기', when: '매 5분' },
  { id: 'limits', title: '📈 Upstash 무료 한도 점검 (월 50만 건)', when: '매일' },
  { id: 'social', title: '💬 스레드·인스타 반응 확인', when: '매일' },
];

/** Deadlines known when the tab was built; the assistant keeps them current. */
export const DAILY_CHECK_SEED_ONEOFF: Array<Pick<DailyCheckItem, 'id' | 'title' | 'when' | 'dueAt'>> = [
  { id: 'privacy-check', title: '개인정보 유출 조회 (포인트 적립)', when: '마감', dueAt: '2026-11-30' },
  { id: 'tax-mid', title: '종합소득세 중간예납 대상 확인', when: '마감', dueAt: '2026-11-30' },
  { id: 'loan-interest', title: '보험계약대출 이자 자동이체 확인', when: '마감', dueAt: '2026-11-30' },
  { id: 'event-1', title: '체험단 당첨 확인', when: '18:10', dueAt: '2026-12-03' },
  { id: 'event-2', title: '리뷰이벤트 당첨 확인', when: '13:30', dueAt: '2026-12-07' },
  { id: 'event-3', title: '체험단 당첨 확인 (2건째)', when: '17:10', dueAt: '2026-12-07' },
  { id: 'trip-weather', title: '여행 출발 전 날씨 · 탐방로 확인', when: '08:30', dueAt: '2026-12-15' },
  { id: 'mileage-merge', title: '항공사 마일리지 통합 사전 동의', when: '마감 전', dueAt: '2026-12-17' },
];

/** The document a fresh office reads before anyone has saved anything. */
export function seedDailyCheck(now: number): OfficeDailyCheck {
  return {
    version: DAILY_CHECK_VERSION,
    updatedAt: now,
    updatedBy: 'seed',
    items: [
      ...DAILY_CHECK_SEED_DAILY.map((row, index) => ({
        id: row.id, kind: 'daily' as const, title: row.title, when: row.when,
        status: 'pending' as const, order: index,
      })),
      ...DAILY_CHECK_SEED_ONEOFF.map((row, index) => ({
        id: row.id, kind: 'oneoff' as const, title: row.title, when: row.when,
        dueAt: row.dueAt, status: 'pending' as const, order: index,
      })),
    ],
  };
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function isStatus(value: unknown): value is DailyCheckStatus {
  return typeof value === 'string' && (DAILY_CHECK_STATUSES as string[]).includes(value);
}

function isDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * One row, normalised or refused.
 *
 * A row that cannot say what it is (no id, no title, a status nobody defined) is
 * an input error rather than something to guess at: the caller is an assistant
 * or the boss, both of whom can be told exactly which field was wrong.
 */
export function normalizeDailyCheckItem(input: unknown, kind: DailyCheckKind, index: number): DailyCheckItem {
  const row = (input ?? {}) as Record<string, unknown>;
  const id = text(row.id, 60);
  if (!id) throw new OfficeInputError(`Item ${index + 1} needs an id.`, `items.${index}.id`);
  const title = text(row.title, DAILY_CHECK_TITLE_MAX);
  if (!title) throw new OfficeInputError(`Item ${id} needs a title.`, `items.${index}.title`);
  const status = row.status === undefined ? 'pending' : row.status;
  if (!isStatus(status)) throw new OfficeInputError(`Item ${id} has an unknown status.`, `items.${index}.status`);
  const itemKind = row.kind === undefined ? kind : row.kind;
  if (itemKind !== 'daily' && itemKind !== 'oneoff') {
    throw new OfficeInputError(`Item ${id} must be daily or oneoff.`, `items.${index}.kind`);
  }
  const dueAt = isDay(row.dueAt) ? row.dueAt : undefined;
  const day = isDay(row.day) ? row.day : undefined;
  const checkedAt = Number(row.checkedAt);
  const order = Number(row.order);
  const note = text(row.note, DAILY_CHECK_NOTE_MAX);
  const detail = text(row.detail, 80);
  const checkedBy = text(row.checkedBy, 40);
  return {
    id,
    kind: itemKind,
    title,
    when: text(row.when, 40) || (itemKind === 'daily' ? '매일' : '마감'),
    status,
    ...(note ? { note } : {}),
    ...(detail ? { detail } : {}),
    ...(Number.isFinite(checkedAt) && checkedAt > 0 ? { checkedAt: Math.floor(checkedAt) } : {}),
    ...(checkedBy ? { checkedBy } : {}),
    ...(day ? { day } : {}),
    ...(dueAt ? { dueAt } : {}),
    ...(Number.isFinite(order) ? { order: Math.floor(order) } : { order: index }),
  };
}

/** A whole document, normalised. Unknown fields are dropped, not carried along. */
export function normalizeDailyCheck(input: unknown, now: number): OfficeDailyCheck {
  const doc = (input ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(doc.items) ? doc.items : [];
  if (rows.length > DAILY_CHECK_LIMIT) {
    throw new OfficeInputError(`The daily check holds at most ${DAILY_CHECK_LIMIT} rows.`, 'items');
  }
  const items = rows.map((row, index) => normalizeDailyCheckItem(row, 'daily', index));
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) throw new OfficeInputError(`Item id ${item.id} appears twice.`, 'items');
    ids.add(item.id);
  }
  const updatedAt = Number(doc.updatedAt);
  const memo = text(doc.memo, DAILY_CHECK_MEMO_MAX);
  return {
    version: DAILY_CHECK_VERSION,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : now,
    ...(text(doc.updatedBy, 40) ? { updatedBy: text(doc.updatedBy, 40) } : {}),
    ...(memo ? { memo } : {}),
    items,
  };
}

/**
 * The document as today reads it.
 *
 * A routine that was `done` yesterday has not run today, so its status belongs to
 * the day it was set: any daily row whose `day` is not today starts again as
 * `pending` with no note. That reset happens on read, never as a write — the
 * dashboard must cost one GET whether or not the date rolled over, and the stored
 * row keeps its history until the next save replaces it.
 */
export function dailyCheckView(doc: OfficeDailyCheck, now: number): OfficeDailyCheck {
  const today = kstDay(now);
  let changed = false;
  const items = doc.items.map(item => {
    if (item.kind !== 'daily') return item;
    if (item.day && item.day !== today) {
      changed = true;
      const { note: _note, checkedAt: _at, checkedBy: _by, ...rest } = item;
      return { ...rest, status: 'pending' as const };
    }
    // A status stored before the day was recorded is somebody's today, and
    // stamping it here (view only) is what makes it expire tomorrow.
    if (!item.day && item.status !== 'pending') {
      changed = true;
      return { ...item, day: today };
    }
    return item;
  });
  return changed ? { ...doc, items } : doc;
}

export interface DailyCheckCounts {
  daily: { total: number; done: number; pending: number; running: number; attention: number; skipped: number };
  oneoff: { total: number; done: number; open: number; overdue: number };
}

/** The numbers the tab shows at the top, counted the way the screen reads them. */
export function dailyCheckCounts(doc: OfficeDailyCheck, now: number): DailyCheckCounts {
  const today = kstDay(now);
  const daily = { total: 0, done: 0, pending: 0, running: 0, attention: 0, skipped: 0 };
  const oneoff = { total: 0, done: 0, open: 0, overdue: 0 };
  for (const item of doc.items) {
    if (item.kind === 'daily') {
      daily.total += 1;
      daily[item.status] += 1;
    } else {
      oneoff.total += 1;
      if (item.status === 'done' || item.status === 'skipped') oneoff.done += 1;
      else {
        oneoff.open += 1;
        if (isOverdue(item, today)) oneoff.overdue += 1;
      }
    }
  }
  return { daily, oneoff };
}

/** A deadline that is past its day and not closed. */
export function isOverdue(item: DailyCheckItem, today: string): boolean {
  return item.kind === 'oneoff' && Boolean(item.dueAt) && item.dueAt! < today
    && item.status !== 'done' && item.status !== 'skipped';
}

/** Days from today to the due day; negative once it has passed. */
export function daysUntil(dueAt: string | undefined, today: string): number | null {
  if (!dueAt) return null;
  const to = Date.parse(`${dueAt}T00:00:00Z`);
  const from = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(to) || !Number.isFinite(from)) return null;
  return Math.round((to - from) / 86_400_000);
}

/**
 * Apply a single-row change to a document, stamping it the way both writers do.
 *
 * Kept here rather than in the API handler because it is the part with the rules:
 * a daily row's change belongs to today, and any change clears the previous
 * note's timestamp story (`checkedAt`/`checkedBy` say who set *this* status).
 */
export function applyDailyCheckPatch(
  doc: OfficeDailyCheck,
  patch: Record<string, unknown>,
  actor: string,
  now: number,
): OfficeDailyCheck {
  const id = text(patch.id, 60);
  if (!id) throw new OfficeInputError('A patch needs the id of the row it changes.', 'patch.id');
  const index = doc.items.findIndex(item => item.id === id);
  if (index < 0) throw new OfficeInputError(`There is no daily check row ${id}.`, 'patch.id');
  const current = doc.items[index]!;
  const nextStatus = patch.status === undefined ? current.status : patch.status;
  if (!isStatus(nextStatus)) throw new OfficeInputError('Unknown status.', 'patch.status');
  const note = patch.note === undefined ? current.note : text(patch.note, DAILY_CHECK_NOTE_MAX);
  const detail = patch.detail === undefined ? current.detail : text(patch.detail, 80);
  const title = patch.title === undefined ? current.title : text(patch.title, DAILY_CHECK_TITLE_MAX) || current.title;
  const when = patch.when === undefined ? current.when : text(patch.when, 40) || current.when;
  const dueAt = patch.dueAt === undefined ? current.dueAt : (isDay(patch.dueAt) ? patch.dueAt : undefined);
  const changed = patch.status !== undefined || patch.note !== undefined || patch.detail !== undefined
    || patch.title !== undefined || patch.when !== undefined || patch.dueAt !== undefined;
  const stamped: DailyCheckItem = {
    ...current,
    title,
    when,
    status: nextStatus,
    ...(note ? { note } : {}),
    ...(detail ? { detail } : {}),
    ...(current.kind === 'daily'
      // `dueAt` on a routine would be a lie that outlives today's change.
      ? { day: kstDay(now) }
      : (dueAt ? { dueAt } : {})),
  };
  if (!note) delete stamped.note;
  if (!detail) delete stamped.detail;
  if (changed) {
    stamped.checkedAt = now;
    stamped.checkedBy = actor;
  }
  if (current.kind === 'oneoff' && !dueAt) delete stamped.dueAt;
  const items = [...doc.items];
  items[index] = stamped;
  return { ...doc, items };
}
