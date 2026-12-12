// The host's own new-card form goes through /api/room, not the MCP tool, so the
// same assignment rules have to hold at that door too — over the real handler
// and an in-memory Redis.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

let fake: FakeRedis;

const CODE = 'ABC-DEF-GHJ';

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

interface MockRes {
  statusCode: number;
  headers: Record<string, string>;
  jsonBody?: any;
  status(code: number): MockRes;
  setHeader(name: string, value: string): void;
  json(value: unknown): MockRes;
  send(value: string): MockRes;
  end(): void;
}

function mockRes(): MockRes {
  return {
    statusCode: 0,
    headers: {},
    jsonBody: undefined,
    status(code: number) { this.statusCode = code; return this; },
    setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
    json(value: unknown) { this.jsonBody = value; return this; },
    send(value: string) { this.jsonBody = JSON.parse(value); return this; },
    end() { /* empty */ },
  };
}

function mockReq(body: Record<string, unknown>) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
    body,
    query: {},
    socket: { remoteAddress: '203.0.113.9' },
  } as never;
}

async function call(body: Record<string, unknown>) {
  const { default: handler } = await import('./room.js');
  const res = mockRes();
  await handler(mockReq(body), res as never);
  return res;
}

/** A room, the host's web seat, and two agent seats. */
async function seeded() {
  const { createRoom, joinRoom } = await import('@agent-room/upstash-client');
  const { officeStore } = await import('./_office.js');
  const store = officeStore();
  const created = await createRoom(store, { code: CODE, createdBy: 'Owner', topic: 't', requireUnusedCode: true });
  const joined = await joinRoom(store, CODE, {
    name: 'Owner', role: '', color: '#000', initials: 'OW', client: 'web',
    joinedAt: Date.now(), lastSeenAt: Date.now(),
  }, { hostKey: created.hostKey, requireSeatProof: true });
  for (const name of ['Claude', 'Codex']) {
    await joinRoom(store, CODE, {
      name, role: 'staff', color: '#555', initials: name.slice(0, 2), client: 'cc',
      joinedAt: Date.now(), lastSeenAt: Date.now(),
    }, {});
  }
  return { hostKey: created.hostKey, seatKey: joined.seatKey! };
}

describe('/api/room createTask — assignmentMode', () => {
  it('saves a card unassigned with nobody on it', async () => {
    const { hostKey, seatKey } = await seeded();
    const res = await call({ action: 'createTask', code: CODE, hostKey, seatKey,
      args: [{ title: 'Parked work', assignmentMode: 'unassigned' }] });
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.result.task).toMatchObject({ state: 'todo' });
    expect(res.jsonBody.result.task).not.toHaveProperty('owner');
  });

  it('refuses an assign with no owner', async () => {
    const { hostKey, seatKey } = await seeded();
    const res = await call({ action: 'createTask', code: CODE, hostKey, seatKey,
      args: [{ title: 'Unheld work', assignmentMode: 'assign' }] });
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('owner_required');
    expect(res.jsonBody.message).toContain('unassigned');
  });

  it('refuses an owner that is not one of the room seats', async () => {
    const { hostKey, seatKey } = await seeded();
    const res = await call({ action: 'createTask', code: CODE, hostKey, seatKey,
      args: [{ title: 'Ghost', assignmentMode: 'assign', owner: 'Gemini' }] });
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('owner_not_seated');
  });

  it('refuses the owner as its own verifier, suffix and all', async () => {
    const { hostKey, seatKey } = await seeded();
    const res = await call({ action: 'createTask', code: CODE, hostKey, seatKey,
      args: [{ title: 'Self review', assignmentMode: 'assign', owner: 'Claude', verifier: 'Claude (2)' }] });
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('owner_is_verifier');
  });

  it('assigns to a seated owner and records both roles', async () => {
    const { hostKey, seatKey } = await seeded();
    const res = await call({ action: 'createTask', code: CODE, hostKey, seatKey,
      args: [{ title: 'Real work', assignmentMode: 'assign', owner: 'Claude', verifier: 'Codex' }] });
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.result.task).toMatchObject({ owner: 'Claude', ownerClient: 'cc', verifier: 'Codex', verifierClient: 'cc' });
  });

  // Existing browser clients send no mode; they must keep creating cards.
  it('keeps a create with no mode working exactly as before', async () => {
    const { hostKey, seatKey } = await seeded();
    const res = await call({ action: 'createTask', code: CODE, hostKey, seatKey,
      args: [{ title: 'Old form', owner: 'Claude' }] });
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.result.task).toMatchObject({ owner: 'Claude' });
  });
});
