import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type { JobReport } from "../../lib/job-report.ts";
import { JobOutput } from "../status-line/BackgroundJobsList.tsx";
import { CopyMiniButton } from "./CopyMiniButton.tsx";

/** Result of a background command: what happened, its output, and the command on demand. */
export function JobReportContent({ job }: { readonly job: JobReport }) {
  const { t } = useTranslation();
  const [showCommand, setShowCommand] = useState(false);

  return (
    <div className="space-y-1.5">
      <p>{job.headline}</p>
      {job.output ? (
        <JobOutput output={job.output} />
      ) : (
        <p className="text-[12px] text-[var(--fg-subtle)]">{t("stream.inboxReport.job.noOutput")}</p>
      )}
      {job.command && (
        <div>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setShowCommand((v) => !v)}
              aria-expanded={showCommand}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[5px] text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
            >
              <span>{t("stream.inboxReport.job.showCommand")}</span>
              <ChevronRight
                className={cn(
                  "size-3 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)]",
                  showCommand && "rotate-90",
                )}
                strokeWidth={1.5}
              />
            </button>
            {showCommand && <CopyMiniButton text={job.command} />}
          </div>
          {showCommand && (
            <pre className="max-h-[120px] overflow-y-auto whitespace-pre-wrap break-all rounded-[6px] bg-[var(--control-bg)] px-2 py-1.5 font-mono text-[11px] leading-4 text-[var(--fg-muted)]">
              {job.command}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
