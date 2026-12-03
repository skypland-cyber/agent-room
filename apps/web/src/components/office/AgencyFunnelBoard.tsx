// 상품별 2주 퍼널 진단 — where each registered product stops, and what was changed.
//
// The plan's cycle (소싱 → 등록 → 2주 관찰 → 진단 → 변수 1개 수정 → 1주 재관찰 →
// 유지/폐기) is a memory problem before it is a dashboard: the numbers are typed
// in twice a week, and the only thing that makes the second measurement mean
// anything is remembering what was changed in between. So this screen stores the
// three counters, the verdict, and an append-only list of single-variable
// changes, and it derives CTR, CVR and the bottleneck from those numbers rather
// than letting anyone type a verdict the numbers do not support.
//
// Network discipline is the same as the live dashboard: one read when the tab
// opens, one write per click whose reply carries the whole board back. There is
// no interval in this file, because every call spends the free Redis budget.
//
// Real and sample products are never added together silently: the scope chips
// pick one, and every total on screen belongs to the scope that is selected.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AgencyFunnelDerived,
  AgencyFunnelProduct,
  AgencyFunnelStatus,
  AgencyFunnelVariable,
} from '@agent-room/shared';
import {
  AGENCY_FUNNEL_STATUSES,
  AGENCY_FUNNEL_VARIABLES,
  AGENCY_CTR_TARGET_PCT,
  AGENCY_CVR_TARGET_PCT,
  AGENCY_MIN_IMPRESSIONS,
  AGENCY_OBSERVATION_DAYS,
  AGENCY_REOBSERVATION_DAYS,
  agencyAdCampaignsInScope,
  agencyFunnelMetrics,
  funnelProductsInScope,
} from '@agent-room/shared';
import {
  deleteAgencyAdCampaign,
  deleteAgencyFunnelProduct,
  importAgencyAdCsv,
  listAgencyFunnel,
  patchAgencyFunnelProduct,
  recordAgencyFunnelChange,
  saveAgencyAdCampaign,
  saveAgencyFunnelProduct,
  setAgencyAdDemoCampaigns,
  setAgencyFunnelDemoProducts,
  type AgencyFunnelReply,
} from '../../lib/officeApi.js';
import { AdEfficiencyBoard } from './AdEfficiencyBoard.js';
import { Badge, Button, Card, Empty, ErrorNote, Field, Input, SectionTitle, Select, TextArea, timeAgo, useOfficeAction } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';
import { errorText } from '../../i18n/errors.js';

const STATUS_KEY: Record<AgencyFunnelStatus, MessageKey> = {
  observing: 'funnel.status.observing',
  needs_fix: 'funnel.status.needs_fix',
  reobserving: 'funnel.status.reobserving',
  scale_up: 'funnel.status.scale_up',
  dropped: 'funnel.status.dropped',
};

const VARIABLE_KEY: Record<AgencyFunnelVariable, MessageKey> = {
  title: 'funnel.variable.title',
  thumbnail: 'funnel.variable.thumbnail',
  price: 'funnel.variable.price',
  detail: 'funnel.variable.detail',
};

const STATUS_TONE: Record<AgencyFunnelStatus, 'neutral' | 'good' | 'warn' | 'bad' | 'info'> = {
  observing: 'info',
  needs_fix: 'warn',
  reobserving: 'info',
  scale_up: 'good',
  dropped: 'neutral',
};

