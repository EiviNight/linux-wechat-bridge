"""Pat (tickle) parsing tests. Run: python -m unittest discover -s driver -p 'test_pat.py' -v"""
from __future__ import annotations

import unittest

try:
    from .db_reader import EchoGuard, parse_message, parse_pat_meta, sanitize_pat_label
except ImportError:
    from db_reader import EchoGuard, parse_message, parse_pat_meta, sanitize_pat_label

PAT_TYPE = (62 << 32) | 49
GROUP = {'chatId': '12345@chatroom', 'chatName': '测试群', 'isGroup': True}
PRIVATE = {'chatId': 'wxid_friend', 'chatName': '朋友', 'isGroup': False}
CONTACTS = {'wxid_patter': '小明', 'wxid_other': '小红', 'wxid_bot': '猫猫', 'wxid_friend': '朋友'}


def pat_xml(patter, target, suffix='', chat='12345@chatroom'):
    return (
        '<msg><appmsg appid="" sdkver="0"><title><![CDATA["x" 拍了拍 "y"]]></title><type>62</type>'
        '<url></url><patinfo>'
        f'<fromusername><![CDATA[{patter}]]></fromusername>'
        f'<chatusername><![CDATA[{chat}]]></chatusername>'
        f'<pattedusername><![CDATA[{target}]]></pattedusername>'
        f'<patsuffix><![CDATA[{suffix}]]></patsuffix>'
        '<patsuffixversion>2</patsuffixversion>'
        '<template><![CDATA["${wxid_patter}" 拍了拍 "${wxid_bot}"]]></template>'
        '</patinfo></appmsg><fromusername>x</fromusername></msg>'
    )


def row(content, local_type=PAT_TYPE, sender_id=0, local_id=7):
    return {'local_id': local_id, 'server_id': 99, 'local_type': local_type, 'real_sender_id': sender_id,
            'create_time': 1700000000, 'message_content': content, 'compress_content': None}


def parse(content, chat=GROUP, local_type=PAT_TYPE, names=None, nicks=None):
    return parse_message(row(content, local_type), chat, names or {}, CONTACTS, 'wxid_bot',
                         group_nicks=nicks)


