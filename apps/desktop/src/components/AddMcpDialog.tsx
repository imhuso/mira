import { GitBranch, Globe, Terminal, X } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  addMcpServerRpc,
  type ConfigScope,
  type McpTransport,
} from "../lib/capabilities-client.ts";
import { Dialog, DialogFooter } from "./ui/dialog.tsx";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { PathPicker } from "./ui/path-picker.tsx";
import { SegmentedControl } from "./ui/segmented-control.tsx";
import { Select } from "./ui/select.tsx";
import { Switch } from "./ui/switch.tsx";
import { formatUserError } from "../lib/humanize-error.ts";

type StdioLauncher = "npx" | "bunx" | "uvx" | "binary";

export interface AddMcpDialogProps {
  readonly open: boolean;
  readonly mode: "global" | "project";
  readonly projectName?: string;
  readonly projectPath?: string;
  readonly onClose: () => void;
  readonly onAdded: () => void;
}

export function parseMcpArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping) {
    current += "\\";
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

export function AddMcpDialog({
  open,
  mode,
  projectName,
  projectPath,
  onClose,
  onAdded,
}: AddMcpDialogProps) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [shareWithTeam, setShareWithTeam] = useState(false);
  const [transport, setTransport] = useState<McpTransport>("stdio");
  const [launcher, setLauncher] = useState<StdioLauncher>("npx");
  const [binaryPath, setBinaryPath] = useState("");
  const [argsText, setArgsText] = useState("");
  const [serverCwd, setServerCwd] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setName("");
      setTransport("stdio");
      setBinaryPath("");
      setArgsText("");
      setServerCwd("");
      setUrl("");
      setToken("");
      setShareWithTeam(false);
      setError(null);
    }
  }, [open, mode, projectPath]);

  const effectiveCommand = launcher === "binary" ? binaryPath.trim() : launcher;
  const requiresArgs = launcher !== "binary";
  const canSubmit =
    !submitting &&
    name.trim().length > 0 &&
    (transport === "stdio"
      ? effectiveCommand.length > 0 &&
        (!requiresArgs || argsText.trim().length > 0)
      : url.trim().length > 0);

  const effectiveScope: ConfigScope =
    mode === "project" && projectPath
      ? shareWithTeam
        ? "project"
        : "local"
      : "global";

  const parsedArgsPreview = parseMcpArgs(argsText);
  const finalArgsPreview =
    launcher === "npx" &&
    parsedArgsPreview.length > 0 &&
    parsedArgsPreview[0] !== "-y"
      ? ["-y", ...parsedArgsPreview]
      : parsedArgsPreview;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const parsedArgs = parseMcpArgs(argsText);
      const finalArgs =
        launcher === "npx" && parsedArgs.length > 0 && parsedArgs[0] !== "-y"
          ? ["-y", ...parsedArgs]
          : parsedArgs;

      await addMcpServerRpc({
        name: name.trim(),
        transport,
        scope: effectiveScope,
        ...(effectiveScope !== "global" && projectPath
          ? { cwd: projectPath }
          : {}),
        ...(transport === "stdio"
          ? {
              command: effectiveCommand,
              ...(finalArgs.length > 0 ? { args: finalArgs } : {}),
              ...(serverCwd.trim() ? { serverCwd: serverCwd.trim() } : {}),
            }
          : {
              url: url.trim(),
              ...(token.trim() ? { bearerToken: token.trim() } : {}),
            }),
      });
      onAdded();
      onClose();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setSubmitting(false);
    }
  };

  const launcherOptions: readonly { value: StdioLauncher; label: string }[] = [
    { value: "npx", label: t("capabilities.addDialog.launcherNpx") },
    { value: "bunx", label: t("capabilities.addDialog.launcherBunx") },
    { value: "uvx", label: t("capabilities.addDialog.launcherUvx") },
    { value: "binary", label: t("capabilities.addDialog.launcherBinary") },
  ];

  const dialogTitle =
    mode === "project" && projectName
      ? t("capabilities.addDialog.titleProject", { project: projectName })
      : t("capabilities.addDialog.titleGlobal");

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={dialogTitle}
      layer="nested"
      align="top"
      size="sm"
      busy={submitting}
      className="max-h-[min(640px,calc(100vh-48px))]"
    >
        <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-4">
          <h3 className="truncate text-[14px] font-medium leading-5 tracking-[-0.01em] text-[var(--fg)]">
            {dialogTitle}
          </h3>
          <IconButton
            small
            label={t("capabilities.addDialog.close")}
            shortcut="Esc"
            onClick={onClose}
          >
            <X className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        </header>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
          <p className="text-[12px] leading-4.5 text-[var(--fg-muted)]">
            {mode === "project"
              ? t("capabilities.addDialog.subtitleProject")
              : t("capabilities.addDialog.subtitleGlobal")}
          </p>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--fg)]">
              {t("capabilities.addDialog.name")}
            </label>
            <input
              type="text"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("capabilities.addDialog.namePlaceholder")}
              className="ui-input w-full"
            />
          </div>

          <div>
            <div className="mb-1 text-[12px] font-medium text-[var(--fg)]">
              {t("capabilities.addDialog.transport")}
            </div>
            <SegmentedControl<McpTransport>
              fullWidth
              ariaLabel={t("capabilities.addDialog.transport")}
              value={transport}
              onValueChange={setTransport}
              options={[
                {
                  value: "stdio",
                  label: t("capabilities.addDialog.stdio"),
                  icon: <Terminal strokeWidth={1.5} />,
                },
                {
                  value: "http",
                  label: t("capabilities.addDialog.http"),
                  icon: <Globe strokeWidth={1.5} />,
                },
              ]}
            />
          </div>

          {transport === "stdio" ? (
            <>
              <div>
                <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--fg)]">
                  {t("capabilities.addDialog.launcherLabel")}
                </label>
                <Select
                  aria-label={t("capabilities.addDialog.launcherLabel")}
                  align="start"
                  value={launcher}
                  options={launcherOptions}
                  onValueChange={setLauncher}
                  className="w-full"
                />
              </div>

              {launcher === "binary" && (
                <div>
                  <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--fg)]">
                    {t("capabilities.addDialog.executableFile")}
                  </label>
                  <PathPicker
                    kind="file"
                    value={binaryPath}
                    defaultDir={projectPath}
                    placeholder={t("capabilities.addDialog.executablePlaceholder")}
                    onChange={setBinaryPath}
                    onReset={() => setBinaryPath("")}
                  />
                </div>
              )}

              <div>
                <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--fg)]">
                  {launcher === "binary"
                    ? t("capabilities.addDialog.argsOptional")
                    : t("capabilities.addDialog.packageAndArgs")}
                </label>
                <input
                  type="text"
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder={
                    launcher === "uvx"
                      ? "mcp-server-git"
                      : launcher === "binary"
                        ? "--port 3001"
                        : "@playwright/mcp@latest"
                  }
                  className="ui-input w-full font-mono text-[12.5px]"
                />
                {effectiveCommand && finalArgsPreview.length > 0 && (
                  <p className="mt-1 truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                    {t("capabilities.addDialog.commandPreview", {
                      cmd: [effectiveCommand, ...finalArgsPreview].join(" "),
                    })}
                  </p>
                )}
              </div>

              <div>
                <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--fg)]">
                  {t("capabilities.addDialog.workingDirOptional")}
                </label>
                <PathPicker
                  kind="folder"
                  value={serverCwd}
                  defaultDir={projectPath}
                  placeholder={t("capabilities.addDialog.workingDirInherit")}
                  onChange={setServerCwd}
                  onReset={() => setServerCwd("")}
                />
              </div>
            </>
          ) : (
            <>
              <div>
                <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--fg)]">
                  {t("capabilities.addDialog.url")}
                </label>
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder={t("capabilities.addDialog.urlPlaceholder")}
                  className="ui-input w-full font-mono text-[12.5px]"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--fg)]">
                  {t("capabilities.addDialog.token")}
                </label>
                <input
                  type="password"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={t("capabilities.addDialog.tokenPlaceholder")}
                  className="ui-input w-full font-mono text-[12.5px]"
                />
              </div>
            </>
          )}

          {mode === "project" && projectPath && (
            <div className="flex items-center justify-between gap-3 border-t border-[var(--border)] pt-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--fg)]">
                  <GitBranch
                    className="size-3.5 shrink-0 text-[var(--tone-bash)]"
                    strokeWidth={1.5}
                  />
                  <span>{t("capabilities.addDialog.shareWithTeam")}</span>
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                  {shareWithTeam
                    ? t("capabilities.addDialog.shareWithTeamHint")
                    : t("capabilities.addDialog.localOnlyHint")}
                </div>
              </div>
              <Switch
                checked={shareWithTeam}
                onCheckedChange={setShareWithTeam}
                aria-label={t("capabilities.addDialog.shareWithTeam")}
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px] text-[var(--danger)]">
              {error}
            </div>
          )}
          </div>

          <DialogFooter className="justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onClose}
            >
              {t("capabilities.addDialog.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={!canSubmit}
            >
              {submitting
                ? t("capabilities.addDialog.submitting")
                : t("capabilities.addDialog.submit")}
            </Button>
          </DialogFooter>
        </form>
    </Dialog>
  );
}
