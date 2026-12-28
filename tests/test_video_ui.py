"""Synthetic PIL, SQLite and mock X11 only. Run with python -I -B -X utf8 tests/test_video_ui.py."""
import inspect
import io
import math
import os
import random
import sys
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image, ImageDraw, ImageOps

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE)]
import test_video as fixture
from driver import gui_sender, video_ui, video_locator as locator
with patch.dict(sys.modules, {'driver.db_reader': fixture.db}):
    from driver.driver_server import DriverApp


def cover(seed=1, size=(320, 180)):
    rng = random.Random(seed)
    im = Image.new('RGB', (15, 10))
    im.putdata([tuple(rng.choices(range(15, 230), k=3)) for _ in range(150)])
    return im.resize(size)


def jpeg(im):
    buf = io.BytesIO()
    im.save(buf, format='JPEG', quality=88)
    return buf.getvalue()


def bubble(im, size=(190, 107), origin=(80, 32), radius=19, icon=True):
    chat = Image.new('RGB', (595, 440), '#ededed')
    chat.paste(im.resize(size), origin)
    x, y = [p+n//2 for p, n in zip(origin, size)]
    if icon:
        draw = ImageDraw.Draw(chat)
        r = radius
        draw.ellipse((x-r, y-r, x+r, y+r), '#373737', 'white', 2)
        m = int(r*.4)
        draw.polygon([(x-m//2, y-m), (x-m//2, y+m), (x+m, y)], 'white')
    return chat, (x, y)


def download_cover():
    # Smooth enough to match several scales in the play-button search.
    im = Image.new('RGB', (2, 2))
    im.putdata([(69, 80, 93), (90, 103, 96), (123, 144, 130), (155, 160, 148)])
    return Image.open(io.BytesIO(jpeg(im.resize((370, 658))))).convert('RGB')


def arrow(im, point, rim=True):
    x, y = point
    draw = ImageDraw.Draw(im)
    draw.ellipse((x-19, y-19, x+19, y+19), '#383838')
    if rim:
        # Synthetic antialiasing: 30/25/22 of 32 rays reach 155/190/205.
        levels = [230]*22 + [196]*3 + [170]*5 + [140]*2
        for j in range(-19, 20):
            for i in range(-19, 20):
                if 16.7 <= math.hypot(i, j) <= 18.3:
                    sector = round(math.atan2(j, i)*16/math.pi) % 32
                    v = levels[sector]
                    im.putpixel((x+i, y+j), (v, v, v))
    draw.line((x, y-9, x, y-1), 'white')
    for j, width in enumerate((11, 9, 7, 5, 3, 2)):
        start = x-width//2
        draw.line((start, y+j, start+width-1, y+j), 'white')


def download(im, origin=(77, 168), size=(144, 258), shift=(-1, 0), rim=True):
    chat, centre = bubble(im, size, origin, icon=False)
    point = tuple(a+b for a, b in zip(centre, shift))
    arrow(chat, point, rim)
    return chat, point


def grid(im, x=295, y=195, badge=True, offset=0):
    window = Image.new('RGB', (584, 750), 'white')
    tile = ImageOps.fit(im, (125, 125))
    if badge:
        draw = ImageDraw.Draw(tile)
        draw.rectangle((0, 94, 124, 124), '#333333')
        draw.rectangle((10+offset, 98+offset, 25+offset, 110+offset), outline='white')
        draw.line([(i+offset,j+offset) for i,j in
                   [(25,103),(30,99),(31,100),(31,108),(30,109),(25,105)]], 'white')
        draw.text((37+offset, 98+offset), '0:15', 'white')
    window.paste(tile, (x, y))
    return window


class Location(unittest.TestCase):
    def test_download_measured_geometry(self):
        im = download_cover()
        chat, point = download(im.point(lambda v: v+2))
        self.assertEqual(point, (148, 297))
        self.assertEqual(locator._download_box(chat, im, point), (77, 168, 221, 426))
        peaks = [max(min(chat.getpixel((148+round(r*dx), 297+round(r*dy))))
                     for r in range(16, 20)) for dx, dy in locator._RAYS]
        self.assertEqual([sum(v >= t for v in peaks) for t in (155, 190, 205)], [30, 25, 22])
        self.assertFalse(locator._matches(chat, im, (*point, 18)))
        self.assertEqual(locator.locate_video(chat, im), point)
        for size in ((144, 256), (145, 258), (146, 260)):
            chat, point = download(im, (309, 41), size, (0, 1))
            self.assertEqual(locator.locate_video(chat, im), point)

    def test_download_requires_glyph_and_rim(self):
        im = download_cover()
        self.assertIsNone(locator.locate_video(download(im, rim=False)[0], im))
        for dx, dy, color in [(0, -5, 'black'), (1, -4, 'white'), (4, 1, 'black'),
                              (0, 6, 'white'), (0, 12, 'white')]:
            chat, (x, y) = download(im)
            ImageDraw.Draw(chat).point((x+dx, y+dy), color)
            self.assertIsNone(locator.locate_video(chat, im))
        chat, (x, y) = download(im, rim=False)
        ImageDraw.Draw(chat).ellipse((x-18, y-18, x+18, y+18), outline='#bebebe')
        self.assertIsNone(locator.locate_video(chat, im))
        ImageDraw.Draw(chat).ellipse((x-19, y-19, x+19, y+19), outline='white', width=4)
        self.assertIsNone(locator.locate_video(chat, im))
        chat, (x, y) = download(im, rim=False)
        ImageDraw.Draw(chat).ellipse((x-21, y-21, x+21, y+21), outline='white', width=4)
        self.assertIsNone(locator.locate_video(chat, im))

    def test_download_requires_bounds_and_close_cover(self):
        im = download_cover()
        for args in [dict(origin=(0, 50)), dict(origin=(85, 185)), dict(shift=(3, 0)),
                     dict(size=(150, 258)), dict(size=(135, 240)), dict(size=(151, 268))]:
            with self.subTest(args=args):
                self.assertIsNone(locator.locate_video(download(im, **args)[0], im))
        chat, _ = download(im)
        self.assertIsNone(locator.locate_video(chat, cover(size=im.size)))
        self.assertIsNone(locator.locate_video(chat, im.point(lambda v: v+9)))
        other = im.copy()
        ImageDraw.Draw(other).rectangle((45, 76, 116, 149), fill='white')
        self.assertIsNone(locator.locate_video(chat, other))
        flat = Image.new('RGB', im.size, '#888888')
        self.assertIsNone(locator.locate_video(download(flat)[0], flat))
        chat.paste('#888888', (0, 168, 77, 426))
        self.assertIsNone(locator.locate_video(chat, im))
        chat, _ = download(im)
        chat.paste('#888888', (74, 168, 75, 426))  # second plausible left edge
        self.assertIsNone(locator.locate_video(chat, im))

    def test_download_conflicts_and_embedded_icons(self):
        im = download_cover()
        chat, _ = download(im)
        chat.paste(chat.crop((77, 168, 221, 426)), (350, 70))
        self.assertIsNone(locator.locate_video(chat, im))
        play, _ = bubble(cover(), origin=(310, 20))
        play.paste(chat.crop((77, 168, 221, 426)), (77, 168))
        self.assertIsNone(locator.locate_video(play, im))
        self.assertIsNone(locator.locate_video(play, cover()))
        for size in (im.size, (144, 258)):
            baked = im.resize(size)
            arrow(baked, (size[0]//2, size[1]//2))
            source = Image.open(io.BytesIO(jpeg(baked.resize(im.size))))
            self.assertIsNone(locator.locate_video(download(source)[0], source))

    def test_resize_and_occlusion(self):
        for w, h, r in [(142, 80, 17), (130, 229, 22), (180, 180, 24),
                        (219, 122, 19), (160, 90, 16), (288, 162, 26)]:
            with self.subTest(w=w):
                im = cover(size=(w*2, h*2))
                chat, point = bubble(im, (w, h), radius=r)
                found = locator.locate_video(chat, Image.open(io.BytesIO(jpeg(im))))
                self.assertIsNotNone(found)
                self.assertLessEqual(max(abs(a-b) for a, b in zip(point, found)), 2)

    def test_negative(self):
        im = cover()
        chat, _ = bubble(im)
        self.assertIsNone(locator.locate_video(chat, cover(2)))
        self.assertIsNone(locator.locate_video(bubble(im, icon=False)[0], im))
        chat.paste(chat.crop((0, 0, 300, 180)), (0, 190))
        self.assertIsNone(locator.locate_video(chat, im))
        flat = Image.new('RGB', im.size, '#888888')
        self.assertIsNone(locator.locate_video(bubble(flat)[0], flat))
        self.assertIsNone(locator.locate_video(bubble(im, origin=(-30, 10))[0], im))

    def test_grid(self):
        im = cover()
        for x, y in [(36, 195), (166, 324), (295, 430), (424, 599)]:
            self.assertEqual(locator.locate_grid(grid(im, x, y), im), (x+62, y+62))
        self.assertIsNone(locator.locate_grid(grid(im, badge=False), im))
        for offset in (-2, -1, 1, 2):
            self.assertEqual(locator.locate_grid(grid(im, offset=offset), im), (357, 257))
        self.assertIsNone(locator.locate_grid(grid(im), cover(4)))
        flat = Image.new('RGB', im.size, '#888888')
        self.assertIsNone(locator.locate_grid(grid(flat), flat))
        dup = grid(im)
        dup.paste(dup.crop((295, 195, 420, 320)), (36, 195))
        self.assertIsNone(locator.locate_grid(dup, im))


class SyntheticDesktop(unittest.TestCase):
    def setUp(self):
        self.chat = dict(chatId='synthetic', chatName='Sample', isGroup=True)
        self.now = 100
        self.sender = gui_sender.GuiSender(Mock(), list_chats=lambda: [self.chat],
                                           clock=lambda: self.now, sleep=self.wait)
        self.sender._run = self.command
        self.sender._pids = lambda: {800}
        self.sender._ocr_image = lambda im, **kw: self.header if im.width == 840 else '图片与视频'
        self.header = 'Sample(3)'
        self.im = cover()
        self.state = {'variant': 'video_thumb', 'data': jpeg(self.im)}
        self.reader = Mock(self_id='test', video_probe=lambda *args: self.state)
        # Only this synthetic chat may reach the mocked desktop.
        params = inspect.signature(DriverApp).parameters
        options = dict(allow_send=True, allowed_chats=[self.chat['chatId']])
        self.app = DriverApp(self.reader, 'synthetic', False, sender=self.sender,
                             **{k: v for k, v in options.items() if k in params})
        self.app._video_enabled = True
        self.stack = [1]
        self.geometry = {1: '180 60 920 670', 2: '347 24 584 750', 3: '180 60 920 670'}
        self.ignore_close = None
        self.titles = {1: '微信', 2: '"Sample"的聊天记录(3)', 3: '图片和视频'}
        self.actions = []
        self.pos = (0, 0)
        self.focus = None
        self.parent = None
        self.body = dict(chatId='synthetic', svrId='123')
        self.frame = Image.new('RGB', (1280, 800), 'white')
        self.frame.paste(bubble(self.im)[0], (490, 145))
        ImageDraw.Draw(self.frame).ellipse((968, 109, 986, 127), outline='black')
        self.history = grid(self.im)
        self.page = lambda: grid(self.im, y=290)
        self.move_hook = lambda: None
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(video_ui.ImageGrab, 'grab', self.grab))
        stack.enter_context(patch.dict(os.environ, WECHAT_VIDEO_HISTORY='0', WECHAT_VIDEO_NAVIGATE='0'))

    def wait(self, seconds):
        self.now += seconds

    def grab(self, **kwargs):
        frame = self.frame.copy()
        if self.stack[-1] == 2:
            frame.paste(self.history, (347, 24))
        return frame

    def command(self, args, **kwargs):
        cmd = args[1]
        active = self.stack[-1]
        result = ''
        if cmd == '-lpG':
            result = '\n'.join(f'0x{n} 0 800 ' + self.geometry[n]
                               + ' host ' + self.titles[n] for n in self.stack)
        elif cmd == '-lx':
            result = '\n'.join(f'0x{n} 0 wechat.WeChat host' for n in self.stack)
        elif cmd == 'getactivewindow':
            result = str(active)
        elif cmd == 'getwindowfocus':
            result = str(self.focus or active)
        elif cmd == 'getwindowgeometry':
            result = '\n'.join(k+'='+v for k, v in zip(
                ('X', 'Y', 'WIDTH', 'HEIGHT'), self.geometry[int(args[-1])].split()))
        elif cmd == 'getwindowpid':
            result = '800'
        elif cmd == 'getwindowname':
            result = self.titles[int(args[2])]
        elif cmd == 'getmouselocation':
            result = f'X={self.pos[0]}\nY={self.pos[1]}\nWINDOW={self.parent or active}'
        elif args[0] == 'xwininfo':
            result = 'Root window id: 0xaa\n  Parent window id: 0x10'
        elif cmd == 'mousemove':
            self.pos = tuple(map(int, args[2:]))
            self.move_hook()
        elif cmd == 'click':
            self.actions.append((args[-1], self.pos))
            if self.pos == (977, 118):
                self.stack.append(2)
            elif args[-1] == '5':
                self.assertEqual(args[2:4], ['--repeat', '6'])
                self.history = self.page()
            elif self.pos != (465, 146):
                self.stack.append(3)
                self.state = {'variant': 'video'}
        elif cmd == '-i':
            self.assertEqual(args, ['wmctrl', '-i', '-c', hex(active)])
            self.actions.append(('close', active))
            if active != self.ignore_close:
                self.stack.pop()
        else:
            self.actions.append('unexpected')
            raise AssertionError(cmd)
        return Mock(stdout=result)

    def load(self):
        return self.app.load_video(self.body, lambda: True)['ready']

    def assert_failed(self, stage):
        with self.assertLogs(video_ui.LOG, 'INFO') as logs:
            self.assertFalse(self.load())
        failure = logs.records[-1]
        self.assertEqual(failure.getMessage(), 'video navigation failed stage='+stage)
        self.assertIsNone(failure.exc_info)
        self.assertIsNone(failure.stack_info)


class Desktop(SyntheticDesktop):
    def test_one_play(self):
        self.assertTrue(self.load())
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [('1', (665, 230)), ('close', 3)])
        self.assertEqual(self.stack, [1])

    def test_player_resize_from_history(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.frame.paste('white', (490, 145, 1085, 585))
        widths = iter([920, 980, 1024])
        def resize(seconds):
            self.wait(seconds)
            if self.stack[-1] == 3:
                self.geometry[3] = f'180 60 {next(widths, 1024)} 670'
        self.sender.sleep = resize
        self.assertTrue(self.load())
        self.assertEqual(self.actions[-2:], [('close', 3), ('close', 2)])
        self.assertEqual(self.stack, [1])

    def test_unknown_player_size(self):
        self.geometry[3] = '180 60 1023 670'
        with self.assertLogs(video_ui.LOG, 'INFO') as logs:
            self.assertFalse(self.load())
        messages = [r.getMessage() for r in logs.records]
        self.assertEqual(messages[:2], ['video play click=executed',
                                        'video play player=unverified poll=interrupted'])
        self.assertTrue(messages[-2].isdecimal())
        self.assertEqual(messages[-1], 'video navigation failed stage=play')
        self.assertEqual(self.actions, [('1', (665, 230))])

    def test_unconfirmed_close(self):
        self.geometry[3] = '180 60 1024 670'
        self.ignore_close = 3
        self.assert_failed('close')
        self.assertEqual(self.actions, [('1', (665, 230)), ('close', 3)])
        self.assertEqual(self.stack, [1, 3])

    def test_switch_dry_busy_and_fields(self):
        self.app._video_enabled = False
        self.assertFalse(self.load())
        self.app._video_enabled = True
        self.app.configure({'dryRun': True})
        self.assertFalse(self.load())
        self.app.configure({'dryRun': False})
        with self.sender._lock:
            self.assertFalse(self.load())
        for extra in [{'path': 'x'}, {'x': 2}, {'localId': 1}, {'svrId': '0'}, {'svrId': 5}]:
            with self.assertRaises(ValueError):
                self.app.load_video({**self.body, **extra}, lambda: True)
        self.assertFalse(self.app.load_video(self.body, lambda: False)['ready'])
        self.assertEqual(self.actions, [])

    def test_changed_pixels(self):
        self.move_hook = lambda: self.frame.putpixel((665, 230), (1, 1, 1))
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [])

    def test_wrong_pointer_window(self):
        self.parent = 170
        with self.assertLogs(video_ui.LOG, 'INFO') as logs:
            self.assertFalse(self.load())
        self.assertFalse(any(r.getMessage().startswith('video play ') for r in logs.records))
        self.assertEqual(self.actions, [])

    def test_dry_run_changed(self):
        def pause(seconds):
            self.wait(seconds)
            self.app.configure({'dryRun': True})
        self.sender.sleep = pause
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [])

    def test_existing_player(self):
        self.stack.insert(0, 3)
        self.assert_failed('verify')
        self.assertAlmostEqual(self.now, 101)
        self.assertEqual((self.pos, self.stack), ((0, 0), [3, 1]))
        self.assertEqual(self.actions, [])

    def test_initial_window_disappears_before_one_click(self):
        self.stack.insert(0, 2)
        def wait(seconds):
            self.wait(seconds)
            if 2 in self.stack:
                self.assertEqual((self.pos, self.actions), ((0, 0), []))
                if self.now > 100.25:
                    self.stack.remove(2)
        self.sender.sleep = wait
        self.assertTrue(self.load())
        self.assertEqual(self.actions, [('1', (665, 230)), ('close', 3)])
        self.assertEqual(self.stack, [1])

    def test_initial_wait_rejects_drift_even_on_last_sample(self):
        faults = {
            'focus': lambda: setattr(self, 'focus', 2),
            'title': lambda: self.titles.update({1: 'Other'}),
            'geometry': lambda: self.geometry.update({1: '180 60 921 670'}),
            'pid': lambda: setattr(self.sender, '_pids', lambda: {801}),
            'recall': lambda: self.app._video_recalled.update({('synthetic', '123'): 1}),
            'target': lambda: self.chat.update(chatId='other'),
            'duplicate': lambda: setattr(self.sender, 'list_chats',
                                         lambda: [self.chat, dict(self.chat, chatId='other')]),
            'cover': lambda: self.state.update(data=b'changed'),
            'cached': lambda: setattr(self, 'state', {'variant': 'video'}),
            'replacement': lambda: self.stack.insert(0, 3),
        }
        for fault, change in faults.items():
            with self.subTest(fault=fault):
                self.doCleanups()
                self.setUp()
                self.stack.insert(0, 2)
                def wait(seconds):
                    self.wait(seconds)
                    if 2 in self.stack and self.now > 100.15:
                        self.stack.remove(2)
                        change()
                self.sender.sleep = wait
                self.assert_failed('verify')
                self.assertAlmostEqual(self.now, 100.2)
                self.assertEqual((self.pos, self.actions), ((0, 0), []))

    def test_initial_wait_never_adopts_reappearing_window(self):
        self.stack.insert(0, 3)
        def wait(seconds):
            self.wait(seconds)
            if not self.actions and 3 in self.stack:
                self.stack.remove(3)
        self.sender.sleep = wait
        self.assert_failed('play')
        self.assertEqual(self.actions, [('1', (665, 230))])
        self.assertEqual(self.stack, [1, 3])

    def test_play_fixed_poll_results_without_player(self):
        for outcome in ('thumb_only', 'changed', 'interrupted', 'unstable', 'separated', 'growing'):
            with self.subTest(outcome=outcome):
                self.doCleanups()
                self.setUp()
                def command(args, **kwargs):
                    if args[1] == 'click':
                        self.actions.append((args[-1], self.pos))
                        return Mock(stdout='')
                    return self.command(args, **kwargs)
                self.sender._run = command
                polls = []
                def probe(*args):
                    if self.actions:
                        polls.append(self.now)
                        if outcome == 'changed':
                            return dict(self.state, data=b'private detail')
                        if outcome == 'interrupted':
                            return None
                        # Only consecutive, identical originals may confirm a download.
                        if ((outcome == 'unstable' and len(polls) == 1) or
                                (outcome == 'separated' and len(polls) in (1, 3))):
                            return {'variant': 'video', 'size': 123}
                        if outcome == 'growing':
                            return {'variant': 'video', 'size': 123 + len(polls)}
                    return self.state
                self.reader.video_probe = probe
                with self.assertLogs(video_ui.LOG, 'INFO') as logs:
                    self.assertFalse(self.load())
                expected = 'changed' if outcome in ('unstable', 'separated', 'growing') else outcome
                self.assertEqual([r.getMessage() for r in logs.records], [
                    'video play click=executed', 'video play player=none poll='+expected,
                    'video navigation failed stage=play'])
                self.assertEqual(len(polls), 1 if outcome in ('changed', 'interrupted') else 12)
                self.assertEqual(self.actions, [('1', (665, 230))])

    def test_hover_parent(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.parent = 16
        self.frame.paste('white', (490, 145, 1085, 585))
        def hover():
            if self.pos == (977, 118):
                self.frame.putpixel(self.pos, (222, 222, 222))
            elif self.pos == (465, 146):
                self.history.putpixel((118, 122), (222, 222, 222))
            elif self.pos == (704, 281):
                box = (295, 195, 420, 320)
                self.history.paste(self.history.crop(box).point([round(v*.78) for v in range(256)]*3), box)
        self.move_hook = hover
        original = Image.Image.point
        def strict_point(image, lut, *args, **kwargs):
            # Older Pillow does not coerce float results for RGB point().
            if image.mode == 'RGB':
                self.assertEqual(len(lut), 768)
                self.assertTrue(all(type(v) is int and 0 <= v <= 255 for v in lut))
            return original(image, lut, *args, **kwargs)
        with patch.object(Image.Image, 'point', strict_point):
            self.assertTrue(self.load())
        self.assertEqual(self.actions, [('1', (977, 118)), ('1', (465, 146)),
                                       ('1', (704, 281)), ('close', 3), ('close', 2)])

    def test_recalled(self):
        self.move_hook = lambda: setattr(self, 'state', None)
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [])

    def test_unrelated_player(self):
        self.titles[3] = 'Other'
        self.load()
        self.assertEqual(self.actions, [('1', (665, 230))])

    def test_wrong_header(self):
        self.header = 'SampleX(3)'
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [])

    def test_fuzzy_target_cannot_open_history(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.chat['chatName'] = 'Sample🐈'
        self.titles[2] = '"Sample🐈"的聊天记录(3)'
        for header in ['Sample(3)', 'Sample◆(3)']:
            self.header = header
            self.sender._video_attempts.clear()
            self.assertFalse(self.load())
            self.assertEqual(self.actions, [])

    def test_foreground_duplicate_appears_before_click(self):
        chats = [self.chat]
        self.sender.list_chats = lambda: chats
        self.move_hook = lambda: chats.append(dict(self.chat, chatId='other', chatName='Sample🐈'))
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [])

    def test_foreground_cache_arrives_before_click(self):
        self.move_hook = lambda: setattr(self, 'state', {'variant': 'video'})
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [])

    def test_emoji_history(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.chat['chatName'] = 'Sample🐈'
        self.header = 'Sample🐈(3)'
        self.frame.paste('white', gui_sender.CHAT_MSG_BOX)
        self.titles[2] = '"Sample🐈"的聊天记录(3)'
        self.history = grid(cover(3))
        self.assertTrue(self.load())
        self.assertEqual(self.actions, [('1', (977, 118)), ('1', (465, 146)),
                                       ('5', (904, 463)), ('1', (704, 376)),
                                       ('close', 3), ('close', 2)])

    def test_wrong_history(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.chat['chatName'] = 'Sample🐈'
        self.header = 'Sample🐈(3)'
        self.frame.paste('white', gui_sender.CHAT_MSG_BOX)
        self.assert_failed('history')
        self.assertEqual(self.actions, [('1', (977, 118))])

    def test_history_cap(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.frame.paste('white', (490, 145, 1085, 585))
        self.page = lambda: grid(cover(2), y=200+len(self.actions))
        self.history = self.page()
        self.assertFalse(self.load())
        self.assertEqual([a for a, _ in self.actions], ['1', '1']+['5']*9+['close'])

    def test_missing_badge_stops(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.frame.paste('white', (490, 145, 1085, 585))
        self.history = grid(self.im, badge=False)
        self.assert_failed('cover')
        self.assertEqual([a for a, _ in self.actions], ['1', '1', 'close'])


def search_tsv(*labels):
    header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n'
    return (header + ''.join(
        f'5\t1\t1\t1\t{i+1}\t1\t{210 if i else 30}\t{45+i*150}\t120\t30\t96\t{text}\n'
        for i, text in enumerate(labels))).encode()


class NavigationFixture(SyntheticDesktop):
    result = (335, 204)
    original = dict(ok=True, kind='video', variant='video', mimeType='video/mp4',
                    filename=fixture.A+'_raw.mp4', size=123)

    def setUp(self):
        super().setUp()
        os.environ['WECHAT_VIDEO_NAVIGATE'] = '1'
        self.chat['isGroup'] = False
        self.source = dict(chatId='prior', chatName='Prior', isGroup=True)
        self.chats = [self.chat, self.source]
        self.sender.list_chats = lambda: self.chats
        self.sender._ocr_image = self.ocr
        self.header = 'Prior(2)'
        self.target = 'Sample'
        self.state['stem'] = fixture.A
        self.tsv = search_tsv('联系人', 'Sample')
        self.placeholder = '搜索'
        self.query_text = None
        self.caret = (287, 110, 287, 126)
        self.blink = lambda: int(self.now*10) % 2
        self.result_frame = lambda frame: None
        self.searching = False
        self.typed = False
        self.switched = False
        self.hook = lambda: None
        self.moves = []

    def ocr(self, im, **kwargs):
        if im.width == 840:
            return self.header
        if im.width == 268:
            if self.typed:
                return self.query_text or self.chat['chatName']
            return self.placeholder
        return '图片与视频'

    def grab(self, **kwargs):
        frame = super().grab(**kwargs)
        if self.searching and not self.typed and self.caret and self.blink():
            ImageDraw.Draw(frame).line(self.caret, fill='black')
        if self.typed and not self.switched:
            self.result_frame(frame)
        return frame

    def command(self, args, **kwargs):
        cmd = args[1]
        if cmd == 'mousemove':
            self.moves.append(tuple(map(int, args[2:])))
        if cmd == 'click' and self.pos in (video_ui.SEARCH_POINT, self.result):
            self.actions.append(('1', self.pos))
            if self.pos == video_ui.SEARCH_POINT:
                self.searching = True
            else:
                self.switched = True
                self.header = self.target
                self.frame.putpixel((510, 113), (1, 2, 3))
            self.hook()
            return Mock(stdout='')
        if cmd == 'type':
            self.actions.append('query')
            self.assertTrue(self.searching)
            self.assertEqual(args, ['xdotool', 'type', '--window', '1', '--file', '-'])
            self.assertEqual(kwargs['input'], self.chat['chatName'].encode())
            self.typed = True
            self.hook()
            return Mock(stdout='')
        if args[0] == 'tesseract':
            self.assertTrue(self.typed)
            self.assertEqual(args[-1], 'tsv')
            return Mock(stdout=self.tsv)
        output = super().command(args, **kwargs)
        if cmd == 'click' and self.stack[-1] == 3:
            self.state = self.original.copy()
        return output

    start = [('1', video_ui.SEARCH_POINT)]
    query = start + ['query']
    selected = query + [('1', result)]

    def emoji_source(self):
        self.source['chatName'] = '春日🐈'
        self.header = '春日◆(12)'


class Navigation(NavigationFixture):
    def test_initial_wait_refreshes_snapshot_before_navigation(self):
        self.stack.insert(0, 2)
        def wait(seconds):
            self.wait(seconds)
            if 2 in self.stack:
                self.assertEqual((self.moves, self.actions), ([], []))
                self.stack.remove(2)
        self.sender.sleep = wait
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.selected+[('1', (665, 230)), ('close', 3)])

    def test_private_download_no_player(self):
        im = download_cover()
        self.state['data'] = jpeg(im)
        chat, (x, y) = download(im)
        left, top = gui_sender.CHAT_MSG_BOX[:2]
        self.frame.paste(chat, (left, top))
        target = (left+x, top+y)
        def command(args, **kwargs):
            if args[1] == 'click' and self.pos == target:
                self.actions.append((args[-1], self.pos))
                return Mock(stdout='')
            return self.command(args, **kwargs)
        def wait(seconds):
            self.wait(seconds)
            if seconds == .35 and self.actions[-1:] == [('1', target)]:
                self.state = self.original.copy()
        self.sender._run = command
        self.sender.sleep = wait
        with self.assertLogs(video_ui.LOG, 'INFO') as logs:
            self.assertTrue(self.load())
        self.assertEqual([r.getMessage() for r in logs.records[-2:]],
                         ['video play click=executed', 'video play player=none poll=original'])
        self.assertEqual(self.actions, self.selected+[('1', target)])
        self.assertEqual(self.stack, [1])

    def test_single_emoji_departure_and_query_blink(self):
        self.emoji_source()
        self.target = self.chat['chatName'] = '目标'
        self.tsv = search_tsv('联系人', '目标')
        self.blink = iter([False, True, False, True]).__next__
        frames = iter([True, False, True, False, True, False])
        def blink(frame):
            if next(frames):
                ImageDraw.Draw(frame).line((320, 110, 320, 126), fill='black')
        self.result_frame = blink
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.selected+[('1', (665, 230)), ('close', 3)])

    def test_emoji_rejects_ambiguity_and_drift(self):
        self.emoji_source()
        for name, header, alias in [
                ('春日🐈', '春日◆', None), ('春日🐈', '春日◆(12', None),
                ('春日🐈', '春日◆(0)', None), ('春日🐈', '春日◆(02)', None),
                ('春日🐈', '春日(12)', None), ('春日🐈', '春日!!(12)', None),
                ('春日🐈', '春天◆(12)', None), ('春🐈', '春◆(12)', None),
                ('春日🐈🐈', '春日◆(12)', None), ('春日\u200d', '春日◆(12)', None),
                ('春日🐈', '春日◆(12)', '春日'), ('春日🐈', '春日◆(12)', '🐕春日'),
                ('春日🐈', '春日◆(12)', '春日◆')]:
            with self.subTest(name=name, header=header, alias=alias):
                self.sender._video_attempts.clear()
                self.header = header
                self.source['chatName'] = name
                self.chats = [self.chat, self.source]
                if alias:
                    self.chats.append(dict(self.source, chatName=alias, chatId='alias'))
                self.assert_failed('source')
                self.assertEqual(self.moves, [])
                self.assertEqual(self.actions, [])

    def test_emoji_departure_private_only(self):
        self.emoji_source()
        self.chat['isGroup'] = True
        self.assert_failed('source')
        self.assertEqual(self.moves, [])

    def test_emoji_private_source_is_not_a_group(self):
        self.emoji_source()
        self.source['isGroup'] = False
        self.header = '春日◆'
        self.assert_failed('source')
        self.assertEqual(self.moves, [])

    def test_emoji_second_header_must_be_identical(self):
        self.emoji_source()
        headers = iter([self.header, '春日◇(12)'])
        self.sender._ocr_image = lambda *a, **kw: next(headers)
        self.assert_failed('source')
        self.assertEqual(self.moves, [])

    def test_emoji_collision_appears_before_typing(self):
        self.emoji_source()
        self.hook = lambda: self.chats.append(dict(self.chat, chatName='春日', chatId='alias'))
        self.assert_failed('search_focus')
        self.assertEqual(self.actions, self.start)

    def test_emoji_no_target_fallback(self):
        self.emoji_source()
        self.target = 'Sample◆'
        self.hook = lambda: setattr(self, 'state', self.original) if self.switched else None
        self.assert_failed('header')
        self.assertEqual(self.actions, self.selected)

    def test_late_query_change(self):
        def change(frame):
            if self.pos == self.result and self.now >= change.deadline:
                frame.putpixel((312, 112), (0, 0, 0))
        self.move_hook = lambda: setattr(change, 'deadline', self.now + .2)
        self.result_frame = change
        self.assert_failed('row')
        self.assertEqual(self.actions, self.query)

    def test_blink_with_different_query(self):
        def change(frame):
            if self.pos == self.result and self.now >= change.deadline:
                ImageDraw.Draw(frame).line((320, 110, 320, 126), fill='black')
                self.query_text = 'Different'
        self.move_hook = lambda: setattr(change, 'deadline', self.now + .2)
        self.result_frame = change
        self.assert_failed('row')
        self.assertEqual(self.actions, self.query)

    def test_result_or_pinned_header_change(self):
        for point in [(306, 258), (510, 112)]:
            with self.subTest(point=point):
                self.sender._video_attempts.clear()
                self.actions.clear()
                self.searching = self.typed = False
                self.move_hook = lambda: self.frame.putpixel(point, (0, 0, 0)) if self.pos == self.result else None
                self.assert_failed('row')
                self.assertEqual(self.actions, self.query)

    def test_query_blink_does_not_mask_editor_activity(self):
        self.emoji_source()
        def change(frame):
            if self.pos == self.result:
                draw = ImageDraw.Draw(frame)
                draw.line((320, 110, 320, 126), fill='black')
                draw.line((575, 636, 575, 651), fill='black')
        self.result_frame = change
        self.assert_failed('row')
        self.assertEqual(self.actions, self.query)

    def test_row_error_does_not_log_exception(self):
        with patch.object(video_ui, 'exact_row', side_effect=ValueError('synthetic private detail')):
            self.assert_failed('row')
        self.assertEqual(self.actions, self.query)

    def test_private_play_and_fixed_logs(self):
        with self.assertLogs(video_ui.LOG, 'INFO') as logs:
            self.assertTrue(self.load())
        self.assertEqual([r.getMessage() for r in logs.records],
                         ['video navigation stage='+s for s in ('search', 'selected', 'verified')] +
                         ['video play click=executed', 'video play player=verified poll=original'])
        self.assertEqual(self.actions, self.selected+[('1', (665, 230)), ('close', 3)])
        self.assertFalse(self.load())

    def test_natural_cache_without_play_or_history(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        def wait(seconds):
            self.wait(seconds)
            if self.switched and seconds == .6:
                self.state = self.original.copy()
        self.sender.sleep = wait
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.selected)
        self.assertEqual(self.moves, [video_ui.SEARCH_POINT, self.result])

    def test_chinese_contact_cached_on_selection(self):
        self.target = self.chat['chatName'] = '目标'
        self.tsv = search_tsv('联系人', '目标')
        self.hook = lambda: setattr(self, 'state', self.original) if self.switched else None
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_cache_arrives_before_search_click(self):
        self.move_hook = lambda: setattr(self, 'state', self.original)
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [])

    def test_header_pixels_must_change(self):
        def unchanged():
            if self.switched:
                self.frame.putpixel((510, 113), (255, 255, 255))
        self.hook = unchanged
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_group_history_still_requires_badge(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.chat['isGroup'] = True
        self.target = 'Sample(3)'
        self.tsv = search_tsv('群聊', 'Sample(3)')
        self.frame.paste('white', gui_sender.CHAT_MSG_BOX)
        self.history = grid(self.im, badge=False)
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected+[('1', (977, 118)), ('1', (465, 146)), ('close', 2)])

    def test_disabled_unknown_duplicate_or_unsafe(self):
        for flag, header, extra, name in [
                (None, 'Prior(2)', [], 'Sample'), ('true', 'Prior(2)', [], 'Sample'),
                ('1', 'Unknown', [], 'Sample'), ('1', '', [], 'Sample'),
                ('1', 'Prior(2)', [dict(self.source, chatId='alias')], 'Sample'),
                ('1', 'Prior(2)', [dict(self.source, chatName='Other')], 'Sample'),
                ('1', 'Prior(2)', [dict(self.chat, chatId='alias')], 'Sample'),
                ('1', 'Prior(2)', [self.chat], 'Sample'),
                ('1', 'Prior(2)', [], 'Sa\nmple'), ('1', 'Prior(2)', [], 'Sample🐈')]:
            with self.subTest(flag=flag, header=header, name=name):
                self.sender._video_attempts.clear()
                if flag is None:
                    os.environ.pop('WECHAT_VIDEO_NAVIGATE')
                else:
                    os.environ['WECHAT_VIDEO_NAVIGATE'] = flag
                self.header = header
                self.chat['chatName'] = name
                self.chats = [self.source, self.chat]+extra
                self.assertFalse(self.load())
                self.assertEqual(self.moves, [])
                self.assertEqual(self.actions, [])

    def test_occupied_search(self):
        self.placeholder = 'existing'
        self.assert_failed('search')
        self.assertEqual(self.moves, [])

    def test_no_caret_no_typing(self):
        self.caret = None
        self.assert_failed('search_focus')
        self.assertEqual(self.actions, self.start)

    def test_draft_caret_no_typing(self):
        self.caret = (575, 636, 575, 651)
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.start)

    def test_caret_must_fit_inside_search(self):
        for line in [(278, 110, 278, 126), (287, 103, 287, 126), (287, 109, 287, 132)]:
            with self.subTest(line=line):
                self.sender._video_attempts.clear()
                self.actions.clear()
                self.searching = False
                self.caret = line
                self.assert_failed('search_focus')
                self.assertEqual(self.actions, self.start)

    def test_lost_focus_on_search(self):
        self.hook = lambda: setattr(self, 'focus', 9)
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.start)

    def test_resize_before_query(self):
        self.hook = lambda: self.geometry.update({1: '180 60 919 670'})
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.start)

    def test_interference_before_search_click(self):
        self.move_hook = lambda: self.stack.insert(0, 2)
        self.assertFalse(self.load())
        self.assertEqual(self.actions, [])

    def test_timeout_after_query(self):
        self.hook = lambda: self.wait(26) if self.typed else None
        self.assert_failed('query')
        self.assertEqual(self.actions, self.query)

    def test_recall_before_query(self):
        self.hook = lambda: self.app._video_recalled.update({('synthetic', '123'): 1})
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.start)

    def test_recall_at_result(self):
        self.move_hook = lambda: setattr(self, 'state', None) if self.pos == self.result else None
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.query)

    def test_no_first_row_fallback(self):
        self.chat['chatName'] = '目标'
        self.tsv = search_tsv('联系人', 'garbled')
        self.assertFalse(self.load())
        self.assertEqual(self.moves, [video_ui.SEARCH_POINT])
        self.assertEqual(self.actions, self.query)

    def test_wrong_query_despite_matching_result(self):
        self.query_text = 'Different'
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.query)

    def test_pointer_disturbed_after_query(self):
        self.hook = lambda: setattr(self, 'pos', (0, 0)) if self.typed else None
        self.assertFalse(self.load())
        self.assertEqual(self.moves, [video_ui.SEARCH_POINT])
        self.assertEqual(self.actions, self.query)

    def test_result_changed_on_hover(self):
        def duplicate():
            if self.pos == self.result:
                self.tsv = search_tsv('联系人', 'Sample', 'Sample')
        self.move_hook = duplicate
        self.assertFalse(self.load())
        self.assertEqual(self.moves, [video_ui.SEARCH_POINT, self.result])
        self.assertEqual(self.actions, self.query)

    def test_wrong_section(self):
        self.tsv = search_tsv('搜索网络结果', 'Sample')
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.query)

    def test_switched_wrong_header(self):
        os.environ['WECHAT_VIDEO_HISTORY'] = '1'
        self.target = 'Sample(3)'
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_search_does_not_wait_for_prior_header(self):
        def unchanged():
            if self.switched:
                self.header = 'Prior(2)'
                self.frame.paste('white', gui_sender.HEADER_BOX)
                self.selected_at = self.now
        self.hook = unchanged
        self.assert_failed('header')
        self.assertEqual(self.actions, self.selected)
        self.assertAlmostEqual(self.now-self.selected_at, .5)

    def test_source_changed_after_switch(self):
        self.hook = lambda: self.source.update(chatName='Changed') if self.switched else None
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_target_changed_after_switch(self):
        self.hook = lambda: self.chat.update(chatName='Changed') if self.switched else None
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_new_ambiguity_at_play(self):
        def change():
            if self.switched:
                self.chats.append(dict(self.chat, chatId='other'))
        self.move_hook = change
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_wrong_original_after_switch(self):
        self.hook = lambda: setattr(self, 'state', dict(self.original, filename=fixture.B+'.mp4')) if self.switched else None
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_identity_changed_after_switch(self):
        self.hook = lambda: setattr(self, 'state', dict(self.state, stem=fixture.B)) if self.switched else None
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_recall_during_natural_wait(self):
        def wait(seconds):
            self.wait(seconds)
            if self.switched and seconds == .6:
                self.app._video_recalled[('synthetic', '123')] = 1
                self.state = self.original
        self.sender.sleep = wait
        self.assertFalse(self.load())
        self.assertEqual(self.actions, self.selected)

    def test_unchanged_header_uses_existing_path(self):
        self.header = 'Sample'
        self.assertTrue(self.load())
        self.assertEqual(self.actions, [('1', (665, 230)), ('close', 3)])


