// 구매대행 스튜디오 — 원클릭 마진·관부가세 계산기.
//
// The form is the spec's §2 input list, minus the fields that only matter to a
// US seller (sales tax stays, it is just 0 for 1688). The result card is what a
// price decision is actually made from: cost, margin, break-even, the price that
// hits the target, and the one recommended price with the shop's 900원 ending.
//
// Everything is client-side and nothing is sent anywhere — a price decision must
// be readable on a phone in a warehouse with no signal.
import { useMemo, useState } from 'react';
import {
  DEFAULT_INPUTS,
  FEE_PRESETS,
  FORWARDERS,
  RESULT_CSV_HEADER,
  computeMargin,
  forwarderRate,
  resultCsvRow,
  type AgencyInputs,
  type ForwarderId,
  type MarginWarning,
  type ShipFrom,
  type ShipMode,
} from '../../lib/agencyMargin.js';
import { Badge, Button, Card, Empty, Field, Input, SectionTitle, Select } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';

const WARN_KEY: Record<MarginWarning, MessageKey> = {
  negative: 'margin.warn.negative',
  marginBelow15: 'margin.warn.below15',
  priceAbove80: 'margin.warn.above80',
  dutyApplied: 'margin.warn.duty',
  lowRefund: 'margin.warn.lowRefund',
  unconfirmedFreight: 'margin.warn.unconfirmedFreight',
};

interface Candidate {
  id: string;
  name: string;
  inputs: AgencyInputs;
  margin: number;
  pct: number;
  createdAt: number;
}

const STORAGE_KEY = 'agency_margin_candidates_v1';

function loadCandidates(): Candidate[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed as Candidate[] : [];
  } catch {
    return [];
  }
}

function storeCandidates(rows: Candidate[]): void {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(STORAGE_KEY, JSON.stringify(rows));
  } catch {
    // A blocked storage only costs the saved list, not the calculation.
  }
}

const won = (value: number) => (Number.isFinite(value) ? `${Math.round(value).toLocaleString('ko-KR')}원` : '—');
const pct = (value: number) => (Number.isFinite(value) ? `${value.toFixed(1)}%` : '—');

