// What the recurring paths cost in Redis commands.
//
// The free Upstash plan is a command budget (500k a month, ~16k a day), and the
// two things that run without anyone asking are the held room_listen of a seated
// agent and the standby check that keeps a seat online between conversations.
// A month's commands once went in under three days because each of them spent
// several commands per second per seat.
//
// These tests count the commands the Redis client actually sends, so the budget
// stops being an estimate in a document and becomes something a change has to
// keep passing. The numbers are per MCP call as the tool layer sees it; a real
// POST to /api/mcp also spends one EVAL (the per-token rate limit) before the
// tool runs, and one GET for an OAuth-signed-in client — both are stated in the
// doc where the daily totals are worked out.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

let fake: FakeRedis;
const CODE = 'ABC-DEF-GHJ';
const SEATS = ['망고', 'Gemini', 'Aside'];

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubEnv('SITE_URL', 'https://office.example');
  fake = installFakeRedis();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function body(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

/** Time one block and count the Redis commands it sent. */
async function counted<T>(fn: () => Promise<T>): Promise<{ value: T; commands: number; ops: string[] }> {
  const from = fake.log.length;
  const value = await fn();
  const ops = fake.log.slice(from).map(cmd => String(cmd[0]).toUpperCase());
  return { value, commands: ops.length, ops };
}

/** A room with the given agent seats already joined, and one message in it. */
async function seededRoom(seats: string[]) {
  const { createRoom, joinRoom } = await import('@agent-room/upstash-client');
  const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
  const client = createRemoteRoomClient(undefined);
  await createRoom(client.store, { code: CODE, createdBy: 'Owner', topic: '예산', requireUnusedCode: true });
  const keys: Record<string, string | undefined> = {};
  for (const name of seats) {
    const joined = await joinRoom(client.store, CODE, {
      name, role: 'staff', color: '#5B6AFF', initials: name.slice(0, 2), client: 'cc',
      joinedAt: Date.now(), lastSeenAt: Date.now(),
    }, {});
    keys[name] = joined.seatKey;
  }
  await client.store.command(['RPUSH', `room-msgs:${CODE}`, JSON.stringify({
    id: 1, name: 'Owner', role: 'host', color: '#000', initials: 'OW',
    client: 'web', type: 'msg', text: '안녕하세요', time: Date.now(),
  })]);
  await client.store.command(['SET', `room-msg-count:${CODE}`, '1']);
  return { client, keys };
}

describe('the Redis budget of an idle room_listen', () => {
  it('reads only the message counter while the room is quiet, and backs off', async () => {
    const { client, keys } = await seededRoom(['망고']);
    const { callTool } = await import('./_mcpTools.js');

    // A 6s hold: the first poll is immediate, the ladder then waits 2s, 3.2s…
    const { value, commands, ops } = await counted(() => callTool(client, 'full', 'room_listen', {
      code: CODE, since: 1, timeoutMs: 6_000, name: '망고', seatKey: keys['망고'],
    }));
    const result = body(value);
    expect(result.messages).toEqual([]);
    expect(result.pollMs).toBeGreaterThan(2_000);

    // Quiet means: no transcript read at all, and no per-poll room document
    // read — the counter GET is the whole cost of a poll.
    expect(ops).not.toContain('LRANGE');
    expect(ops).not.toContain('LLEN');
    const getRoom = ops.filter(op => op === 'GET').length;
    expect(getRoom).toBeLessThanOrEqual(9);

    // Whole call, first listen of the window (heartbeat write, lease stamp and
    // release, one room check, the auto-close sweep, three polls).
    expect(commands).toBeLessThanOrEqual(16);
  }, 20_000);

  it('costs much less on a second hold, once the heartbeat window is open', async () => {
    const { client, keys } = await seededRoom(['망고']);
    const { callTool } = await import('./_mcpTools.js');

    await callTool(client, 'full', 'room_listen', {
      code: CODE, since: 1, timeoutMs: 1_500, name: '망고', seatKey: keys['망고'],
    });
    const { commands } = await counted(() => callTool(client, 'full', 'room_listen', {
      code: CODE, since: 1, timeoutMs: 1_500, name: '망고', seatKey: keys['망고'],
    }));
    // Heartbeat read, the presence poke's single lease write, one room check,
    // one poll, the closing room read.
    expect(commands).toBeLessThanOrEqual(7);
  }, 20_000);

  it('returns the messages that do exist (the cheap check never hides one)', async () => {
    const { client, keys } = await seededRoom(['망고']);
    const { callTool } = await import('./_mcpTools.js');
    const result = body(await callTool(client, 'full', 'room_listen', {
      code: CODE, since: 0, timeoutMs: 1_000, name: '망고', seatKey: keys['망고'],
    }));
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].text).toBe('안녕하세요');
  }, 20_000);
});

describe('the Redis budget of the standby check', () => {
  // What scheduled-actions/🏢-ai-사무실-상시-대기-유지/check.sh does every five
  // minutes for three delegated seats: presence only (no transcript), then one
  // board read to see whether anything new is assigned. 288 runs a day, so every
  // command here is 288 a day.
  it('refreshes three seats and reads the board in a handful of commands', async () => {
    const { client, keys } = await seededRoom(SEATS);
    const { callTool } = await import('./_mcpTools.js');
    const { value, commands, ops } = await counted(async () => {
      for (const name of SEATS) {
        const res = await callTool(client, 'full', 'room_listen', {
          code: CODE, since: 1, timeoutMs: 1_500, name, seatKey: keys[name],
          connectionMode: 'delegated', presenceOnly: true,
        });
        expect(body(res).recorded).toBe(true);
      }
      return callTool(client, 'full', 'room_task', { code: CODE, action: 'list', name: '망고', seatKey: keys['망고'] });
    });
    expect(body(value).tasks ?? []).toEqual([]);
    // One room read and one heartbeat write per seat, one board read.
    expect(commands).toBeLessThanOrEqual(13);
    expect(ops).not.toContain('LRANGE');
    expect(ops).not.toContain('LLEN');
  }, 40_000);

  it('says a room is gone instead of quietly reporting presence', async () => {
    const { client, keys } = await seededRoom(SEATS);
    const { callTool } = await import('./_mcpTools.js');
    await client.store.command(['DEL', `room:${CODE}`]);
    const result = body(await callTool(client, 'full', 'room_listen', {
      code: CODE, name: 'Gemini', seatKey: keys['Gemini'], presenceOnly: true, timeoutMs: 1_500,
    }));
    expect(result.room_not_found).toBe(true);
    expect(result.listenStatus).toBe('ended');
  }, 20_000);

  it('says a seat was removed instead of pretending it is present', async () => {
    const { client, keys } = await seededRoom(SEATS);
    const { callTool } = await import('./_mcpTools.js');
    const { removeParticipant } = await import('@agent-room/upstash-client');
    await removeParticipant(client.store, CODE, 'Owner', 'Aside', 'cc');
    const result = body(await callTool(client, 'full', 'room_listen', {
      code: CODE, name: 'Aside', seatKey: keys['Aside'], presenceOnly: true, timeoutMs: 1_500,
    }));
    expect(result.room.seated).toBe(false);
    expect(result.listenStatus).toBe('removed');
  }, 20_000);
});
