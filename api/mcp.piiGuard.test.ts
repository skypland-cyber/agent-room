// The PII warning at the tool boundary: a card's evidence and a vault upload
// are the two paths that persist text and later export it, so both are checked
// in memory before anything is written. Values below are synthetic fixtures —
// they must look like a real identifier to the pattern and belong to nobody.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

const objects = new Map<string, Buffer>();

vi.mock('@vercel/blob', () => ({
  put: async (key: string, value: Buffer) => {
    objects.set(key, Buffer.from(value));
    return { pathname: key, url: `https://store.public.blob.vercel-storage.com/${key}` };
  },
  get: async (key: string) => {
    const bytes = objects.get(key);
    if (!bytes) return null;
    return {
      statusCode: 200,
      stream: new Response(bytes).body,
      headers: new Headers(),
      blob: { contentType: 'application/octet-stream', size: bytes.length, pathname: key },
    };
  },
  del: async (keys: string | string[]) => {
    for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
  },
  list: async ({ prefix }: { prefix?: string }) => ({
    blobs: [...objects.keys()].filter(key => !prefix || key.startsWith(prefix)).map(key => ({ pathname: key, size: objects.get(key)!.length })),
    hasMore: false,
  }),
  head: async (key: string) => {
    const bytes = objects.get(key);
    if (!bytes) throw new Error('not found');
    return { size: bytes.length };
  },
}));

function body(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

let fake: FakeRedis;

beforeEach(() => {
  objects.clear();
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'vercel_blob_rw_test');
  vi.stubEnv('FILES_SIGNING_SECRET', 'test-signing-secret-with-enough-entropy');
  fake = installFakeRedis();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function room() {
  const { callTool } = await import('./_mcpTools.js');
  const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
  const client = createRemoteRoomClient(undefined);
  const call = (tool: string, args: Record<string, unknown>) =>
    callTool(client, 'full', tool, args, undefined, { rooms: '*', create: true } as never);
  const created = body(await call('room_create', { topic: 'PII guard', name: 'Host' }));
  const code = created.code as string;
  const alpha = body(await call('room_join', { code, name: 'Alpha' }));
  return { call, code, alpha };
}

describe('PII warning over MCP', () => {
  it('warns on a card that carries an email and still records it', async () => {
    const { call, code, alpha } = await room();
    const created = body(await call('room_task', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'create',
      title: '견적 회신', owner: 'Alpha', dod: 'buyer@example.com 으로 회신 완료',
    }));
    expect(created.error).toBeUndefined();
    expect(created.task.id).toBe('T-01');
    expect(created.pii_warning).toMatchObject({ detected: true, mode: 'warn', fields: ['dod'], types: ['email'] });
    // The warning itself must not repeat the value it is warning about.
    expect(JSON.stringify(created.pii_warning)).not.toContain('example.com');
    // warn mode never rewrites the record.
    expect(created.task.dod).toContain('example.com');
  });

  it('warns on submitted evidence', async () => {
    const { call, code, alpha } = await room();
    body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'create', title: '연락', owner: 'Alpha', dod: '연락 완료' }));
    const claimed = body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'claim', id: 'T-01' }));
    const submitted = body(await call('room_task', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'submit', id: 'T-01',
      attemptId: claimed.execution.attemptId,
      fileListing: 'call.md', fileExcerpt: '# 통화 기록',
      checks: '010-0000-0000 로 연결 확인',
    }));
    expect(submitted.task.state).toBe('awaiting_review');
    expect(submitted.pii_warning).toMatchObject({ detected: true, fields: ['checks'], types: ['mobile'] });
  });

  it('refuses the card in block mode and stores nothing', async () => {
    const { call, code, alpha } = await room();
    vi.stubEnv('PII_GUARD_MODE', 'block');
    const refused = body(await call('room_task', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'create',
      title: '견적 회신', owner: 'Alpha', dod: 'buyer@example.com 으로 회신',
    }));
    expect(refused.error).toBe('pii_blocked');
    expect(refused.pii_warning).toMatchObject({ mode: 'block' });
    const listed = body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'list' }));
    expect(listed.board.tasks).toHaveLength(0);
  });

  it('warns on a vault upload, then refuses one in block mode', async () => {
    const { call, code, alpha } = await room();
    const uploaded = body(await call('room_files', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'upload',
      fileName: '거래처.md', text: '사업자 123-45-67890 / 담당자 010-0000-0000',
    }));
    expect(uploaded.error).toBeUndefined();
    expect(uploaded.pii_warning).toMatchObject({ detected: true, fields: ['content'] });
    expect(uploaded.pii_warning.types.sort()).toEqual(['business_number', 'mobile']);
    expect(objects.size).toBe(1);

    vi.stubEnv('PII_GUARD_MODE', 'block');
    const refused = body(await call('room_files', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'upload',
      fileName: '거래처2.md', text: '사업자 987-65-43210',
    }));
    expect(refused.error).toBe('pii_blocked');
    expect(objects.size).toBe(1);
  });

  it('does nothing when the guard is off', async () => {
    const { call, code, alpha } = await room();
    vi.stubEnv('PII_GUARD_MODE', 'off');
    const created = body(await call('room_task', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'create',
      title: '견적 회신', owner: 'Alpha', dod: 'buyer@example.com 으로 회신',
    }));
    expect(created.error).toBeUndefined();
    expect(created.pii_warning).toBeUndefined();
  });
});
