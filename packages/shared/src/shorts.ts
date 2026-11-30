// 쇼핑 콘텐츠 제작팀 — the deterministic half of the shopping-shorts pipeline.
//
// The office has no paid model behind it, so nothing here calls an API: product
// analysis, the 15–30 second script, the caption cut, the SNS copy and the QA
// checklist are rules over the product information the boss gave us. That is
// also why everything on this page is pure — the dashboard, the worker script
// and the tests all run the SAME functions, so a script the worker renders is
// the script the screen showed and the QA report judged.
//
// The six roles are the office's existing AI staff wearing a second badge; this
// module only knows the role ids, and `shortsRolePlan` maps them onto the staff
// rows (by agent id) so the UI can show who is doing what.

export type ShortsRoleId = 'analysis' | 'planning' | 'video' | 'qa' | 'sns' | 'performance';

export interface ShortsRole {
  id: ShortsRoleId;
  /** Korean label shown on the badge. */
  label: string;
  /** What the role is responsible for, in one line. */
  brief: string;
  /** Where the role sits in the pipeline (1 = first). */
  stage: number;
}

export const SHORTS_ROLES: readonly ShortsRole[] = [
  { id: 'analysis', label: '상품분석', brief: '상품 정보·특징·구매 포인트 분석', stage: 1 },
  { id: 'planning', label: '광고기획', brief: '15~30초 광고 대본과 경제적 이해관계 문구', stage: 2 },
  { id: 'video', label: '영상제작', brief: '이미지·한국어 음성·자막·배경음악 합성 (1080×1920)', stage: 3 },
  { id: 'qa', label: '품질관리', brief: '저작권·허위 체험 후기·자막 오류 검수', stage: 4 },
  { id: 'sns', label: 'SNS 운영', brief: '제목·설명·해시태그 (관리자 승인 뒤 게시)', stage: 5 },
  { id: 'performance', label: '성과분석', brief: '조회·클릭·판매·수익 분석', stage: 6 },
];

/** 쿠팡파트너스가 요구하는 경제적 이해관계 문구. Every script ends with it. */
export const SHORTS_DISCLOSURE =
  '이 영상은 쿠팡파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.';

export const SHORTS_SPEC = { width: 1080, height: 1920, fps: 30, maxSeconds: 30, minSeconds: 15 } as const;

/** Free-tier shape of the queue: the brief asks for at most five a day. */
export const SHORTS_DAILY_LIMIT = 5;
export const SHORTS_MAX_JOBS = 200;

/**
 * A rendered 1080×1920 short of 15–30 seconds is 3–12 MB; 25 MB leaves room
 * for a slow, high-bitrate render. The worker uploads the file straight to the
 * object store, so no serverless request body has to carry it.
 */
export const SHORTS_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** A 540-wide JPEG poster: anything larger is not a poster. */
export const SHORTS_POSTER_MAX_BYTES = 4 * 1024 * 1024;

/**
 * How long a signed video/poster link stays valid. Short enough that a token
 * copied out of an access log is worthless, long enough to open a render and
 * watch it to the end on a phone (the studio mints a fresh one on every read).
 */
export const SHORTS_FILE_TOKEN_TTL_MS = 30 * 60_000;

/**
 * A worker that has not reported progress for this long has died with the job
 * in its hands; the queue takes the job back. A real render of a 30-second
 * short is a few minutes, so this is generous.
 */
export const SHORTS_CLAIM_STALE_MS = 15 * 60_000;
/** After this many stalled renders the job is failed instead of requeued again. */
export const SHORTS_MAX_RENDER_ATTEMPTS = 3;

/** Where one job's rendered file lives in the object store. */
export function shortsStorageKey(jobId: string, kind: 'video' | 'poster'): string {
  return `shorts/${jobId}/${kind === 'video' ? 'video.mp4' : 'poster.jpg'}`;
}

/**
 * How the worker gets its file into storage:
 *
 *   'blob' — straight from the worker to Vercel Blob with a short-lived client
 *            token; the function only signs, so the 4.5 MB request ceiling of
 *            a serverless function never applies.
 *   'form' — multipart through /api/files, which is capped by that ceiling and
 *            exists for a deployment whose store has no direct upload.
 */
export type ShortsUploadMode = 'blob' | 'form';

// ─── Product ──────────────────────────────────────────────────────────────

