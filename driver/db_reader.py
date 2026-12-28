"""Read-only access to authorized plain SQLite exports and inbound message polling."""
from __future__ import annotations

import base64
import hashlib
import html
import http.client
import io
import json
import logging
import math
import os
import stat
import uuid
import re
import sqlite3
import struct
import subprocess
import tempfile
import threading
import time
import unicodedata
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import deque
from pathlib import Path
from typing import Callable


SYSTEM_CHATS = {'weixin', 'newsapp', 'fmessage', 'qqmail', 'medianote',
                'floatbottle', 'wechat', 'mphelper'}
LOG = logging.getLogger(__name__)


def is_system_chat(username: str) -> bool:
    return username in SYSTEM_CHATS or username.startswith(('gh_', 'brands_'))


def normalize_text(text: str) -> str:
    text = unicodedata.normalize('NFKC', text)
    text = text.translate({ord(c): None for c in '\u200b\u200c\u200d\ufeff'})
    return ' '.join(text.split())


def decode_content(value) -> str:
    if value is None:
        return ''
    if isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray, memoryview)):
        raw = bytes(value)
        if raw.startswith(b'\x28\xb5\x2f\xfd'):
            result = subprocess.run(['zstd', '-d', '-c'], input=raw,
                                    capture_output=True, check=True, timeout=10)
            raw = result.stdout
        return raw.decode('utf-8', errors='replace')
    return str(value)


_GROUP_SENDER_PREFIX = re.compile(r'^([^\s<>:]+):\r?\n')
_XML_DECLARATION = re.compile(r'<!\s*(?:DOCTYPE|ENTITY)', re.I)
_VIDEO_TYPES = (43, 62)
_MEDIA_LABELS = {48: '[位置]', 43: '[视频]', 62: '[视频]', 3: '[图片]', 47: '[表情包]', 34: '[语音]'}


def _parse_at_user_list(source_value) -> list[str]:
    if not source_value:
        return []
    try:
        xml = _quote_xml(decode_content(source_value)).strip()
        if not xml:
            return []
        raw = ET.fromstring(xml).findtext('.//atuserlist') or ''
    except (ET.ParseError, ValueError, OSError, subprocess.SubprocessError):
        return []
    return list(dict.fromkeys(uid for part in raw.split(',')
                              if (uid := part.strip()) and uid != 'notify@all'))


def _quote_xml(text: str) -> str:
    if len(text) > 2_000_000 or _XML_DECLARATION.search(text):
        return ''
    text = _GROUP_SENDER_PREFIX.sub('', text, count=1)
    return '' if _XML_DECLARATION.search(text) else text


def _quote_field(xml: str, tag: str) -> str:
    from html import unescape
    match = re.search(rf'<{tag}\b[^>]*>(.*?)</{tag}\s*>', xml, re.S)
    if not match:
        return ''
    value = match.group(1).strip()
    if value.startswith('<![CDATA[') and value.endswith(']]>'):
        return value[9:-3]
    return unescape(value)


def _system_notice_field(node: ET.Element, tag: str) -> str:
    from html import unescape
    for field in node.iter(tag):
        value = unescape(''.join(field.itertext())).strip()
        if value.startswith('<![CDATA[') and value.endswith(']]>'):
            value = value[9:-3].strip()
        value = re.sub(r'<[^<>]*>', '', value)
        value = ' '.join(value.split())
        if value and '<' not in value and '>' not in value:
            return value
    return ''


def _parse_system_notice(xml_text: str) -> dict:
    if not isinstance(xml_text, str):
        return {}
    source = _quote_xml(xml_text).strip().lstrip('\ufeff').strip()
    if not source or '\x00' in source:
        return {'text': '[系统消息]'}
    revoked_id = ''
    is_revoke = False
    if source.startswith('<'):
        try:
            root = ET.fromstring(source)
        except (ET.ParseError, ValueError, LookupError):
            return {'text': '[系统消息]'}
        if root.tag == 'msg':
            system = root.find('sysmsg')
            if system is not None:
                root = system
        node = root if root.tag == 'revokemsg' else root.find('revokemsg')
        is_revoke = node is not None or (
            root.tag == 'sysmsg' and root.get('type', '').strip().lower() == 'revokemsg'
        )
        if node is None:
            node = root
        if is_revoke:
            revoked_id = (node.findtext('newmsgid') or '').strip()
        notice = (_system_notice_field(node, 'replacemsg') or
                  _system_notice_field(node, 'content'))
        if not notice and node is not root:
            notice = (_system_notice_field(root, 'replacemsg') or
                      _system_notice_field(root, 'content'))
        if not is_revoke:
            return {'text': notice or '[系统消息]'}
    else:
        notice = source
    quotes = ' \t\r\n\x22\x27“”‘’「」『』＂'
    cleaned = notice.strip(quotes)
    match = re.fullmatch(r'([^<>\r\n]{0,256}?)\s*撤回了(?:一条)?消息[。.!！]?', cleaned)
    if not is_revoke and not match:
        return {'text': source}
    revoker = match.group(1).strip(quotes) if match else ''
    readable = f'{revoker} 撤回了一条消息' if revoker else '撤回了一条消息'
    return {'eventType': 'revoke', 'revokedServerId': revoked_id,
            'revokerName': revoker, 'text': readable}


def parse_revoke_meta(xml_text: str) -> dict:
    notice = _parse_system_notice(xml_text)
    return notice if notice.get('eventType') == 'revoke' else {}


_STICKER_FIELDS = {'md5': 'md5', 'cdnurl': 'cdnUrl', 'thumburl': 'thumbUrl',
                   'encrypturl': 'encryptUrl', 'aeskey': 'aesKey'}
_EMOJIINFO_FIELDS = {1: 'md5', 2: 'cdnurl', 5: 'encrypturl', 6: 'aeskey'}
_EMOJIINFO_MAX_CHARS = 65536


def _sticker_xml(text: str) -> str:
    if not isinstance(text, str) or len(text) > 2_000_000 or '\x00' in text:
        return ''
    text = _GROUP_SENDER_PREFIX.sub('', text, count=1).lstrip('\ufeff \t\r\n')
    if '<?xml' in text:
        # Remove only bounded XML prologs at document or reference boundaries.
        # Keep the existing declaration checks for DTDs and entities.
        text = re.sub(
            r'(\A|<content\b[^<>]{0,256}>(?:\s*<!\[CDATA\[)?)\s*<\?xml\s[^<>?]{0,256}\?>',
            r'\1', text)
    if re.search(r'<!\s*(?:DOCTYPE|ENTITY)\b', text, re.I):
        return ''
    return _quote_xml(text)


def _app_sticker_meta(app: ET.Element | str) -> dict:
    if isinstance(app, str):
        attach = re.search(r'<appattach\b[^>]*>(.*?)</appattach\s*>', app, re.S)
        if not attach:
            return {}
        body = attach.group(1)
        fallback_md5 = _quote_field(body, 'emoticonmd5').strip()
        info = re.search(r'<emojiinfo\b[^>]*>(.*?)</emojiinfo\s*>', body, re.S)
        encoded = ''
        if info and len(info.group(1)) <= _EMOJIINFO_MAX_CHARS:
            encoded = _quote_field(body, 'emojiinfo')
    else:
        attach = app.find('appattach')
        if attach is None:
            return {}
        fallback_md5 = (attach.findtext('emoticonmd5') or '').strip()
        encoded = attach.findtext('emojiinfo') or ''

    attrs = {'md5': fallback_md5}
    if encoded and len(encoded) <= _EMOJIINFO_MAX_CHARS:
        try:
            payload = base64.b64decode(''.join(encoded.split()), validate=True)
        except (ValueError, UnicodeError):
            payload = b''
        for number, wire_type, raw in _iter_protobuf_fields(payload):
            name = _EMOJIINFO_FIELDS.get(number)
            if not name or wire_type != 2 or not isinstance(raw, bytes):
                continue
            if not raw or len(raw) > 16384:
                continue
            try:
                value = raw.decode('utf-8').strip()
            except UnicodeDecodeError:
                continue
            if not value or re.search(r'[\x00-\x1f\x7f]', value):
                continue
            if name in ('md5', 'aeskey') and not re.fullmatch(r'[0-9a-fA-F]{32}', value):
                continue
            attrs[name] = value
    return _validated_sticker_meta(attrs)


def parse_sticker_meta(text: str) -> dict:
    from html import unescape
    text = _sticker_xml(text)
    if not text:
        return {}
    fields = _STICKER_FIELDS
    try:
        root = ET.fromstring(text)
        app = root if root.tag == 'appmsg' else root.find('.//appmsg')
        if app is not None and (app.findtext('type') or '').strip() == '8':
            return _app_sticker_meta(app)
        node = root if root.tag == 'emoji' else root.find('.//emoji')
        if node is None:
            return {}
        attrs = node.attrib
    except (ET.ParseError, ValueError):
        app = re.search(r'<appmsg\b[^>]*>(.*?)</appmsg\s*>', text, re.S)
        if app and _quote_field(app.group(1), 'type').strip() == '8':
            return _app_sticker_meta(app.group(1))
        match = re.search(r'<emoji(?=\s|/?>)([^<>]{0,65536})>', text, re.I)
        if not match:
            return {}
        attrs = {}
        body = match.group(1)
        attr = re.compile(r'''\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')''')
        pos = 0
        while pos < len(body):
            part = attr.match(body, pos)
            if not part:
                break
            name = part.group(1).lower()
            if name in fields:
                attrs.setdefault(name, unescape(part.group(2) if part.group(2) is not None else part.group(3)))
            pos = part.end()
    return _validated_sticker_meta(attrs)


def _validated_sticker_meta(attrs: dict) -> dict:
    result = {dest: str(attrs.get(src, '')).strip() for src, dest in _STICKER_FIELDS.items()}
    for key in ('cdnUrl', 'thumbUrl', 'encryptUrl'):
        if len(result[key]) > 16384:
            result[key] = ''
    for key in ('md5', 'aesKey'):
        if not re.fullmatch(r'[0-9a-fA-F]{32}', result[key]):
            result[key] = ''
    return result if any(result.values()) else {}


def parse_quote(text: str) -> tuple[str, str]:
    if len(text) > 2_000_000:
        return '[引用消息]', ''
    cleaned = _GROUP_SENDER_PREFIX.sub('', text, count=1)
    try:
        if _XML_DECLARATION.search(text) or _XML_DECLARATION.search(cleaned):
            raise ValueError('XML declarations are not allowed')
        root = ET.fromstring(cleaned)
        title = root.find('.//title')
        reference = root.find('.//refermsg/content')
        return (''.join(title.itertext()) if title is not None else '[引用消息]',
                ''.join(reference.itertext()) if reference is not None else '')
    except (ET.ParseError, ValueError):
        def extract(pattern: str) -> str:
            match = re.search(pattern, cleaned, re.S)
            if not match:
                return ''
            value = match.group(1)
            if value.startswith('<![CDATA[') and value.endswith(']]>'):
                return value[9:-3]
            return (value.replace('&lt;', '<').replace('&gt;', '>')
                    .replace('&quot;', '"').replace('&apos;', "'")
                    .replace('&amp;', '&'))
        return (extract(r'<title\b[^>]*>(.*?)</title>') or '[引用消息]',
                extract(r'<refermsg\b[^>]*>.*?<content\b[^>]*>(.*?)</content>'))


_WX_UINT64 = 1 << 64
_WX_INT64 = 1 << 63
_WX_EMPTY_QUOTES = frozenset({'', '[引用内容]', '[引用消息]', '(引用内容)', '(引用消息)'})
_WX_XML_LIMIT = 1024 * 1024
_WX_XML_START = re.compile(r'<(?:\?xml\b|msg\b|appmsg\b|refermsg\b|videomsg\b)', re.IGNORECASE)
_WX_UNSAFE_XML = re.compile(r'<!\s*(?:DOCTYPE|ENTITY)\b', re.IGNORECASE)


def _wx_server_id(value):
    """Return a canonical unsigned decimal ID and SQLite lookup values."""
    if isinstance(value, bool):
        return None
    value = str(value if value is not None else '').strip()
    if not re.fullmatch(r'-?[0-9]{1,20}', value):
        return None
    number = int(value)
    if not number or not -_WX_INT64 <= number < _WX_UINT64:
        return None
    unsigned = number % _WX_UINT64
    signed = unsigned if unsigned < _WX_INT64 else unsigned - _WX_UINT64
    identifiers = (signed,) if signed == unsigned else (signed, str(unsigned))
    return str(unsigned), identifiers


def _wx_timestamp_ms(value):
    try:
        value = int(value)
    except (TypeError, ValueError, OverflowError):
        return 0
    if value <= 0:
        return 0
    if value < 100_000_000_000:
        value *= 1000
    return value if value <= 8_640_000_000_000_000 else 0


def _wx_public_text(value, limit=16384):
    if not isinstance(value, str):
        return ''
    value = unicodedata.normalize('NFKC', value[:limit * 2])
    value = ''.join(
        ' ' if unicodedata.category(ch) in {'Cc', 'Cf', 'Cs', 'Zl', 'Zp'} else ch
        for ch in value
    )
    value = value.replace('[', '(').replace(']', ')')
    return value.strip()[:limit]


