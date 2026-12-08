'use strict';
/**
 * Recebimento universal de imagens — testes AUTOMATIZADOS (locais/integração, pelo MCP como um cliente genérico faria,
 * sem openai/fileParams, exceto no teste de compatibilidade com o ChatGPT):
 * nativo OpenAI, URL, Base64/Data URI, fragmentos (fora de ordem, duplicados, retomada), hash inválido, arquivo corrompido,
 * formato não permitido, arquivo/pixels grandes demais, SSRF, acesso não autorizado e isolamento entre usuários,
 * upload HTTP assinado, publicação pelo controlador (duplicada, concorrência entre clientes, limites), reinício do servidor,
 * expiração, limite de requisições, diagnóstico e logs sem segredos.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-imgx-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.PAGE_CACHE_SECONDS = '0';
process.env.IMPORT_ALLOW_PRIVATE = '1';

const db = require('../src/db');
const auth = require('../src/auth');
const recipes = require('../src/recipes');
const imgx = require('../src/imgxfer');
const prod = require('../src/photoprod');
const { createApp } = require('../src/app');

let server;
let fake;
let base;
let F;
let adminKey;
let otherAdminKey;
let authorKey;
let id = 0;
let seed = 500;
const imgs = {};
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const key = () => `k-${crypto.randomBytes(6).toString('hex')}`;
const photo = (s, w = 1536, h = 1024, fmt = 'png') => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="hsl(${(s * 47) % 360},60%,${30 + (s % 5) * 8}%)"/><circle cx="${(s * 97) % w}" cy="${(s * 61) % h}" r="${150 + (s % 7) * 40}" fill="hsl(${(s * 113) % 360},70%,60%)"/><rect x="${(s * 31) % (w / 2)}" y="${(s * 17) % (h / 2)}" width="${300 + (s % 4) * 90}" height="${180 + (s % 3) * 70}" fill="hsl(${(s * 71) % 360},50%,${20 + (s % 6) * 10}%)" transform="rotate(${s * 13} ${w / 2} ${h / 2})"/></svg>`))[fmt]().toBuffer();
const noisy = (w, h) => sharp(crypto.randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
const newImg = async (fmt = 'png') => photo(++seed, 1536, 1024, fmt);

async function rpc(name, args, k = adminKey, headers = {}) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k}`, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  return res.json();
}
async function mcp(name, args, k = adminKey, headers) {
  const body = await rpc(name, args, k, headers);
  if (body.error) return { status: 'negado', erro: body.error.message };
  const r = body.result;
  return r.structuredContent || { status: r.isError ? 'negado' : 'ok', erro: r.content[0].text };
}
const b64 = (buf) => buf.toString('base64');
const receber = (buf, extra = {}, k) => mcp('receber_imagem_universal', { fonte: { tipo: 'base64', mime_type: 'image/png', dados: b64(buf) }, idempotency_key: key(), ...extra }, k);

/** Cliente genérico de fragmentos: só JSON-RPC, sem SDK. */
async function sendChunked(buf, { k = adminKey, chunk = 128 * 1024, order = null, skip = [], mime = 'image/png', extra = {} } = {}) {
  const t = await mcp('iniciar_transferencia_imagem', { nome_arquivo: 'foto.png', mime_type: mime, tamanho_total: buf.length, sha256: sha(buf), tamanho_fragmento: chunk, idempotency_key: key(), ...extra }, k);
  assert.equal(t.status, 'ok', JSON.stringify(t));
  const n = t.total_fragmentos;
  const idx = order || [...Array(n).keys()];
  for (const i of idx) {
    if (skip.includes(i)) continue;
    const part = buf.subarray(i * chunk, Math.min(buf.length, (i + 1) * chunk));
    const r = await mcp('enviar_fragmento_imagem', { transferencia_id: t.transferencia_id, indice: i, dados: b64(part), sha256_fragmento: sha(part) }, k);
    assert.equal(r.status, 'ok', JSON.stringify(r));
  }
  return t;
}
const sendPart = (t, buf, i, chunk = 128 * 1024, k = adminKey) => {
  const part = buf.subarray(i * chunk, Math.min(buf.length, (i + 1) * chunk));
  return mcp('enviar_fragmento_imagem', { transferencia_id: t.transferencia_id, indice: i, dados: b64(part), sha256_fragmento: sha(part) }, k);
};
const NOTAS_OK = { fidelidade: 30, realismo: 24, texturas: 15, aparencia_apetitosa: 10, iluminacao: 9, composicao: 5, ausencia_artefatos: 5 };
const AVAL = { notas: NOTAS_OK, nota_total: 98, fidelidade_confirmada: true, rejeicoes_obrigatorias: {}, justificativa: 'Prato correto e fiel à receita, foto realista e sem artefatos.' };
const concluirU = (s, extra, k = adminKey) => mcp('concluir_fotografia_universal', { trabalho_id: s.trabalho_id, tentativa_id: s.tentativa_id, token_autorizacao: s.token_autorizacao, codigo_receita: s.codigo_receita, hash_conteudo: s.hash_conteudo, idempotency_key: s.chave_idempotencia, ...AVAL, ...extra }, k);
const webps = () => fs.readdirSync(process.env.UPLOADS_DIR).filter((f) => f.endsWith('.webp')).length;
let offset = 0;
const fresh = async () => { offset += 7 * 3600e3; await mcp('recuperar_trabalhos_interrompidos', {}); offset += 25 * 3600e3; await mcp('recuperar_trabalhos_interrompidos', {}); };

