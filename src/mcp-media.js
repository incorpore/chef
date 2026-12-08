'use strict';
/**
 * Ferramentas MCP de mídia e gestão: fotos (capa, galeria, passos), vídeos, upload de arquivos (por link ou
 * base64), bancos de fotos grátis, categorias, produtos, comentários, ações em massa, configurações e SEO.
 * Tudo passa pela API REST (/api/v1) com a chave de quem chamou — mesmas regras do painel.
 */
const sec = require('./security');

const MAX_B64_MB = 20;
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const RO = { readOnlyHint: true, openWorldHint: false };
const W = (extra = {}) => ({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false, ...extra });
const DEL = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

// Campos para informar uma imagem/vídeo: link (https://… ou /uploads/…) OU o arquivo em base64
const media = (what) => ({
  url: str(`Link ${what} (https://… ou /uploads/… de um arquivo já enviado). Links externos são baixados para o site (otimizados), exceto vídeos do YouTube/Vimeo/TikTok/Instagram`),
  base64: str(`Ou o arquivo ${what} em base64 (até ${MAX_B64_MB} MB; aceita "data:image/jpeg;base64,…")`),
  nome_arquivo: str('Nome do arquivo (opcional, ex.: bolo.jpg)'),
});
const ref = { ref: str('ID, código ou slug da receita') };

const VIDEO_PLATFORM = /(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|instagram\.com)\//i;

/** Envia bytes para /api/v1/uploads (mesma validação/otimização do painel). */
async function uploadBuffer(call, buf, name = 'arquivo') {
  const mime = sec.sniffMime(buf.subarray(0, 16));
  if (!mime) throw bad('O conteúdo não é uma imagem ou vídeo válido (JPG, PNG, WebP, GIF, AVIF, MP4, WebM, MOV)');
  const fd = new FormData();
  fd.append('files', new Blob([buf], { type: mime }), String(name).replace(/[^\w.-]+/g, '_').slice(0, 80) || 'arquivo');
  const r = await call.raw('POST', '/uploads', fd);
  return r.files[0];
}

