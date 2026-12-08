'use strict';
/**
 * Recebimento universal de imagens (qualquer cliente MCP ou HTTP, sem SDK de fornecedor).
 *
 * Modalidades — todas convergem para validateImage() e geram um arquivo interno "img_…" do dono:
 *  A. openai   objeto { download_url, file_id } do ChatGPT (openai/fileParams; mantido como está)
 *  B. url      URL https (inclusive temporária/assinada): proteção SSRF + DNS rebinding do importador
 *  C. base64   Base64 puro ou Data URI (image/jpeg|png|webp)
 *  D. fragmentos  sessão + fragmentos Base64 numerados (≤ 128 KiB cada), retomável, SHA-256 por fragmento e total
 *  E. arquivo_id  arquivo "img_…" já recebido pelo MESMO usuário (nunca caminhos do sistema)
 *  F. http     URL de upload assinada, curta e de uso único (PUT), criada e finalizada pelo MCP
 *
 * Receber NÃO publica e NÃO consome autorização de geração. A publicação continua exclusivamente no controlador
 * fotográfico (photoprod.complete), com as mesmas regras (reserva, dono do trabalho, avaliação ≥ 95, capa existente, etc.).
 *
 * Segurança: assinatura binária real, só JPEG/PNG/WebP, limite de bytes e de pixels (contra bombas de descompressão),
 * decodificação completa pelo sharp, nomes sanitizados, arquivos isolados por usuário, expiração automática, limites de
 * requisição e de espaço por usuário, e nenhum token, Base64 ou URL assinada em logs ou no banco.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const config = require('./config');
const sec = require('./security');

const PROTOCOL = 'chef-img/1';
const MIMES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_PIXELS = 50e6;
const CHUNK_MAX = 128 * 1024; // bytes binários por fragmento (antes do Base64)
const env = (k, d) => Number(process.env[k]) || d;
const maxBytes = () => Math.round((env('IMG_MAX_MB', 0) || Number(require('./settings').all().imgMaxInputMb) || 20) * 1024 * 1024);
const RETAIN_H = () => env('IMG_RETAIN_HOURS', 24); // arquivo recebido e não usado
const XFER_IDLE_MIN = () => env('IMG_TRANSFER_IDLE_MINUTES', 60); // transferência sem atividade expira
const XFER_MAX_H = 6; // nunca vive mais que isso
const HTTP_UPLOAD_MIN = 15;
const QUOTA_MB = () => env('IMG_QUOTA_MB', 300); // espaço temporário por usuário
const MAX_OPEN = () => env('IMG_MAX_OPEN_TRANSFERS', 10);
const RATE = { receber: [60, 60e3], fragmento: [900, 60e3], transferencia: [30, 60e3], teste: [30, 600e3] };

const bad = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, extra: { codigo_erro: code, ...extra } });
const sql = (ms = 0) => new Date(Date.now() + ms).toISOString().replace('T', ' ').slice(0, 19);
const iso = (s) => (s ? `${s.replace(' ', 'T')}Z` : null);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const newId = (p) => `${p}_${crypto.randomBytes(10).toString('hex')}`;
const safeName = (s) => String(s || '').normalize('NFKC').replace(/[\\/]+/g, '_').replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').slice(0, 100);
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

function dirs() {
  const inbox = path.join(config.dataDir, 'img-inbox');
  const xfer = path.join(config.dataDir, 'img-transfers');
  for (const d of [inbox, xfer]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return { inbox, xfer };
}
const inboxPath = (row) => path.join(dirs().inbox, `${row.id}.${EXT[row.mime] || 'bin'}`);
const xferDir = (id) => {
  if (!/^xfer_[0-9a-f]{20}$/.test(id)) throw bad(400, 'transferencia_invalida', 'Identificador de transferência inválido');
  return path.join(dirs().xfer, id);
};

function event(userId, evt, { source = '', code = '', detail = '', ref = '' } = {}) {
  try {
    db.get().prepare('INSERT INTO image_transfer_events (user_id, source, event, code, detail, ref) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId ?? null, source, evt, String(code).slice(0, 60), require('./mcplog').redact(detail).slice(0, 300), String(ref).slice(0, 60));
  } catch { /* o registro nunca derruba a operação */ }
}

function rate(user, kind) {
  if (process.env.RATE_LIMIT === 'off' && process.env.IMG_RATE_FORCE !== '1') return;
  const [max, win] = RATE[kind];
  const r = sec.hit(`img:${kind}:${user.id}`, env(`IMG_RATE_${kind.toUpperCase()}`, max), win);
  if (r.over) throw bad(429, 'limite_requisicoes', `Muitas requisições de "${kind}". Tente de novo em ${r.reset} s.`, { tentar_novamente_em_s: r.reset });
}
function needUser(ctx) {
  if (!ctx?.user?.id) throw bad(401, 'nao_autenticado', 'Autenticação obrigatória');
  return ctx.user;
}
const isAdmin = (u) => u?.role === 'admin';
const str = (v, name, max = 200, required = false) => {
  if (v === undefined || v === null || v === '') { if (required) throw bad(400, 'parametro_obrigatorio', `Informe ${name}`); return ''; }
  if (typeof v !== 'string' && typeof v !== 'number') throw bad(400, 'parametro_invalido', `${name} deve ser texto`);
  return String(v).trim().slice(0, max);
};
const keyOf = (v, required = true) => {
  const k = str(v, 'idempotency_key', 200, required);
  if (k && !/^[\w.:\-]{8,200}$/.test(k)) throw bad(400, 'chave_invalida', 'idempotency_key: 8 a 200 caracteres (letras, números, . _ - :)');
  return k || null;
};
/** Origem: o que o servidor VERIFICOU (como autenticou) + o que o cliente DECLAROU (marcado como tal). */
function originOf(ctx, declared) {
  const o = { autenticacao: ctx?.origin?.via || 'sessao' };
  if (ctx?.origin?.cliente) o.cliente_oauth = ctx.origin.cliente;
  if (ctx?.origin?.nome) o.chave_api = ctx.origin.nome;
  if (ctx?.userAgent) o.user_agent = String(ctx.userAgent).slice(0, 120);
  if (declared && typeof declared === 'object') {
    o.declarado = {};
    for (const k of ['cliente', 'fornecedor', 'modelo', 'versao']) if (typeof declared[k] === 'string') o.declarado[k] = safeName(declared[k]).slice(0, 60);
  }
  return o;
}
const quotaUsed = (uid) => {
  const d = db.get();
  const a = d.prepare("SELECT COALESCE(SUM(size), 0) n FROM image_files WHERE user_id = ? AND state = 'disponivel'").get(uid).n;
  const b = d.prepare("SELECT COALESCE(SUM(total_size), 0) n FROM image_transfers WHERE user_id = ? AND state = 'aberta'").get(uid).n;
  return a + b;
};
function checkQuota(uid, extra) {
  const lim = QUOTA_MB() * 1024 * 1024;
  if (quotaUsed(uid) + extra > lim) throw bad(413, 'espaco_temporario_esgotado', `Espaço temporário do usuário esgotado (${QUOTA_MB()} MB). Use ou cancele arquivos/transferências pendentes, ou aguarde a expiração.`);
}

