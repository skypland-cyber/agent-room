// 구매대행 스튜디오 — 9블록 상세페이지 빌더.
//
// The boss fills the product sheet once; this turns it into the nine blocks, a
// copyable plain-text version for the AI staff to improve, and a self-contained
// HTML file that can be pasted into a SmartStore editor. What it refuses to do is
// as important: a page with a blank business disclosure or a regulatory word is
// shown as blocked, not quietly generated.
import { useMemo, useState } from 'react';
import {
  DEFAULT_FAQ,
  DEFAULT_SHIP_FROM_COUNTRY,
  buildDetailBlocks,
  buildDetailHtml,
  checkForbiddenWords,
  missingLegal,
  publishBlockers,
  type CompanyInfo,
  type DetailCopyInput,
} from '../../lib/agencyDetail.js';
import { Badge, Button, Card, Field, Input, SectionTitle, Select, TextArea } from './ui.js';
import { useI18n } from '../../i18n/index.js';

const emptyCompany: CompanyInfo = { name: '', ceo: '', address: '', tel: '', bizNo: '', mailOrderNo: '' };

const emptyInput: DetailCopyInput = {
  productName: '',
  category: '',
  promise: '',
  whyNeeded: '',
  specs: [{ label: '', value: '' }],
  components: '',
  price: 0,
  custShipFee: 0,
  deliveryDays: '7~14일',
  shipFromCountry: '중국',
  dutyNote: '',
  returnPolicy: '',
  company: emptyCompany,
  faq: DEFAULT_FAQ,
  kcNotice: '',
};

/** The 04번 pilot sheet, so the studio can be tried without typing 20 fields. */
const showerPilot: DetailCopyInput = {
  productName: '샤워기 필터 세트 (본품 1 + 리필 6)',
  category: '욕실용품',
  promise: '수도물의 녹·이물을 걸러주는 5단 PP 필터, 리필 6개까지 한 번에',
  whyNeeded: '샤워 후 머리카락이 뻣뻣하거나 욕실 유리에 물때가 빨리 끼는 집이라면, 물길 끝에 필터 하나를 두는 것만으로 체감이 달라집니다.',
  specs: [
    { label: '연결 규격', value: 'G1/2 (국내 일반 샤워기 호스 규격)' },
    { label: '필터', value: 'PP 세디먼트 5단' },
    { label: '본품 크기', value: '약 240mm (핸들 포함)' },
    { label: '구성 무게', value: '약 0.8kg (본품+리필 6)' },
  ],
  components: '필터 샤워기 본품 1개 + 교체용 리필 6개 + 여분 패킹 2개',
  price: 45_900,
  custShipFee: 0,
  deliveryDays: '7~14일 (통관 지연 시 2~3일 추가)',
  shipFromCountry: '중국',
  dutyNote: '',
  returnPolicy: '',
  company: emptyCompany,
  faq: DEFAULT_FAQ,
  kcNotice: '',
};

