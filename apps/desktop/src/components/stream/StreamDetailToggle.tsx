import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { useKeybindingsStore } from "../../store/keybindings-store.ts";
import {
  toggleSessionDetailed,
  useSessionDetailed,
} from "../../store/stream-detail-store.ts";
import { IconButton } from "../ui/icon-button.tsx";

/** Top-bar switch between the concise and the fully expanded message stream. */
export function StreamDetailToggle({ sessionId }: { readonly sessionId: string }) {
  const { t } = useTranslation();
  const detailed = useSessionDetailed(sessionId);
  const binding = useKeybindingsStore((s) => s.bindings.toggleStreamDetail);
  const Icon = detailed ? ChevronsDownUp : ChevronsUpDown;
  return (
    <IconButton
      label={t(detailed ? "stream.collapseAllSteps" : "stream.expandAllSteps")}
      shortcut={formatKeybindingDisplay(binding)}
      aria-pressed={detailed}
      active={detailed}
      data-testid="stream-detail-toggle"
      onClick={() => toggleSessionDetailed(sessionId)}
    >
      <Icon strokeWidth={1.5} />
    </IconButton>
  );
}