def _wx_xml_root(value):
    if not isinstance(value, str) or not value or len(value) > _WX_XML_LIMIT:
        return None
    value = value.strip().lstrip('\ufeff')
    value = re.sub(r'^[^\r\n<>]{1,256}:\r?\n', '', value, count=1).strip()
    for _ in range(4):
        if not value or len(value) > _WX_XML_LIMIT:
            return None
        if _WX_UNSAFE_XML.search(value):
            return None
        if value.startswith('<![CDATA[') and value.endswith(']]>'):
            value = value[9:-3].strip()
            continue
        if value.startswith('<'):
            try:
                return ET.fromstring(value)
            except (ET.ParseError, ValueError, RecursionError):
                pass
        decoded = html.unescape(value)
        if decoded == value:
            break
        value = decoded.strip()
    return None


def _wx_appmsg(root):
    if root is None:
        return None
    if root.tag == 'appmsg':
        return root
    return root.find('./appmsg')


def parse_forward(text, packed=False):
    """Read only record fields, never embed raw XML, URLs or location payloads."""
    app = _wx_appmsg(_wx_xml_root(text))
    if app is None:
        return ''
    record = app.find('recorditem')
    if record is None and not packed and (app.findtext('type') or '').strip() != '19':
        return ''
    title = _wx_public_text(app.findtext('title'), 160) or '聊天记录'
    lines = [f'[合并转发: {title}]']
    omitted = 0
    labels = {'2': '[图片]', '3': '[语音]', '4': '[视频]', '6': '[位置]'}

    def visit(container, depth):
        nonlocal omitted
        if container is None:
            return
        root = container if len(container) else _wx_xml_root(container.text)
        if root is None:
            return
        items = root.findall('./datalist/dataitem') or root.findall('./recordinfo/datalist/dataitem')
        for index, item in enumerate(items):
            if len(lines) > 40 or sum(map(len, lines)) + len(lines) - 1 >= 3500:
                omitted += len(items) - index
                break
            kind = item.get('datatype')
            name = _wx_public_text(item.findtext('sourcename'), 64) or '群友'
            stamp = _wx_public_text(item.findtext('sourcetime'), 48)
            body = labels.get(kind, '[消息]')
            if kind == '1':
                body = _wx_public_text(item.findtext('datadesc') or item.get('text'), 3501)
            elif kind in ('5', '8'):
                label = '链接' if kind == '5' else '文件'
                body = f"[{label}: {_wx_public_text(item.findtext('datatitle'), 160)}]"
            elif kind == '17':
                body = '[嵌套转发]'
            lines.append((f'[{stamp}] ' if stamp else '') + f'{name}: {body}')
            if kind == '17' and depth < 3:
                visit(item.find('recordxml'), depth + 1)

    visit(record, 1)
    result = '\n'.join(lines)
    if omitted or len(result) > 3500:
        suffix = f'…（另有{omitted}条未显示）' if omitted else '…（本条已截断）'
        result = result[:3500-len(suffix)] + suffix
    return result


def _wx_nested_app_title(content):
    if isinstance(content, ET.Element):
        app = _wx_appmsg(content) or _wx_appmsg(content.find('./msg'))
        content = None if app is not None else (content.text or '')
    else:
        app = None
    if app is None:
        app = _wx_appmsg(_wx_xml_root(content))
    if app is None:
        return ''
    subtype = (app.findtext('./type') or '').strip()
    if subtype not in {'57', '5', '6'}:
        return ''
    title_node = app.find('./title')
    if title_node is None:
        return ''
    title = ''.join(title_node.itertext()).strip()
    if not title:
        return ''
    title = html.unescape(title)
    if _WX_XML_START.search(title):
        return ''
    return _wx_public_text(title)


def _wx_quote_preview(content, quoted_type=None):
    if isinstance(content, ET.Element):
        raw = content.text or ''
    elif isinstance(content, str):
        raw = content
    else:
        return ''
    raw = raw.strip()
    if raw in _WX_EMPTY_QUOTES and not isinstance(content, ET.Element):
        return ''
    if (
        str(quoted_type or '') == '49'
        or isinstance(content, ET.Element)
        or _WX_XML_START.search(raw)
        or '&lt;' in raw
    ):
        title = _wx_nested_app_title(content)
        if title:
            return title
    decoded = raw
    for _ in range(3):
        if _WX_XML_START.search(decoded):
            return ''
        next_value = html.unescape(decoded)
        if next_value == decoded:
            break
        decoded = next_value
    if _WX_XML_START.search(decoded):
        return ''
    return _wx_public_text(decoded)


def _wx_row_contents(row):
    for column in ('message_content', 'compress_content'):
        raw = row.get(column)
        if not raw:
            continue
        try:
            decoded = decode_content(raw)
        except Exception:
            continue
        if isinstance(decoded, str) and decoded:
            yield decoded


def _wx_message_text(event):
    if not isinstance(event, dict):
        return ''
    text = event.get('text')
    if not isinstance(text, str):
        return ''
    if text.strip() in _WX_EMPTY_QUOTES:
        return ''
    if text.startswith('[合并转发: '):
        return text[:3500]
    if _WX_XML_START.search(text):
        return _wx_nested_app_title(text)
    return _wx_public_text(text)


def _wx_safe_filename(value):
    value = _wx_public_text(value, 512)
    value = value.replace('\\', '/').rsplit('/', 1)[-1].strip(' .')
    if value in {'', '.', '..'}:
        return ''
    return value[:255]


def _wx_hide_quote(event, *, revoked=False):
    for field in tuple(event):
        if field.startswith('quoted') and field != 'quotedServerId':
            event.pop(field, None)
    event['isQuoteOfSelf'] = False
    if revoked:
        event['quotedRevoked'] = True
    else:
        event['quotedUnavailable'] = True


def parse_quote_meta(text: str, *, sticker_out: dict | None = None) -> dict:
    result = {'quotedServerId': '', 'quotedType': 0,
              'quotedSenderName': '', 'quotedFilename': ''}
    text = _sticker_xml(text)
    if not text:
        return result
    try:
        root = ET.fromstring(text)
        ref = root if root.tag == 'refermsg' else root.find('.//refermsg')
        if ref is None:
            return result
        result['quotedServerId'] = (ref.findtext('svrid') or '').strip()
        result['quotedSenderName'] = ref.findtext('displayname') or ''
        try:
            result['quotedType'] = int(ref.findtext('type') or 0)
        except ValueError:
            pass
        content = ref.find('content')
        if content is not None and (result['quotedType'] & 0xffffffff) == 49:
            raw = ET.tostring(content[0], encoding='unicode') if len(content) else content.text
            forward = parse_forward(raw, result['quotedType'] >> 32 == 19)
            if forward:
                result['quotedForward'] = forward
                return result
        if result['quotedType'] == 47 and content is not None and sticker_out is not None:
            value = ET.tostring(content, encoding='unicode') if len(content) else (content.text or '')
            sticker_out.update(parse_sticker_meta(value.strip()))
        if result['quotedType'] != 49 or content is None:
            return result
        if len(content):
            nested = content
        else:
            value = _sticker_xml(content.text or '')
            if not value or _XML_DECLARATION.search(value):
                return result
            nested = ET.fromstring(value)
        appmsg = nested if nested.tag == 'appmsg' else nested.find('.//appmsg')
        if appmsg is not None:
            app_type = (appmsg.findtext('type') or '').strip()
            if app_type == '8' and sticker_out is not None:
                sticker_out.update(_app_sticker_meta(appmsg))
                sticker_out['type'] = 'sticker'
            elif app_type == '6':
                title = appmsg.find('title')
                if title is not None:
                    result['quotedFilename'] = ''.join(title.itertext()).strip()
    except (ET.ParseError, ValueError):
        match = re.search(r'<refermsg\b[^>]*>(.*?)</refermsg\s*>', text, re.S)
        if not match:
            return result
        body = match.group(1)
        value = _quote_field(body, 'content').strip()
        # Exclude nested appmsg fields before reading the reference type.
        fields = re.sub(r'<content\b[^>]*>.*?</content\s*>', '', body, count=1, flags=re.S)
        svr_id = _quote_field(fields, 'svrid').strip()
        if re.fullmatch(r'[0-9]{1,20}', svr_id):
            result['quotedServerId'] = svr_id
        result['quotedSenderName'] = _quote_field(fields, 'displayname')
        kind = _quote_field(fields, 'type').strip()
        if re.fullmatch(r'[0-9]{1,10}', kind):
            result['quotedType'] = int(kind)
        if result['quotedType'] == 47 and sticker_out is not None:
            sticker_out.update(parse_sticker_meta(value))
        if result['quotedType'] == 49:
            value = _sticker_xml(value)
            if not value or _XML_DECLARATION.search(value):
                return result
            app = re.search(r'<appmsg\b[^>]*>(.*?)</appmsg\s*>', value, re.S)
            if app:
                app_type = _quote_field(app.group(1), 'type').strip()
                if app_type == '8' and sticker_out is not None:
                    sticker_out.update(_app_sticker_meta(app.group(1)))
                    sticker_out['type'] = 'sticker'
                elif app_type == '6':
                    result['quotedFilename'] = _quote_field(app.group(1), 'title').strip()
    return result


def _parse_self_names(raw: str | None = None) -> tuple[str, ...]:
    source = raw if raw is not None else os.environ.get('WECHAT_SELF_NAMES', '')
    return tuple(name.strip() for name in source.split(',') if name.strip())


def is_at_self(text: str, self_id: str, self_names: tuple[str, ...] = ()) -> bool:
    candidates = [item for item in (self_id, *self_names) if item]
    for name in candidates:
        if re.search(
            r'(?<![A-Za-z0-9_.-])@' + re.escape(name) + r'(?=[\s\u2005\u00a0,，.。!！?？:：;；]|$)',
            text,
            re.IGNORECASE,
        ):
            return True
    return False


def _iter_protobuf_fields(data: bytes):
    i, n = 0, len(data)
    while i < n:
        tag = 0
        shift = 0
        while i < n and shift <= 63:
            byte = data[i]
            i += 1
            tag |= (byte & 0x7F) << shift
            if not (byte & 0x80):
                break
            shift += 7
        else:
            break
        field_num, wire_type = tag >> 3, tag & 7
        if field_num <= 0:
            break
        if wire_type == 0:
            val = 0
            shift = 0
            while i < n and shift <= 63:
                byte = data[i]
                i += 1
                val |= (byte & 0x7F) << shift
                if not (byte & 0x80):
                    break
                shift += 7
            else:
                break
            yield field_num, wire_type, val
        elif wire_type == 2:
            length = 0
            shift = 0
            while i < n and shift <= 35:
                byte = data[i]
                i += 1
                length |= (byte & 0x7F) << shift
                if not (byte & 0x80):
                    break
                shift += 7
            else:
                break
            if length < 0 or i + length > n:
                break
            yield field_num, wire_type, data[i:i + length]
            i += length
        elif wire_type == 5:
            if i + 4 > n:
                break
            yield field_num, wire_type, data[i:i + 4]
            i += 4
        elif wire_type == 1:
            if i + 8 > n:
                break
            yield field_num, wire_type, data[i:i + 8]
            i += 8
        else:
            break


def parse_chatroom_nicks(ext_buffer) -> dict[str, str]:
    """Extract {member_wxid: group_display_name} from WeChat 4.x chat_room.ext_buffer."""
    if not isinstance(ext_buffer, (bytes, bytearray, memoryview)) or not ext_buffer:
        return {}
    raw = bytes(ext_buffer)
    nicks: dict[str, str] = {}
    for field_num, wire_type, payload in _iter_protobuf_fields(raw):
        if field_num != 1 or wire_type != 2 or not isinstance(payload, bytes):
            continue
        wxid = ''
        display_name = ''
        for sub_field, sub_wire, sub_val in _iter_protobuf_fields(payload):
            if sub_wire != 2 or not isinstance(sub_val, bytes):
                continue
            if sub_field == 1:
                wxid = sub_val.decode('utf-8', errors='replace').strip()
            elif sub_field == 2:
                display_name = sub_val.decode('utf-8', errors='replace').strip()
        if wxid:
            nicks[wxid] = display_name
    return nicks


_WCPAY_STRICT_AMOUNT_RE = re.compile(
    r'^\s*(?:[￥¥]\s*)?((?:0|[1-9][0-9]{0,2}(?:,[0-9]{3})+|[1-9][0-9]*)(?:\.[0-9]{1,2})?)\s*$'
)
_WCPAY_SENDID_RE = re.compile(r'[?&]sendid=([A-Za-z0-9_-]+)')
_WCPAY_SENDUSER_RE = re.compile(r'[?&]sendusername=([^&<>"\'\s]+)')


def parse_strict_amount(raw: str) -> str:
    """Strictly validate positive CNY amount string and return normalized 'X.XX' or ''."""
    m = _WCPAY_STRICT_AMOUNT_RE.match(str(raw or ''))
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


def _xml_tag_text(xml_text: str, tag: str) -> str:
    m = re.search(
        rf'<{tag}\b[^>]*>\s*(?:<!\[CDATA\[(.*?)\]\]>|([^<]*))\s*</{tag}\s*>',
        xml_text,
        re.S | re.I,
    )
    if not m:
        return ''
    return html.unescape((m.group(1) if m.group(1) is not None else m.group(2)) or '').strip()


