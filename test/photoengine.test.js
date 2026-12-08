'use strict';
/**
 * Universal Image Production Engine 2.0 — testes de resistência (os 20 cenários da especificação) com um cliente MCP
 * GENÉRICO: só JSON-RPC tools/call, sem openai/fileParams (imagens por Base64, fragmentos e URL).
 * O worker roda de verdade (setTimeout no mesmo processo); "reinício" = fechar e reabrir o banco + reconciliação.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-engine-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';
process.env.IMPORT_ALLOW_PRIVATE = '1';
process.env.PROV_TEST_KEY = 'segredo-do-fornecedor';
process.env.PROV_WEBHOOK_SECRET = 'segredo-webhook-123';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const prod = require('../src/photoprod');
const engine = require('../src/photoengine');
const pcfg = require('../src/photoconfig');
const { createApp } = require('../src/app');

const DBFILE = path.join(tmp, 'chef-engine.db');
let server; let fake; let base; let F; let adminKey; let adminId; let admin2Key;
let id = 0; let offset = 0; let seed = 100;
const R = {};
const provHits = { auth: [], polls: 0 };

const photo = (s, w = 1536, h = 1024) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="${s % 2}" y1="0" x2="${1 - (s % 2)}" y2="1"><stop offset="0" stop-color="hsl(${s * 47 % 360},70%,${30 + s * 7 % 40}%)"/><stop offset="1" stop-color="hsl(${s * 91 % 360},60%,${20 + s * 13 % 50}%)"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${(s * 173) % w}" cy="${(s * 97) % h}" r="${h / 4}" fill="#fff" opacity=".7"/><rect x="${(s * 311) % w}" y="${(s * 53) % h}" width="${w / 5}" height="${h / 6}" fill="#000" opacity=".5"/><polygon points="${(s * 37) % w},${(s * 71) % h} ${(s * 59) % w},${(s * 13) % h} ${(s * 83) % w},${(s * 29) % h}" fill="hsl(${s * 13 % 360},80%,50%)"/></svg>`)).png().toBuffer();
const nextImg = () => photo(seed += 7);
const shaHex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const key = (p = 'k') => `${p}-${crypto.randomBytes(6).toString('hex')}`;
const advance = (min) => { offset += min * 60e3; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOTAS_OK = { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 }; // 98
const AV_OK = { notas: NOTAS_OK, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Prato correto, ingredientes compatíveis, luz natural, sem texto nem montagem.' };
const AV_RUIM = { notas: { fidelidade: 10, realismo: 20, texturas: 10, aparencia_apetitosa: 8, iluminacao: 8, composicao: 4, ausencia_artefatos: 3 }, nota_total: 63, fidelidade_confirmada: false, rejeicoes_obrigatorias: { prato_incorreto: true }, justificativa: 'A imagem mostra outro prato, incompatível com a receita.' };
const b64 = (buf) => ({ tipo: 'base64', mime_type: 'image/png', dados: buf.toString('base64') });
const ids = (t) => ({ trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, credencial: t.credencial });

/** Cliente MCP genérico: JSON-RPC puro (sem extensões de fornecedor). */
async function mcp(name, args = {}, k = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k}`, 'user-agent': 'cliente-mcp-generico/1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const body = await res.json();
  if (body.error) return { status: 'negado', erro: body.error.message };
  return body.result.structuredContent || { status: body.result.isError ? 'negado' : 'ok', erro: body.result.content?.[0]?.text };
}
const job = (j) => db.get().prepare('SELECT * FROM photo_jobs WHERE id = ?').get(j);
const attempt = (a) => db.get().prepare('SELECT * FROM photo_generation_attempts WHERE id = ?').get(a);
const coverOf = (code) => db.get().prepare('SELECT cover FROM recipes WHERE code = ?').get(code)?.cover || '';
const windowUsed = () => db.get().prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE provider_id != 'manual'").get().n;
const webps = () => fs.readdirSync(process.env.UPLOADS_DIR).filter((f) => f.endsWith('.webp')).length;

async function tarefa(extra = {}) {
  const t = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key('t'), ...extra });
  assert.equal(t.status, 'ok', JSON.stringify(t));
  return t;
}
async function autorizada(extra = {}) {
  const t = await tarefa(extra);
  const a = await mcp('autorizar_geracao_fotografica', { ...ids(t), idempotency_key: key('a') });
  assert.equal(a.status, 'ok', JSON.stringify(a));
  return t;
}
async function waitState(jobId, states, ms = 15000) {
  const end = Date.now() + ms;
  let c;
  while (Date.now() < end) {
    c = await mcp('consultar_trabalho_fotografico', { trabalho_id: jobId });
    if (states.includes(c.estado)) return c;
    await sleep(60);
  }
  assert.fail(`timeout esperando ${states} (atual: ${c?.estado} ${JSON.stringify(c?.operacao)})`);
}
async function restart() { // "reinicia" o processo: fecha e reabre o banco; o worker volta pela inicialização
  engine.stop();
  db.close();
  db.open(DBFILE);
  pcfg.reset();
  engine.startup();
}

test.before(async () => {
  fake = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    for await (const c of req) body += c;
    if (u.pathname.startsWith('/files/')) { const img = await photo(Number(u.pathname.split('/').pop())); res.writeHead(200, { 'content-type': 'image/png' }); return res.end(img); }
    if (u.pathname === '/expirada') { res.writeHead(404); return res.end(); }
    if (u.pathname === '/erro500') { res.writeHead(500); return res.end('falha'); }
    if (u.pathname === '/prov/sync') { provHits.auth.push(req.headers.authorization); const img = await photo(900); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ imagem_base64: img.toString('base64') })); }
    if (u.pathname === '/prov/async') { res.writeHead(202, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: `ext-${JSON.parse(body).referencia}` })); }
    if (u.pathname.startsWith('/prov/poll/')) { provHits.polls++; if (provHits.polls < 2) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ status: 'pendente' })); } res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ status: 'concluido', imagem_url: `${F}/files/950` })); }
    if (u.pathname === '/prov/500') { res.writeHead(500); return res.end(); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  db.open(DBFILE);
  pcfg.set({ limite_global: 200, concorrencia: 10, worker_intervalo_ms: 200, worker_lease_segundos: 30 });
  prod._test.now = () => Date.now() + offset;
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  adminKey = auth.createApiKey(adminId, 'agente').key;
  admin2Key = auth.createApiKey(auth.createUser({ email: 'adm2@exemplo.com', name: 'Adm2', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' }), 'avaliador').key;
  const pratos = ['Bolo de cenoura', 'Pudim de leite', 'Feijoada', 'Lasanha', 'Brigadeiro', 'Coxinha', 'Quindim', 'Moqueca', 'Escondidinho', 'Pão de queijo', 'Torta de limão', 'Arroz doce', 'Canjica', 'Cuscuz', 'Vatapá', 'Baião de dois', 'Tutu de feijão', 'Pamonha', 'Curau', 'Bobó de camarão', 'Galinhada', 'Arroz carreteiro', 'Paçoca', 'Cocada', 'Mungunzá', 'Acarajé', 'Tapioca', 'Bolinho de chuva', 'Rabanada', 'Sagu', 'Strogonoff', 'Picadinho', 'Farofa', 'Caldo verde', 'Bolo de fubá', 'Manjar', 'Pavê', 'Mousse de maracujá', 'Empadão', 'Torta de frango'];
  pratos.forEach((t, i) => {
    R[t] = recipes.create({ title: t, ingredients: `ingrediente ${i} de ${t.toLowerCase()}\nsal\nágua ${i}`, steps: `Prepare ${t.toLowerCase()} com cuidado.\nSirva.`, status: 'published' }, adminId);
    db.get().prepare('UPDATE recipes SET views = ? WHERE id = ?').run(10000 - i * 10, R[t].id);
  });
  engine.start();
});
test.after(() => { engine.stop(); server.closeAllConnections?.(); server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('descoberta MCP real: ferramentas universais com JSON Schema válido, sem exigir extensões', async () => {
  const list = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then((r) => r.json());
  const names = list.result.tools.map((t) => t.name);
  for (const n of ['descobrir_capacidades_fotograficas', 'obter_proxima_tarefa_fotografica', 'autorizar_geracao_fotografica', 'receber_imagem_universal', 'registrar_avaliacao_imagem', 'solicitar_publicacao_imagem', 'entregar_fotografia', 'consultar_trabalho_fotografico', 'listar_trabalhos_pendentes', 'reconciliar_trabalhos_fotograficos', 'diagnosticar_producao_universal', 'iniciar_transferencia_imagem', 'enviar_fragmento_imagem', 'consultar_transferencia_imagem', 'finalizar_transferencia_imagem', 'cancelar_transferencia_imagem', 'gerar_com_fornecedor']) assert.ok(names.includes(n), n);
  for (const t of list.result.tools.filter((x) => /fotogr|imagem|fornecedor/.test(x.name) && !['publicar_fotografia_validada'].includes(x.name))) { // a ferramenta antiga do ChatGPT continua como era
    assert.equal(t.inputSchema.type, 'object', t.name);
    assert.ok(!(t.inputSchema.required || []).includes('arquivo'), `${t.name} não pode exigir o arquivo nativo da OpenAI`);
  }
  const ent = list.result.tools.find((t) => t.name === 'entregar_fotografia');
  assert.deepEqual(ent._meta['openai/fileParams'], ['arquivo'], 'ChatGPT continua com o arquivo nativo (opcional)');
  const cap = await mcp('descobrir_capacidades_fotograficas');
  assert.equal(cap.versao, 'chef-photo/2');
  assert.ok(cap.modalidades_transferencia.some((m) => m.tipo === 'fragmentos'));
  assert.ok(cap.estados.includes('generation_unknown') && cap.estados.includes('awaiting_review'));
  assert.equal(cap.limites_producao.limite_global, 200);
});

test('fluxo universal completo (cliente genérico, Base64): reserva não consome limite; autorização consome uma; worker publica', async () => {
  const before = windowUsed();
  const t = await tarefa();
  assert.equal(t.autorizado, false);
  assert.ok(t.prompt_geracao.includes(t.titulo) && t.prompt_negativo.includes('texto'));
  assert.ok(t.hash_conteudo && t.chave_idempotencia && t.prazo_reserva && t.descricao_fotografica);
  assert.equal(t.credencial, undefined, 'nenhuma credencial é devolvida ao modelo');
  assert.equal(windowUsed(), before, 'reservar não conta no limite');
  const a = await mcp('autorizar_geracao_fotografica', { ...ids(t), idempotency_key: key() });
  assert.equal(a.autorizado, true);
  assert.equal(windowUsed(), before + 1);
  const img = await nextImg();
  const e = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), avaliacao: AV_OK, idempotency_key: key('e'), cliente: { cliente: 'teste-generico' } });
  assert.equal(e.status, 'ok', JSON.stringify(e));
  assert.equal(e.arquivo.sha256, shaHex(img));
  assert.equal(e.avaliacao.resultado, 'aprovada');
  assert.match(e.operacao_id, /^op_/);
  const c = await waitState(t.trabalho_id, ['published']);
  assert.equal(c.progresso, 100);
  assert.equal(c.publicacao.confirmada, true);
  assert.match(coverOf(t.codigo_receita), /^\/uploads\/.+\.webp$/);
  const meta = await sharp(path.join(process.env.UPLOADS_DIR, coverOf(t.codigo_receita).replace('/uploads/', ''))).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 1536, 1024]);
  assert.equal(windowUsed(), before + 1, 'receber, avaliar e publicar não consomem autorização');
  const rev = db.get().prepare('SELECT file_sha256 FROM photo_quality_reviews WHERE attempt_id = ?').get(t.tentativa_id);
  assert.equal(rev.file_sha256, shaHex(img), 'avaliação vinculada ao hash exato');
});

test('1/12. ChatGPT encerra a conversa depois de gerar: a reserva expira, a geração vira desconhecida e a MESMA imagem é entregue depois, sem nova autorização', async () => {
  const t = await autorizada({ fornecedor: 'chatgpt' });
  const used = windowUsed();
  advance(50); // passou o prazo da autorização (45 min)
  const r = await mcp('reconciliar_trabalhos_fotograficos');
  assert.equal(r.status, 'ok');
  const c = await mcp('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id });
  assert.equal(c.estado, 'generation_unknown');
  assert.match(c.proxima_acao, /MESMA imagem/);
  // outra conversa / outro cliente entrega pela credencial original
  const e = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await nextImg()), avaliacao: AV_OK, idempotency_key: key('e') });
  assert.equal(e.status, 'ok', JSON.stringify(e));
  await waitState(t.trabalho_id, ['published']);
  assert.equal(windowUsed(), used, 'nenhuma autorização nova');
});

test('2. cliente desconecta logo depois de entregar: o worker publica sozinho', async () => {
  engine.stop();
  const t = await autorizada();
  const e = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await nextImg()), avaliacao: AV_OK, idempotency_key: key('e') });
  assert.equal(e.estado, 'processing', 'devolve na hora, sem esperar o processamento');
  // o cliente some: nenhuma chamada a mais dele. O worker (re)iniciado conclui.
  engine.start();
  const end = Date.now() + 15000;
  while (job(t.trabalho_id).state !== 'completed' && Date.now() < end) await sleep(50);
  assert.equal(job(t.trabalho_id).state, 'completed');
  assert.ok(coverOf(t.codigo_receita));
});

test('3/13. servidor reinicia durante a transferência; fragmentos fora de ordem; retomada e entrega por fragmentos MCP', async () => {
  const t = await autorizada();
  const img = await nextImg();
  const size = 4096;
  const parts = [];
  for (let i = 0; i * size < img.length; i++) parts.push(img.subarray(i * size, (i + 1) * size));
  const s = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: img.length, sha256: shaHex(img), tamanho_fragmento: size, trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, idempotency_key: key('x') });
  assert.equal(s.status, 'ok', JSON.stringify(s));
  const order = parts.map((_, i) => i).reverse(); // fora de ordem
  const half = Math.floor(order.length / 2);
  for (const i of order.slice(0, half)) assert.equal((await mcp('enviar_fragmento_imagem', { transferencia_id: s.transferencia_id, indice: i, dados: parts[i].toString('base64'), sha256_fragmento: shaHex(parts[i]) })).status, 'ok');
  assert.equal((await mcp('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id })).estado, 'receiving');
  await restart();
  const q = await mcp('consultar_transferencia_imagem', { transferencia_id: s.transferencia_id });
  assert.equal(q.fragmentos_pendentes.length, parts.length - half);
  for (const i of q.fragmentos_pendentes) await mcp('enviar_fragmento_imagem', { transferencia_id: s.transferencia_id, indice: i, dados: parts[i].toString('base64'), sha256_fragmento: shaHex(parts[i]) });
  const f = await mcp('finalizar_transferencia_imagem', { transferencia_id: s.transferencia_id });
  assert.equal(f.sha256, shaHex(img));
  const e = await mcp('entregar_fotografia', { ...ids(t), arquivo_id: f.arquivo_id, avaliacao: AV_OK, idempotency_key: key('e') });
  assert.equal(e.status, 'ok', JSON.stringify(e));
  await waitState(t.trabalho_id, ['published']);
});

test('4. servidor reinicia durante o processamento: lease vence e o worker retoma do original', async () => {
  engine.stop();
  const t = await autorizada();
  await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await nextImg()), avaliacao: AV_OK, idempotency_key: key('e') });
  engine._test.crashOn = 'publicar'; // processo "morre" com a operação em andamento
  await engine.tick();
  engine._test.crashOn = null;
  assert.equal(job(t.trabalho_id).state, 'uploading');
  assert.equal(db.get().prepare("SELECT state FROM photo_operations WHERE job_id = ?").get(t.trabalho_id).state, 'running');
  advance(1); // lease de 30 s venceu
  await restart();
  await waitState(t.trabalho_id, ['published']);
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM media_files WHERE recipe_id = (SELECT recipe_id FROM photo_jobs WHERE id = ?)").get(t.trabalho_id).n, 1);
});

test('4b. kill -9 durante a publicação (sem esperar o lease): reinício devolve a imagem aprovada e publica uma vez, sem nova autorização', async () => {
  engine.stop();
  const t = await autorizada();
  await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await nextImg()), avaliacao: AV_OK, idempotency_key: key('e') });
  engine._test.crashOn = 'publicar';
  await engine.tick();
  engine._test.crashOn = null;
  // a operação ficou com o lease de OUTRO processo (o que morreu), ainda válido
  db.get().prepare("UPDATE photo_operations SET lease_owner = 'w_99999_morto' WHERE job_id = ? AND state = 'running'").run(t.trabalho_id);
  const auths = db.get().prepare('SELECT COUNT(*) n FROM photo_generation_attempts').get().n;
  prod.startup(); // recuperação de partida do controlador (server.js)
  assert.equal(job(t.trabalho_id).state, 'approved', 'imagem aprovada não pode virar "reserva expirou"');
  await restart(); // worker do novo processo
  await waitState(t.trabalho_id, ['published']);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM photo_generation_attempts').get().n, auths, 'nenhuma autorização nova');
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM photo_operations WHERE job_id = ? AND kind = 'publicar' AND state = 'done'").get(t.trabalho_id).n, 1);
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM photo_audit_logs WHERE job_id = ? AND detail LIKE 'reserva expirou%'").get(t.trabalho_id).n, 0);
});

test('5/19. servidor reinicia durante a publicação: conclusão a partir do arquivo preparado, uma única vez', async () => {
  engine.stop();
  const t = await autorizada();
  await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await nextImg()), avaliacao: AV_OK, idempotency_key: key('e') });
  const before = webps();
  prod._test.faults.durante_upload = true;
  await engine.tick();
  delete prod._test.faults.durante_upload;
  assert.equal(job(t.trabalho_id).state, 'uploading');
  assert.ok(attempt(t.tentativa_id).planned_url, 'arquivo preparado (staging) registrado');
  advance(1);
  await restart();
  await waitState(t.trabalho_id, ['published']);
  assert.equal(webps(), before + 1, 'publicado uma vez');
  assert.equal(coverOf(t.codigo_receita), attempt(t.tentativa_id).planned_url);
});

test('6/7. mesmo arquivo enviado duas vezes e mesma chave reutilizada: nada é duplicado', async () => {
  const t = await autorizada();
  const img = await nextImg();
  const k = key('e');
  const used = windowUsed();
  const e1 = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), avaliacao: AV_OK, idempotency_key: k });
  const e2 = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), avaliacao: AV_OK, idempotency_key: k });
  assert.equal(e2.idempotente, true);
  assert.equal(e2.operacao_id, e1.operacao_id);
  const e3 = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), idempotency_key: key('e') }); // mesmo arquivo, outra chave
  assert.equal(e3.status, 'ok', JSON.stringify(e3));
  await waitState(t.trabalho_id, ['published']);
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM photo_operations WHERE job_id = ? AND kind = 'publicar'").get(t.trabalho_id).n, 1);
  const a2 = await mcp('autorizar_geracao_fotografica', { ...ids(t), idempotency_key: key('a') });
  assert.equal(a2.idempotente, true, 'nunca autoriza duas vezes a mesma tentativa');
  assert.equal(windowUsed(), used);
  // a mesma imagem numa receita diferente é recusada (imagem repetida) e não é publicada
  const t2 = await autorizada();
  await mcp('entregar_fotografia', { ...ids(t2), fonte: b64(img), avaliacao: AV_OK, idempotency_key: key('e') });
  const c = await waitState(t2.trabalho_id, ['rejected', 'retry_wait', 'failed']);
  assert.equal(c.operacao.erro.codigo, 'imagem_repetida');
  assert.equal(coverOf(t2.codigo_receita), '');
});

test('8. dois agentes pedem tarefa ao mesmo tempo: receitas diferentes, nunca a mesma; autorizações concorrentes da mesma tentativa viram uma', async () => {
  const [x, y] = await Promise.all([tarefa(), tarefa()]);
  assert.notEqual(x.codigo_receita, y.codigo_receita);
  const used = windowUsed();
  const [a, b] = await Promise.all([mcp('autorizar_geracao_fotografica', { ...ids(x), idempotency_key: key() }), mcp('autorizar_geracao_fotografica', { ...ids(x), idempotency_key: key() })]);
  assert.ok([a, b].every((r) => r.status === 'ok' && r.autorizado));
  assert.equal(windowUsed(), used + 1);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM photo_generation_attempts WHERE id = ?').get(x.tentativa_id).n, 1);
});

test('9/10/11. arquivo inexistente, URL expirada e HTTP 500 na origem: estado preservado, nada publicado, nova entrega funciona', async () => {
  const t = await autorizada();
  const n1 = await mcp('entregar_fotografia', { ...ids(t), arquivo_id: `img_${'0'.repeat(20)}`, idempotency_key: key() });
  assert.equal(n1.codigo_erro, 'arquivo_inexistente');
  const n2 = await mcp('entregar_fotografia', { ...ids(t), fonte: { tipo: 'url', url: `${F}/expirada` }, idempotency_key: key() });
  assert.equal(n2.codigo_erro, 'url_expirada');
  const n3 = await mcp('entregar_fotografia', { ...ids(t), fonte: { tipo: 'url', url: `${F}/erro500` }, idempotency_key: key() });
  assert.equal(n3.codigo_erro, 'download_falhou');
  assert.equal((await mcp('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id })).estado, 'authorized', 'a tentativa continua aguardando o arquivo');
  const ok = await mcp('entregar_fotografia', { ...ids(t), fonte: { tipo: 'url', url: `${F}/files/${seed += 7}` }, avaliacao: AV_OK, idempotency_key: key() });
  assert.equal(ok.status, 'ok', JSON.stringify(ok));
  await waitState(t.trabalho_id, ['published']);
});

test('14. teto de infraestrutura (opcional) atingido: reserva negada com próxima liberação; entrega e publicação não consomem', async () => {
  pcfg.set({ limite_global: windowUsed() + 1 });
  const t = await autorizada();
  const t2 = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key() });
  assert.equal(t2.codigo_erro, 'limite_infraestrutura');
  assert.ok(t2.proxima_autorizacao_disponivel);
  const e = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await nextImg()), avaliacao: AV_OK, idempotency_key: key() });
  assert.equal(e.status, 'ok');
  await waitState(t.trabalho_id, ['published']);
  pcfg.set({ limite_global: 200 });
});

test('15/16. imagem incompatível é reprovada e nunca publicada; sem avaliação o worker espera (não inventa); avaliador independente usa o hash exato', async () => {
  const t = await autorizada();
  const bad = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await nextImg()), avaliacao: AV_RUIM, idempotency_key: key() });
  assert.equal(bad.avaliacao.resultado, 'rejeitada');
  assert.equal(bad.operacao_id, undefined);
  const p = await mcp('solicitar_publicacao_imagem', { trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id });
  assert.equal(p.codigo_erro, 'sem_aprovacao');
  assert.equal(coverOf(t.codigo_receita), '');

  const u = await autorizada();
  const img = await nextImg();
  const e = await mcp('entregar_fotografia', { ...ids(u), fonte: b64(img), idempotency_key: key() }); // "o avaliador falhou"
  assert.equal(e.estado, 'awaiting_review');
  await sleep(600); // o worker roda e não faz nada com ela
  assert.equal(job(u.trabalho_id).state, 'generated');
  assert.equal(coverOf(u.codigo_receita), '');
  const pend = await mcp('listar_trabalhos_pendentes', { estado: 'aguardando_avaliacao' });
  assert.ok(pend.itens.some((x) => x.trabalho_id === u.trabalho_id));
  const wrong = await mcp('registrar_avaliacao_imagem', { trabalho_id: u.trabalho_id, tentativa_id: u.tentativa_id, arquivo_sha256: shaHex(Buffer.from('outra')), ...AV_OK, idempotency_key: key() });
  assert.equal(wrong.codigo_erro, 'hash_divergente');
  // avaliador independente = OUTRO administrador autenticado (sem credencial nenhuma); ele pode publicar o que aprovou
  const rv = await mcp('registrar_avaliacao_imagem', { trabalho_id: u.trabalho_id, tentativa_id: u.tentativa_id, arquivo_sha256: shaHex(img), ...AV_OK, idempotency_key: key() }, admin2Key);
  assert.equal(rv.avaliador, 'independente');
  const pub = await mcp('solicitar_publicacao_imagem', { trabalho_id: u.trabalho_id, tentativa_id: u.tentativa_id }, admin2Key);
  assert.match(pub.operacao_id, /^op_/);
  await waitState(u.trabalho_id, ['published']);
});

test('17/18. receita alterada durante o trabalho e receita que ganha capa antes da conclusão: nada é sobrescrito', async () => {
  engine.stop();
  const t = await autorizada();
  await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await nextImg()), avaliacao: AV_OK, idempotency_key: key() });
  const rec = db.get().prepare('SELECT id FROM recipes WHERE code = ?').get(t.codigo_receita);
  recipes.update(rec.id, { ingredients: 'ingrediente totalmente diferente\nmais um' });
  const u = await autorizada();
  await mcp('entregar_fotografia', { ...ids(u), fonte: b64(await nextImg()), avaliacao: AV_OK, idempotency_key: key() });
  db.get().prepare("UPDATE recipes SET cover = '/uploads/manual.jpg' WHERE code = ?").run(u.codigo_receita);
  engine.start();
  const c1 = await waitState(t.trabalho_id, ['retry_wait', 'cancelled']);
  assert.equal(c1.operacao.erro.codigo, 'receita_alterada');
  assert.equal(coverOf(t.codigo_receita), '');
  const c2 = await waitState(u.trabalho_id, ['cancelled']);
  assert.equal(c2.operacao.erro.codigo, 'capa_existente');
  assert.equal(coverOf(u.codigo_receita), '/uploads/manual.jpg', 'capa existente preservada');
});

test('20. trabalho bloqueado (sem arquivo, resultado desconhecido) não impede as demais receitas; prazo de recuperação expira', async () => {
  pcfg.set({ concorrencia: 1 });
  // limpa ativos de testes anteriores
  for (const j of db.get().prepare(`SELECT id FROM photo_jobs WHERE state IN ('reserved', 'generation_authorized', 'generating', 'generated', 'approved')`).all()) prod.adminJob({ label: 'teste' }, j.id, 'pular');
  const stuck = await autorizada(); // nunca entrega (o caso BVTT55)
  const other = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key() });
  assert.equal(other.codigo_erro, 'concorrencia_esgotada', 'enquanto ativo, ocupa a única vaga');
  advance(50);
  const ok = await tarefa(); // a vaga liberou sozinha: o trabalho parado não bloqueia o catálogo
  assert.notEqual(ok.codigo_receita, stuck.codigo_receita);
  assert.equal((await mcp('consultar_trabalho_fotografico', { trabalho_id: stuck.trabalho_id })).estado, 'generation_unknown');
  // reserva sem autorização também expira sozinha (15 min) e volta para a fila sem custo
  const used = windowUsed();
  advance(20);
  const again = await tarefa();
  assert.ok(again.trabalho_id);
  assert.equal(windowUsed(), used);
  assert.equal(job(ok.trabalho_id).last_error, 'reserva_expirada_sem_autorizacao');
  // depois do prazo de recuperação (24 h) sem arquivo: irrecuperável, sem recomendar recuperar imagem inexistente
  advance(25 * 60);
  const r = await mcp('reconciliar_trabalhos_fotograficos');
  assert.ok(r.tentativas_irrecuperaveis >= 1);
  assert.equal(attempt(stuck.tentativa_id).error_code, 'arquivo_irrecuperavel');
  const e = await mcp('entregar_fotografia', { ...ids(stuck), fonte: b64(await nextImg()), idempotency_key: key() });
  assert.equal(e.status, 'negado', 'fora do prazo, não aceita entrega sem nova autorização');
  pcfg.set({ concorrencia: 10 });
});

test('modo integrado: fornecedor HTTP síncrono, assíncrono com consulta, webhook autenticado e HTTP 500 → resultado desconhecido', async () => {
  for (const j of db.get().prepare(`SELECT id FROM photo_jobs WHERE state IN ('reserved', 'generation_authorized', 'generating', 'generated', 'approved')`).all()) prod.adminJob({ label: 'teste' }, j.id, 'pular');
  const save = (b) => fetch(`${base}/api/v1/producao-fotos/v2/fornecedores`, { method: 'POST', headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
  // pago sem autorização explícita não roda
  assert.equal((await save({ id: 'pago', nome: 'Pago', tipo: 'http_generico', modo: 'integrado', ativo: true, endpoint: `${F}/prov/sync`, permitir_rede_local: true, pago: true, custo_centavos: 10 })).status, 'ok');
  const np = await mcp('gerar_com_fornecedor', { fornecedor: 'pago', idempotency_key: key() });
  assert.equal(np.codigo_erro, 'fornecedor_pago_nao_autorizado');
  // tipo sem integração direta não pode ser "integrado"
  assert.equal((await save({ id: 'openai-x', tipo: 'openai', modo: 'integrado', ativo: true })).codigo_erro, 'sem_integracao_direta');
  // https obrigatório fora da rede local
  assert.equal((await save({ id: 'inseguro', tipo: 'http_generico', modo: 'integrado', endpoint: 'http://exemplo.com/x' })).codigo_erro, 'endpoint_nao_https');

  assert.equal((await save({ id: 'sync', tipo: 'http_generico', modo: 'integrado', ativo: true, endpoint: `${F}/prov/sync`, permitir_rede_local: true, credencial_env: 'PROV_TEST_KEY' })).fornecedor.credencial_configurada, true);
  const g = await mcp('gerar_com_fornecedor', { fornecedor: 'sync', idempotency_key: key() });
  assert.equal(g.status, 'ok', JSON.stringify(g));
  const c = await waitState(g.trabalho_id, ['awaiting_review']);
  assert.equal(provHits.auth.pop(), 'Bearer segredo-do-fornecedor', 'credencial vinda da variável de ambiente');
  assert.ok(!JSON.stringify(await mcp('diagnosticar_producao_universal')).includes('segredo-do-fornecedor'), 'diagnóstico sem credenciais');
  const rv = await mcp('registrar_avaliacao_imagem', { trabalho_id: g.trabalho_id, tentativa_id: g.tentativa_id, arquivo_sha256: c.arquivo.sha256, ...AV_OK, idempotency_key: key() });
  assert.equal(rv.estado, 'approved');
  await mcp('solicitar_publicacao_imagem', { trabalho_id: g.trabalho_id, tentativa_id: g.tentativa_id });
  await waitState(g.trabalho_id, ['published']);

  await save({ id: 'poll', tipo: 'http_generico', modo: 'integrado', ativo: true, endpoint: `${F}/prov/async`, endpoint_consulta: `${F}/prov/poll/{id}`, suporta_consulta: true, permitir_rede_local: true });
  const gp = await mcp('gerar_com_fornecedor', { fornecedor: 'poll', idempotency_key: key() });
  await waitState(gp.trabalho_id, ['awaiting_review'], 30000);
  assert.ok(provHits.polls >= 2, 'consultou até concluir');

  await save({ id: 'hook', tipo: 'http_generico', modo: 'integrado', ativo: true, endpoint: `${F}/prov/async`, suporta_callback: true, segredo_webhook_env: 'PROV_WEBHOOK_SECRET', permitir_rede_local: true });
  const gh = await mcp('gerar_com_fornecedor', { fornecedor: 'hook', idempotency_key: key() });
  await waitState(gh.trabalho_id, ['generating']);
  await sleep(400);
  const img = await photo(975);
  const raw = JSON.stringify({ id: `ext-${gh.tentativa_id}`, status: 'concluido', imagem_base64: img.toString('base64') });
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.PROV_WEBHOOK_SECRET).update(`${ts}.${raw}`).digest('hex');
  const hook = (s, t = ts) => fetch(`${base}/api/v1/producao-fotos/fornecedores/hook/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chef-timestamp': String(t), 'x-chef-assinatura': s }, body: raw });
  const badSig = await hook('00'.repeat(32));
  assert.equal(badSig.status, 401, await badSig.clone().text());
  assert.equal((await hook(sig, ts - 3600)).status, 401, 'carimbo antigo');
  const okh = await hook(sig);
  assert.equal(okh.status, 200, await okh.clone().text());
  assert.equal((await hook(sig)).status, 409, 'repetição bloqueada');
  const ch = await waitState(gh.trabalho_id, ['awaiting_review']);
  assert.equal(ch.arquivo.sha256, shaHex(img));

  await save({ id: 'quebrado', tipo: 'http_generico', modo: 'integrado', ativo: true, endpoint: `${F}/prov/500`, permitir_rede_local: true });
  const used = windowUsed();
  const gq = await mcp('gerar_com_fornecedor', { fornecedor: 'quebrado', idempotency_key: key() });
  const cq = await waitState(gq.trabalho_id, ['generation_unknown', 'failed']);
  assert.equal(cq.estado, 'generation_unknown');
  assert.equal(windowUsed(), used + 1, 'resultado incerto não devolve saldo');
});

