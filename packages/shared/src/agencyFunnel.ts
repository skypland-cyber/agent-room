// 상품별 2주 퍼널 진단 — 소싱 → 검증 → 개선 사이클의 기록판.
//
// 구매대행 계획 §3.1 says the first six weeks are not about sales but about
// running the cycle once: list 10–20 products, watch them for two weeks, find
// out whether the flow broke at 검색(노출) → 클릭(대표이미지) → 구매(상세페이지),
// change ONE variable, watch one more week, then keep or drop.
//
// What the cycle needs from software is memory, not automation: what the numbers
// were, which single variable was changed and when, and therefore whether the
// "2 weeks are up" and "1 week of re-observation is up" moments have arrived.
// Every judgement here is derived from the stored numbers on read, so the screen
// can never show a verdict that the numbers below it do not support.
//
// Two rules shape the model:
//   1. `isDemo` separates a simulation from the shop, exactly like agency
//      orders: a sample product is clickable, and it is never summed into real
//      totals without the screen saying so.
//   2. `changes` is append-only and holds ONE variable per entry. The whole
//      point of the cycle is that title, image and price were not changed at
//      the same time; an array of "changes" that each carry one variable is the
//      only shape that keeps that promise checkable.
import { OfficeInputError, newOfficeId } from './office.js';
import {
  AGENCY_AD_LIMIT,
  agencyAdDerived,
  normalizeStoredAgencyAdCampaign,
  type AgencyAdCampaign,
  type AgencyAdDerived,
} from './agencyAds.js';

export type AgencyFunnelVariable =
  | 'title'      // 제목·검색어
  | 'thumbnail'  // 대표이미지
  | 'price'      // 가격
  | 'detail';    // 상세페이지

export const AGENCY_FUNNEL_VARIABLES: AgencyFunnelVariable[] = ['title', 'thumbnail', 'price', 'detail'];

export type AgencyFunnelStatus =
  | 'observing'    // 2주 관찰중
  | 'needs_fix'    // 수정 필요 (진단이 병목을 짚음)
  | 'reobserving'  // 변수 1개 수정 후 1주 재관찰
  | 'scale_up'     // 유지·스케일업
  | 'dropped';     // 폐기 (실패가 아니라 자료)

export const AGENCY_FUNNEL_STATUSES: AgencyFunnelStatus[] = [
  'observing',
  'needs_fix',
  'reobserving',
  'scale_up',
  'dropped',
];

/** Where the funnel is judged to be broken. */
export type AgencyFunnelBottleneck = 'no_exposure' | 'thumbnail' | 'detail' | 'good';

/**
 * v2 adds the 광고비 효율 rows to the same document. They live here rather than
 * under their own key because the 퍼널 진단 tab shows both: one GET returns the
 * products, the campaigns and every verdict, and one CAS write keeps them
 * consistent on the free Redis tier.
 */
export const AGENCY_FUNNEL_VERSION = 2;
/** Products one document may hold. Well above the plan's 10–20, small enough to read in one GET. */
export const AGENCY_FUNNEL_LIMIT = 200;
export const AGENCY_FUNNEL_CHANGE_LIMIT = 100;
export const AGENCY_FUNNEL_NOTE_MAX = 500;
export const AGENCY_FUNNEL_CHANGE_NOTE_MAX = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The two-week observation window from the plan. */
export const AGENCY_OBSERVATION_DAYS = 14;
/** One variable changed → one week of re-observation. */
export const AGENCY_REOBSERVATION_DAYS = 7;

/**
 * Under this many impressions in the window a CTR is noise: 1 click in 40 views
 * is 2.5% and means nothing. The board says "노출 부족" rather than inventing a
 * verdict from a number too small to carry one.
 */
export const AGENCY_MIN_IMPRESSIONS = 100;
/** Below 2% CTR the representative image (and the title) is the suspect. */
export const AGENCY_CTR_TARGET_PCT = 2;
/** With clicks arriving but under 1.5% of them buying, the page or the price is. */
export const AGENCY_CVR_TARGET_PCT = 1.5;