def parse_wcpay_meta(xml_text: str) -> dict:
    """Parse WeChat transfer (type 2000) and red packet (type 2001) appmsg XML."""
    if not xml_text or ('<wcpayinfo' not in xml_text and '<appmsg' not in xml_text):
        return {}
    app_match = re.search(r'<appmsg\b[^>]*>(.*?)</appmsg\s*>', xml_text, re.S | re.I)
    if not app_match:
        return {}
    app_body = app_match.group(1)
    pay_match = re.search(r'<wcpayinfo\b[^>]*>(.*?)</wcpayinfo\s*>', app_body, re.S | re.I)
    if not pay_match:
        return {}
    pay_body = pay_match.group(1)
    app_type = _xml_tag_text(app_body, 'type').strip()
    if app_type == '2000':
        fee_desc = _xml_tag_text(pay_body, 'feedesc')
        amount = parse_strict_amount(fee_desc)
        try:
            invalid_time = int(_xml_tag_text(pay_body, 'invalidtime') or 0)
        except ValueError:
            invalid_time = 0
        try:
            begin_time = int(_xml_tag_text(pay_body, 'begintransfertime') or 0)
        except ValueError:
            begin_time = 0
        return {
            'kind': 'transfer',
            'appType': '2000',
            'paySubtype': _xml_tag_text(pay_body, 'paysubtype'),
            'feeDesc': fee_desc,
            'amount': amount,
            'transferId': _xml_tag_text(pay_body, 'transferid'),
            'transactionId': _xml_tag_text(pay_body, 'transcationid'),
            'invalidTime': invalid_time,
            'beginTransferTime': begin_time,
            'payMemo': _xml_tag_text(pay_body, 'pay_memo'),
            'receiverUsername': _xml_tag_text(pay_body, 'receiver_username'),
            'payerUsername': _xml_tag_text(pay_body, 'payer_username'),
        }
    if app_type == '2001':
        url = _xml_tag_text(pay_body, 'nativeurl') or _xml_tag_text(pay_body, 'url') or _xml_tag_text(app_body, 'url')
        send_id_m = _WCPAY_SENDID_RE.search(url)
        send_user_m = _WCPAY_SENDUSER_RE.search(url)
        title = (
            _xml_tag_text(pay_body, 'receivertitle')
            or _xml_tag_text(pay_body, 'sendertitle')
            or _xml_tag_text(app_body, 'title')
            or '微信红包'
        )
        return {
            'kind': 'red_packet',
            'appType': '2001',
            'title': title,
            'sceneText': _xml_tag_text(pay_body, 'scenetext') or '微信红包',
            'sendId': send_id_m.group(1) if send_id_m else '',
            'sendUsername': send_user_m.group(1) if send_user_m else '',
        }
    return {}


_PAT_USERNAME_RE = re.compile(r'[A-Za-z0-9_@.\-]{1,128}')
_PAT_CONTROL_RE = re.compile(
    r'[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]')
_PAT_BRACKETS = {ord(c): None for c in '[]［］【】〔〕〖〗<>＜＞'}
_PAT_DIRECTIVE_RE = re.compile(
    r'(?:CTRL|NEON_REQ(?:UEST)?|STICKER|ATTACH_(?:IMG|IMAGE|FILE)|SKIP|SYSTEM|ADMIN)\s*[:：]', re.I)
_PAT_SYSMSG_RE = re.compile(r'<sysmsg\b[^>]*\btype\s*=\s*["\']pat["\']', re.I)
PAT_LOCAL_TYPE = (62 << 32) | 49
PAT_SUFFIX_MAX_CHARS = 60
PAT_NAME_MAX_CHARS = 32


def sanitize_pat_label(value, limit: int = PAT_SUFFIX_MAX_CHARS) -> str:
    """Make untrusted pat suffixes / display names inert for prompts and logs."""
    if not isinstance(value, str) or not value:
        return ''
    value = unicodedata.normalize('NFKC', value[:4096])
    value = ''.join(' ' if unicodedata.category(ch) in ('Cc', 'Cf', 'Zl', 'Zp') else ch for ch in value)
    value = _PAT_CONTROL_RE.sub(' ', value).translate(_PAT_BRACKETS)
    previous = None
    while previous != value:
        previous = value
        value = _PAT_DIRECTIVE_RE.sub('', value)
    value = ' '.join(value.split())
    return value[:max(0, int(limit))].strip()


def _pat_username(value: str) -> str:
    value = (value or '').strip()
    return value if _PAT_USERNAME_RE.fullmatch(value) else ''


def parse_pat_meta(xml_text: str) -> dict:
    """Parse WeChat 4.x pat ("tickle") XML.

    Primary format: ``<appmsg><type>62</type><patinfo>...</patinfo></appmsg>``
    (local_type ``(62 << 32) | 49``). Fallback: ``<sysmsg type="pat">`` wrapping a ``<pat>`` node.
    """
    if not isinstance(xml_text, str) or not xml_text or len(xml_text) > 200_000 or '\x00' in xml_text:
        return {}
    if _XML_DECLARATION.search(xml_text):
        return {}
    body = ''
    title = ''
    app = re.search(r'<appmsg\b[^>]*>(.*?)</appmsg\s*>', xml_text, re.S | re.I)
    if app:
        app_body = app.group(1)
        info = re.search(r'<patinfo\b[^>]*>(.*?)</patinfo\s*>', app_body, re.S | re.I)
        if info and _xml_tag_text(app_body, 'type').strip() == '62':
            body = info.group(1)
            title = _xml_tag_text(app_body, 'title')
    if not body:
        system = re.search(r'<sysmsg\b[^>]*\btype\s*=\s*["\']pat["\'][^>]*>(.*?)</sysmsg\s*>',
                           xml_text, re.S | re.I)
        if system:
            scope = system.group(1)
            node = re.search(r'<pat\b[^>]*>(.*?)</pat\s*>', scope, re.S | re.I)
            body = node.group(1) if node else scope
    if not body:
        return {}
    from_user = _pat_username(_xml_tag_text(body, 'fromusername'))
    patted_user = _pat_username(_xml_tag_text(body, 'pattedusername'))
    if not from_user or not patted_user:
        return {}
    title = title or _xml_tag_text(body, 'title')
    title = ' '.join(_PAT_CONTROL_RE.sub(' ', html.unescape(title or '')).split())[:200]
    return {
        'fromUsername': from_user,
        'pattedUsername': patted_user,
        'chatUsername': _pat_username(_xml_tag_text(body, 'chatusername')),
        'patSuffix': sanitize_pat_label(_xml_tag_text(body, 'patsuffix'), PAT_SUFFIX_MAX_CHARS),
        'title': title,
    }


def _format_pat_text(pat_meta: dict, self_id: str, display) -> str:
    patter = pat_meta.get('fromUsername', '')
    target = pat_meta.get('pattedUsername', '')
    suffix = pat_meta.get('patSuffix', '')
    suffix_part = f'（{suffix}）' if suffix else ''
    who = '你' if patter and patter == self_id else (display(patter) or '有人')
    if target and self_id and target == self_id:
        whom = '自己' if patter == target else '你'
    elif target and target == patter:
        whom = '自己'
    else:
        whom = display(target) or '某人'
    return f'[拍一拍: {who} 拍了拍{whom}{suffix_part}]'


def parse_message(row: dict, chat: dict, names: dict[int, str],
                  contacts: dict[str, str], self_id: str,
                  self_names: tuple[str, ...] = (),
                  group_nicks: dict[str, str] | None = None) -> dict:
    quoted_sticker = {}
    event = _parse_message_impl(row, chat, names, contacts, self_id, self_names, group_nicks, quoted_sticker)
    if quoted_sticker and isinstance(event, dict):
        event['quotedAttachment'] = quoted_sticker
    return event


def _parse_message_impl(row, chat, names, contacts, self_id, self_names, group_nicks, quoted_sticker):
    chat_id = chat['chatId']
    local_type = int(row['local_type'] or 0)
    sender = names.get(int(row['real_sender_id'] or 0), '')
    raw = row.get('message_content')
    if raw is None or raw == '' or raw == b'':
        raw = row.get('compress_content')
    text = decode_content(raw)
    is_appmsg = (local_type & 0xFFFFFFFF) == 49
    if chat['isGroup'] and (local_type in (1, 47, 48) or local_type in _VIDEO_TYPES or is_appmsg):
        prefix = _GROUP_SENDER_PREFIX.match(text)
        if prefix:
            if local_type == 1 or not sender:
                sender = prefix.group(1)
            text = text[prefix.end():]
    if local_type == 48:
        text = '[位置]'
    is_known_pat_type = local_type == PAT_LOCAL_TYPE
    pat_meta = {}
    if is_known_pat_type:
        pat_meta = parse_pat_meta(text)
    elif local_type in (10000, 10002) and _PAT_SYSMSG_RE.search(text) and '<revokemsg' not in text:
        pat_meta = parse_pat_meta(text)
    notice = {}
    if pat_meta:
        pass  # Structured pat data must not be flattened by generic system notices.
    elif is_known_pat_type:
        # Malformed or incomplete pat record must never downgrade into normal appmsg/chat.
        is_appmsg = False
        sender = 'system'
        text = '[拍一拍]'
    elif local_type == 10000:
        notice = _parse_system_notice(text)
    elif '<sysmsg' in text or '<revokemsg' in text:
        notice = parse_revoke_meta(text)
    is_pat_self = False
    if pat_meta:
        if pat_meta.get('fromUsername'):
            sender = pat_meta['fromUsername']
        is_pat_self = bool(pat_meta.get('pattedUsername') and self_id and
                           pat_meta['pattedUsername'] == self_id)
        is_appmsg = False

        def _pat_display(username: str) -> str:
            if not username:
                return ''
            nick = group_nicks.get(username, '') if (chat['isGroup'] and group_nicks) else ''
            return sanitize_pat_label(nick or contacts.get(username, '') or username, PAT_NAME_MAX_CHARS)

        text = _format_pat_text(pat_meta, self_id, _pat_display)
    if notice:
        text = notice.pop('text')
        is_appmsg = False
    is_app_sticker = is_appmsg and (local_type >> 32) == 8 and not notice
    sticker_meta = parse_sticker_meta(text) if (local_type == 47 or is_app_sticker) and not notice else {}
    if is_app_sticker:
        text = '[动图表情]'
        is_appmsg = False
    wcpay_meta = {}
    if is_appmsg and not notice and ((local_type >> 32) in (2000, 2001) or '<wcpayinfo' in text):
        wcpay_meta = parse_wcpay_meta(text)
        if wcpay_meta.get('kind') == 'transfer':
            is_appmsg = False
            receiver = wcpay_meta.get('receiverUsername', '')
            pay_subtype = wcpay_meta.get('paySubtype', '')
            fee_desc = wcpay_meta.get('feeDesc') or (f"￥{wcpay_meta['amount']}" if wcpay_meta.get('amount') else '')
            memo = wcpay_meta.get('payMemo', '')
            effective_sender = sender or ('' if chat['isGroup'] else chat_id)
            payer = wcpay_meta.get('payerUsername', '')
            is_for_self = bool(receiver and self_id and receiver == self_id)
            is_pending = pay_subtype == '1'
            sender_known_other = bool(effective_sender and effective_sender != self_id and payer != self_id)
            is_claimable = bool(
                is_for_self and is_pending and sender_known_other
                and wcpay_meta.get('amount') and wcpay_meta.get('transferId')
            )
            wcpay_meta['isForSelf'] = is_for_self
            wcpay_meta['isPending'] = is_pending
            wcpay_meta['isClaimable'] = is_claimable
            memo_part = f'，备注：{memo}' if memo else ''
            if is_claimable:
                text = f'[微信转账 待收款 {fee_desc}{memo_part}]'
            elif pay_subtype == '3':
                text = f'[微信转账 已收款 {fee_desc}]'
            elif pay_subtype == '4':
                text = f'[微信转账 已退还 {fee_desc}]'
            elif is_pending and not is_for_self:
                text = f'[微信转账（发给他人） {fee_desc}]'
            else:
                text = f'[微信转账 {fee_desc}{memo_part}]'
        elif wcpay_meta.get('kind') == 'red_packet':
            is_appmsg = False
            greeting = wcpay_meta.get('title') or '微信红包'
            text = f'[收到微信红包: {greeting}（电脑端暂不支持拆/抢红包，需手机端领取）]'
    forward = parse_forward(text, local_type >> 32 == 19) if is_appmsg and local_type >> 32 in (0, 19) else ''
    if forward:
        text = forward
        is_appmsg = False
    file_title = ''
    if is_appmsg and not notice and (local_type >> 32) in (0, 6):
        app = _wx_appmsg(_wx_xml_root(text))
        if app is not None:
            subtype = (app.findtext('type') or '').strip()
            title = (app.findtext('title') or '').strip()
            if ((subtype == '6' or (not subtype and local_type >> 32 == 6))
                    and not re.search(r'[\\/:*?"<>|\x00-\x1f]', title)
                    and not (app.findtext('url') or '').strip() and app.find('refermsg') is None
                    and title == _wx_safe_filename(title)):
                file_title = title
    quote_meta = parse_quote_meta(text, sticker_out=quoted_sticker) if is_appmsg else {
        'quotedServerId': '', 'quotedType': 0,
        'quotedSenderName': '', 'quotedFilename': ''}
    is_quoted_app_sticker = (
        quote_meta['quotedType'] == 49 and quoted_sticker.get('type') == 'sticker'
    )
    server_id = str(row.get('server_id') or '')
    if re.fullmatch(r'-?[0-9]{1,20}', server_id):
        server_id = str((int(server_id) & ((1 << 64) - 1)) or '')
    quoted = ''
    if is_appmsg:
        text, quoted = parse_quote(text)
        kind = quote_meta['quotedType']
        quoted_forward = quote_meta.pop('quotedForward', '')
        if not quoted_forward and (kind & 0xffffffff) == 49 and 'recorditem' in quoted:
            quoted_forward = parse_forward(quoted, kind >> 32 == 19)
        if kind == 47 or is_quoted_app_sticker:
            if not quoted_sticker:
                quoted_sticker.update(parse_sticker_meta(quoted))
            for field in ('md5', 'cdnUrl', 'thumbUrl', 'encryptUrl', 'aesKey'):
                quoted_sticker.setdefault(field, '')
            quoted_sticker.update(type='sticker', svrId=quote_meta['quotedServerId'])
        filename = quote_meta['quotedFilename']
        if quoted_forward:
            quoted = quoted_forward
        elif kind == 48 or re.search(r'(?:<|&lt;)location\b', quoted, re.I):
            quoted = '[位置]'
        elif is_quoted_app_sticker:
            quoted = '[动图表情]'
        elif kind in _MEDIA_LABELS:
            quoted = _MEDIA_LABELS[kind]
        elif kind == 49 and filename:
            quoted = f'[文件: {filename}]'
        elif kind == 49:
            nested_preview = _wx_quote_preview(quoted, kind)
            if nested_preview:
                quoted = nested_preview
        if re.search(r'(?:<|&lt;)(?:\?xml\b|msg\b|img\b|emoji\b|appmsg\b|voicemsg\b|videomsg\b)|\b(?:aeskey|cdnbigimgurl|cdnvideourl)\s*=', quoted, re.I):
            recovered = _wx_quote_preview(quoted, kind)
            quoted = recovered or '[引用内容]'
    elif local_type in _MEDIA_LABELS and not notice:
        text = _MEDIA_LABELS[local_type]
    if not sender:
        sender = 'system' if chat['isGroup'] else chat_id
    self_group_nick = group_nicks.get(self_id, '') if (chat['isGroup'] and group_nicks) else ''
    self_aliases = tuple(dict.fromkeys(
        item for item in (self_group_nick, contacts.get(self_id, ''), *self_names) if item
    ))
    quoted_sender = normalize_text(quote_meta['quotedSenderName']).casefold()
    is_quote_of_self = bool(
        is_appmsg and quoted_sender and any(
            quoted_sender == normalize_text(alias).casefold()
            for alias in (self_id, *self_aliases) if alias
        )
    )
    sender_group_nick = group_nicks.get(sender, '') if (chat['isGroup'] and group_nicks) else ''
    attachments = []
    if is_app_sticker or (local_type == 47 and any(
            sticker_meta.get(k) for k in ('cdnUrl', 'thumbUrl', 'encryptUrl', 'md5'))):
        attachments.append({'type': 'sticker', **sticker_meta, 'svrId': server_id,
                            'localId': int(row['local_id'])})
    elif local_type == 3 or local_type in _VIDEO_TYPES:
        attachments.append({'type': 'image' if local_type == 3 else 'video', 'svrId': server_id,
                            'localId': int(row['local_id'])})
    elif file_title:
        text = file_title
        attachments.append({'type': 'file', 'filename': text, 'svrId': server_id,
                            'localId': int(row['local_id'])})
    quoted_attachment = None
    if is_quoted_app_sticker:
        quoted_attachment = quoted_sticker
    elif quote_meta['quotedType'] in _VIDEO_TYPES:
        quoted_attachment = {'type': 'video', 'svrId': quote_meta['quotedServerId']}
    elif quote_meta['quotedType'] == 3:
        quoted_attachment = {'type': 'image', 'svrId': quote_meta['quotedServerId']}
    elif quote_meta['quotedType'] == 49 and quote_meta['quotedFilename']:
        quoted_attachment = {'type': 'file', 'svrId': quote_meta['quotedServerId'],
                             'filename': quote_meta['quotedFilename']}
    mentioned_wxids = _parse_at_user_list(row.get('source', ''))
    return {
        'messageId': f"{chat_id}:{int(row['local_id'])}",
        'chatId': chat_id,
        'chatName': chat['chatName'],
        'isGroup': chat['isGroup'],
        'senderId': sender,
        'senderName': sender_group_nick or contacts.get(sender, sender),
        'selfId': self_id,
        'isSelf': sender == self_id,
        'isFileHelper': chat_id == 'filehelper',
        'isAtSelf': not pat_meta and (self_id in mentioned_wxids or (not forward and is_at_self(text, self_id, self_aliases))),
        'mentions': [{'userId': uid, 'name': (group_nicks or {}).get(uid) or contacts.get(uid) or uid}
                     for uid in mentioned_wxids],
        'isQuoteOfSelf': is_quote_of_self,
        'localType': local_type,
        'text': text,
        'quotedText': quoted,
        'serverId': server_id,
        **quote_meta,
        **notice,
        'attachments': [] if notice else attachments,
        'quotedAttachment': quoted_attachment,
        **({'wcpay': wcpay_meta} if wcpay_meta else {}),
        **({'pat': {
            'fromUsername': pat_meta.get('fromUsername', ''),
            'pattedUsername': pat_meta.get('pattedUsername', ''),
            'patSuffix': pat_meta.get('patSuffix', ''),
            'isPatSelf': is_pat_self,
        }} if pat_meta else {}),
        'timestamp': int(row['create_time'] or 0) * 1000,
    }


