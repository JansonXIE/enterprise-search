/**
 * 并发闸门。
 *
 * 用在对外部系统（Confluence / Jira）的扇出处：限制同一时刻在途的请求组数，
 * 让峰值压力变成排队而不是一次性全部打到 wiki 上。
 *
 * 注意：这里控制的是「在途的外部请求」，不是单进程内的 CPU 并发。
 * 同步的 CPU 计算（分词、BM25）在单事件循环里本来就是串行的，
 * 真正的解法是降低单请求开销或增加进程数，不是加闸门。
 */

export class SemaphoreTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for a free slot`);
    this.name = 'SemaphoreTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

interface Waiter {
  grant: (release: () => void) => void;
  fail: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class Semaphore {
  private readonly limit: number;
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`Semaphore limit must be a positive integer, got ${limit}`);
    }
    this.limit = limit;
  }

  /** 当前占用中的槽位数 */
  get running(): number {
    return this.active;
  }

  /** 当前排队中的数量 */
  get queued(): number {
    return this.waiters.length;
  }

  /**
   * 申请一个槽位，返回幂等的 release。
   * timeoutMs > 0 时，排队超过该时长会以 SemaphoreTimeoutError 拒绝，
   * 且不会占用槽位——用于请求峰值时快速降级而不是无限期阻塞。
   */
  acquire(timeoutMs = 0): Promise<() => void> {
    if (this.active < this.limit && this.waiters.length === 0) {
      this.active += 1;
      return Promise.resolve(this.createRelease());
    }

    return new Promise<() => void>((grant, fail) => {
      const waiter: Waiter = { grant, fail };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) this.waiters.splice(index, 1);
          fail(new SemaphoreTimeoutError(timeoutMs));
        }, timeoutMs);
        // 排队计时器不应该拖住进程退出
        waiter.timer.unref?.();
      }
      this.waiters.push(waiter);
    });
  }

  /** 在闸门内执行 fn，无论成功失败都会释放槽位 */
  async run<T>(fn: () => Promise<T> | T, timeoutMs = 0): Promise<T> {
    const release = await this.acquire(timeoutMs);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.drain();
    };
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      if (waiter.timer) clearTimeout(waiter.timer);
      this.active += 1;
      waiter.grant(this.createRelease());
    }
  }
}
