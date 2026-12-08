'use strict';
/**
 * Universal Image Production Engine 2.1 — testes de aceitação (dados de teste, nunca o catálogo de produção).
 *  A. o fornecedor A falha 3 vezes; o fornecedor B continua reservando, gerando, entregando e publicando
 *  B. fornecedor sem cota artificial não fica sujeito ao antigo 5/6 h
 *  C. fornecedor pausado (e pausa de manutenção): outro cliente envia imagem existente → recebida, processada e publicada sem autorização
 *  D. falha comprovadamente anterior ao início: contabilização correta, histórico preservado, liberação conforme a política
 *  E. desconexão durante a geração: sem sucesso presumido e sem liberação indevida
 *  F. entrega e desconexão: o worker conclui
 *  G. segurança: acesso indevido, credenciais inválidas, concorrência, duplicidade, arquivo corrompido, repetição, trabalho de terceiros
 *  H. compatibilidade universal: cliente MCP genérico, Base64, fragmentos, URL, upload HTTP, arquivo nativo (formato OpenAI)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-policy-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';
process.env.IMPORT_ALLOW_PRIVATE = '1'; // servidor falso local (fornecedor e arquivos); a proteção SSRF de produção é testada em imgxfer.test.js

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const prod = require('../src/photoprod');
const engine = require('../src/photoengine');
const pcfg = require('../src/photoconfig');
const { createApp } = require('../src/app');

let server; let base; let fake; let F; let id = 0; let offset = 0; let seed = 900;
const K = {};
const photo = (s, fmt = 'png') => sharp({ create: { width: 1536, height: 1024, channels: 3, background: { r: (s * 37) % 255, g: (s * 91) % 255, b: (s * 53) % 255 } } })
  .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1536" height="1024"><circle cx="${(s * 173) % 1536}" cy="${(s * 97) % 1024}" r="220" fill="#fff" opacity=".7"/><rect x="${(s * 311) % 1300}" y="${(s * 53) % 800}" width="320" height="180" fill="#000" opacity=".5"/><circle cx="${(s * 59) % 1536}" cy="${(s * 211) % 1024}" r="90" fill="#f00" opacity=".6"/></svg>`) }])[fmt]().toBuffer();
const next = () => photo(seed += 7);
const shaHex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const key = (p = 'k') => `${p}-${crypto.randomBytes(6).toString('hex')}`;
const advance = (min) => { offset += min * 60e3; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOTAS_OK = { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 };
const AV_OK = { notas: NOTAS_OK, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Prato correto, ingredientes compatíveis, luz natural, sem texto nem montagem.' };
const b64 = (buf, mime = 'image/png') => ({ tipo: 'base64', mime_type: mime, dados: buf.toString('base64') });
const ids = (t) => ({ trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id });
const served = new Map(); // arquivos servidos pelo servidor falso (URL e arquivo nativo)

async function rpc(method, params, k = K.gen) {
  const headers = { 'content-type': 'application/json' };
  if (k) headers.authorization = `Bearer ${k}`;
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  return { http: res.status, body: await res.json().catch(() => null) };
}
async function mcp(name, args = {}, k = K.gen) {
  const { http: code, body } = await rpc('tools/call', { name, arguments: args }, k);
  if (code === 401) return { status: 'negado', http: 401 };
  if (body?.error) return { status: 'negado', erro: body.error.message, rpc_error: body.error };
  return body.result.structuredContent || { status: body.result.isError ? 'negado' : 'ok', erro: body.result.content?.[0]?.text };
}
const rest = (method, p, body, k = K.gen) => fetch(`${base}/api/v1${p}`, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const job = (j) => db.get().prepare('SELECT * FROM photo_jobs WHERE id = ?').get(j);
const attempt = (a) => db.get().prepare('SELECT * FROM photo_generation_attempts WHERE id = ?').get(a);
const prov = (p) => db.get().prepare('SELECT * FROM photo_providers WHERE id = ?').get(p);
const coverOf = (code) => db.get().prepare('SELECT cover FROM recipes WHERE code = ?').get(code)?.cover || '';
const freeRecipe = () => db.get().prepare("SELECT r.code FROM recipes r WHERE r.status = 'published' AND (r.cover IS NULL OR r.cover = '') AND NOT EXISTS (SELECT 1 FROM photo_jobs j WHERE j.recipe_id = r.id AND j.state NOT IN ('completed', 'failed', 'skipped')) ORDER BY r.id DESC LIMIT 1").get().code;
async function waitDb(fn, what, ms = 15000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { v = fn(); if (v) return v; await sleep(80); }
  assert.fail(`timeout: ${what}`);
}
const published = (jobId) => waitDb(() => job(jobId).state === 'completed', `publicação de ${jobId} (estado ${job(jobId)?.state})`);
async function reservedAuthorized(k = K.gen, fornecedor) {
  const t = await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key('t'), ...(fornecedor ? { fornecedor } : {}) }, k);
  assert.equal(t.status, 'ok', JSON.stringify(t));
  const a = await mcp('autorizar_geracao_fotografica', { ...ids(t), idempotency_key: key('a') }, k);
  assert.equal(a.status, 'ok', JSON.stringify(a));
  return { ...t, autorizacao: a };
}
const skip = (jobId) => prod.adminJob({ label: 'teste' }, jobId, 'pular');

test.before(async () => {
  db.open(path.join(tmp, 'policy.db'));
  pcfg.set({ concorrencia: 30, worker_intervalo_ms: 200, worker_lease_segundos: 30 });
  prod._test.now = () => Date.now() + offset;
  fake = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/files/')) {
      const buf = served.get(u.pathname.slice(7));
      if (!buf) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': buf.length });
      return res.end(buf);
    }
    let body = ''; for await (const c of req) body += c;
    if (u.pathname === '/prov/recusa') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"erro":"parametros invalidos"}'); }
    if (u.pathname === '/prov/500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"erro":"interno"}'); }
    if (u.pathname === '/prov/sync') { const img = await next(); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ imagem_base64: img.toString('base64'), mime_type: 'image/png' })); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const mk = (email, role) => auth.createUser({ email, name: email, password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role });
  const a1 = mk('chat@exemplo.com', 'admin');
  K.chat = auth.createApiKey(a1, 'ChatGPT conector').key; // cliente reconhecido pela política do ChatGPT
  K.gen = auth.createApiKey(mk('agente@exemplo.com', 'admin'), 'agente generico').key;
  K.outro = auth.createApiKey(mk('outro@exemplo.com', 'admin'), 'segundo agente').key;
  K.autor = auth.createApiKey(mk('autor@exemplo.com', 'author'), 'autor').key;
  for (let i = 0; i < 60; i++) {
    const r = recipes.create({ title: `Prato teste ${i} ${['assado', 'cozido', 'gelado', 'grelhado', 'frito'][i % 5]}`, ingredients: `ingrediente ${i}\nsal\nágua ${i}`, steps: `Prepare o prato ${i}.\nSirva.`, status: 'published' }, a1);
    db.get().prepare('UPDATE recipes SET views = ? WHERE id = ?').run(10000 - i * 10, r.id);
  }
  engine.start();
});
test.after(() => { engine.stop(); server.closeAllConnections?.(); server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ok */ } });

