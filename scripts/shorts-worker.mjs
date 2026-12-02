#!/usr/bin/env node
// 쇼핑 쇼츠 render worker — the half of the pipeline that needs FFmpeg.
//
// A free Vercel function cannot run FFmpeg (60 s ceiling, no binary), so the
// studio queues a job and this script, running on the boss's own PC, takes it:
//
//   1. claim        POST /api/office  { action: 'shorts.worker.claim' }
//   2. narration    edge-tts (무료, ko-KR) — one mp3 per script line
//   3. frames       each line gets its own still (product image or a generated
//                   gradient card) with a slow push-in
//   4. subtitles    an ASS file burned in, captions + the affiliate disclosure
//   5. mix          narration placed on its line's offset + generated pad
//   6. upload       straight to Vercel Blob with a token from /api/files
//                   (multipart through the function only when the store has
//                   no direct upload: a function stops at 4.5 MB)
//   7. complete     POST /api/office  { action: 'shorts.worker.complete', video }
//
// Everything it needs is free: FFmpeg (or the imageio-ffmpeg binary), Python
// edge-tts for the voice, and the office's own storage for the MP4.
//
// The loop is cheap on purpose: an idle claim is one Redis list pop, and the
// wait grows from 20 seconds to five minutes so a worker left running costs a
// few hundred commands a day instead of a hundred thousand.
//
//   node scripts/shorts-worker.mjs --once
//   node scripts/shorts-worker.mjs --job shp_abc123
//   node scripts/shorts-worker.mjs --job-file job.json --keep
//
// Environment:
//   SHORTS_API_URL        https://agent-room-henna.vercel.app  (required)
//   SHORTS_WORKER_TOKEN   or ADMIN_PASSWORD / SHORTS_SESSION_COOKIE
//   SHORTS_TTS_VOICE      ko-KR-SunHiNeural (default)
//   SHORTS_FONT           Noto Sans CJK KR (default; Malgun Gothic on Windows)
//   FFMPEG / FFPROBE      explicit binary paths when not on PATH
//   SHORTS_PYTHON         python binary that has edge-tts installed

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';

const C = {
  reset: '\u001b[0m', dim: '\u001b[2m', bold: '\u001b[1m',
  green: '\u001b[32m', yellow: '\u001b[33m', red: '\u001b[31m', cyan: '\u001b[36m',
};
const log = (message) => console.log(`${C.cyan}▸${C.reset} ${message}`);
const ok = (message) => console.log(`${C.green}✓${C.reset} ${message}`);
const warn = (message) => console.log(`${C.yellow}!${C.reset} ${message}`);
const fail = (message) => console.error(`${C.red}✗${C.reset} ${message}`);

const SPEC = { width: 1080, height: 1920, fps: 30 };
const SPEC_MAX_SECONDS = 30;
const IDLE_MIN_SECONDS = 20;
const IDLE_MAX_SECONDS = 300;
/** Above this the SDK splits the file; a 25 MB short goes in one request. */
const MULTIPART_THRESHOLD_BYTES = 100 * 1024 * 1024;
const DISCLOSURE_FALLBACK = '이 영상은 쿠팡파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.';

