'use strict';
/**
 * Motor universal de produção fotográfica 2.0 — testes de resistência (servidor HTTP real + MCP JSON-RPC real).
 * O "agente" é um cliente MCP GENÉRICO: só JSON-RPC e JSON Schema, sem openai/fileParams (fonte base64/url, fragmentos, arquivo_id).
 * Fornecedores integrados são servidores HTTP locais falsos (nenhuma API externa ou paga é chamada).
 * O worker é acionado explicitamente (kick) para ser determinístico; um cenário usa o laço automático (start).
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
process.env.PHOTO_WORKER_TICK_MS = '50';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const prod = require('../src/photoprod');
const W = require('../src/photoworker');
const migrations = require('../src/migrations');
const { createApp } = require('../src/app');

let server; let fake; let base; let F; let adminKey; let admin2Key; let adminId; let id = 0; let offset = 0; let seed = 500;
const files = {}; // servidor falso: /files/<nome>
const fakeRoutes = {}; // servidor falso: rotas de fornecedores

const photo = (s, w = 1536, h = 1024) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="hsl(${(s * 47) % 360},60%,${30 + (s % 5) * 8}%)"/><circle cx="${(s * 97) % w}" cy="${(s * 61) % h}" r="${200 + (s % 7) * 40}" fill="hsl(${(s * 113) % 360},70%,60%)"/><rect x="${(s * 31) % (w / 2)}" y="${(s * 17) % (h / 2)}" width="${300 + (s % 4) * 90}" height="${180 + (s % 3) * 70}" fill="hsl(${(s * 71) % 360},50%,${20 + (s % 6) * 10}%)" transform="rotate(${s * 13} ${w / 2} ${h / 2})"/></svg>`)).png().toBuffer();
const img = async (w, h) => photo(++seed, w, h);
const b64 = (buf) => ({ tipo: 'base64', mime_type: 'image/png', dados: buf.toString('base64') });
const shaOf = (b) => crypto.createHash('sha256').update(b).digest('hex');
const key = () => `k-${crypto.randomBytes(6).toString('hex')}`;
const advance = (h) => { offset += h * 3600e3; };
const webps = () => fs.readdirSync(process.env.UPLOADS_DIR).filter((f) => f.endsWith('.webp')).length;
const job = (jid) => db.get().prepare('SELECT * FROM photo_jobs WHERE id = ?').get(jid);
const attempt = (aid) => db.get().prepare('SELECT * FROM photo_generation_attempts WHERE id = ?').get(aid);
const recipeOf = (code) => db.get().prepare('SELECT * FROM recipes WHERE code = ?').get(code);
const opOf = (oid) => db.get().prepare('SELECT * FROM photo_operations WHERE id = ?').get(oid);
const counted = () => db.get().prepare('SELECT COUNT(*) n FROM photo_generation_attempts WHERE counts_limit = 1 AND authorized_at > ?').get(new Date(Date.now() + offset - 6 * 3600e3).toISOString().replace('T', ' ').slice(0, 19)).n;
const AVAL = { notas: { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 }, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Prato correto e fiel à receita, foto realista, sem texto nem artefatos.' };
const setLimits = (o) => db.get().prepare("INSERT INTO photo_limits (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data").run(JSON.stringify(o));

async function rpc(method, params, k = adminKey) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  return res.json();
}
async function mcp(name, args = {}, k = adminKey) {
  const body = await rpc('tools/call', { name, arguments: args }, k);
  if (body.error) return { status: 'negado', erro: body.error.message };
  const r = body.result;
  return r.structuredContent || { status: r.isError ? 'negado' : 'ok', erro: r.content[0].text };
}
const tarefa = () => mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key() });
const cred = (t) => ({ trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, credencial: t.credencial });
const autorizar = (t) => mcp('autorizar_geracao_fotografica', cred(t));
const pronta = async () => { const t = await tarefa(); assert.equal(t.status, 'ok', JSON.stringify(t)); const a = await autorizar(t); assert.equal(a.status, 'ok', JSON.stringify(a)); return t; };
const entregar = (t, extra = {}) => mcp('entregar_fotografia', { ...cred(t), ...extra });
/** Cada cenário começa sem nada em andamento e com a janela de 6 h vazia. */
async function fresh() {
  setLimits({});
  for (let i = 0; i < 4; i++) { advance(13); await mcp('reconciliar_trabalhos_fotograficos'); }
  await W.kick();
}

