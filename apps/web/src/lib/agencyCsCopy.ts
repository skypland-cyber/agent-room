// 구매대행 CS 문구 — the three messages the boss sends twenty times a week.
//
// They are generated here, in the browser, and never sent from here: the copy
// button puts the text on the clipboard and the boss decides the recipient. That
// is why nothing in this file calls an API, and why every sentence that could be
// a claim about money (a round-trip shipping price, a delay) is only written
// when the boss supplied the number.

export type PcccIssueReason = 'outdated' | 'mismatch' | 'temp_auth';

export interface PcccGuideInput {
  customerName?: string;
  productName?: string;
  orderCode?: string;
  reason?: PcccIssueReason;
}

const REASON_LINE: Record<PcccIssueReason, string> = {
  outdated: '관세청 유니패스에서 개인통관고유부호 정보를 최신 정보로 갱신해 주세요. 발급한 지 오래된 부호는 통관이 막힙니다.',
  mismatch: '주문자 이름과 휴대폰번호가 통관부호에 등록된 정보와 같아야 합니다. 하나라도 다르면 통관이 되지 않습니다.',
  temp_auth: '1회용 인증으로 발급된 통관부호는 사용할 수 없습니다. 정식 개인통관고유부호로 다시 발급해 주세요.',
};

/** ① 통관부호 오류/미갱신 안내 — a message the customer can answer in one reply. */
export function pcccGuideMessage(input: PcccGuideInput = {}): string {
  const customer = (input.customerName ?? '').trim();
  const product = (input.productName ?? '').trim();
  const orderCode = (input.orderCode ?? '').trim();
  const reason = input.reason ?? 'outdated';

  const hello = customer ? `안녕하세요, ${customer} 고객님.` : '안녕하세요.';
  const about = product
    ? `주문하신 '${product}'${orderCode ? ` (주문번호 ${orderCode})` : ''}의 통관을 위해 개인통관고유부호 확인을 부탁드립니다.`
    : '주문하신 상품의 통관을 위해 개인통관고유부호 확인을 부탁드립니다.';

  return [
    `${hello} ${about}`,
    '',
    REASON_LINE[reason],
    '',
    '통관부호는 P로 시작하는 13자리이며, 다른 사람의 것은 사용할 수 없습니다.',
    '아래 내용을 회신해 주시면 바로 해외 발주를 진행하겠습니다.',
    '- 이름:',
    '- 휴대폰번호:',
    '- 개인통관고유부호 (P + 12자리):',
    '',
    '통관이 지연되면 국내 도착일도 그만큼 늦어집니다. 빠른 회신 부탁드립니다.',
    '감사합니다.',
  ].join('\n');
}

export interface SourcingInquiryInput {
  productName?: string;
  optionName?: string;
  quantity?: number;
}

/** The four questions a 1688 seller must answer before an order is paid for. */
export const SOURCING_QUESTIONS_KO = [
  '재고가 있는지, 주문 후 며칠 안에 발송되는지',
  '이 규격·옵션이 사진 속 상품과 완전히 같은지, 부속품(필터·카트리지 등)이 호환되는지',
  '포장 후 실제 중량(kg) — 국제배송비 계산에 필요',
  '중국 내 무료배송(包邮) 여부, 아니라면 배송비',
] as const;

/** ② 1688 판매자 문의 — natural Chinese, copy-paste ready. */
export function sourcingInquiryChinese(input: SourcingInquiryInput = {}): string {
  const product = (input.productName ?? '').trim() || '这款商品';
  const option = (input.optionName ?? '').trim();
  const quantity = Number(input.quantity) > 0 ? Math.round(Number(input.quantity)) : 1;

  return [
    '您好！我想确认一下这款商品的几个问题，麻烦您回复：',
    '',
    `商品：${product}`,
    ...(option ? [`规格：${option}`] : []),
    `数量：${quantity}件`,
    '',
    '1. 现在有现货吗？下单后大概几天可以发货？',
    '2. 这个规格和图片上的商品完全一致吗？配件（如滤芯、卡扣）可以通用吗？',
    '3. 包装好之后实际重量是多少公斤？（我们需要计算国际运费）',
    '4. 中国大陆内包邮吗？如果不包邮，运费大概多少钱？',
    '',
    '谢谢！',
  ].join('\n');
}

