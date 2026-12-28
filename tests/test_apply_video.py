"""Only synthetic, local fixtures. The working bridge is never written."""
import ast
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'tools'))
import apply_video as installer


def fixture(quiet=True):
    # Keep backend-specific code outside the video anchors.
    hooks = [old for old, new in installer.edits(quiet)]
    return '\n'.join([
        hooks[0], 'const backend = "synthetic";',
        'function sessionKey(evt) {}', 'function isGroupUserBlocked() {}',
        'function isRevoked() {}', 'const messageArchive = {};',
        hooks[2], '}', hooks[3], '}', hooks[1],
        *([hooks[9], '  };'] if quiet else []),
        'function accept(evt) {', '    const inbound = evt;',
        '    const localType = Number(inbound.localType);',
        '    if (isRevokeEvent(evt)) { redactIncoming(key, evt); return; }',
        *(['    if (!quiet.allowed || quiet.wasQuiet(mediaTimestampMs(evt))) return;'] if quiet else []),
        '    if (evt.isGroup && isGroupUserBlocked(evt.chatId, evt.pat?.fromUsername || evt.senderId, evt.selfId)) return;',
        '    if ((evt.isSelf && !evt.isFileHelper) || !isChatAllowed(config, evt)) return;',
        '    if (isRevoked(key, evt)) return;',
        hooks[4], '    const scheduled = scheduleIncoming(evt, key);', '}',
        'function receive(req, evt) {',
        '    if (!secretEquals(req.headers.authorization, expected)) return;',
        '    if (!validEvent(evt)) return;', '    track(accept(evt));', '}',
        hooks[5], 'async function explicit() {', hooks[6], '                  true) {', hooks[7],
        '  }', '}', 'function shutdown() {', hooks[8], '}', ''
    ])


class Installer(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / 'bridge/src/index.mjs'
        self.path.parent.mkdir(parents=True)
        self.module = self.path.with_name('video-preload.mjs')
        self.module.write_text('export function createVideoPreload() {}', encoding='utf-8')

    def test_310_syntax_and_current_entry_point(self):
        ast.parse(Path(installer.__file__).read_text(encoding='utf-8'), feature_version=(3, 10))
        current = (HERE.parent / 'bridge/src/index.mjs').read_text(encoding='utf-8')
        base = installer.transform(current, rollback=True)
        self.assertEqual(installer.transform(base), current)
        self.assertIn('await wechatClient.loadVideo(', base)
        self.assertEqual(installer.transform(current), current)
        legacy = current.replace(' log, env: config.videoEnv,', ' log,')
        self.assertNotEqual(legacy, current)
        self.assertEqual(installer.transform(legacy), current)
        self.assertEqual(installer.transform(legacy, rollback=True), base)

    def test_forks_and_exact_rollback(self):
        for quiet in (True, False):
            for newline in ('\n', '\r\n'):
                raw = fixture(quiet).replace('\n', newline).encode()
                self.path.write_bytes(raw)
                self.assertIn('pending', installer.apply(self.root, check=True))
                self.assertEqual(self.path.read_bytes(), raw)
                self.assertEqual(installer.apply(self.root), 'applied')
                after = self.path.read_bytes()
                self.assertIn(b'const backend = "synthetic";', after)
                self.assertEqual(b'quiet.allowed' in after, quiet)
                self.assertNotIn(b'wechatClient.loadVideo(', after)
                identity = self.path.stat()
                self.assertEqual(installer.apply(self.root), 'unchanged')
                self.assertTrue(os.path.samestat(identity, self.path.stat()))
                self.assertEqual(installer.apply(self.root, rollback=True), 'rolled back')
                self.assertEqual(self.path.read_bytes(), raw)

    def test_unsafe_or_partial_install_never_writes(self):
        text = fixture()
        for bad in [text.replace('stopping = true;', 'other = true;'),
                    text + '      stopping = true;\n', text + 'wechatClient.loadVideo({});\n',
                    text.replace('isChatAllowed(config, evt)', 'true'),
                    text.replace('secretEquals(req.headers.authorization,', 'secretEquals(other,'),
                    text.replace('isGroupUserBlocked(evt.chatId,', 'check(evt.chatId,'),
                    text.replace('if (isRevoked(key, evt)) return;', ''),
                    text.replace('if (!validEvent(evt)) return;', '') + 'if (!validEvent(evt)) return;\n',
                    text.replace('quiet.wasQuiet(mediaTimestampMs(evt))', 'false'),
                    text.replace('quiet.onQuiet', 'quiet.changed'),
                    installer.transform(text).replace('videoPreload.close();', ''),
                    text.replace('\n','\r\n',1)]:
            self.path.write_bytes(bad.encode())
            with self.assertRaises(ValueError):
                installer.apply(self.root)
            self.assertEqual(self.path.read_bytes(), bad.encode())

    def test_replace_failure_keeps_entry_and_removes_temp(self):
        raw = fixture().encode()
        self.path.write_bytes(raw)
        with patch.object(installer.os, 'replace', side_effect=OSError):
            with self.assertRaises(OSError):
                installer.apply(self.root)
        self.assertEqual(self.path.read_bytes(), raw)
        self.assertEqual(list(self.path.parent.glob('.video-*')), [])


if __name__ == '__main__':
    unittest.main()
