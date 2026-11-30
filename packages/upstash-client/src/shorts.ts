// The shopping-shorts queue, kept beside the office's own documents.
//
// One document per job behind an index set, the same shape the office uses for
// staff and projects: a job is read whole, written whole, and the compare-and-set
// is what keeps the dashboard from overwriting a worker's progress with a stale
// poll. Jobs are not rooms — they have no TTL — but the index is trimmed so a
// year of shorts cannot grow without limit on a free Redis.
//
// The waiting jobs also sit in ONE list (`…:queue`), and that list is why the
// worker is affordable on a free plan: an idle claim is a single `RPOP` that
// answers nil, not the `SMEMBERS` + one `GET` per job the first version ran
// every twenty seconds (up to ~870,000 commands a day against a monthly budget
// of 500,000). A worker that dies mid-render leaves its id in `…:inflight`; the
// next idle claim notices the stale heartbeat and puts the job back in line.
//
// Only the commands the in-memory test Redis implements are used
// (GET/SET/DEL/SADD/SREM/SMEMBERS/RPOP/LPUSH/LREM/LRANGE and the CAS script).
import type { ShortsJob, ShortsStats, ShortsTeam } from '@agent-room/shared';
import { SHORTS_CLAIM_STALE_MS, SHORTS_MAX_JOBS, SHORTS_MAX_RENDER_ATTEMPTS } from '@agent-room/shared';
import type { UpstashClient } from './client.js';

const PREFIX = 'office:v1:shorts';
const key = (...parts: string[]) => [PREFIX, ...parts].join(':');

const JOBS = key('jobs');
/** Ids waiting for a worker, oldest at the tail (`RPOP` takes the oldest). */
const QUEUE = key('queue');
/** Ids a worker has taken and not finished; the crash-recovery trail. */
const INFLIGHT = key('inflight');
const TEAM = key('team');
const jobKey = (id: string) => key('job', id);

const CAS_SCRIPT =
  "-- shorts-cas\n" +
  "local cur = redis.call('GET', KEYS[1])\n" +
  "if ARGV[1] == 'absent' then\n" +
  "  if cur then return 0 end\n" +
  "else\n" +
  "  if cur ~= ARGV[2] then return 0 end\n" +
  "end\n" +
  "redis.call('SET', KEYS[1], ARGV[3])\n" +
  "return 1";

const CAS_ATTEMPTS = 5;
/** How many queue entries one claim call may discard before giving up. */
const CLAIM_POPS = 5;

async function readJson<T>(client: UpstashClient, keyName: string): Promise<T | null> {
  const raw = await client.command<string | null>(['GET', keyName]);
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function casJson(client: UpstashClient, keyName: string, mutate: (current: string | null) => string | null): Promise<boolean> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const current = await client.command<string | null>(['GET', keyName]);
    const next = mutate(current === undefined ? null : current);
    if (next === null) return false;
    const res = Number(await client.command<number>([
      'EVAL', CAS_SCRIPT, '1', keyName,
      current === null || current === undefined ? 'absent' : 'present',
      current ?? '',
      next,
    ]));
    if (res === 1) return true;
    await new Promise(resolve => setTimeout(resolve, 10 + Math.floor(Math.random() * 25)));
  }
  return false;
}

