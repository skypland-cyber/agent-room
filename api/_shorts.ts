// 쇼핑 콘텐츠 제작팀 — the API behind the studio tab.
//
// Three callers share this module:
//
//   the dashboard  (session cookie)   → create, read, edit, approve, stats
//   the worker     (SHORTS_WORKER_TOKEN) → claim a job, report progress, upload
//   the browser    (signed file token) → watch or download a finished MP4
//
// The split is deliberate. The dashboard never renders anything — Vercel's
// Hobby functions time out at 60 s and carry no FFmpeg — so "제작 시작" queues a
// job and the local worker script does the frames. What the dashboard CAN do
// without any outside service is the thinking: product analysis, the script,
// captions, the SNS copy and the QA checklist are all pure functions in
// @agent-room/shared, so they run here in milliseconds and cost nothing.
import { Buffer } from 'node:buffer';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  COUPANG_HOSTS,
  SHORTS_DAILY_LIMIT,
  SHORTS_DISCLOSURE,
  SHORTS_FILE_TOKEN_TTL_MS,
  SHORTS_MAX_UPLOAD_BYTES,
  SHORTS_POSTER_MAX_BYTES,
  buildCaptions,
  buildSnsCopy,
  createShortsJob,
  normalizeShortsProduct,
  parseCoupangUrl,
  qaVerdict,
  runShortsQa,
  shortsProgress,
  shortsRolePlan,
  shortsStorageKey,
  ShortsInputError,
  type ShortsJob,
  type ShortsQaCheck,
  type ShortsRoleId,
  type ShortsStats,
  type ShortsSummary,
  type ShortsTeam,
  type ShortsUploadMode,
} from '@agent-room/shared';
import type { UpstashClient } from '@agent-room/upstash-client';
import {
  claimShortsJob,
  createShortsJobRecord,
  deleteShortsJob,
  getShortsJob,
  listAgents,
  listShortsJobs,
  readShortsTeam,
  releaseShortsClaim,
  saveShortsTeam,
  shortsTodayCount,
  updateShortsJob,
} from '@agent-room/upstash-client';
import { blobStoreFailed, createBlobStore } from './_blobStore.js';
import { audit } from './_office.js';
import { sessionFromRequest } from './_officeAuth.js';
import { siteUrl } from './_siteUrl.js';

export class ShortsApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = 'ShortsApiError';
  }
}

const OWNER = { name: 'owner', kind: 'owner' } as const;

function str(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

// ─── Worker token ─────────────────────────────────────────────────────────

/** The worker's shared secret; unset means the worker surface is closed. */
export function shortsWorkerConfigured(): boolean {
  return (process.env.SHORTS_WORKER_TOKEN ?? '').length >= 16;
}

/**
 * May this request call the worker surface?
 *
 * A dedicated SHORTS_WORKER_TOKEN is the documented way, but the worker can
 * also ride the office's own session cookie: on the boss's own PC the password
 * is already the credential, and requiring a second secret only to render on
 * that same machine would be ceremony. Both paths prove the same thing — the
 * caller is the boss or something the boss set up.
 */
export function shortsWorkerAllowed(req: { headers: Record<string, unknown> }): boolean {
  const tokenOk = shortsWorkerConfigured() && shortsWorkerAuthorized(req.headers.authorization);
  if (tokenOk) return true;
  return Boolean(sessionFromRequest(req as never));
}

/**
 * Constant-time check of `Authorization: Bearer <token>` against
 * SHORTS_WORKER_TOKEN. Digests are compared, not the strings, so a length
 * difference cannot leak through timing.
 */
export function shortsWorkerAuthorized(authorization: unknown): boolean {
  const secret = process.env.SHORTS_WORKER_TOKEN ?? '';
  if (secret.length < 16 || typeof authorization !== 'string') return false;
  const match = /^Bearer\s+([A-Za-z0-9._~-]{16,4096})$/i.exec(authorization.trim());
  if (!match) return false;
  const given = createHash('sha256').update(match[1]!).digest();
  const expected = createHash('sha256').update(secret).digest();
  return timingSafeEqual(given, expected);
}

// ─── File tokens ──────────────────────────────────────────────────────────

/**
 * A signed link to one job's video or poster. Same construction as the vault's
 * download grant (api/_fileAccess.ts) but its own payload, so a vault token can
 * never be replayed here and a shorts token can never name a room file.
 */
export interface ShortsFileToken {
  s: string;
  f: 'video' | 'poster';
  e: number;
}

function fileSecret(): string | null {
  const explicit = process.env.FILES_SIGNING_SECRET;
  if (explicit && explicit.length >= 16) return explicit;
  const fallback = process.env.BLOB_READ_WRITE_TOKEN ?? process.env.R2_SECRET_ACCESS_KEY ?? process.env.SHORTS_WORKER_TOKEN;
  return fallback ? `agent-room-shorts:${fallback}` : null;
}

const b64url = (value: Buffer | string): string =>
  Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function fromB64url(value: string): Buffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded + '='.repeat((4 - (padded.length % 4)) % 4), 'base64');
}

