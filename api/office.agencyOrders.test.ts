// The agency order document over the real handler and the in-memory Redis.
//
// The dashboard's cost promise is what these tests protect as much as its
// behaviour: one key, one read when the tab opens, and every write answering
// with the whole list so the screen never needs a second request.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

let fake: FakeRedis;
const KEY = 'office:v1:agency-orders';

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubEnv('ADMIN_PASSWORD', 'correct-horse-battery-staple');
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
  send(value: unknown): MockRes;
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
    send(value: unknown) { this.jsonBody = value; return this; },
    end() { /* empty */ },
  };
}

function mockReq(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', ...headers },
    body,
    query: {},
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
}

async function call(action: string, body: Record<string, unknown> = {}, cookie?: string) {
  const { default: handler } = await import('./office.js');
  const res = mockRes();
  await handler(mockReq({ action, ...body }, cookie ? { cookie } : {}), res as never);
  return res;
}

async function signIn(): Promise<string> {
  const res = await call('login', { password: 'correct-horse-battery-staple' });
  expect(res.statusCode).toBe(200);
  const cookie = /ar_office_session=[^;]+/.exec(res.headers['set-cookie'] ?? '')[0]!;
  expect(cookie).toBeTruthy();
  return cookie;
}

const ORDER = {
  orderCode: '2026-1203-0001',
  productName: '샤워기 필터 세트 (리필 6개)',
  optionName: '본품 + 리필 6개',
  quantity: 1,
  customerName: '김하늘',
  customerPhone: '01000000001',
  pccc: 'P123456789012',
  saleAmountKrw: 39_900,
  expectedCostKrw: 24_500,
};

async function cookieAndSeed() {
  const cookie = await signIn();
  const seeded = await call('agencyOrders.demo', { enabled: true }, cookie);
  expect(seeded.statusCode).toBe(200);
  return cookie;
}

describe('agency orders', () => {
  it('is behind the office password like every other action', async () => {
    expect((await call('agencyOrders.list')).statusCode).toBe(401);
    expect((await call('agencyOrders.save', { order: ORDER })).statusCode).toBe(401);
    expect((await call('agencyOrders.demo', { enabled: true })).statusCode).toBe(401);
  });

  it('reads an empty book as one GET and does not create the key', async () => {
    const cookie = await signIn();
    fake.log.length = 0;
    const res = await call('agencyOrders.list', {}, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.book).toMatchObject({ revision: 0, orders: [] });
    const orderReads = fake.log.filter(cmd => String(cmd[0]).toUpperCase() === 'GET' && cmd[1] === KEY);
    expect(orderReads).toHaveLength(1);
    expect(fake.store.has(KEY)).toBe(false);
  });

  it('seeds four sample orders under the one key and clears only samples', async () => {
    const cookie = await cookieAndSeed();
    const seeded = fake.store.get(KEY);
    expect(typeof seeded).toBe('string');
    // Everything lives in this single key — no per-order keys to pay for.
    expect([...fake.store.keys()].filter(name => name.includes('agency'))).toEqual([KEY]);

    const listed = await call('agencyOrders.list', {}, cookie);
    expect(listed.jsonBody.book.orders).toHaveLength(4);
    expect(listed.jsonBody.book.orders.every((order: any) => order.isDemo)).toBe(true);
    expect(listed.jsonBody.book.orders.some((order: any) => order.pcccError)).toBe(true);

    const real = await call('agencyOrders.save', { order: ORDER }, cookie);
    expect(real.statusCode).toBe(200);
    expect(real.jsonBody.book.orders).toHaveLength(5);
    expect(real.jsonBody.book.orders[0]).toMatchObject({ orderCode: ORDER.orderCode, isDemo: false });

    const cleared = await call('agencyOrders.demo', { enabled: false }, cookie);
    expect(cleared.jsonBody.book.orders).toHaveLength(1);
    expect(cleared.jsonBody.book.orders[0].isDemo).toBe(false);
  });

  it('derives the margin and normalizes what was pasted', async () => {
    const cookie = await signIn();
    const res = await call('agencyOrders.save', { order: { ...ORDER, expectedMarginKrw: 1 } }, cookie);
    const saved = res.jsonBody.book.orders[0];
    expect(saved.expectedMarginKrw).toBe(39_900 - 24_500);
    expect(saved.customerPhone).toBe('010-0000-0001');
    expect(saved.stage).toBe('new_order');
    expect(saved.pcccError).toBe(false);
  });

  it('moves the stage clock on a stage change and leaves it on a note edit', async () => {
    const cookie = await signIn();
    const created = await call('agencyOrders.save', { order: ORDER }, cookie);
    const id = created.jsonBody.book.orders[0].id;
    const first = created.jsonBody.book.orders[0];

    const noted = await call('agencyOrders.patch', { id, patch: { note: '부재 시 문 앞' } }, cookie);
    const afterNote = noted.jsonBody.book.orders[0];
    expect(afterNote.stageUpdatedAt).toBe(first.stageUpdatedAt);
    expect(afterNote.createdAt).toBe(first.createdAt);
    expect(afterNote.note).toBe('부재 시 문 앞');

    const moved = await call('agencyOrders.patch', { id, patch: { stage: 'warehouse_arrived', forwarderTrackingNo: 'CJ123' } }, cookie);
    const afterStage = moved.jsonBody.book.orders[0];
    expect(afterStage.stage).toBe('warehouse_arrived');
    expect(afterStage.stageUpdatedAt).toBeGreaterThanOrEqual(first.stageUpdatedAt);
    expect(afterStage.forwarderTrackingNo).toBe('CJ123');

    // A field outside the one-click allowlist is ignored, not silently applied.
    const sneaky = await call('agencyOrders.patch', { id, patch: { saleAmountKrw: 1, createdAt: 1 } }, cookie);
    expect(sneaky.jsonBody.book.orders[0].saleAmountKrw).toBe(39_900);
    expect(sneaky.jsonBody.book.orders[0].createdAt).toBe(first.createdAt);
  });

  it('turns the customs flag on for a code with the wrong shape', async () => {
    const cookie = await signIn();
    const res = await call('agencyOrders.save', { order: { ...ORDER, pccc: '1234' } }, cookie);
    const saved = res.jsonBody.book.orders[0];
    expect(saved.pccc).toBe('1234');
    expect(saved.pcccError).toBe(true);
  });

  it('rejects an order without a code or product name', async () => {
    const cookie = await signIn();
    const res = await call('agencyOrders.save', { order: { productName: '상품' } }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('invalid_input');
  });

  it('deletes one order and refuses an unknown id', async () => {
    const cookie = await cookieAndSeed();
    const listed = await call('agencyOrders.list', {}, cookie);
    const id = listed.jsonBody.book.orders[0].id;
    const removed = await call('agencyOrders.delete', { id }, cookie);
    expect(removed.statusCode).toBe(200);
    expect(removed.jsonBody.book.orders).toHaveLength(3);
    const missing = await call('agencyOrders.delete', { id }, cookie);
    expect(missing.statusCode).toBe(400);
  });
});
