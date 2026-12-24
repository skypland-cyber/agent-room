// 빠른회의 (quick meeting) — one chat line from the boss, a short structured
// discussion by the AI seats that are already in the room, and a conclusion
// written by one of them.
//
// The flow this replaces is a Slack thread the boss shared: the boss writes
// "빠른회의, 주제", four assistants answer twice each, and one of them writes the
// final summary. Agent Room already has the room, the seats, the MCP listen
// loop and the transcript; this module is only the round state that tells each
// seat when it is its turn and who writes the closing [결론].
//
// No model is called here. The external AIs connected through MCP do the
// talking; the server only keeps the clock, the order and the deadline so an
// offline AI can never hold the meeting open forever.
import type { ClientKind, Message, SystemEventType } from './types.js';
import { officeNamesMatch } from './office.js';

export const QUICK_MEETING_DEFAULT_ROUNDS = 2;
export const QUICK_MEETING_MIN_ROUNDS = 1;
export const QUICK_MEETING_MAX_ROUNDS = 2;
/** How long one discussion round waits for the still-silent participants. */
export const QUICK_MEETING_ROUND_TIMEOUT_MS = 120_000;
/** How long the conclusion writer gets before the meeting hands the pen on. */
export const QUICK_MEETING_CONCLUSION_TIMEOUT_MS = 180_000;
export const QUICK_MEETING_DEFAULT_CONCLUSION_AGENT = 'Claude';
export const QUICK_MEETING_FALLBACK_CONCLUSION_AGENT = '망고';
export const QUICK_MEETING_CONCLUSION_TAG = '[결론]';
export const QUICK_MEETING_MAX_TOPIC = 200;
export const QUICK_MEETING_MAX_PARTICIPANTS = 12;

export type QuickMeetingPhase = 'discussion' | 'conclusion';
export type QuickMeetingStatus = 'active' | 'concluded' | 'cancelled';
export type QuickMeetingEntryStatus = 'pending' | 'spoke' | 'skipped';

export interface QuickMeetingEntry {
  round: number;
  name: string;
  status: QuickMeetingEntryStatus;
  at?: number;
  messageId?: number;
}

export interface QuickMeeting {
  id: string;
  roomCode: string;
  topic: string;
  status: QuickMeetingStatus;
  phase: QuickMeetingPhase;
  /** Configured number of rounds (1–2). */
  rounds: number;
  /** Current round, 1-based. Stops on the last round once phase is conclusion. */
  round: number;
  startedAt: number;
  startedBy: string;
  /** AI seats (cc participants) that take part, in room roster order. */
  participants: string[];
  entries: QuickMeetingEntry[];
  /** Who writes [결론] now. */
  conclusionAgent: string;
  /** Who may write it, in the order they will be asked. */
  conclusionCandidates: string[];
  /** Candidates already asked and silent (or skipped by the boss). */
  conclusionTried: string[];
  awaitingOwner?: boolean;
  concludedBy?: string;
  concludedAt?: number;
  cancelledBy?: string;
  cancelledAt?: number;
  roundDeadlineAt?: number;
  conclusionDeadlineAt?: number;
  lastSpeaker?: string;
  updatedAt: number;
  version: number;
}

export type QuickMeetingEvent =
  | { type: 'started'; at: number }
  | { type: 'round_started'; round: number; at: number; skipped?: string[] }
  | { type: 'conclusion_requested'; by: string; at: number; reason: 'rounds_done' | 'timeout' | 'owner'; from?: string; skipped?: string[] }
  | { type: 'conclusion_fallback'; from: string; to: string; at: number }
  | { type: 'needs_owner'; at: number }
  | { type: 'concluded'; by: string; at: number }
  | { type: 'cancelled'; by: string; at: number };

export interface QuickMeetingTransition {
  meeting: QuickMeeting;
  events: QuickMeetingEvent[];
}

export function quickMeetingRounds(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return QUICK_MEETING_DEFAULT_ROUNDS;
  const whole = Math.trunc(n);
  if (whole < QUICK_MEETING_MIN_ROUNDS) return QUICK_MEETING_MIN_ROUNDS;
  if (whole > QUICK_MEETING_MAX_ROUNDS) return QUICK_MEETING_MAX_ROUNDS;
  return whole;
}