test.before(async () => {
  fake = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    req.body = Buffer.concat(chunks);
    if (u.pathname.startsWith('/files/')) {
      const name = u.pathname.slice(7);
      if (name === 'expirada') { res.writeHead(403); return res.end(); }
      if (name === 'erro500') { res.writeHead(500); return res.end(); }
      if (files[name]) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(files[name]); }
      res.writeHead(404); return res.end();
    }
    const h = fakeRoutes[`${req.method} ${u.pathname}`];
    if (h) return h(req, res, u);
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  db.open(path.join(tmp, 'chef-test.db'));
  prod._test.now = () => Date.now() + offset;
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminId = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  adminKey = auth.createApiKey(adminId, 'agente-generico').key;
  const admin2 = auth.createUser({ email: 'revisor@exemplo.com', name: 'Revisor', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' });
  admin2Key = auth.createApiKey(admin2, 'revisor').key;
  const list = ['Bolo de fubá com goiabada', 'Pudim de tapioca', 'Feijão tropeiro', 'Lasanha de berinjela', 'Brigadeiro de colher', 'Coxinha de jaca', 'Quindim de abóbora', 'Moqueca de banana-da-terra',
    'Escondidinho de abóbora', 'Pão de batata', 'Torta de maçã', 'Arroz carreteiro', 'Curau de milho', 'Strogonoff de palmito', 'Baião de três', 'Caruru', 'Cuscuz nordestino', 'Sopa de ervilha', 'Beiju', 'Bobó de frango',
    'Galinhada mineira', 'Pé de moleque', 'Cocada de forno', 'Rocambole de chocolate', 'Empadinha de palmito', 'Sonho de padaria', 'Caldo de mocotó', 'Mandioca frita', 'Salada de grão-de-bico', 'Mousse de limão',
    'Picanha na brasa', 'Risoto de cogumelos', 'Panqueca de carne', 'Torta de frango', 'Pastel de feira', 'Quibe assado', 'Esfiha aberta', 'Bolo de cenoura', 'Bolo de banana', 'Pavê de pêssego',
    'Arroz de pato', 'Peixe assado', 'Camarão na moranga', 'Farofa de bacon', 'Couve refogada', 'Abobrinha recheada', 'Berinjela à parmegiana', 'Frango xadrez', 'Yakissoba', 'Sushi caseiro'];
  list.forEach((t, i) => {
    const r = recipes.create({ title: t, ingredients: `${t.split(' ')[0].toLowerCase()} fresco\nsal\nazeite`, steps: `Prepare ${t.toLowerCase()} com cuidado.\nSirva em seguida.`, status: 'published' }, adminId);
    db.get().prepare('UPDATE recipes SET views = ? WHERE id = ?').run(9000 - i * 100, r.id);
  });
});
test.after(() => { W.stop(); server.closeAllConnections?.(); server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

// ---------------------------------------------------------------- descoberta
test('descoberta MCP real: ferramentas universais presentes, só JSON Schema padrão; só entregar_fotografia aceita o arquivo nativo (opcional)', async () => {
  const list = await rpc('tools/list', {});
  const by = Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
  for (const n of ['descobrir_capacidades_fotograficas', 'obter_proxima_tarefa_fotografica', 'autorizar_geracao_fotografica', 'receber_imagem_universal', 'registrar_avaliacao_imagem', 'solicitar_publicacao_imagem', 'entregar_fotografia', 'consultar_trabalho_fotografico', 'listar_trabalhos_pendentes', 'reconciliar_trabalhos_fotograficos', 'diagnosticar_producao_universal',
    'iniciar_transferencia_imagem', 'enviar_fragmento_imagem', 'consultar_transferencia_imagem', 'finalizar_transferencia_imagem', 'cancelar_transferencia_imagem',
    'solicitar_proxima_fotografia', 'concluir_fotografia', 'registrar_resultado_geracao', 'publicar_fotografia_validada']) assert.ok(by[n], `falta ${n}`);
  assert.deepEqual(by.entregar_fotografia._meta, { 'openai/fileParams': ['arquivo'] });
  assert.ok(!by.entregar_fotografia.inputSchema.required.includes('arquivo'));
  for (const n of ['obter_proxima_tarefa_fotografica', 'autorizar_geracao_fotografica', 'registrar_avaliacao_imagem', 'solicitar_publicacao_imagem', 'consultar_trabalho_fotografico']) {
    assert.equal(by[n]._meta?.['openai/fileParams'], undefined);
    assert.equal(by[n].inputSchema.type, 'object');
  }
  const cap = await (await fetch(`${base}/api/v1/producao-fotos/capacidades`)).json();
  assert.equal(cap.versoes.motor, '2.0');
  assert.ok(cap.modalidades_transferencia.length >= 6);
  assert.ok(cap.estados.generation_unknown && cap.estados.manual_review);
  assert.deepEqual(cap.fornecedores.map((p) => p.id).sort(), ['manual', 'mcp_externo'], 'só os fornecedores sem custo e sem integração vêm ligados');
});

test('tarefa: reserva NÃO consome limite; prompt explícito; autorizar conta uma vez só (repetir é idempotente)', async () => {
  await fresh();
  const n0 = counted();
  const t = await tarefa();
  assert.equal(t.status, 'ok');
  assert.equal(t.autorizada, false);
  assert.ok(t.credencial && !t.token_autorizacao);
  assert.match(t.prompt_geracao, new RegExp(t.titulo));
  assert.match(t.prompt_geracao, /3:2/);
  assert.match(t.prompt_negativo, /texto/);
  assert.ok(t.ingredientes.length && t.modo_de_preparo.length && t.hash_conteudo && t.prazo_validade && t.chave_idempotencia);
  assert.equal(counted(), n0, 'reservar não conta');
  const early = await entregar(t, { fonte: b64(await img()) });
  assert.equal(early.codigo_erro, 'nao_autorizada');
  const [a1, a2] = await Promise.all([autorizar(t), autorizar(t)]);
  assert.equal(a1.status, 'ok'); assert.equal(a2.status, 'ok');
  assert.equal([a1, a2].filter((x) => x.idempotente).length, 1);
  assert.equal(counted(), n0 + 1, 'duas chamadas simultâneas de autorização contam UMA vez');
  const bad = await mcp('autorizar_geracao_fotografica', { ...cred(t), credencial: 'x'.repeat(40) });
  assert.equal(bad.codigo_erro, 'token_invalido');
});

// ---------------------------------------------------------------- cenários 1–20
test('1. ChatGPT encerra a conversa depois de gerar: outro agente entrega a MESMA imagem depois da reserva expirar, sem nova autorização', async () => {
  await fresh();
  const t = await pronta();
  const n = counted();
  advance(1); // conversa encerrada, reserva de 45 min venceu
  await mcp('reconciliar_trabalhos_fotograficos');
  const c = await mcp('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id });
  assert.equal(c.estado_universal, 'generation_unknown');
  assert.match(c.proxima_acao, /entregar_fotografia/);
  const p = await mcp('listar_trabalhos_pendentes', { categoria: 'aguardando_arquivo' });
  assert.ok(p.itens.some((x) => x.trabalho_id === t.trabalho_id));
  const buf = await img();
  const r = await entregar(t, { fonte: b64(buf), avaliacao: AVAL, cliente: { cliente: 'outro-agente' } });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.ok(r.operacao_id);
  assert.equal(counted(), n, 'retomada não consome autorização');
  await W.kick();
  const done = await mcp('consultar_trabalho_fotografico', { operacao_id: r.operacao_id });
  assert.equal(done.estado_universal, 'published');
  assert.equal(recipeOf(t.codigo_receita).cover, done.publicacao.capa);
  assert.equal(done.arquivo.sha256, shaOf(buf));
});

test('2. cliente desconecta logo após entregar: o worker automático publica sozinho', async () => {
  await fresh();
  const t = await pronta();
  const before = webps();
  const r = await entregar(t, { fonte: b64(await img()), avaliacao: AVAL });
  assert.equal(r.status, 'ok');
  assert.ok(['processing', 'publishing'].includes(r.estado_universal), r.estado_universal);
  assert.equal(recipeOf(t.codigo_receita).cover || '', '', 'resposta imediata, antes de publicar');
  // nenhuma outra chamada do agente: só o laço do servidor
  W.start();
  const until = Date.now() + 10000;
  while (Date.now() < until && opOf(r.operacao_id).state !== 'done') await new Promise((ok) => setTimeout(ok, 50));
  W.stop();
  assert.equal(opOf(r.operacao_id).state, 'done');
  assert.equal(job(t.trabalho_id).state, 'completed');
  assert.equal(webps(), before + 1);
  const meta = await sharp(path.join(process.env.UPLOADS_DIR, recipeOf(t.codigo_receita).cover.replace('/uploads/', ''))).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height, !!meta.exif], ['webp', 1536, 1024, false]);
});

test('3 e 13. servidor reinicia durante transferência fragmentada (fora de ordem): retoma sem reenviar o que chegou', async () => {
  await fresh();
  const t = await pronta();
  const buf = await img();
  const size = 64 * 1024;
  const parts = [];
  for (let i = 0; i * size < buf.length; i++) parts.push(buf.subarray(i * size, (i + 1) * size));
  const s = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: buf.length, sha256: shaOf(buf), tamanho_fragmento: size, trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, idempotency_key: key() });
  assert.equal(s.status, 'ok', JSON.stringify(s));
  const order = parts.map((_, i) => i).reverse(); // fora de ordem
  const half = order.slice(0, Math.ceil(order.length / 2));
  for (const i of half) assert.equal((await mcp('enviar_fragmento_imagem', { transferencia_id: s.transferencia_id, indice: i, dados: parts[i].toString('base64'), sha256_fragmento: shaOf(parts[i]) })).status, 'ok');
  // "reinício": o estado está no banco e no disco; recuperação na partida
  prod.startup(); require('../src/imgxfer').sweep({ force: true });
  const c = await mcp('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id });
  assert.equal(c.estado_universal, 'receiving');
  const st = await mcp('consultar_transferencia_imagem', { transferencia_id: s.transferencia_id });
  assert.deepEqual(st.fragmentos_pendentes.sort((a, b) => a - b), order.slice(half.length).sort((a, b) => a - b));
  for (const i of st.fragmentos_pendentes) await mcp('enviar_fragmento_imagem', { transferencia_id: s.transferencia_id, indice: i, dados: parts[i].toString('base64'), sha256_fragmento: shaOf(parts[i]) });
  const f = await mcp('finalizar_transferencia_imagem', { transferencia_id: s.transferencia_id });
  assert.equal(f.sha256, shaOf(buf));
  const r = await entregar(t, { arquivo_id: f.arquivo_id, avaliacao: AVAL });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  await W.kick();
  assert.equal(job(t.trabalho_id).state, 'completed');
});

test('4. servidor reinicia durante o processamento: lease do processo anterior é liberado na partida e a publicação acontece uma vez', async () => {
  await fresh();
  const t = await pronta();
  const r = await entregar(t, { fonte: b64(await img()), avaliacao: AVAL });
  // simula o processo anterior (mesmo host) que morreu segurando a operação
  db.get().prepare("UPDATE photo_operations SET state = 'running', lease_owner = ?, lease_until = ?, tries = 1 WHERE id = ?").run(`${os.hostname()}:99999:morto`, prod._internal.sql(3600e3), r.operacao_id);
  await W.kick();
  assert.equal(opOf(r.operacao_id).lease_owner, `${os.hostname()}:99999:morto`, 'lease válido de outro processo: ninguém toca');
  assert.equal(job(t.trabalho_id).state, 'approved');
  const before = webps();
  W.start(); W.stop(); // partida: libera leases deste host
  await W.kick();
  assert.equal(opOf(r.operacao_id).state, 'done');
  assert.equal(job(t.trabalho_id).state, 'completed');
  assert.equal(webps(), before + 1);
});

test('5 e 19. servidor reinicia DURANTE a publicação (arquivo preparado, banco não gravado) e publicação parcialmente concluída: reconciliação sem duplicar', async () => {
  await fresh();
  // 5: queda depois de preparar o WebP e antes de gravar
  const t = await pronta();
  const r = await entregar(t, { fonte: b64(await img()), avaliacao: AVAL, publicar: false });
  assert.equal(r.estado_universal, 'approved');
  const E = require('../src/photoengine');
  prod._test.faults.durante_upload = true;
  await E.publishStored(t.tentativa_id, 'worker').catch(() => {});
  delete prod._test.faults.durante_upload;
  assert.equal(job(t.trabalho_id).state, 'uploading');
  const before = webps();
  prod.startup(); // reinício: conclui a partir do arquivo preparado
  assert.equal(job(t.trabalho_id).state, 'completed');
  assert.equal(webps(), before + 1);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM media_files WHERE recipe_id = ?').get(recipeOf(t.codigo_receita).id).n, 1);
  // 19: a capa chegou a ser gravada, mas a tentativa não foi marcada (queda no meio)
  const t2 = await pronta();
  await entregar(t2, { fonte: b64(await img()), avaliacao: AVAL, publicar: false });
  prod._test.faults.durante_upload = true;
  await E.publishStored(t2.tentativa_id, 'worker').catch(() => {});
  delete prod._test.faults.durante_upload;
  const planned = attempt(t2.tentativa_id).planned_url;
  db.get().prepare('UPDATE recipes SET cover = ? WHERE code = ?').run(planned, t2.codigo_receita);
  advance(1); // a reserva da publicação interrompida vence; a reconciliação assume
  const rec = await mcp('reconciliar_trabalhos_fotograficos');
  assert.equal(rec.status, 'ok');
  assert.equal(job(t2.trabalho_id).state, 'completed');
  assert.equal(attempt(t2.tentativa_id).state, 'published');
  assert.equal(recipeOf(t2.codigo_receita).cover, planned);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM media_files WHERE recipe_id = ?').get(recipeOf(t2.codigo_receita).id).n, 0, 'reconciliada sem gravar a publicação de novo');
});

test('6. o mesmo arquivo enviado duas vezes: uma publicação, nenhuma autorização a mais', async () => {
  await fresh();
  const t = await pronta();
  const n = counted();
  const buf = await img();
  const a = await entregar(t, { fonte: b64(buf), avaliacao: AVAL });
  const b = await entregar(t, { fonte: b64(buf), avaliacao: AVAL });
  assert.equal(a.status, 'ok'); assert.equal(b.status, 'ok', JSON.stringify(b));
  assert.equal(a.operacao_id, b.operacao_id);
  const before = webps();
  await W.kick();
  const c = await entregar(t, { fonte: b64(buf), avaliacao: AVAL });
  assert.equal(c.estado_universal, 'published');
  assert.equal(webps(), before + 1);
  assert.equal(counted(), n);
  const other = await pronta();
  await entregar(other, { fonte: b64(await img()) });
  const diff = await entregar(other, { fonte: b64(await img()) });
  assert.equal(diff.codigo_erro, 'arquivo_divergente', 'uma geração por autorização: outro arquivo na mesma tentativa é recusado');
});

test('7. mesma chave de idempotência reutilizada: mesma reserva; chave de transferência com outro arquivo é recusada', async () => {
  await fresh();
  const k = key();
  const a = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: k });
  const b = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: k });
  assert.equal(a.trabalho_id, b.trabalho_id);
  assert.equal(a.tentativa_id, b.tentativa_id);
  const x1 = await img(); const x2 = await img();
  const k2 = key();
  assert.equal((await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: x1.length, sha256: shaOf(x1), idempotency_key: k2 })).status, 'ok');
  const again = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: x2.length, sha256: shaOf(x2), idempotency_key: k2 });
  assert.equal(again.codigo_erro, 'chave_reutilizada');
});

