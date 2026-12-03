// 마케팅 카피 스튜디오 — one product, four channels, no model call.
//
// The copy here is assembled from the seller's own three points, so the tool never
// has to invent a fact about the product: every sentence either names the product,
// repeats a point the seller typed, or is a structural line ("구성표", "당일 발행").
// Numbers that only the seller knows — 사이즈, 수량, 납기, 회사명 — stay as
// [대괄호] placeholders, which is the honest shape for a draft: an invented
// "3주 써 봤는데" in a blog post is a claim the seller would be publishing.
//
// Targets differ in what leads: B2B leads with 수량·견적서·거래명세서·납기 because
// that is what a 현장 담당자 has to forward to their own finance team, while a
// general buyer leads with the one discomfort the product removes.

export type MarketingTarget = 'b2b' | 'general';
export type ChannelId = 'threads' | 'instagram' | 'blog' | 'b2b';

export interface MarketingInput {
  productName: string;
  /** Exactly three, the shape the detail page already uses. */
  points: [string, string, string];
  target: MarketingTarget;
  /** 무료 맛보기·체험 링크. Empty when there is none. */
  freeLink: string;
  /** 판매 페이지 링크. */
  paidLink: string;
  /** 상품 카테고리 낱말 (해시태그에 쓴다). Empty is fine. */
  category?: string;
}

export interface MarketingChannel {
  id: ChannelId;
  /** 제목/용도 — 화면 라벨. */
  title: string;
  body: string;
  /** 참고: 글자 수, 권장 분량 등. */
  meta: string;
  limit?: number;
}

export interface MarketingPack {
  channels: MarketingChannel[];
  hashtags: string[];
}

const FALLBACK_PRODUCT = '이 상품';

/** Text length as the platforms count it (Korean characters count as 1). */
export function charCount(text: string): number {
  return [...text].length;
}

function pick(input: MarketingInput) {
  const name = input.productName.trim() || FALLBACK_PRODUCT;
  const [a, b, c] = input.points.map(point => point.trim());
  const points = [a || `${name}의 핵심 장점 1`, b || `${name}의 핵심 장점 2`, c || `${name}의 핵심 장점 3`];
  const primary = input.paidLink.trim() || input.freeLink.trim();
  const free = input.freeLink.trim();
  const paid = input.paidLink.trim();
  return { name, points, primary, free, paid };
}

/**
 * Hashtags: fixed market tags plus whatever the product name and category give,
 * split on spaces and punctuation. Ten to twelve is the point where Instagram
 * still reads them as a description rather than spam.
 */
export function buildHashtags(input: MarketingInput): string[] {
  const { name } = pick(input);
  const fixed = input.target === 'b2b'
    ? ['#공사현장', '#현장용품', '#B2B납품', '#업체납품', '#견적문의']
    : ['#구매대행', '#스마트스토어', '#생활용품', '#가성비템', '#써본후기'];
  const fromName = name
    .replace(/\(.*?\)/g, ' ')
    .split(/[\s,/·+]+/)
    .map(word => word.replace(/[^0-9A-Za-z가-힣]/g, ''))
    .filter(word => word.length >= 2 && !/^\d+$/.test(word))
    .slice(0, 4)
    .map(word => `#${word}`);
  const category = (input.category ?? '')
    .split(/[\s,/·]+/)
    .map(word => word.replace(/[^0-9A-Za-z가-힣]/g, ''))
    .filter(word => word.length >= 2)
    .slice(0, 2)
    .map(word => `#${word}`);
  return [...new Set([...fixed, ...category, ...fromName])].slice(0, 12);
}

function threadsCopy(input: MarketingInput): string {
  const { name, points, primary } = pick(input);
  const hook = input.target === 'b2b'
    ? `${name}, 현장에서 한 번 써 보면 왜 다시 사는지 알게 됩니다.`
    : `${name} 사기 전에 이 세 줄만 봐도 실패는 안 합니다.`;
  const ask = input.target === 'b2b'
    ? '현장·회사 단위로 쓰시는 분들, 몇 개씩 필요하신가요? 알려주시면 견적서 형태로 정리해 드립니다.'
    : '비슷한 거 쓰고 계신 분, 제일 불편한 게 뭔가요? 댓글 보고 다음 글에 정리하겠습니다.';
  const link = primary ? `\n${primary}` : '';
  return [hook, '', points[0], points[1], points[2], '', ask + link].join('\n');
}

function instagramCopy(input: MarketingInput): string {
  const { name, points, primary, free } = pick(input);
  const cover = input.target === 'b2b'
    ? `${name}\n현장에서 바로 쓰는 이유 3가지`
    : `${name}\n사기 전에 꼭 보세요`;
  const slides = [
    `1장 · ${input.target === 'b2b' ? '이런 현장에 필요합니다' : '이런 적 있으시죠?'}\n${points[0]}`,
    `2장 · 그래서 이렇게 바꿨습니다\n${points[1]}`,
    `3장 · 실제로 다르게 느껴지는 부분\n${points[2]}`,
    input.target === 'b2b'
      ? `4장 · 납품 안내\n수량·납기 상담, 견적서·거래명세서 당일 발행${free ? `\n무료 맛보기: ${free}` : ''}${primary ? `\n${primary}` : ''}`
      : `4장 · 지금 확인하기\n${free ? `무료 맛보기: ${free}\n` : ''}${primary || '[구매 링크]'}`,
  ];
  return [cover, '', ...slides].join('\n');
}

