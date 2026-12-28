"""Run from the copy with python -I -B -S tests/test_video.py. No real DBReader init."""
import hashlib
import importlib.util
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('db_reader', HERE.parent / 'driver/db_reader.py')
db = importlib.util.module_from_spec(spec)
probe_spec = importlib.util.spec_from_file_location('probe_video', HERE / 'probe_video.py')
probe = importlib.util.module_from_spec(probe_spec)
probe_spec.loader.exec_module(probe)
spec.loader.exec_module(db)

CHAT = 'synthetic-chat'
HASH = hashlib.md5(CHAT.encode()).hexdigest()
TS = 1750000000
MONTH = time.strftime('%Y-%m', time.localtime(TS))
A, B = 'a' * 32, 'b' * 32


def packed(value, field=2):
    raw = value.encode()
    return bytes([field * 8 + 2, len(raw) + 2, 10, len(raw)]) + raw


def box(tag, data):
    return struct.pack('>I4s', 8 + len(data), tag) + data


FTYP = box(b'ftyp', b'isom0000')
MOOV = box(b'moov', b'metadata')
MP4 = FTYP + MOOV + box(b'mdat', b'media')


class VideoTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(temp.cleanup)
        self.account = Path(temp.name).resolve()
        self.video = self.account / 'msg/video' / MONTH
        self.attach = self.account / 'msg/attach' / HASH / MONTH / 'Video'
        self.cache = self.account / 'cache' / MONTH / 'Message' / HASH / 'Video'
        self.conn = sqlite3.connect(':memory:')
        self.addCleanup(self.conn.close)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(f'''
            CREATE TABLE ChatName2Id(user_name);
            CREATE TABLE MessageResourceInfo(chat_id, message_id, message_local_type,
                message_create_time, message_svr_id, message_local_id, packed_info);
            CREATE TABLE MessageResourceDetail(message_id, resource_id, packed_info);
            CREATE TABLE Msg_{HASH}(local_type, create_time, server_id, local_id, packed_info_data);
        ''')
        self.conn.executemany('INSERT INTO ChatName2Id VALUES (?)', [(CHAT,), ('other',)])
        self.conn.execute('INSERT INTO MessageResourceInfo VALUES (1,7,43,?,111,22,?)', (TS, packed(A)))
        self.reader = object.__new__(db.DBReader)
        self.reader.db_dir = self.account / 'db_storage'
        self.reader.self_id = 'synthetic'
        self.reader.cache = Mock(read=lambda name, operation: operation(self.conn))
        self.reader._message_databases = lambda: ['message/message_0.db']
        for name, value in [('_read_inbound_image', (b'jpg', 'jpg', 'image/jpeg')),
                            ('_save_inbound_image', self.account / 'preview.jpg')]:
            stub = patch.object(db, name, return_value=value)
            stub.start()
            self.addCleanup(stub.stop)

    def resolve(self, **overrides):
        return self.reader.resolve_media(**dict(dict(chat_id=CHAT, svr_id='111', kind='video',
                                                     wait_sec=0), **overrides))

    def put(self, folder, name=A + '.mp4', data=MP4):
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / name
        path.write_bytes(data)
        return path

    def test_three_states(self):
        self.assertEqual(self.resolve()['code'], 'media_not_downloaded')
        self.put(self.video, A + '_thumb.jpg', b'jpg')
        self.assertEqual(self.resolve()['variant'], 'video_thumb')
        path = self.put(self.video)
        self.assertEqual(self.resolve()['localPath'], str(path))
        raw = self.put(self.video, A + '_raw.mp4')
        self.assertEqual(self.resolve(svr_id='', local_id=22)['localPath'], str(raw))

    def test_chat_scoped_candidates(self):
        self.conn.execute('UPDATE MessageResourceInfo SET message_local_type=62')
        self.put(self.video, A + '.jpg', b'jpg')
        self.put(self.cache.parent.parent / ('c' * 32) / 'Video')
        self.put(self.attach.parent.parent / '2020-01/Video')
        self.put(self.account / 'msg/file' / MONTH)
        self.put(self.video, B + '.mp4')
        self.assertEqual(self.resolve(filename=B + '.mp4')['variant'], 'video_thumb')
        path = self.put(self.cache)
        self.assertEqual(self.resolve()['localPath'], str(path))
        path.write_bytes(FTYP)
        path = self.put(self.attach, A + '_raw.mp4')
        self.assertEqual(self.resolve()['localPath'], str(path))

    def test_history_upgrade(self):
        self.put(self.video, A + '.jpg', b'jpg')
        self.conn.execute(f'INSERT INTO Msg_{HASH} VALUES (43,?,111,22,?)', (TS, packed(B)))
        path = self.put(self.attach, B + '.mp4')
        self.assertEqual(self.resolve()['localPath'], str(path))

    def test_detail_is_exact_unique_and_optional(self):
        path = self.put(self.video, B + '_raw.mp4')
        def detail(name):
            self.conn.execute('INSERT INTO MessageResourceDetail VALUES (7,1,?)', (packed(name, 1),))
        detail('../' + path.name)
        detail(B + '.jpg')
        self.assertEqual(self.resolve()['code'], 'media_not_downloaded')
        detail(path.name)
        self.assertEqual(self.resolve()['localPath'], str(path))
        self.conn.execute('UPDATE MessageResourceInfo SET packed_info=NULL')
        self.assertEqual(self.resolve()['localPath'], str(path))
        self.conn.execute('INSERT INTO MessageResourceInfo VALUES (2,7,43,?,222,22,NULL)', (TS,))
        self.assertEqual(self.resolve()['code'], 'media_metadata_unavailable')
        self.conn.execute('DELETE FROM MessageResourceInfo WHERE chat_id=2')
        detail(A + '.mp4')
        self.assertEqual(self.resolve()['code'], 'media_metadata_unavailable')
        self.conn.execute('DROP TABLE MessageResourceDetail')
        self.conn.execute('UPDATE MessageResourceInfo SET packed_info=?', (packed(A),))
        self.put(self.video)
        self.assertEqual(self.resolve()['variant'], 'video')

    def test_detail_only_scoped(self):
        self.conn.execute('UPDATE MessageResourceInfo SET packed_info=NULL')
        self.conn.execute('INSERT INTO MessageResourceDetail VALUES (7,1,?)', (packed(B + '.mp4', 1),))
        self.put(self.cache, B + '_raw.mp4')
        self.assertEqual(self.resolve()['code'], 'media_not_downloaded')
        path = self.put(self.cache, B + '.mp4')
        self.assertEqual(self.resolve()['localPath'], str(path))

    def test_probe_only_fixed_labels(self):
        cover = self.put(self.video, A + '_thumb.jpg', b'jpg')
        paths = probe.targets(str(cover), HASH)
        a = probe.snapshot(paths)
        self.assertEqual(probe.report(a, None), 'cover=present video=absent attach=absent cache=absent')
        self.put(self.attach)
        b = probe.snapshot(paths)
        self.assertEqual(probe.report(b, a), 'cover=unchanged video=absent attach=changed cache=absent')
        self.assertEqual(set(probe.targets(str(cover), '')), {'cover', 'video'})
        for path, chat in [(self.attach / (A + '.jpg'), HASH), (cover, '../x'), (self.video / 'x.jpg', '')]:
            with self.assertRaises(ValueError):
                probe.targets(str(path), chat)

    def test_identity(self):
        self.put(self.video)
        for args in ({'chat_id': 'other'}, {'svr_id': '112'}, {'svr_id': '', 'local_id': 21}):
            self.assertEqual(self.resolve(**args)['code'], 'not_in_local_history')
        self.assertFalse(self.resolve(kind='image')['ok'])
        self.conn.execute('INSERT INTO MessageResourceInfo SELECT * FROM MessageResourceInfo')
        self.assertFalse(self.resolve()['ok'])

    def test_unfinished_and_limit(self):
        for data in (FTYP, FTYP + MOOV, MP4[:-1], MP4 + b'junk', b'X' * 40,
                     FTYP + box(b'mdat', MOOV), FTYP + MOOV + struct.pack('>I4sQ', 1, b'mdat', 100)):
            self.put(self.video, data=data)
            self.assertEqual(self.resolve()['code'], 'media_not_downloaded')
        self.put(self.video)
        with patch.object(db, 'MEDIA_LIMIT', len(MP4) - 1):
            self.assertFalse(self.resolve()['ok'])

    def test_late_write_upgrades_cover(self):
        self.put(self.video, A + '.jpg', b'jpg')
        path = self.put(self.video, data=MP4[:-2])
        with patch.object(db.time, 'sleep', side_effect=lambda _: path.write_bytes(MP4)) as sleep:
            self.assertEqual(self.resolve(wait_sec=1)['variant'], 'video')
            sleep.assert_called_once()

    def test_redirect_rejected(self):
        target = self.put(self.account / 'unrelated')
        self.cache.mkdir(parents=True)
        link = self.cache / target.name
        # Simulate a redirected candidate even on Windows without symlink privileges.
        resolve = Path.resolve
        with patch.object(Path, 'resolve', lambda p, *a, **kw:
                          target if p == link else resolve(p, *a, **kw)):
            self.assertFalse(self.resolve()['ok'])

    @unittest.skipUnless(shutil.which('ffmpeg'), 'missing ffmpeg')
    def test_real_synthetic_video_only(self):
        def ffmpeg(*args):
            return subprocess.check_output(['ffmpeg', '-nostdin', '-v', 'error', *args, 'pipe:1'])
        mp4 = ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=10',
                     '-an', '-t', '0.5', '-c:v', 'mpeg4',
                     '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4')
        self.put(self.cache, data=mp4)
        path = self.resolve()['localPath']
        self.assertEqual(len(ffmpeg('-i', path, '-map', '0:v', '-frames:v', '1',
                                    '-pix_fmt', 'rgb24', '-f', 'rawvideo')), 64 * 64 * 3)


if __name__ == '__main__':
    unittest.main(verbosity=2)
