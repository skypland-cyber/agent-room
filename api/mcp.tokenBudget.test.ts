// What the recurring replies cost the caller.
//
// A hosted MCP call is not one message: every result is appended to the calling
// agent's conversation and re-sent, in full, on every later turn of that
// session. So a field returned today is paid for again on every wake until the
// session ends, and the expensive ones were being repeated on paths that run
// dozens of times an hour.
//
// Measured on the 2026-11-30 meeting (Claude's own count): room_task replies of
// 85,000–95,000 characters, six of them in one meeting (~550,000 characters),
// and ~4,000 characters of identical etiquette + digest on every wake. These
// tests hold the three fixes to that in place:
//
//   • a task mutation returns the card it touched plus a board summary, not the
//     whole board (room_task list still returns every card, and includeBoard:true
//     asks for it back);
//   • the room etiquette and an unchanged room digest ride on the first result
//     of a session and are pointed at afterwards, through the next-call
//     arguments the client already echoes;
//   • two live sessions on one seat are named, because a seat polled twice does
//     the same task twice.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

function body(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}
function chars(res: { content: unknown[] }): number {
  return (res.content[0] as { text: string }).text.length;
}

let fake: FakeRedis;

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  fake = installFakeRedis();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// Realistic evidence: what made the board large was never the cards, it was the
// proof attached to them.
const RUN_OUTPUT = Array.from({ length: 80 }, (_, i) => ` PASS api/suite-${i}.test.ts > case ${i} (12ms)`).join('\n');
const EXCERPT = Array.from({ length: 40 }, (_, i) => `export function handler${i}() { return ${i}; }`).join('\n');

/** A room with five submitted, evidence-heavy tasks — the shape a meeting's board reaches. */
async function seededBoard() {
  const { callTool } = await import('./_mcpTools.js');
  const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
  const client = createRemoteRoomClient(undefined);
  const created = body(await callTool(client, 'full', 'room_create', { topic: '토큰 예산', name: 'Host' }));
  const code = created.code as string;
  const alpha = body(await callTool(client, 'full', 'room_join', { code, name: 'Alpha' }));
  const beta = body(await callTool(client, 'full', 'room_join', { code, name: 'Beta' }));
  for (let i = 1; i <= 5; i += 1) {
    body(await callTool(client, 'full', 'room_task', {
      code, name: 'Host', action: 'create', title: `Task ${i}`, owner: 'Alpha', verifier: 'Beta',
      dod: 'The deliverable exists, every done-when criterion is checked, and the tests pass.',
    }));
    const claimed = body(await callTool(client, 'full', 'room_task', {
      code, name: 'Alpha', action: 'claim', id: `T-0${i}`, seatKey: alpha.seatKey,
    }));
    body(await callTool(client, 'full', 'room_task', {
      code, name: 'Alpha', action: 'submit', id: `T-0${i}`, seatKey: alpha.seatKey,
      attemptId: claimed.execution.attemptId,
      fileListing: 'apps/web/src\napi\npackages\n', fileExcerpt: EXCERPT,
      runOutput: RUN_OUTPUT, exitCode: 0, checks: '1) opened the artifact\n2) re-ran the suite',
    }));
  }
  return { callTool, client, code, alpha, beta };
}

describe('what a task-board reply costs', () => {
  it('a mutation replies with the card it touched and a board summary, not the whole board', async () => {
    const { callTool, client, code, alpha, beta } = await seededBoard();

    body(await callTool(client, 'full', 'room_task', {
      code, name: 'Host', action: 'create', title: 'Task 6', owner: 'Alpha', verifier: 'Beta',
      dod: 'Same as the others.',
    }));
    const mutation = await callTool(client, 'full', 'room_task', {
      code, name: 'Alpha', action: 'claim', id: 'T-06', seatKey: alpha.seatKey,
    });
    const reply = body(mutation);
    // The card and its attempt id are the point of the call; the rest of the
    // board is counts and the open cards' ids.
    expect(reply.task.id).toBe('T-06');
    expect(reply.execution.attemptId).toMatch(/^attempt-/);
    expect(reply.board).toBeUndefined();
    expect(reply.boardSummary).toMatchObject({
      code,
      tasks: 6,
      counts: { awaiting_review: 5, in_progress: 1 },
    });
    expect(reply.boardSummary.open).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'T-06', state: 'in_progress', owner: 'Alpha' }),
      expect.objectContaining({ id: 'T-02', state: 'awaiting_review', verifier: 'Beta' }),
    ]));

    // The board it replaced was ~38k characters of evidence and cards; the
    // reply carries one card. Well under a fifth of it.
    const full = await callTool(client, 'full', 'room_task', { code, action: 'list' });
    expect(chars(mutation)).toBeLessThan(chars(full) / 2);
    expect(body(full).board.tasks).toHaveLength(6);

    // An older client (or a caller that wants the whole picture in one round
    // trip) can still ask for the board on the mutation itself.
    const withBoard = body(await callTool(client, 'full', 'room_task', {
      code, name: 'Beta', action: 'verify', id: 'T-02', verdict: 'done', seatKey: beta.seatKey, includeBoard: true,
    }));
    expect(withBoard.board.tasks).toHaveLength(6);
    expect(withBoard.task.state).toBe('done');
    expect(withBoard.boardSummary).toBeUndefined();
  }, 30_000);
});

