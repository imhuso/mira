import { X } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import type { OpenFileRequest } from "../lib/diff-parser.ts";
import { Dialog } from "./ui/dialog.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { WorkspaceFileViewer } from "./WorkspaceFileViewer.tsx";

export interface FilePreviewModalProps {
  readonly file: OpenFileRequest | null;
  readonly cwd?: string;
  readonly projectCwd?: string;
  readonly projectName?: string;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly onClose: () => void;
}

export function FilePreviewModal({
  file,
  cwd,
  projectCwd,
  projectName,
  onOpenFile,
  onClose,
}: FilePreviewModalProps) {
  const { t } = useTranslation();
  const lastFileRef = useRef<OpenFileRequest | null>(file);
  if (file) {
    lastFileRef.current = file;
  }
  const displayFile = file ?? lastFileRef.current;

  return (
    <Dialog
      open={Boolean(file)}
      onClose={onClose}
      ariaLabel={displayFile?.path ?? ""}
      size="xl"
      testId="file-preview-modal"
    >
      {displayFile && (
        <WorkspaceFileViewer
          key={displayFile.path}
          target={displayFile}
          isActive
          cwd={cwd}
          projectCwd={projectCwd}
          projectName={projectName}
          onOpenFile={onOpenFile}
          headerTrailing={
            <>
              <span
                aria-hidden="true"
                className="mx-1 h-3.5 w-px bg-[var(--border)]"
              />
              <IconButton
                small
                label={t("common.close")}
                shortcut="Esc"
                onClick={onClose}
              >
                <X className="size-3.5" strokeWidth={1.5} />
              </IconButton>
            </>
          }
        />
      )}
    </Dialog>
  );
}
