# Changelog

## 2.0 — Produção Fotográfica universal (2026-12)

### Novo
- **Motor universal de produção de imagens** (`src/photoengine.js`). É uma camada sobre o controlador, independente de fornecedor, com estados universais (`queued` … `published`, `generation_unknown`, `manual_review`).
- **Ferramentas MCP**:
  - `descobrir_capacidades_fotograficas`, `obter_proxima_tarefa_fotografica`, `autorizar_geracao_fotografica`, `entregar_fotografia`;
  - `registrar_avaliacao_imagem`, `solicitar_publicacao_imagem`, `consultar_trabalho_fotografico`, `listar_trabalhos_pendentes`;
  - `reconciliar_trabalhos_fotograficos`, `diagnosticar_producao_universal`.
  - As mesmas operações estão em REST, em `/api/v1/producao-fotos/*`, e no OpenAPI.
- **Tarefas com prompt explícito** (`prompt_geracao`, `prompt_negativo`, `prompt_completo`). Isso corrige a causa das recusas "sem prompt explícito" (caso BVTT55).
- **Reserva separada da autorização.** A reserva não depende da sessão MCP. A autorização é atômica e idempotente.
- **Fila persistente e worker** (`src/photoworker.js`):
  - usa lease, heartbeat, idempotência e espera crescente entre tentativas;
  - publica com o cliente desconectado;
  - retoma depois de um reinício;
  - faz manutenção periódica (recuperação, integridade dos originais e limpeza).
- **Registro de fornecedores** (`src/photoproviders.js`):
  - fornecedores: MCP externo, manual, ComfyUI, HTTP próprio (resposta direta, polling ou webhook HMAC com anti-replay), API compatível com OpenAI Images e Google Imagen;
  - os integrados vêm desligados;
  - os pagos exigem autorização de custo, custo máximo e orçamento;
  - os segredos ficam em um arquivo 0600 ou em variáveis de ambiente.
- **Limites configuráveis:**
  - global por janela (padrão: 5 a cada 6 h), por fornecedor e por conta;
  - concorrência e intervalo mínimo;
  - orçamento diário e mensal;
  - máximo de tentativas e espera por avaliação.
- **Avaliação vinculada ao SHA-256 do arquivo.** Outro avaliador autorizado pode avaliar depois.
- **Painel → Produção de fotos:**
  - componentes, worker e custos;
  - imagens aguardando avaliação, com formulário de notas;
  - anexo manual de foto (não conta no limite);
  - operações (reenviar e cancelar);
  - fornecedores (configuração com segredos somente escrita);
  - limites e orçamento;
  - botão "Reconciliar".
- **Clientes de referência** sem dependências: `examples/chef-producao-cliente.mjs` (Node) e `examples/chef_producao_cliente.py` (Python). Modelo n8n: `examples/n8n-chef-producao.json`.
- **Testes:**
  - `test/photoengine.test.js`, com 24 testes de resistência;
  - `scripts/e2e-producao-fotos.mjs`, com o servidor real, o SDK oficial MCP, `kill -9` e reinício.

### Mudanças
- **Sem trava global.** Uma geração desconhecida não bloqueia as outras receitas. A concorrência considera só as tentativas que estão de fato gerando.
- **Imagem já guardada não expira com a reserva de 45 min.** Ela fica aguardando avaliação e, depois do prazo, vai para revisão manual com o arquivo intacto.
- **Geração desconhecida ou interrompida sem arquivo** vira `expired` depois de 24 h. O diagnóstico não recomenda recuperar imagens que nunca existiram.
- **Consultas repetidas** recebem `consultar_novamente_em_s`, com espera crescente, e `aviso_sem_progresso`.
- `registrar_resultado_geracao` aceita `nao_iniciada`, que não conta como falha técnica.

### Migração `2026_12_photo_engine`
- Faz um backup automático do banco antes de aplicar (`data/backups/antes-2026_12_photo_engine-*.sqlite`, modo 0600).
- Cria as tabelas `photo_limits`, `photo_providers`, `photo_operations`, `photo_worker` e `photo_webhook_nonces`, e adiciona colunas novas.
- Preserva todos os dados.
- Trabalhos com falha que nunca tiveram arquivo:
  - voltam para a fila sem nenhuma autorização artificial;
  - suas tentativas desconhecidas antigas viram `expired`.

### Limitações conhecidas
- O servidor não inicia nem continua uma execução de outro sistema (ChatGPT, Claude…). O agente precisa entregar a imagem.
- A extensão oficial de arquivos do MCP (SEP-2356) ainda é experimental e não foi implementada.
- ComfyUI, OpenAI Images, Google Imagen e o modelo n8n foram testados só contra servidores falsos locais ou pelas chamadas HTTP equivalentes. Nenhuma API real ou paga foi chamada.
