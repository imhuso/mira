interface ServiceEntry {
  readonly impl: unknown;
  readonly owner?: string;
}

export class ServiceRegistry {
  private readonly entries = new Map<string, ServiceEntry>();
  private readonly unregisterListeners = new Set<(name: string) => void>();

  onUnregister(listener: (name: string) => void): () => void {
    this.unregisterListeners.add(listener);
    return () => {
      this.unregisterListeners.delete(listener);
    };
  }

  register<T>(name: string, impl: T, owner?: string): void {
    if (impl === undefined) {
      throw new Error(`Service "${name}" implementation cannot be undefined`);
    }
    if (this.entries.has(name)) {
      throw new Error(`Service "${name}" is already registered`);
    }
    this.entries.set(name, { impl, owner });
  }

  unregister(name: string, owner?: string): boolean {
    const entry = this.entries.get(name);
    if (!entry) {
      return false;
    }
    if (entry.owner !== undefined && entry.owner !== owner) {
      return false;
    }
    const deleted = this.entries.delete(name);
    if (deleted) {
      for (const listener of [...this.unregisterListeners]) {
        listener(name);
      }
    }
    return deleted;
  }

  unregisterByOwner(owner: string): string[] {
    const removed: string[] = [];
    for (const [name, entry] of this.entries) {
      if (entry.owner === owner) {
        this.entries.delete(name);
        removed.push(name);
      }
    }
    return removed;
  }

  get<T = unknown>(name: string): T {
    const entry = this.entries.get(name);
    if (!entry) {
      throw new Error(`Service "${name}" is not registered`);
    }
    return entry.impl as T;
  }

  tryGet<T = unknown>(name: string): T | undefined {
    const entry = this.entries.get(name);
    return entry ? (entry.impl as T) : undefined;
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  namesByOwner(owner: string): string[] {
    const owned: string[] = [];
    for (const [name, entry] of this.entries) {
      if (entry.owner === owner) {
        owned.push(name);
      }
    }
    return owned;
  }
}
