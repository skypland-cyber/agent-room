// 경쟁사 불만 리뷰 분석기 — paste the bad reviews, get the page copy that answers them.
//
// Layout follows the question the seller asks in order: what do people complain
// about (the bars), which of those should the page answer first (the ranking),
// and what exactly do I paste at the top of my page (the solution box). Every
// action here is a copy — nothing is sent anywhere, and the reviews stay in the
// browser.
//
// The `sample` badge is not decoration: the demo lines are invented, and a seller
// who mistakes them for real market data would write copy for a complaint nobody
// made. The badge appears both on the button and on the result while the sample
// is loaded, and disappears as soon as the text is edited.
import { useMemo, useRef, useState } from 'react';
import {
  SAMPLE_REVIEWS,
  analyzeReviews,
  insightToText,
  playbookFor,
  type ComplaintType,
} from '../../lib/agencyReviewInsight.js';
import { copyText } from '../../lib/copy.js';
import { Badge, Button, Card, Empty, Field, Input, SectionTitle, TextArea } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';

const TYPE_KEY: Record<ComplaintType, MessageKey> = {
  size: 'reviews.type.size',
  finish: 'reviews.type.finish',
  missing: 'reviews.type.missing',
  manual: 'reviews.type.manual',
  shipping: 'reviews.type.shipping',
  price: 'reviews.type.price',
  other: 'reviews.type.other',
};

const TONE: Record<ComplaintType, string> = {
  size: 'bg-sky-500',
  finish: 'bg-violet-500',
  missing: 'bg-amber-500',
  manual: 'bg-teal-500',
  shipping: 'bg-rose-500',
  price: 'bg-emerald-500',
  other: 'bg-slate-400',
};

