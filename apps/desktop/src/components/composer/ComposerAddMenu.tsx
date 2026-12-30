import {
  AtSign,
  Blocks,
  ChevronRight,
  Database,
  Folder,
  GitBranch,
  Globe,
  ImagePlus,
  Paperclip,
  Plus,
  Puzzle,
  SquareSlash,
  Terminal,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  setMcpServerEnabledRpc,
  trustWorkspaceMcpRpc,
  type CapabilitySummaryView,
  type McpServerItem,
} from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import { requestComposerFocus } from "../../lib/composer-focus.ts";
import { pickDirectoryPath, pickFilePaths } from "../../lib/worktree-client.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import {
  ComposerToolsView,
  type ComposerPluginItem,
} from "./ComposerToolsView.tsx";
import {
  resolveToolIconCategory,
  type ToolIconCategory,
} from "./composer-tokens.ts";

export interface ComposerAddMenuProps {
  readonly cwdPath: string;
  readonly summary: CapabilitySummaryView | null;
  readonly onAttachFiles: (paths: readonly string[]) => void;
  readonly onAttachFolder: (path: string) => void;
  readonly onStartMention: () => void;
  readonly onStartAction: () => void;
  readonly onInsertToolMention: (name: string) => void;
  readonly onOpenAddMcp: () => void;
  /** Remote shell only: images chosen on the device, uploaded via `attachment.save`. */
  readonly onAttachImages: (files: readonly File[]) => void;
}

const MAX_ROOT_MCP_ENTRIES = 2;

/**
 * Selects a compact subset of MCP servers for the root `+` menu so the popover
 * stays short and scannable (untrusted -> active -> disabled), while the full
 * list remains accessible inside the "Tools & Plugins" drill-down view.
 */
export function selectRootMcpEntries(
  servers: readonly McpServerItem[],
  max = MAX_ROOT_MCP_ENTRIES,
): readonly McpServerItem[] {
  if (servers.length <= max) return servers;
  const rank = (srv: McpServerItem): number => {
    if (srv.trustState === "untrusted") return 0;
    if (srv.enabled) return 1;
    return 2;
  };
  return [...servers]
    .map((srv, idx) => ({ srv, idx, r: rank(srv) }))
    .sort((a, b) => a.r - b.r || a.idx - b.idx)
    .slice(0, max)
    .map((x) => x.srv);
}

function ToolRowIcon({ category }: { readonly category: ToolIconCategory }) {
  const cls = "size-3.5 shrink-0 text-[var(--fg-muted)]";
  if (category === "browser") return <Globe className={cls} strokeWidth={1.5} />;
  if (category === "database") return <Database className={cls} strokeWidth={1.5} />;
  if (category === "git") return <GitBranch className={cls} strokeWidth={1.5} />;
  if (category === "terminal") return <Terminal className={cls} strokeWidth={1.5} />;
  return <Blocks className={cls} strokeWidth={1.5} />;
}

const MENU_ROW =
  "ui-row flex h-7.5 w-full cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 text-left text-[12.5px] tracking-[-0.005em] text-[var(--fg)] focus-visible:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] [&_svg]:size-3.5 [&_svg]:shrink-0";

/**
 * Compact `+` ("Add Context") menu:
 * - Files (handles both images and regular files), Folder, @ Mentions, / Actions
 * - At most 2 direct MCP entries (active -> insert `@tool`; inactive/untrusted -> blue action),
 *   or a single `MCP Tools · Set up` row when none are configured
 * - Drill-down into Tools & Plugins toggle manager (all MCP servers & plugins)
 */
