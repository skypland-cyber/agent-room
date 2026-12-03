// 광고비 효율 판정 — 퍼널 진단 탭 안의 \"이 광고, 남는 장사인가\" 표.
//
// The 퍼널 board answers where a product stops. This one answers whether the
// money spent on it comes back: the two numbers an ad report already carries
// (spend, revenue) plus the margin rate decide 유지/증액 · 관찰 · OFF, so nobody
// has to keep a verdict in their head.
//
// Why it lives inside AgencyFunnelBoard rather than on its own tab:
//   · the same product list is the key for both tables, and
//   · the campaign rows are stored in the funnel document, so showing both
//     costs one GET. An extra tab would have doubled the free-tier reads.
//
// The CSV panel parses in the browser for the preview (so the boss sees what
// will be imported before anything is written) and sends the raw text once on
// import. The server re-parses it, because a browser is not a validator.
import { useEffect, useState } from 'react';
import type {
  AgencyAdCampaign,
  AgencyAdMetrics,
  AgencyAdScope,
  AgencyAdSummary,
  AgencyAdVerdict,
  NaverAdCsvResult,
} from '@agent-room/shared';
import { AGENCY_AD_CSV_MAX, parseNaverAdCsv } from '@agent-room/shared';
import { Badge, Button, Card, Empty, Field, Input, SectionTitle, TextArea } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';

