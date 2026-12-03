// 구매대행 주문 — the orders the agency actually has to move, not a calculator.
//
// The studio already answers "what should this cost" (margin), "what does the
// page say" (detail builder) and "what does the forwarder need" (order sheet).
// What it could not answer is the question the boss asks every evening: where is
// each order right now, how much money is still tied up in cards, and which
// order is about to miss its promise. That is one document — a list of orders —
// kept under ONE Redis key so a dashboard read is a single GET.
//
// Two rules shape the model:
//   1. `isDemo` separates a simulation from the shop. A sample order is an
//      order-shaped row the boss can click through, and it is never mixed into
//      the totals of real money without saying so on screen.
//   2. `stageUpdatedAt` is the only clock. `updatedAt` moves when a note is
//      edited; `stageUpdatedAt` moves when the order actually advances, which is
//      what "3 days stuck" has to mean.
import { OfficeInputError, newOfficeId } from './office.js';

export type AgencyOrderStage =
  | 'new_order'        // 신규주문
  | 'sourcing_ordered' // 해외발주
  | 'warehouse_arrived'// 배대지입고
  | 'customs_clearing' // 통관중
  | 'domestic_shipping'// 국내배송
  | 'settled'          // 정산완료
  | 'issue';           // 이슈·보류

export const AGENCY_ORDER_STAGES: AgencyOrderStage[] = [
  'new_order',
  'sourcing_ordered',
  'warehouse_arrived',
  'customs_clearing',
  'domestic_shipping',
  'settled',
  'issue',
];

/** Orders one document may hold. Far above a solo agency's month, small enough to read in one GET. */
export const AGENCY_ORDER_LIMIT = 300;
/** An order that has not changed stage for this long is called out. */
export const AGENCY_STALE_DAYS = 3;
export const AGENCY_STALE_MS = AGENCY_STALE_DAYS * 24 * 60 * 60 * 1000;
export const AGENCY_ORDER_VERSION = 1;
export const AGENCY_ORDER_NOTE_MAX = 500;

/** 개인통관고유부호: P + 12 digits. The same shape the forwarder sheet validates. */
export const PCCC_PATTERN = /^P\d{12}$/;

export interface AgencyOrder {
  id: string;
  /** 스마트스토어 주문번호 — the shop's own identifier, kept verbatim. */
  orderCode: string;
  productName: string;
  optionName: string;
  quantity: number;
  stage: AgencyOrderStage;
  customerName: string;
  customerPhone: string;
  /** 개인통관고유부호. Empty when the order has not supplied one yet. */
  pccc: string;
  /** True when the code is wrong, stale, or missing — a customs stop waiting to happen. */
  pcccError: boolean;
  /** What the customer paid, in won. */
  saleAmountKrw: number;
  /** Expected purchase + international shipping + fees, in won. */
  expectedCostKrw: number;
  /** sale − cost. Derived on every write so the screen cannot show two truths. */
  expectedMarginKrw: number;
  sourcingOrderNo: string;
  forwarderTrackingNo: string;
  /** A sample row, not a shop order. Never counted as real money. */
  isDemo: boolean;
  note?: string;
  createdAt: number;
  updatedAt: number;
  stageUpdatedAt: number;
}

export interface AgencyOrderBook {
  version: number;
  /** Per-write counter; the demo seed also bumps it so two tabs see the change. */
  revision: number;
  updatedAt: number;
  updatedBy?: string;
  orders: AgencyOrder[];
}

export function emptyAgencyOrderBook(): AgencyOrderBook {
  return { version: AGENCY_ORDER_VERSION, revision: 0, updatedAt: 0, orders: [] };
}

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

const won = (value: unknown): number => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.round(number);
};

export function isAgencyOrderStage(value: unknown): value is AgencyOrderStage {
  return typeof value === 'string' && (AGENCY_ORDER_STAGES as string[]).includes(value);
}

/** True when the code has the right shape. An empty code is not a format error. */
export function isPcccFormatOk(value: string): boolean {
  return PCCC_PATTERN.test(value.trim().toUpperCase());
}

/** A phone number is stored as digits and hyphens only — it is pasted from everywhere. */
export function normalizePhone(value: unknown): string {
  const raw = text(value, 30);
  const digits = raw.replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.length === 11) return `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`;
  if (digits.length === 10) return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  return raw.slice(0, 30);
}

export function normalizePccc(value: unknown): string {
  return text(value, 20).replace(/[\s-]/g, '').toUpperCase();
}

