# PC 전원과 무관하게 되는 일 / PC가 있어야 하는 일

AI 사무실은 Vercel(서버 함수) + Upstash(Redis) + Vercel Blob으로 돌아갑니다.
**Claude·망고의 사무실 작업은 PC와 무관**하고, PC의 로컬 프로그램이나 파일이 필요한 일만 PC가 켜져 있어야 합니다.

기준일: 2026-11-28 · 배포: `agent-room-henna.vercel.app`

## 1. PC가 꺼져 있어도 되는 일

| 기능 | 실행 위치 | 비고 |
| --- | --- | --- |
| Claude가 사무실 상태·직원·업무 카드 조회/배정/검수/승인 | Vercel 함수 + Upstash | OAuth 커넥터는 Anthropic 클라우드에서 접속 |
| 회의실 대화(`room_send`/`room_listen`), 회의록, 리포트 링크 | Vercel + Upstash | `room_listen`은 함수 1회 240초 상한 |
| 업무 보드 상태 전이, 승인 게이트, 감사 로그 | Vercel + Upstash | |
| 파일 보관함 업로드/다운로드(자료·결과물) | Vercel Blob | 서명 URL |
| Notion 지식 조회·저장 | Vercel → Notion API | `NOTION_*` 환경변수 필요 |
| 대본·기획·리서치·문서·블로그 초안 작성 | Claude 자체 | 파일은 보관함 경유 |
| 쇼핑 쇼츠의 **대본·자막·검수·이력·통계** | Vercel 함수 | `shorts.create`까지 |
| 망고가 직원 좌석을 대신 유지(하트비트) | Vercel 함수 | 예약 작업으로 5분 간격 |
| 이메일·일정·리서치 같은 망고의 일반 업무 | 연결된 외부 서비스 | PC 무관 |

## 2. PC가 켜져 있어야 하는 일

| 기능 | 왜 | 대안 |
| --- | --- | --- |
| 쇼핑 쇼츠 **MP4 렌더** | Vercel Hobby에는 FFmpeg이 없고 함수 60초 제한 | PC에서 `npm run shorts:worker` 실행. 창을 닫으면 대기열이 멈춤 |
| Codex가 사무실에 직접 접속 | ChatGPT/Codex 데스크톱 앱의 로컬 스레드가 접속 주체 | 망고가 Codex 좌석을 대행(개발 판단은 제한적) |
| ChatGPT 데스크톱 스레드 자동화 | 로컬 앱 UI | 같은 방식으로 대행 불가(앱 조작은 PC 필요) |
| Gemini(Antigravity CLI `agy`) | 로컬 CLI | 무료 한도 소진 시 12-03 이후 재개 |
| Aside 브라우저 자동화 | 로컬 브라우저 | 읽기·정리 업무는 망고가 대체 |
| 로컬 파일 정리·압축·변환, 스크린샷 생성 | PC 파일시스템 | 보관함에 올린 파일은 서버에서 처리 가능한 범위만 |
| Vercel 대시보드에서 환경변수 변경 | 사람이 브라우저로 | 폰 브라우저로도 가능(PC 불필요) |

## 3. 판단 기준

- **서버가 할 수 있는가**: Vercel 함수(60초, Node 24, FFmpeg 없음) + Upstash + Blob 안에서 끝나면 PC 불필요.
- **로컬 자원이 필요한가**: 파일시스템·GPU·로컬 앱 UI·장시간 렌더가 필요하면 PC 필요.
- **사람이 앉아 있어야 하는가**: 로그인·결제·전화·인증은 PC와 별개로 사람이 필요.

## 4. PC 없이 사무실을 "살아 있게" 보이게 하는 법

1. 망고의 예약 작업(5분 간격)이 망고·Claude·Gemini·Aside·ChatGPT 좌석의 하트비트를 유지합니다.
2. Claude가 OAuth 커넥터로 들어오면, 모바일에서 지시하는 것만으로 업무 카드가 움직입니다.
3. PC를 켤 때는 `npm run shorts:worker`와 Codex 창만 열면 됩니다.
4. `/office`에서 캐릭터가 회색이면 그 직원의 마지막 하트비트가 10분 이상 지난 것입니다(서버 기준).