export type ShortsProductSource = 'url' | 'manual';

export interface ShortsProduct {
  /** The Coupang link as pasted (kept even when the info came from the form). */
  url?: string;
  name: string;
  price?: number;
  originalPrice?: number;
  /** Short selling points, one per row. */
  features: string[];
  /** Image URLs the worker may download; empty means generated cards. */
  imageUrls: string[];
  /** Free-form note from the boss (shipping, size, colour…). */
  notes?: string;
  source: ShortsProductSource;
  /** Why the URL could not be read, when it could not. */
  fetchNote?: string;
}

export interface ShortsProductInput {
  url?: unknown;
  name?: unknown;
  price?: unknown;
  originalPrice?: unknown;
  features?: unknown;
  imageUrls?: unknown;
  notes?: unknown;
}

export class ShortsInputError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = 'ShortsInputError';
  }
}

/**
 * The only hosts a product link may point at, before and after every redirect.
 *
 * A redirect is where a link changes its mind about where it goes, so the same
 * list is checked again on each hop (`api/_shorts.ts`); nothing outside it may
 * be requested with the server's network position.
 */
export const COUPANG_HOSTS = new Set([
  'coupang.com', 'www.coupang.com', 'm.coupang.com', 'link.coupang.com', 'partners.coupang.com',
]);

/** A Coupang product or affiliate link, or null. Other shops are refused by name. */
export function parseCoupangUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  return COUPANG_HOSTS.has(host) ? url : null;
}

/** The product id in a Coupang URL, when there is one (`/vp/products/123`). */
export function coupangProductId(raw: unknown): string | null {
  const url = parseCoupangUrl(raw);
  if (!url) return null;
  const match = /\/products\/(\d{6,})/.exec(url.pathname);
  return match ? match[1]! : null;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';
}

function money(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value !== 'string') return undefined;
  const digits = value.replace(/[^\d]/g, '');
  if (!digits) return undefined;
  const parsed = Number(digits);
  return Number.isFinite(parsed) && parsed > 0 && parsed < 1_000_000_000 ? parsed : undefined;
}

function list(value: unknown, max: number, each: number): string[] {
  const rows = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(/[\n,·|]/) : [];
  return rows
    .filter((row): row is string => typeof row === 'string')
    .map(row => row.trim().replace(/\s+/g, ' ').slice(0, each))
    .filter(Boolean)
    .slice(0, max);
}

/**
 * Turn whatever the form or the URL reader produced into a product, or explain
 * what is missing. A missing price is allowed: some listings do not show one,
 * and a script without a price line is still a usable script.
 */
export function normalizeShortsProduct(input: ShortsProductInput, source: ShortsProductSource = 'manual'): ShortsProduct {
  const name = text(input.name, 80);
  if (name.length < 2) throw new ShortsInputError('name', '상품명을 2자 이상 입력해 주세요.');
  const features = list(input.features, 6, 40);
  if (features.length === 0) throw new ShortsInputError('features', '판매 포인트를 한 줄 이상 입력해 주세요.');
  const url = text(input.url, 500) || undefined;
  if (url && !parseCoupangUrl(url)) {
    throw new ShortsInputError('url', '쿠팡 상품 링크만 사용할 수 있습니다. (coupang.com)');
  }
  const imageUrls = (Array.isArray(input.imageUrls) ? input.imageUrls : typeof input.imageUrls === 'string' ? input.imageUrls.split(/\s+/) : [])
    .filter((row): row is string => typeof row === 'string')
    .map(row => row.trim())
    .filter(row => /^https?:\/\/\S+$/i.test(row))
    .slice(0, 4);
  return {
    ...(url ? { url } : {}),
    name,
    ...(money(input.price) !== undefined ? { price: money(input.price) } : {}),
    ...(money(input.originalPrice) !== undefined ? { originalPrice: money(input.originalPrice) } : {}),
    features,
    imageUrls,
    ...(text(input.notes, 200) ? { notes: text(input.notes, 200) } : {}),
    source,
  };
}

// ─── Analysis (상품분석) ──────────────────────────────────────────────────

export interface ShortsBenefit {
  /** Caption-sized claim. */
  title: string;
  /** One supporting sentence, spoken. */
  detail: string;
}

