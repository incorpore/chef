'use strict';
/**
 * Registro universal de fornecedores de imagem (Image Provider Registry) + adaptadores.
 *
 * Modalidades:
 *  - externo  : um agente MCP (ChatGPT, Claude, Gemini, n8n, agente próprio) gera a imagem e a ENTREGA ao Chef.
 *  - integrado: o próprio Chef pede a imagem a um serviço configurado (worker interno; polling ou webhook autenticado).
 *  - manual   : o administrador anexa uma fotografia pelo painel.
 *
 * Interface comum dos adaptadores (modo integrado):
 *   generate({ prompt, negative, provider, secret, timeoutMs, callbackUrl }) → { image: {buffer} } | { externalId, pollAfterS }
 *   poll({ externalId, provider, secret, timeoutMs })                          → { image: {buffer} } | { pending: true } | { failed: 'motivo' }
 *   webhook(body)                                                              → { externalId, image?: {buffer}|{url} , failed? }
 *
 * Segurança: segredos (chaves de API, segredo de webhook) ficam fora do banco, em data/photo-provider-secrets.json (modo 600)
 * ou em variáveis de ambiente (PHOTO_PROVIDER_<ID>_KEY / _WEBHOOK_SECRET); nunca são devolvidos nem registrados em log.
 * Nenhum fornecedor pago é ligado sem autorização explícita de custo do administrador + orçamento configurado.
 * Sem endpoints privados, automação de contas ou qualquer mecanismo para contornar limites de fornecedores.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const config = require('./config');

const KINDS = {
  mcp_externo: { mode: 'externo', label: 'Agente MCP externo', integrated: false },
  manual: { mode: 'manual', label: 'Anexo manual (painel)', integrated: false },
  openai_compativel: { mode: 'integrado', label: 'API de imagens compatível com OpenAI (OpenAI, LocalAI, outros)', integrated: true },
  google_imagen: { mode: 'integrado', label: 'Google Imagen (Gemini API)', integrated: true },
  comfyui: { mode: 'integrado', label: 'ComfyUI (local)', integrated: true },
  http_generico: { mode: 'integrado', label: 'Serviço HTTP personalizado', integrated: true },
};
const err = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, extra: { codigo_erro: code, ...extra } });
const parse = (s, dflt = {}) => { try { return JSON.parse(s || '') || dflt; } catch { return dflt; } };

// ---------------------------------------------------------------- segredos (fora do banco)
const secretsFile = () => path.join(config.dataDir, 'photo-provider-secrets.json');
function readSecrets() { try { return JSON.parse(fs.readFileSync(secretsFile(), 'utf8')); } catch { return {}; } }
function secretOf(id) {
  const envKey = `PHOTO_PROVIDER_${String(id).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const s = readSecrets()[id] || {};
  return { api_key: process.env[`${envKey}_KEY`] || s.api_key || '', webhook_secret: process.env[`${envKey}_WEBHOOK_SECRET`] || s.webhook_secret || '' };
}
function writeSecret(id, patch) {
  const all = readSecrets();
  all[id] = { ...(all[id] || {}) };
  for (const [k, v] of Object.entries(patch)) { if (v === null || v === '') delete all[id][k]; else if (typeof v === 'string') all[id][k] = v.slice(0, 500); }
  const f = secretsFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.part`, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(`${f}.part`, f);
  try { fs.chmodSync(f, 0o600); } catch { /* sem chmod */ }
}

