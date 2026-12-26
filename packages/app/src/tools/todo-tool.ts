import type { Kernel } from "@mira/kernel";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type { Store } from "@mira/store-api";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProgressTodoItem,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";

export const CORE_TODO_TOOL_PROVIDER_ID = "mira.core.todo";
export const SESSION_TODO_UPDATED_TOPIC = "session.todo.updated";
export const TODO_KV_PREFIX = "session.todo:";

export type TodoItemStatus = "pending" | "active" | "done" | "dropped";

export interface TodoItem extends ToolProgressTodoItem {
  readonly id: string;
  readonly text: string;
  readonly status: TodoItemStatus;
  readonly phase?: string;
}

export function countOpenTodos(items: readonly TodoItem[]): number {
  return items.filter((it) => it.status === "pending" || it.status === "active").length;
}

export const TODO_TOOL_DEFINITION: ToolDefinition = {
  name: "todo",
  description:
    "Manage session checklist (`init`, `start`, `done`, `drop`, `append`, `list`). Use `drop` with `all: true` (no `id`) to mark every pending/active item as dropped while leaving done/dropped items unchanged.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["init", "start", "done", "drop", "append", "list"],
      },
      id: { type: "string" },
      all: {
        type: "boolean",
        description:
          "When action is `drop`, set true (without `id`) to mark every pending/active item as dropped; done/dropped items remain unchanged.",
      },
      items: {
        type: "array",
        items: {
          type: "object",
          required: ["text"],
          properties: {
            id: { type: "string" },
            text: { type: "string" },
            phase: { type: "string" },
            status: {
              type: "string",
              enum: ["pending", "active", "done", "dropped"],
            },
          },
        },
      },
    },
  },
  annotations: {
    title: "Todo",
    readOnlyHint: true,
  },
  toolClass: "read-only",
};

function isValidStatus(v: unknown): v is TodoItemStatus {
  return v === "pending" || v === "active" || v === "done" || v === "dropped";
}

export class TodoManager {
  private readonly kernel?: Kernel;
  private readonly cache = new Map<string, TodoItem[]>();
  /**
   * Per-session mutation queue. Models routinely issue `done` + `start` in the same
   * turn and runtimes execute them concurrently; unserialized read-modify-write let
   * the later call overwrite the earlier one (checklist appeared frozen).
   */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(kernel?: Kernel) {
    this.kernel = kernel;
  }

