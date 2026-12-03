// Order sheet → forwarder bulk-upload sheet.
//
// The shop's order export and the forwarder's upload form do not agree on
// anything: different field names, different order, one wants a US$ unit price
// and the other the won the customer paid, and the customs ID is a free-text
// column that a single missing digit turns into a failed clearance two weeks
// later. This module does that mapping once, in one place, and refuses to emit a
// row it cannot stand behind.
//
// The column set below is the working shape of 오마이집's 대량등록 sheet as of
// 2026-12-02 (their seller guide lists 대량 엑셀 업로드 · 선송장 · 송장 꾸미기).
// The actual template downloaded from the operator must be compared against
// `OHMYZIP_TEMPLATE.columns` before a real upload — hence `verified: false` and
// the warning the panel shows. Nothing here posts to the forwarder.

export const OHMYZIP_TEMPLATE = {
  id: 'ohmyzip-bulk-v0',
  label: '오마이집 대량등록 (v0)',
  verified: false,
  verifiedAt: '2026-12-02',
  note: '오마이집 사업자 대량 업로드 양식과 열 순서·필수값을 아직 1:1 대조하지 못했습니다. 실제 업로드 전에 오마이집에서 받은 양식과 이 표를 비교하세요.',
  columns: [
    { key: 'rowNo', header: 'No', required: false },
    { key: 'orderNo', header: '주문번호', required: true },
    { key: 'recipientName', header: '수취인명', required: true },
    { key: 'zipCode', header: '우편번호', required: true },
    { key: 'address1', header: '주소', required: true },
    { key: 'address2', header: '상세주소', required: false },
    { key: 'phone', header: '연락처1', required: true },
    { key: 'phone2', header: '연락처2', required: false },
    { key: 'customsId', header: '개인통관고유부호', required: true },
    { key: 'productNameEn', header: '상품명(영문)', required: true },
    { key: 'option', header: '옵션', required: false },
    { key: 'qty', header: '수량', required: true },
    { key: 'unitPriceUsd', header: '단가(USD)', required: true },
    { key: 'weightKg', header: '중량(kg)', required: true },
    { key: 'memo', header: '배송메모', required: false },
  ],
} as const;

export interface AgencyOrderLine {
  orderNo: string;
  recipientName: string;
  phone: string;
  phone2?: string;
  zipCode: string;
  address1: string;
  address2?: string;
  /** 개인통관고유부호 — P + 12 digits. */
  customsId: string;
  productNameKo?: string;
  productNameEn: string;
  option?: string;
  qty: number;
  /** US$ per unit, as the forwarder's customs declaration needs it. */
  unitPriceUsd: number;
  weightKg: number;
  memo?: string;
}

export interface OrderIssue {
  field: string;
  message: string;
}

export interface ValidatedOrder {
  line: AgencyOrderLine;
  issues: OrderIssue[];
}

const digits = (value: string) => value.replace(/[^0-9]/g, '');

/** Korean personal customs clearance code (개인통관고유부호): P + 12 digits (13 characters). */
export const CUSTOMS_ID_PATTERN = /^P\d{12}$/i;

export function validateOrder(line: AgencyOrderLine): OrderIssue[] {
  const issues: OrderIssue[] = [];
  if (!line.orderNo.trim()) issues.push({ field: 'orderNo', message: '주문번호가 없습니다.' });
  if (!line.recipientName.trim()) issues.push({ field: 'recipientName', message: '수취인명이 없습니다.' });
  if (!line.address1.trim()) issues.push({ field: 'address1', message: '주소가 없습니다.' });
  if (digits(line.zipCode).length !== 5) issues.push({ field: 'zipCode', message: '우편번호는 5자리여야 합니다.' });
  const phone = digits(line.phone);
  if (phone.length < 9 || phone.length > 11) issues.push({ field: 'phone', message: '연락처는 숫자 9~11자리여야 합니다.' });
  if (!CUSTOMS_ID_PATTERN.test(line.customsId.trim())) {
    issues.push({ field: 'customsId', message: '개인통관고유부호는 P + 숫자 12자리입니다.' });
  }
  if (!line.productNameEn.trim()) issues.push({ field: 'productNameEn', message: '영문 상품명이 없습니다.' });
  else if (!/^[\x20-\x7E]+$/.test(line.productNameEn)) issues.push({ field: 'productNameEn', message: '영문 상품명에는 한글·특수문자를 쓸 수 없습니다.' });
  if (!(line.qty >= 1)) issues.push({ field: 'qty', message: '수량은 1 이상이어야 합니다.' });
  if (!(line.unitPriceUsd > 0)) issues.push({ field: 'unitPriceUsd', message: '단가(USD)가 0입니다.' });
  if (!(line.weightKg > 0)) issues.push({ field: 'weightKg', message: '중량이 0입니다.' });
  // The forwarder joins 주소 and 상세주소 with "+" itself, so a "+" anywhere in
  // either address column splits the address in the wrong place. The detailed
  // address was missed by the first pass; it is the column people actually paste
  // "101동+1203호" into.
  const plusIn = [
    { field: 'address1', value: line.address1 },
    { field: 'address2', value: line.address2 ?? '' },
  ].filter(entry => entry.value.includes('+'));
  for (const entry of plusIn) {
    issues.push({ field: entry.field, message: '주소에 "+"가 있습니다. 오마이집은 "+"를 주소 구분자로 씁니다.' });
  }
  if (line.recipientName.includes('+')) {
    issues.push({ field: 'recipientName', message: '수취인명에 "+"가 있습니다. "+"는 주소 구분자로 쓰입니다.' });
  }
  return issues;
}

