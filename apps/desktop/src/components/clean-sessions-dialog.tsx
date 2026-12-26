import { Archive, Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { cleanDryRun, continueSessionDelivery } from "../lib/delivery-actions.ts";
import type { CleanDryRunResult } from "../lib/delivery.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { usePresence } from "../lib/use-ui-motion.ts";
import {
  useCleanSessionsStore,
  type CleanSessionsScope,
} from "../store/clean-sessions-store.ts";
import { pathKey, useProjectsStore } from "../store/projects-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { toast } from "../store/toast-store.ts";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "./ui/dialog.tsx";

/** Display groups in render order; the first three are pre-selected for one-click archive. */
type CleanGroupKey =
  | "superseded"
  | "orphanedPrs"
  | "archivable"
  | "needsWrapUp"
  | "pendingWork"
  | "undetermined";

const GROUP_ORDER: readonly CleanGroupKey[] = [
  "archivable",
  "superseded",
  "orphanedPrs",
  "needsWrapUp",
  "pendingWork",
  "undetermined",
];

/** Exclusive-claim priority: a root listed in several Core groups shows once, in the most specific. */
const GROUP_PRIORITY: readonly CleanGroupKey[] = [
  "superseded",
  "orphanedPrs",
  "needsWrapUp",
  "undetermined",
  "pendingWork",
  "archivable",
];

const DEFAULT_SELECTED: ReadonlySet<CleanGroupKey> = new Set([
  "superseded",
  "orphanedPrs",
  "archivable",
]);

type GroupedIds = Readonly<Record<CleanGroupKey, readonly string[]>>;

/** Dedupe Core groups so every root session appears in exactly one display group. */
export function dedupeCleanGroups(groups: CleanDryRunResult["groups"]): GroupedIds {
  const claimed = new Set<string>();
  const out: Record<CleanGroupKey, string[]> = {
    superseded: [],
    orphanedPrs: [],
    archivable: [],
    needsWrapUp: [],
    pendingWork: [],
    undetermined: [],
  };
  for (const key of GROUP_PRIORITY) {
    for (const id of groups[key] ?? []) {
      if (claimed.has(id)) continue;
      claimed.add(id);
      out[key].push(id);
    }
  }
  return out;
}

interface Segment {
  readonly key: string;
  readonly name: string | null;
  readonly groups: GroupedIds;
}

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly groups: GroupedIds };

/**
 * Unified "tidy up threads" dialog for the sidebar project menu, the inbox and the command
 * palette. Project scope previews one project; global scope previews every project and
 * segments the list by project. Archives only the explicitly selected roots and offers undo.
 */
export function CleanSessionsDialog() {
  const scope = useCleanSessionsStore((s) => s.scope);
  const close = useCleanSessionsStore((s) => s.closeCleanSessions);
  const { mounted } = usePresence(scope !== null, 180);
  // Keep the last scope while the exit motion plays so the copy doesn't blank out.
  const [lastScope, setLastScope] = useState<CleanSessionsScope | null>(scope);
  useEffect(() => {
    if (scope) setLastScope(scope);
  }, [scope]);
  if (!mounted) return null;
  const activeScope = scope ?? lastScope;
  return (
    <CleanSessionsDialogBody
      open={scope !== null}
      scope={activeScope}
      onClose={close}
    />
  );
}

function scopeKey(scope: CleanSessionsScope | null): string | null {
  if (!scope) return null;
  return scope.kind === "global" ? "global" : `project:${scope.projectCwd}`;
}

