import type { VercelRequest, VercelResponse } from '@vercel/node';
import { siteUrl } from './_siteUrl.js';

// The owner-facing guide for connecting the Claude apps to this office.
//
// It lives on the deployment (not only in the repository) because the person
// who needs it is usually holding a phone: /claude opens a page they can read
// while they tap through claude.ai's connector dialog.
//
// Everything here is a step a human takes in their own Claude account. The
// server side (OAuth discovery, registration, consent, token) is in
// api/oauth.ts; nothing on this page needs a credential to be pasted into a
// chat.

const SITE = siteUrl();

const COPY = {
  url: `${SITE}/mcp`,
  guide: `${SITE}/claude`,
};

function page(): string {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Claude와 AI 사무실 연결하기</title>
<style>
  :root { color-scheme: light dark; --ink:#17171a; --muted:#5b5b63; --line:#e6e6e1; --card:#fff; --bg:#f6f6f4; --accent:#17171a; }
  @media (prefers-color-scheme: dark) {
    :root { --ink:#f4f4f2; --muted:#a9a9b2; --line:#2c2c31; --card:#18181b; --bg:#101012; --accent:#f4f4f2; }
  }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Segoe UI",system-ui,sans-serif; line-height:1.65; }
  main { max-width: 42rem; margin: 0 auto; padding: 2rem 1.15rem 4rem; }
  header { margin-bottom: 1.6rem; }
  h1 { font-size: 1.5rem; line-height:1.35; margin: 0 0 .4rem; letter-spacing:-.01em; }
  .lede { color: var(--muted); font-size:.95rem; margin:0; }
  section { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:1.2rem 1.15rem; margin:0 0 1rem; }
  h2 { font-size:1.02rem; margin:0 0 .7rem; }
  h3 { font-size:.92rem; margin:1.1rem 0 .4rem; }
  p, li { font-size:.92rem; }
  ol, ul { padding-left:1.2rem; margin:.4rem 0; }
  li { margin:.3rem 0; }
  code { background:rgba(127,127,127,.14); border-radius:6px; padding:.1em .38em; font-size:.85em; word-break:break-all; }
  .copy { display:flex; gap:.5rem; align-items:center; margin:.6rem 0 .2rem; flex-wrap:wrap; }
  .copy input { flex:1 1 12rem; min-width:0; font:inherit; font-size:.86rem; padding:.6rem .7rem; border:1px solid var(--line); border-radius:10px; background:var(--bg); color:var(--ink); }
  button { font:inherit; font-size:.84rem; font-weight:600; padding:.55rem .85rem; border-radius:10px; border:1px solid var(--line); background:var(--accent); color:var(--bg); cursor:pointer; }
  .note { border-left:3px solid #d97706; padding:.55rem .75rem; background:rgba(217,119,6,.08); border-radius:0 8px 8px 0; font-size:.85rem; margin:.8rem 0; }
  .ok { border-left-color:#0f9d58; background:rgba(15,157,88,.08); }
  table { width:100%; border-collapse:collapse; font-size:.85rem; margin:.6rem 0; }
  th, td { text-align:left; padding:.5rem .4rem; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:600; }
  .tag { display:inline-block; font-size:.72rem; font-weight:700; padding:.12rem .45rem; border-radius:999px; background:rgba(127,127,127,.16); }
  details { margin:.6rem 0; }
  summary { cursor:pointer; font-weight:600; font-size:.9rem; }
  footer { color:var(--muted); font-size:.8rem; text-align:center; margin-top:1.4rem; }
</style>
</head>
<body>
<main>
<header>
  <h1>Claude와 AI 사무실 연결하기</h1>
  <p class="lede">아이폰 Claude 앱에서 사무실의 직원·업무·회의실 도구를 쓰기 위한 순서입니다. 한 번만 설정하면 웹·PC·아이폰에 같이 적용됩니다.</p>
</header>

<section>
  <h2>준비물</h2>
  <ul>
    <li>Claude 계정 (Pro 권장, 무료 플랜은 커스텀 커넥터 1개까지)</li>
    <li>사무실 관리자 비밀번호 (Vercel의 <code>ADMIN_PASSWORD</code>)</li>
    <li>연결 주소</li>
  </ul>
  <div class="copy">
    <input id="url" value="${COPY.url}" readonly aria-label="MCP 서버 주소" />
    <button onclick="copy('url', this)">복사</button>
  </div>
</section>

<section>
  <h2>1단계 — 커넥터 추가</h2>
  <ol>
    <li>아이폰 <strong>Claude 앱</strong>을 엽니다. 커넥터 추가 화면이 앱에 없으면 <strong>Safari에서 claude.ai</strong>를 열어도 됩니다(같은 계정).</li>
    <li><strong>설정 → Customize → Connectors</strong>로 갑니다.</li>
    <li><strong>+ Add → Add custom connector</strong>를 누릅니다.</li>
    <li>이름에 <code>AI 사무실</code>을 적습니다.</li>
    <li>서버 주소에 위의 연결 주소를 붙여 넣고 <strong>Continue</strong>.</li>
  </ol>
  <div class="note">주소는 반드시 <code>/mcp</code>로 끝나야 합니다. 주소 끝에 <code>/</code>를 더 붙이면 연결되지 않습니다.</div>
</section>

<section>
  <h2>2단계 — 인증 방식 고르기</h2>
  <p>Claude가 서버 설정을 읽고 <strong>Detected</strong>라고 표시하면 그대로 두면 됩니다. 직접 골라야 한다면 아래 <strong>A</strong>를 권합니다.</p>

  <h3>A. 로그인 방식 (권장)</h3>
  <ul>
    <li><strong>Authentication</strong>: <strong>Sign in now</strong> (지금 로그인)</li>
    <li><strong>OAuth client</strong>: <strong>Register automatically</strong> (자동 등록)</li>
    <li><strong>Add</strong>를 누르면 로그인 창이 열립니다 → 사무실 관리자 비밀번호 입력 → <strong>승인</strong></li>
  </ul>
  <p>이 방식은 비밀번호만 쓰고, 발급되는 접속 권한은 24시간마다 자동 갱신되며, 필요하면 사무실에서 바로 끊을 수 있습니다.</p>

  <h3>B. 고정 인증키 방식 (A가 안 될 때)</h3>
  <ul>
    <li><strong>Authentication</strong>: <strong>No sign-in</strong></li>
    <li><strong>Request headers</strong>에서 <strong>Custom header</strong>를 고르고 이름 <code>Authorization</code>, 값 <code>Bearer &lt;AI 사무실 Claude 토큰&gt;</code></li>
  </ul>
  <div class="note">토큰은 PC의 <code>~/.config/agent-room/ai-tokens.json</code>에 있는 Claude 값을 그대로 씁니다. <strong>이 채팅창이나 메모 앱에 붙여 넣지 말고</strong>, 파일에서 복사해 Claude 설정 칸에만 붙여 넣으세요. 이 방식은 토큰을 바꾸려면 Vercel 환경변수도 같이 고쳐야 합니다.</div>
</section>

<section>
  <h2>3단계 — 대화에서 켜기</h2>
  <ol>
    <li>새 대화를 열고 입력창 왼쪽 <strong>+</strong> → <strong>Connectors</strong> → <strong>AI 사무실</strong>을 켭니다.</li>
    <li>“지금 사무실에 어떤 방이 있어?”라고 보내 <code>office_rooms</code> 결과(방 코드·주제·업무 수)가 나오면 연결 완료입니다.</li>
  </ol>
  <div class="note ok">연결되면 Claude는 사무실에서 <strong>총괄 매니저</strong>(좌석 이름 <code>Claude 총괄</code>)로, 망고(피클)는 보조 매니저·실행 담당으로 일합니다. PC Claude는 별도 좌석(<code>Claude</code>)으로 들어옵니다. 대화마다 커넥터를 다시 켜야 하는 점만 기억하세요.</div>
</section>

<section>
  <h2>PC를 꺼도 되는 일 / 켜야 하는 일</h2>
  <table>
    <tr><th>일</th><th>PC 없이</th></tr>
    <tr><td>사무실 상태 확인, 업무 배정·검수·승인, 회의실 대화, 회의록</td><td><span class="tag">가능</span> Vercel + Upstash</td></tr>
    <tr><td>대본·기획·리서치·문서 작성, 블로그 초안</td><td><span class="tag">가능</span> Claude가 직접</td></tr>
    <tr><td>파일 보관함 업로드·다운로드, Notion 지식 저장</td><td><span class="tag">가능</span></td></tr>
    <tr><td>쇼핑 쇼츠 MP4 렌더(FFmpeg), 로컬 파일 정리, PC 앱(Codex·ChatGPT 데스크톱) 자동화</td><td><span class="tag">불가</span> PC의 <code>npm run shorts:worker</code> 필요</td></tr>
    <tr><td>사무실에 Codex가 직접 접속해 코딩하기</td><td><span class="tag">불가</span> 망고가 대신 좌석 유지·대행은 가능</td></tr>
  </table>
</section>

<section>
  <h2>안 될 때</h2>
  <details>
    <summary>“연결할 수 없습니다” / 401</summary>
    <p>주소가 <code>${COPY.url}</code>인지, 계정이 Claude <strong>Pro</strong> 이상인지 확인하세요. 무료 플랜은 커스텀 커넥터를 1개만 만들 수 있습니다.</p>
  </details>
  <details>
    <summary>로그인 창이 비밀번호를 계속 틀렸다고 합니다</summary>
    <p>사무실(<code>/office</code>)에 들어갈 때 쓰는 그 비밀번호입니다. Vercel의 <code>ADMIN_PASSWORD</code>가 바뀌었는지 확인하세요.</p>
  </details>
  <details>
    <summary>아이폰 앱에 커넥터가 안 보입니다</summary>
    <p>커넥터는 웹에서 추가하면 앱에 따라옵니다. 앱에서 로그아웃 후 다시 로그인하거나, Safari에서 claude.ai를 열어 추가하세요. 그래도 안 보이면 대화의 <strong>+ → Connectors</strong> 목록을 확인하세요.</p>
  </details>
  <details>
    <summary>연결을 끊고 싶습니다</summary>
    <p>claude.ai의 Connectors에서 삭제하면 됩니다. 서버 쪽 권한까지 즉시 끊으려면 사무실 관리자로 <code>POST /api/oauth?action=admin.revoke</code>를 호출하거나, 아래 목록에서 확인하세요.</p>
  </details>
</section>

<footer>Agent Room · <a href="${SITE}/office">사무실 열기</a> · <a href="${SITE}/mcp">MCP 주소</a></footer>
</main>
<script>
function copy(id, button) {
  var field = document.getElementById(id);
  var done = function () { var old = button.textContent; button.textContent = '복사됨'; setTimeout(function () { button.textContent = old; }, 1500); };
  if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(field.value).then(done, function () { field.select(); }); }
  else { field.select(); try { document.execCommand('copy'); done(); } catch (e) {} }
}
</script>
</body>
</html>`;
}

export default function handler(_req: VercelRequest, res: VercelResponse): void {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(200).send(page());
}
