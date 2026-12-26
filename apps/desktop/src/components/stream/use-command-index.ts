import { useMemo } from "react";
import { buildCommandIndex, type CommandIndex } from "../../lib/bash-command-display.ts";
import { getCoreClient } from "../../store/session-store.ts";

/** Core command registry snapshot used to title `mira ...` shell commands. */
export function useCommandIndex(): CommandIndex {
  return useMemo(() => buildCommandIndex(getCoreClient().listCommands()), []);
}
