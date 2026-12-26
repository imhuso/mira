import { Blocks, Plus, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  CAPABILITIES_CHANGED_EVENT,
  fetchCapabilitySummary,
  removeMcpServerRpc,
  setMcpServerEnabledRpc,
  type McpServerItem,
} from "../../lib/capabilities-client.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { AddMcpDialog } from "../AddMcpDialog.tsx";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { McpCard, sortMcpServers } from "./McpCard.tsx";
import { McpDetailView } from "./McpDetailView.tsx";
import { useMcpProbeStates } from "./mcp-probe-cache.ts";

type McpFilter = "all" | "enabled" | "mira" | "compat";

/**
 * Global Settings -> MCP Services (`~/.mira/config.yml` + global compat & runtime MCPs):
 * Purely manages cross-project user-global MCP servers with zero per-project state confusion.
 */
export function GlobalMcpSettingsTab() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");

  const [servers, setServers] = useState<readonly McpServerItem[]>([]);
  const [filter, setFilter] = useState<McpFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<McpServerItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const reload = useCallback(async () => {
    if (!connected) return;
    try {
      const summary = await fetchCapabilitySummary(undefined);
      setServers(summary.mcpServers);
    } catch {
      // Ignore transient query failure while reconnecting.
    }
  }, [connected]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const handler = () => void reload();
    window.addEventListener(CAPABILITIES_CHANGED_EVENT, handler);
    return () => window.removeEventListener(CAPABILITIES_CHANGED_EVENT, handler);
  }, [reload]);

  const { getEntry } = useMcpProbeStates(servers, undefined, connected);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = servers.filter((s) => {
      if (filter === "enabled" && !s.enabled) return false;
      if (filter === "mira" && s.source !== "global") return false;
      if (filter === "compat" && s.source === "global") return false;
      if (!q) return true;
      const probeTools = getEntry(s.name)?.result?.toolNames ?? [];
      return [
        s.name,
        s.sourceLabel ?? "",
        s.sourcePath ?? "",
        s.description ?? "",
        s.command ?? "",
        s.url ?? "",
        ...(s.args ?? []),
        ...probeTools,
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    return sortMcpServers(matched);
  }, [servers, filter, query, getEntry]);

  const selectedServer = useMemo(
    () =>
      selectedName
        ? (servers.find((s) => s.name === selectedName) ?? null)
        : null,
    [servers, selectedName],
  );

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      const deletedName = pendingDelete.name;
      await removeMcpServerRpc({
        name: deletedName,
        scope: "global",
      });
      setPendingDelete(null);
      if (selectedName === deletedName) {
        setSelectedName(null);
      }
    } finally {
      setDeleting(false);
    }
  };

  if (selectedServer) {
    return (
      <>
        <McpDetailView
          item={selectedServer}
          contextMode="global"
          canDelete={selectedServer.source === "global"}
          onBack={() => setSelectedName(null)}
          onToggle={(checked) =>
            void setMcpServerEnabledRpc({
              name: selectedServer.name,
              enabled: checked,
              scope: "global",
            })
          }
          onRequestDelete={
            selectedServer.source === "global"
              ? () => setPendingDelete(selectedServer)
              : undefined
          }
        />

        <ConfirmDialog
          open={pendingDelete !== null}
          title={t("capabilities.mcp.confirmRemoveTitle")}
          description={t("capabilities.mcp.confirmRemoveDesc", {
            name: pendingDelete?.name ?? "",
          })}
          confirmLabel={t("capabilities.mcp.confirmRemoveButton")}
          cancelLabel={t("capabilities.addDialog.cancel")}
          busy={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      </>
    );
  }

  const filterTabs: readonly {
    readonly id: McpFilter;
    readonly label: string;
    readonly count: number;
  }[] = [
    {
      id: "all",
      label: t("settings.plugins.filters.all"),
      count: servers.length,
    },
    {
      id: "enabled",
      label: t("settings.plugins.filters.enabled"),
      count: servers.filter((s) => s.enabled).length,
    },
    {
      id: "mira",
      label: t("capabilities.mcp.filterGlobalCustom"),
      count: servers.filter((s) => s.source === "global").length,
    },
    {
      id: "compat",
      label: t("capabilities.mcp.filterCompat"),
      count: servers.filter((s) => s.source !== "global").length,
    },
  ];

  return (
    <div className="space-y-4">
      <p className="text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
        {t("capabilities.mcp.globalSubtitle")}
      </p>

      {servers.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="ui-search-box flex h-[30px] min-w-[200px] max-w-[300px] flex-1 items-center gap-2 rounded-[7.5px] pr-1 pl-2.5">
            <Search
              className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
              strokeWidth={1.5}
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("capabilities.mcp.searchPlaceholder")}
              aria-label={t("capabilities.mcp.searchPlaceholder")}
              className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
            />
            {query && (
              <IconButton
                small
                label={t("models.clearSearch")}
                onClick={() => setQuery("")}
              >
                <X className="size-3" strokeWidth={1.5} />
              </IconButton>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<McpFilter>
              value={filter}
              onValueChange={setFilter}
              options={filterTabs.map((tab) => ({
                value: tab.id,
                label: tab.label,
                count: tab.count,
              }))}
            />

            <Button variant="primary" size="sm" onClick={() => setAddOpen(true)}>
              <Plus className="size-3.5" strokeWidth={1.75} />
              <span>{t("capabilities.mcp.addGlobal")}</span>
            </Button>
          </div>
        </div>
      )}

      {servers.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] py-12 text-center shadow-[var(--shadow-card)]">
          <Blocks
            className="size-5 text-[var(--fg-subtle)]"
            strokeWidth={1.5}
          />
          <div className="space-y-1">
            <div className="text-[13.5px] font-medium text-[var(--fg)]">
              {t("capabilities.mcp.emptyGlobalTitle")}
            </div>
            <div className="text-[12.5px] text-[var(--fg-muted)]">
              {t("capabilities.mcp.emptyGlobalDesc")}
            </div>
          </div>
          <Button
            variant="primary"
            size="sm"
            onClick={() => setAddOpen(true)}
          >
            <Plus className="size-3.5" strokeWidth={1.5} />
            <span>{t("capabilities.mcp.addGlobal")}</span>
          </Button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="py-12 text-center text-[13px] text-[var(--fg-subtle)]">
          {t("capabilities.mcp.noMatch")}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
          {filtered.map((srv) => {
            const probeEntry = getEntry(srv.name);
            return (
              <McpCard
                key={srv.name}
                item={srv}
                contextMode="global"
                probeResult={probeEntry?.result}
                probing={probeEntry?.probing}
                onSelect={() => setSelectedName(srv.name)}
                onToggle={(checked) =>
                  void setMcpServerEnabledRpc({
                    name: srv.name,
                    enabled: checked,
                    scope: "global",
                  })
                }
              />
            );
          })}
        </div>
      )}

      <AddMcpDialog
        open={addOpen}
        mode="global"
        onClose={() => setAddOpen(false)}
        onAdded={() => void reload()}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("capabilities.mcp.confirmRemoveTitle")}
        description={t("capabilities.mcp.confirmRemoveDesc", {
          name: pendingDelete?.name ?? "",
        })}
        confirmLabel={t("capabilities.mcp.confirmRemoveButton")}
        cancelLabel={t("capabilities.addDialog.cancel")}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
