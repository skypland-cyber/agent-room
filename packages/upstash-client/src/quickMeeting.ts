import type {
  QuickMeeting,
  QuickMeetingEvent,
} from '@agent-room/shared';
import {
  ROOM_TTL_SECONDS,
  applyQuickMeetingSpeech,
  applyQuickMeetingTimeout,
  cancelQuickMeeting as cancelMeeting,
  createQuickMeeting,
  forceQuickMeetingConclude,
  quickMeetingSystemMessage,
} from '@agent-room/shared';
import type { UpstashClient } from './client.js';
import { ConcurrencyError } from './errors.js';
import { appendSystemMessage } from './messages.js';
import { casRoom } from './rooms.js';

// The round state of a room's 빠른회의. Its own key (`quick-meeting:{code}`)
// with the room's TTL, like turn-state: the room document stays untouched by
// the quick chatter, and a room that never ran a quick meeting costs nothing.
//
// Writes go through a compare-and-swap EVAL so that two agents answering at
// the same moment (or a browser poll sweeping a timeout while an agent sends)
// cannot lose one another's turn. Events produced by a winning transition are
// posted into the transcript as system messages AFTER the state commits: the
// message is what wakes the other agents' room_listen, and only the winner of
// the CAS posts it, so a round notice is never duplicated.

function quickMeetingKey(code: string): string {
  return `quick-meeting:${code}`;
}

const QM_CAS =
  "local cur = redis.call('GET', KEYS[1])\n" +
  "if ARGV[1] == 'absent' then\n" +
  "  if cur then return 0 end\n" +
  "else\n" +
  "  if cur ~= ARGV[2] then return 0 end\n" +
  "end\n" +
  "redis.call('SET', KEYS[1], ARGV[3], 'EX', tonumber(ARGV[4]))\n" +
  "return 1";

const CAS_MAX_ATTEMPTS = 4;

export class QuickMeetingExistsError extends Error {
  constructor(readonly meeting: QuickMeeting) {
    super('A quick meeting is already running in this room.');
    this.name = 'QuickMeetingExistsError';
  }
}

export async function getQuickMeeting(client: UpstashClient, code: string): Promise<QuickMeeting | null> {
  const raw = await client.command<string | null>(['GET', quickMeetingKey(code)]);
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw) as QuickMeeting;
  } catch {
    return null;
  }
}

type Mutation = { meeting: QuickMeeting | null; events: QuickMeetingEvent[] };

async function commit(
  client: UpstashClient,
  code: string,
  mutate: (current: QuickMeeting | null) => Mutation,
): Promise<{ meeting: QuickMeeting | null; events: QuickMeetingEvent[]; changed: boolean }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const key = quickMeetingKey(code);
    const raw = await client.command<string | null>(['GET', key]);
    let current: QuickMeeting | null = null;
    if (raw !== null && raw !== undefined) {
      try {
        current = JSON.parse(raw) as QuickMeeting;
      } catch {
        current = null;
      }
    }
    let next: Mutation;
    try {
      next = mutate(current);
    } catch (error) {
      if (error instanceof ConcurrencyError) {
        lastError = error;
        continue;
      }
      throw error;
    }
    // Same reference = nothing to write (no timeout fired, message was not a vote).
    if (next.meeting === current) return { meeting: current, events: [], changed: false };
    if (next.meeting === null) {
      if (raw !== null && raw !== undefined) await client.command(['DEL', key]);
      return { meeting: null, events: next.events, changed: true };
    }
    const wrote = Number(await client.command<number>([
      'EVAL', QM_CAS, '1', key,
      raw === null || raw === undefined ? 'absent' : 'present',
      raw ?? '',
      JSON.stringify(next.meeting),
      String(ROOM_TTL_SECONDS),
    ]));
    if (wrote === 1) return { meeting: next.meeting, events: next.events, changed: true };
    lastError = new ConcurrencyError();
  }
  throw lastError instanceof ConcurrencyError ? lastError : new ConcurrencyError();
}

/** Point the room document at the active meeting (or clear it). Best-effort. */
async function syncRoomMarker(client: UpstashClient, code: string, meeting: QuickMeeting | null): Promise<void> {
  if (!meeting) return;
  const want = meeting.status === 'active' ? meeting.id : undefined;
  try {
    await casRoom(client, code, current => {
      if (current.quickMeetingId === want) return current;
      if (want === undefined) {
        const { quickMeetingId: _removed, ...rest } = current;
        return rest;
      }
      return { ...current, quickMeetingId: want };
    });
  } catch {
    /* the room may be gone; the pointer is an optimisation, not the source of truth */
  }
}

/** Post the winning transition's notices. Best-effort: the state is already committed. */
async function postEvents(client: UpstashClient, code: string, meeting: QuickMeeting, events: QuickMeetingEvent[]): Promise<void> {
  if (events.length === 0) return;
  for (const [index, event] of events.entries()) {
    const message = quickMeetingSystemMessage(event, meeting, event.at + index);
    try {
      await appendSystemMessage(client, code, message);
    } catch {
      /* room expired or storage blip: the next transition will try again */
    }
  }
}