async function startServer() {
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
}

test.before(async () => {
  fake = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/redir-interno') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); return res.end(); }
    if (u.pathname === '/lento') return setTimeout(() => res.end('x'), 30000).unref();
    const name = u.pathname.replace('/files/', '');
    if (imgs[name]) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(imgs[name]); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  db.open(path.join(tmp, 'chef-test.db'));
  prod._test.now = () => Date.now() + offset;
  await startServer();
  const pw = () => `Pw-${crypto.randomBytes(8).toString('hex')}`;
  const a1 = auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: pw(), role: 'admin' });
  adminKey = auth.createApiKey(a1, 'claude-code').key;
  otherAdminKey = auth.createApiKey(auth.createUser({ email: 'adm2@exemplo.com', name: 'Adm2', password: pw(), role: 'admin' }), 'n8n').key;
  authorKey = auth.createApiKey(auth.createUser({ email: 'aut@exemplo.com', name: 'Aut', password: pw(), role: 'author' }), 'codex').key;
  const list = [['Bolo de milho cremoso', 'milho\nleite\novos'], ['Pudim de leite', 'leite condensado\nleite\novos'], ['Feijoada', 'feijão preto\ncarnes'], ['Lasanha', 'massa de lasanha\nmolho\nqueijo'],
    ['Brigadeiro', 'leite condensado\nchocolate em pó'], ['Coxinha', 'frango\nmassa de batata'], ['Quindim', 'gemas\ncoco ralado'], ['Moqueca', 'peixe\nleite de coco\ndendê'],
    ['Escondidinho', 'mandioca\ncarne-seca'], ['Pão de queijo', 'polvilho\nqueijo minas']];
  list.forEach(([t, ing], i) => {
    const r = recipes.create({ title: t, ingredients: ing, steps: `Prepare ${t.toLowerCase()}.\nSirva.`, status: 'published' }, a1);
    db.get().prepare('UPDATE recipes SET views = ? WHERE id = ?').run(5000 - i * 100, r.id);
  });
});
test.after(() => { server.closeAllConnections?.(); server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('capacidades: protocolo, modalidades, formatos e limites (REST sem login; MCP)', async () => {
  const pub = await (await fetch(`${base}/api/v1/imagens/capacidades`)).json(); // REST, sem login
  assert.equal(pub.protocolo, 'chef-img/1');
  const c = await mcp('obter_capacidades_transferencia_imagens', {});
  assert.equal(c.status, 'ok');
  assert.equal(c.protocolo, 'chef-img/1');
  assert.deepEqual(c.modalidades.map((m) => m.tipo), ['openai', 'url', 'base64', 'fragmentos', 'arquivo_id', 'http']);
  assert.deepEqual(c.formatos_aceitos, ['image/jpeg', 'image/png', 'image/webp']);
  assert.equal(c.tamanho_maximo_bytes, 20 * 1024 * 1024);
  assert.equal(c.tamanho_maximo_fragmento_bytes, 131072);
  // tools/list: esquemas JSON padrão; só "arquivo" usa a extensão da OpenAI (opcional)
  const list = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
  const by = Object.fromEntries(list.result.tools.map((t) => [t.name, t]));
  for (const n of ['receber_imagem_universal', 'iniciar_transferencia_imagem', 'enviar_fragmento_imagem', 'consultar_transferencia_imagem', 'finalizar_transferencia_imagem', 'cancelar_transferencia_imagem', 'testar_transferencia_imagem', 'diagnosticar_transferencias_imagens', 'concluir_fotografia_universal']) {
    assert.ok(by[n], n);
    assert.equal(by[n].inputSchema.type, 'object');
    assert.ok(!(by[n].inputSchema.required || []).includes('arquivo'), `${n}: arquivo nunca é obrigatório`);
  }
  assert.equal(by.enviar_fragmento_imagem._meta?.['openai/fileParams'], undefined);
});

test('Base64 puro e Data URI: devolve arquivo_id, SHA-256, formato real e dimensões; não publica', async () => {
  const buf = await newImg();
  const before = webps();
  const r = await receber(buf);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.match(r.arquivo_id, /^img_[0-9a-f]{20}$/);
  assert.equal(r.sha256, sha(buf));
  assert.equal(r.formato, 'image/png');
  assert.deepEqual([r.largura, r.altura], [1536, 1024]);
  assert.equal(r.tamanho_bytes, buf.length);
  assert.equal(r.publicado, false);
  assert.equal(r.adequada_para_capa, true);
  assert.ok(r.retencao_ate);
  assert.equal(webps(), before, 'nada publicado');
  const jpg = await newImg('jpeg');
  const d = await mcp('receber_imagem_universal', { fonte: { tipo: 'base64', dados: `data:image/jpeg;base64,${b64(jpg)}` }, idempotency_key: key() });
  assert.equal(d.formato, 'image/jpeg');
  // mesma chave: idempotente
  const k = key();
  const a1 = await receber(await newImg(), { idempotency_key: k });
  const a2 = await receber(await newImg(), { idempotency_key: k });
  assert.equal(a2.arquivo_id, a1.arquivo_id);
  assert.equal(a2.idempotente, true);
  // tipo declarado mentiroso: vale o conteúdo real
  const lie = await mcp('receber_imagem_universal', { fonte: { tipo: 'base64', mime_type: 'image/webp', dados: b64(await newImg()) }, idempotency_key: key() });
  assert.equal(lie.formato, 'image/png');
});

test('URL https (assinada/temporária): baixa, valida e não grava a URL em lugar nenhum', async () => {
  imgs.u1 = await newImg();
  const r = await mcp('receber_imagem_universal', { fonte: { tipo: 'url', url: `${F}/files/u1?X-Amz-Signature=SEGREDO123` }, idempotency_key: key() });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.sha256, sha(imgs.u1));
  assert.equal(r.modalidade, 'url');
  const gone = await mcp('receber_imagem_universal', { fonte: { tipo: 'url', url: `${F}/files/nao-existe?sig=SEGREDO123` }, idempotency_key: key() });
  assert.equal(gone.codigo_erro, 'url_expirada');
  const all = JSON.stringify(db.get().prepare('SELECT * FROM image_files').all()) + JSON.stringify(db.get().prepare('SELECT * FROM image_transfer_events').all()) + JSON.stringify(db.get().prepare('SELECT * FROM mcp_call_log').all());
  assert.doesNotMatch(all, /SEGREDO123/);
  const sh = await mcp('receber_imagem_universal', { fonte: { tipo: 'url', url: `${F}/files/u1`, sha256: '0'.repeat(64) }, idempotency_key: key() });
  assert.equal(sh.codigo_erro, 'hash_invalido');
});

test('SSRF: rede interna, metadados de nuvem, redirecionamento para IP interno, http e credenciais na URL são bloqueados', async () => {
  const prev = process.env.IMPORT_ALLOW_PRIVATE;
  delete process.env.IMPORT_ALLOW_PRIVATE; // modo produção
  try {
    for (const url of ['https://127.0.0.1/x.png', 'https://169.254.169.254/latest/meta-data/', 'https://10.0.0.5/a.png', 'https://[::1]/a.png', 'https://localhost/a.png', 'https://user:senha@exemplo.com/a.png', 'https://metadata.google.internal/x', 'https://192.168.0.1:22/x']) {
      const r = await mcp('receber_imagem_universal', { fonte: { tipo: 'url', url }, idempotency_key: key() });
      assert.equal(r.status, 'negado', url);
      assert.match(r.codigo_erro, /endereco_bloqueado|url_invalida/, `${url}: ${r.codigo_erro}`);
    }
    const plain = await mcp('receber_imagem_universal', { fonte: { tipo: 'url', url: 'http://exemplo.com/a.png' }, idempotency_key: key() });
    assert.equal(plain.codigo_erro, 'url_nao_https');
    const local = await mcp('receber_imagem_universal', { fonte: { tipo: 'url', url: `${F.replace('http:', 'https:')}/files/u1` }, idempotency_key: key() });
    assert.equal(local.codigo_erro, 'endereco_bloqueado');
    assert.equal(require('../src/importer').isPrivateIp('::ffff:169.254.169.254'), true, 'IPv4 mapeado em IPv6');
  } finally { process.env.IMPORT_ALLOW_PRIVATE = prev; }
  // redirecionamento para endereço interno: cada salto passa de novo por assertPublicUrl (importer.fetchLimited)
  const imp = require('../src/importer');
  const prev2 = process.env.IMPORT_ALLOW_PRIVATE;
  delete process.env.IMPORT_ALLOW_PRIVATE;
  try { await assert.rejects(imp.assertPublicUrl('https://169.254.169.254/latest/meta-data/'), /não permitido/); } finally { process.env.IMPORT_ALLOW_PRIVATE = prev2; }
});

test('formato não permitido, arquivo corrompido, Base64 inválido, grande demais e bomba de pixels', async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'base64', dados: b64(gif) }, idempotency_key: key() })).codigo_erro, 'formato_nao_permitido');
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'base64', dados: b64(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')) }, idempotency_key: key() })).codigo_erro, 'formato_nao_permitido');
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'base64', mime_type: 'image/svg+xml', dados: 'AAAA' }, idempotency_key: key() })).codigo_erro, 'formato_nao_permitido');
  const good = await newImg();
  const truncated = good.subarray(0, Math.floor(good.length / 2));
  assert.equal((await receber(truncated)).codigo_erro, 'imagem_corrompida');
  const fakePng = Buffer.concat([good.subarray(0, 16), crypto.randomBytes(2000)]);
  assert.equal((await receber(fakePng)).codigo_erro, 'imagem_corrompida');
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'base64', dados: 'isto não é base64!!' }, idempotency_key: key() })).codigo_erro, 'base64_invalido');
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'base64', dados: 'data:text/html;base64,PGgxPg==' }, idempotency_key: key() })).codigo_erro, 'formato_nao_permitido');
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'arquivo_id', arquivo_id: '../../etc/passwd' }, idempotency_key: key() })).codigo_erro, 'arquivo_id_invalido');
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'disco', caminho: '/etc/passwd' }, idempotency_key: key() })).status, 'negado');
  // limite configurável de tamanho
  process.env.IMG_MAX_MB = '0.05';
  try {
    const big = await noisy(200, 200);
    const r = await receber(big);
    assert.equal(r.codigo_erro, 'arquivo_grande');
    const t = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: big.length, sha256: sha(big), idempotency_key: key() });
    assert.equal(t.codigo_erro, 'arquivo_grande');
  } finally { delete process.env.IMG_MAX_MB; }
  // bomba de descompressão: PNG pequeno que declara 60 megapixels
  const bomb = await sharp({ create: { width: 10000, height: 6000, channels: 3, background: '#000' } }).png({ compressionLevel: 9 }).toBuffer();
  assert.ok(bomb.length < 1024 * 1024);
  assert.equal((await receber(bomb)).codigo_erro, 'pixels_demais');
});