export interface AgencyFunnelChange {
  /** When the change was applied. */
  at: number;
  variable: AgencyFunnelVariable;
  note: string;
}

export interface AgencyFunnelProduct {
  id: string;
  productName: string;
  /** 스마트스토어 상품 주소. Optional — a product can be registered before the URL is handy. */
  smartstoreUrl?: string;
  /** 등록일 (ms). The observation clock starts here. */
  registeredAt: number;
  /** A sample row, not a shop product. Never counted as real numbers. */
  isDemo: boolean;
  /** 노출수 — impressions in the search/PLP. */
  impressions: number;
  /** 클릭수 — visits to the detail page. */
  clicks: number;
  /** 구매수 — paid orders. */
  orders: number;
  /** When the three numbers were last typed in. */
  lastUpdatedStatsAt?: number;
  status: AgencyFunnelStatus;
  /** Append-only: one variable per entry, oldest first. */
  changes: AgencyFunnelChange[];
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export interface AgencyFunnelBook {
  version: number;
  revision: number;
  updatedAt: number;
  updatedBy?: string;
  products: AgencyFunnelProduct[];
  /** 광고비 효율 판정 rows — product/campaign ad spend against ad revenue. */
  campaigns: AgencyAdCampaign[];
}

export function emptyAgencyFunnelBook(): AgencyFunnelBook {
  return { version: AGENCY_FUNNEL_VERSION, revision: 0, updatedAt: 0, products: [], campaigns: [] };
}

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

const count = (value: unknown, fallback = 0): number => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.min(9_999_999, Math.round(number));
};

const stamp = (value: unknown, fallback: number): number => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
};

export function isAgencyFunnelStatus(value: unknown): value is AgencyFunnelStatus {
  return typeof value === 'string' && (AGENCY_FUNNEL_STATUSES as string[]).includes(value);
}

export function isAgencyFunnelVariable(value: unknown): value is AgencyFunnelVariable {
  return typeof value === 'string' && (AGENCY_FUNNEL_VARIABLES as string[]).includes(value);
}

/** Only http(s) URLs are kept: the screen turns this field into a link. */
export function normalizeSmartstoreUrl(value: unknown): string {
  const raw = text(value, 500);
  if (!raw) return '';
  return /^https?:\/\//i.test(raw) ? raw : '';
}

function normalizeChange(input: unknown, fallbackAt: number): AgencyFunnelChange | null {
  if (!input || typeof input !== 'object') return null;
  const row = input as Record<string, unknown>;
  if (!isAgencyFunnelVariable(row.variable)) return null;
  return {
    at: stamp(row.at, fallbackAt),
    variable: row.variable,
    note: text(row.note, AGENCY_FUNNEL_CHANGE_NOTE_MAX),
  };
}

/**
 * Build one product from untrusted input.
 *
 * `existing` is the row being edited: its id, creation time, demo flag and
 * change history are the store's to keep, not the caller's. That is also what
 * makes the history append-only — a full save cannot rewrite what was changed
 * last week, it can only add (through `applyFunnelChange`) or leave it alone.
 */
