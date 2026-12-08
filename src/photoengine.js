'use strict';
/**
 * CHEF — Universal Image Production Engine 2.0
 *
 * Camada universal sobre o controlador fotográfico (src/photoprod.js), que continua sendo a ÚNICA máquina de estados
 * persistente (transições validadas e auditadas, limites atômicos, idempotência, publicação transacional).
 *
 *   Universal MCP Gateway ............ src/mcp-photoengine.js (+ ferramentas atuais preservadas)
 *   Image Provider Registry .......... src/photoproviders.js
 *   Persistent Job Queue / Worker .... src/photoworker.js (tabela photo_operations: leases, heartbeat, idempotência)
 *   Universal Image Ingestion ........ src/imgxfer.js (url, base64, fragmentos, upload HTTP, arquivo_id, openai/fileParams)
 *   Temporary Asset Storage .......... data/img-inbox (temporário) + data/photo-originals (original da tentativa, durável)
 *   Image Quality Validation ......... validação binária/decodificação (imgxfer) + avaliação vinculada ao SHA-256 (aqui)
 *   Transactional Publishing Engine .. photoprod.publishCore (marca-d'água, WebP, capa só se vazia, confirmação)
 *   Recovery and Reconciliation ...... photoprod.recover + reconcile() aqui + worker
 *   Monitoring and Audit ............. photo_audit_logs, mcp_call_log, diagnose() aqui
 *
 * Princípio: depois que os BYTES chegam ao servidor (persistidos e com hash), nada mais depende do agente continuar conectado.
 */
const fs = require('node:fs');
const crypto = require('node:crypto');
const P = require('./photoprod');
const I = P._internal;
const db = require('./db');

const VERSION = '2.0';
/** Estados universais (visão explícita sobre os estados persistidos do trabalho + tentativa + fila interna). */
const STATES = ['queued', 'reserved', 'authorized', 'generating', 'awaiting_upload', 'generation_unknown', 'receiving', 'received', 'awaiting_review', 'approved', 'rejected', 'processing', 'publishing', 'published', 'retry_wait', 'failed', 'expired', 'cancelled', 'manual_review'];
const STATE_TEXT = {
  queued: 'na fila', reserved: 'reservado (sem autorização de geração)', authorized: 'geração autorizada', generating: 'gerando', awaiting_upload: 'aguardando o envio do arquivo',
  generation_unknown: 'geração de resultado desconhecido (pode ser retomada com a imagem, se existir)', receiving: 'recebendo arquivo', received: 'arquivo recebido e guardado',
  awaiting_review: 'aguardando avaliação', approved: 'aprovada (aguardando pedido de publicação)', rejected: 'reprovada', processing: 'na fila interna de processamento',
  publishing: 'publicando', published: 'publicada', retry_wait: 'aguardando nova tentativa', failed: 'falhou', expired: 'expirada', cancelled: 'cancelada', manual_review: 'revisão manual',
};
const PROGRESS = { queued: 0, reserved: 10, authorized: 20, generating: 30, awaiting_upload: 35, generation_unknown: 35, receiving: 45, received: 55, awaiting_review: 60, approved: 70, processing: 80, publishing: 90, published: 100 };

const lastAttempt = (d, jobId) => d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(jobId);
const activeOp = (d, jobId) => d.prepare("SELECT * FROM photo_operations WHERE job_id = ? AND state IN ('queued', 'running', 'retry_wait') ORDER BY created_at DESC LIMIT 1").get(jobId);
const openTransfer = (d, at) => (at ? d.prepare("SELECT id FROM image_transfers WHERE attempt_id = ? AND state = 'aberta' LIMIT 1").get(at.id) : null);

/** Estado universal de um trabalho. */
function universal(d, job, at = lastAttempt(d, job.id), op = activeOp(d, job.id)) {
  const held = at && I.hasOriginal(at);
  if (job.state === 'completed') return 'published';
  if (job.state === 'uploading') return 'publishing';
  if (op && op.kind === 'publicar') return op.state === 'running' ? 'publishing' : 'processing';
  if (op && ['gerar', 'consultar'].includes(op.kind)) return 'generating';
  switch (job.state) {
    case 'pending': return 'queued';
    case 'reserved': return 'reserved';
    case 'generation_authorized': return openTransfer(d, at) ? 'receiving' : 'authorized';
    case 'generating': return openTransfer(d, at) ? 'receiving' : 'generating';
    case 'generated': return held ? 'awaiting_review' : openTransfer(d, at) ? 'receiving' : 'awaiting_upload';
    case 'validating': return 'awaiting_review';
    case 'approved': return 'approved';
    case 'rejected': return 'rejected';
    case 'retry_wait': {
      if (at && ['unknown', 'interrupted'].includes(at.state) && I.recoverable(d, job, at).ok) return held ? 'received' : 'generation_unknown';
      // Resultado desconhecido (agente ou fornecedor), ainda dentro do período de retomada: a imagem pode existir
      if (at?.state === 'unknown' && Date.parse(I.iso(at.authorized_at)) + I.RECOVERY_GRACE_H * 3600e3 > I._test.now()) return 'generation_unknown';
      if (at?.state === 'rejected') return 'rejected';
      return 'retry_wait';
    }
    case 'failed': return 'failed';
    case 'skipped': return job.last_error === 'reserva_expirada' ? 'expired' : 'cancelled';
    case 'manual_review': case 'blocked': return 'manual_review';
    default: return job.state;
  }
}

