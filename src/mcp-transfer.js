'use strict';
/**
 * MCP: recebimento universal de imagens (qualquer cliente MCP — ChatGPT, Claude, Codex, Gemini, n8n, agentes próprios).
 * Só JSON Schema padrão; openai/fileParams é um extra opcional (parâmetro "arquivo"), nunca obrigatório.
 * Todas chamam a API REST (/api/v1/imagens/*), onde estão as validações, o isolamento por usuário e os limites.
 * Publicar continua exclusivo do controlador fotográfico (concluir_fotografia_universal → /producao-fotos/concluir).
 */
const { OPENAI_FILE } = require('./mcp-files');

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const KEY = { idempotency_key: str('Chave única desta operação (8–200 caracteres: letras, números, . _ - :). Repetir com a mesma chave não duplica nada.') };
const CLIENTE = { cliente: { type: 'object', description: 'Opcional: quem está enviando (fica no histórico como DECLARADO; o servidor registra também como você autenticou)', properties: { cliente: str('ex.: claude-code, codex, n8n, meu-agente'), fornecedor: str('ex.: anthropic, openai, google, local'), modelo: str('opcional'), versao: str('opcional') }, additionalProperties: false } };

/** fonte = url | base64 | arquivo_id (oneOf com "tipo" fixo: JSON Schema puro, sem extensões). */
const FONTE = {
  description: 'De onde vem a imagem',
  oneOf: [
    { type: 'object', title: 'URL https', properties: { tipo: { const: 'url' }, url: str('URL https da imagem (pode ser temporária/assinada)'), sha256: str('Opcional: SHA-256 esperado (hex)') }, required: ['tipo', 'url'], additionalProperties: false },
    { type: 'object', title: 'Base64', properties: { tipo: { const: 'base64' }, mime_type: str('image/jpeg, image/png ou image/webp', { enum: ['image/jpeg', 'image/png', 'image/webp'] }), dados: str('Base64 puro ou Data URI (data:image/png;base64,…). Até 20 MB decodificados; acima de ~1 MB prefira fragmentos.'), sha256: str('Opcional: SHA-256 esperado (hex)') }, required: ['tipo', 'dados'], additionalProperties: false },
    { type: 'object', title: 'Arquivo já no Chef', properties: { tipo: { const: 'arquivo_id' }, arquivo_id: str('Identificador interno img_… (só arquivos seus)') }, required: ['tipo', 'arquivo_id'], additionalProperties: false },
  ],
};
const NOTAS = { type: 'object', properties: { fidelidade: int('0–30'), realismo: int('0–25'), texturas: int('0–15'), aparencia_apetitosa: int('0–10'), iluminacao: int('0–10'), composicao: int('0–5'), ausencia_artefatos: int('0–5') }, required: ['fidelidade', 'realismo', 'texturas', 'aparencia_apetitosa', 'iluminacao', 'composicao', 'ausencia_artefatos'], additionalProperties: false };
const HARD = { type: 'object', description: 'Marque true no que você viu na imagem', properties: { prato_incorreto: bool(''), colagem: bool(''), montagem: bool(''), ingredientes_incompativeis: bool(''), imagem_repetida: bool(''), texto_indesejado: bool(''), artefatos_evidentes: bool('') }, additionalProperties: false };

/** Erros viram resultado estruturado (código + motivo), como no controlador fotográfico. */
const safe = (fn) => async (a, call, ctx) => {
  try { return await fn(a, call, ctx); } catch (e) {
    const { error, ...rest } = e.data || {};
    return { status: 'negado', erro: error || e.message, codigo_http: e.status || 500, ...rest };
  }
};
const T = (id) => encodeURIComponent(String(id || ''));

