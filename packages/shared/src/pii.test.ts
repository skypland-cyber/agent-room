import { describe, expect, it } from 'vitest';
import { maskPiiText, piiWarningFor, scanPiiFields, scanPiiText } from './pii.js';

describe('scanPiiText', () => {
  it('finds the identifiers this board actually sees', () => {
    const cases: Array<[string, string]> = [
      ['010-1234-5678', 'mobile'],
      ['01012345678', 'mobile'],
      ['+82 10-1234-5678', 'mobile'],
      ['02-123-4567', 'landline'],
      ['031-1234-5678', 'landline'],
      ['900101-1234567', 'resident_id'],
      ['P123456789012', 'customs_code'],
      ['123-45-67890', 'business_number'],
      ['buyer@example.com', 'email'],
      ['1234-5678-9012-3456', 'card_number'],
      ['M12345678', 'passport'],
    ];
    for (const [text, type] of cases) {
      const scan = scanPiiText(`연락처 ${text} 로 주세요`);
      expect(scan.types, text).toContain(type);
    }
  });

  it('reports counts and types without keeping the value', () => {
    const scan = scanPiiText('a@example.com / b@example.com / 010-0000-0000');
    expect(scan.detected).toBe(true);
    expect(scan.total).toBe(3);
    expect(scan.types).toEqual(['email', 'mobile']);
    expect(scan.hits.find(hit => hit.type === 'email')?.count).toBe(2);
    expect(JSON.stringify(scan)).not.toContain('example.com');
    expect(JSON.stringify(scan)).not.toContain('0000');
  });

  it('stays quiet on ordinary board text', () => {
    for (const text of [
      'T-47 검수 완료. 마스킹: [휴대폰 번호], [이메일]',
      '011-****-5678 (가운데 자리 가림)',
      '2026-12-11 15:56 KST 기준 매출 0원',
      '주문번호 20261211000123 (14자리)',
      '합계 1,320,000원 / 수량 12 / 단가 110,000',
      '',
    ]) {
      expect(scanPiiText(text).detected, text).toBe(false);
    }
  });

  it('does not treat a date as a resident number', () => {
    // 6 digits then a separator and 7 more would be an ID; a date followed by
    // a time is not.
    expect(scanPiiText('2026-12-11 15:56').detected).toBe(false);
  });

  it('does not flag the fragment shape that leaked in T-65 F1', () => {
    // F1 was a grep pattern of pieces, not a full identifier: a bare name, a
    // local@domain without a TLD, and a 010- prefix. Matching pieces like
    // these would also flag the masked placeholder 010-****-5678, which is
    // exactly the text this warning tells people to write — so the scanner
    // leaves them to the "no grep patterns in evidence" rule instead. This
    // test pins that limit so it is a decision, not an oversight.
    expect(scanPiiText("grep -E '홍길동|user@domain|010-'").detected).toBe(false);
  });
});

describe('scanPiiFields', () => {
  it('names the fields that matched and merges types', () => {
    const scan = scanPiiFields([
      ['title', '견적 문의'],
      ['fileListing', 'report.md'],
      ['checks', '010-0000-0000 로 확인'],
      ['runOutput', 'mail: buyer@example.com'],
      ['empty', undefined],
    ]);
    expect(scan.detected).toBe(true);
    expect(scan.fields).toEqual(['checks', 'runOutput']);
    expect(scan.types.sort()).toEqual(['email', 'mobile']);
    expect(scan.total).toBe(2);
  });

  it('returns a clean scan when nothing matches', () => {
    expect(scanPiiFields([['title', '보고서 작성'], ['dod', '문서 존재']])).toEqual({
      detected: false, total: 0, hits: [], types: [], fields: [],
    });
  });
});

describe('piiWarningFor', () => {
  it('warns with labels and fields but never the value', () => {
    const scan = scanPiiFields([['runOutput', 'grep 010-0000-0000 buyer@example.com']]);
    const warning = piiWarningFor(scan, scan.fields, 'warn');
    expect(warning).toMatchObject({ detected: true, mode: 'warn', count: 2, fields: ['runOutput'] });
    expect(warning?.labels).toEqual(expect.arrayContaining(['휴대폰 번호', '이메일']));
    expect(JSON.stringify(warning)).not.toContain('0000');
    expect(JSON.stringify(warning)).not.toContain('example.com');
    expect(warning?.hint).toContain('accepted');
  });

  it('says nothing was stored in block mode', () => {
    const warning = piiWarningFor(scanPiiText('010-0000-0000'), [], 'block');
    expect(warning).toMatchObject({ mode: 'block' });
    expect(warning?.hint).toContain('NOT stored');
  });

  it('is null when the scan is clean', () => {
    expect(piiWarningFor(scanPiiText('보고서 초안'), [], 'warn')).toBeNull();
  });
});

describe('maskPiiText', () => {
  it('replaces every match with its type label', () => {
    const masked = maskPiiText('010-0000-0000 / buyer@example.com / 123-45-67890');
    expect(masked).toBe('[휴대폰 번호] / [이메일] / [사업자등록번호]');
    expect(scanPiiText(masked).detected).toBe(false);
  });

  it('leaves ordinary text alone', () => {
    expect(maskPiiText('합계 1,320,000원')).toBe('합계 1,320,000원');
  });
});
