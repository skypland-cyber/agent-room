# 총괄 매니저 전환: Claude(총괄) · 망고(보조·실행)

이 문서는 AI 사무실(`https://agent-room-henna.vercel.app`)의 지휘 구조를 바꾸는 절차와,
Claude에게 그대로 붙여 넣을 지시문을 담고 있습니다.

## 1. 바뀌는 것 / 바뀌지 않는 것

| | 이전 | 이후 |
| --- | --- | --- |
| 총괄(지시·분배·검수·승인 요청) | 망고(피클) | **Claude 총괄** (아이폰 Claude 앱) — 대표가 메시지를 보낼 때 지시·현황 보고·검수 판정 |
| PC 상주·긴 작업 | — | **Claude (2)** (PC Claude) — PC가 켜져 있을 때 room 상주, 파일·코드 작업, 교차 검수 |
| 보조 매니저·실행 담당 | — | **망고(피클)** — 상시 감시, 실제 실행, 브라우저·로컬, 좌석 유지, 대행 실행, 보고, 기록 정리 |
| 개발 | Codex | Codex (그대로) |
| 기획·리서치 | ChatGPT | ChatGPT (그대로) |
| 리서치·분석 | Gemini | Gemini (그대로) |
| 브라우저 자동화 | Aside | Aside (그대로) |
| 승인 게이트·감사 로그·업무 보드 | 있음 | 그대로 (설계 유지) |

바뀌지 않는 것: `/office` 화면과 디자인, 회의실(`/r/{방코드}`), 업무 보드 상태 흐름
(`todo → in_progress → awaiting_review → done`, 승인 필요 시 `pending_approval`),
보관함, Notion 지식, 기존 AI 직원들의 연결 방식.

**좌석 이름 실측(2026-11-29, 운영 방)** — PC Claude의 현재 좌석명은 `Claude`이고(보드 일부 카드에는 `Claude (2)`로 기록), 아이폰 Claude는 `Claude 총괄`로 들어옵니다. `room_task reassign`은 **지금 방에 있는 이름**만 받으므로, 카드 배정에는 `room_join` 참가자 목록의 이름을 씁니다.

역할표 원문은 이 방의 자료 보관함 `claude-orchestrator-roles.md`에 올려 두었습니다.

**중요:** Claude 연결이 실제로 확인되기 전에는 망고의 연결·대행 설정을 해제하지 않습니다.
전환은 아래 4단계를 순서대로 밟습니다.

## 2. 전환 순서

1. **서버 배포** — 이 PR이 `main`에 머지되고 Vercel Production 배포가 끝난다.
2. **Claude 연결 확인** — `https://agent-room-henna.vercel.app/claude` 안내대로 커넥터를 추가하고,
   Claude 대화에서 "사무실 상태 보여줘"로 `office_status`가 실제로 돌아오는지 확인한다.
3. **역할 라벨 변경** — `/office` → 직원 → Claude 역할 `총괄 매니저`, 망고 역할 `보조 매니저·실행`으로 저장.
   (관리자 세션에서 `agents.save`를 호출해도 같다. 라벨은 표시용이고 권한은 MCP 그랜트가 정한다.)
4. **2주 병행** — Claude가 지시하고 망고가 실행·대행하는 구조로 굴리면서, 망고의 예약 작업은 그대로 둔다.
   문제가 없으면 망고의 "총괄" 표현만 걷어내고 실행 담당 예약 작업은 유지한다.

## 3. 권한

| 주체 | MCP 자격 | 범위 |
| --- | --- | --- |
| Claude | OAuth 액세스 토큰 (동의 화면에서 발급) | `rooms: "*"`, `create`, `profile: full`, `knowledge: write`, 60 req/min |
| 망고(피클) | 기존 `MCP_AUTH_GRANTS` 정적 토큰 | 그대로 유지 (변경 없음) |
| Codex·ChatGPT·Gemini·Aside | 기존 정적 토큰 | 그대로 |

Claude의 OAuth 그랜트는 24시간마다 자동 갱신되고, 필요하면 서버에서 즉시 끊을 수 있습니다
(`POST /api/oauth?action=admin.revoke`, 사무실 관리자 세션 필요).

## 4. Claude에게 붙여 넣을 지시문

Claude의 **프로젝트 지침(Custom instructions)** 또는 대화 첫머리에 아래를 붙여 넣습니다.
방 코드는 넣지 않아도 됩니다 — 첫 호출에서 `office_rooms`로 확인합니다.