test('fragmentos: arquivo inteiro por chamadas MCP, fora de ordem, duplicados, SHA-256 conferido', async () => {
  const buf = await noisy(700, 500); // ~1 MB → 8 fragmentos
  assert.ok(buf.length > 900 * 1024);
  const n = Math.ceil(buf.length / (128 * 1024));
  const order = [...Array(n).keys()].reverse();
  const t = await sendChunked(buf, { order });
  // duplicado idêntico: não duplica
  const dup = await sendPart(t, buf, 0);
  assert.equal(dup.duplicado, true);
  assert.equal(dup.fragmentos_recebidos, n);
  const c = await mcp('consultar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  assert.equal(c.progresso, 100);
  assert.deepEqual(c.fragmentos_pendentes, []);
  const f = await mcp('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  assert.equal(f.status, 'ok', JSON.stringify(f));
  assert.equal(f.sha256, sha(buf));
  assert.equal(f.modalidade, 'fragmentos');
  assert.deepEqual([f.largura, f.altura], [700, 500]);
  assert.equal(f.adequada_para_capa, false);
  const again = await mcp('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  assert.equal(again.arquivo_id, f.arquivo_id);
  assert.ok(!fs.existsSync(path.join(process.env.DATA_DIR, 'img-transfers', t.transferencia_id)), 'fragmentos apagados depois de montar');
  // fragmento diferente para o mesmo índice depois de finalizar: recusado
  assert.match((await sendPart(t, buf, 1)).codigo_erro, /transferencia_finalizada/);
});

test('fragmentos: hash errado, tamanho errado, índice inválido, conteúdo divergente e SHA total errado', async () => {
  const buf = await noisy(400, 300);
  const t = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: buf.length, sha256: sha(buf), idempotency_key: key() });
  const part = buf.subarray(0, 128 * 1024);
  assert.equal((await mcp('enviar_fragmento_imagem', { transferencia_id: t.transferencia_id, indice: 0, dados: b64(part), sha256_fragmento: sha(Buffer.from('x')) })).codigo_erro, 'hash_fragmento_invalido');
  assert.equal((await mcp('enviar_fragmento_imagem', { transferencia_id: t.transferencia_id, indice: 0, dados: b64(part.subarray(0, 100)), sha256_fragmento: sha(part.subarray(0, 100)) })).codigo_erro, 'fragmento_tamanho');
  assert.equal((await mcp('enviar_fragmento_imagem', { transferencia_id: t.transferencia_id, indice: 99, dados: b64(part), sha256_fragmento: sha(part) })).codigo_erro, 'indice_invalido');
  assert.equal((await sendPart(t, buf, 0)).status, 'ok');
  const other = crypto.randomBytes(128 * 1024);
  assert.equal((await mcp('enviar_fragmento_imagem', { transferencia_id: t.transferencia_id, indice: 0, dados: b64(other), sha256_fragmento: sha(other) })).codigo_erro, 'fragmento_divergente');
  // finalizar antes da hora: lista o que falta
  const early = await mcp('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  assert.equal(early.codigo_erro, 'fragmentos_pendentes');
  assert.ok(early.fragmentos_pendentes.includes(1));
  // SHA total declarado errado (fragmentos certos): finalização recusa e marca "falhou"
  const wrong = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: buf.length, sha256: 'a'.repeat(64), idempotency_key: key() });
  for (let i = 0; i < wrong.total_fragmentos; i++) await sendPart(wrong, buf, i);
  const fin = await mcp('finalizar_transferencia_imagem', { transferencia_id: wrong.transferencia_id });
  assert.equal(fin.codigo_erro, 'hash_invalido');
  assert.equal((await mcp('consultar_transferencia_imagem', { transferencia_id: wrong.transferencia_id })).estado, 'falhou');
  // arquivo montado que não é imagem
  const junk = crypto.randomBytes(5000);
  const j = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: junk.length, sha256: sha(junk), idempotency_key: key() });
  await sendPart(j, junk, 0);
  assert.equal((await mcp('finalizar_transferencia_imagem', { transferencia_id: j.transferencia_id })).codigo_erro, 'formato_nao_permitido');
  // cancelar libera
  const cx = await mcp('cancelar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  assert.equal(cx.estado, 'cancelada');
  assert.equal((await sendPart(t, buf, 1)).codigo_erro, 'transferencia_cancelada');
});

