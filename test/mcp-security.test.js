'use strict';
/**
 * Segurança e compatibilidade do MCP 2.0 (produção fotográfica):
 *  - nenhum segredo (credencial/token) é devolvido ao modelo nem exigido nos schemas;
 *  - o acesso vem da IDENTIDADE autenticada + propriedade do trabalho + estado + regras (ids não são credenciais);
 *  - cada etapa testada individualmente: reserva, autorização, recebimento, avaliação, entrega, publicação, recuperação,
 *    acesso não autenticado, trabalho de outro usuário, idempotência e limites;
 *  - ferramentas anotadas como somente leitura (readOnlyHint) não gravam nada no banco;
 *  - anotações coerentes com o comportamento (quem sobrescreve dados é destructiveHint).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-mcpsec-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const prod = require('../src/photoprod');
const engine = require('../src/photoengine');
const pcfg = require('../src/photoconfig');
const { createApp } = require('../src/app');

let server; let base; let id = 0; let offset = 0; let seed = 500;
const K = {}; // chaves: dono, outro (admin), autor (não admin)
const photo = (s) => sharp({ create: { width: 1536, height: 1024, channels: 3, background: { r: (s * 37) % 255, g: (s * 91) % 255, b: (s * 53) % 255 } } })
  .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1536" height="1024"><circle cx="${(s * 173) % 1536}" cy="${(s * 97) % 1024}" r="200" fill="#fff" opacity=".7"/><rect x="${(s * 311) % 1300}" y="${(s * 53) % 800}" width="300" height="170" fill="#000" opacity=".5"/></svg>`) }]).png().toBuffer();
const shaHex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const key = (p = 'k') => `${p}-${crypto.randomBytes(6).toString('hex')}`;
const advance = (min) => { offset += min * 60e3; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOTAS_OK = { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 };
const AV_OK = { notas: NOTAS_OK, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Prato correto, ingredientes compatíveis, luz natural, sem texto nem montagem.' };
const b64 = (buf) => ({ tipo: 'base64', mime_type: 'image/png', dados: buf.toString('base64') });
const ids = (t) => ({ trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id });

async function rpc(method, params, k = K.dono) {
  const headers = { 'content-type': 'application/json' };
  if (k) headers.authorization = `Bearer ${k}`;
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  return { http: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}
async function mcp(name, args = {}, k = K.dono) {
  const { body } = await rpc('tools/call', { name, arguments: args }, k);
  if (body?.error) return { status: 'negado', erro: body.error.message, rpc_error: body.error };
  return body.result.structuredContent || { status: body.result.isError ? 'negado' : 'ok', erro: body.result.content?.[0]?.text };
}
const job = (j) => db.get().prepare('SELECT * FROM photo_jobs WHERE id = ?').get(j);
const attempt = (a) => db.get().prepare('SELECT * FROM photo_generation_attempts WHERE id = ?').get(a);
const windowUsed = () => db.get().prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE provider_id != 'manual'").get().n;
const coverOf = (code) => db.get().prepare('SELECT cover FROM recipes WHERE code = ?').get(code)?.cover || '';

/** Nenhuma chave com nome de segredo e nenhum valor com cara de segredo (alta entropia) em um resultado de ferramenta. */
function assertNoSecrets(obj, where) {
  const walk = (v, p) => {
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) { assert.ok(!/credencial|token|segredo|secret|senha|password/i.test(k) || x === null || x === undefined || typeof x === 'boolean' || k === 'credencial_env', `${where}: campo sensível "${p}${k}" devolvido ao modelo`); walk(x, `${p}${k}.`); } return; }
    if (typeof v === 'string') assert.ok(!/[A-Za-z0-9_-]{40,}/.test(v.replace(/[0-9a-f]{64}/g, '')), `${where}: valor com cara de segredo em "${p}" (${v.slice(0, 12)}…)`);
  };
  walk(obj, '');
}
async function tarefa(k = K.dono) {
  const t = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key('t') }, k);
  assert.equal(t.status, 'ok', JSON.stringify(t));
  return t;
}
async function waitState(jobId, states, ms = 15000) {
  const end = Date.now() + ms; let c;
  while (Date.now() < end) { c = await mcp('consultar_trabalho_fotografico', { trabalho_id: jobId }); if (states.includes(c.estado)) return c; await sleep(100); }
  assert.fail(`estado ${c?.estado} (esperado ${states.join('/')})`);
}

