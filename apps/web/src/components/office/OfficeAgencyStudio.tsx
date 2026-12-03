// 구매대행 스튜디오 — what the agency pipeline needs, in one tab.
//
// 실시간 운영 answers "where is every order and how much money is tied up",
// 퍼널 진단 answers "which registered product stopped earning, and what did we
// change last time", then the three desk tools answer what comes next: what it
// costs and what to charge, the nine-block page, and the order sheet the
// forwarder accepts.
//
// The live half is the default because it is the screen that is opened every
// day. Only it talks to the server, and only on open / refresh / a click — the
// other three are calculators and never cost a Redis command.
import { useState } from 'react';
import type { AgencyOrder } from '@agent-room/shared';
import { AgencyLiveDashboard } from './AgencyLiveDashboard.js';
import { AgencyCsTools } from './AgencyCsTools.js';
import { AgencyMarginCalculator } from './AgencyMarginCalculator.js';
import { AgencyDetailPageBuilder } from './AgencyDetailPageBuilder.js';
import { AgencyForwarderExport } from './AgencyForwarderExport.js';
import { AgencyFunnelBoard } from './AgencyFunnelBoard.js';
import { KeywordLab } from './KeywordLab.js';
import { Card } from './ui.js';
import { useI18n, type MessageKey } from '../../i18n/index.js';

type AgencyTab = 'live' | 'funnel' | 'keyword' | 'margin' | 'detail' | 'forwarder';
type LiveView = 'orders' | 'cs';

const TABS: Array<{ key: AgencyTab; labelKey: MessageKey; hintKey: MessageKey }> = [
  { key: 'live', labelKey: 'agency.tab.live', hintKey: 'agency.hint.live' },
  { key: 'funnel', labelKey: 'agency.tab.funnel', hintKey: 'agency.hint.funnel' },
  { key: 'keyword', labelKey: 'agency.tab.keyword', hintKey: 'agency.hint.keyword' },
  { key: 'margin', labelKey: 'agency.tab.margin', hintKey: 'agency.hint.margin' },
  { key: 'detail', labelKey: 'agency.tab.detail', hintKey: 'agency.hint.detail' },
  { key: 'forwarder', labelKey: 'agency.tab.forwarder', hintKey: 'agency.hint.forwarder' },
];

/**
 * The forwarder sheet starts with what the order actually holds.
 *
 * Address, English name, unit price and weigh are not part of an order, so they
 * are left out instead of invented — the sheet's own validator lists them as
 * missing, which is the honest answer.
 */
export function forwarderSeedFromOrder(order: AgencyOrder): string {
  const header = ['주문번호', '수취인명', '연락처', '개인통관고유부호', '상품명', '옵션', '수량'].join('\t');
  const row = [
    order.orderCode,
    order.customerName,
    order.customerPhone,
    order.pccc,
    order.productName,
    order.optionName,
    String(order.quantity),
  ].join('\t');
  return `${header}\n${row}`;
}

export function OfficeAgencyStudio() {
  const { t } = useI18n();
  const [tab, setTab] = useState<AgencyTab>('live');
  const [liveView, setLiveView] = useState<LiveView>('orders');
  const [focusOrder, setFocusOrder] = useState<AgencyOrder | null>(null);
  const [forwarderSeed, setForwarderSeed] = useState<string | undefined>(undefined);
  const hintKey = TABS.find(item => item.key === tab)?.hintKey ?? 'agency.hint.live';

  return (
    <div className="grid gap-4">
      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('agency.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">{t(hintKey)}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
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
        {tab === 'live' ? (
          <div className="mt-3 flex flex-wrap items-center gap-1.5" role="tablist">
            {([
              { key: 'orders', labelKey: 'agency.live.sub.orders' },
              { key: 'cs', labelKey: 'agency.live.sub.cs' },
            ] as Array<{ key: LiveView; labelKey: MessageKey }>).map(item => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={liveView === item.key}
                onClick={() => setLiveView(item.key)}
                className={`rounded-full border px-3 py-1 text-[11px] font-semibold transition ${
                  liveView === item.key ? 'border-accent-deep bg-accent-tint text-accent-deep' : 'border-border bg-white text-ink-muted hover:text-ink'
                }`}
              >
                {t(item.labelKey)}
              </button>
            ))}
          </div>
        ) : null}
        <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">{t('agency.note')}</p>
      </Card>

      {tab === 'live' ? (
        liveView === 'orders' ? (
          <AgencyLiveDashboard
            onOpenCs={order => { setFocusOrder(order); setLiveView('cs'); }}
            onOpenForwarder={order => { setForwarderSeed(forwarderSeedFromOrder(order)); setTab('forwarder'); }}
          />
        ) : (
          <AgencyCsTools order={focusOrder} onClear={() => setFocusOrder(null)} />
        )
      ) : tab === 'funnel' ? (
        <AgencyFunnelBoard />
      ) : tab === 'keyword' ? (
        <KeywordLab />
      ) : tab === 'margin' ? (
        <AgencyMarginCalculator />
      ) : tab === 'detail' ? (
        <AgencyDetailPageBuilder />
      ) : (
        <AgencyForwarderExport key={forwarderSeed ?? 'blank'} initialSheet={forwarderSeed} />
      )}
    </div>
  );
}