const won = (value: number): string => `${Math.round(value).toLocaleString('ko-KR')}원`;
const pct = (value: number): string => `${value.toLocaleString('ko-KR')}%`;
const number = (value: string): number => {
  const parsed = Number(value.replace(/[^0-9.]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
};

const VERDICT_KEY: Record<AgencyAdVerdict, MessageKey> = {
  increase: 'ads.verdict.increase',
  watch: 'ads.verdict.watch',
  off: 'ads.verdict.off',
  unknown: 'ads.verdict.unknown',
};

const VERDICT_TONE: Record<AgencyAdVerdict, 'good' | 'warn' | 'bad' | 'neutral'> = {
  increase: 'good',
  watch: 'warn',
  off: 'bad',
  unknown: 'neutral',
};

function Kpi({ label, value, hint, tone = 'text-ink' }: { label: string; value: string; hint?: string; tone?: string }) {
  return (
    <div className="rounded-xl border border-border bg-surface-soft px-3 py-2.5">
      <p className="text-[11px] font-semibold text-ink-soft">{label}</p>
      <p className={`mt-0.5 text-lg font-bold leading-tight ${tone}`}>{value}</p>
      {hint ? <p className="mt-0.5 text-[11px] leading-snug text-ink-faint">{hint}</p> : null}
    </div>
  );
}

export function AdEfficiencyBoard({
  rows,
  summary,
  metrics,
  scope,
  demoCount,
  loading,
  busy,
  onSeed,
  onImport,
  onSave,
  onDelete,
}: {
  rows: AgencyAdCampaign[];
  summary: AgencyAdSummary | null;
  metrics: Record<string, AgencyAdMetrics> | undefined;
  scope: AgencyAdScope;
  demoCount: number;
  loading: boolean;
  busy: string | null;
  onSeed: (enabled: boolean) => void;
  onImport: (csv: string, marginPct: number) => Promise<boolean>;
  onSave: (campaign: Record<string, unknown>) => Promise<boolean>;
  onDelete: (row: AgencyAdCampaign) => void;
}) {
  const { t } = useI18n();
  const [csv, setCsv] = useState('');
  const [marginText, setMarginText] = useState('30');
  const [preview, setPreview] = useState<NaverAdCsvResult | null>(null);
  const [csvNote, setCsvNote] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const margin = number(marginText);
  const importing = busy === 'ads:import';

  const previewRows = (text: string, marginPct: number) => {
    const result = parseNaverAdCsv(text, marginPct);
    setPreview(result);
    setCsvNote(result.rows.length === 0 ? t('ads.csv.empty') : null);
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    if (text.length > AGENCY_AD_CSV_MAX) {
      setCsvNote(t('ads.csv.tooBig'));
      return;
    }
    setCsv(text);
    previewRows(text, margin);
  };

  const runImport = async () => {
    if (!csv.trim()) return;
    const ok = await onImport(csv, margin);
    if (ok) {
      setCsv('');
      setPreview(null);
      setCsvNote(null);
    }
  };

  const counted = summary
    ? summary.verdicts.increase + summary.verdicts.watch + summary.verdicts.off + summary.verdicts.unknown
    : 0;

  return (
    <div className="grid gap-3">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('ads.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('ads.hint')}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="ghost" onClick={() => onSeed(demoCount === 0)} disabled={busy !== null}>
              {demoCount > 0 ? t('ads.clearDemo') : t('ads.seed')}
            </Button>
            <Button onClick={() => setAdding(value => !value)} disabled={busy !== null}>
              {adding ? t('common.close') : `+ ${t('ads.add')}`}
            </Button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          <Kpi label={t('ads.kpi.spend')} value={won(summary?.spend ?? 0)} hint={t('ads.kpi.judged', { count: counted })} />
          <Kpi label={t('ads.kpi.revenue')} value={won(summary?.revenue ?? 0)} />
          <Kpi
            label={t('ads.kpi.roas')}
            value={summary && summary.spend > 0 ? pct(summary.roas) : '—'}
            hint={summary && summary.breakEvenRoas > 0 ? t('ads.metric.breakEvenHint', { value: summary.breakEvenRoas }) : undefined}
            tone={(summary?.netProfit ?? 0) < 0 ? 'text-rose-700' : 'text-ink'}
          />
          <Kpi
            label={t('ads.kpi.breakEven')}
            value={summary && summary.breakEvenRoas > 0 ? pct(summary.breakEvenRoas) : '—'}
            hint={`${t('ads.metric.margin')} ${summary ? pct(summary.marginPct) : '—'}`}
          />
          <Kpi
            label={t('ads.kpi.profit')}
            value={won(summary?.netProfit ?? 0)}
            hint={
              summary
                ? t('ads.kpi.counts', {
                  increase: summary.verdicts.increase,
                  watch: summary.verdicts.watch,
                  off: summary.verdicts.off,
                })
                : undefined
            }
            tone={(summary?.netProfit ?? 0) < 0 ? 'text-rose-700' : 'text-emerald-700'}
          />
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">{t('ads.rule')}</p>
        {scope === 'demo' ? (
          <p className="mt-2 rounded-lg border border-accent-tint-border bg-accent-tint px-3 py-1.5 text-[11px] font-semibold leading-relaxed text-accent-deep">
            {t('agency.live.demoOnly')}
          </p>
        ) : null}
      </Card>

      <Card className="!p-4">
        <SectionTitle title={t('ads.csv.title')} hint={t('ads.csv.hint')} />
        <div className="mt-2 grid gap-2">
          <TextArea
            rows={4}
            value={csv}
            spellCheck={false}
            onChange={event => {
              setCsv(event.target.value);
              setPreview(null);
              setCsvNote(null);
            }}
            placeholder={t('ads.csv.placeholder')}
            className="!font-mono !text-[11px]"
          />
          <div className="flex flex-wrap items-end gap-2">
            <Field label={t('ads.csv.defaultMargin')}>
              <Input
                inputMode="decimal"
                className="!w-24 !py-1.5 !text-xs"
                value={marginText}
                onChange={event => setMarginText(event.target.value)}
              />
            </Field>
            <label className="inline-flex cursor-pointer items-center rounded-lg border border-border bg-white px-3 py-2 text-xs font-semibold text-ink-muted hover:text-ink">
              {t('ads.csv.file')}
              <input
                type="file"
                accept=".csv,.txt,text/csv,text/plain"
                className="hidden"
                onChange={event => { void onFile(event.target.files?.[0]); event.target.value = ''; }}
              />
            </label>
            <Button variant="quiet" onClick={() => previewRows(csv, margin)} disabled={!csv.trim()}>
              {t('ads.csv.preview')}
            </Button>
            <Button onClick={() => void runImport()} disabled={!csv.trim() || importing}>
              {importing ? t('ads.saving') : t('ads.csv.import')}
            </Button>
          </div>
          {preview ? (
            <div className="rounded-lg border border-border bg-surface-soft p-2.5">
              <p className="text-[11px] font-semibold text-ink">
                {preview.rows.length > 0
                  ? t('ads.csv.parsed', { count: preview.rows.length })
                  : t('ads.csv.empty')}
              </p>
              {preview.rows.length > 0 ? (
                <p className="mt-0.5 text-[11px] text-ink-faint">
                  {preview.rows
                    .slice(0, 3)
                    .map(row => `${row.campaignName} ${won(row.adSpend)} / ${won(row.adRevenue)}`)
                    .join(' · ')}
                  {preview.rows.length > 3 ? ' …' : ''}
                </p>
              ) : null}
              {preview.warnings.map(warning => (
                <p key={warning} className="mt-1 text-[11px] leading-relaxed text-amber-800">· {warning}</p>
              ))}
            </div>
          ) : null}
          {csvNote ? <p className="text-[11px] text-rose-700">{csvNote}</p> : null}
        </div>
      </Card>

      {adding ? (
        <AdForm busy={busy !== null} onSave={onSave} onDone={() => setAdding(false)} />
      ) : null}

      <Card className="!p-3 sm:!p-4">
        <SectionTitle
          title={t('ads.list.title')}
          hint={t('ads.list.hint')}
          action={<Badge tone={scope === 'demo' ? 'info' : 'good'}>{scope === 'demo' ? t('agency.live.scope.demo') : t('agency.live.scope.real')}</Badge>}
        />
        {loading ? (
          <Empty>{t('office.loading.office')}</Empty>
        ) : rows.length === 0 ? (
          <Empty>{scope === 'demo' ? t('ads.demoEmpty') : t('ads.empty')}</Empty>
        ) : (
          <div className="grid gap-2.5">
            {rows.map(row => (
              <AdRow
                key={row.id}
                row={row}
                metrics={metrics?.[row.id]}
                busy={busy}
                onSave={onSave}
                onDelete={() => onDelete(row)}
              />
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function AdRow({
  row,
  metrics,
  busy,
  onSave,
  onDelete,
}: {
  row: AgencyAdCampaign;
  metrics: AgencyAdMetrics | undefined;
  busy: string | null;
  onSave: (campaign: Record<string, unknown>) => Promise<boolean>;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [spend, setSpend] = useState(String(row.adSpend));
  const [revenue, setRevenue] = useState(String(row.adRevenue));
  const [margin, setMargin] = useState(String(row.marginPct));
  const working = busy === `ads:${row.id}`;

  useEffect(() => {
    setSpend(String(row.adSpend));
    setRevenue(String(row.adRevenue));
    setMargin(String(row.marginPct));
  }, [row.adSpend, row.adRevenue, row.marginPct]);

  const dirty = number(spend) !== row.adSpend || number(revenue) !== row.adRevenue || number(margin) !== row.marginPct;
  const verdict = metrics?.verdict ?? 'unknown';
  const hint = !(row.adSpend > 0)
    ? t('ads.needSpend')
    : !(row.marginPct > 0)
      ? t('ads.needMargin')
      : verdict === 'off'
        ? t('ads.offHint')
        : undefined;

  return (
    <div className="rounded-xl border border-border bg-white p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={row.isDemo ? 'info' : 'good'}>
              <span className="whitespace-nowrap">{row.isDemo ? t('agency.order.demo') : t('agency.order.real')}</span>
            </Badge>
            <Badge tone="neutral">
              <span className="whitespace-nowrap">{row.source === 'csv' ? t('ads.source.csv') : t('ads.source.manual')}</span>
            </Badge>
            <Badge tone={VERDICT_TONE[verdict]}>
              <span className="whitespace-nowrap">{t(VERDICT_KEY[verdict])}</span>
            </Badge>
          </div>
          <p className="mt-1 break-words text-sm font-semibold leading-snug text-ink">{row.campaignName}</p>
          {row.productName && row.productName !== row.campaignName ? (
            <p className="mt-0.5 break-words text-[11px] text-ink-soft">{row.productName}</p>
          ) : null}
        </div>
        <div className="grid w-full grid-cols-3 gap-3 text-right sm:w-auto">
          <div>
            <p className="text-sm font-bold text-ink">{metrics && row.adSpend > 0 ? pct(metrics.roas) : '—'}</p>
            <p className="text-[11px] text-ink-soft">{t('ads.metric.roas')}</p>
          </div>
          <div>
            <p className="text-sm font-bold text-ink">{metrics && metrics.breakEvenRoas > 0 ? pct(metrics.breakEvenRoas) : '—'}</p>
            <p className="text-[11px] text-ink-soft">{t('ads.metric.breakEven')}</p>
          </div>
          <div>
            <p className={`text-sm font-bold ${(metrics?.netProfit ?? 0) < 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
              {metrics ? won(metrics.netProfit) : '—'}
            </p>
            <p className="text-[11px] text-ink-soft">{t('ads.metric.profit')}</p>
          </div>
        </div>
      </div>

      <div className="mt-2 grid grid-cols-3 gap-1.5 sm:max-w-md">
        <Field label={t('ads.metric.spend')}>
          <Input inputMode="numeric" className="!px-2 !py-1.5 !text-right !text-xs" value={spend} onChange={event => setSpend(event.target.value)} />
        </Field>
        <Field label={t('ads.metric.revenue')}>
          <Input inputMode="numeric" className="!px-2 !py-1.5 !text-right !text-xs" value={revenue} onChange={event => setRevenue(event.target.value)} />
        </Field>
        <Field label={t('ads.metric.margin')}>
          <Input inputMode="decimal" className="!px-2 !py-1.5 !text-right !text-xs" value={margin} onChange={event => setMargin(event.target.value)} />
        </Field>
      </div>

      {hint ? <p className="mt-1 text-[11px] leading-relaxed text-ink-faint">{hint}</p> : null}

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <Button
          variant="ghost"
          disabled={working || !dirty}
          onClick={() => {
            void onSave({ id: row.id, adSpend: number(spend), adRevenue: number(revenue), marginPct: number(margin) });
          }}
        >
          {working ? t('ads.saving') : t('ads.save')}
        </Button>
        <Button variant="danger" className="ml-auto" onClick={onDelete} disabled={working}>
          {t('common.delete')}
        </Button>
      </div>
    </div>
  );
}

function AdForm({
  busy,
  onSave,
  onDone,
}: {
  busy: boolean;
  onSave: (campaign: Record<string, unknown>) => Promise<boolean>;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const [product, setProduct] = useState('');
  const [campaign, setCampaign] = useState('');
  const [spend, setSpend] = useState('');
  const [revenue, setRevenue] = useState('');
  const [margin, setMargin] = useState('30');
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async () => {
    if (!product.trim() && !campaign.trim()) {
      setFormError(t('ads.form.required'));
      return;
    }
    setFormError(null);
    const ok = await onSave({
      productName: product.trim(),
      campaignName: campaign.trim(),
      adSpend: number(spend),
      adRevenue: number(revenue),
      marginPct: number(margin),
    });
    if (ok) onDone();
  };

  return (
    <Card className="!p-4">
      <SectionTitle title={t('ads.form.title')} hint={t('ads.form.hint')} />
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        <Field label={t('ads.form.product')}>
          <Input value={product} onChange={event => setProduct(event.target.value)} />
        </Field>
        <Field label={t('ads.form.campaign')}>
          <Input value={campaign} onChange={event => setCampaign(event.target.value)} />
        </Field>
        <Field label={t('ads.form.margin')}>
          <Input inputMode="decimal" value={margin} onChange={event => setMargin(event.target.value)} />
        </Field>
        <Field label={t('ads.form.spend')}>
          <Input inputMode="numeric" value={spend} onChange={event => setSpend(event.target.value)} />
        </Field>
        <Field label={t('ads.form.revenue')}>
          <Input inputMode="numeric" value={revenue} onChange={event => setRevenue(event.target.value)} />
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-rose-700">{formError ?? ''}</span>
        <Button onClick={() => void submit()} disabled={busy}>{busy ? t('ads.saving') : t('ads.form.save')}</Button>
      </div>
    </Card>
  );
}