  private serialize<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(sessionId) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => undefined);
    this.queues.set(sessionId, tail);
    void tail.then(() => {
      if (this.queues.get(sessionId) === tail) this.queues.delete(sessionId);
    });
    return run;
  }

  private getStore(): Store | undefined {
    return this.kernel?.services.tryGet<Store>("store");
  }

  async getTodos(sessionId: string): Promise<readonly TodoItem[]> {
    const cached = this.cache.get(sessionId);
    if (cached) {
      return cached;
    }
    const store = this.getStore();
    if (store) {
      const saved = await store.kv.get<TodoItem[]>(`${TODO_KV_PREFIX}${sessionId}`);
      if (Array.isArray(saved)) {
        this.cache.set(sessionId, saved);
        return saved;
      }
    }
    return [];
  }

  /** Read after any already-queued writes for the session have landed (same-turn `done` + report_outcome). */
  async settledTodos(sessionId: string): Promise<readonly TodoItem[]> {
    await this.queues.get(sessionId);
    return this.getTodos(sessionId);
  }

  private async saveTodos(sessionId: string, items: TodoItem[]): Promise<void> {
    this.cache.set(sessionId, items);
    const store = this.getStore();
    if (store) {
      await store.kv.set(`${TODO_KV_PREFIX}${sessionId}`, items);
    }
    this.kernel?.events.emit(SESSION_TODO_UPDATED_TOPIC, {
      sessionId,
      items,
    });
  }

  addItem(
    sessionId: string,
    text: string,
    phase?: string,
  ): Promise<readonly TodoItem[]> {
    return this.serialize(sessionId, async () => {
    const trimmed = text.trim();
    if (!trimmed) return this.getTodos(sessionId);
    const items = [...(await this.getTodos(sessionId))];
    let maxNum = items.length;
    for (const it of items) {
      const m = /^t(\d+)$/.exec(it.id);
      if (m) maxNum = Math.max(maxNum, Number.parseInt(m[1]!, 10));
    }
    const nextItem: TodoItem = {
      id: `t${maxNum + 1}`,
      text: trimmed,
      status: items.some((it) => it.status === "active") ? "pending" : "active",
      ...(phase?.trim() ? { phase: phase.trim() } : {}),
    };
    items.push(nextItem);
    await this.saveTodos(sessionId, items);
    return items;
    });
  }

  updateItem(
    sessionId: string,
    id: string,
    patch: { readonly status?: TodoItemStatus; readonly text?: string },
  ): Promise<readonly TodoItem[]> {
    return this.serialize(sessionId, async () => {
    const items = [...(await this.getTodos(sessionId))];
    const idx = items.findIndex((it) => it.id === id);
    if (idx < 0) return items;

    const current = items[idx]!;
    const nextText =
      patch.text !== undefined && patch.text.trim().length > 0
        ? patch.text.trim()
        : current.text;
    const nextStatus =
      patch.status && isValidStatus(patch.status)
        ? patch.status
        : current.status;

    if (nextStatus === "active") {
      for (let i = 0; i < items.length; i++) {
        if (i !== idx && items[i]!.status === "active") {
          items[i] = { ...items[i]!, status: "pending" };
        }
      }
    }

    items[idx] = { ...current, text: nextText, status: nextStatus };

    if (
      nextStatus === "done" &&
      !items.some((it) => it.status === "active")
    ) {
      const nextPending = items.findIndex((it) => it.status === "pending");
      if (nextPending >= 0) {
        items[nextPending] = { ...items[nextPending]!, status: "active" };
      }
    }

    await this.saveTodos(sessionId, items);
    return items;
    });
  }

  removeItem(sessionId: string, id: string): Promise<readonly TodoItem[]> {
    return this.serialize(sessionId, async () => {
      const prev = await this.getTodos(sessionId);
      const items = prev.filter((it) => it.id !== id);
      if (items.length === prev.length) return prev;
      await this.saveTodos(sessionId, items);
      return items;
    });
  }

  clearItems(sessionId: string): Promise<readonly TodoItem[]> {
    return this.serialize(sessionId, async () => {
      await this.saveTodos(sessionId, []);
      return [];
    });
  }

  replaceTodos(
    sessionId: string,
    rawItems: ReadonlyArray<{
      readonly id?: string;
      readonly text: string;
      readonly status?: TodoItemStatus;
      readonly phase?: string;
    }>,
  ): Promise<readonly TodoItem[]> {
    return this.serialize(sessionId, async () => {
    const items: TodoItem[] = rawItems
      .map((rec, idx) => ({
        id:
          typeof rec.id === "string" && rec.id.trim().length > 0
            ? rec.id.trim()
            : `t${idx + 1}`,
        text: rec.text.trim(),
        status: isValidStatus(rec.status) ? rec.status : "pending",
        ...(typeof rec.phase === "string" && rec.phase.trim().length > 0
          ? { phase: rec.phase.trim() }
          : {}),
      }))
      .filter((it) => it.text.length > 0);
    if (items.length > 0 && !items.some((it) => it.status === "active")) {
      const firstPending = items.findIndex((it) => it.status === "pending");
      if (firstPending >= 0) {
        items[firstPending] = { ...items[firstPending]!, status: "active" };
      }
    }
    await this.saveTodos(sessionId, items);
    return items;
    });
  }

  execute(
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const sessionId =
      (typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId) ||
      (typeof args.sessionId === "string" && args.sessionId) ||
      "default";
    return this.serialize(sessionId, () => this.executeLocked(sessionId, args, ctx));
  }

  private async executeLocked(
    sessionId: string,
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    // sessionId resolved by execute(); serialized per session.
    const action =
      typeof args.action === "string" ? args.action.toLowerCase() : "list";

    let items = [...(await this.getTodos(sessionId))];

    if (action === "init") {
      const rawItems = Array.isArray(args.items) ? args.items : [];
      items = rawItems
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((rec, idx) => ({
          id:
            typeof rec.id === "string" && rec.id.trim().length > 0
              ? rec.id.trim()
              : `t${idx + 1}`,
          text: typeof rec.text === "string" ? rec.text.trim() : String(rec.text ?? ""),
          status: isValidStatus(rec.status) ? rec.status : "pending",
          ...(typeof rec.phase === "string" && rec.phase.trim().length > 0
            ? { phase: rec.phase.trim() }
            : {}),
        }))
        .filter((it) => it.text.length > 0);

      if (items.length > 0 && !items.some((it) => it.status === "active")) {
        const firstPending = items.findIndex((it) => it.status === "pending");
        if (firstPending >= 0) {
          items[firstPending] = { ...items[firstPending]!, status: "active" };
        }
      }
      await this.saveTodos(sessionId, items);
    } else if (action === "append") {
      const rawItems = Array.isArray(args.items) ? args.items : [];
      let nextIdx = items.length + 1;
      for (const x of rawItems) {
        if (!x || typeof x !== "object") continue;
        const rec = x as Record<string, unknown>;
        const text = typeof rec.text === "string" ? rec.text.trim() : "";
        if (!text) continue;
        items.push({
          id:
            typeof rec.id === "string" && rec.id.trim().length > 0
              ? rec.id.trim()
              : `t${nextIdx++}`,
          text,
          status: isValidStatus(rec.status) ? rec.status : "pending",
          ...(typeof rec.phase === "string" && rec.phase.trim().length > 0
            ? { phase: rec.phase.trim() }
            : {}),
        });
      }
      await this.saveTodos(sessionId, items);
    } else if (action === "start" || action === "done" || action === "drop") {
      const targetId = typeof args.id === "string" ? args.id.trim() : "";
      if (action === "drop" && args.all === true) {
        if (targetId) {
          return {
            content: [
              {
                type: "text",
                text: isEnglishUiLanguage(
                  this.kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
                )
                  ? `Pass either "all": true or "id" for drop, not both.`
                  : `drop 请只传 "all": true 或 "id" 其中之一，不要同时传入。`,
              },
            ],
            isError: true,
          };
        }
        items = items.map((it) =>
          it.status === "pending" || it.status === "active"
            ? { ...it, status: "dropped" }
            : it,
        );
        await this.saveTodos(sessionId, items);
      } else {
        if (!targetId) {
          return {
            content: [
              {
                type: "text",
                text: isEnglishUiLanguage(
                  this.kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
                )
                  ? `Missing required parameter "id" for ${action}.`
                  : `${action} 缺少必填参数 "id"。`,
              },
            ],
            isError: true,
          };
        }
        const idx = items.findIndex((it) => it.id === targetId);
        if (idx < 0) {
          return {
            content: [
              {
                type: "text",
                text: isEnglishUiLanguage(
                  this.kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
                )
                  ? `Todo item "${targetId}" not found.`
                  : `未找到待办项 "${targetId}"。`,
              },
            ],
            isError: true,
          };
        }
        if (action === "start") {
          items = items.map((it, i) =>
            i === idx
              ? { ...it, status: "active" }
              : it.status === "active"
                ? { ...it, status: "pending" }
                : it,
          );
        } else if (action === "done") {
          items[idx] = { ...items[idx]!, status: "done" };
          if (!items.some((it) => it.status === "active")) {
            const nextPending = items.findIndex((it) => it.status === "pending");
            if (nextPending >= 0) {
              items[nextPending] = { ...items[nextPending]!, status: "active" };
            }
          }
        } else {
          items[idx] = { ...items[idx]!, status: "dropped" };
        }
        await this.saveTodos(sessionId, items);
      }
    }

    ctx?.report?.({ kind: "todo", items });

    if (items.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: isEnglishUiLanguage(
              this.kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
            )
              ? "Todo list is empty."
              : "待办列表为空。",
          },
        ],
      };
    }
    const formatted = items
      .map((it) => {
        const mark =
          it.status === "done"
            ? "[x]"
            : it.status === "active"
              ? "[>]"
              : it.status === "dropped"
                ? "[-]"
                : "[ ]";
        return `${mark} ${it.id}${it.phase ? ` (${it.phase})` : ""}: ${it.text}`;
      })
      .join("\n");
    return { content: [{ type: "text", text: formatted }] };
  }
}

export function createCoreTodoToolProvider(manager: TodoManager, kernel?: Kernel): ToolProvider {
  return {
    id: CORE_TODO_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [TODO_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (call.name !== "todo") {
        const isEn = isEnglishUiLanguage(
          kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
        );
        return {
          content: [
            {
              type: "text",
              text: isEn ? `Unknown todo tool: "${call.name}"` : `未知的 todo 工具："${call.name}"`,
            },
          ],
          isError: true,
        };
      }
      return manager.execute(call.arguments, ctx);
    },
  };
}

export function registerCoreTodoTool(kernel: Kernel): TodoManager {
  const existing = kernel.services.tryGet<TodoManager>("todos");
  if (existing) {
    return existing;
  }
  const manager = new TodoManager(kernel);
  kernel.services.register("todos", manager, "core");
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    createCoreTodoToolProvider(manager, kernel),
    "core",
  );
  return manager;
}