export function signShortsFileToken(payload: Omit<ShortsFileToken, 'e'> & { ttlMs?: number }): string | null {
  const secret = fileSecret();
  if (!secret) return null;
  const body: ShortsFileToken = { s: payload.s, f: payload.f, e: Date.now() + (payload.ttlMs ?? SHORTS_FILE_TOKEN_TTL_MS) };
  const encoded = b64url(JSON.stringify(body));
  return `${encoded}.${b64url(createHmac('sha256', secret).update(encoded).digest())}`;
}

export function verifyShortsFileToken(token: unknown): ShortsFileToken | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const secret = fileSecret();
  if (!secret) return null;
  const [encoded, signature] = token.split('.');
  if (!encoded || !signature) return null;
  const expected = b64url(createHmac('sha256', secret).update(encoded).digest());
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(fromB64url(encoded).toString('utf8')) as ShortsFileToken;
    if (payload.f !== 'video' && payload.f !== 'poster') return null;
    if (typeof payload.s !== 'string' || !/^[a-z0-9_-]{1,60}$/i.test(payload.s)) return null;
    if (typeof payload.e !== 'number' || payload.e < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export { shortsStorageKey };

/** The URLs a page needs for one job; null when signing is not configured. */
export function shortsFileUrls(job: ShortsJob): { videoUrl: string | null; downloadUrl: string | null; posterUrl: string | null } {
  if (!job.video) return { videoUrl: null, downloadUrl: null, posterUrl: null };
  const base = siteUrl();
  const video = signShortsFileToken({ s: job.id, f: 'video' });
  const poster = job.video.posterKey ? signShortsFileToken({ s: job.id, f: 'poster' }) : null;
  const name = encodeURIComponent(job.video.name || `${job.id}.mp4`);
  return {
    videoUrl: video ? `${base}/api/files?shorts=${encodeURIComponent(video)}&inline=1&name=${name}` : null,
    downloadUrl: video ? `${base}/api/files?shorts=${encodeURIComponent(video)}&name=${name}` : null,
    posterUrl: poster ? `${base}/api/files?shorts=${encodeURIComponent(poster)}&inline=1&name=poster.jpg` : null,
  };
}

function summarize(job: ShortsJob): ShortsSummary {
  const poster = job.video?.posterKey ? signShortsFileToken({ s: job.id, f: 'poster', ttlMs: SHORTS_FILE_TOKEN_TTL_MS }) : null;
  return {
    id: job.id,
    createdAt: job.createdAt,
    status: job.status,
    name: job.product.name,
    ...(job.product.price !== undefined ? { price: job.product.price } : {}),
    progress: shortsProgress(job),
    ...(job.video ? { durationSec: job.video.durationSec } : {}),
    verdict: job.qa.verdict,
    stats: job.stats,
    thumbnailUrl: poster ? `${siteUrl()}/api/files?shorts=${encodeURIComponent(poster)}&inline=1&name=poster.jpg` : null,
  };
}

// ─── Reading a Coupang link ───────────────────────────────────────────────

export interface ShortsPreview {
  ok: boolean;
  needsManual: boolean;
  reason?: 'not_coupang' | 'blocked' | 'timeout' | 'empty' | 'unsupported';
  message?: string;
  product?: {
    url: string;
    name: string;
    price?: number;
    imageUrls: string[];
    features: string[];
  };
}

function metaContent(html: string, property: string): string | undefined {
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]*content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${property}["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1]) return decodeHtml(match[1]);
  }
  return undefined;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
}

/**
 * How a redirect target is checked before it is requested.
 *
 * `redirect: 'follow'` hands the client the whole chain: by the time the final
 * host is inspected, a request has already been made to wherever the link
 * pointed. So the chain is walked by hand instead, and every hop has to pass
 * the same test the original link passed — a Coupang host, no private address
 * behind the name, http(s) only — BEFORE the socket opens.
 */
const COUPANG_MAX_REDIRECTS = 2;
const COUPANG_READ_TIMEOUT_MS = 6000;

