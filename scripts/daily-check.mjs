#!/usr/bin/env node
// Sync one row of the /office daily check, from wherever the run happened.
//
//   OFFICE_URL=https://agent-room-henna.vercel.app \
//   ADMIN_PASSWORD=… node scripts/daily-check.mjs get
//
//   OFFICE_URL=… ADMIN_PASSWORD=… node scripts/daily-check.mjs done sales \
//     --note "리틀리 0건 · 크몽 심사 2건" --by 망고
//
//   OFFICE_URL=… ADMIN_PASSWORD=… node scripts/daily-check.mjs attention news \
//     --note "5선 중 2건만 확인 (나머지 원문 차단)" --by 망고
//
//   OFFICE_URL=… ADMIN_PASSWORD=… node scripts/daily-check.mjs detail standby \
//     --text "FT9-7V4-MF8"
//
//   OFFICE_URL=… ADMIN_PASSWORD=… node scripts/daily-check.mjs memo --text "이번 주 매출 0건"
//
// Why a script and not a chat command: the office lives on Vercel and the
// scheduled runs live on the person's machine, so the only shared surface is
// `POST /api/office`. The password comes from the environment and is never
// printed; the session cookie stays in this process.
//
// Commands
//   get                     print today's rows as JSON
//   done|pending|attention|running|skipped <id> [--note …] [--by …]
//   note <id> --text …      (same as done with only a note change: use
//                            --note with the status you want)
//   detail <id> --text …    the small extra shown after the row (a room code)
//   memo --text …           the one line at the top (empty string clears it)
//
// The password is read from ADMIN_PASSWORD, or from
// ~/.config/agent-room/office-admin.json when that file exists.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const command = (args[0] ?? '').trim();

function option(flag, fallback) {
  const at = args.indexOf(`--${flag}`);
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback;
}

async function password() {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD.trim();
  try {
    const raw = await readFile(join(homedir(), '.config', 'agent-room', 'office-admin.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const value = parsed.ADMIN_PASSWORD ?? parsed.adminPassword ?? parsed.password;
    if (typeof value === 'string' && value.trim()) return value.trim();
  } catch {
    // fall through to the message below
  }
  console.error('ADMIN_PASSWORD is not set (and ~/.config/agent-room/office-admin.json has no password).');
  process.exit(2);
}

const base = (process.env.OFFICE_URL ?? 'https://agent-room-henna.vercel.app').replace(/\/+$/, '');

async function post(action, body = {}, cookie) {
  const response = await fetch(`${base}/api/office`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ action, ...body }),
  });
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { message: text }; }
  return { status: response.status, payload, cookie: response.headers.get('set-cookie') ?? '' };
}

async function signIn() {
  const login = await post('login', { password: await password() });
  if (login.status !== 200) {
    console.error(`sign-in failed (${login.status}): ${login.payload.message ?? 'unknown'}`);
    process.exit(1);
  }
  const cookie = /ar_office_session=[^;]+/.exec(login.cookie)?.[0];
  if (!cookie) {
    console.error('signed in but got no session cookie');
    process.exit(1);
  }
  return cookie;
}

async function main() {
  const cookie = await signIn();

  if (command === 'get' || command === '') {
    const res = await post('dailyCheck.get', {}, cookie);
    if (res.status !== 200) {
      console.error(`read failed (${res.status}): ${res.payload.message ?? 'unknown'}`);
      process.exit(1);
    }
    console.log(JSON.stringify(res.payload.dailyCheck, null, 2));
    return;
  }

  if (command === 'memo') {
    const res = await post('dailyCheck.save', { memo: option('text', ''), actor: option('by', '망고') }, cookie);
    if (res.status !== 200) {
      console.error(`save failed (${res.status}): ${res.payload.message ?? 'unknown'}`);
      process.exit(1);
    }
    console.log(`memo: ${res.payload.dailyCheck.memo ?? '(cleared)'}`);
    return;
  }

  if (command === 'detail') {
    const id = args[1];
    if (!id) { console.error('detail needs a row id.'); process.exit(2); }
    const res = await post('dailyCheck.save', {
      patch: { id, detail: option('text', ''), ...pickNote() },
      actor: option('by', '망고'),
    }, cookie);
    if (res.status !== 200) {
      console.error(`save failed (${res.status}): ${res.payload.message ?? 'unknown'}`);
      process.exit(1);
    }
    const row = res.payload.dailyCheck.items.find(item => item.id === id);
    console.log(JSON.stringify(row, null, 2));
    return;
  }

  const statuses = ['done', 'pending', 'attention', 'running', 'skipped'];
  if (statuses.includes(command)) {
    const id = args[1];
    if (!id) { console.error(`${command} needs a row id.`); process.exit(2); }
    const res = await post('dailyCheck.save', {
      patch: { id, status: command, ...pickNote() },
      actor: option('by', '망고'),
    }, cookie);
    if (res.status !== 200) {
      console.error(`save failed (${res.status}): ${res.payload.message ?? 'unknown'}`);
      process.exit(1);
    }
    const row = res.payload.dailyCheck.items.find(item => item.id === id);
    console.log(`${id}: ${row?.status}${row?.note ? ` — ${row.note}` : ''}`);
    return;
  }

  console.error(`unknown command "${command}". Try: get | done|pending|attention|running|skipped <id> | detail <id> | memo`);
  process.exit(2);
}

function pickNote() {
  const note = option('note', undefined);
  return note === undefined ? {} : { note };
}

await main();
