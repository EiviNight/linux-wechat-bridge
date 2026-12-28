"""Run with: python3 -m unittest discover -s driver -p 'test_*.py' -v

Tests use temporary synthetic databases and loopback HTTP. No WeChat desktop,
OCR binaries, or zstd installation is needed.
"""
from __future__ import annotations

import hashlib
import html
import http.client
import io
import json
import os
import sqlite3
import struct
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image

try:
    from . import db_reader
    from .db_reader import (DBReader, EchoGuard, SnapshotCache,
                            decode_content, is_system_chat, parse_chatroom_nicks,
                            parse_message, parse_quote)
    from .gui_sender import GuiSender, headers_match, normalize_header, select_dropdown_row
    from .driver_server import DriverApp, make_server
except ImportError:
    import db_reader
    from db_reader import (DBReader, EchoGuard, SnapshotCache,
                           decode_content, is_system_chat, parse_chatroom_nicks,
                           parse_message, parse_quote)
    from gui_sender import GuiSender, headers_match, normalize_header, select_dropdown_row
    from driver_server import DriverApp, make_server


CHAT = {'chatId': 'room@chatroom', 'chatName': '测试', 'isGroup': True,
        'lastTimestamp': 100, 'summary': 'hi'}


def varint(value: int) -> bytes:
    groups = [value & 127]
    value >>= 7
    while value:
        groups.append((value & 127) | 128)
        value >>= 7
    return bytes(reversed(groups))


def message_row(local_id=1, timestamp=100, sender=1, text='hi', local_type=1):
    return {'local_id': local_id, 'server_id': local_id + 1000, 'local_type': local_type,
            'sort_seq': local_id, 'real_sender_id': sender, 'create_time': timestamp,
            'status': 0, 'message_content': text, 'compress_content': None,
            'WCDB_CT_message_content': 0}


def tsv_lines(labels: list[str]) -> str:
    header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n'
    return header + ''.join(f'5\t1\t1\t1\t{i + 1}\t1\t20\t{i * 40}\t100\t20\t95\t{label}\n'
                            for i, label in enumerate(labels))


