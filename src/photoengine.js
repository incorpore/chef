'use strict';
/**
 * CHEF — Universal Image Production Engine 2.0
 *
 * Camada universal sobre o controlador fotográfico (src/photoprod.js), que continua sendo a fonte de verdade:
 * mesma fila (photo_jobs), mesmas tentativas/autorizações (photo_generation_attempts), mesma janela de limite,
 * mesmas avaliações (photo_quality_reviews), mesma publicação transacional (publishCore) e mesma marca-d'água.
 *
 * O que esta camada acrescenta:
 *  - reserva SEPARADA da autorização de geração (obter_proxima_tarefa_fotografica → autorizar_geracao_fotografica);
 *  - concorrência configurável (nenhum trabalho parado ou de resultado desconhecido bloqueia o catálogo);
 *  - recebimento desacoplado: o arquivo é persistido e vinculado à tentativa assim que chega (qualquer modalidade);
 *  - avaliação vinculada ao SHA-256 exato do arquivo recebido (pode ser feita por outro agente autorizado);
 *  - fila persistente de operações (photo_operations) executada por um WORKER no servidor, com lease, heartbeat,
 *    idempotência e retomada após reinício — o cliente MCP pode desconectar depois de entregar;
 *  - registro de fornecedores (modo externo pelo MCP e modo integrado por HTTP, com polling ou webhook autenticado);
 *  - limites por fornecedor, por conta, intervalo mínimo e orçamento;
 *  - estados universais explícitos, consulta, listagem, reconciliação e diagnóstico por componente.
 */
const crypto = require('node:crypto');
const db = require('./db');
const prod = require('./photoprod');
const pcfg = require('./photoconfig');

const I = prod._internals;
const P = require('./photopolicy');
const { err, sql, iso, sha, newId, str, idemGet, idemSet, audit, move, setAttempt, getJob, getAttempt, recipeRow } = I;
const VERSION = 'chef-photo/2';
const cfg = () => pcfg.get();
const now = () => prod._test.now();

/** Estados universais (contrato público). O banco guarda os estados internos; o mapa abaixo é a tradução oficial. */
const STATES = ['queued', 'reserved', 'authorized', 'generating', 'awaiting_upload', 'generation_unknown', 'receiving', 'received', 'awaiting_review', 'approved', 'rejected', 'processing', 'publishing', 'published', 'retry_wait', 'failed', 'expired', 'cancelled', 'manual_review'];
const PROGRESS = { queued: 0, reserved: 10, authorized: 20, generating: 30, awaiting_upload: 35, generation_unknown: 35, receiving: 40, received: 50, awaiting_review: 55, approved: 70, processing: 80, publishing: 90, published: 100, rejected: 100, failed: 100, cancelled: 100, expired: 5, retry_wait: 5, manual_review: 60 };
const LIVE_OPS = ['queued', 'running', 'retry_wait', 'waiting_provider'];
const KINDS = ['mcp_externo', 'http_generico', 'openai', 'google', 'comfyui', 'local', 'personalizado'];
const INTEGRATED_KINDS = ['http_generico']; // integração direta implementada e testada; os demais entram pelo modo externo (agente MCP)
const NEGATIVE = 'texto, letras, números, logotipo, marca-d\'água, moldura, colagem, montagem, tela dividida, vários quadros, vários pratos, pessoas, mãos, rostos, ilustração, desenho, pintura, 3D, cartoon, objetos fundidos, talheres deformados, textura plástica, ingredientes que não estão na receita';