test('8. dois agentes selecionam ao mesmo tempo: receitas diferentes (concorrência 2) ou uma recusa (concorrência 1)', async () => {
  await fresh();
  setLimits({ concorrencia: 2 });
  const [a, b] = await Promise.all([tarefa(), tarefa()]);
  assert.equal(a.status, 'ok'); assert.equal(b.status, 'ok');
  assert.notEqual(a.codigo_receita, b.codigo_receita);
  const c = await tarefa();
  assert.equal(c.codigo_erro, 'execucao_ativa');
  await fresh();
  const [x, y] = await Promise.all([tarefa(), tarefa()]);
  assert.equal([x, y].filter((r) => r.status === 'ok').length, 1);
  assert.equal([x, y].find((r) => r.status !== 'ok').codigo_erro, 'execucao_ativa');
});

test('9, 10 e 11. arquivo inexistente, URL expirada e HTTP 500: erro claro e nada muda (a tentativa continua aguardando o arquivo)', async () => {
  await fresh();
  const t = await pronta();
  const a = await entregar(t, { arquivo_id: `img_${'0'.repeat(20)}`, avaliacao: AVAL });
  assert.equal(a.codigo_erro, 'arquivo_inexistente');
  const b = await entregar(t, { fonte: { tipo: 'url', url: `${F}/files/expirada` }, avaliacao: AVAL });
  assert.equal(b.codigo_erro, 'url_expirada');
  const c = await entregar(t, { fonte: { tipo: 'url', url: `${F}/files/erro500` }, avaliacao: AVAL });
  assert.equal(c.codigo_erro, 'download_falhou');
  assert.match(c.erro, /não gere outra/);
  assert.equal((await mcp('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id })).estado_universal, 'authorized');
  files.boa = await img();
  const ok = await entregar(t, { fonte: { tipo: 'url', url: `${F}/files/boa` }, avaliacao: AVAL });
  assert.equal(ok.status, 'ok', JSON.stringify(ok));
});

test('11b e 12. fornecedor integrado: HTTP 500 = resultado desconhecido (sem devolver saldo); tempo esgotado = desconhecido; não bloqueia o catálogo', async () => {
  await fresh();
  setLimits({ concorrencia: 1 });
  fakeRoutes['POST /v500'] = (req, res) => { res.writeHead(500); res.end('{}'); };
  fakeRoutes['POST /lento'] = () => { /* nunca responde */ };
  for (const [idp, ep] of [['api500', '/v500'], ['apilenta', '/lento']]) {
    const s = await (await fetch(`${base}/api/v1/producao-fotos/fornecedores/${idp}`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ tipo: 'openai_compativel', nome: idp, endpoint: `${F}${ep}`, ativo: true, timeout_s: 1 }) })).json();
    assert.equal(s.ativo, true, JSON.stringify(s));
  }
  for (const idp of ['api500', 'apilenta']) {
    const n = counted();
    const g = await (await fetch(`${base}/api/v1/producao-fotos/integrado`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ fornecedor: idp, idempotency_key: key() }) })).json();
    assert.ok(g.operacao_id, JSON.stringify(g));
    assert.equal(counted(), n + 1);
    await W.kick();
    const at = attempt(g.tentativa_id);
    assert.equal(at.state, 'unknown', `${idp}: ${at.error_code}`);
    assert.equal(counted(), n + 1, 'nenhum saldo devolvido');
    assert.equal(job(g.trabalho_id).state, 'retry_wait');
    const c = await mcp('consultar_trabalho_fotografico', { trabalho_id: g.trabalho_id });
    assert.equal(c.estado_universal, 'generation_unknown');
    // o trabalho desconhecido não bloqueia: outra receita pode ser reservada com concorrência 1
    const other = await tarefa();
    assert.equal(other.status, 'ok', JSON.stringify(other));
    assert.notEqual(other.codigo_receita, g.codigo_receita);
    await fresh(); setLimits({ concorrencia: 1 });
  }
  // a tentativa desconhecida sem arquivo expira depois do período de retomada (nunca aparece como imagem disponível)
  const exp = db.get().prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE provider_id IN ('api500', 'apilenta') AND state = 'expired'").get().n;
  assert.equal(exp, 2);
});

