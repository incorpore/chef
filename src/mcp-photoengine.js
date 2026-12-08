'use strict';
/**
 * MCP — Universal Image Production Engine 2.0 (ferramentas universais, JSON Schema puro).
 * Funcionam em qualquer cliente MCP; o parâmetro "arquivo" (openai/fileParams) é um extra opcional para o ChatGPT.
 * Todas chamam a API REST (/api/v1/producao-fotos/v2/*), onde ficam as regras, limites, idempotência e auditoria.
 *
 * Fluxo recomendado (modo externo):
 *   descobrir_capacidades_fotograficas → obter_proxima_tarefa_fotografica → autorizar_geracao_fotografica
 *   → (gere UMA imagem no seu gerador) → entregar_fotografia → consultar_trabalho_fotografico
 * Depois da entrega, o worker do servidor conclui sozinho: o cliente pode desconectar.
 */
const { OPENAI_FILE } = require('./mcp-files');
const { FONTE } = require('./mcp-transfer');

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const KEY = { idempotency_key: str('Chave única desta operação (8–200 caracteres: letras, números, . _ - :). Repetir com a mesma chave não duplica nada.') };
const IDS = { trabalho_id: str('ID do trabalho (pj_…)'), tentativa_id: str('ID da tentativa (pa_…)'), credencial: str('Opcional, obsoleto: não é mais necessário (clientes antigos). O servidor autoriza pela sua identidade autenticada.') };
const NOTAS = { type: 'object', properties: { fidelidade: int('0–30'), realismo: int('0–25'), texturas: int('0–15'), aparencia_apetitosa: int('0–10'), iluminacao: int('0–10'), composicao: int('0–5'), ausencia_artefatos: int('0–5') }, required: ['fidelidade', 'realismo', 'texturas', 'aparencia_apetitosa', 'iluminacao', 'composicao', 'ausencia_artefatos'], additionalProperties: false };
const HARD = { type: 'object', description: 'Marque true no que você viu na imagem', properties: { prato_incorreto: bool(''), colagem: bool(''), montagem: bool(''), ingredientes_incompativeis: bool(''), imagem_repetida: bool(''), texto_indesejado: bool(''), artefatos_evidentes: bool('') }, additionalProperties: false };
const REVIEW_PROPS = { notas: NOTAS, nota_total: int('Soma das notas (0–100)'), fidelidade_confirmada: bool('A imagem mostra exatamente o prato da receita, com ingredientes compatíveis'), rejeicoes_obrigatorias: HARD, justificativa: str('O que foi visto na imagem (mín. 20 caracteres)') };
const AVALIACAO = { type: 'object', description: 'Sua avaliação visual da imagem entregue (opcional: sem ela, o trabalho aguarda um avaliador e não é publicado)', properties: { ...REVIEW_PROPS, resultado: str('aprovada ou rejeitada (opcional: o servidor deduz pelas regras)', { enum: ['aprovada', 'rejeitada'] }) }, required: ['notas', 'nota_total', 'fidelidade_confirmada', 'justificativa'], additionalProperties: false };

const safe = (fn) => async (a, call, ctx) => {
  try { return await fn(a, call, ctx); } catch (e) {
    const { error, ...rest } = e.data || {};
    return { status: 'negado', erro: error || e.message, codigo_http: e.status || 500, ...rest };
  }
};
const V2 = '/producao-fotos/v2';

