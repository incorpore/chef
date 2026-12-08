'use strict';
/**
 * Background Processing Worker + Persistent Job Queue (tabela photo_operations).
 *
 * - Operações: publicar (imagem aprovada → WebP com marca-d'água → capa), gerar (modo integrado) e consultar (polling do fornecedor).
 * - Cada operação tem chave de idempotência única, lease (posse temporária) com heartbeat, tentativas com backoff e prazo.
 * - Roda dentro do servidor (sem Redis, sem GPU): um laço leve que processa UMA operação por vez.
 * - Depois de reiniciar o servidor/container, operações "running" do processo anterior voltam para a fila
 *   (lease do mesmo host é liberado na hora; de outro host, quando o lease vencer).
 * - Funciona com o cliente MCP desconectado: tudo o que precisa (arquivo original, avaliação, autorização) já está no servidor.
 * - Manutenção periódica: reconciliação do controlador, integridade dos originais guardados, limpeza de temporários.
 */
const os = require('node:os');
const crypto = require('node:crypto');
const db = require('./db');
const P = require('./photoprod');
const I = P._internal;

const LEASE_S = 120;
const HEARTBEAT_S = 30;
const TICK_MS = Number(process.env.PHOTO_WORKER_TICK_MS) || 2000;
const MAINT_MS = 60e3;
const OWNER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
const NON_RETRY = ['capa_existente', 'receita_indisponivel', 'receita_alterada', 'imagem_repetida', 'proporcao_invalida', 'imagem_corrompida', 'sem_aprovacao', 'estado_invalido', 'tentativa_inexistente', 'arquivo_necessario'];

let timer = null;
let maint = null;
let busy = null;
let lastMaint = 0;

const sql = (ms = 0) => I.sql(ms);
const opId = () => `op_${crypto.randomBytes(9).toString('hex')}`;

