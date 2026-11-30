// The shorts queue is where the free plan is won or lost: the first version read
// the whole job index every twenty seconds, which cost up to ~870,000 Redis
// commands a day while the worker did nothing. These tests hold the replacement
// to its promise — an idle claim is one list pop, a claimed job is a handful of
// commands, and a worker that dies mid-render does not strand its job.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SHORTS_CLAIM_STALE_MS, createShortsJob, normalizeShortsProduct } from '@agent-room/shared';
import { installFakeRedis, type FakeRedis } from './fakeRedis.js';
import { createClient } from '../src/client.js';
import {
  claimShortsJob,
  createShortsJobRecord,
  deleteShortsJob,
  getShortsJob,
  listShortsJobs,
  recoverStalledShortsJob,
  releaseShortsClaim,
  updateShortsJob,
} from '../src/shorts.js';

let fake: FakeRedis;

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  fake = installFakeRedis();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const client = () => createClient({ url: 'https://example.upstash.io', token: 't' });

let counter = 0;
function job(now = Date.now()) {
  counter += 1;
  return createShortsJob({
    id: `shp_test${counter}`,
    now,
    product: normalizeShortsProduct({
      name: `테스트 상품 ${counter}`,
      price: '9,900',
      features: ['6겹 흡수 구조', '미끄럼 방지 바닥'],
    }),
  });
}

/** How many Redis commands the client actually sent. */
async function commands<T>(run: () => Promise<T>): Promise<{ result: T; count: number; names: string[] }> {
  const before = fake.log.length;
  const result = await run();
  const sent = fake.log.slice(before);
  return { result, count: sent.length, names: sent.map(cmd => String(cmd[0]).toUpperCase()) };
}

describe('the queue is one list', () => {
  it('puts a new job in the queue and hands it to exactly one worker', async () => {
    const store = client();
    const created = job();
    await createShortsJobRecord(store, created);

    const first = await claimShortsJob(store, 'pc-a');
    expect(first?.id).toBe(created.id);
    expect(first?.status).toBe('rendering');
    expect(first?.renderAttempts).toBe(1);

    // The job left the queue, so a second worker finds nothing.
    const second = await claimShortsJob(store, 'pc-b');
    expect(second).toBeNull();
  });

  it('takes the oldest job first', async () => {
    const store = client();
    const older = job(Date.now() - 60_000);
    const newer = job();
    await createShortsJobRecord(store, older);
    await createShortsJobRecord(store, newer);
    expect((await claimShortsJob(store, 'pc'))?.id).toBe(older.id);
    expect((await claimShortsJob(store, 'pc'))?.id).toBe(newer.id);
  });

  it('spends two commands on an idle claim whatever the history size', async () => {
    // The old claim read the whole index, so a long history made an idle poll
    // expensive. 0, 50 and 200 finished jobs must all cost the same two.
    const store = client();
    for (const total of [0, 50, 200]) {
      fake.store.clear();
      for (let index = 0; index < total; index += 1) {
        const created = job();
        await createShortsJobRecord(store, created);
        await claimShortsJob(store, 'seed');
        await releaseShortsClaim(store, created.id);
        await updateShortsJob(store, created.id, current => ({ ...current, status: 'ready' }));
      }
      if (total > 0) expect((await listShortsJobs(store)).length).toBe(total);

      const idle = await commands(() => claimShortsJob(store, 'pc'));
      expect(idle.result).toBeNull();
      // RPOP (empty) + LRANGE of the in-flight list: nothing per historical job.
      expect(idle.names).toEqual(['RPOP', 'LRANGE']);
    }
  });

  it('costs a handful of commands to claim a real job', async () => {
    const store = client();
    await createShortsJobRecord(store, job());
    const claimed = await commands(() => claimShortsJob(store, 'pc'));
    expect(claimed.result).not.toBeNull();
    expect(claimed.count).toBeLessThanOrEqual(5);
  });

  it('drops a deleted job instead of handing it out', async () => {
    const store = client();
    const created = job();
    await createShortsJobRecord(store, created);
    await deleteShortsJob(store, created.id);
    expect(await claimShortsJob(store, 'pc')).toBeNull();
    expect(await getShortsJob(store, created.id)).toBeNull();
  });
});

describe('a worker that stops reporting', () => {
  it('gives the job back to the queue once the heartbeat is stale', async () => {
    const store = client();
    const created = job();
    await createShortsJobRecord(store, created);
    const claimed = await claimShortsJob(store, 'pc-that-died');
    expect(claimed?.status).toBe('rendering');

    // Nothing happens while the heartbeat is fresh.
    expect(await recoverStalledShortsJob(store, Date.now())).toBe(false);

    const later = Date.now() + SHORTS_CLAIM_STALE_MS + 1_000;
    expect(await recoverStalledShortsJob(store, later)).toBe(true);
    const requeued = await getShortsJob(store, created.id);
    expect(requeued?.status).toBe('queued');
    expect(requeued?.worker).toBeUndefined();

    const retaken = await claimShortsJob(store, 'pc-again', later);
    expect(retaken?.id).toBe(created.id);
    expect(retaken?.renderAttempts).toBe(2);
  });

  it('fails a job that stalls three times instead of retrying forever', async () => {
    const store = client();
    const created = job();
    await createShortsJobRecord(store, created);
    await claimShortsJob(store, 'pc');
    // Pretend this is the third worker that took it and never came back.
    await updateShortsJob(store, created.id, current => ({ ...current, renderAttempts: 3 }));

    const later = Date.now() + SHORTS_CLAIM_STALE_MS + 1_000;
    expect(await recoverStalledShortsJob(store, later)).toBe(false);
    const failed = await getShortsJob(store, created.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toContain('응답 없이');
    expect(await claimShortsJob(store, 'pc', later)).toBeNull();
  });

  it('forgets a job that finished while it was listed in flight', async () => {
    const store = client();
    const created = job();
    await createShortsJobRecord(store, created);
    await claimShortsJob(store, 'pc');
    await updateShortsJob(store, created.id, current => ({ ...current, status: 'ready' }));
    // The worker never sent complete, so the id is still in the in-flight list.
    const later = Date.now() + SHORTS_CLAIM_STALE_MS + 1_000;
    expect(await recoverStalledShortsJob(store, later)).toBe(false);
    expect((await getShortsJob(store, created.id))?.status).toBe('ready');
    // The stale id is gone, so the next idle claim is a single pop again.
    const idle = await commands(() => claimShortsJob(store, 'pc', later));
    expect(idle.names).toEqual(['RPOP', 'LRANGE']);
  });
});
