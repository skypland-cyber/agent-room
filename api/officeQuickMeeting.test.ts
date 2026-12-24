// 빠른회의 end-to-end over the real office handler, fake Redis and the real
// MCP tools: the boss types one line, the AI seats answer rounds through
// room_listen/room_send, one writes [결론], and the boss can always finish or
// cancel from the chat panel.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

let fake: FakeRedis;
const CODE = 'ABC-DEF-GHJ';

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubEnv('ADMIN_PASSWORD', 'correct-horse-battery-staple');
  vi.stubEnv('SITE_URL', 'https://office.example');
  vi.stubEnv('FILES_SIGNING_SECRET', 'test-signing-secret-0123456789');
  fake = installFakeRedis();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

interface MockRes {
  statusCode: number;
  headers: Record<string, string>;
  jsonBody?: any;
  status(code: number): MockRes;
  setHeader(name: string, value: string): void;
  json(value: unknown): MockRes;
  send(value: unknown): MockRes;
  end(): void;
}

function mockRes(): MockRes {
  return {
    statusCode: 0,
    headers: {} as Record<string, string>,
    jsonBody: undefined,
    status(code: number) { this.statusCode = code; return this; },
    setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
    json(value: unknown) { this.jsonBody = value; return this; },
    send(value: unknown) { this.jsonBody = value; return this; },
    end() { /* empty */ },
  };
}

function mockReq(body: Record<string, unknown>, headers: Record<string, string> = {}, remote = '203.0.113.9') {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', ...headers },
    body,
    query: {},
    socket: { remoteAddress: remote },
  } as never;
}

async function call(action: string, body: Record<string, unknown> = {}, cookie?: string, remote = '203.0.113.9') {
  const { default: handler } = await import('./office.js');
  const res = mockRes();
  await handler(mockReq({ action, ...body }, cookie ? { cookie } : {}, remote), res as never);
  return res;
}

async function signIn(remote = '203.0.113.9'): Promise<string> {
  const res = await call('login', { password: 'correct-horse-battery-staple' }, undefined, remote);
  expect(res.statusCode).toBe(200);
  const cookie = /ar_office_session=[^;]+/.exec(res.headers['set-cookie'] ?? '')?.[0];
  expect(cookie).toBeTruthy();
  return cookie!;
}

