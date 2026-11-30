// OAuth 2.1 authorization server for the hosted MCP endpoint.
//
// Why this exists: claude.ai and the Claude mobile apps reach a custom
// connector from Anthropic's cloud, and an unauthenticated 401 with a
// `resource_metadata` pointer is what makes Claude offer the "Sign in" flow.
// Before this, the only credential was a static bearer token in
// `MCP_AUTH_GRANTS`, which had to be pasted into a client by hand (and could
// not be pasted into the Claude apps at all on some builds).
//
// Design notes:
//   * No user table. The authorization page asks for the same `ADMIN_PASSWORD`
//     the office uses, so there is exactly one thing to remember and one thing
//     to rotate.
//   * Public clients + PKCE (S256) only for the code flow. Claude registers
//     itself through Dynamic Client Registration; a confidential client is
//     supported for other MCP clients but no secret is issued unless asked.
//   * Every credential is stored as a SHA-256 hash in Upstash Redis, with an
//     explicit `expires_at` in the record. Redis TTL is set too, but the check
//     is in code so a Redis without TTL still fails closed.
//   * Stateless endpoints: Vercel may serve each request from a different
//     instance, so nothing is kept in module memory.
//
// The records deliberately carry the same grant shape as `MCP_AUTH_GRANTS`
// entries, so a signed-in client lands on exactly the same tool surface a
// static token would have given it.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { UpstashClient } from '@agent-room/upstash-client';
import { authenticateMcp, type McpGrant } from './_roomAccess.js';

export const OAUTH_SCOPE = 'mcp';
export const ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
export const CODE_TTL_SECONDS = 5 * 60;
export const MAX_REGISTERED_CLIENTS = 500;

const KEY = {
  client: (id: string) => `agent-room:oauth:client:${id}`,
  clientCount: 'agent-room:oauth:client_count',
  clientTokens: (id: string) => `agent-room:oauth:client_tokens:${id}`,
  clients: 'agent-room:oauth:clients',
  code: (hash: string) => `agent-room:oauth:code:${hash}`,
  access: (hash: string) => `agent-room:oauth:access:${hash}`,
  refresh: (hash: string) => `agent-room:oauth:refresh:${hash}`,
  owner: (hash: string) => `agent-room:oauth:token_owner:${hash}`,
};

/** The grant an OAuth-signed-in MCP client receives: the orchestrator seat. */
export const OAUTH_GRANT: McpGrant = {
  rooms: '*',
  create: true,
  profile: 'full',
  knowledge: 'write',
  requestsPerMinute: 60,
};

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const mint = (prefix: string): string => prefix + randomBytes(32).toString('base64url');
const b64url = (buf: Buffer): string => buf.toString('base64url');
const nowSeconds = (now: number): number => Math.floor(now / 1000);

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// ─── Discovery documents ────────────────────────────────────────────────────

/** RFC 9728 protected-resource metadata (MCP spec: `resource_metadata`). */
export function protectedResourceMetadata(site: string): Record<string, unknown> {
  return {
    resource: `${site}/mcp`,
    authorization_servers: [site],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Agent Room MCP',
  };
}