class SnapshotCache:
    """Read an explicitly configured plain SQLite export, read only."""
    def __init__(self, db_dir):
        self.db_dir = Path(db_dir).resolve(strict=True)
    def read(self, relative, operation):
        path = (self.db_dir / relative).resolve(strict=True)
        if not path.is_relative_to(self.db_dir):
            raise ValueError("Invalid export path")
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            db.execute("PRAGMA query_only=ON")
            db.execute("PRAGMA trusted_schema=OFF")
            db.row_factory = sqlite3.Row
            return operation(db)
        finally:
            db.close()
    def close(self):
        pass


class EchoGuard:
    def __init__(self, self_id: str, clock: Callable = time.monotonic):
        self.self_id = self_id
        self.clock = clock
        self._lock = threading.Lock()
        self._recent: deque[tuple[float, str]] = deque()
        self._last_filehelper: float | None = None

    def record_send(self, chat_id: str, text: str = '') -> None:
        if chat_id != 'filehelper':
            return
        with self._lock:
            now = self.clock()
            self._last_filehelper = now
            self._prune(now)
            if text:
                self._recent.append((now, hashlib.sha256(normalize_text(text).encode()).hexdigest()))

    def _prune(self, now: float) -> None:
        while self._recent and now - self._recent[0][0] > 120:
            self._recent.popleft()

    def should_skip(self, event: dict) -> bool:
        if event.get('eventType') == 'revoke' and event.get('localType') in (10000, 10002):
            return False
        if event.get('pat') and event.get('senderId') not in (None, '', 'system'):
            return event['senderId'] == self.self_id
        if event.get('localType') in (10000, 10002) or event.get('senderId') == 'system':
            return True
        if event['chatId'] != 'filehelper':
            return event['senderId'] == self.self_id
        with self._lock:
            now = self.clock()
            self._prune(now)
            if self._last_filehelper is not None and now - self._last_filehelper <= 12:
                return True
            fingerprint = hashlib.sha256(normalize_text(event['text']).encode()).hexdigest()
            return any(saved == fingerprint for _, saved in self._recent)


MEDIA_LIMIT = 50 * 1024 * 1024
V2_MAGIC = b'\x07\x08V2\x08\x07'


def _image_format(data: bytes) -> tuple[str, str] | None:
    if data.startswith(b'\xff\xd8\xff'):
        return 'jpg', 'image/jpeg'
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'png', 'image/png'
    if data.startswith((b'GIF87a', b'GIF89a')):
        return 'gif', 'image/gif'
    if data.startswith(b'RIFF') and data[8:12] == b'WEBP':
        return 'webp', 'image/webp'
    return None


def _wxgf_jpeg(rgb) -> bytes:
    from PIL import Image
    limit = 8_500_000
    quality = 92
    while True:
        output = io.BytesIO()
        rgb.save(output, format='JPEG', quality=quality, optimize=True)
        size = output.tell()
        if size <= limit:
            return output.getvalue()
        if quality == 92:
            quality = 85
            continue
        # Preserve aspect ratio and reduce only as much as the byte excess suggests.
        if rgb.size == (1, 1):
            raise ValueError('Cannot reduce WXGF image further')
        scale = min(0.95, math.sqrt(limit / size) * 0.98)
        rgb.thumbnail((max(1, int(rgb.width * scale)), max(1, int(rgb.height * scale))),
                      getattr(Image, 'Resampling', Image).LANCZOS)


def _wxgf_streams(data: bytes) -> list[bytes]:
    # EXIF/ICC data can contain earlier start-code lookalikes. Prefer the VPS.
    vps = b'\x00\x00\x00\x01\x40\x01'
    offset = data.find(vps)
    streams = []
    while offset >= 0 and len(streams) < 4:
        end = data.find(vps, offset + len(vps))
        streams.append(data[offset:end if end >= 0 else None])
        offset = end
    if streams:
        return sorted(streams, key=len, reverse=True)
    for marker in (b'\x00\x00\x00\x01', b'\x00\x00\x01'):
        offset = data.find(marker)
        if offset >= 0:
            return [data[offset:]]
    raise ValueError('WXGF payload has no HEVC start code')


