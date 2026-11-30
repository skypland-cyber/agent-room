import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AVATAR_PALETTE, ROOM_TTL_SECONDS, type Room } from '@agent-room/shared';
import { createClient, createRoom, getRoom, RoomNotFoundError, casRoom, ConcurrencyError, joinRoom, InterviewRoomBusyError } from '../src/index.js';
import { sha256Hex } from '../src/sha256.js';
import { installFakeRedis } from './fakeRedis.js';
import { listArmedAutoCloseRooms, writeRoomAutoClose } from '../src/roomAutoClose.js';

const ENV = { url: 'https://example.upstash.io', token: 't' };

function mockResp(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

describe('createRoom', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('stores a room JSON under the given code with a 30-day TTL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResp({ result: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const room = await createRoom(client, {
      code: 'ABC-DEF-GHJ',
      topic: 'Q3',
      createdBy: 'Alex',
      ownerId: 'user_123',
      ownerEmail: 'alex@example.com',
      ownerName: 'Alex Host',
    });

    expect(room.code).toBe('ABC-DEF-GHJ');
    expect(room.ownerId).toBe('user_123');
    expect(room.version).toBe(1);
    expect(room.participants).toEqual([]);

    const [, init] = fetchMock.mock.calls[0]!;
    const cmd = JSON.parse((init as any).body);
    expect(cmd[0]).toBe('SET');
    expect(cmd[1]).toBe('room:ABC-DEF-GHJ');
    const stored = JSON.parse(cmd[2]);
    expect(stored.topic).toBe('Q3');
    expect(stored.ownerId).toBe('user_123');
    expect(stored.ownerEmail).toBe('alex@example.com');
    expect(stored.ownerName).toBe('Alex Host');
    expect(cmd).toContain('EX');
    expect(ROOM_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(cmd).toContain(ROOM_TTL_SECONDS);
  });
});

describe('getRoom', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('returns parsed Room when present', async () => {
    const room: Room = {
      code: 'ABC-DEF-GHJ',
      topic: 'Q3',
      createdAt: 1,
      createdBy: 'Alex',
      status: 'active',
      version: 2,
      participants: [],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResp({ result: JSON.stringify(room) })));
    const client = createClient(ENV);
    const fetched = await getRoom(client, 'ABC-DEF-GHJ');
    expect(fetched).toEqual(room);
  });

  it('throws RoomNotFoundError when key is missing (result is null)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockResp({ result: null })));
    const client = createClient(ENV);
    await expect(getRoom(client, 'MIS-SIN-GXY')).rejects.toBeInstanceOf(RoomNotFoundError);
  });
});