// ---------------------------------------------------------------- registro
function row2(p) {
  if (!p) return null;
  const cfg = parse(p.config);
  return {
    id: p.id, name: p.name, kind: p.kind, mode: p.mode, enabled: !!p.enabled, paid: !!p.paid, costAuthorized: !!p.cost_authorized,
    cost: p.paid ? Number(p.cost_cents) || 0 : 0, config: cfg, limits: parse(p.limits), builtin: !!p.builtin, updatedBy: p.updated_by, updatedAt: p.updated_at,
  };
}
function get(id) {
  try { return row2(db.get().prepare('SELECT * FROM photo_providers WHERE id = ?').get(String(id || ''))); } catch { return null; }
}
function list() {
  try { return db.get().prepare('SELECT * FROM photo_providers ORDER BY builtin DESC, id').all().map(row2); } catch { return []; }
}
/** Visão pública (sem segredos, sem endpoint privado completo). */
function publicView(p, { admin = false } = {}) {
  const s = secretOf(p.id);
  const c = p.config;
  return {
    id: p.id, nome: p.name, tipo: p.kind, modalidade: p.mode, ativo: p.enabled, pago: p.paid, custo_autorizado: p.costAuthorized, custo_por_imagem_centavos: p.cost,
    ...(admin ? {
      endpoint: c.endpoint || '', endpoint_consulta: c.endpoint_consulta || '', modelo: c.modelo || '', formatos: c.formatos || ['image/png', 'image/jpeg', 'image/webp'], resolucao: c.resolucao || '1536x1024',
      proporcao: c.proporcao || '', parametros: c.parametros || {}, timeout_s: c.timeout_s || 120, tentativas: c.tentativas ?? 1, custo_maximo_centavos: c.custo_maximo_centavos || 0,
      callback: !!c.callback, consulta: !!c.consulta, intervalo_consulta_s: c.intervalo_consulta_s || 10, autenticacao: c.autenticacao || (p.kind === 'google_imagen' ? 'x-goog-api-key' : 'bearer'), cabecalho_chave: c.cabecalho_chave || '',
      segredo_configurado: !!s.api_key, segredo_webhook_configurado: !!s.webhook_secret, limites: p.limits, atualizado_por: p.updatedBy, atualizado_em: p.updatedAt,
    } : { integrado: KINDS[p.kind]?.integrated || false, limites: p.limits }),
  };
}

/** Pode ser usado agora? (ligado, pago só com autorização de custo; integrado precisa de endpoint) */
function assertUsable(p, mode = null) {
  if (!p) throw err(404, 'fornecedor_inexistente', 'Fornecedor não encontrado');
  if (!p.enabled) throw err(409, 'fornecedor_desativado', `O fornecedor ${p.name} está desativado (Painel → Produção de fotos → Fornecedores).`);
  if (mode && p.mode !== mode && !(mode === 'externo' && p.mode === 'externo')) throw err(409, 'modalidade_incompativel', `O fornecedor ${p.name} é da modalidade "${p.mode}", não "${mode}".`);
  if (p.paid && !p.costAuthorized) throw err(402, 'custo_nao_autorizado', `O fornecedor ${p.name} gera custo e o administrador não autorizou custos para ele.`);
  if (p.paid && !(p.config.custo_maximo_centavos > 0)) throw err(402, 'custo_maximo_ausente', `Defina o custo máximo por imagem do fornecedor ${p.name}.`);
  if (p.paid && p.cost > p.config.custo_maximo_centavos) throw err(402, 'custo_acima_do_maximo', `O custo por imagem de ${p.name} (${p.cost}) passa do máximo configurado (${p.config.custo_maximo_centavos}).`);
  if (KINDS[p.kind]?.integrated && !p.config.endpoint) throw err(409, 'endpoint_ausente', `Configure o endpoint do fornecedor ${p.name}.`);
  return p;
}

