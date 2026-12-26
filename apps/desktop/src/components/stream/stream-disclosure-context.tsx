import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import {
  useSessionDetailed,
  useSessionItemsByPrefix,
  useStreamDetailStore,
} from "../../store/stream-detail-store.ts";

/** Tells the message list that a row changed height, before the next paint. */
export const StreamRowResizeContext = createContext<((row: HTMLElement) => void) | null>(null);

const StreamSessionContext = createContext<string | null>(null);

export function StreamDisclosureProvider({
  sessionKey,
  children,
}: {
  readonly sessionKey: string;
  readonly children: ReactNode;
}) {
  return (
    <StreamSessionContext.Provider value={sessionKey}>
      {children}
    </StreamSessionContext.Provider>
  );
}

/** Whether the surrounding message stream currently shows every step expanded. */
export function useStreamDetailed(): boolean {
  return useSessionDetailed(useContext(StreamSessionContext) ?? "");
}

/**
 * Disclosure state of one stream block. The user's own click wins; otherwise the
 * block follows `defaultOpen`, which falls back to the session's display mode.
 */
export function useStreamDisclosureItem(
  id: string,
  defaultOpen?: boolean,
): {
  readonly open: boolean;
  readonly setOpen: (next: boolean) => void;
  readonly toggle: () => void;
} {
  const sessionKey = useContext(StreamSessionContext);
  const detailed = useStreamDetailed();
  const stored = useStreamDetailStore((s) =>
    sessionKey === null ? undefined : s.sessions[sessionKey]?.items[id],
  );
  const setItemOpen = useStreamDetailStore((s) => s.setItemOpen);
  // Blocks rendered outside a session stream keep their own state.
  const [local, setLocal] = useState<boolean | undefined>(undefined);

  const open = (sessionKey === null ? local : stored) ?? defaultOpen ?? detailed;
  const setOpen = useCallback(
    (next: boolean) => {
      if (sessionKey === null) setLocal(next);
      else setItemOpen(sessionKey, id, next);
    },
    [sessionKey, id, setItemOpen],
  );
  const toggle = useCallback(() => setOpen(!open), [setOpen, open]);
  return { open, setOpen, toggle };
}

/** Disclosure state of a list of rows inside one block, following the display mode. */
export function useStreamDisclosureRows(prefix: string): {
  readonly isOpen: (row: string) => boolean;
  readonly toggle: (row: string) => void;
} {
  const sessionKey = useContext(StreamSessionContext) ?? "";
  const detailed = useStreamDetailed();
  const rows = useSessionItemsByPrefix(sessionKey, prefix);
  const setItemOpen = useStreamDetailStore((s) => s.setItemOpen);
  const isOpen = (row: string) => rows[row] ?? detailed;
  return {
    isOpen,
    toggle: (row) => setItemOpen(sessionKey, `${prefix}${row}`, !isOpen(row)),
  };
}