class Sidebar(NavigationFixture):
    result = (335, 237)
    direct = [('1', result)]
    hit = ('Demo42', 305, 228, 60, 18, 92)
    clipped = ('12:3。', 454, 232, 24, 8, 71)

    def setUp(self):
        super().setUp()
        self.target = self.chat['chatName'] = self.hit[0]
        self.tsv = search_tsv('联系人', self.target)
        self.words = [('Prior', 305, 161, 46, 17, 93), self.hit,
                      ('12:34', 453, 232, 24, 8, 71), ('Note', 305, 251, 34, 12, 95)]
        self.scans = 0
        self.motion = (567, 190, 698, 193)
        self.frames = 0
        self.target_motion = False
        self.sample = lambda frame, n: None
        self.scan_hook = lambda: None
        for top in (159, 227):
            self.frame.paste('#5070a0', (257, top, 293, top+36))
        for _, x, y, w, h, _ in self.words:
            for left in range(x, x+w, 10):
                self.frame.paste('#333333', (left, y, min(left+8, x+w), y+h))
        self.move_hook = self.tint

    @staticmethod
    def measured_tint(frame, cy):
        body = (244, cy-33, 493, cy+34)
        frame.paste(frame.crop(body).point([min(v, 232) for v in range(256)]*3), body)
        for y in range(cy-33, cy+35):
            frame.putpixel((493, y), tuple(v-8 for v in frame.getpixel((493, y))))
        for x in range(244, 493):
            p = (x, cy+34)
            frame.putpixel(p, tuple(v-12-x%2 for v in frame.getpixel(p)))

    def tint(self):
        if self.pos == Sidebar.result:
            self.measured_tint(self.frame, 245)

    def grab(self, **kwargs):
        frame = super().grab(**kwargs)
        self.frames += 1
        if (self.motion and not self.switched) or (self.switched and self.target_motion):
            frame.paste('#111111' if self.frames % 2 else '#eeeeee', self.motion)
        self.sample(frame, self.frames)
        return frame

    def command(self, args, **kwargs):
        if args[0] == 'tesseract' and not self.typed:
            self.scans += 1
            self.assertEqual(args, ['tesseract', 'stdin', 'stdout', '-l', 'chi_sim+eng',
                                    '--psm', '6', 'tsv'])
            with Image.open(io.BytesIO(kwargs['input'])) as im:
                self.assertEqual(im.mode, 'RGB')
                self.assertEqual(im.copy(), self.frame.crop((302, 142, 478, 724)).resize((528, 1746)))
            self.scan_hook()
            rows = ''.join(f'5\t1\t1\t1\t{i}\t1\t{(x-302)*3}\t{round((y-142)*3)}\t'
                           f'{w*3}\t{round(h*3)}\t{conf}\t{text}\n'
                           for i, (text, x, y, w, h, conf) in enumerate(self.words, 1))
            return Mock(stdout=search_tsv()+rows.encode())
        return super().command(args, **kwargs)

    def clock_ocr(self, values):
        self.words[1] = (self.target, 305, 142+257/3, 60, 55/3, 92)
        self.words[2] = self.clipped
        self.clock_calls = []
        readings = iter(values)

        def ocr(im, **kwargs):
            if kwargs.get('lang') != 'eng':
                return self.ocr(im, **kwargs)
            scale = (3, 4)[len(self.clock_calls) % 2]
            self.assertEqual(kwargs['psm'], '7')
            self.assertEqual(im.mode, 'RGB')
            self.assertEqual(im, self.frame.crop((449, 226, 488, 246)).resize((39*scale, 20*scale)))
            self.clock_calls.append((self.scans, scale, kwargs['timeout']))
            return next(readings)
        self.sender._ocr_image = ocr

    def test_clipped_clock_checked_on_each_frame(self):
        self.emoji_source()
        self.clock_ocr(['12:34']*6)
        self.hook = lambda: setattr(self, 'state', self.original.copy())
        self.assertTrue(self.load())
        self.assertEqual(self.clock_calls, [(n, s, 1) for n in (1, 2, 3) for s in (3, 4)])
        self.assertEqual(self.actions, self.direct)

    def test_clipped_clock_hover_disagreement_stops_click(self):
        self.clock_ocr(['12:34']*5 + ['12:35'])
        self.assert_failed('sidebar_hover')
        self.assertEqual(self.moves, [self.result])
        self.assertEqual(self.actions, [])

    def test_clock_ocr_requires_only_one_clipped_word_and_complete_title(self):
        ui = video_ui.VideoUI(self.sender, None, None, self.now+25)
        ui.route = None, video_ui.label(self.chat)
        self.sender._ocr_image = Mock(return_value='12:34')
        for word in [('12:3.', 454, 232, 23, 8, 71), ('12:3.', 448, 232, 30, 8, 71),
                     ('12:3.', 454, 228, 24, 8, 71), ('12:3.', 454, 235, 24, 11, 71),
                     ('12:3.', 454, 232, 24, 12, 71), ('12:3.', 472, 232, 6, 8, 71),
                     *((text, *self.clipped[1:]) for text in
                       ('12:3X', '12.3.', '12:3..', '24:3.', '12:6.', '...', 'Other'))]:
            with self.subTest(word=word):
                self.words = [self.hit, word]
                self.assertEqual(ui.read_sidebar(self.frame), (None, 'extra_word'))
        for extra in [('1', 449, 232, 4, 8, 90), ('X', 370, 228, 8, 18, 90), self.clipped]:
            self.words = [self.hit, self.clipped, extra]
            self.assertEqual(ui.read_sidebar(self.frame), (None, 'extra_word'))
        self.words = [self.hit, self.clipped, ('Demo', 305, 297, 40, 17, 99),
                      ('42', 345, 297, 20, 17, 99)]
        self.assertEqual(ui.read_sidebar(self.frame), (None, 'ambiguous'))
        self.words = [self.hit, ('12:34', *self.clipped[1:])]
        self.assertEqual(ui.read_sidebar(self.frame), ((335, 237, 245), None))
        self.words = [self.hit, self.clipped]
        self.frame.putpixel((370, 235), (0, 0, 0))
        self.assertEqual(ui.read_sidebar(self.frame), (None, 'incomplete'))
        self.sender._ocr_image.assert_not_called()

    def test_clock_requires_matching_valid_time_and_visible_prefix(self):
        ui = video_ui.VideoUI(self.sender, None, None, self.now+25)
        ui.route = None, video_ui.label(self.chat)
        self.words = [self.hit, self.clipped]
        for value in ('', '2:34', '24:34', '12:60', '12:3X', '12:３４', '12:34 X', '11:34'):
            with self.subTest(value=value):
                self.sender._ocr_image = Mock(return_value=value)
                self.assertEqual(ui.read_sidebar(self.frame), (None, 'extra_word'))

    def test_clock_shares_sidebar_and_total_deadlines(self):
        for total, elapsed in [(25, 2.75), (.5, .25)]:
            with self.subTest(total=total):
                ui = video_ui.VideoUI(self.sender, None, None, self.now+total)
                ui.route = None, video_ui.label(self.chat)
                self.words = [self.hit, self.clipped]
                self.scan_hook = lambda: self.wait(elapsed)
                def slow(*args, **kwargs):
                    self.wait(.25)
                    return '12:34'
                self.sender._ocr_image = Mock(side_effect=slow)
                with self.assertRaises(RuntimeError):
                    ui.read_sidebar(self.frame)
                self.assertEqual(self.sender._ocr_image.call_count, 1)
                self.assertEqual(self.sender._ocr_image.call_args.kwargs['timeout'], .25)

    def test_badge_and_fractional_title_bounds(self):
        frame = self.frame.copy()
        frame.paste('white', (299, 224, 449, 249))
        frame.paste('red', (299, 224, 300, 230))
        frame.paste('black', (305, 228, 365, 244))

        def read(im, height=55):
            row = f'5\t1\t1\t1\t1\t1\t9\t257\t180\t{height}\t92\tDemo42\n'
            return video_ui.sidebar_row(im, search_tsv().decode()+row, self.target)

        self.assertEqual(read(frame), ((335, 237, 245), None))
        self.assertEqual(read(frame, 56), (None, 'incomplete'))
        for x in (301, 302, 367, 448):
            with self.subTest(x=x):
                dirty = frame.copy()
                dirty.putpixel((x, 236), (0, 0, 0))
                self.assertEqual(read(dirty), (None, 'incomplete'))

    def test_measured_hover_edges(self):
        for cy, row in [(177, (244, 144, 494, 212)), (245, (244, 212, 494, 280))]:
            hovered = self.frame.copy()
            self.measured_tint(hovered, cy)
            self.assertEqual(video_ui.sidebar_hover(self.frame, hovered, cy), row)

    def test_hover_rejects_edge_discontinuities(self):
        for point, drop in [((493, 245), 9), ((493, 244), -1), ((400, 279), 14),
                            ((401, 279), 11), ((493, 279), 0), ((493, 279), 20)]:
            with self.subTest(point=point, drop=drop):
                hovered = self.frame.copy()
                self.measured_tint(hovered, 245)
                _, g, b = hovered.getpixel(point)
                hovered.putpixel(point, (self.frame.getpixel(point)[0]-drop, g, b))
                with self.assertRaises(RuntimeError):
                    video_ui.sidebar_hover(self.frame, hovered, 245)

    def test_hover_unchanged_border_cannot_hide_a_single_tinted_pixel(self):
        hovered = self.frame.copy()
        self.measured_tint(hovered, 245)
        for edge in [(493, 212, 494, 280), (244, 279, 494, 280)]:
            hovered.paste(self.frame.crop(edge), edge)
        self.assertEqual(video_ui.sidebar_hover(self.frame, hovered, 245), (244, 212, 494, 280))
        hovered.putpixel((493, 245), tuple(v-8 for v in self.frame.getpixel((493, 245))))
        with self.assertRaises(RuntimeError):
            video_ui.sidebar_hover(self.frame, hovered, 245)

    def test_hover_rejects_adjacent_pixels_even_at_tint_colour(self):
        clean = self.frame.copy()
        for point in [(243, 245), (494, 245), (400, 211), (400, 280)]:
            with self.subTest(point=point):
                self.sender._video_attempts.clear()
                self.frame = clean.copy()
                self.move_hook = lambda: (self.tint(), self.frame.putpixel(point, (232,)*3))
                self.assert_failed('sidebar_hover')
                self.assertEqual(self.actions, [])

    def test_hover_failure_logs_only_local_check_line_and_stage(self):
        self.move_hook = lambda: (self.tint(), self.frame.putpixel((493, 245), (0, 0, 0)))
        lines, start = inspect.getsourcelines(video_ui.sidebar_hover)
        line, = [n for n, s in enumerate(lines, start) if 'right.getextrema()' in s]
        with self.assertLogs(video_ui.LOG, 'INFO') as logs:
            self.assertFalse(self.load())
        self.assertEqual([r.getMessage() for r in logs.records],
                         [str(line), 'video navigation failed stage=sidebar_hover'])
        self.assertEqual(logs.records[0].args, (line,))
        self.assertTrue(all(not r.exc_info and not r.stack_info for r in logs.records))
        self.assertEqual(self.actions, [])

    def test_hover_one_pixel_jitter_clicks_original_point(self):
        def jitter():
            if self.scans == 3:
                self.words[1] = (self.target, 305, 227, 60, 18, 90)
        self.scan_hook = jitter
        self.hook = lambda: setattr(self, 'state', self.original.copy())
        self.assertTrue(self.load())
        self.assertEqual(self.scans, 3)
        self.assertEqual(self.moves, [(335, 237)])
        self.assertEqual(self.actions, [('1', (335, 237))])

    def test_jitter_never_relaxes_first_pair_or_full_hit(self):
        clean = self.frame.copy()
        for scan, word in [(2, (self.target, 305, 227, 60, 18, 90)),
                           (3, (self.target, 305, 226, 60, 18, 90)),
                           (3, (self.target, 307, 228, 60, 18, 90)),
                           (3, (self.target, 305, 227, 60, 18, 89)),
                           (3, (self.target+'X', 305, 227, 60, 18, 99)),
                           (3, (self.target, 305, 161, 46, 17, 99))]:
            with self.subTest(scan=scan, word=word):
                self.sender._video_attempts.clear()
                self.scans = 0
                self.moves.clear()
                self.frame = clean.copy()
                self.words = [self.hit]
                def shift():
                    if self.scans == scan:
                        self.words = [word]
                self.scan_hook = shift
                self.assert_failed('sidebar_recheck' if scan == 2 else 'sidebar_hover')
                self.assertEqual(self.moves, [] if scan == 2 else [self.result])
                self.assertEqual(self.actions, [])

    editor = (514, 595, 517, 617)
    on, off = (0, 195, 117), (250, 250, 250)
    sticker = (567, 290, 670, 427)

    def test_sticker_with_editor_blink_and_clipped_clock(self):
        self.emoji_source()
        self.clock_ocr(['12:34']*6)
        self.motion = self.sticker
        before_move = []
        def sample(im, n):
            if not self.moves:
                before_move.append(n)
            if not self.switched:
                im.paste(self.on if n % 2 else self.off, self.editor)
        self.sample = sample
        self.assertTrue(self.load())
        self.assertEqual(before_move, [1, 2, 3, 4])
        self.assertEqual(self.clock_calls, [(n, s, 1) for n in (1, 2, 3) for s in (3, 4)])
        self.assertEqual(self.actions, self.direct+[('1', (665, 230)), ('close', 3)])

    def test_sticker_other_position_can_pause_after_confirmation(self):
        self.motion = None
        def sample(im, n):
            if not self.switched:
                im.paste((20*min(n, 4), 30, 40), (814, 220, 936, 321))
        self.sample = sample
        self.hook = lambda: setattr(self, 'state', self.original.copy())
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.direct)

    def test_sticker_requires_group_to_private_and_visible_hit(self):
        self.motion = self.sticker
        for source, target, header in [(False, False, 'Prior'), (True, True, 'Prior(2)'),
                                       (True, False, 'Prior'), (True, False, 'Prior(0)'),
                                       (True, False, 'Prior(2)')]:
            with self.subTest(source=source, target=target, header=header):
                self.sender._video_attempts.clear()
                self.source['isGroup'], self.chat['isGroup'] = source, target
                self.header = header
                self.words = [] if source and not target and header == 'Prior(2)' else [self.hit]
                self.assertFalse(self.load())
                self.assertEqual((self.moves, self.actions), ([], []))

    def test_sticker_rejects_edges_controls_and_oversize(self):
        for box in [(530, 260, 630, 360), (940, 260, 1040, 360),
                    (600, 180, 700, 280), (600, 460, 700, 560),
                    (600, 260, 760, 360), (600, 260, 700, 420),
                    (600, 260, 620, 360)]:
            with self.subTest(box=box):
                self.sender._video_attempts.clear()
                self.motion = box
                self.assert_failed('source_motion')
                self.assertEqual((self.moves, self.actions), ([], []))
        self.sender._video_attempts.clear()
        self.motion = (0, 0, 1280, 800)
        self.assert_failed('source')  # The pinned header changes first.
        self.assertEqual((self.moves, self.actions), ([], []))

    def test_sticker_needs_consecutive_differences_before_move(self):
        self.motion = self.sticker
        for freeze in (3, 4):
            with self.subTest(freeze=freeze):
                self.sender._video_attempts.clear()
                self.frames = 0
                def sample(im, n):
                    im.paste(self.on if n % 2 else self.off, self.editor)
                    if n == freeze:
                        im.paste('#eeeeee' if n == 3 else '#111111', self.sticker)
                self.sample = sample
                self.assert_failed('sidebar_move')
                self.assertEqual((self.moves, self.actions), ([], []))

    def test_sticker_never_expands_drifts_or_masks_other_changes(self):
        self.motion = self.sticker
        clean = self.frame.copy()
        for fault, point, stage in [
                (2, (30, 50), 'source_motion'), (3, (566, 290), 'sidebar_move'),
                (4, (600, 427), 'sidebar_move'), (3, (515, 600), 'sidebar_move'),
                (4, (510, 113), 'sidebar_move'), (4, (315, 118), 'sidebar_move'),
                (5, (670, 326), 'sidebar_hover'), (5, (310, 233), 'sidebar_hover'),
                (6, (880, 330), 'sidebar_hover'), (7, (566, 350), 'sidebar_click'),
                (7, (30, 50), 'sidebar_click')]:
            with self.subTest(fault=fault, point=point):
                self.sender._video_attempts.clear()
                self.frame, self.frames = clean.copy(), 0
                self.moves.clear()
                def sample(im, n):
                    im.paste(self.on if n % 2 else self.off, self.editor)
                    if n == fault:
                        im.putpixel(point, (1, 2, 3))
                self.sample = sample
                self.assert_failed(stage)
                self.assertEqual(self.moves, [] if fault <= 4 else [self.result])
                self.assertEqual(self.actions, [])

    def test_sticker_rechecks_pointer_during_confirmation(self):
        self.motion = self.sticker
        def sample(im, n):
            if n == 3:
                self.pos = (600, 360)
        self.sample = sample
        self.assert_failed('sidebar_move')
        self.assertEqual((self.moves, self.actions), ([], []))

    def test_sticker_does_not_relax_target_or_play(self):
        self.motion = self.sticker
        self.target_motion = True
        self.assert_failed('cover')
        self.assertEqual(self.actions, self.direct)

    def test_sticker_reappearing_at_play_blocks_click(self):
        self.motion = self.sticker
        def sample(im, n):
            if self.switched and self.pos == (665, 230):
                im.paste('blue', self.sticker)
        self.sample = sample
        self.assert_failed('play')
        self.assertEqual(self.actions, self.direct)

    def test_static_departure_late_editor_blink(self):
        self.motion = None
        self.sample = lambda im, n: im.paste(self.off if n <= 2 or n % 2 == 0 else self.on,
                                             self.editor)
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.direct+[('1', (665, 230)), ('close', 3)])

    def test_first_blink_only_at_final_sidebar_check(self):
        self.motion = None
        self.sample = lambda im, n: im.paste(self.on if n < 6 else self.off, self.editor)
        self.hook = lambda: setattr(self, 'state', self.original.copy())
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.direct)

    def test_editor_blink_rejects_mixed_shifted_or_extra_pixels(self):
        self.motion = None
        for point, colour in [((516, 616), self.off), ((514, 595), (0, 195, 116)),
                              ((517, 595), self.on), ((900, 610), self.on)]:
            with self.subTest(point=point, colour=colour):
                self.sender._video_attempts.clear()
                self.frames = 0
                def sample(im, n):
                    im.paste(self.off if n == 1 else self.on, self.editor)
                    if n > 1:
                        im.putpixel(point, colour)
                self.sample = sample
                self.assert_failed('source_motion')
                self.assertEqual(self.moves, [])

    def test_editor_blink_does_not_allow_search(self):
        self.motion = None
        self.words.remove(self.hit)
        self.sample = lambda im, n: im.paste(self.on if n % 2 else self.off, self.editor)
        self.assert_failed('source_motion')
        self.assertEqual(self.moves, [])

    def test_late_blink_does_not_relax_search_move(self):
        self.motion = None
        self.words.remove(self.hit)
        self.sample = lambda im, n: im.paste(self.off if n <= 2 else self.on, self.editor)
        self.assert_failed('search')
        self.assertEqual(self.moves, [])

    def test_late_editor_change_rechecked_before_click(self):
        self.motion = None
        def sample(im, n):
            im.paste(self.off if n < 6 else self.on, self.editor)
            if n == 6:
                im.putpixel((515, 601), self.off)
        self.sample = sample
        self.assert_failed('sidebar_click')
        self.assertEqual(self.actions, [])

    def test_blink_and_horizontal_animation_update(self):
        def sample(im, n):
            if not self.switched:
                im.paste(self.on if n % 2 else self.off, self.editor)
                if n > 2:
                    x = (5, 10, 6, 8)[n-3]
                    im.paste('blue', (698, 190, 698+x, 193))
        self.sample = sample
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.direct+[('1', (665, 230)), ('close', 3)])

    def test_animation_cannot_walk_or_expand_vertically(self):
        for box in [(698, 190, 709, 193), (567, 193, 698, 194)]:
            with self.subTest(box=box):
                self.sender._video_attempts.clear()
                self.frames = 0
                def sample(im, n):
                    if n == 3:
                        im.paste('blue', (698, 190, 704, 193))
                    if n == 4:
                        im.paste('blue', box)
                self.sample = sample
                self.assert_failed('sidebar_hover')
                self.assertEqual(self.actions, [])

    def test_animation_sweep_stays_below_limit(self):
        first = self.frame
        second = first.copy()
        second.paste('blue', (560, 190, 710, 201))
        departure = video_ui.SidebarDeparture(first, second)
        left = first.copy()
        left.paste('red', (555, 190, 710, 201))
        departure.check(second, left)
        right = first.copy()
        right.paste('red', (560, 190, 715, 201))
        with self.assertRaises(RuntimeError):
            departure.check(second, right)

    def test_blink_never_masks_target_play_change(self):
        self.motion = None
        def sample(im, n):
            im.paste(self.on if n % 2 else self.off, self.editor)
            if self.switched and self.pos == (665, 230):
                im.putpixel((665, 230), (1, 2, 3))
        self.sample = sample
        self.assert_failed('play')
        self.assertEqual(self.actions, self.direct)

    def test_blink_cannot_seed_a_late_animation(self):
        self.motion = None
        def sample(im, n):
            im.paste(self.on if n % 2 else self.off, self.editor)
            if n >= 3:
                im.paste('blue', (567, 190, 698, 193))
        self.sample = sample
        self.assert_failed('sidebar_move')
        self.assertEqual(self.moves, [])

    def test_animated_departure_exact_rgb_hover_and_play(self):
        self.emoji_source()
        with self.assertLogs(video_ui.LOG, 'INFO') as logs:
            self.assertTrue(self.load())
        self.assertEqual(self.scans, 3)
        self.assertEqual(self.moves, [self.result, (665, 230)])
        self.assertEqual(self.actions, self.direct+[('1', (665, 230)), ('close', 3)])
        self.assertEqual([r.getMessage() for r in logs.records],
                         ['video navigation stage=sidebar_selected', 'video navigation stage=verified',
                          'video play click=executed', 'video play player=verified poll=original'])

    def test_static_direct_natural_cache(self):
        self.motion = None
        self.hook = lambda: setattr(self, 'state', self.original.copy())
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.direct)

    def transition(self, *samples, cached=False):
        # Separate OCR output from actual header ink; default to exact target.
        if self.switched:
            # Start each subtest with fresh guards, frames and driver limits.
            self.doCleanups()
            self.setUp()
        self.frame.putpixel((510, 113), (7, 8, 9))
        self.times = []
        def selected():
            self.selected_at = self.now
            if cached:
                self.state = self.original.copy()
        self.hook = selected
        def sample(frame, n):
            if not self.switched:
                return
            index = len(self.times)
            self.times.append(self.now-self.selected_at)
            text, ink = samples[index] if index < len(samples) else (self.target, 'target')
            self.header = text
            if ink == 'prior':
                frame.putpixel((510, 113), (7, 8, 9))
            elif ink == 'blank':
                frame.paste('#fafafa', gui_sender.HEADER_BOX)
        self.sample = sample

    def test_slow_switch_prior_blank_then_two_fresh_target_frames(self):
        self.emoji_source()
        self.transition((self.header, 'prior'), ('', 'blank'), ('  ', 'blank'))
        self.assertTrue(self.load())
        self.assertAlmostEqual(self.times[0], .5)
        self.assertGreater(self.times[3], self.times[0])
        self.assertAlmostEqual(self.times[4]-self.times[3], .6)
        self.assertEqual(self.moves, [self.result, (665, 230)])
        self.assertEqual(self.actions, self.direct+[('1', (665, 230)), ('close', 3)])

    def test_cache_during_switch_still_needs_two_target_frames(self):
        self.transition(('', 'blank'), (self.header, 'prior'), cached=True)
        self.assertTrue(self.load())
        self.assertAlmostEqual(self.times[3]-self.times[2], .6)
        self.assertEqual(self.moves, [self.result])
        self.assertEqual(self.actions, self.direct)

    def test_prior_timeout_never_reselects_or_uses_cache(self):
        self.transition(*[(self.header, 'prior')]*20, cached=True)
        self.assert_failed('header')
        self.assertGreaterEqual(self.times[-1], 1.5)
        self.assertLessEqual(self.now-self.selected_at, 2)
        self.assertEqual(self.moves, [self.result])
        self.assertEqual(self.actions, self.direct)

    def test_switch_limited_by_remaining_total_budget(self):
        self.transition(*[('', 'blank')]*20)
        after_switch = video_ui.VideoUI.after_switch
        def limited(ui, matches):
            ui.deadline = self.now + .81
            return after_switch(ui, matches)
        with patch.object(video_ui.VideoUI, 'after_switch', limited):
            self.assert_failed('header')
        self.assertAlmostEqual(self.now-self.selected_at, .81)
        self.assertEqual(self.actions, self.direct)

    def test_third_party_stops_at_external_match_call(self):
        self.transition((self.header, 'prior'), ('Another', 'target'))
        lines, start = inspect.getsourcelines(video_ui.VideoUI.pin_target)
        line, = [n for n, s in enumerate(lines, start) if 'matches(text)' in s]
        with self.assertLogs(video_ui.LOG, 'INFO') as logs:
            self.assertFalse(self.load())
        self.assertEqual([r.getMessage() for r in logs.records],
                         ['video navigation stage=sidebar_selected', str(line),
                          'video navigation failed stage=header'])
        self.assertTrue(all(not r.exc_info and not r.stack_info for r in logs.records))
        self.assertEqual(len(self.times), 2)
        self.assertEqual(self.now-self.selected_at, self.times[-1])
        self.assertEqual(self.actions, self.direct)

    def test_no_retry_on_drift_or_after_first_target(self):
        prior = (self.header, 'prior')
        target = (self.target, 'target')
        for samples in [(('Prior(3)', 'prior'),), ((self.header, 'target'),),
                        (('', 'target'),), ((self.target, 'prior'),),
                        (prior, ('Demo 42', 'target')), (prior, target, prior),
                        (prior, target, ('', 'blank')), (target, (self.target, 'blank')),
                        (prior, target, target, ('Demo 42', 'target'))]:
            with self.subTest(samples=samples):
                self.transition(*samples)
                self.assert_failed('header')
                self.assertEqual(len(self.times), len(samples))
                self.assertEqual(self.now-self.selected_at, self.times[-1])
                self.assertEqual(self.moves, [self.result])
                self.assertEqual(self.actions, self.direct)

    def test_passive_wait_rechecks_safety_every_round(self):
        prior = (self.header, 'prior')
        faults = {
            'focus': lambda: setattr(self, 'focus', 7),
            'popup': lambda: self.stack.insert(0, 2),
            'geometry': lambda: self.geometry.update({1: '180 60 919 670'}),
            'recall': lambda: self.app._video_recalled.update({('synthetic', '123'): 1}),
            'route': lambda: self.chats.append(dict(self.chat, chatId='extra')),
            'identity': lambda: self.state.update(stem=fixture.B),
            'cache_change': lambda: self.state.update(size=124),
            'cache_loss': lambda: setattr(self, 'state', thumb),
            'disabled': lambda: os.environ.update(WECHAT_VIDEO_NAVIGATE='0'),
        }
        for fault, change in faults.items():
            with self.subTest(fault=fault):
                self.transition(prior, ('', 'blank'), cached=fault.startswith('cache'))
                thumb = self.state
                def wait(seconds):
                    self.wait(seconds)
                    if len(self.times) == 1:
                        self.fault_at = self.now
                        change()
                self.sender.sleep = wait
                self.assert_failed('header')
                self.assertEqual(self.now, self.fault_at)
                self.assertEqual(self.moves, [self.result])
                self.assertEqual(self.actions, self.direct)

    def test_static_miss_retains_search(self):
        self.motion = None
        self.words.remove(self.hit)
        self.result = Navigation.result
        self.hook = lambda: setattr(self, 'state', self.original.copy()) if self.switched else None
        self.assertTrue(self.load())
        self.assertEqual(self.actions, self.selected)
        self.assertEqual(self.scans, 1)

    def test_no_preview_fragment_duplicate_or_low_confidence(self):
        name, x, y, w, h, conf = self.hit
        for words in [[], [(name, x, 251, w, h, conf)], [(name, x, y, w, h, 89)],
                      [(name.lower(), x, y, w, h, conf)], [(name+'X', x, y, w, h, conf)],
                      [('X'+name, x, y, w, h, conf)], [(name, x, y, 133, h, conf)],
                      [(name, x, 704, w, h, conf)], [(name, 324, y, w, h, conf)],
                      [self.hit, (name, x, 161, w, h, 32)],
                      [self.hit, (name, x, 251, w, 12, conf)],
                      [self.hit, ('...', 370, 240, 12, 3, conf)],
                      [self.hit, ('X', 453, 232, 6, 8, conf)],
                      [self.hit, ('Other', 381, y, w, h, conf)],
                      [self.hit, ('Demo', x, 161, 40, h, conf), ('42', 345, 161, 20, h, 86)]]:
            with self.subTest(words=words):
                self.sender._video_attempts.clear()
                self.words = words
                with self.assertLogs(video_ui.LOG, 'INFO') as logs:
                    self.assertFalse(self.load())
                self.assertNotIn(name, str(logs.output))
                self.assertEqual(self.moves, [])
                self.assertEqual(self.actions, [])

    def test_omitted_ink_or_missing_avatar(self):
        clean = self.frame.copy()
        for box, colour in [((299, 229, 303, 244), 'black'), ((370, 243, 379, 246), 'black'),
                            ((255, 221, 295, 268), 'white'), ((255, 152, 295, 199), 'white')]:
            with self.subTest(box=box):
                self.sender._video_attempts.clear()
                self.frame = clean.copy()
                self.frame.paste(colour, box)
                self.assertFalse(self.load())
                self.assertEqual(self.moves, [])

    def test_no_overlay_or_editor_motion(self):
        for box in [(570, 635, 571, 650), (350, 235, 351, 236),
                    (520, 179, 900, 390), (567, 190, 698, 206),
                    (567, 190, 727, 193), (567, 190, 698, 202), (497, 190, 600, 193)]:
            with self.subTest(box=box):
                self.sender._video_attempts.clear()
                self.motion = box
                self.assert_failed('source_motion')
                self.assertEqual(self.moves, [])

    def test_recheck_and_hover_are_terminal_even_if_static(self):
        self.motion = None
        for scan, stage in [(2, 'sidebar_recheck'), (3, 'sidebar_hover')]:
            with self.subTest(scan=scan):
                self.sender._video_attempts.clear()
                self.scans = 0
                self.words = [self.hit]
                self.scan_hook = lambda: self.words.clear() if self.scans == scan else None
                self.assert_failed(stage)
                self.assertEqual(self.actions, [])
                self.assertEqual(self.moves, [] if scan == 2 else [self.result])

    def test_hover_cannot_hide_control_or_message_changes(self):
        clean = self.frame.copy()
        for point in [(315, 118), (300, 188), (310, 233), (403, 259), (750, 420), (532, 112)]:
            with self.subTest(point=point):
                self.sender._video_attempts.clear()
                self.frame = clean.copy()
                self.move_hook = lambda: (self.tint(), self.frame.putpixel(point, (0, 0, 0)))
                self.assert_failed('sidebar_hover')
                self.assertEqual(self.actions, [])

    def test_recall_after_move(self):
        self.move_hook = lambda: self.app._video_recalled.update({('synthetic', '123'): 1})
        self.assert_failed('sidebar_hover')
        self.assertEqual(self.actions, [])

    def test_late_change_after_hover_ocr(self):
        self.scan_hook = lambda: self.frame.putpixel((346, 212), (0, 0, 0)) if self.scans == 3 else None
        self.assert_failed('sidebar_hover')
        self.assertEqual(self.actions, [])

    def test_pointer_wrong_before_click(self):
        self.move_hook = lambda: setattr(self, 'parent', 170)
        self.assert_failed('sidebar_click')
        self.assertEqual(self.actions, [])

    def test_no_direct_group_or_disabled(self):
        self.chat['isGroup'] = True
        self.assert_failed('source_motion')
        self.sender._video_attempts.clear()
        self.chat['isGroup'] = False
        os.environ['WECHAT_VIDEO_NAVIGATE'] = '0'
        self.assert_failed('source')
        self.assertEqual((self.scans, self.moves, self.actions), (0, [], []))

    def test_no_search_or_sensitive_log_on_ocr_failure(self):
        self.motion = None
        lines, start = inspect.getsourcelines(video_ui.VideoUI.read_sidebar)
        line, = [n for n, s in enumerate(lines, start) if 'self.gui._run(' in s]
        for error in (ValueError, TypeError, RuntimeError):
            with self.subTest(error=error):
                self.sender._video_attempts.clear()
                def fail():
                    raise error('synthetic private detail')
                self.scan_hook = fail
                with self.assertLogs(video_ui.LOG, 'INFO') as logs:
                    self.assertFalse(self.load())
                self.assertEqual([r.getMessage() for r in logs.records],
                                 [str(line), 'video navigation failed stage=sidebar'])
                self.assertEqual(logs.records[0].args, (line,))
                self.assertTrue(all(not r.exc_info and not r.stack_info for r in logs.records))
                self.assertEqual((self.moves, self.actions), ([], []))

    def test_focus_lost(self):
        self.move_hook = lambda: setattr(self, 'focus', 7)
        self.assert_failed('sidebar_hover')
        self.assertEqual(self.actions, [])

    def test_popup_after_move(self):
        self.move_hook = lambda: self.stack.insert(0, 2)
        self.assert_failed('sidebar_hover')
        self.assertEqual(self.actions, [])

    def test_probe_changed(self):
        self.move_hook = lambda: self.state.update(stem=fixture.B)
        self.assert_failed('sidebar_hover')
        self.assertEqual(self.actions, [])

    def test_route_prefix_appears_before_click(self):
        self.move_hook = lambda: self.chats.append(dict(self.chat, chatId='extra', chatName='XDemo42'))
        self.assert_failed('sidebar_click')
        self.assertEqual(self.actions, [])

    def test_bad_header_after_click_never_searches_or_accepts_cache(self):
        self.motion = None
        self.target = 'Demo 42'
        self.hook = lambda: setattr(self, 'state', self.original.copy())
        self.assert_failed('header')
        self.assertEqual(self.actions, self.direct)

    def test_no_motion_exception_on_target(self):
        self.target_motion = True
        self.assert_failed('cover')
        self.assertEqual(self.actions, self.direct)


