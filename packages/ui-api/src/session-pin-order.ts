/**
 * Global order of pinned root sessions, shared by Core and every client so the
 * sidebar, CLI and persisted state always agree. `sortOrder` means nothing on
 * an unpinned or child session.
 */
export interface PinnedOrderFields {
  readonly id: string;
  readonly createdAt: number;
  readonly sortOrder?: number | undefined;
}

/**
 * Pins without an order (from before orders were global) come first, then
 * `sortOrder` ascending; ties fall back to newest created, then id. Status and
 * activity are deliberately ignored so pinned rows never move on their own.
 */
export function comparePinnedOrder(a: PinnedOrderFields, b: PinnedOrderFields): number {
  if (a.sortOrder !== b.sortOrder) {
    if (a.sortOrder === undefined) return -1;
    if (b.sortOrder === undefined) return 1;
    return a.sortOrder - b.sortOrder;
  }
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  return a.id.localeCompare(b.id);
}

export interface PinToTopOrders {
  /** Order for the newly pinned session, ahead of every existing pin. */
  readonly top: number;
  /** Existing pins that need a new order first (only when some were missing or duplicated). */
  readonly normalized: ReadonlyMap<string, number>;
}

/** Orders needed to put a new pin ahead of `pinned` (the other pinned sessions, any order). */
export function resolvePinToTop(pinned: readonly PinnedOrderFields[]): PinToTopOrders {
  const normalized = new Map<string, number>();
  if (pinned.length === 0) return { top: 0, normalized };
  const orders = pinned.map((s) => s.sortOrder);
  const isClean = !orders.includes(undefined) && new Set(orders).size === orders.length;
  if (isClean) {
    return { top: Math.min(...(orders as number[])) - 1, normalized };
  }
  [...pinned].sort(comparePinnedOrder).forEach((s, index) => {
    if (s.sortOrder !== index) normalized.set(s.id, index);
  });
  return { top: -1, normalized };
}

/**
 * Applies a requested order to the current one. Pins the caller did not mention
 * (hidden by a filter, archived, or pinned meanwhile) stay right behind the pin
 * they already followed, or in front when nothing preceded them.
 */
export function mergePinnedOrder(
  currentIds: readonly string[],
  requestedIds: readonly string[],
  movedId?: string,
): string[] {
  const requested = [...new Set(requestedIds)];
  const mentioned = new Set(requested);
  const leading: string[] = [];
  const followers = new Map<string, string[]>();
  let bucket = leading;
  for (const id of currentIds) {
    if (!mentioned.has(id)) {
      bucket.push(id);
    } else if (id !== movedId) {
      bucket = [];
      followers.set(id, bucket);
    }
  }
  return [...leading, ...requested.flatMap((id) => [id, ...(followers.get(id) ?? [])])];
}
