'use strict';
/**
 * Arquivos nativos do ChatGPT no MCP ("openai/fileParams").
 *
 * Pela documentação do Apps SDK (developers.openai.com/plugins/reference → "Define file inputs"):
 *  - o descritor da ferramenta lista em _meta["openai/fileParams"] os campos de NÍVEL SUPERIOR que são arquivos;
 *  - cada campo é um objeto de arquivo (ou lista deles) que declara as 4 propriedades download_url, file_id,
 *    mime_type, file_name e exige só download_url e file_id;
 *  - na chamada, o ChatGPT manda { download_url, file_id, mime_type?, file_name? } (snake_case).
 * A documentação não diz se imagens GERADAS na conversa podem ser passadas assim — isso é o que
 * "testar_recebimento_arquivo" serve para comprovar na prática, antes das demais ferramentas.
 *
 * Segurança: download_url é baixada na hora, só por https, com a proteção SSRF do importador (bloqueia IPs
 * internos e revalida cada redirecionamento), limite de tamanho durante o download, tempo máximo, assinatura
 * real do arquivo e limite de pixels (contra "decompression bombs"). A URL temporária nunca é gravada nem
 * registrada em log: só o domínio de origem.
 */
const crypto = require('node:crypto');
const sec = require('./security');

const MAX_MB = 20;
const maxMb = () => Number(require('./settings').all().imgMaxInputMb) || MAX_MB;
const MAX_PIXELS = 50e6; // 50 megapixels
const IMAGE_MIME = /^image\/(jpeg|png|webp|gif|avif)$/;

/** Esquema do objeto de arquivo exigido pela OpenAI (as 4 propriedades; só download_url e file_id obrigatórias). */
const OPENAI_FILE = {
  type: 'object',
  properties: {
    download_url: { type: 'string', description: 'URL temporária do arquivo (fornecida pelo ChatGPT)' },
    file_id: { type: 'string', description: 'Identificador do arquivo no ChatGPT' },
    mime_type: { type: 'string', description: 'Tipo do arquivo (opcional)' },
    file_name: { type: 'string', description: 'Nome do arquivo (opcional)' },
  },
  required: ['download_url', 'file_id'],
  additionalProperties: false,
};

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const safeName = (s) => String(s || '').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
const hostOf = (url) => { try { return new URL(url).host; } catch { return ''; } };

/**
 * Baixa e valida o arquivo recebido do ChatGPT. Não grava nada.
 * Devolve { buffer, mime, size, width, height, sha256, name, host }.
 */
async function receive(file) {
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw bad('Arquivo não recebido (esperado o objeto de arquivo do ChatGPT com download_url e file_id)');
  const url = String(file.download_url || '');
  if (!url || !file.file_id) throw bad('O objeto de arquivo precisa de download_url e file_id');
  let parsed;
  try { parsed = new URL(url); } catch { throw bad('download_url inválida'); }
  const testMode = process.env.IMPORT_ALLOW_PRIVATE === '1'; // testes automatizados usam um servidor local em http
  if (parsed.protocol !== 'https:' && !(testMode && parsed.protocol === 'http:')) throw bad('download_url precisa ser https');
  const { fetchLimited } = require('./importer');
  let r;
  try {
    r = await fetchLimited(url, { accept: 'image/*,*/*;q=0.5', maxBytes: maxMb() * 1024 * 1024 });
  } catch (e) {
    // Não repassa a URL assinada; explica o motivo provável
    const m = String(e.message || '');
    if (/erro (403|404|410)/.test(m)) throw bad('A URL temporária do arquivo expirou ou não é mais válida. Peça ao ChatGPT para enviar o arquivo de novo.', 410);
    if (/grande demais/.test(m)) throw bad(`Arquivo maior que ${maxMb()} MB`, 413);
    if (/demorou/.test(m)) throw bad('O download do arquivo demorou demais', 504);
    if (/não permitido/i.test(m)) throw bad('Endereço de download não permitido', 400);
    throw bad(`Não foi possível baixar o arquivo (${m.slice(0, 120)})`, 502);
  }
  const buffer = r.buffer;
  const mime = sec.sniffMime(buffer.subarray(0, 16));
  if (!mime || !IMAGE_MIME.test(mime)) throw bad(`O arquivo não é uma imagem válida (conteúdo real: ${mime || 'desconhecido'}; aceito: JPG, PNG, WebP, GIF, AVIF)`, 415);
  const sharp = require('sharp');
  let meta;
  try {
    meta = await sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).metadata();
  } catch (e) {
    throw bad(/pixel limit/i.test(e.message) ? `Imagem grande demais (máx. ${MAX_PIXELS / 1e6} megapixels)` : 'A imagem está corrompida ou não pôde ser lida', 415);
  }
  if (!meta.width || !meta.height) throw bad('Não foi possível ler as dimensões da imagem', 415);
  return {
    buffer, mime, size: buffer.length, width: meta.width, height: meta.height,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    name: safeName(file.file_name) || `${String(file.file_id).slice(0, 40)}.${mime.split('/')[1]}`,
    declaredMime: file.mime_type ? String(file.mime_type).slice(0, 60) : null,
    host: hostOf(r.finalUrl || url),
  };
}

const TOOLS = [
  ['testar_recebimento_arquivo', 'user', 'Testar recebimento de arquivo do ChatGPT',
    'Diagnóstico: recebe uma imagem do ChatGPT (anexada, gerada na conversa ou da biblioteca) pelo mecanismo nativo de arquivos, baixa e valida, e informa nome, tipo, tamanho, dimensões e SHA-256. Não altera nenhuma receita e não guarda o arquivo.',
    { type: 'object', $defs: { OpenAIFile: OPENAI_FILE }, properties: { arquivo: { $ref: '#/$defs/OpenAIFile' } }, required: ['arquivo'] },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (a, call, ctx) => {
      const t0 = Date.now();
      try {
        const f = await receive(a.arquivo);
        ctx?.audit?.('mcp.arquivo.teste', `${f.host} ${f.sha256.slice(0, 16)} ${f.width}x${f.height}`);
        return {
          status: 'ok', nome: f.name, mime_type: f.mime, mime_type_informado: f.declaredMime, tamanho_bytes: f.size,
          largura: f.width, altura: f.height, sha256: f.sha256, file_id: String(a.arquivo.file_id).slice(0, 80),
          origem: `openai/fileParams via ${f.host || 'desconhecido'}`, tempo_ms: Date.now() - t0,
          observacao: 'Arquivo validado e descartado (nada foi gravado).',
        };
      } catch (e) {
        if (!e.status || e.status >= 500) ctx?.audit?.('mcp.arquivo.teste.falha', String(e.message).slice(0, 120));
        return { status: 'erro', erro: e.message, codigo: e.status || 500, tempo_ms: Date.now() - t0, file_id: a?.arquivo?.file_id ? String(a.arquivo.file_id).slice(0, 80) : null };
      }
    },
    { meta: { 'openai/fileParams': ['arquivo'] }, structured: true }],
];

module.exports = { TOOLS, receive, OPENAI_FILE, MAX_MB };
// Ferramentas que gravam imagens (capa, galeria, passo, lotes): usam o mesmo receive() validado acima
TOOLS.push(...require('./mcp-images').TOOLS);