// ---------------------------------------------------------------- utilidades
const err = I.err;
const credOf = (a) => ({ ...a, token_autorizacao: a.token_autorizacao ?? a.credencial });
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
function findJob(d, a) {
  const jid = I.str(a.trabalho_id, 'trabalho_id', { required: false, max: 60 });
  const aid = I.str(a.tentativa_id, 'tentativa_id', { required: false, max: 60 });
  const code = I.str(a.codigo_receita, 'codigo_receita', { required: false, max: 16 }).toUpperCase().replace(/^#/, '');
  const opId = I.str(a.operacao_id, 'operacao_id', { required: false, max: 60 });
  if (jid) return I.getJob(d, jid);
  if (aid) { const at = I.getAttempt(d, aid); return at ? I.getJob(d, at.job_id) : d.prepare('SELECT * FROM photo_jobs WHERE pending_attempt_id = ?').get(aid); }
  if (opId) { const op = d.prepare('SELECT job_id FROM photo_operations WHERE id = ?').get(opId); return op ? I.getJob(d, op.job_id) : null; }
  if (code) return d.prepare('SELECT * FROM photo_jobs WHERE recipe_code = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(code);
  throw err(400, 'parametro_obrigatorio', 'Informe trabalho_id, tentativa_id, operacao_id ou codigo_receita');
}
function systemUser() {
  return db.get().prepare("SELECT id, email, role FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() || null;
}

// ---------------------------------------------------------------- capacidades
function capabilities(baseUrl = '') {
  const x = require('./imgxfer').capabilities(baseUrl);
  const L = P.limits();
  return {
    status: 'ok',
    motor: `Chef Universal Image Production Engine ${VERSION}`,
    versoes: { motor: VERSION, protocolo_transferencia: x.protocolo, mcp: '2025-06-18 (JSON Schema padrão; extensões opcionais)' },
    modos_producao: [
      { modo: 'externo', como: 'O agente reserva (obter_proxima_tarefa_fotografica), autoriza (autorizar_geracao_fotografica), gera UMA imagem com o prompt recebido e entrega (entregar_fotografia). Depois da entrega o servidor assume: a publicação acontece mesmo que o agente desconecte.' },
      { modo: 'integrado', como: 'O Chef pede a imagem a um fornecedor configurado (ComfyUI, API compatível com OpenAI, Google Imagen, HTTP próprio). Desligado até o administrador configurar; pagos exigem autorização de custo e orçamento.' },
      { modo: 'manual', como: 'O administrador anexa uma fotografia pelo painel (não conta como geração).' },
    ],
    fluxo_recomendado: [
      '1. obter_proxima_tarefa_fotografica (idempotency_key) → tarefa reservada (não consome limite) com prompt_geracao',
      '2. autorizar_geracao_fotografica (trabalho_id, tentativa_id, credencial) → conta 1 autorização (repetir não conta de novo)',
      '3. gere UMA imagem com prompt_geracao',
      '4. entregar_fotografia (credencial + imagem por qualquer modalidade + avaliação) → devolve operacao_id na hora',
      '5. consultar_trabalho_fotografico (operacao_id) quando quiser saber o resultado (opcional)',
    ],
    modalidades_transferencia: x.modalidades,
    extensoes_mcp: { arquivos_oficiais: 'não implementada: a extensão oficial de arquivos do MCP ainda é experimental e não é negociada pelos clientes; nada depende dela', openai_file_params: 'opcional (parâmetro "arquivo")' },
    formatos_aceitos: x.formatos_aceitos,
    limites: {
      tamanho_maximo_bytes: x.tamanho_maximo_bytes, fragmento_maximo_bytes: x.tamanho_maximo_fragmento_bytes, pixels_maximos: x.pixels_maximos,
      autorizacoes: `${L.limite_global} a cada ${L.janela_horas} h (janela móvel; toda autorização conta, nenhuma devolve saldo)`,
      concorrencia: L.concorrencia, limite_por_conta: L.limite_por_conta || null, intervalo_minimo_min: L.intervalo_minimo_min || null, max_tentativas_por_receita: L.max_tentativas,
      espera_avaliacao_horas: L.espera_avaliacao_h, retomada_sem_nova_geracao_horas: I.RECOVERY_GRACE_H,
    },
    qualidade: { notas: I.SCORE_MAX, nota_minima: I.MIN_SCORE, rejeicoes_obrigatorias: I.HARD_FAILS, vinculo: 'a avaliação vale só para o arquivo com o SHA-256 informado' },
    publicacao: { formato: 'WebP 1536 × 1024 (sem deformar; recorte inteligente)', marca_dagua: 'oficial do Chef, aplicada uma vez sobre o original', metadados: 'removidos na publicação', capa_existente: 'nunca é substituída' },
    estados: Object.fromEntries(STATES.map((s) => [s, STATE_TEXT[s]])),
    fornecedores: require('./photoproviders').list().filter((p) => p.enabled).map((p) => require('./photoproviders').publicView(p)),
    exemplos: {
      entregar_base64: { trabalho_id: 'pj_…', tentativa_id: 'pa_…', credencial: '…', fonte: { tipo: 'base64', mime_type: 'image/png', dados: 'iVBORw0…' }, avaliacao: { notas: { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 }, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Descreva o que se vê na imagem…' } },
      entregar_fragmentos: 'iniciar_transferencia_imagem (com trabalho_id/tentativa_id) → enviar_fragmento_imagem… → finalizar_transferencia_imagem → entregar_fotografia com arquivo_id "img_…"',
    },
    endpoint_mcp: x.endpoint_mcp,
    documentacao: `${baseUrl}/api/docs#mcp`,
  };
}

// ---------------------------------------------------------------- tarefa e autorização
function nextTask(ctx, a = {}, baseUrl = '') {
  const r = P.requestNext(ctx, a, { authorize: false, tool: 'tarefa' });
  return {
    status: 'ok', ...r, estado: 'reserved', prazo_validade: r.reserva_expira_em,
    modalidades_envio: ['openai (parâmetro arquivo)', 'url', 'base64', 'fragmentos MCP', 'upload HTTP', 'arquivo_id'],
    ferramenta_envio: 'entregar_fotografia', capacidades: `${baseUrl}/api/v1/producao-fotos/capacidades`,
  };
}
const authorize = (ctx, a = {}) => P.authorizeReserved(ctx, credOf(a));

// ---------------------------------------------------------------- recebimento vinculado a uma tentativa
/**
 * Vincula bytes já validados a uma tentativa autorizada: guarda o original (durável, com SHA-256) e marca a tentativa como
 * gerada/recebida. Sem nova autorização. Reenviar o mesmo arquivo é idempotente; outro arquivo na mesma tentativa é recusado.
 */
async function attach(ctx, a, { got = null, actor = I.actorOf(ctx), internal = false } = {}) {
  const d = db.get();
  I.recover();
  const pre = (() => {
    const reservedOnly = !internal && !I.getAttempt(d, String(a.tentativa_id || '')) && d.prepare("SELECT 1 FROM photo_jobs WHERE id = ? AND state = 'reserved' AND pending_attempt_id = ?").get(String(a.trabalho_id || ''), String(a.tentativa_id || ''));
    if (reservedOnly) throw err(409, 'nao_autorizada', 'Esta tarefa ainda não foi autorizada: chame autorizar_geracao_fotografica antes de gerar.');
    const { job, at } = internal ? (() => { const x = I.getAttempt(d, a.tentativa_id); return { at: x, job: x && I.getJob(d, x.job_id) }; })() : I.checkToken(d, credOf(a));
    if (!at || !job) throw err(404, 'tentativa_inexistente', 'Tentativa não encontrada');
    if (at.state === 'published') return { done: true, job, at };
    if (job.state === 'reserved') throw err(409, 'nao_autorizada', 'Esta tarefa ainda não foi autorizada: chame autorizar_geracao_fotografica antes de gerar.');
    const okStates = ['authorized', 'generating', 'generated', 'approved', 'uploading'];
    const rec = !okStates.includes(at.state) && I.recoverable(d, job, at);
    if (!okStates.includes(at.state) && !rec.ok) throw err(409, at.state === 'rejected' ? 'imagem_rejeitada' : 'nao_retomavel', at.state === 'rejected' ? 'Esta tentativa foi reprovada; peça nova autorização para outra imagem.' : `Esta tentativa não aceita arquivo (${at.state}${rec?.motivo ? `: ${rec.motivo}` : ''}).`);
    return { job, at };
  })();
  if (pre.done) return { status: 'ok', idempotente: true, estado_universal: 'published', trabalho_id: pre.job.id, tentativa_id: pre.at.id };
  let file = got?.file;
  if (!got) {
    try { got = await require('./imgxfer').resolveForPhoto(ctx, a); } catch (e) {
      db.tx(() => I.audit(d, { job: pre.job.id, attempt: pre.at.id, event: 'transferencia.falha', detail: `${e.code}: ${e.message}`, actor }));
      throw err(e.status && e.status < 500 ? e.status : 424, e.code || 'download_falhou', `${e.message} Reenvie a MESMA imagem (não gere outra).`, e.extra || {});
    }
    if (!got) {
      if (I.hasOriginal(pre.at)) return { status: 'ok', idempotente: true, ...view(d, I.getJob(d, pre.job.id)) };
      throw err(400, 'arquivo_necessario', 'Envie a imagem: arquivo (ChatGPT), fonte { tipo: url | base64 } ou arquivo_id "img_…" (de receber_imagem_universal / finalizar_transferencia_imagem).');
    }
    file = got.file;
  }
  if (pre.at.file_sha256 && file.sha256 !== pre.at.file_sha256) throw err(409, 'arquivo_divergente', 'Esta tentativa já tem outro arquivo guardado (uma geração por autorização). Se este é outro resultado, ele não pode ser usado aqui.');
  const ratio = file.width / file.height;
  if (ratio < 1.4 || ratio > 1.6 || file.width < 1200) throw err(422, 'proporcao_invalida', `A imagem precisa ser horizontal 3:2 com pelo menos 1200 px de largura (1536 × 1024 de preferência); recebida ${file.width} × ${file.height}. Nada foi registrado.`);
  // Bytes no armazenamento durável ANTES de qualquer mudança de estado
  I.storeOriginal(pre.at, file);
  db.tx(() => {
    const job = I.getJob(d, pre.job.id);
    const at = I.getAttempt(d, pre.at.id);
    const set = { transfer_source: got.source || '', client_origin: JSON.stringify(got.origin || {}).slice(0, 400) };
    const approvedBefore = at.state === 'interrupted' && d.prepare("SELECT 1 FROM photo_quality_reviews WHERE attempt_id = ? AND result = 'aprovada'").get(at.id);
    if (approvedBefore) { // já estava aprovada quando a reserva expirou: volta direto para "aprovada" (sem nova avaliação)
      I.setAttempt(d, at.id, { ...set, state: 'approved', error_code: '' });
      I.move(d, job, 'approved', { actor, attempt: at.id, detail: 'retomada da imagem aprovada (arquivo reenviado)', set: { reserved_until: I.sql(I.RESERVE_MIN * 60e3), last_error: '' } });
    } else if (['authorized', 'generating', 'unknown', 'interrupted'].includes(at.state)) {
      I.setAttempt(d, at.id, { ...set, state: 'generated', generated_at: I.sql(), file_id: String(got.externalId || `sha256:${file.sha256.slice(0, 16)}`).slice(0, 200), error_code: '' });
      if (['generation_authorized', 'generating', 'retry_wait'].includes(job.state)) {
        I.move(d, job, 'generated', { actor, attempt: at.id, detail: `arquivo recebido (${got.source || 'interno'}, ${file.width}×${file.height}, sha256 ${file.sha256.slice(0, 12)}…)`, set: { reserved_until: I.sql(I.RESERVE_MIN * 60e3), heartbeat_at: I.sql(), worker_id: actor, reservation_token_hash: at.auth_token_hash, last_error: '' } });
      }
      I.audit(d, { job: job.id, attempt: at.id, event: 'arquivo.recebido', detail: `${got.source || 'interno'} sha256 ${file.sha256.slice(0, 16)}`, actor });
    } else if (!at.transfer_source) I.setAttempt(d, at.id, set);
  }, { immediate: true });
  if (got.ref) require('./imgxfer').markUsed(got.ref, pre.at.id);
  return { status: 'ok', recebido: true, sha256: file.sha256, largura: file.width, altura: file.height, tamanho_bytes: file.size ?? file.buffer.length, formato: file.mime, ...view(d, I.getJob(d, pre.job.id)) };
}

// ---------------------------------------------------------------- avaliação vinculada ao arquivo
/** Registra a avaliação visual do arquivo exato (SHA-256). Pode ser feita por outro agente/administrador autorizado. */
function review(ctx, a = {}, { enqueue = null } = {}) {
  const d = db.get();
  const actor = I.actorOf(ctx);
  const aid = I.str(a.tentativa_id, 'tentativa_id', { max: 60 });
  const hash = I.str(a.sha256_arquivo, 'sha256_arquivo', { max: 64 }).toLowerCase();
  const res = a.resultado ?? null;
  if (res !== null && !['aprovada', 'rejeitada'].includes(res)) throw err(400, 'resultado_invalido', 'resultado deve ser "aprovada" ou "rejeitada" (ou omitido: o servidor decide pelas notas)');
  const v = I.validateReview(a);
  if (res === 'aprovada' && !v.can) throw err(422, 'aprovacao_invalida', `Não é possível aprovar: ${v.why}. Registre como "rejeitada".`);
  const out = db.tx(() => {
    const at = I.getAttempt(d, aid);
    if (!at) throw err(404, 'tentativa_inexistente', 'Tentativa não encontrada');
    let job = I.getJob(d, at.job_id);
    if (!at.file_sha256 || !I.hasOriginal(at)) throw err(409, 'arquivo_nao_recebido', 'O arquivo desta tentativa ainda não está no servidor; nada pode ser avaliado (envie com entregar_fotografia ou receber_imagem_universal + vínculo).');
    if (!I.sameHash(hash, at.file_sha256)) throw err(409, 'hash_divergente', 'sha256_arquivo não é o do arquivo guardado nesta tentativa: a avaliação precisa ser da imagem exata recebida.');
    const prev = d.prepare('SELECT result, total, file_sha256 FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
    if (prev && ['approved', 'uploading', 'published'].includes(at.state)) return { status: 'ok', idempotente: true, observacao: 'Esta imagem já tinha avaliação aprovada; nada foi alterado.', resultado: prev.result, nota_total: prev.total, ...view(d, job) };
    if (job.state === 'manual_review' && at.state === 'generated') job = I.move(d, job, 'generated', { actor, attempt: at.id, detail: 'avaliação da imagem guardada (revisão)' });
    if (at.state !== 'generated' || job.state !== 'generated') throw err(409, 'estado_invalido', `A imagem não está aguardando avaliação (tentativa ${at.state}, trabalho ${job.state}).`);
    const r = I.applyReview(d, job, at, v, res || (v.can ? 'aprovada' : 'rejeitada'), actor);
    return { ...r, avaliador: actor, sha256_arquivo: at.file_sha256, ...view(d, I.getJob(d, job.id)) };
  }, { immediate: true });
  if (out.estado === 'approved' && (enqueue ?? a.solicitar_publicacao === true)) return { ...out, ...requestPublish(ctx, { tentativa_id: aid }) };
  if (out.estado === 'approved') out.proximo_passo = 'Imagem aprovada. Peça a publicação com solicitar_publicacao_imagem (o servidor publica sozinho, sem precisar da conversa).';
  return out;
}

// ---------------------------------------------------------------- publicação assíncrona
/** Autoriza o worker a publicar a imagem aprovada. Devolve na hora um identificador persistente de operação. */
function requestPublish(ctx, a = {}) {
  const d = db.get();
  const actor = I.actorOf(ctx);
  const aid = I.str(a.tentativa_id, 'tentativa_id', { max: 60 });
  return db.tx(() => {
    const at = I.getAttempt(d, aid);
    if (!at) throw err(404, 'tentativa_inexistente', 'Tentativa não encontrada');
    const job = I.getJob(d, at.job_id);
    const W = require('./photoworker');
    const existing = d.prepare('SELECT * FROM photo_operations WHERE idempotency_key = ?').get(`pub_${at.id}`);
    if (at.state === 'published') return { status: 'ok', idempotente: true, publicada: true, operacao_id: existing?.id || null, capa: at.cover_url, ...view(d, job) };
    if (existing && ['queued', 'running', 'retry_wait'].includes(existing.state)) return { status: 'ok', idempotente: true, operacao_id: existing.id, estado_operacao: existing.state, ...view(d, job) };
    const rv = d.prepare('SELECT result, file_sha256 FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
    if (at.state !== 'approved' || job.state !== 'approved' || rv?.result !== 'aprovada') throw err(409, 'sem_aprovacao', `Publicação exige imagem aprovada (tentativa ${at.state}, trabalho ${job.state}). Avalie com registrar_avaliacao_imagem.`);
    if (!I.hasOriginal(at)) throw err(409, 'arquivo_nao_recebido', 'O arquivo aprovado não está no servidor; envie a mesma imagem de novo (entregar_fotografia).');
    if (rv.file_sha256 && rv.file_sha256 !== at.file_sha256) throw err(409, 'avaliacao_de_outro_arquivo', 'A avaliação registrada é de outro arquivo; avalie a imagem atual.');
    const op = W.enqueue(d, { kind: 'publicar', jobId: job.id, attemptId: at.id, key: `pub_${at.id}`, actor, maxTries: 5, retry: existing });
    I.audit(d, { job: job.id, attempt: at.id, event: 'publicacao.solicitada', detail: `operação ${op.id}`, actor });
    W.nudge();
    return { status: 'ok', operacao_id: op.id, estado_operacao: op.state, ...view(d, job), proximo_passo: 'Pronto: o servidor publica sozinho (pode desconectar). Para ver o resultado: consultar_trabalho_fotografico com operacao_id.' };
  }, { immediate: true });
}

/** Execução pelo worker: reserva o passo "uploading" com todas as verificações e publica a partir do original guardado. */
async function publishStored(attemptId, actor = 'worker') {
  const d = db.get();
  const claim = db.tx(() => {
    const at = I.getAttempt(d, attemptId);
    if (!at) return { fatal: err(404, 'tentativa_inexistente', 'Tentativa não encontrada') };
    const job = I.getJob(d, at.job_id);
    if (at.state === 'published' || job.state === 'completed') return { done: { status: 'ok', idempotente: true, capa: at.cover_url || job.cover_url, confirmado: true } };
    if (I.controller(d).state === 'paused') return { wait: 'producao_pausada' };
    if (job.state !== 'approved' || at.state !== 'approved') return { fatal: err(409, 'estado_invalido', `Não está aprovada para publicar (tentativa ${at.state}, trabalho ${job.state})`) };
    const r = I.recipeRow(d, job.recipe_id);
    const stop = (state, code, msg) => { I.setAttempt(d, at.id, { state: 'interrupted', error_code: code }); I.move(d, job, state, { actor, attempt: at.id, detail: msg, set: state === 'retry_wait' ? { next_attempt_at: I.sql(), last_error: code } : { last_error: code } }); return { fatal: err(409, code, msg) }; };
    if (!r || r.status !== 'published') return stop('skipped', 'receita_indisponivel', 'A receita foi excluída ou despublicada; nada foi publicado');
    if (r.cover) return stop('skipped', 'capa_existente', 'A receita recebeu capa antes da conclusão; a capa existente foi preservada');
    if (I.contentHash(job.recipe_id) !== job.content_hash) return stop('retry_wait', 'receita_alterada', 'A receita foi alterada durante o trabalho; a imagem pode não corresponder mais. Nada foi publicado.');
    I.move(d, job, 'uploading', { actor, attempt: at.id, set: { reserved_until: I.sql(I.RESERVE_MIN * 60e3) } });
    I.setAttempt(d, at.id, { state: 'uploading' });
    return { job, at };
  }, { immediate: true });
  if (claim.done || claim.wait || claim.fatal) return claim;
  try {
    return { done: await I.publishCore(actor, claim.job, claim.at, { key: claim.at.publish_key }) };
  } catch (e) {
    return { error: e };
  }
}

// ---------------------------------------------------------------- entrega em uma chamada
/**
 * Receber + avaliar + enfileirar a publicação, numa única chamada. Devolve imediatamente (operacao_id); o worker publica
 * mesmo que o agente desconecte. Sem avaliação: a imagem fica guardada aguardando avaliação (nunca é inventada).
 */
async function deliver(ctx, a = {}) {
  const out = await attach(ctx, a);
  if (out.estado_universal === 'published') return out;
  const d = db.get();
  const at = I.getAttempt(d, I.str(a.tentativa_id, 'tentativa_id', { max: 60 }));
  let r = out;
  const aval = a.avaliacao && typeof a.avaliacao === 'object' ? a.avaliacao : (a.notas ? a : null);
  if (aval && at.state === 'generated') {
    r = { ...out, ...review(ctx, { ...aval, tentativa_id: at.id, sha256_arquivo: at.file_sha256 }, { enqueue: a.publicar !== false }) };
  } else if (at.state === 'approved' && a.publicar !== false) {
    r = { ...out, ...requestPublish(ctx, { tentativa_id: at.id }) };
  } else if (!aval) {
    r = { ...out, proximo_passo: 'Arquivo guardado no servidor. Falta a avaliação visual: registrar_avaliacao_imagem (tentativa_id + sha256_arquivo + notas). Nenhuma avaliação é inventada pelo servidor.' };
  }
  const wait = Math.min(25, Math.max(0, Number(a.aguardar_s) || 0));
  if (wait && r.operacao_id) {
    const W = require('./photoworker');
    const until = Date.now() + wait * 1000;
    while (Date.now() < until) {
      await W.kick();
      const op = d.prepare('SELECT state FROM photo_operations WHERE id = ?').get(r.operacao_id);
      if (['done', 'failed', 'cancelled'].includes(op?.state)) break;
      await new Promise((ok) => setTimeout(ok, 300));
    }
    return { ...r, ...consult(ctx, { operacao_id: r.operacao_id }) };
  }
  return r;
}

// ---------------------------------------------------------------- consulta, listas
const seen = new Map(); // consultas repetidas sem progresso (por trabalho): backoff sugerido
function view(d, job) {
  const at = lastAttempt(d, job.id);
  const op = activeOp(d, job.id) || d.prepare('SELECT * FROM photo_operations WHERE job_id = ? ORDER BY created_at DESC LIMIT 1').get(job.id);
  const u = universal(d, job, at, op && ['queued', 'running', 'retry_wait'].includes(op.state) ? op : null);
  return { trabalho_id: job.id, tentativa_id: at?.id || job.pending_attempt_id || null, codigo_receita: job.recipe_code, estado_universal: u, estado_descricao: STATE_TEXT[u] || u, progresso_percentual: PROGRESS[u] ?? null, operacao_id: op?.id || null };
}
function nextStep(d, job, at, u, op) {
  switch (u) {
    case 'queued': return 'Na fila: obter_proxima_tarefa_fotografica reserva a próxima receita.';
    case 'reserved': return 'Autorize com autorizar_geracao_fotografica antes de gerar.';
    case 'authorized': case 'generating': return op ? 'O fornecedor integrado está gerando; o worker acompanha sozinho.' : 'Gere UMA imagem com o prompt da tarefa e entregue com entregar_fotografia.';
    case 'awaiting_upload': return 'A geração foi registrada, mas o arquivo não chegou: entregue a MESMA imagem com entregar_fotografia (não gere outra).';
    case 'generation_unknown': return `Resultado desconhecido: se a imagem existe, entregue-a com entregar_fotografia até ${new Date(Date.parse(I.iso(at.authorized_at)) + I.RECOVERY_GRACE_H * 3600e3).toISOString()} (sem nova autorização). Se não existe, nada a fazer: a receita volta à fila sozinha.`;
    case 'receiving': return 'Transferência aberta: termine com finalizar_transferencia_imagem e entregue o arquivo_id.';
    case 'received': case 'awaiting_review': return 'Imagem guardada no servidor: avalie com registrar_avaliacao_imagem (tentativa_id + sha256_arquivo).';
    case 'approved': return 'Aprovada: solicitar_publicacao_imagem (o servidor publica sozinho).';
    case 'processing': case 'publishing': return 'O servidor está publicando; pode desconectar. Consulte depois.';
    case 'published': return 'Concluída.';
    case 'rejected': return 'Reprovada: a imagem não será publicada. Peça nova tarefa.';
    case 'manual_review': return 'Aguardando decisão do administrador (Painel → Produção de fotos).';
    default: return `Sem ação para o agente (${u}).`;
  }
}
function consult(ctx, a = {}) {
  const d = db.get();
  const job = findJob(d, a);
  if (!job) throw err(404, 'trabalho_inexistente', 'Trabalho não encontrado');
  const at = lastAttempt(d, job.id);
  const ops = d.prepare('SELECT id, kind, state, tries, max_tries, error_code, error_message, result, next_run_at, created_at, finished_at FROM photo_operations WHERE job_id = ? ORDER BY created_at DESC LIMIT 10').all(job.id);
  const live = ops.find((o) => ['queued', 'running', 'retry_wait'].includes(o.state));
  const u = universal(d, job, at, live || null);
  const rv = at && d.prepare('SELECT total, result, reviewer, file_sha256, justification, created_at FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
  const pub = ops.find((o) => o.kind === 'publicar' && o.state === 'done');
  // Consultas repetidas sem mudança de estado: sugere esperar mais (backoff) e avisa depois de muitas
  const k = job.id;
  const s = seen.get(k);
  const same = s && s.u === u;
  const n = same ? s.n + 1 : 1;
  seen.set(k, { u, n });
  if (seen.size > 2000) seen.delete(seen.keys().next().value);
  const terminal = ['published', 'failed', 'cancelled', 'expired', 'rejected'].includes(u);
  return {
    status: 'ok',
    ...view(d, job),
    titulo: job.recipe_title,
    estado_trabalho: job.state,
    estado_tentativa: at?.state || null,
    fornecedor: at?.provider_id || job.provider_id,
    arquivo: at ? { no_servidor: I.hasOriginal(at), sha256: at.file_sha256 || null, modalidade: at.transfer_source || null, recebido_em: I.iso(at.generated_at) } : null,
    avaliacao: rv ? { resultado: rv.result, nota_total: rv.total, avaliador: rv.reviewer, sha256_arquivo: rv.file_sha256 || null, quando: I.iso(rv.created_at) } : null,
    operacoes: ops.map((o) => ({ operacao_id: o.id, tipo: o.kind, estado: o.state, tentativas: `${o.tries}/${o.max_tries}`, erro: o.error_code || null, mensagem: o.error_message || null, proxima_execucao: o.state === 'done' ? null : I.iso(o.next_run_at), concluida_em: I.iso(o.finished_at) })),
    erros: [job.last_error, at?.error_code].filter(Boolean),
    publicacao: job.state === 'completed' ? { capa: job.cover_url, confirmada: true, ...(pub?.result ? (() => { try { const r = JSON.parse(pub.result); return { largura: r.largura, altura: r.altura, formato: r.formato, marca_dagua: r.marca_dagua }; } catch { return {}; } })() : {}) } : null,
    proxima_acao: nextStep(d, job, at, u, live),
    consultar_novamente_em_s: terminal ? null : Math.min(600, 5 * 2 ** Math.min(7, n - 1)),
    ...(n >= 10 && !terminal ? { aviso_sem_progresso: `Consultado ${n} vezes sem mudança de estado: pare de consultar e siga a próxima ação (ou peça diagnosticar_producao_universal).` } : {}),
    historico: d.prepare('SELECT created_at quando, event evento, from_state de, to_state para, detail detalhe, actor ator FROM photo_audit_logs WHERE job_id = ? ORDER BY id DESC LIMIT 15').all(job.id).map((x) => ({ ...x, quando: I.iso(x.quando) })),
  };
}

const CATEGORIES = {
  aguardando_autorizacao: (u) => u === 'reserved',
  aguardando_arquivo: (u) => ['authorized', 'generating', 'awaiting_upload', 'generation_unknown', 'receiving'].includes(u),
  aguardando_avaliacao: (u) => ['received', 'awaiting_review'].includes(u),
  aguardando_publicacao: (u) => u === 'approved',
  processando: (u) => ['processing', 'publishing'].includes(u),
  revisao: (u) => u === 'manual_review',
  nova_tentativa: (u) => u === 'retry_wait',
};
function listPending(ctx, a = {}) {
  const d = db.get();
  I.recover();
  const cat = I.str(a.categoria, 'categoria', { required: false, max: 40 });
  if (cat && !CATEGORIES[cat]) throw err(400, 'categoria_invalida', `categoria: ${Object.keys(CATEGORIES).join(', ')}`);
  const lim = Math.min(200, Math.max(1, Number(a.limite) || 50));
  const rows = d.prepare("SELECT * FROM photo_jobs WHERE state NOT IN ('pending', 'completed', 'skipped', 'failed') ORDER BY updated_at DESC LIMIT 500").all();
  const groups = Object.fromEntries(Object.keys(CATEGORIES).map((k) => [k, []]));
  for (const j of rows) {
    const at = lastAttempt(d, j.id);
    const u = universal(d, j, at);
    const k = Object.keys(CATEGORIES).find((c) => CATEGORIES[c](u));
    if (!k) continue;
    groups[k].push({ trabalho_id: j.id, tentativa_id: at?.id || j.pending_attempt_id || null, codigo_receita: j.recipe_code, titulo: j.recipe_title, estado_universal: u, arquivo_no_servidor: !!(at && I.hasOriginal(at)), sha256: at?.file_sha256 || null, fornecedor: at?.provider_id || null, atualizado_em: I.iso(j.updated_at), erro: j.last_error || null });
  }
  const queued = d.prepare("SELECT COUNT(*) n FROM photo_jobs WHERE state = 'pending'").get().n;
  const withoutJob = d.prepare("SELECT COUNT(*) n FROM recipes r WHERE r.status = 'published' AND (r.cover IS NULL OR r.cover = '') AND NOT EXISTS (SELECT 1 FROM photo_jobs j WHERE j.recipe_id = r.id AND j.state NOT IN ('completed', 'failed', 'skipped'))").get().n;
  const out = { status: 'ok', na_fila: queued, receitas_sem_foto_ainda_sem_trabalho: withoutJob, totais: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])) };
  if (cat) out.itens = groups[cat].slice(0, lim);
  else out.grupos = Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.slice(0, lim)]));
  return out;
}

// ---------------------------------------------------------------- anexo manual (painel)
/** Administrador anexa uma fotografia a uma receita (não é geração: não conta no limite). Fica aguardando avaliação. */
async function manualAttach(ctx, a = {}) {
  const d = db.get();
  const actor = I.actorOf(ctx);
  const code = I.str(a.codigo_receita, 'codigo_receita', { max: 16 }).toUpperCase().replace(/^#/, '');
  const rec = d.prepare('SELECT id, code, title, status, cover FROM recipes WHERE code = ?').get(code);
  if (!rec) throw err(404, 'receita_inexistente', 'Receita não encontrada');
  if (rec.status !== 'published') throw err(409, 'receita_nao_publicada', 'Só receitas publicadas recebem capa pela produção de fotos');
  if (rec.cover) throw err(409, 'capa_existente', 'A receita já tem capa; a capa existente nunca é substituída por aqui');
  const got = await require('./imgxfer').resolveForPhoto(ctx, a);
  if (!got) throw err(400, 'arquivo_necessario', 'Envie a imagem (fonte base64/url ou arquivo_id)');
  const ratio = got.file.width / got.file.height;
  if (ratio < 1.4 || ratio > 1.6 || got.file.width < 1200) throw err(422, 'proporcao_invalida', `A imagem precisa ser horizontal 3:2 com pelo menos 1200 px de largura; recebida ${got.file.width} × ${got.file.height}`);
  const attemptId = I.newId('pa');
  I.storeOriginal({ id: attemptId }, got.file);
  const token = crypto.randomBytes(32).toString('base64url');
  const jobId = db.tx(() => {
    let job = d.prepare("SELECT * FROM photo_jobs WHERE recipe_id = ? AND state NOT IN ('completed', 'failed', 'skipped')").get(rec.id);
    if (job && !['pending', 'retry_wait', 'manual_review', 'blocked'].includes(job.state)) throw err(409, 'trabalho_em_andamento', `Já há um trabalho em andamento para esta receita (${job.state}); conclua ou cancele antes.`);
    if (!job) {
      const id = I.newId('pj');
      d.prepare("INSERT INTO photo_jobs (id, recipe_id, recipe_code, recipe_title, state, priority, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)").run(id, rec.id, rec.code, rec.title, I.sql(), I.sql());
      I.audit(d, { job: id, event: 'fila.criado', to: 'pending', detail: `#${rec.code} anexo manual`, actor });
      job = I.getJob(d, id);
    }
    if (['manual_review', 'blocked'].includes(job.state)) I.move(d, job, 'pending', { actor, detail: 'anexo manual' });
    I.move(d, job, 'reserved', { actor, set: { worker_id: actor, reservation_token_hash: I.sha(token), reserved_until: I.sql(I.RESERVE_MIN * 60e3), heartbeat_at: I.sql(), content_hash: I.contentHash(rec.id), pending_attempt_id: attemptId, provider_id: 'manual', reserved_by: ctx?.user?.id || null } });
    I.authorizeAttempt(d, job, { attemptId, token, actor, origin: 'manual_painel', provider: require('./photoproviders').get('manual'), userId: ctx?.user?.id, countsLimit: 0 });
    I.setAttempt(d, attemptId, { state: 'generated', generated_at: I.sql(), file_id: got.externalId, file_sha256: got.file.sha256, transfer_source: got.source, client_origin: JSON.stringify(got.origin).slice(0, 400) });
    I.move(d, job, 'generated', { actor, attempt: attemptId, detail: `anexo manual (${got.file.width}×${got.file.height})` });
    return job.id;
  }, { immediate: true });
  if (got.ref) require('./imgxfer').markUsed(got.ref, attemptId);
  return { status: 'ok', sha256: got.file.sha256, ...view(d, I.getJob(d, jobId)), proximo_passo: 'Avalie a imagem (notas) para aprovar e publicar.' };
}

// ---------------------------------------------------------------- modo integrado
/** O Chef pede a imagem a um fornecedor configurado (autorização conta no limite global e do fornecedor). */
function integratedGenerate(ctx, a = {}) {
  const Prov = require('./photoproviders');
  const p = Prov.assertUsable(Prov.get(I.str(a.fornecedor, 'fornecedor', { max: 40 })), 'integrado');
  const t = I.requestNext(ctx, { idempotency_key: a.idempotency_key, origem: 'auto' }, { authorize: true, tool: `integrado:${p.id}`, provider: p });
  const d = db.get();
  const W = require('./photoworker');
  const op = db.tx(() => W.enqueue(d, { kind: 'gerar', jobId: t.trabalho_id, attemptId: t.tentativa_id, providerId: p.id, key: `gen_${t.tentativa_id}`, actor: I.actorOf(ctx), maxTries: 1, deadlineS: (p.config.timeout_s || 120) + 1800 }), { immediate: true });
  W.nudge();
  return { status: 'ok', fornecedor: p.id, trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, codigo_receita: t.codigo_receita, titulo: t.titulo, operacao_id: op.id, estado_universal: 'authorized', proximo_passo: 'O worker pede a imagem ao fornecedor e acompanha o resultado; depois a imagem aguarda avaliação.' };
}

/** Imagem vinda de um fornecedor integrado (resposta, consulta ou webhook): valida, ajusta para 3:2 sem deformar e vincula. */
async function ingestProviderImage(attemptId, buffer, providerId) {
  const d = db.get();
  const at = I.getAttempt(d, attemptId);
  if (!at) throw err(404, 'tentativa_inexistente', 'Tentativa não encontrada');
  const x = require('./imgxfer');
  let file = await x.validateImage(buffer);
  let note = '';
  const ratio = file.width / file.height;
  if (ratio < 1.4 || ratio > 1.6 || file.width < 1200) { // recorte 3:2 (nunca estica), e só se houver resolução para isso
    const sharp = require('sharp');
    const w = Math.min(file.width, Math.round(file.height * 1.5));
    const h = Math.round(w / 1.5);
    if (w < 1200) throw err(422, 'resolucao_insuficiente', `O fornecedor devolveu ${file.width} × ${file.height}; não dá para obter 3:2 com 1200 px de largura sem ampliar`);
    const out = await sharp(buffer).rotate().resize({ width: w, height: h, fit: 'cover', position: 'attention' }).png().toBuffer();
    file = await x.validateImage(out);
    note = ` (recortada para 3:2 a partir de ${Math.round(ratio * 100) / 100}:1)`;
  }
  const u = systemUser();
  if (!u) throw err(409, 'sem_administrador', 'Nenhum administrador cadastrado para registrar o arquivo');
  const job = I.getJob(d, at.job_id);
  return attach({ user: u, label: `fornecedor:${providerId}` }, { trabalho_id: job.id, tentativa_id: at.id }, {
    internal: true,
    got: { file, source: `fornecedor:${providerId}`, externalId: at.external_ref || `sha256:${file.sha256.slice(0, 16)}`, origin: { autenticacao: 'interno', fornecedor: providerId, observacao: `gerada pelo fornecedor integrado${note}` } },
    actor: `fornecedor:${providerId}`,
  });
}

// ---------------------------------------------------------------- reconciliação e diagnóstico
async function reconcile(ctx) {
  const actor = I.actorOf(ctx);
  const rec = I.recover({ actor });
  const w = await require('./photoworker').reconcile(actor);
  const x = require('./imgxfer').sweep({ force: true }) || {};
  return { status: 'ok', controlador: rec, fila_interna: w, transferencias: x };
}

async function diagnose(ctx, baseUrl = '') {
  const d = db.get();
  const base = await P.diagnose();
  const W = require('./photoworker');
  const Prov = require('./photoproviders');
  const L = P.limits();
  const ops = Object.fromEntries(d.prepare('SELECT state, COUNT(*) n FROM photo_operations GROUP BY state').all().map((r) => [r.state, r.n]));
  const stuck = d.prepare("SELECT id, kind, job_id, lease_owner, lease_until FROM photo_operations WHERE state = 'running' AND lease_until < ?").all(I.sql());
  const failedOps = d.prepare("SELECT id, kind, job_id, error_code, error_message, finished_at FROM photo_operations WHERE state = 'failed' ORDER BY finished_at DESC LIMIT 10").all();
  const byU = {};
  for (const j of d.prepare("SELECT * FROM photo_jobs WHERE state NOT IN ('completed', 'skipped') OR updated_at > datetime('now', '-1 day')").all()) { const u = universal(d, j); byU[u] = (byU[u] || 0) + 1; }
  const providers = Prov.list().map((p) => {
    let usable = true; let why = null;
    try { Prov.assertUsable(p); } catch (e) { usable = false; why = e.message; }
    const pw = p.limits?.limite > 0 ? I.windowInfo(d, { limit: p.limits.limite, hours: p.limits.janela_horas || L.janela_horas, where: 'AND provider_id = ?', args: [p.id] }) : null;
    const fails = d.prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE provider_id = ? AND state IN ('failed', 'unknown') AND authorized_at > datetime('now', '-7 days')").get(p.id).n;
    return { id: p.id, nome: p.name, modalidade: p.mode, ativo: p.enabled, utilizavel: usable, motivo: why, pago: p.paid, limite: pw, falhas_7_dias: fails };
  });
  const wk = W.state();
  const xd = (() => { try { return require('./imgxfer').diagnose(ctx); } catch (e) { return { erro: e.message }; } })();
  const comp = (ok, detail) => ({ estado: ok ? 'ok' : 'atencao', ...detail });
  const now = Date.now();
  const hbAge = wk.heartbeat_at ? Math.round((now - Date.parse(I.iso(wk.heartbeat_at))) / 1000) : null;
  const calls = (() => { try { return d.prepare("SELECT COUNT(*) n, SUM(status != 'ok') e FROM mcp_call_log WHERE created_at > datetime('now', '-1 hour')").get(); } catch { return { n: 0, e: 0 }; } })();
  const unknown = d.prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE state = 'unknown'").get().n;
  const cost = (since) => d.prepare(`SELECT COALESCE(SUM(cost_cents), 0) c FROM photo_generation_attempts WHERE authorized_at > datetime('now', '${since}')`).get().c;
  const custos = { hoje_centavos: cost('start of day'), mes_centavos: cost('start of month'), orcamento_diario_centavos: L.orcamento_diario_centavos, orcamento_mensal_centavos: L.orcamento_mensal_centavos };
  let next = base.proxima_acao_recomendada;
  if (stuck.length) next = 'Há operações com lease vencido: rode reconciliar_trabalhos_fotograficos (o worker também as retoma sozinho).';
  else if (!wk.ativo) next = 'O worker não está rodando neste processo: reinicie o servidor.';
  else if (byU.awaiting_review) next = `Há ${byU.awaiting_review} imagem(ns) guardada(s) aguardando avaliação: registrar_avaliacao_imagem.`;
  else if (byU.approved) next = `Há ${byU.approved} imagem(ns) aprovada(s) aguardando pedido de publicação: solicitar_publicacao_imagem.`;
  return {
    status: 'ok',
    motor: VERSION,
    agora_utc: base.agora_utc,
    componentes: {
      gateway_mcp: comp(calls.e < Math.max(5, calls.n / 2), { chamadas_ultima_hora: calls.n, erros_ultima_hora: calls.e || 0, ultimo_erro: base.ultimo_erro }),
      registro_fornecedores: comp(providers.some((p) => p.utilizavel), { ativos: providers.filter((p) => p.ativo).map((p) => p.id) }),
      fila_persistente: comp(!stuck.length, { operacoes_por_estado: ops, leases_vencidos: stuck.length }),
      ingestao_universal: comp(true, { transferencias: xd.transferencias || xd.resumo || null, proxima_acao: xd.proxima_acao || null }),
      armazenamento: comp(base.armazenamento.gravavel, base.armazenamento),
      validacao_imagens: comp(base.processamento_imagens.disponivel, base.processamento_imagens),
      worker: comp(wk.ativo && (hbAge === null || hbAge < 120), { ...wk, heartbeat_ha_s: hbAge }),
      publicacao: comp(!base.banco.transacoes_pendentes_de_publicacao || !!ops.running, { publicacoes_em_andamento: base.banco.transacoes_pendentes_de_publicacao, integridade_banco: base.banco.integridade }),
      recuperacao: comp(true, { retomaveis: base.trabalhos_interrompidos_retomaveis, geracoes_desconhecidas: unknown }),
      monitoramento: comp(true, { ultima_operacao: base.ultima_operacao }),
    },
    controlador: { estado: base.estado_controlador, motivo: base.motivo, alerta: base.alerta },
    limites: { ...base.limite, configuracao: L },
    fornecedores: providers,
    custos,
    trabalhos_por_estado_universal: byU,
    operacoes_com_falha: failedOps.map((o) => ({ ...o, finished_at: I.iso(o.finished_at) })),
    operacoes_presas: stuck.map((o) => ({ ...o, lease_until: I.iso(o.lease_until) })),
    proxima_acao_recomendada: next,
    limitacoes: [
      'O servidor não inicia nem continua uma execução de outro sistema (ChatGPT, Claude, Gemini…): depois de gerar, o agente precisa entregar a imagem; a partir daí o servidor conclui sozinho.',
      'Uma geração sem arquivo confirmado nunca é apresentada como imagem disponível; após o período de retomada ela expira.',
      'Gerações feitas fora deste fluxo não são contadas. A avaliação visual é um julgamento do avaliador (agente/administrador), não uma garantia objetiva de realismo.',
    ],
  };
}

module.exports = { VERSION, STATES, STATE_TEXT, universal, capabilities, nextTask, authorize, attach, review, requestPublish, publishStored, deliver, consult, listPending, manualAttach, integratedGenerate, ingestProviderImage, reconcile, diagnose, systemUser };
