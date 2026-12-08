# Produção fotográfica — Universal Image Production Engine 2.1

Gera, recebe, avalia, processa e publica as capas das receitas com **qualquer** agente que fale MCP (ChatGPT, Claude,
Codex, Gemini, n8n, agentes próprios) ou com um fornecedor configurado no servidor. O servidor é a fonte de verdade:
fila, autorizações, limites, arquivos, avaliações e publicação ficam no banco e no armazenamento do Chef.

> Versão do protocolo: `chef-photo/2` · transferência de arquivos: `chef-img/1` · tudo funciona com chamadas MCP comuns
> (JSON Schema puro). O parâmetro `arquivo` com `openai/fileParams` continua disponível para o ChatGPT, mas nunca é obrigatório.

## 1. Arquitetura

| Componente | Onde | O que faz |
|---|---|---|
| Universal MCP Gateway | `src/mcp.js`, `src/mcp-photoengine.js`, `src/mcp-transfer.js` | Ferramentas MCP (JSON Schema) → API REST `/api/v1/producao-fotos/v2/*` e `/api/v1/imagens/*` |
| Image Provider Registry | `src/photoengine.js` (cadastro), `src/photoproviders.js` (adaptador) | Fornecedores com modo, endpoint, credencial (nome de variável de ambiente), limites, orçamento, timeout, callback/consulta |
| Persistent Job Queue | `photo_jobs`, `photo_generation_attempts`, `photo_operations` | Trabalhos, tentativas (autorizações) e operações do worker; sobrevive a reinícios |
| Universal Image Ingestion | `src/imgxfer.js` | URL https (SSRF/DNS rebinding), Base64/Data URI, fragmentos com SHA-256, upload HTTP assinado, `arquivo_id`, arquivo do ChatGPT — tudo converge para o mesmo serviço |
| Temporary Asset Storage | `data/img-inbox`, `data/img-transfers`, `data/photo-originals`, `data/photo-staging` | Bytes persistidos ANTES de qualquer mudança de estado; cota, expiração e limpeza |
| Image Quality Validation | `photoprod.validateReview` + `registrar_avaliacao_imagem` | Notas 30/25/15/10/10/5/5, mínimo 95, rejeições obrigatórias; avaliação vinculada ao SHA-256 do arquivo |
| Background Processing Worker | `src/photoengine.js` (`start/tick`) | Lease, heartbeat, idempotência, backoff; publica com o cliente desconectado; retoma após reinício |
| Transactional Publishing Engine | `photoprod.publishCore` | Orientação, 3:2 sem deformar, marca-d'água oficial (uma vez), WebP, SHA-256 e hash perceptual, publicação atômica que nunca sobrescreve capa |
| Recovery and Reconciliation | `reconcile()` + `photoprod.recover()` | Reservas vencidas, leases vencidos, publicações pela metade, prazo de recuperação |
| Monitoring and Audit | `photo_audit_logs`, `mcp_call_log`, `diagnosticar_producao_universal`, painel | Toda transição registrada, sem credenciais |

Nada exige GPU, Redis ou serviço pago. Tudo roda no mesmo container (SQLite + sistema de arquivos).

**2.1 — políticas por fornecedor.** Quatro componentes independentes:

| Componente | Onde | Responsável por |
|---|---|---|
| A. Gestão de tarefas | `photoprod.pickCandidate`, `photoengine.nextTask`, `photo_jobs` | seleção, prioridade, reserva, ids, concorrência, sem duplicadas |
| B. Gestão de geração | `src/photopolicy.js` + `photo_providers` | política por fornecedor/conta, autorização, contabilização, circuit breaker, recuperação |
| C. Gateway universal de imagens | `src/imgxfer.js`, `entregar_fotografia` | arquivo nativo OpenAI, Base64, URL https, fragmentos, upload HTTP autenticado, `arquivo_id`. **Não depende de pausa de geração**; imagem já existente entra sem nova autorização |
| D. Worker | `photoengine.start/tick` | validação, qualidade, duplicidade, marca-d'água, WebP, armazenamento, publicação, confirmação e recuperação, com o cliente MCP desconectado |

