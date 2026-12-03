// The 9-block detail page, as copy and as one HTML file.
//
// The block order is the purchasing-agency version from
// `work/overseas-purchasing-agency-plan.md` §7.2, and it is fixed on purpose:
// blocks 5 and 6 (overseas shipping, duty) and block 7 (return cost) are the
// three the Fair Trade Commission and the customs office actually act on, and a
// page that quietly drops one is a page that produces chargebacks.
//
// Everything the boss types is escaped before it reaches HTML. The generated
// document is self-contained (inline CSS, no external request) because it is
// downloaded and pasted into a SmartStore editor, which strips <style> blocks
// and scripts anyway — so the table and FAQ styling lives on the elements
// themselves, not in a stylesheet.
export interface SpecRow {
  label: string;
  value: string;
}

export interface FaqItem {
  q: string;
  a: string;
}

export interface CompanyInfo {
  name: string;
  ceo: string;
  address: string;
  tel: string;
  bizNo: string;
  mailOrderNo: string;
}

export interface DetailCopyInput {
  productName: string;
  category: string;
  /** One-line promise. Left empty, it is derived from the name and the 구성. */
  promise: string;
  /** Why the customer needs it — a scene, not a feature list. */
  whyNeeded: string;
  specs: SpecRow[];
  components: string;
  price: number;
  custShipFee: number;
  /** e.g. "7~14일 (통관 지연 시 추가)". */
  deliveryDays: string;
  /**
   * Where the parcel ships from, as the page should say it — "중국", "미국", …
   * Left empty it reads 중국. It also picks the duty-free limit in block 6
   * (US$200 for a US shipment, US$150 otherwise).
   */
  shipFromCountry?: string;
  /** Duty sentence; generated from the price when empty. */
  dutyNote: string;
  returnPolicy: string;
  company: CompanyInfo;
  faq: FaqItem[];
  /** KC statement for products that need one. Empty means "not applicable". */
  kcNotice: string;
}

export interface DetailBlock {
  no: number;
  key: string;
  title: string;
  body: string;
}

/** The five disclosures a page cannot be published without (전자상거래법 §13). */
export const LEGAL_FIELDS: Array<{ key: keyof CompanyInfo; label: string }> = [
  { key: 'name', label: '상호' },
  { key: 'ceo', label: '대표자' },
  { key: 'address', label: '사업장 주소' },
  { key: 'bizNo', label: '사업자등록번호' },
  { key: 'mailOrderNo', label: '통신판매업 신고번호' },
  { key: 'tel', label: '고객센터 전화' },
];

export const DEFAULT_FAQ: FaqItem[] = [
  { q: '배송은 얼마나 걸리나요?', a: '해외에서 출고되어 보통 7~14일 걸립니다. 통관이 지연되면 2~3일 더 걸릴 수 있습니다.' },
  { q: '관부가세가 붙나요?', a: '물품가 US$150 이하(미국 발송은 US$200 이하)는 목록통관으로 면세입니다. 초과 시 관부가세가 부과됩니다.' },
  { q: '교환·반품이 되나요?', a: '수령 후 7일 이내에 신청할 수 있습니다. 단순변심 반품은 왕복 국제배송비가 발생합니다.' },
  { q: 'AS는 어떻게 받나요?', a: '수령 후 30일 이내 초기 불량은 교환 또는 환불로 처리합니다. 고객센터로 주문번호와 사진을 보내 주세요.' },
  { q: '재고가 있나요?', a: '주문 후 해외에서 매입하는 구매대행 상품입니다. 판매처 품절 시 3일 이내 안내드리고 전액 환불합니다.' },
];

const WON = (value: number) => `${Math.round(value).toLocaleString('ko-KR')}원`;

