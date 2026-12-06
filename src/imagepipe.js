'use strict';
/**
 * Processamento central de imagens recebidas por automação (ChatGPT via MCP e afins):
 *  - redimensiona para caber em imgTargetWidth × imgTargetHeight (padrão 1536 × 1024), sem deformar nem ampliar;
 *  - aplica a marca-d'água do site (configurável no painel), uma única vez;
 *  - converte para WebP (qualidade configurável, padrão 85), sem metadados (EXIF/GPS);
 *  - calcula SHA-256 (original e final) e um hash perceptual (dHash 64 bits) para achar duplicidades;
 *  - grava em uploads/ e registra em uploads + media_files (miniaturas responsivas pelo /img, como as demais fotos).
 * A marca-d'água dificulta a reutilização indevida, mas não impede cópias (não prometemos isso).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config');
const db = require('./db');
const settings = require('./settings');
const u = require('./util');

let sharp = null;
try { require('./images'); sharp = require('sharp'); } catch { /* sem sharp */ }

const MAX_PIXELS = 50e6;
const LOGO_SVG_FILE = () => path.join(config.dataDir, 'watermark-logo.svg');

// Marca padrão: chapéu de cozinheiro + "JF" (sem endereço de site). Branca com contorno escuro suave para
// aparecer em fundos claros e escuros; a opacidade baixa vem das configurações.
const DEFAULT_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -24 400 330">
  <g fill="#fff" stroke="#1d1a17" stroke-width="6" stroke-linejoin="round">
    <path d="M110 150c-38 0-62-26-62-58 0-34 28-58 62-56 12-30 46-50 90-50s78 20 90 50c34-2 62 22 62 56 0 32-24 58-62 58v42H110z"/>
    <rect x="110" y="200" width="180" height="34" rx="8"/>
  </g>
  <text x="200" y="292" text-anchor="middle" font-family="Playfair Display, Georgia, serif" font-weight="700" font-size="74" fill="#fff" stroke="#1d1a17" stroke-width="5" paint-order="stroke">JF</text>
</svg>`;

/** Remove tudo que pode executar ou buscar coisas de fora (scripts, eventos, links externos, foreignObject). */
function sanitizeSvg(svg) {
  let s = String(svg || '');
  if (!/<svg[\s>]/i.test(s) || s.length > 200000) throw Object.assign(new Error('SVG inválido ou grande demais (máx. 200 KB)'), { status: 400 });
  s = s.replace(/<\?xml[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->/gi, '')
    .replace(/<(script|foreignObject|iframe|object|embed|audio|video|style)[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(script|foreignObject|iframe|object|embed|audio|video|style)\b[^>]*\/?>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(xlink:)?href\s*=\s*("(?!#)[^"]*"|'(?!#)[^']*')/gi, '')
    .replace(/url\(\s*['"]?(?!#)[^)]*\)/gi, 'none');
  return s;
}

function logoSvgOrPng() {
  const s = settings.all();
  if (s.imgWatermarkLogo === 'svg') {
    try { return { svg: fs.readFileSync(LOGO_SVG_FILE(), 'utf8') }; } catch { /* volta ao padrão */ }
  } else if (/^\/uploads\/[\w.-]+\.(png|webp)$/.test(s.imgWatermarkLogo || '')) {
    const f = path.join(config.uploadsDir, path.basename(s.imgWatermarkLogo));
    if (fs.existsSync(f)) return { file: f };
  }
  return { svg: DEFAULT_LOGO };
}

/** Camada(s) da marca-d'água para uma imagem de w × h, conforme as configurações. */
async function watermarkLayers(w, h, opts = {}) {
  const s = { ...settings.all(), ...opts };
  const opacity = Math.max(0.01, Math.min(1, Number(s.imgWatermarkOpacity) / 100));
  const logoW = Math.max(24, Math.round(w * (Number(s.imgWatermarkScale) / 100)));
  const src = logoSvgOrPng();
  let logo = src.svg ? sharp(Buffer.from(src.svg), { density: 300 }) : sharp(src.file, { limitInputPixels: 25e6 });
  logo = await logo.resize({ width: logoW, fit: 'inside' }).ensureAlpha().png().toBuffer();
  // aplica a opacidade multiplicando o canal alfa
  const meta = await sharp(logo).metadata();
  const faded = await sharp(logo).composite([{ input: Buffer.from([255, 255, 255, Math.round(255 * opacity)]), raw: { width: 1, height: 1, channels: 4 }, tile: true, blend: 'dest-in' }]).png().toBuffer();
  const layers = [];
  const margin = Math.round(w * (Number(s.imgWatermarkMargin) / 100));
  const pos = {
    center: [Math.round((w - meta.width) / 2), Math.round((h - meta.height) / 2)],
    'bottom-right': [w - meta.width - margin, h - meta.height - margin],
    'bottom-left': [margin, h - meta.height - margin],
    'top-right': [w - meta.width - margin, margin],
    'top-left': [margin, margin],
  }[s.imgWatermarkPosition] || [Math.round((w - meta.width) / 2), Math.round((h - meta.height) / 2)];
  if (s.imgWatermarkDiagonal) {
    // linhas diagonais discretas (mais fracas que a marca principal)
    const a = Math.max(0.02, opacity * 0.45);
    const step = Math.round(Math.max(w, h) / 7);
    let lines = '';
    for (let x = -h; x < w + h; x += step) lines += `<line x1="${x}" y1="${h}" x2="${x + h}" y2="0" stroke="#fff" stroke-opacity="${a}" stroke-width="${Math.max(1, Math.round(w / 700))}"/>`;
    layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${lines}</svg>`), top: 0, left: 0 });
  }
  layers.push({ input: faded, left: Math.max(0, pos[0]), top: Math.max(0, pos[1]) });
  return layers;
}

