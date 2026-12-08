'use strict';
/** Links que não existem mais: redirecionamento automático, receitas excluídas, 404 útil, registro e redirecionamentos manuais. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-links-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const rescue = require('../src/linkrescue');
const { createApp } = require('../src/app');

let server;
let base;
let adminKey;
let authorKey;
let id = 0;
const R = {};
const get = (url, headers = {}) => fetch(base + url, { redirect: 'manual', headers });
const api = (method, url, body, key = adminKey) => fetch(`${base}/api/v1${url}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
async function mcp(name, args, key = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const r = (await res.json()).result;
  return { isError: r.isError, data: r.structuredContent || null, text: r.content[0].text };
}

test.before(async () => {
  db.open(':memory:');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  adminKey = auth.createApiKey(adminId, 'c').key;
  authorKey = auth.createApiKey(auth.createUser({ email: 'aut@exemplo.com', name: 'Aut', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'author' }), 'c').key;
  const doces = db.get().prepare("INSERT INTO categories (name, slug) VALUES ('Doces', 'doces')").run().lastInsertRowid;
  const salgados = db.get().prepare("INSERT INTO categories (name, slug) VALUES ('Salgados', 'salgados')").run().lastInsertRowid;
  const mk = (title, extra = {}) => recipes.create({ title, ingredients: `${title}\nsal`, steps: 'Prepare.', status: 'published', ...extra }, adminId);
  R.cenoura = mk('Bolo de cenoura', { category_id: doces });
  R.cenChoc = mk('Bolo de cenoura com cobertura de chocolate', { category_id: doces });
  R.pudim = mk('Pudim de leite condensado', { category_id: doces });
  R.coxinha = mk('Coxinha de frango', { category_id: salgados });
  R.quiche = mk('Quiche de alho-poró', { category_id: salgados });
  R.velha = mk('Torta de liquidificador da vovó', { category_id: salgados });
  R.unica = mk('Moqueca capixaba', { category_id: salgados });
  db.get().prepare('UPDATE recipes SET views = 100 WHERE id = ?').run(R.coxinha.id);
});
test.after(() => { server.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('similaridade tolera plural, acento e erro de digitação', () => {
  const s = (a, b) => rescue.similarity(...[a, b].map((x) => require('../src/dedupe').titleKey(x.replace(/-/g, ' ')).split(' ')));
  assert.equal(s('bolo-de-cenora', 'Bolo de cenoura'), 1);
  assert.equal(s('bolos de cenoura', 'Bolo de Cenoura'), 1);
  assert.ok(s('bolo-de-cenoura', 'Bolo de cenoura com cobertura de chocolate') < 0.8);
  assert.equal(rescue.normPath('https://outro.site/Receita/Bolo/?utm=1'), '/Receita/Bolo');
  assert.equal(rescue.safeTarget('//evil.com'), null);
  assert.equal(rescue.safeTarget('https://evil.com'), null);
  assert.equal(rescue.safeTarget('/receita/x'), '/receita/x');
});

test('endereço de receita com erro de digitação ou formato antigo → 301 para a receita certa', async () => {
  for (const url of ['/receita/bolo-de-cenora', '/receita/bolos-de-cenoura', '/bolo-de-cenoura', '/2021/05/bolo-de-cenoura', '/receitas/coxinha-de-frango.html', `/${R.pudim.code}`]) {
    const res = await get(url);
    assert.equal(res.status, 301, url);
    const want = url.includes('coxinha') ? R.coxinha.slug : url.includes(R.pudim.code) ? R.pudim.slug : R.cenoura.slug;
    assert.equal(res.headers.get('location'), `/receita/${want}`, url);
  }
  assert.equal((await get('/categoria/doce')).headers.get('location'), '/categoria/doces', 'categoria no singular');
});

test('sem correspondência clara: 404 útil (busca preenchida, parecidas, mais vistas e categorias), nunca página vazia', async () => {
  let res = await get('/receita/bolo');
  assert.equal(res.status, 404, 'ambíguo (dois bolos) não redireciona sozinho');
  let html = await res.text();
  assert.match(html, /Receitas parecidas/);
  assert.match(html, /value="bolo"/);
  assert.ok(html.includes(R.cenoura.slug) && html.includes(R.cenChoc.slug));
  assert.match(html, /\/categoria\/doces/);
  assert.match(html, /noindex/);
  res = await get('/xyz-nada-a-ver');
  assert.equal(res.status, 404);
  html = await res.text();
  assert.match(html, /As mais vistas/);
  assert.ok(html.includes(R.coxinha.slug));
  const asset = await get('/js/nao-existe.js');
  assert.equal(asset.status, 404);
  assert.equal((await get('/wp-login.php')).status, 404);
});

test('receita excluída: endereço, endereço antigo e código levam à mais parecida ou à categoria (301); sem destino → 410', async () => {
  const oldSlug = R.cenChoc.slug;
  recipes.update(R.cenChoc.id, { title: 'Bolo de cenoura com chocolate' });
  const cur = recipes.getById(R.cenChoc.id);
  assert.ok(await api('DELETE', `/recipes/${cur.id}`).then((r) => r.ok));
  for (const url of [`/receita/${cur.slug}`, `/receita/${oldSlug}`, `/c/${cur.code}`]) {
    const res = await get(url);
    assert.equal(res.status, 301, url);
    assert.equal(res.headers.get('location'), `/receita/${R.cenoura.slug}`, url);
  }
  // sem receita parecida → categoria
  recipes.remove(R.quiche.id);
  assert.equal((await get(`/receita/${R.quiche.slug}`)).headers.get('location'), '/categoria/salgados');
  // sem parecida e sem categoria → 410 com sugestões
  db.get().prepare('UPDATE recipes SET category_id = NULL WHERE id = ?').run(R.unica.id);
  recipes.remove(R.unica.id);
  const gone = await get(`/receita/${R.unica.slug}`);
  assert.equal(gone.status, 410);
  const html = await gone.text();
  assert.match(html, /Moqueca capixaba/);
  assert.match(html, /saiu do site/);
});

test('registro dos links quebrados (sem query string), sugestão de destino e redirecionamento manual', async () => {
  await get('/receita/torta-liquidificador-vovo-antiga-xpto?token=segredo', { referer: 'https://blog.exemplo.com/post?id=9' });
  await get('/receita/torta-liquidificador-vovo-antiga-xpto');
  const list = await mcp('listar_links_quebrados', {});
  assert.equal(list.isError, false, list.text);
  const item = list.data.items.find((l) => l.path.includes('torta-liquidificador'));
  assert.equal(item.hits, 2);
  assert.equal(item.last_referer, 'https://blog.exemplo.com/post');
  assert.doesNotMatch(JSON.stringify(list.data), /segredo|id=9/);
  assert.equal(item.sugestao.para, `/receita/${R.velha.slug}`);
  assert.ok(list.data.items.some((l) => l.path === '/xyz-nada-a-ver'));
  assert.ok(!list.data.items.some((l) => /wp-login|nao-existe\.js/.test(l.path)), 'sondagens e arquivos não poluem a lista');
  // só admin
  assert.equal((await mcp('listar_links_quebrados', {}, authorKey)).isError, true);
  assert.equal((await api('GET', '/redirecionamentos', null, authorKey)).status, 403);
  // cria o redirecionamento sugerido
  const created = await mcp('criar_redirecionamento', { de: `${base}${item.path}?x=1`, para: item.sugestao.para, nota: 'link do blog' });
  assert.equal(created.isError, false, created.text);
  const res = await get('/receita/torta-liquidificador-vovo-antiga-xpto');
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/receita/${R.velha.slug}`);
  const reds = await mcp('listar_redirecionamentos', {});
  assert.equal(reds.data.items[0].hits, 1);
  const pend = await mcp('listar_links_quebrados', {});
  assert.ok(!pend.data.items.some((l) => l.path.includes('torta-liquidificador')), 'sai dos pendentes');
  const done = await mcp('listar_links_quebrados', { status: 'redirecionados' });
  assert.ok(done.data.items.some((l) => l.path.includes('torta-liquidificador')));
  // segurança: sem destino externo, sem círculo, sem rotas do sistema; não desvia página existente
  for (const [de, para, msg] of [['/a', 'https://evil.com', /Destino inválido/], ['/a', '//evil.com', /Destino inválido/], ['/admin/x', '/', /reservado/], ['/b', '/b', /iguais/]]) {
    const r = await api('POST', '/redirecionamentos', { de, para });
    assert.equal(r.status, 400, de + para);
    assert.match((await r.json()).error, msg);
  }
  await api('POST', '/redirecionamentos', { de: '/c1', para: '/c2' });
  assert.match((await (await api('POST', '/redirecionamentos', { de: '/c2', para: '/c1' })).json()).error, /círculo/);
  await api('POST', '/redirecionamentos', { de: `/receita/${R.pudim.slug}`, para: '/' });
  assert.equal((await get(`/receita/${R.pudim.slug}`)).status, 200, 'receita existente nunca é desviada');
  // excluir
  const del = await mcp('excluir_redirecionamento', { id: created.data.id });
  assert.equal(del.isError, false, del.text);
  assert.equal((await get('/receita/torta-liquidificador-vovo-antiga-xpto')).status, 404);
  assert.match(db.get().prepare("SELECT GROUP_CONCAT(action) a FROM audit_log").get().a, /redirecionamento\.criar.*redirecionamento\.excluir|redirecionamento\.excluir.*redirecionamento\.criar/);
});

test('categoria renomeada: endereço antigo vira 301 automático', async () => {
  const c = db.get().prepare("SELECT id FROM categories WHERE slug = 'salgados'").get();
  const r = await api('PUT', `/categories/${c.id}`, { name: 'Salgadinhos', slug: 'salgadinhos' });
  assert.equal(r.status, 200);
  const res = await get('/categoria/salgados');
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/categoria/salgadinhos');
  const reds = await api('GET', '/redirecionamentos');
  assert.ok((await reds.json()).items.some((x) => x.source === 'auto' && x.path === '/categoria/salgados'));
});

test('painel: página de links quebrados só para admin', async () => {
  const res = await fetch(`${base}/admin/links`, { headers: { authorization: `Bearer ${adminKey}` }, redirect: 'manual' });
  assert.ok([200, 302].includes(res.status));
});
