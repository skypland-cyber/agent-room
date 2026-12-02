// The margin engine behind the purchasing-agency studio (/office → 구매대행 스튜디오).
//
// Every formula below is transcribed from
// `work/overseas-purchasing-margin-calculator-spec.md` §3, and the three §4
// samples are asserted in `agencyMargin.test.ts`. Two things about this market
// the engine has to get right, because getting either wrong makes a seller lose
// money without noticing:
//
//   • the two SmartStore fees are charged on different bases — Npay on what the
//     customer paid, the sales-link fee on the product price only — so the
//     reverse formulas (§3.3) are not a simple division;
//   • the duty-free decision (US$150 from China, US$200 from the US) is made on
//     the goods value *excluding* international freight, while the taxable value
//     *includes* it.
//
// The forwarder price is bracket-priced on purpose: every operator here quotes a
// price per billing step (0.5kg or 1kg), not a linear per-kg rate, so a 0.8kg
// parcel is charged as 1kg. That single step is what the earlier flat per-kg
// table overcharged by about 1,100원 on the shower-filter pilot; `intlShipMode`
// keeps the old flat calculation available so the two can be compared.

export type AgencyCurrency = 'CNY' | 'USD';
export type ShipMode = 'sea' | 'air';
export type ShipFrom = 'CN' | 'US' | 'other';
export type DutyBearer = 'customer' | 'us';
export type IntlShipMode = 'bracket' | 'perKg';
export type ForwarderId = 'ohmyzip' | 'uniauc' | 'baedaero' | 'iporter' | 'custom';

/** One published price point: "up to `kg` kg costs `krw`원". */
export interface ForwarderTier {
  kg: number;
  krw: number;
}

/**
 * A forwarder's published rate. `tiers` are the price points we actually read
 * off the operator's page on 2026-12-02; anything beyond the last tier is
 * charged per `beyondStepKrw`, which is an assumption and is labelled as one in
 * the UI.
 */
export interface ForwarderRate {
  stepKg: number;
  tiers: ForwarderTier[];
  beyondStepKrw: number;
  source: string;
  /** true when the tier prices come from a published rate, false when guessed. */
  confirmed: boolean;
}

export interface Forwarder {
  id: ForwarderId;
  label: string;
  sea?: ForwarderRate;
  air?: ForwarderRate;
}

export const FORWARDERS: Record<ForwarderId, Forwarder> = {
  ohmyzip: {
    id: 'ohmyzip',
    label: '오마이집',
    sea: {
      stepKg: 0.5,
      tiers: [{ kg: 1, krw: 6_153 }],
      beyondStepKrw: 821, // ¥4 per extra 0.5kg (2026-12-02 공지)
      source: '오마이집 해운 ¥30/1kg + 0.5kg당 ¥4 (2026-12-02 공지)',
      confirmed: true,
    },
    air: {
      stepKg: 0.5,
      tiers: [{ kg: 1, krw: 9_311 }],
      beyondStepKrw: 1_365, // ¥6.65 per extra 0.5kg — 공지에 미기재, 추정
      source: '오마이집 항공 ¥45.4/1kg (2026-12-02 공지·추가 0.5kg 단가는 추정)',
      confirmed: false,
    },
  },
  uniauc: {
    id: 'uniauc',
    label: '유니옥션',
    sea: {
      stepKg: 0.5,
      tiers: [
        { kg: 0.5, krw: 4_064 }, // $3.07
        { kg: 1, krw: 4_461 }, // $3.37
      ],
      beyondStepKrw: 2_230, // kg당 $3.37을 0.5kg로 나눈 값 — 공시에 1kg 초과 구간 없음
      source: '유니옥션 해운 0.5kg $3.07 · 1kg $3.37 (2026-12-02 공시)',
      confirmed: true,
    },
  },
  baedaero: {
    id: 'baedaero',
    label: '배대로',
    sea: {
      stepKg: 0.5,
      tiers: [{ kg: 1, krw: 6_800 }],
      beyondStepKrw: 3_400, // kg당 6,800원의 절반 — 0.5kg 단가 미공시
      source: '배대로 해운 1kg 6,800원 (2026-12-02 공개요금·0.5kg 단가 미공시)',
      confirmed: false,
    },
    air: {
      stepKg: 0.5,
      tiers: [{ kg: 1, krw: 10_400 }],
      beyondStepKrw: 5_200,
      source: '배대로 항공 1kg 10,400원 (2026-12-02 공개요금·0.5kg 단가 미공시)',
      confirmed: false,
    },
  },
  iporter: {
    id: 'iporter',
    label: '아이포터 BIZ',
    sea: {
      stepKg: 0.5,
      tiers: [
        { kg: 0.5, krw: 5_900 }, // 이벤트가
        { kg: 1, krw: 7_403 }, // $5.57 집계
      ],
      beyondStepKrw: 3_702,
      source: '아이포터 BIZ 해운 0.5kg 5,900원(이벤트) · 1kg $5.57≈7,403원 (2026-12-02)',
      confirmed: false,
    },
  },
  custom: { id: 'custom', label: '직접입력' },
};

