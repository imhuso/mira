export const MODEL_PROVIDER_POINT = "model.provider" as const;
export const RUNTIME_POINT = "runtime" as const;

export interface ContributionEntry<T = unknown> {
  readonly owner: string;
  readonly item: T;
}

export type ContributionChangeListener = (point: string) => void;

type UniqueKeyExtractor = (item: unknown) => string;

function extractUniqueId(point: string): UniqueKeyExtractor {
  return (item: unknown): string => {
    if (
      typeof item !== "object" ||
      item === null ||
      typeof (item as { id?: unknown }).id !== "string" ||
      (item as { id: string }).id.trim().length === 0
    ) {
      throw new Error(
        `Contribution to "${point}" must be an object with a non-empty string "id"`,
      );
    }
    return (item as { id: string }).id;
  };
}

export class ContributionRegistry {
  private readonly points = new Map<string, ContributionEntry[]>();
  private readonly uniqueKeyExtractors = new Map<string, UniqueKeyExtractor>([
    [MODEL_PROVIDER_POINT, extractUniqueId(MODEL_PROVIDER_POINT)],
    [RUNTIME_POINT, extractUniqueId(RUNTIME_POINT)],
  ]);
  private readonly listeners = new Set<ContributionChangeListener>();

  onChange(listener: ContributionChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(point: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(point);
      } catch {
        // Isolate listener failures so remaining listeners still run and callers still receive disposers.
      }
    }
  }

  add<T>(point: string, item: T, owner: string): () => void {
    let list = this.points.get(point);
    if (!list) {
      list = [];
      this.points.set(point, list);
    }

    const extractKey = this.uniqueKeyExtractors.get(point);
    if (extractKey) {
      const key = extractKey(item);
      const conflict = list.find((existing) => extractKey(existing.item) === key);
      if (conflict) {
        throw new Error(
          `Duplicate "${point}" id "${key}": already registered by plugin "${conflict.owner}"`,
        );
      }
    }

    const entry: ContributionEntry = { owner, item };
    list.push(entry);
    this.notify(point);

    return () => {
      const current = this.points.get(point);
      if (!current) {
        return;
      }
      const idx = current.indexOf(entry);
      if (idx !== -1) {
        current.splice(idx, 1);
      }
      if (current.length === 0) {
        this.points.delete(point);
      }
      this.notify(point);
    };
  }

  removeByOwner(owner: string): void {
    const changedPoints: string[] = [];
    for (const [point, list] of this.points) {
      const remaining = list.filter((e) => e.owner !== owner);
      if (remaining.length !== list.length) {
        changedPoints.push(point);
      }
      if (remaining.length === 0) {
        this.points.delete(point);
      } else {
        this.points.set(point, remaining);
      }
    }
    for (const point of changedPoints) {
      this.notify(point);
    }
  }

  getAll<T = unknown>(point: string): readonly T[] {
    const list = this.points.get(point);
    if (!list) {
      return [];
    }
    return list.map((e) => e.item as T);
  }

  getEntries<T = unknown>(point: string): readonly ContributionEntry<T>[] {
    const list = this.points.get(point);
    if (!list) {
      return [];
    }
    return list.map((e) => ({ owner: e.owner, item: e.item as T }));
  }

  pointsList(): string[] {
    return [...this.points.keys()];
  }
}