// ─── CLI ──────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { once: false, keep: false, job: null, jobFile: null, api: null, out: null, voice: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--once') args.once = true;
    else if (arg === '--keep') args.keep = true;
    else if (arg === '--job') args.job = argv[++index];
    else if (arg === '--job-file') args.jobFile = argv[++index];
    else if (arg === '--api') args.api = argv[++index];
    else if (arg === '--out') args.out = argv[++index];
    else if (arg === '--voice') args.voice = argv[++index];
    else if (arg === '--help' || arg === '-h') {
      console.log('사용법: node scripts/shorts-worker.mjs [--once] [--job id] [--job-file job.json] [--api URL] [--keep]');
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const API = (args.api ?? process.env.SHORTS_API_URL ?? '').replace(/\/+$/, '');
const TOKEN = process.env.SHORTS_WORKER_TOKEN ?? '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '';
const WORKER_NAME = process.env.SHORTS_WORKER_NAME ?? `worker-${process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? 'pc'}`;
const VOICE = args.voice ?? process.env.SHORTS_TTS_VOICE ?? 'ko-KR-SunHiNeural';
const FONT = process.env.SHORTS_FONT ?? defaultFont();
const FFPROBE = process.env.FFPROBE ?? (process.env.FFMPEG ? path.join(path.dirname(process.env.FFMPEG), exe('ffprobe')) : exe('ffprobe'));

function exe(name) {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

function defaultFont() {
  if (process.platform === 'win32') return 'Malgun Gothic';
  return process.env.SHORTS_FONT ?? 'Noto Sans CJK KR';
}

// ─── process helpers ──────────────────────────────────────────────────────

function run(command, argv, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, argv, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.on('error', error => resolve({ code: -1, stdout, stderr: String(error.message) }));
    child.on('close', code => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function ffmpeg(argv) {
  const binary = process.env.FFMPEG ?? exe('ffmpeg');
  const result = await run(binary, ['-hide_banner', '-loglevel', 'error', '-y', ...argv]);
  if (result.code !== 0) {
    const tail = result.stderr.trim().split('\n').slice(-6).join('\n');
    throw new Error(`ffmpeg 실패 (${result.code}): ${tail}`);
  }
  return result;
}

async function probe(file) {
  const result = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (result.code !== 0) throw new Error(`ffprobe 실패: ${result.stderr.trim().split('\n').slice(-3).join(' ')}`);
  const parsed = JSON.parse(result.stdout);
  const video = (parsed.streams ?? []).find(stream => stream.codec_type === 'video');
  const audio = (parsed.streams ?? []).find(stream => stream.codec_type === 'audio');
  return {
    durationSec: Number(parsed.format?.duration ?? video?.duration ?? 0),
    width: Number(video?.width ?? 0),
    height: Number(video?.height ?? 0),
    hasAudio: Boolean(audio),
    videoCodec: video?.codec_name,
    audioCodec: audio?.codec_name,
  };
}

// ─── API client ───────────────────────────────────────────────────────────

let cookie = process.env.SHORTS_SESSION_COOKIE ?? '';
/** `blob` = straight to storage, `form` = multipart through the function. */
let uploadMode = 'blob';

function authHeaders(extra = {}) {
  const headers = { 'content-type': 'application/json', ...extra };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  if (cookie) headers.cookie = cookie;
  return headers;
}

async function api(action, body = {}) {
  if (!API) throw new Error('SHORTS_API_URL (또는 --api)이 필요합니다.');
  const response = await fetch(`${API}/api/office`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ action, ...body }),
  });
  // A fresh session cookie on any reply is worth keeping: the office rolls it
  // when it expires, and the worker should keep working.
  const rotated = readSetCookie(response);
  if (rotated) cookie = rotated;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(`${action}: ${payload.message ?? response.status}`);
    error.status = response.status;
    error.code = payload.error;
    throw error;
  }
  return payload;
}

function readSetCookie(response) {
  const getSetCookie = response.headers.getSetCookie?.();
  const rows = Array.isArray(getSetCookie) && getSetCookie.length ? getSetCookie : [response.headers.get('set-cookie')].filter(Boolean);
  const row = rows.find(value => String(value).startsWith('ar_office_session='));
  return row ? String(row).split(';')[0] : '';
}

async function ensureSession() {
  if (cookie && !TOKEN) return;
  if (TOKEN) return;
  if (!ADMIN_PASSWORD) throw new Error('SHORTS_WORKER_TOKEN 또는 ADMIN_PASSWORD가 필요합니다 (또는 --job-file로 로컬 렌더).');
  log('관리자 세션으로 로그인합니다…');
  const response = await fetch(`${API}/api/office`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'login', password: ADMIN_PASSWORD }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`로그인 실패: ${payload.message ?? response.status}`);
  cookie = readSetCookie(response);
  if (!cookie) throw new Error('로그인 응답에 세션 쿠키가 없습니다.');
  ok('로그인 완료');
}

