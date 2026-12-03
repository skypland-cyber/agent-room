// 광고비 효율 판정의 계산과 CSV 읽기 — the numbers a keep/off decision rests on.
//
// These pin the three thresholds and the two arithmetic identities, so a later
// \"tweak\" to the 1.2 multiplier or to \"100 / 마진율\" fails a test instead of
// quietly changing which campaigns the boss turns off.
import { describe, expect, it } from 'vitest';
import {
  AGENCY_AD_INCREASE_MULTIPLIER,
  agencyAdDerived,
  agencyAdMetrics,
  agencyAdSummary,
  agencyAdVerdict,
  demoAgencyAdCampaigns,
  normalizeAgencyAdCampaign,
  normalizeStoredAgencyAdCampaign,
  parseAdCsvNumber,
  parseNaverAdCsv,
  type AgencyAdCampaign,
} from './agencyAds.js';
import { agencyFunnelDerived, emptyAgencyFunnelBook, normalizeAgencyFunnelBook } from './agencyFunnel.js';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

function row(overrides: Partial<AgencyAdCampaign> = {}): AgencyAdCampaign {
  return {
    id: 'ad-1',
    productName: '차량용 무선 충전 거치대',
    campaignName: '충전거치대_핵심키워드',
    adSpend: 200_000,
    adRevenue: 1_000_000,
    marginPct: 30,
    isDemo: false,
    source: 'manual',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('ad efficiency arithmetic', () => {
  it('computes real ROAS, break-even ROAS and net profit from the three inputs', () => {
    const metrics = agencyAdMetrics(row());
    expect(metrics.roas).toBe(500);
    // 100 / 30 × 100 — the plan's formula, not 100/0.3.
    expect(metrics.breakEvenRoas).toBe(333.3);
    expect(metrics.grossProfit).toBe(300_000);
    expect(metrics.netProfit).toBe(100_000);
  });

  it('judges increase at 1.2× break-even, watch between, off below', () => {
    expect(AGENCY_AD_INCREASE_MULTIPLIER).toBe(1.2);
    // Break-even 333.3% → increase from 400%.
    expect(agencyAdVerdict(400, 333.3)).toBe('increase');
    expect(agencyAdVerdict(399.9, 333.3)).toBe('watch');
    expect(agencyAdVerdict(333.3, 333.3)).toBe('watch');
    expect(agencyAdVerdict(333.2, 333.3)).toBe('off');
    expect(agencyAdVerdict(0, 333.3)).toBe('off');
  });

  it('refuses to judge when the data needed is missing, not when money was lost', () => {
    expect(agencyAdMetrics(row({ adSpend: 0 })).verdict).toBe('unknown');
    expect(agencyAdMetrics(row({ marginPct: 0 })).verdict).toBe('unknown');
    // Spend with no revenue is the clearest OFF there is, not unknown.
    expect(agencyAdMetrics(row({ adRevenue: 0 })).verdict).toBe('off');
  });

  it('sums each scope on its own and weights ROAS by the money, not the rows', () => {
    const rows = [
      row({ id: 'a', adSpend: 100_000, adRevenue: 400_000, marginPct: 30 }),
      row({ id: 'b', adSpend: 300_000, adRevenue: 300_000, marginPct: 30 }),
      row({ id: 'c', adSpend: 50_000, adRevenue: 500_000, marginPct: 30, isDemo: true }),
    ];
    const derived = agencyAdDerived(rows, NOW);
    expect(derived.summary.real.total).toBe(2);
    expect(derived.summary.real.spend).toBe(400_000);
    expect(derived.summary.real.revenue).toBe(700_000);
    expect(derived.summary.real.roas).toBe(175);
    expect(derived.summary.real.verdicts).toMatchObject({ increase: 1, watch: 0, off: 1 });
    // The sample never leaks into the shop's totals.
    expect(derived.summary.demo.total).toBe(1);
    expect(derived.summary.demo.roas).toBe(1_000);
    expect(derived.rows.c?.verdict).toBe('increase');
  });

  it('keeps the sample rows stable and covering all three verdicts', () => {
    const demos = demoAgencyAdCampaigns(NOW);
    expect(demos).toHaveLength(5);
    expect(demos.every(item => item.isDemo)).toBe(true);
    const verdicts = demos.map(item => agencyAdMetrics(item).verdict);
    expect(verdicts).toContain('increase');
    expect(verdicts).toContain('watch');
    expect(verdicts).toContain('off');
    expect(demoAgencyAdCampaigns(NOW).map(item => item.id)).toEqual(demos.map(item => item.id));
  });

  it('clamps untrusted input and keeps the id and demo flag of an existing row', () => {
    const existing = row({ isDemo: true, createdAt: NOW - 1000 });
    const next = normalizeAgencyAdCampaign({
      id: 'ignored',
      campaignName: '  새 캠페인  ',
      adSpend: '-50',
      adRevenue: '12,000',
      marginPct: '180',
      isDemo: false,
    }, NOW, existing);
    expect(next.id).toBe(existing.id);
    expect(next.isDemo).toBe(true);
    expect(next.createdAt).toBe(existing.createdAt);
    expect(next.campaignName).toBe('새 캠페인');
    expect(next.adSpend).toBe(0);
    expect(next.adRevenue).toBe(12_000);
    expect(next.marginPct).toBe(100);
    expect(() => normalizeAgencyAdCampaign({}, NOW)).toThrow();
  });

  it('reads stored rows without moving their updatedAt', () => {
    const stored = normalizeStoredAgencyAdCampaign({ ...row(), updatedAt: NOW - 5_000 }, NOW);
    expect(stored?.updatedAt).toBe(NOW - 5_000);
    expect(normalizeStoredAgencyAdCampaign({ campaignName: '' }, NOW)).toBeNull();
  });
});

describe('NAVER search-ad CSV', () => {
  it('reads a tab-separated report pasted from Excel and sums the campaign lines', () => {
    const csv = [
      '캠페인\t광고그룹\t노출수\t클릭수\t총비용\t전환매출액',
      '충전거치대_핵심키워드\t거치대\t12,400\t310\t180,000\t1,250,000',
      '충전거치대_핵심키워드\t차량용\t3,100\t80\t20,000\t0',
      '가습기_미니\t가습기\t2,000\t40\t90,000\t240,000',
      '합계\t\t17,500\t430\t290,000\t1,490,000',
    ].join('\n');
    const result = parseNaverAdCsv(csv);
    expect(result.delimiter).toBe('\t');
    expect(result.rows).toHaveLength(2);
    const charger = result.rows.find(item => item.campaignName === '충전거치대_핵심키워드');
    expect(charger).toMatchObject({ adSpend: 200_000, adRevenue: 1_250_000, lines: 2 });
    // The total row is not a campaign.
    expect(result.skipped).toBe(1);
  });

  it('finds the header under report titles and honours quotes and commas', () => {
    const csv = [
      '네이버 검색광고 보고서',
      '계정: skypland / 기간: 2026-11-01 ~ 2026-11-30',
      '"캠페인","총비용(VAT포함)","전환매출액","마진율"',
      '"거치대, 차량용","180,000","1,250,000","32%"',
    ].join('\n');
    const result = parseNaverAdCsv(csv);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      campaignName: '거치대, 차량용',
      adSpend: 180_000,
      adRevenue: 1_250_000,
      marginPct: 32,
    });
  });

  it('uses the default margin when the report has no margin column', () => {
    const csv = '캠페인,총비용,전환매출액\n배변패드,150000,390000';
    const result = parseNaverAdCsv(csv, 22);
    expect(result.rows[0]?.marginPct).toBe(22);
    expect(result.warnings).toHaveLength(0);
  });

  it('says so instead of importing when the header cannot be read', () => {
    const result = parseNaverAdCsv('그냥 메모\n두 번째 줄');
    expect(result.rows).toHaveLength(0);
    expect(result.warnings[0]).toContain('헤더');
  });

  it('parses money and percent cells the way a report writes them', () => {
    expect(parseAdCsvNumber('1,234,567원')).toBe(1_234_567);
    expect(parseAdCsvNumber('₩180,000')).toBe(180_000);
    expect(parseAdCsvNumber('32.5%')).toBe(32.5);
    expect(parseAdCsvNumber('-')).toBe(0);
    expect(parseAdCsvNumber('')).toBe(0);
  });
});