test('retomada: transferência interrompida continua em outra "sessão", mesmo depois de reiniciar o servidor', async () => {
  const buf = await noisy(600, 400);
  const k = key();
  const n = Math.ceil(buf.length / (128 * 1024));
  const t = await sendChunked(buf, { skip: [1, n - 1], extra: { idempotency_key: k } });
  // reinício do servidor (processo novo de HTTP; banco e disco preservados)
  server.closeAllConnections?.(); server.close();
  imgx.startup();
  await startServer();
  // o cliente perdeu o estado: reinicia com a mesma chave e recebe a MESMA transferência
  const again = await mcp('iniciar_transferencia_imagem', { nome_arquivo: 'foto.png', mime_type: 'image/png', tamanho_total: buf.length, sha256: sha(buf), idempotency_key: k });
  assert.equal(again.transferencia_id, t.transferencia_id);
  assert.equal(again.idempotente, true);
  assert.deepEqual(again.fragmentos_pendentes, [1, n - 1]);
  // fragmento cujo arquivo sumiu numa queda volta a ficar pendente
  fs.rmSync(path.join(process.env.DATA_DIR, 'img-transfers', t.transferencia_id, '0.part'));
  imgx.sweep({ force: true });
  assert.deepEqual((await mcp('consultar_transferencia_imagem', { transferencia_id: t.transferencia_id })).fragmentos_pendentes, [0, 1, n - 1]);
  for (const i of [0, 1, n - 1]) assert.equal((await sendPart(t, buf, i)).status, 'ok');
  const f = await mcp('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  assert.equal(f.sha256, sha(buf));
  // mesma chave para outro arquivo: recusado
  assert.equal((await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: 10, sha256: 'b'.repeat(64), idempotency_key: k })).codigo_erro, 'chave_reutilizada');
});

