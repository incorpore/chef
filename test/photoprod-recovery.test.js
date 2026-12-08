'use strict';
/**
 * Controlador fotográfico — retomada e conclusão (testes LOCAIS/INTEGRAÇÃO, pelo MCP como o ChatGPT faria):
 * file_id como texto, transferência nativa, publicação completa em uma chamada (concluir_fotografia), interrupção logo após
 * a geração, retomada em outra mensagem/conversa (obter_trabalho_fotografico_pendente), reserva expirada, repetição
 * idempotente, arquivo inválido, imagem reprovada, receita incompatível, capa existente, falha de armazenamento,
 * concorrência, limite móvel de 6 h, diagnóstico, registro de chamadas sem credenciais e a migração de proteção.
 * NÃO é um teste com o ChatGPT real: o "arquivo do ChatGPT" é servido por um servidor HTTP local.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-photorec-'));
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

let server;
let fake;
let base;
let F;
let adminKey;
let admin2Key;
let id = 0;
let offset = 0;
let seed = 100;
const imgs = {};
let adminId;

const photo = (s, w = 1536, h = 1024) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="hsl(${(s * 47) % 360},60%,${30 + (s % 5) * 8}%)"/><circle cx="${(s * 97) % w}" cy="${(s * 61) % h}" r="${200 + (s % 7) * 40}" fill="hsl(${(s * 113) % 360},70%,60%)"/><rect x="${(s * 31) % (w / 2)}" y="${(s * 17) % (h / 2)}" width="${300 + (s % 4) * 90}" height="${180 + (s % 3) * 70}" fill="hsl(${(s * 71) % 360},50%,${20 + (s % 6) * 10}%)" transform="rotate(${s * 13} ${w / 2} ${h / 2})"/></svg>`)).png().toBuffer();
const newImg = async () => { const n = `i${++seed}`; imgs[n] = await photo(seed); return n; };
const file = (name) => ({ download_url: `${F}/files/${name}?sig=SEGREDO-TEMPORARIO-123`, file_id: `file_${name}`, mime_type: 'image/png', file_name: `${name}.png` });
const webps = () => fs.readdirSync(process.env.UPLOADS_DIR).filter((f) => f.endsWith('.webp')).length;
const advance = (h) => { offset += h * 3600e3; };
const key = () => `k-${crypto.randomBytes(6).toString('hex')}`;
const NOTAS_OK = { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 }; // 98
const NOTAS_RUINS = { fidelidade: 20, realismo: 20, texturas: 10, aparencia_apetitosa: 8, iluminacao: 8, composicao: 4, ausencia_artefatos: 3 }; // 73
const AVAL_OK = { notas: NOTAS_OK, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Prato correto e fiel à receita, foto realista, sem texto nem artefatos.' };

async function rpc(name, args, k = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  return res.json();
}
async function mcp(name, args, k = adminKey) {
  const body = await rpc(name, args, k);
  if (body.error) return { status: 'negado', erro: body.error.message };
  const r = body.result;
  return r.structuredContent || { status: r.isError ? 'negado' : 'ok', erro: r.content[0].text };
}
const ids = (s, token = s.token_autorizacao) => ({ trabalho_id: s.trabalho_id, tentativa_id: s.tentativa_id, token_autorizacao: token });
const solicitar = () => mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
const concluir = (s, img, extra = {}) => mcp('concluir_fotografia', { ...ids(s, extra.token || s.token_autorizacao || s.credencial_retomada), codigo_receita: s.codigo_receita, hash_conteudo: s.hash_conteudo, idempotency_key: s.chave_idempotencia, ...(img ? { arquivo: file(img) } : {}), ...AVAL_OK, ...extra, token: undefined });
const pendente = (extra = {}) => mcp('obter_trabalho_fotografico_pendente', { idempotency_key: key(), ...extra });
const job = (jid) => db.get().prepare('SELECT * FROM photo_jobs WHERE id = ?').get(jid);
const attempt = (aid) => db.get().prepare('SELECT * FROM photo_generation_attempts WHERE id = ?').get(aid);
const recipeOf = (s) => db.get().prepare('SELECT * FROM recipes WHERE code = ?').get(s.codigo_receita);
const used = async () => (await mcp('obter_status_producao_fotografica', {})).tentativas_ultimas_6h;
/** Começa cada cenário numa janela de 6 h vazia e sem execução ativa. */
const fresh = async () => { advance(7); await mcp('recuperar_trabalhos_interrompidos', {}); advance(25); await mcp('recuperar_trabalhos_interrompidos', {}); };