/**
 * Build one order from untrusted input.
 *
 * `existing` is the row being edited: its id, creation time, demo flag and
 * stage clock are the store's to keep, not the caller's. A demo row cannot be
 * promoted to a real one by editing it, and editing a note does not reset the
 * "stuck for 3 days" clock.
 */
export function normalizeAgencyOrder(
  input: Record<string, unknown>,
  now: number,
  existing?: AgencyOrder,
): AgencyOrder {
  const orderCode = text(input.orderCode, 60) || existing?.orderCode || '';
  if (!orderCode) throw new OfficeInputError('주문번호가 필요합니다.', 'orderCode');
  const productName = text(input.productName, 200) || existing?.productName || '';
  if (!productName) throw new OfficeInputError('상품명이 필요합니다.', 'productName');

  const quantityRaw = input.quantity === undefined ? existing?.quantity ?? 1 : Number(input.quantity);
  const quantity = Number.isFinite(quantityRaw) ? Math.min(999, Math.max(1, Math.round(quantityRaw))) : 1;

  const stage = isAgencyOrderStage(input.stage)
    ? input.stage
    : existing?.stage ?? 'new_order';

  const pccc = input.pccc === undefined ? existing?.pccc ?? '' : normalizePccc(input.pccc);
  // A code that is present but the wrong shape is an error by definition, even
  // if the caller did not tick the flag. Silence here is what stops an order at
  // customs two weeks later.
  const formatBroken = pccc.length > 0 && !isPcccFormatOk(pccc);
  const pcccError = input.pcccError === undefined
    ? (existing?.pcccError ?? false) || formatBroken
    : Boolean(input.pcccError) || formatBroken;

  const saleAmountKrw = input.saleAmountKrw === undefined ? existing?.saleAmountKrw ?? 0 : won(input.saleAmountKrw);
  const expectedCostKrw = input.expectedCostKrw === undefined ? existing?.expectedCostKrw ?? 0 : won(input.expectedCostKrw);

  const isDemo = existing ? existing.isDemo : Boolean(input.isDemo);
  const stageChanged = !existing || existing.stage !== stage;

  return {
    id: existing?.id ?? (text(input.id, 60) || newOfficeId('ao')),
    orderCode,
    productName,
    optionName: input.optionName === undefined ? existing?.optionName ?? '' : text(input.optionName, 120),
    quantity,
    stage,
    customerName: input.customerName === undefined ? existing?.customerName ?? '' : text(input.customerName, 60),
    customerPhone: input.customerPhone === undefined ? existing?.customerPhone ?? '' : normalizePhone(input.customerPhone),
    pccc,
    pcccError,
    saleAmountKrw,
    expectedCostKrw,
    expectedMarginKrw: saleAmountKrw - expectedCostKrw,
    sourcingOrderNo: input.sourcingOrderNo === undefined ? existing?.sourcingOrderNo ?? '' : text(input.sourcingOrderNo, 60),
    forwarderTrackingNo: input.forwarderTrackingNo === undefined ? existing?.forwarderTrackingNo ?? '' : text(input.forwarderTrackingNo, 60),
    isDemo,
    ...(input.note === undefined
      ? (existing?.note ? { note: existing.note } : {})
      : (text(input.note, AGENCY_ORDER_NOTE_MAX) ? { note: text(input.note, AGENCY_ORDER_NOTE_MAX) } : {})),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    stageUpdatedAt: stageChanged ? now : existing?.stageUpdatedAt ?? now,
  };
}

/** Fields a one-click row action may change. Everything else goes through a full save. */
export const AGENCY_ORDER_PATCH_FIELDS = [
  'stage',
  'pcccError',
  'pccc',
  'note',
  'sourcingOrderNo',
  'forwarderTrackingNo',
] as const;

/**
 * Read a stored document without trusting it: a row that cannot be read is
 * dropped rather than allowed to break the whole dashboard.
 */
