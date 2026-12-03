// 스마트스토어 주문서 한 건 붙여넣기 → 주문 폼 초안.
//
// Naver's own order screen copies as "라벨 값" lines, sometimes with the value
// on the next line, and the rest of the world copies as a table. This parser
// only fills what it recognises and reports which fields it found: a guess that
// silently lands in the wrong column is worse than an empty box the boss fills.
import type { AgencyOrder } from '@agent-room/shared';

export type AgencyOrderDraft = Partial<Pick<AgencyOrder,
  | 'orderCode'
  | 'productName'
  | 'optionName'
  | 'quantity'
  | 'customerName'
  | 'customerPhone'
  | 'pccc'
  | 'saleAmountKrw'
>>;

export interface ParsedOrderDraft {
  draft: AgencyOrderDraft;
  /** Human labels of the fields that were recognised, in the order the form shows them. */
  found: string[];
  /** Order-code shaped strings found without a label; the first one is used. */
  candidates: string[];
}

const LABELS = {
  orderCode: /^(?:주문\s*번호|주문번호)\s*[:：]?\s*(.*)$/,
  productName: /^상품명\s*[:：]?\s*(.*)$/,
  optionName: /^(?:옵션|선택\s*옵션|구매\s*옵션)\s*[:：]?\s*(.*)$/,
  quantity: /^(?:수량|주문\s*수량)\s*[:：]?\s*(.*)$/,
  customerName: /^(?:주문자|주문자명|수령인|받는\s*사람|받는사람)\s*[:：]?\s*(.*)$/,
  phone: /^(?:연락처|휴대폰|휴대폰\s*번호|수령인\s*연락처)\s*[:：]?\s*(.*)$/,
  pccc: /^(?:개인\s*통관\s*고유\s*부호|개인통관고유부호|통관\s*고유\s*부호|통관고유부호)\s*[:：]?\s*(.*)$/,
  amount: /^(?:결제\s*금액|결제금액|총\s*결제\s*금액|결제\s*액|상품\s*금액)\s*[:：]?\s*(.*)$/,
} as const;

const PHONE = /01[016789][-\s]?\d{3,4}[-\s]?\d{4}/;
const PCCC = /[Pp][\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}/;
const AMOUNT = /([\d,]{3,})\s*원/;

function cleanValue(value: string): string {
  return value.replace(/\t+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

export function parseSmartStoreOrder(input: string): ParsedOrderDraft {
  const lines = String(input ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const values: Partial<Record<keyof typeof LABELS, string>> = {};

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    for (const [field, pattern] of Object.entries(LABELS) as Array<[keyof typeof LABELS, RegExp]>) {
      if (values[field] !== undefined) continue;
      const match = pattern.exec(line);
      if (!match) continue;
      const inline = cleanValue(match[1] ?? '');
      // "상품명:" with the value on the next line is how the SmartStore screen copies.
      const value = inline || cleanValue(lines[index + 1] ?? '');
      if (value && !Object.values(LABELS).some(extra => extra.test(value))) {
        values[field] = value;
      }
      break;
    }
  }

  const text = lines.join('\n');
  const draft: AgencyOrderDraft = {};
  const found: string[] = [];
  const mark = (label: string) => { if (!found.includes(label)) found.push(label); };

  const orderCode = (values.orderCode ?? '').replace(/[^0-9A-Za-z-]/g, '');
  if (orderCode.length >= 6) { draft.orderCode = orderCode; mark('주문번호'); }

  // A product label sometimes carries the option in brackets: "상품명 [블랙] 샤워기".
  const product = values.productName ?? '';
  if (product) {
    const bracket = /^[\[(]([^\])]+)[\])]\s*(.+)$/.exec(product);
    draft.productName = bracket ? (bracket[2] ?? '').trim() : product;
    if (bracket && !values.optionName) { draft.optionName = (bracket[1] ?? '').trim(); mark('옵션'); }
    mark('상품명');
  }
  if (values.optionName) { draft.optionName = values.optionName; mark('옵션'); }

  const quantity = Number((values.quantity ?? '').replace(/[^0-9]/g, ''));
  if (quantity > 0) { draft.quantity = Math.min(999, Math.round(quantity)); mark('수량'); }

  const customer = values.customerName ?? '';
  if (customer) {
    // "홍길동 010-1234-5678" — the phone is its own field, not part of the name.
    draft.customerName = customer.replace(PHONE, '').replace(/[(),]/g, ' ').replace(/\s{2,}/g, ' ').trim();
    mark('받는 사람');
  }

  const phone = PHONE.exec(values.phone ?? '') ?? PHONE.exec(text);
  if (phone) {
    const digits = phone[0].replace(/[^0-9]/g, '');
    draft.customerPhone = digits.length === 11
      ? `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`
      : phone[0];
    mark('연락처');
  }

  const pccc = PCCC.exec(values.pccc ?? '') ?? PCCC.exec(text);
  if (pccc) { draft.pccc = pccc[0].replace(/[\s-]/g, '').toUpperCase(); mark('통관부호'); }

  const amount = AMOUNT.exec(values.amount ?? '');
  if (amount) {
    const number = Number((amount[1] ?? '').replace(/,/g, ''));
    if (number > 0) { draft.saleAmountKrw = number; mark('결제금액'); }
  }

  // Unlabelled order-code shaped strings ("2026-1203-0001") — offered, not applied.
  const candidates = [...new Set(
    (text.match(/\b\d{4}-?\d{3,4}-?\d{2,6}\b/g) ?? [])
      .map(value => value.replace(/[^0-9-]/g, ''))
      .filter(value => value.replace(/[^0-9]/g, '').length >= 8),
  )];
  const only = candidates[0];
  if (!draft.orderCode && candidates.length === 1 && only) {
    draft.orderCode = only;
    mark('주문번호');
  }

  return { draft, found, candidates };
}
