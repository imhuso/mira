import { Copy, ExternalLink, Folder, GitBranch } from "lucide-react";
import { useTranslation } from "react-i18next";
import { copyText } from "../../lib/clipboard.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { toast } from "../../store/toast-store.ts";
import { formatHomePath } from "../capabilities/McpCard.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import type { PluginOrigin } from "./plugin-types.ts";

/** Short form of an origin: `~/code/plugin` for a folder, `github.com/owner/repo` for a repository. */
export function formatPluginOrigin(origin: PluginOrigin): string {
  if (origin.source === "local" || !origin.repository) return formatHomePath(origin.dir);
  return origin.repository.replace(/^[a-z]+:\/\//, "");
}

/** Where the plugin comes from, with actions to open the folder or the repository page. */
export function PluginOriginRow({ origin }: { readonly origin: PluginOrigin }) {
  const { t } = useTranslation();
  const isRepository = origin.source === "git" && origin.repository !== undefined;
  const full = isRepository ? origin.repository! : origin.dir;
  const Icon = isRepository ? GitBranch : Folder;

  const copy = () => {
    void copyText(full)
      .then(() => toast.success(t("common.copied"), { id: "clipboard-copy", durationMs: 2000 }))
      .catch(() => toast.error(t("common.operationFailed")));
  };

  return (
    <div className="flex min-w-0 items-center gap-1 text-[11.5px] text-[var(--fg-muted)]">
      <Icon className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
      <Tooltip content={full} side="top">
        <span className="min-w-0 truncate font-mono select-text">{formatPluginOrigin(origin)}</span>
      </Tooltip>
      <IconButton
        small
        label={t(isRepository ? "settings.plugins.origin.copyAddress" : "sidebar.copyPath")}
        onClick={copy}
      >
        <Copy className="size-3.5" strokeWidth={1.5} />
      </IconButton>
      {isRepository ? (
        /^https?:/.test(full) && (
          <IconButton
            small
            label={t("settings.plugins.origin.openRepository")}
            onClick={() => void openExternalUrl(full)}
          >
            <ExternalLink className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        )
      ) : (
        <OpenInControl targetPath={full} targetKind="project" variant="icon" showCopyPath={false} />
      )}
    </div>
  );
}
