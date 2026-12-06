'use strict';
/**
 * OAuth 2.1 para o servidor MCP (especificação de autorização do MCP):
 *  - Metadados do recurso protegido (RFC 9728): /.well-known/oauth-protected-resource[/mcp]
 *  - Metadados do servidor de autorização (RFC 8414): /.well-known/oauth-authorization-server
 *  - Registro dinâmico de clientes (RFC 7591): POST /oauth/register
 *  - Autorização com PKCE S256 obrigatório: GET/POST /oauth/authorize (login do Chef + tela "Permitir")
 *  - Tokens: POST /oauth/token (authorization_code e refresh_token, com rotação) e POST /oauth/revoke
 * Tokens e códigos ficam só como hash (SHA-256). O token tem as permissões da conta que autorizou.
 * As chaves de API (token fixo) continuam valendo: a pessoa escolhe como conectar.
 */
const crypto = require('node:crypto');
const express = require('express');
const db = require('./db');
const settings = require('./settings');
const config = require('./config');
const sec = require('./security');
const u = require('./util');

const ACCESS_TTL = 3600; // 1 hora
const REFRESH_TTL = 60 * 86400; // 60 dias (renovado a cada uso)
const CODE_TTL = 300; // 5 minutos
const SCOPE = 'mcp';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const nowSec = () => Math.floor(Date.now() / 1000);
const enabled = () => settings.all().mcpOAuth !== false;

function baseUrl(req) {
  return config.baseUrl || require('./mail').siteUrl() || `${req.protocol}://${req.get('host')}`;
}
const resourceUrl = (req) => `${baseUrl(req)}/mcp`;
const resourceMetadataUrl = (req) => `${baseUrl(req)}/.well-known/oauth-protected-resource`;

/** Usuário dono de um token de acesso OAuth válido (ou null). */
function userForToken(token) {
  const d = db.get();
  const row = d.prepare('SELECT t.id AS token_id, t.access_expires, (SELECT c.name FROM oauth_clients c WHERE c.id = t.client_id) AS oauth_client_name, u.* FROM oauth_tokens t JOIN users u ON u.id = t.user_id WHERE t.access_hash = ?').get(sha(token));
  if (!row || row.access_expires < nowSec()) return null;
  d.prepare("UPDATE oauth_tokens SET last_used_at = datetime('now') WHERE id = ?").run(row.token_id);
  delete row.access_expires;
  return row;
}

/** Endereço de retorno permitido: https, ou http só para o próprio computador (apps locais). */
function okRedirect(uri) {
  try {
    const x = new URL(uri);
    if (x.hash) return false;
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
  } catch { return false; }
}

function cleanup() {
  const d = db.get();
  d.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(nowSec());
  d.prepare('DELETE FROM oauth_tokens WHERE refresh_expires < ?').run(nowSec());
  // clientes registrados que nunca foram autorizados, depois de 2 dias
  d.prepare("DELETE FROM oauth_clients WHERE created_at < datetime('now', '-2 days') AND id NOT IN (SELECT DISTINCT client_id FROM oauth_tokens)").run();
}

const oauthError = (res, status, error, description) => res.status(status).set('Cache-Control', 'no-store').json({ error, error_description: description });
const cors = (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
};
const onlyEnabled = (req, res, next) => (enabled() ? next() : res.status(404).json({ error: 'not_found', error_description: 'OAuth desativado neste site (use uma chave de API)' }));

