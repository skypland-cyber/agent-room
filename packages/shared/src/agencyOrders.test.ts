// The order document's rules, without a store or a screen.
//
// Three of them decide whether the dashboard tells the truth: the margin is
// always sale − cost, the "stuck" clock only moves when the stage moves, and a
// sample row can never become a real order by being edited.
import { describe, expect, it } from 'vitest';
import {
  AGENCY_ORDER_LIMIT,
  agencyOrderSummary,
  demoAgencyOrders,
  isAgencyOrderStale,
  isPcccFormatOk,
  normalizeAgencyOrder,
  normalizeAgencyOrderBook,
  normalizePhone,
  ordersInScope,
} from './agencyOrders.js';
import { OfficeInputError } from './office.js';

const now = Date.parse('2026-12-03T10:00:00Z'); // 19:00 KST on 12-03
const day = 24 * 60 * 60 * 1000;

function base(overrides: Record<string, unknown> = {}) {
  return normalizeAgencyOrder({
    orderCode: '2026-1203-0001',
    productName: '샤워기 필터 세트',
    quantity: 1,
    saleAmountKrw: 39_900,
    expectedCostKrw: 24_500,
    ...overrides,
  }, now);
}

describe('normalizeAgencyOrder', () => {
  it('derives the margin from the amounts instead of trusting a third number', () => {
    const order = base({ expectedMarginKrw: 999_999 });
    expect(order.expectedMarginKrw).toBe(15_400);
    expect(order.stage).toBe('new_order');
    expect(order.isDemo).toBe(false);
  });

  it('needs an order code and a product name', () => {
    expect(() => normalizeAgencyOrder({ productName: 'x' }, now)).toThrow(OfficeInputError);
    expect(() => normalizeAgencyOrder({ orderCode: '1' }, now)).toThrow(OfficeInputError);
  });

  it('keeps the stage clock when a note is edited and moves it when the stage does', () => {
    const first = base();
    const later = first.stageUpdatedAt + 2 * day;
    const noted = normalizeAgencyOrder({ ...first, note: '고객 요청: 부재 시 문 앞' }, later, first);
    expect(noted.stageUpdatedAt).toBe(first.stageUpdatedAt);
    expect(noted.note).toContain('부재 시');
    const moved = normalizeAgencyOrder({ ...noted, stage: 'sourcing_ordered' }, later, noted);
    expect(moved.stageUpdatedAt).toBe(later);
    expect(moved.createdAt).toBe(first.createdAt);
  });

  it('flags a customs code that is present but the wrong shape, even when unticked', () => {
    const broken = base({ pccc: 'p 1234 5678', pcccError: false });
    expect(broken.pccc).toBe('P12345678');
    expect(broken.pcccError).toBe(true);
    const good = base({ pccc: 'p123456789012' });
    expect(good.pccc).toBe('P123456789012');
    expect(good.pcccError).toBe(false);
    // A blank code is "not supplied yet", not a format error.
    expect(base({ pccc: '' }).pcccError).toBe(false);
    expect(isPcccFormatOk('P123456789012')).toBe(true);
    expect(isPcccFormatOk('P12345678901')).toBe(false);
  });

  it('never promotes a demo order to a real one by editing it', () => {
    const demo = base({ isDemo: true } as Record<string, unknown>);
    const edited = normalizeAgencyOrder({ ...demo, isDemo: false, note: '수정' }, now + 1000, demo);
    expect(edited.isDemo).toBe(true);
  });

  it('normalizes a pasted phone number', () => {
    expect(normalizePhone('01012345678')).toBe('010-1234-5678');
    expect(normalizePhone('010-0000-0001')).toBe('010-0000-0001');
  });
});