export function AgencyReviewAnalyzer() {
  const { t } = useI18n();
  const [productName, setProductName] = useState('');
  const [raw, setRaw] = useState('');
  const [isSample, setIsSample] = useState(false);
  const [open, setOpen] = useState<ComplaintType | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const insight = useMemo(() => analyzeReviews(raw), [raw]);
  const actionable = insight.buckets.filter(bucket => bucket.count > 0 && bucket.type !== 'other');

  const loadSample = () => {
    setProductName('욕실 샤워기 필터 (경쟁사)');
    setRaw(SAMPLE_REVIEWS);
    setIsSample(true);
    setOpen(null);
  };

  const clear = () => {
    setRaw('');
    setIsSample(false);
    setOpen(null);
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      setRaw(text);
      setIsSample(false);
    } catch {
      // An unreadable file leaves the current text alone; the seller can paste instead.
    }
  };

  const copy = (text: string, message: string) => {
    if (text.trim()) void copyText(text, message);
  };

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('reviews.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('reviews.hint')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {isSample ? <Badge tone="warn">sample</Badge> : null}
            <Button variant="ghost" onClick={loadSample}>{t('reviews.sample')}</Button>
            <Button variant="quiet" onClick={() => fileRef.current?.click()}>{t('reviews.upload')}</Button>
            <Button variant="quiet" onClick={clear} disabled={!raw}>{t('reviews.clear')}</Button>
          </div>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept=".csv,.txt,text/csv,text/plain"
          className="hidden"
          onChange={event => { void onFile(event.target.files?.[0]); event.target.value = ''; }}
        />
        <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <Field label={t('reviews.input')} hint={t('reviews.inputHint')}>
            <TextArea
              rows={12}
              value={raw}
              placeholder={t('reviews.inputPlaceholder')}
              onChange={event => { setRaw(event.target.value); setIsSample(false); }}
            />
          </Field>
          <div className="grid content-start gap-3">
            <Field label={t('reviews.product')} hint={t('reviews.productHint')}>
              <Input value={productName} placeholder={t('reviews.productPlaceholder')} onChange={event => setProductName(event.target.value)} />
            </Field>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label={t('reviews.total')} value={String(insight.total)} />
              <Stat label={t('reviews.lowRated')} value={insight.rated > 0 ? String(insight.lowRated) : '—'} />
              <Stat
                label={t('reviews.top')}
                value={insight.top ? t(TYPE_KEY[insight.top.type]) : '—'}
                strong={Boolean(insight.top)}
              />
              <Stat label={t('reviews.other')} value={String(insight.other)} />
            </div>
            <p className="text-[11px] leading-relaxed text-ink-faint">{t('reviews.multiNote')}</p>
            <Button
              variant="quiet"
              disabled={actionable.length === 0}
              onClick={() => copy(insightToText(insight, productName), t('reviews.copiedAll'))}
            >
              {t('reviews.copyAll')}
            </Button>
          </div>
        </div>
      </Card>

      {actionable.length === 0 ? (
        <Card className="!p-4"><Empty>{t('reviews.empty')}</Empty></Card>
      ) : (
        <div className="grid gap-3">
          {actionable.map(bucket => {
            const playbook = playbookFor(bucket.type, productName);
            const expanded = open === bucket.type;
            return (
              <Card key={bucket.type} className="!p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${TONE[bucket.type]}`} />
                    <p className="truncate text-sm font-semibold text-ink">{t(TYPE_KEY[bucket.type])}</p>
                  </div>
                  <p className="text-xs font-semibold text-ink">
                    {bucket.count}{t('reviews.countUnit')} · {bucket.ratio.toFixed(0)}%
                  </p>
                </div>

                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
                  <div className={`h-full rounded-full ${TONE[bucket.type]}`} style={{ width: `${Math.min(bucket.ratio, 100)}%` }} />
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-ink-faint">{t('reviews.hits')}</span>
                  {bucket.hits.map(hit => (
                    <span key={hit} className="rounded-full border border-border-faint bg-surface-sunken px-2 py-0.5 text-[10px] text-ink-soft">{hit}</span>
                  ))}
                </div>

                {bucket.examples.length > 0 ? (
                  <ul className="mt-2 grid gap-1">
                    {bucket.examples.map((example, index) => (
                      <li key={`${bucket.type}-${index}`} className="rounded-lg border border-border-faint bg-white px-3 py-1.5 text-[11px] leading-relaxed text-ink-soft">
                        “{example}”
                      </li>
                    ))}
                  </ul>
                ) : null}

                <div className="mt-3 rounded-xl border border-accent bg-accent-tint/60 px-3 py-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-accent-deep">{t('reviews.solution')}</p>
                      <p className="mt-1 text-xs leading-relaxed text-ink">{playbook.solution}</p>
                    </div>
                    <Button variant="ghost" className="shrink-0 whitespace-nowrap" onClick={() => copy(playbook.solution, t('reviews.copiedSolution'))}>
                      {t('reviews.copySolution')}
                    </Button>
                  </div>
                </div>

                <div className="mt-2">
                  <button
                    type="button"
                    onClick={() => setOpen(expanded ? null : bucket.type)}
                    className="text-[11px] font-semibold text-accent-deep underline decoration-dotted underline-offset-2"
                  >
                    {expanded ? t('reviews.hideChecklist') : t('reviews.showChecklist')}
                  </button>
                  {expanded ? (
                    <ul className="mt-2 grid gap-1">
                      {playbook.checklist.map(item => (
                        <li key={item} className="flex items-start gap-1.5 text-[11px] leading-relaxed text-ink-soft">
                          <span className="mt-0.5 text-accent-deep">☐</span>
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={`min-w-0 rounded-lg px-2.5 py-2 ${strong ? 'bg-ink text-white' : 'bg-surface-sunken'}`}>
      <p className={`truncate text-[10px] font-semibold uppercase leading-tight tracking-wide ${strong ? 'text-white/70' : 'text-ink-faint'}`}>{label}</p>
      <p className={`mt-0.5 truncate text-xs font-semibold ${strong ? 'text-white' : 'text-ink'}`}>{value}</p>
    </div>
  );
}
