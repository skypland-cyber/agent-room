// 경쟁사 불만 리뷰 분석기 — the complaint side of a competitor's listing.
//
// A listing that already sells tells us what buyers accept; its 1–3 star reviews
// tell us what they hate, and that second list is what a detail page can answer
// before the sale instead of after it. The tool therefore does two things and
// nothing else:
//
//   1. reads pasted text (a column copy from Excel, or a .csv upload) and counts
//      why people complained;
//   2. prints, per complaint type, the one paragraph to put at the top of our
//      page and the checks that keep the same complaint from coming back to us.
//
// The classification is keyword matching on purpose. It runs in the browser with
// no model, no key and no network, the matched words are shown next to each bar
// so a wrong call is visible instead of silent, and a review that matches nothing
// lands in 'other' rather than being guessed into a bucket.
//
// One review can name two problems ("사이즈도 작고 마감도 별로"), so a review is
// counted in every bucket it matches and the ratios are shares of the review
// count — they can add up to more than 100%, which the UI says out loud.

export type ComplaintType = 'size' | 'finish' | 'missing' | 'manual' | 'shipping' | 'price' | 'other';

export const COMPLAINT_ORDER: ComplaintType[] = ['size', 'finish', 'missing', 'manual', 'shipping', 'price', 'other'];

/** Words that put a review in a bucket. Kept lowercase; the text is lowercased before matching. */
const PATTERNS: Record<Exclude<ComplaintType, 'other'>, string[]> = {
  size: [
    '사이즈', '싸이즈', '크기', '규격', '치수', '길이', '폭이', '높이', '두께', '작아', '작음', '작습', '너무 작',
    '커서', '큼', '커요', '안 맞', '안맞', '맞지 않', '헐렁', '타이트', '끼는', '인치', 'mm', 'cm',
  ],
  finish: [
    '마감', '품질', '재질', '내구', '튼튼', '약해', '부실', '깨', '갈라', '녹', '얼룩', '냄새', '냄세',
    '두껍', '얇', '불량', '하자', '찍힘', '기스', '스크래치', '보풀', '변색', '조잡',
  ],
  missing: [
    '누락', '빠져', '빠짐', '빠졌', '없어서', '없음', '안 와', '안옴', '구성', '부속', '리필', '세트',
    '수량', '덜 와', '하나만', '한 개만', '몇 개',
  ],
  manual: [
    '설명서', '매뉴얼', '사용법', '조립', '어려', '방법', '안내', '그림', '한글', '영어', '표시가 없',
    '어떻게 쓰', '설명이 없',
  ],
  shipping: [
    '배송', '포장', '파손', '찌그러', '눌려', '박스', '늦', '지연', '며칠', '택배', '찢', '깨져 와', '흠집',
    '파손되', '터져',
  ],
  price: ['가격', '비싸', '가성비', '아깝', '값', '저렴', '할인', '돈이 아깝', '가격대'],
};

export interface ReviewLine {
  /** 1-based line number in the pasted text, so a bad row can be found again. */
  line: number;
  rating: number | null;
  text: string;
}

export interface ComplaintBucket {
  type: ComplaintType;
  count: number;
  /** Share of all reviews, 0–100. Multi-label, so the sum can exceed 100. */
  ratio: number;
  /** Which words matched, most frequent first — the evidence for the count. */
  hits: string[];
  /** Sample review lines for this bucket, so the seller can read the real voice. */
  examples: string[];
}

export interface ReviewInsight {
  total: number;
  /** Reviews that carried a rating at all. */
  rated: number;
  /** Reviews rated 1–3 (the ones the tool is about). 0 when no rating column exists. */
  lowRated: number;
  buckets: ComplaintBucket[];
  /** Reviews that matched no pattern — kept visible instead of hidden. */
  other: number;
  /** Top bucket, undefined when nothing was parsed. */
  top?: ComplaintBucket;
}

const RATING_COLUMNS = ['별점', '평점', '점수', 'rating', 'star', 'score'];

function cleanField(value: string): string {
  return value.replace(/^"+|"+$/g, '').replace(/""/g, '"').trim();
}

/** Split one CSV line, honouring double quotes. Tabs win when present. */
function splitLine(line: string): string[] {
  if (line.includes('\t')) return line.split('\t').map(cleanField);
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') { current += '"'; index += 1; }
      else quoted = !quoted;
      continue;
    }
    if (char === ',' && !quoted) { fields.push(cleanField(current)); current = ''; continue; }
    current += char;
  }
  fields.push(cleanField(current));
  return fields;
}