test('migração 2.1: políticas iniciais por fornecedor; nenhuma cota ou pausa global de geração', async () => {
  const c = pcfg.get();
  assert.equal(c.limite_global, 0, 'teto de infraestrutura desligado por padrão');
  const chat = prov('chatgpt');
  assert.equal(chat.quota_enabled, 1); assert.equal(chat.window_limit, 5); assert.equal(chat.window_hours, 6);
  assert.equal(chat.quota_group, 'openai-chatgpt'); assert.equal(chat.modality, 'interativo');
  const ag = prov('chatgpt-agendado');
  assert.equal(ag.modality, 'agendado'); assert.equal(ag.quota_group, 'openai-chatgpt', 'mesma conta = mesma restrição real');
  assert.equal(ag.counting_policy, 'conservadora');
  assert.equal(prov('mcp-externo').quota_enabled, 0, 'agente genérico: sem cota artificial');
  assert.equal(prov('manual').quota_enabled, 0, 'envio manual: sem cota de geração');
  assert.equal(prov('gerador-local').quota_enabled, 0, 'gerador local: sem cota artificial');
  const l = await mcp('listar_fornecedores_fotograficos');
  assert.equal(l.status, 'ok');
  assert.ok(l.itens.find((p) => p.id === 'chatgpt').cota.ativa !== false);
  assert.equal(l.itens.find((p) => p.id === 'mcp-externo').cota.ativa, false);
  const cap = await mcp('descobrir_capacidades_fotograficas');
  assert.match(cap.limites_producao.observacao, /Não há cota nem pausa global/);
});

