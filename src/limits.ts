export class BusyError extends Error {
  readonly code = "server_busy";
  constructor(max: number) {
    super(`Server busy: ${max} browser context(s) already in use. Retry shortly.`);
    this.name = "BusyError";
  }
}

/**
 * Counting semaphore with a bounded queue wait. Used to cap concurrent browser
 * contexts (MAX_CONCURRENCY, 1-2) on small hosts.
 */
export class Semaphore {
  private active = 0;
  private readonly queue: Array<{ resume: () => void; timer: NodeJS.Timeout }> = [];

  constructor(
    private readonly max: number,
    private readonly queueTimeoutMs: number,
  ) {}

  get inUse(): number {
    return this.active;
  }

  get queued(): number {
    return this.queue.length;
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.max) {
      this.active += 1;
      return this.createRelease();
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        resume: () => {
          clearTimeout(waiter.timer);
          resolve(this.createRelease());
        },
        timer: setTimeout(() => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(new BusyError(this.max));
        }, this.queueTimeoutMs),
      };
      this.queue.push(waiter);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        next.resume();
      } else {
        this.active -= 1;
      }
    };
  }
}
