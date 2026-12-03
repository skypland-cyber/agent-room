// 검색키워드 분석의 네 계산 — 조합, 50자 상품명, 금지어, 경쟁강도.
//
// The product-name limit and the three competition thresholds are the parts a
// seller will act on, so they are pinned here rather than left to the screen.
import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_TERMS,
  KEYWORD_GOLD_MAX,
  KEYWORD_NORMAL_MAX,
  SMARTSTORE_NAME_LIMIT,
  analyzeKeywordCompetition,
  buildKeywordCombos,
  buildProductNameSuggestions,
  keywordSourceStatus,
  scanForbiddenWords,
  splitKeywordTargets,
} from './keywordLab.js';

const length = (value: string): number => Array.from(value).length;

describe('keyword combinations', () => {
  it('splits targets on commas, slashes and line breaks, keeping inner spaces', () => {
    expect(splitKeywordTargets('공사현장, 작업용 / 사무실\n공사 현장')).toEqual([
      '공사현장', '작업용', '사무실', '공사 현장',
    ]);
    expect(splitKeywordTargets('')).toEqual([]);
  });

  it('builds one modifier set per target and drops duplicates', () => {
    const combos = buildKeywordCombos({ main: '작업장갑', targets: '공사현장, 작업장갑' });
    // The duplicate target adds nothing; one target still gets the full set.
    expect(combos).toHaveLength(8);
    expect(combos[0]).toMatchObject({ keyword: '공사현장 작업장갑', kind: 'core' });
    expect(combos.map(item => item.keyword)).toContain('공사현장 작업장갑 도매');
    // \"작업장갑 작업장갑\" must not appear.
    expect(combos.every(item => !item.keyword.includes('작업장갑 작업장갑'))).toBe(true);
    expect(new Set(combos.map(item => item.keyword)).size).toBe(combos.length);
  });

  it('still produces the main keyword alone when no target is given', () => {
    const combos = buildKeywordCombos({ main: '가습기', targets: '' });
    expect(combos[0]).toMatchObject({ keyword: '가습기', kind: 'core' });
    expect(combos.map(item => item.keyword)).toContain('가습기 사입');
  });

  it('returns nothing without a main keyword', () => {
    expect(buildKeywordCombos({ main: '  ', targets: '사무실' })).toEqual([]);
  });
});

describe('product names', () => {
  it('offers three distinct placements inside the 50-character rule', () => {
    const names = buildProductNameSuggestions({
      main: '작업장갑',
      target: '공사현장',
      feature: '10켤레',
      benefit: '가성비',
    });
    expect(names).toHaveLength(3);
    expect(names.map(item => item.id)).toEqual(['target-first', 'main-first', 'benefit']);
    for (const item of names) {
      expect(item.length).toBe(length(item.text));
      expect(item.length).toBeLessThanOrEqual(SMARTSTORE_NAME_LIMIT);
      expect(item.overLimit).toBe(false);
    }
    expect(new Set(names.map(item => item.text)).size).toBe(3);
    expect(names[0]?.text.startsWith('공사현장')).toBe(true);
    expect(names[1]?.text.startsWith('작업장갑')).toBe(true);
  });

  it('truncates instead of offering a name the shop would reject', () => {
    const long = '아주긴메인키워드'.repeat(6);
    const names = buildProductNameSuggestions({ main: long, target: '공사현장', feature: '10켤레' });
    expect(names.length).toBeGreaterThan(0);
    for (const item of names) expect(item.length).toBeLessThanOrEqual(SMARTSTORE_NAME_LIMIT);
  });

  it('counts spaces and Korean syllables as one character each', () => {
    const [first] = buildProductNameSuggestions({ main: '가습기', target: '사무실', feature: '300ml' });
    expect(first?.text).toBe('사무실 가습기 300ml');
    expect(first?.length).toBe(13);
  });
});