Não existe mais cota global de geração, pausa global automática por falhas, intervalo global obrigatório nem
autorização exigida para receber uma imagem que já existe (ver §5).

## 2. Estados universais

`queued → reserved → authorized → generating → (receiving) → awaiting_review → approved → processing → publishing → published`

Desvios: `awaiting_upload` (geração registrada, arquivo ainda não chegou), `generation_unknown` (resultado incerto: a
autorização continua contada), `expired` (reserva sem autorização venceu; volta para a fila sem custo), `rejected`,
`retry_wait`, `failed`, `cancelled` (receita excluída, despublicada ou que ganhou capa por outro meio), `manual_review`.

Regras:

- **Gerada** só com confirmação do fornecedor ou evidência do arquivo. **Recebida** só com bytes persistidos e SHA-256 conferido.
  **Publicada** só com confirmação no banco (capa gravada e arquivo final conferido no disco).
- Reserva, autorização e recebimento são etapas separadas.
- Trabalho parado nunca bloqueia o catálogo: a concorrência é configurável (padrão 3) e reservas/autorizações expiram sozinhas.

## 3. Fluxos

| Fluxo | Passos | Autorização de geração |
|---|---|---|
| 1. Geração controlada pelo Chef | reservar → política → autorizar → gerar → receber → validar → publicar | sim (conta na política do fornecedor) |
| 2. Geração externa | reservar (ou identificar) → gerar fora → entregar → validar → publicar | a da reserva, se houver |
| 3. Imagem já existente | `entregar_fotografia { codigo_receita, fonte \| arquivo_id \| arquivo, avaliacao }` → validar → publicar | **não** (não conta em cota; funciona com fornecedores pausados) |
| 4. Processamento pendente | imagem guardada → recuperar → validar → publicar (worker / `reconciliar_trabalhos_fotograficos`) | **não** |

Todos exigem autenticação de administrador, respeitam a propriedade do trabalho, a avaliação ≥ 95 vinculada ao hash,
a detecção de duplicidade e nunca substituem capa existente. No fluxo 3, uma receita com trabalho **ativo** de outro
usuário é recusada (`trabalho_ativo`); com reserva do próprio usuário, a reserva é aproveitada; em revisão manual, a
imagem resolve a revisão; bloqueada, é recusada.

### Fluxo 1 pelo MCP (modo externo)

1. `descobrir_capacidades_fotograficas`
2. `obter_proxima_tarefa_fotografica { idempotency_key }` → `trabalho_id`, `tentativa_id`, prompt, prompt negativo,
   hash do conteúdo, prazo (15 min), modalidades. **Não consome limite.**
3. `autorizar_geracao_fotografica { trabalho_id, tentativa_id, idempotency_key }` → **conta 1 na política do fornecedor** (se ela tiver cota).
   Repetir (mesma ou outra chave) nunca cria segunda autorização para a mesma tentativa.
4. Gere **uma** imagem no seu gerador.
5. `entregar_fotografia { trabalho_id, tentativa_id, fonte | arquivo_id | arquivo, avaliacao, idempotency_key }`
   → devolve na hora `estado` e `operacao_id`. O worker publica sozinho.
6. `consultar_trabalho_fotografico { trabalho_id | operacao_id | codigo_receita }` quando quiser.

Fluxo em etapas (equivalente): `receber_imagem_universal` (com `trabalho_id`/`tentativa_id` para vincular) →
`registrar_avaliacao_imagem { arquivo_sha256, … }` → `solicitar_publicacao_imagem`.

Arquivos grandes: `iniciar_transferencia_imagem` (com `trabalho_id`) → `enviar_fragmento_imagem` (≤ 128 KiB, qualquer
ordem, repetir é seguro) → `consultar_transferencia_imagem` (retomada) → `finalizar_transferencia_imagem` → `entregar_fotografia { arquivo_id }`.

### Se a conversa parar no meio

O trabalho não depende da sessão MCP. Qualquer cliente autenticado **com a mesma conta** pode continuar:
`listar_trabalhos_pendentes { estado: "aguardando_arquivo" }` → `entregar_fotografia` com a **mesma** imagem.
Se a autorização venceu (45 min), o trabalho aparece como `generation_unknown`; a entrega ainda é aceita, sem nova
autorização, até o fim do prazo de recuperação (24 h). Depois disso a tentativa vira `arquivo_irrecuperavel`: o
diagnóstico deixa de sugerir recuperar uma imagem cuja existência nunca foi confirmada e a receita segue elegível.

