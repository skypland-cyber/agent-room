// 검색키워드 분석 — 메인 키워드 하나에서 세부 조합·상품명·위험어·경쟁강도를 뽑는다.
//
// 구매대행에서 키워드는 \"무엇을 팔까\"보다 먼저 정해지는 경우가 많다: 상품은
// 이미 정했고, 그 상품을 어떤 말로 찾는 사람에게 보여줄지가 남는다. 이 모듈은
// 그 판단을 네 조각으로 나눈다.
//
//   1. 조합 — 메인 키워드 × 타겟 × 수식어. 검색 의도가 분명한 것만 만든다.
//   2. 상품명 — 스마트스토어 50자(공백 포함) 안에서 검색어를 앞에 두는 세 가지 안.
//   3. 금지어 — 타사 브랜드·가품·KC인증·의료·과장 표현을 글자 그대로 찾는다.
//   4. 경쟁강도 — 상품수 ÷ 월간 검색량. 네이버 API 키가 없어도 손으로 넣으면 계산된다.
//
// 3번은 \"왜 위험한지\"를 함께 돌려준다. 경고만 띄우고 이유를 말하지 않으면
// 대표는 배지를 끄는 법을 배울 뿐이다.
//
// 4번의 API 연동은 \"준비된 구조\"까지만이다. 데이터랩/검색광고 키가 환경변수에
// 있으면 상태가 api로 바뀌고, 없으면 수동 입력·가상 샘플로 같은 계산을 한다.
// 유료 호출은 하지 않는다 — 키가 없다고 화면이 비면 안 되고, 있다고 해서
// 이 PR이 모르는 사이에 과금되면 더 안 된다.

export const KEYWORD_MAIN_MAX = 40;
export const KEYWORD_TARGET_MAX = 20;
export const KEYWORD_TARGET_LIMIT = 5;
export const KEYWORD_COMBO_LIMIT = 40;
/** 스마트스토어 상품명 권장 길이 — 공백 포함. */
export const SMARTSTORE_NAME_LIMIT = 50;

const collapse = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

export function normalizeMainKeyword(value: unknown): string {
  return collapse(value, KEYWORD_MAIN_MAX);
}

/**
 * \"공사현장, 작업용 / 사무실\" → ['공사현장', '작업용', '사무실'].
 * Spaces inside one target are kept (\"공사 현장\" is one place), so only
 * explicit separators split.
 */
export function splitKeywordTargets(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const part of value.split(/[,，、/|\n·]+/)) {
    const target = collapse(part, KEYWORD_TARGET_MAX);
    if (!target || seen.has(target)) continue;
    seen.add(target);
    targets.push(target);
    if (targets.length >= KEYWORD_TARGET_LIMIT) break;
  }
  return targets;
}

export type KeywordComboKind = 'core' | 'spec' | 'bulk' | 'intent' | 'price';

export interface KeywordCombo {
  keyword: string;
  kind: KeywordComboKind;
  /** Why this combination is worth a look — shown under the chip. */
  why: string;
}

interface Modifier {
  kind: KeywordComboKind;
  suffix: string;
  why: string;
}

const MODIFIERS: Modifier[] = [
  { kind: 'core', suffix: '', why: '타겟 의도 그대로 — 검색량은 크지만 경쟁도 큽니다' },
  { kind: 'spec', suffix: '세트', why: '묶음 구매 의도 — 객단가를 올리기 좋습니다' },
  { kind: 'spec', suffix: '대용량', why: '소모품·반복 구매 수요' },
  { kind: 'bulk', suffix: '도매', why: '사입·업자 수요 — 단가보다 수량으로 붙습니다' },
  { kind: 'bulk', suffix: '사입', why: '구매대행 셀러가 실제로 찾는 말' },
  { kind: 'intent', suffix: '추천', why: '구매 직전 탐색 — 상세페이지로 바로 이어집니다' },
  { kind: 'intent', suffix: '후기', why: '비교 단계 — 대표이미지와 상세가 결정합니다' },
  { kind: 'price', suffix: '가성비', why: '가격 민감 수요 — 마진이 얇으면 피합니다' },
];

/**
 * Build the niche combinations for one main keyword.
 *
 * Every target gets the same modifier set, and the no-target case still works:
 * the main keyword alone plus the modifiers. Duplicates (a target equal to the
 * main keyword, for example) are dropped rather than shown twice.
 */
