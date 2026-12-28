"""Patch only the selected bridge entry point. Python 3.10+, standard library."""
import argparse
import os
from pathlib import Path
import re
import stat
import tempfile


def edits(quiet):
    guard = "quiet.allowed && !quiet.wasQuiet(e.timestamp) && " if quiet else ""
    changes = [
        ("import http from 'node:http';",
         "import { createVideoPreload } from './video-preload.mjs';\nimport http from 'node:http';"),
        ("  let stopping = false;", """  let stopping = false;
  const videoPreload = createVideoPreload({
    client: wechatClient, log, env: config.videoEnv,
    allowed: e => !stopping && """ + guard + """isChatAllowed(config, e) &&
      (!e.isGroup || !isGroupUserBlocked(e.chatId, e.senderId, e.selfId)) &&
      !isRevoked(sessionKey(e), e) &&
      ![e.serverId, e.messageId].some(id => id && messageArchive.isRecalled(sessionKey(e), id)),
  });"""),
        ("  function removePendingSender(key, id) {",
         "  function removePendingSender(key, id) {\n    videoPreload.cancel(key.slice(key.indexOf(':') + 1), '', id);"),
        ("  function redactIncoming(key, evt) {",
         "  function redactIncoming(key, evt) {\n    videoPreload.cancel(evt.chatId, validId(evt.revokedServerId));"),
        ("    if (seen.has(messageId) || (serverKey && seen.has(serverKey))) return;",
         "    if (seen.has(messageId) || (serverKey && seen.has(serverKey))) return;\n    videoPreload.offer(inbound);"),
        ("const pendingVideoCodes = new Set(['media_not_downloaded', 'media_metadata_unavailable', 'not_in_local_history']);",
         "const pendingVideoCodes = new Set(['metadata_pending', 'media_not_downloaded', 'media_metadata_unavailable', 'not_in_local_history']);"),
        ("              if (!loadAttempted && resolved.canLoadVideo === true && kindHint === 'video' &&",
         "              if (!loadAttempted && resolved.canLoadVideo === true && kindHint === 'video' &&\n"
         "                  videoPreload.canRequest(evt.chatId, locator.svrId, resolved) &&"),
        ("                  await wechatClient.loadVideo({ chatId: evt.chatId, svrId: locator.svrId, signal });",
         "                  await videoPreload.request({ chatId: evt.chatId, svrId: locator.svrId, signal }, resolved);"),
        ("      stopping = true;", "      stopping = true;\n      videoPreload.close();"),
    ]
    if quiet:
        changes.append(("  quiet.onQuiet = () => {", "  quiet.onQuiet = () => {\n    videoPreload.cancel();"))
    return changes