export interface ShortsAnalysis {
  benefits: ShortsBenefit[];
  hooks: string[];
  /** Things the buyer should check before ordering. */
  buyingPoints: string[];
  /** Claims we must not make from this material. */
  cautions: string[];
}

const PRICE_LABEL = (value: number) => `${value.toLocaleString('ko-KR')}원`;

/**
 * Category hints, matched on the product name and features. Each entry turns a
 * keyword into a buyer-facing sentence instead of repeating the feature row —
 * the goal of the analysis step is words a viewer understands, not a spec list.
 */
const BENEFIT_HINTS: Array<{ keys: string[]; title: string; detail: string }> = [
  { keys: ['배변', '패드', '기저귀', '울타리', '흡수', '새지'], title: '청소 걱정 줄이는 구성', detail: '매일 갈아주는 자리라 흡수력과 크기를 먼저 보세요.' },
  { keys: ['무선', '충전', '배터리'], title: '선 없이 쓰는 편함', detail: '사용 시간과 충전 방식을 확인하면 실사용이 편합니다.' },
  { keys: ['대용량', '용량'], title: '한 번에 넉넉하게', detail: '쓰는 기간이 길어 자주 사지 않아도 됩니다.' },
  { keys: ['접이식', '폴딩', '수납'], title: '접어서 보관', detail: '안 쓸 때 접어 두면 공간을 덜 차지합니다.' },
  { keys: ['스테인리스', '스텐'], title: '녹슬 걱정 적은 소재', detail: '물이 닿는 제품이라면 소재를 확인하세요.' },
  { keys: ['방수', '생활방수'], title: '물 묻어도 부담 없이', detail: '방수 등급은 어느 정도까지 되는지가 중요합니다.' },
  { keys: ['미끄럼', '논슬립', '고정'], title: '밀리지 않게 잡아주는 바닥', detail: '바닥 재질에 따라 흡착력을 확인하세요.' },
  { keys: ['세트', '묶음', '구성'], title: '한 번에 세트로', detail: '낱개로 사는 것보다 구성이 많아 나눠 쓰기 좋습니다.' },
  { keys: ['휴대', '미니', '소형'], title: '들고 다니기 좋은 크기', detail: '가방에 넣어 다닐 생각이라면 무게를 보세요.' },
  { keys: ['국내', 'KC', '인증'], title: '인증 확인된 제품', detail: '인증 번호는 상세페이지에서 한 번 더 확인하세요.' },
  { keys: ['쿠션', '메모리폼', '푹신'], title: '푹신한 쿠션감', detail: '푹신함은 개인차가 크니 두께를 확인하세요.' },
  { keys: ['친환경', '무형광', '무독'], title: '소재를 먼저 보는 제품', detail: '피부에 닿는 제품이라 소재 표기를 확인하세요.' },
];

const CAUTION_WORDS = ['최고', '최상', '1위', '완벽', '100%', '무조건', '국민', '유일'];

function keywords(product: ShortsProduct): string[] {
  const joined = `${product.name} ${product.features.join(' ')}`;
  return BENEFIT_HINTS.filter(hint => hint.keys.some(key => joined.includes(key))).map(hint => hint.keys[0]!);
}

/** 상품분석: features → benefits a viewer can act on, plus a caution list. */
export function analyzeProduct(product: ShortsProduct): ShortsAnalysis {
  const hintFor = (feature: string) => BENEFIT_HINTS.find(hint => hint.keys.some(key => feature.includes(key)));
  const benefits: ShortsBenefit[] = [];
  for (const feature of product.features) {
    if (benefits.length >= 3) break;
    const hint = hintFor(feature);
    // The detail is what is SAID; the title is what is SHOWN on the frame. The
    // detail stays close to the feature row because a spoken ad has no room for
    // a second explanatory sentence in a 15–30 second window.
    benefits.push(hint
      ? { title: hint.title, detail: trimSentence(feature, 44) }
      : { title: feature.length > 18 ? `${feature.slice(0, 17)}…` : feature, detail: trimSentence(feature, 44) });
  }
  const hooks = [
    `${product.name} 찾고 있었다면, 30초만 봐주세요.`,
    `${product.name}, 이 구성이면 고민 줄어듭니다.`,
    `살까 말까 고민되는 ${product.name}, 정리해 봤습니다.`,
  ];
  const buyingPoints: string[] = [];
  if (product.price) {
    buyingPoints.push(`가격 ${PRICE_LABEL(product.price)}${product.originalPrice && product.originalPrice > product.price ? ` (정가 ${PRICE_LABEL(product.originalPrice)})` : ''}`);
  }
  if (keywords(product).length) buyingPoints.push(`확인 포인트: ${product.features.slice(0, 2).join(', ')}`);
  buyingPoints.push('배송비·옵션은 결제 화면에서 최종 확인');
  const cautions: string[] = [];
  const joined = `${product.name} ${product.features.join(' ')} ${product.notes ?? ''}`;
  const found = CAUTION_WORDS.filter(word => joined.includes(word));
  if (found.length) cautions.push(`과대 표현 주의: ${found.join(', ')} — 상세페이지 근거 없이는 쓰지 않습니다.`);
  if (!product.imageUrls.length) cautions.push('상품 이미지가 없어 생성 카드로 만듭니다. 실제 제품 사진을 넣으면 전환이 좋아집니다.');
  return { benefits, hooks, buyingPoints, cautions };
}