function looksLikeHeader(fields: string[]): boolean {
  const joined = fields.join(' ').toLowerCase();
  const hasRatingWord = RATING_COLUMNS.some(word => joined.includes(word));
  const hasTextWord = ['내용', '리뷰', 'text', 'comment', 'review', '구매평'].some(word => joined.includes(word));
  return hasRatingWord || (hasTextWord && fields.every(field => field.length < 20));
}

/** A 1–5 rating, from "3", "3점", "★3", "3.0". Anything else is null. */
function readRating(value: string): number | null {
  const match = value.replace(/\s/g, '').match(/^[★☆]*(\d(?:\.\d)?)[점성개]?$/u);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= 5 ? parsed : null;
}

/**
 * Read pasted reviews. Accepts three shapes, which is what a seller actually has:
 *   • one review per line (the default),
 *   • CSV/TSV rows with a rating column and a text column,
 *   • Excel column paste (one cell per line, no quotes).
 */
export function parseReviews(raw: string): ReviewLine[] {
  const lines = raw.split(/\r?\n/);
  const rows: ReviewLine[] = [];
  let headerSeen = false;

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const fields = splitLine(trimmed);
    if (!headerSeen && looksLikeHeader(fields)) { headerSeen = true; return; }

    const single = fields[0] ?? '';
    if (fields.length === 1) {
      rows.push({ line: index + 1, rating: readRating(single), text: single });
      return;
    }

    let rating: number | null = null;
    const words: string[] = [];
    for (const field of fields) {
      const parsed = field ? readRating(field) : null;
      if (parsed !== null && rating === null) { rating = parsed; continue; }
      if (field) words.push(field);
    }
    // The longest remaining field is the review body; short cells are dates,
    // writer names, option names.
    const body = words.sort((a, b) => b.length - a.length)[0] ?? '';
    if (body) rows.push({ line: index + 1, rating, text: body });
  });

  return rows;
}

function matchType(text: string, type: Exclude<ComplaintType, 'other'>): string[] {
  const lower = text.toLowerCase();
  return PATTERNS[type].filter(word => lower.includes(word.toLowerCase()));
}

/** Analyse pasted reviews into complaint buckets, ordered by frequency. */
export function analyzeReviews(raw: string): ReviewInsight {
  const reviews = parseReviews(raw);
  const counts = new Map<ComplaintType, { count: number; hits: Map<string, number>; examples: string[] }>();
  for (const type of COMPLAINT_ORDER) counts.set(type, { count: 0, hits: new Map(), examples: [] });

  let other = 0;
  for (const review of reviews) {
    const matched: ComplaintType[] = [];
    for (const type of COMPLAINT_ORDER) {
      if (type === 'other') continue;
      const hits = matchType(review.text, type);
      if (hits.length === 0) continue;
      matched.push(type);
      const entry = counts.get(type)!;
      entry.count += 1;
      entry.examples.push(review.text);
      for (const hit of hits) entry.hits.set(hit, (entry.hits.get(hit) ?? 0) + 1);
    }
    if (matched.length === 0) other += 1;
  }

  const otherEntry = counts.get('other')!;
  otherEntry.count = other;

  const total = reviews.length;
  const buckets: ComplaintBucket[] = COMPLAINT_ORDER
    .map(type => {
      const entry = counts.get(type)!;
      return {
        type,
        count: entry.count,
        ratio: total > 0 ? (entry.count / total) * 100 : 0,
        hits: [...entry.hits.entries()].sort((a, b) => b[1] - a[1]).map(([word]) => word).slice(0, 6),
        examples: entry.examples.slice(0, 3),
      };
    })
    // 'other' always sits last: it is a measurement of the classifier, not a
    // complaint the seller can act on.
    .sort((a, b) => (a.type === 'other' ? 1 : b.type === 'other' ? -1 : b.count - a.count));

  return {
    total,
    rated: reviews.filter(review => review.rating !== null).length,
    lowRated: reviews.filter(review => review.rating !== null && review.rating <= 3).length,
    buckets,
    other,
    top: buckets.find(bucket => bucket.type !== 'other' && bucket.count > 0),
  };
}

export interface Playbook {
  /** 상세페이지 상단/공지 박스에 그대로 붙이는 문구. */
  solution: string;
  /** 발주·포장·게시 전에 확인할 것. */
  checklist: string[];
}

const PRODUCT_FALLBACK = '이 상품';