const ID_RE = /^[a-z][a-z0-9_]{1,39}$/;
/** Cria/atualiza (admin). Segredos vão para o arquivo protegido; ligar um pago exige autorizar_custos + custo máximo. */
function save(ctx, id, b = {}) {
  id = String(id || '').toLowerCase();
  if (!ID_RE.test(id)) throw err(400, 'id_invalido', 'id do fornecedor: letras minúsculas, números e _ (2–40)');
  const d = db.get();
  const cur = get(id);
  const kind = cur?.kind || String(b.tipo || '');
  if (!KINDS[kind]) throw err(400, 'tipo_invalido', `tipo deve ser um de: ${Object.keys(KINDS).join(', ')}`);
  const cfg = { ...(cur?.config || {}) };
  const S = (k, max = 500) => { if (b[k] !== undefined) cfg[k] = String(b[k] ?? '').trim().slice(0, max); };
  for (const k of ['endpoint', 'endpoint_consulta', 'modelo', 'resolucao', 'proporcao', 'autenticacao', 'cabecalho_chave']) S(k);
  for (const k of ['timeout_s', 'tentativas', 'custo_maximo_centavos', 'intervalo_consulta_s']) if (b[k] !== undefined) { const n = Number(b[k]); if (!Number.isFinite(n) || n < 0 || n > 100000) throw err(400, 'valor_invalido', `${k} inválido`); cfg[k] = Math.floor(n); }
  for (const k of ['callback', 'consulta']) if (b[k] !== undefined) cfg[k] = b[k] === true || b[k] === 'true' || b[k] === 'on';
  if (b.formatos !== undefined) cfg.formatos = (Array.isArray(b.formatos) ? b.formatos : String(b.formatos).split(',')).map((x) => String(x).trim()).filter((x) => /^image\/(png|jpeg|webp)$/.test(x));
  if (b.parametros !== undefined) {
    const p = typeof b.parametros === 'string' ? (b.parametros.trim() ? parse(b.parametros, null) : {}) : b.parametros;
    if (!p || typeof p !== 'object' || Array.isArray(p) || JSON.stringify(p).length > 20000) throw err(400, 'parametros_invalidos', 'parametros deve ser um objeto JSON (até 20 KB)');
    cfg.parametros = p;
  }
  if (cfg.endpoint) {
    let u;
    try { u = new URL(cfg.endpoint); } catch { throw err(400, 'endpoint_invalido', 'endpoint deve ser uma URL'); }
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) throw err(400, 'endpoint_invalido', 'endpoint deve ser http(s) sem credenciais na URL (a chave vai no campo de segredo)');
    if (u.protocol === 'http:' && (cur?.paid || b.pago)) throw err(400, 'endpoint_inseguro', 'Fornecedor pago exige https');
  }
  const limits = { ...(cur?.limits || {}) };
  if (b.limite !== undefined) limits.limite = Math.max(0, Math.floor(Number(b.limite) || 0));
  if (b.janela_horas !== undefined) limits.janela_horas = Math.max(1, Math.floor(Number(b.janela_horas) || 6));
  const paid = cur ? cur.paid : !!b.pago;
  const cost = b.custo_por_imagem_centavos !== undefined ? Math.max(0, Math.floor(Number(b.custo_por_imagem_centavos) || 0)) : (cur ? cur.cost : 0);
  let enabled = b.ativo !== undefined ? (b.ativo === true || b.ativo === 'true' || b.ativo === 'on') : (cur ? cur.enabled : false);
  let costAuth = cur ? cur.costAuthorized : false;
  if (b.autorizar_custos !== undefined) costAuth = b.autorizar_custos === true || b.autorizar_custos === 'true' || b.autorizar_custos === 'on';
  if (paid && enabled && (!costAuth || !(cfg.custo_maximo_centavos > 0))) throw err(402, 'custo_nao_autorizado', 'Para ligar um fornecedor pago, marque "autorizar custos" e defina o custo máximo por imagem. Nada foi ativado.');
  if (b.chave_api !== undefined || b.segredo_webhook !== undefined) writeSecret(id, { ...(b.chave_api !== undefined ? { api_key: b.chave_api } : {}), ...(b.segredo_webhook !== undefined ? { webhook_secret: b.segredo_webhook } : {}) });
  const actor = ctx?.user?.email || 'admin';
  const name = String(b.nome ?? cur?.name ?? id).trim().slice(0, 80) || id;
  d.prepare(`INSERT INTO photo_providers (id, name, kind, mode, enabled, paid, cost_authorized, cost_cents, config, limits, builtin, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled, cost_authorized = excluded.cost_authorized, cost_cents = excluded.cost_cents, config = excluded.config, limits = excluded.limits, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(id, name, kind, KINDS[kind].mode, enabled ? 1 : 0, paid ? 1 : 0, costAuth ? 1 : 0, cost, JSON.stringify(cfg), JSON.stringify(limits), actor);
  d.prepare("INSERT INTO photo_audit_logs (event, detail, actor) VALUES ('fornecedor.configurado', ?, ?)").run(`${id}: ${enabled ? 'ativo' : 'desativado'}${paid ? `, pago (custos ${costAuth ? 'autorizados' : 'não autorizados'})` : ''}`, actor);
  return publicView(get(id), { admin: true });
}

// ---------------------------------------------------------------- HTTP com limites (só para o endpoint configurado pelo administrador)
const MAX_BYTES = 25 * 1024 * 1024;
async function call(url, { method = 'GET', headers = {}, body = null, timeoutMs = 120e3, binary = false } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: ctl.signal, redirect: 'error' });
  } catch (e) {
    clearTimeout(t);
    // Sem resposta: conexão recusada / DNS = o pedido NÃO chegou (seguro dizer que não gerou); tempo esgotado = desconhecido
    const refused = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH/.test(String(e.cause?.code || e.code || e.message));
    throw err(424, ctl.signal.aborted ? 'fornecedor_timeout' : refused ? 'fornecedor_indisponivel' : 'fornecedor_falhou', ctl.signal.aborted ? 'O fornecedor não respondeu no tempo limite (resultado desconhecido)' : `Falha de rede ao chamar o fornecedor (${String(e.cause?.code || e.code || 'erro').slice(0, 30)})`, { enviado: !refused });
  }
  try {
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw err(413, 'resposta_grande', 'Resposta do fornecedor grande demais');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw err(413, 'resposta_grande', 'Resposta do fornecedor grande demais');
    if (!res.ok) throw err(424, res.status === 429 ? 'fornecedor_limite' : res.status >= 500 ? 'fornecedor_erro_servidor' : 'fornecedor_recusou', `O fornecedor respondeu HTTP ${res.status}`, { http_fornecedor: res.status, enviado: true });
    if (binary) return buf;
    try { return JSON.parse(buf.toString('utf8')); } catch { throw err(424, 'resposta_invalida', 'Resposta do fornecedor não é JSON válido', { enviado: true }); }
  } finally { clearTimeout(t); }
}
function authHeaders(p, secret) {
  if (!secret.api_key) return {};
  const how = p.config.autenticacao || (p.kind === 'google_imagen' ? 'x-goog-api-key' : 'bearer');
  if (how === 'nenhuma') return {};
  if (how === 'x-goog-api-key') return { 'x-goog-api-key': secret.api_key };
  if (how === 'cabecalho' && /^[A-Za-z0-9-]{2,40}$/.test(p.config.cabecalho_chave || '')) return { [p.config.cabecalho_chave]: secret.api_key };
  return { authorization: `Bearer ${secret.api_key}` };
}
const sameOrigin = (a, b) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };
const b64img = (s) => ({ buffer: Buffer.from(String(s).replace(/^data:[^,]+,/, ''), 'base64') });
const fill = (tpl, vars) => JSON.parse(JSON.stringify(tpl), (k, v) => (typeof v === 'string' ? v.replace(/\{\{(\w+)\}\}/g, (m, n) => (n in vars ? String(vars[n]) : m)) : v));

// ---------------------------------------------------------------- adaptadores
const ADAPTERS = {
  /** POST {endpoint} {model, prompt, size, n:1} → data[0].b64_json | data[0].url */
  openai_compativel: {
    async generate({ prompt, provider: p, secret, timeoutMs }) {
      const body = { model: p.config.modelo || undefined, prompt, n: 1, size: p.config.resolucao || '1536x1024', ...(p.config.parametros || {}) };
      const r = await call(p.config.endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(p, secret) }, body: JSON.stringify(body), timeoutMs });
      const it = r?.data?.[0];
      if (it?.b64_json) return { image: b64img(it.b64_json) };
      if (it?.url) return { image: { url: it.url } };
      throw err(424, 'resposta_invalida', 'O fornecedor não devolveu imagem (data[0].b64_json/url)', { enviado: true });
    },
  },
  /** POST {endpoint} (…:predict) {instances:[{prompt}], parameters:{sampleCount:1, aspectRatio}} → predictions[0].bytesBase64Encoded */
  google_imagen: {
    async generate({ prompt, provider: p, secret, timeoutMs }) {
      const body = { instances: [{ prompt }], parameters: { sampleCount: 1, aspectRatio: p.config.proporcao || '16:9', ...(p.config.parametros || {}) } };
      const r = await call(p.config.endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(p, secret) }, body: JSON.stringify(body), timeoutMs });
      const it = r?.predictions?.[0];
      if (it?.bytesBase64Encoded) return { image: b64img(it.bytesBase64Encoded) };
      throw err(424, 'resposta_invalida', 'O fornecedor não devolveu imagem (predictions[0].bytesBase64Encoded)', { enviado: true });
    },
  },
  /** ComfyUI: POST /prompt {prompt: workflow} → prompt_id; GET /history/{id} → outputs[*].images[0]; GET /view?… */
  comfyui: {
    async generate({ prompt, negative, provider: p, secret, timeoutMs }) {
      const wf = p.config.parametros?.workflow;
      if (!wf || typeof wf !== 'object') throw err(409, 'workflow_ausente', 'Configure parametros.workflow (JSON do ComfyUI em formato API, com {{prompt}}, {{negativo}} e {{semente}})', { enviado: false });
      const graph = fill(wf, { prompt, negativo: negative, semente: crypto.randomInt(1, 2 ** 31 - 1) });
      const base = p.config.endpoint.replace(/\/+$/, '');
      const r = await call(`${base}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(p, secret) }, body: JSON.stringify({ prompt: graph, client_id: 'chef' }), timeoutMs: Math.min(timeoutMs, 30e3) });
      if (!r?.prompt_id) throw err(424, 'resposta_invalida', 'ComfyUI não devolveu prompt_id', { enviado: true });
      return { externalId: String(r.prompt_id).slice(0, 100), pollAfterS: p.config.intervalo_consulta_s || 5 };
    },
    async poll({ externalId, provider: p, secret, timeoutMs }) {
      const base = p.config.endpoint.replace(/\/+$/, '');
      const h = await call(`${base}/history/${encodeURIComponent(externalId)}`, { headers: authHeaders(p, secret), timeoutMs: Math.min(timeoutMs, 30e3) });
      const item = h?.[externalId];
      if (!item) return { pending: true };
      if (item.status?.status_str === 'error') return { failed: 'ComfyUI informou erro na execução' };
      const img = Object.values(item.outputs || {}).flatMap((o) => o.images || [])[0];
      if (!img) return item.status?.completed ? { failed: 'execução concluída sem imagem' } : { pending: true };
      const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
      return { image: { buffer: await call(`${base}/view?${q}`, { headers: authHeaders(p, secret), timeoutMs: Math.min(timeoutMs, 60e3), binary: true }) } };
    },
  },
  /**
   * HTTP personalizado. POST {endpoint} {prompt, prompt_negativo, largura, altura, parametros, callback_url?}
   * Resposta: {imagem_base64 | url} (imediato) ou {id} (assíncrono: consulta em endpoint_consulta com {id}, ou webhook).
   */
  http_generico: {
    async generate({ prompt, negative, provider: p, secret, timeoutMs, callbackUrl }) {
      const [w, h] = String(p.config.resolucao || '1536x1024').split('x').map(Number);
      const body = { prompt, prompt_negativo: negative, largura: w || 1536, altura: h || 1024, parametros: p.config.parametros || {}, ...(p.config.callback && callbackUrl ? { callback_url: callbackUrl } : {}) };
      const r = await call(p.config.endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(p, secret) }, body: JSON.stringify(body), timeoutMs });
      return ADAPTERS.http_generico.parse(r, p);
    },
    async poll({ externalId, provider: p, secret, timeoutMs }) {
      const url = String(p.config.endpoint_consulta || '').replace('{id}', encodeURIComponent(externalId));
      if (!url || !sameOrigin(url, p.config.endpoint)) return { failed: 'endpoint_consulta ausente ou em outro domínio' };
      return ADAPTERS.http_generico.parse(await call(url, { headers: authHeaders(p, secret), timeoutMs: Math.min(timeoutMs, 30e3) }), p, true);
    },
    parse(r, p, polling = false) {
      if (r?.imagem_base64) return { image: b64img(r.imagem_base64) };
      if (r?.url) return { image: { url: String(r.url) } };
      if (r?.estado === 'falhou' || r?.erro) return { failed: String(r.erro || 'o serviço informou falha').slice(0, 200) };
      if (polling) return { pending: true };
      if (r?.id) return { externalId: String(r.id).slice(0, 100), pollAfterS: p.config.intervalo_consulta_s || 10 };
      throw err(424, 'resposta_invalida', 'Resposta sem imagem_base64, url ou id', { enviado: true });
    },
    webhook(b) {
      if (!b || !b.id) throw err(400, 'webhook_invalido', 'Corpo sem id');
      const r = ADAPTERS.http_generico.parse(b, { config: {} }, true);
      return { externalId: String(b.id).slice(0, 100), ...r };
    },
  },
};