const TOOLS = [
  ['obter_capacidades_transferencia_imagens', 'public', 'Capacidades de envio de imagens',
    'Como enviar imagens para o Chef de qualquer cliente MCP: modalidades (url, base64, fragmentos, arquivo_id, upload HTTP, arquivo nativo do ChatGPT), formatos, tamanhos máximos, versão do protocolo, autenticação, limites e exemplos. Comece por aqui.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', '/imagens/capacidades')), { structured: true }],

  ['receber_imagem_universal', 'user', 'Receber imagem (URL, Base64 ou arquivo)',
    'Recebe UMA imagem por URL https, Base64/Data URI, arquivo_id já recebido ou (no ChatGPT) pelo parâmetro nativo "arquivo". Valida de verdade (assinatura binária, decodificação, tamanho, pixels) e devolve arquivo_id, SHA-256, formato, dimensões, tamanho e prazo de retenção. NÃO publica nada e NÃO consome autorização de geração. Para arquivos grandes, use iniciar_transferencia_imagem (fragmentos).',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: { fonte: FONTE, arquivo: { $ref: '#/$defs/OpenAIFile', description: 'Só no ChatGPT (openai/fileParams). Em outros clientes use "fonte".' }, nome_arquivo: str('Opcional'), trabalho_id: str('Opcional (administrador): vincula o arquivo recebido ao trabalho fotográfico'), tentativa_id: str('Opcional, junto com trabalho_id'), credencial: str('Opcional, obsoleto: não é mais necessário (o servidor confere que você é o dono do trabalho).'), ...KEY, ...CLIENTE }, required: ['idempotency_key'], additionalProperties: false },
    { ...WRITE, openWorldHint: true }, safe(async (a, call) => call('POST', '/imagens/receber', a)), { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],

  ['iniciar_transferencia_imagem', 'user', 'Iniciar transferência de imagem',
    'Cria uma sessão para enviar uma imagem em fragmentos (chamadas MCP comuns) ou por upload HTTP (modo "http": devolve uma URL assinada de 15 min e uso único para PUT do arquivo inteiro). Informe mime_type, tamanho_total (bytes), sha256 do arquivo inteiro e idempotency_key. Repetir com a mesma chave devolve a mesma sessão (retomada).',
    { type: 'object', properties: {
      nome_arquivo: str('Nome (opcional; é sanitizado)'), mime_type: str('image/jpeg, image/png ou image/webp', { enum: ['image/jpeg', 'image/png', 'image/webp'] }),
      tamanho_total: int('Tamanho do arquivo em bytes', { minimum: 1 }), sha256: str('SHA-256 do arquivo inteiro (64 hex)'),
      tamanho_fragmento: int('Bytes por fragmento ANTES do Base64 (1024 a 131072; padrão 131072)', { minimum: 1024, maximum: 131072 }),
      modo: str('fragmentos (padrão) ou http', { enum: ['fragmentos', 'http'] }),
      trabalho_id: str('Opcional (administrador): vincula ao trabalho fotográfico'), tentativa_id: str('Opcional'),
      ...KEY, ...CLIENTE,
    }, required: ['mime_type', 'tamanho_total', 'sha256', 'idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', '/imagens/transferencias', a)), { structured: true }],

  ['enviar_fragmento_imagem', 'user', 'Enviar fragmento de imagem',
    'Envia um fragmento numerado (indice começa em 0) em Base64, com o SHA-256 do fragmento decodificado. Pode ser em qualquer ordem; reenviar o mesmo fragmento é seguro (não duplica). Fragmento com hash errado é recusado sem afetar os demais.',
    { type: 'object', properties: { transferencia_id: str('ID da transferência (xfer_…)'), indice: int('Número do fragmento (0, 1, 2, …)', { minimum: 0 }), dados: str('Conteúdo do fragmento em Base64 (até 128 KiB decodificados)'), sha256_fragmento: str('SHA-256 (hex) dos bytes deste fragmento') }, required: ['transferencia_id', 'indice', 'dados', 'sha256_fragmento'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', `/imagens/transferencias/${T(a.transferencia_id)}/fragmentos`, { indice: a.indice, dados: a.dados, sha256_fragmento: a.sha256_fragmento })), { structured: true }],

  ['consultar_transferencia_imagem', 'user', 'Consultar transferência de imagem',
    'Progresso, fragmentos recebidos e pendentes, estado e prazo. Use para retomar uma transferência interrompida (em outra mensagem, conversa ou depois de reiniciar o cliente).',
    { type: 'object', properties: { transferencia_id: str('ID da transferência') }, required: ['transferencia_id'], additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', `/imagens/transferencias/${T(a.transferencia_id)}`)), { structured: true }],

  ['finalizar_transferencia_imagem', 'user', 'Finalizar transferência de imagem',
    'Monta o arquivo, confere o SHA-256 total, valida a imagem e devolve o arquivo_id interno (img_…). Não publica. Repetir devolve o mesmo arquivo_id.',
    { type: 'object', properties: { transferencia_id: str('ID da transferência') }, required: ['transferencia_id'], additionalProperties: false }, WRITE,
    safe(async (a, call) => call('POST', `/imagens/transferencias/${T(a.transferencia_id)}/finalizar`, {})), { structured: true }],

  ['cancelar_transferencia_imagem', 'user', 'Cancelar transferência de imagem',
    'Cancela uma transferência aberta e apaga os fragmentos recebidos.',
    { type: 'object', properties: { transferencia_id: str('ID da transferência') }, required: ['transferencia_id'], additionalProperties: false },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    safe(async (a, call) => call('DELETE', `/imagens/transferencias/${T(a.transferencia_id)}`)), { structured: true }],

  ['testar_transferencia_imagem', 'user', 'Testar envio de imagem',
    'Testa o recebimento e a integridade de uma imagem (url, base64, arquivo_id ou arquivo nativo do ChatGPT) SEM guardar, sem publicar, sem mudar receitas e sem usar autorização. Informa formato real, dimensões, SHA-256, se serve para capa e se já foi usada.',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: { fonte: FONTE, arquivo: { $ref: '#/$defs/OpenAIFile', description: 'Só no ChatGPT' } }, additionalProperties: false },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    safe(async (a, call) => call('POST', '/imagens/testar', a)), { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],

  ['diagnosticar_transferencias_imagens', 'user', 'Diagnosticar envios de imagens',
    'Modalidades operacionais, transferências interrompidas (com fragmentos pendentes), falhas recentes por código, armazenamento temporário e estatísticas por modalidade e por origem. Sem credenciais. Administrador vê todos; outros usuários, só os seus.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', '/imagens/diagnostico')), { structured: true }],

  ['concluir_fotografia_universal', 'admin', 'Concluir fotografia (qualquer cliente)',
    'Mesma conclusão do controlador fotográfico (concluir_fotografia), aceitando a imagem por qualquer modalidade: arquivo_id (de receber_imagem_universal ou finalizar_transferencia_imagem), fonte url/base64 ou o arquivo nativo do ChatGPT. Exige um trabalho autorizado (solicitar_proxima_fotografia ou obter_trabalho_fotografico_pendente) e aplica TODAS as regras: dono do trabalho (sua autenticação), código e hash da receita, avaliação ≥ 95 e fidelidade, imagem repetida, marca-d\'água, WebP 1536×1024, publicação transacional só se a receita estiver sem capa, confirmação e auditoria. Reenviar o arquivo não consome nova autorização.',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: {
      trabalho_id: str('ID do trabalho'), tentativa_id: str('ID da tentativa'), token_autorizacao: str('Opcional, obsoleto: não é mais necessário. O servidor autoriza pela sua identidade autenticada.'),
      codigo_receita: str('Código da receita'), hash_conteudo: str('hash_conteudo recebido'), idempotency_key: str('A chave_idempotencia da tentativa'),
      arquivo_id: str('Arquivo interno img_… (recomendado)'), fonte: FONTE, arquivo: { $ref: '#/$defs/OpenAIFile', description: 'Só no ChatGPT' },
      notas: NOTAS, nota_total: int('Soma das notas (0–100)'), fidelidade_confirmada: bool('A imagem mostra exatamente o prato da receita'), rejeicoes_obrigatorias: HARD,
      justificativa: str('O que foi visto na imagem (mín. 20 caracteres)'), ...CLIENTE,
    }, required: ['trabalho_id', 'tentativa_id', 'codigo_receita', 'hash_conteudo', 'idempotency_key'], additionalProperties: false },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    safe(async (a, call) => call('POST', '/producao-fotos/concluir', a)), { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],
];

module.exports = { TOOLS, FONTE };
