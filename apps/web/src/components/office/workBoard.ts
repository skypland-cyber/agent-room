// How the work panel reads a board that mixes four kinds of cards.
//
// The board is one flat `openTasks` list: the 11:00 and 16:00 autonomy meetings,
// the standing duties, the long roadmap items (`T-71` … `T-75`) and ordinary
// work all arrive together. Without a kind and a fixed order, a long roadmap
// pushes the meeting and review cards off the 12-row first screen.
//
// The kind is read from the title prefix the routines already write, so this
// needs no schema change and no extra API or Redis call: everything here is a
// pure function over a list the panel already holds. Order of operations is
// fixed: filter → sort → truncate. Truncating before filtering would drop cards
// the filter asked for, and sorting after the slice would only reorder a page.
import type { OfficeTaskRef } from '@agent-room/shared';

/** What kind of work a card is, decided by its title prefix. */
export type WorkKind = 'meeting' | 'routine' | 'roadmap' | 'general';

/** A kind filter chip. `all` is the reset, and is the first thing shown. */
export type WorkKindFilter = 'all' | WorkKind;

/** The chips, in the order they are drawn. */
export const WORK_KIND_FILTERS: WorkKindFilter[] = ['all', 'meeting', 'routine', 'roadmap', 'general'];

/** The kinds that carry a badge, in the same order as the chips. */
export const WORK_KINDS: WorkKind[] = ['meeting', 'routine', 'roadmap', 'general'];

/** How many cards the first screen shows before "show all". */
export const WORK_PAGE_SIZE = 12;

const MEETING_PREFIXES = ['[11시 회의', '[16시 회의', '[자율 회의'];
const ROUTINE_PREFIXES = ['[정기임무'];
const ROADMAP_PREFIXES = ['[로드맵'];

function hasPrefix(title: string, prefixes: string[]): boolean {
  const text = typeof title === 'string' ? title.trimStart() : '';
  return prefixes.some(prefix => text.startsWith(prefix));
}

/**
 * The kind of a card, from the prefix its creator wrote. Anything unmatched —
 * including a title with no prefix at all — is ordinary work, so an unknown
 * convention never hides a card behind a chip that nobody can guess.
 */
export function workKindOf(title: string): WorkKind {
  if (hasPrefix(title, MEETING_PREFIXES)) return 'meeting';
  if (hasPrefix(title, ROUTINE_PREFIXES)) return 'routine';
  if (hasPrefix(title, ROADMAP_PREFIXES)) return 'roadmap';
  return 'general';
}

/**
 * Which band of the list a card belongs to.
 *
 * 0 — being worked or waiting for a review: these move today.
 * 1 — everything else still active (ordinary todo, paused, blocked, rejected).
 * 2 — a todo that needs the boss's approval, or a roadmap todo: real work, but
 *     it does not need attention this hour.
 */
export function workTier(task: OfficeTaskRef): number {
  if (task.state === 'in_progress' || task.state === 'awaiting_review') return 0;
  if (task.state === 'todo' && (task.requiresApproval || workKindOf(task.title) === 'roadmap')) return 2;
  return 1;
}

/** The cards that may appear on the open-work list at all. */
export function openWorkTasks(tasks: OfficeTaskRef[]): OfficeTaskRef[] {
  // `pending_approval` has its own panel above; listing it here as well would
  // both duplicate it and spend one of the twelve rows on it.
  return tasks.filter(task => task.state !== 'pending_approval');
}

/** Filter by kind, after dropping the cards the approvals panel owns. */
export function filterWorkTasks(tasks: OfficeTaskRef[], filter: WorkKindFilter): OfficeTaskRef[] {
  return openWorkTasks(tasks).filter(task => filter === 'all' || workKindOf(task.title) === filter);
}

/**
 * Sort into the bands above; inside a band the most recently touched card comes
 * first (`updatedAt`), and equal timestamps keep the order the server sent.
 */
export function sortWorkTasks(tasks: OfficeTaskRef[]): OfficeTaskRef[] {
  return tasks
    .map((task, index) => ({ task, index, tier: workTier(task) }))
    .sort((a, b) => a.tier - b.tier || (b.task.updatedAt ?? 0) - (a.task.updatedAt ?? 0) || a.index - b.index)
    .map(row => row.task);
}

/** How many open cards of each kind there are, for the chip counts. */
export function workKindCounts(tasks: OfficeTaskRef[]): Record<WorkKind, number> {
  const counts: Record<WorkKind, number> = { meeting: 0, routine: 0, roadmap: 0, general: 0 };
  for (const task of openWorkTasks(tasks)) counts[workKindOf(task.title)] += 1;
  return counts;
}

/**
 * The list the panel draws: filter, then sort, then truncate. `total` is the
 * filtered count, so the panel can say how many of them the page is hiding.
 */
export function boardWorkTasks(
  tasks: OfficeTaskRef[],
  filter: WorkKindFilter,
  showAll: boolean,
): { all: OfficeTaskRef[]; visible: OfficeTaskRef[]; total: number } {
  const all = sortWorkTasks(filterWorkTasks(tasks, filter));
  return { all, visible: showAll ? all : all.slice(0, WORK_PAGE_SIZE), total: all.length };
}
