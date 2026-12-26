export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private buffer: Array<T | undefined> = [];
  private head = 0;
  private waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private waiterHead = 0;
  private ended = false;
  private failure: unknown;
  private hasFailure = false;

  private dequeueBuffer(): T {
    const value = this.buffer[this.head] as T;
    this.buffer[this.head] = undefined;
    this.head++;
    if (this.head === this.buffer.length) {
      this.buffer.length = 0;
      this.head = 0;
    } else if (this.head > 64 && this.head * 2 >= this.buffer.length) {
      this.buffer = this.buffer.slice(this.head);
      this.head = 0;
    }
    return value;
  }

  private dequeueWaiter() {
    if (this.waiterHead >= this.waiters.length) {
      return undefined;
    }
    const waiter = this.waiters[this.waiterHead];
    this.waiterHead++;
    if (this.waiterHead === this.waiters.length) {
      this.waiters.length = 0;
      this.waiterHead = 0;
    }
    return waiter;
  }

  push(item: T): void {
    if (this.ended) {
      return;
    }
    const waiter = this.dequeueWaiter();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.buffer.push(item);
  }

  end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    while (this.waiterHead < this.waiters.length) {
      this.dequeueWaiter()!.resolve({ value: undefined as T, done: true });
    }
  }

  fail(err: unknown): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.failure = err;
    this.hasFailure = true;
    while (this.waiterHead < this.waiters.length) {
      this.dequeueWaiter()!.reject(err);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.head < this.buffer.length) {
          return Promise.resolve({ value: this.dequeueBuffer(), done: false });
        }
        if (this.hasFailure) {
          const err = this.failure;
          this.hasFailure = false;
          return Promise.reject(err);
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as T, done: true });
        }
        return new Promise((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
    };
  }
}
