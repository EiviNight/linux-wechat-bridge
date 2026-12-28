"""Verified foreground X11 controls with opt-in navigation for layout 4.1.13.29."""
import csv
import io
import logging
import os
import re
import unicodedata
from enum import Enum, auto
from typing import NamedTuple

from PIL import Image, ImageChops, ImageEnhance, ImageGrab, ImageStat

if __package__:
    from . import gui_sender as gui
    from .video_locator import locate_video, _grid_scan
else:
    import gui_sender as gui
    from video_locator import locate_video, _grid_scan


MAIN = (180, 60, 920, 670)
HISTORY = (347, 24, 584, 750)
PLAYER_GEOMETRIES = (MAIN, (180, 60, 1024, 670))
SEARCH = (279, 104, 413, 132)
SEARCH_POINT = (345, 118)
MAIN_BOX = (180, 60, 1100, 730)
SIDEBAR = (302, 142, 478, 724)
SOURCE_CARET = (514, 595, 517, 617)
SOURCE_CARET_STATES = {bytes(rgb)*(3*22) for rgb in ((0, 195, 117), (250, 250, 250))}
# Full rows only. Anchor on avatar centres, not on the order of OCR lines.
ROW_CENTRES = range(177, 724-33, 68)
INITIAL_WINDOW_SECONDS = 1.0
SIDEBAR_SWITCH_SECONDS = 2.0
LOG = logging.getLogger('wechat_driver.video')


class Stage(Enum):
    VERIFY = auto()
    SOURCE = auto()
    SOURCE_MOTION = auto()
    SIDEBAR = auto()
    SIDEBAR_RECHECK = auto()
    SIDEBAR_MOVE = auto()
    SIDEBAR_HOVER = auto()
    SIDEBAR_CLICK = auto()
    SEARCH = auto()
    SEARCH_FOCUS = auto()
    QUERY = auto()
    ROW = auto()
    HEADER = auto()
    COVER = auto()
    HISTORY = auto()
    PLAY = auto()
    CLOSE = auto()


class Window(NamedTuple):
    xid: int
    pid: int
    geometry: tuple
    title: str


def require(condition):
    if not condition:
        raise RuntimeError('Unverified video UI')


def label(chat):
    return chat['chatId'], chat['chatName'], chat['isGroup']


def caret_visible(first, frame, bounds, *, top=0):
    x, y, r, b = bounds
    require(r-x <= 3 and 10 <= b-y <= 24 and abs(y+b+2*top-236) <= 6)
    old, new = (ImageStat.Stat(im.crop(bounds).convert('L')).mean[0]
                for im in (first, frame))
    require(min(old, new) < 165 and max(old, new) > 185)
    return new < old


def emoji_title(expected, actual):
    """Require one substituted glyph in place and every literal character."""
    emoji, = gui.EMOJI_CHAR_RE.finditer(expected)
    require(len(emoji[0]) == 1 and unicodedata.category(emoji[0]) == 'So')
    left, right = expected[:emoji.start()], expected[emoji.end():]
    plain = left + right
    require(len(plain) >= 2 and plain.isalnum())
    require(re.fullmatch(re.escape(left) + r'[^()]' + re.escape(right), actual))
    glyph = actual[emoji.start()]
    require(glyph != '\ufffd' and unicodedata.category(glyph)[0] in 'LNPS')
    return plain


def unique_chat(chats, header, *, leaving_for_private=False):
    # Count all fuzzy collisions. Only a departing group can use the exception.
    found, = [c for c in chats if gui._headers_match(header, c[1], c[2])]
    cid, name, group = found
    key = gui.normalize_header(name)
    require(cid and key and type(group) is bool)
    require(sum(c[0] == cid for c in chats) == 1 and
            sum(gui.normalize_header(c[1]) == key for c in chats) == 1)
    expected = gui._compact_header(name)
    if gui._target_header(header, name, group) != expected:
        require(leaving_for_private and group)
        actual = gui._compact_header(header)
        count = re.search(r'\([1-9][0-9]*\)\Z', actual)
        require(count)
        plain = emoji_title(expected, actual[:count.start()])
        require(sum(gui.EMOJI_CHAR_RE.sub('', gui.normalize_header(c[1])) == plain
                    for c in chats) == 1)
    return found


def exact_row(tsv, name, group, *, match=None):
    # Require an actual text line at the selected centre, in the right section.
    left, top, right, bottom = gui.DROPDOWN_BOX
    point = gui.select_dropdown_row(tsv, name, group, origin=(left, top), scale=3)
    require(point and 305 <= point[0] < 480 and top+12 <= point[1] < bottom-12)
    lines = {}
    for row in csv.DictReader(io.StringIO(tsv), delimiter='\t'):
        if row['level'] != '5' or not row['text'].strip():
            continue
        x, y, w, h = (int(row[k]) for k in ('left', 'top', 'width', 'height'))
        require(0 <= x < x+w <= 3*(right-left) and 0 <= y < y+h <= 3*(bottom-top))
        key = tuple(row[k] for k in ('page_num', 'block_num', 'par_num', 'line_num'))
        lines.setdefault(key, []).append((x, y, x+w, y+h, row['text']))
    section = None
    hits = []
    for words in sorted(lines.values(), key=lambda line: min(w[1] for w in line)):
        words.sort()
        heading = gui.normalize_header(''.join(w[4] for w in words)).rstrip(':')
        if heading in gui.SECTION_NAMES or heading.startswith('搜索网络结果'):
            section = heading
            continue
        if section not in ({'群聊'} if group else {'联系人', '最常使用'}):
            continue
        text = [w for w in words if w[0] >= 180]
        title = ''.join(w[4] for w in text)
        if (match(title) if match else
                gui._target_header(title, name, group) == gui._compact_header(name)):
            hits.append((round(left+(text[0][0]+max(w[2] for w in text))/6),
                         round(top+(min(w[1] for w in text)+max(w[3] for w in text))/6)))
    require(hits == [point])
    return point