### Avaliação

Notas: fidelidade 0–30, realismo 0–25, texturas 0–15, aparência apetitosa 0–10, iluminação 0–10, composição 0–5,
ausência de artefatos 0–5. Aprovação: total ≥ 95, `fidelidade_confirmada: true` e nenhuma rejeição obrigatória (prato
incorreto, ingredientes incompatíveis, montagem, colagem, imagem repetida, texto indesejado, artefatos evidentes).
A avaliação vale para o SHA-256 exato do arquivo recebido. Feita pelo dono do trabalho, fica registrada como **agente gerador**; feita por outro
administrador autenticado (ou com `avaliador: "independente"`, como no Painel), como **avaliador independente**. Sem avaliação, a imagem espera: o worker nunca inventa uma. É um julgamento qualitativo,
não uma garantia objetiva de realismo.

### Autorização: identidade, não segredo

Nenhuma ferramenta devolve credencial, token ou segredo ao modelo, e nenhuma exige um. `trabalho_id` e `tentativa_id`
são só identificadores. Em cada chamada o servidor confere:

- o **usuário autenticado** (OAuth, chave de API ou sessão) e o papel de administrador;
- a **propriedade**: o trabalho e a tentativa pertencem a quem os reservou/autorizou (`owner_user_id`). Outro usuário
  recebe `trabalho_de_outro_usuario` (403). Exceções: avaliação independente por outro administrador e publicação pelo
  administrador que registrou a aprovação;
- o **estado**, a **validade** (reserva 15 min, autorização 45 min, recuperação 24 h), a **política do fornecedor** e a
  **idempotência** (`idempotency_key`; nunca duas autorizações para a mesma tentativa).

Sem identidade: `nao_autenticado` (401, com `WWW-Authenticate` apontando os metadados OAuth). Clientes antigos que ainda
enviam `credencial`/`token_autorizacao` continuam funcionando: o campo é opcional e, se vier, precisa conferir.
Motivo da mudança: o ChatGPT bloqueou `autorizar_geracao_fotografica` quando o modelo precisava repassar a credencial
recebida de outra ferramenta (comportamento esperado de uma camada de segurança contra vazamento de segredos).

As ferramentas marcadas `readOnlyHint` não gravam nada (a recuperação de reservas vencidas roda no worker, a cada
minuto, e nas operações de escrita). Ferramentas que sobrescrevem ou removem dados são `destructiveHint`.

## 4. Ferramentas MCP

| Ferramenta | Uso |
|---|---|
| `descobrir_capacidades_fotograficas` | Modalidades, formatos, limites, estados, modos, exemplos |
| `obter_proxima_tarefa_fotografica` | Reserva (sem autorização) |
| `autorizar_geracao_fotografica` | Autorização atômica, com limites |
| `receber_imagem_universal` | Recebe e persiste (vínculo opcional ao trabalho) |
| `registrar_avaliacao_imagem` | Avaliação ligada ao hash |
| `solicitar_publicacao_imagem` | Enfileira a publicação; devolve `operacao_id` |
| `entregar_fotografia` | Recebe + avalia + enfileira em uma chamada (preferencial) |
| `consultar_trabalho_fotografico` | Estado, progresso, arquivo, avaliação, operação, erros, próxima ação |
| `listar_trabalhos_pendentes` | Por estado ou grupo |
| `reconciliar_trabalhos_fotograficos` | Recuperação e reconciliação |
| `diagnosticar_producao_universal` | Diagnóstico por componente |
| `gerar_com_fornecedor` | Modo integrado |
| `listar_fornecedores_fotograficos` | Fornecedores, política, circuito, pausa, cota local e contadores de 7 dias |
| `consultar_politica_fornecedor` | Política de um fornecedor e valores aceitos |
| `configurar_politica_fornecedor` | Altera a política (administrador; auditado; `destructiveHint`) |
| `obter_status_fornecedor` | Estado, cota, última falha, contadores e histórico de erros de um fornecedor |
| `pausar_fornecedor_fotografico` / `retomar_fornecedor_fotografico` | Pausa/retoma **só** um fornecedor |
| `obter_status_producao_fotografica` | Visão geral (campos antigos = política do ChatGPT; `fornecedores` = todos) |
| `iniciar/enviar/consultar/finalizar/cancelar_transferencia_imagem` | Fragmentos MCP e upload HTTP |

