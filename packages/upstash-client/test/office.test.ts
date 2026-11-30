// The office store against the in-memory Redis: documents that must survive the
// rooms they describe, an audit log that keeps its newest rows, quotas that
// count the right day, and a backup that restores what it exported.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from './fakeRedis.js';
import {
  addProjectGuideline,
  addProjectMemory,
  agentCapacity,
  appendAudit,
  archiveRoom,
  bumpAgentTask,
  bumpUsage,
  createProject,
  createTemplate,
  deleteAgent,
  deleteProjectMemory,
  exportOffice,
  findAgentByName,
  findAgentForRoomName,
  getOfficeSettings,
  importOffice,
  listAgents,
  listArchives,
  listHeartbeats,
  listProjects,
  listTemplates,
  mutateProject,
  readAudit,
  readAgentUsage,
  readHeartbeat,
  readUsage,
  recordAgentHeartbeat,
  HEARTBEAT_THROTTLE_MS,
  registerOfficeRoom,
  listOfficeRooms,
  saveOfficeSettings,
  searchArchives,
  upsertAgent,
} from '../src/office.js';
import { createClient } from '../src/client.js';
import type { UpstashClient } from '../src/client.js';
import { kstDay } from '@agent-room/shared';

let fake: FakeRedis;
let client: UpstashClient;
const now = 1_800_000_000_000;