const TOOLS = [
  ['descobrir_capacidades_fotograficas', 'admin', 'Descobrir capacidades fotográficas',
    'Comece por aqui. Modalidades de envio de imagem (base64, url, fragmentos, upload HTTP, arquivo_id, arquivo nativo do ChatGPT), formatos, limites de arquivo, fornecedores ativos e a política de cada um (não há cota global), estados, modos (externo, integrado, manual, imagem já existente), critérios de qualidade, versões, capacidades opcionais e exemplos.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', `${V2}/capacidades`)), { structured: true }],

  ['obter_proxima_tarefa_fotografica', 'admin', 'Obter próxima tarefa fotográfica',
    'Reserva UMA receita (a mais popular sem foto, sem duplicadas) e devolve trabalho_id, tentativa_id, código, título, ingredientes, preparo, descrição fotográfica, prompt de geração independente do fornecedor, prompt negativo, hash do conteúdo, prazo, modalidades de envio e chave de idempotência. A reserva NÃO autoriza gerar e NÃO consome o limite: chame autorizar_geracao_fotografica antes de gerar. Não devolve segredo: os passos seguintes usam só trabalho_id e tentativa_id, e o servidor confere que você (usuário autenticado) é o dono do trabalho. Outra conversa ou cliente autenticado na mesma conta pode continuar.',
    { type: 'object', properties: { ...KEY, fornecedor: str('Opcional: id do fornecedor/integração (veja listar_fornecedores_fotograficos). Padrão: a integração que reconhece o seu cliente (ex.: chatgpt) ou mcp-externo, sem cota artificial') }, required: ['idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', `${V2}/tarefa`, a)), { structured: true }],

  ['autorizar_geracao_fotografica', 'admin', 'Autorizar geração fotográfica',
    'Autoriza, de forma atômica, UMA geração para a tentativa reservada, respeitando a política do fornecedor (pausa, proteção contra falhas, cota local opcional — ex.: ChatGPT 5 em 6 h —, intervalo, concorrência, orçamento) e as proteções de infraestrutura do Chef. Não existe cota global: a pausa ou a cota de um fornecedor não afeta os outros. Nunca autoriza duas vezes a mesma tentativa (repetir devolve a mesma autorização). Depois: gere UMA imagem e entregue com entregar_fotografia.',
    { type: 'object', properties: { ...IDS, fornecedor: str('Opcional: id do fornecedor que vai gerar'), ...KEY }, required: ['trabalho_id', 'tentativa_id', 'idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', `${V2}/autorizar`, a)), { structured: true }],

  ['entregar_fotografia', 'admin', 'Entregar fotografia (receber, avaliar e enfileirar publicação)',
    'Ferramenta preferencial quando você já tem a imagem. Com trabalho_id + tentativa_id: entrega a imagem da geração autorizada. Só com codigo_receita (sem trabalho_id): imagem que JÁ existe, sem autorização de geração e sem contar em cota (funciona com fornecedores pausados; nunca substitui capa existente). Em UMA chamada: recebe a imagem (fonte base64/url, arquivo_id de uma transferência ou, no ChatGPT, o parâmetro nativo "arquivo"), persiste os bytes, registra a sua avaliação vinculada ao SHA-256 do arquivo e, se aprovada (nota ≥ 95, fidelidade confirmada, nenhuma rejeição obrigatória), enfileira a publicação. Devolve na hora o estado e o operacao_id: o worker do servidor aplica a marca-d\'água, converte para WebP 1536×1024 e publica mesmo que você desconecte. Sem avaliação, a imagem fica guardada aguardando avaliador. Reenviar a mesma imagem não consome autorização.',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: {
      ...IDS, codigo_receita: str('Alternativa a trabalho_id/tentativa_id: código da receita SEM capa, para enviar uma imagem que já existe (não é geração)'), fonte: FONTE, arquivo_id: str('Arquivo interno img_… (de receber_imagem_universal ou finalizar_transferencia_imagem)'), arquivo: { $ref: '#/$defs/OpenAIFile', description: 'Só no ChatGPT (openai/fileParams). Outros clientes: use fonte ou arquivo_id.' },
      avaliacao: AVALIACAO, publicar: bool('Padrão true: enfileira a publicação se aprovada'), autorizar_se_necessario: bool('Se a reserva ainda não foi autorizada e a imagem JÁ existe, autoriza agora (conta no limite)'),
      cliente: { type: 'object', description: 'Opcional: quem envia (registrado como declarado)', properties: { cliente: str(''), fornecedor: str(''), modelo: str(''), versao: str('') }, additionalProperties: false },
      ...KEY,
    }, required: ['idempotency_key'], additionalProperties: false },
    { ...WRITE, openWorldHint: true }, safe(async (a, call) => call('POST', `${V2}/entregar`, a)), { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],

  ['registrar_avaliacao_imagem', 'admin', 'Registrar avaliação de imagem',
    'Registra a avaliação visual do arquivo EXATO recebido (informe o arquivo_sha256 devolvido no recebimento). Notas: fidelidade 0–30, realismo 0–25, texturas 0–15, aparencia_apetitosa 0–10, iluminacao 0–10, composicao 0–5, ausencia_artefatos 0–5. Aprovação exige nota ≥ 95, fidelidade confirmada e nenhuma rejeição obrigatória. Pode ser feita por quem gerou (agente gerador) ou por outro usuário administrador autenticado (fica registrada como avaliador independente; informe avaliador: "independente" para declarar isso mesmo sendo o dono). Seja honesto: é um julgamento qualitativo.',
    { type: 'object', properties: { trabalho_id: IDS.trabalho_id, tentativa_id: IDS.tentativa_id, credencial: IDS.credencial, avaliador: str('Opcional: "independente" para registrar como avaliação independente', { enum: ['independente'] }), arquivo_sha256: str('SHA-256 do arquivo avaliado (64 hex)'), ...REVIEW_PROPS, resultado: str('aprovada ou rejeitada', { enum: ['aprovada', 'rejeitada'] }), ...KEY }, required: ['trabalho_id', 'tentativa_id', 'arquivo_sha256', 'notas', 'nota_total', 'fidelidade_confirmada', 'justificativa', 'idempotency_key'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', `${V2}/avaliacao`, a)), { structured: true }],

  ['solicitar_publicacao_imagem', 'admin', 'Solicitar publicação de imagem',
    'Autoriza o worker interno a publicar a imagem aprovada desta tentativa (permitido ao dono do trabalho ou a quem registrou a aprovação). Devolve imediatamente um operacao_id persistente; não é preciso ficar conectado. Repetir não publica de novo.',
    { type: 'object', properties: { trabalho_id: IDS.trabalho_id, tentativa_id: IDS.tentativa_id, credencial: IDS.credencial, idempotency_key: str('Opcional: padrão é a chave de publicação da tentativa') }, required: ['trabalho_id', 'tentativa_id'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', `${V2}/publicar`, a)), { structured: true }],

  ['consultar_trabalho_fotografico', 'admin', 'Consultar trabalho fotográfico',
    'Estado universal (queued, reserved, authorized, generating, awaiting_upload, generation_unknown, receiving, awaiting_review, approved, processing, publishing, published, rejected, retry_wait, failed, expired, cancelled, manual_review), progresso, arquivo recebido, avaliação, operação do worker, erros, próxima ação e resultado da publicação. Informe trabalho_id, operacao_id ou codigo_receita.',
    { type: 'object', properties: { trabalho_id: str('Opcional'), operacao_id: str('Opcional (op_…)'), codigo_receita: str('Opcional') }, additionalProperties: false }, READ,
    safe(async (a, call) => call('POST', `${V2}/consulta`, a)), { structured: true }],

  ['listar_trabalhos_pendentes', 'admin', 'Listar trabalhos pendentes',
    'Trabalhos que aguardam autorização, geração, arquivo, avaliação, processamento, publicação, nova tentativa ou revisão, com contagem por grupo. Filtre por estado universal ou por grupo (aguardando_arquivo, aguardando_avaliacao, processando, publicando, revisao, nova_tentativa…).',
    { type: 'object', properties: { estado: str('Opcional: estado universal ou grupo'), limite: int('Padrão 50', { minimum: 1, maximum: 200 }) }, additionalProperties: false }, READ,
    safe(async (a, call) => call('POST', `${V2}/pendentes`, a)), { structured: true }],

  ['reconciliar_trabalhos_fotograficos', 'admin', 'Reconciliar trabalhos fotográficos',
    'Recupera trabalhos interrompidos e reconcilia operações parcialmente concluídas: reservas vencidas, publicações pela metade (nunca publica duas vezes), operações do worker com lease vencido, operações de trabalhos encerrados e tentativas cujo arquivo nunca chegou dentro do prazo de recuperação. Não devolve saldo de geração e não cria autorização.',
    { type: 'object', properties: {}, additionalProperties: false }, { ...WRITE, destructiveHint: true },
    safe(async (a, call) => call('POST', `${V2}/reconciliar`, {})), { structured: true }],

  ['diagnosticar_producao_universal', 'admin', 'Diagnosticar produção (universal)',
    'Diagnóstico por componente: gateway MCP, registro de fornecedores (circuito de cada um, pausas, cota local, falhas, credencial configurada — sem mostrar valores), fila persistente, recebimento e transferências, armazenamento, qualidade, worker (heartbeat, leases), publicação transacional, recuperação, monitoramento e limites, com a próxima ação recomendada.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', `${V2}/diagnostico`)), { structured: true }],

  ['gerar_com_fornecedor', 'admin', 'Gerar com fornecedor (modo integrado)',
    'Modo integrado: reserva a próxima receita, autoriza UMA geração e pede a imagem a um fornecedor configurado pelo administrador (integração direta). O worker acompanha por consulta ou webhook e guarda a imagem; depois ela aguarda avaliação. Fornecedores pagos só funcionam se o administrador autorizou explicitamente.',
    { type: 'object', properties: { fornecedor: str('id do fornecedor (modo integrado)'), ...KEY }, required: ['fornecedor', 'idempotency_key'], additionalProperties: false },
    { ...WRITE, openWorldHint: true }, safe(async (a, call) => call('POST', `${V2}/gerar`, a)), { structured: true }],

  // 2.1 — políticas por fornecedor/conta
  ['listar_fornecedores_fotograficos', 'admin', 'Listar fornecedores fotográficos',
    'Fornecedores/contas/integrações cadastrados com política, disponibilidade para gerar, estado do circuito (CLOSED, OPEN, HALF_OPEN, DISABLED), pausa administrativa, cota local (se houver) e contadores de 7 dias (autorizações, gerações efetivas, falhas, não iniciadas, liberadas, desconhecidas, imagens recebidas, publicadas, custo conhecido). Nunca mostra valores de credenciais.',
    { type: 'object', properties: {}, additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', `${V2}/fornecedores-status`)), { structured: true }],

  ['consultar_politica_fornecedor', 'admin', 'Consultar política de fornecedor',
    'Política de UM fornecedor: modelo, conta, modalidade, cota (opcional, local), grupo de cota, intervalo mínimo, concorrência, orçamento, falhas para pausar, duração da pausa, recuperação e contabilização, com os valores aceitos.',
    { type: 'object', properties: { fornecedor: str('id do fornecedor (ex.: chatgpt, mcp-externo)') }, required: ['fornecedor'], additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', `${V2}/fornecedores/${encodeURIComponent(a.fornecedor)}/politica`)), { structured: true }],

  ['configurar_politica_fornecedor', 'admin', 'Configurar política de fornecedor',
    'Altera a política de UM fornecedor (só administrador; fica na auditoria). Todos os limites são opcionais: 0 ou cota_ativa=false = sem restrição artificial do Chef. A cota é uma política local e nunca serve para contornar a cota oficial do fornecedor. Campos: ativo, cota_ativa, limite_geracoes, janela_horas, grupo_cota, intervalo_minimo_segundos, concorrencia, custo_centavos, orcamento_diario_centavos, orcamento_mensal_centavos, protecao_falhas, falhas_para_pausar, pausa_minutos, recuperacao (meio_aberto|automatica|manual), contabilizacao (conservadora|liberar_verificada|liberar_declarada), modelo, conta, modalidade, cliente_identificado_por, limites_api.',
    { type: 'object', properties: {
      fornecedor: str('id do fornecedor'), ativo: bool('Ativa/desativa o fornecedor'), cota_ativa: bool('Liga a cota local'), limite_geracoes: int('Gerações na janela (0 = sem limite)', { minimum: 0 }), janela_horas: int('Janela móvel em horas', { minimum: 1, maximum: 720 }),
      grupo_cota: str('Integrações que dividem a MESMA restrição real (ex.: openai-chatgpt)'), intervalo_minimo_segundos: int('0 = sem intervalo', { minimum: 0 }), concorrencia: int('Trabalhos ativos deste fornecedor (0 = sem limite próprio)', { minimum: 0 }),
      custo_centavos: int('Custo conhecido por geração', { minimum: 0 }), orcamento_diario_centavos: int('0 = sem orçamento', { minimum: 0 }), orcamento_mensal_centavos: int('0 = sem orçamento', { minimum: 0 }),
      protecao_falhas: bool('Circuit breaker deste fornecedor'), falhas_para_pausar: int('Falhas técnicas seguidas para pausar SÓ este fornecedor', { minimum: 1 }), pausa_minutos: int('Duração da pausa', { minimum: 1 }),
      recuperacao: str('Depois da pausa', { enum: ['meio_aberto', 'automatica', 'manual'] }), contabilizacao: str('Quando devolver capacidade de geração não iniciada', { enum: ['conservadora', 'liberar_verificada', 'liberar_declarada'] }),
      modelo: str(''), conta: str(''), modalidade: str('', { enum: ['interativo', 'agendado', 'api', 'local', 'manual', 'externo'] }), cliente_identificado_por: str('Expressão regular do cliente (OAuth/chave/user-agent) obrigado a usar esta política'),
      limites_api: { type: 'object', description: 'Limites específicos da API (informativos)' },
    }, required: ['fornecedor'], additionalProperties: false },
    { ...WRITE, destructiveHint: true }, safe(async (a, call) => { const { fornecedor, ...rest } = a; return call('PUT', `${V2}/fornecedores/${encodeURIComponent(fornecedor)}/politica`, rest); }), { structured: true }],

  ['obter_status_fornecedor', 'admin', 'Status de fornecedor',
    'Estado de UM fornecedor: disponível para gerar, circuito, pausa, cota local e próxima autorização, última falha, contadores de 7 dias e histórico de erros.',
    { type: 'object', properties: { fornecedor: str('id do fornecedor') }, required: ['fornecedor'], additionalProperties: false }, READ,
    safe(async (a, call) => call('GET', `${V2}/fornecedores/${encodeURIComponent(a.fornecedor)}/status`)), { structured: true }],

  ['pausar_fornecedor_fotografico', 'admin', 'Pausar fornecedor fotográfico',
    'Pausa SÓ este fornecedor para novas autorizações de geração. Os outros fornecedores, o recebimento de imagens já geradas, a avaliação e a publicação continuam.',
    { type: 'object', properties: { fornecedor: str('id do fornecedor'), motivo: str('Opcional'), minutos: int('Opcional: retoma sozinho depois (1–10080)', { minimum: 1, maximum: 10080 }) }, required: ['fornecedor'], additionalProperties: false },
    { ...WRITE, destructiveHint: true }, safe(async (a, call) => call('POST', `${V2}/fornecedores/${encodeURIComponent(a.fornecedor)}/pausar`, { motivo: a.motivo, minutos: a.minutos })), { structured: true }],

  ['retomar_fornecedor_fotografico', 'admin', 'Retomar fornecedor fotográfico',
    'Retoma este fornecedor: tira a pausa administrativa, fecha o circuito e zera as falhas seguidas. Não apaga histórico.',
    { type: 'object', properties: { fornecedor: str('id do fornecedor') }, required: ['fornecedor'], additionalProperties: false },
    WRITE, safe(async (a, call) => call('POST', `${V2}/fornecedores/${encodeURIComponent(a.fornecedor)}/retomar`, {})), { structured: true }],
];

module.exports = { TOOLS };
