// 마케팅 카피 스튜디오 — four channels from three points.
//
// The screen is an input column and four stacked drafts, each with one copy
// button, because the next thing that happens after reading a draft is pasting it
// somewhere else. Character counts sit next to the drafts that have a platform
// limit (Threads 500, Instagram 2,200) and go red before posting, not after.
//
// Nothing leaves the browser and no model is called: the drafts are assembled
// from the seller's own three points, so what is copied is always something the
// seller can stand behind. Facts only they know stay as [대괄호] placeholders —
// the note at the bottom says so, because a placeholder that gets posted looks
// worse than no draft at all.
import { useMemo, useState } from 'react';
import {
  MARKETING_SAMPLE,
  buildMarketingPack,
  charCount,
  overLimit,
  type MarketingInput,
  type MarketingTarget,
} from '../../lib/agencyMarketingCopy.js';
import { copyText } from '../../lib/copy.js';
import { Badge, Button, Card, Field, Input, SectionTitle, Select } from './ui.js';
import { useI18n } from '../../i18n/index.js';

export function AgencyMarketingStudio() {
  const { t } = useI18n();
  const [input, setInput] = useState<MarketingInput>({
    productName: '',
    points: ['', '', ''],
    target: 'b2b',
    freeLink: '',
    paidLink: '',
    category: '',
  });
  const pack = useMemo(() => buildMarketingPack(input), [input]);

  const set = <K extends keyof MarketingInput>(key: K, value: MarketingInput[K]) =>
    setInput(previous => ({ ...previous, [key]: value }));

  const setPoint = (index: number, value: string) =>
    setInput(previous => {
      const points = [...previous.points] as MarketingInput['points'];
      points[index] = value;
      return { ...previous, points };
    });

  const allText = () => [
    `[마케팅 카피] ${input.productName.trim() || t('mkt.untitled')}`,
    ...pack.channels.map(channel => `\n── ${channel.title} ──\n${channel.body}`),
    `\n── 해시태그 ──\n${pack.hashtags.join(' ')}`,
  ].join('\n');

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('mkt.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('mkt.hint')}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="ghost" onClick={() => setInput(MARKETING_SAMPLE)}>{t('mkt.sample')}</Button>
            <Button variant="quiet" onClick={() => void copyText(allText(), t('mkt.copiedAll'))}>{t('mkt.copyAll')}</Button>
          </div>
        </div>

        <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="grid gap-3">
            <Field label={t('mkt.product')}>
              <Input value={input.productName} placeholder={t('mkt.productPlaceholder')} onChange={event => set('productName', event.target.value)} />
            </Field>
            <Field label={t('mkt.point1')}>
              <Input value={input.points[0]} placeholder={t('mkt.pointPlaceholder')} onChange={event => setPoint(0, event.target.value)} />
            </Field>
            <Field label={t('mkt.point2')}>
              <Input value={input.points[1]} placeholder={t('mkt.pointPlaceholder')} onChange={event => setPoint(1, event.target.value)} />
            </Field>
            <Field label={t('mkt.point3')}>
              <Input value={input.points[2]} placeholder={t('mkt.pointPlaceholder')} onChange={event => setPoint(2, event.target.value)} />
            </Field>
          </div>
          <div className="grid content-start gap-3">
            <Field label={t('mkt.target')} hint={t('mkt.targetHint')}>
              <Select value={input.target} onChange={event => set('target', event.target.value as MarketingTarget)}>
                <option value="b2b">{t('mkt.target.b2b')}</option>
                <option value="general">{t('mkt.target.general')}</option>
              </Select>
            </Field>
            <Field label={t('mkt.freeLink')} hint={t('mkt.freeLinkHint')}>
              <Input value={input.freeLink ?? ''} placeholder="https://" onChange={event => set('freeLink', event.target.value)} />
            </Field>
            <Field label={t('mkt.paidLink')}>
              <Input value={input.paidLink ?? ''} placeholder="https://" onChange={event => set('paidLink', event.target.value)} />
            </Field>
            <Field label={t('mkt.category')} hint={t('mkt.categoryHint')}>
              <Input value={input.category ?? ''} placeholder={t('mkt.categoryPlaceholder')} onChange={event => set('category', event.target.value)} />
            </Field>
          </div>
        </div>
      </Card>

      <div className="grid gap-3 xl:grid-cols-2">
        {pack.channels.map(channel => {
          const over = overLimit(channel);
          return (
            <Card key={channel.id} className="!p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-ink">{channel.title}</p>
                  <p className={`text-[11px] ${over ? 'font-semibold text-rose-600' : 'text-ink-faint'}`}>
                    {channel.limit
                      ? t('mkt.limit', { count: charCount(channel.body), limit: channel.limit })
                      : channel.meta}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  {over ? <Badge tone="bad">{t('mkt.over')}</Badge> : null}
                  <Button variant="ghost" onClick={() => void copyText(channel.body, t('mkt.copied', { channel: channel.title }))}>
                    {t('mkt.copy')}
                  </Button>
                </div>
              </div>
              <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border-faint bg-surface-soft px-3 py-2.5 font-sans text-[12px] leading-relaxed text-ink">
                {channel.body}
              </pre>
            </Card>
          );
        })}
      </div>

      <Card className="!p-4">
        <SectionTitle title={t('mkt.hashtags')} hint={t('mkt.hashtagsHint')} action={
          <Button variant="quiet" onClick={() => void copyText(pack.hashtags.join(' '), t('mkt.copiedHashtags'))}>{t('mkt.copy')}</Button>
        } />
        <p className="text-xs leading-relaxed text-ink-soft">{pack.hashtags.join(' ')}</p>
        <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">{t('mkt.note')}</p>
      </Card>
    </div>
  );
}
