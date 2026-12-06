'use strict';
const express = require('express');
const QRCode = require('qrcode');
const db = require('../db');
const recipes = require('../recipes');
const settings = require('../settings');
const config = require('../config');
const u = require('../util');
const pages = require('../views/pages');
const { recipePage } = require('../views/recipe');
const { outboundUrl } = require('../monetization');
const auth = require('../auth');
const cache = require('../cache');
const notify = require('../notify');
const sec = require('../security');

const router = express.Router();
const base = (req) => config.baseUrl || `${req.protocol}://${req.get('host')}`;
const perPage = () => settings.all().recipesPerPage || 12;

router.get('/', (req, res) => cache.page(req, res, () => {
  const latest = recipes.search({ sort: 'recent', perPage: perPage() }).items;
  // Destaque do topo: sorteado entre as 20 mais vistas (as com foto de verdade têm preferência).
  // Muda a cada carregamento (ou a cada ciclo do cache de páginas, para visitantes).
  const top = recipes.search({ sort: 'popular', perPage: 20 }).items;
  const pool = top.some((r) => r.cover) ? top.filter((r) => r.cover) : top;
  const hero = pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
  return pages.home({
    hero,
    featured: recipes.search({ featured: true, sort: 'recent', perPage: 8 }).items,
    latest,
    popular: recipes.search({ sort: 'popular', perPage: 8 }).items,
    quick: recipes.search({ maxTime: 30, sort: 'quick', perPage: 8 }).items,
    categories: recipes.categories(),
    tags: recipes.allTags(24),
    user: req.user,
  });
}));

function searchPage(req, res, { title, basePath, extra = {}, intro = '', nav = 'search', indexable = false, description = '', crumbs = null }) {
  const q = { ...pickQuery(req.query), ...extra };
  // Código exato digitado na busca → vai direto para a receita
  if (q.q && /^#/.test(q.q.trim())) {
    const r = recipes.getByCode(q.q);
    if (r && r.status === 'published') return res.redirect(302, `/receita/${r.slug}`);
  }
  const hit = !req.user && cache.get(req.originalUrl);
  if (hit) return res.status(hit.status).set('X-Cache', 'HIT').send(hit.body);
  const result = recipes.search({ ...q, perPage: perPage() });
  if (result.page > result.pages) return res.status(404).send(pages.notFound(req.user));
  const canonical = `${base(req)}${basePath}${result.page > 1 ? `?page=${result.page}` : ''}`;
  cache.page(req, res, () => pages.listing({ title, intro, result, q, categories: recipes.categories(), basePath, user: req.user, nav, canonical, indexable, description, crumbs }));
}

function pickQuery(q) {
  const out = {};
  for (const k of ['q', 'category', 'tag', 'diet', 'maxTime', 'difficulty', 'sort', 'page', 'ingredients']) if (q[k]) out[k] = String(Array.isArray(q[k]) ? q[k][0] : q[k]).slice(0, 200);
  return out;
}

router.get('/receitas', (req, res) => searchPage(req, res, { title: 'Todas as receitas', basePath: '/receitas', nav: 'recipes', indexable: true, crumbs: [['Início', '/'], ['Receitas', '/receitas']] }));
router.get('/busca', (req, res) => searchPage(req, res, { title: req.query.q ? `Busca: ${req.query.q}` : 'Buscar receitas', basePath: '/busca' }));

router.get('/categorias', (req, res) => res.send(pages.categoriesPage({ categories: recipes.categories(), user: req.user })));
router.get('/categoria/:slug', (req, res) => {
  const cat = db.get().prepare('SELECT * FROM categories WHERE slug = ?').get(req.params.slug);
  if (!cat) return require('../linkrescue').rescue(req, res, { tipo: 'categoria', chave: req.params.slug, mensagem: 'Categoria não encontrada' });
  searchPage(req, res, {
    title: `Receitas de ${cat.name.toLowerCase()}`,
    intro: cat.description ? `<p>${u.esc(cat.description)}</p>` : '',
    description: cat.description || `As melhores receitas de ${cat.name.toLowerCase()}: fáceis, testadas e com passo a passo.`,
    basePath: `/categoria/${cat.slug}`, extra: { category: cat.slug }, nav: 'recipes', indexable: true,
    crumbs: [['Início', '/'], ['Categorias', '/categorias'], [cat.name, `/categoria/${cat.slug}`]],
  });
});
// Página de tag só entra no Google com pelo menos TAG_MIN_INDEX receitas; as menores continuam no site (noindex)
const TAG_MIN_INDEX = 8;
router.get('/tag/:tag', (req, res) => {
  const tag = String(req.params.tag).slice(0, 40);
  const n = db.get().prepare("SELECT COUNT(*) n FROM recipe_tags t JOIN recipes r ON r.id = t.recipe_id AND r.status = 'published' WHERE t.tag = ?").get(tag).n;
  searchPage(req, res, { title: `Receitas: ${tag}`, description: `Receitas com o tema ${tag}, com passo a passo e modo cozinha.`, basePath: `/tag/${encodeURIComponent(tag)}`, extra: { tag }, nav: 'recipes', indexable: n >= TAG_MIN_INDEX, crumbs: [['Início', '/'], [`#${tag}`, `/tag/${encodeURIComponent(tag)}`]] });
});

