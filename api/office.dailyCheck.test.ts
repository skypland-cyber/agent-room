// The daily check over the real handler and the in-memory Redis.
//
// What matters here is not the screen but the contract two very different
// callers share: the boss clicking a box in /office and the assistant syncing a
// run it just finished. Both write one row of one document, both must see the
// other's change, and a routine must start again by itself the next morning.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

let fake: FakeRedis;
const KEY = 'office:v1:dailycheck';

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
    headers: {} as Record<string, string>,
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

describe('daily check', () => {
  it('is behind the office password like every other action', async () => {
    const res = await call('dailyCheck.get');
    expect(res.statusCode).toBe(401);
    const save = await call('dailyCheck.save', { patch: { id: 'brief', status: 'done' } });
    expect(save.statusCode).toBe(401);
  });

  it('answers the seed on the first read and stores nothing', async () => {
    const cookie = await signIn();
    fake.log.length = 0;
    const res = await call('dailyCheck.get', {}, cookie);
    expect(res.statusCode).toBe(200);
    const items: any[] = res.jsonBody.dailyCheck.items;
    expect(items.filter(item => item.kind === 'daily')).toHaveLength(8);
    expect(items.filter(item => item.kind === 'oneoff').map(item => item.id)).toEqual(['example-deadline']);
    expect(items.filter(item => item.kind === 'daily').every(item => item.status === 'pending')).toBe(true);
    // A read of the check itself is one GET; the usage counter is the second
    // command. Nothing was written to the check key.
    expect(fake.store.has(KEY)).toBe(false);
    expect(fake.log.filter(cmd => String(cmd[0]).toUpperCase() === 'SET')).toHaveLength(0);
  });

  it('saves one row, and the next read shows it', async () => {
    const cookie = await signIn();
    const saved = await call('dailyCheck.save', {
      patch: { id: 'sales', status: 'done', note: '리틀리 0건 · 크몽 심사 2건', detail: 'ABC-DEF-GHJ' },
      actor: '망고',
    }, cookie);
    expect(saved.statusCode).toBe(200);
    const row = saved.jsonBody.dailyCheck.items.find((item: any) => item.id === 'sales');
    expect(row).toMatchObject({ status: 'done', note: '리틀리 0건 · 크몽 심사 2건', detail: 'ABC-DEF-GHJ', checkedBy: '망고' });
    expect(row.checkedAt).toBeGreaterThan(0);
    expect(row.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const again = await call('dailyCheck.get', {}, cookie);
    expect(again.jsonBody.dailyCheck.items.find((item: any) => item.id === 'sales')).toMatchObject({ status: 'done' });
    // The other rows were not touched by a single-row patch.
    expect(again.jsonBody.dailyCheck.items.find((item: any) => item.id === 'brief').status).toBe('pending');
    expect(fake.store.has(KEY)).toBe(true);
  });

  it('starts a routine again the next day, keeping the deadline rows', async () => {
    const cookie = await signIn();
    // Touch the placeholder first: an example row nobody acknowledged is dropped
    // by the save (T-63 S1), and this test is about a deadline somebody means.
    await call('dailyCheck.save', { patch: { id: 'example-deadline', dueAt: '2026-12-24' } }, cookie);
    await call('dailyCheck.save', { patch: { id: 'brief', status: 'done', note: '어제 결과' } }, cookie);
    const stored = JSON.parse(String(fake.store.get(KEY)));
    for (const item of stored.items) {
      if (item.kind === 'daily') item.day = '2026-01-01';
    }
    fake.store.set(KEY, JSON.stringify(stored));

    const res = await call('dailyCheck.get', {}, cookie);
    const brief = res.jsonBody.dailyCheck.items.find((item: any) => item.id === 'brief');
    expect(brief.status).toBe('pending');
    expect(brief.note).toBeUndefined();
    // A deadline is not a routine: its status survives the date.
    const deadline = res.jsonBody.dailyCheck.items.find((item: any) => item.id === 'example-deadline');
    expect(deadline.kind).toBe('oneoff');
    expect(deadline.status).toBe('pending');
  });

  it('replaces the whole list when items are sent', async () => {
    const cookie = await signIn();
    const res = await call('dailyCheck.save', {
      items: [
        { id: 'a', kind: 'daily', title: '아침 정리', when: '08:00', status: 'running' },
        { id: 'b', kind: 'oneoff', title: '예시 마감', when: '마감', dueAt: '2026-12-31' },
      ],
      expectedRevision: 0,
      memo: '12월은 마감이 많음',
      actor: 'owner',
    }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.dailyCheck.items).toHaveLength(2);
    expect(res.jsonBody.dailyCheck.memo).toBe('12월은 마감이 많음');
    const again = await call('dailyCheck.get', {}, cookie);
    expect(again.jsonBody.dailyCheck.items.map((item: any) => item.id)).toEqual(['a', 'b']);
  });

  it('clears the memo when an empty one is sent', async () => {
    const cookie = await signIn();
    await call('dailyCheck.save', { memo: '메모' }, cookie);
    const cleared = await call('dailyCheck.save', { memo: '' }, cookie);
    expect(cleared.jsonBody.dailyCheck.memo).toBeUndefined();
  });

  it('refuses a patch that names no row, and a list with a duplicate id', async () => {
    const cookie = await signIn();
    const missing = await call('dailyCheck.save', { patch: { id: 'nope', status: 'done' } }, cookie);
    expect(missing.statusCode).toBe(400);
    expect(missing.jsonBody).toMatchObject({ error: 'invalid_input', field: 'patch.id' });

    const duplicate = await call('dailyCheck.save', {
      items: [{ id: 'x', title: 'one' }, { id: 'x', title: 'two' }],
      expectedRevision: 0,
    }, cookie);
    expect(duplicate.statusCode).toBe(400);
    expect(duplicate.jsonBody.error).toBe('invalid_input');

    const nothing = await call('dailyCheck.save', {}, cookie);
    expect(nothing.statusCode).toBe(400);

    const badStatus = await call('dailyCheck.save', { patch: { id: 'brief', status: 'maybe' } }, cookie);
    expect(badStatus.statusCode).toBe(400);
  });

  it('refuses a whole-list replace built from an old version, and keeps the patch made since', async () => {
    const cookie = await signIn();
    const first = await call('dailyCheck.save', { patch: { id: 'brief', status: 'done' } }, cookie);
    const revision = first.jsonBody.dailyCheck.revision;
    expect(revision).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 5));
    await call('dailyCheck.save', { patch: { id: 'sales', status: 'done', note: '판매 0건' }, actor: '망고' }, cookie);

    const stale = await call('dailyCheck.save', {
      items: [{ id: 'only', kind: 'daily', title: '하나만 남기기' }],
      expectedRevision: revision,
    }, cookie);
    expect(stale.statusCode).toBe(409);
    expect(stale.jsonBody).toMatchObject({ error: 'stale_daily_check' });
    expect(stale.jsonBody.currentRevision).toBe(revision + 1);

    const after = await call('dailyCheck.get', {}, cookie);
    expect(after.jsonBody.dailyCheck.items.find((item: any) => item.id === 'sales')).toMatchObject({ status: 'done', note: '판매 0건' });

    const missing = await call('dailyCheck.save', { items: [{ id: 'only', title: 'x' }] }, cookie);
    expect(missing.statusCode).toBe(400);
    expect(missing.jsonBody).toMatchObject({ error: 'invalid_input', field: 'expectedRevision' });
  });

  it('counts revisions, so two saves in one millisecond are still distinguishable', async () => {
    const cookie = await signIn();
    const a = await call('dailyCheck.save', { patch: { id: 'brief', status: 'done' } }, cookie);
    const b = await call('dailyCheck.save', { patch: { id: 'news', status: 'done' } }, cookie);
    expect(a.jsonBody.dailyCheck.revision).toBe(1);
    expect(b.jsonBody.dailyCheck.revision).toBe(2);
    const stale = await call('dailyCheck.save', {
      items: [{ id: 'x', title: 'x' }],
      expectedRevision: 1,
    }, cookie);
    expect(stale.statusCode).toBe(409);
    expect(stale.jsonBody.currentRevision).toBe(2);
    const ok = await call('dailyCheck.save', {
      items: [{ id: 'x', title: 'x' }],
      expectedRevision: 2,
    }, cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.jsonBody.dailyCheck.revision).toBe(3);
  });

  it('treats an untouched seed as revision 0, so an old client cannot restore a list', async () => {
    const cookie = await signIn();
    const stale = await call('dailyCheck.save', {
      items: [{ id: 'x', title: 'x' }],
      expectedRevision: 42,
    }, cookie);
    expect(stale.statusCode).toBe(409);
    expect(stale.jsonBody).toMatchObject({ error: 'stale_daily_check', currentRevision: 0 });
    expect(fake.store.has(KEY)).toBe(false);

    const ok = await call('dailyCheck.save', {
      items: [{ id: 'x', title: 'x' }],
      expectedRevision: 0,
    }, cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.jsonBody.dailyCheck.revision).toBe(1);
  });

  it('refuses an impossible due day inside a whole-list replace', async () => {
    const cookie = await signIn();
    const res = await call('dailyCheck.save', {
      items: [{ id: 'a', title: 'x' }, { id: 'b', kind: 'oneoff', title: 'y', dueAt: '2026-02-30' }],
      expectedRevision: 0,
    }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody).toMatchObject({ error: 'invalid_input', field: 'items.1.dueAt' });
  });

  it('refuses a due day that is not a real day, and keeps the deadline', async () => {
    const cookie = await signIn();
    await call('dailyCheck.save', { patch: { id: 'example-deadline', dueAt: '2026-12-24' } }, cookie);
    const typo = await call('dailyCheck.save', { patch: { id: 'example-deadline', dueAt: '2026-12-7' } }, cookie);
    expect(typo.statusCode).toBe(400);
    expect(typo.jsonBody).toMatchObject({ error: 'invalid_input', field: 'patch.dueAt' });
    const again = await call('dailyCheck.get', {}, cookie);
    expect(again.jsonBody.dailyCheck.items.find((item: any) => item.id === 'example-deadline').dueAt).toBe('2026-12-24');
  });

  it('drops an untouched example row on the first save instead of storing a fake deadline', async () => {
    const cookie = await signIn();
    const seed = await call('dailyCheck.get', {}, cookie);
    expect(seed.jsonBody.dailyCheck.items.some((item: any) => item.id === 'example-deadline')).toBe(true);

    const saved = await call('dailyCheck.save', {
      patch: { id: 'brief', status: 'done', note: '메일 7통' },
      actor: '망고',
    }, cookie);
    expect(saved.statusCode).toBe(200);
    // The rows the boss actually keeps are untouched; only the placeholder goes,
    // so seven days later the tab has no overdue nobody can clear (T-63 S1).
    expect(saved.jsonBody.dailyCheck.items.filter((item: any) => item.kind === 'daily')).toHaveLength(8);
    expect(saved.jsonBody.dailyCheck.items.find((item: any) => item.id === 'brief'))
      .toMatchObject({ status: 'done', note: '메일 7통' });
    expect(saved.jsonBody.dailyCheck.items.some((item: any) => item.id === 'example-deadline')).toBe(false);

    const stored = JSON.parse(String(fake.store.get(KEY)));
    expect(stored.items.filter((item: any) => item.kind === 'oneoff')).toHaveLength(0);
  });

  it('will not overwrite a stored document it cannot read', async () => {
    const cookie = await signIn();
    fake.store.set(KEY, '{not json');
    const res = await call('dailyCheck.save', { patch: { id: 'brief', status: 'done' } }, cookie);
    expect(res.statusCode).toBe(500);
    expect(res.jsonBody).toMatchObject({ error: 'daily_check_corrupt' });
    expect(fake.store.get(KEY)).toBe('{not json');
  });

  it('treats a value that parses but is not a document as unreadable too', async () => {
    const cookie = await signIn();
    for (const junk of ['[]', 'null', '{"updatedAt":1}']) {
      fake.store.set(KEY, junk);
      const res = await call('dailyCheck.save', { memo: '무언가' }, cookie);
      expect(res.statusCode).toBe(500);
      expect(res.jsonBody.error).toBe('daily_check_corrupt');
      expect(fake.store.get(KEY)).toBe(junk);
    }
  });

  it('leaves a change in the audit log', async () => {
    const cookie = await signIn();
    await call('dailyCheck.save', { patch: { id: 'blog', status: 'done' }, actor: '망고' }, cookie);
    const audit = await call('audit.list', { filterAction: 'dailycheck.save' }, cookie);
    expect(audit.statusCode).toBe(200);
    expect(audit.jsonBody.entries).toHaveLength(1);
    expect(audit.jsonBody.entries[0].detail).toContain('망고');
  });
});
