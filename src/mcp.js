'use strict';
/**
 * Servidor MCP (Model Context Protocol) do Chef — deixa o Claude (claude.ai, Claude Desktop, Claude Code e
 * outros clientes MCP) buscar, criar e editar receitas do site.
 *
 * Transporte: Streamable HTTP em POST /mcp (JSON-RPC 2.0; respostas em application/json, sem SSE).
 * Sem estado: cada requisição traz a chave de API. GET/DELETE em /mcp respondem 405 (não há fluxo SSE).
 * Autenticação: Authorization: Bearer <chave do Painel → API> (ou /mcp/k/<chave> para clientes que não
 * deixam configurar cabeçalhos, como os conectores do claude.ai). A chave tem as permissões da conta:
 * autor mexe só nas próprias receitas; ferramentas de administrador só aparecem para administradores.
 *
 * Cada ferramenta chama a própria API REST (/api/v1) por dentro do servidor, com a mesma chave — assim
 * validação, permissões, auditoria e limites são exatamente os da API documentada.
 */
const pkg = require('../package.json');
const settings = require('./settings');

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_TEXT = 60000; // resposta grande demais vira resumo (economiza contexto do modelo)

// ---------------- definição das ferramentas ----------------
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const recipeFields = {
  title: str('Nome da receita'),
  description: str('Resumo curto (1–2 frases)'),
  ingredients: { description: 'Ingredientes: texto com um por linha ("## Grupo" cria seções) ou lista de textos', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
  steps: { description: 'Modo de preparo: texto com um passo por linha ou lista de textos', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
  tips: str('Dicas (markdown simples)'),
  story: str('Texto de blog antes da receita (opcional)'),
  prep_minutes: int('Minutos de preparo'),
  cook_minutes: int('Minutos de forno/fogo'),
  rest_minutes: int('Minutos de descanso'),
  servings: { type: 'number', description: 'Rendimento (número)' },
  servings_unit: str('Unidade do rendimento (porções, fatias, unidades…)'),
  difficulty: int('1 fácil · 2 média · 3 difícil', { minimum: 1, maximum: 3 }),
  category: str('Nome da categoria'),
  tags: { type: 'array', items: { type: 'string' }, description: 'Tags' },
  cuisine: str('Cozinha (ex.: brasileira, italiana)'),
  cover: str('URL da foto de capa (https://)'),
  seo_title: str('Título para o Google (até 60 caracteres)'),
  seo_description: str('Descrição para o Google (120–155 caracteres)'),
  status: str('draft (rascunho) ou published (publicada)', { enum: ['draft', 'published'] }),
  products: { type: 'array', items: { type: 'integer' }, description: 'IDs de produtos de afiliado vinculados (veja listar_produtos)' },
};
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const RO = { readOnlyHint: true, openWorldHint: false };

/** [nome, acesso, título, descrição, schema, anotações, executor(args, call) → {data} ] */
const TOOLS = [
  ['buscar_receitas', 'public', 'Buscar receitas',
    'Busca receitas por palavra-chave, código, categoria, tag, tempo máximo ou ingredientes que a pessoa tem em casa. Devolve uma lista resumida; use ver_receita para os detalhes.',
    obj({ q: str('Palavras-chave ou código (ex.: "bolo de cenoura", "#K7M2QX")'), categoria: str('Slug ou nome da categoria'), tag: str('Tag'), tempo_max: int('Tempo total máximo em minutos'), ingredientes: str('Ingredientes que tem em casa, separados por vírgula'), ordem: str('recent, popular, quick, rating ou title', { enum: ['recent', 'popular', 'quick', 'rating', 'title'] }), status: str('Logado: draft ou published', { enum: ['draft', 'published'] }), pagina: int('Página (1, 2, …)', { minimum: 1 }), por_pagina: int('Itens por página (até 50)', { minimum: 1, maximum: 50 }) }),
    RO, async (a, call) => {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries({ q: a.q, category: a.categoria, tag: a.tag, maxTime: a.tempo_max, ingredients: a.ingredientes, sort: a.ordem, status: a.status, page: a.pagina, perPage: a.por_pagina || 10 })) if (v !== undefined && v !== '') p.set(k, String(v));
      const r = await call('GET', `/recipes?${p}`);
      return { total: r.total, pagina: r.page, paginas: r.pages, exato: r.exactCode ? brief(r.exactCode) : undefined, receitas: r.items.map(brief) };
    }],
  ['ver_receita', 'public', 'Ver receita',
    'Receita completa (ingredientes, passos, dicas, tempos, nota, link) pelo ID, código (ex.: K7M2QX) ou slug.',
    obj({ ref: str('ID, código ou slug da receita') }, ['ref']), RO, (a, call) => call('GET', `/recipes/${encodeURIComponent(a.ref)}`)],
  ['receita_aleatoria', 'public', 'Receita aleatória',
    'Sorteia uma receita publicada (opcionalmente de uma categoria). Útil para "o que eu faço hoje?".',
    obj({ categoria: str('Slug ou nome da categoria (opcional)') }), RO, (a, call) => call('GET', `/recipes/random${a.categoria ? `?category=${encodeURIComponent(a.categoria)}` : ''}`)],
  ['receitas_parecidas', 'public', 'Receitas parecidas',
    'Receitas semelhantes a uma receita.',
    obj({ ref: str('ID, código ou slug'), limite: int('1 a 12', { minimum: 1, maximum: 12 }) }, ['ref']), RO,
    async (a, call) => (await call('GET', `/recipes/${encodeURIComponent(a.ref)}/related?limit=${a.limite || 4}`)).items.map(brief)],
  ['listar_categorias', 'public', 'Listar categorias', 'Categorias do site com o número de receitas publicadas.',
    obj({}), RO, async (a, call) => (await call('GET', '/categories')).items.map((c) => ({ id: c.id, nome: c.name, slug: c.slug, icone: c.icon, receitas: c.count }))],
  ['listar_tags', 'public', 'Listar tags', 'Tags mais usadas nas receitas.', obj({}), RO, async (a, call) => (await call('GET', '/tags')).items],

  ['criar_receita', 'user', 'Criar receita',
    'Cria uma receita. Por padrão fica como rascunho (status "draft"); use "published" só quando a pessoa pedir para publicar.',
    obj(recipeFields, ['title']), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async (a, call) => brief(await call('POST', '/recipes', { status: 'draft', ...a }), true)],
  ['atualizar_receita', 'user', 'Atualizar receita',
    'Altera só os campos enviados de uma receita (inclusive publicar/despublicar com status). Autores só alteram as próprias receitas.',
    obj({ ref: str('ID, código ou slug'), ...recipeFields }, ['ref']), { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ ref, ...rest }, call) => brief(await call('PATCH', `/recipes/${encodeURIComponent(ref)}`, rest), true)],
  ['excluir_receita', 'user', 'Excluir receita',
    'Exclui uma receita definitivamente. Confirme com a pessoa antes de usar.',
    obj({ ref: str('ID, código ou slug') }, ['ref']), { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    (a, call) => call('DELETE', `/recipes/${encodeURIComponent(a.ref)}`)],
  ['importar_receita_url', 'user', 'Importar receita de um link',
    'Lê uma receita de outro site (JSON-LD, microdados). Com salvar=false (padrão) só mostra o que seria importado; com salvar=true cria a receita (rascunho por padrão).',
    obj({ url: str('Link da receita (https://)'), salvar: { type: 'boolean', description: 'true para criar a receita' }, status: str('draft ou published', { enum: ['draft', 'published'] }) }, ['url']),
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async (a, call) => {
      const r = await call('POST', '/import', { url: a.url, save: a.salvar === true, status: a.status || 'draft' });
      return r.preview ? { previa: r.preview } : brief(r, true);
    }],
  ['comentarios_para_moderar', 'user', 'Comentários para moderar', 'Comentários pendentes (ou aprovados/spam) das suas receitas (admin: de todas).',
    obj({ status: str('pending (padrão), approved, spam ou all', { enum: ['pending', 'approved', 'spam', 'all'] }) }), RO,
    async (a, call) => (await call('GET', `/comments?status=${a.status || 'pending'}`)).items.slice(0, 50)],
  ['moderar_comentario', 'user', 'Moderar comentário', 'Aprova, volta para pendente ou marca um comentário como spam.',
    obj({ id: int('ID do comentário'), status: str('approved, pending ou spam', { enum: ['approved', 'pending', 'spam'] }) }, ['id', 'status']),
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, (a, call) => call('PATCH', `/comments/${a.id}`, { status: a.status })],
  ['estatisticas', 'user', 'Estatísticas do site', 'Receitas, visualizações, "cozinhei", comentários pendentes e mais (autor: só as suas).',
    obj({}), RO, (a, call) => call('GET', '/stats')],

  ['oportunidades_google', 'admin', 'Oportunidades no Google',
    'Buscas do Google Search Console em que receitas estão quase na 1ª página ou aparecem com poucos cliques, com a ação sugerida.',
    obj({ dias: int('7, 28 (padrão) ou 90', { enum: [7, 28, 90] }) }), { ...RO, openWorldHint: true },
    async (a, call) => {
      const r = await call('GET', `/gsc/oportunidades?dias=${a.dias || 28}`);
      const slim = (x) => ({ busca: x.query, posicao: Math.round(x.position * 10) / 10, exibicoes: x.impressions, cliques: x.clicks, receita: x.title || x.path, receita_id: x.recipeId, termo_no_titulo: x.inTitle, termo_na_descricao: x.inDescription });
      return { quase_na_primeira_pagina: r.almost.map(slim), aparece_mas_nao_clicam: r.ctr.map(slim) };
    }],
  ['adicionar_produto_afiliado', 'admin', 'Adicionar produto de afiliado',
    'Cadastra um produto da Amazon, Shopee ou Mercado Livre a partir do link (título, foto, preço e link de afiliado são lidos automaticamente).',
    obj({ url: str('Link do produto ou ASIN da Amazon'), utensilio: str('Opcional: chave do utensílio (ex.: liquidificador, forma:25)') }, ['url']),
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (a, call) => {
      const p = await call('POST', '/products/preview', { url: a.url });
      if (p.duplicate) return { ja_cadastrado: p.duplicate };
      const saved = await call('POST', '/products', { store: p.store, external_id: p.externalId, source_url: p.source, aff_url: p.affUrl, asin: p.asin || '', price_value: p.priceValue ?? '', title: p.title, price: p.price, image: p.image, url: p.url, utensil: a.utensilio ?? p.utensil });
      return { id: saved.id, titulo: saved.title, loja: saved.store, preco: saved.price, avisos: p.warn };
    }],
];

TOOLS.push(...require('./mcp-media').TOOLS);
TOOLS.push(...require('./mcp-files').TOOLS); // arquivos nativos do ChatGPT (openai/fileParams)
TOOLS.push(...require('./mcp-audit').TOOLS); // auditoria e limpeza em massa das fotos das receitas
TOOLS.push(...require('./mcp-dedupe').TOOLS); // receitas duplicadas: auditoria, remoção segura e restauração
TOOLS.push(...require('./mcp-links').TOOLS); // links quebrados e redirecionamentos 301
TOOLS.push(...require('./mcp-photoprod').TOOLS); // controlador de produção fotográfica (fila, limite, avaliação, publicação)
TOOLS.push(...require('./mcp-transfer').TOOLS); // recebimento universal de imagens (url, base64, fragmentos, upload HTTP)
TOOLS.push(...require('./mcp-photoengine').TOOLS); // motor universal de produção fotográfica 2.0 (qualquer agente MCP)

/** Resumo de receita (economiza contexto do modelo nas listas). */
function brief(r, withAll = false) {
  if (!r || typeof r !== 'object') return r;
  const b = { id: r.id, codigo: r.code, titulo: r.title, url: r.url, status: r.status, categoria: r.category?.name || r.category || undefined, tempo_total_min: r.total_minutes || undefined, dificuldade: r.difficulty, nota: r.rating?.count ? `${r.rating.average} (${r.rating.count})` : undefined };
  if (withAll) Object.assign(b, { descricao: r.description, slug: r.slug });
  return JSON.parse(JSON.stringify(b));
}

const ROLE_RANK = { public: 0, user: 1, admin: 2 };
const rankOf = (user) => (!user ? 0 : user.role === 'admin' ? 2 : 1);
const visibleTools = (user) => TOOLS.filter((t) => ROLE_RANK[t[1]] <= rankOf(user));

class CallError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

/** Chamada interna à API REST com a mesma chave (mesmas permissões e validações). */
function apiCaller(req, correlationId = '') {
  const port = req.socket.localPort;
  const internal = `http://127.0.0.1:${port}`;
  const base = require('./config').baseUrl || `${req.protocol}://${req.get('host')}`;
  const call = async (method, path, body) => {
    const form = typeof FormData !== 'undefined' && body instanceof FormData;
    const res = await fetch(`${internal}/api/v1${path}`, {
      method,
      headers: { authorization: req.headers.authorization || '', accept: 'application/json', ...(correlationId ? { 'x-correlation-id': correlationId } : {}), ...(req.get('user-agent') ? { 'x-chef-mcp-user-agent': String(req.get('user-agent')).slice(0, 200) } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}) },
      body: form ? body : body ? JSON.stringify(body) : undefined,
    });
    const text = (await res.text()).split(internal).join(base); // links absolutos com o endereço público
    let data;
    try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 300) }; }
    if (!res.ok) throw Object.assign(new CallError(data?.error || `Erro ${res.status}`, res.status), { data });
    return data;
  };
  call.raw = call; // multipart (FormData) para /uploads
  return call;
}