// ─── Script (광고기획) ────────────────────────────────────────────────────

export type ShortsLineRole = 'hook' | 'benefit' | 'price' | 'cta' | 'disclosure';

export interface ShortsLine {
  role: ShortsLineRole;
  text: string;
  /** Seconds this line is planned to take (the worker re-measures it). */
  seconds: number;
  /**
   * The big words on the frame while this line is spoken ("6겹 흡수 구조").
   * Empty for the disclosure, which must not compete with anything.
   */
  headline?: string;
}

export interface ShortsScript {
  lines: ShortsLine[];
  disclosure: string;
  totalSeconds: number;
}

/** Korean narration runs about 5 syllables a second in the voices we use. */
const SYLLABLES_PER_SECOND = 5;
const LINE_PADDING = 0.45;

/** Cut at a word boundary so a spoken line never ends mid-word. */
function trimSentence(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,.。]$/, '')}…`;
}

export function estimateSpeechSeconds(text: string): number {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return LINE_PADDING;
  // A digit group is read out in syllables too ("19,900" → "만 구천구백").
  const digits = (clean.match(/\d/g) ?? []).length;
  const syllables = (clean.match(/[가-힣]/g) ?? []).length + (clean.match(/[A-Za-z]/g) ?? []).length * 1.2 + digits * 0.9;
  const pauses = (clean.match(/[,.!?·]/g) ?? []).length * 0.18;
  return Math.max(1.2, Number((syllables / SYLLABLES_PER_SECOND + LINE_PADDING + pauses).toFixed(2)));
}

/**
 * 광고기획: hook → up to two benefits → price → call to action, trimmed to the
 * 15–30 second window the brief asks for. The disclosure is a line of its own so
 * the caption step can pin it to the bottom of the frame.
 */
export function planScript(product: ShortsProduct, analysis: ShortsAnalysis = analyzeProduct(product)): ShortsScript {
  const lines: ShortsLine[] = [];
  const push = (role: ShortsLineRole, text: string, headline?: string) => {
    lines.push({ role, text, seconds: estimateSpeechSeconds(text), ...(headline ? { headline } : {}) });
  };
  push('hook', analysis.hooks[0] ?? `${product.name} 소개합니다.`, '30초 정리');
  for (const benefit of analysis.benefits.slice(0, 2)) push('benefit', benefit.detail, benefit.title);
  if (product.price) {
    push('price', product.originalPrice && product.originalPrice > product.price
      ? `정가 ${PRICE_LABEL(product.originalPrice)}인데, 지금 ${PRICE_LABEL(product.price)}입니다.`
      : `가격은 ${PRICE_LABEL(product.price)}입니다.`, PRICE_LABEL(product.price));
  }
  push('cta', '가격과 옵션은 아래 링크에서 확인하세요.', '아래 링크에서 확인');
  push('disclosure', SHORTS_DISCLOSURE);

  // Trim from the middle (the second benefit) when the read runs long, so the
  // hook, the price and the disclosure always survive.
  let total = lines.reduce((sum, line) => sum + line.seconds, 0);
  const dropLast = (role: ShortsLine['role']) => {
    const index = lines.map(line => line.role).lastIndexOf(role);
    if (index < 0) return false;
    total -= lines[index]!.seconds;
    lines.splice(index, 1);
    return true;
  };
  // Trim in the order that costs the viewer least: say less about each benefit
  // first, then drop the second benefit, then the price line (it is also in the
  // caption copy). The hook and the disclosure always survive — the notice is
  // not optional, and a short without a hook is not an ad.
  const shortenToTitle = () => {
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line.role !== 'benefit') continue;
      const benefit = analysis.benefits.find(item => item.detail === line.text);
      if (!benefit || benefit.title === line.text) continue;
      const seconds = estimateSpeechSeconds(benefit.title);
      total -= line.seconds - seconds;
      lines[index] = { role: 'benefit', text: benefit.title, seconds, headline: line.headline };
      return true;
    }
    return false;
  };
  while (total > SHORTS_SPEC.maxSeconds && shortenToTitle()) { /* shorter benefit */ }
  while (total > SHORTS_SPEC.maxSeconds && lines.filter(line => line.role === 'benefit').length > 1) dropLast('benefit');
  while (total > SHORTS_SPEC.maxSeconds && dropLast('price')) { /* price also in the caption */ }
  return {
    lines,
    disclosure: SHORTS_DISCLOSURE,
    totalSeconds: Number(lines.reduce((sum, line) => sum + line.seconds, 0).toFixed(2)),
  };
}

// ─── Captions & SNS copy ──────────────────────────────────────────────────

export interface ShortsCaption {
  text: string;
  start: number;
  end: number;
}

/** Split a spoken line into subtitle-sized chunks, weighted by length. */
export function splitCaption(text: string, maxChars = 22): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) { current = word; continue; }
    if ((current + ' ' + word).length <= maxChars) current += ' ' + word;
    else { chunks.push(current); current = word; }
  }
  if (current) chunks.push(current);
  // A chunk that ends on a connective ("…찾고", "…있는데") reads as a cut
  // sentence when it fades out: hand that word to the next chunk instead.
  for (let index = 0; index < chunks.length - 1; index += 1) {
    const words = chunks[index]!.split(' ');
    if (words.length < 2) continue;
    const tail = words[words.length - 1]!;
    if (!/(고|서|며|면|나|지만|는데)$/.test(tail)) continue;
    words.pop();
    chunks[index] = words.join(' ');
    chunks[index + 1] = `${tail} ${chunks[index + 1]!}`;
  }
  // A single very long word still has to fit on the frame.
  return chunks.flatMap(chunk => chunk.length <= maxChars * 2
    ? [chunk]
    : Array.from({ length: Math.ceil(chunk.length / maxChars) }, (_, index) => chunk.slice(index * maxChars, (index + 1) * maxChars)));
}

/** Caption timing for a set of lines that each start at a known second. */
export function buildCaptions(lines: ShortsLine[], startAt: number[] = []): ShortsCaption[] {
  const captions: ShortsCaption[] = [];
  lines.forEach((line, index) => {
    const start = startAt[index] ?? lines.slice(0, index).reduce((sum, item) => sum + item.seconds, 0);
    const chunks = splitCaption(line.text);
    const totalChars = chunks.reduce((sum, chunk) => sum + chunk.length, 0) || 1;
    let cursor = start;
    for (const chunk of chunks) {
      const length = (line.seconds * chunk.length) / totalChars;
      captions.push({ text: chunk, start: Number(cursor.toFixed(2)), end: Number((cursor + length).toFixed(2)) });
      cursor += length;
    }
  });
  return captions;
}

export function shortsHashtags(product: ShortsProduct): string[] {
  const words = product.name.split(/[\s/[\](),]+/).map(word => word.replace(/[^\w가-힣]/g, '')).filter(word => word.length >= 2);
  const base = ['쿠팡추천', '가성비템', '쇼핑쇼츠'];
  const tags = [...base, ...words.slice(0, 3)];
  const seen = new Set<string>();
  return tags.filter(tag => (seen.has(tag) ? false : (seen.add(tag), true))).slice(0, 8).map(tag => `#${tag}`);
}

