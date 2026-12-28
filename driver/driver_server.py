"""Loopback HTTP driver. Run: python3 -m driver.driver_server

Use Python 3.11+ and Pillow with an authorized plain SQLite export. The Linux GUI also needs
wmctrl, xdotool, xclip, tesseract-ocr, tesseract-ocr-chi-sim, and zstd.
WECHAT_BRIDGE_TOKEN is mandatory. WECHAT_DRY_RUN defaults to true.
All HTTP routes, including health, require the bearer token.
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import re
import select
import signal
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from .db_reader import DBReader, EchoGuard
    from .gui_sender import GuiSender
except ImportError:
    from db_reader import DBReader, EchoGuard
    from gui_sender import GuiSender

LOG = logging.getLogger(__name__)


def parse_port(value: str) -> int:
    port = int(value)
    if not 1 <= port <= 65535:
        raise ValueError('Port must be between 1 and 65535')
    return port


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        return None


class DriverApp:
    def __init__(self, reader, token: str, dry_run: bool = True,
                 bridge_port: int = 18867, sender=None, *, allow_send=False, transfer_senders=(), allowed_chats=()):
        if not token.strip() or '\r' in token or '\n' in token:
            raise ValueError('WECHAT_BRIDGE_TOKEN must be a nonempty single-line token')
        self.reader = reader
        self.token = token
        self.guard = EchoGuard(reader.self_id)
        self.sender = sender or GuiSender(self.resolve_chat, self.guard.record_send,
                                          list_chats=self.reader.chats,
                                          outgoing_media=getattr(reader, 'outgoing_media', None))
        self.allow_send = allow_send is True
        self.transfer_senders = frozenset(transfer_senders) - {'', '*'}
        self.allowed_chats = frozenset(allowed_chats) - {''}
        self._dry_run = dry_run is not False or not self.allow_send
        self._config_lock = threading.Lock()
        self._video_enabled = (os.environ.get('WECHAT_AUTO_LOAD_VIDEO') == '1' and
                               os.environ.get('WECHAT_VIDEO_ALLOW_CLICK', '1') == '1')
        self._video_epoch = 0
        self._video_recalled = {}
        self._last_poll_at = None
        self.stop_event = threading.Event()
        self.poll_thread: threading.Thread | None = None
        self.inbound_url = f'http://127.0.0.1:{parse_port(str(bridge_port))}/inbound'
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    @property
    def dry_run(self) -> bool:
        with self._config_lock:
            return self._dry_run

    def configure(self, body: dict) -> dict:
        if set(body) - {'dryRun'}:
            raise ValueError('Unknown config field')
        if 'dryRun' in body and type(body['dryRun']) is not bool:
            raise ValueError('dryRun must be a boolean')
        with self._config_lock:
            if 'dryRun' in body:
                if not body['dryRun'] and not self.allow_send:
                    raise PermissionError('Live sending disabled at startup')
                self._dry_run = body['dryRun']
                self._video_epoch += 1
            return {'ok': True, 'dryRun': self._dry_run}

    def allows(self, chat_id):
        return isinstance(chat_id, str) and (chat_id in self.allowed_chats or '*' in self.allowed_chats)

    def resolve_chat(self, chat_id: str) -> dict | None:
        return next((chat for chat in self.reader.chats() if chat['chatId'] == chat_id), None)

    def health(self) -> dict:
        contacts = self.reader.contacts()
        chats = self.reader.chats(contacts)
        with self._config_lock:
            dry_run, last_poll = self._dry_run, self._last_poll_at
        return {'ok': True, 'selfWxid': self.reader.self_id,
                'dbDir': str(self.reader.db_dir), 'dryRun': dry_run,
                'wechatPid': self.sender.wechat_pid(), 'contactsCount': len(contacts),
                'sessionsCount': len(chats), 'lastPollAt': last_poll}

    def deliver(self, event: dict) -> bool:
        if self._video_enabled and event.get('eventType') == 'revoke':
            with self._config_lock:
                self._video_epoch += 1
                key = (event.get('chatId'), str(event.get('revokedServerId') or ''))
                self._video_recalled[key] = time.monotonic()
                if len(self._video_recalled) > 1024:
                    self._video_recalled.pop(next(iter(self._video_recalled)))
        request = urllib.request.Request(
            self.inbound_url, data=json.dumps(event, ensure_ascii=False).encode('utf-8'),
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'},
            method='POST')
        try:
            with self.opener.open(request, timeout=5) as response:
                if not 200 <= response.status < 300:
                    LOG.warning('Bridge rejected inbound event (HTTP %s)', response.status)
                    return False
                payload = response.read(65537)
                if len(payload) > 65536:
                    return False
                result = json.loads(payload)
                return (isinstance(result, dict) and result.get('ok') is True
                        and result.get('accepted') is True)
        except urllib.error.HTTPError as exc:
            detail = ''
            try:
                detail = exc.read(512).decode('utf-8', errors='replace').strip()
            except OSError:
                pass
            LOG.warning('Bridge rejected inbound event (HTTP %s): %s', exc.code, detail)
            return False
        except (OSError, ValueError, urllib.error.URLError):
            LOG.warning('Bridge did not accept inbound event; retaining watermark for retry')
            return False

    def load_video(self, body, connected):
        chat, sid = body.get('chatId'), body.get('svrId')
        if (set(body) != {'chatId', 'svrId'} or not isinstance(chat, str)
                or not 0 < len(chat) <= 256 or not isinstance(sid, str)
                or not re.fullmatch('[1-9][0-9]{0,19}', sid) or int(sid) >= 1 << 64):
            raise ValueError('Expected chatId and canonical svrId')
        with self._config_lock:
            epoch = self._video_epoch

        def guard(action=None):
            with self._config_lock:
                if (not self.allows(chat) or not self._video_enabled or self._dry_run or epoch != self._video_epoch
                        or self.stop_event.is_set() or not connected()
                        or (chat, sid) in self._video_recalled
                        or time.monotonic()-self._video_recalled.get((chat, ''), -1000) < 180):
                    return False
                if action:
                    action()
                return True

        try:
            ready = guard() and self.sender.load_video(
                chat, sid, lambda: self.reader.video_probe(chat, sid), guard)
        except Exception:
            # No exception text, command arguments, OCR or image data in logs.
            ready = False
        return {'ok': True, 'ready': bool(ready)}

    def start_polling(self) -> None:
        if self.poll_thread is not None:
            raise RuntimeError('Polling is already started')
        self.reader.initialize_watermarks()

        def run():
            while not self.stop_event.is_set():
                started = time.monotonic()
                try:
                    self.reader.poll(self.deliver, self.guard)
                    with self._config_lock:
                        self._last_poll_at = int(time.time() * 1000)
                except Exception:
                    LOG.exception('WeChat polling failed')
                self.stop_event.wait(max(0.0, 1.2 - (time.monotonic() - started)))

        self.poll_thread = threading.Thread(target=run, name='wechat-db-poller', daemon=True)
        self.poll_thread.start()

    def close(self) -> None:
        self.stop_event.set()
        if self.poll_thread is not None:
            self.poll_thread.join()
        self.reader.close()


def make_server(app: DriverApp, port: int = 18866) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        server_version = 'WeChatDriver/1.0'

        def setup(self):
            super().setup()
            self.connection.settimeout(10)

        def log_message(self, format_string, *args):
            # Do not log request bodies or Authorization headers.
            LOG.debug('HTTP: ' + format_string, *args)

        def respond(self, status: int, body: dict) -> None:
            encoded = json.dumps(body, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(encoded)))
            self.send_header('Cache-Control', 'no-store')
            if status in (429, 503) and type(body.get('retryAfterSec')) is int:
                self.send_header('Retry-After', str(max(1, body['retryAfterSec'])))
            self.end_headers()
            self.wfile.write(encoded)

        def authorized(self) -> bool:
            if self.client_address[0] != '127.0.0.1':
                self.respond(403, {'ok': False, 'error': 'Loopback access only'})
                return False
            headers = self.headers.get_all('Authorization', [])
            supplied = headers[0] if len(headers) == 1 else ''
            expected = 'Bearer ' + app.token
            if not hmac.compare_digest(supplied.encode('utf-8'), expected.encode('utf-8')):
                self.respond(401, {'ok': False, 'error': 'Unauthorized'})
                return False
            return True

        def read_json(self) -> dict:
            if self.headers.get('Transfer-Encoding'):
                raise ValueError('Transfer-Encoding is not supported')
            lengths = self.headers.get_all('Content-Length', [])
            if len(lengths) != 1:
                raise ValueError('A single Content-Length is required')
            try:
                size = int(lengths[0])
            except ValueError:
                raise ValueError('Invalid Content-Length') from None
            if not 0 < size <= 1024 * 1024:
                raise ValueError('JSON body must be between 1 byte and 1MB')
            if self.headers.get_content_type() != 'application/json':
                raise ValueError('Content-Type must be application/json')
            raw = self.rfile.read(size)
            if len(raw) != size:
                raise ValueError('Incomplete request body')
            try:
                body = json.loads(raw.decode('utf-8'))
            except (ValueError, UnicodeError):
                raise ValueError('Invalid JSON') from None
            if not isinstance(body, dict):
                raise ValueError('JSON body must be an object')
            return body

        def do_GET(self):
            if not self.authorized():
                return
            try:
                path = urllib.parse.urlsplit(self.path).path
                if path == '/health':
                    self.respond(200, app.health())
                elif path == '/chats':
                    self.respond(200, {'ok': True, 'chats': app.reader.chats()})
                else:
                    self.respond(404, {'ok': False, 'error': 'Not found'})
            except Exception:
                LOG.exception('Driver GET failed')
                self.respond(503, {'ok': False, 'error': 'Driver database unavailable'})

        def do_POST(self):
            if not self.authorized():
                return
            try:
                path = urllib.parse.urlsplit(self.path).path
                if path not in ('/send', '/config', '/avatar/resolve', '/media/resolve', '/media/load-video', '/claim_transfer'):
                    self.respond(404, {'ok': False, 'error': 'Not found'})
                    return
                body = self.read_json()
                if path == '/config':
                    result = app.configure(body)
                elif path == '/media/load-video':
                    result = app.load_video(body, lambda: not select.select([self.connection], [], [], 0)[0])
                elif path == '/avatar/resolve':
                    owners = body.get('ownerIds', [])
                    if (not isinstance(owners, list) or not all(isinstance(v, str) for v in owners)
                            or any(not isinstance(body.get(k, ''), str) for k in ('chatId', 'userId', 'targetName'))):
                        raise ValueError('Invalid avatar target')
                    result = app.reader.resolve_avatar(chat_id=body.get('chatId'), user_id=body.get('userId'),
                                                       target_name=body.get('targetName'), owner_ids=owners)
                elif path == '/media/resolve':
                    if set(body) - {'chatId', 'svrId', 'localId', 'kind', 'filename', 'waitSec'}:
                        raise ValueError('Unknown media resolve field')
                    wait_sec = body.get('waitSec', 2.5)
                    if type(wait_sec) not in (int, float) or not 0 <= wait_sec <= 15.0:
                        raise ValueError('waitSec must be a number between 0 and 15 seconds')
                    result = app.reader.resolve_media(
                        chat_id=body.get('chatId', ''),
                        svr_id=body.get('svrId', ''),
                        local_id=body.get('localId', 0),
                        kind=body.get('kind', ''),
                        filename=body.get('filename', ''),
                        wait_sec=wait_sec)
                    if (app._video_enabled and not app.dry_run and app.allows(body.get('chatId'))
                            and body.get('kind') == 'video'
                            and result.get('variant') == 'video_thumb'):
                        result['canLoadVideo'] = True
                elif path == '/claim_transfer':
                    if set(body) - {'chatId', 'chatName', 'isGroup', 'transferId'}:
                        raise ValueError('Unknown claim_transfer field')
                    chat_id = body.get('chatId', '')
                    chat_name = body.get('chatName', '')
                    is_group = body.get('isGroup')
                    transfer_id = body.get('transferId', '')
                    if (not isinstance(chat_id, str) or not chat_id
                            or not isinstance(chat_name, str) or not chat_name
                            or type(is_group) is not bool
                            or not isinstance(transfer_id, str) or not transfer_id):
                        raise ValueError('chatId, chatName, boolean isGroup, and transferId are required')
                    if app.dry_run or not app.allow_send or not app.transfer_senders or not app.allows(chat_id):
                        raise PermissionError('Transfer claims disabled')

                    def verify():
                        check = app.reader.verify_pending_transfer(chat_id, transfer_id)
                        if check.get('claimable') and (app.dry_run or
                                check.get('senderId') not in app.transfer_senders):
                            return {'claimable': False, 'reason': 'unauthorized_sender'}
                        return check

                    initial = verify()
                    if initial.get('alreadyClaimed'):
                        claim_res = {'ok': True, 'claimed': False, 'alreadyClaimed': True}
                    elif not initial.get('claimable'):
                        claim_res = {'ok': False, 'code': initial.get('reason', 'not_claimable'),
                                     'error': 'Transfer verification failed'}
                    else:
                        claim_res = app.sender.claim_transfer(
                            {
                                'chatId': chat_id,
                                'chatName': chat_name,
                                'isGroup': is_group,
                            },
                            verify_transfer=verify,
                            dry_run=app.dry_run,
                        )
                    result = {**claim_res, 'transferId': transfer_id}
                else:
                    dry_run = app.dry_run
                    if not dry_run and not app.allows(body.get('chatId')):
                        raise PermissionError('Unknown chat')
                    result = app.sender.send(body, dry_run=dry_run)
                status = 200 if result['ok'] else (404 if path == '/media/resolve' else 400)
                if path == '/media/resolve' and not result['ok']:
                    code = result.get('code')
                    if code == 'media_kind_conflict':
                        status = 409
                        LOG.warning('media_kind_conflict stage=resolve requested=%s resource=%s historyType=%s retry=no',
                                    result.get('requestedKind'), result.get('resourceKind'), result.get('historyType'))
                    if code in ('not_in_local_history', 'media_not_downloaded', 'media_metadata_unavailable'):
                        result = dict(result)
                        error = str(result.get('error') or 'Media unavailable')
                        if not error.startswith(f'[{code}]'):
                            result['error'] = f'[{code}] {error}'
                if path in ('/send', '/claim_transfer') and not result['ok']:
                    status = {
                        'rate_limited': 429,
                        'sender_busy': 503,
                        'send_unconfirmed': 503,
                        'sender_timeout': 504,
                        'sender_failed': 503,
                        'db_verification_incomplete': 503,
                        'not_addressed_to_self': 403,
                        'outgoing_self_transfer': 403,
                        'unauthorized_sender': 403,
                        'unknown_sender': 403,
                        'sender_payer_mismatch': 403,
                        'invalid_amount': 400,
                        'transfer_not_found': 404,
                        'refunded_or_expired': 409,
                        'transfer_expired': 409,
                        'card_not_found': 409,
                        'ambiguous_transfer_cards': 409,
                        'modal_button_not_found': 409,
                        'modal_verification_failed': 409,
                        'claim_unknown': 502,
                        'claim_unconfirmed': 502,
                    }.get(result.get('code'), 400)
                if not result['ok']:
                    LOG.warning('Driver %s rejected (%s): %s', path, status, result.get('error'))
                self.respond(status, result)
            except PermissionError:
                self.respond(403, {'ok': False, 'error': 'Action not authorized'})
            except TimeoutError as exc:
                LOG.warning('Driver request timed out: %s', exc)
                self.respond(408, {'ok': False, 'error': 'Request timed out'})
            except ValueError as exc:
                LOG.warning('Driver request error (400): %s', exc)
                self.respond(400, {'ok': False, 'error': str(exc)})
            except Exception:
                LOG.exception('Driver POST failed')
                self.respond(500, {'ok': False, 'error': 'Driver request failed'})

    class Server(ThreadingHTTPServer):
        # Wait for active HTTP requests before closing shared database snapshots.
        daemon_threads = False
        block_on_close = True
        allow_reuse_address = True

    return Server(('127.0.0.1', port), Handler)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    token = os.environ.get('WECHAT_BRIDGE_TOKEN', '')
    if not token:
        raise SystemExit('WECHAT_BRIDGE_TOKEN is required')
    dry_run_value = os.environ.get('WECHAT_DRY_RUN', 'true').lower()
    if dry_run_value not in ('true', 'false', '1', '0'):
        raise SystemExit('WECHAT_DRY_RUN must be true, false, 1, or 0')
    reader = DBReader()
    app = DriverApp(reader, token, dry_run_value in ('true', '1'),
                    parse_port(os.environ.get('WECHAT_BRIDGE_PORT', '18867')),
                    allow_send=os.environ.get('WECHAT_ENABLE_SEND') == '1',
                    allowed_chats=(v.strip() for v in os.environ.get('WECHAT_DRIVER_ALLOWED_CHATS', '').split(',')),
                    transfer_senders=(v.strip() for v in os.environ.get('WECHAT_TRANSFER_SENDERS', '').split(','))
                    if os.environ.get('WECHAT_ENABLE_TRANSFER') == '1' else ())
    server = None
    try:
        server = make_server(app, parse_port(os.environ.get('WECHAT_DRIVER_PORT', '18866')))
        app.start_polling()

        def stop(signum, frame):
            app.stop_event.set()
            threading.Thread(target=server.shutdown, name='wechat-shutdown', daemon=True).start()

        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        LOG.info('WeChat driver listening on 127.0.0.1:%s; dryRun=%s',
                 server.server_port, app.dry_run)
        server.serve_forever(poll_interval=0.25)
    finally:
        if server is not None:
            server.server_close()
        app.close()


if __name__ == '__main__':
    main()
