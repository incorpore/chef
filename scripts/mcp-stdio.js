#!/usr/bin/env node
'use strict';
/**
 * Chef — ponte MCP stdio → HTTP (para clientes MCP locais, como o Claude Desktop).
 * Lê mensagens JSON-RPC do stdin (uma por linha), envia para https://SEU-SITE/mcp com a sua chave de API
 * e devolve as respostas no stdout. Não precisa instalar nada além do Node 18+.
 *
 * Uso:
 *   CHEF_URL=https://receitas.seusite.com.br CHEF_API_KEY=chef_xxx node chef-mcp-stdio.js
 * ou:
 *   node chef-mcp-stdio.js https://receitas.seusite.com.br chef_xxx
 *
 * Baixe a versão do seu site em https://SEU-SITE/mcp-stdio.js
 */
const readline = require('node:readline');

const base = String(process.argv[2] || process.env.CHEF_URL || '').replace(/\/+$/, '');
const key = String(process.argv[3] || process.env.CHEF_API_KEY || '');
const log = (...a) => process.stderr.write(`[chef-mcp] ${a.join(' ')}\n`);

if (!/^https?:\/\//.test(base)) {
  log('Informe o endereço do site em CHEF_URL (ex.: https://receitas.seusite.com.br)');
  process.exit(1);
}
if (!key) log('Sem CHEF_API_KEY: só as ferramentas públicas de leitura vão funcionar.');

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

async function forward(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } }); }
  try {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(120000),
    });
    if (res.status === 202) return; // notificação aceita
    const text = await res.text();
    let out;
    try { out = JSON.parse(text); } catch { out = null; }
    if (out) return Array.isArray(out) ? out.forEach(send) : send(out);
    if (msg && msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `Resposta inesperada do site (HTTP ${res.status})` } });
  } catch (e) {
    log('falha ao falar com o site:', e.message);
    if (msg && msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `Não foi possível acessar ${base}: ${e.message}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
const pending = new Set();
rl.on('line', (line) => {
  if (!line.trim()) return;
  const p = forward(line).finally(() => pending.delete(p));
  pending.add(p);
});
rl.on('close', async () => { await Promise.allSettled([...pending]); process.exit(0); });
