"""Run synthetic tests with temporary files under the project and no external I/O."""
import os
from pathlib import Path
import sys
import tempfile
import unittest


def offline(event, args):
    if event == 'subprocess.Popen':
        raise AssertionError('Unexpected subprocess in driver tests')
    if event in ('socket.connect', 'socket.getaddrinfo', 'socket.bind'):
        host = args[0] if event == 'socket.getaddrinfo' else args[1][0]
        if host != '127.0.0.1':
            raise AssertionError('Driver tests require loopback')


if __name__ == '__main__':
    sys.addaudithook(offline)
    for key in list(os.environ):
        if key.startswith(('WECHAT_', 'QQ_')):
            del os.environ[key]
    driver = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(dir=driver.parent, prefix='.test-driver-') as directory:
        tempfile.tempdir = directory
        suite = unittest.defaultTestLoader.discover(str(driver))
        result = unittest.TextTestRunner().run(suite)
    sys.exit(not result.wasSuccessful())
