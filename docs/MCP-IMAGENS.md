# Envio de imagens ao Chef por qualquer cliente MCP

Protocolo `chef-img/1`. Funciona com qualquer cliente que fale MCP (JSON-RPC 2.0 em `POST /mcp`) e consiga usar pelo menos uma modalidade abaixo. Não exige SDK de fornecedor nem API paga.

- **Receber uma imagem nunca publica nada e nunca consome autorização de geração.**
- **Novo (2.0):** para produzir capas, prefira `entregar_fotografia` (ver [PRODUCAO-FOTOGRAFICA.md](PRODUCAO-FOTOGRAFICA.md)): recebe por qualquer modalidade abaixo, avalia e deixa a publicação com o worker do servidor.
- **Publicar continua exclusivo do controlador fotográfico** (`concluir_fotografia_universal` / `concluir_fotografia`), com as mesmas regras de sempre: reserva, token, código e hash da receita, nota ≥ 95, imagem repetida, marca-d'água, WebP 1536 × 1024, capa existente nunca substituída e limite de 5 autorizações em 6 h.

## Autenticação

`Authorization: Bearer <chave de API do Chef>` (Painel → API) ou token OAuth (conectores).

| O quê | Quem pode |
|---|---|
| Receber, transferir, testar e diagnosticar | Qualquer conta logada. Cada usuário só vê e usa os próprios arquivos e transferências. |
| Concluir fotografia e vincular transferência a um trabalho | Administrador. |
| Upload HTTP (`PUT`) | Quem tiver a URL assinada criada pela própria sessão (15 min, uso único). |

O "escopo" é o papel da conta. Não há escopos separados por chave.

## Modalidades

| Tipo | Como | Quando usar |
|---|---|---|
| `url` | `fonte: { tipo: "url", url: "https://…" }` | O cliente tem a imagem num endereço https (inclusive URL temporária ou assinada). |
| `base64` | `fonte: { tipo: "base64", mime_type: "image/png", dados: "…" }` (Base64 puro ou Data URI) | Imagens pequenas, até ~1 MB por chamada (o limite técnico é 20 MB). |
| `fragmentos` | `iniciar_transferencia_imagem` → `enviar_fragmento_imagem` (≤ 128 KiB, qualquer ordem) → `finalizar_transferencia_imagem` | Arquivos grandes, só com chamadas MCP comuns. Retomável. |
| `arquivo_id` | `fonte: { tipo: "arquivo_id", arquivo_id: "img_…" }` ou `arquivo_id` | Reusar um arquivo que você já enviou. Caminhos do sistema nunca são aceitos. |
| `http` | `iniciar_transferencia_imagem` com `modo: "http"` → `PUT` do arquivo na `upload.url` → `finalizar_transferencia_imagem` | Clientes que fazem HTTP. Opcional. |
| `openai` | Parâmetro `arquivo` com `openai/fileParams` | ChatGPT. Extensão opcional, nunca obrigatória. |

**Formatos:** JPEG, PNG e WebP, verificados pela assinatura binária real e por decodificação completa.

**Limites:**
- 20 MB por imagem (`IMG_MAX_MB` ou Painel → Fotos).
- 50 megapixels.
- 128 KiB por fragmento (antes do Base64).
- Arquivo recebido e não usado: apagado em 24 h (`IMG_RETAIN_HOURS`).
- Transferência inativa: expira em 60 min (`IMG_TRANSFER_IDLE_MINUTES`); duração máxima de 6 h.
- Espaço temporário: 300 MB por usuário (`IMG_QUOTA_MB`).
- Até 10 transferências abertas por usuário (`IMG_MAX_OPEN_TRANSFERS`).
- Requisições por usuário:
  - recebimento: 60/min;
  - fragmentos: 900/min;
  - início de transferências: 30/min;
  - testes: 30 a cada 10 min.

  Esses limites são separados do limite de geração.

## Ferramentas MCP

| Ferramenta | O que faz |
|---|---|
| `obter_capacidades_transferencia_imagens` | Modalidades, formatos, limites, protocolo, autenticação e exemplos. Também em `GET /api/v1/imagens/capacidades`, sem login. |
| `receber_imagem_universal` | URL, Base64, `arquivo_id` ou arquivo do ChatGPT. Devolve `arquivo_id`, `sha256`, `formato`, `largura`, `altura`, `tamanho_bytes`, `adequada_para_capa` e `retencao_ate`. |
| `iniciar_transferencia_imagem` | `mime_type`, `tamanho_total`, `sha256`, `idempotency_key` e, opcionalmente, `tamanho_fragmento`, `modo` e `trabalho_id`. A mesma chave devolve a mesma transferência (retomada). |
| `enviar_fragmento_imagem` | `transferencia_id`, `indice` (começa em 0), `dados` (Base64) e `sha256_fragmento`. Repetir o mesmo fragmento não duplica. |
| `consultar_transferencia_imagem` | Progresso, recebidos, pendentes, estado e prazo. |
| `finalizar_transferencia_imagem` | Monta o arquivo, confere o SHA-256 total, valida e devolve o `arquivo_id`. Pode ser repetida. |
| `cancelar_transferencia_imagem` | Cancela e apaga os fragmentos. |
| `testar_transferencia_imagem` | Valida sem guardar nada, sem mudar receitas e sem usar autorização. |
| `diagnosticar_transferencias_imagens` | Modalidades operacionais, transferências interrompidas, falhas por código, armazenamento e estatísticas por modalidade e por origem. |
| `concluir_fotografia_universal` | Conclusão do controlador fotográfico com `arquivo_id`, `fonte` ou `arquivo`. |