beforeEach(() => {
  fake = installFakeRedis();
  client = createClient({ url: 'https://example.upstash.io', token: 't' });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AI staff', () => {
  it('creates, renames and deletes without leaving a stale name behind', async () => {
    const created = await upsertAgent(client, {
      name: 'Qwen', role: 'Copywriter', tags: ['copy'], dailyTaskLimit: 3, requiresApproval: false, paused: false, enabled: true,
    }, 'owner', now);
    expect(created.id).toMatch(/^ag_/);
    expect((await findAgentByName(client, 'qwen'))?.id).toBe(created.id);

    await upsertAgent(client, { ...created, name: 'Qwen2' }, 'owner', now + 1000);
    expect(await findAgentByName(client, 'Qwen')).toBeNull();
    expect((await findAgentByName(client, 'Qwen2'))?.id).toBe(created.id);
    expect((await listAgents(client))[0]!.name).toBe('Qwen2');

    expect(await deleteAgent(client, created.id)).toBe(true);
    expect(await listAgents(client)).toHaveLength(0);
    expect(await findAgentByName(client, 'Qwen2')).toBeNull();
  });

  it('refuses a duplicate name', async () => {
    await upsertAgent(client, { name: 'Qwen', role: 'x' }, 'owner', now);
    await expect(upsertAgent(client, { name: 'qwen', role: 'y' }, 'owner', now)).rejects.toThrow(/already exists/i);
  });

  it('throttles heartbeats and mirrors the stamp onto the roster entry', async () => {
    const agent = await upsertAgent(client, { name: 'Qwen', role: 'x' }, 'owner', now);
    const first = await recordAgentHeartbeat(client, { name: 'Qwen', roomCode: 'AAA-111-222', at: now });
    expect(first).toEqual({ recorded: true, agentId: agent.id });
    const second = await recordAgentHeartbeat(client, { name: 'Qwen', roomCode: 'AAA-111-222', at: now + 5_000 });
    expect(second.recorded).toBe(false);
    // One write per window: the roster copy is refreshed, not rewritten on every poll.
    const roster = (await listAgents(client))[0]!;
    expect(roster.lastHeartbeatAt).toBe(now);
    expect(roster.lastHeartbeatRoom).toBe('AAA-111-222');
    // The window is the stamp's own throttle, so the next write is one throttle
    // later — not one poll later.
    const later = await recordAgentHeartbeat(client, {
      name: 'Qwen', roomCode: 'BBB-111-222', at: now + HEARTBEAT_THROTTLE_MS + 1_000,
    });
    expect(later.recorded).toBe(true);
    expect((await listHeartbeats(client, ['qwen'])).qwen?.roomCode).toBe('BBB-111-222');
    expect((await readHeartbeat(client, 'Qwen'))?.at).toBe(now + HEARTBEAT_THROTTLE_MS + 1_000);
  });

  it('records who is driving the seat, defaulting to an outside client', async () => {
    // Nothing said: an ordinary MCP client, which is what almost every seat is.
    await recordAgentHeartbeat(client, { name: 'Qwen', roomCode: 'AAA-111-222', at: now });
    expect((await readHeartbeat(client, 'Qwen'))?.connectionMode).toBe('external');

    // The boss's own runner says so, and the next stamp carries it too.
    await recordAgentHeartbeat(client, { name: 'Qwen', at: now + 31_000, throttleMs: 0, connectionMode: 'delegated' });
    expect((await readHeartbeat(client, 'Qwen'))?.connectionMode).toBe('delegated');

    // A client that sends a nonsense value is read as an outside client, not stored as-is.
    await recordAgentHeartbeat(client, { name: 'Qwen', at: now + 62_000, throttleMs: 0, connectionMode: 'sideways' as never });
    expect((await readHeartbeat(client, 'Qwen'))?.connectionMode).toBe('external');
  });

  // Two sessions under one name do the same task twice. Counting them must not
  // cost a key or a command: the stamp the seat already writes carries the map,
  // and an entry falls out when it stops being heard from.
  it('counts the sessions polling under one name, and a new one is not throttled away', async () => {
    const first = await recordAgentHeartbeat(client, { name: 'Qwen', at: now, sessionId: 's_a' });
    expect(first.sessions).toBeUndefined();
    expect((await readHeartbeat(client, 'Qwen'))?.sessions).toEqual({ s_a: now });

    // Ten seconds later — inside the two-minute window, where a poll writes
    // nothing. A session the stamp has never seen must still land, or the
    // second window that is the whole point is invisible.
    const second = await recordAgentHeartbeat(client, { name: 'Qwen', at: now + 10_000, sessionId: 's_b' });
    expect(second.sessions).toBe(2);
    expect((await readHeartbeat(client, 'Qwen'))?.sessions).toEqual({ s_a: now, s_b: now + 10_000 });

    // The same session again stays one, and is not throttled into silence either.
    const same = await recordAgentHeartbeat(client, { name: 'Qwen', at: now + 20_000, sessionId: 's_a' });
    expect(same.sessions).toBeUndefined();
    expect(Object.keys((await readHeartbeat(client, 'Qwen'))?.sessions ?? {}).sort()).toEqual(['s_a', 's_b']);

    // A session quiet past the live window is forgotten, not counted forever.
    const later = await recordAgentHeartbeat(client, {
      name: 'Qwen', at: now + 7 * 60_000, throttleMs: 0, sessionId: 's_a',
    });
    expect(later.sessions).toBeUndefined();
    expect((await readHeartbeat(client, 'Qwen'))?.sessions).toEqual({ s_a: now + 7 * 60_000 });

    // A caller that says nothing about sessions leaves the stamp's own answer
    // alone (it is not evidence of a second session), and a stamp from before
    // the field existed reads the same way.
    await recordAgentHeartbeat(client, { name: 'Qwen', at: now + 8 * 60_000, throttleMs: 0 });
    expect(Object.keys((await readHeartbeat(client, 'Qwen'))?.sessions ?? {})).toEqual(['s_a']);
  });

  it('does not register an unknown seat unless asked', async () => {
    await recordAgentHeartbeat(client, { name: 'Stranger', at: now });
    expect(await listAgents(client)).toHaveLength(0);
    expect(await readHeartbeat(client, 'stranger')).not.toBeNull();
    await recordAgentHeartbeat(client, { name: 'Discovered', at: now, registerIfUnknown: true });
    const discovered = await findAgentByName(client, 'Discovered');
    expect(discovered?.paused).toBe(true);
  });

  // The bug this regresses: an agent that rejoined a room was renamed
  // "Gemini (2)" and a manager entered as "망고 (총괄 매니저)". Neither name is
  // on the roster, so the dashboard's read of the roster name found no stamp
  // and drew a working agent as offline.
  it('folds a room name onto the roster entry it belongs to', async () => {
    const gemini = await upsertAgent(client, { name: 'Gemini', role: 'Research' }, 'owner', now);
    const recorded = await recordAgentHeartbeat(client, { name: 'Gemini (2)', roomCode: 'ABC-DEF-GHJ', at: now });
    expect(recorded).toEqual({ recorded: true, agentId: gemini.id });
    // The dashboard reads the roster name; the seat polls under the room name.
    expect((await listHeartbeats(client, ['Gemini'])).gemini?.roomCode).toBe('ABC-DEF-GHJ');
    expect((await readHeartbeat(client, 'Gemini (2)'))?.at).toBe(now);
    const roster = (await listAgents(client))[0]!;
    expect(roster.lastHeartbeatAt).toBe(now);
    expect(roster.lastHeartbeatRoom).toBe('ABC-DEF-GHJ');
    // Still one write per window: the decorated name's own key carries the throttle.
    expect((await recordAgentHeartbeat(client, { name: 'Gemini (2)', at: now + 5_000 })).recorded).toBe(false);
  });

  it('folds a role label onto the roster entry', async () => {
    const mango = await upsertAgent(client, { name: '망고', role: '총괄 오케스트레이터' }, 'owner', now);
    const recorded = await recordAgentHeartbeat(client, { name: '망고 (총괄 매니저)', at: now });
    expect(recorded.agentId).toBe(mango.id);
    expect((await listHeartbeats(client, ['망고'])).망고?.at).toBe(now);
  });

  it('prefers a roster entry that really carries the brackets', async () => {
    const plain = await upsertAgent(client, { name: 'Claude', role: 'Review' }, 'owner', now);
    const dev = await upsertAgent(client, { name: 'Claude (dev)', role: 'Implementation' }, 'owner', now);
    expect((await recordAgentHeartbeat(client, { name: 'Claude (dev)', at: now })).agentId).toBe(dev.id);
    expect((await recordAgentHeartbeat(client, { name: 'Claude (2)', at: now })).agentId).toBe(plain.id);
    expect((await findAgentForRoomName(client, 'Nobody (4)'))).toBeNull();
  });

  it('registers a discovered seat under its plain name, not its suffix', async () => {
    await recordAgentHeartbeat(client, { name: 'Qwen (2)', at: now, registerIfUnknown: true });
    const staff = await listAgents(client);
    expect(staff.map(row => row.name)).toEqual(['Qwen']);
    expect((await listHeartbeats(client, ['Qwen'])).qwen?.at).toBe(now);
  });
});

