"""Optional Linux desktop check. Only stat known names, never open media or databases."""
import getpass
import re
import stat
import sys
from pathlib import Path


def targets(reference, chat_hash):
    ref = Path(reference)
    match = re.fullmatch(r'([0-9a-fA-F]{32})(?:(?:_thumb)?\.jpg|(?:_raw)?\.mp4)', ref.name)
    if (not ref.is_absolute() or '..' in ref.parts or not match
            or ref.parts[-4:-2] != ('msg', 'video')
            or not re.fullmatch(r'[0-9]{4}-(?:0[1-9]|1[0-2])', ref.parent.name)
            or (chat_hash and not re.fullmatch(r'[0-9a-f]{32}', chat_hash))):
        raise ValueError
    account = ref.parents[3]
    month = ref.parent.name
    stem = match.group(1)
    paths = {'cover': [ref.parent / (stem + ext) for ext in ('.jpg', '_thumb.jpg')]}
    folders = {'video': ref.parent}
    if chat_hash:
        folders['attach'] = account / 'msg/attach' / chat_hash / month / 'Video'
        folders['cache'] = account / 'cache' / month / 'Message' / chat_hash / 'Video'
    for label, folder in folders.items():
        paths[label] = [folder / (stem + ext) for ext in ('.mp4', '_raw.mp4')]
    return paths


def snapshot(paths):
    result = {}
    for label, candidates in paths.items():
        found = []
        for path in candidates:
            try:
                if path.parent.resolve() != path.parent:
                    raise ValueError
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError
                found.append((path.suffix, info.st_ino, info.st_size, info.st_mtime_ns))
            except FileNotFoundError:
                continue
            except (OSError, RuntimeError, ValueError):
                found = None
                break
        result[label] = found
    return result


def report(current, previous):
    def status(label, entries):
        if entries is None:
            return 'blocked'
        if not entries:
            return 'absent'
        if not any(entry[2] for entry in entries):
            return 'empty'
        if previous is None:
            return 'present'
        return 'unchanged' if entries == previous[label] else 'changed'
    return ' '.join(f'{key}={status(key, value)}' for key, value in current.items())


if __name__ == '__main__':
    try:
        if not sys.stdin.isatty():
            raise ValueError
        paths = targets(getpass.getpass('仅本机输入目标封面或 MP4 绝对路径（隐藏）: '),
                        getpass.getpass('可选，同会话的 32 位目录名（隐藏，未知直接回车）: '))
        previous = None
        for phase, instruction in [('A', '未播放时'), ('B', '保持不播放约 30 秒后'),
                                   ('C', '人工核对同一条视频并在接收端正常播放加载后')]:
            input(instruction + '按回车取样，无法确认目标请按 Ctrl+C 退出。')
            current = snapshot(paths)
            print(phase, report(current, previous))
            previous = current
    except (ValueError, OSError, IndexError, EOFError, KeyboardInterrupt):
        sys.exit('已停止。请仅在本机交互终端使用已确认的目标。')
