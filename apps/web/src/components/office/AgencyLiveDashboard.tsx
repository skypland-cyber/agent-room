// 구매대행 실시간 운영 — where every order is, and how much money is still tied up.
//
// The dashboard is deliberately quiet on the network: one read when the tab
// opens, and one write per click, whose reply carries the whole list back. There
// is no interval anywhere in this file, because the free Redis tier pays for
// every call and the boss checks the screen a few times a day, not sixty times a
// minute.
//
// Real and sample rows are never added together silently: the scope chips pick
// one, and every total on screen belongs to the scope that is selected.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgencyOrder, AgencyOrderBook, AgencyOrderStage } from '@agent-room/shared';
import { AGENCY_ORDER_STAGES, agencyOrderSummary, isAgencyOrderStale, ordersInScope } from '@agent-room/shared';
import {
  deleteAgencyOrder,
  listAgencyOrders,
  patchAgencyOrder,
  saveAgencyOrder,
  setAgencyDemoOrders,
} from '../../lib/officeApi.js';
import { parseSmartStoreOrder, type AgencyOrderDraft } from '../../lib/agencyOrderDraft.js';
import { Badge, Button, Card, Empty, ErrorNote, Field, Input, SectionTitle, Select, TextArea, timeAgo, useOfficeAction } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';
import { errorText } from '../../i18n/errors.js';

const STAGE_KEY: Record<AgencyOrderStage, MessageKey> = {
  new_order: 'agency.stage.new_order',
  sourcing_ordered: 'agency.stage.sourcing_ordered',
  warehouse_arrived: 'agency.stage.warehouse_arrived',
  customs_clearing: 'agency.stage.customs_clearing',
  domestic_shipping: 'agency.stage.domestic_shipping',
  settled: 'agency.stage.settled',
  issue: 'agency.stage.issue',
};

const krw = (value: number) => `${Math.round(value).toLocaleString('ko-KR')}원`;

interface Draft {
  orderCode: string;
  productName: string;
  optionName: string;
  quantity: string;
  customerName: string;
  customerPhone: string;
  pccc: string;
  saleAmountKrw: string;
  expectedCostKrw: string;
  stage: AgencyOrderStage;
}

const EMPTY_DRAFT: Draft = {
  orderCode: '',
  productName: '',
  optionName: '',
  quantity: '1',
  customerName: '',
  customerPhone: '',
  pccc: '',
  saleAmountKrw: '',
  expectedCostKrw: '',
  stage: 'new_order',
};

function draftOf(order: AgencyOrder): Draft {
  return {
    orderCode: order.orderCode,
    productName: order.productName,
    optionName: order.optionName,
    quantity: String(order.quantity),
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    pccc: order.pccc,
    saleAmountKrw: String(order.saleAmountKrw || ''),
    expectedCostKrw: String(order.expectedCostKrw || ''),
    stage: order.stage,
  };
}

function Kpi({ label, value, hint, tone = 'text-ink' }: { label: string; value: string; hint?: string; tone?: string }) {
  return (
    <div className="rounded-xl border border-border bg-surface-soft px-3 py-2.5">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-soft">{label}</p>
      <p className={`mt-0.5 text-lg font-bold leading-tight ${tone}`}>{value}</p>
      {hint ? <p className="mt-0.5 text-[11px] text-ink-faint">{hint}</p> : null}
    </div>
  );
}

