// E2E real da Produção Fotográfica 2.0: processo `node server.js` + SDK oficial MCP + clientes de referência (Node e Python),
// REST (modelo n8n), kill -9 e reinício. Usa um banco temporário (nunca o seu catálogo) e imagens sintéticas aleatórias.
// Clientes: examples/produzir-fotografia.mjs e examples/produzir_fotografia.py.
// Uso: npm i --no-save @modelcontextprotocol/sdk@1 && node scripts/e2e-producao-fotos.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const req = createRequire(ROOT + '/package.json');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-e2e-'));
const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, DATA_DIR: path.join(tmp, 'data'), UPLOADS_DIR: path.join(tmp, 'uploads'), PORT: String(PORT), RATE_LIMIT: 'off', NODE_ENV: 'production', SESSION_SECRET: 'e2e-' + 'x'.repeat(40), PHOTO_WORKER_TICK_MS: '1000' };
const log = (...a) => console.log('•', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) banco inicial (outro processo): admin, chave, receitas publicadas sem capa
const KEY = execFileSync('node', ['--disable-warning=ExperimentalWarning', '-e', `
  const db=require('./src/db'); db.open(); const auth=require('./src/auth'); const r=require('./src/recipes');
  const u=auth.createUser({email:'e2e@exemplo.com',password:'Pw-'+require('crypto').randomBytes(8).toString('hex'),name:'E2E',role:'admin'});
  for (const [c,t] of [['EEA001','Smoothie de morango'],['EEA002','Bolo de cenoura'],['EEA003','Pão de queijo'],['EEA004','Arroz doce'],['EEA005','Pudim de leite'],['EEA006','Feijoada'],['EEA007','Torta de limão'],['EEA008','Escondidinho'],['EEA009','Quindim'],['EEA010','Moqueca'],['EEA011','Cuscuz paulista'],['EEA012','Brigadeiro']]) r.create({title:t,code:c,ingredients:'1 xícara de algo\\n2 ovos',steps:'Misture.\\nSirva.',status:'published'},u);
  process.stdout.write(auth.createApiKey(u,'e2e').key); db.close();`], { cwd: ROOT, env }).toString();

