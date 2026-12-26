import path from "node:path";
import type { Kernel } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import { resolveCanonicalProjectRoot } from "./mira-config.ts";
import type { MemoryService } from "./memory-service.ts";

export const HABIT_SERVICE_NAME = "habits";
const HABIT_KV_PREFIX = "habit:index:";

export interface HabitRecord {
  readonly id: string;
  readonly category: string;
  readonly key: string;
  readonly choice: string;
  readonly projectKey: string;
  readonly cwd?: string;
  readonly recordedAt: string;
}

export interface HabitRecordInput {
  readonly category: string;
  readonly key: string;
  readonly choice: string;
  readonly cwd?: string;
  /**
   * Who produced the choice: `owner` = the authenticated user deciding (briefing, App, bound IM);
   * `observed` = a fact Core saw (user merged/closed a PR); `untrusted` = derived from external
   * content and therefore never recorded.
   */
  readonly source: "owner" | "observed" | "untrusted";
}

export interface HabitLookupInput {
  readonly category: string;
  readonly key: string;
  readonly cwd?: string;
  readonly hardGated?: boolean;
}

export interface HabitLookupResult {
  readonly choice?: string;
  readonly conflict: boolean;
  readonly count: number;
}

export interface HabitListInput {
  readonly cwd?: string;
  readonly category?: string;
}

export interface HabitForgetInput {
  readonly id: string;
  readonly cwd?: string;
}

export interface HabitServiceOptions {
  readonly memory?: MemoryService;
  readonly store?: Store;
}

function resolveProjectKey(cwd?: string): string {
  const raw = cwd?.trim() || process.cwd();
  const canonical = resolveCanonicalProjectRoot(raw);
  return path.basename(canonical) || "default";
}

export class HabitService {
  private readonly kernel: Kernel;
  private readonly explicitMemory?: MemoryService;
  private readonly explicitStore?: Store;
  private readonly fallbackIndex = new Map<string, HabitRecord[]>();

  constructor(kernel: Kernel, options: HabitServiceOptions = {}) {
    this.kernel = kernel;
    this.explicitMemory = options.memory;
    this.explicitStore = options.store;
  }

  private getStore(): Store | undefined {
    return this.explicitStore ?? this.kernel.services.tryGet<Store>("store");
  }

  private getMemory(): MemoryService | undefined {
    return (
      this.explicitMemory ??
      this.kernel.services.tryGet<MemoryService>("memory")
    );
  }

  private async readIndex(projectKey: string): Promise<HabitRecord[]> {
    const store = this.getStore();
    if (store) {
      const items = await store.kv.get<HabitRecord[]>(
        `${HABIT_KV_PREFIX}${projectKey}`,
      );
      return Array.isArray(items) ? items : [];
    }
    return this.fallbackIndex.get(projectKey) ?? [];
  }

  private async writeIndex(
    projectKey: string,
    items: HabitRecord[],
  ): Promise<void> {
    const store = this.getStore();
    if (store) {
      await store.kv.set(`${HABIT_KV_PREFIX}${projectKey}`, items);
      return;
    }
    this.fallbackIndex.set(projectKey, items);
  }

  async record(input: HabitRecordInput): Promise<HabitRecord | undefined> {
    // Only owner decisions or Core-observed facts teach habits; anything derived
    // from untrusted content (forwarded IM text, web pages, issue bodies) must never poison them.
    if (input.source === "untrusted") return undefined;
    const category = input.category.trim();
    const key = input.key.trim();
    const choice = input.choice.trim();
    const projectKey = resolveProjectKey(input.cwd);
    const entry: HabitRecord = {
      id: crypto.randomUUID(),
      category,
      key,
      choice,
      projectKey,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      recordedAt: new Date().toISOString(),
    };

    const existing = await this.readIndex(projectKey);
    await this.writeIndex(projectKey, [...existing, entry]);

    const memory = this.getMemory();
    if (memory) {
      try {
        await memory.add({
          content: JSON.stringify({
            type: "habit",
            category,
            key,
            choice,
            projectKey,
            recordedAt: entry.recordedAt,
          }),
          context: `habit:${category}:${key}`,
          cwd: input.cwd,
          global: false,
        });
      } catch {
        // Fail open: local Store kv index remains authoritative for deterministic lookup.
      }
    }

    return entry;
  }

  async lookup(input: HabitLookupInput): Promise<HabitLookupResult> {
    if (input.hardGated) {
      return { choice: undefined, conflict: false, count: 0 };
    }

    const category = input.category.trim();
    const key = input.key.trim();
    const projectKey = resolveProjectKey(input.cwd);
    const items = await this.readIndex(projectKey);
    const matching = items.filter(
      (item) => item.category === category && item.key === key,
    );

    if (matching.length === 0) {
      return { choice: undefined, conflict: false, count: 0 };
    }

    const distinctChoices = new Set(matching.map((item) => item.choice));
    if (distinctChoices.size > 1) {
      return { choice: undefined, conflict: true, count: matching.length };
    }

    if (matching.length >= 2) {
      return {
        choice: matching[0]!.choice,
        conflict: false,
        count: matching.length,
      };
    }

    return { choice: undefined, conflict: false, count: matching.length };
  }

  async list(input: HabitListInput = {}): Promise<readonly HabitRecord[]> {
    const projectKey = resolveProjectKey(input.cwd);
    const items = await this.readIndex(projectKey);
    if (input.category?.trim()) {
      const category = input.category.trim();
      return items.filter((item) => item.category === category);
    }
    return items;
  }

  async forget(
    input: HabitForgetInput,
  ): Promise<{ readonly ok: true; readonly id: string; readonly removed: number }> {
    const projectKey = resolveProjectKey(input.cwd);
    const items = await this.readIndex(projectKey);
    const next = items.filter((item) => item.id !== input.id);
    const removed = items.length - next.length;
    if (removed > 0) {
      await this.writeIndex(projectKey, next);
    }
    return { ok: true, id: input.id, removed };
  }
}
