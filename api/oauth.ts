import type { VercelRequest, VercelResponse } from '@vercel/node';
import { siteUrl } from './_siteUrl.js';
import { verifyPassword, sessionFromRequest } from './_officeAuth.js';
import { withinRateLimit } from './_roomAccess.js';
import { createClient, type UpstashClient } from '@agent-room/upstash-client';
import {
  OAuthError,
  authorizationRedirect,
  authorizationServerMetadata,
  clientAuthFrom,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  issueAuthorizationCode,
  listClients,
  protectedResourceMetadata,
  registerClient,
  revokeClient,
  revokeToken,
  validateAuthorizeRequest,
} from './_oauth.js';

// OAuth 2.1 endpoints for the hosted MCP server, all behind one function:
//
//   GET  /api/oauth?action=resource-metadata   (also /.well-known/oauth-protected-resource)
//   GET  /api/oauth?action=server-metadata     (also /.well-known/oauth-authorization-server)
//   POST /api/oauth?action=register            Dynamic Client Registration
//   GET  /api/oauth?action=authorize           consent page (ADMIN_PASSWORD)
//   POST /api/oauth?action=authorize           consent decision
//   POST /api/oauth?action=token               authorization_code / refresh_token
//   POST /api/oauth?action=revoke              RFC 7009
//   GET  /api/oauth?action=admin.list          office session only — no secrets
//   POST /api/oauth?action=admin.revoke        office session only — kill switch
//
// Claude's connector setup reads the first two documents, registers itself
// with the third, and then opens the consent page in a browser. Nothing here
// is allowed to log or echo a client secret, authorization code, or token.

export const config = { maxDuration: 30 };

const SITE = siteUrl();
const ACTIONS = new Set([
  'resource-metadata', 'server-metadata', 'register', 'authorize', 'token', 'revoke', 'admin.list', 'admin.revoke',
]);

function applyHeaders(res: VercelResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function single(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function formOf(req: VercelRequest): Record<string, unknown> {
  const body = req.body as unknown;
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return body as Record<string, unknown>;
  if (typeof body === 'string' && body.length > 0) return Object.fromEntries(new URLSearchParams(body));
  if (Buffer.isBuffer(body) && body.length > 0) return Object.fromEntries(new URLSearchParams(body.toString('utf8')));
  return {};
}

function clientIp(req: VercelRequest): string {
  const forwarded = single(req.headers['x-forwarded-for']);
  return (forwarded ? (forwarded.split(',')[0] ?? '') : '').trim() || req.socket?.remoteAddress || 'unknown';
}

function json(res: VercelResponse, status: number, body: unknown): void {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(body));
}

function fail(res: VercelResponse, error: unknown): void {
  if (error instanceof OAuthError) {
    if (error.status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="Agent Room OAuth"');
    json(res, error.status, { error: error.code, error_description: error.message });
    return;
  }
  json(res, 500, { error: 'server_error', error_description: 'Authorization server error.' });
}

const esc = (value: string): string =>
  value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));

function page(title: string, inner: string, status = 200): { status: number; html: string } {
  return {
    status,
    html: `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Segoe UI", system-ui, sans-serif;
         margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f6f6f4; color: #17171a; }
  main { width: min(26rem, calc(100vw - 2.5rem)); background: #fff; border: 1px solid #e4e4e0; border-radius: 16px;
         padding: 1.75rem; box-shadow: 0 12px 32px rgba(16, 18, 24, .06); }
  h1 { font-size: 1.15rem; margin: 0 0 .35rem; }
  p { font-size: .9rem; line-height: 1.6; color: #4b4b52; margin: .4rem 0; }
  .who { font-weight: 600; color: #17171a; }
  code { background: #f2f2ef; border-radius: 6px; padding: .1em .35em; font-size: .82rem; word-break: break-all; }
  label { display: block; font-size: .8rem; font-weight: 600; margin: 1.1rem 0 .35rem; }
  input[type=password] { width: 100%; box-sizing: border-box; font-size: 1rem; padding: .7rem .8rem;
         border: 1px solid #d5d5d0; border-radius: 10px; background: #fff; color: #17171a; }
  .row { display: flex; gap: .6rem; margin-top: 1.25rem; }
  button { flex: 1; font-size: .95rem; font-weight: 600; padding: .75rem; border-radius: 10px; cursor: pointer; }
  .allow { border: 0; background: #17171a; color: #fff; }
  .deny { border: 1px solid #d5d5d0; background: #fff; color: #3c3c43; }
  .err { color: #b42318; font-size: .85rem; margin-top: .75rem; }
  .fine { font-size: .78rem; color: #6b6b73; margin-top: 1rem; }
</style>
</head>
<body><main>${inner}</main></body>
</html>`,
  };
}

