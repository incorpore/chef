'use strict';
/**
 * Registro persistente das chamadas MCP (tabela mcp_call_log), com ID de correlação.
 * Guarda só o que ajuda no diagnóstico: ferramenta, resultado, código/mensagem de erro, duração e ids (trabalho, tentativa,
 * código da receita). NUNCA guarda tokens, chaves, credenciais nem URLs de download (assinadas) — só o host e o tipo.
 * Erros também saem no stdout em JSON de uma linha (docker logs), sem credenciais.
 */
const crypto = require('node:crypto');
const db = require('./db');

const KEEP_DAYS = 30;
const SECRET = /token|senha|password|secret|credencial|authorization|api_?key/i;
const ID_KEYS = ['trabalho_id', 'tentativa_id', 'codigo_receita', 'codigo', 'resultado', 'origem', 'acao', 'id', 'slug'];
let lastPrune = 0;

const redact = (s) => String(s || '').replace(/https?:\/\/[^\s"']+/g, (u) => { try { return `${new URL(u).host}/…`; } catch { return '[url]'; } }).replace(/\b(?!file[_-])[A-Za-z0-9_-]{32,}\b/g, '[…]');

/** Resumo seguro dos argumentos. */
function summarize(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (SECRET.test(k)) { out[k] = v ? '[oculto]' : ''; continue; }
    if (ID_KEYS.includes(k) && (typeof v === 'string' || typeof v === 'number')) { out[k] = String(v).slice(0, 60); continue; }
    if (k === 'arquivo_id') { out[k] = typeof v === 'string' ? v.slice(0, 60) : `<${Array.isArray(v) ? 'lista' : typeof v}>`; continue; }
    if (v && typeof v === 'object' && !Array.isArray(v) && ('download_url' in v || 'file_id' in v)) {
      let host = ''; try { host = new URL(v.download_url).host; } catch { /* sem URL */ }
      out[k] = { file_id: typeof v.file_id === 'string' ? v.file_id.slice(0, 60) : `<${typeof v.file_id}>`, host, mime: v.mime_type || '' };
      continue;
    }
    out[k] = Array.isArray(v) ? `<lista ${v.length}>` : `<${typeof v}>`;
  }
  return JSON.stringify(out).slice(0, 600);
}

function start(tool, user, args) {
  const id = `mcp_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
  const t0 = Date.now();
  return {
    id,
    end({ status = 'ok', http = null, code = '', message = '', result = null, error = null } = {}) {
      const ms = Date.now() - t0;
      const jobId = String(result?.trabalho_id || args?.trabalho_id || '').slice(0, 60);
      const attemptId = String(result?.tentativa_id || args?.tentativa_id || '').slice(0, 60);
      try {
        const d = db.get();
        d.prepare('INSERT INTO mcp_call_log (correlation_id, tool, user_id, status, http_status, error_code, error_message, duration_ms, args_summary, job_id, attempt_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, String(tool).slice(0, 80), user?.id ?? null, status, http ?? (status === 'ok' ? 200 : null), String(code || '').slice(0, 60), redact(message).slice(0, 400), ms, summarize(args), typeof jobId === 'string' ? jobId : '', typeof attemptId === 'string' ? attemptId : '');
        if (Date.now() - lastPrune > 3600e3) { lastPrune = Date.now(); d.prepare(`DELETE FROM mcp_call_log WHERE created_at < datetime('now', '-${KEEP_DAYS} days')`).run(); }
      } catch (e) {
        console.error(JSON.stringify({ evento: 'mcp.log_falhou', correlacao_id: id, erro: redact(e.message) }));
      }
      if (status !== 'ok') {
        const line = { evento: 'mcp.chamada', correlacao_id: id, ferramenta: tool, resultado: status, http, codigo: code || null, mensagem: redact(message).slice(0, 300), ms, args: summarize(args) };
        if (error) line.pilha = redact(error.stack || '').split('\n').slice(0, 6).join(' | ');
        (error || !http || http >= 500 ? console.error : console.warn)(JSON.stringify(line));
      }
    },
  };
}

/** Últimas chamadas (para diagnóstico/painel). */
const recent = ({ tool = null, limit = 30 } = {}) => db.get().prepare(`SELECT * FROM mcp_call_log ${tool ? 'WHERE tool = ?' : ''} ORDER BY id DESC LIMIT ?`).all(...(tool ? [tool, limit] : [limit]));

module.exports = { start, recent, summarize, redact };