/**
 * The AI seats a quick meeting can ask: cc participants that are allowed to
 * speak, in room roster order, without duplicate names.
 */
export function quickMeetingSeats(
  participants: readonly { name: string; client: ClientKind; canSpeak?: boolean }[],
): string[] {
  const names: string[] = [];
  for (const person of participants) {
    if (person.client !== 'cc' || person.canSpeak === false) continue;
    if (names.some(existing => officeNamesMatch(existing, person.name))) continue;
    names.push(person.name);
    if (names.length >= QUICK_MEETING_MAX_PARTICIPANTS) break;
  }
  return names;
}

function cleanTopic(value: string): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, QUICK_MEETING_MAX_TOPIC);
}

function uniqueNames(names: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of names) {
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!name) continue;
    if (out.some(existing => officeNamesMatch(existing, name))) continue;
    out.push(name);
    if (out.length >= QUICK_MEETING_MAX_PARTICIPANTS) break;
  }
  return out;
}

/**
 * `빠른회의, 주제` / `빠른회의: 주제` / `quick meeting, topic` — the one-line
 * trigger. An optional "1라운드"/"2라운드" right after the keyword sets the
 * round count. A sentence that merely starts with the word without a separator
 * ("빠른회의는 어땠어?") is ordinary chat, not a command.
 */
export function parseQuickMeetingCommand(text: string): { topic: string; rounds?: number } | null {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return null;
  const match = /^(?:빠른회의|quick\s*meeting|quickmeeting)(?:\s+(\d)\s*라운드)?\s*(?:[,:：]\s*|\s+)([\s\S]+)$/i.exec(trimmed);
  if (!match) return null;
  const topic = cleanTopic(match[2] ?? '');
  if (!topic) return null;
  const explicit = match[1] ? Number(match[1]) : undefined;
  const rounds = explicit !== undefined && explicit >= QUICK_MEETING_MIN_ROUNDS && explicit <= QUICK_MEETING_MAX_ROUNDS
    ? explicit : undefined;
  return { topic, ...(rounds !== undefined ? { rounds } : {}) };
}

/**
 * Order in which the conclusion pen is offered: the preferred writer (Claude
 * by default), then 망고 as the office's own fallback, then whichever AI seats
 * are in the room. Only names actually seated can be chosen.
 */
export function quickMeetingConclusionCandidates(participants: readonly string[], preferred?: string): string[] {
  const seats = uniqueNames(participants);
  const out: string[] = [];
  const tryAdd = (candidate?: string) => {
    if (!candidate) return;
    const found = seats.find(name => officeNamesMatch(name, candidate));
    if (found && !out.includes(found)) out.push(found);
  };
  tryAdd(preferred || QUICK_MEETING_DEFAULT_CONCLUSION_AGENT);
  tryAdd(QUICK_MEETING_FALLBACK_CONCLUSION_AGENT);
  seats.forEach(name => tryAdd(name));
  return out;
}

export function createQuickMeeting(input: {
  id?: string;
  roomCode: string;
  topic: string;
  startedBy: string;
  participants: readonly string[];
  rounds?: number;
  conclusionAgent?: string;
  now: number;
}): QuickMeeting {
  const topic = cleanTopic(input.topic);
  const participants = uniqueNames(input.participants);
  if (!topic) throw new Error('빠른회의 주제를 입력해 주세요.');
  if (participants.length === 0) throw new Error('빠른회의에 참여할 AI가 이 방에 없습니다.');
  const rounds = quickMeetingRounds(input.rounds);
  const candidates = quickMeetingConclusionCandidates(participants, input.conclusionAgent);
  const conclusionAgent = candidates[0] ?? participants[0]!;
  return {
    id: input.id ?? `qm_${input.now.toString(36)}`,
    roomCode: input.roomCode,
    topic,
    status: 'active',
    phase: 'discussion',
    rounds,
    round: 1,
    startedAt: input.now,
    startedBy: input.startedBy,
    participants,
    entries: participants.map(name => ({ round: 1, name, status: 'pending' as const })),
    conclusionAgent,
    conclusionCandidates: candidates,
    conclusionTried: [],
    roundDeadlineAt: input.now + QUICK_MEETING_ROUND_TIMEOUT_MS,
    updatedAt: input.now,
    version: 1,
  };
}

