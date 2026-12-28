"""Admission to the existing GUI mutex. No request queue or deferred work."""
import threading


class GuiPriority:
    def __init__(self, lock):
        self.lock = lock
        self.state = threading.Lock()
        self.waiters = 0
        self.video = False
        self.deadline = self.group = self.group_id = None

    def start_video(self):
        with self.state:
            if self.waiters or not self.lock.acquire(blocking=False):
                return False
            self.video = True
            return True

    def end_video(self):
        with self.state:
            self.video = False
            self.lock.release()

    def pending(self):
        with self.state:
            return self.waiters > 0

    def start_send(self, sticker, remaining):
        # Only extend the old 5 s wait when a video owns the mutex. Register
        # before sleeping so another preload cannot jump the queue.
        with self.state:
            if sticker:
                return not self.waiters and self.lock.acquire(blocking=False)
            self.waiters += 1
            limit = 27 if self.video else 5
        try:
            return self.lock.acquire(timeout=max(0, min(limit, remaining)))
        finally:
            with self.state:
                self.waiters -= 1

    def check(self, now):
        if self.deadline is not None and now >= self.deadline:
            raise TimeoutError('GUI send deadline exceeded')

    def end_send(self):
        self.deadline = self.group = self.group_id = None
        self.lock.release()