export interface ShortsSnsCopy {
  title: string;
  description: string;
  hashtags: string[];
}

export function buildSnsCopy(job: Pick<ShortsJob, 'product' | 'affiliateLink'>): ShortsSnsCopy {
  const hashtags = shortsHashtags(job.product);
  const price = job.product.price ? ` ${PRICE_LABEL(job.product.price)}` : '';
  const title = `${job.product.name}${price} · 30초 정리`.slice(0, 90);
  const description = [
    `${job.product.name} 핵심만 30초로 정리했습니다.`,
    price ? `가격: ${price.trim()}` : '',
    job.affiliateLink ? `상품 링크: ${job.affiliateLink}` : '상품 링크: (쿠팡파트너스 링크를 붙여 주세요)',
    '',
    SHORTS_DISCLOSURE,
    hashtags.join(' '),
  ].filter(row => row !== undefined && row !== '').join('\n');
  return { title, description, hashtags };
}

// ─── QA (품질관리) ────────────────────────────────────────────────────────

export type ShortsQaStatus = 'pass' | 'warn' | 'fail';

export interface ShortsQaCheck {
  id: string;
  label: string;
  status: ShortsQaStatus;
  detail: string;
}

const EXPERIENCE_WORDS = ['써봤', '써보니', '사용해봤', '사용해보니', '먹어봤', '입어봤', '직접 써'];
const RISK_WORDS = [...CAUTION_WORDS, '효과 보장', '부작용 없음', '최저가 보장'];

