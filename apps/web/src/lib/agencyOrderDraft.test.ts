// One pasted SmartStore order → a form draft. Only recognised fields are filled.
import { describe, expect, it } from 'vitest';
import { parseSmartStoreOrder } from './agencyOrderDraft.js';

const SMARTSTORE_COPY = [
  '주문번호',
  '2026-1203-0007',
  '주문일시 2026.12.03 14:22',
  '상품명 [본품+리필6] 샤워기 필터 세트',
  '수량 2개',
  '결제금액 79,800원',
  '주문자 김하늘',
  '수령인 김하늘 010-1234-5678',
  '개인통관고유부호 P 1234 5678 9012',
].join('\n');

describe('parseSmartStoreOrder', () => {
  it('reads the order code, product, option, quantity and money', () => {
    const { draft, found } = parseSmartStoreOrder(SMARTSTORE_COPY);
    expect(draft.orderCode).toBe('2026-1203-0007');
    expect(draft.productName).toBe('샤워기 필터 세트');
    expect(draft.optionName).toBe('본품+리필6');
    expect(draft.quantity).toBe(2);
    expect(draft.saleAmountKrw).toBe(79_800);
    expect(found).toEqual(expect.arrayContaining(['주문번호', '상품명', '옵션', '수량', '결제금액']));
  });

  it('keeps the phone out of the name and fixes the customs code', () => {
    const { draft } = parseSmartStoreOrder(SMARTSTORE_COPY);
    expect(draft.customerName).toBe('김하늘');
    expect(draft.customerPhone).toBe('010-1234-5678');
    expect(draft.pccc).toBe('P123456789012');
  });

  it('ignores a line that looks like a label but is another value', () => {
    const { draft } = parseSmartStoreOrder('상품명\n수량 1\n연락처 010-0000-0002');
    expect(draft.productName).toBeUndefined();
    expect(draft.quantity).toBe(1);
  });

  it('leaves everything empty for text it does not understand', () => {
    const { draft, found } = parseSmartStoreOrder('안녕하세요. 문의드립니다.');
    expect(draft).toEqual({});
    expect(found).toEqual([]);
  });

  it('offers an unlabelled order-number-shaped string as a candidate', () => {
    const { candidates, draft } = parseSmartStoreOrder('결제 완료 2026-1203-0019 감사합니다');
    expect(candidates).toContain('2026-1203-0019');
    expect(draft.orderCode).toBe('2026-1203-0019');
  });
});
