'use strict';
/**
 * MCP: controlador de produção fotográfica. Todas as ferramentas chamam a API REST (/api/v1/producao-fotos/*),
 * onde o servidor valida identidade (dono do trabalho), estado, limite e idempotência — nenhum segredo trafega pelo modelo. O agente não precisa (e não deve) guardar estado:
 * em caso de dúvida, chame obter_status_producao_fotografica.
 *
 * Fluxo recomendado de UMA execução:
 *  1. solicitar_proxima_fotografia (idempotency_key)  → 1 receita + ids do trabalho (sem credencial)
 *  2. gere UMA imagem no gerador nativo do ChatGPT seguindo restricoes + instrucoes_fotograficas
 *  3. concluir_fotografia com a imagem (arquivo) + avaliação → registra, avalia, processa e publica
 *  Se a execução parar depois da geração: na próxima mensagem, obter_trabalho_fotografico_pendente → concluir_fotografia
 *  com a MESMA imagem (sem gerar outra). O fluxo em etapas (registrar_resultado_geracao → registrar_avaliacao_fotografica →
 *  publicar_fotografia_validada) continua funcionando.
 */
const { OPENAI_FILE } = require('./mcp-files');

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const IDS = { trabalho_id: str('ID do trabalho (de solicitar_proxima_fotografia)'), tentativa_id: str('ID da tentativa'), token_autorizacao: str('Opcional, obsoleto: não é mais necessário (clientes antigos). O servidor autoriza pela sua identidade autenticada.') };
const NOTAS = { type: 'object', properties: { fidelidade: int('0–30'), realismo: int('0–25'), texturas: int('0–15'), aparencia_apetitosa: int('0–10'), iluminacao: int('0–10'), composicao: int('0–5'), ausencia_artefatos: int('0–5') }, required: ['fidelidade', 'realismo', 'texturas', 'aparencia_apetitosa', 'iluminacao', 'composicao', 'ausencia_artefatos'], additionalProperties: false };
const HARD = { type: 'object', description: 'Marque true no que você viu na imagem', properties: { prato_incorreto: bool(''), colagem: bool(''), montagem: bool(''), ingredientes_incompativeis: bool(''), imagem_repetida: bool(''), texto_indesejado: bool(''), artefatos_evidentes: bool('') }, additionalProperties: false };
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
    'Seleciona, reserva e AUTORIZA uma única receita (a mais popular sem foto, sem duplicadas). Devolve só os dados dessa receita, os ids do trabalho, restrições e instruções fotográficas. Gere UMA imagem e registre o resultado. Segue a política do fornecedor chatgpt (cota local padrão 5 em 6 h; toda autorização conta, exceto não início comprovado). Nega se houver execução ativa, pausa ou cota atingida (informando quando haverá a próxima); isso não afeta outros fornecedores nem o envio de imagens já geradas.',
    { type: 'object', properties: { ...KEY, fornecedor: str('Opcional: integração (padrão chatgpt; tarefas agendadas: chatgpt-agendado)'), origem: str('auto (padrão) ou manual (teste feito pela pessoa; também conta no limite)', { enum: ['auto', 'manual'] }) }, required: ['idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => ({ status: 'ok', ...(await call('POST', '/producao-fotos/solicitar', a)) })), { structured: true }],

  ['registrar_resultado_geracao', 'admin', 'Registrar resultado da geração',
    'Informa o que aconteceu com a geração autorizada (não transfere a imagem): "solicitacao_enviada", "iniciada", "gerando" (sinais de vida que estendem a reserva), "gerada" (com arquivo_id = file_id da imagem, como TEXTO), "nao_iniciada" (a ferramenta de imagem não começou), "falha" (com codigo_erro), "recusada_pelo_gerador" ou "desconhecido". Falhas contam só para o fornecedor desta tentativa. Não início declarado só devolve a cota se a política do fornecedor aceitar declaração; desconhecido nunca devolve. Uma geração por autorização: depois de falha/recusa/desconhecido, peça nova autorização. Se a reserva já expirou mas a imagem foi gerada, use obter_trabalho_fotografico_pendente + concluir_fotografia.',
    { type: 'object', properties: { ...IDS, resultado: str('Resultado', { enum: ['gerada', 'falha', 'nao_iniciada', 'recusada_pelo_gerador', 'desconhecido', 'gerando', 'solicitacao_enviada', 'iniciada'] }), arquivo_id: str('file_id da imagem gerada, como texto (ex.: "file_000…"); obrigatório se "gerada"'), codigo_erro: str('Código do erro, se houver'), justificativa: str('Explicação curta'), ...KEY }, required: ['trabalho_id', 'tentativa_id', 'resultado', 'idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/producao-fotos/resultado', a)), { structured: true }],

  ['registrar_avaliacao_fotografica', 'admin', 'Registrar avaliação da fotografia',
    'Registra a sua avaliação visual da imagem gerada. Notas: fidelidade 0–30, realismo 0–25, texturas 0–15, aparencia_apetitosa 0–10, iluminacao 0–10, composicao 0–5, ausencia_artefatos 0–5 (nota_total = soma). Aprovar só com nota ≥ 95, fidelidade_confirmada: true e nenhuma rejeição obrigatória (prato incorreto, colagem, montagem, ingredientes incompatíveis, imagem repetida, texto indesejado, artefatos evidentes). Seja honesto: é um julgamento qualitativo. O servidor recusa aprovações incoerentes. Duas reprovações seguidas mandam a receita para revisão manual.',
    { type: 'object', properties: {
      ...IDS,
      notas: NOTAS,
      nota_total: int('Soma das notas (0–100)'),
      fidelidade_confirmada: bool('A imagem mostra exatamente o prato da receita, com ingredientes compatíveis'),
      rejeicoes_obrigatorias: HARD,
      resultado: str('aprovada ou rejeitada', { enum: ['aprovada', 'rejeitada'] }),
      justificativa: str('O que foi visto na imagem (mín. 20 caracteres)'),
      ...KEY,
    }, required: ['trabalho_id', 'tentativa_id', 'notas', 'nota_total', 'fidelidade_confirmada', 'resultado', 'justificativa', 'idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/producao-fotos/avaliacao', a)), { structured: true }],

  ['publicar_fotografia_validada', 'admin', 'Publicar fotografia validada',
    'Publica como capa a imagem APROVADA (envie o mesmo arquivo gerado e avaliado, pelo mecanismo nativo de arquivos). Exige ser o dono do trabalho (sua autenticação), avaliação aprovada, codigo_receita e hash_conteudo corretos e a chave_idempotencia emitida. O servidor valida o arquivo, recorta para 3:2 (1536 × 1024), aplica a marca-d\'água oficial, converte para WebP, publica de forma atômica e confirma. Nunca substitui uma capa existente; repetir não publica de novo.',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: { ...IDS, codigo_receita: str('Código da receita (ex.: KYM9J5)'), hash_conteudo: str('hash_conteudo recebido na solicitação'), idempotency_key: str('A chave_idempotencia recebida na solicitação'), arquivo: { $ref: '#/$defs/OpenAIFile' } }, required: ['trabalho_id', 'tentativa_id', 'codigo_receita', 'hash_conteudo', 'idempotency_key', 'arquivo'], additionalProperties: false },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    safe(async (a, call) => call('POST', '/producao-fotos/publicar', a)), { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],

  ['concluir_fotografia', 'admin', 'Concluir fotografia (registrar, avaliar e publicar)',
    'Depois de gerar UMA imagem para a receita autorizada, envie-a aqui (parâmetro arquivo, pelo mecanismo nativo de arquivos) junto com a sua avaliação. Em uma chamada o servidor: guarda o arquivo, registra a geração (se ainda não registrada), confere autorização e receita, registra a avaliação, valida formato/dimensões/integridade/repetição, exige nota ≥ 95, aplica a marca-d\'água, converte para WebP 1536×1024, publica como capa e confirma. Imagem reprovada nunca é publicada (fica registrada como reprovada); capa existente nunca é substituída. Repetir com a mesma chave não publica de novo. Se o arquivo já estiver no servidor (arquivo_no_servidor em obter_trabalho_fotografico_pendente), pode omitir arquivo. Use os ids, codigo_receita, hash_conteudo e chave_idempotencia de solicitar_proxima_fotografia ou de obter_trabalho_fotografico_pendente.',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: {
      ...IDS,
      codigo_receita: str('Código da receita (ex.: EEV7T8)'),
      hash_conteudo: str('hash_conteudo recebido'),
      idempotency_key: str('A chave_idempotencia recebida'),
      arquivo: { $ref: '#/$defs/OpenAIFile' },
      notas: NOTAS,
      nota_total: int('Soma das notas (0–100)'),
      fidelidade_confirmada: bool('A imagem mostra exatamente o prato da receita, com ingredientes compatíveis'),
      rejeicoes_obrigatorias: HARD,
      justificativa: str('O que foi visto na imagem (mín. 20 caracteres)'),
    }, required: ['trabalho_id', 'tentativa_id', 'codigo_receita', 'hash_conteudo', 'idempotency_key'], additionalProperties: false },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    safe(async (a, call) => call('POST', '/producao-fotos/concluir', a)), { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],

  ['obter_trabalho_fotografico_pendente', 'admin', 'Retomar trabalho fotográfico pendente',
    'Use no início de uma nova mensagem ou conversa quando uma execução anterior parou (por exemplo, logo depois de gerar a imagem). Devolve a receita (código, título, ingredientes, preparo), o estado, os ids, o arquivo registrado, se o arquivo já está no servidor, hash_conteudo, chave_idempotencia, a avaliação existente, a próxima ação e o prazo. NÃO cria autorização nova e não consome saldo. Se o arquivo só existe no ChatGPT, envie a MESMA imagem com concluir_fotografia — não gere outra.',
    { type: 'object', properties: { trabalho_id: str('Opcional: ID do trabalho'), codigo_receita: str('Opcional: código da receita (ex.: EEV7T8)'), ...KEY }, required: ['idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/producao-fotos/pendente', a)), { structured: true }],

  ['diagnosticar_producao_fotografica', 'admin', 'Diagnosticar produção de fotos',
    'Diagnóstico completo: estado do controlador, trabalhos ativos e interrompidos (retomáveis), última operação e último erro real (com ID de correlação), validade de reservas e credenciais, armazenamento, processamento de imagens, integridade do banco, problemas de transferência de arquivo e a próxima ação recomendada. Não mostra credenciais.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', '/producao-fotos/diagnostico')), { structured: true }],

  ['recuperar_trabalhos_interrompidos', 'admin', 'Recuperar trabalhos interrompidos',
    'Trata reservas expiradas e trabalhos interrompidos: reconcilia publicações (nunca repete uma concluída), conclui publicações interrompidas a partir do arquivo já aprovado, pula receitas excluídas ou que ganharam capa, e devolve as demais para a fila. Não devolve saldo de gerações.',
    { type: 'object', properties: {}, additionalProperties: false }, { ...WRITE, destructiveHint: true },
    safe(async (a, call) => call('POST', '/producao-fotos/recuperar', {})), { structured: true }],

  ['pausar_producao_fotografica', 'admin', 'Pausar produção de fotos', 'Pausa GLOBAL de manutenção (use para manutenção ou incidente; para um só fornecedor use pausar_fornecedor_fotografico): nenhuma nova reserva ou autorização de geração em nenhum fornecedor. Imagens já geradas continuam sendo recebidas (entregar_fotografia) e as publicações ficam na fila do worker até retomar.',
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
