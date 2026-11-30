// 쇼핑 콘텐츠 제작팀 over HTTP: queue a short, let the worker take it, and
// watch the same rules the shared engine tests cover hold at the boundary —
// the daily cap, the QA gate on approval, and a worker token that cannot touch
// anything a session owns.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SHORTS_DISCLOSURE, SHORTS_DAILY_LIMIT, SHORTS_FILE_TOKEN_TTL_MS } from '@agent-room/shared';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';
import { resetBlobStoreCache } from './_blobStore.js';
import {
  addressIsPrivate,
  coupangHopRefusal,
  previewCoupangProduct,
  verifyShortsFileToken,
} from './_shorts.js';

// The object store is reached through @vercel/blob; these tests never talk to
// Vercel, they decide what `head` answers.
const blobHead = vi.hoisted(() => vi.fn());
vi.mock('@vercel/blob', () => ({
  head: blobHead,
  put: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
  list: vi.fn(),
}));

let fake: FakeRedis;
const WORKER_TOKEN = 'worker-token-0123456789';
const BLOB_TOKEN = 'vercel_blob_rw_teststore123_secret';

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubEnv('ADMIN_PASSWORD', 'correct-horse-battery-staple');
  vi.stubEnv('SITE_URL', 'https://office.example');
  vi.stubEnv('SHORTS_WORKER_TOKEN', WORKER_TOKEN);
  vi.stubEnv('FILES_SIGNING_SECRET', 'shorts-test-signing-secret');
  resetBlobStoreCache();
  blobHead.mockReset();
  fake = installFakeRedis();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetBlobStoreCache();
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

async function call(action: string, body: Record<string, unknown> = {}, cookie?: string, headers: Record<string, string> = {}) {
  const { default: handler } = await import('./office.js');
  const res = mockRes();
  await handler(mockReq({ action, ...body }, { ...(cookie ? { cookie } : {}), ...headers }), res as never);
  return res;
}

async function signIn(): Promise<string> {
  const res = await call('login', { password: 'correct-horse-battery-staple' });
  expect(res.statusCode).toBe(200);
  const cookie = /ar_office_session=[^;]+/.exec(res.headers['set-cookie'] ?? '')?.[0];
  expect(cookie).toBeTruthy();
  return cookie!;
}

const MANUAL = {
  name: '대형견 배변패드 100매 특대형',
  price: '19,900',
  features: '6겹 흡수 구조, 미끄럼 방지 바닥, 100매 대용량',
};

async function createJob(cookie: string, body: Record<string, unknown> = {}) {
  const res = await call('shorts.create', { manual: MANUAL, url: 'https://www.coupang.com/vp/products/7654321', ...body }, cookie);
  return res;
}

describe('the shorts studio needs the office session', () => {
  it('refuses list, create and approve without a cookie', async () => {
    for (const action of ['shorts.list', 'shorts.create', 'shorts.approve', 'shorts.stats']) {
      const res = await call(action, { id: 'shp_x' });
      expect(res.statusCode).toBe(401);
      expect(res.jsonBody.error).toBe('login_required');
    }
  });

  it('starts empty', async () => {
    const cookie = await signIn();
    const res = await call('shorts.list', {}, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.jobs).toEqual([]);
    expect(res.jsonBody.dailyLimit).toBe(SHORTS_DAILY_LIMIT);
    expect(res.jsonBody.disclosure).toBe(SHORTS_DISCLOSURE);
    expect(res.jsonBody.workerConfigured).toBe(true);
  });
});