As ferramentas anteriores (`solicitar_proxima_fotografia`, `concluir_fotografia`, `concluir_fotografia_universal`,
`publicar_fotografia_validada` etc.) continuam funcionando, com as mesmas regras; `solicitar_proxima_fotografia` usa a
política do fornecedor `chatgpt` (aceita `fornecedor: "chatgpt-agendado"`). `registrar_resultado_geracao` aceita também
`solicitacao_enviada`, `iniciada` e `nao_iniciada`.

## 5. Políticas por fornecedor, circuit breaker e contabilização (2.1)

### Política (Painel → Produção de fotos → Fornecedores e políticas → **Política**, ou `configurar_politica_fornecedor`)

Cada linha de `photo_providers` é uma integração (fornecedor + conta + modelo + modalidade). **Todos os limites são
opcionais**: 0, vazio ou `cota_ativa: false` = nenhuma restrição artificial do Chef.

| Campo | O que é |
|---|---|
| `ativo`, `nome`, `modelo`, `conta`, `modalidade` | identificação (`interativo`, `agendado`, `api`, `local`, `manual`, `externo`) |
| `cota_ativa`, `limite_geracoes`, `janela_horas` | cota local em janela móvel (opcional) |
| `grupo_cota` | integrações que dividem a MESMA restrição real (ex.: ChatGPT interativo e agendado na mesma conta) |
| `intervalo_minimo_segundos`, `concorrencia` | intervalo e trabalhos ativos deste fornecedor |
| `custo_centavos`, `orcamento_diario_centavos`, `orcamento_mensal_centavos` | custo conhecido e orçamento |
| `protecao_falhas`, `falhas_para_pausar`, `pausa_minutos`, `recuperacao` | circuit breaker deste fornecedor (`meio_aberto`, `automatica`, `manual`) |
| `contabilizacao` | quando devolver capacidade de geração não iniciada (`liberar_verificada`, `conservadora`, `liberar_declarada`) |
| `cliente_identificado_por` | expressão regular sobre o cliente OAuth / nome da chave de API / user-agent: o cliente reconhecido **só** pode gerar por esta política (omitir ou trocar `fornecedor` não contorna a cota) |
| `limites_api` | limites específicos da API (informativos) |

### Políticas iniciais (migração `2026_12_photo_policies_v21`)

| Fornecedor | Política |
|---|---|
| `chatgpt` (interativo) | cota **local e conservadora** 5 em 6 h (o valor global antigo, se tinha sido alterado, é migrado para cá); grupo `openai-chatgpt`; pausa 60 min após 3 falhas técnicas seguidas, só dele; reconhece clientes `openai\|chatgpt`. **Não é** uma afirmação sobre a cota oficial da OpenAI |
| `chatgpt-agendado` | mesmo grupo de cota (mesma conta); proteção própria (3 falhas → 120 min) que distingue indisponibilidade da ferramenta, falha de integração e falha de geração; contabilização `conservadora`; não afeta o uso interativo |
| `mcp-externo` | agente MCP genérico: **sem cota artificial** |
| `gerador-local` | modelo próprio (desativado até ser configurado): sem cota artificial; concorrência conforme o hardware (`concorrencia`) |
| `manual` | envio manual / imagem já existente: sem cota de geração |
| outros cadastrados | cota só se o administrador ligar |

### Circuit breaker por integração

`CLOSED` → N falhas técnicas seguidas → `OPEN` (só esta integração; tempo configurável) → fim da pausa → `HALF_OPEN`
(uma única tentativa de teste) → sucesso comprovado (arquivo recebido ou "gerada") → `CLOSED`; nova falha → `OPEN`.
`DISABLED` = proteção desligada. `recuperacao: automatica` pula o teste; `manual` só volta com `retomar_fornecedor_fotografico`.