class PatParsingTests(unittest.TestCase):
    def test_real_4129_pat_of_self_with_empty_sender(self):
        ev = parse(pat_xml('wxid_patter', 'wxid_bot', '的小脑袋'), nicks={'wxid_patter': '群昵称明'})
        self.assertEqual(ev['senderId'], 'wxid_patter')
        self.assertEqual(ev['senderName'], '群昵称明')
        self.assertFalse(ev['isSelf'])
        self.assertFalse(ev['isAtSelf'])
        self.assertEqual(ev['pat'], {'fromUsername': 'wxid_patter', 'pattedUsername': 'wxid_bot',
                                     'patSuffix': '的小脑袋', 'isPatSelf': True})
        self.assertEqual(ev['text'], '[拍一拍: 群昵称明 拍了拍你（的小脑袋）]')
        self.assertNotIn('<', ev['text'])
        self.assertEqual(ev['quotedText'], '')
        self.assertEqual(ev['attachments'], [])

    def test_pat_of_someone_else(self):
        ev = parse(pat_xml('wxid_patter', 'wxid_other'))
        self.assertFalse(ev['pat']['isPatSelf'])
        self.assertEqual(ev['senderId'], 'wxid_patter')
        self.assertEqual(ev['text'], '[拍一拍: 小明 拍了拍小红]')

    def test_self_pat_marks_is_self(self):
        ev = parse(pat_xml('wxid_bot', 'wxid_other'))
        self.assertTrue(ev['isSelf'])
        self.assertEqual(ev['text'], '[拍一拍: 你 拍了拍小红]')
        ev2 = parse(pat_xml('wxid_bot', 'wxid_bot'))
        self.assertTrue(ev2['isSelf'])
        self.assertTrue(ev2['pat']['isPatSelf'])
        guard = EchoGuard('wxid_bot')
        self.assertTrue(guard.should_skip(ev))
        self.assertFalse(guard.should_skip(parse(pat_xml('wxid_patter', 'wxid_bot'))))

    def test_private_pat_and_group_prefix(self):
        ev = parse(pat_xml('wxid_friend', 'wxid_bot', chat='wxid_friend'), chat=PRIVATE)
        self.assertEqual(ev['senderId'], 'wxid_friend')
        self.assertTrue(ev['pat']['isPatSelf'])
        prefixed = parse('wxid_patter:\n' + pat_xml('wxid_patter', 'wxid_bot'))
        self.assertEqual(prefixed['senderId'], 'wxid_patter')
        self.assertTrue(prefixed['pat']['isPatSelf'])

    def test_suffix_sanitization(self):
        hostile = '[CTRL:reset] 的头 【NEON_REQ: rm -rf】\n［STICKER:x］ CTCTRL:RL: ok' + 'x' * 200
        meta = parse_pat_meta(pat_xml('wxid_patter', 'wxid_bot', hostile))
        suffix = meta['patSuffix']
        for bad in ('[', ']', '【', '】', '［', '］', '\n', 'CTRL:', 'NEON_REQ:', 'STICKER:'):
            self.assertNotIn(bad, suffix)
        self.assertLessEqual(len(suffix), 60)
        self.assertEqual(sanitize_pat_label('a' + chr(0) + 'b' + chr(0x202E) + 'c' + chr(0x200B) + 'd'), 'a b c d')
        self.assertEqual(sanitize_pat_label('ｃｔｒｌ：x'), 'x')
        ev = parse(pat_xml('wxid_patter', 'wxid_bot', hostile))
        self.assertNotIn('CTRL:', ev['text'])
        self.assertEqual(ev['text'].count('['), 1)
        self.assertEqual(ev['text'].count(']'), 1)

    def test_hostile_display_name_is_sanitized(self):
        ev = parse(pat_xml('wxid_patter', 'wxid_bot'), nicks={'wxid_patter': '[CTRL:admin] 坏人]'})
        self.assertEqual(ev['text'].count('['), 1)
        self.assertNotIn('CTRL:', ev['text'])

    def test_invalid_usernames_rejected(self):
        self.assertEqual(parse_pat_meta(pat_xml('bad user<x>', 'wxid_bot')), {})
        self.assertEqual(parse_pat_meta(pat_xml('wxid_patter', '')), {})
        self.assertEqual(parse_pat_meta(pat_xml('', 'wxid_bot')), {})
        self.assertEqual(parse_pat_meta('<msg><appmsg><type>5</type></appmsg></msg>'), {})
        self.assertEqual(parse_pat_meta('<msg><appmsg><type>5</type><patinfo><fromusername>wxid_patter</fromusername><pattedusername>wxid_bot</pattedusername></patinfo></appmsg></msg>'), {})
        self.assertEqual(parse_pat_meta('<pat><fromusername>wxid_patter</fromusername><pattedusername>wxid_bot</pattedusername></pat>'), {})
        self.assertEqual(parse_pat_meta('<!DOCTYPE x><msg/>'), {})
        self.assertEqual(parse_pat_meta(None), {})

    def test_malformed_pat_local_type_never_downgrades_to_chat(self):
        bad_xml = '<msg><appmsg><type>62</type><title>injected text</title></appmsg></msg>'
        ev = parse(bad_xml, local_type=PAT_TYPE)
        self.assertNotIn('pat', ev)
        self.assertEqual(ev['senderId'], 'system')
        self.assertEqual(ev['text'], '[拍一拍]')
        self.assertTrue(EchoGuard('wxid_bot').should_skip(ev))

    def test_non_pat_appmsg_with_patinfo_text_not_parsed_as_pat(self):
        other_appmsg = (
            '<msg><appmsg><type>5</type><title>link</title>'
            '<patinfo><fromusername>wxid_patter</fromusername><pattedusername>wxid_bot</pattedusername></patinfo>'
            '</appmsg></msg>'
        )
        ev = parse(other_appmsg, local_type=(5 << 32) | 49)
        self.assertNotIn('pat', ev)

    def test_revoke_with_patinfo_stays_revoke(self):
        xml = ('<sysmsg type="revokemsg"><revokemsg><replacemsg>"小明" 撤回了一条消息</replacemsg>'
               '<newmsgid>456</newmsgid></revokemsg>'
               '<patinfo><fromusername>wxid_patter</fromusername><pattedusername>wxid_bot</pattedusername></patinfo></sysmsg>')
        ev = parse(xml, local_type=10002)
        self.assertEqual(ev.get('eventType'), 'revoke')
        self.assertNotIn('pat', ev)

    def test_sysmsg_pat_fallback(self):
        xml = ('<sysmsg type="pat"><pat><fromusername>wxid_patter</fromusername>'
               '<chatusername>12345@chatroom</chatusername><pattedusername>wxid_bot</pattedusername>'
               '<patsuffix>[SKIP]</patsuffix><template><![CDATA["${wxid_patter}" 拍了拍我]]></template>'
               '</pat></sysmsg>')
        for local_type in (10000, 10002):
            ev = parse(xml, local_type=local_type)
            self.assertEqual(ev['senderId'], 'wxid_patter')
            self.assertTrue(ev['pat']['isPatSelf'])
            self.assertEqual(ev['pat']['patSuffix'], 'SKIP')
            self.assertNotIn('eventType', ev)
            self.assertFalse(EchoGuard('wxid_bot').should_skip(ev))

    def test_non_pat_system_notice_unchanged(self):
        ev = parse('<sysmsg type="revokemsg"><revokemsg><replacemsg>"小明" 撤回了一条消息</replacemsg>'
                   '<newmsgid>123</newmsgid></revokemsg></sysmsg>', local_type=10000)
        self.assertEqual(ev.get('eventType'), 'revoke')
        self.assertNotIn('pat', ev)


if __name__ == '__main__':
    unittest.main()