/** Npay settlement fee by seller tier (스마트스토어, 2025-06-02 기준). */
export const NPAY_GRADES = {
  small: 1.947,
  small1: 2.563,
  small2: 2.728,
  small3: 3.003,
  general: 3.63,
} as const;

export type NpayGrade = keyof typeof NPAY_GRADES;

/**
 * 스마트스토어 수수료 합계 프리셋.
 * 5.63% = Npay 일반 3.63% + 네이버쇼핑 매출연동 2.00% — the figure the business
 * plan quotes as the worst case, and the one to show the boss next to 영세.
 */
export const FEE_PRESETS: Array<{ id: string; label: string; npayPct: number; sellFeePct: number }> = [
  { id: 'small', label: '영세 1.947% + 3%', npayPct: NPAY_GRADES.small, sellFeePct: 3 },
  { id: 'small2', label: '중소1 2.563% + 3%', npayPct: NPAY_GRADES.small1, sellFeePct: 3 },
  { id: 'general', label: '일반 3.63% + 2% (5.63%)', npayPct: NPAY_GRADES.general, sellFeePct: 2 },
];

export interface AgencyInputs {
  currency: AgencyCurrency;
  /** Unit price in the chosen currency (¥ for 1688, $ for Amazon etc.). */
  productPrice: number;
  qty: number;
  /** Local (seller → forwarder) shipping, same currency. */
  localShip: number;
  localTaxPct: number;
  weightKg: number;
  forwarder: ForwarderId;
  shipMode: ShipMode;
  intlShipMode: IntlShipMode;
  /** 원/kg — used by `perKg` mode and by the custom forwarder. */
  perKg: number;
  /** 원 — fixed handling fee, only used by `perKg` mode. */
  baseFee: number;
  /** 원 — when set, replaces the forwarder calculation entirely. */
  intlShipOverride: number | null;
  /** 원/USD. */
  exchangeRate: number;
  /** ¥/USD, used to turn a CNY price into the US$ the customs office looks at. */
  cnyPerUsd: number;
  fxBufferPct: number;
  cardFeePct: number;
  sellingPrice: number;
  custShipFee: number;
  npayPct: number;
  sellFeePct: number;
  refundPct: number;
  adPct: number;
  shipFrom: ShipFrom;
  dutyRatePct: number;
  vatRatePct: number;
  dutyBearer: DutyBearer;
  targetMarginPct: number;
  /** Price ending: 900 → 권장가 ends in ...900. */
  priceRounding: number;
}

export type MarginWarning =
  | 'marginBelow15'
  | 'priceAbove80'
  | 'dutyApplied'
  | 'negative'
  | 'lowRefund'
  | 'unconfirmedFreight';

export interface AgencyResult {
  /** 원 per unit of the input currency. */
  unitRateKrw: number;
  productCost: number;
  localCost: number;
  intlShipping: number;
  billedWeightKg: number;
  cardFee: number;
  /** Goods value the duty-free limit is compared against, in US$. */
  dutiableUsd: number;
  dutyFreeLimitUsd: number;
  dutyFree: boolean;
  customsValueKrw: number;
  duty: number;
  vat: number;
  dutyVat: number;
  /** What the duty costs *us* (0 when the customer bears it). */
  dutyInCost: number;
  costTotal: number;
  paidTotal: number;
  nPay: number;
  sellFee: number;
  refund: number;
  ad: number;
  commissionPct: number;
  commissionTotal: number;
  margin: number;
  marginPct: number;
  /** Prices; `Number.POSITIVE_INFINITY` when the fee structure can't reach it. */
  bep: number;
  targetPrice: number;
  recommended: number;
  warnings: MarginWarning[];
}