A API REST equivalente fica em `/api/v1/imagens/*` (veja `/api/docs`).

## Fluxo completo de uma capa (qualquer cliente)

1. `obter_status_producao_fotografica`
2. `solicitar_proxima_fotografia` → devolve receita, token, `hash_conteudo` e `chave_idempotencia`. Esta é a única etapa que conta no limite.
3. Gere **uma** imagem (com o gerador do seu cliente, local ou não).
4. Envie a imagem:
   - pequena: `receber_imagem_universal` com `fonte` base64 ou url;
   - grande: fragmentos.

   O resultado traz o `arquivo_id`.
5. `concluir_fotografia_universal` com ids, token, `codigo_receita`, `hash_conteudo`, `idempotency_key` (= `chave_idempotencia`), `arquivo_id` e a avaliação (notas, `nota_total`, `fidelidade_confirmada`, `rejeicoes_obrigatorias`, `justificativa`).

Se algo parar no meio, use `obter_trabalho_fotografico_pendente` (credencial nova para a mesma tentativa, sem nova autorização) e repita o passo 5. **Reenviar o arquivo nunca gasta autorização.**

## Origem (auditoria)

Cada arquivo e cada tentativa registram:
- **Verificado pelo servidor:** como a chamada autenticou (`chave_api` com o nome da chave, ou `oauth` com o nome do cliente registrado) e o User-Agent.
- **Declarado pelo cliente:** campo opcional `cliente: { cliente, fornecedor, modelo, versao }`. Ele fica marcado como `declarado` e nunca é usado para decidir permissões.

O servidor não tem como contar gerações feitas fora do controlador.

## Segurança

- **SSRF:**
  - só https;
  - bloqueia IPs internos e reservados (IPv4, IPv6, IPv4 mapeado), `localhost`, `*.local`, `*.internal` e metadados de nuvem;
  - bloqueia usuário e senha na URL e portas fora de 80/443/8080/8443;
  - revalida o IP na conexão (contra DNS rebinding) e a cada redirecionamento (máximo 5);
  - tempo máximo de 15 s e limite de bytes durante o download.
- **Conteúdo:**
  - assinatura binária, decodificação completa e limite de pixels (contra bombas de descompressão);
  - nomes sanitizados;
  - arquivos guardados como `img_<aleatório>` dentro da pasta de dados, nunca no caminho informado.
- **Metadados:** a imagem publicada é convertida para WebP sem EXIF. O original fica guardado só como prova da tentativa, sem publicação.
- **Logs:** nunca registram tokens, chaves, Base64 nem URLs assinadas (só o domínio). Erros 5xx registram a rota sem a query.
- **Publicação:** transacional e confirmada depois. Uma tentativa nunca publica duas vezes, mesmo com vários clientes ao mesmo tempo.
- **Reinício:** transferências abertas continuam retomáveis, e restos de gravações interrompidas são limpos.

## Códigos de erro

Os erros vêm em `codigo_erro`, com uma mensagem em português.

| Código | Significado / o que fazer |
|---|---|
| `parametro_obrigatorio`, `parametro_invalido`, `chave_invalida` | Corrija os argumentos. |
| `fonte_invalida` | Use `fonte.tipo` = url, base64 ou arquivo_id. |
| `url_invalida`, `url_nao_https`, `endereco_bloqueado`, `redirecionamentos_demais` | URL recusada (proteção da rede interna). |
| `url_expirada`, `download_lento`, `download_falhou`, `reenvio_necessario` | Envie de novo (Base64 ou fragmentos se a URL não funciona). **Não gere outra imagem.** |
| `base64_invalido` | Base64 ou Data URI malformado. |
| `formato_nao_permitido` | Só JPEG, PNG e WebP (pelo conteúdo real). |
| `imagem_corrompida` | O arquivo não decodifica. Gere ou exporte de novo. |
| `arquivo_grande`, `pixels_demais` | Acima de 20 MB ou 50 megapixels. |
| `hash_invalido` | O SHA-256 total não confere (arquivo incompleto ou alterado). |
| `hash_fragmento_invalido`, `fragmento_tamanho` | Reenvie aquele fragmento. |
| `fragmento_divergente` | Já existe outro conteúdo nesse índice: confira o arquivo ou inicie outra transferência. |
| `fragmentos_pendentes` | Faltam fragmentos (a lista vem no erro). |
| `indice_invalido`, `fragmento_invalido`, `sha256_invalido`, `tamanho_invalido` | Argumentos fora do esperado. |
| `chave_reutilizada` | A `idempotency_key` já foi usada para outro arquivo. |
| `transferencia_inexistente`, `arquivo_inexistente` | Não existe ou é de outro usuário. |
| `transferencia_expirada`, `arquivo_expirado` | Venceu e foi apagado: envie de novo. |
| `transferencia_finalizada`, `transferencia_cancelada`, `transferencia_falhou` | Estado não permite a operação. |
| `assinatura_invalida`, `assinatura_expirada`, `tamanho_divergente`, `conteudo_pendente`, `modo_incorreto` | Upload HTTP. |
| `limite_requisicoes`, `transferencias_demais`, `espaco_temporario_esgotado` | Limites operacionais: aguarde, finalize ou cancele pendentes. |
| `falha_armazenamento` | Disco do servidor. Nada foi alterado; tente de novo. |
| `sem_permissao` | Ação de administrador. |
| `arquivo_necessario`, `arquivo_divergente`, `arquivo_id_invalido` | Na conclusão: envie a imagem (ou a mesma imagem registrada). |
| Demais códigos da conclusão (`token_invalido`, `codigo_divergente`, `hash_divergente`, `imagem_repetida`, `capa_existente`, `receita_alterada`, `limite_janela`, …) | Regras do controlador fotográfico (README). |

