// 환율·배대지 역마진 경보기 — the screen that answers "which product just died".
//
// Two sliders are the whole interaction: the yuan rate and the forwarder's rate
// change. Everything else is a row that already exists, so moving a slider
// re-prices the entire list at once and the rows turn amber or red by themselves
// — that is the difference between this and opening the margin calculator twenty
// times.
//
// The list is kept in `localStorage` (the same way the margin calculator keeps its
// candidates): a seller's product rows are their own bookkeeping, there is no
// server table for them yet, and losing them on a refresh would make the alarm
// useless. The sample rows are marked `sample` everywhere they appear, including
// in the copied report, so a made-up-looking number never gets mistaken for a
// measured one.
import { useEffect, useMemo, useState } from 'react';
import {
  ALERT_DELTA_MAX,
  ALERT_DELTA_MIN,
  ALERT_RATE_MAX,
  ALERT_RATE_MIN,
  ALERT_SAMPLE_PRODUCTS,
  DEFAULT_ALERT_SETTINGS,
  alertToText,
  blankProduct,
  scanAlerts,
  type AlertLevel,
  type AlertProduct,
  type AlertSettings,
} from '../../lib/agencyMarginAlert.js';
import { copyText } from '../../lib/copy.js';
import { Badge, Button, Card, Empty, Field, Input, SectionTitle } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';

const STORAGE_KEY = 'agency_margin_alert_v1';

const LEVEL_KEY: Record<AlertLevel, MessageKey> = {
  good: 'alert.level.good',
  watch: 'alert.level.watch',
  danger: 'alert.level.danger',
};

const LEVEL_TONE: Record<AlertLevel, 'good' | 'warn' | 'bad'> = {
  good: 'good',
  watch: 'warn',
  danger: 'bad',
};

interface Saved {
  products: AlertProduct[];
  settings: AlertSettings;
}