/**
 * 품질관리: the rules the brief names — rights, no invented experience, no
 * absolute claims, readable captions, the disclosure, and (once a file exists)
 * the 1080×1920 / audio / length spec. A `fail` blocks approval; a `warn` is
 * something the boss may accept knowingly.
 */
export function runShortsQa(job: Pick<ShortsJob, 'product' | 'script' | 'video' | 'affiliateLink' | 'qa'>): ShortsQaCheck[] {
  const checks: ShortsQaCheck[] = [];
  const { product, script } = job;
  const spoken = script.lines.map(line => line.text).join(' ');

  checks.push(script.lines.some(line => line.text.includes('쿠팡파트너스'))
    ? { id: 'disclosure', label: '경제적 이해관계 문구', status: 'pass', detail: '대본과 캡션에 자동 삽입되어 있습니다.' }
    : { id: 'disclosure', label: '경제적 이해관계 문구', status: 'fail', detail: '쿠팡파트너스 문구가 대본에 없습니다.' });

  const experience = EXPERIENCE_WORDS.filter(word => spoken.includes(word));
  checks.push(experience.length === 0
    ? { id: 'experience', label: '허위 체험 후기 금지', status: 'pass', detail: '체험을 주장하는 표현이 없습니다.' }
    : { id: 'experience', label: '허위 체험 후기 금지', status: 'fail', detail: `직접 써 본 것처럼 읽히는 표현: ${experience.join(', ')}` });

  const risk = RISK_WORDS.filter(word => spoken.includes(word) || product.name.includes(word));
  checks.push(risk.length === 0
    ? { id: 'claims', label: '과대 광고 표현', status: 'pass', detail: '최상급·보장 표현이 없습니다.' }
    : { id: 'claims', label: '과대 광고 표현', status: 'warn', detail: `근거가 필요한 표현: ${risk.join(', ')} — 상세페이지 근거를 확인하세요.` });

  // A caption chunk is drawn as up to two rows of ~13 characters; three rows
  // would cover the product. Warn at that point, not at the first wrap.
  const longLines = script.lines.filter(line => splitCaption(line.text).some(chunk => chunk.length > 26));
  checks.push(longLines.length === 0
    ? { id: 'captions', label: '자막 길이', status: 'pass', detail: '모든 자막이 두 줄 안에 들어갑니다.' }
    : { id: 'captions', label: '자막 길이', status: 'warn', detail: `너무 긴 문장 ${longLines.length}개 — 세 줄 이상으로 나뉩니다.` });

  const seconds = job.video?.durationSec ?? script.totalSeconds;
  checks.push(seconds >= SHORTS_SPEC.minSeconds && seconds <= SHORTS_SPEC.maxSeconds
    ? { id: 'length', label: '영상 길이', status: 'pass', detail: `${seconds.toFixed(1)}초 (목표 15~30초)` }
    : { id: 'length', label: '영상 길이', status: 'warn', detail: `${seconds.toFixed(1)}초 — 15~30초를 벗어났습니다.` });

  checks.push(product.imageUrls.length > 0
    ? { id: 'rights', label: '이미지 사용 권한', status: 'warn', detail: '직접 촬영했거나 사용 허락을 받은 이미지만 쓰세요. 판매자 이미지를 쓰면 출처를 밝히세요.' }
    : { id: 'rights', label: '이미지 사용 권한', status: 'pass', detail: '외부 이미지를 쓰지 않고 생성 카드로 만들었습니다.' });

  checks.push(job.affiliateLink
    ? { id: 'link', label: '제휴 링크', status: 'pass', detail: job.affiliateLink }
    : { id: 'link', label: '제휴 링크', status: 'warn', detail: '쿠팡파트너스 링크를 붙이면 수익이 기록됩니다.' });

  if (job.video) {
    const spec = `${job.video.width}×${job.video.height}, ${job.video.durationSec.toFixed(1)}초, 오디오 ${job.video.hasAudio ? '있음' : '없음'}`;
    const ok = job.video.width === SHORTS_SPEC.width && job.video.height === SHORTS_SPEC.height && job.video.hasAudio
      && job.video.durationSec >= SHORTS_SPEC.minSeconds - 2 && job.video.durationSec <= SHORTS_SPEC.maxSeconds + 5;
    checks.push(ok
      ? { id: 'spec', label: 'MP4 규격', status: 'pass', detail: spec }
      : { id: 'spec', label: 'MP4 규격', status: 'fail', detail: `규격을 확인하세요: ${spec}` });
  }
  return checks;
}