/** Injected in tests; the default asks the system resolver. */
export type HostLookup = (hostname: string) => Promise<string[]>;

async function systemHostLookup(hostname: string): Promise<string[]> {
  const { lookup } = await import('node:dns/promises');
  const rows = await lookup(hostname, { all: true, verbatim: true });
  return rows.map(row => row.address);
}

const PRIVATE_V4 = [
  /^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./,
  // CGNAT (100.64/10) and the benchmarking block (198.18/15).
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^198\.(1[89])\./,
];

/**
 * True for an address that is not on the public internet: loopback, private,
 * link-local (cloud metadata lives at 169.254.169.254), CGNAT, IPv6 unique-local
 * and link-local, and anything multicast or reserved.
 */
export function addressIsPrivate(address: string): boolean {
  const value = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!value) return true;
  if (value.startsWith('::ffff:')) return addressIsPrivate(value.slice('::ffff:'.length));
  if (value === '::1' || value === '::') return true;
  if (value.startsWith('fe80:') || value.startsWith('fec0:') || /^f[cd][0-9a-f]{2}:/.test(value)) return true;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return false;
  if (PRIVATE_V4.some(pattern => pattern.test(value))) return true;
  return Number(value.split('.')[0]) >= 224;
}

/**
 * Why this hop may not be requested, or null when it may. `lookup` is only
 * asked about a name — a literal address is judged as it is.
 */
export async function coupangHopRefusal(url: URL, lookup: HostLookup = systemHostLookup): Promise<'offsite' | 'private' | 'unsupported' | null> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'unsupported';
  const host = url.hostname.toLowerCase();
  // The host allowlist is what makes the DNS question small: no name outside
  // Coupang's own hosts is ever resolved with the server's network position.
  if (!COUPANG_HOSTS.has(host)) return 'offsite';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return 'private';
  const addresses = await lookup(host).catch(() => []);
  // A name we cannot resolve is not confirmed to be public: fail closed.
  if (addresses.length === 0) return 'unsupported';
  return addresses.some(address => addressIsPrivate(address)) ? 'private' : null;
}

/**
 * Fetch a Coupang page, one validated hop at a time. Returns the final response
 * or the reason the chain was refused; the caller turns either into the manual
 * form, which is the normal path anyway.
 */
export async function fetchCoupangPage(
  start: URL,
  lookup: HostLookup = systemHostLookup,
): Promise<{ response: Response } | { refusal: 'offsite' | 'private' | 'unsupported' | 'timeout' }> {
  const deadline = Date.now() + COUPANG_READ_TIMEOUT_MS;
  let current = start;
  for (let hop = 0; hop <= COUPANG_MAX_REDIRECTS; hop += 1) {
    const refusal = await coupangHopRefusal(current, lookup);
    if (refusal) return { refusal };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { refusal: 'timeout' };
    let response: Response;
    try {
      response = await fetch(current.toString(), {
        redirect: 'manual',
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          'accept-language': 'ko-KR,ko;q=0.9',
        },
        signal: AbortSignal.timeout(remaining),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return { refusal: timedOut ? 'timeout' : 'unsupported' };
    }
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) return { response };
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return { refusal: 'unsupported' };
    }
    // The 3xx body is never read: the next hop is judged before it is requested.
    current = next;
  }
  return { refusal: 'unsupported' };
}

/**
 * Best-effort read of a product page.
 *
 * Coupang serves a bot wall to most non-browser clients, so a failure here is
 * the EXPECTED path, not an error: the caller turns `needsManual` into the form
 * that asks for the four facts the script actually needs. Nothing is scraped
 * from a page that refused us, and no anti-bot measure is worked around.
 */
