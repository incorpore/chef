'use strict';
/**
 * Controlador autônomo de produção fotográfica (v2).
 *
 * O servidor é a ÚNICA fonte de verdade: fila, reservas, autorizações, limites, avaliações e publicações ficam no banco.
 * O agente (ChatGPT com visão + gerador nativo de imagens) apenas segue o que o servidor autoriza:
 *
 *   solicitar_proxima_fotografia  → 1 receita, 1 autorização (token de uso único), reserva com prazo
 *   registrar_resultado_geracao   → gerada / falha / recusada pelo gerador / desconhecido (ou "gerando" = heartbeat)
 *   registrar_avaliacao_fotografica → notas (mín. 95/100, fidelidade confirmada, nenhuma rejeição obrigatória)
 *   publicar_fotografia_validada  → arquivo nativo (openai/fileParams) → validação, WebP, marca-d'água, publicação atômica
 *
 * Limite: no máximo LIMIT autorizações em qualquer janela móvel de WINDOW_H horas, contando TODAS as autorizações
 * (aprovadas, rejeitadas, interrompidas, com falha ou de resultado desconhecido). Nenhuma devolve saldo.
 * Gerações feitas direto no ChatGPT, fora deste fluxo, não chegam ao servidor e por isso não podem ser contadas.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const config = require('./config');

const LIMIT = 5;
const WINDOW_H = 6;
const RESERVE_MIN = Number(process.env.PHOTO_RESERVE_MINUTES) || 45;
const MAX_RESERVATION_H = 3; // heartbeats não estendem além disso (contado da autorização)
const MIN_SCORE = 95;
const MAX_REJECTIONS = 2; // reprovações visuais seguidas → revisão manual
const CIRCUIT_FAILURES = 3; // falhas técnicas seguidas → pausa temporária
const CIRCUIT_MIN = 60;
const MAX_ATTEMPTS = 4; // tentativas por receita antes de "failed"
const RECOVERY_GRACE_H = 24; // imagem gerada numa autorização que expirou ainda pode ser concluída (sem nova geração) por até 24 h
const SCORE_MAX = { fidelidade: 30, realismo: 25, texturas: 15, aparencia_apetitosa: 10, iluminacao: 10, composicao: 5, ausencia_artefatos: 5 };
const HARD_FAILS = { prato_incorreto: 'Prato incorreto', colagem: 'Colagem', montagem: 'Montagem', ingredientes_incompativeis: 'Ingredientes incompatíveis', imagem_repetida: 'Imagem repetida', texto_indesejado: 'Texto indesejado', artefatos_evidentes: 'Artefatos visuais evidentes' };

// Testes: relógio e pontos de falha injetáveis (nunca usados em produção)
const _test = { now: () => Date.now(), faults: {} };
const fault = (name) => { if (_test.faults[name]) { const f = _test.faults[name]; if (typeof f === 'function') f(); else throw Object.assign(new Error(`falha simulada: ${name}`), { code: name === 'banco' ? 'falha_banco' : name }); } };

/** Etapas em que um agente/fornecedor está "ocupando" a geração (contam na concorrência). Imagem já recebida não bloqueia nada. */
const GEN_STAGE = ['reserved', 'generation_authorized', 'generating'];
const LIMIT_DEFAULTS = {
  limite_global: LIMIT, janela_horas: WINDOW_H, // preservado: 5 autorizações em qualquer janela móvel de 6 h
  limite_por_conta: 0, // 0 = sem limite próprio (só o global)
  concorrencia: 1, // gerações simultâneas (reservadas/autorizadas/gerando)
  intervalo_minimo_min: 0,
  orcamento_diario_centavos: 0, orcamento_mensal_centavos: 0, // 0 = sem orçamento (só fornecedores gratuitos)
  max_tentativas: MAX_ATTEMPTS,
  espera_avaliacao_h: 72, // imagem recebida aguarda avaliação por até 72 h; depois vai para revisão manual (nunca é apagada)
};
/** Limites configuráveis (Painel → Produção de fotos). Sem configuração: os valores padrão acima. */
function limits(d = db.get()) {
  let saved = {};
  try { saved = JSON.parse(d.prepare('SELECT data FROM photo_limits WHERE id = 1').get()?.data || '{}'); } catch { /* tabela ainda não existe */ }
  const out = { ...LIMIT_DEFAULTS };
  for (const k of Object.keys(LIMIT_DEFAULTS)) if (Number.isFinite(saved[k]) && saved[k] >= 0) out[k] = saved[k];
  out.limite_global = Math.max(1, Math.floor(out.limite_global));
  out.janela_horas = Math.max(1, out.janela_horas);
  out.concorrencia = Math.max(1, Math.floor(out.concorrencia));
  out.max_tentativas = Math.max(1, Math.floor(out.max_tentativas));
  return out;
}
const ACTIVE = ['reserved', 'generation_authorized', 'generating', 'generated', 'validating', 'approved', 'uploading'];
const TERMINAL = ['completed', 'failed', 'skipped'];
const TRANSITIONS = {
  pending: ['reserved', 'skipped', 'blocked'],
  reserved: ['generation_authorized', 'pending', 'retry_wait', 'skipped', 'blocked'], // pending: reserva sem autorização liberada
  generation_authorized: ['generating', 'generated', 'retry_wait', 'skipped', 'failed', 'blocked'],
  generating: ['generated', 'retry_wait', 'skipped', 'failed', 'blocked'],
  generated: ['validating', 'retry_wait', 'skipped', 'blocked', 'manual_review'], // manual_review: imagem recebida aguardou avaliação além do prazo
  validating: ['approved', 'rejected', 'retry_wait', 'skipped'],
  approved: ['uploading', 'retry_wait', 'skipped', 'blocked', 'manual_review'],
  uploading: ['completed', 'approved', 'retry_wait', 'skipped', 'failed'],
  rejected: ['retry_wait', 'manual_review'],
  retry_wait: ['reserved', 'generated', 'approved', 'skipped', 'blocked', 'failed'], // generated/approved: retomada de tentativa expirada (sem nova geração)
  blocked: ['pending', 'skipped'],
  manual_review: ['pending', 'skipped', 'blocked', 'generated', 'approved'], // generated/approved: o administrador revisa a imagem guardada
  failed: ['pending'],
  skipped: [],
  completed: [],
};

// ---------------- utilidades ----------------
const err = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, extra: { codigo_erro: code, ...extra } });
const sql = (ms = 0) => new Date(_test.now() + ms).toISOString().replace('T', ' ').slice(0, 19); // UTC
const iso = (s) => (s ? `${s.replace(' ', 'T')}Z` : null);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const newId = (p) => `${p}_${crypto.randomBytes(9).toString('hex')}`;
const sameHash = (a, b) => { const x = Buffer.from(String(a || ''), 'hex'); const y = Buffer.from(String(b || ''), 'hex'); return x.length === 32 && y.length === 32 && crypto.timingSafeEqual(x, y); };
const actorOf = (ctx) => (ctx?.user ? `${ctx.user.email || `user:${ctx.user.id}`}` : ctx?.label || 'sistema');
const dirs = () => {
  const staging = path.join(config.dataDir, 'photo-staging');
  const originals = path.join(config.dataDir, 'photo-originals');
  for (const p of [staging, originals]) fs.mkdirSync(p, { recursive: true });
  return { staging, originals };
};

