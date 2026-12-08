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
    id: '2026_12_photo_engine_v2',
    description: 'Universal Image Production Engine 2.0: operações do worker (fila persistente com lease), fornecedores, configuração de limites, avaliação vinculada ao hash',
    up(d) {
      d.exec(`
CREATE TABLE IF NOT EXISTS photo_operations (
  id TEXT PRIMARY KEY,                        -- op_…
  kind TEXT NOT NULL,                         -- publicar · gerar
  job_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'queued',       -- queued · running · retry_wait · waiting_provider · done · failed · cancelled
  idempotency_key TEXT NOT NULL,
  lease_owner TEXT NOT NULL DEFAULT '',
  lease_until TEXT,
  heartbeat_at TEXT,
  runs INTEGER NOT NULL DEFAULT 0,
  max_runs INTEGER NOT NULL DEFAULT 6,
  polls INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT NOT NULL DEFAULT (datetime('now')),
  external_id TEXT NOT NULL DEFAULT '',       -- id do trabalho no fornecedor (modo integrado)
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_photo_operations_idem ON photo_operations(kind, idempotency_key);
-- Uma única operação viva de cada tipo por tentativa (nunca duas publicações em paralelo)
CREATE UNIQUE INDEX IF NOT EXISTS ux_photo_operations_live ON photo_operations(kind, attempt_id) WHERE state IN ('queued', 'running', 'retry_wait', 'waiting_provider') AND attempt_id != '';
CREATE INDEX IF NOT EXISTS idx_photo_operations_run ON photo_operations(state, next_run_at);
CREATE INDEX IF NOT EXISTS idx_photo_operations_job ON photo_operations(job_id);
CREATE TABLE IF NOT EXISTS photo_providers (
  id TEXT PRIMARY KEY,                        -- slug
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                         -- mcp_externo · http_generico · openai · google · comfyui · local · personalizado
  mode TEXT NOT NULL DEFAULT 'externo',       -- externo (agente gera e entrega pelo MCP) · integrado (o Chef chama o fornecedor)
  enabled INTEGER NOT NULL DEFAULT 0,
  endpoint TEXT NOT NULL DEFAULT '',
  poll_endpoint TEXT NOT NULL DEFAULT '',
  credential_env TEXT NOT NULL DEFAULT '',    -- NOME da variável de ambiente com a credencial (o valor nunca vai para o banco)
  webhook_secret_env TEXT NOT NULL DEFAULT '',
  formats TEXT NOT NULL DEFAULT '["image/png","image/jpeg","image/webp"]',
  width INTEGER NOT NULL DEFAULT 1536,
  height INTEGER NOT NULL DEFAULT 1024,
  params TEXT NOT NULL DEFAULT '{}',
  window_limit INTEGER NOT NULL DEFAULT 0,    -- 0 = só o limite global
  window_hours INTEGER NOT NULL DEFAULT 6,
  timeout_s INTEGER NOT NULL DEFAULT 120,
  max_retries INTEGER NOT NULL DEFAULT 2,
  cost_cents INTEGER NOT NULL DEFAULT 0,      -- custo estimado por geração
  paid INTEGER NOT NULL DEFAULT 0,
  paid_authorized_by TEXT NOT NULL DEFAULT '',
  daily_budget_cents INTEGER NOT NULL DEFAULT 0,
  monthly_budget_cents INTEGER NOT NULL DEFAULT 0,
  supports_callback INTEGER NOT NULL DEFAULT 0,
  supports_polling INTEGER NOT NULL DEFAULT 0,
  allow_private_network INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO photo_providers (id, name, kind, mode, enabled) VALUES ('mcp-externo', 'Agente MCP externo (qualquer cliente)', 'mcp_externo', 'externo', 1);
INSERT OR IGNORE INTO photo_providers (id, name, kind, mode, enabled) VALUES ('chatgpt', 'ChatGPT (gerador nativo, arquivo openai/fileParams)', 'mcp_externo', 'externo', 1);
CREATE TABLE IF NOT EXISTS photo_engine_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS photo_worker_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  worker_id TEXT NOT NULL DEFAULT '',
  started_at TEXT,
  heartbeat_at TEXT,
  last_op TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  processed INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO photo_worker_state (id) VALUES (1);
`);
      const add = (table, col, def) => { if (!d.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
      add('photo_generation_attempts', 'provider_id', "TEXT NOT NULL DEFAULT ''");
      add('photo_generation_attempts', 'cost_cents', 'INTEGER NOT NULL DEFAULT 0');
      add('photo_quality_reviews', 'file_sha256', "TEXT NOT NULL DEFAULT ''");
      add('photo_quality_reviews', 'reviewer_kind', "TEXT NOT NULL DEFAULT 'agente'");
      add('photo_jobs', 'next_attempt_id', "TEXT NOT NULL DEFAULT ''");
      add('photo_jobs', 'provider_id', "TEXT NOT NULL DEFAULT ''");
      // Avaliações antigas: vincula ao hash do arquivo da própria tentativa (quando conhecido)
      d.exec("UPDATE photo_quality_reviews SET file_sha256 = COALESCE((SELECT a.file_sha256 FROM photo_generation_attempts a WHERE a.id = photo_quality_reviews.attempt_id), '') WHERE file_sha256 = ''");
      d.exec("UPDATE photo_generation_attempts SET provider_id = 'chatgpt' WHERE provider_id = '' AND origin != 'legado'");
      // Pendências migradas SEM autorização artificial: só registra o estado real de cada uma na auditoria
      for (const j of d.prepare("SELECT j.id, j.recipe_code, j.state, (SELECT a.state FROM photo_generation_attempts a WHERE a.job_id = j.id ORDER BY a.authorized_at DESC, a.rowid DESC LIMIT 1) at_state, (SELECT a.file_sha256 FROM photo_generation_attempts a WHERE a.job_id = j.id ORDER BY a.authorized_at DESC, a.rowid DESC LIMIT 1) sha FROM photo_jobs j WHERE j.state NOT IN ('completed', 'failed', 'skipped')").all()) {
        const semArquivo = !j.sha;
        const detail = `estado real na migração: trabalho ${j.state}, tentativa ${j.at_state || 'nenhuma'}, ${semArquivo ? 'nenhum arquivo confirmado no servidor (não pode ser publicada sem reenvio; não bloqueia o catálogo)' : 'arquivo confirmado no servidor'}`;
        d.prepare("INSERT INTO photo_audit_logs (job_id, event, from_state, to_state, detail, actor) VALUES (?, 'migracao.engine_v2', ?, ?, ?, 'migração')").run(j.id, j.state, j.state, detail);
      }
    },
    down(d) {
      // Só o que esta migração criou; colunas novas ficam (vazias, inofensivas). Receitas, fotos e histórico não são tocados.
      d.exec('DROP TABLE IF EXISTS photo_operations; DROP TABLE IF EXISTS photo_providers; DROP TABLE IF EXISTS photo_engine_settings; DROP TABLE IF EXISTS photo_worker_state;');
    },
  },
  {
    id: '2026_12_photo_owner',
    description: 'Produção fotográfica: dono (usuário autenticado) de cada trabalho e tentativa — a autorização passa a vir da identidade, não de credenciais devolvidas ao modelo',
    up(d) {
      const has = (t, c) => d.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c);
      for (const t of ['photo_jobs', 'photo_generation_attempts']) if (!has(t, 'owner_user_id')) d.exec(`ALTER TABLE ${t} ADD COLUMN owner_user_id INTEGER`);
      // Preenchimento sem apagar nada: tentativa ← quem a autorizou (trilha de auditoria); trabalho ← quem o reservou
      d.exec(`UPDATE photo_generation_attempts SET owner_user_id = (
        SELECT u.id FROM photo_audit_logs l JOIN users u ON (u.email = l.actor OR 'user:' || u.id = l.actor)
        WHERE l.attempt_id = photo_generation_attempts.id ORDER BY l.id LIMIT 1) WHERE owner_user_id IS NULL`);
      d.exec(`UPDATE photo_jobs SET owner_user_id = (SELECT u.id FROM users u WHERE u.email = photo_jobs.worker_id OR 'user:' || u.id = photo_jobs.worker_id) WHERE owner_user_id IS NULL AND worker_id != ''`);
      d.exec(`UPDATE photo_jobs SET owner_user_id = (SELECT a.owner_user_id FROM photo_generation_attempts a WHERE a.job_id = photo_jobs.id AND a.owner_user_id IS NOT NULL ORDER BY a.authorized_at DESC LIMIT 1) WHERE owner_user_id IS NULL`);
      d.exec('CREATE INDEX IF NOT EXISTS idx_photo_jobs_owner ON photo_jobs(owner_user_id)');
    },
    down(d) { d.exec('DROP INDEX IF EXISTS idx_photo_jobs_owner'); },
  },
  {
    id: '2026_12_photo_policies_v21',
    description: 'Universal Image Production Engine 2.1: política, cota opcional e circuit breaker POR fornecedor/conta; contabilização separada (contou na cota, liberada, solicitação enviada); fim das pausas e cotas globais automáticas',
    up(d) {
      const add = (table, col, def) => { if (!d.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
      // Política (tudo opcional: 0/vazio = sem restrição artificial do Chef)
      add('photo_providers', 'model', "TEXT NOT NULL DEFAULT ''");
      add('photo_providers', 'account', "TEXT NOT NULL DEFAULT ''");
      add('photo_providers', 'modality', "TEXT NOT NULL DEFAULT 'externo'"); // interativo · agendado · api · local · manual · externo
      add('photo_providers', 'client_pattern', "TEXT NOT NULL DEFAULT ''"); // regex do cliente (OAuth/chave/user-agent) obrigado a usar esta política
      add('photo_providers', 'quota_enabled', 'INTEGER NOT NULL DEFAULT 0');
      add('photo_providers', 'quota_group', "TEXT NOT NULL DEFAULT ''"); // integrações que dividem uma restrição real (mesma conta)
      add('photo_providers', 'min_interval_s', 'INTEGER NOT NULL DEFAULT 0');
      add('photo_providers', 'max_concurrency', 'INTEGER NOT NULL DEFAULT 0');
      add('photo_providers', 'breaker_enabled', 'INTEGER NOT NULL DEFAULT 1');
      add('photo_providers', 'breaker_max_failures', 'INTEGER NOT NULL DEFAULT 3');
      add('photo_providers', 'breaker_pause_minutes', 'INTEGER NOT NULL DEFAULT 60');
      add('photo_providers', 'breaker_recovery', "TEXT NOT NULL DEFAULT 'meio_aberto'");
      add('photo_providers', 'counting_policy', "TEXT NOT NULL DEFAULT 'liberar_verificada'");
      add('photo_providers', 'api_limits', "TEXT NOT NULL DEFAULT '{}'");
      // Estado do circuit breaker e pausa administrativa (por integração)
      add('photo_providers', 'breaker_state', "TEXT NOT NULL DEFAULT 'closed'");
      add('photo_providers', 'breaker_until', 'TEXT');
      add('photo_providers', 'breaker_opened_at', 'TEXT');
      add('photo_providers', 'breaker_reason', "TEXT NOT NULL DEFAULT ''");
      add('photo_providers', 'breaker_probe_attempt', "TEXT NOT NULL DEFAULT ''");
      add('photo_providers', 'consecutive_failures', 'INTEGER NOT NULL DEFAULT 0');
      add('photo_providers', 'last_failure_code', "TEXT NOT NULL DEFAULT ''");
      add('photo_providers', 'last_failure_kind', "TEXT NOT NULL DEFAULT ''");
      add('photo_providers', 'last_failure_at', 'TEXT');
      add('photo_providers', 'admin_paused', 'INTEGER NOT NULL DEFAULT 0');
      add('photo_providers', 'admin_pause_reason', "TEXT NOT NULL DEFAULT ''");
      add('photo_providers', 'admin_paused_by', "TEXT NOT NULL DEFAULT ''");
      add('photo_providers', 'admin_paused_until', 'TEXT');
      // Contabilização das tentativas (o histórico nunca é apagado)
      add('photo_generation_attempts', 'counts_quota', 'INTEGER NOT NULL DEFAULT 1');
      add('photo_generation_attempts', 'request_sent_at', 'TEXT');
      add('photo_generation_attempts', 'started_at', 'TEXT');
      add('photo_generation_attempts', 'released_at', 'TEXT');
      add('photo_generation_attempts', 'release_reason', "TEXT NOT NULL DEFAULT ''");
      add('photo_generation_attempts', 'outcome', "TEXT NOT NULL DEFAULT ''"); // nao_iniciada · recusada · desconhecido · gerada
      d.exec('CREATE INDEX IF NOT EXISTS idx_photo_attempts_provider ON photo_generation_attempts(provider_id, authorized_at)');
      // Anexos manuais nunca foram geração: não contam em cota nenhuma
      d.exec("UPDATE photo_generation_attempts SET counts_quota = 0 WHERE provider_id = 'manual' OR origin = 'manual'");

      // O limite global antigo vira a política LOCAL e conservadora do ChatGPT (não é a cota oficial da OpenAI)
      const setting = (k, def) => { const r = d.prepare('SELECT value FROM photo_engine_settings WHERE key = ?').get(k); return r ? Number(r.value) : def; };
      const lim = setting('limite_global', 5);
      const win = setting('janela_horas', 6);
      const backup = JSON.stringify({ limite_global: d.prepare("SELECT value FROM photo_engine_settings WHERE key = 'limite_global'").get()?.value ?? null, janela_horas: d.prepare("SELECT value FROM photo_engine_settings WHERE key = 'janela_horas'").get()?.value ?? null, intervalo_minimo_segundos: d.prepare("SELECT value FROM photo_engine_settings WHERE key = 'intervalo_minimo_segundos'").get()?.value ?? null, controller: d.prepare('SELECT * FROM photo_controller WHERE id = 1').get() || null });
      d.prepare("INSERT INTO photo_engine_settings (key, value, updated_by) VALUES ('backup_v20', ?, 'migração 2.1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(backup);
      const minInt = setting('intervalo_minimo_segundos', 0);
      // limite global deixa de existir como cota de geração (o novo "limite_global" é um teto de infraestrutura, 0 = desligado)
      d.exec("DELETE FROM photo_engine_settings WHERE key IN ('limite_global', 'intervalo_minimo_segundos')");

      const seed = d.prepare(`INSERT INTO photo_providers (id, name, kind, mode, enabled, modality, client_pattern, quota_enabled, window_limit, window_hours, quota_group, min_interval_s, breaker_max_failures, breaker_pause_minutes, counting_policy, model)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
      seed.run('chatgpt', 'ChatGPT — uso interativo (gerador nativo, arquivo openai/fileParams)', 'mcp_externo', 'externo', 1, 'interativo', 'openai|chatgpt', 1, lim, win, 'openai-chatgpt', minInt, 3, 60, 'liberar_verificada', 'gerador nativo do ChatGPT');
      seed.run('chatgpt-agendado', 'ChatGPT — tarefas agendadas', 'mcp_externo', 'externo', 1, 'agendado', 'openai|chatgpt', 1, lim, win, 'openai-chatgpt', minInt, 3, 120, 'conservadora', 'gerador nativo do ChatGPT');
      seed.run('manual', 'Envio manual / imagem já existente (sem geração)', 'personalizado', 'externo', 1, 'manual', '', 0, 0, 6, '', 0, 3, 60, 'liberar_verificada', '');
      seed.run('gerador-local', 'Gerador local (modelo próprio; sem cota artificial)', 'local', 'externo', 0, 'local', '', 0, 0, 6, '', 0, 5, 15, 'liberar_verificada', '');
      // O ChatGPT existente recebe a política local (5/6 h por padrão); o MCP externo fica sem cota artificial
      d.prepare("UPDATE photo_providers SET modality = 'interativo', client_pattern = 'openai|chatgpt', quota_enabled = 1, window_limit = CASE WHEN window_limit > 0 THEN window_limit ELSE ? END, window_hours = ?, quota_group = 'openai-chatgpt', min_interval_s = ? WHERE id = 'chatgpt'").run(lim, win, minInt);
      d.exec("UPDATE photo_providers SET modality = 'externo', quota_enabled = CASE WHEN window_limit > 0 THEN 1 ELSE 0 END WHERE id = 'mcp-externo'");
      d.exec("UPDATE photo_providers SET quota_enabled = 1 WHERE window_limit > 0 AND id NOT IN ('chatgpt', 'mcp-externo', 'chatgpt-agendado')");

      // Pausa GLOBAL automática deixa de existir: o circuito global aberto volta a funcionar; as falhas ficam com o fornecedor
      const c = d.prepare('SELECT * FROM photo_controller WHERE id = 1').get();
      if (c && c.state === 'circuit_open') {
        d.prepare("UPDATE photo_controller SET state = 'running', reason = '', circuit_until = NULL, changed_by = 'migração 2.1', updated_at = datetime('now') WHERE id = 1").run();
        d.prepare("UPDATE photo_providers SET consecutive_failures = ?, breaker_state = 'open', breaker_until = ?, breaker_opened_at = datetime('now'), breaker_reason = ? WHERE id = 'chatgpt'").run(c.consecutive_tech_failures || 0, c.circuit_until, `herdado da pausa global da versão 2.0: ${c.reason}`.slice(0, 200));
        d.prepare("INSERT INTO photo_audit_logs (event, detail, actor) VALUES ('migracao.v21', ?, 'migração')").run(`pausa global automática convertida em pausa só do fornecedor chatgpt (até ${c.circuit_until} UTC)`);
      }
      d.exec("UPDATE photo_controller SET consecutive_tech_failures = 0 WHERE id = 1");
      d.prepare("INSERT INTO photo_audit_logs (event, detail, actor) VALUES ('migracao.v21', ?, 'migração')").run(`limite global ${lim}/${win} h migrado para a política local do ChatGPT (grupo openai-chatgpt); demais fornecedores sem cota artificial`);
    },
    down(d) {
      // Volta à 2.0 sem apagar nada: restaura o limite global salvo; as colunas novas ficam (inofensivas para a 2.0)
      const b = d.prepare("SELECT value FROM photo_engine_settings WHERE key = 'backup_v20'").get();
      const v = b ? JSON.parse(b.value) : {};
      const put = (k, val) => { if (val != null) d.prepare("INSERT INTO photo_engine_settings (key, value, updated_by) VALUES (?, ?, 'rollback 2.1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(k, String(val)); };
      const ch = d.prepare("SELECT window_limit, window_hours, min_interval_s FROM photo_providers WHERE id = 'chatgpt'").get();
      put('limite_global', v.limite_global ?? ch?.window_limit ?? 5);
      put('janela_horas', v.janela_horas ?? ch?.window_hours ?? 6);
      put('intervalo_minimo_segundos', v.intervalo_minimo_segundos ?? ch?.min_interval_s ?? 0);
      d.exec('DROP INDEX IF EXISTS idx_photo_attempts_provider');
    },
  },
];

function ensure(d) {
  d.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '', applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
}
/** Cópia consistente do banco antes de aplicar migrações num banco que já tem dados (VACUUM INTO). */
function backup(d, pendingIds) {
  if (process.env.MIGRATION_BACKUP === 'off') return null;
  const path = require('node:path');
  const fs = require('node:fs');
  const dir = path.join(require('./config').dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `antes-${pendingIds[0]}-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  d.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  console.log(`💾 Backup do banco antes das migrações (${pendingIds.join(', ')}): ${file}`);
  return file;
}
function up(d) {
  ensure(d);
  const done = new Set(d.prepare('SELECT id FROM schema_migrations').all().map((r) => r.id));
  const pending = MIGRATIONS.filter((m) => !done.has(m.id)).map((m) => m.id);
  if (pending.length && done.size) {
    try { backup(d, pending); } catch (e) { console.error(`[migração] backup falhou (${e.message}); migração cancelada para não arriscar os dados`); throw e; }
  }
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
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

module.exports = { up, down, status, MIGRATIONS };