test.before(async () => {
  fake = http.createServer((req, res) => {
    const name = new URL(req.url, 'http://x').pathname.replace('/files/', '');
    if (imgs[name]) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(imgs[name]); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  db.open(path.join(tmp, 'chef-test.db'));
  require('../src/photoconfig').set({ concorrencia: 1 }); // modo de uma execução por vez (configurável)
  prod._test.now = () => Date.now() + offset;
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  adminKey = auth.createApiKey(adminId, 'c').key;
  admin2Key = auth.createApiKey(auth.createUser({ email: 'adm2@exemplo.com', name: 'Adm2', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' }), 'c').key;
  const list = [['Bolo de milho cremoso', 'milho verde\nleite\novos'], ['Pudim de leite', 'leite condensado\nleite\novos'], ['Feijoada', 'feijão preto\ncarnes'], ['Lasanha', 'massa de lasanha\nmolho\nqueijo'],
    ['Brigadeiro', 'leite condensado\nchocolate em pó'], ['Coxinha', 'frango\nmassa de batata'], ['Quindim', 'gemas\ncoco ralado'], ['Moqueca', 'peixe\nleite de coco\ndendê'],
    ['Escondidinho', 'mandioca\ncarne-seca'], ['Pão de queijo', 'polvilho\nqueijo minas'], ['Torta de limão', 'limão\nbiscoito'], ['Arroz doce', 'arroz\ncanela'], ['Canjica', 'milho branco\namendoim'],
    ['Strogonoff', 'carne\ncreme de leite\ncogumelos'], ['Baião de dois', 'arroz\nfeijão de corda\nqueijo coalho'], ['Vatapá', 'pão\ncamarão seco\namendoim'], ['Cuscuz paulista', 'farinha de milho\nsardinha\novos'],
    ['Pamonha', 'milho\nqueijo'], ['Tapioca', 'goma de tapioca\ncoco'], ['Bobó de camarão', 'camarão\nmandioca'], ['Galinhada', 'frango\narroz\naçafrão'], ['Paçoca', 'amendoim\nfarinha de mandioca'],
    ['Cocada', 'coco\naçúcar'], ['Rocambole', 'ovos\ndoce de leite'], ['Empadão', 'massa podre\nfrango'], ['Bolinho de chuva', 'farinha\nleite\naçúcar'], ['Caldo verde', 'batata\ncouve\nlinguiça'],
    ['Polenta frita', 'fubá\nágua\nsal'], ['Salpicão', 'frango\nmaionese\nbatata palha'], ['Mousse de maracujá', 'maracujá\ncreme de leite']];
  list.forEach(([t, ing], i) => {
    const r = recipes.create({ title: t, ingredients: ing, steps: `Prepare ${t.toLowerCase()} com cuidado.\nSirva em seguida.`, status: 'published' }, adminId);
    db.get().prepare('UPDATE recipes SET views = ? WHERE id = ?').run(5000 - i * 100, r.id);
  });
});
test.after(() => { server.closeAllConnections?.(); server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('ferramentas novas no tools/list: só concluir_fotografia declara openai/fileParams; registrar_resultado_geracao não', async () => {
  const list = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
  const by = Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
  assert.deepEqual(by.concluir_fotografia._meta, { 'openai/fileParams': ['arquivo'] });
  assert.equal(by.registrar_resultado_geracao._meta?.['openai/fileParams'], undefined);
  assert.equal(by.registrar_resultado_geracao.inputSchema.properties.arquivo_id.type, 'string');
  assert.equal(by.obter_trabalho_fotografico_pendente._meta?.['openai/fileParams'], undefined);
  assert.ok(by.diagnosticar_producao_fotografica.annotations.readOnlyHint);
  assert.ok(!by.concluir_fotografia.inputSchema.required.includes('arquivo'), 'arquivo é opcional quando já está no servidor');
});

test('file_id registrado como TEXTO; tipos errados são recusados com erro explicativo (sem "[object Object]")', async () => {
  await fresh();
  const s = await solicitar();
  assert.match(s.proximo_passo, /concluir_fotografia/);
  const bad = await mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'gerada', arquivo_id: ['file_x'], idempotency_key: key() });
  assert.equal(bad.codigo_erro, 'parametro_invalido');
  assert.match(bad.erro, /arquivo_id deve ser texto/);
  const badTok = await mcp('registrar_resultado_geracao', { ...ids(s), token_autorizacao: { x: 1 }, resultado: 'gerando', idempotency_key: key() });
  assert.equal(badTok.codigo_erro, 'parametro_invalido');
  const ok = await mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'gerada', arquivo_id: 'file_00000000a044820ea34fc151770246a0', idempotency_key: key() });
  assert.equal(ok.status, 'ok');
  assert.equal(attempt(s.tentativa_id).file_id, 'file_00000000a044820ea34fc151770246a0');
  // objeto de arquivo do ChatGPT no lugar do texto: usa só o file_id (repetição com o mesmo arquivo é explicada)
  const again = await mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'gerada', arquivo_id: { file_id: 'file_00000000a044820ea34fc151770246a0', download_url: 'https://x/y' }, idempotency_key: key() });
  assert.equal(again.codigo_erro, 'ja_registrada');
  assert.match(again.erro, /concluir_fotografia/);
  const other = await concluir(s, await newImg());
  assert.equal(other.codigo_erro, 'arquivo_divergente', 'só a imagem registrada pode ser concluída');
  imgs['00000000a044820ea34fc151770246a0'] = await photo(++seed);
  const done = await concluir(s, '00000000a044820ea34fc151770246a0');
  assert.equal(done.status, 'ok', JSON.stringify(done));
});

test('transferência nativa + publicação completa em UMA chamada (registra, avalia, marca-d\'água, WebP 1536×1024, capa)', async () => {
  await fresh();
  const before = webps();
  const s = await solicitar();
  const img = await newImg();
  const r = await concluir(s, img);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.confirmado, true);
  assert.equal(r.formato, 'webp');
  assert.equal(r.marca_dagua, true);
  assert.equal(r.largura, 1536);
  assert.equal(r.altura, 1024);
  assert.match(r.correlacao_id, /^mcp_/);
  assert.equal(recipeOf(s).cover, r.capa);
  assert.equal(webps(), before + 1);
  const meta = await sharp(path.join(process.env.UPLOADS_DIR, r.capa.replace('/uploads/', ''))).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 1536, 1024]);
  const at = attempt(s.tentativa_id);
  assert.equal(at.state, 'published');
  assert.equal(at.file_id, `file_${img}`);
  assert.equal(job(s.trabalho_id).state, 'completed');
  assert.equal(db.get().prepare('SELECT total, result FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id).result, 'aprovada');
  assert.ok(prod.originalFile(at.id), 'original preservado');
  // repetição idempotente: não publica de novo
  const again = await concluir(s, img);
  assert.equal(again.idempotente, true);
  assert.equal(webps(), before + 1);
});