class Probe(unittest.TestCase):
    setUp = fixture.VideoTest.setUp
    put = fixture.VideoTest.put

    def test_conflicting_local_id_or_detail_blocks_desktop(self):
        self.conn.execute(f'INSERT INTO Msg_{fixture.HASH} VALUES(43,?,111,23,?)',
                          (fixture.TS, fixture.packed(fixture.A)))
        self.put(self.video, fixture.A+'_thumb.jpg', jpeg(cover()))
        self.assertIsNone(self.reader.video_probe(fixture.CHAT, '111'))
        self.conn.execute(f'UPDATE Msg_{fixture.HASH} SET local_id=22')
        self.conn.execute('INSERT INTO MessageResourceDetail VALUES(7,1,?)',
                          (fixture.packed(fixture.B+'.mp4', 1),))
        self.assertIsNone(self.reader.video_probe(fixture.CHAT, '111'))

    def test_ambiguous_cover(self):
        self.conn.execute(f'INSERT INTO Msg_{fixture.HASH} VALUES(43,?,111,22,?)',
                          (fixture.TS, fixture.packed(fixture.A)))
        data = jpeg(cover())
        self.put(self.video, fixture.A+'_thumb.jpg', data)
        self.put(self.video, fixture.A+'.jpg', data)
        self.assertIsNone(self.reader.video_probe(fixture.CHAT, '111'))

    def test_exact_probe(self):
        data = jpeg(cover())
        self.put(self.video, fixture.A+'_thumb.jpg', data)
        probe = self.reader.video_probe
        self.assertIsNone(probe(fixture.CHAT, '111'))
        self.conn.execute(f'INSERT INTO Msg_{fixture.HASH} VALUES(43,?,111,22,?)',
                          (fixture.TS, fixture.packed(fixture.A)))
        self.assertEqual(probe(fixture.CHAT, '111')['data'], data)
        for c, s in [('other', '111'), (fixture.CHAT, '222'), (fixture.CHAT, '0')]:
            self.assertIsNone(probe(c, s))
        self.put(self.video, fixture.B+'.mp4')
        self.assertEqual(probe(fixture.CHAT, '111')['variant'], 'video_thumb')
        self.put(self.video)
        self.assertEqual(probe(fixture.CHAT, '111')['variant'], 'video')
        self.conn.execute(f'UPDATE Msg_{fixture.HASH} SET local_type=10000')
        self.assertIsNone(probe(fixture.CHAT, '111'))


if __name__ == '__main__':
    unittest.main()