export const DEFAULT_INPUTS: AgencyInputs = {
  currency: 'CNY',
  // 04번 pilot bundle: 본품 ¥9.24 + 리필 6 ¥2.52 + 패킹 ¥0.10 + 중국내 배송 ¥5.
  productPrice: 16.86,
  qty: 1,
  localShip: 0,
  localTaxPct: 0,
  weightKg: 0.8,
  forwarder: 'uniauc',
  shipMode: 'sea',
  intlShipMode: 'bracket',
  perKg: 8_000,
  baseFee: 2_000,
  intlShipOverride: null,
  exchangeRate: 1_450,
  cnyPerUsd: 7.07,
  fxBufferPct: 3,
  cardFeePct: 1.5,
  sellingPrice: 45_900,
  custShipFee: 0,
  npayPct: NPAY_GRADES.small,
  sellFeePct: 3,
  refundPct: 3,
  adPct: 0,
  shipFrom: 'CN',
  dutyRatePct: 8,
  vatRatePct: 10,
  dutyBearer: 'customer',
  targetMarginPct: 20,
  priceRounding: 900,
};

/** The published rate for a forwarder/mode, if one exists. */
export function forwarderRate(forwarder: ForwarderId, mode: ShipMode): ForwarderRate | undefined {
  const entry = FORWARDERS[forwarder];
  return mode === 'air' ? entry.air : entry.sea;
}

/** Charge for `weightKg` at a bracket-priced rate: the cheapest published tier that covers it. */
export function bracketCharge(rate: ForwarderRate, weightKg: number): number {
  if (!Number.isFinite(weightKg) || weightKg <= 0) return 0;
  const steps = Math.ceil(weightKg / rate.stepKg - 1e-9);
  const billed = steps * rate.stepKg;
  const tier = rate.tiers.find(item => billed <= item.kg + 1e-9);
  if (tier) return tier.krw;
  const last = rate.tiers[rate.tiers.length - 1];
  if (!last) return 0;
  const extraSteps = Math.ceil((billed - last.kg) / rate.stepKg - 1e-9);
  return last.krw + extraSteps * rate.beyondStepKrw;
}

/** The weight the forwarder will actually bill, for display. */
export function billedWeight(rate: ForwarderRate, weightKg: number): number {
  if (!Number.isFinite(weightKg) || weightKg <= 0) return 0;
  return Math.ceil(weightKg / rate.stepKg - 1e-9) * rate.stepKg;
}

/**
 * The smallest price that is at or above `price` and ends in `ending`.
 *
 * The earlier version rounded up to the next thousand and then subtracted
 * (1,000 − ending), which could land *below* the price it was given
 * (42,950 → 42,900). A recommended price under the target price silently eats
 * the margin it was computed for, so the ceiling is applied to the price after
 * the ending is taken off: 42,727 → 42,900, 42,950 → 43,900.
 */
export function roundToEnding(price: number, ending: number): number {
  if (!Number.isFinite(price)) return Number.POSITIVE_INFINITY;
  const step = 1_000;
  const offset = price - ending;
  return Math.ceil(offset / step - 1e-9) * step + ending;
}

