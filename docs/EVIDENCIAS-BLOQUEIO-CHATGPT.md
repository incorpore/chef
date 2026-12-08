# Bloqueio de ferramenta no ChatGPT — evidências e conformidade

Use este documento só se o ChatGPT continuar bloqueando uma ferramenta do Chef depois da correção de 2026-12
(autorização por identidade). Ele reúne o que foi verificado, para anexar a um chamado no suporte da OpenAI.

## Sintoma original

- `obter_proxima_tarefa_fotografica` executou normalmente.
- `autorizar_geracao_fotografica` foi bloqueada pelo próprio ChatGPT, antes da execução:
  "Esta ferramenta foi bloqueada pelas configurações de segurança da OpenAI. Verifique novamente o que está enviando."

## Causa identificada

A primeira ferramenta devolvia ao modelo um campo `credencial` (segredo aleatório de 43 caracteres). A segunda
ferramenta exigia que o modelo copiasse esse segredo nos argumentos. Repassar um segredo recebido de uma ferramenta
para outra é o padrão que as camadas de segurança contra vazamento de dados bloqueiam. O servidor estava correto, mas o
desenho obrigava o modelo a transportar uma credencial.

## Correção aplicada (sem contornar nenhuma proteção)

- Nenhuma ferramenta devolve ou exige token, credencial ou segredo. `trabalho_id` e `tentativa_id` são apenas
  identificadores; não dão acesso sozinhos.
- O servidor identifica o usuário pelo OAuth 2.1 (ou pela chave de API) e confere, em cada chamada:
  - o papel de administrador;
  - o dono do trabalho;
  - o estado e a validade;
  - o limite de 5 autorizações em 6 h;
  - a idempotência.
- Acesso de outro usuário: HTTP 403 `trabalho_de_outro_usuario`. Sem autenticação: HTTP 401 com `WWW-Authenticate`
  apontando `/.well-known/oauth-protected-resource` (RFC 9728).
- Anotações revisadas contra o comportamento real:
  - as ferramentas `readOnlyHint` não gravam nada (teste automatizado compara o banco antes e depois);
  - as que sobrescrevem dados são `destructiveHint`;
  - `autorizar_geracao_fotografica` é `readOnlyHint: false`, `destructiveHint: false` (só acrescenta registros),
    `idempotentHint: true` e `openWorldHint: false`.

## Validação

- `test/mcp-security.test.js`: um teste por etapa (reserva, autorização, recebimento, avaliação, entrega,
  publicação, recuperação), mais acesso sem autenticação, trabalho de outro usuário, idempotência, limite, regressão
  de `readOnlyHint` e coerência das anotações.
- MCP Inspector (`@modelcontextprotocol/inspector@0.17.2 --cli`, transporte HTTP): `tools/list` com 96 ferramentas.
  Fluxo completo executado: reserva → autorização (só ids) → tentativa de outro usuário (403) → entrega com avaliação →
  publicado pelo worker.
- SDK oficial `@modelcontextprotocol/sdk@1`, clientes Node e Python e REST: E2E 17/17.

## Se o bloqueio persistir, informar ao suporte

1. Data e hora (UTC) da tentativa e o nome da ferramenta bloqueada.
2. Os argumentos que o modelo tentou enviar (visíveis na conversa). Depois da correção eles contêm só `trabalho_id`,
   `tentativa_id`, `idempotency_key` e, opcionalmente, `fornecedor`.
3. Se a chamada chegou ao servidor: `diagnosticar_producao_fotografica` → `chamadas_recentes` (agora inclui as
   ferramentas do motor 2.0). Sem registro no horário = bloqueio antes do servidor.
4. Este documento e o resultado de `tools/list` (schemas e anotações).
