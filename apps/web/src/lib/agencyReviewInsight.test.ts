// What the review analyser must not get wrong.
//
// Three things decide whether the seller can trust a bar: the parser reads the
// shapes sellers actually paste (CSV, TSV, one line per review), a review with two
// complaints is counted in both buckets, and a review that matches nothing is
// reported as 분류 불가 instead of being pushed into a bucket. The copy side is
// tested for the one thing that would be a lie: a measurement we never took.
import { describe, expect, it } from 'vitest';
import {
  PLAYBOOK,
  SAMPLE_REVIEWS,
  analyzeReviews,
  insightToText,
  labelOf,
  parseReviews,
  playbookFor,
} from './agencyReviewInsight.js';

describe('parseReviews', () => {
  it('reads one review per line', () => {
    const rows = parseReviews('배송이 늦어요\n사이즈가 작습니다\n\n');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ line: 1, rating: null, text: '배송이 늦어요' });
  });

  it('reads a quoted CSV with a rating column and skips the header', () => {
    const rows = parseReviews('별점,리뷰내용\n1,"포장이 찌그러져 왔어요"\n3,"구성품이 하나 빠졌습니다"');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ line: 2, rating: 1, text: '포장이 찌그러져 왔어요' });
    expect(rows[1]?.rating).toBe(3);
  });

  it('reads an Excel tab paste and keeps the longest cell as the body', () => {
    const rows = parseReviews('2026-12-01\t별로예요\t마감이 엉성하고 도색이 벗겨졌습니다');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe('마감이 엉성하고 도색이 벗겨졌습니다');
    expect(rows[0]?.rating).toBeNull();
  });

  it('understands a star rating written as text', () => {
    expect(parseReviews('★2\t두께가 얇아요')[0]?.rating).toBe(2);
    expect(parseReviews('3점,사이즈가 커요')[0]?.rating).toBe(3);
  });
});

describe('analyzeReviews', () => {
  const insight = analyzeReviews(SAMPLE_REVIEWS);

  it('counts every review and keeps the 1–3점 count', () => {
    expect(insight.total).toBe(17);
    expect(insight.rated).toBe(17);
    expect(insight.lowRated).toBe(16); // one 5-star review in the sample
  });

  it('puts the most frequent complaint first', () => {
    const labels = insight.buckets.filter(bucket => bucket.count > 0).map(bucket => bucket.type);
    expect(labels[0]).not.toBe('other');
    const counts = insight.buckets.filter(bucket => bucket.type !== 'other').map(bucket => bucket.count);
    expect([...counts].sort((a, b) => b - a)).toEqual(counts);
  });

  it('counts a review in every bucket it names', () => {
    // "가격은 괜찮은데 마감이 조금 아쉬워요. 사이즈도 생각보다 작습니다"
    const one = analyzeReviews('3,"가격은 괜찮은데 마감이 조금 아쉬워요. 사이즈도 생각보다 작습니다"');
    const byType = Object.fromEntries(one.buckets.map(bucket => [bucket.type, bucket.count]));
    expect(byType.size).toBe(1);
    expect(byType.finish).toBe(1);
    expect(one.other).toBe(0);
  });

  it('reports text it cannot classify instead of guessing', () => {
    const one = analyzeReviews('빠르게 잘 쓰고 있습니다');
    expect(one.other).toBe(1);
    expect(one.top).toBeUndefined();
    expect(one.buckets.find(bucket => bucket.type === 'other')?.ratio).toBe(100);
  });

  it('ranks the other bucket last whatever its count', () => {
    const one = analyzeReviews('빠르게 잘 쓰고 있습니다\n사이즈가 작아요');
    expect(one.buckets.at(-1)?.type).toBe('other');
  });

  it('shows the matched words, so a wrong call is visible', () => {
    const one = analyzeReviews('설명서가 없어서 조립을 못 했어요');
    const manual = one.buckets.find(bucket => bucket.type === 'manual');
    expect(manual?.hits).toContain('설명서');
  });

  it('returns an empty analysis for empty input rather than dividing by zero', () => {
    const empty = analyzeReviews('   ');
    expect(empty.total).toBe(0);
    expect(empty.buckets.every(bucket => bucket.ratio === 0)).toBe(true);
    expect(insightToText(empty)).toBe('');
  });
});

describe('playbook', () => {
  it('gives every complaint type a solution and a checklist', () => {
    for (const [type, entry] of Object.entries(PLAYBOOK)) {
      expect(entry.solution.length).toBeGreaterThan(20);
      expect(entry.checklist.length).toBeGreaterThanOrEqual(3);
      expect(entry.solution, type).toContain('{product}');
    }
  });

  it('fills the product name and leaves no placeholder behind', () => {
    const entry = playbookFor('size', '바닥 안전 테이프');
    expect(entry.solution).toContain('바닥 안전 테이프');
    expect(entry.solution).not.toContain('{product}');
    expect(entry.checklist.join(' ')).not.toContain('{product}');
  });

  it('never invents a measurement', () => {
    // A generated line may promise a rule ("1cm 이상 차이 시 교환") but must not
    // state a size, weight or price of a product we have not measured.
    for (const entry of Object.values(PLAYBOOK)) {
      expect(entry.solution).not.toMatch(/(가로|세로|높이|무게|중량|폭)\s*\d/);
      expect(entry.solution).not.toMatch(/[\d,]+\s*원/);
    }
  });
});

describe('insightToText', () => {
  it('carries the counts, the solution and the checklist', () => {
    const text = insightToText(analyzeReviews(SAMPLE_REVIEWS), '바닥 안전 테이프 6롤');
    expect(text).toContain('[경쟁사 불만 리뷰 분석] 바닥 안전 테이프 6롤');
    expect(text).toContain('리뷰 17건');
    expect(text).toContain('해결 문구');
    expect(text).toContain('대응 체크');
    expect(text).not.toContain('분류 불가');
  });

  it('has a Korean label for every bucket', () => {
    for (const type of ['size', 'finish', 'missing', 'manual', 'shipping', 'price', 'other'] as const) {
      expect(labelOf(type).length).toBeGreaterThan(1);
    }
  });
});
