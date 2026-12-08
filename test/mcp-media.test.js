'use strict';
/** MCP: fotos (capa, galeria, passos), vídeos, upload por link/base64, arquivos, categorias, produtos, massa, configurações. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-mcpm-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';
process.env.IMPORT_ALLOW_PRIVATE = '1'; // o "site externo" dos testes roda em 127.0.0.1

const db = require('../src/db');
const auth = require('../src/auth');
const { createApp } = require('../src/app');

const PASS = `Pw-${crypto.randomBytes(8).toString('hex')}`;
let server;
let fake;
let base;
let F;
let adminKey;
let authorKey;
let png;
let jpg;
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 1)]);
let id = 0;

async function call(name, args, key = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const body = await res.json();
  const r = body.result;
  return { isError: r.isError, text: r.content[0].text, data: r.isError ? null : JSON.parse(r.content[0].text) };
}

test.before(async () => {
  png = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#c0392b' } }).png().toBuffer();
  jpg = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#2e8b57' } }).jpeg().toBuffer();
  fake = http.createServer((req, res) => {
    if (req.url === '/foto.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(jpg); }
    if (req.url === '/video.mp4') { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(mp4); }
    if (req.url === '/falso.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end('<html>não é foto</html>'); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  db.open(':memory:');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminKey = auth.createApiKey(auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: PASS, role: 'admin' }), 'c').key;
  authorKey = auth.createApiKey(auth.createUser({ email: 'aut@exemplo.com', name: 'Aut', password: PASS, role: 'author' }), 'c').key;
});
test.after(() => { server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

let recipe;

test('capa: base64, link externo (baixado e otimizado), crédito, troca e remoção', async () => {
  recipe = (await call('criar_receita', { title: 'Lasanha de berinjela', ingredients: '2 berinjelas\n300 g de queijo', steps: 'Fatie a berinjela.\nMonte as camadas.\nAsse por 30 minutos.' }, authorKey)).data;
  let r = await call('definir_capa', { ref: recipe.codigo, base64: `data:image/png;base64,${png.toString('base64')}`, nome_arquivo: 'capa.png' }, authorKey);
  assert.equal(r.isError, false, r.text);
  assert.match(r.data.capa, /^\/uploads\/.+\.webp$/, 'foto convertida para WebP');
  r = await call('definir_capa', { ref: recipe.codigo, url: `${F}/foto.jpg`, credito: 'Foto: Ana', credito_url: 'https://exemplo.com/ana' }, authorKey);
  assert.match(r.data.capa, /^\/uploads\//, 'link externo vira arquivo do site');
  assert.equal(r.data.credito_capa, 'Foto: Ana');
  const bad = await call('definir_capa', { ref: recipe.codigo, url: `${F}/falso.jpg` }, authorKey);
  assert.equal(bad.isError, true);
  const garbage = await call('definir_capa', { ref: recipe.codigo, base64: Buffer.from('não é uma imagem de verdade').toString('base64') }, authorKey);
  assert.equal(garbage.isError, true);
  assert.match(garbage.text, /não é uma imagem/);
  assert.equal((await call('definir_capa', { ref: recipe.codigo }, authorKey)).isError, true, 'sem url nem base64');
  r = await call('remover_capa', { ref: recipe.codigo }, authorKey);
  assert.equal(r.data.capa, '(capa ilustrada automática)');
});

test('galeria: adicionar (com posição), substituir, remover', async () => {
  const up = (await call('enviar_arquivo', { base64: jpg.toString('base64') }, authorKey)).data.url;
  let r = await call('adicionar_foto_galeria', { ref: recipe.codigo, url: up, legenda: 'Pronta' }, authorKey);
  r = await call('adicionar_foto_galeria', { ref: recipe.codigo, base64: png.toString('base64'), legenda: 'Montagem', posicao: 1 }, authorKey);
  assert.deepEqual(r.data.galeria.map((g) => g.legenda), ['Montagem', 'Pronta']);
  r = await call('substituir_foto_galeria', { ref: recipe.codigo, numero: 2, url: `${F}/foto.jpg`, legenda: 'Servida' }, authorKey);
  assert.equal(r.data.galeria[1].legenda, 'Servida');
  assert.notEqual(r.data.galeria[1].url, up);
  assert.equal((await call('substituir_foto_galeria', { ref: recipe.codigo, numero: 9, legenda: 'x' }, authorKey)).isError, true);
  r = await call('remover_foto_galeria', { ref: recipe.codigo, numero: 1 }, authorKey);
  assert.deepEqual(r.data.galeria.map((g) => g.legenda), ['Servida']);
});

test('vídeo: YouTube fica como link, MP4 externo é baixado, base64 e remoção', async () => {
  let r = await call('definir_video', { ref: recipe.codigo, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, authorKey);
  assert.equal(r.data.video, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  r = await call('definir_video', { ref: recipe.codigo, url: `${F}/video.mp4` }, authorKey);
  assert.match(r.data.video, /^\/uploads\/.+\.mp4$/);
  r = await call('definir_video', { ref: recipe.codigo, base64: mp4.toString('base64') }, authorKey);
  assert.match(r.data.video, /^\/uploads\/.+\.mp4$/);
  r = await call('remover_video', { ref: recipe.codigo }, authorKey);
  assert.equal(r.data.video, null);
});

test('foto de passo, ver mídia, listar e excluir arquivos', async () => {
  let r = await call('definir_foto_do_passo', { ref: recipe.codigo, passo: 2, base64: jpg.toString('base64') }, authorKey);
  assert.equal(r.data.passos_com_foto[0].passo, 2);
  const full = await call('ver_receita', { ref: recipe.codigo });
  assert.equal(full.data.steps[2].timer, 1800, 'timer do passo preservado ao mexer nas fotos');
  assert.equal((await call('definir_foto_do_passo', { ref: recipe.codigo, passo: 7, base64: jpg.toString('base64') }, authorKey)).isError, true);
  r = await call('remover_foto_do_passo', { ref: recipe.codigo, passo: 2 }, authorKey);
  assert.deepEqual(r.data.passos_com_foto, []);
  assert.equal((await call('ver_midia_da_receita', { ref: recipe.codigo })).data.titulo, 'Lasanha de berinjela');
  const files = (await call('listar_arquivos', {}, authorKey)).data;
  assert.ok(files.length >= 5);
  assert.ok((await call('listar_arquivos', { tipo: 'video' }, authorKey)).data.every((f) => f.type === 'video'));
  assert.equal((await call('excluir_arquivo', { id: files[0].id }, authorKey)).isError, false);
  // autor não mexe em receita de outra pessoa
  const other = (await call('criar_receita', { title: 'Do admin', ingredients: 'a\nb', steps: 'x\ny' })).data;
  assert.equal((await call('definir_capa', { ref: other.codigo, base64: jpg.toString('base64') }, authorKey)).isError, true);
});

test('gestão: duplicar, massa, categorias, produtos, configurações e SEO; permissões', async () => {
  const dup = (await call('duplicar_receita', { ref: recipe.codigo }, authorKey)).data;
  assert.equal(dup.status, 'draft');
  const bulk = (await call('receitas_em_massa', { ids: [recipe.id, dup.id], acao: 'publish' }, authorKey)).data;
  assert.equal(bulk.done, 2);
  assert.equal((await call('criar_categoria', { nome: 'Massas' }, authorKey)).isError, true, 'autor não cria categoria');
  const cat = (await call('criar_categoria', { nome: 'Massas', descricao: 'Lasanhas e macarrões' })).data;
  assert.ok(cat.icon);
  assert.equal((await call('atualizar_categoria', { id: cat.id, nome: 'Massas e lasanhas' })).data.name, 'Massas e lasanhas');
  assert.equal((await call('receitas_em_massa', { ids: [recipe.id], acao: 'category', categoria_id: cat.id })).data.done, 1);
  assert.equal((await call('excluir_categoria', { id: cat.id })).isError, false);
  // produtos
  const p = (await call('adicionar_produto_afiliado', { url: 'B0FORMA251' })).data;
  assert.ok(p.id);
  assert.equal((await call('atualizar_produto', { id: p.id, preco: 'R$ 49,90', utensilio: 'forma:25', ativo: false })).data.utensilio, 'forma:25');
  const list = (await call('listar_produtos', {}, authorKey)).data;
  assert.equal(list[0].ativo, false);
  assert.equal((await call('excluir_produto', { id: p.id }, authorKey)).isError, true);
  assert.equal((await call('excluir_produto', { id: p.id })).isError, false);
  // configurações e SEO
  assert.equal((await call('alterar_configuracoes', { valores: { tagline: 'Receitas testadas' } })).data.tagline, 'Receitas testadas');
  assert.equal((await call('alterar_configuracoes', { valores: { themeColor: 'vermelho' } })).isError, true, 'formato validado');
  assert.equal((await call('ver_configuracoes', {})).data.tagline, 'Receitas testadas');
  assert.equal((await call('seo_automatico', {})).data.ligado, true);
  assert.equal((await call('ver_configuracoes', {}, authorKey)).isError, true);
  // vincular produto e excluir comentário/receitas em massa
  assert.equal((await call('receitas_em_massa', { ids: [dup.id], acao: 'delete' }, authorKey)).data.done, 1);
});