test('A. o fornecedor A (chatgpt) falha 3 vezes e entra em pausa SÓ ele; o fornecedor B reserva, gera, entrega e publica', async () => {
  for (let i = 1; i <= 3; i++) {
    const s = await mcp('solicitar_proxima_fotografia', { idempotency_key: key('s') }, K.chat);
    assert.equal(s.status, 'ok', JSON.stringify(s));
    assert.equal(attempt(s.tentativa_id).provider_id, 'chatgpt');
    const r = await mcp('registrar_resultado_geracao', { ...ids(s), resultado: 'falha', codigo_erro: 'ferramenta_de_imagem_indisponivel', idempotency_key: key('r') }, K.chat);
    assert.equal(r.status, 'ok', JSON.stringify(r));
    if (i === 3) assert.equal(r.integracao_pausada, true);
  }
  const chat = prov('chatgpt');
  assert.equal(chat.breaker_state, 'open');
  assert.equal(chat.last_failure_kind, 'indisponibilidade_ferramenta');
  assert.equal(db.get().prepare('SELECT state FROM photo_controller WHERE id = 1').get().state, 'running', 'nenhuma pausa global');
  const blocked = await mcp('solicitar_proxima_fotografia', { idempotency_key: key('s') }, K.chat);
  assert.equal(blocked.codigo_erro, 'fornecedor_em_pausa');
  assert.match(blocked.erro, /demais integrações/);
  const st = await mcp('obter_status_fornecedor', { fornecedor: 'chatgpt' });
  assert.equal(st.circuito.estado, 'OPEN'); assert.equal(st.disponivel_para_gerar, false);
  assert.equal(st.contadores_7_dias.falhas, 3);
  // fornecedor B: fluxo completo enquanto A está pausado
  const t = await reservedAuthorized(K.gen);
  assert.equal(t.fornecedor, 'mcp-externo');
  const e = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await next()), avaliacao: AV_OK, idempotency_key: key('e') });
  assert.equal(e.status, 'ok', JSON.stringify(e));
  await published(t.trabalho_id);
  assert.ok(coverOf(t.codigo_receita));
  assert.equal(prov('mcp-externo').breaker_state, 'closed');
  // recuperação do A: depois da pausa, UMA tentativa controlada (HALF_OPEN); sucesso fecha o circuito
  advance(61);
  const probe = await mcp('solicitar_proxima_fotografia', { idempotency_key: key('s') }, K.chat);
  assert.equal(probe.status, 'ok', JSON.stringify(probe));
  assert.equal(prov('chatgpt').breaker_state, 'half_open');
  assert.equal(prov('chatgpt').breaker_probe_attempt, probe.tentativa_id);
  const second = await mcp('solicitar_proxima_fotografia', { idempotency_key: key('s') }, K.chat);
  assert.equal(second.codigo_erro, 'fornecedor_em_teste', 'só uma tentativa de teste por vez');
  const ok = await mcp('registrar_resultado_geracao', { ...ids(probe), resultado: 'gerada', arquivo_id: 'file_probe', idempotency_key: key('r') }, K.chat);
  assert.equal(ok.status, 'ok');
  assert.equal(prov('chatgpt').breaker_state, 'closed');
  assert.equal(prov('chatgpt').consecutive_failures, 0);
  skip(probe.trabalho_id);
});

test('B. fornecedor sem cota artificial não fica sujeito ao antigo limite de 5 em 6 h', async () => {
  const r = await rest('POST', '/producao-fotos/v2/fornecedores', { id: 'teste-sem-cota', nome: 'Gerador de teste', tipo: 'local', modo: 'externo', ativo: true });
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await r.json()).fornecedor.politica.cota_ativa, false);
  const chatBefore = (await mcp('obter_status_fornecedor', { fornecedor: 'chatgpt' })).cota.usadas;
  const jobs = [];
  for (let i = 0; i < 7; i++) jobs.push(await reservedAuthorized(K.gen, 'teste-sem-cota'));
  assert.equal(jobs.length, 7, '7 autorizações na mesma janela de 6 h');
  assert.equal(jobs[6].autorizacao.cota, 'sem cota artificial');
  const st = await mcp('obter_status_fornecedor', { fornecedor: 'teste-sem-cota' });
  assert.equal(st.contadores_7_dias.autorizacoes, 7);
  assert.equal(st.cota.ativa, false);
  assert.equal((await mcp('obter_status_fornecedor', { fornecedor: 'chatgpt' })).cota.usadas, chatBefore, 'a cota local do ChatGPT não foi afetada');
  // ligar uma cota local para este fornecedor vale só para ele
  const cfgd = await mcp('configurar_politica_fornecedor', { fornecedor: 'teste-sem-cota', cota_ativa: true, limite_geracoes: 7, janela_horas: 6 });
  assert.equal(cfgd.status, 'ok', JSON.stringify(cfgd));
  assert.equal((await mcp('obter_proxima_tarefa_fotografica', { fornecedor: 'teste-sem-cota', idempotency_key: key() })).codigo_erro, 'limite_fornecedor');
  assert.equal((await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key() })).status, 'ok', 'mcp-externo segue livre');
  await mcp('configurar_politica_fornecedor', { fornecedor: 'teste-sem-cota', cota_ativa: false });
  for (const j of jobs) skip(j.trabalho_id);
  for (const j of db.get().prepare("SELECT id FROM photo_jobs WHERE state = 'reserved'").all()) skip(j.id);
});

