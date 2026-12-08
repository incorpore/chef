'use strict';
/** Deduplicação: classificação, auditoria, remoção segura (backup, 301, mescla), restauração e prevenção. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-dedupe-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const dedupe = require('../src/dedupe');
const { createApp } = require('../src/app');

let server;
let base;
let adminKey;
let authorKey;
let id = 0;
const R = {};

async function call(name, args, key = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const r = (await res.json()).result;
  return { isError: r.isError, data: r.structuredContent || null, text: r.content[0].text };
}
const api = (method, url, body, key = adminKey) => fetch(base + url, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });

const PUDIM = { ingredients: '1 lata de leite condensado\n1 xícara de leite\n3 ovos\n1 xícara de açúcar', steps: 'Bata o leite condensado, o leite e os ovos no liquidificador.\nFaça a calda com o açúcar.\nAsse em banho-maria por 50 minutos.', prep_minutes: 15, cook_minutes: 50, servings: 8 };

test.before(async () => {
  db.open(':memory:');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  authorKey = auth.createApiKey(auth.createUser({ email: 'aut@exemplo.com', name: 'Aut', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'author' }), 'c').key;
  adminKey = auth.createApiKey(adminId, 'c').key;
  const mk = (data) => recipes.create({ status: 'published', ...data }, adminId); // direto no banco (sem a prevenção da API)
  const BOLO = { ingredients: '3 cenouras médias\n3 ovos\n1 xícara de óleo\n2 xícaras de açúcar\n2 xícaras de farinha de trigo', steps: 'Bata as cenouras, os ovos e o óleo.\nMisture o açúcar e a farinha.\nAsse por 40 minutos.', prep_minutes: 20, cook_minutes: 40, servings: 10 };
  R.k = mk({ title: 'Bolo de cenoura', code: 'KYM9J5', ...BOLO });
  R.kdup = mk({ title: 'Bolo de Cenoura', ...BOLO, cover: '/uploads/foto.webp', seo_title: 'Bolo de cenoura fofinho', tips: 'Use cenouras frescas.' });
  db.get().prepare('UPDATE recipes SET views = 900 WHERE id = ?').run(R.kdup.id); // seria a "melhor", mas KYM9J5 é preservada
  R.p1 = mk({ title: 'Pudim de leite', ...PUDIM, cover: '/uploads/pudim.webp' });
  R.p2 = mk({ title: 'Pudim de leite!', ...PUDIM, ingredients: PUDIM.ingredients.replace('1 xícara de leite', '240 ml de leite') }); // unidade equivalente
  db.get().prepare('UPDATE recipes SET views = 50 WHERE id = ?').run(R.p1.id);
  db.get().prepare('UPDATE recipes SET views = 7 WHERE id = ?').run(R.p2.id);
  const cm = db.get().prepare("INSERT INTO comments (recipe_id, name, body, rating, status) VALUES (?, ?, ?, ?, 'approved')");
  cm.run(R.p1.id, 'Ana', 'Ficou perfeito!', 5);
  cm.run(R.p2.id, 'Ana', 'Ficou perfeito!', 5); // repetido: não pode contar duas vezes
  cm.run(R.p2.id, 'Bia', 'Usei leite sem lactose.', 4);
  const vt = db.get().prepare('INSERT INTO recipe_votes (recipe_id, voter, value) VALUES (?, ?, ?)');
  vt.run(R.p1.id, 'v1', 1); vt.run(R.p2.id, 'v1', 1); vt.run(R.p2.id, 'v2', 1); vt.run(R.p2.id, 'v3', -1);
  R.b1 = mk({ title: 'Brigadeiro', ingredients: '1 lata de leite condensado\n1 colher de sopa de manteiga\n4 colheres de sopa de chocolate em pó', steps: 'Misture tudo numa panela em fogo baixo.\nMexa por 10 minutos até desgrudar do fundo.\nEnrole e passe no granulado.', prep_minutes: 10, cook_minutes: 10, servings: 20 });
  R.b2 = mk({ title: 'Brigadeiro tradicional', ingredients: '1 lata de leite condensado\n1 colher de sopa de manteiga\n4 colheres de sopa de chocolate em pó', steps: 'Misture tudo numa panela em fogo baixo.\nMexa por uns 10 minutos até desgrudar do fundo.\nEnrole e passe no granulado.', prep_minutes: 10, cook_minutes: 12, servings: 20 });
  R.c1 = mk({ title: 'Bolo de chocolate', ingredients: '2 xícaras de farinha\n1 xícara de chocolate em pó\n3 ovos\n1 xícara de leite', steps: 'Misture tudo.\nAsse por 35 minutos.', prep_minutes: 15, cook_minutes: 35, servings: 12 });
  R.c2 = mk({ title: 'Bolo de chocolate fit', ingredients: '2 xícaras de farinha de aveia\n3 colheres de cacau\n2 bananas\n1 xícara de leite de amêndoas', steps: 'Amasse as bananas e misture o resto.\nAsse por 30 minutos em forma pequena.', prep_minutes: 10, cook_minutes: 30, servings: 6 });
  R.u = mk({ title: 'Feijoada', ingredients: '1 kg de feijão preto\n500 g de carnes', steps: 'Cozinhe o feijão.\nJunte as carnes.', servings: 10 });
});
test.after(() => { server.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('classificação: unidades equivalentes contam como iguais; título igual com conteúdo diferente é variação legítima', () => {
  const s = (r) => dedupe.signature(recipes.getById(r.id));
  assert.equal(dedupe.compare(s(R.p1), s(R.p2)).classe, 'exata', '1 xícara = 240 ml; pontuação no título não importa');
  assert.equal(dedupe.compare(s(R.b1), s(R.b2)).classe, 'altamente_provavel');
  assert.equal(dedupe.compare(s(R.c1), s(R.c2)).classe, 'variacao_legitima');
  assert.equal(dedupe.compare(s(R.k), s(R.u)).classe, null);
});

test('auditar_receitas_duplicadas: grupos, principal recomendada (KYM9J5 preservada), candidatas, motivos e pontuação', async () => {
  assert.equal((await call('auditar_receitas_duplicadas', {}, authorKey)).isError, true, 'só admin');
  const r = await call('auditar_receitas_duplicadas', {});
  assert.equal(r.isError, false, r.text);
  const d = r.data;
  assert.equal(d.receitas_analisadas, 9);
  assert.equal(d.grupos_duplicados, 3);
  assert.equal(d.duplicidades_exatas, 2);
  assert.equal(d.duplicidades_provaveis, 1);
  assert.ok(d.variacoes_legitimas >= 1);
  const gk = d.grupos.find((g) => g.membros.some((m) => m.codigo === 'KYM9J5'));
  assert.equal(gk.principal.codigo, 'KYM9J5', 'preservada mesmo com menos visualizações');
  assert.deepEqual(gk.candidatas_remocao_exatas, [R.kdup.code]);
  const gp = d.grupos.find((g) => g.membros.some((m) => m.codigo === R.p1.code));
  assert.equal(gp.principal.codigo, R.p1.code, 'mais vista, com foto e comentários');
  const m2 = gp.membros.find((m) => m.codigo === R.p2.code);
  assert.equal(m2.classe, 'exata');
  assert.equal(m2.similaridade, 1);
  assert.ok(m2.motivos.some((x) => /quantidades/.test(x)));
  const gb = d.grupos.find((g) => g.membros.some((m) => m.codigo === R.b1.code));
  assert.equal(gb.tipo, 'altamente_provavel');
  assert.deepEqual(gb.candidatas_remocao_exatas, []);
  assert.ok(d.exemplos_variacoes_legitimas.some((v) => [v.a, v.b].includes(R.c2.code)));
});

let pudimGroup;
test('remover: simula por padrão, exige autorização, backup e preservação de arquivos', async () => {
  const before = db.get().prepare('SELECT COUNT(*) n FROM recipes').get().n;
  const sim = await call('remover_receitas_duplicadas_lote', {});
  assert.equal(sim.data.simulado, true);
  assert.equal(sim.data.receitas_a_remover, 2, 'só exatas por padrão');
  assert.ok(sim.data.preservadas.includes('KYM9J5'));
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM recipes').get().n, before);
  pudimGroup = sim.data.plano.find((p) => p.principal === R.p1.code).grupo_id;
  assert.match((await call('remover_receitas_duplicadas_lote', { simular: false, idempotency_key: 'x' })).text, /autorizacao_explicita/);
  assert.match((await call('remover_receitas_duplicadas_lote', { simular: false, autorizacao_explicita: true })).text, /idempotency_key/);
  assert.match((await call('remover_receitas_duplicadas_lote', { simular: false, autorizacao_explicita: true, idempotency_key: 'y', criar_backup: false })).text, /backup é obrigatório/);
  assert.match((await call('remover_receitas_duplicadas_lote', { simular: false, autorizacao_explicita: true, idempotency_key: 'z', preservar_arquivos: false })).text, /nunca apaga arquivos/);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM recipes').get().n, before);
});

let lote;
test('remover (grupo aprovado): backup, 301, comentários e votos mesclados sem duplicar, idempotente, auditado', async () => {
  const p2slug = R.p2.slug;
  const r = await call('remover_receitas_duplicadas_lote', { simular: false, autorizacao_explicita: true, idempotency_key: 'dedup-pudim', grupos_aprovados: [pudimGroup] });
  assert.equal(r.isError, false, r.text);
  lote = r.data.lote_id;
  assert.equal(r.data.removidas, 1);
  assert.equal(r.data.resultados[0].removida, R.p2.code);
  assert.equal(r.data.resultados[0].comentarios_transferidos, 1, 'o comentário repetido não entra duas vezes');
  assert.equal(r.data.resultados[0].votos_transferidos, 2, 'o voto da mesma pessoa não conta duas vezes');
  assert.equal(r.data.arquivos_excluidos, 0);
  assert.equal(recipes.getById(R.p2.id), null);
  assert.ok(recipes.getById(R.kdup.id), 'grupo não aprovado continua');
  const main = recipes.getById(R.p1.id);
  assert.deepEqual([main.likes, main.dislikes, main.views], [2, 1, 57]);
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM comments WHERE recipe_id = ? AND status = 'approved'").get(R.p1.id).n, 2);
  // backup recuperável (banco + arquivo)
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM recipe_backups WHERE batch_id = ?').get(lote).n, 1);
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'backups', `${lote}.json`)));
  // redirecionamentos 301 (endereço e código antigos) e sitemap
  let res = await fetch(`${base}/receita/${p2slug}`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/receita/${R.p1.slug}`);
  res = await fetch(`${base}/c/${R.p2.code}`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), `/receita/${R.p1.slug}`);
  assert.doesNotMatch(await (await fetch(`${base}/sitemap.xml`)).text(), new RegExp(`/receita/${p2slug}<`));
  // idempotência e auditoria
  const again = await call('remover_receitas_duplicadas_lote', { simular: false, autorizacao_explicita: true, idempotency_key: 'dedup-pudim', grupos_aprovados: [pudimGroup] });
  assert.equal(again.data.idempotente, true);
  assert.equal(again.data.lote_id, lote);
  assert.match(db.get().prepare("SELECT detail FROM audit_log WHERE action = 'receitas.deduplicar'").get().detail, /1 removidas/);
});

test('remover o restante: KYM9J5 fica, prováveis e variações não são tocadas sem pedido', async () => {
  const r = await call('remover_receitas_duplicadas_lote', { simular: false, autorizacao_explicita: true, idempotency_key: 'dedup-resto' });
  assert.deepEqual(r.data.resultados.map((x) => x.removida), [R.kdup.code]);
  assert.ok(recipes.getByCode('KYM9J5'));
  for (const k of ['b1', 'b2', 'c1', 'c2', 'u']) assert.ok(recipes.getById(R[k].id), k);
  // incluindo prováveis: o brigadeiro "tradicional" (menos completo) sai; variações nunca
  const sim = await call('remover_receitas_duplicadas_lote', { somente_duplicidades_exatas: false });
  assert.equal(sim.data.receitas_a_remover, 1);
  assert.equal(sim.data.plano[0].remover[0].classe, 'altamente_provavel');
});

test('restaurar: a receita volta com código, endereço, comentários e votos; a principal volta ao que era', async () => {
  const r = await call('restaurar_receitas_removidas', { lote_id: lote });
  assert.equal(r.data.restauradas, 1, r.text);
  const back = recipes.getByCode(R.p2.code);
  assert.equal(back.id, R.p2.id);
  assert.equal(back.slug, R.p2.slug);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM comments WHERE recipe_id = ?').get(R.p2.id).n, 2);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM recipe_votes WHERE recipe_id = ?').get(R.p2.id).n, 3);
  const main = recipes.getById(R.p1.id);
  assert.deepEqual([main.likes, main.dislikes, main.views], [1, 0, 50]);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM comments WHERE recipe_id = ?').get(R.p1.id).n, 1);
  assert.equal((await fetch(`${base}/receita/${R.p2.slug}`, { redirect: 'manual' })).status, 200, 'sem redirecionamento depois de restaurar');
  assert.equal(recipes.search({ q: 'pudim', status: 'any' }).total, 2, 'volta para a busca');
  const list = await call('listar_backups_duplicadas', {});
  assert.ok(list.data.items.find((b) => b.code === R.p2.code).restored_at);
  assert.equal((await call('restaurar_receitas_removidas', { lote_id: lote })).data.restauradas, 0, 'não restaura duas vezes');
});

test('prevenção: cadastro e importação recusam duplicata exata e avisam das parecidas', async () => {
  const exact = await api('POST', '/api/v1/recipes', { title: 'PUDIM DE LEITE', ...PUDIM, status: 'published' });
  assert.equal(exact.status, 409);
  const body = await exact.json();
  assert.match(body.error, /duplicada/);
  assert.ok(body.duplicada_de.some((x) => x.codigo === R.p1.code));
  const similar = await api('POST', '/api/v1/recipes', { title: 'Pudim de leite condensado', ...PUDIM, steps: `${PUDIM.steps}\nDeixe gelar por 4 horas.`, status: 'draft' });
  assert.equal(similar.status, 201);
  assert.ok((await similar.json()).avisos_duplicidade.length >= 1);
  const imp = await api('POST', '/api/v1/import/json', { items: [{ title: 'Pudim de leite', ...PUDIM }] });
  assert.equal((await imp.json()).errors[0].duplicada_de[0].classe, 'exata');
  const viaMcp = await call('criar_receita', { title: 'Pudim de Leite', ...PUDIM });
  assert.equal(viaMcp.isError, true);
  assert.match(viaMcp.text, /duplicada/);
  const check = await call('verificar_duplicidade_receita', { title: 'Feijoada', ingredients: '1 kg de feijão preto\n500 g de carnes', steps: 'Cozinhe o feijão.\nJunte as carnes.', servings: 10 }, authorKey);
  assert.equal(check.data.exatas[0].codigo, R.u.code);
  const fresh = await api('POST', '/api/v1/recipes', { title: 'Torta de limão', ingredients: 'limão\nleite condensado\nbiscoito', steps: 'Monte.\nGele.', status: 'draft' });
  assert.equal(fresh.status, 201);
  assert.equal((await fresh.json()).avisos_duplicidade, undefined);
});
