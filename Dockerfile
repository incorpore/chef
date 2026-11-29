# syntax=docker/dockerfile:1
# Imagem do Chef — multi-arquitetura (amd64 e arm64), pronta para ZimaOS/CasaOS, Unraid, Synology e afins.

# 1) Dependências de produção, instaladas na arquitetura da máquina que constrói ($BUILDPLATFORM) já no
#    formato da arquitetura de destino (--cpu/--os/--libc). Assim o npm nunca roda dentro do emulador
#    (QEMU), que quebra com "Illegal instruction" em algumas versões do Node. Nenhuma dependência compila
#    código: o sharp vem pronto para linux-musl x64/arm64.
FROM --platform=$BUILDPLATFORM node:22-alpine AS deps
ARG TARGETARCH
WORKDIR /app
COPY package.json package-lock.json ./
RUN CPU=$(case "$TARGETARCH" in arm64) echo arm64;; *) echo x64;; esac) \
 && npm ci --omit=dev --no-audit --no-fund --os=linux --libc=musl --cpu="$CPU" \
 && npm cache clean --force \
 && mkdir -p /out/data /out/uploads

# 2) Imagem final, enxuta
FROM node:22-alpine
LABEL org.opencontainers.image.title="Chef" \
      org.opencontainers.image.description="Blog de receitas PWA com modo cozinha, busca por código, API, AdSense e afiliados Amazon" \
      org.opencontainers.image.source="https://github.com/incorpore/chef" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    UPLOADS_DIR=/app/uploads \
    PUID=1000 \
    PGID=1000 \
    TZ=America/Sao_Paulo

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json server.js ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY assets ./assets
# Pastas de dados do usuário "node" (sem RUN: nada executa no emulador ao gerar a versão arm64)
COPY --from=deps --chown=node:node /out/ /app/

# Banco de dados (data) e fotos/vídeos (uploads) ficam fora do container
VOLUME ["/app/data", "/app/uploads"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# O Node encerra de forma limpa ao receber SIGTERM (docker stop): fecha o servidor e o banco
STOPSIGNAL SIGTERM
CMD ["node", "--disable-warning=ExperimentalWarning", "scripts/docker-start.js"]