/** RFC 8414 authorization-server metadata. */
export function authorizationServerMetadata(site: string): Record<string, unknown> {
  return {
    issuer: site,
    authorization_endpoint: `${site}/oauth/authorize`,
    token_endpoint: `${site}/oauth/token`,
    registration_endpoint: `${site}/oauth/register`,
    revocation_endpoint: `${site}/oauth/revoke`,
    scopes_supported: [OAUTH_SCOPE],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${site}/claude`,
  };
}

// ─── Dynamic client registration (RFC 7591) ────────────────────────────────

export interface OAuthClientRecord {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
  client_secret_hash?: string;
  created_at: number;
}

const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'] as const;

/** HTTPS anywhere, or plain HTTP only on loopback (local MCP clients). */
export function acceptableRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length <= 200).slice(0, max);
}

async function getJson<T>(store: UpstashClient, key: string): Promise<T | null> {
  const raw = await store.command<string | null>(['GET', key]);
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function putJson(store: UpstashClient, key: string, value: unknown, ttlSeconds: number): Promise<void> {
  await store.command(['SET', key, JSON.stringify(value), 'PX', Math.max(1000, Math.floor(ttlSeconds * 1000))]);
}

export async function registerClient(
  store: UpstashClient,
  body: Record<string, unknown>,
  now: number = Date.now(),
): Promise<Record<string, unknown>> {
  const redirectUris = stringList(body.redirect_uris, 10);
  if (redirectUris.length === 0) throw new OAuthError('invalid_redirect_uri', 'redirect_uris is required');
  if (!redirectUris.every(acceptableRedirectUri)) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be https (http is allowed only on localhost)');
  }
  const requested = typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method : 'none';
  if (!(AUTH_METHODS as readonly string[]).includes(requested)) {
    throw new OAuthError('invalid_client_metadata', 'unsupported token_endpoint_auth_method');
  }
  const grantTypes = stringList(body.grant_types, 5);
  if (grantTypes.some(type => type !== 'authorization_code' && type !== 'refresh_token')) {
    throw new OAuthError('invalid_client_metadata', 'unsupported grant_types');
  }
  const responseTypes = stringList(body.response_types, 5);
  if (responseTypes.some(type => type !== 'code')) {
    throw new OAuthError('invalid_client_metadata', 'unsupported response_types');
  }

  const count = Number(await store.command<number>(['INCR', KEY.clientCount]).catch(() => 0));
  if (Number.isFinite(count) && count > MAX_REGISTERED_CLIENTS) {
    throw new OAuthError('invalid_client_metadata', 'too many registered clients', 429);
  }

  const clientId = mint('arc_');
  const method = requested as OAuthClientRecord['token_endpoint_auth_method'];
  const secret = method === 'none' ? undefined : mint('ars_');
  const clientName = typeof body.client_name === 'string' ? body.client_name.slice(0, 80) : undefined;
  const record: OAuthClientRecord = {
    client_id: clientId,
    ...(clientName ? { client_name: clientName } : {}),
    redirect_uris: redirectUris,
    token_endpoint_auth_method: method,
    ...(secret ? { client_secret_hash: sha256(secret) } : {}),
    created_at: now,
  };
  await putJson(store, KEY.client(clientId), record, 365 * 24 * 60 * 60);
  await store.command(['SADD', KEY.clients, clientId]).catch(() => 0);

  return {
    client_id: clientId,
    client_id_issued_at: nowSeconds(now),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: clientName ?? 'MCP client',
    redirect_uris: redirectUris,
    grant_types: grantTypes.length ? grantTypes : ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: method,
    scope: OAUTH_SCOPE,
  };
}

export async function getClient(store: UpstashClient, clientId: unknown): Promise<OAuthClientRecord | null> {
  if (typeof clientId !== 'string' || !/^arc_[A-Za-z0-9_-]{16,128}$/.test(clientId)) return null;
  return getJson<OAuthClientRecord>(store, KEY.client(clientId));
}

// ─── Authorization request ─────────────────────────────────────────────────

export interface AuthorizeRequest {
  client: OAuthClientRecord;
  redirectUri: string;
  state?: string;
  scope: string;
  resource?: string;
  codeChallenge: string;
}

/**
 * Validate an authorization request. Errors that can be reported to the
 * client go back through the redirect URI; errors with no trustworthy
 * redirect (unknown client, unregistered URI) must be shown to the user.
 */
export async function validateAuthorizeRequest(
  store: UpstashClient,
  params: Record<string, unknown>,
  site: string,
  now: number = Date.now(),
): Promise<AuthorizeRequest> {
  const client = await getClient(store, params.client_id);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client_id.', 401);

  const redirectUri = typeof params.redirect_uri === 'string' ? params.redirect_uri : '';
  if (!client.redirect_uris.includes(redirectUri)) {
    throw new OAuthError('invalid_request', 'redirect_uri is not registered for this client.', 400);
  }
  if (params.response_type !== 'code') {
    throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported.');
  }
  const method = typeof params.code_challenge_method === 'string' ? params.code_challenge_method : 'plain';
  const challenge = typeof params.code_challenge === 'string' ? params.code_challenge : '';
  if (method !== 'S256') throw new OAuthError('invalid_request', 'PKCE code_challenge_method must be S256.');
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    throw new OAuthError('invalid_request', 'code_challenge is missing or malformed.');
  }
  const scope = typeof params.scope === 'string' && params.scope.trim() ? params.scope.trim() : OAUTH_SCOPE;
  const resource = typeof params.resource === 'string' && params.resource ? params.resource : undefined;
  if (resource) {
    let ok = false;
    try {
      const url = new URL(resource);
      ok = url.origin === site && ['/mcp', '/mcp/', '/'].includes(url.pathname);
    } catch {
      ok = false;
    }
    if (!ok) throw new OAuthError('invalid_target', `resource must be ${site}/mcp.`);
  }
  return {
    client,
    redirectUri,
    ...(typeof params.state === 'string' ? { state: params.state.slice(0, 1000) } : {}),
    scope,
    ...(resource ? { resource } : {}),
    codeChallenge: challenge,
  };
}

export function authorizationRedirect(
  request: AuthorizeRequest,
  site: string,
  params: { code?: string; error?: string; description?: string },
): string {
  const url = new URL(request.redirectUri);
  if (params.code) url.searchParams.set('code', params.code);
  if (params.error) {
    url.searchParams.set('error', params.error);
    if (params.description) url.searchParams.set('error_description', params.description);
  }
  if (request.state) url.searchParams.set('state', request.state);
  url.searchParams.set('iss', site);
  return url.toString();
}

export async function issueAuthorizationCode(
  store: UpstashClient,
  request: AuthorizeRequest,
  now: number = Date.now(),
): Promise<string> {
  const code = mint('arc_');
  await putJson(store, KEY.code(sha256(code)), {
    client_id: request.client.client_id,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    scope: request.scope,
    ...(request.resource ? { resource: request.resource } : {}),
    created_at: now,
    expires_at: now + CODE_TTL_SECONDS * 1000,
  }, CODE_TTL_SECONDS);
  return code;
}

// ─── Token endpoint ────────────────────────────────────────────────────────

interface TokenRecord {
  client_id: string;
  scope: string;
  resource?: string;
  grant: McpGrant;
  created_at: number;
  expires_at: number;
}

interface CodeRecord {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource?: string;
  created_at: number;
  expires_at: number;
}

export interface ClientAuth {
  clientId?: string;
  clientSecret?: string;
}

/** `Authorization: Basic base64(client_id:secret)` or the two form fields. */
export function clientAuthFrom(
  authorization: unknown,
  form: Record<string, unknown>,
): ClientAuth {
  if (typeof authorization === 'string') {
    const match = /^Basic\s+([A-Za-z0-9+/=._-]+)$/i.exec(authorization.trim());
    if (match) {
      const decoded = Buffer.from(match[1] ?? '', 'base64').toString('utf8');
      const at = decoded.indexOf(':');
      if (at >= 0) {
        const id = decodeURIComponent(decoded.slice(0, at));
        const secret = decodeURIComponent(decoded.slice(at + 1));
        return { clientId: id, ...(secret ? { clientSecret: secret } : {}) };
      }
    }
  }
  const id = typeof form.client_id === 'string' ? form.client_id : undefined;
  const secret = typeof form.client_secret === 'string' ? form.client_secret : undefined;
  return { ...(id ? { clientId: id } : {}), ...(secret ? { clientSecret: secret } : {}) };
}

async function assertClientSecret(client: OAuthClientRecord, auth: ClientAuth): Promise<void> {
  if (client.token_endpoint_auth_method === 'none') return;
  if (!auth.clientSecret || !client.client_secret_hash) {
    throw new OAuthError('invalid_client', 'client_secret is required.', 401);
  }
  if (!same(sha256(auth.clientSecret), client.client_secret_hash)) {
    throw new OAuthError('invalid_client', 'client_secret is incorrect.', 401);
  }
}

function pkceMatches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return same(b64url(createHash('sha256').update(verifier).digest()), challenge);
}

async function issueTokens(
  store: UpstashClient,
  clientId: string,
  scope: string,
  resource: string | undefined,
  now: number,
): Promise<Record<string, unknown>> {
  const access = mint('arm_');
  const refresh = mint('arr_');
  const accessRecord: TokenRecord = {
    client_id: clientId,
    scope,
    ...(resource ? { resource } : {}),
    grant: OAUTH_GRANT,
    created_at: now,
    expires_at: now + ACCESS_TOKEN_TTL_SECONDS * 1000,
  };
  const refreshRecord: TokenRecord = { ...accessRecord, expires_at: now + REFRESH_TOKEN_TTL_SECONDS * 1000 };
  const accessHash = sha256(access);
  const refreshHash = sha256(refresh);
  await putJson(store, KEY.access(accessHash), accessRecord, ACCESS_TOKEN_TTL_SECONDS);
  await putJson(store, KEY.refresh(refreshHash), refreshRecord, REFRESH_TOKEN_TTL_SECONDS);
  await store.command(['SADD', KEY.clientTokens(clientId), accessHash, refreshHash]).catch(() => 0);
  // Reverse index so a revocation (RFC 7009) touches one client, not all.
  await store.command(['SET', KEY.owner(accessHash), clientId, 'PX', REFRESH_TOKEN_TTL_SECONDS * 1000]).catch(() => 0);
  await store.command(['SET', KEY.owner(refreshHash), clientId, 'PX', REFRESH_TOKEN_TTL_SECONDS * 1000]).catch(() => 0);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refresh,
    scope,
  };
}

export async function exchangeAuthorizationCode(
  store: UpstashClient,
  form: Record<string, unknown>,
  auth: ClientAuth,
  now: number = Date.now(),
): Promise<Record<string, unknown>> {
  const rawCode = typeof form.code === 'string' ? form.code : '';
  if (!/^arc_[A-Za-z0-9_-]{16,128}$/.test(rawCode)) throw new OAuthError('invalid_grant', 'code is missing.');
  const key = KEY.code(sha256(rawCode));
  const record = await getJson<CodeRecord>(store, key);
  // A code is single-use: delete before any further check so a replay racing
  // the first exchange cannot also succeed.
  await store.command(['DEL', key]).catch(() => 0);
  if (!record) throw new OAuthError('invalid_grant', 'code is unknown, used or expired.');
  if (record.expires_at <= now) throw new OAuthError('invalid_grant', 'code has expired.');
  if (auth.clientId !== record.client_id) throw new OAuthError('invalid_grant', 'code was issued to another client.');
  const client = await getClient(store, record.client_id);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client.', 401);
  await assertClientSecret(client, auth);
  if (typeof form.redirect_uri !== 'string' || form.redirect_uri !== record.redirect_uri) {
    throw new OAuthError('invalid_grant', 'redirect_uri does not match the authorization request.');
  }
  if (!pkceMatches(form.code_verifier, record.code_challenge)) {
    throw new OAuthError('invalid_grant', 'PKCE verification failed.');
  }
  return issueTokens(store, record.client_id, record.scope, record.resource, now);
}

export async function exchangeRefreshToken(
  store: UpstashClient,
  form: Record<string, unknown>,
  auth: ClientAuth,
  now: number = Date.now(),
): Promise<Record<string, unknown>> {
  const raw = typeof form.refresh_token === 'string' ? form.refresh_token : '';
  if (!/^arr_[A-Za-z0-9_-]{16,128}$/.test(raw)) throw new OAuthError('invalid_grant', 'refresh_token is missing.');
  const key = KEY.refresh(sha256(raw));
  const record = await getJson<TokenRecord>(store, key);
  await store.command(['DEL', key]).catch(() => 0);
  if (!record) throw new OAuthError('invalid_grant', 'refresh_token is unknown, used or expired.');
  if (record.expires_at <= now) throw new OAuthError('invalid_grant', 'refresh_token has expired.');
  if (auth.clientId !== record.client_id) throw new OAuthError('invalid_grant', 'refresh_token was issued to another client.');
  const client = await getClient(store, record.client_id);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client.', 401);
  await assertClientSecret(client, auth);
  const issued = await issueTokens(store, record.client_id, record.scope, record.resource, now);
  const oldHash = sha256(raw);
  await store.command(['SREM', KEY.clientTokens(record.client_id), oldHash]).catch(() => 0);
  await store.command(['DEL', KEY.owner(oldHash)]).catch(() => 0);
  return issued;
}

export async function revokeToken(store: UpstashClient, token: unknown): Promise<void> {
  if (typeof token !== 'string' || token.length < 16 || token.length > 512) return;
  const hash = sha256(token);
  const owner = await store.command<string | null>(['GET', KEY.owner(hash)]).catch(() => null);
  await store.command(['DEL', KEY.access(hash), KEY.refresh(hash), KEY.owner(hash)]).catch(() => 0);
  // The client index is best-effort: a stale hash is harmless because the
  // record it pointed at is gone.
  if (typeof owner === 'string' && owner) {
    await store.command(['SREM', KEY.clientTokens(owner), hash]).catch(() => 0);
  }
}

// ─── Using an OAuth access token ───────────────────────────────────────────

export interface McpAccess {
  id: string;
  grant: McpGrant;
}

/** Resolve `Authorization` into a grant: static `MCP_AUTH_GRANTS` first, OAuth second. */
export async function resolveMcpAccess(
  store: UpstashClient | null,
  authorization: unknown,
  staticConfig: string | undefined,
  now: number = Date.now(),
): Promise<McpAccess | null> {
  let access: McpAccess | null = null;
  try {
    access = authenticateMcp(authorization, staticConfig);
  } catch {
    access = null;
  }
  if (access) return access;

  const token = typeof authorization === 'string' ? /^Bearer\s+([A-Za-z0-9._~-]{16,512})$/i.exec(authorization.trim())?.[1] : undefined;
  if (!token || !store) return null;
  const record = await getJson<TokenRecord>(store, KEY.access(sha256(token)));
  if (!record || record.expires_at <= now) return null;
  return { id: `oauth:${record.client_id}`, grant: { ...record.grant, id: `oauth:${record.client_id}` } };
}

/** Admin view: which clients exist and how many live credentials each holds. */
export async function listClients(store: UpstashClient): Promise<Array<Record<string, unknown>>> {
  const ids = await store.command<string[]>(['SMEMBERS', KEY.clients]).catch(() => []);
  const rows: Array<Record<string, unknown>> = [];
  for (const id of Array.isArray(ids) ? ids.slice(0, 100) : []) {
    const client = await getJson<OAuthClientRecord>(store, KEY.client(id));
    if (!client) continue;
    const tokens = await store.command<string[]>(['SMEMBERS', KEY.clientTokens(id)]).catch(() => []);
    rows.push({
      client_id: client.client_id,
      client_name: client.client_name ?? null,
      redirect_uris: client.redirect_uris,
      created_at: client.created_at,
      credentials: Array.isArray(tokens) ? tokens.length : 0,
    });
  }
  return rows;
}

/** Admin kill switch: drop every credential issued to one client (or all). */
export async function revokeClient(store: UpstashClient, clientId: string | undefined): Promise<number> {
  const ids = clientId ? [clientId] : await store.command<string[]>(['SMEMBERS', KEY.clients]).catch(() => []);
  let removed = 0;
  for (const id of Array.isArray(ids) ? ids : []) {
    const hashes = await store.command<string[]>(['SMEMBERS', KEY.clientTokens(id)]).catch(() => []);
    for (const hash of Array.isArray(hashes) ? hashes : []) {
      removed += Number(await store.command<number>(['DEL', KEY.access(hash), KEY.refresh(hash)]).catch(() => 0));
    }
    await store.command(['DEL', KEY.clientTokens(id)]).catch(() => 0);
    if (clientId) await store.command(['DEL', KEY.client(id)]).catch(() => 0);
  }
  if (clientId) await store.command(['SREM', KEY.clients, clientId]).catch(() => 0);
  return removed;
}