function router() {
  const r = express.Router();

  // ---------------- metadados ----------------
  const protectedResource = (req, res) => res.json({
    resource: resourceUrl(req),
    authorization_servers: [baseUrl(req)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: `${settings.all().siteName} (MCP)`,
    resource_documentation: `${baseUrl(req)}/api/docs#mcp`,
  });
  r.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], cors, onlyEnabled, protectedResource);
  r.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration'], cors, onlyEnabled, (req, res) => {
    const b = baseUrl(req);
    res.json({
      issuer: b,
      authorization_endpoint: `${b}/oauth/authorize`,
      token_endpoint: `${b}/oauth/token`,
      registration_endpoint: `${b}/oauth/register`,
      revocation_endpoint: `${b}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [SCOPE],
      service_documentation: `${b}/api/docs#mcp`,
    });
  });

  // ---------------- registro dinâmico (RFC 7591) ----------------
  r.options('/oauth/register', cors);
  r.post('/oauth/register', cors, onlyEnabled, sec.rateLimit('oauth-register', 20, 60 * 60e3), (req, res) => {
    const b = req.body || {};
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 10 || !uris.every(okRedirect) || uris.some((x) => x.length > 500)) return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris precisa ter de 1 a 10 endereços https:// (ou http://localhost)');
    const method = ['client_secret_post', 'client_secret_basic'].includes(b.token_endpoint_auth_method) ? b.token_endpoint_auth_method : 'none';
    const grants = Array.isArray(b.grant_types) ? b.grant_types.filter((g) => ['authorization_code', 'refresh_token'].includes(g)) : ['authorization_code', 'refresh_token'];
    const id = `mcp_${rand(18)}`;
    const secret = method === 'none' ? null : rand(32);
    const name = sec.cleanText(b.client_name || 'Aplicativo MCP', 100).trim() || 'Aplicativo MCP';
    cleanup();
    db.get().prepare('INSERT INTO oauth_clients (id, secret_hash, name, redirect_uris, auth_method) VALUES (?, ?, ?, ?, ?)').run(id, secret ? sha(secret) : '', name, JSON.stringify(uris), method);
    res.status(201).set('Cache-Control', 'no-store').json({
      client_id: id, client_id_issued_at: nowSec(), client_name: name, redirect_uris: uris,
      grant_types: grants.length ? grants : ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    });
  });

  // ---------------- autorização ----------------
  const getClient = (id) => {
    const c = db.get().prepare('SELECT * FROM oauth_clients WHERE id = ?').get(String(id || ''));
    if (c) c.redirect_uris = u.safeJson(c.redirect_uris, []);
    return c;
  };
  const backTo = (uri, params) => {
    const x = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') x.searchParams.set(k, v);
    return x.toString();
  };
  /** Valida os parâmetros; devolve {error} (mostra na tela), {goto} (volta ao app com erro) ou os dados limpos. */
  function check(q, req) {
    const client = getClient(q.client_id);
    if (!client) return { error: 'Aplicativo não registrado. Tente conectar de novo pelo aplicativo.' };
    const redirect = q.redirect_uri || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
    if (!client.redirect_uris.includes(redirect)) return { error: 'Endereço de retorno não autorizado para este aplicativo.' };
    const fail = (error, description) => ({ goto: backTo(redirect, { error, error_description: description, state: q.state, iss: baseUrl(req) }) });
    if (q.response_type !== 'code') return fail('unsupported_response_type', 'Use response_type=code');
    if (!q.code_challenge || q.code_challenge_method !== 'S256' || !/^[\w-]{43,128}$/.test(q.code_challenge)) return fail('invalid_request', 'PKCE com code_challenge_method=S256 é obrigatório');
    if (q.resource && String(q.resource).replace(/\/+$/, '') !== resourceUrl(req)) return fail('invalid_target', 'Recurso desconhecido');
    return { client, redirect, challenge: q.code_challenge, state: q.state || '', scope: SCOPE, resource: q.resource ? resourceUrl(req) : '' };
  }

  r.get('/oauth/authorize', onlyEnabled, (req, res) => {
    const v = check(req.query, req);
    if (v.goto) return res.redirect(302, v.goto);
    if (v.error) return res.status(400).send(page(req, { title: 'Não foi possível conectar', body: `<p>${u.esc(v.error)}</p>` }));
    if (!req.user) return res.redirect(302, `/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
    // A tela "Permitir" envia o formulário para cá e depois o navegador vai para o app: libera esse destino na CSP
    const csp = String(res.getHeader('Content-Security-Policy') || '');
    if (csp) res.setHeader('Content-Security-Policy', csp.replace("form-action 'self'", `form-action 'self' ${new URL(v.redirect).origin}`));
    res.set('Cache-Control', 'no-store').send(page(req, { title: 'Permitir acesso', body: consentBody(req, v) }));
  });

  r.post('/oauth/authorize', onlyEnabled, (req, res) => {
    // Só aceita o clique vindo do próprio site (protege contra outro site enviar o formulário por você)
    const origin = req.headers.origin || req.headers.referer || '';
    let same = false;
    try { same = new URL(origin).host === req.headers.host; } catch { /* sem origem */ }
    if (!same || !req.user || req.viaApiKey) return res.status(403).send(page(req, { title: 'Acesso negado', body: '<p>Faça login no painel e tente de novo.</p>' }));
    const v = check(req.body || {}, req);
    if (v.goto) return res.redirect(302, v.goto);
    if (v.error) return res.status(400).send(page(req, { title: 'Não foi possível conectar', body: `<p>${u.esc(v.error)}</p>` }));
    if (req.body.decision !== 'allow') return res.redirect(302, backTo(v.redirect, { error: 'access_denied', error_description: 'A pessoa recusou o acesso', state: v.state, iss: baseUrl(req) }));
    const code = rand(32);
    db.get().prepare('INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, challenge, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sha(code), v.client.id, req.user.id, v.redirect, v.challenge, v.scope, v.resource, nowSec() + CODE_TTL);
    require('./auth').audit(req, 'oauth.authorize', v.client.name);
    res.redirect(302, backTo(v.redirect, { code, state: v.state, iss: baseUrl(req) }));
  });

  // ---------------- tokens ----------------
  function clientAuth(req, client) {
    if (client.auth_method === 'none') return true;
    let secret = req.body?.client_secret;
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
    if (basic) {
      const [, s] = Buffer.from(basic[1], 'base64').toString().split(':');
      secret = decodeURIComponent(s || '');
    }
    return !!secret && require('./auth').safeEqual(sha(secret), client.secret_hash);
  }
  function issue(clientId, userId, resource) {
    const access = rand(32);
    const refresh = rand(32);
    db.get().prepare('INSERT INTO oauth_tokens (client_id, user_id, access_hash, access_expires, refresh_hash, refresh_expires, scope, resource) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(clientId, userId, sha(access), nowSec() + ACCESS_TTL, sha(refresh), nowSec() + REFRESH_TTL, SCOPE, resource || '');
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE };
  }
  r.options(['/oauth/token', '/oauth/revoke'], cors);
  r.post('/oauth/token', cors, onlyEnabled, sec.rateLimit('oauth-token', 60, 60e3), (req, res) => {
    const b = req.body || {};
    let clientId = b.client_id;
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
    if (basic) clientId = decodeURIComponent(Buffer.from(basic[1], 'base64').toString().split(':')[0] || '');
    const client = getClient(clientId);
    if (!client || !clientAuth(req, client)) return oauthError(res, 401, 'invalid_client', 'Aplicativo não reconhecido');
    const d = db.get();
    res.set('Cache-Control', 'no-store').set('Pragma', 'no-cache');
    if (b.grant_type === 'authorization_code') {
      const row = d.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(sha(b.code || ''));
      if (row) d.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').run(row.code_hash); // uso único
      if (!row || row.client_id !== client.id || row.expires_at < nowSec()) return oauthError(res, 400, 'invalid_grant', 'Código inválido ou expirado');
      if (b.redirect_uri && b.redirect_uri !== row.redirect_uri) return oauthError(res, 400, 'invalid_grant', 'redirect_uri diferente');
      const verifier = String(b.code_verifier || '');
      if (!/^[\w.~-]{43,128}$/.test(verifier) || crypto.createHash('sha256').update(verifier).digest('base64url') !== row.challenge) return oauthError(res, 400, 'invalid_grant', 'code_verifier não confere (PKCE)');
      cleanup();
      return res.json(issue(client.id, row.user_id, row.resource));
    }
    if (b.grant_type === 'refresh_token') {
      const row = d.prepare('SELECT * FROM oauth_tokens WHERE refresh_hash = ?').get(sha(b.refresh_token || ''));
      if (!row || row.client_id !== client.id || row.refresh_expires < nowSec()) return oauthError(res, 400, 'invalid_grant', 'Token de renovação inválido ou expirado');
      d.prepare('DELETE FROM oauth_tokens WHERE id = ?').run(row.id); // rotação: o antigo deixa de valer
      return res.json(issue(client.id, row.user_id, row.resource));
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code ou refresh_token');
  });
  r.post('/oauth/revoke', cors, onlyEnabled, sec.rateLimit('oauth-token', 60, 60e3), (req, res) => {
    const t = sha(req.body?.token || '');
    db.get().prepare('DELETE FROM oauth_tokens WHERE access_hash = ? OR refresh_hash = ?').run(t, t);
    res.status(200).json({});
  });
  return r;
}

// ---------------- telas ----------------
function page(req, { title, body }) {
  const { adminLayout } = require('./views/admin');
  return adminLayout({ title, user: null, body: `<div class="auth-box oauth-box">${body}</div>` });
}
function consentBody(req, v) {
  const s = settings.all();
  const host = new URL(v.redirect).host;
  const hidden = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource']
    .map((k) => (req.query[k] !== undefined ? `<input type="hidden" name="${k}" value="${u.esc(String(req.query[k]))}">` : '')).join('');
  return `<h1>Conectar “${u.esc(v.client.name)}”</h1>
    <p><b>${u.esc(v.client.name)}</b> quer acessar o <b>${u.esc(s.siteName)}</b> como <b>${u.esc(req.user.name)}</b> (${u.esc(req.user.email)}).</p>
    <ul class="oauth-perms">
      <li>Buscar e ler receitas</li>
      <li>Criar, editar e ${req.user.role === 'admin' ? 'excluir receitas, fotos e vídeos' : 'excluir as suas receitas, fotos e vídeos'}</li>
      ${req.user.role === 'admin' ? '<li>Gerenciar categorias, comentários, produtos de afiliado e configurações</li>' : '<li>Moderar comentários das suas receitas</li>'}
    </ul>
    <p class="hint">Depois de permitir, você volta para <b>${u.esc(host)}</b>. Para cortar o acesso a qualquer momento: Painel → API → Aplicativos conectados.</p>
    <form method="post" action="/oauth/authorize" class="oauth-actions">${hidden}
      <button class="btn btn-primary" name="decision" value="allow">Permitir</button>
      <button class="btn btn-ghost" name="decision" value="deny">Cancelar</button>
    </form>`;
}

/** Aplicativos conectados da pessoa (para o painel). */
function appsFor(userId) {
  return db.get().prepare(`SELECT c.id AS client_id, c.name, MIN(t.created_at) AS connected_at, MAX(COALESCE(t.last_used_at, t.created_at)) AS last_used_at, COUNT(*) AS sessions
    FROM oauth_tokens t JOIN oauth_clients c ON c.id = t.client_id WHERE t.user_id = ? GROUP BY c.id ORDER BY last_used_at DESC`).all(userId);
}
function revokeApp(userId, clientId) {
  return db.get().prepare('DELETE FROM oauth_tokens WHERE user_id = ? AND client_id = ?').run(userId, String(clientId)).changes;
}

module.exports = { router, userForToken, resourceMetadataUrl, appsFor, revokeApp, enabled, ACCESS_TTL };
