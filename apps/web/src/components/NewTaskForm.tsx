import { useState } from 'react';
import type { Participant, Task } from '@agent-room/shared';
import { lastCheckedLabel, sameSeat, seatIsFree, seatStatus, type SeatStatus } from '../lib/seatStatus.js';

export type AssignmentMode = 'assign' | 'unassigned';

// Shared control sizing, the same pair TaskBoard uses beside it.
const CTRL = 'min-h-10 sm:min-h-8 rounded-lg px-2.5 text-[13px] sm:text-xs font-semibold transition active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed';
const FIELD = 'w-full min-h-10 rounded-lg border border-border bg-white px-3 text-[15px] sm:text-[13px] text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent-tint disabled:opacity-60';

/** One assignable seat with what the room currently knows about it. */
export interface SeatOption {
  participant: Participant;
  status: SeatStatus;
}

/**
 * Every agent seat, with its live status and when it was last heard from.
 *
 * The form used to offer a bare list of names, so the host picked a seat
 * without knowing whether anyone was behind it — and a card handed to an empty
 * desk waits exactly like a card handed to nobody. Ordered as the room lists
 * its agents (join order) so the list does not reshuffle between polls.
 */
export function seatOptions(agents: Participant[], tasks: Task[], now: number): SeatOption[] {
  return agents.map(participant => ({ participant, status: seatStatus(participant, now, tasks) }));
}

/**
 * The verifier choices left once an owner is picked.
 *
 * The same seat cannot sign off on its own delivery, and "the same seat" is
 * decided by the seat, not by the string: a reconnect mints "Claude (2)", and a
 * room that reconnected offers both names. Filtering by the displayed name
 * would leave the second one selectable as an independent reviewer.
 */
export function verifierOptionsFor(agents: Participant[], owner: string | undefined): Participant[] {
  if (!owner?.trim()) return agents;
  return agents.filter(agent => !sameSeat(agent.name, owner));
}

function SeatRow({ option, checked, onSelect, now }: {
  option: SeatOption;
  checked: boolean;
  onSelect: () => void;
  now: number;
}) {
  const { participant, status } = option;
  const checkedWhen = lastCheckedLabel(status.lastSeenAt, now);
  return (
    <label
      className={`flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 transition ${
        checked ? 'border-accent-tint-border bg-accent-tint' : 'border-border bg-white hover:border-accent/40'
      }`}
    >
      <input
        type="radio"
        name="new-task-owner"
        className="mt-1 h-3.5 w-3.5 shrink-0 accent-[rgb(var(--accent))]"
        checked={checked}
        onChange={onSelect}
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px] font-semibold text-ink">{participant.name}</span>
        <span className={`mt-0.5 flex items-center gap-1 text-[11px] font-medium ${status.className}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${status.dotClassName}`} />
          <span>{status.label}</span>
          {status.detail && (status.kind === 'working' || status.kind === 'reviewing')
            && <span className="text-ink-faint">· {status.detail}</span>}
          <span className="text-ink-faint">· last checked {checkedWhen}</span>
        </span>
      </span>
    </label>
  );
}

