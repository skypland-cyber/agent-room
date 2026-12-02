// 구매대행 스튜디오 — the three tools the agency pipeline needs before a product
// can be registered: what it costs and what to charge, the nine-block page, and
// the order sheet the forwarder accepts.
//
// One tab, three sub-tabs, no server call: these are calculators and generators,
// so the free Redis tier is not spent on a page that is used at a desk.
import { useState } from 'react';
import { AgencyMarginCalculator } from './AgencyMarginCalculator.js';
import { AgencyDetailPageBuilder } from './AgencyDetailPageBuilder.js';
import { AgencyForwarderExport } from './AgencyForwarderExport.js';
import { Card } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';

type AgencyTab = 'margin' | 'detail' | 'forwarder';

const TABS: Array<{ key: AgencyTab; labelKey: MessageKey; hintKey: MessageKey }> = [
  { key: 'margin', labelKey: 'agency.tab.margin', hintKey: 'agency.hint.margin' },
  { key: 'detail', labelKey: 'agency.tab.detail', hintKey: 'agency.hint.detail' },
  { key: 'forwarder', labelKey: 'agency.tab.forwarder', hintKey: 'agency.hint.forwarder' },
];

export function OfficeAgencyStudio() {
  const { t } = useI18n();
  const [tab, setTab] = useState<AgencyTab>('margin');
  const hintKey = TABS.find(item => item.key === tab)?.hintKey ?? 'agency.hint.margin';

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('agency.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t(hintKey)}</p>
          </div>
          <div className="flex gap-1.5">
            {TABS.map(item => (
              <button
                key={item.key}
                type="button"
                onClick={() => setTab(item.key)}
                className={`whitespace-nowrap rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                  tab === item.key ? 'border-ink bg-ink text-white' : 'border-border bg-white text-ink-muted hover:text-ink'
                }`}
              >
                {t(item.labelKey)}
              </button>
            ))}
          </div>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">{t('agency.note')}</p>
      </Card>

      {tab === 'margin' ? <AgencyMarginCalculator /> : tab === 'detail' ? <AgencyDetailPageBuilder /> : <AgencyForwarderExport />}
    </div>
  );
}