- Contam: `nao_iniciada`, `indisponibilidade_ferramenta`, `falha_integracao`, `falha_geracao`. Não contam: recusa de
  conteúdo pelo gerador e resultado desconhecido (o cliente que some não é falha do fornecedor).
- Falhas de publicação, banco ou disco são de **infraestrutura**: contam num contador próprio e, na 3ª seguida,
  geram alerta ao administrador — **não pausam a geração**.
- Pausa global só por decisão do administrador (`pausar_producao_fotografica`, manutenção/incidente): bloqueia novas
  reservas e autorizações; o recebimento continua e as publicações esperam na fila (sem gastar execuções) até retomar.

### Contabilização

Eventos separados por tentativa: reservada, autorizada (`authorized_at`), solicitação enviada (`request_sent_at`),
iniciada (`started_at`), concluída, não iniciada / recusada / desconhecida (`outcome`), imagem recebida
(`file_sha256`), validada (avaliação), publicada (`published_at`). Contadores independentes por fornecedor (7 dias):
autorizações, contadas na cota, liberadas, gerações efetivas, solicitações enviadas, falhas, não iniciadas, recusadas,
desconhecidas, imagens recebidas, publicadas, custo conhecido e tempo médio até a publicação.

- **Capacidade só volta com evidência confiável** de que a geração não começou: o próprio Chef viu o pedido não sair,
  ou o fornecedor recusar na submissão (HTTP 4xx) — `liberar_verificada` (padrão). Declaração do cliente só devolve se
  o administrador escolher `liberar_declarada` para aquela integração. `conservadora` nunca devolve.
- Resultado **desconhecido nunca devolve** (continua contando até ser reconciliado).
- Liberar não apaga nada: a tentativa fica no histórico com `counts_quota = 0`, `released_at`, `release_reason` e o
  evento `cota.liberada` na auditoria; quando não libera, `cota.mantida`.
- Nada disso serve para contornar limites de fornecedores: a cota local é uma política do Chef, e um cliente
  reconhecido pela política do ChatGPT não pode trocar de fornecedor.

### Proteções de infraestrutura (Painel → Proteções de infraestrutura, ou `PUT /producao-fotos/v2/configuracao`)

| Chave | Padrão | |
|---|---|---|
| `limite_global` / `janela_horas` | **0** / 6 | teto de gerações de TODAS as integrações somadas (0 = desligado) |
| `concorrencia` | 10 | trabalhos ativos ao mesmo tempo (proteção de recursos) |
| `intervalo_minimo_segundos` | 0 | entre autorizações de qualquer integração (0 = desligado) |
| `limite_por_conta` | 0 | por conta, na janela (0 = sem) |
| `max_tentativas` | 4 | gerações por receita antes de `failed` (proteção contra laço; liberadas não contam) |
| `orcamento_diario_centavos` / `orcamento_mensal_centavos` | 0 | só com fornecedores que têm custo |
| `reserva_minutos` / `autorizacao_minutos` | 15 / 45 | prazos |
| `recuperacao_horas` | 24 | entrega sem nova geração |
| `worker_intervalo_ms` / `worker_lease_segundos` / `operacao_max_execucoes` | 2000 / 120 / 6 | worker |
| `consultas_sem_progresso` | 30 | modo integrado |

Transferência, avaliação, recuperação e publicação de imagem existente não consomem nada. Gerações feitas fora do Chef
não chegam ao servidor e não podem ser contadas.

## 6. Fornecedores

Cadastro em `POST /api/v1/producao-fotos/v2/fornecedores` (ou no painel). Campos: `id`, `nome`, `tipo`
(`mcp_externo`, `http_generico`, `openai`, `google`, `comfyui`, `local`, `personalizado`), `modo` (`externo`/`integrado`),
`ativo`, `endpoint`, `endpoint_consulta` (com `{id}`), `credencial_env`, `segredo_webhook_env`, `formatos`, `largura`,
`altura`, `parametros`, `timeout_segundos`, `max_tentativas`, `custo_centavos`, `pago`, os campos de política (§5),
`autorizar_pago`, `orcamento_diario_centavos`, `orcamento_mensal_centavos`, `suporta_callback`, `suporta_consulta`,
`permitir_rede_local`.