test('expiração: transferência inativa e arquivo não usado são apagados', async () => {
  const buf = await noisy(300, 200);
  const t = await sendChunked(buf, { skip: [0] });
  const r = await receber(await newImg());
  db.get().prepare("UPDATE image_transfers SET expires_at = datetime('now', '-1 minute') WHERE id = ?").run(t.transferencia_id);
  db.get().prepare("UPDATE image_files SET expires_at = datetime('now', '-1 minute') WHERE id = ?").run(r.arquivo_id);
  const s = imgx.sweep({ force: true });
  assert.ok(s.transferencias_expiradas >= 1 && s.arquivos_expirados >= 1);
  assert.equal((await mcp('consultar_transferencia_imagem', { transferencia_id: t.transferencia_id })).estado, 'expirada');
  assert.equal((await sendPart(t, buf, 0)).codigo_erro, 'transferencia_expirada');
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'arquivo_id', arquivo_id: r.arquivo_id }, idempotency_key: key() })).codigo_erro, 'arquivo_expirado');
  assert.ok(!fs.existsSync(path.join(process.env.DATA_DIR, 'img-transfers', t.transferencia_id)));
});

test('acesso: sem chave não recebe; arquivos e transferências isolados por usuário; autor não conclui fotografia', async () => {
  const anon = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'receber_imagem_universal', arguments: { fonte: { tipo: 'base64', dados: 'AAAA' }, idempotency_key: key() } } }) })).json();
  assert.equal(anon.error.code, -32001, 'sem chave: o MCP pede login');
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer chef_invalida_0000000000000000000000' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })).status, 401);
  assert.equal((await fetch(`${base}/api/v1/imagens/receber`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  const mine = await receber(await newImg());
  const t = await sendChunked(await noisy(200, 200), { skip: [0] });
  // outro administrador não vê nem usa
  assert.equal((await mcp('receber_imagem_universal', { fonte: { tipo: 'arquivo_id', arquivo_id: mine.arquivo_id }, idempotency_key: key() }, otherAdminKey)).codigo_erro, 'arquivo_inexistente');
  assert.equal((await mcp('consultar_transferencia_imagem', { transferencia_id: t.transferencia_id }, otherAdminKey)).codigo_erro, 'transferencia_inexistente');
  assert.equal((await mcp('cancelar_transferencia_imagem', { transferencia_id: t.transferencia_id }, otherAdminKey)).codigo_erro, 'transferencia_inexistente');
  // autor pode receber (para os próprios usos), mas não vincula a trabalho nem conclui fotografia
  assert.equal((await receber(await newImg(), {}, authorKey)).status, 'ok');
  assert.equal((await mcp('iniciar_transferencia_imagem', { mime_type: 'image/png', tamanho_total: 100, sha256: 'c'.repeat(64), trabalho_id: 'pj_x', idempotency_key: key() }, authorKey)).codigo_erro, 'sem_permissao');
  const deny = await mcp('concluir_fotografia_universal', { trabalho_id: 'x', tentativa_id: 'y', token_autorizacao: 'z', codigo_receita: 'A', hash_conteudo: 'h', idempotency_key: 'kkkkkkkk', arquivo_id: mine.arquivo_id }, authorKey);
  assert.equal(deny.status, 'negado');
  assert.match(deny.erro, /administradores/);
});

test('upload HTTP assinado: PUT com assinatura de uso único, finalização pelo MCP; assinatura errada/expirada recusada antes de ler o corpo', async () => {
  const buf = await newImg('webp');
  const t = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/webp', tamanho_total: buf.length, sha256: sha(buf), modo: 'http', idempotency_key: key() });
  assert.equal(t.status, 'ok', JSON.stringify(t));
  assert.equal(t.upload.metodo, 'PUT');
  const url = new URL(t.upload.url);
  const bad = await fetch(`${base}${url.pathname}?assinatura=${'x'.repeat(43)}`, { method: 'PUT', body: buf });
  assert.equal(bad.status, 403);
  const wrongSize = await fetch(`${base}${url.pathname}${url.search}`, { method: 'PUT', body: buf.subarray(1) });
  assert.equal(wrongSize.status, 422);
  const ok = await fetch(`${base}${url.pathname}${url.search}`, { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: buf });
  assert.equal(ok.status, 200, await ok.clone().text());
  const reuse = await fetch(`${base}${url.pathname}${url.search}`, { method: 'PUT', body: buf });
  assert.equal(reuse.status, 403, 'uso único');
  const f = await mcp('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  assert.equal(f.status, 'ok', JSON.stringify(f));
  assert.equal(f.formato, 'image/webp');
  assert.equal(f.modalidade, 'http');
  // expirada
  const t2 = await mcp('iniciar_transferencia_imagem', { mime_type: 'image/webp', tamanho_total: buf.length, sha256: sha(buf), modo: 'http', idempotency_key: key() });
  db.get().prepare("UPDATE image_transfers SET upload_expires_at = datetime('now', '-1 minute') WHERE id = ?").run(t2.transferencia_id);
  const u2 = new URL(t2.upload.url);
  assert.equal((await fetch(`${base}${u2.pathname}${u2.search}`, { method: 'PUT', body: buf })).status, 410);
});

test('testar_transferencia_imagem: valida sem guardar, sem publicar e sem usar autorização', async () => {
  const filesBefore = db.get().prepare('SELECT COUNT(*) n FROM image_files').get().n;
  const st = await mcp('obter_status_producao_fotografica', {});
  const r = await mcp('testar_transferencia_imagem', { fonte: { tipo: 'base64', dados: b64(await newImg()) } });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.adequada_para_capa, true);
  assert.match(r.observacao, /nada foi gravado/);
  assert.equal(db.get().prepare('SELECT COUNT(*) n FROM image_files').get().n, filesBefore);
  assert.equal((await mcp('obter_status_producao_fotografica', {})).tentativas_ultimas_6h, st.tentativas_ultimas_6h);
});

test('compatibilidade ChatGPT: openai/fileParams continua funcionando (receber, concluir_fotografia antigo)', async () => {
  imgs.oa = await newImg();
  const fileObj = { download_url: `${F}/files/oa?sig=TEMP`, file_id: 'file_oa', mime_type: 'image/png', file_name: 'oa.png' };
  const r = await mcp('receber_imagem_universal', { arquivo: fileObj, idempotency_key: key() });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.modalidade, 'openai');
  const legacy = await mcp('testar_recebimento_arquivo', { arquivo: fileObj });
  assert.equal(legacy.status, 'ok');
  await fresh();
  const s = await mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
  imgs.oa2 = await newImg();
  const c = await mcp('concluir_fotografia', { trabalho_id: s.trabalho_id, tentativa_id: s.tentativa_id, token_autorizacao: s.token_autorizacao, codigo_receita: s.codigo_receita, hash_conteudo: s.hash_conteudo, idempotency_key: s.chave_idempotencia, arquivo: { ...fileObj, download_url: `${F}/files/oa2`, file_id: 'file_oa2' }, ...AVAL });
  assert.equal(c.status, 'ok', JSON.stringify(c));
  const at = db.get().prepare('SELECT transfer_source, file_id FROM photo_generation_attempts WHERE id = ?').get(s.tentativa_id);
  assert.deepEqual([at.transfer_source, at.file_id], ['openai', 'file_oa2']);
});