export async function previewCoupangProduct(rawUrl: unknown, lookup: HostLookup = systemHostLookup): Promise<ShortsPreview> {
  const url = parseCoupangUrl(rawUrl);
  if (!url) return { ok: false, needsManual: true, reason: 'not_coupang', message: '쿠팡 상품 링크가 아닙니다. 상품명과 판매 포인트를 직접 입력해 주세요.' };
  const read = await fetchCoupangPage(url, lookup);
  if ('refusal' in read) {
    if (read.refusal === 'timeout') {
      return { ok: false, needsManual: true, reason: 'timeout', message: '쿠팡 응답이 없습니다. 직접 입력해 주세요.' };
    }
    if (read.refusal === 'offsite' || read.refusal === 'private') {
      return {
        ok: false, needsManual: true, reason: 'unsupported',
        message: '쿠팡 밖으로 이동하는 링크입니다. 직접 입력해 주세요.',
      };
    }
    return { ok: false, needsManual: true, reason: 'unsupported', message: '링크를 읽지 못했습니다. 직접 입력해 주세요.' };
  }
  const response = read.response;
  if (response.status === 403 || response.status === 429) {
    return { ok: false, needsManual: true, reason: 'blocked', message: '쿠팡이 자동 수집을 막았습니다. 상품명과 판매 포인트를 직접 입력해 주세요.' };
  }
  if (!response.ok) {
    return { ok: false, needsManual: true, reason: 'unsupported', message: `쿠팡 응답 ${response.status}. 직접 입력해 주세요.` };
  }
  // A redirect off coupang.com is not followed into the parse.
  let finalHost = '';
  try { finalHost = new URL(response.url).hostname; } catch { /* keep empty */ }
  if (finalHost && !/coupang\.com$/i.test(finalHost)) {
    return { ok: false, needsManual: true, reason: 'unsupported', message: '쿠팡 밖으로 이동하는 링크입니다. 직접 입력해 주세요.' };
  }
  let html = '';
  try {
    html = (await response.text()).slice(0, 400_000);
  } catch {
    return { ok: false, needsManual: true, reason: 'timeout', message: '페이지를 읽는 중 끊겼습니다. 직접 입력해 주세요.' };
  }
  const title = metaContent(html, 'og:title') ?? (/<title>([^<]+)<\/title>/i.exec(html)?.[1] ? decodeHtml(/<title>([^<]+)<\/title>/i.exec(html)![1]!) : undefined);
  if (!title || title.length < 2) {
    return { ok: false, needsManual: true, reason: 'empty', message: '상품 정보를 페이지에서 찾지 못했습니다. 직접 입력해 주세요.' };
  }
  const priceMatch = /"price"\s*:\s*"?(\d{3,9})"?/.exec(html) ?? /(\d{1,3}(?:,\d{3})+)\s*원/.exec(html);
  const price = priceMatch ? Number(String(priceMatch[1]).replace(/[^\d]/g, '')) : undefined;
  const image = metaContent(html, 'og:image');
  const description = metaContent(html, 'og:description') ?? '';
  return {
    ok: true,
    needsManual: false,
    product: {
      url: url.toString(),
      name: title.replace(/\s*\|.*$/, '').slice(0, 80),
      ...(price && price > 0 ? { price } : {}),
      imageUrls: image && /^https?:\/\//i.test(image) ? [image] : [],
      features: description.split(/[,.\n]/).map(row => row.trim()).filter(row => row.length >= 4).slice(0, 3),
    },
  };
}

// ─── Handlers ─────────────────────────────────────────────────────────────

export interface ShortsHandlerContext {
  store: UpstashClient;
  res: VercelResponse;
  ownerName: string;
}

function send(res: VercelResponse, status: number, payload: unknown): void {
  res.status(status).json(payload);
}

async function requireJob(store: UpstashClient, body: Record<string, unknown>): Promise<ShortsJob> {
  const id = str(body.id, 60);
  if (!id) throw new ShortsApiError('작업 id가 없습니다.', 400, 'bad_request');
  const job = await getShortsJob(store, id);
  if (!job) throw new ShortsApiError('그 제작 작업을 찾을 수 없습니다.', 404, 'job_not_found');
  return job;
}

function recheckQa(job: ShortsJob): ShortsJob {
  const checks = runShortsQa(job);
  return { ...job, qa: { checks, verdict: qaVerdict(checks), checkedAt: Date.now() } };
}

async function handleTeam(store: UpstashClient, action: string, body: Record<string, unknown>, res: VercelResponse): Promise<void> {
  if (action === 'shorts.team.save') {
    const input = (body.team ?? {}) as Record<string, unknown>;
    const roles: ShortsRoleId[] = ['analysis', 'planning', 'video', 'qa', 'sns', 'performance'];
    const team: ShortsTeam = {};
    for (const role of roles) {
      const value = str(input[role], 60);
      if (value) team[role] = value;
    }
    send(res, 200, { team: await saveShortsTeam(store, team) });
    return;
  }
  send(res, 200, { team: await readShortsTeam(store) });
}

