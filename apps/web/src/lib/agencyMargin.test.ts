// The numbers the studio must never get wrong.
//
// Three groups: the spec's own samples (A/B/C and the $180 duty case), the
// forwarder bracket rule, and the 04번 샤워기 필터 pilot recomputed two ways —
// with the 2026-12-02 published rate (what we would pay) and with the earlier
// flat per-kg table (what the sourcing report printed). If any of these drift,
// a price the boss approves is wrong.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INPUTS,
  FORWARDERS,
  billedWeight,
  bracketCharge,
  computeMargin,
  forwarderRate,
  roundToEnding,
  type AgencyInputs,
} from './agencyMargin.js';

const round = (value: number) => Math.round(value);

/** Common settings from the spec §4 table. */
const base: AgencyInputs = {
  ...DEFAULT_INPUTS,
  currency: 'USD',
  qty: 1,
  localShip: 0,
  localTaxPct: 0,
  forwarder: 'custom',
  intlShipMode: 'perKg',
  intlShipOverride: 3_500,
  weightKg: 0.8,
  exchangeRate: 1_450,
  fxBufferPct: 3,
  cardFeePct: 1.5,
  custShipFee: 0,
  npayPct: 1.947,
  sellFeePct: 3,
  refundPct: 3,
  adPct: 0,
  shipFrom: 'other',
  dutyBearer: 'customer',
};

describe('spec §4 samples', () => {
  // Freight is per-sample in the spec table (3,500 / 3,500 / 4,500).
  const samples = [
    { name: 'A', price: 18, freight: 3_500, selling: 39_000, cost: 30_786, margin: 5_115, pct: 13.1, bep: 33_444, target: 42_727, rec: 42_900 },
    { name: 'B', price: 25, freight: 3_500, selling: 59_000, cost: 41_398, margin: 12_913, pct: 21.9, bep: 44_971, target: 57_455, rec: 57_900 },
    { name: 'C', price: 42, freight: 4_500, selling: 89_000, cost: 68_168, margin: 13_759, pct: 15.5, bep: 74_053, target: 94_607, rec: 94_900 },
  ];

  for (const sample of samples) {
    it(`sample ${sample.name} matches the spec`, () => {
      const result = computeMargin({
        ...base,
        productPrice: sample.price,
        intlShipOverride: sample.freight,
        sellingPrice: sample.selling,
      });
      expect(round(result.costTotal)).toBe(sample.cost);
      // The spec's sheet subtracts a won-rounded cost; the engine keeps the exact
      // cost, so a margin may sit one won either side of the printed figure.
      expect(Math.abs(round(result.margin) - sample.margin)).toBeLessThanOrEqual(1);
      expect(Number(result.marginPct.toFixed(1))).toBe(sample.pct);
      expect(round(result.bep)).toBe(sample.bep);
      expect(Math.abs(round(result.targetPrice) - sample.target)).toBeLessThanOrEqual(1);
      expect(result.recommended).toBe(sample.rec);
      expect(result.dutyFree).toBe(true);
    });
  }

  it('charges duty, VAT and the 8% rate the way the spec example does', () => {
    // $180 goods + $15 freight, 8% duty, 1,450원/$ → 282,750 / 22,620 / 30,537.
    const result = computeMargin({
      ...base,
      productPrice: 180,
      intlShipOverride: 21_750,
      sellingPrice: 300_000,
    });
    expect(result.dutyFree).toBe(false);
    expect(round(result.customsValueKrw)).toBe(282_750);
    expect(round(result.duty)).toBe(22_620);
    expect(round(result.vat)).toBe(30_537);
    expect(round(result.dutyVat)).toBe(53_157);
    // The customer pays the tax, so it stays out of our cost.
    expect(round(result.costTotal)).toBe(round(result.productCost + result.cardFee + 21_750));
  });

  it('adds the duty to cost when we bear it', () => {
    const withUs = computeMargin({
      ...base,
      productPrice: 180,
      intlShipOverride: 21_750,
      sellingPrice: 300_000,
      dutyBearer: 'us',
    });
    expect(round(withUs.costTotal - (withUs.productCost + withUs.cardFee + 21_750))).toBe(53_157);
  });

  it('moves the duty-free limit to US$200 only for US shipments', () => {
    const fromUs = computeMargin({ ...base, productPrice: 180, shipFrom: 'US', sellingPrice: 300_000 });
    const fromCn = computeMargin({ ...base, productPrice: 180, shipFrom: 'CN', sellingPrice: 300_000 });
    expect(fromUs.dutyFreeLimitUsd).toBe(200);
    expect(fromUs.dutyFree).toBe(true);
    expect(fromCn.dutyFree).toBe(false);
  });
});

describe('forwarder bracket pricing', () => {
  const uniauc = forwarderRate('uniauc', 'sea');
  const ohmyzip = forwarderRate('ohmyzip', 'sea');

  it('charges the 1kg tier for a 0.8kg parcel', () => {
    expect(uniauc).toBeDefined();
    expect(billedWeight(uniauc!, 0.8)).toBe(1);
    expect(bracketCharge(uniauc!, 0.8)).toBe(4_461);
    expect(bracketCharge(uniauc!, 0.5)).toBe(4_064);
    expect(bracketCharge(uniauc!, 0.3)).toBe(4_064);
  });

  it('adds a half-kilo step beyond the last published tier', () => {
    expect(ohmyzip).toBeDefined();
    expect(bracketCharge(ohmyzip!, 0.8)).toBe(6_153);
    expect(bracketCharge(ohmyzip!, 1.5)).toBe(6_153 + 821);
    expect(bracketCharge(ohmyzip!, 2)).toBe(6_153 + 821 * 2);
  });

  it('quotes only rates that were actually published', () => {
    expect(FORWARDERS.uniauc.air).toBeUndefined();
    expect(FORWARDERS.iporter.air).toBeUndefined();
    expect(FORWARDERS.ohmyzip.sea?.tiers[0]?.krw).toBe(6_153);
  });
});

