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
