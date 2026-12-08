'use strict';
/**
 * Arquivos nativos do ChatGPT (openai/fileParams) — testes AUTOMATIZADOS do servidor.
 * Um servidor local faz o papel da URL temporária do ChatGPT. O teste decisivo (imagem gerada de verdade
 * no ChatGPT) só pode ser feito dentro do ChatGPT; ver docs no README.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chef-mcpf-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.UPLOADS_DIR = path.join(tmp, 'uploads');
process.env.RATE_LIMIT = 'off';
process.env.IMPORT_ALLOW_PRIVATE = '1';

const db = require('../src/db');
const auth = require('../src/auth');
const { createApp } = require('../src/app');

let server;
let fake;
let base;
let F;
let key;
let png;
let bomb;
let id = 0;

async function rpc(method, params, k = key) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  return res.json();
}
const testFile = async (arquivo) => (await rpc('tools/call', { name: 'testar_recebimento_arquivo', arguments: { arquivo } })).result;

test.before(async () => {
  png = await sharp({ create: { width: 1536, height: 1024, channels: 3, background: '#d2691e' } }).png().toBuffer();
  bomb = await sharp({ create: { width: 9000, height: 9000, channels: 3, background: '#fff' } }).png({ compressionLevel: 9 }).toBuffer();
  fake = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/files/ok.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(png); }
    if (u.pathname === '/files/expired.png') { res.writeHead(403, { 'content-type': 'application/xml' }); return res.end('<Error>AuthenticationFailed</Error>'); }
    if (u.pathname === '/files/text.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end('isto não é uma imagem, é texto'); }
    if (u.pathname === '/files/bomb.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(bomb); }
    if (u.pathname === '/files/huge.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.write(png.subarray(0, 16)); return res.end(Buffer.alloc(21 * 1024 * 1024)); }
    if (u.pathname === '/redir') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }); return res.end(); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  F = `http://127.0.0.1:${fake.address().port}`;
  db.open(':memory:');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  key = auth.createApiKey(auth.createUser({ email: 'adm@exemplo.com', name: 'Adm', password: `Pw-${crypto.randomBytes(8).toString('hex')}`, role: 'admin' }), 'c').key;
});
test.after(() => { server.close(); fake.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* variante de cache gravada em segundo plano: sobra só o diretório temporário */ } });

test('T01: tools/list devolve _meta["openai/fileParams"] e o esquema exigido pela OpenAI', async () => {
  const tools = (await rpc('tools/list', {})).result.tools;
  const t = tools.find((x) => x.name === 'testar_recebimento_arquivo');
  assert.ok(t, 'ferramenta listada');
  assert.deepEqual(t._meta, { 'openai/fileParams': ['arquivo'] });
  assert.deepEqual(t.inputSchema.required, ['arquivo']);
  assert.equal(t.inputSchema.properties.arquivo.$ref, '#/$defs/OpenAIFile');
  const f = t.inputSchema.$defs.OpenAIFile;
  assert.deepEqual(Object.keys(f.properties).sort(), ['download_url', 'file_id', 'file_name', 'mime_type'], 'declara as 4 propriedades');
  assert.deepEqual(f.required, ['download_url', 'file_id'], 'só download_url e file_id obrigatórias');
  assert.equal(f.additionalProperties, false);
  assert.equal(t.annotations.readOnlyHint, true);
  // as outras ferramentas não ganham fileParams por engano
  // só as ferramentas de arquivo nativo declaram fileParams (as demais continuam com link/base64)
  assert.deepEqual(tools.filter((x) => x._meta?.['openai/fileParams']).map((x) => x.name).sort(), ['adicionar_foto_galeria_arquivo', 'concluir_fotografia', 'concluir_fotografia_universal', 'definir_capa_arquivo', 'definir_capas_lote', 'definir_foto_passo_arquivo', 'entregar_fotografia', 'enviar_arquivo_nativo', 'publicar_fotografia_validada', 'receber_imagem_universal', 'testar_recebimento_arquivo', 'testar_transferencia_imagem']);
});

test('T05/T07: baixa a URL temporária válida e informa tipo real, tamanho, dimensões e SHA-256; nada é gravado', async () => {
  const before = fs.readdirSync(process.env.UPLOADS_DIR).length;
  const r = await testFile({ download_url: `${F}/files/ok.png?sig=SEGREDO123`, file_id: 'file_abc123', file_name: 'capa.png' });
  assert.equal(r.isError, false);
  const d = r.structuredContent;
  assert.equal(d.status, 'ok');
  assert.equal(d.mime_type, 'image/png');
  assert.equal(d.tamanho_bytes, png.length);
  assert.deepEqual([d.largura, d.altura], [1536, 1024]);
  assert.equal(d.sha256, crypto.createHash('sha256').update(png).digest('hex'));
  assert.equal(d.nome, 'capa.png');
  assert.match(d.origem, /openai\/fileParams via 127\.0\.0\.1:\d+/);
  assert.ok(Number.isInteger(d.tempo_ms));
  assert.equal(fs.readdirSync(process.env.UPLOADS_DIR).length, before, 'arquivo de teste não fica guardado');
  // sem mime_type/file_name (o ChatGPT pode omitir) também funciona
  assert.equal((await testFile({ download_url: `${F}/files/ok.png`, file_id: 'file_x' })).structuredContent.status, 'ok');
  // a URL assinada não vai para a auditoria nem para a resposta
  const audit = JSON.stringify(db.get().prepare('SELECT * FROM audit_log').all());
  assert.doesNotMatch(audit, /SEGREDO123/);
  assert.doesNotMatch(JSON.stringify(r), /SEGREDO123/);
  assert.match(audit, /mcp\.arquivo\.teste/);
});

test('T06/T15: URL expirada, conteúdo falso, imagem-bomba, arquivo gigante e redirecionamento interno são recusados', async () => {
  const exp = await testFile({ download_url: `${F}/files/expired.png?sig=x`, file_id: 'f1' });
  assert.equal(exp.isError, true);
  assert.equal(exp.structuredContent.codigo, 410);
  assert.match(exp.structuredContent.erro, /expirou/);
  const txt = await testFile({ download_url: `${F}/files/text.png`, file_id: 'f2' });
  assert.match(txt.structuredContent.erro, /não é uma imagem/);
  const b = await testFile({ download_url: `${F}/files/bomb.png`, file_id: 'f3' });
  assert.match(b.structuredContent.erro, /megapixels/);
  const huge = await testFile({ download_url: `${F}/files/huge.png`, file_id: 'f4' });
  assert.equal(huge.structuredContent.codigo, 413);
  assert.equal((await testFile({ download_url: 'ftp://exemplo.com/a.png', file_id: 'f5' })).structuredContent.status, 'erro');
  assert.equal((await testFile({ file_id: 'f6' })).isError, true, 'sem download_url');
  // fora do modo de teste: só https e nada de endereços internos (proteção SSRF do importador)
  process.env.IMPORT_ALLOW_PRIVATE = '0';
  try {
    assert.match((await testFile({ download_url: `${F}/files/ok.png`, file_id: 'f7' })).structuredContent.erro, /https/);
    assert.match((await testFile({ download_url: 'https://127.0.0.1/files/ok.png', file_id: 'f8' })).structuredContent.erro, /não permitido/);
  } finally { process.env.IMPORT_ALLOW_PRIVATE = '1'; }
  const redir = await testFile({ download_url: `${F}/redir`, file_id: 'f9' });
  assert.equal(redir.structuredContent.status, 'erro');
});
