import { create } from "zustand";

export type ToastTone = "default" | "success" | "warning" | "error";

export interface ToastItem {
  readonly id: string;
  readonly title?: string;
  readonly message: string;
  readonly tone: ToastTone;
  readonly durationMs: number;
  readonly closing?: boolean;
  readonly action?: {
    readonly label: string;
    readonly onClick: () => void;
  };
}

interface ToastState {
  readonly items: readonly ToastItem[];
  readonly push: (input: {
    readonly id?: string;
    readonly title?: string;
    readonly message: string;
    readonly tone?: ToastTone;
    readonly durationMs?: number;
    readonly action?: { readonly label: string; readonly onClick: () => void };
  }) => string;
  readonly dismiss: (id: string) => void;
  readonly removeImmediate: (id: string) => void;
}

const EXIT_DURATION_MS = 140;
const MAX_VISIBLE_TOASTS = 4;
let toastSeq = 0;

export const useToastStore = create<ToastState>((set, get) => ({
  items: [],
  push: (input) => {
    const id = input.id ?? `toast-${++toastSeq}-${Date.now()}`;
    const item: ToastItem = {
      id,
      ...(input.title ? { title: input.title } : {}),
      message: input.message,
      tone: input.tone ?? "default",
      durationMs: input.durationMs ?? 3400,
      ...(input.action ? { action: input.action } : {}),
    };
    set((state) => {
      const withoutDup = state.items.filter((t) => t.id !== id);
      const next = [...withoutDup, item];
      return {
        items:
          next.length > MAX_VISIBLE_TOASTS
            ? next.slice(next.length - MAX_VISIBLE_TOASTS)
            : next,
      };
    });
    return id;
  },
  dismiss: (id) => {
    const target = get().items.find((t) => t.id === id);
    if (!target || target.closing) return;
    set((state) => ({
      items: state.items.map((t) =>
        t.id === id ? { ...t, closing: true } : t,
      ),
    }));
    setTimeout(() => {
      get().removeImmediate(id);
    }, EXIT_DURATION_MS);
  },
  removeImmediate: (id) => {
    set((state) => ({
      items: state.items.filter((t) => t.id !== id),
    }));
  },
}));

export const toast = {
  message(
    message: string,
    opts?: {
      readonly id?: string;
      readonly title?: string;
      readonly durationMs?: number;
      readonly action?: { readonly label: string; readonly onClick: () => void };
    },
  ): string {
    return useToastStore.getState().push({ message, tone: "default", ...opts });
  },
  success(
    message: string,
    opts?: {
      readonly id?: string;
      readonly title?: string;
      readonly durationMs?: number;
      readonly action?: { readonly label: string; readonly onClick: () => void };
    },
  ): string {
    return useToastStore.getState().push({ message, tone: "success", ...opts });
  },
  warning(
    message: string,
    opts?: {
      readonly id?: string;
      readonly title?: string;
      readonly durationMs?: number;
      readonly action?: { readonly label: string; readonly onClick: () => void };
    },
  ): string {
    return useToastStore.getState().push({ message, tone: "warning", ...opts });
  },
  error(
    message: string,
    opts?: { readonly id?: string; readonly title?: string; readonly durationMs?: number },
  ): string {
    return useToastStore
      .getState()
      .push({ message, tone: "error", durationMs: 4800, ...opts });
  },
  dismiss(id: string): void {
    useToastStore.getState().dismiss(id);
  },
};