export const ComposerAddMenu = memo(function ComposerAddMenu({
  cwdPath,
  summary,
  onAttachFiles,
  onAttachFolder,
  onAttachImages,
  onStartMention,
  onStartAction,
  onInsertToolMention,
  onOpenAddMcp,
}: ComposerAddMenuProps) {
  const { t } = useTranslation();
  // Mac-disk pickers mean nothing on the phone; offer device photo upload instead.
  const remoteShell = isRemoteShell();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const storePlugins = useSessionStore((s) => s.plugins);

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"root" | "tools">("root");
  const [plugins, setPlugins] = useState<readonly ComposerPluginItem[]>([]);
  const suppressComposerFocusRef = useRef(false);

  const loadPlugins = useCallback(async () => {
    if (!connected) {
      setPlugins(
        storePlugins.map((p) => ({
          id: p.id,
          name: p.name ?? p.id,
          ...(p.locales ? { locales: p.locales } : {}),
          enabled: p.state === "active",
          essential: false,
          state: p.state,
        })),
      );
      return;
    }
    try {
      const list = await getCoreClient().query<undefined, ComposerPluginItem[]>({
        name: "plugin.list",
      });
      if (Array.isArray(list)) setPlugins(list);
    } catch {
      // Ignore transient query failure.
    }
  }, [connected, storePlugins]);

  useEffect(() => {
    if (open) {
      setView("root");
      void loadPlugins();
    }
  }, [open, loadPlugins]);

  const hasUntrusted = Boolean(
    summary?.trust?.required && !summary.trust.trusted,
  );
  const scopedCwd = cwdPath && cwdPath !== "." ? cwdPath : undefined;
  const toggleScope = scopedCwd ? "local" : "global";

  const mcpServers = summary?.mcpServers ?? [];
  const rootMcpServers = selectRootMcpEntries(mcpServers);
  const activeMcpCount = mcpServers.filter(
    (m) => m.enabled && m.trustState !== "untrusted",
  ).length;
  const activeManageablePluginCount = plugins.filter(
    (p) => p.enabled && !p.essential && !p.id.startsWith("models-"),
  ).length;
  const totalActiveCount = activeMcpCount + activeManageablePluginCount;

  const handleMcpRowClick = async (srv: McpServerItem) => {
    if (srv.trustState === "untrusted" && scopedCwd) {
      await trustWorkspaceMcpRpc(scopedCwd);
      return;
    }
    if (!srv.enabled) {
      await setMcpServerEnabledRpc({
        name: srv.name,
        enabled: true,
        scope: toggleScope,
        ...(scopedCwd ? { cwd: scopedCwd } : {}),
      });
      return;
    }
    setOpen(false);
    onInsertToolMention(srv.name);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton
          label={t("composer.addMenu.title")}
          className={cn(
            "relative !size-7 shrink-0 rounded-full",
            open && "bg-[var(--selected)] text-[var(--fg)]",
          )}
        >
          <Plus strokeWidth={1.5} className="!size-4" />
          {hasUntrusted && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-[var(--warning)]"
            />
          )}
        </IconButton>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="start"
        className={cn(
          "p-1 transition-[width] duration-[160ms] ease-[var(--ease)]",
          view === "root" ? "w-[224px]" : "w-[320px]",
        )}
        onEscapeKeyDown={(e) => {
          if (view === "tools") {
            e.preventDefault();
            setView("root");
          }
        }}
        onKeyDown={(e) => {
          if (
            e.key !== "ArrowDown" &&
            e.key !== "ArrowUp" &&
            e.key !== "Home" &&
            e.key !== "End"
          ) {
            return;
          }
          e.preventDefault();
          const buttons = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>(
              "button:not(:disabled)",
            ),
          );
          if (buttons.length === 0) return;
          const currentIdx = buttons.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          let nextIdx = 0;
          if (e.key === "Home") {
            nextIdx = 0;
          } else if (e.key === "End") {
            nextIdx = buttons.length - 1;
          } else {
            const delta = e.key === "ArrowDown" ? 1 : -1;
            nextIdx =
              currentIdx === -1
                ? delta > 0
                  ? 0
                  : buttons.length - 1
                : (currentIdx + delta + buttons.length) % buttons.length;
          }
          buttons[nextIdx]?.focus();
        }}
        onCloseAutoFocus={(e) => {
          if (suppressComposerFocusRef.current) {
            suppressComposerFocusRef.current = false;
            return;
          }
          e.preventDefault();
          requestComposerFocus();
        }}
      >
        {view === "tools" ? (
          <div className="ui-fade-in">
            <ComposerToolsView
              cwdPath={cwdPath}
              summary={summary}
              plugins={plugins}
              onBack={() => setView("root")}
              onCloseMenu={(suppressFocus = false) => {
                if (suppressFocus) {
                  suppressComposerFocusRef.current = true;
                }
                setOpen(false);
              }}
              onOpenAddMcp={onOpenAddMcp}
              onReloadPlugins={() => void loadPlugins()}
            />
          </div>
        ) : (
          <div className="space-y-0.5">
            <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-[var(--fg-subtle)] select-none">
              {t("composer.addMenu.title")}
            </div>

            {remoteShell ? (
              <label className={cn(MENU_ROW, "cursor-pointer")}>
                <ImagePlus
                  className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                  strokeWidth={1.5}
                />
                <span className="truncate">{t("composer.addMenu.photos")}</span>
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  className="sr-only"
                  onChange={(e) => {
                    const files = Array.from(e.currentTarget.files ?? []);
                    e.currentTarget.value = "";
                    setOpen(false);
                    if (files.length > 0) onAttachImages(files);
                  }}
                />
              </label>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    suppressComposerFocusRef.current = true;
                    setOpen(false);
                    void pickFilePaths(cwdPath).then((picked) => {
                      if (picked.length > 0) onAttachFiles(picked);
                      requestComposerFocus();
                    });
                  }}
                  className={MENU_ROW}
                >
                  <Paperclip
                    className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span className="truncate">{t("composer.addMenu.files")}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    suppressComposerFocusRef.current = true;
                    setOpen(false);
                    void pickDirectoryPath("composer.folderPathPrompt").then(
                      (picked) => {
                        if (picked) onAttachFolder(picked);
                        requestComposerFocus();
                      },
                    );
                  }}
                  className={MENU_ROW}
                >
                  <Folder
                    className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                  <span className="truncate">{t("composer.addMenu.folder")}</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onStartMention();
              }}
              className={MENU_ROW}
            >
              <AtSign
                className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
              <span className="truncate">{t("composer.addMenu.mentions")}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onStartAction();
              }}
              className={MENU_ROW}
            >
              <SquareSlash
                className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
              <span className="truncate">{t("composer.addMenu.actions")}</span>
            </button>

            <div className="my-1 mx-1.5 h-px bg-[var(--border)]" />

            {rootMcpServers.length > 0 ? (
              rootMcpServers.map((srv) => {
                const untrusted = srv.trustState === "untrusted";
                const actionLabel = untrusted
                  ? t("composer.addMenu.trustAction")
                  : !srv.enabled
                    ? t("composer.addMenu.enableAction")
                    : null;
                return (
                  <button
                    key={`mcp:${srv.name}`}
                    type="button"
                    onClick={() => void handleMcpRowClick(srv)}
                    className={MENU_ROW}
                  >
                    <ToolRowIcon category={resolveToolIconCategory(srv.name)} />
                    <span className="min-w-0 flex-1 truncate">{srv.name}</span>
                    {actionLabel && (
                      <span className="shrink-0 text-[12px] font-medium text-[var(--brand)]">
                        {actionLabel}
                      </span>
                    )}
                  </button>
                );
              })
            ) : (
              <button
                type="button"
                onClick={() => {
                  suppressComposerFocusRef.current = true;
                  setOpen(false);
                  onOpenAddMcp();
                }}
                className={MENU_ROW}
              >
                <Blocks
                  className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                  strokeWidth={1.5}
                />
                <span className="min-w-0 flex-1 truncate">
                  {t("composer.addMenu.mcpTools")}
                </span>
                <span className="shrink-0 text-[12px] font-medium text-[var(--brand)]">
                  {t("composer.addMenu.setUp")}
                </span>
              </button>
            )}

            <div className="my-1 mx-1.5 h-px bg-[var(--border)]" />

            <button
              type="button"
              onClick={() => setView("tools")}
              className={MENU_ROW}
            >
              <Puzzle
                className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
              <span className="min-w-0 flex-1 truncate">
                {t("composer.addMenu.toolsAndPlugins")}
              </span>
              {totalActiveCount > 0 && (
                <span className="shrink-0 font-mono text-[11.5px] text-[var(--fg-subtle)] tabular-nums">
                  {totalActiveCount}
                </span>
              )}
              <ChevronRight
                className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
            </button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
});