// ─── narration ────────────────────────────────────────────────────────────

async function findPython() {
  const candidates = [process.env.SHORTS_PYTHON, 'python3', 'python', 'py'].filter(Boolean);
  for (const candidate of candidates) {
    const probeArgs = candidate === 'py' ? ['-3', '-c', 'import edge_tts; print(1)'] : ['-c', 'import edge_tts; print(1)'];
    const result = await run(candidate, probeArgs);
    if (result.code === 0) return { command: candidate, prefix: candidate === 'py' ? ['-3'] : [] };
  }
  return null;
}

let python = undefined;
async function ttsAvailable() {
  if (python !== undefined) return python !== null;
  python = await findPython();
  return python !== null;
}

async function synthesize(text, out, rate) {
  if (!(await ttsAvailable())) return null;
  const { command, prefix } = python;
  const result = await run(command, [
    ...prefix, '-m', 'edge_tts',
    '--voice', VOICE,
    '--rate', rate ?? process.env.SHORTS_TTS_RATE ?? '+0%',
    '--text', text,
    '--write-media', out,
  ]);
  if (result.code !== 0 || !existsSync(out)) {
    warn(`음성 합성 실패: ${result.stderr.trim().split('\n').slice(-2).join(' ')}`);
    return null;
  }
  return out;
}

/** Fallback when edge-tts is not installed: a flat tone keeps the door audible. */
async function silentAudio(out, seconds) {
  await ffmpeg(['-f', 'lavfi', '-i', `anullsrc=r=44100:cl=mono:d=${seconds.toFixed(2)}`, '-c:a', 'aac', '-b:a', '48k', out]);
  return out;
}

// ─── captions ─────────────────────────────────────────────────────────────

const assTime = (seconds) => {
  const total = Math.max(0, seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = (total % 60).toFixed(2).padStart(5, '0');
  return `${hours}:${String(minutes).padStart(2, '0')}:${secs}`;
};

const escapeAss = (text) => String(text).replace(/[{}]/g, '').replace(/\r/g, '').replace(/\n/g, '\\N');

/** Split a line into two rows so a 1080-wide frame never overflows. */
function wrap(text, maxChars = 17) {
  const rows = [];
  let current = '';
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (current && (current + ' ' + word).length > maxChars) { rows.push(current); current = word; }
    else current = current ? `${current} ${word}` : word;
  }
  if (current) rows.push(current);
  return rows.length ? rows.join('\\N') : '';
}