function audit(d, { job = null, attempt = null, event, from = null, to = null, detail = '', actor = 'sistema' }) {
  d.prepare('INSERT INTO photo_audit_logs (job_id, attempt_id, event, from_state, to_state, detail, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(job, attempt, event, from, to, String(detail).slice(0, 500), String(actor).slice(0, 120), sql());
}
/** Transição validada pelo servidor (máquina de estados). */
function move(d, job, to, { actor = 'sistema', detail = '', attempt = null, set = {} } = {}) {
  if (!TRANSITIONS[job.state]?.includes(to)) throw err(409, 'transicao_invalida', `Transição inválida: ${job.state} → ${to}`);
  const cols = { ...set, state: to, updated_at: sql() };
  if (to === 'completed') cols.completed_at = sql();
  if (!ACTIVE.includes(to)) Object.assign(cols, { reservation_token_hash: null, reserved_until: null, worker_id: cols.worker_id ?? '' });
  const keys = Object.keys(cols);
  const n = d.prepare(`UPDATE photo_jobs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND state = ?`).run(...keys.map((k) => cols[k]), job.id, job.state).changes;
  if (!n) throw err(409, 'concorrencia', 'O trabalho mudou de estado ao mesmo tempo; tente de novo');
  audit(d, { job: job.id, attempt, event: 'estado', from: job.state, to, detail, actor });
  const after = { ...job, ...cols };
  Object.assign(job, after);
  return job;
}
const setAttempt = (d, id, cols) => {
  const keys = Object.keys({ ...cols, updated_at: 1 });
  const all = { ...cols, updated_at: sql() };
  d.prepare(`UPDATE photo_generation_attempts SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => all[k]), id);
};
const getJob = (d, id) => d.prepare('SELECT * FROM photo_jobs WHERE id = ?').get(String(id || ''));
const getAttempt = (d, id) => d.prepare('SELECT * FROM photo_generation_attempts WHERE id = ?').get(String(id || ''));
const recipeRow = (d, id) => (id ? d.prepare('SELECT id, code, slug, title, cover, status FROM recipes WHERE id = ?').get(id) : null);
/** Hash do conteúdo da receita (título, ingredientes, preparo, tempos, rendimento): detecta alteração durante o processamento. */
function contentHash(recipeId) {
  const r = require('./recipes').getById(recipeId);
  return r ? require('./dedupe').signature(r).hash : null;
}
function backoffMs(attempts) { return Math.min(6 * 3600e3, 10 * 60e3 * 2 ** Math.max(0, attempts - 1)); }

// ---------------- idempotência ----------------
function idemGet(d, tool, key) {
  if (!key) return null;
  const row = d.prepare('SELECT result FROM photo_idempotency WHERE key = ?').get(sha(`${tool}|${key}`));
  return row ? { ...JSON.parse(row.result), idempotente: true } : null;
}
function idemSet(d, tool, key, result) {
  d.prepare('INSERT OR REPLACE INTO photo_idempotency (key, tool, result, created_at) VALUES (?, ?, ?, ?)').run(sha(`${tool}|${key}`), tool, JSON.stringify(result), sql());
}
const needKey = (k) => {
  const key = String(k || '').trim();
  if (key.length < 8 || key.length > 200) throw err(400, 'idempotency_key_obrigatoria', 'idempotency_key é obrigatória (8 a 200 caracteres) em toda operação de escrita');
  return key;
};

// ---------------- controlador, janela e alertas ----------------
function controller(d) {
  let c = d.prepare('SELECT * FROM photo_controller WHERE id = 1').get();
  if (c.state === 'circuit_open' && c.circuit_until && c.circuit_until <= sql()) {
    d.prepare("UPDATE photo_controller SET state = 'running', reason = '', circuit_until = NULL, consecutive_tech_failures = 0, updated_at = ? WHERE id = 1").run(sql());
    audit(d, { event: 'controlador.circuito_fechado', detail: 'pausa temporária terminou' });
    c = d.prepare('SELECT * FROM photo_controller WHERE id = 1').get();
  }
  return c;
}
function windowInfo(d, { limit = null, hours = null, where = '', args = [] } = {}) {
  const L = limits(d);
  const lim = limit ?? L.limite_global;
  const win = hours ?? L.janela_horas;
  const since = sql(-win * 3600e3);
  // Toda autorização conta (aprovada, reprovada, falha, desconhecida); anexos manuais do painel não são gerações e não contam
  const rows = d.prepare(`SELECT authorized_at FROM photo_generation_attempts WHERE authorized_at > ? AND counts_limit = 1 ${where} ORDER BY authorized_at`).all(since, ...args);
  const used = rows.length;
  const next = used >= lim ? new Date(Date.parse(iso(rows[used - lim].authorized_at)) + win * 3600e3).toISOString() : null;
  return { limite: lim, janela_horas: win, usadas: used, saldo: Math.max(0, lim - used), proxima_autorizacao_disponivel: next || new Date(_test.now()).toISOString() };
}
/**
 * Verifica TODOS os limites antes de autorizar (dentro da transação de autorização: contagem atômica).
 * Global (janela móvel), por fornecedor, por conta, intervalo mínimo e orçamentos diário/mensal. Lança 429 com o motivo.
 */
function checkLimits(d, { provider = null, userId = null, cost = 0 } = {}) {
  const L = limits(d);
  const w = windowInfo(d);
  if (w.usadas >= w.limite) throw err(429, 'limite_janela', `Limite de ${w.limite} autorizações em ${w.janela_horas} h atingido. Próxima autorização disponível em ${w.proxima_autorizacao_disponivel}.`, { proxima_autorizacao_disponivel: w.proxima_autorizacao_disponivel, usadas: w.usadas });
  if (provider?.limits?.limite > 0) {
    const p = windowInfo(d, { limit: provider.limits.limite, hours: provider.limits.janela_horas || L.janela_horas, where: 'AND provider_id = ?', args: [provider.id] });
    if (p.usadas >= p.limite) throw err(429, 'limite_fornecedor', `Limite do fornecedor ${provider.name} (${p.limite} em ${p.janela_horas} h) atingido. Próxima em ${p.proxima_autorizacao_disponivel}.`, { proxima_autorizacao_disponivel: p.proxima_autorizacao_disponivel, fornecedor: provider.id });
  }
  if (L.limite_por_conta > 0 && userId) {
    const u = windowInfo(d, { limit: L.limite_por_conta, where: 'AND user_id = ?', args: [userId] });
    if (u.usadas >= u.limite) throw err(429, 'limite_conta', `Limite desta conta (${u.limite} em ${u.janela_horas} h) atingido. Próxima em ${u.proxima_autorizacao_disponivel}.`, { proxima_autorizacao_disponivel: u.proxima_autorizacao_disponivel });
  }
  if (L.intervalo_minimo_min > 0) {
    const last = d.prepare('SELECT MAX(authorized_at) t FROM photo_generation_attempts WHERE counts_limit = 1').get()?.t;
    const next = last ? Date.parse(iso(last)) + L.intervalo_minimo_min * 60e3 : 0;
    if (next > _test.now()) throw err(429, 'intervalo_minimo', `Intervalo mínimo de ${L.intervalo_minimo_min} min entre autorizações. Próxima em ${new Date(next).toISOString()}.`, { proxima_autorizacao_disponivel: new Date(next).toISOString() });
  }
  if (cost > 0) {
    const day = d.prepare('SELECT COALESCE(SUM(cost_cents), 0) c FROM photo_generation_attempts WHERE authorized_at >= ?').get(sql().slice(0, 10)).c;
    const month = d.prepare('SELECT COALESCE(SUM(cost_cents), 0) c FROM photo_generation_attempts WHERE authorized_at >= ?').get(`${sql().slice(0, 7)}-01`).c;
    if (!L.orcamento_diario_centavos && !L.orcamento_mensal_centavos) throw err(402, 'orcamento_nao_configurado', 'Este fornecedor tem custo e nenhum orçamento foi configurado pelo administrador; nada foi autorizado.');
    if (L.orcamento_diario_centavos && day + cost > L.orcamento_diario_centavos) throw err(429, 'orcamento_diario', `Orçamento diário esgotado (${day}/${L.orcamento_diario_centavos} centavos).`);
    if (L.orcamento_mensal_centavos && month + cost > L.orcamento_mensal_centavos) throw err(429, 'orcamento_mensal', `Orçamento mensal esgotado (${month}/${L.orcamento_mensal_centavos} centavos).`);
  }
  return w;
}
function techFailure(d, code, actor) {
  d.prepare('UPDATE photo_controller SET consecutive_tech_failures = consecutive_tech_failures + 1, updated_at = ? WHERE id = 1').run(sql());
  const c = d.prepare('SELECT * FROM photo_controller WHERE id = 1').get();
  if (c.consecutive_tech_failures >= CIRCUIT_FAILURES && c.state === 'running') {
    const msg = `${c.consecutive_tech_failures} falhas técnicas seguidas (última: ${code}). Produção pausada por ${CIRCUIT_MIN} min.`;
    d.prepare("UPDATE photo_controller SET state = 'circuit_open', reason = ?, circuit_until = ?, alert = ?, changed_by = 'circuit breaker', updated_at = ? WHERE id = 1").run(msg, sql(CIRCUIT_MIN * 60e3), `${sql()} UTC — ${msg}`, sql());
    audit(d, { event: 'controlador.alerta', detail: msg, actor });
    console.error(`[fotos] ALERTA: ${msg}`);
    setImmediate(() => alertMail(msg));
  }
}
const techOk = (d) => d.prepare('UPDATE photo_controller SET consecutive_tech_failures = 0 WHERE id = 1').run();
function alertMail(msg) {
  try {
    const mail = require('./mail');
    if (!mail.isConfigured()) return;
    const admin = db.get().prepare("SELECT email FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
    if (admin) mail.send({ to: admin.email, subject: 'Chef: produção de fotos pausada', text: `${msg}\n\nVeja em Painel → Produção de fotos.` }).catch(() => {});
  } catch { /* alerta por e-mail é opcional */ }
}

// ---------------- recuperação e reconciliação ----------------
/** Conclui uma publicação interrompida a partir do arquivo já preparado (sem nova geração). */
function finishFromStaging(d, job, at, actor) {
  const staged = path.join(dirs().staging, `${at.id}.webp`);
  const r = recipeRow(d, job.recipe_id);
  if (!fs.existsSync(staged) || !r || (r.cover && r.cover !== at.planned_url)) return false;
  if (contentHash(job.recipe_id) !== job.content_hash || !at.planned_url) return false;
  const buf = fs.readFileSync(staged);
  commitPublication(d, job, at, { buffer: buf, size: buf.length, url: at.planned_url, actor, fromStaging: true });
  return true;
}
const sha256buf = (b) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * Reservas expiradas e trabalhos interrompidos. Nunca repete publicação concluída; nunca devolve saldo.
 * Chamado automaticamente (início do servidor, antes de cada solicitação, no status) e pela ferramenta.
 */
function recover({ actor = 'recuperação automática', startup = false } = {}) {
  const d = db.get();
  return db.tx(() => {
    const out = { reservas_expiradas: 0, publicacoes_reconciliadas: 0, publicacoes_concluidas_do_arquivo_preparado: 0, puladas: 0, detalhes: [] };
    const now = sql();
    const L = limits(d);
    const worked = (jobId) => { try { return !!d.prepare("SELECT 1 FROM photo_operations WHERE job_id = ? AND state IN ('queued', 'running', 'retry_wait')").get(jobId); } catch { return false; } };
    // Ao reiniciar o servidor, nenhuma publicação pode estar em andamento: "uploading" é sempre interrompido
    for (const job of d.prepare(`SELECT * FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) AND (reserved_until < ? OR (? AND state = 'uploading') OR state IN ('generated', 'validating', 'approved'))`).all(...ACTIVE, now, startup ? 1 : 0)) {
      const at = d.prepare("SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1").get(job.id);
      const r = recipeRow(d, job.recipe_id);
      const queued = worked(job.id);
      // Trabalho entregue à fila interna (worker): o worker cuida dele, inclusive depois de reiniciar
      if (queued && job.state !== 'uploading') continue;
      // Reserva sem autorização (obter_proxima_tarefa_fotografica): só libera a receita, sem penalidade e sem consumir nada
      if (job.state === 'reserved' && (!at || at.id !== job.pending_attempt_id)) {
        if (job.reserved_until >= now) continue;
        move(d, job, 'pending', { actor, detail: 'reserva sem autorização expirou (nenhuma geração foi autorizada)', set: { pending_attempt_id: null, last_error: 'reserva_liberada' } });
        out.reservas_expiradas++;
        out.detalhes.push(`${job.recipe_code}: reserva sem autorização liberada`);
        continue;
      }
      // Imagem já recebida e guardada no servidor: não expira com a reserva (aguarda avaliação/publicação sem depender do agente)
      if (at && ['generated', 'validating', 'approved'].includes(job.state) && hasOriginal(at)) {
        if (job.state === 'validating') continue; // avaliação em gravação
        const waited = _test.now() - Date.parse(iso(job.updated_at));
        if (waited < L.espera_avaliacao_h * 3600e3) continue;
        move(d, job, 'manual_review', { actor, attempt: at.id, detail: `imagem recebida aguardou ${L.espera_avaliacao_h} h sem ${job.state === 'generated' ? 'avaliação' : 'pedido de publicação'}: revisão manual (a imagem foi preservada)`, set: { last_error: job.state === 'generated' ? 'avaliacao_pendente' : 'publicacao_pendente' } });
        out.detalhes.push(`${job.recipe_code}: imagem guardada enviada para revisão manual`);
        continue;
      }
      if (job.reserved_until >= now && !(startup && job.state === 'uploading')) continue;
      out.reservas_expiradas++;
      if (job.state === 'uploading' && at) {
        if (r && r.cover && r.cover === at.planned_url) { // publicou, mas não chegou a marcar: só reconcilia
          setAttempt(d, at.id, { state: 'published', cover_url: r.cover, published_at: now });
          move(d, job, 'completed', { actor, attempt: at.id, detail: 'reconciliada: capa já estava publicada', set: { cover_url: r.cover } });
          out.publicacoes_reconciliadas++;
          out.detalhes.push(`${job.recipe_code}: publicação já existia (reconciliada)`);
          continue;
        }
        if (finishFromStaging(d, job, at, actor)) {
          out.publicacoes_concluidas_do_arquivo_preparado++;
          out.detalhes.push(`${job.recipe_code}: publicação concluída a partir do arquivo aprovado`);
          continue;
        }
        if (queued && hasOriginal(at)) { // a fila interna publica de novo a partir do original guardado
          setAttempt(d, at.id, { state: 'approved', error_code: 'publicacao_interrompida' });
          move(d, job, 'approved', { actor, attempt: at.id, detail: 'publicação interrompida (reinício): volta para a fila interna', set: { last_error: 'publicacao_interrompida' } });
          out.detalhes.push(`${job.recipe_code}: publicação interrompida devolvida à fila interna`);
          continue;
        }
      }
      if (at && ['authorized', 'generating', 'generated', 'approved', 'uploading'].includes(at.state)) {
        const st = ['authorized', 'generating'].includes(at.state) ? 'unknown' : 'interrupted';
        setAttempt(d, at.id, { state: st, error_code: 'reserva_expirada' });
      }
      if (!r || r.status !== 'published' || r.cover) {
        move(d, job, 'skipped', { actor, attempt: at?.id, detail: !r ? 'receita excluída' : r.cover ? 'receita já tem capa' : 'receita não publicada', set: { last_error: 'reserva_expirada' } });
        out.puladas++;
        continue;
      }
      // A imagem pode ter sido gerada: a receita fica reservada para retomada (sem nova geração) durante o período de graça
      const graceMs = at ? Date.parse(iso(at.authorized_at)) + RECOVERY_GRACE_H * 3600e3 - _test.now() : 0;
      move(d, job, job.attempts >= L.max_tentativas ? 'failed' : 'retry_wait', { actor, attempt: at?.id, detail: 'reserva expirou (pode ser retomada com a imagem já gerada)', set: { next_attempt_at: sql(Math.max(backoffMs(job.attempts), graceMs)), last_error: 'reserva_expirada' } });
      out.detalhes.push(`${job.recipe_code}: reserva expirou (${at ? at.state : 'sem tentativa'})`);
    }
    // Resultado desconhecido sem arquivo, passado o período de graça: encerra a recuperação (sem ciclos sem progresso).
    // O histórico fica; a autorização continua contada; a receita volta a ser elegível normalmente.
    for (const at of d.prepare("SELECT a.* FROM photo_generation_attempts a WHERE a.state IN ('unknown', 'interrupted') AND a.authorized_at < ?").all(sql(-RECOVERY_GRACE_H * 3600e3))) {
      if (hasOriginal(at)) continue;
      setAttempt(d, at.id, { state: 'expired', error_code: at.error_code || 'resultado_desconhecido' });
      audit(d, { job: at.job_id, attempt: at.id, event: 'recuperacao.expirada', from: at.state, to: 'expired', detail: `sem arquivo confirmado após ${RECOVERY_GRACE_H} h: recuperação encerrada (nenhuma imagem é apresentada como disponível)`, actor });
      out.recuperacoes_expiradas = (out.recuperacoes_expiradas || 0) + 1;
    }
    // Fila: receitas excluídas, despublicadas ou que ganharam capa por outro processo
    for (const job of d.prepare("SELECT * FROM photo_jobs WHERE state IN ('pending', 'retry_wait', 'manual_review', 'blocked')").all()) {
      const r = recipeRow(d, job.recipe_id);
      if (r && r.status === 'published' && !r.cover) continue;
      if (!TRANSITIONS[job.state].includes('skipped')) continue;
      move(d, job, 'skipped', { actor, detail: !r ? 'receita excluída' : r.cover ? 'capa definida por outro processo' : 'receita não publicada' });
      out.puladas++;
    }
    if (out.reservas_expiradas || out.puladas) audit(d, { event: 'recuperacao', detail: JSON.stringify(out).slice(0, 480), actor });
    return out;
  }, { immediate: true });
}

// ---------------- seleção ----------------
function popularity(d, recipeId) {
  return d.prepare("SELECT r.views + 3 * COALESCE(r.likes, 0) + 5 * COALESCE(r.cooked, 0) + 2 * (SELECT COUNT(*) FROM comments c WHERE c.recipe_id = r.id AND c.status = 'approved') p FROM recipes r WHERE r.id = ?").get(recipeId)?.p || 0;
}
function pickCandidate(d, actor) {
  const now = sql();
  const queued = d.prepare(`SELECT j.*, j.priority p FROM photo_jobs j JOIN recipes r ON r.id = j.recipe_id
    WHERE (j.state = 'pending' OR (j.state = 'retry_wait' AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= ?))) AND r.status = 'published' AND (r.cover IS NULL OR r.cover = '')
    ORDER BY j.priority DESC LIMIT 30`).all(now);
  const fresh = d.prepare(`SELECT r.id, r.code, r.title, r.views + 3 * COALESCE(r.likes, 0) + 5 * COALESCE(r.cooked, 0) + 2 * (SELECT COUNT(*) FROM comments c WHERE c.recipe_id = r.id AND c.status = 'approved') p
    FROM recipes r WHERE r.status = 'published' AND (r.cover IS NULL OR r.cover = '') AND NOT EXISTS (SELECT 1 FROM photo_jobs j WHERE j.recipe_id = r.id AND j.state NOT IN ('completed', 'failed', 'skipped'))
    AND NOT EXISTS (SELECT 1 FROM photo_jobs j WHERE j.recipe_id = r.id AND (j.state = 'failed' OR (j.state = 'skipped' AND j.last_error LIKE 'duplicada%')))
    ORDER BY p DESC, r.id LIMIT 30`).all();
  const list = [...queued.map((j) => ({ job: j, recipeId: j.recipe_id, p: Math.max(j.p, popularity(d, j.recipe_id)) })), ...fresh.map((r) => ({ recipeId: r.id, p: r.p, r }))].sort((a, b) => b.p - a.p);
  const dedupe = require('./dedupe');
  const recipes = require('./recipes');
  for (const c of list) {
    const rec = recipes.getById(c.recipeId);
    if (!rec) continue;
    // Evita produzir foto para receita duplicada de outra que já tem (ou está ganhando) foto
    const dup = dedupe.check(rec, { excludeId: rec.id });
    const twin = [...dup.exatas, ...dup.parecidas.filter((x) => x.classe === 'altamente_provavel')].find((x) => {
      const o = d.prepare('SELECT id, cover FROM recipes WHERE code = ?').get(x.codigo);
      return o && (o.cover || d.prepare("SELECT 1 FROM photo_jobs WHERE recipe_id = ? AND state NOT IN ('failed', 'skipped')").get(o.id));
    });
    if (twin) {
      let job = c.job;
      if (!job) {
        job = { id: newId('pj'), state: 'pending' };
        d.prepare("INSERT INTO photo_jobs (id, recipe_id, recipe_code, recipe_title, state, priority, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)").run(job.id, rec.id, rec.code, rec.title, c.p, sql(), sql());
      }
      move(d, job, 'skipped', { actor, detail: `duplicada de #${twin.codigo}`, set: { last_error: `duplicada de #${twin.codigo}` } });
      continue;
    }
    return { rec, job: c.job || null, priority: c.p };
  }
  return null;
}