export function AgencyLiveDashboard({
  onOpenCs,
  onOpenForwarder,
}: {
  onOpenCs: (order: AgencyOrder) => void;
  onOpenForwarder: (order: AgencyOrder) => void;
}) {
  const { t } = useI18n();
  const [book, setBook] = useState<AgencyOrderBook | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState<unknown>(null);
  const [scope, setScope] = useState<'real' | 'demo'>('real');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setBook(await listAgencyOrders());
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

  const orders = book?.orders ?? [];
  const realCount = orders.filter(order => !order.isDemo).length;
  const demoCount = orders.length - realCount;
  const scoped = useMemo(() => ordersInScope(orders, scope), [orders, scope]);
  const summary = useMemo(() => agencyOrderSummary(scoped, Date.now()), [scoped]);

  const patch = (id: string, change: Record<string, unknown>) =>
    run(`patch:${id}`, async () => setBook(await patchAgencyOrder(id, change)));

  const demo = (enabled: boolean) =>
    run(enabled ? 'demo:on' : 'demo:off', async () => {
      setBook(await setAgencyDemoOrders(enabled));
      // Putting samples in is a request to *see* them: jump to the scope that
      // shows them, otherwise the button looks like it did nothing.
      setScope(enabled ? 'demo' : 'real');
    });

  const remove = (order: AgencyOrder) => {
    if (!window.confirm(t('agency.order.deleteConfirm', { code: order.orderCode }))) return;
    void run(`delete:${order.id}`, async () => {
      setBook(await deleteAgencyOrder(order.id));
      if (editing === order.id) setEditing(null);
    });
  };

  const stale = scoped.filter(order => isAgencyOrderStale(order, Date.now()));
  const pcccBroken = scoped.filter(order => order.pcccError);

  return (
    <div className="grid gap-4">
      <ErrorNote error={errorText(loadFailed) ?? error} />

      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('agency.live.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">
              {book?.updatedAt ? t('agency.live.updated', { time: timeAgo(book.updatedAt), by: book.updatedBy ?? 'owner' }) : t('agency.live.hint')}
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="quiet" onClick={() => void load()} disabled={busy !== null || loading}>
              {loading ? t('office.header.refreshing') : `↻ ${t('common.refresh')}`}
            </Button>
            <Button variant={demoCount > 0 ? 'ghost' : 'ghost'} onClick={() => void demo(demoCount === 0)} disabled={busy !== null}>
              {demoCount > 0 ? t('agency.live.clearDemo') : t('agency.live.seed')}
            </Button>
            <Button onClick={() => setAdding(value => !value)} disabled={busy !== null}>
              {adding ? t('common.close') : `+ ${t('agency.live.add')}`}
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
      </Card>

      {adding ? (
        <OrderForm
          demo={scope === 'demo'}
          busy={busy !== null}
          onSubmit={async draft => {
            const saved = await run('save', async () => {
              const next = await saveAgencyOrder({
                ...draft,
                quantity: Number(draft.quantity) || 1,
                saleAmountKrw: Number(draft.saleAmountKrw) || 0,
                expectedCostKrw: Number(draft.expectedCostKrw) || 0,
                isDemo: scope === 'demo',
              });
              setBook(next);
              return next;
            });
            if (saved) {
              setAdding(false);
            }
            return saved;
          }}
        />
      ) : null}

      <div className="grid gap-3 sm:grid-cols-3">
        <Card className="!p-3">
          <SectionTitle title={t('agency.kpi.stage.title')} />
          <div className="grid grid-cols-2 gap-2">
            <Kpi label={t('agency.kpi.new')} value={String(summary.newOrders)} />
            <Kpi label={t('agency.kpi.sourcing')} value={String(summary.sourcing)} />
            <Kpi label={t('agency.kpi.customs')} value={String(summary.customs)} tone={summary.customs > 0 ? 'text-amber-700' : 'text-ink'} />
            <Kpi label={t('agency.kpi.closing')} value={String(summary.closing)} />
          </div>
        </Card>
        <Card className="!p-3">
          <SectionTitle title={t('agency.kpi.cash.title')} />
          <div className="grid gap-2">
            <Kpi label={t('agency.kpi.unsettled')} value={krw(summary.unsettledSaleKrw)} hint={t('agency.kpi.unsettledHint')} />
            <div className="grid grid-cols-2 gap-2">
              <Kpi label={t('agency.kpi.margin')} value={krw(summary.expectedMarginKrw)} tone={summary.expectedMarginKrw < 0 ? 'text-rose-700' : 'text-emerald-700'} />
              <Kpi label={t('agency.kpi.active')} value={String(summary.active)} />
            </div>
          </div>
        </Card>
        <Card className={`!p-3 ${summary.staleCount + summary.pcccErrorCount > 0 ? 'ring-1 ring-amber-200' : ''}`}>
          <SectionTitle title={t('agency.kpi.alert.title')} />
          {summary.staleCount + summary.pcccErrorCount + summary.issue === 0 ? (
            <p className="rounded-lg border border-dashed border-border bg-surface-soft px-3 py-3 text-center text-[11px] text-ink-soft">
              {t('agency.kpi.none')}
            </p>
          ) : (
            <div className="grid gap-1.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-ink-muted">{t('agency.kpi.stale')}</span>
                <Badge tone={summary.staleCount > 0 ? 'warn' : 'neutral'}>{summary.staleCount}</Badge>
              </div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-ink-muted">{t('agency.kpi.pccc')}</span>
                <Badge tone={summary.pcccErrorCount > 0 ? 'bad' : 'neutral'}>{summary.pcccErrorCount}</Badge>
              </div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-ink-muted">{t('agency.kpi.issue')}</span>
                <Badge tone={summary.issue > 0 ? 'bad' : 'neutral'}>{summary.issue}</Badge>
              </div>
              {stale.length + pcccBroken.length > 0 ? (
                <p className="mt-1 break-words text-[11px] leading-relaxed text-ink-faint">
                 {[...new Set([...stale, ...pcccBroken].map(order => order.orderCode))].join(', ')}
                </p>
              ) : null}
            </div>
          )}
        </Card>
      </div>

      <Card className="!p-3 sm:!p-4">
        <SectionTitle
          title={t('agency.live.orders.title')}
          hint={t('agency.live.orders.hint')}
          action={<Badge tone={scope === 'demo' ? 'info' : 'good'}>{scope === 'demo' ? t('agency.live.scope.demo') : t('agency.live.scope.real')}</Badge>}
        />
        {loading ? (
          <Empty>{t('office.loading.office')}</Empty>
        ) : scoped.length === 0 ? (
          <Empty>{scope === 'demo' ? t('agency.live.demoEmpty') : t('agency.live.empty')}</Empty>
        ) : (
          <div className="grid gap-2.5">
            {scoped.map(order => (
              <OrderRow
                key={order.id}
                order={order}
                busy={busy}
                expanded={editing === order.id}
                onToggleEdit={() => setEditing(current => (current === order.id ? null : order.id))}
                onPatch={change => void patch(order.id, change)}
                onDelete={() => remove(order)}
                onOpenCs={() => onOpenCs(order)}
                onOpenForwarder={() => onOpenForwarder(order)}
              />
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function OrderRow({
  order,
  busy,
  expanded,
  onToggleEdit,
  onPatch,
  onDelete,
  onOpenCs,
  onOpenForwarder,
}: {
  order: AgencyOrder;
  busy: string | null;
  expanded: boolean;
  onToggleEdit: () => void;
  onPatch: (change: Record<string, unknown>) => void;
  onDelete: () => void;
  onOpenCs: () => void;
  onOpenForwarder: () => void;
}) {
  const { t } = useI18n();
  const [note, setNote] = useState(order.note ?? '');
  const [tracking, setTracking] = useState(order.forwarderTrackingNo);
  const [sourcing, setSourcing] = useState(order.sourcingOrderNo);
  const working = busy === `patch:${order.id}`;
  const stale = isAgencyOrderStale(order, Date.now());
  const staleDays = Math.floor((Date.now() - order.stageUpdatedAt) / (24 * 60 * 60 * 1000));

  useEffect(() => {
    setNote(order.note ?? '');
    setTracking(order.forwarderTrackingNo);
    setSourcing(order.sourcingOrderNo);
  }, [order.id, order.note, order.forwarderTrackingNo, order.sourcingOrderNo]);

  return (
    <div className={`rounded-xl border p-3 ${order.pcccError || stale ? 'border-amber-200 bg-amber-50/40' : 'border-border bg-white'}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-ink-muted">{order.orderCode}</span>
            <Badge tone={order.isDemo ? 'info' : 'good'}>{order.isDemo ? t('agency.order.demo') : t('agency.order.real')}</Badge>
            {stale ? <Badge tone="warn">{t('agency.order.stale', { days: staleDays })}</Badge> : null}
            {order.pcccError ? <Badge tone="bad">{t('agency.order.pcccBad')}</Badge> : null}
          </div>
          <p className="mt-1 break-words text-sm font-semibold leading-snug text-ink">{order.productName}</p>
          <p className="mt-0.5 break-words text-[11px] text-ink-soft">
            {[order.optionName, t('agency.order.qty', { count: order.quantity }), order.customerName, order.customerPhone]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <div className="text-right">
          <p className="text-sm font-bold text-ink">{krw(order.saleAmountKrw)}</p>
          <p className={`text-[11px] font-semibold ${order.expectedMarginKrw < 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
            {t('agency.order.margin')} {krw(order.expectedMarginKrw)}
          </p>
          <p className="text-[11px] text-ink-faint">{t('agency.order.cost')} {krw(order.expectedCostKrw)}</p>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-end gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-ink-soft">
          <span className="whitespace-nowrap">{t('agency.order.stageLabel')}</span>
          <Select
            className="!w-auto !py-1.5 !text-xs"
            value={order.stage}
            disabled={working}
            onChange={event => onPatch({ stage: event.target.value })}
          >
            {AGENCY_ORDER_STAGES.map(stage => (
              <option key={stage} value={stage}>{t(STAGE_KEY[stage])}</option>
            ))}
          </Select>
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-ink-soft">
          <input
            type="checkbox"
            className="h-4 w-4 rounded border-border"
            checked={order.pcccError}
            disabled={working}
            onChange={event => onPatch({ pcccError: event.target.checked })}
          />
          {t('agency.order.pcccToggle')}
        </label>
        <div className="ml-auto flex flex-wrap gap-1.5">
          <Button variant="quiet" onClick={onOpenCs}>{t('agency.order.cs')}</Button>
          <Button variant="quiet" onClick={onOpenForwarder}>{t('agency.order.forwarder')}</Button>
          <Button variant="ghost" onClick={onToggleEdit}>{expanded ? t('common.close') : t('agency.order.edit')}</Button>
          <Button variant="danger" onClick={onDelete} disabled={working}>{t('common.delete')}</Button>
        </div>
      </div>

      {expanded ? (
        <div className="mt-2 grid gap-2 rounded-lg border border-border bg-surface-soft p-2.5 sm:grid-cols-2">
          <Field label={t('agency.order.tracking')}>
            <Input value={tracking} onChange={event => setTracking(event.target.value)} placeholder="CJ…" />
          </Field>
          <Field label={t('agency.order.sourcing')}>
            <Input value={sourcing} onChange={event => setSourcing(event.target.value)} placeholder="1688-…" />
          </Field>
          <div className="sm:col-span-2">
            <Field label={t('agency.order.note')}>
              <TextArea className="!min-h-[64px]" value={note} onChange={event => setNote(event.target.value)} placeholder={t('agency.order.notePlaceholder')} />
            </Field>
          </div>
          <div className="flex items-center justify-between gap-2 sm:col-span-2">
            <span className="text-[11px] text-ink-faint">{t('agency.order.pccc', { value: order.pccc ? `${order.pccc.slice(0, 4)}••••••${order.pccc.slice(-2)}` : t('agency.order.pcccMissing') })}</span>
            <Button
              disabled={working}
              onClick={() => onPatch({ note, forwarderTrackingNo: tracking, sourcingOrderNo: sourcing })}
            >
              {working ? t('agency.order.patchBusy') : t('common.save')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function OrderForm({ busy, demo, onSubmit }: { busy: boolean; demo?: boolean; onSubmit: (draft: Draft) => Promise<boolean> }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [paste, setPaste] = useState('');
  const [parsed, setParsed] = useState<{ found: string[] } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const set = (key: keyof Draft, value: string) => setDraft(current => ({ ...current, [key]: value }));

  const analyse = () => {
    const result = parseSmartStoreOrder(paste);
    const next: AgencyOrderDraft = result.draft;
    setDraft(current => ({
      ...current,
      ...(next.orderCode ? { orderCode: next.orderCode } : {}),
      ...(next.productName ? { productName: next.productName } : {}),
      ...(next.optionName ? { optionName: next.optionName } : {}),
      ...(next.quantity ? { quantity: String(next.quantity) } : {}),
      ...(next.customerName ? { customerName: next.customerName } : {}),
      ...(next.customerPhone ? { customerPhone: next.customerPhone } : {}),
      ...(next.pccc ? { pccc: next.pccc } : {}),
      ...(next.saleAmountKrw ? { saleAmountKrw: String(next.saleAmountKrw) } : {}),
    }));
    setParsed({ found: result.found });
  };

  const submit = async () => {
    if (!draft.orderCode.trim() || !draft.productName.trim()) {
      setFormError(t('agency.form.required'));
      return;
    }
    setFormError(null);
    const ok = await onSubmit(draft);
    if (ok) {
      setDraft(EMPTY_DRAFT);
      setPaste('');
      setParsed(null);
    }
  };

  return (
    <Card className="!p-4">
      <SectionTitle title={t('agency.form.title')} hint={t('agency.form.hint')} />
      <div className="grid gap-2">
        <Field label={t('agency.form.paste')} hint={t('agency.form.pasteHint')}>
          <TextArea
            className="!min-h-[84px] !font-mono !text-[11px]"
            value={paste}
            onChange={event => setPaste(event.target.value)}
            placeholder={t('agency.form.pastePlaceholder')}
          />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" onClick={analyse} disabled={!paste.trim()}>{t('agency.form.parse')}</Button>
          {parsed ? (
            <span className={`text-[11px] ${parsed.found.length ? 'text-ink-soft' : 'text-amber-800'}`}>
              {parsed.found.length ? t('agency.form.parsed', { count: parsed.found.length, fields: parsed.found.join(', ') }) : t('agency.form.parseEmpty')}
            </span>
          ) : null}
        </div>
      </div>

      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        <Field label={t('agency.form.orderCode')}>
          <Input value={draft.orderCode} onChange={event => set('orderCode', event.target.value)} placeholder="2026-1203-0001" />
        </Field>
        <Field label={t('agency.form.productName')}>
          <Input value={draft.productName} onChange={event => set('productName', event.target.value)} />
        </Field>
        <Field label={t('agency.form.optionName')}>
          <Input value={draft.optionName} onChange={event => set('optionName', event.target.value)} />
        </Field>
        <Field label={t('agency.form.quantity')}>
          <Input inputMode="numeric" value={draft.quantity} onChange={event => set('quantity', event.target.value)} />
        </Field>
        <Field label={t('agency.form.customerName')}>
          <Input value={draft.customerName} onChange={event => set('customerName', event.target.value)} />
        </Field>
        <Field label={t('agency.form.customerPhone')}>
          <Input value={draft.customerPhone} onChange={event => set('customerPhone', event.target.value)} placeholder="010-0000-0000" />
        </Field>
        <Field label={t('agency.form.pccc')} hint={t('agency.form.pcccHint')}>
          <Input value={draft.pccc} onChange={event => set('pccc', event.target.value)} placeholder="P123456789012" />
        </Field>
        <Field label={t('agency.form.saleAmount')}>
          <Input inputMode="numeric" value={draft.saleAmountKrw} onChange={event => set('saleAmountKrw', event.target.value)} placeholder="39900" />
        </Field>
        <Field label={t('agency.form.expectedCost')} hint={t('agency.form.expectedCostHint')}>
          <Input inputMode="numeric" value={draft.expectedCostKrw} onChange={event => set('expectedCostKrw', event.target.value)} placeholder="24500" />
        </Field>
        <Field label={t('agency.form.stage')}>
          <Select value={draft.stage} onChange={event => set('stage', event.target.value)}>
            {AGENCY_ORDER_STAGES.map(stage => (
              <option key={stage} value={stage}>{t(STAGE_KEY[stage])}</option>
            ))}
          </Select>
        </Field>
      </div>

      {demo ? (
        <p className="mt-2 rounded-lg border border-accent-tint-border bg-accent-tint px-3 py-2 text-[11px] leading-relaxed text-accent-deep">
          {t('agency.form.demoNote')}
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-rose-700">{formError ?? ''}</span>
        <Button onClick={() => void submit()} disabled={busy}>{busy ? t('agency.live.saving') : t('agency.live.save')}</Button>
      </div>
    </Card>
  );
}