class ParsingTests(unittest.TestCase):
    def test_zstd_and_plain_bytes(self):
        self.assertEqual(decode_content('中文'.encode()), '中文')
        module = decode_content.__module__
        with patch(module + '.subprocess.run', return_value=subprocess.CompletedProcess(
                [], 0, stdout='解压内容'.encode(), stderr=b'')) as run:
            self.assertEqual(decode_content(b'\x28\xb5\x2f\xfdcompressed'), '解压内容')
            self.assertEqual(run.call_args.args[0], ['zstd', '-d', '-c'])
            self.assertTrue(run.call_args.kwargs['check'])

    def test_blacklist_mention_names_and_self(self):
        row = message_row(text='wxid_admin:\n/拉黑 @阿明')
        row['source'] = '<msgsource><atuserlist><![CDATA[wxid_a]]></atuserlist></msgsource>'
        evt = parse_message(row, CHAT, {}, {'wxid_a': '联系人'}, 'wxid_self',
                            group_nicks={'wxid_a': '阿明'})
        self.assertFalse(evt['isAtSelf'])
        self.assertEqual(evt['mentions'], [{'userId': 'wxid_a', 'name': '阿明'}])

        row = message_row(text='wxid_admin:\n@助手\u2005/拉黑 @甲 @乙')
        row['source'] = b'\x28\xb5\x2f\xfdcompressed'
        xml = b'<msgsource><atuserlist><![CDATA[ wxid_self,wxid_a,,notify@all, wxid_b,wxid_a ]]></atuserlist></msgsource>'
        with patch(decode_content.__module__ + '.subprocess.run', return_value=Mock(stdout=xml)) as run:
            evt = parse_message(row, CHAT, {}, {'wxid_a': '甲'}, 'wxid_self')
        self.assertEqual(run.call_args.kwargs['input'], row['source'])
        self.assertTrue(evt['isAtSelf'])
        self.assertEqual(evt['mentions'], [{'userId': 'wxid_self', 'name': 'wxid_self'},
                                           {'userId': 'wxid_a', 'name': '甲'},
                                           {'userId': 'wxid_b', 'name': 'wxid_b'}])

    def test_invalid_or_absent_source_does_not_drop_message(self):
        for value in (None, '', b'<msgsource>', '<msgsource><atuserlist>notify@all</atuserlist></msgsource>'):
            evt = parse_message(dict(message_row(text='hello'), source=value), CHAT, {}, {}, 'self')
            self.assertEqual(evt['mentions'], [])
            self.assertEqual(evt['text'], 'hello')

    def test_group_prefix_overrides_numeric_sender(self):
        event = parse_message(message_row(text='wxid_alice:\n你好'), CHAT,
                              {1: 'wxid_other'}, {'wxid_alice': 'Alice'}, 'wxid_self')
        self.assertEqual(event['senderId'], 'wxid_alice')
        self.assertEqual(event['senderName'], 'Alice')
        self.assertEqual(event['text'], '你好')
        self.assertEqual(event['messageId'], 'room@chatroom:1')
        self.assertEqual(event['timestamp'], 100000)

    def test_name_mapping_fallback_and_compressed_column(self):
        row = message_row(text=None)
        row['compress_content'] = b'hello'
        event = parse_message(row, CHAT, {1: 'wxid_alice'}, {}, 'wxid_self')
        self.assertEqual(event['senderId'], 'wxid_alice')
        self.assertEqual(event['text'], 'hello')

    def test_quote_xml_and_regex_fallback(self):
        xml = '<msg><appmsg><title><![CDATA[A < B]]></title><refermsg><content>old &amp; new</content></refermsg></appmsg></msg>'
        self.assertEqual(parse_quote(xml), ('A < B', 'old & new'))
        malformed = '<title>answer</title><refermsg><content><![CDATA[quoted]]></content></refermsg>'
        self.assertEqual(parse_quote(malformed), ('answer', 'quoted'))
        event = parse_message(message_row(text=xml, local_type=49), CHAT, {}, {}, 'self')
        self.assertEqual((event['text'], event['quotedText']), ('A < B', 'old & new'))
        self.assertEqual(parse_quote('<!DOCTYPE x [<!ENTITY x "boom">]><title>&x;</title>'),
                         ('&x;', ''))

    def test_media_and_system_chats(self):
        for kind, expected in ((3, '[图片]'), (47, '[表情包]'), (34, '[语音]')):
            event = parse_message(message_row(local_type=kind), CHAT, {}, {}, 'self')
            self.assertEqual(event['text'], expected)
        for name in ('weixin', 'mphelper', 'gh_abc', 'brands_abc'):
            self.assertTrue(is_system_chat(name))
        self.assertFalse(is_system_chat('filehelper'))

    def test_group_at_self_by_nickname_and_alias(self):
        contacts = {'wxid_self': '助手', 'wxid_alice': 'Alice'}
        ev1 = parse_message(message_row(text='wxid_alice:\n@助手\u2005'), CHAT,
                            {1: 'wxid_alice'}, contacts, 'wxid_self')
        self.assertTrue(ev1['isAtSelf'])
        ev2 = parse_message(message_row(text='wxid_alice:\n@助手 在吗'), CHAT,
                            {1: 'wxid_alice'}, contacts, 'wxid_self', self_names=('助手',))
        self.assertTrue(ev2['isAtSelf'])
        ev3 = parse_message(message_row(text='wxid_alice:\n@助手朋友 别走'), CHAT,
                            {1: 'wxid_alice'}, contacts, 'wxid_self')
        self.assertFalse(ev3['isAtSelf'])
        ev4 = parse_message(message_row(text='wxid_alice:\n请问@助手 在不在'), CHAT,
                            {1: 'wxid_alice'}, contacts, 'wxid_self')
        self.assertTrue(ev4['isAtSelf'])
        self.assertTrue(headers_match('办测试(302)', '🌟测试'))
        self.assertTrue(headers_match('测试(302)', '🌟测试'))
        self.assertFalse(headers_match('测试中学', '🌟测试'))

    def test_chatroom_group_nickname_takes_priority(self):
        def pb_str(field_num: int, text: str) -> bytes:
            raw = text.encode('utf-8')
            return bytes([(field_num << 3) | 2, len(raw)]) + raw
        member1 = pb_str(1, 'wxid_alice') + pb_str(2, '群里叫阿狸')
        member2 = pb_str(1, 'wxid_self') + pb_str(2, '群内助手')
        ext = bytes([(1 << 3) | 2, len(member1)]) + member1 + bytes([(1 << 3) | 2, len(member2)]) + member2
        nicks = parse_chatroom_nicks(ext)
        self.assertEqual(nicks, {'wxid_alice': '群里叫阿狸', 'wxid_self': '群内助手'})
        ev = parse_message(
            message_row(text='wxid_alice:\n@群内助手 你好'),
            CHAT, {1: 'wxid_alice'}, {'wxid_alice': '微信原名Alice', 'wxid_self': '助手'},
            'wxid_self', group_nicks=nicks,
        )
        self.assertEqual(ev['senderName'], '群里叫阿狸')
        self.assertTrue(ev['isAtSelf'])

    def test_ambiguous_group_name_and_allowed_media_dirs(self):
        dup_chats = [
            {'chatId': 'g1@chatroom', 'chatName': '测试', 'isGroup': True},
            {'chatId': 'g2@chatroom', 'chatName': '测试(5)', 'isGroup': True},
        ]
        sender = GuiSender(
            lambda cid: next((c for c in dup_chats if c['chatId'] == cid), None),
            list_chats=lambda: dup_chats,
        )
        res = sender.send({'chatId': 'g1@chatroom', 'chatName': '测试', 'isGroup': True, 'text': 'hi'}, dry_run=False)
        self.assertFalse(res['ok'])
        self.assertIn('Ambiguous', res['error'])
        with tempfile.TemporaryDirectory() as allowed_dir, tempfile.TemporaryDirectory() as other_dir:
            outside = Path(other_dir) / 'secret.txt'
            outside.write_text('secret', encoding='utf-8')
            with patch.dict(os.environ, {'WECHAT_ALLOWED_MEDIA_DIRS': allowed_dir}):
                with self.assertRaises(ValueError):
                    GuiSender._file_path(str(outside))

    def test_click_does_not_use_mousemove_sync(self):
        sender = GuiSender(lambda _cid: None)
        calls = []
        sender._run = lambda args, **kwargs: calls.append(args)
        sender._click(740, 625)
        self.assertEqual(calls, [['xdotool', 'mousemove', '740', '625', 'click', '1']])

    def test_noisy_animated_sticker_fits_one_mib_and_keeps_timing(self):
        import random
        rng = random.Random(19)
        with tempfile.TemporaryDirectory() as temp:
            src = Path(temp) / 'noise.gif'
            frames = [Image.frombytes('L', (240, 240), rng.randbytes(240 * 240)) for _ in range(32)]
            frames[0].save(src, save_all=True, append_images=frames[1:], duration=80, loop=0)
            self.assertGreater(src.stat().st_size, 1024 ** 2)
            out = GuiSender._stage_sticker_gif(src, stage_dir=Path(temp) / 'stage')
            self.assertLessEqual(out.stat().st_size, 1024 ** 2)
            with Image.open(out) as result:
                self.assertTrue(result.is_animated)
                elapsed = 0
                for i in range(result.n_frames):
                    result.seek(i)
                    elapsed += result.info['duration']
                self.assertEqual(elapsed, 32 * 80)

    def test_stage_sticker_gif_converts_static_png_to_gif(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / 'cat.png'
            stage = Path(td) / 'stage'
            Image.new('RGBA', (400, 320), (255, 128, 0, 255)).save(src, format='PNG')
            out = GuiSender._stage_sticker_gif(src, stage_dir=stage)
            self.assertEqual(out.suffix, '.gif')
            self.assertTrue(out.is_file())
            with Image.open(out) as gif:
                self.assertEqual(gif.format, 'GIF')
                self.assertLessEqual(max(gif.size), 300)

    def test_stage_file_preserves_filename_and_composite_file_type(self):
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / 'report.txt'
            stage = Path(td) / 'files'
            src.write_text('hello file', encoding='utf-8')
            out = GuiSender._stage_file(src, stage_dir=stage)
            self.assertEqual(out.name, 'report.txt')
            self.assertEqual(out.read_text(encoding='utf-8'), 'hello file')
        xml = '<msg><appmsg><title>report.txt</title></appmsg></msg>'
        ev = parse_message(message_row(text=xml, local_type=(6 << 32) | 49), CHAT, {}, {}, 'self')
        self.assertEqual(ev['text'], 'report.txt')


class EchoTests(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.guard = EchoGuard('self', clock=lambda: self.now)

    def event(self, chat='filehelper', sender='self', text='hello'):
        return {'chatId': chat, 'senderId': sender, 'text': text}

    def test_self_except_filehelper(self):
        self.assertTrue(self.guard.should_skip(self.event(chat='friend')))
        self.assertFalse(self.guard.should_skip(self.event()))
        self.assertFalse(self.guard.should_skip(self.event(chat='friend', sender='friend')))

    def test_twelve_second_window_and_normalized_fingerprint(self):
        self.guard.record_send('filehelper', 'Ａ  hello\nworld')
        self.assertTrue(self.guard.should_skip(self.event(text='unrelated')))
        self.now += 13
        self.assertFalse(self.guard.should_skip(self.event(text='unrelated')))
        self.assertTrue(self.guard.should_skip(self.event(text='A hello world')))
        self.now += 108
        self.assertFalse(self.guard.should_skip(self.event(text='A hello world')))

    def test_other_chat_send_does_not_suppress_filehelper(self):
        self.guard.record_send('friend', 'hello')
        self.assertFalse(self.guard.should_skip(self.event()))


class MediaConfirmationTests(unittest.TestCase):
    def setUp(self):
        from PIL import Image
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch.dict(os.environ, {'WECHAT_ALLOWED_MEDIA_DIRS': tmp.name}))
        self.path = Path(tmp.name) / 'test.png'
        Image.new('RGB', (2, 2)).save(self.path)
        self.now = 0.0
        self.sleeps = []
        self.reader = Mock()
        self.setup_sender()

    def setup_sender(self):
        self.sender = GuiSender(lambda _: CHAT, clock=lambda: self.now, sleep=self.sleep,
                                outgoing_media=self.reader)
        self.sender._navigate = Mock(return_value=CHAT['chatName'])
        self.sender._stage_file = self.sender._stage_sticker_gif = lambda path: path
        for name in ['_key', '_click', '_assert_active_window', '_clipboard_image', '_clipboard_uri', '_clipboard_text']:
            setattr(self.sender, name, Mock())

    def sleep(self, seconds):
        self.now += seconds
        self.sleeps.append(seconds)

    def test_wait_for_new_media_after_return(self):
        def read(chat_id, *args):
            self.assertEqual(chat_id, CHAT['chatId'])
            if not args:
                self.sender._key.assert_not_called()
                return {'shard': 17}
            self.assertEqual(self.sender._key.call_args.args, ('Return',))
            self.assertEqual(args, ({'shard': 17}, (3,)))
            if self.now > 1.2:
                return {'localId': 18, 'serverId': '999'}
        self.reader.side_effect = read
        result = self.sender.send(dict(CHAT, imagePath=str(self.path)), dry_run=False)
        self.assertEqual(self.sleeps, [0.85, 0.25, 0.25])
        self.assertEqual(result, dict(ok=True, dryRun=False, confirmedInDb=True,
                                      localId=18, serverId='999', verifiedHeader=CHAT['chatName']))

    def test_local_row_before_server_id_is_not_resent(self):
        self.reader.side_effect = [{}, {'localId': 4, 'serverId': None},
                                   {'localId': 4, 'serverId': '456'}]
        result = self.sender.send(dict(CHAT, imagePath=str(self.path)), dry_run=False)
        self.assertEqual(result['serverId'], '456')
        self.assertEqual(self.sleeps, [0.85, 0.25])
        self.assertEqual(sum(call.args == ('Return',) for call in self.sender._key.call_args_list), 1)

    def test_delayed_server_id_after_four_seconds_is_archivable_without_resend(self):
        def read(chat_id, *args):
            if not args:
                return {}
            elapsed = self.now - self.sender._last_sent
            if elapsed < 3.5:
                return None
            return {'localId': 27292, 'serverId': '456' if elapsed >= 6 else None}

        self.reader.side_effect = read
        result = self.sender.send(dict(CHAT, imagePath=str(self.path)), dry_run=False)
        self.assertTrue(result['confirmedInDb'])
        self.assertEqual((result['localId'], result['serverId']), (27292, '456'))
        self.assertAlmostEqual(self.now, 6.85)
        self.assertEqual(sum(call.args == ('Return',) for call in self.sender._key.call_args_list), 1)

    def test_server_id_grace_is_bounded_and_preserves_first_local_row(self):
        with patch.dict(os.environ, {'WECHAT_SEND_SERVER_ID_GRACE_SEC': '1.5'}):
            self.setup_sender()
        self.reader.side_effect = [{}, {'localId': 4, 'serverId': None}, sqlite3.OperationalError('busy'),
                                   {'localId': 5, 'serverId': 'other'}] + [{'localId': 4, 'serverId': None}] * 24
        result = self.sender.send(dict(CHAT, imagePath=str(self.path)), dry_run=False)
        self.assertTrue(result['ok'] and result['confirmedInDb'])
        self.assertEqual((result['localId'], result['serverId']), (4, None))
        self.assertAlmostEqual(self.now, 0.85 + 4 + 1.5)
        self.assertEqual(sum(call.args == ('Return',) for call in self.sender._key.call_args_list), 1)

    def test_jpeg_pastes_as_fast_png_without_resizing(self):
        src = self.path.with_suffix('.jpg')
        Image.new('RGB', (1600, 1067), 'skyblue').save(src)
        self.reader.side_effect = [{}, {'localId': 4, 'serverId': '456'}]

        def check_png(path):
            with Image.open(path) as png:
                self.assertEqual((png.format, png.size), ('PNG', (1600, 1067)))

        self.sender._clipboard_image.side_effect = check_png
        with patch.object(Image.Image, 'save', autospec=True, side_effect=Image.Image.save) as save:
            result = self.sender.send(dict(CHAT, imagePath=str(src)), dry_run=False)
        self.assertTrue(result['confirmedInDb'])
        self.assertEqual(save.call_count, 1)
        self.assertEqual(save.call_args.kwargs['compress_level'], 1)
        self.assertFalse(save.call_args.kwargs.get('optimize'))
        self.sender._clipboard_image.assert_called_once()
        self.sender._clipboard_uri.assert_not_called()

    def test_oversized_png_is_resized_before_paste(self):
        # Incompressible RGB pixels exceed 5 MiB at 1920px but fit at 1600px.
        Image.frombytes('RGB', (1920, 1000), os.urandom(1920 * 1000 * 3)).save(self.path)
        self.reader.side_effect = [{}, {'localId': 4, 'serverId': '456'}]

        def check_png(path):
            self.assertLessEqual(path.stat().st_size, 5 * 1024 * 1024)
            with Image.open(path) as png:
                self.assertEqual((png.format, png.width), ('PNG', 1600))

        self.sender._clipboard_image.side_effect = check_png
        self.assertTrue(self.sender.send(dict(CHAT, imagePath=str(self.path)), dry_run=False)['confirmedInDb'])
        self.sender._clipboard_image.assert_called_once()

    def test_missing_image_fails_after_four_seconds(self):
        self.reader.side_effect = lambda *args: {} if len(args) == 1 else None
        result = self.sender.send(dict(CHAT, imagePath=str(self.path)), dry_run=False)
        self.assertEqual(result['code'], 'send_unconfirmed')
        self.assertFalse(result['ok'])
        self.assertAlmostEqual(self.now, 4.85)
        self.assertFalse(self.sender._lock.locked())

    def test_file_and_sticker_have_distinct_expected_types(self):
        for field, sticker, expected in [('filePath', False, {49, (6 << 32) | 49}),
                                          ('imagePath', True, {47, 3, (8 << 32) | 49})]:
            self.reader.side_effect = [{}, {'localId': 10, 'serverId': '991'}]
            result = self.sender.send(dict(CHAT, **{field: str(self.path)}, asSticker=sticker), dry_run=False)
            self.assertTrue(result['confirmedInDb'])
            self.assertEqual(self.sleeps[-1], 0.75)
            self.assertEqual(set(self.reader.call_args.args[2]), expected)

    def test_dry_run_skips_db(self):
        self.assertTrue(self.sender.send(dict(CHAT, imagePath=str(self.path)), dry_run=True)['dryRun'])
        self.reader.assert_not_called()

    def test_text_confirmation_only_polls_new_text_without_resending(self):
        self.reader.side_effect = [{'shard': 10}, {'localId': 11, 'serverId': None},
                                   {'localId': 11, 'serverId': '987'}]
        result = self.sender.send(dict(CHAT, text='hello'), dry_run=False)
        self.assertEqual((result['localId'], result['serverId']), (11, '987'))
        self.assertEqual(self.reader.call_args.args[1:], ({'shard': 10}, (1,)))
        self.assertEqual(sum(c.args == ('Return',) for c in self.sender._key.call_args_list), 1)

    def test_text_timeout_is_success(self):
        self.reader.side_effect = lambda chat, *args: None if args else {}
        result = self.sender.send(dict(CHAT, text='hello'), dry_run=False)
        self.assertTrue(result['ok'])
        self.assertFalse(result['confirmedInDb'])
        self.assertLess(self.now, 3.1)
        self.assertEqual(sum(c.args == ('Return',) for c in self.sender._key.call_args_list), 1)

    def test_location_and_location_quote(self):
        xml = '<msg><location x="12.345" y="67.890" fromusername="wxid_secret"/></msg>'
        quoted = '<msg><appmsg><title>哪儿</title><refermsg><type>48</type><content><![CDATA[' + xml + ']]></content></refermsg></appmsg></msg>'
        for typ, body, field in [(48, xml, 'text'), (49, quoted, 'quotedText')]:
            event = parse_message(message_row(local_type=typ, text=body), CHAT, {}, {}, 'self')
            self.assertEqual(event[field], '[位置]')
            self.assertNotRegex(str(event), '12.345|67.890|fromusername|<location')

    def test_plain_file_vs_link(self):
        for subtype, expected in [(6, True), (5, False)]:
            xml = f'<msg><appmsg><title>clip.mp4</title><type>{subtype}</type></appmsg></msg>'
            event = parse_message(message_row(local_type=49, text=xml), CHAT, {}, {}, 'self')
            self.assertEqual(bool(event['attachments']), expected)
            if expected:
                self.assertEqual(event['attachments'][0]['filename'], 'clip.mp4')


    def test_db_snapshot_error_stops_before_paste(self):
        self.reader.side_effect = sqlite3.OperationalError('busy')
        self.assertEqual(self.sender.send(dict(CHAT, imagePath=str(self.path)), dry_run=False)['code'], 'send_unconfirmed')
        self.sender._key.assert_not_called()

    def test_outgoing_lookup_isolated_by_shard_chat_sender_type_and_watermark(self):
        reader = DBReader.__new__(DBReader)
        reader.self_id = 'my_id'
        reader._message_databases = lambda: ['old', 'active']
        shards = {key: sqlite3.connect(':memory:') for key in reader._message_databases()}
        reader.cache = Mock()
        reader.cache.read.side_effect = lambda key, operation: operation(shards[key])
        for db in shards.values():
            self.addCleanup(db.close)
            db.execute('CREATE TABLE Name2Id(user_name TEXT)')
            db.execute("INSERT INTO Name2Id VALUES ('other'), ('my_id')")
            for chat in ('target', 'other'):
                table = 'Msg_' + hashlib.md5(chat.encode()).hexdigest()
                db.execute(f'CREATE TABLE "{table}" (local_id INTEGER PRIMARY KEY, server_id, local_type, real_sender_id)')
        def insert(key, chat, values):
            table = 'Msg_' + hashlib.md5(chat.encode()).hexdigest()
            shards[key].execute(f'INSERT INTO "{table}" VALUES (?, ?, ?, ?)', values)
        insert('old', 'target', (99, 123, 3, 2))
        insert('active', 'target', (1, 234, 3, 2))
        mark = reader.outgoing_media('target')
        self.assertEqual(mark, {'old': 99, 'active': 1})
        insert('active', 'other', (2, 456, 3, 2))
        insert('active', 'target', (2, 345, 3, 1))
        insert('active', 'target', (3, 567, 1, 2))
        self.assertIsNone(reader.outgoing_media('target', mark, (3,)))
        insert('active', 'target', (4, -1, 3, 2))
        self.assertEqual(reader.outgoing_media('target', mark, (3,)),
                         {'localId': 4, 'serverId': str(2**64 - 1)})


class NavigationTests(unittest.TestCase):
    def test_header_normalization(self):
        self.assertEqual(normalize_header(' 测 试 （ 123 ）\n'), '测试')
        self.assertTrue(headers_match('测试 (12)', '测试'))
        self.assertFalse(headers_match('测试二', '测试'))
        self.assertFalse(headers_match('', ''))

    def test_dropdown_skips_network_and_wrong_section(self):
        tsv = tsv_lines(['搜索网络结果', '测试', '联系人', '测试', '群聊', '测试'])
        self.assertEqual(select_dropdown_row(tsv, '测试', True), (280, 239))
        self.assertEqual(select_dropdown_row(tsv, '测试', False), (280, 199))
        self.assertIsNone(select_dropdown_row(tsv_lines(['搜索网络结果', '测试']), '测试', True))
        # A section heading alone never identifies the first result.
        emoji_pos = select_dropdown_row(tsv_lines(['群聊', 'garbled', '聊天记录', '测试']), '🌟测试', True)
        self.assertIsNone(emoji_pos)
        self.assertIsNone(select_dropdown_row(tsv_lines(['群聊', 'garbled']), '测试', True))
        self.assertIsNone(select_dropdown_row(tsv_lines(['搜索网络结果', 'garbled']), '🌟测试', True))

    def test_dropdown_ambiguous_or_missing_is_rejected(self):
        self.assertIsNone(select_dropdown_row(tsv_lines(['群聊', '测试', '测试']), '测试', True))
        self.assertIsNone(select_dropdown_row(tsv_lines(['联系人', '测试']), '测试', True))
        self.assertIsNone(select_dropdown_row(tsv_lines(['群聊', '测试二']), '测试', True))

    def test_active_header_skips_search(self):
        sender = GuiSender(lambda _: CHAT, sleep=lambda _: None)
        with patch.object(sender, '_prepare_window'), patch.object(sender, '_ocr', return_value='测试(3)'), \
                patch.object(sender, '_clipboard_text') as clipboard, patch.object(sender, '_key') as key:
            self.assertEqual(sender._navigate('测试', True), '测试(3)')
            clipboard.assert_not_called()
            key.assert_not_called()

    def test_mismatched_post_search_header_never_sends(self):
        # Exercise the legacy private search. Group delivery has its own
        # foreground-only integration tests in tests/test_group_navigation.py.
        private = dict(CHAT, isGroup=False)
        sender = GuiSender(lambda _: private, sleep=lambda _: None)
        with patch.object(sender, '_prepare_window'), \
                patch.object(sender, '_ocr', side_effect=['别的聊天', tsv_lines(['联系人', '测试']), '错误聊天']), \
                patch.object(sender, '_clipboard_text'), patch.object(sender, '_click'), \
                patch.object(sender, '_key') as key:
            result = sender.send(dict(private, text='hello'), dry_run=False)
            self.assertFalse(result['ok'])
            self.assertIn('Header mismatch', result['error'])
            self.assertNotIn('Return', [call.args[0] for call in key.call_args_list])
            self.assertNotIn('Escape', [call.args[0] for call in key.call_args_list])
            self.assertEqual(key.call_args_list[-1].args[0], 'BackSpace')

    def test_rate_guard_and_dry_run(self):
        sleeps = []
        with patch.dict('os.environ', {}, clear=True):
            sender = GuiSender(lambda chat_id: CHAT if chat_id == CHAT['chatId'] else None,
                               clock=lambda: 100.0, sleep=sleeps.append)
        self.assertEqual(sender.max_sends_per_window, 60)
        self.assertEqual(sender.window_sec, 600)
        self.assertEqual(sender.min_interval_sec, 1.0)
        sender._sent.append(99.5)
        sender._rate_guard()
        self.assertAlmostEqual(sleeps[-1], 0.5)
        sender._sent.extend([99.5] * 19)
        sender._rate_guard()
        sender._sent.extend([99.5] * 40)
        with self.assertRaisesRegex(RuntimeError, 'Rate limit'):
            sender._rate_guard()
        rejected = sender.send(dict(CHAT, text='hello'), dry_run=False)
        self.assertFalse(rejected['ok'])
        self.assertEqual(rejected['code'], 'rate_limited')
        self.assertEqual(rejected['retryAfterSec'], 600)
        with patch.object(sender, '_navigate', side_effect=AssertionError('GUI accessed')):
            self.assertTrue(sender.send(dict(CHAT, text='hello'), dry_run=True)['ok'])
            self.assertFalse(sender.send(dict(CHAT, chatId='missing', text='hello'), dry_run=True)['ok'])

    def test_configured_rate_guard_and_sticker_reserve(self):
        now = [100.0]
        sleeps = []
        with patch.dict('os.environ', {'WECHAT_SEND_MAX_PER_WINDOW': '20',
                                       'WECHAT_SEND_WINDOW_SEC': '10',
                                       'WECHAT_SEND_MIN_INTERVAL_SEC': '1.2'}):
            sender = GuiSender(lambda chat_id: CHAT, clock=lambda: now[0], sleep=sleeps.append)
        sender._sent.append(99.5)
        sender._rate_guard()
        self.assertAlmostEqual(sleeps[-1], 0.7)
        sender._sent.extend([99.5] * 17)
        with self.assertRaisesRegex(RuntimeError, 'reserved'):
            sender._rate_guard(sticker=True)
        sender._rate_guard()
        sender._sent.extend([99.5] * 2)
        result = sender.send(dict(CHAT, text='hello'), dry_run=False)
        self.assertEqual(result['code'], 'rate_limited')
        self.assertEqual(result['retryAfterSec'], 10)
        self.assertFalse(sender._lock.locked())
        now[0] = 109.5
        sender._rate_guard()
        self.assertEqual(len(sender._sent), 0)

    def test_rate_guard_invalid_config(self):
        for name, value in [('WECHAT_SEND_MAX_PER_WINDOW', '0'),
                            ('WECHAT_SEND_WINDOW_SEC', 'nan'),
                            ('WECHAT_SEND_MIN_INTERVAL_SEC', '-1'),
                            ('WECHAT_SEND_SERVER_ID_GRACE_SEC', '-1'),
                            ('WECHAT_SEND_SERVER_ID_GRACE_SEC', 'inf')]:
            with self.subTest(name=name), patch.dict('os.environ', {name: value}):
                with self.assertRaises(ValueError):
                    GuiSender(lambda chat_id: CHAT)


class PollingTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name) / 'wxid_self_7313' / 'db_storage'
        for subdir in ('contact', 'session', 'message'):
            (self.root / subdir).mkdir(parents=True, exist_ok=True)
        self.state = Path(self.directory.name) / 'state.json'
        self.sql('contact/contact.db', [
            'CREATE TABLE contact(username TEXT, nick_name TEXT, remark TEXT)',
            "INSERT INTO contact VALUES ('room@chatroom', '昵称', '测试')"])
        self.sql('session/session.db', [
            'CREATE TABLE SessionTable(username TEXT, summary TEXT, last_timestamp INTEGER, unread_count INTEGER)',
            "INSERT INTO SessionTable VALUES ('room@chatroom', 'hi', 100, 0)"])
        self.table = 'Msg_' + hashlib.md5(CHAT['chatId'].encode()).hexdigest()
        for shard in (0, 1):
            self.sql(f'message/message_{shard}.db', [
                'CREATE TABLE Name2Id(user_name TEXT, is_session INTEGER)',
                "INSERT INTO Name2Id VALUES ('wxid_friend', 1)",
                f'CREATE TABLE {self.table}(local_id INTEGER, server_id INTEGER, local_type INTEGER, '
                'sort_seq INTEGER, real_sender_id INTEGER, create_time INTEGER, status INTEGER, '
                'message_content BLOB, compress_content BLOB, WCDB_CT_message_content INTEGER)'])
        self.insert(0, 1, 100)

    def sql(self, relative, statements):
        connection = sqlite3.connect(self.root / relative)
        try:
            for statement in statements:
                connection.execute(statement)
            connection.commit()
        finally:
            connection.close()

    def insert(self, shard, local_id, timestamp):
        self.sql(f'message/message_{shard}.db', [
            f"INSERT INTO {self.table} VALUES ({local_id}, 1000, 1, 0, 1, {timestamp}, 0, 'hello', NULL, 0)"])

    def reader(self):
        reader = DBReader(self.root, self_id="wxid_self", state_path=self.state)
        self.addCleanup(reader.close)
        return reader

    def test_export_is_read_only_and_confined(self):
        cache = SnapshotCache(self.root)
        with self.assertRaises(sqlite3.OperationalError):
            cache.read('contact/contact.db', lambda db: db.execute('DELETE FROM contact'))
        outside = self.root.parent / 'outside.db'
        outside.touch()
        with self.assertRaises(ValueError):
            cache.read('../outside.db', lambda db: None)

    def test_source_optional_across_message_shards(self):
        self.insert(1, 2, 101)
        xml = '<msgsource><atuserlist>wxid_self,wxid_friend</atuserlist></msgsource>'
        self.sql('message/message_1.db', [
            f'ALTER TABLE {self.table} ADD COLUMN source BLOB',
            f"UPDATE {self.table} SET source = '{xml}'"])
        reader = self.reader()
        rows = reader._scan([CHAT], baseline=False)[CHAT['chatId']]
        self.assertEqual([row['source'] for row, _ in rows], ['', xml])
        row, names = rows[1]
        evt = reader._parse_scanned_row(CHAT, row, names, {}, {})
        self.assertTrue(evt['isAtSelf'])
        self.assertEqual([m['userId'] for m in evt['mentions']], ['wxid_self', 'wxid_friend'])

    def test_startup_shards_retry_and_restart_watermarks(self):
        reader = self.reader()
        self.assertEqual(reader.self_id, 'wxid_self')
        self.assertEqual(reader.contacts()[CHAT['chatId']], '测试')
        reader.initialize_watermarks()
        deliver = Mock(return_value=True)
        guard = EchoGuard(reader.self_id)
        self.assertEqual(reader.poll(deliver, guard), 0)
        deliver.assert_not_called()
        self.insert(1, 2, 101)
        self.assertEqual(reader.poll(lambda event: False, guard), 0)
        self.assertEqual(reader.poll(deliver, guard), 1)
        self.assertEqual(deliver.call_args.args[0]['messageId'], 'room@chatroom:2')
        self.assertEqual(reader.poll(deliver, guard), 0)
        persisted = json.loads(self.state.read_text(encoding='utf-8'))
        self.assertEqual(persisted['watermarks'][CHAT['chatId']], [101, 2])
        self.insert(0, 3, 102)
        restarted = self.reader()
        restarted.initialize_watermarks()
        self.assertEqual(restarted.poll(deliver, guard), 0)
        self.insert(0, 4, 102)
        self.assertEqual(restarted.poll(deliver, guard), 1)


