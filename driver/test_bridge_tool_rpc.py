import io
import json
import unittest
from unittest.mock import patch

import bridge_tool_rpc as rpc


@patch.dict('os.environ', {'WECHAT_ENV_PATH': 'wechat.fixture', 'QQ_ENV_PATH': 'qq.fixture'}, clear=True)
class BridgeRPC(unittest.TestCase):
    @patch.object(rpc.http.client, "HTTPConnection")
    @patch.object(rpc.Path, "read_text", autospec=True)
    def test_authenticated_loopback(self, env, http):
        env.return_value = "export WECHAT_BRIDGE_TOKEN='wx-test'\nINTERNAL_API_TOKEN = qq-test\n"
        conn = http.return_value
        conn.getresponse.return_value.status = 200
        conn.getresponse.return_value.read.return_value = b'{"ok":true,"content":"ok"}'
        for key, port, token, directory in (("group:123", 18765, "qq-test", "qq"),
                                            ("private:456", 18765, "qq-test", "qq"),
                                            ("wx_group:a@chatroom", 18867, "wx-test", "wechat"),
                                            ("wx_private:b", 18867, "wx-test", "wechat")):
            payload = dict(session_key=key, action="get_recent_forward", args={})
            self.assertEqual(rpc.dispatch(payload), dict(ok=True, content="ok"))
            self.assertEqual(str(env.call_args.args[0]), str(rpc.Path(f"{directory}.fixture")))
            http.assert_called_with("127.0.0.1", port, timeout=18)
            method, path, body, headers = conn.request.call_args.args
            self.assertEqual((method, path), ("POST", "/internal/tool"))
            self.assertEqual(headers["Authorization"], "Bearer " + token)
            self.assertEqual(json.loads(body), payload)

    @patch.object(rpc.http.client, "HTTPConnection")
    def test_invalid_route_and_error_redaction(self, http):
        with self.assertRaises(ValueError):
            rpc.dispatch({"session_key": "http://example.org", "action": "chat_summary"})
        with self.assertRaises(ValueError):
            rpc.dispatch({"session_key": "group:1", "action": "send"})
        http.assert_not_called()
        stdin = io.StringIO('{"session_key":"group:1","action":"chat_summary","args":{}}')
        stdout = io.StringIO()
        with patch.object(rpc, "read_token", side_effect=OSError("secret /root/path")), \
                patch("sys.stdin", stdin), patch("sys.stdout", stdout):
            rpc.main()
        self.assertFalse(json.loads(stdout.getvalue())["ok"])
        self.assertNotIn("secret", stdout.getvalue())