export function buildKeywordCombos(input: { main: unknown; targets?: unknown }): KeywordCombo[] {
  const main = normalizeMainKeyword(input.main);
  if (!main) return [];
  // A target equal to the main keyword would only produce "작업장갑 작업장갑".
  const targets = splitKeywordTargets(input.targets).filter(target => target !== main);
  const combos: KeywordCombo[] = [];
  const seen = new Set<string>();

  const push = (keyword: string, kind: KeywordComboKind, why: string) => {
    const clean = collapse(keyword, 80);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    combos.push({ keyword: clean, kind, why });
  };

  if (targets.length === 0) {
    for (const modifier of MODIFIERS) {
      push(modifier.suffix ? `${main} ${modifier.suffix}` : main, modifier.kind, modifier.why);
    }
    return combos.slice(0, KEYWORD_COMBO_LIMIT);
  }

  for (const target of targets) {
    for (const modifier of MODIFIERS) {
      const suffix = modifier.suffix ? ` ${modifier.suffix}` : '';
      // The core combination puts the target first: that is how people search a
      // place/use case (\"공사현장 작업장갑\"), and it reads as one phrase.
      push(modifier.kind === 'core' ? `${target} ${main}` : `${target} ${main}${suffix}`, modifier.kind, modifier.why);
    }
  }
  return combos.slice(0, KEYWORD_COMBO_LIMIT);
}

export interface ProductNameSuggestion {
  id: 'target-first' | 'main-first' | 'benefit';
  strategy: string;
  text: string;
  /** Code points, spaces included — what the 50-character rule counts. */
  length: number;
  overLimit: boolean;
}

const charLength = (value: string): number => Array.from(value).length;

function truncateChars(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : chars.slice(0, limit).join('').trimEnd();
}

/**
 * Three 50-character product names, each front-loading a different keyword.
 *
 * The limit is enforced here rather than in the screen: a suggestion that
 * overflows would be rejected by the shop at registration, so it should never
 * be offered. `length` is returned so the field can show \"37/50자\" while typing.
 */
export function buildProductNameSuggestions(input: {
  main: unknown;
  target?: unknown;
  feature?: unknown;
  benefit?: unknown;
}): ProductNameSuggestion[] {
  const main = normalizeMainKeyword(input.main);
  if (!main) return [];
  const target = collapse(input.target, KEYWORD_TARGET_MAX);
  const feature = collapse(input.feature, 20) || '세트';
  const benefit = collapse(input.benefit, 20) || '가성비';

  const drafts: Array<Omit<ProductNameSuggestion, 'length' | 'overLimit'>> = [
    {
      id: 'target-first',
      strategy: '타겟 앞배치형',
      text: [target, main, feature].filter(Boolean).join(' '),
    },
    {
      id: 'main-first',
      strategy: '메인 키워드 앞배치형',
      text: [main, target, feature].filter(Boolean).join(' '),
    },
    {
      id: 'benefit',
      strategy: '혜택 강조형',
      text: [target || main, main === target ? feature : main, feature, benefit]
        .filter((part, index, list) => Boolean(part) && list.indexOf(part) === index)
        .join(' '),
    },
  ];

  const seen = new Set<string>();
  const suggestions: ProductNameSuggestion[] = [];
  for (const draft of drafts) {
    const text = truncateChars(collapse(draft.text, SMARTSTORE_NAME_LIMIT * 2), SMARTSTORE_NAME_LIMIT);
    if (seen.has(text)) continue;
    seen.add(text);
    suggestions.push({
      ...draft,
      text,
      length: charLength(text),
      overLimit: charLength(text) > SMARTSTORE_NAME_LIMIT,
    });
  }
  return suggestions;
}

// ─── 금지어·위험어 사전 ────────────────────────────────────────────────────

export type ForbiddenCategory = 'brand' | 'counterfeit' | 'kc' | 'medical' | 'hype';

export const FORBIDDEN_CATEGORY_LABELS: Record<ForbiddenCategory, string> = {
  brand: '타사 브랜드',
  counterfeit: '가품·정품 표현',
  kc: 'KC인증·안전',
  medical: '의료·효능',
  hype: '과장·최상급',
};

export interface ForbiddenEntry {
  term: string;
  category: ForbiddenCategory;
  /** block = 등록 자체가 반려될 수 있음, caution = 문구를 바꿔야 함. */
  level: 'block' | 'caution';
  reason: string;
}

/**
 * The dictionary the filter reads. It is deliberately small and explicit: a
 * long list nobody can check is worse than forty words with a reason each.
 * KC-related words are `caution`, not `block` — a 전기 제품은 팔 수 있고,
 * 인증 표시만 붙이면 된다. 타사 브랜드와 가품 표현은 `block`.
 */