describe('forbidden and risky words', () => {
  it('blocks another brand and a counterfeit claim, and says why', () => {
    const scan = scanForbiddenWords('나이키 정품 운동화');
    expect(scan.level).toBe('block');
    expect(scan.hits.map(hit => hit.term)).toEqual(expect.arrayContaining(['나이키', '정품']));
    expect(scan.hits.find(hit => hit.term === '정품')?.reason).toContain('정품');
  });

  it('warns rather than blocks on a KC category word', () => {
    const scan = scanForbiddenWords('무선 충전 거치대');
    expect(scan.level).toBe('caution');
    expect(scan.hits.map(hit => hit.term)).toContain('충전');
  });

  it('flags exaggeration and leaves clean text alone', () => {
    expect(scanForbiddenWords('최고급 100% 만능').hits.map(hit => hit.term)).toEqual(
      expect.arrayContaining(['최고', '100%', '만능']),
    );
    expect(scanForbiddenWords('샤워기 필터 세트 10개입').level).toBe('safe');
  });

  it('reports each term once, in the order it appears', () => {
    const scan = scanForbiddenWords('정품 나이키 정품');
    expect(scan.hits.filter(hit => hit.term === '정품')).toHaveLength(1);
    expect(scan.hits[0]?.term).toBe('정품');
  });

  it('keeps a dictionary of entries with a reason each', () => {
    expect(FORBIDDEN_TERMS.length).toBeGreaterThan(40);
    for (const entry of FORBIDDEN_TERMS) {
      expect(entry.reason.length).toBeGreaterThan(10);
      expect(['block', 'caution']).toContain(entry.level);
    }
  });
});

describe('competition index', () => {
  it('grades at the documented thresholds', () => {
    expect(KEYWORD_GOLD_MAX).toBe(1);
    expect(KEYWORD_NORMAL_MAX).toBe(3);
    expect(analyzeKeywordCompetition({ productCount: 5_000, monthlySearches: 10_000 })).toMatchObject({ index: 0.5, grade: 'gold' });
    expect(analyzeKeywordCompetition({ productCount: 10_000, monthlySearches: 10_000 }).grade).toBe('gold');
    expect(analyzeKeywordCompetition({ productCount: 20_000, monthlySearches: 10_000 }).grade).toBe('normal');
    expect(analyzeKeywordCompetition({ productCount: 40_000, monthlySearches: 10_000 }).grade).toBe('red');
  });

  it('waits for both numbers instead of guessing', () => {
    expect(analyzeKeywordCompetition({ productCount: 100, monthlySearches: 0 })).toMatchObject({ index: 0, grade: 'unknown' });
    expect(analyzeKeywordCompetition({ productCount: 0, monthlySearches: 100 })).toMatchObject({ index: 0, grade: 'unknown' });
  });

  it('treats a keyword nobody searches as red even with almost no products', () => {
    const result = analyzeKeywordCompetition({ productCount: 10, monthlySearches: 50 });
    expect(result.grade).toBe('red');
    expect(result.advice).toContain('100회');
  });
});

describe('NAVER API readiness', () => {
  it('reports manual mode when nothing is configured, by name only', () => {
    const status = keywordSourceStatus({});
    expect(status.mode).toBe('manual');
    expect(status.missing).toContain('NAVER_DATALAB_CLIENT_ID');
    expect(status.missing).not.toContain(undefined as unknown as string);
  });

  it('reports partial when only one source is complete', () => {
    const status = keywordSourceStatus({ NAVER_DATALAB_CLIENT_ID: 'id', NAVER_DATALAB_CLIENT_SECRET: 'secret' });
    expect(status.datalab).toBe(true);
    expect(status.searchAd).toBe(false);
    expect(status.mode).toBe('partial');
    expect(status.missing).toContain('NAVER_AD_API_KEY');
  });

  it('reports api only when both sources are complete', () => {
    const status = keywordSourceStatus({
      NAVER_DATALAB_CLIENT_ID: 'id',
      NAVER_DATALAB_CLIENT_SECRET: 'secret',
      NAVER_AD_API_KEY: 'key',
      NAVER_AD_SECRET_KEY: 'secret',
      NAVER_AD_CUSTOMER_ID: '123',
    });
    expect(status.mode).toBe('api');
    expect(status.missing).toEqual([]);
  });

  it('does not count whitespace as a configured key', () => {
    expect(keywordSourceStatus({ NAVER_DATALAB_CLIENT_ID: '  ', NAVER_DATALAB_CLIENT_SECRET: 'x' }).datalab).toBe(false);
  });
});
