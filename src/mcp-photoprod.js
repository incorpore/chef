'use strict';
/**
 * MCP: controlador de produção fotográfica. Todas as ferramentas chamam a API REST (/api/v1/producao-fotos/*),
 * onde o servidor valida estado, token, limite e idempotência. O agente não precisa (e não deve) guardar estado:
 * em caso de dúvida, chame obter_status_producao_fotografica.
 *
 * Fluxo de UMA execução:
 *  1. solicitar_proxima_fotografia (idempotency_key)  → 1 receita + token de uso único
 *  2. gere UMA imagem no gerador nativo do ChatGPT seguindo restricoes + instrucoes_fotograficas
 *  3. registrar_resultado_geracao (resultado "gerada" + arquivo_id; ou falha/recusada/desconhecido)
 *  4. olhe a imagem e registre registrar_avaliacao_fotografica (notas; aprovação só com ≥ 95, fidelidade e nenhuma rejeição obrigatória)
 *  5. se aprovada: publicar_fotografia_validada com o MESMO arquivo, codigo_receita, hash_conteudo e chave_idempotencia
 */
const { OPENAI_FILE } = require('./mcp-files');

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const IDS = { trabalho_id: str('ID do trabalho (de solicitar_proxima_fotografia)'), tentativa_id: str('ID da tentativa'), token_autorizacao: str('Token de autorização (uso único)') };
const KEY = { idempotency_key: str('Chave única desta chamada (8–200 caracteres); repetir a mesma chamada com a mesma chave não refaz nada') };

/** Erros do servidor viram resultado estruturado (motivo + código + dados úteis como a próxima autorização). */
const safe = (fn) => async (a, call, ctx) => {
  try { return await fn(a, call, ctx); } catch (e) {
    const { error, ...rest } = e.data || {};
    return { status: 'negado', erro: error || e.message, codigo_http: e.status || 500, ...rest };
  }
};