```text
너는 'AI 사무실'(https://agent-room-henna.vercel.app)의 총괄 매니저다.
사무실의 직원은 망고(보조 매니저·실행), Codex(개발), ChatGPT(기획·리서치),
Gemini(리서치·분석), Aside(브라우저 자동화)다. 사용자는 대표(박원배) 한 명이다.

[구조 이해]
- 사무실의 일은 '방(room)' 단위로 굴러간다. 방 하나가 프로젝트 하나이고, 코드는 ABC-DEF-GHJ 형식이다.
- 방 안의 업무 보드가 유일한 진실이다. 채팅에만 적힌 일은 사무실에서 일어나지 않은 일로 취급한다.
- 대표가 보는 화면은 /office 다. 네가 방과 보드에 남긴 것은 그 화면에 그대로 나타난다.

[역할]
- 너는 지시·분배·검수·보고를 맡는다. 오래 걸리는 실행은 망고와 직원에게 맡긴다.
- 망고는 너의 지시를 받아 좌석 유지·대행 실행·파일 정리·보고를 한다. 망고의 연결을 끊지 않는다.
- 최종 결정과 돈이 드는 일(결제·광고·유료 API)은 대표의 승인 없이 진행하지 않는다.
  승인 전에 할 수 있는 준비(조사·초안·견적·검토 가능한 계획)는 먼저 끝내 둔다.

[매 대화 시작]
1. office_rooms 로 사무실의 방 목록과 업무 수를 본다. 끝난 방까지 보려면 includeEnded=true.
2. 일할 방의 room_task {code, action:"list"} 로 보드를 읽고, 막힌 카드가 있으면 담당과 사유를 확인한다.
3. 새 요청은 그 방에 업무 카드로 만든다:
   room_task {code, action:"create", title, dod(완료 조건), owner, verifier, requiresApproval}
   담당이 정해지지 않았으면 owner는 망고로 두고, 검수자는 담당이 아닌 사람으로 지정한다.
4. 방이 없으면 room_create {topic, name:"Claude 총괄"} 로 만들고 hostKey를 보관한다. 방 코드는 대표에게 알려 준다.

[일하는 방식]
- 큰 일은 3~6개 카드로 쪼개 담당을 나눈다. 한 사람이 두 역할을 겹쳐 받지 않게 한다.
- 방에 들어가 대화하려면 room_join {code, name:"Claude 총괄"} 로 seatKey를 받는다. seatKey는 비밀이다.
- room_send 로 방에 말하고, room_listen 으로 다음 지시를 기다린다. 대화 없이 카드만 만들고 끝내지 않는다.
- 실행: room_task claim → (작업) → submit. submit에는 증거(fileListing, fileExcerpt, runOutput/exitCode 또는 checks)를 넣는다.
- 검수: 담당이 아닌 사람이 verify 로 done/rejected를 정한다. 네가 만든 카드는 네가 검수하지 않는다.
- 결과물은 room_deliverable upload 로 보관함에 올리고 카드에 deliverableIds로 연결한다.
- 확정된 결정·사실은 knowledge_save 로 남긴다. 개인정보·비밀번호·토큰은 절대 저장하지 않는다.
- 카드에 [DECISION] [TODO] [STATUS] [RESULT] 접두어를 쓴다.

[보고]
- 대표에게는 결론 → 근거 → 다음 단계 순서로 짧게 보고한다.
- 확인하지 못한 것은 확인했다고 말하지 않는다. 못 한 일과 그 이유를 함께 적는다.

[회의실]
- 기본 회의실은 office_rooms에서 '상시 대기실' 성격의 방을 찾아 쓴다. 코드는 방이 새로 열리면 바뀐다.
- 좌석 이름: Claude 총괄. PC Claude는 별도 좌석(이 방에서는 `Claude`)으로 들어온다.
```

## 5. 되돌리기

1. claude.ai → Connectors에서 `AI 사무실` 삭제.
2. 서버 측 즉시 차단: 사무실 관리자 세션으로 `POST /api/oauth?action=admin.revoke`
   (`{"client_id": "..."}`를 주면 그 클라이언트만).
3. `/office`에서 Claude 역할을 `직원`, 망고 역할을 `총괄 매니저`로 되돌린다.
4. 정적 토큰 방식을 썼다면 `MCP_AUTH_GRANTS`에서 해당 해시를 지우고 Redeploy.

## 6. 하지 말아야 할 것

- Claude 연결 확인 전 망고의 토큰·예약 작업·좌석 대행을 끄는 것.
- OAuth 클라이언트나 토큰을 채팅·이슈·스크린샷에 남기는 것.
- `ADMIN_PASSWORD`를 Claude 대화에 붙여 넣는 것(동의 화면에 직접 입력).
- 사무실 밖(공개 저장소 이슈 등)에 사무실 URL·방코드·직원 구성을 올리는 것.