/**
 * The answer to each complaint type.
 *
 * Wording rule: no number that we have not measured. A generated line says what
 * the page will promise (실측 표기, 교환 기준, 채팅 접수) and leaves the actual
 * measurement to the seller, because a pasted "오차 ±0.5cm" that turns out to be
 * false is a dispute, not copy.
 */
export const PLAYBOOK: Record<ComplaintType, Playbook> = {
  size: {
    solution:
      '[사이즈 먼저 확인하세요] {product}의 상세 표에 적힌 가로×세로×높이를 지금 쓰시는 제품과 비교해 주세요. 표기와 실측 차이가 1cm를 넘으면 교환·환불해 드립니다.',
    checklist: [
      '상세페이지 첫 화면에 실측 사이즈 표(가로×세로×높이) 넣기',
      '손·현장 장비와 나란히 찍은 비교 사진 1장',
      '옵션(규격)별 사이즈 차이를 한 표로 분리',
      '“1cm 이상 차이 시 교환” 문구를 고시정보·Q&A에 함께 넣기',
    ],
  },
  finish: {
    solution:
      '[출고 전 검수] {product}는 발송 전에 마감·도장·봉제를 한 번 더 확인하고, 사용 전 발견된 하자는 사진 1장으로 접수해 주시면 교환해 드립니다.',
    checklist: [
      '검수 항목(도장·용접·봉제·도색) 체크리스트 만들기',
      '검수 사진을 출고 건별로 1장씩 보관',
      '전수 검수인지 샘플 검수인지 페이지에 밝히기',
      '불량 접수 창구(채팅)를 페이지 상단에 고정',
    ],
  },
  missing: {
    solution:
      '[구성품 대조] {product}를 받으신 뒤 상세페이지 구성표와 한 번만 대조해 주세요. 빠진 부속이 있으면 사진 없이 채팅 한 줄로 바로 재발송해 드립니다.',
    checklist: [
      '포장 전 구성품 체크 후 체크리스트 동봉',
      '구성표를 이미지 1장으로 만들어 상단에 배치',
      '세트 상품은 옵션별 구성 수량을 따로 표기',
      '누락=즉시 재발송, 파손=사진 접수로 기준 나누기',
    ],
  },
  manual: {
    solution:
      '[사용법 30초] {product}의 조립·사용 순서를 그림 3단계로 정리했습니다. 그래도 헷갈리면 채팅 주세요 — 사진으로 바로 안내해 드립니다.',
    checklist: [
      '3단계 그림 또는 30초짜리 짧은 영상',
      '한글 설명서 PDF 링크(다운로드) 넣기',
      '자주 묻는 질문 5개를 페이지 하단에 정리',
      '조립 난이도·소요 시간을 미리 표기',
    ],
  },
  shipping: {
    solution:
      '[파손 걱정 없이] {product}는 모서리와 충격 구간을 보강해 포장합니다. 배송 중 파손·누유는 사진 1장으로 접수해 주시면 다음 영업일에 재발송합니다.',
    checklist: [
      '포장재(에어캡 두께·박스 규격)를 표준으로 정하기',
      '파손이 잦은 모서리·손잡이 보강',
      '출고 마감 시간과 택배사를 페이지에 표기',
      '파손 접수 → 재발송까지 1영업일 기준 세우기',
    ],
  },
  price: {
    solution:
      '[가격 비교 기준] 같은 구성·같은 중량으로 비교해 주세요. {product}는 구성품 전체와 검수·포장까지 포함한 가격입니다.',
    checklist: [
      '단가 대신 “구성·중량당 가격”으로 표기',
      '2개·5개 묶음 옵션으로 객단가 올리기',
      '무료배송 기준을 명확히 쓰기',
      '가격을 못 내리면 구성 축소 옵션을 먼저 검토',
    ],
  },
  other: {
    solution:
      '[불편 접수] {product}에 어떤 불편이 있든 채팅 한 줄이면 접수됩니다. 확인 후 교환·환불·부분 환불 중 원하시는 방법으로 처리해 드립니다.',
    checklist: [
      '접수 채널을 채팅 하나로 통일',
      '24시간 안에 1차 답변하는 기준 정하기',
      '유형별 처리 기준(교환/부분환불/전액환불) 표로 정리',
      '같은 불편이 반복되면 발주처에 기록 남기기',
    ],
  },
};

/**
 * Korean particles follow the last sound of the word before them, so a generated
 * line must not read "6롤는" or "가위를" wrongly. Only the two particles the
 * templates use are handled, and a non-Korean ending (a number, a Latin word) is
 * left with the common form.
 */