// ---------------- instruções fotográficas ----------------
const RESTRICTIONS = [
  'Uma única fotografia, de um único prato: a receita abaixo e nenhuma outra.',
  'Fotografia realista de comida (aparência de foto de câmera), não ilustração, não 3D, não pintura.',
  'Formato horizontal 3:2, de preferência 1536 × 1024 pixels.',
  'Sem textos, letras, logotipos, marcas d’água, molduras ou selos na imagem.',
  'Sem colagens, montagens, divisões de tela ou vários quadros.',
  'Mostrar apenas ingredientes compatíveis com a receita; nada que não esteja na lista.',
  'Sem pessoas, mãos ou rostos; sem talheres ou utensílios distorcidos.',
  'Sem artefatos: bordas derretidas, objetos fundidos, comida com textura plástica.',
  'Uma única geração por autorização. Se o resultado não ficar bom, registre e peça nova autorização (não gere de novo por conta própria).',
];
function instructions(rec) {
  const ings = (rec.ingredients || []).map((i) => i.name || i.raw).filter(Boolean);
  const cat = rec.category_name || '';
  return [
    `Prato: ${rec.title}${cat ? ` (categoria: ${cat})` : ''}.`,
    `Mostre o prato pronto como descrito no modo de preparo, servido de forma caseira e apetitosa${rec.servings ? `, porção compatível com ${rec.servings} ${rec.servings_unit || 'porções'}` : ''}.`,
    `Ingredientes que podem aparecer (e nenhum outro em destaque): ${ings.slice(0, 12).join(', ') || 'os da receita'}.`,
    'Luz natural suave e lateral, fundo neutro de cozinha ou mesa de madeira, foco no prato, profundidade de campo rasa.',
    'Ângulo de 45° (ou de cima, se for prato raso), composição centralizada com espaço ao redor.',
    'Texturas naturais e coerentes com o preparo (assado, frito, cremoso etc.).',
  ];
}

/**
 * Prompt de geração explícito e independente de fornecedor (texto único, pronto para qualquer gerador).
 * Motivo real: geradores (inclusive o nativo do ChatGPT) recusam a chamada sem um prompt explícito (GERACAO_NAO_INICIADA).
 */
function generationPrompt(rec) {
  const ings = (rec.ingredients || []).map((i) => i.name || i.raw).filter(Boolean).slice(0, 12);
  const steps = (rec.steps || []).map((x) => x.text || x).filter(Boolean);
  const finish = String(steps[steps.length - 1] || '').slice(0, 220);
  const prompt = [
    `Fotografia realista de comida, horizontal 3:2 (1536 × 1024 pixels), de um único prato: "${rec.title}"${rec.category_name ? ` (${rec.category_name})` : ''}.`,
    `O prato está pronto, exatamente como resulta desta receita${finish ? ` (etapa final: ${finish})` : ''}.`,
    ings.length ? `Ingredientes coerentes com a receita, sem nenhum outro em destaque: ${ings.join(', ')}.` : '',
    rec.servings ? `Porção compatível com ${rec.servings} ${rec.servings_unit || 'porções'}, servida de forma caseira e apetitosa.` : 'Servido de forma caseira e apetitosa.',
    'Luz natural suave e lateral, mesa de madeira ou fundo neutro de cozinha, ângulo de 45° (de cima se for prato raso), foco no prato, profundidade de campo rasa, texturas naturais coerentes com o preparo.',
    'Aparência de foto de câmera profissional, sem pessoas nem mãos.',
  ].filter(Boolean).join(' ');
  const negative = 'texto, letras, logotipo, marca-d’água, moldura, selo, colagem, montagem, divisão de tela, vários quadros, ilustração, desenho, 3D, pintura, pessoas, mãos, rostos, talheres distorcidos, objetos fundidos, bordas derretidas, comida com textura plástica, ingredientes que não estão na receita, outro prato';
  return { prompt, prompt_negativo: negative, prompt_completo: `${prompt} Evite: ${negative}.` };
}
const recipePayload = (rec) => ({
  ingredientes: (rec.ingredients || []).map((i) => i.raw || [i.quantity, i.unit, i.name].filter(Boolean).join(' ')),
  modo_de_preparo: (rec.steps || []).map((s, i) => `${i + 1}. ${s.text || s}`),
});

// ---------------- operações ----------------
/**
 * Seleção + reserva (+ autorização, por padrão), atômicas. Devolve SÓ os dados de UMA receita.
 * opts.authorize = false: só reserva (nada é contado no limite); a autorização vem depois, com authorizeReserved().
 */
