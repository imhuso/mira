/**
 * LRU cache bounded by both entry count and an explicit accumulated cost.
 *
 * Memory-heavy module caches (syntax-highlight tokens, workspace file contents,
 * image previews, rendered SVG) must budget by approximate retained size rather
 * than entry count alone: a single 100 KB source file can retain tens of
 * thousands of token objects, so a fixed count of 180 entries can grow the
 * WebView process into hundreds of megabytes.
 */
export interface BoundedCacheOptions<K, V> {
  readonly maxCost: number;
  readonly maxEntries?: number;
  readonly onEvict?: (key: K, value: V) => void;
}

interface CacheEntry<V> {
  readonly value: V;
  readonly cost: number;
}

export class BoundedCache<K, V> {
  private readonly entries = new Map<K, CacheEntry<V>>();
  private totalCost = 0;

  constructor(private readonly options: BoundedCacheOptions<K, V>) {}

  get size(): number {
    return this.entries.size;
  }

  get total(): number {
    return this.totalCost;
  }

  get(key: K): V | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    // Refresh recency so eviction tracks working set, not first insertion order.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  peek(key: K): V | undefined {
    return this.entries.get(key)?.value;
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  set(key: K, value: V, cost: number): boolean {
    const normalized = Number.isFinite(cost) && cost > 0 ? cost : 0;
    const existing = this.entries.get(key);
    if (existing) {
      this.totalCost -= existing.cost;
      this.entries.delete(key);
      this.options.onEvict?.(key, existing.value);
    }
    if (normalized > this.options.maxCost) {
      this.totalCost = Math.max(0, this.totalCost);
      return false;
    }
    const maxEntries = this.options.maxEntries ?? Number.POSITIVE_INFINITY;
    while (
      this.entries.size > 0 &&
      (this.entries.size >= maxEntries ||
        this.totalCost + normalized > this.options.maxCost)
    ) {
      this.evictOldest();
    }
    this.entries.set(key, { value, cost: normalized });
    this.totalCost += normalized;
    return true;
  }

  delete(key: K): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.entries.delete(key);
    this.totalCost -= existing.cost;
    this.options.onEvict?.(key, existing.value);
    return true;
  }

  clear(): void {
    for (const [key, entry] of this.entries) {
      this.options.onEvict?.(key, entry.value);
    }
    this.entries.clear();
    this.totalCost = 0;
  }

  keys(): IterableIterator<K> {
    return this.entries.keys();
  }

  private evictOldest(): void {
    const oldest = this.entries.entries().next().value as
      | [K, CacheEntry<V>]
      | undefined;
    if (!oldest) return;
    const [key, entry] = oldest;
    this.entries.delete(key);
    this.totalCost -= entry.cost;
    this.options.onEvict?.(key, entry.value);
  }
}
