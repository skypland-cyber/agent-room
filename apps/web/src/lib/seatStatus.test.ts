import { describe, expect, it } from 'vitest';
import type { Participant, Task, TaskState } from '@agent-room/shared';
import { lastCheckedLabel, participantPresence, sameSeat, seatIsFree, seatStatus } from './seatStatus.js';

const NOW = 1_800_000_000_000;

function seat(name: string, extra: Partial<Participant> = {}): Participant {
  return {
    name, role: '', color: '#000', initials: name.slice(0, 2), client: 'cc',
    joinedAt: NOW - 3_600_000, lastSeenAt: NOW - 30_000, ...extra,
  };
}

function card(id: string, state: TaskState, extra: Partial<Task> = {}): Task {
  return { id, title: `card ${id}`, state, createdBy: 'Owner', createdAt: 0, updatedAt: 0, ...extra };
}

describe('participantPresence', () => {
  it('reads a live listen lease as listening, whatever the stamp says', () => {
    const p = seat('Claude', { listenUntil: NOW + 60_000, lastSeenAt: NOW - 60_000 });
    expect(participantPresence(p, NOW).kind).toBe('listening');
  });

  it('separates recently seen from gone, on the same thresholds as before', () => {
    expect(participantPresence(seat('Claude', { lastSeenAt: NOW - 60_000 }), NOW).kind).toBe('online');
    expect(participantPresence(seat('Claude', { lastSeenAt: NOW - 3 * 60_000 }), NOW).kind).toBe('idle');
    expect(participantPresence(seat('Claude', { lastSeenAt: NOW - 45 * 60_000 }), NOW).kind).toBe('disconnected');
  });
});

describe('seatStatus', () => {
  it('shows the card a live seat is holding', () => {
    const now = NOW;
    const status = seatStatus(seat('Claude'), now, [card('T-79', 'in_progress', { owner: 'Claude' })]);
    expect(status.kind).toBe('working');
    expect(status.detail).toBe('T-79');
  });

  it('puts a queued review in front of owned work, as the board does', () => {
    const status = seatStatus(seat('Claude'), NOW, [
      card('T-01', 'in_progress', { owner: 'Claude' }),
      card('T-02', 'awaiting_review', { owner: 'Codex', verifier: 'Claude' }),
    ]);
    expect(status.kind).toBe('reviewing');
    expect(status.detail).toBe('T-02');
  });

  it('matches a decorated roster name to the card it owns', () => {
    const status = seatStatus(seat('Claude'), NOW, [card('T-05', 'in_progress', { owner: 'Claude (2)' })]);
    expect(status.kind).toBe('working');
  });

  it('never paints a dead seat as working, even with a card left in progress', () => {
    const gone = seat('Claude', { lastSeenAt: NOW - 40 * 60_000 });
    const status = seatStatus(gone, NOW, [card('T-01', 'in_progress', { owner: 'Claude' })]);
    expect(status.kind).toBe('disconnected');
    expect(seatIsFree(status)).toBe(false);
  });

  it('counts a listening seat with nothing on its desk as free', () => {
    expect(seatIsFree(seatStatus(seat('Claude', { listenUntil: NOW + 60_000 }), NOW, []))).toBe(true);
  });
});

describe('lastCheckedLabel', () => {
  it('says how long ago the seat was heard from, at a sane precision', () => {
    expect(lastCheckedLabel(NOW - 10_000, NOW)).toBe('just now');
    expect(lastCheckedLabel(NOW - 4 * 60_000, NOW)).toBe('4 min ago');
    expect(lastCheckedLabel(NOW - 3 * 3_600_000, NOW)).toBe('3 h ago');
    expect(lastCheckedLabel(NOW - 2 * 86_400_000, NOW)).toBe('2 d ago');
  });

  it('does not pretend to know when there is no stamp', () => {
    expect(lastCheckedLabel(undefined, NOW)).toBe('never seen');
    expect(lastCheckedLabel(0, NOW)).toBe('never seen');
  });
});

describe('sameSeat', () => {
  it('folds reconnect suffixes and role tags onto one seat', () => {
    expect(sameSeat('Claude', 'Claude (2)')).toBe(true);
    expect(sameSeat('망고', '망고 (총괄 매니저)')).toBe(true);
    expect(sameSeat('Claude', 'Codex')).toBe(false);
    expect(sameSeat('', '')).toBe(false);
  });
});