let srv;
async function start(tick = '1000') {
  srv = spawn('node', ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env: { ...env, PHOTO_WORKER_TICK_MS: tick }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.out = ''; srv.stdout.on('data', (d) => { srv.out += d; }); srv.stderr.on('data', (d) => { srv.out += d; });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + '/api/v1/imagens/capacidades')).ok) return; } catch { /* subindo */ } await sleep(100); }
  throw new Error('servidor não subiu:\n' + srv.out);
}
const kill9 = () => new Promise((r) => { srv.once('exit', r); srv.kill('SIGKILL'); });
const q = (sql) => JSON.parse(execFileSync('node', ['--disable-warning=ExperimentalWarning', '-e', `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.DATA_DIR+'/chef.db',{readOnly:true});process.stdout.write(JSON.stringify(d.prepare(process.argv[1]).all()))`, sql], { cwd: ROOT, env }).toString());
async function until(fn, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(300); } return null; }
const img = async (f, w = 1536, h = 1024) => { const raw = req('node:crypto').randomBytes(192 * 128 * 3); return req('sharp')(raw, { raw: { width: 192, height: 128, channels: 3 } }).resize(w, h, { kernel: 'nearest' }).png().toFile(f); };
const AVAL = { notas: { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 }, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Teste E2E automatizado com imagem sintética (não é foto real).' };
fs.writeFileSync(path.join(tmp, 'aval.json'), JSON.stringify(AVAL));
const sub = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
const cli = (dir, ...a) => execFileSync('node', [ROOT + '/examples/produzir-fotografia.mjs', ...a], { cwd: dir, env: { ...process.env, CHEF_URL: BASE, CHEF_KEY: KEY }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const py = (dir, ...a) => execFileSync('python3', ['-I', ROOT + '/examples/produzir_fotografia.py', ...a], { cwd: dir, env: { ...process.env, CHEF_URL: BASE, CHEF_KEY: KEY }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const results = [];
const ok = (name, cond, extra = '') => { results.push([name, !!cond]); log(`${cond ? '✅' : '❌'} ${name} ${extra}`); };

try {
  await start();
  // 2) descoberta real com o SDK oficial
  const client = new Client({ name: 'e2e-sdk-oficial', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(BASE + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${KEY}` } } }));
  const tools = (await client.listTools()).tools.map((t) => t.name);
  const NEED = ['descobrir_capacidades_fotograficas', 'obter_proxima_tarefa_fotografica', 'autorizar_geracao_fotografica', 'receber_imagem_universal', 'registrar_avaliacao_imagem', 'solicitar_publicacao_imagem', 'entregar_fotografia', 'consultar_trabalho_fotografico', 'listar_trabalhos_pendentes', 'reconciliar_trabalhos_fotograficos', 'diagnosticar_producao_universal'];
  ok('SDK oficial @modelcontextprotocol/sdk lista as 11 ferramentas', NEED.every((n) => tools.includes(n)), `(${tools.length} ferramentas no total)`);
  const caps = await client.callTool({ name: 'descobrir_capacidades_fotograficas', arguments: {} });
  ok('SDK: descobrir_capacidades_fotograficas', caps.structuredContent?.status === 'ok' && !caps.isError);

  // 3) SDK oficial: fluxo inteiro (tarefa → autorizar → fragmentos → entregar) e desconecta
  const call = async (name, a) => { const r = await client.callTool({ name, arguments: a }); if (r.isError || ['negado','erro'].includes(r.structuredContent?.status)) throw new Error(`${name}: ${r.content?.[0]?.text}`); return r.structuredContent; };
  const t1 = await call('obter_proxima_tarefa_fotografica', { idempotency_key: 'e2e-tarefa-0001' });
  ok('tarefa traz prompt explícito e NENHUMA credencial', t1.prompt_geracao?.length > 50 && t1.credencial === undefined, `#${t1.codigo_receita}`);
  await call('autorizar_geracao_fotografica', { trabalho_id: t1.trabalho_id, tentativa_id: t1.tentativa_id, idempotency_key: 'e2e-autoriza-0001' });
  const f1 = path.join(tmp, 'a.png'); await img(f1, 1536, 1024, 3);
  const buf = fs.readFileSync(f1); const CH = 128 * 1024; const sha = (b) => req('node:crypto').createHash('sha256').update(b).digest('hex');
  const s = await call('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: buf.length, sha256: sha(buf), tamanho_fragmento: CH, trabalho_id: t1.trabalho_id, tentativa_id: t1.tentativa_id, idempotency_key: 'e2e-transf-0001' });
  for (let i = s.total_fragmentos - 1; i >= 0; i--) { const p = buf.subarray(i * CH, (i + 1) * CH); await call('enviar_fragmento_imagem', { transferencia_id: s.transferencia_id, indice: i, dados: p.toString('base64'), sha256_fragmento: sha(p) }); }
  const fin = await call('finalizar_transferencia_imagem', { transferencia_id: s.transferencia_id });
  const e1 = await call('entregar_fotografia', { trabalho_id: t1.trabalho_id, tentativa_id: t1.tentativa_id, arquivo_id: fin.arquivo_id, avaliacao: AVAL, idempotency_key: 'e2e-entrega-0001' });
  ok('SDK: fragmentos fora de ordem + entregar_fotografia', e1.operacao_id, `(${s.total_fragmentos} fragmentos, operação ${e1.operacao_id})`);
  await client.close();
  const pub1 = await until(() => q(`SELECT cover FROM recipes WHERE code='${t1.codigo_receita}' AND cover IS NOT NULL AND cover != ''`)[0]);
  ok('worker publicou DEPOIS que o cliente SDK desconectou (capa no banco)', pub1, pub1?.cover);

  // 4) cliente de referência Node (examples/produzir-fotografia.mjs): tarefa + entregar (fragmentos) e sai
  const dn = sub('node1'); fs.copyFileSync(path.join(tmp, 'aval.json'), path.join(dn, 'aval.json'));
  cli(dn, 'tarefa');
  const tn = JSON.parse(fs.readFileSync(path.join(dn, 'trabalho.json')));
  await img(path.join(dn, 'b.png'));
  cli(dn, 'entregar', 'b.png', 'aval.json');
  ok('cliente Node: publicado depois que o cliente saiu', await until(() => q(`SELECT 1 FROM recipes WHERE code='${tn.codigo_receita}' AND cover != ''`)[0]), `#${tn.codigo_receita}`);
  ok('trabalho.json gravado com permissão 600', (fs.statSync(path.join(dn, 'trabalho.json')).mode & 0o777) === 0o600);

  // 5) reinício: worker lento (tick 60 s), entrega, kill -9 antes de processar; volta e publica uma vez
  await kill9(); await start('60000');
  // a primeira passada do worker ocorre na partida; esperamos ela terminar antes de entregar
  await sleep(1500);
  const dr = sub('node2'); fs.copyFileSync(path.join(tmp, 'aval.json'), path.join(dr, 'aval.json'));
  cli(dr, 'tarefa');
  const tr = JSON.parse(fs.readFileSync(path.join(dr, 'trabalho.json')));
  await img(path.join(dr, 'c.png'));
  cli(dr, 'entregar', 'c.png', 'aval.json');
  const before = q(`SELECT o.state FROM photo_operations o JOIN photo_jobs j ON j.id=o.job_id WHERE j.recipe_code='${tr.codigo_receita}'`);
  const already = q(`SELECT 1 FROM recipes WHERE code='${tr.codigo_receita}' AND cover != ''`).length;
  await kill9();
  log(`  antes do kill -9: operação=${before.map((o) => o.state).join(',')} publicada=${!!already}`);
  await start('1000');
  const okR = await until(() => q(`SELECT 1 FROM recipes WHERE code='${tr.codigo_receita}' AND cover != ''`)[0]);
  if (!okR) { console.log(JSON.stringify(q(`SELECT a.created_at, a.event, a.from_state, a.to_state, a.detail, a.actor FROM photo_audit_logs a JOIN photo_jobs j ON j.id=a.job_id WHERE j.recipe_code='${tr.codigo_receita}' ORDER BY a.id`), null, 1)); console.log(JSON.stringify(q(`SELECT o.* FROM photo_operations o JOIN photo_jobs j ON j.id=o.job_id WHERE j.recipe_code='${tr.codigo_receita}'`), null, 1)); console.log(srv.out.split('\n').filter((l) => !l.includes('mcp.chamada')).join('\n')); }
  ok('após kill -9 e reinício, o worker publicou', await until(() => q(`SELECT 1 FROM recipes WHERE code='${tr.codigo_receita}' AND cover != ''`)[0]), `#${tr.codigo_receita}`);

  // 6) cliente Python (sem dependências): fluxo completo
  const dp = sub('py1'); fs.copyFileSync(path.join(tmp, 'aval.json'), path.join(dp, 'aval.json'));
  py(dp, 'tarefa');
  const tp = JSON.parse(fs.readFileSync(path.join(dp, 'trabalho.json')));
  await img(path.join(dp, 'd.png'));
  py(dp, 'entregar', 'd.png', 'aval.json');
  ok('cliente Python: fragmentos + entregar → publicado', await until(() => q(`SELECT 1 FROM recipes WHERE code='${tp.codigo_receita}' AND cover != ''`)[0]), `#${tp.codigo_receita}`);

  // 6b) REST (mesmas chamadas do modelo n8n), sem avaliação → aguardando avaliação; depois avaliação por outro avaliador (painel/REST)
  const R = async (m, u, b, n = 0) => { let r; try { r = await fetch(`${BASE}/api/v1/producao-fotos/${u}`, { method: m, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); } catch (e) { if (n < 2) return R(m, u, b, n + 1); throw e; } return r.json(); };
  const tt = await R('POST', 'v2/tarefa', { idempotency_key: 'n8n-execucao-0001' });
  const c5 = { trabalho_id: tt.trabalho_id, tentativa_id: tt.tentativa_id };
  await R('POST', 'v2/autorizar', { ...c5, idempotency_key: 'n8n-autoriza-0001' });
  const f5 = path.join(tmp, 'e.png'); await img(f5);
  const b5 = fs.readFileSync(f5);
  const e5 = await R('POST', 'v2/entregar', { ...c5, idempotency_key: 'n8n-entrega-0001', fonte: { tipo: 'base64', dados: b5.toString('base64'), mime_type: 'image/png' }, cliente: { cliente: 'n8n' } });
  const c5q = await R('POST', 'v2/consulta', { trabalho_id: tt.trabalho_id });
  ok('REST/n8n: entregue sem avaliação fica aguardando avaliação (não publica)', c5q.estado === 'awaiting_review' && !q(`SELECT 1 FROM recipes WHERE code='${tt.codigo_receita}' AND cover != ''`).length, `${e5.estado} / consulta: ${c5q.estado}`);
  const av5 = await R('POST', 'v2/avaliacao', { ...c5, arquivo_sha256: sha(b5), ...AVAL, idempotency_key: 'n8n-avalia-0001' });
  if (!av5.operacao_id) await R('POST', 'v2/publicar', { ...c5, idempotency_key: 'n8n-publica-0001' });
  ok('avaliação posterior vinculada ao hash → publicado', av5.status !== 'negado' && await until(() => q(`SELECT 1 FROM recipes WHERE code='${tt.codigo_receita}' AND cover != ''`)[0]), `#${tt.codigo_receita}`);

  // 7) verificações no banco
  const dupl = q("SELECT recipe_code, COUNT(*) n FROM photo_jobs WHERE state='completed' GROUP BY recipe_code HAVING n > 1");
  ok('nenhuma publicação duplicada', !dupl.length);
  const auths = q('SELECT COUNT(*) n FROM photo_generation_attempts')[0].n;
  ok('5 autorizações até aqui (mcp-externo)', auths === 5, `(${auths})`);
  const pubops = q("SELECT COUNT(*) n FROM photo_operations WHERE kind='publicar' AND state='done'")[0].n;
  ok('uma operação de publicação concluída por receita', pubops === 5, `(${pubops})`);
  const webps = fs.readdirSync(env.UPLOADS_DIR).filter((f) => f.endsWith('.webp')).length;
  log(`  arquivos WebP em uploads: ${webps}`);
  // 2.1: sem cota global — o agente genérico (mcp-externo) não tem cota artificial; o ChatGPT tem a política local 5/6 h
  const t6 = await R('POST', 'v2/tarefa', { idempotency_key: 'n8n-execucao-0002' });
  const a6 = t6.trabalho_id ? await R('POST', 'v2/autorizar', { trabalho_id: t6.trabalho_id, tentativa_id: t6.tentativa_id, idempotency_key: 'n8n-autoriza-0002' }) : t6;
  ok('6ª autorização na janela de 6 h num fornecedor SEM cota (mcp-externo) é aceita', a6.status === 'ok' && a6.cota === 'sem cota artificial', JSON.stringify({ codigo: a6.codigo_erro || null, cota: a6.cota }).slice(0, 200));
  let chatOk = 0;
  for (let i = 0; i < 5; i++) {
    const t = await R('POST', 'v2/tarefa', { fornecedor: 'chatgpt', idempotency_key: `chat-tarefa-000${i}` });
    const a = t.trabalho_id ? await R('POST', 'v2/autorizar', { trabalho_id: t.trabalho_id, tentativa_id: t.tentativa_id, idempotency_key: `chat-autoriza-000${i}` }) : t;
    if (a.status === 'ok') chatOk++;
  }
  ok('política chatgpt: 5 autorizações na janela', chatOk === 5, `(${chatOk})`);
  const t7 = await R('POST', 'v2/tarefa', { fornecedor: 'chatgpt', idempotency_key: 'chat-tarefa-0099' });
  ok('política chatgpt: a 6ª é recusada (cota local), com a próxima disponível', t7.codigo_erro === 'limite_fornecedor' && !!t7.proxima_autorizacao_disponivel, JSON.stringify({ codigo: t7.codigo_erro, proxima: t7.proxima_autorizacao_disponivel || null }).slice(0, 200));
  const st = await R('GET', 'v2/fornecedores-status');
  const sc = Object.fromEntries(st.itens.map((p) => [p.id, p]));
  ok('a cota do chatgpt não afetou o mcp-externo (isolamento)', sc.chatgpt.cota.usadas === 5 && sc['mcp-externo'].disponivel_para_gerar === true && sc['mcp-externo'].cota.ativa === false);
  ok('contagem total = 11 após a recusa (nenhuma autorização criada na recusa)', q('SELECT COUNT(*) n FROM photo_generation_attempts')[0].n === 11);
  // 8) sem vazamento de segredo nos logs
  const logs = srv.out + q("SELECT COALESCE(group_concat(detail, ' '), '') t FROM photo_audit_logs")[0].t;
  ok('chave de API fora dos logs', !logs.includes(KEY));
} catch (e) { console.error('ERRO:', e.stack || e.message, e.cause); if (srv) console.error(srv.out.slice(-3000)); results.push(['execução', false]); }
finally { try { srv?.kill('SIGKILL'); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); }
const bad = results.filter(([, v]) => !v);
console.log(`\nE2E: ${results.length - bad.length}/${results.length} verificações OK`);
process.exit(bad.length ? 1 : 0);
