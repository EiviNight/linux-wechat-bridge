"""Linux entry points, synthetic SQLite export, and loopback only. No display."""
import hashlib
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing

ROOT = Path(__file__).resolve().parents[1]


def sql(path, query, args=()):
    path.parent.mkdir(exist_ok=True, parents=True)
    with closing(sqlite3.connect(path)) as con, con:
        con.execute(query, args)


@unittest.skipUnless(sys.platform == 'linux', 'Linux driver launcher')
class Pair(unittest.TestCase):
    def test_unmentioned_group_video_reaches_local_cache(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory(dir=ROOT, prefix='.test-pair-')))
        db = base / 'export'
        room = 'fixture@chatroom'
        table = 'Msg_' + hashlib.md5(room.encode()).hexdigest()
        sql(db/'contact/contact.db', 'CREATE TABLE contact(username, nick_name, remark)')
        sessions = db/'session/session.db'
        sql(sessions, 'CREATE TABLE SessionTable(username, summary, last_timestamp, unread_count)')
        sql(sessions, "INSERT INTO SessionTable VALUES (?, '', 0, 0)", (room,))
        messages = db/'message/message_0.db'
        sql(messages, 'CREATE TABLE Name2Id(user_name)')
        sql(messages, "INSERT INTO Name2Id VALUES ('peer')")
        sql(messages, f'CREATE TABLE {table}(local_id, server_id, local_type, sort_seq, real_sender_id, '
            'create_time, status, message_content, compress_content, WCDB_CT_message_content)')
        media = db/'message/message_resource.db'
        sql(media, 'CREATE TABLE ChatName2Id(user_name)')
        sql(media, 'INSERT INTO ChatName2Id VALUES (?)', (room,))
        sql(media, 'CREATE TABLE MessageResourceInfo(chat_id, message_id, message_local_type, '
            'message_create_time, message_svr_id, message_local_id, packed_info)')
        with socket.socket() as a, socket.socket() as b:
            a.bind(('127.0.0.1', 0))
            b.bind(('127.0.0.1', 0))
            bridge, driver = a.getsockname()[1], b.getsockname()[1]
        env = dict(HOME=str(base), TMPDIR=str(base), PATH=os.environ['PATH'], LANG='C.UTF-8',
                   WECHAT_ENV_PATH=str(base/'absent.env'), WECHAT_BRIDGE_TOKEN=secrets.token_hex(32),
                   WECHAT_BRIDGE_PORT=str(bridge), WECHAT_DRIVER_PORT=str(driver),
                   WECHAT_DRIVER_URL=f'http://127.0.0.1:{driver}', WECHAT_SELF_WXID='fixture',
                   WECHAT_ALLOWED_GROUPS=room, WECHAT_DB_DIR=str(db), BACKEND='mock',
                   WECHAT_DRIVER_STATE=str(base/'cursor.json'), SESSION_STORE_PATH=str(base/'state.json'),
                   STICKER_CACHE_PATH=str(base/'stickers.json'))

        def stop(proc):
            if proc.poll() is None:
                proc.terminate()
            self.assertEqual(proc.wait(timeout=12), 0)

        def wait(proc, log, marker):
            end = time.monotonic() + 12
            while time.monotonic() < end and proc.poll() is None:
                if marker in log.read_bytes():
                    return
                time.sleep(.1)
            self.fail('missing startup/cache marker: ' + marker.decode())

        def launch(entry, marker):
            log = base / (entry + '.log')
            with log.open('wb') as stream:
                proc = subprocess.Popen(['node', entry], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                        stdout=stream, stderr=subprocess.STDOUT)
            self.addCleanup(stop, proc)
            wait(proc, log, marker)
            return proc, log

        proc, log = launch('start.mjs', f'listening on 127.0.0.1:{bridge}'.encode())
        launch('start-driver.mjs', b'dryRun=True')
        now = int(time.time())
        stem = 'a' * 32
        folder = base / 'msg/video' / time.strftime('%Y-%m', time.localtime(now))
        folder.mkdir(parents=True)
        # Structural container only. Decoder tests generate real silent video separately.
        (folder/(stem+'.mp4')).write_bytes(b'\0\0\0\x10ftypisom0000\0\0\0\x09moovx\0\0\0\x09mdatx')
        sql(media, 'INSERT INTO MessageResourceInfo VALUES(1,1,43,?,101,1,?)',
            (now, b'\x12\x22\x0a\x20' + stem.encode()))
        sql(messages, f"INSERT INTO {table} VALUES (1,101,43,0,1,?,0,'',NULL,0)", (now,))
        wait(proc, log, b'video preload status=original')
        self.assertEqual(log.read_bytes().count(b'video preload status=queued'), 1)
        self.assertNotIn(b'video preload status=load_', log.read_bytes())


if __name__ == '__main__':
    unittest.main()
