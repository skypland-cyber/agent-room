// The funnel board over the real handler and the in-memory Redis.
//
// What these tests protect is the board's promise as much as its behaviour: one
// key, one read when the tab opens, every write answering with the whole board
// AND its verdicts, and the shop's numbers never mixed with the simulation's.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

let fake: FakeRedis;
const KEY = 'office:v1:agency-funnel';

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

const PRODUCT = {
  productName: '샤워기 필터 세트 (리필 6개)',
  smartstoreUrl: 'https://smartstore.naver.com/example/products/1',
  impressions: 600,
  clicks: 24,
  orders: 2,
};

const PROFITABLE = {
  productName: '차량용 무선 충전 거치대',
  impressions: 1000,
  clicks: 50,
  orders: 3,
};

describe('agency funnel board', () => {
  it('is behind the office password like every other action', async () => {
    expect((await call('agencyFunnel.list')).statusCode).toBe(401);
    expect((await call('agencyFunnel.save', { product: PRODUCT })).statusCode).toBe(401);
    expect((await call('agencyFunnel.demo', { enabled: true })).statusCode).toBe(401);
  });

  it('reads an empty board as one GET and does not create the key', async () => {
    const cookie = await signIn();
    fake.log.length = 0;
    const res = await call('agencyFunnel.list', {}, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.book).toMatchObject({ revision: 0, products: [] });
    expect(res.jsonBody.derived.summary.real.total).toBe(0);
    const reads = fake.log.filter(cmd => String(cmd[0]).toUpperCase() === 'GET' && cmd[1] === KEY);
    expect(reads).toHaveLength(1);
    expect(fake.store.has(KEY)).toBe(false);
  });

  it('seeds six sample products under the one key and clears only samples', async () => {
    const cookie = await signIn();
    const seeded = await call('agencyFunnel.demo', { enabled: true }, cookie);
    expect(seeded.statusCode).toBe(200);
    expect(seeded.jsonBody.book.products).toHaveLength(6);
    expect(seeded.jsonBody.derived.summary.demo.total).toBe(6);
    expect(seeded.jsonBody.derived.summary.real.total).toBe(0);
    // Everything lives in this single key — no per-product keys to pay for.
    expect([...fake.store.keys()].filter(name => name.includes('agency-funnel'))).toEqual([KEY]);

    const real = await call('agencyFunnel.save', { product: PRODUCT }, cookie);
    expect(real.statusCode).toBe(200);
    expect(real.jsonBody.book.products).toHaveLength(7);
    expect(real.jsonBody.book.products[0]).toMatchObject({ productName: PRODUCT.productName, isDemo: false });
    // The simulation is not added into the shop's totals.
    expect(real.jsonBody.derived.summary.real.total).toBe(1);
    expect(real.jsonBody.derived.summary.demo.total).toBe(6);

    const cleared = await call('agencyFunnel.demo', { enabled: false }, cookie);
    expect(cleared.jsonBody.book.products).toHaveLength(1);
    expect(cleared.jsonBody.book.products[0].isDemo).toBe(false);
  });

  it('answers a write with the verdicts, so the screen needs no second read', async () => {
    const cookie = await signIn();
    fake.log.length = 0;
    const res = await call('agencyFunnel.save', { product: PROFITABLE }, cookie);
    expect(res.statusCode).toBe(200);
    const id = res.jsonBody.book.products[0].id;
    expect(res.jsonBody.derived.products[id]).toMatchObject({ ctr: 5, cvr: 6, bottleneck: 'good' });
    // One CAS round (GET + EVAL) for the write; no second read of the document.
    const plainReads = fake.log.filter(cmd => String(cmd[0]).toUpperCase() === 'GET' && cmd[1] === KEY);
    expect(plainReads.length).toBeLessThanOrEqual(2);
  });

  it('diagnoses each product from its own numbers', async () => {
    const cookie = await signIn();
    const cases = [
      { productName: '노출 부족', impressions: 40, clicks: 4, orders: 1, bottleneck: 'no_exposure' },
      { productName: '이미지 병목', impressions: 1000, clicks: 10, orders: 2, bottleneck: 'thumbnail' },
      { productName: '상세 병목', impressions: 1000, clicks: 40, orders: 0, bottleneck: 'detail' },
      { productName: '양호', impressions: 1000, clicks: 40, orders: 2, bottleneck: 'good' },
    ];
    for (const item of cases) {
      const res = await call('agencyFunnel.save', {
        product: { productName: item.productName, impressions: item.impressions, clicks: item.clicks, orders: item.orders },
      }, cookie);
      const saved = res.jsonBody.book.products[0];
      expect(res.jsonBody.derived.products[saved.id].bottleneck).toBe(item.bottleneck);
    }
    const listed = await call('agencyFunnel.list', {}, cookie);
    const bottlenecks = Object.values(listed.jsonBody.derived.products).map((row: any) => row.bottleneck).sort();
    expect(bottlenecks).toEqual(['detail', 'good', 'no_exposure', 'thumbnail']);
  });

  it('moves the verdict, and the three numbers, through a one-click patch', async () => {
    const cookie = await signIn();
    const created = await call('agencyFunnel.save', { product: PRODUCT }, cookie);
    const id = created.jsonBody.book.products[0].id;

    const patched = await call('agencyFunnel.patch', { id, patch: { status: 'needs_fix', clicks: 30 } }, cookie);
    expect(patched.statusCode).toBe(200);
    expect(patched.jsonBody.book.products[0].status).toBe('needs_fix');
    expect(patched.jsonBody.book.products[0].clicks).toBe(30);
    expect(patched.jsonBody.book.products[0].lastUpdatedStatsAt).toBeGreaterThan(0);

    // A field outside the one-click allowlist is ignored, not silently applied.
    const sneaky = await call('agencyFunnel.patch', { id, patch: { createdAt: 1, isDemo: true } }, cookie);
    expect(sneaky.jsonBody.book.products[0].createdAt).toBe(created.jsonBody.book.products[0].createdAt);
    expect(sneaky.jsonBody.book.products[0].isDemo).toBe(false);
  });

  it('records exactly one variable and starts the 1-week re-observation', async () => {
    const cookie = await signIn();
    const created = await call('agencyFunnel.save', { product: { ...PRODUCT, status: 'needs_fix' } }, cookie);
    const id = created.jsonBody.book.products[0].id;

    const changed = await call('agencyFunnel.change', { id, variable: 'thumbnail', note: '흰 배경 단독컷' }, cookie);
    expect(changed.statusCode).toBe(200);
    const row = changed.jsonBody.book.products[0];
    expect(row.changes).toHaveLength(1);
    expect(row.changes[0]).toMatchObject({ variable: 'thumbnail', note: '흰 배경 단독컷' });
    expect(row.status).toBe('reobserving');
    expect(changed.jsonBody.derived.products[id].reobserveDue).toBe(false);

    const bad = await call('agencyFunnel.change', { id, variable: 'title+image+price', note: '한꺼번에' }, cookie);
    expect(bad.statusCode).toBe(400);
    expect(bad.jsonBody.book ?? changed.jsonBody.book.products[0].changes).toHaveLength(1);
  });

  it('refuses a product without a name and an unknown id', async () => {
    const cookie = await signIn();
    const res = await call('agencyFunnel.save', { product: { impressions: 10 } }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('invalid_input');

    const missing = await call('agencyFunnel.patch', { id: 'af-nope', patch: { status: 'dropped' } }, cookie);
    expect(missing.statusCode).toBe(400);
    const missingChange = await call('agencyFunnel.change', { id: 'af-nope', variable: 'price' }, cookie);
    expect(missingChange.statusCode).toBe(400);
  });

  it('deletes one product and refuses an unknown id', async () => {
    const cookie = await signIn();
    await call('agencyFunnel.demo', { enabled: true }, cookie);
    const listed = await call('agencyFunnel.list', {}, cookie);
    const id = listed.jsonBody.book.products[0].id;
    const removed = await call('agencyFunnel.delete', { id }, cookie);
    expect(removed.statusCode).toBe(200);
    expect(removed.jsonBody.book.products).toHaveLength(5);
    const again = await call('agencyFunnel.delete', { id }, cookie);
    expect(again.statusCode).toBe(400);
  });
});
