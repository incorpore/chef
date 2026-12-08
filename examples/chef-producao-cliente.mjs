#!/usr/bin/env node
/**
 * Cliente MCP de referência — Produção Fotográfica 2.0 do Chef (Node.js 18+, sem dependências).
 * Fala só JSON-RPC 2.0 + JSON Schema no endpoint MCP (Streamable HTTP). Não usa openai/fileParams
 * nem nenhuma extensão de fornecedor: serve de modelo para qualquer agente (Claude, Gemini, n8n, scripts…).
 *
 * O servidor NÃO gera imagens sozinho nesse modo: você (ou seu gerador) gera UMA imagem a partir do
 * prompt devolvido e entrega o arquivo. Depois da entrega o worker do servidor conclui sozinho
 * (avaliação vinculada ao hash, marca d'água, WebP e publicação), mesmo que este cliente se desconecte.
 *
 * Uso (CHEF_KEY = chave de API do Chef, Painel → API; nunca é impressa):
 *   node chef-producao-cliente.mjs capacidades
 *   node chef-producao-cliente.mjs tarefa [--sem-autorizar] [--saida tarefa.json]   # reserva + autoriza; mostra o prompt
 *   node chef-producao-cliente.mjs entregar tarefa.json foto.png [--avaliacao avaliacao.json] [--modo fragmentos|base64|url] [--nao-aguardar]
 *   node chef-producao-cliente.mjs consultar tarefa.json
 *   node chef-producao-cliente.mjs pendencias | diagnostico | reconciliar
 *
 * avaliacao.json (opcional; sem ela a imagem fica "aguardando avaliação" e outro avaliador pode avaliar):
 *   { "notas": { "fidelidade": 30, "realismo": 24, "texturas": 15, "aparencia_apetitosa": 10, "iluminacao": 9, "composicao": 5, "ausencia_artefatos": 5 },
 *     "nota_total": 98, "fidelidade_confirmada": true, "rejeicoes_obrigatorias": {}, "justificativa": "o que você realmente viu na imagem…" }
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, extname } from 'node:path';

const BASE = (process.env.CHEF_URL || 'http://localhost:3000').replace(/\/$/, '');
const KEY = process.env.CHEF_KEY || '';
const [cmd, ...rest] = process.argv.slice(2);
const opt = (n, d = null) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : d; };
const flag = (n) => rest.includes(n);
const pos = rest.filter((a, i) => !a.startsWith('--') && !(rest[i - 1] || '').startsWith('--'));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLIENTE = { cliente: 'chef-referencia-node', versao: '2.0' };

let rpcId = 0;
let session = null;
/** JSON-RPC com nova tentativa para falhas transitórias (rede, 429, 5xx). As ferramentas são idempotentes. */
async function rpc(method, params) {
  for (let tent = 1; ; tent++) {
    try {
      const res = await fetch(`${BASE}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${KEY}`, 'mcp-protocol-version': '2025-06-18', ...(session ? { 'mcp-session-id': session } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      });
      if (res.status === 429 || res.status >= 500) throw Object.assign(new Error(`HTTP ${res.status}`), { transient: true });
      session = res.headers.get('mcp-session-id') || session;
      const body = await res.json();
      if (body.error) throw new Error(`MCP ${method}: ${body.error.message}`);
      return body.result;
    } catch (e) {
      const transient = e.transient || e.name === 'TypeError'; // TypeError = "fetch failed"
      if (!transient || tent >= 4) throw e;
      await sleep(1000 * 2 ** (tent - 1));
    }
  }
}
async function tool(name, a = {}) {
  const r = await rpc('tools/call', { name, arguments: a });
  const data = r.structuredContent ?? (() => { try { return JSON.parse(r.content?.[0]?.text || '{}'); } catch { return { erro: r.content?.[0]?.text }; } })();
  if (r.isError || data.status === 'negado' || data.status === 'erro') throw Object.assign(new Error(`${name}: ${data.erro || data.error || r.content?.[0]?.text} [${data.codigo_erro || '?'}]`), { data });
  return data;
}
const show = (x) => console.log(JSON.stringify(x, null, 2));
const cred = (t) => ({ trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, credencial: t.credencial });