test('C. fornecedores pausados: outro cliente autenticado envia imagem EXISTENTE → recebida, processada e publicada sem autorização', async () => {
  assert.equal((await mcp('pausar_fornecedor_fotografico', { fornecedor: 'mcp-externo', motivo: 'teste C' })).pausa_administrativa.motivo, 'teste C');
  assert.equal((await mcp('pausar_fornecedor_fotografico', { fornecedor: 'chatgpt', minutos: 30 })).disponivel_para_gerar, false);
  assert.equal((await mcp('obter_proxima_tarefa_fotografica', { idempotency_key: key() })).codigo_erro, 'fornecedor_pausado');
  const counted = () => db.get().prepare('SELECT COUNT(*) n FROM photo_generation_attempts WHERE counts_quota = 1').get().n;
  const before = counted();
  const code = freeRecipe();
  const e = await mcp('entregar_fotografia', { codigo_receita: code, fonte: b64(await next()), avaliacao: AV_OK, idempotency_key: key('ex') }, K.outro);
  assert.equal(e.status, 'ok', JSON.stringify(e));
  await published(e.trabalho_id);
  assert.ok(coverOf(code), 'publicada');
  const at = attempt(e.tentativa_id);
  assert.equal(at.counts_quota, 0); assert.equal(at.origin, 'existente'); assert.equal(at.provider_id, 'manual');
  assert.equal(counted(), before, 'nenhuma autorização de geração foi criada');
  assert.ok(db.get().prepare("SELECT 1 FROM photo_audit_logs WHERE attempt_id = ? AND event = 'imagem_existente'").get(at.id), 'auditado com a identidade do cliente');
  // Pausa GLOBAL de manutenção: recebe e guarda; publica quando retomar (sem perder a fila nem gastar execuções)
  assert.equal((await mcp('pausar_producao_fotografica', { motivo: 'manutenção' })).estado_controlador, 'paused');
  const code2 = freeRecipe();
  const e2 = await mcp('entregar_fotografia', { codigo_receita: code2, fonte: b64(await next()), avaliacao: AV_OK, idempotency_key: key('ex') }, K.outro);
  assert.equal(e2.status, 'ok', JSON.stringify(e2));
  await sleep(900);
  assert.equal(coverOf(code2), '', 'não publica durante a manutenção');
  const op = db.get().prepare("SELECT * FROM photo_operations WHERE attempt_id = ? AND kind = 'publicar'").get(e2.tentativa_id);
  assert.ok(['queued', 'retry_wait'].includes(op.state), op.state);
  assert.equal((await mcp('retomar_producao_fotografica')).estado_controlador, 'running');
  await published(e2.trabalho_id);
  await mcp('retomar_fornecedor_fotografico', { fornecedor: 'mcp-externo' });
  await mcp('retomar_fornecedor_fotografico', { fornecedor: 'chatgpt' });
  assert.equal((await mcp('obter_status_fornecedor', { fornecedor: 'mcp-externo' })).disponivel_para_gerar, true);
});

