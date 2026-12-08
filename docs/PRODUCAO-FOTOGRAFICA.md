# Produção fotográfica — Universal Image Production Engine 2.0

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

## 3. Fluxo pelo MCP (modo externo)

1. `descobrir_capacidades_fotograficas`
2. `obter_proxima_tarefa_fotografica { idempotency_key }` → `trabalho_id`, `tentativa_id`, prompt, prompt negativo,
   hash do conteúdo, prazo (15 min), modalidades. **Não consome limite.**
3. `autorizar_geracao_fotografica { trabalho_id, tentativa_id, idempotency_key }` → **conta 1 no limite**.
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
- o **estado**, a **validade** (reserva 15 min, autorização 45 min, recuperação 24 h), o **limite** (5 em 6 h) e a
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
| `iniciar/enviar/consultar/finalizar/cancelar_transferencia_imagem` | Fragmentos MCP e upload HTTP |

As ferramentas anteriores (`solicitar_proxima_fotografia`, `concluir_fotografia`, `concluir_fotografia_universal`,
`publicar_fotografia_validada` etc.) continuam funcionando, com as mesmas regras e o mesmo limite.

## 5. Limites (Painel → Produção de fotos → Limites e prazos, ou `PUT /producao-fotos/v2/configuracao`)

| Chave | Padrão | |
|---|---|---|
| `limite_global` / `janela_horas` | 5 / 6 | autorizações em qualquer janela móvel |
| `concorrencia` | 3 | trabalhos ativos ao mesmo tempo |
| `intervalo_minimo_segundos` | 0 | entre autorizações |
| `limite_por_conta` | 0 | por conta, na janela (0 = sem) |
| `max_tentativas` | 4 | por receita |
| `orcamento_diario_centavos` / `orcamento_mensal_centavos` | 0 | só com fornecedores que têm custo |
| `reserva_minutos` / `autorizacao_minutos` | 15 / 45 | prazos |
| `recuperacao_horas` | 24 | entrega sem nova geração |
| `worker_intervalo_ms` / `worker_lease_segundos` / `operacao_max_execucoes` | 2000 / 120 / 6 | worker |
| `consultas_sem_progresso` | 30 | modo integrado |

Contabilização: atômica (transação `BEGIN IMMEDIATE`). Toda autorização conta, inclusive falha e resultado desconhecido;
nenhuma devolve saldo. Transferência, avaliação, recuperação e publicação de imagem existente não consomem nada.
Foto anexada manualmente pelo administrador não é geração e não conta. Gerações feitas fora do Chef não chegam ao
servidor e não podem ser contadas.

## 6. Fornecedores

Cadastro em `POST /api/v1/producao-fotos/v2/fornecedores` (ou no painel). Campos: `id`, `nome`, `tipo`
(`mcp_externo`, `http_generico`, `openai`, `google`, `comfyui`, `local`, `personalizado`), `modo` (`externo`/`integrado`),
`ativo`, `endpoint`, `endpoint_consulta` (com `{id}`), `credencial_env`, `segredo_webhook_env`, `formatos`, `largura`,
`altura`, `parametros`, `limite_janela`, `janela_horas`, `timeout_segundos`, `max_tentativas`, `custo_centavos`, `pago`,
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
- Resultado incerto (queda, timeout, HTTP 5xx depois do envio) vira `generation_unknown`; o Chef nunca reenvia o
  mesmo pedido por conta própria (seria uma segunda geração).

## 7. Modo manual

Painel → Produção de fotos → **Anexar foto manualmente** (ou `POST /producao-fotos/v2/manual`): código da receita, arquivo
e avaliação. Mesmas validações; não substitui capa existente; não conta no limite de geração.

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
docker compose logs --tail=50 chef   # "Motor fotográfico" e migração 2026_12_photo_engine_v2
```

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
| `limite_janela` | 5 autorizações em 6 h | aguardar `proxima_autorizacao_disponivel` |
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
  - o limite de 5 autorizações em 6 h;
  - a ausência de publicação duplicada;
  - a ausência de credenciais nos logs.

  Para rodar: `npm i --no-save @modelcontextprotocol/sdk@1 && node scripts/e2e-producao-fotos.mjs`.
