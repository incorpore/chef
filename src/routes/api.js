'use strict';
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const multer = require('multer');
const db = require('../db');
const auth = require('../auth');
const recipes = require('../recipes');
const settings = require('../settings');
const importer = require('../importer');
const u = require('../util');
const config = require('../config');
const sec = require('../security');
const { AD_SLOTS } = require('../monetization');
const openapi = require('../openapi');
const pageCache = require('../cache');
const mail = require('../mail');
const notify = require('../notify');
const affiliates = require('../affiliates');
const shopee = require('../shopee');
const utensils = require('../utensils');

const router = express.Router();
const { rateLimit } = sec;

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const baseUrl = (req) => config.baseUrl || `${req.protocol}://${req.get('host')}`;
const isAdmin = (req) => auth.isAdmin(req.user);
const forbid = (res, msg = 'Sem permissão para esta ação') => res.status(403).json({ error: msg });
const notFound = (res, msg = 'Não encontrado') => res.status(404).json({ error: msg });
const idParam = (v) => (/^\d{1,15}$/.test(String(v)) ? Number(v) : null);

// CORS: leitura pública para qualquer origem; escrita entre origens só com chave (Bearer), nunca com cookie.
router.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '600');
  // Leitura pública anônima pode ficar em cache por 1 min (CDN/offline); o resto nunca é guardado
  res.setHeader('Cache-Control', req.method === 'GET' && !req.user && !req.headers.authorization && /^\/(recipes|search\/suggest|categories|tags|openapi\.json)(\/|$)/.test(req.path) ? 'public, max-age=60' : 'no-store');
  res.setHeader('Vary', 'Authorization, Cookie');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
router.use(auth.sameOrigin);

// Limites globais por IP (leitura e escrita)
// (fragmentos de imagem têm limite próprio por usuário — um arquivo de 20 MB são até 160 fragmentos)
router.use((req, res, next) => {
  if (/^\/imagens\/transferencias\/[\w-]+\/(fragmentos|conteudo)$/.test(req.path)) return next();
  return (['GET', 'HEAD'].includes(req.method) ? rateLimit('api-read', 600, 60e3) : rateLimit('api-write', 120, 60e3))(req, res, next);
});

// Qualquer escrita invalida o cache de páginas
router.use((req, res, next) => {
  // Votos não limpam o cache de páginas (o contador na página pode atrasar alguns segundos; o botão atualiza na hora)
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !/\/(vote|view|cooked)$/.test(req.path)) res.on('finish', () => { if (res.statusCode < 400) pageCache.bump(); });
  next();
});

// Corpo JSON precisa ser objeto ou lista
router.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.is('application/json') && (req.body === null || typeof req.body !== 'object')) return res.status(400).json({ error: 'JSON inválido' });
  next();
});

// ---------------- Documentação ----------------
router.get('/', (req, res) => res.json({ name: 'Chef API', version: 1, docs: `${baseUrl(req)}/api/docs`, openapi: `${baseUrl(req)}/api/v1/openapi.json` }));
router.get('/openapi.json', (req, res) => res.json(openapi(baseUrl(req))));
router.get('/health', (req, res) => {
  db.get().prepare('SELECT 1').get();
  res.json({ ok: true, version: require('../../package.json').version, uptime: Math.round(process.uptime()), recipes: db.get().prepare("SELECT COUNT(*) n FROM recipes WHERE status = 'published'").get().n });
});

/**
 * Guarda o endereço do site usado pelo administrador logado (para os links dos e-mails), só se
 * BASE_URL e a configuração "siteUrl" estiverem vazios. Vem do navegador de quem acabou de provar a senha,
 * nunca de um visitante anônimo — assim ninguém consegue "envenenar" os links com outro domínio.
 */
function learnSiteUrl(req, user) {
  if (config.baseUrl || settings.all().siteUrl || user.role !== 'admin') return;
  const origin = req.headers.origin;
  try {
    const u = new URL(origin);
    if (u.host === req.headers.host && /^https?:$/.test(u.protocol)) settings.update({ siteUrl: u.origin });
  } catch { /* sem Origin (ex.: API): ignora */ }
}

// ---------------- Autenticação ----------------
router.post('/auth/setup', rateLimit('setup', 10, 15 * 60e3), (req, res) => {
  if (auth.userCount() > 0) return res.status(409).json({ error: 'O sistema já foi configurado' });
  if (auth.isPlaceholderToken()) return res.status(403).json({ error: 'O SETUP_TOKEN ainda é o de exemplo ("troque-este-codigo"). Edite o app no ZimaOS, troque o valor e salve.' });
  const token = auth.setupToken();
  if (token && !auth.safeEqual(String(req.body?.setupToken || ''), token)) return res.status(403).json({ error: 'Token de instalação inválido (veja o log do servidor ou a variável SETUP_TOKEN)' });
  const id = auth.createUser({ ...req.body, role: 'admin' });
  if (req.body.siteName) settings.update({ siteName: sec.cleanText(req.body.siteName, 60), authorName: sec.cleanText(req.body.name || '', 80) });
  const user = db.get().prepare('SELECT * FROM users WHERE id = ?').get(id);
  req.user = user;
  auth.audit(req, 'setup', user.email);
  learnSiteUrl(req, user);
  auth.setSessionCookie(res, user);
  res.status(201).json({ user: auth.publicUser(user) });
});

router.post('/auth/login', rateLimit('login', 10, 15 * 60e3), (req, res) => {
  const email = sec.cleanText(req.body?.email, 254).trim().toLowerCase();
  const password = String(req.body?.password ?? '').slice(0, 200);
  if (sec.loginLocked(email)) {
    auth.audit(req, 'login.locked', email);
    return res.status(429).json({ error: 'Muitas tentativas. Conta bloqueada por 15 minutos.' });
  }
  const user = auth.authenticate(email, password);
  if (!user) {
    sec.loginFailed(email);
    auth.audit(req, 'login.fail', email);
    return res.status(401).json({ error: 'E-mail ou senha incorretos' });
  }
  sec.loginSucceeded(email);
  req.user = user;
  auth.audit(req, 'login.ok');
  learnSiteUrl(req, user);
  auth.setSessionCookie(res, user);
  res.json({ user: auth.publicUser(user) });
});

/** "Esqueci minha senha": resposta sempre igual (não revela quais e-mails têm conta). */
router.post('/auth/forgot', rateLimit('forgot', 5, 15 * 60e3), (req, res) => {
  const email = sec.cleanText(req.body?.email, 254).trim().toLowerCase();
  const generic = { ok: true, message: 'Se este e-mail tiver uma conta, enviamos um link para criar uma nova senha. Confira também a caixa de spam.' };
  if (!auth.EMAIL_RE.test(email)) return res.status(400).json({ error: 'E-mail inválido' });
  if (!mail.isConfigured() || !mail.siteUrl()) return res.status(503).json({ error: 'O envio de e-mail não está configurado. Peça ao administrador para redefinir sua senha.' });
  const user = db.get().prepare('SELECT * FROM users WHERE email = ?').get(email);
  // No máximo 3 pedidos por conta a cada hora (evita lotar a caixa de alguém)
  if (user && !sec.hit(`forgot-user:${user.id}`, 3, 60 * 60e3).over) {
    auth.audit(req, 'password.forgot', email);
    notify.background('redefinição de senha', () => notify.sendPasswordReset(user));
  }
  res.json(generic);
});

/** Cria a nova senha a partir do link (de "esqueci" ou do convite). */
router.post('/auth/reset', rateLimit('reset', 10, 15 * 60e3), (req, res) => {
  const { token, password } = req.body || {};
  const err = auth.validatePassword(password);
  if (err) return res.status(400).json({ error: err });
  const row = notify.consumeResetToken(String(token || ''));
  if (!row) return res.status(400).json({ error: 'Link inválido ou expirado. Peça um novo em “Esqueci minha senha”.' });
  db.get().prepare('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?').run(auth.hashPassword(password), row.user_id);
  const user = db.get().prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  req.user = user;
  sec.loginSucceeded(user.email); // desbloqueia a conta, se estava bloqueada por tentativas
  auth.audit(req, row.purpose === 'invite' ? 'invite.accepted' : 'password.reset', user.email);
  auth.setSessionCookie(res, user);
  res.json({ user: auth.publicUser(user) });
});

