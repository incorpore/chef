'use strict';
/**
 * Registro de fornecedores — modo integrado (o Chef pede a geração a um fornecedor configurado).
 *
 * Adaptador implementado e testado: http_generico — qualquer API compatível com o contrato abaixo (serviço próprio,
 * gerador local, ponte para ComfyUI/OpenAI/Google mantida pelo administrador etc.):
 *
 *   POST {endpoint}  JSON { prompt, prompt_negativo, largura, altura, formato, referencia, callback_url? }
 *     → 200 { imagem_base64 | imagem_url }            (síncrono)  ou
 *     → 200/202 { id }                                 (assíncrono: o Chef consulta ou espera o webhook)
 *   GET  {endpoint_consulta com {id}}
 *     → { status: "pendente" | "concluido" | "falhou", imagem_base64? , imagem_url?, erro? }
 *   Webhook: POST /api/v1/producao-fotos/fornecedores/{id}/webhook
 *     cabeçalhos X-Chef-Timestamp (segundos) e X-Chef-Assinatura = hex(HMAC-SHA256(segredo, `${timestamp}.${corpo}`))
 *     corpo { id | referencia, status, imagem_base64?, imagem_url? }
 *
 * Segurança: credencial lida de variável de ambiente (nunca do banco nem dos logs); endpoints https; rede interna
 * bloqueada na CONEXÃO (proteção contra DNS rebinding), salvo "permitir_rede_local" ligado pelo administrador para
 * geradores locais; resposta limitada em tamanho; imagem por URL baixada pelo mesmo serviço protegido do recebimento.
 * Resultado incerto (queda, timeout, 5xx depois do envio) vira "generation_unknown": a autorização continua contada.
 */
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const dnsCb = require('node:dns');
const db = require('./db');
const prod = require('./photoprod');
const pcfg = require('./photoconfig');

const I = prod._internals;
const { err, sql, iso, audit, move, setAttempt, getJob, getAttempt } = I;
const MAX_RESPONSE = 40 * 1024 * 1024;

function safeLookup(allowPrivate) {
  return (hostname, options, cb) => {
    dnsCb.lookup(hostname, { ...options, all: true }, (e, addrs) => {
      if (e) return cb(e);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: options.family }];
      if (!allowPrivate && list.some((a) => require('./importer').isPrivateIp(a.address))) return cb(Object.assign(new Error('Endereço interno bloqueado'), { code: 'EBLOCKED' }));
      return options.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });
  };
}
/** Requisição ao fornecedor (JSON), com timeout, limite de tamanho e bloqueio de rede interna. */
function call(prov, url, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(Object.assign(new Error('endpoint inválido'), { code: 'endpoint_invalido', permanent: true })); }
    if (u.protocol !== 'https:' && !(prov.allow_private_network && u.protocol === 'http:')) return reject(Object.assign(new Error('endpoint precisa ser https'), { code: 'endpoint_nao_https', permanent: true }));
    const headers = { accept: 'application/json', 'user-agent': 'Chef-PhotoEngine/2' };
    const secret = prov.credential_env ? process.env[prov.credential_env] : '';
    if (prov.credential_env && !secret) return reject(Object.assign(new Error(`variável ${prov.credential_env} não definida no servidor`), { code: 'credencial_ausente', permanent: true }));
    if (secret) headers.authorization = `Bearer ${secret}`;
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = data.length; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method, headers, lookup: safeLookup(!!prov.allow_private_network), timeout: Math.max(1, prov.timeout_s) * 1000 }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > MAX_RESPONSE) { req.destroy(Object.assign(new Error('resposta grande demais'), { code: 'resposta_grande' })); } else chunks.push(c); });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : {}; } catch { json = null; }
        resolve({ status: res.statusCode, json, sent: true });
      });
      res.on('error', (e) => reject(Object.assign(e, { sent: true })));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('tempo esgotado'), { code: 'timeout' })));
    req.on('error', (e) => reject(Object.assign(e, { code: e.code === 'EBLOCKED' ? 'endereco_bloqueado' : e.code || 'falha_rede', sent: req.reusedSocket || !!req.socket?.bytesWritten, permanent: e.code === 'EBLOCKED' })));
    if (data) req.write(data);
    req.end();
  });
}

