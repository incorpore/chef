#!/usr/bin/env python3
"""
Cliente MCP de referência — Produção Fotográfica 2.0 do Chef (Python 3.9+, só biblioteca padrão).
JSON-RPC 2.0 direto no endpoint MCP; sem SDK e sem extensões de fornecedor (openai/fileParams).

Uso (CHEF_URL e CHEF_KEY no ambiente; a chave nunca é impressa):
  python3 chef_producao_cliente.py capacidades
  python3 chef_producao_cliente.py tarefa [--sem-autorizar] [--saida tarefa.json]
  python3 chef_producao_cliente.py entregar tarefa.json foto.png [--avaliacao avaliacao.json] [--modo fragmentos|base64|url] [--nao-aguardar]
  python3 chef_producao_cliente.py consultar tarefa.json
  python3 chef_producao_cliente.py pendencias | diagnostico | reconciliar

Você gera UMA imagem a partir do prompt devolvido por "tarefa" e entrega o arquivo; a partir daí
o worker do servidor conclui sozinho, mesmo que este script termine.
"""
import base64, hashlib, json, os, sys, time, uuid, urllib.request, urllib.error

BASE = os.environ.get("CHEF_URL", "http://localhost:3000").rstrip("/")
KEY = os.environ.get("CHEF_KEY", "")
CLIENTE = {"cliente": "chef-referencia-python", "versao": "2.0"}
MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
_id = 0
_session = None


def sha(b):
    return hashlib.sha256(b).hexdigest()


