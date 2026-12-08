'use strict';
/** OAuth 2.1 do MCP: metadados, registro dinâmico, login + "Permitir", PKCE, tokens, renovação e desconexão. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-oauth-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';

const db = require('../src/db');
const auth = require('../src/auth');
const { createApp } = require('../src/app');

const PASS = `Pw-${crypto.randomBytes(8).toString('hex')}`;
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
let server;
let base;
let cookie = '';
const verifier = crypto.randomBytes(40).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

const get = (p, headers = {}) => fetch(base + p, { headers: { ...(cookie ? { cookie } : {}), ...headers }, redirect: 'manual' });
const form = (p, data, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(data).toString(), redirect: 'manual' });
const mcp = (token, method = 'tools/list') => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }) });
const authorizeQs = (clientId, extra = {}) => new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'mcp', resource: `${base}/mcp`, ...extra }).toString();

async function approve(clientId) {
  const r = await form('/oauth/authorize', { ...Object.fromEntries(new URLSearchParams(authorizeQs(clientId))), decision: 'allow' }, { cookie, origin: base });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, CALLBACK);
  assert.equal(loc.searchParams.get('state'), 'xyz');
  assert.equal(loc.searchParams.get('iss'), base);
  return loc.searchParams.get('code');
}

test.before(async () => {
  db.open(':memory:');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  auth.createUser({ email: 'adm@exemplo.com', name: 'Ana', password: PASS, role: 'admin' });
});
test.after(() => { server.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

let client;
let tokens;

test('descoberta: 401 do MCP aponta os metadados; metadados do recurso e do servidor', async () => {
  const r = await mcp(null);
  assert.equal(r.status, 401);
  const wa = r.headers.get('www-authenticate');
  const meta = wa.match(/resource_metadata="([^"]+)"/)[1];
  const pr = await (await fetch(meta)).json();
  assert.equal(pr.resource, `${base}/mcp`);
  assert.deepEqual(pr.authorization_servers, [base]);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, base);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.registration_endpoint && as.token_endpoint && as.authorization_endpoint);
  assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).status, 200);
});

test('registro dinâmico: só endereços de retorno seguros', async () => {
  const bad = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://site-malicioso.com/cb'], client_name: 'X' }) });
  assert.equal(bad.status, 400);
  const ok = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CALLBACK], client_name: 'Claude', token_endpoint_auth_method: 'none' }) });
  assert.equal(ok.status, 201);
  client = await ok.json();
  assert.match(client.client_id, /^mcp_/);
  assert.equal(client.client_secret, undefined, 'cliente público (PKCE) não recebe senha');
  const local = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://localhost:33418/callback'] }) });
  assert.equal(local.status, 201, 'apps locais (Claude Code/Desktop) usam localhost');
});

test('autorizar: pede login, mostra "Permitir", exige PKCE e mesma origem; recusar volta com erro', async () => {
  let r = await get(`/oauth/authorize?${authorizeQs(client.client_id)}`);
  assert.equal(r.status, 302);
  assert.match(r.headers.get('location'), /^\/admin\/login\?next=%2Foauth%2Fauthorize/);
  const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ email: 'adm@exemplo.com', password: PASS }) });
  cookie = login.headers.get('set-cookie').split(';')[0];
  r = await get(`/oauth/authorize?${authorizeQs(client.client_id)}`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Conectar “Claude”/);
  assert.match(html, /como <b>Ana<\/b>/);
  assert.match(r.headers.get('content-security-policy'), /form-action 'self' https:\/\/claude\.ai/);
  // PKCE obrigatório: sem S256 volta para o app com erro
  r = await get(`/oauth/authorize?${authorizeQs(client.client_id, { code_challenge_method: 'plain' })}`);
  assert.match(r.headers.get('location'), /error=invalid_request/);
  // endereço de retorno diferente do registrado: não redireciona (mostra erro)
  r = await get(`/oauth/authorize?${authorizeQs(client.client_id, { redirect_uri: 'https://site-malicioso.com/cb' })}`);
  assert.equal(r.status, 400);
  // formulário enviado por outro site é recusado
  r = await form('/oauth/authorize', { ...Object.fromEntries(new URLSearchParams(authorizeQs(client.client_id))), decision: 'allow' }, { cookie, origin: 'https://site-malicioso.com' });
  assert.equal(r.status, 403);
  r = await form('/oauth/authorize', { ...Object.fromEntries(new URLSearchParams(authorizeQs(client.client_id))), decision: 'deny' }, { cookie, origin: base });
  assert.match(r.headers.get('location'), /error=access_denied/);
});

test('token: PKCE confere, código é de uso único; token acessa o MCP com as permissões da conta', async () => {
  let code = await approve(client.client_id);
  let r = await form('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: 'x'.repeat(43) });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'invalid_grant');
  r = await form('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier });
  assert.equal(r.status, 400, 'o código já foi usado na tentativa anterior');
  code = await approve(client.client_id);
  r = await form('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  tokens = await r.json();
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 3600);
  const list = await (await mcp(tokens.access_token)).json();
  assert.ok(list.result.tools.some((t) => t.name === 'oportunidades_google'), 'admin vê ferramentas de admin');
  // mesmas restrições das chaves: não cria chaves nem troca senha
  const k = await fetch(`${base}/api/v1/keys`, { method: 'POST', headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' }, body: '{"name":"x"}' });
  assert.equal(k.status, 403);
  // reutilizar o código
  r = await form('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier });
  assert.equal(r.status, 400);
  // nada de token em texto puro no banco
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM oauth_tokens WHERE access_hash = ?').get(tokens.access_token).n, 0);
});

test('renovação com rotação, expiração e desconexão pelo painel', async () => {
  let r = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
  assert.equal(r.status, 200);
  const fresh = await r.json();
  assert.notEqual(fresh.access_token, tokens.access_token);
  assert.equal((await mcp(tokens.access_token)).status, 401, 'token antigo deixa de valer');
  r = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
  assert.equal(r.status, 400, 'refresh antigo não serve de novo');
  assert.equal((await mcp(fresh.access_token)).status, 200);
  // expirado → 401 com invalid_token (o cliente renova sozinho)
  db.get().prepare('UPDATE oauth_tokens SET access_expires = 1').run();
  const exp = await mcp(fresh.access_token);
  assert.equal(exp.status, 401);
  assert.match(exp.headers.get('www-authenticate'), /invalid_token/);
  r = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: fresh.refresh_token, client_id: client.client_id });
  const again = await r.json();
  assert.equal((await mcp(again.access_token)).status, 200);
  // painel: aplicativos conectados e desconectar
  const apps = await (await get('/api/v1/oauth/apps')).json();
  assert.equal(apps.items[0].name, 'Claude');
  const del = await fetch(`${base}/api/v1/oauth/apps/${client.client_id}`, { method: 'DELETE', headers: { cookie, origin: base } });
  assert.equal(del.status, 200);
  assert.equal((await mcp(again.access_token)).status, 401);
  assert.match(await (await get('/admin/api')).text(), /Aplicativos conectados/);
});

test('cliente com senha (client_secret_basic) e OAuth desligado pelo admin (as chaves continuam)', async () => {
  const reg = await (await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CALLBACK], client_name: 'App com senha', token_endpoint_auth_method: 'client_secret_basic' }) })).json();
  assert.ok(reg.client_secret);
  const code = await approve(reg.client_id);
  const basic = Buffer.from(`${reg.client_id}:wrong`).toString('base64');
  assert.equal((await form('/oauth/token', { grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: verifier }, { authorization: `Basic ${basic}` })).status, 401);
  const code2 = await approve(reg.client_id);
  const good = Buffer.from(`${reg.client_id}:${reg.client_secret}`).toString('base64');
  const r = await form('/oauth/token', { grant_type: 'authorization_code', code: code2, redirect_uri: CALLBACK, code_verifier: verifier }, { authorization: `Basic ${good}` });
  assert.equal(r.status, 200);
  const t = await r.json();
  // admin desliga o OAuth: metadados somem, tokens OAuth param, chave de API continua
  require('../src/settings').update({ mcpOAuth: false });
  assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server`)).status, 404);
  assert.equal((await mcp(t.access_token)).status, 401);
  const key = auth.createApiKey(1, 'k').key;
  assert.equal((await mcp(key)).status, 200);
  const noAuth = await mcp(null);
  assert.doesNotMatch(noAuth.headers.get('www-authenticate'), /resource_metadata/);
  require('../src/settings').update({ mcpOAuth: true });
});
