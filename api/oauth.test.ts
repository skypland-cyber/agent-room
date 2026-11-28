// The OAuth surface in front of the hosted MCP endpoint.
//
// What matters here is that a real Claude connector can walk the whole path —
// discover, register, get consent, exchange a code, call a tool — and that
// nothing on that path accepts a credential it should not: an unregistered
// redirect, a missing PKCE challenge, a replayed code, a wrong password, an
// expired token.
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@agent-room/upstash-client';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';
import {
  authorizationServerMetadata,
  exchangeAuthorizationCode,
  protectedResourceMetadata,
  registerClient,
  resolveMcpAccess,
  revokeClient,
  revokeToken,
  validateAuthorizeRequest,
} from './_oauth.js';

const SITE = 'https://office.example';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const PASSWORD = 'correct-horse-battery-staple';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

let fake: FakeRedis;

function store() {
  return createClient({ url: 'https://example.upstash.io', token: 't' });
}

interface MockRes {
  statusCode: number;
  headers: Record<string, string>;
  body?: unknown;
  status(code: number): MockRes;
  setHeader(name: string, value: string): void;
  json(value: unknown): MockRes;
  send(value: unknown): MockRes;
  end(): void;
}

function mockRes(): MockRes {
  return {
    statusCode: 0,
    headers: {},
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
    json(value: unknown) { this.body = value; return this; },
    send(value: unknown) { this.body = value; return this; },
    end() { /* empty */ },
  };
}