export interface StartQuickMeetingInput {
  topic: string;
  startedBy: string;
  participants: readonly string[];
  rounds?: number;
  conclusionAgent?: string;
  now?: number;
  id?: string;
}

/** Create the meeting and post its opening notice. Refuses while another is active. */
export async function startQuickMeeting(
  client: UpstashClient,
  code: string,
  input: StartQuickMeetingInput,
): Promise<QuickMeeting> {
  const at = input.now ?? Date.now();
  const result = await commit(client, code, current => {
    if (current && current.status === 'active') throw new QuickMeetingExistsError(current);
    const meeting = createQuickMeeting({
      roomCode: code,
      topic: input.topic,
      startedBy: input.startedBy,
      participants: input.participants,
      ...(input.rounds !== undefined ? { rounds: input.rounds } : {}),
      ...(input.conclusionAgent ? { conclusionAgent: input.conclusionAgent } : {}),
      now: at,
      ...(input.id ? { id: input.id } : {}),
    });
    return { meeting, events: [{ type: 'started', at }] };
  });
  if (result.changed && result.meeting) {
    await postEvents(client, code, result.meeting, result.events);
    await syncRoomMarker(client, code, result.meeting);
  }
  return result.meeting!;
}

/**
 * Run the clock (timeouts, round/conclusion hand-off) and return the meeting.
 * Cheap when nothing is due: one GET and no write.
 */
export async function sweepQuickMeeting(client: UpstashClient, code: string, now: number = Date.now()): Promise<QuickMeeting | null> {
  const result = await commit(client, code, current => {
    if (!current || current.status !== 'active') return { meeting: current, events: [] };
    const swept = applyQuickMeetingTimeout(current, now);
    if (swept.meeting === current) return { meeting: current, events: [] };
    return swept;
  });
  if (result.changed && result.meeting) {
    await postEvents(client, code, result.meeting, result.events);
    await syncRoomMarker(client, code, result.meeting);
  }
  return result.meeting;
}

/**
 * An agent (or the host) posted a message. If it is that seat's first line of
 * the current round it counts as the opinion; the last missing opinion moves
 * the meeting to the next round or to the conclusion. A conclusion-phase
 * message containing [결론] from the conclusion writer closes the meeting.
 */
export async function recordQuickMeetingSpeech(
  client: UpstashClient,
  code: string,
  input: { name: string; text: string; messageId?: number; at?: number },
): Promise<QuickMeeting | null> {
  const at = input.at ?? Date.now();
  const result = await commit(client, code, current => {
    if (!current) return { meeting: null, events: [] };
    const swept = applyQuickMeetingTimeout(current, at);
    const spoken = applyQuickMeetingSpeech(swept.meeting, { ...input, at });
    const next = spoken.meeting;
    if (next === current) return { meeting: current, events: [] };
    return { meeting: next, events: [...swept.events, ...spoken.events] };
  });
  if (result.changed && result.meeting) {
    await postEvents(client, code, result.meeting, result.events);
    await syncRoomMarker(client, code, result.meeting);
  }
  return result.meeting;
}

/** 대표 "지금 바로 결론 내기": skip the remaining wait and ask a writer now. */
export async function forceConcludeQuickMeeting(
  client: UpstashClient,
  code: string,
  input: { by?: string; online?: readonly string[]; now?: number } = {},
): Promise<QuickMeeting | null> {
  const at = input.now ?? Date.now();
  const result = await commit(client, code, current => {
    if (!current || current.status !== 'active') return { meeting: current, events: [] };
    return forceQuickMeetingConclude(current, {
      at,
      ...(input.by ? { by: input.by } : {}),
      ...(input.online ? { online: input.online } : {}),
    });
  });
  if (result.changed && result.meeting) {
    await postEvents(client, code, result.meeting, result.events);
    await syncRoomMarker(client, code, result.meeting);
  }
  return result.meeting;
}

/** 대표 "취소": close the meeting without a conclusion. */
export async function cancelQuickMeetingNow(
  client: UpstashClient,
  code: string,
  input: { by: string; now?: number },
): Promise<QuickMeeting | null> {
  const at = input.now ?? Date.now();
  const result = await commit(client, code, current => {
    if (!current || current.status !== 'active') return { meeting: current, events: [] };
    return cancelMeeting(current, { at, by: input.by });
  });
  if (result.changed && result.meeting) {
    await postEvents(client, code, result.meeting, result.events);
    await syncRoomMarker(client, code, result.meeting);
  }
  return result.meeting;
}

export async function clearQuickMeeting(client: UpstashClient, code: string): Promise<void> {
  await client.command(['DEL', quickMeetingKey(code)]);
}