router.post('/auth/logout', (req, res) => {
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

/** Encerra a sessão em todos os aparelhos (invalida todos os cookies emitidos). */
router.post('/auth/logout-all', auth.requireUser, (req, res) => {
  auth.bumpSessionVersion(req.user.id);
  auth.audit(req, 'logout.all');
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/auth/me', (req, res) => res.json({ user: auth.publicUser(req.user), needsSetup: auth.userCount() === 0, needsSetupToken: !!auth.setupToken() }));

/** Foto de perfil: só arquivos enviados ao próprio site ou links https (nada de javascript:, data: etc.). */
const AVATAR_RE = /^(\/uploads\/[\w.-]+|https:\/\/[^\s"'<>]+)$/i;

router.put('/auth/me', auth.requireUser, (req, res) => {
  const { name, bio, avatar, email, password, currentPassword } = req.body || {};
  const d = db.get();
  const me = req.user;
  const changes = {};
  if (name !== undefined) {
    changes.name = sec.cleanText(name, 80).trim();
    if (!changes.name) return res.status(400).json({ error: 'Informe seu nome' });
  }
  if (bio !== undefined) changes.bio = sec.cleanText(bio, 2000);
  if (avatar !== undefined) {
    changes.avatar = String(avatar ?? '').trim();
    if (changes.avatar && (changes.avatar.length > 500 || !AVATAR_RE.test(changes.avatar))) return res.status(400).json({ error: 'Foto inválida: envie uma imagem ou use um link https' });
  }
  const newEmail = email !== undefined ? sec.cleanText(email, 254).trim().toLowerCase() : '';
  const emailChanged = newEmail && newEmail !== String(me.email).toLowerCase();
  // Trocar e-mail ou senha exige a senha atual (protege contra alguém usando um aparelho já logado)
  if (emailChanged || password) {
    if (req.viaApiKey) return forbid(res, 'Troque e-mail e senha pelo painel');
    if (!auth.verifyPassword(String(currentPassword ?? ''), me.password_hash)) return res.status(400).json({ error: 'Senha atual incorreta', field: 'currentPassword' });
  }
  if (emailChanged) {
    if (!auth.EMAIL_RE.test(newEmail)) return res.status(400).json({ error: 'E-mail inválido', field: 'email' });
    if (d.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(newEmail, me.id)) return res.status(409).json({ error: 'Este e-mail já é usado por outra conta', field: 'email' });
    changes.email = newEmail;
  }
  if (password) {
    const err = auth.validatePassword(String(password));
    if (err) return res.status(400).json({ error: err, field: 'password' });
  }
  const cols = Object.keys(changes);
  if (cols.length) d.prepare(`UPDATE users SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => changes[c]), me.id);
  if (password) {
    d.prepare('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?').run(auth.hashPassword(String(password)), me.id);
    auth.audit(req, 'password.change');
  }
  if (emailChanged) auth.audit(req, 'email.change', `${me.email} → ${newEmail}`);
  if (cols.some((c) => c !== 'email')) auth.audit(req, 'profile.update', cols.filter((c) => c !== 'email').join(','));
  const user = d.prepare('SELECT * FROM users WHERE id = ?').get(me.id);
  if (password) auth.setSessionCookie(res, user); // mantém este aparelho logado, derruba os outros
  if (emailChanged) notify.notifyAccountChange(me.email, user, 'email');
  if (password) notify.notifyAccountChange(user.email, user, 'password');
  res.json({ user: auth.publicUser(user) });
});

// ---------------- Usuários (admin) ----------------
router.get('/users', auth.requireAdmin, (req, res) => res.json({ items: db.get().prepare('SELECT * FROM users ORDER BY id').all().map(auth.publicUser) }));
router.post('/users', auth.requireAdmin, wrap(async (req, res) => {
  const body = { ...req.body };
  // Convite: a pessoa cria a própria senha pelo link (o admin não precisa saber nem enviar senha)
  const invite = body.invite === true || body.invite === 'on' || body.invite === 'true';
  if (invite) {
    if (!mail.isConfigured() || !mail.siteUrl()) return res.status(400).json({ error: 'Para convidar por e-mail, configure o SMTP e o endereço do site' });
    body.password = `Inv-${require('node:crypto').randomBytes(24).toString('base64url')}`;
  }
  const id = auth.createUser({ ...body, role: body.role === 'admin' ? 'admin' : 'author' });
  const user = db.get().prepare('SELECT * FROM users WHERE id = ?').get(id);
  auth.audit(req, invite ? 'user.invite' : 'user.create', user.email);
  let warning;
  if (invite) {
    try { await notify.sendInvite(user, req.user.name); } catch (e) { warning = `Usuário criado, mas o convite não foi enviado: ${e.message}`; }
  }
  res.status(201).json({ user: auth.publicUser(user), invited: invite && !warning, warning });
}));
router.get('/users/:id', auth.requireAdmin, (req, res) => {
  const user = db.get().prepare('SELECT * FROM users WHERE id = ?').get(idParam(req.params.id));
  if (!user) return notFound(res, 'Usuário não encontrado');
  res.json({ user: auth.publicUser(user) });
});
/** Admin altera nome, bio, foto e papel de outra conta (senha e e-mail só pela própria pessoa ou pelo convite). */
router.put('/users/:id', auth.requireAdmin, (req, res) => {
  const d = db.get();
  const user = d.prepare('SELECT * FROM users WHERE id = ?').get(idParam(req.params.id));
  if (!user) return notFound(res, 'Usuário não encontrado');
  const b = req.body || {};
  const ch = {};
  if (b.name !== undefined) { ch.name = sec.cleanText(b.name, 80).trim(); if (!ch.name) return res.status(400).json({ error: 'Informe o nome' }); }
  if (b.bio !== undefined) ch.bio = sec.cleanText(b.bio, 2000);
  if (b.avatar !== undefined) {
    ch.avatar = String(b.avatar ?? '').trim();
    if (ch.avatar && (ch.avatar.length > 500 || !AVATAR_RE.test(ch.avatar))) return res.status(400).json({ error: 'Foto inválida: envie uma imagem ou use um link https' });
  }
  if (b.role !== undefined) {
    if (!['admin', 'author'].includes(b.role)) return res.status(400).json({ error: 'Papel inválido (admin ou author)' });
    if (user.id === req.user.id && b.role !== 'admin') return res.status(400).json({ error: 'Você não pode remover o seu próprio acesso de administrador' });
    ch.role = b.role;
  }
  const cols = Object.keys(ch);
  if (cols.length) d.prepare(`UPDATE users SET ${cols.map((c) => `${c} = ?`).join(', ')}${ch.role && ch.role !== user.role ? ', session_version = session_version + 1' : ''} WHERE id = ?`).run(...cols.map((c) => ch[c]), user.id);
  if (cols.length) auth.audit(req, 'user.update', `${user.email}: ${cols.join(',')}`);
  res.json({ user: auth.publicUser(d.prepare('SELECT * FROM users WHERE id = ?').get(user.id)) });
});
router.post('/users/:id/invite', auth.requireAdmin, wrap(async (req, res) => {
  const user = db.get().prepare('SELECT * FROM users WHERE id = ?').get(idParam(req.params.id));
  if (!user) return notFound(res, 'Usuário não encontrado');
  await notify.sendInvite(user, req.user.name);
  auth.audit(req, 'user.reinvite', user.email);
  res.json({ ok: true });
}));
router.delete('/users/:id', auth.requireAdmin, (req, res) => {
  const id = idParam(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'Você não pode remover a si mesmo' });
  const target = db.get().prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return notFound(res, 'Usuário não encontrado');
  db.get().prepare('DELETE FROM users WHERE id = ?').run(id);
  auth.audit(req, 'user.delete', target.email);
  res.json({ ok: true });
});

// ---------------- Chaves de API ----------------
router.get('/keys', auth.requireUser, (req, res) => {
  res.json({ items: db.get().prepare('SELECT id, name, prefix, last_used_at, created_at FROM api_keys WHERE user_id = ? ORDER BY id DESC').all(req.user.id) });
});
router.post('/keys', auth.requireUser, rateLimit('keys', 20, 60 * 60e3), (req, res) => {
  if (req.viaApiKey) return forbid(res, 'Crie chaves pelo painel');
  const n = db.get().prepare('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?').get(req.user.id).n;
  if (n >= 20) return res.status(400).json({ error: 'Limite de 20 chaves por usuário' });
  const k = auth.createApiKey(req.user.id, sec.cleanText(req.body?.name, 60));
  auth.audit(req, 'key.create', k.prefix);
  res.status(201).json(k);
});
// Aplicativos conectados por OAuth (ex.: Claude): ver e desconectar
router.get('/oauth/apps', auth.requireUser, (req, res) => res.json({ enabled: require('../oauth').enabled(), items: require('../oauth').appsFor(req.user.id) }));
router.delete('/oauth/apps/:id', auth.requireUser, (req, res) => {
  const n = require('../oauth').revokeApp(req.user.id, req.params.id);
  if (!n) return notFound(res, 'Aplicativo não encontrado');
  auth.audit(req, 'oauth.revoke', req.params.id);
  res.json({ ok: true });
});
router.delete('/keys/:id', auth.requireUser, (req, res) => {
  // Filtra pelo dono: o ID vindo da tela nunca é suficiente
  const r = db.get().prepare('DELETE FROM api_keys WHERE id = ? AND user_id = ?').run(idParam(req.params.id), req.user.id);
  if (!r.changes) return notFound(res, 'Chave não encontrada');
  auth.audit(req, 'key.delete', req.params.id);
  res.json({ ok: true });
});

// ---------------- Receitas ----------------
/** Visibilidade: visitante vê só publicadas; autor vê publicadas + as suas; admin vê tudo. */
function visibility(req) {
  if (!req.user) return { status: 'published' };
  if (isAdmin(req)) return { status: req.query.status && ['draft', 'published'].includes(req.query.status) ? req.query.status : 'any' };
  return { status: req.query.status && ['draft', 'published'].includes(req.query.status) ? req.query.status : 'any', ownerId: req.user.id };
}
function canView(req, r) {
  return !!r && (r.status === 'published' || auth.canEditRecipe(req.user, r));
}

router.get('/recipes', (req, res) => {
  const q = req.query;
  const str = (v, max = 200) => (v === undefined ? undefined : sec.cleanText(Array.isArray(v) ? v[0] : v, max));
  const result = recipes.search({
    q: str(q.q), code: str(q.code, 40), category: str(q.category, 80), tag: str(q.tag, 40), diet: str(q.diet, 40), maxTime: str(q.maxTime, 6), difficulty: str(q.difficulty, 1),
    ingredients: str(q.ingredients, 500), sort: str(q.sort, 10), page: str(q.page, 6), perPage: str(q.perPage || q.limit, 3), featured: q.featured === '1' || q.featured === 'true',
    authorId: q.mine === '1' && req.user ? req.user.id : undefined,
    ...visibility(req),
  });
  res.json({ ...result, items: result.items.map((r) => recipes.toPublic(r, baseUrl(req))), exactCode: result.exactCode ? recipes.toPublic(result.exactCode, baseUrl(req)) : null });
});

router.get('/search/suggest', (req, res) => res.json({ items: recipes.suggest(sec.cleanText(req.query.q, 100), 8) }));

router.get('/recipes/code/:code', (req, res) => {
  const r = recipes.getByCode(req.params.code);
  if (!canView(req, r)) return notFound(res, 'Nenhuma receita com este código');
  res.json(recipes.toPublic(r, baseUrl(req)));
});

router.get('/recipes/random', (req, res) => {
  const cat = req.query.category ? sec.cleanText(req.query.category, 80) : '';
  const row = db.get().prepare(`SELECT r.id FROM recipes r LEFT JOIN categories c ON c.id = r.category_id WHERE r.status = 'published'${cat ? ' AND (c.slug = ? OR c.name = ? COLLATE NOCASE)' : ''} ORDER BY random() LIMIT 1`).get(...(cat ? [cat, cat] : []));
  if (!row) return notFound(res, 'Nenhuma receita publicada');
  res.json(recipes.toPublic(recipes.getById(row.id), baseUrl(req)));
});

router.get('/recipes/:ref/related', (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!canView(req, r)) return notFound(res, 'Receita não encontrada');
  const n = Math.min(12, Math.max(1, Number(req.query.limit) || 4));
  res.json({ items: recipes.related(r, n).map((x) => recipes.toPublic(x, baseUrl(req))) });
});

router.get('/recipes/:ref', (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!canView(req, r)) return notFound(res, 'Receita não encontrada');
  const out = recipes.toPublic(r, baseUrl(req));
  out.products = recipes.products(r.id).map((p) => ({ id: p.id, title: p.title, image: p.image, price: p.price, url: `${baseUrl(req)}/go/${p.id}` }));
  res.json(out);
});

/** Converte "category" (nome) em category_id. Só administradores criam categorias novas. */
function mapCategory(data, req) {
  if (data.category && !data.category_id) {
    const name = sec.cleanText(String(data.category), 60).trim();
    const d = db.get();
    let c = d.prepare('SELECT id FROM categories WHERE name = ? COLLATE NOCASE OR slug = ?').get(name, u.slugify(name));
    if (!c && name && isAdmin(req) && data.createCategory !== false) {
      d.prepare('INSERT OR IGNORE INTO categories (name, slug, icon) VALUES (?, ?, ?)').run(name, u.slugify(name), require('../cover').categoryEmoji(name));
      c = d.prepare('SELECT id FROM categories WHERE slug = ?').get(u.slugify(name));
    }
    if (c) data.category_id = c.id;
  }
  if (data.category_id && !db.get().prepare('SELECT 1 FROM categories WHERE id = ?').get(Number(data.category_id))) data.category_id = null;
  delete data.category;
  // Campos que o cliente não pode definir
  for (const k of ['author_id', 'views', 'cooked', 'created_at', 'updated_at', 'published_at', 'slug', 'id']) delete data[k];
  if (!isAdmin(req)) delete data.featured;
  return data;
}

/**
 * Prevenção de duplicidade: duplicata EXATA de receita existente é recusada (409);
 * parecidas são aceitas com "avisos_duplicidade" na resposta.
 */
function duplicateCheck(input) {
  let normalized;
  try { normalized = recipes.normalizeInput({ ...input }); } catch { return { exatas: [], parecidas: [] }; } // a validação normal mostra o erro
  if (!normalized.title) return { exatas: [], parecidas: [] };
  return require('../dedupe').check(normalized);
}
const duplicateError = (dup) => Object.assign(new Error(`Receita duplicada: já existe #${dup.exatas[0].codigo} "${dup.exatas[0].titulo}" com o mesmo conteúdo. Edite a existente ou mude a receita.`), { status: 409, duplicada_de: dup.exatas });

router.post('/recipes', auth.requireUser, (req, res) => {
  const dup = duplicateCheck(req.body || {});
  if (dup.exatas.length) return res.status(409).json({ error: duplicateError(dup).message, duplicada_de: dup.exatas });
  const r = recipes.create(mapCategory({ ...req.body }, req), req.user.id);
  auth.audit(req, 'recipe.create', r.code);
  res.status(201).json({ ...recipes.toPublic(r, baseUrl(req)), ...(dup.parecidas.length ? { avisos_duplicidade: dup.parecidas } : {}) });
});

const updateRecipe = (req, res) => {
  const current = recipes.find(req.params.ref);
  if (!current) return notFound(res, 'Receita não encontrada');
  if (!auth.canEditRecipe(req.user, current)) return canView(req, current) ? forbid(res, 'Você só pode editar as suas receitas') : notFound(res, 'Receita não encontrada');
  const r = recipes.update(current.id, mapCategory({ ...req.body }, req));
  res.json(recipes.toPublic(r, baseUrl(req)));
};
router.put('/recipes/:ref', auth.requireUser, updateRecipe);
router.patch('/recipes/:ref', auth.requireUser, updateRecipe);

router.delete('/recipes/:ref', auth.requireUser, (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!r) return notFound(res, 'Receita não encontrada');
  if (!auth.canEditRecipe(req.user, r)) return canView(req, r) ? forbid(res, 'Você só pode excluir as suas receitas') : notFound(res, 'Receita não encontrada');
  recipes.remove(r.id);
  auth.audit(req, 'recipe.delete', r.code);
  res.json({ ok: true });
});

/**
 * Ações em massa: { ids: [1,2,3] | all: true + filter: {q, status, category}, action, value }
 * action: publish | draft | delete | category (value = id ou '' para sem categoria) | feature | unfeature
 * Cada receita passa pela mesma checagem de permissão da edição individual.
 */
const BULK_ACTIONS = ['publish', 'draft', 'delete', 'category', 'feature', 'unfeature'];
router.post('/recipes/bulk', auth.requireUser, rateLimit('bulk', 30, 60e3), (req, res) => {
  const { action, value } = req.body || {};
  if (!BULK_ACTIONS.includes(action)) return res.status(400).json({ error: 'Ação inválida' });
  if ((action === 'feature' || action === 'unfeature') && !isAdmin(req)) return forbid(res, 'Só administradores podem destacar receitas');
  let categoryId = null;
  if (action === 'category' && value !== '' && value !== null && value !== undefined) {
    categoryId = idParam(value);
    if (!db.get().prepare('SELECT 1 FROM categories WHERE id = ?').get(categoryId)) return res.status(400).json({ error: 'Categoria não encontrada' });
  }
  let ids = [];
  if (req.body.all === true) {
    const f = req.body.filter || {};
    const str = (v, max = 200) => (v === undefined || v === null || v === '' ? undefined : sec.cleanText(String(v), max));
    const vis = isAdmin(req) ? { status: ['draft', 'published'].includes(f.status) ? f.status : 'any' } : { status: ['draft', 'published'].includes(f.status) ? f.status : 'any', ownerId: req.user.id };
    for (let page = 1; page <= 50; page++) {
      const r = recipes.search({ q: str(f.q), category: str(f.category, 80), sort: 'updated', page, perPage: 100, authorId: isAdmin(req) ? undefined : req.user.id, ...vis });
      ids.push(...r.items.map((x) => x.id));
      if (page >= r.pages) break;
    }
  } else {
    if (!Array.isArray(req.body.ids) || !req.body.ids.length) return res.status(400).json({ error: 'Nenhuma receita selecionada' });
    if (req.body.ids.length > 5000) return res.status(413).json({ error: 'Máximo de 5000 receitas por vez' });
    ids = [...new Set(req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  }
  let done = 0;
  let denied = 0;
  db.tx(() => {
    for (const id of ids) {
      const r = recipes.getById(id);
      if (!r) continue;
      if (!auth.canEditRecipe(req.user, r)) { denied++; continue; }
      if (action === 'delete') recipes.remove(id);
      else if (action === 'publish') { if (r.status !== 'published') recipes.update(id, { status: 'published' }); }
      else if (action === 'draft') { if (r.status !== 'draft') recipes.update(id, { status: 'draft' }); }
      else if (action === 'category') recipes.update(id, { category_id: categoryId });
      else recipes.update(id, { featured: action === 'feature' });
      done++;
    }
  });
  auth.audit(req, `recipe.bulk.${action}`, `${done} receitas${categoryId ? ` → categoria ${categoryId}` : ''}`);
  res.json({ ok: true, done, denied });
});

router.post('/recipes/:ref/duplicate', auth.requireUser, (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!canView(req, r)) return notFound(res, 'Receita não encontrada');
  const { code, slug, id, ...pub } = recipes.toPublic(r);
  const copy = recipes.create({ ...pub, title: `${r.title} (cópia)`.slice(0, 200), status: 'draft', featured: false, category_id: r.category_id, products: recipes.products(r.id).map((p) => p.id) }, req.user.id);
  res.status(201).json(recipes.toPublic(copy, baseUrl(req)));
});

router.post('/recipes/:ref/vote', rateLimit('vote', 30, 60e3), (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!r || r.status !== 'published') return notFound(res, 'Receita não encontrada');
  const value = Number(req.body?.value);
  const voter = String(req.body?.voter || '');
  if (![1, -1, 0].includes(value)) return res.status(400).json({ error: 'Voto inválido' });
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(voter)) return res.status(400).json({ error: 'Identificador inválido' });
  const h = (s) => crypto.createHash('sha256').update(`${s}|${config.secret}`).digest('hex').slice(0, 32);
  res.json(recipes.vote(r.id, h(voter), h(req.ip || ''), value));
});

// Visualização real: enviada pelo navegador depois de alguns segundos com a página aberta.
// Não conta robôs (não executam o script ou se identificam), a equipe do site, nem a mesma pessoa de novo em 30 min.
const NOT_HUMAN = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|pinterest|headless|lighthouse|pagespeed|curl|wget|python|axios|node-fetch|okhttp|go-http|java\/|monitor|uptime|scan|check/i;
router.post('/recipes/:ref/view', rateLimit('view', 60, 60e3), (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!r || r.status !== 'published') return notFound(res, 'Receita não encontrada');
  let counted = false;
  if (!auth.isStaffDevice(req) && !NOT_HUMAN.test(req.get('user-agent') || '') && !sec.hit(`view:${req.ip}:${r.id}`, 1, 30 * 60e3).over) {
    recipes.incrementViews(r.id);
    counted = true;
  }
  res.json({ counted });
});

router.post('/recipes/:ref/cooked', rateLimit('cooked', 20, 60e3), (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!r || r.status !== 'published') return notFound(res, 'Receita não encontrada');
  recipes.incrementCooked(r.id);
  res.json({ cooked: r.cooked + 1 });
});

// ---------------- Duplicidades: auditoria, remoção segura com backup e restauração (admin) ----------------
const dedupe = () => require('../dedupe');
router.get('/duplicadas', auth.requireAdmin, rateLimit('dedupe', 30, 60e3), (req, res) => {
  const preservar = String(req.query.preservar || 'KYM9J5').split(',').filter(Boolean);
  res.json(dedupe().audit({ preservar, incluirVariacoes: req.query.variacoes !== '0', limiteGrupos: Math.min(500, Number(req.query.limite) || 200) }));
});
router.post('/duplicadas/verificar', auth.requireUser, (req, res) => res.json(duplicateCheck(req.body || {})));
router.post('/duplicadas/remover', auth.requireAdmin, rateLimit('dedupe', 30, 60e3), (req, res) => {
  const b = req.body || {};
  const simular = b.simular !== false;
  if (!simular && b.autorizacao_explicita !== true) return res.status(400).json({ error: 'Para excluir, envie simular: false e autorizacao_explicita: true (depois de revisar a simulação).' });
  if (!simular && !b.idempotency_key) return res.status(400).json({ error: 'Para excluir, envie uma idempotency_key.' });
  const { idemGet, idemSet } = require('../mcp-images');
  const ctx = { user: req.user };
  if (!simular) { const cached = idemGet(ctx, 'remover_receitas_duplicadas_lote', b.idempotency_key); if (cached) return res.json(cached); }
  const out = dedupe().remove({
    simular, somenteExatas: b.somente_duplicidades_exatas !== false, preservar: Array.isArray(b.preservar_codigos) ? b.preservar_codigos : ['KYM9J5'],
    criarBackup: b.criar_backup !== false, redirecionar: b.criar_redirecionamentos_301 !== false, preservarArquivos: b.preservar_arquivos !== false,
    mesclar: b.mesclar_interacoes !== false, gruposAprovados: Array.isArray(b.grupos_aprovados) ? b.grupos_aprovados : null, user: req.user,
    audit: (a, dtl) => auth.audit(req, a, dtl),
  });
  if (!simular) idemSet(ctx, 'remover_receitas_duplicadas_lote', b.idempotency_key, out);
  res.json(out);
});
router.post('/duplicadas/restaurar', auth.requireAdmin, (req, res) => {
  res.json(dedupe().restore({ loteId: req.body?.lote_id || null, codigos: Array.isArray(req.body?.codigos) ? req.body.codigos : null, audit: (a, dtl) => auth.audit(req, a, dtl) }));
});
router.get('/duplicadas/backups', auth.requireAdmin, (req, res) => res.json({ items: dedupe().backups(200) }));

// ---------------- Produção fotográfica (controlador; o servidor é a fonte de verdade) ----------------
const photo = () => require('../photoprod');
const pctx = (req) => ({ user: req.user, origin: req.authOrigin, userAgent: req.get('x-chef-mcp-user-agent') || req.get('user-agent') || '' });
router.get('/producao-fotos/status', auth.requireAdmin, (req, res) => res.json(photo().status()));
router.post('/producao-fotos/solicitar', auth.requireAdmin, (req, res) => res.json(photo().requestNext(pctx(req), req.body || {})));
router.post('/producao-fotos/resultado', auth.requireAdmin, (req, res) => res.json(photo().recordGeneration(pctx(req), req.body || {})));
router.post('/producao-fotos/avaliacao', auth.requireAdmin, (req, res) => res.json(photo().recordReview(pctx(req), req.body || {})));
router.post('/producao-fotos/publicar', auth.requireAdmin, async (req, res) => res.json(await photo().publish(pctx(req), req.body || {})));
router.post('/producao-fotos/pendente', auth.requireAdmin, (req, res) => res.json(photo().pending(pctx(req), req.body || {})));
router.post('/producao-fotos/concluir', auth.requireAdmin, async (req, res) => res.json(await photo().complete(pctx(req), req.body || {})));
router.get('/producao-fotos/diagnostico', auth.requireAdmin, async (req, res) => res.json(await photo().diagnose()));
// ---------------- Imagens: recebimento universal (qualquer cliente; não publica nada) ----------------
const imgx = () => require('../imgxfer');
router.get('/imagens/capacidades', (req, res) => res.json(imgx().capabilities(baseUrl(req))));
router.post('/imagens/receber', auth.requireUser, wrap(async (req, res) => res.json(await imgx().receive(pctx(req), req.body || {}))));
router.post('/imagens/testar', auth.requireUser, wrap(async (req, res) => res.json(await imgx().testReceive(pctx(req), req.body || {}))));
router.get('/imagens/diagnostico', auth.requireUser, (req, res) => res.json(imgx().diagnose(pctx(req))));
router.post('/imagens/transferencias', auth.requireUser, (req, res) => res.status(201).json(imgx().start(pctx(req), req.body || {}, { baseUrl: baseUrl(req) })));
router.get('/imagens/transferencias/:id', auth.requireUser, (req, res) => res.json(imgx().status(pctx(req), { transferencia_id: req.params.id })));
router.post('/imagens/transferencias/:id/fragmentos', auth.requireUser, (req, res) => res.json(imgx().putChunk(pctx(req), { ...(req.body || {}), transferencia_id: req.params.id })));
router.post('/imagens/transferencias/:id/finalizar', auth.requireUser, wrap(async (req, res) => res.json(await imgx().finish(pctx(req), { transferencia_id: req.params.id }))));
router.delete('/imagens/transferencias/:id', auth.requireUser, (req, res) => res.json(imgx().cancel(pctx(req), { transferencia_id: req.params.id })));
// Upload HTTP complementar: corpo cru + assinatura curta de uso único criada pela sessão autenticada (iniciar_transferencia_imagem)
router.put('/imagens/transferencias/:id/conteudo', rateLimit('img-put', 30, 60e3), (req, res, next) => { imgx().checkUpload(req.params.id, String(req.query.assinatura || ''), Number(req.get('content-length') || 0)); next(); }, express.raw({ type: () => true, limit: '26mb' }), (req, res) => res.json(imgx().putContent(req.params.id, String(req.query.assinatura || ''), req.body)));

// ---------------- Motor universal de produção fotográfica 2.0 ----------------
const eng = () => require('../photoengine');
const prov = () => require('../photoproviders');
router.get('/producao-fotos/capacidades', (req, res) => res.json(eng().capabilities(baseUrl(req))));
router.post('/producao-fotos/tarefa', auth.requireAdmin, (req, res) => res.json(eng().nextTask(pctx(req), req.body || {}, baseUrl(req))));
router.post('/producao-fotos/autorizar', auth.requireAdmin, (req, res) => res.json(eng().authorize(pctx(req), req.body || {})));
router.post('/producao-fotos/entregar', auth.requireAdmin, wrap(async (req, res) => res.json(await eng().deliver(pctx(req), req.body || {}))));
router.post('/producao-fotos/arquivo', auth.requireAdmin, wrap(async (req, res) => res.json(await eng().attach(pctx(req), req.body || {}))));
router.post('/producao-fotos/avaliar-imagem', auth.requireAdmin, (req, res) => res.json(eng().review(pctx(req), req.body || {})));
router.post('/producao-fotos/publicacao', auth.requireAdmin, (req, res) => res.status(202).json(eng().requestPublish(pctx(req), req.body || {})));
router.get('/producao-fotos/consulta', auth.requireAdmin, (req, res) => res.json(eng().consult(pctx(req), req.query || {})));
router.get('/producao-fotos/pendencias', auth.requireAdmin, (req, res) => res.json(eng().listPending(pctx(req), req.query || {})));
router.post('/producao-fotos/reconciliar', auth.requireAdmin, wrap(async (req, res) => { auth.audit(req, 'fotos.reconciliar'); res.json(await eng().reconcile(pctx(req))); }));
router.get('/producao-fotos/diagnostico-universal', auth.requireAdmin, wrap(async (req, res) => res.json(await eng().diagnose(pctx(req), baseUrl(req)))));
router.post('/producao-fotos/anexar', auth.requireAdmin, wrap(async (req, res) => { auth.audit(req, 'fotos.anexar', String(req.body?.codigo_receita || '').slice(0, 16)); res.json(await eng().manualAttach(pctx(req), req.body || {})); }));
router.post('/producao-fotos/integrado', auth.requireAdmin, (req, res) => { auth.audit(req, 'fotos.integrado', String(req.body?.fornecedor || '').slice(0, 40)); res.status(202).json(eng().integratedGenerate(pctx(req), req.body || {})); });
router.get('/producao-fotos/operacoes', auth.requireAdmin, (req, res) => res.json({ items: db.get().prepare(`SELECT id, kind, job_id, attempt_id, provider_id, state, tries, max_tries, error_code, error_message, next_run_at, created_by, created_at, finished_at FROM photo_operations ${req.query.estado ? 'WHERE state = ?' : ''} ORDER BY created_at DESC LIMIT 100`).all(...(req.query.estado ? [String(req.query.estado).slice(0, 20)] : [])) }));
router.post('/producao-fotos/operacoes/:id/reenviar', auth.requireAdmin, (req, res) => {
  const d = db.get();
  const op = d.prepare('SELECT * FROM photo_operations WHERE id = ?').get(String(req.params.id));
  if (!op) return notFound(res, 'Operação não encontrada');
  if (op.kind !== 'publicar') return res.status(409).json({ error: 'Só operações de publicação podem ser reenviadas (gerar de novo exigiria nova autorização)', codigo_erro: 'reenvio_nao_permitido' });
  auth.audit(req, 'fotos.reenviar', op.id);
  // Se o trabalho foi para revisão manual depois da falha, devolve para "aprovada" (a avaliação e o arquivo continuam valendo)
  require('../db').tx(() => { const j = d.prepare('SELECT * FROM photo_jobs WHERE id = ?').get(op.job_id); if (j?.state === 'manual_review') require('../photoprod')._internal.move(d, j, 'approved', { actor: req.user.email, attempt: op.attempt_id, detail: 'reenvio pelo administrador' }); }, { immediate: true });
  res.json(eng().requestPublish(pctx(req), { tentativa_id: op.attempt_id }));
});
router.post('/producao-fotos/operacoes/:id/cancelar', auth.requireAdmin, (req, res) => {
  const n = db.get().prepare("UPDATE photo_operations SET state = 'cancelled', finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND state IN ('queued', 'retry_wait')").run(String(req.params.id)).changes;
  auth.audit(req, 'fotos.operacao.cancelar', String(req.params.id).slice(0, 40));
  res.json({ status: n ? 'ok' : 'nada_mudou', cancelada: !!n });
});
router.get('/producao-fotos/worker', auth.requireAdmin, (req, res) => res.json(require('../photoworker').state()));
router.get('/producao-fotos/limites', auth.requireAdmin, (req, res) => res.json({ limites: require('../photoprod').limits(), padrao: require('../photoprod')._internal.LIMIT_DEFAULTS }));
router.put('/producao-fotos/limites', auth.requireAdmin, (req, res) => {
  const P = require('../photoprod');
  const b = req.body || {};
  const cur = (() => { try { return JSON.parse(db.get().prepare('SELECT data FROM photo_limits WHERE id = 1').get()?.data || '{}'); } catch { return {}; } })();
  const next = { ...cur };
  for (const k of Object.keys(P._internal.LIMIT_DEFAULTS)) {
    if (b[k] === undefined || b[k] === '') continue;
    const n = Number(b[k]);
    if (!Number.isFinite(n) || n < 0 || n > 1e9) return res.status(400).json({ error: `${k} inválido`, codigo_erro: 'valor_invalido' });
    next[k] = n;
  }
  if (b.automatico_fornecedor !== undefined) {
    const id = String(b.automatico_fornecedor || '');
    if (id && !prov().get(id)) return res.status(400).json({ error: 'Fornecedor inexistente', codigo_erro: 'fornecedor_inexistente' });
    next.automatico_fornecedor = id;
  }
  db.get().prepare("INSERT INTO photo_limits (id, data, updated_by, updated_at) VALUES (1, ?, ?, datetime('now')) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_by = excluded.updated_by, updated_at = excluded.updated_at").run(JSON.stringify(next), req.user.email);
  auth.audit(req, 'fotos.limites', JSON.stringify(next).slice(0, 200));
  res.json({ limites: P.limits(), automatico_fornecedor: next.automatico_fornecedor || '' });
});
router.get('/producao-fotos/fornecedores', auth.requireAdmin, (req, res) => res.json({ items: prov().list().map((p) => prov().publicView(p, { admin: true })), tipos: prov().KINDS }));
router.put('/producao-fotos/fornecedores/:id', auth.requireAdmin, (req, res) => {
  const out = prov().save(pctx(req), String(req.params.id), req.body || {});
  auth.audit(req, 'fotos.fornecedor', `${out.id}: ${out.ativo ? 'ativo' : 'desativado'}`);
  res.json(out);
});
// Webhook de fornecedor integrado: HMAC-SHA256 + timestamp + nonce (anti-replay); sem sessão (o segredo é a autenticação)
router.post('/producao-fotos/webhook/:provider', rateLimit('photo-webhook', 120, 60e3), wrap(async (req, res) => {
  const P = prov();
  const p = P.verifyWebhook(String(req.params.provider), { timestamp: req.get('x-chef-timestamp'), nonce: req.get('x-chef-nonce'), signature: req.get('x-chef-signature'), raw: req.rawBody });
  const ad = P.ADAPTERS[p.kind];
  if (!ad?.webhook) return res.status(404).json({ error: 'Este fornecedor não aceita webhook', codigo_erro: 'webhook_desconhecido' });
  const w = ad.webhook(req.body || {});
  const d = db.get();
  const at = d.prepare("SELECT * FROM photo_generation_attempts WHERE provider_id = ? AND external_ref = ? AND state IN ('authorized', 'generating')").get(p.id, w.externalId);
  if (!at) return res.json({ status: 'ignorado', motivo: 'pedido desconhecido ou já resolvido' });
  if (w.pending) return res.json({ status: 'ok', pendente: true });
  if (w.failed) return res.json({ status: 'ok', registrado: 'falha (o worker confirma pela consulta)' });
  const buf = await P.materialize(w.image, p, P.secretOf(p.id), 60e3);
  const out = await eng().ingestProviderImage(at.id, buf, p.id);
  d.prepare("UPDATE photo_operations SET state = 'done', result = ?, finished_at = datetime('now'), updated_at = datetime('now') WHERE idempotency_key = ? AND state IN ('queued', 'retry_wait')").run(JSON.stringify({ via: 'webhook', sha256: out.sha256 }), `poll_${at.id}`);
  res.json({ status: 'ok', recebido: true, sha256: out.sha256 });
}));

router.post('/producao-fotos/recuperar', auth.requireAdmin, (req, res) => res.json({ status: 'ok', ...photo().recover({ actor: req.user.email }) }));
router.post('/producao-fotos/pausar', auth.requireAdmin, (req, res) => { auth.audit(req, 'fotos.pausar', String(req.body?.motivo || '').slice(0, 200)); res.json(photo().setPaused(pctx(req), true, req.body?.motivo)); });
router.post('/producao-fotos/retomar', auth.requireAdmin, (req, res) => { auth.audit(req, 'fotos.retomar'); res.json(photo().setPaused(pctx(req), false)); });
router.get('/producao-fotos/relatorio', auth.requireAdmin, (req, res) => res.json(photo().report({ dias: Number(req.query.dias) || 14 })));
router.get('/producao-fotos/relatorio.csv', auth.requireAdmin, (req, res) => res.type('text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="producao-fotos.csv"').send(`\ufeff${photo().csv()}`));
router.get('/producao-fotos/trabalhos', auth.requireAdmin, (req, res) => res.json({ items: photo().jobs({ estado: String(req.query.estado || '').slice(0, 30), limite: Number(req.query.limite) || 100 }) }));
router.post('/producao-fotos/trabalhos/:id/acao', auth.requireAdmin, (req, res) => { auth.audit(req, `fotos.${String(req.body?.acao || '').slice(0, 20)}`, String(req.params.id).slice(0, 40)); res.json(photo().adminJob(pctx(req), String(req.params.id), String(req.body?.acao || ''), String(req.body?.nota || '').slice(0, 200))); });
router.get('/producao-fotos/tentativas', auth.requireAdmin, (req, res) => res.json({ items: photo().attempts({ limite: Number(req.query.limite) || 100 }) }));
router.get('/producao-fotos/tentativas/:id/original', auth.requireAdmin, (req, res) => {
  const f = photo().originalFile(String(req.params.id));
  if (!f) return notFound(res, 'Arquivo original não encontrado (só existe para tentativas que chegaram à publicação)');
  res.set('Cache-Control', 'private, no-store').sendFile(f);
});
router.get('/producao-fotos/auditoria', auth.requireAdmin, (req, res) => res.json({ items: photo().auditLog(Number(req.query.limite) || 200) }));

// ---------------- Links quebrados e redirecionamentos 301 ----------------
const rescue = () => require('../linkrescue');
router.get('/links-quebrados', auth.requireAdmin, (req, res) => {
  const status = ['pendentes', 'redirecionados', 'todos'].includes(req.query.status) ? req.query.status : 'pendentes';
  res.json({ items: rescue().brokenLinks({ status, limit: Math.min(1000, Math.max(1, Number(req.query.limite) || 200)) }) });
});
router.delete('/links-quebrados', auth.requireAdmin, (req, res) => {
  const n = rescue().clearBroken(req.query.path ? String(req.query.path) : null);
  auth.audit(req, 'links.limpar', req.query.path ? String(req.query.path).slice(0, 200) : 'todos os pendentes');
  res.json({ removidos: n });
});
router.get('/redirecionamentos', auth.requireAdmin, (req, res) => res.json({ items: rescue().listRedirects(1000) }));
router.post('/redirecionamentos', auth.requireAdmin, (req, res) => {
  const b = req.body || {};
  const r = rescue().addRedirect({ de: b.de, para: b.para, nota: sec.cleanText(b.nota || '', 200), userId: req.user.id });
  auth.audit(req, 'redirecionamento.criar', `${r.path} → ${r.target}`);
  res.status(201).json(r);
});
router.delete('/redirecionamentos/:id', auth.requireAdmin, (req, res) => {
  if (!rescue().removeRedirect(idParam(req.params.id))) return notFound(res, 'Redirecionamento não encontrado');
  auth.audit(req, 'redirecionamento.excluir', String(req.params.id));
  res.json({ ok: true });
});

// ---------------- Comentários e avaliações ----------------
router.get('/recipes/:ref/comments', (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!r || r.status !== 'published') return notFound(res, 'Receita não encontrada');
  res.json({ items: db.get().prepare("SELECT id, name, body, rating, created_at FROM comments WHERE recipe_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 200").all(r.id) });
});

router.post('/recipes/:ref/comments', rateLimit('comment', 5, 60e3), (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!r || r.status !== 'published') return notFound(res, 'Receita não encontrada');
  const { name, body, rating, website } = req.body || {};
  if (website) return res.status(201).json({ ok: true, pending: true }); // honeypot anti-spam
  const n = sec.cleanText(name, 60).trim();
  const b = sec.cleanText(body, 3000).trim();
  const rt = rating ? Math.min(5, Math.max(1, Math.round(Number(rating)) || 1)) : null;
  if (!n || (!b && !rt)) return res.status(400).json({ error: 'Informe seu nome e um comentário ou nota' });
  if ((b.match(/https?:\/\//g) || []).length > 2) return res.status(400).json({ error: 'Comentários com muitos links não são permitidos' });
  const ipHash = crypto.createHash('sha256').update(`${req.ip}${config.secret}`).digest('hex').slice(0, 16);
  const today = db.get().prepare("SELECT COUNT(*) AS n FROM comments WHERE ip_hash = ? AND created_at > datetime('now', '-1 day')").get(ipHash).n;
  if (today >= 30) return res.status(429).json({ error: 'Limite diário de comentários atingido' });
  const status = auth.canEditRecipe(req.user, r) || !settings.all().commentsModeration ? 'approved' : 'pending';
  const info = db.get().prepare('INSERT INTO comments (recipe_id, name, body, rating, status, ip_hash) VALUES (?, ?, ?, ?, ?, ?)').run(r.id, n, b, rt, status, ipHash);
  if (!auth.canEditRecipe(req.user, r)) notify.notifyComment(r, { name: n, body: b, rating: rt, status });
  res.status(201).json({ id: Number(info.lastInsertRowid), pending: status === 'pending' });
});

/** Admin modera todos; autor modera apenas os comentários das próprias receitas. */
function commentScope(req) {
  return isAdmin(req) ? { sql: '', params: [] } : { sql: ' AND r.author_id = ?', params: [req.user.id] };
}
router.get('/comments', auth.requireUser, (req, res) => {
  const status = ['pending', 'approved', 'spam', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  const scope = commentScope(req);
  res.json({
    items: db.get().prepare(`SELECT c.id, c.recipe_id, c.name, c.body, c.rating, c.status, c.created_at, r.title AS recipe_title, r.slug AS recipe_slug FROM comments c JOIN recipes r ON r.id = c.recipe_id WHERE 1=1 ${status === 'all' ? '' : 'AND c.status = ?'}${scope.sql} ORDER BY c.id DESC LIMIT 200`)
      .all(...(status === 'all' ? [] : [status]), ...scope.params),
  });
});
function findComment(req) {
  const scope = commentScope(req);
  return db.get().prepare(`SELECT c.id FROM comments c JOIN recipes r ON r.id = c.recipe_id WHERE c.id = ?${scope.sql}`).get(idParam(req.params.id), ...scope.params);
}
router.patch('/comments/:id', auth.requireUser, (req, res) => {
  const c = findComment(req);
  if (!c) return notFound(res, 'Comentário não encontrado');
  const status = ['approved', 'pending', 'spam'].includes(req.body?.status) ? req.body.status : 'approved';
  db.get().prepare('UPDATE comments SET status = ? WHERE id = ?').run(status, c.id);
  res.json({ ok: true });
});
router.delete('/comments/:id', auth.requireUser, (req, res) => {
  const c = findComment(req);
  if (!c) return notFound(res, 'Comentário não encontrado');
  db.get().prepare('DELETE FROM comments WHERE id = ?').run(c.id);
  res.json({ ok: true });
});

// ---------------- Importação / Exportação ----------------
router.post('/import', auth.requireUser, rateLimit('import', 20, 60e3), wrap(async (req, res) => {
  const { url, save = false, status = 'draft', downloadImages = true } = req.body || {};
  if (!url || typeof url !== 'string' || url.length > 2000) return res.status(400).json({ error: 'Informe a URL' });
  const data = await importer.importFromUrl(url, { downloadImages: downloadImages !== false && downloadImages !== 'false', userId: req.user.id });
  if (!save) return res.json({ preview: data });
  const dup = duplicateCheck({ ...data, status });
  if (dup.exatas.length) return res.status(409).json({ error: duplicateError(dup).message, duplicada_de: dup.exatas, preview: data });
  const r = recipes.create(mapCategory({ ...data, status }, req), req.user.id);
  auth.audit(req, 'recipe.import', url);
  res.status(201).json(recipes.toPublic(r, baseUrl(req)));
}));

/** Importação em lote de JSON (formato desta API ou schema.org Recipe). */
router.post('/import/json', auth.requireUser, rateLimit('import-json', 5, 60e3), (req, res) => {
  const body = req.body;
  const list = Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : [body];
  if (list.length > 500) return res.status(413).json({ error: 'Máximo de 500 receitas por importação' });
  const created = [];
  const errors = [];
  list.forEach((item, i) => {
    try {
      if (!item || typeof item !== 'object') throw new Error('Item inválido');
      const data = /Recipe/.test(String(item['@type'])) ? importer.parseHtml(`<script type="application/ld+json">${JSON.stringify(item).replace(/</g, '\\u003c')}</script>`, 'https://localhost/') : item;
      const { url, rating, category, ...rest } = data;
      const payload = { ...rest, category: typeof category === 'object' && category ? category.name : category };
      if (rest.code && recipes.getByCode(rest.code)) delete payload.code;
      const dup = duplicateCheck(payload);
      if (dup.exatas.length) throw duplicateError(dup);
      created.push(recipes.toPublic(recipes.create(mapCategory(payload, req), req.user.id), baseUrl(req)));
    } catch (e) {
      errors.push({ index: i, error: e.status && e.status < 500 ? e.message : 'Item inválido', ...(e.duplicada_de ? { duplicada_de: e.duplicada_de } : {}) });
    }
  });
  auth.audit(req, 'recipe.import-json', `${created.length}`);
  res.status(created.length ? 201 : 400).json({ created: created.length, items: created, errors });
});

router.get('/export', auth.requireUser, (req, res) => {
  const ids = recipes.allIds();
  const items = [];
  for (const id of ids) {
    const r = recipes.getById(id);
    if (!isAdmin(req) && r.author_id !== req.user.id) continue; // autor exporta só as suas
    items.push({ ...recipes.toPublic(r, baseUrl(req)), products: recipes.products(r.id).map((p) => p.id) });
  }
  auth.audit(req, 'export', `${items.length}`);
  res.setHeader('Content-Disposition', `attachment; filename="receitas-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json({
    exported_at: new Date().toISOString(),
    count: items.length,
    items,
    categories: recipes.categories(),
    products: isAdmin(req) ? db.get().prepare('SELECT * FROM products').all() : [],
  });
});

// ---------------- Upload de fotos e vídeos ----------------
const upload = multer({
  storage: multer.diskStorage({
    destination: config.uploadsDir,
    filename: (_req, _file, cb) => cb(null, `${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}.tmp`),
  }),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 20, fields: 10, fieldSize: 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /^(image\/(jpeg|png|webp|gif|avif)|video\/(mp4|webm|ogg|quicktime|x-m4v))$/.test(file.mimetype);
    cb(ok ? null : Object.assign(new Error('Formato não suportado (use JPG, PNG, WebP, GIF, AVIF, MP4, WebM ou MOV)'), { status: 415 }), ok);
  },
});

/** Confere o conteúdo real (assinatura do arquivo), renomeia com a extensão correta e registra o dono. */
async function finalizeUpload(file, userId) {
  const tmp = path.join(config.uploadsDir, file.filename);
  const fd = fs.openSync(tmp, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  fs.closeSync(fd);
  const mime = sec.sniffMime(head);
  if (!mime) {
    fs.rmSync(tmp, { force: true });
    return null;
  }
  let name = file.filename.replace(/\.tmp$/, sec.EXT_BY_MIME[mime]);
  fs.renameSync(tmp, path.join(config.uploadsDir, name));
  // Fotos viram WebP leve, sem metadados (GPS) e no máximo 2560 px; vídeos ficam como estão
  const opt = await require('../images').optimizeUpload(name, mime);
  name = opt.name;
  if (opt.mime.startsWith('image/')) require('../images').warm(name); // tamanhos mais usados, em segundo plano
  const size = opt.size || file.size;
  db.get().prepare('INSERT INTO uploads (filename, mime, size, original_name, user_id) VALUES (?, ?, ?, ?, ?)').run(name, opt.mime, size, sec.cleanText(file.originalname, 200), userId);
  return { url: `/uploads/${name}`, type: opt.mime.startsWith('video/') ? 'video' : 'image', size, originalSize: file.size, name: sec.cleanText(file.originalname, 200) };
}

router.post('/uploads', auth.requireUser, rateLimit('upload', 60, 60e3), upload.array('files', 20), wrap(async (req, res) => {
  const files = [];
  let rejected = 0;
  for (const f of req.files || []) {
    const out = await finalizeUpload(f, req.user.id);
    if (out) files.push(out); else rejected++;
  }
  if (!files.length) return res.status(rejected ? 415 : 400).json({ error: rejected ? 'O conteúdo do arquivo não é uma imagem/vídeo válido' : 'Nenhum arquivo enviado (campo "files")' });
  res.status(201).json({ files, rejected });
}));

router.post('/uploads/from-url', auth.requireUser, rateLimit('upload', 60, 60e3), wrap(async (req, res) => {
  const url = await importer.downloadImage(String(req.body?.url || '').slice(0, 2000), req.user.id);
  if (!url || !url.startsWith('/uploads/')) return res.status(422).json({ error: 'Não foi possível baixar a imagem' });
  res.status(201).json({ url });
}));

router.get('/uploads', auth.requireUser, (req, res) => {
  const rows = isAdmin(req)
    ? db.get().prepare('SELECT * FROM uploads ORDER BY id DESC LIMIT 300').all()
    : db.get().prepare('SELECT * FROM uploads WHERE user_id = ? ORDER BY id DESC LIMIT 300').all(req.user.id);
  res.json({ items: rows.map((r) => ({ id: r.id, url: `/uploads/${r.filename}`, size: r.size, type: r.mime.startsWith('video/') ? 'video' : 'image', created_at: r.created_at })) });
});

router.delete('/uploads/:id', auth.requireUser, (req, res) => {
  const row = db.get().prepare('SELECT * FROM uploads WHERE id = ?').get(idParam(req.params.id));
  if (!row || (!isAdmin(req) && row.user_id !== req.user.id)) return notFound(res, 'Arquivo não encontrado');
  fs.rmSync(path.join(config.uploadsDir, path.basename(row.filename)), { force: true });
  require('../images').purge(path.basename(row.filename));
  db.get().prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

// ---------------- Categorias e tags ----------------
router.get('/categories', (req, res) => res.json({ items: recipes.categories() }));
router.get('/categories/:ref', (req, res) => {
  const ref = String(req.params.ref);
  const c = recipes.categories().find((x) => String(x.id) === ref || x.slug === ref);
  if (!c) return notFound(res, 'Categoria não encontrada');
  res.json(c);
});
function categoryPayload(b) {
  const name = sec.cleanText(b.name, 60).trim();
  if (!name) throw Object.assign(new Error('Nome é obrigatório'), { status: 400 });
  return [name, u.slugify(b.slug || name), sec.cleanText(b.icon || '', 8).trim() || require('../cover').categoryEmoji(name), sec.cleanText(b.description || '', 500), Math.max(-1000, Math.min(1000, Number(b.position) || 0))];
}
router.post('/categories', auth.requireAdmin, (req, res) => {
  const info = db.get().prepare('INSERT INTO categories (name, slug, icon, description, position) VALUES (?, ?, ?, ?, ?)').run(...categoryPayload(req.body || {}));
  res.status(201).json(db.get().prepare('SELECT * FROM categories WHERE id = ?').get(info.lastInsertRowid));
});
router.put('/categories/:id', auth.requireAdmin, (req, res) => {
  const c = db.get().prepare('SELECT * FROM categories WHERE id = ?').get(idParam(req.params.id));
  if (!c) return notFound(res, 'Categoria não encontrada');
  const payload = categoryPayload({ ...c, ...req.body });
  db.get().prepare('UPDATE categories SET name = ?, slug = ?, icon = ?, description = ?, position = ? WHERE id = ?').run(...payload, c.id);
  if (payload[1] !== c.slug) { // endereço antigo da categoria continua funcionando (301)
    try { require('../linkrescue').addRedirect({ de: `/categoria/${c.slug}`, para: `/categoria/${payload[1]}`, nota: 'Categoria renomeada', origem: 'auto', userId: req.user.id }); } catch { /* não impede a edição */ }
  }
  recipes.reindexAll();
  res.json(db.get().prepare('SELECT * FROM categories WHERE id = ?').get(c.id));
});
router.delete('/categories/:id', auth.requireAdmin, (req, res) => {
  if (!db.get().prepare('DELETE FROM categories WHERE id = ?').run(idParam(req.params.id)).changes) return notFound(res, 'Categoria não encontrada');
  res.json({ ok: true });
});
router.get('/tags', (req, res) => res.json({ items: recipes.allTags(200) }));

// ---------------- Produtos de afiliado (Amazon, Shopee, Mercado Livre) ----------------
// Autores podem listar (para vincular às receitas); só o admin cadastra/edita
router.get('/products', auth.requireUser, (req, res) => res.json({ items: db.get().prepare('SELECT * FROM products ORDER BY id DESC').all() }));
const httpsUrl = (v, what) => {
  const x = String(v || '').trim();
  if (x && (!/^https:\/\/[^\s"'<>]+$/i.test(x) || x.length > 2000)) throw Object.assign(new Error(`${what} inválido (use https://)`), { status: 400 });
  return x;
};
function productPayload(b, current = {}) {
  const p = { ...current, ...b };
  const store = Object.hasOwn(affiliates.STORES, p.store) ? p.store : 'amazon';
  const asin = store === 'amazon' ? String(p.asin || u.extractAsin(p.url) || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) : '';
  const title = sec.cleanText(p.title, 200).trim();
  if (!title) throw Object.assign(new Error('Título do produto é obrigatório'), { status: 400 });
  const url = httpsUrl(p.url, 'Link');
  if (!asin && !url) throw Object.assign(new Error(store === 'amazon' ? 'Informe o ASIN ou o link do produto' : 'Informe o link do produto'), { status: 400 });
  if (p.image && !/^(https:\/\/|\/uploads\/)[^\s"'<>]+$/i.test(p.image)) throw Object.assign(new Error('URL da imagem inválida'), { status: 400 });
  const utensil = String(p.utensil || '').trim();
  if (utensil && !utensils.BY_KEY.has(utensils.baseKey(utensil))) throw Object.assign(new Error('Utensílio desconhecido'), { status: 400 });
  const priceValue = p.price_value === '' || p.price_value === null || p.price_value === undefined ? null : Number(p.price_value);
  return {
    title, asin, url, image: String(p.image || ''), price: sec.cleanText(p.price || '', 40), description: sec.cleanText(p.description || '', 300), badge: sec.cleanText(p.badge || '', 30),
    keywords: sec.cleanText(p.keywords || '', 300), active: p.active === false || p.active === 0 || p.active === '0' ? 0 : 1,
    store, external_id: sec.cleanText(p.external_id || asin || '', 60), source_url: /^[A-Z0-9]{10}$/i.test(p.source_url || '') ? String(p.source_url).toUpperCase() : httpsUrl(p.source_url, 'Link de origem'),
    aff_url: httpsUrl(p.aff_url, 'Link de afiliado'), price_value: Number.isFinite(priceValue) && priceValue > 0 ? priceValue : null,
    utensil: /^[a-z-]+(:\d{2}(x\d{2})?)?$/.test(utensil) ? utensil : '', category: p.category === 'cozinha' ? 'cozinha' : '',
    available: p.available === false || p.available === 0 ? 0 : 1,
  };
}
const PRODUCT_COLS = ['title', 'asin', 'url', 'image', 'price', 'description', 'badge', 'keywords', 'active', 'store', 'external_id', 'source_url', 'aff_url', 'price_value', 'utensil', 'category', 'available'];
const getProduct = (id) => db.get().prepare('SELECT * FROM products WHERE id = ?').get(id);
router.get('/products/:id', auth.requireUser, (req, res) => {
  const p = getProduct(idParam(req.params.id));
  if (!p) return notFound(res, 'Produto não encontrado');
  res.json(p);
});
router.post('/products', auth.requireAdmin, (req, res) => {
  const v = productPayload(req.body || {});
  const dup = v.external_id ? db.get().prepare('SELECT id, title FROM products WHERE store = ? AND external_id = ?').get(v.store, v.external_id) : null;
  if (dup) return res.status(409).json({ error: `Esse produto já está cadastrado: “${dup.title}”`, id: dup.id });
  const info = db.get().prepare(`INSERT INTO products (${PRODUCT_COLS.join(', ')}, refreshed_at) VALUES (${PRODUCT_COLS.map(() => '?').join(', ')}, ${v.source_url ? "datetime('now')" : 'NULL'})`).run(...PRODUCT_COLS.map((k) => v[k]));
  pageCache.bump();
  res.status(201).json(getProduct(info.lastInsertRowid));
});
router.put('/products/:id', auth.requireAdmin, (req, res) => {
  const p = getProduct(idParam(req.params.id));
  if (!p) return notFound(res, 'Produto não encontrado');
  const v = productPayload(req.body || {}, p);
  db.get().prepare(`UPDATE products SET ${PRODUCT_COLS.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...PRODUCT_COLS.map((k) => v[k]), p.id);
  pageCache.bump();
  res.json(getProduct(p.id));
});
router.delete('/products/:id', auth.requireAdmin, (req, res) => {
  if (!db.get().prepare('DELETE FROM products WHERE id = ?').run(idParam(req.params.id)).changes) return notFound(res, 'Produto não encontrado');
  pageCache.bump();
  res.json({ ok: true });
});
// Cole o link → dados do produto (não grava; o painel mostra para conferir antes de salvar)
router.post('/products/preview', auth.requireAdmin, async (req, res) => {
  const d = await affiliates.fromUrl(req.body?.url);
  const dup = d.externalId ? db.get().prepare('SELECT id, title FROM products WHERE store = ? AND external_id = ?').get(d.store, d.externalId) : null;
  res.json({ ...d, duplicate: dup || null });
});
router.post('/products/:id/refresh', auth.requireAdmin, async (req, res) => {
  const p = getProduct(idParam(req.params.id));
  if (!p) return notFound(res, 'Produto não encontrado');
  const out = await affiliates.refresh(p);
  pageCache.bump();
  res.json(out);
});
router.post('/products/bulk', auth.requireAdmin, (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 500);
  const action = req.body?.action;
  if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um produto' });
  const q = ids.map(() => '?').join(',');
  const sql = { delete: `DELETE FROM products WHERE id IN (${q})`, activate: `UPDATE products SET active = 1 WHERE id IN (${q})`, deactivate: `UPDATE products SET active = 0 WHERE id IN (${q})` }[action];
  if (!sql) return res.status(400).json({ error: 'Ação inválida' });
  const n = db.get().prepare(sql).run(...ids).changes;
  pageCache.bump();
  res.json({ ok: true, count: n });
});

router.get('/affiliates/status', auth.requireAdmin, (req, res) => {
  const s = settings.all();
  const d = db.get();
  res.json({
    shopee: shopee.status(), amazonTag: s.amazonTag, productAutoRefresh: s.productAutoRefresh, productRefreshHours: s.productRefreshHours, utensilsAuto: s.utensilsAuto, cookModeProducts: s.cookModeProducts,
    counts: d.prepare("SELECT store, COUNT(*) n, SUM(CASE WHEN refresh_error != '' THEN 1 ELSE 0 END) errors FROM products GROUP BY store").all(),
    coverage: affiliates.coverage(), utensils: utensils.options(),
  });
});
router.put('/affiliates/settings', auth.requireAdmin, (req, res) => {
  const b = req.body || {};
  const patch = {};
  for (const k of ['productAutoRefresh', 'utensilsAuto', 'cookModeProducts']) if (k in b) patch[k] = b[k];
  if ('productRefreshHours' in b) patch.productRefreshHours = b.productRefreshHours;
  settings.update(patch);
  res.json({ ok: true });
});
router.put('/affiliates/shopee', auth.requireAdmin, (req, res) => {
  if (shopee.status().fromEnv) return res.status(400).json({ error: 'As credenciais da Shopee estão nas variáveis de ambiente (SHOPEE_APP_ID/SHOPEE_SECRET); altere lá.' });
  shopee.saveCreds(req.body?.appId, req.body?.secret);
  auth.audit(req, 'shopee.credentials', req.body?.appId ? 'salvas' : 'removidas');
  res.json(shopee.status());
});
router.post('/affiliates/shopee/test', auth.requireAdmin, async (req, res) => res.json(await shopee.test()));
router.post('/affiliates/utensils/fill', auth.requireAdmin, async (req, res) => res.json(await affiliates.autoFill({ max: 5 })));

// ---------------- Anúncios (HTML confiável: somente administradores) ----------------
router.get('/ads', auth.requireAdmin, (req, res) => res.json({ slots: AD_SLOTS, items: db.get().prepare('SELECT * FROM ads ORDER BY slot, id').all() }));
function adPayload(b, cur = {}) {
  const a = { ...cur, ...b };
  if (!a.name || !Object.hasOwn(AD_SLOTS, a.slot)) throw Object.assign(new Error('Nome e posição válidos são obrigatórios'), { status: 400 });
  if (String(a.html || '').length > 20000) throw Object.assign(new Error('Código do anúncio grande demais'), { status: 400 });
  return [sec.cleanText(a.name, 80), a.slot, String(a.html || ''), ['all', 'mobile', 'desktop'].includes(a.device) ? a.device : 'all', a.active === false || a.active === 0 || a.active === '0' ? 0 : 1, Math.min(100, Math.max(1, Number(a.weight) || 1))];
}
router.get('/ads/:id', auth.requireAdmin, (req, res) => {
  const a = db.get().prepare('SELECT * FROM ads WHERE id = ?').get(idParam(req.params.id));
  if (!a) return notFound(res, 'Anúncio não encontrado');
  res.json(a);
});
router.post('/ads', auth.requireAdmin, (req, res) => {
  const info = db.get().prepare('INSERT INTO ads (name, slot, html, device, active, weight) VALUES (?, ?, ?, ?, ?, ?)').run(...adPayload(req.body || {}));
  auth.audit(req, 'ad.create', `${info.lastInsertRowid}`);
  res.status(201).json(db.get().prepare('SELECT * FROM ads WHERE id = ?').get(info.lastInsertRowid));
});
router.put('/ads/:id', auth.requireAdmin, (req, res) => {
  const a = db.get().prepare('SELECT * FROM ads WHERE id = ?').get(idParam(req.params.id));
  if (!a) return notFound(res, 'Anúncio não encontrado');
  db.get().prepare('UPDATE ads SET name = ?, slot = ?, html = ?, device = ?, active = ?, weight = ? WHERE id = ?').run(...adPayload(req.body || {}, a), a.id);
  auth.audit(req, 'ad.update', `${a.id}`);
  res.json(db.get().prepare('SELECT * FROM ads WHERE id = ?').get(a.id));
});
router.delete('/ads/:id', auth.requireAdmin, (req, res) => {
  if (!db.get().prepare('DELETE FROM ads WHERE id = ?').run(idParam(req.params.id)).changes) return notFound(res, 'Anúncio não encontrado');
  res.json({ ok: true });
});

// ---------------- Configurações ----------------
router.get('/settings', auth.requireAdmin, (req, res) => res.json(settings.all()));
router.put('/settings', auth.requireAdmin, (req, res) => {
  const s = settings.update(req.body || {});
  auth.audit(req, 'settings.update', Object.keys(req.body || {}).join(',').slice(0, 300));
  res.json(s);
});

// ---------------- Newsletter ----------------
router.post('/subscribe', rateLimit('subscribe', 5, 60e3), (req, res) => {
  const email = sec.cleanText(req.body?.email, 254).trim().toLowerCase();
  if (!auth.EMAIL_RE.test(email)) return res.status(400).json({ error: 'E-mail inválido' });
  const r = notify.subscribe(email);
  // Mesma resposta para todos (não revela quem já está inscrito)
  const pending = r.status === 'pending' || (settings.all().newsletterDoubleOptIn && mail.isConfigured() && !!mail.siteUrl());
  res.status(201).json({ ok: true, pending, message: pending ? 'Quase lá! Enviamos um link de confirmação para o seu e-mail.' : 'Inscrição confirmada!' });
});
router.get('/subscribers', auth.requireAdmin, (req, res) => {
  const items = db.get().prepare('SELECT id, email, status, created_at, confirmed_at, unsubscribed_at FROM subscribers ORDER BY id DESC').all();
  if (req.query.format === 'csv') {
    res.type('text/csv').setHeader('Content-Disposition', 'attachment; filename="inscritos.csv"');
    return res.send(['email,status,created_at,confirmed_at', ...items.map((i) => [i.email, i.status, i.created_at, i.confirmed_at || ''].map(sec.csvCell).join(','))].join('\n'));
  }
  res.json({ items });
});
router.delete('/subscribers/:id', auth.requireAdmin, (req, res) => {
  if (!db.get().prepare('DELETE FROM subscribers WHERE id = ?').run(idParam(req.params.id)).changes) return notFound(res, 'Inscrito não encontrado');
  res.json({ ok: true });
});

// ---------------- E-mail (SMTP) ----------------
// ---------------- Fotos automáticas (Pexels / Pixabay / Unsplash) para receitas sem imagem ----------------
const stock = require('../stock');
const stockWrap = (fn) => wrap(async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof stock.StockError) return res.status(e.status).json({ error: e.message });
    throw e;
  }
});
router.get('/fotos/status', auth.requireAdmin, (req, res) => res.json(stock.status()));
router.put('/fotos/chaves', auth.requireAdmin, rateLimit('stock-key', 20, 10 * 60e3), stockWrap(async (req, res) => {
  stock.saveKey(String(req.body?.provider || ''), req.body?.key);
  auth.audit(req, 'fotos.chave', String(req.body?.provider || ''));
  res.json(stock.status());
}));
router.put('/fotos/bancos', auth.requireAdmin, stockWrap(async (req, res) => {
  const provider = String(req.body?.provider || '');
  stock.setEnabled(provider, req.body?.enabled !== false);
  auth.audit(req, 'fotos.banco', `${provider}: ${req.body?.enabled !== false ? 'ligado' : 'desligado'}`);
  res.json(stock.status());
}));
router.get('/fotos/pendentes', auth.requireAdmin, (req, res) => {
  const offset = Math.max(0, Math.min(100000, Number(req.query.offset) || 0));
  res.json(stock.missing(20, offset, req.query.modo === 'bancos' ? 'bancos' : 'sem'));
});
router.post('/fotos/remover-bancos', auth.requireAdmin, (req, res) => {
  const n = stock.removeStockCovers();
  auth.audit(req, 'fotos.remover-bancos', `${n} receitas`);
  res.json({ removed: n, ...stock.status() });
});
router.get('/fotos/sugestoes/:id', auth.requireAdmin, rateLimit('stock-search', 120, 60e3), stockWrap(async (req, res) => {
  const r = recipes.getById(idParam(req.params.id));
  if (!r) return notFound(res, 'Receita não encontrada');
  const q = sec.cleanText(String(req.query.q || ''), 100).trim() || r.title;
  res.json(await stock.search(q, { perPage: 3 }));
}));
router.post('/fotos/aplicar', auth.requireAdmin, rateLimit('stock-apply', 120, 60e3), stockWrap(async (req, res) => {
  const r = await stock.apply(idParam(req.body?.recipeId), req.body?.photo || {}, req.user.id);
  auth.audit(req, 'fotos.aplicar', r.code);
  res.json(recipes.toPublic(r, baseUrl(req)));
}));
// Editor de receitas (autores também): buscar e baixar uma foto para usar como capa
router.get('/fotos/buscar', auth.requireUser, rateLimit('stock-search', 120, 60e3), stockWrap(async (req, res) => {
  if (!stock.configured()) return res.status(400).json({ error: !isAdmin(req) ? 'A busca de fotos ainda não foi configurada pelo administrador' : stock.hasAnyKey() ? 'Todos os bancos de imagens estão desativados (Painel → Fotos das receitas)' : 'Configure a chave do Pexels, do Pixabay ou do Unsplash em Painel → Fotos das receitas' });
  const q = sec.cleanText(String(req.query.q || ''), 100).trim();
  if (!q) return res.json({ query: '', items: [] });
  res.json(await stock.search(q, { perPage: 4 }));
}));
router.post('/fotos/baixar', auth.requireUser, rateLimit('stock-apply', 60, 60e3), stockWrap(async (req, res) => {
  const d = await stock.download(req.body?.photo || {}, req.user.id);
  auth.audit(req, 'fotos.baixar', d.url);
  res.status(201).json(d);
}));
router.post('/fotos/auto', auth.requireAdmin, stockWrap(async (req, res) => {
  const job = stock.startAuto(req.user.id);
  auth.audit(req, 'fotos.auto', `${job.total} receitas`);
  res.json(stock.status());
}));
router.post('/fotos/auto/parar', auth.requireAdmin, (req, res) => { stock.stopAuto(); res.json(stock.status()); });

// ---------------- Imagens automáticas: marca-d'água (prévia e logo) ----------------
router.get('/imagens/previa-marca', auth.requireAdmin, rateLimit('wm-preview', 60, 60e3), wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store').type('image/webp').send(await require('../imagepipe').preview());
}));
router.put('/imagens/marca-logo', auth.requireAdmin, (req, res) => {
  require('../imagepipe').saveLogoSvg(req.body?.svg);
  auth.audit(req, 'imagens.marca.logo', 'svg');
  res.json({ ok: true, imgWatermarkLogo: 'svg' });
});
router.delete('/imagens/marca-logo', auth.requireAdmin, (req, res) => {
  require('../imagepipe').resetLogo();
  auth.audit(req, 'imagens.marca.logo', 'padrão');
  res.json({ ok: true, imgWatermarkLogo: '' });
});

// ---------------- Google Search Console (relatório no painel) ----------------
const gsc = require('../gsc');
const gscWrap = (fn) => wrap(async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof gsc.GscError) return res.status(e.status).json({ error: e.message });
    throw e;
  }
});
router.get('/gsc/status', auth.requireAdmin, (req, res) => res.json({ ...gsc.status(), siteUrl: mail.siteUrl() }));
router.post('/gsc/key', auth.requireAdmin, rateLimit('gsc-key', 10, 10 * 60e3), gscWrap(async (req, res) => {
  if (gsc.status().source === 'env') return res.status(409).json({ error: 'A chave está definida na variável GOOGLE_SERVICE_ACCOUNT; altere lá' });
  const email = gsc.saveKey(typeof req.body?.key === 'string' ? req.body.key.slice(0, 20000) : '');
  auth.audit(req, 'gsc.key', email);
  res.json({ ok: true, email });
}));
router.delete('/gsc/key', auth.requireAdmin, (req, res) => {
  gsc.removeKey();
  auth.audit(req, 'gsc.key.remove');
  res.json({ ok: true });
});
router.get('/gsc/sites', auth.requireAdmin, gscWrap(async (req, res) => res.json({ items: await gsc.sites(), current: await gsc.property() })));
router.get('/gsc/report', auth.requireAdmin, rateLimit('gsc', 60, 60e3), gscWrap(async (req, res) => {
  const days = [7, 28, 90].includes(Number(req.query.dias)) ? Number(req.query.dias) : 28;
  const rep = await gsc.report(days);
  // Liga cada página do Google à receita correspondente (título e link para editar)
  const prefix = `${mail.siteUrl()}/receita/`;
  for (const p of rep.pages) {
    const slug = p.key.startsWith(prefix) ? decodeURIComponent(p.key.slice(prefix.length).split(/[?#]/)[0]) : '';
    const r = slug ? db.get().prepare('SELECT id, title FROM recipes WHERE slug = ?').get(slug) : null;
    p.title = r?.title || ''; p.recipeId = r?.id || null;
    p.path = p.key.replace(/^https?:\/\/[^/]+/, '') || '/';
  }
  res.json(rep);
}));
router.get('/gsc/oportunidades', auth.requireAdmin, rateLimit('gsc', 60, 60e3), gscWrap(async (req, res) => {
  const days = [7, 28, 90].includes(Number(req.query.dias)) ? Number(req.query.dias) : 28;
  // Liga cada página à receita e diz o que já está feito (termo no título / na descrição)
  res.json(require('../seoauto').annotate(await gsc.opportunities(days), mail.siteUrl()));
}));

// SEO automático: histórico, rodar agora (ou simular) e desfazer
router.get('/seo/auto', auth.requireAdmin, (req, res) => {
  const s = settings.all();
  res.json({ enabled: s.seoAuto, lastRun: s.seoAutoLastRun || null, ready: gsc.status().configured && !!mail.siteUrl(), items: require('../seoauto').log(50) });
});
router.post('/seo/auto/run', auth.requireAdmin, rateLimit('gsc', 60, 60e3), gscWrap(async (req, res) => {
  if (!gsc.status().configured || !mail.siteUrl()) return res.status(400).json({ error: 'Conecte o Google Search Console (Painel → Google) e defina o endereço do site' });
  const out = await require('../seoauto').run({ dryRun: req.body?.dryRun === true });
  if (req.body?.dryRun !== true) auth.audit(req, 'seo.auto', `${out.changed.length} receitas`);
  res.json(out);
}));
router.post('/seo/auto/:id/undo', auth.requireAdmin, (req, res) => {
  require('../seoauto').undo(idParam(req.params.id));
  auth.audit(req, 'seo.auto.undo', req.params.id);
  res.json({ ok: true });
});
router.get('/gsc/page/:ref', auth.requireUser, rateLimit('gsc', 60, 60e3), gscWrap(async (req, res) => {
  const r = recipes.find(req.params.ref);
  if (!r || !auth.canEditRecipe(req.user, r)) return notFound(res, 'Receita não encontrada');
  if (!gsc.status().configured || !mail.siteUrl()) return res.json({ configured: false });
  res.json({ configured: true, ...(await gsc.page(`${mail.siteUrl()}/receita/${r.slug}`)) });
}));
router.post('/gsc/sitemap', auth.requireAdmin, rateLimit('gsc-sitemap', 10, 60 * 60e3), gscWrap(async (req, res) => {
  const url = await gsc.submitSitemap();
  auth.audit(req, 'gsc.sitemap', url);
  res.json({ ok: true, url });
}));

router.get('/mail/status', auth.requireAdmin, (req, res) => res.json(mail.status()));
router.post('/mail/test', auth.requireAdmin, rateLimit('mail-test', 10, 10 * 60e3), wrap(async (req, res) => {
  const v = await mail.verify();
  if (!v.ok) return res.status(400).json({ error: v.error });
  const s = settings.all();
  await mail.send({
    to: req.user.email,
    subject: `✅ Teste de e-mail — ${s.siteName}`,
    text: `Funcionou! O ${s.siteName} consegue enviar e-mails.\n\nEndereço usado nos links: ${mail.siteUrl() || '(não definido — configure em Configurações → E-mail)'}`,
    html: mail.layout({ title: 'Teste de e-mail', body: `<h1 style="font-size:22px;margin:0 0 12px">Funcionou! ✅</h1><p>O <b>${u.esc(s.siteName)}</b> consegue enviar e-mails.</p><p style="color:#5d554d;font-size:14px">Endereço usado nos links: <b>${u.esc(mail.siteUrl() || 'não definido')}</b></p>` }),
  });
  auth.audit(req, 'mail.test');
  res.json({ ok: true, to: req.user.email });
}));

// ---------------- Envio da newsletter ----------------
router.get('/newsletter', auth.requireAdmin, (req, res) => {
  const d = db.get();
  const count = (st) => d.prepare('SELECT COUNT(*) AS n FROM subscribers WHERE status = ?').get(st).n;
  res.json({
    mail: mail.status(),
    subscribers: { confirmed: count('confirmed'), pending: count('pending'), unsubscribed: count('unsubscribed') },
    campaigns: d.prepare('SELECT c.*, r.title AS recipe_title, r.slug AS recipe_slug FROM newsletter_campaigns c LEFT JOIN recipes r ON r.id = c.recipe_id ORDER BY c.id DESC LIMIT 50').all(),
    recipes: d.prepare("SELECT r.id, r.title, r.code, r.published_at, (SELECT COUNT(*) FROM newsletter_campaigns c WHERE c.recipe_id = r.id AND c.status IN ('sending','done','paused')) AS sent_before FROM recipes r WHERE r.status = 'published' ORDER BY COALESCE(r.published_at, r.created_at) DESC LIMIT 100").all(),
  });
});
router.post('/newsletter/campaigns', auth.requireAdmin, rateLimit('campaign', 20, 60 * 60e3), wrap(async (req, res) => {
  const { recipeId, subject, intro, test, force } = req.body || {};
  const rid = idParam(recipeId);
  if (test) {
    await notify.sendCampaignTest({ recipeId: rid, subject, intro, to: req.user.email });
    return res.json({ ok: true, test: true, to: req.user.email });
  }
  const dup = db.get().prepare("SELECT id FROM newsletter_campaigns WHERE recipe_id = ? AND status IN ('sending','done','paused')").get(rid);
  if (dup && !force) return res.status(409).json({ error: 'Esta receita já foi enviada para a lista. Envie de novo só se tiver certeza.', duplicate: true });
  const c = notify.createCampaign({ recipeId: rid, subject, intro, userId: req.user.id });
  auth.audit(req, 'newsletter.send', `${c.id}:${c.total}`);
  res.status(201).json(c);
}));
router.post('/newsletter/campaigns/:id/cancel', auth.requireAdmin, (req, res) => res.json({ ok: notify.cancelCampaign(idParam(req.params.id)) }));
router.post('/newsletter/campaigns/:id/resume', auth.requireAdmin, (req, res) => res.json({ ok: notify.resumeCampaign(idParam(req.params.id)) }));

// ---------------- Auditoria e estatísticas ----------------
router.get('/audit', auth.requireAdmin, (req, res) => {
  res.json({ items: db.get().prepare('SELECT a.*, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 300').all() });
});

router.get('/stats', auth.requireUser, (req, res) => {
  const d = db.get();
  const own = !isAdmin(req);
  const w = own ? ' WHERE author_id = ?' : '';
  const a = own ? [req.user.id] : [];
  const one = (sql, ...p) => Object.values(d.prepare(sql).get(...p))[0];
  res.json({
    recipes: one(`SELECT COUNT(*) FROM recipes${w}`, ...a),
    published: one(`SELECT COUNT(*) FROM recipes${w ? `${w} AND` : ' WHERE'} status='published'`, ...a),
    drafts: one(`SELECT COUNT(*) FROM recipes${w ? `${w} AND` : ' WHERE'} status='draft'`, ...a),
    views: one(`SELECT COALESCE(SUM(views),0) FROM recipes${w}`, ...a),
    cooked: one(`SELECT COALESCE(SUM(cooked),0) FROM recipes${w}`, ...a),
    pendingComments: one(`SELECT COUNT(*) FROM comments c JOIN recipes r ON r.id = c.recipe_id WHERE c.status='pending'${own ? ' AND r.author_id = ?' : ''}`, ...a),
    subscribers: own ? null : one("SELECT COUNT(*) FROM subscribers WHERE status = 'confirmed'"),
    productClicks: own ? null : one('SELECT COALESCE(SUM(clicks),0) FROM products'),
    adImpressions: own ? null : one('SELECT COALESCE(SUM(impressions),0) FROM ads'),
    top: d.prepare(`SELECT id, code, slug, title, views, cooked FROM recipes${w} ORDER BY views DESC LIMIT 5`).all(...a),
    topProducts: own ? [] : d.prepare('SELECT id, title, clicks FROM products ORDER BY clicks DESC LIMIT 5').all(),
  });
});

router.use((req, res) => notFound(res, 'Rota não encontrada'));

// Erros: mensagem amigável para o cliente, detalhes técnicos só no log do servidor
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, _next) => {
  if (err instanceof shopee.ShopeeError) return res.status(err.status).json({ error: err.message });
  let status = err.status || err.statusCode || 500;
  let message = err.message;
  if (err.code === 'LIMIT_FILE_SIZE') { status = 413; message = `Arquivo maior que ${config.maxUploadMb} MB`; }
  else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') { status = 400; message = 'Arquivos demais ou campo inválido (use "files")'; }
  else if (err.type === 'entity.parse.failed') { status = 400; message = 'JSON inválido'; }
  else if (err.type === 'entity.too.large') { status = 413; message = 'Requisição grande demais'; }
  else if (/UNIQUE constraint/.test(err.message || '')) { status = 409; message = 'Já existe um registro com esses dados'; }
  else if (/SQLITE|constraint/i.test(err.message || '')) { status = 400; message = 'Dados inválidos'; }
  if (status >= 500) {
    console.error(`[api] ${req.method} ${req.path}${req.get('x-correlation-id') ? ` correlacao=${String(req.get('x-correlation-id')).slice(0, 40)}` : ''}`, err);
    message = 'Erro interno';
  }
  res.status(status).json({ error: message, ...(status < 500 && err.extra && typeof err.extra === 'object' ? err.extra : {}) });
});

module.exports = router;
