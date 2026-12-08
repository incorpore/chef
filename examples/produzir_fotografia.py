#!/usr/bin/env python3
"""
Cliente MCP genérico — produção fotográfica do Chef (Python 3.9+, só biblioteca padrão, sem SDK de fornecedor).

  CHEF_URL=https://chef.exemplo.com CHEF_KEY=chef_xxx python3 produzir_fotografia.py tarefa
  CHEF_URL=... CHEF_KEY=... python3 produzir_fotografia.py entregar foto.png avaliacao.json
  CHEF_URL=... CHEF_KEY=... python3 produzir_fotografia.py consultar

Imagens até ~1 MB vão em Base64 numa chamada; maiores vão em fragmentos de 128 KiB com SHA-256.
Depois de "entregar", pode encerrar: o worker do servidor publica sozinho.
"""
import base64, hashlib, json, os, sys, time, urllib.request

BASE = os.environ.get("CHEF_URL", "http://localhost:3000").rstrip("/")
KEY = os.environ.get("CHEF_KEY", "")
STATE = "trabalho.json"
MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
_id = 0


def tool(name, args):
    global _id
    _id += 1
    req = urllib.request.Request(f"{BASE}/mcp", method="POST", data=json.dumps({"jsonrpc": "2.0", "id": _id, "method": "tools/call", "params": {"name": name, "arguments": args}}).encode(),
                                 headers={"content-type": "application/json", "accept": "application/json, text/event-stream", "authorization": f"Bearer {KEY}", "mcp-protocol-version": "2025-06-18"})
    with urllib.request.urlopen(req, timeout=120) as r:
        body = json.load(r)
    if "error" in body:
        raise RuntimeError(f"{name}: {body['error']['message']}")
    out = body["result"].get("structuredContent") or json.loads(body["result"]["content"][0]["text"])
    if out.get("status") == "negado":
        raise RuntimeError(f"{name}: {out.get('erro')} ({out.get('codigo_erro')})")
    return out


def ids(t):
    return {"trabalho_id": t["trabalho_id"], "tentativa_id": t["tentativa_id"]}  # sem credencial: o acesso vem da chave de API


def tarefa():
    t = tool("obter_proxima_tarefa_fotografica", {"idempotency_key": f"tarefa-{int(time.time())}"})
    a = tool("autorizar_geracao_fotografica", {**ids(t), "idempotency_key": f"autorizar-{t['tentativa_id']}"})
    fd = os.open(STATE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)  # só ids (nenhum segredo); mantido privado por cuidado
    with os.fdopen(fd, "w") as f:
        json.dump({**t, "autorizacao": a}, f, ensure_ascii=False, indent=2)
    print(f"#{t['codigo_receita']} {t['titulo']} — autorizada até {a['prazo']}\n\n{t['prompt_geracao']}\n\nEvite: {t['prompt_negativo']}")


def entregar(path, avaliacao_path=None):
    t = json.load(open(STATE))
    data = open(path, "rb").read()
    mime = MIME.get(os.path.splitext(path)[1].lower())
    if not mime:
        raise RuntimeError("Use PNG, JPEG ou WebP")
    digest = hashlib.sha256(data).hexdigest()
    avaliacao = json.load(open(avaliacao_path)) if avaliacao_path else None
    args = {**ids(t), "idempotency_key": f"entrega-{t['tentativa_id']}-{digest[:16]}"}
    if avaliacao:
        args["avaliacao"] = avaliacao
    if len(data) <= 1024 * 1024:
        args["fonte"] = {"tipo": "base64", "mime_type": mime, "dados": base64.b64encode(data).decode(), "sha256": digest}
    else:
        chunk = 128 * 1024
        x = tool("iniciar_transferencia_imagem", {"mime_type": mime, "tamanho_total": len(data), "sha256": digest, "tamanho_fragmento": chunk, "trabalho_id": t["trabalho_id"], "tentativa_id": t["tentativa_id"], "idempotency_key": f"xfer-{t['tentativa_id']}-{digest[:16]}"})
        for i in tool("consultar_transferencia_imagem", {"transferencia_id": x["transferencia_id"]})["fragmentos_pendentes"]:
            part = data[i * chunk:(i + 1) * chunk]
            tool("enviar_fragmento_imagem", {"transferencia_id": x["transferencia_id"], "indice": i, "dados": base64.b64encode(part).decode(), "sha256_fragmento": hashlib.sha256(part).hexdigest()})
        args["arquivo_id"] = tool("finalizar_transferencia_imagem", {"transferencia_id": x["transferencia_id"]})["arquivo_id"]
    e = tool("entregar_fotografia", args)
    print(f"estado: {e['estado']} operação: {e.get('operacao_id')}\n{e['proximo_passo']}")


def consultar():
    t = json.load(open(STATE))
    c = tool("consultar_trabalho_fotografico", {"trabalho_id": t["trabalho_id"]})
    print(f"#{c['codigo_receita']} {c['estado']} ({c['progresso']}%) — {c['proxima_acao']}")


if __name__ == "__main__":
    if not KEY:
        sys.exit("Defina CHEF_KEY")
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        if cmd == "tarefa":
            tarefa()
        elif cmd == "entregar":
            entregar(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None)
        elif cmd == "consultar":
            consultar()
        else:
            print("Uso: tarefa | entregar <imagem> [avaliacao.json] | consultar")
    except Exception as e:  # noqa: BLE001
        sys.exit(f"Erro: {e}")