test.before(async () => {
  db.open(path.join(tmp, 'sec.db'));
  pcfg.set({ limite_global: 0, janela_horas: 6, concorrencia: 10, worker_intervalo_ms: 200, worker_lease_segundos: 30, intervalo_minimo_segundos: 0 });
  prod._test.now = () => Date.now() + offset;
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const mk = (email, role) => auth.createUser({ email, name: email, password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role });
  const donoId = mk('dono@exemplo.com', 'admin');
  K.dono = auth.createApiKey(donoId, 'chatgpt').key;
  K.outro = auth.createApiKey(mk('outro@exemplo.com', 'admin'), 'outro').key;
  K.autor = auth.createApiKey(mk('autor@exemplo.com', 'author'), 'autor').key;
  for (let i = 0; i < 14; i++) {
    const r = recipes.create({ title: `Prato ${i} ${['de forno', 'de panela', 'gelado', 'frito'][i % 4]}`, ingredients: `ingrediente ${i}\nsal\nágua ${i}`, steps: `Prepare o prato ${i}.\nSirva.`, status: 'published' }, donoId);
    db.get().prepare('UPDATE recipes SET views = ? WHERE id = ?').run(10000 - i * 10, r.id);
  }
  engine.start();
});
test.after(() => { engine.stop(); server.closeAllConnections?.(); server.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* cache em segundo plano */ } });

test('schemas: nenhuma ferramenta exige credencial/token; descrições não mandam repassar segredo', async () => {
  const { body } = await rpc('tools/list', {});
  for (const t of body.result.tools) {
    const req = t.inputSchema.required || [];
    assert.ok(!req.some((r) => /credencial|token/.test(r)), `${t.name} exige ${req.join(',')}`);
    assert.doesNotMatch(t.description, /mesma credencial|credencial_retomada|token de uso único|com a credencial/i, t.name);
  }
});

test('acesso não autenticado: 401 com WWW-Authenticate (descoberta OAuth) e nada é reservado', async () => {
  const r = await rpc('tools/call', { name: 'obter_proxima_tarefa_fotografica', arguments: { idempotency_key: key() } }, null);
  assert.equal(r.http, 401);
  assert.match(r.headers.get('www-authenticate') || '', /^Bearer/);
  const bad = await rpc('tools/call', { name: 'autorizar_geracao_fotografica', arguments: { trabalho_id: 'pj_x', tentativa_id: 'pa_x', idempotency_key: key() } }, 'chave-invalida-123');
  assert.equal(bad.http, 401);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM photo_jobs').get().n, 0);
  // usuário autenticado sem papel de administrador não vê nem usa a produção fotográfica
  const autor = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key() }, K.autor);
  assert.equal(autor.status, 'negado');
  // chamada interna sem identidade (sem usuário) também é recusada pelo serviço
  assert.throws(() => engine.nextTask({}, { idempotency_key: key() }), (e) => e.code === 'nao_autenticado');
});

let T; // trabalho principal (do dono)
test('reserva: devolve só ids e dados da receita, sem segredo; não consome o limite', async () => {
  const before = windowUsed();
  T = await tarefa();
  assertNoSecrets(T, 'obter_proxima_tarefa_fotografica');
  assert.match(T.trabalho_id, /^pj_/); assert.match(T.tentativa_id, /^pa_/);
  assert.equal(windowUsed(), before);
  assert.ok(job(T.trabalho_id).owner_user_id, 'dono registrado no servidor');
});

test('autorização: só com ids e identidade; outro usuário e credencial errada são recusados; idempotente', async () => {
  const other = await mcp('autorizar_geracao_fotografica', { ...ids(T), idempotency_key: key() }, K.outro);
  assert.equal(other.codigo_erro, 'trabalho_de_outro_usuario');
  const wrong = await mcp('autorizar_geracao_fotografica', { ...ids(T), credencial: 'credencial-falsa', idempotency_key: key() });
  assert.equal(wrong.codigo_erro, 'credencial_invalida', 'credencial antiga é opcional, mas se vier errada não passa');
  assert.equal(job(T.trabalho_id).state, 'reserved', 'tentativas indevidas não mudaram nada');
  const used = windowUsed();
  const k1 = key('a');
  const a = await mcp('autorizar_geracao_fotografica', { ...ids(T), idempotency_key: k1 });
  assert.equal(a.status, 'ok', JSON.stringify(a));
  assertNoSecrets(a, 'autorizar_geracao_fotografica');
  assert.equal(windowUsed(), used + 1);
  const again = await mcp('autorizar_geracao_fotografica', { ...ids(T), idempotency_key: k1 });
  assert.deepEqual([again.status, again.tentativa_id, again.prazo], [a.status, a.tentativa_id, a.prazo], 'mesma chave → mesma autorização');
  const otherKey = await mcp('autorizar_geracao_fotografica', { ...ids(T), idempotency_key: key('a') });
  assert.equal(otherKey.idempotente, true, 'nunca uma segunda autorização para a mesma tentativa');
  assert.equal(windowUsed(), used + 1, 'repetições não consomem o limite');
  const otherRepeat = await mcp('autorizar_geracao_fotografica', { ...ids(T), idempotency_key: key('a') }, K.outro);
  assert.equal(otherRepeat.codigo_erro, 'trabalho_de_outro_usuario', 'repetição por outro usuário também é barrada');
});