test('modo manual, diagnóstico por componente e configuração validada', async () => {
  const code = db.get().prepare("SELECT code FROM recipes WHERE (cover IS NULL OR cover = '') AND code NOT IN (SELECT recipe_code FROM photo_jobs WHERE state NOT IN ('completed', 'failed', 'skipped')) LIMIT 1").get().code;
  const used = windowUsed();
  const res = await fetch(`${base}/api/v1/producao-fotos/v2/manual`, { method: 'POST', headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ codigo_receita: code, fonte: b64(await nextImg()), avaliacao: AV_OK }) }).then((r) => r.json());
  assert.equal(res.status, 'ok', JSON.stringify(res));
  await waitState(res.trabalho_id, ['published']);
  assert.equal(windowUsed(), used, 'foto anexada pelo administrador não é geração');
  const dg = await mcp('diagnosticar_producao_universal');
  for (const k of ['gateway_mcp', 'registro_fornecedores', 'fila_persistente', 'recebimento_universal', 'armazenamento_temporario', 'validacao_qualidade', 'worker', 'publicacao_transacional', 'recuperacao', 'monitoramento', 'limites']) assert.ok(dg.componentes[k], k);
  assert.equal(dg.componentes.worker.neste_processo, true);
  const bad = await fetch(`${base}/api/v1/producao-fotos/v2/configuracao`, { method: 'PUT', headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ limite_global: -1 }) });
  assert.equal(bad.status, 400);
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM recipes WHERE status = 'published'").get().n, 40, 'nenhuma receita real foi excluída ou alterada indevidamente');
});
