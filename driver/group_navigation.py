"""Foreground-only group navigation. No retained conversation or image cache."""
import os
import re
import subprocess

from PIL import Image, ImageChops

if __package__:
    from . import gui_sender as gui, video_ui as ui
else:
    import gui_sender as gui
    import video_ui as ui

require = ui.require
COUNT = re.compile(r'\([1-9][0-9]*\)\Z')
EDITOR = (740, 625)


def _plain(text):
    return gui.EMOJI_CHAR_RE.sub('', gui.normalize_header(text)).casefold()


def _unique(chats, target):
    cid, name, group = target
    require(cid and type(group) is bool and gui.normalize_header(name))
    require([c for c in chats if c[0] == cid] == [target])
    key = _plain(name) if gui.EMOJI_CHAR_RE.search(name) else None
    require(key is None or len(key) >= 2)
    for other, title, kind in chats:
        if other == cid:
            continue
        require(gui.normalize_header(title) != gui.normalize_header(name)
                and not gui._headers_match(title, name, group)
                and not gui._headers_match(name, title, kind))
        if key:
            # A lost emoji, another symbol, or an extra prefix/suffix must
            # never turn a different visible chat into our short group name.
            require(key not in _plain(title))


def _identity(chats, text):
    chat = ui.unique_chat(chats, text, leaving_for_private=True)
    if chat[2]:
        require(COUNT.search(gui._compact_header(text))
                and gui._compact_header(text) != gui._compact_header(chat[1]))
    _unique(chats, chat)
    return chat


def _title_matches(text, name):
    """Use the same one-glyph exception as a counted group header."""
    actual = gui._compact_header(text)
    if not gui._headers_match(actual, name, False):
        return False
    if actual == gui._compact_header(name):
        return True
    try:
        ui.emoji_title(gui._compact_header(name), actual)
        return True
    except (RuntimeError, ValueError):
        return False


def _title_box(cy):
    top = cy - 33
    return 301, top + 10, 439, top + 37


def _ink(frame, cy):
    # Include the gap before the timestamp. Reject clipped lines even if
    # Tesseract happens to discard a trailing glyph or ellipsis.
    l, t, _, b = _title_box(cy)
    strip = frame.crop((l, t, 449, b))
    bg = strip.getpixel((138, 1))
    if min(bg) < 180:
        return None
    delta = ImageChops.difference(strip, Image.new('RGB', strip.size, bg)).convert('L')
    return delta.point([255 if v >= 24 else 0 for v in range(256)]).getbbox()


def _rows(frame):
    # Ignore conversation messages, previews and unread counters. Retain
    # title text, avatar centres and the search control across slow OCR.
    return [(frame.crop((301, cy-23, 449, cy+4)).tobytes(),
             frame.crop((266, cy-24, 280, cy+24)).tobytes())
            for cy in ui.ROW_CENTRES]


def _find(frame, name, read, *, unchanged=()):
    if not ui.avatar_aligned(frame, ui.ROW_CENTRES[0]):
        return None
    hits = []
    for cy in ui.ROW_CENTRES:
        if cy in unchanged:
            continue
        bounds = _ink(frame, cy)
        if not bounds:
            continue
        title = frame.crop(_title_box(cy)).convert('RGB')
        texts = [read(title.resize((title.width*n, title.height*n))) for n in (2, 3)]
        matches = [_title_matches(text, name) for text in texts]
        if not any(matches):
            if any(_plain(name) and _plain(name) in _plain(s) for s in texts):
                # An incomplete single candidate is a miss. It cannot be
                # ignored if another row looks like the target as well.
                hits.append(None)
            continue
        left, top, right, bottom = bounds
        valid = (all(matches) and ui.avatar_aligned(frame, cy)
                 and 0 < left <= 10 and 0 < top < bottom < title.height
                 and right < title.width and bottom-top >= 10)
        hits.append(cy if valid else None)
    require(len(hits) <= 1)
    return hits[0] if hits else None


def _action(action=None):
    if action:
        action()
    return True


