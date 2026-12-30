import { create } from "zustand";
import { getCoreClient } from "./session-store.ts";

/**
 * Desktop mirror of the `issue.provider` contract (packages/issue-api). The UI only talks to
 * Core through the registered `issue.*` commands and branches on capabilities,
 * never on provider ids.
 */
export type IssueStatus = "ready" | "in_progress" | "review" | "blocked" | "done";

export type IssueLinkedPrState = "open" | "draft" | "merged" | "closed";

export interface IssueLinkedPr {
  readonly url: string;
  readonly number: number;
  readonly state: IssueLinkedPrState;
}

export interface IssueClaimSnapshot {
  readonly ownerToken: string;
  readonly sessionId: string;
  readonly holder: string;
  readonly host?: string;
  readonly mode: "git-ref" | "local";
  readonly acquiredAt: string;
  readonly since?: string;
  readonly expiresAt?: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly kind?: "work" | "triage";
}

export interface IssueRef {
  readonly providerId: string;
  readonly key: string;
}

export interface IssueSummary {
  readonly id: string;
  readonly ref: IssueRef;
  readonly title: string;
  readonly status: IssueStatus;
  readonly labels: readonly string[];
  readonly assignee?: string;
  readonly parent?: string;
  readonly blockedBy: readonly string[];
  readonly createdAt?: string;
  readonly updatedAt: string;
  readonly url?: string;
  readonly linkedPr?: IssueLinkedPr;
  readonly commentCount?: number;
  readonly sessionId?: string;
  readonly claim?: IssueClaimSnapshot;
  readonly key?: string;
  readonly providerId?: string;
  readonly conflict?: string;
}

export interface IssueComment {
  readonly author: string;
  readonly createdAt: string;
  readonly body: string;
}

export interface IssueDetail extends IssueSummary {
  readonly body: string;
  readonly comments: readonly IssueComment[];
}

export interface IssueProviderCapabilities {
  readonly create: boolean;
  readonly edit: boolean;
  readonly comment: boolean;
  readonly dependencies: boolean;
  readonly sync?: boolean;
  readonly claim: "git-ref" | "local" | "none";
  readonly delivery: "pr" | "git";
}

export interface IssueProviderSettingsTarget {
  readonly pluginId: string;
  readonly label?: string;
}

export interface IssueProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly capabilities: IssueProviderCapabilities;
  readonly settingsTarget?: IssueProviderSettingsTarget;
  readonly displayLabel?: string;
  readonly externalUrl?: string;
  readonly lastSyncedAt?: string;
}

export type IssueStartMode = "single" | "batch" | "smart";
export type IssueBatchMode = "per-issue" | "team-session";

export interface IssueStartInput {
  readonly ids?: readonly string[];
  readonly mode: IssueStartMode;
  readonly batchMode?: IssueBatchMode;
  readonly model: { readonly provider: string; readonly id: string } | null;
  readonly thinkingLevel?: string;
  readonly teamMode?: boolean;
  readonly operatorInitiated?: boolean;
}

export interface IssueTriageInput {
  readonly id: string;
  readonly model?: string | null;
  readonly thinkingLevel?: string;
  readonly operatorInitiated?: boolean;
}

/** Subset of the `issue.start` / `issue.triage` result the UI consumes. */
export interface IssueStartResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly blockers?: readonly { readonly id: string; readonly title?: string }[];
  readonly message: string;
  readonly sessionId?: string;
  readonly sessionIds?: readonly string[];
}

export interface IssueSyncResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly syncedAt?: string;
}

/** Desktop mirror of the `@mira/flow-api` rule view, limited to what the issue view reads. */
export type IssueWaitingStatus =
  | "waiting"
  | "blocked"
  | "running"
  | "done"
  | "failed"
  | "cancelled";

export interface IssueWaitingRule {
  readonly id: string;
  readonly status: IssueWaitingStatus;
  readonly reason?: string;
  /** Set when the engine itself wrote `reason` (technical English); absent for condition reasons. */
  readonly reasonCode?: string;
  /** The refusal text behind an engine reason, when there is one. */
  readonly reasonDetail?: string;
  readonly waitingFor?: readonly {
    readonly id: string;
    readonly title?: string;
    readonly state?: string;
  }[];
  readonly do: readonly {
    readonly command: string;
    readonly args?: Record<string, unknown>;
  }[];
  readonly tags?: readonly string[];
  readonly updatedAt: number;
}

export interface IssueWaitingResult {
  readonly enabled: boolean;
  readonly rules: readonly IssueWaitingRule[];
}

export interface IssueStartWhenReadyInput {
  readonly id: string;
  readonly model: { readonly provider: string; readonly id: string } | null;
  readonly thinkingLevel?: string;
}

export interface IssueCreatePayload {
  readonly title: string;
  readonly body?: string;
  readonly labels?: readonly string[];
  readonly status?: IssueStatus;
  readonly parent?: string;
  readonly blockedBy?: readonly string[];
}

export interface IssueWritePatch {
  readonly title?: string;
  readonly body?: string;
  readonly status?: IssueStatus;
  readonly labels?: readonly string[];
  readonly assignee?: string | null;
  readonly parent?: string | null;
  readonly blockedBy?: readonly string[];
}