def _decode_wxgf_stream(stream: bytes, ffmpeg_bin: str, timeout_sec: float) -> bytes:
    try:
        result = subprocess.run(
            [ffmpeg_bin, '-hide_banner', '-loglevel', 'error', '-f', 'hevc',
             '-i', 'pipe:0', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'],
            input=stream, capture_output=True, timeout=timeout_sec, check=False)
    except subprocess.TimeoutExpired as exc:
        raise ValueError('WXGF ffmpeg decode timed out') from exc
    except FileNotFoundError as exc:
        raise ValueError('WXGF decoder ffmpeg not found') from exc
    except OSError as exc:
        raise ValueError('Cannot run ffmpeg for WXGF image') from exc
    if result.returncode:
        raise ValueError(f'WXGF ffmpeg decode failed (exit {result.returncode})')

    png = result.stdout
    # Enforce the pixel limit even when Pillow is unavailable or cannot load the PNG.
    if (not isinstance(png, bytes) or _image_format(png) != ('png', 'image/png')
            or png[8:16] != b'\0\0\0\rIHDR' or len(png) < 57
            or not png.endswith(b'\0\0\0\0IEND\xaeB\x60\x82')):
        raise ValueError('WXGF ffmpeg returned an invalid PNG')
    width, height = struct.unpack_from('>II', png, 16)
    if not width or not height or width * height > 64_000_000:
        raise ValueError('Invalid WXGF image dimensions')
    return png


def _wxgf_with_alpha(image, stream: bytes, ffmpeg_bin: str, deadline: float) -> bytes | None:
    try:
        from PIL import Image
        remaining = deadline - time.monotonic()
        if remaining <= 0 or image.mode != 'RGB':
            return None
        mask = _decode_wxgf_stream(stream, ffmpeg_bin, remaining)
        if mask[25] != 0:
            return None
        with Image.open(io.BytesIO(mask)) as alpha:
            if alpha.mode != 'L' or alpha.size != image.size:
                return None
            low, high = alpha.getextrema()
            if low < 255 and high > 0:
                image.putalpha(alpha)
                output = io.BytesIO()
                image.save(output, format='PNG')
                if output.tell() <= 9_500_000:
                    return output.getvalue()
    except Exception:
        # Alpha is optional. Keep the original color PNG if Pillow cannot merge it.
        pass
    return None


def decode_wxgf_image(data: bytes, *, ffmpeg_bin: str = 'ffmpeg',
                      timeout_sec: float = 15.0) -> tuple[bytes, str, str]:
    if not isinstance(data, (bytes, bytearray)) or not data.startswith(b'wxgf'):
        raise ValueError('Invalid WXGF image')
    if len(data) > MEDIA_LIMIT:
        raise ValueError('WXGF image exceeds 50 MB')

    # WXGF v12 can put a tiny white alpha mask before the actual picture.
    # Share one timeout across all attempts, including the optional mask.
    streams = _wxgf_streams(data)
    deadline = time.monotonic() + timeout_sec
    png = None
    for i, stream in enumerate(streams):
        remaining = deadline - time.monotonic() if i else timeout_sec
        if remaining <= 0:
            break
        try:
            candidate = _decode_wxgf_stream(stream, ffmpeg_bin, remaining)
        except ValueError:
            if png is None and i == len(streams) - 1:
                raise
            continue
        if candidate[25] in (2, 6):
            png = candidate
            break
        if png is None:
            png = candidate
    if png is None:
        raise ValueError('WXGF ffmpeg decode timed out')
    width, height = struct.unpack_from('>II', png, 16)

    try:
        from PIL import Image
        with Image.open(io.BytesIO(png)) as image:
            if image.format == 'PNG' and image.size == (width, height):
                image.load()
                if png[25] == 2 and i == 0 and len(streams) == 2 and len(streams[1]) < len(streams[0]):
                    merged = _wxgf_with_alpha(image, streams[1], ffmpeg_bin, deadline)
                    if merged:
                        return merged, 'png', 'image/png'
                if len(png) <= 3_000_000:
                    return png, 'png', 'image/png'
                return _wxgf_jpeg(image.convert('RGB')), 'jpg', 'image/jpeg'
    except Exception as exc:
        if len(png) <= 9_500_000:
            return png, 'png', 'image/png'
        raise ValueError('Cannot convert WXGF image within the upload limit') from exc
    raise ValueError('WXGF ffmpeg returned inconsistent PNG metadata')


def _packed_strings(data, outer: int) -> list[str]:
    if not isinstance(data, (bytes, bytearray, memoryview)):
        return []
    result = []
    for number, wire, payload in _iter_protobuf_fields(bytes(data)):
        if number == outer and wire == 2:
            for sub_number, sub_wire, value in _iter_protobuf_fields(payload):
                if sub_number == 1 and sub_wire == 2:
                    try:
                        result.append(value.decode('utf-8'))
                    except UnicodeDecodeError:
                        pass
    return result


def _media_filename(value: str) -> str:
    if (not value or value in ('.', '..') or '/' in value or '\\' in value
            or '\x00' in value or Path(value).is_absolute()):
        raise ValueError('Invalid media filename')
    return value


def _media_candidate(root: Path, path: Path) -> Path | None:
    try:
        resolved = path.resolve(strict=True)
        if not resolved.is_relative_to(root):
            return None
        info = resolved.stat()
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MEDIA_LIMIT:
            return None
        return resolved
    except (OSError, RuntimeError):
        return None


def _video_detail_name(connection, message_id) -> str:
    """Optional detail index. Trust only a unique, literal native MP4 basename."""
    if not message_id:
        return ''
    try:
        # The detail table has no chat predicate. Never join an ambiguous id.
        if len(connection.execute(
                'SELECT 1 FROM MessageResourceInfo WHERE message_id = ? LIMIT 2',
                (message_id,)).fetchall()) != 1:
            return ''
        rows = connection.execute(
            'SELECT packed_info FROM MessageResourceDetail WHERE message_id = ? LIMIT 9',
            (message_id,)).fetchall()
        if len(rows) > 8:
            return ''
        names = {name for row in rows for name in _packed_strings(row['packed_info'], 1)
                 if re.fullmatch(r'[0-9a-fA-F]{32}(?:_raw)?\.mp4', name)}
        return names.pop() if len(names) == 1 else ''
    except (sqlite3.Error, ValueError, TypeError, OverflowError):
        return ''


def _video_size(path: Path) -> int:
    """Reject visibly unfinished MP4s. Stream validation still belongs to ffprobe."""
    with path.open('rb') as handle:
        before = os.fstat(handle.fileno())
        size = before.st_size
        if not stat.S_ISREG(before.st_mode) or not 16 <= size <= MEDIA_LIMIT:
            return 0
        offset = 0
        boxes = set()
        # Only inspect top-level headers, never scan the media payload for tags.
        for _ in range(4096):
            handle.seek(offset)
            header = handle.read(8)
            if len(header) != 8:
                return 0
            length, tag = struct.unpack('>I4s', header)
            header_size = 8
            if length == 1:
                extended = handle.read(8)
                if len(extended) != 8:
                    return 0
                length = int.from_bytes(extended, 'big')
                header_size = 16
            elif length == 0:
                length = size - offset
            if length < header_size or offset + length > size:
                return 0
            if not offset and (tag != b'ftyp' or length < header_size + 8):
                return 0
            if length > header_size and tag in (b'moov', b'mdat'):
                boxes.add(tag)
            offset += length
            if offset == size:
                after = os.fstat(handle.fileno())
                if (len(boxes) == 2 and after.st_size == size
                        and before.st_mtime_ns == after.st_mtime_ns
                        and before.st_ctime_ns == after.st_ctime_ns):
                    return size
                return 0
        return 0


def _image_folders(parent: Path, month: str, *parts: str) -> list[Path]:
    """Search the message month first, without listing a redirected directory."""
    if parent.resolve() != parent:
        return []
    folders = [parent / month] if month else []
    if parent.is_dir():
        folders.extend(folder for folder in sorted(parent.iterdir())
                       if re.fullmatch(r'\d{4}-\d{2}', folder.name) and folder.name != month)
    return [folder.joinpath(*parts) for folder in folders]


def _read_inbound_image(path: Path, self_id: str,
                        failed_wxgf: dict[bytes, str]) -> tuple[bytes, str, str]:
    with path.open('rb') as handle:
        raw = handle.read(MEDIA_LIMIT + 1)
    if len(raw) > MEDIA_LIMIT:
        raise ValueError('Image exceeds 50 MB')
    data = raw
    fmt = _image_format(data)
    if fmt:
        return data, *fmt
    if not data.startswith(b'wxgf'):
        raise ValueError('Unsupported image variant')
    # A partial download may change between polls. Retry only changed content
    # within this request and never retain the image or exception traceback.
    fingerprint = hashlib.sha256(data).digest()
    if fingerprint in failed_wxgf:
        raise ValueError(failed_wxgf[fingerprint])
    try:
        return decode_wxgf_image(data)
    except ValueError as exc:
        failed_wxgf[fingerprint] = str(exc)
        raise


def _save_inbound_image(stem: str, data: bytes, ext: str) -> Path:
    if not re.fullmatch(r'[0-9a-fA-F]{32}', stem) or ext not in ('jpg', 'png', 'gif', 'webp'):
        raise ValueError('Invalid inbound image filename')
    root = Path(tempfile.gettempdir()) / 'wechat-bridge-in'
    root.mkdir(mode=0o700, exist_ok=True)
    info = root.lstat()
    uid = os.getuid() if hasattr(os, 'getuid') else None
    if not stat.S_ISDIR(info.st_mode) or (uid is not None and info.st_uid != uid):
        raise ValueError('Unsafe inbound media directory')
    if uid is not None:
        root.chmod(0o700)
    cutoff = time.time() - 120
    for directory in root.iterdir():
        if not re.fullmatch(r'[0-9a-f]{32}', directory.name):
            continue
        try:
            info = directory.lstat()
            if (not stat.S_ISDIR(info.st_mode)
                    or (uid is not None and info.st_uid != uid)
                    or info.st_mtime >= cutoff):
                continue
            for old in directory.iterdir():
                if old.lstat().st_mtime < cutoff and not old.is_dir():
                    old.unlink()
            directory.rmdir()
        except OSError:
            pass
    directory = root / uuid.uuid4().hex
    directory.mkdir(mode=0o700)
    out = directory / f'{stem}.{ext}'
    pending = directory / '.pending'
    try:
        fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as handle:
            if hasattr(os, 'fchmod'):
                os.fchmod(handle.fileno(), 0o600)
            handle.write(data)
        pending.replace(out)
        return out
    except Exception:
        pending.unlink(missing_ok=True)
        directory.rmdir()
        raise


def _avatar_blob(db, uid):
    # WeChat builds differ in how they name the table in head_image.db.
    tables = db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name='head_image' DESC")
    for (name,) in tables:
        columns = {row[0] for row in db.execute('SELECT name FROM pragma_table_info(?)', (name,))}
        if {'username', 'image_buffer'} <= columns:
            table = name.replace('"', '""')
            row = db.execute(f'SELECT image_buffer FROM "{table}" WHERE username=?', (uid,)).fetchone()
            if row and isinstance(row[0], bytes):
                return row[0]
    return b''


def _avatar_download(url, timeout=5):
    parsed = urllib.parse.urlsplit(url)
    if (parsed.scheme not in ('http', 'https') or
            not re.fullmatch(r'[a-z0-9.-]+\.qlogo\.cn', parsed.netloc.lower())):
        return b''
    # Do not follow redirects to arbitrary hosts from a contact record.
    opener = urllib.request.build_opener(_NoAvatarRedirect)
    with opener.open(url, timeout=timeout) as response:
        return response.read(8 * 1024 * 1024 + 1)


class _NoAvatarRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class DBReader:
    def __init__(self, db_dir: str | Path | None = None,
                 self_id: str | None = None,
                 state_path: str | Path | None = None):
        configured = db_dir or os.environ.get('WECHAT_DB_DIR')
        if configured:
            self.db_dir = Path(configured).resolve()
        else:
            raise ValueError("Set WECHAT_DB_DIR to a plain local export")
        if not self.db_dir.is_dir():
            raise ValueError('WECHAT_DB_DIR is not a directory')
        self.self_id = self_id or os.environ.get('WECHAT_SELF_WXID')
        if not self.self_id:
            raise ValueError('WECHAT_SELF_WXID is required')
        self.cache = SnapshotCache(self.db_dir)
        self.state_path = Path(state_path or os.environ.get(
            'WECHAT_DRIVER_STATE', str(Path(__file__).with_name('state.json'))))
        self._lock = threading.RLock()
        self._marks: dict[str, tuple[int, int]] = {}
        self._dirty = False
        self._polling = False
        self._self_names = _parse_self_names()
        self._initialized = False
        self._load_state()

    def _load_state(self) -> None:
        try:
            data = json.loads(self.state_path.read_text(encoding='utf-8'))
            if data.get('selfWxid') == self.self_id:
                for chat_id, mark in data.get('watermarks', {}).items():
                    if (isinstance(chat_id, str) and isinstance(mark, list) and len(mark) == 2
                            and all(type(value) is int and value >= 0 for value in mark)):
                        self._marks[chat_id] = tuple(mark)
        except FileNotFoundError:
            pass
        except (ValueError, TypeError, AttributeError):
            LOG.warning('Ignoring invalid watermark state; startup will establish fresh watermarks')

    def _save_state(self) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        fd, staging = tempfile.mkstemp(prefix='.wechat-state-', dir=self.state_path.parent)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as handle:
                json.dump({'version': 1, 'selfWxid': self.self_id,
                           'watermarks': self._marks}, handle, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(staging, self.state_path)
        finally:
            if os.path.exists(staging):
                os.unlink(staging)

    def _flush_state(self) -> None:
        """Called with self._lock held; retain pending changes on failure."""
        if not self._dirty:
            return
        try:
            self._save_state()
        except Exception:
            LOG.warning('Could not save watermark state; retrying next poll', exc_info=True)
        else:
            self._dirty = False

    def contacts(self) -> dict[str, str]:
        with self._lock:
            return self.cache.read('contact/contact.db', lambda connection: {
                str(row['username']): str(row['remark'] or row['nick_name'] or row['username'])
                for row in connection.execute('SELECT username, nick_name, remark FROM contact')
            })

    def room_nicks(self) -> dict[str, dict[str, str]]:
        with self._lock:
            def read_rooms(connection):
                tables = {row[0] for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'")}
                if 'chat_room' not in tables:
                    return {}
                return {
                    str(row['username']): parse_chatroom_nicks(row['ext_buffer'])
                    for row in connection.execute('SELECT username, ext_buffer FROM chat_room')
                    if row['username']
                }
            return self.cache.read('contact/contact.db', read_rooms)

    def resolve_avatar(self, chat_id=None, user_id=None, target_name=None, owner_ids=None):
        name = (target_name or '').strip().lstrip('@').casefold()
        uid = user_id or ''
        if not uid and name in ('你', '自己', '助手', 'self'):
            uid = self.self_id
        if not uid and name in ('管理员', '主人', 'owner'):
            uid = next((v for v in owner_ids or [] if v and v != 'filehelper'), '')
        with self._lock:
            try:
                room = self.room_nicks().get(chat_id, {}) if chat_id else {}
            except (OSError, KeyError, ValueError, sqlite3.Error, RuntimeError):
                room = {}
            try:
                contacts = self.cache.read('contact/contact.db', lambda db: {
                    row['username']: dict(row) for row in db.execute(
                        'SELECT username, nick_name, remark, alias, big_head_url, small_head_url FROM contact')
                })
            except (OSError, KeyError, ValueError, sqlite3.Error, RuntimeError):
                contacts = {}
        in_group = bool(chat_id and chat_id.endswith('@chatroom'))
        if in_group and uid and uid != self.self_id and uid not in (owner_ids or []) and uid not in room:
            return {'ok': False, 'error': 'Avatar target not found'}
        if not uid and name:
            candidates = []
            for key in (room if in_group else dict.fromkeys([*room, *contacts])):
                fields = contacts.get(key, {})
                for value in (room.get(key), fields.get('nick_name'), fields.get('remark'), fields.get('alias')):
                    if value and name in value.casefold():
                        candidates.append((name != value.casefold(), key not in room, key))
            if candidates:
                candidates.sort()
                if len(candidates) == 1 or candidates[0][:2] != candidates[1][:2]:
                    uid = candidates[0][2]
        if not uid:
            return {'ok': False, 'error': 'Avatar target not found'}
        contact = contacts.get(uid, {})
        display = room.get(uid) or contact.get('remark') or contact.get('nick_name') or name or '用户'
        deadline = time.monotonic() + 5
        for source in ('big_head_url', 'small_head_url', 'image_buffer'):
            try:
                if source == 'image_buffer':
                    with self._lock:
                        data = self.cache.read('head_image/head_image.db', lambda db: _avatar_blob(db, uid))
                else:
                    if os.environ.get('WECHAT_ALLOW_AVATAR_DOWNLOAD') != '1':
                        continue
                    url = contact.get(source)
                    remaining = deadline - time.monotonic()
                    if not url or remaining <= 0:
                        continue
                    data = _avatar_download(url, timeout=remaining)
                fmt = _image_format(data)
                if not fmt or len(data) > 8 * 1024 * 1024:
                    continue
                ext, mime = fmt
                path = _save_inbound_image(uuid.uuid4().hex, data, ext)
                return dict(ok=True, path=str(path), filename=path.name, mimeType=mime,
                            username=uid, displayName=display, source=source)
            except (ValueError, KeyError, OSError, sqlite3.Error, TypeError, http.client.HTTPException, RuntimeError):
                continue
        return {'ok': False, 'error': 'Avatar unavailable'}

    def chats(self, contacts: dict[str, str] | None = None) -> list[dict]:
        with self._lock:
            if contacts is None:
                contacts = self.contacts()
            rows = self.cache.read('session/session.db', lambda connection: list(connection.execute(
                'SELECT username, summary, last_timestamp, unread_count FROM SessionTable')))
            result = []
            for row in rows:
                if not row['username']:
                    continue
                chat_id = str(row['username'])
                if is_system_chat(chat_id):
                    continue
                try:
                    summary = decode_content(row['summary'])
                except Exception:
                    LOG.warning('Could not decode summary for chat %s; using empty summary',
                                chat_id, exc_info=True)
                    summary = ''
                result.append({
                    'chatId': chat_id,
                    'chatName': contacts.get(chat_id, chat_id),
                    'isGroup': chat_id.endswith('@chatroom'),
                    'lastTimestamp': int(row['last_timestamp'] or 0),
                    'summary': summary,
                })
            return sorted(result, key=lambda chat: (-chat['lastTimestamp'], chat['chatId']))

    def _media_resource(self, chat_id: str, svr_id: str, local_id: int) -> dict | None:
        def read_resource(connection):
            parameters = [chat_id]
            if svr_id:
                number = int(svr_id)
                signed = number if number < (1 << 63) else number - (1 << 64)
                predicate = '(CAST(r.message_svr_id AS TEXT) = ? OR CAST(r.message_svr_id AS TEXT) = ?)'
                parameters.extend((str(number), str(signed)))
            else:
                predicate = 'r.message_local_id = ?'
                parameters.append(local_id)
            rows = list(connection.execute(
                'SELECT r.* FROM MessageResourceInfo r '
                'JOIN ChatName2Id c ON c.rowid = r.chat_id '
                'WHERE c.user_name = ? AND ' + predicate +
                ' ORDER BY r.message_create_time DESC LIMIT 2', parameters))
            if len(rows) > 1:
                raise ValueError('Ambiguous media identifier; use svrId')
            if not rows:
                return None
            result = dict(rows[0])
            result['filenames'] = []
            if int(result['message_local_type']) in _VIDEO_TYPES:
                result['video_name'] = _video_detail_name(connection, result.get('message_id'))
            if (int(result['message_local_type']) & 0xFFFFFFFF) == 49:
                for detail in connection.execute(
                        'SELECT packed_info FROM MessageResourceDetail WHERE message_id = ? '
                        'ORDER BY resource_id', (result['message_id'],)):
                    result['filenames'].extend(_packed_strings(detail['packed_info'], 1))
            return result
        return self.cache.read('message/message_resource.db', read_resource)

    @staticmethod
    def _media_image_stems(packed) -> list[str]:
        if not isinstance(packed, (bytes, bytearray, memoryview)):
            return []
        packed = bytes(packed)
        stems = []
        try:
            for value in _packed_strings(packed, 2):
                if isinstance(value, str) and re.fullmatch(r'[0-9a-fA-F]{32}', value):
                    stems.append(value)
        except (ValueError, TypeError, IndexError, OverflowError):
            pass
        if not stems:
            stems.extend(value.decode('ascii') for value in re.findall(
                rb'(?<![0-9a-fA-F])([0-9a-fA-F]{32})(?![0-9a-fA-F])', packed))
        return list(dict.fromkeys(stems))

    def _history_media_resource(self, chat_id: str, svr_id: str, local_id: int) -> dict | None:
        table = 'Msg_' + hashlib.md5(chat_id.encode('utf-8')).hexdigest()
        matches = []

        def read_message(connection):
            columns = {row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')}
            if not columns:
                return []

            def column(*names):
                return next((name for name in names if name in columns), None)

            server_column = column('server_id', 'svr_id', 'message_svr_id', 'msg_svr_id')
            local_column = column('local_id', 'message_local_id', 'msg_local_id')
            type_column = column('local_type', 'message_local_type', 'type')
            time_column = column('create_time', 'message_create_time', 'timestamp')
            packed_column = column('packed_info_data', 'packed_info')
            if not type_column or not time_column:
                raise RuntimeError('Unsupported message media schema')
            if svr_id:
                if not server_column:
                    raise RuntimeError('Message server id column unavailable')
                number = int(svr_id)
                signed = number if number < (1 << 63) else number - (1 << 64)
                predicate = f'(CAST("{server_column}" AS TEXT) = ? OR CAST("{server_column}" AS TEXT) = ?)'
                parameters = (str(number), str(signed))
            else:
                if not local_column:
                    raise RuntimeError('Message local id column unavailable')
                predicate = f'"{local_column}" = ?'
                parameters = (local_id,)
            packed_expr = f'"{packed_column}"' if packed_column else 'NULL'
            local_expr = f'"{local_column}"' if local_column else 'NULL'
            sql = (f'SELECT "{type_column}" AS message_local_type, '
                   f'"{time_column}" AS message_create_time, '
                   f'{local_expr} AS message_local_id, '
                   f'{packed_expr} AS packed_info FROM "{table}" '
                   f'WHERE {predicate} ORDER BY "{time_column}" DESC LIMIT 2')
            return [dict(row) for row in connection.execute(sql, parameters)]

        for database in self._message_databases():
            if not re.fullmatch(r'message/(?:message|msg)_\d+\.db', database):
                continue
            matches.extend(self.cache.read(database, read_message))
            if len(matches) > 1:
                raise ValueError('Ambiguous media identifier across message databases; use svrId')
        if not matches:
            return None
        result = matches[0]
        result['filenames'] = []
        result['from_message_history'] = True
        return result

    def video_probe(self, chat_id: str, svr_id: str):
        """Internal only. Require live, unique history even with a resource hit."""
        parsed = _wx_server_id(svr_id)
        if not parsed or parsed[0] != svr_id or not chat_id or is_system_chat(chat_id):
            return None
        history = self._history_media_resource(chat_id, svr_id, 0)
        if (not history or history['message_local_type'] not in _VIDEO_TYPES
                or int(history['message_create_time'] or 0) <= 0):
            return None
        resource = self._media_resource(chat_id, svr_id, 0) or history
        if any(resource[k] != history[k] for k in ('message_local_type', 'message_create_time')):
            return None
        local = history.get('message_local_id')
        if local is not None and resource.get('message_local_id') not in (None, local):
            return None
        stems = set()
        packed = None
        for row in (history, resource):
            raw = row.get('packed_info')
            if raw and len(raw) > 1024*1024:
                return None
            names = self._media_image_stems(raw)
            if names:
                packed = raw
                stems.update(names)
        if len(stems) != 1:
            return None
        stem = stems.pop()
        if resource.get('video_name') and resource['video_name'] not in (stem+'.mp4', stem+'_raw.mp4'):
            return None
        snapshot = dict(resource, packed_info=packed, from_message_history=True)
        result = self._resolve_media_once(chat_id, svr_id, 0, 'video', '',
                                          fallback_variant='video_thumb', video_snapshot=snapshot)
        if result.get('variant') == 'video':
            return result
        if result.get('code') != 'media_not_downloaded':
            return None
        # Never open the bridge's staged preview or a caller-supplied path.
        # Restrict the GUI to this message month and a single regular JPEG.
        month = time.strftime('%Y-%m', time.localtime(history['message_create_time']))
        folder = self.db_dir.parent / 'msg' / 'video' / month
        if folder.resolve(strict=True) != folder:
            return None
        files = [folder / (stem + suffix) for suffix in ('_thumb.jpg', '.jpg')]
        files = [p for p in files if p.exists() or p.is_symlink()]
        if len(files) != 1 or files[0].resolve(strict=True) != files[0]:
            return None
        path = files[0]
        before = path.lstat()
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or
                not 0 < before.st_size <= 4*1024*1024):
            return None
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not os.path.samestat(info, before) or info.st_size != before.st_size:
                return None
            data = stream.read(before.st_size + 1)
            if (len(data) != before.st_size or not data.startswith(b'\xff\xd8') or
                    os.fstat(stream.fileno()).st_mtime_ns != before.st_mtime_ns):
                return None
        return {'variant': 'video_thumb', 'data': data, 'stem': stem}

    def _resolve_media_once(self, chat_id: str, svr_id: str, local_id: int,
                            kind: str, filename: str, *, fallback_variant: str = '',
                            failed_wxgf: dict[bytes, str] | None = None,
                            video_snapshot: dict | None = None) -> dict:
        resource = video_snapshot
        history_checked = False
        history = None
        resource_error = None
        if resource is None and (svr_id or local_id):
            try:
                resource = self._media_resource(chat_id, svr_id, local_id)
            except (OSError, sqlite3.Error, RuntimeError) as exc:
                resource_error = exc
            needs_history = resource is None or (
                int(resource.get('message_local_type') or 0) in (3, *_VIDEO_TYPES) and
                not self._media_image_stems(resource.get('packed_info')))
            if needs_history:
                history_checked = True
                history = self._history_media_resource(chat_id, svr_id, local_id)
                if history is not None:
                    history_type = int(history.get('message_local_type') or 0)
                    if resource is None:
                        resource = history
                        resource_error = None
                    elif history_type == int(resource['message_local_type']):
                        history_stems = self._media_image_stems(history.get('packed_info'))
                        if history_stems:
                            resource = dict(resource)
                            resource['packed_info'] = history['packed_info']
                            resource['from_message_history'] = True
                elif resource is None:
                    if resource_error is not None:
                        raise RuntimeError('Media resource database unavailable') from resource_error
                    return {'ok': False, 'code': 'not_in_local_history',
                            'error': 'Message is absent from the local chat history'}
        local_type = int(resource['message_local_type'] or 0) if resource else 0
        app_subtype = local_type >> 32
        inferred = ('image' if local_type == 3 else
                    'video' if local_type in _VIDEO_TYPES else
                    'file' if ((local_type & 0xFFFFFFFF) == 49 and app_subtype not in (62, 2000, 2001)) else '')
        effective_kind = kind or inferred or ('file' if filename else '')
        if resource and effective_kind != inferred:
            # Corroborate against this chat's message row. Never substitute conflicting bytes.
            if not history_checked and (svr_id or local_id):
                try:
                    history = self._history_media_resource(chat_id, svr_id, local_id)
                except (OSError, sqlite3.Error, RuntimeError, ValueError):
                    history = None
            history_type = int(history.get('message_local_type') or 0) if history else 0
            return {'ok': False, 'code': 'media_kind_conflict', 'stage': 'resolve',
                    'historyType': history_type or None,
                    'requestedKind': effective_kind, 'resourceKind': inferred or 'unknown',
                    'error': 'Media kind does not match message resource'}
        month = ''
        if resource:
            ts_val = int(resource['message_create_time'] or 0)
            if ts_val > 0:
                try:
                    month = time.strftime('%Y-%m', time.localtime(ts_val))
                except (OSError, OverflowError, ValueError):
                    month = ''
        account = self.db_dir.parent.resolve()
        if effective_kind == 'file':
            root = (account / 'msg' / 'file').resolve()
            if not root.is_relative_to(account) or root != account / 'msg' / 'file':
                raise ValueError('File directory escapes account directory')
            if svr_id or local_id:
                names = resource.get('filenames', []) if resource else []
            else:
                names = [filename]
            for name in dict.fromkeys(names):
                try:
                    _media_filename(name)
                except ValueError:
                    continue
                if svr_id or local_id:
                    if not resource or not month or int(resource['message_create_time'] or 0) <= 0:
                        continue
                    preferred = root / month / name
                    found = _media_candidate(root, preferred)
                    if found == preferred:
                        return {'ok': True, 'kind': 'file', 'localPath': str(found),
                                'filename': found.name, 'size': found.stat().st_size}
                    continue
                matches = set()
                if root.is_dir():
                    for folder in root.iterdir():
                        if re.fullmatch(r'\d{4}-\d{2}', folder.name):
                            found = _media_candidate(root, folder / name)
                            if found == folder / name:
                                matches.add(found)
                if len(matches) > 1:
                    raise ValueError('Ambiguous media filename across months')
                if matches:
                    found = matches.pop()
                    return {'ok': True, 'kind': 'file', 'localPath': str(found),
                            'filename': found.name, 'size': found.stat().st_size}
        elif effective_kind in ('image', 'video') and resource:
            video = effective_kind == 'video'
            stems = self._media_image_stems(resource.get('packed_info'))
            detail_name = resource.get('video_name') if video and month else ''
            if not stems and not detail_name:
                return {'ok': False, 'code': 'media_metadata_unavailable',
                        'error': 'Media message exists but its metadata is unavailable'}
            root = account / 'msg' / ('video' if video else 'attach')
            if root.resolve() != root:
                raise ValueError('Attachment directory escapes account directory')
            chat_md5 = hashlib.md5(chat_id.encode('utf-8')).hexdigest()
            folders = _image_folders(root, month) if video else _image_folders(root / chat_md5, month, 'Img')
            last_error = None
            if failed_wxgf is None:
                failed_wxgf = {}

            def _try_media_stems(candidate_stems: list[str], base: Path, directories: list[Path],
                                 suffixes: tuple[str, ...], variant: str) -> dict | None:
                nonlocal last_error
                for suffix in suffixes:
                    for folder in directories:
                        for stem in candidate_stems:
                            candidate = folder / (stem + suffix)
                            found = _media_candidate(base, candidate)
                            if found != candidate:
                                continue
                            try:
                                if variant == 'video':
                                    size = _video_size(found)
                                    if not size:
                                        continue
                                    return {'ok': True, 'kind': 'video', 'variant': 'video',
                                            'localPath': str(found), 'filename': found.name,
                                            'mimeType': 'video/mp4', 'size': size}
                                data, ext, mime = _read_inbound_image(found, self.self_id, failed_wxgf)
                            except (OSError, ValueError) as exc:
                                last_error = exc
                                continue
                            out = _save_inbound_image(stem, data, ext)
                            return {'ok': True, 'kind': 'image', 'variant': variant, 'localPath': str(out),
                                    'filename': out.name, 'mimeType': mime, 'size': len(data)}
                return None

            full_suffixes = ('_raw.mp4', '.mp4') if video else ('_h.dat', '.dat')
            full_variant = 'video' if video else 'full'
            resolved = _try_media_stems(stems, root, folders, full_suffixes, full_variant)
            if resolved is not None:
                return resolved
            # A history-only stem can still have full media even if the resource
            # database already points to a usable preview.
            if not resource.get('from_message_history') and (svr_id or local_id):
                try:
                    history = self._history_media_resource(chat_id, svr_id, local_id)
                except (OSError, sqlite3.Error, RuntimeError, ValueError) as exc:
                    history = None
                    last_error = exc
                if history is not None and int(history.get('message_local_type') or 0) == local_type:
                    extra_stems = [s for s in self._media_image_stems(history.get('packed_info')) if s not in stems]
                    if extra_stems:
                        resolved = _try_media_stems(extra_stems, root, folders, full_suffixes, full_variant)
                        if resolved is not None:
                            return resolved
                        stems.extend(extra_stems)
            if video:
                # Probe the chat-scoped counterparts of the existing image layouts.
                # These are optional candidates, not a client download mechanism.
                if month:
                    attach = account / 'msg' / 'attach'
                    cache = account / 'cache'
                    for base, folder in ((root, root / month),
                                         (attach, attach / chat_md5 / month / 'Video'),
                                         (cache, cache / month / 'Message' / chat_md5 / 'Video')):
                        if base != root:
                            resolved = _try_media_stems(stems, base, [folder], full_suffixes, 'video')
                            if resolved:
                                return resolved
                        # A detail name authorizes only its exact basename in this month.
                        if detail_name and detail_name[:32] not in stems:
                            resolved = _try_media_stems([detail_name[:32]], base, [folder],
                                                        (detail_name[32:],), 'video')
                            if resolved:
                                return resolved
                if not fallback_variant:
                    resolved = _try_media_stems(stems, root, folders, ('_thumb.jpg', '.jpg'), 'video_thumb')
                    if resolved:
                        return resolved
            elif fallback_variant != 'bubble':
                try:
                    cache_root = (account / 'cache').resolve()
                    if cache_root.is_relative_to(account) and cache_root == account / 'cache':
                        bubbles = _image_folders(cache_root, month, 'Message', chat_md5, 'Bubble')
                        resolved = _try_media_stems(stems, cache_root, bubbles, ('_b.dat',), 'bubble')
                        if resolved:
                            return resolved
                except (OSError, RuntimeError) as exc:
                    last_error = exc
                resolved = _try_media_stems(stems, root, folders, ('_b.dat',), 'bubble')
                if resolved:
                    return resolved
            if not video and not fallback_variant:
                resolved = _try_media_stems(stems, root, folders, ('_t.dat',), 'thumb')
                if resolved:
                    return resolved
            if last_error:
                raise ValueError(str(last_error))
        if resource_error:
            raise ValueError(str(resource_error))
        if resource and effective_kind in ('image', 'file', 'video'):
            if effective_kind == 'file' and (
                    not resource.get('filenames') or int(resource['message_create_time'] or 0) <= 0):
                return {'ok': False, 'code': 'media_metadata_unavailable',
                        'error': 'File message exists but its filename or timestamp metadata is unavailable'}
            return {'ok': False, 'code': 'media_not_downloaded',
                    'error': 'Message exists but the downloaded media file is unavailable'}
        raise FileNotFoundError('Media resource or downloaded file is not available')

    def resolve_media(self, chat_id, svr_id='', local_id=0, kind='', filename='',
                      wait_sec=2.5) -> dict:
        if not isinstance(chat_id, str) or not chat_id.strip():
            raise ValueError('chatId must be a nonempty string')
        if not isinstance(kind, str) or kind not in ('', 'image', 'file', 'video'):
            raise ValueError('kind must be image, file or video')
        if not isinstance(filename, str):
            raise ValueError('filename must be a string')
        if filename:
            _media_filename(filename)
        if isinstance(svr_id, bool) or not isinstance(svr_id, (str, int)):
            raise ValueError('svrId must be an integer or decimal string')
        svr_id = str(svr_id)
        if svr_id:
            if not re.fullmatch(r'-?[0-9]{1,20}', svr_id):
                raise ValueError('Invalid svrId')
            number = int(svr_id)
            if not -(1 << 63) <= number < (1 << 64):
                raise ValueError('Invalid svrId')
            svr_id = str(number & ((1 << 64) - 1)) if number else ''
        if type(local_id) is not int or not 0 <= local_id < (1 << 63):
            raise ValueError('localId must be a nonnegative SQLite integer')
        if (isinstance(wait_sec, bool) or not isinstance(wait_sec, (int, float))
                or not math.isfinite(wait_sec) or wait_sec < 0):
            raise ValueError('waitSec must be a finite nonnegative number')
        if not svr_id and not local_id and not (filename and kind in ('', 'file')):
            raise ValueError('Provide svrId, localId, or a file filename')
        started = time.monotonic()
        deadline = started + wait_sec
        fallback_deadline = min(deadline, started + 2.0)
        best_fallback = None
        failed_wxgf = {}
        history_deadline = min(deadline, started + 0.8)
        history_seen = False
        while True:
            try:
                result = self._resolve_media_once(
                    chat_id, svr_id, local_id, kind, filename,
                    fallback_variant=best_fallback['variant'] if best_fallback else '',
                    failed_wxgf=failed_wxgf)
                if result.get('ok'):
                    if result.get('variant') not in ('bubble', 'thumb', 'video_thumb'):
                        return result
                    if best_fallback is None or result['variant'] == 'bubble':
                        best_fallback = result
                if result.get('code') == 'media_kind_conflict':
                    return result
                if result.get('code') in ('media_not_downloaded', 'media_metadata_unavailable'):
                    history_seen = True
            except (OSError, sqlite3.Error, RuntimeError, ValueError, OverflowError) as exc:
                result = {'ok': False, 'error': str(exc)}
            missing_history = result.get('code') == 'not_in_local_history'
            if best_fallback:
                retry_deadline = fallback_deadline
            else:
                retry_deadline = history_deadline if missing_history and not history_seen else deadline
            remaining = retry_deadline - time.monotonic()
            if remaining <= 0:
                return best_fallback or result
            time.sleep(min(0.3 if best_fallback else 0.4, remaining))

    def _message_databases(self) -> list[str]:
        paths = self.db_dir.glob('message/*.db')
        return [path.relative_to(self.db_dir).as_posix()
                for path in sorted(paths)
                if re.fullmatch(r'(?:message|msg)_\d+\.db', path.name)]

    def outgoing_media(self, chat_id: str, watermark=None, expected=()):
        """Snapshot outgoing IDs per shard, or find a matching row after that snapshot.

        Use the existing read-only cache without advancing the inbound poll cursor.
        Local IDs and Name2Id mappings are scoped to each shard.
        """
        table = 'Msg_' + hashlib.md5(chat_id.encode()).hexdigest()
        marks = {}
        shards = self._message_databases()
        if not shards:
            raise RuntimeError('No message database available')
        for relative in shards:
            if watermark is not None and relative not in watermark:
                continue  # an unknown shard might contain older history

            def read(connection):
                if not connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                                          (table,)).fetchone():
                    return 0 if watermark is None else None
                base = (f'FROM "{table}" WHERE real_sender_id IN '
                        '(SELECT rowid FROM Name2Id WHERE user_name=?)')
                if watermark is None:
                    return connection.execute('SELECT coalesce(max(local_id), 0) ' + base,
                                              (self.self_id,)).fetchone()[0]
                rows = connection.execute('SELECT local_id, server_id, local_type ' + base +
                                          ' AND local_id > ? ORDER BY local_id',
                                          (self.self_id, watermark[relative]))
                for local_id, server_id, local_type in rows:
                    if local_type in expected:
                        canonical = _wx_server_id(server_id)
                        return {'localId': local_id, 'serverId': canonical[0] if canonical else None}
                return None

            result = self.cache.read(relative, read)
            if watermark is None:
                marks[relative] = result
            elif result:
                return result
        return marks if watermark is None else None

    def _parse_scanned_row(self, chat, row, names, contacts, group_nicks):
        return parse_message(
            row, chat, names, contacts, self.self_id,
            self_names=self._self_names,
            group_nicks=group_nicks,
        )

    def _read_quoted_original(self, chat_id, server_id):
        parsed = _wx_server_id(server_id)
        if parsed is None:
            return 'missing', None
        canonical, identifiers = parsed
        if not isinstance(chat_id, str) or not chat_id:
            return 'unavailable', None
        table = 'Msg_' + hashlib.md5(chat_id.encode('utf-8')).hexdigest()
        found = None
        failed = False

        def read_original(connection):
            table_row = connection.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
                (table,),
            ).fetchone()
            if table_row is None:
                return []
            placeholders = ','.join('?' for _ in identifiers)
            cursor = connection.execute(
                f'SELECT * FROM "{table}" WHERE server_id IN ({placeholders}) ORDER BY create_time DESC, local_id DESC',
                identifiers,
            )
            columns = tuple(column[0] for column in cursor.description)
            result = []
            for raw_row in cursor:
                row = dict(raw_row) if isinstance(raw_row, (sqlite3.Row, dict)) else dict(zip(columns, raw_row))
                stored_id = row.get('server_id')
                if isinstance(stored_id, float):
                    raise ValueError('Imprecise historical server ID')
                verified = _wx_server_id(stored_id)
                if verified is None or verified[0] != canonical:
                    continue
                local_type = int(row.get('local_type') or 0)
                base_type = local_type & 0xFFFFFFFF
                if base_type == 10000:
                    return [('revoked', None, None)]
                names = {}
                sender_number = row.get('real_sender_id')
                if sender_number is not None:
                    sender_number = int(sender_number)
                    sender_row = connection.execute(
                        'SELECT user_name FROM Name2Id WHERE rowid = ? LIMIT 1',
                        (sender_number,),
                    ).fetchone()
                    if sender_row is not None:
                        sender_name = sender_row['user_name'] if isinstance(sender_row, (sqlite3.Row, dict)) else sender_row[0]
                        if sender_name:
                            names[sender_number] = str(sender_name)
                result.append(('found', row, names))
            return result

        for relative in reversed(self._message_databases()):
            try:
                matches = self.cache.read(relative, read_original)
            except Exception:
                failed = True
                LOG.debug('Historical quote shard lookup failed', exc_info=False)
                continue
            for state, row, names in matches:
                if state == 'revoked':
                    return 'revoked', None
                if found is None:
                    found = (row, names)
                    continue
                old_row, old_names = found
                old_sender = old_names.get(int(old_row.get('real_sender_id') or 0))
                new_sender = names.get(int(row.get('real_sender_id') or 0))
                if old_sender and new_sender and old_sender != new_sender:
                    return 'unavailable', None
                if not old_sender and new_sender:
                    found = (row, names)

        if failed:
            return 'unavailable', None
        if found is not None:
            return 'found', found
        return 'missing', None

    def _quoted_original_attachment(self, row, original, server_id):
        local_type = int(row.get('local_type') or 0)
        base_type = local_type & 0xFFFFFFFF
        app_type = local_type >> 32
        local_id = row.get('local_id')
        attachment = {'svrId': server_id}
        if local_id is not None:
            attachment['localId'] = int(local_id)
        if local_type in _VIDEO_TYPES:
            attachment['type'] = 'video'
            return attachment
        if base_type == 3:
            attachment['type'] = 'image'
            return attachment
        if base_type == 47 or (base_type == 49 and app_type == 8):
            attachment['type'] = 'sticker'
            for decoded in _wx_row_contents(row):
                try:
                    meta = parse_sticker_meta(decoded)
                except Exception:
                    continue
                if not isinstance(meta, dict):
                    continue
                md5 = str(meta.get('md5') or '').lower()
                if md5 and not re.fullmatch(r'[0-9a-f]{32}', md5):
                    continue
                if md5 and attachment.get('md5') and md5 != attachment['md5']:
                    continue
                if md5:
                    attachment['md5'] = md5
                for field in ('cdnUrl', 'thumbUrl', 'encryptUrl', 'aesKey'):
                    value = meta.get(field)
                    if isinstance(value, str) and 0 < len(value) <= 8192 and not re.search(r'[\x00-\x1f\x7f]', value):
                        attachment.setdefault(field, value)
            return attachment
        if base_type != 49:
            return None
        filename = ''
        for decoded in _wx_row_contents(row):
            app = _wx_appmsg(_wx_xml_root(decoded))
            if app is None:
                continue
            subtype = (app.findtext('./type') or '').strip()
            if subtype == '6':
                app_type = 6
                filename = _wx_safe_filename(app.findtext('./title') or '')
                break
        if app_type != 6:
            return None
        if not filename:
            for entry in original.get('attachments') or ():
                if isinstance(entry, dict) and entry.get('type') == 'file':
                    filename = _wx_safe_filename(entry.get('filename') or entry.get('name') or '')
                    if filename:
                        break
        attachment['type'] = 'file'
        if filename:
            attachment['filename'] = filename
        return attachment

    def _hydrate_quoted_message(self, chat, event, contacts, group_nicks) -> None:
        """Verify and hydrate one quoted message against this chat's historical WeChat SQLite shards."""
        if not isinstance(event, dict):
            return
        if event.get('quotedRevoked'):
            _wx_hide_quote(event, revoked=True)
            return
        existing_attachment = event.get('quotedAttachment')
        attachment_id = existing_attachment.get('svrId') if isinstance(existing_attachment, dict) else None
        parsed_id = _wx_server_id(event.get('quotedServerId') or attachment_id)
        if parsed_id is None:
            return
        server_id = parsed_id[0]
        event['quotedServerId'] = server_id
        event.pop('quotedVerified', None)
        event.pop('quotedUnavailable', None)
        try:
            state, payload = self._read_quoted_original(chat['chatId'], server_id)
            if state == 'revoked':
                _wx_hide_quote(event, revoked=True)
                return
            if state == 'unavailable':
                _wx_hide_quote(event)
                return
            if state != 'found':
                return
            row, names = payload
            original = self._parse_scanned_row(chat, row, names, contacts, group_nicks)
            if not isinstance(original, dict):
                original = {}
            sender_number = int(row.get('real_sender_id') or 0)
            original_sender = str(names.get(sender_number) or original.get('senderId') or '').strip()
            if (
                original_sender
                and not original_sender.endswith('@chatroom')
                and original_sender != 'system'
                and not re.search(r'[\x00-\x20\x7f]', original_sender)
            ):
                previous_sender = str(event.get('quotedSenderId') or '').strip()
                event['quotedSenderId'] = original_sender
                event['quotedVerified'] = True
                self_id = str(event.get('selfId') or original.get('selfId') or self.self_id or '').strip()
                if self_id:
                    event['isQuoteOfSelf'] = (original_sender == self_id)
                original_name = _wx_public_text(original.get('nickname') or original.get('senderName') or '', 128)
                if previous_sender and previous_sender != original_sender:
                    event.pop('quotedSenderName', None)
                if original_name and not event.get('quotedSenderName'):
                    event['quotedSenderName'] = original_name
            timestamp = _wx_timestamp_ms(row.get('create_time'))
            if timestamp:
                event['quotedTimestamp'] = timestamp
            original_text = ('[视频]' if int(row.get('local_type') or 0) in _VIDEO_TYPES
                             else _wx_message_text(original))
            if not original_text:
                for decoded in _wx_row_contents(row):
                    original_text = _wx_nested_app_title(decoded)
                    if original_text:
                        break
            if original_text:
                event['quotedText'] = original_text
                parent_id = _wx_server_id(original.get('quotedServerId'))
                if parent_id and parent_id[0] != server_id:
                    parent_state, parent_payload = self._read_quoted_original(chat['chatId'], parent_id[0])
                    if parent_state == 'found':
                        parent_row, parent_names = parent_payload
                        parent = self._parse_scanned_row(chat, parent_row, parent_names, contacts, group_nicks)
                        parent_text = _wx_message_text(parent)
                        if parent_text:
                            brief = parent_text[:120] + ('…' if len(parent_text) > 120 else '')
                            event['quotedText'] = f'{original_text}（原回复：{brief}）'
            attachment = self._quoted_original_attachment(row, original, server_id)
            if attachment:
                if (isinstance(existing_attachment, dict) and existing_attachment.get('type') == 'sticker'
                        and attachment.get('type') == 'sticker'):
                    merged = dict(existing_attachment)
                    for k, v in attachment.items():
                        if v:
                            merged[k] = v
                    event['quotedAttachment'] = merged
                else:
                    event['quotedAttachment'] = attachment
            elif isinstance(existing_attachment, dict):
                event.pop('quotedAttachment', None)
        except Exception:
            LOG.debug('Historical quote hydration failed', exc_info=False)
            _wx_hide_quote(event)

    def _hydrate_quoted_sticker(self, chat, event) -> None:
        """Backward-compatible wrapper delegating to generalized historical quote hydration."""
        self._hydrate_quoted_message(chat, event, {}, None)

    def _scan(self, chats: list[dict], baseline: bool = False) -> dict[str, list[tuple[dict, dict]]]:
        results: dict[str, list[tuple[dict, dict]]] = {chat['chatId']: [] for chat in chats}
        for relative in self._message_databases():
            def read_shard(connection):
                tables = {row[0] for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'")}
                names = ({int(row['rowid']): str(row['user_name'])
                          for row in connection.execute('SELECT rowid, user_name FROM Name2Id')}
                         if 'Name2Id' in tables and not baseline else {})
                shard = []
                for chat in chats:
                    chat_id = chat['chatId']
                    table = 'Msg_' + hashlib.md5(chat_id.encode()).hexdigest()
                    if table not in tables:
                        continue
                    if baseline:
                        rows = connection.execute(
                            f'SELECT create_time, local_id FROM "{table}" '
                            'ORDER BY create_time DESC, local_id DESC LIMIT 1')
                    else:
                        mark = self._marks.get(chat_id, (0, 0))
                        columns = {col[1] for col in connection.execute(f'PRAGMA table_info("{table}")')}
                        source = 'source' if 'source' in columns else "'' AS source"
                        rows = connection.execute(
                            'SELECT local_id, server_id, local_type, sort_seq, real_sender_id, '
                            'create_time, status, message_content, compress_content, '
                            f'WCDB_CT_message_content, {source} FROM "{table}" '
                            'WHERE create_time > ? OR (create_time = ? AND local_id > ?) '
                            'ORDER BY create_time, local_id', (mark[0], mark[0], mark[1]))
                    shard.append((chat_id, [(dict(row), names) for row in rows]))
                return shard
            for chat_id, rows in self.cache.read(relative, read_shard):
                results[chat_id].extend(rows)
        for rows in results.values():
            rows.sort(key=lambda item: (int(item[0]['create_time'] or 0), int(item[0]['local_id'])))
        return results

    def initialize_watermarks(self) -> None:
        """Always baseline current rows, even when a persisted state file exists."""
        with self._lock:
            if self._initialized:
                return
            for attempt in range(3):
                try:
                    chats = self.chats()
                    scanned = self._scan(chats, baseline=True)
                    pending_marks = dict(self._marks)
                    for chat in chats:
                        chat_id = chat['chatId']
                        mark = pending_marks.get(chat_id, (0, 0))
                        for row, _ in scanned[chat_id]:
                            mark = max(mark, (int(row['create_time'] or 0), int(row['local_id'])))
                        pending_marks[chat_id] = mark
                    break
                except Exception:
                    if attempt == 2:
                        LOG.warning('Watermark initialization failed; retrying next poll',
                                    exc_info=True)
                        return
                    LOG.warning('Watermark snapshot failed on attempt %d; retrying',
                                attempt + 1, exc_info=True)
                    time.sleep(0.05)
            self._marks = pending_marks
            self._dirty = True
            self._initialized = True
            self._flush_state()

    def poll(self, deliver: Callable[[dict], bool], guard: EchoGuard) -> int:
        with self._lock:
            if self._polling:
                return 0
            self._polling = True
        try:
            with self._lock:
                self._flush_state()
                if not self._initialized:
                    self.initialize_watermarks()
                    return 0
                contacts = self.contacts()
                room_nicks = self.room_nicks()
                chats = self.chats(contacts)
                scanned = self._scan(chats)
                marks = dict(self._marks)
            delivered = 0
            for chat in chats:
                chat_id = chat['chatId']
                group_nicks = room_nicks.get(chat_id) if chat['isGroup'] else None
                for row, names in scanned[chat_id]:
                    mark = int(row['create_time'] or 0), int(row['local_id'])
                    if mark <= marks.get(chat_id, (0, 0)):
                        continue
                    try:
                        event = self._parse_scanned_row(chat, row, names, contacts, group_nicks)
                    except Exception:
                        LOG.warning('Could not parse message in chat %s at %s; retrying next poll',
                                    chat_id, mark, exc_info=True)
                        # Preserve ordering and the last successful watermark for this chat.
                        break
                    if not guard.should_skip(event):
                        if event.get('quotedServerId') or isinstance(event.get('quotedAttachment'), dict):
                            try:
                                self._hydrate_quoted_message(chat, event, contacts, group_nicks)
                            except Exception:
                                LOG.debug('Optional historical quote hydration failed')
                        if not deliver(event):
                            break
                        delivered += 1
                    with self._lock:
                        self._marks[chat_id] = max(mark, self._marks.get(chat_id, (0, 0)))
                        self._dirty = True
                        self._flush_state()
                        marks[chat_id] = self._marks[chat_id]
            return delivered
        finally:
            with self._lock:
                self._polling = False

    def verify_pending_transfer(self, chat_id: str, transfer_id: str) -> dict:
        """Independently verify in the authorized SQLite export that a transfer is pending and addressed strictly to self_id."""
        if not chat_id or not transfer_id or not self.self_id:
            return {'ok': False, 'claimable': False, 'reason': 'invalid_arguments'}
        table = 'Msg_' + hashlib.md5(chat_id.encode()).hexdigest()
        transfer_type = (2000 << 32) | 49
        pending_record = None
        seen_subtypes: set[str] = set()
        for relative in reversed(self._message_databases()):
            def read_transfers(connection):
                tables = {row[0] for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'")}
                if table not in tables:
                    return []
                names = ({int(row['rowid']): str(row['user_name'])
                          for row in connection.execute('SELECT rowid, user_name FROM Name2Id')}
                         if 'Name2Id' in tables else {})
                rows = connection.execute(
                    f'SELECT local_id, create_time, real_sender_id, message_content, compress_content '
                    f'FROM "{table}" WHERE local_type = ? ORDER BY create_time DESC, local_id DESC',
                    (transfer_type,))
                return [(dict(row), names) for row in rows]
            try:
                rows = self.cache.read(relative, read_transfers)
            except Exception as exc:
                LOG.warning('verify_pending_transfer failed reading %s: %s', relative, exc)
                return {'ok': False, 'claimable': False, 'reason': 'db_verification_incomplete'}
            for row, names in rows:
                raw = row.get('message_content')
                if raw is None or raw == '' or raw == b'':
                    raw = row.get('compress_content')
                text = decode_content(raw)
                sender = names.get(int(row.get('real_sender_id') or 0), '')
                if chat_id.endswith('@chatroom'):
                    prefix = _GROUP_SENDER_PREFIX.match(text)
                    if prefix:
                        if not sender:
                            sender = prefix.group(1)
                        text = text[prefix.end():]
                elif not sender:
                    sender = chat_id
                meta = parse_wcpay_meta(text)
                if meta.get('kind') != 'transfer' or meta.get('transferId') != transfer_id:
                    continue
                subtype = meta.get('paySubtype', '')
                seen_subtypes.add(subtype)
                if subtype == '1' and pending_record is None:
                    pending_record = (meta, sender)
        if '3' in seen_subtypes:
            return {'ok': True, 'claimable': False, 'alreadyClaimed': True, 'reason': 'already_claimed'}
        if '4' in seen_subtypes or '7' in seen_subtypes:
            return {'ok': False, 'claimable': False, 'reason': 'refunded_or_expired'}
        if pending_record is None:
            return {'ok': False, 'claimable': False, 'reason': 'transfer_not_found'}
        meta, sender = pending_record
        if not sender:
            return {'ok': False, 'claimable': False, 'reason': 'unknown_sender'}
        payer = meta.get('payerUsername', '')
        if sender == self.self_id or (payer and payer == self.self_id):
            return {'ok': False, 'claimable': False, 'reason': 'outgoing_self_transfer'}
        if payer and payer != sender:
            return {'ok': False, 'claimable': False, 'reason': 'sender_payer_mismatch'}
        if meta.get('receiverUsername') != self.self_id:
            return {'ok': False, 'claimable': False, 'reason': 'not_addressed_to_self'}
        if not meta.get('amount'):
            return {'ok': False, 'claimable': False, 'reason': 'invalid_amount'}
        invalid_time = int(meta.get('invalidTime') or 0)
        if invalid_time > 0 and invalid_time <= int(time.time()):
            return {'ok': False, 'claimable': False, 'reason': 'transfer_expired'}
        return {
            'ok': True,
            'claimable': True,
            'alreadyClaimed': False,
            'transferId': transfer_id,
            'amount': meta.get('amount', ''),
            'feeDesc': meta.get('feeDesc', ''),
            'payMemo': meta.get('payMemo', ''),
            'beginTransferTime': int(meta.get('beginTransferTime') or 0),
            'senderId': sender,
            'receiverUsername': meta.get('receiverUsername', ''),
        }

    def close(self) -> None:
        self.cache.close()
