'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const config = require('./config');

let db;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'author',
  bio TEXT DEFAULT '',
  avatar TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  icon TEXT DEFAULT '',
  description TEXT DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS recipes (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  story TEXT DEFAULT '',
  cover TEXT DEFAULT '',
  images TEXT NOT NULL DEFAULT '[]',
  video TEXT DEFAULT NULL,
  ingredients TEXT NOT NULL DEFAULT '[]',
  steps TEXT NOT NULL DEFAULT '[]',
  tips TEXT DEFAULT '',
  prep_minutes INTEGER DEFAULT 0,
  cook_minutes INTEGER DEFAULT 0,
  rest_minutes INTEGER DEFAULT 0,
  servings REAL DEFAULT 4,
  servings_unit TEXT DEFAULT 'porções',
  difficulty INTEGER DEFAULT 2,
  cuisine TEXT DEFAULT '',
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  nutrition TEXT DEFAULT NULL,
  diets TEXT NOT NULL DEFAULT '[]',
  source_url TEXT DEFAULT '',
  source_name TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  featured INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0,
  cooked INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  published_at TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_recipes_status ON recipes(status, published_at);
CREATE INDEX IF NOT EXISTS idx_recipes_category ON recipes(category_id);

CREATE TABLE IF NOT EXISTS recipe_tags (
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (recipe_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_tags_tag ON recipe_tags(tag);

CREATE VIRTUAL TABLE IF NOT EXISTS recipes_fts USING fts5(
  code, title, description, ingredients, steps, tags,
  tokenize = "unicode61 remove_diacritics 2"
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  asin TEXT DEFAULT '',
  url TEXT DEFAULT '',
  image TEXT DEFAULT '',
  price TEXT DEFAULT '',
  description TEXT DEFAULT '',
  badge TEXT DEFAULT '',
  keywords TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  clicks INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Deduplicação de receitas: backup recuperável de cada receita removida e códigos antigos → receita principal
CREATE TABLE IF NOT EXISTS recipe_backups (
  id INTEGER PRIMARY KEY,
  batch_id TEXT NOT NULL,
  recipe_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  merged_into INTEGER,
  merged_into_code TEXT DEFAULT '',
  data TEXT NOT NULL,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  restored_at TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_recipe_backups_batch ON recipe_backups(batch_id);
-- Links que não existem mais: redirecionamentos do administrador, receitas excluídas e registro dos 404
CREATE TABLE IF NOT EXISTS redirects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  target TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS gone_links (
  key TEXT PRIMARY KEY COLLATE NOCASE,
  recipe_id INTEGER,
  title TEXT NOT NULL,
  category_id INTEGER,
  deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS broken_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  hits INTEGER NOT NULL DEFAULT 1,
  outcome TEXT NOT NULL DEFAULT '404',
  resolved_to TEXT,
  last_referer TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS recipe_code_aliases (
  code TEXT PRIMARY KEY COLLATE NOCASE,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE
);

-- Imagens recebidas por automação (ChatGPT etc.): rastreio, duplicidade (SHA-256 e hash perceptual)
CREATE TABLE IF NOT EXISTS media_files (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL,
  sha256_original TEXT NOT NULL,
  sha256_final TEXT NOT NULL,
  phash TEXT NOT NULL DEFAULT '',
  width INTEGER, height INTEGER, size INTEGER,
  watermarked INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  recipe_id INTEGER REFERENCES recipes(id) ON DELETE SET NULL,
  usage TEXT NOT NULL DEFAULT '',
  user_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_media_sha ON media_files(sha256_original);
CREATE INDEX IF NOT EXISTS idx_media_sha_final ON media_files(sha256_final);
-- Lotes de imagens (reserva de receitas e progresso)
CREATE TABLE IF NOT EXISTS image_batches (
  id TEXT PRIMARY KEY,
  user_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS image_batch_items (
  batch_id TEXT NOT NULL REFERENCES image_batches(id) ON DELETE CASCADE,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pendente',
  url TEXT DEFAULT '',
  error TEXT DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (batch_id, recipe_id)
);
-- Idempotência das ferramentas que gravam (repetir a chamada devolve o mesmo resultado)
CREATE TABLE IF NOT EXISTS mcp_idempotency (
  key TEXT PRIMARY KEY,
  user_id INTEGER,
  tool TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- OAuth 2.1 para o MCP (clientes registrados, códigos de autorização e tokens; só hashes)
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  resource TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id INTEGER PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_hash TEXT NOT NULL UNIQUE,
  access_expires INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE,
  refresh_expires INTEGER NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  resource TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user ON oauth_tokens(user_id);

-- SEO automático: cada ajuste de título/descrição feito pelo sistema (para mostrar e desfazer)
CREATE TABLE IF NOT EXISTS seo_changes (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  query TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'almost',
  position REAL,
  impressions INTEGER,
  old_title TEXT DEFAULT '', new_title TEXT DEFAULT '',
  old_desc TEXT DEFAULT '', new_desc TEXT DEFAULT '',
  reverted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_seo_changes_recipe ON seo_changes(recipe_id);

-- Utensílios já buscados automaticamente (evita repetir a busca toda hora)
CREATE TABLE IF NOT EXISTS utensil_searches (
  key TEXT PRIMARY KEY,
  searched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipe_products (
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (recipe_id, product_id)
);

CREATE TABLE IF NOT EXISTS ads (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  slot TEXT NOT NULL,
  html TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT 'all',
  active INTEGER NOT NULL DEFAULT 1,
  weight INTEGER NOT NULL DEFAULT 1,
  impressions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Gostei / não gostei: um voto por visitante (identificador anônimo guardado só como hash)
CREATE TABLE IF NOT EXISTS recipe_votes (
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  voter TEXT NOT NULL,
  ip_hash TEXT NOT NULL DEFAULT '',
  value INTEGER NOT NULL CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (recipe_id, voter)
);
CREATE INDEX IF NOT EXISTS idx_votes_ip ON recipe_votes(recipe_id, ip_hash);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  rating INTEGER DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  ip_hash TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_comments_recipe ON comments(recipe_id, status);

CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_used_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS subscribers (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipe_slugs (
  slug TEXT PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS uploads (
  id INTEGER PRIMARY KEY,
  filename TEXT NOT NULL UNIQUE,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  original_name TEXT DEFAULT '',
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT DEFAULT '',
  ip_hash TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

-- Links de "esqueci minha senha" e convites (token guardado só como hash, uso único)
CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL DEFAULT 'reset',
  expires_at TEXT NOT NULL,
  used_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Envios da newsletter (retomados automaticamente se o servidor reiniciar)
CREATE TABLE IF NOT EXISTS newsletter_campaigns (
  id INTEGER PRIMARY KEY,
  recipe_id INTEGER REFERENCES recipes(id) ON DELETE SET NULL,
  subject TEXT NOT NULL,
  intro TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'sending',
  total INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  cursor INTEGER NOT NULL DEFAULT 0,
  last_error TEXT DEFAULT '',
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT DEFAULT NULL
);
`;

// Colunas adicionadas depois da primeira versão (migração automática e idempotente)
const COLUMNS = [
  ['users', 'session_version', 'INTEGER NOT NULL DEFAULT 0'],
  // Newsletter com confirmação dupla: pending → confirmed → unsubscribed
  ['subscribers', 'status', "TEXT NOT NULL DEFAULT 'confirmed'"],
  ['subscribers', 'token_hash', "TEXT DEFAULT ''"],
  ['subscribers', 'token_expires', 'TEXT DEFAULT NULL'],
  ['subscribers', 'confirmed_at', 'TEXT DEFAULT NULL'],
  ['subscribers', 'unsubscribed_at', 'TEXT DEFAULT NULL'],
  ['recipes', 'seo_title', "TEXT DEFAULT ''"],
  ['recipes', 'seo_description', "TEXT DEFAULT ''"],
  ['recipes', 'likes', 'INTEGER NOT NULL DEFAULT 0'],
  ['recipes', 'dislikes', 'INTEGER NOT NULL DEFAULT 0'],
  // Crédito da foto de capa (ex.: "Foto: Ana Lima / Pexels") e link do autor/banco de imagens
  ['recipes', 'cover_credit', "TEXT DEFAULT ''"],
  ['recipes', 'cover_credit_url', "TEXT DEFAULT ''"],
  // Afiliados por link (Amazon, Shopee, Mercado Livre) com atualização automática
  ['products', 'store', "TEXT NOT NULL DEFAULT 'amazon'"],
  ['products', 'external_id', "TEXT DEFAULT ''"],
  ['products', 'source_url', "TEXT DEFAULT ''"],
  ['products', 'aff_url', "TEXT DEFAULT ''"],
  ['products', 'price_value', 'REAL DEFAULT NULL'],
  ['products', 'refreshed_at', 'TEXT DEFAULT NULL'],
  ['products', 'refresh_error', "TEXT DEFAULT ''"],
  ['products', 'available', 'INTEGER NOT NULL DEFAULT 1'],
  ['products', 'auto', 'INTEGER NOT NULL DEFAULT 0'],
  ['products', 'utensil', "TEXT DEFAULT ''"],
  ['products', 'category', "TEXT DEFAULT ''"],
];

function migrate(d) {
  for (const [table, col, def] of COLUMNS) {
    const exists = d.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
    if (!exists) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
  d.exec("CREATE INDEX IF NOT EXISTS idx_products_ext ON products(store, external_id); CREATE INDEX IF NOT EXISTS idx_products_utensil ON products(utensil)");
  // Produtos do Mercado Livre sem foto: voltam para a fila de atualização (que agora busca a foto pela API do ML)
  d.exec("UPDATE products SET refreshed_at = NULL WHERE store = 'mercadolivre' AND image = '' AND refreshed_at IS NOT NULL");
  // Links da Amazon que a 1ª versão não reconhecia (link.amazon…): voltam para a fila de atualização, que corrige a loja
  d.exec(`UPDATE products SET refreshed_at = NULL WHERE store = 'outra' AND (source_url LIKE 'https://link.amazon/%' OR url LIKE 'https://link.amazon/%' OR source_url LIKE '%amazon.%' OR url LIKE '%amazon.%' OR url LIKE '%amzn.%')`);
  // Categorias sem ícone (ex.: criadas por importação) ganham um emoji a partir do nome
  const { categoryEmoji } = require('./cover');
  for (const c of d.prepare("SELECT id, name FROM categories WHERE icon IS NULL OR trim(icon) = ''").all()) {
    d.prepare('UPDATE categories SET icon = ? WHERE id = ?').run(categoryEmoji(c.name), c.id);
  }
}

function open(file = config.dbFile) {
  db = new DatabaseSync(file);
  // Banco acessível apenas pelo usuário do processo
  if (file !== ':memory:') for (const f of [file, `${file}-wal`, `${file}-shm`]) { try { fs.chmodSync(f, 0o600); } catch { /* ainda não existe */ } }
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  require('./migrations').up(db); // migrações versionadas e reversíveis (scripts/migrate.js)
  return db;
}

function get() {
  if (!db) open();
  return db;
}

function close() {
  if (db) db.close();
  db = undefined;
}

let depth = 0;
/** Transação; chamadas aninhadas viram SAVEPOINT (uma ação em massa inteira vira "tudo ou nada"). */
/** Transação (aninhável com SAVEPOINT). immediate: trava de escrita desde o início (BEGIN IMMEDIATE). */
function tx(fn, { immediate = false } = {}) {
  const d = get();
  const sp = `sp${depth}`;
  d.exec(depth ? `SAVEPOINT ${sp}` : immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
  depth++;
  try {
    const r = fn(d);
    depth--;
    d.exec(depth ? `RELEASE ${sp}` : 'COMMIT');
    return r;
  } catch (e) {
    depth--;
    d.exec(depth ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : 'ROLLBACK');
    throw e;
  }
}

module.exports = { open, get, close, tx };