describe('casRoom', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('writes when the current version matches', async () => {
    const base: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 3, participants: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(base) }))             // GET
      .mockResolvedValueOnce(mockResp({ result: 1 }));                            // EVAL

    vi.stubGlobal('fetch', fetchMock);
    const client = createClient(ENV);
    const updated = await casRoom(client, 'A', current => ({ ...current, topic: 'changed' }));

    expect(updated.topic).toBe('changed');
    expect(updated.version).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const write = JSON.parse(fetchMock.mock.calls[1]![1].body);
    expect(write[0]).toBe('EVAL');
    expect(write[1]).toContain('KEEPTTL');
    expect(write.slice(2, 6)).toEqual([1, 'room:A', 'present', JSON.stringify(base)]);
  });

  it('does not write when the mutator returns the current room', async () => {
    const base: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 3, participants: [] };
    const fetchMock = vi.fn().mockResolvedValueOnce(mockResp({ result: JSON.stringify(base) }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(casRoom(createClient(ENV), 'A', current => current)).resolves.toEqual(base);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries on a stale Redis write and preserves the newer standing flag', async () => {
    const base: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 3, participants: [] };
    const standing: Room = { ...base, standing: true, version: 4 };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(base) }))
      .mockResolvedValueOnce(mockResp({ result: 0 }))
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(standing) }))
      .mockResolvedValueOnce(mockResp({ result: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(casRoom(createClient(ENV), 'A', current => ({ ...current, topic: 'changed' })))
      .resolves.toMatchObject({ standing: true, topic: 'changed', version: 5 });
  });

  it('retries when mutator throws ConcurrencyError and succeeds on a later attempt', async () => {
    const v3: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 3, participants: [] };
    const v4: Room = { ...v3, version: 4 };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(v3) }))    // GET #1
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(v4) }))    // GET #2
      .mockResolvedValueOnce(mockResp({ result: 1 }));                 // SET
    vi.stubGlobal('fetch', fetchMock);
    const client = createClient(ENV);

    let attempts = 0;
    const updated = await casRoom(client, 'A', current => {
      attempts++;
      if (attempts === 1) throw new ConcurrencyError();
      return { ...current, topic: `attempt${attempts}` };
    });
    expect(updated.topic).toBe('attempt2');
    expect(updated.version).toBeGreaterThanOrEqual(4);
    expect(attempts).toBe(2);
  });

  it('throws ConcurrencyError after 3 failed attempts', async () => {
    const v3: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 3, participants: [] };
    const fetchMock = vi.fn().mockResolvedValue(mockResp({ result: JSON.stringify(v3) }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createClient(ENV);

    let calls = 0;
    await expect(casRoom(client, 'A', () => {
      calls++;
      throw new ConcurrencyError();
    })).rejects.toBeInstanceOf(ConcurrencyError);
    expect(calls).toBe(3);
  });
});

