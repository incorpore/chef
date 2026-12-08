'use strict';
/**
 * MCP: motor universal de produção fotográfica 2.0 (Universal MCP Gateway).
 * Só JSON Schema padrão; openai/fileParams é um extra opcional (parâmetro "arquivo" de entregar_fotografia).
 * Todas as ferramentas chamam a API REST (/api/v1/producao-fotos/*), onde ficam estado, limites, segurança e idempotência.
 *
 * Fluxo universal (qualquer agente com ferramentas MCP):
 *   obter_proxima_tarefa_fotografica → autorizar_geracao_fotografica → gere UMA imagem → entregar_fotografia
 *   (o servidor publica sozinho; consultar_trabalho_fotografico mostra o resultado quando quiser)
 */
const { OPENAI_FILE } = require('./mcp-files');
const { FONTE } = require('./mcp-transfer');

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const NOTAS = { type: 'object', properties: { fidelidade: int('0–30'), realismo: int('0–25'), texturas: int('0–15'), aparencia_apetitosa: int('0–10'), iluminacao: int('0–10'), composicao: int('0–5'), ausencia_artefatos: int('0–5') }, required: ['fidelidade', 'realismo', 'texturas', 'aparencia_apetitosa', 'iluminacao', 'composicao', 'ausencia_artefatos'], additionalProperties: false };
const HARD = { type: 'object', description: 'Marque true no que você viu na imagem', properties: { prato_incorreto: bool(''), colagem: bool(''), montagem: bool(''), ingredientes_incompativeis: bool(''), imagem_repetida: bool(''), texto_indesejado: bool(''), artefatos_evidentes: bool('') }, additionalProperties: false };
const REVIEW = { notas: NOTAS, nota_total: int('Soma das notas (0–100)'), fidelidade_confirmada: bool('A imagem mostra exatamente o prato da receita, com ingredientes compatíveis'), rejeicoes_obrigatorias: HARD, justificativa: str('O que foi visto na imagem (mín. 20 caracteres)') };
const REVIEW_REQ = ['notas', 'nota_total', 'fidelidade_confirmada', 'justificativa'];
const CRED = { trabalho_id: str('ID do trabalho (pj_…)'), tentativa_id: str('ID da tentativa (pa_…)'), credencial: str('Credencial recebida em obter_proxima_tarefa_fotografica (ou token_autorizacao/credencial_retomada das ferramentas antigas)') };
const CLIENTE = { cliente: { type: 'object', description: 'Opcional: quem está enviando (registrado como DECLARADO)', properties: { cliente: str('ex.: claude-code, codex, gemini, n8n'), fornecedor: str('ex.: anthropic, openai, google, local'), modelo: str('opcional'), versao: str('opcional') }, additionalProperties: false } };
const KEY = { idempotency_key: str('Chave única desta operação (8–200 caracteres). Repetir com a mesma chave não duplica nada.') };
const safe = (fn) => async (a, call, ctx) => {
  try { return await fn(a, call, ctx); } catch (e) {
    const { error, ...rest } = e.data || {};
    return { status: 'negado', erro: error || e.message, codigo_http: e.status || 500, ...rest };
  }
};
const q = (a, keys) => new URLSearchParams(Object.fromEntries(keys.filter((k) => a[k] !== undefined && a[k] !== null && a[k] !== '').map((k) => [k, String(a[k])]))).toString();