test('interrupção logo após a geração (caso EEV7T8): retomada em outra conversa, sem nova autorização, depois da reserva expirar', async () => {
  await fresh();
  const s = await solicitar(); // autorizou; ChatGPT gerou a imagem e a execução terminou sem chamar mais nada
  const n = await used();
  advance(1); // reserva de 45 min venceu
  // conversa nova: ninguém tem o token; descobre o trabalho pendente
  const p = await pendente();
  assert.equal(p.status, 'ok', JSON.stringify(p));
  assert.equal(p.trabalho_id, s.trabalho_id);
  assert.equal(p.tentativa_id, s.tentativa_id);
  assert.equal(p.codigo_receita, s.codigo_receita);
  assert.equal(p.estado_tentativa, 'unknown');
  assert.equal(p.estado_trabalho, 'retry_wait');
  assert.equal(p.proxima_acao, 'concluir_fotografia');
  assert.equal(p.arquivo_no_servidor, false);
  assert.match(p.instrucao, /MESMA imagem/);
  assert.equal(p.credencial_retomada, undefined, 'a retomada não devolve segredo: o dono é reconhecido pela autenticação');
  assert.ok(p.ingredientes.length && p.modo_de_preparo.length && p.titulo);
  assert.equal(p.hash_conteudo, s.hash_conteudo);
  assert.equal(p.chave_idempotencia, s.chave_idempotencia);
  assert.equal(await used(), n, 'retomar não consome autorização');
  // outro administrador não conclui o trabalho de quem o reservou (trabalho_id/tentativa_id não são credenciais)
  const other0 = await mcp('concluir_fotografia', { ...ids(s), codigo_receita: s.codigo_receita, hash_conteudo: s.hash_conteudo, idempotency_key: s.chave_idempotencia, arquivo: file(await newImg()), ...AVAL_OK }, admin2Key);
  assert.equal(other0.codigo_erro, 'trabalho_de_outro_usuario');
  assert.equal(attempt(s.tentativa_id).state, 'unknown', 'nada mudou com o acesso indevido');
  // a receita não volta para a fila durante o período de graça
  const other = await solicitar();
  assert.notEqual(other.codigo_receita, s.codigo_receita);
  // com outra execução ativa, a retomada espera (uma execução por vez)
  const busy = await pendente({ codigo_receita: s.codigo_receita });
  assert.equal(busy.proxima_acao, 'aguardar');
  assert.equal((await concluir(other, await newImg())).status, 'ok');
  // agora conclui com a imagem gerada na conversa original
  const img = await newImg();
  const p2 = await pendente({ codigo_receita: s.codigo_receita });
  const r = await concluir({ ...p2, token_autorizacao: p2.credencial_retomada }, img);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(recipeOf(s).cover, r.capa);
  assert.equal(attempt(s.tentativa_id).state, 'published');
  assert.equal(await used(), n + 1, 'só a outra solicitação contou; nada contado em dobro');
  const ev = db.get().prepare("SELECT COUNT(*) n FROM photo_audit_logs WHERE attempt_id = ? AND event = 'retomada'").get(s.tentativa_id).n;
  assert.ok(ev >= 1, 'retomada auditada');
});

