// 검색키워드 분석 — 메인 키워드 하나로 조합·상품명·위험어·경쟁강도를 본다.
//
// This tab is a calculator and nothing else: no Redis key, no saved document,
// no interval. That is a deliberate budget decision — the 퍼널 진단 tab already
// owns the free tier's reads, and keyword exploration happens in bursts while
// the boss is looking for a product.
//
// The four panels read in the order a listing is actually made:
//   1. 조합 — which long-tail phrases the product could rank for.
//   2. 상품명 — three placements of those phrases inside the 50-character rule.
//   3. 금지어 — what must not appear in the name, and why.
//   4. 경쟁강도 — whether the phrase is worth spending an ad budget on.
//
// The forbidden-word check runs on everything above it, so changing the name
// changes the warning badge without pressing anything.
import { useEffect, useMemo, useState } from 'react';
import type {
  ForbiddenCategory,
  KeywordComboKind,
  KeywordSourceStatus,
  ProductNameSuggestion,
} from '@agent-room/shared';
import {
  FORBIDDEN_TERMS,
  KEYWORD_API_ENV,
  KEYWORD_SAMPLE,
  SMARTSTORE_NAME_LIMIT,
  analyzeKeywordCompetition,
  buildKeywordCombos,
  buildProductNameSuggestions,
  scanForbiddenWords,
  splitKeywordTargets,
} from '@agent-room/shared';
import { getKeywordSourceStatus } from '../../lib/officeApi.js';
import { Badge, Button, Card, Empty, Field, Input, SectionTitle } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';

export interface KeywordDraft {
  main: string;
  targets: string;
  feature: string;
  benefit: string;
  productCount: string;
  monthlySearches: string;
  sample: boolean;
}

const EMPTY_DRAFT: KeywordDraft = {
  main: '',
  targets: '',
  feature: '',
  benefit: '',
  productCount: '',
  monthlySearches: '',
  sample: false,
};

const KIND_KEY: Record<KeywordComboKind, MessageKey> = {
  core: 'kw.kind.core',
  spec: 'kw.kind.spec',
  bulk: 'kw.kind.bulk',
  intent: 'kw.kind.intent',
  price: 'kw.kind.price',
};

const RISK_TONE: Record<string, 'good' | 'warn' | 'bad'> = {
  safe: 'good',
  caution: 'warn',
  block: 'bad',
};

const CATEGORY_KEY: Record<ForbiddenCategory, MessageKey> = {
  brand: 'kw.risk.category.brand',
  counterfeit: 'kw.risk.category.counterfeit',
  kc: 'kw.risk.category.kc',
  medical: 'kw.risk.category.medical',
  hype: 'kw.risk.category.hype',
};

const GRADES: Array<{ id: 'gold' | 'normal' | 'red'; key: MessageKey; tone: 'good' | 'warn' | 'bad' }> = [
  { id: 'gold', key: 'kw.comp.grade.gold', tone: 'good' },
  { id: 'normal', key: 'kw.comp.grade.normal', tone: 'warn' },
  { id: 'red', key: 'kw.comp.grade.red', tone: 'bad' },
];