class GroupNavigation(ui.VideoUI):
    """One mutex owner's navigation and subsequent delivery checks."""

    def __init__(self, sender, chat_id, name, deadline, *, video=None):
        self.video = video
        super().__init__(sender, None, video.guard if video else _action, deadline)
        self.target = (chat_id, name, True)
        self.searching = False
        self.editor = False

    def verify(self, win, **kwargs):
        windows = super().verify(win, waiting=True)
        require(len(windows) == 1 and win == self.main and win.geometry == ui.MAIN
                and win.title == '微信' and win.pid > 0 and self.remaining() > 0)
        return windows

    def visible_frame(self, frame):
        if self.searching:
            # The search control and dropdown stay fully visible to act().
            frame.paste('white', (540, 145, 1085, 585))
        return frame

    def chats(self):
        return [ui.label(c) for c in self.gui.list_chats()]

    def active(self):
        self.remaining()
        if self.video:
            v = self.video
            require(not self.gui._priority.pending() and not v.owned and
                    os.environ.get('WECHAT_VIDEO_NAVIGATE') == '1' and self.guard())
            v.check_route()
            require(v.probe() == self.state)
        self.remaining()

    def check_route(self):
        chats = self.chats()
        _unique(chats, self.target)
        require(_identity(chats, self.source_header) == self.route[0])
        if self.target_header:
            require(_identity(chats, self.target_header) == self.target)
        self.active()

    def empty(self, frame):
        require(gui._compact_header(self.ocr(frame, ui.SEARCH)) == '搜索')

    def start(self):
        if self.video:
            v = self.video
            self.main, self.cursor, self.pinned = v.main, v.cursor, v.pinned
            self.state = v.probe()
            require(self.state == v.initial or v.original(self.state))
            require(v.confirmed_video is None or v.confirmed_video == self.state)
            self.state = dict(self.state)
        else:
            self.main = self.windows()[int(self.xdo('getactivewindow'))]
            self.cursor = self.mouse()[0]
        self.active()
        first = self.screen(self.main)
        self.source_header = self.ocr(first, gui.HEADER_BOX)
        self.pinned = first.crop(gui.HEADER_BOX).tobytes()
        source = _identity(self.chats(), self.source_header)
        if self.video:
            require(source == v.route[1] and self.source_header == v.target_header
                    and _identity(self.chats(), v.source_header) == self.target)
        self.route = source, self.target
        self.target_header = None
        self.check_route()
        self.gui.sleep(.12)
        second = self.screen(self.main)
        require(self.ocr(second, gui.HEADER_BOX) == self.source_header)
        self.empty(second)
        self.stable(second)
        return second

    def stable(self, frame, point=None):
        self.check_route()
        fresh = self.screen(self.main)
        require(frame.crop(ui.SEARCH) == fresh.crop(ui.SEARCH)
                and _rows(frame) == _rows(fresh))
        if point:
            self.pointer(self.main, point)
        else:
            require(self.mouse()[0] == self.cursor)
        self.verify(self.main)
        return fresh

    def read(self, title):
        if self.video:
            require(not self.gui._priority.pending() and self.guard())
        return self.gui._ocr_image(title, lang='chi_sim', psm='7',
                                   timeout=min(1.5, self.remaining()))

    def locate(self, frame):
        try:
            cy = _find(frame, self.target[1], self.read)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            # Only the read-only OCR pass may fall back to search. Recheck
            # the pinned window and controls even when that pass timed out.
            cy = None
        self.stable(frame)
        return cy

    def click_row(self, frame, cy):
        point = (326, cy-33+24)
        require(self.remaining() > 1)
        require(not self.video or not self.gui._priority.pending())
        require(self.guard(lambda: self.xdo('mousemove', *map(str, point))))
        self.cursor = point
        self.gui.sleep(.16)
        hovered = self.screen(self.main)
        ui.sidebar_hover(frame, hovered, cy)
        require(hovered.crop(ui.SEARCH) == frame.crop(ui.SEARCH))
        unchanged = set()
        for y, old, new in zip(ui.ROW_CENTRES, _rows(frame), _rows(hovered)):
            if y == cy:
                continue
            if old == new:
                unchanged.add(y)
            else:
                ui.sidebar_hover(hovered, frame, y)
        require(self.ocr(hovered, gui.HEADER_BOX) == self.source_header)
        self.empty(hovered)
        require(_find(hovered, self.target[1], self.read, unchanged=unchanged) == cy)
        self.gui.sleep(.09)
        self.stable(hovered, point)
        require(self.remaining() > .8)
        require(not self.video or not self.gui._priority.pending())
        require(self.guard(lambda: self.xdo('click', '1')))
        self.gui.sleep(.42)

    def check_query(self, frame):
        require(gui._compact_header(self.ocr(frame, ui.SEARCH)) ==
                gui._compact_header(self.query))

    def dropdown(self, frame):
        def matched(text):
            title = gui._compact_header(text)
            return _title_matches(COUNT.sub('', title), self.target[1])
        return super().dropdown(frame, match=matched)

    def search_group(self):
        # Search only a bounded literal. A result must match the full group
        # name, including the emoji position, even if the query omits it.
        self.query = gui.EMOJI_CHAR_RE.sub('', self.target[1]).strip()
        require(re.fullmatch(r'[\w .()-]{1,24}', self.query)
                and gui.normalize_header(self.query) not in gui.SECTION_NAMES)
        self.searching = True
        frame = self.screen(self.main)
        self.empty(frame)
        self.search(frame, self.query, self.empty, video=False)
        self.searching = False

    def confirm(self, switched):
        previous, self.pinned = self.pinned, None
        for _ in range(5):
            self.check_route()
            frame = self.screen(self.main)
            text = self.ocr(frame, gui.HEADER_BOX)
            crop = frame.crop(gui.HEADER_BOX)
            if switched and ((crop.tobytes() == previous and text == self.source_header)
                             or (not text.strip() and all(a == b and a >= 180
                                                        for a, b in crop.getextrema()))):
                self.gui.sleep(.16)
                continue
            require((crop.tobytes() != previous) == switched)
            require(_identity(self.chats(), text) == self.target)
            self.target_header, self.pinned = text, crop.tobytes()
            break
        else:
            raise RuntimeError('Unverified group switch')
        self.gui.sleep(.2)
        frame = self.screen(self.main)
        require(self.ocr(frame, gui.HEADER_BOX) == self.target_header)
        self.empty(frame)
        self.search_pixels = frame.crop(ui.SEARCH)
        self.check_delivery()
        return self.target_header

    def navigate_group(self, *, sidebar_only=False):
        try:
            frame = self.start()
            switched = self.route[0] != self.target
            if switched:
                cy = self.locate(frame)
                if cy is not None:
                    self.click_row(frame, cy)
                elif sidebar_only:
                    return None
                else:
                    self.search_group()
            return self.confirm(switched)
        except Exception:
            raise RuntimeError('Cannot verify group navigation') from None

    def check_delivery(self):
        try:
            self.check_route()
            frame = self.screen(self.main)
            require(frame.crop(ui.SEARCH) == self.search_pixels)
            if self.editor:
                self.pointer(self.main, EDITOR)
            else:
                require(self.mouse()[0] == self.cursor)
            self.verify(self.main)
        except Exception:
            raise RuntimeError('Group focus or identity changed') from None

    def focus_editor(self):
        self.check_delivery()
        self.xdo('mousemove', *map(str, EDITOR))
        self.editor = True
        self.check_delivery()
        self.xdo('click', '1')