function load(): Saved {
  try {
    if (typeof window === 'undefined') return { products: [], settings: DEFAULT_ALERT_SETTINGS };
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { products: [], settings: DEFAULT_ALERT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<Saved>;
    return {
      products: Array.isArray(parsed.products) ? parsed.products : [],
      settings: { ...DEFAULT_ALERT_SETTINGS, ...(parsed.settings ?? {}) },
    };
  } catch {
    return { products: [], settings: DEFAULT_ALERT_SETTINGS };
  }
}

const won = (value: number) => (Number.isFinite(value) ? `${Math.round(value).toLocaleString('ko-KR')}원` : '—');
const pct = (value: number) => (Number.isFinite(value) ? `${value.toFixed(1)}%` : '—');
const rate = (value: number) => (Number.isFinite(value) ? `${value.toFixed(1)}원` : '—');

type Form = AlertProduct;

export function AgencyMarginAlert() {
  const { t } = useI18n();
  const [saved] = useState<Saved>(load);
  const [products, setProducts] = useState<AlertProduct[]>(saved.products);
  const [settings, setSettings] = useState<AlertSettings>(saved.settings);
  const [form, setForm] = useState<Form | null>(null);
  const [riskOnly, setRiskOnly] = useState(false);

  useEffect(() => {
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ products, settings }));
      }
    } catch {
      // A blocked storage only costs persistence, not the calculation.
    }
  }, [products, settings]);

  const scan = useMemo(() => scanAlerts(products, settings), [products, settings]);
  const visible = riskOnly ? scan.rows.filter(row => row.level !== 'good') : scan.rows;

  const loadSamples = () => {
    // Samples are added, not merged: a row the seller typed must never be
    // overwritten by a demo one that happens to share an id.
    setProducts(previous => [...ALERT_SAMPLE_PRODUCTS, ...previous.filter(product => !product.sample)]);
  };

  const clearSamples = () => setProducts(previous => previous.filter(product => !product.sample));

  const saveForm = () => {
    if (!form) return;
    const clean: AlertProduct = {
      ...form,
      name: form.name.trim() || t('alert.form.untitled'),
      sample: undefined,
    };
    setProducts(previous => {
      const exists = previous.some(product => product.id === clean.id);
      return exists ? previous.map(product => (product.id === clean.id ? clean : product)) : [clean, ...previous];
    });
    setForm(null);
  };

  const remove = (id: string) => setProducts(previous => previous.filter(product => product.id !== id));

  const edit = (product: AlertProduct) => {
    setForm({ ...product, sample: undefined });
  };

  const riskText = () => copyText(alertToText(scan.rows, settings), t('alert.copied'));

  const number = (value: string) => {
    const parsed = Number(value.replace(/[^0-9.-]/g, ''));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const setField = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm(previous => (previous ? { ...previous, [key]: value } : previous));

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('alert.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('alert.hint')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={scan.danger > 0 ? 'bad' : scan.watch > 0 ? 'warn' : 'good'}>
              {scan.danger > 0
                ? t('alert.badge.dangerCount', { count: scan.danger })
                : scan.watch > 0
                  ? t('alert.badge.watchCount', { count: scan.watch })
                  : t('alert.badge.allGood')}
            </Badge>
            <Button variant="ghost" onClick={loadSamples}>{t('alert.sample')}</Button>
            {products.some(product => product.sample) ? (
              <Button variant="quiet" onClick={clearSamples}>{t('alert.clearSamples')}</Button>
            ) : null}
            <Button onClick={() => setForm(blankProduct(`${Date.now()}`))}>{t('alert.add')}</Button>
          </div>
        </div>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label={t('alert.rate', { value: settings.exchangeRate.toFixed(2) })} hint={t('alert.rateHint')}>
            <input
              type="range"
              min={ALERT_RATE_MIN}
              max={ALERT_RATE_MAX}
              step={0.1}
              value={settings.exchangeRate}
              onChange={event => setSettings(previous => ({ ...previous, exchangeRate: Number(event.target.value) }))}
              className="w-full accent-accent"
              aria-label={t('alert.rate', { value: settings.exchangeRate.toFixed(2) })}
            />
          </Field>
          <Field
            label={t('alert.delta', { value: `${settings.forwarderDeltaPct > 0 ? '+' : ''}${settings.forwarderDeltaPct}` })}
            hint={t('alert.deltaHint')}
          >
            <input
              type="range"
              min={ALERT_DELTA_MIN}
              max={ALERT_DELTA_MAX}
              step={1}
              value={settings.forwarderDeltaPct}
              onChange={event => setSettings(previous => ({ ...previous, forwarderDeltaPct: Number(event.target.value) }))}
              className="w-full accent-accent"
              aria-label={t('alert.delta', { value: String(settings.forwarderDeltaPct) })}
            />
          </Field>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label={t('alert.kpi.danger')} value={String(scan.danger)} tone="danger" />
          <Stat label={t('alert.kpi.watch')} value={String(scan.watch)} tone="watch" />
          <Stat label={t('alert.kpi.good')} value={String(scan.good)} tone="good" />
          <Stat label={t('alert.kpi.sample')} value={String(scan.sample)} tone="plain" />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <Button variant={riskOnly ? 'primary' : 'ghost'} onClick={() => setRiskOnly(true)}>{t('alert.filter.risk')}</Button>
          <Button variant={!riskOnly ? 'primary' : 'ghost'} onClick={() => setRiskOnly(false)}>{t('alert.filter.all')}</Button>
          <Button variant="quiet" disabled={scan.danger + scan.watch === 0} onClick={() => void riskText()}>{t('alert.copyRisk')}</Button>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">{t('alert.formulaNote')}</p>
      </Card>

      {form ? (
        <Card className="!p-4">
          <SectionTitle title={t('alert.form.title')} hint={t('alert.form.hint')} />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label={t('alert.form.name')}>
              <Input value={form.name} onChange={event => setField('name', event.target.value)} />
            </Field>
            <Field label={t('alert.form.cost')}>
              <Input inputMode="decimal" value={String(form.costCny)} onChange={event => setField('costCny', number(event.target.value))} />
            </Field>
            <Field label={t('alert.form.ship')}>
              <Input inputMode="decimal" value={String(form.shipCny)} onChange={event => setField('shipCny', number(event.target.value))} />
            </Field>
            <Field label={t('alert.form.qty')}>
              <Input inputMode="numeric" value={String(form.qty)} onChange={event => setField('qty', Math.max(1, Math.round(number(event.target.value))))} />
            </Field>
            <Field label={t('alert.form.weight')}>
              <Input inputMode="decimal" value={String(form.weightKg)} onChange={event => setField('weightKg', number(event.target.value))} />
            </Field>
            <Field label={t('alert.form.price')}>
              <Input inputMode="numeric" value={String(form.salePriceKrw)} onChange={event => setField('salePriceKrw', number(event.target.value))} />
            </Field>
            <Field label={t('alert.form.target')}>
              <Input inputMode="decimal" value={String(form.targetMarginPct)} onChange={event => setField('targetMarginPct', number(event.target.value))} />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            <Button onClick={saveForm}>{t('alert.form.save')}</Button>
            <Button variant="quiet" onClick={() => setForm(null)}>{t('alert.form.cancel')}</Button>
          </div>
        </Card>
      ) : null}

      {products.length === 0 ? (
        <Card className="!p-4"><Empty>{t('alert.empty')}</Empty></Card>
      ) : visible.length === 0 ? (
        <Card className="!p-4"><Empty>{t('alert.emptyRisk')}</Empty></Card>
      ) : (
        <div className="grid gap-2">
          {visible.map(row => (
            <Card key={row.id} className="!p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="truncate text-sm font-semibold text-ink">{row.name}</p>
                    {row.sample ? <Badge tone="warn">sample</Badge> : null}
                    <Badge tone={LEVEL_TONE[row.level]}>{t(LEVEL_KEY[row.level])}</Badge>
                  </div>
                  <p className="mt-1 text-[11px] text-ink-faint">
                    {t('alert.row.cost')} {row.costCny} ¥ + {t('alert.row.ship')} {row.shipCny} ¥ · {row.weightKg}kg · {t('alert.row.price')} {won(row.salePriceKrw)}
                    {row.qty > 1 ? ` · ${t('alert.row.qty', { count: row.qty })}` : ''}
                  </p>
                  {row.source ? <p className="mt-0.5 break-words text-[10px] leading-relaxed text-ink-faint">{row.source}</p> : null}
                </div>
                <div className="text-right">
                  <p className={`text-lg font-semibold leading-tight ${row.level === 'danger' ? 'text-rose-600' : row.level === 'watch' ? 'text-amber-600' : 'text-ink'}`}>
                    {pct(row.marginPct)}
                  </p>
                  <p className="text-[11px] text-ink-soft">{t('alert.row.margin')} {won(row.margin)}</p>
                </div>
              </div>

              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <MiniStat label={t('alert.row.costTotal')} value={won(row.costTotal)} />
                <MiniStat label={t('alert.row.targetPrice')} value={won(row.targetPrice)} />
                <MiniStat label={t('alert.row.breakeven')} value={rate(row.breakevenRate)} danger={Number.isFinite(row.breakevenRate) && row.breakevenRate <= settings.exchangeRate} />
                <MiniStat label={t('alert.row.targetRate')} value={rate(row.targetRate)} />
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
                <p className="min-w-0 text-[10px] leading-relaxed text-ink-faint">{row.note ?? ''}</p>
                <div className="flex gap-1.5">
                  <Button variant="quiet" onClick={() => edit(row)}>{t('alert.row.edit')}</Button>
                  <Button variant="danger" onClick={() => remove(row.id)}>{t('alert.row.delete')}</Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone: 'danger' | 'watch' | 'good' | 'plain' }) {
  const skin = {
    danger: 'bg-rose-50 text-rose-700',
    watch: 'bg-amber-50 text-amber-800',
    good: 'bg-emerald-50 text-emerald-700',
    plain: 'bg-surface-sunken text-ink',
  }[tone];
  return (
    <div className={`rounded-lg px-2.5 py-2 ${skin}`}>
      <p className="text-[10px] font-semibold uppercase tracking-wide opacity-70">{label}</p>
      <p className="mt-0.5 text-sm font-semibold">{value}</p>
    </div>
  );
}

function MiniStat({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <div className="min-w-0 rounded-lg bg-surface-sunken px-2 py-1.5">
      <p className="truncate text-[10px] text-ink-faint">{label}</p>
      <p className={`truncate text-[11px] font-semibold ${danger ? 'text-rose-600' : 'text-ink'}`}>{value}</p>
    </div>
  );
}
