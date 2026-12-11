// Personal information is not a credential, and redactSecrets() does not catch
// it: a card's evidence, a deliverable's body or a room report is exported and
// shared, and a phone number or resident number pasted once travels with it.
// This module is the scan half of a warning gate — it answers "does this text
// carry something that looks like a real person's data?" without ever echoing
// the value back.
//
// Two rules shape everything here:
//
//   1. The warning never contains the matched text. Reporting the exposure
//      must not repeat it, so only the type, the count and the field name go
//      out. `maskPiiText` is for callers that deliberately want to rewrite
//      text; the scan itself keeps the original.
//   2. A warning is not a block. The board is the record of what happened, and
//      silently rewriting evidence would make it lie — so the default is to
//      accept and warn, and a deployment that wants refusal asks for it with
//      PII_GUARD_MODE=block (handled at the tool boundary, not here, so this
//      module stays pure and usable from the web app).
//
// The patterns are deliberately narrow: a false positive costs a sentence in a
// warning, but a pattern loose enough to flag every long number would train
// everyone to ignore the warning entirely.

export type PiiType =
  | 'mobile'
  | 'landline'
  | 'resident_id'
  | 'customs_code'
  | 'business_number'
  | 'email'
  | 'card_number'
  | 'passport';

export interface PiiTypeHit {
  type: PiiType;
  label: string;
  count: number;
}

export interface PiiScan {
  detected: boolean;
  /** Matches across every type. */
  total: number;
  hits: PiiTypeHit[];
  types: PiiType[];
}

export interface PiiFieldScan extends PiiScan {
  /** Names of the scanned fields that matched, in the order they were given. */
  fields: string[];
}

export interface PiiWarning {
  detected: true;
  types: PiiType[];
  labels: string[];
  count: number;
  fields?: string[];
  mode: PiiGuardMode;
  hint: string;
}

export type PiiGuardMode = 'warn' | 'block';

interface PiiRule {
  type: PiiType;
  label: string;
  /** Source only; each scan builds a fresh /g regex so lastIndex cannot leak. */
  source: string;
}

// Order matters for masking (email first, then the numbers it may contain) and
// is the order the warning lists the types in.
const RULES: PiiRule[] = [
  {
    type: 'email',
    label: '이메일',
    source: '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}',
  },
  {
    type: 'customs_code',
    label: '개인통관고유부호',
    // P + 12 digits, issued to one person and used as an import identity.
    source: '(?<![A-Za-z0-9])P\\d{12}(?!\\d)',
  },
  {
    type: 'resident_id',
    label: '주민등록번호',
    // 6 digits, a century/gender digit 1-8, then 6 digits. A bare 13-digit
    // number is flagged too: on this board it is far more likely an ID than a
    // quantity, and the cost of the guess is one warning line.
    source: '(?<!\\d)\\d{6}[- ]?[1-8]\\d{6}(?!\\d)',
  },
  {
    type: 'business_number',
    label: '사업자등록번호',
    source: '(?<!\\d)\\d{3}-\\d{2}-\\d{5}(?!\\d)',
  },
  {
    type: 'card_number',
    label: '카드번호',
    // Separated 16-digit card, and the 15-digit Amex grouping.
    source: '(?<!\\d)(?:\\d{4}-\\d{4}-\\d{4}-\\d{4}|\\d{4}-\\d{6}-\\d{5})(?!\\d)',
  },
  {
    type: 'passport',
    label: '여권번호',
    source: '(?<![A-Za-z0-9])[MSROD]\\d{8}(?![A-Za-z0-9])',
  },
  {
    type: 'mobile',
    label: '휴대폰 번호',
    // 010/011/016/017/018/019 with or without separators, and the +82 form
    // Korean phones are written in abroad.
    source: '(?<![\\d+])(?:\\+?82[- ]?)?0?1[016789][- ]?\\d{3,4}[- ]?\\d{4}(?!\\d)',
  },
  {
    type: 'landline',
    label: '유선 전화번호',
    // 02 and the 031-065 area codes.
    source: '(?<![\\d+])(?:\\+?82[- ]?)?0(?:2|[3-6][1-5])[- ]?\\d{3,4}[- ]?\\d{4}(?!\\d)',
  },
];

const ruleRegex = (rule: PiiRule): RegExp => new RegExp(rule.source, 'g');

export function scanPiiText(value: unknown): PiiScan {
  if (typeof value !== 'string' || value.length === 0) {
    return { detected: false, total: 0, hits: [], types: [] };
  }
  const hits: PiiTypeHit[] = [];
  let total = 0;
  for (const rule of RULES) {
    const matches = value.match(ruleRegex(rule));
    const count = matches?.length ?? 0;
    if (count === 0) continue;
    hits.push({ type: rule.type, label: rule.label, count });
    total += count;
  }
  return { detected: total > 0, total, hits, types: hits.map(hit => hit.type) };
}

/**
 * Scan several named fields at once. Empty or non-string values are skipped, so
 * callers can pass an argument list as it arrived without pre-filtering.
 */
export function scanPiiFields(fields: Array<[string, unknown]>): PiiFieldScan {
  const found: PiiFieldScan = { detected: false, total: 0, hits: [], types: [], fields: [] };
  const byType = new Map<PiiType, PiiTypeHit>();
  for (const [name, value] of fields) {
    const scan = scanPiiText(value);
    if (!scan.detected) continue;
    if (!found.fields.includes(name)) found.fields.push(name);
    found.total += scan.total;
    for (const hit of scan.hits) {
      const existing = byType.get(hit.type);
      if (existing) existing.count += hit.count;
      else byType.set(hit.type, { ...hit });
    }
  }
  found.hits = [...byType.values()];
  found.types = found.hits.map(hit => hit.type);
  found.detected = found.total > 0;
  return found;
}

/**
 * Rewrite every match as its type label. Used where storing the literal value
 * would defeat the purpose (a warning that is itself exported), never on the
 * board's evidence unless the sender asks for it.
 */
export function maskPiiText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return typeof value === 'string' ? value : '';
  let text = value;
  for (const rule of RULES) {
    text = text.replace(ruleRegex(rule), `[${rule.label}]`);
  }
  return text;
}

const WARN_HINT =
  'This text contains what looks like personal information (types above), and it was accepted as written. '
  + 'Replace real values with placeholders such as [휴대폰 번호] / [이메일] before this card, file or report '
  + 'leaves the room, and do not paste real values into evidence or a deliverable again.';

const BLOCK_HINT =
  'This text contains what looks like personal information (types above), so it was NOT stored. '
  + 'Remove or replace the values with placeholders such as [휴대폰 번호] / [이메일], then send it again.';

/** The wire shape of the warning. Null when nothing was found. */
export function piiWarningFor(scan: PiiScan, fields: string[] = [], mode: PiiGuardMode = 'warn'): PiiWarning | null {
  if (!scan.detected) return null;
  return {
    detected: true,
    types: scan.types,
    labels: scan.hits.map(hit => hit.label),
    count: scan.total,
    ...(fields.length > 0 ? { fields } : {}),
    mode,
    hint: mode === 'block' ? BLOCK_HINT : WARN_HINT,
  };
}