let IMG;
test('recebimento: outro usuário não entrega no trabalho alheio; o dono entrega sem avaliação → aguarda avaliador', async () => {
  IMG = await photo(seed += 7);
  const other = await mcp('entregar_fotografia', { ...ids(T), fonte: b64(IMG), idempotency_key: key('e') }, K.outro);
  assert.equal(other.codigo_erro, 'trabalho_de_outro_usuario');
  assert.equal(attempt(T.tentativa_id).file_sha256 || '', '', 'nada foi gravado');
  const e = await mcp('entregar_fotografia', { ...ids(T), fonte: b64(IMG), idempotency_key: key('e') });
  assert.equal(e.status, 'ok', JSON.stringify(e));
  assert.equal(e.arquivo.sha256, shaHex(IMG));
  assert.equal(e.estado, 'awaiting_review');
  assertNoSecrets(e, 'entregar_fotografia');
});

test('publicação antes da avaliação é recusada; avaliação do dono = agente gerador, vinculada ao hash', async () => {
  assert.equal((await mcp('solicitar_publicacao_imagem', ids(T))).codigo_erro, 'sem_aprovacao');
  const r = await mcp('registrar_avaliacao_imagem', { ...ids(T), arquivo_sha256: shaHex(IMG), ...AV_OK, idempotency_key: key('r') });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.avaliador, 'agente_gerador');
  assert.equal(r.arquivo_sha256, shaHex(IMG));
});

test('publicação: outro usuário (que não aprovou) não publica; o dono publica; repetir não publica de novo', async () => {
  assert.equal((await mcp('solicitar_publicacao_imagem', ids(T), K.outro)).codigo_erro, 'trabalho_de_outro_usuario');
  const p = await mcp('solicitar_publicacao_imagem', ids(T));
  assert.match(p.operacao_id, /^op_/);
  const c = await waitState(T.trabalho_id, ['published']);
  assert.equal(c.publicacao.confirmada, true);
  const cover = coverOf(T.codigo_receita);
  assert.match(cover, /\.webp$/);
  const again = await mcp('solicitar_publicacao_imagem', ids(T));
  assert.equal(again.idempotente, true);
  assert.equal(coverOf(T.codigo_receita), cover, 'capa não foi sobrescrita');
});

test('entrega completa em uma chamada (reserva → autorização → entrega com avaliação → worker publica), sem segredo', async () => {
  const t = await tarefa();
  assert.equal((await mcp('autorizar_geracao_fotografica', { ...ids(t), idempotency_key: key() })).status, 'ok');
  const img = await photo(seed += 7);
  const e = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), avaliacao: AV_OK, idempotency_key: key('e') });
  assert.equal(e.status, 'ok', JSON.stringify(e));
  assert.match(e.operacao_id, /^op_/);
  await waitState(t.trabalho_id, ['published']);
});

test('recuperação: autorização vence sem arquivo → o dono entrega a MESMA imagem depois (sem nova autorização); outro usuário não', async () => {
  const t = await tarefa();
  assert.equal((await mcp('autorizar_geracao_fotografica', { ...ids(t), idempotency_key: key() })).status, 'ok');
  const used = windowUsed();
  advance(60);
  assert.equal((await mcp('reconciliar_trabalhos_fotograficos', {})).status, 'ok');
  const img = await photo(seed += 7);
  assert.equal((await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), avaliacao: AV_OK, idempotency_key: key('e') }, K.outro)).codigo_erro, 'trabalho_de_outro_usuario');
  const e = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), avaliacao: AV_OK, idempotency_key: key('e') });
  assert.equal(e.status, 'ok', JSON.stringify(e));
  await waitState(t.trabalho_id, ['published']);
  assert.equal(windowUsed(), used, 'recuperar não consome autorização');
  advance(6 * 60 + 1); // janela de 6 h livre para o teste de limite
});