def avatar_aligned(frame, cy):
    # Middle strip avoids both rounded corners and the unread badge.
    strip = frame.crop((266, cy-24, 280, cy+24))
    bg = Image.new('RGB', strip.size, strip.getpixel((7, 0)))
    ink = ImageChops.difference(strip, bg).convert('L').point(
        [255 if v > 12 else 0 for v in range(256)])
    bounds = ink.getbbox()
    return (bounds is not None and 4 <= bounds[1] <= 8 and 40 <= bounds[3] <= 44
            and ink.histogram()[255] >= 140)


def sidebar_row(frame, tsv, name, *, verify_clock=None):
    # Keep fractional screen coordinates until the final click. OCR line IDs
    # can split a suffix, or merge the time with a name or a nearby preview.
    words = []
    for row in csv.DictReader(io.StringIO(tsv), delimiter='\t', quoting=csv.QUOTE_NONE):
        if row['level'] != '5':
            continue
        x, y, w, h = (int(row[k]) for k in ('left', 'top', 'width', 'height'))
        require(0 <= x < x+w <= 528 and 0 <= y < y+h <= 1746 and None not in row)
        left, top = SIDEBAR[0]+x/3, SIDEBAR[1]+y/3
        words.append((left, top, left+w/3, top+h/3, row['text'], float(row['conf'])))
    key = name.casefold()
    hits = [word for word in words if key in gui._compact_header(word[4]).casefold()]
    if not hits:
        return None, 'absent'
    if len(hits) != 1 or hits[0][4] != name:
        return None, 'ambiguous'
    hit, = hits
    x, y, r, b, _, confidence = hit
    cy = min(ROW_CENTRES, key=lambda c: abs(c-16-y))
    if not 90 <= confidence <= 100:
        return None, 'confidence'
    if not (303 <= x <= 309 and 18 <= r-x <= 125
            and r <= 430 and cy-19 <= y <= cy-13 and 11 <= b-y <= 21
            and b <= cy+3):
        return None, 'geometry'
    if not avatar_aligned(frame, cy):
        return None, 'avatar'
    clipped_prefix = None
    for centre in ROW_CENTRES:
        line = sorted(w for w in words if w[1] < centre+4 and w[3] > centre-21)
        if centre != cy:
            if key in gui._compact_header(''.join(w[4] for w in line)).casefold():
                return None, 'ambiguous'
            continue
        for word in line:
            if word == hit:
                continue
            l, t, right, bottom, text, _ = word
            if not (l >= 449 and cy-16 <= t and bottom <= cy and bottom-t <= 11):
                return None, 'extra_word'
            if re.fullmatch(r'[0-9:：]+', text):
                continue
            # Only the last digit of a single clock touching the crop edge
            # may have turned into punctuation. Defer OCR until all checks pass.
            if (len(line) != 2 or round(3*right) != 3*SIDEBAR[2] or right-l < 18
                    or not re.fullmatch(r'(?:[01][0-9]|2[0-3])[:：][0-5].', text)
                    or unicodedata.category(text[-1]) != 'Po'):
                return None, 'extra_word'
            clipped_prefix = text[:-1].replace('：', ':')

    # Reject ink OCR omitted (prefix, suffix, ellipsis). The whole title
    # must fit, with a blank gap before the small right-aligned clock.
    # The avatar badge reaches x=299. Keep the gutter before the first glyph.
    title = frame.crop((301, cy-21, 449, cy+4))
    bg = title.getpixel((138, 1))
    if min(bg) < 180:
        return None, 'background'
    ink = ImageChops.difference(title, Image.new('RGB', title.size, bg)).convert('L')
    bounds = ink.point([255 if v >= 24 else 0 for v in range(256)]).getbbox()
    expected = (x-301, y-cy+21, r-301, b-cy+21)
    # Compare in integer TSV units: two pixels are exactly six thirds.
    if not bounds or any(abs(3*a-round(3*b)) > 6 for a, b in zip(bounds, expected)):
        return None, 'incomplete'
    if clipped_prefix and (verify_clock is None or not verify_clock(cy, clipped_prefix)):
        return None, 'extra_word'
    return (round((x+r)/2), round((y+b)/2), cy), None