describe('the funnel document carries the ad rows', () => {
  it('round-trips campaigns and derives both boards from one book', () => {
    const book = normalizeAgencyFunnelBook({
      revision: 3,
      products: [{ id: 'af-1', productName: '샤워기 필터', impressions: 1000, clicks: 40, orders: 2 }],
      campaigns: [{ ...row({ id: 'ad-9' }) }],
    }, NOW);
    expect(book.campaigns).toHaveLength(1);
    expect(book.products).toHaveLength(1);

    const derived = agencyFunnelDerived(book, NOW);
    expect(derived.ads.summary.real.total).toBe(1);
    expect(derived.ads.summary.real.roas).toBe(500);
    expect(derived.summary.real.total).toBe(1);
  });

  it('reads an older book without campaigns as an empty ad board', () => {
    const book = normalizeAgencyFunnelBook({ products: [] }, NOW);
    expect(book.campaigns).toEqual([]);
    expect(emptyAgencyFunnelBook().campaigns).toEqual([]);
  });

  it('keeps a campaign without a product name and drops one without any name', () => {
    const book = normalizeAgencyFunnelBook({
      campaigns: [
        { id: 'ad-1', campaignName: '이름만 있는 캠페인', adSpend: 10 },
        { id: 'ad-2', productName: '', campaignName: '' },
      ],
    }, NOW);
    expect(book.campaigns).toHaveLength(1);
    expect(book.campaigns[0]?.campaignName).toBe('이름만 있는 캠페인');
  });

  it('summarises a mixed account the way the board shows it', () => {
    const summary = agencyAdSummary([
      row({ id: 'a', adSpend: 100_000, adRevenue: 500_000, marginPct: 25 }),
      row({ id: 'b', adSpend: 100_000, adRevenue: 100_000, marginPct: 25 }),
    ]);
    expect(summary.spend).toBe(200_000);
    expect(summary.revenue).toBe(600_000);
    expect(summary.roas).toBe(300);
    expect(summary.marginPct).toBe(25);
    expect(summary.breakEvenRoas).toBe(400);
    expect(summary.netProfit).toBe(-50_000);
  });
});