function sendPage(res: VercelResponse, built: { status: number; html: string }): void {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  res.status(built.status).send(built.html);
}

function authorizeForm(
  params: Record<string, unknown>,
  options: { clientName?: string; error?: string } = {},
): { status: number; html: string } {
  const redirectUri = String(params.redirect_uri ?? '');
  let host = redirectUri;
  try {
    host = new URL(redirectUri).host;
  } catch {
    // keep the raw string
  }
  const hidden = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
    .filter(name => typeof params[name] === 'string' && params[name] !== '')
    .map(name => `<input type="hidden" name="${name}" value="${esc(String(params[name]))}" />`)
    .join('\n');
  const name = options.clientName ? esc(options.clientName) : 'AI 클라이언트';
  return page('Agent Room 연결 승인', `
<h1>AI 사무실과 연결</h1>
<p><span class="who">${name}</span>이(가) Agent Room MCP에 접속하려고 합니다.</p>
<p>승인하면 이 앱은 사무실의 직원·업무·회의실 도구를 모두 쓸 수 있습니다. 모르는 앱이면 거부하세요.</p>
<p class="fine">돌아갈 주소: <code>${esc(host)}</code></p>
<form method="POST" action="/api/oauth?action=authorize">
  ${hidden}
  <label for="password">사무실 관리자 비밀번호</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required autofocus />
  ${options.error ? `<p class="err">${esc(options.error)}</p>` : ''}
  <div class="row">
    <button class="deny" type="submit" name="decision" value="deny" formnovalidate>거부</button>
    <button class="allow" type="submit" name="decision" value="allow">승인</button>
  </div>
</form>
<p class="fine">이 화면은 Agent Room이 직접 띄운 것이며, 비밀번호는 저장되지 않습니다.</p>`);
}

