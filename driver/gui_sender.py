"""Serialized X11 sending with exact OCR target verification.

Runtime dependencies: Pillow, wmctrl, xdotool, tesseract with chi_sim and eng,
and xclip (plus optional xsel). Run with access to the authorized user's X11 session.
"""
from __future__ import annotations

import csv
import io
import logging
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import unicodedata
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

if __package__:
    from .gui_priority import GuiPriority
else:
    from gui_priority import GuiPriority

LOG = logging.getLogger('wechat_driver.gui')
_BJ_TZ = timezone(timedelta(hours=8))

WINDOW_X, WINDOW_Y, WINDOW_W, WINDOW_H = 180, 60, 920, 670
HEADER_BOX = (500, 102, 920, 136)
DROPDOWN_BOX = (245, 134, 540, 690)
CHAT_MSG_BOX = (490, 145, 1085, 585)
TRANSFER_MODAL_TEXT_BOX = (655, 240, 935, 530)
TRANSFER_MODAL_BTN_BOX = (620, 420, 960, 650)
TRANSFER_MODAL_CLOSE_POS = (916, 181)
STICKER_STAGE_DIR = Path(tempfile.gettempdir()) / 'wechat-bridge-stickers'
FILE_STAGE_DIR = Path(tempfile.gettempdir()) / 'wechat-bridge-files'
STICKER_MAX_BYTES = 1024 * 1024
FILE_MAX_BYTES = 50 * 1024 * 1024
SECTION_NAMES = {'群聊', '联系人', '最常使用', '功能', '搜索网络结果',
                 '搜索网络', '网络搜索', '聊天记录', '公众号', '小程序',
                 '文件', '收藏', '服务', '更多搜索结果'}


EMOJI_CHAR_RE = re.compile(
    r'[\U0001F000-\U0001FAFF\U00002600-\U000027BF\U0000FE0E\U0000FE0F\U0000200D]+'
)


_MEMBER_COUNT_RE = re.compile(r'\(\d+\)\Z')


def _compact_header(text: str) -> str:
    return ''.join(unicodedata.normalize('NFKC', text).split())


def normalize_header(text: str) -> str:
    return _MEMBER_COUNT_RE.sub('', _compact_header(text))


def _target_header(actual: str, expected: str, is_group: bool) -> str:
    act = _compact_header(actual)
    if is_group and not _MEMBER_COUNT_RE.search(_compact_header(expected)):
        act = _MEMBER_COUNT_RE.sub('', act)
    return act


def _headers_match(actual: str, expected: str, is_group: bool) -> bool:
    exp = _compact_header(expected)
    act = _target_header(actual, expected, is_group)
    if not exp or not act:
        return False
    if act == exp:
        return True
    parts = EMOJI_CHAR_RE.split(exp)
    if len(parts) == 1 or len(''.join(parts)) < 2:
        return False
    # Tesseract chi_sim can OCR an emoji as 0-2 symbols/spaces or 1 misread glyph (e.g. 🌟 -> 办).
    # Track possible offsets without allowing multi-character word drift.
    if not act.startswith(parts[0]):
        return False
    offsets = {len(parts[0])}
    for literal in parts[1:]:
        next_offsets = set()
        for start in offsets:
            for pos in range(start, min(start + 2, len(act)) + 1):
                if act.startswith(literal, pos):
                    next_offsets.add(pos + len(literal))
                if pos == len(act):
                    break
                char = act[pos]
                is_sym = char.isspace() or unicodedata.category(char)[0] in ('P', 'S')
                if not is_sym:
                    # Allow at most 1 misread OCR glyph for an emoji run, never 2+ non-symbol chars.
                    if pos == start:
                        next_pos = pos + 1
                        if act.startswith(literal, next_pos):
                            next_offsets.add(next_pos + len(literal))
                    break
        if not next_offsets:
            return False
        offsets = next_offsets
    return len(act) in offsets


def headers_match(actual: str, expected: str) -> bool:
    return _headers_match(actual, expected, True)


def select_dropdown_row(tsv: str, chat_name: str, is_group: bool,
                        origin: tuple[int, int] = (245, 134),
                        scale: float = 2.0) -> tuple[int, int] | None:
    """Return a unique exact match only inside an allowed result section."""
    lines: dict[tuple[str, ...], list[tuple[int, int, int, int, str]]] = {}
    for row in csv.DictReader(io.StringIO(tsv), delimiter='\t'):
        if row.get('level') != '5' or not (row.get('text') or '').strip():
            continue
        try:
            box = tuple(int(row[name]) for name in ('left', 'top', 'width', 'height'))
            if box[2] <= 0 or box[3] <= 0:
                continue
            key = tuple(row[name] for name in ('page_num', 'block_num', 'par_num', 'line_num'))
            lines.setdefault(key, []).append((*box, row['text']))
        except (ValueError, KeyError, TypeError):
            continue
    ordered = sorted(lines.values(), key=lambda words: (min(word[1] for word in words),
                                                       min(word[0] for word in words)))
    allowed = {'群聊'} if is_group else {'联系人', '最常使用', '功能'}
    section = None
    matches = []
    avatar_cutoff = round(60 * scale)
    for words in ordered:
        words.sort(key=lambda word: word[0])
        label = _compact_header(''.join(word[4] for word in words))
        section_label = normalize_header(label).rstrip(':：')
        if section_label in SECTION_NAMES or section_label.startswith('搜索网络结果'):
            section = section_label
            continue
        if section not in allowed:
            continue
        text_words = [word for word in words if word[0] >= avatar_cutoff]
        text_label = _compact_header(''.join(word[4] for word in text_words)) if text_words else ''
        matched_words = None
        if _headers_match(label, chat_name, is_group):
            matched_words = words
        elif text_label and _headers_match(text_label, chat_name, is_group):
            matched_words = text_words
        if matched_words is None:
            continue
        left = min(word[0] for word in matched_words)
        top = min(word[1] for word in matched_words)
        right = max(word[0] + word[2] for word in matched_words)
        bottom = max(word[1] + word[3] for word in matched_words)
        pos = (round(origin[0] + (left + right) / (2 * scale)),
               round(origin[1] + (top + bottom) / (2 * scale)))
        matches.append(pos)
    return matches[0] if len(matches) == 1 else None


def _is_pending_transfer_orange(r: int, g: int, b: int) -> bool:
    return r >= 225 and 125 <= g <= 185 and b <= 90


def _is_claim_button_green(r: int, g: int, b: int) -> bool:
    return r <= 45 and g >= 165 and 70 <= b <= 145