// ---------------- JSON-RPC ----------------
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

function instructions() {
  const s = settings.all();
  return `Ferramentas do site de receitas "${s.siteName}". Use buscar_receitas para encontrar receitas e ver_receita para os detalhes; os links devolvidos podem ser mostrados à pessoa. `
    + 'Ao criar receitas, deixe como rascunho (status "draft") a menos que a pessoa peça para publicar; escreva em português do Brasil, com ingredientes um por linha (com quantidades) e passos curtos e numeráveis. '
    + 'Fotos e vídeos: informe um link (https://…) ou o arquivo em base64; links externos de imagem são baixados e otimizados pelo site; vídeos do YouTube/Vimeo/TikTok/Instagram ficam como link. '
    + 'Para fotos grátis, use buscar_fotos_gratis e depois usar_foto_gratis com o objeto "foto" escolhido. '
    + 'Para imagens geradas ou anexadas no ChatGPT, use as ferramentas "_arquivo" (definir_capa_arquivo, adicionar_foto_galeria_arquivo, definir_foto_passo_arquivo, definir_capas_lote) que recebem o arquivo direto; para lotes, comece por preparar_lote_imagens, gere UMA foto fiel por receita (sem montagens, sem texto ou marca na imagem) e envie com o título e a idempotency_key de cada item. '
    + 'Produção de capas por QUALQUER agente (motor 2.0, recomendado): descobrir_capacidades_fotograficas → obter_proxima_tarefa_fotografica (reserva, não consome limite) → autorizar_geracao_fotografica → gere UMA imagem com o prompt_geracao → entregar_fotografia (imagem + avaliação; devolve operacao_id e o servidor publica sozinho, mesmo se você desconectar) → consultar_trabalho_fotografico se quiser o resultado. Em dúvida: diagnosticar_producao_universal. '
    + 'Fluxo anterior (continua valendo): obter_status_producao_fotografica → solicitar_proxima_fotografia → gere UMA imagem → concluir_fotografia (arquivo + avaliação) na mesma resposta. Se a execução parar depois da geração, na mensagem seguinte chame obter_trabalho_fotografico_pendente e depois concluir_fotografia com a MESMA imagem (não gere outra). Em dúvida, diagnosticar_producao_fotografica. '
    + 'Envio de imagens por qualquer cliente (sem extensões de fornecedor): obter_capacidades_transferencia_imagens; receber_imagem_universal com fonte url ou base64 (até ~1 MB por chamada) ou, para arquivos maiores, iniciar_transferencia_imagem → enviar_fragmento_imagem (≤ 128 KiB, qualquer ordem) → finalizar_transferencia_imagem. O arquivo_id resultante é usado em concluir_fotografia_universal. Receber não publica nem consome autorização. '
    + 'Confirme antes de excluir. Erros vêm com mensagem em português explicando o motivo.';
}