/** The Korean meaning of the inquiry, shown under the Chinese box. */
export function sourcingInquiryKorean(input: SourcingInquiryInput = {}): string {
  const product = (input.productName ?? '').trim();
  const option = (input.optionName ?? '').trim();
  const quantity = Number(input.quantity) > 0 ? Math.round(Number(input.quantity)) : 1;
  const what = [product || '상품', option ? `옵션 ${option}` : '', `${quantity}개`].filter(Boolean).join(' / ');
  return [
    `문의 대상: ${what}`,
    ...SOURCING_QUESTIONS_KO.map((line, index) => `${index + 1}. ${line}`),
  ].join('\n');
}

export type ReturnNoticeKind = 'return' | 'delay' | 'both';

export interface ReturnDelayInput {
  customerName?: string;
  productName?: string;
  /** 왕복 국제배송비 in won. Omitted means "we will quote it", never a made-up number. */
  roundTripShippingKrw?: number;
  trackingNo?: string;
  delayDays?: number;
  kind?: ReturnNoticeKind;
}

const won = (value: number) => `${Math.round(value).toLocaleString('ko-KR')}원`;

/** ③ 단순변심 반품비 + 해외배송 지연 안내. */
export function returnAndDelayMessage(input: ReturnDelayInput = {}): string {
  const customer = (input.customerName ?? '').trim();
  const product = (input.productName ?? '').trim();
  const kind = input.kind ?? 'both';
  const hello = customer ? `안녕하세요, ${customer} 고객님.` : '안녕하세요.';
  const about = product ? `주문하신 '${product}' 관련 안내드립니다.` : '주문 관련 안내드립니다.';

  const lines = [`${hello} ${about}`, ''];

  if (kind !== 'delay') {
    const fee = Number(input.roundTripShippingKrw) > 0
      ? `- 왕복 국제배송비: 약 ${won(Number(input.roundTripShippingKrw))} (무게와 배대지 요율에 따라 달라질 수 있습니다)`
      : '- 왕복 국제배송비: 무게와 배대지 요율에 따라 달라지며, 견적 확인 후 정확히 안내드립니다.';
    lines.push(
      '[단순변심 반품 안내]',
      '해외 구매대행 상품은 국내 반품과 달리 왕복 국제배송비가 발생합니다.',
      fee,
      '- 반품 접수 후 중국 판매처 도착까지 약 7~14일, 검수 후 환불까지 3~5일이 더 걸립니다.',
      '- 개봉·사용 흔적이 있거나 구성품이 빠지면 반품이 거절될 수 있습니다.',
      '',
    );
  }

  if (kind !== 'return') {
    const days = Number(input.delayDays) > 0 ? `${Math.round(Number(input.delayDays))}일가량 ` : '';
    const tracking = (input.trackingNo ?? '').trim();
    lines.push(
      '[해외배송 지연 안내]',
      `- 현재 통관 또는 중국 내 물류 일정이 예상보다 ${days}지연되고 있습니다.`,
      '- 출고 후 국내 도착까지 보통 7~14영업일이 걸리며, 통관 상황에 따라 더 늘어날 수 있습니다.',
      tracking ? `- 송장번호: ${tracking}` : '- 송장번호는 발급되는 대로 바로 안내드리겠습니다.',
      '',
    );
  }

  lines.push('일정이 확정되는 대로 다시 연락드리겠습니다. 기다려 주셔서 감사합니다.');
  return lines.join('\n');
}
