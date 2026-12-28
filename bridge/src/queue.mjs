export class SessionQueue {
  constructor(maxConcurrency = 3) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new TypeError('maxConcurrency must be a positive integer');
    }
    this.maxConcurrency = maxConcurrency;
    this.activeCount = 0;
    this.waiters = [];
    this.sessionChains = new Map();
  }

  async acquire() {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount++;
      return;
    }
    // Slot is transferred directly by release() without decrementing activeCount,
    // so woken waiters do not increment activeCount again (prevents race oversubscription).
    await new Promise(resolve => this.waiters.push(resolve));
  }

  release() {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.activeCount = Math.max(0, this.activeCount - 1);
    }
  }

  enqueue(sessionKey, task) {
    const previous = this.sessionChains.get(sessionKey) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      await this.acquire();
      try {
        return await task();
      } finally {
        this.release();
      }
    });

    const finish = () => {
      if (this.sessionChains.get(sessionKey) === cleanup) {
        this.sessionChains.delete(sessionKey);
      }
    };
    const cleanup = run.then(finish, finish);
    this.sessionChains.set(sessionKey, cleanup);
    return run;
  }

  get stats() {
    return {
      activeCount: this.activeCount,
      waitingCount: this.waiters.length,
      queuedSessions: this.sessionChains.size,
      maxConcurrency: this.maxConcurrency,
    };
  }
}