---

## 5. 실측표 (2026-11-29, 운영 방에서)

측정 방법: 운영 서버(`agent-room-henna.vercel.app`)의 MCP를 Claude 전용 정적 토큰으로 호출하고, 보관함은 `/api/files`로 업로드한 뒤 `room_deliverable read`로 다시 읽었다. 아이폰 앱 자체는 PR #30 머지·커넥터 연결 전이라 아래 1~2의 "앱 화면" 확인만 남아 있다(서버 경로는 OAuth와 동일한 `resolveMcpAccess` 뒤를 지난다).

| # | 기능 | 결과 | 실제 근거 |
| --- | --- | --- | --- |
| 1 | 아이폰에서 보드 읽기·업무 만들기 | **가능** (서버 경로 검증 완료 / 앱 확인 대기) | 보드 21건 조회, 새 카드 생성, 담당 재배정(다른 Claude 좌석으로) — 모두 방장 키 없이 성공. OAuth 경로는 `api/oauth.test.ts` 17건 + 프리뷰 실서버 discovery/DCR/동의화면/401 헤더 확인 |
| 2 | 아이폰에서 메시지 보내기·결과 받기 | **가능** | `room_send`로 [DECISION]·[RESULT] 2건 전송, `room_minutes` 트랜스크립트에서 그대로 재확인 |
| 3 | 보관함 파일 읽기·검수 | **가능 (형식별 방식 다름)** | 아래 표 참고. 서명 URL은 인증 없이 `200 application/pdf`·`image/png`와 원본 바이트(`%PDF-`, `\x89PNG`) 확인 |
| 4 | PC 기반 직원의 실제 작업 | **PC 필요** (망고만 클라우드) | 이 작업 자체가 대표 PC 없이 수행됨(망고=클라우드). Claude(2)·Codex·ChatGPT 데스크톱·Gemini CLI·Aside는 PC 앱/CLI가 실행 주체. 아이폰 Claude는 Anthropic 클라우드에서 접속하므로 PC 불필요 |
| 5 | 로컬 폴더(`work/...`) 접근 | **이 실행 환경에서는 가능, 아이폰에서는 불가** | 로컬에서 `work/products/...` 파일을 직접 읽어 업로드(10건). 방에는 업로드된 사본만 있고 로컬 경로를 여는 도구는 없음 |

### 보관함 형식별 열람 방식 (실측)

| 형식 | `read`가 주는 것 | 비고 |
| --- | --- | --- |
| `.md` / 텍스트 / CSV / JSON | 본문 슬라이스(`text`, `offset`, `nextOffset`) | 역할표 2,240자 정상 |
| `.png` / `.jpg` | **이미지 원본**(`image` 콘텐츠, 134KB base64) + 서명 URL | 비전 모델이 그림을 직접 봄 |
| `.pdf` | 서명 `downloadUrl`(원본 그대로) + 부정확한 텍스트 추출 | 이 배포의 PDF 추출기는 생성형 PDF에서 깨진 문자를 냄 → **원본 URL로 여는 것이 정답**(Safari가 PDF 렌더) |
| `.zip` | 서명 `downloadUrl`만 | 압축 해제는 클라이언트 몫 |
| `.xlsx` / `.docx` | 셀/문단 텍스트 추출 | 값 위주, 서식 없음 |

서명 URL은 30분 유효이며 좌석 키 없이 열린다. 모바일 검수는 이 URL을 Safari로 여는 방식이 가장 확실하다.

### 테스트 1~5단계 (연결 후 확인 카드)

1. 아이폰 Claude에서 `office_rooms`로 방 목록이 보인다.
2. `room_task list`로 이 방 보드가 보이고 새 카드를 만들 수 있다.
3. `room_send`로 메시지를 남기고 망고의 답을 받는다.
4. `room_deliverable list/read`로 PDF(원본 URL)·이미지(그림)·zip(URL)·md(텍스트)를 연다.
5. PC를 끈 상태에서 1~4가 되고, PC 직원·로컬 워커가 필요한 일은 안 된다는 것을 확인한다.