function currentEntry(meeting: QuickMeeting, name: string, round: number = meeting.round): QuickMeetingEntry | undefined {
  return meeting.entries.find(entry => entry.round === round && officeNamesMatch(entry.name, name));
}

function advanceAfterRound(meeting: QuickMeeting, at: number, skipped: string[]): QuickMeetingTransition {
  if (meeting.round < meeting.rounds) {
    const round = meeting.round + 1;
    const entries = [
      ...meeting.entries,
      ...meeting.participants.map(name => ({ round, name, status: 'pending' as const })),
    ];
    const next: QuickMeeting = {
      ...meeting,
      round,
      entries,
      roundDeadlineAt: at + QUICK_MEETING_ROUND_TIMEOUT_MS,
      updatedAt: at,
      version: meeting.version + 1,
    };
    return {
      meeting: next,
      events: [{ type: 'round_started', round, at, ...(skipped.length > 0 ? { skipped } : {}) }],
    };
  }
  const next: QuickMeeting = {
    ...meeting,
    phase: 'conclusion',
    awaitingOwner: false,
    roundDeadlineAt: undefined,
    conclusionDeadlineAt: at + QUICK_MEETING_CONCLUSION_TIMEOUT_MS,
    updatedAt: at,
    version: meeting.version + 1,
  };
  return {
    meeting: next,
    events: [{
      type: 'conclusion_requested',
      by: meeting.conclusionAgent,
      at,
      reason: skipped.length > 0 ? 'timeout' : 'rounds_done',
      ...(skipped.length > 0 ? { skipped } : {}),
    }],
  };
}

/** One seat posted a message. Counts only the first substantive line of the current round. */
export function applyQuickMeetingSpeech(
  meeting: QuickMeeting,
  input: { name: string; text: string; messageId?: number; at: number },
): QuickMeetingTransition {
  const unchanged = { meeting, events: [] as QuickMeetingEvent[] };
  if (meeting.status !== 'active') return unchanged;
  if (meeting.phase === 'conclusion') {
    if (!officeNamesMatch(meeting.conclusionAgent, input.name)) return unchanged;
    if (!(input.text ?? '').includes(QUICK_MEETING_CONCLUSION_TAG)) return unchanged;
    const next: QuickMeeting = {
      ...meeting,
      status: 'concluded',
      concludedBy: meeting.conclusionAgent,
      concludedAt: input.at,
      awaitingOwner: false,
      conclusionDeadlineAt: undefined,
      updatedAt: input.at,
      version: meeting.version + 1,
    };
    return { meeting: next, events: [{ type: 'concluded', by: meeting.conclusionAgent, at: input.at }] };
  }
  const entry = currentEntry(meeting, input.name);
  if (!entry || entry.status !== 'pending') return unchanged;
  const entries = meeting.entries.map(row => (row === entry
    ? { ...row, status: 'spoke' as const, at: input.at, ...(input.messageId !== undefined ? { messageId: input.messageId } : {}) }
    : row));
  const spoken: QuickMeeting = {
    ...meeting,
    entries,
    lastSpeaker: entry.name,
    updatedAt: input.at,
    version: meeting.version + 1,
  };
  const remaining = entries.filter(row => row.round === meeting.round && row.status === 'pending');
  if (remaining.length > 0) return { meeting: spoken, events: [] };
  return advanceAfterRound(spoken, input.at, []);
}

/**
 * The clock: skips participants who stayed silent past the round deadline,
 * moves to the next round or the conclusion, and hands the conclusion pen on
 * when its holder does not answer. Lazy — the next reader of the meeting
 * (chat poll, listen, send) runs it; there is no background timer to pay for.
 */
