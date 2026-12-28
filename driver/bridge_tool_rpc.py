"""Optional loopback tool client. Configure the corresponding environment file explicitly."""
import http.client
import json
from pathlib import Path
import re
import sys
import os


def route(key):
    if re.fullmatch(r"wx_(?:group:[\w.-]+@chatroom|private:[\w.-]+)", key):
        return int(os.environ.get("WECHAT_BRIDGE_PORT", 18867)), Path(os.environ["WECHAT_ENV_PATH"]), "WECHAT_BRIDGE_TOKEN"
    if re.fullmatch(r"(?:group|private):[0-9]{1,20}", key):
        return int(os.environ.get("QQ_BRIDGE_PORT", 18765)), Path(os.environ["QQ_ENV_PATH"]), "INTERNAL_API_TOKEN"
    raise ValueError("Invalid session")


def read_token(path, name):
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        key, sep, value = line.strip().removeprefix("export ").partition("=")
        if sep and key.strip() == name:
            token = value.strip()
            if token.startswith(("'", '"')):
                token = token[1:].partition(token[0])[0]
            else:
                token = token.split(" #", 1)[0].strip()
            if token:
                return token
    raise ValueError("Missing credential")


def dispatch(request):
    if request["action"] not in ("get_user_avatar", "chat_summary", "sticker_vault_query", "get_recent_forward"):
        raise ValueError("Unknown tool")
    port, path, name = route(request["session_key"])
    token = read_token(path, name)
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=18)
    try:
        conn.request("POST", "/internal/tool", json.dumps(request).encode(), {
            "Content-Type": "application/json", "Authorization": "Bearer " + token,
        })
        response = conn.getresponse()
        if response.status == 200:
            result = json.loads(response.read(12 * 1024 * 1024))
            if result.get("ok") is True:
                return result
        raise ValueError("Bridge unavailable")
    finally:
        conn.close()


def main():
    try:
        result = dispatch(json.loads(sys.stdin.read(65536)))
    except Exception:
        result = {"ok": False, "error": "当前会话工具暂不可用"}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