function oauthStore(): UpstashClient {
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('storage not configured');
  return createClient({ url, token });
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  applyHeaders(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const action = single(req.query.action) ?? '';
  if (!ACTIONS.has(action)) {
    json(res, 404, { error: 'not_found', error_description: 'Unknown OAuth action.' });
    return;
  }

  if (action === 'resource-metadata' || action === 'server-metadata') {
    const document = action === 'resource-metadata'
      ? protectedResourceMetadata(SITE)
      : authorizationServerMetadata(SITE);
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600');
    json(res, 200, document);
    return;
  }

  let store: UpstashClient;
  try {
    store = oauthStore();
  } catch {
    json(res, 503, { error: 'temporarily_unavailable', error_description: 'Storage is not configured.' });
    return;
  }

  try {
    if (action === 'register') {
      if (req.method !== 'POST') return json(res, 405, { error: 'invalid_request', error_description: 'POST only.' });
      if (!await withinRateLimit(store, `oauth:register:${clientIp(req)}`, 20)) {
        return json(res, 429, { error: 'temporarily_unavailable', error_description: 'Too many registrations.' });
      }
      const created = await registerClient(store, formOf(req));
      return json(res, 201, created);
    }

    if (action === 'authorize') {
      if (req.method === 'GET') {
        let request;
        try {
          request = await validateAuthorizeRequest(store, req.query as Record<string, unknown>, SITE);
        } catch (error) {
          const message = error instanceof OAuthError ? error.message : '요청을 확인할 수 없습니다.';
          sendPage(res, page('연결 요청 오류', `<h1>연결할 수 없습니다</h1><p>${esc(message)}</p>
<p class="fine">claude.ai의 커넥터 설정에서 서버 주소가 <code>${esc(SITE)}/mcp</code>인지 확인하세요.</p>`, 400));
          return;
        }
        sendPage(res, authorizeForm({
          client_id: request.client.client_id,
          redirect_uri: request.redirectUri,
          response_type: 'code',
          code_challenge: request.codeChallenge,
          code_challenge_method: 'S256',
          state: request.state,
          scope: request.scope,
          resource: request.resource,
        }, { clientName: request.client.client_name }));
        return;
      }

      if (req.method !== 'POST') return json(res, 405, { error: 'invalid_request', error_description: 'GET or POST.' });
      const form = formOf(req);
      if (!await withinRateLimit(store, `oauth:authorize:${clientIp(req)}`, 10)) {
        sendPage(res, page('잠시 후 다시', `<h1>시도가 너무 많습니다</h1><p>1분 뒤에 다시 시도해 주세요.</p>`, 429));
        return;
      }

      let request;
      try {
        request = await validateAuthorizeRequest(store, form, SITE);
      } catch (error) {
        const message = error instanceof OAuthError ? error.message : '요청을 확인할 수 없습니다.';
        sendPage(res, page('연결 요청 오류', `<h1>연결할 수 없습니다</h1><p>${esc(message)}</p>`, 400));
        return;
      }

      if (form.decision !== 'allow') {
        res.setHeader('Location', authorizationRedirect(request, SITE, { error: 'access_denied', description: 'The owner declined the connection.' }));
        res.status(302).end();
        return;
      }
      if (!verifyPassword(form.password)) {
        sendPage(res, authorizeForm(form, {
          clientName: request.client.client_name,
          error: '비밀번호가 맞지 않습니다.',
        }));
        return;
      }

      const code = await issueAuthorizationCode(store, request);
      res.setHeader('Location', authorizationRedirect(request, SITE, { code }));
      res.status(302).end();
      return;
    }

    if (action === 'token') {
      if (req.method !== 'POST') return json(res, 405, { error: 'invalid_request', error_description: 'POST only.' });
      const form = formOf(req);
      if (!await withinRateLimit(store, `oauth:token:${clientIp(req)}`, 120)) {
        return json(res, 429, { error: 'temporarily_unavailable', error_description: 'Too many token requests.' });
      }
      const auth = clientAuthFrom(req.headers.authorization, form);
      const grantType = form.grant_type;
      if (grantType === 'authorization_code') return json(res, 200, await exchangeAuthorizationCode(store, form, auth));
      if (grantType === 'refresh_token') return json(res, 200, await exchangeRefreshToken(store, form, auth));
      return json(res, 400, { error: 'unsupported_grant_type' });
    }

    if (action === 'revoke') {
      if (req.method !== 'POST') return json(res, 405, { error: 'invalid_request', error_description: 'POST only.' });
      await revokeToken(store, formOf(req).token);
      return json(res, 200, {});
    }

    // Owner-only actions. The office session cookie is the same one /office
    // uses, so no new password surface is introduced.
    const session = sessionFromRequest(req);
    if (!session) return json(res, 401, { error: 'unauthorized', error_description: 'Office session required.' });

    if (action === 'admin.list') {
      return json(res, 200, { clients: await listClients(store) });
    }
    if (action === 'admin.revoke') {
      if (req.method !== 'POST') return json(res, 405, { error: 'invalid_request', error_description: 'POST only.' });
      const body = formOf(req);
      const clientId = typeof body.client_id === 'string' && body.client_id ? body.client_id : undefined;
      return json(res, 200, { revoked: await revokeClient(store, clientId) });
    }

    json(res, 404, { error: 'not_found' });
  } catch (error) {
    fail(res, error);
  }
}
