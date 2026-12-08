'use strict';
/**
 * CHEF — Universal Image Production Engine 2.1: políticas por fornecedor/conta e isolamento de falhas.
 *
 * Nenhuma cota de geração é global. Cada fornecedor (uma linha de photo_providers = uma integração: fornecedor + conta +
 * modelo + modalidade) tem a própria política, toda opcional:
 *   cota (limite em janela móvel, desligada por padrão), grupo de cota (integrações que dividem uma restrição REAL do
 *   fornecedor, ex.: ChatGPT interativo e agendado na mesma conta), intervalo mínimo, concorrência, orçamento,
 *   falhas para pausar, duração da pausa, recuperação (meio-aberto, automática ou manual) e contabilização.
 *
 * Circuit breaker por integração: CLOSED → (N falhas técnicas seguidas) → OPEN → (fim da pausa) → HALF_OPEN (uma
 * tentativa controlada) → CLOSED se der certo, OPEN de novo se falhar. DISABLED = proteção desligada pelo administrador.
 * A falha de uma integração nunca pausa as demais nem o recebimento/publicação de imagens.
 *
 * Contabilização: só autorizações com counts_quota = 1 entram na cota. A capacidade é liberada apenas quando a não
 * execução da geração é VERIFICADA (o próprio Chef viu o pedido não sair ou ser recusado pelo fornecedor) — ou,
 * se o administrador escolher "liberar_declarada" para aquela integração, quando o cliente autenticado declara.
 * Resultado desconhecido nunca devolve capacidade.
 */
const db = require('./db');

const STATES = { closed: 'CLOSED', open: 'OPEN', half_open: 'HALF_OPEN', disabled: 'DISABLED' };
const RECOVERY = ['meio_aberto', 'automatica', 'manual'];
const COUNTING = ['conservadora', 'liberar_verificada', 'liberar_declarada'];
const MODALITIES = ['interativo', 'agendado', 'api', 'local', 'manual', 'externo'];
const FAILURE_KINDS = ['nao_iniciada', 'indisponibilidade_ferramenta', 'falha_integracao', 'falha_geracao'];

const I = () => require('./photoprod')._internals;
const sql = (ms = 0) => I().sql(ms);
const err = (...a) => I().err(...a);
const iso = (s) => I().iso(s);
const nowMs = () => require('./photoprod')._test.now();

/** Política pública (nomes em português) a partir da linha do fornecedor. */
function policyOf(p) {
  return {
    id: p.id,
    nome: p.name,
    modelo: p.model || '',
    conta: p.account || '',
    modalidade: p.modality || 'externo',
    ativo: !!p.enabled,
    cliente_identificado_por: p.client_pattern || '',
    cota_ativa: !!p.quota_enabled,
    limite_geracoes: p.window_limit || 0,
    janela_horas: p.window_hours || 6,
    grupo_cota: p.quota_group || '',
    intervalo_minimo_segundos: p.min_interval_s || 0,
    concorrencia: p.max_concurrency || 0,
    custo_centavos: p.cost_cents || 0,
    orcamento_diario_centavos: p.daily_budget_cents || 0,
    orcamento_mensal_centavos: p.monthly_budget_cents || 0,
    protecao_falhas: !!p.breaker_enabled,
    falhas_para_pausar: p.breaker_max_failures,
    pausa_minutos: p.breaker_pause_minutes,
    recuperacao: p.breaker_recovery || 'meio_aberto',
    contabilizacao: p.counting_policy || 'liberar_verificada',
    limites_api: safeJson(p.api_limits, {}),
  };
}
const safeJson = (s, def) => { try { return JSON.parse(s || ''); } catch { return def; } };