def find_pending_transfer_cards(image) -> list[tuple[int, int, int, int]]:
    """Locate incoming (left-side) bright-orange pending transfer cards sorted bottom-to-top."""
    rgb = image.convert('RGB')
    x_min, y_min, x_max, y_max = CHAT_MSG_BOX
    w, h = rgb.size
    x_max = min(x_max, w)
    y_max = min(y_max, h)
    px = rgb.load()
    row_spans: list[tuple[int, int, int, int]] = []
    for y in range(y_min, y_max):
        first_x = -1
        last_x = -1
        count = 0
        for x in range(x_min, x_max):
            r, g, b = px[x, y]
            if _is_pending_transfer_orange(r, g, b):
                if first_x < 0:
                    first_x = x
                last_x = x
                count += 1
        if count >= 140:
            row_spans.append((y, first_x, last_x, count))
    if not row_spans:
        return []
    bands: list[list[tuple[int, int, int, int]]] = [[row_spans[0]]]
    for item in row_spans[1:]:
        if item[0] - bands[-1][-1][0] <= 4:
            bands[-1].append(item)
        else:
            bands.append([item])
    cards: list[tuple[int, int, int, int]] = []
    for band in bands:
        y0 = band[0][0]
        y1 = band[-1][0]
        x0 = min(item[1] for item in band)
        x1 = max(item[2] for item in band)
        bw = x1 - x0 + 1
        bh = y1 - y0 + 1
        total_px = sum(item[3] for item in band)
        # Strictly incoming left-aligned transfer bubble (never right-aligned outgoing self bubble).
        if not (180 <= bw <= 320 and 65 <= bh <= 125 and x0 < 660):
            continue
        if total_px / (bw * bh) < 0.50:
            continue
        cards.append((x0, y0, x1, y1))
    cards.sort(key=lambda box: box[3], reverse=True)
    return cards


def find_claim_green_button(image) -> tuple[int, int, int, int] | None:
    """Locate the centered green '收款' button inside the WeChat transfer modal."""
    rgb = image.convert('RGB')
    x_min, y_min, x_max, y_max = TRANSFER_MODAL_BTN_BOX
    w, h = rgb.size
    x_max = min(x_max, w)
    y_max = min(y_max, h)
    px = rgb.load()
    min_x, min_y = x_max, y_max
    max_x, max_y = -1, -1
    count = 0
    for y in range(y_min, y_max):
        for x in range(x_min, x_max):
            r, g, b = px[x, y]
            if _is_claim_button_green(r, g, b):
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y
                count += 1
    if count < 1200 or max_x <= min_x or max_y <= min_y:
        return None
    bw = max_x - min_x + 1
    bh = max_y - min_y + 1
    if not (90 <= bw <= 220 and 22 <= bh <= 55):
        return None
    if count / (bw * bh) < 0.60:
        return None
    return (min_x, min_y, max_x, max_y)


_STRICT_AMOUNT_RE = re.compile(
    r'^\s*(?:[￥¥]\s*)?((?:0|[1-9][0-9]{0,2}(?:,[0-9]{3})+|[1-9][0-9]*)(?:\.[0-9]{1,2})?)\s*$'
)


def _normalize_amount_str(amount: str) -> str:
    m = _STRICT_AMOUNT_RE.match(str(amount or ''))
    if not m:
        return ''
    digits = m.group(1).replace(',', '')
    if '.' not in digits:
        whole, frac = digits, '00'
    else:
        whole, frac = digits.split('.', 1)
        frac = frac.ljust(2, '0')
    cents = int(whole) * 100 + int(frac)
    if cents <= 0:
        return ''
    return f'{int(whole)}.{frac}'


def _ocr_amount_matches(ocr_text: str, expected_amount: str) -> bool:
    norm = _normalize_amount_str(expected_amount)
    if not norm:
        return False
    # Preserve line breaks so '1.00\n2026...' is never glued into '1.002026...'.
    compact = re.sub(r'[ \t\r]+', '', unicodedata.normalize('NFKC', ocr_text or '')).replace(',', '')
    whole, frac = norm.split('.', 1)
    pattern = rf'(?<!\d){re.escape(whole)}\.{re.escape(frac)}(?!\d)'
    return bool(re.search(pattern, compact))


def _ocr_timestamp_matches(modal_ocr: str, begin_transfer_time: int) -> bool:
    """Verify modal '转账时间' matches DB beginTransferTime (HH:MM:SS in Beijing Time)."""
    if not begin_transfer_time or begin_transfer_time <= 0:
        return False
    dt = datetime.fromtimestamp(begin_transfer_time, tz=_BJ_TZ)
    expected_hms = dt.strftime('%H:%M:%S')
    compact = re.sub(r'\s+', '', unicodedata.normalize('NFKC', modal_ocr or ''))
    return expected_hms in compact


def is_transfer_modal_visible(image) -> bool:
    """Detect whether the centered WeChat transfer popup modal is currently on screen."""
    rgb = image.convert('RGB')
    w, h = rgb.size
    if w < 950 or h < 660:
        return False
    px = rgb.load()

    def _has_vertical_border(x_range: range) -> bool:
        for x in x_range:
            hits = 0
            for y in range(200, 620):
                r, g, b = px[x, y]
                if 200 <= r <= 238 and abs(r - g) <= 4 and abs(g - b) <= 4:
                    hits += 1
            if hits >= 320:
                return True
        return False

    return _has_vertical_border(range(648, 655)) and _has_vertical_border(range(938, 945))


_TRANSFER_REJECT_RE = re.compile(r'已收|已被领|已退|对方|转给|转账给|过期')


def verify_transfer_card_ocr(card_ocr: str, expected_amount: str) -> bool:
    compact = _compact_header(card_ocr or '')
    if not compact or _TRANSFER_REJECT_RE.search(compact):
        return False
    if '待你收' not in compact and '请收' not in compact:
        return False
    return _ocr_amount_matches(card_ocr, expected_amount)


def verify_transfer_modal_ocr(modal_ocr: str, btn_ocr: str, expected_amount: str,
                              begin_transfer_time: int = 0) -> bool:
    compact_modal = _compact_header(modal_ocr or '')
    compact_btn = _compact_header(btn_ocr or '')
    if not compact_modal or _TRANSFER_REJECT_RE.search(compact_modal):
        return False
    if '待你收款' not in compact_modal:
        return False
    if not _ocr_amount_matches(modal_ocr, expected_amount):
        return False
    if begin_transfer_time > 0 and not _ocr_timestamp_matches(modal_ocr, begin_transfer_time):
        return False
    if not (1 <= len(compact_btn) <= 4) or '退' in compact_btn or not compact_btn.startswith('收'):
        return False
    return True


class SendRateLimit(RuntimeError):
    def __init__(self, wait_sec: float, reason: str):
        self.retry_after_sec = max(1, math.ceil(wait_sec))
        super().__init__(f'Rate limit: {reason}; retry after {self.retry_after_sec}s')


