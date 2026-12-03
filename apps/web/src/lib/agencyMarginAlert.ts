// 환율·배대지 역마진 경보기 — the list that says which products stopped earning.
//
// The margin calculator answers "what does one product earn"; this answers "which
// of my twenty products is underwater after the rate moved". Both use the same
// engine (`computeMargin`) on purpose: two formulas for the same money is how a
// seller ends up approving a price that one screen says is fine and another says
// is a loss.
//
// What moves here is external and unarguable — 위안 환율 and the forwarder's
// published rate — so the screen takes exactly those two as sliders and leaves
// everything else on the row. The forwarder charge is re-bracketed from the
// published 오마이집 중국 해상 table for the row's weight, then shifted by the
// slider; the shift is applied to the whole freight, which is what a fuel
// surcharge or a rate change actually does.
//
// Levels are per row, not global: a product whose own target margin is 25% turns
// 주의 at 24%, because that is the number the seller set for that product.

import { DEFAULT_INPUTS, bracketCharge, computeMargin, forwarderRate, type AgencyInputs } from './agencyMargin.js';

export type AlertLevel = 'good' | 'watch' | 'danger';

export interface AlertProduct {
  id: string;
  name: string;
  /** 1688 단가, CNY per one unit (per set, not per piece). */
  costCny: number;
  /** 중국 내 배송비, CNY for the order. */
  shipCny: number;
  /** 수량(구성 개수). The cost and the freight multiply by this. */
  qty: number;
  weightKg: number;
  salePriceKrw: number;
  /** 이 상품에 설정한 안전 마진(%). */
  targetMarginPct: number;
  /** 가상 샘플이면 true — 화면에 `sample` 배지로 표시한다. */
  sample?: boolean;
  /** 어디서 읽은 값인지 (실측 리포트 날짜·URL 등). */
  source?: string;
  note?: string;
}

export interface AlertSettings {
  /** 원/CNY. */
  exchangeRate: number;
  /** 배대지 요율 변동(%). +10 = 10% 인상. */
  forwarderDeltaPct: number;
  /** 이 아래면 주의. 행별 targetMarginPct 가 있으면 그 값이 우선. */
  minMarginPct: number;
}

export interface AlertRow extends AlertProduct {
  margin: number;
  marginPct: number;
  costTotal: number;
  intlShipping: number;
  /** 이 가격 이상이어야 target margin 에 닿는다 (…900 끝수). */
  targetPrice: number;
  /** 환율이 여기까지 오면 이 상품은 0% — 그 위는 역마진. */
  breakevenRate: number;
  /** 환율이 여기까지 오면 target margin 아래로 내려간다. */
  targetRate: number;
  level: AlertLevel;
}

/**
 * 오마이집 중국(위해)센터 일반통관 상품수수료 — 해상 ¥15 / 항공 ¥5 per shipment
 * (2026-12-03 공시). The freight table is the transport charge only, so leaving
 * this out understates every row by about 3,000원; the verified report
 * (`overseas-b2b-1688-verified.md`) includes it, and matching the report is what
 * makes the sample rows recognizable.
 */
export const ALERT_CUSTOMS_FEE_CNY = 15;

export const ALERT_RATE_DEFAULT = 199.14;
export const ALERT_MIN_MARGIN_DEFAULT = 15;
export const ALERT_RATE_MIN = 170;
export const ALERT_RATE_MAX = 240;
export const ALERT_DELTA_MIN = -20;
export const ALERT_DELTA_MAX = 40;

export const DEFAULT_ALERT_SETTINGS: AlertSettings = {
  exchangeRate: ALERT_RATE_DEFAULT,
  forwarderDeltaPct: 0,
  minMarginPct: ALERT_MIN_MARGIN_DEFAULT,
};

/** The published rate the alarm charges freight from when nothing else is set. */
const FREIGHT_FORWARDER = 'ohmyzip';
const FREIGHT_MODE = 'sea';

