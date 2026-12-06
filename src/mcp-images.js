'use strict';
/**
 * Imagens do ChatGPT → Chef (MCP, arquivos nativos "openai/fileParams").
 * Todas usam o receive() de mcp-files.js (o mesmo validado no teste real), depois:
 *   imagepipe.processImage (redimensiona sem deformar, marca-d'água, WebP) → duplicidade (SHA-256 + dHash) →
 *   imagepipe.store (uploads + media_files) → PATCH da receita pela API REST (mesmas permissões) →
 *   leitura de confirmação → resultado estruturado.
 * Idempotência: idempotency_key (por pessoa + ferramenta) devolve o mesmo resultado sem refazer.
 * Concorrência: uma receita por vez (trava em memória) e no máximo 2 imagens processadas ao mesmo tempo.
 * URLs temporárias nunca são gravadas nem registradas; só a URL definitiva /uploads/….
 */
const crypto = require('node:crypto');
const db = require('./db');
const u = require('./util');
const pipe = require('./imagepipe');

const { OPENAI_FILE, receive } = require('./mcp-files');

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description, def) => ({ type: 'boolean', description, ...(def !== undefined ? { default: def } : {}) });
const bad = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const FILE_SCHEMA = (props, required) => ({ type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: props, required });
const FILE_REF = { $ref: '#/$defs/OpenAIFile' };
const COMMON = {
  aplicar_marca_dagua: bool('Aplicar a marca-d\'água do site (padrão: sim, se estiver ligada no painel)', true),
  idempotency_key: str('Chave única desta operação (repetir a chamada com a mesma chave não duplica nada)'),
};
const WRITE_FILE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// ---------------- utilidades ----------------
const norm = (s) => u.stripAccents(String(s || '')).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const TITLE_STOP = new Set(['de', 'da', 'do', 'das', 'dos', 'com', 'e', 'a', 'o', 'em', 'na', 'no', 'receita', 'facil', 'caseiro', 'caseira', 'simples', 'rapido', 'rapida', 'tradicional', 'perfeito', 'perfeita', 'delicioso', 'deliciosa']);
const titleKey = (t) => norm(t).replace(/\b\d+\b/g, ' ').split(' ').filter((w) => w && !TITLE_STOP.has(w)).sort().join(' ');
const ingSet = (ings) => new Set((ings || []).flatMap((i) => norm(typeof i === 'string' ? i : i.name).split(' ')).filter((w) => w.length > 3));
const jaccard = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };

/** Títulos combinam? (aceita o nome da receita ou variação com as mesmas palavras principais) */
function titleMatches(given, real) {
  const g = titleKey(given);
  const r = titleKey(real);
  if (!g) return false;
  if (g === r) return true;
  const gw = new Set(g.split(' '));
  const rw = r.split(' ');
  return rw.length > 0 && rw.every((w) => gw.has(w));
}

/** Possíveis duplicidades de receita: mesmo título normalizado ou ingredientes muito parecidos com título parecido. */
function recipeDuplicates(recipe, all) {
  const k = titleKey(recipe.title);
  const ings = ingSet(recipe.ingredients);
  const out = [];
  for (const o of all) {
    if (o.id === recipe.id) continue;
    const ok = titleKey(o.title);
    const sameTitle = ok === k;
    const tw = new Set(k.split(' '));
    const overlap = ok.split(' ').filter((w) => tw.has(w)).length / Math.max(1, Math.max(tw.size, ok.split(' ').length));
    const sim = jaccard(ings, ingSet(u.safeJson(o.ingredients, [])));
    if (sameTitle || (overlap >= 0.5 && sim >= 0.8)) out.push({ codigo: o.code, titulo: o.title, tem_capa: !!o.cover, motivo: sameTitle ? (sim >= 0.8 ? 'mesmo título e ingredientes' : 'mesmo título (pode ser outra versão)') : 'ingredientes quase iguais' });
  }
  return out;
}
const allRecipesLite = () => db.get().prepare('SELECT id, code, title, cover, ingredients, status, author_id FROM recipes').all();

