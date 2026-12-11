// The two host cleanup actions T-65 needs: take personal information out of a
// card's evidence after the fact, and remove one past revision of a file
// without breaking the card that links to it.
//
// Both are the recorded exception to a rule that otherwise holds: a done card is
// frozen, and a file's history is append-only. The tests below check the
// exception stays narrow — the state machine still refuses agents, the audit
// entry carries no text, and the current version is never the one removed.
//
// Every value below is a synthetic fixture: it must look like an identifier to
// the pattern and belong to nobody.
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
  const created = body(await call('room_create', { topic: 'T-65 cleanup', name: 'Host' }));
  const code = created.code as string;
  const hostKey = created.hostKey as string;
  const alpha = body(await call('room_join', { code, name: 'Alpha' }));
  const beta = body(await call('room_join', { code, name: 'Beta' }));
  return { call, code, hostKey, alpha, beta };
}

/** A card submitted by Alpha, reviewed and ruled done by Beta. */
async function doneCard(
  call: (tool: string, args: Record<string, unknown>) => Promise<{ content: unknown[] }>,
  code: string,
  alpha: Record<string, any>,
  beta: Record<string, any>,
  evidence: { fileListing?: string; fileExcerpt?: string; runOutput?: string; checks?: string },
) {
  body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'create', title: '점검 준비', owner: 'Alpha', dod: '점검 완료' }));
  const claimed = body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'claim', id: 'T-01' }));
  body(await call('room_task', {
    code, name: 'Alpha', seatKey: alpha.seatKey, action: 'submit', id: 'T-01',
    attemptId: claimed.execution.attemptId,
    fileListing: evidence.fileListing ?? 'check.md',
    fileExcerpt: evidence.fileExcerpt ?? '# 점검',
    ...(evidence.runOutput !== undefined ? { runOutput: evidence.runOutput, exitCode: 0 } : {}),
    ...(evidence.checks !== undefined ? { checks: evidence.checks } : {}),
  }));
  const joined = body(await call('room_join', { code, name: 'Beta', seatKey: beta.seatKey }));
  const ruled = body(await call('room_task', {
    code, name: 'Beta', seatKey: beta.seatKey, action: 'verify', id: 'T-01',
    notificationId: joined.nextAction?.startReview?.arguments?.notificationId,
    verdict: 'done', note: '점검 결과 확인',
  }));
  expect(ruled.task.state).toBe('done');
  return ruled.task as Record<string, any>;
}

describe('room_admin redact_evidence (F1)', () => {
  it('takes a phone number out of a done card and leaves no copy of it in the reply or the audit', async () => {
    const { call, code, hostKey, alpha, beta } = await room();
    await doneCard(call, code, alpha, beta, { checks: '배송지 확인 010-0000-0000 로 연락' });

    const redacted = body(await call('room_admin', {
      code, name: 'Host', action: 'redact_evidence', hostKey, taskId: 'T-01', fields: ['checks'], reason: 'T-65 F1 정리',
    }));

    expect(redacted.error).toBeUndefined();
    expect(redacted.task.state).toBe('done');
    expect(redacted.task.evidence.checks).toContain('[휴대폰 번호]');
    expect(redacted.redacted).toHaveLength(1);
    expect(redacted.redacted[0]).toMatchObject({ field: 'checks', changed: true, types: ['mobile'] });
    expect(redacted.redacted[0].charsAfter).toBeLessThan(redacted.redacted[0].charsBefore);
    expect(redacted.redactions).toHaveLength(1);
    expect(redacted.redactions[0]).toMatchObject({ by: 'Host', fields: ['checks'], mode: 'mask', reason: 'T-65 F1 정리' });
    // The point of the whole action: the value is gone from what came back.
    expect(JSON.stringify(redacted)).not.toContain('010-0000-0000');

    // And it is gone from the stored board, not only from the reply.
    const listed = body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'list' }));
    expect(JSON.stringify(listed)).not.toContain('010-0000-0000');

    const history = body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'history', id: 'T-01', limit: 50 }));
    const event = history.events.find((e: { kind: string }) => e.kind === 'evidence_redacted');
    expect(event).toMatchObject({ actor: 'Host', detail: 'fields: checks (mask)' });
    expect(JSON.stringify(history)).not.toContain('010-0000-0000');
  });

  it('writes an explicit placeholder when the PII patterns do not recognise the value', async () => {
    const { call, code, hostKey, alpha, beta } = await room();
    await doneCard(call, code, alpha, beta, { runOutput: "grep -cE '이름|이메일|010-' rows.txt" });

    const refused = body(await call('room_admin', {
      code, name: 'Host', action: 'redact_evidence', hostKey, taskId: 'T-01', fields: ['runOutput'],
    }));
    expect(refused.error).toBe('not_redacted');
    expect(refused.hint).toContain('replacement');

    const replaced = body(await call('room_admin', {
      code, name: 'Host', action: 'redact_evidence', hostKey, id: 'T-01', fields: ['runOutput'],
      replacement: '[정리: 확인 명령]', reason: 'T-65 F1',
    }));
    expect(replaced.task.evidence.runOutput).toBe('[정리: 확인 명령]');
    expect(replaced.redactions[0]).toMatchObject({ mode: 'replace', placeholder: '[정리: 확인 명령]' });
  });

  it('refuses a replacement that itself carries personal information', async () => {
    const { call, code, hostKey, alpha, beta } = await room();
    await doneCard(call, code, alpha, beta, { checks: '배송지 확인 010-0000-0000' });
    const refused = body(await call('room_admin', {
      code, name: 'Host', action: 'redact_evidence', hostKey, taskId: 'T-01', fields: ['checks'],
      replacement: '연락처 010-1111-2222',
    }));
    expect(refused.error).toBe('not_redacted');
    expect(refused.hint).toContain('placeholder');
  });

  it('is refused without the host key — no agent cleans its own card', async () => {
    const { call, code, alpha, beta } = await room();
    await doneCard(call, code, alpha, beta, { checks: '배송지 확인 010-0000-0000' });
    const refused = body(await call('room_admin', {
      code, name: 'Alpha', action: 'redact_evidence', taskId: 'T-01', fields: ['checks'],
    }));
    expect(refused.error).toBe('not_host');
    const listed = body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'list' }));
    expect(JSON.stringify(listed)).toContain('010-0000-0000');
  });

  it('reports a card with no evidence instead of inventing one', async () => {
    const { call, code, hostKey, alpha } = await room();
    body(await call('room_task', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'create', title: '빈 카드', owner: 'Alpha', dod: '없음' }));
    const refused = body(await call('room_admin', {
      code, name: 'Host', action: 'redact_evidence', hostKey, taskId: 'T-01', fields: ['runOutput'],
    }));
    expect(refused.error).toBe('not_redacted');
    expect(refused.hint).toContain('no submitted evidence');
  });
});