export const FORBIDDEN_TERMS: ForbiddenEntry[] = [
  // 타사 브랜드 — 상표권 침해로 등록 반려·판매중지 사유.
  { term: '나이키', category: 'brand', level: 'block', reason: '타사 상표 — 상품명에 쓰면 상표권 침해로 판매중지될 수 있습니다.' },
  { term: '아디다스', category: 'brand', level: 'block', reason: '타사 상표 — 브랜드 이름 대신 소재·기능으로 설명하세요.' },
  { term: '뉴발란스', category: 'brand', level: 'block', reason: '타사 상표 — 등록 반려 사유입니다.' },
  { term: '샤넬', category: 'brand', level: 'block', reason: '명품 타사 상표 — 가품 의심까지 겹칩니다.' },
  { term: '구찌', category: 'brand', level: 'block', reason: '명품 타사 상표 — 사용 금지.' },
  { term: '루이비통', category: 'brand', level: 'block', reason: '명품 타사 상표 — 사용 금지.' },
  { term: '디올', category: 'brand', level: 'block', reason: '명품 타사 상표 — 사용 금지.' },
  { term: '프라다', category: 'brand', level: 'block', reason: '명품 타사 상표 — 사용 금지.' },
  { term: '애플', category: 'brand', level: 'block', reason: '타사 상표 — 호환 제품은 “호환”으로만 표기합니다.' },
  { term: '아이폰', category: 'brand', level: 'block', reason: '타사 상표 — “C타입 호환”처럼 규격으로 표기하세요.' },
  { term: '삼성', category: 'brand', level: 'block', reason: '타사 상표 — 제조사 이름 없이 규격으로 표기합니다.' },
  { term: '다이슨', category: 'brand', level: 'block', reason: '타사 상표 — “무선 청소기 호환”처럼 쓰세요.' },
  { term: '쿠팡', category: 'brand', level: 'block', reason: '타사 플랫폼 이름 — 비교·제휴 오인 표현입니다.' },
  { term: '무신사', category: 'brand', level: 'block', reason: '타사 플랫폼 이름 — 사용 금지.' },
  { term: '이케아', category: 'brand', level: 'block', reason: '타사 상표 — 규격·용도로만 설명하세요.' },
  { term: '스타벅스', category: 'brand', level: 'block', reason: '타사 상표 — 사용 금지.' },

  // 가품·정품 표현 — 입증할 수 없으면 표시광고법 위반.
  { term: '정품', category: 'counterfeit', level: 'block', reason: '정품 보증은 공급처 증빙 없이는 쓸 수 없습니다. “정식 수입”도 증빙이 필요합니다.' },
  { term: '레플리카', category: 'counterfeit', level: 'block', reason: '가품 판매로 읽힙니다 — 즉시 반려·계정 정지 사유.' },
  { term: '레플', category: 'counterfeit', level: 'block', reason: '가품 준말 — 사용 금지.' },
  { term: '짝퉁', category: 'counterfeit', level: 'block', reason: '가품 표현 — 사용 금지.' },
  { term: '미러급', category: 'counterfeit', level: 'block', reason: '가품 등급 표현 — 사용 금지.' },
  { term: '이지부스트', category: 'counterfeit', level: 'block', reason: '타사 상표이자 가품 단골 키워드입니다.' },
  { term: '1:1', category: 'counterfeit', level: 'block', reason: '정품과 동일하다는 가품 표현으로 읽힙니다.' },
  { term: '병행수입', category: 'counterfeit', level: 'caution', reason: '병행수입은 통관·보증을 설명할 수 있을 때만 씁니다.' },

  // KC인증·안전 — 팔 수는 있지만 인증·표시 의무가 붙는다.
  { term: '전기', category: 'kc', level: 'caution', reason: '전기용품은 KC인증 대상일 수 있습니다. 인증번호·표시를 확인하세요.' },
  { term: '전자', category: 'kc', level: 'caution', reason: '전자파 적합성(KC) 대상 여부를 확인해야 합니다.' },
  { term: '충전', category: 'kc', level: 'caution', reason: '충전식 제품은 배터리·KC 표시를 확인하세요.' },
  { term: '배터리', category: 'kc', level: 'caution', reason: '리튬배터리는 운송·인증 규정이 따로 있습니다.' },
  { term: '리튬', category: 'kc', level: 'caution', reason: '리튬배터리 운송 제한 — 배대지 반입 여부를 먼저 확인하세요.' },
  { term: '어린이', category: 'kc', level: 'caution', reason: '어린이제품은 KC인증·표시 의무가 있습니다.' },
  { term: '유아', category: 'kc', level: 'caution', reason: '유아용품은 안전확인 대상일 수 있습니다.' },
  { term: '아동', category: 'kc', level: 'caution', reason: '아동용품 안전 기준을 확인하세요.' },
  { term: '완구', category: 'kc', level: 'caution', reason: '완구는 KC인증 필수 품목입니다.' },
  { term: '생활화학', category: 'kc', level: 'caution', reason: '생활화학제품은 안전확인대상 — 표시 의무가 있습니다.' },
  { term: '살균', category: 'kc', level: 'caution', reason: '살균 표현은 의약외품·생활화학 규정과 겹칩니다.' },
  { term: '소독', category: 'kc', level: 'caution', reason: '소독제는 의약외품 허가 대상일 수 있습니다.' },
  { term: '세정제', category: 'kc', level: 'caution', reason: '세정제는 생활화학제품 표시 의무를 확인하세요.' },
  { term: '화장품', category: 'kc', level: 'caution', reason: '화장품은 책임판매업 등록이 필요합니다.' },
  { term: '식품', category: 'kc', level: 'caution', reason: '식품·건강기능식품은 판매 자격이 따로 있습니다.' },

  // 의료·효능 — 일반 상품에 쓰면 표시광고법 위반.
  { term: '치료', category: 'medical', level: 'block', reason: '일반 상품에 치료 효능을 쓰면 의료기기·약사법 위반입니다.' },
  { term: '치유', category: 'medical', level: 'block', reason: '치유 효능 표현 — 사용 금지.' },
  { term: '부작용', category: 'medical', level: 'caution', reason: '부작용 “없음” 보증은 입증할 수 없습니다.' },
  { term: '다이어트', category: 'medical', level: 'caution', reason: '체중감량 효능은 건강기능식품 영역입니다.' },
  { term: '탈모', category: 'medical', level: 'caution', reason: '탈모 개선 표현은 의약품·기능성 화장품 영역입니다.' },
  { term: '항균', category: 'medical', level: 'caution', reason: '항균은 시험성적서 없이는 쓸 수 없습니다.' },
  { term: '99.9', category: 'medical', level: 'block', reason: '99.9% 살균은 시험성적서 없이 쓸 수 없는 대표적 과장입니다.' },
  { term: '피부재생', category: 'medical', level: 'block', reason: '재생 효능 표현 — 일반 상품에 쓸 수 없습니다.' },

  // 과장·최상급 — 표시광고법상 입증 책임이 판매자에게 있다.
  { term: '최고', category: 'hype', level: 'caution', reason: '최상급 표현은 객관적 근거가 있어야 합니다.' },
  { term: '최상', category: 'hype', level: 'caution', reason: '최상급 표현 — 근거 없는 사용은 과장광고입니다.' },
  { term: '1위', category: 'hype', level: 'caution', reason: '“1위”는 조사 근거·기간을 함께 표시해야 합니다.' },
  { term: '만능', category: 'hype', level: 'caution', reason: '만능 표현 — 과장광고로 읽힙니다.' },
  { term: '완벽', category: 'hype', level: 'caution', reason: '완벽 보증 — 입증할 수 없으면 과장입니다.' },
  { term: '100%', category: 'hype', level: 'caution', reason: '100% 보증은 근거가 필요합니다.' },
  { term: '무조건', category: 'hype', level: 'caution', reason: '무조건 보증 — 과장광고 사유.' },
  { term: '국내유일', category: 'hype', level: 'caution', reason: '유일성 주장은 증빙이 필요합니다.' },
  { term: '최저가', category: 'hype', level: 'caution', reason: '최저가 보장은 비교 시점·대상을 밝혀야 합니다.' },
];