describe('creating a short', () => {
  it('queues a job with analysis, script, captions and QA already done', async () => {
    const cookie = await signIn();
    const res = await createJob(cookie);
    expect(res.statusCode).toBe(200);
    const job = res.jsonBody.job;
    expect(job.status).toBe('queued');
    expect(job.product.name).toBe(MANUAL.name);
    expect(job.product.price).toBe(19900);
    expect(job.product.features).toHaveLength(3);
    expect(job.script.lines.at(-1).text).toBe(SHORTS_DISCLOSURE);
    expect(job.script.totalSeconds).toBeLessThanOrEqual(30);
    expect(job.captions.length).toBeGreaterThan(0);
    expect(job.sns.description).toContain(SHORTS_DISCLOSURE);
    expect(job.roles.analysis.state).toBe('done');
    expect(job.roles.planning.state).toBe('done');
    expect(job.roles.video.state).toBe('waiting');
    expect(job.qa.checks.find((check: any) => check.id === 'disclosure').status).toBe('pass');
  });

  it('keeps the affiliate link and puts it in the description', async () => {
    const cookie = await signIn();
    const res = await createJob(cookie, { affiliateLink: 'https://link.coupang.com/a/abc123' });
    expect(res.jsonBody.job.affiliateLink).toBe('https://link.coupang.com/a/abc123');
    expect(res.jsonBody.job.sns.description).toContain('https://link.coupang.com/a/abc123');
  });

  it('refuses a non-Coupang link or affiliate link', async () => {
    const cookie = await signIn();
    const notCoupang = await createJob(cookie, { url: 'https://smartstore.naver.com/x' });
    expect(notCoupang.statusCode).toBe(400);
    expect(notCoupang.jsonBody.error).toBe('invalid_url');

    const badLink = await createJob(cookie, { affiliateLink: 'https://example.com/a' });
    expect(badLink.statusCode).toBe(400);
    expect(badLink.jsonBody.error).toBe('invalid_affiliate');
  });

  it('asks for the form when the product facts are missing', async () => {
    const cookie = await signIn();
    const res = await call('shorts.create', { url: 'https://www.coupang.com/vp/products/7654321' }, cookie);
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('invalid_name');
    expect(String(res.jsonBody.message)).toContain('상품명');
  });

  it('stops at the daily cap', async () => {
    const cookie = await signIn();
    for (let index = 0; index < SHORTS_DAILY_LIMIT; index += 1) {
      const res = await createJob(cookie);
      expect(res.statusCode).toBe(200);
    }
    const over = await createJob(cookie);
    expect(over.statusCode).toBe(429);
    expect(over.jsonBody.error).toBe('daily_limit');
  });
});