/** Build the one calculator input this row describes at a given rate and freight shift. */
export function alertInputs(product: AlertProduct, settings: AlertSettings): AgencyInputs {
  const rate = forwarderRate(FREIGHT_FORWARDER, FREIGHT_MODE);
  const baseFreight = rate ? bracketCharge(rate, product.weightKg * Math.max(product.qty, 1)) : 0;
  // A rate change moves the transport charge, not the per-shipment customs fee.
  const freight = baseFreight * (1 + settings.forwarderDeltaPct / 100) + ALERT_CUSTOMS_FEE_CNY * settings.exchangeRate;

  // The engine reads `exchangeRate` as 원/달러 and divides by `cnyPerUsd` for a
  // CNY product (that is how the calculator's 1,450 field means 205원/¥), so a
  // 원/CNY slider has to be put back into the engine's own unit here.
  const usdKrw = settings.exchangeRate * (DEFAULT_INPUTS.cnyPerUsd || 7.07);

  return {
    ...DEFAULT_INPUTS,
    currency: 'CNY',
    productPrice: Math.max(product.costCny, 0),
    qty: Math.max(product.qty, 1),
    localShip: Math.max(product.shipCny, 0),
    localTaxPct: 0,
    weightKg: Math.max(product.weightKg * Math.max(product.qty, 1), 0),
    forwarder: FREIGHT_FORWARDER,
    shipMode: FREIGHT_MODE,
    intlShipMode: 'bracket',
    // The shifted freight goes in as an override so the bracket table is used for
    // the base and the slider is applied exactly once.
    intlShipOverride: Math.round(freight),
    exchangeRate: usdKrw,
    sellingPrice: Math.max(product.salePriceKrw, 0),
    custShipFee: 0,
    adPct: 0,
    shipFrom: 'CN',
    // 통관부담 = 고객 (all 7 measured items are under the US$150 limit, and a
    // seller who takes the duty on themselves should price it in the calculator).
    dutyBearer: 'customer',
    targetMarginPct: product.targetMarginPct,
  };
}

function levelOf(marginPct: number, margin: number, target: number): AlertLevel {
  if (margin < 0 || marginPct < 0) return 'danger';
  if (marginPct < target) return 'watch';
  return 'good';
}

/**
 * The rate at which this row's margin crosses `atPct`.
 *
 * Cost is linear in the rate (product, local freight, card fee, international
 * freight all scale with it), so a bisection over the slider's own range is both
 * exact enough and impossible to get subtly wrong. Returns NaN when the row
 * never crosses inside the range, so the UI shows “—” instead of an invented
 * number.
 */
