import { describe, expect, it } from 'vitest';
import {
  QUICK_MEETING_CONCLUSION_TIMEOUT_MS,
  QUICK_MEETING_ROUND_TIMEOUT_MS,
  applyQuickMeetingSpeech,
  applyQuickMeetingTimeout,
  cancelQuickMeeting,
  createQuickMeeting,
  forceQuickMeetingConclude,
  parseQuickMeetingCommand,
  quickMeetingAgentView,
  quickMeetingConclusionCandidates,
  quickMeetingEventText,
  quickMeetingParticipants,
  quickMeetingSeats,
} from './quickMeeting.js';

const T0 = 1_800_000_000_000;

function meeting(over: Partial<Parameters<typeof createQuickMeeting>[0]> = {}) {
  return createQuickMeeting({
    roomCode: 'AAA-BBB-CCC',
    topic: '새 상세페이지 문구 방향',
    startedBy: 'Owner',
    participants: ['Claude', 'ChatGPT', 'Codex', '망고'],
    now: T0,
    ...over,
  });
}

describe('빠른회의 trigger', () => {
  it('reads 빠른회의, 주제 and 빠른회의: 주제', () => {
    expect(parseQuickMeetingCommand('빠른회의, 새 상품 상세페이지 방향')).toEqual({ topic: '새 상품 상세페이지 방향' });
    expect(parseQuickMeetingCommand('빠른회의: 상패 납기')).toEqual({ topic: '상패 납기' });
    expect(parseQuickMeetingCommand('  빠른회의,  주제   정리  ')).toEqual({ topic: '주제 정리' });
  });

  it('accepts an explicit 1~2 round count and English alias', () => {
    expect(parseQuickMeetingCommand('빠른회의 1라운드, 상패 납기')).toEqual({ topic: '상패 납기', rounds: 1 });
    expect(parseQuickMeetingCommand('빠른회의 2라운드: 블로그 14탄')).toEqual({ topic: '블로그 14탄', rounds: 2 });
    expect(parseQuickMeetingCommand('Quick meeting, pricing check')).toEqual({ topic: 'pricing check' });
    // 0 or 3 rounds is not a valid override: fall back to the default rounds.
    expect(parseQuickMeetingCommand('빠른회의 3라운드, 주제')).toEqual({ topic: '주제' });
  });

  it('leaves ordinary chat alone', () => {
    expect(parseQuickMeetingCommand('빠른회의는 어땠어?')).toBeNull();
    expect(parseQuickMeetingCommand('오늘 회의 주제')).toBeNull();
    expect(parseQuickMeetingCommand('')).toBeNull();
    expect(parseQuickMeetingCommand('빠른회의,')).toBeNull();
  });
});

describe('빠른회의 participants and conclusion writer', () => {
  it('asks only unmuted cc seats', () => {
    expect(quickMeetingSeats([
      { name: 'Owner', client: 'web' },
      { name: 'Claude', client: 'cc' },
      { name: 'Muted', client: 'cc', canSpeak: false },
      { name: 'Claude (2)', client: 'cc' },
      { name: '망고 (총괄)', client: 'cc' },
    ])).toEqual(['Claude', '망고 (총괄)']);
  });

  it('prefers Claude, then 망고, then the other seats in room order', () => {
    expect(quickMeetingConclusionCandidates(['ChatGPT', '망고', 'Claude'])).toEqual(['Claude', '망고', 'ChatGPT']);
    expect(quickMeetingConclusionCandidates(['ChatGPT', 'Codex'])).toEqual(['ChatGPT', 'Codex']);
    expect(quickMeetingConclusionCandidates(['ChatGPT', 'Codex'], 'Codex')).toEqual(['Codex', 'ChatGPT']);
  });

  it('needs a topic and at least one AI seat', () => {
    expect(() => meeting({ topic: '   ' })).toThrow();
    expect(() => meeting({ participants: [] })).toThrow();
  });
});