const POLICY_COLS = {
  modelo: ['model', 'text', 120], conta: ['account', 'text', 120], modalidade: ['modality', 'enum', MODALITIES], cliente_identificado_por: ['client_pattern', 'regex', 200],
  cota_ativa: ['quota_enabled', 'bool'], limite_geracoes: ['window_limit', 'int', [0, 100000]], janela_horas: ['window_hours', 'int', [1, 720]], grupo_cota: ['quota_group', 'slug', 40],
  intervalo_minimo_segundos: ['min_interval_s', 'int', [0, 86400]], concorrencia: ['max_concurrency', 'int', [0, 1000]], custo_centavos: ['cost_cents', 'int', [0, 1e7]],
  orcamento_diario_centavos: ['daily_budget_cents', 'int', [0, 1e9]], orcamento_mensal_centavos: ['monthly_budget_cents', 'int', [0, 1e10]],
  protecao_falhas: ['breaker_enabled', 'bool'], falhas_para_pausar: ['breaker_max_failures', 'int', [1, 1000]], pausa_minutos: ['breaker_pause_minutes', 'int', [1, 10080]],
  recuperacao: ['breaker_recovery', 'enum', RECOVERY], contabilizacao: ['counting_policy', 'enum', COUNTING], limites_api: ['api_limits', 'json'],
};
/** Converte e valida um patch de política (nomes públicos → colunas). Lança erro 400 com explicação. */
function parsePolicy(a = {}) {
  const out = {};
  for (const [k, [col, type, arg]] of Object.entries(POLICY_COLS)) {
    if (a[k] === undefined) continue;
    let v = a[k];
    if (type === 'bool') v = v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0;
    else if (type === 'int') { v = v === null || v === '' ? 0 : Number(v); if (!Number.isInteger(v) || v < arg[0] || v > arg[1]) throw err(400, 'valor_invalido', `${k} deve ser inteiro de ${arg[0]} a ${arg[1]}`); }
    else if (type === 'enum') { if (!arg.includes(v)) throw err(400, 'valor_invalido', `${k}: ${arg.join(', ')}`); }
    else if (type === 'slug') { v = String(v || '').trim().toLowerCase(); if (v && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(v)) throw err(400, 'valor_invalido', `${k}: a-z, 0-9, - (até 40)`); }
    else if (type === 'regex') { v = String(v || '').trim().slice(0, arg); if (v) { try { new RegExp(v, 'i'); } catch { throw err(400, 'valor_invalido', `${k}: expressão regular inválida`); } } }
    else if (type === 'json') { try { v = JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v || {}); } catch { throw err(400, 'json_invalido', `${k} deve ser JSON`); } }
    else v = String(v || '').trim().slice(0, arg);
    out[col] = v;
  }
  return out;
}

