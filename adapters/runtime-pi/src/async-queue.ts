export const DEFAULT_MAX_QUEUE_SIZE = 4096;

/**
 * Bounded push-to-pull async queue for bridging callback event subscriptions
 * to an AsyncIterable<T>. When the buffer reaches maxSize, the oldest buffered
 * item is evicted to prevent unbounded memory growth under slow consumers.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private buffer: Array<T | undefined> = [];
  private head = 0;
  private waiters: Array<(result: IteratorResult<T>) => void> = [];
  private waiterHead = 0;
  private readonly maxSize: number;
  private closed = false;
  private droppedCount = 0;

  constructor(maxSize: number = DEFAULT_MAX_QUEUE_SIZE) {
    this.maxSize = Math.max(1, maxSize);
  }

  get dropped(): number {
    return this.droppedCount;
  }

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

  private dequeueWaiter(): ((result: IteratorResult<T>) => void) | undefined {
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
    if (this.closed) {
      return;
    }
    const waiter = this.dequeueWaiter();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    if (this.buffer.length - this.head >= this.maxSize) {
      this.dequeueBuffer();
      this.droppedCount++;
    }
    this.buffer.push(item);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiterHead < this.waiters.length) {
      const waiter = this.dequeueWaiter();
      waiter?.({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.head < this.buffer.length) {
          const value = this.dequeueBuffer();
          return Promise.resolve({ value, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
      return: (): Promise<IteratorResult<T>> => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
