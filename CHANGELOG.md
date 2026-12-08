# Changelog

## 2026-12 — Universal Image Production Engine 2.1 (políticas por fornecedor)

- **Fim das restrições globais de geração:** não existe mais cota global (5 em 6 h), pausa global automática após 3 falhas técnicas, intervalo global obrigatório nem autorização para receber imagem que já existe. O limite antigo virou a política **local e conservadora** do `chatgpt` (5 em 6 h, grupo `openai-chatgpt`).
- **Política por fornecedor/conta** (`src/photopolicy.js`, migração `2026_12_photo_policies_v21`): cota opcional com grupo de cota, intervalo, concorrência, custo e orçamento, falhas para pausar, duração da pausa, recuperação (meio-aberto, automática, manual), contabilização (`liberar_verificada`, `conservadora`, `liberar_declarada`) e cliente obrigado a usar a política. Fornecedores iniciais: `chatgpt`, `chatgpt-agendado`, `mcp-externo` (sem cota), `manual`, `gerador-local`.
- **Circuit breaker por integração** (CLOSED, OPEN, HALF_OPEN, DISABLED): a falha de um fornecedor nunca para os outros nem o recebimento/publicação. Falhas de publicação/banco viram alerta de infraestrutura, sem pausar a geração.
- **Contabilização separada:** solicitação enviada, iniciada, não iniciada, recusada, desconhecida, recebida, publicada. A capacidade só volta com evidência verificada pelo Chef (ou declaração, se o administrador escolher); desconhecido nunca devolve. Histórico sempre preservado (`counts_quota`, `released_at`, `release_reason`, eventos `cota.liberada`/`cota.mantida`).
- **Imagem já existente** (fluxo 3): `entregar_fotografia { codigo_receita, … }` recebe, valida e publica sem autorização de geração, inclusive com fornecedores pausados.
- **Pausa de manutenção** (`pausar_producao_fotografica`) bloqueia só novas reservas/autorizações; o recebimento continua e a publicação espera na fila sem gastar execuções.
- **Ferramentas MCP novas:** `listar_fornecedores_fotograficos`, `consultar_politica_fornecedor`, `configurar_politica_fornecedor`, `obter_status_fornecedor`, `pausar_fornecedor_fotografico`, `retomar_fornecedor_fotografico` (+ REST e OpenAPI). `registrar_resultado_geracao` aceita `solicitacao_enviada`, `iniciada`, `nao_iniciada`.
- **Painel:** tabela "Fornecedores e políticas" (estado do circuito, pausa, cota local, contadores de 7 dias, última falha), pausar/retomar por fornecedor e formulário de política; "Proteções de infraestrutura" no lugar de "Limites".
- **Testes:** `test/photopolicy.test.js` (aceitação A–H + rollback). Testes antigos ajustados ao novo código de erro (`limite_fornecedor`) e à ausência de pausa global.
- **Rollback:** `node scripts/migrate.js down 2026_12_photo_policies_v21` com a imagem anterior (restaura o limite global da 2.0; nada é apagado).

## 2026-12 — Segurança e compatibilidade MCP 2.0 (bloqueio no ChatGPT)

- **Causa:** `obter_proxima_tarefa_fotografica` devolvia uma `credencial` (segredo de alta entropia) que o modelo precisava repassar a `autorizar_geracao_fotografica`. A camada de segurança do ChatGPT bloqueia esse repasse de segredo entre ferramentas.
- **Autorização por identidade:** nenhuma ferramenta devolve ou exige credencial/token (`credencial`, `token_autorizacao`, `credencial_retomada` saíram das respostas e dos campos obrigatórios). O servidor confere o usuário autenticado, a propriedade do trabalho (`owner_user_id`, migração `2026_12_photo_owner`, preenchida a partir da auditoria sem apagar nada), o estado, a validade, o limite e a idempotência. Outro usuário recebe `trabalho_de_outro_usuario`. Clientes antigos que ainda enviam a credencial continuam funcionando (campo opcional, conferido se vier).
- **Somente leitura de verdade:** `obter_status_producao_fotografica`, `diagnosticar_producao_fotografica`, `obter_relatorio_producao_fotografica` e `diagnosticar_producao_universal` gravavam no banco (recuperação de reservas). A recuperação passou para o worker (a cada minuto) e para as operações de escrita.
- **Anotações revisadas:** ferramentas que sobrescrevem dados agora são `destructiveHint` (atualizar_receita, definir_capa, definir_video, definir_foto_do_passo, substituir_foto_galeria, usar_foto_gratis, alterar_configuracoes, seo_automatico, atualizar_categoria/produto/preço, moderar_comentario, restaurar_receitas_removidas, reconciliar/recuperar trabalhos).
- **Diagnóstico:** o histórico de chamadas inclui as ferramentas do motor 2.0 (antes ficavam de fora).
- **Testes:** `test/mcp-security.test.js` (reserva, autorização, recebimento, avaliação, entrega, publicação, recuperação, sem autenticação, trabalho de outro usuário, idempotência, limite, regressão de `readOnlyHint`, anotações). Exemplos, n8n e E2E atualizados.