export type IssueTab = "ready" | "in_progress" | "done" | "blocked" | "all";

export const ISSUE_TABS: readonly IssueTab[] = [
  "ready",
  "in_progress",
  "done",
  "blocked",
  "all",
];

export function issueTabOf(status: IssueStatus): Exclude<IssueTab, "all"> {
  switch (status) {
    case "ready":
      return "ready";
    case "in_progress":
    case "review":
      return "in_progress";
    case "done":
      return "done";
    default:
      return "blocked";
  }
}

/** Short display key (`#123` for `owner/repo#123`, `L-12` for bare numeric keys). */
export function formatIssueShortKey(issue: Pick<IssueSummary, "ref" | "key" | "url">): string {
  const raw = issue.key ?? issue.ref.key;
  const hashIdx = raw.lastIndexOf("#");
  if (hashIdx >= 0 && hashIdx < raw.length - 1) {
    return `#${raw.slice(hashIdx + 1)}`;
  }
  if (/^\d+$/.test(raw)) {
    return issue.url ? `#${raw}` : `L-${raw}`;
  }
  return raw;
}

/** Case-insensitive match over id, key, title, labels and assignee. */
export function matchesIssueQuery(issue: IssueSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const shortKey = formatIssueShortKey(issue).toLowerCase();
  return (
    issue.id.toLowerCase().includes(q) ||
    shortKey.includes(q) ||
    issue.title.toLowerCase().includes(q) ||
    (issue.assignee?.toLowerCase().includes(q) ?? false) ||
    (issue.claim?.holder.toLowerCase().includes(q) ?? false) ||
    issue.labels.some((l) => l.toLowerCase().includes(q))
  );
}

interface IssueScope {
  readonly cwd: string;
  readonly provider?: string;
}

