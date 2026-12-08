#!/usr/bin/env node
/**
 * Cliente MCP genérico de REFERÊNCIA — produção fotográfica do Chef (Node.js 18+, sem dependências, sem SDK de fornecedor).
 * Envia uma imagem local INTEIRA por chamadas MCP comuns (fragmentos com SHA-256), sem openai/fileParams.
 *
 *   CHEF_URL=https://chef.exemplo.com CHEF_KEY=chef_xxx node produzir-fotografia.mjs tarefa            # reserva + autoriza; grava trabalho.json
 *   CHEF_URL=… CHEF_KEY=… node produzir-fotografia.mjs entregar foto.png avaliacao.json                 # fragmentos → entregar_fotografia
 *   CHEF_URL=… CHEF_KEY=… node produzir-fotografia.mjs consultar                                        # estado do trabalho de trabalho.json
 *   CHEF_URL=… CHEF_KEY=… node produzir-fotografia.mjs pendentes
 *
 * Entre "tarefa" e "entregar", gere UMA imagem no seu gerador usando prompt_geracao / prompt_negativo de trabalho.json.
 * avaliacao.json: { "notas": {…}, "nota_total": 97, "fidelidade_confirmada": true, "rejeicoes_obrigatorias": {}, "justificativa": "…" }
 * A chave (CHEF_KEY) nunca é impressa. Se o processo cair no meio, rode "entregar" de novo: a chave de idempotência
 * e a transferência são retomadas, e nada é duplicado.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { extname } from 'node:path';

const BASE = (process.env.CHEF_URL || 'http://localhost:3000').replace(/\/$/, '');
const KEY = process.env.CHEF_KEY || '';
const [cmd, ...rest] = process.argv.slice(2);
const STATE = 'trabalho.json';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

let rpcId = 0;
async function tool(name, args) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${KEY}`, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${name}: ${body.error.message}`);
  const out = body.result.structuredContent ?? JSON.parse(body.result.content?.[0]?.text || '{}');
  if (out.status === 'negado') throw new Error(`${name}: ${out.erro} (${out.codigo_erro || out.codigo_http})`);
  return out;
}
const ids = (t) => ({ trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id }); // sem credencial: o acesso vem da chave de API (dono do trabalho)

async function tarefa() {
  const caps = await tool('descobrir_capacidades_fotograficas', {});
  console.log(`Chef ${caps.versao}: limite ${caps.limites_producao.limite_global} em ${caps.limites_producao.janela_horas} h, concorrência ${caps.limites_producao.concorrencia}`);
  const t = await tool('obter_proxima_tarefa_fotografica', { idempotency_key: `tarefa-${Date.now()}`, fornecedor: 'mcp-externo' });
  const a = await tool('autorizar_geracao_fotografica', { ...ids(t), idempotency_key: `autorizar-${t.tentativa_id}` });
  writeFileSync(STATE, JSON.stringify({ ...t, autorizacao: a }, null, 2), { mode: 0o600 }); // só ids e dados da receita (nenhum segredo); mantido privado por cuidado
  console.log(`Receita #${t.codigo_receita} — ${t.titulo}\nAutorizada até ${a.prazo}. Gere UMA imagem com:\n\n${t.prompt_geracao}\n\nEvite: ${t.prompt_negativo}\n\n(dados em ${STATE})`);
}

async function entregar(file, avaliacaoFile) {
  const t = JSON.parse(readFileSync(STATE, 'utf8'));
  const buf = readFileSync(file);
  const mime = MIME[extname(file).toLowerCase()];
  if (!mime) throw new Error('Use PNG, JPEG ou WebP');
  const avaliacao = avaliacaoFile && existsSync(avaliacaoFile) ? JSON.parse(readFileSync(avaliacaoFile, 'utf8')) : undefined;
  const chunk = 128 * 1024;
  const total = Math.ceil(buf.length / chunk);
  // Mesma chave → mesma transferência (retomada depois de queda)
  const x = await tool('iniciar_transferencia_imagem', { mime_type: mime, tamanho_total: buf.length, sha256: sha(buf), tamanho_fragmento: chunk, trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, idempotency_key: `xfer-${t.tentativa_id}-${sha(buf).slice(0, 16)}`, cliente: { cliente: 'produzir-fotografia.mjs', versao: '2' } });
  const pending = (await tool('consultar_transferencia_imagem', { transferencia_id: x.transferencia_id })).fragmentos_pendentes ?? [...Array(total).keys()];
  for (const i of pending) {
    const part = buf.subarray(i * chunk, (i + 1) * chunk);
    await tool('enviar_fragmento_imagem', { transferencia_id: x.transferencia_id, indice: i, dados: part.toString('base64'), sha256_fragmento: sha(part) });
    process.stdout.write(`\rfragmentos: ${i + 1}/${total}`);
  }
  const f = await tool('finalizar_transferencia_imagem', { transferencia_id: x.transferencia_id });
  console.log(`\nrecebido: ${f.arquivo_id} sha256 ${f.sha256}`);
  const e = await tool('entregar_fotografia', { ...ids(t), arquivo_id: f.arquivo_id, avaliacao, idempotency_key: `entrega-${t.tentativa_id}-${f.sha256.slice(0, 16)}` });
  console.log(`estado: ${e.estado}${e.operacao_id ? ` · operação ${e.operacao_id}` : ''}\npróximo passo: ${e.proximo_passo}`);
  console.log('Você pode encerrar agora: o servidor conclui a publicação sozinho.');
}

async function consultar() {
  const t = JSON.parse(readFileSync(STATE, 'utf8'));
  const c = await tool('consultar_trabalho_fotografico', { trabalho_id: t.trabalho_id });
  console.log(`#${c.codigo_receita} ${c.estado} (${c.progresso}%) — ${c.proxima_acao}${c.publicacao ? `\ncapa: ${c.publicacao.capa} (confirmada: ${c.publicacao.confirmada})` : ''}`);
}

try {
  if (!KEY) throw new Error('Defina CHEF_KEY (chave de API de administrador)');
  if (cmd === 'tarefa') await tarefa();
  else if (cmd === 'entregar') await entregar(rest[0], rest[1]);
  else if (cmd === 'consultar') await consultar();
  else if (cmd === 'pendentes') console.log(JSON.stringify((await tool('listar_trabalhos_pendentes', {})).grupos, null, 2));
  else console.log('Uso: tarefa | entregar <imagem> [avaliacao.json] | consultar | pendentes');
} catch (e) { console.error(`Erro: ${e.message}`); process.exit(1); }