test('D. falha comprovadamente anterior ao início: capacidade devolvida conforme a política; histórico preservado; declarações não verificadas não devolvem', async () => {
  // Integração direta: o PRÓPRIO Chef vê o fornecedor recusar o pedido na submissão (HTTP 400) → não iniciada verificada
  const r = await rest('POST', '/producao-fotos/v2/fornecedores', { id: 'recusa', tipo: 'http_generico', modo: 'integrado', ativo: true, endpoint: `${F}/prov/recusa`, permitir_rede_local: true, cota_ativa: true, limite_geracoes: 1, janela_horas: 6 });
  assert.equal(r.status, 200, await r.clone().text());
  for (let i = 0; i < 2; i++) { // cota 1: a segunda só é possível porque a primeira foi liberada
    const g = await mcp('gerar_com_fornecedor', { fornecedor: 'recusa', idempotency_key: key('g') });
    assert.equal(g.status, 'ok', `${i}: ${JSON.stringify(g)}`);
    const at = await waitDb(() => { const x = attempt(g.tentativa_id); return x.state === 'failed' && x; }, 'falha registrada');
    assert.equal(at.outcome, 'nao_iniciada'); assert.equal(at.counts_quota, 0); assert.ok(at.released_at); assert.match(at.release_reason, /verificado pelo Chef/);
    assert.ok(db.get().prepare("SELECT 1 FROM photo_audit_logs WHERE attempt_id = ? AND event = 'cota.liberada'").get(at.id));
    assert.equal(job(g.trabalho_id).attempts, 0, 'não gasta tentativa da receita');
  }
  const s = (await mcp('obter_status_fornecedor', { fornecedor: 'recusa' })).contadores_7_dias;
  assert.equal(s.autorizacoes, 2, 'histórico preservado'); assert.equal(s.liberadas, 2); assert.equal(s.contadas_na_cota, 0); assert.equal(s.nao_iniciadas, 2);
  assert.equal(prov('recusa').consecutive_failures, 2, 'falhas contam para a proteção do próprio fornecedor');
  // Declaração do cliente (não verificada): política padrão (liberar_verificada) mantém a contagem
  await rest('POST', '/producao-fotos/v2/fornecedores', { id: 'declara-nao', tipo: 'mcp_externo', ativo: true, cota_ativa: true, limite_geracoes: 1, janela_horas: 6 });
  const t1 = await reservedAuthorized(K.gen, 'declara-nao');
  const d1 = await mcp('registrar_resultado_geracao', { ...ids(t1), resultado: 'nao_iniciada', justificativa: 'a ferramenta não abriu', idempotency_key: key() });
  assert.equal(d1.saldo_devolvido, false);
  assert.equal(attempt(t1.tentativa_id).counts_quota, 1);
  assert.ok(db.get().prepare("SELECT 1 FROM photo_audit_logs WHERE attempt_id = ? AND event = 'cota.mantida'").get(t1.tentativa_id));
  assert.equal((await mcp('obter_proxima_tarefa_fotografica', { fornecedor: 'declara-nao', idempotency_key: key() })).codigo_erro, 'limite_fornecedor');
  // ... e a política "liberar_declarada" (escolha explícita do administrador) aceita a declaração do cliente autenticado
  await rest('POST', '/producao-fotos/v2/fornecedores', { id: 'declara-sim', tipo: 'mcp_externo', ativo: true, cota_ativa: true, limite_geracoes: 1, janela_horas: 6, contabilizacao: 'liberar_declarada' });
  const t2 = await reservedAuthorized(K.gen, 'declara-sim');
  const d2 = await mcp('registrar_resultado_geracao', { ...ids(t2), resultado: 'falha', codigo_erro: 'GERACAO_NAO_INICIADA', idempotency_key: key() });
  assert.equal(d2.saldo_devolvido, true);
  assert.equal(attempt(t2.tentativa_id).outcome, 'nao_iniciada');
  assert.equal((await mcp('obter_proxima_tarefa_fotografica', { fornecedor: 'declara-sim', idempotency_key: key('ok') })).status, 'ok');
  for (const j of db.get().prepare("SELECT id FROM photo_jobs WHERE state IN ('reserved', 'retry_wait')").all()) skip(j.id);
});