export function rateAtMargin(product: AlertProduct, settings: AlertSettings, atPct: number): number {
  const marginAt = (rate: number) => computeMargin(alertInputs(product, { ...settings, exchangeRate: rate })).marginPct - atPct;
  let low = ALERT_RATE_MIN;
  let high = ALERT_RATE_MAX * 1.5;
  if (marginAt(low) < 0) return Number.NaN; // already under water at the floor
  if (marginAt(high) > 0) return Number.NaN; // never crosses in a plausible range
  for (let step = 0; step < 60; step += 1) {
    const mid = (low + high) / 2;
    if (marginAt(mid) > 0) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

export function computeAlertRow(product: AlertProduct, settings: AlertSettings): AlertRow {
  const result = computeMargin(alertInputs(product, settings));
  const target = product.targetMarginPct > 0 ? product.targetMarginPct : settings.minMarginPct;
  return {
    ...product,
    margin: result.margin,
    marginPct: result.marginPct,
    costTotal: result.costTotal,
    intlShipping: result.intlShipping,
    targetPrice: result.targetPrice,
    breakevenRate: rateAtMargin(product, settings, 0),
    targetRate: rateAtMargin(product, settings, target),
    level: levelOf(result.marginPct, result.margin, target),
  };
};

/** Recompute every row and count what needs attention. */
export function scanAlerts(products: AlertProduct[], settings: AlertSettings): {
  rows: AlertRow[];
  danger: number;
  watch: number;
  good: number;
  sample: number;
  worst?: AlertRow;
} {
  const rows = products.map(product => computeAlertRow(product, settings));
  const danger = rows.filter(row => row.level === 'danger').length;
  const watch = rows.filter(row => row.level === 'watch').length;
  const sorted = [...rows].sort((a, b) => a.marginPct - b.marginPct);
  return {
    rows,
    danger,
    watch,
    good: rows.filter(row => row.level === 'good').length,
    sample: rows.filter(row => row.sample).length,
    worst: sorted[0],
  };
}

/**
 * The seven items measured on 2026-12-03 (`work/overseas-b2b-1688-verified.md`).
 *
 * These are the report's own inputs — 1688 단가, 중국내 배송비, 표기 중량, 판가 —
 * carried over as typed, with the report's 판정 left in the note. `A4` is absent
 * because the report could not price it (`보류`), and a made-up cost is worse than
 * a missing row. Margins are recomputed here, so a row may differ by a point from
 * the report's printed figure: the report used its own script's rounding.
 */
export const ALERT_SAMPLE_PRODUCTS: AlertProduct[] = [
  {
    id: 'a6-floor-tape',
    name: '바닥 안전 테이프 6롤 (A6)',
    costCny: 8.22,
    shipCny: 5.1,
    qty: 1,
    weightKg: 1.5,
    salePriceKrw: 36_900,
    targetMarginPct: 15,
    sample: true,
    source: 'overseas-b2b-1688-verified.md A6 · 2026-12-03 실측 (무게는 1.5kg 가정)',
    note: '실측 마진 58.7~62.9% (보고서)',
  },
  {
    id: 'a3-winter-kit',
    name: '겨울 현장 작업 키트 (A3)',
    costCny: 26.4,
    shipCny: 2.2,
    qty: 1,
    weightKg: 1.2,
    salePriceKrw: 39_900,
    targetMarginPct: 15,
    sample: true,
    source: 'overseas-b2b-1688-verified.md A3 · 2026-12-03 실측 (장갑 12켤레 기준)',
    note: '실측 마진 53.7% (부속 2종 미확인)',
  },
  {
    id: 'a2-tool-bag',
    name: '600D 공구백 3종 (A2)',
    costCny: 47.7,
    shipCny: 7.2,
    qty: 1,
    weightKg: 0.6,
    salePriceKrw: 45_900,
    targetMarginPct: 15,
    sample: true,
    source: 'overseas-b2b-1688-verified.md A2 · 2026-12-03 실측 (12+14+16인치)',
    note: '실측 마진 50.7%',
  },
  {
    id: 'a5-vest',
    name: '안전 반사 조끼 5벌 (A5)',
    costCny: 34.5,
    shipCny: 0,
    qty: 1,
    weightKg: 1.0,
    salePriceKrw: 39_900,
    targetMarginPct: 15,
    sample: true,
    source: 'overseas-b2b-1688-verified.md A5 · 2026-12-03 실측 (니트 ¥6.9 × 5벌)',
    note: '실측 마진 49.4%',
  },
  {
    id: 'a7-water-tank',
    name: '접이식 물탱크 50L (A7)',
    costCny: 78.7,
    shipCny: 0,
    qty: 1,
    weightKg: 1.35,
    salePriceKrw: 42_900,
    targetMarginPct: 15,
    sample: true,
    source: 'overseas-b2b-1688-verified.md A7 · 2026-12-03 실측 (50L 하한값)',
    note: '실측 마진 29.1% · 100L 단가 미확인',
  },
  {
    id: 'a8-nitrile',
    name: '니트릴 코팅 장갑 100켤레 (A8)',
    costCny: 130,
    shipCny: 0,
    qty: 1,
    weightKg: 4.2,
    salePriceKrw: 49_900,
    targetMarginPct: 15,
    sample: true,
    source: 'overseas-b2b-1688-verified.md A8 · 2026-12-03 실측 (42g ¥1.30 × 100)',
    note: '실측 마진 8.8% — 조건부(단가 협상 필요)',
  },
  {
    id: 'a1-hand-wash',
    name: '풋펌프 손세정 19L (A1, 리스트가 ¥249)',
    costCny: 249,
    shipCny: 20.4,
    qty: 1,
    weightKg: 6,
    salePriceKrw: 69_900,
    targetMarginPct: 15,
    sample: true,
    source: 'overseas-b2b-1688-verified.md A1 · 2026-12-03 실측 (리스트가 ¥249 · 부피무게 13.3kg 위험)',
    note: '실측 마진 −6.2% — 셀러 견적 전 착수 보류',
  },
];

/** One row for a product the seller adds by hand. Sample-free by default. */
export function blankProduct(id: string): AlertProduct {
  return {
    id,
    name: '',
    costCny: 0,
    shipCny: 0,
    qty: 1,
    weightKg: 0.5,
    salePriceKrw: 0,
    targetMarginPct: ALERT_MIN_MARGIN_DEFAULT,
  };
}

/** The alarm list as text, for pasting into a message to the boss. */
export function alertToText(rows: AlertRow[], settings: AlertSettings): string {
  const risky = rows.filter(row => row.level !== 'good');
  const header = `[역마진 경보] 환율 ${settings.exchangeRate.toFixed(2)}원/CNY · 배대지 ${settings.forwarderDeltaPct > 0 ? '+' : ''}${settings.forwarderDeltaPct}%`;
  if (risky.length === 0) return `${header}\n지금 기준으로 안전선 아래 상품이 없습니다.`;
  return [
    header,
    ...risky.map(row => `${row.level === 'danger' ? '⛔ 역마진' : '⚠ 주의'} ${row.name} — 마진 ${row.marginPct.toFixed(1)}% (${Math.round(row.margin).toLocaleString('ko-KR')}원) · 역마진 환율 ${Number.isFinite(row.breakevenRate) ? row.breakevenRate.toFixed(1) : '—'}원`),
  ].join('\n');
}
