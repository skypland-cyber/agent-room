// The funnel board's judgement, tested where it lives: in the shared model.
//
// These tests pin the two things the boss will rely on — the CTR/CVR gates and
// the two clocks (2주 관찰, 1주 재관찰) — so a later "tweak" to a threshold is a
// deliberate change with a failing test, not a quiet drift.
import { describe, expect, it } from 'vitest';
import {
  AGENCY_MIN_IMPRESSIONS,
  agencyFunnelBottleneck,
  agencyFunnelDerived,
  agencyFunnelMetrics,
  agencyFunnelSummary,
  applyAgencyFunnelChange,
  demoAgencyFunnelProducts,
  emptyAgencyFunnelBook,
  funnelProductsInScope,
  normalizeAgencyFunnelProduct,
  normalizeSmartstoreUrl,
} from './agencyFunnel.js';
import type { AgencyFunnelProduct } from './agencyFunnel.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

function product(overrides: Partial<AgencyFunnelProduct> = {}): AgencyFunnelProduct {
  return {
    id: 'af-1',
    productName: '샤워기 필터 세트',
    registeredAt: NOW - 10 * DAY,
    isDemo: false,
    impressions: 1000,
    clicks: 40,
    orders: 2,
    status: 'observing',
    changes: [],
    createdAt: NOW - 10 * DAY,
    updatedAt: NOW - 10 * DAY,
    ...overrides,
  };
}

describe('agency funnel diagnosis', () => {
  it('calls under 100 impressions a lack of exposure rather than a bad image', () => {
    expect(agencyFunnelBottleneck(0, 0, 0)).toBe('no_exposure');
    expect(agencyFunnelBottleneck(AGENCY_MIN_IMPRESSIONS - 1, 20, 2)).toBe('no_exposure');
  });

  it('blames the representative image under 2% CTR', () => {
    expect(agencyFunnelBottleneck(1000, 19, 3)).toBe('thumbnail'); // 1.9%
    expect(agencyFunnelBottleneck(1000, 0, 0)).toBe('thumbnail');
  });

  it('blames the detail page and price when clicks arrive but under 1.5% buy', () => {
    expect(agencyFunnelBottleneck(1000, 40, 0)).toBe('detail'); // 4% CTR, 0% CVR
    expect(agencyFunnelBottleneck(1000, 40, 0)).toBe('detail');
  });

  it('calls a product at both gates good — the scale-up candidate', () => {
    expect(agencyFunnelBottleneck(1000, 20, 1)).toBe('good'); // 2% · 5%
    expect(agencyFunnelBottleneck(1000, 100, 2)).toBe('good'); // 10% · 2%
  });

  it('computes CTR and CVR from the stored numbers, with 0 instead of NaN', () => {
    const metrics = agencyFunnelMetrics(product(), NOW);
    expect(metrics.ctr).toBe(4);
    expect(metrics.cvr).toBe(5);
    expect(agencyFunnelMetrics(product({ impressions: 0, clicks: 0 }), NOW).ctr).toBe(0);
    expect(agencyFunnelMetrics(product({ clicks: 0, orders: 0 }), NOW).cvr).toBe(0);
  });

  it('raises the two-week flag only while the row is still observing', () => {
    const fresh = product({ registeredAt: NOW - 13 * DAY });
    const due = product({ registeredAt: NOW - 14 * DAY });
    const alreadyFixed = product({ registeredAt: NOW - 20 * DAY, status: 'reobserving' });
    expect(agencyFunnelMetrics(fresh, NOW).observationDue).toBe(false);
    expect(agencyFunnelMetrics(due, NOW).observationDue).toBe(true);
    expect(agencyFunnelMetrics(alreadyFixed, NOW).observationDue).toBe(false);
    expect(agencyFunnelMetrics(due, NOW).daysObserved).toBe(14);
  });
});

describe('recording one variable change', () => {
  it('appends exactly one variable and moves the row into re-observation', () => {
    const before = product({ status: 'needs_fix' });
    const after = applyAgencyFunnelChange(before, { variable: 'thumbnail', note: '흰 배경 단독컷' }, NOW);
    expect(after.changes).toHaveLength(1);
    expect(after.changes[0]).toMatchObject({ variable: 'thumbnail', note: '흰 배경 단독컷', at: NOW });
    expect(after.status).toBe('reobserving');
    expect(after.updatedAt).toBe(NOW);
  });

  it('keeps the history append-only and in time order', () => {
    const first = applyAgencyFunnelChange(product(), { variable: 'title', note: '키워드 교체' }, NOW - 8 * DAY);
    const second = applyAgencyFunnelChange(first, { variable: 'price', note: '2,000원 인하' }, NOW);
    expect(second.changes.map(change => change.variable)).toEqual(['title', 'price']);
  });

  it('refuses a change that does not name one of the four variables', () => {
    expect(() => applyAgencyFunnelChange(product(), { variable: 'everything', note: '' }, NOW)).toThrow(/변수/);
  });

  it('does not revive a dropped product by editing a variable', () => {
    const dropped = product({ status: 'dropped' });
    expect(applyAgencyFunnelChange(dropped, { variable: 'title', note: '' }, NOW).status).toBe('dropped');
  });

  it('flags the end of the one-week re-observation', () => {
    const changed = applyAgencyFunnelChange(product(), { variable: 'title', note: '' }, NOW - 7 * DAY);
    expect(agencyFunnelMetrics(changed, NOW).reobserveDue).toBe(true);
    const early = applyAgencyFunnelChange(product(), { variable: 'title', note: '' }, NOW - 6 * DAY);
    expect(agencyFunnelMetrics(early, NOW).reobserveDue).toBe(false);
  });
});