describe('projects', () => {
  it('keeps memory and guidelines, and edits/deletes them in place', async () => {
    const project = await createProject(client, { name: 'Acme rebrand', description: 'Q1' }, 'owner', now);
    const { entry } = await addProjectMemory(client, project.id, { title: 'Tone', body: 'Always polite', tags: ['tone'], pinned: true }, 'owner', now);
    const { guideline } = await addProjectGuideline(client, project.id, { title: 'Print', body: 'CMYK only' }, 'owner', now);
    const updated = await mutateProject(client, project.id, current => ({
      ...current,
      memory: current.memory.map(memory => memory.id === entry.id ? { ...memory, body: 'Always polite, never formal' } : memory),
    }));
    expect(updated.memory[0]!.body).toContain('never formal');
    expect(updated.guidelines[0]!.body).toBe('CMYK only');
    const afterDelete = await deleteProjectMemory(client, project.id, entry.id, now);
    expect(afterDelete.memory).toHaveLength(0);
    expect(afterDelete.guidelines).toHaveLength(1);
    expect((await listProjects(client))[0]!.id).toBe(project.id);
    void guideline;
  });
});

describe('templates and rooms', () => {
  it('stores a template and registers rooms the office opened', async () => {
    const template = await createTemplate(client, {
      name: 'Monthly report', description: '', topic: 'Monthly report',
      tasks: [{ title: 'Draft', tag: 'copy' }],
    }, 'owner', now);
    expect((await listTemplates(client)).map(row => row.id)).toEqual([template.id]);
    await registerOfficeRoom(client, 'AAA-111-222', { templateId: template.id, at: now });
    expect(await listOfficeRooms(client)).toEqual(['AAA-111-222']);
  });
});

