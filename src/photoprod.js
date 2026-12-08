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
 * Limites (2.1): não há cota nem pausa global de geração. Cada integração tem a própria política (src/photopolicy.js);
 * este fluxo usa por padrão a do ChatGPT (cota local conservadora 5 em 6 h, contando aprovadas, rejeitadas,
 * interrompidas, com falha ou desconhecidas). Só gerações comprovadamente não iniciadas podem deixar de contar.
 * Gerações feitas direto no ChatGPT, fora deste fluxo, não chegam ao servidor e por isso não podem ser contadas.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const config = require('./config');

const LIMIT = 5; // 2.0: limite global antigo; na 2.1 vira a política local padrão do ChatGPT (photo_providers 'chatgpt')
const WINDOW_H = 6;
const P = () => require('./photopolicy');
const cfg = () => require('./photoconfig').get();
const RESERVE_MIN = Number(process.env.PHOTO_RESERVE_MINUTES) || 45;
const MAX_RESERVATION_H = 3; // heartbeats não estendem além disso (contado da autorização)
const MIN_SCORE = 95;
const MAX_REJECTIONS = 2; // reprovações visuais seguidas → revisão manual
const INFRA_ALERT_FAILURES = 3; // falhas de infraestrutura seguidas (publicação/banco) → alerta ao administrador (não pausa a geração)
const maxAttempts = () => cfg().max_tentativas; // tentativas por receita antes de "failed"
const RECOVERY_GRACE_H_DEFAULT = 24;
const graceH = () => cfg().recuperacao_horas || RECOVERY_GRACE_H_DEFAULT; // imagem gerada numa autorização que expirou ainda pode ser concluída (sem nova geração) por até 24 h
const SCORE_MAX = { fidelidade: 30, realismo: 25, texturas: 15, aparencia_apetitosa: 10, iluminacao: 10, composicao: 5, ausencia_artefatos: 5 };
const HARD_FAILS = { prato_incorreto: 'Prato incorreto', colagem: 'Colagem', montagem: 'Montagem', ingredientes_incompativeis: 'Ingredientes incompatíveis', imagem_repetida: 'Imagem repetida', texto_indesejado: 'Texto indesejado', artefatos_evidentes: 'Artefatos visuais evidentes' };

// Testes: relógio e pontos de falha injetáveis (nunca usados em produção)
const _test = { now: () => Date.now(), faults: {} };
const fault = (name) => { if (_test.faults[name]) { const f = _test.faults[name]; if (typeof f === 'function') f(); else throw Object.assign(new Error(`falha simulada: ${name}`), { code: name === 'banco' ? 'falha_banco' : name }); } };