test('limite: cliente identificado como ChatGPT (chave "chatgpt") segue a política local 5/6 h mesmo sem informar fornecedor; a sexta é negada com a próxima disponível', async () => {
  const before = windowUsed();
  for (let i = 0; i < 5; i++) {
    const t = await tarefa();
    const a = await mcp('autorizar_geracao_fotografica', { ...ids(t), idempotency_key: key() });
    assert.equal(a.status, 'ok', `autorização ${i + 1}: ${JSON.stringify(a)}`);
  }
  assert.equal(windowUsed(), before + 5);
  const sixth = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key() });
  assert.equal(sixth.codigo_erro, 'limite_fornecedor');
  assert.match(sixth.erro, /chatgpt/);
  // trocar o fornecedor não contorna a política do cliente identificado
  const other = await mcp('obter_proxima_tarefa_fotografica', { fornecedor: 'mcp-externo', idempotency_key: key() });
  assert.equal(other.codigo_erro, 'fornecedor_incompativel');
  assert.ok(sixth.proxima_autorizacao_disponivel);
  assert.equal(windowUsed(), before + 5);
});

test('ferramentas somente leitura (readOnlyHint) não gravam nada no banco, mesmo com reservas vencidas', async () => {
  advance(120); // há autorizações vencidas que a recuperação mudaria de estado
  engine.stop(); // sem o worker, qualquer mudança só poderia vir das próprias ferramentas
  const { body } = await rpc('tools/list', {});
  const ro = body.result.tools.filter((t) => t.annotations?.readOnlyHint);
  assert.ok(ro.length > 20);
  const IGNORE = /^(mcp_call_log|api_keys|rate_limit.*|sessions|.*_cache|image_transfer_events|idempotency.*|sqlite_.*|users|oauth_.*|audit_log)$/;
  const snap = () => Object.fromEntries(db.get().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name).filter((n) => !IGNORE.test(n))
    .map((n) => [n, crypto.createHash('sha256').update(JSON.stringify(db.get().prepare(`SELECT * FROM "${n}"`).all())).digest('hex')]));
  const ARGS = { ver_receita: { ref: T.codigo_receita }, consultar_trabalho_fotografico: { trabalho_id: T.trabalho_id }, receitas_parecidas: { ref: T.codigo_receita }, verificar_duplicidade_receita: { titulo: 'Prato 1 de panela' }, consultar_transferencia_imagem: { transferencia_id: 'tr_inexistente' }, testar_recebimento_arquivo: {}, testar_transferencia_imagem: {}, buscar_fotos_gratis: { busca: 'bolo' }, oportunidades_google: {} };
  const before = snap();
  const changed = [];
  for (const t of ro) {
    if (['buscar_fotos_gratis', 'oportunidades_google'].includes(t.name)) continue; // dependem de rede externa
    const s0 = snap();
    await mcp(t.name, ARGS[t.name] || {});
    const s1 = snap();
    for (const n of Object.keys(s1)) if (s0[n] !== s1[n]) changed.push(`${t.name} → ${n}`);
  }
  assert.deepEqual(changed, [], 'ferramenta somente leitura alterou dados');
  assert.deepEqual(snap(), before);
  engine.start();
});

test('anotações coerentes: quem sobrescreve ou remove dados é destructiveHint; leitura nunca é destrutiva', async () => {
  const { body } = await rpc('tools/list', {});
  const by = Object.fromEntries(body.result.tools.map((t) => [t.name, t.annotations || {}]));
  for (const n of ['atualizar_receita', 'definir_capa', 'substituir_foto_galeria', 'definir_video', 'definir_foto_do_passo', 'usar_foto_gratis', 'alterar_configuracoes', 'seo_automatico', 'excluir_receita', 'remover_capa', 'reconciliar_trabalhos_fotograficos']) {
    if (by[n]) assert.equal(by[n].destructiveHint, true, n);
  }
  for (const [n, a] of Object.entries(by)) {
    if (a.readOnlyHint) assert.notEqual(a.destructiveHint, true, `${n}: leitura não pode ser destrutiva`);
  }
  for (const n of ['obter_proxima_tarefa_fotografica', 'autorizar_geracao_fotografica', 'entregar_fotografia', 'registrar_avaliacao_imagem', 'solicitar_publicacao_imagem']) assert.equal(by[n].readOnlyHint, false, `${n} altera o banco`);
});

test('diagnóstico inclui as chamadas do motor 2.0 (antes fora do registro do diagnóstico)', async () => {
  const dg = await mcp('diagnosticar_producao_fotografica');
  const tools = (dg.ultimas_chamadas || dg.chamadas_recentes || []).map((c) => c.ferramenta || c.tool);
  assert.ok(tools.some((t) => ['autorizar_geracao_fotografica', 'obter_proxima_tarefa_fotografica', 'entregar_fotografia', 'consultar_trabalho_fotografico'].includes(t)), JSON.stringify(Object.keys(dg)));
});