export function normalizeAgencyOrderBook(raw: unknown, now: number): AgencyOrderBook {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rows = Array.isArray(source.orders) ? source.orders : [];
  const orders: AgencyOrder[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const input = row as Record<string, unknown>;
    const id = text(input.id, 60);
    if (!id || seen.has(id)) continue;
    const orderCode = text(input.orderCode, 60);
    const productName = text(input.productName, 200);
    if (!orderCode || !productName) continue;
    seen.add(id);
    const createdAt = Number(input.createdAt);
    const at = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : now;
    const pccc = normalizePccc(input.pccc);
    const saleAmountKrw = won(input.saleAmountKrw);
    const expectedCostKrw = won(input.expectedCostKrw);
    const stage = isAgencyOrderStage(input.stage) ? input.stage : 'new_order';
    const stageAt = Number(input.stageUpdatedAt);
    const updatedAt = Number(input.updatedAt);
    orders.push({
      id,
      orderCode,
      productName,
      optionName: text(input.optionName, 120),
      quantity: Math.min(999, Math.max(1, Math.round(Number(input.quantity) || 1))),
      stage,
      customerName: text(input.customerName, 60),
      customerPhone: normalizePhone(input.customerPhone),
      pccc,
      pcccError: Boolean(input.pcccError) || (pccc.length > 0 && !isPcccFormatOk(pccc)),
      saleAmountKrw,
      expectedCostKrw,
      expectedMarginKrw: saleAmountKrw - expectedCostKrw,
      sourcingOrderNo: text(input.sourcingOrderNo, 60),
      forwarderTrackingNo: text(input.forwarderTrackingNo, 60),
      isDemo: Boolean(input.isDemo),
      ...(text(input.note, AGENCY_ORDER_NOTE_MAX) ? { note: text(input.note, AGENCY_ORDER_NOTE_MAX) } : {}),
      createdAt: at,
      updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : at,
      stageUpdatedAt: Number.isFinite(stageAt) && stageAt > 0 ? stageAt : at,
    });
  }
  const updatedAt = Number(source.updatedAt);
  const revision = Number(source.revision);
  return {
    version: AGENCY_ORDER_VERSION,
    revision: Number.isFinite(revision) && revision >= 0 ? Math.floor(revision) : 0,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
    ...(text(source.updatedBy, 40) ? { updatedBy: text(source.updatedBy, 40) } : {}),
    orders: orders.slice(0, AGENCY_ORDER_LIMIT),
  };
}

/** An order that has not advanced for `AGENCY_STALE_DAYS`. A settled order cannot be stuck. */
export function isAgencyOrderStale(order: AgencyOrder, now: number): boolean {
  if (order.stage === 'settled') return false;
  return now - order.stageUpdatedAt >= AGENCY_STALE_MS;
}

export type AgencyOrderScope = 'real' | 'demo';

export function ordersInScope(orders: AgencyOrder[], scope: AgencyOrderScope): AgencyOrder[] {
  return orders.filter(order => (scope === 'demo' ? order.isDemo : !order.isDemo));
}

export interface AgencyOrderSummary {
  total: number;
  byStage: Record<AgencyOrderStage, number>;
  /** 신규주문 */
  newOrders: number;
  /** 해외발주 + 배대지입고 */
  sourcing: number;
  /** 통관중 */
  customs: number;
  /** 국내배송 + 정산완료 */
  closing: number;
  /** Everything not settled yet, issue included: the orders still being worked. */
  active: number;
  settled: number;
  issue: number;
  /** Customer money the cards are still holding — sale amounts of unsettled orders. */
  unsettledSaleKrw: number;
  /** Expected net profit of the orders still open. */
  expectedMarginKrw: number;
  /** Realised margin of the settled orders. */
  settledMarginKrw: number;
  pcccErrorCount: number;
  staleCount: number;
  staleOrderIds: string[];
}

export function agencyOrderSummary(orders: AgencyOrder[], now: number): AgencyOrderSummary {
  const byStage = Object.fromEntries(AGENCY_ORDER_STAGES.map(stage => [stage, 0])) as Record<AgencyOrderStage, number>;
  let unsettledSaleKrw = 0;
  let expectedMarginKrw = 0;
  let settledMarginKrw = 0;
  let pcccErrorCount = 0;
  const staleOrderIds: string[] = [];
  for (const order of orders) {
    byStage[order.stage] += 1;
    if (order.stage === 'settled') {
      settledMarginKrw += order.expectedMarginKrw;
    } else {
      unsettledSaleKrw += order.saleAmountKrw;
      expectedMarginKrw += order.expectedMarginKrw;
    }
    if (order.pcccError) pcccErrorCount += 1;
    if (isAgencyOrderStale(order, now)) staleOrderIds.push(order.id);
  }
  return {
    total: orders.length,
    byStage,
    newOrders: byStage.new_order,
    sourcing: byStage.sourcing_ordered + byStage.warehouse_arrived,
    customs: byStage.customs_clearing,
    closing: byStage.domestic_shipping + byStage.settled,
    active: orders.length - byStage.settled,
    settled: byStage.settled,
    issue: byStage.issue,
    unsettledSaleKrw,
    expectedMarginKrw,
    settledMarginKrw,
    pcccErrorCount,
    staleCount: staleOrderIds.length,
    staleOrderIds,
  };
}