class FakeReader:
    self_id = 'wxid_self'
    db_dir = Path('/fake/db_storage')

    def contacts(self):
        return {CHAT['chatId']: CHAT['chatName']}

    def chats(self, contacts=None):
        return [dict(CHAT)]

    def close(self):
        pass


class ForwardTests(unittest.TestCase):
    def message(self, content, kind=49):
        return parse_message(dict(local_type=kind, local_id=1, create_time=1, server_id='123',
                                  real_sender_id=7, message_content=content),
                             CHAT, {7: 'sender'}, {}, 'bot')

    def test_direct_nested_and_inline_quote(self):
        inner = '<recordinfo><datalist><dataitem datatype="1" text="嵌套文本"/></datalist></recordinfo>'
        record = ('<recordinfo><datalist><dataitem datatype="1"><sourcename>猫</sourcename>'
                  '<sourcetime>18:00</sourcetime><datadesc>出发</datadesc></dataitem>'
                  '<dataitem datatype="17"><recordxml>' + html.escape(inner) + '</recordxml></dataitem>'
                  '<dataitem datatype="6"><datadesc>123.456</datadesc></dataitem>'
                  '<dataitem datatype="8"><datatitle>游记.pdf</datatitle></dataitem>'
                  '<dataitem datatype="2"/><dataitem datatype="3"/><dataitem datatype="4"/>'
                  '<dataitem datatype="5"><datatitle>链接名</datatitle></dataitem></datalist></recordinfo>')
        for kind, value in [(((19 << 32) | 49), html.escape(html.escape(record))), (49, '<![CDATA[' + record + ']]>')]:
            app = '<appmsg><title>群聊</title><type>19</type><recorditem>' + value + '</recorditem></appmsg>'
            text = self.message(app, kind)['text']
            for expected in ('[合并转发: 群聊]', '[18:00] 猫: 出发', '嵌套文本', '[位置]', '[文件: 游记.pdf]',
                             '[图片]', '[语音]', '[视频]', '[链接: 链接名]'):
                self.assertIn(expected, text)
            self.assertNotIn('123.456', text)
            quote = ('<appmsg><title>帮我看看</title><refermsg><svrid>123</svrid>'
                     f'<type>{kind}</type><content>{html.escape(app)}</content></refermsg></appmsg>')
            evt = self.message(quote)
            self.assertEqual(evt['quotedText'], text)
            self.assertEqual(evt['text'], '帮我看看')

    def test_history_lookup_and_limits(self):
        record = '<recordinfo><datalist>' + '<dataitem datatype="1" text="鱼干"/>' * 43 + '</datalist></recordinfo>'
        app = '<appmsg><recorditem>' + record + '</recorditem></appmsg>'
        text = self.message(app)['text']
        self.assertEqual(text.count('鱼干'), 40)
        self.assertIn('另有3条', text)
        self.assertLessEqual(len(self.message(app.replace('鱼干', '鱼' * 100))['text']), 3500)
        evt = {'quotedServerId': '123'}
        reader = DBReader.__new__(DBReader)
        reader.self_id = 'bot'
        reader._self_names = ()
        row = dict(local_type=((19 << 32) | 49), local_id=1, create_time=1, server_id='123',
                   real_sender_id=7, message_content=app)
        reader._read_quoted_original = lambda *_: ('found', (row, {7: 'sender'}))
        reader._hydrate_quoted_message(CHAT, evt, {}, {})
        self.assertEqual(evt['quotedText'], text)