describe('the worker surface', () => {
  it('is closed without the worker token', async () => {
    const res = await call('shorts.worker.claim', {}, undefined, { authorization: 'Bearer wrong-token-000000000' });
    expect(res.statusCode).toBe(401);
    expect(res.jsonBody.error).toBe('worker_unauthorized');
  });

  it('accepts the office session as the other credential (the boss PC)', async () => {
    // Documented in docs/shorts-studio.md: on the boss's own machine the
    // password is already the credential, so the worker can ride the session
    // instead of a second secret. A stranger still cannot.
    const cookie = await signIn();
    const res = await call('shorts.worker.claim', {}, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.job).toBeNull();

    const anonymous = await call('shorts.worker.claim', {});
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.jsonBody.error).toBe('worker_unauthorized');
  });

  it('claims the oldest queued job, reports progress and completes with a spec', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;

    const claim = await call('shorts.worker.claim', { worker: 'test-pc' }, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(claim.statusCode).toBe(200);
    expect(claim.jsonBody.job.id).toBe(id);
    expect(claim.jsonBody.job.status).toBe('rendering');
    expect(claim.jsonBody.job.roles.video.state).toBe('running');

    // A second worker gets nothing: the job is taken.
    const second = await call('shorts.worker.claim', {}, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(second.jsonBody.job).toBeNull();

    const progress = await call('shorts.worker.progress', { id, role: 'video', state: 'running', note: '음성 합성 중' }, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(progress.statusCode).toBe(200);
    expect(progress.jsonBody.job.roles.video.note).toBe('음성 합성 중');

    const done = await call('shorts.worker.complete', {
      id,
      video: { name: 'shp.mp4', width: 1080, height: 1920, durationSec: 21.4, size: 2_100_000, hasAudio: true, posterUploaded: true },
    }, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(done.statusCode).toBe(200);
    expect(done.jsonBody.job.status).toBe('ready');
    expect(done.jsonBody.job.video.width).toBe(1080);
    expect(done.jsonBody.job.video.posterKey).toContain('poster.jpg');
    expect(done.jsonBody.job.qa.checks.find((check: any) => check.id === 'spec').status).toBe('pass');
    expect(done.jsonBody.job.roles.qa.state).toBe('done');
    expect(done.jsonBody.videoUrl).toContain('/api/files?shorts=');
    expect(done.jsonBody.videoUrl).toContain('inline=1');
    expect(done.jsonBody.downloadUrl).not.toContain('inline=1');

    const listed = await call('shorts.list', {}, cookie);
    expect(listed.jsonBody.jobs[0]).toMatchObject({ id, status: 'ready', progress: 100 });
  });

  it('fails a job with the reason the worker gave', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    await call('shorts.worker.claim', {}, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    const res = await call('shorts.worker.fail', { id, error: 'FFmpeg not found' }, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.job.status).toBe('failed');
    expect(res.jsonBody.job.error).toContain('FFmpeg');
  });

  it('rejects a video too large for the serverless body limit', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    const res = await call('shorts.worker.complete', {
      id,
      video: { width: 1080, height: 1920, durationSec: 20, size: 40 * 1024 * 1024, hasAudio: true },
    }, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(res.statusCode).toBe(413);
    expect(res.jsonBody.error).toBe('video_too_large');
  });

  it('believes the store, not the worker, about what arrived', async () => {
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', BLOB_TOKEN);
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    blobHead.mockResolvedValue({ size: 3_200_000, pathname: `shorts/${id}/video.mp4` });

    const res = await call('shorts.worker.complete', {
      id,
      // A worker that under-reports its size still gets the real one recorded.
      video: { width: 1080, height: 1920, durationSec: 22, size: 10, hasAudio: true, posterUploaded: true },
    }, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.job.video.size).toBe(3_200_000);
    expect(res.jsonBody.job.video.posterKey).toContain('poster.jpg');
  });

  it('refuses to finish a job whose file is not in the store', async () => {
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', BLOB_TOKEN);
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    blobHead.mockRejectedValue(new Error('not found'));

    const res = await call('shorts.worker.complete', {
      id,
      video: { width: 1080, height: 1920, durationSec: 22, size: 2_000_000, hasAudio: true },
    }, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(res.statusCode).toBe(404);
    expect(res.jsonBody.error).toBe('upload_not_found');
  });
});

describe('uploading straight to the store', () => {
  interface FilesRes extends MockRes { }

  function filesReq(body: unknown, query: Record<string, string>, headers: Record<string, string> = {}) {
    return {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', ...headers },
      body: JSON.stringify(body),
      query,
      socket: { remoteAddress: '127.0.0.1' },
    } as never;
  }

  async function callFiles(body: unknown, headers: Record<string, string> = {}): Promise<FilesRes> {
    const { default: handler } = await import('./files.js');
    const res = mockRes();
    await handler(filesReq(body, { op: 'shorts-upload' }, headers), res as never);
    return res;
  }

  const tokenRequest = (id: string, kind: 'video' | 'poster') => ({
    type: 'blob.generate-client-token',
    payload: {
      pathname: `shorts/${id}/${kind === 'poster' ? 'poster.jpg' : 'video.mp4'}`,
      clientPayload: JSON.stringify({ id, kind }),
      multipart: false,
    },
  });

  it('is closed to anyone without the worker credential', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    const anonymous = await callFiles(tokenRequest(id, 'video'));
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.jsonBody.error).toBe('worker_unauthorized');
    const stranger = await callFiles(tokenRequest(id, 'video'), { authorization: 'Bearer wrong-token-000000000' });
    expect(stranger.statusCode).toBe(401);
  });

  it('signs a token for this job’s own path (25 MB, one hour)', async () => {
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', BLOB_TOKEN);
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;

    const res = await callFiles(tokenRequest(id, 'video'), { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.type).toBe('blob.generate-client-token');
    expect(String(res.jsonBody.clientToken)).toMatch(/^vercel_blob_client_/);
  });

  it('will not sign a path that belongs to another job', async () => {
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', BLOB_TOKEN);
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    const body = tokenRequest(id, 'video');
    body.payload.pathname = 'shorts/shp_someoneelse/video.mp4';

    const res = await callFiles(body, { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(res.statusCode).toBe(400);
    expect(res.jsonBody.error).toBe('bad_pathname');
  });

  it('says so when the deployment has no direct upload', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    const res = await callFiles(tokenRequest(id, 'video'), { authorization: `Bearer ${WORKER_TOKEN}` });
    expect(res.statusCode).toBe(501);
    expect(res.jsonBody.error).toBe('direct_upload_unavailable');
  });
});

describe('editing, approval and numbers', () => {
  it('edits the script and rebuilds captions and SNS copy', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    const res = await call('shorts.update', {
      id,
      patch: {
        lines: [
          { role: 'hook', text: '이 패드 하나면 산책 뒤 정리가 쉬워집니다.' },
          { role: 'benefit', text: '6겹 흡수 구조라 바닥까지 새지 않습니다.' },
          { role: 'cta', text: '가격은 아래 링크에서 확인하세요.' },
          { role: 'disclosure', text: SHORTS_DISCLOSURE },
        ],
        affiliateLink: 'https://link.coupang.com/a/xyz',
      },
    }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.job.script.lines).toHaveLength(4);
    expect(res.jsonBody.job.captions[0].text).toContain('패드');
    expect(res.jsonBody.job.sns.description).toContain('https://link.coupang.com/a/xyz');
  });

  it('reads "직접 써봤다" as a failed QA and blocks approval', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    const edited = await call('shorts.update', {
      id,
      patch: { lines: [{ role: 'hook', text: '직접 써보니 정말 좋았습니다.' }, { role: 'disclosure', text: SHORTS_DISCLOSURE }] },
    }, cookie);
    expect(edited.jsonBody.job.qa.verdict).toBe('fail');

    const approve = await call('shorts.approve', { id }, cookie);
    expect(approve.statusCode).toBe(400);
    expect(approve.jsonBody.error).toBe('qa_failed');
  });

  it('approves a ready short and only then allows 게시 표시', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;

    const early = await call('shorts.publish', { id }, cookie);
    expect(early.statusCode).toBe(400);
    expect(early.jsonBody.error).toBe('not_approved');

    const approved = await call('shorts.approve', { id }, cookie);
    expect(approved.statusCode).toBe(200);
    expect(approved.jsonBody.job.status).toBe('approved');
    expect(approved.jsonBody.job.roles.qa.state).toBe('done');

    const published = await call('shorts.publish', { id }, cookie);
    expect(published.statusCode).toBe(200);
    expect(published.jsonBody.job.status).toBe('published');
    expect(published.jsonBody.job.publishedAt).toBeGreaterThan(0);
  });

  it('records views, clicks, orders and revenue', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    const res = await call('shorts.stats', { id, stats: { views: 1200, clicks: 48, orders: 5, revenue: 24000 } }, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.jsonBody.job.stats).toMatchObject({ views: 1200, clicks: 48, orders: 5, revenue: 24000 });
    expect(res.jsonBody.job.roles.performance.state).toBe('done');
  });

  it('deletes a finished job but not one being rendered', async () => {
    const cookie = await signIn();
    const created = await createJob(cookie);
    const id = created.jsonBody.job.id;
    await call('shorts.worker.claim', {}, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    const blocked = await call('shorts.delete', { id }, cookie);
    expect(blocked.statusCode).toBe(409);

    await call('shorts.worker.fail', { id, error: 'stopped' }, undefined, { authorization: `Bearer ${WORKER_TOKEN}` });
    const removed = await call('shorts.delete', { id }, cookie);
    expect(removed.statusCode).toBe(200);
    const listed = await call('shorts.list', {}, cookie);
    expect(listed.jsonBody.jobs).toEqual([]);
  });
});