/** Words that must not appear in a page we publish, grouped by the rule they break. */
export const FORBIDDEN_WORDS: Array<{ word: string; reason: string; replace: string }> = [
  { word: '최고', reason: '표시광고법 — 최상급 표현은 근거자료가 없으면 금지', replace: '뛰어난' },
  { word: '최상', reason: '표시광고법 — 최상급 표현', replace: '우수한' },
  { word: '최저가', reason: '표시광고법 — 비교 근거 없는 가격 최상급', replace: '합리적인 가격' },
  { word: '1위', reason: '표시광고법 — 순위 주장은 조사기관·기간 명시 필요', replace: '많이 선택하는' },
  { word: '유일', reason: '표시광고법 — 배타적 표현', replace: '드문' },
  { word: '완벽', reason: '표시광고법 — 결과 보장으로 읽힘', replace: '꼼꼼한' },
  { word: '100%', reason: '표시광고법 — 수치 보장은 시험성적서 필요', replace: '대부분' },
  { word: '부작용 없', reason: '의약품·의료기기 오인 표현', replace: '자극을 줄인' },
  { word: '치료', reason: '의약품 오인 표현 (일반 공산품)', replace: '관리' },
  { word: '보장', reason: '표시광고법 — 보증 주체·범위 명시 필요', replace: '도와드리는' },
  { word: '면역', reason: '건강기능식품 오인 표현', replace: '청결' },
  { word: '노화 방지', reason: '기능성 오인 표현', replace: '깨끗한 사용' },
  { word: '다이어트', reason: '건강기능식품 오인 표현', replace: '가벼운' },
  { word: 'KC 인증', reason: '인증번호 없이 인증 표시는 금지 — 번호를 함께 적거나 문구 삭제', replace: 'KC 안내문 확인' },
];

export function checkForbiddenWords(text: string): Array<{ word: string; reason: string; replace: string }> {
  const lower = text.toLowerCase();
  return FORBIDDEN_WORDS.filter(entry => lower.includes(entry.word.toLowerCase()));
}

/** Which of the six disclosures are still blank. A page with one blank cannot go live. */
export function missingLegal(company: CompanyInfo): string[] {
  return LEGAL_FIELDS.filter(field => !(company[field.key] ?? '').trim()).map(field => field.label);
}

export const DEFAULT_SHIP_FROM_COUNTRY = '중국';

/** The country the page says the parcel ships from; 중국 when the field is blank. */
export function shipFromCountryOf(input: DetailCopyInput): string {
  return input.shipFromCountry?.trim() || DEFAULT_SHIP_FROM_COUNTRY;
}

const US_COUNTRY = /\bUS\b|\bUSA\b|\bUnited States\b|미국/i;

/** Duty-free limit for the origin: US$200 from the US, US$150 from everywhere else. */
export function dutyFreeLimitOf(country: string): number {
  return US_COUNTRY.test(country) ? 200 : 150;
}

/** 1,450원/US$ — the same round rate the margin calculator starts from. */
const DUTY_FX_KRW = 1_450;

function dutySentence(input: DetailCopyInput): string {
  if (input.dutyNote.trim()) return input.dutyNote.trim();
  const limit = dutyFreeLimitOf(shipFromCountryOf(input));
  if (input.price <= limit * DUTY_FX_KRW) {
    return `이 상품은 물품가 US$${limit} 이하로 목록통관 대상이며, 관부가세가 부과되지 않습니다. (환율에 따라 달라질 수 있습니다)`;
  }
  return `물품가 US$${limit}을 넘는 경우 관부가세가 부과되며, 부과 시 수령인이 부담합니다. 결제 전 최종 금액을 안내드립니다.`;
}

