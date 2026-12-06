'use strict';
/**
 * Links que não existem mais: ninguém fica sem resposta.
 *
 * Ordem de resgate (sempre 301 quando há um destino seguro):
 *  1. redirecionamento manual cadastrado pelo administrador (tabela `redirects`);
 *  2. receita excluída (tabela `gone_links`, gravada ao excluir): receita mais parecida ou a categoria dela;
 *  3. endereço com erro de digitação / formato antigo (ex.: /bolo-de-cenoura, /2021/05/bolo-de-cenoura/,
 *     /receita/bolo-de-cenora): receita cujo título corresponde com folga;
 *  4. sem destino seguro: página 404/410 útil (busca já preenchida, receitas parecidas, mais vistas e categorias).
 * Tudo que cai nos passos 2–4 é registrado em `broken_links` (sem query string e sem dados pessoais),
 * para o administrador acompanhar e criar redirecionamentos.
 */
const db = require('./db');
const u = require('./util');

// ---------------- similaridade de texto (tolerante a plural e erro de digitação) ----------------
let tk;
const toks = (s) => { tk = tk || require('./dedupe').titleKey; return tk(String(s || '').replace(/[-_+/]+/g, ' ')).split(' ').filter(Boolean); };
function lev1(a, b) { // distância de edição ≤ 1?
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return diff + (a.length - i) + (b.length - j) <= 1;
}
const sameWord = (x, y) => x === y || (Math.min(x.length, y.length) >= 4 && Math.abs(x.length - y.length) <= 2 && (x.startsWith(y) || y.startsWith(x))) || (Math.min(x.length, y.length) >= 5 && lev1(x, y));
function similarity(a, b) {
  if (!a.length || !b.length) return 0;
  const used = new Set();
  let n = 0;
  for (const x of a) {
    const k = b.findIndex((y, idx) => !used.has(idx) && sameWord(x, y));
    if (k >= 0) { used.add(k); n++; }
  }
  return Math.round((2 * n / (a.length + b.length)) * 1000) / 1000;
}

