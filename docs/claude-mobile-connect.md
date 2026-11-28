# Claude 앱(아이폰·웹·데스크톱)에서 AI 사무실 연결하기

> 결론부터: **됩니다.** 아이폰 Claude 앱은 커넥터를 직접 추가하는 화면이 앱에 항상 있지는 않지만,
> claude.ai(웹)나 앱의 커넥터 화면에서 한 번 추가하면 같은 계정의 웹·데스크톱·아이폰에 그대로 따라옵니다.
> 연결은 Anthropic 클라우드에서 우리 서버로 이뤄지므로 **PC가 꺼져 있어도** 동작합니다.
>
> 사용자용 화면 안내서: `https://agent-room-henna.vercel.app/claude` (배포 후 열림)

## 1. 왜 이전에는 "아이폰은 OAuth만 된다"고 했나

2026-11-26 무렵 확인했던 내용은 "아이폰 앱은 OAuth만 지원하고 고정 Bearer 토큰을 넣는 UI가 없다"였습니다.
그 판단에는 두 가지가 섞여 있었습니다.

1. **맞는 부분** — Claude의 커스텀 커넥터는 OAuth를 기본으로 감지하고, 서버가 OAuth를 제공하지 않으면
   "로그인" 흐름을 만들 수 없습니다. 그때 우리 `/mcp`는 `401 Bearer`만 돌려줬기 때문에 Claude 입장에서는
   "로그인할 방법이 없는 서버"였습니다.
2. **틀린 부분** — Claude의 커넥터 추가 화면에는 **Request headers** 칸이 있어 고정 API 키/Bearer 토큰을
   넣을 수 있습니다(Anthropic 도움말: *Get started with custom connectors using remote MCP*,
   *Authenticate with request headers*). 또 아이폰 앱에서도 커넥터를 추가할 수 있는 빌드가 있고(베타),
   안 되는 빌드에서도 웹에서 추가한 커넥터가 그대로 동기화됩니다.

그래서 이번에는 **둘 다** 준비했습니다: OAuth(권장)와 고정 헤더(대체).

## 2. 서버에 추가된 것

| 파일 | 역할 |
| --- | --- |
| `api/oauth.ts` | OAuth 2.1 엔드포인트 (discovery·등록·동의·토큰·해지·관리자) |
| `api/_oauth.ts` | 저장/검증 로직. 모든 자격증명은 SHA-256 해시로 Redis에 저장 |
| `api/mcp.ts` | 401에 `resource_metadata`를 붙이고, OAuth 액세스 토큰도 받아들임 |
| `api/_fileAccess.ts` | 파일 보관함 호출도 OAuth 토큰으로 인증 |
| `api/claude-guide.ts` | `/claude` — 아이폰에서 바로 보는 단계별 안내서 |
| `vercel.json` | `/.well-known/*` 라우팅(SPA catch-all보다 먼저) |
| `scripts/mcp-grant.mjs` | 고정 토큰이 필요할 때 쓰는 로컬 발급 스크립트 |

### 엔드포인트

```
GET  /.well-known/oauth-protected-resource   → { resource: "<site>/mcp", authorization_servers: ["<site>"] }
GET  /.well-known/oauth-authorization-server → issuer, authorize/token/register/revocation endpoints, S256
POST /oauth/register                         → Dynamic Client Registration (RFC 7591)
GET  /oauth/authorize                        → 동의 화면 (ADMIN_PASSWORD)
POST /oauth/authorize                        → 승인/거부
POST /oauth/token                            → authorization_code + PKCE, refresh_token
POST /oauth/revoke                           → RFC 7009
GET  /oauth/clients                          → 사무실 세션 필요. 클라이언트 목록(비밀 없음)
POST /api/oauth?action=admin.revoke          → 사무실 세션 필요. 해당 클라이언트의 모든 자격증명 삭제
```

경로형(`/oauth/...`)이 정식 주소이고, 같은 기능을 `/api/oauth?action=...`으로도 부를 수 있습니다.
메타데이터에는 경로형만 실립니다 — 일부 클라이언트가 쿼리 뒤에 `?`를 또 붙이는 사고를 피하려는 것입니다.

- 액세스 토큰 24시간, 리프레시 토큰 90일. 리프레시는 사용할 때마다 교체(회전)됩니다.
- 인가 코드 5분, 1회용. PKCE는 `S256`만 받습니다.
- OAuth로 들어온 클라이언트는 `rooms: "*"`, `create: true`, `profile: "full"`, `knowledge: "write"`,
  60 req/min 그랜트를 받습니다 — 총괄 매니저가 사무실 전체를 지시할 수 있는 최소한의 범위입니다.

### Claude가 받는 도구 (full 프로필)

| 도구 | 용도 |
| --- | --- |
| `office_rooms` | 사무실의 방(=프로젝트) 목록: 코드·주제·상태·인원·미완료/완료/승인대기 업무 수·남은 일수. **새로 추가** |
| `room_create` / `room_join` / `room_send` / `room_listen` / `room_minutes` / `room_leave` / `room_end` | 회의실 |
| `room_task` | 업무 보드 (list·create·claim·submit·verify·reassign·wait·resume·pause·request_approval …) |
| `room_files` / `room_deliverable` | 자료·결과물 보관함 |
| `knowledge_search` / `knowledge_get` / `knowledge_save` | Notion 지식 |
| `room_admin` / `room_webhook` | 호스트 제어·웹훅 |