test('geração registrada e reserva expirada: o arquivo só existe no ChatGPT → pede reenvio explícito, depois publica', async () => {
  await fresh();
  const s = await solicitar();
  const img = await newImg();
  await mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'gerada', arquivo_id: `file_${img}`, idempotency_key: key() });
  advance(1);
  const p = await pendente();
  assert.equal(p.tentativa_id, s.tentativa_id);
  assert.equal(p.estado_tentativa, 'interrupted');
  assert.equal(p.arquivo_id, `file_${img}`);
  assert.equal(p.arquivo_no_servidor, false);
  const tok = p.credencial_retomada;
  const noFile = await concluir({ ...p, token_autorizacao: tok }, null);
  assert.equal(noFile.codigo_erro, 'arquivo_necessario');
  assert.match(noFile.erro, /não consegue buscar arquivos do ChatGPT só pelo file_id/);
  const wrong = await concluir({ ...p, token_autorizacao: tok }, 'outra');
  assert.equal(wrong.codigo_erro, 'arquivo_divergente', 'outro file_id não é aceito para esta tentativa');
  const r = await concluir({ ...p, token_autorizacao: tok }, img);
  assert.equal(r.status, 'ok', JSON.stringify(r));
});

test('mais de 24 h depois: a tentativa não é mais retomável e a receita volta para a fila (sem devolver saldo)', async () => {
  await fresh();
  const s = await solicitar();
  advance(25);
  await mcp('recuperar_trabalhos_interrompidos', {});
  const p = await pendente({ codigo_receita: s.codigo_receita });
  assert.equal(p.proxima_acao, 'solicitar_proxima_fotografia');
  assert.match(p.instrucao, /mais de 24 h/);
  const r = await mcp('concluir_fotografia', { ...ids(s), codigo_receita: s.codigo_receita, hash_conteudo: s.hash_conteudo, idempotency_key: s.chave_idempotencia, arquivo: file(await newImg()), ...AVAL_OK });
  assert.equal(r.status, 'negado');
  assert.equal(recipeOf(s).cover || '', '');
});

test('arquivo já guardado no servidor: falha técnica depois do recebimento → retoma SEM reenviar', async () => {
  await fresh();
  const s = await solicitar();
  const img = await newImg();
  prod._test.faults.marca_dagua = true;
  const fail = await concluir(s, img);
  delete prod._test.faults.marca_dagua;
  assert.equal(fail.codigo_erro, 'falha_marca_dagua');
  assert.equal(attempt(s.tentativa_id).state, 'approved', 'aprovação mantida');
  assert.equal(recipeOf(s).cover || '', '');
  // outra mensagem
  const p = await pendente();
  assert.equal(p.tentativa_id, s.tentativa_id);
  assert.equal(p.arquivo_no_servidor, true);
  assert.equal(p.avaliacao.nota_total, 98);
  assert.match(p.instrucao, /SEM arquivo/);
  const r = await concluir({ ...p, token_autorizacao: p.credencial_retomada }, null);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  await mcp('retomar_producao_fotografica', {}); // zera o contador de falhas técnicas para os próximos cenários
});

