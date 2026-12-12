// A card can be handed out or parked, and room_task create now has to say which.
//
// The failure this covers: an agent that meant "do this now" left `owner` empty
// and the board accepted it, so the card sat there while no seat's inbox held
// it. That is exactly what delayed T-70. `assignmentMode: "assign"` closes the
// hole; a caller that names no mode must keep behaving as it always did.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const room = {
  code: 'AAA-BBB-CCC',
  topic: 't',
  createdAt: 0,
  createdBy: 'Robin',
  status: 'active' as const,
  version: 1,
  replyMode: 'open' as const,
  participants: [
    { name: 'Robin', role: '', color: '#000', initials: 'RO', client: 'web' as const, joinedAt: 0, lastSeenAt: 0, canSpeak: true },
    { name: 'Codex', role: '', color: '#002', initials: 'CO', client: 'cc' as const, joinedAt: 2, lastSeenAt: 2, canSpeak: true },
    { name: 'Claude', role: '', color: '#003', initials: 'CL', client: 'cc' as const, joinedAt: 3, lastSeenAt: 3, canSpeak: true },
  ],
};

vi.mock('./_mcpRoomClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_mcpRoomClient.js')>()),
  createRemoteRoomClient: () => ({}),
  getRoom: async () => room,
}));

const post = vi.fn();
const client = { store: undefined, post } as never;

async function create(args: Record<string, unknown>) {
  const { callTool } = await import('./_mcpTools.js');
  const result = await callTool(client, 'full', 'room_task', { code: room.code, name: 'Codex', action: 'create', title: 'x', ...args });
  const body = JSON.parse((result.content[0] as { text: string }).text) as Record<string, any>;
  return { body, sent: post.mock.calls[0]?.[0] as Record<string, unknown> | undefined };
}

beforeEach(() => {
  post.mockReset();
  post.mockImplementation(async (payload: Record<string, unknown>) => ({
    board: { code: room.code, tasks: [], version: 2 },
    task: {
      id: 'T-01', title: 'x', state: 'todo', createdBy: 'Codex',
      ...(payload.owner ? { owner: payload.owner, ownerClient: 'cc' } : {}),
      ...(payload.verifier ? { verifier: payload.verifier, verifierClient: 'cc' } : {}),
    },
  }));
});

describe('room_task create — assignmentMode', () => {
  it('refuses an assign with no owner and says how to park it instead', async () => {
    const { body, sent } = await create({ assignmentMode: 'assign' });
    expect(body.error).toBe('bad_request');
    expect(body.problem).toBe('owner_required');
    expect(body.hint).toContain('unassigned');
    expect(sent).toBeUndefined();
  });

  it('refuses an owner that is not seated in this room', async () => {
    const { body } = await create({ assignmentMode: 'assign', owner: 'Gemini' });
    expect(body.problem).toBe('owner_not_seated');
    expect(body.hint).toContain('Codex, Claude');
  });

  it('refuses a verifier that is the owner under a reconnect suffix', async () => {
    const { body, sent } = await create({ assignmentMode: 'assign', owner: 'Claude', verifier: 'Claude (2)' });
    expect(body.problem).toBe('owner_is_verifier');
    expect(sent).toBeUndefined();
  });

  it('refuses to mix an owner into a parked card', async () => {
    const { body } = await create({ assignmentMode: 'unassigned', owner: 'Codex' });
    expect(body.problem).toBe('owner_in_unassigned');
  });

  it('accepts a seated owner and reports what the board actually recorded', async () => {
    const { body, sent } = await create({ assignmentMode: 'assign', owner: 'Claude', verifier: 'Codex' });
    expect(body.error).toBeUndefined();
    expect(sent).toMatchObject({ action: 'taskCreate', owner: 'Claude', ownerClient: 'cc', verifier: 'Codex', verifierClient: 'cc' });
    expect(body.assignment).toEqual({
      mode: 'assign', owner: 'Claude', ownerClient: 'cc', verifier: 'Codex', verifierClient: 'cc',
    });
  });

  it('parks a card with nobody on it, and says no inbox holds it', async () => {
    const { body, sent } = await create({ assignmentMode: 'unassigned' });
    expect(sent).not.toHaveProperty('owner');
    expect(body.assignment).toMatchObject({ mode: 'unassigned', owner: null, verifier: null });
    expect(body.hint).toContain('nobody on it');
  });

  it('rejects a mode it does not know instead of guessing', async () => {
    const { body } = await create({ assignmentMode: 'later' });
    expect(body.error).toBe('bad_request');
    expect(body.hint).toContain('assign');
  });

  // The compatibility gate: every caller written before this field existed
  // still sends exactly what it used to, and must not start failing.
  it('leaves a create with no mode exactly as it was', async () => {
    const { body, sent } = await create({ owner: 'Nobody In The Room' });
    expect(body.error).toBeUndefined();
    expect(sent).toMatchObject({ owner: 'Nobody In The Room' });
    expect(sent).not.toHaveProperty('assignmentMode');
  });
});