MCP로 만든 방은 이제 사무실 방 목록에도 등록되어, 첫 업무 카드를 만들기 전에도 `/office`에 나타납니다.
- `ADMIN_PASSWORD`가 없으면 동의 화면은 아무도 승인할 수 없습니다(설정 실패로 닫힘).

## 3. 사용자 설정 (요약)

1. Claude 앱 또는 Safari로 claude.ai 로그인 → **Customize → Connectors → + Add → Add custom connector**.
2. 이름 `AI 사무실`, URL `https://agent-room-henna.vercel.app/mcp` → Continue.
3. 인증: **Sign in now**, OAuth client: **Register automatically** → Add.
4. 열린 화면에서 **사무실 관리자 비밀번호** 입력 → **승인**.
5. 새 대화 → 입력창 **+** → **Connectors** → `AI 사무실` 켜기 → "지금 사무실에 어떤 방이 있어?" → `office_rooms` 결과가 나오면 연결 완료.

자세한 화면 설명은 `/claude` 페이지에 있습니다.

### 대체 경로 — 고정 헤더

OAuth 칸이 없거나 "No sign-in"만 보이는 빌드라면:

1. PC에서 `node scripts/mcp-grant.mjs claude` 실행 → 토큰 1회 출력 + 해시 JSON.
2. Vercel의 `MCP_AUTH_GRANTS`에 그 JSON을 반영하고 Redeploy.
3. Claude 커넥터에서 **No sign-in** + **Request headers → Custom header**:
   이름 `Authorization`, 값 `Bearer <토큰>`.

토큰은 절대 채팅에 붙이지 않습니다. Vercel에는 해시만 들어갑니다.

## 4. 안 될 때

| 증상 | 확인 |
| --- | --- |
| 커넥터 추가 때 "연결할 수 없습니다" | URL이 `/mcp`로 끝나는지, `https`인지, 배포가 살아 있는지 |
| 동의 화면에서 비밀번호 불일치 | `/office` 로그인과 같은 `ADMIN_PASSWORD` |
| 도구가 하나도 안 보임 | 대화의 `+ → Connectors`에서 해당 대화에 커넥터를 켰는지 |
| 갑자기 401 | 액세스 토큰 만료(24h). Claude가 자동 갱신하지 못하면 커넥터에서 다시 로그인 |
| 무료 플랜 | 커스텀 커넥터 1개 제한. 다른 커넥터를 지워야 함 |
| Team/Enterprise | Owner만 조직 커넥터를 추가할 수 있음 |

## 5. Claude 전용 인증키의 보관과 회전

OAuth를 쓰면 **키가 없습니다.** 브라우저 동의 한 번으로 발급되는 액세스 토큰(24시간)·리프레시 토큰(90일)은
Upstash Redis에 SHA-256 해시로만 저장되고, 원문은 발급 응답 한 번에만 존재합니다.

고정 토큰이 꼭 필요할 때의 규칙:

| 단계 | 어디에 | 무엇이 남나 |
| --- | --- | --- |
| 발급 | PC 터미널에서 `node scripts/mcp-grant.mjs claude` | 토큰 원문 1회 출력 (파일 저장 안 함) |
| 사용 | Claude 커넥터의 Request headers 칸 | Claude 계정에만 저장 |
| 등록 | Vercel `MCP_AUTH_GRANTS` | **해시만** (원문으로 되돌릴 수 없음) |
| 회전 | 새로 발급 → Vercel 해시 교체 → Redeploy → Claude 칸에 새 토큰 | 이전 해시 삭제로 즉시 무효 |
| 해지 | 해시 삭제 + Redeploy | 즉시 401 |

- 토큰 원문은 채팅·이슈·메모·스크린샷에 남기지 않습니다. (Vercel에 넣는 값은 해시라 노출돼도 안전)
- `ADMIN_PASSWORD`를 바꾸면 동의 화면이 새 비밀번호를 요구하지만, 이미 발급된 OAuth 토큰은 계속 유효합니다.
  즉시 끊으려면 `/oauth/clients`에서 확인 후 `POST /api/oauth?action=admin.revoke`.
- 정적 토큰과 OAuth 토큰은 서로 독립입니다. Claude를 OAuth로 붙여도 기존 정적 토큰은 그대로 살아 있습니다.

## 6. 보안

- 비밀번호·토큰·인가 코드는 응답 본문이나 로그에 남기지 않습니다. Redis에는 해시만 저장합니다.
- 동의 화면은 `CSP: default-src 'none'`, `Referrer-Policy: no-referrer`로 띄웁니다.
- 연결을 끊으려면: claude.ai에서 커넥터 삭제(클라이언트 측) + 서버 측은 `admin.revoke`(즉시 무효).
- 기존 `MCP_AUTH_GRANTS` 토큰과 망고(피클)의 연결은 이번 변경으로 **건드리지 않았습니다.**
  Claude 연결이 실제로 확인되기 전까지는 그대로 두세요.

## 7. 참고 자료

- Anthropic, *Get started with custom connectors using remote MCP* — https://support.claude.com/en/articles/11175166
- Anthropic, *Add a connector that isn't in the directory* (Request headers / OAuth client 선택) — https://claude.com/docs/connectors/custom/add-unlisted
- Anthropic, *Connectors — where they work* (mobile = remote connectors) — https://claude.com/docs/connectors/getting-started
- MCP Authorization spec (2025-06-18) — protected resource metadata, PKCE, resource indicators