export async function listShortsJobs(client: UpstashClient): Promise<ShortsJob[]> {
  const ids = await client.command<string[] | null>(['SMEMBERS', JOBS]);
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const rows = await Promise.all(ids.filter(id => typeof id === 'string' && id).map(id => readJson<ShortsJob>(client, jobKey(id))));
  return rows
    .filter((row): row is ShortsJob => Boolean(row && row.id))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function getShortsJob(client: UpstashClient, id: string): Promise<ShortsJob | null> {
  if (!/^[a-z0-9_-]{1,60}$/i.test(id)) return null;
  return readJson<ShortsJob>(client, jobKey(id));
}

/** Write a job, trimming the oldest entries out of the index past the cap. */
export async function createShortsJobRecord(client: UpstashClient, job: ShortsJob): Promise<ShortsJob> {
  const existing = await client.command<string[] | null>(['SMEMBERS', JOBS]);
  const ids = Array.isArray(existing) ? existing.filter((id): id is string => typeof id === 'string') : [];
  if (ids.length >= SHORTS_MAX_JOBS) {
    const rows = await Promise.all(ids.map(id => readJson<ShortsJob>(client, jobKey(id))));
    const ordered = rows
      .filter((row): row is ShortsJob => Boolean(row && row.id))
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, Math.max(1, ids.length - SHORTS_MAX_JOBS + 1));
    // A job that is still not finished is never dropped, however old it is.
    for (const row of ordered.filter(row => row.status !== 'rendering' && row.status !== 'queued')) {
      await client.command(['SREM', JOBS, row.id]);
      await client.command(['LREM', QUEUE, '0', row.id]);
      await client.command(['DEL', jobKey(row.id)]);
    }
  }
  // The document, the dashboard index and the worker queue in one round trip.
  await client.command(['SET', jobKey(job.id), JSON.stringify(job)]);
  await client.command(['SADD', JOBS, job.id]);
  await client.command(['LPUSH', QUEUE, job.id]);
  return job;
}

/**
 * Read-modify-write a job under CAS. The worker and the dashboard write the
 * same document, so the mutator re-reads on a lost race instead of clobbering.
 */
export async function updateShortsJob(
  client: UpstashClient,
  id: string,
  mutate: (job: ShortsJob) => ShortsJob,
): Promise<ShortsJob> {
  let result: ShortsJob | null = null;
  const ok = await casJson(client, jobKey(id), current => {
    if (!current) return null;
    try {
      result = mutate(JSON.parse(current) as ShortsJob);
      return JSON.stringify(result);
    } catch {
      return null;
    }
  });
  if (!ok || !result) throw new Error(`No shorts job with id ${id}.`);
  return result;
}

export async function deleteShortsJob(client: UpstashClient, id: string): Promise<boolean> {
  const existing = await readJson<ShortsJob>(client, jobKey(id));
  if (!existing) return false;
  await client.command(['DEL', jobKey(id)]);
  await client.command(['SREM', JOBS, id]);
  // A deleted job must not be handed to a worker later.
  await client.command(['LREM', QUEUE, '0', id]);
  await client.command(['LREM', INFLIGHT, '0', id]);
  return true;
}

/** A worker finished (or gave up on) a job: it is no longer in its hands. */
export async function releaseShortsClaim(client: UpstashClient, id: string): Promise<void> {
  await client.command(['LREM', INFLIGHT, '0', id]);
}

/**
 * Take the oldest queued job for a worker.
 *
 * Cost: one `RPOP` when there is nothing to do, and `RPOP` + `GET` + the CAS
 * script + `LPUSH` for a job. Two workers cannot take the same short: the CAS
 * turns `queued` into `rendering` only if nobody else already did.
 */
export async function claimShortsJob(client: UpstashClient, workerName: string, now = Date.now()): Promise<ShortsJob | null> {
  for (let pop = 0; pop < CLAIM_POPS; pop += 1) {
    const id = await client.command<string | null>(['RPOP', QUEUE]);
    if (id === null || id === undefined || typeof id !== 'string' || !id) {
      // Nothing waiting. Before going quiet, take back a render whose worker
      // stopped reporting — the job would otherwise sit in `rendering` forever.
      const requeued = await recoverStalledShortsJob(client, now);
      if (!requeued) return null;
      continue;
    }
    let claimed: ShortsJob | null = null;
    const ok = await casJson(client, jobKey(id), current => {
      if (!current) return null;
      const job = JSON.parse(current) as ShortsJob;
      if (job.status !== 'queued') return null;
      const roles = { ...job.roles };
      roles.video = { ...roles.video, state: 'running', agentId: roles.video?.agentId, note: `${workerName} 렌더링 시작`, at: now };
      claimed = {
        ...job,
        status: 'rendering',
        updatedAt: now,
        renderAttempts: (job.renderAttempts ?? 0) + 1,
        worker: { name: workerName, claimedAt: now, heartbeatAt: now },
        roles,
      };
      return JSON.stringify(claimed);
    });
    if (ok && claimed) {
      const taken: ShortsJob = claimed;
      await client.command(['LPUSH', INFLIGHT, taken.id]);
      return taken;
    }
    // The id was stale — deleted, or taken and finished by another worker — so
    // it is simply dropped and the next one is tried.
  }
  return null;
}