test('E. desconexão durante a geração: nenhum sucesso presumido e nenhuma liberação indevida', async () => {
  // Integração direta que responde HTTP 500 DEPOIS de receber o pedido: resultado desconhecido, continua contando
  await rest('POST', '/producao-fotos/v2/fornecedores', { id: 'cai', tipo: 'http_generico', modo: 'integrado', ativo: true, endpoint: `${F}/prov/500`, permitir_rede_local: true, cota_ativa: true, limite_geracoes: 1, janela_horas: 6 });
  const g = await mcp('gerar_com_fornecedor', { fornecedor: 'cai', idempotency_key: key('g') });
  assert.equal(g.status, 'ok', JSON.stringify(g));
  const at = await waitDb(() => { const x = attempt(g.tentativa_id); return x.state === 'unknown' && x; }, 'resultado desconhecido');
  assert.equal(at.counts_quota, 1); assert.equal(at.released_at, null); assert.ok(at.request_sent_at);
  assert.equal((await mcp('gerar_com_fornecedor', { fornecedor: 'cai', idempotency_key: key('g') })).codigo_erro, 'limite_fornecedor', 'desconhecido nunca devolve capacidade');
  assert.equal(coverOf(g.codigo_receita), '');
  // Agente externo que some no meio da geração (nunca volta): a reserva vence, nada é publicado nem liberado
  const t = await reservedAuthorized(K.gen);
  await mcp('registrar_resultado_geracao', { ...ids(t), resultado: 'iniciada', idempotency_key: key() });
  assert.ok(attempt(t.tentativa_id).started_at);
  advance(240);
  await mcp('reconciliar_trabalhos_fotograficos');
  const a2 = attempt(t.tentativa_id);
  assert.ok(['unknown', 'interrupted'].includes(a2.state), a2.state);
  assert.equal(a2.counts_quota, 1); assert.equal(a2.released_at, null);
  assert.notEqual(job(t.trabalho_id).state, 'completed');
  assert.equal(coverOf(t.codigo_receita), '');
  assert.equal(prov('mcp-externo').consecutive_failures, 0, 'abandono do cliente não é falha do fornecedor');
});

test('F. entrega e desconexão: o worker conclui a publicação sozinho', async () => {
  const t = await reservedAuthorized(K.gen);
  const e = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(await next()), avaliacao: AV_OK, idempotency_key: key('e') });
  assert.equal(e.status, 'ok');
  assert.ok(e.operacao_id);
  // nenhuma chamada do cliente daqui em diante: só observa o banco
  await published(t.trabalho_id);
  assert.ok(coverOf(t.codigo_receita).startsWith('/uploads/'));
  assert.equal(db.get().prepare('SELECT state FROM photo_operations WHERE id = ?').get(e.operacao_id).state, 'done');
});