function CleanSessionsDialogBody({
  open,
  scope,
  onClose,
}: {
  readonly open: boolean;
  readonly scope: CleanSessionsScope | null;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation();
  const sessions = useSessionStore((s) => s.sessions);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const selectSession = useSessionStore((s) => s.selectSession);
  const archiving = useCleanSessionsStore((s) => s.archiving);
  const startBatchArchive = useCleanSessionsStore((s) => s.startBatchArchive);
  const projects = useProjectsStore((s) => s.projects);

  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [wrapUpSent, setWrapUpSent] = useState<ReadonlySet<string>>(new Set());
  const [reloadTick, setReloadTick] = useState(0);
  const busy = archiving !== null;

  const key = open ? scopeKey(scope) : null;
  const projectCwd = scope?.kind === "project" ? scope.projectCwd : undefined;

  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    setLoad({ status: "loading" });
    setSelected(new Set());
    setWrapUpSent(new Set());
    void cleanDryRun({
      ...(projectCwd ? { projectCwd } : {}),
      excludeSessionIds: activeSessionId ? [activeSessionId] : [],
      keepRecent: 0,
    })
      .then((preview) => {
        if (cancelled) return;
        const groups = dedupeCleanGroups(preview.groups);
        const initial = new Set<string>();
        for (const g of DEFAULT_SELECTED) {
          for (const id of groups[g]) initial.add(id);
        }
        setSelected(initial);
        setLoad({ status: "ready", groups });
      })
      .catch(() => {
        if (!cancelled) setLoad({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
    // activeSessionId is read at open time only; switching threads mid-preview must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, projectCwd, reloadTick]);

  const titleOf = useCallback(
    (id: string): string =>
      sessionTitles[id] ||
      sessions.find((s) => s.id === id)?.title ||
      t("sidebar.untitledThread"),
    [sessions, sessionTitles, t],
  );

  const segments = useMemo((): readonly Segment[] => {
    if (load.status !== "ready") return [];
    if (scope?.kind !== "global") {
      return [{ key: "project", name: null, groups: load.groups }];
    }
    const projectByKey = new Map(
      projects.map((p) => [pathKey(p.path) || ".", p] as const),
    );
    const byProject = new Map<string, Record<CleanGroupKey, string[]>>();
    const order: string[] = [];
    for (const g of GROUP_ORDER) {
      for (const id of load.groups[g]) {
        const s = sessions.find((x) => x.id === id);
        const pKey = s ? pathKey(s.projectCwd ?? s.cwd) || "." : "";
        let bucket = byProject.get(pKey);
        if (!bucket) {
          bucket = {
            superseded: [],
            orphanedPrs: [],
            archivable: [],
            needsWrapUp: [],
            pendingWork: [],
            undetermined: [],
          };
          byProject.set(pKey, bucket);
          order.push(pKey);
        }
        bucket[g].push(id);
      }
    }
    const nameOf = (pKey: string): string => {
      const proj = projectByKey.get(pKey);
      if (proj) return proj.name;
      if (!pKey || pKey === ".") return t("cleanSessions.otherLocation");
      return pKey.split("/").filter(Boolean).pop() ?? pKey;
    };
    return order
      .map((pKey) => ({ key: pKey, name: nameOf(pKey), groups: byProject.get(pKey)! }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [load, scope, projects, sessions, t]);

  const totalCount =
    load.status === "ready"
      ? GROUP_ORDER.reduce((n, g) => n + load.groups[g].length, 0)
      : 0;
  const selectedCount = selected.size;

  const toggle = useCallback((id: string, next: boolean) => {
    setSelected((cur) => {
      const copy = new Set(cur);
      if (next) copy.add(id);
      else copy.delete(id);
      return copy;
    });
  }, []);

  const handleWrapUp = useCallback(async (id: string) => {
    try {
      await continueSessionDelivery(id);
      setWrapUpSent((cur) => new Set(cur).add(id));
    } catch (err: unknown) {
      toast.error(formatUserError(err));
    }
  }, []);

  const handleOpenSession = useCallback(
    (id: string) => {
      selectSession(id);
      onClose();
    },
    [onClose, selectSession],
  );

  const handleConfirm = useCallback(() => {
    if (busy || selectedCount === 0 || !scope) return;
    void startBatchArchive({
      ...(projectCwd ? { projectCwd } : {}),
      sessionIds: Array.from(selected),
    });
  }, [busy, projectCwd, scope, selected, selectedCount, startBatchArchive]);

  const title =
    scope?.kind === "project"
      ? t("cleanSessions.titleProject", { name: scope.projectName })
      : t("cleanSessions.titleGlobal");

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      testId="clean-sessions-dialog"
      className="h-[min(78vh,600px)] w-[min(560px,calc(100vw-32px))]"
    >
      <DialogHeader
        leading={
          <div className="flex min-w-0 items-center gap-2">
            <Archive
              className="size-4 shrink-0 text-[var(--fg-muted)]"
              strokeWidth={1.5}
            />
            <span className="truncate text-[13.5px] font-medium tracking-[-0.005em] text-[var(--fg)]">
              {title}
            </span>
          </div>
        }
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
        <p className="pb-2 text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {t("cleanSessions.description")}
        </p>
        {load.status === "loading" && (
          <div className="ui-fade-in flex items-center gap-2 py-10 text-[12.5px] text-[var(--fg-muted)]">
            <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
            {t("delivery.cleanChecking")}
          </div>
        )}
        {load.status === "error" && (
          <div className="ui-fade-in flex flex-col items-start gap-2 py-8">
            <p className="text-[12.5px] text-[var(--fg-muted)]">
              {t("cleanSessions.loadFailed")}
            </p>
            <Button size="sm" onClick={() => setReloadTick((n) => n + 1)}>
              {t("cleanSessions.retry")}
            </Button>
          </div>
        )}
        {load.status === "ready" && totalCount === 0 && (
          <p className="ui-fade-in py-10 text-center text-[12.5px] text-[var(--fg-muted)]">
            {t("cleanSessions.empty")}
          </p>
        )}
        {load.status === "ready" && totalCount > 0 && (
          <div className="ui-fade-in divide-y divide-[var(--border)]">
            {segments.map((seg) => (
              <section key={seg.key} className="py-2 first:pt-0 last:pb-0">
                {seg.name !== null && (
                  <h4 className="truncate px-1 pb-1 text-[12.5px] font-medium text-[var(--fg)]">
                    {seg.name}
                  </h4>
                )}
                {GROUP_ORDER.map((g) =>
                  seg.groups[g].length === 0 ? null : (
                    <CleanGroup
                      key={g}
                      group={g}
                      ids={seg.groups[g]}
                      selected={selected}
                      wrapUpSent={wrapUpSent}
                      disabled={busy}
                      titleOf={titleOf}
                      onToggle={toggle}
                      onWrapUp={(id) => void handleWrapUp(id)}
                      onOpen={handleOpenSession}
                    />
                  ),
                )}
              </section>
            ))}
          </div>
        )}
      </div>
      <DialogFooter className="h-auto min-h-11 py-2">
        <p className="min-w-0 flex-1 text-[11.5px] leading-4 text-[var(--fg-subtle)]">
          {t("sidebar.cleanPreserveNote")}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <Button size="sm" variant="secondary" onClick={onClose}>
            {busy ? t("cleanSessions.continueInBackground") : t("common.cancel")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy || selectedCount === 0}
            onClick={handleConfirm}
          >
            {busy && (
              <Loader2 className="size-3.5 status-arc-spin" strokeWidth={1.75} />
            )}
            {busy
              ? t("cleanSessions.archivingAction", { count: archiving.count })
              : t("cleanSessions.archiveAction", { count: selectedCount })}
          </Button>
        </div>
      </DialogFooter>
    </Dialog>
  );
}

function CleanGroup({
  group,
  ids,
  selected,
  wrapUpSent,
  disabled,
  titleOf,
  onToggle,
  onWrapUp,
  onOpen,
}: {
  readonly group: CleanGroupKey;
  readonly ids: readonly string[];
  readonly selected: ReadonlySet<string>;
  readonly wrapUpSent: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly titleOf: (id: string) => string;
  readonly onToggle: (id: string, next: boolean) => void;
  readonly onWrapUp: (id: string) => void;
  readonly onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="pt-1.5 pb-1">
      <div className="flex items-baseline gap-1.5 px-1">
        <span className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
          {t(`cleanSessions.group.${group}`)}
        </span>
        <span className="tabular-nums text-[11px] text-[var(--fg-subtle)]">
          {ids.length}
        </span>
      </div>
      <p className="px-1 pb-1 text-[11px] leading-4 text-[var(--fg-subtle)]">
        {t(`cleanSessions.groupHint.${group}`)}
      </p>
      <ul>
        {ids.map((id, idx) =>
          group === "needsWrapUp" ? (
            <li
              key={id}
              style={{ animationDelay: `${Math.min(idx, 8) * 20}ms` }}
              className="ui-stagger-item flex items-center gap-2 py-0.5"
            >
              <button
                type="button"
                onClick={() => onOpen(id)}
                className="min-w-0 flex-1 cursor-pointer truncate rounded-[6px] px-1.5 py-1 text-left text-[12.5px] text-[var(--fg)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
              >
                {titleOf(id)}
              </button>
              <Button
                size="sm"
                variant="secondary"
                disabled={disabled || wrapUpSent.has(id)}
                onClick={() => onWrapUp(id)}
              >
                {wrapUpSent.has(id)
                  ? t("delivery.group.wrapUpSent")
                  : t("delivery.group.wrapUpAction")}
              </Button>
            </li>
          ) : (
            <li
              key={id}
              style={{ animationDelay: `${Math.min(idx, 8) * 20}ms` }}
              className="ui-stagger-item"
            >
              <SelectRow
                checked={selected.has(id)}
                disabled={disabled}
                label={titleOf(id)}
                onChange={(next) => onToggle(id, next)}
              />
            </li>
          ),
        )}
      </ul>
    </div>
  );
}

function SelectRow({
  checked,
  disabled,
  label,
  onChange,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={cn(
        "group/cb flex cursor-pointer items-center gap-2.5 rounded-[7px] px-1.5 py-1 text-[12.5px] leading-[18px] text-[var(--fg)] transition-colors duration-[120ms] ease-[var(--ease)]",
        checked
          ? "bg-[color-mix(in_srgb,var(--brand)_6.5%,transparent)]"
          : "hover:bg-[var(--hover)]",
        disabled && "pointer-events-none opacity-60",
      )}
    >
      <input
        type="checkbox"
        disabled={disabled}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-[background-color,border-color] duration-[120ms] ease-[var(--ease)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--accent-ring)]",
          checked
            ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]"
            : "border-[var(--border-strong)] bg-[var(--control-bg)] group-hover/cb:border-[var(--fg-subtle)]",
        )}
      >
        {checked && (
          <svg viewBox="0 0 12 12" fill="none" className="size-2.5" aria-hidden="true">
            <path
              d="M2.25 6.25L4.75 8.75L9.75 3.5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </span>
      <span className="min-w-0 flex-1 truncate select-none">{label}</span>
    </label>
  );
}