const number = (value: string): number => {
  const parsed = Number(value.replace(/[^0-9]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
};

const dayInputValue = (at: number): string => {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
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

export function AgencyFunnelBoard({ now = Date.now() }: { now?: number }) {
  const { t } = useI18n();
  const [reply, setReply] = useState<AgencyFunnelReply | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState<unknown>(null);
  const [scope, setScope] = useState<'real' | 'demo'>('real');
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      setReply(await listAgencyFunnel());
      setLoadFailed(null);
    } catch (cause) {
      setLoadFailed(cause);
    } finally {
      setLoading(false);
    }
  }, []);

  // One read when the tab opens. No interval, on purpose: see the file header.
  useEffect(() => { void load(); }, [load]);

  const { busy, error, run } = useOfficeAction();

  const products = reply?.book.products ?? [];
  const derived: AgencyFunnelDerived | null = reply?.derived ?? null;
  const realCount = products.filter(product => !product.isDemo).length;
  const demoCount = products.length - realCount;
  const scoped = useMemo(() => funnelProductsInScope(products, scope), [products, scope]);
  const summary = derived?.summary[scope] ?? null;
  const otherObserving = scope === 'real' ? derived?.summary.demo.observing ?? 0 : derived?.summary.real.observing ?? 0;

  const demo = (enabled: boolean) =>
    run(enabled ? 'demo:on' : 'demo:off', async () => {
      setReply(await setAgencyFunnelDemoProducts(enabled));
      // Putting samples in is a request to *see* them.
      setScope(enabled ? 'demo' : 'real');
    });

  const adRows = reply?.book.campaigns ?? [];
  const adDemoCount = adRows.filter(row => row.isDemo).length;
  const scopedAds = useMemo(() => agencyAdCampaignsInScope(adRows, scope), [adRows, scope]);

  const seedAds = (enabled: boolean) =>
    run(enabled ? 'ads:seed' : 'ads:clear', async () => {
      setReply(await setAgencyAdDemoCampaigns(enabled));
      // Same rule as the product samples: putting them in is a request to see
      // them, and taking them out returns to the shop's own numbers.
      setScope(enabled ? 'demo' : 'real');
    });

  const importAds = async (csv: string, marginPct: number) => {
    let ok = false;
    await run('ads:import', async () => {
      const result = await importAgencyAdCsv(csv, marginPct);
      setReply({ book: result.book, derived: result.derived });
      ok = true;
    });
    return ok;
  };

  const saveAd = async (campaign: Record<string, unknown>) => {
    const key = campaign.id ? `ads:${String(campaign.id)}` : 'ads:add';
    let ok = false;
    await run(key, async () => {
      setReply(await saveAgencyAdCampaign(campaign));
      ok = true;
    });
    return ok;
  };

  const removeAd = (row: { id: string; campaignName: string }) => {
    if (!window.confirm(t('ads.deleteConfirm', { name: row.campaignName }))) return;
    void run(`ads:${row.id}`, async () => setReply(await deleteAgencyAdCampaign(row.id)));
  };

  const patch = (id: string, change: Record<string, unknown>) =>
    run(`patch:${id}`, async () => setReply(await patchAgencyFunnelProduct(id, change)));

  const record = async (id: string, variable: AgencyFunnelVariable, note: string) => {
    const ok = await run(`change:${id}`, async () => setReply(await recordAgencyFunnelChange(id, variable, note)));
    return ok;
  };

  const remove = (product: AgencyFunnelProduct) => {
    if (!window.confirm(t('funnel.product.deleteConfirm', { name: product.productName }))) return;
    void run(`delete:${product.id}`, async () => setReply(await deleteAgencyFunnelProduct(product.id)));
  };

  return (
    <div className="grid gap-4">
      <ErrorNote error={errorText(loadFailed) ?? error} />

      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('funnel.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">
              {reply?.book.updatedAt
                ? t('funnel.updated', { time: timeAgo(reply.book.updatedAt), by: reply.book.updatedBy ?? 'owner' })
                : t('funnel.hint')}
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="quiet" onClick={() => void load()} disabled={busy !== null || loading}>
              {loading ? t('office.header.refreshing') : `↻ ${t('common.refresh')}`}
            </Button>
            <Button variant="ghost" onClick={() => void demo(demoCount === 0)} disabled={busy !== null}>
              {demoCount > 0 ? t('funnel.clearDemo') : t('funnel.seed')}
            </Button>
            <Button onClick={() => setAdding(value => !value)} disabled={busy !== null}>
              {adding ? t('common.close') : `+ ${t('funnel.add')}`}
            </Button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label={t('agency.live.scope.label')}>
          <button
            type="button"
            aria-pressed={scope === 'real'}
            onClick={() => setScope('real')}
            className={`rounded-full border px-3 py-1.5 text-[11px] font-semibold transition ${
              scope === 'real' ? 'border-ink bg-ink text-white' : 'border-border bg-white text-ink-muted hover:text-ink'
            }`}
          >
            {t('agency.live.scope.real')} {realCount}
          </button>
          <button
            type="button"
            aria-pressed={scope === 'demo'}
            onClick={() => setScope('demo')}
            className={`rounded-full border px-3 py-1.5 text-[11px] font-semibold transition ${
              scope === 'demo' ? 'border-accent-deep bg-accent-tint text-accent-deep' : 'border-border bg-white text-ink-muted hover:text-ink'
            }`}
          >
            {t('agency.live.scope.demo')} {demoCount}
          </button>
          {scope === 'real' && demoCount > 0 ? (
            <span className="text-[11px] text-ink-faint">{t('agency.live.demoNote', { count: demoCount })}</span>
          ) : null}
          {scope === 'demo' ? (
            <span className="text-[11px] font-semibold text-accent-deep">{t('agency.live.demoOnly')}</span>
          ) : null}
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
          {t('funnel.thresholds', { min: AGENCY_MIN_IMPRESSIONS, ctr: AGENCY_CTR_TARGET_PCT, cvr: AGENCY_CVR_TARGET_PCT })}
        </p>
      </Card>

      {adding ? (
        <FunnelForm
          demo={scope === 'demo'}
          busy={busy !== null}
          today={now}
          onSubmit={async draft => {
            const saved = await run('save', async () => {
              setReply(await saveAgencyFunnelProduct({ ...draft, isDemo: scope === 'demo' }));
            });
            if (saved) setAdding(false);
            return saved;
          }}
        />
      ) : null}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Kpi
          label={t('funnel.kpi.observing')}
          value={String(summary?.observing ?? 0)}
          hint={otherObserving > 0 ? t('funnel.kpi.otherScope', { count: otherObserving }) : t('funnel.kpi.observingHint')}
        />
        <Kpi
          label={t('funnel.kpi.due')}
          value={String(summary?.dueForDiagnosis ?? 0)}
          hint={t('funnel.kpi.dueHint', { days: AGENCY_OBSERVATION_DAYS })}
          tone={(summary?.dueForDiagnosis ?? 0) > 0 ? 'text-amber-700' : 'text-ink'}
        />
        <Kpi
          label={t('funnel.kpi.scaleUp')}
          value={String(summary?.scaleUpCandidates ?? 0)}
          hint={t('funnel.kpi.scaleUpHint')}
          tone="text-emerald-700"
        />
        <Kpi label={t('funnel.kpi.dropped')} value={String(summary?.dropped ?? 0)} hint={t('funnel.kpi.droppedHint')} />
      </div>

      <Card className="!p-3 sm:!p-4">
        <SectionTitle
          title={t('funnel.list.title')}
          hint={t('funnel.list.hint')}
          action={<Badge tone={scope === 'demo' ? 'info' : 'good'}>{scope === 'demo' ? t('agency.live.scope.demo') : t('agency.live.scope.real')}</Badge>}
        />
        {loading ? (
          <Empty>{t('office.loading.office')}</Empty>
        ) : scoped.length === 0 ? (
          <Empty>{scope === 'demo' ? t('funnel.demoEmpty') : t('funnel.empty')}</Empty>
        ) : (
          <div className="grid gap-2.5">
            {scoped.map(product => (
              <ProductRow
                key={product.id}
                product={product}
                metrics={derived?.products[product.id] ?? agencyFunnelMetrics(product, now)}
                now={now}
                busy={busy}
                onPatch={change => void patch(product.id, change)}
                onRecord={(variable, note) => record(product.id, variable, note)}
                onDelete={() => remove(product)}
              />
            ))}
          </div>
        )}
      </Card>

      <AdEfficiencyBoard
        rows={scopedAds}
        summary={derived?.ads.summary[scope] ?? null}
        metrics={derived?.ads.rows}
        scope={scope}
        demoCount={adDemoCount}
        loading={loading}
        busy={busy}
        onSeed={seedAds}
        onImport={importAds}
        onSave={saveAd}
        onDelete={removeAd}
      />
    </div>
  );
}

export function ProductRow({
  product,
  metrics,
  now,
  busy,
  onPatch,
  onRecord,
  onDelete,
}: {
  product: AgencyFunnelProduct;
  metrics: ReturnType<typeof agencyFunnelMetrics>;
  now: number;
  busy: string | null;
  onPatch: (change: Record<string, unknown>) => void;
  onRecord: (variable: AgencyFunnelVariable, note: string) => Promise<boolean>;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [impressions, setImpressions] = useState(String(product.impressions));
  const [clicks, setClicks] = useState(String(product.clicks));
  const [orders, setOrders] = useState(String(product.orders));
  const [changing, setChanging] = useState(false);
  const [variable, setVariable] = useState<AgencyFunnelVariable>('title');
  const [changeNote, setChangeNote] = useState('');

  useEffect(() => {
    setImpressions(String(product.impressions));
    setClicks(String(product.clicks));
    setOrders(String(product.orders));
  }, [product.id, product.impressions, product.clicks, product.orders]);

  const working = busy === `patch:${product.id}`;
  const changingBusy = busy === `change:${product.id}`;

  // What the three boxes say *right now*, before anyone presses save — the
  // verdict has to follow the numbers being typed, or the form is a guess.
  const preview = agencyFunnelMetrics(
    { ...product, impressions: number(impressions), clicks: number(clicks), orders: number(orders) },
    now,
  );
  const dirty = number(impressions) !== product.impressions
    || number(clicks) !== product.clicks
    || number(orders) !== product.orders;

  const submitChange = async () => {
    const saved = await onRecord(variable, changeNote);
    if (saved) {
      setChanging(false);
      setChangeNote('');
    }
  };

  return (
    <div className={`rounded-xl border p-3 ${product.status === 'dropped' ? 'border-border bg-surface-soft' : 'border-border bg-white'}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={product.isDemo ? 'info' : 'good'}>{product.isDemo ? t('agency.order.demo') : t('agency.order.real')}</Badge>
            <Badge tone={STATUS_TONE[product.status]}>{t(STATUS_KEY[product.status])}</Badge>
            <Badge tone={preview.bottleneck === 'good' ? 'good' : preview.bottleneck === 'no_exposure' ? 'neutral' : 'warn'}>
              {t(`funnel.badge.${preview.bottleneck}` as MessageKey)}
            </Badge>
            {preview.observationDue ? <Badge tone="warn">{t('funnel.twoWeeks', { days: AGENCY_OBSERVATION_DAYS })}</Badge> : null}
            {preview.reobserveDue ? <Badge tone="warn">{t('funnel.reobserveDone', { days: AGENCY_REOBSERVATION_DAYS })}</Badge> : null}
          </div>
          <p className="mt-1 break-words text-sm font-semibold leading-snug text-ink">{product.productName}</p>
          <p className="mt-0.5 break-words text-[11px] text-ink-soft">
            {t('funnel.registered', { days: preview.daysObserved })}
            {product.status === 'reobserving' ? ` · ${t('funnel.reobserveProgress', { days: preview.daysSinceChange, window: AGENCY_REOBSERVATION_DAYS })}` : ''}
            {product.smartstoreUrl ? (
              <>
                {' · '}
                <a href={product.smartstoreUrl} target="_blank" rel="noreferrer noopener" className="text-accent-deep underline decoration-dotted">
                  {t('funnel.openShop')}
                </a>
              </>
            ) : null}
          </p>
        </div>
        <div className="text-right">
          <p className="text-sm font-bold text-ink">{preview.ctr}%</p>
          <p className="text-[11px] text-ink-soft">{t('funnel.metric.ctr')}</p>
          <p className="mt-1 text-sm font-bold text-ink">{preview.cvr}%</p>
          <p className="text-[11px] text-ink-soft">{t('funnel.metric.cvr')}</p>
        </div>
      </div>

      <div className="mt-2 grid grid-cols-3 gap-1.5 sm:max-w-md">
        <Field label={t('funnel.metrics.impressions')}>
          <Input inputMode="numeric" className="!px-2 !py-1.5 !text-right !text-xs" value={impressions} onChange={event => setImpressions(event.target.value)} />
        </Field>
        <Field label={t('funnel.metrics.clicks')}>
          <Input inputMode="numeric" className="!px-2 !py-1.5 !text-right !text-xs" value={clicks} onChange={event => setClicks(event.target.value)} />
        </Field>
        <Field label={t('funnel.metrics.orders')}>
          <Input inputMode="numeric" className="!px-2 !py-1.5 !text-right !text-xs" value={orders} onChange={event => setOrders(event.target.value)} />
        </Field>
      </div>
      <p className="mt-1 text-[11px] text-ink-faint">
        {preview.bottleneck === 'no_exposure'
          ? t('funnel.hint.noExposure', { min: AGENCY_MIN_IMPRESSIONS })
          : preview.bottleneck === 'thumbnail'
            ? t('funnel.hint.thumbnail', { ctr: AGENCY_CTR_TARGET_PCT })
            : preview.bottleneck === 'detail'
              ? t('funnel.hint.detail', { cvr: AGENCY_CVR_TARGET_PCT })
              : t('funnel.hint.good')}
      </p>

      <div className="mt-2 flex flex-wrap items-end gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-ink-soft">
          <span className="whitespace-nowrap">{t('funnel.status.label')}</span>
          <Select
            className="!w-auto !py-1.5 !text-xs"
            value={product.status}
            disabled={working}
            onChange={event => onPatch({ status: event.target.value })}
          >
            {AGENCY_FUNNEL_STATUSES.map(status => (
              <option key={status} value={status}>{t(STATUS_KEY[status])}</option>
            ))}
          </Select>
        </label>
        <Button variant="ghost" disabled={working || !dirty} onClick={() => onPatch({ impressions: number(impressions), clicks: number(clicks), orders: number(orders) })}>
          {working ? t('funnel.saving') : t('funnel.saveStats')}
        </Button>
        <div className="ml-auto flex flex-wrap gap-1.5">
          <Button variant="quiet" onClick={() => setChanging(value => !value)}>{changing ? t('common.close') : t('funnel.change.title')}</Button>
          <Button variant="danger" onClick={onDelete} disabled={working}>{t('common.delete')}</Button>
        </div>
      </div>

      {changing ? (
        <div className="mt-2 grid gap-2 rounded-lg border border-border bg-surface-soft p-2.5 sm:grid-cols-[132px_1fr_auto] sm:items-end">
          <Field label={t('funnel.change.variable')}>
            <Select className="!py-1.5 !text-xs" value={variable} onChange={event => setVariable(event.target.value as AgencyFunnelVariable)}>
              {AGENCY_FUNNEL_VARIABLES.map(item => (
                <option key={item} value={item}>{t(VARIABLE_KEY[item])}</option>
              ))}
            </Select>
          </Field>
          <Field label={t('funnel.change.note')}>
            <Input
              className="!py-1.5 !text-xs"
              value={changeNote}
              onChange={event => setChangeNote(event.target.value)}
              placeholder={t('funnel.change.notePlaceholder')}
            />
          </Field>
          <Button onClick={() => void submitChange()} disabled={changingBusy}>
            {changingBusy ? t('funnel.saving') : t('funnel.change.add')}
          </Button>
          <p className="text-[11px] leading-relaxed text-ink-faint sm:col-span-3">{t('funnel.change.rule')}</p>
        </div>
      ) : null}

      <div className="mt-2 border-t border-border pt-2">
        <p className="text-[11px] font-semibold text-ink-soft">{t('funnel.change.history')}</p>
        {product.changes.length === 0 ? (
          <p className="mt-0.5 text-[11px] text-ink-faint">{t('funnel.change.none')}</p>
        ) : (
          <ol className="mt-1 grid gap-1">
            {[...product.changes].reverse().map((change, index) => (
              <li key={`${change.at}-${index}`} className="flex flex-wrap items-baseline gap-1.5 text-[11px] leading-relaxed">
                <span className="whitespace-nowrap text-ink-faint">{dayInputValue(change.at)}</span>
                <Badge tone="info">{t(VARIABLE_KEY[change.variable])}</Badge>
                <span className="break-words text-ink-muted">{change.note || t('funnel.change.noNote')}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

function FunnelForm({
  busy,
  demo,
  today,
  onSubmit,
}: {
  busy: boolean;
  demo?: boolean;
  today: number;
  onSubmit: (draft: { productName: string; smartstoreUrl: string; registeredAt: number }) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [date, setDate] = useState(dayInputValue(today));
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async () => {
    if (!name.trim()) {
      setFormError(t('funnel.form.required'));
      return;
    }
    setFormError(null);
    const registeredAt = new Date(`${date}T00:00:00`).getTime();
    const ok = await onSubmit({
      productName: name.trim(),
      smartstoreUrl: url.trim(),
      registeredAt: Number.isFinite(registeredAt) ? registeredAt : today,
    });
    if (ok) {
      setName('');
      setUrl('');
      setDate(dayInputValue(today));
    }
  };

  return (
    <Card className="!p-4">
      <SectionTitle title={t('funnel.form.title')} hint={t('funnel.form.hint')} />
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        <Field label={t('funnel.form.name')}>
          <Input value={name} onChange={event => setName(event.target.value)} />
        </Field>
        <Field label={t('funnel.form.url')}>
          <Input value={url} onChange={event => setUrl(event.target.value)} placeholder="https://smartstore.naver.com/…" />
        </Field>
        <Field label={t('funnel.form.date')}>
          <Input type="date" value={date} onChange={event => setDate(event.target.value)} />
        </Field>
      </div>
      {demo ? (
        <p className="mt-2 rounded-lg border border-accent-tint-border bg-accent-tint px-3 py-2 text-[11px] leading-relaxed text-accent-deep">
          {t('funnel.form.demoNote')}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-rose-700">{formError ?? ''}</span>
        <Button onClick={() => void submit()} disabled={busy}>{busy ? t('funnel.saving') : t('funnel.form.save')}</Button>
      </div>
    </Card>
  );
}