describe('archives', () => {
  const room = { code: 'AAA-111-222', topic: '상패 견적', createdBy: 'Host', createdAt: now };
  const messages = [
    { id: 1, name: 'Host', role: 'host', color: 'blue', initials: 'H', client: 'web' as const, type: 'msg' as const, text: 'Start', time: now },
    { id: 2, name: 'Qwen', role: 'agent', color: 'green', initials: 'Q', client: 'cc' as const, type: 'msg' as const, text: '[DECISION] Use brass plating', time: now + 1000 },
  ];

  it('archives once per room and refreshes on a re-capture', async () => {
    const first = await archiveRoom(client, { room, messages, now });
    const second = await archiveRoom(client, { room, messages: [...messages, { ...messages[1]!, id: 3, text: 'More' }], now: now + 5000 });
    expect(second.id).toBe(first.id);
    expect(second.messageCount).toBe(3);
    const list = await listArchives(client);
    expect(list).toHaveLength(1);
    expect(list[0]!.archivedAt).toBe(now + 5000);
  });

  it('searches minutes, not just topics', async () => {
    await archiveRoom(client, { room, messages, now });
    await archiveRoom(client, {
      room: { code: 'BBB-111-222', topic: 'Website', createdBy: 'Host', createdAt: now },
      messages: [{ ...messages[0]!, name: 'Host', text: 'Ship the landing page' }],
      now: now + 10,
    });
    expect((await searchArchives(client, 'brass')).map(row => row.roomCode)).toEqual(['AAA-111-222']);
    expect((await searchArchives(client, 'landing')).map(row => row.roomCode)).toEqual(['BBB-111-222']);
    expect(await searchArchives(client, 'nothing-like-this')).toHaveLength(0);
  });
});

describe('audit', () => {
  it('keeps newest-first reads and trims the tail', async () => {
    await appendAudit(client, [
      { id: 'a1', at: 1, actor: { name: 'owner', kind: 'owner' }, action: 'login' },
      { id: 'a2', at: 2, actor: { name: 'owner', kind: 'owner' }, action: 'agent.create' },
    ]);
    expect((await readAudit(client)).map(entry => entry.id)).toEqual(['a2', 'a1']);
    expect((await readAudit(client, 1)).map(entry => entry.id)).toEqual(['a2']);
  });
});

describe('usage and capacity', () => {
  it('counts the day and blocks a registered agent at its limit', async () => {
    const day = kstDay(now);
    await bumpUsage(client, day, 'requests');
    await bumpUsage(client, day, 'requests');
    await bumpUsage(client, day, 'writes');
    expect(await readUsage(client, day)).toEqual({ requests: 2, writes: 1 });

    const agent = await upsertAgent(client, { name: 'Qwen', role: 'x', dailyTaskLimit: 1 }, 'owner', now);
    await bumpAgentTask(client, day, agent.id);
    const capacity = await agentCapacity(client, day, agent);
    expect(capacity).toMatchObject({ ok: false, used: 1, limit: 1 });
    expect(capacity.reason).toContain('Qwen');

    const paused = await upsertAgent(client, { ...agent, paused: true }, 'owner', now);
    expect(await agentCapacity(client, day, paused)).toMatchObject({ ok: false });
  });

  it('never blocks when the limit is zero (meaning unlimited)', async () => {
    const agent = await upsertAgent(client, { name: 'Qwen', role: 'x', dailyTaskLimit: 0 }, 'owner', now);
    expect(await agentCapacity(client, kstDay(now), agent)).toMatchObject({ ok: true });
  });
});