/**
 * Put a job back in line when the worker holding it stopped reporting.
 *
 * Called from the idle path of `claimShortsJob`, so it costs `LRANGE` only when
 * the queue is already empty and the in-flight list is small (one entry per
 * running worker). A job that stalls `SHORTS_MAX_RENDER_ATTEMPTS` times is
 * failed instead of being retried forever.
 */
export async function recoverStalledShortsJob(client: UpstashClient, now = Date.now()): Promise<boolean> {
  const rows = await client.command<string[] | null>(['LRANGE', INFLIGHT, '0', '-1']);
  if (!Array.isArray(rows) || rows.length === 0) return false;
  let requeued = false;
  for (const id of rows.filter((row): row is string => typeof row === 'string' && Boolean(row))) {
    const job = await readJson<ShortsJob>(client, jobKey(id));
    if (!job) {
      await client.command(['LREM', INFLIGHT, '0', id]);
      continue;
    }
    if (job.status !== 'rendering') {
      // Finished, failed or deleted while we were not looking: nothing to recover.
      await client.command(['LREM', INFLIGHT, '0', id]);
      continue;
    }
    const beat = job.worker?.heartbeatAt ?? job.worker?.claimedAt ?? 0;
    if (now - beat < SHORTS_CLAIM_STALE_MS) continue;
    const attempts = job.renderAttempts ?? 1;
    if (attempts >= SHORTS_MAX_RENDER_ATTEMPTS) {
      const ok = await casJson(client, jobKey(id), current => {
        if (!current) return null;
        const stalled = JSON.parse(current) as ShortsJob;
        if (stalled.status !== 'rendering') return null;
        const roles = { ...stalled.roles };
        roles.video = { ...roles.video, state: 'error', note: '워커가 응답하지 않아 중단', at: now };
        return JSON.stringify({
          ...stalled,
          status: 'failed',
          updatedAt: now,
          error: `렌더 워커가 ${attempts}번 응답 없이 멈췄습니다. PC의 워커를 확인한 뒤 다시 만들어 주세요.`,
          roles,
        } satisfies ShortsJob);
      });
      if (ok) await client.command(['LREM', INFLIGHT, '0', id]);
      continue;
    }
    const ok = await casJson(client, jobKey(id), current => {
      if (!current) return null;
      const stalled = JSON.parse(current) as ShortsJob;
      if (stalled.status !== 'rendering') return null;
      const roles = { ...stalled.roles };
      roles.video = { ...roles.video, state: 'waiting', note: '중단된 렌더 — 다시 대기열에 넣었습니다', at: now };
      return JSON.stringify({
        ...stalled,
        status: 'queued',
        updatedAt: now,
        worker: undefined,
        roles,
      } satisfies ShortsJob);
    });
    if (!ok) continue;
    await client.command(['LREM', INFLIGHT, '0', id]);
    await client.command(['LPUSH', QUEUE, id]);
    requeued = true;
  }
  return requeued;
}

export async function readShortsTeam(client: UpstashClient): Promise<ShortsTeam> {
  const stored = await readJson<ShortsTeam>(client, TEAM);
  return stored && typeof stored === 'object' ? stored : {};
}

export async function saveShortsTeam(client: UpstashClient, team: ShortsTeam): Promise<ShortsTeam> {
  await client.command(['SET', TEAM, JSON.stringify(team)]);
  return team;
}

/** How many jobs were started on the KST day `now` falls in (the daily cap). */
export function shortsTodayCount(jobs: ShortsJob[], now = Date.now()): number {
  const kst = new Date(now + 9 * 60 * 60 * 1000);
  const dayStart = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - 9 * 60 * 60 * 1000;
  return jobs.filter(job => job.createdAt >= dayStart).length;
}

export function emptyShortsStats(): ShortsStats {
  return { views: 0, clicks: 0, orders: 0, revenue: 0 };
}
