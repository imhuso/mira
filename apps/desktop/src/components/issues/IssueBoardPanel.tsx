import { ListTodo, Minimize2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  issueClient,
  type IssueDetail,
  type IssueSummary,
  useIssueBoardStore,
} from "../../store/issue-board-store.ts";
import { useProjectsStore } from "../../store/projects-store.ts";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { IssueBoardView } from "./IssueBoardView.tsx";
import { IssueCreateDialog } from "./IssueCreateDialog.tsx";

export interface IssueBoardPanelProps {
  readonly cwd?: string;
  readonly onCollapseToInspector?: () => void;
  readonly onOpenSession?: (sessionId: string) => void;
}

/**
 * Expanded dual-pane issue board modal + single shared create-issue modal.
 * Closing or collapsing preserves `selectedId` and returns to the right inspector.
 */
export function IssueBoardPanel({
  cwd: cwdProp,
  onCollapseToInspector,
  onOpenSession,
}: IssueBoardPanelProps) {
  const { t } = useTranslation();
  const expanded = useIssueBoardStore((s) => s.expanded);
  const setExpanded = useIssueBoardStore((s) => s.setExpanded);
  const createOpen = useIssueBoardStore((s) => s.createOpen);
  const providers = useIssueBoardStore((s) => s.providers);
  const setProviders = useIssueBoardStore((s) => s.setProviders);
  const selectIssue = useIssueBoardStore((s) => s.selectIssue);

  const activeProjectPath = useProjectsStore(
    (s) => s.projects.find((p) => p.id === s.activeProjectId)?.path ?? s.projects[0]?.path,
  );
  const cwd = cwdProp ?? activeProjectPath;

  const [createDialogIssues, setCreateDialogIssues] = useState<readonly IssueSummary[]>([]);

  // Ensure create dialog has fresh providers & issues even when opened directly
  useEffect(() => {
    if (!createOpen || !cwd) return;
    let cancelled = false;
    void Promise.all([
      providers.length === 0 ? issueClient.providers(cwd).catch(() => []) : Promise.resolve(providers),
      issueClient.list({ cwd }).catch(() => []),
    ]).then(([provList, issueList]) => {
      if (cancelled) return;
      if (providers.length === 0 && provList.length > 0) {
        setProviders(provList);
      }
      setCreateDialogIssues(issueList);
    });
    return () => {
      cancelled = true;
    };
  }, [createOpen, cwd, providers, setProviders]);

  const handleCloseExpanded = () => {
    setExpanded(false);
    onCollapseToInspector?.();
  };

  return (
    <>
      <Dialog
        open={expanded}
        onClose={handleCloseExpanded}
        ariaLabel={t("issues.title")}
        size="xl"
      >
        <DialogHeader
          leading={
            <div className="flex items-center gap-2">
              <ListTodo className="size-4 text-[var(--fg-subtle)]" strokeWidth={1.5} />
              <span className="truncate text-[13px] font-medium text-[var(--fg)]">
                {t("issues.title")}
              </span>
            </div>
          }
          actions={
            <IconButton label={t("issues.collapse")} onClick={handleCloseExpanded}>
              <Minimize2 className="size-4" strokeWidth={1.5} />
            </IconButton>
          }
          onClose={handleCloseExpanded}
        />
        <IssueBoardView
          variant="expanded"
          cwd={cwd}
          onOpenSession={(sid) => {
            setExpanded(false);
            onOpenSession?.(sid);
          }}
        />
      </Dialog>

      <IssueCreateDialog
        cwd={cwd}
        providers={providers}
        existingIssues={createDialogIssues}
        onCreated={(detail: IssueDetail) => {
          selectIssue(detail.id);
        }}
      />
    </>
  );
}