function withParticle(name: string, particle: '는' | '를'): string {
  const last = name.trim().slice(-1);
  const code = last.charCodeAt(0);
  const isHangul = code >= 0xac00 && code <= 0xd7a3;
  const hasBatchim = isHangul && (code - 0xac00) % 28 !== 0;
  if (particle === '는') return name + (hasBatchim ? '은' : '는');
  return name + (hasBatchim ? '을' : '를');
}

/** Fill the playbook with the product name, so the copy can be pasted as-is. */
export function playbookFor(type: ComplaintType, productName?: string): Playbook {
  const name = productName?.trim() || PRODUCT_FALLBACK;
  const base = PLAYBOOK[type];
  const solution = base.solution
    .replace(/\{product\}는/g, withParticle(name, '는'))
    .replace(/\{product\}를/g, withParticle(name, '를'))
    .replaceAll('{product}', name);
  return { solution, checklist: base.checklist };
}

/** The whole analysis as one block of text — what the copy button copies. */
export function insightToText(insight: ReviewInsight, productName?: string): string {
  if (insight.total === 0) return '';
  const header = [
    `[경쟁사 불만 리뷰 분석] ${productName?.trim() || '상품'}`,
    `리뷰 ${insight.total}건${insight.lowRated > 0 ? ` · 1~3점 ${insight.lowRated}건` : ''}`,
  ].join('\n');

  const buckets = insight.buckets
    .filter(bucket => bucket.count > 0 && bucket.type !== 'other')
    .map(bucket => {
      const playbook = playbookFor(bucket.type, productName);
      const example = bucket.examples[0] ? `\n  실제 리뷰: "${bucket.examples[0]}"` : '';
      return [
        `■ ${labelOf(bucket.type)} ${bucket.count}건 (${bucket.ratio.toFixed(0)}%)${example}`,
        `  해결 문구: ${playbook.solution}`,
        `  대응 체크: ${playbook.checklist.join(' / ')}`,
      ].join('\n');
    });

  return [header, ...buckets].join('\n\n');
}

/** Korean label for each type. The UI translates separately; generated copy is Korean. */
export function labelOf(type: ComplaintType): string {
  switch (type) {
    case 'size': return '사이즈·규격 오차';
    case 'finish': return '마감·품질';
    case 'missing': return '구성품 누락';
    case 'manual': return '설명서 부족';
    case 'shipping': return '배송·포장 파손';
    case 'price': return '가격·가성비';
    default: return '분류 불가';
  }
}

/**
 * Sample reviews for the “가상 샘플 불러오기” button.
 *
 * Written to look like a mid-priced field-supply listing: mixed lengths, one
 * review naming two problems, one 5-star that is not a complaint at all, and a
 * plain CSV header so pasting it back through the parser is exercised too.
 * Every line is invented; nothing here is a real buyer's words.
 */
export const SAMPLE_REVIEWS = [
  '별점,리뷰내용',
  '2,"생각보다 사이즈가 작아요. 설명에 있는 치수랑 2cm 정도 차이나는 것 같습니다"',
  '1,"마감이 엉성하고 도색이 군데군데 벗겨져 왔어요"',
  '3,"구성품 중에 리필이 하나 빠져 있었습니다. 연락하니 바로 보내주긴 했어요"',
  '2,"설명서가 영어라서 조립을 어떻게 하는지 모르겠어요"',
  '1,"박스가 찌그러져서 도착했고 본체에 흠집이 났습니다"',
  '3,"가격은 괜찮은데 마감이 조금 아쉬워요. 사이즈도 생각보다 작습니다"',
  '2,"사용법 그림이 없어서 유튜브 찾아봤어요"',
  '1,"배송이 일주일 넘게 걸렸고 연락도 없었어요"',
  '3,"세트라고 해서 샀는데 구성이 설명이랑 달라요"',
  '2,"재질이 얇아서 금방 찢어질 것 같습니다"',
  '5,"빠르게 잘 쓰고 있습니다"',
  '1,"같은 값이면 다른 데서 사는 게 나을 것 같아요. 가성비가 별로"',
  '2,"두께가 표기보다 얇아요"',
  '3,"포장은 꼼꼼했는데 설명서가 없어서 당황했습니다"',
  '1,"한 개만 왔어요. 2개 세트인 줄 알았는데"',
  '2,"녹이 살짝 올라와 있었습니다"',
  '3,"가격대비 무난한데 마감은 기대하지 마세요"',
].join('\n');