function mcpBody(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

async function seedRoom(names: string[] = ['Claude', 'ChatGPT', '망고'], options: { hostSeat?: boolean } = {}) {
  const { createRoom, joinRoom } = await import('@agent-room/upstash-client');
  const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
  const client = createRemoteRoomClient(undefined);
  const now = Date.now();
  await createRoom(client.store, { code: CODE, createdBy: 'Owner', topic: '상시 대기실', requireUnusedCode: true });
  if (options.hostSeat !== false) {
    await joinRoom(client.store, CODE, {
      name: 'Owner', role: '호스트', color: '#0f172a', initials: 'OW', client: 'web',
      joinedAt: now, lastSeenAt: now, listenUntil: now + 60_000,
    }, {});
  }
  for (const [index, name] of names.entries()) {
    await joinRoom(client.store, CODE, {
      name, role: 'AI', color: '#5B6AFF', initials: name.slice(0, 2).toUpperCase(), client: 'cc',
      joinedAt: now, lastSeenAt: now, listenUntil: now + 60_000 + index,
    }, {});
  }
  return { client, now, store: client.store };
}

async function mcp(client: Awaited<ReturnType<typeof seedRoom>>['client'], tool: string, args: Record<string, unknown>) {
  const { callTool } = await import('./_mcpTools.js');
  return mcpBody(await callTool(client, 'full', tool, args));
}

describe('빠른회의 from the office chat', () => {
  it('starts from "빠른회의, 주제", posts one system notice and exposes the state to the panel', async () => {
    const cookie = await signIn();
    const { client } = await seedRoom();

    const said = await call('rooms.say', { code: CODE, text: '빠른회의, 새 상세페이지 문구 방향' }, cookie);
    expect(said.statusCode).toBe(200);
    expect(said.jsonBody.message.text).toBe('빠른회의, 새 상세페이지 문구 방향');
    expect(said.jsonBody.quickMeeting).toMatchObject({
      topic: '새 상세페이지 문구 방향', status: 'active', phase: 'discussion',
      round: 1, rounds: 2, conclusionAgent: 'Claude',
      participants: ['Claude', 'ChatGPT', '망고'],
    });

    const chat = await call('rooms.chat', { code: CODE, full: true }, cookie);
    expect(chat.statusCode).toBe(200);
    expect(chat.jsonBody.quickMeeting).toMatchObject({ status: 'active', topic: '새 상세페이지 문구 방향' });
    expect(chat.jsonBody.room.participants.find((p: { name: string }) => p.name === 'Claude')).toMatchObject({ online: true });
    const texts = chat.jsonBody.messages.map((m: { text: string }) => m.text).join('\n');
    expect(texts).toContain('빠른회의 시작');
    expect(texts).toContain('결론 담당: Claude');
    const system = chat.jsonBody.messages.find((m: { event?: string }) => m.event === 'quick_meeting');
    expect(system).toMatchObject({ type: 'sys', name: '빠른회의' });

    // The MCP seats see the meeting on their next listen and only the pending seats are told it is their turn.
    const listen = await mcp(client, 'room_listen', { code: CODE, name: 'Claude', since: 0, timeoutMs: 0 });
    expect(listen.quickMeeting).toMatchObject({ status: 'active', yourRole: 'speaker', yourTurn: true });
    expect(listen.hint).toContain('YOUR TURN');
    expect(listen.hint).toContain('새 상세페이지 문구 방향');
  });

  it('plans one extra read only when the panel asks for the quick meeting (qm), keeping a quiet poll at two commands', async () => {
    const cookie = await signIn();
    await seedRoom();
    await call('rooms.say', { code: CODE, text: '빠른회의, 문구 방향' }, cookie);
    const first = await call('rooms.chat', { code: CODE, since: 0 }, cookie);
    const cursor = first.jsonBody.total;
    fake.log.length = 0;

    const quiet = await call('rooms.chat', { code: CODE, since: cursor }, cookie);
    expect(quiet.jsonBody).toEqual({ unchanged: true, messages: [], total: cursor });
    expect(fake.log.map(command => command[0])).toEqual(['INCR', 'GET']);

    fake.log.length = 0;
    const withQm = await call('rooms.chat', { code: CODE, since: cursor, qm: true }, cookie);
    expect(withQm.jsonBody.unchanged).toBe(true);
    expect(withQm.jsonBody.quickMeeting).toMatchObject({ status: 'active' });
    expect(fake.log.map(command => command[0])).toEqual(['INCR', 'GET', 'GET']);
  });

  it('refuses a second start while active without posting the line, and ignores ordinary chat', async () => {
    const cookie = await signIn();
    await seedRoom();
    await call('rooms.say', { code: CODE, text: '빠른회의, 문구 방향' }, cookie);
    const before = await call('rooms.chat', { code: CODE, full: true }, cookie);

    const again = await call('rooms.say', { code: CODE, text: '빠른회의: 다른 주제' }, cookie);
    expect(again.statusCode).toBe(409);
    expect(again.jsonBody.error).toBe('quick_meeting_active');
    const after = await call('rooms.chat', { code: CODE, full: true }, cookie);
    expect(after.jsonBody.total).toBe(before.jsonBody.total);

    // A sentence that merely starts with the word is ordinary chat.
    await call('rooms.quickMeeting', { code: CODE, command: 'cancel' }, cookie);
    const chat = await call('rooms.say', { code: CODE, text: '빠른회의는 어땠어?' }, cookie);
    expect(chat.statusCode).toBe(200);
    expect(chat.jsonBody.quickMeeting).toBeUndefined();
  });

  it('refuses to start when no AI seat is in the room', async () => {
    const cookie = await signIn();
    await seedRoom([]);
    const res = await call('rooms.say', { code: CODE, text: '빠른회의, 문구 방향' }, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.jsonBody.error).toBe('quick_meeting_no_participants');
  });
});

describe('빠른회의 through the MCP seats', () => {
  it('runs two rounds, has Claude write [결론], and marks the meeting concluded', async () => {
    const cookie = await signIn();
    const { client } = await seedRoom(['Claude', 'ChatGPT']);
    const started = await call('rooms.say', { code: CODE, text: '빠른회의, 상패 납기' }, cookie);
    expect(started.jsonBody.quickMeeting.conclusionAgent).toBe('Claude');

    // Round 1
    const c1 = await mcp(client, 'room_send', { code: CODE, name: 'Claude', text: '[의견] 2주면 충분합니다.' });
    expect(c1.sent).toBe(true);
    expect(c1.quickMeeting).toMatchObject({ phase: 'discussion', round: 1 });
    expect(c1.quickMeeting.participants.find((p: { name: string }) => p.name === 'Claude').roundStatus).toBe('spoke');

    const g1 = await mcp(client, 'room_send', { code: CODE, name: 'ChatGPT', text: '[의견] 3주가 안전합니다.' });
    // ChatGPT was the last silent seat of round 1: round 2 starts and its own view is the new round's speaker.
    expect(g1.quickMeeting).toMatchObject({ phase: 'discussion', round: 2, yourRole: 'speaker', yourTurn: true });
    expect(g1.hint).toContain('round 2/2');

    // A status ping does not count as an opinion; a second line per round is ignored.
    const status = await mcp(client, 'room_send', { code: CODE, name: 'Claude', text: '생각 중', kind: 'status' });
    expect(status.quickMeeting).toBeUndefined();

    // Round 2
    const c2 = await mcp(client, 'room_send', { code: CODE, name: 'Claude', text: '[의견] 2주 + 검수 2일.' });
    expect(c2.quickMeeting.phase).toBe('discussion');
    const g2 = await mcp(client, 'room_send', { code: CODE, name: 'ChatGPT', text: '[의견] 동의합니다.' });
    expect(g2.quickMeeting).toMatchObject({ phase: 'conclusion', conclusionAgent: 'Claude', yourRole: 'waiting' });

    // Claude is told the conclusion is theirs.
    const listen = await mcp(client, 'room_listen', { code: CODE, name: 'Claude', since: 0, timeoutMs: 0 });
    expect(listen.quickMeeting).toMatchObject({ yourRole: 'conclusion', yourTurn: true, phase: 'conclusion' });
    expect(listen.hint).toContain('[결론]');

    const closing = await mcp(client, 'room_send', {
      code: CODE, name: 'Claude',
      text: '[결론] 핵심 결론: 2주 + 검수 2일\n합의점: 일정 단축\n이견·리스크: 검수 지연\n다음 액션: 견적 확정',
    });
    expect(closing.quickMeeting).toMatchObject({ status: 'concluded', concludedBy: 'Claude' });
    expect(closing.hint).toContain('Quick meeting concluded');

    const chat = await call('rooms.chat', { code: CODE, full: true }, cookie);
    expect(chat.jsonBody.quickMeeting).toMatchObject({ status: 'concluded', concludedBy: 'Claude' });
    expect(chat.jsonBody.messages.map((m: { text: string }) => m.text).join('\n')).toContain('빠른회의 완료');
  });
});

describe('빠른회의 clock and boss controls', () => {
  it('a quiet poll with qm sweeps an expired round into round 2 and names the silent seats', async () => {
    const cookie = await signIn();
    await seedRoom(['Claude', 'ChatGPT']);
    await call('rooms.say', { code: CODE, text: '빠른회의 1라운드, 주제' }, cookie);
    const chat = await call('rooms.chat', { code: CODE, since: 0 }, cookie);
    const cursor = chat.jsonBody.total;

    // Move the round deadline into the past, as if two minutes had passed.
    const key = `quick-meeting:${CODE}`;
    const stored = JSON.parse(String(fake.store.get(key)));
    fake.store.set(key, JSON.stringify({ ...stored, roundDeadlineAt: Date.now() - 1 }));

    const poll = await call('rooms.chat', { code: CODE, since: cursor, qm: true }, cookie);
    expect(poll.jsonBody.unchanged).toBe(true);
    expect(poll.jsonBody.quickMeeting).toMatchObject({ phase: 'conclusion', conclusionAgent: 'Claude' });
    expect(poll.jsonBody.quickMeeting.entries.filter((e: { round: number }) => e.round === 1).every((e: { status: string }) => e.status === 'skipped')).toBe(true);

    // The conclusion step notice is now in the transcript.
    const next = await call('rooms.chat', { code: CODE, since: cursor }, cookie);
    expect(next.jsonBody.messages.map((m: { text: string }) => m.text).join('\n')).toContain('결론 단계');
  });

  it('지금 바로 결론 내기 hands the pen to an online seat when Claude is offline', async () => {
    const cookie = await signIn();
    const { now } = await seedRoom(['Claude', '망고']);
    await call('rooms.say', { code: CODE, text: '빠른회의, 주제' }, cookie);
    // Claude's seat has gone quiet; only 망고 is still holding a listen lease.
    const room = JSON.parse(String(fake.store.get(`room:${CODE}`)));
    room.participants = room.participants.map((p: any) => p.name === 'Claude'
      ? { ...p, listenUntil: now - 1, lastSeenAt: now - 600_000 }
      : p);
    fake.store.set(`room:${CODE}`, JSON.stringify(room));

    const res = await call('rooms.quickMeeting', { code: CODE, command: 'conclude' }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.quickMeeting).toMatchObject({
      phase: 'conclusion', conclusionAgent: '망고', awaitingOwner: false,
    });
    expect(res.jsonBody.quickMeeting.conclusionTried).toEqual(['Claude']);

    // 망고 can now close it with [결론] — the request notice names the online writer.
    const chat = await call('rooms.chat', { code: CODE, full: true }, cookie);
    const closing = chat.jsonBody.messages.find((m: { event?: string; text?: string }) => m.event === 'quick_meeting' && m.text?.includes('지금 바로 결론'));
    expect(closing).toBeTruthy();
  });

  it('취소 closes the meeting and posts a notice', async () => {
    const cookie = await signIn();
    await seedRoom();
    await call('rooms.say', { code: CODE, text: '빠른회의, 주제' }, cookie);
    const res = await call('rooms.quickMeeting', { code: CODE, command: 'cancel' }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.quickMeeting.status).toBe('cancelled');
    const chat = await call('rooms.chat', { code: CODE, full: true }, cookie);
    expect(chat.jsonBody.messages.map((m: { text: string }) => m.text).join('\n')).toContain('빠른회의 취소');
    // Nothing is active any more: another conclude is refused.
    const none = await call('rooms.quickMeeting', { code: CODE, command: 'conclude' }, cookie);
    expect(none.statusCode).toBe(409);
    expect(none.jsonBody.error).toBe('quick_meeting_none');
  });

  it('starts from the modal command with an explicit round count', async () => {
    const cookie = await signIn();
    await seedRoom(['Claude']);
    const res = await call('rooms.quickMeeting', { code: CODE, command: 'start', topic: '창고 정리', rounds: 1 }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.quickMeeting).toMatchObject({ topic: '창고 정리', rounds: 1, status: 'active' });
    const bad = await call('rooms.quickMeeting', { code: CODE, command: 'start', topic: 'x', rounds: 3 }, cookie);
    expect(bad.statusCode).toBe(400);
  });
});