test('falha de armazenamento: nada muda de estado, erro claro, e a repetição funciona', async () => {
  await fresh();
  const s = await solicitar();
  const img = await newImg();
  prod._test.faults.armazenamento = true;
  const fail = await concluir(s, img);
  delete prod._test.faults.armazenamento;
  assert.equal(fail.codigo_erro, 'falha_armazenamento');
  assert.equal(fail.codigo_http, 424);
  assert.equal(attempt(s.tentativa_id).state, 'authorized');
  assert.equal(job(s.trabalho_id).state, 'generation_authorized');
  const r = await concluir(s, img);
  assert.equal(r.status, 'ok', JSON.stringify(r));
});

test('arquivo inválido, download indisponível e proporção errada', async () => {
  await fresh();
  const s = await solicitar();
  imgs.quebrada = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(300)]);
  const broken = await concluir(s, 'quebrada');
  assert.equal(broken.codigo_erro, 'imagem_corrompida');
  assert.equal(attempt(s.tentativa_id).state, 'authorized', 'arquivo inválido não consome a tentativa');
  const gone = await concluir(s, 'nao-existe');
  assert.match(gone.codigo_erro, /download_falhou|reenvio_necessario/);
  assert.match(gone.erro, /Reenvie a mesma imagem/);
  assert.doesNotMatch(JSON.stringify(gone), /SEGREDO-TEMPORARIO/, 'URL assinada não aparece');
  imgs.alta = await photo(7, 1000, 2000);
  const tall = await concluir(s, 'alta');
  assert.equal(tall.codigo_erro, 'proporcao_invalida');
  assert.equal(recipeOf(s).cover || '', '');
  assert.equal(attempt(s.tentativa_id).state, 'rejected');
});

test('imagem reprovada (nota < 95 ou rejeição obrigatória) nunca é publicada', async () => {
  await fresh();
  const s = await solicitar();
  const r = await concluir(s, await newImg(), { notas: NOTAS_RUINS, nota_total: 73, fidelidade_confirmada: false, rejeicoes_obrigatorias: { ingredientes_incompativeis: true }, justificativa: 'Ingredientes errados: aparece carne no lugar de milho.' });
  assert.equal(r.status, 'rejeitada');
  assert.equal(r.publicada, false);
  assert.match(r.motivo, /nota 73 < 95/);
  assert.equal(recipeOf(s).cover || '', '');
  assert.equal(attempt(s.tentativa_id).state, 'rejected');
  assert.equal(job(s.trabalho_id).state, 'retry_wait');
  const again = await concluir(s, await newImg(), AVAL_OK);
  assert.equal(again.status, 'rejeitada', 'repetir a mesma chave devolve o mesmo resultado; não dá para "reaprovar"');
  assert.equal(recipeOf(s).cover || '', '');
});

test('receita incompatível: código ou hash divergente, receita alterada, e capa existente preservada', async () => {
  await fresh();
  const s = await solicitar();
  assert.equal((await concluir(s, await newImg(), { codigo_receita: 'ZZZZZZ' })).codigo_erro, 'codigo_divergente');
  assert.equal((await concluir(s, await newImg(), { hash_conteudo: 'x'.repeat(16) })).codigo_erro, 'hash_divergente');
  const rec = recipeOf(s);
  db.get().prepare('UPDATE recipes SET cover = ? WHERE id = ?').run('/uploads/capa-original.jpg', rec.id);
  const r = await concluir(s, await newImg());
  assert.equal(r.codigo_erro, 'capa_existente');
  assert.equal(recipeOf(s).cover, '/uploads/capa-original.jpg', 'capa existente não foi substituída');
  assert.equal(job(s.trabalho_id).state, 'skipped');

  await fresh();
  const s2 = await solicitar();
  recipes.update(recipeOf(s2).id, { ingredients: 'outro ingrediente\nmais um' });
  const r2 = await concluir(s2, await newImg());
  assert.equal(r2.codigo_erro, 'receita_alterada');
  assert.equal(recipeOf(s2).cover || '', '');
});

test('concorrência: duas conclusões simultâneas publicam uma única vez', async () => {
  await fresh();
  const before = webps();
  const s = await solicitar();
  const img = await newImg();
  const [a, b] = await Promise.all([concluir(s, img), concluir(s, img)]);
  const oks = [a, b].filter((x) => x.status === 'ok');
  assert.ok(oks.length >= 1, JSON.stringify([a, b]));
  assert.equal(webps(), before + 1, 'uma publicação só');
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE job_id = ? AND state = 'published'").get(s.trabalho_id).n, 1);
});