describe('빠른회의 round machine', () => {
  it('walks two rounds and asks the conclusion writer to close with [결론]', () => {
    let m = meeting();
    expect(m.rounds).toBe(2);
    expect(m.conclusionAgent).toBe('Claude');
    expect(m.round).toBe(1);
    expect(quickMeetingParticipants(m).map(p => p.current)).toEqual(['pending', 'pending', 'pending', 'pending']);

    for (const name of ['Claude', 'ChatGPT', 'Codex']) {
      const step = applyQuickMeetingSpeech(m, { name, text: `${name} 의견`, at: T0 + 1 });
      expect(step.events).toEqual([]);
      m = step.meeting;
    }
    // Last opinion of round 1 starts round 2 and wakes everyone with a notice.
    const roundAdvance = applyQuickMeetingSpeech(m, { name: '망고', text: '망고 의견', at: T0 + 2 });
    expect(roundAdvance.events).toEqual([{ type: 'round_started', round: 2, at: T0 + 2 }]);
    m = roundAdvance.meeting;
    expect(m.round).toBe(2);
    expect(quickMeetingParticipants(m).map(p => p.current)).toEqual(['pending', 'pending', 'pending', 'pending']);

    // A second line from the same seat in the same round does not count twice.
    m = applyQuickMeetingSpeech(m, { name: 'Claude', text: 'Claude 2라운드', at: T0 + 3 }).meeting;
    expect(applyQuickMeetingSpeech(m, { name: 'Claude', text: '추가 설명', at: T0 + 3 }).meeting).toBe(m);

    for (const name of ['ChatGPT', 'Codex', '망고']) {
      m = applyQuickMeetingSpeech(m, { name, text: `${name} 2라운드`, at: T0 + 4 }).meeting;
    }
    expect(m.phase).toBe('conclusion');
    expect(m.conclusionAgent).toBe('Claude');

    // Not the conclusion writer: ignored. Writer without the [결론] tag: not closed.
    expect(applyQuickMeetingSpeech(m, { name: 'ChatGPT', text: '[결론] 내가 쓴다', at: T0 + 6 }).meeting).toBe(m);
    expect(applyQuickMeetingSpeech(m, { name: 'Claude', text: '거의 다 됐습니다', at: T0 + 6 }).meeting).toBe(m);

    const closed = applyQuickMeetingSpeech(m, {
      name: 'Claude', text: '[결론] 핵심 결론: A안\n합의점: B\n이견·리스크: C\n다음 액션: D', at: T0 + 7,
    });
    expect(closed.meeting.status).toBe('concluded');
    expect(closed.meeting.concludedBy).toBe('Claude');
    expect(closed.events).toEqual([{ type: 'concluded', by: 'Claude', at: T0 + 7 }]);
  });

  it('a one-round meeting goes straight to the conclusion after every seat spoke', () => {
    let m = meeting({ rounds: 1, participants: ['Claude', 'Codex'] });
    m = applyQuickMeetingSpeech(m, { name: 'Claude', text: '의견', at: T0 + 1 }).meeting;
    expect(m.phase).toBe('discussion');
    const step = applyQuickMeetingSpeech(m, { name: 'Codex', text: '의견', at: T0 + 2 });
    expect(step.events).toEqual([{ type: 'conclusion_requested', by: 'Claude', at: T0 + 2, reason: 'rounds_done' }]);
    expect(step.meeting.phase).toBe('conclusion');
  });

  it('skips silent AI when the round timer ends and still advances', () => {
    let m = meeting();
    m = applyQuickMeetingSpeech(m, { name: 'Claude', text: '의견', at: T0 + 1 }).meeting;
    // Before the deadline nothing happens.
    expect(applyQuickMeetingTimeout(m, T0 + QUICK_MEETING_ROUND_TIMEOUT_MS - 1).meeting).toBe(m);
    const timedOut = applyQuickMeetingTimeout(m, T0 + QUICK_MEETING_ROUND_TIMEOUT_MS);
    expect(timedOut.meeting.round).toBe(2);
    expect(timedOut.events).toEqual([{
      type: 'round_started', round: 2, at: T0 + QUICK_MEETING_ROUND_TIMEOUT_MS,
      skipped: ['ChatGPT', 'Codex', '망고'],
    }]);
    expect(quickMeetingParticipants(timedOut.meeting).map(p => p.rounds[0])).toEqual(['spoke', 'skipped', 'skipped', 'skipped']);
  });

  it('hands the conclusion pen to the fallback when the writer stays silent, then asks the boss', () => {
    let m = meeting({ rounds: 1, participants: ['Claude', '망고'] });
    m = applyQuickMeetingSpeech(m, { name: 'Claude', text: '의견', at: T0 + 1 }).meeting;
    m = applyQuickMeetingSpeech(m, { name: '망고', text: '의견', at: T0 + 2 }).meeting;
    expect(m.phase).toBe('conclusion');
    expect(m.conclusionAgent).toBe('Claude');

    const firstTimeout = T0 + 2 + QUICK_MEETING_CONCLUSION_TIMEOUT_MS;
    const fallback = applyQuickMeetingTimeout(m, firstTimeout);
    expect(fallback.meeting.conclusionAgent).toBe('망고');
    expect(fallback.events).toEqual([{ type: 'conclusion_fallback', from: 'Claude', to: '망고', at: firstTimeout }]);

    const secondTimeout = firstTimeout + QUICK_MEETING_CONCLUSION_TIMEOUT_MS;
    const needsOwner = applyQuickMeetingTimeout(fallback.meeting, secondTimeout);
    expect(needsOwner.meeting.awaitingOwner).toBe(true);
    expect(needsOwner.events).toEqual([{ type: 'needs_owner', at: secondTimeout }]);
    // Nothing more fires while waiting for the boss.
    expect(applyQuickMeetingTimeout(needsOwner.meeting, secondTimeout + 999_999).meeting).toBe(needsOwner.meeting);
    // The fallback can still conclude for the boss even while awaiting.
    const closed = applyQuickMeetingSpeech(needsOwner.meeting, { name: '망고', text: '[결론] 정리', at: secondTimeout + 10 });
    expect(closed.meeting.status).toBe('concluded');
  });

  it('force conclude stops the discussion and picks an online writer', () => {
    let m = meeting();
    m = applyQuickMeetingSpeech(m, { name: 'ChatGPT', text: '의견', at: T0 + 1 }).meeting;
    // Claude (the default writer) is offline; 망고 is listening → hand 망고 the pen.
    const forced = forceQuickMeetingConclude(m, { at: T0 + 5, by: 'owner', online: ['망고', 'ChatGPT'] });
    expect(forced.meeting.phase).toBe('conclusion');
    expect(forced.meeting.conclusionAgent).toBe('망고');
    expect(forced.meeting.conclusionTried).toEqual(['Claude']);
    expect(forced.events).toEqual([{
      type: 'conclusion_requested', by: '망고', at: T0 + 5, reason: 'owner', from: 'Claude',
    }]);
    expect(quickMeetingParticipants(forced.meeting).map(p => p.rounds[0])).toEqual(['skipped', 'spoke', 'skipped', 'skipped']);
    // Online Claude keeps the pen.
    const keep = forceQuickMeetingConclude(m, { at: T0 + 5, by: 'owner', online: ['Claude'] });
    expect(keep.meeting.conclusionAgent).toBe('Claude');
    expect(keep.events[0]).toEqual({ type: 'conclusion_requested', by: 'Claude', at: T0 + 5, reason: 'owner' });
  });

  it('cancel closes the meeting without a conclusion', () => {
    const m = meeting();
    const cancelled = cancelQuickMeeting(m, { at: T0 + 3, by: 'owner' });
    expect(cancelled.meeting.status).toBe('cancelled');
    expect(cancelled.events).toEqual([{ type: 'cancelled', by: 'owner', at: T0 + 3 }]);
    // A cancelled meeting accepts no more speech or timeouts.
    expect(applyQuickMeetingSpeech(cancelled.meeting, { name: 'Claude', text: '의견', at: T0 + 4 }).meeting).toBe(cancelled.meeting);
    expect(applyQuickMeetingTimeout(cancelled.meeting, T0 + 999_999).meeting).toBe(cancelled.meeting);
  });
});