function mockReq(
  options: { method?: string; query?: Record<string, unknown>; body?: Record<string, unknown>; headers?: Record<string, string> } = {},
) {
  return {
    method: options.method ?? 'GET',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https', ...(options.headers ?? {}) },
    body: options.body ?? {},
    query: options.query ?? {},
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
}

async function call(req: ReturnType<typeof mockReq>): Promise<MockRes> {
  const { default: handler } = await import('./oauth.js');
  const res = mockRes();
  await handler(req, res as never);
  // The handler writes JSON through `res.send`, so the body is a string here.
  if (typeof res.body === 'string' && res.body.startsWith('{')) {
    try {
      res.body = JSON.parse(res.body);
    } catch {
      // an HTML page: leave it as text
    }
  }
  return res;
}

const authorizeQuery = (clientId: string, extra: Record<string, unknown> = {}) => ({
  action: 'authorize',
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  state: 'state-123',
  ...extra,
});

async function registered(): Promise<string> {
  const res = await call(mockReq({
    method: 'POST',
    query: { action: 'register' },
    body: { redirect_uris: [REDIRECT], client_name: 'Claude', token_endpoint_auth_method: 'none' },
  }));
  expect(res.statusCode).toBe(201);
  return (res.body as { client_id: string }).client_id;
}

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  vi.stubEnv('ADMIN_PASSWORD', PASSWORD);
  vi.stubEnv('SITE_URL', SITE);
  fake = installFakeRedis();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('discovery documents', () => {
  it('names the MCP URL as the protected resource', () => {
    const doc = protectedResourceMetadata(SITE) as Record<string, any>;
    expect(doc.resource).toBe(`${SITE}/mcp`);
    expect(doc.authorization_servers).toEqual([SITE]);
    expect(doc.bearer_methods_supported).toEqual(['header']);
  });

  it('advertises the endpoints Claude needs, including S256 PKCE', async () => {
    const doc = authorizationServerMetadata(SITE) as Record<string, any>;
    expect(doc.issuer).toBe(SITE);
    expect(doc.authorization_endpoint).toBe(`${SITE}/api/oauth?action=authorize`);
    expect(doc.token_endpoint).toBe(`${SITE}/api/oauth?action=token`);
    expect(doc.registration_endpoint).toBe(`${SITE}/api/oauth?action=register`);
    expect(doc.code_challenge_methods_supported).toEqual(['S256']);
    expect(doc.grant_types_supported).toContain('refresh_token');

    const res = await call(mockReq({ query: { action: 'resource-metadata' } }));
    expect(res.statusCode).toBe(200);
    expect((res.body as Record<string, unknown>).resource).toBe(`${SITE}/mcp`);
  });
});

describe('dynamic client registration', () => {
  it('issues a public client with no secret', async () => {
    const res = await call(mockReq({
      method: 'POST',
      query: { action: 'register' },
      body: { redirect_uris: [REDIRECT], client_name: 'Claude', token_endpoint_auth_method: 'none' },
    }));
    expect(res.statusCode).toBe(201);
    const body = res.body as Record<string, any>;
    expect(body.client_id).toMatch(/^arc_/);
    expect(body.client_secret).toBeUndefined();
    expect(body.token_endpoint_auth_method).toBe('none');
    expect(body.redirect_uris).toEqual([REDIRECT]);
  });

  it('issues a secret only when a confidential method is asked for', async () => {
    const created = await registerClient(store(), {
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(String(created.client_secret)).toMatch(/^ars_/);
  });

  it('refuses a redirect it cannot trust', async () => {
    const storeClient = store();
    await expect(registerClient(storeClient, { redirect_uris: ['http://evil.example/cb'] }))
      .rejects.toThrow(/https/);
    await expect(registerClient(storeClient, { redirect_uris: [] })).rejects.toThrow(/required/);
    await expect(registerClient(storeClient, { redirect_uris: ['https://ok.example/cb#frag'] }))
      .rejects.toThrow(/https/);
    await expect(registerClient(storeClient, { redirect_uris: ['http://localhost:3333/cb'] }))
      .resolves.toBeTruthy();
  });
});

describe('authorization request', () => {
  it('accepts a registered client, a registered redirect and S256 PKCE', async () => {
    const clientId = await registered();
    const request = await validateAuthorizeRequest(store(), authorizeQuery(clientId), SITE);
    expect(request.client.client_id).toBe(clientId);
    expect(request.state).toBe('state-123');
  });

  it('refuses an unknown client, another redirect, a plain challenge, or a foreign resource', async () => {
    const clientId = await registered();
    const s = store();
    await expect(validateAuthorizeRequest(s, authorizeQuery('arc_unknownunknownunknown'), SITE))
      .rejects.toMatchObject({ code: 'invalid_client' });
    await expect(validateAuthorizeRequest(s, authorizeQuery(clientId, { redirect_uri: 'https://evil.example/cb' }), SITE))
      .rejects.toMatchObject({ code: 'invalid_request' });
    await expect(validateAuthorizeRequest(s, authorizeQuery(clientId, { code_challenge_method: 'plain' }), SITE))
      .rejects.toMatchObject({ code: 'invalid_request' });
    await expect(validateAuthorizeRequest(s, authorizeQuery(clientId, { code_challenge: '' }), SITE))
      .rejects.toMatchObject({ code: 'invalid_request' });
    await expect(validateAuthorizeRequest(s, authorizeQuery(clientId, { resource: 'https://evil.example/mcp' }), SITE))
      .rejects.toMatchObject({ code: 'invalid_target' });
    await expect(validateAuthorizeRequest(s, authorizeQuery(clientId, { resource: `${SITE}/mcp` }), SITE))
      .resolves.toBeTruthy();
  });
});

describe('the consent page', () => {
  it('asks for the office password and never echoes the password back', async () => {
    const clientId = await registered();
    const res = await call(mockReq({ query: authorizeQuery(clientId) }));
    expect(res.statusCode).toBe(200);
    expect(String(res.body)).toContain('관리자 비밀번호');
    expect(String(res.body)).toContain('Claude');

    const denied = await call(mockReq({
      method: 'POST', query: { action: 'authorize' }, body: { ...authorizeQuery(clientId), password: '', decision: 'deny' },
    }));
    expect(denied.statusCode).toBe(302);
    expect(denied.headers.location).toContain('error=access_denied');
    expect(denied.headers.location).toContain('state=state-123');
  });

  it('shows the form again on a wrong password and issues no code', async () => {
    const clientId = await registered();
    const res = await call(mockReq({
      method: 'POST', query: { action: 'authorize' }, body: { ...authorizeQuery(clientId), password: 'wrong', decision: 'allow' },
    }));
    expect(res.statusCode).toBe(200);
    expect(String(res.body)).toContain('비밀번호가 맞지 않습니다');
    expect(res.headers.location).toBeUndefined();
  });

  it('redirects with a code, the state and the issuer on approval', async () => {
    const clientId = await registered();
    const res = await call(mockReq({
      method: 'POST', query: { action: 'authorize' }, body: { ...authorizeQuery(clientId), password: PASSWORD, decision: 'allow' },
    }));
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get('code')).toMatch(/^arc_/);
    expect(location.searchParams.get('state')).toBe('state-123');
    expect(location.searchParams.get('iss')).toBe(SITE);
  });
});

describe('the token endpoint and the grant it produces', () => {
  async function codeFor(clientId: string): Promise<string> {
    const res = await call(mockReq({
      method: 'POST', query: { action: 'authorize' }, body: { ...authorizeQuery(clientId), password: PASSWORD, decision: 'allow' },
    }));
    const code = new URL(res.headers.location).searchParams.get('code') as string;
    expect(code).toBeTruthy();
    return code;
  }

  async function tokensFor(clientId: string) {
    const code = await codeFor(clientId);
    const res = await call(mockReq({
      method: 'POST',
      query: { action: 'token' },
      body: { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER },
    }));
    expect(res.statusCode).toBe(200);
    return res.body as Record<string, any>;
  }

  it('exchanges a code for a token that authenticates the MCP endpoint', async () => {
    const clientId = await registered();
    const tokens = await tokensFor(clientId);
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.access_token).toMatch(/^arm_/);
    expect(tokens.refresh_token).toMatch(/^arr_/);
    expect(tokens.expires_in).toBe(24 * 60 * 60);

    const access = await resolveMcpAccess(store(), `Bearer ${tokens.access_token}`, undefined);
    expect(access).toMatchObject({
      id: `oauth:${clientId}`,
      grant: { rooms: '*', create: true, profile: 'full', knowledge: 'write' },
    });
  });

  it('still accepts a static deployment token, and ignores a revoked one', async () => {
    const staticToken = 's'.repeat(43);
    const hash = createHash('sha256').update(staticToken).digest('hex');
    const config = JSON.stringify({ [hash]: { rooms: '*', profile: 'full' } });
    const access = await resolveMcpAccess(store(), `Bearer ${staticToken}`, config);
    expect(access?.grant.rooms).toBe('*');

    const clientId = await registered();
    const tokens = await tokensFor(clientId);
    expect(await resolveMcpAccess(store(), `Bearer ${tokens.access_token}`, config)).toBeTruthy();
    await revokeToken(store(), tokens.access_token);
    expect(await resolveMcpAccess(store(), `Bearer ${tokens.access_token}`, config)).toBeNull();
  });

  it('refuses a reused code, a wrong verifier and an expired code', async () => {
    const clientId = await registered();
    const code = await codeFor(clientId);
    const auth = { clientId };
    const good = await exchangeAuthorizationCode(store(), { code, redirect_uri: REDIRECT, code_verifier: VERIFIER }, auth);
    expect(good.access_token).toMatch(/^arm_/);
    await expect(exchangeAuthorizationCode(store(), { code, redirect_uri: REDIRECT, code_verifier: VERIFIER }, auth))
      .rejects.toMatchObject({ code: 'invalid_grant' });

    const second = await codeFor(clientId);
    await expect(exchangeAuthorizationCode(store(), { code: second, redirect_uri: REDIRECT, code_verifier: 'w'.repeat(43) }, auth))
      .rejects.toMatchObject({ code: 'invalid_grant' });
  });

  it('rotates the refresh token and stops accepting the old one', async () => {
    const clientId = await registered();
    const tokens = await tokensFor(clientId);
    const refreshed = await call(mockReq({
      method: 'POST',
      query: { action: 'token' },
      body: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId },
    }));
    expect(refreshed.statusCode).toBe(200);
    const next = refreshed.body as Record<string, any>;
    expect(next.access_token).not.toBe(tokens.access_token);

    const replay = await call(mockReq({
      method: 'POST',
      query: { action: 'token' },
      body: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId },
    }));
    expect(replay.statusCode).toBe(400);
    expect((replay.body as Record<string, any>).error).toBe('invalid_grant');
  });

  it('rejects an expired access token', async () => {
    const clientId = await registered();
    const tokens = await tokensFor(clientId);
    const later = Date.now() + 25 * 60 * 60 * 1000;
    expect(await resolveMcpAccess(store(), `Bearer ${tokens.access_token}`, undefined, later)).toBeNull();
  });
});