export function AgencyDetailPageBuilder() {
  const { t } = useI18n();
  const [input, setInput] = useState<DetailCopyInput>(emptyInput);
  const [view, setView] = useState<'html' | 'source'>('html');
  const [copied, setCopied] = useState(false);

  const set = <K extends keyof DetailCopyInput>(key: K, value: DetailCopyInput[K]) =>
    setInput(previous => ({ ...previous, [key]: value }));
  const setCompany = <K extends keyof CompanyInfo>(key: K, value: string) =>
    setInput(previous => ({ ...previous, company: { ...previous.company, [key]: value } }));

  const blocks = useMemo(() => buildDetailBlocks(input), [input]);
  const html = useMemo(() => buildDetailHtml(input), [input]);
  const missing = missingLegal(input.company);
  const forbidden = checkForbiddenWords(blocks.map(block => block.body).join('\n'));
  const blockers = publishBlockers(input);

  const download = () => {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(input.productName || 'detail').replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 40)}.html`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const copyBlocks = async () => {
    const text = blocks.map(block => `[${block.no}] ${block.title}\n${block.body}`).join('\n\n');
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      setCopied(false);
    }
  };

  const number = (value: string) => Number(value.replace(/[^0-9.]/g, '')) || 0;

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('detail.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t('detail.hint')}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button variant="ghost" onClick={() => setInput(showerPilot)}>{t('detail.sample')}</Button>
            <Badge tone={blockers.length ? 'warn' : 'good'}>
              {blockers.length ? t('detail.blocked', { count: blockers.length }) : t('detail.ready')}
            </Badge>
          </div>
        </div>
        {blockers.length > 0 ? (
          <ul className="mt-3 grid gap-1">
            {blockers.map(blocker => (
              <li key={blocker} className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] leading-relaxed text-amber-900">
                {blocker}
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Card>
          <SectionTitle title={t('detail.section.product')} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('detail.name')}>
              <Input value={input.productName} onChange={event => set('productName', event.target.value)} />
            </Field>
            <Field label={t('detail.category')}>
              <Input value={input.category} onChange={event => set('category', event.target.value)} />
            </Field>
            <Field label={t('detail.price')}>
              <Input inputMode="numeric" value={String(input.price)} onChange={event => set('price', number(event.target.value))} />
            </Field>
            <Field label={t('detail.shipFee')}>
              <Input inputMode="numeric" value={String(input.custShipFee)} onChange={event => set('custShipFee', number(event.target.value))} />
            </Field>
            <Field label={t('detail.shipFrom')} hint={t('detail.shipFromHint')}>
              <Input value={input.shipFromCountry ?? ''} placeholder={DEFAULT_SHIP_FROM_COUNTRY} onChange={event => set('shipFromCountry', event.target.value)} />
            </Field>
          </div>
          <Field label={t('detail.promise')}>
            <Input value={input.promise} onChange={event => set('promise', event.target.value)} placeholder={t('detail.promiseHint')} />
          </Field>
          <Field label={t('detail.why')}>
            <TextArea value={input.whyNeeded} onChange={event => set('whyNeeded', event.target.value)} />
          </Field>
          <Field label={t('detail.components')}>
            <Input value={input.components} onChange={event => set('components', event.target.value)} />
          </Field>

          <SectionTitle title={t('detail.specs')} hint={t('detail.specsHint')} />
          <div className="grid gap-2">
            {input.specs.map((row, index) => (
              <div key={index} className="flex gap-2">
                <Input
                  placeholder={t('detail.specLabel')}
                  value={row.label}
                  onChange={event => set('specs', input.specs.map((item, at) => at === index ? { ...item, label: event.target.value } : item))}
                />
                <Input
                  placeholder={t('detail.specValue')}
                  value={row.value}
                  onChange={event => set('specs', input.specs.map((item, at) => at === index ? { ...item, value: event.target.value } : item))}
                />
                <Button variant="quiet" onClick={() => set('specs', input.specs.filter((_, at) => at !== index))}>{t('common.delete')}</Button>
              </div>
            ))}
            <div>
              <Button variant="ghost" onClick={() => set('specs', [...input.specs, { label: '', value: '' }])}>{t('detail.addSpec')}</Button>
            </div>
          </div>

          <SectionTitle title={t('detail.faqTitle')} hint={t('detail.faqHint')} />
          <div className="grid gap-2">
            {input.faq.map((item, index) => (
              <div key={index} className="grid gap-1 rounded-lg border border-border-faint p-2">
                <Input placeholder="Q" value={item.q}
                  onChange={event => set('faq', input.faq.map((row, at) => at === index ? { ...row, q: event.target.value } : row))} />
                <TextArea placeholder="A" className="!min-h-[56px]" value={item.a}
                  onChange={event => set('faq', input.faq.map((row, at) => at === index ? { ...row, a: event.target.value } : row))} />
              </div>
            ))}
            <div>
              <Button variant="ghost" onClick={() => set('faq', [...input.faq, { q: '', a: '' }])}>{t('detail.addFaq')}</Button>
            </div>
          </div>

          <SectionTitle title={t('detail.section.company')} hint={missing.length ? t('detail.legalMissing', { fields: missing.join(', ') }) : undefined} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('detail.companyName')}><Input value={input.company.name} onChange={event => setCompany('name', event.target.value)} /></Field>
            <Field label={t('detail.ceo')}><Input value={input.company.ceo} onChange={event => setCompany('ceo', event.target.value)} /></Field>
            <Field label={t('detail.bizNo')}><Input value={input.company.bizNo} onChange={event => setCompany('bizNo', event.target.value)} /></Field>
            <Field label={t('detail.mailOrderNo')}><Input value={input.company.mailOrderNo} onChange={event => setCompany('mailOrderNo', event.target.value)} /></Field>
            <Field label={t('detail.tel')}><Input value={input.company.tel} onChange={event => setCompany('tel', event.target.value)} /></Field>
            <Field label={t('detail.address')}><Input value={input.company.address} onChange={event => setCompany('address', event.target.value)} /></Field>
          </div>
        </Card>

        <div className="grid content-start gap-4">
          <Card className="!p-4">
            <SectionTitle title={t('detail.blocks')} hint={t('detail.blocksHint')} />
            <ol className="grid gap-2">
              {blocks.map(block => (
                <li key={block.key} className="rounded-lg border border-border-faint bg-white px-3 py-2">
                  <p className="text-[11px] font-semibold text-accent-deep">{block.no}. {block.title}</p>
                  <p className="mt-0.5 whitespace-pre-line text-xs leading-relaxed text-ink-muted">{block.body}</p>
                </li>
              ))}
            </ol>
            <div className="mt-3 flex flex-wrap gap-1.5">
              <Button onClick={() => void copyBlocks()}>{copied ? t('common.copied') : t('detail.copyAll')}</Button>
              <Button variant="ghost" onClick={download}>{t('detail.download')}</Button>
              {forbidden.length > 0 ? (
                <Badge tone="bad">{t('detail.forbiddenHit', { list: forbidden.map(item => item.word).join(', ') })}</Badge>
              ) : (
                <Badge tone="good">{t('detail.forbiddenClear')}</Badge>
              )}
            </div>
          </Card>

          <Card className="!p-4">
            <SectionTitle
              title={t('detail.preview')}
              hint={t('detail.previewHint')}
              action={(
                <Select value={view} onChange={event => setView(event.target.value as 'html' | 'source')}>
                  <option value="html">{t('detail.viewHtml')}</option>
                  <option value="source">{t('detail.viewSource')}</option>
                </Select>
              )}
            />
            {view === 'html' ? (
              <iframe
                title={t('detail.preview')}
                srcDoc={html}
                sandbox=""
                className="h-[560px] w-full rounded-lg border border-border bg-white"
              />
            ) : (
              <pre className="max-h-[560px] overflow-auto rounded-lg border border-border bg-surface-sunken p-3 text-[10px] leading-relaxed text-ink-muted">
                {html}
              </pre>
            )}
            <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">{t('detail.disclaimer')}</p>
          </Card>
        </div>
      </div>
    </div>
  );
}
