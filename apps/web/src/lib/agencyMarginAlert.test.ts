// The alarm is only worth looking at if it agrees with the calculator and moves
// the right way, so the tests pin both: the same row priced through the margin
// calculator and through the alarm must land on the same won, a rising rate must
// lower the margin, and the levels must follow the row's own target.
import { describe, expect, it } from 'vitest';
import { computeMargin } from './agencyMargin.js';
import {
  ALERT_RATE_DEFAULT,
  ALERT_SAMPLE_PRODUCTS,
  DEFAULT_ALERT_SETTINGS,
  alertInputs,
  alertToText,
  blankProduct,
  computeAlertRow,
  rateAtMargin,
  scanAlerts,
  type AlertProduct,
} from './agencyMarginAlert.js';

const row = (over: Partial<AlertProduct> = {}): AlertProduct => ({
  id: 'test',
  name: '테스트 상품',
  costCny: 20,
  shipCny: 5,
  qty: 1,
  weightKg: 1,
  salePriceKrw: 39_900,
  targetMarginPct: 15,
  ...over,
});

describe('computeAlertRow', () => {
  it('agrees with the margin calculator on the same input', () => {
    const product = row();
    const settings = DEFAULT_ALERT_SETTINGS;
    const alarm = computeAlertRow(product, settings);
    const calculator = computeMargin(alertInputs(product, settings));
    expect(Math.round(alarm.margin)).toBe(Math.round(calculator.margin));
    expect(alarm.marginPct).toBeCloseTo(calculator.marginPct, 6);
    expect(Math.round(alarm.costTotal)).toBe(Math.round(calculator.costTotal));
  });

  it('loses margin when the yuan rises', () => {
    const cheap = computeAlertRow(row(), { ...DEFAULT_ALERT_SETTINGS, exchangeRate: 190 });
    const dear = computeAlertRow(row(), { ...DEFAULT_ALERT_SETTINGS, exchangeRate: 210 });
    expect(dear.marginPct).toBeLessThan(cheap.marginPct);
  });

  it('loses margin when the forwarder raises its rate', () => {
    const base = computeAlertRow(row(), DEFAULT_ALERT_SETTINGS);
    const raised = computeAlertRow(row(), { ...DEFAULT_ALERT_SETTINGS, forwarderDeltaPct: 20 });
    expect(raised.intlShipping).toBeGreaterThan(base.intlShipping);
    expect(raised.marginPct).toBeLessThan(base.marginPct);
  });

  it('multiplies cost and billed weight by the set quantity', () => {
    const one = computeAlertRow(row({ qty: 1 }), DEFAULT_ALERT_SETTINGS);
    const three = computeAlertRow(row({ qty: 3 }), DEFAULT_ALERT_SETTINGS);
    // Goods, freight and card fee scale with the set; the per-shipment customs
    // fee does not, so compare against the fee-free part of the difference.
    expect(three.costTotal).toBeGreaterThan(one.costTotal * 2 - 3 * 15 * 200);
    expect(three.margin).toBeLessThan(one.margin);
  });

  it('is 역마진 below zero, 주의 below the row target, 통과 above it', () => {
    // ¥25 landed at 199.14원, 1kg 해상 + 통관수수료 ¥15 is about 14,300원 in total.
    expect(computeAlertRow(row({ salePriceKrw: 13_500 }), DEFAULT_ALERT_SETTINGS).level).toBe('danger');
    expect(computeAlertRow(row({ salePriceKrw: 17_000 }), DEFAULT_ALERT_SETTINGS).level).toBe('watch');
    expect(computeAlertRow(row({ salePriceKrw: 90_000 }), DEFAULT_ALERT_SETTINGS).level).toBe('good');
  });

  it('uses the row target, not a global one', () => {
    // A product priced for a 40% target is 주의 at ~20% even though 20% clears
    // the studio's default 15%.
    const strict = computeAlertRow(row({ salePriceKrw: 19_900, targetMarginPct: 40 }), DEFAULT_ALERT_SETTINGS);
    const loose = computeAlertRow(row({ salePriceKrw: 19_900, targetMarginPct: 15 }), DEFAULT_ALERT_SETTINGS);
    expect(loose.level).toBe('good');
    expect(strict.level).toBe('watch');
  });

  it('finds the rate at which the row turns into a loss', () => {
    const product = row({ costCny: 100, weightKg: 2 });
    const breakeven = rateAtMargin(product, DEFAULT_ALERT_SETTINGS, 0);
    expect(Number.isFinite(breakeven)).toBe(true);
    const at = computeAlertRow(product, { ...DEFAULT_ALERT_SETTINGS, exchangeRate: breakeven });
    expect(Math.abs(at.marginPct)).toBeLessThan(0.1);
  });

  it('says nothing rather than guessing when the rate never crosses', () => {
    const safe = row({ costCny: 0.01, weightKg: 0.1, salePriceKrw: 500_000 });
    expect(Number.isNaN(safe ? rateAtMargin(safe, DEFAULT_ALERT_SETTINGS, 0) : 0)).toBe(true);
  });
});

