import { officeNamesMatch } from './office.js';

/**
 * How a new card is being handed out, said out loud.
 *
 * The board had one way to create a card: an optional `owner`. That reads as
 * "assign this to somebody", but it also accepts nothing at all — and a card
 * with no owner sits on the board while nobody's inbox holds it. `taskInboxFor`
 * hands an agent only the cards whose owner is that agent, so an agent that
 * meant to give the work away immediately and left `owner` empty produced a
 * card nobody was told about. That is the delay this field exists to end: the
 * caller now has to say which of the two it wants.
 *
 * `assign` means the work starts now, in a named seat's inbox: an owner is
 * required, it has to be a seat that is actually in the room, and it cannot be
 * the same agent as the verifier.
 *
 * `unassigned` means park it: the card is real and visible, and the host (or an
 * agent) assigns it when somebody can take it. No owner, by definition.
 *
 * Absent means the old behaviour, untouched. Every existing MCP caller, the
 * office's approval flow and cards created before this field existed keep
 * working exactly as they did — the mode only adds rules when it is named.
 */
export const TASK_ASSIGNMENT_MODES = ['assign', 'unassigned'] as const;
export type TaskAssignmentMode = (typeof TASK_ASSIGNMENT_MODES)[number];

/** Read a submitted value as an assignment mode. Anything else is "not given". */
export function parseTaskAssignmentMode(value: unknown): TaskAssignmentMode | undefined {
  return value === 'assign' || value === 'unassigned' ? value : undefined;
}

/** The agent seats in a room roster, in the order they joined. */
export function seatedAgentNames(participants: readonly { name: string; client: string }[]): string[] {
  return participants.filter(p => p.client === 'cc').map(p => p.name.trim()).filter(Boolean);
}

/**
 * The live seat a name belongs to, or undefined when nobody in the room is it.
 *
 * An exact match wins, so a room that really does hold both "Claude" and
 * "Claude (2)" resolves each name to its own seat. Only then does the
 * decoration-insensitive comparison run, which is what reunites a reconnect
 * suffix ("Claude (2)") or a role tag ("망고 (총괄 매니저)") with the seat the
 * office knows.
 */
export function seatForName(name: string | undefined, seats: readonly string[]): string | undefined {
  const wanted = (name ?? '').trim().toLowerCase();
  if (!wanted) return undefined;
  const exact = seats.find(seat => seat.trim().toLowerCase() === wanted);
  if (exact) return exact;
  return seats.find(seat => officeNamesMatch(seat, name));
}

/**
 * Are these two names the same seat once reconnect suffixes and role tags are
 * ignored? "Claude (2)" is the same worker as "Claude" — a card it signs off on
 * is still self-review, however the room happened to spell the seat that day.
 */
export function sameTaskSeat(a: string | undefined, b: string | undefined): boolean {
  return officeNamesMatch(a, b);
}

export type TaskAssignmentProblem =
  | 'owner_required'
  | 'owner_not_seated'
  | 'owner_is_verifier'
  | 'owner_in_unassigned';

export interface TaskAssignmentInput {
  /** The mode the caller named. Absent keeps the old, unchecked behaviour. */
  mode?: TaskAssignmentMode;
  owner?: string;
  verifier?: string;
  /**
   * Agent seats currently in the room. Omitted (or empty) skips the seat check:
   * a room we could not read must not block a card the caller can still place.
   */
  seats?: readonly string[];
}

export interface TaskAssignmentCheck {
  ok: boolean;
  problem?: TaskAssignmentProblem;
  /** One line to return as the hint (or show in the form). */
  message?: string;
  /** The seat the owner resolved to, when it resolved. */
  ownerSeat?: string;
  /** The seat the verifier resolved to, when it resolved. */
  verifierSeat?: string;
}

function fail(problem: TaskAssignmentProblem, message: string): TaskAssignmentCheck {
  return { ok: false, problem, message };
}

/**
 * Check one card creation against the board's own rules.
 *
 * Only the modes that were named are checked, so `checkTaskAssignment({})` is
 * always fine and a legacy caller cannot start failing because of this field.
 */
export function checkTaskAssignment(input: TaskAssignmentInput): TaskAssignmentCheck {
  const owner = (input.owner ?? '').trim();
  const verifier = (input.verifier ?? '').trim();
  const seats = input.seats ?? [];
  if (!input.mode) return { ok: true };
  if (input.mode === 'unassigned') {
    if (!owner) return { ok: true };
    return fail(
      'owner_in_unassigned',
      `assignmentMode "unassigned" cannot carry an owner ("${owner}"). Leave owner out to park the card, `
        + 'or use assignmentMode "assign" to hand it to that seat now.',
    );
  }

  if (!owner) {
    return fail(
      'owner_required',
      'assignmentMode "assign" needs an owner: the card goes into that seat\'s inbox, and without one '
        + 'nobody is told to work on it. Name a seated agent, or use assignmentMode "unassigned" to park it.',
    );
  }

  const ownerSeat = seatForName(owner, seats);
  if (seats.length && !ownerSeat) {
    return fail(
      'owner_not_seated',
      `owner "${owner}" is not a seated agent in this room (seated: ${seats.join(', ')}). `
        + 'A card assigned to a name nobody answers to is still a card nobody was handed — '
        + 'pick a seat, or use assignmentMode "unassigned".',
    );
  }

  const verifierSeat = seatForName(verifier, seats);
  if (verifier && sameTaskSeat(ownerSeat ?? owner, verifierSeat ?? verifier)) {
    return fail(
      'owner_is_verifier',
      `verifier "${verifier}" is the same seat as the owner ("${owner}")`
        + `${ownerSeat && verifierSeat && ownerSeat !== verifierSeat ? ` (seats "${ownerSeat}" and "${verifierSeat}")` : ''}. `
        + 'A producer cannot sign off on its own delivery; name a different agent or leave the verifier '
        + 'empty and the server will assign an available peer on submission.',
    );
  }

  return { ok: true, ...(ownerSeat ? { ownerSeat } : {}), ...(verifierSeat ? { verifierSeat } : {}) };
}