export function qaVerdict(checks: ShortsQaCheck[]): ShortsQaStatus {
  if (checks.some(check => check.status === 'fail')) return 'fail';
  if (checks.some(check => check.status === 'warn')) return 'warn';
  return 'pass';
}

// ─── Job ──────────────────────────────────────────────────────────────────

export type ShortsJobStatus = 'queued' | 'rendering' | 'ready' | 'approved' | 'published' | 'failed';
export type ShortsRoleState = 'waiting' | 'running' | 'done' | 'skipped' | 'error';

export interface ShortsRoleTask {
  state: ShortsRoleState;
  /** Agent id from the office roster doing this role. */
  agentId?: string;
  note?: string;
  at?: number;
}

export interface ShortsVideoFile {
  key: string;
  name: string;
  mime: string;
  size: number;
  width: number;
  height: number;
  durationSec: number;
  hasAudio: boolean;
  uploadedAt: number;
  posterKey?: string;
}

export interface ShortsStats {
  views: number;
  clicks: number;
  orders: number;
  revenue: number;
  updatedAt?: number;
}

export interface ShortsJob {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: ShortsJobStatus;
  /** How many times a worker has taken this job (a stalled render is retried). */
  renderAttempts?: number;
  product: ShortsProduct;
  script: ShortsScript;
  affiliateLink?: string;
  captions?: ShortsCaption[];
  sns: ShortsSnsCopy;
  qa: { checks: ShortsQaCheck[]; verdict: ShortsQaStatus; checkedAt?: number };
  roles: Record<ShortsRoleId, ShortsRoleTask>;
  video?: ShortsVideoFile;
  stats: ShortsStats;
  /** Set while a worker holds the job. */
  worker?: { name: string; claimedAt: number; heartbeatAt: number };
  error?: string;
  approvedAt?: number;
  publishedAt?: number;
  notes?: string;
}

/** Role → office agent id. Empty means "match by name" (see shortsRolePlan). */
export type ShortsTeam = Partial<Record<ShortsRoleId, string>>;

export interface ShortsSummary {
  id: string;
  createdAt: number;
  status: ShortsJobStatus;
  name: string;
  price?: number;
  progress: number;
  durationSec?: number;
  verdict: ShortsQaStatus;
  stats: ShortsStats;
  thumbnailUrl: string | null;
}

const ROLE_ORDER: ShortsRoleId[] = ['analysis', 'planning', 'video', 'qa', 'sns', 'performance'];

/** 0–100. Roles are equal slices; the video role also reports its frames. */
export function shortsProgress(job: Pick<ShortsJob, 'roles' | 'status'>): number {
  if (job.status === 'ready' || job.status === 'approved' || job.status === 'published') return 100;
  const done = ROLE_ORDER.filter(role => {
    const state = job.roles[role]?.state;
    return state === 'done' || state === 'skipped';
  }).length;
  const running = ROLE_ORDER.some(role => job.roles[role]?.state === 'running');
  const base = (done / ROLE_ORDER.length) * 100;
  return Math.max(0, Math.min(99, Math.round(base + (running ? 4 : 0))));
}