test('G. segurança: acesso indevido, credencial inválida, permissões de administração, terceiros, repetição, duplicidade, corrompido, concorrência', async () => {
  // sem autenticação / chave inválida
  assert.equal((await mcp('listar_fornecedores_fotograficos', {}, null)).http, 401);
  assert.equal((await mcp('pausar_fornecedor_fotografico', { fornecedor: 'chatgpt' }, 'chave-invalida-000')).http, 401);
  // usuário comum não vê nem altera políticas
  assert.equal((await mcp('configurar_politica_fornecedor', { fornecedor: 'mcp-externo', cota_ativa: true, limite_geracoes: 1 }, K.autor)).status, 'negado');
  assert.equal((await rest('PUT', '/producao-fotos/v2/fornecedores/mcp-externo/politica', { cota_ativa: true }, K.autor)).status, 403);
  assert.equal((await rest('POST', '/producao-fotos/v2/fornecedores/mcp-externo/pausar', {}, K.autor)).status, 403);
  assert.equal(prov('mcp-externo').quota_enabled, 0); assert.equal(prov('mcp-externo').admin_paused, 0);
  // valores inválidos
  assert.equal((await mcp('configurar_politica_fornecedor', { fornecedor: 'chatgpt', falhas_para_pausar: 0 })).codigo_erro, 'valor_invalido');
  assert.equal((await mcp('configurar_politica_fornecedor', { fornecedor: 'nao-existe', cota_ativa: false })).codigo_erro, 'fornecedor_inexistente');
  // cliente reconhecido como ChatGPT não contorna a política trocando de fornecedor
  assert.equal((await mcp('obter_proxima_tarefa_fotografica', { fornecedor: 'mcp-externo', idempotency_key: key() }, K.chat)).codigo_erro, 'fornecedor_incompativel');
  // trabalho de terceiros
  const t = await reservedAuthorized(K.gen);
  const img = await next();
  assert.equal((await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), idempotency_key: key() }, K.outro)).codigo_erro, 'trabalho_de_outro_usuario');
  // imagem existente para receita com trabalho ATIVO de outro usuário: recusada (não toma o trabalho)
  assert.equal((await mcp('entregar_fotografia', { codigo_receita: t.codigo_receita, fonte: b64(img), idempotency_key: key() }, K.outro)).codigo_erro, 'trabalho_ativo');
  // repetição (replay) com a mesma chave: mesmo resultado, nada duplicado
  const k1 = key('replay');
  const e1 = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), avaliacao: AV_OK, idempotency_key: k1 });
  const e2 = await mcp('entregar_fotografia', { ...ids(t), fonte: b64(img), avaliacao: AV_OK, idempotency_key: k1 });
  assert.equal(e2.idempotente, true, 'repetição reconhecida');
  assert.deepEqual({ ...e2, correlacao_id: undefined, idempotente: undefined }, { ...e1, correlacao_id: undefined, idempotente: undefined });
  await published(t.trabalho_id);
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM photo_operations WHERE attempt_id = ? AND kind = 'publicar'").get(t.tentativa_id).n, 1);
  // capa existente nunca é substituída
  assert.equal((await mcp('entregar_fotografia', { codigo_receita: t.codigo_receita, fonte: b64(await next()), idempotency_key: key() }, K.outro)).codigo_erro, 'capa_existente');
  // duplicidade: a MESMA imagem já publicada, enviada como existente para outra receita, não é publicada
  const dupCode = freeRecipe();
  const dup = await mcp('entregar_fotografia', { codigo_receita: dupCode, fonte: b64(img), avaliacao: AV_OK, idempotency_key: key() }, K.outro);
  if (dup.status === 'ok') await waitDb(() => ['retry_wait', 'manual_review', 'failed', 'rejected', 'skipped'].includes(job(dup.trabalho_id).state) || job(dup.trabalho_id).state === 'completed', 'duplicada processada');
  assert.equal(coverOf(dupCode), '', `duplicada não publicada (${JSON.stringify(dup).slice(0, 200)})`);
  // arquivo corrompido
  const badCode = freeRecipe();
  const bad = await mcp('entregar_fotografia', { codigo_receita: badCode, fonte: b64(Buffer.from('isto não é uma imagem PNG'.repeat(20))), idempotency_key: key() }, K.outro);
  assert.equal(bad.status, 'negado');
  const badJob = db.get().prepare('SELECT j.state FROM photo_jobs j WHERE j.recipe_code = ? ORDER BY j.rowid DESC LIMIT 1').get(badCode);
  assert.ok(!badJob || badJob.state === 'retry_wait', `arquivo recusado não deixa trabalho ativo pendurado (${badJob?.state})`);
  assert.equal(freeRecipe() !== undefined, true);
  // a receita continua aceitando uma imagem válida depois da recusa
  const good = await mcp('entregar_fotografia', { codigo_receita: badCode, fonte: b64(await next()), avaliacao: AV_OK, idempotency_key: key() }, K.outro);
  assert.equal(good.status, 'ok', JSON.stringify(good).slice(0, 300));
  await published(good.trabalho_id);
  // concorrência: dois clientes enviam ao mesmo tempo imagem existente para a MESMA receita → no máximo uma publicação
  const cc = freeRecipe();
  const [x, y] = await Promise.all([
    mcp('entregar_fotografia', { codigo_receita: cc, fonte: b64(await next()), avaliacao: AV_OK, idempotency_key: key('cx') }, K.gen),
    mcp('entregar_fotografia', { codigo_receita: cc, fonte: b64(await next()), avaliacao: AV_OK, idempotency_key: key('cy') }, K.outro),
  ]);
  assert.ok([x, y].some((r) => r.status === 'ok'), JSON.stringify([x, y]).slice(0, 300));
  const winner = [x, y].find((r) => r.status === 'ok');
  await published(winner.trabalho_id);
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM photo_generation_attempts a JOIN photo_jobs j ON j.id = a.job_id WHERE j.recipe_code = ? AND a.state = 'published'").get(cc).n, 1);
  // nenhuma resposta das ferramentas novas devolve segredo
  for (const [n, a] of [['listar_fornecedores_fotograficos', {}], ['consultar_politica_fornecedor', { fornecedor: 'chatgpt' }], ['obter_status_fornecedor', { fornecedor: 'recusa' }]]) {
    const out = JSON.stringify(await mcp(n, a));
    assert.doesNotMatch(out, /"(credencial|token|segredo|secret|senha)"\s*:\s*"[^"]+"/i, n);
  }
});