export function buildDetailBlocks(input: DetailCopyInput): DetailBlock[] {
  const promise = input.promise.trim()
    || `${input.productName} — ${input.components.trim() || '구성 그대로'} 담아 보내드립니다`;
  const specTable = input.specs.length
    ? input.specs.map(row => `${row.label}: ${row.value}`).join('\n')
    : '상세 스펙은 판매처 사정에 따라 일부 달라질 수 있습니다.';
  const shipping = `해외(${shipFromCountryOf(input)})에서 출고되는 구매대행 상품입니다. 결제 후 보통 ${input.deliveryDays.trim() || '7~14일'} 소요되며, 통관·항공편 사정에 따라 지연될 수 있습니다.`;
  const returns = input.returnPolicy.trim()
    || '수령 후 7일 이내 교환·반품 신청이 가능합니다. 단순변심의 경우 왕복 국제배송비가 발생하며, 상품 하자 시 판매자가 부담합니다.';
  const faq = (input.faq.length ? input.faq : DEFAULT_FAQ)
    .map((item, index) => `Q${index + 1}. ${item.q}\nA. ${item.a}`)
    .join('\n\n');
  const company = [
    `상호: ${input.company.name || '(미입력)'}`,
    `대표: ${input.company.ceo || '(미입력)'}`,
    `사업장 주소: ${input.company.address || '(미입력)'}`,
    `사업자등록번호: ${input.company.bizNo || '(미입력)'}`,
    `통신판매업 신고번호: ${input.company.mailOrderNo || '(미입력)'}`,
    `고객센터: ${input.company.tel || '(미입력)'}`,
  ].join('\n');

  return [
    {
      no: 1,
      key: 'promise',
      title: '한 줄 약속',
      body: promise,
    },
    {
      no: 2,
      key: 'why',
      title: '왜 필요한가',
      body: input.whyNeeded.trim()
        || `매일 쓰는 물건인데, 막상 바꾸려면 번거로워서 그대로 쓰게 됩니다. ${input.category || '생활'}에서 가장 자주 손이 가는 자리부터 바꿔 보세요.`,
    },
    {
      no: 3,
      key: 'spec',
      title: '실물 스펙·사이즈',
      body: specTable,
    },
    {
      no: 4,
      key: 'components',
      title: '구성품',
      body: input.components.trim() || '(구성품 미입력)',
    },
    {
      no: 5,
      key: 'overseas',
      title: '해외구매대행 안내',
      body: shipping,
    },
    {
      no: 6,
      key: 'duty',
      title: '관부가세 안내',
      body: dutySentence(input),
    },
    {
      no: 7,
      key: 'returns',
      title: '교환·반품 조건',
      body: returns,
    },
    {
      no: 8,
      key: 'legal',
      title: '법정 고지',
      body: company,
    },
    {
      no: 9,
      key: 'faq',
      title: 'FAQ',
      body: faq,
    },
  ];
}

/** The whole page as one string, for the copy button next to the 9 blocks. */
export function blocksToText(input: DetailCopyInput): string {
  return buildDetailBlocks(input)
    .map(block => `[${block.no}] ${block.title}\n${block.body}`)
    .join('\n\n');
}

const escapeHtml = (value: string) => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const nl2br = (value: string) => escapeHtml(value).replace(/\n/g, '<br />');

/**
 * A self-contained HTML page. Deliberately plain tags: the SmartStore editor
 * keeps tables and inline styles, and drops <style> blocks and scripts.
 */
export function buildDetailHtml(input: DetailCopyInput): string {
  const blocks = buildDetailBlocks(input);
  const body = (key: string) => blocks.find(block => block.key === key)?.body ?? '';
  const promise = body('promise');
  const why = body('why');
  const components = body('components');
  const overseas = body('overseas');
  const duty = body('duty');
  const returns = body('returns');
  const legal = body('legal');
  const specRows = (input.specs.length ? input.specs : [{ label: '스펙', value: '판매처 표기 기준' }])
    .map(row => `        <tr><th style="width:34%;border-bottom:1px solid #e7e5e4;padding:8px 4px;text-align:left;vertical-align:top;color:#78716c;font-weight:600;">${escapeHtml(row.label)}</th><td style="border-bottom:1px solid #e7e5e4;padding:8px 4px;text-align:left;vertical-align:top;">${escapeHtml(row.value)}</td></tr>`)
    .join('\n');
  const faqRows = (input.faq.length ? input.faq : DEFAULT_FAQ)
    .map(item => `      <div style="border-bottom:1px solid #e7e5e4;padding:10px 0;"><p style="margin:0 0 4px;font-size:14px;font-weight:600;">Q. ${escapeHtml(item.q)}</p><p style="margin:0;font-size:13px;line-height:1.8;color:#57534e;">A. ${escapeHtml(item.a)}</p></div>`)
    .join('\n');
  const priceLine = input.custShipFee > 0
    ? `${WON(input.price)} + 배송비 ${WON(input.custShipFee)}`
    : `${WON(input.price)} (무료배송)`;
  const kc = input.kcNotice.trim()
    ? `<p style="margin:14px 0 0;font-size:12px;line-height:1.8;color:#78716c;">${nl2br(input.kcNotice)}</p>`
    : '';

  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(input.productName)}</title>
