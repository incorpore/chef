'use strict';
/**
 * Imagens do ChatGPT → Chef (testes AUTOMATIZADOS do servidor; T07–T15 do plano).
 * Um servidor local faz o papel das URLs temporárias do ChatGPT. Os testes reais (T02–T04, T16, T17)
 * só podem ser feitos dentro do ChatGPT.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-mcpi-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';
process.env.IMPORT_ALLOW_PRIVATE = '1';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const settings = require('../src/settings');
const { createApp } = require('../src/app');

let server;
let fake;
let base;
let F;
let adminKey;
let authorKey;
const imgs = {};
let id = 0;
const R = {};

/** "Foto" única: degradê + formas em posições diferentes (hash perceptual diferente para cada uma). */
const photo = (seed, w = 1536, h = 1024, fmt = 'png') => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="${seed % 2}" y1="0" x2="${1 - (seed % 2)}" y2="1"><stop offset="0" stop-color="hsl(${seed * 47 % 360},70%,${30 + seed * 7 % 40}%)"/><stop offset="1" stop-color="hsl(${seed * 91 % 360},60%,${20 + seed * 13 % 50}%)"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${(seed * 173) % w}" cy="${(seed * 97) % h}" r="${h / 4}" fill="#fff" opacity=".7"/><rect x="${(seed * 311) % w}" y="${(seed * 53) % h}" width="${w / 5}" height="${h / 6}" fill="#000" opacity=".5"/></svg>`))[fmt]().toBuffer();

async function call(name, args, key = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const r = (await res.json()).result;
  return r.structuredContent || JSON.parse(r.content[0].text);
}
const file = (name) => ({ download_url: `${F}/files/${name}?sig=TEMPORARIA&exp=1`, file_id: `file_${name}`, mime_type: 'image/png', file_name: `${name}.png` });
const uploads = () => fs.readdirSync(process.env.UPLOADS_DIR).filter((f) => f.endsWith('.webp')).length;