describe('room_files delete_version (F2)', () => {
  async function twoVersions(call: (tool: string, args: Record<string, unknown>) => Promise<{ content: unknown[] }>, code: string, alpha: Record<string, any>) {
    const v1 = body(await call('room_deliverable', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'upload',
      fileName: '거래처-정리.md', text: 'v1 본문 — 담당자 010-0000-0000', description: '1차본',
    }));
    expect(v1.error).toBeUndefined();
    const fileId = v1.file.id as string;
    const v2 = body(await call('room_deliverable', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'update', fileId,
      text: 'v2 본문 — 연락처 삭제', note: '개인정보 삭제',
    }));
    expect(v2.file.version).toBe('v2');
    return { fileId, v2 };
  }

  it('removes the past version and its bytes, and keeps the current body under the same id', async () => {
    const { call, code, hostKey, alpha } = await room();
    const { fileId } = await twoVersions(call, code, alpha);
    const v1Key = [...objects.keys()].find(key => key.includes('/v1/'));
    expect(v1Key).toBeDefined();

    const removed = body(await call('room_files', {
      code, name: 'Host', action: 'delete_version', hostKey, fileId, version: 1, reason: 'T-65 F2 정리',
    }));

    expect(removed.error).toBeUndefined();
    expect(removed.deletedVersion).toBe(1);
    expect(removed.remainingVersions).toEqual([2]);
    expect(removed.currentVersion).toBe(2);
    expect(removed.file.id).toBe(fileId);
    expect(objects.has(v1Key!)).toBe(false);
    // v2 is still readable through the same file id.
    const read = body(await call('room_deliverable', { code, name: 'Alpha', seatKey: alpha.seatKey, action: 'read', fileId }));
    expect(read.file.id).toBe(fileId);
    expect(read.text).toContain('v2 본문');
  });

  it('refuses to remove the current version', async () => {
    const { call, code, hostKey, alpha } = await room();
    const { fileId } = await twoVersions(call, code, alpha);
    const refused = body(await call('room_files', {
      code, name: 'Host', action: 'delete_version', hostKey, fileId, version: 2,
    }));
    expect(refused.error).toBe('current_version');
    expect([...objects.keys()].some(key => key.includes('/v2/'))).toBe(true);
  });

  it('is refused without the host key', async () => {
    const { call, code, alpha } = await room();
    const { fileId } = await twoVersions(call, code, alpha);
    const refused = body(await call('room_files', {
      code, name: 'Alpha', seatKey: alpha.seatKey, action: 'delete_version', fileId, version: 1,
    }));
    expect(refused.error).toBe('not_host');
    expect([...objects.keys()].some(key => key.includes('/v1/'))).toBe(true);
  });

  it('reports a version that does not exist', async () => {
    const { call, code, hostKey, alpha } = await room();
    const { fileId } = await twoVersions(call, code, alpha);
    const refused = body(await call('room_files', {
      code, name: 'Host', action: 'delete_version', hostKey, fileId, version: 9,
    }));
    expect(refused.error).toBe('version_not_found');
  });
});
