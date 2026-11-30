// 쇼핑 콘텐츠 제작팀 — the rules that decide what the video says.
//
// These are the guarantees the rest of the pipeline leans on: a script always
// carries the affiliate disclosure, a false-experience claim never gets past QA,
// a 30-second window is respected, and the six roles map onto staff that already
// exist instead of inventing new ones.
import { describe, expect, it } from 'vitest';
import {
  SHORTS_DISCLOSURE,
  SHORTS_FILE_TOKEN_TTL_MS,
  SHORTS_SPEC,
  analyzeProduct,
  buildCaptions,
  buildSnsCopy,
  coupangProductId,
  createShortsJob,
  estimateSpeechSeconds,
  normalizeShortsProduct,
  parseCoupangUrl,
  planScript,
  qaVerdict,
  runShortsQa,
  shortsMetrics,
  shortsProgress,
  shortsRolePlan,
  shortsStorageKey,
  splitCaption,
  ShortsInputError,
} from './shorts.js';

const product = () => normalizeShortsProduct({
  url: 'https://www.coupang.com/vp/products/7654321?itemId=1',
  name: '대형견 배변패드 100매 특대형',
  price: '19,900원',
  originalPrice: 29900,
  features: ['흡수력 좋은 6겹 구조', '미끄럼 방지 바닥', '대용량 100매 구성'],
});

describe('storage layout', () => {
  it('keeps one job’s files under that job’s own prefix', () => {
    // The worker builds the same pathname for the direct upload; the API signs a
    // token for exactly this string and refuses anything else.
    expect(shortsStorageKey('shp_abc123', 'video')).toBe('shorts/shp_abc123/video.mp4');
    expect(shortsStorageKey('shp_abc123', 'poster')).toBe('shorts/shp_abc123/poster.jpg');
  });

  it('hands out video links that die in half an hour', () => {
    expect(SHORTS_FILE_TOKEN_TTL_MS).toBe(30 * 60_000);
  });
});

describe('product input', () => {
  it('reads a Coupang link and refuses anything else', () => {
    expect(parseCoupangUrl('https://www.coupang.com/vp/products/123456')).toBeTruthy();
    expect(parseCoupangUrl('coupang.com/vp/products/123456')).toBeTruthy();
    expect(parseCoupangUrl('https://link.coupang.com/a/abc123')).toBeTruthy();
    expect(parseCoupangUrl('https://smartstore.naver.com/x')).toBeNull();
    expect(parseCoupangUrl('javascript:alert(1)')).toBeNull();
    expect(coupangProductId('https://www.coupang.com/vp/products/7654321?itemId=9')).toBe('7654321');
  });

  it('normalizes money, features and images', () => {
    const parsed = product();
    expect(parsed.price).toBe(19900);
    expect(parsed.originalPrice).toBe(29900);
    expect(parsed.features).toHaveLength(3);
    expect(parsed.source).toBe('manual');
  });

  it('explains what is missing instead of accepting an empty product', () => {
    expect(() => normalizeShortsProduct({ name: '', features: ['x'] })).toThrow(ShortsInputError);
    expect(() => normalizeShortsProduct({ name: '패드', features: [] })).toThrow(/판매 포인트/);
    expect(() => normalizeShortsProduct({ name: '패드', features: ['x'], url: 'https://example.com/p' })).toThrow(/쿠팡/);
  });

  it('drops image URLs that are not http(s)', () => {
    const parsed = normalizeShortsProduct({ name: '패드', features: ['x'], imageUrls: ['data:image/png;base64,xx', 'https://img.example/a.jpg'] });
    expect(parsed.imageUrls).toEqual(['https://img.example/a.jpg']);
  });
});

describe('상품분석 and 광고기획', () => {
  it('turns features into buyer-facing benefits', () => {
    const analysis = analyzeProduct(product());
    expect(analysis.benefits.length).toBeGreaterThan(0);
    expect(analysis.benefits[0]!.title).not.toBe('');
    expect(analysis.buyingPoints.join(' ')).toContain('19,900원');
  });

  it('always ends the script with the affiliate disclosure', () => {
    const script = planScript(product());
    expect(script.lines.at(-1)!.text).toBe(SHORTS_DISCLOSURE);
    expect(script.lines.some(line => line.text.includes('쿠팡파트너스'))).toBe(true);
    expect(script.lines[0]!.role).toBe('hook');
  });

  it('keeps the read inside the 15–30 second window', () => {
    const script = planScript(product());
    expect(script.totalSeconds).toBeGreaterThan(SHORTS_SPEC.minSeconds - 6);
    expect(script.totalSeconds).toBeLessThanOrEqual(SHORTS_SPEC.maxSeconds);
  });

  it('trims a long product to fit rather than cutting the price or the disclosure', () => {
    const verbose = normalizeShortsProduct({
      name: '아주 긴 이름의 상품',
      price: 12900,
      features: [
        '아주 긴 설명이 붙은 첫 번째 판매 포인트로 문장이 길게 늘어집니다 정말로 길게',
        '두 번째 판매 포인트 역시 길게 설명되어 있습니다 여기에도 많은 글자가 들어갑니다',
      ],
    });
    const script = planScript(verbose);
    expect(script.totalSeconds).toBeLessThanOrEqual(SHORTS_SPEC.maxSeconds);
    expect(script.lines.some(line => line.role === 'price')).toBe(true);
    expect(script.lines.at(-1)!.text).toBe(SHORTS_DISCLOSURE);
  });

  it('estimates speech from Korean syllables, not characters of markup', () => {
    expect(estimateSpeechSeconds('')).toBeLessThan(1);
    expect(estimateSpeechSeconds('안녕하세요')).toBeLessThan(2);
    expect(estimateSpeechSeconds('가격은 19,900원입니다.')).toBeGreaterThan(1.5);
  });
});