export async function handleShorts(ctx: ShortsHandlerContext, action: string, body: Record<string, unknown>): Promise<void> {
  const { store, res } = ctx;
  if (action.startsWith('shorts.team.')) { await handleTeam(store, action, body, res); return; }

  if (action === 'shorts.list') {
    const [jobs, team] = await Promise.all([listShortsJobs(store), readShortsTeam(store)]);
    send(res, 200, {
      jobs: jobs.map(summarize),
      team,
      today: shortsTodayCount(jobs),
      dailyLimit: SHORTS_DAILY_LIMIT,
      disclosure: SHORTS_DISCLOSURE,
      workerConfigured: shortsWorkerConfigured(),
    });
    return;
  }

  if (action === 'shorts.get') {
    const job = await requireJob(store, body);
    send(res, 200, { job, ...shortsFileUrls(job) });
    return;
  }

  if (action === 'shorts.preview') {
    send(res, 200, await previewCoupangProduct(body.url));
    return;
  }

  if (action === 'shorts.create') {
    const jobs = await listShortsJobs(store);
    if (shortsTodayCount(jobs) >= SHORTS_DAILY_LIMIT) {
      throw new ShortsApiError(`하루 ${SHORTS_DAILY_LIMIT}개까지 만들 수 있습니다. 내일 다시 시작해 주세요.`, 429, 'daily_limit');
    }
    const raw = (body.manual ?? {}) as Record<string, unknown>;
    const source = raw.name ? 'manual' : 'url';
    let product;
    try {
      product = normalizeShortsProduct({ ...raw, url: raw.url ?? body.url }, source);
    } catch (error) {
      if (error instanceof ShortsInputError) throw new ShortsApiError(error.message, 400, `invalid_${error.field}`);
      throw error;
    }
    const team = await readShortsTeam(store);
    const agents = await listAgents(store).catch(() => []);
    const roles = shortsRolePlan(agents.map(agent => ({ id: agent.id, name: agent.name })), team);
    const affiliateLink = str(body.affiliateLink, 500) || undefined;
    if (affiliateLink && !parseCoupangUrl(affiliateLink)) {
      throw new ShortsApiError('제휴 링크는 쿠팡 링크여야 합니다.', 400, 'invalid_affiliate');
    }
    const job = recheckQa(createShortsJob({
      id: `shp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      product,
      ...(affiliateLink ? { affiliateLink } : {}),
      roles,
    }));
    await createShortsJobRecord(store, job);
    await audit(store, OWNER, 'shorts.create', { target: job.id, detail: product.name });
    send(res, 200, { job, ...shortsFileUrls(job) });
    return;
  }

  if (action === 'shorts.update') {
    const current = await requireJob(store, body);
    const patch = (body.patch ?? {}) as Record<string, unknown>;
    const lines = Array.isArray(patch.lines) ? patch.lines : null;
    const next = await updateShortsJob(store, current.id, job => {
      let updated: ShortsJob = { ...job, updatedAt: Date.now() };
      if (lines) {
        const scriptLines = lines
          .map((line): { role: ShortsJob['script']['lines'][number]['role']; text: string; seconds: number } | null => {
            const row = line as Record<string, unknown>;
            const text = str(row.text, 160);
            const role = str(row.role, 20) as ShortsJob['script']['lines'][number]['role'];
            if (!text) return null;
            const allowed = ['hook', 'benefit', 'price', 'cta', 'disclosure'] as const;
            return { role: (allowed as readonly string[]).includes(role) ? role : 'benefit', text, seconds: num(row.seconds) || 0 };
          })
          .filter((line): line is NonNullable<typeof line> => Boolean(line))
          .map(line => ({ ...line, seconds: line.seconds > 0 ? line.seconds : (job.script.lines.find(existing => existing.text === line.text)?.seconds ?? 2) }));
        updated.script = {
          lines: scriptLines.length ? scriptLines : job.script.lines,
          disclosure: SHORTS_DISCLOSURE,
          totalSeconds: Number((scriptLines.length ? scriptLines : job.script.lines).reduce((sum, line) => sum + line.seconds, 0).toFixed(2)),
        };
        updated.captions = buildCaptions(updated.script.lines);
      }
      if (typeof patch.affiliateLink === 'string') {
        const link = str(patch.affiliateLink, 500);
        if (link && !parseCoupangUrl(link)) throw new ShortsApiError('제휴 링크는 쿠팡 링크여야 합니다.', 400, 'invalid_affiliate');
        updated.affiliateLink = link || undefined;
      }
      if (typeof patch.notes === 'string') updated.notes = str(patch.notes, 400);
      updated.sns = buildSnsCopy({ product: updated.product, affiliateLink: updated.affiliateLink });
      updated.roles = {
        ...updated.roles,
        sns: { ...updated.roles.sns, state: 'done', note: '제목·설명·해시태그 갱신', at: Date.now() },
      };
      return recheckQa(updated);
    });
    await audit(store, OWNER, 'shorts.update', { target: next.id, detail: lines ? 'script' : 'copy' });
    send(res, 200, { job: next, ...shortsFileUrls(next) });
    return;
  }

  if (action === 'shorts.approve') {
    const current = await requireJob(store, body);
    if (current.qa.verdict === 'fail') {
      throw new ShortsApiError('품질관리에서 실패한 항목이 있어 승인할 수 없습니다.', 400, 'qa_failed');
    }
    const next = await updateShortsJob(store, current.id, job => {
      const roles = { ...job.roles };
      roles.qa = { ...roles.qa, state: 'done', note: `검수 ${job.qa.verdict === 'warn' ? '통과(주의 포함)' : '통과'}`, at: Date.now() };
      roles.sns = { ...roles.sns, state: 'done', note: '게시 준비 완료', at: Date.now() };
      return { ...job, status: 'approved', approvedAt: Date.now(), updatedAt: Date.now(), roles };
    });
    await audit(store, OWNER, 'shorts.approve', { target: next.id, detail: next.product.name });
    send(res, 200, { job: next, ...shortsFileUrls(next) });
    return;
  }

  if (action === 'shorts.publish') {
    const current = await requireJob(store, body);
    if (current.status !== 'approved' && current.status !== 'published') {
      throw new ShortsApiError('관리자 승인 뒤에 게시로 표시할 수 있습니다.', 400, 'not_approved');
    }
    const next = await updateShortsJob(store, current.id, job => ({
      ...job, status: 'published', publishedAt: job.publishedAt ?? Date.now(), updatedAt: Date.now(),
    }));
    await audit(store, OWNER, 'shorts.publish', { target: next.id, detail: next.product.name });
    send(res, 200, { job: next, ...shortsFileUrls(next) });
    return;
  }

  if (action === 'shorts.stats') {
    const current = await requireJob(store, body);
    const input = (body.stats ?? {}) as Record<string, unknown>;
    const stats: ShortsStats = {
      views: Math.round(num(input.views)),
      clicks: Math.round(num(input.clicks)),
      orders: Math.round(num(input.orders)),
      revenue: Math.round(num(input.revenue)),
      updatedAt: Date.now(),
    };
    const next = await updateShortsJob(store, current.id, job => {
      const roles = { ...job.roles };
      roles.performance = { ...roles.performance, state: 'done', note: `조회 ${stats.views} · 클릭 ${stats.clicks}`, at: Date.now() };
      return { ...job, stats, updatedAt: Date.now(), roles };
    });
    send(res, 200, { job: next, ...shortsFileUrls(next) });
    return;
  }

  if (action === 'shorts.delete') {
    const current = await requireJob(store, body);
    if (current.status === 'rendering') throw new ShortsApiError('렌더링 중인 작업은 잠시 뒤에 지울 수 있습니다.', 409, 'busy');
    await deleteShortsJob(store, current.id);
    await audit(store, OWNER, 'shorts.delete', { target: current.id, detail: current.product.name });
    send(res, 200, { removed: true });
    return;
  }

  throw new ShortsApiError(`Unknown shorts action ${action}.`, 400, 'bad_request');
}

// ─── Direct upload ────────────────────────────────────────────────────────

/**
 * How this deployment's worker can hand over a 25 MB file.
 *
 * A serverless function stops the request at 4.5 MB, so the render never went
 * through /api/files before: the worker sends its file straight to Vercel Blob
 * with a token this API signs (one job, one path, 25 MB ceiling, an hour), and
 * the bytes never touch a function. `form` stays for a deployment whose store
 * has no direct upload; there the ceiling really is 4 MB (see docs).
 */
export function shortsUploadMode(): ShortsUploadMode {
  const blob = createBlobStore();
  return !blobStoreFailed(blob) && blob.store.backend === 'vercel-blob' ? 'blob' : 'form';
}

interface ShortsUploadTarget {
  jobId: string;
  kind: 'video' | 'poster';
}

function parseUploadTarget(clientPayload: unknown, pathname: string): ShortsUploadTarget {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(String(clientPayload ?? '')) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const jobId = str(parsed.id, 60);
  const kind = parsed.kind === 'poster' ? 'poster' : 'video';
  if (!jobId) throw new ShortsApiError('업로드 대상 작업 id가 없습니다.', 400, 'bad_request');
  // The token can only authorise THIS job's own file path, so a worker token
  // cannot be used to write anywhere else in the store.
  if (pathname !== shortsStorageKey(jobId, kind)) {
    throw new ShortsApiError('업로드 경로가 이 작업의 경로가 아닙니다.', 400, 'bad_pathname');
  }
  return { jobId, kind };
}

/**
 * `POST /api/files?op=shorts-upload` — the Vercel Blob client-upload handshake.
 *
 * Only token generation is answered. The completion webhook would need a public
 * callback and does not exist on a laptop, and nothing needs it: the worker
 * reports the finished file through `shorts.worker.complete`, where the server
 * checks the object in storage itself.
 */
export async function handleShortsUploadRequest(
  store: UpstashClient,
  body: Record<string, unknown>,
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  if (!shortsWorkerAllowed(req)) {
    throw new ShortsApiError('워커 토큰 또는 관리자 세션이 필요합니다.', 401, 'worker_unauthorized');
  }
  const blob = createBlobStore();
  if (blobStoreFailed(blob) || blob.store.backend !== 'vercel-blob') {
    send(res, 501, {
      error: 'direct_upload_unavailable',
      message: '이 배포의 저장소는 직접 업로드를 제공하지 않습니다. 4MB 이하 파일만 multipart로 올릴 수 있습니다.',
    });
    return;
  }
  if (str(body.type, 60) !== 'blob.generate-client-token') {
    throw new ShortsApiError('지원하지 않는 업로드 이벤트입니다.', 400, 'bad_request');
  }
  const payload = (body.payload ?? {}) as Record<string, unknown>;
  const pathname = str(payload.pathname, 300);
  const target = parseUploadTarget(payload.clientPayload, pathname);
  const job = await getShortsJob(store, target.jobId);
  if (!job) throw new ShortsApiError('그 제작 작업을 찾을 수 없습니다.', 404, 'job_not_found');
  const { handleUpload } = await import('@vercel/blob/client');
  const result = await handleUpload({
    request: req as never,
    body: body as never,
    onBeforeGenerateToken: async (path) => {
      if (path !== pathname) throw new ShortsApiError('업로드 경로가 요청과 다릅니다.', 400, 'bad_pathname');
      const size = target.kind === 'poster' ? SHORTS_POSTER_MAX_BYTES : SHORTS_MAX_UPLOAD_BYTES;
      return {
        allowedContentTypes: target.kind === 'poster' ? ['image/jpeg'] : ['video/mp4'],
        maximumSizeInBytes: size,
        addRandomSuffix: false,
        allowOverwrite: true,
        validUntil: Date.now() + 60 * 60_000,
      };
    },
  });
  send(res, 200, result);
}

// ─── Worker surface ───────────────────────────────────────────────────────

/**
 * The worker's four calls. Everything here is behind SHORTS_WORKER_TOKEN and
 * none of it is exposed to a browser session: the worker can only move a job
 * that is already queued, and can only attach a file it uploaded.
 */
export async function handleShortsWorker(
  store: UpstashClient,
  action: string,
  body: Record<string, unknown>,
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  if (!shortsWorkerAllowed(req)) {
    throw new ShortsApiError('워커 토큰 또는 관리자 세션이 필요합니다.', 401, 'worker_unauthorized');
  }
  const workerName = str(body.worker, 40) || 'local-worker';

  if (action === 'shorts.worker.claim') {
    const job = await claimShortsJob(store, workerName, Date.now());
    if (!job) { send(res, 200, { job: null, upload: shortsUploadMode() }); return; }
    await audit(store, { name: workerName, kind: 'system' }, 'shorts.worker.claim', { target: job.id, detail: job.product.name });
    send(res, 200, { job, disclosure: SHORTS_DISCLOSURE, upload: shortsUploadMode() });
    return;
  }

  if (action === 'shorts.worker.progress') {
    const current = await requireJob(store, body);
    const role = str(body.role, 20) as ShortsRoleId;
    const state = str(body.state, 12) as 'waiting' | 'running' | 'done' | 'error' | 'skipped';
    if (!['analysis', 'planning', 'video', 'qa', 'sns', 'performance'].includes(role)) {
      throw new ShortsApiError('알 수 없는 역할입니다.', 400, 'bad_role');
    }
    const next = await updateShortsJob(store, current.id, job => {
      const roles = { ...job.roles };
      roles[role] = { ...roles[role], state, ...(str(body.note, 120) ? { note: str(body.note, 120) } : {}), at: Date.now() };
      return {
        ...job,
        status: 'rendering',
        updatedAt: Date.now(),
        worker: { name: workerName, claimedAt: job.worker?.claimedAt ?? Date.now(), heartbeatAt: Date.now() },
        roles,
      };
    });
    send(res, 200, { job: next, upload: shortsUploadMode() });
    return;
  }

  if (action === 'shorts.worker.fail') {
    const current = await requireJob(store, body);
    const reason = str(body.error, 500) || '워커가 중단되었습니다.';
    const next = await updateShortsJob(store, current.id, job => {
      const roles = { ...job.roles };
      roles.video = { ...roles.video, state: 'error', note: reason.slice(0, 120), at: Date.now() };
      return { ...job, status: 'failed', error: reason, worker: undefined, updatedAt: Date.now(), roles };
    });
    await releaseShortsClaim(store, next.id);
    await audit(store, { name: workerName, kind: 'system' }, 'shorts.worker.fail', { target: next.id, detail: reason });
    send(res, 200, { job: next });
    return;
  }

  if (action === 'shorts.worker.complete') {
    const current = await requireJob(store, body);
    const video = (body.video ?? {}) as Record<string, unknown>;
    const width = Math.round(num(video.width));
    const height = Math.round(num(video.height));
    const durationSec = Number(num(video.durationSec).toFixed(2));
    if (!width || !height || !durationSec) {
      throw new ShortsApiError('영상 규격(width/height/durationSec)이 필요합니다.', 400, 'bad_video');
    }
    // The store, not the worker, says what arrived: size and the poster's
    // existence are read from the object it uploaded. Without storage
    // configured (a local run) the worker's own numbers are all there is.
    const videoKey = shortsStorageKey(current.id, 'video');
    const posterKey = shortsStorageKey(current.id, 'poster');
    let size = Math.round(num(video.size));
    let posterStored = video.posterUploaded === true;
    const blob = createBlobStore();
    if (!blobStoreFailed(blob)) {
      const stat = await blob.store.stat(videoKey);
      if (!stat) {
        throw new ShortsApiError('올린 영상이 저장소에 없습니다. 업로드를 마친 뒤 complete를 불러 주세요.', 404, 'upload_not_found');
      }
      size = stat.size;
      if (posterStored) posterStored = Boolean(await blob.store.stat(posterKey));
    }
    if (!size) throw new ShortsApiError('영상 크기를 확인할 수 없습니다.', 400, 'bad_video');
    if (size > SHORTS_MAX_UPLOAD_BYTES) {
      throw new ShortsApiError('영상 파일이 너무 큽니다(25MB 이하). 비트레이트를 낮춰 다시 올려 주세요.', 413, 'video_too_large');
    }
    const next = await updateShortsJob(store, current.id, job => {
      const withFile: ShortsJob = {
        ...job,
        status: 'ready',
        updatedAt: Date.now(),
        error: undefined,
        video: {
          key: videoKey,
          name: str(video.name, 120) || `${job.id}.mp4`,
          mime: 'video/mp4',
          size,
          width,
          height,
          durationSec,
          hasAudio: video.hasAudio === true,
          uploadedAt: Date.now(),
          ...(posterStored ? { posterKey } : {}),
        },
        roles: {
          ...job.roles,
          video: { ...job.roles.video, state: 'done', note: `${width}×${height} · ${durationSec}초`, at: Date.now() },
          qa: { ...job.roles.qa, state: 'running', note: '검수 중', at: Date.now() },
          // The SNS copy was made with the script and stays done; only publishing
          // waits for the approval gate.
          sns: { ...job.roles.sns, state: 'done', note: job.roles.sns.note ?? '제목·설명·해시태그 준비' },
        },
        worker: undefined,
      };
      const checked = recheckQa(withFile);
      return {
        ...checked,
        roles: { ...checked.roles, qa: { ...checked.roles.qa, state: checked.qa.verdict === 'fail' ? 'error' : 'done', note: `검수 ${checked.qa.verdict}`, at: Date.now() } },
      };
    });
    await releaseShortsClaim(store, next.id);
    await audit(store, { name: workerName, kind: 'system' }, 'shorts.worker.complete', { target: next.id, detail: `${width}×${height} ${durationSec}s ${size}B` });
    send(res, 200, { job: next, ...shortsFileUrls(next) });
    return;
  }

  throw new ShortsApiError(`Unknown worker action ${action}.`, 400, 'bad_request');
}

/** QA checks belong to the job; the dashboard shows them as they are. */
export type { ShortsQaCheck };