class HttpTests(unittest.TestCase):
    def test_video_requires_explicit_master_authorization_and_no_click_veto(self):
        for master, click, allowed, dry, expected in [
            ('0', '1', True, False, False), ('1', '0', True, False, False),
            ('true', '1', True, False, False), ('1', 'true', True, False, False),
            ('1', '1', False, False, False), ('1', '1', True, True, False),
            ('1', '1', True, False, True),
        ]:
            with self.subTest(master=master, click=click, allowed=allowed, dry=dry), patch.dict(
                    os.environ, WECHAT_AUTO_LOAD_VIDEO=master, WECHAT_VIDEO_ALLOW_CLICK=click):
                sender = Mock()
                sender.load_video.return_value = True
                app = DriverApp(Mock(self_id='bot'), 'fixture', dry, sender=sender,
                                allowed_chats=['peer'], allow_send=allowed)
                for chat, ready in [('other', False), ('peer', expected)]:
                    result = app.load_video({'chatId': chat, 'svrId': '123'}, lambda: True)
                    self.assertIs(result['ready'], ready)
                self.assertEqual(sender.load_video.call_count, int(expected))

    def setUp(self):
        self.app = DriverApp(FakeReader(), 'test-token')
        self.app.sender.wechat_pid = lambda: 123
        self.server = make_server(self.app, 0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.cleanup_server)

    def cleanup_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.app.close()

    def request(self, method, path, body=None, token='test-token'):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        headers = {'Content-Type': 'application/json'}
        if token is not None:
            headers['Authorization'] = 'Bearer ' + token
        payload = json.dumps(body).encode() if body is not None else None
        try:
            connection.request(method, path, body=payload, headers=headers)
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def test_avatar_resolution_auth_and_sqlite_fallback(self):
        with tempfile.TemporaryDirectory() as td, patch.object(tempfile, 'gettempdir', return_value=td):
            root = Path(td)
            reader = DBReader(root, self_id="bot", state_path=root/'state.json')
            self.app.reader = reader
            contacts = sqlite3.connect(':memory:', check_same_thread=False)
            heads = sqlite3.connect(':memory:', check_same_thread=False)
            for conn in (contacts, heads):
                self.addCleanup(conn.close)
                conn.row_factory = sqlite3.Row
            contacts.execute('CREATE TABLE contact(username, nick_name, remark, alias, big_head_url, small_head_url)')
            contacts.execute("INSERT INTO contact VALUES ('u','Someone','nickname','AliasABC','https://wx.qlogo.cn/a','')")
            heads.execute('CREATE TABLE head_image(username, md5, image_buffer BLOB)')
            jpeg = b'\xff\xd8\xfflocal'
            heads.executemany('INSERT INTO head_image VALUES (?, ?, ?)', [('u', '', jpeg), ('bot', '', jpeg)])
            dbs = {'contact/contact.db': contacts, 'head_image/head_image.db': heads}
            reader.cache.read = lambda key, op: op(dbs[key])
            self.assertEqual(self.request('POST', '/avatar/resolve', {}, token=None)[0], 401)
            with patch.dict(os.environ, {'WECHAT_ALLOW_AVATAR_DOWNLOAD': '0'}), \
                    patch.object(db_reader, '_avatar_download') as disabled:
                self.assertEqual(reader.resolve_avatar(user_id='u')['source'], 'image_buffer')
                disabled.assert_not_called()
            self.enterContext(patch.dict(os.environ, {'WECHAT_ALLOW_AVATAR_DOWNLOAD': '1'}))
            with patch.object(db_reader, '_avatar_download', side_effect=TimeoutError):
                code, out = self.request('POST', '/avatar/resolve', {'chatId': 'room', 'targetName': 'liasab'})
                self.assertEqual(code, 200)
                self.assertEqual(out['source'], 'image_buffer')
                self.assertEqual(Path(out['path']).read_bytes(), jpeg)
                self.assertEqual(out['displayName'], 'nickname')
                self.assertEqual(reader.resolve_avatar(target_name='管理员', owner_ids=['u'])['username'], 'u')
                self.assertEqual(reader.resolve_avatar(target_name='你')['username'], 'bot')
                self.assertFalse(reader.resolve_avatar('other@chatroom', target_name='liasab')['ok'])
                self.assertFalse(reader.resolve_avatar('other@chatroom', user_id='u')['ok'])
                reader.room_nicks = lambda: {'room': {'u': '小鱼干'}, 'a@chatroom': {'u': ''}}
                self.assertEqual(reader.resolve_avatar('a@chatroom', target_name='liasab')['username'], 'u')
                self.assertEqual(reader.resolve_avatar('room', target_name='鱼干')['displayName'], '小鱼干')
            with patch.object(db_reader, '_avatar_download', return_value=b'GIF89aimage') as download:
                online = reader.resolve_avatar(user_id='u', target_name='你')
                self.assertEqual(online['source'], 'big_head_url')
                self.assertEqual(online['mimeType'], 'image/gif')
                self.assertEqual(download.call_args.args[0], 'https://wx.qlogo.cn/a')
                self.assertLessEqual(download.call_args.kwargs['timeout'], 5)
            contacts.execute("UPDATE contact SET small_head_url='https://wx.qlogo.cn/b'")
            with patch.object(db_reader, '_avatar_download', side_effect=[b'<html>', jpeg]):
                self.assertEqual(reader.resolve_avatar(user_id='u')['source'], 'small_head_url')
            self.assertFalse(db_reader._avatar_download('https://wx.qlogo.cn.example.org/a'))

    def test_video_http_resolution_against_sqlite(self):
        with tempfile.TemporaryDirectory() as td, patch.object(tempfile, 'gettempdir', return_value=td):
            account = Path(td).resolve()
            storage = account / 'db_storage'
            (storage / 'message').mkdir(parents=True)
            reader = DBReader(storage, self_id='wxid_self', state_path=account/'state.json')
            self.app.reader = reader
            stem = 'e49b2299d8564cc04c4e2fffb3a321c0'
            db = sqlite3.connect(storage / 'message' / 'message_resource.db')
            try:
                db.executescript("""
                    CREATE TABLE ChatName2Id(user_name TEXT);
                    INSERT INTO ChatName2Id VALUES('room@chatroom');
                    CREATE TABLE MessageResourceInfo(chat_id, message_local_type, message_create_time,
                                                     message_local_id, message_svr_id, packed_info);
                """)
                db.execute('INSERT INTO MessageResourceInfo VALUES(1,43,1796990000,17,8000000000000000720,?)',
                           (b'\x12"\n ' + stem.encode(),))
                db.commit()
            finally:
                db.close()
            folder = account / 'msg' / 'video' / '2026-12'
            folder.mkdir(parents=True)
            cover = folder / (stem + '_thumb.jpg')
            Image.new('RGB', (54, 30), 'blue').save(cover)
            body = {'chatId': CHAT['chatId'], 'svrId': '8000000000000000720', 'kind': 'video', 'waitSec': 0}
            status, result = self.request('POST', '/media/resolve', body)
            self.assertEqual((status, result.get('variant')), (200, 'video_thumb'))
            self.assertEqual(Path(result['localPath']).read_bytes(), cover.read_bytes())
            (folder / (stem + '.mp4')).write_bytes(ImageResolutionTests.mp4)
            status, result = self.request('POST', '/media/resolve', body)
            self.assertEqual((status, result.get('variant')), (200, 'video'))
            status, conflict = self.request('POST', '/media/resolve', dict(body, kind='image'))
            self.assertEqual((status, conflict.get('code')), (409, 'media_kind_conflict'))
            self.assertNotIn('localPath', conflict)
            status, _ = self.request('POST', '/media/resolve', dict(body, chatId='another-room'))
            self.assertEqual(status, 404)

    def test_authenticated_health_and_chats(self):
        self.assertEqual(self.server.server_address[0], '127.0.0.1')
        status, body = self.request('GET', '/health')
        self.assertEqual(status, 200)
        self.assertEqual(body['selfWxid'], 'wxid_self')
        self.assertEqual(body['wechatPid'], 123)
        self.assertEqual(body['contactsCount'], 1)
        self.assertEqual(body['sessionsCount'], 1)
        self.assertIsNone(body['lastPollAt'])
        self.assertTrue(body['dryRun'])
        self.assertEqual(self.request('GET', '/chats')[1]['chats'][0]['chatId'], CHAT['chatId'])
        for path in ('/health', '/chats'):
            self.assertEqual(self.request('GET', path, token=None)[0], 401)
            self.assertEqual(self.request('GET', path, token='bad')[0], 401)

    def test_send_unconfirmed_http_503(self):
        self.app.sender.send = Mock(return_value={'ok': False, 'code': 'send_unconfirmed', 'error': 'not confirmed'})
        status, body = self.request('POST', '/send', dict(CHAT, imagePath='test.png'))
        self.assertEqual((status, body['code']), (503, 'send_unconfirmed'))

    def test_dry_run_send_and_validation(self):
        with patch.object(self.app.sender, '_navigate', side_effect=AssertionError('GUI accessed')):
            status, body = self.request('POST', '/send', dict(CHAT, text='hello'))
            self.assertEqual(status, 200)
            self.assertEqual(body, {'ok': True, 'dryRun': True,
                                    'verifiedHeader': '测试', 'confirmedInDb': False})
            self.assertEqual(self.request('POST', '/send', dict(CHAT, chatId='missing', text='hi'))[0], 400)
            self.assertEqual(self.request('POST', '/send', dict(CHAT, chatName='错误', text='hi'))[0], 400)
            self.assertEqual(self.request('POST', '/send', dict(CHAT, text='', imagePath=str(Path(tempfile.gettempdir()) / 'missing.png')))[0], 400)
            self.assertEqual(self.request('POST', '/send', dict(CHAT, imagePath=str(Path(tempfile.gettempdir()) / 'missing.png')))[0], 400)
            self.assertEqual(self.request('POST', '/send', dict(CHAT, text='hi'), token=None)[0], 401)

    def test_config_validation_and_unknown_routes(self):
        self.assertEqual(self.request('POST', '/config', {'dryRun': False})[0], 403)
        self.assertTrue(self.app.dry_run)
        self.app.allow_send = True
        self.assertEqual(self.request('POST', '/config', {'dryRun': False})[1],
                         {'ok': True, 'dryRun': False})
        self.assertFalse(self.request('GET', '/health')[1]['dryRun'])
        self.assertEqual(self.request('POST', '/config', {'dryRun': True})[0], 200)
        self.assertEqual(self.request('POST', '/config', {'dryRun': 'false'})[0], 400)
        self.assertEqual(self.request('POST', '/config', [True])[0], 400)
        self.assertEqual(self.request('POST', '/config', {'unknown': 1})[0], 400)
        self.assertEqual(self.request('GET', '/missing')[0], 404)
        self.assertEqual(self.request('POST', '/config', {}, token='bad')[0], 401)

    def test_unlisted_chat_never_reaches_live_sender(self):
        self.app.allow_send = True
        self.app.configure({'dryRun': False})
        send = self.app.sender.send = Mock(return_value={'ok': True})
        self.assertEqual(self.request('POST', '/send', dict(CHAT, text='fixture'))[0], 403)
        send.assert_not_called()
        self.app.allowed_chats = {CHAT['chatId']}
        self.assertEqual(self.request('POST', '/send', dict(CHAT, text='fixture'))[0], 200)
        self.assertFalse(send.call_args.kwargs['dry_run'])

    def test_transfer_requires_startup_permission_and_verified_sender(self):
        body = {k: CHAT[k] for k in ('chatId', 'chatName', 'isGroup')}
        body['transferId'] = 'fixture'
        claim = self.app.sender.claim_transfer = Mock(return_value={'ok': True, 'claimed': True})
        self.assertEqual(self.request('POST', '/claim_transfer', body, token=None)[0], 401)
        self.assertEqual(self.request('POST', '/claim_transfer', body)[0], 403)
        self.app.allow_send = True
        self.app.transfer_senders = frozenset({'approved'})
        self.assertEqual(self.request('POST', '/claim_transfer', body)[0], 403)
        self.app.configure({'dryRun': False})
        self.app.allowed_chats = {CHAT['chatId']}
        self.app.reader.verify_pending_transfer = Mock(return_value={'claimable': True, 'senderId': 'other'})
        self.assertEqual(self.request('POST', '/claim_transfer', body)[0], 403)
        for reason, status in [('transfer_not_found', 404), ('db_verification_incomplete', 503),
                               ('not_addressed_to_self', 403), ('transfer_expired', 409)]:
            self.app.reader.verify_pending_transfer.return_value = {'claimable': False, 'reason': reason}
            self.assertEqual(self.request('POST', '/claim_transfer', body)[0], status)
        self.app.reader.verify_pending_transfer.return_value = {'alreadyClaimed': True}
        self.assertTrue(self.request('POST', '/claim_transfer', body)[1]['alreadyClaimed'])
        claim.assert_not_called()
        self.app.reader.verify_pending_transfer.return_value = {'claimable': True, 'senderId': 'approved'}
        self.assertEqual(self.request('POST', '/claim_transfer', body)[0], 200)
        self.app.reader.verify_pending_transfer.return_value['senderId'] = 'other'
        self.assertFalse(claim.call_args.kwargs['verify_transfer']()['claimable'])

    def test_deliver_requires_explicit_acceptance(self):
        response = Mock()
        response.status = 200
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        response.read.return_value = b'{"ok":true,"accepted":true}'
        with patch.object(self.app.opener, 'open', return_value=response) as opened:
            self.assertTrue(self.app.deliver({'messageId': 'example:1'}))
            request = opened.call_args.args[0]
            self.assertEqual(request.full_url, 'http://127.0.0.1:18867/inbound')
            self.assertEqual(request.get_header('Authorization'), 'Bearer test-token')
            response.read.return_value = b'{"ok":true,"accepted":false}'
            self.assertFalse(self.app.deliver({'messageId': 'example:1'}))