class SidebarDeparture:
    """One source-only comparison policy, discarded after sidebar selection."""
    def __init__(self, first, second, *, allow_block=False):
        blink, diff = self._measure(first, second)
        bounds = diff.crop(MAIN_BOX).getbbox()
        self.changed = blink or bounds is not None
        self.block = bool(allow_block and bounds and bounds[3]-bounds[1] >= 32)
        if self.block:
            # Use the entire display for this exception, including the first
            # pair. Stay clear of the avatar columns, toolbar and scroll bar.
            self.anchor = diff.getbbox()
            x, y, right, bottom = self.anchor
            l, t, r, b = gui.CHAT_MSG_BOX
            require(l+48 <= x and right <= r-48 and t+48 <= y and bottom <= b-48
                    and 32 <= right-x < 160 and 32 <= bottom-y < 160)
        else:
            self.anchor = self._strip(bounds)
        self.span = self.anchor

    @staticmethod
    def _measure(first, second, cy=None):
        diff = ImageChops.difference(first, second)
        if cy is not None:
            diff.paste((0, 0, 0), sidebar_hover(first, second, cy))
        blink = diff.crop(SOURCE_CARET).getbbox() is not None
        if blink:
            # Partial blinks, mixed pixels and near colours are not a caret.
            require({im.crop(SOURCE_CARET).tobytes() for im in (first, second)}
                    == SOURCE_CARET_STATES)
            diff.paste((0, 0, 0), SOURCE_CARET)
        return blink, diff

    @staticmethod
    def _strip(bounds):
        if not bounds:
            return None
        x, y, right, bottom = bounds
        l, t, r, b = gui.CHAT_MSG_BOX
        require(l+8 <= MAIN_BOX[0]+x and MAIN_BOX[0]+right <= r-8 and
                t+8 <= MAIN_BOX[1]+y and MAIN_BOX[1]+bottom <= b-8 and
                right-x < 160 and bottom-y < 12)
        return bounds

    def check(self, first, second, cy=None, *, confirming=False):
        _, diff = self._measure(first, second, cy)
        if self.block:
            bounds = diff.getbbox()
            require(bounds == self.anchor or (not confirming and bounds is None))
            return
        bounds = self._strip(diff.crop(MAIN_BOX).getbbox())
        if bounds is None:
            return
        # Only a strip observed before navigation may move. Bound the full
        # sweep against the original sample, not just the preceding frame.
        require(self.anchor is not None)
        l, t, r, b = self.anchor
        x, y, right, bottom = bounds
        require(l-10 <= x and right <= r+10 and t <= y and bottom <= b)
        left, _, end, _ = self.span
        require(x <= end and right >= left)
        left, end = min(left, x), max(end, right)
        require(end-left < 160)
        self.span = (left, t, end, b)


def sidebar_hover(first, hovered, cy):
    # A light row tint may alter antialiasing, but not replace text or
    # introduce another control. Do not grant a blanket row exemption.
    row = (244, cy-33, 494, cy+35)
    old, new = first.crop(row), hovered.crop(row)
    diff = ImageChops.difference(old, new)
    bounds = diff.getbbox()
    if not bounds:
        return row
    # The two new strips must be a coherent tint, never a free pixel mask.
    # Keep accepting an unchanged border, but not isolated edge changes.
    w, h = old.size
    body = diff.crop((0, 0, w-1, h-1))
    body_bounds = body.getbbox()
    require(body_bounds is not None)
    x, y, r, b = body_bounds
    require(r-x >= 165 and b-y >= 54)
    prior, current = (im.getpixel((195, 18)) for im in (old, new))
    require(min(current) >= 180 and all(0 < p-c <= 45 for p, c in zip(prior, current)))
    # Background darkens uniformly; opaque foreground stays put.
    require(max(hi for _, hi in ImageChops.subtract(new, old).getextrema()) <= 2)
    require(all(hi <= p-c+2 for (_, hi), p, c in zip(body.getextrema(), prior, current)))
    if bounds[2] == w or bounds[3] == h:
        right = diff.crop((w-1, 0, w, h-1))
        bottom = diff.crop((0, h-1, w-1, h))
        require(all(lo == hi == 8 for lo, hi in right.getextrema()))
        require(all(12 <= lo <= hi <= 13 for lo, hi in bottom.getextrema()))
        corner = diff.getpixel((w-1, h-1))
        require(corner == (8, 8, 8) or all(12 <= v <= 13 for v in corner))
    return row


