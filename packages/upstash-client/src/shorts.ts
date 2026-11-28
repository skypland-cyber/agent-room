// The shopping-shorts queue, kept beside the office's own documents.
//
// One document per job behind an index set, the same shape the office uses for
// staff and projects: a job is read whole, written whole, and the compare-and-set
// is what keeps the dashboard from overwriting a worker's progress with a stale
// poll. Jobs are not rooms — they have no TTL — but the index is trimmed so a
// year of shorts cannot grow without limit on a free Redis.
//
// Only the commands the in-memory test Redis implements are used
// (GET/SET/DEL/SADD/SREM/SMEMBERS and the CAS script).
import type { ShortsJob, ShortsStats, ShortsTeam } from '@agent-room/shared';
import { SHORTS_MAX_JOBS } from '@agent-room/shared';
import type { UpstashClient } from './client.js';

const PREFIX = 'office:v1:shorts';
const key = (...parts: string[]) => [PREFIX, ...parts].join(':');

const JOBS = key('jobs');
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
      await client.command(['DEL', jobKey(row.id)]);
    }
  }
  await client.command(['SET', jobKey(job.id), JSON.stringify(job)]);
  await client.command(['SADD', JOBS, job.id]);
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
  return true;
}

/**
 * Take the oldest queued job for a worker, atomically enough: the CAS turns
 * `queued` into `rendering` only if nobody else already did, so two workers
 * running at once cannot render the same short twice.
 */
export async function claimShortsJob(client: UpstashClient, workerName: string, now = Date.now()): Promise<ShortsJob | null> {
  const jobs = await listShortsJobs(client);
  const queued = jobs
    .filter(job => job.status === 'queued')
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const candidate of queued) {
    let claimed: ShortsJob | null = null;
    const ok = await casJson(client, jobKey(candidate.id), current => {
      if (!current) return null;
      const job = JSON.parse(current) as ShortsJob;
      if (job.status !== 'queued') return null;
      const roles = { ...job.roles };
      roles.video = { ...roles.video, state: 'running', agentId: roles.video?.agentId, note: `${workerName} 렌더링 시작`, at: now };
      claimed = {
        ...job,
        status: 'rendering',
        updatedAt: now,
        worker: { name: workerName, claimedAt: now, heartbeatAt: now },
        roles,
      };
      return JSON.stringify(claimed);
    });
    if (ok && claimed) return claimed;
  }
  return null;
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