class GuiSender:
    def __init__(self, resolve_chat: Callable[[str], dict | None],
                 on_send: Callable[[str, str], None] | None = None,
                 display: str | None = None, clock: Callable = time.monotonic,
                 sleep: Callable = time.sleep,
                 list_chats: Callable[[], list[dict]] | None = None,
                 max_sends_per_window: int | None = None,
                 outgoing_media: Callable | None = None):
        self.max_sends_per_window = (int(os.environ.get('WECHAT_SEND_MAX_PER_WINDOW', '60'))
                                     if max_sends_per_window is None else max_sends_per_window)
        self.window_sec = float(os.environ.get('WECHAT_SEND_WINDOW_SEC', '600'))
        self.min_interval_sec = float(os.environ.get('WECHAT_SEND_MIN_INTERVAL_SEC', '1.0'))
        self.server_id_grace_sec = float(os.environ.get('WECHAT_SEND_SERVER_ID_GRACE_SEC', '8'))
        if type(self.max_sends_per_window) is not int or self.max_sends_per_window < 1:
            raise ValueError('WECHAT_SEND_MAX_PER_WINDOW must be a positive integer')
        if not math.isfinite(self.window_sec) or self.window_sec <= 0:
            raise ValueError('WECHAT_SEND_WINDOW_SEC must be finite and positive')
        if not math.isfinite(self.min_interval_sec) or self.min_interval_sec < 0:
            raise ValueError('WECHAT_SEND_MIN_INTERVAL_SEC must be finite and nonnegative')
        if not math.isfinite(self.server_id_grace_sec) or self.server_id_grace_sec < 0:
            raise ValueError('WECHAT_SEND_SERVER_ID_GRACE_SEC must be finite and nonnegative')
        self._last_sent: float | None = None
        self.outgoing_media = outgoing_media
        self.resolve_chat = resolve_chat
        self.list_chats = list_chats
        self.on_send = on_send or (lambda chat_id, text: None)
        self.env = {k: os.environ[k] for k in ('PATH', 'HOME', 'LANG', 'LC_ALL', 'XAUTHORITY',
                                             'XDG_RUNTIME_DIR', 'TMPDIR', 'TESSDATA_PREFIX') if k in os.environ}
        self.env['DISPLAY'] = display or os.environ.get('DISPLAY', '')
        self.clock = clock
        self.sleep = sleep
        self._lock = threading.Lock()
        self._priority = GuiPriority(self._lock)
        self._sent: deque[float] = deque()
        self._window_id: str | None = None
        self._video_attempts = {}

    def load_video(self, chat_id, svr_id, probe, guard):
        """One attempt under the same lock as send and claim_transfer."""
        if not self._priority.start_video():
            return False
        try:
            if __package__:
                from .video_ui import VideoUI
            else:
                from video_ui import VideoUI
            now = self.clock()
            self._video_attempts = {k: t for k, t in self._video_attempts.items() if now-t < 300}
            key = (chat_id, svr_id)
            if (not guard() or key in self._video_attempts or len(self._video_attempts) >= 64
                    or any(now-t < 5 for t in self._video_attempts.values())):
                return False
            self._video_attempts[key] = now
            chats = self.list_chats()
            chat, = (c for c in chats if c['chatId'] == chat_id)
            name = chat['chatName']
            if (not normalize_header(name) or any(
                    c['chatId'] != chat_id and normalize_header(c['chatName']) == normalize_header(name)
                    for c in chats)):
                return False
            def matches(header):
                if not _headers_match(header, name, chat['isGroup']):
                    raise ValueError('Unverified video header')
                return _target_header(header, name, chat['isGroup']) == _compact_header(name)
            return VideoUI(self, probe, guard, now+25).run(chat, matches, HEADER_BOX, CHAT_MSG_BOX)
        except Exception:
            return False
        finally:
            self._priority.end_video()

    def _run(self, args: list[str], **kwargs):
        kwargs.setdefault('timeout', 10)
        return subprocess.run(args, env=self.env, check=True, **kwargs)

    def _pids(self) -> set[int]:
        try:
            result = subprocess.run(['pgrep', '-x', 'wechat'], env=self.env,
                                    capture_output=True, text=True, timeout=3)
            return {int(value) for value in result.stdout.split() if value.isdigit()}
        except (OSError, subprocess.SubprocessError):
            return set()

    def wechat_pid(self) -> int | None:
        pids = self._pids()
        return min(pids) if pids else None

    def _prepare_window(self) -> None:
        output = self._run(['wmctrl', '-l', '-p', '-G'], capture_output=True, text=True).stdout
        windows = []
        for line in output.splitlines():
            fields = line.split(None, 8)
            if len(fields) != 9:
                continue
            try:
                windows.append({'id': fields[0], 'pid': int(fields[2]),
                                'area': int(fields[5]) * int(fields[6]), 'title': fields[8]})
            except ValueError:
                continue
        pids = self._pids()
        candidates = [window for window in windows if window['pid'] in pids]
        if not candidates:
            candidates = [window for window in windows if '微信' in window['title']]
        if not candidates:
            raise RuntimeError('WeChat window was not found')
        main = max(candidates, key=lambda window: window['area'])
        for window in windows:
            if window['id'] != main['id'] and window['pid'] == main['pid']:
                self._run(['wmctrl', '-i', '-c', window['id']], capture_output=True)
        self._run(['wmctrl', '-i', '-r', main['id'], '-b',
                   'remove,maximized_vert,maximized_horz'], capture_output=True)
        self._run(['wmctrl', '-i', '-r', main['id'], '-e',
                   f'0,{WINDOW_X},{WINDOW_Y},{WINDOW_W},{WINDOW_H}'], capture_output=True)
        self._run(['xdotool', 'windowactivate', main['id']], capture_output=True)
        self.sleep(0.2)
        self._assert_geometry(main['id'])
        self._window_id = main['id']

    def _assert_active_window(self) -> None:
        self._priority.check(self.clock())
        if self._priority.group:
            return self._priority.group.check_delivery()
        window_id = self._window_id
        if not window_id or not shutil.which('xdotool'):
            return
        try:
            output = self._run(['xdotool', 'getactivewindow'],
                               capture_output=True, text=True).stdout
            active_id = output.strip()
            expected = str(window_id).strip()
            expected_id = int(expected, 16 if expected.lower().startswith('0x') else 10)
            current_id = int(active_id, 16 if active_id.lower().startswith('0x') else 10)
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, AttributeError) as exc:
            raise RuntimeError('Cannot verify active WeChat window; sending aborted') from exc
        if expected_id <= 0 or current_id != expected_id:
            raise RuntimeError(
                f'WeChat window lost focus: expected {window_id}, active {active_id}; sending aborted')

    def _assert_geometry(self, window_id: str) -> None:
        output = self._run(['xdotool', 'getwindowgeometry', '--shell', window_id],
                           capture_output=True, text=True).stdout
        values = {}
        for line in output.splitlines():
            if '=' in line:
                key, value = line.split('=', 1)
                values[key] = value
        geometry = tuple(int(values.get(key, '-1')) for key in ('X', 'Y', 'WIDTH', 'HEIGHT'))
        if geometry != (WINDOW_X, WINDOW_Y, WINDOW_W, WINDOW_H):
            raise RuntimeError(f'Unexpected WeChat geometry: {geometry}')

    def _click(self, x: int, y: int) -> None:
        self._run(['xdotool', 'mousemove', str(x), str(y), 'click', '1'],
                  capture_output=True)

    def _key(self, key: str) -> None:
        timeout = 10
        if self._priority.deadline is not None:
            now = self.clock()
            self._priority.check(now)
            timeout = min(2, self._priority.deadline - now)
        self._run(['xdotool', 'key', '--clearmodifiers', key], capture_output=True, timeout=timeout)

    def _ocr(self, box: tuple[int, int, int, int], tsv: bool = False) -> str:
        from PIL import Image, ImageEnhance, ImageGrab
        with tempfile.TemporaryDirectory(prefix='wechat-ocr-') as directory:
            path = Path(directory) / 'crop.png'
            screenshot = ImageGrab.grab(xdisplay=self.env['DISPLAY'])
            try:
                with screenshot.crop(box) as crop:
                    # Boost WeChat green search highlights (#07C160) and faint gray section
                    # labels (#999999, e.g. 群聊/联系人) into high-contrast grayscale for OCR.
                    rgb = crop.convert('RGB')
                    if tsv:
                        pixels = rgb.getdata()
                        boosted = [
                            (min(r, b), min(r, b), min(r, b)) if (g - r > 18 and g - b > 8) else (r, g, b)
                            for (r, g, b) in pixels
                        ]
                        rgb.putdata(boosted)
                        img = ImageEnhance.Contrast(rgb.convert('L')).enhance(1.6)
                        scale = 3
                    else:
                        img = rgb
                        scale = 2
                    with img.resize((img.width * scale, img.height * scale),
                                    getattr(Image, 'Resampling', Image).LANCZOS) as scaled:
                        scaled.save(path)
            finally:
                screenshot.close()
            args = ['tesseract', str(path), 'stdout', '-l', 'chi_sim+eng',
                    '--psm', '6' if tsv else '7']
            if tsv:
                args.append('tsv')
            return self._run(args, capture_output=True, text=True).stdout.strip()

    def _clipboard_text(self, text: str) -> None:
        command = (['xsel', '--clipboard', '--input'] if shutil.which('xsel') else
                   ['xclip', '-selection', 'clipboard'])
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, close_fds=True,
                                   start_new_session=True, env=self.env)
        try:
            process.communicate(text.encode('utf-8'), timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise RuntimeError('Clipboard command timed out') from None
        if process.returncode:
            raise RuntimeError('Clipboard command failed')

    def _clipboard_image(self, png: Path) -> None:
        process = subprocess.Popen(['xclip', '-selection', 'clipboard', '-t', 'image/png',
                                    '-i', str(png)], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   close_fds=True, start_new_session=True, env=self.env)
        try:
            if process.wait(timeout=5):
                raise RuntimeError('Image clipboard command failed')
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            raise RuntimeError('Image clipboard command timed out') from None

    def _clipboard_uri(self, file_path: Path) -> None:
        payload = f'{file_path.resolve().as_uri()}\r\n'.encode('utf-8')
        process = subprocess.Popen(['xclip', '-selection', 'clipboard', '-t', 'text/uri-list',
                                    '-i'], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, close_fds=True,
                                   start_new_session=True, env=self.env)
        try:
            process.communicate(payload, timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise RuntimeError('URI clipboard command timed out') from None
        if process.returncode:
            raise RuntimeError('URI clipboard command failed')

    @staticmethod
    def _stage_gid() -> int | None:
        if os.name == 'posix' and os.environ.get('WECHAT_STAGE_GROUP'):
            try:
                import grp
                return grp.getgrnam(os.environ['WECHAT_STAGE_GROUP']).gr_gid
            except (ImportError, KeyError):
                pass
        return None

    @staticmethod
    def _stage_permissions(path: Path, gid: int | None, directory: bool) -> None:
        if path.is_symlink():
            raise ValueError('Staging paths must not be symbolic links')
        if gid is not None:
            os.chown(path, -1, gid)
        os.chmod(path, (0o750 if directory else 0o640) if gid is not None
                 else (0o700 if directory else 0o600))

    @staticmethod
    def _prepare_stage_directory(path: Path, gid: int | None) -> None:
        absolute = path.absolute()
        if any(part.is_symlink() for part in (absolute, *absolute.parents)):
            raise ValueError('Staging directories must not be symbolic links')
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        if any(part.is_symlink() for part in (absolute, *absolute.parents)):
            raise ValueError('Staging directories must not be symbolic links')
        GuiSender._stage_permissions(path, gid, directory=True)

    @staticmethod
    def _stage_sticker_gif(image_path: Path, stage_dir: Path | None = None) -> Path:
        from PIL import Image
        target_dir = stage_dir or STICKER_STAGE_DIR
        gid = GuiSender._stage_gid()
        GuiSender._prepare_stage_directory(target_dir, gid)
        now = time.time()
        for existing in target_dir.glob('sticker-*.gif'):
            try:
                if now - existing.stat().st_mtime > 60:
                    existing.unlink(missing_ok=True)
            except OSError:
                pass
        staged = target_dir / f'sticker-{uuid.uuid4().hex[:12]}.gif'
        staged.touch(mode=0o600, exist_ok=False)
        GuiSender._stage_permissions(staged, gid, directory=False)
        if image_path.suffix.lower() == '.gif' and image_path.stat().st_size <= STICKER_MAX_BYTES:
            shutil.copyfile(image_path, staged)
        else:
            resample = getattr(Image, 'Resampling', Image).LANCZOS
            quantize_method = getattr(Image, 'Quantize', Image).FASTOCTREE
            with Image.open(image_path) as source:
                if source.width * source.height > 25_000_000:
                    raise ValueError('Image dimensions are too large')
                source.load()
                if getattr(source, 'is_animated', False) and getattr(source, 'n_frames', 1) > 1:
                    frames = []
                    durations = []
                    n_frames = min(source.n_frames, 48)
                    for idx in range(n_frames):
                        source.seek(idx)
                        frame = source.convert('RGBA')
                        frame.thumbnail((240, 240), resample)
                        frames.append(frame)
                        durations.append(max(10, min(60000, int(source.info.get('duration', 80) or 80))))
                    # Keep the bounded decoded frames. Retry noisy animations at
                    # lower spatial/palette cost before reducing temporal detail.
                    for side, colors, stride in ((240, 255, 1), (192, 128, 1), (144, 64, 1),
                                                 (120, 64, 2), (96, 32, 3)):
                        encoded = []
                        delays = []
                        for idx in range(0, n_frames, stride):
                            frame = frames[idx].copy()
                            frame.thumbnail((side, side), resample)
                            palette = frame.convert('RGB').quantize(
                                colors=colors, method=quantize_method)
                            palette.paste(255, mask=frame.getchannel('A').point(
                                lambda a: 255 if a < 128 else 0))
                            encoded.append(palette)
                            delays.append(sum(durations[idx:idx + stride]))
                        encoded[0].save(
                            staged, format='GIF', save_all=True, append_images=encoded[1:],
                            duration=delays, loop=0, transparency=255, disposal=2, optimize=True,
                        )
                        if staged.stat().st_size <= STICKER_MAX_BYTES:
                            break
                else:
                    for max_dim in (300, 240, 180):
                        frame = source.copy()
                        frame.thumbnail((max_dim, max_dim), resample)
                        if frame.mode in ('RGBA', 'LA') or (frame.mode == 'P' and 'transparency' in frame.info):
                            rgba = frame.convert('RGBA')
                            alpha = rgba.getchannel('A')
                            rgb = rgba.convert('RGB').quantize(colors=255)
                            mask = Image.eval(alpha, lambda a: 255 if a < 128 else 0)
                            rgb.paste(255, mask)
                            rgb.save(staged, format='GIF', transparency=255, disposal=2)
                        else:
                            frame.convert('RGB').quantize(colors=256).save(staged, format='GIF')
                        if staged.stat().st_size <= STICKER_MAX_BYTES:
                            break
        if staged.stat().st_size > STICKER_MAX_BYTES:
            staged.unlink(missing_ok=True)
            raise ValueError('Converted sticker GIF exceeds 1MB')
        GuiSender._stage_permissions(staged, gid, directory=False)
        return staged

    @staticmethod
    def _stage_file(file_path: Path, stage_dir: Path | None = None) -> Path:
        target_dir = stage_dir or FILE_STAGE_DIR
        gid = GuiSender._stage_gid()
        GuiSender._prepare_stage_directory(target_dir, gid)
        now = time.time()
        for existing in target_dir.iterdir():
            try:
                if (not existing.is_symlink() and existing.is_dir()
                        and now - existing.stat().st_mtime > 120):
                    shutil.rmtree(existing, ignore_errors=True)
            except OSError:
                pass
        subdir = target_dir / f'f-{uuid.uuid4().hex[:12]}'
        subdir.mkdir(mode=0o700, exist_ok=False)
        GuiSender._prepare_stage_directory(subdir, gid)
        safe_name = file_path.name or 'attachment.bin'
        staged = subdir / safe_name
        staged.touch(mode=0o600, exist_ok=False)
        GuiSender._stage_permissions(staged, gid, directory=False)
        shutil.copyfile(file_path, staged)
        GuiSender._stage_permissions(staged, gid, directory=False)
        return staged

    def _dismiss_search(self) -> None:
        # Never send Escape to Linux WeChat main window: it pops up the logout confirmation dialog.
        self._click(345, 118)
        self._key('ctrl+a')
        self._key('BackSpace')
        self._click(560, 118)

    def _navigate(self, chat_name: str, is_group: bool) -> str:
        if self._priority.group_id:
            if __package__:
                from .group_navigation import GroupNavigation
            else:
                from group_navigation import GroupNavigation
            self._priority.group = GroupNavigation(
                self, self._priority.group_id, chat_name, self._priority.deadline)
            return self._priority.group.navigate_group()
        self._prepare_window()
        header = self._ocr(HEADER_BOX)
        if _headers_match(header, chat_name, is_group):
            return header
        self._clipboard_text(chat_name)
        self._click(345, 118)
        self._key('ctrl+a')
        self._assert_active_window()
        self._key('ctrl+v')
        self.sleep(0.75)
        position = select_dropdown_row(self._ocr(DROPDOWN_BOX, tsv=True), chat_name, is_group,
                                       origin=(DROPDOWN_BOX[0], DROPDOWN_BOX[1]), scale=3.0)
        if position is None:
            self._dismiss_search()
            raise RuntimeError('No unique matching search result')
        self._click(*position)
        self.sleep(0.5)
        header = self._ocr(HEADER_BOX)
        if not _headers_match(header, chat_name, is_group):
            self._dismiss_search()
            raise RuntimeError('Header mismatch')
        return header

    def _rate_guard(self, *, sticker: bool = False) -> None:
        now = self.clock()
        if self._sent:
            self._last_sent = self._sent[-1]
        while self._sent and now - self._sent[0] >= self.window_sec:
            self._sent.popleft()
        gap = (max(0.0, self.min_interval_sec - (now - self._last_sent))
               if self._last_sent is not None else 0.0)
        limit = self.max_sends_per_window
        if sticker:
            limit -= max(1, math.ceil(limit / 10))
            if limit <= 0:
                raise ValueError('Sticker delivery disabled: all capacity reserved for normal sends')
        if len(self._sent) >= limit:
            wait = max(gap, self.window_sec - (now - self._sent[-limit]))
            reason = (f'maximum {limit} sends per {self.window_sec:g}s'
                      if not sticker else 'capacity reserved for normal sends')
            raise SendRateLimit(wait, reason)
        # Long waits belong outside the serialized GUI section.
        if gap > 1.2:
            raise SendRateLimit(gap, 'minimum send interval')
        if gap > 0:
            self.sleep(gap)

    @staticmethod
    def _check_media_path(path: Path) -> None:
        configured = os.environ.get('WECHAT_ALLOWED_MEDIA_DIRS')
        if not configured:
            raise ValueError('WECHAT_ALLOWED_MEDIA_DIRS is required for media sends')
        allowed = []
        for value in configured.split(','):
            raw = value.strip()
            if not raw:
                continue
            candidate = Path(raw).expanduser()
            if candidate.is_symlink() or not candidate.is_dir():
                continue
            allowed.append(candidate.resolve(strict=True))
        if not any(path.is_relative_to(directory) for directory in allowed):
            raise ValueError('Media path is outside WECHAT_ALLOWED_MEDIA_DIRS')

    @staticmethod
    def _image_path(value: str) -> Path:
        path = Path(value).expanduser().resolve()
        GuiSender._check_media_path(path)
        if not path.is_file() or not 0 < path.stat().st_size <= 20 * 1024 * 1024:
            raise ValueError('imagePath must be a regular nonempty file no larger than 20MB')
        return path

    @staticmethod
    def _file_path(value: str) -> Path:
        path = Path(value).expanduser().resolve()
        GuiSender._check_media_path(path)
        if not path.is_file() or not 0 < path.stat().st_size <= FILE_MAX_BYTES:
            raise ValueError('filePath must be a regular nonempty file no larger than 50MB')
        return path

    def send(self, request: dict, dry_run: bool = True) -> dict:
        started = self.clock()
        try:
            chat_id = request.get('chatId')
            chat_name = request.get('chatName')
            is_group = request.get('isGroup')
            if (not isinstance(chat_id, str) or not chat_id or not isinstance(chat_name, str)
                    or not normalize_header(chat_name) or type(is_group) is not bool):
                raise ValueError('chatId, chatName, and boolean isGroup are required')
            chat = self.resolve_chat(chat_id)
            if chat is None:
                raise ValueError('Target chat does not exist')
            if (_compact_header(chat['chatName']) != _compact_header(chat_name)
                    or chat['isGroup'] != is_group):
                raise ValueError('Target metadata does not match the database')
            has_text = 'text' in request
            has_image = 'imagePath' in request
            has_file = 'filePath' in request
            if sum((has_text, has_image, has_file)) != 1:
                raise ValueError('Supply exactly one of text, imagePath, or filePath')
            text = request.get('text', '')
            if has_text and (not isinstance(text, str) or not text.strip() or len(text) > 20000):
                raise ValueError('text must contain 1 to 20000 characters')
            image_path = None
            file_path = None
            as_sticker = request.get('asSticker', False)
            if type(as_sticker) is not bool:
                raise ValueError('asSticker must be a boolean')
            if has_image:
                if not isinstance(request['imagePath'], str) or not request['imagePath']:
                    raise ValueError('imagePath must be a nonempty string')
                image_path = self._image_path(request['imagePath'])
            if has_file:
                if not isinstance(request['filePath'], str) or not request['filePath']:
                    raise ValueError('filePath must be a nonempty string')
                file_path = self._file_path(request['filePath'])
            if dry_run:
                # verifiedHeader is the contract's target name; dry runs verify the DB,
                # without claiming an OCR observation or touching the desktop.
                return {'ok': True, 'dryRun': True, 'verifiedHeader': chat['chatName'],
                        'confirmedInDb': False}
            sticker = image_path is not None and as_sticker
            # Reserve time for confirmation inside the client's 45 s timeout.
            deadline = started + (38 if has_text else 29)
            if not self._priority.start_send(sticker, deadline - self.clock() - 3):
                return {'ok': False, 'code': 'sender_busy',
                        'error': 'GUI sender is busy', 'retryAfterSec': 1}
            try:
                self._priority.deadline = deadline
                self._priority.check(self.clock())
                if self.list_chats is not None:
                    if any(c['chatId'] != chat_id
                           and _headers_match(c['chatName'], chat_name, is_group)
                           for c in self.list_chats()):
                        raise ValueError('Ambiguous chat name; duplicate chats share this normalized name')
                self._rate_guard(sticker=sticker)
                with tempfile.TemporaryDirectory(prefix='wechat-send-') as directory:
                    png = None
                    uri_file = None
                    if file_path is not None:
                        uri_file = self._stage_file(file_path)
                    elif image_path is not None:
                        if as_sticker:
                            uri_file = self._stage_sticker_gif(image_path)
                        else:
                            from PIL import Image
                            png = Path(directory) / 'image.png'
                            resample = getattr(Image, 'Resampling', Image).LANCZOS
                            with Image.open(image_path) as source:
                                if source.width * source.height > 25_000_000:
                                    raise ValueError('Image dimensions are too large')
                                source.load()
                                has_alpha = source.mode in ('RGBA', 'LA') or (source.mode == 'P' and 'transparency' in source.info)
                                target_mode = 'RGBA' if has_alpha else 'RGB'
                                for max_dim in (None, 2048, 1600, 1280):
                                    if max_dim is not None and max(source.size) <= max_dim:
                                        continue  # thumbnail would repeat the full-size encode
                                    frame = source.convert(target_mode)
                                    if max_dim is not None:
                                        frame.thumbnail((max_dim, max_dim), resample)
                                    frame.save(png, format='PNG', compress_level=1)
                                    if png.stat().st_size <= 5 * 1024 * 1024:
                                        break
                            if png.stat().st_size > 5 * 1024 * 1024:
                                raise ValueError('Converted PNG exceeds 5MB')
                    # Hold the GUI lock from the snapshot through confirmation.
                    watermark = None
                    if self.outgoing_media is not None:
                        try:
                            watermark = self.outgoing_media(chat_id)
                        except Exception:
                            if not has_text:
                                return {'ok': False, 'code': 'send_unconfirmed',
                                        'error': 'Cannot snapshot outgoing WeChat media'}
                    self._priority.check(self.clock())
                    if is_group:
                        self._priority.group_id = chat_id
                    header = self._navigate(chat_name, is_group)
                    if self._priority.group:
                        self._priority.group.focus_editor()
                    else:
                        self._click(740, 625)
                    if uri_file is not None:
                        self._clipboard_uri(uri_file)
                    elif png is not None:
                        self._clipboard_image(png)
                    else:
                        self._clipboard_text(text)
                    self._assert_active_window()
                    if os.environ.get('WECHAT_CLEAR_INPUT') == '1':
                        self._key('ctrl+a')
                        self._assert_active_window()
                        self._key('BackSpace')
                        self._assert_active_window()
                    self._key('ctrl+v')
                    self.sleep(0.85 if png is not None else (0.75 if uri_file is not None else 0.2))
                    self._assert_active_window()
                    # Return can succeed even if xdotool subsequently times out.
                    self._last_sent = self.clock()
                    self._sent.append(self._last_sent)
                    self._key('Return')
                    self.on_send(chat_id, text)
                receipt = {'ok': True, 'dryRun': False,
                           'verifiedHeader': _target_header(header, chat_name, is_group),
                           'confirmedInDb': False}
                if watermark is None:
                    return receipt
                # wx app messages encode their subtype in the high 32 bits.
                expected = ((1,) if has_text else (49, (6 << 32) | 49) if has_file else
                            (47, 3, (8 << 32) | 49) if sticker else (3,))
                local_timeout = 2.75 if has_text else 4.0
                grace = 0 if has_text else self.server_id_grace_sec
                poll_interval = 0.25
                deadline = self.clock() + local_timeout
                confirmed = None
                max_polls = 1 + math.ceil((local_timeout + grace) / poll_interval)
                for _ in range(max_polls):
                    try:
                        row = self.outgoing_media(chat_id, watermark, expected)
                    except Exception:
                        row = None  # a transient DB read failure cannot confirm a paste
                    if (row and row.get('localId') is not None
                            and (confirmed is None or row['localId'] == confirmed['localId'])):
                        # Extend only once. A local row already confirms the paste, even
                        # if the upload outlasts this window or later DB reads fail.
                        if confirmed is None and not row.get('serverId'):
                            deadline += grace
                        confirmed = {**receipt, **row, 'confirmedInDb': True}
                        if row.get('serverId'):
                            return confirmed
                    remaining = deadline - self.clock()
                    if remaining <= 0:
                        break
                    self.sleep(min(poll_interval, remaining))
                if confirmed or has_text:
                    return confirmed or receipt
                return {'ok': False, 'code': 'send_unconfirmed',
                        'error': 'Media delivery not confirmed in WeChat DB'}
            finally:
                self._window_id = None
                self._priority.end_send()
        except SendRateLimit as exc:
            return {'ok': False, 'code': 'rate_limited', 'error': str(exc),
                    'retryAfterSec': exc.retry_after_sec}
        except ValueError as exc:
            return {'ok': False, 'code': 'invalid_request', 'error': str(exc)}
        except (TimeoutError, subprocess.TimeoutExpired) as exc:
            return {'ok': False, 'code': 'sender_timeout', 'error': str(exc)}
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            return {'ok': False, 'code': 'sender_failed', 'error': str(exc)}

    def _ocr_image(self, image, *, psm: str = '6', lang: str = 'chi_sim+eng', timeout=10) -> str:
        buffer = io.BytesIO()
        image.save(buffer, format='PNG')
        proc = self._run(
            ['tesseract', 'stdin', 'stdout', '-l', lang, '--psm', psm],
            timeout=timeout,
            input=buffer.getvalue(),
            capture_output=True,
        )
        return proc.stdout.decode('utf-8', 'replace').strip()

    def _assert_wechat_focused(self) -> None:
        """Verify active X11 window belongs to the WeChat process (main window or transfer modal)."""
        if not shutil.which('xdotool'):
            return
        try:
            active_id = self._run(['xdotool', 'getactivewindow'], capture_output=True).stdout.decode('utf-8', 'replace').strip()
            if not active_id:
                return
            if self._window_id and int(active_id, 0) == int(self._window_id, 0):
                return
            pid_out = self._run(['xdotool', 'getwindowpid', active_id], capture_output=True).stdout.decode('utf-8', 'replace').strip()
            if pid_out.isdigit() and int(pid_out) in self._pids():
                return
            raise RuntimeError(f'Active window {active_id} (pid={pid_out}) does not belong to WeChat')
        except RuntimeError:
            raise
        except Exception:
            return

    def _close_transfer_modal(self) -> bool:
        """Safely close the transfer modal only when confirmed visible on a focused WeChat window."""
        try:
            from PIL import ImageGrab
            self._assert_wechat_focused()
            shot = ImageGrab.grab(xdisplay=self.env['DISPLAY'])
            try:
                visible = is_transfer_modal_visible(shot)
            finally:
                shot.close()
            if not visible:
                return True
            self._click(*TRANSFER_MODAL_CLOSE_POS)
            self.sleep(0.3)
            shot2 = ImageGrab.grab(xdisplay=self.env['DISPLAY'])
            try:
                still_visible = is_transfer_modal_visible(shot2)
            finally:
                shot2.close()
            if still_visible:
                self._assert_wechat_focused()
                self._key('Escape')
                self.sleep(0.25)
                shot3 = ImageGrab.grab(xdisplay=self.env['DISPLAY'])
                try:
                    still_visible = is_transfer_modal_visible(shot3)
                finally:
                    shot3.close()
            if still_visible:
                LOG.warning('Transfer modal remained visible after close attempt')
            return not still_visible
        except Exception as exc:
            LOG.warning('Failed closing transfer modal: %s', exc)
            return False

    def claim_transfer(self, request: dict, *,
                       verify_transfer: Callable[[], dict] | None = None,
                       dry_run: bool = True) -> dict:
        """Click and confirm a verified incoming pending transfer with atomic DB+GUI 3-layer checks."""
        try:
            chat_id = request.get('chatId')
            chat_name = request.get('chatName')
            is_group = request.get('isGroup')
            if (not isinstance(chat_id, str) or not chat_id or not isinstance(chat_name, str)
                    or not normalize_header(chat_name) or type(is_group) is not bool):
                raise ValueError('chatId, chatName, and boolean isGroup are required')
            chat = self.resolve_chat(chat_id)
            if chat is None:
                raise ValueError('Target chat does not exist')
            if (_compact_header(chat['chatName']) != _compact_header(chat_name)
                    or chat['isGroup'] != is_group):
                raise ValueError('Target metadata does not match the database')
            if verify_transfer is None:
                raise ValueError('Transfer verification is required')
            if dry_run:
                db_check = verify_transfer()
                if db_check.get('alreadyClaimed'):
                    return {'ok': True, 'dryRun': True, 'claimed': False, 'alreadyClaimed': True,
                            'verifiedDb': True, 'verifiedUi': False}
                if not db_check.get('claimable'):
                    reason = db_check.get('reason', 'not_claimable')
                    return {'ok': False, 'code': reason, 'error': f'Transfer rejected by DB verification: {reason}'}
                return {'ok': True, 'dryRun': True, 'claimed': False,
                        'amount': _normalize_amount_str(db_check.get('amount') or request.get('amount') or ''),
                        'verifiedHeader': chat['chatName'], 'verifiedDb': True, 'verifiedUi': False}
            if not self._lock.acquire(timeout=10.0):
                return {'ok': False, 'code': 'sender_busy',
                        'error': 'GUI sender is busy', 'retryAfterSec': 2}
            modal_opened = False
            try:
                from PIL import Image, ImageGrab, ImageOps
                lanczos = getattr(Image, 'Resampling', Image).LANCZOS
                # Atomic Layer 1: re-verify DB state INSIDE the GUI lock to eliminate TOCTOU races.
                db_meta = {}
                if verify_transfer is not None:
                    db_check = verify_transfer()
                    if db_check.get('alreadyClaimed'):
                        return {'ok': True, 'dryRun': False, 'claimed': False, 'alreadyClaimed': True}
                    if not db_check.get('claimable'):
                        reason = db_check.get('reason', 'not_claimable')
                        return {'ok': False, 'code': reason,
                                'error': f'Transfer rejected by DB verification: {reason}'}
                    db_meta = db_check
                expected_amount = _normalize_amount_str(db_meta.get('amount') or request.get('amount') or '')
                begin_transfer_time = int(db_meta.get('beginTransferTime') or request.get('beginTransferTime') or 0)
                if not expected_amount:
                    raise ValueError('Valid positive transfer amount is required')
                header = self._navigate(chat_name, is_group)
                # Scroll message list to the bottom first, then scan upward up to 4 steps if
                # newer replies/stickers pushed the transfer card slightly above the bottom viewport.
                self._run(['xdotool', 'mousemove', '780', '350', 'click', '--repeat', '8', '--delay', '40', '5'],
                          capture_output=True)
                self.sleep(0.35)
                matching_cards = []
                for scroll_step in range(5):
                    if scroll_step > 0:
                        self._run(['xdotool', 'mousemove', '780', '350', 'click', '--repeat', '4', '--delay', '40', '4'],
                                  capture_output=True)
                        self.sleep(0.3)
                    screenshot = ImageGrab.grab(xdisplay=self.env['DISPLAY'])
                    try:
                        cards = find_pending_transfer_cards(screenshot)
                        for box in cards:
                            x0, y0, x1, y1 = box
                            crop = screenshot.crop((min(x0 + 60, x1 - 10), y0, x1, y1)).convert('RGB')
                            _, _, b_ch = crop.split()
                            inv_b = ImageOps.autocontrast(ImageOps.invert(b_ch))
                            big = inv_b.resize((inv_b.width * 3, inv_b.height * 3), lanczos)
                            card_ocr = self._ocr_image(big, psm='6', lang='chi_sim+eng')
                            if verify_transfer_card_ocr(card_ocr, expected_amount):
                                matching_cards.append(box)
                    finally:
                        screenshot.close()
                    if matching_cards:
                        break
                if not matching_cards:
                    return {'ok': False, 'code': 'card_not_found',
                            'error': f'No matching pending incoming transfer card for ￥{expected_amount}'}
                if len(matching_cards) > 1 and begin_transfer_time <= 0:
                    return {'ok': False, 'code': 'ambiguous_transfer_cards',
                            'error': f'Multiple pending transfer cards for ￥{expected_amount}; refusing ambiguous click'}
                # Inspect matching card(s); if multiple same-amount cards exist, only click if modal
                # uniquely matches exact DB beginTransferTime (HH:MM:SS).
                btn_cx = btn_cy = -1
                verified_modal = False
                for candidate in matching_cards:
                    cx = (candidate[0] + candidate[2]) // 2
                    cy = (candidate[1] + candidate[3]) // 2
                    self._assert_active_window()
                    modal_opened = True
                    self._click(cx, cy)
                    self.sleep(1.0)
                    modal_shot = ImageGrab.grab(xdisplay=self.env['DISPLAY'])
                    try:
                        if not is_transfer_modal_visible(modal_shot):
                            modal_opened = False
                            continue
                        btn_box = find_claim_green_button(modal_shot)
                        if btn_box is None:
                            self._close_transfer_modal()
                            modal_opened = False
                            continue
                        modal_text_img = modal_shot.crop(TRANSFER_MODAL_TEXT_BOX).convert('L')
                        modal_text_big = modal_text_img.resize(
                            (modal_text_img.width * 2, modal_text_img.height * 2), lanczos)
                        modal_ocr = self._ocr_image(modal_text_big, psm='6', lang='chi_sim+eng')
                        bx0, by0, bx1, by1 = btn_box
                        btn_crop = modal_shot.crop((bx0 + 8, by0 + 4, bx1 - 8, by1 - 4)).convert('RGB')
                        r_ch, _, _ = btn_crop.split()
                        inv_r = ImageOps.autocontrast(ImageOps.invert(r_ch))
                        btn_big = ImageOps.expand(
                            inv_r.resize((inv_r.width * 4, inv_r.height * 4), lanczos),
                            border=30, fill=255)
                        btn_ocr = self._ocr_image(btn_big, psm='7', lang='chi_sim')
                        if verify_transfer_modal_ocr(modal_ocr, btn_ocr, expected_amount,
                                                     begin_transfer_time=begin_transfer_time):
                            btn_cx = (bx0 + bx1) // 2
                            btn_cy = (by0 + by1) // 2
                            verified_modal = True
                            break
                        self._close_transfer_modal()
                        modal_opened = False
                    finally:
                        modal_shot.close()
                if not verified_modal:
                    return {'ok': False, 'code': 'modal_verification_failed',
                            'error': 'Transfer popup failed amount/timestamp/recipient/button safety check'}
                # Final re-verify immediately before clicking green 收款 button.
                self._assert_wechat_focused()
                self._click(btn_cx, btn_cy)
                self.sleep(1.5)
                # Confirm terminal state via DB (authoritative) AND modal text (never button-disappeared alone).
                db_confirmed = False
                if verify_transfer is not None:
                    for _ in range(6):
                        post = verify_transfer()
                        if post.get('alreadyClaimed'):
                            db_confirmed = True
                            break
                        self.sleep(0.5)
                after_shot = ImageGrab.grab(xdisplay=self.env['DISPLAY'])
                try:
                    still_has_btn = find_claim_green_button(after_shot) is not None
                    after_img = after_shot.crop(TRANSFER_MODAL_TEXT_BOX).convert('L')
                    after_big = after_img.resize((after_img.width * 2, after_img.height * 2), lanczos)
                    after_ocr = self._ocr_image(after_big, psm='6', lang='chi_sim+eng')
                finally:
                    after_shot.close()
                self._close_transfer_modal()
                modal_opened = False
                modal_confirmed = (not still_has_btn) and ('已收' in _compact_header(after_ocr))
                if not (db_confirmed or modal_confirmed):
                    return {'ok': False, 'code': 'claim_unknown', 'status': 'unknown',
                            'error': 'Clicked claim button but terminal confirmation was not observed'}
                return {
                    'ok': True,
                    'dryRun': False,
                    'claimed': True,
                    'dbConfirmed': db_confirmed,
                    'amount': expected_amount,
                    'feeDesc': db_meta.get('feeDesc', ''),
                    'payMemo': db_meta.get('payMemo', ''),
                    'senderId': db_meta.get('senderId', ''),
                    'verifiedHeader': _target_header(header, chat_name, is_group),
                }
            finally:
                if modal_opened:
                    self._close_transfer_modal()
                self._window_id = None
                self._lock.release()
        except ValueError as exc:
            return {'ok': False, 'code': 'invalid_request', 'error': str(exc)}
        except (TimeoutError, subprocess.TimeoutExpired) as exc:
            return {'ok': False, 'code': 'sender_timeout', 'error': str(exc)}
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            return {'ok': False, 'code': 'sender_failed', 'error': str(exc)}
