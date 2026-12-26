import type { KernelLogger, Unsubscribe } from "./types.ts";

type EventHandler = (payload: unknown, event: string) => void;

export class EventBus {
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private readonly handlerSnapshots = new Map<string, readonly EventHandler[]>();
  private readonly wildcardHandlers = new Set<EventHandler>();
  private wildcardSnapshot: readonly EventHandler[] = [];
  private logger?: KernelLogger;

  constructor(logger?: KernelLogger) {
    this.logger = logger;
  }

  setLogger(logger: KernelLogger): void {
    this.logger = logger;
  }

  on<T = unknown>(
    event: string,
    handler: (payload: T, eventName: string) => void,
  ): Unsubscribe {
    const fn = handler as EventHandler;
    if (event === "*") {
      this.wildcardHandlers.add(fn);
      this.wildcardSnapshot = [...this.wildcardHandlers];
      return () => {
        this.wildcardHandlers.delete(fn);
        this.wildcardSnapshot = [...this.wildcardHandlers];
      };
    }
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(fn);
    this.handlerSnapshots.set(event, [...set]);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) {
        this.handlers.delete(event);
        this.handlerSnapshots.delete(event);
      } else if (set) {
        this.handlerSnapshots.set(event, [...set]);
      }
    };
  }

  off<T = unknown>(
    event: string,
    handler: (payload: T, eventName: string) => void,
  ): void {
    const fn = handler as EventHandler;
    if (event === "*") {
      this.wildcardHandlers.delete(fn);
      this.wildcardSnapshot = [...this.wildcardHandlers];
      return;
    }
    const set = this.handlers.get(event);
    if (set) {
      set.delete(fn);
      if (set.size === 0) {
        this.handlers.delete(event);
        this.handlerSnapshots.delete(event);
      } else {
        this.handlerSnapshots.set(event, [...set]);
      }
    }
  }

  emit<T = unknown>(event: string, payload: T): void {
    const specific = this.handlerSnapshots.get(event);
    if (specific) {
      for (let i = 0; i < specific.length; i++) {
        try {
          specific[i]!(payload, event);
        } catch (err) {
          this.logger?.error(`Event listener threw for "${event}"`, err);
        }
      }
    }
    const wildcards = this.wildcardSnapshot;
    if (wildcards.length > 0) {
      for (let i = 0; i < wildcards.length; i++) {
        try {
          wildcards[i]!(payload, event);
        } catch (err) {
          this.logger?.error(`Wildcard event listener threw for "${event}"`, err);
        }
      }
    }
  }

  clear(): void {
    this.handlers.clear();
    this.handlerSnapshots.clear();
    this.wildcardHandlers.clear();
    this.wildcardSnapshot = [];
  }
}