test('14. limite atingido: reserva continua possível, autorização é negada com a próxima disponibilidade; anexo manual não conta', async () => {
  await fresh();
  for (let i = 0; i < 5; i++) {
    const t = await pronta();
    await mcp('entregar_fotografia', { ...cred(t), fonte: b64(await img()), avaliacao: { ...AVAL, nota_total: 73, notas: { fidelidade: 20, realismo: 20, texturas: 10, aparencia_apetitosa: 8, iluminacao: 8, composicao: 4, ausencia_artefatos: 3 } } });
  }
  assert.equal(counted(), 5);
  const t = await tarefa();
  assert.equal(t.status, 'ok', 'reservar não depende de saldo');
  const a = await autorizar(t);
  assert.equal(a.codigo_erro, 'limite_janela');
  assert.ok(a.proxima_autorizacao_disponivel);
  const old = await mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
  assert.ok(['limite_janela', 'execucao_ativa'].includes(old.codigo_erro), 'o fluxo antigo respeita o mesmo limite');
  // modo manual (painel): não é geração, não conta
  const code = db.get().prepare("SELECT code FROM recipes WHERE status = 'published' AND (cover IS NULL OR cover = '') AND id NOT IN (SELECT recipe_id FROM photo_jobs WHERE state NOT IN ('completed', 'skipped', 'failed')) ORDER BY id DESC LIMIT 1").get().code;
  const m = await (await fetch(`${base}/api/v1/producao-fotos/anexar`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ codigo_receita: code, fonte: b64(await img()) }) })).json();
  assert.equal(m.estado_universal, 'awaiting_review', JSON.stringify(m));
  assert.equal(counted(), 5);
  const rv = await mcp('registrar_avaliacao_imagem', { tentativa_id: m.tentativa_id, sha256_arquivo: m.sha256, ...AVAL, solicitar_publicacao: true });
  assert.ok(rv.operacao_id, JSON.stringify(rv));
  await W.kick();
  assert.ok(recipeOf(code).cover);
});