const DEMO_PREFIX = 'demo-ao-';

/**
 * Four sample orders that exercise every part of the screen: a fresh order, one
 * stuck for five days, one stopped at customs by a bad code, and one settled.
 *
 * They are obviously fake (0000 phone numbers, P0000… codes, 홍길동-class names)
 * because a demo row that looks real is worse than no demo at all.
 */
export function demoAgencyOrders(now: number): AgencyOrder[] {
  const day = 24 * 60 * 60 * 1000;
  const draft: Array<Partial<AgencyOrder> & {
    orderCode: string;
    productName: string;
    stage: AgencyOrderStage;
    stageAgeMs: number;
  }> = [
    {
      orderCode: '2026-1203-0001',
      productName: '샤워기 필터 세트 (리필 6개)',
      optionName: '본품 + 리필 6개',
      quantity: 1,
      stage: 'new_order',
      stageAgeMs: 2 * 60 * 60 * 1000,
      customerName: '김하늘',
      customerPhone: '010-0000-0001',
      pccc: 'P000000000001',
      pcccError: false,
      saleAmountKrw: 39_900,
      expectedCostKrw: 24_500,
      note: '샘플 — 신규 주문 화면 확인용',
    },
    {
      orderCode: '2026-1128-0042',
      productName: '대형견 배변패드 100매',
      optionName: '특대형 100매',
      quantity: 2,
      stage: 'sourcing_ordered',
      stageAgeMs: 5 * day,
      customerName: '이도윤',
      customerPhone: '010-0000-0002',
      pccc: 'P000000000002',
      pcccError: false,
      saleAmountKrw: 58_000,
      expectedCostKrw: 33_200,
      sourcingOrderNo: '1688-8821440011',
      note: '샘플 — 5일 정체 경고 확인용',
    },
    {
      orderCode: '2026-1130-0107',
      productName: '위스키 글라스 2P 세트',
      optionName: '크리스탈 2P',
      quantity: 1,
      stage: 'customs_clearing',
      stageAgeMs: 30 * 60 * 60 * 1000,
      customerName: '박서연',
      customerPhone: '010-0000-0003',
      pccc: 'P0000',
      pcccError: true,
      saleAmountKrw: 27_900,
      expectedCostKrw: 18_100,
      note: '샘플 — 통관부호 오류 표시 확인용',
    },
    {
      orderCode: '2026-1125-0033',
      productName: '샤워기 필터 세트 (리필 3개)',
      optionName: '본품 + 리필 3개',
      quantity: 1,
      stage: 'settled',
      stageAgeMs: 4 * day,
      customerName: '최민재',
      customerPhone: '010-0000-0004',
      pccc: 'P000000000004',
      pcccError: false,
      saleAmountKrw: 45_900,
      expectedCostKrw: 26_400,
      forwarderTrackingNo: 'CJ0000000000',
      note: '샘플 — 정산완료 화면 확인용',
    },
  ];
  return draft.map((row, index) => {
    const createdAt = now - row.stageAgeMs - index * 60_000;
    const stageUpdatedAt = now - row.stageAgeMs;
    return {
      id: `${DEMO_PREFIX}${index + 1}`,
      orderCode: row.orderCode,
      productName: row.productName,
      optionName: row.optionName ?? '',
      quantity: row.quantity ?? 1,
      stage: row.stage,
      customerName: row.customerName ?? '',
      customerPhone: row.customerPhone ?? '',
      pccc: row.pccc ?? '',
      pcccError: row.pcccError ?? false,
      saleAmountKrw: row.saleAmountKrw ?? 0,
      expectedCostKrw: row.expectedCostKrw ?? 0,
      expectedMarginKrw: (row.saleAmountKrw ?? 0) - (row.expectedCostKrw ?? 0),
      sourcingOrderNo: row.sourcingOrderNo ?? '',
      forwarderTrackingNo: row.forwarderTrackingNo ?? '',
      isDemo: true,
      ...(row.note ? { note: row.note } : {}),
      createdAt,
      updatedAt: createdAt,
      stageUpdatedAt,
    };
  });
}

/** Stable sample ids, so seeding twice replaces rather than duplicates. */
export function isDemoAgencyOrderId(id: string): boolean {
  return id.startsWith(DEMO_PREFIX);
}