/** Typed facade over the `issue.*` commands. */
export const issueClient = {
  async providers(cwd: string): Promise<IssueProviderInfo[]> {
    const res = await getCoreClient().query<unknown, { providers: IssueProviderInfo[] }>({
      name: "issue.providers",
      params: { cwd },
    });
    return res.providers;
  },
  async list(scope: IssueScope): Promise<IssueSummary[]> {
    const res = await getCoreClient().query<unknown, { issues: IssueSummary[] }>({
      name: "issue.list",
      params: scope,
    });
    return res.issues;
  },
  async get(scope: IssueScope, id: string): Promise<IssueDetail> {
    return getCoreClient().query<unknown, IssueDetail>({
      name: "issue.get",
      params: { ...scope, id },
    });
  },
  async create(scope: IssueScope, input: IssueCreatePayload): Promise<IssueDetail> {
    return getCoreClient().dispatch<unknown, IssueDetail>({
      name: "issue.create",
      payload: { ...scope, ...input },
    });
  },
  async update(scope: IssueScope, id: string, patch: IssueWritePatch): Promise<IssueDetail> {
    return getCoreClient().dispatch<unknown, IssueDetail>({
      name: "issue.update",
      payload: { ...scope, id, patch },
    });
  },
  async close(scope: IssueScope, id: string): Promise<IssueDetail> {
    return getCoreClient().dispatch<unknown, IssueDetail>({
      name: "issue.close",
      payload: { ...scope, id },
    });
  },
  async reopen(scope: IssueScope, id: string): Promise<IssueDetail> {
    return getCoreClient().dispatch<unknown, IssueDetail>({
      name: "issue.reopen",
      payload: { ...scope, id },
    });
  },
  async comment(scope: IssueScope, id: string, body: string): Promise<void> {
    await getCoreClient().dispatch({
      name: "issue.comment",
      payload: { ...scope, id, body },
    });
  },
  async sync(scope: IssueScope, id?: string): Promise<IssueSyncResult> {
    return getCoreClient().dispatch<unknown, IssueSyncResult>({
      name: "issue.sync",
      payload: { ...scope, ...(id ? { id } : {}) },
    });
  },
  async start(scope: IssueScope, input: IssueStartInput): Promise<IssueStartResult> {
    const modelStr =
      input.model && input.model.provider && input.model.id
        ? `${input.model.provider}/${input.model.id}`
        : undefined;
    return getCoreClient().dispatch<unknown, IssueStartResult>({
      name: "issue.start",
      payload: {
        ...scope,
        ...(input.ids && input.ids.length > 0 ? { ids: input.ids } : {}),
        mode: input.mode,
        ...(input.batchMode ? { batchMode: input.batchMode } : {}),
        ...(modelStr ? { model: modelStr } : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
        ...(input.teamMode !== undefined ? { teamMode: input.teamMode } : {}),
        ...(input.operatorInitiated ? { operatorInitiated: true } : {}),
      },
    });
  },
  async waiting(scope: { readonly cwd: string }): Promise<IssueWaitingResult> {
    return getCoreClient().query<unknown, IssueWaitingResult>({
      name: "issue.waiting",
      params: scope,
    });
  },
  async startWhenReady(scope: IssueScope, input: IssueStartWhenReadyInput): Promise<void> {
    await getCoreClient().dispatch({
      name: "issue.startWhenReady",
      payload: {
        ...scope,
        id: input.id,
        ...(input.model?.provider && input.model.id
          ? { model: `${input.model.provider}/${input.model.id}` }
          : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      },
    });
  },
  /** Starts now with the arguments saved in a waiting rule, on the user's explicit request. */
  async startSaved(
    scope: IssueScope,
    args: Record<string, unknown>,
  ): Promise<IssueStartResult> {
    return getCoreClient().dispatch<unknown, IssueStartResult>({
      name: "issue.start",
      payload: { ...scope, ...args, ignoreBlocked: true, operatorInitiated: true },
    });
  },
  async cancelRule(ruleId: string): Promise<void> {
    await getCoreClient().dispatch({ name: "flow.cancel", payload: { id: ruleId } });
  },
  async triage(scope: IssueScope, input: IssueTriageInput): Promise<IssueStartResult> {
    return getCoreClient().dispatch<unknown, IssueStartResult>({
      name: "issue.triage",
      payload: {
        ...scope,
        id: input.id,
        ...(input.model ? { model: input.model } : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
        ...(input.operatorInitiated ? { operatorInitiated: true } : {}),
      },
    });
  },
  async claim(
    scope: IssueScope,
    id: string,
    options?: { readonly handover?: boolean; readonly fromToken?: string; readonly force?: boolean },
  ): Promise<void> {
    await getCoreClient().dispatch({
      name: "issue.claim",
      payload: { ...scope, id, ...options },
    });
  },
  async release(
    scope: IssueScope,
    id: string,
    options?: { readonly force?: boolean },
  ): Promise<void> {
    await getCoreClient().dispatch({
      name: "issue.release",
      payload: { ...scope, id, ...options },
    });
  },
};

const CREATE_PROVIDER_PREF_KEY = "mira.issueBoard.createProvider";

function loadPreferredCreateProvider(): string | null {
  try {
    return localStorage.getItem(CREATE_PROVIDER_PREF_KEY);
  } catch {
    return null;
  }
}

function savePreferredCreateProvider(providerId: string | null): void {
  try {
    if (providerId) {
      localStorage.setItem(CREATE_PROVIDER_PREF_KEY, providerId);
    } else {
      localStorage.removeItem(CREATE_PROVIDER_PREF_KEY);
    }
  } catch {
    // Ignore storage failures in restricted environments.
  }
}

interface IssueBoardState {
  /** Expanded dual-pane dialog open state (inspector stays primary). */
  readonly expanded: boolean;
  /** Create-issue modal open state (shared by inspector and expanded view). */
  readonly createOpen: boolean;
  /** Currently selected issue id; preserved when toggling inspector <-> expanded. */
  readonly selectedId: string | null;
  /** Pending item key/id requested by deep links or session pills. */
  readonly pendingItemKey: string | null;
  /** Source filter: `"all"` or a specific provider id. */
  readonly providerFilter: string;
  /** Pure UI preference for the target provider in the create dialog. */
  readonly preferredCreateProvider: string | null;
  /** Active status filter tab. */
  readonly tab: IssueTab;
  /** Search query. */
  readonly query: string;
  /** Cached provider metadata for the active project (used by topbar external-url shortcut). */
  readonly providers: readonly IssueProviderInfo[];
  /** Incrementing counter to trigger reload across mounted issue views. */
  readonly refreshNonce: number;
  setExpanded: (expanded: boolean) => void;
  setCreateOpen: (open: boolean) => void;
  selectIssue: (id: string | null) => void;
  requestOpenItem: (itemKey: string | null) => void;
  setProviderFilter: (filter: string) => void;
  setPreferredCreateProvider: (providerId: string | null) => void;
  setTab: (tab: IssueTab) => void;
  setQuery: (query: string) => void;
  setProviders: (providers: readonly IssueProviderInfo[]) => void;
  bumpRefresh: () => void;
}

export const useIssueBoardStore = create<IssueBoardState>((set) => ({
  expanded: false,
  createOpen: false,
  selectedId: null,
  pendingItemKey: null,
  providerFilter: "all",
  preferredCreateProvider: loadPreferredCreateProvider(),
  tab: "ready",
  query: "",
  providers: [],
  refreshNonce: 0,
  setExpanded(expanded) {
    set({ expanded });
  },
  setCreateOpen(createOpen) {
    set({ createOpen });
  },
  selectIssue(selectedId) {
    set({ selectedId });
  },
  requestOpenItem(pendingItemKey) {
    set({ pendingItemKey });
  },
  setProviderFilter(providerFilter) {
    set({ providerFilter });
  },
  setPreferredCreateProvider(preferredCreateProvider) {
    savePreferredCreateProvider(preferredCreateProvider);
    set({ preferredCreateProvider });
  },
  setTab(tab) {
    set({ tab });
  },
  setQuery(query) {
    set({ query });
  },
  setProviders(providers) {
    set({ providers });
  },
  bumpRefresh() {
    set((s) => ({ refreshNonce: s.refreshNonce + 1 }));
  },
}));