- **Credenciais**: só o NOME da variável de ambiente vai para o banco (ex.: `"credencial_env": "MEU_GERADOR_TOKEN"`);
  defina o valor no `docker-compose.yml`. Diagnóstico e logs mostram apenas se está definida.
- **Pagos**: nada roda sem `"pago": true` + `"autorizar_pago": true` explícito do administrador (fica registrado quem autorizou).
- **Integração direta implementada e testada**: `http_generico`. Contrato:
  - `POST endpoint` `{ prompt, prompt_negativo, largura, altura, formato, referencia, callback_url? }`
    → `{ imagem_base64 | imagem_url }` (síncrono) ou `{ id }` (assíncrono);
  - `GET endpoint_consulta` → `{ status: "pendente" | "concluido" | "falhou", imagem_base64?, imagem_url? }`;
  - webhook `POST /api/v1/producao-fotos/fornecedores/{id}/webhook` com `X-Chef-Timestamp` (segundos, janela de 5 min)
    e `X-Chef-Assinatura = hex(HMAC-SHA256(segredo, "timestamp.corpo"))`; repetição bloqueada.
- **OpenAI, Google, ComfyUI e outros**: entram como agentes MCP externos (o agente gera e entrega) ou por um serviço
  compatível com `http_generico` mantido por você. O Chef não usa endpoints privados, automação de contas nem nada que
  contorne limites de fornecedores. Não declaramos compatibilidade direta com plataformas que não foram testadas.
- Segurança do adaptador: https obrigatório (http só com `permitir_rede_local`), rede interna bloqueada na conexão
  (DNS rebinding), resposta limitada, imagem por URL baixada pelo serviço protegido do recebimento, validação binária.
- Resultado incerto (queda, timeout, HTTP 5xx depois do envio) vira `generation_unknown` e continua contando; o Chef
  nunca reenvia o mesmo pedido por conta própria (seria uma segunda geração). Pedido que comprovadamente não saiu
  (endereço bloqueado, credencial ausente, conexão recusada antes de enviar) ou recusado na submissão (HTTP 4xx) é
  "não iniciada verificada": libera a capacidade conforme a política e conta só no circuito deste fornecedor.

## 7. Modo manual

Painel → Produção de fotos → **Anexar foto manualmente** (ou `POST /producao-fotos/v2/manual`): código da receita, arquivo
e avaliação. Mesmas validações; não substitui capa existente; não conta em cota de geração. Pelo MCP, o equivalente
para qualquer cliente autenticado é o fluxo 3 (`entregar_fotografia` com `codigo_receita`).

**Avaliar imagem recebida sem avaliação.** Quando um agente entrega a imagem sem avaliar (por exemplo, pelo fluxo n8n), o trabalho fica em "aguardando avaliação". Na tabela *Trabalhos ativos e pendentes*, o botão **Ver e avaliar** abre a prévia do arquivo guardado e o formulário de notas.

- Quem avalia é você, como **avaliador independente**, e a avaliação fica vinculada ao SHA-256 do arquivo exato.
- Se a imagem for aprovada, o painel pede a publicação e o worker conclui.

## 8. Implantação Docker

Nada novo para instalar: o worker inicia junto com o servidor (`node scripts/docker-start.js`). Volumes `data/` e
`uploads/` precisam persistir (fila, originais e operações ficam neles).

```bash
# 1) Backup ANTES de atualizar
docker compose stop chef
cp -a data data.bak-$(date +%Y%m%d%H%M) && cp -a uploads uploads.bak-$(date +%Y%m%d%H%M)
# 2) Atualizar
docker compose pull && docker compose up -d
# 3) Conferir
docker compose logs --tail=50 chef   # "Motor fotográfico" e migração 2026_12_photo_policies_v21
```

**Atualização para a 2.1.** A migração `2026_12_photo_policies_v21` (backup automático antes):

1. acrescenta colunas de política e de estado do circuito em `photo_providers` e de contabilização em
   `photo_generation_attempts` (nada é apagado; anexos manuais passam a `counts_quota = 0`);
