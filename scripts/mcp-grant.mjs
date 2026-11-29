#!/usr/bin/env node
// Issue a static MCP bearer token for one AI client, without ever putting it in
// a chat window.
//
//   node scripts/mcp-grant.mjs claude
//   node scripts/mcp-grant.mjs claude --rooms '*' --profile full --knowledge write --rpm 60
//   node scripts/mcp-grant.mjs claude --merge "$MCP_AUTH_GRANTS"
//
// What it prints:
//   1. the token itself — paste it only into the client's own credential field
//      (for Claude: Connectors → Add custom connector → Request headers →
//      Authorization: Bearer <token>)
//   2. the SHA-256 of that token, which is what `MCP_AUTH_GRANTS` stores. This
//      half is safe to paste into Vercel, an issue, or a note: it cannot be
//      turned back into the token.
//
// The token is generated locally and never sent anywhere. This script does not
// write it to a file, so if the terminal scrollback is gone, run it again and
// revoke the old grant (delete its hash from MCP_AUTH_GRANTS).
//
// OAuth (claude.ai → Connectors → Sign in) needs none of this. Use this only
// when a client can send a fixed header but cannot complete an OAuth flow.

import { createHash, randomBytes } from 'node:crypto';

const args = process.argv.slice(2);
const name = (args[0] && !args[0].startsWith('--') ? args[0] : 'client').trim();

function option(flag, fallback) {
  const at = args.indexOf(`--${flag}`);
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback;
}

const roomsRaw = option('rooms', '*');
const rooms = roomsRaw === '*' ? '*' : roomsRaw.split(',').map(room => room.trim().toUpperCase()).filter(Boolean);
if (rooms !== '*' && rooms.length === 0) {
  console.error('--rooms needs "*" or a comma-separated list of room codes.');
  process.exit(1);
}
if (rooms !== '*' && !rooms.every(code => /^[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}$/.test(code))) {
  console.error('Room codes look like ABC-DEF-GHJ.');
  process.exit(1);
}

const profile = option('profile', 'full');
if (profile !== 'core' && profile !== 'full') {
  console.error('--profile is "core" or "full".');
  process.exit(1);
}
const knowledge = option('knowledge', 'write');
if (knowledge !== 'read' && knowledge !== 'write') {
  console.error('--knowledge is "read" or "write".');
  process.exit(1);
}
const rpm = Number(option('rpm', '60'));
if (!Number.isSafeInteger(rpm) || rpm < 1 || rpm > 600) {
  console.error('--rpm is a whole number between 1 and 600.');
  process.exit(1);
}

const token = randomBytes(32).toString('base64url');
const id = createHash('sha256').update(token).digest('hex');
const grant = {
  rooms,
  ...(rooms === '*' ? { create: true } : {}),
  profile,
  knowledge,
  requestsPerMinute: rpm,
};

const merge = option('merge', '');
let nextGrants = { [id]: grant };
if (merge) {
  try {
    const existing = JSON.parse(merge);
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('not an object');
    nextGrants = { ...existing, [id]: grant };
  } catch {
    console.error('--merge was not a JSON object; printing a new grants object with only this entry.');
  }
}

const site = (process.env.SITE_URL || 'https://agent-room-henna.vercel.app').replace(/\/+$/, '');

console.log(`
AI 사무실 — MCP 고정 토큰 (${name})
────────────────────────────────────────────
MCP 주소        ${site}/mcp
권한            rooms=${JSON.stringify(rooms)} profile=${profile} knowledge=${knowledge} rpm=${rpm}
발급 시각       ${new Date().toISOString()}

1) 아래 토큰은 지금 한 번만 보입니다. 클라이언트의 인증 칸에만 붙여 넣으세요.
   (Claude: Connectors → Add custom connector → Request headers →
    이름 Authorization, 값 "Bearer <토큰>")
   채팅·메모·스크린샷에는 남기지 마세요.

${token}

2) Vercel → Settings → Environment Variables → MCP_AUTH_GRANTS (Production)
   아래 JSON으로 바꾸고 Redeploy 하세요. 해시만 담겨 있어 노출되어도 안전합니다.

${JSON.stringify(nextGrants, null, 2)}

3) 해지하려면 그 해시 항목을 지우고 Redeploy 하세요(토큰은 즉시 무효).
   OAuth로 연결한 클라이언트는 이 값과 무관하며,
   POST ${site}/api/oauth?action=admin.revoke 로 끊습니다.
`);