export function applyQuickMeetingTimeout(meeting: QuickMeeting, now: number): QuickMeetingTransition {
  const unchanged = { meeting, events: [] as QuickMeetingEvent[] };
  if (meeting.status !== 'active') return unchanged;
  if (meeting.phase === 'discussion'
      && meeting.roundDeadlineAt !== undefined && now >= meeting.roundDeadlineAt) {
    const silent = meeting.entries.filter(row => row.round === meeting.round && row.status === 'pending');
    const entries = meeting.entries.map(row => (row.round === meeting.round && row.status === 'pending'
      ? { ...row, status: 'skipped' as const, at: now } : row));
    const skipped = silent.map(row => row.name);
    const marked: QuickMeeting = { ...meeting, entries, updatedAt: now, version: meeting.version + 1 };
    return advanceAfterRound(marked, now, skipped);
  }
  if (meeting.phase === 'conclusion' && !meeting.awaitingOwner
      && meeting.conclusionDeadlineAt !== undefined && now >= meeting.conclusionDeadlineAt) {
    const tried = [...meeting.conclusionTried];
    if (!tried.some(name => officeNamesMatch(name, meeting.conclusionAgent))) tried.push(meeting.conclusionAgent);
    const nextAgent = meeting.conclusionCandidates.find(candidate => !tried.some(name => officeNamesMatch(name, candidate)));
    if (nextAgent) {
      const next: QuickMeeting = {
        ...meeting,
        conclusionAgent: nextAgent,
        conclusionTried: tried,
        conclusionDeadlineAt: now + QUICK_MEETING_CONCLUSION_TIMEOUT_MS,
        updatedAt: now,
        version: meeting.version + 1,
      };
      return { meeting: next, events: [{ type: 'conclusion_fallback', from: meeting.conclusionAgent, to: nextAgent, at: now }] };
    }
    const next: QuickMeeting = {
      ...meeting,
      conclusionTried: tried,
      awaitingOwner: true,
      conclusionDeadlineAt: undefined,
      updatedAt: now,
      version: meeting.version + 1,
    };
    return { meeting: next, events: [{ type: 'needs_owner', at: now }] };
  }
  return unchanged;
}

/** The boss pressed "지금 바로 결론 내기": stop waiting and ask for the conclusion now. */
export function forceQuickMeetingConclude(
  meeting: QuickMeeting,
  input: { at: number; by?: string; online?: readonly string[] },
): QuickMeetingTransition {
  const unchanged = { meeting, events: [] as QuickMeetingEvent[] };
  if (meeting.status !== 'active') return unchanged;
  const skipEntries = meeting.phase === 'discussion'
    ? meeting.entries.map(row => (row.round === meeting.round && row.status === 'pending'
      ? { ...row, status: 'skipped' as const, at: input.at } : row))
    : meeting.entries;
  const online = (input.online ?? []).filter(name => typeof name === 'string' && name.trim());
  let agent = meeting.conclusionAgent;
  let from: string | undefined;
  if (online.length > 0 && !online.some(name => officeNamesMatch(name, agent))) {
    const candidate = meeting.conclusionCandidates.find(name => online.some(seat => officeNamesMatch(seat, name)));
    if (candidate && !officeNamesMatch(candidate, agent)) {
      from = agent;
      agent = candidate;
    }
  }
  const retry = meeting.awaitingOwner === true;
  const tried = from
    ? [...meeting.conclusionTried.filter(name => !officeNamesMatch(name, from)), from]
    : meeting.conclusionTried;
  const next: QuickMeeting = {
    ...meeting,
    phase: 'conclusion',
    entries: skipEntries,
    conclusionAgent: agent,
    conclusionTried: retry ? (from ? [from] : []) : tried,
    awaitingOwner: false,
    roundDeadlineAt: undefined,
    conclusionDeadlineAt: input.at + QUICK_MEETING_CONCLUSION_TIMEOUT_MS,
    updatedAt: input.at,
    version: meeting.version + 1,
  };
  return {
    meeting: next,
    events: [{
      type: 'conclusion_requested',
      by: agent,
      at: input.at,
      reason: 'owner',
      ...(from ? { from } : {}),
    }],
  };
}

export function cancelQuickMeeting(meeting: QuickMeeting, input: { at: number; by: string }): QuickMeetingTransition {
  if (meeting.status !== 'active') return { meeting, events: [] };
  const next: QuickMeeting = {
    ...meeting,
    status: 'cancelled',
    cancelledBy: input.by,
    cancelledAt: input.at,
    awaitingOwner: false,
    roundDeadlineAt: undefined,
    conclusionDeadlineAt: undefined,
    updatedAt: input.at,
    version: meeting.version + 1,
  };
  return { meeting: next, events: [{ type: 'cancelled', by: input.by, at: input.at }] };
}