/** dHash 64 bits (hex): imagens parecidas têm poucos bits diferentes. */
async function phash(buffer) {
  const { data } = await sharp(buffer, { limitInputPixels: MAX_PIXELS }).grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  let bits = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += data[y * 9 + x] > data[y * 9 + x + 1] ? '1' : '0';
  return BigInt(`0b${bits}`).toString(16).padStart(16, '0');
}
function hamming(a, b) {
  if (!a || !b) return 64;
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

/** Converte (e marca) uma imagem. Não grava. */
async function processImage(buffer, { watermark = true } = {}) {
  if (!sharp) throw Object.assign(new Error('Processamento de imagens indisponível neste servidor'), { status: 503 });
  const s = settings.all();
  const sha256Original = crypto.createHash('sha256').update(buffer).digest('hex');
  // Imagem que já saiu do Chef (já marcada): não marca de novo
  const already = db.get().prepare('SELECT 1 FROM media_files WHERE sha256_final = ? AND watermarked = 1').get(sha256Original);
  const applyMark = watermark && s.imgWatermark && !already;
  let img = sharp(buffer, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate()
    .resize({ width: s.imgTargetWidth, height: s.imgTargetHeight, fit: 'inside', withoutEnlargement: true });
  const base = await img.toBuffer({ resolveWithObject: true });
  img = sharp(base.data);
  if (applyMark) img = img.composite(await watermarkLayers(base.info.width, base.info.height));
  const out = await img.webp({ quality: s.imgQuality, effort: 5, smartSubsample: true }).toBuffer({ resolveWithObject: true });
  return {
    buffer: out.data, width: out.info.width, height: out.info.height, size: out.data.length,
    sha256Original, sha256Final: crypto.createHash('sha256').update(out.data).digest('hex'),
    phash: await phash(buffer), watermarked: !!applyMark || !!already,
  };
}

/** Grava o resultado em uploads/ e registra (uploads + media_files). */
function store(p, { userId = null, source = 'mcp', name = 'imagem' } = {}) {
  const file = `${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}.webp`;
  const full = path.join(config.uploadsDir, file);
  fs.writeFileSync(`${full}.part`, p.buffer);
  fs.renameSync(`${full}.part`, full);
  const d = db.get();
  d.prepare('INSERT INTO uploads (filename, mime, size, original_name, user_id) VALUES (?, ?, ?, ?, ?)').run(file, 'image/webp', p.size, `${source}: ${String(name).slice(0, 150)}`, userId);
  const info = d.prepare('INSERT INTO media_files (url, sha256_original, sha256_final, phash, width, height, size, watermarked, source, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(`/uploads/${file}`, p.sha256Original, p.sha256Final, p.phash, p.width, p.height, p.size, p.watermarked ? 1 : 0, source, userId);
  require('./images').warm(file); // miniaturas responsivas (AVIF/WebP) em segundo plano
  return { id: Number(info.lastInsertRowid), url: `/uploads/${file}` };
}

/** Duplicidades: mesmo arquivo (SHA-256) e imagens visualmente parecidas (dHash), com a receita onde estão. */
function duplicates(p, { excludeRecipeId = null } = {}) {
  const d = db.get();
  const exact = d.prepare(`SELECT m.id, m.url, m.recipe_id, m.usage, r.code, r.title FROM media_files m LEFT JOIN recipes r ON r.id = m.recipe_id
    WHERE (m.sha256_original = ? OR m.sha256_final = ?) ORDER BY m.id DESC LIMIT 20`).all(p.sha256Original, p.sha256Original);
  const similar = [];
  for (const m of d.prepare("SELECT m.id, m.url, m.recipe_id, m.phash, r.code, r.title FROM media_files m LEFT JOIN recipes r ON r.id = m.recipe_id WHERE m.phash != '' ORDER BY m.id DESC LIMIT 5000").all()) {
    if (m.recipe_id && m.recipe_id === excludeRecipeId) continue;
    const dist = hamming(p.phash, m.phash);
    if (dist <= 6 && !exact.some((e) => e.id === m.id)) similar.push({ id: m.id, url: m.url, recipe_id: m.recipe_id, code: m.code, title: m.title, distance: dist });
  }
  return { exact: exact.filter((e) => !excludeRecipeId || e.recipe_id !== excludeRecipeId), similar: similar.slice(0, 10) };
}

/** Prévia da marca-d'água sobre uma "foto" de exemplo (ou sobre uma imagem do site). */
async function preview(opts = {}) {
  const s = { ...settings.all(), ...opts };
  const w = 1536;
  const h = 1024;
  const bg = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><radialGradient id="g" cx=".5" cy=".55" r=".7"><stop offset="0" stop-color="#f3d9b1"/><stop offset=".45" stop-color="#c8743a"/><stop offset="1" stop-color="#3b2416"/></radialGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><ellipse cx="${w / 2}" cy="${h * 0.56}" rx="${w * 0.32}" ry="${h * 0.3}" fill="#f7f1e8"/><ellipse cx="${w / 2}" cy="${h * 0.54}" rx="${w * 0.22}" ry="${h * 0.19}" fill="#8b3a1e"/><ellipse cx="${w * 0.47}" cy="${h * 0.5}" rx="${w * 0.08}" ry="${h * 0.06}" fill="#d9a066"/></svg>`)).png().toBuffer();
  let img = sharp(bg);
  if (s.imgWatermark !== false) img = img.composite(await watermarkLayers(w, h, opts));
  return img.webp({ quality: s.imgQuality }).toBuffer();
}

function saveLogoSvg(svg) {
  fs.writeFileSync(LOGO_SVG_FILE(), sanitizeSvg(svg), { mode: 0o640 });
  settings.update({ imgWatermarkLogo: 'svg' });
}
function resetLogo() {
  fs.rmSync(LOGO_SVG_FILE(), { force: true });
  settings.update({ imgWatermarkLogo: '' });
}

module.exports = { watermarkLayers, MAX_PIXELS, processImage, store, duplicates, preview, phash, hamming, sanitizeSvg, saveLogoSvg, resetLogo, DEFAULT_LOGO, slugNorm: (x) => u.stripAccents(String(x || '')).toLowerCase() };
