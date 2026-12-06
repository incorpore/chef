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
  retry_wait: ['reserved', 'skipped', 'blocked', 'failed'],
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
function windowInfo(d) {
  const since = sql(-WINDOW_H * 3600e3);
  const rows = d.prepare('SELECT authorized_at FROM photo_generation_attempts WHERE authorized_at > ? ORDER BY authorized_at').all(since);
  const used = rows.length;
  const next = used >= LIMIT ? new Date(Date.parse(iso(rows[used - LIMIT].authorized_at)) + WINDOW_H * 3600e3).toISOString() : null;
  return { limite: LIMIT, janela_horas: WINDOW_H, usadas: used, saldo: Math.max(0, LIMIT - used), proxima_autorizacao_disponivel: next || new Date(_test.now()).toISOString() };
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
    // Ao reiniciar o servidor, nenhuma publicação pode estar em andamento: "uploading" é sempre interrompido
    for (const job of d.prepare(`SELECT * FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) AND (reserved_until < ? OR (? AND state = 'uploading'))`).all(...ACTIVE, now, startup ? 1 : 0)) {
      const at = d.prepare("SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1").get(job.id);
      const r = recipeRow(d, job.recipe_id);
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
      move(d, job, job.attempts >= MAX_ATTEMPTS ? 'failed' : 'retry_wait', { actor, attempt: at?.id, detail: 'reserva expirou', set: { next_attempt_at: sql(backoffMs(job.attempts)), last_error: 'reserva_expirada' } });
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
  recover();
  const d = db.get();
  const prev = idemGet(d, 'solicitar', key);
  if (prev) return prev; // repetição da mesma chamada: mesma reserva, sem nova autorização
  return db.tx(() => {
    const again = idemGet(d, 'solicitar', key);
    if (again) return again;
    const c = controller(d);
    if (c.state === 'paused') throw err(423, 'producao_pausada', `Produção pausada pelo administrador${c.reason ? `: ${c.reason}` : ''}. Nenhuma geração foi autorizada.`);
    if (c.state === 'circuit_open') throw err(423, 'pausa_por_falhas', `Produção pausada temporariamente após falhas técnicas seguidas. Volta em ${iso(c.circuit_until)}.`, { volta_em: iso(c.circuit_until) });
    const active = d.prepare(`SELECT id, recipe_code, state, reserved_until FROM photo_jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')})`).get(...ACTIVE);
    if (active) throw err(409, 'execucao_ativa', `Já existe uma execução ativa (trabalho ${active.id}, receita #${active.recipe_code}, estado ${active.state}). Conclua ou aguarde a reserva expirar (${iso(active.reserved_until)}).`, { trabalho_ativo: active.id, expira_em: iso(active.reserved_until) });
    const w = windowInfo(d);
    if (w.usadas >= LIMIT) throw err(429, 'limite_janela', `Limite de ${LIMIT} autorizações em ${WINDOW_H} h atingido. Próxima autorização disponível em ${w.proxima_autorizacao_disponivel}.`, { proxima_autorizacao_disponivel: w.proxima_autorizacao_disponivel, usadas: w.usadas });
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
    move(d, job, 'reserved', { actor, set: { worker_id: actor, reservation_token_hash: sha(token), reserved_until: until, heartbeat_at: sql(), content_hash: hash, priority: pick.priority, recipe_title: rec.title, idempotency_key: key } });
    d.prepare('INSERT INTO photo_generation_attempts (id, job_id, recipe_code, auth_token_hash, authorized_at, state, origin, publish_key, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(attemptId, job.id, rec.code, sha(token), sql(), 'authorized', origin, `pub_${attemptId}`, sql());
    fault('apos_autorizacao');
    move(d, job, 'generation_authorized', { actor, attempt: attemptId, set: { attempts: job.attempts + 1 }, detail: `autorização ${origin} (${w.usadas + 1}/${LIMIT} na janela)` });
    audit(d, { job: job.id, attempt: attemptId, event: 'autorizacao', detail: `token emitido; expira ${until} UTC`, actor });
    const result = {
      trabalho_id: job.id,
      tentativa_id: attemptId,
      token_autorizacao: token,
      codigo_receita: rec.code,
      titulo: rec.title,
      ingredientes: (rec.ingredients || []).map((i) => i.raw || [i.quantity, i.unit, i.name].filter(Boolean).join(' ')),
      modo_de_preparo: (rec.steps || []).map((s, i) => `${i + 1}. ${s.text || s}`),
      restricoes: RESTRICTIONS,
      instrucoes_fotograficas: instructions(rec),
      hash_conteudo: hash,
      chave_idempotencia: `pub_${attemptId}`,
      reserva_expira_em: iso(until),
    };
    idemSet(d, 'solicitar', key, result);
    return result;
  }, { immediate: true });
}

function checkToken(d, a) {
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
  const RES = ['gerando', 'gerada', 'falha', 'recusada_pelo_gerador', 'desconhecido'];
  if (!RES.includes(a.resultado)) throw err(400, 'resultado_invalido', `resultado deve ser: ${RES.join(', ')}`);
  return db.tx(() => {
    const { job, at } = checkToken(d, a);
    if (!['authorized', 'generating'].includes(at.state)) throw err(409, 'token_usado', `Esta autorização já foi usada (tentativa ${at.state}). Uma geração por autorização: peça a próxima com solicitar_proxima_fotografia.`);
    if (!['generation_authorized', 'generating'].includes(job.state)) throw err(409, 'estado_invalido', `O trabalho está em "${job.state}"; não aceita resultado de geração`);
    if (job.reserved_until < sql()) throw err(410, 'reserva_expirada', 'A reserva expirou; rode recuperar_trabalhos_interrompidos e peça nova autorização');
    const why = String(a.justificativa || '').slice(0, 300);
    let out;
    if (a.resultado === 'gerando') {
      const cap = sql(Date.parse(iso(at.authorized_at)) - _test.now() + MAX_RESERVATION_H * 3600e3);
      const until = [sql(RESERVE_MIN * 60e3), cap].sort()[0];
      if (job.state === 'generation_authorized') move(d, job, 'generating', { actor, attempt: at.id });
      d.prepare('UPDATE photo_jobs SET heartbeat_at = ?, reserved_until = ? WHERE id = ?').run(sql(), until, job.id);
      setAttempt(d, at.id, { state: 'generating' });
      out = { status: 'ok', estado: 'generating', reserva_expira_em: iso(until) };
    } else if (a.resultado === 'gerada') {
      const fileId = String(a.arquivo_id || '').trim().slice(0, 200);
      if (!fileId) throw err(400, 'arquivo_id_obrigatorio', 'Informe arquivo_id (file_id da imagem gerada no ChatGPT)');
      setAttempt(d, at.id, { state: 'generated', generated_at: sql(), file_id: fileId });
      move(d, job, 'generated', { actor, attempt: at.id, detail: why, set: { reserved_until: sql(RESERVE_MIN * 60e3), heartbeat_at: sql() } });
      out = { status: 'ok', estado: 'generated', proximo_passo: 'Avalie a imagem com registrar_avaliacao_fotografica (critérios e nota mínima 95/100).' };
    } else {
      const code = a.resultado === 'recusada_pelo_gerador' ? 'recusa_gerador' : a.resultado === 'desconhecido' ? 'resultado_desconhecido' : String(a.codigo_erro || 'falha_geracao').slice(0, 60);
      setAttempt(d, at.id, { state: a.resultado === 'desconhecido' ? 'unknown' : 'failed', error_code: code, rejection_reason: why });
      const final = job.attempts >= MAX_ATTEMPTS;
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
  const n = a.notas || {};
  for (const [k, max] of Object.entries(SCORE_MAX)) {
    if (!Number.isInteger(n[k]) || n[k] < 0 || n[k] > max) throw err(400, 'nota_invalida', `notas.${k} deve ser um inteiro de 0 a ${max}`);
  }
  const total = Object.keys(SCORE_MAX).reduce((s, k) => s + n[k], 0);
  if (a.nota_total !== total) throw err(400, 'nota_total_incoerente', `nota_total (${a.nota_total}) não confere com a soma das notas (${total})`);
  const hard = Object.keys(HARD_FAILS).filter((k) => a.rejeicoes_obrigatorias?.[k] === true);
  const just = String(a.justificativa || '').trim();
  if (just.length < 20) throw err(400, 'justificativa_obrigatoria', 'Escreva uma justificativa (mínimo 20 caracteres) descrevendo o que foi visto na imagem');
  if (!['aprovada', 'rejeitada'].includes(a.resultado)) throw err(400, 'resultado_invalido', 'resultado deve ser "aprovada" ou "rejeitada"');
  const can = total >= MIN_SCORE && a.fidelidade_confirmada === true && !hard.length;
  if (a.resultado === 'aprovada' && !can) {
    const why = [total < MIN_SCORE && `nota ${total} < ${MIN_SCORE}`, a.fidelidade_confirmada !== true && 'fidelidade à receita não confirmada', hard.length && `rejeição obrigatória: ${hard.map((k) => HARD_FAILS[k]).join(', ')}`].filter(Boolean).join('; ');
    throw err(422, 'aprovacao_invalida', `Não é possível aprovar: ${why}. Registre como "rejeitada".`);
  }
  return db.tx(() => {
    const { job, at } = checkToken(d, a);
    if (at.state !== 'generated') throw err(409, 'estado_invalido', `A tentativa está em "${at.state}"; só imagens geradas (e ainda não avaliadas) podem ser avaliadas`);
    if (job.state !== 'generated') throw err(409, 'estado_invalido', `O trabalho está em "${job.state}"`);
    if (job.reserved_until < sql()) throw err(410, 'reserva_expirada', 'A reserva expirou');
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
    idemSet(d, 'avaliacao', key, out);
    return out;
  }, { immediate: true });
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
  const { job, at } = claim;

  // Falha durante o processamento da imagem: devolve o trabalho para "approved" (pode tentar publicar de novo o mesmo arquivo)
  const failBack = (e, { technical = true, reject = false } = {}) => {
    db.tx(() => {
      const j = getJob(d, job.id);
      if (j.state !== 'uploading') return;
      if (reject) {
        setAttempt(d, at.id, { state: 'rejected', rejection_reason: e.message.slice(0, 300), error_code: e.code });
        move(d, j, j.attempts >= MAX_ATTEMPTS ? 'failed' : 'retry_wait', { actor, attempt: at.id, detail: e.message, set: { next_attempt_at: sql(), last_error: e.code } });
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
    const { receive } = require('./mcp-files');
    let file;
    try { file = await receive(a.arquivo); } catch (e) { throw Object.assign(e, { code: e.status === 415 ? 'imagem_corrompida' : 'download_falhou', reject: e.status === 415 }); }
    const ratio = file.width / file.height;
    if (ratio < 1.4 || ratio > 1.6 || file.width < 1200) throw Object.assign(err(422, 'proporcao_invalida', `A imagem precisa ser horizontal 3:2 (1536 × 1024 de preferência); recebida ${file.width} × ${file.height}`), { reject: true });
    const { originals } = dirs();
    fs.writeFileSync(path.join(originals, `${at.id}.${file.mime.split('/')[1] || 'bin'}`), file.buffer); // original preservado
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
  db.tx(() => idemSet(d, 'publicar', a.idempotency_key, result));
  return result;
}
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
    limite: `${LIMIT} autorizações a cada ${WINDOW_H} h (janela móvel)`,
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

module.exports = {
  startup, requestNext, recordGeneration, recordReview, publish, recover, setPaused, adminJob, status, report, jobs, attempts, auditLog, originalFile, csv,
  TRANSITIONS, SCORE_MAX, HARD_FAILS, LIMIT, WINDOW_H, MIN_SCORE, _test,
};
