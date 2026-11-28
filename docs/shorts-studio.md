# 쇼핑 콘텐츠 제작팀 — 쿠팡 링크에서 9:16 쇼츠까지

`/office` 의 **쇼핑 쇼츠** 탭이다. 쿠팡 상품 링크 한 줄을 넣으면 상품분석 →
광고기획 → 영상제작 → 품질관리 → SNS 문구 → 성과분석 순으로 1080×1920 MP4 하나가
나온다. 하루 5개까지, 추가 API 비용 0원.

## 왜 두 조각인가

| 조각 | 어디서 | 하는 일 | 왜 |
| --- | --- | --- | --- |
| 대시보드·API | Vercel (무료 Hobby) | 대기열, 대본, 자막, 검수, 이력, 수익 | 60초·FFmpeg 없는 환경에서도 되고, 비용이 0 |
| 렌더 워커 | 사장님 PC | 음성 합성 + 프레임 + 자막 + 먹싱 | FFmpeg는 서버리스에서 돌 수 없음 |

Vercel Hobby 함수는 실행 60초, 바이너리 없음, 본문 4.5MB 제한이다. 그래서 영상
합성은 PC의 Node 워커(`scripts/shorts-worker.mjs`)가 맡고, 웹은 그 결과를 Blob에서
서명 URL로 재생·다운로드한다. 대본·자막·SNS 문구·검수는 순수 함수
(`packages/shared/src/shorts.ts`)라서 API가 밀리초에 끝낸다.

## 한 번만 준비하면 되는 것

1. **Vercel 환경변수** (선택): `SHORTS_WORKER_TOKEN` — 16자 이상 임의 문자열.
   없으면 관리자 비밀번호(세션)로 워커가 붙는다.
2. **PC**: FFmpeg + Python `edge-tts`.

```bash
# Windows PowerShell
winget install Gyan.FFmpeg
py -3 -m pip install edge-tts

# 저장소 루트에서
$env:SHORTS_API_URL="https://agent-room-henna.vercel.app"
$env:ADMIN_PASSWORD="…"      # 또는 $env:SHORTS_WORKER_TOKEN="…"
npm run shorts:worker
```

워커는 20초마다 대기열을 확인하고, 작업이 있으면 가져가 렌더링한 뒤 업로드한다.
`--once` 는 한 번만, `--job shp_xxx` 는 지정 작업만, `--job-file job.json` 은
서버 없이 로컬 렌더(점검용)다.

## 파이프라인

1. **상품분석** — 상품명·판매 포인트에서 구매 판단에 쓰이는 문장을 뽑는다
   (`analyzeProduct`). 특징 나열이 아니라 "청소 걱정 줄이는 구성" 같은 말로 바꾼다.
2. **광고기획** — hook → 판매 포인트 1~2개 → 가격 → CTA → 고지. 15~30초에 맞춰
   덜 중요한 줄부터 줄인다(`planScript`). 고지 문구는 절대 잘리지 않는다.
3. **영상제작** — 줄마다 이미지(없으면 그라데이션 카드) + 느린 줌, ASS 자막, 한국어
   음성, 생성한 배경 패드. 인코딩은 H.264 + AAC, `+faststart`.
4. **품질관리** — 고지 누락, 허위 체험 표현, 과대 광고, 자막 길이, 길이, 이미지 권한,
   제휴 링크, MP4 규격(1080×1920·오디오)을 규칙으로 검사(`runShortsQa`).
   `fail` 이 하나라도 있으면 승인 버튼이 잠긴다.
5. **SNS 운영** — 제목·설명·해시태그를 만들고 고지와 제휴 링크를 넣는다.
   게시는 사장님이 직접 하거나, 승인 뒤 "게시로 표시"로 기록한다. 자동 게시 없음.
6. **성과분석** — 조회·클릭·판매·수익을 넣으면 클릭률·전환율·1,000회당 수익을 계산한다.

## 규칙 (코드로 강제)

- 경제적 이해관계 문구는 대본·자막·영상 화면·SNS 설명에 자동 삽입된다.
- "써봤다"류 체험 주장, "최고·1위·100%" 같은 최상급 표현은 QA가 잡는다(후자는 경고).
- 이미지 사용 권한은 사람이 확인한다(외부 이미지를 쓰면 경고, 생성 카드는 통과).
- 쿠팡 파싱 실패는 오류가 아니라 정상 경로다 — 직접 입력 폼으로 이어진다.
- 쿠팡 페이지를 우회 수집하지 않는다. 403/429면 폼으로 안내하고 끝낸다.

## 파일

```
packages/shared/src/shorts.ts        규칙·타입 (순수 함수)
packages/shared/src/shorts.test.ts   규칙 테스트
packages/upstash-client/src/shorts.ts 대기열 저장(CAS)
api/_shorts.ts                       shorts.* 액션, 워커 표면, 서명 URL
api/office.ts                        shorts.* 라우팅
api/files.ts                         MP4 스트리밍(Range) + 워커 업로드
apps/web/src/components/office/OfficeShortsStudio.tsx  화면
scripts/shorts-worker.mjs            렌더 워커
```

## TTS 라이선스 메모

기본은 `edge-tts`(무료, 한국어 품질 좋음)다. 코드는 LGPL-3.0이고 음성은 Microsoft
읽기 서비스에서 나온다. **상업적 게시물**에 쓸 때는 서비스 약관을 확인하고, 필요하면
Piper(MIT, 오프라인)나 직접 녹음으로 바꿔 끼우면 된다 — 워커의 음성 단계만 교체하면
되도록 분리해 두었다(`synthesize`).
