// 광고비 효율 판정 — 상품·캠페인별 광고비와 광고매출로 남길지 끌지 정한다.
//
// 퍼널 진단이 \"상품이 어디서 멈췄나\"를 본다면 이 판은 \"그 상품에 쓴 광고비가
// 남는 장사인가\"만 본다. 두 숫자와 마진율 하나면 답이 나오기 때문에, 답을
// 사람이 고르게 두지 않고 계산으로만 정한다:
//
//   실제 ROAS      = 광고매출 / 광고비 × 100
//   손익분기 ROAS  = 100 / 마진율 × 100   (마진율 30% → 333%)
//   순이익         = 광고매출 × 마진율 / 100 − 광고비
//
// 판정은 세 단계다. 손익분기×1.2 이상이면 \"유지/증액\", 손익분기~1.2배 사이는
// \"단가 하향/관찰\", 손익분기 미만은 \"OFF 권장\". 1.2배의 여유를 두는 이유는
// 광고 관리 화면이 며칠 단위로 흔들리기 때문이다 — 딱 손익분기에서 멈추면
// 다음 날 소폭 하락에 바로 적자가 된다.
//
// 네이버 검색광고 보고서 CSV는 형식이 판마다 조금씩 다르다(탭/쉼표, \"총비용\"
// vs \"총비용(VAT포함)\", 합계 행). 그래서 파서는 헤더 이름으로 열을 찾고,
// 캠페인 단위로 합산하며, 알아보지 못한 줄은 버리지 않고 skipped로 센다.
import { OfficeInputError, newOfficeId } from './office.js';

export type AgencyAdVerdict = 'increase' | 'watch' | 'off' | 'unknown';

export const AGENCY_AD_VERDICTS: AgencyAdVerdict[] = ['increase', 'watch', 'off', 'unknown'];

/** 손익분기 위로 이만큼은 남아야 \"유지/증액\" — 하루 이틀 흔들림에 적자로 돌지 않게. */
export const AGENCY_AD_INCREASE_MULTIPLIER = 1.2;

export const AGENCY_AD_LIMIT = 300;
export const AGENCY_AD_NAME_MAX = 120;
export const AGENCY_AD_NOTE_MAX = 300;
export const AGENCY_AD_MONEY_MAX = 9_999_999_999;
export const AGENCY_AD_CSV_MAX = 200_000;

