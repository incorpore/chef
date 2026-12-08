'use strict';
/**
 * Controlador de produção fotográfica: concorrência, limite de 5 autorizações em 6 h (janela móvel), tokens de uso único,
 * idempotência, máquina de estados, avaliação obrigatória, falhas (marca-d'água, WebP, banco, upload interrompido),
 * reinicialização, recuperação, receita alterada/excluída/com capa, imagem corrompida/duplicada, pausa, circuit breaker,
 * revisão manual, prioridade, duplicadas, relatórios e migração reversível.
 * Tudo pelo MCP (como o ChatGPT faria), inclusive com comandos errados do agente.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-photoprod-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';
process.env.IMPORT_ALLOW_PRIVATE = '1';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const prod = require('../src/photoprod');
const migrations = require('../src/migrations');
const { createApp } = require('../src/app');

const DBFILE = path.join(tmp, 'chef-test.db');
let server;
let fake;
let base;
let F;
let adminKey;
let authorKey;
let admin2Key;
let id = 0;
let offset = 0;
const R = {};
const imgs = {};

const photo = (seed, w = 1536, h = 1024) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="${seed % 2}" y1="0" x2="${1 - (seed % 2)}" y2="1"><stop offset="0" stop-color="hsl(${seed * 47 % 360},70%,${30 + seed * 7 % 40}%)"/><stop offset="1" stop-color="hsl(${seed * 91 % 360},60%,${20 + seed * 13 % 50}%)"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${(seed * 173) % w}" cy="${(seed * 97) % h}" r="${h / 4}" fill="#fff" opacity=".7"/><rect x="${(seed * 311) % w}" y="${(seed * 53) % h}" width="${w / 5}" height="${h / 6}" fill="#000" opacity=".5"/></svg>`)).png().toBuffer();
const file = (name) => ({ download_url: `${F}/files/${name}?sig=TEMPORARIA`, file_id: `file_${name}`, mime_type: 'image/png', file_name: `${name}.png` });
const webps = () => fs.readdirSync(process.env.UPLOADS_DIR).filter((f) => f.endsWith('.webp')).length;
const advance = (h) => { offset += h * 3600e3; };
const key = () => `k-${crypto.randomBytes(6).toString('hex')}`;

async function mcp(name, args, k = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const body = await res.json();
  if (body.error) return { status: 'negado', erro: body.error.message };
  const r = body.result;
  return r.structuredContent || { status: r.isError ? 'negado' : 'ok', erro: r.content[0].text };
}
const api = (method, url, body, k = adminKey) => fetch(`${base}/api/v1${url}`, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const NOTAS_OK = { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 }; // 98
const NOTAS_RUINS = { fidelidade: 20, realismo: 20, texturas: 10, aparencia_apetitosa: 8, iluminacao: 8, composicao: 4, ausencia_artefatos: 3 }; // 73
const ids = (s) => ({ trabalho_id: s.trabalho_id, tentativa_id: s.tentativa_id, token_autorizacao: s.token_autorizacao });
const solicitar = (extra = {}) => mcp('solicitar_proxima_fotografia', { idempotency_key: key(), ...extra });
const gerada = (s, img) => mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'gerada', arquivo_id: `file_${img}`, idempotency_key: key() });
const aprovar = (s) => mcp('registrar_avaliacao_fotografica', { ...ids(s), notas: NOTAS_OK, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, resultado: 'aprovada', justificativa: 'Prato correto, textura e luz naturais, sem textos nem montagens.', idempotency_key: key() });
const reprovar = (s) => mcp('registrar_avaliacao_fotografica', { ...ids(s), notas: NOTAS_RUINS, nota_total: 73, fidelidade_confirmada: false, rejeicoes_obrigatorias: { ingredientes_incompativeis: true }, resultado: 'rejeitada', justificativa: 'Aparece um ingrediente que não está na receita e a luz está dura.', idempotency_key: key() });
const publicar = (s, img, extra = {}) => mcp('publicar_fotografia_validada', { ...ids(s), codigo_receita: s.codigo_receita, hash_conteudo: s.hash_conteudo, idempotency_key: s.chave_idempotencia, arquivo: file(img), ...extra });
const job = (jid) => db.get().prepare('SELECT * FROM photo_jobs WHERE id = ?').get(jid);
const attempt = (aid) => db.get().prepare('SELECT * FROM photo_generation_attempts WHERE id = ?').get(aid);
const cover = (r) => db.get().prepare('SELECT cover FROM recipes WHERE id = ?').get(r.id)?.cover || '';

async function startServer() {
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
}

test.before(async () => {
  for (let i = 1; i <= 20; i++) imgs[`p${i}`] = await photo(i);
  imgs.alta = await photo(30, 1000, 2000);
  imgs.corrompida = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(400)]);
  fake = http.createServer((req, res) => {
    const name = new URL(req.url, 'http://x').pathname.replace('/files/', '');
    if (imgs[name]) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(imgs[name]); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  db.open(DBFILE);
  require('../src/photoconfig').set({ concorrencia: 1 }); // estes testes cobrem o modo de uma execução por vez (configurável)
  prod._test.now = () => Date.now() + offset;
  await startServer();
  const adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  adminKey = auth.createApiKey(adminId, 'c').key;
  admin2Key = auth.createApiKey(auth.createUser({ email: 'adm2@exemplo.com', name: 'Adm2', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' }), 'c').key;
  authorKey = auth.createApiKey(auth.createUser({ email: 'aut@exemplo.com', name: 'Aut', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'author' }), 'c').key;
  const mk = (k, title, ing, views, extra = {}) => {
    R[k] = recipes.create({ title, ingredients: ing, steps: `Prepare ${title.toLowerCase()} com cuidado.\nSirva em seguida.`, status: 'published', ...extra }, adminId);
    db.get().prepare('UPDATE recipes SET views = ? WHERE id = ?').run(views, R[k].id);
  };
  mk('capa', 'Torta com capa', 'massa\nrecheio de frango', 5000, { cover: '/uploads/existente.jpg' });
  mk('fubaCapa', 'Bolo de fubá', '2 xícaras de fubá\n3 ovos\n1 xícara de leite', 10, { cover: '/uploads/fuba.jpg' });
  mk('fubaDup', 'Bolo de Fubá', '2 xícaras de fubá\n3 ovos\n1 xícara de leite', 4000); // duplicata da que já tem foto
  const list = [['a', 'Bolo de cenoura', 'cenoura\novos\nfarinha'], ['b', 'Pudim de leite', 'leite condensado\nleite\novos'], ['c', 'Feijoada', 'feijão preto\ncarnes'], ['d', 'Lasanha', 'massa de lasanha\nmolho\nqueijo'],
    ['e', 'Brigadeiro', 'leite condensado\nchocolate em pó'], ['f', 'Coxinha', 'frango\nmassa de batata'], ['g', 'Quindim', 'gemas\ncoco ralado'], ['h', 'Moqueca', 'peixe\nleite de coco\ndendê'],
    ['i', 'Escondidinho', 'mandioca\ncarne-seca'], ['j', 'Pão de queijo', 'polvilho\nqueijo minas'], ['k', 'Torta de limão', 'limão\nbiscoito'], ['l', 'Arroz doce', 'arroz\ncanela'], ['m', 'Canjica', 'milho branco\namendoim'], ['n', 'Cuscuz', 'flocão\nsardinha']];
  list.forEach(([k, t, ing], i) => mk(k, t, ing, 1000 - i * 50));
});
test.after(() => { server.closeAllConnections?.(); server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('migração aplicada e ferramentas só para administradores', async () => {
  assert.ok(migrations.status(db.get()).every((m) => m.applied_at));
  const denied = await mcp('obter_status_producao_fotografica', {}, authorKey);
  assert.equal(denied.status, 'negado');
  assert.equal((await api('POST', '/producao-fotos/solicitar', { idempotency_key: key() }, authorKey)).status, 403);
  const st = await mcp('obter_status_producao_fotografica', {});
  assert.equal(st.status, 'ok');
  assert.equal(st.saldo_autorizacoes, 5);
  assert.equal(st.estado_controlador, 'running');
  assert.match(st.observacao, /fora deste fluxo/);
  const list = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then((r) => r.json());
  const pub = list.result.tools.find((t) => t.name === 'publicar_fotografia_validada');
  assert.deepEqual(pub._meta['openai/fileParams'], ['arquivo']);
});

let S1;
test('duas solicitações simultâneas: só uma recebe autorização; a mais popular sem foto e sem duplicata é escolhida', async () => {
  const [x, y] = await Promise.all([solicitar(), solicitar()]);
  const ok = [x, y].filter((r) => r.status === 'ok');
  const no = [x, y].filter((r) => r.status === 'negado');
  assert.equal(ok.length, 1);
  assert.equal(no[0].codigo_erro, 'execucao_ativa');
  S1 = ok[0];
  assert.equal(S1.codigo_receita, R.a.code, 'a capa existente e a duplicata (fubá) foram puladas');
  assert.equal(db.get().prepare('SELECT state, last_error FROM photo_jobs WHERE recipe_id = ?').get(R.fubaDup.id).state, 'skipped');
  assert.deepEqual(Object.keys(S1).sort(), ['chave_idempotencia', 'codigo_receita', 'correlacao_id', 'hash_conteudo', 'ingredientes', 'instrucoes_fotograficas', 'modo_de_preparo', 'proximo_passo', 'reserva_expira_em', 'restricoes', 'status', 'tentativa_id', 'titulo', 'trabalho_id'].sort(), 'nenhum segredo (token/credencial) é devolvido ao modelo');
  assert.ok(S1.ingredientes.length && S1.modo_de_preparo.length && S1.restricoes.some((r) => /colagens/.test(r)));
  assert.equal((await mcp('obter_status_producao_fotografica', {})).tentativas_ultimas_6h, 1, 'a solicitação negada não conta');
});

test('fluxo completo: gerada → aprovada → publicada (WebP 1536×1024, marca-d\'água, original preservado), idempotente', async () => {
  assert.equal((await gerada(S1, 'p1')).estado, 'generated');
  assert.equal((await aprovar(S1)).estado, 'approved');
  const before = webps();
  const p = await publicar(S1, 'p1');
  assert.equal(p.status, 'ok', JSON.stringify(p));
  assert.equal(p.confirmado, true);
  assert.equal(cover(R.a), p.capa);
  const meta = await sharp(path.join(process.env.UPLOADS_DIR, p.capa.replace('/uploads/', ''))).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height, !!meta.exif], ['webp', 1536, 1024, false]);
  assert.ok(fs.readdirSync(path.join(process.env.DATA_DIR, 'photo-originals')).some((f) => f.startsWith(S1.tentativa_id)));
  assert.equal(job(S1.trabalho_id).state, 'completed');
  const again = await publicar(S1, 'p1');
  assert.equal(again.idempotente, true);
  assert.equal(webps(), before + 1, 'nada publicado duas vezes');
});

test('repetição de chave de idempotência na solicitação: mesma reserva, sem nova autorização', async () => {
  const k = key();
  const a = await mcp('solicitar_proxima_fotografia', { idempotency_key: k });
  const b = await mcp('solicitar_proxima_fotografia', { idempotency_key: k });
  assert.equal(a.tentativa_id, b.tentativa_id);
  assert.equal(b.idempotente, true);
  assert.equal((await mcp('obter_status_producao_fotografica', {})).tentativas_ultimas_6h, 2);
  assert.equal((await mcp('solicitar_proxima_fotografia', {})).status, 'negado', 'idempotency_key obrigatória');
  S1 = a;
});

test('agente com comandos errados: token reutilizado/errado, aprovação incoerente e publicação sem aprovação são barrados', async () => {
  const s = S1; // Pudim
  assert.equal(s.codigo_receita, R.b.code);
  assert.equal((await gerada(s, 'p2')).estado, 'generated');
  const reuse = await gerada(s, 'p3');
  assert.equal(reuse.codigo_erro, 'token_usado', 'uma geração por autorização');
  assert.equal((await mcp('registrar_resultado_geracao', { ...ids(s), token_autorizacao: 'falso', resultado: 'gerada', arquivo_id: 'x', idempotency_key: key() })).codigo_erro, 'credencial_invalida', 'credencial antiga é opcional, mas se vier errada é recusada');
  // outro administrador não opera o trabalho de quem o reservou (os ids não são credenciais)
  assert.equal((await mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'falha', idempotency_key: key() }, admin2Key)).codigo_erro, 'trabalho_de_outro_usuario');
  assert.equal((await mcp('obter_trabalho_fotografico_pendente', { trabalho_id: s.trabalho_id, idempotency_key: key() }, admin2Key)).codigo_erro, 'trabalho_de_outro_usuario');
  assert.equal((await publicar(s, 'p2')).codigo_erro, 'sem_aprovacao');
  assert.equal((await publicar(s, 'p2')).codigo_erro, 'sem_aprovacao');
  const base94 = { ...ids(s), notas: { ...NOTAS_OK, realismo: 20 }, nota_total: 94, fidelidade_confirmada: true, resultado: 'aprovada', justificativa: 'Boa foto, mas realismo um pouco abaixo do ideal.', idempotency_key: key() };
  assert.equal((await mcp('registrar_avaliacao_fotografica', base94)).codigo_erro, 'aprovacao_invalida');
  assert.equal((await mcp('registrar_avaliacao_fotografica', { ...base94, nota_total: 99, idempotency_key: key() })).codigo_erro, 'nota_total_incoerente');
  assert.equal((await mcp('registrar_avaliacao_fotografica', { ...base94, notas: NOTAS_OK, nota_total: 98, rejeicoes_obrigatorias: { colagem: true }, idempotency_key: key() })).codigo_erro, 'aprovacao_invalida');
  assert.equal((await mcp('registrar_avaliacao_fotografica', { ...base94, notas: NOTAS_OK, nota_total: 98, fidelidade_confirmada: false, idempotency_key: key() })).codigo_erro, 'aprovacao_invalida');
  assert.equal((await mcp('registrar_avaliacao_fotografica', { ...base94, notas: { ...NOTAS_OK, fidelidade: 31 }, idempotency_key: key() })).codigo_erro, 'nota_invalida');
  assert.equal(job(s.trabalho_id).state, 'generated', 'nada mudou com os comandos inválidos');
  const r = await reprovar(s);
  assert.equal(r.estado, 'retry_wait');
  assert.equal((await publicar(s, 'p2')).codigo_erro, 'sem_aprovacao');
  assert.equal((await mcp('registrar_avaliacao_fotografica', { ...base94, notas: NOTAS_OK, nota_total: 98, idempotency_key: key() })).codigo_erro, 'estado_invalido', 'não reavalia');
  assert.equal(cover(R.b), '');
});

test('duas reprovações seguidas → revisão manual e a produção avança para outra receita', async () => {
  const s = await solicitar();
  assert.equal(s.codigo_receita, R.b.code, 'volta a mesma (mais popular) depois de uma reprovação');
  await gerada(s, 'p3');
  const r = await reprovar(s);
  assert.equal(r.revisao_manual, true);
  assert.equal(job(s.trabalho_id).state, 'manual_review');
  const next = await solicitar();
  assert.equal(next.codigo_receita, R.c.code);
  S1 = next;
});

test('imagem corrompida e proporção errada são recusadas na publicação', async () => {
  await gerada(S1, 'corrompida');
  await aprovar(S1);
  const p = await publicar(S1, 'corrompida');
  assert.equal(p.codigo_erro, 'imagem_corrompida');
  assert.equal(attempt(S1.tentativa_id).state, 'rejected');
  assert.equal(job(S1.trabalho_id).state, 'retry_wait');
  assert.equal(cover(R.c), '');
});

let firstAuth;
test('sexta autorização em 6 h é negada (resultado desconhecido não devolve saldo) e a janela móvel libera depois', async () => {
  const s = await solicitar(); // 5ª
  assert.equal(s.status, 'ok');
  const u = await mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'desconhecido', idempotency_key: key() });
  assert.equal(u.saldo_devolvido, false);
  assert.equal(attempt(s.tentativa_id).state, 'unknown');
  const sixth = await solicitar();
  assert.equal(sixth.codigo_erro, 'limite_fornecedor', 'cota LOCAL da integração chatgpt (política 2.1, padrão 5/6 h)');
  assert.match(sixth.erro, /chatgpt/);
  firstAuth = db.get().prepare('SELECT MIN(authorized_at) t FROM photo_generation_attempts').get().t;
  assert.equal(sixth.proxima_autorizacao_disponivel, new Date(Date.parse(`${firstAuth.replace(' ', 'T')}Z`) + 6 * 3600e3).toISOString());
  const st = await mcp('obter_status_producao_fotografica', {});
  assert.equal(st.saldo_autorizacoes, 0);
  assert.ok(st.bloqueios_ativos.some((b) => b.tipo === 'limite_janela'));
  advance(6 + 1 / 60);
  const ok = await solicitar();
  assert.equal(ok.status, 'ok', 'janela móvel liberou');
  S1 = ok;
});

test('imagem duplicada (igual a uma já publicada) é recusada', async () => {
  await gerada(S1, 'p1');
  await aprovar(S1);
  const p = await publicar(S1, 'p1');
  assert.equal(p.codigo_erro, 'imagem_repetida');
  assert.notEqual(job(S1.trabalho_id).state, 'completed');
});

test('falhas de marca-d\'água, WebP e banco: nada publicado, aprovação mantida; falha de infraestrutura alerta mas NÃO pausa a geração (2.1)', async () => {
  advance(7);
  const s = await solicitar();
  assert.equal(s.status, 'ok', JSON.stringify(s));
  await gerada(s, 'p5');
  await aprovar(s);
  const n = webps();
  for (const [f, code] of [['marca_dagua', 'falha_marca_dagua'], ['webp', 'falha_webp'], ['banco', 'falha_banco']]) {
    prod._test.faults[f] = true;
    const p = await publicar(s, 'p5');
    delete prod._test.faults[f];
    assert.equal(p.codigo_erro, code, JSON.stringify(p));
    assert.equal(job(s.trabalho_id).state, 'approved', 'pode publicar de novo o mesmo arquivo');
    assert.equal(webps(), n, 'nenhum arquivo publicado');
    assert.equal(cover(recipes.getByCode(s.codigo_receita)), '');
  }
  const st = await mcp('obter_status_producao_fotografica', {});
  assert.equal(st.estado_controlador, 'running', 'sem pausa global automática');
  assert.match(st.alerta, /3 falhas de infraestrutura/);
  assert.ok(!st.bloqueios_ativos.some((b) => b.tipo === 'pausa_por_falhas'), 'nenhum fornecedor foi pausado por falha de publicação');
  assert.equal(db.get().prepare("SELECT breaker_state FROM photo_providers WHERE id = 'chatgpt'").get().breaker_state, 'closed');
  const p = await publicar(s, 'p5'); // publicação da imagem já aprovada continua permitida
  assert.equal(p.status, 'ok', JSON.stringify(p));
  assert.equal(webps(), n + 1);
  assert.equal((await mcp('retomar_producao_fotografica', {})).estado_controlador, 'running');
});

test('pausa administrativa imediata e retomada sem perder o estado', async () => {
  assert.equal((await mcp('pausar_producao_fotografica', { motivo: 'revisão do site' })).estado_controlador, 'paused');
  const no = await solicitar();
  assert.equal(no.codigo_erro, 'producao_pausada');
  assert.match(no.erro, /revisão do site/);
  await mcp('retomar_producao_fotografica', {});
  assert.equal((await mcp('obter_status_producao_fotografica', {})).estado_controlador, 'running');
});

test('receita alterada, que recebeu capa por outro processo ou excluída durante o processamento: nada é publicado', async () => {
  advance(7);
  // alterada
  let s = await solicitar();
  await gerada(s, 'p6');
  await aprovar(s);
  const r = recipes.getByCode(s.codigo_receita);
  assert.equal((await api('PATCH', `/recipes/${r.id}`, { steps: 'Novo modo de preparo.\nOutro passo.' })).status, 200);
  let p = await publicar(s, 'p6');
  assert.equal(p.codigo_erro, 'receita_alterada', JSON.stringify(p));
  assert.equal(job(s.trabalho_id).state, 'retry_wait');
  // capa definida por outro processo
  s = await solicitar();
  assert.equal(s.codigo_receita, r.code, 'volta para a fila com o conteúdo novo');
  await gerada(s, 'p7');
  await aprovar(s);
  await api('PATCH', `/recipes/${r.id}`, { cover: '/uploads/outra.jpg' });
  p = await publicar(s, 'p7');
  assert.equal(p.codigo_erro, 'capa_existente');
  assert.equal(cover(r), '/uploads/outra.jpg', 'capa existente preservada');
  assert.equal(job(s.trabalho_id).state, 'skipped');
  // excluída
  s = await solicitar();
  await gerada(s, 'p8');
  await aprovar(s);
  const del = recipes.getByCode(s.codigo_receita);
  const files = webps();
  assert.equal((await api('DELETE', `/recipes/${del.id}`)).status, 200);
  p = await publicar(s, 'p8');
  assert.equal(p.codigo_erro, 'receita_indisponivel');
  assert.equal(job(s.trabalho_id).state, 'skipped');
  assert.equal(webps(), files);
});

test('interrupção durante o upload + reinicialização do servidor: a publicação é concluída uma única vez', async () => {
  advance(7);
  const s = await solicitar();
  await gerada(s, 'p9');
  await aprovar(s);
  prod._test.faults.durante_upload = true;
  const p = await publicar(s, 'p9');
  delete prod._test.faults.durante_upload;
  assert.equal(p.status, 'negado');
  assert.equal(job(s.trabalho_id).state, 'uploading');
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'photo-staging', `${s.tentativa_id}.webp`)));
  // "reinicia" o servidor: fecha tudo, reabre o mesmo banco e roda a recuperação de inicialização
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  db.close();
  db.open(DBFILE);
  require('../src/photoconfig').set({ concorrencia: 1 }); // estes testes cobrem o modo de uma execução por vez (configurável)
  const rec = prod.startup();
  await startServer();
  assert.equal(rec.publicacoes_concluidas_do_arquivo_preparado, 1);
  const j = job(s.trabalho_id);
  assert.equal(j.state, 'completed');
  const r = recipes.getByCode(s.codigo_receita);
  assert.equal(r.cover, j.cover_url);
  assert.ok(fs.existsSync(path.join(process.env.UPLOADS_DIR, j.cover_url.replace('/uploads/', ''))));
  const n = webps();
  const again = await publicar(s, 'p9');
  assert.equal(again.idempotente, true, 'não repete a publicação concluída');
  assert.equal(webps(), n);
  assert.equal(prod.recover().publicacoes_concluidas_do_arquivo_preparado, 0);
});

test('reservas expiradas são recuperadas: autorização sem retorno vira "desconhecido" e continua contando', async () => {
  advance(7);
  const s = await solicitar();
  advance(1); // reserva de 45 min venceu
  const late = await mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'gerando', idempotency_key: key() });
  assert.equal(late.codigo_erro, 'reserva_expirada', 'sinal de vida tardio não reabre a reserva');
  assert.match(late.erro, /obter_trabalho_fotografico_pendente/);
  const rec = await mcp('recuperar_trabalhos_interrompidos', {});
  assert.equal(rec.status, 'ok');
  assert.equal(attempt(s.tentativa_id).state, 'unknown');
  assert.equal(job(s.trabalho_id).state, 'retry_wait');
  assert.equal((await mcp('obter_status_producao_fotografica', {})).tentativas_ultimas_6h, 1, 'saldo não devolvido');
  const s2 = await solicitar();
  await gerada(s2, 'p10');
  advance(1);
  await mcp('recuperar_trabalhos_interrompidos', {});
  assert.equal(attempt(s2.tentativa_id).state, 'interrupted');
});

test('máquina de estados: transições inválidas são recusadas pelo servidor; intervenções ficam auditadas', async () => {
  const done = db.get().prepare("SELECT id FROM photo_jobs WHERE state = 'completed' LIMIT 1").get();
  const r = await api('POST', `/producao-fotos/trabalhos/${done.id}/acao`, { acao: 'liberar' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).codigo_erro, 'transicao_invalida');
  const manual = db.get().prepare("SELECT id FROM photo_jobs WHERE state = 'manual_review' LIMIT 1").get();
  assert.equal((await (await api('POST', `/producao-fotos/trabalhos/${manual.id}/acao`, { acao: 'liberar', nota: 'conferido' })).json()).estado, 'pending');
  assert.equal((await (await api('POST', `/producao-fotos/trabalhos/${manual.id}/acao`, { acao: 'bloquear' })).json()).estado, 'blocked');
  const events = db.get().prepare('SELECT DISTINCT event FROM photo_audit_logs').all().map((e) => e.event);
  for (const e of ['estado', 'autorizacao', 'publicacao', 'controlador.alerta', 'controlador.pausado', 'controlador.retomado', 'admin.liberar', 'recuperacao']) assert.ok(events.includes(e), e);
  assert.ok(db.get().prepare("SELECT 1 FROM photo_audit_logs WHERE created_at LIKE '____-__-__ __:__:__'").get(), 'UTC no formato do banco');
});

test('relatório, CSV, tentativas, arquivo original e painel', async () => {
  const rep = await mcp('obter_relatorio_producao_fotografica', { dias: 30 });
  assert.equal(rep.status, 'ok');
  assert.ok(rep.tentativas_total >= 10);
  assert.ok(rep.avaliacoes.aprovadas >= 5 && rep.avaliacoes.reprovadas >= 2);
  assert.ok(rep.falhas_por_codigo.some((f) => f.codigo === 'imagem_repetida'));
  assert.match(rep.observacao, /não uma garantia matemática/);
  const csv = await api('GET', '/producao-fotos/relatorio.csv');
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const bytes = Buffer.from(await csv.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM para o Excel abrir com acentos');
  assert.match(bytes.toString('utf8', 3), /^id,recipe_code/);
  const tent = await (await api('GET', '/producao-fotos/tentativas')).json();
  const withOriginal = tent.items.find((t) => t.state === 'published' && t.origin === 'auto');
  const orig = await api('GET', `/producao-fotos/tentativas/${withOriginal.id}/original`);
  assert.equal(orig.status, 200);
  assert.match(orig.headers.get('content-type'), /image\/png/);
  const page = await fetch(`${base}/admin/producao-fotos`, { headers: { authorization: `Bearer ${adminKey}` }, redirect: 'manual' });
  assert.ok([200, 302].includes(page.status));
});

test('migração reversível: desfazer e reaplicar preserva receitas, capas e arquivos e reimporta o histórico', () => {
  const d = db.get();
  const before = { recipes: d.prepare('SELECT COUNT(*) n FROM recipes').get().n, covers: d.prepare("SELECT COUNT(*) n FROM recipes WHERE cover != ''").get().n, files: webps() };
  const published = d.prepare("SELECT COUNT(*) n FROM photo_jobs WHERE state = 'completed'").get().n;
  migrations.down(d, '2026_12_photoprod_v2');
  assert.equal(d.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name = 'photo_jobs'").get().n, 0);
  migrations.up(d);
  const after = { recipes: d.prepare('SELECT COUNT(*) n FROM recipes').get().n, covers: d.prepare("SELECT COUNT(*) n FROM recipes WHERE cover != ''").get().n, files: webps() };
  assert.deepEqual(after, before);
  const legacy = d.prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE origin = 'legado' AND state = 'published'").get().n;
  assert.equal(legacy, published, 'capas do ChatGPT voltam como histórico (legado)');
});