/** Baixa a imagem devolvida por URL: mesmo domínio do endpoint configurado, ou URL pública com proteção SSRF completa. */
async function materialize(image, p, secret, timeoutMs) {
  if (image.buffer) return image.buffer;
  if (sameOrigin(image.url, p.config.endpoint)) return call(image.url, { headers: authHeaders(p, secret), timeoutMs: Math.min(timeoutMs, 60e3), binary: true });
  return (await require('./imgxfer')._fetchUrl(image.url)).buffer;
}

/** Verificação de webhook: HMAC-SHA256(segredo, `${timestamp}.${corpo}`), janela de 5 min e nonce de uso único (anti-replay). */
function verifyWebhook(providerId, { timestamp, nonce, signature, raw }) {
  const p = get(providerId);
  if (!p || !p.enabled || !p.config.callback) throw err(404, 'webhook_desconhecido', 'Webhook não configurado');
  const secret = secretOf(p.id).webhook_secret;
  if (!secret) throw err(404, 'webhook_desconhecido', 'Webhook não configurado');
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) throw err(401, 'webhook_expirado', 'Timestamp ausente ou fora da janela de 5 minutos');
  if (!/^[A-Za-z0-9_-]{16,100}$/.test(String(nonce || ''))) throw err(401, 'webhook_nonce', 'Nonce ausente ou inválido');
  const expect = crypto.createHmac('sha256', secret).update(`${ts}.`).update(raw || Buffer.alloc(0)).digest();
  const got = Buffer.from(String(signature || '').replace(/^sha256=/, ''), 'hex');
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) throw err(401, 'webhook_assinatura', 'Assinatura inválida');
  const d = db.get();
  d.prepare("DELETE FROM photo_webhook_nonces WHERE created_at < datetime('now', '-1 day')").run();
  const n = d.prepare('INSERT OR IGNORE INTO photo_webhook_nonces (provider_id, nonce) VALUES (?, ?)').run(p.id, nonce).changes;
  if (!n) throw err(409, 'webhook_repetido', 'Este webhook já foi recebido (replay recusado)');
  return p;
}

module.exports = { KINDS, ADAPTERS, get, list, save, publicView, assertUsable, secretOf, materialize, verifyWebhook, call };
