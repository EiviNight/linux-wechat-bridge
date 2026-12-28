"""MaiBot 1.5.0 duplex gateway. Only active, authenticated turns can receive replies."""
import asyncio
import hmac
import json
import re
import secrets
import time
from typing import ClassVar

from maibot_sdk import Field, MaiBotPlugin, MessageGateway, PluginConfigBase

GATEWAY = "wechat_bridge"
PLATFORM = "wxbridge"
ACCOUNT = "wxbridge_bot"


class Options(PluginConfigBase):
    enabled: bool = False
    config_version: str = "0.1.0"
    socket_name: str = "wechat-bridge-mai"
    secret: str = Field(default="", repr=False, json_schema_extra={"x-widget": "password"})
    collect_ms: int = Field(default=1500, ge=100, le=10000)


class Settings(PluginConfigBase):
    plugin: Options = Field(default_factory=Options)


class Bridge(MaiBotPlugin):
    config_model: ClassVar[type[Settings]] = Settings

    def __init__(self):
        super().__init__()
        self.pending = {}
        self.handlers = set()
        self.server = None

    async def on_load(self):
        opts = self.config.plugin
        if not opts.enabled:
            return
        if not re.fullmatch(r"[!-~]{32,128}", opts.secret) or not re.fullmatch(r"[\w.-]{1,80}", opts.socket_name, re.ASCII):
            raise ValueError("Invalid local bridge settings")
        self.server = await asyncio.start_unix_server(
            self.receive, path="\0" + opts.socket_name, limit=263000, start_serving=False
        )
        try:
            if not await self.ctx.gateway.update_state(
                gateway_name=GATEWAY, ready=True, platform=PLATFORM, account_id=ACCOUNT
            ):
                raise RuntimeError("Gateway unavailable")
            await self.server.start_serving()
        except BaseException:
            self.server.close()
            self.server = None
            raise

    async def on_unload(self):
        if self.server is None:
            return
        self.server.close()
        handlers = list(self.handlers)
        for task in handlers:
            task.cancel()
        await asyncio.gather(*handlers, return_exceptions=True)
        await self.server.wait_closed()
        self.server = None
        await self.ctx.gateway.update_state(
            gateway_name=GATEWAY, ready=False, platform=PLATFORM, account_id=ACCOUNT
        )

    async def on_config_update(self, scope, config_data, version):
        if scope == "self":
            await self.on_unload()
            self.set_plugin_config(config_data)
            await self.on_load()

    def mac(self, data):
        return hmac.digest(self.config.plugin.secret.encode(), data, "sha256").hex().encode()

    async def authenticate(self, reader, writer):
        nonce = (await reader.readline()).rstrip(b"\n")
        if not re.fullmatch(b"[a-f0-9]{32}", nonce):
            return None
        challenge = secrets.token_hex(16).encode()
        proof = self.mac(b"server:" + nonce + b":" + challenge)
        writer.write(challenge + b" " + proof + b"\n")
        await writer.drain()
        signature, _, data = (await reader.readline()).rstrip(b"\n").partition(b" ")
        if not hmac.compare_digest(signature, self.mac(b"client:" + challenge + b":" + data)):
            return None
        item = json.loads(data)
        if (not isinstance(item, dict) or item.get("id") != nonce.decode()
                or type(item.get("group")) is not bool or not isinstance(item.get("text"), str)
                or not item["text"].strip()):
            return None
        return item

    async def receive(self, reader, writer):
        task = asyncio.current_task()
        target = None
        closed = None
        try:
            if len(self.handlers) >= 64:
                return
            self.handlers.add(task)
            async with asyncio.timeout(5):
                item = await self.authenticate(reader, writer)
            if not item:
                return
            # An ephemeral host destination isolates late, proactive and unrelated messages.
            nonce = item["id"]
            target = ("g" if item["group"] else "u") + nonce
            if target in self.pending:
                target = None
                return
            queue = asyncio.Queue(32)
            self.pending[target] = queue, set()
            info = {"user_info": {"user_id": "u" + nonce, "user_nickname": "微信访客"}, "additional_config": {}}
            if item["group"]:
                info["group_info"] = {"group_id": target, "group_name": "微信会话"}
            message = {
                "platform": PLATFORM, "account_id": ACCOUNT, "scope": None,
                "message_id": nonce, "timestamp": str(int(time.time())), "message_info": info,
                "raw_message": [{"type": "text", "data": "微信消息\n" + item["text"]}],
                "is_at": item["group"], "is_mentioned": item["group"],
                "is_picture": False, "is_emoji": False, "is_command": False,
            }
            closed = asyncio.create_task(reader.read(1))
            async with asyncio.timeout(300):
                routed = asyncio.create_task(self.ctx.gateway.route_message(
                    gateway_name=GATEWAY, message=message, external_message_id=nonce, dedupe_key=nonce
                ))
                try:
                    done, _ = await asyncio.wait((closed, routed), return_when=asyncio.FIRST_COMPLETED)
                    if closed in done or not routed.result():
                        return
                finally:
                    routed.cancel()
                    await asyncio.gather(routed, return_exceptions=True)
                parts = []
                length = 0
                while True:
                    part = asyncio.create_task(queue.get())
                    try:
                        timeout = self.config.plugin.collect_ms / 1000 if parts else None
                        done, _ = await asyncio.wait((closed, part), timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
                        if closed in done:
                            return
                        if not done:
                            break
                        length += len(part.result()) + bool(parts)
                        if length > 64000:
                            return
                        parts.append(part.result())
                    finally:
                        part.cancel()
                reply = json.dumps({"id": nonce, "text": "\n".join(parts)}, ensure_ascii=False)
                writer.write(reply.encode() + b"\n")
                await writer.drain()
        except (TimeoutError, ValueError, ConnectionError):
            pass
        finally:
            if target:
                self.pending.pop(target, None)
            if closed:
                closed.cancel()
            self.handlers.discard(task)
            writer.close()

    @MessageGateway(name=GATEWAY, route_type="duplex", platform=PLATFORM, protocol="wxbridge",
                    description="微信桥本地文本", timeout_ms=10000)
    async def send_text(self, message, route=None, metadata=None, **kwargs):
        refused = {"success": False, "error": "No matching text turn"}
        info = message.get("message_info") or {}
        extra = info.get("additional_config") or {}
        group = (info.get("group_info") or {}).get("group_id")
        declared = extra.get("platform_io_target_group_id")
        if group and declared and group != declared:
            return refused
        group = group or declared
        target = group or extra.get("platform_io_target_user_id")
        if (message.get("platform") != PLATFORM or message.get("account_id") not in (ACCOUNT, None, "")
                or (route and (route.get("platform", PLATFORM) != PLATFORM
                               or route.get("account_id") not in (ACCOUNT, None, "")))
                or not isinstance(target, str) or not target.startswith("g" if group else "u")
                or target not in self.pending):
            return refused
        queue, seen = self.pending[target]
        mid = str(message.get("message_id") or "")
        if not mid or mid == target[1:]:
            return refused
        if mid not in seen:
            segments = message.get("raw_message") or []
            text = "".join(s["data"] for s in segments if isinstance(s, dict)
                           and s.get("type") == "text" and isinstance(s.get("data"), str)).strip()
            if not text or len(text) > 64000 or len(seen) >= 32 or queue.full():
                return refused
            queue.put_nowait(text)
            seen.add(mid)
        return {"success": True, "external_message_id": mid}


def create_plugin():
    return Bridge()