export function KeywordLab({ initial }: { initial?: Partial<KeywordDraft> }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<KeywordDraft>({ ...EMPTY_DRAFT, ...initial });
  const [copied, setCopied] = useState<string | null>(null);
  const [sources, setSources] = useState<KeywordSourceStatus | null>(null);

  // One read of \"which keys exist\", no Redis, and a failure is not an error
  // worth showing: the tab works in manual mode either way.
  useEffect(() => {
    let alive = true;
    getKeywordSourceStatus()
      .then(reply => { if (alive) setSources(reply.sources); })
      .catch(() => { if (alive) setSources(null); });
    return () => { alive = false; };
  }, []);

  const patch = (change: Partial<KeywordDraft>) => setDraft(value => ({ ...value, ...change, sample: change.sample ?? value.sample }));

  const combos = useMemo(
    () => buildKeywordCombos({ main: draft.main, targets: draft.targets }),
    [draft.main, draft.targets],
  );
  const suggestions = useMemo(
    () => buildProductNameSuggestions({
      main: draft.main,
      target: splitKeywordTargets(draft.targets)[0] ?? '',
      feature: draft.feature,
      benefit: draft.benefit,
    }),
    [draft.main, draft.targets, draft.feature, draft.benefit],
  );
  const scanText = useMemo(
    () => [draft.main, draft.targets, draft.feature, draft.benefit, ...suggestions.map(item => item.text)].join(' '),
    [draft.main, draft.targets, draft.feature, draft.benefit, suggestions],
  );
  const scan = useMemo(() => scanForbiddenWords(scanText), [scanText]);
  const competition = useMemo(
    () => analyzeKeywordCompetition({ productCount: draft.productCount, monthlySearches: draft.monthlySearches }),
    [draft.productCount, draft.monthlySearches],
  );

  const copy = (value: string) => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clipboard) return;
    void clipboard.writeText(value).then(() => {
      setCopied(value);
      window.setTimeout(() => setCopied(current => (current === value ? null : current)), 1500);
    }).catch(() => undefined);
  };

  const sample = () => {
    setDraft({
      main: KEYWORD_SAMPLE.main,
      targets: KEYWORD_SAMPLE.targets,
      feature: KEYWORD_SAMPLE.feature,
      benefit: KEYWORD_SAMPLE.benefit,
      productCount: String(KEYWORD_SAMPLE.productCount),
      monthlySearches: String(KEYWORD_SAMPLE.monthlySearches),
      sample: true,
    });
  };

  const sourceLabel = sources?.mode === 'api'
    ? t('kw.api.api')
    : sources?.mode === 'partial'
      ? t('kw.api.partial')
      : t('kw.api.manual');
  const sourceTone = sources?.mode === 'api' ? 'good' : sources?.mode === 'partial' ? 'warn' : 'neutral';
  const missingNames = sources?.missing?.length ? sources.missing.join(', ') : [
    ...KEYWORD_API_ENV.datalab,
    ...KEYWORD_API_ENV.searchAd,
  ].join(', ');

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="text-sm font-semibold tracking-tight text-ink">{t('kw.title')}</p>
              {draft.sample ? <Badge tone="info">{t('kw.sampleBadge')}</Badge> : null}
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('kw.hint')}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="ghost" onClick={sample}>{t('kw.sample')}</Button>
            <Button variant="quiet" onClick={() => setDraft({ ...EMPTY_DRAFT })}>{t('kw.clear')}</Button>
          </div>
        </div>

        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t('kw.input.main')}>
            <Input value={draft.main} onChange={event => patch({ main: event.target.value, sample: false })} />
          </Field>
          <Field label={t('kw.input.targets')}>
            <Input
              value={draft.targets}
              placeholder={t('kw.input.targetsPlaceholder')}
              onChange={event => patch({ targets: event.target.value, sample: false })}
            />
          </Field>
          <Field label={t('kw.input.feature')}>
            <Input
              value={draft.feature}
              placeholder={t('kw.input.featurePlaceholder')}
              onChange={event => patch({ feature: event.target.value, sample: false })}
            />
          </Field>
          <Field label={t('kw.input.benefit')}>
            <Input
              value={draft.benefit}
              placeholder={t('kw.input.benefitPlaceholder')}
              onChange={event => patch({ benefit: event.target.value, sample: false })}
            />
          </Field>
        </div>
        {draft.sample ? (
          <p className="mt-2 rounded-lg border border-accent-tint-border bg-accent-tint px-3 py-1.5 text-[11px] leading-relaxed text-accent-deep">
            {t('kw.sampleNote')}
          </p>
        ) : null}
      </Card>

      <Card className="!p-4">
        <SectionTitle
          title={t('kw.names.title')}
          hint={t('kw.names.hint')}
          action={<Badge tone="neutral"><span className="whitespace-nowrap">{SMARTSTORE_NAME_LIMIT}자</span></Badge>}
        />
        {suggestions.length === 0 ? (
          <Empty>{t('kw.names.empty')}</Empty>
        ) : (
          <div className="grid gap-2 lg:grid-cols-3">
            {suggestions.map(item => (
              <NameCard key={item.id} suggestion={item} copied={copied === item.text} onCopy={() => copy(item.text)} />
            ))}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-border pt-3">
          <span className="text-[11px] font-semibold text-ink-soft">{t('kw.risk.title')}</span>
          <Badge tone={RISK_TONE[scan.level]}>
            {scan.hits.length === 0
              ? t('kw.risk.safe')
              : scan.level === 'block'
                ? t('kw.risk.block', { count: scan.hits.length })
                : t('kw.risk.caution', { count: scan.hits.length })}
          </Badge>
          <span className="text-[11px] text-ink-faint">{t('kw.risk.hint')}</span>
          <span className="ml-auto text-[11px] text-ink-faint">{t('kw.risk.dict', { count: FORBIDDEN_TERMS.length })}</span>
        </div>
        {scan.hits.length > 0 ? (
          <ul className="mt-2 grid gap-1.5">
            {scan.hits.map(hit => (
              <li key={`${hit.term}-${hit.at}`} className="rounded-lg border border-border bg-surface-soft px-2.5 py-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={hit.level === 'block' ? 'bad' : 'warn'}>
                    {t(hit.level === 'block' ? 'kw.risk.level.block' : 'kw.risk.level.caution')}
                  </Badge>
                  <span className="text-xs font-semibold text-ink">“{hit.term}”</span>
                  <span className="text-[11px] text-ink-soft">{t(CATEGORY_KEY[hit.category])}</span>
                </div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-ink-muted">{hit.reason}</p>
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="!p-4 lg:col-span-2">
          <SectionTitle
            title={t('kw.combos.title')}
            hint={t('kw.combos.hint')}
            action={<Badge tone="neutral"><span className="whitespace-nowrap">{t('kw.combos.count', { count: combos.length })}</span></Badge>}
          />
          {combos.length === 0 ? (
            <Empty>{t('kw.combos.empty')}</Empty>
          ) : (
            <div className="mt-1 grid gap-2 sm:grid-cols-2">
              {combos.map(combo => (
                <button
                  key={combo.keyword}
                  type="button"
                  onClick={() => copy(combo.keyword)}
                  className="rounded-lg border border-border bg-white px-2.5 py-2 text-left transition hover:border-ink-muted"
                  title={combo.why}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="break-all text-xs font-semibold text-ink">{combo.keyword}</span>
                    <span className="shrink-0 text-[10px] font-semibold text-ink-faint">
                      {copied === combo.keyword ? t('kw.copied') : t('kw.copy')}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-snug text-ink-soft">
                    <span className="mr-1 rounded bg-surface-sunken px-1 py-0.5 text-[10px] font-semibold text-ink-muted">
                      {t(KIND_KEY[combo.kind])}
                    </span>
                    {combo.why}
                  </p>
                </button>
              ))}
            </div>
          )}
        </Card>

        <div className="grid gap-4">
          <Card className="!p-4">
            <SectionTitle title={t('kw.comp.title')} hint={t('kw.comp.hint')} />
            <div className="grid grid-cols-2 gap-2">
              <Field label={t('kw.comp.products')}>
                <Input
                  inputMode="numeric"
                  value={draft.productCount}
                  onChange={event => patch({ productCount: event.target.value.replace(/[^0-9]/g, ''), sample: false })}
                />
              </Field>
              <Field label={t('kw.comp.searches')}>
                <Input
                  inputMode="numeric"
                  value={draft.monthlySearches}
                  onChange={event => patch({ monthlySearches: event.target.value.replace(/[^0-9]/g, ''), sample: false })}
                />
              </Field>
            </div>
            <div className="mt-2 rounded-xl border border-border bg-surface-soft px-3 py-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-[11px] font-semibold text-ink-soft">{t('kw.comp.index')}</p>
                <p className="text-lg font-bold text-ink">{competition.grade === 'unknown' ? '—' : competition.index.toLocaleString('ko-KR')}</p>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <Badge tone={competition.grade === 'unknown' ? 'neutral' : GRADES.find(grade => grade.id === competition.grade)?.tone ?? 'neutral'}>
                  {competition.grade === 'unknown' ? t('kw.comp.grade.unknown') : t(`kw.comp.grade.${competition.grade}` as MessageKey)}
                </Badge>
                <span className="text-[11px] text-ink-faint">{t('kw.comp.guide')}</span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">{competition.advice}</p>
            </div>
          </Card>

          <Card className="!p-4">
            <SectionTitle
              title={t('kw.api.title')}
              action={<Badge tone={sourceTone}>{sourceLabel}</Badge>}
            />
            <p className="mt-1 text-[11px] leading-relaxed text-ink-soft">{t('kw.api.hint')}</p>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-faint">{t('kw.api.missing', { names: missingNames })}</p>
            <p className="mt-1 text-[11px] leading-relaxed text-ink-faint">{t('kw.api.notice')}</p>
          </Card>
        </div>
      </div>
    </div>
  );
}

function NameCard({ suggestion, copied, onCopy }: { suggestion: ProductNameSuggestion; copied: boolean; onCopy: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col justify-between rounded-xl border border-border bg-white p-3">
      <div>
        <div className="flex items-center justify-between gap-2">
          <Badge tone="info">{t(`kw.names.strategy.${suggestion.id}` as MessageKey)}</Badge>
          <span className="text-[11px] font-semibold text-ink-faint">
            {t('kw.names.length', { length: suggestion.length })}
          </span>
        </div>
        <p className="mt-1.5 break-words text-sm font-semibold leading-snug text-ink">{suggestion.text}</p>
      </div>
      <div className="mt-2 flex items-center justify-between gap-2">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-sunken">
          <div
            className={`h-full rounded-full ${suggestion.overLimit ? 'bg-rose-500' : 'bg-emerald-500'}`}
            style={{ width: `${Math.min(100, (suggestion.length / SMARTSTORE_NAME_LIMIT) * 100)}%` }}
          />
        </div>
        <Button variant="quiet" onClick={onCopy}>{copied ? t('kw.copied') : t('kw.copy')}</Button>
      </div>
    </div>
  );
}