/** Credencial antiga, opcional (clientes anteriores): se vier, é conferida; nunca é exigida nem devolvida. */
const credOf = (a) => { const t = a.credencial ?? a.token_autorizacao; return t === undefined || t === null || t === '' ? undefined : str(t, 'credencial', { max: 200 }); };
const lastAttempt = (d, jobId) => d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1').get(jobId);
const liveOp = (d, jobId, kind = null) => d.prepare(`SELECT * FROM photo_operations WHERE job_id = ? AND state IN (${LIVE_OPS.map(() => '?').join(',')})${kind ? ' AND kind = ?' : ''} ORDER BY created_at DESC LIMIT 1`).get(jobId, ...LIVE_OPS, ...(kind ? [kind] : []));
const lastOp = (d, jobId) => d.prepare('SELECT * FROM photo_operations WHERE job_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(jobId);
const getOp = (d, id) => d.prepare('SELECT * FROM photo_operations WHERE id = ?').get(String(id || ''));
const setOp = (d, id, cols) => {
  const all = { ...cols, updated_at: sql() };
  const keys = Object.keys(all);
  d.prepare(`UPDATE photo_operations SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => all[k]), id);
};
const provider = (d, id) => d.prepare('SELECT * FROM photo_providers WHERE id = ?').get(String(id || ''));
const ingredientsOf = (rec) => (rec?.ingredients || []).map((i) => i.raw || [i.quantity, i.unit, i.name].filter(Boolean).join(' '));
const stepsOf = (rec) => (rec?.steps || []).map((s, i) => `${i + 1}. ${s.text || s}`);

// ------------------------------------------------------------------ estado universal
function universalState(d, job, at = undefined, op = undefined) {
  if (!job) return 'queued';
  if (at === undefined) at = lastAttempt(d, job.id);
  if (op === undefined) op = liveOp(d, job.id);
  if (op?.kind === 'publicar') {
    if (job.state === 'uploading') return 'publishing';
    if (op.state === 'retry_wait') return 'retry_wait';
    return 'processing';
  }
  if (op?.kind === 'gerar' && ['generation_authorized', 'generating'].includes(job.state)) return 'generating';
  const fileOk = !!(at && at.file_sha256 && I.hasOriginal(at));
  switch (job.state) {
    case 'pending': return 'queued';
    case 'reserved': return job.reserved_until && job.reserved_until < sql() ? 'expired' : 'reserved';
    case 'generation_authorized':
    case 'generating': {
      const xfer = d.prepare("SELECT 1 FROM image_transfers WHERE job_id = ? AND state = 'aberta'").get(job.id);
      if (xfer) return 'receiving';
      return job.state === 'generating' ? 'generating' : 'authorized';
    }
    case 'generated': return fileOk ? 'awaiting_review' : 'awaiting_upload';
    case 'validating': return 'awaiting_review';
    case 'approved': return 'approved';
    case 'uploading': return 'publishing';
    case 'rejected': return 'rejected';
    case 'completed': return 'published';
    case 'retry_wait':
      if (at && at.state === 'unknown') return 'generation_unknown';
      if (at && at.state === 'rejected' && job.last_error.startsWith('reprovada')) return 'rejected';
      if (job.last_error === 'reserva_expirada_sem_autorizacao') return 'expired';
      return 'retry_wait';
    case 'manual_review':
    case 'blocked': return 'manual_review';
    case 'failed': return 'failed';
    case 'skipped': return 'cancelled';
    default: return job.state;
  }
}

/** Próxima ação recomendada para o estado universal (texto curto e acionável). */
function nextStep(state, { fileOk = false, op = null } = {}) {
  return ({
    queued: 'obter_proxima_tarefa_fotografica',
    reserved: 'autorizar_geracao_fotografica (antes do prazo da reserva)',
    expired: 'Nada a fazer: a reserva expirou sem autorização; a receita voltou para a fila.',
    authorized: 'Gere UMA imagem e entregue com entregar_fotografia (ou receber_imagem_universal + registrar_avaliacao_imagem + solicitar_publicacao_imagem).',
    generating: 'Aguarde a geração (modo integrado) ou entregue o arquivo com entregar_fotografia.',
    receiving: 'Conclua a transferência (consultar_transferencia_imagem → fragmentos pendentes → finalizar_transferencia_imagem) e depois entregar_fotografia com o arquivo_id.',
    awaiting_upload: 'A geração foi registrada, mas o arquivo não está no servidor: envie a MESMA imagem com entregar_fotografia (não gere outra).',
    generation_unknown: 'Se a imagem existe, entregue a MESMA imagem com entregar_fotografia (sem nova geração). Se não existe, nada a fazer: a receita volta para a fila após o intervalo.',
    received: 'registrar_avaliacao_imagem (com o sha256 do arquivo recebido)',
    awaiting_review: 'registrar_avaliacao_imagem (com o sha256 do arquivo recebido). Sem avaliação, o worker não publica.',
    approved: fileOk ? 'solicitar_publicacao_imagem' : 'Reenvie a imagem aprovada com entregar_fotografia.',
    processing: 'Nada: o worker do servidor está processando. Consulte com consultar_trabalho_fotografico.',
    publishing: 'Nada: publicação em andamento no servidor.',
    published: 'Nada: publicada.',
    rejected: 'Nada nesta tentativa: imagem reprovada não é publicada. A receita volta para a fila.',
    retry_wait: op?.kind === 'publicar' ? 'Nada: o worker tentará de novo automaticamente.' : 'Aguarde: a receita volta para a fila após o intervalo.',
    failed: 'Revisão do administrador (reabrir no painel).',
    cancelled: 'Nada: trabalho encerrado.',
    manual_review: 'Revisão do administrador no painel.',
  })[state] || 'consultar_trabalho_fotografico';
}

// ------------------------------------------------------------------ prompt independente do fornecedor
function buildPrompt(rec) {
  const ings = ingredientsOf(rec).slice(0, 14);
  const prompt = [
    `Fotografia gastronômica realista (aparência de foto de câmera), horizontal 3:2, 1536 × 1024 pixels, de UM único prato: "${rec.title}".`,
    rec.description ? `Descrição: ${String(rec.description).slice(0, 300)}` : '',
    ...I.instructions(rec),
    ings.length ? `Ingredientes da receita (mostre apenas o que for compatível com o prato pronto): ${ings.join('; ')}.` : '',
    'Sem textos, letras, logotipos, marcas-d\'água, molduras, colagens, montagens, pessoas ou mãos.',
  ].filter(Boolean).join('\n');
  return { prompt, prompt_negativo: NEGATIVE };
}
const descricaoFotografica = (rec) => `Prato pronto de "${rec.title}", servido de forma caseira e apetitosa, como resulta do modo de preparo; foco no prato, luz natural lateral, fundo neutro, sem elementos estranhos à receita.`;

// ------------------------------------------------------------------ capacidades
function capabilities(baseUrl = '') {
  const c = cfg();
  const xfer = require('./imgxfer').capabilities(baseUrl);
  return {
    status: 'ok',
    versao: VERSION,
    protocolo_transferencia: xfer.protocolo,
    modalidades_transferencia: [
      ...xfer.modalidades,
      { tipo: 'extensoes_mcp', como: 'Extensões de transferência de arquivo do protocolo MCP só quando negociadas entre cliente e servidor. Nunca obrigatórias: todas as modalidades acima funcionam com chamadas MCP comuns.', disponivel: false },
    ],
    formatos_aceitos: xfer.formatos_aceitos,
    limites_arquivo: { tamanho_maximo_bytes: xfer.tamanho_maximo_bytes, fragmento_maximo_bytes: xfer.tamanho_maximo_fragmento_bytes, pixels_maximos: xfer.pixels_maximos },
    padrao_publicacao: xfer.padrao_publicacao,
    qualidade: { nota_minima: prod.MIN_SCORE, criterios: prod.SCORE_MAX, rejeicoes_obrigatorias: Object.keys(prod.HARD_FAILS), vinculo: 'A avaliação vale para o SHA-256 exato do arquivo recebido.' },
    limites_producao: {
      observacao: 'Não há cota nem pausa global de geração: cada fornecedor/conta tem a própria política (listar_fornecedores_fotograficos / consultar_politica_fornecedor). Os itens abaixo são proteções de infraestrutura do Chef; 0 = desligado.',
      teto_infraestrutura_geracoes: c.limite_global, janela_horas: c.janela_horas, concorrencia: c.concorrencia, intervalo_minimo_segundos: c.intervalo_minimo_segundos, max_tentativas_por_receita: c.max_tentativas, limite_por_conta: c.limite_por_conta, reserva_minutos: c.reserva_minutos, autorizacao_minutos: c.autorizacao_minutos, recuperacao_horas: c.recuperacao_horas,
      // nomes da 2.0 mantidos para clientes antigos
      limite_global: c.limite_global, max_tentativas: c.max_tentativas,
    },
    fornecedores: (() => { try { return db.get().prepare('SELECT * FROM photo_providers WHERE enabled = 1 ORDER BY id').all().map((p) => { const pol = P.policyOf(p); return { id: p.id, nome: p.name, modalidade: pol.modalidade, cota: pol.cota_ativa && pol.limite_geracoes > 0 ? `${pol.limite_geracoes} em ${pol.janela_horas} h (política local)` : 'sem cota artificial', exclusivo_para_cliente: pol.cliente_identificado_por || null }; }); } catch { return []; } })(),
    estados: STATES,
    modos: {
      externo_mcp: 'O agente reserva (obter_proxima_tarefa_fotografica), recebe autorização (autorizar_geracao_fotografica), gera com o próprio gerador e entrega (entregar_fotografia). Depois da entrega, o servidor assume.',
      integrado: `O Chef chama um fornecedor configurado (tipos com integração direta: ${INTEGRATED_KINDS.join(', ')}) e acompanha por polling ou webhook autenticado. Só o administrador ativa; fornecedores pagos exigem autorização explícita.`,
      manual: 'O administrador anexa uma fotografia pelo painel a um trabalho ou receita; passa pelas mesmas validações e avaliação.',
      imagem_existente: 'entregar_fotografia com codigo_receita (sem trabalho_id) e a imagem: recebe, valida e publica uma imagem que JÁ existe, sem autorização de geração e sem contar em cota nenhuma. Funciona mesmo com fornecedores pausados.',
    },
    capacidades_opcionais: { webhook_fornecedor: true, polling_fornecedor: true, avaliador_independente: true, servico_de_visao_automatico: false },
    ferramentas: {
      fluxo_recomendado: ['descobrir_capacidades_fotograficas', 'obter_proxima_tarefa_fotografica (fornecedor opcional)', 'autorizar_geracao_fotografica', '(gerar a imagem no seu gerador)', 'entregar_fotografia', 'consultar_trabalho_fotografico'],
      imagem_existente: ['entregar_fotografia { codigo_receita, fonte | arquivo_id | arquivo, avaliacao }', 'consultar_trabalho_fotografico'],
      fornecedores: ['listar_fornecedores_fotograficos', 'obter_status_fornecedor', 'consultar_politica_fornecedor', 'configurar_politica_fornecedor', 'pausar_fornecedor_fotografico', 'retomar_fornecedor_fotografico'],
      fluxo_em_etapas: ['receber_imagem_universal (ou iniciar/enviar/finalizar_transferencia_imagem)', 'registrar_avaliacao_imagem', 'solicitar_publicacao_imagem'],
      manutencao: ['listar_trabalhos_pendentes', 'reconciliar_trabalhos_fotograficos', 'diagnosticar_producao_universal', 'obter_status_producao_fotografica'],
      compatibilidade: ['solicitar_proxima_fotografia', 'concluir_fotografia', 'concluir_fotografia_universal (fluxo anterior do ChatGPT, preservado)'],
    },
    exemplos: {
      entregar_por_base64: { trabalho_id: 'pj_…', tentativa_id: 'pa_…', fonte: { tipo: 'base64', mime_type: 'image/png', dados: 'iVBORw0KGgo…' }, avaliacao: { notas: { fidelidade: 29, realismo: 24, texturas: 14, aparencia_apetitosa: 10, iluminacao: 10, composicao: 5, ausencia_artefatos: 5 }, nota_total: 97, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Prato correto, ingredientes compatíveis, luz natural, sem texto.' }, idempotency_key: 'entrega-pj-0001' },
      entregar_por_fragmentos: 'iniciar_transferencia_imagem (com trabalho_id/tentativa_id) → enviar_fragmento_imagem … → finalizar_transferencia_imagem → entregar_fotografia { arquivo_id: "img_…" }',
    },
    autenticacao: 'Authorization: Bearer <chave de API do Chef ou token OAuth>. Produção fotográfica: administrador. Não existe credencial por trabalho: trabalho_id e tentativa_id são só identificadores; o servidor confere quem você é (dono do trabalho), o estado, a validade e a política do fornecedor.',
    endpoint_mcp: `${baseUrl}/mcp`,
    documentacao: `${baseUrl}/api/docs#mcp`,
    limitacoes: [
      'O servidor não consegue continuar uma conversa do ChatGPT nem buscar arquivos do ChatGPT só pelo file_id: a imagem precisa ser entregue por uma das modalidades.',
      'A avaliação visual é um julgamento qualitativo registrado por um avaliador (agente ou pessoa); o Chef não inventa avaliações e não garante realismo de forma objetiva.',
      `Integração direta testada: ${INTEGRATED_KINDS.join(', ')}. OpenAI, Google, ComfyUI e outros entram como agentes MCP externos ou por uma API compatível com o adaptador http_generico.`,
    ],
  };
}

// ------------------------------------------------------------------ limites de autorização
/**
 * Pode autorizar UMA nova geração nesta integração? Política da integração (pausa, circuit breaker, cota opcional,
 * intervalo, concorrência, orçamento) + proteções de infraestrutura do Chef (opcionais). Nenhuma cota global.
 */
function limitCheck(d, { prov, actor }) {
  const c = cfg();
  const pol = P.checkGeneration(d, prov, { actor });
  I.infraCheck(d);
  if (c.limite_por_conta > 0) {
    const n = d.prepare("SELECT COUNT(*) n FROM photo_audit_logs WHERE event = 'autorizacao' AND actor = ? AND created_at > ?").get(String(actor).slice(0, 120), sql(-c.janela_horas * 3600e3)).n;
    if (n >= c.limite_por_conta) throw err(429, 'limite_conta', `Limite de ${c.limite_por_conta} autorizações por conta em ${c.janela_horas} h atingido`);
  }
  const cost = prov.cost_cents || 0;
  const day = sql().slice(0, 10);
  const month = sql().slice(0, 7);
  const spent = (since, pid = null) => d.prepare(`SELECT COALESCE(SUM(cost_cents), 0) n FROM photo_generation_attempts WHERE counts_quota = 1 AND authorized_at >= ?${pid ? ' AND provider_id = ?' : ''}`).get(since, ...(pid ? [pid] : [])).n;
  if (cost && c.orcamento_diario_centavos > 0 && spent(day) + cost > c.orcamento_diario_centavos) throw err(402, 'orcamento_diario', 'Orçamento diário de geração esgotado');
  if (cost && c.orcamento_mensal_centavos > 0 && spent(`${month}-01`) + cost > c.orcamento_mensal_centavos) throw err(402, 'orcamento_mensal', 'Orçamento mensal de geração esgotado');
  if (cost && prov.daily_budget_cents > 0 && spent(day, prov.id) + cost > prov.daily_budget_cents) throw err(402, 'orcamento_fornecedor', `Orçamento diário do fornecedor ${prov.id} esgotado`);
  if (cost && prov.monthly_budget_cents > 0 && spent(`${month}-01`, prov.id) + cost > prov.monthly_budget_cents) throw err(402, 'orcamento_fornecedor', `Orçamento mensal do fornecedor ${prov.id} esgotado`);
  return pol.cota;
}
function usableProvider(d, id, { integrated = false, ctx = null } = {}) {
  const p = ctx ? P.resolveProvider(d, ctx, id) : provider(d, id || 'mcp-externo');
  if (!p) throw err(404, 'fornecedor_inexistente', `Fornecedor não cadastrado: ${id}`);
  if (!p.enabled) throw err(423, 'fornecedor_desativado', `Fornecedor ${p.id} está desativado`);
  if (p.paid && !p.paid_authorized_by) throw err(403, 'fornecedor_pago_nao_autorizado', `O fornecedor ${p.id} é pago e não foi autorizado explicitamente pelo administrador`);
  if (integrated && (p.mode !== 'integrado' || !INTEGRATED_KINDS.includes(p.kind))) throw err(409, 'fornecedor_sem_integracao', `O fornecedor ${p.id} não tem integração direta (${p.kind}/${p.mode}); use o modo externo pelo MCP`);
  return p;
}

// ------------------------------------------------------------------ 1. reserva (sem autorização)
function nextTask(ctx, a = {}) {
  const key = I.needKey(a.idempotency_key);
  const actor = I.actorOf(ctx);
  const uid = I.userIdOf(ctx);
  if (!uid) throw err(401, 'nao_autenticado', 'Operação de produção fotográfica exige usuário autenticado (OAuth, chave de API ou sessão).');
  I.recover();
  const d = db.get();
  const prev = idemGet(d, 'v2.tarefa', key);
  if (prev) return prev;
  return db.tx(() => {
    const again = idemGet(d, 'v2.tarefa', key);
    if (again) return again;
    const c = I.controller(d);
    if (c.state === 'paused') throw err(423, 'producao_pausada', `Produção pausada pelo administrador${c.reason ? `: ${c.reason}` : ''}. Imagens já geradas ainda podem ser entregues (entregar_fotografia).`);
    const prov = usableProvider(d, a.fornecedor, { ctx });
    P.checkGeneration(d, prov, { actor, reserving: true }); // não reserva numa integração pausada ou sem cota: outra integração segue livre
    I.infraCheck(d, { reserving: true });
    const conf = cfg();
    const active = I.activeCount(d);
    if (active >= conf.concorrencia) {
      const first = d.prepare(`SELECT reserved_until FROM photo_jobs WHERE state IN (${I.ACTIVE.map(() => '?').join(',')}) ORDER BY reserved_until LIMIT 1`).get(...I.ACTIVE);
      throw err(409, 'concorrencia_esgotada', `${active} trabalho(s) ativo(s) (limite de concorrência ${conf.concorrencia}). A vaga mais próxima libera até ${iso(first?.reserved_until)}. Trabalhos parados expiram sozinhos e não bloqueiam a fila.`, { ativos: active, concorrencia: conf.concorrencia, libera_ate: iso(first?.reserved_until) });
    }
    const pick = I.pickCandidate(d, actor);
    if (!pick) throw err(404, 'sem_trabalho', 'Nenhuma receita elegível sem foto no momento.');
    const { rec } = pick;
    let job = pick.job;
    if (!job) {
      job = { id: newId('pj'), state: 'pending' };
      d.prepare("INSERT INTO photo_jobs (id, recipe_id, recipe_code, recipe_title, state, priority, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)").run(job.id, rec.id, rec.code, rec.title, pick.priority, sql(), sql());
      audit(d, { job: job.id, event: 'fila.criado', to: 'pending', detail: `#${rec.code} prioridade ${pick.priority}`, actor });
      job = getJob(d, job.id);
    }
    const token = crypto.randomBytes(32).toString('base64url'); // segredo interno (coluna única); nunca é devolvido ao cliente
    const attemptId = newId('pa');
    const until = sql(conf.reserva_minutos * 60e3);
    const hash = I.contentHash(rec.id);
    move(d, job, 'reserved', { actor, detail: `reserva sem autorização (${prov.id})`, set: { worker_id: actor, owner_user_id: uid, reservation_token_hash: sha(token), reserved_until: until, heartbeat_at: sql(), content_hash: hash, priority: pick.priority, recipe_title: rec.title, idempotency_key: key, next_attempt_id: attemptId, provider_id: prov.id } });
    const { prompt, prompt_negativo } = buildPrompt(rec);
    const out = {
      status: 'ok',
      trabalho_id: job.id,
      tentativa_id: attemptId,
      codigo_receita: rec.code,
      titulo: rec.title,
      ingredientes: ingredientsOf(rec),
      preparo: stepsOf(rec),
      descricao_fotografica: descricaoFotografica(rec),
      prompt_geracao: prompt,
      prompt_negativo,
      restricoes: I.RESTRICTIONS,
      hash_conteudo: hash,
      prazo_reserva: iso(until),
      fornecedor: prov.id,
      modalidades_envio: ['base64', 'url', 'fragmentos', 'http', 'arquivo_id', 'openai'],
      chave_idempotencia: `pub_${attemptId}`,
      estado: 'reserved',
      autorizado: false,
      proximo_passo: 'Chame autorizar_geracao_fotografica (trabalho_id + tentativa_id) ANTES de gerar. A reserva não consome o limite; só a autorização conta. Não há credencial: o servidor reconhece você pela autenticação.',
    };
    idemSet(d, 'v2.tarefa', key, out);
    return out;
  }, { immediate: true });
}

// ------------------------------------------------------------------ 2. autorização (conta no limite, atômica)
function authorize(ctx, a = {}) {
  const key = I.needKey(a.idempotency_key);
  const actor = I.actorOf(ctx);
  const d = db.get();
  const prev = idemGet(d, 'v2.autorizar', key);
  if (prev) return prev;
  const jid = str(a.trabalho_id, 'trabalho_id', { max: 60 });
  const aid = str(a.tentativa_id, 'tentativa_id', { max: 60 });
  I.recover();
  return db.tx(() => {
    const again = idemGet(d, 'v2.autorizar', key);
    if (again) return again;
    const job = getJob(d, jid);
    if (!job) throw err(404, 'trabalho_inexistente', 'Trabalho não encontrado');
    const existing = getAttempt(d, aid);
    if (existing) { // nunca uma segunda autorização para a mesma tentativa
      if (existing.job_id !== job.id) throw err(404, 'tentativa_inexistente', 'A tentativa não pertence a este trabalho');
      I.access(d, ctx, job, existing, a);
      const out = { status: 'ok', idempotente: true, autorizado: true, trabalho_id: job.id, tentativa_id: aid, estado_tentativa: existing.state, observacao: 'Esta tentativa já estava autorizada; nenhuma autorização nova foi criada.' };
      idemSet(d, 'v2.autorizar', key, out);
      return out;
    }
    if (job.state !== 'reserved') throw err(409, 'estado_invalido', `O trabalho está em "${job.state}"; só reservas podem ser autorizadas`);
    if (job.next_attempt_id !== aid) throw err(409, 'tentativa_divergente', 'tentativa_id não é a emitida para esta reserva');
    if (job.reserved_until < sql()) throw err(410, 'reserva_expirada', 'A reserva expirou; peça outra tarefa (nenhuma geração foi autorizada)');
    I.access(d, ctx, job, null, a); // só quem reservou autoriza (identidade, não segredo)
    const c = I.controller(d);
    if (c.state === 'paused') throw err(423, 'producao_pausada', 'Produção pausada pelo administrador; nenhuma geração foi autorizada (imagens já geradas ainda podem ser entregues)');
    if (job.attempts >= I.maxAttempts()) throw err(409, 'tentativas_esgotadas', `A receita já teve ${job.attempts} tentativas (máximo ${I.maxAttempts()})`);
    const prov = usableProvider(d, a.fornecedor || job.provider_id, { ctx });
    const w = limitCheck(d, { prov, actor });
    if (I.contentHash(job.recipe_id) !== job.content_hash) {
      move(d, job, 'retry_wait', { actor, detail: 'receita alterada antes da autorização', set: { next_attempt_at: sql(), last_error: 'receita_alterada', next_attempt_id: '' } });
      return { fail: err(409, 'receita_alterada', 'A receita foi alterada depois da reserva; peça outra tarefa (nada foi autorizado)') };
    }
    d.prepare('INSERT INTO photo_generation_attempts (id, job_id, recipe_code, auth_token_hash, authorized_at, state, origin, publish_key, provider_id, cost_cents, owner_user_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(aid, job.id, job.recipe_code, job.reservation_token_hash, sql(), 'authorized', a.origem === 'manual' ? 'manual' : 'auto', `pub_${aid}`, prov.id, prov.cost_cents || 0, getJob(d, job.id).owner_user_id ?? I.userIdOf(ctx), sql());
    P.markProbe(d, prov, aid);
    const until = sql(cfg().autorizacao_minutos * 60e3);
    move(d, job, 'generation_authorized', { actor, attempt: aid, set: { attempts: job.attempts + 1, reserved_until: until, provider_id: prov.id }, detail: `autorização ${prov.id}${w ? ` (${w.usadas + 1}/${w.limite} em ${w.janela_horas} h)` : ' (sem cota artificial)'}` });
    audit(d, { job: job.id, attempt: aid, event: 'autorizacao', detail: `v2 ${prov.id}; expira ${until} UTC`, actor });
    const out = { status: 'ok', autorizado: true, trabalho_id: job.id, tentativa_id: aid, fornecedor: prov.id, prazo: iso(until), saldo_restante: w ? w.saldo - 1 : null, cota: w ? `${w.usadas + 1}/${w.limite} em ${w.janela_horas} h (política local de ${prov.id})` : 'sem cota artificial', estado: 'authorized', uma_geracao: true, proximo_passo: 'Gere UMA imagem e entregue com entregar_fotografia (trabalho_id + tentativa_id). Se a conversa cair, a entrega pode ser feita depois, por qualquer cliente autenticado com a mesma conta, sem nova geração.' };
    idemSet(d, 'v2.autorizar', key, out);
    return out;
  }, { immediate: true });
}
function authorizeOrThrow(ctx, a) { const r = authorize(ctx, a); if (r?.fail) throw r.fail; return r; }

// ------------------------------------------------------------------ 3. vínculo do arquivo recebido à tentativa
/**
 * Persiste os bytes recebidos como original da tentativa e marca a geração como confirmada pela evidência do arquivo.
 * Não consome autorização. Aceita tentativa autorizada, gerando, gerada sem arquivo, ou de resultado desconhecido ainda retomável.
 */
async function attachFile(ctx, a, { job, at, actor }) {
  const d = db.get();
  const got = await require('./imgxfer').resolveForPhoto(ctx, a).catch((e) => {
    db.tx(() => audit(d, { job: job.id, attempt: at.id, event: 'transferencia.falha', detail: `${e.code}: ${e.message}`, actor }));
    throw e;
  });
  if (!got) return null;
  if (at.file_sha256 && got.file.sha256 !== at.file_sha256) throw err(409, 'arquivo_divergente', 'Este arquivo é diferente do que já foi recebido para esta tentativa');
  I.storeOriginal(at, got.file); // bytes persistidos ANTES de qualquer mudança de estado
  db.tx(() => {
    const j = getJob(d, job.id);
    const t = getAttempt(d, at.id);
    const reserve = { reserved_until: sql(cfg().autorizacao_minutos * 60e3), heartbeat_at: sql(), worker_id: actor, reservation_token_hash: t.auth_token_hash, last_error: '' };
    setAttempt(d, t.id, { transfer_source: got.source, client_origin: JSON.stringify(got.origin).slice(0, 400) });
    if (['authorized', 'generating'].includes(t.state) && ['generation_authorized', 'generating'].includes(j.state)) {
      setAttempt(d, t.id, { state: 'generated', generated_at: sql(), file_id: String(got.externalId).slice(0, 200), error_code: '' });
      move(d, j, 'generated', { actor, attempt: t.id, detail: `arquivo recebido (${got.source}, ${got.file.sha256.slice(0, 12)}…)`, set: reserve });
    } else if (t.state === 'unknown' || (t.state === 'interrupted' && !d.prepare("SELECT 1 FROM photo_quality_reviews WHERE attempt_id = ? AND result = 'aprovada'").get(t.id))) {
      const rec = I.recoverable(d, j, t);
      if (!rec.ok) throw err(409, 'nao_retomavel', `Esta tentativa não pode mais receber arquivo: ${rec.motivo}`);
      setAttempt(d, t.id, { state: 'generated', generated_at: sql(), file_id: String(got.externalId).slice(0, 200), error_code: '' });
      move(d, j, 'generated', { actor, attempt: t.id, detail: 'arquivo entregue após resultado desconhecido/expirado (sem nova geração)', set: reserve });
    } else if (t.state === 'generated') {
      if (!t.file_id) setAttempt(d, t.id, { file_id: String(got.externalId).slice(0, 200) });
      d.prepare('UPDATE photo_jobs SET reserved_until = ?, heartbeat_at = ? WHERE id = ?').run(reserve.reserved_until, sql(), j.id);
    }
    audit(d, { job: j.id, attempt: t.id, event: 'arquivo.recebido', detail: `${got.source} ${got.file.width}x${got.file.height} sha256 ${got.file.sha256}`, actor });
    if (t.counts_quota) P.success(d, t.provider_id, actor); // arquivo real recebido = a integração funcionou
  }, { immediate: true });
  if (got.ref) require('./imgxfer').markUsed(got.ref, at.id);
  return { arquivo_id: got.ref || null, sha256: got.file.sha256, formato: got.file.mime, largura: got.file.width, altura: got.file.height, tamanho_bytes: got.file.size ?? got.file.buffer.length, modalidade: got.source, estado: 'received' };
}

/** Trabalho + tentativa pelos ids; o acesso vem da identidade autenticada (photoprod.access), não de segredo. */
function locate(d, a, ctx, mode = 'dono') {
  return I.checkToken(d, a, ctx, mode);
}

// ------------------------------------------------------------------ 4. avaliação vinculada ao hash
function reviewImage(ctx, a = {}) {
  const key = I.needKey(a.idempotency_key);
  const actor = I.actorOf(ctx);
  const d = db.get();
  const prev = idemGet(d, 'v2.avaliacao', key);
  if (prev) return prev;
  const fileSha = str(a.arquivo_sha256, 'arquivo_sha256', { max: 64 }).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(fileSha)) throw err(400, 'sha256_invalido', 'arquivo_sha256: SHA-256 (64 hex) do arquivo avaliado');
  const v = I.validateReview(a);
  if (a.resultado && !['aprovada', 'rejeitada'].includes(a.resultado)) throw err(400, 'resultado_invalido', 'resultado deve ser "aprovada" ou "rejeitada"');
  if (a.resultado === 'aprovada' && !v.can) throw err(422, 'aprovacao_invalida', `Não é possível aprovar: ${v.why}. Registre como "rejeitada".`);
  const resultado = a.resultado || (v.can ? 'aprovada' : 'rejeitada');
  return db.tx(() => {
    const { job, at, isOwner } = locate(d, a, ctx, 'avaliador');
    // Quem gerou avalia como "agente gerador"; outro usuário (ou o painel, que declara avaliador independente) fica registrado como independente
    const independent = !isOwner || a.avaliador === 'independente';
    if (!at.file_sha256 || !I.hasOriginal(at)) throw err(409, 'arquivo_nao_recebido', 'Nenhum arquivo confirmado no servidor para esta tentativa. Entregue a imagem antes de avaliar (o servidor não aceita avaliação de imagem que não recebeu).');
    if (!I.sameHash(fileSha, at.file_sha256)) throw err(409, 'hash_divergente', 'arquivo_sha256 não é o do arquivo recebido para esta tentativa: a avaliação precisa ser do arquivo exato');
    const old = d.prepare('SELECT * FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
    if (old) throw err(409, 'ja_avaliada', `Esta imagem já foi avaliada (${old.result}, nota ${old.total})`);
    if (at.state !== 'generated' || job.state !== 'generated') throw err(409, 'estado_invalido', `Só imagens recebidas e não avaliadas podem ser avaliadas (tentativa ${at.state}, trabalho ${job.state})`);
    const out0 = I.applyReview(d, job, at, v, resultado, `${actor}${independent ? ' (avaliador independente)' : ''}`);
    d.prepare('UPDATE photo_quality_reviews SET file_sha256 = ?, reviewer_kind = ? WHERE attempt_id = ?').run(at.file_sha256, independent ? 'avaliador_independente' : 'agente_gerador', at.id);
    const out = { ...out0, arquivo_sha256: at.file_sha256, avaliador: independent ? 'independente' : 'agente_gerador', proximo_passo: resultado === 'aprovada' ? 'solicitar_publicacao_imagem' : out0.proximo_passo };
    idemSet(d, 'v2.avaliacao', key, out);
    return out;
  }, { immediate: true });
}

// ------------------------------------------------------------------ 5. pedido de publicação (fila do worker)
function requestPublish(ctx, a = {}) {
  const actor = I.actorOf(ctx);
  const d = db.get();
  const out = db.tx(() => {
    const { job, at } = locate(d, a, ctx, 'publicador');
    const opKey = a.idempotency_key ? I.needKey(a.idempotency_key) : at.publish_key;
    const same = d.prepare("SELECT * FROM photo_operations WHERE kind = 'publicar' AND idempotency_key = ?").get(opKey);
    if (same) return { op: same, idem: true };
    const live = d.prepare(`SELECT * FROM photo_operations WHERE kind = 'publicar' AND attempt_id = ? AND state IN (${LIVE_OPS.map(() => '?').join(',')})`).get(at.id, ...LIVE_OPS);
    if (live) return { op: live, idem: true };
    if (at.state === 'published') return { done: { status: 'ok', idempotente: true, estado: 'published', capa: at.cover_url, observacao: 'Já publicada; nada foi repetido.' } };
    // Pausa administrativa global: a publicação é enfileirada e o worker a conclui quando a produção for retomada
    const review = d.prepare('SELECT * FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
    if (!review || review.result !== 'aprovada') throw err(409, 'sem_aprovacao', 'A publicação exige avaliação aprovada desta imagem (registrar_avaliacao_imagem)');
    if (!at.file_sha256 || !I.hasOriginal(at)) throw err(409, 'arquivo_nao_recebido', 'O arquivo aprovado não está no servidor; reenvie a MESMA imagem com entregar_fotografia');
    if (review.file_sha256 && !I.sameHash(review.file_sha256, at.file_sha256)) throw err(409, 'hash_divergente', 'A avaliação não corresponde ao arquivo guardado');
    const okState = (job.state === 'approved' && at.state === 'approved') || (job.state === 'retry_wait' && at.state === 'interrupted') || job.state === 'uploading';
    if (!okState) throw err(409, 'estado_invalido', `Estado não permite publicar (trabalho ${job.state}, tentativa ${at.state})`);
    const id = newId('op');
    d.prepare("INSERT INTO photo_operations (id, kind, job_id, attempt_id, provider_id, state, idempotency_key, max_runs, requested_by, next_run_at, created_at, updated_at) VALUES (?, 'publicar', ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)")
      .run(id, job.id, at.id, at.provider_id || '', opKey, cfg().operacao_max_execucoes, String(actor).slice(0, 120), sql(), sql(), sql());
    audit(d, { job: job.id, attempt: at.id, event: 'publicacao.enfileirada', detail: `operação ${id}`, actor });
    return { op: getOp(d, id), idem: false };
  }, { immediate: true });
  if (out.done) return out.done;
  kick();
  return { status: 'ok', operacao_id: out.op.id, estado_operacao: out.op.state, idempotente: out.idem, trabalho_id: out.op.job_id, tentativa_id: out.op.attempt_id, observacao: 'O worker do servidor conclui a publicação mesmo que o cliente desconecte. Consulte com consultar_trabalho_fotografico.' };
}

// ------------------------------------------------------------------ 6. entrega em uma chamada
async function deliver(ctx, a = {}) {
  const key = I.needKey(a.idempotency_key);
  const actor = I.actorOf(ctx);
  const d = db.get();
  const saved = idemGet(d, 'v2.entregar', key);
  if (saved) return saved;
  // Fluxo 3: imagem já existente identificada pela receita (sem trabalho): sem autorização de geração, sem cota
  if (!a.trabalho_id && a.codigo_receita) return attachExisting(ctx, a, { origin: 'existente' });
  I.recover();
  let { job, at } = (() => {
    const job0 = getJob(d, str(a.trabalho_id, 'trabalho_id', { max: 60 }));
    if (job0 && job0.state === 'reserved' && !getAttempt(d, a.tentativa_id)) {
      if (a.autorizar_se_necessario !== true) throw err(409, 'autorizacao_necessaria', 'Esta reserva ainda não tem autorização de geração. Chame autorizar_geracao_fotografica (ou repita com autorizar_se_necessario: true se a imagem JÁ foi gerada — a geração é contabilizada no limite).');
      authorizeOrThrow(ctx, { trabalho_id: a.trabalho_id, tentativa_id: a.tentativa_id, credencial: credOf(a), idempotency_key: `${key}:auth` });
    }
    return db.tx(() => locate(d, a, ctx), { immediate: true });
  })();
  if (at.state === 'published') return { status: 'ok', idempotente: true, estado: 'published', capa: at.cover_url };
  const hasSource = a.fonte || a.arquivo || a.arquivo_id;
  let arquivo = null;
  if (hasSource) arquivo = await attachFile(ctx, a, { job, at, actor });
  else if (!at.file_sha256 || !I.hasOriginal(at)) throw err(409, 'arquivo_necessario', 'Informe a imagem: fonte (url/base64), arquivo_id (img_…) ou arquivo (ChatGPT).');
  at = getAttempt(d, at.id);
  job = getJob(d, job.id);
  const result = { status: 'ok', trabalho_id: job.id, tentativa_id: at.id, arquivo: arquivo || { sha256: at.file_sha256, estado: 'received', observacao: 'arquivo já estava no servidor' } };
  // Avaliação (opcional nesta chamada): sem avaliação, o trabalho espera um avaliador; o worker nunca inventa uma
  const av = a.avaliacao && typeof a.avaliacao === 'object' ? a.avaliacao : (a.notas ? a : null);
  if (av && at.state === 'generated') {
    const r = reviewImage(ctx, { ...av, trabalho_id: job.id, tentativa_id: at.id, credencial: credOf(a), arquivo_sha256: at.file_sha256, idempotency_key: `${key}:rev` });
    result.avaliacao = { resultado: r.estado === 'approved' ? 'aprovada' : 'rejeitada', nota_total: r.nota_total, revisao_manual: r.revisao_manual || false };
  } else if (av && at.state !== 'generated') {
    result.avaliacao = { observacao: `avaliação ignorada: a tentativa está em "${at.state}"` };
  }
  at = getAttempt(d, at.id);
  if (at.state === 'approved' || (at.state === 'interrupted' && d.prepare("SELECT 1 FROM photo_quality_reviews WHERE attempt_id = ? AND result = 'aprovada'").get(at.id))) {
    if (a.publicar !== false) Object.assign(result, requestPublish(ctx, { trabalho_id: job.id, tentativa_id: at.id, credencial: credOf(a) }), { status: 'ok' });
  }
  const st = universalState(d, getJob(d, job.id));
  result.estado = st;
  result.proximo_passo = nextStep(st, { fileOk: true });
  db.tx(() => idemSet(d, 'v2.entregar', key, result));
  return result;
}

// ------------------------------------------------------------------ 7. consulta e listagem
function jobView(d, job, { full = true } = {}) {
  const at = lastAttempt(d, job.id);
  const op = liveOp(d, job.id) || null;
  const last = op || lastOp(d, job.id) || null;
  const st = universalState(d, job, at, op);
  const review = at && d.prepare('SELECT total, result, fidelity_confirmed, file_sha256, reviewer, reviewer_kind, justification, created_at FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
  const fileOk = !!(at && at.file_sha256 && I.hasOriginal(at));
  const errors = d.prepare("SELECT created_at quando, event evento, detail detalhe FROM photo_audit_logs WHERE job_id = ? AND (event LIKE '%falha%' OR event LIKE '%alerta%' OR to_state IN ('retry_wait', 'failed', 'rejected')) ORDER BY id DESC LIMIT 5").all(job.id).map((x) => ({ ...x, quando: iso(x.quando) }));
  const v = {
    trabalho_id: job.id,
    codigo_receita: job.recipe_code,
    titulo: job.recipe_title,
    estado: st,
    estado_interno: { trabalho: job.state, tentativa: at?.state || null, operacao: last ? `${last.kind}:${last.state}` : null },
    progresso: PROGRESS[st] ?? 0,
    tentativa_id: at?.id || null,
    fornecedor: at?.provider_id || job.provider_id || null,
    tentativas: job.attempts,
    arquivo: at ? { recebido: fileOk, sha256: at.file_sha256 || null, modalidade: at.transfer_source || null } : null,
    avaliacao: review ? { resultado: review.result, nota_total: review.total, vinculada_ao_arquivo: !!review.file_sha256 && review.file_sha256 === at.file_sha256, avaliador: review.reviewer_kind } : null,
    operacao: last ? { operacao_id: last.id, tipo: last.kind, estado: last.state, execucoes: last.runs, proxima_execucao: ['queued', 'retry_wait', 'waiting_provider'].includes(last.state) ? iso(last.next_run_at) : null, erro: last.error_code ? { codigo: last.error_code, mensagem: last.error_message } : null } : null,
    publicacao: job.state === 'completed' ? { capa: job.cover_url, confirmada: !!recipeRow(d, job.recipe_id)?.cover && recipeRow(d, job.recipe_id).cover === job.cover_url } : null,
    ultimo_erro: job.last_error || null,
    reserva_expira_em: iso(job.reserved_until),
    proxima_tentativa_em: iso(job.next_attempt_at),
    proxima_acao: nextStep(st, { fileOk, op }),
    atualizado_em: iso(job.updated_at),
  };
  if (full) v.erros_recentes = errors;
  return v;
}
function consult(ctx, a = {}) {
  const d = db.get();
  let job = null;
  if (a.operacao_id) { const op = getOp(d, a.operacao_id); if (op) job = getJob(d, op.job_id); }
  if (!job && a.trabalho_id) job = getJob(d, a.trabalho_id);
  if (!job && a.codigo_receita) job = d.prepare('SELECT * FROM photo_jobs WHERE recipe_code = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(String(a.codigo_receita).toUpperCase().replace(/^#/, ''));
  if (!job) throw err(404, 'trabalho_inexistente', 'Trabalho não encontrado (informe trabalho_id, operacao_id ou codigo_receita)');
  return { status: 'ok', ...jobView(d, job) };
}
const GROUPS = {
  aguardando_autorizacao: ['reserved'], aguardando_geracao: ['authorized', 'generating'], aguardando_arquivo: ['awaiting_upload', 'receiving', 'generation_unknown'],
  aguardando_avaliacao: ['awaiting_review', 'received'], aprovados: ['approved'], processando: ['processing'], publicando: ['publishing'],
  revisao: ['manual_review', 'failed'], nova_tentativa: ['retry_wait', 'expired', 'rejected'],
};
function listPending(ctx, a = {}) {
  const d = db.get();
  const filtro = a.estado ? String(a.estado) : '';
  const rows = d.prepare("SELECT * FROM photo_jobs WHERE state NOT IN ('completed', 'skipped') ORDER BY updated_at DESC LIMIT 500").all();
  const items = rows.map((j) => jobView(d, j, { full: false })).filter((v) => !filtro || v.estado === filtro || (GROUPS[filtro] || []).includes(v.estado));
  const grupos = Object.fromEntries(Object.entries(GROUPS).map(([g, sts]) => [g, items.filter((v) => sts.includes(v.estado)).length]));
  const lim = Math.min(200, Math.max(1, Number(a.limite) || 50));
  return { status: 'ok', total: items.length, grupos, itens: items.slice(0, lim), estados_validos: STATES, filtros_de_grupo: Object.keys(GROUPS) };
}

// ------------------------------------------------------------------ 8. worker
const worker = { id: `w_${process.pid}_${crypto.randomBytes(3).toString('hex')}`, timer: null, running: false, startedAt: null, ticks: 0, lastTick: null, lastRecover: 0 };
const RECOVER_EVERY_MS = 60e3; // recuperação periódica (reservas vencidas etc.): as ferramentas de leitura não gravam nada
const _test = { crashOn: null }; // testes: simula queda do processo no meio de uma operação
function beat(d, extra = {}) {
  try {
    const cols = { worker_id: worker.id, heartbeat_at: sql(), ...extra };
    const keys = Object.keys(cols);
    d.prepare(`UPDATE photo_worker_state SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = 1`).run(...keys.map((k) => cols[k]));
  } catch { /* antes da migração */ }
}
function claim(d) {
  return db.tx(() => {
    const t = sql();
    const op = d.prepare(`SELECT * FROM photo_operations WHERE (state IN ('queued', 'retry_wait', 'waiting_provider') AND next_run_at <= ?) OR (state = 'running' AND lease_until < ?) ORDER BY next_run_at, created_at LIMIT 1`).get(t, t);
    if (!op) return null;
    const lease = sql(cfg().worker_lease_segundos * 1000);
    const n = d.prepare('UPDATE photo_operations SET state = ?, lease_owner = ?, lease_until = ?, heartbeat_at = ?, runs = runs + 1, updated_at = ? WHERE id = ? AND state = ? AND updated_at = ?')
      .run('running', worker.id, lease, t, t, op.id, op.state, op.updated_at).changes;
    if (!n) return null;
    if (op.state === 'running') audit(d, { job: op.job_id, attempt: op.attempt_id, event: 'worker.lease_retomado', detail: `operação ${op.id} (lease de ${op.lease_owner} venceu)`, actor: worker.id });
    return { ...getOp(d, op.id), resumed: op.state === 'running', previous: op.state };
  }, { immediate: true });
}
function finishOp(d, op, state, { code = '', message = '', result = null, retryMs = 0, refund = false } = {}) {
  db.tx(() => {
    const cur = getOp(d, op.id);
    if (!cur || cur.lease_owner !== worker.id || cur.state !== 'running') return; // outro worker assumiu
    const cols = { state, lease_owner: '', lease_until: null, error_code: code, error_message: String(message).slice(0, 300) };
    if (result) cols.result = JSON.stringify(result).slice(0, 4000);
    if (['done', 'failed', 'cancelled'].includes(state)) cols.finished_at = sql();
    if (['retry_wait', 'waiting_provider', 'queued'].includes(state)) cols.next_run_at = sql(retryMs);
    if (refund) cols.runs = Math.max(0, cur.runs - 1); // espera por pausa de manutenção não gasta execuções
    setOp(d, op.id, cols);
    audit(d, { job: op.job_id, attempt: op.attempt_id, event: `worker.${op.kind}.${state}`, detail: `${op.id}${code ? ` ${code}: ${message}` : ''}`.slice(0, 480), actor: worker.id });
  }, { immediate: true });
}
const opBackoff = (runs) => Math.min(30 * 60e3, 5e3 * 2 ** Math.max(0, runs - 1));

async function runPublish(d, op) {
  const actor = `worker ${worker.id}`;
  // Fase 1: deixa o trabalho pronto para publicar (inclusive retomando uma publicação interrompida)
  const ready = db.tx(() => {
    let job = getJob(d, op.job_id);
    let at = getAttempt(d, op.attempt_id);
    if (!job || !at) return { final: 'failed', code: 'trabalho_inexistente', msg: 'trabalho ou tentativa não existe mais' };
    if (at.state === 'published' || job.state === 'completed') return { final: 'done', result: { estado: 'published', capa: at.cover_url || job.cover_url, observacao: 'já estava publicada' } };
    if (['skipped', 'failed', 'manual_review', 'blocked'].includes(job.state)) return { final: 'cancelled', code: `trabalho_${job.state}`, msg: `trabalho em ${job.state}` };
    if (job.state === 'uploading') { // queda no meio da publicação anterior
      const r = recipeRow(d, job.recipe_id);
      if (r?.cover && r.cover === at.planned_url) {
        setAttempt(d, at.id, { state: 'published', cover_url: r.cover, published_at: sql() });
        move(d, job, 'completed', { actor, attempt: at.id, detail: 'reconciliada pelo worker: capa já estava publicada', set: { cover_url: r.cover } });
        return { final: 'done', result: { estado: 'published', capa: r.cover, reconciliada: true } };
      }
      if (I.finishFromStaging(d, job, at, actor)) return { final: 'done', result: { estado: 'published', capa: getJob(d, job.id).cover_url, concluida_do_arquivo_preparado: true } };
      setAttempt(d, at.id, { state: 'approved' });
      move(d, job, 'approved', { actor, attempt: at.id, detail: 'publicação interrompida: refeita pelo worker a partir do original' });
      job = getJob(d, job.id); at = getAttempt(d, at.id);
    }
    if (job.state === 'retry_wait' && at.state === 'interrupted') {
      const rec = I.recoverable(d, job, at);
      if (!rec.ok && !rec.ocupado) return { final: 'failed', code: 'nao_retomavel', msg: rec.motivo };
      if (rec.ocupado) return { retry: true, code: 'concorrencia', msg: rec.motivo };
      setAttempt(d, at.id, { state: 'approved', error_code: '' });
      move(d, job, 'approved', { actor, attempt: at.id, detail: 'retomada da imagem aprovada pelo worker' });
      job = getJob(d, job.id); at = getAttempt(d, at.id);
    }
    if (job.state !== 'approved' || at.state !== 'approved') return { final: 'failed', code: 'estado_invalido', msg: `trabalho ${job.state}, tentativa ${at.state}` };
    const review = d.prepare('SELECT * FROM photo_quality_reviews WHERE attempt_id = ?').get(at.id);
    if (!review || review.result !== 'aprovada') return { final: 'failed', code: 'sem_aprovacao', msg: 'sem avaliação aprovada' };
    if (review.file_sha256 && !I.sameHash(review.file_sha256, at.file_sha256)) return { final: 'failed', code: 'hash_divergente', msg: 'avaliação não corresponde ao arquivo' };
    if (I.controller(d).state === 'paused') return { retry: true, code: 'producao_pausada', msg: 'produção pausada' };
    const r = recipeRow(d, job.recipe_id);
    const stop = (state, code, msg) => { setAttempt(d, at.id, { state: 'interrupted', error_code: code }); move(d, job, state, { actor, attempt: at.id, detail: msg, set: state === 'retry_wait' ? { next_attempt_at: sql(), last_error: code } : {} }); return { final: 'cancelled', code, msg }; };
    if (!r || r.status !== 'published') return stop('skipped', 'receita_indisponivel', 'receita excluída ou despublicada');
    if (r.cover) return stop('skipped', 'capa_existente', 'a receita já tem capa (preservada)');
    if (I.contentHash(job.recipe_id) !== job.content_hash) return stop('retry_wait', 'receita_alterada', 'a receita foi alterada depois da autorização');
    move(d, job, 'uploading', { actor, attempt: at.id, set: { reserved_until: sql(I.RESERVE_MIN * 60e3) } });
    setAttempt(d, at.id, { state: 'uploading' });
    return { job: getJob(d, job.id), at: getAttempt(d, at.id) };
  }, { immediate: true });
  if (ready.final) return finishOp(d, op, ready.final, { code: ready.code, message: ready.msg, result: ready.result });
  if (ready.retry && ready.code === 'producao_pausada') return finishOp(d, op, 'retry_wait', { code: ready.code, message: 'aguardando o fim da pausa de manutenção (publicação preservada na fila)', retryMs: 30e3, refund: true });
  if (ready.retry) return finishOp(d, op, 'retry_wait', { code: ready.code, message: ready.msg, retryMs: opBackoff(op.runs) });
  // Fase 2: processamento + publicação transacional (mesmo núcleo do controlador)
  try {
    if (_test.crashOn === 'publicar') { const e = new Error('queda simulada'); e.code = 'durante_upload'; throw e; }
    const res = await I.publishCore(actor, ready.job, ready.at, { key: ready.at.publish_key });
    if (res?.confirmado) return finishOp(d, op, 'done', { result: { estado: 'published', capa: res.capa, largura: res.largura, altura: res.altura, formato: res.formato, marca_dagua: res.marca_dagua } });
    return finishOp(d, op, 'retry_wait', { code: 'confirmacao_falhou', message: 'publicação sem confirmação; será verificada de novo', retryMs: opBackoff(op.runs) });
  } catch (e) {
    if (e.code === 'durante_upload') throw e; // queda simulada: lease fica vencendo, como num processo morto
    const j = getJob(d, op.job_id);
    const terminal = !['approved', 'uploading'].includes(j.state); // reprovada (imagem repetida, proporção) ou pulada
    if (terminal || op.runs >= op.max_runs) return finishOp(d, op, 'failed', { code: e.code || 'erro', message: e.message });
    return finishOp(d, op, 'retry_wait', { code: e.code || 'erro', message: e.message, retryMs: opBackoff(op.runs) });
  }
}

async function tick() {
  if (worker.running) return 0;
  worker.running = true;
  let n = 0;
  const d = db.get();
  try {
    worker.ticks++;
    worker.lastTick = Date.now();
    beat(d);
    if (Date.now() - worker.lastRecover >= RECOVER_EVERY_MS) {
      worker.lastRecover = Date.now();
      try { I.recover({ actor: `worker ${worker.id}` }); } catch (e) { beat(d, { last_error: `recuperação: ${String(e.message).slice(0, 150)}` }); }
    }
    for (let i = 0; i < 5; i++) {
      const op = claim(d);
      if (!op) break;
      n++;
      const hb = setInterval(() => { try { db.get().prepare('UPDATE photo_operations SET lease_until = ?, heartbeat_at = ? WHERE id = ? AND lease_owner = ? AND state = ?').run(sql(cfg().worker_lease_segundos * 1000), sql(), op.id, worker.id, 'running'); } catch { /* banco fechado */ } }, Math.max(1000, cfg().worker_lease_segundos * 300)).unref();
      try {
        if (op.kind === 'publicar') await runPublish(d, op);
        else if (op.kind === 'gerar') await require('./photoproviders').runGenerate(d, op, { finishOp, worker, actor: `worker ${worker.id}` });
        else finishOp(d, op, 'failed', { code: 'tipo_desconhecido', message: op.kind });
        beat(d, { last_op: op.id, processed: (d.prepare('SELECT processed FROM photo_worker_state WHERE id = 1').get()?.processed || 0) + 1 });
      } catch (e) {
        if (e.code === 'durante_upload') { beat(d, { last_error: 'queda simulada' }); break; }
        beat(d, { last_error: `${op.id}: ${String(e.message).slice(0, 150)}` });
        try { finishOp(d, op, op.runs >= op.max_runs ? 'failed' : 'retry_wait', { code: e.code || 'erro_worker', message: e.message, retryMs: opBackoff(op.runs) }); } catch { /* lease vence e outra execução retoma */ }
      } finally { clearInterval(hb); }
    }
  } catch (e) {
    beat(d, { last_error: String(e.message).slice(0, 150) });
  } finally { worker.running = false; }
  return n;
}
let kickPending = false;
function kick() { if (kickPending || !worker.timer) return; kickPending = true; setImmediate(() => { kickPending = false; tick().catch(() => {}); }); }
/** Roda o worker até a fila esvaziar (testes, reconciliação manual). */
async function drain(max = 50) { let total = 0; for (let i = 0; i < max; i++) { const n = await tick(); total += n; if (!n) break; } return total; }
let generation = 0;
function start() {
  if (worker.timer) return worker;
  const gen = ++generation;
  worker.startedAt = new Date().toISOString();
  try { db.get().prepare('UPDATE photo_worker_state SET worker_id = ?, started_at = ?, heartbeat_at = ? WHERE id = 1').run(worker.id, sql(), sql()); } catch { /* antes da migração */ }
  const loop = () => { tick().catch(() => {}).finally(() => { if (worker.timer && gen === generation) worker.timer = setTimeout(loop, cfg().worker_intervalo_ms).unref(); }); };
  worker.timer = setTimeout(loop, Math.min(500, cfg().worker_intervalo_ms)).unref();
  return worker;
}
function stop() { generation++; if (worker.timer) clearTimeout(worker.timer); worker.timer = null; }

// ------------------------------------------------------------------ 9. reconciliação
function reconcile(ctx = null) {
  const actor = ctx ? I.actorOf(ctx) : 'reconciliação automática';
  const d = db.get();
  const base = I.recover({ actor });
  const out = { ...base, operacoes_lease_vencido: 0, operacoes_encerradas: 0, tentativas_irrecuperaveis: 0, transferencias: null };
  db.tx(() => {
    const t = sql();
    out.operacoes_lease_vencido = d.prepare("UPDATE photo_operations SET state = 'queued', lease_owner = '', lease_until = NULL, next_run_at = ?, updated_at = ? WHERE state = 'running' AND lease_until < ?").run(t, t, t).changes;
    for (const op of d.prepare(`SELECT o.* FROM photo_operations o JOIN photo_jobs j ON j.id = o.job_id WHERE o.state IN (${LIVE_OPS.map(() => '?').join(',')}) AND j.state IN ('completed', 'skipped', 'failed')`).all(...LIVE_OPS)) {
      const j = getJob(d, op.job_id);
      setOp(d, op.id, { state: j.state === 'completed' ? 'done' : 'cancelled', finished_at: t, error_code: j.state === 'completed' ? '' : `trabalho_${j.state}`, lease_owner: '', lease_until: null });
      out.operacoes_encerradas++;
    }
    // Recuperação com prazo: imagem nunca confirmada no servidor depois do prazo vira "irrecuperável" (não é oferecida como disponível)
    for (const j of d.prepare("SELECT * FROM photo_jobs WHERE state = 'retry_wait' AND last_error = 'reserva_expirada'").all()) {
      const at = lastAttempt(d, j.id);
      if (!at || I.hasOriginal(at)) continue;
      if (Date.parse(iso(at.authorized_at)) + I.graceH() * 3600e3 > now()) continue;
      setAttempt(d, at.id, { error_code: 'arquivo_irrecuperavel' });
      d.prepare("UPDATE photo_jobs SET last_error = 'arquivo_irrecuperavel', updated_at = ? WHERE id = ?").run(t, j.id);
      audit(d, { job: j.id, attempt: at.id, event: 'recuperacao.expirada', detail: `nenhum arquivo confirmado em ${I.graceH()} h: tentativa encerrada sem publicação (a autorização continua contada); a receita segue elegível para nova geração`, actor });
      out.tentativas_irrecuperaveis++;
    }
  }, { immediate: true });
  try { out.transferencias = require('./imgxfer').sweep({ force: true }); } catch { /* opcional */ }
  kick();
  return { status: 'ok', ...out };
}

// ------------------------------------------------------------------ 10. diagnóstico por componente
async function diagnose(ctx = null) {
  const d = db.get();
  const base = await prod.diagnose();
  const ws = (() => { try { return d.prepare('SELECT * FROM photo_worker_state WHERE id = 1').get(); } catch { return null; } })();
  const ops = Object.fromEntries(d.prepare('SELECT state, COUNT(*) n FROM photo_operations GROUP BY state').all().map((r) => [r.state, r.n]));
  const stuck = d.prepare("SELECT COUNT(*) n FROM photo_operations WHERE state = 'running' AND lease_until < ?").get(sql()).n;
  const oldest = d.prepare("SELECT MIN(created_at) t FROM photo_operations WHERE state IN ('queued', 'retry_wait')").get().t;
  const providers = d.prepare('SELECT * FROM photo_providers ORDER BY id').all().map((p) => {
    const stt = P.statusOf(d, p);
    const fails = d.prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE provider_id = ? AND state IN ('failed', 'unknown') AND authorized_at > ?").get(p.id, sql(-7 * 86400e3)).n;
    return { id: p.id, tipo: p.kind, modo: p.mode, modalidade: p.modality, ativo: !!p.enabled, integracao_direta: p.mode === 'integrado' && INTEGRATED_KINDS.includes(p.kind), pago: !!p.paid, pago_autorizado: !!p.paid_authorized_by, credencial_configurada: p.credential_env ? !!process.env[p.credential_env] : null, disponivel_para_gerar: stt.disponivel_para_gerar, circuito: stt.circuito, pausa_administrativa: stt.pausa_administrativa, limite: stt.cota, ultima_falha: stt.ultima_falha, falhas_7_dias: fails };
  });
  const heartbeatAge = ws?.heartbeat_at ? Math.round((now() - Date.parse(iso(ws.heartbeat_at))) / 1000) : null;
  const xfer = ctx?.user ? require('./imgxfer').diagnose(ctx) : null;
  const pend = listPending(ctx, { limite: 1 });
  let next = base.proxima_acao_recomendada;
  if (!worker.timer) next = 'Worker parado neste processo: reinicie o servidor (o worker inicia junto).';
  else if (stuck) next = `${stuck} operação(ões) com lease vencido: reconciliar_trabalhos_fotograficos (o worker também retoma sozinho).`;
  else if (pend.grupos.aguardando_avaliacao) next = `${pend.grupos.aguardando_avaliacao} imagem(ns) aguardando avaliação: registrar_avaliacao_imagem.`;
  else if (pend.grupos.aguardando_arquivo) next = `${pend.grupos.aguardando_arquivo} trabalho(s) aguardando o arquivo: entregue a MESMA imagem com entregar_fotografia (só se ela existir; nada aqui confirma que existe).`;
  return {
    status: 'ok',
    versao: VERSION,
    agora_utc: new Date(now()).toISOString(),
    componentes: {
      gateway_mcp: { ferramentas: require('./mcp').TOOLS.length, versao: VERSION },
      registro_fornecedores: { total: providers.length, ativos: providers.filter((p) => p.ativo).length, disponiveis_para_gerar: providers.filter((p) => p.disponivel_para_gerar).length, isolamento: 'falhas, pausas e cotas são por integração; nenhuma pausa automática global', fornecedores: providers },
      fila_persistente: { trabalhos_por_grupo: pend.grupos, operacoes_por_estado: ops, operacao_mais_antiga_na_fila: iso(oldest) },
      recebimento_universal: xfer ? { modalidades: xfer.modalidades_operacionais, transferencias_interrompidas: xfer.transferencias_interrompidas.length, falhas_7_dias: xfer.falhas_7_dias_por_codigo } : 'requer usuário',
      armazenamento_temporario: base.armazenamento,
      validacao_qualidade: { nota_minima: prod.MIN_SCORE, vinculada_ao_hash: true, servico_de_visao_automatico: 'não configurado (o worker aguarda um avaliador; nunca inventa avaliação)' },
      worker: { neste_processo: !!worker.timer, id: worker.id, iniciado_em: worker.startedAt, ultimo_heartbeat_segundos: heartbeatAge, ultima_operacao: ws?.last_op || null, ultimo_erro: ws?.last_error || null, processadas: ws?.processed || 0, leases_vencidos: stuck },
      publicacao_transacional: { processamento_imagens: base.processamento_imagens, banco: base.banco },
      recuperacao: { trabalhos_retomaveis: base.trabalhos_interrompidos_retomaveis, reservas_vencidas_sem_tratar: base.reservas_vencidas_sem_tratar },
      monitoramento: { ultimo_erro: base.ultimo_erro, ultima_operacao: base.ultima_operacao },
      limites: { chatgpt: base.limite, infraestrutura: cfg(), observacao: 'cotas de geração são por fornecedor (registro_fornecedores)' },
    },
    estado_controlador: base.estado_controlador,
    alerta: base.alerta,
    proxima_acao_recomendada: next,
    limitacoes: capabilities().limitacoes,
  };
}

// ------------------------------------------------------------------ administração: fornecedores, configuração, modo manual
const PROV_FIELDS = { nome: 'name', tipo: 'kind', modo: 'mode', ativo: 'enabled', endpoint: 'endpoint', endpoint_consulta: 'poll_endpoint', credencial_env: 'credential_env', segredo_webhook_env: 'webhook_secret_env', largura: 'width', altura: 'height', parametros: 'params', limite_janela: 'window_limit', janela_horas: 'window_hours', timeout_segundos: 'timeout_s', max_tentativas: 'max_retries', custo_centavos: 'cost_cents', pago: 'paid', orcamento_diario_centavos: 'daily_budget_cents', orcamento_mensal_centavos: 'monthly_budget_cents', suporta_callback: 'supports_callback', suporta_consulta: 'supports_polling', permitir_rede_local: 'allow_private_network', formatos: 'formats' };
const provOut = (p) => ({ politica: P.policyOf(p), circuito: P.breaker(db.get(), p, { write: false }), id: p.id, nome: p.name, tipo: p.kind, modo: p.mode, ativo: !!p.enabled, endpoint: p.endpoint, endpoint_consulta: p.poll_endpoint, credencial_env: p.credential_env, credencial_configurada: p.credential_env ? !!process.env[p.credential_env] : null, segredo_webhook_env: p.webhook_secret_env, formatos: JSON.parse(p.formats || '[]'), largura: p.width, altura: p.height, parametros: JSON.parse(p.params || '{}'), limite_janela: p.window_limit, janela_horas: p.window_hours, timeout_segundos: p.timeout_s, max_tentativas: p.max_retries, custo_centavos: p.cost_cents, pago: !!p.paid, pago_autorizado_por: p.paid_authorized_by || null, orcamento_diario_centavos: p.daily_budget_cents, orcamento_mensal_centavos: p.monthly_budget_cents, suporta_callback: !!p.supports_callback, suporta_consulta: !!p.supports_polling, permitir_rede_local: !!p.allow_private_network, integracao_direta: p.mode === 'integrado' && INTEGRATED_KINDS.includes(p.kind), atualizado_em: iso(p.updated_at) });
function listProviders() { return { status: 'ok', tipos: KINDS, integracao_direta_disponivel: INTEGRATED_KINDS, itens: db.get().prepare('SELECT * FROM photo_providers ORDER BY id').all().map(provOut) }; }
function saveProvider(ctx, a = {}) {
  const actor = I.actorOf(ctx);
  const id = str(a.id, 'id', { max: 40 }).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) throw err(400, 'id_invalido', 'id: 2 a 40 caracteres (a-z, 0-9, -)');
  const d = db.get();
  return db.tx(() => {
    const cur = provider(d, id);
    const row = cur ? { ...cur } : { id, name: id, kind: 'mcp_externo', mode: 'externo', enabled: 0, endpoint: '', poll_endpoint: '', credential_env: '', webhook_secret_env: '', formats: '["image/png","image/jpeg","image/webp"]', width: 1536, height: 1024, params: '{}', window_limit: 0, window_hours: 6, timeout_s: 120, max_retries: 2, cost_cents: 0, paid: 0, paid_authorized_by: '', daily_budget_cents: 0, monthly_budget_cents: 0, supports_callback: 0, supports_polling: 0, allow_private_network: 0 };
    for (const [k, col] of Object.entries(PROV_FIELDS)) {
      if (a[k] === undefined) continue;
      let v = a[k];
      if (['enabled', 'paid', 'supports_callback', 'supports_polling', 'allow_private_network'].includes(col)) v = v === true || v === 1 || v === '1' ? 1 : 0;
      else if (['width', 'height', 'window_limit', 'window_hours', 'timeout_s', 'max_retries', 'cost_cents', 'daily_budget_cents', 'monthly_budget_cents'].includes(col)) { v = Number(v); if (!Number.isInteger(v) || v < 0 || v > 1e9) throw err(400, 'valor_invalido', `${k} deve ser inteiro ≥ 0`); }
      else if (col === 'params' || col === 'formats') { try { v = JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v); } catch { throw err(400, 'json_invalido', `${k} deve ser JSON`); } }
      else v = String(v).trim().slice(0, col.includes('endpoint') ? 500 : 120);
      row[col] = v;
    }
    Object.assign(row, P.parsePolicy(a));
    if (a.limite_janela !== undefined && a.cota_ativa === undefined && a.limite_geracoes === undefined) row.quota_enabled = row.window_limit > 0 ? 1 : 0; // compatibilidade 2.0
    if (!KINDS.includes(row.kind)) throw err(400, 'tipo_invalido', `tipo: ${KINDS.join(', ')}`);
    if (!['externo', 'integrado'].includes(row.mode)) throw err(400, 'modo_invalido', 'modo: externo ou integrado');
    if (row.mode === 'integrado' && !INTEGRATED_KINDS.includes(row.kind)) throw err(400, 'sem_integracao_direta', `Integração direta disponível só para: ${INTEGRATED_KINDS.join(', ')}. Para ${row.kind}, use o modo externo (o agente gera e entrega pelo MCP) ou um serviço compatível com http_generico.`);
    for (const col of ['credential_env', 'webhook_secret_env']) if (row[col] && !/^[A-Z][A-Z0-9_]{1,63}$/.test(row[col])) throw err(400, 'variavel_invalida', `${col}: nome de variável de ambiente (A-Z, 0-9, _). O valor da credencial nunca é gravado no banco.`);
    for (const col of ['endpoint', 'poll_endpoint']) {
      if (!row[col]) continue;
      let u; try { u = new URL(row[col].replace('{id}', 'x')); } catch { throw err(400, 'endpoint_invalido', `${col} inválido`); }
      if (u.username || u.password) throw err(400, 'endpoint_invalido', 'Credenciais na URL não são aceitas (use credencial_env)');
      if (u.protocol !== 'https:' && !(row.allow_private_network && u.protocol === 'http:')) throw err(400, 'endpoint_nao_https', `${col} precisa ser https (http só com permitir_rede_local, para geradores locais)`);
    }
    if (row.mode === 'integrado' && row.enabled && !row.endpoint) throw err(400, 'endpoint_obrigatorio', 'Modo integrado ativo exige endpoint');
    if (a.autorizar_pago === true) row.paid_authorized_by = `${actor} em ${new Date(now()).toISOString()}`;
    if (a.autorizar_pago === false || !row.paid) row.paid_authorized_by = row.paid ? '' : '';
    const cols = Object.keys(row).filter((k) => !['created_at', 'updated_at'].includes(k));
    if (cur) d.prepare(`UPDATE photo_providers SET ${cols.filter((k) => k !== 'id').map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...cols.filter((k) => k !== 'id').map((k) => row[k]), sql(), id);
    else d.prepare(`INSERT INTO photo_providers (${cols.join(', ')}, updated_at) VALUES (${cols.map(() => '?').join(', ')}, ?)`).run(...cols.map((k) => row[k]), sql());
    audit(d, { event: cur ? 'fornecedor.alterado' : 'fornecedor.criado', detail: `${id} (${row.kind}/${row.mode}, ativo=${row.enabled}, pago=${row.paid}${row.paid_authorized_by ? ', pago autorizado' : ''}; cota ${row.quota_enabled ? `${row.window_limit}/${row.window_hours} h${row.quota_group ? ` grupo ${row.quota_group}` : ''}` : 'desligada'}; proteção ${row.breaker_enabled === 0 ? 'desligada' : `${row.breaker_max_failures ?? 3} falhas → ${row.breaker_pause_minutes ?? 60} min`})`, actor });
    return { status: 'ok', fornecedor: provOut(provider(d, id)) };
  }, { immediate: true });
}
// ------------------------------------------------------------------ 2.1: políticas por fornecedor (admin)
const needProvider = (d, id) => { const p = provider(d, String(id || '').trim().toLowerCase()); if (!p) throw err(404, 'fornecedor_inexistente', `Fornecedor não cadastrado: ${id}. Veja listar_fornecedores_fotograficos.`); return p; };
/** Lista resumida: política, disponibilidade e contadores de cada integração (nunca valores de credenciais). */
function providersOverview() {
  const d = db.get();
  return { status: 'ok', observacao: 'Cada integração tem política, cota (opcional) e proteção contra falhas próprias. A falha ou pausa de uma não afeta as outras nem o recebimento de imagens.', itens: d.prepare('SELECT * FROM photo_providers ORDER BY id').all().map((p) => ({ ...P.statusOf(d, p), politica: P.policyOf(p), tipo: p.kind, modo: p.mode, credencial_configurada: p.credential_env ? !!process.env[p.credential_env] : null })) };
}
function providerPolicy(id) { const d = db.get(); const p = needProvider(d, id); return { status: 'ok', politica: P.policyOf(p), campos: Object.keys(P.POLICY_COLS), valores_aceitos: { modalidade: P.MODALITIES, recuperacao: P.RECOVERY, contabilizacao: P.COUNTING }, observacao: 'Limites 0/vazio = sem restrição artificial do Chef. A cota é uma política local; não representa nem contorna a cota oficial do fornecedor.' }; }
function providerStatus(id) { const d = db.get(); const p = needProvider(d, id); return { status: 'ok', ...P.statusOf(d, p), politica: P.policyOf(p), historico_erros: d.prepare("SELECT created_at quando, event evento, detail detalhe FROM photo_audit_logs WHERE detail LIKE ? AND (event LIKE 'fornecedor.%' OR event LIKE '%falha%') ORDER BY id DESC LIMIT 20").all(`${p.id}:%`).map((x) => ({ ...x, quando: iso(x.quando) })) }; }
/** Altera SÓ a política (cota, pausas, recuperação, contabilização...). Campos técnicos continuam em saveProvider. */
function configurePolicy(ctx, a = {}) {
  const actor = I.actorOf(ctx);
  const d = db.get();
  return db.tx(() => {
    const p = needProvider(d, a.id || a.fornecedor);
    const cols = P.parsePolicy(a);
    if (a.ativo !== undefined) cols.enabled = a.ativo === true || a.ativo === 1 || a.ativo === '1' ? 1 : 0;
    if (!Object.keys(cols).length) throw err(400, 'nada_a_alterar', `Informe ao menos um campo: ${Object.keys(P.POLICY_COLS).join(', ')}, ativo`);
    if (cols.breaker_enabled === 0) Object.assign(cols, { breaker_state: 'closed', breaker_until: null, breaker_probe_attempt: '' });
    const before = P.policyOf(p);
    d.prepare(`UPDATE photo_providers SET ${Object.keys(cols).map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...Object.values(cols), sql(), p.id);
    const after = P.policyOf(provider(d, p.id));
    const diff = Object.fromEntries(Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k])).map((k) => [k, { de: before[k], para: after[k] }]));
    audit(d, { event: 'fornecedor.politica', detail: `${p.id}: ${JSON.stringify(diff)}`.slice(0, 480), actor });
    return { status: 'ok', fornecedor: p.id, alteracoes: diff, politica: after };
  }, { immediate: true });
}
function pauseProvider(ctx, a = {}) {
  const d = db.get();
  const id = str(a.id || a.fornecedor, 'fornecedor', { max: 40 });
  const m = a.minutos == null ? null : Number(a.minutos);
  if (m != null && (!Number.isInteger(m) || m < 1 || m > 10080)) throw err(400, 'valor_invalido', 'minutos: 1 a 10080 (ou omita para pausar até retomar)');
  return db.tx(() => ({ status: 'ok', ...P.pause(d, id, { minutos: m, motivo: str(a.motivo, 'motivo', { required: false, max: 200 }), actor: I.actorOf(ctx) }) }), { immediate: true });
}
function resumeProvider(ctx, a = {}) {
  const d = db.get();
  const id = str(a.id || a.fornecedor, 'fornecedor', { max: 40 });
  return db.tx(() => ({ status: 'ok', ...P.resume(d, id, { actor: I.actorOf(ctx) }) }), { immediate: true });
}

function getSettings() { return { status: 'ok', configuracao: cfg(), padroes: pcfg.DEFAULTS, limites_aceitos: pcfg.BOUNDS }; }
function saveSettings(ctx, patch) {
  const changed = pcfg.set(patch, I.actorOf(ctx));
  db.tx(() => audit(db.get(), { event: 'configuracao.alterada', detail: JSON.stringify(changed).slice(0, 480), actor: I.actorOf(ctx) }));
  return { status: 'ok', alteradas: changed, configuracao: cfg() };
}
/** Modo manual: o administrador anexa uma foto a uma receita (cria/usa um trabalho; a autorização "manual" não conta no limite de geração). */
/**
 * Imagem que JÁ existe (anexada pelo administrador ou entregue por qualquer cliente autenticado com o código da receita).
 * Não é geração: nenhuma autorização, nenhuma cota, funciona com fornecedores pausados. Passa pelas mesmas validações
 * (arquivo, SHA-256, duplicidade, avaliação ≥ 95 vinculada ao hash) e nunca substitui capa existente.
 */
async function attachExisting(ctx, a = {}, { origin = 'manual' } = {}) {
  const actor = I.actorOf(ctx);
  const uid = I.userIdOf(ctx);
  if (!uid) throw err(401, 'nao_autenticado', 'Operação de produção fotográfica exige usuário autenticado.');
  if (!(a.fonte || a.arquivo || a.arquivo_id)) throw err(400, 'arquivo_necessario', 'Informe a imagem: fonte (url/base64), arquivo_id (img_…) ou arquivo.');
  const d = db.get();
  const code = str(a.codigo_receita, 'codigo_receita', { max: 16 }).toUpperCase().replace(/^#/, '');
  const key = a.idempotency_key ? I.needKey(a.idempotency_key) : null;
  const prep = db.tx(() => {
    const r = d.prepare('SELECT id, code, title, cover, status FROM recipes WHERE code = ?').get(code);
    if (!r) throw err(404, 'receita_inexistente', 'Receita não encontrada');
    if (r.cover) throw err(409, 'capa_existente', 'A receita já tem capa; capas existentes não são substituídas');
    let job = d.prepare("SELECT * FROM photo_jobs WHERE recipe_id = ? AND state NOT IN ('completed', 'failed', 'skipped') LIMIT 1").get(r.id);
    if (job?.state === 'blocked') throw err(409, 'trabalho_bloqueado', 'A receita está bloqueada no painel; desbloqueie antes de enviar uma imagem');
    if (job && job.state === 'reserved') I.access(d, ctx, job, null, a); // reserva de outro usuário não pode ser tomada
    else if (job && I.ACTIVE.includes(job.state)) throw err(409, 'trabalho_ativo', `A receita tem um trabalho ativo (${job.state}, trabalho ${job.id}); entregue a imagem nele (entregar_fotografia com trabalho_id) ou aguarde`);
    if (job && job.state === 'manual_review') { move(d, job, 'pending', { actor, detail: `imagem existente enviada (${origin}) para resolver a revisão manual` }); job = getJob(d, job.id); }
    if (!job) {
      const id = newId('pj');
      d.prepare("INSERT INTO photo_jobs (id, recipe_id, recipe_code, recipe_title, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)").run(id, r.id, r.code, r.title, sql(), sql());
      audit(d, { job: id, event: 'fila.criado', to: 'pending', detail: `#${r.code} imagem existente (${origin})`, actor });
      job = getJob(d, id);
    }
    const token = crypto.randomBytes(32).toString('base64url'); // interno (coluna única); nunca sai do servidor
    const aid = newId('pa');
    const set = { reservation_token_hash: sha(token), reserved_until: sql(cfg().autorizacao_minutos * 60e3), content_hash: I.contentHash(r.id), next_attempt_id: aid, provider_id: 'manual', worker_id: actor, owner_user_id: uid };
    if (job.state === 'reserved') d.prepare(`UPDATE photo_jobs SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...Object.values(set), sql(), job.id);
    else move(d, job, 'reserved', { actor, detail: origin === 'manual' ? 'modo manual (administrador)' : 'imagem já existente (sem geração)', set });
    d.prepare("INSERT INTO photo_generation_attempts (id, job_id, recipe_code, auth_token_hash, authorized_at, state, origin, publish_key, provider_id, owner_user_id, counts_quota, outcome, updated_at) VALUES (?, ?, ?, ?, ?, 'authorized', ?, ?, 'manual', ?, 0, 'existente', ?)").run(aid, job.id, r.code, sha(token), sql(), origin, `pub_${aid}`, uid, sql());
    move(d, getJob(d, job.id), 'generation_authorized', { actor, attempt: aid, detail: `${origin === 'manual' ? 'foto anexada pelo administrador' : 'imagem já existente enviada'} (não é geração; não conta em cota)` });
    audit(d, { job: job.id, attempt: aid, event: 'imagem_existente', detail: `origem ${origin}; cliente ${P.clientIdentity(ctx).slice(0, 200) || 'sem identificação'}`, actor });
    return { job: getJob(d, job.id), aid };
  }, { immediate: true });
  try {
    return await deliver(ctx, { ...a, codigo_receita: undefined, trabalho_id: prep.job.id, tentativa_id: prep.aid, idempotency_key: key || `existente-${prep.aid}` });
  } catch (e) {
    // Arquivo recusado (inválido, corrompido, grande demais…): não deixa um trabalho "autorizado" pendurado na receita
    db.tx(() => {
      const at = getAttempt(d, prep.aid);
      if (!at || at.state !== 'authorized' || at.file_sha256) return;
      setAttempt(d, at.id, { state: 'failed', error_code: String(e.code || 'imagem_recusada').slice(0, 60), outcome: 'existente_recusada' });
      const j = getJob(d, prep.job.id);
      if (j?.state === 'generation_authorized') move(d, j, 'retry_wait', { actor, attempt: at.id, detail: `imagem existente recusada: ${e.code || e.message}`.slice(0, 200), set: { next_attempt_at: sql(), last_error: 'imagem_existente_recusada', next_attempt_id: '' } });
    }, { immediate: true });
    throw e;
  }
}
const manualAttach = (ctx, a = {}) => attachExisting(ctx, a, { origin: 'manual' });

/** receber_imagem_universal com vínculo opcional a um trabalho (persistir primeiro; vincular sem consumir autorização). */
async function receiveAndLink(ctx, a = {}) {
  const r = await require('./imgxfer').receive(ctx, a);
  if (!a.trabalho_id) return r;
  if (ctx?.user?.role !== 'admin') throw err(403, 'somente_admin', 'Vincular a um trabalho fotográfico exige administrador');
  const d = db.get();
  const { job, at } = db.tx(() => locate(d, a, ctx), { immediate: true });
  const linked = await attachFile(ctx, { arquivo_id: r.arquivo_id, cliente: a.cliente }, { job, at, actor: I.actorOf(ctx) });
  return { ...r, vinculado: { trabalho_id: job.id, tentativa_id: at.id, estado: universalState(d, getJob(d, job.id)), sha256: linked.sha256 }, proximo_passo: 'registrar_avaliacao_imagem com arquivo_sha256 = sha256' };
}
function operations({ limite = 50 } = {}) {
  return db.get().prepare('SELECT o.id, o.kind, o.job_id, o.attempt_id, o.provider_id, o.state, o.runs, o.polls, o.next_run_at, o.lease_until, o.error_code, o.error_message, o.created_at, o.finished_at, j.recipe_code, j.recipe_title FROM photo_operations o LEFT JOIN photo_jobs j ON j.id = o.job_id ORDER BY o.created_at DESC LIMIT ?').all(Math.min(500, Math.max(1, limite)));
}

function startup() {
  try {
    // Reinício: este processo acabou de nascer, então nenhuma operação "running" é dele. As de um processo anterior
    // (que morreu com kill -9, queda de energia, atualização do contêiner) voltam para a fila agora, sem esperar o lease vencer.
    const d = db.get();
    const t = sql();
    const orphans = d.prepare("UPDATE photo_operations SET state = 'queued', lease_owner = '', lease_until = NULL, next_run_at = ?, updated_at = ? WHERE state = 'running' AND lease_owner != ?").run(t, t, worker.id).changes;
    if (orphans) audit(d, { event: 'worker.retomada', detail: `${orphans} operação(ões) interrompida(s) pelo reinício voltaram para a fila`, actor: 'reinicialização' });
  } catch (e) { console.error('[fotos v2] operações órfãs ao iniciar:', e.message); }
  try {
    const r = reconcile(null);
    if (r.operacoes_lease_vencido || r.reservas_expiradas) console.log(`📸 Motor fotográfico: ${r.operacoes_lease_vencido} operação(ões) retomada(s), ${r.reservas_expiradas} reserva(s) tratada(s).`);
  } catch (e) { console.error('[fotos v2] reconciliação ao iniciar:', e.message); }
  if (process.env.PHOTO_WORKER !== 'off') start();
  return worker;
}

module.exports = {
  VERSION, STATES, capabilities, nextTask, authorize: authorizeOrThrow, deliver, reviewImage, requestPublish, consult, listPending, reconcile, diagnose,
  listProviders, saveProvider, getSettings, saveSettings, manualAttach, attachExisting, attachFile, providersOverview, providerPolicy, providerStatus, configurePolicy, pauseProvider, resumeProvider, locate, universalState, buildPrompt, receiveAndLink, operations,
  start, stop, tick, drain, kick, startup, worker, _test, setOp, getOp, INTEGRATED_KINDS, KINDS,
};
