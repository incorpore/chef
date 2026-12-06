'use strict';
/** MCP: links quebrados e redirecionamentos 301 (chamam a API REST, só admin). */
const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const TOOLS = [
  ['listar_links_quebrados', 'admin', 'Listar links quebrados',
    'Endereços do site que visitantes acessaram e que não existem (receitas excluídas, erros de digitação, formatos antigos). Mostra acessos, de onde vieram, o que aconteceu (404, 410 ou redirecionado) e uma sugestão de destino. Os casos claros já são redirecionados sozinhos.',
    { type: 'object', properties: { status: { type: 'string', enum: ['pendentes', 'redirecionados', 'todos'], description: 'pendentes (padrão) = ainda sem destino' }, limite: { type: 'integer', minimum: 1, maximum: 1000 } }, additionalProperties: false },
    ro, async (a, call) => ({ status: 'ok', ...(await call('GET', `/links-quebrados?${new URLSearchParams({ status: a.status || 'pendentes', limite: String(a.limite || 200) })}`)) }), { structured: true }],
  ['criar_redirecionamento', 'admin', 'Criar redirecionamento 301',
    'Faz um endereço antigo levar a outro do próprio site (301). Use a sugestão de listar_links_quebrados ou o endereço de uma receita (/receita/...) ou categoria (/categoria/...). Não desvia páginas que funcionam; destinos externos e círculos são recusados.',
    { type: 'object', properties: { de: { type: 'string', description: 'Endereço antigo (ex.: /receita/nome-antigo ou a URL completa)' }, para: { type: 'string', description: 'Destino no site, começando com "/"' }, nota: { type: 'string' } }, required: ['de', 'para'], additionalProperties: false },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a, call) => ({ status: 'ok', ...(await call('POST', '/redirecionamentos', a)) }), { structured: true }],
  ['listar_redirecionamentos', 'admin', 'Listar redirecionamentos', 'Redirecionamentos 301 cadastrados (manuais e automáticos, como categoria renomeada), com número de acessos.',
    { type: 'object', properties: {}, additionalProperties: false }, ro,
    async (a, call) => ({ status: 'ok', ...(await call('GET', '/redirecionamentos')) }), { structured: true }],
  ['excluir_redirecionamento', 'admin', 'Excluir redirecionamento', 'Remove um redirecionamento pelo id (de listar_redirecionamentos). Confirme com a pessoa antes.',
    { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async (a, call) => ({ status: 'ok', ...(await call('DELETE', `/redirecionamentos/${Number(a.id)}`)) }), { structured: true }],
];
module.exports = { TOOLS };