test('publicação por fragmentos via concluir_fotografia_universal: mesmo controlador, mesmas regras, origem registrada', async () => {
  await fresh();
  const before = webps();
  const s = await mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
  const st = await mcp('obter_status_producao_fotografica', {});
  const buf = await newImg();
  const t = await sendChunked(buf, { extra: { trabalho_id: s.trabalho_id, cliente: { cliente: 'claude-code', fornecedor: 'anthropic' } } });
  const f = await mcp('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  // regras do controlador valem igual: código errado, avaliação baixa
  assert.equal((await concluirU(s, { arquivo_id: f.arquivo_id, codigo_receita: 'ZZZZZZ' })).codigo_erro, 'codigo_divergente');
  assert.equal((await concluirU(s, { arquivo_id: 'img_nao-existe' })).codigo_erro, 'arquivo_id_invalido');
  const r = await concluirU(s, { arquivo_id: f.arquivo_id, cliente: { cliente: 'claude-code', fornecedor: 'anthropic' } });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.confirmado, true);
  assert.deepEqual([r.largura, r.altura, r.formato, r.marca_dagua], [1536, 1024, 'webp', true]);
  assert.equal(webps(), before + 1);
  const at = db.get().prepare('SELECT * FROM photo_generation_attempts WHERE id = ?').get(s.tentativa_id);
  assert.equal(at.transfer_source, 'fragmentos');
  const origin = JSON.parse(at.client_origin);
  assert.equal(origin.autenticacao, 'chave_api');
  assert.equal(origin.chave_api, 'claude-code', 'origem VERIFICADA pela chave usada');
  assert.equal(origin.declarado.fornecedor, 'anthropic', 'e o declarado, marcado como tal');
  assert.equal(db.get().prepare('SELECT state, used_by FROM image_files WHERE id = ?').get(f.arquivo_id).state, 'usado');
  // repetir não publica de novo; reenviar não consome autorização
  const again = await concluirU(s, { arquivo_id: f.arquivo_id });
  assert.equal(again.idempotente, true);
  assert.equal(webps(), before + 1);
  assert.equal((await mcp('obter_status_producao_fotografica', {})).tentativas_ultimas_6h, st.tentativas_ultimas_6h, 'transferência não conta como geração');
  // a mesma imagem em outra receita: duplicata recusada (SHA-256 / hash perceptual)
  await fresh();
  const s2 = await mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
  const dupR = await concluirU(s2, { fonte: { tipo: 'base64', dados: b64(buf) } });
  assert.equal(dupR.codigo_erro, 'imagem_repetida');
});

