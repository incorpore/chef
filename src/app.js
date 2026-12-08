'use strict';
const express = require('express');
const compression = require('compression');
const path = require('node:path');
const config = require('./config');
const auth = require('./auth');
const sec = require('./security');
const ctx = require('./context');
const pages = require('./views/pages');

function createApp() {
  const app = express();
  // Só confia em X-Forwarded-For se houver proxy de verdade na frente (senão o IP pode ser forjado
  // para burlar os limites de tentativas). Atrás de Nginx/Caddy/Cloudflare: TRUST_PROXY=1
  app.set('trust proxy', Number(process.env.TRUST_PROXY || 0));
  app.disable('x-powered-by');
  app.set('etag', 'strong');
  app.set('query parser', 'simple'); // evita objetos aninhados vindos da URL (?a[b]=c)

  // Verificação de saúde (Docker HEALTHCHECK / ZimaOS): responde rápido e confere o banco
  app.get('/healthz', (req, res) => {
    try {
      require('./db').get().prepare('SELECT 1').get();
      res.set('Cache-Control', 'no-store').json({ ok: true, version: require('../package.json').version, uptime: Math.round(process.uptime()) });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  app.use(sec.headers);
  app.use(compression({ threshold: 1024 }));

  // URLs canônicas: sem barra no final (evita conteúdo duplicado no Google)
  app.use((req, res, next) => {
    if (req.method === 'GET' && req.path.length > 1 && req.path.endsWith('/') && !req.path.startsWith('/api/')) {
      const q = req.originalUrl.slice(req.path.length);
      return res.redirect(301, req.path.replace(/\/+$/, '') + q);
    }
    next();
  });

  // Arquivos sensíveis nunca são servidos, mesmo se forem parar por engano em uma pasta pública
  app.use((req, res, next) => {
    if (/(^|\/)\.(?!well-known)|\.(env|db|sqlite|sqlite3|db-wal|db-shm|log|bak|pem|key)$/i.test(req.path) || /\/(data|node_modules|src|test|scripts)\//.test(req.path)) {
      return res.status(404).type('text/plain').send('Não encontrado');
    }
    next();
  });

  // O service worker precisa ser servido da raiz para controlar todo o site
  app.get('/sw.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Service-Worker-Allowed', '/');
    res.sendFile(path.join(config.root, 'public', 'sw.js'));
  });
  app.use(express.static(path.join(config.root, 'public'), { maxAge: config.isProd ? '7d' : 0, index: false, dotfiles: 'deny', redirect: false }));
  // Fotos redimensionadas sob demanda: /img/640/arquivo.jpg → AVIF (se o navegador aceitar) ou WebP; ?f=jpg força JPEG
  app.get('/img/:w/:file', async (req, res, next) => {
    try {
      const images = require('./images');
      const width = Number(req.params.w);
      const forced = req.query.f === 'jpg';
      const format = forced ? 'jpeg' : /image\/avif/.test(req.get('accept') || '') ? 'avif' : 'webp';
      const file = await images.variant(req.params.file, width, format);
      if (!file) return res.redirect(302, `/uploads/${encodeURIComponent(req.params.file)}`); // sem versão: entrega o original (ou 404 lá)
      if (!forced) res.setHeader('Vary', 'Accept');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.type(format === 'jpeg' ? 'image/jpeg' : `image/${format}`);
      res.sendFile(file, { dotfiles: 'allow' });
    } catch (e) { next(e); }
  });
  app.use('/uploads', express.static(config.uploadsDir, {
    maxAge: '30d', immutable: true, index: false, dotfiles: 'deny', redirect: false, fallthrough: false,
    setHeaders: (res, file) => {
      // Somente imagens e vídeos; qualquer outra coisa é baixada como arquivo, nunca exibida
      if (!/\.(jpe?g|png|gif|webp|avif|mp4|webm|ogv|mov)$/i.test(file)) res.setHeader('Content-Disposition', 'attachment');
    },
  }));

  // Corpo das requisições: limites de tamanho (importação em lote aceita mais)
  app.use('/api/v1/import/json', express.json({ limit: '20mb' }));
  app.use('/mcp', express.json({ limit: '30mb' })); // fotos/vídeos em base64 pelo MCP (até 20 MB)
  // Imagens em Base64 (até 20 MB → ~27 MB de JSON): recebimento universal e conclusão fotográfica
  app.use(['/api/v1/imagens/receber', '/api/v1/imagens/testar', '/api/v1/producao-fotos/concluir', '/api/v1/producao-fotos/v2/entregar', '/api/v1/producao-fotos/v2/manual'], express.json({ limit: '30mb' }));
  // Webhook de fornecedor: o corpo BRUTO é necessário para conferir a assinatura HMAC (não passa pelo JSON global)
  const isWebhook = (req) => /^\/api\/v1\/producao-fotos\/fornecedores\/[^/]+\/webhook$/.test(req.path);
  const json1mb = express.json({ limit: '1mb' });
  app.use((req, res, next) => (isWebhook(req) ? next() : json1mb(req, res, next)));
  app.use(express.urlencoded({ extended: false, limit: '100kb', parameterLimit: 100 }));
  // MCP: clientes que não deixam configurar cabeçalho (ex.: conectores do claude.ai) usam /mcp/k/<chave>
  app.use((req, res, next) => {
    const m = req.url.match(/^\/mcp\/k\/(chef_[A-Za-z0-9_-]{20,80})\/?(\?.*)?$/);
    if (m) { req.headers.authorization = `Bearer ${m[1]}`; req.url = '/mcp'; }
    next();
  });
  app.use(auth.loadUser);
  app.use(ctx.middleware);

  app.use(require('./oauth').router()); // OAuth 2.1 do MCP: /.well-known/…, /oauth/register, /oauth/authorize, /oauth/token
  app.use('/mcp', require('./mcp').router());
  // Ponte stdio → HTTP para clientes MCP locais (Claude Desktop): node mcp-stdio.js
  app.get('/mcp-stdio.js', (req, res) => res.type('text/javascript').set('Content-Disposition', 'attachment; filename="chef-mcp-stdio.js"').sendFile(require('node:path').join(config.root, 'scripts', 'mcp-stdio.js')));
  app.use('/api/v1', require('./routes/api'));
  app.use('/admin', require('./routes/admin'));
  app.use('/', require('./routes/pages'));

  app.use((req, res) => require('./linkrescue').rescue(req, res, { tipo: 'pagina' })); // redirecionamento, receita parecida ou 404 útil
  // Erro sem detalhes para o visitante; detalhes completos apenas no log do servidor
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(`[erro] ${req.method} ${req.originalUrl.split('?')[0]}`, err); // sem a query (pode ter assinaturas)
    if (req.originalUrl.startsWith('/api/') || req.originalUrl.startsWith('/uploads/')) {
      return res.status(status).json({ error: status === 404 ? 'Não encontrado' : status >= 500 ? 'Erro interno' : 'Requisição inválida' });
    }
    res.status(status).send(pages.notFound(req.user, status === 404 ? 'Página não encontrada' : status < 500 ? 'Requisição inválida' : 'Ops! Algo deu errado'));
  });
  return app;
}

module.exports = { createApp };