/** Resolve {url|base64} em um endereço do site (faz upload quando preciso). */
async function resolveMedia(call, a, { video = false } = {}) {
  if (a.base64) {
    const b64 = String(a.base64).replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    if (b64.length > MAX_B64_MB * 1.37 * 1024 * 1024) throw bad(`Arquivo grande demais (máx. ${MAX_B64_MB} MB por aqui; arquivos maiores, envie pelo painel)`);
    const f = await uploadBuffer(call, Buffer.from(b64, 'base64'), a.nome_arquivo);
    return f.url;
  }
  const url = String(a.url || '').trim();
  if (!url) throw bad('Informe "url" ou "base64"');
  if (/^\/uploads\/[\w.-]+$/.test(url)) return url;
  if (!/^https?:\/\//i.test(url)) throw bad('Link inválido (use https://… ou /uploads/…)');
  if (video && VIDEO_PLATFORM.test(url)) return url; // vídeo de plataforma: fica como link (o site incorpora)
  if (!video) return (await call('POST', '/uploads/from-url', { url })).url; // imagem: baixa com segurança e otimiza
  // vídeo em arquivo (mp4/webm/mov): baixa com a mesma proteção do importador e envia
  const { fetchLimited } = require('./importer');
  const r = await fetchLimited(url, { accept: 'video/*', maxBytes: 200 * 1024 * 1024 });
  return (await uploadBuffer(call, r.buffer, url.split('/').pop().split('?')[0] || 'video.mp4')).url;
}

const getRecipe = (call, r) => call('GET', `/recipes/${encodeURIComponent(r)}`);
const patch = (call, r, body) => call('PATCH', `/recipes/${encodeURIComponent(r)}`, body);
const mediaSummary = (r) => ({ id: r.id, codigo: r.code, titulo: r.title, url: r.url, capa: r.cover || '(capa ilustrada automática)', credito_capa: r.cover_credit || undefined, galeria: r.images.map((i, n) => ({ n: n + 1, url: i.url, legenda: i.caption || undefined })), video: r.video?.url || null, passos_com_foto: r.steps.map((s, n) => (s.image ? { passo: n + 1, url: s.image } : null)).filter(Boolean) });
const stepsBody = (r) => r.steps.map((s) => ({ text: s.text, group: s.group, image: s.image, timer: s.timer }));
const idx = (list, n, what) => {
  const i = Number(n) - 1;
  if (!Number.isInteger(i) || i < 0 || i >= list.length) throw bad(`${what} ${n} não existe (há ${list.length})`);
  return i;
};

const TOOLS = [
  // ---------------- arquivos ----------------
  ['enviar_arquivo', 'user', 'Enviar foto ou vídeo',
    'Envia uma imagem ou vídeo para o site (por link ou base64) e devolve o endereço /uploads/… para usar em receitas. Fotos viram WebP otimizado.',
    obj(media('da imagem ou vídeo')), W({ idempotentHint: false, openWorldHint: true }),
    async (a, call) => {
      if (a.base64 || !/\.(mp4|webm|mov|m4v)(\?|$)/i.test(a.url || '')) return { url: await resolveMedia(call, a) };
      return { url: await resolveMedia(call, a, { video: true }) };
    }],
  ['listar_arquivos', 'user', 'Listar arquivos enviados', 'Fotos e vídeos enviados ao site (os seus; admin vê todos), do mais novo para o mais antigo.',
    obj({ tipo: str('image ou video (opcional)', { enum: ['image', 'video'] }) }), RO,
    async (a, call) => (await call('GET', '/uploads')).items.filter((f) => !a.tipo || f.type === a.tipo).slice(0, 100)],
  ['excluir_arquivo', 'user', 'Excluir arquivo', 'Apaga um arquivo enviado (pelo ID de listar_arquivos). Receitas que usam o arquivo ficam sem ele.',
    obj({ id: int('ID do arquivo') }, ['id']), DEL, (a, call) => call('DELETE', `/uploads/${a.id}`)],

  // ---------------- mídia da receita ----------------
  ['ver_midia_da_receita', 'public', 'Ver fotos e vídeo da receita', 'Capa, galeria (numerada), vídeo e fotos dos passos de uma receita.',
    obj(ref, ['ref']), RO, async (a, call) => mediaSummary(await getRecipe(call, a.ref))],
  ['definir_capa', 'user', 'Definir/substituir capa', 'Coloca (ou troca) a foto de capa da receita. Pode informar crédito da foto.',
    obj({ ...ref, ...media('da foto'), credito: str('Crédito (ex.: "Foto: Ana Lima")'), credito_url: str('Link do crédito (https://)') }, ['ref']), W({ openWorldHint: true, destructiveHint: true }),
    async (a, call) => mediaSummary(await patch(call, a.ref, { cover: await resolveMedia(call, a), cover_credit: a.credito || '', cover_credit_url: a.credito_url || '' }))],
  ['remover_capa', 'user', 'Remover capa', 'Tira a foto de capa (a receita volta a usar a capa ilustrada automática).',
    obj(ref, ['ref']), DEL, async (a, call) => mediaSummary(await patch(call, a.ref, { cover: '', cover_credit: '', cover_credit_url: '' }))],
  ['adicionar_foto_galeria', 'user', 'Adicionar foto à galeria', 'Acrescenta uma foto à galeria da receita (opcionalmente numa posição).',
    obj({ ...ref, ...media('da foto'), legenda: str('Legenda (opcional)'), posicao: int('Posição na galeria (1 = primeira; padrão: no fim)', { minimum: 1 }) }, ['ref']), W({ idempotentHint: false, openWorldHint: true }),
    async (a, call) => {
      const r = await getRecipe(call, a.ref);
      const url = await resolveMedia(call, a);
      const list = r.images.map((i) => ({ url: i.url, caption: i.caption }));
      list.splice(a.posicao ? Math.min(a.posicao - 1, list.length) : list.length, 0, { url, caption: a.legenda || '' });
      return mediaSummary(await patch(call, a.ref, { images: list }));
    }],
  ['substituir_foto_galeria', 'user', 'Substituir foto da galeria', 'Troca a foto número N da galeria (e/ou a legenda).',
    obj({ ...ref, numero: int('Número da foto na galeria (veja ver_midia_da_receita)', { minimum: 1 }), ...media('da nova foto'), legenda: str('Nova legenda (opcional)') }, ['ref', 'numero']), W({ openWorldHint: true, destructiveHint: true }),
    async (a, call) => {
      const r = await getRecipe(call, a.ref);
      const list = r.images.map((i) => ({ url: i.url, caption: i.caption }));
      const i = idx(list, a.numero, 'Foto');
      if (a.url || a.base64) list[i].url = await resolveMedia(call, a);
      if (a.legenda !== undefined) list[i].caption = a.legenda;
      return mediaSummary(await patch(call, a.ref, { images: list }));
    }],
  ['remover_foto_galeria', 'user', 'Remover foto da galeria', 'Tira a foto número N da galeria (o arquivo continua guardado).',
    obj({ ...ref, numero: int('Número da foto', { minimum: 1 }) }, ['ref', 'numero']), DEL,
    async (a, call) => {
      const r = await getRecipe(call, a.ref);
      const list = r.images.map((i) => ({ url: i.url, caption: i.caption }));
      list.splice(idx(list, a.numero, 'Foto'), 1);
      return mediaSummary(await patch(call, a.ref, { images: list }));
    }],
  ['definir_video', 'user', 'Definir/substituir vídeo', 'Coloca o vídeo da receita: link do YouTube, Vimeo, TikTok ou Instagram (incorporado), link de arquivo MP4/WebM (baixado para o site) ou base64.',
    obj({ ...ref, ...media('do vídeo') }, ['ref']), W({ openWorldHint: true, destructiveHint: true }),
    async (a, call) => mediaSummary(await patch(call, a.ref, { video: await resolveMedia(call, a, { video: true }) }))],
  ['remover_video', 'user', 'Remover vídeo', 'Tira o vídeo da receita.', obj(ref, ['ref']), DEL,
    async (a, call) => mediaSummary(await patch(call, a.ref, { video: '' }))],
  ['definir_foto_do_passo', 'user', 'Foto de um passo', 'Coloca (ou troca) a foto de um passo do modo de preparo.',
    obj({ ...ref, passo: int('Número do passo (1 = primeiro)', { minimum: 1 }), ...media('da foto') }, ['ref', 'passo']), W({ openWorldHint: true, destructiveHint: true }),
    async (a, call) => {
      const r = await getRecipe(call, a.ref);
      const steps = stepsBody(r);
      steps[idx(steps, a.passo, 'Passo')].image = await resolveMedia(call, a);
      return mediaSummary(await patch(call, a.ref, { steps }));
    }],
  ['remover_foto_do_passo', 'user', 'Remover foto de um passo', 'Tira a foto de um passo.', obj({ ...ref, passo: int('Número do passo', { minimum: 1 }) }, ['ref', 'passo']), DEL,
    async (a, call) => {
      const r = await getRecipe(call, a.ref);
      const steps = stepsBody(r);
      steps[idx(steps, a.passo, 'Passo')].image = '';
      return mediaSummary(await patch(call, a.ref, { steps }));
    }],

  // ---------------- bancos de fotos grátis ----------------
  ['buscar_fotos_gratis', 'user', 'Buscar fotos grátis', 'Busca fotos de uso comercial liberado (Pexels, Pixabay, Unsplash) para uma receita. Devolve opções numeradas; use usar_foto_gratis com a escolhida.',
    obj({ q: str('O que buscar (ex.: nome do prato; é traduzido para inglês)') }, ['q']), { ...RO, openWorldHint: true },
    async (a, call) => {
      const r = await call('GET', `/fotos/buscar?q=${encodeURIComponent(a.q)}`);
      return { busca_em_ingles: r.query, fotos: r.items.map((p, n) => ({ n: n + 1, banco: p.provider, autor: p.author, descricao: p.alt, combina: p.score >= 2, miniatura: p.thumb, foto: p })) };
    }],
  ['usar_foto_gratis', 'user', 'Usar foto grátis como capa', 'Usa uma foto de buscar_fotos_gratis como capa da receita, com o crédito do fotógrafo (Unsplash fica no servidor deles, como exigem as regras).',
    obj({ ...ref, foto: { type: 'object', description: 'O objeto "foto" devolvido por buscar_fotos_gratis' } }, ['ref', 'foto']), W({ openWorldHint: true, destructiveHint: true }),
    async (a, call) => {
      const d = await call('POST', '/fotos/baixar', { photo: a.foto });
      return mediaSummary(await patch(call, a.ref, { cover: d.url, cover_credit: d.credit, cover_credit_url: d.creditUrl }));
    }],

  // ---------------- receitas: mais ações ----------------
  ['duplicar_receita', 'user', 'Duplicar receita', 'Cria uma cópia da receita como rascunho.', obj(ref, ['ref']), W({ idempotentHint: false }),
    async (a, call) => { const r = await call('POST', `/recipes/${encodeURIComponent(a.ref)}/duplicate`); return { id: r.id, codigo: r.code, titulo: r.title, status: r.status, url: r.url }; }],
  ['receitas_em_massa', 'user', 'Ações em massa nas receitas', 'Publica, despublica, exclui, muda categoria ou destaca várias receitas de uma vez (autor: só as suas). Confirme antes de excluir.',
    obj({ ids: { type: 'array', items: { type: 'integer' }, description: 'IDs das receitas' }, acao: str('publish, draft, delete, category, feature ou unfeature', { enum: ['publish', 'draft', 'delete', 'category', 'feature', 'unfeature'] }), categoria_id: int('ID da categoria (acao=category)') }, ['ids', 'acao']),
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    (a, call) => call('POST', '/recipes/bulk', { ids: a.ids, action: a.acao, value: a.categoria_id })],
  ['excluir_comentario', 'user', 'Excluir comentário', 'Apaga um comentário (das suas receitas; admin: qualquer um).', obj({ id: int('ID do comentário') }, ['id']), DEL,
    (a, call) => call('DELETE', `/comments/${a.id}`)],

  // ---------------- categorias (admin) ----------------
  ['criar_categoria', 'admin', 'Criar categoria', 'Cria uma categoria (o ícone é escolhido sozinho se não for informado).',
    obj({ nome: str('Nome'), icone: str('Emoji (opcional)'), descricao: str('Texto da página da categoria (bom para o Google)'), posicao: int('Ordem no menu') }, ['nome']), W({ idempotentHint: false }),
    (a, call) => call('POST', '/categories', { name: a.nome, icon: a.icone, description: a.descricao, position: a.posicao })],
  ['atualizar_categoria', 'admin', 'Atualizar categoria', 'Muda nome, ícone, descrição ou ordem de uma categoria.',
    obj({ id: int('ID da categoria (veja listar_categorias)'), nome: str('Nome'), icone: str('Emoji'), descricao: str('Descrição'), posicao: int('Ordem') }, ['id']), W({ destructiveHint: true }),
    (a, call) => call('PUT', `/categories/${a.id}`, JSON.parse(JSON.stringify({ name: a.nome, icon: a.icone, description: a.descricao, position: a.posicao })))],
  ['excluir_categoria', 'admin', 'Excluir categoria', 'Apaga uma categoria (as receitas ficam sem categoria). Confirme antes.', obj({ id: int('ID da categoria') }, ['id']), DEL,
    (a, call) => call('DELETE', `/categories/${a.id}`)],

  // ---------------- produtos de afiliado ----------------
  ['listar_produtos', 'user', 'Listar produtos de afiliado', 'Produtos cadastrados (loja, preço, utensílio, cliques, status da atualização).',
    obj({ loja: str('amazon, shopee ou mercadolivre (opcional)', { enum: ['amazon', 'shopee', 'mercadolivre', 'outra'] }), q: str('Filtrar pelo nome (opcional)') }), RO,
    async (a, call) => (await call('GET', '/products')).items
      .filter((p) => (!a.loja || p.store === a.loja) && (!a.q || p.title.toLowerCase().includes(String(a.q).toLowerCase())))
      .slice(0, 100).map((p) => ({ id: p.id, titulo: p.title, loja: p.store, preco: p.price, utensilio: p.utensil || undefined, cozinha: p.category === 'cozinha' || undefined, ativo: !!p.active, cliques: p.clicks, erro_atualizacao: p.refresh_error || undefined }))],
  ['atualizar_produto', 'admin', 'Atualizar produto', 'Muda título, preço, selo, utensílio, palavras-chave, imagem ou ativa/desativa um produto.',
    obj({ id: int('ID do produto'), titulo: str('Título'), preco: str('Preço (texto, ex.: R$ 89,90)'), selo: str('Selo'), utensilio: str('Utensílio (ex.: liquidificador, forma:25)'), palavras_chave: str('Palavras dos ingredientes, separadas por vírgula'), imagem: str('URL da imagem (https://)'), ativo: { type: 'boolean', description: 'Ativo no site' }, cozinha: { type: 'boolean', description: 'Mostrar na vitrine geral de cozinha' } }, ['id']), W({ destructiveHint: true }),
    async (a, call) => {
      const cur = await call('GET', `/products/${a.id}`);
      const body = JSON.parse(JSON.stringify({ ...cur, title: a.titulo, price: a.preco, badge: a.selo, utensil: a.utensilio, keywords: a.palavras_chave, image: a.imagem, active: a.ativo, category: a.cozinha === undefined ? undefined : a.cozinha ? 'cozinha' : '' }));
      for (const k of Object.keys(body)) if (body[k] === null) delete body[k];
      const p = await call('PUT', `/products/${a.id}`, body);
      return { id: p.id, titulo: p.title, preco: p.price, ativo: !!p.active, utensilio: p.utensil };
    }],
  ['atualizar_preco_produto', 'admin', 'Atualizar preço agora', 'Busca agora preço, estoque e link do produto na loja.', obj({ id: int('ID do produto') }, ['id']), W({ openWorldHint: true, destructiveHint: true }),
    async (a, call) => { const p = await call('POST', `/products/${a.id}/refresh`); return { id: p.id, titulo: p.title, preco: p.price, disponivel: !!p.available, erro: p.refresh_error || undefined }; }],
  ['excluir_produto', 'admin', 'Excluir produto', 'Apaga um produto de afiliado.', obj({ id: int('ID do produto') }, ['id']), DEL,
    (a, call) => call('DELETE', `/products/${a.id}`)],

  // ---------------- configurações e SEO (admin) ----------------
  ['ver_configuracoes', 'admin', 'Ver configurações', 'Configurações do site (nome, cores, textos, IDs de medição, afiliados, automações).', obj({}), RO,
    (a, call) => call('GET', '/settings')],
  ['alterar_configuracoes', 'admin', 'Alterar configurações', 'Altera configurações do site. Envie só as chaves que mudam (veja ver_configuracoes para os nomes). Os formatos são validados.',
    obj({ valores: { type: 'object', description: 'Ex.: {"tagline": "Receitas de verdade", "productRefreshHours": 12}' } }, ['valores']), W({ destructiveHint: true }),
    async (a, call) => { const s = await call('PUT', '/settings', a.valores || {}); return Object.fromEntries(Object.keys(a.valores || {}).map((k) => [k, s[k]])); }],
  ['seo_automatico', 'admin', 'SEO automático', 'Vê o histórico, simula ou aplica o ajuste automático de título/descrição SEO pelas oportunidades do Google.',
    obj({ acao: str('ver (padrão), simular ou aplicar', { enum: ['ver', 'simular', 'aplicar'] }) }), { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (a, call) => {
      if (!a.acao || a.acao === 'ver') { const s = await call('GET', '/seo/auto'); return { ligado: s.enabled, ultima_rodada: s.lastRun, alteracoes: s.items.slice(0, 20).map((c) => ({ id: c.id, receita: c.recipe_title, busca: c.query, antes: c.old_title, depois: c.new_title, desfeita: !!c.reverted })) }; }
      const r = await call('POST', '/seo/auto/run', { dryRun: a.acao === 'simular' });
      return { [a.acao === 'simular' ? 'mudaria' : 'mudou']: r.changed.map((c) => ({ receita: c.recipeTitle, busca: c.query, titulo: c.newTitle, descricao: c.newDesc })), puladas: r.skipped.length };
    }],
];

module.exports = { TOOLS, resolveMedia, MAX_B64_MB };