// ---------------------------------------------------------------- validação central
/** Valida bytes reais: tamanho, assinatura, formato permitido, decodificação completa, pixels. Não grava nada. */
async function validateImage(buffer, { declaredMime = null, expectSha = null } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw bad(400, 'arquivo_vazio', 'Arquivo vazio');
  if (buffer.length > maxBytes()) throw bad(413, 'arquivo_grande', `Arquivo maior que ${Math.round(maxBytes() / 1048576)} MB`);
  const hash = sha(buffer);
  if (expectSha && hash !== String(expectSha).toLowerCase()) throw bad(422, 'hash_invalido', 'O SHA-256 do arquivo não confere com o informado (arquivo corrompido ou incompleto)');
  const mime = sec.sniffMime(buffer.subarray(0, 16));
  if (!mime || !MIMES.includes(mime)) throw bad(415, 'formato_nao_permitido', `Formato não permitido (conteúdo real: ${mime || 'desconhecido'}). Aceitos: JPEG, PNG e WebP.`);
  if (declaredMime && /^image\//.test(declaredMime) && declaredMime.replace('jpg', 'jpeg') !== mime) declaredMime = `${declaredMime} (diferente do real)`;
  const sharp = require('sharp');
  let meta;
  try {
    meta = await sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).metadata();
    if (!meta.width || !meta.height) throw new Error('sem dimensões');
    if (meta.width * meta.height > MAX_PIXELS) throw new Error('pixel limit');
    // decodifica de verdade (pega arquivos truncados/corrompidos que passam no cabeçalho)
    await sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).resize(32, 32, { fit: 'inside' }).raw().toBuffer();
  } catch (e) {
    throw /pixel limit/i.test(e.message) ? bad(413, 'pixels_demais', `Imagem grande demais (máx. ${MAX_PIXELS / 1e6} megapixels)`) : bad(415, 'imagem_corrompida', 'A imagem está corrompida ou não pôde ser decodificada');
  }
  return { buffer, mime, size: buffer.length, width: meta.width, height: meta.height, sha256: hash, declaredMime, hasExif: !!meta.exif };
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const B64URL = /^[A-Za-z0-9_-]*={0,2}$/;
function decodeBase64(raw, { mime = null } = {}) {
  if (typeof raw !== 'string') throw bad(400, 'base64_invalido', 'dados deve ser texto Base64');
  let s = raw.trim();
  const m = s.match(/^data:([\w.+-]+\/[\w.+-]+)?(;[\w-]+=[\w.-]+)*;base64,/i);
  if (/^data:/i.test(s) && !m) throw bad(400, 'base64_invalido', 'Data URI inválida (use data:image/png;base64,…)');
  let declared = mime;
  if (m) { declared = (m[1] || '').toLowerCase() || declared; s = s.slice(m[0].length); }
  if (declared && !MIMES.includes(declared.replace('image/jpg', 'image/jpeg'))) throw bad(415, 'formato_nao_permitido', `Tipo informado não permitido (${declared}). Aceitos: image/jpeg, image/png, image/webp.`);
  s = s.replace(/\s+/g, '');
  if (s.length > Math.ceil(maxBytes() / 3) * 4 + 8) throw bad(413, 'arquivo_grande', `Arquivo maior que ${Math.round(maxBytes() / 1048576)} MB`);
  if (!s || s.length % 4 === 1 || !(B64.test(s) || B64URL.test(s))) throw bad(400, 'base64_invalido', 'Base64 inválido (caracteres ou tamanho incorretos)');
  const buf = Buffer.from(s, B64.test(s) ? 'base64' : 'base64url');
  if (!buf.length) throw bad(400, 'base64_invalido', 'Base64 vazio');
  return { buffer: buf, declared };
}

async function fetchUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { throw bad(400, 'url_invalida', 'URL inválida'); }
  const test = process.env.IMPORT_ALLOW_PRIVATE === '1';
  if (u.protocol !== 'https:' && !(test && u.protocol === 'http:')) throw bad(400, 'url_nao_https', 'A URL precisa ser https');
  try {
    const r = await require('./importer').fetchLimited(u.toString(), { accept: 'image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.1', maxBytes: maxBytes() });
    return { buffer: r.buffer, host: (() => { try { return new URL(r.finalUrl).host; } catch { return ''; } })() };
  } catch (e) {
    const m = String(e.message || '');
    if (/não permitid|usuário\/senha|Porta/i.test(m)) throw bad(400, 'endereco_bloqueado', `Endereço não permitido (proteção contra acesso à rede interna): ${m.slice(0, 80)}`);
    if (/grande demais/.test(m)) throw bad(413, 'arquivo_grande', `Arquivo maior que ${Math.round(maxBytes() / 1048576)} MB`);
    if (/demorou/.test(m)) throw bad(424, 'download_lento', 'O download demorou demais');
    if (/erro (401|403|404|410)/.test(m)) throw bad(410, 'url_expirada', 'A URL não está mais acessível (expirou ou exige login). Envie de novo ou use Base64/fragmentos.');
    if (/Redirecionamentos/.test(m)) throw bad(400, 'redirecionamentos_demais', 'Redirecionamentos demais');
    throw bad(424, 'download_falhou', `Não foi possível baixar a imagem (${m.slice(0, 80)})`);
  }
}

/**
 * Converte qualquer fonte em bytes validados. fonte = { tipo: url|base64|arquivo_id|openai, … }.
 * Devolve { file (validado), source, host, existing (linha image_files se veio de arquivo_id), fileId (id externo) }.
 */
