#!/usr/bin/env python3
"""
Cliente MCP genérico em Python (somente biblioteca padrão) para enviar imagens ao Chef.
Fala JSON-RPC 2.0 direto no endpoint MCP, sem SDK de fornecedor.

Uso:
  CHEF_URL=https://chef.exemplo.com CHEF_KEY=chef_xxx python3 mcp_imagem_cliente.py foto.png          # fragmentos
  CHEF_URL=... CHEF_KEY=... python3 mcp_imagem_cliente.py foto.png --modo base64
  CHEF_URL=... CHEF_KEY=... python3 mcp_imagem_cliente.py https://site/foto.png --modo url
A chave nunca é impressa.
"""
import base64
import hashlib
import json
import os
import sys
import time
import urllib.request
import uuid

BASE = os.environ.get("CHEF_URL", "http://localhost:3000").rstrip("/")
KEY = os.environ.get("CHEF_KEY", "")
CHUNK = 128 * 1024
MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
_id = 0


def rpc(method, params):
    global _id
    _id += 1
    req = urllib.request.Request(
        f"{BASE}/mcp",
        data=json.dumps({"jsonrpc": "2.0", "id": _id, "method": method, "params": params}).encode(),
        headers={"content-type": "application/json", "accept": "application/json, text/event-stream", "authorization": f"Bearer {KEY}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        body = json.loads(r.read())
    if "error" in body:
        raise RuntimeError(f"MCP {method}: {body['error']['message']}")
    return body["result"]


def tool(name, args):
    r = rpc("tools/call", {"name": name, "arguments": args})
    data = r.get("structuredContent") or json.loads(r["content"][0]["text"])
    if r.get("isError") or data.get("status") in ("negado", "erro"):
        raise RuntimeError(f"{name}: {data.get('erro')} [{data.get('codigo_erro')}]")
    return data


def sha(b):
    return hashlib.sha256(b).hexdigest()


def enviar_fragmentos(buf, mime, nome):
    t = tool("iniciar_transferencia_imagem", {
        "nome_arquivo": nome, "mime_type": mime, "tamanho_total": len(buf), "sha256": sha(buf),
        "tamanho_fragmento": CHUNK, "idempotency_key": f"py-{sha(buf)[:24]}", "cliente": {"cliente": "exemplo-python"},
    })
    pendentes = tool("consultar_transferencia_imagem", {"transferencia_id": t["transferencia_id"]})["fragmentos_pendentes"]
    for i in pendentes:
        part = buf[i * CHUNK:(i + 1) * CHUNK]
        for tentativa in range(3):
            try:
                tool("enviar_fragmento_imagem", {"transferencia_id": t["transferencia_id"], "indice": i,
                                                 "dados": base64.b64encode(part).decode(), "sha256_fragmento": sha(part)})
                break
            except Exception:
                if tentativa == 2:
                    raise
                time.sleep(0.5 * (tentativa + 1))
    return tool("finalizar_transferencia_imagem", {"transferencia_id": t["transferencia_id"]})


def main():
    if not KEY:
        sys.exit("Defina CHEF_KEY (chave de API do Chef)")
    src = sys.argv[1]
    modo = sys.argv[sys.argv.index("--modo") + 1] if "--modo" in sys.argv else "fragmentos"
    info = rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "chef-exemplo-python", "version": "1.0"}})
    print(f"conectado: {info['serverInfo']['name']} (MCP {info['protocolVersion']})", file=sys.stderr)
    if modo == "url":
        out = tool("receber_imagem_universal", {"fonte": {"tipo": "url", "url": src}, "idempotency_key": f"py-{uuid.uuid4()}"})
    else:
        buf = open(src, "rb").read()
        mime = MIME.get(os.path.splitext(src)[1].lower(), "image/png")
        if modo == "base64":
            out = tool("receber_imagem_universal", {"fonte": {"tipo": "base64", "mime_type": mime, "dados": base64.b64encode(buf).decode()},
                                                   "idempotency_key": f"py-{uuid.uuid4()}"})
        else:
            out = enviar_fragmentos(buf, mime, os.path.basename(src))
        assert out["sha256"] == sha(buf), "SHA-256 não confere"
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