export interface ForbiddenHit extends ForbiddenEntry {
  /** Where in the scanned text it was found (code-point offset). */
  at: number;
}

export interface ForbiddenScan {
  hits: ForbiddenHit[];
  level: 'safe' | 'caution' | 'block';
}

/**
 * Scan free text for the dictionary words.
 *
 * Plain substring matching is intentional: Korean has no word boundaries the
 * algorithm can trust, and a missed “정품” is worse than a hit inside a longer
 * word. Each term is reported once, at its first position.
 */
export function scanForbiddenWords(value: unknown): ForbiddenScan {
  const text = typeof value === 'string' ? value : '';
  const normalized = text.replace(/\s+/g, ' ');
  const hits: ForbiddenHit[] = [];
  for (const entry of FORBIDDEN_TERMS) {
    const at = normalized.indexOf(entry.term);
    if (at < 0) continue;
    hits.push({ ...entry, at });
  }
  hits.sort((a, b) => a.at - b.at || a.term.length - b.term.length);
  const level = hits.some(hit => hit.level === 'block')
    ? 'block'
    : hits.length > 0
      ? 'caution'
      : 'safe';
  return { hits, level };
}

// ─── 경쟁강도 ─────────────────────────────────────────────────────────────

export type KeywordGrade = 'gold' | 'normal' | 'red' | 'unknown';

