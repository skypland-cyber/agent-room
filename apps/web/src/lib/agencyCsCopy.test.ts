// The three CS messages: what they must contain, and what they must never invent.
import { describe, expect, it } from 'vitest';
import {
  pcccGuideMessage,
  returnAndDelayMessage,
  sourcingInquiryChinese,
  sourcingInquiryKorean,
} from './agencyCsCopy.js';

describe('개인통관고유부호 안내', () => {
  it('names the customer, the product and the exact missing input', () => {
    const text = pcccGuideMessage({
      customerName: '김하늘',
      productName: '샤워기 필터 세트',
      orderCode: '2026-1203-0001',
      reason: 'mismatch',
    });
    expect(text).toContain('김하늘 고객님');
    expect(text).toContain("'샤워기 필터 세트'");
    expect(text).toContain('2026-1203-0001');
    expect(text).toContain('주문자 이름과 휴대폰번호');
    expect(text).toContain('P로 시작하는 13자리');
    expect(text).toContain('- 개인통관고유부호 (P + 12자리):');
  });

  it('says the reason that was chosen and nothing about the others', () => {
    const outdated = pcccGuideMessage({ reason: 'outdated' });
    expect(outdated).toContain('유니패스');
    expect(outdated).not.toContain('1회용');
    const temp = pcccGuideMessage({ reason: 'temp_auth' });
    expect(temp).toContain('1회용 인증');
    expect(temp).not.toContain('유니패스');
  });

  it('still reads as a message without a customer name', () => {
    expect(pcccGuideMessage({})).toMatch(/^안녕하세요\./);
  });
});

describe('1688 판매자 문의', () => {
  it('asks the four questions in Chinese with the product filled in', () => {
    const text = sourcingInquiryChinese({ productName: '샤워기 필터', optionName: '본품+리필6', quantity: 2 });
    expect(text).toContain('商品：샤워기 필터');
    expect(text).toContain('规格：본품+리필6');
    expect(text).toContain('数量：2件');
    expect(text).toContain('现在有现货吗');
    expect(text).toContain('完全一致');
    expect(text).toContain('实际重量');
    expect(text).toContain('包邮');
  });

  it('gives the Korean meaning of the same four questions', () => {
    const korean = sourcingInquiryKorean({ productName: '샤워기 필터', quantity: 1 });
    expect(korean).toContain('재고');
    expect(korean).toContain('호환');
    expect(korean).toContain('실제 중량');
    expect(korean).toContain('무료배송');
    expect(korean.split('\n')).toHaveLength(5);
  });
});

describe('반품비·배송 지연 안내', () => {
  it('writes the round-trip fee only when a number was given', () => {
    const withFee = returnAndDelayMessage({ productName: '배변패드', roundTripShippingKrw: 32_000 });
    expect(withFee).toContain('약 32,000원');
    const withoutFee = returnAndDelayMessage({ productName: '배변패드' });
    expect(withoutFee).toContain('견적 확인 후');
    expect(withoutFee).not.toMatch(/\d{2,3},\d{3}원/);
  });

  it('carries the tracking number, or says it will follow', () => {
    expect(returnAndDelayMessage({ trackingNo: 'CJ1234567890' })).toContain('CJ1234567890');
    expect(returnAndDelayMessage({})).toContain('송장번호는 발급되는 대로');
  });

  it('can send only the half that applies', () => {
    const onlyReturn = returnAndDelayMessage({ kind: 'return', roundTripShippingKrw: 30_000 });
    expect(onlyReturn).toContain('[단순변심 반품 안내]');
    expect(onlyReturn).not.toContain('[해외배송 지연 안내]');
    const onlyDelay = returnAndDelayMessage({ kind: 'delay', delayDays: 3 });
    expect(onlyDelay).toContain('3일가량');
    expect(onlyDelay).not.toContain('[단순변심 반품 안내]');
  });
});