// idempotência
const idemId = (ctx, tool, key) => crypto.createHash('sha256').update(`${ctx.user?.id}|${tool}|${key}`).digest('hex');
function idemGet(ctx, tool, key) {
  if (!key) return null;
  const row = db.get().prepare('SELECT result FROM mcp_idempotency WHERE key = ?').get(idemId(ctx, tool, String(key).slice(0, 200)));
  return row ? { ...JSON.parse(row.result), idempotente: true } : null;
}
function idemSet(ctx, tool, key, result) {
  if (!key) return;
  db.get().prepare("DELETE FROM mcp_idempotency WHERE created_at < datetime('now', '-14 days')").run();
  db.get().prepare('INSERT OR REPLACE INTO mcp_idempotency (key, user_id, tool, result) VALUES (?, ?, ?, ?)').run(idemId(ctx, tool, String(key).slice(0, 200)), ctx.user?.id || null, tool, JSON.stringify(result));
}

// concorrência
const locks = new Set();
let running = 0;
const queue = [];
async function slot(fn) {
  if (running >= 2) await new Promise((r) => queue.push(r));
  running++;
  try { return await fn(); } finally { running--; queue.shift()?.(); }
}
async function withRecipeLock(id, fn) {
  if (locks.has(id)) throw bad('Esta receita já está recebendo uma imagem agora; tente de novo em instantes', 409);
  locks.add(id);
  try { return await fn(); } finally { locks.delete(id); }
}

