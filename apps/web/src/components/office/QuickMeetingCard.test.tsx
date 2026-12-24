import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OfficeAgentView, OfficeChatRoom, QuickMeeting } from '@agent-room/shared';
import { createQuickMeeting, applyQuickMeetingSpeech } from '@agent-room/shared';
import { QuickMeetingCard, QuickMeetingStartForm, quickMeetingSeatOnline } from './QuickMeetingCard.js';

const NOW = 1_800_000_100_000;
const T0 = NOW - 30_000;

const room: OfficeChatRoom = {
  code: 'QWE-RTY-234', topic: '상시 대기실', status: 'active', createdBy: 'Owner', createdAt: T0, replyMode: 'open',
  participants: [
    { name: 'Owner', role: 'Host', client: 'web', isHost: true, muted: false, online: true },
    { name: 'Claude', role: 'AI', client: 'cc', isHost: false, muted: false, online: true, lastSeenAt: NOW - 1000 },
    { name: 'ChatGPT', role: 'AI', client: 'cc', isHost: false, muted: false, online: false, lastSeenAt: NOW - 600_000 },
  ],
};

const agents: OfficeAgentView[] = [{
  id: 'ag_claude', name: 'Claude', role: '문서·분석', tags: [], dailyTaskLimit: 20, requiresApproval: false,
  paused: false, enabled: true, createdAt: T0, updatedAt: NOW, createdBy: 'owner',
  presence: { status: 'working', label: 'Working', heartbeatAgeMs: 20_000, roomCode: room.code },
  tasksToday: 0, remainingToday: 20,
}];

function meeting(rounds = 2): QuickMeeting {
  return createQuickMeeting({
    roomCode: room.code, topic: '새 상세페이지 문구 방향', startedBy: 'Owner',
    participants: ['Claude', 'ChatGPT'], rounds, now: T0,
  });
}

describe('QuickMeetingCard', () => {
  it('shows the topic, round, participants, online state and both boss exits while active', () => {
    const html = renderToStaticMarkup(
      <QuickMeetingCard
        meeting={meeting()}
        room={room}
        agents={agents}
        now={NOW}
        busy={null}
        error={null}
        onConclude={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect(html).toContain('빠른회의');
    expect(html).toContain('새 상세페이지 문구 방향');
    expect(html).toContain('1/2라운드');
    expect(html).toContain('결론 담당 Claude');
    expect(html).toContain('대기');
    expect(html).toContain('지금 바로 결론 내기');
    expect(html).toContain('취소');
    // A countdown to the round deadline is drawn from the real deadline.
    expect(html).toMatch(/\d:\d\d/);
    // People are named, not invented: no third AI is claimed.
    expect(html).toContain('Claude');
    expect(html).toContain('ChatGPT');
  });

  it('marks spoken seats, names the conclusion writer and shows the awaiting-owner warning', () => {
    let m = meeting(1);
    m = applyQuickMeetingSpeech(m, { name: 'Claude', text: '의견', at: T0 + 1 }).meeting;
    m = applyQuickMeetingSpeech(m, { name: 'ChatGPT', text: '의견', at: T0 + 2 }).meeting;
    m = { ...m, awaitingOwner: true, conclusionDeadlineAt: undefined };
    const html = renderToStaticMarkup(
      <QuickMeetingCard
        meeting={m}
        room={room}
        agents={agents}
        now={NOW}
        busy="conclude"
        error={null}
        onConclude={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect(html).toContain('대표 확인 대기');
    expect(html).toContain('결론 담당 AI가 응답하지 않았습니다');
    expect(html).toContain('요청 중…');
  });

  it('renders concluded and cancelled states with a dismiss control', () => {
    const concluded: QuickMeeting = {
      ...meeting(1), status: 'concluded', phase: 'conclusion', concludedBy: 'Claude', concludedAt: NOW,
    };
    const done = renderToStaticMarkup(
      <QuickMeetingCard meeting={concluded} room={room} agents={agents} now={NOW} busy={null} error={null}
        onConclude={() => undefined} onCancel={() => undefined} onDismiss={() => undefined} />,
    );
    expect(done).toContain('빠른회의 완료');
    expect(done).toContain('Claude가 [결론]을 정리했습니다.');
    expect(done).toContain('닫기');

    const cancelled: QuickMeeting = { ...meeting(1), status: 'cancelled', cancelledAt: NOW, cancelledBy: 'owner' };
    const gone = renderToStaticMarkup(
      <QuickMeetingCard meeting={cancelled} room={room} agents={agents} now={NOW} busy={null} error={null}
        onConclude={() => undefined} onCancel={() => undefined} onDismiss={() => undefined} />,
    );
    expect(gone).toContain('빠른회의 취소됨');
  });

  it('reads online state from the room lease or the office heartbeat', () => {
    expect(quickMeetingSeatOnline('Claude', room, agents)).toBe(true);
    expect(quickMeetingSeatOnline('ChatGPT', room, agents)).toBe(false);
  });

  it('renders the start form with round options and the conclusion-writer note', () => {
    const html = renderToStaticMarkup(
      <QuickMeetingStartForm busy={false} error={null} onSubmit={() => undefined} onClose={() => undefined} />,
    );
    expect(html).toContain('빠른회의 시작');
    expect(html).toContain('1라운드 · 빠르게');
    expect(html).toContain('2라운드 · 의견 → 보완');
    expect(html).toContain('Claude');
  });
});