async function buildCaptions(job, durations) {
  let captions = job.captions ?? [];
  const starts = [];
  let cursor = 0;
  for (const duration of durations) { starts.push(cursor); cursor += duration; }

  // The server computed captions from planned seconds; the real mp3s are what
  // the viewer hears, so the timings are rebuilt from the measured durations.
  try {
    const shared = await import('@agent-room/shared');
    if (typeof shared.buildCaptions === 'function') {
      captions = shared.buildCaptions(job.script.lines, starts);
    }
  } catch {
    // No shared package (a bare clone): fall back to proportional timing.
    captions = [];
    job.script.lines.forEach((line, index) => {
      const chunks = splitSimple(line.text);
      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0) || 1;
      let at = starts[index] ?? 0;
      for (const chunk of chunks) {
        const length = (durations[index] ?? 2) * (chunk.length / total);
        captions.push({ text: chunk, start: at, end: at + length });
        at += length;
      }
    });
  }

  const total = cursor;
  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${SPEC.width}`,
    `PlayResY: ${SPEC.height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,${FONT},70,&H00FFFFFF,&H000000FF,&H00101010,&H96000000,1,0,0,0,100,100,-1,0,1,6,3,2,60,60,330,1`,
    `Style: Headline,${FONT},104,&H00FFFFFF,&H000000FF,&H00101010,&H96000000,1,0,0,0,100,100,-1,0,1,7,4,5,60,60,0,1`,
    `Style: Brand,${FONT},54,&H00FFFFFF,&H000000FF,&H00101010,&H80000000,1,0,0,0,100,100,0,0,1,4,2,8,70,70,150,1`,
    `Style: Note,${FONT},28,&H00DCDCDC,&H000000FF,&H80000000,&H00000000,0,0,0,0,100,100,0,0,1,3,1,8,60,60,62,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  for (const caption of captions) {
    if (!caption || !caption.text) continue;
    lines.push(`Dialogue: 0,${assTime(caption.start)},${assTime(caption.end)},Caption,,0,0,0,,{\\fad(120,120)}${wrap(caption.text, 13)}`);
  }
  // One headline per spoken line, in the upper-middle of the frame where a
  // thumb rests: the words a viewer scrolling past actually reads.
  let at = 0;
  for (const line of job.script.lines) {
    const seconds = durations[job.script.lines.indexOf(line)] ?? 2;
    if (line.headline) {
      lines.push(`Dialogue: 3,${assTime(at)},${assTime(at + seconds + 0.35)},Headline,,0,0,0,,{\\fad(150,150)}${wrap(line.headline, 11)}`);
    }
    at += seconds + 0.35;
  }
  // The disclosure sits on screen the whole run — the economic-interest notice
  // is part of the video, not only of the caption text. The product name is
  // already the hook caption, so there is no second title card over it.
  lines.push(`Dialogue: 1,${assTime(0)},${assTime(total + 1)},Note,,0,0,0,,${wrap(job.script.disclosure ?? DISCLOSURE_FALLBACK, 52)}`);
  return lines.join('\n');
}

function splitSimple(text, maxChars = 18) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const word of words) {
    if (!current) { current = word; continue; }
    if ((current + ' ' + word).length <= maxChars) current += ' ' + word;
    else { chunks.push(current); current = word; }
  }
  if (current) chunks.push(current);
  return chunks;
}

// ─── visuals ──────────────────────────────────────────────────────────────

const PALETTE = [
  ['0x0f172a', '0x1d4ed8'],
  ['0x111827', '0x0e7490'],
  ['0x1f1b16', '0xb45309'],
  ['0x111827', '0x4338ca'],
];

/**
 * A picture URL the boss pasted must not turn this PC into a probe of its own
 * network: only https, no address that is loopback/private/link-local, and no
 * redirect — the destination is judged before anything is fetched.
 */
function remoteImageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return null;
  if (host === '::1' || host.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/.test(host)) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return null;
    if (a === 169 && b === 254) return null;
    if (a === 172 && b >= 16 && b <= 31) return null;
    if (a === 192 && b === 168) return null;
    if (a === 100 && b >= 64 && b <= 127) return null;
    if (a === 198 && (b === 18 || b === 19)) return null;
  }
  return url;
}

