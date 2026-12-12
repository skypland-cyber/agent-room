import {
  PRESENCE_DISCONNECTED_MS,
  PRESENCE_STALE_MS,
  officeNamesMatch,
  type Participant,
  type Task,
} from '@agent-room/shared';

/**
 * What a seat is doing, as far as this room can tell.
 *
 * Two sources, deliberately kept apart from either caller:
 *
 *   - the roster, which knows when a seat was last heard from (`lastSeenAt`)
 *     and whether it is sitting in a listen window right now (`listenUntil`);
 *   - the board, which knows what card the seat is holding, if any.
 *
 * The People list has read the first half for a while; the new-card form now
 * reads both, because "who do I hand this to" is the same question as "is that
 * seat even there, and is it already busy". One rule set, two views.
 */

export type SeatStatusKind = 'working' | 'reviewing' | 'listening' | 'online' | 'idle' | 'disconnected';

export interface SeatStatus {
  kind: SeatStatusKind;
  /** Short word for the row: Working, Listening, Offline… */
  label: string;
  /** What it is working on, or why it looks idle. Empty when obvious. */
  detail: string;
  /** Text tone for the row. */
  className: string;
  /** Dot colour beside the label. */
  dotClassName: string;
  /** When this seat was last heard from, epoch ms. */
  lastSeenAt: number;
}

/**
 * Presence from the roster alone — kept exactly as the People list has always
 * shown it, so that list does not change meaning in this pass.
 */
export function participantPresence(p: Participant, now: number): SeatStatus {
  if (p.listenUntil && p.listenUntil > now) {
    return {
      kind: 'listening',
      label: 'Listening now',
      detail: '',
      className: 'text-emerald-700',
      dotClassName: 'bg-emerald-500',
      lastSeenAt: p.lastSeenAt,
    };
  }

  if (now - p.lastSeenAt <= PRESENCE_STALE_MS) {
    return {
      kind: 'online',
      label: 'Online',
      detail: '',
      className: 'text-blue-700',
      dotClassName: 'bg-blue-500',
      lastSeenAt: p.lastSeenAt,
    };
  }

  // Past 5 minutes silent → almost certainly disconnected. Most common cause:
  // a CLI agent (Cursor / Claude Code / Codex) was terminated by the user
  // without calling room_leave, so the participant row stays in the room
  // forever. The "Disconnected" label is a hint to the host that this
  // participant is unlikely to come back, paired with the always-visible
  // kick button so they can clean up in one click.
  if (now - p.lastSeenAt > PRESENCE_DISCONNECTED_MS) {
    return {
      kind: 'disconnected',
      label: 'Disconnected',
      detail: p.client === 'cc' ? 'host can remove' : '',
      className: 'text-ink-faint',
      dotClassName: 'bg-slate-400',
      lastSeenAt: p.lastSeenAt,
    };
  }

  return {
    kind: 'idle',
    label: 'Idle',
    detail: p.client === 'cc' ? 'not listening' : '',
    className: 'text-ink-faint',
    dotClassName: 'bg-slate-300',
    lastSeenAt: p.lastSeenAt,
  };
}

/**
 * The card this seat is holding right now, if any.
 *
 * Names on the board are decorated the same way roster names are ("Claude (2)",
 * "망고 (총괄 매니저)"), so they are matched on the seat, not the string. A seat
 * with a review queued is reviewing before it is working: that review is
 * blocking somebody else's card, and the board lists verifier work first for
 * the same reason.
 */
function heldBySeat(tasks: readonly Task[], seatName: string): { kind: 'reviewing' | 'working'; id: string } | undefined {
  const matches = (who?: string) => Boolean(who && officeNamesMatch(who, seatName));
  const review = tasks.find(t => t.state === 'awaiting_review' && matches(t.verifier));
  if (review) return { kind: 'reviewing', id: review.id };
  const work = tasks.find(t => (t.state === 'in_progress' || t.state === 'rejected') && matches(t.owner));
  if (work) return { kind: 'working', id: work.id };
  return undefined;
}

/**
 * The seat's status for the purposes of handing it work: what the roster says,
 * overlaid with the card it is holding — but only while the seat is actually
 * here. A dead seat that left a card in progress is offline, not working; the
 * same order the office floor uses.
 */
export function seatStatus(p: Participant, now: number, tasks: readonly Task[] = []): SeatStatus {
  const base = participantPresence(p, now);
  if (base.kind === 'disconnected') return base;
  const held = heldBySeat(tasks, p.name);
  if (held?.kind === 'reviewing') {
    return { ...base, kind: 'reviewing', label: 'Reviewing', detail: held.id };
  }
  if (held?.kind === 'working') {
    return { ...base, kind: 'working', label: 'Working', detail: held.id };
  }
  return base;
}

/** True when the seat is here and able to pick work up right away. */
export function seatIsFree(status: SeatStatus): boolean {
  return status.kind === 'idle' || status.kind === 'listening' || status.kind === 'online';
}

/**
 * "just now", "4 min ago", "2 h ago", "3 d ago" — the last time the seat was
 * heard from, at a precision that does not overstate what a stamp means.
 */
export function lastCheckedLabel(lastSeenAt: number | undefined, now: number): string {
  if (typeof lastSeenAt !== 'number' || !Number.isFinite(lastSeenAt) || lastSeenAt <= 0) return 'never seen';
  const age = Math.max(0, now - lastSeenAt);
  if (age < 60_000) return 'just now';
  const minutes = Math.round(age / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} d ago`;
}

/** Is this name the same seat as that one, reconnect suffix and all? */
export function sameSeat(a: string | undefined, b: string | undefined): boolean {
  return officeNamesMatch(a, b);
}