export function computeMargin(inputs: AgencyInputs): AgencyResult {
  const qty = Math.max(0, inputs.qty || 0);
  const unitRateKrw = inputs.currency === 'CNY'
    ? (inputs.cnyPerUsd > 0 ? inputs.exchangeRate / inputs.cnyPerUsd : 0)
    : inputs.exchangeRate;

  const goodsTotal = inputs.productPrice * qty;
  const productCost = goodsTotal * unitRateKrw * (1 + inputs.fxBufferPct / 100);
  const localTax = goodsTotal * (inputs.localTaxPct / 100);
  const localCost = (inputs.localShip + localTax) * unitRateKrw;

  const rate = forwarderRate(inputs.forwarder, inputs.shipMode);
  const billedWeightKg = rate ? billedWeight(rate, inputs.weightKg) : inputs.weightKg;
  let intlShipping: number;
  let freightUnconfirmed = false;
  if (inputs.intlShipOverride !== null && Number.isFinite(inputs.intlShipOverride)) {
    intlShipping = inputs.intlShipOverride;
  } else if (inputs.intlShipMode === 'perKg' || !rate) {
    intlShipping = Math.max(inputs.weightKg, 0) * inputs.perKg + inputs.baseFee;
  } else {
    intlShipping = bracketCharge(rate, inputs.weightKg);
    freightUnconfirmed = !rate.confirmed;
  }

  const cardFee = (productCost + localCost) * (inputs.cardFeePct / 100);

  // 면세 판단: goods + local shipping + local sales tax, in US$, freight excluded.
  const goodsUsd = inputs.currency === 'CNY'
    ? (goodsTotal + inputs.localShip + localTax) / (inputs.cnyPerUsd || 1)
    : goodsTotal + inputs.localShip + localTax;
  const dutiableUsd = goodsUsd;
  const dutyFreeLimitUsd = inputs.shipFrom === 'US' ? 200 : 150;
  const dutyFree = dutiableUsd <= dutyFreeLimitUsd;

  const freightUsd = inputs.exchangeRate > 0 ? intlShipping / inputs.exchangeRate : 0;
  const customsValueKrw = dutyFree ? 0 : (dutiableUsd + freightUsd) * inputs.exchangeRate;
  const duty = customsValueKrw * (inputs.dutyRatePct / 100);
  const vat = (customsValueKrw + duty) * (inputs.vatRatePct / 100);
  const dutyVat = duty + vat;
  const dutyInCost = inputs.dutyBearer === 'us' ? dutyVat : 0;

  const costTotal = productCost + localCost + intlShipping + dutyInCost + cardFee;

  const paidTotal = inputs.sellingPrice + inputs.custShipFee;
  const nPay = paidTotal * (inputs.npayPct / 100);
  const sellFee = inputs.sellingPrice * (inputs.sellFeePct / 100);
  const refund = paidTotal * (inputs.refundPct / 100);
  const ad = inputs.sellingPrice * (inputs.adPct / 100);
  const commissionPct = inputs.npayPct + inputs.sellFeePct;
  const commissionTotal = nPay + sellFee;

  const margin = paidTotal - nPay - sellFee - refund - ad - costTotal;
  const marginPct = inputs.sellingPrice > 0 ? (margin / inputs.sellingPrice) * 100 : 0;

  // §3.3 — Npay/refund ride on the paid total, the sales fee on the price alone.
  const k = 1 - inputs.npayPct / 100 - inputs.refundPct / 100;
  const bepDenominator = k - inputs.sellFeePct / 100 - inputs.adPct / 100;
  const targetDenominator = bepDenominator - inputs.targetMarginPct / 100;
  const bep = bepDenominator > 1e-9
    ? (costTotal - k * inputs.custShipFee) / bepDenominator
    : Number.POSITIVE_INFINITY;
  const targetPrice = targetDenominator > 1e-9
    ? (costTotal - k * inputs.custShipFee) / targetDenominator
    : Number.POSITIVE_INFINITY;
  const recommended = roundToEnding(targetPrice, inputs.priceRounding);

  const warnings: MarginWarning[] = [];
  if (margin < 0) warnings.push('negative');
  else if (marginPct < 15) warnings.push('marginBelow15');
  // $80 is a duty headroom warning, so it is read on the same value the customs
  // office looks at (the US$ goods value), not on the typed number: ¥100 is
  // about $14 and must not trip a "over $80" warning.
  if (dutiableUsd > 80) warnings.push('priceAbove80');
  if (!dutyFree) warnings.push('dutyApplied');
  if (inputs.refundPct < 2) warnings.push('lowRefund');
  if (freightUnconfirmed && !Number.isFinite(inputs.intlShipOverride ?? Number.NaN)) warnings.push('unconfirmedFreight');

  return {
    unitRateKrw,
    productCost,
    localCost,
    intlShipping,
    billedWeightKg,
    cardFee,
    dutiableUsd,
    dutyFreeLimitUsd,
    dutyFree,
    customsValueKrw,
    duty,
    vat,
    dutyVat,
    dutyInCost,
    costTotal,
    paidTotal,
    nPay,
    sellFee,
    refund,
    ad,
    commissionPct,
    commissionTotal,
    margin,
    marginPct,
    bep,
    targetPrice,
    recommended,
    warnings,
  };
}

/** Everything the result card shows, as CSV — the shop's price sheet, not a tax filing. */
export function resultCsvRow(name: string, inputs: AgencyInputs, result: AgencyResult): string {
  const cells = [
    name,
    inputs.currency === 'CNY' ? `¥${inputs.productPrice}` : `$${inputs.productPrice}`,
    String(inputs.sellingPrice),
    String(Math.round(result.costTotal)),
    String(Math.round(result.margin)),
    result.marginPct.toFixed(1),
    String(Math.round(result.bep)),
    String(Math.round(result.recommended)),
    String(Math.round(result.dutyVat)),
    inputs.weightKg.toFixed(2),
  ];
  return cells.map(cell => (/[",\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(',');
}

export const RESULT_CSV_HEADER =
  '상품명,상품가,판매가,원가,마진,마진율(%),손익분기,권장가,관부가세,무게(kg)';