def rpc(method, params):
    """JSON-RPC com nova tentativa para falhas transitórias (rede, 429, 5xx)."""
    global _id, _session
    for tent in range(1, 5):
        _id += 1
        h = {"content-type": "application/json", "accept": "application/json, text/event-stream",
             "authorization": f"Bearer {KEY}", "mcp-protocol-version": "2025-06-18"}
        if _session:
            h["mcp-session-id"] = _session
        req = urllib.request.Request(f"{BASE}/mcp", data=json.dumps({"jsonrpc": "2.0", "id": _id, "method": method, "params": params}).encode(), headers=h, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                _session = r.headers.get("mcp-session-id") or _session
                body = json.loads(r.read())
        except urllib.error.HTTPError as e:
            if (e.code == 429 or e.code >= 500) and tent < 4:
                time.sleep(2 ** (tent - 1)); continue
            raise
        except urllib.error.URLError:
            if tent < 4:
                time.sleep(2 ** (tent - 1)); continue
            raise
        if "error" in body:
            raise RuntimeError(f"MCP {method}: {body['error'].get('message')}")
        return body["result"]


def tool(name, args=None):
    r = rpc("tools/call", {"name": name, "arguments": args or {}})
    data = r.get("structuredContent")
    if data is None:
        try:
            data = json.loads(r["content"][0]["text"])
        except Exception:
            data = {"erro": r.get("content", [{}])[0].get("text")}
    if r.get("isError") or data.get("status") in ("negado", "erro"):
        raise RuntimeError(f"{name}: {data.get('erro') or data.get('error')} [{data.get('codigo_erro', '?')}]")
    return data


def cred(t):
    return {"trabalho_id": t["trabalho_id"], "tentativa_id": t["tentativa_id"], "credencial": t["credencial"]}


def fragmentos(buf, mime, nome, t):
    ch = 128 * 1024
    s = tool("iniciar_transferencia_imagem", {"nome_arquivo": nome, "mime_type": mime, "tamanho_total": len(buf), "sha256": sha(buf), "tamanho_fragmento": ch,
                                               "trabalho_id": t["trabalho_id"], "tentativa_id": t["tentativa_id"], "idempotency_key": f"refpy-{sha(buf)[:24]}", "cliente": CLIENTE})
    pend = tool("consultar_transferencia_imagem", {"transferencia_id": s["transferencia_id"]})["fragmentos_pendentes"] if s.get("idempotente") else range(s["total_fragmentos"])
    for i in pend:
        part = buf[i * ch:(i + 1) * ch]
        tool("enviar_fragmento_imagem", {"transferencia_id": s["transferencia_id"], "indice": i, "dados": base64.b64encode(part).decode(), "sha256_fragmento": sha(part)})
        print(f"\r  fragmento {i + 1}/{s['total_fragmentos']}", end="", file=sys.stderr)
    print(file=sys.stderr)
    f = tool("finalizar_transferencia_imagem", {"transferencia_id": s["transferencia_id"]})
    if f["sha256"] != sha(buf):
        raise RuntimeError("SHA-256 devolvido pelo servidor não confere")
    return {"arquivo_id": f["arquivo_id"]}


def acompanhar(t, once=False):
    while True:
        c = tool("consultar_trabalho_fotografico", {"trabalho_id": t["trabalho_id"]})
        print(f"  estado: {c['estado_universal']} — {c.get('proxima_acao') or ''}", file=sys.stderr)
        if once or not c.get("consultar_novamente_em_s") or c.get("aviso_sem_progresso") or c["estado_universal"] in ("awaiting_review", "manual_review"):
            print(json.dumps(c, ensure_ascii=False, indent=2)); return
        time.sleep(c["consultar_novamente_em_s"])


def main(argv):
    if not argv:
        raise SystemExit(__doc__)
    cmd, rest = argv[0], argv[1:]
    opt = lambda n, d=None: rest[rest.index(n) + 1] if n in rest else d
    pos = [a for i, a in enumerate(rest) if not a.startswith("--") and not (i and rest[i - 1].startswith("--"))]
    if not KEY:
        raise SystemExit("Defina CHEF_KEY (chave de API do Chef)")
    init = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": CLIENTE["cliente"], "version": CLIENTE["versao"]}})
    print(f"✓ {init['serverInfo']['name']} {init['serverInfo']['version']} (MCP {init['protocolVersion']})", file=sys.stderr)
    simple = {"capacidades": "descobrir_capacidades_fotograficas", "pendencias": "listar_trabalhos_pendentes", "diagnostico": "diagnosticar_producao_universal", "reconciliar": "reconciliar_trabalhos_fotograficos"}
    if cmd in simple:
        print(json.dumps(tool(simple[cmd]), ensure_ascii=False, indent=2)); return
    if cmd == "tarefa":
        t = tool("obter_proxima_tarefa_fotografica", {"idempotency_key": f"refpy-{uuid.uuid4()}"})
        if not t.get("trabalho_id"):
            print(json.dumps(t, ensure_ascii=False, indent=2)); return
        if "--sem-autorizar" not in rest:
            t["autorizacao"] = tool("autorizar_geracao_fotografica", cred(t))
        out = opt("--saida", "tarefa.json")
        fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)  # contém a credencial
        with os.fdopen(fd, "w") as fh:
            json.dump(t, fh, ensure_ascii=False, indent=2)
        print(f"✓ tarefa salva em {out} (#{t['codigo_receita']})", file=sys.stderr)
        print(f"\nPROMPT (UMA imagem horizontal 3:2, 1536×1024):\n\n{t['prompt_geracao']}\n\nEVITAR: {t['prompt_negativo']}\n")
        return
    if cmd == "entregar":
        tf, src = pos[0], pos[1]
        t = json.load(open(tf, encoding="utf-8"))
        modo = opt("--modo", "fragmentos")
        av = json.load(open(opt("--avaliacao"), encoding="utf-8")) if opt("--avaliacao") else None
        if modo == "url":
            arq = {"fonte": {"tipo": "url", "url": src}}
        else:
            buf = open(src, "rb").read()
            mime = MIME.get(os.path.splitext(src)[1].lower(), "image/png")
            arq = {"fonte": {"tipo": "base64", "mime_type": mime, "dados": base64.b64encode(buf).decode()}} if modo == "base64" else fragmentos(buf, mime, os.path.basename(src), t)
        r = tool("entregar_fotografia", {**cred(t), **arq, **({"avaliacao": av} if av else {}), "cliente": CLIENTE})
        print(f"✓ entregue: {r.get('estado_universal') or r.get('estado')} {r.get('operacao_id') or ''}", file=sys.stderr)
        if "--nao-aguardar" in rest:
            print(json.dumps(r, ensure_ascii=False, indent=2)); return
        return acompanhar(t)
    if cmd == "consultar":
        return acompanhar(json.load(open(pos[0], encoding="utf-8")), once=True)
    raise SystemExit("comandos: capacidades | tarefa | entregar | consultar | pendencias | diagnostico | reconciliar")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as e:  # noqa: BLE001
        print(f"✗ {e}", file=sys.stderr); sys.exit(1)