router.get('/receita/:slug', (req, res) => {
  let r = recipes.getBySlug(req.params.slug);
  if (!r) {
    // Endereço antigo (título mudou) ou código → redireciona permanentemente para o endereço atual
    const alias = require('../dedupe').aliasTarget(req.params.slug); // código de receita removida por duplicidade
    r = recipes.getByOldSlug(req.params.slug) || recipes.getByCode(req.params.slug) || (alias ? recipes.getById(alias) : null);
    if (r && (r.status === 'published' || auth.canEditRecipe(req.user, r))) return res.redirect(301, `/receita/${r.slug}`);
    r = null;
  }
  // Rascunho: só o autor ou um administrador enxerga (não basta estar logado)
  if (!r || (r.status !== 'published' && !auth.canEditRecipe(req.user, r))) return require('../linkrescue').rescue(req, res, { tipo: 'receita', chave: req.params.slug });
  // Visualizações: contadas pelo navegador do visitante (POST /api/v1/recipes/:id/view), não aqui
  cache.page(req, res, () => {
    const author = r.author_id ? db.get().prepare('SELECT name, avatar, bio FROM users WHERE id = ?').get(r.author_id) : null;
    r.author_name = author?.name;
    r.author = author || null;
    const comments = db.get().prepare("SELECT name, body, rating, created_at FROM comments WHERE recipe_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 100").all(r.id);
    const shop = require('../affiliates').forRecipe(r, recipes.products(r.id));
    return recipePage({ r, base: base(req), related: recipes.related(r, 4), products: shop.list, productsTitle: shop.title, adjacent: recipes.adjacent(r), comments, user: req.user });
  });
});

// Link curto por código: /c/K7M2QX
router.get(['/c/:code', '/r/:code'], (req, res) => {
  const alias = require('../dedupe').aliasTarget(req.params.code);
  const r = recipes.getByCode(req.params.code) || (alias ? recipes.getById(alias) : null);
  if (!r || (r.status !== 'published' && !auth.canEditRecipe(req.user, r))) return require('../linkrescue').rescue(req, res, { tipo: 'codigo', chave: u.normalizeCode(req.params.code), mensagem: `Nenhuma receita com o código #${u.normalizeCode(req.params.code)}` });
  res.redirect(r.status === 'published' ? 301 : 302, `/receita/${r.slug}`); // 301: o Google passa a relevância do link curto para a receita
});

router.get('/qr/:code.svg', async (req, res) => {
  const r = recipes.getByCode(req.params.code);
  if (!r || r.status !== 'published') return res.sendStatus(404);
  const svg = await QRCode.toString(`${base(req)}/c/${r.code}`, { type: 'svg', margin: 1, color: { dark: '#1d1a17', light: '#ffffff' } });
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(svg);
});

// Capas JPEG para o Google e redes sociais (1:1, 4:3, 16:9): recorte da foto ou cartão com o nome da receita
router.get('/capa/:file', async (req, res, next) => {
  const m = String(req.params.file).match(/^([A-Za-z0-9_-]{2,40})-(1x1|4x3|16x9)\.jpg$/);
  if (!m) return next();
  try {
    const r = recipes.getByCode(m[1]);
    if (!r || r.status !== 'published') return res.sendStatus(404);
    const file = await require('../pin').coverFile(r, m[2]);
    if (!file) return res.sendStatus(404);
    res.set('Cache-Control', 'public, max-age=604800').type('image/jpeg').sendFile(file, { dotfiles: 'allow' });
  } catch (e) { next(e); }
});