test('15. imagem incompatível com a receita: reprovada, nunca publicada, sem operação de publicação', async () => {
  await fresh();
  const t = await pronta();
  const r = await entregar(t, { fonte: b64(await img()), avaliacao: { ...AVAL, notas: { ...AVAL.notas, fidelidade: 5 }, nota_total: 73, fidelidade_confirmada: false, rejeicoes_obrigatorias: { prato_incorreto: true } } });
  assert.ok(['retry_wait', 'manual_review'].includes(r.estado), r.estado); // revisão manual se a receita já tinha reprovações seguidas
  assert.equal(r.operacao_id, null);
  const ap = await entregar(t, { fonte: b64(await img()), avaliacao: AVAL });
  assert.ok(['arquivo_divergente', 'imagem_rejeitada', 'nao_retomavel'].includes(ap.codigo_erro), JSON.stringify(ap));
  await W.kick();
  assert.equal(recipeOf(t.codigo_receita).cover || '', '');
  const lie = await mcp('registrar_avaliacao_imagem', { tentativa_id: t.tentativa_id, sha256_arquivo: attempt(t.tentativa_id).file_sha256, ...AVAL, rejeicoes_obrigatorias: { colagem: true }, resultado: 'aprovada' });
  assert.equal(lie.codigo_erro, 'aprovacao_invalida');
});