async function downloadImage(rawUrl, out) {
  const url = remoteImageUrl(rawUrl);
  if (!url) {
    warn(`이미지 주소를 쓰지 않습니다(https + 공개 주소만): ${String(rawUrl).slice(0, 80)}`);
    return null;
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    const response = await fetch(url.toString(), { signal: controller.signal, redirect: 'manual' });
    clearTimeout(timeout);
    if (!response.ok) return null;
    const type = response.headers.get('content-type') ?? '';
    if (!/^image\//i.test(type)) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 1024 || buffer.length > 12 * 1024 * 1024) return null;
    await writeFile(out, buffer);
    return out;
  } catch {
    return null;
  }
}

/**
 * One still per line: the product image when there is one, otherwise a
 * generated gradient card. `index` picks the palette so consecutive lines do
 * not repeat the same colour.
 */
async function backgroundFor(job, index, out) {
  const urls = job.product.imageUrls ?? [];
  if (urls.length) {
    const source = out.replace(/\.mp4$/, '.jpg');
    const image = await downloadImage(urls[index % urls.length], source);
    if (image) return { kind: 'image', file: image };
  }
  const [from, to] = PALETTE[index % PALETTE.length];
  const file = out.replace(/\.mp4$/, '-bg.mp4');
  await ffmpeg([
    '-f', 'lavfi', '-i', `gradients=s=${SPEC.width}x${SPEC.height}:c0=${from}:c1=${to}:x0=0:y0=0:x1=${SPEC.width}:y1=${SPEC.height}:d=1:r=${SPEC.fps}`,
    '-frames:v', '1', '-update', '1', file.replace(/\.mp4$/, '.png'),
  ]);
  return { kind: 'gradient', file: file.replace(/\.mp4$/, '.png') };
}

/**
 * The translucent band the captions sit on. Generated once as a PNG with a real
 * alpha ramp (a drawbox can only draw hard edges, which showed as stripes).
 */
async function ensureScrim(dir) {
  const bottom = path.join(dir, 'scrim-bottom.png');
  const top = path.join(dir, 'scrim-top.png');
  if (!existsSync(bottom)) {
    await ffmpeg([
      '-f', 'lavfi', '-i', `color=c=black:s=${SPEC.width}x1150`,
      '-vf', `format=rgba,geq=r=0:g=0:b=0:a='255*pow(Y/1150,1.4)*0.88'`,
      '-frames:v', '1', '-update', '1', bottom,
    ]);
  }
  if (!existsSync(top)) {
    await ffmpeg([
      '-f', 'lavfi', '-i', `color=c=black:s=${SPEC.width}x320`,
      '-vf', `format=rgba,geq=r=0:g=0:b=0:a='255*(1-Y/320)*0.5'`,
      '-frames:v', '1', '-update', '1', top,
    ]);
  }
  return { bottom, top };
}

async function buildSegment(source, seconds, out, scrim) {
  const frames = Math.max(2, Math.round(seconds * SPEC.fps));
  const filters = [];
  // A still has to be turned into `frames` frames either by zoompan (which emits
  // d frames per input frame) or by looping the input. Both paths end with a
  // real 30 fps stream — an unlooped still would give a one-frame segment and a
  // video that plays as a slideshow of nothing.
  const input = source.kind === 'image'
    ? ['-i', source.file]
    : ['-loop', '1', '-i', source.file];
  if (source.kind === 'image') {
    // Cover-crop to the vertical frame, then a slow push-in over the line.
    filters.push(`scale=${SPEC.width}:${SPEC.height}:force_original_aspect_ratio=increase`);
    filters.push(`crop=${SPEC.width}:${SPEC.height}`);
    filters.push(`zoompan=z='min(1+0.06*on/${frames},1.06)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${SPEC.width}x${SPEC.height}:fps=${SPEC.fps}`);
  } else {
    filters.push(`scale=${SPEC.width}:${SPEC.height}`, `fps=${SPEC.fps}`);
  }
  // A soft scrim where the captions sit, so white text stays readable on any
  // photo.
  const base = filters.join(',');
  const filterGraph = `[0:v]${base}[bg];[bg][1:v]overlay=x=0:y=main_h-overlay_h:format=auto[mid];[mid][2:v]overlay=x=0:y=0:format=auto[out]`;
  await ffmpeg([
    ...input,
    '-i', scrim.bottom,
    '-i', scrim.top,
    '-filter_complex', filterGraph,
    '-map', '[out]',
    '-t', seconds.toFixed(2),
    '-r', String(SPEC.fps),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    out,
  ]);
  return out;
}

// ─── render ───────────────────────────────────────────────────────────────

function workRoot() {
  return process.env.SHORTS_WORK_DIR ?? path.join(process.env.LOCALAPPDATA ?? process.env.XDG_CACHE_HOME ?? homedir(), 'agent-room-shorts');
}

/**
 * The whole pipeline for one job. Returns the file paths and the measured
 * specs; the caller decides whether to upload them.
 */
export async function renderJob(job, options = {}) {
  const dir = options.dir ?? path.join(workRoot(), job.id);
  await mkdir(dir, { recursive: true });
  const lines = job.script?.lines ?? [];
  if (!lines.length) throw new Error('대본이 비어 있습니다.');

  log(`작업 ${C.bold}${job.id}${C.reset} — ${job.product.name}`);
  log(`대본 ${lines.length}줄 · ${job.script.totalSeconds}초 계획`);

  // 1. Narration per line. A read that runs past 30 s is re-synthesized a
  // little faster rather than having its last line cut off — the script is
  // allowed to be tight, not truncated.
  const narrate = async (rate) => {
    const durations = [];
    const narrations = [];
    let synthetic = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const mp3 = path.join(dir, `narr-${String(index).padStart(2, '0')}.mp3`);
      const made = await synthesize(line.text, mp3, rate);
      let seconds = Number(line.seconds ?? 0) || 2.2;
      if (made) {
        const specs = await probe(made);
        if (specs.durationSec > 0.2) seconds = specs.durationSec;
        narrations.push(made);
      } else {
        synthetic = true;
        narrations.push(null);
      }
      durations.push(Number(seconds.toFixed(2)));
    }
    return { durations, narrations, synthetic };
  };

  let { durations, narrations, synthetic } = await narrate();
  let planned = durations.reduce((sum, value) => sum + value + 0.35, 0);
  if (planned > SPEC_MAX_SECONDS && !synthetic) {
    const bump = Math.min(25, Math.max(4, Math.ceil((planned / (SPEC_MAX_SECONDS - 1) - 1) * 100)));
    warn(`낭독이 ${planned.toFixed(1)}초로 깁니다 — ${bump}% 빠르게 다시 합성합니다.`);
    ({ durations, narrations, synthetic } = await narrate(`+${bump}%`));
    planned = durations.reduce((sum, value) => sum + value + 0.35, 0);
  }
  if (synthetic) {
    warn('edge-tts를 쓰지 못해 무음으로 렌더링합니다 (자막만 있는 영상). pip install edge-tts 로 음성을 켤 수 있습니다.');
  } else {
    ok(`음성 ${narrations.length}개 합성 (${VOICE}) · ${planned.toFixed(1)}초`);
  }

  // 2. Frames.
  const segments = [];
  const scrim = await ensureScrim(dir);
  for (let index = 0; index < lines.length; index += 1) {
    const out = path.join(dir, `seg-${String(index).padStart(2, '0')}.mp4`);
    const source = await backgroundFor(job, index, out);
    await buildSegment(source, durations[index] + 0.35, out, scrim);
    segments.push(out);
    process.stdout.write(`\r  프레임 ${index + 1}/${lines.length}`);
  }
  process.stdout.write('\n');
  const total = Number(durations.reduce((sum, value) => sum + value + 0.35, 0).toFixed(2));

  // 3. Subtitles.
  const ass = path.join(dir, 'captions.ass');
  await writeFile(ass, await buildCaptions(job, durations.map(value => value + 0.35)), 'utf8');

  // 4. Timeline + mix.
  const concatList = path.join(dir, 'segments.txt');
  await writeFile(concatList, segments.map(file => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');

  const inputs = ['-f', 'concat', '-safe', '0', '-i', concatList];
  const filters = [];
  const mixInputs = [];
  let offset = 0;
  for (let index = 0; index < narrations.length; index += 1) {
    const file = narrations[index];
    const startMs = Math.round(offset * 1000);
    if (file) {
      inputs.push('-i', file);
      const label = `a${index}`;
      filters.push(`[${mixInputs.length + 1}:a]aresample=44100,adelay=${startMs}|${startMs}[${label}]`);
      mixInputs.push(`[${label}]`);
    }
    offset += durations[index] + 0.35;
  }
  // Background music: a generated pad (two oscillators, slow swell). No rights
  // are involved because nothing is sampled.
  const bgmInput = mixInputs.length + 1;
  const pad = `aevalsrc=0.05*sin(2*PI*196*t)*(0.6+0.4*sin(2*PI*0.13*t))+0.04*sin(2*PI*247*t)*(0.6+0.4*sin(2*PI*0.11*t+1))+0.03*sin(2*PI*294*t)*(0.5+0.5*sin(2*PI*0.17*t+2)):s=44100:d=${total.toFixed(2)}`;
  inputs.push('-f', 'lavfi', '-i', pad);
  filters.push(`[${bgmInput}:a]volume=0.35,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(0, total - 1.4).toFixed(2)}:d=1.4[bgm]`);
  mixInputs.push('[bgm]');

  const filterGraph = [
    `[0:v]ass=${ass.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")},format=yuv420p[v]`,
    ...filters,
    `${mixInputs.join('')}amix=inputs=${mixInputs.length}:normalize=0:duration=longest[a]`,
  ].join(';');

  const output = options.output ?? path.join(dir, `${job.id}.mp4`);
  await ffmpeg([
    ...inputs,
    '-filter_complex', filterGraph,
    '-map', '[v]', '-map', '[a]',
    '-t', total.toFixed(2),
    '-r', String(SPEC.fps),
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-profile:v', 'high', '-level', '4.1',
    '-pix_fmt', 'yuv420p', '-g', String(SPEC.fps * 2),
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-movflags', '+faststart',
    output,
  ]);
  ok(`영상 완성 — ${output}`);

  // 5. Poster + measured specs.
  const poster = options.poster ?? path.join(dir, 'poster.jpg');
  await ffmpeg(['-ss', '1.2', '-i', output, '-frames:v', '1', '-update', '1', '-vf', 'scale=540:-1,format=yuvj420p', '-q:v', '3', poster]).catch(() => undefined);
  const specs = await probe(output);
  return { video: output, poster: existsSync(poster) ? poster : null, dir, total, specs, narrations: narrations.filter(Boolean).length };
}

// ─── upload ───────────────────────────────────────────────────────────────

function workerHeaders() {
  const headers = { 'x-shorts-worker': '1' };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  if (cookie) headers.cookie = cookie;
  return headers;
}

/**
 * The 25 MB path: the API signs a token for this job's own path, and the bytes
 * go from this PC straight to the object store. No function body carries them,
 * so the 4.5 MB serverless request ceiling never applies.
 */
async function uploadDirect(kind, file, jobId) {
  if (!API) throw new Error('업로드에는 SHORTS_API_URL이 필요합니다.');
  const { upload } = await import('@vercel/blob/client');
  const bytes = await readFile(file);
  const type = kind === 'poster' ? 'image/jpeg' : 'video/mp4';
  // Same layout as shortsStorageKey() in packages/shared/src/shorts.ts: the API
  // only signs a token for this exact path, so a wrong one is refused.
  const pathname = `shorts/${jobId}/${kind === 'poster' ? 'poster.jpg' : 'video.mp4'}`;
  const result = await upload(pathname, new Blob([bytes], { type }), {
    access: 'private',
    contentType: type,
    handleUploadUrl: `${API}/api/files?op=shorts-upload`,
    clientPayload: JSON.stringify({ id: jobId, kind }),
    headers: workerHeaders(),
    multipart: bytes.length > MULTIPART_THRESHOLD_BYTES,
  });
  return { ok: true, kind, key: result.pathname, size: bytes.length, mime: type };
}

/** The fallback for a store without direct upload; capped by the function. */
async function uploadForm(kind, file, jobId) {
  if (!API) throw new Error('업로드에는 SHORTS_API_URL이 필요합니다.');
  const bytes = await readFile(file);
  const type = kind === 'poster' ? 'image/jpeg' : 'video/mp4';
  const form = new FormData();
  form.append('shortsJob', jobId);
  form.append('kind', kind);
  form.append('file', new Blob([bytes], { type }), path.basename(file));
  const response = await fetch(`${API}/api/files`, { method: 'POST', headers: workerHeaders(), body: form });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`업로드 실패(${kind}): ${payload.message ?? response.status}`);
  return payload;
}

async function upload(kind, file, jobId) {
  if (uploadMode === 'blob') {
    try {
      const direct = await uploadDirect(kind, file, jobId);
      ok(`직접 업로드 — ${direct.key} (${(direct.size / (1024 * 1024)).toFixed(2)}MB)`);
      return direct;
    } catch (error) {
      warn(`직접 업로드 실패 — multipart로 다시 시도합니다: ${error.message}`);
    }
  }
  return uploadForm(kind, file, jobId);
}

async function processJob(job) {
  await api('shorts.worker.progress', { id: job.id, worker: WORKER_NAME, role: 'video', state: 'running', note: '음성·이미지 합성 중' });
  const result = await renderJob(job);
  const { specs } = result;

  if (specs.width !== SPEC.width || specs.height !== SPEC.height) {
    warn(`규격이 ${specs.width}×${specs.height}입니다 — 1080×1920이어야 합니다.`);
  }

  const video = await upload('video', result.video, job.id);
  ok(`MP4 업로드 (${(video.size / (1024 * 1024)).toFixed(2)}MB)`);
  let posterUploaded = false;
  if (result.poster) {
    try {
      await upload('poster', result.poster, job.id);
      posterUploaded = true;
    } catch (error) {
      warn(String(error.message));
    }
  }

  const done = await api('shorts.worker.complete', {
    id: job.id,
    worker: WORKER_NAME,
    video: {
      name: `${job.id}.mp4`,
      width: specs.width,
      height: specs.height,
      durationSec: specs.durationSec,
      size: video.size,
      hasAudio: specs.hasAudio,
      posterUploaded,
    },
  });
  ok(`검수 결과: ${done.job.qa.verdict} · ${done.job.status}`);
  return done;
}

// ─── main ─────────────────────────────────────────────────────────────────

async function main() {
  if (args.jobFile) {
    const raw = JSON.parse(await readFile(args.jobFile, 'utf8'));
    const job = raw.job ?? raw;
    const result = await renderJob(job, { ...(args.out ? { output: args.out } : {}) });
    console.log(JSON.stringify({ video: result.video, poster: result.poster, specs: result.specs }, null, 2));
    if (!args.keep && !args.out) log(`작업 폴더: ${result.dir}`);
    return;
  }

  if (!API) {
    fail('SHORTS_API_URL을 지정하세요. 예: SHORTS_API_URL=https://agent-room-henna.vercel.app npm run shorts:worker');
    process.exit(1);
  }
  await ensureSession();

  let rendered = 0;
  let idleSeconds = IDLE_MIN_SECONDS;
  for (;;) {
    let claim;
    try {
      claim = args.job
        ? await api('shorts.worker.progress', { id: args.job, worker: WORKER_NAME, role: 'video', state: 'running', note: '지정 작업 렌더링' }).then(payload => ({ job: payload.job, upload: payload.upload }))
        : await api('shorts.worker.claim', { worker: WORKER_NAME });
    } catch (error) {
      fail(error.message);
      if (error.status === 401) process.exit(2);
      await new Promise(resolve => setTimeout(resolve, 15_000));
      continue;
    }
    const job = claim.job;
    if (job && claim.upload) uploadMode = claim.upload;
    if (!job) {
      log(`대기 중인 작업이 없습니다. ${args.once ? '' : `${idleSeconds}초 뒤 다시 확인합니다.`}`);
      if (args.once) return;
      await new Promise(resolve => setTimeout(resolve, idleSeconds * 1000));
      // Back off while idle so an unattended worker is not a Redis bill.
      idleSeconds = Math.min(IDLE_MAX_SECONDS, idleSeconds * 2);
      continue;
    }
    idleSeconds = IDLE_MIN_SECONDS;
    try {
      await processJob(job);
      rendered += 1;
    } catch (error) {
      fail(`렌더링 실패: ${error.message}`);
      await api('shorts.worker.fail', { id: job.id, error: error.message }).catch(() => undefined);
    }
    if (args.once || args.job) return;
    await new Promise(resolve => setTimeout(resolve, 3_000));
    void rendered;
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('shorts-worker.mjs')) {
  main().catch(error => {
    fail(error.stack ?? error.message);
    process.exit(1);
  });
}
