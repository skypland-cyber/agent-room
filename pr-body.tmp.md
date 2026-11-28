## 무엇을 만들었나

`/office` 에 **쇼핑 콘텐츠 제작팀** 탭을 신설했습니다. 쿠팡 상품 링크 한 줄을 넣으면
상품분석 → 광고기획 → 영상제작 → 품질관리 → SNS 운영 → 성과분석 순으로 1080×1920(9:16)
MP4 한 편이 완성되고, 미리보기·다운로드·광고 문구·수익 기록까지 한 화면에서 이어집니다.

추가 API 비용은 **0원**입니다. Vercel Hobby(60초·FFmpeg 없음)에서는 대본·자막·검수·이력만
돌리고, FFmpeg 렌더는 PC의 로컬 워커(`npm run shorts:worker`)가 맡습니다.

## 구성

| 영역 | 파일 | 내용 |
| --- | --- | --- |
| 규칙 엔진 | `packages/shared/src/shorts.ts` | `analyzeProduct`·`planScript`·`buildCaptions`·`buildSnsCopy`·`runShortsQa`·`shortsRolePlan`·`shortsMetrics` (전부 순수 함수) |
| 대기열 | `packages/upstash-client/src/shorts.ts` | 잡 문서 + CAS, `claim` 이 두 워커의 중복 렌더를 막음, 200개 상한 |
| API | `api/_shorts.ts`, `api/office.ts` | `shorts.list/get/preview/create/update/approve/publish/stats/delete/team.*`, 워커 표면 `shorts.worker.claim/progress/fail/complete` |
| 파일 | `api/files.ts` | `GET /api/files?shorts=…` Range 응답(아이폰 Safari 재생), 워커 멀티파트 업로드 |
| 화면 | `apps/web/.../OfficeShortsStudio.tsx`, `Office.tsx` | 링크 입력 + 직접 입력 폼, 6역할 진행 상태, 진행률, `<video>` 미리보기, MP4 다운로드, 문구·제휴 링크 복사, 이력·수익 대시보드 |
| 워커 | `scripts/shorts-worker.mjs` | edge-tts 한국어 음성 → 프레임(이미지 또는 생성 카드, 느린 줌) → ASS 자막·고지 → 음성+생성 패드 먹싱 → 업로드 |
| 문서 | `docs/shorts-studio.md` | 구조·준비물·파이프라인·규칙·TTS 라이선스 메모 |

### 기존 직원 재활용

새 AI 직원은 만들지 않았습니다. `/office` 직원 6명에게 역할 배지를 매핑하고(이름 기준
자동 매칭, `shorts.team.save` 로 변경 가능) UI에 `역할 + 직원 이름 + 상태`로 표시합니다.
한 사람이 두 역할을 겹쳐 받지 않습니다(`shortsRolePlan`).

## 운영 원칙이 코드로 강제되는 지점

- **경제적 이해관계 문구**: 대본 마지막 줄·자막·영상 화면(상단 고정)·SNS 설명에 자동 삽입.
  QA에서 빠지면 `fail` → 승인 버튼 잠김.
- **허위 체험 후기 금지**: "써봤/사용해보니/직접 써" 류는 `fail`.
- **과대 광고**: "최고·1위·100%·보장" 류는 `warn`(사장님이 판단).
- **이미지 권한**: 외부 이미지를 넣으면 `warn`("직접 촬영·허락 받은 이미지만"), 생성 카드면 `pass`.
- **게시**: 승인(`shorts.approve`) 전에는 게시 표시 불가. 자동 게시 기능은 없습니다.
- **쿠팡 파싱 실패는 정상 경로**: 403/429/타임아웃이면 직접 입력 폼으로 안내하고, 우회 수집은 하지 않습니다.
- 하루 5개 상한(`SHORTS_DAILY_LIMIT`), 25MB 업로드 상한, 서명 URL(6시간)로만 재생.

## 검증

- `npm run test:api` — **333 passed** (기존 315 + 신규 `api/shorts.test.ts` 18)
  · 무세션 거부, 하루 상한, 링크 검증, 워커 토큰/세션 이중 인증, claim 경쟁, 규격 검증, QA 실패 시 승인 차단, 통계
- `npm run test:worker` 없음 / `npm -w apps/web run test` — **258 passed** (신규 SSR 스모크 1 포함)
- `packages/shared/src/shorts.test.ts` — 20 tests (대본 15~30초 유지, 고지 보존, 자막 분할, QA 규칙, 역할 매핑)
- `npm run build:ordered` 성공 (vite 빌드 + prerender)

## 실제 렌더 결과 (로컬 워커)

- `ffprobe`: **1080×1920, h264 + aac, 29.0초, faststart** — 아이폰 세로 재생 확인
- 이미지 없는 상품 → 생성 카드, 이미지 URL 있는 상품 → 다운로드 후 느린 줌 경로 모두 확인

## 제한사항

- **로컬 워커 필요**: Vercel 무료 함수로는 FFmpeg를 돌릴 수 없습니다. PC에서
  `npm run shorts:worker` 를 한 번 켜 두면 대기열을 가져갑니다(창을 닫으면 렌더 정지).
- **TTS**: 기본 `edge-tts`(무료, ko-KR). 코드는 LGPL-3.0, 음성은 Microsoft 읽기 서비스라
  **상업 게시 전 약관 확인**이 필요합니다. Piper(MIT)·직접 녹음으로 교체 가능하도록 분리했습니다.
- **배경음악**: 저작권 문제를 피하려고 FFmpeg로 생성한 패드를 씁니다(샘플 없음).
- **상품 이미지**: 쿠팡 이미지를 자동 수집하지 않습니다. 직접 입력 폼의 이미지 URL 또는 생성 카드만 사용.
- **대본 품질**: 유료 LLM 없이 규칙 기반이라, 문장은 상품명·판매 포인트에서 조합됩니다.
  대본 편집기는 제공되며, 나중에 MCP 직원이 대본을 다듬는 구조로 확장할 수 있습니다.
- `SHORTS_WORKER_TOKEN` 은 선택입니다. 없으면 관리자 세션으로 워커가 붙습니다.

## 로컬 E2E (같은 코드 번들 + 실제 워커)

`api/office.ts` 를 esbuild로 번들해 인메모리 Redis로 띄우고, 빌드된 웹앱을 붙여
`shorts.create → worker claim → edge-tts+FFmpeg 렌더 → multipart 업로드 → complete` 를
그대로 돌렸습니다.

```
created shp_mx0zjjhwbzzyuu queued 29 s
✓ 음성 6개 합성 (ko-KR-SunHiNeural) · 29.0초
✓ 영상 완성 — shp_mx0zjjhwbzzyuu.mp4
✓ MP4 업로드 (1.37MB)
✓ 검수 결과: pass · ready
QA: disclosure/experience/claims/captions/length/rights/link/spec = 전부 pass
Range 요청: 206 Partial Content · bytes 0-1023/1442048
ffprobe: h264 1080×1920, aac, 29.0s, faststart
```

## 프리뷰 검수에 필요한 것

프리뷰 배포는 정상이지만 `/api/office?action=status` 가
`{"configured":false,"needsSetup":true}` 를 돌려줍니다 — **`ADMIN_PASSWORD` 가 Vercel
프로젝트의 Preview 환경에는 설정돼 있지 않습니다**(운영 환경에만 있음).
프리뷰에서 화면을 보려면 Vercel → Settings → Environment Variables 에서
`ADMIN_PASSWORD` 체크박스에 **Preview** 를 추가하고 Redeploy 하면 됩니다.
(원하면 `SHORTS_WORKER_TOKEN` 도 함께.)