// Capa ilustrada (receitas sem foto)
router.get('/capa/:code.svg', (req, res) => {
  const r = recipes.getByCode(req.params.code);
  if (!r || (r.status !== 'published' && !auth.canEditRecipe(req.user, r))) return res.sendStatus(404);
  const svg = require('../cover').svg({ title: r.title, code: r.code, category: r.category });
  res.type('image/svg+xml').set('Cache-Control', r.status === 'published' ? 'public, max-age=604800' : 'private, no-store').send(svg);
});

router.get('/surpresa', (req, res) => {
  const r = db.get().prepare("SELECT slug FROM recipes WHERE status='published' ORDER BY RANDOM() LIMIT 1").get();
  res.redirect(302, r ? `/receita/${r.slug}` : '/');
});

// Link de afiliado com contagem de cliques
router.get('/go/:id', (req, res) => {
  const p = db.get().prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(Number(req.params.id) || 0);
  const url = p && outboundUrl(p);
  if (!url) return res.status(404).send(pages.notFound(req.user, 'Produto não encontrado'));
  // Conta no máximo 1 clique por IP/produto a cada 10 min (evita inflar estatísticas)
  if (!sec.hit(`go:${req.ip}:${p.id}`, 1, 600e3).over) db.get().prepare('UPDATE products SET clicks = clicks + 1 WHERE id = ?').run(p.id);
  res.set('X-Robots-Tag', 'noindex, nofollow').redirect(302, url);
});

router.get('/favoritos', (req, res) => res.send(pages.favorites(req.user)));
router.get('/lista', (req, res) => res.send(pages.shoppingList(req.user)));
router.get('/planejador', (req, res) => res.send(pages.planner(req.user)));
router.get('/geladeira', (req, res) => res.send(pages.fridge({ user: req.user, q: req.query.q })));
router.get('/conversor', (req, res) => res.send(pages.converter(req.user)));
router.get('/sobre', (req, res) => res.send(pages.about({ user: req.user, author: db.get().prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get() })));
router.get('/privacidade', (req, res) => res.send(pages.legalPage({ user: req.user, kind: 'privacy' })));
router.get('/termos', (req, res) => res.send(pages.legalPage({ user: req.user, kind: 'terms' })));

// Cartão para incorporar em outros sites: <iframe src="/embed/CODIGO">
router.get('/embed/:code', (req, res) => {
  const r = recipes.getByCode(req.params.code);
  if (!r || r.status !== 'published') return res.status(404).send('Receita não encontrada');
  res.send(pages.embed({ r, base: base(req) }));
});

// ---------------- Newsletter: confirmar e cancelar inscrição ----------------
router.get('/newsletter/confirmar', (req, res) => {
  const ok = notify.confirmSubscription(String(req.query.t || ''));
  res.status(ok ? 200 : 400).send(pages.newsletterPage({ user: req.user, kind: ok ? 'confirmed' : 'invalid' }));
});
// GET só mostra a pergunta (leitores de link dos provedores de e-mail abrem links sozinhos)
router.get('/newsletter/sair', (req, res) => {
  const email = String(req.query.e || '').slice(0, 254);
  const token = String(req.query.t || '').slice(0, 64);
  res.set('Referrer-Policy', 'no-referrer').send(pages.newsletterPage({ user: req.user, kind: email && token ? 'ask' : 'invalid', email, token }));
});
// POST cancela: vem do botão da página ou do "cancelar inscrição" em um clique do Gmail/Yahoo (RFC 8058)
router.post('/newsletter/sair', sec.rateLimit('unsub', 30, 60e3), (req, res) => {
  const email = String(req.body?.e || req.query.e || '').slice(0, 254);
  const token = String(req.body?.t || req.query.t || '').slice(0, 64);
  const ok = notify.unsubscribe(email, token);
  res.status(ok ? 200 : 400).send(pages.newsletterPage({ user: req.user, kind: ok ? 'left' : 'invalid' }));
});

router.get('/offline', (req, res) => res.send(pages.offline()));
router.get('/api/docs', (req, res) => res.send(pages.apiDocs(base(req))));

// ---------------- SEO, feeds e PWA ----------------
router.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(`User-agent: *\nAllow: /\nAllow: /api/docs\nDisallow: /admin\nDisallow: /go/\nDisallow: /api/\nDisallow: /embed/\nDisallow: /lista\nDisallow: /favoritos\nDisallow: /planejador\nDisallow: /surpresa\n\nSitemap: ${base(req)}/sitemap.xml\n`);
});