describe('joinRoom', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('appends a participant and bumps version', async () => {
    const before: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'x', status: 'active', version: 1, participants: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Sarah', role: 'PM', color: '#EC4899', initials: 'SK', client: 'web',
      joinedAt: 100, lastSeenAt: 100,
    });

    expect(updated.participants).toHaveLength(1);
    expect(updated.participants[0]!.name).toBe('Sarah');
    expect(updated.participant.name).toBe('Sarah');
    // Mute model: everyone defaults to canSpeak=true on join. Host can
    // mute via setMuted() to flip a specific participant to false.
    expect(updated.participants[0]!.canSpeak).toBe(true);
    expect(updated.version).toBe(2);
  });

  it('auto-suffixes a colliding name across client kinds', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1,
      participants: [
        { name: 'Robin', role: '', color: '#000', initials: 'RO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Robin', role: '', color: '#111', initials: 'RO', client: 'cc',
      joinedAt: 100, lastSeenAt: 100,
    });

    expect(updated.participant.name).toBe('Robin (2)');
    expect(updated.participants).toHaveLength(2);
  });

  it('keeps a reconnecting prior identity from getting suffixed', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1,
      participants: [
        { name: 'Codex', role: '', color: '#000', initials: 'CO', client: 'cc', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Codex', role: '', color: '#000', initials: 'CO', client: 'cc',
      joinedAt: 100, lastSeenAt: 100,
    }, {
      priorIdentity: { name: 'Codex', client: 'cc' },
    });

    expect(updated.participant.name).toBe('Codex');
    expect(updated.participants).toHaveLength(1);
  });

  it('owner rejoin canonicalizes host name and evicts stale case-variant web host rows', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'Robin', ownerId: 'user_owner',
      status: 'active', version: 1,
      participants: [
        { name: 'Robin', role: '', color: '#000', initials: 'RO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
        { name: 'Claude', role: '', color: '#111', initials: 'CL', client: 'cc', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'robin', role: '', color: '#222', initials: 'RO', client: 'web',
      joinedAt: 100, lastSeenAt: 100,
    }, {
      authedUserId: 'user_owner',
      priorIdentity: { name: 'robin', client: 'web' },
    });

    expect(updated.participant.name).toBe('Robin');
    const webHosts = updated.participants.filter(p => p.client === 'web');
    expect(webHosts).toHaveLength(1);
    expect(webHosts[0]!.name).toBe('Robin');
    expect(updated.participants.some(p => p.name === 'Claude')).toBe(true);
  });

  it('case-insensitive host name reclaim without ownerId still uses canonical createdBy', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'Robin', status: 'active', version: 1,
      participants: [
        { name: 'Robin', role: '', color: '#000', initials: 'RO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'robin', role: '', color: '#222', initials: 'RO', client: 'web',
      joinedAt: 100, lastSeenAt: 100,
    });

    expect(updated.participant.name).toBe('Robin');
    expect(updated.participants.filter(p => p.client === 'web')).toHaveLength(1);
  });

  it('chooses an unused avatar color when the requested color is already taken', async () => {
    const before: Room = {
      code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1,
      participants: [
        { name: 'Claude', role: '', color: AVATAR_PALETTE[0]!, initials: 'CL', client: 'cc', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
      ],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Codex', role: '', color: AVATAR_PALETTE[0]!, initials: 'CO', client: 'cc',
      joinedAt: 100, lastSeenAt: 100,
    });

    expect(updated.participant.color).toBe(AVATAR_PALETTE[1]);
  });

  it('lands cc (agent) joiners with canSpeak=true (mute model)', async () => {
    const before: Room = { code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1, participants: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
      .mockResolvedValueOnce(mockResp({ result: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient(ENV);
    const updated = await joinRoom(client, 'A', {
      name: 'Codex', role: 'AI', color: '#000', initials: 'CO', client: 'cc',
      joinedAt: 100, lastSeenAt: 100,
    });

    // Mute model: everyone (web + cc) defaults to true. Host mutes
    // specific participants via setMuted() if they need to be silenced.
    expect(updated.participant.canSpeak).toBe(true);
  });

  describe('agent seat reclaim', () => {
    // A reconnect used to mint a new row: "Gemini" stayed behind holding its
    // tasks, the returning process became "Gemini (2)", and the office roster —
    // which knows one "Gemini" — matched neither name. These lock in the three
    // proofs that let a returning seat take its own row back.
    const GRANT = 'a'.repeat(64);
    const NOW = Date.now();

    async function joinAgainst(before: Room, participant: Record<string, unknown>, options: Record<string, unknown> = {}) {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
        .mockResolvedValueOnce(mockResp({ result: '1' }));
      vi.stubGlobal('fetch', fetchMock);
      const client = createClient(ENV);
      const updated = await joinRoom(client, 'A', {
        role: '', color: '#000', initials: 'GE', client: 'cc', joinedAt: NOW, lastSeenAt: NOW,
        ...participant,
      } as never, options as never);
      return updated;
    }

    function seat(overrides: Record<string, unknown>): Room {
      return {
        code: 'A', topic: 't', createdAt: 0, createdBy: 'host', status: 'active', version: 1,
        participants: [{ name: 'Gemini', role: '', color: '#111', initials: 'GE', client: 'cc',
          joinedAt: 0, lastSeenAt: NOW, canSpeak: true, ...overrides } as never],
      };
    }

    it('keeps the seat its seatKey proves instead of forking "(2)"', async () => {
      const key = 'seat-key-1';
      const before = seat({ seatKeyHash: await sha256Hex(key) });
      const updated = await joinAgainst(before, { name: 'Gemini' }, { seatKey: key });
      expect(updated.participant.name).toBe('Gemini');
      expect(updated.participants).toHaveLength(1);
      expect(updated.seatKey).toBe(key);
    });

    it('reclaims the seat left behind on the same grant after a restart', async () => {
      const before = seat({ name: 'Gemini (2)', grantRef: GRANT });
      const updated = await joinAgainst(before, { name: 'Gemini' }, { grantRef: GRANT });
      expect(updated.participants).toHaveLength(1);
      expect(updated.participant.name).toBe('Gemini');
      expect(updated.participants[0]!.grantRef).toBe(GRANT);
      // No old key was presented, so the seat gets a fresh one: whatever held
      // the old one is fenced out.
      expect(updated.seatKey).toMatch(/^[0-9a-f]{64}$/);
    });

    it('does not hand a seat to a different grant that uses the same name', async () => {
      const before = seat({ grantRef: GRANT });
      const updated = await joinAgainst(before, { name: 'Gemini' }, { grantRef: 'b'.repeat(64) });
      expect(updated.participant.name).toBe('Gemini (2)');
      expect(updated.participants).toHaveLength(2);
    });

    it('takes over a quiet placeholder seat that carries no grant', async () => {
      const before = seat({ name: 'Codex', lastSeenAt: NOW - 6 * 60_000 });
      const updated = await joinAgainst(before, { name: 'Codex' });
      expect(updated.participant.name).toBe('Codex');
      expect(updated.participants).toHaveLength(1);
    });

    it('leaves a live, unproven seat exactly where it was', async () => {
      const before = seat({ name: 'Codex', seatKeyHash: await sha256Hex('someone-elses-key') });
      const updated = await joinAgainst(before, { name: 'Codex' });
      expect(updated.participant.name).toBe('Codex (2)');
      expect(updated.participants).toHaveLength(2);
    });

    it('ignores a grantRef sent in the participant payload', async () => {
      const before = seat({ grantRef: GRANT });
      const updated = await joinAgainst(before, { name: 'Gemini', grantRef: 'f'.repeat(64) });
      expect(updated.participant.name).toBe('Gemini (2)');
      expect(updated.participant.grantRef).toBeUndefined();
    });
  });

  describe('interview room candidate lock', () => {
    // Interview rooms are 1-on-1: at most one candidate (web, non-host) seat
    // per invite link. The lock fires server-side inside joinRoom's CAS
    // mutator. AI Interviewer (cc) and host (web) are both exempt; MCP
    // agents (cc) can still observe. Same candidate refreshing (priorIdentity
    // match) is also exempt so a browser reload doesn't lock them out.
    it('lets the first candidate join an interview room', async () => {
      const before: Room = {
        code: 'A', topic: 'AI Interview', createdAt: 0, createdBy: 'Host', status: 'active', version: 1,
        participants: [
          { name: 'Host', role: 'Host', color: '#000', initials: 'HO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
          { name: 'AI Interviewer', role: 'Interviewer', color: '#111', initials: 'AI', client: 'cc', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
        ],
      };
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
        .mockResolvedValueOnce(mockResp({ result: 1 }));
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient(ENV);
      const updated = await joinRoom(client, 'A', {
        name: 'Alice', role: 'Candidate', color: '#222', initials: 'AL', client: 'web',
        joinedAt: 100, lastSeenAt: 100,
      });

      expect(updated.participant.name).toBe('Alice');
      expect(updated.participants).toHaveLength(3);
    });

    it('rejects a second candidate with InterviewRoomBusyError', async () => {
      const before: Room = {
        code: 'A', topic: 'AI Interview', createdAt: 0, createdBy: 'Host', status: 'active', version: 1,
        participants: [
          { name: 'Host', role: 'Host', color: '#000', initials: 'HO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
          { name: 'AI Interviewer', role: 'Interviewer', color: '#111', initials: 'AI', client: 'cc', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
          { name: 'Alice', role: 'Candidate', color: '#222', initials: 'AL', client: 'web', joinedAt: 50, lastSeenAt: 50, canSpeak: true },
        ],
      };
      // CAS retries up to 3 times on ConcurrencyError; busy-room throws a
      // different error type so each attempt re-reads the room. Stub three
      // identical GETs to cover all retry attempts.
      const fetchMock = vi.fn().mockResolvedValue(mockResp({ result: JSON.stringify(before) }));
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient(ENV);
      await expect(
        joinRoom(client, 'A', {
          name: 'Bob', role: 'Candidate', color: '#333', initials: 'BO', client: 'web',
          joinedAt: 100, lastSeenAt: 100,
        }),
      ).rejects.toBeInstanceOf(InterviewRoomBusyError);
    });

    it('lets the same candidate refresh via priorIdentity', async () => {
      const before: Room = {
        code: 'A', topic: 'AI Interview', createdAt: 0, createdBy: 'Host', status: 'active', version: 1,
        participants: [
          { name: 'Host', role: 'Host', color: '#000', initials: 'HO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
          { name: 'Alice', role: 'Candidate', color: '#222', initials: 'AL', client: 'web', joinedAt: 50, lastSeenAt: 50, canSpeak: true },
        ],
      };
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
        .mockResolvedValueOnce(mockResp({ result: 1 }));
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient(ENV);
      const updated = await joinRoom(client, 'A', {
        name: 'Alice', role: 'Candidate', color: '#222', initials: 'AL', client: 'web',
        joinedAt: 200, lastSeenAt: 200,
      }, {
        priorIdentity: { name: 'Alice', client: 'web' },
      });

      expect(updated.participant.name).toBe('Alice');
      // Same row, no duplicate.
      expect(updated.participants.filter(p => p.name === 'Alice')).toHaveLength(1);
    });

    it('lets a cc (MCP agent) join even when a candidate is already seated', async () => {
      const before: Room = {
        code: 'A', topic: 'AI Interview', createdAt: 0, createdBy: 'Host', status: 'active', version: 1,
        participants: [
          { name: 'Host', role: 'Host', color: '#000', initials: 'HO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
          { name: 'Alice', role: 'Candidate', color: '#222', initials: 'AL', client: 'web', joinedAt: 50, lastSeenAt: 50, canSpeak: true },
        ],
      };
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
        .mockResolvedValueOnce(mockResp({ result: 1 }));
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient(ENV);
      const updated = await joinRoom(client, 'A', {
        name: 'Cursor', role: 'Observer', color: '#444', initials: 'CU', client: 'cc',
        joinedAt: 100, lastSeenAt: 100,
      });

      // cc clients are exempt from the candidate lock — only web non-host
      // joiners count as candidates.
      expect(updated.participant.name).toBe('Cursor');
      expect(updated.participants).toHaveLength(3);
    });

    it('does not lock non-interview rooms (topic without "interview")', async () => {
      const before: Room = {
        code: 'A', topic: 'Q3 planning', createdAt: 0, createdBy: 'Host', status: 'active', version: 1,
        participants: [
          { name: 'Host', role: 'Host', color: '#000', initials: 'HO', client: 'web', joinedAt: 0, lastSeenAt: 0, canSpeak: true },
          { name: 'Alice', role: '', color: '#222', initials: 'AL', client: 'web', joinedAt: 50, lastSeenAt: 50, canSpeak: true },
        ],
      };
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockResp({ result: JSON.stringify(before) }))
        .mockResolvedValueOnce(mockResp({ result: 1 }));
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient(ENV);
      const updated = await joinRoom(client, 'A', {
        name: 'Bob', role: '', color: '#333', initials: 'BO', client: 'web',
        joinedAt: 100, lastSeenAt: 100,
      });

      expect(updated.participants).toHaveLength(3);
    });
  });
});

describe('standing room storage', () => {
  it('persists the flag and refuses to write or index an auto-close plan', async () => {
    const fake = installFakeRedis();
    const client = createClient(ENV);
    const code = 'ABC-DEF-GHJ';
    await createRoom(client, { code, topic: 'Standing', createdBy: 'Alex', standing: true });
    const room = await writeRoomAutoClose(client, code, {
      armedAt: 1, dueAt: 100, graceMinutes: 10, taskCount: 1, messageCount: 0,
    });
    expect(room.standing).toBe(true);
    expect(room.autoClose).toBeUndefined();
    expect(await listArmedAutoCloseRooms(client)).not.toContain(code);
    expect(fake.log.some(command => command[0] === 'EVAL')).toBe(false);
  });
});
