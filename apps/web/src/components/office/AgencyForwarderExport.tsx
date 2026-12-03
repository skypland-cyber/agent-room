// 구매대행 스튜디오 — 주문서 → 배대지 대량등록 변환기.
//
// Paste the shop's order rows, get the forwarder's sheet back as CSV, and — more
// useful — get told which row would bounce at customs. The download is a file on
// this machine; nothing is uploaded to 오마이집 from here, because a wrong row
// there cannot be taken back.
import { useMemo, useState } from 'react';
import {
  OHMYZIP_TEMPLATE,
  exportSummary,
  parseOrderSheet,
  toCsv,
  toOhmyzipRows,
  validateOrders,
  type AgencyOrderLine,
} from '../../lib/agencyExcelExport.js';
import { Badge, Button, Card, Empty, Field, SectionTitle, TextArea } from './ui.js';
import { useI18n } from '../../i18n/index.js';

/** The 04번 pilot's fictional order — same shape as a real export, no real person. */
const SAMPLE = [
  '주문번호\t수취인명\t우편번호\t주소\t상세주소\t연락처\t개인통관고유부호\t영문상품명\t옵션\t수량\t단가(USD)\t중량(kg)\t배송메모',
  '2026-1202-0001\t홍길동\t04524\t서울시 중구 세종대로 110\t101동 1203호\t010-1234-5678\tP123456789012\tShower Filter Set with 6 Refills\t본품+리필6\t1\t11.86\t0.80\t부재 시 문 앞',
].join('\n');

const FIELD_LABEL: Record<string, string> = {
  orderNo: '주문번호',
  recipientName: '수취인명',
  zipCode: '우편번호',
  address1: '주소',
  phone: '연락처',
  customsId: '개인통관고유부호',
  productNameEn: '영문 상품명',
  qty: '수량',
  unitPriceUsd: '단가(USD)',
  weightKg: '중량(kg)',
};

export function AgencyForwarderExport({ initialSheet }: { initialSheet?: string } = {}) {
  const { t } = useI18n();
  const [raw, setRaw] = useState(initialSheet ?? '');
  const [lines, setLines] = useState<AgencyOrderLine[]>(() => (initialSheet ? parseOrderSheet(initialSheet) : []));
  const [parsed, setParsed] = useState(Boolean(initialSheet));

  const checked = useMemo(() => validateOrders(lines), [lines]);
  const summary = useMemo(() => exportSummary(checked), [checked]);

  const parse = (text: string) => {
    setRaw(text);
    setLines(parseOrderSheet(text));
    setParsed(true);
  };

  const download = () => {
    const ready = checked.filter(row => row.issues.length === 0).map(row => row.line);
    const csv = toCsv(toOhmyzipRows(ready));
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'ohmyzip-bulk-v0.csv';
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('forwarder.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('forwarder.hint')}</p>
          </div>
          <Badge tone={OHMYZIP_TEMPLATE.verified ? 'good' : 'warn'}>{t('forwarder.templateBadge')}</Badge>
        </div>
        <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
          {OHMYZIP_TEMPLATE.note}
        </p>
        {initialSheet ? (
          <p className="mt-2 rounded-lg border border-accent-tint-border bg-accent-tint px-3 py-2 text-[11px] leading-relaxed text-accent-deep">
            {t('agency.forwarder.fromOrder')}
          </p>
        ) : null}
      </Card>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <Card>
          <SectionTitle title={t('forwarder.paste')} hint={t('forwarder.pasteHint')} />
          <Field label={t('forwarder.sheet')}>
            <TextArea
              className="!min-h-[220px] !font-mono !text-[11px]"
              placeholder={`주문번호\t수취인명\t우편번호\t주소\t연락처\t개인통관고유부호\t영문상품명\t수량\t단가(USD)\t중량(kg)`}
              value={raw}
              onChange={event => setRaw(event.target.value)}
            />
          </Field>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Button onClick={() => parse(raw)} disabled={!raw.trim()}>{t('forwarder.parse')}</Button>
            <Button variant="ghost" onClick={() => parse(SAMPLE)}>{t('forwarder.sample')}</Button>
            <Button variant="quiet" onClick={() => { setRaw(''); setLines([]); setParsed(false); }}>{t('common.delete')}</Button>
          </div>
          <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">{t('forwarder.mapNote')}</p>
        </Card>

        <div className="grid content-start gap-4">
          <Card className="!p-4">
            <SectionTitle
              title={t('forwarder.result')}
              action={(
                <div className="flex flex-wrap gap-1.5">
                  <Badge tone="good">{t('forwarder.ready', { count: summary.ready })}</Badge>
                  <Badge tone={summary.broken ? 'bad' : 'neutral'}>{t('forwarder.broken', { count: summary.broken })}</Badge>
                </div>
              )}
            />
            {!parsed || lines.length === 0 ? <Empty>{t('forwarder.empty')}</Empty> : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-xs">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-wide text-ink-faint">
                      <th className="py-1 pr-2">{t('forwarder.col.order')}</th>
                      <th className="py-1 pr-2">{t('forwarder.col.recipient')}</th>
                      <th className="py-1 pr-2">{t('forwarder.col.item')}</th>
                      <th className="py-1 pr-2">{t('forwarder.col.qty')}</th>
                      <th className="py-1">{t('forwarder.col.usd')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {checked.map((row, index) => (
                      <tr key={`${row.line.orderNo}-${index}`} className={row.issues.length ? 'border-t border-rose-200 bg-rose-50/60' : 'border-t border-border-faint'}>
                        <td className="py-1.5 pr-2 font-mono text-[11px] text-ink-muted">{row.line.orderNo || '—'}</td>
                        <td className="py-1.5 pr-2 text-ink">{row.line.recipientName || '—'}</td>
                        <td className="py-1.5 pr-2 text-ink-muted">{row.line.productNameEn || '—'}</td>
                        <td className="py-1.5 pr-2 text-ink-muted">{row.line.qty}</td>
                        <td className="py-1.5 text-ink-muted">{row.line.unitPriceUsd.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {summary.missingFields.length > 0 ? (
                  <ul className="mt-2 grid gap-1">
                    {checked.filter(row => row.issues.length > 0).map((row, index) => (
                      <li key={`issue-${index}`} className="text-[11px] leading-relaxed text-rose-700">
                        {(row.line.orderNo || `#${index + 1}`)}: {row.issues.map(issue => `${FIELD_LABEL[issue.field] ?? issue.field} — ${issue.message}`).join(' / ')}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            )}
            <div className="mt-3 flex flex-wrap gap-1.5">
              <Button onClick={download} disabled={summary.ready === 0}>{t('forwarder.download')}</Button>
            </div>
          </Card>

          <Card className="!p-4">
            <SectionTitle title={t('forwarder.template')} hint={t('forwarder.templateHint')} />
            <div className="flex flex-wrap gap-1">
              {OHMYZIP_TEMPLATE.columns.map(column => (
                <span key={column.key} className={`rounded-md px-2 py-1 text-[10px] ${column.required ? 'bg-surface-sunken font-semibold text-ink' : 'bg-surface-soft text-ink-muted'}`}>
                  {column.header}
                </span>
              ))}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
