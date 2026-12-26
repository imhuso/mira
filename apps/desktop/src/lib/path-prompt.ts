import { create } from "zustand";

/**
 * In-app replacement for `window.prompt` when no native picker exists (iPhone /
 * browser over `/app/*`). WKWebView without a UI delegate drops `window.prompt`
 * silently, so every path fallback goes through this store + `PathPromptDialog`.
 */
export interface PathPromptRequest {
  /** i18n key of the dialog title. */
  readonly titleKey: string;
  readonly resolve: (value: string | null) => void;
}

interface PathPromptState {
  readonly request: PathPromptRequest | null;
}

export const usePathPromptStore = create<PathPromptState>(() => ({ request: null }));

export function requestPathInput(titleKey: string): Promise<string | null> {
  // Executor form: desktop lib target (and older iOS WebKit) predate `Promise.withResolvers`.
  return new Promise((resolve) => {
    usePathPromptStore.getState().request?.resolve(null);
    usePathPromptStore.setState({ request: { titleKey, resolve } });
  });
}

export function settlePathInput(value: string | null): void {
  const request = usePathPromptStore.getState().request;
  if (!request) return;
  usePathPromptStore.setState({ request: null });
  request.resolve(value?.trim() || null);
}