def png_fixture(size=(32, 64), mode='RGB', color=(88, 120, 42)):
    output = io.BytesIO()
    Image.new(mode, size, color).save(output, 'PNG', compress_level=0)
    return output.getvalue()


class WXGFTests(unittest.TestCase):
    vps = b'\x00\x00\x00\x01\x40\x01'
    wxgf = b'wxgf' + vps + b'frame'

    def test_v12_decodes_larger_color_first_and_only_applies_meaningful_alpha(self):
        mask = self.vps + b'mask'
        color = self.vps + b'color' * 20
        rgb = png_fixture()
        for alpha in (255, 0, 128):
            outputs = {mask: png_fixture(mode='L', color=alpha), color: rgb}
            with self.subTest(alpha=alpha), patch.object(
                    subprocess, 'run', side_effect=lambda *a, **kw: Mock(
                        returncode=0, stdout=outputs[kw['input']])) as run:
                data, ext, mime = db_reader.decode_wxgf_image(b'wxgf\x12' + mask + color)
                self.assertEqual([call.kwargs['input'] for call in run.call_args_list], [color, mask])
                self.assertEqual((ext, mime), ('png', 'image/png'))
                if alpha == 128:
                    with Image.open(io.BytesIO(data)) as image:
                        self.assertEqual(image.mode, 'RGBA')
                        self.assertEqual(image.getpixel((0, 0)), (88, 120, 42, 128))
                else:
                    self.assertEqual(data, rgb)

    def test_v12_failed_or_mismatched_mask_preserves_rgb(self):
        rgb = png_fixture()
        for failure in (subprocess.TimeoutExpired('ffmpeg', 1), Mock(returncode=1),
                        Mock(returncode=0, stdout=b'invalid'),
                        Mock(returncode=0, stdout=png_fixture((2, 2), 'L', 128))):
            with self.subTest(failure=failure), patch.object(
                    subprocess, 'run', side_effect=[Mock(returncode=0, stdout=rgb), failure]):
                self.assertEqual(db_reader.decode_wxgf_image(self.wxgf + self.vps + b'a'),
                                 (rgb, 'png', 'image/png'))

    def test_color_wins_even_when_grayscale_stream_is_larger_without_pillow(self):
        for mode, pixel in [('RGB', (1, 2, 3)), ('RGBA', (1, 2, 3, 4))]:
            png = png_fixture(mode=mode, color=pixel)
            outputs = [png_fixture(mode='L', color=255), png]
            with self.subTest(mode=mode), patch.dict('sys.modules', {'PIL': None}), patch.object(
                    subprocess, 'run', side_effect=[Mock(returncode=0, stdout=p) for p in outputs]):
                self.assertEqual(db_reader.decode_wxgf_image(self.wxgf + self.vps + b'b'),
                                 (png, 'png', 'image/png'))

    def test_vps_attempts_are_bounded_and_isolate_each_stream(self):
        stream = self.vps + b'bad'
        with patch.object(subprocess, 'run', return_value=Mock(returncode=1)) as run:
            with self.assertRaisesRegex(ValueError, 'ffmpeg'):
                db_reader.decode_wxgf_image(b'wxgf' + stream * 100)
            self.assertEqual([call.kwargs['input'] for call in run.call_args_list], [stream] * 4)

    def test_vps_precedes_header_lookalikes_and_uses_single_frame_pipe(self):
        png = png_fixture()
        payload = self.vps + b'frame'
        for offset in (42, 607):
            header = b'wxgf\x13Exif\0\0\1ICC_PROFILE\0\0\0\1'.ljust(offset, b'X')
            with self.subTest(offset=offset), patch.object(
                    subprocess, 'run', return_value=Mock(returncode=0, stdout=png)) as run:
                result = db_reader.decode_wxgf_image(bytearray(header + payload),
                                                     ffmpeg_bin='custom-ffmpeg', timeout_sec=7)
                self.assertEqual(result, (png, 'png', 'image/png'))
                run.assert_called_once_with(
                    ['custom-ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'hevc',
                     '-i', 'pipe:0', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'],
                    input=payload, capture_output=True, timeout=7, check=False)

    def test_annex_b_fallback_markers(self):
        for prefix, marker in ((b'\0\0\1abc', b'\0\0\0\1'), (b'abc', b'\0\0\1')):
            with self.subTest(marker=marker), patch.object(
                    subprocess, 'run', return_value=Mock(returncode=0, stdout=png_fixture())) as run:
                db_reader.decode_wxgf_image(b'wxgf' + prefix + marker + b'frame')
                self.assertEqual(run.call_args.kwargs['input'], marker + b'frame')
                self.assertEqual(run.call_args.kwargs['timeout'], 15.0)

    def test_invalid_input_never_runs_ffmpeg(self):
        with patch.object(subprocess, 'run') as run:
            for bad in (None, 'wxgf', b'jpg' + self.vps, memoryview(self.wxgf)):
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    db_reader.decode_wxgf_image(bad)
            with self.assertRaisesRegex(ValueError, 'WXGF payload has no HEVC start code'):
                db_reader.decode_wxgf_image(b'wxgfmissing')
            with patch.object(db_reader, 'MEDIA_LIMIT', 8), self.assertRaises(ValueError):
                db_reader.decode_wxgf_image(self.wxgf)
            run.assert_not_called()

    def test_decoder_failures_are_value_errors(self):
        for failure in (FileNotFoundError(), subprocess.TimeoutExpired('ffmpeg', 15),
                        Mock(returncode=1, stdout=png_fixture())):
            with self.subTest(failure=failure), patch.object(subprocess, 'run', side_effect=[failure]):
                with self.assertRaisesRegex(ValueError, 'ffmpeg'):
                    db_reader.decode_wxgf_image(self.wxgf)

    def test_reject_invalid_png_and_unsafe_dimensions(self):
        png = png_fixture()
        for bad in (None, b'', b'\xff\xd8\xff', png[:32],
                    png[:16] + struct.pack('>II', 0, 1) + png[24:],
                    png[:16] + struct.pack('>II', 8001, 8000) + png[24:]):
            with self.subTest(header=bad and bad[:24]), patch.object(
                    subprocess, 'run', return_value=Mock(returncode=0, stdout=bad)):
                with self.assertRaises(ValueError):
                    db_reader.decode_wxgf_image(self.wxgf)

    def test_large_png_reencoded_as_full_resolution_jpeg(self):
        png = png_fixture((512, 2048))
        self.assertGreater(len(png), 3_000_000)
        with patch.object(subprocess, 'run', return_value=Mock(returncode=0, stdout=png)):
            data, ext, mime = db_reader.decode_wxgf_image(self.wxgf)
        self.assertEqual((ext, mime), ('jpg', 'image/jpeg'))
        self.assertLessEqual(len(data), 8_500_000)
        with Image.open(io.BytesIO(data)) as image:
            self.assertEqual((image.format, image.mode, image.size), ('JPEG', 'RGB', (512, 2048)))
            image.load()

    def test_lower_quality_before_downsizing(self):
        png = png_fixture((512, 2048))
        attempts = []
        save = Image.Image.save

        def save_oversize(image, output, **kwargs):
            attempts.append((image.size, kwargs['quality'], kwargs['optimize']))
            if len(attempts) <= 2:
                output.write(b'x' * 8_500_001)
            else:
                save(image, output, **kwargs)

        with patch.object(subprocess, 'run', return_value=Mock(returncode=0, stdout=png)), \
                patch.object(Image.Image, 'save', save_oversize):
            data, ext, mime = db_reader.decode_wxgf_image(self.wxgf)
        self.assertEqual(attempts[:2], [((512, 2048), 92, True), ((512, 2048), 85, True)])
        self.assertEqual((ext, mime), ('jpg', 'image/jpeg'))
        self.assertLessEqual(len(data), 8_500_000)
        with Image.open(io.BytesIO(data)) as image:
            self.assertLess(image.height, 2048)
            self.assertAlmostEqual(image.width / image.height, 0.25, places=3)

    def test_pillow_failure_only_returns_uploadable_png(self):
        png = png_fixture()
        with patch.object(subprocess, 'run', return_value=Mock(returncode=0, stdout=png)), \
                patch.object(Image, 'open', side_effect=OSError('decoder unavailable')):
            self.assertEqual(db_reader.decode_wxgf_image(self.wxgf), (png, 'png', 'image/png'))
        for size in ((512, 2048), (1024, 3200)):
            png = png_fixture(size)
            with self.subTest(size=size), patch.object(
                    subprocess, 'run', return_value=Mock(returncode=0, stdout=png)), \
                    patch.object(Image.Image, 'save', side_effect=OSError('encoder error')):
                if len(png) <= 9_500_000:
                    self.assertEqual(db_reader.decode_wxgf_image(self.wxgf), (png, 'png', 'image/png'))
                else:
                    with self.assertRaises(ValueError):
                        db_reader.decode_wxgf_image(self.wxgf)


class InboundMediaTests(unittest.TestCase):
    @staticmethod
    def _pb_nested(outer_field: int, inner_text: str) -> bytes:
        val = inner_text.encode('utf-8')
        inner = bytes([(1 << 3) | 2, len(val)]) + val
        return bytes([(outer_field << 3) | 2, len(inner)]) + inner

    def test_parse_message_media_and_quoted_attachment(self):
        from html import escape

        group_chat = {'chatId': '80000000704@chatroom', 'chatName': '🌟测试', 'isGroup': True}
        group_sender = 'wxid_demo_contact_3'

        def group_quote(kind, content, svr_id='8000000000000000721', broken=False, compressed=False):
            xml = (
                f'{group_sender}:\n<?xml version="1.0"?>\n<msg>\n<appmsg>\n'
                '<title>@助手\u2005你什么时候变成这样</title>\n<refermsg>\n'
                '<createtime>8000000715</createtime>\n'
                '<fromusr>80000000704@chatroom</fromusr>\n'
                f'<svrid>{svr_id}</svrid>\n<content>{escape(content)}</content>\n'
                f'<chatusr>{group_sender}</chatusr>\n<type>{kind}</type>\n'
                '<displayname>CharMing </displayname>\n</refermsg>\n'
                '<type>57</type>\n</appmsg>\n</msg>'
            )
            if broken:
                xml = xml.removesuffix('</msg>')
            group_row = {
                'local_id': 1355, 'local_type': (57 << 32) | 49,
                'real_sender_id': 999, 'create_time': 8000000716,
                'message_content': None if compressed else xml,
                'compress_content': xml if compressed else None,
            }
            return parse_message(group_row, group_chat, {}, {}, 'wxid_self')

        image_xml = ('<msg><img md5="26fc1954f14a29812f1fc61d48089d07" '
                     'cdnbigimgurl="cdn-test" aeskey="secret-test"/></msg>')
        file_xml = ('<msg><appmsg><title>report.pdf</title><type>6</type>'
                    '<appattach><aeskey>secret-test</aeskey></appattach></appmsg></msg>')
        for broken in (False, True):
            with self.subTest(group_quote='image', broken=broken):
                result = group_quote(3, image_xml, broken=broken)
                self.assertEqual(result['senderId'], group_sender)
                self.assertEqual(result['text'], '@助手\u2005你什么时候变成这样')
                self.assertEqual(result['quotedAttachment'], {
                    'type': 'image', 'svrId': '8000000000000000721'})
                self.assertEqual(result['quotedText'], '[图片]')
                self.assertNotIn('aeskey', result['quotedText'])
                self.assertNotIn('<msg>', result['quotedText'])
                self.assertNotIn('secret-test', result['quotedText'])
                self.assertEqual(result['quotedSenderName'].strip(), 'CharMing')
            with self.subTest(group_quote='file', broken=broken):
                result = group_quote(49, file_xml, '9002', broken=broken, compressed=True)
                self.assertEqual(result['quotedAttachment'], {
                    'type': 'file', 'svrId': '9002', 'filename': 'report.pdf'})
                self.assertEqual(result['quotedText'], '[文件: report.pdf]')
                self.assertNotIn('aeskey', result['quotedText'])
        result = group_quote(1, '原文正常保留 & 你好')
        self.assertEqual(result['quotedText'], '原文正常保留 & 你好')
        self.assertIsNone(result['quotedAttachment'])
        for kind, label in ((47, '[表情包]'), (34, '[语音]'), (43, '[视频]'), (62, '[视频]')):
            with self.subTest(group_quote=kind):
                self.assertEqual(group_quote(kind, image_xml)['quotedText'], label)

        img_ev = parse_message(dict(message_row(local_id=5, local_type=3), server_id=777), CHAT, {}, {}, 'self')
        self.assertEqual(img_ev['attachments'], [{'type': 'image', 'svrId': '777', 'localId': 5}])

        file_xml = '<msg><appmsg><title>plan.pdf</title><type>6</type></appmsg></msg>'
        file_ev = parse_message(
            dict(message_row(local_id=6, local_type=(6 << 32) | 49, text=file_xml), server_id=888),
            CHAT, {}, {}, 'self',
        )
        self.assertEqual(file_ev['attachments'], [{'type': 'file', 'filename': 'plan.pdf', 'svrId': '888', 'localId': 6}])

        quote_img_xml = (
            '<msg><appmsg><title>看看这张图</title>'
            '<refermsg><type>3</type><svrid>777</svrid><displayname>Alice</displayname></refermsg>'
            '</appmsg></msg>'
        )
        q_ev = parse_message(
            dict(message_row(local_id=7, local_type=(57 << 32) | 49, text=quote_img_xml), server_id=999),
            CHAT, {}, {}, 'self',
        )
        self.assertEqual(q_ev['quotedAttachment'], {'type': 'image', 'svrId': '777'})

        sticker_xml = (
            'wxid_friend:\n'
            '<msg><emoji md5="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" aeskey="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" '
            'cdnurl="https://wxapp.tc.qq.com/275/20304/stodownload?m=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&amp;filekey=abc"/></msg>'
        )
        st_ev = parse_message(
            dict(message_row(local_id=8, local_type=47, text=sticker_xml), server_id=1001),
            CHAT, {}, {}, 'self',
        )
        self.assertEqual(st_ev['text'], '[表情包]')
        self.assertEqual(len(st_ev['attachments']), 1)
        self.assertEqual(st_ev['attachments'][0]['type'], 'sticker')
        self.assertEqual(st_ev['attachments'][0]['md5'], 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
        self.assertEqual(
            st_ev['attachments'][0]['cdnUrl'],
            'https://wxapp.tc.qq.com/275/20304/stodownload?m=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&filekey=abc',
        )

        quote_sticker_xml = (
            'wxid_friend:\n<?xml version="1.0"?><msg><appmsg><title>/存表情 得意</title>'
            '<refermsg><type>47</type><svrid>1001</svrid>'
            '<content>&lt;msg&gt;&lt;emoji md5="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" '
            'cdnurl="https://wxapp.tc.qq.com/275/20304/stodownload?m=abc"/&gt;&lt;/msg&gt;</content>'
            '</refermsg></appmsg></msg>'
        )
        qs_ev = parse_message(
            dict(message_row(local_id=9, local_type=(57 << 32) | 49, text=quote_sticker_xml), server_id=1002),
            CHAT, {}, {}, 'self',
        )
        self.assertEqual(qs_ev['quotedText'], '[表情包]')
        self.assertEqual(qs_ev['quotedAttachment']['type'], 'sticker')
        self.assertEqual(qs_ev['quotedAttachment']['cdnUrl'], 'https://wxapp.tc.qq.com/275/20304/stodownload?m=abc')


class ImageResolutionTests(unittest.TestCase):
    def test_video_kind_conflict_never_returns_image_or_thumbnail(self):
        result = self.reader.resolve_media(CHAT['chatId'], svr_id='9001', kind='video', wait_sec=1)
        self.assertFalse(result['ok'])
        self.assertEqual(result['code'], 'media_kind_conflict')
        self.assertEqual(result['resourceKind'], 'image')
        self.assertNotIn('localPath', result)
        self.reader._media_resource.assert_called_once()
        self.reader._history_media_resource.assert_called_once_with(CHAT['chatId'], '9001', 0)

    stem = 'cc5f7d0e57df7e4608e8c48c232bafc6'
    thumb = b'\xff\xd8\xffthumb'
    bubble = b'\xff\xd8\xffbubble'
    full = b'\xff\xd8\xfffull'

    def setUp(self):
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(tempfile, 'gettempdir', return_value=str(self.temp)))
        self.account = self.temp / 'wxid_self'
        storage = self.account / 'db_storage'
        storage.mkdir(parents=True)
        self.reader = DBReader(storage, self_id='wxid_self', state_path=self.temp/'state.json')
        self.addCleanup(self.reader.close)
        self.resource = {'message_local_type': 3, 'message_create_time': 1796990000,
                         'packed_info': self.stem.encode()}
        self.reader._media_resource = Mock(return_value=self.resource)
        self.reader._history_media_resource = Mock(return_value=None)
        chat_hash = hashlib.md5(CHAT['chatId'].encode()).hexdigest()
        self.img = self.account / 'msg' / 'attach' / chat_hash / '2026-12' / 'Img'
        self.cache = self.account / 'cache'
        self.bubbles = self.cache / '2026-12' / 'Message' / chat_hash / 'Bubble'
        self.img.mkdir(parents=True)
        self.thumb_path = self.img / (self.stem + '_t.dat')
        self.thumb_path.write_bytes(self.thumb)
        self.full_path = self.img / (self.stem + '.dat')
        self.bubble_path = self.bubbles / (self.stem + '_b.dat')
        self.clock = self.enterContext(patch.object(db_reader, 'time', wraps=db_reader.time))
        self.now = 0.0
        self.clock.monotonic.side_effect = lambda: self.now
        self.clock.sleep.side_effect = self.advance

    def advance(self, seconds):
        self.now += seconds
        self.assertLess(self.now, 16)

    def resolve(self, wait=0):
        result = self.reader.resolve_media(CHAT['chatId'], svr_id='9001', kind='image', wait_sec=wait)
        self.assertTrue(result['ok'], result)
        return result

    def assert_image(self, result, variant, data):
        self.assertEqual(result['variant'], variant)
        self.assertEqual(result['size'], len(data))
        self.assertEqual(Path(result['localPath']).read_bytes(), data)
        ext, mime = db_reader._image_format(data)
        self.assertEqual(result['mimeType'], mime)
        self.assertEqual(result['filename'], Path(result['localPath']).name)
        self.assertTrue(result['filename'].endswith('.' + ext))

    def test_video_and_quoted_labels_hydrate_without_xml_or_pat_confusion(self):
        for kind in (43, 62):
            row = message_row(local_type=kind, text='alice:\n<msg><videomsg aeskey="SECRET"/></msg>')
            event = parse_message(row, CHAT, {}, {}, 'self')
            self.assertEqual(event['senderId'], 'alice')
            self.assertEqual(event['text'], '[视频]')
            self.assertNotIn('SECRET', str(event))
            self.assertEqual(event['attachments'], [{'type': 'video', 'svrId': '1001', 'localId': 1}])
            quote = message_row(local_type=(57 << 32) | 49, text=(
                f'<msg><appmsg><title>look</title><refermsg><type>{kind}</type>'
                '<svrid>1001</svrid><content>14:0</content></refermsg></appmsg></msg>'))
            reply = parse_message(quote, CHAT, {}, {}, 'self')
            self.assertEqual(reply['quotedText'], '[视频]')
            self.assertEqual(reply['quotedAttachment'], {'type': 'video', 'svrId': '1001'})
            self.reader._read_quoted_original = Mock(return_value=('found', (row, {1: 'alice'})))
            self.reader._hydrate_quoted_message(CHAT, reply, {}, {})
            self.assertEqual(reply['quotedText'], '[视频]')
            self.assertEqual(reply['quotedAttachment'], event['attachments'][0])
        for kind in ((62 << 32) | 49, (1 << 32) | 43):
            row = message_row(local_type=kind)
            self.assertFalse(parse_message(row, CHAT, {}, {}, 'self')['attachments'])
            self.assertIsNone(self.reader._quoted_original_attachment(row, {}, '1001'))

    # A downloaded fixture needs nonempty moov and mdat boxes after ftyp.
    mp4 = (b'\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp42'
           b'\x00\x00\x00\x09moov\x01\x00\x00\x00\x09mdat\x01')

    def video_folder(self, kind=43):
        self.resource.update(message_local_type=kind, packed_info=b'\x12"\n ' + self.stem.encode())
        folder = self.account / 'msg' / 'video' / '2026-12'
        folder.mkdir(parents=True)
        return folder

    def video(self, wait=0, kind='video'):
        return self.reader.resolve_media(CHAT['chatId'], svr_id='9001', kind=kind, wait_sec=wait)

    def test_video_priority_grace_upgrade_and_inference(self):
        folder = self.video_folder(62)
        (folder / (self.stem + '_thumb.jpg')).write_bytes(self.thumb)
        normal = folder / (self.stem + '.mp4')
        raw = folder / (self.stem + '_raw.mp4')

        def download(delay):
            self.advance(delay)
            normal.write_bytes(self.mp4)

        self.clock.sleep.side_effect = download
        result = self.video(3, '')
        self.assertEqual(result['localPath'], str(normal))
        self.assertEqual((result['kind'], result['variant'], result['mimeType']), ('video', 'video', 'video/mp4'))
        self.assertLess(self.now, 2)
        raw.write_bytes(self.mp4)
        self.assertEqual(self.video()['filename'], raw.name)

    def test_video_cover_wait_unknown_format_and_size_limits(self):
        folder = self.video_folder()
        cover = folder / (self.stem + '_thumb.jpg')
        cover.write_bytes(self.thumb)
        (folder / (self.stem + '_raw.mp4')).write_bytes(b'<html>not a video</html>')
        file = folder / (self.stem + '.mp4')
        file.touch()
        result = self.video(15)
        self.assertEqual(self.now, 2)
        self.assertEqual(result['kind'], 'image')
        self.assert_image(result, 'video_thumb', self.thumb)
        self.assertEqual(len(list(self.temp.glob('wechat-bridge-in/*/*.jpg'))), 1)
        cover.unlink()
        file.write_bytes(self.mp4)
        (folder / (self.stem + '.jpg')).write_bytes(b'unknown image')
        with patch.object(db_reader, 'MEDIA_LIMIT', 20):
            self.assertFalse(self.video()['ok'])
            (folder / (self.stem + '.jpg')).write_bytes(self.thumb)
            self.assert_image(self.video(), 'video_thumb', self.thumb)

    def test_msg_shard_history_video_resolution(self):
        folder = self.video_folder()
        (folder / (self.stem + '.mp4')).write_bytes(self.mp4)
        self.reader._media_resource.return_value = None
        del self.reader._history_media_resource
        self.reader._message_databases = lambda: ['message/msg_0.db']
        conn = sqlite3.connect(':memory:')
        self.addCleanup(conn.close)
        conn.row_factory = sqlite3.Row
        table = 'Msg_' + hashlib.md5(CHAT['chatId'].encode()).hexdigest()
        conn.execute(f'CREATE TABLE {table}(server_id, local_type, create_time, packed_info_data)')
        conn.execute(f'INSERT INTO {table} VALUES(9001, 43, 1796990000, ?)', (self.stem.encode(),))
        self.reader.cache.read = lambda path, operation: operation(conn)
        self.assertEqual(self.video()['kind'], 'video')

    def test_history_video_other_month_beats_cover(self):
        folder = self.video_folder()
        (folder / (self.stem + '_thumb.jpg')).write_bytes(self.thumb)
        old = folder.parent / '2026-11'
        old.mkdir()
        alt = 'd' * 32
        (old / (alt + '.mp4')).write_bytes(self.mp4)
        history = dict(self.resource, packed_info=b'\x08\x06\x10\x02""B ' + alt.encode() + b'X\x00')
        self.reader._history_media_resource.return_value = history
        self.assertEqual(self.video()['filename'], alt + '.mp4')
        self.reader._media_resource.return_value = None
        self.assertEqual(self.video()['filename'], alt + '.mp4')

    def test_file_download_placeholder_waits_for_bytes(self):
        folder = self.account / 'msg' / 'file' / '2026-12'
        folder.mkdir(parents=True)
        movie = folder / 'clip.mp4'
        movie.touch()
        self.resource.update(message_local_type=(6 << 32) | 49, filenames=[movie.name])
        def download(seconds):
            self.advance(seconds)
            movie.write_bytes(self.mp4)
        self.clock.sleep.side_effect = download
        result = self.reader.resolve_media(CHAT['chatId'], kind='file', svr_id='9001', wait_sec=1)
        self.assertEqual(result['size'], len(self.mp4))

    def test_video_and_filename_only_file_lookup_reject_directory_links(self):
        outside = self.temp / 'outside'
        outside.mkdir()
        (outside / (self.stem + '.mp4')).write_bytes(self.mp4)
        (outside / (self.stem + '_thumb.jpg')).write_bytes(self.thumb)
        (outside / 'movie.mp4').write_bytes(self.mp4)
        self.resource['message_local_type'] = 43
        for kind in ('video', 'file'):
            root = self.account / 'msg' / kind
            root.mkdir()
            self.link_directory(root / '2026-12', outside)
        self.assertFalse(self.video()['ok'])
        self.assertFalse(self.reader.resolve_media(CHAT['chatId'], kind='file',
                                                   filename='movie.mp4', wait_sec=0)['ok'])

    def test_video_confinement_wrong_kind_invalid_stems_and_redirect(self):
        folder = self.video_folder()
        outside = self.account / (self.stem + '.mp4')
        outside.write_bytes(self.mp4)
        (folder.parent / 'bad').mkdir()
        (folder.parent / 'bad' / outside.name).write_bytes(self.mp4)
        self.assertFalse(self.video()['ok'])
        target = folder / outside.name
        target.write_bytes(self.mp4)
        real = Path.resolve
        with patch.object(Path, 'resolve', lambda p, **kw: outside if p == target else real(p, **kw)):
            self.assertFalse(self.video()['ok'])
        self.resource['packed_info'] = b'0' + self.stem.encode()
        self.assertFalse(self.video()['ok'])
        self.resource.update(message_local_type=(62 << 32) | 49, packed_info=self.stem.encode())
        self.assertFalse(self.video()['ok'])
        with self.assertRaises(ValueError):
            self.reader.resolve_media('room', kind='video', filename='fake.mp4', wait_sec=0)

    def test_decoder_failures_fall_through_cache_then_thumbnail(self):
        self.bubbles.mkdir(parents=True)
        for source, failure in ((b'wxgfbroken', None), (WXGFTests.wxgf, FileNotFoundError()),
                                (WXGFTests.wxgf, Mock(returncode=1)),
                                (WXGFTests.wxgf, subprocess.TimeoutExpired('ffmpeg', 15))):
            with self.subTest(failure=failure), patch.object(
                    subprocess, 'run', side_effect=[failure, failure]):
                self.full_path.write_bytes(source)
                self.bubble_path.write_bytes(self.bubble)
                self.assert_image(self.resolve(), 'bubble', self.bubble)
                self.bubble_path.unlink()
                self.assert_image(self.resolve(), 'thumb', self.thumb)
        self.clock.sleep.assert_not_called()

    def test_hd_original_supersedes_same_stem_blank_png_without_reusing_cached_output(self):
        blank = png_fixture(mode='L', color=255)
        self.full_path.write_bytes(blank)
        stale = self.resolve()
        self.assert_image(stale, 'full', blank)
        self.full_path.write_bytes(WXGFTests.wxgf)
        high = self.img / (self.stem + '_h.dat')
        high.write_bytes(png_fixture())
        with patch.object(subprocess, 'run') as run:
            fresh = self.resolve()
            self.assert_image(fresh, 'full', high.read_bytes())
            self.assertNotEqual(stale['localPath'], fresh['localPath'])
            run.assert_not_called()

    def test_month_and_variant_priority(self):
        older = self.img.parents[1] / '2026-11' / 'Img'
        older.mkdir(parents=True)
        old_full = older / self.full_path.name
        old_full.write_bytes(self.full)
        high = self.img / (self.stem + '_h.dat')
        high.write_bytes(png_fixture())
        self.bubbles.mkdir(parents=True)
        self.bubble_path.write_bytes(self.bubble)
        self.assert_image(self.resolve(), 'full', high.read_bytes())
        high.unlink()
        self.assert_image(self.resolve(), 'full', self.full)
        old_full.unlink()
        self.assert_image(self.resolve(), 'bubble', self.bubble)
        self.bubble_path.unlink()
        old_bubbles = self.cache / '2026-11' / self.bubbles.relative_to(self.cache / '2026-12')
        old_bubbles.mkdir(parents=True)
        (old_bubbles / self.bubble_path.name).write_bytes(self.bubble)
        self.assert_image(self.resolve(), 'bubble', self.bubble)

    def test_history_full_beats_primary_bubble_and_thumb(self):
        self.bubbles.mkdir(parents=True)
        self.bubble_path.write_bytes(self.bubble)
        alternate = 'd' * 32
        self.reader._history_media_resource.return_value = dict(self.resource, packed_info=alternate.encode())
        (self.img / (alternate + '.dat')).write_bytes(self.full)
        self.assert_image(self.resolve(), 'full', self.full)

    def test_full_replaces_same_name_thumbnail_during_wait(self):
        saved = []

        def download(seconds):
            self.advance(seconds)
            saved.extend(self.temp.glob('wechat-bridge-in/*/*.jpg'))
            self.assertEqual(len(saved), 1)
            self.assertEqual(saved[0].read_bytes(), self.thumb)
            self.full_path.write_bytes(self.full)

        self.clock.sleep.side_effect = download
        result = self.resolve(2.5)
        self.assert_image(result, 'full', self.full)
        self.assertEqual(result['filename'], saved[0].name)
        self.assertNotEqual(Path(result['localPath']), saved[0])
        self.clock.sleep.assert_called_once_with(0.3)

    def test_partial_wxgf_is_retried_only_after_content_changes(self):
        self.full_path.write_bytes(WXGFTests.wxgf)
        png = png_fixture()

        def finish_download(seconds):
            self.advance(seconds)
            if self.now >= 0.6:
                self.full_path.write_bytes(WXGFTests.wxgf + b'complete')

        self.clock.sleep.side_effect = finish_download
        with patch.object(subprocess, 'run', side_effect=[
                Mock(returncode=1), Mock(returncode=0, stdout=png)]) as run:
            self.assert_image(self.resolve(2), 'full', png)
            self.assertEqual(run.call_count, 2)
            self.assertTrue(run.call_args.kwargs['input'].endswith(b'complete'))
        self.assertAlmostEqual(self.now, 0.6)

    def test_grace_keeps_best_bubble_even_if_removed_and_caps_at_two_seconds(self):
        self.bubbles.mkdir(parents=True)

        def download(seconds):
            self.advance(seconds)
            if self.now == 0.3:
                self.bubble_path.write_bytes(self.bubble)
            else:
                self.bubble_path.unlink(missing_ok=True)

        self.clock.sleep.side_effect = download
        self.assert_image(self.resolve(15), 'bubble', self.bubble)
        self.assertAlmostEqual(self.now, 2.0)
        self.assertEqual(len(list(self.temp.glob('wechat-bridge-in/*/*.jpg'))), 2)

    def test_thumb_wait_respects_zero_and_short_budget(self):
        self.assert_image(self.resolve(), 'thumb', self.thumb)
        self.clock.sleep.assert_not_called()
        self.assert_image(self.resolve(0.45), 'thumb', self.thumb)
        self.assertAlmostEqual(self.now, 0.45)

    @staticmethod
    def link_directory(link, target):
        if os.name == 'nt':
            # Directory junctions need no Windows symlink privilege.
            import _winapi
            _winapi.CreateJunction(str(target), str(link))
        else:
            link.symlink_to(target, target_is_directory=True)

    def test_cache_root_escape_cannot_supply_preview(self):
        outside = self.temp / 'outside'
        escaped = outside / self.bubble_path.relative_to(self.cache)
        escaped.parent.mkdir(parents=True)
        escaped.write_bytes(self.bubble)
        self.link_directory(self.cache, outside)
        self.assert_image(self.resolve(), 'thumb', self.thumb)

    def test_redirected_bubble_and_attachment_folders_are_rejected(self):
        outside = self.temp / 'outside'
        outside.mkdir()
        (outside / self.bubble_path.name).write_bytes(self.bubble)
        (outside / self.full_path.name).write_bytes(self.full)
        self.bubbles.parent.mkdir(parents=True)
        self.link_directory(self.bubbles, outside)
        other_month = self.img.parents[1] / '2026-11'
        other_month.mkdir()
        self.link_directory(other_month / 'Img', outside)
        self.assert_image(self.resolve(), 'thumb', self.thumb)

    def test_safe_atomic_save_and_cleanup_on_failure(self):
        for stem, ext in (('../escape', 'jpg'), (self.stem, '../png')):
            with self.assertRaises(ValueError):
                db_reader._save_inbound_image(stem, self.full, ext)
        with patch.object(Path, 'replace', side_effect=OSError('publish failed')), \
                self.assertRaisesRegex(OSError, 'publish failed'):
            db_reader._save_inbound_image(self.stem, self.full, 'jpg')
        self.assertEqual(list((self.temp / 'wechat-bridge-in').iterdir()), [])


if __name__ == '__main__':
    unittest.main()