test('16. falha do avaliador: sem avaliação a imagem fica guardada (nada inventado); avaliação de outro arquivo/incoerente é recusada; outro avaliador conclui', async () => {
  await fresh();
  const t = await pronta();
  const buf = await img();
  const r = await entregar(t, { fonte: b64(buf) });
  assert.equal(r.estado_universal, 'awaiting_review');
  assert.match(r.proximo_passo, /registrar_avaliacao_imagem/);
  await W.kick();
  advance(1); await mcp('reconciliar_trabalhos_fotograficos');
  assert.equal((await mcp('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id })).estado_universal, 'awaiting_review', 'imagem recebida não expira com a reserva');
  assert.equal(recipeOf(t.codigo_receita).cover || '', '');
  const wrong = await mcp('registrar_avaliacao_imagem', { tentativa_id: t.tentativa_id, sha256_arquivo: 'a'.repeat(64), ...AVAL });
  assert.equal(wrong.codigo_erro, 'hash_divergente');
  const incoh = await mcp('registrar_avaliacao_imagem', { tentativa_id: t.tentativa_id, sha256_arquivo: shaOf(buf), ...AVAL, nota_total: 100 });
  assert.equal(incoh.codigo_erro, 'nota_total_incoerente');
  const ok = await mcp('registrar_avaliacao_imagem', { tentativa_id: t.tentativa_id, sha256_arquivo: shaOf(buf), ...AVAL }, admin2Key);
  assert.equal(ok.estado, 'approved', JSON.stringify(ok));
  assert.equal(ok.avaliador, 'revisor@exemplo.com');
  const pub = await mcp('solicitar_publicacao_imagem', { tentativa_id: t.tentativa_id }, admin2Key);
  assert.ok(pub.operacao_id);
  await W.kick();
  assert.equal(job(t.trabalho_id).state, 'completed');
  assert.equal(db.get().prepare('SELECT file_sha256 FROM photo_quality_reviews WHERE attempt_id = ?').get(t.tentativa_id).file_sha256, shaOf(buf));
  // sem avaliador por muito tempo: revisão manual, imagem preservada
  const t2 = await pronta();
  await entregar(t2, { fonte: b64(await img()) });
  advance(73); await mcp('reconciliar_trabalhos_fotograficos');
  assert.equal(job(t2.trabalho_id).state, 'manual_review');
  assert.ok(prod.originalFile(t2.tentativa_id));
});

test('17. receita alterada durante o trabalho: nada é publicado', async () => {
  await fresh();
  const t = await pronta();
  const r = await entregar(t, { fonte: b64(await img()), avaliacao: AVAL });
  const rec = recipeOf(t.codigo_receita);
  recipes.update(rec.id, { ...recipes.getById(rec.id), ingredients: 'outro ingrediente\nmais um', steps: 'Outro preparo.' });
  await W.kick();
  assert.equal(opOf(r.operacao_id).state, 'failed');
  assert.equal(opOf(r.operacao_id).error_code, 'receita_alterada');
  assert.equal(recipeOf(t.codigo_receita).cover || '', '');
  assert.equal(job(t.trabalho_id).state, 'retry_wait');
});

test('18. receita recebe capa antes da conclusão: capa existente preservada', async () => {
  await fresh();
  const t = await pronta();
  const r = await entregar(t, { fonte: b64(await img()), avaliacao: AVAL });
  db.get().prepare("UPDATE recipes SET cover = '/uploads/capa-manual.webp' WHERE code = ?").run(t.codigo_receita);
  await W.kick();
  assert.equal(opOf(r.operacao_id).error_code, 'capa_existente');
  assert.equal(recipeOf(t.codigo_receita).cover, '/uploads/capa-manual.webp');
  assert.equal(job(t.trabalho_id).state, 'skipped');
});

test('20. trabalho bloqueado não impede outras receitas; publicação que falha vai para revisão e pode ser reenviada', async () => {
  await fresh();
  const t = await pronta();
  const r = await entregar(t, { fonte: b64(await img()), avaliacao: AVAL });
  prod._test.faults.marca_dagua = true;
  for (let i = 0; i < 6; i++) { await W.kick(); db.get().prepare("UPDATE photo_operations SET next_run_at = datetime('now', '-1 minute') WHERE id = ?").run(r.operacao_id); }
  delete prod._test.faults.marca_dagua;
  assert.equal(opOf(r.operacao_id).state, 'failed');
  assert.equal(job(t.trabalho_id).state, 'manual_review');
  await mcp('retomar_producao_fotografica'); // falhas técnicas seguidas abriram o circuito
  const other = await pronta();
  assert.notEqual(other.codigo_receita, t.codigo_receita);
  const re = await (await fetch(`${base}/api/v1/producao-fotos/operacoes/${r.operacao_id}/reenviar`, { method: 'POST', headers: { authorization: `Bearer ${adminKey}` } })).json();
  assert.equal(re.operacao_id, r.operacao_id, JSON.stringify(re));
  await W.kick();
  assert.equal(job(t.trabalho_id).state, 'completed');
});

// ---------------------------------------------------------------- fornecedores integrados
test('fornecedor compatível com OpenAI (falso, local): gera, imagem 16:9 é recortada para 3:2 sem deformar e aguarda avaliação', async () => {
  await fresh();
  const wide = await img(1792, 1008);
  let auth = null;
  fakeRoutes['POST /v1/images/generations'] = (req, res) => { auth = req.headers.authorization; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ b64_json: wide.toString('base64') }] })); };
  await (await fetch(`${base}/api/v1/producao-fotos/fornecedores/localai`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ tipo: 'openai_compativel', nome: 'LocalAI', endpoint: `${F}/v1/images/generations`, ativo: true, chave_api: 'segredo-local-123', limite: 1, janela_horas: 6 }) })).json();
  const list = await (await fetch(`${base}/api/v1/producao-fotos/fornecedores`, { headers: { authorization: `Bearer ${adminKey}` } })).json();
  const pv = list.items.find((p) => p.id === 'localai');
  assert.equal(pv.segredo_configurado, true);
  assert.ok(!JSON.stringify(list).includes('segredo-local-123'), 'segredo nunca é devolvido');
  assert.equal(fs.statSync(path.join(process.env.DATA_DIR, 'photo-provider-secrets.json')).mode & 0o777, 0o600);
  const g = await (await fetch(`${base}/api/v1/producao-fotos/integrado`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ fornecedor: 'localai', idempotency_key: key() }) })).json();
  await W.kick();
  assert.equal(auth, 'Bearer segredo-local-123');
  const c = await mcp('consultar_trabalho_fotografico', { trabalho_id: g.trabalho_id });
  assert.equal(c.estado_universal, 'awaiting_review', JSON.stringify(c));
  const f = await prod._internal.loadOriginal(attempt(g.tentativa_id));
  assert.equal(Math.round((f.width / f.height) * 100) / 100, 1.5);
  // limite próprio do fornecedor (1 em 6 h)
  const again = await (await fetch(`${base}/api/v1/producao-fotos/integrado`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ fornecedor: 'localai', idempotency_key: key() }) })).json();
  assert.equal(again.codigo_erro, 'limite_fornecedor', JSON.stringify(again));
  const logs = db.get().prepare('SELECT detail FROM photo_audit_logs').all().map((x) => x.detail).join(' ');
  assert.ok(!logs.includes('segredo-local-123'));
});