def restore_group(video):
    """Best effort after a normal outcome, never after failed UI checks."""
    try:
        source, target = video.route
        require(source[2] and not target[2] and video.return_safe and video.pinned
                and video.remaining() > 1.5 and video.guard())
        nav = GroupNavigation(video.gui, *source[:2],
                              min(video.deadline, video.gui.clock()+8), video=video)
        return bool(nav.navigate_group(sidebar_only=True))
    except Exception:
        return False


def _sidebar(sender, chat_id, switch):
    if sender._priority.pending() or not sender._lock.acquire(blocking=False):
        return False
    try:
        chat, = (c for c in sender.list_chats() if c['chatId'] == chat_id)
        require(chat['isGroup'] is True)
        nav = GroupNavigation(sender, chat_id, chat['chatName'], sender.clock()+12)
        if switch:
            return bool(nav.navigate_group(sidebar_only=True))
        return nav.locate(nav.start()) is not None
    except Exception:
        return False
    finally:
        sender._lock.release()


def preflight_group(sender, chat_id):
    """Read-only, no movement, activation, input, clipboard or screenshot files."""
    return _sidebar(sender, chat_id, False)


def switch_group_only(sender, chat_id):
    """Local verification only. No search, typing, editor activation or send."""
    return _sidebar(sender, chat_id, True)