async function handle(msg, req) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Requisição JSON-RPC inválida');
  const isNotification = msg.id === undefined || msg.id === null;
  const { method, params = {} } = msg;
  if (isNotification) return null; // notifications/initialized, notifications/cancelled… não têm resposta
  switch (method) {
    case 'initialize': {
      const asked = String(params?.protocolVersion || '');
      return rpcResult(msg.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'chef-receitas', title: `${settings.all().siteName} — receitas`, version: pkg.version },
        instructions: instructions(),
      });
    }
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      return rpcResult(msg.id, {
        // _meta vai junto (ex.: "openai/fileParams", que diz ao ChatGPT quais campos são arquivos)
        tools: visibleTools(req.user).map(([name, , title, description, inputSchema, annotations, , extra]) => ({ name, title, description, inputSchema, annotations: { title, ...annotations }, ...(extra?.meta ? { _meta: extra.meta } : {}) })),
      });
    case 'tools/call': {
      const tool = visibleTools(req.user).find((t) => t[0] === params?.name);
      if (!tool) {
        const exists = TOOLS.some((t) => t[0] === params?.name);
        return exists
          ? rpcResult(msg.id, { content: [{ type: 'text', text: req.user ? 'Esta ferramenta é só para administradores.' : 'Esta ferramenta exige uma chave de API (Painel → API).' }], isError: true })
          : rpcError(msg.id, -32602, `Ferramenta desconhecida: ${params?.name}`);
      }
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
      const log = require('./mcplog').start(params.name, req.user, args);
      for (const k of tool[4].required || []) {
        if (args[k] === undefined || args[k] === '') {
          log.end({ status: 'negado', http: 400, code: 'parametro_obrigatorio', message: `Falta o campo obrigatório "${k}"` });
          return rpcResult(msg.id, { content: [{ type: 'text', text: `Falta o campo obrigatório "${k}". (correlação ${log.id})` }], isError: true, _meta: { correlation_id: log.id } });
        }
      }
      try {
        const ctx = { user: req.user, correlationId: log.id, audit: (action, detail) => require('./auth').audit(req, action, detail) };
        let data = await tool[6](args, apiCaller(req, log.id), ctx);
        if (tool[7]?.structured && data && typeof data === 'object' && !Array.isArray(data)) data = { ...data, correlacao_id: log.id };
        log.end(data?.status === 'negado' || data?.status === 'erro'
          ? { status: data.status, http: data.codigo_http, code: data.codigo_erro || data.codigo || '', message: data.erro || data.mensagem || '' }
          : { status: 'ok', result: data });
        let text = JSON.stringify(data, null, 1);
        if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n… (resposta cortada; refine a busca ou use paginação)`;
        if (tool[7]?.structured) return rpcResult(msg.id, { content: [{ type: 'text', text }], structuredContent: data, isError: data?.status === 'erro', _meta: { correlation_id: log.id } });
        return rpcResult(msg.id, { content: [{ type: 'text', text }], isError: false, _meta: { correlation_id: log.id } });
      } catch (e) {
        // Erros da API e das validações têm mensagem em português; falhas inesperadas vão para o log
        const known = e instanceof CallError || (e && e.status && e.status < 500);
        log.end({ status: 'erro', http: e?.status || 500, code: e?.data?.codigo_erro || e?.code || (known ? '' : 'erro_interno'), message: e?.message || String(e), error: known ? null : e });
        return rpcResult(msg.id, { content: [{ type: 'text', text: `${known ? e.message : 'Erro interno ao executar a ferramenta'} (correlação ${log.id})` }], isError: true, _meta: { correlation_id: log.id } });
      }
    }
    case 'resources/list':
      return rpcResult(msg.id, { resources: [] });
    case 'prompts/list':
      return rpcResult(msg.id, { prompts: [] });
    default:
      return rpcError(msg.id, -32601, `Método não suportado: ${method}`);
  }
}

/** Rotas Express: POST /mcp (JSON-RPC); GET/DELETE → 405. */
function router() {
  const express = require('express');
  const r = express.Router();
  const { rateLimit } = require('./security');
  r.post('/', rateLimit('mcp', 240, 60e3), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Protege contra "DNS rebinding": navegador de outro site não pode falar com o MCP
    const origin = req.headers.origin;
    if (origin) {
      let ok = false;
      try { ok = new URL(origin).host === req.headers.host || /^https:\/\/((www\.)?claude\.(ai|com)|[a-z0-9-]+\.claude\.ai|(www\.)?chatgpt\.com|[a-z0-9-]+\.(chatgpt|openai)\.com|[a-z0-9-]+\.web-sandbox\.oaiusercontent\.com)$/.test(origin); } catch { /* inválida */ }
      if (!ok) return res.status(403).json(rpcError(null, -32600, 'Origem não permitida'));
    }
    const body = req.body;
    if (body === undefined || body === null || typeof body !== 'object') return res.status(400).json(rpcError(null, -32700, 'JSON inválido'));
    // Sem login: 401 com o endereço dos metadados OAuth (o cliente MCP abre o login do Chef sozinho)
    // ou, para quem preferir, a chave de API no cabeçalho / na URL
    if (!req.user) {
      const oauth = require('./oauth');
      res.setHeader('WWW-Authenticate', oauth.enabled() ? `Bearer resource_metadata="${oauth.resourceMetadataUrl(req)}"` : 'Bearer realm="chef"');
      return res.status(401).json(rpcError(Array.isArray(body) ? null : body.id, -32001, oauth.enabled() ? 'Faça login (OAuth) ou envie a chave de API: Authorization: Bearer <chave>' : 'Envie a chave de API: Authorization: Bearer <chave> (Painel → API)'));
    }
    if (Array.isArray(body)) {
      if (!body.length || body.length > 20) return res.status(400).json(rpcError(null, -32600, 'Lote vazio ou grande demais'));
      const out = (await Promise.all(body.map((m) => handle(m, req)))).filter(Boolean);
      return out.length ? res.json(out) : res.status(202).end();
    }
    const out = await handle(body, req);
    if (!out) return res.status(202).end(); // notificação: aceita, sem corpo
    res.json(out);
  });
  r.all('/', (req, res) => res.status(405).set('Allow', 'POST').json(rpcError(null, -32000, 'Use POST (Streamable HTTP, sem fluxo SSE)')));
  return r;
}

module.exports = { router, handle, TOOLS, PROTOCOL_VERSIONS, visibleTools };