test('ComfyUI (falso, local): pedido assíncrono acompanhado por consulta até a imagem chegar', async () => {
  await fresh();
  const out = await img();
  let polls = 0;
  fakeRoutes['POST /prompt'] = (req, res) => { const b = JSON.parse(req.body.toString()); assert.match(JSON.stringify(b.prompt), /Fotografia realista/); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ prompt_id: 'abc123' })); };
  fakeRoutes['GET /history/abc123'] = (req, res) => { polls++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(polls < 2 ? {} : { abc123: { status: { completed: true }, outputs: { 9: { images: [{ filename: 'x.png', subfolder: '', type: 'output' }] } } } })); };
  fakeRoutes['GET /view'] = (req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(out); };
  await (await fetch(`${base}/api/v1/producao-fotos/fornecedores/comfyui`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ endpoint: F, ativo: true, intervalo_consulta_s: 1, parametros: { workflow: { 6: { inputs: { text: '{{prompt}}' } }, 7: { inputs: { text: '{{negativo}}' } }, 3: { inputs: { seed: '{{semente}}' } } } } }) })).json();
  const g = await (await fetch(`${base}/api/v1/producao-fotos/integrado`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ fornecedor: 'comfyui', idempotency_key: key() }) })).json();
  assert.ok(g.operacao_id, JSON.stringify(g));
  for (let i = 0; i < 5 && attempt(g.tentativa_id).state !== 'generated'; i++) {
    await W.kick();
    db.get().prepare("UPDATE photo_operations SET next_run_at = datetime('now', '-1 day') WHERE kind = 'consultar' AND state IN ('queued', 'retry_wait')").run();
  }
  assert.equal(attempt(g.tentativa_id).state, 'generated');
  assert.equal(attempt(g.tentativa_id).external_ref, 'abc123');
  assert.ok(polls >= 2);
  assert.equal(attempt(g.tentativa_id).file_sha256, shaOf(out));
});

test('HTTP personalizado com webhook: assinatura HMAC obrigatória, replay recusado, imagem vinculada', async () => {
  await fresh();
  const out = await img();
  fakeRoutes['POST /gerar'] = (req, res) => { const b = JSON.parse(req.body.toString()); assert.ok(b.callback_url === undefined || /webhook\/meuservico$/.test(b.callback_url)); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'job-77' })); };
  const secret = 'whsec-teste-123456';
  await (await fetch(`${base}/api/v1/producao-fotos/fornecedores/meuservico`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ tipo: 'http_generico', endpoint: `${F}/gerar`, ativo: true, callback: true, segredo_webhook: secret }) })).json();
  const g = await (await fetch(`${base}/api/v1/producao-fotos/integrado`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ fornecedor: 'meuservico', idempotency_key: key() }) })).json();
  await W.kick();
  assert.equal(attempt(g.tentativa_id).external_ref, 'job-77');
  const body = JSON.stringify({ id: 'job-77', imagem_base64: out.toString('base64') });
  const send = (sig, ts = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(12).toString('hex')) => fetch(`${base}/api/v1/producao-fotos/webhook/meuservico`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-chef-timestamp': String(ts), 'x-chef-nonce': nonce, 'x-chef-signature': sig ?? crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex') }, body });
  assert.equal((await send('00'.repeat(32))).status, 401);
  assert.equal((await send(undefined, Math.floor(Date.now() / 1000) - 3600)).status, 401, 'timestamp antigo');
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(12).toString('hex');
  const ok = await send(undefined, ts, nonce);
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal((await send(undefined, ts, nonce)).status, 409, 'replay recusado');
  assert.equal(attempt(g.tentativa_id).file_sha256, shaOf(out));
  assert.equal((await mcp('consultar_trabalho_fotografico', { tentativa_id: g.tentativa_id })).estado_universal, 'awaiting_review');
});