async function bytesFrom(user, fonte) {
  if (!fonte || typeof fonte !== 'object' || Array.isArray(fonte)) throw bad(400, 'fonte_invalida', 'Informe fonte: { tipo: "url" | "base64" | "arquivo_id" | "openai", … }');
  const tipo = str(fonte.tipo, 'fonte.tipo', 20, true);
  if (tipo === 'url') {
    const { buffer, host } = await fetchUrl(str(fonte.url, 'fonte.url', 4000, true));
    return { file: await validateImage(buffer, { expectSha: fonte.sha256 || null }), source: 'url', host };
  }
  if (tipo === 'base64') {
    const { buffer, declared } = decodeBase64(fonte.dados ?? fonte.data, { mime: fonte.mime_type ? String(fonte.mime_type).toLowerCase() : null });
    return { file: await validateImage(buffer, { declaredMime: declared, expectSha: fonte.sha256 || null }), source: 'base64', host: '' };
  }
  if (tipo === 'arquivo_id') {
    const row = getOwned(user, str(fonte.arquivo_id, 'fonte.arquivo_id', 60, true));
    const buffer = fs.readFileSync(inboxPath(row));
    if (sha(buffer) !== row.sha256) throw bad(422, 'arquivo_alterado', 'O arquivo guardado não confere com o SHA-256 registrado; envie de novo');
    return { file: await validateImage(buffer), source: row.source, host: row.source_host, existing: row };
  }
  if (tipo === 'openai') {
    const obj = fonte.arquivo && typeof fonte.arquivo === 'object' ? fonte.arquivo : fonte;
    let f;
    try { f = await require('./mcp-files').receive(obj); } catch (e) { throw bad(e.status && e.status < 500 ? e.status : 424, e.status === 410 ? 'reenvio_necessario' : e.status === 415 ? 'imagem_corrompida' : e.status === 413 ? 'arquivo_grande' : 'download_falhou', e.message); }
    return { file: await validateImage(f.buffer, { declaredMime: f.declaredMime }), source: 'openai', host: f.host, fileId: String(obj.file_id).slice(0, 200), name: f.name };
  }
  throw bad(400, 'fonte_invalida', `fonte.tipo desconhecido: "${tipo}" (use url, base64, arquivo_id ou openai)`);
}

/** Arquivo interno do usuário (isolamento: outro usuário recebe "não encontrado"). */
function getOwned(user, id) {
  if (!/^img_[0-9a-f]{20}$/.test(id)) throw bad(400, 'arquivo_id_invalido', 'arquivo_id inválido (esperado img_…; caminhos não são aceitos)');
  const row = db.get().prepare('SELECT * FROM image_files WHERE id = ?').get(id);
  if (!row || row.user_id !== user.id) throw bad(404, 'arquivo_inexistente', 'Arquivo não encontrado para este usuário');
  if (row.state === 'expirado' || !fs.existsSync(inboxPath(row))) throw bad(410, 'arquivo_expirado', 'O arquivo expirou e foi removido; envie de novo');
  return row;
}