test.before(async () => {
  for (let i = 1; i <= 12; i++) imgs[`p${i}`] = await photo(i);
  imgs.big = await photo(20, 3000, 2000);
  imgs.tall = await photo(21, 1000, 2000);
  imgs.jpg = await photo(22, 1536, 1024, 'jpeg');
  fake = http.createServer((req, res) => {
    const name = new URL(req.url, 'http://x').pathname.replace('/files/', '');
    if (name === 'expirada') { res.writeHead(403); return res.end(); }
    if (imgs[name]) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(imgs[name]); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  db.open(':memory:');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  const authorId = auth.createUser({ email: 'aut@exemplo.com', name: 'Aut', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'author' });
  adminKey = auth.createApiKey(adminId, 'c').key;
  authorKey = auth.createApiKey(authorId, 'c').key;
  const mk = (title, ing, extra = {}) => recipes.create({ title, ingredients: ing, steps: 'Misture tudo.\nAsse por 40 minutos.\nSirva.', tips: 'Use forma untada.', status: 'published', ...extra }, extra.author || adminId);
  R.cenoura = mk('Bolo de cenoura', '3 cenouras\n3 ovos\n2 xícaras de farinha\n1 xícara de açúcar');
  R.fuba = mk('Bolo de fubá', '2 xícaras de fubá\n3 ovos\n1 xícara de leite\n1 xícara de açúcar');
  R.fuba2 = mk('Bolo de Fubá', '2 xícaras de fubá\n3 ovos\n1 xícara de leite\n1 xícara de açúcar'); // duplicata provável
  R.pudim = mk('Pudim de leite', '1 lata de leite condensado\n2 medidas de leite\n3 ovos');
  R.feijoada = mk('Feijoada', '1 kg de feijão preto\n500 g de carnes');
  R.lasanha = mk('Lasanha', 'massa\nmolho\nqueijo');
  R.brigadeiro = mk('Brigadeiro', 'leite condensado\nchocolate');
  R.comCapa = mk('Torta com capa', 'a\nb', { cover: '/uploads/existente.jpg' });
  R.doAutor = mk('Receita do autor', 'x\ny', { author: authorId });
});
test.after(() => { server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('T01: todas as ferramentas de arquivo declaram openai/fileParams no tools/list', async () => {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const tools = (await res.json()).result.tools;
  const fp = Object.fromEntries(tools.filter((t) => t._meta?.['openai/fileParams']).map((t) => [t.name, t._meta['openai/fileParams']]));
  assert.deepEqual(fp, { testar_recebimento_arquivo: ['arquivo'], enviar_arquivo_nativo: ['arquivo'], definir_capa_arquivo: ['arquivo'], adicionar_foto_galeria_arquivo: ['arquivo'], definir_foto_passo_arquivo: ['arquivo'], definir_capas_lote: ['arquivos'], publicar_fotografia_validada: ['arquivo'], concluir_fotografia: ['arquivo'], receber_imagem_universal: ['arquivo'], testar_transferencia_imagem: ['arquivo'], concluir_fotografia_universal: ['arquivo'], entregar_fotografia: ['arquivo'] });
  const lote = tools.find((t) => t.name === 'definir_capas_lote');
  assert.equal(lote.inputSchema.properties.arquivos.type, 'array');
  assert.equal(lote.inputSchema.properties.arquivos.items.$ref, '#/$defs/OpenAIFile');
  assert.deepEqual(lote.inputSchema.$defs.OpenAIFile.required, ['download_url', 'file_id']);
});

test('buscar_receitas_sem_foto: filtros, duplicidades sinalizadas e puladas, autor só vê as suas', async () => {
  const r = await call('buscar_receitas_sem_foto', { quantidade: 50, ordem: 'title' });
  const codes = r.receitas.map((x) => x.titulo);
  assert.ok(!codes.includes('Torta com capa'));
  assert.equal(codes.filter((t) => /fub[aá]/i.test(t)).length, 1, 'só uma das duplicadas');
  assert.equal(r.puladas_por_duplicidade, 1);
  assert.ok(r.receitas.find((x) => /fub/i.test(x.titulo)).possiveis_duplicidades[0].motivo.includes('mesmo título'));
  const all = await call('buscar_receitas_sem_foto', { quantidade: 50, excluir_duplicadas: false });
  assert.equal(all.total, r.total + 1);
  const mine = await call('buscar_receitas_sem_foto', {}, authorKey);
  assert.deepEqual(mine.receitas.map((x) => x.titulo), ['Receita do autor']);
});

let lote;
test('preparar_lote_imagens: reserva 5 receitas com dados completos e orientações', async () => {
  lote = await call('preparar_lote_imagens', { quantidade: 5, ordem: 'title' });
  assert.equal(lote.status, 'ok');
  assert.match(lote.lote_id, /^lote_/);
  assert.equal(lote.receitas.length, 5);
  const it = lote.receitas[0];
  assert.ok(it.ingredientes.length >= 2 && it.modo_de_preparo[0].startsWith('1. '));
  assert.equal(it.status, 'pendente');
  assert.equal(it.idempotency_key, `${lote.lote_id}:${it.codigo}`);
  assert.ok(lote.orientacoes.some((o) => /montagem/.test(o)));
  // reservadas saem da busca
  const after = await call('buscar_receitas_sem_foto', { quantidade: 50 });
  assert.ok(lote.receitas.every((x) => !after.receitas.some((y) => y.codigo === x.codigo)));
  assert.equal(after.puladas_reservadas, 5);
});

test('T07/T08/T09: capa recebida vira WebP 1536×1024 com marca-d\'água, confirmada no banco; URL temporária não é guardada', async () => {
  const target = lote.receitas[0];
  const before = uploads();
  const r = await call('definir_capa_arquivo', { ref: target.codigo, arquivo: file('p1'), titulo: target.titulo, idempotency_key: target.idempotency_key });
  assert.equal(r.status, 'ok', r.erro);
  assert.equal(r.confirmado, true);
  assert.match(r.capa, /^\/uploads\/.+\.webp$/);
  assert.equal(r.marca_dagua, true);
  assert.deepEqual([r.largura, r.altura], [1536, 1024]);
  assert.equal(uploads(), before + 1);
  const out = fs.readFileSync(path.join(process.env.UPLOADS_DIR, path.basename(r.capa)));
  const meta = await sharp(out).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.exif, undefined, 'sem metadados');
  // marca-d'água altera a imagem em relação à versão sem marca
  settings.update({ imgWatermark: false });
  const plain = await call('enviar_arquivo_nativo', { arquivo: file('p1') });
  settings.update({ imgWatermark: true });
  assert.equal(plain.marca_dagua, false);
  assert.notEqual(plain.sha256_final, r.sha256_final);
  // receita confirma e lote marca como concluída
  const rec = recipes.getByCode(target.codigo);
  assert.equal(rec.cover, r.capa);
  const st = await call('consultar_lote_imagens', { lote_id: lote.lote_id });
  assert.equal(st.concluidas, 1);
  assert.equal(st.receitas[0].url, r.capa);
  // nada de URL temporária gravada
  const dump = JSON.stringify([db.get().prepare('SELECT * FROM media_files').all(), db.get().prepare('SELECT * FROM audit_log').all(), db.get().prepare('SELECT * FROM recipes').all()]);
  assert.doesNotMatch(dump, /TEMPORARIA|127\.0\.0\.1:\d+\/files/);
});

test('idempotência, T10 (não substitui sem autorização) e T11 (imagem duplicada em outra receita)', async () => {
  const target = lote.receitas[0];
  const n = uploads();
  const again = await call('definir_capa_arquivo', { ref: target.codigo, arquivo: file('p1'), titulo: target.titulo, idempotency_key: target.idempotency_key });
  assert.equal(again.idempotente, true);
  assert.equal(uploads(), n, 'repetir não cria arquivo');
  const noReplace = await call('definir_capa_arquivo', { ref: target.codigo, arquivo: file('p2') });
  assert.equal(noReplace.status, 'erro');
  assert.match(noReplace.erro, /já tem capa/);
  const other = lote.receitas[1];
  const dup = await call('definir_capa_arquivo', { ref: other.codigo, arquivo: file('p1'), titulo: other.titulo });
  assert.equal(dup.codigo, 409);
  assert.match(dup.erro, /mesma imagem já foi usada/);
  assert.equal(recipes.getByCode(other.codigo).cover, '');
  const replaced = await call('definir_capa_arquivo', { ref: target.codigo, arquivo: file('p3'), substituir_existente: true });
  assert.equal(replaced.substituiu, true);
});

test('T13: associações erradas no lote não gravam nada', async () => {
  const [, a, b] = lote.receitas;
  const n = uploads();
  const wrongTitle = await call('definir_capas_lote', { lote_id: lote.lote_id, arquivos: [file('p4'), file('p5')], associacoes: [{ indice_arquivo: 0, codigo: a.codigo, titulo: a.titulo }, { indice_arquivo: 1, codigo: b.codigo, titulo: 'Picanha na brasa' }] });
  assert.equal(wrongTitle.status, 'erro');
  assert.match(wrongTitle.erro, /não confere/);
  const sameIndex = await call('definir_capas_lote', { arquivos: [file('p4'), file('p5')], associacoes: [{ indice_arquivo: 0, codigo: a.codigo, titulo: a.titulo }, { indice_arquivo: 0, codigo: b.codigo, titulo: b.titulo }] });
  assert.match(sameIndex.erro, /mais de uma receita/);
  const outOfRange = await call('definir_capas_lote', { arquivos: [file('p4')], associacoes: [{ indice_arquivo: 3, codigo: a.codigo, titulo: a.titulo }] });
  assert.match(outOfRange.erro, /não existe/);
  const missing = await call('definir_capas_lote', { arquivos: [file('p4'), file('p5')], associacoes: [{ indice_arquivo: 0, codigo: a.codigo, titulo: a.titulo }] });
  assert.match(missing.erro, /exatamente uma associação/);
  const notInBatch = await call('definir_capas_lote', { lote_id: lote.lote_id, arquivos: [file('p4')], associacoes: [{ indice_arquivo: 0, codigo: R.comCapa.code, titulo: R.comCapa.title }] });
  assert.match(notInBatch.erro, /não faz parte do lote/);
  assert.equal(uploads(), n);
  assert.equal(recipes.getByCode(a.codigo).cover, '');
});

test('T12/T14: lote de cinco — parte agora, retoma depois; repetição não duplica', async () => {
  const [, a, b, c, d] = lote.receitas;
  const first = await call('definir_capas_lote', { lote_id: lote.lote_id, arquivos: [file('p6'), file('p7')], associacoes: [{ indice_arquivo: 1, codigo: b.codigo, titulo: b.titulo, idempotency_key: b.idempotency_key }, { indice_arquivo: 0, codigo: a.codigo, titulo: a.titulo, idempotency_key: a.idempotency_key }] });
  assert.equal(first.status, 'ok', JSON.stringify(first));
  assert.equal(first.lote.pendentes, 2);
  // a associação respeita o índice: arquivo 1 (p7) foi para b
  const shaP7 = crypto.createHash('sha256').update(imgs.p7).digest('hex');
  assert.equal(db.get().prepare('SELECT r.code FROM media_files m JOIN recipes r ON r.id = m.recipe_id WHERE m.sha256_original = ?').get(shaP7).code, b.codigo);
  // retomada: consulta mostra o que falta; reenviar tudo com as mesmas chaves só faz o que falta
  const st = await call('consultar_lote_imagens', { lote_id: lote.lote_id });
  assert.deepEqual(st.receitas.filter((x) => x.status === 'pendente').map((x) => x.codigo), [c.codigo, d.codigo]);
  const all = await call('definir_capas_lote', { lote_id: lote.lote_id, arquivos: [file('p6'), file('p7'), file('p8'), file('p9')], associacoes: [a, b, c, d].map((x, i) => ({ indice_arquivo: i, codigo: x.codigo, titulo: x.titulo, idempotency_key: x.idempotency_key })) });
  assert.equal(all.concluidas, 4);
  assert.equal(all.resultados.filter((x) => x.idempotente).length, 2);
  assert.equal(all.lote.concluidas, 5);
  assert.equal(all.lote.pendentes, 0);
});

test('galeria, foto de passo, redimensionamento sem deformar, marca não duplicada, permissões e URL expirada', async () => {
  const g = await call('adicionar_foto_galeria_arquivo', { ref: R.brigadeiro.code, arquivo: file('big'), legenda: 'Servido' });
  assert.equal(g.status, 'ok', g.erro);
  assert.deepEqual([g.largura, g.altura], [1536, 1024], '3000×2000 reduzida para 1536×1024');
  const tall = await call('adicionar_foto_galeria_arquivo', { ref: R.brigadeiro.code, arquivo: file('tall') });
  assert.deepEqual([tall.largura, tall.altura], [512, 1024], 'retrato: cabe na altura, sem deformar nem cortar');
  const s = await call('definir_foto_passo_arquivo', { ref: R.brigadeiro.code, passo: 2, arquivo: file('p10') });
  assert.equal(s.status, 'ok', s.erro);
  assert.equal(recipes.getByCode(R.brigadeiro.code).steps[1].image, s.foto);
  assert.equal(recipes.getByCode(R.brigadeiro.code).steps[1].timer, 2400, 'timer preservado');
  assert.match((await call('definir_foto_passo_arquivo', { ref: R.brigadeiro.code, passo: 2, arquivo: file('p11') })).erro, /já tem foto/);
  assert.match((await call('definir_foto_passo_arquivo', { ref: R.brigadeiro.code, passo: 9, arquivo: file('p11') })).erro, /não existe/);
  // imagem que já saiu do Chef marcada não recebe a marca de novo
  const sent = await call('enviar_arquivo_nativo', { arquivo: file('jpg') });
  const markedBytes = fs.readFileSync(path.join(process.env.UPLOADS_DIR, path.basename(sent.url)));
  imgs.reenvio = markedBytes;
  const re = await call('enviar_arquivo_nativo', { arquivo: file('reenvio') });
  assert.equal(re.marca_dagua, true);
  const mf = db.get().prepare('SELECT watermarked FROM media_files WHERE id = ?').get(re.media_id);
  assert.equal(mf.watermarked, 1);
  // permissões e erros
  assert.equal((await call('definir_capa_arquivo', { ref: R.cenoura.code, arquivo: file('p12') }, authorKey)).status, 'erro', 'autor não mexe na receita do admin');
  const exp = await call('definir_capa_arquivo', { ref: R.doAutor.code, arquivo: file('expirada') }, authorKey);
  assert.match(exp.erro, /expirou/);
  assert.equal(recipes.getByCode(R.doAutor.code).cover, '');
});

test('concorrência: duas capas ao mesmo tempo na mesma receita — só uma passa', async () => {
  const fresh = recipes.create({ title: 'Quiche de alho-poró', ingredients: 'massa\nalho-poró\novos', steps: 'Monte.\nAsse.', status: 'published' }, 1);
  const [x, y] = await Promise.all([
    call('definir_capa_arquivo', { ref: fresh.code, arquivo: file('p11') }),
    call('definir_capa_arquivo', { ref: fresh.code, arquivo: file('p12') }),
  ]);
  const oks = [x, y].filter((r) => r.status === 'ok').length;
  assert.equal(oks, 1, JSON.stringify([x, y]));
  assert.match([x, y].find((r) => r.status === 'erro').erro, /recebendo uma imagem agora|já tem capa/);
});

test('marca-d\'água: prévia, logo SVG sanitizado e restauração', async () => {
  const cookieLogin = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'adm@exemplo.com', password: 'x' }) });
  void cookieLogin;
  const prev = await fetch(`${base}/api/v1/imagens/previa-marca`, { headers: { authorization: `Bearer ${adminKey}` } });
  assert.equal(prev.headers.get('content-type'), 'image/webp');
  assert.equal((await sharp(Buffer.from(await prev.arrayBuffer())).metadata()).width, 1536);
  const evil = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><image href="https://evil.example/x.png"/><circle cx="5" cy="5" r="4" fill="red"/></svg>';
  const put = await fetch(`${base}/api/v1/imagens/marca-logo`, { method: 'PUT', headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ svg: evil }) });
  assert.equal(put.status, 200);
  const saved = fs.readFileSync(path.join(process.env.DATA_DIR, 'watermark-logo.svg'), 'utf8');
  assert.doesNotMatch(saved, /script|onload|evil\.example/);
  assert.match(saved, /<circle/);
  assert.equal(settings.all().imgWatermarkLogo, 'svg');
  const withLogo = await call('enviar_arquivo_nativo', { arquivo: file('p9') });
  assert.equal(withLogo.status, 'ok');
  assert.equal((await fetch(`${base}/api/v1/imagens/marca-logo`, { method: 'DELETE', headers: { authorization: `Bearer ${adminKey}` } })).status, 200);
  assert.equal(settings.all().imgWatermarkLogo, '');
  assert.equal((await fetch(`${base}/api/v1/imagens/previa-marca`, { headers: { authorization: `Bearer ${authorKey}` } })).status, 403);
  assert.equal((await fetch(`${base}/api/v1/settings`, { method: 'PUT', headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ imgTargetWidth: 99999, imgQuality: 5 }) })).status, 200);
  assert.deepEqual([settings.all().imgTargetWidth, settings.all().imgQuality], [4096, 40], 'faixas respeitadas');
});
