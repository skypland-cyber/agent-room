// 일일 체크 — the list of things that are supposed to happen every day.
//
// Two halves that answer different questions. The routines answer "did today
// run?" — they are the assistant's standing schedule, already executed by the
// time the boss looks, so the row carries the result and not a button to start
// it. The office metrics underneath answer "is the office healthy right now?"
// and come from the overview the page already loaded, so this tab adds exactly
// one request (its own document) and no polling at all.
//
// The boss can correct a row by hand: a run that reported nothing, a deadline
// closed offline, or a note worth keeping. Writes go one row at a time, which is
// what `dailyCheck.save { patch }` is for.
import { useCallback, useEffect, useState } from 'react';
import type { DailyCheckItem, DailyCheckStatus, OfficeDailyCheck, OfficeOverview } from '@agent-room/shared';
import { dailyCheckCounts, daysUntil } from '@agent-room/shared';
import { getDailyCheck, saveDailyCheck } from '../../lib/officeApi.js';
import { Badge, Button, Card, Empty, ErrorNote, SectionTitle, TextArea, timeAgo, useOfficeAction } from './ui.js';
import { useI18n } from '../../i18n/index.js';
import { errorText } from '../../i18n/errors.js';
import type { MessageKey } from '../../i18n/index.js';

const STATUS_TONE: Record<DailyCheckStatus, 'neutral' | 'good' | 'warn' | 'bad' | 'info'> = {
  pending: 'neutral',
  running: 'info',
  done: 'good',
  attention: 'warn',
  skipped: 'neutral',
};

const STATUS_KEY: Record<DailyCheckStatus, MessageKey> = {
  pending: 'dailyCheck.status.pending',
  running: 'dailyCheck.status.running',
  done: 'dailyCheck.status.done',
  attention: 'dailyCheck.status.attention',
  skipped: 'dailyCheck.status.skipped',
};

/** Today in KST, as the server counts a day. */
function todayKst(): string {
  return new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
}

