// The 빠른회의 card over the team chat composer: who is taking part, who has
// spoken in the current round, who is online, the countdown, and the boss's two
// always-available exits — "지금 바로 결론 내기" and "취소".
//
// Everything shown is the server's state (QuickMeeting + the room roster). An
// AI that has not spoken is shown as waiting exactly until its entry says
// skipped; the card never guesses a result or an opinion.
import { useState } from 'react';
import type { OfficeAgentView, OfficeChatRoom, QuickMeeting } from '@agent-room/shared';
import { officeNamesMatch, quickMeetingParticipants } from '@agent-room/shared';
import { useI18n } from '../../i18n/index.js';

function countdown(deadlineAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((deadlineAt - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** A participant reads as online if its room listen lease is live or its office desk is fresh. */
export function quickMeetingSeatOnline(
  name: string,
  room: OfficeChatRoom | null,
  agents: OfficeAgentView[],
): boolean {
  const seat = room?.participants.find(person => officeNamesMatch(person.name, name));
  if (seat?.online) return true;
  const agent = agents.find(row => officeNamesMatch(row.name, name));
  if (!agent || !agent.enabled || agent.paused) return false;
  return agent.presence.status !== 'offline' && agent.presence.status !== 'paused';
}

export interface QuickMeetingCardProps {
  meeting: QuickMeeting;
  room: OfficeChatRoom | null;
  agents: OfficeAgentView[];
  now: number;
  busy: 'conclude' | 'cancel' | null;
  error: string | null;
  onConclude: () => void;
  onCancel: () => void;
  onDismiss?: () => void;
}

export function QuickMeetingCard({ meeting, room, agents, now, busy, error, onConclude, onCancel, onDismiss }: QuickMeetingCardProps) {
  const { t } = useI18n();

  if (meeting.status === 'concluded') {
    return (
      <section aria-label={t('qm.title')} className="mx-2 mb-1.5 flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[10px]">
        <span aria-hidden="true">✅</span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold text-ink">{t('qm.concluded')} · {meeting.topic}</p>
          <p className="text-[9px] text-ink-soft">{t('qm.concludedBy', { name: meeting.concludedBy ?? meeting.conclusionAgent })}</p>
        </div>
        {onDismiss ? (
          <button type="button" onClick={onDismiss} className="shrink-0 rounded-full border border-emerald-200 bg-white px-2 py-1 text-[9px] font-semibold text-emerald-800">
            {t('qm.dismiss')}
          </button>
        ) : null}
      </section>
    );
  }

  if (meeting.status === 'cancelled') {
    return (
      <section aria-label={t('qm.title')} className="mx-2 mb-1.5 flex items-center gap-1.5 rounded-xl border border-border bg-surface-sunken px-2.5 py-1.5 text-[10px]">
        <span aria-hidden="true">⛔</span>
        <p className="min-w-0 flex-1 truncate font-semibold text-ink-muted">{t('qm.cancelled')} · {meeting.topic}</p>
        {onDismiss ? (
          <button type="button" onClick={onDismiss} className="shrink-0 rounded-full border border-border bg-white px-2 py-1 text-[9px] font-semibold text-ink-muted">
            {t('qm.dismiss')}
          </button>
        ) : null}
      </section>
    );
  }

  const people = quickMeetingParticipants(meeting);
  const deadlineAt = meeting.phase === 'conclusion' ? meeting.conclusionDeadlineAt : meeting.roundDeadlineAt;
  const phaseLabel = meeting.phase === 'discussion'
    ? t('qm.round', { round: meeting.round, rounds: meeting.rounds })
    : meeting.awaitingOwner ? t('qm.phase.awaiting') : t('qm.phase.conclusion');
  const spoke = people.filter(person => person.current === 'spoke').length;

  return (
    <section aria-label={t('qm.title')} className="mx-2 mb-1.5 rounded-xl border border-violet-200 bg-violet-50/70 px-2.5 py-2 text-[10px]">
      <header className="flex flex-wrap items-center gap-1.5">
        <span aria-hidden="true" className="text-xs">⚡</span>
        <span className="shrink-0 rounded-full bg-violet-600 px-1.5 py-0.5 text-[9px] font-bold text-white">{t('qm.title')}</span>
        <h3 className="min-w-0 flex-1 break-words text-[11px] font-semibold leading-snug text-ink">{meeting.topic}</h3>
        <span className="shrink-0 rounded-full bg-white px-1.5 py-0.5 text-[9px] font-semibold text-violet-700 ring-1 ring-violet-200">{phaseLabel}</span>
      </header>
      <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[9px] text-violet-900/80">
        <span>{t('qm.conclusionAgent', { name: meeting.conclusionAgent })}</span>
        {meeting.phase === 'discussion' ? (
          <span>{t('qm.roundNote', { round: meeting.round, spoke, total: people.length })}</span>
        ) : null}
        {deadlineAt ? <span className="tabular-nums">{t('qm.remaining', { time: countdown(deadlineAt, now) })}</span> : null}
      </p>
      {meeting.awaitingOwner ? (
        <p className="mt-1 rounded bg-amber-50 px-1.5 py-1 text-[10px] leading-relaxed text-amber-900 ring-1 ring-amber-200">{t('qm.needsOwner')}</p>
      ) : null}
      <ul className="mt-1.5 flex flex-wrap gap-1" aria-label={t('qm.participants')}>
        {people.map(person => {
          const online = quickMeetingSeatOnline(person.name, room, agents);
          const writing = meeting.phase === 'conclusion' && person.isConclusionAgent && !meeting.awaitingOwner;
          const statusKey = writing ? 'qm.phase.conclusion'
            : person.current === 'spoke' ? 'qm.status.spoke'
              : person.current === 'skipped' ? 'qm.status.skipped' : 'qm.status.pending';
          const tone = person.current === 'spoke' || writing
            ? 'border-emerald-200 bg-white'
            : person.current === 'skipped'
              ? 'border-border bg-white/60'
              : 'border-violet-200 bg-white';
          return (
            <li key={person.name} className={`flex max-w-full items-center gap-1 rounded-full border px-1.5 py-0.5 ${tone}`}>
              <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${online ? 'bg-emerald-500' : 'bg-slate-300'}`} />
              <span className="max-w-[7rem] truncate font-semibold text-ink">{person.name}</span>
              {person.isConclusionAgent ? <span aria-hidden="true" title={t('qm.conclusionAgent', { name: person.name })}>✍️</span> : null}
              <span className="shrink-0 text-[9px] text-ink-soft">{t(statusKey)}</span>
              <span className="sr-only">{online ? t('qm.online') : t('qm.offline')}</span>
            </li>
          );
        })}
      </ul>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={onConclude}
          disabled={busy !== null}
          className="rounded-lg bg-violet-600 px-2.5 py-1.5 text-[10px] font-semibold text-white transition hover:bg-violet-700 disabled:opacity-50"
        >
          {busy === 'conclude' ? t('qm.concluding') : t('qm.concludeNow')}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy !== null}
          className="rounded-lg border border-violet-200 bg-white px-2.5 py-1.5 text-[10px] font-semibold text-violet-800 transition hover:bg-violet-50 disabled:opacity-50"
        >
          {busy === 'cancel' ? t('qm.cancelling') : t('qm.cancel')}
        </button>
      </div>
      {error ? <p role="alert" className="mt-1 rounded bg-rose-50 px-1.5 py-1 text-[10px] text-rose-700">{error}</p> : null}
    </section>
  );
}

export interface QuickMeetingStartFormProps {
  busy: boolean;
  error: string | null;
  onSubmit: (topic: string, rounds: 1 | 2) => void;
  onClose: () => void;
}

/** The dedicated 빠른회의 button's small form — the same start as typing the line. */
export function QuickMeetingStartForm({ busy, error, onSubmit, onClose }: QuickMeetingStartFormProps) {
  const { t } = useI18n();
  const [topic, setTopic] = useState('');
  const [rounds, setRounds] = useState<1 | 2>(2);
  const [localError, setLocalError] = useState<string | null>(null);

  return (
    <form
      aria-label={t('qm.form.title')}
      className="border-t border-violet-200 bg-violet-50/60 p-2"
      onSubmit={event => {
        event.preventDefault();
        const trimmed = topic.trim();
        if (!trimmed) { setLocalError(t('qm.form.empty')); return; }
        setLocalError(null);
        onSubmit(trimmed, rounds);
      }}
    >
      <div className="flex items-center gap-1.5">
        <p className="min-w-0 flex-1 truncate text-[11px] font-semibold text-ink">⚡ {t('qm.form.title')}</p>
        <button type="button" onClick={onClose} disabled={busy} className="shrink-0 rounded-full px-2 py-0.5 text-[10px] text-ink-soft">
          {t('qm.form.close')}
        </button>
      </div>
      <p className="mt-0.5 text-[9px] leading-relaxed text-ink-soft">{t('qm.form.hint')}</p>
      <label className="mt-1.5 block text-[10px] font-semibold text-ink-muted">
        {t('qm.form.topic')}
        <input
          value={topic}
          onChange={event => setTopic(event.target.value)}
          maxLength={200}
          placeholder={t('qm.form.topicPlaceholder')}
          aria-label={t('qm.form.topic')}
          className="mt-1 w-full rounded-lg border border-violet-200 bg-white px-2 py-2 text-[11px] text-ink outline-none placeholder:text-ink-faint focus:border-violet-500"
        />
      </label>
      <fieldset className="mt-1.5">
        <legend className="text-[10px] font-semibold text-ink-muted">{t('qm.form.rounds')}</legend>
        <div className="mt-1 flex flex-wrap gap-1">
          {([1, 2] as const).map(value => (
            <label
              key={value}
              className={`flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-1.5 text-[10px] ${
                rounds === value ? 'border-violet-500 bg-white font-semibold text-violet-800' : 'border-violet-200 bg-white/60 text-ink-muted'
              }`}
            >
              <input
                type="radio"
                name="qm-rounds"
                checked={rounds === value}
                onChange={() => setRounds(value)}
                className="accent-violet-600"
              />
              {t(value === 1 ? 'qm.form.round1' : 'qm.form.round2')}
            </label>
          ))}
        </div>
      </fieldset>
      <p className="mt-1 text-[9px] leading-relaxed text-ink-soft">{t('qm.form.conclusion')}</p>
      {localError || error ? (
        <p role="alert" className="mt-1 rounded bg-rose-50 px-2 py-1 text-[10px] text-rose-700">{localError || error}</p>
      ) : null}
      <div className="mt-2 flex gap-1.5">
        <button
          type="submit"
          disabled={busy}
          className="min-w-0 flex-1 rounded-lg bg-violet-600 px-2.5 py-2 text-[11px] font-semibold text-white transition hover:bg-violet-700 disabled:opacity-50"
        >
          {busy ? t('qm.form.starting') : t('qm.form.start')}
        </button>
      </div>
    </form>
  );
}