/** What the office screen shows for one participant of the active meeting. */
export interface QuickMeetingParticipantState {
  name: string;
  /** Status in each round so far (index 0 = round 1). */
  rounds: QuickMeetingEntryStatus[];
  /** Status in the round being discussed now (or the last one, if concluded). */
  current: QuickMeetingEntryStatus;
  spokeCount: number;
  isConclusionAgent: boolean;
}

export function quickMeetingParticipants(meeting: QuickMeeting): QuickMeetingParticipantState[] {
  return meeting.participants.map(name => {
    const rows = meeting.entries.filter(entry => officeNamesMatch(entry.name, name));
    const rounds: QuickMeetingEntryStatus[] = [];
    for (let round = 1; round <= meeting.rounds; round++) {
      const row = rows.find(entry => entry.round === round);
      rounds.push(row?.status ?? 'pending');
    }
    const currentRow = rows.find(entry => entry.round === Math.min(meeting.round, meeting.rounds));
    return {
      name,
      rounds,
      current: currentRow?.status ?? 'pending',
      spokeCount: rounds.filter(status => status === 'spoke').length,
      isConclusionAgent: officeNamesMatch(name, meeting.conclusionAgent),
    };
  });
}

export type QuickMeetingAgentRole = 'speaker' | 'conclusion' | 'waiting' | 'listener';

/** What an MCP agent reads about the meeting in room_listen / room_send. */
export interface QuickMeetingAgentView {
  id: string;
  topic: string;
  status: QuickMeetingStatus;
  phase: QuickMeetingPhase;
  round: number;
  rounds: number;
  deadlineAt?: number;
  conclusionAgent: string;
  awaitingOwner?: boolean;
  concludedBy?: string;
  concludedAt?: number;
  cancelledAt?: number;
  participants: Array<{ name: string; roundStatus: QuickMeetingEntryStatus; spokeCount: number; isConclusionAgent: boolean }>;
  yourRole: QuickMeetingAgentRole;
  yourTurn: boolean;
  instruction?: string;
}

export function quickMeetingAgentView(meeting: QuickMeeting, name: string | undefined): QuickMeetingAgentView {
  const participants = quickMeetingParticipants(meeting);
  const active = meeting.status === 'active';
  const seat = name ? meeting.participants.find(person => officeNamesMatch(person, name)) : undefined;
  let yourRole: QuickMeetingAgentRole = 'listener';
  if (active && seat) {
    if (meeting.phase === 'discussion') {
      const row = currentEntry(meeting, seat);
      yourRole = row?.status === 'pending' ? 'speaker' : 'waiting';
    } else if (!meeting.awaitingOwner && officeNamesMatch(meeting.conclusionAgent, seat)) {
      yourRole = 'conclusion';
    } else {
      yourRole = 'waiting';
    }
  }
  const yourTurn = yourRole === 'speaker' || yourRole === 'conclusion';
  let instruction: string | undefined;
  if (active && seat) {
    if (yourRole === 'speaker') {
      instruction = `QUICK MEETING (빠른회의) round ${meeting.round}/${meeting.rounds} — topic: "${meeting.topic}". `
        + `YOUR TURN: post ONE short opinion (2–4 sentences) with room_send (name: "${seat}"). `
        + 'No tools, no task cards — just your view on the topic, saying briefly where you agree or disagree with opinions already posted. '
        + `Round ${meeting.round} closes when everyone has spoken or its timer ends; then the next round (or the conclusion) starts.`;
    } else if (yourRole === 'conclusion') {
      instruction = `QUICK MEETING (빠른회의) conclusion — topic: "${meeting.topic}". `
        + 'YOU write the conclusion. Use ONLY opinions actually posted in this room — do not invent anyone\'s view. '
        + `Send ONE room_send (name: "${seat}") whose text starts with ${QUICK_MEETING_CONCLUSION_TAG} and has four short parts: `
        + '핵심 결론 / 합의점 / 이견·리스크 / 다음 액션. Sending it closes the quick meeting.';
    } else if (meeting.phase === 'discussion') {
      instruction = `QUICK MEETING (빠른회의) "${meeting.topic}" — round ${meeting.round}/${meeting.rounds}. `
        + 'Not your turn right now (you already spoke this round, or you are not seated in it). Keep listening; the next round will arrive by room_listen.';
    } else {
      instruction = `QUICK MEETING (빠른회의) "${meeting.topic}" — ${meeting.conclusionAgent} is writing the ${QUICK_MEETING_CONCLUSION_TAG}. Keep listening.`;
    }
  }
  return {
    id: meeting.id,
    topic: meeting.topic,
    status: meeting.status,
    phase: meeting.phase,
    round: meeting.round,
    rounds: meeting.rounds,
    ...(active
      ? { deadlineAt: meeting.phase === 'conclusion' ? meeting.conclusionDeadlineAt : meeting.roundDeadlineAt }
      : {}),
    conclusionAgent: meeting.conclusionAgent,
    ...(meeting.awaitingOwner ? { awaitingOwner: true } : {}),
    ...(meeting.concludedBy ? { concludedBy: meeting.concludedBy } : {}),
    ...(meeting.concludedAt !== undefined ? { concludedAt: meeting.concludedAt } : {}),
    ...(meeting.cancelledAt !== undefined ? { cancelledAt: meeting.cancelledAt } : {}),
    participants: participants.map(person => ({
      name: person.name,
      roundStatus: person.current,
      spokeCount: person.spokeCount,
      isConclusionAgent: person.isConclusionAgent,
    })),
    yourRole,
    yourTurn,
    ...(instruction ? { instruction } : {}),
  };
}