test('H. compatibilidade universal (cliente MCP genérico só com JSON-RPC): Base64, URL, fragmentos, upload HTTP e arquivo nativo', async () => {
  const deliverWith = async (extra, label) => {
    const t = await reservedAuthorized(K.gen);
    const e = await mcp('entregar_fotografia', { ...ids(t), ...extra, avaliacao: AV_OK, idempotency_key: key(label) });
    assert.equal(e.status, 'ok', `${label}: ${JSON.stringify(e).slice(0, 300)}`);
    await published(t.trabalho_id);
    return attempt(t.tentativa_id);
  };
  // Base64
  assert.equal((await deliverWith({ fonte: b64(await next()) }, 'b64')).transfer_source, 'base64');
  // URL
  const u = await next(); served.set('u1.png', u);
  assert.equal((await deliverWith({ fonte: { tipo: 'url', url: `${F}/files/u1.png` } }, 'url')).file_sha256, shaHex(u));
  // fragmentos
  const big = await next();
  const CH = 128 * 1024;
  const tr = await mcp('iniciar_transferencia_imagem', { nome_arquivo: 'f.png', mime_type: 'image/png', tamanho_total: big.length, sha256: shaHex(big), tamanho_fragmento: CH, idempotency_key: key() });
  assert.equal(tr.status, 'ok', JSON.stringify(tr));
  for (let i = tr.total_fragmentos - 1; i >= 0; i--) { // ordem invertida
    const part = big.subarray(i * CH, Math.min(big.length, (i + 1) * CH));
    assert.equal((await mcp('enviar_fragmento_imagem', { transferencia_id: tr.transferencia_id, indice: i, dados: part.toString('base64'), sha256_fragmento: shaHex(part) })).status, 'ok');
  }
  const fin = await mcp('finalizar_transferencia_imagem', { transferencia_id: tr.transferencia_id });
  assert.equal(fin.status, 'ok', JSON.stringify(fin));
  assert.equal((await deliverWith({ arquivo_id: fin.arquivo_id }, 'chunks')).file_sha256, shaHex(big));
  // upload HTTP autenticado (assinatura de uso único criada pela sessão MCP autenticada)
  const up = await next();
  const th = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: up.length, sha256: shaHex(up), modo: 'http', idempotency_key: key() });
  assert.equal(th.upload.metodo, 'PUT');
  const url = new URL(th.upload.url);
  assert.equal((await fetch(`${base}${url.pathname}${url.search}`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: up })).status, 200);
  const fh = await mcp('finalizar_transferencia_imagem', { transferencia_id: th.transferencia_id });
  assert.equal((await deliverWith({ arquivo_id: fh.arquivo_id }, 'http')).file_sha256, shaHex(up));
  // arquivo nativo no formato OpenAI (openai/fileParams), simulado com URL local — NÃO é um teste no ChatGPT real
  const n = await next(); served.set('oa.png', n);
  const tools = (await rpc('tools/list', {})).body.result.tools;
  assert.deepEqual(tools.find((x) => x.name === 'entregar_fotografia')._meta?.['openai/fileParams'], ['arquivo']);
  assert.equal((await deliverWith({ arquivo: { download_url: `${F}/files/oa.png`, file_id: 'file_oa_teste', mime_type: 'image/png', file_name: 'oa.png' } }, 'nativo')).file_sha256, shaHex(n));
  // descoberta: as ferramentas 2.1 estão no catálogo com anotações coerentes
  const by = Object.fromEntries(tools.map((x) => [x.name, x]));
  for (const nme of ['listar_fornecedores_fotograficos', 'consultar_politica_fornecedor', 'obter_status_fornecedor']) assert.equal(by[nme].annotations.readOnlyHint, true, nme);
  for (const nme of ['configurar_politica_fornecedor', 'pausar_fornecedor_fotografico']) assert.equal(by[nme].annotations.destructiveHint, true, nme);
  assert.deepEqual(by.entregar_fotografia.inputSchema.required, ['idempotency_key']);
});

test('rollback da migração 2.1: volta o limite global da 2.0 sem apagar nada; reaplicar restaura as políticas', async () => {
  const mig = require('../src/migrations');
  const d = db.get();
  const n = (t) => d.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
  const before = { recipes: n('recipes'), jobs: n('photo_jobs'), attempts: n('photo_generation_attempts'), audit: n('photo_audit_logs'), providers: n('photo_providers') };
  engine.stop();
  mig.down(d, '2026_12_photo_policies_v21');
  pcfg.reset();
  assert.equal(pcfg.get().limite_global, 5, 'rollback restaura 5 em 6 h global para a 2.0');
  assert.equal(n('recipes'), before.recipes); assert.equal(n('photo_jobs'), before.jobs); assert.equal(n('photo_generation_attempts'), before.attempts);
  mig.up(d);
  pcfg.reset();
  assert.equal(pcfg.get().limite_global, 0);
  assert.equal(prov('chatgpt').window_limit, 5);
  assert.equal(n('photo_providers'), before.providers, 'nenhum fornecedor criado pelo administrador foi perdido');
  assert.ok(n('photo_audit_logs') >= before.audit);
  engine.start();
});
