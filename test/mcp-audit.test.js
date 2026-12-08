'use strict';
/** MCP: auditar_midias_receitas e limpar_fotos_receitas_lote (simulação, transação, preservação, idempotência). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-mcpa-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const { createApp } = require('../src/app');

let server;
let base;
let adminKey;
let authorKey;
let id = 0;
const R = {};
const files = ['capa-a.webp', 'g1.webp', 'g2.webp', 'passo.webp', 'capa-b.webp', 'capa-k.webp', 'gk.webp', 'capa-aut.webp'];

async function call(name, args, key = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const r = (await res.json()).result;
  return { isError: r.isError, data: r.structuredContent || null, text: r.content[0].text };
}
const snapshot = () => db.get().prepare('SELECT code, cover, images, steps, video, ingredients FROM recipes ORDER BY id').all();

test.before(async () => {
  db.open(':memory:');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  const authorId = auth.createUser({ email: 'aut@exemplo.com', name: 'Aut', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'author' });
  adminKey = auth.createApiKey(adminId, 'c').key;
  authorKey = auth.createApiKey(authorId, 'c').key;
  for (const f of files) fs.writeFileSync(path.join(process.env.UPLOADS_DIR, f), 'x');
  R.a = recipes.create({ title: 'Bolo completo', cover: '/uploads/capa-a.webp', images: [{ url: '/uploads/g1.webp', caption: 'um' }, { url: '/uploads/g2.webp' }], video: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', ingredients: '3 ovos\n2 xícaras de farinha', steps: [{ text: 'Bata tudo por 5 minutos.', image: '/uploads/passo.webp', group: 'Massa' }, { text: 'Asse por 40 minutos.' }], status: 'published' }, adminId);
  R.b = recipes.create({ title: 'Só capa', cover: '/uploads/capa-b.webp', ingredients: 'a\nb', steps: 'x\ny', status: 'draft' }, adminId);
  R.k = recipes.create({ title: 'Preservada', code: 'KYM9J5', cover: '/uploads/capa-k.webp', images: [{ url: '/uploads/gk.webp' }], ingredients: 'a\nb', steps: 'x\ny', status: 'published' }, adminId);
  R.aut = recipes.create({ title: 'Do autor', cover: '/uploads/capa-aut.webp', ingredients: 'a\nb', steps: 'x\ny', status: 'published' }, authorId);
  R.none = recipes.create({ title: 'Sem fotos', ingredients: 'a\nb', steps: 'x\ny', status: 'published' }, adminId);
  db.get().prepare("INSERT INTO media_files (url, sha256_original, sha256_final, recipe_id, usage) VALUES ('/uploads/capa-a.webp', 'aa', 'bb', ?, 'capa')").run(R.a.id);
});
test.after(() => { server.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('auditar_midias_receitas: contagens por tipo; autor vê só as suas', async () => {
  const r = await call('auditar_midias_receitas', { detalhar: true });
  assert.equal(r.isError, false);
  assert.deepEqual(r.data.receitas, { total: 5, com_capa: 4, sem_capa: 1, com_galeria: 2, com_fotos_nos_passos: 1, com_alguma_foto: 4, sem_nenhuma_foto: 1, com_video: 1 });
  assert.deepEqual(r.data.fotografias, { capas: 4, galeria: 3, passos: 1, total: 8 });
  assert.equal(r.data.receitas_com_fotos.length, 4);
  const pub = await call('auditar_midias_receitas', { status: 'published' });
  assert.equal(pub.data.receitas.total, 4);
  const mine = await call('auditar_midias_receitas', {}, authorKey);
  assert.deepEqual([mine.data.receitas.total, mine.data.fotografias.capas], [1, 1]);
});

test('limpar: simula por padrão (nada muda) e recusa pedidos fora do permitido', async () => {
  const before = snapshot();
  const sim = await call('limpar_fotos_receitas_lote', { preservar_codigos: ['KYM9J5'] });
  assert.equal(sim.data.simulado, true);
  assert.deepEqual(sim.data.fotografias_desvinculadas, { capas: 3, galeria: 2, passos: 1, total: 6 });
  assert.equal(sim.data.receitas_afetadas, 3);
  assert.deepEqual(sim.data.receitas_preservadas, ['KYM9J5']);
  assert.deepEqual(snapshot(), before, 'simulação não altera nada');
  assert.match((await call('limpar_fotos_receitas_lote', { excluir_arquivos: true })).text, /não apaga arquivos/);
  assert.match((await call('limpar_fotos_receitas_lote', { preservar_videos: false })).text, /não remove vídeos/);
  assert.match((await call('limpar_fotos_receitas_lote', { simular: false })).text, /idempotency_key/);
  assert.match((await call('limpar_fotos_receitas_lote', { remover_capas: false, remover_galerias: false, remover_fotos_passos: false })).text, /Nada a fazer/);
  // autor: só a própria receita entra na conta
  const mine = await call('limpar_fotos_receitas_lote', {}, authorKey);
  assert.equal(mine.data.receitas_afetadas, 1);
  assert.equal(mine.data.detalhes[0].codigo, R.aut.code);
});

test('limpar: aplica numa transação, preserva KYM9J5, vídeos, etapas, ingredientes e arquivos; idempotente; auditado', async () => {
  const r = await call('limpar_fotos_receitas_lote', { remover_capas: true, remover_galerias: true, remover_fotos_passos: true, preservar_codigos: ['KYM9J5'], excluir_arquivos: false, preservar_videos: true, simular: false, idempotency_key: 'limpeza-1' });
  assert.equal(r.data.status, 'ok', r.text);
  assert.deepEqual(r.data.fotografias_desvinculadas, { capas: 3, galeria: 2, passos: 1, total: 6 });
  assert.deepEqual([r.data.receitas_afetadas, r.data.arquivos_excluidos, r.data.videos_removidos, r.data.falhas.length], [3, 0, 0, 0]);
  const a = recipes.getById(R.a.id);
  assert.deepEqual([a.cover, a.images.length, a.cover_credit], ['', 0, '']);
  assert.deepEqual(a.steps.map((s) => [s.text, s.group, s.timer, s.image]), [['Bata tudo por 5 minutos.', 'Massa', 300, ''], ['Asse por 40 minutos.', '', 2400, '']], 'etapas intactas, só sem foto');
  assert.equal(a.video.id, 'dQw4w9WgXcQ', 'vídeo preservado');
  assert.equal(a.ingredients.length, 2, 'ingredientes preservados');
  const k = recipes.getByCode('KYM9J5');
  assert.deepEqual([k.cover, k.images.length], ['/uploads/capa-k.webp', 1], 'receita preservada intacta');
  assert.equal(recipes.getById(R.aut.id).cover, '');
  for (const f of files) assert.ok(fs.existsSync(path.join(process.env.UPLOADS_DIR, f)), `arquivo ${f} continua no disco`);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM recipes').get().n, 5, 'nenhuma receita excluída');
  assert.equal(db.get().prepare("SELECT recipe_id FROM media_files WHERE url = '/uploads/capa-a.webp'").get().recipe_id, null, 'foto desvinculada pode ser reutilizada');
  // idempotência: repetir não refaz e devolve o mesmo resultado
  const again = await call('limpar_fotos_receitas_lote', { simular: false, idempotency_key: 'limpeza-1', preservar_codigos: ['KYM9J5'] });
  assert.equal(again.data.idempotente, true);
  assert.deepEqual(again.data.fotografias_desvinculadas, r.data.fotografias_desvinculadas);
  // auditoria
  const log = db.get().prepare("SELECT detail FROM audit_log WHERE action = 'mcp.fotos.limpeza'").all();
  assert.equal(log.length, 1);
  assert.match(log[0].detail, /capas 3, galeria 2, passos 1; 3 receitas; preservadas KYM9J5/);
  const audit = await call('auditar_midias_receitas', {});
  assert.deepEqual(audit.data.fotografias, { capas: 1, galeria: 1, passos: 0, total: 2 });
});
