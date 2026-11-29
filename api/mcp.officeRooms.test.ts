// `office_rooms` — the office floor as the orchestrator sees it.
//
// The MCP surface used to be strictly room-scoped: an agent could work a room it
// already knew the code of, and nothing could tell it which rooms exist. A
// manager signing in from a phone needs the opposite first step — what is the
// office working on now — so this tool lists the rooms with their task counts,
// and still respects a token that is scoped to a few rooms.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

let fake: FakeRedis;

function body(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  fake = installFakeRedis();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('office_rooms', () => {
  it('lists active rooms with their task counts, newest first', async () => {
    const { callTool } = await import('./_mcpTools.js');
    const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
    const client = createRemoteRoomClient(undefined);

    const first = body(await callTool(client, 'full', 'room_create', { topic: '속초 여행', name: 'Host' }));
    const second = body(await callTool(client, 'full', 'room_create', { topic: '블로그 연재', name: 'Host' }));
    await callTool(client, 'full', 'room_task', {
      code: second.code, name: 'Host', action: 'create', title: '1탄 초안', owner: 'Host', dod: 'draft',
    });

    const listed = body(await callTool(client, 'full', 'office_rooms', {}));
    expect(listed.count).toBe(2);
    expect(listed.rooms.map((room: any) => room.code)).toEqual([second.code, first.code]);
    const blog = listed.rooms.find((room: any) => room.code === second.code);
    expect(blog).toMatchObject({ topic: '블로그 연재', status: 'active', openTasks: 1, doneTasks: 0 });
    expect(typeof blog.daysLeft).toBe('number');
  });

  it('hides ended rooms unless asked, and never escapes the grant', async () => {
    const { callTool } = await import('./_mcpTools.js');
    const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
    const client = createRemoteRoomClient(undefined);

    const kept = body(await callTool(client, 'full', 'room_create', { topic: '남는 방', name: 'Host' }));
    const closed = body(await callTool(client, 'full', 'room_create', { topic: '끝난 방', name: 'Host' }));
    await callTool(client, 'full', 'room_end', { code: closed.code, name: 'Host', hostKey: closed.hostKey });

    const active = body(await callTool(client, 'full', 'office_rooms', {}));
    expect(active.rooms.map((room: any) => room.code)).toEqual([kept.code]);

    const all = body(await callTool(client, 'full', 'office_rooms', { includeEnded: true }));
    expect(all.rooms.map((room: any) => room.code)).toEqual([closed.code, kept.code]);

    // A token scoped to one room sees only that room, even with includeEnded.
    const scoped = { rooms: [kept.code], profile: 'full' as const };
    const limited = body(await callTool(client, 'full', 'office_rooms', { includeEnded: true }, undefined, scoped));
    expect(limited.rooms.map((room: any) => room.code)).toEqual([kept.code]);
  });

  it('is listed on the full profile only and takes no seat key', async () => {
    const { listTools } = await import('./_mcpTools.js');
    const full = listTools('full');
    const core = listTools('core');
    const tool = full.find(entry => entry.name === 'office_rooms');
    expect(tool).toBeTruthy();
    expect(core.some(entry => entry.name === 'office_rooms')).toBe(false);
    expect(Object.keys(tool!.inputSchema.properties as Record<string, unknown>)).not.toContain('seatKey');
  });
});
