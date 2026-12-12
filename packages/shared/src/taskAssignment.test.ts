import { describe, expect, it } from 'vitest';
import {
  checkTaskAssignment,
  parseTaskAssignmentMode,
  sameTaskSeat,
  seatForName,
  seatedAgentNames,
  type TaskAssignmentCheck,
} from './taskAssignment.js';

const SEATS = ['Claude', 'Codex', '망고 (총괄 매니저)'];

function problem(check: TaskAssignmentCheck): string | undefined {
  return check.ok ? undefined : check.problem;
}

describe('parseTaskAssignmentMode', () => {
  it('accepts the two modes the form offers', () => {
    expect(parseTaskAssignmentMode('assign')).toBe('assign');
    expect(parseTaskAssignmentMode('unassigned')).toBe('unassigned');
  });

  it('treats anything else as not given, so old callers stay on the old path', () => {
    for (const value of [undefined, null, '', 'ASSIGN', 'parked', 1, {}]) {
      expect(parseTaskAssignmentMode(value)).toBeUndefined();
    }
  });
});

describe('seatedAgentNames', () => {
  it('lists agent seats only, trimmed, and drops the human host', () => {
    expect(seatedAgentNames([
      { name: 'Owner', client: 'web' },
      { name: ' Claude ', client: 'cc' },
      { name: '  ', client: 'cc' },
    ])).toEqual(['Claude']);
  });
});

describe('seatForName', () => {
  it('prefers an exact seat over a folded one', () => {
    expect(seatForName('Claude (2)', ['Claude', 'Claude (2)'])).toBe('Claude (2)');
    expect(seatForName('claude', ['Claude', 'Codex'])).toBe('Claude');
  });

  it('folds a reconnect suffix or a role tag onto the seat the office knows', () => {
    expect(seatForName('Claude (3)', ['Claude', 'Codex'])).toBe('Claude');
    expect(seatForName('망고', ['망고 (총괄 매니저)'])).toBe('망고 (총괄 매니저)');
  });

  it('returns nothing for a name nobody in the room answers to', () => {
    expect(seatForName('Nobody', SEATS)).toBeUndefined();
    expect(seatForName('', SEATS)).toBeUndefined();
  });
});

describe('sameTaskSeat', () => {
  it('reads a suffixed reconnect as the same worker', () => {
    expect(sameTaskSeat('Claude', 'Claude (2)')).toBe(true);
    expect(sameTaskSeat('Claude', 'claude')).toBe(true);
  });

  it('keeps genuinely different agents apart, and blanks are never a match', () => {
    expect(sameTaskSeat('Claude', 'Codex')).toBe(false);
    expect(sameTaskSeat('', '')).toBe(false);
    expect(sameTaskSeat(undefined, 'Claude')).toBe(false);
  });
});

describe('checkTaskAssignment', () => {
  it('leaves a caller that names no mode exactly as it was', () => {
    expect(checkTaskAssignment({ owner: 'Claude', verifier: 'Claude' }).ok).toBe(true);
    expect(checkTaskAssignment({}).ok).toBe(true);
    expect(checkTaskAssignment({ owner: 'Nobody' }).ok).toBe(true);
  });

  describe('assign', () => {
    it('requires an owner — the whole point of the mode', () => {
      const check = checkTaskAssignment({ mode: 'assign', seats: SEATS });
      expect(problem(check)).toBe('owner_required');
      expect(check.message).toContain('assignmentMode "unassigned"');
    });

    it('accepts a seated owner, with or without a verifier', () => {
      expect(checkTaskAssignment({ mode: 'assign', owner: 'Claude', seats: SEATS }).ok).toBe(true);
      const both = checkTaskAssignment({ mode: 'assign', owner: 'Claude', verifier: 'Codex', seats: SEATS });
      expect(both).toEqual({ ok: true, ownerSeat: 'Claude', verifierSeat: 'Codex' });
    });

    it('refuses an owner that is not a seat in this room', () => {
      const check = checkTaskAssignment({ mode: 'assign', owner: 'Gemini', seats: SEATS });
      expect(problem(check)).toBe('owner_not_seated');
      expect(check.message).toContain('Claude, Codex');
    });

    it('resolves a decorated owner onto the seat it belongs to', () => {
      const check = checkTaskAssignment({ mode: 'assign', owner: 'Claude (2)', seats: SEATS });
      expect(check).toEqual({ ok: true, ownerSeat: 'Claude' });
    });

    it('refuses a verifier that is the owner under another spelling', () => {
      const check = checkTaskAssignment({ mode: 'assign', owner: 'Claude', verifier: 'Claude (2)', seats: SEATS });
      expect(problem(check)).toBe('owner_is_verifier');
      const tagged = checkTaskAssignment({ mode: 'assign', owner: '망고', verifier: '망고 (검수자)', seats: SEATS });
      expect(tagged.ok).toBe(false);
    });

    it('skips the seat check when the roster could not be read', () => {
      expect(checkTaskAssignment({ mode: 'assign', owner: 'Gemini' }).ok).toBe(true);
      expect(checkTaskAssignment({ mode: 'assign', owner: 'Gemini', seats: [] }).ok).toBe(true);
    });
  });

  describe('unassigned', () => {
    it('accepts a card with nobody on it', () => {
      expect(checkTaskAssignment({ mode: 'unassigned', seats: SEATS }).ok).toBe(true);
      expect(checkTaskAssignment({ mode: 'unassigned', verifier: 'Codex', seats: SEATS }).ok).toBe(true);
    });

    it('refuses to mix the two intents', () => {
      const check = checkTaskAssignment({ mode: 'unassigned', owner: 'Claude', seats: SEATS });
      expect(problem(check)).toBe('owner_in_unassigned');
    });
  });
});