test('limite móvel: 5 autorizações em 6 h; retomar e concluir não contam; nunca devolve saldo', async () => {
  await fresh();
  const got = [];
  for (let i = 0; i < 5; i++) {
    const s = await solicitar();
    assert.equal(s.status, 'ok', JSON.stringify(s));
    got.push(s);
    await pendente({ trabalho_id: s.trabalho_id });
    const p = await pendente({ trabalho_id: s.trabalho_id });
    assert.equal((await concluir({ ...p, token_autorizacao: p.credencial_retomada }, await newImg())).status, 'ok');
    advance(0.5);
  }
  assert.equal(await used(), 5);
  const sixth = await solicitar();
  assert.equal(sixth.codigo_erro, 'limite_fornecedor');
  assert.ok(sixth.proxima_autorizacao_disponivel);
  advance(3.6); // a primeira saiu da janela de 6 h
  assert.equal((await solicitar()).status, 'ok');
});

test('diagnóstico e registro de chamadas com correlação, sem credenciais nem URLs assinadas', async () => {
  const bad = await rpc('concluir_fotografia', { trabalho_id: 'pj_x', tentativa_id: 'pa_x', token_autorizacao: 'TOKEN-SUPER-SECRETO-1234567890', codigo_receita: 'X', hash_conteudo: 'h', idempotency_key: 'kkkkkkkk', arquivo: file('nao-existe') });
  const corr = bad.result._meta.correlation_id;
  assert.match(corr, /^mcp_/);
  const d = await mcp('diagnosticar_producao_fotografica', {});
  assert.equal(d.status, 'ok');
  for (const k of ['estado_controlador', 'trabalhos_ativos', 'trabalhos_interrompidos_retomaveis', 'ultima_operacao', 'ultimo_erro', 'armazenamento', 'processamento_imagens', 'banco', 'problemas_transferencia', 'proxima_acao_recomendada', 'limitacoes', 'limite']) assert.ok(k in d, k);
  assert.equal(d.armazenamento.gravavel, true);
  assert.equal(d.processamento_imagens.disponivel, true);
  assert.equal(d.banco.integridade, 'ok');
  assert.equal(d.ultimo_erro.correlacao_id, corr);
  assert.equal(d.ultimo_erro.codigo, 'tentativa_inexistente');
  const rows = db.get().prepare('SELECT * FROM mcp_call_log').all();
  const all = JSON.stringify(rows);
  assert.doesNotMatch(all, /TOKEN-SUPER-SECRETO/);
  assert.doesNotMatch(all, /SEGREDO-TEMPORARIO/);
  assert.doesNotMatch(all, /sig=/);
  const row = rows.find((x) => x.correlation_id === corr);
  assert.equal(row.tool, 'concluir_fotografia');
  assert.match(row.args_summary, /"token_autorizacao":"\[oculto\]"/);
  assert.match(row.args_summary, /"file_id":"file_nao-existe"/);
});

test('migração de proteção: tentativa expirada recente fica reservada 24 h; o "down" só remove o registro de chamadas', async () => {
  await fresh();
  const s = await solicitar();
  advance(1);
  await mcp('recuperar_trabalhos_interrompidos', {});
  // simula o estado antigo (produção antes da correção): backoff de 10 min
  db.get().prepare("UPDATE photo_jobs SET next_attempt_at = datetime('now') WHERE id = ?").run(s.trabalho_id);
  db.get().prepare("UPDATE photo_generation_attempts SET authorized_at = datetime('now', '-3 hours') WHERE job_id = ? AND id != ?").run(s.trabalho_id, s.tentativa_id); // tentativas antigas da mesma receita
  db.get().prepare("UPDATE photo_generation_attempts SET authorized_at = datetime('now', '-2 hours') WHERE id = ?").run(s.tentativa_id);
  const recipesBefore = db.get().prepare('SELECT COUNT(*) n FROM recipes').get().n;
  migrations.down(db.get(), '2026_12_mcp_call_log');
  assert.equal(db.get().prepare("SELECT name FROM sqlite_master WHERE name = 'mcp_call_log'").get(), undefined);
  migrations.up(db.get());
  const j = job(s.trabalho_id);
  const at = attempt(s.tentativa_id);
  assert.equal(j.next_attempt_at, db.get().prepare("SELECT datetime(?, '+24 hours') t").get(at.authorized_at).t);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM recipes').get().n, recipesBefore);
  assert.ok(migrations.status(db.get()).every((m) => m.applied_at));
});
