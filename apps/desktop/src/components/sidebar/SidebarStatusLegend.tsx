import { CircleHelp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "../ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";

/** Lanes in the order a user scans them; mirrors `sessionLane` in lib/project-status. */
const LEGEND: readonly { readonly lane: string; readonly tone: StatusTone }[] = [
  { lane: "running", tone: "running" },
  { lane: "stuck", tone: "waiting" },
  { lane: "problem", tone: "error" },
  { lane: "wrapping", tone: "idle" },
  { lane: "done", tone: "done" },
];

/** "What do these marks mean?" — the sidebar status key, one click away. */
export function SidebarStatusLegend() {
  const { t } = useTranslation();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton small label={t("sidebar.legend.title")}>
          <CircleHelp strokeWidth={1.5} />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent side="right" align="start" className="w-[300px] p-3">
        <div className="mb-2 text-[12.5px] font-medium">{t("sidebar.legend.title")}</div>
        <table className="w-full border-collapse text-[12px]">
          <tbody>
            {LEGEND.map(({ lane, tone }) => (
              <tr key={lane} className="align-top">
                <td className="w-5 py-1.5 pr-2">
                  <StatusDot tone={tone} size="sm" className="mt-[2px]" />
                </td>
                <td className="py-1.5 pr-2 whitespace-nowrap font-medium">
                  {t(`sidebar.lane.${lane}`)}
                </td>
                <td className="py-1.5 text-[var(--fg-muted)]">
                  {t(`sidebar.legend.${lane}`)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 border-t border-[var(--border)] pt-2 text-[11.5px] leading-4 text-[var(--fg-subtle)]">
          {t("sidebar.legend.footnote")}
        </p>
      </PopoverContent>
    </Popover>
  );
}