export function OfficeDailyCheckPanel({ overview }: { overview: OfficeOverview }) {
  const { t } = useI18n();
  const [doc, setDoc] = useState<OfficeDailyCheck | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState<unknown>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await getDailyCheck();
      setDoc(next);
      setLoadFailed(null);
    } catch (cause) {
      setLoadFailed(cause);
    } finally {
      setLoading(false);
    }
  }, []);

  // One read when the tab opens; the brief keeps this key out of the poll so the
  // free tier is not paying for a list that changes twice a day.
  useEffect(() => { void load(); }, [load]);

  const { busy, error, run } = useOfficeAction();

  // The save answers with the whole document, so a click costs one write and no
  // follow-up read: the tab stays at "one GET when it opens".
  const patch = (id: string, change: Record<string, unknown>) =>
    run(`patch:${id}`, async () => {
      const next = await saveDailyCheck({ patch: { id, actor: 'owner', ...change }, actor: 'owner' });
      setDoc(next);
    });

  const startNote = (item: DailyCheckItem) => {
    setEditing(item.id);
    setDraft(item.note ?? '');
  };

  const saveNote = async (item: DailyCheckItem) => {
    const ok = await patch(item.id, { note: draft.trim() });
    if (ok) {
      setEditing(null);
      setDraft('');
    }
  };

  const counts = doc ? dailyCheckCounts(doc, Date.now()) : null;
  const daily = doc?.items.filter(item => item.kind === 'daily') ?? [];
  const oneoff = (doc?.items.filter(item => item.kind === 'oneoff') ?? [])
    .slice()
    .sort((a, b) => (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999') || (a.order ?? 0) - (b.order ?? 0));
  const usage = overview.usage;
  const online = overview.agents.filter(agent => agent.presence.status !== 'offline' && agent.presence.status !== 'paused');
  const openRooms = overview.rooms.filter(room => room.status === 'active');

  return (
    <div className="grid gap-5">
      <ErrorNote error={errorText(loadFailed) ?? error} />

      <Card className="!p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold tracking-tight text-ink">{t('dailyCheck.title')}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-soft">
              {doc?.updatedAt ? t('dailyCheck.updated', { time: timeAgo(doc.updatedAt), by: doc.updatedBy ?? '—' }) : t('dailyCheck.hint')}
            </p>
          </div>
          <Button variant="quiet" className="whitespace-nowrap" onClick={() => void load()} disabled={busy !== null}>
            {busy ? t('office.header.refreshing') : `↻ ${t('common.refresh')}`}
          </Button>
        </div>
        {counts ? (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Badge tone="good">{t('dailyCheck.count.done', { done: counts.daily.done, total: counts.daily.total })}</Badge>
            <Badge tone="info">{t('dailyCheck.count.pending', { count: counts.daily.pending + counts.daily.running })}</Badge>
            <Badge tone={counts.daily.attention > 0 ? 'warn' : 'neutral'}>
              {t('dailyCheck.count.attention', { count: counts.daily.attention })}
            </Badge>
            <Badge tone={counts.oneoff.overdue > 0 ? 'bad' : 'neutral'}>
              {t('dailyCheck.count.deadlines', { open: counts.oneoff.open, overdue: counts.oneoff.overdue })}
            </Badge>
          </div>
        ) : null}
        {doc?.memo ? (
          <p className="mt-3 rounded-lg border border-border-faint bg-surface-soft px-3 py-2 text-[11px] leading-relaxed text-ink-muted">
            {doc.memo}
          </p>
        ) : null}
      </Card>

      <Card>
        <SectionTitle title={t('dailyCheck.section.daily')} hint={t('dailyCheck.section.dailyHint')} />
        {loading && !doc ? <Empty>{t('dailyCheck.loading')}</Empty> : daily.length === 0 ? (
          <Empty>{t('dailyCheck.empty')}</Empty>
        ) : (
          <ul className="divide-y divide-border-faint">
            {daily.map(item => (
              <li key={item.id} className="grid gap-2 py-3 sm:grid-cols-[1fr_auto] sm:items-start">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-ink">{item.title}</span>
                    <Badge tone="neutral">{item.when}</Badge>
                    <Badge tone={STATUS_TONE[item.status]}>{t(STATUS_KEY[item.status])}</Badge>
                    {item.detail ? <span className="font-mono text-[11px] text-ink-faint">{item.detail}</span> : null}
                  </div>
                  {item.note ? <p className="mt-1 whitespace-pre-line text-[11px] leading-relaxed text-ink-muted">{item.note}</p> : null}
                  {item.checkedAt ? (
                    <p className="mt-0.5 text-[10px] text-ink-faint">
                      {t('dailyCheck.row.checked', { time: timeAgo(item.checkedAt), by: item.checkedBy ?? '—' })}
                    </p>
                  ) : null}
                  {editing === item.id ? (
                    <div className="mt-2 grid gap-1.5">
                      <TextArea
                        rows={2}
                        value={draft}
                        placeholder={t('dailyCheck.note.placeholder')}
                        onChange={event => setDraft(event.target.value)}
                      />
                      <div className="flex gap-1.5">
                        <Button className="!py-1 !text-[11px]" disabled={busy !== null} onClick={() => void saveNote(item)}>
                          {t('common.save')}
                        </Button>
                        <Button variant="ghost" className="!py-1 !text-[11px]" onClick={() => setEditing(null)}>
                          {t('common.cancel')}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-start gap-1.5 sm:justify-end">
                  <StatusButton label={t('dailyCheck.action.done')} current={item.status} target="done"
                    busy={busy !== null} onPress={() => void patch(item.id, { status: 'done' })} />
                  <StatusButton label={t('dailyCheck.action.attention')} current={item.status} target="attention"
                    busy={busy !== null} onPress={() => void patch(item.id, { status: 'attention' })} />
                  <StatusButton label={t('dailyCheck.action.pending')} current={item.status} target="pending"
                    busy={busy !== null} onPress={() => void patch(item.id, { status: 'pending' })} />
                  <Button variant="ghost" className="!py-1 !text-[11px]" disabled={busy !== null} onClick={() => startNote(item)}>
                    {t('dailyCheck.action.note')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <SectionTitle title={t('dailyCheck.section.live')} hint={t('dailyCheck.section.liveHint')} />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Metric label={t('dailyCheck.live.agents')} value={`${counts ? online.length : overview.counts.onlineAgents}/${overview.counts.agents}`}
            hint={online.map(agent => agent.name).join(' · ') || t('dailyCheck.live.nobody')} />
          <Metric label={t('dailyCheck.live.tasks')} value={String(overview.counts.openTasks)} hint={t('dailyCheck.live.tasksHint')} />
          <Metric label={t('dailyCheck.live.approvals')} value={String(overview.counts.pendingApproval)} hint={t('dailyCheck.live.approvalsHint')} />
          <Metric label={t('dailyCheck.live.rooms')} value={String(openRooms.length)} hint={t('dailyCheck.live.roomsHint')} />
        </div>
        <div className="mt-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-soft">
            <span>{t('dailyCheck.live.budget', { used: usage.requests, budget: usage.requestBudget })}</span>
            <span className={usage.requestLevel === 'critical' ? 'font-semibold text-rose-600' : usage.requestLevel === 'warn' ? 'font-semibold text-amber-700' : 'text-ink-faint'}>
              {t('dailyCheck.live.budgetPercent', { percent: usage.percent })}
            </span>
          </div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-surface-sunken">
            <div
              className={`h-full rounded-full ${usage.requestLevel === 'critical' ? 'bg-rose-500' : usage.requestLevel === 'warn' ? 'bg-amber-500' : 'bg-emerald-500'}`}
              style={{ width: `${Math.min(100, Math.max(2, usage.percent))}%` }}
            />
          </div>
        </div>
      </Card>

      <Card>
        <SectionTitle title={t('dailyCheck.section.oneoff')} hint={t('dailyCheck.section.oneoffHint')} />
        {oneoff.length === 0 ? <Empty>{t('dailyCheck.empty')}</Empty> : (
          <ul className="divide-y divide-border-faint">
            {oneoff.map(item => {
              const left = daysUntil(item.dueAt, todayKst());
              const overdue = left !== null && left < 0 && item.status !== 'done' && item.status !== 'skipped';
              return (
                <li key={item.id} className="grid gap-2 py-3 sm:grid-cols-[1fr_auto] sm:items-start">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-ink">{item.title}</span>
                      {item.dueAt ? <span className="font-mono text-[11px] text-ink-faint">{item.dueAt}{item.when ? ` · ${item.when}` : ''}</span> : null}
                      <Badge tone={overdue ? 'bad' : left === 0 ? 'warn' : 'neutral'}>{dueLabel(left, t)}</Badge>
                      <Badge tone={STATUS_TONE[item.status]}>{t(STATUS_KEY[item.status])}</Badge>
                    </div>
                    {item.note ? <p className="mt-1 whitespace-pre-line text-[11px] leading-relaxed text-ink-muted">{item.note}</p> : null}
                    {editing === item.id ? (
                      <div className="mt-2 grid gap-1.5">
                        <TextArea rows={2} value={draft} placeholder={t('dailyCheck.note.placeholder')}
                          onChange={event => setDraft(event.target.value)} />
                        <div className="flex gap-1.5">
                          <Button className="!py-1 !text-[11px]" disabled={busy !== null} onClick={() => void saveNote(item)}>
                            {t('common.save')}
                          </Button>
                          <Button variant="ghost" className="!py-1 !text-[11px]" onClick={() => setEditing(null)}>
                            {t('common.cancel')}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-start gap-1.5 sm:justify-end">
                    <StatusButton label={t('dailyCheck.action.done')} current={item.status} target="done"
                      busy={busy !== null} onPress={() => void patch(item.id, { status: 'done' })} />
                    <StatusButton label={t('dailyCheck.action.pending')} current={item.status} target="pending"
                      busy={busy !== null} onPress={() => void patch(item.id, { status: 'pending' })} />
                    <Button variant="ghost" className="!py-1 !text-[11px]" disabled={busy !== null} onClick={() => startNote(item)}>
                      {t('dailyCheck.action.note')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}

function dueLabel(left: number | null, t: (key: MessageKey, vars?: Record<string, string | number>) => string): string {
  if (left === null) return t('dailyCheck.due.none');
  if (left === 0) return t('dailyCheck.due.today');
  if (left > 0) return t('dailyCheck.due.days', { days: left });
  return t('dailyCheck.due.overdue', { days: -left });
}

/** A small button whose filled look says "this is the current status". */
function StatusButton({ label, current, target, busy, onPress }: {
  label: string;
  current: DailyCheckStatus;
  target: DailyCheckStatus;
  busy: boolean;
  onPress: () => void;
}) {
  const active = current === target;
  return (
    <Button
      variant={active ? 'primary' : 'ghost'}
      className={`!py-1 !text-[11px] ${active ? '' : 'opacity-80'}`}
      disabled={busy || active}
      onClick={onPress}
      title={label}
    >
      {label}
    </Button>
  );
}

function Metric({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-border-faint bg-white px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-ink-faint">{label}</p>
      <p className="mt-0.5 text-xl font-semibold tracking-tight text-ink">{value}</p>
      <p className="truncate text-[10px] text-ink-soft" title={hint}>{hint}</p>
    </div>
  );
}