export type OhmyzipRow = Record<string, string>;

export function toOhmyzipRows(lines: AgencyOrderLine[]): OhmyzipRow[] {
  return lines.map((line, index) => ({
    rowNo: String(index + 1),
    orderNo: line.orderNo.trim(),
    recipientName: line.recipientName.trim(),
    zipCode: digits(line.zipCode),
    address1: line.address1.trim(),
    address2: (line.address2 ?? '').trim(),
    phone: digits(line.phone),
    phone2: digits(line.phone2 ?? ''),
    customsId: line.customsId.trim().toUpperCase(),
    productNameEn: line.productNameEn.trim(),
    option: (line.option ?? '').trim(),
    qty: String(line.qty),
    unitPriceUsd: line.unitPriceUsd.toFixed(2),
    weightKg: line.weightKg.toFixed(2),
    memo: (line.memo ?? '').trim(),
  }));
}

const csvCell = (value: string) => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** CSV with a UTF-8 BOM so Excel on a Korean Windows PC opens it in one piece. */
export function toCsv(rows: OhmyzipRow[], columns: ReadonlyArray<{ key: string; header: string }> = OHMYZIP_TEMPLATE.columns): string {
  const header = columns.map(column => csvCell(column.header)).join(',');
  const body = rows.map(row => columns.map(column => csvCell(row[column.key] ?? '')).join(','));
  return `\uFEFF${[header, ...body].join('\r\n')}`;
}

/**
 * A paste-friendly parser for the shop's own order export: comma- or
 * tab-separated, with a header row. Only the columns we can map are read; an
 * unknown header is ignored rather than guessed at.
 */
const HEADER_ALIASES: Record<string, keyof AgencyOrderLine> = {
  주문번호: 'orderNo',
  '주문번호(id)': 'orderNo',
  수취인: 'recipientName',
  수취인명: 'recipientName',
  받는사람: 'recipientName',
  우편번호: 'zipCode',
  주소: 'address1',
  기본주소: 'address1',
  상세주소: 'address2',
  연락처: 'phone',
  휴대폰번호: 'phone',
  수취인연락처: 'phone',
  개인통관고유부호: 'customsId',
  통관고유부호: 'customsId',
  상품명: 'productNameKo',
  '상품명(영문)': 'productNameEn',
  영문상품명: 'productNameEn',
  옵션: 'option',
  수량: 'qty',
  단가: 'unitPriceUsd',
  '단가(usd)': 'unitPriceUsd',
  중량: 'weightKg',
  '중량(kg)': 'weightKg',
  배송메모: 'memo',
};

/**
 * Split one CSV/TSV line, honouring double quotes.
 *
 * A plain `split(delimiter)` shifts every column after an address like
 * `"서울시 중구 세종대로 110, 101동 1203호"`, so the customs ID ends up in the
 * weight column and the row looks valid but is wrong — the failure only shows up
 * at the forwarder. Quoted cells keep their delimiter, `""` is one `"`, and an
 * unclosed quote runs to the end of the line instead of throwing away the row.
 * The delimiter is picked from the header so a tab export that contains commas
 * in text stays intact.
 */
export function splitDelimited(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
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
    if (char === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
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

export function parseOrderSheet(text: string): AgencyOrderLine[] {
  const lines = text.split(/\r?\n/).filter(line => line.trim());
  const [headerLine, ...rows] = lines;
  if (!headerLine) return [];
  const delimiter = headerLine.includes('\t') ? '\t' : ',';
  const split = (line: string) => splitDelimited(line, delimiter);
  const headers = split(headerLine).map(cell => HEADER_ALIASES[cell.toLowerCase()] ?? HEADER_ALIASES[cell]);
  return rows.map(cells => {
    const values = split(cells);
    const draft: Record<string, string> = {};
    headers.forEach((key, index) => {
      if (key) draft[key] = values[index] ?? '';
    });
    return {
      orderNo: draft.orderNo ?? '',
      recipientName: draft.recipientName ?? '',
      phone: draft.phone ?? '',
      zipCode: draft.zipCode ?? '',
      address1: draft.address1 ?? '',
      address2: draft.address2 ?? '',
      customsId: draft.customsId ?? '',
      productNameKo: draft.productNameKo ?? '',
      productNameEn: draft.productNameEn ?? '',
      option: draft.option ?? '',
      qty: Number(draft.qty ?? '1') || 0,
      unitPriceUsd: Number((draft.unitPriceUsd ?? '').replace(/[^0-9.]/g, '')) || 0,
      weightKg: Number((draft.weightKg ?? '').replace(/[^0-9.]/g, '')) || 0,
      memo: draft.memo ?? '',
    };
  });
}

/** Rows that must not be uploaded, with the reason. */
export function validateOrders(lines: AgencyOrderLine[]): ValidatedOrder[] {
  return lines.map(line => ({ line, issues: validateOrder(line) }));
}

/** What a person should read before pressing upload. */
export function exportSummary(checked: ValidatedOrder[]): { total: number; ready: number; broken: number; missingFields: string[] } {
  const broken = checked.filter(row => row.issues.length > 0);
  const missing = new Set<string>();
  for (const row of broken) for (const issue of row.issues) missing.add(issue.field);
  return {
    total: checked.length,
    ready: checked.length - broken.length,
    broken: broken.length,
    missingFields: [...missing],
  };
}
