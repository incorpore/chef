#!/usr/bin/env node
/**
 * Cliente MCP genérico (Node.js 18+, sem dependências) para enviar imagens ao Chef.
 * Fala JSON-RPC 2.0 direto no endpoint MCP (Streamable HTTP), sem SDK de fornecedor.
 *
 * Uso:
 *   CHEF_URL=https://chef.exemplo.com CHEF_KEY=chef_xxx node mcp-imagem-cliente.mjs foto.png            # fragmentos (padrão)
 *   CHEF_URL=… CHEF_KEY=… node mcp-imagem-cliente.mjs foto.png --modo base64                             # uma chamada (até ~1 MB recomendado)
 *   CHEF_URL=… CHEF_KEY=… node mcp-imagem-cliente.mjs https://site/foto.png --modo url                    # o servidor baixa
 *   CHEF_URL=… CHEF_KEY=… node mcp-imagem-cliente.mjs foto.png --modo http                                # PUT na URL assinada
 *   … --testar   (só valida, não guarda nada)
 *   … --concluir trabalho.json   (depois de receber, conclui a fotografia; trabalho.json = resposta de
 *                                 solicitar_proxima_fotografia ou obter_trabalho_fotografico_pendente + "avaliacao")
 * A chave (CHEF_KEY) é a chave de API do Chef (Painel → API). Ela nunca é impressa.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';

const BASE = (process.env.CHEF_URL || 'http://localhost:3000').replace(/\/$/, '');
const KEY = process.env.CHEF_KEY || '';
const args = process.argv.slice(2);
const opt = (n, d = null) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(n);
const src = args.find((a, i) => !a.startsWith('--') && !['--modo', '--concluir'].includes(args[i - 1]));
const modo = opt('--modo', 'fragmentos');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${KEY}`, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`MCP ${method}: ${body.error.message}`);
  return body.result;
}
/** Chama uma ferramenta e devolve o resultado estruturado; erros do servidor viram exceção com o código. */
async function tool(name, a) {
  const r = await rpc('tools/call', { name, arguments: a });
  const data = r.structuredContent ?? JSON.parse(r.content?.[0]?.text || '{}');
  if (r.isError || data.status === 'negado' || data.status === 'erro') throw Object.assign(new Error(`${name}: ${data.erro || r.content?.[0]?.text} [${data.codigo_erro || '?'}]`), { data });
  return data;
}

async function enviarFragmentos(buf, mime, nome) {
  const CH = 128 * 1024;
  const chave = `cli-${sha(buf).slice(0, 24)}`; // mesma imagem → mesma transferência (retomada automática)
  const t = await tool('iniciar_transferencia_imagem', { nome_arquivo: nome, mime_type: mime, tamanho_total: buf.length, sha256: sha(buf), tamanho_fragmento: CH, idempotency_key: chave, cliente: { cliente: 'exemplo-node', fornecedor: 'local' } });
  const pend = new Set(t.idempotente ? (await tool('consultar_transferencia_imagem', { transferencia_id: t.transferencia_id })).fragmentos_pendentes : [...Array(t.total_fragmentos).keys()]);
  if (t.idempotente) console.error(`↻ retomando ${t.transferencia_id}: ${pend.size} fragmento(s) pendente(s)`);
  for (const i of pend) {
    const part = buf.subarray(i * CH, Math.min(buf.length, (i + 1) * CH));
    for (let tent = 1; ; tent++) {
      try { await tool('enviar_fragmento_imagem', { transferencia_id: t.transferencia_id, indice: i, dados: part.toString('base64'), sha256_fragmento: sha(part) }); break; } catch (e) { if (tent >= 3) throw e; await new Promise((r) => setTimeout(r, 500 * tent)); }
    }
    process.stderr.write(`\r  fragmento ${i + 1}/${t.total_fragmentos}`);
  }
  process.stderr.write('\n');
  return tool('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
}

async function enviarHttp(buf, mime, nome) {
  const t = await tool('iniciar_transferencia_imagem', { nome_arquivo: nome, mime_type: mime, tamanho_total: buf.length, sha256: sha(buf), modo: 'http', idempotency_key: `cli-http-${randomUUID()}` });
  const r = await fetch(t.upload.url, { method: 'PUT', headers: t.upload.cabecalhos, body: buf });
  if (!r.ok) throw new Error(`upload HTTP: ${r.status} ${await r.text()}`);
  return tool('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
}

async function main() {
  if (!KEY) throw new Error('Defina CHEF_KEY (chave de API do Chef)');
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chef-exemplo-node', version: '1.0.0' } });
  console.error(`✓ conectado: ${init.serverInfo.name} ${init.serverInfo.version} (MCP ${init.protocolVersion})`);
  const caps = await tool('obter_capacidades_transferencia_imagens', {});
  console.error(`✓ protocolo ${caps.protocolo}; formatos ${caps.formatos_aceitos.join(', ')}; máx. ${Math.round(caps.tamanho_maximo_bytes / 1048576)} MB`);
  let fonte = null;
  let buf = null;
  let mime = null;
  if (modo === 'url') fonte = { tipo: 'url', url: src };
  else {
    buf = readFileSync(src);
    mime = MIME[extname(src).toLowerCase()] || 'image/png';
    if (modo === 'base64') fonte = { tipo: 'base64', mime_type: mime, dados: buf.toString('base64') };
  }
  let out;
  if (flag('--testar')) out = await tool('testar_transferencia_imagem', { fonte: fonte || { tipo: 'base64', mime_type: mime, dados: buf.toString('base64') } });
  else if (fonte) out = await tool('receber_imagem_universal', { fonte, idempotency_key: `cli-${randomUUID()}`, cliente: { cliente: 'exemplo-node' } });
  else if (modo === 'http') out = await enviarHttp(buf, mime, basename(src));
  else out = await enviarFragmentos(buf, mime, basename(src));
  if (buf && out.sha256 && out.sha256 !== sha(buf)) throw new Error('SHA-256 devolvido não confere!');
  console.log(JSON.stringify(out, null, 2));
  const job = opt('--concluir');
  if (job && out.arquivo_id) {
    const j = JSON.parse(readFileSync(job, 'utf8'));
    const r = await tool('concluir_fotografia_universal', {
      trabalho_id: j.trabalho_id, tentativa_id: j.tentativa_id, // sem credencial: o servidor reconhece a chave de API (dono do trabalho)
      codigo_receita: j.codigo_receita, hash_conteudo: j.hash_conteudo, idempotency_key: j.chave_idempotencia, arquivo_id: out.arquivo_id, ...j.avaliacao,
      cliente: { cliente: 'exemplo-node' },
    });
    console.log(JSON.stringify(r, null, 2));
  }
}

main().catch((e) => { console.error(`✗ ${e.message}`); process.exit(1); });