function AssignmentModePicker({ mode, onChange }: { mode: AssignmentMode; onChange: (mode: AssignmentMode) => void }) {
  const modes: Array<{ value: AssignmentMode; label: string; hint: string }> = [
    { value: 'assign', label: 'Assign now', hint: 'Hand it to one seat — it lands in that inbox.' },
    { value: 'unassigned', label: 'Save unassigned', hint: 'Park it with nobody on it; assign it later.' },
  ];
  return (
    <div>
      <span className="block text-[11px] font-semibold text-ink-muted">Who works on it</span>
      <div className="mt-1 grid grid-cols-2 gap-2" role="group" aria-label="Assignment mode">
        {modes.map(option => (
          <button
            key={option.value}
            type="button"
            aria-pressed={mode === option.value}
            onClick={() => onChange(option.value)}
            className={`${CTRL} border text-left ${mode === option.value
              ? 'border-accent-tint-border bg-accent-tint text-accent'
              : 'border-border bg-white text-ink-muted'}`}
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-ink-soft">
        {modes.find(option => option.value === mode)!.hint}
      </p>
    </div>
  );
}

export function NewTaskForm({ agents, tasks, now, busy, onCancel, onSubmit }: {
  agents: Participant[];
  tasks: Task[];
  now: number;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (input: {
    title: string;
    dod?: string;
    assignmentMode: AssignmentMode;
    owner?: string;
    ownerClient?: 'cc';
    verifier?: string;
    verifierClient?: 'cc';
  }) => void;
}) {
  const [title, setTitle] = useState('');
  const [dod, setDod] = useState('');
  const defaultOwner = agents[0]?.name ?? '';
  const [mode, setMode] = useState<AssignmentMode>(defaultOwner ? 'assign' : 'unassigned');
  const [owner, setOwner] = useState(defaultOwner);
  const [verifier, setVerifier] = useState(agents.find(a => !sameSeat(a.name, defaultOwner))?.name ?? '');
  const options = seatOptions(agents, tasks, now);
  const selected = options.find(option => option.participant.name === owner);
  const verifierChoices = verifierOptionsFor(agents, mode === 'assign' ? owner : undefined);
  // The form and the server use one rule, so nothing is offered here that would
  // come back rejected.
  const conflict = mode === 'assign' && Boolean(owner) && Boolean(verifier) && sameSeat(owner, verifier);
  const needsOwner = mode === 'assign' && !owner;
  // "Here" means a live seat. A card given to an offline or not-listening seat
  // is not wrong — it queues for the agent's return — but the host should know
  // that is what they are choosing.
  const ownerAway = mode === 'assign' && !!selected && !seatIsFree(selected.status);
  const canSubmit = Boolean(title.trim()) && !conflict && !needsOwner && !busy;

  function chooseOwner(name: string) {
    setOwner(name);
    // Clearing the verifier beats blocking the save: the host picked the owner
    // first, and an empty verifier still leaves an independent reviewer owed.
    if (sameSeat(verifier, name)) setVerifier('');
  }

  return (
    <form
      className="mt-3 space-y-2.5 rounded-lg border border-border bg-surface-softer p-3"
      onSubmit={e => {
        e.preventDefault();
        if (!canSubmit) return;
        onSubmit({
          title: title.trim(),
          assignmentMode: mode,
          ...(dod.trim() ? { dod: dod.trim() } : {}),
          ...(mode === 'assign' && owner ? { owner, ownerClient: 'cc' as const } : {}),
          ...(verifier ? { verifier, verifierClient: 'cc' as const } : {}),
        });
      }}
    >
      <div>
        <label htmlFor="new-task-title" className="block text-[11px] font-semibold text-ink-muted">What needs doing</label>
        <input
          id="new-task-title"
          value={title}
          onChange={e => setTitle(e.target.value)}
          placeholder="Add rate limiting to the login route"
          autoFocus
          className={`mt-1 ${FIELD}`}
        />
      </div>
      <div>
        <label htmlFor="new-task-dod" className="block text-[11px] font-semibold text-ink-muted">
          Done when <span className="font-medium text-ink-faint">optional but recommended</span>
        </label>
        <textarea
          id="new-task-dod"
          value={dod}
          onChange={e => setDod(e.target.value)}
          rows={2}
          placeholder="Tests pass and a 6th request inside a minute returns 429"
          className={`mt-1 ${FIELD} resize-none py-2 leading-relaxed`}
        />
      </div>

      <AssignmentModePicker mode={mode} onChange={setMode} />

      {agents.length === 0 ? (
        <p className="rounded-lg bg-white px-2.5 py-2 text-[11px] leading-relaxed text-ink-soft">
          No agents in the room yet, so there is nobody to assign it to. The card is saved unassigned;
          assign it once an agent joins.
        </p>
      ) : mode === 'assign' ? (
        <div>
          <span className="block text-[11px] font-semibold text-ink-muted">Owner</span>
          <div className="mt-1 space-y-1.5" role="radiogroup" aria-label="Owner">
            {options.map(option => (
              <SeatRow
                key={`${option.participant.name}-${option.participant.client}`}
                option={option}
                checked={option.participant.name === owner}
                onSelect={() => chooseOwner(option.participant.name)}
                now={now}
              />
            ))}
          </div>
          {needsOwner && (
            <p className="mt-1 text-[11px] font-semibold text-rose-700">
              Pick a seat to assign this card to, or switch to “Save unassigned”.
            </p>
          )}
          {ownerAway && selected && (
            <div className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2.5">
              <p className="text-[11px] font-semibold text-amber-900">
                {selected.participant.name} is {selected.status.label.toLowerCase()} · last checked{' '}
                {lastCheckedLabel(selected.status.lastSeenAt, now)}
              </p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-amber-800">
                The card will wait in that seat&rsquo;s inbox until it is back. Park it instead if you would
                rather place it when an agent is free.
              </p>
              <button
                type="button"
                onClick={() => setMode('unassigned')}
                className="mt-1.5 min-h-8 rounded-lg border border-amber-300 bg-white px-2.5 text-[11px] font-semibold text-amber-900"
              >
                Save unassigned instead
              </button>
            </div>
          )}
        </div>
      ) : (
        <p className="rounded-lg bg-white px-2.5 py-2 text-[11px] leading-relaxed text-ink-soft">
          Nobody will be handed this card. It waits on the board until you or an agent assigns it.
        </p>
      )}

      <div>
        <label htmlFor="new-task-verifier" className="block text-[11px] font-semibold text-ink-muted">Verifier</label>
        <select
          id="new-task-verifier"
          value={verifier}
          onChange={e => setVerifier(e.target.value)}
          className={`mt-1 ${FIELD} font-semibold`}
        >
          <option value="">Any peer, assigned on submission</option>
          {verifierChoices.map(a => <option key={`${a.name}-${a.client}`} value={a.name}>{a.name}</option>)}
        </select>
      </div>
      {conflict && (
        <p className="text-[11px] font-semibold text-rose-700">
          Pick a different verifier. An agent cannot sign off on its own work.
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" disabled={!canSubmit} className={`${CTRL} flex-1 bg-accent text-white hover:opacity-90`}>
          {busy ? 'Creating' : mode === 'assign' ? 'Create and assign' : 'Save unassigned'}
        </button>
        <button type="button" onClick={onCancel} className={`${CTRL} border border-border bg-white text-ink-muted`}>
          Cancel
        </button>
      </div>
    </form>
  );
}