/** Korean system line posted into the room for each transition. */
export function quickMeetingEventText(event: QuickMeetingEvent, meeting: QuickMeeting): string {
  switch (event.type) {
    case 'started':
      return [
        `⚡ 빠른회의 시작 — ${meeting.topic}`,
        `방식: ${meeting.rounds}라운드 · 참여 AI: ${meeting.participants.join(', ')} · 결론 담당: ${meeting.conclusionAgent}`,
        '참여 AI는 room_listen 안내를 받으면 room_send로 짧게 의견을 내고, 마지막에 결론 담당이 [결론]을 정리합니다. 대표님은 언제든 [지금 바로 결론 내기]·[취소]로 마칠 수 있습니다.',
      ].join('\n');
    case 'round_started':
      return [
        `⚡ 빠른회의 ${event.round}/${meeting.rounds}라운드 — ${meeting.topic}`,
        event.round >= 2
          ? '다른 AI의 의견을 보고 동의·반대·보완점을 짧게 한 번 더 말해 주세요.'
          : '주제에 대한 각자의 짧은 의견을 기다립니다.',
        ...(event.skipped?.length ? [`⏱ 응답 없음: ${event.skipped.join(', ')}`] : []),
      ].join('\n');
    case 'conclusion_requested': {
      const lines = [`✍️ 빠른회의 결론 단계 — ${event.by}가 지금까지 의견을 [결론]으로 정리합니다.`];
      if (event.reason === 'owner') lines.push('대표가 지금 바로 결론을 요청했습니다.');
      if (event.from) lines.push(`${event.from} 응답이 없어 ${event.by}가 결론을 맡습니다.`);
      if (event.skipped?.length) lines.push(`⏱ 응답 없음: ${event.skipped.join(', ')}`);
      lines.push('형식: [결론] 핵심 결론 / 합의점 / 이견·리스크 / 다음 액션');
      return lines.join('\n');
    }
    case 'conclusion_fallback':
      return `⏱ ${event.from} 응답이 없어 결론 담당을 ${event.to}로 바꿉니다.`;
    case 'needs_owner':
      return '⏱ 결론 담당 AI가 모두 응답하지 않았습니다. 대표님이 [지금 바로 결론 내기]를 다시 누르거나 [취소]해 주세요.';
    case 'concluded':
      return `✅ 빠른회의 완료 — ${event.by}가 [결론]을 정리했습니다.`;
    case 'cancelled':
      return `⛔ 빠른회의 취소 — ${meeting.topic}`;
  }
}

export function quickMeetingSystemMessage(event: QuickMeetingEvent, meeting: QuickMeeting, id: number = event.at): Message {
  const eventType: SystemEventType = 'quick_meeting';
  return {
    id,
    type: 'sys',
    name: '빠른회의',
    role: 'system',
    color: '#7C3AED',
    initials: '⚡',
    client: 'web' as ClientKind,
    time: event.at,
    text: quickMeetingEventText(event, meeting),
    metadata: { eventType },
  };
}
