# 🍳 Chef — blog de receitas moderno (PWA)

[![Imagem Docker](https://github.com/incorpore/chef/actions/workflows/docker.yml/badge.svg)](https://github.com/incorpore/chef/actions/workflows/docker.yml) · Imagem: [`ghcr.io/incorpore/chef:latest`](https://github.com/users/incorpore/packages/container/package/chef)

Site/sistema para publicar e compartilhar suas receitas, com **busca por palavra‑chave ou código**, **fotos e vídeos**, **API REST**, **importação por URL**, **anúncios**, **afiliados (Amazon, Shopee e Mercado Livre)** e um **Modo Cozinha** para acompanhar a receita passo a passo — instalável no celular como um app nativo.

## Destaques

### Uma forma diferente de mostrar a receita
- **Modo Cozinha** (tela cheia): um passo por tela, deslizar para avançar, **tela sempre acesa** (Wake Lock), letras grandes.
  - Começa com a separação dos ingredientes (*mise en place*), cada um com checkbox.
  - Em cada passo aparece **"Você vai usar"**, só com os ingredientes daquele passo, já nas quantidades ajustadas, e eles ficam destacados no texto.
  - **Timers automáticos**: o sistema encontra os tempos no texto ("asse por 40 minutos") e cria um botão de timer. Os timers ficam flutuando na tela, continuam funcionando quando você muda de página, podem ser pausados ou ganhar +1 min, e avisam com som, vibração e notificação.
  - **Leitura em voz alta** e **comandos de voz**: "próximo", "voltar", "repetir", "timer", "ingredientes", "sair".
  - O progresso fica salvo no aparelho: ao voltar, aparece "Você parou no passo 4 — Continuar", e a página inicial mostra "Continue de onde parou".
- **Linha do tempo** com as etapas de preparo, cozimento e descanso, mais **"fica pronto às 19:40"** e **"quero servir às 20:00 → comece às 18:50"**.
- **Ajuste de porções** (½×, 2×, 3× ou +/−), com frações bonitas (1 ½, ¾), e conversão de medidas caseiras para **g/ml**.
- Os passos podem ser marcados como feitos e há uma barra de progresso de leitura. Ao tocar num ingrediente dentro do passo, ele é destacado na lista.

### Busca
- Busca de texto completo (SQLite FTS5) que **ignora acentos** ("acucar" encontra "açúcar"), com autocomplete.
- **Código por receita** (ex.: `#BOLO01`, gerado automaticamente ou personalizado), com **botão de copiar** ao lado em todo lugar onde aparece: digite o código na busca, abra `/c/BOLO01`, ou use o **QR code** da receita.
- Filtros por categoria, tempo, dificuldade, tag e dieta, com ordenação.
- **"O que tem na geladeira?"**: você informa os ingredientes que tem e o sistema mostra as receitas possíveis.

### Fotos e vídeos
- Upload de várias fotos (arrastar, escolher ou colar). As imagens são **otimizadas no navegador** (WebP) antes do envio. A primeira foto vira a capa e as outras formam uma galeria com legendas. Cada passo pode ter sua própria foto.
- Vídeo enviado (MP4/WebM/MOV) ou link do **YouTube** (carregamento leve), **Vimeo**, **TikTok** ou **Instagram**.

### Importação e API
- **Importar por URL**: lê `schema.org/Recipe` (JSON‑LD, o mesmo formato que o Google usa), microdata ou, como último recurso, a estrutura da página. Pode baixar as imagens para o seu servidor e tem proteção contra SSRF.
- Formas de importar: atalho de navegador (bookmarklet), **"Compartilhar → Chef"** no celular (PWA share target) e importação em lote de JSON (backup).
- **Servidor MCP** em `/mcp` para conectar o **Claude** (claude.ai, Claude Desktop, Claude Code) e outros assistentes: buscar, criar e editar receitas, moderar comentários, ver estatísticas e oportunidades do Google em linguagem natural. Passo a passo com a sua chave em Painel → API; detalhes técnicos abaixo em "Servidor MCP".
- **API REST** `/api/v1` completa (mais de 100 endpoints): tudo o que o painel faz também funciona por integrações (n8n, Zapier, Make, scripts), usando chaves (Bearer).
  - Documentação navegável em `/api/docs`, gerada da especificação **OpenAPI 3.1** (`/api/v1/openapi.json`, que pode ser importada no Postman, Insomnia ou n8n). Endpoints agrupados por assunto, com parâmetros, corpo, permissões e respostas.
  - Leitura pública com CORS. Erros sempre como `{"error": "mensagem"}` com o código HTTP certo. Saúde em `/api/v1/health`.
  - Um teste automático garante que toda rota do servidor está documentada, que cada uma respeita a permissão documentada (público / login / admin) e que nenhuma leitura falha.

### Monetização
- **Anúncios** em 9 posições (topo, entre receitas, antes dos ingredientes, entre os passos, barra lateral, tela final do modo cozinha…), com rotação por peso, segmentação celular/desktop e contagem de impressões. Integração com **Google AdSense**, incluindo o `ads.txt` automático.
- **Afiliados (Amazon, Shopee, Mercado Livre)**: em Painel → Afiliados, **cole o link do produto** e título, foto, preço e link de afiliado são preenchidos sozinhos; é só conferir e salvar.
  - **Amazon**: o ASIN é lido do link (inclusive `amzn.to`) e a **tag de associado entra automaticamente**. Quando a Amazon bloqueia a leitura, o título vem do link e a foto do ASIN (com aviso para conferir).
  - **Shopee**: com o AppID e a Senha da Open API de afiliados (painel ou variáveis `SHOPEE_APP_ID` / `SHOPEE_SECRET`), o site gera o **link de comissão** e lê os dados pela API oficial. Há botão "Testar conexão".
  - **Mercado Livre**: cole o link gerado no painel de afiliados (`meli.la/…`); os dados vêm da página do produto. (O Mercado Livre não oferece busca pública por API, então a busca automática é só pela Shopee.)
  - **Atualização automática** de preço, disponibilidade e link a cada 6 h a 4 dias (padrão 24 h), com status e "atualizar agora" por produto.
  - **Utensílios automáticos**: o site detecta os utensílios citados no preparo ("bata no liquidificador", "forma de 25 cm", "micro-ondas"…) e mostra o produto certo na seção **"Utensílios desta receita"**. Com a Shopee configurada, busca sozinho produtos para os utensílios que faltam. Se a receita não cita utensílio, aparece a vitrine **"Para a sua cozinha"**.
  - Cliques contados em `/go/ID`, botão de compra ao lado do ingrediente (por palavra‑chave), ações em massa e aviso de afiliado.

### Funções de blog de receitas
Favoritos (funcionam offline), lista de compras que **soma ingredientes** de várias receitas, **cardápio semanal** que gera a lista de compras, conversor de medidas, avaliações com estrelas e comentários moderados (com anti‑spam), "Fiz esta receita!", receitas relacionadas, anterior/próxima, "Me surpreenda", newsletter (exporta CSV), categorias com ícone, tags, dietas, informação nutricional, dicas, história da receita, versão para impressão e compartilhamento (WhatsApp/Web Share).

### Gostei / não gostei
Botões só com ícone (👍 👎) na receita, com a contagem ao lado. Um voto por aparelho (tocar de novo desfaz), sem login e sem guardar dados pessoais; limite de votos por IP contra robôs. A busca ganhou a ordem "Mais curtidas".

### Compartilhar
- Botões de **WhatsApp, Pinterest (Rich Pins), Facebook, Telegram, X e e‑mail**, que funcionam até sem JavaScript. Os links carregam **UTM**, para você ver no Analytics de onde vieram as visitas.
- **Copiar link**, compartilhamento nativo do celular, **link curto** `/c/CODIGO` e **QR code**.
- **"Incorporar"**: gera um `<iframe>` com o cartão da receita para outros blogs, com link de volta para o seu site.
- Imagens e textos de pré‑visualização (Open Graph e Twitter Card) em todas as páginas, com imagem padrão configurável.

### Fotos das receitas (Pexels, Pixabay e Unsplash)
**Painel → Fotos das receitas** encontra fotos para as receitas sem imagem, em bancos gratuitos com licença para uso comercial:
- **Busca em inglês automática:** os bancos descrevem as fotos em inglês. Um dicionário de culinária traduz o nome do prato, inclusive pratos brasileiros ("pão de queijo" → "brazilian cheese bread"), e cada foto recebe uma nota pela descrição. As que citam o prato ganham o selo **✓ combina** e aparecem primeiro.
- **Revisão uma por vez:** fotos grandes, "Usar esta foto", pular, voltar, desfazer e teclas 1–6. A aba **Fotos dos bancos** serve para conferir e trocar as que já foram aplicadas.
- **Automático:** só aplica quando a foto confirma o prato; o resto fica para a revisão. Respeita os limites gratuitos (Pixabay 100/min, Pexels 200/h). Há também um botão para remover de uma vez todas as fotos que vieram dos bancos.
- **No editor:** o botão **"Buscar foto grátis"** (autores também podem usar) abre a busca já com o nome da receita; a foto escolhida entra como capa, mesmo numa receita ainda não salva.
- A foto é **baixada** para o servidor (vira WebP/AVIF) e a receita mostra o **crédito do fotógrafo**. Se você trocar a foto depois, o crédito some.
- As chaves (grátis) ficam em `data/stock-keys.json` (600) ou nas variáveis `PEXELS_API_KEY` / `PIXABAY_API_KEY` / `UNSPLASH_ACCESS_KEY`. O servidor só baixa imagens dos servidores do Pexels e do Pixabay.
- **Unsplash:** pelas regras da API, a foto não é baixada: fica no servidor do Unsplash (em tamanhos otimizados, WebP/AVIF) com o crédito e o link do fotógrafo, e o site avisa o Unsplash a cada foto escolhida. Modo de teste: 50 buscas/hora; com a aprovação (grátis) no site do Unsplash, 5.000/hora. Fotos Unsplash+ (pagas) não aparecem.

### Google Search no painel
**Painel → Google Search** mostra os dados do Google Search Console sem sair do Chef:
- cliques, impressões, CTR e posição média, comparados com o período anterior;
- gráfico por dia, com os números também em tabela;
- as buscas que trazem visitas e as receitas que mais aparecem no Google;
- aparelhos e situação do sitemap, com o botão "Enviar sitemap agora".

No editor de cada receita aparecem os números dela no Google e as buscas que levam até ela. A ligação usa uma conta de serviço do Google (passo a passo na própria tela). A chave fica só no servidor, em `data/` com permissão 600, ou na variável `GOOGLE_SERVICE_ACCOUNT`, e nunca é exibida.

### Pinterest automático
- **Feed para publicação automática** em `/feed/pinterest.xml` (todas) ou `/feed/pinterest.xml?categoria=slug` (uma pasta por categoria). No Pinterest: Configurações → Criar Pins em massa → Publicar automaticamente.
- Cada receita ganha uma **imagem vertical 1000×1500** (`/pin/CODIGO.jpg`): foto + nome + tempo + endereço do site, ou um "pin de texto" colorido quando não há foto. Fontes embutidas (Playfair Display e Inter, licença OFL).
- Descrição com tempo, dificuldade, rendimento e hashtags; link com UTM (`utm_source=pinterest`) para medir as visitas no Analytics.
- O botão "Pinterest" da receita também usa a imagem vertical. Os endereços dos feeds e o passo a passo ficam em **Painel → Configurações → Pinterest**.

### Google AdSense, Analytics e outros (Painel → Configurações)
Basta colar os IDs; os scripts são inseridos automaticamente:
- **Google Analytics 4**, **Google Tag Manager**, **Google AdSense** (com `ads.txt` e a meta `google-adsense-account`), **Meta Pixel**, **Microsoft Clarity** e **Cloudflare Web Analytics**. No caso da Cloudflare, cole o token e desligue a instalação automática dela, que a política de segurança bloqueia.
- **Aviso de cookies (LGPD) com Google Consent Mode v2**: nada é rastreado antes do "Aceitar". Sem consentimento, o AdSense mostra anúncios não personalizados, e o Pixel e o Clarity só carregam após o aceite.
- Páginas de **Política de privacidade** e **Termos de uso**, exigidas pelo AdSense.
- **Verificação de propriedade**: Google Search Console, Bing, Pinterest e Facebook.
- **Eventos enviados automaticamente**: `share`, `affiliate_click`, `cook_mode_start`, `recipe_cooked`, `add_to_shopping_list` e `print`.

### SEO (boas práticas)
- `title` otimizado (≤ 60 caracteres) e `meta description` (≤ 160 caracteres), editáveis por receita com **prévia do Google** no editor; se ficarem vazios, são gerados automaticamente.
- `canonical` absoluto, `hreflang`, `robots` com `max-image-preview:large`, Open Graph `article` e `og:image` absoluta.
- Dados estruturados: **Recipe** completo (inclui dietas `suitableForDiet`, vídeo, nota e nutrição), **BreadcrumbList**, **Organization**, **WebSite** com caixa de busca e **ItemList**.
- Busca e filtros com `noindex`; categorias e tags indexáveis, com `rel=prev/next`; página inexistente responde 404.
- **Redirecionamento 301 automático** quando o título (e o endereço) de uma receita muda; barra final também redireciona com 301.
- `sitemap.xml` com imagens, categorias e tags; RSS com `atom:link`; `robots.txt`; autor e datas visíveis (E‑E‑A‑T); link "Ir direto para a receita".
- **Desempenho**: compressão gzip/brotli, ETag e microcache de páginas (home 8× mais rápida no teste de carga).

### E‑mail (opcional, SMTP)
- **"Esqueci minha senha"** com link de uso único (1 h) e **convite de usuário** por e‑mail.
- **Aviso de comentário novo** para o autor da receita e os administradores.
- **Newsletter**: duplo opt‑in, e‑mail de boas‑vindas, envio de receitas pelo painel com prévia de teste, barra de progresso, envio controlado (`MAIL_RATE_PER_MIN`), retomada e descadastro em 1 clique (RFC 8058).
- Botão **"Enviar e‑mail de teste"** no painel, com mensagens de erro em português. Veja o passo 8 de [zimaos/LEIA-ME.md](zimaos/LEIA-ME.md).

### Imagens leves (WebP/AVIF) e no tamanho certo
- Toda foto enviada vira **WebP** (qualidade 82, visualmente igual), girada conforme a câmera, **sem metadados** (inclusive a localização GPS do celular) e com no máximo 2560 px. GIF animado é mantido.
- As páginas pedem a foto em **vários tamanhos** (`srcset`: 320 a 1920 px). O celular baixa a pequena, o computador a grande, e o navegador recebe **AVIF** (o formato mais leve) quando aceita, senão WebP. As versões ficam em cache no disco (`uploads/.cache`) e no navegador por 1 ano.
- Fotos enviadas antes desta versão também saem otimizadas, sem converter nada. Para gerar tudo de uma vez: `node scripts/optimize-images.js`.
- Compartilhamento (WhatsApp/Facebook), Google, RSS e e‑mails recebem JPEG, que todos aceitam.

### PWA
O PWA tem manifest, ícones *maskable*, atalhos e service worker com offline: as receitas visitadas e favoritadas ficam disponíveis sem internet. A interface tem barra de abas no estilo app nativo, tema claro/escuro e convite de instalação.

### Produção de fotos pelo ChatGPT (controlador)
O servidor é a **única fonte de verdade** da produção de fotos: fila, reservas, autorizações, limite, avaliações e publicações ficam no banco (o ChatGPT não precisa lembrar de nada). Sem API paga de imagens: usa o gerador nativo do ChatGPT.

**Uma execução** = uma receita e uma geração:
1. `solicitar_proxima_fotografia` — escolhe a receita **mais popular sem foto** (pula duplicadas de receitas que já têm foto), reserva por 45 min e emite um **token de uso único**. Devolve só essa receita: título, ingredientes, preparo, restrições e instruções fotográficas, `hash_conteudo` e `chave_idempotencia`.
2. O ChatGPT gera **uma** imagem e, **na mesma resposta**, chama `concluir_fotografia` com o arquivo (parâmetro nativo `arquivo`) e a avaliação. Em uma chamada o servidor guarda o arquivo, registra a geração, confere autorização e receita, registra a avaliação, valida, exige nota ≥ 95, aplica a marca-d’água, converte para WebP 1536 × 1024, publica como capa e confirma. Imagem reprovada fica registrada e **não** é publicada.
   - Fluxo em etapas (continua funcionando): `registrar_resultado_geracao` (`gerada` com `arquivo_id` **como texto**, ou `falha`, `recusada_pelo_gerador`, `desconhecido`; `gerando` = sinal de vida) → `registrar_avaliacao_fotografica` → `publicar_fotografia_validada`.
3. Avaliação (em `concluir_fotografia` ou `registrar_avaliacao_fotografica`) — notas: fidelidade 30, realismo 25, texturas 15, aparência 10, iluminação 10, composição 5, ausência de artefatos 5. Aprovação só com **≥ 95**, fidelidade confirmada e nenhuma rejeição obrigatória (prato incorreto, colagem, montagem, ingredientes incompatíveis, imagem repetida, texto, artefatos). O servidor recusa aprovação incoerente. A avaliação é um julgamento do agente com visão, não uma garantia matemática.
4. Publicação (em `concluir_fotografia` ou `publicar_fotografia_validada`) — mesmo arquivo avaliado; o servidor confere token, aprovação, código, hash e chave, valida o arquivo (formato real, integridade, 3:2), recorta para 1536 × 1024, aplica a marca-d’água oficial, converte para WebP sem metadados, recusa imagem repetida (SHA-256 e hash perceptual), guarda o original, prepara o arquivo e publica numa transação, **só se a receita ainda estiver sem capa**, e confirma depois.

**Limites e segurança (2.1):** não há cota nem pausa global de geração — cada fornecedor/conta tem a própria política (cota opcional, pausa por falhas, intervalo, concorrência, orçamento, contabilização), configurável no painel ou por `configurar_politica_fornecedor`. O ChatGPT usa por padrão uma cota **local e conservadora** de 5 autorizações em qualquer janela móvel de 6 horas (contando aprovadas, reprovadas, interrompidas, com falha e de resultado desconhecido; só gerações comprovadamente não iniciadas podem deixar de contar) — é uma regra do Chef, não a cota oficial da OpenAI. Agentes MCP genéricos não têm cota artificial. ⚠️ Gerações feitas direto no ChatGPT, fora desse fluxo, não chegam ao servidor e **não podem ser contadas automaticamente**. Execuções simultâneas limitadas por `concorrencia` (proteção de infraestrutura; trabalhos parados expiram sozinhos e não bloqueiam a fila); duas reprovações seguidas mandam a receita para revisão manual; três falhas técnicas seguidas de um fornecedor pausam **só esse fornecedor** (padrão 60 min, depois uma tentativa de teste) e geram alerta (e-mail, se configurado); imagens já existentes são recebidas e publicadas sem autorização de geração; toda escrita exige `idempotency_key`; tudo fica em `photo_audit_logs` (UTC).

**Retomada quando a execução para no meio** (por exemplo, o ChatGPT gera a imagem e a resposta termina sem chamar mais nada):
- Na mensagem seguinte (ou em outra conversa), chame `obter_trabalho_fotografico_pendente` (sem parâmetros, ou com `codigo_receita`). Ela devolve a receita, o estado, os ids, o `arquivo_id` registrado, se o arquivo **já está no servidor**, `hash_conteudo`, `chave_idempotencia`, a avaliação existente, a próxima ação e o prazo. **Não cria autorização nova e não consome saldo.**
- Depois chame `concluir_fotografia` com a **mesma** imagem gerada (não gere outra). Se o arquivo já estiver no servidor, pode omitir `arquivo`. Se o arquivo só existe no ChatGPT, ele precisa ser reenviado: o servidor **não** consegue buscar arquivos do ChatGPT só pelo `file_id`.
- Reserva expirada: a tentativa pode ser concluída **até 24 h depois da autorização**, desde que seja a última tentativa da receita e não haja outra execução ativa. Nesse período a receita não volta para a fila. Depois disso, a receita volta para a fila (a autorização usada continua contando).
- `diagnosticar_producao_fotografica`: estado do controlador, trabalhos ativos e retomáveis, última operação e último erro real (com **ID de correlação**), reservas, armazenamento, processamento de imagens, integridade do banco, problemas de transferência e próxima ação. Cada chamada MCP fica registrada em `mcp_call_log` (30 dias; sem tokens, chaves nem URLs assinadas) e os erros saem também no log do contêiner em JSON (`docker logs chef 2>&1 | grep mcp.chamada`).

**Limitações externas:** o servidor não inicia nem continua uma execução do ChatGPT sozinho; se a resposta do ChatGPT terminar depois da geração, alguém precisa mandar a próxima mensagem. Gerações feitas fora desse fluxo não são contadas. O ChatGPT só envia a imagem quando a ferramenta é chamada com o arquivo; ele decide quando encerrar a resposta.

**Recuperação:** reservas expiradas são tratadas automaticamente (no início do servidor, antes de cada pedido e pela ferramenta): publicação interrompida é concluída a partir do arquivo já aprovado (sem nova geração) ou reconciliada se já tinha sido publicada — nunca duas vezes; receitas excluídas ou que ganharam capa por outro caminho são puladas.

**Painel → Produção de fotos:** progresso, saldo e próxima autorização, fotos de hoje, aprovadas/reprovadas, taxa de sucesso, prévias, fila, revisão manual e bloqueios (com ações), erros recentes, pausar/retomar, recuperar e exportar CSV.

**Migração:** criada automaticamente ao iniciar (tabela `schema_migrations`); capas que já vieram do ChatGPT entram no histórico como “legado” e lotes pendentes viram fila. Para conferir ou desfazer: `node scripts/migrate.js status` / `node scripts/migrate.js down 2026_12_photoprod_v2` (só remove as tabelas do controlador; receitas, fotos e arquivos ficam). A migração `2026_12_mcp_call_log` cria o registro de chamadas e reserva por 24 h as tentativas que expiraram recentemente (para retomada); o `down` dela só remove o registro.

### Envio de imagens por qualquer cliente MCP
Além do ChatGPT (`openai/fileParams`), qualquer cliente MCP pode mandar imagens:
- **URL https** (inclusive assinada);
- **Base64 / Data URI**;
- **fragmentos** de até 128 KiB por chamadas MCP comuns (retomáveis, com SHA-256);
- **arquivo já enviado** (`arquivo_id`);
- **upload HTTP** com URL assinada de 15 min.

Tudo passa pelo mesmo serviço de validação: assinatura binária, JPEG/PNG/WebP, 20 MB, 50 megapixels, proteção SSRF e DNS rebinding, e isolamento por usuário. Receber não publica nem consome autorização. Publicar continua só pelo controlador fotográfico (`concluir_fotografia_universal`), com as mesmas regras e limites.

Ferramentas: `obter_capacidades_transferencia_imagens`, `receber_imagem_universal`, `iniciar_transferencia_imagem`, `enviar_fragmento_imagem`, `consultar_transferencia_imagem`, `finalizar_transferencia_imagem`, `cancelar_transferencia_imagem`, `testar_transferencia_imagem`, `diagnosticar_transferencias_imagens` e `concluir_fotografia_universal`.

Guia completo (códigos de erro, recuperação, segurança, compatibilidade testada): **[docs/MCP-IMAGENS.md](docs/MCP-IMAGENS.md)**. Exemplos em `examples/` (Node.js, Python, n8n).

### Produção fotográfica universal (motor 2.0)
Qualquer agente MCP (ChatGPT, Claude, Codex, Gemini, n8n, agentes próprios) ou um fornecedor configurado no servidor produz as capas, com as mesmas regras de qualidade, limite e publicação:
1. `obter_proxima_tarefa_fotografica` — **reserva** uma receita (não consome limite) e devolve prompt independente do fornecedor, prompt negativo, hash e prazo (sem credencial: o servidor reconhece o dono do trabalho pela autenticação);
2. `autorizar_geracao_fotografica` — **autoriza** uma geração (conta no limite; nunca duas vezes a mesma tentativa);
3. o agente gera **uma** imagem e chama `entregar_fotografia` (Base64, URL, fragmentos, `arquivo_id` ou arquivo do ChatGPT + avaliação). A resposta volta na hora com o `operacao_id`; o **worker do servidor** aplica a marca-d'água, converte para WebP e publica mesmo que o agente desconecte.

A avaliação fica vinculada ao **SHA-256 do arquivo recebido** e pode ser feita por outro agente (`registrar_avaliacao_imagem`); sem avaliação nada é publicado. Estados explícitos (`queued`, `reserved`, `authorized`, `awaiting_review`, `processing`, `published`, `generation_unknown`…), consulta (`consultar_trabalho_fotografico`), pendências (`listar_trabalhos_pendentes`), reconciliação e diagnóstico por componente. Fornecedores com limites, orçamento e credencial por variável de ambiente; integração direta por HTTP (`http_generico`, com consulta ou webhook HMAC); fornecedores pagos só com autorização explícita do administrador. Modo manual pelo painel.

Guia completo: **[docs/PRODUCAO-FOTOGRAFICA.md](docs/PRODUCAO-FOTOGRAFICA.md)** · cliente de referência: `examples/produzir-fotografia.mjs` (Python e n8n também em `examples/`).

### Links que não existem mais
Ninguém que chega por um link antigo fica sem resposta:
- **Receita excluída:** o endereço, os endereços antigos e o código levam (301) para a receita mais parecida; se não houver, para a categoria dela; se nem isso, a página “saiu do site” (410) mostra receitas parecidas.
- **Erro de digitação ou formato antigo** (`/receita/bolo-de-cenora`, `/bolo-de-cenoura`, `/2021/05/bolo-de-cenoura`, `/receitas/bolo.html`, `/KYM9J5`): 301 para a receita quando a correspondência é clara; categoria no singular/plural também.
- **Título ou categoria renomeados:** o endereço antigo continua funcionando (301 automático).
- **Sem destino seguro:** página 404 útil com a busca já preenchida, receitas parecidas (ou as mais vistas) e as categorias.
- **Painel → Links quebrados:** lista o que ainda ficou sem destino (acessos e de onde veio, sem parâmetros), com sugestão em um clique para criar o redirecionamento. Também pela API (`/api/v1/links-quebrados`, `/api/v1/redirecionamentos`) e pelo MCP.

### Painel
**Seleção em massa** na lista de receitas: marque várias (ou todas as do filtro) e publique, desative (rascunho), mude a categoria, destaque ou exclua de uma vez. **Categorias com ícone** (emoji escolhido num seletor ou automático pelo nome). **Receitas sem foto** usam a capa ilustrada automática ou uma imagem padrão enviada em Configurações.

**Meu perfil** (menu da foto no topo do site ou do painel): troque foto (recortada em quadrado automaticamente), nome, e‑mail de acesso (pede a senha atual e avisa o e‑mail antigo), bio (aparece no cartão "Quem fez esta receita"), senha (com medidor de força) e tema; veja a atividade recente e saia de todos os aparelhos. Quem está logado não vê mais "Entrar": o menu mostra Meu perfil, Painel, Nova receita e Sair.

Painel com estatísticas, editor de receitas (grupos de ingredientes com pré‑visualização, passos que podem ser reordenados, timers detectados, colar texto, Ctrl+S), duplicar, rascunho/publicado, destaque, categorias, comentários, produtos, anúncios, chaves de API, usuários (admin/autor) e configurações (nome, cor, logo, redes sociais, AdSense, tag Amazon, HTML extra no `<head>` para Analytics).

## Como rodar

Requisitos: **Node.js 22.13+**. O banco é o SQLite nativo do Node, então não é preciso instalar banco de dados.

```bash
npm install
npm run seed      # opcional: categorias e receitas de exemplo
npm start         # http://localhost:3000
```

Acesse `/admin` para criar a conta de administrador. Em produção, o primeiro acesso exige o **token de instalação**, que aparece no log ao iniciar (ou defina `SETUP_TOKEN`, ou `ADMIN_EMAIL`/`ADMIN_PASSWORD`). Copie `.env.example` para `.env` e preencha.

| Comando | O que faz |
|---|---|
| `npm run dev` | Servidor com recarga automática |
| `npm test` | 231 testes: funcionalidades, **segurança (ataques)** e **SEO** |
| `npm run stress` | Teste de carga e de limites da API (2.000 receitas, 32 conexões) |
| `npm run audit:secrets` | Procura senhas/chaves vazadas nos arquivos **e no histórico do Git** |
| `sh scripts/smoke-test.sh IMAGEM` | Testa a imagem Docker como se fosse o ZimaOS (instalação, login, upload, reinício) |
| `node scripts/reset-password.js EMAIL` | Redefine uma senha esquecida |
| `node scripts/optimize-images.js` | Gera as versões leves (AVIF/WebP) de todas as fotos já enviadas |

Segurança: veja **[SECURITY.md](SECURITY.md)** (checklist de 21 itens com a prova de cada um).

### 🏠 ZimaOS / CasaOS (recomendado para casa)
O GitHub gera a imagem `ghcr.io/incorpore/chef` sozinho a cada mudança (amd64 + arm64) e só a publica se todos os testes passarem.
Para instalar no ZimaOS, siga o guia passo a passo **[zimaos/LEIA-ME.md](zimaos/LEIA-ME.md)** e use o arquivo [`zimaos/docker-compose.yml`](zimaos/docker-compose.yml).

### Docker (qualquer servidor)
```bash
# edite SETUP_TOKEN em docker-compose.yml e depois:
docker compose up -d
# abra http://IP-DO-SERVIDOR:8484/admin
```
Para gerar a imagem a partir do código: `docker build -t chef .`. Para testar a imagem simulando o ZimaOS: `sh scripts/smoke-test.sh chef`.

### Variáveis de ambiente
| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `3000` | Porta HTTP (dentro do container) |
| `PUID` / `PGID` | `1000` | Usuário/grupo dono dos arquivos (Docker) |
| `TZ` | `America/Sao_Paulo` | Fuso horário (Docker) |
| `BASE_URL` | auto | URL pública (usada em sitemap, RSS, QR e JSON‑LD) |
| `DATA_DIR` | `./data` | Banco SQLite e segredo de sessão |
| `UPLOADS_DIR` | `./uploads` | Fotos e vídeos enviados |
| `SESSION_SECRET` | gerado | Segredo para assinar sessões |
| `MAX_UPLOAD_MB` | `200` | Tamanho máximo por arquivo |
| `NODE_ENV` | — | `production` ativa cookies `Secure`, HSTS e cache de estáticos |
| `TRUST_PROXY` | `0` | Número de proxies reversos na frente (use `1` atrás de Nginx/Caddy/Cloudflare) |
| `SETUP_TOKEN` | gerado | Token exigido em `/admin/setup` em produção |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | — | Cria o administrador na primeira inicialização |
| `PAGE_CACHE_SECONDS` | `15` | Microcache de páginas para visitantes (0 desliga) |
| `SMTP_HOST` | — | Servidor SMTP (vazio = e‑mail desligado) |
| `SMTP_PORT` | `587` | `587` (STARTTLS obrigatório) ou `465` (SSL) |
| `SMTP_USER` / `SMTP_PASS` | — | Login do SMTP (no Gmail, use uma senha de app) |
| `SMTP_SECURE` | auto | `true` força SSL (automático na porta 465) |
| `MAIL_FROM` / `MAIL_REPLY_TO` | `SMTP_USER` | Remetente e endereço de resposta |
| `MAIL_ADMIN` | admins | Quem recebe os avisos (separe vários por vírgula) |
| `MAIL_RATE_PER_MIN` | `30` | Velocidade de envio da newsletter |
| `SHOPEE_APP_ID` / `SHOPEE_SECRET` | — | (Opcional) Credenciais da Open API da Shopee Afiliados (alternativa: Painel → Afiliados) |
| `PEXELS_API_KEY` / `PIXABAY_API_KEY` / `UNSPLASH_ACCESS_KEY` | — | (Opcional) Chaves dos bancos de imagens para as fotos das receitas (alternativa: Painel → Fotos das receitas) |
| `GOOGLE_SERVICE_ACCOUNT` | — | (Opcional) JSON da conta de serviço do Search Console, inteiro ou em base64. Alternativa: enviar o arquivo em Painel → Google Search |

> Em produção, use HTTPS (necessário para PWA, microfone e notificações), por exemplo com Caddy ou Nginx na frente.

## Exemplos de API

```bash
# Buscar
curl "https://seusite/api/v1/recipes?q=bolo&maxTime=60"
curl "https://seusite/api/v1/recipes/code/BOLO01"
curl "https://seusite/api/v1/recipes?ingredients=ovo,tomate"

# Criar (gere a chave em /admin/api)
curl -X POST https://seusite/api/v1/recipes -H "Authorization: Bearer SUA_CHAVE" -H "Content-Type: application/json" \
  -d '{"title":"Brigadeiro","ingredients":"1 lata de leite condensado\n1 colher (sopa) de manteiga","steps":"Mexa em fogo baixo por 10 minutos.","status":"published"}'

# Importar por URL
curl -X POST https://seusite/api/v1/import -H "Authorization: Bearer SUA_CHAVE" -H "Content-Type: application/json" \
  -d '{"url":"https://site.com/receita","save":true}'

# Upload
curl -X POST https://seusite/api/v1/uploads -H "Authorization: Bearer SUA_CHAVE" -F "files=@foto.jpg"
```

## Estrutura
```
server.js            entrada
src/app.js           Express e middlewares
src/db.js            esquema SQLite e FTS5
src/recipes.js       CRUD, busca (palavra-chave, código, ingredientes)
src/importer.js      importação por URL (JSON-LD, microdata, heurística)
src/monetization.js  anúncios e vitrine de produtos
src/affiliates.js    afiliados por link (Amazon, Shopee, Mercado Livre) e atualização automática
src/shopee.js        cliente da Open API da Shopee Afiliados
src/utensils.js      detecção de utensílios no modo de preparo
src/mcp.js           servidor MCP (Streamable HTTP) para o Claude e outros assistentes
src/mcp-media.js     ferramentas MCP de fotos, vídeos, arquivos e gestão
src/mcp-files.js     arquivos nativos do ChatGPT (openai/fileParams): recebimento e validação
src/mcp-images.js    capas/galeria/passos com arquivos do ChatGPT, lotes, duplicidade e idempotência
src/mcp-audit.js     auditoria e limpeza em massa das fotos das receitas
src/imagepipe.js     padrão das imagens: redimensionar, marca-d'água, WebP, SHA-256 e hash perceptual
scripts/mcp-stdio.js ponte stdio → HTTP para clientes MCP locais (Claude Desktop)
src/routes/          api.js (REST), pages.js (site), admin.js (painel)
src/views/           templates HTML renderizados no servidor
public/js/           app.js (PWA, timers, favoritos), recipe.js (modo cozinha), tools.js, admin.js
public/sw.js         service worker
```

## Servidor MCP (Claude e outros assistentes)

O Chef também é um servidor [MCP](https://modelcontextprotocol.io) (Model Context Protocol). Conectado ao Claude, você pede em português: *"crie uma receita de bolo de fubá como rascunho"*, *"quais receitas de frango levam menos de 30 minutos?"*, *"aprove os comentários pendentes"*, *"o que está quase na 1ª página do Google?"*.

| Item | Valor |
|---|---|
| Endereço | `https://SEU-SITE/mcp` |
| Transporte | Streamable HTTP: `POST` com JSON-RPC 2.0, resposta `application/json` (sem SSE; `GET`/`DELETE` respondem 405), sem estado |
| Protocolo | `2025-11-25`, `2025-06-18`, `2025-03-26` e `2024-11-05` (negociado no `initialize`) |
| Autenticação | A pessoa escolhe: **login com OAuth 2.1** (o cliente descobre sozinho pelo `401` + `WWW-Authenticate: resource_metadata`, registra-se, abre o login do Chef e a tela "Permitir"; PKCE S256 obrigatório) **ou chave (token)**: `Authorization: Bearer <chave>` ou, para clientes sem cabeçalho, `https://SEU-SITE/mcp/k/<chave>` |
| OAuth | Metadados RFC 9728 (`/.well-known/oauth-protected-resource`) e RFC 8414 (`/.well-known/oauth-authorization-server`); registro dinâmico RFC 7591 (`/oauth/register`); `/oauth/authorize`, `/oauth/token` (código e renovação com rotação), `/oauth/revoke`. Token de acesso de 1 h, renovação de 60 dias; só hashes no banco. O admin pode desligar o OAuth (Painel → API) sem afetar as chaves |
| Permissões | As da conta que autorizou ou dona da chave: autor altera só as próprias receitas; ferramentas de admin só aparecem para administradores. Sem login, o `/mcp` responde `401` |
| Segurança | Mesmas validações e limites da API REST (as ferramentas chamam a API por dentro); `Origin` de outros sites é recusado (proteção contra DNS rebinding); 240 chamadas/min por IP |

**Conectar:**

- **claude.ai** (site e app): Configurações → Conectores → *Adicionar conector personalizado*. **Com login:** URL `https://SEU-SITE/mcp` → *Conectar* → login do Chef → *Permitir*. **Com chave:** URL `https://SEU-SITE/mcp/k/SUA_CHAVE` (trate como senha; revogar a chave corta o acesso).
- **Claude Code:** com login, `claude mcp add --transport http chef https://SEU-SITE/mcp` e depois `/mcp` → *Autenticar*; com chave, acrescente `--header "Authorization: Bearer SUA_CHAVE"`.
- **Aplicativos conectados:** Painel → API lista os apps autorizados por login, com botão para desconectar.
- **Claude Desktop / clientes stdio:** baixe a ponte `https://SEU-SITE/mcp-stdio.js` (só precisa do Node 18+) e configure:
  ```json
  { "mcpServers": { "chef": { "command": "node", "args": ["/caminho/chef-mcp-stdio.js"], "env": { "CHEF_URL": "https://SEU-SITE", "CHEF_API_KEY": "SUA_CHAVE" } } } }
  ```

**Ferramentas:**

- **Receitas:** `buscar_receitas`, `ver_receita`, `receita_aleatoria`, `receitas_parecidas` (públicas); `criar_receita` (rascunho por padrão), `atualizar_receita` (inclui publicar e vincular produtos), `duplicar_receita`, `excluir_receita`, `receitas_em_massa`, `importar_receita_url`.
- **Fotos e vídeos:** `ver_midia_da_receita`, `definir_capa` / `remover_capa`, `adicionar_foto_galeria` / `substituir_foto_galeria` / `remover_foto_galeria`, `definir_foto_do_passo` / `remover_foto_do_passo`, `definir_video` / `remover_video`, `enviar_arquivo`, `listar_arquivos`, `excluir_arquivo`. Aceitam link (`https://…`, baixado e otimizado pelo site, ou `/uploads/…`) ou o arquivo em **base64** (até 20 MB); vídeos do YouTube, Vimeo, TikTok e Instagram ficam como link.
- **Fotos grátis:** `buscar_fotos_gratis` e `usar_foto_gratis` (Pexels, Pixabay e Unsplash, com crédito).
- **Organização e moderação:** `listar_categorias`, `listar_tags`, `criar_categoria` / `atualizar_categoria` / `excluir_categoria` (admin), `comentarios_para_moderar`, `moderar_comentario`, `excluir_comentario`, `estatisticas`.
- **Afiliados (admin):** `adicionar_produto_afiliado`, `listar_produtos`, `atualizar_produto`, `atualizar_preco_produto`, `excluir_produto`.
- **Admin:** `ver_configuracoes`, `alterar_configuracoes`, `oportunidades_google`, `seo_automatico` (ver, simular, aplicar).
- **Auditoria e limpeza de fotos:** `auditar_midias_receitas` (receitas com capa, galeria e fotos nas etapas, e o total de cada tipo; filtros por status e categoria) e `limpar_fotos_receitas_lote` (desvincula capas, galerias e/ou fotos das etapas em massa, com `preservar_codigos`). A limpeza **simula por padrão**; para aplicar, `simular: false` + `idempotency_key`. Roda numa transação (com ponto de salvamento por receita), registra na auditoria e **nunca** apaga arquivos físicos, receitas, ingredientes, vídeos ou etapas — só esvazia os campos de foto. Autor só mexe nas próprias receitas.
- **Receitas duplicadas:** `auditar_receitas_duplicadas` compara todas as receitas (título normalizado, ingredientes e quantidades em unidades equivalentes — 1 xícara = 240 ml, 1 kg = 1000 g… —, modo de preparo, tempos, rendimento, similaridade de texto e hash do conteúdo) e agrupa em **exatas**, **altamente prováveis**, **suspeitas** e **variações legítimas**, com a principal recomendada (mais completa, mais vista, com avaliações/comentários, SEO, foto e mais antiga; **KYM9J5 é sempre preservada**), candidatas à remoção, motivos e pontuação. O título sozinho nunca basta. `remover_receitas_duplicadas_lote` **simula por padrão** e só remove exatas (prováveis com `somente_duplicidades_exatas: false`; suspeitas e variações nunca). Para excluir: `simular: false` + `autorizacao_explicita: true` + `idempotency_key` (de preferência com `grupos_aprovados`). Antes de excluir faz backup recuperável (banco + `data/backups/<lote>.json`), roda em transação, transfere comentários, avaliações, votos, visualizações e produtos sem contar duas vezes, cria redirecionamentos 301 (endereço e código antigos), tira do sitemap, registra na auditoria e não apaga arquivos. `restaurar_receitas_removidas` desfaz por lote ou código; `listar_backups_duplicadas` mostra o histórico. Prevenção: o cadastro e a importação **recusam duplicatas exatas** (409) e **avisam** das parecidas (`avisos_duplicidade`); `verificar_duplicidade_receita` checa antes de criar. API: `GET /api/v1/duplicadas`, `POST /api/v1/duplicadas/verificar|remover|restaurar`, `GET /api/v1/duplicadas/backups`.
- **Links quebrados e redirecionamentos:** `listar_links_quebrados` (endereços sem destino que visitantes acessaram, com acessos, origem e sugestão), `criar_redirecionamento`, `listar_redirecionamentos` e `excluir_redirecionamento` (301, só para destinos do próprio site).
- **Produção fotográfica (controlador):** `obter_status_producao_fotografica`, `solicitar_proxima_fotografia`, `registrar_resultado_geracao`, `registrar_avaliacao_fotografica`, `publicar_fotografia_validada` e `concluir_fotografia` (arquivo nativo `openai/fileParams`), `obter_trabalho_fotografico_pendente`, `diagnosticar_producao_fotografica`, `recuperar_trabalhos_interrompidos`, `pausar_producao_fotografica`, `retomar_producao_fotografica` e `obter_relatorio_producao_fotografica` — veja “Produção de fotos pelo ChatGPT” abaixo.

A lista completa com os parâmetros fica em `/api/docs#mcp`.

**ChatGPT — imagens geradas direto para as receitas (arquivos nativos):**

Validado em teste real: uma imagem **gerada pelo ChatGPT** chegou ao Chef pelo mecanismo nativo (`_meta["openai/fileParams"]`), sem base64.

- Conectar: ChatGPT → Configurações → Aplicativos/Conectores → *modo desenvolvedor* → conector com a URL `https://SEU-SITE/mcp` e autenticação **OAuth** (login do Chef + *Permitir*). Depois de atualizar o Chef, reconecte (ou peça para atualizar as ferramentas) para o ChatGPT ver as novas.
- Ferramentas com arquivo nativo (recebem `{download_url, file_id, mime_type?, file_name?}`):
  - `testar_recebimento_arquivo` — diagnóstico, não grava nada.
  - `enviar_arquivo_nativo` — guarda a imagem e devolve a URL definitiva e o `media_id`.
  - `definir_capa_arquivo` — capa da receita (não troca capa existente sem `substituir_existente: true`; `titulo` opcional confere a receita).
  - `adicionar_foto_galeria_arquivo`, `definir_foto_passo_arquivo`.
  - `definir_capas_lote` — vários arquivos (`arquivos`) + `associacoes` `[{indice_arquivo, codigo, titulo, idempotency_key}]`; qualquer associação errada (índice repetido ou inexistente, título que não confere, receita fora do lote) cancela tudo antes de gravar.
- Lotes: `buscar_receitas_sem_foto` (categoria, status, quantidade, página, ordem; pula duplicadas e reservadas), `preparar_lote_imagens` (reserva por 24 h e devolve ingredientes, preparo, dicas, restrições, duplicidades e a chave de cada item) e `consultar_lote_imagens` (progresso e retomada).
- Processamento no servidor: download imediato (https, proteção SSRF, limite durante o download, tempo máximo) → assinatura real → limite de 50 megapixels → SHA-256 → duplicidade (SHA-256 idêntico **recusa** em outra receita; hash perceptual parecido **avisa**) → redimensiona para caber em 1536 × 1024 sem deformar nem ampliar → **marca-d'água** → **WebP 85%** sem metadados → grava em `uploads/` (com as miniaturas responsivas de sempre) → associa pela API REST (mesmas permissões) → relê a receita para confirmar.
- Idempotência por `idempotency_key` (repetir não duplica), uma receita por vez (trava) e no máximo 2 imagens processadas ao mesmo tempo. A URL temporária nunca é gravada nem vai para log; só a URL definitiva `/uploads/…`.
- **Marca-d'água** (Painel → Fotos das receitas → *Padrão das imagens e marca-d'água*): ligar/desligar, logo próprio (PNG transparente ou SVG sanitizado; padrão: chapéu de cozinheiro + JF, sem domínio), opacidade (15%), tamanho, posição (centro), margens, diagonais discretas e prévia ao vivo. Também: tamanho máximo (1536 × 1024), qualidade (85) e limite de entrada (20 MB). Imagem que já saiu do Chef marcada não é marcada de novo. A marca dificulta a reutilização indevida, mas não impede cópias.
- Fluxo sugerido no ChatGPT: *"Prepare um lote de 5 receitas sem foto do Chef, leia cada receita, gere uma fotografia individual para cada uma e cadastre com definir_capa_arquivo, conferindo cada resultado antes da próxima."*

**Testar na mão:**

```bash
curl -s https://SEU-SITE/mcp -H "Authorization: Bearer SUA_CHAVE" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"buscar_receitas","arguments":{"q":"bolo"}}}'
```