describe('empty inputs', () => {
  it('answers for an office with no staff without a round trip', async () => {
    // A fresh office has no agents, so every
    // "one command per agent id" list is empty. Upstash rejects an empty
    // /pipeline with 400, which the dashboard used to see as a 503.
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(await readAgentUsage(client, kstDay(now), [])).toEqual({});
    expect(await listHeartbeats(client, [])).toEqual({});
    expect(await client.pipeline([])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('settings', () => {
  it('round-trips a patch and falls back to defaults', async () => {
    expect((await getOfficeSettings(client)).dailyRequestBudget).toBe(10_000);
    const saved = await saveOfficeSettings(client, { dailyRequestBudget: 5000, requireQa: true });
    expect(saved).toMatchObject({ dailyRequestBudget: 5000, requireQa: true });
    expect((await getOfficeSettings(client)).requireQa).toBe(true);
  });
});

describe('backup', () => {
  it('exports and restores into an empty office', async () => {
    const agent = await upsertAgent(client, { name: 'Qwen', role: 'Copywriter', tags: ['copy'] }, 'owner', now);
    const project = await createProject(client, { name: 'Acme' }, 'owner', now);
    await addProjectMemory(client, project.id, { title: 'Tone', body: 'Polite', tags: [], pinned: false }, 'owner', now);
    await createTemplate(client, { name: 'T', description: '', topic: 'T', tasks: [{ title: 'a' }] }, 'owner', now);
    await archiveRoom(client, {
      room: { code: 'AAA-111-222', topic: 'Kickoff', createdBy: 'Host', createdAt: now },
      messages: [], now,
    });
    await appendAudit(client, [{ id: 'a1', at: now, actor: { name: 'owner', kind: 'owner' }, action: 'login' }]);

    const backup = await exportOffice(client, 'owner', now);
    expect(backup.agents).toHaveLength(1);
    expect(backup.format).toBe('agent-room-office-backup');

    // A second, empty office.
    fake.store.clear();
    const restored = await importOffice(client, backup, 'replace', now + 1000);
    expect(restored).toMatchObject({ agents: 1, projects: 1, templates: 1, archives: 1, audit: 1 });
    expect((await listAgents(client))[0]!.id).toBe(agent.id);
    expect((await listProjects(client))[0]!.memory[0]!.body).toBe('Polite');
    expect(await findAgentByName(client, 'Qwen')).not.toBeNull();
    expect(await searchArchives(client, 'Kickoff')).toHaveLength(1);
  });

  it('merges without duplicating, and skips a name clash instead of overwriting', async () => {
    await upsertAgent(client, { name: 'Qwen', role: 'x' }, 'owner', now);
    const backup = await exportOffice(client, 'owner', now);
    // A different office where somebody else already answers to "Qwen".
    fake.store.clear();
    const other = await upsertAgent(client, { name: 'Qwen', role: 'other' }, 'owner', now);
    const result = await importOffice(client, backup, 'merge', now);
    expect(result.agents).toBe(0);
    expect(result.skipped.some(line => line.includes('name taken'))).toBe(true);
    expect(await listAgents(client)).toHaveLength(1);
    expect((await listAgents(client))[0]!.id).toBe(other.id);
  });

  it('rejects a file that is not an office backup', async () => {
    await expect(importOffice(client, { format: 'something-else' } as never, 'merge', now)).rejects.toThrow(/not an office backup/i);
  });
});