## Guia de recuperação

| Situação | O que fazer |
|---|---|
| Caiu no meio dos fragmentos | Chame `iniciar_transferencia_imagem` com a **mesma** `idempotency_key` (ou `consultar_transferencia_imagem`) e envie só os `fragmentos_pendentes`. |
| Servidor reiniciou | Nada se perde: a transferência continua aberta (até expirar). |
| Cliente reiniciou e perdeu o `transferencia_id` | Mesma chave → mesma transferência. Os exemplos usam `cli-<sha256 do arquivo>`. |
| Conclusão falhou depois de enviar | O `arquivo_id` vale por 24 h. Chame `obter_trabalho_fotografico_pendente` e depois `concluir_fotografia_universal` com o mesmo `arquivo_id`. |
| Não sabe o que está pendente | `diagnosticar_transferencias_imagens` e `diagnosticar_producao_fotografica`. |

## Exemplos

- **Node.js** (sem dependências): `examples/mcp-imagem-cliente.mjs`. Modos fragmentos, base64, url, http, `--testar` e `--concluir`.
- **Python** (só biblioteca padrão): `examples/mcp_imagem_cliente.py`.
- **n8n:** `examples/n8n-chef-imagem.json` (HTTP Request → `receber_imagem_universal` por URL).
- **Cliente MCP genérico** (qualquer linguagem):

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"receber_imagem_universal",
 "arguments":{"fonte":{"tipo":"url","url":"https://servidor-exemplo.com/imagem.png"},"idempotency_key":"identificador-unico"}}}
```

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"receber_imagem_universal",
 "arguments":{"fonte":{"tipo":"base64","mime_type":"image/png","dados":"BASE64_DA_IMAGEM"},"idempotency_key":"identificador-unico-2"}}}
```

```bash
curl -s "$CHEF_URL/mcp" -H "Authorization: Bearer $CHEF_KEY" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"obter_capacidades_transferencia_imagens","arguments":{}}}'
```

## Extensões oficiais do MCP

O grupo de trabalho de *File Uploads* do MCP propõe uma extensão (SEP-2356: marcador `x-mcp-file` no esquema e resultado `upload_required`). Ela ainda é **experimental** e não há suporte negociado pelos clientes atuais, por isso **não foi implementada**. Quando for aceita e os clientes declararem suporte, pode ser acrescentada como modalidade opcional, sem mudar as atuais.

## Compatibilidade testada (com evidência)

| Cliente | Situação |
|---|---|
| Cliente JSON-RPC próprio em Node.js (`examples/mcp-imagem-cliente.mjs`) | ✅ Testado contra um servidor real: fragmentos (39 × 128 KiB, ~5 MB), base64, upload HTTP, teste, retomada após derrubar e reiniciar o servidor. |
| Cliente em Python (`examples/mcp_imagem_cliente.py`) | ✅ Testado: fragmentos e base64. |
| SDK oficial `@modelcontextprotocol/sdk` 1.32.2 (TypeScript, transporte Streamable HTTP) | ✅ Testado: `tools/list`, 77 fragmentos em ordem aleatória, conclusão da fotografia com publicação, repetição idempotente e diagnóstico. |
| Produção 2.0: SDK oficial + clientes de referência Node/Python + REST (`scripts/e2e-producao-fotos.mjs`) | ✅ Testado com o processo real do servidor: descoberta, fragmentos fora de ordem, entrega, publicação após o cliente desconectar, `kill -9` + reinício, limite da janela. |
| ChatGPT (`openai/fileParams`) | ✅ Compatibilidade mantida (testes automatizados com o mesmo formato de objeto). O envio real do ChatGPT foi validado antes desta versão; esta versão não foi testada no ChatGPT real. |
| Claude Code, Codex, Antigravity, Gemini, n8n real | ⚠️ **Não testados nesta entrega** (sem acesso a essas plataformas aqui). Devem funcionar pelas modalidades padrão (url, base64, fragmentos), mas isso não foi comprovado. |
