// The four channel drafts are checked for the things that would embarrass the
// seller: a missing link, a Threads post over 500 characters, a B2B mail without
// the 견적서·거래명세서 line, and a number or company name the tool invented.
import { describe, expect, it } from 'vitest';
import {
  MARKETING_SAMPLE,
  buildHashtags,
  buildMarketingPack,
  charCount,
  overLimit,
  type MarketingInput,
} from './agencyMarketingCopy.js';

const base: MarketingInput = {
  productName: '바닥 안전 테이프 6롤 세트',
  points: ['미끄럼 방지 접착력', '6롤 묶음이라 넓은 현장도 한 번에', '4.8cm 폭이라 모서리까지 감기 편함'],
  target: 'b2b',
  freeLink: 'https://litt.ly/skypland',
  paidLink: 'https://smartstore.naver.com/example',
  category: '산업안전',
};

const body = (input: MarketingInput, id: string) =>
  buildMarketingPack(input).channels.find(channel => channel.id === id)!.body;

describe('buildMarketingPack', () => {
  it('returns all four channels, in the order the brief lists them', () => {
    const pack = buildMarketingPack(base);
    expect(pack.channels.map(channel => channel.id)).toEqual(['threads', 'instagram', 'blog', 'b2b']);
  });

  it('writes a 3–4 line Threads hook with the product link', () => {
    const threads = body(base, 'threads');
    const lines = threads.split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(threads).toContain(base.productName);
    expect(threads).toContain(base.paidLink);
    expect(threads).toContain('?'); // 질문형 훅
  });

  it('keeps the Threads draft inside the 500 character limit', () => {
    const threads = buildMarketingPack(base).channels.find(channel => channel.id === 'threads')!;
    expect(charCount(threads.body)).toBeLessThanOrEqual(500);
    expect(overLimit(threads)).toBe(false);
  });

  it('builds a cover plus four carousel slides', () => {
    const instagram = body(base, 'instagram');
    expect(instagram).toContain('1장');
    expect(instagram).toContain('4장');
    expect(instagram).toContain(base.points[2]);
    expect(instagram).toContain(base.freeLink);
  });

  it('builds a blog structure with numbered subheads', () => {
    const blog = body(base, 'blog');
    expect(blog).toContain('## 1.');
    expect(blog).toContain('## 5.');
    for (const point of base.points) expect(blog).toContain(point);
  });

  it('puts the 견적서·거래명세서 promise in the B2B message and mail', () => {
    const b2b = body(base, 'b2b');
    expect(b2b).toContain('문자용');
    expect(b2b).toContain('메일용');
    expect(b2b).toContain('견적서');
    expect(b2b).toContain('거래명세서');
    expect(b2b).toContain('당일 발행');
    expect(b2b).toContain('세금계산서');
  });

  it('leaves the facts only the seller knows as placeholders instead of inventing them', () => {
    const b2b = body(base, 'b2b');
    expect(b2b).toContain('[회사명]');
    expect(b2b).toContain('[수량]');
    expect(b2b).toContain('[납기]');
    expect(b2b).toContain('[연락처]');
    // No phone number, price or date may appear out of nowhere.
    expect(b2b).not.toMatch(/01[016789]-?\d{3,4}-?\d{4}/);
    expect(b2b).not.toMatch(/\d{2,3},\d{3}\s*원/);
  });

  it('still produces usable copy when points and links are empty', () => {
    const empty = buildMarketingPack({ productName: '', points: ['', '', ''], target: 'general', freeLink: '', paidLink: '' });
    for (const channel of empty.channels) {
      expect(channel.body.trim().length).toBeGreaterThan(20);
      expect(channel.body).not.toContain('undefined');
      expect(channel.body).not.toContain('{product}');
    }
  });

  it('switches the lead when the target is a general buyer', () => {
    const b2b = body(base, 'threads');
    const general = body({ ...base, target: 'general' }, 'threads');
    expect(b2b).not.toBe(general);
    expect(general).toContain('댓글');
  });

  it('prefers the paid link but falls back to the free one', () => {
    const paidOnly = body({ ...base, freeLink: '' }, 'threads');
    expect(paidOnly).toContain(base.paidLink);
    const freeOnly = body({ ...base, paidLink: '' }, 'threads');
    expect(freeOnly).toContain(base.freeLink);
  });
});

describe('hashtags', () => {
  it('keeps a dozen at most and drops duplicates', () => {
    const tags = buildHashtags(base);
    expect(tags.length).toBeGreaterThan(4);
    expect(tags.length).toBeLessThanOrEqual(12);
    expect(new Set(tags).size).toBe(tags.length);
    expect(tags.every(tag => tag.startsWith('#') && tag.length > 1)).toBe(true);
  });

  it('uses the B2B set for a B2B target and the shop set for a general one', () => {
    expect(buildHashtags(base)).toContain('#B2B납품');
    expect(buildHashtags({ ...base, target: 'general' })).toContain('#스마트스토어');
  });

  it('takes words from the product name and category', () => {
    const tags = buildHashtags(base);
    expect(tags.some(tag => tag.includes('테이프'))).toBe(true);
    expect(tags).toContain('#산업안전');
  });
});

describe('the sample', () => {
  it('renders without a placeholder leak', () => {
    for (const channel of buildMarketingPack(MARKETING_SAMPLE).channels) {
      expect(channel.body).toContain('바닥 안전 테이프');
      expect(channel.body).not.toContain('[대괄호]');
    }
  });
});