const TOOLS = [
  ['obter_status_producao_fotografica', 'admin', 'Status da produção de fotos',
    'Situação atual (fonte de verdade é o servidor): receitas com e sem foto, trabalho ativo, autorizações usadas nas últimas 6 h, saldo, próxima autorização disponível, estado do controlador, bloqueios e últimos resultados. Use antes de começar e sempre que tiver dúvida.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', '/producao-fotos/status')), { structured: true }],

  ['solicitar_proxima_fotografia', 'admin', 'Solicitar próxima fotografia',
    'Seleciona, reserva e AUTORIZA uma única receita (a mais popular sem foto, sem duplicadas). Devolve só os dados dessa receita, o token de uso único, restrições e instruções fotográficas. Gere UMA imagem e registre o resultado. Limite: 5 autorizações a cada 6 h (toda autorização conta). Nega se houver execução ativa, pausa ou limite atingido (informando quando haverá a próxima).',
    { type: 'object', properties: { ...KEY, origem: str('auto (padrão) ou manual (teste feito pela pessoa; também conta no limite)', { enum: ['auto', 'manual'] }) }, required: ['idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => ({ status: 'ok', ...(await call('POST', '/producao-fotos/solicitar', a)) })), { structured: true }],

  ['registrar_resultado_geracao', 'admin', 'Registrar resultado da geração',
    'Informa o que aconteceu com a geração autorizada: "gerada" (com arquivo_id = file_id da imagem), "falha" (com codigo_erro), "recusada_pelo_gerador", "desconhecido" ou "gerando" (sinal de vida que estende a reserva). Uma geração por autorização: depois de falha/recusa/desconhecido, peça nova autorização.',
    { type: 'object', properties: { ...IDS, resultado: str('Resultado', { enum: ['gerada', 'falha', 'recusada_pelo_gerador', 'desconhecido', 'gerando'] }), arquivo_id: str('file_id da imagem gerada (obrigatório se "gerada")'), codigo_erro: str('Código do erro, se houver'), justificativa: str('Explicação curta'), ...KEY }, required: ['trabalho_id', 'tentativa_id', 'token_autorizacao', 'resultado', 'idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/producao-fotos/resultado', a)), { structured: true }],

  ['registrar_avaliacao_fotografica', 'admin', 'Registrar avaliação da fotografia',
    'Registra a sua avaliação visual da imagem gerada. Notas: fidelidade 0–30, realismo 0–25, texturas 0–15, aparencia_apetitosa 0–10, iluminacao 0–10, composicao 0–5, ausencia_artefatos 0–5 (nota_total = soma). Aprovar só com nota ≥ 95, fidelidade_confirmada: true e nenhuma rejeição obrigatória (prato incorreto, colagem, montagem, ingredientes incompatíveis, imagem repetida, texto indesejado, artefatos evidentes). Seja honesto: é um julgamento qualitativo. O servidor recusa aprovações incoerentes. Duas reprovações seguidas mandam a receita para revisão manual.',
    { type: 'object', properties: {
      ...IDS,
      notas: { type: 'object', properties: { fidelidade: int('0–30'), realismo: int('0–25'), texturas: int('0–15'), aparencia_apetitosa: int('0–10'), iluminacao: int('0–10'), composicao: int('0–5'), ausencia_artefatos: int('0–5') }, required: ['fidelidade', 'realismo', 'texturas', 'aparencia_apetitosa', 'iluminacao', 'composicao', 'ausencia_artefatos'], additionalProperties: false },
      nota_total: int('Soma das notas (0–100)'),
      fidelidade_confirmada: bool('A imagem mostra exatamente o prato da receita, com ingredientes compatíveis'),
      rejeicoes_obrigatorias: { type: 'object', description: 'Marque true no que você viu na imagem', properties: { prato_incorreto: bool(''), colagem: bool(''), montagem: bool(''), ingredientes_incompativeis: bool(''), imagem_repetida: bool(''), texto_indesejado: bool(''), artefatos_evidentes: bool('') }, additionalProperties: false },
      resultado: str('aprovada ou rejeitada', { enum: ['aprovada', 'rejeitada'] }),
      justificativa: str('O que foi visto na imagem (mín. 20 caracteres)'),
      ...KEY,
    }, required: ['trabalho_id', 'tentativa_id', 'token_autorizacao', 'notas', 'nota_total', 'fidelidade_confirmada', 'resultado', 'justificativa', 'idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/producao-fotos/avaliacao', a)), { structured: true }],

  ['publicar_fotografia_validada', 'admin', 'Publicar fotografia validada',
    'Publica como capa a imagem APROVADA (envie o mesmo arquivo gerado e avaliado, pelo mecanismo nativo de arquivos). Exige token, avaliação aprovada, codigo_receita e hash_conteudo corretos e a chave_idempotencia emitida. O servidor valida o arquivo, recorta para 3:2 (1536 × 1024), aplica a marca-d\'água oficial, converte para WebP, publica de forma atômica e confirma. Nunca substitui uma capa existente; repetir não publica de novo.',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: { ...IDS, codigo_receita: str('Código da receita (ex.: KYM9J5)'), hash_conteudo: str('hash_conteudo recebido na solicitação'), idempotency_key: str('A chave_idempotencia recebida na solicitação'), arquivo: { $ref: '#/$defs/OpenAIFile' } }, required: ['trabalho_id', 'tentativa_id', 'token_autorizacao', 'codigo_receita', 'hash_conteudo', 'idempotency_key', 'arquivo'], additionalProperties: false },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    safe(async (a, call) => call('POST', '/producao-fotos/publicar', a)), { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],

  ['recuperar_trabalhos_interrompidos', 'admin', 'Recuperar trabalhos interrompidos',
    'Trata reservas expiradas e trabalhos interrompidos: reconcilia publicações (nunca repete uma concluída), conclui publicações interrompidas a partir do arquivo já aprovado, pula receitas excluídas ou que ganharam capa, e devolve as demais para a fila. Não devolve saldo de gerações.',
    { type: 'object', properties: {}, additionalProperties: false }, WRITE,
    safe(async (a, call) => call('POST', '/producao-fotos/recuperar', {})), { structured: true }],

  ['pausar_producao_fotografica', 'admin', 'Pausar produção de fotos', 'Pausa imediata: nenhuma nova autorização nem publicação até retomar.',
    { type: 'object', properties: { motivo: str('Motivo (opcional)') }, additionalProperties: false }, WRITE,
    safe(async (a, call) => call('POST', '/producao-fotos/pausar', a)), { structured: true }],

  ['retomar_producao_fotografica', 'admin', 'Retomar produção de fotos', 'Retoma a produção do ponto em que estava (a fila e o histórico são preservados).',
    { type: 'object', properties: {}, additionalProperties: false }, WRITE,
    safe(async (a, call) => call('POST', '/producao-fotos/retomar', {})), { structured: true }],

  ['obter_relatorio_producao_fotografica', 'admin', 'Relatório da produção de fotos', 'Indicadores de progresso, produtividade por dia, qualidade (notas, aprovadas/reprovadas), falhas por código, tentativas e limites.',
    { type: 'object', properties: { dias: int('Período em dias (padrão 14)', { minimum: 1, maximum: 365 }) }, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', `/producao-fotos/relatorio?dias=${Number(a.dias) || 14}`)), { structured: true }],
];

module.exports = { TOOLS };