describe('04번 샤워기 필터 pilot (¥16.86 · 0.8kg · 45,900원)', () => {
  // 9.24(본품) + 2.52(리필 6) + 0.10(패킹) + 5.00(중국내 배송)
  const pilot: AgencyInputs = {
    ...DEFAULT_INPUTS,
    currency: 'CNY',
    productPrice: 16.86,
    localShip: 0,
    weightKg: 0.8,
    forwarder: 'uniauc',
    shipMode: 'sea',
    intlShipMode: 'bracket',
    sellingPrice: 45_900,
  };

  it('recomputes the shielding-margin table with the published 1kg rate', () => {
    const result = computeMargin(pilot);
    expect(round(result.intlShipping)).toBe(4_461);
    expect(round(result.costTotal)).toBe(8_076);
    expect(round(result.margin)).toBe(34_176);
    expect(Number(result.marginPct.toFixed(1))).toBe(74.5);
    expect(result.dutyFree).toBe(true); // ¥16.86 ≈ $2.4, far below $150
  });

  it('still reproduces work/pilot-shower-filter/margin-recalc.py in flat per-kg mode', () => {
    // margin-recalc.py: core×1.5% card + 0.8kg×4,461 + 2,000 기본료 = 원가 9,184.
    const legacy = computeMargin({ ...pilot, intlShipMode: 'perKg', perKg: 4_461, baseFee: 2_000 });
    expect(round(legacy.costTotal)).toBe(9_184);
    expect(round(legacy.margin)).toBe(33_069);
    expect(Number(legacy.marginPct.toFixed(1))).toBe(72.0);
    // The flat table's 기본료 2,000원 is the whole difference: 1,108원.
    const published = computeMargin(pilot);
    expect(round(legacy.costTotal - published.costTotal)).toBe(1_108);
  });

  it('applies the 5.63% SmartStore preset without going negative', () => {
    const general = computeMargin({ ...pilot, npayPct: 3.63, sellFeePct: 2 });
    expect(Number(general.commissionPct.toFixed(2))).toBe(5.63);
    expect(general.margin).toBeGreaterThan(0);
    expect(general.margin).toBeLessThan(computeMargin(pilot).margin);
  });

  it('warns when the margin falls under 15% and when the price is over $80', () => {
    const thin = computeMargin({ ...pilot, sellingPrice: 9_500 });
    expect(thin.warnings).toContain('marginBelow15');
    const expensive = computeMargin({ ...base, productPrice: 95, sellingPrice: 200_000 });
    expect(expensive.warnings).toContain('priceAbove80');
    const loss = computeMargin({ ...pilot, sellingPrice: 8_000 });
    expect(loss.warnings).toContain('negative');
  });

  it('reads the $80 warning in US$ so a ¥100 item does not trip it', () => {
    // ¥100 is about $14 at ¥7.07/$ — below the $80 headroom line.
    const cny = computeMargin({ ...pilot, productPrice: 100, sellingPrice: 45_900 });
    expect(round(cny.dutiableUsd)).toBe(14);
    expect(cny.warnings).not.toContain('priceAbove80');
    // The same goods value typed straight in US$ does trip it once it is past $80.
    const usd = computeMargin({ ...base, currency: 'USD', productPrice: 100, sellingPrice: 200_000 });
    expect(round(usd.dutiableUsd)).toBe(100);
    expect(usd.warnings).toContain('priceAbove80');
    // ¥600 ≈ $85 crosses the line too, so the check is the conversion, not the currency.
    const dearCny = computeMargin({ ...pilot, productPrice: 600, sellingPrice: 200_000 });
    expect(round(dearCny.dutiableUsd)).toBe(85);
    expect(dearCny.warnings).toContain('priceAbove80');
  });
});

describe('price ending', () => {
  it('rounds up to the requested ending', () => {
    expect(roundToEnding(42_727, 900)).toBe(42_900);
    expect(roundToEnding(57_455, 900)).toBe(57_900);
    expect(roundToEnding(42_900, 900)).toBe(42_900);
  });

  it('never returns a price below the one it was given', () => {
    // The bug the T-25 review caught: 42,950 used to come back as 42,900.
    expect(roundToEnding(42_950, 900)).toBe(43_900);
    expect(roundToEnding(43_000, 900)).toBe(43_900);
    expect(roundToEnding(1_000, 900)).toBe(1_900);
    for (const ending of [900, 500, 0]) {
      for (const price of [1, 999, 1_000, 1_001, 42_950, 43_000, 43_001, 99_999]) {
        const recommended = roundToEnding(price, ending);
        expect(recommended).toBeGreaterThanOrEqual(price);
        expect(recommended % 1_000).toBe(ending);
      }
    }
    expect(roundToEnding(Number.POSITIVE_INFINITY, 900)).toBe(Number.POSITIVE_INFINITY);
  });
});