export function normalizeAgencyFunnelProduct(
  input: Record<string, unknown>,
  now: number,
  existing?: AgencyFunnelProduct,
): AgencyFunnelProduct {
  const productName = text(input.productName, 200) || existing?.productName || '';
  if (!productName) throw new OfficeInputError('상품명이 필요합니다.', 'productName');

  const status = isAgencyFunnelStatus(input.status) ? input.status : existing?.status ?? 'observing';
  const url = input.smartstoreUrl === undefined
    ? existing?.smartstoreUrl
    : normalizeSmartstoreUrl(input.smartstoreUrl) || undefined;

  const impressions = input.impressions === undefined ? existing?.impressions ?? 0 : count(input.impressions);
  const clicks = input.clicks === undefined ? existing?.clicks ?? 0 : count(input.clicks);
  const orders = input.orders === undefined ? existing?.orders ?? 0 : count(input.orders);
  const statsTouched = impressions !== (existing?.impressions ?? 0)
    || clicks !== (existing?.clicks ?? 0)
    || orders !== (existing?.orders ?? 0);

  // The history is the store's to keep. A full save can neither rewrite what
  // was changed last week nor backdate a change: only `applyAgencyFunnelChange`
  // appends, and it appends one variable with the moment it is called.
  const changes: AgencyFunnelChange[] = existing?.changes ?? [];

  const lastUpdatedStatsAt = input.lastUpdatedStatsAt === undefined
    ? (statsTouched ? now : existing?.lastUpdatedStatsAt)
    : stamp(input.lastUpdatedStatsAt, now);

  return {
    id: existing?.id ?? (text(input.id, 60) || newOfficeId('af')),
    productName,
    ...(url ? { smartstoreUrl: url } : {}),
    registeredAt: input.registeredAt === undefined
      ? existing?.registeredAt ?? now
      : stamp(input.registeredAt, existing?.registeredAt ?? now),
    isDemo: existing ? existing.isDemo : Boolean(input.isDemo),
    impressions,
    clicks,
    orders,
    ...(lastUpdatedStatsAt && lastUpdatedStatsAt > 0 ? { lastUpdatedStatsAt } : {}),
    status,
    changes,
    ...(input.note === undefined
      ? (existing?.note ? { note: existing.note } : {})
      : (text(input.note, AGENCY_FUNNEL_NOTE_MAX) ? { note: text(input.note, AGENCY_FUNNEL_NOTE_MAX) } : {})),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

/** Fields a one-click row action may change. The change history has its own action. */
export const AGENCY_FUNNEL_PATCH_FIELDS = [
  'status',
  'impressions',
  'clicks',
  'orders',
  'note',
  'smartstoreUrl',
  'productName',
] as const;

export function normalizeAgencyFunnelBook(raw: unknown, now: number): AgencyFunnelBook {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rows = Array.isArray(source.products) ? source.products : [];
  const products: AgencyFunnelProduct[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const input = row as Record<string, unknown>;
    const id = text(input.id, 60);
    if (!id || seen.has(id)) continue;
    const productName = text(input.productName, 200);
    if (!productName) continue;
    seen.add(id);
    const createdAt = stamp(input.createdAt, now);
    const url = normalizeSmartstoreUrl(input.smartstoreUrl);
    const statsAt = Number(input.lastUpdatedStatsAt);
    const updatedAt = Number(input.updatedAt);
    products.push({
      id,
      productName,
      ...(url ? { smartstoreUrl: url } : {}),
      registeredAt: stamp(input.registeredAt, createdAt),
      isDemo: Boolean(input.isDemo),
      impressions: count(input.impressions),
      clicks: count(input.clicks),
      orders: count(input.orders),
      ...(Number.isFinite(statsAt) && statsAt > 0 ? { lastUpdatedStatsAt: statsAt } : {}),
      status: isAgencyFunnelStatus(input.status) ? input.status : 'observing',
      changes: (Array.isArray(input.changes) ? input.changes : [])
        .map(change => normalizeChange(change, createdAt))
        .filter((change): change is AgencyFunnelChange => change !== null)
        .sort((a, b) => a.at - b.at)
        .slice(-AGENCY_FUNNEL_CHANGE_LIMIT),
      ...(text(input.note, AGENCY_FUNNEL_NOTE_MAX) ? { note: text(input.note, AGENCY_FUNNEL_NOTE_MAX) } : {}),
      createdAt,
      updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : createdAt,
    });
  }
  const campaigns: AgencyAdCampaign[] = [];
  const campaignRows = Array.isArray(source.campaigns) ? source.campaigns : [];
  for (const row of campaignRows) {
    const campaign = normalizeStoredAgencyAdCampaign(row, now);
    if (campaign && !campaigns.some(existing => existing.id === campaign.id)) campaigns.push(campaign);
  }
  const updatedAt = Number(source.updatedAt);
  const revision = Number(source.revision);
  return {
    version: AGENCY_FUNNEL_VERSION,
    revision: Number.isFinite(revision) && revision >= 0 ? Math.floor(revision) : 0,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
    ...(text(source.updatedBy, 40) ? { updatedBy: text(source.updatedBy, 40) } : {}),
    products: products.slice(0, AGENCY_FUNNEL_LIMIT),
    campaigns: campaigns.slice(0, AGENCY_AD_LIMIT),
  };
}

export interface AgencyFunnelMetrics {
  /** 클릭률 = 클릭 / 노출 × 100. 0 impressions reads as 0, not NaN. */
  ctr: number;
  /** 구매전환율 = 구매 / 클릭 × 100. */
  cvr: number;
  /** Days since the product was registered, clamped at 0. */
  daysObserved: number;
  /** 2주 관찰 기간이 끝났고 아직 판정 전인 상품. */
  observationDue: boolean;
  /** Days since the last recorded change — the 1-week re-observation clock. */
  daysSinceChange: number;
  /** 변수 수정 뒤 1주가 지나 다시 판정할 때. */
  reobserveDue: boolean;
  bottleneck: AgencyFunnelBottleneck;
}

const percent = (part: number, whole: number): number =>
  whole > 0 ? Math.round((part / whole) * 10_000) / 100 : 0;

const daysBetween = (from: number, now: number): number => Math.max(0, Math.floor((now - from) / DAY_MS));

/**
 * Where the funnel broke, from the three numbers alone.
 *
 * The order matters: without enough exposure nothing downstream can be judged,
 * so that is said first instead of blaming an image that 40 people saw. After
 * that it is the plan's two gates — CTR (does the card earn the click) and CVR
 * (does the page earn the order).
 */
export function agencyFunnelBottleneck(impressions: number, clicks: number, orders: number): AgencyFunnelBottleneck {
  if (impressions < AGENCY_MIN_IMPRESSIONS) return 'no_exposure';
  const ctr = percent(clicks, impressions);
  if (ctr < AGENCY_CTR_TARGET_PCT) return 'thumbnail';
  const cvr = percent(orders, clicks);
  if (cvr < AGENCY_CVR_TARGET_PCT) return 'detail';
  return 'good';
}

export function agencyFunnelMetrics(product: AgencyFunnelProduct, now: number): AgencyFunnelMetrics {
  const daysObserved = daysBetween(product.registeredAt, now);
  const lastChange = product.changes[product.changes.length - 1];
  const daysSinceChange = lastChange ? daysBetween(lastChange.at, now) : 0;
  return {
    ctr: percent(product.clicks, product.impressions),
    cvr: percent(product.orders, product.clicks),
    daysObserved,
    observationDue: product.status === 'observing' && daysObserved >= AGENCY_OBSERVATION_DAYS,
    daysSinceChange,
    reobserveDue: product.status === 'reobserving'
      && Boolean(lastChange)
      && daysSinceChange >= AGENCY_REOBSERVATION_DAYS,
    bottleneck: agencyFunnelBottleneck(product.impressions, product.clicks, product.orders),
  };
}

/**
 * Append one single-variable change and move the row into re-observation.
 *
 * Moving the status is part of the cycle, not a convenience: a product that was
 * diagnosed and then edited is by definition being re-observed, and leaving it
 * in 관찰중 would make "2주 경과 진단 필요" fire a second time on the same
 * broken numbers. A dropped product stays dropped — you do not revive it by
 * editing a title.
 */
export function applyAgencyFunnelChange(
  product: AgencyFunnelProduct,
  change: { variable: unknown; note: unknown; at?: number },
  now: number,
): AgencyFunnelProduct {
  if (!isAgencyFunnelVariable(change.variable)) {
    throw new OfficeInputError('바꾼 변수(제목·대표이미지·가격·상세) 하나를 골라 주세요.', 'variable');
  }
  const at = stamp(change.at, now);
  const entry: AgencyFunnelChange = {
    at,
    variable: change.variable,
    note: text(change.note, AGENCY_FUNNEL_CHANGE_NOTE_MAX),
  };
  const changes = [...product.changes, entry].sort((a, b) => a.at - b.at).slice(-AGENCY_FUNNEL_CHANGE_LIMIT);
  const status: AgencyFunnelStatus = product.status === 'observing' || product.status === 'needs_fix'
    ? 'reobserving'
    : product.status;
  return { ...product, changes, status, updatedAt: now };
}

export type AgencyFunnelScope = 'real' | 'demo';

export function funnelProductsInScope(products: AgencyFunnelProduct[], scope: AgencyFunnelScope): AgencyFunnelProduct[] {
  return products.filter(product => (scope === 'demo' ? product.isDemo : !product.isDemo));
}

export interface AgencyFunnelSummary {
  total: number;
  observing: number;
  /** 2주가 지났는데 아직 판정하지 않은 상품. */
  dueForDiagnosis: number;
  needsFix: number;
  reobserving: number;
  reobserveDue: number;
  /** Numbers support 유지·스케일업 — the 3 products worth the time in the plan. */
  scaleUpCandidates: number;
  dropped: number;
  bottleneck: Record<AgencyFunnelBottleneck, number>;
  totals: { impressions: number; clicks: number; orders: number };
  /** Sum-based CTR/CVR for the scope, useful when there are many products. */
  ctr: number;
  cvr: number;
}

export function agencyFunnelSummary(products: AgencyFunnelProduct[], now: number): AgencyFunnelSummary {
  const summary: AgencyFunnelSummary = {
    total: products.length,
    observing: 0,
    dueForDiagnosis: 0,
    needsFix: 0,
    reobserving: 0,
    reobserveDue: 0,
    scaleUpCandidates: 0,
    dropped: 0,
    bottleneck: { no_exposure: 0, thumbnail: 0, detail: 0, good: 0 },
    totals: { impressions: 0, clicks: 0, orders: 0 },
    ctr: 0,
    cvr: 0,
  };
  for (const product of products) {
    const metrics = agencyFunnelMetrics(product, now);
    if (product.status === 'observing') summary.observing += 1;
    if (product.status === 'needs_fix') summary.needsFix += 1;
    if (product.status === 'reobserving') summary.reobserving += 1;
    if (product.status === 'dropped') summary.dropped += 1;
    if (metrics.observationDue) summary.dueForDiagnosis += 1;
    if (metrics.reobserveDue) summary.reobserveDue += 1;
    if (metrics.bottleneck === 'good' && product.status !== 'dropped') summary.scaleUpCandidates += 1;
    summary.bottleneck[metrics.bottleneck] += 1;
    summary.totals.impressions += product.impressions;
    summary.totals.clicks += product.clicks;
    summary.totals.orders += product.orders;
  }
  summary.ctr = percent(summary.totals.clicks, summary.totals.impressions);
  summary.cvr = percent(summary.totals.orders, summary.totals.clicks);
  return summary;
}

/**
 * The verdicts the server hands back with every read and write.
 *
 * Computed on the server so the screen cannot disagree with the stored numbers,
 * and returned with the write reply so a click never needs a second read.
 */
export interface AgencyFunnelDerived {
  generatedAt: number;
  /** Per-product verdict, keyed by id. */
  products: Record<string, AgencyFunnelMetrics>;
  summary: Record<AgencyFunnelScope, AgencyFunnelSummary>;
  /** 광고비 효율 판정 — rows plus per-scope totals, in the same reply. */
  ads: AgencyAdDerived;
}

export function agencyFunnelDerived(book: AgencyFunnelBook, now: number): AgencyFunnelDerived {
  const products: Record<string, AgencyFunnelMetrics> = {};
  for (const product of book.products) products[product.id] = agencyFunnelMetrics(product, now);
  return {
    generatedAt: now,
    products,
    summary: {
      real: agencyFunnelSummary(funnelProductsInScope(book.products, 'real'), now),
      demo: agencyFunnelSummary(funnelProductsInScope(book.products, 'demo'), now),
    },
    ads: agencyAdDerived(book.campaigns, now),
  };
}

const DEMO_PREFIX = 'demo-af-';

/**
 * Six sample products that walk the whole cycle: observation under way, two
 * weeks up with a broken image, clicks but no orders, a fresh one-variable fix
 * under re-observation, a winner, and a dropped one.
 *
 * They are obviously fake (샘플 names, example.com URLs) because a demo row that
 * looks real is worse than no demo at all — the boss has to be able to tell the
 * simulation from the shop at a glance.
 */
export function demoAgencyFunnelProducts(now: number): AgencyFunnelProduct[] {
  const day = DAY_MS;
  const rows: Array<{
    productName: string;
    daysAgo: number;
    impressions: number;
    clicks: number;
    orders: number;
    status: AgencyFunnelStatus;
    changes?: Array<{ daysAgo: number; variable: AgencyFunnelVariable; note: string }>;
    note: string;
    url?: string;
  }> = [
    {
      productName: '샤워기 필터 세트 (리필 6개)',
      daysAgo: 5,
      impressions: 320,
      clicks: 9,
      orders: 0,
      status: 'observing',
      note: '샘플 — 관찰 1주차(아직 판정 전)',
      url: 'https://example.com/sample/shower-filter',
    },
    {
      productName: '대형견 배변패드 100매',
      daysAgo: 16,
      impressions: 540,
      clicks: 6,
      orders: 0,
      status: 'observing',
      note: '샘플 — 2주 경과, 클릭률 1.1% (대표이미지 병목)',
      url: 'https://example.com/sample/dog-pad',
    },
    {
      productName: '위스키 글라스 2P 세트',
      daysAgo: 18,
      impressions: 1_240,
      clicks: 44,
      orders: 0,
      status: 'needs_fix',
      note: '샘플 — 클릭은 오는데 구매 0건 (상세페이지·가격 병목)',
      url: 'https://example.com/sample/whisky-glass',
    },
    {
      productName: '주방 실리콘 수세미 5P',
      daysAgo: 21,
      impressions: 90,
      clicks: 2,
      orders: 0,
      status: 'reobserving',
      changes: [{ daysAgo: 3, variable: 'thumbnail', note: '대표이미지를 흰 배경 단독컷으로 교체' }],
      note: '샘플 — 노출 부족으로 제목·대표이미지 1개만 수정 후 재관찰 중',
    },
    {
      productName: '차량용 무선 충전 거치대',
      daysAgo: 30,
      impressions: 2_100,
      clicks: 96,
      orders: 9,
      status: 'scale_up',
      note: '샘플 — 클릭률 4.6% · 구매전환 9.4% (스케일업 후보)',
      url: 'https://example.com/sample/car-charger',
    },
    {
      productName: '미니 가습기 300ml',
      daysAgo: 28,
      impressions: 320,
      clicks: 3,
      orders: 0,
      status: 'dropped',
      note: '샘플 — 2주 관찰 후 폐기 (같은 가격대에서 반복 실패)',
    },
  ];
  return rows.map((row, index) => {
    const registeredAt = now - row.daysAgo * day;
    const changes = (row.changes ?? []).map(change => ({
      at: now - change.daysAgo * day,
      variable: change.variable,
      note: change.note,
    }));
    return {
      id: `${DEMO_PREFIX}${index + 1}`,
      productName: row.productName,
      ...(row.url ? { smartstoreUrl: row.url } : {}),
      registeredAt,
      isDemo: true,
      impressions: row.impressions,
      clicks: row.clicks,
      orders: row.orders,
      lastUpdatedStatsAt: now - day,
      status: row.status,
      changes,
      note: row.note,
      createdAt: registeredAt,
      updatedAt: now - day,
    };
  });
}

/** Stable sample ids, so seeding twice replaces rather than duplicates. */
export function isDemoAgencyFunnelProductId(id: string): boolean {
  return id.startsWith(DEMO_PREFIX);
}