const ACTIVE = ['reserved', 'generation_authorized', 'generating', 'generated', 'validating', 'approved', 'uploading'];
const TERMINAL = ['completed', 'failed', 'skipped'];
const TRANSITIONS = {
  pending: ['reserved', 'skipped', 'blocked'],
  reserved: ['generation_authorized', 'retry_wait', 'skipped', 'blocked'],
  generation_authorized: ['generating', 'generated', 'retry_wait', 'skipped', 'failed', 'blocked'],
  generating: ['generated', 'retry_wait', 'skipped', 'failed', 'blocked'],
  generated: ['validating', 'retry_wait', 'skipped', 'blocked'],
  validating: ['approved', 'rejected', 'retry_wait', 'skipped'],
  approved: ['uploading', 'retry_wait', 'skipped', 'blocked'],
  uploading: ['completed', 'approved', 'retry_wait', 'skipped', 'failed'],
  rejected: ['retry_wait', 'manual_review'],
  retry_wait: ['reserved', 'generated', 'approved', 'skipped', 'blocked', 'failed'], // generated/approved: retomada de tentativa expirada (sem nova geração)
  blocked: ['pending', 'skipped'],
  manual_review: ['pending', 'skipped', 'blocked'],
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
/**
 * Janela móvel de autorizações que CONTAM (counts_quota = 1; anexos manuais e gerações comprovadamente não iniciadas
 * e liberadas ficam fora). Sem providerIds = todas as integrações somadas (teto de infraestrutura opcional).
 * limite 0 = sem limite (ativo: false).
 */
function windowInfo(d, { providerId = null, providerIds = null, limit = null, hours = null } = {}) {
  const c = cfg();
  const lim = limit ?? c.limite_global;
  const win = hours ?? c.janela_horas;
  const since = sql(-win * 3600e3);
  const ids = providerIds || (providerId ? [providerId] : null);
  const rows = ids
    ? d.prepare(`SELECT authorized_at FROM photo_generation_attempts WHERE authorized_at > ? AND counts_quota = 1 AND provider_id IN (${ids.map(() => '?').join(',')}) ORDER BY authorized_at`).all(since, ...ids)
    : d.prepare("SELECT authorized_at FROM photo_generation_attempts WHERE authorized_at > ? AND counts_quota = 1 AND provider_id != 'manual' ORDER BY authorized_at").all(since);
  const used = rows.length;
  if (!(lim > 0)) return { ativo: false, limite: 0, janela_horas: win, usadas: used, saldo: null, proxima_autorizacao_disponivel: new Date(_test.now()).toISOString() };
  const next = used >= lim ? new Date(Date.parse(iso(rows[used - lim].authorized_at)) + win * 3600e3).toISOString() : null;
  return { ativo: true, limite: lim, janela_horas: win, usadas: used, saldo: Math.max(0, lim - used), proxima_autorizacao_disponivel: next || new Date(_test.now()).toISOString() };
}
/**
 * Proteções de INFRAESTRUTURA do Chef (não são cotas de fornecedor): teto global opcional e intervalo global opcional.
 * Ambos desligados por padrão (0).
 */
function infraCheck(d, { reserving = false } = {}) {
  const c = cfg();
  if (c.limite_global > 0) {
    const w = windowInfo(d);
    if (w.usadas >= w.limite) throw err(429, 'limite_infraestrutura', `Teto de infraestrutura do Chef: ${w.limite} gerações em ${w.janela_horas} h (todas as integrações somadas). Próxima em ${w.proxima_autorizacao_disponivel}. Configurável em Produção Fotográfica → Configuração (0 desliga).`, { proxima_autorizacao_disponivel: w.proxima_autorizacao_disponivel, usadas: w.usadas });
  }
  if (c.intervalo_minimo_segundos > 0 && !reserving) {
    const last = d.prepare("SELECT MAX(authorized_at) t FROM photo_generation_attempts WHERE counts_quota = 1 AND provider_id != 'manual'").get().t;
    const next = last ? Date.parse(iso(last)) + c.intervalo_minimo_segundos * 1000 : 0;
    if (next > _test.now()) throw err(429, 'intervalo_minimo', `Intervalo mínimo de infraestrutura entre gerações (${c.intervalo_minimo_segundos} s)`, { proxima_autorizacao_disponivel: new Date(next).toISOString() });
  }
}
/** Trabalho com operação viva no worker (publicação/geração em fila): a recuperação não mexe nele. */
function hasLiveOp(d, jobId) {
  try { return !!d.prepare("SELECT 1 FROM photo_operations WHERE job_id = ? AND state IN ('queued', 'running', 'retry_wait', 'waiting_provider')").get(jobId); } catch { return false; }
}
const activeCount = (d, exceptId = '') => d.prepare(`SELECT COUNT(*) n FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) AND id != ?`).get(...ACTIVE, exceptId).n;
/** Janela da política usada pelo fluxo legado (ChatGPT) — para os campos antigos de status/diagnóstico. */
function legacyWindow(d) {
  const p = d.prepare("SELECT * FROM photo_providers WHERE id = 'chatgpt'").get();
  return (p && P().quotaWindow(d, p)) || windowInfo(d, { providerId: 'chatgpt', limit: 0 });
}
/** Resumo de disponibilidade por integração (somente leitura). */
function providersBrief(d) {
  try { return d.prepare('SELECT * FROM photo_providers ORDER BY id').all().map((p) => { const s = P().statusOf(d, p); return { id: s.id, ativo: s.ativo, disponivel_para_gerar: s.disponivel_para_gerar, circuito: s.circuito.estado, cota: s.cota.ativa === false ? 'sem cota artificial' : `${s.cota.usadas}/${s.cota.limite} em ${s.cota.janela_horas} h`, proxima_autorizacao_disponivel: s.cota.proxima_autorizacao_disponivel || null }; }); } catch { return []; }
}
/**
 * Falha técnica. Com providerId: conta só para a política daquela integração (circuit breaker próprio; as demais seguem).
 * Sem providerId (publicação, banco, disco do Chef): só contador de infraestrutura + alerta — nunca pausa a geração.
 */
function techFailure(d, code, actor, providerId = null) {
  if (providerId) {
    const r = P().failure(d, providerId, code, actor);
    if (r.circuito_aberto) setImmediate(() => alertMail(`Integração ${providerId}: ${r.falhas_seguidas} falhas técnicas seguidas (última: ${code}). Só esta integração foi pausada; as demais e o recebimento de imagens continuam.`, `Chef: integração ${providerId} em pausa`));
    return r;
  }
  d.prepare('UPDATE photo_controller SET consecutive_tech_failures = consecutive_tech_failures + 1, updated_at = ? WHERE id = 1').run(sql());
  const c = d.prepare('SELECT * FROM photo_controller WHERE id = 1').get();
  audit(d, { event: 'infraestrutura.falha', detail: `${code} (${c.consecutive_tech_failures} seguida(s))`, actor });
  if (c.consecutive_tech_failures === INFRA_ALERT_FAILURES) {
    const msg = `${c.consecutive_tech_failures} falhas de infraestrutura seguidas no Chef (última: ${code}). A geração NÃO foi pausada; verifique disco/banco.`;
    d.prepare('UPDATE photo_controller SET alert = ?, updated_at = ? WHERE id = 1').run(`${sql()} UTC — ${msg}`, sql());
    audit(d, { event: 'controlador.alerta', detail: msg, actor });
    console.error(`[fotos] ALERTA: ${msg}`);
    setImmediate(() => alertMail(msg, 'Chef: falhas de infraestrutura na produção de fotos'));
  }
  return { contou: true, tipo: 'infraestrutura' };
}
/** Sucesso: zera o contador de infraestrutura e o da integração (fecha o circuito em meio-aberto). */
const techOk = (d, providerId = null) => {
  d.prepare('UPDATE photo_controller SET consecutive_tech_failures = 0 WHERE id = 1').run();
  if (providerId) P().success(d, providerId);
};
function alertMail(msg, subject = 'Chef: produção de fotos') {
  try {
    const mail = require('./mail');
    if (!mail.isConfigured()) return;
    const admin = db.get().prepare("SELECT email FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
    if (admin) mail.send({ to: admin.email, subject, text: `${msg}\n\nVeja em Painel → Produção de fotos.` }).catch(() => {});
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
    // Ao reiniciar o servidor, nenhuma publicação pode estar em andamento: "uploading" é sempre interrompido
    for (const job of d.prepare(`SELECT * FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) AND (reserved_until < ? OR (? AND state = 'uploading'))`).all(...ACTIVE, now, startup ? 1 : 0)) {
      if (hasLiveOp(d, job.id) && !(startup && job.state === 'uploading')) continue; // o worker conduz (tem lease e recuperação própria)
      const r = recipeRow(d, job.recipe_id);
      out.reservas_expiradas++;
      if (job.state === 'reserved') { // reserva SEM autorização de geração expirou: nada foi gerado, volta para a fila sem custo
        move(d, job, 'retry_wait', { actor, detail: 'reserva sem autorização expirou (nenhuma geração foi autorizada)', set: { next_attempt_at: sql(), last_error: 'reserva_expirada_sem_autorizacao', next_attempt_id: '' } });
        out.detalhes.push(`${job.recipe_code}: reserva sem autorização expirou`);
        continue;
      }
      const at = d.prepare("SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1").get(job.id);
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
        // Publicação conduzida pelo worker e interrompida pelo reinício, com a imagem aprovada guardada: volta para "aprovada"
        // (a reserva não expirou e nada foi perdido); a operação da fila refaz a publicação a partir do original.
        if (startup && job.state === 'uploading' && at && at.state === 'uploading' && hasLiveOp(d, job.id) && hasOriginal(at)) {
          out.reservas_expiradas--;
          setAttempt(d, at.id, { state: 'approved' });
          move(d, job, 'approved', { actor, attempt: at.id, detail: 'publicação interrompida pelo reinício: o worker refaz a partir do original aprovado' });
          out.detalhes.push(`${job.recipe_code}: publicação interrompida volta para a fila interna`);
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
      const graceMs = at ? Date.parse(iso(at.authorized_at)) + graceH() * 3600e3 - _test.now() : 0;
      move(d, job, job.attempts >= maxAttempts() ? 'failed' : 'retry_wait', { actor, attempt: at?.id, detail: 'reserva expirou (pode ser retomada com a imagem já gerada)', set: { next_attempt_at: sql(Math.max(backoffMs(job.attempts), graceMs)), last_error: 'reserva_expirada' } });
      out.detalhes.push(`${job.recipe_code}: reserva expirou (${at ? at.state : 'sem tentativa'})`);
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

// ---------------- operações ----------------
/** Seleção + reserva + autorização, atômicas. Devolve SÓ os dados de UMA receita. */
function requestNext(ctx, a = {}) {
  const key = needKey(a.idempotency_key);
  const actor = actorOf(ctx);
  const origin = a.origem === 'manual' ? 'manual' : 'auto';
  const uid = userIdOf(ctx);
  if (!uid) throw err(401, 'nao_autenticado', 'Operação de produção fotográfica exige usuário autenticado.');
  recover();
  const d = db.get();
  const prev = idemGet(d, 'solicitar', key);
  if (prev) return prev; // repetição da mesma chamada: mesma reserva, sem nova autorização
  return db.tx(() => {
    const again = idemGet(d, 'solicitar', key);
    if (again) return again;
    const c = controller(d);
    if (c.state === 'paused') throw err(423, 'producao_pausada', `Produção pausada pelo administrador${c.reason ? `: ${c.reason}` : ''}. Nenhuma geração foi autorizada. O recebimento de imagens já geradas continua funcionando.`);
    // Fluxo legado do ChatGPT: a política padrão é a do fornecedor "chatgpt" (cota local, pausa própria)
    const prov = P().resolveProvider(d, ctx, a.fornecedor || 'chatgpt');
    const active = d.prepare(`SELECT id, recipe_code, state, reserved_until FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY reserved_until`).get(...ACTIVE);
    if (active && activeCount(d) >= cfg().concorrencia) throw err(409, 'execucao_ativa', `Já existe uma execução ativa (trabalho ${active.id}, receita #${active.recipe_code}, estado ${active.state}). Conclua ou aguarde a reserva expirar (${iso(active.reserved_until)}).`, { trabalho_ativo: active.id, expira_em: iso(active.reserved_until) });
    const pol = P().checkGeneration(d, prov, { actor });
    infraCheck(d);
    const w = pol.cota;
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
    const token = crypto.randomBytes(32).toString('base64url'); // segredo interno (coluna única); nunca sai do servidor
    const attemptId = newId('pa');
    const until = sql(RESERVE_MIN * 60e3);
    move(d, job, 'reserved', { actor, set: { worker_id: actor, owner_user_id: uid, reservation_token_hash: sha(token), reserved_until: until, heartbeat_at: sql(), content_hash: hash, priority: pick.priority, recipe_title: rec.title, idempotency_key: key } });
    d.prepare('INSERT INTO photo_generation_attempts (id, job_id, recipe_code, auth_token_hash, authorized_at, state, origin, publish_key, provider_id, owner_user_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(attemptId, job.id, rec.code, sha(token), sql(), 'authorized', origin, `pub_${attemptId}`, prov.id, uid, sql());
    P().markProbe(d, prov, attemptId);
    fault('apos_autorizacao');
    move(d, job, 'generation_authorized', { actor, attempt: attemptId, set: { attempts: job.attempts + 1, provider_id: prov.id }, detail: `autorização ${origin} pela política ${prov.id}${w ? ` (${w.usadas + 1}/${w.limite} em ${w.janela_horas} h)` : ' (sem cota artificial)'}` });
    audit(d, { job: job.id, attempt: attemptId, event: 'autorizacao', detail: `autorização do usuário ${uid}; expira ${until} UTC`, actor });
    const result = {
      trabalho_id: job.id,
      tentativa_id: attemptId,
      codigo_receita: rec.code,
      titulo: rec.title,
      ingredientes: (rec.ingredients || []).map((i) => i.raw || [i.quantity, i.unit, i.name].filter(Boolean).join(' ')),
      modo_de_preparo: (rec.steps || []).map((s, i) => `${i + 1}. ${s.text || s}`),
      restricoes: RESTRICTIONS,
      instrucoes_fotograficas: instructions(rec),
      hash_conteudo: hash,
      chave_idempotencia: `pub_${attemptId}`,
      reserva_expira_em: iso(until),
      proximo_passo: 'Gere UMA imagem e, na MESMA resposta, chame concluir_fotografia com o arquivo gerado e a sua avaliação. Se a execução for interrompida, na próxima mensagem use obter_trabalho_fotografico_pendente (não gere outra imagem).',
    };
    idemSet(d, 'solicitar', key, result);
    return result;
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
/** id numérico do usuário autenticado (OAuth, chave de API ou sessão); null sem identidade. */
const userIdOf = (ctx) => { const n = Number(ctx?.user?.id); return Number.isInteger(n) && n > 0 ? n : null; };
/** Credencial antiga (opcional, compatibilidade): se vier, precisa conferir; nunca substitui a identidade. */
const legacyToken = (a) => { const t = a.credencial ?? a.token_autorizacao; return t === undefined || t === null || t === '' ? '' : str(t, 'credencial'); };
/**
 * Autorização pela IDENTIDADE do usuário autenticado — não por segredos devolvidos ao modelo.
 * trabalho_id/tentativa_id são só identificadores: o acesso vem do usuário autenticado (escopo admin já exigido na rota),
 * da propriedade do trabalho/tentativa, do estado e das regras de negócio (checadas por quem chama).
 *   modo 'dono'       — só quem reservou/autorizou (gerar, entregar, registrar resultado, concluir)
 *   modo 'avaliador'  — o dono ou outro usuário autenticado como avaliador independente
 *   modo 'publicador' — o dono ou quem registrou a aprovação desta imagem
 * Trabalhos antigos sem dono registrado passam a pertencer a quem os retoma, se o último executor era ele (ou ninguém).
 */
function access(d, ctx, job, at, a = {}, mode = 'dono') {
  const uid = userIdOf(ctx);
  if (!uid) throw err(401, 'nao_autenticado', 'Operação de produção fotográfica exige usuário autenticado (OAuth, chave de API ou sessão de administrador).');
  const tok = legacyToken(a);
  if (tok) {
    const h = at ? at.auth_token_hash : job.reservation_token_hash;
    if (!h || !sameHash(sha(tok), h)) throw err(403, 'credencial_invalida', 'A credencial informada não confere (ela é opcional: omita-a; o servidor usa a sua identidade autenticada).');
  }
  let owner = at?.owner_user_id ?? job.owner_user_id ?? null;
  if (owner == null && mode !== 'dono') return { isOwner: false }; // avaliar/publicar não "assume" trabalho antigo
  if (owner == null) {
    if (job.worker_id && job.worker_id !== actorOf(ctx)) throw err(403, 'trabalho_de_outro_usuario', 'Este trabalho foi iniciado por outro usuário.');
    owner = uid;
    if (at) setAttempt(d, at.id, { owner_user_id: uid });
    d.prepare('UPDATE photo_jobs SET owner_user_id = ? WHERE id = ? AND owner_user_id IS NULL').run(uid, job.id);
    audit(d, { job: job.id, attempt: at?.id || null, event: 'dono.registrado', detail: 'trabalho antigo sem dono registrado: assumido por quem o retomou', actor: actorOf(ctx) });
  }
  const isOwner = Number(owner) === uid;
  if (isOwner || mode === 'avaliador') return { isOwner };
  if (mode === 'publicador' && at) {
    const rv = d.prepare("SELECT reviewer FROM photo_quality_reviews WHERE attempt_id = ? AND result = 'aprovada'").get(at.id);
    const me = actorOf(ctx);
    if (rv && (rv.reviewer === me || rv.reviewer.startsWith(`${me} `))) return { isOwner };
  }
  throw err(403, 'trabalho_de_outro_usuario', 'Este trabalho pertence a outro usuário; só quem o reservou pode operá-lo (avaliação independente e publicação pelo avaliador que aprovou são as exceções).');
}
/** Trabalho + tentativa pelos ids, com autorização por identidade (ver access). */
function checkToken(d, a, ctx, mode = 'dono') {
  const job = getJob(d, str(a.trabalho_id, 'trabalho_id', { max: 60 }));
  const at = getAttempt(d, str(a.tentativa_id, 'tentativa_id', { max: 60 }));
  if (!job || !at || at.job_id !== job.id) throw err(404, 'tentativa_inexistente', 'Trabalho ou tentativa não encontrados (ou a tentativa não pertence a este trabalho)');
  const acc = access(d, ctx, job, at, a, mode);
  return { job: getJob(d, job.id), at: getAttempt(d, at.id), ...acc };
}

/** Resultado da geração (uma por autorização). */
function recordGeneration(ctx, a = {}) {
  const key = needKey(a.idempotency_key);
  const actor = actorOf(ctx);
  const d = db.get();
  const prev = idemGet(d, 'resultado', key);
  if (prev) return prev;
  const RES = ['solicitacao_enviada', 'iniciada', 'gerando', 'gerada', 'falha', 'nao_iniciada', 'recusada_pelo_gerador', 'desconhecido'];
  if (!RES.includes(a.resultado)) throw err(400, 'resultado_invalido', `resultado deve ser: ${RES.join(', ')}`);
  const fileId = fileIdOf(a.arquivo_id);
  const why = str(a.justificativa, 'justificativa', { required: false, max: 300 });
  recover(); // reserva vencida vira "retomável" antes de decidir
  return db.tx(() => {
    const { job, at } = checkToken(d, a, ctx);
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
    if (['solicitacao_enviada', 'iniciada', 'gerando'].includes(a.resultado)) {
      const cap = sql(Date.parse(iso(at.authorized_at)) - _test.now() + MAX_RESERVATION_H * 3600e3);
      const until = [sql(RESERVE_MIN * 60e3), cap].sort()[0];
      if (job.state === 'generation_authorized') move(d, job, 'generating', { actor, attempt: at.id });
      d.prepare('UPDATE photo_jobs SET heartbeat_at = ?, reserved_until = ? WHERE id = ?').run(sql(), until, job.id);
      setAttempt(d, at.id, { state: 'generating', ...(a.resultado === 'solicitacao_enviada' ? { request_sent_at: at.request_sent_at || sql() } : { started_at: at.started_at || sql(), request_sent_at: at.request_sent_at || sql() }) });
      out = { status: 'ok', estado: 'generating', reserva_expira_em: iso(until) };
    } else if (a.resultado === 'gerada') {
      if (!fileId) throw err(400, 'arquivo_id_obrigatorio', 'Informe arquivo_id (file_id da imagem gerada no ChatGPT, como texto)');
      setAttempt(d, at.id, { state: 'generated', generated_at: sql(), file_id: fileId, outcome: 'gerada' });
      move(d, job, 'generated', { actor, attempt: at.id, detail: why, set: { reserved_until: sql(RESERVE_MIN * 60e3), heartbeat_at: sql() } });
      P().success(d, at.provider_id, actor);
      out = { status: 'ok', estado: 'generated', proximo_passo: 'Conclua com concluir_fotografia (envie o arquivo + a avaliação) — ou avalie com registrar_avaliacao_fotografica e publique com publicar_fotografia_validada.' };
    } else {
      const given = str(a.codigo_erro, 'codigo_erro', { required: false, max: 60 });
      const notStarted = a.resultado === 'nao_iniciada' || /nao_iniciad|not_started/i.test(given);
      const code = a.resultado === 'recusada_pelo_gerador' ? 'recusa_gerador' : a.resultado === 'desconhecido' ? 'resultado_desconhecido' : notStarted ? (given || 'GERACAO_NAO_INICIADA') : (given || 'falha_geracao');
      const outcome = a.resultado === 'recusada_pelo_gerador' ? 'recusada' : a.resultado === 'desconhecido' ? 'desconhecido' : notStarted ? 'nao_iniciada' : 'falha';
      setAttempt(d, at.id, { state: a.resultado === 'desconhecido' ? 'unknown' : 'failed', error_code: code, rejection_reason: why, outcome });
      // Declaração do cliente: só devolve capacidade se a política da integração aceitar declaração ("liberar_declarada")
      const rel = notStarted ? P().notStarted(d, getAttempt(d, at.id), { verificado: false, motivo: `${code}${why ? `: ${why}` : ''}`, actor }) : null;
      const j2 = getJob(d, job.id);
      const final = j2.attempts >= maxAttempts();
      move(d, j2, final ? 'failed' : 'retry_wait', { actor, attempt: at.id, detail: `${code}${why ? `: ${why}` : ''}`, set: { next_attempt_at: sql(backoffMs(j2.attempts)), last_error: code } });
      const br = a.resultado === 'falha' || notStarted ? techFailure(d, code, actor, at.provider_id) : null;
      out = {
        status: 'ok', estado: getJob(d, job.id).state, fornecedor: at.provider_id,
        saldo_devolvido: !!rel?.liberada,
        observacao: rel?.liberada ? 'A política desta integração aceita a declaração de não início: a autorização deixou de contar na cota (histórico preservado).'
          : 'A autorização continua contando na cota desta integração (resultado desconhecido ou não início sem verificação pelo Chef). Isso não afeta outras integrações.',
        ...(br?.circuito_aberto ? { integracao_pausada: true, aviso: `A integração ${at.provider_id} entrou em pausa preventiva; as demais integrações e o recebimento de imagens continuam.` } : {}),
      };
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
    const { job, at } = checkToken(d, a, ctx);
    if (at.state !== 'generated') throw err(409, 'estado_invalido', `A tentativa está em "${at.state}"; só imagens geradas (e ainda não avaliadas) podem ser avaliadas`);
    if (job.state !== 'generated') throw err(409, 'estado_invalido', `O trabalho está em "${job.state}"`);
    if (job.reserved_until < sql()) throw err(410, 'reserva_expirada', 'A reserva expirou; use obter_trabalho_fotografico_pendente para retomar');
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
    d.prepare('INSERT INTO photo_quality_reviews (attempt_id, fidelity, realism, textures, appetizing, lighting, composition, no_artifacts, total, fidelity_confirmed, hard_failures, result, justification, reviewer, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(at.id, n.fidelidade, n.realismo, n.texturas, n.aparencia_apetitosa, n.iluminacao, n.composicao, n.ausencia_artefatos, total, a.fidelidade_confirmada === true ? 1 : 0, JSON.stringify(hard), a.resultado, just.slice(0, 1000), actor, sql());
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
      techOk(d, at.provider_id);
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
    const { job, at } = checkToken(d, a, ctx, 'publicador');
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
        move(d, j, j.attempts >= maxAttempts() ? 'failed' : 'retry_wait', { actor, attempt: at.id, detail: e.message, set: { next_attempt_at: sql(), last_error: e.code } });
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
  if (Date.parse(iso(at.authorized_at)) + graceH() * 3600e3 < _test.now()) return { ok: false, motivo: `passaram mais de ${graceH()} h desde a autorização` };
  const last = d.prepare('SELECT id FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(job.id);
  if (last.id !== at.id) return { ok: false, motivo: 'já existe uma tentativa mais nova para esta receita' };
  const other = d.prepare(`SELECT id, recipe_code FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) AND id != ?`).get(...ACTIVE, job.id);
  if (other && activeCount(d, job.id) >= cfg().concorrencia) return { ok: false, motivo: `outra execução está ativa (#${other.recipe_code}); conclua-a primeiro`, ocupado: true };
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
  if (rec?.ok) return { acao: 'concluir_fotografia', texto: `A reserva expirou, mas dá para concluir sem nova geração até ${new Date(Date.parse(iso(at.authorized_at)) + graceH() * 3600e3).toISOString()}: ${stored ? 'o arquivo já está no servidor (chame concluir_fotografia sem arquivo).' : 'envie a MESMA imagem gerada com concluir_fotografia. Não gere outra.'}` };
  if (rec && !rec.ok && rec.ocupado) return { acao: 'aguardar', texto: rec.motivo };
  return { acao: 'solicitar_proxima_fotografia', texto: `Nada a retomar nesta tentativa (${at.state}${rec?.motivo ? `: ${rec.motivo}` : ''}).` };
}

/**
 * Retomada segura em outra mensagem/conversa: devolve os dados do trabalho da MESMA tentativa ao seu dono (identificado pela
 * autenticação; nenhum segredo é devolvido). Não cria autorização de geração e não consome saldo.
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
    else { // só trabalhos do próprio usuário (ou antigos sem dono registrado)
      const uid = userIdOf(ctx);
      job = d.prepare(`SELECT * FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) AND (owner_user_id = ? OR owner_user_id IS NULL) LIMIT 1`).get(...ACTIVE, uid);
      if (!job) { // a mais recente que ainda pode ser retomada
        for (const j of d.prepare("SELECT * FROM photo_jobs WHERE state = 'retry_wait' AND last_error = 'reserva_expirada' AND (owner_user_id = ? OR owner_user_id IS NULL) ORDER BY updated_at DESC LIMIT 10").all(uid)) {
          const at = d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(j.id);
          if (at && recoverable(d, j, at).ok) { job = j; break; }
        }
      }
    }
    if (!job) throw err(404, 'nada_pendente', 'Nenhum trabalho fotográfico pendente para retomar. Use solicitar_proxima_fotografia para começar outro.');
    let at = d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(job.id);
    if (at) { access(d, ctx, job, at, {}); at = getAttempt(d, at.id); } // só o dono retoma (sem segredo devolvido ao cliente)
    else if (job.owner_user_id != null && job.owner_user_id !== userIdOf(ctx)) throw err(403, 'trabalho_de_outro_usuario', 'Este trabalho pertence a outro usuário.');
    const rec = require('./recipes').getById(job.recipe_id);
    const next = nextAction(d, job, at);
    if (at && next.acao === 'concluir_fotografia') audit(d, { job: job.id, attempt: at.id, event: 'retomada', detail: 'retomada pelo dono (nenhuma autorização nova)', actor });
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
      hash_conteudo: job.content_hash,
      chave_idempotencia: at?.publish_key || null,
      avaliacao: review ? { ...review, fidelidade_confirmada: !!review.fidelidade_confirmada, rejeicoes: JSON.parse(review.rejeicoes || '[]') } : null,
      proxima_acao: next.acao,
      instrucao: next.texto,
      reserva_expira_em: iso(job.reserved_until),
      retomavel_ate: at ? new Date(Date.parse(iso(at.authorized_at)) + graceH() * 3600e3).toISOString() : null,
      observacao: 'Esta retomada não cria autorização nova nem consome saldo. Continue com trabalho_id e tentativa_id: o servidor reconhece você pela sua autenticação (não há credencial a repassar).',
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
  // 1) Pré-checagem (não baixa arquivo de quem não é o dono do trabalho)
  const pre = (() => {
    const { job, at } = db.tx(() => checkToken(d, a, ctx), { immediate: true });
    if (key !== at.publish_key) throw err(400, 'chave_idempotencia_invalida', 'Use a chave_idempotencia desta tentativa (de solicitar_proxima_fotografia ou obter_trabalho_fotografico_pendente)');
    if (at.state === 'published') return { done: { status: 'ok', idempotente: true, receita: job.recipe_code, capa: at.cover_url, confirmado: true, observacao: 'Já publicada; nada foi repetido.' } };
    const saved = idemGet(d, 'concluir', key);
    if (saved) return { done: saved };
    if (controller(d).state === 'paused') throw err(423, 'producao_pausada', 'Produção pausada pelo administrador; nada foi publicado');
    if (str(a.codigo_receita, 'codigo_receita', { max: 16 }).toUpperCase().replace(/^#/, '') !== job.recipe_code) throw err(409, 'codigo_divergente', `codigo_receita não confere com o trabalho (#${job.recipe_code})`);
    if (str(a.hash_conteudo, 'hash_conteudo', { max: 100 }) !== job.content_hash) throw err(409, 'hash_divergente', 'hash_conteudo não confere com o emitido para este trabalho');
    const fresh = ['authorized', 'generating', 'generated', 'approved'].includes(at.state) && ACTIVE.includes(job.state) && job.reserved_until >= sql();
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
    access(d, ctx, job, at, a); // a identidade continua sendo a do dono (sem segredo a revalidar)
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
async function diagnose() { // somente leitura: a recuperação roda no worker e nas operações de escrita
  const d = db.get();
  const c = controller(d);
  const w = legacyWindow(d);
  const chat = d.prepare("SELECT * FROM photo_providers WHERE id = 'chatgpt'").get();
  const chatB = chat ? P().breaker(d, chat, { write: false }) : null;
  const now = sql();
  const active = d.prepare(`SELECT * FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')})`).all(...ACTIVE);
  const recoverables = [];
  for (const j of d.prepare("SELECT * FROM photo_jobs WHERE state = 'retry_wait' AND last_error = 'reserva_expirada' ORDER BY updated_at DESC LIMIT 20").all()) {
    const at = d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(j.id);
    const r = at && recoverable(d, j, at);
    if (r?.ok || r?.ocupado) recoverables.push({ trabalho_id: j.id, codigo: j.recipe_code, titulo: j.recipe_title, tentativa_id: at.id, estado_tentativa: at.state, arquivo_id: at.file_id || null, arquivo_no_servidor: hasOriginal(at), retomavel_ate: new Date(Date.parse(iso(at.authorized_at)) + graceH() * 3600e3).toISOString() });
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
  else if (chatB?.estado === 'OPEN') next = `A integração chatgpt está em pausa preventiva até ${chatB.ate || '(retomada manual)'} (${chatB.motivo}). Só ela: outras integrações e o envio de imagens já geradas continuam. Retome com retomar_fornecedor_fotografico.`;
  else if (chat?.admin_paused) next = 'A integração chatgpt foi pausada pelo administrador; outras integrações e o envio de imagens já geradas continuam.';
  else if (!storage.gravavel) next = 'Armazenamento sem permissão de escrita: corrija o volume de dados antes de continuar.';
  else if (!imaging.disponivel) next = 'Processamento de imagens indisponível no servidor (sharp): reinstale a imagem Docker.';
  else if (active.length) next = `Há uma execução ativa (#${active[0].recipe_code}, ${active[0].state}). Chame obter_trabalho_fotografico_pendente e siga a próxima ação.`;
  else if (recoverables.some((x) => !x.ocupado)) next = `Há imagem que pode ser concluída sem nova geração (#${recoverables[0].codigo}). Chame obter_trabalho_fotografico_pendente e depois concluir_fotografia com a MESMA imagem.`;
  else if (w.saldo === 0) next = `Cota local da integração chatgpt (${w.limite} em ${w.janela_horas} h) atingida; próxima em ${w.proxima_autorizacao_disponivel}. Imagens já geradas ainda podem ser entregues.`;
  else next = 'Tudo pronto: solicitar_proxima_fotografia.';
  return {
    status: 'ok',
    agora_utc: iso(now),
    estado_controlador: c.state,
    motivo: c.reason || null,
    falhas_tecnicas_seguidas: chat ? chat.consecutive_failures : 0,
    falhas_infraestrutura_seguidas: c.consecutive_tech_failures,
    alerta: c.alert || null,
    limite: { ...w, fornecedor: 'chatgpt', observacao: 'política local do Chef para o ChatGPT, não a cota oficial da OpenAI' },
    fornecedores: providersBrief(d),
    trabalhos_ativos: active.map((j) => ({ trabalho_id: j.id, codigo: j.recipe_code, estado: j.state, reserva_expira_em: iso(j.reserved_until), reserva_valida: j.reserved_until >= now })),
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
      'A cota do ChatGPT aqui é uma política local e conservadora do Chef; a cota real da OpenAI não é consultada.',
    ],
  };
}
const PHOTO_TOOLS = ['obter_status_producao_fotografica', 'solicitar_proxima_fotografia', 'registrar_resultado_geracao', 'registrar_avaliacao_fotografica', 'publicar_fotografia_validada', 'concluir_fotografia', 'obter_trabalho_fotografico_pendente', 'recuperar_trabalhos_interrompidos', 'diagnosticar_producao_fotografica', 'pausar_producao_fotografica', 'retomar_producao_fotografica', 'obter_relatorio_producao_fotografica',
  // motor 2.0 e recebimento universal (antes ficavam fora do diagnóstico: um bloqueio no cliente não aparecia aqui)
  'concluir_fotografia_universal', 'descobrir_capacidades_fotograficas', 'obter_proxima_tarefa_fotografica', 'autorizar_geracao_fotografica', 'entregar_fotografia', 'registrar_avaliacao_imagem',
  'solicitar_publicacao_imagem', 'consultar_trabalho_fotografico', 'listar_trabalhos_pendentes', 'reconciliar_trabalhos_fotograficos', 'diagnosticar_producao_universal', 'gerar_com_fornecedor',
  // 2.1: políticas por fornecedor
  'listar_fornecedores_fotograficos', 'consultar_politica_fornecedor', 'configurar_politica_fornecedor', 'obter_status_fornecedor', 'pausar_fornecedor_fotografico', 'retomar_fornecedor_fotografico'];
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
  const out = db.tx(() => {
    const c = controller(d);
    if (paused) d.prepare("UPDATE photo_controller SET state = 'paused', reason = ?, changed_by = ?, updated_at = ? WHERE id = 1").run(String(reason || '').slice(0, 200), actorOf(ctx), sql());
    else d.prepare("UPDATE photo_controller SET state = 'running', reason = '', circuit_until = NULL, consecutive_tech_failures = 0, alert = '', changed_by = ?, updated_at = ? WHERE id = 1").run(actorOf(ctx), sql());
    audit(d, { event: paused ? 'controlador.pausado' : 'controlador.retomado', from: c.state, to: paused ? 'paused' : 'running', detail: reason, actor: actorOf(ctx) });
    // Publicações que esperavam a pausa de manutenção voltam já para a fila do worker
    if (!paused) d.prepare("UPDATE photo_operations SET next_run_at = ?, updated_at = ? WHERE state = 'retry_wait' AND error_code = 'producao_pausada'").run(sql(), sql());
    return { status: 'ok', estado_controlador: paused ? 'paused' : 'running', anterior: c.state };
  }, { immediate: true });
  if (!paused) setImmediate(() => { try { require('./photoengine').kick(); } catch { /* worker opcional */ } });
  return out;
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
function status() { // somente leitura (readOnlyHint): não chama recover()
  const d = db.get();
  const c = controller(d);
  const w = legacyWindow(d);
  const chat = d.prepare("SELECT * FROM photo_providers WHERE id = 'chatgpt'").get();
  const chatB = chat ? P().breaker(d, chat, { write: false }) : null;
  const total = d.prepare("SELECT COUNT(*) n FROM recipes WHERE status = 'published'").get().n;
  const withPhoto = d.prepare("SELECT COUNT(*) n FROM recipes WHERE status = 'published' AND cover IS NOT NULL AND cover != ''").get().n;
  const active = d.prepare(`SELECT id, recipe_code, recipe_title, state, reserved_until, attempts FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')})`).all(...ACTIVE).map((j) => ({ ...j, reserved_until: iso(j.reserved_until) }));
  const bloqueios = [];
  if (c.state === 'paused') bloqueios.push({ tipo: 'pausa_administrativa', motivo: c.reason, por: c.changed_by });
  if (chatB?.estado === 'OPEN') bloqueios.push({ tipo: 'pausa_por_falhas', fornecedor: 'chatgpt', motivo: chatB.motivo, ate: chatB.ate, observacao: 'só a integração chatgpt; as demais e o envio de imagens continuam' });
  if (chat?.admin_paused) bloqueios.push({ tipo: 'fornecedor_pausado', fornecedor: 'chatgpt', motivo: chat.admin_pause_reason });
  if (w.saldo === 0) bloqueios.push({ tipo: 'limite_janela', fornecedor: 'chatgpt', ate: w.proxima_autorizacao_disponivel });
  if (active.length) bloqueios.push({ tipo: 'execucao_ativa', trabalho: active[0].id });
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
    limite: w.ativo ? `${w.limite} autorizações a cada ${w.janela_horas} h (janela móvel) — política local da integração chatgpt` : 'sem cota artificial na integração chatgpt',
    proxima_autorizacao_disponivel: w.proxima_autorizacao_disponivel,
    estado_controlador: c.state,
    motivo: c.reason || null,
    falhas_tecnicas_seguidas: chat ? chat.consecutive_failures : 0,
    fornecedores: providersBrief(d),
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
    limite: { fornecedor: 'chatgpt', usadas_6h: st.tentativas_ultimas_6h, saldo: st.saldo_autorizacoes, proxima: st.proxima_autorizacao_disponivel },
    por_fornecedor: (() => { try { return Object.fromEntries(d.prepare('SELECT id FROM photo_providers ORDER BY id').all().map((p) => [p.id, P().stats(d, p.id, { dias })])); } catch { return {}; } })(),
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

module.exports = {
  pending, complete, diagnose, PHOTO_TOOLS,
  startup, requestNext, recordGeneration, recordReview, publish, recover, setPaused, adminJob, status, report, jobs, attempts, auditLog, originalFile, csv,
  TRANSITIONS, SCORE_MAX, HARD_FAILS, LIMIT, WINDOW_H, MIN_SCORE, _test,
  // Usados pelo motor universal (src/photoengine.js): mesmas regras, mesma máquina de estados
  _internals: {
    err, sql, iso, sha, newId, sameHash, actorOf, str, needKey, idemGet, idemSet, audit, move, setAttempt, getJob, getAttempt, recipeRow, contentHash,
    controller, windowInfo, infraCheck, techFailure, techOk, recover, pickCandidate, instructions, RESTRICTIONS, checkToken, access, userIdOf, validateReview, applyReview, storeOriginal,
    loadOriginal, hasOriginal, originalFile, publishCore, finishFromStaging, recoverable, nextAction, backoffMs, maxAttempts, graceH, activeCount, hasLiveOp,
    ACTIVE, TERMINAL, RESERVE_MIN, dirs,
  },
};