/** Modalidade D: fragmentos de 128 KiB (qualquer ordem, retomável pela mesma idempotency_key). */
async function fragmentos(buf, mime, nome, t) {
  const CH = 128 * 1024;
  const s = await tool('iniciar_transferencia_imagem', { nome_arquivo: nome, mime_type: mime, tamanho_total: buf.length, sha256: sha(buf), tamanho_fragmento: CH, trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, idempotency_key: `ref-${sha(buf).slice(0, 24)}`, cliente: CLIENTE });
  const pend = s.idempotente ? (await tool('consultar_transferencia_imagem', { transferencia_id: s.transferencia_id })).fragmentos_pendentes : [...Array(s.total_fragmentos).keys()];
  for (const i of pend) {
    const part = buf.subarray(i * CH, Math.min(buf.length, (i + 1) * CH));
    await tool('enviar_fragmento_imagem', { transferencia_id: s.transferencia_id, indice: i, dados: part.toString('base64'), sha256_fragmento: sha(part) });
    process.stderr.write(`\r  fragmento ${i + 1}/${s.total_fragmentos}`);
  }
  process.stderr.write('\n');
  const f = await tool('finalizar_transferencia_imagem', { transferencia_id: s.transferencia_id });
  if (f.sha256 !== sha(buf)) throw new Error('SHA-256 devolvido pelo servidor não confere com o arquivo local');
  return { arquivo_id: f.arquivo_id };
}

async function main() {
  if (!KEY && cmd !== 'capacidades') throw new Error('Defina CHEF_KEY (chave de API do Chef)');
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: CLIENTE.cliente, version: CLIENTE.versao } });
  console.error(`✓ ${init.serverInfo.name} ${init.serverInfo.version} (MCP ${init.protocolVersion})`);
  switch (cmd) {
    case 'capacidades': return show(await tool('descobrir_capacidades_fotograficas'));
    case 'pendencias': return show(await tool('listar_trabalhos_pendentes'));
    case 'diagnostico': return show(await tool('diagnosticar_producao_universal'));
    case 'reconciliar': return show(await tool('reconciliar_trabalhos_fotograficos'));
    case 'tarefa': {
      const t = await tool('obter_proxima_tarefa_fotografica', { idempotency_key: `ref-${randomUUID()}` });
      if (!t.trabalho_id) return show(t); // nada a fazer / limite: o servidor explica
      if (!flag('--sem-autorizar')) Object.assign(t, { autorizacao: await tool('autorizar_geracao_fotografica', cred(t)) });
      const out = opt('--saida', 'tarefa.json');
      writeFileSync(out, JSON.stringify(t, null, 2), { mode: 0o600 }); // contém a credencial: só para você
      console.error(`✓ tarefa salva em ${out} (#${t.codigo_receita} ${t.titulo || ''})`);
      console.log(`\nPROMPT (gere UMA imagem horizontal 3:2, 1536×1024):\n\n${t.prompt_geracao}\n\nEVITAR: ${t.prompt_negativo}\n`);
      return;
    }
    case 'entregar': {
      const [tf, src] = pos;
      if (!tf || !src) throw new Error('uso: entregar tarefa.json foto.png');
      const t = JSON.parse(readFileSync(tf, 'utf8'));
      const modo = opt('--modo', 'fragmentos');
      const avaliacao = opt('--avaliacao') ? JSON.parse(readFileSync(opt('--avaliacao'), 'utf8')) : undefined;
      let arq;
      if (modo === 'url') arq = { fonte: { tipo: 'url', url: src } };
      else {
        const buf = readFileSync(src);
        const mime = MIME[extname(src).toLowerCase()] || 'image/png';
        arq = modo === 'base64' ? { fonte: { tipo: 'base64', mime_type: mime, dados: buf.toString('base64') } } : await fragmentos(buf, mime, basename(src), t);
      }
      const r = await tool('entregar_fotografia', { ...cred(t), ...arq, ...(avaliacao ? { avaliacao } : {}), cliente: CLIENTE });
      console.error(`✓ entregue: ${r.estado_universal || r.estado} ${r.operacao_id ? `(operação ${r.operacao_id})` : ''}`);
      if (flag('--nao-aguardar')) return show(r);
      return acompanhar(t);
    }
    case 'consultar': return acompanhar(JSON.parse(readFileSync(pos[0], 'utf8')), true);
    default: throw new Error('comandos: capacidades | tarefa | entregar | consultar | pendencias | diagnostico | reconciliar');
  }
}

/** Consulta respeitando o intervalo pedido pelo servidor (consultar_novamente_em_s); para em estado final ou sem progresso. */
async function acompanhar(t, once = false) {
  for (;;) {
    const c = await tool('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id });
    console.error(`  estado: ${c.estado_universal} — ${c.proxima_acao || ''}`);
    if (once || !c.consultar_novamente_em_s || c.aviso_sem_progresso || ['awaiting_review', 'manual_review'].includes(c.estado_universal)) return show(c);
    await sleep(c.consultar_novamente_em_s * 1000);
  }
}

main().catch((e) => { console.error(`✗ ${e.message}`); process.exit(1); });