## 2026-12 — Motor 2.0: correções e acréscimos

- **Correção (reinício durante a publicação):** depois de um `kill -9` ou de uma atualização do contêiner no meio de uma publicação, a recuperação marcava a imagem aprovada como "reserva expirou" (`retry_wait`). A operação ficava presa ao lease do processo morto. Agora:
  - as operações `running` do processo anterior voltam para a fila na partida;
  - o trabalho volta para "aprovada";
  - a publicação acontece uma única vez, sem nova geração.
  - Teste de regressão: `4b` em `test/photoengine.test.js`.
- **Painel:** botão "Ver e avaliar" para imagens recebidas sem avaliação. Mostra a prévia do arquivo guardado; a avaliação é independente e vinculada ao SHA-256, e a publicação é pedida em seguida.
- **E2E real** (`scripts/e2e-producao-fotos.mjs`): servidor real, SDK oficial MCP, clientes Node e Python, REST, `kill -9` e reinício.
- **Testes:** a limpeza do diretório temporário não falha mais quando o cache de imagens ainda está gravando (`ENOTEMPTY` intermitente no CI).

## 2026-12 — Universal Image Production Engine 2.0

### Novo
- **Reserva separada da autorização**: `obter_proxima_tarefa_fotografica` reserva (não consome limite; expira em 15 min sem custo) e `autorizar_geracao_fotografica` autoriza atomicamente uma geração (nunca duas para a mesma tentativa).
- **Entrega em uma chamada** (`entregar_fotografia`): recebe a imagem por qualquer modalidade, persiste os bytes, registra a avaliação vinculada ao SHA-256 e enfileira a publicação; responde na hora com `operacao_id`.
- **Worker persistente no servidor** (`photo_operations`): lease, heartbeat, idempotência, backoff e retomada após reinício; publica com o cliente MCP desconectado. Nunca inventa avaliação.
- **Avaliação vinculada ao hash** (`registrar_avaliacao_imagem`), inclusive por avaliador independente.
- **Estados universais** e ferramentas `consultar_trabalho_fotografico`, `listar_trabalhos_pendentes`, `reconciliar_trabalhos_fotograficos`, `diagnosticar_producao_universal`, `descobrir_capacidades_fotograficas`, `solicitar_publicacao_imagem`, `gerar_com_fornecedor`.
- **Registro de fornecedores** (`photo_providers`) com limites, orçamento, timeout, tentativas, credencial por variável de ambiente; **modo integrado** `http_generico` com consulta (polling) ou **webhook autenticado** (HMAC + carimbo de tempo + anti-repetição); fornecedores pagos só com autorização explícita.
- **Limites configuráveis** (`photo_engine_settings`): global, por fornecedor, por conta, concorrência, intervalo mínimo, orçamento diário/mensal, tentativas e prazos. Padrão preservado: 5 autorizações em qualquer janela móvel de 6 h.
- **Modo manual** no painel (anexar foto a uma receita, mesmas validações, não conta como geração).
- Painel → Produção de fotos: seção do motor universal (pendências por grupo, operações do worker, fornecedores, limites, anexo manual, reconciliação).
- `receber_imagem_universal` aceita `trabalho_id`/`tentativa_id`/`credencial` para vincular o arquivo ao trabalho.
- Documentação `docs/PRODUCAO-FOTOGRAFICA.md`; OpenAPI; exemplos `examples/produzir-fotografia.mjs` (cliente MCP de referência, envio integral por fragmentos), `examples/produzir_fotografia.py`, `examples/n8n-chef-producao-fotografica.json`.

### Corrigido
- Um trabalho parado (resultado desconhecido, arquivo perdido, reserva abandonada) não bloqueia mais o catálogo: concorrência configurável (padrão 3) e expiração automática.
- Tentativas cujo arquivo nunca chegou ao servidor dentro do prazo de recuperação (24 h) passam a `arquivo_irrecuperavel` e deixam de ser oferecidas como recuperáveis.
- Produção não depende mais de `openai/fileParams` nem de uma conversa contínua com o ChatGPT (o fluxo anterior continua funcionando).

### Migração
- Backup automático do banco (`data/backups/antes-<migração>-<data>.db`) antes de aplicar migrações pendentes num banco existente; sem backup, a migração não roda.
- `2026_12_photo_engine_v2`: novas tabelas e colunas vazias; nenhuma autorização artificial; o estado real de cada trabalho pendente é registrado na auditoria. Reversível com `node scripts/migrate.js down 2026_12_photo_engine_v2`.

### Mudança de comportamento
- O controlador aceita até `concorrencia` execuções ativas (padrão 3). Para o comportamento anterior (uma por vez), defina `concorrencia = 1` em Limites e prazos.