/** Receitas publicadas mais parecidas com um texto (título, slug, palavras do endereço). */
function suggest(text, limit = 6) {
  const q = toks(text);
  if (!q.length) return [];
  return db.get().prepare("SELECT id, slug, title, code, category_id, views FROM recipes WHERE status = 'published'").all()
    .map((r) => ({ ...r, score: similarity(q, toks(r.title)) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || b.views - a.views)
    .slice(0, limit);
}
/** Só redireciona sozinho quando a melhor opção é claramente a certa. */
function confident(list, min = 0.8) {
  const [a, b] = list;
  return a && a.score >= min && (!b || b.score <= a.score - 0.1) ? a : null;
}

// ---------------- normalização e segurança dos endereços ----------------
const RESERVED = /^\/(api|admin|mcp|oauth|uploads|img|js|css|fonts|icons|\.well-known)(\/|$)/i;
const PROBE = /\.(php\d?|aspx?|jsp|cgi|env|ini|sql|bak|zip|gz|tar|rar)$|wp-|xmlrpc|cgi-bin|phpmyadmin|\/\.git|\/vendor\//i;
const ASSET = /\.(js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|json|xml|txt|webmanifest|mp4|webm|pdf)$/i;
/** "/Receita/Bolo/?x=1" ou "https://site/receita/bolo" → "/receita/bolo" (sem query, sem barra final). */
function normPath(input) {
  let p = String(input || '').trim();
  try { if (/^https?:\/\//i.test(p)) p = new URL(p).pathname; } catch { return null; }
  p = p.split(/[?#]/)[0];
  try { p = decodeURIComponent(p); } catch { /* mantém como veio */ }
  p = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (!p.startsWith('/') || p.length > 300 || /[\u0000-\u001f\\]/.test(p)) return null;
  return p || '/';
}
/** Destino precisa ser um caminho interno ("/..."); nada de redirecionamento aberto para outros sites. */
function safeTarget(input) {
  const p = String(input || '').trim();
  if (!/^\/(?![/\\])/.test(p) || p.length > 300 || /[\u0000-\u001f\s\\]/.test(p)) return null;
  return p;
}

// ---------------- redirecionamentos manuais ----------------
function redirectFor(path) {
  const d = db.get();
  let target = null;
  let p = path;
  for (let i = 0; i < 5; i++) { // segue cadeias curtas (a → b → c), sem laço
    const r = d.prepare('SELECT id, target FROM redirects WHERE path = ?').get(p);
    if (!r) break;
    d.prepare("UPDATE redirects SET hits = hits + 1, last_hit = datetime('now') WHERE id = ?").run(r.id);
    target = r.target;
    p = normPath(r.target);
    if (!p || p === path) break;
  }
  return target;
}
function addRedirect({ de, para, nota = '', origem = 'manual', userId = null }) {
  const path = normPath(de);
  const target = safeTarget(para);
  if (!path || path === '/') throw Object.assign(new Error('Endereço de origem inválido (use um caminho do site, ex.: /receita/nome-antigo)'), { status: 400 });
  if (RESERVED.test(path)) throw Object.assign(new Error('Esse endereço é reservado do sistema e não pode ser redirecionado'), { status: 400 });
  if (!target) throw Object.assign(new Error('Destino inválido: use um caminho do próprio site começando com "/" (ex.: /receita/bolo-de-cenoura)'), { status: 400 });
  if (normPath(target) === path) throw Object.assign(new Error('Origem e destino são iguais'), { status: 400 });
  // impede laço: o destino não pode (direta ou indiretamente) voltar para a origem
  let p = normPath(target);
  for (let i = 0; i < 10 && p; i++) {
    const r = db.get().prepare('SELECT target FROM redirects WHERE path = ?').get(p);
    if (!r) break;
    p = normPath(r.target);
    if (p === path) throw Object.assign(new Error('Isso criaria um redirecionamento em círculo'), { status: 400 });
  }
  db.get().prepare(`INSERT INTO redirects (path, target, note, source, created_by) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET target = excluded.target, note = excluded.note, source = excluded.source`).run(path, target, String(nota || '').slice(0, 200), origem, userId);
  db.get().prepare("UPDATE broken_links SET resolved_to = ?, outcome = 'redirecionado' WHERE path = ?").run(target, path);
  require('./cache').bump();
  return db.get().prepare('SELECT * FROM redirects WHERE path = ?').get(path);
}
const listRedirects = (limit = 500) => db.get().prepare('SELECT * FROM redirects ORDER BY id DESC LIMIT ?').all(limit);
function removeRedirect(id) {
  const n = db.get().prepare('DELETE FROM redirects WHERE id = ?').run(id).changes;
  if (n) require('./cache').bump();
  return n > 0;
}

// ---------------- receitas excluídas ----------------
/** Chamado por recipes.remove (dentro da mesma transação): guarda endereço, endereços antigos e código. */
function tombstone(d, id) {
  const r = d.prepare('SELECT id, slug, code, title, category_id FROM recipes WHERE id = ?').get(id);
  if (!r) return;
  const keys = [r.slug, r.code, ...d.prepare('SELECT slug FROM recipe_slugs WHERE recipe_id = ?').all(id).map((x) => x.slug)].filter(Boolean);
  const ins = d.prepare('INSERT OR REPLACE INTO gone_links (key, recipe_id, title, category_id) VALUES (?, ?, ?, ?)');
  for (const k of keys) ins.run(k, r.id, r.title, r.category_id);
}
function goneTarget(key) {
  const g = db.get().prepare('SELECT * FROM gone_links WHERE key = ?').get(String(key || '').replace(/^#/, ''));
  if (!g) return null;
  const list = suggest(g.title, 3);
  const best = confident(list, 0.6) || (list[0] && list[0].score >= 0.75 ? list[0] : null);
  if (best) return { gone: g, target: `/receita/${best.slug}` };
  const cat = g.category_id && db.get().prepare("SELECT c.slug FROM categories c WHERE c.id = ? AND EXISTS (SELECT 1 FROM recipes r WHERE r.category_id = c.id AND r.status = 'published')").get(g.category_id);
  return { gone: g, target: cat ? `/categoria/${cat.slug}` : null };
}

// ---------------- registro dos links quebrados ----------------
let inserts = 0;
function log(req, outcome, target = null) {
  if (!['GET', 'HEAD'].includes(req.method)) return;
  const path = normPath(req.originalUrl || req.path);
  if (!path || PROBE.test(path) || (ASSET.test(path) && outcome !== 'redirecionado')) return;
  let ref = '';
  try { const r = new URL(req.get('referer')); ref = `${r.origin}${r.pathname}`.slice(0, 300); } catch { /* sem origem */ }
  const d = db.get();
  d.prepare(`INSERT INTO broken_links (path, hits, outcome, resolved_to, last_referer) VALUES (?, 1, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET hits = hits + 1, last_seen = datetime('now'), outcome = excluded.outcome, resolved_to = excluded.resolved_to,
      last_referer = CASE WHEN excluded.last_referer != '' THEN excluded.last_referer ELSE broken_links.last_referer END`).run(path, outcome, target, ref);
  if (++inserts % 200 === 0) d.prepare('DELETE FROM broken_links WHERE id NOT IN (SELECT id FROM broken_links ORDER BY last_seen DESC LIMIT 5000)').run();
}
function brokenLinks({ status = 'pendentes', limit = 200 } = {}) {
  const where = status === 'todos' ? '' : status === 'redirecionados' ? "WHERE outcome = 'redirecionado'" : "WHERE outcome != 'redirecionado'";
  const items = db.get().prepare(`SELECT * FROM broken_links ${where} ORDER BY hits DESC, last_seen DESC LIMIT ?`).all(Math.min(1000, Math.max(1, limit)));
  return items.map((l) => {
    if (l.outcome === 'redirecionado') return l;
    const seg = l.path.split('/').filter(Boolean).pop() || '';
    const s = suggest(seg, 1)[0];
    return { ...l, sugestao: s && s.score >= 0.5 ? { para: `/receita/${s.slug}`, titulo: s.title, pontuacao: s.score } : null };
  });
}
const clearBroken = (path) => (path ? db.get().prepare('DELETE FROM broken_links WHERE path = ?').run(normPath(path)).changes : db.get().prepare("DELETE FROM broken_links WHERE outcome != 'redirecionado'").run().changes);

// ---------------- resgate ----------------
/**
 * Tenta dar destino a um endereço que não existe. Responde e devolve true se resolveu (301);
 * caso contrário mostra a página útil de "não encontrado" (404, ou 410 para receita excluída).
 * ctx: { tipo: 'receita' | 'codigo' | 'categoria' | 'pagina', chave, mensagem }
 */
function rescue(req, res, ctx = {}) {
  const pages = require('./views/pages');
  const path = normPath(req.originalUrl || req.path) || '/';
  const go = (target) => { log(req, 'redirecionado', target); return res.redirect(301, target); };
  const manual = !RESERVED.test(path) && redirectFor(path);
  if (manual) { res.set('Cache-Control', 'no-cache'); return go(manual); }

  const chave = String(ctx.chave || path.split('/').filter(Boolean).pop() || '').replace(/\.(html?|php)$/i, ''); // /receitas/bolo.html (blog antigo)
  let gone = null;
  if (ctx.tipo === 'receita' || ctx.tipo === 'codigo' || (ctx.tipo === 'pagina' && chave)) {
    const g = goneTarget(chave);
    if (g) { gone = g.gone; if (g.target) return go(g.target); }
  }
  if (!gone && ctx.tipo === 'categoria') {
    const cats = db.get().prepare('SELECT slug, name FROM categories').all();
    const q = toks(chave);
    const best = cats.map((c) => ({ ...c, score: Math.max(similarity(q, toks(c.slug)), similarity(q, toks(c.name))) })).sort((a, b) => b.score - a.score);
    if (confident(best, 0.75)) return go(`/categoria/${best[0].slug}`);
  }
  const isPage = ctx.tipo === 'pagina';
  if (!gone && (ctx.tipo === 'receita' || (isPage && !ASSET.test(path) && !PROBE.test(path)))) {
    if (isPage && /^[A-Za-z0-9]{5,8}$/.test(chave)) { // /KYM9J5 → receita do código (códigos podem ter só letras; só redireciona se o código existir)
      const r = require('./recipes').getByCode(chave);
      if (r && r.status === 'published') return go(`/receita/${r.slug}`);
    }
    const best = confident(suggest(chave, 3), ctx.tipo === 'receita' ? 0.8 : 0.9);
    if (best) return go(`/receita/${best.slug}`);
  }

  // Sem destino seguro: página útil
  const status = gone ? 410 : 404;
  log(req, String(status));
  const asset = ASSET.test(path) || PROBE.test(path);
  if (asset) return res.status(404).type('text/plain').send('Não encontrado');
  const words = (gone ? toks(gone.title) : toks(chave)).join(' ');
  const recipes = require('./recipes');
  let sugeridas = words ? suggest(words, 6).filter((s) => s.score >= 0.3) : [];
  const parecidas = sugeridas.length > 0;
  if (!parecidas) sugeridas = db.get().prepare("SELECT id FROM recipes WHERE status = 'published' ORDER BY views DESC, id DESC LIMIT 6").all();
  const message = ctx.mensagem || (gone ? `A receita “${gone.title}” saiu do site` : 'Página não encontrada');
  return res.status(status).send(pages.notFound(req.user, message, {
    q: words, gone: !!gone, parecidas,
    suggestions: sugeridas.map((s) => recipes.getById(s.id)).filter(Boolean),
    categories: recipes.categories().filter((c) => c.count > 0).slice(0, 12),
  }));
}

module.exports = { rescue, suggest, similarity, normPath, safeTarget, addRedirect, listRedirects, removeRedirect, tombstone, brokenLinks, clearBroken, log };
