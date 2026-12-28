"""Standalone synthetic foreground, no driver server, DB, X session or real OCR."""
import io
import os
import subprocess
import sys
import threading
import time
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from driver import group_navigation as nav, gui_sender as gui, video_ui as ui


def results(*names):
    head = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n'
    return (head + ''.join(
        f'5\t1\t1\t1\t{i+1}\t1\t{210 if i else 30}\t{45+i*150}\t120\t30\t96\t{s}\n'
        for i, s in enumerate(names))).encode()


class Foreground(unittest.TestCase):
    def setUp(self):
        self.room = dict(chatId='sim-group', chatName='🐋蓝图', isGroup=True)
        self.peer = dict(chatId='sim-peer', chatName='Demo42', isGroup=False)
        self.roster = [self.room, self.peer]
        self.now = 10.
        self.sender = gui.GuiSender(lambda cid: next(c for c in self.roster if c['chatId'] == cid),
                                    list_chats=lambda: self.roster, clock=lambda: self.now,
                                    sleep=self.sleep)
        self.sender._pids = lambda: {42}
        self.sender._run = self.command
        self.sender._ocr_image = self.ocr
        self.sender._prepare_window = Mock(side_effect=AssertionError)
        self.sender._clipboard_text = Mock()
        self.sender._key = Mock()
        self.frame = Image.new('RGB', (1280, 800), 'white')
        self.row(144)
        self.name = '◆蓝图'
        self.header = 'Demo42'
        self.group_header = '●蓝图 (12)'
        self.pos = (100, 100)
        self.focus = 1
        self.pid = 42
        self.extra = self.search = self.recalled = self.cached = False
        self.geometry = '180 60 920 670'
        self.query = ''
        self.tsv = results('群聊', self.name)
        self.events = []
        self.sizes = []
        self.sequence = 0
        self.hook = lambda: None
        self.after = lambda: None
        self.motion = False
        self.placeholder = '搜索'
        self.play = True
        data = io.BytesIO()
        Image.new('RGB', (64, 64), 'blue').save(data, 'JPEG')
        self.thumb = dict(variant='video_thumb', data=data.getvalue(), stem='a'*32)
        self.original = dict(ok=True, kind='video', variant='video', mimeType='video/mp4',
                             filename='a'*32+'.mp4', size=128)
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(ui.ImageGrab, 'grab', self.grab))
        stack.enter_context(patch.object(ui, 'locate_video', lambda *_: (100, 100) if self.play else None))
        stack.enter_context(patch.dict(os.environ, WECHAT_VIDEO_NAVIGATE='1',
                                       WECHAT_VIDEO_HISTORY='0', WECHAT_CLEAR_INPUT='0'))

    def sleep(self, delay):
        self.now += delay

    def row(self, top):
        self.frame.paste('#305080', (257, top+15, 293, top+51))
        for x in (305, 324, 343):
            self.frame.paste('#323232', (x, top+16, x+15, top+32))

    def grab(self, **kw):
        self.sequence += 1
        im = self.frame.copy()
        if self.motion:
            im.paste('red' if self.sequence % 2 else 'blue', (590, 190, 1030, 550))
        if self.search and not self.query and self.sequence % 2:
            im.paste('black', (290, 110, 291, 127))
        return im

    def ocr(self, im, **kw):
        if im.width == 840:
            return self.header
        if im.width == 268:
            return self.query or self.placeholder
        self.assertEqual((kw['lang'], kw['psm'], im.mode), ('chi_sim', '7', 'RGB'))
        self.assertIn(im.size, [(276, 54), (414, 81)])
        self.sizes.append(im.size)
        return self.name

    def command(self, args, **kw):
        cmd = args[1]
        value = ''
        if args[0] == 'tesseract':
            value = self.tsv
        elif cmd == '-lpG':
            value = '0x1 0 42 '+self.geometry+' host 微信'
            if self.extra:
                value += '\n0x9 0 66 180 60 920 670 host popup'
        elif cmd == '-lx':
            value = '0x1 0 wechat.WeChat host'
        elif cmd in ('getactivewindow', 'getwindowfocus'):
            value = str(self.focus)
        elif cmd == 'getwindowpid':
            value = str(self.pid)
        elif cmd == 'getwindowname':
            value = '微信'
        elif cmd == 'getwindowgeometry':
            value = '\n'.join(k+'='+v for k, v in zip(
                ('X', 'Y', 'WIDTH', 'HEIGHT'), self.geometry.split()))
        elif cmd == 'getmouselocation':
            value = f'X={self.pos[0]}\nY={self.pos[1]}\nWINDOW=1'
        elif cmd == 'mousemove':
            self.pos = tuple(map(int, args[2:]))
            self.events.append(('move', self.pos))
            self.hook()
        elif cmd == 'type':
            self.assertTrue(self.search)
            self.assertEqual(args[2:], ['--window', '1', '--file', '-'])
            self.query = kw['input'].decode()
            self.events.append(('query', self.query))
        elif cmd == 'click':
            self.events.append(('click', self.pos))
            if self.pos == ui.SEARCH_POINT:
                self.search = True
            elif self.pos == (590, 245):
                self.cached = True
            elif self.pos != nav.EDITOR:
                self.header = 'Demo42' if self.query == 'Demo42' else self.group_header
                self.query, self.search = '', False
                self.frame.paste('green' if self.header == 'Demo42' else 'red', gui.HEADER_BOX)
            self.after()
        else:
            self.fail('unexpected X command')
        return SimpleNamespace(stdout=value)

    def guard(self, action=None):
        if self.recalled:
            return False
        if action:
            action()
        return True

    def load(self):
        self.header = self.group_header
        self.tsv = results('联系人', 'Demo42')
        return self.sender.load_video('sim-peer', '123',
                                      lambda: self.original if self.cached else self.thumb, self.guard)

    def send(self):
        return self.sender.send(dict(self.room, text='fixture'), dry_run=False)

    def switch(self):
        return nav.switch_group_only(self.sender, self.room['chatId'])

    def clicks(self):
        return [point for action, point in self.events if action == 'click']

    def no_input(self):
        self.sender._prepare_window.assert_not_called()
        self.sender._key.assert_not_called()
        self.sender._clipboard_text.assert_not_called()

    def test_read_only_and_switch_under_message_motion(self):
        self.motion = True
        self.assertTrue(nav.preflight_group(self.sender, self.room['chatId']))
        self.assertEqual(self.sizes, [(276, 54), (414, 81)])
        self.assertEqual(self.events, [])
        self.assertTrue(self.switch())
        self.assertEqual(self.clicks(), [(326, 168)])
        self.no_input()

    def test_lower_row_and_tint(self):
        self.frame.paste('white', (301, 154, 439, 181))
        self.row(280)
        def tint():
            box = (244, 280, 493, 347)
            self.frame.paste(self.frame.crop(box).point([min(i, 235) for i in range(256)]*3), box)
        self.hook = tint
        self.assertTrue(self.switch())
        self.assertEqual(self.clicks(), [(326, 304)])

    def test_group_send_once_and_already_active(self):
        self.motion = True
        self.assertTrue(self.send()['ok'])
        self.assertEqual(self.clicks(), [(326, 168), nav.EDITOR])
        self.assertEqual([c.args[0] for c in self.sender._key.call_args_list], ['ctrl+v', 'Return'])
        self.assertTrue(self.send()['ok'])
        self.assertEqual(self.clicks()[-2:], [nav.EDITOR]*2)
        self.sender._prepare_window.assert_not_called()

    def test_missing_or_ambiguous(self):
        for title in ('蓝图', '◆蓝田', '◆蓝', '◆◆蓝图', '◆蓝图二', ''):
            self.name = title
            self.assertFalse(self.switch())
        self.name = '◆蓝图'
        self.row(212)
        self.assertFalse(self.send()['ok'])
        self.assertEqual(self.events, [])
        self.no_input()

    def test_scale_disagreement(self):
        self.sender._ocr_image = lambda im, **kw: '错字' if im.width == 414 else self.ocr(im, **kw)
        self.assertFalse(self.switch())
        self.assertEqual(self.events, [])

    def test_roster_collisions(self):
        for other in ('🐋蓝图', '蓝图', '🚗蓝图', '甲蓝图', '🐋蓝图二', '◆蓝图'):
            self.roster[2:] = [dict(self.peer, chatName=other, chatId='alias')]
            self.assertFalse(self.send()['ok'])
        self.assertEqual(self.events, [])
        self.no_input()

    def test_unknown_window_and_source(self):
        for attr, value in [('focus', 2), ('extra', True), ('pid', 123),
                            ('geometry', '180 60 900 670'), ('header', 'unknown'),
                            ('placeholder', 'occupied')]:
            with patch.object(self, attr, value):
                self.assertFalse(self.send()['ok'])
        self.assertEqual(self.events, [])
        self.no_input()

    def test_hover_drift_and_late_collision(self):
        self.hook = lambda: self.frame.paste('black', (340, 160, 360, 170))
        self.assertFalse(self.switch())
        self.hook = lambda: self.roster.append(dict(self.room, chatId='other'))
        self.assertFalse(self.switch())
        self.assertEqual(self.clicks(), [])

    def test_focus_stolen(self):
        self.hook = lambda: setattr(self, 'focus', 7)
        self.assertFalse(self.send()['ok'])
        self.assertEqual(self.clicks(), [])
        self.no_input()

    def test_bad_post_click_header(self):
        for bad in ('◆蓝图', '◆蓝图(0)', '蓝图(2)', '◆蓝江(2)', '◆蓝图(04)'):
            self.group_header, self.header = bad, 'Demo42'
            self.frame.paste('white', gui.HEADER_BOX)
            self.assertFalse(self.send()['ok'])
        self.assertEqual(self.clicks(), [(326, 168)]*5)
        self.no_input()

    def test_change_between_paste_and_return(self):
        self.sender._key.side_effect = lambda _: self.frame.paste('blue', gui.HEADER_BOX)
        self.assertFalse(self.send()['ok'])
        self.sender._key.assert_called_once_with('ctrl+v')

    def test_safe_search_and_no_guess(self):
        self.motion = True
        self.frame.paste('white', (250, 144, 450, 700))
        self.tsv = results('群聊', 'noise', self.name)
        self.assertTrue(self.send()['ok'])
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT, (335, 254), nav.EDITOR])
        self.sender._clipboard_text.assert_called_once_with('fixture')

    def test_initial_row_ocr_timeout_can_search(self):
        def read(im, **kw):
            if im.width == 276:
                raise subprocess.TimeoutExpired('tesseract', 1)
            return self.ocr(im, **kw)
        self.sender._ocr_image = read
        self.assertTrue(self.send()['ok'])
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT, (335, 204), nav.EDITOR])

    def test_omitted_emoji_is_not_a_click(self):
        self.name = '蓝图'
        self.assertTrue(self.send()['ok'])
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT, (335, 204), nav.EDITOR])

    def test_no_guess_or_draft_cleanup(self):
        self.frame.paste('white', (250, 144, 450, 700))
        self.tsv = results('群聊', 'noise', '聊天记录', self.name)
        self.assertFalse(self.send()['ok'])
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT])
        self.no_input()

    def test_plain_group_search_wrong_final_header(self):
        self.frame.paste('white', (250, 144, 450, 700))
        self.room['chatName'] = '蓝图'
        self.tsv = results('群聊', '蓝图(8)')
        self.group_header = '蓝田(8)'
        self.assertFalse(self.send()['ok'])
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT, (335, 204)])
        self.no_input()

    def test_search_needs_caret_in_search_box(self):
        self.frame.paste('white', (250, 144, 450, 700))
        with patch.object(ui.ImageGrab, 'grab', lambda **kw: self.frame.copy()):
            self.assertFalse(self.send()['ok'])
        self.assertFalse(self.query)
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT])
        self.no_input()

    def test_late_pixel_drift_after_hover_ocr(self):
        def change(im, **kw):
            text = self.ocr(im, **kw)
            if self.pos == (326, 168) and im.width == 414:
                self.frame.paste('blue', (344, 160, 352, 170))
            return text
        self.sender._ocr_image = change
        self.assertFalse(self.send()['ok'])
        self.assertEqual(self.clicks(), [])
        self.no_input()

    def test_no_search_on_result_focus_loss(self):
        self.frame.paste('white', (250, 144, 450, 700))
        self.hook = lambda: setattr(self, 'focus', 9) if self.query else None
        self.assertFalse(self.send()['ok'])
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT])
        self.no_input()

    def test_video_success_restores_and_does_not_repeat(self):
        self.assertTrue(self.load())
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT, (335, 204), (590, 245), (326, 168)])
        self.assertFalse(self.load())
        self.assertEqual(len(self.clicks()), 4)
        self.no_input()

    def test_video_safe_failure_restores(self):
        self.play = False
        self.assertFalse(self.load())
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT, (335, 204), (326, 168)])
        self.no_input()

    def test_video_cached_on_selection(self):
        self.after = lambda: setattr(self, 'cached', self.header == 'Demo42')
        self.assertTrue(self.load())
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT, (335, 204), (326, 168)])

    def test_no_return_after_user_switch(self):
        def change():
            if self.cached:
                self.frame.paste('yellow', gui.HEADER_BOX)
        self.after = change
        self.assertTrue(self.load())
        self.assertNotIn((326, 168), self.clicks())

    def test_no_return_after_recall_on_hover(self):
        self.hook = lambda: setattr(self, 'recalled', self.pos == (326, 168))
        self.assertFalse(self.load())
        self.assertTrue(self.recalled)
        self.assertNotIn((326, 168), self.clicks())

    def test_no_return_after_mouse_movement(self):
        self.after = lambda: setattr(self, 'pos', (0, 0)) if self.cached else None
        self.load()
        self.assertNotIn((326, 168), self.clicks())

    def test_no_return_on_probe_rollback(self):
        actual = nav.restore_group
        def rollback(video):
            self.cached = False
            return actual(video)
        with patch.object(nav, 'restore_group', rollback):
            self.load()
        self.assertNotIn((326, 168), self.clicks())

    def test_no_return_after_focus_loss_or_unrecognized_window(self):
        self.after = lambda: setattr(self, 'extra', True) if self.cached else None
        self.assertFalse(self.load())
        self.assertNotIn((326, 168), self.clicks())

    def test_no_return_from_same_chat(self):
        self.assertTrue(self.sender.load_video('sim-peer', '123',
                        lambda: self.original if self.cached else self.thumb, self.guard))
        self.assertEqual(self.clicks(), [(590, 245)])

    def test_waiting_send_preempts_poll_and_restoration(self):
        out = []
        thread = threading.Thread(target=lambda: out.append(self.send()))
        def queue():
            if self.pos != (590, 245):
                return
            thread.start()
            end = time.monotonic()+2
            while not self.sender._priority.pending() and time.monotonic() < end:
                time.sleep(.005)
        self.after = queue
        self.assertFalse(self.load())
        thread.join(3)
        self.assertTrue(out[0]['ok'])
        self.assertEqual(self.clicks(), [ui.SEARCH_POINT, (335, 204), (590, 245),
                                         (326, 168), nav.EDITOR])
        self.assertEqual([c.args[0] for c in self.sender._key.call_args_list], ['ctrl+v', 'Return'])

    def test_video_cannot_jump_queue(self):
        priority = self.sender._priority
        self.assertTrue(priority.start_video())
        out = []
        started = threading.Event()
        def deliver():
            started.set()
            out.append(self.send())
        thread = threading.Thread(target=deliver)
        thread.start()
        try:
            started.wait(1)
            end = time.monotonic()+2
            while not priority.pending() and time.monotonic() < end:
                time.sleep(.005)
            self.assertTrue(priority.pending())
            self.assertFalse(priority.start_video())
            # Exercise the real mutex beyond the original five-second wait.
            time.sleep(5.1)
            self.now += 6
        finally:
            priority.end_video()
            thread.join(3)
        self.assertTrue(out[0]['ok'])
        self.assertFalse(priority.pending())
        self.assertEqual(sum(c.args == ('Return',) for c in self.sender._key.call_args_list), 1)

    def test_wait_budget(self):
        lock = Mock()
        gate = gui.GuiPriority(lock)
        lock.acquire.return_value = False
        gate.video = True
        self.assertFalse(gate.start_send(False, 34))
        lock.acquire.assert_called_with(timeout=27)
        self.assertFalse(gate.start_send(False, 4))
        lock.acquire.assert_called_with(timeout=4)
        self.assertFalse(gate.start_send(True, 34))
        lock.acquire.assert_called_with(blocking=False)
        self.assertFalse(gate.pending())

    def test_deadline_no_late_send(self):
        self.sender._clipboard_text.side_effect = lambda _: self.sleep(45)
        self.assertFalse(self.send()['ok'])
        self.sender._key.assert_not_called()
        self.assertFalse(self.sender._lock.locked())

    def test_uncertain_return_is_never_replayed(self):
        def uncertain(key):
            if key == 'Return':
                raise TimeoutError('simulated')
        self.sender._key.side_effect = uncertain
        reply = self.send()
        self.assertFalse(reply['ok'])
        self.assertEqual([c.args[0] for c in self.sender._key.call_args_list], ['ctrl+v', 'Return'])
        self.assertEqual(len(self.sender._sent), 1)
        self.assertFalse(self.sender._lock.locked())


if __name__ == '__main__':
    unittest.main(verbosity=2)