</head>
<body style="margin:0;padding:0;background:#f5f5f4;font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;color:#1c1917;">
<div style="max-width:860px;margin:0 auto;background:#ffffff;">
  <section style="padding:40px 28px 28px;">
    <p style="margin:0 0 8px;font-size:12px;letter-spacing:.08em;color:#78716c;">${escapeHtml(input.category || '생활용품')} · 해외구매대행</p>
    <h1 style="margin:0 0 12px;font-size:26px;line-height:1.35;">${escapeHtml(input.productName)}</h1>
    <p style="margin:0 0 20px;font-size:15px;line-height:1.7;color:#44403c;">${escapeHtml(promise)}</p>
    <p style="margin:0;font-size:20px;font-weight:700;">${escapeHtml(priceLine)}</p>
  </section>

  <section style="padding:8px 28px 24px;">
    <h2 style="font-size:18px;margin:0 0 10px;">왜 필요한가</h2>
    <p style="margin:0;font-size:14px;line-height:1.8;color:#44403c;">${nl2br(why)}</p>
  </section>

  <section style="padding:8px 28px 24px;">
    <h2 style="font-size:18px;margin:0 0 10px;">실물 스펙·사이즈</h2>
    <table style="width:100%;border-collapse:collapse;font-size:14px;">
${specRows}
    </table>
  </section>

  <section style="padding:8px 28px 24px;">
    <h2 style="font-size:18px;margin:0 0 10px;">구성품</h2>
    <p style="margin:0;font-size:14px;line-height:1.8;color:#44403c;">${nl2br(components)}</p>
  </section>

  <section style="background:#fafaf9;padding:20px 28px;">
    <h2 style="font-size:16px;margin:0 0 8px;">해외구매대행 안내</h2>
    <p style="margin:0;font-size:13px;line-height:1.8;color:#57534e;">${nl2br(overseas)}</p>
    <h2 style="font-size:16px;margin:16px 0 8px;">관부가세 안내</h2>
    <p style="margin:0;font-size:13px;line-height:1.8;color:#57534e;">${nl2br(duty)}</p>
    <h2 style="font-size:16px;margin:16px 0 8px;">교환·반품 조건</h2>
    <p style="margin:0;font-size:13px;line-height:1.8;color:#57534e;">${nl2br(returns)}</p>
    ${kc}
  </section>

  <section style="padding:24px 28px;">
    <h2 style="font-size:18px;margin:0 0 12px;">자주 묻는 질문</h2>
${faqRows}
  </section>

  <footer style="background:#1c1917;color:#d6d3d1;padding:20px 28px;font-size:12px;line-height:1.9;">
    <p style="margin:0;">${nl2br(legal)}</p>
    <p style="margin:8px 0 0;color:#a8a29e;">본 상품은 해외 구매대행 상품으로, 통관 주체는 구매자입니다.</p>
  </footer>
</div>
</body>
</html>`;
}

/** Revenue-share-free check the boss sees before a page can be pasted: what still blocks it. */
export function publishBlockers(input: DetailCopyInput): string[] {
  const blockers: string[] = [];
  const missing = missingLegal(input.company);
  if (missing.length) blockers.push(`법정 고지 ${missing.length}건 미입력 (${missing.join(', ')})`);
  if (!input.productName.trim()) blockers.push('상품명 미입력');
  if (!input.specs.length) blockers.push('대표 스펙 미입력');
  if (!input.components.trim()) blockers.push('구성품 미입력');
  const found = checkForbiddenWords(blocksToText(input));
  if (found.length) blockers.push(`금지어 ${found.length}건 (${found.map(item => item.word).join(', ')})`);
  return blockers;
}