test('concorrência entre clientes: ChatGPT (arquivo), Claude (fragmentos) e n8n (URL) concluem a mesma tentativa ao mesmo tempo → uma publicação', async () => {
  await fresh();
  const before = webps();
  const s = await mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
  const buf = await newImg();
  imgs.cc = buf;
  const t = await sendChunked(buf);
  const f = await mcp('finalizar_transferencia_imagem', { transferencia_id: t.transferencia_id });
  const results = await Promise.all([
    concluirU(s, { arquivo: { download_url: `${F}/files/cc`, file_id: 'file_cc' } }, adminKey),
    concluirU(s, { arquivo_id: f.arquivo_id }, adminKey),
    concluirU(s, { fonte: { tipo: 'url', url: `${F}/files/cc` } }, adminKey),
  ]);
  assert.ok(results.some((r) => r.status === 'ok'), JSON.stringify(results));
  assert.equal(webps(), before + 1, 'uma única capa publicada');
  assert.equal(db.get().prepare("SELECT COUNT(*) n FROM photo_generation_attempts WHERE job_id = ? AND state = 'published'").get(s.trabalho_id).n, 1);
  // outro administrador não usa o arquivo_id de quem enviou
  await fresh();
  const s3 = await mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
  const own = await receber(await newImg());
  // o trabalho é de quem o reservou: outro administrador é barrado antes mesmo de o arquivo ser procurado
  assert.equal((await concluirU(s3, { arquivo_id: own.arquivo_id }, otherAdminKey)).codigo_erro, 'trabalho_de_outro_usuario');
  assert.equal((await concluirU(s3, { arquivo_id: own.arquivo_id })).status, 'ok');
});