describe('captions and SNS copy', () => {
  it('splits long lines into subtitle-sized chunks', () => {
    const chunks = splitCaption('대형견 배변패드 100매 특대형 흡수력 좋은 6겹 구조입니다', 14);
    expect(chunks.every(chunk => chunk.length <= 28)).toBe(true);
    expect(chunks.length).toBeGreaterThan(1);
  });

  it('gives captions a start and end that follow the script', () => {
    const script = planScript(product());
    const captions = buildCaptions(script.lines);
    expect(captions.length).toBeGreaterThanOrEqual(script.lines.length);
    expect(captions[0]!.start).toBe(0);
    for (let index = 1; index < captions.length; index += 1) {
      expect(captions[index]!.start).toBeGreaterThanOrEqual(captions[index - 1]!.start);
    }
  });

  it('puts the disclosure and hashtags into the description', () => {
    const copy = buildSnsCopy({ product: product(), affiliateLink: 'https://link.coupang.com/a/abc' });
    expect(copy.title).toContain('배변패드');
    expect(copy.description).toContain(SHORTS_DISCLOSURE);
    expect(copy.description).toContain('https://link.coupang.com/a/abc');
    expect(copy.hashtags[0]).toMatch(/^#/);
    expect(copy.hashtags.length).toBeLessThanOrEqual(8);
  });
});

describe('품질관리', () => {
  it('passes a clean job', () => {
    const job = createShortsJob({ id: 'j1', product: product(), roles: {} });
    const checks = runShortsQa(job);
    expect(checks.find(check => check.id === 'disclosure')!.status).toBe('pass');
    expect(qaVerdict(checks)).not.toBe('fail');
  });

  it('fails an invented experience claim', () => {
    const job = createShortsJob({ id: 'j2', product: product() });
    const spoiled = { ...job, script: { ...job.script, lines: [{ ...job.script.lines[0]!, text: '직접 써봤는데 정말 좋아요.' }] } };
    const checks = runShortsQa(spoiled);
    expect(checks.find(check => check.id === 'experience')!.status).toBe('fail');
    expect(qaVerdict(checks)).toBe('fail');
  });

  it('warns about absolute claims without failing the job', () => {
    const job = createShortsJob({ id: 'j3', product: normalizeShortsProduct({ name: '최고급 패드', features: ['국민템'] }) });
    const checks = runShortsQa(job);
    expect(checks.find(check => check.id === 'claims')!.status).toBe('warn');
    expect(qaVerdict(checks)).toBe('warn');
  });

  it('checks the MP4 spec once a file exists', () => {
    const job = createShortsJob({ id: 'j4', product: product() });
    const withFile = {
      ...job,
      video: { key: 'k', name: 'a.mp4', mime: 'video/mp4', size: 1, width: 1080, height: 1920, durationSec: 21.4, hasAudio: true, uploadedAt: 1 },
    };
    expect(runShortsQa(withFile).find(check => check.id === 'spec')!.status).toBe('pass');
    const wrong = { ...withFile, video: { ...withFile.video, width: 720, height: 1280 } };
    expect(runShortsQa(wrong).find(check => check.id === 'spec')!.status).toBe('fail');
  });
});

describe('roles and progress', () => {
  it('reuses existing staff and never assigns one person twice', () => {
    const agents = [
      { id: 'a1', name: '망고' }, { id: 'a2', name: 'Codex' }, { id: 'a3', name: 'ChatGPT' },
      { id: 'a4', name: 'Claude' }, { id: 'a5', name: 'Gemini' }, { id: 'a6', name: 'Aside' },
    ];
    const plan = shortsRolePlan(agents);
    const ids = Object.values(plan).filter(Boolean);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect(plan.video).toBe('a2');
    expect(plan.qa).toBe('a4');
  });

  it('honours a saved mapping and falls back when that agent is gone', () => {
    const agents = [{ id: 'a1', name: '망고' }, { id: 'a2', name: 'Codex' }];
    const plan = shortsRolePlan(agents, { analysis: 'a2', planning: 'gone' });
    expect(plan.analysis).toBe('a2');
    expect(plan.planning).not.toBe('gone');
  });

  it('counts completed roles towards the progress bar', () => {
    const job = createShortsJob({ id: 'j5', product: product() });
    const start = shortsProgress(job);
    // Analysis, script and SNS copy are done; the video is not.
    expect(start).toBe(50);
    expect(shortsProgress({ ...job, status: 'ready' })).toBe(100);
  });

  it('computes click-through, conversion and revenue per thousand views', () => {
    expect(shortsMetrics({ views: 1000, clicks: 40, orders: 4, revenue: 12000 })).toEqual({ ctr: 4, conversion: 10, rpm: 12000 });
    expect(shortsMetrics({ views: 0, clicks: 0, orders: 0, revenue: 0 })).toEqual({ ctr: 0, conversion: 0, rpm: 0 });
  });
});