class VideoUI:
    def __init__(self, sender, probe, guard, deadline):
        self.gui, self.probe, self.guard = sender, probe, guard
        self.deadline = deadline
        self.owned = []
        self.transient_ids = set()
        self.route = None
        self.direct = False
        self.pinned = None
        self.results = None
        self.query_views = []
        self.return_safe = False
        self.confirmed_video = None

    def remaining(self):
        remaining = self.deadline-self.gui.clock()
        require(remaining > 0)
        return remaining

    def command(self, *args):
        return self.gui._run(list(args), timeout=min(1, self.remaining()),
                             capture_output=True, text=True).stdout.strip()

    def xdo(self, *args):
        return self.command('xdotool', *args)

    def windows(self):
        windows = {}
        for line in self.command('wmctrl', '-lpG').splitlines():
            fields = line.split(None, 8)
            xid = int(fields[0], 16)
            require(xid > 0 and xid not in windows)
            windows[xid] = Window(xid, int(fields[2]), tuple(map(int, fields[3:7])),
                                  fields[8] if len(fields) == 9 else '')
        return windows

    def verify(self, win, *, waiting=False):
        windows = self.windows()
        require(windows.get(win.xid) == win)
        if self.route:
            require(set(windows.values()) == {self.main, *self.owned, win})
        elif win == self.main and not waiting:
            require(sum(w.pid == win.pid for w in windows.values()) == 1)
        if self.route or waiting:
            require(self.main.pid in self.gui._pids())
            dims = dict(line.split('=', 1) for line in
                        self.xdo('getwindowgeometry', '--shell', str(win.xid)).splitlines())
            require(tuple(int(dims[k]) for k in ('X', 'Y', 'WIDTH', 'HEIGHT')) == win.geometry)
        classes = [line.split()[2] for line in self.command('wmctrl', '-lx').splitlines()
                   if int(line.split()[0], 16) == win.xid]
        require(len(classes) == 1 and classes[0].lower().split('.')[-1] == 'wechat')
        require(int(self.xdo('getwindowpid', str(win.xid))) == win.pid)
        require(self.xdo('getwindowname', str(win.xid)) == win.title)
        if self.route or waiting:
            require(int(self.xdo('getwindowfocus', '-f')) == win.xid)
        require(int(self.xdo('getactivewindow')) == win.xid)
        return windows

    def wait_initial_windows(self, windows, target):
        # Only the initial snapshot can start a wait. Never adopt those XIDs.
        main = self.main
        pending = {w.xid for w in windows.values() if w.pid == main.pid and w != main}
        if not pending:
            return windows
        self.transient_ids.update(pending)
        others = {w for w in windows.values() if w.pid != main.pid}
        deadline = self.deadline
        self.deadline = min(deadline, self.gui.clock() + INITIAL_WINDOW_SECONDS)
        try:
            for attempt in range(11):
                if attempt:
                    self.gui.sleep(min(.1, self.remaining()))
                require(self.remaining() > 0 and self.guard())
                require(unique_chat([label(c) for c in self.gui.list_chats()], target[1]) == target)
                require(self.probe() == self.initial)
                windows = self.verify(main, waiting=True)
                require(self.guard() and self.remaining() > 0)
                require({w for w in windows.values() if w.pid != main.pid} == others)
                extra = {w.xid for w in windows.values() if w.pid == main.pid and w != main}
                require(extra <= pending)
                if not extra:
                    return windows
                pending = extra
            raise RuntimeError('Initial windows did not settle')
        finally:
            self.deadline = deadline

    def screen(self, win):
        self.verify(win)
        frame = ImageGrab.grab(xdisplay=self.gui.env['DISPLAY'])
        require(frame.size == (1280, 800))
        frame = self.visible_frame(frame.convert('RGB'))
        if self.pinned and win == self.main:
            require(frame.crop(gui.HEADER_BOX).tobytes() == self.pinned)
        if self.results is not None:
            # act() checks the dropdown separately, including the hovered row.
            # A blink must not hide activity elsewhere in the main window.
            diff = ImageChops.difference(self.results, frame)
            diff.paste((0, 0, 0), SEARCH)
            diff.paste((0, 0, 0), gui.DROPDOWN_BOX)
            require(diff.crop(MAIN_BOX).getbbox() is None)
            # Admit just one alternate appearance, with the same exact OCR.
            query = frame.crop(SEARCH)
            if query not in self.query_views:
                first, = self.query_views
                bounds = ImageChops.difference(first, query).getbbox()
                caret_visible(first, query, bounds, top=SEARCH[1])
                self.check_query(frame)
                self.query_views.append(query)
        return frame

    def visible_frame(self, frame):
        return frame

    def ocr(self, frame, box):
        crop = frame.crop(box)
        return self.gui._ocr_image(crop.resize((crop.width*2, crop.height*2)),
                                   psm='7', timeout=min(2.5, self.remaining()))

    def active(self):
        # Once a query was entered, finish checking the result before yielding.
        require(self.results is not None or not self.gui._priority.pending())
        require(self.guard() and self.remaining() > 1 and self.probe() == self.initial)

    def check_route(self):
        source, target = self.route
        require(os.environ.get('WECHAT_VIDEO_NAVIGATE') == '1' and self.guard() and self.remaining() > 0)
        chats = [label(c) for c in self.gui.list_chats()]
        require(unique_chat(chats, self.source_header, leaving_for_private=target[2] is False) == source)
        require(unique_chat(chats, self.target_header) == target)
        if self.direct:
            require(self.target_header == target[1] and self.sidebar_unique(chats))

    def sidebar_unique(self, chats):
        cid, name, _ = self.route[1]
        return not any(other != cid and name.casefold() in gui._compact_header(title).casefold()
                       for other, title, _ in chats)

    def original(self, state):
        if not state or state.get('variant') != 'video':
            return False
        if self.route:
            stem = self.initial['stem']
            require(state.get('ok') is True and state.get('kind') == 'video' and
                    state.get('mimeType') == 'video/mp4' and state.get('size', 0) > 0 and
                    state.get('filename') in (stem+'.mp4', stem+'_raw.mp4'))
        return True

    def before_input(self, win, frame, box, point=None, *, caret_off=None, departure=None):
        expected = frame.crop(box).tobytes()
        for attempt in range(7):
            if self.route:
                self.check_route()
            else:
                chats = [label(c) for c in self.gui.list_chats()]
                require(unique_chat(chats, self.target_header) == self.target)
            self.active()
            views = len(self.query_views)
            fresh = self.screen(win)
            if departure is not None:
                # Confirm three consecutive nonempty differences (four
                # frames) before moving. Repeat all guards for the last pair.
                confirming = departure.block and point is None
                departure.check(frame, fresh, confirming=confirming)
                if confirming and attempt == 0:
                    require(self.mouse()[0] == self.cursor)
                    frame = fresh
                    self.gui.sleep(.12)
                    continue
                break
            pixels = fresh.crop(box).tobytes()
            if pixels == caret_off:
                # Wait only for the previously observed, identical on frame.
                self.gui.sleep(.1)
                continue
            require(pixels == expected)
            # OCR of a new caret state may take seconds. Refresh before input.
            if len(self.query_views) == views:
                break
        else:
            raise RuntimeError('Unstable search focus')
        if point:
            self.pointer(win, point)
        else:
            require(self.mouse()[0] == self.cursor)
        self.verify(win)
        require(self.remaining() > 1)
        return fresh

    def check_query(self, frame):
        require(gui._compact_header(self.ocr(frame, SEARCH)) == gui._compact_header(self.route[1][1]))

    def dropdown(self, frame, *, match=None):
        # Same contrast boost and scale as GuiSender._ocr, on the verified
        # frame via stdin, without unbounded commands or temporary files.
        name, group = self.route[1][1:]
        self.check_query(frame)
        crop = frame.crop(gui.DROPDOWN_BOX)
        pixels = crop.get_flattened_data() if hasattr(crop, 'get_flattened_data') else crop.getdata()
        crop.putdata([(min(r, b),)*3 if g-r > 18 and g-b > 8 else (r, g, b)
                      for r, g, b in pixels])
        gray = ImageEnhance.Contrast(crop.convert('L')).enhance(1.6)
        buf = io.BytesIO()
        gray.resize((gray.width*3, gray.height*3),
                    getattr(Image, 'Resampling', Image).LANCZOS).save(buf, format='PNG')
        result = self.gui._run(['tesseract', 'stdin', 'stdout', '-l', 'chi_sim+eng',
                                '--psm', '6', 'tsv'], input=buf.getvalue(),
                               capture_output=True, timeout=min(3, self.remaining()))
        return exact_row(result.stdout.decode('utf-8'), name, group, match=match)

    def focused_search(self):
        # Require a blinking insertion caret inside the empty search field.
        # A click and X11 focus alone cannot distinguish the message editor.
        self.gui.sleep(.2)
        first = self.screen(self.main)
        for _ in range(12):
            self.gui.sleep(.1)
            frame = self.screen(self.main)
            diff = ImageChops.difference(first, frame)
            bounds = diff.getbbox()
            if not bounds:
                continue
            require(SEARCH[0] <= bounds[0] and bounds[2] <= SEARCH_POINT[0]+1 and
                    SEARCH[1] <= bounds[1] and bounds[3] <= SEARCH[3])
            if caret_visible(first, frame, bounds):
                return frame, first.crop(MAIN_BOX).tobytes()
            first = frame
        raise RuntimeError('Unverified search focus')

    def read_sidebar(self, frame):
        buf = io.BytesIO()
        frame.crop(SIDEBAR).resize((528, 1746)).save(buf, format='PNG')
        # Share the original per-frame OCR budget with any clock checks.
        deadline = min(self.deadline, self.gui.clock()+3)
        result = self.gui._run(['tesseract', 'stdin', 'stdout', '-l', 'chi_sim+eng',
                                '--psm', '6', 'tsv'], input=buf.getvalue(),
                               capture_output=True, timeout=min(3, self.remaining()))

        def verify_clock(cy, prefix):
            crop = frame.crop((449, cy-19, 488, cy+1))
            readings = []
            for scale in (3, 4):
                image = crop.resize((crop.width*scale, crop.height*scale))
                remaining = deadline-self.gui.clock()
                require(remaining > 0)
                value = self.gui._ocr_image(image, lang='eng', psm='7', timeout=min(1, remaining))
                require(self.gui.clock() < deadline)
                if not re.fullmatch(prefix + '[0-9]', value):
                    return False
                readings.append(value)
            return readings[0] == readings[1]

        return sidebar_row(frame, result.stdout.decode('utf-8'), self.route[1][1],
                           verify_clock=verify_clock)

    def try_sidebar(self, first, second, chats, departure):
        _, name, group = self.route[1]
        reason = None
        if (group is not False or not re.fullmatch('[A-Za-z0-9]{3,16}', name)
                or gui.CHAT_MSG_BOX != (490, 145, 1085, 585)
                or gui.HEADER_BOX != (500, 102, 920, 136)):
            reason = 'ineligible'
        elif not self.sidebar_unique(chats):
            reason = 'collision'
        elif not avatar_aligned(first, ROW_CENTRES[0]):
            reason = 'anchor'
        if reason:
            if departure.changed:
                LOG.info('video navigation stage=sidebar reason=%s', reason)
            return False
        self.stage = Stage.SIDEBAR
        candidate, reason = self.read_sidebar(first)
        if not candidate:
            LOG.info('video navigation stage=sidebar reason=%s', reason)
            return False

        # Past this point any failure aborts the attempt, including a failed
        # move. Never retry with search after a possible side effect.
        self.direct = True
        self.stage = Stage.SIDEBAR_RECHECK
        x, y, cy = candidate

        def recheck(frame):
            found, reason = self.read_sidebar(frame)
            # Only a full, independently verified hit can jitter on hover.
            # Never replace the original pointer destination with this centre.
            if (self.stage == Stage.SIDEBAR_HOVER and found is not None
                    and found[2] == cy and max(abs(found[0]-x), abs(found[1]-y)) <= 1):
                return
            if found != candidate:
                LOG.info('video navigation stage=sidebar reason=%s', reason or 'shifted')
                raise RuntimeError('Unstable sidebar')
        recheck(second)
        self.stage = Stage.SIDEBAR_MOVE
        self.act(self.main, (x, y), second, MAIN_BOX, sidebar_cy=cy,
                 departure=departure, check=recheck)
        LOG.info('video navigation stage=sidebar_selected')
        self.stage = Stage.HEADER
        return True

    def navigate(self, chat, frame, header_text):
        self.stage = Stage.SOURCE
        require(os.environ.get('WECHAT_VIDEO_NAVIGATE') == '1' and self.remaining() > 5)
        self.active()
        target = label(chat)
        _, name, group = target
        require(re.fullmatch(r'[a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9 \u4e00-\u9fff]{0,23}', name)
                and name == name.strip() and gui.normalize_header(name) not in gui.SECTION_NAMES)
        require(re.fullmatch('[0-9a-fA-F]{32}', self.initial['stem']))
        chats = [label(c) for c in self.gui.list_chats()]
        source = unique_chat(chats, header_text, leaving_for_private=group is False)
        require(source[0] != target[0] and unique_chat(chats, name) == target)
        self.route = source, target
        self.cursor = self.mouse()[0]
        self.source_header, self.target_header = header_text, name
        self.pinned = frame.crop(gui.HEADER_BOX).tobytes()
        second = self.screen(self.main)
        require(self.ocr(second, gui.HEADER_BOX) == header_text)
        self.stage = Stage.SOURCE_MOTION
        # Keep checking for a late blink even if the first two frames match.
        allow_block = (source[2] is True and group is False and
                       re.search(r'\([1-9][0-9]*\)\Z', gui._compact_header(header_text)) is not None)
        departure = SidebarDeparture(frame, second, allow_block=allow_block)

        def empty(screen):
            require(gui._compact_header(self.ocr(screen, SEARCH)) == '搜索')
        self.stage = Stage.SEARCH
        empty(second)
        if self.try_sidebar(frame, second, chats, departure):
            return
        self.stage = Stage.SOURCE_MOTION
        require(not departure.changed)
        self.search(second, name, empty)

    def search(self, second, name, empty, *, video=True):
        self.stage = Stage.SEARCH
        self.act(self.main, SEARCH_POINT, second, MAIN_BOX, hover=SEARCH, check=empty)
        if video:
            LOG.info('video navigation stage=search')
        self.stage = Stage.SEARCH_FOCUS
        focused, off = self.focused_search()
        self.before_input(self.main, focused, MAIN_BOX, SEARCH_POINT, caret_off=off)
        self.stage = Stage.QUERY
        # No focus activation, clipboard, select-all, deletion or submit key.
        # Send one bounded literal query only to the verified main XID.
        require(self.guard(lambda: self.gui._run(
            ['xdotool', 'type', '--window', str(self.main.xid), '--file', '-'],
            input=name.encode('utf-8'), capture_output=True, timeout=min(1, self.remaining()))))
        self.gui.sleep(.75)
        results = self.screen(self.main)
        self.stage = Stage.ROW
        point = self.dropdown(results)
        self.results = results
        self.query_views = [results.crop(SEARCH)]

        def check_row(screen):
            require(self.dropdown(screen) == point)
        self.act(self.main, point, results, gui.DROPDOWN_BOX,
                 hover=(245, point[1]-24, 540, point[1]+24), check=check_row)
        self.results = None
        self.query_views.clear()
        if video:
            LOG.info('video navigation stage=selected')
        self.stage = Stage.HEADER
        self.gui.sleep(.5)

    def pin_target(self, matches):
        prior, self.pinned = self.pinned, None
        cached = None
        # The attempt cap also bounds a stalled clock. Search gets one sample.
        for attempt in range(9 if self.direct else 1):
            if self.direct:
                self.gui.sleep(min(.2 if attempt else .5, self.remaining()))
            first = self.screen(self.main)
            crop = first.crop(gui.HEADER_BOX)
            pixels = crop.tobytes()
            text = self.ocr(first, gui.HEADER_BOX)
            # Never treat an OCR miss over visible ink as a blank transition.
            pending = self.direct and (
                (pixels == prior and text == self.source_header) or
                (isinstance(text, str) and not text.strip() and
                 all(lo == hi and lo >= 180 for lo, hi in crop.getextrema())))
            if not pending:
                require(matches(text) is True)
                require(pixels != prior)
                self.target_header = text
                self.pinned = pixels
            # During a transition check_route still sees the intended name.
            self.check_route()
            state = self.probe()
            require(state == self.initial or self.original(state))
            require(cached is None or state == cached)
            if self.direct:
                self.verify(self.main)
                require(self.guard() and self.remaining() > 0)
            if not pending:
                return dict(state)
            if state != self.initial:
                cached = dict(state)
        raise RuntimeError('Sidebar switch timed out')

    def after_switch(self, matches):
        deadline = self.deadline
        if self.direct:
            # Bound X11 and OCR timeouts as well as passive sleeps.
            self.deadline = min(deadline, self.gui.clock() + SIDEBAR_SWITCH_SECONDS)
        try:
            state = self.pin_target(matches)
        finally:
            self.deadline = deadline
        require(self.remaining() > .6)
        self.gui.sleep(.6)
        second = self.screen(self.main)
        require(self.ocr(second, gui.HEADER_BOX) == self.target_header)
        self.check_route()
        current = self.probe()
        if self.original(current):
            current = dict(current)
            if current != state:
                require(state == self.initial and self.remaining() > .35)
                self.gui.sleep(.35)
                self.check_route()
                require(self.probe() == current)
            self.screen(self.main)
            require(self.guard() and self.remaining() > 0)
            self.confirmed_video = current
            LOG.info('video navigation stage=cached')
            return None
        require(current == state == self.initial)
        LOG.info('video navigation stage=verified')
        return second

    def mouse(self):
        pos = dict(line.split('=', 1) for line in self.xdo('getmouselocation', '--shell').splitlines())
        return (int(pos['X']), int(pos['Y'])), int(pos['WINDOW'], 0)

    def pointer(self, win, point):
        here, under = self.mouse()
        require(here == point)
        if under != win.xid:
            tree = self.command('xwininfo', '-id', str(win.xid), '-tree')
            root = int(re.search(r'Root window id: (0x[\da-fA-F]+)', tree)[1], 16)
            parent = int(re.search(r'Parent window id: (0x[\da-fA-F]+)', tree)[1], 16)
            require(under > 0 and under == parent and parent != root)

    def act(self, win, point, frame, box, *, scroll=False, hover=None, check=None,
            sidebar_cy=None, departure=None):
        # Compare actual visible pixels after pointer placement. Never click a
        # saved point across a focus, animation, hover or scroll change.
        x, y = point
        require(box[0] <= x < box[2] and box[1] <= y < box[3])
        if departure is not None or sidebar_cy is not None:
            require(departure is not None and self.direct and self.stage == Stage.SIDEBAR_MOVE
                    and sidebar_cy in ROW_CENTRES
                    and box == MAIN_BOX and win == self.main and not scroll and not hover)
        self.verify(win)
        fresh = self.before_input(win, frame, box, departure=departure)
        if departure is not None and departure.block:
            frame = fresh
        require(self.guard(lambda: self.xdo('mousemove', str(x), str(y))))
        self.cursor = point
        if sidebar_cy is not None:
            self.stage = Stage.SIDEBAR_HOVER
        self.gui.sleep(.16)
        hovered = self.screen(win)
        if sidebar_cy is not None:
            departure.check(frame, hovered, sidebar_cy)
            check(hovered)
        elif hover:
            # Only the verified control may change appearance on hover.
            diff = ImageChops.difference(hovered, frame)
            diff.paste((0, 0, 0), hover)
            require(diff.crop(box).getbbox() is None)
            check(hovered)
        else:
            require(frame.crop(box).tobytes() == hovered.crop(box).tobytes())
        self.gui.sleep(.09)
        self.active()
        current = self.screen(win)
        if sidebar_cy is not None:
            departure.check(hovered, current)
            self.stage = Stage.SIDEBAR_CLICK
        else:
            require(hovered.crop(box).tobytes() == current.crop(box).tobytes())
        before = self.windows()
        require({w for w in before.values() if w.pid == self.main.pid} == {self.main, *self.owned})
        self.verify(win)
        self.pointer(win, point)
        self.before_input(win, current, box, point, departure=departure)
        click = ('click', '--repeat', '6', '--delay', '65', '5') if scroll else ('click', '1')
        require(self.guard(lambda: self.xdo(*click)))
        return before

    def child(self, before, geometries, title, *, settle=False):
        previous = None
        for _ in range(9):
            self.gui.sleep(.12)
            now = self.windows()
            new = now.keys()-before.keys()
            if not new:
                require(previous is None)
                continue
            require(len(new) == 1 and new.isdisjoint(self.transient_ids))
            win = now[next(iter(new))]
            require(win.pid == self.main.pid and title(win.title))
            if settle:
                # The player can resize just after mapping. Track the same XID.
                require(previous is None or previous.xid == win.xid)
                if win != previous or win.geometry not in geometries:
                    previous = win
                    continue
            else:
                require(win.geometry in geometries)
            self.verify(win)
            self.owned.append(win)
            return win
        require(previous is None)
        return None

    def close_owned(self):
        # A close request is addressed only to the exact new window. Never
        # send Escape to the foreground or close a pre-existing window.
        while self.owned:
            win = self.owned.pop()
            if win.xid not in self.windows():
                continue
            if self.route:
                self.check_route()
            state = self.probe()
            require(state == self.initial or self.original(state))
            self.verify(win)
            require(self.guard(lambda: self.command('wmctrl', '-i', '-c', hex(win.xid))))
            for _ in range(5):
                self.gui.sleep(.18)
                if win.xid not in self.windows():
                    break
            else:
                raise RuntimeError('Video window did not close')

    def play(self, win, point, frame, box, **checks):
        self.stage = Stage.PLAY
        before = self.act(win, point, frame, box, **checks)
        LOG.info('video play click=executed')
        player, poll = 'unverified', 'interrupted'
        try:
            child = self.child(before, PLAYER_GEOMETRIES, lambda t: t == '图片和视频', settle=True)
            player = 'verified' if child else 'none'
            last = None
            thumb_only = True
            for _ in range(12):
                if self.gui._priority.pending():
                    break
                if self.return_safe:
                    self.verify(child or win)
                    if self.mouse()[0] != self.cursor:
                        self.return_safe = False
                if self.remaining() < 1.5 or not self.guard():
                    self.return_safe = False
                    break
                state = self.probe()
                if not state:
                    self.return_safe = False
                    break
                if self.original(state):
                    thumb_only = False
                    if state == last:
                        ready = self.guard() and self.remaining() > 0
                        if not ready:
                            self.return_safe = False
                        if ready:
                            self.confirmed_video = dict(state)
                            poll = 'original'
                        return ready
                    last = state
                elif state != self.initial:
                    self.return_safe = False
                    poll = 'changed'
                    break
                else:
                    last = None
                self.gui.sleep(.35)
            else:
                poll = 'thumb_only' if thumb_only else 'changed'
                if not thumb_only:
                    self.return_safe = False
            return False
        finally:
            LOG.info('video play player=%s poll=%s', player, poll)

    def history(self, chat, frame, check_header):
        self.stage = Stage.HISTORY
        # This toolbar position is valid only on the verified main geometry.
        # Check for a small, isolated dark glyph centred at the measured point.
        def check_icon(screen):
            glyph = screen.crop((963, 104, 991, 132)).convert('L').point(
                [255 if v < 145 else 0 for v in range(256)])
            left, top, right, bottom = glyph.getbbox()
            require(12 <= right-left <= 24 and 12 <= bottom-top <= 24 and
                    abs(left+right-28) <= 5 and abs(top+bottom-28) <= 5)
            check_header(screen)
        check_icon(frame)
        before = self.act(self.main, (977, 118), frame, (500, 102, 1001, 136),
                          hover=(963, 103, 1001, 134), check=check_icon)
        pattern = '"' + re.escape(chat['chatName']) + '"的聊天记录'
        if chat['isGroup']:
            pattern += r'\([1-9][0-9]*\)'
        win = self.child(before, (HISTORY,), re.compile(pattern).fullmatch)
        require(win)
        tab = (422, 132, 511, 164)
        def check_tab(screen):
            require(''.join(self.ocr(screen, tab).split()) == '图片与视频')
        first = self.screen(win)
        check_tab(first)
        self.act(win, (465, 146), first, (350, 128, 920, 167),
                 hover=(419, 128, 515, 167), check=check_tab)
        box = (347, 24, 931, 774)
        grid = (365, 194, 914, 774)
        previous = None
        self.stage = Stage.COVER
        for page in range(10):
            self.gui.sleep(.6 if page == 0 else .52)
            first = self.screen(win)
            check_tab(first)
            pixels = first.crop(grid).tobytes()
            require(pixels != previous)
            point, clean = _grid_scan(first.crop(box), self.cover)
            second = self.screen(win)
            require(second.crop(grid).tobytes() == pixels)
            require(_grid_scan(second.crop(box), self.cover) == (point, clean))
            if point:
                x, y = 347+point[0], 24+point[1]
                cell = (x-62, y-62, x+63, y+63)
                def recheck(screen):
                    # Allow a uniform dark hover overlay on this one cell.
                    # Recover the observed pixels, then repeat the full scan,
                    # including the badge, neighbours and exact coordinates.
                    old = second.crop(cell)
                    new = screen.crop(cell)
                    gain = sum(ImageStat.Stat(old).mean)/sum(ImageStat.Stat(new).mean)
                    require(.99 <= gain <= 1.65)
                    lut = [min(255, max(0, round(v*gain))) for v in range(256)]
                    corrected = new.point(lut*3)
                    diff = ImageStat.Stat(ImageChops.difference(old, corrected))
                    require(max(diff.mean) <= 4 and max(diff.rms) <= 12)
                    copy = screen.copy()
                    copy.paste(corrected, cell)
                    require(_grid_scan(copy.crop(box), self.cover) == (point, False))
                return self.play(win, (x, y), second, grid, hover=cell, check=recheck)
            if not clean or page == 9 or self.remaining() < 4:
                return False
            previous = pixels
            # Keep the pointer in the blank margin beside the fourth column.
            self.act(win, (904, 463), second, grid, scroll=True)
        return False

    def run(self, chat, matches, header, messages):
        self.stage = Stage.VERIFY
        ready = False
        try:
            ready = self._run(chat, matches, header, messages)
            if self.return_safe and not self.gui._priority.pending():
                if __package__:
                    from .group_navigation import restore_group
                else:
                    from group_navigation import restore_group
                restore_group(self)
                ready = ready and self.guard() and self.gui.clock() < self.deadline
            return ready
        except Exception as exc:
            # Last local raise/call site, even when the callee is external.
            tb = exc.__traceback__
            line = None
            while tb:
                if (tb.tb_frame.f_globals is globals() and
                        tb.tb_frame.f_code is not require.__code__):
                    line = tb.tb_lineno
                tb = tb.tb_next
            if line is not None:
                LOG.info('%d', line)
            raise
        finally:
            if not ready:
                LOG.info('video navigation failed stage=%s', self.stage.name.lower())

    def _run(self, chat, matches, header, messages):
        chat = dict(chat)
        self.stage = Stage.COVER
        self.initial = self.probe()
        if not self.initial or self.initial['variant'] != 'video_thumb':
            return False
        self.initial = dict(self.initial)
        with Image.open(io.BytesIO(self.initial['data']), formats=['JPEG']) as image:
            require(40 <= min(image.size) and image.width*image.height <= 4000000)
            self.cover = image.convert('RGB')
        self.stage = Stage.VERIFY
        windows = self.windows()
        self.main = main = windows[int(self.xdo('getactivewindow'))]
        require(main.geometry == MAIN and main.title == '微信' and main.pid in self.gui._pids())
        windows = self.wait_initial_windows(windows, label(chat))
        frame = self.screen(main)
        self.stage = Stage.HEADER
        header_text = self.ocr(frame, header)
        try:
            strict = matches(header_text)
        except ValueError:
            require(len(windows) == 1 and header == gui.HEADER_BOX and messages == gui.CHAT_MSG_BOX)
            self.navigate(chat, frame, header_text)
            frame = self.after_switch(matches)
            # Only a completed, double-verified group -> private transition.
            self.return_safe = self.route[0][2] and not self.route[1][2]
            if frame is None:
                return True
            strict = True
        if not self.route:
            # A fuzzy target must not even open history. Only the source of
            # an authorized switch may use the one-glyph OCR exception.
            require(strict is True)
            self.target = label(chat)
            self.target_header = header_text
            self.cursor = self.mouse()[0]
            self.pinned = frame.crop(header).tobytes()
            require(unique_chat([label(c) for c in self.gui.list_chats()], header_text) == self.target)
        self.stage = Stage.COVER
        point = locate_video(frame.crop(messages), self.cover) if strict else None
        self.stage = Stage.HEADER
        def check_header(screen):
            text = self.ocr(screen, header)
            require(matches(text) == strict)
            require(not self.direct or text == self.target_header)
        second = self.screen(main)
        check_header(second)
        require(frame.crop(header).tobytes() == second.crop(header).tobytes())
        self.stage = Stage.COVER
        require(frame.crop(messages).tobytes() == second.crop(messages).tobytes())
        require(not strict or locate_video(second.crop(messages), self.cover) == point)
        try:
            if point:
                x, y = point
                return self.play(main, (messages[0]+x, messages[1]+y), second,
                                 (messages[0], header[1], messages[2], messages[3]))
            if os.environ.get('WECHAT_VIDEO_HISTORY') == '1':
                return self.history(chat, second, check_header)
            return False
        finally:
            try:
                self.close_owned()
            except Exception:
                self.stage = Stage.CLOSE
                raise