function blogCopy(input: MarketingInput): string {
  const { name, points, primary, free } = pick(input);
  const intro = input.target === 'b2b'
    ? `${name}을 현장에 들여놓기 전에 보통 두 가지를 확인합니다. 하나는 수량이 늘어도 단가가 유지되는지, 다른 하나는 견적서·거래명세서가 바로 나오는지입니다.\n\n이 글은 [도입 배경: 어떤 현장에서 무엇이 불편했는지 한 문단]을 정리하고, 실제로 써 본 뒤 달라진 점과 남은 단점을 같이 적었습니다.`
    : `${name}, 광고만 보고 사면 대체로 두 번 후회합니다. 한 번은 크기와 구성이 생각과 다를 때, 한 번은 문의했을 때 답이 없을 때입니다.\n\n이 글은 [사용 기간] 동안 써 보고 남은 것만 적었습니다. 좋았던 점보다 안 좋았던 점을 먼저 쓰는 이유는, 그게 사기 전에 알아야 하는 정보라서입니다.`;
  const sections = [
    '## 1. 무엇이 다른가',
    `[비교 대상: 기존에 쓰던 제품 또는 비슷한 가격대 제품]과 나란히 놓고 비교했습니다.`,
    '## 2. 실제로 써 보니 — 좋았던 점',
    `- ${points[0]}\n- ${points[1]}`,
    '## 3. 아쉬웠던 점과 해결 방법',
    `- ${points[2]}\n- [단점 1] → [우리가 대응한 방법]`,
    '## 4. 이런 분께 맞습니다',
    input.target === 'b2b'
      ? '- 현장·사무실에서 같은 물품을 정기적으로 쓰는 담당자\n- 견적서·거래명세서가 필요한 구매 담당자'
      : '- 같은 고민을 겪고 있는 분\n- 처음 사는 분',
    '## 5. 가격과 구매 링크',
    [free ? `- 무료 맛보기: ${free}` : '', primary ? `- 구매: ${primary}` : '- 구매: [링크]'].filter(Boolean).join('\n'),
  ];
  return [intro, '', ...sections].join('\n');
}

function b2bCopy(input: MarketingInput): string {
  const { name, points, primary, free } = pick(input);
  const sms = [
    `[${name} 납품 안내]`,
    '안녕하세요, 현장·사무실용으로 쓰실 수 있는 상품 안내드립니다.',
    `- ${points[0]}`,
    `- ${points[1]}`,
    '수량·납기 맞춰 견적서·거래명세서 당일 발행해 드립니다.',
    `문의: [담당자 연락처]${primary ? ` / ${primary}` : ''}`,
  ].join('\n');
  const mail = [
    '안녕하세요, [회사명] [담당자명] 담당자님.',
    '',
    `${name} 대량 납품 건으로 연락드립니다. 현장·사무실에서 소모되는 품목이라 정기 납품으로도 진행 가능합니다.`,
    '',
    '■ 상품 개요',
    `- ${points[0]}`,
    `- ${points[1]}`,
    `- ${points[2]}`,
    '',
    '■ 납품 조건',
    '- 수량: [수량]개부터 (수량에 따라 단가 조정)',
    '- 납기: [납기]일 이내 (재고 상황에 따라 협의)',
    '- 결제: 세금계산서 발행, [결제 조건]',
    '',
    '■ 서류',
    '주문 확정 후 견적서와 거래명세서를 당일 발행해 드립니다. 품의·정산에 바로 쓰실 수 있습니다.',
    '',
    free ? `■ 샘플\n무료 맛보기 신청: ${free}` : '',
    '',
    '회신 주시면 수량과 납기에 맞춘 견적서를 바로 보내드리겠습니다.',
    '감사합니다.',
    '[회사명] [담당자명] / [연락처]',
    primary ? `제품 보기: ${primary}` : '',
  ].filter(line => line !== null).join('\n').replace(/\n{3,}/g, '\n\n');

  return `── 문자용(짧게) ──\n${sms}\n\n── 메일용(정식) ──\n${mail}`;
}

/** Build the four channel drafts plus the shared hashtag set. */
export function buildMarketingPack(input: MarketingInput): MarketingPack {
  const threads = threadsCopy(input);
  const instagram = instagramCopy(input);
  const blog = blogCopy(input);
  const b2b = b2bCopy(input);

  return {
    channels: [
      { id: 'threads', title: '스레드 (Threads)', body: threads, meta: `${charCount(threads)}자`, limit: 500 },
      { id: 'instagram', title: '인스타그램 캐러셀', body: instagram, meta: '표지 + 4장', limit: 2_200 },
      { id: 'blog', title: '네이버 블로그', body: blog, meta: '도입부 + 소제목 5개' },
      { id: 'b2b', title: 'B2B 대량 납품 안내문', body: b2b, meta: '문자 + 메일' },
    ],
    hashtags: buildHashtags(input),
  };
}

/** Where a channel is over its platform limit, so the UI can warn before posting. */
export function overLimit(channel: MarketingChannel): boolean {
  return channel.limit !== undefined && charCount(channel.body) > channel.limit;
}

/** Sample input for the “가상 예시 불러오기” button — matches the A6 pilot. */
export const MARKETING_SAMPLE: MarketingInput = {
  productName: '바닥 안전 테이프 6롤 세트',
  points: [
    '미끄럼 방지 접착력 — 물기 있는 바닥에도 잘 붙습니다',
    '6롤 묶음이라 넓은 현장도 한 번에 시공됩니다',
    '4.8cm 폭이라 계단·경사로 모서리까지 감기 편합니다',
  ],
  target: 'b2b',
  freeLink: 'https://litt.ly/skypland',
  paidLink: '',
  category: '산업안전',
};