describe('reading a Coupang link without being pointed somewhere else', () => {
  const publicLookup = async () => ['13.124.10.10'];

  it('knows which addresses are not on the public internet', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '198.18.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
      expect(addressIsPrivate(address)).toBe(true);
    }
    for (const address of ['13.124.10.10', '8.8.8.8', '1.1.1.1', '2001:4860:4860::8888']) {
      expect(addressIsPrivate(address)).toBe(false);
    }
  });

  it('refuses a host outside the allowlist, and a name that resolves inward', async () => {
    expect(await coupangHopRefusal(new URL('https://evil.example/p'), publicLookup)).toBe('offsite');
    expect(await coupangHopRefusal(new URL('https://www.coupang.com/p'), publicLookup)).toBeNull();
    expect(await coupangHopRefusal(new URL('https://www.coupang.com/p'), async () => ['10.0.0.5'])).toBe('private');
    // A name that cannot be resolved is not confirmed public: fail closed.
    expect(await coupangHopRefusal(new URL('https://www.coupang.com/p'), async () => [])).toBe('unsupported');
  });

  it('never requests the hop a redirect points at when it leaves Coupang', async () => {
    const requested: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      requested.push(String(input));
      return new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    }));
    const result = await previewCoupangProduct('https://link.coupang.com/a/abc123', publicLookup);
    expect(result.ok).toBe(false);
    expect(result.needsManual).toBe(true);
    expect(requested).toEqual(['https://link.coupang.com/a/abc123']);
  });

  it('follows one Coupang redirect and reads the product', async () => {
    const requested: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input);
      requested.push(url);
      if (url === 'https://link.coupang.com/a/abc123') {
        return new Response('', { status: 302, headers: { location: 'https://www.coupang.com/vp/products/7654321' } });
      }
      return new Response(
        '<html><head><meta property="og:title" content="대형견 배변패드 100매">'
        + '<meta property="og:image" content="https://image.coupangcdn.com/p.jpg"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }));
    const result = await previewCoupangProduct('https://link.coupang.com/a/abc123', publicLookup);
    expect(result.ok).toBe(true);
    expect(result.product?.name).toBe('대형견 배변패드 100매');
    expect(requested).toHaveLength(2);
    expect(requested[1]).toBe('https://www.coupang.com/vp/products/7654321');
  });

  it('refuses to keep chasing redirects', async () => {
    let hops = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      hops += 1;
      return new Response('', { status: 302, headers: { location: 'https://www.coupang.com/next' } });
    }));
    const result = await previewCoupangProduct('https://www.coupang.com/start', publicLookup);
    expect(result.ok).toBe(false);
    // The start plus two followed hops; the third redirect is not requested.
    expect(hops).toBe(3);
  });
});

describe('video links', () => {
  it('expire in thirty minutes, not six hours', async () => {
    const before = Date.now();
    const token = await import('./_shorts.js').then(shorts => shorts.signShortsFileToken({ s: 'shp_abc', f: 'video' }));
    expect(token).toBeTruthy();
    const payload = verifyShortsFileToken(token);
    expect(payload).toBeTruthy();
    expect(payload!.e - before).toBeLessThanOrEqual(SHORTS_FILE_TOKEN_TTL_MS + 1_000);
    expect(payload!.e - before).toBeGreaterThan(SHORTS_FILE_TOKEN_TTL_MS - 5_000);
  });
});

describe('team mapping', () => {
  it('saves and reads the role → staff mapping', async () => {
    const cookie = await signIn();
    const saved = await call('shorts.team.save', { team: { video: 'agent-1', qa: 'agent-2' } }, cookie);
    expect(saved.statusCode).toBe(200);
    expect(saved.jsonBody.team).toEqual({ video: 'agent-1', qa: 'agent-2' });
    const read = await call('shorts.team.get', {}, cookie);
    expect(read.jsonBody.team).toEqual({ video: 'agent-1', qa: 'agent-2' });
  });
});