describe('normalising what the screen sends', () => {
  it('requires a product name and keeps the store-owned fields', () => {
    expect(() => normalizeAgencyFunnelProduct({}, NOW)).toThrow(/상품명/);
    const existing = product({ id: 'af-9', createdAt: NOW - 5 * DAY });
    const next = normalizeAgencyFunnelProduct({ id: 'other', productName: '새 이름' }, NOW, existing);
    expect(next.id).toBe('af-9');
    expect(next.createdAt).toBe(NOW - 5 * DAY);
    expect(next.productName).toBe('새 이름');
  });

  it('keeps only http(s) shop URLs', () => {
    expect(normalizeSmartstoreUrl('https://smartstore.naver.com/x')).toBe('https://smartstore.naver.com/x');
    expect(normalizeSmartstoreUrl('javascript:alert(1)')).toBe('');
    expect(normalizeSmartstoreUrl('smartstore.naver.com/x')).toBe('');
  });

  it('rounds the three counters and stamps the stats clock only when they moved', () => {
    const created = normalizeAgencyFunnelProduct({ productName: '상품', impressions: '120.4', clicks: -3, orders: 2 }, NOW);
    expect(created.impressions).toBe(120);
    expect(created.clicks).toBe(0);
    expect(created.orders).toBe(2);
    expect(created.lastUpdatedStatsAt).toBe(NOW);

    const untouched = normalizeAgencyFunnelProduct({ productName: '상품' }, NOW + DAY, created);
    expect(untouched.lastUpdatedStatsAt).toBe(NOW);
    const retyped = normalizeAgencyFunnelProduct({ impressions: 130 }, NOW + DAY, created);
    expect(retyped.lastUpdatedStatsAt).toBe(NOW + DAY);
  });

  it('cannot rewrite the change history through a full save', () => {
    const saved = applyAgencyFunnelChange(product(), { variable: 'title', note: '키워드 교체' }, NOW - 5 * DAY);
    const edited = normalizeAgencyFunnelProduct(
      { productName: '새 이름', changes: [{ at: NOW, variable: 'price', note: '지어낸 이력' }] },
      NOW,
      saved,
    );
    expect(edited.changes).toHaveLength(1);
    expect(edited.changes[0]!.variable).toBe('title');
  });

  it('cannot promote a sample row to a real one by saving it', () => {
    const demo = demoAgencyFunnelProducts(NOW)[0]!;
    const edited = normalizeAgencyFunnelProduct({ ...demo, isDemo: false, productName: '바뀐 이름' }, NOW, demo);
    expect(edited.isDemo).toBe(true);
  });
});

describe('summaries keep the shop and the simulation apart', () => {
  it('counts each verdict per scope and never adds the two together', () => {
    const real = [
      product({ id: 'r1', registeredAt: NOW - 16 * DAY }),                    // due, good
      product({ id: 'r2', impressions: 500, clicks: 5, orders: 0 }),          // thumbnail
      product({ id: 'r3', status: 'dropped', impressions: 10, clicks: 0, orders: 0 }),
    ];
    const products = [...real, ...demoAgencyFunnelProducts(NOW)];

    const realScope = agencyFunnelSummary(funnelProductsInScope(products, 'real'), NOW);
    expect(realScope.total).toBe(3);
    expect(realScope.dueForDiagnosis).toBe(1);
    expect(realScope.scaleUpCandidates).toBe(1);
    expect(realScope.dropped).toBe(1);
    expect(realScope.bottleneck).toEqual({ no_exposure: 1, thumbnail: 1, detail: 0, good: 1 });

    const demoScope = agencyFunnelSummary(funnelProductsInScope(products, 'demo'), NOW);
    expect(demoScope.total).toBe(6);

    const derived = agencyFunnelDerived({ ...emptyAgencyFunnelBook(), products }, NOW);
    expect(derived.summary.real.total).toBe(3);
    expect(derived.summary.demo.total).toBe(6);
    expect(Object.keys(derived.products)).toHaveLength(9);
    expect(derived.products.r2!.bottleneck).toBe('thumbnail');
  });

  it('sums the funnel itself, not just the rows', () => {
    const summary = agencyFunnelSummary([
      product({ id: 'a', impressions: 1000, clicks: 20, orders: 1 }),
      product({ id: 'b', impressions: 1000, clicks: 30, orders: 2 }),
    ], NOW);
    expect(summary.totals).toEqual({ impressions: 2000, clicks: 50, orders: 3 });
    expect(summary.ctr).toBe(2.5);
    expect(summary.cvr).toBe(6);
  });
});

describe('demo products', () => {
  it('walks every stage of the cycle at fixed, replaceable ids', () => {
    const demo = demoAgencyFunnelProducts(NOW);
    expect(demo).toHaveLength(6);
    expect(demo.every(row => row.isDemo)).toBe(true);
    expect(new Set(demo.map(row => row.id)).size).toBe(6);
    const statuses = demo.map(row => row.status);
    for (const status of ['observing', 'needs_fix', 'reobserving', 'scale_up', 'dropped']) {
      expect(statuses).toContain(status);
    }
    const rehearsing = demo.find(row => row.status === 'reobserving')!;
    expect(rehearsing.changes).toHaveLength(1);
    expect(rehearsing.changes[0]!.variable).toBe('thumbnail');
  });
});