// ------------------------------------------------------------------ circuit breaker
const provider = (d, id) => d.prepare('SELECT * FROM photo_providers WHERE id = ?').get(String(id || ''));
function setProv(d, id, cols) {
  const keys = Object.keys(cols);
  if (!keys.length) return;
  d.prepare(`UPDATE photo_providers SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => cols[k]), sql(), id);
}
/** Estado atual do breaker (aplica a transição OPEN → HALF_OPEN/CLOSED quando a pausa termina). Grava só na mudança. */
function breaker(d, p, { write = true } = {}) {
  if (!p) return null;
  if (!p.breaker_enabled) return { estado: STATES.disabled, falhas_seguidas: p.consecutive_failures, pausado_pelo_admin: !!p.admin_paused };
  let st = p.breaker_state || 'closed';
  if (st === 'open' && p.breaker_until && p.breaker_until <= sql() && p.breaker_recovery !== 'manual') {
    st = p.breaker_recovery === 'automatica' ? 'closed' : 'half_open';
    if (write) {
      setProv(d, p.id, { breaker_state: st, breaker_probe_attempt: '', ...(st === 'closed' ? { consecutive_failures: 0, breaker_reason: '' } : {}) });
      I().audit(d, { event: `fornecedor.${st === 'closed' ? 'circuito_fechado' : 'meio_aberto'}`, detail: `${p.id}: fim da pausa de ${p.breaker_pause_minutes} min`, actor: 'circuit breaker' });
    }
  }
  return { estado: STATES[st], falhas_seguidas: p.consecutive_failures, ate: p.breaker_until && st === 'open' ? iso(p.breaker_until) : null, motivo: p.breaker_reason || '', pausado_pelo_admin: !!p.admin_paused };
}
/** Classifica a falha: só falhas técnicas contam para o breaker; recusa de conteúdo e resultado desconhecido não. */
function classify(code = '') {
  const c = String(code).toLowerCase();
  if (/recusa|refus|politica|policy|conteudo/.test(c)) return null;
  if (/desconhecid|unknown/.test(c)) return null;
  if (/nao_iniciad|not_started|nao_inicio/.test(c)) return 'nao_iniciada';
  if (/indisponiv|unavailable|ferramenta|tool/.test(c)) return 'indisponibilidade_ferramenta';
  if (/rede|timeout|http_|endereco|credencial|endpoint|conex|dns|econn|integra|tls|resposta/.test(c)) return 'falha_integracao';
  return 'falha_geracao';
}
/** Registra falha técnica de UMA integração. Abre o circuito dela (e só dela) ao atingir o limite configurado. */
function failure(d, providerId, code, actor = 'sistema') {
  const p = provider(d, providerId);
  const kind = classify(code);
  if (!p || !kind) return { contou: false, tipo: kind };
  const n = (p.consecutive_failures || 0) + 1;
  const cols = { consecutive_failures: n, last_failure_code: String(code).slice(0, 80), last_failure_kind: kind, last_failure_at: sql() };
  let opened = false;
  const st = p.breaker_enabled ? (breaker(d, p).estado) : STATES.disabled;
  if (p.breaker_enabled && (st === STATES.half_open || (st === STATES.closed && n >= p.breaker_max_failures))) {
    const msg = st === STATES.half_open
      ? `falhou na tentativa de recuperação (${code}); nova pausa de ${p.breaker_pause_minutes} min`
      : `${n} falhas técnicas seguidas (última: ${code}, tipo ${kind}); pausa de ${p.breaker_pause_minutes} min só para esta integração`;
    Object.assign(cols, { breaker_state: 'open', breaker_until: sql(p.breaker_pause_minutes * 60e3), breaker_opened_at: sql(), breaker_reason: msg, breaker_probe_attempt: '' });
    opened = true;
    I().audit(d, { event: 'fornecedor.circuito_aberto', detail: `${p.id}: ${msg}`, actor });
    console.error(`[fotos] ${p.id}: ${msg}`);
  }
  setProv(d, p.id, cols);
  I().audit(d, { event: 'fornecedor.falha', detail: `${p.id}: ${code} (${kind}; ${n} seguida(s))`, actor });
  return { contou: true, tipo: kind, falhas_seguidas: n, circuito_aberto: opened };
}
/** Sucesso comprovado (arquivo recebido para a tentativa): zera falhas e fecha o circuito em HALF_OPEN. */
function success(d, providerId, actor = 'sistema') {
  const p = provider(d, providerId);
  if (!p) return;
  const st = p.breaker_state;
  if (!p.consecutive_failures && st === 'closed') return;
  setProv(d, p.id, { consecutive_failures: 0, ...(st === 'half_open' ? { breaker_state: 'closed', breaker_reason: '', breaker_probe_attempt: '' } : {}) });
  if (st === 'half_open') I().audit(d, { event: 'fornecedor.circuito_fechado', detail: `${p.id}: recuperação confirmada`, actor });
}
/** Pausa administrativa de UMA integração (não afeta as outras nem o recebimento de imagens). */
function pause(d, providerId, { minutos = null, motivo = '', actor = '' } = {}) {
  const p = provider(d, providerId);
  if (!p) throw err(404, 'fornecedor_inexistente', `Fornecedor não cadastrado: ${providerId}`);
  const until = minutos ? sql(Number(minutos) * 60e3) : null;
  setProv(d, p.id, { admin_paused: 1, admin_pause_reason: String(motivo || '').slice(0, 200), admin_paused_by: String(actor).slice(0, 120), admin_paused_until: until });
  I().audit(d, { event: 'fornecedor.pausado', detail: `${p.id}${minutos ? ` por ${minutos} min` : ''}${motivo ? `: ${motivo}` : ''}`, actor });
  return statusOf(d, provider(d, p.id));
}
/** Retoma UMA integração: tira a pausa do administrador e fecha o circuito (zera as falhas seguidas). */
function resume(d, providerId, { actor = '' } = {}) {
  const p = provider(d, providerId);
  if (!p) throw err(404, 'fornecedor_inexistente', `Fornecedor não cadastrado: ${providerId}`);
  setProv(d, p.id, { admin_paused: 0, admin_pause_reason: '', admin_paused_by: '', admin_paused_until: null, breaker_state: 'closed', breaker_until: null, breaker_reason: '', breaker_probe_attempt: '', consecutive_failures: 0 });
  I().audit(d, { event: 'fornecedor.retomado', detail: p.id, actor });
  return statusOf(d, provider(d, p.id));
}

// ------------------------------------------------------------------ cota e contabilização
/** Fornecedores que dividem a cota (mesmo grupo) — ou só o próprio. */
const groupIds = (d, p) => (p.quota_group ? d.prepare('SELECT id FROM photo_providers WHERE quota_group = ?').all(p.quota_group).map((r) => r.id) : [p.id]);
/** Janela de cota de uma integração (só autorizações que contam: counts_quota = 1). */
function quotaWindow(d, p) {
  if (!p.quota_enabled || !(p.window_limit > 0)) return null;
  const ids = groupIds(d, p);
  return I().windowInfo(d, { providerIds: ids, limit: p.window_limit, hours: p.window_hours || 6 });
}
/**
 * Verifica se a integração pode receber uma NOVA autorização de geração agora. Lança erro explicando o motivo.
 * Não se aplica a receber, avaliar, publicar nem a imagens já existentes.
 */
function checkGeneration(d, p, { actor = '', reserving = false } = {}) {
  if (!p.enabled) throw err(423, 'fornecedor_desativado', `Fornecedor ${p.id} está desativado`);
  if (p.admin_paused) {
    if (p.admin_paused_until && p.admin_paused_until <= sql()) setProv(d, p.id, { admin_paused: 0, admin_pause_reason: '', admin_paused_by: '', admin_paused_until: null });
    else throw err(423, 'fornecedor_pausado', `Integração ${p.id} pausada pelo administrador${p.admin_pause_reason ? `: ${p.admin_pause_reason}` : ''}. As demais integrações e o recebimento de imagens continuam funcionando.`, { fornecedor: p.id, volta_em: p.admin_paused_until ? iso(p.admin_paused_until) : null });
  }
  const b = breaker(d, provider(d, p.id));
  if (b.estado === STATES.open) throw err(423, 'fornecedor_em_pausa', `Integração ${p.id} em pausa preventiva: ${b.motivo || 'falhas seguidas'}.${b.ate && p.breaker_recovery !== 'manual' ? ` Volta (em teste controlado) em ${b.ate}.` : ' Retome com retomar_fornecedor_fotografico.'} As demais integrações e o recebimento de imagens continuam funcionando.`, { fornecedor: p.id, estado_circuito: b.estado, volta_em: b.ate });
  if (b.estado === STATES.half_open && !reserving) {
    const probe = provider(d, p.id).breaker_probe_attempt;
    const live = probe && d.prepare("SELECT 1 FROM photo_generation_attempts WHERE id = ? AND state IN ('authorized', 'generating')").get(probe);
    if (live) throw err(423, 'fornecedor_em_teste', `Integração ${p.id} em recuperação: uma tentativa de teste (${probe}) está em andamento; aguarde o resultado.`, { fornecedor: p.id, estado_circuito: b.estado });
  }
  const q = quotaWindow(d, p);
  if (q && q.usadas >= q.limite) throw err(429, 'limite_fornecedor', `Cota local da integração ${p.id}${p.quota_group ? ` (grupo ${p.quota_group})` : ''}: ${q.limite} em ${q.janela_horas} h atingida. Próxima em ${q.proxima_autorizacao_disponivel}. É uma política configurada no Chef, não a cota oficial do fornecedor; outras integrações não são afetadas.`, { fornecedor: p.id, proxima_autorizacao_disponivel: q.proxima_autorizacao_disponivel, usadas: q.usadas, limite: q.limite });
  if (p.min_interval_s > 0 && !reserving) {
    const ids = groupIds(d, p);
    const last = d.prepare(`SELECT MAX(authorized_at) t FROM photo_generation_attempts WHERE counts_quota = 1 AND provider_id IN (${ids.map(() => '?').join(',')})`).get(...ids).t;
    const next = last ? Date.parse(iso(last)) + p.min_interval_s * 1000 : 0;
    if (next > nowMs()) throw err(429, 'intervalo_minimo', `Integração ${p.id}: aguarde o intervalo mínimo de ${p.min_interval_s} s`, { fornecedor: p.id, proxima_autorizacao_disponivel: new Date(next).toISOString() });
  }
  if (p.max_concurrency > 0) {
    const ACTIVE = I().ACTIVE;
    const n = d.prepare(`SELECT COUNT(*) n FROM photo_jobs WHERE provider_id = ? AND state IN (${ACTIVE.map(() => '?').join(',')})`).get(p.id, ...ACTIVE).n;
    if (n >= p.max_concurrency + (reserving ? 0 : 1)) throw err(409, 'concorrencia_fornecedor', `Integração ${p.id}: ${n} trabalho(s) ativo(s) (concorrência configurada ${p.max_concurrency})`, { fornecedor: p.id, ativos: n });
  }
  return { cota: q, circuito: b };
}
/** Marca a tentativa como sonda do HALF_OPEN (uma por vez). */
function markProbe(d, p, attemptId) { const cur = provider(d, p.id); if (cur?.breaker_enabled && cur.breaker_state === 'half_open') setProv(d, p.id, { breaker_probe_attempt: attemptId }); }

/**
 * Geração que não começou. verificado=true quando o próprio Chef comprovou (pedido não saiu, recusado na submissão).
 * Libera a capacidade conforme a política; o histórico e a falha ficam registrados de qualquer forma.
 */
function notStarted(d, at, { verificado = false, motivo = '', actor = 'sistema' } = {}) {
  const p = provider(d, at.provider_id);
  const pol = p?.counting_policy || 'liberar_verificada';
  const release = at.counts_quota && (pol === 'liberar_declarada' || (pol === 'liberar_verificada' && verificado));
  const cols = { outcome: 'nao_iniciada' };
  if (release) Object.assign(cols, { counts_quota: 0, released_at: sql(), release_reason: `${verificado ? 'verificado pelo Chef' : 'declarado pelo cliente autenticado (política liberar_declarada)'}: ${motivo}`.slice(0, 200) });
  I().setAttempt(d, at.id, cols);
  if (release) {
    d.prepare('UPDATE photo_jobs SET attempts = MAX(0, attempts - 1) WHERE id = ?').run(at.job_id);
    I().audit(d, { job: at.job_id, attempt: at.id, event: 'cota.liberada', detail: `geração não iniciada (${verificado ? 'verificada' : 'declarada'}): ${motivo}`.slice(0, 480), actor });
  } else {
    I().audit(d, { job: at.job_id, attempt: at.id, event: 'cota.mantida', detail: `geração não iniciada ${verificado ? 'verificada' : 'declarada, não verificada'}; política ${pol}: a autorização continua contando`.slice(0, 480), actor });
  }
  return { liberada: !!release, politica: pol, verificado };
}

// ------------------------------------------------------------------ resolução do fornecedor e estatísticas
/** Identidade do cliente (nome do cliente OAuth, nome da chave de API e user-agent), usada só para escolher a política. */
const clientIdentity = (ctx) => [ctx?.origin?.cliente, ctx?.origin?.nome, ctx?.userAgent].filter(Boolean).join(' | ');
/**
 * Fornecedor da geração. Um cliente reconhecido por uma integração (ex.: ChatGPT pelo cliente OAuth/user-agent) só pode
 * usar as integrações que o reconhecem — assim omitir ou trocar "fornecedor" não contorna a política dele.
 */
function resolveProvider(d, ctx, requested) {
  const who = clientIdentity(ctx);
  const bound = who ? d.prepare("SELECT * FROM photo_providers WHERE client_pattern != '' ORDER BY id").all().filter((p) => { try { return new RegExp(p.client_pattern, 'i').test(who); } catch { return false; } }) : [];
  const id = requested ? String(requested).trim() : (bound[0]?.id || 'mcp-externo');
  const p = provider(d, id);
  if (!p) throw err(404, 'fornecedor_inexistente', `Fornecedor não cadastrado: ${id}. Veja listar_fornecedores_fotograficos.`);
  if (bound.length && !bound.some((b) => b.id === p.id)) throw err(403, 'fornecedor_incompativel', `Este cliente é identificado pela integração ${bound.map((b) => b.id).join('/')}; a geração precisa usar a política dela (fornecedor: ${bound.map((b) => b.id).join(' ou ')}).`, { fornecedores_permitidos: bound.map((b) => b.id) });
  return p;
}

/** Contadores independentes de uma integração (ou de todas). */
function stats(d, providerId = null, { dias = 7 } = {}) {
  const since = sql(-dias * 86400e3);
  const where = providerId ? 'provider_id = ? AND authorized_at > ?' : 'authorized_at > ?';
  const args = providerId ? [providerId, since] : [since];
  const row = d.prepare(`SELECT
      COUNT(*) autorizacoes,
      SUM(counts_quota) contadas_na_cota,
      SUM(CASE WHEN released_at IS NOT NULL THEN 1 ELSE 0 END) liberadas,
      SUM(CASE WHEN generated_at IS NOT NULL OR file_sha256 != '' OR state IN ('generated', 'approved', 'uploading', 'published', 'rejected') THEN 1 ELSE 0 END) geracoes_efetivas,
      SUM(CASE WHEN request_sent_at IS NOT NULL THEN 1 ELSE 0 END) solicitacoes_enviadas,
      SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) falhas,
      SUM(CASE WHEN outcome = 'nao_iniciada' THEN 1 ELSE 0 END) nao_iniciadas,
      SUM(CASE WHEN outcome = 'recusada' OR error_code = 'recusa_gerador' THEN 1 ELSE 0 END) recusadas,
      SUM(CASE WHEN state = 'unknown' THEN 1 ELSE 0 END) resultado_desconhecido,
      SUM(CASE WHEN file_sha256 != '' THEN 1 ELSE 0 END) imagens_recebidas,
      SUM(CASE WHEN state = 'published' THEN 1 ELSE 0 END) publicadas,
      SUM(CASE WHEN counts_quota = 1 THEN cost_cents ELSE 0 END) custo_conhecido_centavos,
      AVG(CASE WHEN state = 'published' AND published_at IS NOT NULL THEN (julianday(published_at) - julianday(authorized_at)) * 86400 END) tempo_medio_segundos
    FROM photo_generation_attempts WHERE ${where}`).get(...args);
  const out = { periodo_dias: dias };
  for (const [k, v] of Object.entries(row)) out[k] = k === 'tempo_medio_segundos' ? (v == null ? null : Math.round(v)) : (v || 0);
  return out;
}
function statusOf(d, p) {
  const b = breaker(d, p, { write: false });
  const q = quotaWindow(d, p);
  return {
    id: p.id, nome: p.name, ativo: !!p.enabled, modalidade: p.modality || 'externo',
    disponivel_para_gerar: !!p.enabled && !p.admin_paused && b.estado !== STATES.open,
    circuito: b,
    pausa_administrativa: p.admin_paused ? { motivo: p.admin_pause_reason, por: p.admin_paused_by, ate: p.admin_paused_until ? iso(p.admin_paused_until) : null } : null,
    cota: q ? { ...q, grupo: p.quota_group || null, observacao: 'política local do Chef, não a cota oficial do fornecedor' } : { ativa: false, observacao: 'sem cota artificial do Chef' },
    ultima_falha: p.last_failure_code ? { codigo: p.last_failure_code, tipo: p.last_failure_kind, quando: iso(p.last_failure_at) } : null,
    contadores_7_dias: stats(d, p.id),
  };
}

module.exports = { STATES, RECOVERY, COUNTING, MODALITIES, FAILURE_KINDS, POLICY_COLS, policyOf, parsePolicy, breaker, classify, failure, success, pause, resume, checkGeneration, markProbe, notStarted, resolveProvider, clientIdentity, quotaWindow, stats, statusOf, provider };