export function AgencyMarginCalculator() {
  const { t } = useI18n();
  const [inputs, setInputs] = useState<AgencyInputs>(DEFAULT_INPUTS);
  const [candidates, setCandidates] = useState<Candidate[]>(loadCandidates);
  const [name, setName] = useState('');
  const result = useMemo(() => computeMargin(inputs), [inputs]);

  const set = <K extends keyof AgencyInputs>(key: K, value: AgencyInputs[K]) =>
    setInputs(previous => ({ ...previous, [key]: value }));
  const number = (value: string) => {
    const parsed = Number(value.replace(/[^0-9.]/g, ''));
    return Number.isFinite(parsed) ? parsed : 0;
  };

  const symbol = inputs.currency === 'CNY' ? '¥' : '$';
  const rate = forwarderRate(inputs.forwarder, inputs.shipMode);
  const missingRate = inputs.forwarder !== 'custom' && !rate;
  const usingBracket = inputs.intlShipMode === 'bracket' && Boolean(rate) && inputs.intlShipOverride === null;

  const save = () => {
    const entry: Candidate = {
      id: `${Date.now()}`,
      name: name.trim() || `${symbol}${inputs.productPrice} · ${won(inputs.sellingPrice)}`,
      inputs,
      margin: Math.round(result.margin),
      pct: Number(result.marginPct.toFixed(1)),
      createdAt: Date.now(),
    };
    const next = [entry, ...candidates].slice(0, 20);
    setCandidates(next);
    storeCandidates(next);
    setName('');
  };

  const remove = (id: string) => {
    const next = candidates.filter(row => row.id !== id);
    setCandidates(next);
    storeCandidates(next);
  };

  const exportCsv = () => {
    const lines = [RESULT_CSV_HEADER, ...candidates.map(row => {
      const computed = computeMargin(row.inputs);
      return resultCsvRow(row.name, row.inputs, computed);
    })];
    const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'agency-margin-candidates.csv';
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <SectionTitle title={t('margin.title')} hint={t('margin.hint')} action={<Badge tone="info">{t('agency.version')}</Badge>} />
      </Card>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {/* ── 입력 ─────────────────────────────────────────────── */}
        <Card>
          <SectionTitle title={t('margin.section.item')} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('margin.currency')}>
              <Select value={inputs.currency} onChange={event => set('currency', event.target.value as AgencyInputs['currency'])}>
                <option value="CNY">CNY ¥ (1688·타오바오)</option>
                <option value="USD">USD $ (아마존·알리)</option>
              </Select>
            </Field>
            <Field label={`${t('margin.productPrice')} (${symbol})`}>
              <Input inputMode="decimal" value={String(inputs.productPrice)}
                onChange={event => set('productPrice', number(event.target.value))} />
            </Field>
            <Field label={t('margin.qty')}>
              <Input inputMode="numeric" value={String(inputs.qty)}
                onChange={event => set('qty', Math.max(1, Math.round(number(event.target.value))))} />
            </Field>
            <Field label={`${t('margin.localShip')} (${symbol})`}>
              <Input inputMode="decimal" value={String(inputs.localShip)}
                onChange={event => set('localShip', number(event.target.value))} />
            </Field>
            <Field label={t('margin.localTax')}>
              <Input inputMode="decimal" value={String(inputs.localTaxPct)}
                onChange={event => set('localTaxPct', number(event.target.value))} />
            </Field>
            <Field label={t('margin.weight')}>
              <Input inputMode="decimal" value={String(inputs.weightKg)}
                onChange={event => set('weightKg', number(event.target.value))} />
            </Field>
          </div>

          <SectionTitle title={t('margin.section.ship')} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('margin.forwarder')}>
              <Select value={inputs.forwarder} onChange={event => set('forwarder', event.target.value as ForwarderId)}>
                {Object.values(FORWARDERS).map(forwarder => (
                  <option key={forwarder.id} value={forwarder.id}>{forwarder.label}</option>
                ))}
              </Select>
            </Field>
            <Field label={t('margin.shipMode')}>
              <Select value={inputs.shipMode} onChange={event => set('shipMode', event.target.value as ShipMode)}>
                <option value="sea">{t('margin.shipSea')}</option>
                <option value="air">{t('margin.shipAir')}</option>
              </Select>
            </Field>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Button variant={usingBracket ? 'primary' : 'ghost'} onClick={() => set('intlShipMode', 'bracket')}>
              {t('margin.intlBracket')}
            </Button>
            <Button variant={!usingBracket ? 'primary' : 'ghost'} onClick={() => set('intlShipMode', 'perKg')}>
              {t('margin.intlPerKg')}
            </Button>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
            {missingRate ? t('margin.rateMissing') : rate ? rate.source : t('margin.rateCustom')}
          </p>
          {!usingBracket ? (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label={`${t('margin.perKg')} (원/kg)`}>
                <Input inputMode="numeric" value={String(inputs.perKg)}
                  onChange={event => set('perKg', number(event.target.value))} />
              </Field>
              <Field label={`${t('margin.baseFee')} (원)`}>
                <Input inputMode="numeric" value={String(inputs.baseFee)}
                  onChange={event => set('baseFee', number(event.target.value))} />
              </Field>
            </div>
          ) : null}
          <Field label={t('margin.override')} hint={t('margin.overrideHint')}>
            <Input inputMode="numeric" placeholder="—"
              value={inputs.intlShipOverride === null ? '' : String(inputs.intlShipOverride)}
              onChange={event => set('intlShipOverride', event.target.value.trim() === '' ? null : number(event.target.value))} />
          </Field>

          <SectionTitle title={t('margin.section.price')} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('margin.selling')}>
              <Input inputMode="numeric" value={String(inputs.sellingPrice)}
                onChange={event => set('sellingPrice', number(event.target.value))} />
            </Field>
            <Field label={t('margin.shipFee')}>
              <Input inputMode="numeric" value={String(inputs.custShipFee)}
                onChange={event => set('custShipFee', number(event.target.value))} />
            </Field>
            <Field label={t('margin.feePreset')}>
              <Select
                value={`${inputs.npayPct}/${inputs.sellFeePct}`}
                onChange={event => {
                  const [npay, fee] = event.target.value.split('/').map(Number);
                  setInputs(previous => ({ ...previous, npayPct: npay ?? previous.npayPct, sellFeePct: fee ?? previous.sellFeePct }));
                }}
              >
                {FEE_PRESETS.map(preset => (
                  <option key={preset.id} value={`${preset.npayPct}/${preset.sellFeePct}`}>{preset.label}</option>
                ))}
                <option value={`${inputs.npayPct}/${inputs.sellFeePct}`}>{t('margin.feeCustom')}</option>
              </Select>
            </Field>
            <Field label={t('margin.npay')}>
              <Input inputMode="decimal" value={String(inputs.npayPct)}
                onChange={event => set('npayPct', number(event.target.value))} />
            </Field>
            <Field label={t('margin.sellFee')}>
              <Input inputMode="decimal" value={String(inputs.sellFeePct)}
                onChange={event => set('sellFeePct', number(event.target.value))} />
            </Field>
            <Field label={t('margin.refund')}>
              <Input inputMode="decimal" value={String(inputs.refundPct)}
                onChange={event => set('refundPct', number(event.target.value))} />
            </Field>
            <Field label={t('margin.ad')}>
              <Input inputMode="decimal" value={String(inputs.adPct)}
                onChange={event => set('adPct', number(event.target.value))} />
            </Field>
          </div>

          <SectionTitle title={t('margin.section.customs')} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('margin.shipFrom')}>
              <Select value={inputs.shipFrom} onChange={event => set('shipFrom', event.target.value as ShipFrom)}>
                <option value="CN">{t('margin.shipFromCN')}</option>
                <option value="US">{t('margin.shipFromUS')}</option>
                <option value="other">{t('margin.shipFromOther')}</option>
              </Select>
            </Field>
            <Field label={t('margin.dutyRate')}>
              <Input inputMode="decimal" value={String(inputs.dutyRatePct)}
                onChange={event => set('dutyRatePct', number(event.target.value))} />
            </Field>
            <Field label={t('margin.vatRate')}>
              <Input inputMode="decimal" value={String(inputs.vatRatePct)}
                onChange={event => set('vatRatePct', number(event.target.value))} />
            </Field>
            <Field label={t('margin.bearer')}>
              <Select value={inputs.dutyBearer} onChange={event => set('dutyBearer', event.target.value as AgencyInputs['dutyBearer'])}>
                <option value="customer">{t('margin.bearerCustomer')}</option>
                <option value="us">{t('margin.bearerUs')}</option>
              </Select>
            </Field>
          </div>

          <SectionTitle title={t('margin.section.target')} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('margin.target')}>
              <Input inputMode="decimal" value={String(inputs.targetMarginPct)}
                onChange={event => set('targetMarginPct', number(event.target.value))} />
            </Field>
            <Field label={t('margin.ending')}>
              <Select value={String(inputs.priceRounding)} onChange={event => set('priceRounding', number(event.target.value))}>
                <option value="900">…900</option>
                <option value="000">…000</option>
                <option value="500">…500</option>
              </Select>
            </Field>
          </div>

          <SectionTitle title={t('margin.advanced')} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('margin.exchange')}>
              <Input inputMode="numeric" value={String(inputs.exchangeRate)}
                onChange={event => set('exchangeRate', number(event.target.value))} />
            </Field>
            <Field label={t('margin.cny')}>
              <Input inputMode="decimal" value={String(inputs.cnyPerUsd)}
                onChange={event => set('cnyPerUsd', number(event.target.value))} />
            </Field>
            <Field label={t('margin.fxBuffer')}>
              <Input inputMode="decimal" value={String(inputs.fxBufferPct)}
                onChange={event => set('fxBufferPct', number(event.target.value))} />
            </Field>
            <Field label={t('margin.cardFee')}>
              <Input inputMode="decimal" value={String(inputs.cardFeePct)}
                onChange={event => set('cardFeePct', number(event.target.value))} />
            </Field>
          </div>
        </Card>

        {/* ── 결과 ─────────────────────────────────────────────── */}
        <div className="grid content-start gap-4">
          <Card className="!p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">{t('margin.result.title')}</p>
                <p className="mt-1 text-3xl font-semibold tracking-tight text-ink">{won(result.margin)}</p>
                <p className="text-xs text-ink-soft">
                  {t('margin.result.pct')} <span className="font-semibold text-ink">{pct(result.marginPct)}</span>
                  {' · '}{t('margin.result.paid')} {won(result.paidTotal)}
                </p>
              </div>
              <Badge tone={result.dutyFree ? 'good' : 'warn'}>
                {result.dutyFree
                  ? t('margin.result.dutyFree', { limit: result.dutyFreeLimitUsd })
                  : t('margin.result.dutyPaid', { amount: won(result.dutyVat) })}
              </Badge>
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label={t('margin.result.cost')} value={won(result.costTotal)} />
              <Stat label={t('margin.result.bep')} value={won(result.bep)} />
              <Stat label={t('margin.result.target')} value={won(result.targetPrice)} />
              <Stat label={t('margin.result.recommended')} value={won(result.recommended)} strong />
            </div>

            <div className="mt-3 flex flex-wrap gap-1.5">
              <Badge tone="neutral">{t('margin.result.intl')} {won(result.intlShipping)}</Badge>
              <Badge tone="neutral">{t('margin.result.weight')} {result.billedWeightKg.toFixed(1)}kg</Badge>
              <Badge tone="neutral">{t('margin.result.commission')} {result.commissionPct.toFixed(2)}% · {won(result.commissionTotal)}</Badge>
              <Badge tone="neutral">{t('margin.result.unit')} {won(result.unitRateKrw)}</Badge>
            </div>

            {result.warnings.length > 0 ? (
              <ul className="mt-3 grid gap-1.5">
                {result.warnings.map(warning => (
                  <li key={warning} className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
                    {t(WARN_KEY[warning])}
                  </li>
                ))}
              </ul>
            ) : null}
          </Card>

          <Card className="!p-4">
            <SectionTitle title={t('margin.breakdown')} />
            <dl className="grid gap-1 text-xs">
              <Row label={t('margin.row.product')} value={won(result.productCost)} />
              <Row label={t('margin.row.local')} value={won(result.localCost)} />
              <Row label={t('margin.row.intl')} value={won(result.intlShipping)} />
              <Row label={t('margin.row.card')} value={won(result.cardFee)} />
              <Row label={t('margin.row.duty')} value={won(result.dutyInCost)} />
              <Row label={t('margin.row.npay')} value={`− ${won(result.nPay)}`} />
              <Row label={t('margin.row.sellFee')} value={`− ${won(result.sellFee)}`} />
              <Row label={t('margin.row.refund')} value={`− ${won(result.refund)}`} />
              <Row label={t('margin.row.ad')} value={`− ${won(result.ad)}`} />
              <div className="mt-1 flex items-center justify-between border-t border-border pt-1.5 font-semibold text-ink">
                <dt>{t('margin.row.total')}</dt>
                <dd>{won(result.margin)}</dd>
              </div>
            </dl>
            <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">{t('margin.footnote')}</p>
          </Card>

          <Card className="!p-4">
            <SectionTitle title={t('margin.save.title')} hint={t('margin.save.hint')} />
            <div className="flex gap-2">
              <Input placeholder={t('margin.save.name')} value={name} onChange={event => setName(event.target.value)} />
              <Button onClick={save} disabled={!Number.isFinite(result.margin)}>{t('margin.save.button')}</Button>
            </div>
            {candidates.length === 0 ? <Empty>{t('margin.save.empty')}</Empty> : (
              <>
                <ul className="mt-3 grid gap-1.5">
                  {candidates.map(row => (
                    <li key={row.id} className="flex items-center gap-2 rounded-lg border border-border-faint bg-white px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-semibold text-ink">{row.name}</p>
                        <p className="text-[10px] text-ink-faint">{won(row.margin)} · {row.pct}%</p>
                      </div>
                      <Button variant="ghost" onClick={() => setInputs(row.inputs)}>{t('margin.save.load')}</Button>
                      <Button variant="danger" onClick={() => remove(row.id)}>{t('common.delete')}</Button>
                    </li>
                  ))}
                </ul>
                <div className="mt-3">
                  <Button variant="quiet" onClick={exportCsv}>{t('margin.save.export')}</Button>
                </div>
              </>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={`rounded-lg px-2.5 py-2 ${strong ? 'bg-ink text-white' : 'bg-surface-sunken'}`}>
      <p className={`text-[10px] font-semibold uppercase tracking-wide ${strong ? 'text-white/70' : 'text-ink-faint'}`}>{label}</p>
      <p className={`mt-0.5 text-sm font-semibold ${strong ? 'text-white' : 'text-ink'}`}>{value}</p>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <dt className="text-ink-soft">{label}</dt>
      <dd className="font-medium text-ink">{value}</dd>
    </div>
  );
}