describe('summary', () => {
  it('separates real from sample money and counts the cards still holding cash', () => {
    const orders = [
      base({ stage: 'new_order' }),
      base({ orderCode: '2', stage: 'sourcing_ordered', saleAmountKrw: 50_000, expectedCostKrw: 30_000 }),
      base({ orderCode: '3', stage: 'settled', saleAmountKrw: 45_900, expectedCostKrw: 26_400 }),
      base({ orderCode: '4', stage: 'customs_clearing', pccc: 'P0000', isDemo: true }),
    ];
    const real = agencyOrderSummary(ordersInScope(orders, 'real'), now);
    expect(real.total).toBe(3);
    expect(real.newOrders).toBe(1);
    expect(real.sourcing).toBe(1);
    expect(real.closing).toBe(1);
    // Two open orders keep 39,900 + 50,000 of the customers' money on the cards.
    expect(real.unsettledSaleKrw).toBe(89_900);
    expect(real.expectedMarginKrw).toBe(15_400 + 20_000);
    expect(real.settledMarginKrw).toBe(19_500);
    expect(real.active).toBe(2);

    const demo = agencyOrderSummary(ordersInScope(orders, 'demo'), now);
    expect(demo.total).toBe(1);
    expect(demo.pcccErrorCount).toBe(1);
    expect(demo.unsettledSaleKrw).toBe(39_900);
  });

  it('calls an order stuck after three days, but never a settled one', () => {
    const stuck = base();
    const fresh = base({ orderCode: '2', stage: 'domestic_shipping' });
    const old = { ...stuck, stageUpdatedAt: now - 3 * day - 1 };
    const settledOld = { ...stuck, orderCode: '3', stage: 'settled' as const, stageUpdatedAt: now - 30 * day };
    expect(isAgencyOrderStale(old, now)).toBe(true);
    expect(isAgencyOrderStale(fresh, now)).toBe(false);
    expect(isAgencyOrderStale(settledOld, now)).toBe(false);
    const summary = agencyOrderSummary([old, fresh, settledOld], now);
    expect(summary.staleCount).toBe(1);
    expect(summary.staleOrderIds).toEqual([old.id]);
  });
});

describe('demo orders', () => {
  it('gives four obvious samples: one stuck, one customs code error, one settled', () => {
    const rows = demoAgencyOrders(now);
    expect(rows).toHaveLength(4);
    expect(rows.every(row => row.isDemo)).toBe(true);
    expect(rows.every(row => row.pccc === '' || row.pccc.startsWith('P0'))).toBe(true);
    expect(rows.every(row => row.customerPhone.endsWith('0001') || /-000\d$/.test(row.customerPhone))).toBe(true);
    const summary = agencyOrderSummary(rows, now);
    expect(summary.staleCount).toBe(1);
    expect(summary.pcccErrorCount).toBe(1);
    expect(summary.settled).toBe(1);
  });

  it('uses stable ids so seeding twice replaces rather than duplicates', () => {
    const first = demoAgencyOrders(now).map(row => row.id);
    const second = demoAgencyOrders(now + 5_000).map(row => row.id);
    expect(new Set(first).size).toBe(first.length);
    expect(first).toEqual(second);
  });
});

describe('stored document', () => {
  it('drops a row it cannot read instead of losing the list', () => {
    const book = normalizeAgencyOrderBook({
      revision: 7,
      updatedAt: now,
      orders: [
        { id: 'a', orderCode: '1', productName: '상품', saleAmountKrw: '10,000' },
        { id: 'b', orderCode: '', productName: '깨진 행' },
        'nonsense',
      ],
    }, now);
    expect(book.revision).toBe(7);
    expect(book.orders).toHaveLength(1);
    expect(book.orders[0]).toMatchObject({ id: 'a', saleAmountKrw: 0, stage: 'new_order' });
  });

  it('caps the document at the order limit', () => {
    const rows = Array.from({ length: AGENCY_ORDER_LIMIT + 5 }, (_, index) => (
      { id: `o${index}`, orderCode: String(index), productName: '상품' }
    ));
    expect(normalizeAgencyOrderBook({ orders: rows }, now).orders).toHaveLength(AGENCY_ORDER_LIMIT);
  });

  it('reads an empty or broken value as an empty book', () => {
    expect(normalizeAgencyOrderBook(null, now).orders).toEqual([]);
    expect(normalizeAgencyOrderBook({ orders: 'x' }, now).orders).toEqual([]);
  });
});
