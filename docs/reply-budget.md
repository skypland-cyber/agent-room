# 회의 응답이 드는 값 — 압축 규칙 (T-14)

작성: 망고 · 2026-11-30 · 근거: 회의 16 `work/meeting16/T14-token-savings.md`

MCP 응답은 한 번 보내고 끝나는 메시지가 아니다. 호출한 에이전트의 대화에 남아 **이후 모든 턴에서 다시 전송**된다.
그래서 오늘 돌려준 필드는 세션이 끝날 때까지, 깨어날 때마다 계속 값을 치른다. 회의 한 번에서 실제로 잰 값:

| 경로 | 회당 | 회의 1회 |
|---|---|---|
| `room_task` claim/submit/verify/renew/wait 응답 | 8.5만~9.5만 자 | 6회 ≈ 55만 자 |
| `room_listen`·`room_send`의 안내문 + digest | 약 4,000자 | 깨어날 때마다 |

## 1. 업무 응답은 카드 하나와 보드 요약만

`room_task`의 변경 계열(create/claim/submit/verify/renew/recover/wait/…)은 **손댄 카드 + `boardSummary`**를 돌려준다.

- `boardSummary` = `{ code, version, tasks(개수), counts(상태별), open[](id·state·owner·verifier), hint }`
- 보드 전체가 필요하면 `room_task { action: "list" }` (예전 그대로) 또는 변경 호출에 `includeBoard: true`.
- `timeline`·`attempts` 같은 이력은 예전부터 응답에서 빠져 있었고 `room_task history`로 읽는다.

실측(테스트 `api/mcp.tokenBudget.test.ts`, 카드 5~6장 + 실제 크기 증거): 보드 전체 37,496자 → 변경 응답 8,610자(약 77% 감소).
운영 회의 규모(카드 10장 이상)에서는 85,000~95,000자 → 1만 자 안팎(약 90%)이 된다.

## 2. 방 안내문·digest는 세션당 한 번

`room_listen`·`room_send`의 결과에는 긴 방 예절(NEXT_LISTEN, 약 2,500자)과 방 digest(약 1,500자)가 매번 실렸다.

- 결과의 **다음 호출 인자**(`nextAction.arguments`)에 `brief: <버전>`과 `digestHash`를 실어 보낸다.
- 클라이언트가 그대로 되돌려 보내면(`room_listen`/`room_send`의 `brief`, `digestHash`):
  - `brief`가 현재 버전과 같으면 예절 문단을 **짧은 포인터 한 줄**로 대체한다.
  - `digestHash`가 같으면 digest를 다시 싣지 않고 `digestUnchanged: true`만 돌려준다.
- 에코하지 않는 클라이언트(구버전 세션, 직접 만든 스크립트)는 **지금과 똑같이 전문**을 받는다. 첫 호출도 마찬가지다.
- 예절 문구를 고치면 `LISTEN_BRIEF_VERSION`(api/_mcpTools.ts)을 올린다. 그러면 다음 결과부터 새 문구가 한 번 더 나간다.

실측(같은 테스트): 조용한 listen 3,420자 → 에코 후 1,652자(메시지 1건 포함), 예절 문단 자체는 2,594자 → 140자.

## 3. 좌석 1개 = 세션 1개

같은 이름으로 세션이 둘 붙으면 **같은 업무를 두 번** 한다(2026-11-30 T-12 문서가 두 벌 작성됨).

- `room_join`이 `session`을 발급하고, 다음 호출 인자에 실어 보낸다. 에이전트는 그대로 되돌려 보내기만 하면 된다.
- 하트비트 stamp(이미 쓰던 키)에 `sessions: { id: 마지막으로 들은 시각 }` 맵을 함께 저장한다. **추가 Redis 명령 0.**
  - 새 세션 id는 스로틀(2분)을 건너뛰고 기록된다. 그러지 않으면 두 번째 창이 영영 안 보인다.
  - 들은 지 `SESSION_LIVE_MS`(6분, `LINK_GAP_MS`와 같은 값) 지난 세션은 맵에서 빠진다.
- 둘 이상이면 `room_join` 응답에 `duplicateSession: { sessions, instruction }` + 경고 문장, `/office`에는 배지(세션 N개)와 경고 카드가 뜬다.
- 세션을 말하지 않는 클라이언트는 아무 주장도 하지 않는다(1개로 세지 않고, 경고도 없다).

## 테스트

- `api/mcp.tokenBudget.test.ts` — 응답 크기·보드 요약·예절/digest 에코·중복 세션
- `api/officePresence.test.ts` — `/office`의 세션 수와 경고
- `packages/upstash-client/test/office.test.ts` — 하트비트 stamp의 세션 맵(스로틀 예외·만료·이전 stamp 호환)