/** 상품수 ÷ 검색량 ≤ 1 → 황금, ≤ 3 → 보통, 그 위 → 레드오션. */
export const KEYWORD_GOLD_MAX = 1;
export const KEYWORD_NORMAL_MAX = 3;

export interface KeywordCompetition {
  index: number;
  grade: KeywordGrade;
  advice: string;
}

/**
 * Competition from the two numbers the shop already shows.
 *
 * The index is products per monthly search: 2,000 products against 10,000
 * searches is 0.2 — a keyword where the first page is still reachable. It is a
 * rough gate, not a promise: it says “worth typing into the ad report”, not
 * “this will sell”.
 */
export function analyzeKeywordCompetition(input: {
  productCount: unknown;
  monthlySearches: unknown;
}): KeywordCompetition {
  const productCount = Math.max(0, Math.round(Number(input.productCount) || 0));
  const monthlySearches = Math.max(0, Math.round(Number(input.monthlySearches) || 0));
  if (productCount <= 0 || monthlySearches <= 0) {
    return { index: 0, grade: 'unknown', advice: '상품수와 월간 검색량을 넣으면 경쟁강도를 계산합니다.' };
  }
  const index = Math.round((productCount / monthlySearches) * 100) / 100;
  if (monthlySearches < 100) {
    return {
      index,
      grade: 'red',
      advice: '월 검색량이 100회 미만입니다. 경쟁이 낮아도 찾는 사람이 거의 없어 노출만으로는 팔리지 않습니다.',
    };
  }
  if (index <= KEYWORD_GOLD_MAX) {
    return {
      index,
      grade: 'gold',
      advice: '검색량 대비 상품이 적습니다. 상위 노출을 노려볼 만하니 광고비를 작게 태워 반응을 보세요.',
    };
  }
  if (index <= KEYWORD_NORMAL_MAX) {
    return {
      index,
      grade: 'normal',
      advice: '경쟁이 보통입니다. 세부 조합(타겟·수량·용도)으로 좁혀서 들어가는 편이 낫습니다.',
    };
  }
  return {
    index,
    grade: 'red',
    advice: '레드오션입니다. 검색광고 단가가 비쌀 가능성이 크니, 상위 5개 상품의 가격·리뷰를 먼저 확인하세요.',
  };
}

// ─── 네이버 API 연동 준비 상태 ─────────────────────────────────────────────

/**
 * The environment variables a free-tier integration would use. Reading the
 * values is the server's job; this module only says which ones are present.
 */
export const KEYWORD_API_ENV = {
  datalab: ['NAVER_DATALAB_CLIENT_ID', 'NAVER_DATALAB_CLIENT_SECRET'],
  searchAd: ['NAVER_AD_API_KEY', 'NAVER_AD_SECRET_KEY', 'NAVER_AD_CUSTOMER_ID'],
} as const;

export interface KeywordSourceStatus {
  datalab: boolean;
  searchAd: boolean;
  /** `api` = both ready, `partial` = one of them, `manual` = nothing configured. */
  mode: 'api' | 'partial' | 'manual';
  /** Names only — never values — so a screen can show what is missing. */
  missing: string[];
}

export function keywordSourceStatus(env: Record<string, string | undefined>): KeywordSourceStatus {
  const has = (name: string): boolean => Boolean((env[name] ?? '').trim());
  const datalab = KEYWORD_API_ENV.datalab.every(has);
  const searchAd = KEYWORD_API_ENV.searchAd.every(has);
  const missing = [
    ...KEYWORD_API_ENV.datalab.filter(name => !has(name)),
    ...KEYWORD_API_ENV.searchAd.filter(name => !has(name)),
  ];
  return {
    datalab,
    searchAd,
    mode: datalab && searchAd ? 'api' : datalab || searchAd ? 'partial' : 'manual',
    missing,
  };
}

/** Sample numbers for the \"가상 샘플\" button — clearly fake, clearly labelled. */
export const KEYWORD_SAMPLE = {
  main: '작업장갑',
  targets: '공사현장, 작업용, 사무실',
  feature: '10켤레',
  benefit: '가성비',
  productCount: 4_800,
  monthlySearches: 12_000,
} as const;