/** Grava (ou reaproveita) um arquivo validado no armazenamento temporário do usuário. */
function store(user, file, { source, host = '', name = '', origin = {}, key = null }) {
  const d = db.get();
  const same = d.prepare("SELECT * FROM image_files WHERE user_id = ? AND sha256 = ? AND state != 'expirado' ORDER BY created_at DESC LIMIT 1").get(user.id, file.sha256);
  if (same && fs.existsSync(inboxPath(same))) {
    d.prepare('UPDATE image_files SET expires_at = MAX(expires_at, ?), updated_at = ? WHERE id = ?').run(sql(RETAIN_H() * 3600e3), sql(), same.id);
    return { row: d.prepare('SELECT * FROM image_files WHERE id = ?').get(same.id), reused: true };
  }
  checkQuota(user.id, file.size);
  const id = newId('img');
  const row = { id, mime: file.mime };
  const f = inboxPath(row);
  try {
    fs.writeFileSync(`${f}.part`, file.buffer, { mode: 0o600 });
    fs.renameSync(`${f}.part`, f);
  } catch (e) {
    try { fs.rmSync(`${f}.part`, { force: true }); } catch { /* nada */ }
    throw bad(424, 'falha_armazenamento', `Não foi possível guardar o arquivo (${String(e.code || e.message).slice(0, 40)})`);
  }
  d.prepare('INSERT INTO image_files (id, user_id, sha256, mime, width, height, size, name, source, origin, source_host, idempotency_key, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, user.id, file.sha256, file.mime, file.width, file.height, file.size, safeName(name), source, JSON.stringify(origin), host, key, sql(RETAIN_H() * 3600e3));
  return { row: d.prepare('SELECT * FROM image_files WHERE id = ?').get(id), reused: false };
}

const fileOut = (row, extra = {}) => ({
  status: 'ok',
  arquivo_id: row.id,
  sha256: row.sha256,
  formato: row.mime,
  largura: row.width,
  altura: row.height,
  tamanho_bytes: row.size,
  proporcao: Math.round((row.width / row.height) * 1000) / 1000,
  validacao: 'aprovada (assinatura binária, decodificação completa, limites de tamanho e pixels)',
  adequada_para_capa: row.width >= 1200 && row.width / row.height >= 1.4 && row.width / row.height <= 1.6,
  modalidade: row.source,
  estado: row.state,
  retencao_ate: iso(row.expires_at),
  publicado: false,
  ...extra,
});

// ---------------------------------------------------------------- B/C/E/A: recebimento direto
async function receive(ctx, a = {}) {
  const user = needUser(ctx);
  sweep();
  rate(user, 'receber');
  const key = keyOf(a.idempotency_key);
  const d = db.get();
  const prev = d.prepare('SELECT * FROM image_files WHERE user_id = ? AND idempotency_key = ?').get(user.id, key);
  if (prev && prev.state !== 'expirado') return fileOut(prev, { idempotente: true });
  const fonte = a.fonte || (a.arquivo ? { tipo: 'openai', arquivo: a.arquivo } : null);
  let got;
  try { got = await bytesFrom(user, fonte); } catch (e) { event(user.id, 'falha', { source: fonte?.tipo || '', code: e.code, detail: e.message }); throw e; }
  if (got.existing) return fileOut(got.existing, { observacao: 'Arquivo já estava no servidor (nada foi recebido de novo).' });
  const { row, reused } = store(user, got.file, { source: got.source, host: got.host, name: got.name || a.nome_arquivo, origin: originOf(ctx, a.cliente), key: null });
  if (!reused) d.prepare('UPDATE image_files SET idempotency_key = ? WHERE id = ? AND idempotency_key IS NULL').run(key, row.id);
  event(user.id, 'recebido', { source: got.source, ref: row.id, detail: `${row.width}x${row.height} ${row.size} B ${got.host}` });
  return fileOut(d.prepare('SELECT * FROM image_files WHERE id = ?').get(row.id), reused ? { observacao: 'Arquivo idêntico (mesmo SHA-256) já recebido: reaproveitado.' } : {});
}

/** Validação sem guardar nada (diagnóstico). */
async function testReceive(ctx, a = {}) {
  const user = needUser(ctx);
  rate(user, 'teste');
  const t0 = Date.now();
  const fonte = a.fonte || (a.arquivo ? { tipo: 'openai', arquivo: a.arquivo } : null);
  try {
    const got = await bytesFrom(user, fonte);
    const f = got.file;
    const dup = require('./imagepipe').duplicates({ sha256Original: f.sha256 }, { excludeRecipeId: null });
    event(user.id, 'teste', { source: got.source, detail: `${f.width}x${f.height}` });
    return {
      status: 'ok', modalidade: got.source, formato: f.mime, formato_informado: f.declaredMime || null, largura: f.width, altura: f.height, tamanho_bytes: f.size, sha256: f.sha256,
      origem_host: got.host || null, metadados_exif: f.hasExif, adequada_para_capa: f.width >= 1200 && f.width / f.height >= 1.4 && f.width / f.height <= 1.6,
      ja_usada_em_receita: dup.exact.length > 0, tempo_ms: Date.now() - t0,
      observacao: 'Arquivo validado e descartado: nada foi gravado, nenhuma receita mudou e nenhuma autorização foi usada.',
    };
  } catch (e) {
    event(user.id, 'falha', { source: fonte?.tipo || '', code: e.code, detail: `teste: ${e.message}` });
    throw e;
  }
}

// ---------------------------------------------------------------- D/F: transferências
function getTransfer(user, id) {
  const tid = str(id, 'transferencia_id', 40, true);
  xferDir(tid);
  const t = db.get().prepare('SELECT * FROM image_transfers WHERE id = ?').get(tid);
  if (!t || t.user_id !== user.id) throw bad(404, 'transferencia_inexistente', 'Transferência não encontrada para este usuário');
  return t;
}
function received(t) {
  return db.get().prepare('SELECT idx, size FROM image_transfer_chunks WHERE transfer_id = ? ORDER BY idx').all(t.id);
}
function transferOut(t, extra = {}) {
  const got = received(t);
  const have = new Set(got.map((c) => c.idx));
  const missing = [];
  for (let i = 0; i < t.total_chunks && missing.length < 200; i++) if (!have.has(i)) missing.push(i);
  const bytes = got.reduce((s, c) => s + c.size, 0);
  const out = {
    status: 'ok', transferencia_id: t.id, estado: t.state, modo: t.mode, nome_arquivo: t.file_name, mime_type: t.mime, tamanho_total: t.total_size, sha256: t.sha256,
    tamanho_fragmento: t.chunk_size, total_fragmentos: t.total_chunks,
    fragmentos_recebidos: got.length, fragmentos_pendentes: t.mode === 'http' ? [] : missing, mais_pendentes: t.mode !== 'http' && t.total_chunks - got.length > missing.length,
    bytes_recebidos: t.mode === 'http' ? (fs.existsSync(path.join(xferDir(t.id), 'conteudo.bin')) ? t.total_size : 0) : bytes,
    progresso: t.mode === 'http' ? (fs.existsSync(path.join(xferDir(t.id), 'conteudo.bin')) ? 100 : 0) : Math.round((got.length / t.total_chunks) * 100),
    expira_em: iso(t.expires_at), arquivo_id: t.file_id || null, trabalho_id: t.job_id || null, erro: t.error_code || null,
    ...extra,
  };
  return out;
}
const touch = (t) => db.get().prepare(`UPDATE image_transfers SET updated_at = ?, expires_at = MIN(?, datetime(created_at, '+${XFER_MAX_H} hours')) WHERE id = ?`).run(sql(), sql(XFER_IDLE_MIN() * 60e3), t.id);
function assertOpen(t) {
  if (t.state === 'aberta' && t.expires_at < sql()) { expireTransfer(t, 'expirada'); t.state = 'expirada'; }
  if (t.state !== 'aberta') throw bad(t.state === 'expirada' ? 410 : 409, `transferencia_${t.state}`, `A transferência está "${t.state}"${t.state === 'expirada' ? '; inicie outra (os fragmentos foram descartados)' : ''}`, { estado: t.state, arquivo_id: t.file_id || null });
}

function start(ctx, a = {}, { baseUrl = '' } = {}) {
  const user = needUser(ctx);
  sweep();
  rate(user, 'transferencia');
  const key = keyOf(a.idempotency_key);
  const mime = str(a.mime_type, 'mime_type', 40, true).toLowerCase().replace('image/jpg', 'image/jpeg');
  if (!MIMES.includes(mime)) throw bad(415, 'formato_nao_permitido', 'mime_type deve ser image/jpeg, image/png ou image/webp');
  const total = Number(a.tamanho_total);
  if (!Number.isInteger(total) || total < 1) throw bad(400, 'tamanho_invalido', 'tamanho_total deve ser um inteiro positivo (bytes)');
  if (total > maxBytes()) throw bad(413, 'arquivo_grande', `Arquivo maior que ${Math.round(maxBytes() / 1048576)} MB`);
  const hash = str(a.sha256, 'sha256', 64, true).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw bad(400, 'sha256_invalido', 'sha256 deve ter 64 caracteres hexadecimais');
  const mode = a.modo === 'http' ? 'http' : 'fragmentos';
  const chunk = a.tamanho_fragmento === undefined ? CHUNK_MAX : Number(a.tamanho_fragmento);
  if (!Number.isInteger(chunk) || chunk < 1024 || chunk > CHUNK_MAX) throw bad(400, 'fragmento_invalido', `tamanho_fragmento deve ser de 1024 a ${CHUNK_MAX} bytes (antes do Base64)`);
  const jobId = str(a.trabalho_id, 'trabalho_id', 60);
  if (jobId && !isAdmin(user)) throw bad(403, 'sem_permissao', 'Só administradores vinculam transferências a trabalhos fotográficos');
  if (jobId && !db.get().prepare('SELECT 1 FROM photo_jobs WHERE id = ?').get(jobId)) throw bad(404, 'trabalho_inexistente', 'Trabalho fotográfico não encontrado');
  const d = db.get();
  return db.tx(() => {
    const prev = d.prepare('SELECT * FROM image_transfers WHERE user_id = ? AND idempotency_key = ?').get(user.id, key);
    if (prev) {
      if (prev.sha256 !== hash || prev.total_size !== total) throw bad(409, 'chave_reutilizada', 'Esta idempotency_key já foi usada para outro arquivo');
      return transferOut(prev, { idempotente: true });
    }
    const open = d.prepare("SELECT COUNT(*) n FROM image_transfers WHERE user_id = ? AND state = 'aberta'").get(user.id).n;
    if (open >= MAX_OPEN()) throw bad(429, 'transferencias_demais', `Há ${open} transferências abertas; finalize ou cancele alguma antes`);
    checkQuota(user.id, total);
    const id = newId('xfer');
    fs.mkdirSync(xferDir(id), { recursive: true, mode: 0o700 });
    let upload = null;
    let tokenHash = null;
    if (mode === 'http') {
      const token = crypto.randomBytes(32).toString('base64url');
      tokenHash = sha(token);
      upload = { metodo: 'PUT', url: `${baseUrl}/api/v1/imagens/transferencias/${id}/conteudo?assinatura=${token}`, cabecalhos: { 'content-type': mime }, expira_em: iso(sql(HTTP_UPLOAD_MIN * 60e3)), uso_unico: true, observacao: 'Envie o arquivo inteiro como corpo da requisição (não multipart). Depois chame finalizar_transferencia_imagem.' };
    }
    d.prepare('INSERT INTO image_transfers (id, user_id, file_name, mime, total_size, sha256, chunk_size, total_chunks, mode, upload_token_hash, upload_expires_at, job_id, attempt_id, origin, idempotency_key, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, user.id, safeName(a.nome_arquivo) || `${id}.${EXT[mime]}`, mime, total, hash, mode === 'http' ? total : chunk, mode === 'http' ? 1 : Math.ceil(total / chunk), mode, tokenHash, mode === 'http' ? sql(HTTP_UPLOAD_MIN * 60e3) : null, jobId, str(a.tentativa_id, 'tentativa_id', 60), JSON.stringify(originOf(ctx, a.cliente)), key, sql(XFER_IDLE_MIN() * 60e3));
    event(user.id, 'iniciada', { source: mode, ref: id, detail: `${total} B` });
    const t = d.prepare('SELECT * FROM image_transfers WHERE id = ?').get(id);
    return transferOut(t, upload ? { upload } : { instrucao: `Envie ${t.total_chunks} fragmento(s) (indice 0 a ${t.total_chunks - 1}) com enviar_fragmento_imagem, em qualquer ordem; depois finalizar_transferencia_imagem.` });
  }, { immediate: true });
}

function putChunk(ctx, a = {}) {
  const user = needUser(ctx);
  rate(user, 'fragmento');
  const t = getTransfer(user, a.transferencia_id);
  assertOpen(t);
  if (t.mode !== 'fragmentos') throw bad(409, 'modo_incorreto', 'Esta transferência é por upload HTTP; envie o arquivo pela URL de upload');
  const idx = Number(a.indice);
  if (!Number.isInteger(idx) || idx < 0 || idx >= t.total_chunks) throw bad(400, 'indice_invalido', `indice deve ser um inteiro de 0 a ${t.total_chunks - 1}`);
  const fh = str(a.sha256_fragmento, 'sha256_fragmento', 64, true).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(fh)) throw bad(400, 'sha256_invalido', 'sha256_fragmento deve ter 64 caracteres hexadecimais');
  const raw = typeof a.dados === 'string' ? a.dados.replace(/\s+/g, '') : null;
  if (raw === null || !raw || raw.length > Math.ceil(CHUNK_MAX / 3) * 4 + 4 || raw.length % 4 === 1 || !(B64.test(raw) || B64URL.test(raw))) throw bad(400, 'base64_invalido', 'dados deve ser Base64 válido de no máximo 128 KiB decodificados');
  const buf = Buffer.from(raw, B64.test(raw) ? 'base64' : 'base64url');
  const expected = idx === t.total_chunks - 1 ? t.total_size - t.chunk_size * (t.total_chunks - 1) : t.chunk_size;
  if (buf.length !== expected) throw bad(422, 'fragmento_tamanho', `O fragmento ${idx} deveria ter ${expected} bytes e tem ${buf.length}`);
  const got = sha(buf);
  if (got !== fh) { event(user.id, 'falha', { source: 'fragmentos', code: 'hash_fragmento', ref: t.id, detail: `fragmento ${idx}` }); throw bad(422, 'hash_fragmento_invalido', `O SHA-256 do fragmento ${idx} não confere (dados corrompidos no caminho); envie de novo`); }
  const d = db.get();
  const prev = d.prepare('SELECT sha256 FROM image_transfer_chunks WHERE transfer_id = ? AND idx = ?').get(t.id, idx);
  if (prev) {
    if (prev.sha256 !== got) throw bad(409, 'fragmento_divergente', `O fragmento ${idx} já foi recebido com conteúdo diferente`);
    touch(t);
    return { status: 'ok', transferencia_id: t.id, indice: idx, duplicado: true, ...counts(t) };
  }
  const f = path.join(xferDir(t.id), `${idx}.part`);
  fs.writeFileSync(`${f}.tmp`, buf, { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
  db.tx(() => {
    d.prepare('INSERT OR IGNORE INTO image_transfer_chunks (transfer_id, idx, sha256, size) VALUES (?, ?, ?, ?)').run(t.id, idx, got, buf.length);
    touch(t);
  }, { immediate: true });
  return { status: 'ok', transferencia_id: t.id, indice: idx, duplicado: false, ...counts(t) };
}
function counts(t) {
  const n = db.get().prepare('SELECT COUNT(*) n FROM image_transfer_chunks WHERE transfer_id = ?').get(t.id).n;
  return { fragmentos_recebidos: n, total_fragmentos: t.total_chunks, completa: n === t.total_chunks };
}

/** Upload HTTP (modo http): corpo cru, assinatura de uso único. Não exige outra autenticação além da assinatura curta. */
/** Confere a assinatura ANTES de ler o corpo (ninguém sem assinatura válida consegue mandar bytes). */
function checkUpload(id, token, declaredLength = 0) {
  const d = db.get();
  xferDir(String(id));
  const t = d.prepare('SELECT * FROM image_transfers WHERE id = ?').get(String(id));
  const ok = t && t.mode === 'http' && t.upload_token_hash && typeof token === 'string' && token.length >= 20
    && crypto.timingSafeEqual(Buffer.from(sha(token), 'hex'), Buffer.from(t.upload_token_hash, 'hex'));
  if (!ok) throw bad(403, 'assinatura_invalida', 'Assinatura de upload inválida ou já usada');
  if (t.upload_expires_at < sql()) throw bad(410, 'assinatura_expirada', 'A URL de upload expirou; inicie outra transferência');
  if (t.state !== 'aberta') throw bad(409, `transferencia_${t.state}`, `A transferência está "${t.state}"`);
  if (declaredLength && declaredLength !== t.total_size) throw bad(422, 'tamanho_divergente', `O corpo deve ter exatamente ${t.total_size} bytes`);
  return t;
}
function putContent(id, token, body) {
  const d = db.get();
  const t = checkUpload(id, token);
  if (!Buffer.isBuffer(body) || body.length !== t.total_size) throw bad(422, 'tamanho_divergente', `O corpo deve ter exatamente ${t.total_size} bytes (recebido ${body?.length || 0})`);
  if (sha(body) !== t.sha256) { event(t.user_id, 'falha', { source: 'http', code: 'hash_invalido', ref: t.id }); throw bad(422, 'hash_invalido', 'O SHA-256 do conteúdo não confere'); }
  const f = path.join(xferDir(t.id), 'conteudo.bin');
  fs.writeFileSync(`${f}.tmp`, body, { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
  d.prepare('UPDATE image_transfers SET upload_token_hash = NULL, updated_at = ? WHERE id = ?').run(sql(), t.id); // uso único
  return { status: 'ok', transferencia_id: t.id, bytes: body.length, proximo_passo: 'Chame finalizar_transferencia_imagem.' };
}

async function finish(ctx, a = {}) {
  const user = needUser(ctx);
  const t = getTransfer(user, a.transferencia_id);
  if (t.state === 'finalizada' && t.file_id) {
    const row = db.get().prepare('SELECT * FROM image_files WHERE id = ?').get(t.file_id);
    if (row && row.state !== 'expirado') return fileOut(row, { transferencia_id: t.id, idempotente: true });
  }
  assertOpen(t);
  const dir = xferDir(t.id);
  let buffer;
  if (t.mode === 'http') {
    const f = path.join(dir, 'conteudo.bin');
    if (!fs.existsSync(f)) throw bad(409, 'conteudo_pendente', 'O arquivo ainda não foi enviado pela URL de upload');
    buffer = fs.readFileSync(f);
  } else {
    const got = received(t);
    if (got.length !== t.total_chunks) {
      const have = new Set(got.map((c) => c.idx));
      const missing = [];
      for (let i = 0; i < t.total_chunks && missing.length < 50; i++) if (!have.has(i)) missing.push(i);
      throw bad(409, 'fragmentos_pendentes', `Faltam ${t.total_chunks - got.length} fragmento(s): ${missing.join(', ')}${t.total_chunks - got.length > missing.length ? '…' : ''}`, { fragmentos_pendentes: missing });
    }
    const parts = [];
    for (let i = 0; i < t.total_chunks; i++) {
      const p = path.join(dir, `${i}.part`);
      if (!fs.existsSync(p)) { db.get().prepare('DELETE FROM image_transfer_chunks WHERE transfer_id = ? AND idx = ?').run(t.id, i); throw bad(409, 'fragmentos_pendentes', `O fragmento ${i} se perdeu no servidor; envie de novo`, { fragmentos_pendentes: [i] }); }
      parts.push(fs.readFileSync(p));
    }
    buffer = Buffer.concat(parts);
  }
  let file;
  try {
    file = await validateImage(buffer, { declaredMime: t.mime, expectSha: t.sha256 });
  } catch (e) {
    db.get().prepare("UPDATE image_transfers SET state = 'falhou', error_code = ?, updated_at = ? WHERE id = ?").run(e.code || 'erro', sql(), t.id);
    fs.rmSync(dir, { recursive: true, force: true });
    event(user.id, 'falha', { source: t.mode, code: e.code, ref: t.id, detail: e.message });
    throw e;
  }
  const { row } = store(user, file, { source: t.mode === 'http' ? 'http' : 'fragmentos', name: t.file_name, origin: JSON.parse(t.origin || '{}') });
  db.get().prepare("UPDATE image_transfers SET state = 'finalizada', file_id = ?, updated_at = ? WHERE id = ? AND state = 'aberta'").run(row.id, sql(), t.id);
  fs.rmSync(dir, { recursive: true, force: true });
  event(user.id, 'finalizada', { source: t.mode, ref: row.id, detail: `${t.id} ${row.width}x${row.height}` });
  return fileOut(row, { transferencia_id: t.id });
}

function cancel(ctx, a = {}) {
  const user = needUser(ctx);
  const t = getTransfer(user, a.transferencia_id);
  if (t.state === 'cancelada') return transferOut(t, { idempotente: true });
  if (t.state !== 'aberta') throw bad(409, `transferencia_${t.state}`, `A transferência está "${t.state}" e não pode ser cancelada`);
  expireTransfer(t, 'cancelada');
  event(user.id, 'cancelada', { source: t.mode, ref: t.id });
  return transferOut(db.get().prepare('SELECT * FROM image_transfers WHERE id = ?').get(t.id), { recursos_liberados: true });
}
function status(ctx, a = {}) {
  const user = needUser(ctx);
  const t = getTransfer(user, a.transferencia_id);
  if (t.state === 'aberta' && t.expires_at < sql()) { expireTransfer(t, 'expirada'); return transferOut(db.get().prepare('SELECT * FROM image_transfers WHERE id = ?').get(t.id)); }
  return transferOut(t);
}
function expireTransfer(t, state) {
  db.tx(() => {
    db.get().prepare('UPDATE image_transfers SET state = ?, upload_token_hash = NULL, updated_at = ? WHERE id = ?').run(state, sql(), t.id);
    db.get().prepare('DELETE FROM image_transfer_chunks WHERE transfer_id = ?').run(t.id);
  });
  try { fs.rmSync(xferDir(t.id), { recursive: true, force: true }); } catch { /* já removido */ }
}

// ---------------------------------------------------------------- uso pelo controlador fotográfico
/**
 * Resolve a imagem de uma conclusão fotográfica (concluir_fotografia / concluir_fotografia_universal):
 * arquivo (OpenAI) | fonte {…} | arquivo_id "img_…". Devolve o arquivo validado + de onde veio. Não consome nada.
 */
async function resolveForPhoto(ctx, a) {
  const user = needUser(ctx);
  let fonte = null;
  if (a.arquivo) fonte = { tipo: 'openai', arquivo: a.arquivo };
  else if (a.fonte) fonte = a.fonte;
  else if (a.arquivo_id) fonte = { tipo: 'arquivo_id', arquivo_id: a.arquivo_id };
  if (!fonte) return null;
  if (fonte.tipo !== 'arquivo_id') rate(user, 'receber');
  let got;
  try { got = await bytesFrom(user, fonte); } catch (e) { event(user.id, 'falha', { source: fonte.tipo, code: e.code, detail: `fotografia: ${e.message}` }); throw e; }
  return {
    file: got.file,
    source: got.source,
    ref: got.existing?.id || null,
    externalId: got.fileId || got.existing?.id || `sha256:${got.file.sha256.slice(0, 16)}`,
    origin: originOf(ctx, a.cliente),
  };
}
function markUsed(ref, attemptId) {
  if (!ref) return;
  db.get().prepare("UPDATE image_files SET state = 'usado', used_by = ?, updated_at = ? WHERE id = ? AND state = 'disponivel'").run(attemptId, sql(), ref);
}

// ---------------------------------------------------------------- limpeza, recuperação, diagnóstico
let lastSweep = 0;
function sweep({ force = false } = {}) {
  if (!force && Date.now() - lastSweep < 60e3) return null;
  lastSweep = Date.now();
  const d = db.get();
  const out = { arquivos_expirados: 0, transferencias_expiradas: 0, orfaos_removidos: 0 };
  try {
    for (const r of d.prepare("SELECT * FROM image_files WHERE state != 'expirado' AND expires_at < ?").all(sql())) {
      try { fs.rmSync(inboxPath(r), { force: true }); } catch { /* nada */ }
      d.prepare("UPDATE image_files SET state = 'expirado', updated_at = ? WHERE id = ?").run(sql(), r.id);
      out.arquivos_expirados++;
    }
    for (const t of d.prepare("SELECT * FROM image_transfers WHERE state = 'aberta' AND expires_at < ?").all(sql())) {
      expireTransfer(t, 'expirada');
      event(t.user_id, 'expirada', { source: t.mode, ref: t.id });
      out.transferencias_expiradas++;
    }
    const { inbox, xfer } = dirs();
    // Restos de uma queda (arquivos .part/.tmp, pastas sem registro aberto)
    for (const f of fs.readdirSync(inbox)) if (f.endsWith('.part')) { fs.rmSync(path.join(inbox, f), { force: true }); out.orfaos_removidos++; }
    const open = new Set(d.prepare("SELECT id FROM image_transfers WHERE state = 'aberta'").all().map((r) => r.id));
    for (const f of fs.readdirSync(xfer)) {
      if (!open.has(f)) { fs.rmSync(path.join(xfer, f), { recursive: true, force: true }); out.orfaos_removidos++; continue; }
      for (const p of fs.readdirSync(path.join(xfer, f))) if (p.endsWith('.tmp')) fs.rmSync(path.join(xfer, f, p), { force: true });
    }
    // Fragmentos registrados cujo arquivo sumiu (queda entre gravar e registrar) voltam a ficar pendentes
    for (const c of d.prepare("SELECT c.transfer_id, c.idx FROM image_transfer_chunks c JOIN image_transfers t ON t.id = c.transfer_id WHERE t.state = 'aberta'").all()) {
      if (!fs.existsSync(path.join(xfer, c.transfer_id, `${c.idx}.part`))) d.prepare('DELETE FROM image_transfer_chunks WHERE transfer_id = ? AND idx = ?').run(c.transfer_id, c.idx);
    }
  } catch (e) {
    console.error(JSON.stringify({ evento: 'imagens.limpeza_falhou', erro: String(e.message).slice(0, 120) }));
  }
  return out;
}
function startup() {
  const r = sweep({ force: true });
  const open = db.get().prepare("SELECT COUNT(*) n FROM image_transfers WHERE state = 'aberta'").get().n;
  if (open) console.log(`🖼️  Transferências de imagem: ${open} aberta(s) podem ser retomadas.`);
  setInterval(() => sweep({ force: true }), 10 * 60e3).unref();
  return r;
}

function capabilities(baseUrl = '') {
  return {
    status: 'ok',
    protocolo: PROTOCOL,
    modalidades: [
      { tipo: 'openai', como: 'Parâmetro "arquivo" com openai/fileParams (ChatGPT). Extensão opcional do fornecedor.', ferramentas: ['receber_imagem_universal', 'concluir_fotografia', 'concluir_fotografia_universal', 'testar_transferencia_imagem'] },
      { tipo: 'url', como: 'fonte: { tipo: "url", url: "https://…" } — aceita URLs temporárias/assinadas; o servidor baixa na hora.', exemplo: { fonte: { tipo: 'url', url: 'https://exemplo.com/foto.png' }, idempotency_key: 'minha-chave-0001' } },
      { tipo: 'base64', como: 'fonte: { tipo: "base64", mime_type: "image/png", dados: "…" } — Base64 puro ou Data URI.', exemplo: { fonte: { tipo: 'base64', mime_type: 'image/png', dados: 'iVBORw0KGgo…' }, idempotency_key: 'minha-chave-0002' } },
      { tipo: 'fragmentos', como: 'iniciar_transferencia_imagem → enviar_fragmento_imagem (indice, dados Base64, sha256_fragmento; qualquer ordem; repetir é seguro) → consultar_transferencia_imagem → finalizar_transferencia_imagem. Só chamadas MCP comuns.' },
      { tipo: 'arquivo_id', como: 'fonte: { tipo: "arquivo_id", arquivo_id: "img_…" } ou arquivo_id — arquivo já recebido pelo mesmo usuário.' },
      { tipo: 'http', como: 'iniciar_transferencia_imagem com modo "http" → PUT do arquivo inteiro na URL assinada (15 min, uso único) → finalizar_transferencia_imagem. Opcional.' },
    ],
    formatos_aceitos: MIMES,
    tamanho_maximo_bytes: maxBytes(),
    tamanho_maximo_fragmento_bytes: CHUNK_MAX,
    tamanho_maximo_fragmento_base64: Math.ceil(CHUNK_MAX / 3) * 4,
    pixels_maximos: MAX_PIXELS,
    padrao_publicacao: 'horizontal 3:2, preferencialmente 1536 × 1024 (convertida para WebP com marca-d\'água; sem deformar)',
    retencao_arquivo_recebido_horas: RETAIN_H(),
    expiracao_transferencia_inativa_minutos: XFER_IDLE_MIN(),
    duracao_maxima_transferencia_horas: XFER_MAX_H,
    espaco_temporario_por_usuario_mb: QUOTA_MB(),
    transferencias_abertas_por_usuario: MAX_OPEN(),
    limites_requisicoes: Object.fromEntries(Object.entries(RATE).map(([k, [n, w]]) => [k, `${env(`IMG_RATE_${k.toUpperCase()}`, n)} por ${w / 1000} s`])),
    autenticacao: 'Authorization: Bearer <chave de API do Chef ou token OAuth>. Receber/transferir: qualquer conta (arquivos isolados por usuário). Concluir fotografia: administrador. Upload HTTP: a URL assinada criada pela própria sessão.',
    publicacao: 'Receber nunca publica nem consome autorização de geração. Para publicar, use concluir_fotografia_universal com um trabalho autorizado (mesmas regras do controlador fotográfico).',
    endpoint_mcp: `${baseUrl}/mcp`,
    documentacao: `${baseUrl}/api/docs#mcp`,
  };
}

function diagnose(ctx) {
  const user = needUser(ctx);
  sweep();
  const d = db.get();
  const scope = isAdmin(user) ? '' : ' AND user_id = ?';
  const args = isAdmin(user) ? [] : [user.id];
  let storage;
  try {
    const { inbox, xfer } = dirs();
    const probe = path.join(inbox, `.probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
    const st = fs.statfsSync(config.dataDir);
    const size = (dir) => fs.readdirSync(dir, { recursive: true }).reduce((s, f) => { try { const x = fs.statSync(path.join(dir, String(f))); return s + (x.isFile() ? x.size : 0); } catch { return s; } }, 0);
    storage = { gravavel: true, livre_mb: Math.round((st.bavail * st.bsize) / 1048576), temporarios_mb: Math.round(((size(inbox) + size(xfer)) / 1048576) * 10) / 10, cota_por_usuario_mb: QUOTA_MB(), seu_uso_mb: Math.round((quotaUsed(user.id) / 1048576) * 10) / 10 };
  } catch (e) { storage = { gravavel: false, erro: String(e.code || e.message).slice(0, 60) }; }
  let sharpOk = true;
  try { require('sharp'); } catch { sharpOk = false; }
  const xfers = d.prepare(`SELECT state, COUNT(*) n FROM image_transfers WHERE 1=1${scope} GROUP BY state`).all(...args);
  const interrupted = d.prepare(`SELECT * FROM image_transfers WHERE state = 'aberta'${scope} ORDER BY updated_at DESC LIMIT 20`).all(...args).map((t) => {
    const o = transferOut(t);
    return { transferencia_id: t.id, modo: t.mode, progresso: o.progresso, fragmentos_pendentes: o.fragmentos_pendentes.slice(0, 20), expira_em: o.expira_em, atualizada_em: iso(t.updated_at) };
  });
  const bySource = d.prepare(`SELECT source modalidade, COUNT(*) arquivos, SUM(state = 'usado') usados, SUM(size) bytes FROM image_files WHERE 1=1${scope} GROUP BY source`).all(...args);
  const byOrigin = d.prepare(`SELECT json_extract(origin, '$.autenticacao') autenticacao, COALESCE(json_extract(origin, '$.cliente_oauth'), json_extract(origin, '$.chave_api'), '') cliente, COUNT(*) arquivos FROM image_files WHERE 1=1${scope} GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`).all(...args);
  const failures = d.prepare(`SELECT created_at quando, source modalidade, code codigo, detail detalhe, ref FROM image_transfer_events WHERE event = 'falha'${scope} ORDER BY id DESC LIMIT 15`).all(...args).map((x) => ({ ...x, quando: iso(x.quando) }));
  const failCodes = d.prepare(`SELECT code codigo, COUNT(*) n FROM image_transfer_events WHERE event = 'falha' AND created_at > datetime('now', '-7 days')${scope} GROUP BY code ORDER BY n DESC`).all(...args);
  return {
    status: 'ok',
    protocolo: PROTOCOL,
    escopo: isAdmin(user) ? 'todos os usuários' : 'somente as suas transferências',
    modalidades_operacionais: { openai: sharpOk, url: sharpOk, base64: sharpOk, fragmentos: sharpOk && storage.gravavel, arquivo_id: storage.gravavel, http: sharpOk && storage.gravavel },
    processamento_imagens: sharpOk ? 'disponível' : 'indisponível',
    armazenamento: storage,
    transferencias_por_estado: Object.fromEntries(xfers.map((x) => [x.state, x.n])),
    transferencias_interrompidas: interrupted,
    arquivos_por_modalidade: bySource,
    arquivos_por_origem: byOrigin,
    falhas_recentes: failures,
    falhas_7_dias_por_codigo: failCodes,
    limites: { tamanho_maximo_mb: Math.round(maxBytes() / 1048576), fragmento_kib: CHUNK_MAX / 1024, retencao_horas: RETAIN_H() },
    proxima_acao: interrupted.length ? `Retome ${interrupted[0].transferencia_id}: consultar_transferencia_imagem → envie os fragmentos pendentes → finalizar_transferencia_imagem (ou cancele).` : 'Nada pendente.',
    observacao: 'Credenciais, Base64 e URLs assinadas nunca são registrados.',
  };
}

module.exports = {
  PROTOCOL, MIMES, CHUNK_MAX, validateImage, decodeBase64, bytesFrom, receive, testReceive, start, putChunk, checkUpload, putContent, finish, cancel, status,
  resolveForPhoto, markUsed, sweep, startup, capabilities, diagnose, getOwned, maxBytes,
  store, inboxPath, originOf, fetchUrl, // motor universal (modo integrado: imagem vinda do fornecedor)
};
