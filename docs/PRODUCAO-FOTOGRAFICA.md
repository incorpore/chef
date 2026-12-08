# Produção Fotográfica 2.0 — motor universal de imagens

Este motor produz as capas das receitas do Chef. Ele não depende de nenhum fornecedor e o estado fica gravado no banco. Qualquer agente MCP pode usá-lo: ChatGPT, Claude, Gemini, n8n ou um script seu. O servidor controla a fila, as autorizações, os limites, a recepção, a avaliação e a publicação. Depois que o arquivo chega, **o servidor conclui sozinho**, mesmo que o agente se desconecte.

> **O que o servidor não faz.** Ele não inicia nem continua uma execução de outro sistema. Também não lê arquivos privados do ChatGPT por meios não documentados. Gerações feitas fora deste fluxo não entram na contagem. A nota de avaliação é o julgamento de quem viu a imagem; não garante realismo de forma objetiva.

- [Arquitetura](#arquitetura)
- [Fluxo para agentes externos (MCP)](#fluxo-para-agentes-externos-mcp)
- [Ferramentas MCP](#ferramentas-mcp)
- [Modalidades de envio](#modalidades-de-envio)
- [Estados](#estados)
- [Limites e custos](#limites-e-custos)
- [Fornecedores](#fornecedores)
- [Avaliação de qualidade](#avaliação-de-qualidade)
- [Worker e publicação](#worker-e-publicação)
- [Recuperação e reconciliação](#recuperação-e-reconciliação)
- [Diagnóstico](#diagnóstico)
- [Segurança](#segurança)
- [Códigos de erro](#códigos-de-erro)
- [Implantação (Docker / ZimaOS)](#implantação-docker--zimaos)
- [Exemplos e testes](#exemplos-e-testes)
- [Compatibilidade testada](#compatibilidade-testada)

## Arquitetura

```
 Agente MCP (ChatGPT, Claude, n8n, script)   Painel (anexo manual)   Fornecedor integrado (ComfyUI, HTTP, API)
          │  JSON-RPC /mcp  ·  REST /api/v1/producao-fotos/*         │                    │ polling / webhook HMAC
          ▼                                                          ▼                    ▼
 ┌────────────────────────── Gateway MCP + REST (autenticação por escopo) ──────────────────────────┐
 │ photoengine.js — camada universal: tarefa, autorização, entrega, avaliação, consulta, diagnóstico │
 │ photoprod.js   — máquina de estados única, validada e auditada; limites; recuperação              │
 │ imgxfer.js     — ingestão universal (URL com proteção SSRF, Base64, fragmentos, PUT, arquivo_id)   │
 │ photoproviders — registro de fornecedores + adaptadores (interface comum)                         │
 │ photoworker.js — fila persistente (SQLite) com lease, heartbeat, idempotência, nova tentativa     │
 └──────────────────────────────────────────────────────────────────────────────────────────────────┘
          ▼ armazenamento temporário (data/) → validação → marca-d'água → WebP 1536×1024 → publicação em transação
```

| Componente | Onde está | O que faz |
|---|---|---|
| Gateway MCP universal | `src/mcp.js`, `src/mcp-photoengine.js` | Ferramentas em JSON Schema puro. `_meta.openai/fileParams` só aparece em `entregar_fotografia` e é opcional. |
| Registro de fornecedores | `src/photoproviders.js`, tabela `photo_providers` | Configuração, limites, custo, segredos (arquivo 0600) e adaptadores. |
| Fila persistente | tabela `photo_operations` | Sobrevive a reinícios. Usa lease de 120 s, heartbeat de 30 s, `idempotency_key` única e espera crescente entre tentativas. |
| Ingestão universal | `src/imgxfer.js` | Sete modalidades, com o mesmo conjunto de validações para todas. |
| Armazenamento temporário | `data/photoprod/originals`, `data/imgxfer` | Guarda o original da tentativa. Transferências incompletas expiram e são limpas. |
| Validação de imagem | `imgxfer` + `photoprod` | Confere formato real, integridade, limite de pixels, proporção 3:2 e repetição (SHA-256 e hash perceptual). |
| Worker | `src/photoworker.js` | Processa a fila com o cliente desconectado; manutenção periódica. |
| Publicação transacional | `photoprod.publishCore` | Publica só se a receita continua sem capa, com confirmação no banco. |
| Recuperação e reconciliação | `photoprod.recover`, `photoworker.reconcile` | Cuida de reservas vencidas, leases vencidos, reinícios e gerações desconhecidas. |
| Monitoramento e auditoria | `photo_audit_logs`, `mcp_call_log`, Painel | Registra cada transição com ator e detalhe, sem segredos. |

## Fluxo para agentes externos (MCP)

```
descobrir_capacidades_fotograficas            (uma vez; público)
obter_proxima_tarefa_fotografica              → trabalho_id, tentativa_id, credencial, prompt_geracao, prompt_negativo, prazo
autorizar_geracao_fotografica                 → consome 1 autorização (limite de 5 por 6 h)
  … o agente gera UMA imagem com o prompt (horizontal 3:2, 1536×1024) …
entregar_fotografia (arquivo + avaliação)     → o servidor guarda, confere o hash, aplica a avaliação e põe na fila de publicação
consultar_trabalho_fotografico                (opcional; respeite consultar_novamente_em_s)
```

- **A reserva não depende da sessão MCP.** `trabalho_id`, `tentativa_id` e `credencial` valem em outra conversa, em outro cliente ou depois de um reinício. A credencial é de uso restrito àquele trabalho e o servidor guarda só o hash dela.
- **Reservar não é autorizar.** `obter_proxima_tarefa_fotografica` só reserva e não consome nada. Só `autorizar_geracao_fotografica` consome. Ela é atômica e idempotente: chamar de novo devolve a mesma autorização sem contar outra vez.
- **Uma geração por autorização.** Se a imagem não ficou boa, ela é registrada como reprovada e a receita volta para a fila de novas tentativas. Gerar outra exige uma nova autorização.
- Se o agente parou depois de gerar, outra execução pode entregar **a mesma imagem** com os mesmos ids. O arquivo precisa ser reenviado, porque o servidor não busca arquivos do ChatGPT pelo `file_id`.
- **Sem avaliação na entrega**, a imagem fica em `awaiting_review`. Outro agente autorizado, ou o administrador no painel, pode avaliá-la depois. A avaliação fica vinculada ao `sha256_arquivo`.

As ferramentas antigas continuam funcionando, incluindo o fluxo do ChatGPT `solicitar_proxima_fotografia` → `concluir_fotografia`. Veja [MCP-IMAGENS.md](MCP-IMAGENS.md).

## Ferramentas MCP

| Ferramenta | Acesso | Parâmetros (\* obrigatório) | Consome autorização? |
|---|---|---|---|
| `descobrir_capacidades_fotograficas` | público | — | não |
| `obter_proxima_tarefa_fotografica` | admin | `idempotency_key`\* | não (só reserva) |
| `autorizar_geracao_fotografica` | admin | `trabalho_id`\*, `tentativa_id`\*, `credencial`\*, `fornecedor` | **sim (1)** |
| `entregar_fotografia` | admin | `trabalho_id`\*, `tentativa_id`\*, `credencial`\*, `fonte` \| `arquivo_id` \| `arquivo`, `avaliacao`, `publicar`, `aguardar_s`, `cliente` | não |
| `receber_imagem_universal` | admin | `fonte`, `idempotency_key`, `cliente` | não |
| `registrar_avaliacao_imagem` | admin | `tentativa_id`\*, `sha256_arquivo`\*, `notas`\*, `nota_total`\*, `fidelidade_confirmada`\*, `justificativa`\*, `rejeicoes_obrigatorias`, `resultado`, `solicitar_publicacao` | não |
| `solicitar_publicacao_imagem` | admin | `tentativa_id`\* | não (devolve `operacao_id` na hora) |
| `consultar_trabalho_fotografico` | admin | `operacao_id` \| `trabalho_id` \| `tentativa_id` \| `codigo_receita` | não |
| `listar_trabalhos_pendentes` | admin | `categoria`, `limite` | não |
| `reconciliar_trabalhos_fotograficos` | admin | — | não |
| `diagnosticar_producao_universal` | admin | — | não |

Formato das respostas: as ferramentas devolvem `structuredContent`. Quando o servidor **recusa** um pedido (por limite, estado inválido ou hash divergente), a resposta traz `status: "negado"`, `codigo_erro` e uma mensagem em português, com `isError: false`. Isso é uma resposta de negócio, não uma falha. Falhas internas vêm com `isError: true` e um `correlacao_id`. Sempre confira `status`.

O mesmo fluxo existe por REST, em `/api/v1/producao-fotos/` (com `Authorization: Bearer <chave>`):

- `POST tarefa`, `autorizar`, `entregar`, `avaliar-imagem` e `reconciliar`;
- `POST publicacao` (responde 202);
- `GET consulta`, `pendencias` e `diagnostico-universal`;
- `GET capacidades` (público).

Os detalhes estão em `/api/docs` (OpenAPI).

## Modalidades de envio

| | Modalidade | Como | Observação |
|---|---|---|---|
| A | Arquivo do ChatGPT | parâmetro `arquivo` (`openai/fileParams`) | Só funciona em clientes que suportam essa extensão. |
| B | URL HTTPS | `fonte: {tipo:'url', url}` | Proteção SSRF: bloqueia IPs privados, reservados e de link-local; verifica o DNS no momento da conexão; segue no máximo 4 redirecionamentos, todos verificados. |
| C | Base64 | `fonte: {tipo:'base64', dados, mime_type}` | Recomendado até cerca de 1 MB por chamada. |
| D | Fragmentos | `iniciar_transferencia_imagem` → `enviar_fragmento_imagem` (≤ 128 KiB, SHA-256 por fragmento, qualquer ordem) → `finalizar_transferencia_imagem` | Retomável depois de quedas e reinícios; mostra os fragmentos pendentes. |
| E | Upload HTTP | `iniciar_transferencia_imagem` com `modo:'http'` → `PUT` na URL assinada, de uso único e curta duração | A URL completa nunca vai para os logs. |
| F | Id interno | `arquivo_id` devolvido por uma transferência ou por `receber_imagem_universal` | — |
| G | Extensões MCP de arquivo | **Não implementada.** | O protocolo MCP ainda não tem um padrão oficial de envio de arquivos; nada é anunciado sem negociação. |

Todas as modalidades passam pelas mesmas validações. O servidor nunca confia no que o agente declara: o tipo é detectado pelos bytes e o SHA-256 é recalculado.

## Estados

O estado universal (`estado_universal`) é calculado a partir do trabalho, da tentativa, da operação ativa e da transferência aberta. Os estados internos continuam em `photoprod.js`, onde cada transição é validada e registrada em `photo_audit_logs`.

| Estado | Significado |
|---|---|
| `queued` | Na fila. |
| `reserved` | Reservado, ainda sem autorização. |
| `authorized` | Geração autorizada. |
| `generating` | Gerando (fornecedor integrado). |
| `awaiting_upload` | Autorizado, aguardando o envio do arquivo. |
| `generation_unknown` | Autorizado, mas sem evidência de resultado. Pode ser retomado com a imagem, se ela existir, dentro de 24 h. |
| `receiving` | Transferência em andamento. |
| `received` | Bytes guardados e hash confirmado. |
| `awaiting_review` | Aguardando avaliação. |
| `approved` | Aprovada. |
| `rejected` | Reprovada. |
| `processing` | Na fila interna do worker. |
| `publishing` | Publicação em transação. |
| `published` | Publicada, com confirmação no banco. |
| `retry_wait` | Aguardando uma nova tentativa, com espera crescente. |
| `failed` | Falhou. |
| `expired` | Expirada. |
| `cancelled` | Cancelada. |
| `manual_review` | Precisa de revisão humana. |

Regras de evidência:

- Uma imagem só conta como **gerada** quando há evidência dela (arquivo ou resposta do fornecedor).
- Ela só conta como **recebida** depois que os bytes estão persistidos e o SHA-256 foi conferido.
- Ela só conta como **publicada** depois da confirmação no banco.
- Uma geração desconhecida sem arquivo **nunca** é apresentada como imagem recuperável. Depois do prazo de retomada, ela vira `expired`.

## Limites e custos

Configure em Painel → Produção de fotos → Limites, ou com `PUT /api/v1/producao-fotos/limites`:

| Chave | Padrão | Significado |
|---|---|---|
| `limite_global` / `janela_horas` | 5 / 6 | Autorizações por janela móvel. |
| `limite_por_conta` | 0 (desligado) | Limite por usuário dentro da janela. |
| `concorrencia` | 1 | Gerações ocupando o gerador ao mesmo tempo. Uma imagem já recebida **não** bloqueia nada. |
| `intervalo_minimo_min` | 0 | Intervalo mínimo entre autorizações. |
| `orcamento_diario_centavos` / `orcamento_mensal_centavos` | 0 | Orçamento. Fornecedor pago com orçamento 0 = bloqueado. |
| `max_tentativas` | 4 | Tentativas por receita. |
| `espera_avaliacao_h` | 72 | Prazo para uma imagem guardada sem avaliação ir para revisão manual. |
| `automatico_fornecedor` | vazio | Fornecedor integrado que o worker usa sozinho; quando vazio, isso fica desligado. |

Cada fornecedor também pode ter um limite próprio (`limite`, `janela_horas`).

- **Toda autorização conta**, inclusive as de resultado desconhecido. Nada é devolvido quando o resultado é incerto.
- Transferência, avaliação, recuperação, reenvio e publicação não consomem autorização.
- O anexo manual pelo painel não é uma geração e não conta.
- Nenhum ponto do código contorna o limite: a verificação e a gravação acontecem dentro da mesma transação `BEGIN IMMEDIATE`.

## Fornecedores

| id (semente) | Tipo | Modalidade | Estado inicial |
|---|---|---|---|
| `mcp_externo` | Agente MCP externo | externo | ligado |
| `manual` | Anexo pelo painel | manual | ligado |
| `comfyui` | ComfyUI local | integrado (polling) | desligado |
| `http_generico` | Serviço HTTP próprio | integrado (resposta direta, polling ou webhook) | desligado |
| `openai` | API compatível com OpenAI Images (**paga**) | integrado | desligado |
| `google` | Google Imagen (**pago**) | integrado | desligado |

**Interface comum dos adaptadores:**

- `generate({prompt, negative, provider, secret, timeoutMs, callbackUrl})` → `{image}` ou `{externalId, pollAfterS}`;
- `poll({externalId, …})` → `{image}`, `{pending}` ou `{failed}`;
- `webhook(body)`, opcional.

**Configuração** (Painel → Fornecedores → Configurar, ou `PUT /api/v1/producao-fotos/fornecedores/:id`):

- `nome`, `endpoint`, `endpoint_consulta` (com `{id}`), `modelo`, `resolucao`, `parametros` (JSON);
- `timeout_s`, `tentativas`, `intervalo_consulta_s`, `callback`, `consulta`;
- `custo_por_imagem_centavos`, `custo_maximo_centavos`, `limite`, `janela_horas`, `ativo`, `autorizar_custos`.

**Segredos:**

- `chave_api` e `segredo_webhook` são somente escrita. Ficam em `data/photo-provider-secrets.json` (modo 0600) ou nas variáveis `PHOTO_PROVIDER_<ID>_KEY` e `PHOTO_PROVIDER_<ID>_WEBHOOK_SECRET`.
- Nunca aparecem em respostas, logs ou no painel. O painel mostra só "🔑 chave configurada".

**Fornecedores pagos** só funcionam quando há ao mesmo tempo `autorizar_custos`, um custo máximo por imagem e um orçamento configurado. Sem isso, a ativação é recusada (402) e nada é chamado. Por padrão, nenhuma API paga é chamada.

**Regras de segurança dos fornecedores:**

- O endpoint precisa ser http(s) sem credenciais na URL.
- Fornecedores pagos exigem https.
- Redirecionamentos são recusados.
- Respostas acima de 25 MB são recusadas.
- Imagens devolvidas por URL de outro domínio passam pela proteção SSRF.

**Serviço HTTP próprio (`http_generico`):**

- Recebe um `POST {prompt, prompt_negativo, largura, altura, parametros, callback_url?}`.
- Responde com `{imagem_base64}`, `{url}` ou `{id}` (assíncrono).
- No caso assíncrono, o worker consulta `endpoint_consulta`.
- Para usar webhook, o serviço chama `POST /api/v1/producao-fotos/webhook/<id>` com os cabeçalhos:
  - `x-chef-timestamp` (em segundos Unix, janela de 5 min);
  - `x-chef-nonce` (16 a 100 caracteres, uso único);
  - `x-chef-signature: sha256=<hex>`, com HMAC-SHA256 calculado sobre `"<timestamp>." + corpo bruto`.
- Um replay é recusado (409).

**ComfyUI:** em `parametros.workflow` vai o grafo da API do ComfyUI, com os marcadores `{{prompt}}`, `{{negativo}}` e `{{semente}}`. O worker envia o grafo para `/prompt`, consulta `/history/{id}` e baixa a imagem por `/view`.

Imagens 16:9 ou quadradas são recortadas para 3:2 pelo centro. Larguras abaixo de 1200 px são recusadas (`resolucao_insuficiente`).

## Avaliação de qualidade

| Critério | Peso |
|---|---|
| Fidelidade à receita | 30 |
| Realismo | 25 |
| Texturas | 15 |
| Aparência apetitosa | 10 |
| Iluminação | 10 |
| Composição | 5 |
| Ausência de artefatos | 5 |

**Regras de aprovação:**

- Aprovação só com **≥ 95**, `fidelidade_confirmada: true`, nenhuma rejeição obrigatória e uma justificativa de pelo menos 20 caracteres.
- Rejeições obrigatórias: prato incorreto, colagem, montagem, ingredientes incompatíveis, imagem repetida, texto e artefatos evidentes.
- O servidor recusa notas incoerentes (soma diferente do total) e aprovações impossíveis.

**Vínculo com o arquivo:**

- A avaliação fica vinculada ao `sha256` do arquivo guardado.
- Se o arquivo for outro, a avaliação é recusada (`hash_divergente`).
- O worker **nunca inventa** uma avaliação: sem avaliação, nada é publicado.

A imagem final é horizontal 3:2, convertida para WebP de 1536×1024 sem metadados e com a marca-d'água oficial aplicada uma única vez. O original fica guardado.

## Worker e publicação

O worker começa junto com o servidor (`server.js`) e processa `photo_operations`:

- **`publicar`**:
  - Antes de publicar, confere de novo o estado, se a receita ainda existe e se o conteúdo da receita não mudou depois da aprovação.
  - **Se a receita já tem capa, ele para sem trocar** (`capa_existente`).
  - A publicação é feita em transação e confirmada no banco.
  - Quando a falha é definitiva, a operação vai para `manual_review`; o painel tem o botão "Reenviar".
- **`gerar`**: chama o fornecedor integrado.
  - Uma falha com o pedido já enviado e sem resposta clara vira `unknown` e conta no limite.
  - Se o fornecedor recusou explicitamente ou o pedido não chegou, vira `failed`.
- **`consultar`**: faz o polling de pedidos assíncronos até o prazo.
- **Manutenção**: roda a cada minuto. Recupera reservas, confere a integridade dos originais guardados, limpa transferências expiradas e opcionalmente aciona o fornecedor automático.

**Concorrência e idempotência:**

- Um lease (120 s) com heartbeat garante um único processador por operação.
- A `idempotency_key` impede publicar duas vezes (`pub_<tentativa>`).
- Na partida, as operações `running` deste host voltam para a fila.

## Recuperação e reconciliação

`reconciliar_trabalhos_fotograficos` (também roda sozinho na partida e periodicamente):

- **Reserva vencida sem autorização**: volta para a fila sem consumir nada.
- **Imagem já guardada** (gerada ou aprovada) **não expira** com a reserva:
  - aguarda até `espera_avaliacao_h`;
  - depois vai para `manual_review`, com o arquivo intacto.
- **Geração desconhecida ou interrompida sem arquivo**:
  - pode ser retomada com a mesma imagem por 24 h;
  - depois vira `expired`, sem bloquear a fila e sem devolver a autorização.
- **Publicação interrompida** (`uploading`) com o original guardado: volta para `approved` e é publicada de novo pela fila. A publicação é idempotente e não duplica.
- **Lease vencido**: a operação volta para a fila.
- **Arquivo guardado que desapareceu do disco**: vai para `manual_review` (`arquivo_perdido`). O servidor nunca finge que a imagem existe.

Uma receita com geração desconhecida **não bloqueia** as outras. A concorrência considera só as tentativas realmente na etapa de geração.

### Migração `2026_12_photo_engine` e o caso BVTT55

**Backup e preservação:**

- Antes de aplicar a migração, o servidor faz um backup (`VACUUM INTO data/backups/antes-2026_12_photo_engine-<data>.sqlite`, modo 0600).
- Todos os trabalhos, tentativas, avaliações e o histórico são preservados.

**Trabalhos que nunca tiveram arquivo:** são trabalhos em `failed` de receitas publicadas sem capa em que todas as tentativas:

- foram recusas sem prompt explícito (`GERACAO_NAO_INICIADA`), ou
- tiveram reserva expirada sem resultado.

O que acontece com eles:

- voltam para a fila (`pending`, com `last_error = sem_arquivo_recuperavel`);
- tentativas desconhecidas com mais de 24 h viram `expired`;
- não se cria nenhuma autorização artificial e o histórico de autorizações é mantido.

É o caso do **BVTT55 — Smoothie de morango**. A causa original era que a tarefa não trazia um prompt de geração explícito e o gerador recusava. Agora toda tarefa traz `prompt_geracao`, `prompt_negativo` e `prompt_completo`.

## Diagnóstico

`diagnosticar_producao_universal` (ou `GET /api/v1/producao-fotos/diagnostico-universal`; também está no painel) mostra:

- o estado de cada componente (gateway MCP, fornecedores, fila persistente, ingestão, armazenamento, validação, worker com heartbeat, publicação, recuperação e monitoramento);
- os limites e o saldo;
- as falhas por fornecedor em 7 dias;
- os custos do dia e do mês;
- os trabalhos por estado universal;
- as operações com falha ou presas;
- a próxima ação recomendada.

`consultar_trabalho_fotografico` evita repetição sem progresso:

- devolve `consultar_novamente_em_s`, com espera crescente de 5 s a 10 min;
- a partir da 10ª consulta idêntica sem mudança de estado, devolve também `aviso_sem_progresso`.

Logs:

- `docker logs chef 2>&1 | grep mcp.chamada` mostra uma linha JSON por chamada MCP, sem segredos;
- `photo_audit_logs` guarda o histórico de cada trabalho;
- no painel: Produção de fotos → Tentativas, Operações do worker e Erros recentes.

## Segurança

**Acesso e credenciais:**

- As ferramentas de escrita exigem uma chave de administrador. A única ferramenta pública é `descobrir_capacidades_fotograficas`.
- A credencial da tarefa é aleatória (256 bits) e o banco guarda só o SHA-256 dela.
- Não existe endpoint público de upload sem autenticação. A URL de PUT é assinada, de uso único e expira.
- Os logs não registram tokens, chaves nem URLs assinadas completas. O E2E verifica isso.

**Validação dos arquivos:**

- O tipo é detectado pelos bytes reais.
- Limites: 20 MB por arquivo (configurável) e 50 megapixels por imagem, o que protege contra bombas de descompressão.
- A proporção e a resolução são conferidas.
- O SHA-256 é recalculado e há SHA-256 por fragmento.
- Repetições são recusadas por hash exato e por hash perceptual.
- Os ids de arquivo são validados contra path traversal.

**Rede:**

- Proteção SSRF em URLs de imagem: bloqueia IPs privados, de loopback, de link-local e reservados, inclusive depois de redirecionamentos.
- Webhooks usam HMAC, janela de 5 min e nonce de uso único.
- Há limite de taxa nas rotas sensíveis.

**Publicação:**

- A publicação é feita em transação.
- O servidor nunca substitui uma capa existente.
- A `idempotency_key` evita duplicidade.

## Códigos de erro

| Código | Quando |
|---|---|
| `limite_janela`, `limite_fornecedor`, `limite_conta`, `intervalo_minimo` | Um limite foi atingido. A resposta traz `proxima_autorizacao_disponivel`. |
| `orcamento_nao_configurado`, `orcamento_diario`, `orcamento_mensal`, `custo_nao_autorizado` | Problema de custo com um fornecedor pago. |
| `reserva_invalida`, `token_invalido`, `reserva_expirada` | A credencial da tarefa não vale. |
| `nao_autorizada` | Entrega sem autorização de geração. |
| `proporcao_invalida`, `resolucao_insuficiente` | A imagem não é 3:2 ou tem menos de 1200 px. |
| `arquivo_divergente`, `hash_divergente` | Arquivo diferente do já guardado, ou avaliação de outro arquivo. |
| `arquivo_nao_recebido` | Tentativa de avaliar antes de o arquivo chegar. |
| `sem_aprovacao`, `avaliacao_de_outro_arquivo` | Pedido de publicação sem uma aprovação válida. |
| `capa_existente` | A receita já tem capa. Nada é trocado. |
| `imagem_repetida` | A imagem é igual ou quase igual a uma já usada. |
| `producao_pausada` | Um administrador pausou a produção. |
| `fornecedor_timeout`, `fornecedor_indisponivel`, `fornecedor_erro_servidor`, `fornecedor_limite`, `fornecedor_recusou`, `resposta_invalida` | Falhas de fornecedor integrado. |
| `webhook_assinatura`, `webhook_expirado`, `webhook_nonce`, `webhook_repetido` | Webhook recusado. |

## Implantação (Docker / ZimaOS)

1. Atualize a imagem `ghcr.io/incorpore/chef:latest` (no ZimaOS: App → Atualizar, ou `docker pull` + recriar o contêiner). Mantenha o mesmo volume de `/app/data`.
2. Na primeira partida, a migração `2026_12_photo_engine` faz o backup automático em `data/backups/` e cria as tabelas novas. Confira o log da partida.
3. O worker começa sozinho, sem precisar de Redis, GPU ou serviço externo. A variável opcional `PHOTO_WORKER_TICK_MS` define o intervalo do laço (padrão 2000).
4. Reconecte os clientes MCP para recarregar a lista de ferramentas:
   - **ChatGPT**: Configurações → Conectores → Chef → **Atualizar** (ou remova e adicione de novo).
   - **Claude**: reconecte o conector.
   - **Outros clientes**: chamem `tools/list` de novo.
5. No painel, abra Produção de fotos → "Motor 2.0" e confira se todos os componentes estão ✅.

## Exemplos e testes

| Arquivo | O que é |
|---|---|
| `examples/chef-producao-cliente.mjs` | Cliente MCP de referência em Node.js, sem dependências. Faz tarefa → autorizar → fragmentos → entregar → acompanhar. |
| `examples/chef_producao_cliente.py` | O mesmo cliente em Python, só com a biblioteca padrão. |
| `examples/n8n-chef-producao.json` | Modelo de workflow n8n que usa a API REST. Inclui um nó de gerador para você substituir pelo seu. |
| `test/photoengine.test.js` | 24 testes de resistência (`npm test`). Um cliente MCP genérico, sem fileParams, passa por todas as modalidades. Os fornecedores falsos são locais. |
| `scripts/e2e-producao-fotos.mjs` | E2E com o processo real `node server.js`, o **SDK oficial** `@modelcontextprotocol/sdk`, os dois clientes de referência, REST, `kill -9` e reinício. Usa um banco temporário. |

Para rodar o E2E:

```bash
npm i --no-save @modelcontextprotocol/sdk@1
node scripts/e2e-producao-fotos.mjs
```

## Compatibilidade testada

Esta tabela lista só o que foi testado com evidência automatizada:

| Plataforma | Situação |
|---|---|
| SDK oficial MCP (TypeScript, `@modelcontextprotocol/sdk` 1.x) | ✅ Testado no E2E: descoberta, fragmentos e entrega. |
| Cliente JSON-RPC genérico (Node.js e Python) | ✅ Testado (E2E e testes automatizados). |
| REST (chamadas do modelo n8n) | ✅ Chamadas testadas no E2E. **O workflow não foi testado dentro do n8n.** |
| ChatGPT (fileParams) | ✅ Mesmo caminho das versões anteriores, coberto pelos testes. Validar no ChatGPT real depois do deploy. |
| ComfyUI, OpenAI Images, Google Imagen, HTTP próprio | ⚠️ Testados só contra servidores falsos locais com o formato documentado. Nenhuma API real ou paga foi chamada. |
| Claude, Gemini e outros agentes | Não testados. Devem funcionar como qualquer cliente MCP genérico, mas isso não está comprovado. |