router.get('/ads.txt', (req, res) => {
  const s = settings.all();
  const lines = s.adsTxt || (s.adsenseClient ? `google.com, ${s.adsenseClient.replace(/^ca-/, '')}, DIRECT, f08c47fec0942fa0` : '');
  if (!lines) return res.sendStatus(404);
  res.type('text/plain').send(lines);
});

router.get('/sitemap.xml', (req, res) => {
  const b = base(req);
  const d = db.get();
  const rows = d.prepare("SELECT slug, code, title, updated_at, cover FROM recipes WHERE status='published' ORDER BY id DESC LIMIT 45000").all();
  const cats = d.prepare("SELECT c.slug, MAX(r.updated_at) AS lastmod FROM categories c JOIN recipes r ON r.category_id = c.id AND r.status = 'published' GROUP BY c.id").all();
  // Só tags com bastante receitas (listas curtas são "conteúdo fraco" e atrasam a indexação das receitas)
  const tags = d.prepare("SELECT t.tag FROM recipe_tags t JOIN recipes r ON r.id = t.recipe_id AND r.status='published' GROUP BY t.tag HAVING COUNT(*) >= ? ORDER BY COUNT(*) DESC LIMIT 200").all(TAG_MIN_INDEX);
  const urls = [
    `<url><loc>${b}/</loc><changefreq>daily</changefreq></url>`,
    `<url><loc>${b}/receitas</loc></url>`,
    `<url><loc>${b}/categorias</loc></url>`,
    `<url><loc>${b}/conversor</loc></url>`,
    `<url><loc>${b}/sobre</loc></url>`,
    ...cats.map((c) => `<url><loc>${b}/categoria/${u.esc(c.slug)}</loc>${c.lastmod ? `<lastmod>${c.lastmod.slice(0, 10)}</lastmod>` : ''}</url>`),
    ...tags.map((t) => `<url><loc>${b}/tag/${u.esc(encodeURIComponent(t.tag))}</loc></url>`),
    ...rows.map((r) => `<url><loc>${b}/receita/${u.esc(r.slug)}</loc><lastmod>${r.updated_at.slice(0, 10)}</lastmod><image:image><image:loc>${u.esc(r.cover ? (c => (c.startsWith('/') ? b + c : c))(require('../images').sized(r.cover, 1280, 'jpeg')) : `${b}/capa/${encodeURIComponent(r.code)}-1x1.jpg`)}</image:loc><image:title>${u.esc(r.title)}</image:title></image:image></url>`),
  ];
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">${urls.join('')}</urlset>`);
});

