"""Synthetic host for the real MaiBot SDK and adapter. No bot or account."""
import asyncio
from pathlib import Path
import sys
from types import SimpleNamespace
from maibot_sdk.capabilities.gateway import GatewayCapability

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from adapters.maibot.plugin import create_plugin, ACCOUNT, PLATFORM, GATEWAY


class Host:
    async def call_host_method(self, method, payload):
        if method == "host.update_message_gateway_state":
            assert payload["account_id"] == ACCOUNT and payload["platform"] == PLATFORM
            return {"accepted": True}
        assert method == "host.route_message"
        assert payload.pop("route_metadata") == {}
        return {"accepted": await self.route_message(**payload)}

    async def route_message(self, gateway_name, message, external_message_id, dedupe_key):
        assert gateway_name == GATEWAY
        assert external_message_id == dedupe_key == message["message_id"]
        assert message["is_command"] is False
        info = message["message_info"]
        text = message["raw_message"][0]["data"]
        assert "wx_private" not in text and "wx_group" not in text
        target = (info.get("group_info") or {}).get("group_id") or info["user_info"]["user_id"]
        if text.endswith("timeout"):
            await asyncio.sleep(30)
            raise AssertionError("Disconnected bridge should cancel pending RPC")
        key = "platform_io_target_group_id" if message["is_at"] else "platform_io_target_user_id"
        reply = dict(platform=PLATFORM, account_id=ACCOUNT, message_id="reply1",
                     message_info={"user_info": {"user_id": ACCOUNT}, "additional_config": {key: target}},
                     raw_message=[{"type": "text", "data": text.split("\n")[-1]}, {"type": "image"}])
        assert not (await self.plugin.send_text({**reply, "account_id": "other"}))["success"]
        assert not (await self.plugin.send_text(reply, route={"platform": "other"}))["success"]
        assert not (await self.plugin.send_text({**reply, "message_id": dedupe_key}))["success"]
        assert (await self.plugin.send_text(reply))["success"]
        assert (await self.plugin.send_text(reply))["success"]
        assert (await self.plugin.send_text({**reply, "message_id": "reply2",
                                             "raw_message": [{"type": "text", "data": "第二条"}]}))["success"]
        self.last = reply
        return True


async def main():
    host = Host()
    plugin = host.plugin = create_plugin()
    plugin._set_context(SimpleNamespace(gateway=GatewayCapability(host)))
    assert GATEWAY in str(plugin.get_components())
    plugin.set_plugin_config({"plugin": {"enabled": True, "config_version": "0.1.0", "secret": "x" * 32,
                                         "socket_name": sys.argv[1], "collect_ms": 100}})
    await plugin.on_load()
    try:
        print("ready", flush=True)
        await asyncio.to_thread(sys.stdin.readline)
        await asyncio.sleep(0.1)
        assert not plugin.pending
        assert not (await plugin.send_text(host.last))["success"]
    finally:
        await plugin.on_unload()


if __name__ == "__main__":
    asyncio.run(main())