2. move o limite global (`limite_global`/`janela_horas`/`intervalo_minimo_segundos`) para a política do `chatgpt` e guarda
   os valores antigos em `photo_engine_settings.backup_v20`;
3. cria `chatgpt-agendado`, `manual` e `gerador-local` (desativado) e deixa `mcp-externo` sem cota;
4. se o controlador estava em pausa automática global (`circuit_open`), converte em pausa **só do `chatgpt`** até o
   mesmo horário e registra na auditoria (`migracao.v21`);
5. trabalhos interrompidos são reconciliados pelo worker como antes (nenhuma autorização artificial).

**Rollback.** Volte a imagem Docker anterior e desfaça só esta migração:
`docker compose run --rm chef node scripts/migrate.js down 2026_12_photo_policies_v21` (restaura `limite_global`,
`janela_horas` e `intervalo_minimo_segundos` da 2.0; colunas novas ficam, vazias e inofensivas). Ou restaure o backup
`data/backups/antes-2026_12_photo_policies_v21-*.db`. Receitas, fotos, trabalhos e histórico são preservados nos dois casos.

Ao iniciar, se houver migração pendente num banco com dados, o Chef grava antes uma cópia consistente em `data/backups/antes-<migração>-<data>.db` (`VACUUM INTO`; desligável com `MIGRATION_BACKUP=off`). Se o backup falhar, a migração não roda. A migração `2026_12_photo_engine_v2` cria `photo_operations`, `photo_providers`, `photo_engine_settings` e
`photo_worker_state`, acrescenta colunas vazias e **não** cria autorizações: só registra na auditoria o estado real de
cada trabalho pendente (ex.: "nenhum arquivo confirmado no servidor"). Desfazer: `node scripts/migrate.js down 2026_12_photo_engine_v2`
(remove só as tabelas novas; receitas, fotos e histórico não são tocados).

Variáveis opcionais: `PHOTO_WORKER=off` (desliga o worker neste processo — use só se rodar outro processo dedicado),
as variáveis de credencial dos fornecedores e `BASE_URL` (necessária para `callback_url` em webhooks).

## 9. Diagnóstico