/** Recebe + processa + checa duplicidade + grava. Devolve { stored, processed, file, avisos }. */
async function ingest(ctx, arquivo, { watermark = true, recipeId = null, allowDuplicate = false, usage = '' } = {}) {
  return slot(async () => {
    const t0 = Date.now();
    const file = await receive(arquivo);
    const processed = await pipe.processImage(file.buffer, { watermark: watermark !== false });
    const dup = pipe.duplicates(processed, { excludeRecipeId: recipeId });
    const avisos = [];
    const usedElsewhere = dup.exact.filter((d) => d.recipe_id);
    if (usedElsewhere.length && !allowDuplicate) {
      const d = usedElsewhere[0];
      throw bad(`Esta mesma imagem já foi usada na receita ${d.code ? `#${d.code} "${d.title}"` : d.recipe_id}. Gere uma foto própria para esta receita (ou use permitir_duplicada).`, 409, { duplicada: { codigo: d.code, url: d.url } });
    }
    for (const s of dup.similar.filter((x) => x.recipe_id)) avisos.push(`Imagem muito parecida com a da receita #${s.code} "${s.title}" (diferença ${s.distance}/64). Confira se é a foto certa.`);
    const stored = pipe.store(processed, { userId: ctx.user?.id, source: 'chatgpt', name: file.name });
    if (recipeId) db.get().prepare('UPDATE media_files SET recipe_id = ?, usage = ? WHERE id = ?').run(recipeId, usage, stored.id);
    return {
      stored, processed, file, avisos,
      info: { url: stored.url, media_id: stored.id, largura: processed.width, altura: processed.height, tamanho_bytes: processed.size, sha256_original: processed.sha256Original, sha256_final: processed.sha256Final, marca_dagua: processed.watermarked, recebido: { nome: file.name, mime_type: file.mime, tamanho_bytes: file.size, largura: file.width, altura: file.height, origem: `openai/fileParams via ${file.host}` }, tempo_ms: Date.now() - t0 },
    };
  });
}

/** Marca o item do lote (se a receita estiver em algum lote ativo). */
function batchMark(recipeId, status, url = '', error = '', batchId = null) {
  db.get().prepare(`UPDATE image_batch_items SET status = ?, url = ?, error = ?, updated_at = datetime('now')
    WHERE recipe_id = ? AND (? IS NULL OR batch_id = ?) AND status != 'concluida'`).run(status, url, String(error).slice(0, 300), recipeId, batchId, batchId);
}

const getRecipe = (call, ref) => call('GET', `/recipes/${encodeURIComponent(ref)}`);

/** Núcleo de "capa": valida, recebe, grava, associa, confirma. */
async function setCover(ctx, call, a, { batchId = null, tool = 'definir_capa_arquivo' } = {}) {
  const cached = idemGet(ctx, tool, a.idempotency_key);
  if (cached) return cached;
  const r = await getRecipe(call, a.ref);
  if (a.titulo && !titleMatches(a.titulo, r.title)) throw bad(`O título informado ("${a.titulo}") não confere com a receita #${r.code} "${r.title}". Nada foi gravado.`, 409);
  return withRecipeLock(r.id, async () => {
    if (r.cover && !a.substituir_existente) {
      batchMark(r.id, 'ja_tinha_capa', r.cover, '', batchId);
      throw bad(`A receita #${r.code} já tem capa. Para trocar, envie substituir_existente: true (só com autorização da pessoa).`, 409, { status_item: 'ja_tinha_capa' });
    }
    let got;
    try {
      got = await ingest(ctx, a.arquivo, { watermark: a.aplicar_marca_dagua, recipeId: r.id, allowDuplicate: a.permitir_duplicada, usage: 'capa' });
    } catch (e) {
      batchMark(r.id, e.status === 409 ? 'duplicada' : 'falhou', '', e.message, batchId);
      throw e;
    }
    await call('PATCH', `/recipes/${r.id}`, { cover: got.stored.url, cover_credit: a.credito || '', cover_credit_url: '' });
    const after = await getRecipe(call, r.id); // confirma no banco
    const ok = after.cover === got.stored.url;
    batchMark(r.id, ok ? 'concluida' : 'falhou', got.stored.url, ok ? '' : 'não confirmou', batchId);
    ctx.audit?.('mcp.capa.arquivo', `#${r.code} ${got.processed.sha256Original.slice(0, 16)}`);
    const result = { status: ok ? 'ok' : 'erro', receita: { id: r.id, codigo: r.code, titulo: r.title, url: after.url }, capa: got.stored.url, substituiu: !!r.cover, confirmado: ok, ...got.info, avisos: got.avisos };
    if (ok) idemSet(ctx, tool, a.idempotency_key, result);
    return result;
  });
}

const wrap = (fn) => async (a, call, ctx) => {
  try { return await fn(a, call, ctx); } catch (e) {
    return { status: 'erro', erro: e.message, codigo: e.status || 500, ...(e.duplicada ? { duplicada: e.duplicada } : {}), ...(e.status_item ? { status_item: e.status_item } : {}) };
  }
};
const FP = (fields) => ({ meta: { 'openai/fileParams': fields }, structured: true });

// ---------------- busca e lotes ----------------
function noPhotoQuery(ctx, { categoria, status = 'published', ordem = 'popular' }) {
  const where = ["(r.cover IS NULL OR r.cover = '')"];
  const params = [];
  if (status !== 'any') { where.push('r.status = ?'); params.push(status === 'draft' ? 'draft' : 'published'); }
  if (categoria) { where.push('(c.slug = ? OR c.name = ? COLLATE NOCASE)'); params.push(categoria, categoria); }
  if (ctx.user?.role !== 'admin') { where.push('r.author_id = ?'); params.push(ctx.user?.id || 0); }
  const order = { popular: 'r.views DESC, r.id', recent: 'COALESCE(r.published_at, r.created_at) DESC', title: 'r.title COLLATE NOCASE', random: 'random()' }[ordem] || 'r.views DESC, r.id';
  return db.get().prepare(`SELECT r.id, r.code, r.title, r.status, r.views, r.ingredients, c.name AS category FROM recipes r LEFT JOIN categories c ON c.id = r.category_id WHERE ${where.join(' AND ')} ORDER BY ${order}`).all(...params);
}
const reservedIds = () => new Set(db.get().prepare("SELECT i.recipe_id FROM image_batch_items i JOIN image_batches b ON b.id = i.batch_id WHERE i.status = 'pendente' AND b.expires_at > datetime('now')").all().map((x) => x.recipe_id));

function searchNoPhoto(ctx, a) {
  const all = allRecipesLite();
  const reserved = a.excluir_reservadas === false ? new Set() : reservedIds();
  const rows = noPhotoQuery(ctx, a);
  const out = [];
  const seenGroups = new Set();
  let skippedDup = 0;
  let skippedRes = 0;
  for (const r of rows) {
    if (reserved.has(r.id)) { skippedRes++; continue; }
    const dups = recipeDuplicates({ id: r.id, title: r.title, ingredients: u.safeJson(r.ingredients, []) }, all);
    const group = titleKey(r.title);
    if (a.excluir_duplicadas !== false && dups.length && (seenGroups.has(group) || dups.some((d) => d.tem_capa && d.motivo !== 'mesmo título (pode ser outra versão)'))) { skippedDup++; continue; }
    seenGroups.add(group);
    out.push({ id: r.id, codigo: r.code, titulo: r.title, categoria: r.category || null, status: r.status, visualizacoes: r.views, possiveis_duplicidades: dups.slice(0, 5) });
  }
  const per = Math.min(50, Math.max(1, a.quantidade || 10));
  const page = Math.max(1, a.pagina || 1);
  return { total: out.length, pagina: page, paginas: Math.max(1, Math.ceil(out.length / per)), puladas_por_duplicidade: skippedDup, puladas_reservadas: skippedRes, receitas: out.slice((page - 1) * per, page * per) };
}

function batchSummary(id) {
  const d = db.get();
  const b = d.prepare('SELECT * FROM image_batches WHERE id = ?').get(id);
  if (!b) throw bad('Lote não encontrado', 404);
  const items = d.prepare('SELECT i.*, r.code, r.title, r.cover FROM image_batch_items i JOIN recipes r ON r.id = i.recipe_id WHERE i.batch_id = ? ORDER BY i.position').all(id);
  const count = (s) => items.filter((i) => i.status === s).length;
  return {
    lote_id: id, criado_em: b.created_at, reserva_ate: b.expires_at,
    total: items.length, pendentes: count('pendente'), concluidas: count('concluida'), falhas: count('falhou'), duplicadas: count('duplicada'), ja_tinham_capa: count('ja_tinha_capa'),
    receitas: items.map((i) => ({ codigo: i.code, titulo: i.title, status: i.status, url: i.url || (i.status === 'concluida' ? i.cover : '') || null, erro: i.error || undefined, idempotency_key: `${id}:${i.code}` })),
  };
}

const TOOLS = [
  ['enviar_arquivo_nativo', 'user', 'Enviar imagem do ChatGPT para o Chef',
    'Recebe uma imagem do ChatGPT (gerada, anexada ou da biblioteca) pelo envio nativo de arquivos, aplica a marca-d\'água, converte para WebP e guarda no site. Devolve a URL definitiva e o ID da mídia (para usar depois em receitas).',
    FILE_SCHEMA({ arquivo: FILE_REF, ...COMMON }, ['arquivo']), { ...WRITE_FILE, destructiveHint: false },
    wrap(async (a, call, ctx) => {
      const cached = idemGet(ctx, 'enviar_arquivo_nativo', a.idempotency_key);
      if (cached) return cached;
      const got = await ingest(ctx, a.arquivo, { watermark: a.aplicar_marca_dagua, allowDuplicate: true });
      ctx.audit?.('mcp.arquivo.enviar', got.processed.sha256Original.slice(0, 16));
      const result = { status: 'ok', ...got.info, avisos: got.avisos };
      idemSet(ctx, 'enviar_arquivo_nativo', a.idempotency_key, result);
      return result;
    }), FP(['arquivo'])],

  ['definir_capa_arquivo', 'user', 'Definir capa com arquivo do ChatGPT',
    'Recebe uma imagem gerada ou selecionada no ChatGPT e coloca como capa da receita indicada (marca-d\'água + WebP). Não troca uma capa existente sem substituir_existente: true. Recusa a mesma imagem já usada em outra receita.',
    FILE_SCHEMA({ ref: str('Código, ID ou slug da receita'), arquivo: FILE_REF, titulo: str('Título da receita (opcional, para conferência: se não bater, nada é gravado)'), substituir_existente: bool('Trocar a capa se já existir (só com autorização da pessoa)', false), permitir_duplicada: bool('Aceitar imagem idêntica já usada em outra receita', false), credito: str('Crédito da foto (opcional)'), ...COMMON }, ['ref', 'arquivo']),
    WRITE_FILE, wrap((a, call, ctx) => setCover(ctx, call, a)), FP(['arquivo'])],

  ['adicionar_foto_galeria_arquivo', 'user', 'Adicionar foto do ChatGPT à galeria',
    'Recebe uma imagem do ChatGPT e acrescenta à galeria da receita (marca-d\'água + WebP).',
    FILE_SCHEMA({ ref: str('Código, ID ou slug da receita'), arquivo: FILE_REF, legenda: str('Legenda (opcional)'), posicao: int('Posição (1 = primeira; padrão: no fim)', { minimum: 1 }), titulo: str('Título da receita para conferência (opcional)'), ...COMMON }, ['ref', 'arquivo']),
    { ...WRITE_FILE, destructiveHint: false },
    wrap(async (a, call, ctx) => {
      const cached = idemGet(ctx, 'adicionar_foto_galeria_arquivo', a.idempotency_key);
      if (cached) return cached;
      const r = await getRecipe(call, a.ref);
      if (a.titulo && !titleMatches(a.titulo, r.title)) throw bad(`O título informado não confere com a receita #${r.code} "${r.title}". Nada foi gravado.`, 409);
      return withRecipeLock(r.id, async () => {
        const got = await ingest(ctx, a.arquivo, { watermark: a.aplicar_marca_dagua, recipeId: r.id, allowDuplicate: a.permitir_duplicada, usage: 'galeria' });
        const list = r.images.map((i) => ({ url: i.url, caption: i.caption }));
        list.splice(a.posicao ? Math.min(a.posicao - 1, list.length) : list.length, 0, { url: got.stored.url, caption: a.legenda || '' });
        await call('PATCH', `/recipes/${r.id}`, { images: list });
        const after = await getRecipe(call, r.id);
        const ok = after.images.some((i) => i.url === got.stored.url);
        ctx.audit?.('mcp.galeria.arquivo', `#${r.code}`);
        const result = { status: ok ? 'ok' : 'erro', receita: { codigo: r.code, titulo: r.title, url: after.url }, galeria: after.images.map((i, n) => ({ n: n + 1, url: i.url, legenda: i.caption || undefined })), confirmado: ok, ...got.info, avisos: got.avisos };
        if (ok) idemSet(ctx, 'adicionar_foto_galeria_arquivo', a.idempotency_key, result);
        return result;
      });
    }), FP(['arquivo'])],

  ['definir_foto_passo_arquivo', 'user', 'Foto de um passo com arquivo do ChatGPT',
    'Recebe uma imagem do ChatGPT e coloca como foto de um passo do modo de preparo. Não troca uma foto existente sem substituir_existente: true.',
    FILE_SCHEMA({ ref: str('Código, ID ou slug da receita'), passo: int('Número do passo (1 = primeiro)', { minimum: 1 }), arquivo: FILE_REF, substituir_existente: bool('Trocar a foto do passo se já existir', false), titulo: str('Título da receita para conferência (opcional)'), ...COMMON }, ['ref', 'passo', 'arquivo']),
    WRITE_FILE,
    wrap(async (a, call, ctx) => {
      const cached = idemGet(ctx, 'definir_foto_passo_arquivo', a.idempotency_key);
      if (cached) return cached;
      const r = await getRecipe(call, a.ref);
      if (a.titulo && !titleMatches(a.titulo, r.title)) throw bad(`O título informado não confere com a receita #${r.code} "${r.title}". Nada foi gravado.`, 409);
      const i = Number(a.passo) - 1;
      if (!Number.isInteger(i) || i < 0 || i >= r.steps.length) throw bad(`Passo ${a.passo} não existe (a receita tem ${r.steps.length})`);
      if (r.steps[i].image && !a.substituir_existente) throw bad(`O passo ${a.passo} já tem foto. Para trocar, envie substituir_existente: true.`, 409);
      return withRecipeLock(r.id, async () => {
        const got = await ingest(ctx, a.arquivo, { watermark: a.aplicar_marca_dagua, recipeId: r.id, allowDuplicate: a.permitir_duplicada, usage: `passo ${a.passo}` });
        const steps = r.steps.map((st) => ({ text: st.text, group: st.group, image: st.image, timer: st.timer }));
        steps[i].image = got.stored.url;
        await call('PATCH', `/recipes/${r.id}`, { steps });
        const after = await getRecipe(call, r.id);
        const ok = after.steps[i]?.image === got.stored.url;
        ctx.audit?.('mcp.passo.arquivo', `#${r.code} passo ${a.passo}`);
        const result = { status: ok ? 'ok' : 'erro', receita: { codigo: r.code, titulo: r.title, url: after.url }, passo: a.passo, foto: got.stored.url, confirmado: ok, ...got.info, avisos: got.avisos };
        if (ok) idemSet(ctx, 'definir_foto_passo_arquivo', a.idempotency_key, result);
        return result;
      });
    }), FP(['arquivo'])],

  ['buscar_receitas_sem_foto', 'user', 'Buscar receitas sem foto',
    'Lista receitas sem capa (autor: só as suas), com filtros. Por padrão pula as já reservadas em outro lote e as possíveis duplicadas (mesmo título/ingredientes de outra receita), mostrando as suspeitas para avaliação. Não exclui nada.',
    { type: 'object', properties: { categoria: str('Slug ou nome da categoria'), status: str('published (padrão), draft ou any', { enum: ['published', 'draft', 'any'] }), quantidade: int('Itens por página (até 50)', { minimum: 1, maximum: 50 }), pagina: int('Página', { minimum: 1 }), ordem: str('popular (padrão), recent, title ou random', { enum: ['popular', 'recent', 'title', 'random'] }), excluir_duplicadas: bool('Pular possíveis duplicadas', true), excluir_reservadas: bool('Pular receitas reservadas em outro lote', true) }, additionalProperties: false },
    READ, wrap(async (a, call, ctx) => searchNoPhoto(ctx, a)), { structured: true }],

  ['preparar_lote_imagens', 'user', 'Preparar lote de imagens',
    'Reserva um lote de receitas sem foto (24 h) e devolve, para cada uma, os dados completos para criar uma foto fiel: ingredientes, modo de preparo, dicas, restrições e possíveis duplicidades, com a chave de idempotência de cada item. Gere UMA foto por receita (nunca montagem com vários pratos) e envie com definir_capa_arquivo (titulo + idempotency_key) ou definir_capas_lote.',
    { type: 'object', properties: { quantidade: int('Quantas receitas (1 a 10; padrão 5)', { minimum: 1, maximum: 10 }), codigos: { type: 'array', items: { type: 'string' }, description: 'Códigos específicos (opcional; senão escolhe pela busca)' }, categoria: str('Slug ou nome da categoria'), status: str('published (padrão), draft ou any', { enum: ['published', 'draft', 'any'] }), ordem: str('popular (padrão), recent, title ou random', { enum: ['popular', 'recent', 'title', 'random'] }) }, additionalProperties: false },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    wrap(async (a, call, ctx) => {
      const n = Math.min(10, Math.max(1, a.quantidade || 5));
      let picks;
      if (Array.isArray(a.codigos) && a.codigos.length) {
        const reserved = reservedIds();
        picks = [];
        for (const c of a.codigos.slice(0, 10)) {
          const r = await getRecipe(call, c);
          if (r.cover) throw bad(`A receita #${r.code} já tem capa`, 409);
          if (reserved.has(r.id)) throw bad(`A receita #${r.code} já está reservada em outro lote`, 409);
          picks.push({ id: r.id, codigo: r.code });
        }
      } else {
        picks = searchNoPhoto(ctx, { ...a, quantidade: n, pagina: 1 }).receitas;
      }
      if (!picks.length) return { status: 'ok', lote_id: null, mensagem: 'Nenhuma receita sem foto disponível com esses filtros.', receitas: [] };
      const id = `lote_${crypto.randomBytes(6).toString('hex')}`;
      const d = db.get();
      d.prepare("INSERT INTO image_batches (id, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))").run(id, ctx.user?.id || null);
      const ins = d.prepare('INSERT INTO image_batch_items (batch_id, recipe_id, position) VALUES (?, ?, ?)');
      const all = allRecipesLite();
      const receitas = [];
      for (const [pos, p] of picks.entries()) {
        const r = await getRecipe(call, p.codigo);
        ins.run(id, r.id, pos);
        receitas.push({
          codigo: r.code, titulo: r.title, categoria: r.category?.name || null, rendimento: `${r.servings} ${r.servings_unit}`,
          ingredientes: r.ingredients.map((i) => i.raw), modo_de_preparo: r.steps.map((st, k) => `${k + 1}. ${st.text}`),
          dicas: r.tips || '', restricoes: r.diets, cozinha: r.cuisine || undefined,
          possiveis_duplicidades: recipeDuplicates(r, all).slice(0, 5), status: 'pendente', idempotency_key: `${id}:${r.code}`,
        });
      }
      ctx.audit?.('mcp.lote.criar', `${id} (${receitas.length})`);
      return {
        status: 'ok', lote_id: id, reserva_ate: d.prepare('SELECT expires_at FROM image_batches WHERE id = ?').get(id).expires_at, receitas,
        orientacoes: [
          'Uma fotografia por receita; nunca uma montagem com vários pratos.',
          'A foto deve mostrar o prato pronto com os ingredientes e o preparo descritos (não invente ingredientes que não estão na receita).',
          'Formato paisagem 3:2 (ideal 1536 × 1024), luz natural, estilo de fotografia gastronômica realista.',
          'Sem texto, logotipo ou marca-d\'água na imagem: o Chef aplica a marca dele.',
          'Envie cada foto com definir_capa_arquivo informando ref, titulo e a idempotency_key do item; confira o resultado antes de passar para a próxima.',
        ],
      };
    }), { structured: true }],

  ['consultar_lote_imagens', 'user', 'Consultar lote de imagens', 'Progresso de um lote: pendentes, concluídas (com URL definitiva), falhas, duplicadas e as que já tinham capa. Serve para retomar um lote interrompido.',
    { type: 'object', properties: { lote_id: str('ID do lote') }, required: ['lote_id'], additionalProperties: false },
    READ, wrap(async (a) => batchSummary(String(a.lote_id))), { structured: true }],

  ['definir_capas_lote', 'user', 'Definir capas em lote com arquivos do ChatGPT',
    'Recebe várias imagens do ChatGPT (campo "arquivos") e associa cada uma à sua receita. Cada associação precisa de indice_arquivo (posição na lista "arquivos", começando em 0), codigo e titulo da receita; se algo não bater (índice repetido, arquivo sem receita, título diferente, receita fora do lote), NADA é gravado. As que já têm capa são puladas.',
    FILE_SCHEMA({
      arquivos: { type: 'array', items: FILE_REF, minItems: 1, maxItems: 10, description: 'Imagens (uma por receita)' },
      associacoes: { type: 'array', minItems: 1, maxItems: 10, description: 'Qual arquivo vai para qual receita', items: { type: 'object', properties: { indice_arquivo: int('Posição do arquivo na lista "arquivos" (0 = primeiro)', { minimum: 0 }), codigo: str('Código da receita'), titulo: str('Título da receita (conferência obrigatória)'), idempotency_key: str('Chave do item (ex.: a devolvida por preparar_lote_imagens)') }, required: ['indice_arquivo', 'codigo', 'titulo'], additionalProperties: false } },
      lote_id: str('ID do lote (opcional; se informado, só aceita receitas do lote)'),
      aplicar_marca_dagua: COMMON.aplicar_marca_dagua,
      substituir_existente: bool('Trocar capas existentes (só com autorização)', false),
    }, ['arquivos', 'associacoes']),
    WRITE_FILE,
    wrap(async (a, call, ctx) => {
      const files = Array.isArray(a.arquivos) ? a.arquivos : [];
      const assoc = Array.isArray(a.associacoes) ? a.associacoes : [];
      // Validação completa ANTES de gravar qualquer coisa
      if (!files.length || files.length > 10) throw bad('Envie de 1 a 10 arquivos');
      if (assoc.length !== files.length) throw bad(`Cada arquivo precisa de exatamente uma associação (${files.length} arquivos, ${assoc.length} associações). Nada foi gravado.`);
      const idx = new Set();
      const codes = new Set();
      const batchRecipes = a.lote_id ? new Set(db.get().prepare('SELECT r.code FROM image_batch_items i JOIN recipes r ON r.id = i.recipe_id WHERE i.batch_id = ?').all(String(a.lote_id)).map((x) => x.code)) : null;
      if (a.lote_id && !batchRecipes.size) throw bad('Lote não encontrado', 404);
      const resolved = [];
      for (const [k, s] of assoc.entries()) {
        const i = Number(s.indice_arquivo);
        if (!Number.isInteger(i) || i < 0 || i >= files.length) throw bad(`Associação ${k + 1}: indice_arquivo ${s.indice_arquivo} não existe (há ${files.length} arquivos, de 0 a ${files.length - 1}). Nada foi gravado.`);
        if (idx.has(i)) throw bad(`O arquivo ${i} foi associado a mais de uma receita. Nada foi gravado.`);
        idx.add(i);
        const r = await getRecipe(call, s.codigo).catch(() => null);
        if (!r) throw bad(`Associação ${k + 1}: receita "${s.codigo}" não encontrada. Nada foi gravado.`, 404);
        if (codes.has(r.code)) throw bad(`A receita #${r.code} aparece duas vezes. Nada foi gravado.`);
        codes.add(r.code);
        if (!titleMatches(s.titulo, r.title)) throw bad(`Associação ${k + 1}: o título "${s.titulo}" não confere com #${r.code} "${r.title}". Nada foi gravado.`, 409);
        if (batchRecipes && !batchRecipes.has(r.code)) throw bad(`A receita #${r.code} não faz parte do lote ${a.lote_id}. Nada foi gravado.`, 409);
        if (!files[i]?.download_url || !files[i]?.file_id) throw bad(`O arquivo ${i} veio sem download_url/file_id. Nada foi gravado.`);
        resolved.push({ i, r, key: s.idempotency_key || (a.lote_id ? `${a.lote_id}:${r.code}` : '') });
      }
      // Grava uma por uma (falha em uma não desfaz as outras; cada uma é idempotente)
      const resultados = [];
      for (const it of resolved) {
        try {
          const res = await setCover(ctx, call, { ref: it.r.code, arquivo: files[it.i], titulo: it.r.title, aplicar_marca_dagua: a.aplicar_marca_dagua, substituir_existente: a.substituir_existente, idempotency_key: it.key }, { batchId: a.lote_id || null });
          resultados.push({ codigo: it.r.code, titulo: it.r.title, indice_arquivo: it.i, status: res.status, capa: res.capa, idempotente: res.idempotente || undefined, avisos: res.avisos?.length ? res.avisos : undefined });
        } catch (e) {
          resultados.push({ codigo: it.r.code, titulo: it.r.title, indice_arquivo: it.i, status: e.status_item || (e.status === 409 ? 'recusada' : 'erro'), erro: e.message });
        }
      }
      return { status: resultados.every((x) => x.status === 'ok') ? 'ok' : 'parcial', concluidas: resultados.filter((x) => x.status === 'ok').length, total: resultados.length, resultados, ...(a.lote_id ? { lote: batchSummary(String(a.lote_id)) } : {}) };
    }), FP(['arquivos'])],
];

module.exports = { TOOLS, titleMatches, recipeDuplicates, titleKey, idemGet, idemSet };
