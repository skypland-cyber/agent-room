// 광고비 효율 판정 over the real handler and the in-memory Redis.
//
// What these protect: the ad rows share the funnel's single key (so the tab
// still costs one GET), a report import is one write no matter how many lines
// it has, a repeated import replaces a campaign instead of duplicating it, and
// neither half of the document can erase the other.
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

const CSV = [
  '캠페인\t노출수\t클릭수\t총비용\t전환매출액',
  '충전거치대_핵심키워드\t12,400\t310\t180,000\t1,250,000',
  '가습기_미니\t2,000\t40\t90,000\t240,000',
  '합계\t14,400\t350\t270,000\t1,490,000',
].join('\n');

describe('ad efficiency board', () => {
  it('is behind the office password like every other action', async () => {
    expect((await call('agencyFunnel.ads.save', { campaign: { campaignName: 'x' } })).statusCode).toBe(401);
    expect((await call('agencyFunnel.ads.import', { csv: CSV })).statusCode).toBe(401);
    expect((await call('agencyFunnel.ads.demo', { enabled: true })).statusCode).toBe(401);
    expect((await call('keywords.status')).statusCode).toBe(401);
  });

  it('seeds five sample campaigns into the same funnel key and clears only samples', async () => {
    const cookie = await signIn();
    const seeded = await call('agencyFunnel.ads.demo', { enabled: true }, cookie);
    expect(seeded.statusCode).toBe(200);
    expect(seeded.jsonBody.book.campaigns).toHaveLength(5);
    expect(seeded.jsonBody.derived.ads.summary.demo.total).toBe(5);
    expect(seeded.jsonBody.derived.ads.summary.demo.verdicts.increase).toBe(2);
    // One key for both boards — no second document to pay for on open.
    expect([...fake.store.keys()].filter(name => name.includes('agency-funnel'))).toEqual([KEY]);

    const saved = await call('agencyFunnel.ads.save', {
      campaign: { productName: '차량용 거치대', adSpend: 100_000, adRevenue: 500_000, marginPct: 30 },
    }, cookie);
    expect(saved.jsonBody.book.campaigns).toHaveLength(6);
    expect(saved.jsonBody.derived.ads.summary.real.total).toBe(1);
    expect(saved.jsonBody.derived.ads.summary.demo.total).toBe(5);

    const cleared = await call('agencyFunnel.ads.demo', { enabled: false }, cookie);
    expect(cleared.jsonBody.book.campaigns).toHaveLength(1);
    expect(cleared.jsonBody.book.campaigns[0].isDemo).toBe(false);
  });

  it('answers a save with the verdict so the screen needs no second read', async () => {
    const cookie = await signIn();
    fake.log.length = 0;
    const res = await call('agencyFunnel.ads.save', {
      campaign: { campaignName: '거치대', adSpend: 200_000, adRevenue: 1_000_000, marginPct: 30 },
    }, cookie);
    const id = res.jsonBody.book.campaigns[0].id;
    expect(res.jsonBody.derived.ads.rows[id]).toMatchObject({
      roas: 500,
      breakEvenRoas: 333.3,
      netProfit: 100_000,
      verdict: 'increase',
    });
    const plainReads = fake.log.filter(cmd => String(cmd[0]).toUpperCase() === 'GET' && cmd[1] === KEY);
    expect(plainReads.length).toBeLessThanOrEqual(2);
  });

  it('imports a whole report in one write and replaces a campaign on a second import', async () => {
    const cookie = await signIn();
    fake.log.length = 0;
    const first = await call('agencyFunnel.ads.import', { csv: CSV, defaultMarginPct: 30 }, cookie);
    expect(first.statusCode).toBe(200);
    expect(first.jsonBody.imported).toBe(2);
    expect(first.jsonBody.skipped).toBe(1);
    expect(first.jsonBody.book.campaigns).toHaveLength(2);
    const charger = first.jsonBody.book.campaigns.find((row: any) => row.campaignName === '충전거치대_핵심키워드');
    expect(charger).toMatchObject({ adSpend: 180_000, adRevenue: 1_250_000, marginPct: 30, source: 'csv' });
    // One compare-and-set for the whole report, not one per line.
    const writes = fake.log.filter(cmd => cmd[0] !== 'GET' && JSON.stringify(cmd).includes(KEY));
    expect(writes).toHaveLength(1);

    const second = await call('agencyFunnel.ads.import', {
      csv: '캠페인,총비용,전환매출액\n충전거치대_핵심키워드,200000,1000000',
      defaultMarginPct: 32,
    }, cookie);
    expect(second.jsonBody.book.campaigns).toHaveLength(2);
    const updated = second.jsonBody.book.campaigns.find((row: any) => row.campaignName === '충전거치대_핵심키워드');
    expect(updated).toMatchObject({ id: charger.id, adSpend: 200_000, marginPct: 32 });
  });

  it('refuses a CSV it cannot read instead of writing an empty board', async () => {
    const cookie = await signIn();
    const res = await call('agencyFunnel.ads.import', { csv: '메모만 있는 파일' }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('invalid_input');
    expect(fake.store.has(KEY)).toBe(false);
  });

  it('refuses a CSV too large for one request', async () => {
    const cookie = await signIn();
    const res = await call('agencyFunnel.ads.import', { csv: 'x'.repeat(200_001) }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('invalid_input');
  });

  it('keeps the products and the ad rows from erasing each other', async () => {
    const cookie = await signIn();
    await call('agencyFunnel.save', { product: { productName: '샤워기 필터', impressions: 1000, clicks: 40, orders: 2 } }, cookie);
    await call('agencyFunnel.ads.import', { csv: CSV, defaultMarginPct: 30 }, cookie);
    const both = await call('agencyFunnel.list', {}, cookie);
    expect(both.jsonBody.book.products).toHaveLength(1);
    expect(both.jsonBody.book.campaigns).toHaveLength(2);
    expect(both.jsonBody.derived.summary.real.total).toBe(1);
    expect(both.jsonBody.derived.ads.summary.real.total).toBe(2);

    // A product write carries the campaigns through…
    const productPatch = await call('agencyFunnel.patch', {
      id: both.jsonBody.book.products[0].id,
      patch: { clicks: 60 },
    }, cookie);
    expect(productPatch.jsonBody.book.campaigns).toHaveLength(2);

    // …and an ad write carries the products through.
    const adPatch = await call('agencyFunnel.ads.patch', {
      id: both.jsonBody.book.campaigns[0].id,
      patch: { adRevenue: 2_000_000 },
    }, cookie);
    expect(adPatch.jsonBody.book.products).toHaveLength(1);
    expect(adPatch.jsonBody.book.campaigns[0].adRevenue).toBe(2_000_000);
  });

  it('ignores a patch outside the allowlist', async () => {
    const cookie = await signIn();
    const created = await call('agencyFunnel.ads.save', {
      campaign: { campaignName: '거치대', adSpend: 100, adRevenue: 100, marginPct: 20 },
    }, cookie);
    const row = created.jsonBody.book.campaigns[0];
    const patched = await call('agencyFunnel.ads.patch', {
      id: row.id,
      patch: { isDemo: true, source: 'csv', createdAt: 1, adSpend: 500 },
    }, cookie);
    expect(patched.jsonBody.book.campaigns[0]).toMatchObject({
      isDemo: false,
      source: 'manual',
      adSpend: 500,
      createdAt: row.createdAt,
    });
  });

  it('deletes one row and refuses an unknown id', async () => {
    const cookie = await signIn();
    await call('agencyFunnel.ads.demo', { enabled: true }, cookie);
    const listed = await call('agencyFunnel.list', {}, cookie);
    const id = listed.jsonBody.book.campaigns[0].id;
    const removed = await call('agencyFunnel.ads.delete', { id }, cookie);
    expect(removed.jsonBody.book.campaigns).toHaveLength(4);
    expect((await call('agencyFunnel.ads.delete', { id }, cookie)).statusCode).toBe(400);
  });
});

describe('keyword tools', () => {
  it('reports manual mode and spends no Redis command at all', async () => {
    const cookie = await signIn();
    fake.log.length = 0;
    const res = await call('keywords.status', {}, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.sources.mode).toBe('manual');
    expect(res.jsonBody.sources.missing).toContain('NAVER_AD_API_KEY');
    // Nothing but the day's usage counters: no document read, no external call.
    expect(fake.log.every(cmd => String(cmd[1]).startsWith('office:v1:usage:'))).toBe(true);
  });

  it('turns to api mode when both free-tier key sets are present', async () => {
    const cookie = await signIn();
    vi.stubEnv('NAVER_DATALAB_CLIENT_ID', 'id');
    vi.stubEnv('NAVER_DATALAB_CLIENT_SECRET', 'secret');
    vi.stubEnv('NAVER_AD_API_KEY', 'key');
    vi.stubEnv('NAVER_AD_SECRET_KEY', 'secret');
    vi.stubEnv('NAVER_AD_CUSTOMER_ID', '123');
    const res = await call('keywords.status', {}, cookie);
    expect(res.jsonBody.sources).toMatchObject({ datalab: true, searchAd: true, mode: 'api', missing: [] });
  });
});