export interface AgencyAdCampaign {
  id: string;
  /** 광고를 돌린 상품. 캠페인 이름만으로도 저장되지만, 상품과 묶어야 퍼널과 맞출 수 있다. */
  productName: string;
  /** 캠페인·광고그룹·키워드 이름. CSV에서는 이 이름으로 줄을 합산한다. */
  campaignName: string;
  /** 광고비 (원). */
  adSpend: number;
  /** 광고매출 (원) — 광고를 통해 발생한 전환매출. */
  adRevenue: number;
  /** 마진율 (%) — 광고비를 빼기 전 매출에서 남는 비율. */
  marginPct: number;
  isDemo: boolean;
  source: 'manual' | 'csv';
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export function emptyAgencyAdRow(now: number): AgencyAdCampaign {
  return {
    id: newOfficeId('ad'),
    productName: '',
    campaignName: '',
    adSpend: 0,
    adRevenue: 0,
    marginPct: 0,
    isDemo: false,
    source: 'manual',
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * "12,000원" / "32%" from a spreadsheet cell or a text field → a number.
 * A leading minus is treated as 0 rather than as a negative amount: a cost of
 * −50,000 is a typo, and storing it would silently pay the boss back.
 */
const numeric = (value: unknown): number => {
  if (typeof value === 'string') {
    if (value.trim().startsWith('-')) return 0;
    const cleaned = value.replace(/[^0-9.]/g, '');
    return cleaned ? Number(cleaned) : 0;
  }
  return Number(value);
};

const clampMoney = (value: unknown): number => {
  const number = numeric(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(AGENCY_AD_MONEY_MAX, Math.round(number));
};

const clampPercent = (value: unknown): number => {
  const number = numeric(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(100, Math.round(number * 10) / 10);
};

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/**
 * Build one row from untrusted input.
 *
 * `existing` is the row being edited: its id, demo flag and age are the store's
 * to keep. A row needs a campaign name — that is what a CSV row is keyed by and
 * what the verdict is read against.
 */
export function normalizeAgencyAdCampaign(
  input: Record<string, unknown>,
  now: number,
  existing?: AgencyAdCampaign,
): AgencyAdCampaign {
  const productName = text(input.productName, AGENCY_AD_NAME_MAX) || existing?.productName || '';
  const campaignName = text(input.campaignName, AGENCY_AD_NAME_MAX) || productName;
  if (!campaignName) throw new OfficeInputError('캠페인 이름이나 상품명이 필요합니다.', 'campaignName');

  const source = input.source === 'csv' || input.source === 'manual'
    ? input.source
    : existing?.source ?? 'manual';
  const note = input.note === undefined
    ? existing?.note
    : text(input.note, AGENCY_AD_NOTE_MAX) || undefined;

  return {
    id: existing?.id ?? (text(input.id, 60) || newOfficeId('ad')),
    productName,
    campaignName,
    adSpend: input.adSpend === undefined ? existing?.adSpend ?? 0 : clampMoney(input.adSpend),
    adRevenue: input.adRevenue === undefined ? existing?.adRevenue ?? 0 : clampMoney(input.adRevenue),
    marginPct: input.marginPct === undefined ? existing?.marginPct ?? 0 : clampPercent(input.marginPct),
    isDemo: existing ? existing.isDemo : Boolean(input.isDemo),
    source,
    ...(note ? { note } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

const timestamp = (value: unknown, fallback: number): number => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
};

/**
 * Read one row back from storage without touching its clock.
 *
 * `normalizeAgencyAdCampaign` stamps `updatedAt` with "now" because it builds a
 * row from a request. A stored document is not a request: re-reading it must
 * not make every row look edited today.
 */
export function normalizeStoredAgencyAdCampaign(input: unknown, now: number): AgencyAdCampaign | null {
  if (!input || typeof input !== 'object') return null;
  const row = input as Record<string, unknown>;
  const id = text(row.id, 60);
  const productName = text(row.productName, AGENCY_AD_NAME_MAX);
  const campaignName = text(row.campaignName, AGENCY_AD_NAME_MAX) || productName;
  if (!id || !campaignName) return null;
  const createdAt = timestamp(row.createdAt, now);
  const updatedAt = timestamp(row.updatedAt, createdAt);
  const note = text(row.note, AGENCY_AD_NOTE_MAX);
  return {
    id,
    productName,
    campaignName,
    adSpend: clampMoney(row.adSpend),
    adRevenue: clampMoney(row.adRevenue),
    marginPct: clampPercent(row.marginPct),
    isDemo: Boolean(row.isDemo),
    source: row.source === 'csv' ? 'csv' : 'manual',
    ...(note ? { note } : {}),
    createdAt,
    updatedAt,
  };
}

/** Fields a one-click row action may change. The demo flag and the source are not among them. */
export const AGENCY_AD_PATCH_FIELDS = [
  'productName',
  'campaignName',
  'adSpend',
  'adRevenue',
  'marginPct',
  'note',
] as const;

export interface AgencyAdMetrics {
  /** 실제 ROAS (%) — 광고매출 / 광고비 × 100. 광고비 0이면 0. */
  roas: number;
  /** 손익분기 ROAS (%) — 100 / 마진율 × 100. 마진율 0이면 판정 불가라 0. */
  breakEvenRoas: number;
  /** 광고매출 × 마진율 (%) — 광고비를 빼기 전 이익. */
  grossProfit: number;
  /** 광고비를 뺀 순이익 (원). 음수면 광고가 손해다. */
  netProfit: number;
  marginPct: number;
  verdict: AgencyAdVerdict;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * The verdict, from the numbers alone.
 *
 * A row with no ad spend or no margin rate cannot be judged: saying \"OFF\" there
 * would be blaming data that is missing, not losing money. Spend without any
 * revenue, on the other hand, is the clearest OFF there is.
 */
export function agencyAdVerdict(roas: number, breakEvenRoas: number): AgencyAdVerdict {
  if (!(breakEvenRoas > 0)) return 'unknown';
  if (roas >= breakEvenRoas * AGENCY_AD_INCREASE_MULTIPLIER) return 'increase';
  if (roas >= breakEvenRoas) return 'watch';
  return 'off';
}

export function agencyAdMetrics(row: AgencyAdCampaign): AgencyAdMetrics {
  const marginPct = clampPercent(row.marginPct);
  const roas = round1(row.adSpend > 0 ? (row.adRevenue / row.adSpend) * 100 : 0);
  // 100 / 30 × 100 is 333.333…, and 333.333 × 1.2 is 399.9999999… in binary
  // floating point. Judging on the displayed (rounded) numbers keeps the badge
  // and the two percentages on screen from ever disagreeing.
  const breakEvenRoas = round1(marginPct > 0 ? (100 / marginPct) * 100 : 0);
  const grossProfit = row.adRevenue * (marginPct / 100);
  return {
    roas,
    breakEvenRoas,
    grossProfit: Math.round(grossProfit),
    netProfit: Math.round(grossProfit - row.adSpend),
    marginPct,
    verdict: row.adSpend > 0 ? agencyAdVerdict(roas, breakEvenRoas) : 'unknown',
  };
}

export type AgencyAdScope = 'real' | 'demo';

export function agencyAdCampaignsInScope(rows: AgencyAdCampaign[], scope: AgencyAdScope): AgencyAdCampaign[] {
  return rows.filter(row => (scope === 'demo' ? row.isDemo : !row.isDemo));
}

export interface AgencyAdSummary {
  total: number;
  spend: number;
  revenue: number;
  grossProfit: number;
  netProfit: number;
  /** 가중 ROAS (%) — 합계 매출 / 합계 광고비. */
  roas: number;
  /** 가중 손익분기 ROAS (%) — 합계 마진율에서 다시 계산한 값. */
  breakEvenRoas: number;
  /** 합계 기준 마진율 (%). 매출이 0이면 0. */
  marginPct: number;
  verdicts: Record<AgencyAdVerdict, number>;
}

export function agencyAdSummary(rows: AgencyAdCampaign[]): AgencyAdSummary {
  const summary: AgencyAdSummary = {
    total: rows.length,
    spend: 0,
    revenue: 0,
    grossProfit: 0,
    netProfit: 0,
    roas: 0,
    breakEvenRoas: 0,
    marginPct: 0,
    verdicts: { increase: 0, watch: 0, off: 0, unknown: 0 },
  };
  for (const row of rows) {
    const metrics = agencyAdMetrics(row);
    summary.spend += row.adSpend;
    summary.revenue += row.adRevenue;
    summary.grossProfit += metrics.grossProfit;
    summary.netProfit += metrics.netProfit;
    summary.verdicts[metrics.verdict] += 1;
  }
  summary.roas = summary.spend > 0 ? round1((summary.revenue / summary.spend) * 100) : 0;
  summary.marginPct = summary.revenue > 0 ? round1((summary.grossProfit / summary.revenue) * 100) : 0;
  summary.breakEvenRoas = summary.marginPct > 0 ? round1((100 / summary.marginPct) * 100) : 0;
  return summary;
}

export interface AgencyAdDerived {
  generatedAt: number;
  rows: Record<string, AgencyAdMetrics>;
  summary: Record<AgencyAdScope, AgencyAdSummary>;
}

export function agencyAdDerived(rows: AgencyAdCampaign[], now: number): AgencyAdDerived {
  const perRow: Record<string, AgencyAdMetrics> = {};
  for (const row of rows) perRow[row.id] = agencyAdMetrics(row);
  return {
    generatedAt: now,
    rows: perRow,
    summary: {
      real: agencyAdSummary(agencyAdCampaignsInScope(rows, 'real')),
      demo: agencyAdSummary(agencyAdCampaignsInScope(rows, 'demo')),
    },
  };
}

// ─── 네이버 검색광고 보고서 CSV ─────────────────────────────────────────────

export interface NaverAdCsvRow {
  productName: string;
  campaignName: string;
  adSpend: number;
  adRevenue: number;
  marginPct: number;
  /** How many source lines were folded into this row. */
  lines: number;
}

export interface NaverAdCsvResult {
  rows: NaverAdCsvRow[];
  /** Lines that looked like data but could not be read (no name, no cost). */
  skipped: number;
  warnings: string[];
  delimiter: ',' | '\t';
  columns: { campaign?: string; product?: string; spend?: string; revenue?: string; margin?: string };
}

const HEADER_ALIASES: Record<'campaign' | 'product' | 'spend' | 'revenue' | 'margin', string[]> = {
  campaign: ['캠페인', '캠페인명', '캠페인이름', '광고그룹', '광고그룹명', '키워드', 'campaign', 'campaignname', 'adgroup', 'keyword', 'adgroupname'],
  product: ['상품명', '상품', '등록상품명', 'product', 'productname'],
  spend: ['총비용', '총비용vat포함', '비용', '광고비', '소진액', '지출', 'cost', 'spend', 'totalcost'],
  revenue: ['전환매출액', '전환매출', '광고매출', '매출액', '매출', 'revenue', 'conversionsales', 'conversionrevenue', 'sales'],
  margin: ['마진율', '마진', 'margin', 'marginrate', 'marginpct'],
};

/** Header text → comparison key: lower case, no spaces, no punctuation or unit. */
export function normalizeAdCsvHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, '')
    .replace(/["']/g, '')
    .replace(/\(([^)]*)\)/g, '$1')
    .toLowerCase()
    .replace(/[^0-9a-z가-힣]/g, '');
}

/** \"1,234,567원\" / \"₩1,234\" / \"12.5%\" → 1234567 / 1234 / 12.5 */
export function parseAdCsvNumber(value: string): number {
  const cleaned = value.replace(/[^0-9.\-]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.') return 0;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : 0;
}

function detectDelimiter(line: string): ',' | '\t' {
  return (line.match(/\t/g)?.length ?? 0) > (line.match(/,/g)?.length ?? 0) ? '\t' : ',';
}

/** Split one CSV line, honouring double quotes and escaped quotes. */
export function splitAdCsvLine(line: string, delimiter: ',' | '\t'): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? '';
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === delimiter) {
      cells.push(cell.trim());
      cell = '';
      continue;
    }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function findColumn(headers: string[], kind: keyof typeof HEADER_ALIASES): number {
  const aliases = HEADER_ALIASES[kind];
  // Exact match first, then \"contains\" so \"총비용(VAT포함)\" still finds 총비용.
  for (const alias of aliases) {
    const exact = headers.indexOf(alias);
    if (exact >= 0) return exact;
  }
  for (const alias of aliases) {
    const partial = headers.findIndex(header => header.includes(alias));
    if (partial >= 0) return partial;
  }
  return -1;
}

const TOTAL_ROW_NAMES = ['총합계', '합계', '전체', '총계', 'total', 'grandtotal'];

/**
 * Parse a NAVER search-ad report pasted from Excel or uploaded as .csv.
 *
 * The report's shape is not fixed across screens (일별/캠페인별/키워드별, with or
 * without VAT, tab or comma), so this reads the header to find the columns and
 * adds the rows up per campaign. `defaultMarginPct` fills in the margin rate for
 * reports that do not carry one — without it every row would be unjudgeable.
 */
export function parseNaverAdCsv(
  input: string,
  defaultMarginPct = 0,
  limit = AGENCY_AD_LIMIT,
): NaverAdCsvResult {
  const raw = (input ?? '').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const lines = raw.split('\n').map(line => line.trim()).filter(Boolean);
  const warnings: string[] = [];
  const fallbackMargin = clampPercent(defaultMarginPct);

  if (lines.length === 0) {
    return { rows: [], skipped: 0, warnings: ['붙여넣은 내용이 비어 있습니다.'], delimiter: ',', columns: {} };
  }

  // The header can be a few lines down (a report title, an account name, a period).
  let headerIndex = -1;
  let delimiter: ',' | '\t' = ',';
  let headers: string[] = [];
  let columns: NaverAdCsvResult['columns'] = {};
  for (let index = 0; index < Math.min(lines.length, 12); index += 1) {
    const line = lines[index] ?? '';
    const candidateDelimiter = detectDelimiter(line);
    const cellsOfLine = splitAdCsvLine(line, candidateDelimiter);
    const candidate = cellsOfLine.map(normalizeAdCsvHeader);
    const spend = findColumn(candidate, 'spend');
    const revenue = findColumn(candidate, 'revenue');
    const campaign = findColumn(candidate, 'campaign');
    if ((spend >= 0 || revenue >= 0) && (campaign >= 0 || candidate.length > 1)) {
      headerIndex = index;
      delimiter = candidateDelimiter;
      headers = candidate;
      columns = {
        ...(campaign >= 0 && cellsOfLine[campaign] ? { campaign: cellsOfLine[campaign] } : {}),
        ...(findColumn(candidate, 'product') >= 0 && cellsOfLine[findColumn(candidate, 'product')]
          ? { product: cellsOfLine[findColumn(candidate, 'product')] }
          : {}),
        ...(spend >= 0 && cellsOfLine[spend] ? { spend: cellsOfLine[spend] } : {}),
        ...(revenue >= 0 && cellsOfLine[revenue] ? { revenue: cellsOfLine[revenue] } : {}),
        ...(findColumn(candidate, 'margin') >= 0 && cellsOfLine[findColumn(candidate, 'margin')]
          ? { margin: cellsOfLine[findColumn(candidate, 'margin')] }
          : {}),
      };
      break;
    }
  }

  if (headerIndex < 0) {
    return {
      rows: [],
      skipped: lines.length,
      warnings: ['CSV 헤더에서 캠페인과 비용(또는 매출) 열을 찾지 못했습니다. 네이버 검색광고 보고서를 그대로 붙여넣어 주세요.'],
      delimiter,
      columns: {},
    };
  }

  const campaignIndex = findColumn(headers, 'campaign');
  const productIndex = findColumn(headers, 'product');
  const spendIndex = findColumn(headers, 'spend');
  const revenueIndex = findColumn(headers, 'revenue');
  const marginIndex = findColumn(headers, 'margin');

  if (spendIndex < 0) warnings.push('비용 열을 찾지 못해 광고비를 0으로 읽었습니다.');
  if (revenueIndex < 0) warnings.push('전환매출 열을 찾지 못해 광고매출을 0으로 읽었습니다. 판정이 전부 OFF로 나올 수 있습니다.');
  if (marginIndex < 0 && fallbackMargin <= 0) {
    warnings.push('CSV에 마진율이 없어 마진율 0으로 들어갑니다. 입력칸의 기본 마진율을 채우면 판정까지 계산합니다.');
  }

  const merged = new Map<string, NaverAdCsvRow>();
  let skipped = 0;
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const cells = splitAdCsvLine(lines[index] ?? '', delimiter);
    if (cells.length === 1 && !cells[0]) continue;
    const campaign = campaignIndex >= 0 ? (cells[campaignIndex] ?? '') : '';
    const product = productIndex >= 0 ? (cells[productIndex] ?? '') : '';
    const name = campaign || product;
    if (!name || TOTAL_ROW_NAMES.includes(normalizeAdCsvHeader(name))) {
      skipped += 1;
      continue;
    }
    const adSpend = spendIndex >= 0 ? clampMoney(parseAdCsvNumber(cells[spendIndex] ?? '')) : 0;
    const adRevenue = revenueIndex >= 0 ? clampMoney(parseAdCsvNumber(cells[revenueIndex] ?? '')) : 0;
    const marginRaw = marginIndex >= 0 ? parseAdCsvNumber(cells[marginIndex] ?? '') : 0;
    const marginPct = marginRaw > 0 ? clampPercent(marginRaw) : fallbackMargin;
    const existing = merged.get(name);
    if (existing) {
      existing.adSpend = clampMoney(existing.adSpend + adSpend);
      existing.adRevenue = clampMoney(existing.adRevenue + adRevenue);
      existing.lines += 1;
      if (!existing.productName && product) existing.productName = text(product, AGENCY_AD_NAME_MAX);
      continue;
    }
    merged.set(name, {
      productName: text(product, AGENCY_AD_NAME_MAX),
      campaignName: text(name, AGENCY_AD_NAME_MAX),
      adSpend,
      adRevenue,
      marginPct,
      lines: 1,
    });
  }

  const rows = [...merged.values()].sort((a, b) => b.adSpend - a.adSpend).slice(0, Math.max(1, limit));
  if (merged.size > rows.length) {
    warnings.push(`줄이 ${merged.size}개라 앞선 ${rows.length}개만 가져갑니다.`);
  }
  if (rows.length === 0 && skipped > 0) {
    warnings.push('읽을 수 있는 데이터 줄이 없었습니다.');
  }
  return { rows, skipped, warnings, delimiter, columns };
}

const DEMO_PREFIX = 'demo-ad-';

/** Stable sample ids, so seeding twice replaces rather than duplicates. */
export function isDemoAgencyAdId(id: string): boolean {
  return id.startsWith(DEMO_PREFIX);
}

/**
 * Five sample campaigns that walk every verdict: one clearly worth more money,
 * one just under the 1.2× line (관찰), and two that only lose money — the shape
 * a real account takes after a month of keyword ads.
 */
export function demoAgencyAdCampaigns(now: number): AgencyAdCampaign[] {
  const rows: Array<{
    productName: string;
    campaignName: string;
    adSpend: number;
    adRevenue: number;
    marginPct: number;
    note: string;
  }> = [
    {
      productName: '차량용 무선 충전 거치대',
      campaignName: '충전거치대_핵심키워드',
      adSpend: 180_000,
      adRevenue: 1_250_000,
      marginPct: 32,
      note: '샘플 — ROAS 694% (손익분기 313%) · 유지/증액',
    },
    {
      productName: '샤워기 필터 세트 (리필 6개)',
      campaignName: '샤워기필터_세트',
      adSpend: 220_000,
      adRevenue: 850_000,
      marginPct: 30,
      note: '샘플 — ROAS 386% (손익분기 333%) · 1.2배 미달, 단가 하향/관찰',
    },
    {
      productName: '대형견 배변패드 100매',
      campaignName: '배변패드_대형견',
      adSpend: 150_000,
      adRevenue: 390_000,
      marginPct: 22,
      note: '샘플 — ROAS 260% (손익분기 455%) · OFF 권장',
    },
    {
      productName: '미니 가습기 300ml',
      campaignName: '가습기_미니',
      adSpend: 90_000,
      adRevenue: 240_000,
      marginPct: 18,
      note: '샘플 — ROAS 267% (손익분기 556%) · OFF 권장',
    },
    {
      productName: '주방 실리콘 수세미 5P',
      campaignName: '실리콘수세미_5P',
      adSpend: 45_000,
      adRevenue: 160_000,
      marginPct: 40,
      note: '샘플 — ROAS 356% (손익분기 250%) · 유지/증액',
    },
  ];
  return rows.map((row, index) => ({
    id: `${DEMO_PREFIX}${index + 1}`,
    productName: row.productName,
    campaignName: row.campaignName,
    adSpend: row.adSpend,
    adRevenue: row.adRevenue,
    marginPct: row.marginPct,
    isDemo: true,
    source: 'manual',
    note: row.note,
    createdAt: now - (index + 1) * 24 * 60 * 60 * 1000,
    updatedAt: now - 24 * 60 * 60 * 1000,
  }));
}
