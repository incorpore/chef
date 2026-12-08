'use strict';
/**
 * Migrações versionadas e reversíveis.
 *  - up(d): aplica as que faltam (chamado ao abrir o banco); cada uma numa transação.
 *  - down(d, id): desfaz UMA migração (node scripts/migrate.js down <id>). Nunca apaga receitas, fotos ou arquivos:
 *    o "down" só remove as estruturas que a própria migração criou.
 */
const MIGRATIONS = [
  {
    id: '2026_12_photoprod_v2',
    description: 'Controlador de produção fotográfica (trabalhos, tentativas, avaliações, auditoria, idempotência)',
    up(d) {
      d.exec(`
CREATE TABLE IF NOT EXISTS photo_controller (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL DEFAULT 'running',           -- running · paused · circuit_open
  reason TEXT NOT NULL DEFAULT '',
  changed_by TEXT NOT NULL DEFAULT '',
  circuit_until TEXT,
  consecutive_tech_failures INTEGER NOT NULL DEFAULT 0,
  alert TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO photo_controller (id) VALUES (1);
CREATE TABLE IF NOT EXISTS photo_jobs (
  id TEXT PRIMARY KEY,
  recipe_id INTEGER,                                -- sem cascata: o histórico sobrevive à exclusão da receita
  recipe_code TEXT NOT NULL,
  recipe_title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending',
  priority REAL NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  consecutive_rejections INTEGER NOT NULL DEFAULT 0,
  worker_id TEXT NOT NULL DEFAULT '',
  reservation_token_hash TEXT,
  reserved_until TEXT,
  heartbeat_at TEXT,
  next_attempt_at TEXT,
  idempotency_key TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  cover_url TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
-- Um único trabalho em aberto por receita (evita publicação duplicada)
CREATE UNIQUE INDEX IF NOT EXISTS ux_photo_jobs_open ON photo_jobs(recipe_id) WHERE state NOT IN ('completed', 'failed', 'skipped');
CREATE INDEX IF NOT EXISTS idx_photo_jobs_state ON photo_jobs(state, priority);
CREATE TABLE IF NOT EXISTS photo_generation_attempts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES photo_jobs(id),
  recipe_code TEXT NOT NULL,
  auth_token_hash TEXT NOT NULL UNIQUE,
  authorized_at TEXT NOT NULL,
  generated_at TEXT,
  state TEXT NOT NULL DEFAULT 'authorized',
  file_id TEXT NOT NULL DEFAULT '',
  file_sha256 TEXT NOT NULL DEFAULT '',
  visual_score INTEGER,
  rejection_reason TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'auto',               -- auto · manual · legado
  publish_key TEXT NOT NULL DEFAULT '',
  planned_url TEXT NOT NULL DEFAULT '',
  media_id INTEGER,
  cover_url TEXT NOT NULL DEFAULT '',
  published_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_photo_attempts_window ON photo_generation_attempts(authorized_at);
CREATE INDEX IF NOT EXISTS idx_photo_attempts_job ON photo_generation_attempts(job_id);
CREATE TABLE IF NOT EXISTS photo_quality_reviews (
  attempt_id TEXT PRIMARY KEY REFERENCES photo_generation_attempts(id),
  fidelity INTEGER NOT NULL, realism INTEGER NOT NULL, textures INTEGER NOT NULL, appetizing INTEGER NOT NULL,
  lighting INTEGER NOT NULL, composition INTEGER NOT NULL, no_artifacts INTEGER NOT NULL,
  total INTEGER NOT NULL,
  fidelity_confirmed INTEGER NOT NULL DEFAULT 0,
  hard_failures TEXT NOT NULL DEFAULT '[]',
  result TEXT NOT NULL,                              -- aprovada · rejeitada
  justification TEXT NOT NULL DEFAULT '',
  reviewer TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS photo_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT,
  attempt_id TEXT,
  event TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  detail TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_photo_audit_job ON photo_audit_logs(job_id);
CREATE TABLE IF NOT EXISTS photo_idempotency (
  key TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
      // Histórico: capas que já vieram do ChatGPT viram trabalhos concluídos (origem "legado"); contam na janela de 6 h
      const crypto = require('node:crypto');
      const hex = () => crypto.randomBytes(8).toString('hex');
      const legacy = d.prepare(`SELECT m.id, m.url, m.sha256_original, m.created_at, r.id rid, r.code, r.title, r.cover FROM media_files m
        JOIN recipes r ON r.id = m.recipe_id WHERE m.source = 'chatgpt' AND m.usage = 'capa' ORDER BY m.id`).all();
      const seen = new Set();
      for (const m of legacy) {
        if (seen.has(m.rid) || m.cover !== m.url) continue; // só as que continuam sendo a capa
        seen.add(m.rid);
        const job = `pj_${hex()}`;
        d.prepare("INSERT INTO photo_jobs (id, recipe_id, recipe_code, recipe_title, state, attempts, cover_url, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, 'completed', 1, ?, ?, ?, ?)")
          .run(job, m.rid, m.code, m.title, m.url, m.created_at, m.created_at, m.created_at);
        d.prepare("INSERT INTO photo_generation_attempts (id, job_id, recipe_code, auth_token_hash, authorized_at, generated_at, state, file_sha256, origin, media_id, cover_url, published_at) VALUES (?, ?, ?, ?, ?, ?, 'published', ?, 'legado', ?, ?, ?)")
          .run(`pa_${hex()}`, job, m.code, `legado:${hex()}${hex()}`, m.created_at, m.created_at, m.sha256_original, m.id, m.url, m.created_at);
        d.prepare("INSERT INTO photo_audit_logs (job_id, event, to_state, detail, actor) VALUES (?, 'migracao.legado', 'completed', ?, 'migração')").run(job, `capa ${m.url}`);
      }
      // Lotes antigos ainda pendentes viram trabalhos na fila (receitas ainda sem capa)
      const pend = d.prepare(`SELECT DISTINCT r.id, r.code, r.title, r.views FROM image_batch_items i JOIN image_batches b ON b.id = i.batch_id
        JOIN recipes r ON r.id = i.recipe_id WHERE i.status = 'pendente' AND b.expires_at > datetime('now') AND (r.cover IS NULL OR r.cover = '')`).all();
      for (const r of pend) {
        if (d.prepare("SELECT 1 FROM photo_jobs WHERE recipe_id = ? AND state NOT IN ('completed', 'failed', 'skipped')").get(r.id)) continue;
        const job = `pj_${hex()}`;
        d.prepare("INSERT INTO photo_jobs (id, recipe_id, recipe_code, recipe_title, state, priority) VALUES (?, ?, ?, ?, 'pending', ?)").run(job, r.id, r.code, r.title, r.views || 0);
        d.prepare("INSERT INTO photo_audit_logs (job_id, event, to_state, detail, actor) VALUES (?, 'migracao.lote', 'pending', 'importado de lote pendente', 'migração')").run(job);
      }
    },
    down(d) {
      d.exec(`DROP TABLE IF EXISTS photo_idempotency; DROP TABLE IF EXISTS photo_audit_logs; DROP TABLE IF EXISTS photo_quality_reviews;
        DROP TABLE IF EXISTS photo_generation_attempts; DROP TABLE IF EXISTS photo_jobs; DROP TABLE IF EXISTS photo_controller;`);
    },
  },
  {
    id: '2026_12_mcp_call_log',
    description: 'Registro das chamadas MCP (correlação, sem credenciais) e proteção de tentativas expiradas para retomada',
    up(d) {
      d.exec(`
CREATE TABLE IF NOT EXISTS mcp_call_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  correlation_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  user_id INTEGER,
  status TEXT NOT NULL,                 -- ok · negado · erro
  http_status INTEGER,
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  args_summary TEXT NOT NULL DEFAULT '', -- só ids, códigos e tipos; nunca tokens nem URLs assinadas
  job_id TEXT NOT NULL DEFAULT '',
  attempt_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mcp_call_log_tool ON mcp_call_log(tool, id);
CREATE INDEX IF NOT EXISTS idx_mcp_call_log_corr ON mcp_call_log(correlation_id);
`);
      // Tentativas que expiraram nas últimas 24 h: a receita fica reservada para retomada com a imagem já gerada
      d.exec(`
UPDATE photo_jobs SET next_attempt_at = (
  SELECT datetime(a.authorized_at, '+24 hours') FROM photo_generation_attempts a WHERE a.job_id = photo_jobs.id ORDER BY a.authorized_at DESC, a.rowid DESC LIMIT 1)
WHERE state = 'retry_wait' AND last_error = 'reserva_expirada' AND EXISTS (
  SELECT 1 FROM photo_generation_attempts a WHERE a.job_id = photo_jobs.id AND a.state IN ('unknown', 'interrupted') AND a.error_code = 'reserva_expirada'
    AND a.authorized_at > datetime('now', '-24 hours')
    AND a.id = (SELECT b.id FROM photo_generation_attempts b WHERE b.job_id = photo_jobs.id ORDER BY b.authorized_at DESC, b.rowid DESC LIMIT 1));
`);
    },
    down(d) {
      d.exec('DROP TABLE IF EXISTS mcp_call_log');
    },
  },
  {
    id: '2026_12_image_transfer',
    description: 'Recebimento universal de imagens (arquivos recebidos, transferências fragmentadas, eventos) e origem nas tentativas',
    up(d) {
      d.exec(`
CREATE TABLE IF NOT EXISTS image_files (
  id TEXT PRIMARY KEY,                       -- img_… (identificador interno; nunca um caminho)
  user_id INTEGER NOT NULL,                  -- dono: só ele usa o arquivo (isolamento)
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  size INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,                      -- openai · url · base64 · fragmentos · http
  origin TEXT NOT NULL DEFAULT '{}',         -- JSON: como autenticou (verificado) + cliente declarado
  source_host TEXT NOT NULL DEFAULT '',      -- só o domínio (URLs assinadas nunca são gravadas)
  idempotency_key TEXT,
  state TEXT NOT NULL DEFAULT 'disponivel',  -- disponivel · usado · expirado
  used_by TEXT NOT NULL DEFAULT '',          -- tentativa fotográfica que usou o arquivo
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_image_files_idem ON image_files(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_image_files_user ON image_files(user_id, sha256);
CREATE INDEX IF NOT EXISTS idx_image_files_exp ON image_files(state, expires_at);
CREATE TABLE IF NOT EXISTS image_transfers (
  id TEXT PRIMARY KEY,                       -- xfer_…
  user_id INTEGER NOT NULL,
  file_name TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL,
  total_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  chunk_size INTEGER NOT NULL,
  total_chunks INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'fragmentos',   -- fragmentos · http
  upload_token_hash TEXT,                    -- modo http: assinatura de uso único (só o hash)
  upload_expires_at TEXT,
  job_id TEXT NOT NULL DEFAULT '',
  attempt_id TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'aberta',      -- aberta · finalizada · cancelada · expirada · falhou
  error_code TEXT NOT NULL DEFAULT '',
  file_id TEXT NOT NULL DEFAULT '',          -- image_files.id depois de finalizada
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_image_transfers_idem ON image_transfers(user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_image_transfers_state ON image_transfers(state, expires_at);
CREATE TABLE IF NOT EXISTS image_transfer_chunks (
  transfer_id TEXT NOT NULL REFERENCES image_transfers(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (transfer_id, idx)
);
CREATE TABLE IF NOT EXISTS image_transfer_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  source TEXT NOT NULL DEFAULT '',
  event TEXT NOT NULL,                       -- recebido · falha · finalizada · cancelada · expirada · teste
  code TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ref TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_image_transfer_events ON image_transfer_events(event, id);
`);
      const cols = d.prepare('PRAGMA table_info(photo_generation_attempts)').all().map((c) => c.name);
      if (!cols.includes('transfer_source')) d.exec("ALTER TABLE photo_generation_attempts ADD COLUMN transfer_source TEXT NOT NULL DEFAULT ''");
      if (!cols.includes('client_origin')) d.exec("ALTER TABLE photo_generation_attempts ADD COLUMN client_origin TEXT NOT NULL DEFAULT ''");
    },
    down(d) {
      // Só as estruturas desta migração; as colunas novas das tentativas ficam (vazias por padrão, inofensivas)
      d.exec('DROP TABLE IF EXISTS image_transfer_chunks; DROP TABLE IF EXISTS image_transfers; DROP TABLE IF EXISTS image_files; DROP TABLE IF EXISTS image_transfer_events;');
    },
  },
  {
    id: '2026_12_photo_engine',
    description: 'Motor universal de produção fotográfica 2.0 (fornecedores, fila persistente, worker, limites configuráveis, reservas sem autorização)',
    backup: true, // cópia completa do banco antes (data/backups/)
    up(d) {
      const add = (table, col, def) => { if (!d.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
      add('photo_jobs', 'pending_attempt_id', 'TEXT'); // tentativa reservada (ainda sem autorização de geração)
      add('photo_jobs', 'provider_id', "TEXT NOT NULL DEFAULT 'mcp_externo'");
      add('photo_jobs', 'reserved_by', 'INTEGER');
      add('photo_generation_attempts', 'provider_id', "TEXT NOT NULL DEFAULT 'mcp_externo'");
      add('photo_generation_attempts', 'user_id', 'INTEGER');
      add('photo_generation_attempts', 'counts_limit', 'INTEGER NOT NULL DEFAULT 1'); // anexo manual do painel não é geração
      add('photo_generation_attempts', 'cost_cents', 'INTEGER NOT NULL DEFAULT 0');
      add('photo_generation_attempts', 'external_ref', "TEXT NOT NULL DEFAULT ''"); // id do pedido no fornecedor (modo integrado)
      add('photo_quality_reviews', 'file_sha256', "TEXT NOT NULL DEFAULT ''"); // avaliação vinculada ao arquivo exato
      d.exec(`
CREATE TABLE IF NOT EXISTS photo_limits (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS photo_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                        -- mcp_externo · manual · openai_compativel · google_imagen · comfyui · http_generico
  mode TEXT NOT NULL,                        -- externo · integrado · manual
  enabled INTEGER NOT NULL DEFAULT 0,
  paid INTEGER NOT NULL DEFAULT 0,
  cost_authorized INTEGER NOT NULL DEFAULT 0, -- autorização explícita do administrador para gerar custo
  cost_cents INTEGER NOT NULL DEFAULT 0,      -- custo estimado por imagem
  config TEXT NOT NULL DEFAULT '{}',          -- endpoint, modelo, formatos, resolução, parâmetros, timeout, tentativas… (sem segredos)
  limits TEXT NOT NULL DEFAULT '{}',
  builtin INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS photo_operations (
  id TEXT PRIMARY KEY,                       -- op_…
  kind TEXT NOT NULL,                        -- publicar · gerar · consultar
  job_id TEXT NOT NULL DEFAULT '',
  attempt_id TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'queued',      -- queued · running · retry_wait · done · failed · cancelled
  payload TEXT NOT NULL DEFAULT '{}',
  result TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  tries INTEGER NOT NULL DEFAULT 0,
  max_tries INTEGER NOT NULL DEFAULT 5,
  next_run_at TEXT NOT NULL DEFAULT (datetime('now')),
  deadline_at TEXT,
  lease_owner TEXT NOT NULL DEFAULT '',
  lease_until TEXT,
  heartbeat_at TEXT,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_photo_ops_due ON photo_operations(state, next_run_at);
CREATE INDEX IF NOT EXISTS idx_photo_ops_job ON photo_operations(job_id, state);
CREATE TABLE IF NOT EXISTS photo_worker (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL DEFAULT '',
  started_at TEXT,
  heartbeat_at TEXT,
  processed INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO photo_worker (id) VALUES (1);
CREATE TABLE IF NOT EXISTS photo_webhook_nonces (
  provider_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (provider_id, nonce)
);`);
      // Fornecedores: os dois que já existem na prática ficam ativos; os integrados entram DESLIGADOS (nada pago é ativado sozinho)
      const P = [
        ['mcp_externo', 'Agente MCP externo (ChatGPT, Claude, Gemini, n8n…)', 'mcp_externo', 'externo', 1, 0, {}],
        ['manual', 'Anexo manual pelo painel', 'manual', 'manual', 1, 0, {}],
        ['openai', 'OpenAI Images (API paga)', 'openai_compativel', 'integrado', 0, 1, { endpoint: 'https://api.openai.com/v1/images/generations', modelo: 'gpt-image-1', resolucao: '1536x1024', timeout_s: 180, tentativas: 1 }],
        ['google', 'Google Imagen (API paga)', 'google_imagen', 'integrado', 0, 1, { endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict', proporcao: '16:9', timeout_s: 180, tentativas: 1 }],
        ['comfyui', 'ComfyUI local', 'comfyui', 'integrado', 0, 0, { endpoint: 'http://comfyui:8188', timeout_s: 600, consulta: true, intervalo_consulta_s: 5 }],
        ['http_generico', 'Serviço HTTP personalizado', 'http_generico', 'integrado', 0, 0, { timeout_s: 120 }],
      ];
      for (const [id, name, kind, mode, enabled, paid, cfg] of P) {
        d.prepare('INSERT OR IGNORE INTO photo_providers (id, name, kind, mode, enabled, paid, config, builtin) VALUES (?, ?, ?, ?, ?, ?, ?, 1)').run(id, name, kind, mode, enabled, paid, JSON.stringify(cfg));
      }
      // Tentativas antigas: autor da autorização não era registrado; anexos/legado seguem contando como antes (nenhum saldo muda)
      // Trabalhos que "falharam" SÓ porque o gerador nem começou (sem imagem, sem arquivo): o estado real é "nenhuma imagem existe".
      // Registra isso, preserva todo o histórico e devolve a receita à fila (sem criar autorização nenhuma). Ex.: BVTT55.
      const NOT_STARTED = ['GERACAO_NAO_INICIADA', 'GERADOR_NAO_INVOCADO', 'geracao_nao_iniciada', 'recusa_gerador'];
      for (const j of d.prepare("SELECT j.* FROM photo_jobs j JOIN recipes r ON r.id = j.recipe_id WHERE j.state = 'failed' AND r.status = 'published' AND (r.cover IS NULL OR r.cover = '')").all()) {
        const atts = d.prepare('SELECT * FROM photo_generation_attempts WHERE job_id = ?').all(j.id);
        if (!atts.length) continue;
        const noImage = atts.every((x) => !x.file_sha256 && !x.file_id && (NOT_STARTED.includes(x.error_code) || (['unknown', 'expired'].includes(x.state) && x.error_code === 'reserva_expirada')));
        if (!noImage) continue;
        const notStarted = atts.filter((x) => NOT_STARTED.includes(x.error_code)).length;
        const unknown = atts.length - notStarted;
        if (d.prepare("SELECT 1 FROM photo_jobs WHERE recipe_id = ? AND state NOT IN ('completed', 'failed', 'skipped') AND id != ?").get(j.recipe_id, j.id)) continue;
        d.prepare("UPDATE photo_jobs SET state = 'pending', attempts = ?, next_attempt_at = NULL, last_error = 'sem_arquivo_recuperavel', reservation_token_hash = NULL, reserved_until = NULL, updated_at = datetime('now') WHERE id = ?").run(unknown, j.id);
        d.prepare("UPDATE photo_generation_attempts SET state = 'expired', updated_at = datetime('now') WHERE job_id = ? AND state = 'unknown' AND authorized_at < datetime('now', '-24 hours')").run(j.id);
        d.prepare("INSERT INTO photo_audit_logs (job_id, event, from_state, to_state, detail, actor) VALUES (?, 'migracao.sem_arquivo', 'failed', 'pending', ?, 'migração 2.0')")
          .run(j.id, `#${j.recipe_code}: nenhuma imagem existe (${notStarted} geração(ões) não iniciada(s) por falta de prompt explícito, ${unknown} de resultado desconhecido já expirada(s)); sem arquivo recuperável. Histórico e autorizações preservados (nada devolvido); receita volta à fila sem bloquear o catálogo.`);
      }
    },
    down(d) {
      d.exec('DROP TABLE IF EXISTS photo_webhook_nonces; DROP TABLE IF EXISTS photo_worker; DROP TABLE IF EXISTS photo_operations; DROP TABLE IF EXISTS photo_providers; DROP TABLE IF EXISTS photo_limits;');
    },
  },
];

/** Cópia completa e consistente do banco antes de uma migração marcada com backup (fora da transação). */
function backup(d, id) {
  const file = d.prepare('PRAGMA database_list').all().find((x) => x.name === 'main')?.file;
  if (!file) return null; // banco em memória (testes)
  const path = require('node:path');
  const fs = require('node:fs');
  const dir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `antes-${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
  d.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  try { fs.chmodSync(out, 0o600); } catch { /* sem chmod */ }
  console.log(`💾 Backup do banco antes da migração ${id}: ${out}`);
  return out;
}

function ensure(d) {
  d.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '', applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
}
function up(d) {
  ensure(d);
  const done = new Set(d.prepare('SELECT id FROM schema_migrations').all().map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    if (m.backup && done.size) backup(d, m.id); // banco já existente: guarda uma cópia antes de alterar
    d.exec('BEGIN IMMEDIATE');
    try {
      m.up(d);
      d.prepare('INSERT INTO schema_migrations (id, description) VALUES (?, ?)').run(m.id, m.description);
      d.exec('COMMIT');
    } catch (e) {
      d.exec('ROLLBACK');
      throw e;
    }
  }
}
function down(d, id) {
  ensure(d);
  const m = MIGRATIONS.find((x) => x.id === id);
  if (!m) throw new Error(`Migração desconhecida: ${id}`);
  d.exec('BEGIN IMMEDIATE');
  try {
    m.down(d);
    d.prepare('DELETE FROM schema_migrations WHERE id = ?').run(id);
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}
const status = (d) => { ensure(d); const done = new Map(d.prepare('SELECT id, applied_at FROM schema_migrations').all().map((r) => [r.id, r.applied_at])); return MIGRATIONS.map((m) => ({ id: m.id, description: m.description, applied_at: done.get(m.id) || null })); };

module.exports = { up, down, status, backup, MIGRATIONS };