const TOOLS = [
  ['descobrir_capacidades_fotograficas', 'public', 'Capacidades da produção fotográfica',
    'Comece por aqui. Modos de produção (externo, integrado, manual), fluxo recomendado, modalidades de envio de imagem (url, base64, fragmentos MCP, upload HTTP, arquivo_id, arquivo nativo do ChatGPT), formatos, limites, versões, padrão de qualidade, estados, fornecedores ativos e exemplos.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', '/producao-fotos/capacidades')), { structured: true }],

  ['obter_proxima_tarefa_fotografica', 'admin', 'Obter próxima tarefa fotográfica',
    'Reserva UMA receita sem foto (a mais popular, sem duplicadas) e devolve tudo para gerar a foto: trabalho_id, tentativa_id, código, título, ingredientes, preparo, descrição fotográfica, prompt_geracao (explícito, pronto para qualquer gerador), prompt_negativo, hash do conteúdo, credencial, prazo, modalidades de envio e chave de idempotência. RESERVAR NÃO CONSOME o limite: antes de gerar, chame autorizar_geracao_fotografica. A reserva não depende desta sessão (pode continuar em outra conversa).',
    { type: 'object', properties: { ...KEY }, required: ['idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => ({ status: 'ok', ...(await call('POST', '/producao-fotos/tarefa', a)) })), { structured: true }],

  ['autorizar_geracao_fotografica', 'admin', 'Autorizar geração fotográfica',
    'Autoriza atomicamente UMA geração para a tarefa reservada (conta 1 no limite: 5 autorizações em qualquer janela móvel de 6 h, além de limites por fornecedor/conta/orçamento, se configurados). Repetir para a mesma tentativa NÃO autoriza de novo nem conta outra vez. Nega com o motivo e a próxima disponibilidade se o limite estiver esgotado.',
    { type: 'object', properties: { ...CRED, fornecedor: str('Opcional: fornecedor que vai gerar (padrão mcp_externo = você mesmo)') }, required: ['trabalho_id', 'tentativa_id', 'credencial'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/producao-fotos/autorizar', a)), { structured: true }],

  ['entregar_fotografia', 'admin', 'Entregar fotografia (receber, avaliar e enfileirar publicação)',
    'Ferramenta preferencial depois de gerar a imagem. Em UMA chamada: recebe o arquivo por qualquer modalidade (fonte url/base64, arquivo_id "img_…" de receber_imagem_universal/finalizar_transferencia_imagem, ou "arquivo" nativo do ChatGPT), guarda os bytes com SHA-256, registra a sua avaliação vinculada a esse arquivo e enfileira a publicação. Devolve NA HORA um operacao_id: o servidor publica sozinho (marca-d\'água, WebP 1536×1024, capa só se vazia), mesmo que você desconecte. Sem avaliação, a imagem fica guardada aguardando avaliação. Reenviar o mesmo arquivo não consome autorização. Se a execução anterior parou depois de gerar, entregue a MESMA imagem (não gere outra).',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: {
      ...CRED,
      fonte: FONTE,
      arquivo_id: str('Arquivo interno img_… (de receber_imagem_universal ou finalizar_transferencia_imagem)'),
      arquivo: { $ref: '#/$defs/OpenAIFile', description: 'Só no ChatGPT (openai/fileParams). Em outros clientes use fonte ou arquivo_id.' },
      avaliacao: { type: 'object', description: 'Sua avaliação visual DESTA imagem (aprovação exige nota ≥ 95, fidelidade confirmada e nenhuma rejeição obrigatória)', properties: { ...REVIEW, resultado: str('Opcional: aprovada ou rejeitada (o servidor confere com as notas)', { enum: ['aprovada', 'rejeitada'] }) }, required: REVIEW_REQ, additionalProperties: false },
      publicar: bool('true (padrão): enfileira a publicação se aprovada'),
      aguardar_s: int('Opcional: esperar até N segundos (máx. 25) pelo resultado da publicação', { minimum: 0, maximum: 25 }),
      ...CLIENTE,
    }, required: ['trabalho_id', 'tentativa_id', 'credencial'], additionalProperties: false },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    safe(async (a, call) => call('POST', '/producao-fotos/entregar', a)), { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],

  ['registrar_avaliacao_imagem', 'admin', 'Registrar avaliação da imagem',
    'Avaliação visual vinculada ao arquivo EXATO recebido (informe o sha256_arquivo devolvido no recebimento). Pode ser feita por outro agente ou pessoa autorizada, depois. Notas: fidelidade 0–30, realismo 0–25, texturas 0–15, aparencia_apetitosa 0–10, iluminacao 0–10, composicao 0–5, ausencia_artefatos 0–5. Aprovação exige ≥ 95, fidelidade confirmada e nenhuma rejeição obrigatória. Seja honesto: é um julgamento qualitativo; o servidor recusa aprovações incoerentes.',
    { type: 'object', properties: { tentativa_id: str('ID da tentativa'), sha256_arquivo: str('SHA-256 do arquivo avaliado (64 hex)'), ...REVIEW, resultado: str('Opcional: aprovada ou rejeitada', { enum: ['aprovada', 'rejeitada'] }), solicitar_publicacao: bool('true: se aprovada, já enfileira a publicação') }, required: ['tentativa_id', 'sha256_arquivo', ...REVIEW_REQ], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/producao-fotos/avaliar-imagem', a)), { structured: true }],

  ['solicitar_publicacao_imagem', 'admin', 'Solicitar publicação da imagem',
    'Autoriza o worker do servidor a publicar a imagem aprovada desta tentativa e devolve na hora um operacao_id persistente. Não é preciso ficar conectado. Repetir devolve a mesma operação.',
    { type: 'object', properties: { tentativa_id: str('ID da tentativa aprovada') }, required: ['tentativa_id'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/producao-fotos/publicacao', a)), { structured: true }],

  ['consultar_trabalho_fotografico', 'admin', 'Consultar trabalho fotográfico',
    'Estado universal, progresso, arquivo recebido (SHA-256, modalidade), avaliação, operações da fila, erros, próxima ação, resultado da publicação e histórico. Informe UM: operacao_id, trabalho_id, tentativa_id ou codigo_receita. Respeite consultar_novamente_em_s (consultas repetidas sem progresso recebem aviso).',
    { type: 'object', properties: { operacao_id: str('op_…'), trabalho_id: str('pj_…'), tentativa_id: str('pa_…'), codigo_receita: str('ex.: BVTT55') }, additionalProperties: false },
    READ, safe(async (a, call) => call('GET', `/producao-fotos/consulta?${q(a, ['operacao_id', 'trabalho_id', 'tentativa_id', 'codigo_receita'])}`)), { structured: true }],

  ['listar_trabalhos_pendentes', 'admin', 'Listar trabalhos pendentes',
    'Trabalhos agrupados pelo que falta: aguardando_autorizacao, aguardando_arquivo, aguardando_avaliacao, aguardando_publicacao, processando, revisao, nova_tentativa (e o tamanho da fila).',
    { type: 'object', properties: { categoria: str('Opcional: só uma categoria', { enum: ['aguardando_autorizacao', 'aguardando_arquivo', 'aguardando_avaliacao', 'aguardando_publicacao', 'processando', 'revisao', 'nova_tentativa'] }), limite: int('Máximo por categoria (padrão 50)', { minimum: 1, maximum: 200 }) }, additionalProperties: false },
    READ, safe(async (a, call) => call('GET', `/producao-fotos/pendencias?${q(a, ['categoria', 'limite'])}`)), { structured: true }],

  ['reconciliar_trabalhos_fotograficos', 'admin', 'Reconciliar trabalhos fotográficos',
    'Recupera trabalhos interrompidos e reconcilia operações parcialmente concluídas: reservas vencidas, publicações interrompidas (concluídas a partir do arquivo guardado, nunca duplicadas), leases vencidos da fila, arquivos perdidos e temporários expirados. Não autoriza gerações nem devolve saldo.',
    { type: 'object', properties: {}, additionalProperties: false }, WRITE,
    safe(async (a, call) => call('POST', '/producao-fotos/reconciliar', {})), { structured: true }],

  ['diagnosticar_producao_universal', 'admin', 'Diagnóstico da produção universal',
    'Diagnóstico por componente (gateway MCP, fornecedores, fila persistente, ingestão, armazenamento, validação, worker, publicação, recuperação, monitoramento), limites, trabalhos por estado universal, operações com falha ou presas e a próxima ação recomendada. Não mostra credenciais.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', '/producao-fotos/diagnostico-universal')), { structured: true }],
];

module.exports = { TOOLS };
