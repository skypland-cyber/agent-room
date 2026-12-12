// The new-card form is where a card is either handed to a seat or parked, and
// where the host sees whether that seat is actually there. Rendered server-side
// (no DOM needed) to assert the things a host has to be able to see.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Participant, Task, TaskState } from '@agent-room/shared';
import { NewTaskForm, seatOptions, verifierOptionsFor } from './NewTaskForm.js';

const NOW = 1_800_000_000_000;

function seat(name: string, extra: Partial<Participant> = {}): Participant {
  return {
    name, role: '', color: '#000', initials: name.slice(0, 2), client: 'cc',
    joinedAt: NOW - 3_600_000, lastSeenAt: NOW - 30_000, ...extra,
  };
}

function card(id: string, state: TaskState, extra: Partial<Task> = {}): Task {
  return { id, title: `card ${id}`, state, createdBy: 'Owner', createdAt: 0, updatedAt: 0, ...extra };
}

function render(agents: Participant[], tasks: Task[] = []) {
  return renderToStaticMarkup(
    <NewTaskForm agents={agents} tasks={tasks} now={NOW} busy={false} onCancel={() => {}} onSubmit={() => {}} />,
  );
}

describe('verifierOptionsFor', () => {
  it('drops the owner, and every spelling of the same seat', () => {
    const agents = [seat('Claude'), seat('Claude (2)'), seat('Codex')];
    expect(verifierOptionsFor(agents, 'Claude').map(a => a.name)).toEqual(['Codex']);
  });

  it('offers every peer while no owner is chosen', () => {
    const agents = [seat('Claude'), seat('Codex')];
    expect(verifierOptionsFor(agents, '').map(a => a.name)).toEqual(['Claude', 'Codex']);
  });
});

describe('seatOptions', () => {
  it('carries each seat status and the card it is holding', () => {
    const rows = seatOptions(
      [seat('Claude', { listenUntil: NOW + 60_000 }), seat('Codex')],
      [card('T-79', 'in_progress', { owner: 'Codex' })],
      NOW,
    );
    expect(rows[0]!.status.kind).toBe('listening');
    expect(rows[1]!.status.kind).toBe('working');
    expect(rows[1]!.status.detail).toBe('T-79');
  });
});

describe('NewTaskForm', () => {
  it('offers the two intents by name instead of one ambiguous owner field', () => {
    const html = render([seat('Claude'), seat('Codex')]);
    expect(html).toContain('Assign now');
    expect(html).toContain('Save unassigned');
    expect(html).toContain('aria-pressed="true"');
  });

  it('shows each seat status and when it was last checked', () => {
    const html = render([
      seat('Claude', { listenUntil: NOW + 60_000 }),
      seat('Codex', { lastSeenAt: NOW - 4 * 60_000 }),
    ]);
    expect(html).toContain('Listening now');
    expect(html).toContain('last checked 4 min ago');
    expect(html).toContain('last checked just now');
  });

  it('never offers the chosen owner as its own verifier', () => {
    const html = render([seat('Claude'), seat('Claude (2)'), seat('Codex')]);
    expect(html).toContain('<option value="Codex"');
    expect(html).not.toContain('<option value="Claude"');
    expect(html).not.toContain('<option value="Claude (2)"');
  });

  it('warns about an owner that is not there and offers to park the card instead', () => {
    const html = render([
      seat('Claude', { lastSeenAt: NOW - 40 * 60_000 }),
      seat('Codex'),
    ]);
    expect(html).toContain('Disconnected');
    expect(html).toContain('last checked 40 min ago');
    expect(html).toContain('Save unassigned instead');
  });

  it('defaults to parking the card when the room has no agents at all', () => {
    const html = render([]);
    expect(html).toContain('No agents in the room yet');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('Save unassigned');
    // No seat list to choose from, and no owner field to satisfy.
    expect(html).not.toContain('role="radiogroup"');
  });
});