describe('빠른회의 agent view', () => {
  it('tells only the pending seat / conclusion writer that it is their turn', () => {
    let m = meeting({ rounds: 1, participants: ['Claude', 'Codex'] });
    const first = quickMeetingAgentView(m, 'Claude');
    expect(first).toMatchObject({ yourRole: 'speaker', yourTurn: true, round: 1, rounds: 1 });
    expect(first.instruction).toContain('YOUR TURN');
    expect(first.instruction).toContain('새 상세페이지 문구 방향');

    m = applyQuickMeetingSpeech(m, { name: 'Claude', text: '의견', at: T0 + 1 }).meeting;
    expect(quickMeetingAgentView(m, 'Claude')).toMatchObject({ yourRole: 'waiting', yourTurn: false });
    expect(quickMeetingAgentView(m, 'Codex')).toMatchObject({ yourRole: 'speaker', yourTurn: true });
    expect(quickMeetingAgentView(m, 'Stranger')).toMatchObject({ yourRole: 'listener', yourTurn: false });

    m = applyQuickMeetingSpeech(m, { name: 'Codex', text: '의견', at: T0 + 2 }).meeting;
    const writer = quickMeetingAgentView(m, 'Claude');
    expect(writer).toMatchObject({ yourRole: 'conclusion', yourTurn: true, phase: 'conclusion' });
    expect(writer.instruction).toContain('[결론]');
    expect(quickMeetingAgentView(m, 'Codex')).toMatchObject({ yourRole: 'waiting', yourTurn: false });
  });

  it('reads the system line for every transition', () => {
    const m = meeting();
    expect(quickMeetingEventText({ type: 'started', at: T0 }, m)).toContain('빠른회의 시작');
    expect(quickMeetingEventText({ type: 'started', at: T0 }, m)).toContain('Claude');
    expect(quickMeetingEventText({ type: 'round_started', round: 2, at: T0, skipped: ['Codex'] }, m))
      .toContain('응답 없음: Codex');
    expect(quickMeetingEventText({ type: 'conclusion_requested', by: 'Claude', at: T0, reason: 'owner' }, m))
      .toContain('지금 바로 결론');
    expect(quickMeetingEventText({ type: 'concluded', by: 'Claude', at: T0 }, m)).toContain('빠른회의 완료');
    expect(quickMeetingEventText({ type: 'cancelled', by: 'owner', at: T0 }, m)).toContain('빠른회의 취소');
  });
});