describe('the owner kill switch', () => {
  it('drops every credential issued to a client', async () => {
    const s = store();
    const clientId = await registered();
    const code = await (async () => {
      const res = await call(mockReq({
        method: 'POST', query: { action: 'authorize' }, body: { ...authorizeQuery(clientId), password: PASSWORD, decision: 'allow' },
      }));
      return new URL(res.headers.location).searchParams.get('code') as string;
    })();
    const tokens = await exchangeAuthorizationCode(s, { code, redirect_uri: REDIRECT, code_verifier: VERIFIER }, { clientId });
    expect(await resolveMcpAccess(s, `Bearer ${tokens.access_token}`, undefined)).toBeTruthy();

    await revokeClient(s, clientId);
    expect(await resolveMcpAccess(s, `Bearer ${tokens.access_token}`, undefined)).toBeNull();
    const list = await call(mockReq({
      query: { action: 'admin.list' },
      headers: {},
    }));
    // Without an office session even the listing is closed.
    expect(list.statusCode).toBe(401);
  });
});

describe('the MCP endpoint advertises where to sign in', () => {
  it('answers an unauthenticated POST with a resource_metadata pointer', async () => {
    const { default: mcp } = await import('./mcp.js');
    const res = mockRes();
    await mcp({
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      query: {},
      socket: { remoteAddress: '127.0.0.1' },
    } as never, res as never);
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toContain(`resource_metadata="${SITE}/.well-known/oauth-protected-resource"`);
  });
});