/**
 * The role plan: which office staff member wears which badge. Existing agents
 * are matched by name so nothing new is created; the mapping the boss saved in
 * the studio wins, and anything unmapped falls back to the roster order.
 */
export function shortsRolePlan(
  agents: Array<{ id: string; name: string }>,
  saved: Partial<Record<ShortsRoleId, string>> = {},
): Record<ShortsRoleId, string | undefined> {
  const byName = new Map(agents.map(agent => [agent.name.toLowerCase(), agent.id]));
  const preferred: Record<ShortsRoleId, string[]> = {
    analysis: ['gemini', 'chatgpt', 'claude'],
    planning: ['chatgpt', 'claude', 'gemini'],
    video: ['codex', 'mango', '망고'],
    qa: ['claude', 'chatgpt', 'gemini'],
    sns: ['aside', 'chatgpt', 'mango'],
    performance: ['mango', '망고', 'gemini'],
  };
  const plan = {} as Record<ShortsRoleId, string | undefined>;
  const used = new Set<string>();
  for (const role of SHORTS_ROLES) {
    const savedId = saved[role.id];
    if (savedId && agents.some(agent => agent.id === savedId)) { plan[role.id] = savedId; used.add(savedId); continue; }
    const match = preferred[role.id].map(name => byName.get(name)).find(id => id && !used.has(id));
    plan[role.id] = match ?? agents.find(agent => !used.has(agent.id))?.id;
    if (plan[role.id]) used.add(plan[role.id]!);
  }
  return plan;
}

/** A fresh job: analysis and planning are already done by the time it exists. */
export function createShortsJob(input: {
  id: string;
  product: ShortsProduct;
  now?: number;
  affiliateLink?: string;
  roles?: Partial<Record<ShortsRoleId, string | undefined>>;
}): ShortsJob {
  const now = input.now ?? Date.now();
  const analysis = analyzeProduct(input.product);
  const script = planScript(input.product, analysis);
  const roles = {} as Record<ShortsRoleId, ShortsRoleTask>;
  // Three of the six roles are finished the moment the job exists: the analysis,
  // the script and the SNS copy are all produced by the same pass. The video,
  // the QA of the rendered file and the performance numbers still wait.
  const notes: Partial<Record<ShortsRoleId, string>> = {
    analysis: `${analysis.benefits.length}개 판매 포인트 정리`,
    planning: `${script.lines.length}줄 대본 · ${script.totalSeconds}초`,
    sns: '제목·설명·해시태그 준비',
  };
  for (const role of SHORTS_ROLES) {
    const agentId = input.roles?.[role.id];
    const note = notes[role.id];
    roles[role.id] = {
      state: note ? 'done' : 'waiting',
      ...(agentId ? { agentId } : {}),
      ...(note ? { at: now, note } : {}),
    };
  }
  const job: ShortsJob = {
    id: input.id,
    createdAt: now,
    updatedAt: now,
    status: 'queued',
    product: input.product,
    script,
    ...(input.affiliateLink ? { affiliateLink: input.affiliateLink } : {}),
    captions: buildCaptions(script.lines),
    sns: buildSnsCopy({ product: input.product, affiliateLink: input.affiliateLink }),
    qa: { checks: [], verdict: 'pass' },
    roles,
    stats: { views: 0, clicks: 0, orders: 0, revenue: 0 },
  };
  const checks = runShortsQa(job);
  return { ...job, qa: { checks, verdict: qaVerdict(checks), checkedAt: now } };
}

/** Click-through, conversion and revenue per thousand views. */
export function shortsMetrics(stats: ShortsStats): { ctr: number; conversion: number; rpm: number } {
  const ctr = stats.views > 0 ? (stats.clicks / stats.views) * 100 : 0;
  const conversion = stats.clicks > 0 ? (stats.orders / stats.clicks) * 100 : 0;
  const rpm = stats.views > 0 ? (stats.revenue / stats.views) * 1000 : 0;
  return {
    ctr: Number(ctr.toFixed(2)),
    conversion: Number(conversion.toFixed(2)),
    rpm: Math.round(rpm),
  };
}
