'use strict';
/** MCP: auditoria, remoção segura e restauração de receitas duplicadas (chamam a API REST, só admin). */
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const bool = (description, def) => ({ type: 'boolean', description, ...(def !== undefined ? { default: def } : {}) });
const arr = (description) => ({ type: 'array', items: { type: 'string' }, description });

const TOOLS = [
  ['auditar_receitas_duplicadas', 'admin', 'Auditar receitas duplicadas',
    'Compara todas as receitas (título normalizado, ingredientes e quantidades em unidades equivalentes, modo de preparo, tempos, rendimento, similaridade e hash do conteúdo) e agrupa as duplicidades: exatas, altamente prováveis, suspeitas e variações legítimas. Para cada grupo: receita principal recomendada, candidatas à remoção, motivos e pontuação. Não altera nada.',
    { type: 'object', properties: { preservar_codigos: arr('Códigos que nunca serão removidos (KYM9J5 sempre incluído)'), incluir_variacoes: bool('Listar exemplos de variações legítimas', true), limite_grupos: { type: 'integer', minimum: 1, maximum: 500, description: 'Máximo de grupos (padrão 200)' } }, additionalProperties: false },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a, call) => {
      const q = new URLSearchParams({ preservar: ['KYM9J5', ...(a.preservar_codigos || [])].join(','), variacoes: a.incluir_variacoes === false ? '0' : '1', limite: String(a.limite_grupos || 200) });
      return { status: 'ok', ...(await call('GET', `/duplicadas?${q}`)) };
    }, { structured: true }],

  ['remover_receitas_duplicadas_lote', 'admin', 'Remover receitas duplicadas (seguro)',
    'Remove receitas duplicadas com segurança. Por padrão só SIMULA (simular: true) e mostra o plano. Para excluir: revise a simulação com a pessoa, peça autorização explícita e chame com simular: false, autorizacao_explicita: true e idempotency_key (de preferência com grupos_aprovados). Somente exatas por padrão; nunca remove suspeitas nem variações legítimas; KYM9J5 é sempre preservada. Faz backup recuperável, cria redirecionamentos 301, transfere comentários/avaliações/votos sem contar duas vezes e não apaga arquivos.',
    { type: 'object', properties: {
      simular: bool('true (padrão) = só mostra o plano', true),
      somente_duplicidades_exatas: bool('true (padrão) = só exatas; false inclui as altamente prováveis', true),
      preservar_codigos: arr('Códigos preservados (KYM9J5 sempre incluído)'),
      criar_backup: bool('Obrigatório: backup recuperável antes de excluir', true),
      criar_redirecionamentos_301: bool('Endereço e código antigos redirecionam para a principal', true),
      preservar_arquivos: bool('Obrigatório: nunca apaga fotos/vídeos do disco', true),
      mesclar_interacoes: bool('Transferir comentários, avaliações, votos, visualizações e produtos para a principal', true),
      grupos_aprovados: arr('IDs dos grupos autorizados (de auditar_receitas_duplicadas); vazio = todos os elegíveis'),
      autorizacao_explicita: bool('Obrigatório para excluir: a pessoa autorizou depois de ver a simulação'),
      idempotency_key: str('Obrigatória para excluir (repetir não refaz)'),
    }, additionalProperties: false },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async (a, call) => {
      const preservar = [...new Set(['KYM9J5', ...(a.preservar_codigos || [])])];
      return { status: 'ok', ...(await call('POST', '/duplicadas/remover', { ...a, preservar_codigos: preservar })) };
    }, { structured: true }],

  ['restaurar_receitas_removidas', 'admin', 'Restaurar receitas removidas',
    'Desfaz remoções por duplicidade a partir do backup (por lote ou por códigos): a receita volta com o mesmo código, endereço, comentários, votos e tags, e os redirecionamentos são retirados.',
    { type: 'object', properties: { lote_id: str('ID do lote (resultado de remover_receitas_duplicadas_lote)'), codigos: arr('Códigos das receitas a restaurar') }, additionalProperties: false },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a, call) => ({ status: 'ok', ...(await call('POST', '/duplicadas/restaurar', a)) }), { structured: true }],

  ['listar_backups_duplicadas', 'admin', 'Listar backups de duplicadas', 'Receitas removidas por duplicidade (lote, código, principal em que foi mesclada, data e se já foi restaurada).',
    { type: 'object', properties: {}, additionalProperties: false }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a, call) => ({ status: 'ok', ...(await call('GET', '/duplicadas/backups')) }), { structured: true }],

  ['verificar_duplicidade_receita', 'user', 'Verificar duplicidade antes de cadastrar',
    'Verifica se uma receita (título, ingredientes, preparo…) já existe antes de criá-la. Duplicatas exatas são recusadas no cadastro; parecidas geram aviso.',
    { type: 'object', properties: { title: str('Título'), ingredients: { description: 'Ingredientes (texto, um por linha, ou lista)', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }, steps: { description: 'Modo de preparo (texto ou lista)', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }, prep_minutes: { type: 'integer' }, cook_minutes: { type: 'integer' }, servings: { type: 'number' } }, required: ['title'], additionalProperties: false },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a, call) => ({ status: 'ok', ...(await call('POST', '/duplicadas/verificar', a)) }), { structured: true }],
];

module.exports = { TOOLS };
