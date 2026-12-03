// CS·1688 도구 — three texts the boss sends all day, generated in the browser.
//
// Each panel fills from the order that was selected on the dashboard (and can be
// edited by hand), shows the result immediately, and offers one copy button.
// Nothing is sent from here: copying is the whole action, and the boss chooses
// the recipient — that is what keeps an outbound message the boss's decision.
import { useEffect, useMemo, useState } from 'react';
import type { AgencyOrder } from '@agent-room/shared';
import { pcccGuideMessage, returnAndDelayMessage, sourcingInquiryChinese, sourcingInquiryKorean, type PcccIssueReason, type ReturnNoticeKind } from '../../lib/agencyCsCopy.js';
import { copyText } from '../../lib/copy.js';
import { Badge, Button, Card, Field, Input, SectionTitle, Select, TextArea } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';

const REASONS: PcccIssueReason[] = ['outdated', 'mismatch', 'temp_auth'];

const REASON_KEY: Record<PcccIssueReason, MessageKey> = {
  outdated: 'agency.cs.reason.outdated',
  mismatch: 'agency.cs.reason.mismatch',
  temp_auth: 'agency.cs.reason.temp_auth',
};

export function AgencyCsTools({ order, onClear }: { order?: AgencyOrder | null; onClear?: () => void }) {
  const { t } = useI18n();

  const [customerName, setCustomerName] = useState('');
  const [productName, setProductName] = useState('');
  const [reason, setReason] = useState<PcccIssueReason>('outdated');

  const [sourcingProduct, setSourcingProduct] = useState('');
  const [optionName, setOptionName] = useState('');
  const [quantity, setQuantity] = useState('1');

  const [returnKind, setReturnKind] = useState<ReturnNoticeKind>('both');
  const [fee, setFee] = useState('');
  const [delayDays, setDelayDays] = useState('');
  const [tracking, setTracking] = useState('');

  // Selecting an order fills every panel at once; the fields stay editable so a
  // one-off message does not require inventing an order first.
  useEffect(() => {
    if (!order) return;
    setCustomerName(order.customerName);
    setProductName(order.productName);
    setSourcingProduct(order.productName);
    setOptionName(order.optionName);
    setQuantity(String(order.quantity));
    setTracking(order.forwarderTrackingNo);
    if (order.pcccError) setReason(order.pccc && !/^P\d{12}$/.test(order.pccc) ? 'mismatch' : 'outdated');
  }, [order]);

  const pcccText = useMemo(
    () => pcccGuideMessage({ customerName, productName, orderCode: order?.orderCode, reason }),
    [customerName, productName, order?.orderCode, reason],
  );
  const chinese = useMemo(
    () => sourcingInquiryChinese({ productName: sourcingProduct, optionName, quantity: Number(quantity) || 1 }),
    [sourcingProduct, optionName, quantity],
  );
  const korean = useMemo(
    () => sourcingInquiryKorean({ productName: sourcingProduct, optionName, quantity: Number(quantity) || 1 }),
    [sourcingProduct, optionName, quantity],
  );
  const returnText = useMemo(
    () => returnAndDelayMessage({
      customerName,
      productName,
      kind: returnKind,
      ...(Number(fee) > 0 ? { roundTripShippingKrw: Number(fee) } : {}),
      ...(Number(delayDays) > 0 ? { delayDays: Number(delayDays) } : {}),
      trackingNo: tracking,
    }),
    [customerName, productName, returnKind, fee, delayDays, tracking],
  );

  return (
    <div className="grid gap-4">
      <Card className="!p-3 sm:!p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('agency.cs.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('agency.cs.hint')}</p>
          </div>
          {order ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone="info">{t('agency.cs.fromOrder', { code: order.orderCode })}</Badge>
              {onClear ? <Button variant="quiet" onClick={onClear}>{t('agency.cs.clearOrder')}</Button> : null}
            </div>
          ) : null}
        </div>
      </Card>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="!p-3 sm:!p-4">
          <SectionTitle title={t('agency.cs.pccc.title')} hint={t('agency.cs.pccc.hint')} />
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label={t('agency.form.customerName')}>
              <Input value={customerName} onChange={event => setCustomerName(event.target.value)} />
            </Field>
            <Field label={t('agency.form.productName')}>
              <Input value={productName} onChange={event => setProductName(event.target.value)} />
            </Field>
            <Field label={t('agency.cs.pccc.reason')}>
              <Select value={reason} onChange={event => setReason(event.target.value as PcccIssueReason)}>
                {REASONS.map(item => (
                  <option key={item} value={item}>{t(REASON_KEY[item])}</option>
                ))}
              </Select>
            </Field>
          </div>
          <div className="mt-2 grid gap-1.5">
            <TextArea className="!min-h-[210px] !text-[11px]" readOnly value={pcccText} aria-label={t('agency.cs.generated')} />
            <Button onClick={() => void copyText(pcccText, t('common.copied'))}>{t('agency.cs.copy')}</Button>
          </div>
        </Card>

        <Card className="!p-3 sm:!p-4">
          <SectionTitle title={t('agency.cs.sourcing.title')} hint={t('agency.cs.sourcing.hint')} />
          <div className="grid gap-2 sm:grid-cols-3">
            <Field label={t('agency.form.productName')}>
              <Input value={sourcingProduct} onChange={event => setSourcingProduct(event.target.value)} />
            </Field>
            <Field label={t('agency.form.optionName')}>
              <Input value={optionName} onChange={event => setOptionName(event.target.value)} />
            </Field>
            <Field label={t('agency.form.quantity')}>
              <Input inputMode="numeric" value={quantity} onChange={event => setQuantity(event.target.value)} />
            </Field>
          </div>
          <div className="mt-2 grid gap-1.5">
            <p className="text-[11px] font-semibold text-ink-soft">{t('agency.cs.sourcing.chinese')}</p>
            <TextArea className="!min-h-[190px] !text-[11px]" readOnly value={chinese} aria-label={t('agency.cs.sourcing.chinese')} />
            <Button onClick={() => void copyText(chinese, t('common.copied'))}>{t('agency.cs.copy')}</Button>
            <p className="mt-1 text-[11px] font-semibold text-ink-soft">{t('agency.cs.sourcing.korean')}</p>
            <p className="whitespace-pre-line rounded-lg border border-border bg-surface-soft px-3 py-2 text-[11px] leading-relaxed text-ink-soft">{korean}</p>
          </div>
        </Card>

        <Card className="!p-3 sm:!p-4 xl:col-span-2">
          <SectionTitle title={t('agency.cs.return.title')} hint={t('agency.cs.return.hint')} />
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <Field label={t('agency.cs.return.kind')}>
              <Select value={returnKind} onChange={event => setReturnKind(event.target.value as ReturnNoticeKind)}>
                <option value="both">{t('agency.cs.return.kind.both')}</option>
                <option value="return">{t('agency.cs.return.kind.return')}</option>
                <option value="delay">{t('agency.cs.return.kind.delay')}</option>
              </Select>
            </Field>
            <Field label={t('agency.form.customerName')}>
              <Input value={customerName} onChange={event => setCustomerName(event.target.value)} />
            </Field>
            <Field label={t('agency.cs.return.fee')} hint={t('agency.cs.return.feeHint')}>
              <Input inputMode="numeric" value={fee} onChange={event => setFee(event.target.value)} placeholder="30000" />
            </Field>
            <Field label={t('agency.cs.return.delayDays')}>
              <Input inputMode="numeric" value={delayDays} onChange={event => setDelayDays(event.target.value)} placeholder="3" />
            </Field>
            <Field label={t('agency.order.tracking')}>
              <Input value={tracking} onChange={event => setTracking(event.target.value)} />
            </Field>
          </div>
          <div className="mt-2 grid gap-1.5">
            <TextArea className="!min-h-[220px] !text-[11px]" readOnly value={returnText} aria-label={t('agency.cs.generated')} />
            <Button onClick={() => void copyText(returnText, t('common.copied'))}>{t('agency.cs.copy')}</Button>
          </div>
        </Card>
      </div>
    </div>
  );
}