test('fornecedor pago nunca liga sem autorização de custo + custo máximo + orçamento', async () => {
  const put = (b) => fetch(`${base}/api/v1/producao-fotos/fornecedores/openai`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify(b) }).then((r) => r.json());
  assert.equal((await put({ ativo: true })).codigo_erro, 'custo_nao_autorizado');
  assert.equal((await put({ ativo: true, autorizar_custos: true })).codigo_erro, 'custo_nao_autorizado', 'sem custo máximo');
  const on = await put({ ativo: true, autorizar_custos: true, custo_maximo_centavos: 50, custo_por_imagem_centavos: 30 });
  assert.equal(on.ativo, true);
  await fresh();
  const g = await (await fetch(`${base}/api/v1/producao-fotos/integrado`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ fornecedor: 'openai', idempotency_key: key() }) })).json();
  assert.equal(g.codigo_erro, 'orcamento_nao_configurado', 'sem orçamento nada é autorizado (e nenhuma chamada externa acontece)');
  assert.equal((await put({ ativo: false })).ativo, false);
});

// ---------------------------------------------------------------- migração, diagnóstico, segurança
test('migração 2.0: trabalho que "falhou" só por gerações não iniciadas (caso BVTT55) volta à fila sem autorização nova; backup criado', async () => {
  const d = db.get();
  const r = recipes.create({ title: 'Smoothie de morango teste', ingredients: 'morango\nleite', steps: 'Bata tudo.', status: 'published' }, adminId);
  d.prepare("INSERT INTO photo_jobs (id, recipe_id, recipe_code, recipe_title, state, attempts) VALUES ('pj_bvtt', ?, ?, 'Smoothie', 'failed', 4)").run(r.id, r.code);
  const ins = d.prepare("INSERT INTO photo_generation_attempts (id, job_id, recipe_code, auth_token_hash, authorized_at, state, error_code) VALUES (?, 'pj_bvtt', ?, ?, ?, ?, ?)");
  ins.run('pa_b1', r.code, 'h1', '2026-01-01 10:00:00', 'failed', 'GERACAO_NAO_INICIADA');
  ins.run('pa_b2', r.code, 'h2', '2026-01-01 11:00:00', 'failed', 'GERACAO_NAO_INICIADA');
  ins.run('pa_b3', r.code, 'h3', '2026-01-01 12:00:00', 'unknown', 'reserva_expirada');
  ins.run('pa_b4', r.code, 'h4', '2026-01-02 12:00:00', 'failed', 'GERACAO_NAO_INICIADA');
  const before = d.prepare('SELECT COUNT(*) n FROM photo_generation_attempts').get().n;
  migrations.MIGRATIONS.find((m) => m.id === '2026_12_photo_engine').up(d);
  const j = d.prepare("SELECT * FROM photo_jobs WHERE id = 'pj_bvtt'").get();
  assert.equal(j.state, 'pending');
  assert.equal(j.attempts, 1, 'só a tentativa que pode ter gerado algo continua contando para o máximo por receita');
  assert.equal(j.last_error, 'sem_arquivo_recuperavel');
  assert.equal(d.prepare("SELECT state FROM photo_generation_attempts WHERE id = 'pa_b3'").get().state, 'expired');
  assert.equal(d.prepare('SELECT COUNT(*) n FROM photo_generation_attempts').get().n, before, 'nenhuma autorização criada ou apagada');
  assert.ok(d.prepare("SELECT detail FROM photo_audit_logs WHERE event = 'migracao.sem_arquivo' AND job_id = 'pj_bvtt'").get().detail.includes('sem arquivo recuperável'));
  const out = migrations.backup(d, 'teste');
  assert.ok(fs.existsSync(out));
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
});

test('diagnóstico universal por componente e logs/banco sem credenciais nem Base64', async () => {
  const dg = await mcp('diagnosticar_producao_universal');
  assert.equal(dg.status, 'ok');
  for (const c of ['gateway_mcp', 'registro_fornecedores', 'fila_persistente', 'ingestao_universal', 'armazenamento', 'validacao_imagens', 'worker', 'publicacao', 'recuperacao', 'monitoramento']) assert.ok(dg.componentes[c], c);
  assert.ok(dg.fornecedores.length >= 6);
  const p = await mcp('listar_trabalhos_pendentes');
  assert.equal(p.status, 'ok');
  assert.ok('aguardando_avaliacao' in p.totais);
  const d = db.get();
  const dump = JSON.stringify([d.prepare('SELECT * FROM mcp_call_log').all(), d.prepare('SELECT * FROM photo_audit_logs').all(), d.prepare('SELECT * FROM photo_operations').all()]);
  assert.ok(!dump.includes(adminKey));
  assert.ok(!/iVBORw0KGgo[A-Za-z0-9+/]{200}/.test(dump), 'sem Base64 de imagem nos registros');
  assert.ok(!dump.includes('whsec-teste-123456') && !dump.includes('segredo-local-123'));
  // consultas repetidas sem progresso recebem backoff e aviso
  const t = await tarefa();
  let last;
  for (let i = 0; i < 11; i++) last = await mcp('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id });
  assert.ok(last.aviso_sem_progresso);
  assert.ok(last.consultar_novamente_em_s >= 300);
  // isolamento: não administradores não usam o motor
  const u = auth.createUser({ email: 'autor@exemplo.com', name: 'Autor', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'author' });
  const k = auth.createApiKey(u, 'autor').key;
  const no = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key() }, k);
  assert.equal(no.status, 'negado');
});