function requestNext(ctx, a = {}, { authorize = true, tool = 'solicitar', provider = null } = {}) {
  const key = needKey(a.idempotency_key);
  const actor = actorOf(ctx);
  const origin = a.origem === 'manual' ? 'manual' : 'auto';
  recover();
  const d = db.get();
  const prev = idemGet(d, tool, key);
  if (prev) return prev; // repetição da mesma chamada: mesma reserva, sem nova autorização
  return db.tx(() => {
    const again = idemGet(d, tool, key);
    if (again) return again;
    const c = controller(d);
    if (c.state === 'paused') throw err(423, 'producao_pausada', `Produção pausada pelo administrador${c.reason ? `: ${c.reason}` : ''}. Nenhuma geração foi autorizada.`);
    if (c.state === 'circuit_open') throw err(423, 'pausa_por_falhas', `Produção pausada temporariamente após falhas técnicas seguidas. Volta em ${iso(c.circuit_until)}.`, { volta_em: iso(c.circuit_until) });
    const L = limits(d);
    const busy = d.prepare(`SELECT id, recipe_code, state, reserved_until FROM photo_jobs WHERE state IN (${GEN_STAGE.map(() => '?').join(',')}) ORDER BY updated_at`).all(...GEN_STAGE);
    if (busy.length >= L.concorrencia) {
      const active = busy[0];
      throw err(409, 'execucao_ativa', `Já existe${busy.length > 1 ? 'm' : ''} ${busy.length} geração(ões) em andamento (limite de concorrência ${L.concorrencia}; ex.: trabalho ${active.id}, receita #${active.recipe_code}, estado ${active.state}). Conclua ou aguarde a reserva expirar (${iso(active.reserved_until)}).`, { trabalho_ativo: active.id, expira_em: iso(active.reserved_until) });
    }
    const prov = provider || require('./photoproviders').get('mcp_externo');
    const w = authorize ? checkLimits(d, { provider: prov, userId: ctx?.user?.id, cost: prov?.cost || 0 }) : windowInfo(d);
    const pick = pickCandidate(d, actor);
    if (!pick) throw err(404, 'sem_trabalho', 'Nenhuma receita elegível sem foto no momento.');
    const { rec } = pick;
    const hash = contentHash(rec.id);
    let job = pick.job;
    if (!job) {
      job = { id: newId('pj'), state: 'pending' };
      d.prepare("INSERT INTO photo_jobs (id, recipe_id, recipe_code, recipe_title, state, priority, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)").run(job.id, rec.id, rec.code, rec.title, pick.priority, sql(), sql());
      audit(d, { job: job.id, event: 'fila.criado', to: 'pending', detail: `#${rec.code} prioridade ${pick.priority}`, actor });
      job = getJob(d, job.id);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const attemptId = newId('pa');
    const until = sql(RESERVE_MIN * 60e3);
    move(d, job, 'reserved', { actor, set: { worker_id: actor, reservation_token_hash: sha(token), reserved_until: until, heartbeat_at: sql(), content_hash: hash, priority: pick.priority, recipe_title: rec.title, idempotency_key: key, pending_attempt_id: attemptId, provider_id: prov?.id || 'mcp_externo', reserved_by: ctx?.user?.id || null } });
    if (authorize) authorizeAttempt(d, job, { attemptId, token, actor, origin, provider: prov, userId: ctx?.user?.id, w });
    else audit(d, { job: job.id, event: 'reserva', detail: `tarefa reservada sem autorização de geração; expira ${until} UTC`, actor });
    const gp = generationPrompt(rec);
    const result = {
      trabalho_id: job.id,
      tentativa_id: attemptId,
      ...(authorize ? { token_autorizacao: token } : { credencial: token, autorizada: false }),
      codigo_receita: rec.code,
      titulo: rec.title,
      ...recipePayload(rec),
      restricoes: RESTRICTIONS,
      instrucoes_fotograficas: instructions(rec),
      prompt_geracao: gp.prompt,
      prompt_negativo: gp.prompt_negativo,
      prompt_completo: gp.prompt_completo,
      hash_conteudo: hash,
      chave_idempotencia: `pub_${attemptId}`,
      reserva_expira_em: iso(until),
      proximo_passo: authorize
        ? 'Gere UMA imagem usando prompt_geracao (ou prompt_completo) e, na MESMA resposta, chame concluir_fotografia (ou entregar_fotografia) com o arquivo gerado e a sua avaliação. Se a execução for interrompida, na próxima mensagem use obter_trabalho_fotografico_pendente (não gere outra imagem).'
        : 'Reserva feita (nada foi contado no limite). Quando for gerar, chame autorizar_geracao_fotografica com trabalho_id, tentativa_id e credencial; só então gere UMA imagem.',
    };
    idemSet(d, tool, key, result);
    return result;
  }, { immediate: true });
}

/** Cria a tentativa autorizada (conta no limite). Dentro da transação; os limites já foram verificados. */
function authorizeAttempt(d, job, { attemptId, token, actor, origin = 'auto', provider = null, userId = null, w = null, countsLimit = 1 }) {
  d.prepare('INSERT INTO photo_generation_attempts (id, job_id, recipe_code, auth_token_hash, authorized_at, state, origin, publish_key, provider_id, user_id, counts_limit, cost_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(attemptId, job.id, job.recipe_code, sha(token), sql(), 'authorized', origin, `pub_${attemptId}`, provider?.id || 'mcp_externo', userId, countsLimit, countsLimit ? provider?.cost || 0 : 0, sql());
  fault('apos_autorizacao');
  const L = limits(d);
  move(d, job, 'generation_authorized', { actor, attempt: attemptId, set: { attempts: job.attempts + 1, pending_attempt_id: null }, detail: countsLimit ? `autorização ${origin} via ${provider?.id || 'mcp_externo'} (${(w?.usadas ?? 0) + 1}/${L.limite_global} na janela)` : `anexo ${origin} (não é geração; não conta no limite)` });
  audit(d, { job: job.id, attempt: attemptId, event: 'autorizacao', detail: `token emitido; expira ${job.reserved_until} UTC`, actor });
}

/** Autoriza (atomicamente) a geração de uma tarefa reservada por obter_proxima_tarefa_fotografica. Repetir não autoriza de novo. */
function authorizeReserved(ctx, a = {}, { provider = null } = {}) {
  const actor = actorOf(ctx);
  const d = db.get();
  const jid = str(a.trabalho_id, 'trabalho_id', { max: 60 });
  const aid = str(a.tentativa_id, 'tentativa_id', { max: 60 });
  const token = str(a.credencial ?? a.token_autorizacao, 'credencial');
  recover();
  return db.tx(() => {
    const job = getJob(d, jid);
    if (!job) throw err(404, 'trabalho_inexistente', 'Trabalho não encontrado');
    const existing = getAttempt(d, aid);
    if (existing) { // já autorizada: mesma resposta, nenhuma autorização nova
      if (existing.job_id !== job.id || !sameHash(sha(token), existing.auth_token_hash)) throw err(403, 'token_invalido', 'Credencial inválida para esta tentativa');
      return { status: 'ok', idempotente: true, autorizada: true, trabalho_id: job.id, tentativa_id: aid, token_autorizacao: token, estado: existing.state, observacao: 'Esta tentativa já estava autorizada; nada foi contado de novo.' };
    }
    if (job.state !== 'reserved' || job.pending_attempt_id !== aid) throw err(409, 'reserva_invalida', `Esta tarefa não está reservada para a tentativa ${aid} (estado ${job.state}). Peça outra com obter_proxima_tarefa_fotografica.`);
    if (!job.reservation_token_hash || !sameHash(sha(token), job.reservation_token_hash)) throw err(403, 'token_invalido', 'Credencial inválida para esta reserva');
    if (job.reserved_until < sql()) throw err(410, 'reserva_expirada', 'A reserva expirou (nada foi contado). Peça outra tarefa.');
    const c = controller(d);
    if (c.state !== 'running') throw err(423, c.state === 'paused' ? 'producao_pausada' : 'pausa_por_falhas', 'Produção pausada; nenhuma geração foi autorizada.');
    const P = require('./photoproviders');
    const prov = provider || P.get(str(a.fornecedor, 'fornecedor', { required: false, max: 40 }) || job.provider_id || 'mcp_externo');
    P.assertUsable(prov, 'externo');
    const w = checkLimits(d, { provider: prov, userId: ctx?.user?.id, cost: prov.cost || 0 });
    authorizeAttempt(d, job, { attemptId: aid, token, actor, origin: a.origem === 'manual' ? 'manual' : 'auto', provider: prov, userId: ctx?.user?.id, w });
    const at = getAttempt(d, aid);
    return { status: 'ok', autorizada: true, trabalho_id: job.id, tentativa_id: aid, token_autorizacao: token, fornecedor: prov.id, autorizada_em: iso(at.authorized_at), reserva_expira_em: iso(job.reserved_until), saldo_restante: Math.max(0, w.saldo - 1), proximo_passo: 'Gere UMA imagem com o prompt_geracao recebido e entregue com entregar_fotografia (ou concluir_fotografia). Uma geração por autorização.' };
  }, { immediate: true });
}

/** Parâmetros de texto: aceita string (ou número), recusa objetos/listas com erro explicativo. */
function str(v, name, { required = true, max = 200 } = {}) {
  if (v === undefined || v === null || v === '') { if (required) throw err(400, 'parametro_obrigatorio', `Informe ${name}`); return ''; }
  if (typeof v === 'number') v = String(v);
  if (typeof v !== 'string') throw err(400, 'parametro_invalido', `${name} deve ser texto (recebido: ${Array.isArray(v) ? 'lista' : typeof v})`);
  return v.trim().slice(0, max);
}
/** file_id como texto comum; se vier o objeto de arquivo do ChatGPT, usa só o file_id (os bytes não são necessários aqui). */
function fileIdOf(v) {
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.file_id === 'string') return v.file_id.trim().slice(0, 200);
  return str(v, 'arquivo_id', { required: false });
}
function checkToken(d, a) {
  a = { ...a, trabalho_id: str(a.trabalho_id, 'trabalho_id', { max: 60 }), tentativa_id: str(a.tentativa_id, 'tentativa_id', { max: 60 }), token_autorizacao: str(a.token_autorizacao, 'token_autorizacao') };
  const job = getJob(d, a.trabalho_id);
  const at = getAttempt(d, a.tentativa_id);
  if (!job || !at || at.job_id !== job.id) throw err(404, 'tentativa_inexistente', 'Trabalho ou tentativa não encontrados (ou a tentativa não pertence a este trabalho)');
  if (!a.token_autorizacao || !sameHash(sha(a.token_autorizacao), at.auth_token_hash)) throw err(403, 'token_invalido', 'Token de autorização inválido para esta tentativa');
  return { job, at };
}

/** Resultado da geração (uma por autorização). */
function recordGeneration(ctx, a = {}) {
  const key = needKey(a.idempotency_key);
  const actor = actorOf(ctx);
  const d = db.get();
  const prev = idemGet(d, 'resultado', key);
  if (prev) return prev;
  const RES = ['gerando', 'gerada', 'falha', 'recusada_pelo_gerador', 'desconhecido', 'nao_iniciada'];
  if (!RES.includes(a.resultado)) throw err(400, 'resultado_invalido', `resultado deve ser: ${RES.join(', ')}`);
  const fileId = fileIdOf(a.arquivo_id);
  const why = str(a.justificativa, 'justificativa', { required: false, max: 300 });
  recover(); // reserva vencida vira "retomável" antes de decidir
  return db.tx(() => {
    const { job, at } = checkToken(d, a);
    // Retomada: a reserva expirou, mas a imagem foi gerada para esta tentativa (sem nova autorização, sem contar de novo)
    if (a.resultado === 'gerada' && at.state === 'unknown') {
      const rec = recoverable(d, job, at);
      if (!rec.ok) throw err(409, 'nao_retomavel', `Esta tentativa não pode mais ser retomada: ${rec.motivo}`);
      if (!fileId) throw err(400, 'arquivo_id_obrigatorio', 'Informe arquivo_id (file_id da imagem gerada no ChatGPT, como texto)');
      setAttempt(d, at.id, { state: 'generated', generated_at: sql(), file_id: fileId, error_code: '' });
      move(d, job, 'generated', { actor, attempt: at.id, detail: 'retomada após reserva expirada', set: { reserved_until: sql(RESERVE_MIN * 60e3), heartbeat_at: sql(), worker_id: actor, reservation_token_hash: at.auth_token_hash, last_error: '' } });
      const out = { status: 'ok', estado: 'generated', retomada: true, proximo_passo: 'Conclua com concluir_fotografia (arquivo + avaliação), ou avalie com registrar_avaliacao_fotografica.' };
      audit(d, { job: job.id, attempt: at.id, event: 'geracao.gerada', detail: `retomada; arquivo ${fileId}`, actor });
      idemSet(d, 'resultado', key, out);
      return out;
    }
    if (['unknown', 'interrupted'].includes(at.state) && at.error_code === 'reserva_expirada') throw err(410, 'reserva_expirada', 'A reserva desta autorização expirou. Se a imagem já foi gerada, conclua sem gerar outra: obter_trabalho_fotografico_pendente → concluir_fotografia (ou registre "gerada" com o arquivo_id).');
    if (!['authorized', 'generating'].includes(at.state)) throw err(409, at.state === 'generated' && at.file_id === fileId ? 'ja_registrada' : 'token_usado', at.state === 'generated' && at.file_id === fileId ? 'Esta geração já estava registrada com este arquivo. Próximo passo: concluir_fotografia.' : `Esta autorização já foi usada (tentativa ${at.state}). Uma geração por autorização: veja obter_trabalho_fotografico_pendente.`);
    if (!['generation_authorized', 'generating'].includes(job.state)) throw err(409, 'estado_invalido', `O trabalho está em "${job.state}"; não aceita resultado de geração`);
    if (job.reserved_until < sql()) throw err(410, 'reserva_expirada', 'A reserva expirou; use obter_trabalho_fotografico_pendente para retomar');
    let out;
    if (a.resultado === 'gerando') {
      const cap = sql(Date.parse(iso(at.authorized_at)) - _test.now() + MAX_RESERVATION_H * 3600e3);
      const until = [sql(RESERVE_MIN * 60e3), cap].sort()[0];
      if (job.state === 'generation_authorized') move(d, job, 'generating', { actor, attempt: at.id });
      d.prepare('UPDATE photo_jobs SET heartbeat_at = ?, reserved_until = ? WHERE id = ?').run(sql(), until, job.id);
      setAttempt(d, at.id, { state: 'generating' });
      out = { status: 'ok', estado: 'generating', reserva_expira_em: iso(until) };
    } else if (a.resultado === 'gerada') {
      if (!fileId) throw err(400, 'arquivo_id_obrigatorio', 'Informe arquivo_id (file_id da imagem gerada no ChatGPT, como texto)');
      setAttempt(d, at.id, { state: 'generated', generated_at: sql(), file_id: fileId });
      move(d, job, 'generated', { actor, attempt: at.id, detail: why, set: { reserved_until: sql(RESERVE_MIN * 60e3), heartbeat_at: sql() } });
      out = { status: 'ok', estado: 'generated', proximo_passo: 'Conclua com concluir_fotografia (envie o arquivo + a avaliação) — ou avalie com registrar_avaliacao_fotografica e publique com publicar_fotografia_validada.' };
    } else {
      const code = a.resultado === 'recusada_pelo_gerador' ? 'recusa_gerador' : a.resultado === 'desconhecido' ? 'resultado_desconhecido' : a.resultado === 'nao_iniciada' ? 'geracao_nao_iniciada' : (str(a.codigo_erro, 'codigo_erro', { required: false, max: 60 }) || 'falha_geracao');
      setAttempt(d, at.id, { state: a.resultado === 'desconhecido' ? 'unknown' : 'failed', error_code: code, rejection_reason: why });
      const final = job.attempts >= limits(d).max_tentativas;
      move(d, job, final ? 'failed' : 'retry_wait', { actor, attempt: at.id, detail: `${code}${why ? `: ${why}` : ''}`, set: { next_attempt_at: sql(backoffMs(job.attempts)), last_error: code } });
      if (a.resultado === 'falha') techFailure(d, code, actor);
      out = { status: 'ok', estado: job.state, saldo_devolvido: false, observacao: 'A autorização continua contando na janela de 6 h (inclusive resultado desconhecido).' };
    }
    audit(d, { job: job.id, attempt: at.id, event: `geracao.${a.resultado}`, detail: why, actor });
    idemSet(d, 'resultado', key, out);
    return out;
  }, { immediate: true });
}

/** Avaliação visual (feita pelo agente com visão); o servidor valida coerência e regras. */
function recordReview(ctx, a = {}) {
  const key = needKey(a.idempotency_key);
  const actor = actorOf(ctx);
  const d = db.get();
  const prev = idemGet(d, 'avaliacao', key);
  if (prev) return prev;
  if (!['aprovada', 'rejeitada'].includes(a.resultado)) throw err(400, 'resultado_invalido', 'resultado deve ser "aprovada" ou "rejeitada"');
  const v = validateReview(a);
  if (a.resultado === 'aprovada' && !v.can) throw err(422, 'aprovacao_invalida', `Não é possível aprovar: ${v.why}. Registre como "rejeitada".`);
  return db.tx(() => {
    const { job, at } = checkToken(d, a);
    if (at.state !== 'generated') throw err(409, 'estado_invalido', `A tentativa está em "${at.state}"; só imagens geradas (e ainda não avaliadas) podem ser avaliadas`);
    if (job.state !== 'generated') throw err(409, 'estado_invalido', `O trabalho está em "${job.state}"`);
    if (job.reserved_until < sql() && !hasOriginal(at)) throw err(410, 'reserva_expirada', 'A reserva expirou; use obter_trabalho_fotografico_pendente para retomar');
    const out = applyReview(d, job, at, v, a.resultado, actor);
    idemSet(d, 'avaliacao', key, out);
    return out;
  }, { immediate: true });
}

/** Valida notas, soma, rejeições obrigatórias e justificativa (sem gravar nada). */
function validateReview(a) {
  const n = a.notas && typeof a.notas === 'object' ? a.notas : {};
  for (const [k, max] of Object.entries(SCORE_MAX)) {
    if (!Number.isInteger(n[k]) || n[k] < 0 || n[k] > max) throw err(400, 'nota_invalida', `notas.${k} deve ser um inteiro de 0 a ${max}`);
  }
  const total = Object.keys(SCORE_MAX).reduce((acc, k) => acc + n[k], 0);
  if (a.nota_total !== total) throw err(400, 'nota_total_incoerente', `nota_total (${a.nota_total}) não confere com a soma das notas (${total})`);
  if (typeof a.fidelidade_confirmada !== 'boolean') throw err(400, 'fidelidade_obrigatoria', 'Informe fidelidade_confirmada (true ou false)');
  const hard = Object.keys(HARD_FAILS).filter((k) => a.rejeicoes_obrigatorias?.[k] === true);
  const just = str(a.justificativa, 'justificativa', { required: false, max: 1000 });
  if (just.length < 20) throw err(400, 'justificativa_obrigatoria', 'Escreva uma justificativa (mínimo 20 caracteres) descrevendo o que foi visto na imagem');
  const can = total >= MIN_SCORE && a.fidelidade_confirmada === true && !hard.length;
  const why = [total < MIN_SCORE && `nota ${total} < ${MIN_SCORE}`, a.fidelidade_confirmada !== true && 'fidelidade à receita não confirmada', hard.length && `rejeição obrigatória: ${hard.map((k) => HARD_FAILS[k]).join(', ')}`].filter(Boolean).join('; ');
  return { n, total, hard, just, can, why, fidelidade: a.fidelidade_confirmada === true };
}
/** Grava a avaliação e move o trabalho (generated → validating → approved | rejected → retry_wait/manual_review). Dentro de transação. */
function applyReview(d, job, at, v, resultado, actor) {
  const { n, total, hard, just } = v;
  const a = { resultado, fidelidade_confirmada: v.fidelidade };
  {
    move(d, job, 'validating', { actor, attempt: at.id });
    d.prepare('INSERT OR REPLACE INTO photo_quality_reviews (attempt_id, fidelity, realism, textures, appetizing, lighting, composition, no_artifacts, total, fidelity_confirmed, hard_failures, result, justification, reviewer, file_sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(at.id, n.fidelidade, n.realismo, n.texturas, n.aparencia_apetitosa, n.iluminacao, n.composicao, n.ausencia_artefatos, total, a.fidelidade_confirmada === true ? 1 : 0, JSON.stringify(hard), a.resultado, just.slice(0, 1000), actor, getAttempt(d, at.id)?.file_sha256 || '', sql());
    let out;
    if (a.resultado === 'aprovada') {
      setAttempt(d, at.id, { state: 'approved', visual_score: total });
      move(d, job, 'approved', { actor, attempt: at.id, detail: `nota ${total}`, set: { reserved_until: sql(RESERVE_MIN * 60e3) } });
      out = { status: 'ok', estado: 'approved', nota_total: total, proximo_passo: 'Publique com publicar_fotografia_validada (mesmo arquivo avaliado, codigo_receita, hash_conteudo e chave_idempotencia recebidos).' };
    } else {
      const reasons = hard.map((k) => HARD_FAILS[k]).join(', ') || `nota ${total}`;
      setAttempt(d, at.id, { state: 'rejected', visual_score: total, rejection_reason: `${reasons} — ${just}`.slice(0, 500) });
      move(d, job, 'rejected', { actor, attempt: at.id, detail: reasons, set: { consecutive_rejections: job.consecutive_rejections + 1 } });
      const manual = job.consecutive_rejections >= MAX_REJECTIONS;
      move(d, job, manual ? 'manual_review' : 'retry_wait', { actor, attempt: at.id, detail: manual ? `${MAX_REJECTIONS} reprovações seguidas: revisão manual` : 'nova tentativa permitida', set: { next_attempt_at: sql(), last_error: `reprovada: ${reasons}` } });
      out = { status: 'ok', estado: job.state, nota_total: total, revisao_manual: manual, proximo_passo: manual ? 'Receita enviada para revisão manual; a próxima solicitação pega outra receita.' : 'Peça nova autorização com solicitar_proxima_fotografia.' };
    }
    audit(d, { job: job.id, attempt: at.id, event: `avaliacao.${a.resultado}`, detail: `nota ${total}`, actor });
    return out;
  }
}

/** Grava a publicação (arquivo preparado → uploads, registros, capa só se estiver vazia). Dentro de transação. */
function commitPublication(d, job, at, { buffer, size, url, width = null, height = null, sha256Original = '', phash = '', actor, fromStaging = false }) {
  const { staging } = dirs();
  const staged = path.join(staging, `${at.id}.webp`);
  const file = url.replace('/uploads/', '');
  const final = path.join(config.uploadsDir, file);
  if (!fs.existsSync(staged)) fs.writeFileSync(staged, buffer);
  let moved = false;
  return db.tx(() => {
    try {
      fs.copyFileSync(staged, `${final}.part`);
      fs.renameSync(`${final}.part`, final);
      moved = true;
      fault('banco');
      d.prepare('INSERT INTO uploads (filename, mime, size, original_name, user_id) VALUES (?, ?, ?, ?, NULL)').run(file, 'image/webp', size, `chatgpt: produção ${at.id}`);
      const m = d.prepare("INSERT INTO media_files (url, sha256_original, sha256_final, phash, width, height, size, watermarked, source, recipe_id, usage) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'chatgpt', ?, 'capa')")
        .run(url, sha256Original || at.file_sha256 || '', sha256buf(buffer), phash || '', width, height, size, job.recipe_id);
      const n = d.prepare("UPDATE recipes SET cover = ?, cover_credit = '', cover_credit_url = '', updated_at = datetime('now') WHERE id = ? AND (cover IS NULL OR cover = '')").run(url, job.recipe_id).changes;
      if (!n) throw err(409, 'capa_existente', 'A receita recebeu capa por outro processo; a capa existente foi preservada');
      fault('antes_commit');
      setAttempt(d, at.id, { state: 'published', media_id: Number(m.lastInsertRowid), cover_url: url, published_at: sql() });
      move(d, job, 'completed', { actor, attempt: at.id, detail: fromStaging ? 'publicada a partir do arquivo aprovado (recuperação)' : 'publicada', set: { cover_url: url, consecutive_rejections: 0, last_error: '' } });
      techOk(d);
      audit(d, { job: job.id, attempt: at.id, event: 'publicacao', detail: url, actor });
    } catch (e) {
      if (moved) { try { fs.unlinkSync(final); } catch { /* já não existe */ } } // o arquivo preparado continua em staging
      throw e;
    }
  });
}

/** Publicação: valida tudo, processa a imagem e publica de forma atômica. */
async function publish(ctx, a = {}) {
  const actor = actorOf(ctx);
  const d = db.get();
  // Fase 1: validações e reserva do passo "uploading"
  const claim = db.tx(() => {
    const { job, at } = checkToken(d, a);
    if (!a.idempotency_key || a.idempotency_key !== at.publish_key) throw err(400, 'chave_idempotencia_invalida', 'Use a chave_idempotencia emitida por solicitar_proxima_fotografia para esta tentativa');
    if (at.state === 'published') return { done: { status: 'ok', idempotente: true, receita: job.recipe_code, capa: at.cover_url, confirmado: true, observacao: 'Já publicada; nada foi repetido.' } };
    if (controller(d).state === 'paused') throw err(423, 'producao_pausada', 'Produção pausada pelo administrador; a publicação não foi feita');
    if (String(a.codigo_receita || '').toUpperCase().replace(/^#/, '') !== job.recipe_code) throw err(409, 'codigo_divergente', `codigo_receita não confere com o trabalho (#${job.recipe_code})`);
    if (a.hash_conteudo !== job.content_hash) throw err(409, 'hash_divergente', 'hash_conteudo não confere com o emitido para este trabalho');
    const review = d.prepare('SELECT result, total FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
    if (at.state !== 'approved' || job.state !== 'approved' || !review || review.result !== 'aprovada') throw err(409, 'sem_aprovacao', `Publicação exige avaliação aprovada (tentativa em "${at.state}", trabalho em "${job.state}")`);
    if (job.reserved_until < sql()) throw err(410, 'reserva_expirada', 'A reserva expirou; rode recuperar_trabalhos_interrompidos');
    if (at.file_id && a.arquivo?.file_id && String(a.arquivo.file_id) !== at.file_id) throw err(409, 'arquivo_divergente', 'Este não é o arquivo que foi gerado e avaliado nesta tentativa');
    const r = recipeRow(d, job.recipe_id);
    if (!r || r.status !== 'published') {
      setAttempt(d, at.id, { state: 'interrupted', error_code: 'receita_indisponivel' });
      move(d, job, 'skipped', { actor, attempt: at.id, detail: 'receita excluída ou despublicada durante o processamento' });
      return { fail: err(410, 'receita_indisponivel', 'A receita foi excluída ou despublicada durante o processamento; nada foi publicado') };
    }
    if (r.cover) {
      setAttempt(d, at.id, { state: 'interrupted', error_code: 'capa_existente' });
      move(d, job, 'skipped', { actor, attempt: at.id, detail: 'receita recebeu capa por outro processo' });
      return { fail: err(409, 'capa_existente', 'A receita já recebeu capa por outro processo; a capa existente foi preservada') };
    }
    if (contentHash(job.recipe_id) !== job.content_hash) {
      setAttempt(d, at.id, { state: 'interrupted', error_code: 'receita_alterada' });
      move(d, job, 'retry_wait', { actor, attempt: at.id, detail: 'receita alterada durante o processamento', set: { next_attempt_at: sql(), last_error: 'receita_alterada' } });
      return { fail: err(409, 'receita_alterada', 'A receita foi alterada depois da autorização; a imagem pode não corresponder mais. Peça nova autorização.') };
    }
    move(d, job, 'uploading', { actor, attempt: at.id, set: { reserved_until: sql(RESERVE_MIN * 60e3) } });
    setAttempt(d, at.id, { state: 'uploading' });
    return { job, at };
  }, { immediate: true });
  if (claim.done) return claim.done;
  if (claim.fail) throw claim.fail; // o estado (pulado / nova tentativa) já foi gravado
  return publishCore(actor, claim.job, claim.at, { arquivo: a.arquivo, key: a.idempotency_key });
}

/**
 * Núcleo da publicação (trabalho já em "uploading"): obtém o arquivo (recebido agora, já recebido ou guardado no servidor),
 * valida, processa, publica e confirma. Falha técnica devolve o trabalho para "approved" (dá para repetir com o mesmo arquivo).
 */
async function publishCore(actor, job, at, { arquivo = null, file: given = null, key }) {
  const d = db.get();
  // Falha durante o processamento da imagem: devolve o trabalho para "approved" (pode tentar publicar de novo o mesmo arquivo)
  const failBack = (e, { technical = true, reject = false } = {}) => {
    db.tx(() => {
      const j = getJob(d, job.id);
      if (j.state !== 'uploading') return;
      if (reject) {
        setAttempt(d, at.id, { state: 'rejected', rejection_reason: e.message.slice(0, 300), error_code: e.code });
        move(d, j, j.attempts >= limits(d).max_tentativas ? 'failed' : 'retry_wait', { actor, attempt: at.id, detail: e.message, set: { next_attempt_at: sql(), last_error: e.code } });
      } else {
        setAttempt(d, at.id, { state: 'approved', error_code: e.code || 'erro' });
        move(d, j, 'approved', { actor, attempt: at.id, detail: `falha na publicação: ${e.code || e.message}`, set: { last_error: e.code || 'erro' } });
      }
      if (technical) techFailure(d, e.code || 'erro', actor);
      audit(d, { job: job.id, attempt: at.id, event: 'publicacao.falha', detail: `${e.code}: ${e.message}`, actor });
    }, { immediate: true });
    return e;
  };

  let processed;
  try {
    let file = given;
    if (!file && arquivo) {
      try { file = await require('./mcp-files').receive(arquivo); } catch (e) { throw Object.assign(e, { code: e.status === 415 ? 'imagem_corrompida' : e.status === 410 ? 'reenvio_necessario' : 'download_falhou', reject: e.status === 415 }); }
    }
    if (!file) file = await loadOriginal(at);
    if (!file) throw err(409, 'arquivo_necessario', 'O arquivo desta tentativa não está no servidor. Reenvie a imagem pelo parâmetro "arquivo" (o servidor não consegue buscar arquivos do ChatGPT só pelo file_id).');
    const ratio = file.width / file.height;
    if (ratio < 1.4 || ratio > 1.6 || file.width < 1200) throw Object.assign(err(422, 'proporcao_invalida', `A imagem precisa ser horizontal 3:2 (1536 × 1024 de preferência); recebida ${file.width} × ${file.height}`), { reject: true });
    if (!file.stored) storeOriginal(at, file); // original preservado (permite retomar sem reenviar)
    processed = await processForPublication(file.buffer);
    const dup = require('./imagepipe').duplicates({ sha256Original: file.sha256, phash: processed.phash }, { excludeRecipeId: null });
    const exact = dup.exact[0];
    const near = dup.similar.find((s) => s.distance <= 4);
    if (exact || near) {
      const o = exact || near;
      throw Object.assign(err(409, 'imagem_repetida', `Imagem repetida: igual ou quase igual a uma já usada${o.code ? ` na receita #${o.code}` : ''}. Gere uma foto própria.`), { reject: true });
    }
    processed.sha256Original = file.sha256;
    setAttemptTx(at.id, { file_sha256: file.sha256 });
  } catch (e) {
    const code = e.code || 'erro_processamento';
    throw failBack(Object.assign(e, { code, status: e.status && e.status < 500 ? e.status : 424, extra: { codigo_erro: code } }), { technical: !e.reject, reject: !!e.reject });
  }

  // Fase 3: arquivo preparado → publicação atômica
  const url = `/uploads/${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}.webp`;
  fs.writeFileSync(path.join(dirs().staging, `${at.id}.webp`), processed.buffer);
  setAttemptTx(at.id, { planned_url: url });
  try {
    fault('durante_upload');
    db.tx(() => {
      const j = getJob(d, job.id);
      const att = getAttempt(d, at.id);
      if (j.state !== 'uploading' || att.state !== 'uploading') throw err(409, 'estado_invalido', `O trabalho mudou para "${j.state}" durante a publicação`);
      const r = recipeRow(d, j.recipe_id);
      if (!r) throw err(410, 'receita_indisponivel', 'A receita foi excluída durante a publicação');
      if (contentHash(j.recipe_id) !== j.content_hash) throw err(409, 'receita_alterada', 'A receita foi alterada durante a publicação');
      commitPublication(d, j, att, { buffer: processed.buffer, size: processed.size, url, width: processed.width, height: processed.height, sha256Original: processed.sha256Original, phash: processed.phash, actor });
    }, { immediate: true });
  } catch (e) {
    if (e.code === 'durante_upload') throw e; // simula queda do processo: fica "uploading" para a recuperação
    db.tx(() => {
      const j = getJob(d, job.id);
      if (j.state !== 'uploading') return;
      if (['capa_existente', 'receita_indisponivel'].includes(e.code)) {
        setAttempt(d, at.id, { state: 'interrupted', error_code: e.code });
        move(d, j, 'skipped', { actor, attempt: at.id, detail: e.message });
      } else if (e.code === 'receita_alterada') {
        setAttempt(d, at.id, { state: 'interrupted', error_code: e.code });
        move(d, j, 'retry_wait', { actor, attempt: at.id, detail: e.message, set: { next_attempt_at: sql(), last_error: e.code } });
      } else {
        setAttempt(d, at.id, { state: 'approved', error_code: e.code || 'falha_banco' });
        move(d, j, 'approved', { actor, attempt: at.id, detail: `falha ao gravar: ${e.message}`, set: { last_error: e.code || 'falha_banco' } });
        techFailure(d, e.code || 'falha_banco', actor);
      }
      audit(d, { job: job.id, attempt: at.id, event: 'publicacao.falha', detail: `${e.code}: ${e.message}`, actor });
    }, { immediate: true });
    if (!e.status) Object.assign(e, { status: 500, code: e.code || 'falha_banco' });
    e.extra = { codigo_erro: e.code };
    if (e.status >= 500) { e.status = 424; e.message = `Falha ao gravar a publicação (${e.code}). Nada foi publicado; o arquivo aprovado foi guardado e a publicação pode ser repetida com a mesma chave.`; }
    throw e;
  }

  // Fase 4: verificação posterior
  try { fs.unlinkSync(path.join(dirs().staging, `${at.id}.webp`)); } catch { /* já removido */ }
  const r = recipeRow(d, job.recipe_id);
  const onDisk = fs.existsSync(path.join(config.uploadsDir, url.replace('/uploads/', ''))) && sha256buf(fs.readFileSync(path.join(config.uploadsDir, url.replace('/uploads/', '')))) === sha256buf(processed.buffer);
  const ok = r?.cover === url && onDisk;
  require('./cache').bump();
  try { require('./images').warm(url.replace('/uploads/', '')); } catch { /* miniaturas são opcionais */ }
  const result = { status: ok ? 'ok' : 'erro', receita: { codigo: r?.code, titulo: r?.title, url: r ? `/receita/${r.slug}` : null }, capa: url, confirmado: ok, largura: processed.width, altura: processed.height, tamanho_bytes: processed.size, marca_dagua: true, formato: 'webp', nota_avaliacao: at.visual_score };
  db.tx(() => idemSet(d, 'publicar', key, result));
  return result;
}

// ---------------- arquivo guardado no servidor ----------------
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' };
/** Guarda o original recebido (armazenamento temporário + preservação). Lança falha_armazenamento se não conseguir. */
function storeOriginal(at, file) {
  try {
    fault('armazenamento');
    const { originals } = dirs();
    const f = path.join(originals, `${at.id}.${EXT[file.mime] || 'bin'}`);
    fs.writeFileSync(`${f}.part`, file.buffer);
    fs.renameSync(`${f}.part`, f);
    setAttemptTx(at.id, { file_sha256: file.sha256 });
    file.stored = true;
  } catch (e) {
    throw err(424, 'falha_armazenamento', `Não foi possível guardar o arquivo no servidor (${String(e.code || e.message).slice(0, 60)}). Nada foi publicado; reenvie o arquivo.`);
  }
}
/** Lê o original guardado desta tentativa (confere o SHA-256 registrado). */
async function loadOriginal(at) {
  const f = originalFile(at.id);
  if (!f) return null;
  const buffer = fs.readFileSync(f);
  const hash = sha256buf(buffer);
  if (at.file_sha256 && hash !== at.file_sha256) return null;
  const meta = await require('sharp')(buffer, { failOn: 'error' }).metadata().catch(() => null);
  if (!meta?.width) return null;
  return { buffer, sha256: hash, width: meta.width, height: meta.height, mime: `image/${meta.format === 'jpeg' ? 'jpeg' : meta.format}`, stored: true };
}
const hasOriginal = (at) => !!(at.file_sha256 && originalFile(at.id));

/** A tentativa expirou mas pode ser concluída com a imagem já gerada? (sem nova autorização) */
function recoverable(d, job, at) {
  if (!['unknown', 'interrupted'].includes(at.state) || at.error_code !== 'reserva_expirada') return { ok: false, motivo: `a tentativa está em "${at.state}"` };
  if (job.state !== 'retry_wait') return { ok: false, motivo: `o trabalho está em "${job.state}"` };
  if (Date.parse(iso(at.authorized_at)) + RECOVERY_GRACE_H * 3600e3 < _test.now()) return { ok: false, motivo: `passaram mais de ${RECOVERY_GRACE_H} h desde a autorização` };
  const last = d.prepare('SELECT id FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(job.id);
  if (last.id !== at.id) return { ok: false, motivo: 'já existe uma tentativa mais nova para esta receita' };
  // Retomar não gera nada: outra geração em andamento não impede concluir esta (sem bloqueio global)
  return { ok: true };
}

/** Próxima ação permitida para um trabalho/tentativa (texto para o agente). */
function nextAction(d, job, at) {
  const stored = at && hasOriginal(at);
  if (!at || TERMINAL.includes(job.state)) return { acao: 'nenhuma', texto: job.state === 'completed' ? 'Já publicada.' : `Trabalho encerrado (${job.state}).` };
  const rec = at && recoverable(d, job, at);
  if (['authorized', 'generating'].includes(at.state)) return { acao: 'concluir_fotografia', texto: 'Se a imagem JÁ foi gerada para esta receita, envie-a com concluir_fotografia (arquivo + avaliação). Se ainda não foi gerada, gere UMA imagem e depois chame concluir_fotografia.' };
  if (at.state === 'generated') return { acao: 'concluir_fotografia', texto: `Envie a imagem gerada (arquivo ${at.file_id || 'registrado'}) e a avaliação com concluir_fotografia.` };
  if (at.state === 'approved') return { acao: 'concluir_fotografia', texto: stored ? 'A imagem aprovada já está no servidor: chame concluir_fotografia SEM arquivo para publicar.' : 'Imagem aprovada: chame concluir_fotografia com o mesmo arquivo para publicar.' };
  if (at.state === 'uploading') return { acao: 'recuperar_trabalhos_interrompidos', texto: 'Publicação em andamento ou interrompida: aguarde ou rode recuperar_trabalhos_interrompidos (conclui a partir do arquivo guardado).' };
  if (rec?.ok) return { acao: 'concluir_fotografia', texto: `A reserva expirou, mas dá para concluir sem nova geração até ${new Date(Date.parse(iso(at.authorized_at)) + RECOVERY_GRACE_H * 3600e3).toISOString()}: ${stored ? 'o arquivo já está no servidor (chame concluir_fotografia sem arquivo).' : 'envie a MESMA imagem gerada com concluir_fotografia. Não gere outra.'}` };
  if (rec && !rec.ok && rec.ocupado) return { acao: 'aguardar', texto: rec.motivo };
  return { acao: 'solicitar_proxima_fotografia', texto: `Nada a retomar nesta tentativa (${at.state}${rec?.motivo ? `: ${rec.motivo}` : ''}).` };
}

/**
 * Retomada segura em outra mensagem/conversa: devolve os dados do trabalho e uma NOVA credencial para a mesma tentativa
 * (a anterior deixa de valer). Não cria autorização de geração e não consome saldo.
 */
function pending(ctx, a = {}) {
  const key = needKey(a.idempotency_key);
  const actor = actorOf(ctx);
  recover();
  const d = db.get();
  const prev = idemGet(d, 'pendente', key);
  if (prev) return prev;
  return db.tx(() => {
    let job = null;
    const jid = str(a.trabalho_id, 'trabalho_id', { required: false, max: 60 });
    const code = str(a.codigo_receita, 'codigo_receita', { required: false, max: 16 }).toUpperCase().replace(/^#/, '');
    if (jid) job = getJob(d, jid);
    else if (code) job = d.prepare('SELECT * FROM photo_jobs WHERE recipe_code = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(code);
    else {
      job = d.prepare(`SELECT * FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY (state IN ('reserved', 'generation_authorized', 'generating')) DESC, updated_at DESC LIMIT 1`).get(...ACTIVE);
      if (!job) { // a mais recente que ainda pode ser retomada
        for (const j of d.prepare("SELECT * FROM photo_jobs WHERE state = 'retry_wait' AND last_error = 'reserva_expirada' ORDER BY updated_at DESC LIMIT 10").all()) {
          const at = d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(j.id);
          if (at && recoverable(d, j, at).ok) { job = j; break; }
        }
      }
    }
    if (!job) throw err(404, 'nada_pendente', 'Nenhum trabalho fotográfico pendente para retomar. Use solicitar_proxima_fotografia para começar outro.');
    const at = d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(job.id);
    const rec = require('./recipes').getById(job.recipe_id);
    const next = nextAction(d, job, at);
    let token = null;
    if (at && next.acao === 'concluir_fotografia') { // nova credencial para a MESMA tentativa (não é nova autorização)
      token = crypto.randomBytes(32).toString('base64url');
      setAttempt(d, at.id, { auth_token_hash: sha(token) });
      if (ACTIVE.includes(job.state)) d.prepare('UPDATE photo_jobs SET reservation_token_hash = ? WHERE id = ?').run(sha(token), job.id);
      audit(d, { job: job.id, attempt: at.id, event: 'credencial.reemitida', detail: 'retomada (credencial anterior invalidada; nenhuma autorização nova)', actor });
    }
    const review = at && d.prepare('SELECT fidelity fidelidade, realism realismo, textures texturas, appetizing aparencia_apetitosa, lighting iluminacao, composition composicao, no_artifacts ausencia_artefatos, total nota_total, fidelity_confirmed fidelidade_confirmada, hard_failures rejeicoes, result resultado, justification justificativa FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
    const out = {
      status: 'ok',
      trabalho_id: job.id,
      tentativa_id: at?.id || null,
      codigo_receita: job.recipe_code,
      titulo: rec?.title || job.recipe_title,
      ingredientes: rec ? (rec.ingredients || []).map((i) => i.raw || [i.quantity, i.unit, i.name].filter(Boolean).join(' ')) : [],
      modo_de_preparo: rec ? (rec.steps || []).map((x, i) => `${i + 1}. ${x.text || x}`) : [],
      estado_trabalho: job.state,
      estado_tentativa: at?.state || null,
      arquivo_id: at?.file_id || null,
      arquivo_no_servidor: !!(at && hasOriginal(at)),
      credencial_retomada: token,
      hash_conteudo: job.content_hash,
      chave_idempotencia: at?.publish_key || null,
      avaliacao: review ? { ...review, fidelidade_confirmada: !!review.fidelidade_confirmada, rejeicoes: JSON.parse(review.rejeicoes || '[]') } : null,
      proxima_acao: next.acao,
      instrucao: next.texto,
      reserva_expira_em: iso(job.reserved_until),
      retomavel_ate: at ? new Date(Date.parse(iso(at.authorized_at)) + RECOVERY_GRACE_H * 3600e3).toISOString() : null,
      observacao: 'Esta retomada não cria autorização nova nem consome saldo. Use credencial_retomada no lugar do token anterior (que deixou de valer).',
    };
    idemSet(d, 'pendente', key, out);
    return out;
  }, { immediate: true });
}

/**
 * Conclusão em UMA chamada depois da geração: guarda o arquivo, registra a geração (se faltar), valida autorização e receita,
 * registra a avaliação, valida a imagem, aplica marca-d'água, converte para WebP 1536×1024, publica e confirma.
 * Imagem reprovada nunca é publicada; capa existente nunca é substituída.
 */
async function complete(ctx, a = {}) {
  const actor = actorOf(ctx);
  const d = db.get();
  const key = str(a.idempotency_key, 'idempotency_key');
  recover();
  // 1) Pré-checagem sem gravar nada (não baixa arquivo com credencial errada)
  const pre = (() => {
    const { job, at } = checkToken(d, a);
    if (key !== at.publish_key) throw err(400, 'chave_idempotencia_invalida', 'Use a chave_idempotencia desta tentativa (de solicitar_proxima_fotografia ou obter_trabalho_fotografico_pendente)');
    if (at.state === 'published') return { done: { status: 'ok', idempotente: true, receita: job.recipe_code, capa: at.cover_url, confirmado: true, observacao: 'Já publicada; nada foi repetido.' } };
    const saved = idemGet(d, 'concluir', key);
    if (saved) return { done: saved };
    if (controller(d).state === 'paused') throw err(423, 'producao_pausada', 'Produção pausada pelo administrador; nada foi publicado');
    if (str(a.codigo_receita, 'codigo_receita', { max: 16 }).toUpperCase().replace(/^#/, '') !== job.recipe_code) throw err(409, 'codigo_divergente', `codigo_receita não confere com o trabalho (#${job.recipe_code})`);
    if (str(a.hash_conteudo, 'hash_conteudo', { max: 100 }) !== job.content_hash) throw err(409, 'hash_divergente', 'hash_conteudo não confere com o emitido para este trabalho');
    const fresh = ['authorized', 'generating', 'generated', 'approved'].includes(at.state) && ACTIVE.includes(job.state) && (job.reserved_until >= sql() || (hasOriginal(at) && ['generated', 'approved'].includes(job.state)));
    const rec = !fresh && recoverable(d, job, at);
    if (!fresh && !rec.ok) {
      if (ACTIVE.includes(job.state) && job.reserved_until < sql()) throw err(410, 'reserva_expirada', 'A reserva expirou; use obter_trabalho_fotografico_pendente');
      throw err(409, at.state === 'rejected' ? 'imagem_rejeitada' : 'estado_invalido', at.state === 'rejected' ? 'Esta tentativa foi reprovada; imagens reprovadas não são publicadas.' : `Esta tentativa não pode ser concluída (${at.state}${rec?.motivo ? `: ${rec.motivo}` : ''})`);
    }
    const fid = a.arquivo && typeof a.arquivo === 'object' ? a.arquivo.file_id : null;
    if (fid && at.file_id && String(fid) !== at.file_id) throw err(409, 'arquivo_divergente', `Este não é o arquivo registrado para esta tentativa (${at.file_id})`);
    if (!a.arquivo && !a.fonte && !a.arquivo_id && !hasOriginal(at)) throw err(409, 'arquivo_necessario', 'O arquivo desta tentativa não está no servidor: envie a imagem gerada ("arquivo" no ChatGPT, ou fonte url/base64, ou o arquivo_id "img_…" de receber_imagem_universal / finalizar_transferencia_imagem). O servidor não consegue buscar arquivos do ChatGPT só pelo file_id.');
    if (a.arquivo_id !== undefined && !/^img_[0-9a-f]{20}$/.test(String(a.arquivo_id))) throw err(400, 'arquivo_id_invalido', 'arquivo_id deve ser o identificador interno "img_…" (de receber_imagem_universal ou finalizar_transferencia_imagem)');
    const v = at.state === 'approved' || (at.state === 'interrupted' && d.prepare("SELECT 1 FROM photo_quality_reviews WHERE attempt_id = ? AND result = 'aprovada'").get(at.id)) ? null : validateReview(a);
    return { job, at, v };
  })();
  if (pre.done) return pre.done;
  let { at } = pre;

  // 2) Recebe e guarda o arquivo ANTES de mudar estado (se cair depois, dá para retomar sem reenviar)
  // Qualquer modalidade (arquivo OpenAI, fonte url/base64, arquivo_id interno) passa pelo mesmo serviço de recebimento
  let file = null;
  let got = null;
  if (a.arquivo || a.fonte || a.arquivo_id) {
    try { got = await require('./imgxfer').resolveForPhoto(ctx, a); } catch (e) {
      const code = e.code || 'download_falhou';
      db.tx(() => audit(d, { job: pre.job.id, attempt: at.id, event: 'transferencia.falha', detail: `${code}: ${e.message}`, actor }));
      const resend = ['download_falhou', 'reenvio_necessario', 'url_expirada', 'download_lento'].includes(code);
      throw err(e.status && e.status < 500 ? e.status : 424, code, `${e.message}${resend ? ' Reenvie a mesma imagem (não gere outra).' : ''}`, e.extra || {});
    }
    file = got.file;
    if (pre.at.file_sha256 && file.sha256 !== pre.at.file_sha256) throw err(409, 'arquivo_divergente', 'Este arquivo é diferente do que já foi guardado para esta tentativa');
    storeOriginal(at, file);
  }

  // 3) Transação: registra geração (se faltar), avaliação e reserva o passo de publicação
  const claim = db.tx(() => {
    const job = getJob(d, pre.job.id);
    at = getAttempt(d, at.id);
    if (!sameHash(sha(a.token_autorizacao), at.auth_token_hash)) throw err(403, 'token_invalido', 'Credencial inválida (foi reemitida?)');
    const fileId = got ? String(got.externalId).slice(0, 200) : at.file_id;
    if (got) setAttempt(d, at.id, { transfer_source: got.source, client_origin: JSON.stringify(got.origin).slice(0, 400) });
    const r = recipeRow(d, job.recipe_id);
    const stop = (state, code, msg, status) => { setAttempt(d, at.id, { state: 'interrupted', error_code: code }); move(d, job, state, { actor, attempt: at.id, detail: msg, set: state === 'retry_wait' ? { next_attempt_at: sql(), last_error: code } : {} }); return { fail: err(status, code, msg) }; };
    if (!r || r.status !== 'published') return stop('skipped', 'receita_indisponivel', 'A receita foi excluída ou despublicada; nada foi publicado', 410);
    if (r.cover) return stop('skipped', 'capa_existente', 'A receita já tem capa; a capa existente foi preservada', 409);
    if (contentHash(job.recipe_id) !== job.content_hash) return stop('retry_wait', 'receita_alterada', 'A receita foi alterada depois da autorização; a imagem pode não corresponder mais. Peça nova autorização.', 409);
    const recovering = !ACTIVE.includes(job.state);
    const reserve = { reserved_until: sql(RESERVE_MIN * 60e3), heartbeat_at: sql(), worker_id: actor, reservation_token_hash: at.auth_token_hash, last_error: '' };
    if (['authorized', 'generating', 'unknown'].includes(at.state) || (at.state === 'interrupted' && pre.v)) {
      setAttempt(d, at.id, { state: 'generated', generated_at: sql(), file_id: fileId || '', error_code: '' });
      move(d, job, 'generated', { actor, attempt: at.id, detail: recovering ? 'retomada após reserva expirada' : 'registrada por concluir_fotografia', set: reserve });
      audit(d, { job: job.id, attempt: at.id, event: 'geracao.gerada', detail: `arquivo ${fileId || '?'}${recovering ? ' (retomada)' : ''}`, actor });
      at = getAttempt(d, at.id);
    }
    if (at.state === 'generated') {
      const out = applyReview(d, job, at, pre.v, pre.v.can ? 'aprovada' : 'rejeitada', actor);
      if (!pre.v.can) return { rejected: { ...out, status: 'rejeitada', publicada: false, motivo: pre.v.why, proximo_passo: `${out.proximo_passo} A imagem reprovada não foi publicada.` } };
      at = getAttempt(d, at.id);
    } else if (at.state === 'interrupted') { // já aprovada antes de a reserva expirar
      setAttempt(d, at.id, { state: 'approved', error_code: '' });
      move(d, job, 'approved', { actor, attempt: at.id, detail: 'retomada da imagem aprovada', set: reserve });
      at = getAttempt(d, at.id);
    }
    if (at.state !== 'approved' || job.state !== 'approved') throw err(409, 'estado_invalido', `Estado inesperado (${at.state}/${job.state})`);
    move(d, job, 'uploading', { actor, attempt: at.id, set: { reserved_until: sql(RESERVE_MIN * 60e3) } });
    setAttempt(d, at.id, { state: 'uploading' });
    return { job, at };
  }, { immediate: true });
  if (claim.fail) throw claim.fail;
  if (claim.rejected) { db.tx(() => idemSet(d, 'concluir', key, claim.rejected)); return claim.rejected; }
  // 4) Validação técnica, marca-d'água, WebP, publicação e confirmação
  const res = await publishCore(actor, claim.job, claim.at, { file, key });
  if (res?.status === 'ok' && got?.ref) require('./imgxfer').markUsed(got.ref, claim.at.id);
  db.tx(() => idemSet(d, 'concluir', key, res));
  return res;
}

/** Diagnóstico: o que está acontecendo e qual a próxima ação. */
async function diagnose() {
  recover();
  const d = db.get();
  const c = controller(d);
  const w = windowInfo(d);
  const now = sql();
  const active = d.prepare(`SELECT * FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')})`).all(...ACTIVE);
  const recoverables = [];
  for (const j of d.prepare("SELECT * FROM photo_jobs WHERE state = 'retry_wait' AND last_error = 'reserva_expirada' ORDER BY updated_at DESC LIMIT 20").all()) {
    const at = d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(j.id);
    const r = at && recoverable(d, j, at);
    if (r?.ok || r?.ocupado) recoverables.push({ trabalho_id: j.id, codigo: j.recipe_code, titulo: j.recipe_title, tentativa_id: at.id, estado_tentativa: at.state, arquivo_id: at.file_id || null, arquivo_no_servidor: hasOriginal(at), retomavel_ate: new Date(Date.parse(iso(at.authorized_at)) + RECOVERY_GRACE_H * 3600e3).toISOString() });
  }
  const calls = (() => { try { return d.prepare("SELECT * FROM mcp_call_log WHERE tool IN (" + PHOTO_TOOLS.map(() => '?').join(',') + ') ORDER BY id DESC LIMIT 15').all(...PHOTO_TOOLS); } catch { return []; } })();
  const lastErr = calls.find((x) => x.status !== 'ok');
  const lastAudit = d.prepare('SELECT * FROM photo_audit_logs ORDER BY id DESC LIMIT 1').get();
  const { staging, originals } = dirs();
  let storage;
  try {
    const st = fs.statfsSync(config.uploadsDir);
    const probe = path.join(staging, `.probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
    storage = { gravavel: true, livre_mb: Math.round((st.bavail * st.bsize) / 1048576), preparados: fs.readdirSync(staging).filter((f) => f.endsWith('.webp')).length, originais: fs.readdirSync(originals).length };
  } catch (e) { storage = { gravavel: false, erro: String(e.code || e.message).slice(0, 80) }; }
  let imaging;
  try {
    const sharp = require('sharp');
    const out = await sharp({ create: { width: 30, height: 20, channels: 3, background: '#c96' } }).composite(await require('./imagepipe').watermarkLayers(30, 20)).webp().toBuffer();
    imaging = { disponivel: out.length > 0, sharp: sharp.versions?.sharp || 'ok', marca_dagua: true, webp: true };
  } catch (e) { imaging = { disponivel: false, erro: String(e.message).slice(0, 120) }; }
  let integrity;
  try { integrity = d.prepare('PRAGMA quick_check(1)').get(); integrity = Object.values(integrity)[0]; } catch (e) { integrity = e.message; }
  const transfers = (() => { try { return d.prepare("SELECT created_at quando, tool ferramenta, error_code codigo, error_message erro FROM mcp_call_log WHERE error_code IN ('download_falhou', 'reenvio_necessario', 'imagem_corrompida', 'arquivo_necessario', 'arquivo_grande', 'falha_armazenamento', 'arquivo_divergente') ORDER BY id DESC LIMIT 10").all(); } catch { return []; } })();
  const stuck = active.filter((j) => j.reserved_until < now);
  let next;
  if (c.state === 'paused') next = 'Produção pausada: retome com retomar_producao_fotografica quando quiser.';
  else if (c.state === 'circuit_open') next = `Pausa automática por falhas até ${iso(c.circuit_until)}. Veja o último erro; depois use retomar_producao_fotografica.`;
  else if (!storage.gravavel) next = 'Armazenamento sem permissão de escrita: corrija o volume de dados antes de continuar.';
  else if (!imaging.disponivel) next = 'Processamento de imagens indisponível no servidor (sharp): reinstale a imagem Docker.';
  else if (active.length) next = `Há uma execução ativa (#${active[0].recipe_code}, ${active[0].state}). Chame obter_trabalho_fotografico_pendente e siga a próxima ação.`;
  else if (recoverables.some((x) => !x.ocupado)) next = `Há imagem que pode ser concluída sem nova geração (#${recoverables[0].codigo}). Chame obter_trabalho_fotografico_pendente e depois concluir_fotografia com a MESMA imagem.`;
  else if (w.saldo === 0) next = `Limite de 5 autorizações em 6 h atingido; próxima em ${w.proxima_autorizacao_disponivel}.`;
  else next = 'Tudo pronto: solicitar_proxima_fotografia.';
  return {
    status: 'ok',
    agora_utc: iso(now),
    estado_controlador: c.state,
    motivo: c.reason || null,
    falhas_tecnicas_seguidas: c.consecutive_tech_failures,
    alerta: c.alert || null,
    limite: w,
    trabalhos_ativos: active.map((j) => ({ trabalho_id: j.id, codigo: j.recipe_code, estado: j.state, reserva_expira_em: iso(j.reserved_until), reserva_valida: j.reserved_until >= now, credencial_valida_ate: iso(j.reserved_until) })),
    trabalhos_interrompidos_retomaveis: recoverables,
    reservas_vencidas_sem_tratar: stuck.length,
    ultima_operacao: calls[0] ? { quando: iso(calls[0].created_at), ferramenta: calls[0].tool, resultado: calls[0].status, correlacao_id: calls[0].correlation_id } : (lastAudit ? { quando: iso(lastAudit.created_at), evento: lastAudit.event, detalhe: lastAudit.detail } : null),
    ultimo_erro: lastErr ? { quando: iso(lastErr.created_at), ferramenta: lastErr.tool, codigo: lastErr.error_code, http: lastErr.http_status, mensagem: lastErr.error_message, correlacao_id: lastErr.correlation_id } : null,
    chamadas_recentes: calls.map((x) => ({ quando: iso(x.created_at), ferramenta: x.tool, resultado: x.status, codigo: x.error_code || null, ms: x.duration_ms, correlacao_id: x.correlation_id, trabalho_id: x.job_id || null })),
    armazenamento: storage,
    processamento_imagens: imaging,
    banco: { integridade: integrity, transacoes_pendentes_de_publicacao: active.filter((j) => j.state === 'uploading').length },
    problemas_transferencia: transfers.map((x) => ({ ...x, quando: iso(x.quando) })),
    proxima_acao_recomendada: next,
    limitacoes: [
      'O servidor não acessa arquivos do ChatGPT só pelo file_id: a imagem precisa ser enviada no parâmetro de arquivo.',
      'O servidor não consegue iniciar nem continuar uma execução do ChatGPT; após gerar a imagem, a conversa precisa chamar concluir_fotografia (na mesma ou em outra mensagem).',
      'Gerações feitas no ChatGPT fora deste fluxo não são contadas.',
    ],
  };
}
const PHOTO_TOOLS = ['obter_status_producao_fotografica', 'solicitar_proxima_fotografia', 'registrar_resultado_geracao', 'registrar_avaliacao_fotografica', 'publicar_fotografia_validada', 'concluir_fotografia', 'obter_trabalho_fotografico_pendente', 'recuperar_trabalhos_interrompidos', 'diagnosticar_producao_fotografica', 'pausar_producao_fotografica', 'retomar_producao_fotografica', 'obter_relatorio_producao_fotografica'];
const setAttemptTx = (id, cols) => db.tx(() => setAttempt(db.get(), id, cols));

/** Conversão própria (para distinguir falha de marca-d'água e de WebP) + verificação do resultado. */
async function processForPublication(buffer) {
  const sharp = require('sharp');
  const pipe = require('./imagepipe');
  const s = require('./settings').all();
  let base;
  try {
    base = await sharp(buffer, { limitInputPixels: pipe.MAX_PIXELS, failOn: 'error' }).rotate()
      .resize({ width: 1536, height: 1024, fit: 'cover', position: 'attention' }).toBuffer({ resolveWithObject: true });
  } catch { throw err(415, 'imagem_corrompida', 'A imagem está corrompida ou não pôde ser lida'); }
  let marked;
  try {
    fault('marca_dagua');
    marked = await sharp(base.data).composite(await pipe.watermarkLayers(base.info.width, base.info.height)).toBuffer();
  } catch (e) { throw err(424, 'falha_marca_dagua', `Não foi possível aplicar a marca-d'água (${e.message.slice(0, 80)})`); }
  let out;
  try {
    fault('webp');
    out = await sharp(marked).webp({ quality: s.imgQuality || 85, effort: 5, smartSubsample: true }).toBuffer({ resolveWithObject: true }); // sem metadados (EXIF/GPS) por padrão
  } catch (e) { throw err(424, 'falha_webp', `Falha na conversão para WebP (${e.message.slice(0, 80)})`); }
  const meta = await sharp(out.data).metadata();
  if (meta.format !== 'webp' || meta.width !== 1536 || meta.height !== 1024 || meta.exif) throw err(424, 'verificacao_falhou', 'O arquivo convertido não passou na verificação (formato/dimensões/metadados)');
  return { buffer: out.data, size: out.data.length, width: meta.width, height: meta.height, phash: await pipe.phash(buffer) };
}

// ---------------- administração ----------------
function setPaused(ctx, paused, reason = '') {
  const d = db.get();
  return db.tx(() => {
    const c = controller(d);
    if (paused) d.prepare("UPDATE photo_controller SET state = 'paused', reason = ?, changed_by = ?, updated_at = ? WHERE id = 1").run(String(reason || '').slice(0, 200), actorOf(ctx), sql());
    else d.prepare("UPDATE photo_controller SET state = 'running', reason = '', circuit_until = NULL, consecutive_tech_failures = 0, alert = '', changed_by = ?, updated_at = ? WHERE id = 1").run(actorOf(ctx), sql());
    audit(d, { event: paused ? 'controlador.pausado' : 'controlador.retomado', from: c.state, to: paused ? 'paused' : 'running', detail: reason, actor: actorOf(ctx) });
    return { status: 'ok', estado_controlador: paused ? 'paused' : 'running', anterior: c.state };
  }, { immediate: true });
}
/** Intervenções no trabalho: bloquear, desbloquear, liberar (revisão manual → fila), pular, reabrir (falhou → fila). */
function adminJob(ctx, id, action, note = '') {
  const d = db.get();
  const map = { bloquear: 'blocked', desbloquear: 'pending', liberar: 'pending', pular: 'skipped', reabrir: 'pending' };
  if (!map[action]) throw err(400, 'acao_invalida', `Ação inválida (use: ${Object.keys(map).join(', ')})`);
  return db.tx(() => {
    const job = getJob(d, id);
    if (!job) throw err(404, 'trabalho_inexistente', 'Trabalho não encontrado');
    if (action === 'bloquear' && ['uploading'].includes(job.state)) throw err(409, 'em_publicacao', 'O trabalho está publicando agora; tente em instantes');
    move(d, job, map[action], { actor: actorOf(ctx), detail: `admin: ${action}${note ? ` — ${note}` : ''}`, set: map[action] === 'pending' ? { consecutive_rejections: 0, next_attempt_at: null } : {} });
    audit(d, { job: id, event: `admin.${action}`, detail: note, actor: actorOf(ctx) });
    return { status: 'ok', trabalho_id: id, estado: job.state };
  }, { immediate: true });
}

// ---------------- leitura ----------------
function status() {
  recover();
  const d = db.get();
  const c = controller(d);
  const w = windowInfo(d);
  const total = d.prepare("SELECT COUNT(*) n FROM recipes WHERE status = 'published'").get().n;
  const withPhoto = d.prepare("SELECT COUNT(*) n FROM recipes WHERE status = 'published' AND cover IS NOT NULL AND cover != ''").get().n;
  const active = d.prepare(`SELECT id, recipe_code, recipe_title, state, reserved_until, attempts FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')})`).all(...ACTIVE).map((j) => ({ ...j, reserved_until: iso(j.reserved_until) }));
  const bloqueios = [];
  if (c.state === 'paused') bloqueios.push({ tipo: 'pausa_administrativa', motivo: c.reason, por: c.changed_by });
  if (c.state === 'circuit_open') bloqueios.push({ tipo: 'pausa_por_falhas', motivo: c.reason, ate: iso(c.circuit_until) });
  if (w.saldo === 0) bloqueios.push({ tipo: 'limite_janela', ate: w.proxima_autorizacao_disponivel });
  const gen = active.filter((j) => GEN_STAGE.includes(j.state));
  if (gen.length >= limits(d).concorrencia) bloqueios.push({ tipo: 'execucao_ativa', trabalho: gen[0].id });
  const blocked = d.prepare("SELECT COUNT(*) n FROM photo_jobs WHERE state = 'blocked'").get().n;
  const manual = d.prepare("SELECT COUNT(*) n FROM photo_jobs WHERE state = 'manual_review'").get().n;
  return {
    status: 'ok',
    total_receitas: total,
    receitas_com_fotografia: withPhoto,
    receitas_pendentes: total - withPhoto,
    trabalhos_ativos: active,
    tentativas_ultimas_6h: w.usadas,
    saldo_autorizacoes: w.saldo,
    limite: `${w.limite} autorizações a cada ${w.janela_horas} h (janela móvel)`,
    proxima_autorizacao_disponivel: w.proxima_autorizacao_disponivel,
    estado_controlador: c.state,
    motivo: c.reason || null,
    falhas_tecnicas_seguidas: c.consecutive_tech_failures,
    alerta: c.alert || null,
    bloqueios_ativos: bloqueios,
    trabalhos_bloqueados: blocked,
    revisao_manual: manual,
    ultimos_resultados: d.prepare('SELECT a.id tentativa_id, a.recipe_code codigo, j.recipe_title titulo, a.state estado, a.visual_score nota, a.error_code erro, a.rejection_reason motivo, a.cover_url capa, a.authorized_at autorizada_em, a.origin origem FROM photo_generation_attempts a JOIN photo_jobs j ON j.id = a.job_id ORDER BY a.authorized_at DESC, a.rowid DESC LIMIT 10').all().map((x) => ({ ...x, autorizada_em: iso(x.autorizada_em) })),
    observacao: 'Gerações feitas diretamente no ChatGPT, fora deste fluxo, não chegam ao servidor e não podem ser contadas automaticamente.',
  };
}
function report({ dias = 14 } = {}) {
  const d = db.get();
  const since = sql(-Math.min(365, Math.max(1, dias)) * 86400e3);
  const st = status();
  const byState = Object.fromEntries(d.prepare('SELECT state, COUNT(*) n FROM photo_jobs GROUP BY state').all().map((r) => [r.state, r.n]));
  const att = Object.fromEntries(d.prepare("SELECT state, COUNT(*) n FROM photo_generation_attempts WHERE origin != 'legado' GROUP BY state").all().map((r) => [r.state, r.n]));
  const tot = Object.values(att).reduce((s, n) => s + n, 0);
  const pub = att.published || 0;
  const reviews = d.prepare('SELECT COUNT(*) n, AVG(total) media, SUM(result = \'aprovada\') aprov FROM photo_quality_reviews').get();
  return {
    status: 'ok',
    periodo_dias: dias,
    progresso: { com_foto: st.receitas_com_fotografia, total: st.total_receitas, percentual: st.total_receitas ? Math.round((st.receitas_com_fotografia / st.total_receitas) * 1000) / 10 : 0 },
    trabalhos_por_estado: byState,
    tentativas_por_estado: att,
    tentativas_total: tot,
    taxa_sucesso: tot ? Math.round((pub / tot) * 1000) / 10 : 0,
    avaliacoes: { total: reviews.n, aprovadas: reviews.aprov || 0, reprovadas: reviews.n - (reviews.aprov || 0), nota_media: reviews.media ? Math.round(reviews.media * 10) / 10 : null },
    falhas_por_codigo: d.prepare("SELECT error_code codigo, COUNT(*) n FROM photo_generation_attempts WHERE error_code != '' AND authorized_at > ? GROUP BY error_code ORDER BY n DESC").all(since),
    producao_por_dia: d.prepare("SELECT substr(published_at, 1, 10) dia, COUNT(*) fotos FROM photo_generation_attempts WHERE state = 'published' AND origin != 'legado' AND published_at > ? GROUP BY dia ORDER BY dia").all(since),
    hoje: d.prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE state = 'published' AND published_at >= ?").get(sql().slice(0, 10)).n,
    limite: { usadas_6h: st.tentativas_ultimas_6h, saldo: st.saldo_autorizacoes, proxima: st.proxima_autorizacao_disponivel },
    estado_controlador: st.estado_controlador,
    erros_recentes: d.prepare("SELECT created_at quando, event evento, detail detalhe, job_id trabalho FROM photo_audit_logs WHERE event LIKE '%falha%' OR event LIKE '%alerta%' OR detail LIKE '%reserva expirou%' ORDER BY id DESC LIMIT 20").all().map((x) => ({ ...x, quando: iso(x.quando) })),
    observacao: 'A avaliação visual é feita pelo agente com visão e registrada aqui; é um julgamento qualitativo, não uma garantia matemática de qualidade.',
  };
}
function jobs({ estado = '', limite = 100 } = {}) {
  const d = db.get();
  const where = estado ? 'WHERE state = ?' : '';
  return d.prepare(`SELECT id, recipe_code, recipe_title, state, priority, attempts, consecutive_rejections, reserved_until, next_attempt_at, last_error, cover_url, created_at, updated_at, completed_at FROM photo_jobs ${where} ORDER BY updated_at DESC LIMIT ?`)
    .all(...(estado ? [estado] : []), Math.min(500, Math.max(1, limite)));
}
function attempts({ limite = 100 } = {}) {
  return db.get().prepare(`SELECT a.id, a.job_id, a.recipe_code, j.recipe_title, a.state, a.origin, a.file_sha256 != '' has_original, a.authorized_at, a.generated_at, a.published_at, a.visual_score, a.rejection_reason, a.error_code, a.cover_url,
      q.fidelity, q.realism, q.textures, q.appetizing, q.lighting, q.composition, q.no_artifacts, q.total, q.result, q.justification
    FROM photo_generation_attempts a JOIN photo_jobs j ON j.id = a.job_id LEFT JOIN photo_quality_reviews q ON q.attempt_id = a.id ORDER BY a.authorized_at DESC, a.rowid DESC LIMIT ?`).all(Math.min(1000, Math.max(1, limite)));
}
const auditLog = (limite = 200) => db.get().prepare('SELECT * FROM photo_audit_logs ORDER BY id DESC LIMIT ?').all(Math.min(2000, Math.max(1, limite)));
function originalFile(attemptId) {
  const { originals } = dirs();
  const f = fs.readdirSync(originals).find((x) => x.startsWith(`${String(attemptId).replace(/[^\w]/g, '')}.`));
  return f ? path.join(originals, f) : null;
}
function csv() {
  const rows = attempts({ limite: 1000 });
  const cols = ['id', 'recipe_code', 'recipe_title', 'state', 'origin', 'authorized_at', 'published_at', 'visual_score', 'error_code', 'rejection_reason', 'cover_url'];
  const q = (v) => { const s = String(v ?? ''); return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\n');
}

/** Ao iniciar o servidor: reconcilia o que ficou pela metade. */
function startup() {
  try { const r = recover({ startup: true, actor: 'reinicialização' }); if (r.reservas_expiradas || r.puladas) console.log(`📸 Produção de fotos: ${r.reservas_expiradas} trabalho(s) interrompido(s) reconciliado(s).`); return r; } catch (e) { console.error('[fotos] recuperação ao iniciar:', e.message); return null; }
}

/** Internos usados pelo motor universal (photoengine/photoworker): mesma máquina de estados, mesmas regras. */
const _internal = {
  db, err, sql, iso, sha, sameHash, newId, str, needKey, idemGet, idemSet, move, audit, setAttempt, setAttemptTx, getJob, getAttempt, recipeRow, contentHash,
  validateReview, applyReview, publishCore, storeOriginal, loadOriginal, hasOriginal, recoverable, nextAction, controller, windowInfo, checkLimits, limits,
  checkToken, recover, requestNext, TRANSITIONS, SCORE_MAX, HARD_FAILS, MIN_SCORE, _test,
  authorizeAttempt, generationPrompt, recipePayload, instructions, RESTRICTIONS, ACTIVE, GEN_STAGE, TERMINAL, RESERVE_MIN, RECOVERY_GRACE_H, LIMIT_DEFAULTS, actorOf, techFailure, backoffMs,
};
module.exports = {
  _internal, authorizeReserved, limits, generationPrompt,
  pending, complete, diagnose, PHOTO_TOOLS,
  startup, requestNext, recordGeneration, recordReview, publish, recover, setPaused, adminJob, status, report, jobs, attempts, auditLog, originalFile, csv,
  TRANSITIONS, SCORE_MAX, HARD_FAILS, LIMIT, WINDOW_H, MIN_SCORE, _test,
};