router.get('/feed.xml', (req, res) => {
  const b = base(req);
  const s = settings.all();
  const items = recipes.search({ sort: 'recent', perPage: 30 }).items;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
<title>${u.esc(s.siteName)}</title><link>${b}/</link><description>${u.esc(s.description)}</description><language>pt-BR</language><atom:link href="${b}/feed.xml" rel="self" type="application/rss+xml"/>
${items.map((r) => `<item><title>${u.esc(r.title)}</title><link>${b}/receita/${u.esc(r.slug)}</link><guid isPermaLink="false">${u.esc(r.code)}</guid><pubDate>${new Date(r.published_at || r.created_at).toUTCString()}</pubDate><description>${u.esc(r.description)}</description>${r.cover ? `<media:content url="${u.esc((c => (c.startsWith('/') ? b + c : c))(require('../images').sized(r.cover, 1280, 'jpeg')))}" medium="image"/>` : ''}</item>`).join('\n')}
</channel></rss>`;
  res.type('application/rss+xml').send(xml);
});

// ---------------- Pinterest: imagem vertical do pin e feed RSS para publicação automática ----------------
router.get('/pin/:code.jpg', async (req, res, next) => {
  try {
    const r = recipes.getByCode(req.params.code);
    if (!r || r.status !== 'published') return res.sendStatus(404);
    const file = await require('../pin').file(r);
    if (!file) return res.redirect(302, r.cover || r.cover_auto || '/icons/icon-512.png');
    res.set('Cache-Control', 'public, max-age=604800').type('image/jpeg').sendFile(file, { dotfiles: 'allow' });
  } catch (e) { next(e); }
});

/**
 * Feed para o Pinterest (Configurações da conta comercial → Criar Pins em massa → Publicar automaticamente).
 * Um feed por pasta: /feed/pinterest.xml (todas) ou ?categoria=slug. Cada item: título, descrição com
 * tempo/dificuldade e hashtags, link com UTM e a imagem vertical 1000×1500 em JPEG.
 */
router.get('/feed/pinterest.xml', (req, res) => {
  const b = base(req);
  const s = settings.all();
  const catSlug = String(req.query.categoria || '').slice(0, 80);
  const cat = catSlug ? recipes.categories().find((c) => c.slug === catSlug) : null;
  if (catSlug && !cat) return res.status(404).type('text/plain').send('Categoria não encontrada');
  const limit = Math.min(200, Math.max(1, Number(req.query.limite) || 100));
  const items = recipes.search({ sort: 'recent', perPage: 100, category: cat ? cat.slug : undefined }).items
    .concat(limit > 100 ? recipes.search({ sort: 'recent', perPage: 100, page: 2, category: cat ? cat.slug : undefined }).items : [])
    .slice(0, limit);
  const pin = require('../pin');
  const D = { 1: 'Fácil', 2: 'Média', 3: 'Difícil' };
  const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : t);
  const desc = (r) => {
    const meta = [r.total_minutes ? `⏱ ${u.formatMinutes(r.total_minutes)}` : '', D[r.difficulty] ? `Dificuldade: ${D[r.difficulty]}` : '', r.servings ? `Rende ${String(r.servings).replace('.', ',')} ${r.servings_unit || 'porções'}` : ''].filter(Boolean).join(' · ');
    const tags = [...(r.tags || []), r.category?.name].filter(Boolean).slice(0, 6).map((t) => `#${u.stripAccents(t).replace(/[^A-Za-z0-9]+/g, '')}`).filter((t) => t.length > 2);
    return cut([r.description, meta, `Receita completa e passo a passo no ${s.siteName}.`, tags.join(' ')].filter(Boolean).join('\n\n'), 500);
  };
  const self = `${b}/feed/pinterest.xml${cat ? `?categoria=${encodeURIComponent(cat.slug)}` : ''}`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
<title>${u.esc(cat ? `${cat.name} · ${s.siteName}` : s.siteName)}</title><link>${b}/${cat ? `categoria/${u.esc(cat.slug)}` : ''}</link><description>${u.esc(cat?.description || s.description)}</description><language>pt-BR</language><atom:link href="${u.esc(self)}" rel="self" type="application/rss+xml"/>
${items.map((r) => {
    const img = `${b}${pin.pinUrl(r)}`;
    const link = `${b}/receita/${r.slug}?utm_source=pinterest&utm_medium=social&utm_campaign=rss`;
    return `<item><title>${u.esc(cut(r.title, 100))}</title><link>${u.esc(link)}</link><guid isPermaLink="false">${u.esc(r.code)}</guid><pubDate>${new Date(r.published_at || r.created_at).toUTCString()}</pubDate><description>${u.esc(desc(r))}</description><enclosure url="${u.esc(img)}" type="image/jpeg" length="0"/><media:content url="${u.esc(img)}" medium="image" type="image/jpeg" width="${pin.W}" height="${pin.H}"/></item>`;
  }).join('\n')}
</channel></rss>`;
  res.set('Cache-Control', 'public, max-age=900').type('application/rss+xml').send(xml);
});

router.get('/manifest.webmanifest', (req, res) => {
  const s = settings.all();
  res.type('application/manifest+json').send(JSON.stringify({
    name: s.siteName,
    short_name: s.siteName.slice(0, 12),
    description: s.description,
    lang: 'pt-BR',
    start_url: '/?source=pwa',
    scope: '/',
    display: 'standalone',
    display_override: ['window-controls-overlay', 'standalone'],
    orientation: 'any',
    background_color: '#fffaf5',
    theme_color: s.themeColor,
    categories: ['food', 'lifestyle'],
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
    shortcuts: [
      { name: 'Buscar receitas', url: '/busca', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
      { name: 'Lista de compras', url: '/lista', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
      { name: 'Favoritos', url: '/favoritos', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
      { name: 'Cardápio da semana', url: '/planejador', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
    ],
    share_target: { action: '/admin/importar', method: 'GET', params: { title: 'title', text: 'text', url: 'url' } },
  }));
});

module.exports = router;
