// The forwarder sheet: mapping, CSV encoding, and the validation that stops a
// bad row before it becomes a clearance failure.
import { describe, expect, it } from 'vitest';
import {
  OHMYZIP_TEMPLATE,
  exportSummary,
  parseOrderSheet,
  toCsv,
  toOhmyzipRows,
  validateOrder,
  validateOrders,
  type AgencyOrderLine,
} from './agencyExcelExport.js';

const order: AgencyOrderLine = {
  orderNo: '2026-1202-0001',
  recipientName: '홍길동',
  phone: '010-1234-5678',
  zipCode: '04524',
  address1: '서울시 중구 세종대로 110',
  address2: '101동 1203호',
  customsId: 'P123456789012',
  productNameKo: '샤워기 필터 세트',
  productNameEn: 'Shower Filter Set with 6 Refills',
  option: '본품+리필6',
  qty: 1,
  unitPriceUsd: 11.86,
  weightKg: 0.8,
  memo: '부재 시 문 앞',
};

describe('order → 오마이집 rows', () => {
  it('maps every documented column and keeps the customs ID upper-case', () => {
    const [row] = toOhmyzipRows([order]);
    expect(row).toBeDefined();
    expect(row?.recipientName).toBe('홍길동');
    expect(row?.zipCode).toBe('04524');
    expect(row?.customsId).toBe('P123456789012');
    expect(row?.unitPriceUsd).toBe('11.86');
    expect(row?.weightKg).toBe('0.80');
    expect(Object.keys(row ?? {})).toEqual(OHMYZIP_TEMPLATE.columns.map(column => column.key));
  });

  it('writes a BOM and quotes cells that need it', () => {
    const csv = toCsv(toOhmyzipRows([{ ...order, memo: '문 앞, "경비실" 불가' }]));
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"문 앞, ""경비실"" 불가"');
    const [header, body] = csv.replace('\uFEFF', '').split('\r\n');
    expect(header?.split(',')[0]).toBe('No');
    expect(body?.split(',')[1]).toBe('2026-1202-0001');
  });

  it('does not upload a row it cannot stand behind', () => {
    const issues = validateOrder(order);
    expect(issues).toHaveLength(0);

    const broken = validateOrder({ ...order, customsId: 'P1234', zipCode: '4524', phone: '123', productNameEn: '샤워기' });
    expect(broken.map(issue => issue.field).sort()).toEqual(['customsId', 'phone', 'productNameEn', 'zipCode']);
  });

  it('counts what is ready and which fields are missing', () => {
    const summary = exportSummary(validateOrders([order, { ...order, customsId: '' }]));
    expect(summary.total).toBe(2);
    expect(summary.ready).toBe(1);
    expect(summary.broken).toBe(1);
    expect(summary.missingFields).toEqual(['customsId']);
  });
});

describe('pasted order sheet', () => {
  it('reads a tab-separated export by header name', () => {
    const text = [
      '주문번호\t수취인명\t우편번호\t주소\t연락처\t개인통관고유부호\t영문상품명\t수량\t단가(USD)\t중량(kg)',
      '2026-1202-0002\t김철수\t06236\t서울시 강남구 테헤란로 1\t010-2222-3333\tP987654321098\tShower Filter Set\t1\t11.86\t0.8',
    ].join('\n');
    const [line] = parseOrderSheet(text);
    expect(line?.recipientName).toBe('김철수');
    expect(line?.customsId).toBe('P987654321098');
    expect(line?.qty).toBe(1);
    expect(line?.unitPriceUsd).toBeCloseTo(11.86);
    expect(validateOrder(line as AgencyOrderLine)).toHaveLength(0);
  });

  it('ignores headers it does not know instead of guessing', () => {
    const text = ['수취인명\t알수없는열', '김철수\t값'].join('\n');
    const [line] = parseOrderSheet(text);
    expect(line?.recipientName).toBe('김철수');
    expect(line?.orderNo).toBe('');
  });
});