`diagnosticar_producao_universal` (ou Painel) mostra: gateway, fornecedores (limites, falhas, credencial definida),
fila por grupo e operações por estado, recebimento e transferências interrompidas, armazenamento, qualidade, worker
(heartbeat, leases vencidos, último erro), publicação (sharp, marca-d'água, banco), recuperação e limites, com a próxima ação.

| Sintoma | Causa provável | Ação |
|---|---|---|
| `concorrencia_esgotada` | trabalhos ativos = limite de concorrência | aguardar (expiram sozinhos) ou aumentar `concorrencia` |
| `limite_fornecedor` | cota local daquele fornecedor (ex.: ChatGPT 5 em 6 h) | aguardar `proxima_autorizacao_disponivel` ou usar outro fornecedor; imagem já existente pode ser entregue (fluxo 3) |
| `fornecedor_em_pausa` | N falhas técnicas seguidas naquele fornecedor | aguardar a tentativa de teste ou `retomar_fornecedor_fotografico`; os demais seguem |
| `fornecedor_pausado` | pausa administrativa do fornecedor | `retomar_fornecedor_fotografico` |
| `fornecedor_incompativel` | cliente reconhecido por outra política (ex.: ChatGPT) | usar o fornecedor indicado em `fornecedores_permitidos` |
| `limite_infraestrutura` | teto global opcional ligado | aumentar ou zerar `limite_global` |
| trabalho em `awaiting_review` | ninguém avaliou | `registrar_avaliacao_imagem` |
| `generation_unknown` | conversa caiu / fornecedor não respondeu | entregar a MESMA imagem se ela existir; senão, nada |
| operação `retry_wait` | falha técnica na publicação | o worker tenta de novo com backoff |
| leases vencidos | processo caiu | `reconciliar_trabalhos_fotograficos` (o worker também retoma) |

## 10. Recuperação

- Reinício durante transferência: fragmentos ficam no disco; `consultar_transferencia_imagem` lista os pendentes.
- Reinício durante processamento ou publicação (inclusive `kill -9`): na partida, as operações `running` do processo anterior voltam para a fila na hora, sem esperar o lease vencer. Um trabalho interrompido no meio da publicação, com a imagem aprovada guardada, volta para "aprovada" e não para "reserva expirou". O worker refaz a publicação a partir do original, sem nova geração e sem consumir autorização.
- Reinício durante publicação: se a capa já foi gravada, só reconcilia; se o arquivo final foi preparado, conclui a
  partir dele; senão, refaz. Nunca publica duas vezes (índice único de operação viva por tentativa + capa só se vazia).
- Receita alterada, excluída ou que ganhou capa durante o trabalho: nada é publicado; a capa existente é preservada.

## 11. Reconectar clientes MCP

O endereço continua `https://SEU-SITE/mcp`. Depois de atualizar, peça ao cliente para listar as ferramentas de novo
(no ChatGPT: atualizar o conector; no Claude: reconectar o conector ou reiniciar o Claude Code; em agentes próprios:
`tools/list`). As ferramentas novas aparecem para contas de administrador.

## 12. Exemplos

- `examples/produzir-fotografia.mjs` — cliente MCP genérico de referência (Node.js, sem dependências): fluxo completo,
  envia uma imagem local **inteira por chamadas MCP** (fragmentos).
- `examples/produzir_fotografia.py` — o mesmo em Python (só biblioteca padrão).
- `examples/n8n-chef-producao-fotografica.json` — fluxo n8n (tarefa → autorização → gerar → entregar → consultar).
- `scripts/e2e-producao-fotos.mjs` — teste ponta a ponta com o **processo real** `node server.js`. Usa um banco temporário e nunca o catálogo real. Ele cobre:
  - descoberta e fluxo completo pelo **SDK oficial** `@modelcontextprotocol/sdk` (fragmentos fora de ordem);
  - publicação depois que o cliente desconecta;
  - os dois clientes de referência;
  - as chamadas REST do modelo n8n, incluindo a avaliação posterior por outro avaliador;
  - `kill -9` durante a publicação e o reinício;
  - a política local do ChatGPT (5 autorizações em 6 h) e o mcp-externo sem cota;
  - a ausência de publicação duplicada;
  - a ausência de credenciais nos logs.

  Para rodar: `npm i --no-save @modelcontextprotocol/sdk@1 && node scripts/e2e-producao-fotos.mjs`.

## 13. Guia para agentes externos (qualquer cliente MCP)

1. Autentique (OAuth ou `Authorization: Bearer <chave de API>` de um administrador). Não existe segredo por trabalho.
2. `descobrir_capacidades_fotograficas` → modalidades de envio e `fornecedores` ativos com a política de cada um.
3. Escolha o seu fornecedor (`fornecedor`): se o seu cliente for reconhecido por uma política (ex.: ChatGPT), ela é
   obrigatória; senão o padrão é `mcp-externo` (sem cota artificial). Para um gerador próprio, peça ao administrador um
   fornecedor com a política adequada.
4. Gerar: `obter_proxima_tarefa_fotografica` → `autorizar_geracao_fotografica` → gere UMA imagem →
   `registrar_resultado_geracao` (opcional: `solicitacao_enviada`, `iniciada`, `nao_iniciada`, `falha`…) →
   `entregar_fotografia` (Base64, URL https, `arquivo_id` de fragmentos/upload HTTP ou `arquivo` nativo do ChatGPT).
5. Já tem a imagem? `entregar_fotografia { codigo_receita, fonte, avaliacao, idempotency_key }` — sem autorização.
6. Avalie com honestidade (critérios do §3). Sem avaliação confiável, entregue sem `avaliacao`: a imagem fica
   aguardando um avaliador e não é publicada.
7. Pode desconectar: `consultar_trabalho_fotografico` depois. Erros 423/429 trazem o motivo, o fornecedor e
   `proxima_autorizacao_disponivel`; nunca afetam outros fornecedores.

Compatibilidade **testada** automaticamente (cliente MCP genérico por JSON-RPC, testes `photopolicy`, `imgxfer`,
`photoengine` e E2E com o SDK oficial): Base64, URL, fragmentos, upload HTTP autenticado e o **formato** do arquivo
nativo OpenAI (simulado com servidor local). O ChatGPT real não é exercitado por estes testes.
