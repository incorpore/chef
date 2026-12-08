'use strict';
/** Servidor MCP: protocolo (initialize, tools/list, tools/call), permissões, chave pela URL e ponte stdio. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-mcp-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';

const db = require('../src/db');
const auth = require('../src/auth');
const { createApp } = require('../src/app');

const PASS = `Pw-${crypto.randomBytes(8).toString('hex')}`;
let server;
let base;
let adminKey;
let authorKey;
let id = 0;

async function rpc(method, params, { key = '__admin__', url = '/mcp', headers = {} } = {}) {
  if (key === '__admin__') key = url === '/mcp' ? adminKey : null; // sem chave explícita: admin (anônimo = key: null)
  const res = await fetch(base + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}
const call = async (name, args, opts) => {
  const r = await rpc('tools/call', { name, arguments: args }, opts);
  const res = r.body.result;
  return { ...res, data: res && !res.isError ? JSON.parse(res.content[0].text) : null, text: res?.content?.[0]?.text };
};

test.before(async () => {
  db.open(':memory:');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: PASS, role: 'admin' });
  const authorId = auth.createUser({ email: 'aut@exemplo.com', name: 'Aut', password: PASS, role: 'author' });
  adminKey = auth.createApiKey(adminId, 'claude').key;
  authorKey = auth.createApiKey(authorId, 'claude').key;
  const recipes = require('../src/recipes');
  recipes.create({ title: 'Bolo de cenoura', ingredients: '3 cenouras\n3 ovos\n2 xícaras de farinha', steps: 'Bata no liquidificador.\nAsse por 40 minutos.', category: undefined, tags: ['bolo'], status: 'published' }, adminId);
});
test.after(() => { server.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('initialize negocia a versão do protocolo e informa ferramentas', async () => {
  const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } }, { key: adminKey });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.protocolVersion, '2025-06-18');
  assert.deepEqual(r.body.result.capabilities, { tools: { listChanged: false } });
  assert.equal(r.body.result.serverInfo.name, 'chef-receitas');
  assert.match(r.body.result.instructions, /rascunho/);
  const unknown = await rpc('initialize', { protocolVersion: '1999-01-01' }, { key: adminKey });
  assert.equal(unknown.body.result.protocolVersion, '2025-11-25', 'versão desconhecida → a mais nova que o servidor suporta');
  // notificação: 202 sem corpo
  const n = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(n.status, 202);
  assert.equal(await n.text(), '');
  assert.deepEqual((await rpc('ping', {}, { key: adminKey })).body.result, {});
  assert.equal((await rpc('metodo/inexistente', {}, { key: adminKey })).body.error.code, -32601);
  assert.equal((await fetch(`${base}/mcp`)).status, 405, 'GET (SSE) não é oferecido');
});

test('ferramentas visíveis conforme a conta: visitante, autor e admin', async () => {
  const names = async (key) => (await rpc('tools/list', {}, { key })).body.result.tools.map((t) => t.name);
  const anonRes = await rpc('tools/list', {}, { key: null });
  assert.equal(anonRes.status, 401, 'sem login: 401 para o cliente abrir o login OAuth');
  assert.match(anonRes.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
  const author = await names(authorKey);
  const admin = await names(adminKey);
  assert.ok(author.includes('criar_receita') && !author.includes('oportunidades_google'));
  assert.ok(admin.includes('oportunidades_google') && admin.includes('adicionar_produto_afiliado'));
  const tools = (await rpc('tools/list', {}, { key: adminKey })).body.result.tools;
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object', t.name);
    assert.equal(typeof t.annotations.readOnlyHint, 'boolean', t.name);
  }
  assert.equal(tools.find((t) => t.name === 'excluir_receita').annotations.destructiveHint, true);
  const denied = await call('oportunidades_google', {}, { key: authorKey });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /administradores/);
  assert.equal((await rpc('tools/list', {}, { key: 'chef_invalida_000000000000000000000' })).status, 401);
});

test('buscar, ver, criar (rascunho), atualizar, publicar e excluir receita pelo MCP', async () => {
  const found = await call('buscar_receitas', { q: 'cenoura' });
  assert.equal(found.isError, false);
  assert.equal(found.data.total, 1);
  const r0 = found.data.receitas[0];
  assert.equal(r0.titulo, 'Bolo de cenoura');
  assert.match(r0.url, new RegExp(`^${base}/receita/bolo-de-cenoura$`), 'link público, não o endereço interno');
  const full = await call('ver_receita', { ref: r0.codigo });
  assert.equal(full.data.ingredients.length, 3);
  assert.equal((await call('ver_receita', {})).isError, true, 'campo obrigatório');
  assert.equal((await call('ver_receita', { ref: 'nao-existe' })).isError, true);

  const created = await call('criar_receita', { title: 'Pão de queijo', ingredients: ['500 g de polvilho', '2 ovos', '200 g de queijo'], steps: 'Misture tudo.\nFaça bolinhas.\nAsse por 25 minutos.' }, { key: authorKey });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.data.status, 'draft', 'rascunho por padrão');
  const pub = await call('atualizar_receita', { ref: created.data.codigo, status: 'published', tips: 'Use queijo meia cura.' }, { key: authorKey });
  assert.equal(pub.data.status, 'published');
  // autor não altera receita de outra pessoa
  const other = await call('atualizar_receita', { ref: r0.codigo, title: 'Hack' }, { key: authorKey });
  assert.equal(other.isError, true);
  const del = await call('excluir_receita', { ref: created.data.codigo }, { key: authorKey });
  assert.equal(del.isError, false);
  assert.equal((await call('ver_receita', { ref: created.data.codigo })).isError, true);
});

test('categorias, tags, aleatória, estatísticas e moderação', async () => {
  assert.ok(Array.isArray((await call('listar_categorias', {})).data));
  assert.ok((await call('listar_tags', {})).data.some((t) => t.tag === 'bolo'));
  assert.equal((await call('receita_aleatoria', {})).data.title, 'Bolo de cenoura');
  assert.ok(Array.isArray((await call('receitas_parecidas', { ref: 'bolo-de-cenoura' })).data));
  const st = await call('estatisticas', {}, { key: adminKey });
  assert.ok(st.data.published >= 1);
  assert.ok(Array.isArray((await call('comentarios_para_moderar', {}, { key: adminKey })).data));
});

test('chave pela URL (/mcp/k/<chave>) para conectores sem cabeçalho; origem estranha é recusada', async () => {
  const r = await rpc('tools/list', {}, { url: `/mcp/k/${adminKey}` });
  assert.equal(r.status, 200);
  assert.ok(r.body.result.tools.some((t) => t.name === 'oportunidades_google'));
  assert.equal((await rpc('tools/list', {}, { url: '/mcp/k/chef_naoexiste000000000000000000' })).status, 401);
  const evil = await rpc('tools/list', {}, { key: adminKey, headers: { origin: 'https://site-malicioso.com' } });
  assert.equal(evil.status, 403);
  const ok = await rpc('tools/list', {}, { key: adminKey, headers: { origin: base } });
  assert.equal(ok.status, 200);
});

test('ponte stdio (Claude Desktop) repassa mensagens e respostas', async () => {
  const script = (await (await fetch(`${base}/mcp-stdio.js`)).text());
  assert.match(script, /CHEF_API_KEY/);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'mcp-stdio.js')], { env: { ...process.env, CHEF_URL: base, CHEF_API_KEY: adminKey } });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'buscar_receitas', arguments: { q: 'bolo' } } })}\n`);
  for (let i = 0; i < 100 && lines.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  child.stdin.end();
  await new Promise((r) => child.once('exit', r));
  assert.equal(lines.length, 2, 'notificação não gera resposta');
  assert.equal(lines.find((l) => l.id === 1).result.serverInfo.name, 'chef-receitas');
  assert.equal(JSON.parse(lines.find((l) => l.id === 2).result.content[0].text).total, 1);
});

test('documentação: /api/docs lista todas as ferramentas MCP e o painel mostra como conectar', async () => {
  const docs = await (await fetch(`${base}/api/docs`)).text();
  assert.match(docs, /id="mcp"/);
  for (const [name] of require('../src/mcp').TOOLS) assert.ok(docs.includes(`<code>${name}</code>`), name);
  const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'adm@exemplo.com', password: PASS }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const panel = await (await fetch(`${base}/admin/api`, { headers: { cookie } })).text();
  assert.match(panel, /Conectar ao Claude \(MCP\)/);
  assert.match(panel, /\/mcp\/k\/SUA_CHAVE/);
  assert.match(panel, /claude mcp add --transport http chef/);
});