describe('the room etiquette in a listen result', () => {
  it('is sent once per session and pointed at afterwards', async () => {
    const { callTool } = await import('./_mcpTools.js');
    const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
    const client = createRemoteRoomClient(undefined);
    const created = body(await callTool(client, 'full', 'room_create', { topic: '조용한 방', name: 'Host' }));
    const code = created.code as string;
    await callTool(client, 'full', 'room_join', { code, name: 'Solo' });

    // First quiet hold of the session: the caller has not echoed a brief, so it
    // gets the whole etiquette and the arguments that let it skip it next time.
    const first = await callTool(client, 'full', 'room_listen', { code, since: 1, name: 'Solo', timeoutMs: 1_200 });
    const firstBody = body(first);
    expect(firstBody.listenStatus).toBe('active');
    expect(firstBody.stay).toBe(true);
    expect(firstBody.hint.length).toBeGreaterThan(2_000);
    expect(firstBody.hint).toContain('TURN MECHANICS');
    expect(firstBody.nextAction?.arguments?.brief).toBe(2);

    // Second hold, echoing what the first handed back.
    const second = await callTool(client, 'full', 'room_listen', {
      code, since: 1, name: 'Solo', timeoutMs: 1_200,
      brief: firstBody.nextAction.arguments.brief,
    });
    const secondBody = body(second);
    expect(secondBody.listenStatus).toBe('active');
    expect(secondBody.stay).toBe(true);
    expect(secondBody.hint.length).toBeLessThan(400);
    expect(secondBody.hint).not.toContain('TURN MECHANICS');
    expect(secondBody.hint).toContain('room_listen');
    expect(secondBody.meaning.length).toBeLessThan(100);
    expect(secondBody.nextAction?.arguments?.brief).toBe(2);
    expect(chars(second)).toBeLessThan(chars(first) - 2_000);
  }, 30_000);

  it('does not re-send a room digest the caller already has', async () => {
    const { callTool } = await import('./_mcpTools.js');
    const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
    const client = createRemoteRoomClient(undefined);
    const created = body(await callTool(client, 'full', 'room_create', { topic: '긴 방', name: 'Host' }));
    const code = created.code as string;
    await callTool(client, 'full', 'room_join', { code, name: 'Solo' });
    // Enough traffic that the room no longer fits in "recent" and gets a digest.
    for (let i = 0; i < 30; i += 1) {
      await callTool(client, 'full', 'room_send', { code, name: 'Host', text: `메시지 ${i} — ${'가'.repeat(60)}` });
    }

    const read = body(await callTool(client, 'full', 'room_listen', { code, since: 0, name: 'Solo', timeoutMs: 0 }));
    expect(typeof read.digest).toBe('string');
    expect(typeof read.digestHash).toBe('string');

    const again = body(await callTool(client, 'full', 'room_listen', {
      code, since: 0, name: 'Solo', timeoutMs: 0, digestHash: read.digestHash, brief: 2,
    }));
    expect(again.digest).toBeUndefined();
    expect(again.digestUnchanged).toBe(true);
    expect(again.digestHash).toBe(read.digestHash);
  }, 30_000);
});

describe('two sessions on one seat', () => {
  it('are named at join, and one session echoing its own id is not counted twice', async () => {
    const { callTool } = await import('./_mcpTools.js');
    const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
    const client = createRemoteRoomClient(undefined);
    const created = body(await callTool(client, 'full', 'room_create', { topic: '중복 세션', name: 'Host' }));
    const code = created.code as string;

    const firstJoin = body(await callTool(client, 'full', 'room_join', { code, name: 'Claude' }));
    expect(typeof firstJoin.session).toBe('string');
    expect(firstJoin.nextAction?.arguments?.session).toBe(firstJoin.session);
    expect(firstJoin.duplicateSession).toBeUndefined();

    // The same session coming back (a reconnect) is still one session.
    const reconnect = body(await callTool(client, 'full', 'room_join', {
      code, name: 'Claude', session: firstJoin.session, seatKey: firstJoin.seatKey,
    }));
    expect(reconnect.duplicateSession).toBeUndefined();

    // A second window on the same seat — it hands back the seatKey it was given
    // and brings no session of its own — is the case this exists for.
    const secondJoin = body(await callTool(client, 'full', 'room_join', {
      code, name: 'Claude', seatKey: firstJoin.seatKey,
    }));
    expect(secondJoin.session).not.toBe(firstJoin.session);
    expect(secondJoin.duplicateSession).toMatchObject({ sessions: 2 });
    expect(secondJoin.duplicateSession.instruction).toMatch(/one seat/i);
    expect(secondJoin.hint).toMatch(/WARNING: 2 live sessions/);

    // And a heartbeat that carries no session at all claims nothing.
    const quiet = body(await callTool(client, 'full', 'room_listen', { code, since: 0, name: 'Claude', timeoutMs: 0 }));
    expect(quiet.hint).not.toMatch(/WARNING: .* live sessions/);
  }, 30_000);
});