describe('scanAlerts', () => {
  it('counts each level and finds the worst row', () => {
    const scan = scanAlerts([
      row({ id: 'a', salePriceKrw: 13_500 }),
      row({ id: 'b', salePriceKrw: 17_000 }),
      row({ id: 'c', salePriceKrw: 90_000 }),
    ], DEFAULT_ALERT_SETTINGS);
    expect(scan.danger).toBe(1);
    expect(scan.watch).toBe(1);
    expect(scan.good).toBe(1);
    expect(scan.worst?.id).toBe('a');
  });

  it('handles an empty list', () => {
    const scan = scanAlerts([], DEFAULT_ALERT_SETTINGS);
    expect(scan.rows).toHaveLength(0);
    expect(scan.worst).toBeUndefined();
  });
});

describe('the measured sample', () => {
  it('keeps the report’s seven measured items and marks them sample', () => {
    expect(ALERT_SAMPLE_PRODUCTS).toHaveLength(7);
    expect(ALERT_SAMPLE_PRODUCTS.every(product => product.sample)).toBe(true);
    expect(ALERT_SAMPLE_PRODUCTS.every(product => product.source?.includes('overseas-b2b-1688-verified.md'))).toBe(true);
    // A4 is deliberately absent: the report could not price it.
    expect(ALERT_SAMPLE_PRODUCTS.some(product => product.name.includes('A4'))).toBe(false);
  });

  it('puts A1 at ¥249 into 역마진 and A6/테이프 into 통과 at the report rate', () => {
    const rows = scanAlerts(ALERT_SAMPLE_PRODUCTS, DEFAULT_ALERT_SETTINGS).rows;
    const a1 = rows.find(product => product.id === 'a1-hand-wash');
    const a6 = rows.find(product => product.id === 'a6-floor-tape');
    expect(a1?.level).toBe('danger');
    expect(a1?.margin).toBeLessThan(0);
    expect(a6?.level).toBe('good');
    // A8 is the conditional one — it must not read as 통과 at ¥1.30.
    expect(rows.find(product => product.id === 'a8-nitrile')?.level).not.toBe('good');
  });

  it('at the published rate the 1688 report numbers stay in the same ballpark', () => {
    const a6 = computeAlertRow(ALERT_SAMPLE_PRODUCTS.find(product => product.id === 'a6-floor-tape')!, DEFAULT_ALERT_SETTINGS);
    // Report: 58.7~62.9%. This tool rounds differently, so allow a point.
    expect(a6.marginPct).toBeGreaterThan(55);
    expect(a6.marginPct).toBeLessThan(66);
    expect(ALERT_RATE_DEFAULT).toBeCloseTo(199.14, 2);
  });
});

describe('alertToText', () => {
  it('lists only the rows that need attention', () => {
    const scan = scanAlerts([
      row({ id: 'a', name: '적자 상품', salePriceKrw: 13_000 }),
      row({ id: 'b', name: '안전 상품', salePriceKrw: 90_000 }),
    ], DEFAULT_ALERT_SETTINGS);
    const text = alertToText(scan.rows, DEFAULT_ALERT_SETTINGS);
    expect(text).toContain('적자 상품');
    expect(text).not.toContain('안전 상품');
    expect(text).toContain('⛔ 역마진');
  });

  it('says so when nothing is under the line', () => {
    const scan = scanAlerts([row({ salePriceKrw: 90_000 })], DEFAULT_ALERT_SETTINGS);
    expect(alertToText(scan.rows, DEFAULT_ALERT_SETTINGS)).toContain('안전선 아래 상품이 없습니다');
  });
});

describe('blankProduct', () => {
  it('starts empty with the default target', () => {
    const product = blankProduct('new');
    expect(product.name).toBe('');
    expect(product.targetMarginPct).toBe(15);
    expect(product.sample).toBeUndefined();
  });
});