const systemUser = () => db.get().prepare("SELECT id, email, role FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();

/** Persiste a imagem vinda do fornecedor e a vincula à tentativa (fica aguardando avaliação; nada é inventado). */
async function ingest(prov, op, payload, actor) {
  const xfer = require('./imgxfer');
  const user = systemUser();
  if (!user) throw Object.assign(new Error('nenhum administrador para guardar o arquivo'), { code: 'sem_administrador', permanent: true });
  let buffer;
  let host = '';
  if (payload.imagem_base64) buffer = xfer.decodeBase64(payload.imagem_base64).buffer;
  else if (payload.imagem_url) ({ buffer, host } = await xfer.fetchUrl(String(payload.imagem_url)));
  else throw Object.assign(new Error('resposta sem imagem'), { code: 'resposta_sem_imagem' });
  const file = await xfer.validateImage(buffer);
  const { row } = xfer.store(user, file, { source: 'fornecedor', host, name: `${prov.id}-${op.attempt_id}`, origin: { autenticacao: 'fornecedor', fornecedor: prov.id }, key: null });
  const engine = require('./photoengine');
  const d = db.get();
  const at = getAttempt(d, op.attempt_id);
  const job = getJob(d, op.job_id);
  const info = await engine.attachFile({ user, label: actor }, { arquivo_id: row.id }, { job, at, actor });
  return info;
}

function markUnknown(d, op, actor, why) {
  db.tx(() => {
    const at = getAttempt(d, op.attempt_id);
    const job = getJob(d, op.job_id);
    if (at && ['authorized', 'generating'].includes(at.state)) setAttempt(d, at.id, { state: 'unknown', error_code: 'resultado_desconhecido', rejection_reason: String(why).slice(0, 200), outcome: 'desconhecido' }); // continua contando até ser reconciliado
    if (job && ['generation_authorized', 'generating'].includes(job.state)) move(d, job, job.attempts >= I.maxAttempts() ? 'failed' : 'retry_wait', { actor, attempt: op.attempt_id, detail: `resultado desconhecido no fornecedor: ${why}`, set: { next_attempt_at: sql(I.backoffMs(job.attempts)), last_error: 'resultado_desconhecido' } });
  }, { immediate: true });
}
/**
 * Falha da geração integrada. notStarted = o PRÓPRIO Chef comprovou que o pedido não saiu ou foi recusado na submissão
 * (evidência verificada, não declaração): a capacidade volta conforme a política da integração. A falha conta só
 * para o circuit breaker desta integração.
 */
function markFailed(d, op, actor, code, why, { notStarted = false } = {}) {
  db.tx(() => {
    const at = getAttempt(d, op.attempt_id);
    if (at && ['authorized', 'generating'].includes(at.state)) {
      setAttempt(d, at.id, { state: 'failed', error_code: code, rejection_reason: String(why).slice(0, 200), outcome: notStarted ? 'nao_iniciada' : 'falha' });
      if (notStarted) require('./photopolicy').notStarted(d, getAttempt(d, at.id), { verificado: true, motivo: `${code}: ${why}`, actor });
    }
    const job = getJob(d, op.job_id);
    if (job && ['generation_authorized', 'generating'].includes(job.state)) move(d, job, job.attempts >= I.maxAttempts() ? 'failed' : 'retry_wait', { actor, attempt: op.attempt_id, detail: `${code}: ${why}`, set: { next_attempt_at: sql(I.backoffMs(job.attempts)), last_error: code } });
    I.techFailure(d, notStarted && !/nao_iniciad/i.test(code) ? `${code}_nao_iniciada` : code, actor, op.provider_id);
  }, { immediate: true });
}

/** Execução de uma operação "gerar" pelo worker (envio, consulta, recebimento). */
async function runGenerate(d, op, { finishOp, actor }) {
  const prov = d.prepare('SELECT * FROM photo_providers WHERE id = ?').get(op.provider_id);
  const at = getAttempt(d, op.attempt_id);
  const job = getJob(d, op.job_id);
  if (!prov || !at || !job) return finishOp(d, op, 'failed', { code: 'dados_ausentes', message: 'fornecedor, tentativa ou trabalho não existe' });
  if (!['authorized', 'generating'].includes(at.state)) return finishOp(d, op, at.state === 'generated' ? 'done' : 'cancelled', { code: at.state === 'generated' ? '' : `tentativa_${at.state}`, message: `tentativa em ${at.state}`, result: { estado: at.state } });
  const conf = pcfg.get();
  const retry = (ms) => finishOp(d, op, 'waiting_provider', { retryMs: ms });
  const handle = async (payload) => {
    if (payload && (payload.imagem_base64 || payload.imagem_url)) {
      try {
        const info = await ingest(prov, op, payload, actor);
        return finishOp(d, op, 'done', { result: { estado: 'awaiting_review', arquivo: info } });
      } catch (e) {
        // A geração aconteceu, mas a imagem não pôde ser recebida/validada: não é publicada e não devolve saldo
        markFailed(d, op, actor, e.code || 'imagem_invalida', e.message);
        return finishOp(d, op, 'failed', { code: e.code || 'imagem_invalida', message: e.message });
      }
    }
    return null;
  };
  try {
    if (!op.external_id) {
      if (at.state === 'generating') { // já tinha enviado antes de uma queda: não reenvia (seria uma segunda geração)
        markUnknown(d, op, actor, 'o servidor caiu depois de enviar o pedido e o fornecedor não devolveu identificador');
        return finishOp(d, op, 'failed', { code: 'generation_unknown', message: 'resultado desconhecido (nenhuma nova geração foi pedida)' });
      }
      db.tx(() => {
        setAttempt(d, at.id, { state: 'generating' });
        const j = getJob(d, job.id);
        if (j.state === 'generation_authorized') move(d, j, 'generating', { actor, attempt: at.id, detail: `pedido enviado ao fornecedor ${prov.id}` });
        d.prepare('UPDATE photo_jobs SET reserved_until = ? WHERE id = ?').run(sql(conf.autorizacao_minutos * 60e3), job.id);
      }, { immediate: true });
      const rec = require('./recipes').getById(job.recipe_id);
      const { prompt, prompt_negativo } = require('./photoengine').buildPrompt(rec || { title: job.recipe_title, ingredients: [], steps: [] });
      const params = JSON.parse(prov.params || '{}');
      const base = (process.env.BASE_URL || '').replace(/\/$/, '');
      let res;
      try {
        res = await call(prov, prov.endpoint, { method: 'POST', body: { ...params, prompt, prompt_negativo, largura: prov.width, altura: prov.height, formato: 'png', referencia: at.id, ...(prov.supports_callback && base ? { callback_url: `${base}/api/v1/producao-fotos/fornecedores/${prov.id}/webhook` } : {}) } });
      } catch (e) {
        if (e.permanent || e.sent === false) { markFailed(d, op, actor, e.code || 'falha_rede', e.message, { notStarted: true }); return finishOp(d, op, 'failed', { code: e.code || 'falha_rede', message: e.message }); }
        db.tx(() => setAttempt(d, at.id, { request_sent_at: sql() }));
        markUnknown(d, op, actor, `${e.code || 'falha_rede'}: ${e.message}`);
        return finishOp(d, op, 'failed', { code: 'generation_unknown', message: `${e.code}: ${e.message}` });
      }
      db.tx(() => setAttempt(d, at.id, { request_sent_at: sql(), ...(res.status < 400 ? { started_at: sql() } : {}) }));
      if (res.status >= 500) { markUnknown(d, op, actor, `HTTP ${res.status}`); return finishOp(d, op, 'failed', { code: 'generation_unknown', message: `HTTP ${res.status} depois do envio` }); }
      if (res.status >= 400) { markFailed(d, op, actor, `http_${res.status}`, `fornecedor recusou o pedido na submissão (HTTP ${res.status})`, { notStarted: true }); return finishOp(d, op, 'failed', { code: `http_${res.status}`, message: 'fornecedor recusou o pedido' }); }
      if (!res.json) { markFailed(d, op, actor, `http_${res.status}`, `resposta sem JSON (HTTP ${res.status})`); return finishOp(d, op, 'failed', { code: `http_${res.status}`, message: 'fornecedor recusou o pedido' }); }
      const done = await handle(res.json);
      if (done !== null) return done;
      if (!res.json.id) { markUnknown(d, op, actor, 'resposta sem imagem e sem id'); return finishOp(d, op, 'failed', { code: 'generation_unknown', message: 'resposta sem imagem e sem identificador' }); }
      db.tx(() => I.setAttempt(d, at.id, { file_id: `ext:${String(res.json.id).slice(0, 120)}` }));
      d.prepare('UPDATE photo_operations SET external_id = ? WHERE id = ?').run(String(res.json.id).slice(0, 200), op.id);
      return retry(3000);
    }
    // Já enviado: consulta (polling) ou espera o webhook, com limite de consultas sem progresso e backoff
    const polls = op.polls + 1;
    d.prepare('UPDATE photo_operations SET polls = ? WHERE id = ?').run(polls, op.id);
    if (polls > conf.consultas_sem_progresso) { markUnknown(d, op, actor, `${polls - 1} consultas sem resultado`); return finishOp(d, op, 'failed', { code: 'generation_unknown', message: 'sem resultado do fornecedor dentro do limite de consultas' }); }
    const wait = Math.min(5 * 60e3, 3000 * 1.5 ** Math.min(polls, 12));
    if (!prov.supports_polling || !prov.poll_endpoint) return retry(wait); // aguarda o webhook
    let res;
    try { res = await call(prov, prov.poll_endpoint.replace('{id}', encodeURIComponent(op.external_id))); } catch (e) { return e.permanent ? finishOp(d, op, 'failed', { code: e.code, message: e.message }) : retry(wait); }
    if (res.status >= 500 || !res.json) return retry(wait); // HTTP 500 / falha temporária na CONSULTA não muda o resultado
    const st = String(res.json.status || '').toLowerCase();
    if (['falhou', 'failed', 'erro', 'error'].includes(st)) { markFailed(d, op, actor, 'falha_fornecedor', String(res.json.erro || res.json.error || 'falhou').slice(0, 150)); return finishOp(d, op, 'failed', { code: 'falha_fornecedor', message: 'o fornecedor informou falha' }); }
    const done = await handle(res.json);
    if (done !== null) return done;
    return retry(wait);
  } catch (e) {
    throw e;
  }
}

/** Modo integrado: reserva + autorização + operação "gerar" para o worker. */
function startIntegrated(ctx, a = {}) {
  const engine = require('./photoengine');
  const key = I.needKey(a.idempotency_key);
  const d = db.get();
  const prov = d.prepare('SELECT * FROM photo_providers WHERE id = ?').get(String(a.fornecedor || ''));
  if (!prov) throw err(404, 'fornecedor_inexistente', 'Fornecedor não cadastrado');
  if (prov.mode !== 'integrado' || !engine.INTEGRATED_KINDS.includes(prov.kind)) throw err(409, 'fornecedor_sem_integracao', `O fornecedor ${prov.id} não tem integração direta; use o modo externo`);
  const same = d.prepare("SELECT * FROM photo_operations WHERE kind = 'gerar' AND idempotency_key = ?").get(key);
  if (same) return { status: 'ok', idempotente: true, operacao_id: same.id, trabalho_id: same.job_id, tentativa_id: same.attempt_id };
  const t = engine.nextTask(ctx, { idempotency_key: `${key}:tarefa`, fornecedor: prov.id });
  engine.authorize(ctx, { trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, fornecedor: prov.id, idempotency_key: `${key}:auth` });
  const id = I.newId('op');
  db.tx(() => {
    d.prepare("INSERT INTO photo_operations (id, kind, job_id, attempt_id, provider_id, state, idempotency_key, max_runs, requested_by, next_run_at, created_at, updated_at) VALUES (?, 'gerar', ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)")
      .run(id, t.trabalho_id, t.tentativa_id, prov.id, key, 1 + pcfg.get().consultas_sem_progresso, String(I.actorOf(ctx)).slice(0, 120), sql(), sql(), sql());
    audit(d, { job: t.trabalho_id, attempt: t.tentativa_id, event: 'geracao.enfileirada', detail: `operação ${id} no fornecedor ${prov.id}`, actor: I.actorOf(ctx) });
  }, { immediate: true });
  engine.kick();
  return { status: 'ok', operacao_id: id, trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, codigo_receita: t.codigo_receita, fornecedor: prov.id, observacao: 'O worker envia o pedido, acompanha o resultado e guarda a imagem; depois ela aguarda avaliação (registrar_avaliacao_imagem).' };
}

/** Webhook autenticado do fornecedor (HMAC + carimbo de tempo + proteção contra repetição). */
async function webhook(providerId, raw, { timestamp, signature }) {
  const d = db.get();
  const prov = d.prepare('SELECT * FROM photo_providers WHERE id = ?').get(String(providerId || ''));
  if (!prov || !prov.enabled || prov.mode !== 'integrado') throw err(404, 'fornecedor_inexistente', 'Fornecedor não encontrado');
  const secret = prov.webhook_secret_env ? process.env[prov.webhook_secret_env] : '';
  if (!secret) throw err(403, 'webhook_desativado', 'Webhook sem segredo configurado no servidor');
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) throw err(401, 'carimbo_invalido', 'X-Chef-Timestamp ausente ou fora da janela de 5 minutos');
  const expect = crypto.createHmac('sha256', secret).update(`${ts}.`).update(raw).digest();
  const got = Buffer.from(String(signature || ''), 'hex');
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) throw err(401, 'assinatura_invalida', 'Assinatura do webhook inválida');
  const replayKey = `webhook|${prov.id}|${String(signature).toLowerCase()}`;
  if (I.idemGet(d, 'webhook', replayKey)) throw err(409, 'repeticao', 'Webhook já processado (proteção contra repetição)');
  db.tx(() => I.idemSet(d, 'webhook', replayKey, { recebido_em: new Date().toISOString() }));
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { throw err(400, 'json_invalido', 'Corpo JSON inválido'); }
  const ref = String(body.id || body.referencia || '');
  const op = d.prepare(`SELECT * FROM photo_operations WHERE kind = 'gerar' AND provider_id = ? AND (external_id = ? OR attempt_id = ?) ORDER BY created_at DESC LIMIT 1`).get(prov.id, ref, ref);
  if (!op) throw err(404, 'operacao_inexistente', 'Nenhuma geração corresponde a esta referência');
  if (!['queued', 'running', 'waiting_provider', 'retry_wait'].includes(op.state)) return { status: 'ok', ignorado: true, estado_operacao: op.state };
  const actor = `webhook ${prov.id}`;
  const st = String(body.status || '').toLowerCase();
  const close = (state, cols = {}) => db.tx(() => { d.prepare('UPDATE photo_operations SET state = ?, lease_owner = \'\', lease_until = NULL, finished_at = ?, updated_at = ?, error_code = ?, error_message = ?, result = ? WHERE id = ?').run(state, sql(), sql(), cols.code || '', String(cols.message || '').slice(0, 300), cols.result ? JSON.stringify(cols.result) : '', op.id); audit(d, { job: op.job_id, attempt: op.attempt_id, event: `webhook.${state}`, detail: op.id, actor }); }, { immediate: true });
  if (['falhou', 'failed', 'erro', 'error'].includes(st)) { markFailed(d, op, actor, 'falha_fornecedor', String(body.erro || body.error || 'falhou').slice(0, 150)); close('failed', { code: 'falha_fornecedor', message: 'o fornecedor informou falha' }); return { status: 'ok', estado: 'failed' }; }
  if (!body.imagem_base64 && !body.imagem_url) return { status: 'ok', estado: 'aguardando', observacao: 'sem imagem ainda' };
  try {
    const info = await ingest(prov, op, body, actor); // bytes persistidos imediatamente
    close('done', { result: { estado: 'awaiting_review', arquivo: info } });
    return { status: 'ok', estado: 'awaiting_review', sha256: info.sha256 };
  } catch (e) {
    markFailed(d, op, actor, e.code || 'imagem_invalida', e.message);
    close('failed', { code: e.code || 'imagem_invalida', message: e.message });
    throw err(422, e.code || 'imagem_invalida', e.message);
  }
}

module.exports = { runGenerate, startIntegrated, webhook, call };