def transform(text, rollback=False):
    # Backend forks may omit the entire quiet monitor. A partial hook is unsafe.
    quiet = bool(re.search(r'(?<![\w.-])quiet\.', text))
    changes = edits(quiet)
    installed = 'videoPreload' in text or 'createVideoPreload' in text or 'video-preload.mjs' in text
    if installed:
        # Recognize the complete previous hook, never a partially edited one.
        old = changes[1][1].replace(' log, env: config.videoEnv,', ' log,')
        if text.count(old + '\n') == 1:
            text = text.replace(old + '\n', changes[1][1] + '\n')
    original = text
    if installed:
        for i, (before, after) in enumerate(changes, 1):
            if original.count(after + '\n') != 1:
                raise ValueError(f'partial or changed patch at hook {i}')
            original = original.replace(after + '\n', before + '\n')
        if any(s in original for s in ('videoPreload', 'createVideoPreload', 'video-preload.mjs')):
            raise ValueError('unexpected preload references')
    patched = original
    for i, (before, after) in enumerate(changes, 1):
        if original.count(before) != 1 or '\n' + before + '\n' not in '\n' + original:
            raise ValueError(f'missing or ambiguous hook {i}')
        patched = patched.replace(before, after)
    if installed and patched != text:
        raise ValueError('inconsistent installation')
    for anchor in ('function isGroupUserBlocked(', 'function isRevoked(', 'function sessionKey(',
                   'const messageArchive =', 'function shutdown() {', 'function accept(evt) {',
                   'const scheduled = scheduleIncoming(evt, key);'):
        if original.count(anchor) != 1:
            raise ValueError('incompatible inbound or lifecycle hooks')
    # Scope repeated guards to their own handler. Do not install into a fork
    # which moved an authorization check after the preload hook.
    def ordered(section, *anchors):
        last = -1
        for anchor in anchors:
            pos = section.find(anchor)
            if pos <= last or section.count(anchor) != 1:
                raise ValueError('missing, duplicate or reordered safety guard')
            last = pos

    inbound = patched[patched.index('function accept(evt) {'):
                      patched.index('const scheduled = scheduleIncoming(evt, key);')]
    self_guard = 'if (((evt.isSelf || evt.senderId === evt.selfId) && !evt.isFileHelper && !evt.pat) || !isChatAllowed(config, evt)) return;'
    if self_guard not in inbound:
        self_guard = 'if ((evt.isSelf && !evt.isFileHelper) || !isChatAllowed(config, evt)) return;'
    ordered(inbound, 'const localType = Number(inbound.localType);', 'redactIncoming(key, evt);',
            *(['if (!quiet.allowed || quiet.wasQuiet(mediaTimestampMs(evt))) return;'] if quiet else []),
            'if (evt.isGroup && isGroupUserBlocked(evt.chatId, evt.pat?.fromUsername || evt.senderId, evt.selfId)) return;',
            self_guard,
            'if (isRevoked(key, evt)) return;', 'videoPreload.offer(inbound);')
    ordered(patched, 'if (!secretEquals(req.headers.authorization,', 'if (!validEvent(evt))',
            'track(accept(evt));')
    ordered(patched, 'function shutdown() {', 'stopping = true;', 'videoPreload.close();')
    if re.search(r'\bloadVideo\b|/media/load-video', patched):
        raise ValueError('unhandled video click path')
    return original if rollback else patched


def apply(root, *, check=False, rollback=False):
    path = Path(root).absolute()
    for part in ('', 'bridge', 'src', 'index.mjs'):
        path = path / part
        if path.is_symlink() or path.resolve(strict=True) != path:
            raise ValueError('linked path refused')
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError('expected a single regular entry point')
    module = path.with_name('video-preload.mjs')
    if not rollback and (module.is_symlink() or not module.is_file()):
        raise ValueError('copy bridge/src/video-preload.mjs first')
    raw = path.read_bytes()
    newline = '\r\n' if b'\r\n' in raw else '\n'
    source = raw.decode('utf-8').replace(newline, '\n')
    if '\r' in source or source.replace('\n', newline).encode() != raw:
        raise ValueError('mixed line endings')
    data = transform(source, rollback).replace('\n', newline).encode()
    if data == raw:
        return 'unchanged'
    if check:
        return 'compatible, changes pending'
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.video-', delete=False) as out:
            temp = Path(out.name)
            out.write(data)
            out.flush()
            # A setgid directory or a mounted filesystem can assign an owner
            # different from the process. Compare the actual files first.
            created = os.fstat(out.fileno())
            if hasattr(os, 'fchown') and (info.st_uid, info.st_gid) != (created.st_uid, created.st_gid):
                os.fchown(out.fileno(), info.st_uid, info.st_gid)
            if stat.S_IMODE(os.fstat(out.fileno()).st_mode) != stat.S_IMODE(info.st_mode):
                os.chmod(temp, stat.S_IMODE(info.st_mode))
            os.fsync(out.fileno())
        if path.is_symlink() or not os.path.samestat(path.stat(), info) or path.read_bytes() != raw:
            raise ValueError('entry point changed during install')
        os.replace(temp, path)
        temp = None
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)
    return 'rolled back' if rollback else 'applied'


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('--check', action='store_true', help='validate without writing')
    parser.add_argument('--rollback', action='store_true', help='undo only this patch')
    args = parser.parse_args()
    try:
        print(apply(args.root, check=args.check, rollback=args.rollback))
    except (OSError, ValueError) as exc:
        parser.exit(1, 'video patch refused: ' + (str(exc) if type(exc) is ValueError else type(exc).__name__) + '\n')
