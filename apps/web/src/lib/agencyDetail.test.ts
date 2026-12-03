// The 9 blocks and the forwarder sheet are the two places where a missing line
// costs money after the sale, so the tests check the omissions, not the prose.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FAQ,
  buildDetailBlocks,
  buildDetailHtml,
  checkForbiddenWords,
  missingLegal,
  publishBlockers,
  type CompanyInfo,
  type DetailCopyInput,
} from './agencyDetail.js';

const company: CompanyInfo = {
  name: '주식회사 테스트',
  ceo: '박원배',
  address: '충북 충주시 호암동 1',
  tel: '1600-0000',
  bizNo: '123-45-67890',
  mailOrderNo: '2026-충주-0001',
};

const input: DetailCopyInput = {
  productName: '샤워기 필터 세트 (본품 + 리필 6개)',
  category: '욕실용품',
  promise: '',
  whyNeeded: '',
  specs: [
    { label: '연결 규격', value: 'G1/2 (4분)' },
    { label: '필터 등급', value: 'PP 5단' },
  ],
  components: '본품 1 + 리필 6 + 패킹 2',
  price: 45_900,
  custShipFee: 0,
  deliveryDays: '7~14일',
  dutyNote: '',
  returnPolicy: '',
  company,
  faq: DEFAULT_FAQ,
  kcNotice: '',
};

describe('9-block detail copy', () => {
  it('always produces the nine blocks in order', () => {
    const blocks = buildDetailBlocks(input);
    expect(blocks).toHaveLength(9);
    expect(blocks.map(block => block.no)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(blocks.map(block => block.key)).toEqual([
      'promise', 'why', 'spec', 'components', 'overseas', 'duty', 'returns', 'legal', 'faq',
    ]);
  });

  it('fills the promise and the why-block when they are left empty', () => {
    const [promise, why] = buildDetailBlocks(input);
    expect(promise?.body).toContain('본품 1 + 리필 6 + 패킹 2');
    expect(why?.body.length).toBeGreaterThan(20);
  });

  it('writes the duty sentence from the price when none is given', () => {
    const cheap = buildDetailBlocks(input)[5];
    expect(cheap?.body).toContain('목록통관');
    const dear = buildDetailBlocks({ ...input, price: 400_000 })[5];
    expect(dear?.body).toContain('관부가세가 부과');
  });

  it('names the country the parcel ships from, 중국 when it is left blank', () => {
    const passive = buildDetailBlocks(input)[4];
    expect(passive?.body).toContain('해외(중국)');
    const fromUs = buildDetailBlocks({ ...input, shipFromCountry: '미국' })[4];
    expect(fromUs?.body).toContain('해외(미국)');
    expect(fromUs?.body).not.toContain('중국');
    const custom = buildDetailBlocks({ ...input, shipFromCountry: '  ' })[4];
    expect(custom?.body).toContain('해외(중국)');
  });

  it('uses the US$200 duty-free limit for a US shipment and US$150 otherwise', () => {
    // 200,000원 is under $200 but over $150 at 1,450원/$.
    const fromUs = buildDetailBlocks({ ...input, price: 290_000, shipFromCountry: '미국' })[5];
    expect(fromUs?.body).toContain('US$200 이하');
    expect(fromUs?.body).toContain('목록통관');
    const fromCn = buildDetailBlocks({ ...input, price: 290_000 })[5];
    expect(fromCn?.body).toContain('US$150');
    expect(fromCn?.body).toContain('관부가세가 부과');
  });

  it('carries the table and FAQ styling inline, with no <style> block to strip', () => {
    const page = buildDetailHtml(input);
    expect(page).not.toContain('<style');
    expect(page).not.toContain('class="faq"');
    expect(page).toContain('border-bottom:1px solid #e7e5e4');
    // The spec table's label cell keeps its 34% column and muted colour inline.
    expect(page).toContain('<th style="width:34%');
    expect(page).toContain('<td style="border-bottom:1px solid #e7e5e4');
  });

  it('carries the legal notice into the page and the escape-safe HTML', () => {
    const page = buildDetailHtml(input);
    expect(page).toContain('통신판매업 신고번호');
    expect(page).toContain('2026-충주-0001');
    expect(page).toContain('샤워기 필터 세트');
    expect(page).toContain('<table');
  });

  it('escapes user text instead of rendering it', () => {
    const page = buildDetailHtml({ ...input, productName: '<script>alert(1)</script> 샤워기' });
    expect(page).not.toContain('<script>alert(1)</script>');
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('publish checks', () => {
  it('lists the disclosures that are still blank', () => {
    expect(missingLegal(company)).toHaveLength(0);
    expect(missingLegal({ ...company, bizNo: '', mailOrderNo: '  ' })).toEqual([
      '사업자등록번호',
      '통신판매업 신고번호',
    ]);
  });

  it('blocks a page with a blank disclosure or a forbidden word', () => {
    expect(publishBlockers(input)).toHaveLength(0);
    const blockers = publishBlockers({ ...input, company: { ...company, ceo: '' }, whyNeeded: '업계 최고 성능' });
    expect(blockers.join(' ')).toContain('법정 고지');
    expect(blockers.join(' ')).toContain('최고');
  });

  it('finds the regulatory words, not harmless ones', () => {
    expect(checkForbiddenWords('물을 100% 걸러줍니다').map(item => item.word)).toEqual(['100%']);
    expect(checkForbiddenWords('최상급 소재로 만들었습니다').map(item => item.word)).toEqual(['최상']);
    expect(checkForbiddenWords('깨끗하게 걸러주는 필터')).toHaveLength(0);
  });
});