/** Enfileira (idempotente pela chave). Uma operação que falhou pode ser re-enfileirada explicitamente (retry). */
function enqueue(d, { kind, jobId = '', attemptId = '', providerId = '', key, actor = 'sistema', maxTries = 5, payload = {}, delayS = 0, deadlineS = 0, retry = null }) {
  const cur = d.prepare('SELECT * FROM photo_operations WHERE idempotency_key = ?').get(key);
  if (cur && !(retry && ['failed', 'cancelled'].includes(cur.state))) return cur;
  if (cur) {
    d.prepare("UPDATE photo_operations SET state = 'queued', tries = 0, error_code = '', error_message = '', next_run_at = ?, lease_owner = '', lease_until = NULL, finished_at = NULL, updated_at = ? WHERE id = ?").run(sql(delayS * 1000), sql(), cur.id);
    I.audit(d, { job: jobId, attempt: attemptId, event: 'operacao.reenfileirada', detail: `${cur.id} (${kind})`, actor });
    return d.prepare('SELECT * FROM photo_operations WHERE id = ?').get(cur.id);
  }
  const id = opId();
  d.prepare('INSERT INTO photo_operations (id, kind, job_id, attempt_id, provider_id, idempotency_key, state, payload, max_tries, next_run_at, deadline_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, kind, jobId, attemptId, providerId, key, 'queued', JSON.stringify(payload), maxTries, sql(delayS * 1000), deadlineS ? sql(deadlineS * 1000) : null, String(actor).slice(0, 120), sql(), sql());
  I.audit(d, { job: jobId, attempt: attemptId, event: 'operacao.enfileirada', detail: `${id} (${kind})`, actor });
  return d.prepare('SELECT * FROM photo_operations WHERE id = ?').get(id);
}

/** Posse atômica da próxima operação vencida (ou com lease expirado). */
function claim(d) {
  return db.tx(() => {
    const now = sql();
    const op = d.prepare(`SELECT * FROM photo_operations WHERE (state IN ('queued', 'retry_wait') AND next_run_at <= ?) OR (state = 'running' AND lease_until < ?) ORDER BY next_run_at, created_at LIMIT 1`).get(now, now);
    if (!op) return null;
    const n = d.prepare("UPDATE photo_operations SET state = 'running', lease_owner = ?, lease_until = ?, heartbeat_at = ?, tries = tries + 1, updated_at = ? WHERE id = ? AND state = ? AND (lease_until IS NULL OR lease_until < ? OR state != 'running')")
      .run(OWNER, sql(LEASE_S * 1000), now, now, op.id, op.state, now).changes;
    return n ? d.prepare('SELECT * FROM photo_operations WHERE id = ?').get(op.id) : null;
  }, { immediate: true });
}
function finish(d, op, state, { result = null, code = '', message = '', retryInS = 0 } = {}) {
  db.tx(() => {
    const cur = d.prepare('SELECT lease_owner, state FROM photo_operations WHERE id = ?').get(op.id);
    if (cur.state !== 'running' || cur.lease_owner !== OWNER) return; // perdeu o lease (outro processo assumiu)
    d.prepare(`UPDATE photo_operations SET state = ?, result = COALESCE(?, result), error_code = ?, error_message = ?, lease_owner = '', lease_until = NULL, next_run_at = ?, finished_at = ?, updated_at = ? WHERE id = ?`)
      .run(state, result === null ? null : JSON.stringify(result).slice(0, 4000), String(code).slice(0, 60), require('./mcplog').redact(String(message)).slice(0, 300), sql(retryInS * 1000), ['done', 'failed', 'cancelled'].includes(state) ? sql() : null, sql(), op.id);
    if (state !== 'retry_wait' && state !== 'queued') I.audit(d, { job: op.job_id, attempt: op.attempt_id, event: `operacao.${state === 'done' ? 'concluida' : state === 'failed' ? 'falhou' : state}`, detail: `${op.id} (${op.kind})${code ? ` ${code}` : ''}`, actor: 'worker' });
    d.prepare(`UPDATE photo_worker SET processed = processed + 1, failures = failures + ?, last_error = CASE WHEN ? != '' THEN ? ELSE last_error END WHERE id = 1`).run(state === 'failed' ? 1 : 0, code, `${sql()} ${op.kind}: ${code}`.slice(0, 200));
  }, { immediate: true });
}
const backoffS = (tries) => Math.min(3600, 15 * 2 ** Math.max(0, tries - 1));

// ---------------------------------------------------------------- execução
const HANDLERS = {
  async publicar(d, op) {
    const E = require('./photoengine');
    const r = await E.publishStored(op.attempt_id, 'worker');
    if (r.done) return finish(d, op, 'done', { result: r.done });
    if (r.wait) return finish(d, op, 'retry_wait', { code: r.wait, message: 'Produção pausada: a publicação espera a retomada', retryInS: 60 });
    const e = r.fatal || r.error;
    const code = e.code || 'erro';
    const final = r.fatal || NON_RETRY.includes(code) || e.reject || op.tries >= op.max_tries;
    if (!final) return finish(d, op, 'retry_wait', { code, message: e.message, retryInS: backoffS(op.tries) });
    // Falha definitiva: a imagem aprovada continua guardada; o trabalho vai para revisão manual se ainda estiver aprovado
    db.tx(() => {
      const job = I.getJob(d, op.job_id);
      if (job?.state === 'approved') I.move(d, job, 'manual_review', { actor: 'worker', attempt: op.attempt_id, detail: `publicação falhou ${op.tries}× (${code}): revisão manual; a imagem aprovada foi preservada`, set: { last_error: code } });
    }, { immediate: true });
    return finish(d, op, 'failed', { code, message: e.message });
  },

  async gerar(d, op) {
    const Prov = require('./photoproviders');
    const E = require('./photoengine');
    const at = I.getAttempt(d, op.attempt_id);
    if (!at || at.state !== 'authorized') return finish(d, op, 'done', { result: { observacao: `nada a fazer (tentativa ${at?.state || 'inexistente'})` } });
    const p = Prov.get(op.provider_id);
    const job = I.getJob(d, at.job_id);
    const rec = require('./recipes').getById(job.recipe_id);
    const gp = I.generationPrompt(rec || { title: job.recipe_title });
    const timeoutMs = Math.max(1, p?.config.timeout_s || 120) * 1000;
    let r;
    try {
      Prov.assertUsable(p, 'integrado');
      db.tx(() => {
        I.setAttempt(d, at.id, { state: 'generating' });
        if (job.state === 'generation_authorized') I.move(d, job, 'generating', { actor: `fornecedor:${p.id}`, attempt: at.id, detail: 'pedido enviado ao fornecedor' });
      }, { immediate: true });
      const base = require('./config').baseUrl || '';
      r = await Prov.ADAPTERS[p.kind].generate({ prompt: gp.prompt, negative: gp.prompt_negativo, provider: p, secret: Prov.secretOf(p.id), timeoutMs, callbackUrl: base ? `${base}/api/v1/producao-fotos/webhook/${p.id}` : '' });
    } catch (e) {
      return genFailed(d, op, at, e, p);
    }
    if (r.externalId) {
      db.tx(() => {
        I.setAttempt(d, at.id, { external_ref: r.externalId });
        enqueue(d, { kind: 'consultar', jobId: job.id, attemptId: at.id, providerId: p.id, key: `poll_${at.id}`, actor: 'worker', maxTries: 100000, delayS: r.pollAfterS || 10, deadlineS: Math.max(600, (p.config.timeout_s || 120) * 5) });
      }, { immediate: true });
      return finish(d, op, 'done', { result: { pedido_fornecedor: r.externalId, acompanhamento: p.config.callback ? 'webhook + consulta' : 'consulta' } });
    }
    try {
      const buf = await Prov.materialize(r.image, p, Prov.secretOf(p.id), timeoutMs);
      const out = await E.ingestProviderImage(at.id, buf, p.id);
      return finish(d, op, 'done', { result: { sha256: out.sha256, estado_universal: out.estado_universal } });
    } catch (e) { return genFailed(d, op, at, e, p, true); }
  },

  async consultar(d, op) {
    const Prov = require('./photoproviders');
    const E = require('./photoengine');
    const at = I.getAttempt(d, op.attempt_id);
    if (!at || !['generating', 'authorized'].includes(at.state)) return finish(d, op, 'done', { result: { observacao: `nada a consultar (tentativa ${at?.state || 'inexistente'})` } });
    const p = Prov.get(op.provider_id);
    if (op.deadline_at && op.deadline_at < sql()) return genFailed(d, op, at, I.err(424, 'consulta_expirada', 'O fornecedor não entregou a imagem dentro do prazo (resultado desconhecido)', { enviado: true }), p);
    let r;
    try { r = await Prov.ADAPTERS[p.kind].poll({ externalId: at.external_ref, provider: p, secret: Prov.secretOf(p.id), timeoutMs: (p.config.timeout_s || 120) * 1000 }); } catch (e) {
      return finish(d, op, 'retry_wait', { code: e.code || 'consulta_falhou', message: e.message, retryInS: Math.max(10, p.config.intervalo_consulta_s || 10) });
    }
    if (r.pending) return finish(d, op, 'retry_wait', { retryInS: Math.max(2, p.config.intervalo_consulta_s || 10) });
    if (r.failed) return genFailed(d, op, at, I.err(424, 'fornecedor_recusou', r.failed, { enviado: true, explicito: true }), p);
    try {
      const buf = await Prov.materialize(r.image, p, Prov.secretOf(p.id), 60e3);
      const out = await E.ingestProviderImage(at.id, buf, p.id);
      return finish(d, op, 'done', { result: { sha256: out.sha256, estado_universal: out.estado_universal } });
    } catch (e) { return genFailed(d, op, at, e, p, true); }
  },
};

/**
 * Falha na geração integrada. Nunca repete a geração (uma por autorização) e nunca devolve saldo.
 * Pedido que NÃO chegou ao fornecedor (conexão recusada/DNS) = falha; chegou e não sabemos o resultado = desconhecido.
 */
function genFailed(d, op, at, e, p, afterImage = false) {
  const sent = e.extra?.enviado !== false;
  const code = e.code || 'falha_geracao';
  db.tx(() => {
    const job = I.getJob(d, at.job_id);
    const cur = I.getAttempt(d, at.id);
    if (!['authorized', 'generating'].includes(cur.state)) return;
    // Sem resposta conclusiva depois do envio (tempo esgotado, rede caiu, erro 5xx, prazo de consulta) = resultado desconhecido
    const unknown = sent && !afterImage && !e.extra?.explicito && ['fornecedor_timeout', 'consulta_expirada', 'fornecedor_falhou', 'fornecedor_erro_servidor'].includes(code);
    I.setAttempt(d, at.id, { state: unknown ? 'unknown' : 'failed', error_code: code, rejection_reason: String(e.message).slice(0, 300) });
    if (I.ACTIVE.includes(job.state)) {
      const final = job.attempts >= P.limits(d).max_tentativas;
      I.move(d, job, final ? 'failed' : 'retry_wait', { actor: `fornecedor:${p?.id || '?'}`, attempt: at.id, detail: `${code}: ${e.message}`.slice(0, 300), set: { next_attempt_at: I.sql(I.backoffMs(job.attempts)), last_error: code } });
    }
    I.techFailure(d, code, `fornecedor:${p?.id || '?'}`);
  }, { immediate: true });
  return finish(d, op, 'failed', { code, message: e.message });
}

async function runOne() {
  const d = db.get();
  const op = claim(d);
  if (!op) return false;
  const hb = setInterval(() => {
    try { d.prepare("UPDATE photo_operations SET lease_until = ?, heartbeat_at = ? WHERE id = ? AND lease_owner = ? AND state = 'running'").run(sql(LEASE_S * 1000), sql(), op.id, OWNER); } catch { /* próximo */ }
  }, HEARTBEAT_S * 1000);
  hb.unref?.();
  try {
    const h = HANDLERS[op.kind];
    if (!h) await finish(d, op, 'failed', { code: 'tipo_desconhecido', message: op.kind });
    else await h(d, op);
  } catch (e) {
    console.error(`[fotos/worker] ${op.kind} ${op.id}: ${require('./mcplog').redact(String(e.message)).slice(0, 200)}`);
    try { finish(d, op, op.tries >= op.max_tries ? 'failed' : 'retry_wait', { code: e.code || 'erro_interno', message: e.message, retryInS: backoffS(op.tries) }); } catch { /* lease expira e outra rodada retoma */ }
  } finally { clearInterval(hb); }
  return true;
}

/** Processa o que estiver vencido (até `max` operações). Seguro chamar de qualquer lugar: só um ciclo por vez. */
async function kick({ max = 20 } = {}) {
  while (busy) await busy.catch(() => {}); // um ciclo por vez; quem chega espera o ciclo atual e depois roda o seu
  busy = (async () => {
    let n = 0;
    try {
      beat();
      while (n < max && await runOne()) n++;
    } catch (e) { console.error('[fotos/worker]', e.message); }
    if (Date.now() - lastMaint > MAINT_MS) await maintenance().catch((e) => console.error('[fotos/worker] manutenção:', e.message));
    return n;
  })();
  try { return await busy; } finally { busy = null; }
}
function beat() {
  try { db.get().prepare('UPDATE photo_worker SET owner = ?, heartbeat_at = ? WHERE id = 1').run(OWNER, sql()); } catch { /* tabela ainda não existe */ }
}

/** Manutenção: reconciliação, integridade dos originais guardados e limpeza (não publica nada sozinho). */
async function maintenance() {
  lastMaint = Date.now();
  const out = { recuperacao: null, originais_verificados: 0, originais_perdidos: 0 };
  try { out.recuperacao = I.recover({ actor: 'worker' }); } catch (e) { out.erro = e.message; }
  const d = db.get();
  // Imagem "recebida" sem bytes íntegros não pode ser apresentada como disponível
  for (const j of d.prepare("SELECT * FROM photo_jobs WHERE state IN ('generated', 'approved')").all()) {
    const at = d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(j.id);
    if (!at?.file_sha256) continue;
    out.originais_verificados++;
    const f = await I.loadOriginal(at).catch(() => null);
    if (f) continue;
    out.originais_perdidos++;
    db.tx(() => {
      const job = I.getJob(d, j.id);
      if (!['generated', 'approved'].includes(job.state)) return;
      I.setAttempt(d, at.id, { file_sha256: '', error_code: 'arquivo_perdido' });
      I.move(d, job, 'manual_review', { actor: 'worker', attempt: at.id, detail: 'o arquivo guardado sumiu ou não confere com o SHA-256: reenvie a mesma imagem (entregar_fotografia) ou decida no painel', set: { last_error: 'arquivo_perdido' } });
    }, { immediate: true });
  }
  try { require('./imgxfer').sweep(); } catch { /* limpeza opcional */ }
  try { await autoIntegrated(); } catch (e) { out.integrado = e.code || e.message; }
  return out;
}

/** Modo integrado automático (desligado por padrão): usa o fornecedor escolhido quando houver saldo e nenhuma geração em curso. */
async function autoIntegrated() {
  const d = db.get();
  let cfg = {};
  try { cfg = JSON.parse(d.prepare('SELECT data FROM photo_limits WHERE id = 1').get()?.data || '{}'); } catch { return; }
  if (!cfg.automatico_fornecedor) return;
  if (d.prepare("SELECT 1 FROM photo_operations WHERE kind IN ('gerar', 'consultar') AND state IN ('queued', 'running', 'retry_wait')").get()) return;
  const u = require('./photoengine').systemUser();
  if (!u) return;
  const hour = new Date(I._test.now()).toISOString().slice(0, 13);
  const n = d.prepare("SELECT COUNT(*) n FROM photo_operations WHERE kind = 'gerar' AND created_at >= ?").get(sql(-3600e3)).n;
  try { require('./photoengine').integratedGenerate({ user: u, label: 'automático' }, { fornecedor: cfg.automatico_fornecedor, idempotency_key: `auto-${cfg.automatico_fornecedor}-${hour}-${n}` }); } catch (e) {
    if (!['limite_janela', 'limite_fornecedor', 'execucao_ativa', 'sem_trabalho', 'producao_pausada', 'pausa_por_falhas', 'intervalo_minimo', 'orcamento_diario', 'orcamento_mensal'].includes(e.code)) throw e;
  }
}

/** Reconciliação explícita: leases vencidos voltam para a fila, operações de trabalhos já resolvidos são encerradas. */
async function reconcile(actor = 'reconciliação') {
  const d = db.get();
  const out = { leases_liberados: 0, operacoes_encerradas: 0, operacoes_processadas: 0, aprovadas_sem_pedido: [] };
  db.tx(() => {
    out.leases_liberados = d.prepare("UPDATE photo_operations SET state = 'queued', lease_owner = '', lease_until = NULL, next_run_at = ?, updated_at = ? WHERE state = 'running' AND lease_until < ?").run(sql(), sql(), sql()).changes;
    for (const op of d.prepare("SELECT o.*, j.state jstate FROM photo_operations o JOIN photo_jobs j ON j.id = o.job_id WHERE o.state IN ('queued', 'retry_wait') AND j.state IN ('completed', 'skipped', 'failed')").all()) {
      d.prepare("UPDATE photo_operations SET state = ?, error_code = ?, finished_at = ?, updated_at = ? WHERE id = ?").run(op.jstate === 'completed' ? 'done' : 'cancelled', op.jstate === 'completed' ? '' : `trabalho_${op.jstate}`, sql(), sql(), op.id);
      I.audit(d, { job: op.job_id, attempt: op.attempt_id, event: 'operacao.reconciliada', detail: `${op.id}: trabalho ${op.jstate}`, actor });
      out.operacoes_encerradas++;
    }
  }, { immediate: true });
  out.manutencao = await maintenance();
  out.operacoes_processadas = await kick();
  for (const j of d.prepare("SELECT j.id, j.recipe_code, a.id aid FROM photo_jobs j JOIN photo_generation_attempts a ON a.job_id = j.id AND a.state = 'approved' WHERE j.state = 'approved' AND NOT EXISTS (SELECT 1 FROM photo_operations o WHERE o.job_id = j.id AND o.state IN ('queued', 'running', 'retry_wait'))").all()) {
    out.aprovadas_sem_pedido.push({ trabalho_id: j.id, tentativa_id: j.aid, codigo_receita: j.recipe_code, acao: 'solicitar_publicacao_imagem' });
  }
  return out;
}

function state() {
  let w = {};
  try { w = db.get().prepare('SELECT * FROM photo_worker WHERE id = 1').get() || {}; } catch { /* sem tabela */ }
  return { ativo: !!timer, processo: OWNER, dono_registrado: w.owner || null, iniciado_em: I.iso(w.started_at), heartbeat_at: w.heartbeat_at || null, operacoes_processadas: w.processed || 0, falhas: w.failures || 0, ultimo_erro: w.last_error || null, lease_s: LEASE_S, intervalo_ms: TICK_MS };
}

/** Início com o servidor: libera leases deste host (reinício do container) e começa o laço. */
function start() {
  if (timer) return;
  try {
    const d = db.get();
    const host = `${os.hostname()}:`;
    db.tx(() => {
      const n = d.prepare("UPDATE photo_operations SET state = 'queued', lease_owner = '', lease_until = NULL, next_run_at = ?, updated_at = ? WHERE state = 'running' AND substr(lease_owner, 1, ?) = ?").run(sql(), sql(), host.length, host).changes;
      if (n) I.audit(d, { event: 'worker.retomada', detail: `${n} operação(ões) interrompida(s) pelo reinício voltaram para a fila`, actor: 'worker' });
      d.prepare('UPDATE photo_worker SET owner = ?, started_at = ?, heartbeat_at = ? WHERE id = 1').run(OWNER, sql(), sql());
    }, { immediate: true });
  } catch (e) { console.error('[fotos/worker] início:', e.message); }
  timer = setInterval(() => { kick().catch(() => {}); }, TICK_MS);
  timer.unref?.();
  setImmediate(() => kick().catch(() => {}));
}
/** Acorda o laço (só quando o worker está rodando neste processo; nos testes o acionamento é explícito). */
function nudge() { if (timer) setImmediate(() => kick().catch(() => {})); }
function stop() { if (timer) clearInterval(timer); timer = null; if (maint) clearInterval(maint); maint = null; }

module.exports = { enqueue, kick, nudge, reconcile, maintenance, start, stop, state, OWNER, _runOne: runOne };