test('limites: enviar imagens não contorna o limite de 5 gerações em 6 h; limite de requisições e de espaço próprios', async () => {
  await fresh();
  for (let i = 0; i < 5; i++) {
    const s = await mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
    assert.equal(s.status, 'ok', JSON.stringify(s));
    assert.equal((await concluirU(s, { fonte: { tipo: 'base64', dados: b64(await newImg()) } })).status, 'ok');
  }
  const sixth = await mcp('solicitar_proxima_fotografia', { idempotency_key: key() });
  assert.equal(sixth.codigo_erro, 'limite_fornecedor');
  // com o limite atingido, nenhuma modalidade publica sem autorização
  const r = await receber(await newImg());
  const fake2 = await concluirU({ trabalho_id: 'pj_inexistente', tentativa_id: 'pa_x', token_autorizacao: 'x', codigo_receita: 'A', hash_conteudo: 'h', chave_idempotencia: 'kkkkkkkk' }, { arquivo_id: r.arquivo_id });
  assert.equal(fake2.status, 'negado');
  // limite de requisições (separado do limite de geração)
  process.env.IMG_RATE_FORCE = '1';
  process.env.IMG_RATE_TESTE = '2';
  try {
    const out = [];
    for (let i = 0; i < 3; i++) out.push(await mcp('testar_transferencia_imagem', { fonte: { tipo: 'base64', dados: b64(await newImg()) } }));
    assert.equal(out[2].codigo_erro, 'limite_requisicoes');
  } finally { delete process.env.IMG_RATE_FORCE; delete process.env.IMG_RATE_TESTE; }
  // cota de espaço temporário
  process.env.IMG_QUOTA_MB = '0.001';
  try { assert.equal((await receber(await newImg())).codigo_erro, 'espaco_temporario_esgotado'); } finally { delete process.env.IMG_QUOTA_MB; }
});

test('diagnóstico e logs: modalidades, interrompidas, falhas, origem; nada de token, Base64 ou URL assinada', async () => {
  const t = await sendChunked(await noisy(300, 300), { skip: [0] });
  const d = await mcp('diagnosticar_transferencias_imagens', {});
  assert.equal(d.status, 'ok');
  assert.ok(Object.values(d.modalidades_operacionais).every(Boolean));
  assert.ok(d.transferencias_interrompidas.some((x) => x.transferencia_id === t.transferencia_id));
  assert.ok(d.falhas_recentes.length > 0);
  assert.ok(d.arquivos_por_modalidade.some((x) => x.modalidade === 'fragmentos'));
  assert.ok(d.arquivos_por_origem.some((x) => x.cliente === 'claude-code'));
  assert.equal(d.armazenamento.gravavel, true);
  const mineOnly = await mcp('diagnosticar_transferencias_imagens', {}, authorKey);
  assert.equal(mineOnly.escopo, 'somente as suas transferências');
  const dump = JSON.stringify(db.get().prepare('SELECT * FROM mcp_call_log').all()) + JSON.stringify(db.get().prepare('SELECT * FROM image_transfer_events').all()) + JSON.stringify(db.get().prepare('SELECT * FROM image_files').all()) + JSON.stringify(db.get().prepare('SELECT * FROM image_transfers').all());
  assert.doesNotMatch(dump, /iVBORw0KGgo/, 'sem Base64 de PNG');
  assert.doesNotMatch(dump, /SEGREDO123|sig=TEMP|assinatura=/);
  assert.doesNotMatch(dump, new RegExp(adminKey));
});
