import {
  issueId,
  matchesIssueFilter,
  parseIssueId,
  type IssueDetail,
  type IssueFilter,
  type IssueProvider,
  type IssueProviderCapabilities,
  type IssueProviderScopeInfo,
  type IssueProviderSettingsTarget,
  type IssueScope,
  type IssueSummary,
} from "@mira/issue-api";
import { fallbackIssueBoardT, type IssueBoardTranslate } from "./i18n.ts";

export interface IssueProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly capabilities: IssueProviderCapabilities;
  readonly settingsTarget?: IssueProviderSettingsTarget;
  readonly displayLabel?: string;
  readonly externalUrl?: string;
  readonly lastSyncedAt?: string;
}

export interface ResolvedIssueProvider {
  readonly provider: IssueProvider;
  readonly scope: IssueScope;
  readonly key?: string;
}

export interface ResolvedIssue {
  readonly provider: IssueProvider;
  readonly scope: IssueScope;
  readonly detail: IssueDetail;
}

function normalizeSummary(
  providerId: string,
  summary: IssueSummary,
): IssueSummary {
  const parsedId = parseIssueId(summary.id);
  const ref = parsedId ?? summary.ref;
  const resolvedProviderId = ref?.providerId ?? summary.providerId ?? providerId;
  const key = summary.key ?? ref?.key ?? summary.id;
  const id =
    parsedId && parsedId.providerId === resolvedProviderId && parsedId.key === key
      ? summary.id
      : issueId({ providerId: resolvedProviderId, key });
  return {
    ...summary,
    id,
    ref: { providerId: resolvedProviderId, key },
    key,
    providerId: resolvedProviderId,
    labels: [...summary.labels],
    blockedBy: [...summary.blockedBy],
  };
}

function normalizeDetail(providerId: string, detail: IssueDetail): IssueDetail {
  return {
    ...normalizeSummary(providerId, detail),
    body: detail.body,
    comments: detail.comments.map((comment) => ({ ...comment })),
  };
}

export class IssueProviderSource {
  private readonly getProviders: () => readonly IssueProvider[];
  private readonly t: IssueBoardTranslate;

  constructor(
    getProviders: () => readonly IssueProvider[],
    t: IssueBoardTranslate = fallbackIssueBoardT,
  ) {
    this.getProviders = getProviders;
    this.t = t;
  }

  all(): readonly IssueProvider[] {
    return this.getProviders();
  }

  byId(id: string): IssueProvider | undefined {
    return this.getProviders().find((provider) => provider.id === id);
  }

  async detected(scope: IssueScope): Promise<readonly IssueProvider[]> {
    const providers = this.getProviders();
    const results = await Promise.all(
      providers.map(async (provider) => {
        try {
          const ok = await provider.detect({ cwd: scope.cwd, ...(scope.gitRemote ? { gitRemote: scope.gitRemote } : {}) });
          return ok ? provider : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    return results.filter((provider): provider is IssueProvider => provider !== undefined);
  }

  async providerInfos(scope: IssueScope): Promise<IssueProviderInfo[]> {
    const detected = await this.detected(scope);
    return Promise.all(
      detected.map(async (provider): Promise<IssueProviderInfo> => {
        let info: IssueProviderScopeInfo | undefined;
        if (provider.scopeInfo) {
          try {
            info = await provider.scopeInfo(scope);
          } catch {
            info = undefined;
          }
        }
        return {
          id: provider.id,
          label: provider.label,
          capabilities: {
            ...provider.capabilities,
            sync: Boolean(provider.capabilities.sync && provider.sync),
          },
          ...(provider.settingsTarget ? { settingsTarget: provider.settingsTarget } : {}),
          ...(info?.displayLabel ? { displayLabel: info.displayLabel } : {}),
          ...(info?.externalUrl ? { externalUrl: info.externalUrl } : {}),
          ...(info?.lastSyncedAt ? { lastSyncedAt: info.lastSyncedAt } : {}),
        };
      }),
    );
  }

  async listIssues(
    scope: IssueScope,
    providerId?: string,
    filter?: IssueFilter,
  ): Promise<IssueSummary[]> {
    const providers = providerId
      ? [(await this.resolveProvider(scope, providerId)).provider]
      : await this.detected(scope);
    const collected: IssueSummary[] = [];
    for (const provider of providers) {
      const items = await provider.list(scope, filter);
      for (const item of items) {
        const normalized = normalizeSummary(provider.id, item);
        if (matchesIssueFilter(normalized, filter)) {
          collected.push(normalized);
        }
      }
    }
    collected.sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt < b.updatedAt ? 1 : -1;
      }
      return a.id.localeCompare(b.id);
    });
    return collected;
  }

  async resolveProvider(
    scope: IssueScope,
    providerId?: string,
    rawId?: string,
  ): Promise<ResolvedIssueProvider> {
    const parsedId = rawId?.trim() ? parseIssueId(rawId) : undefined;
    const requestedId = parsedId?.providerId ?? providerId?.trim();
    if (requestedId) {
      const provider = this.byId(requestedId);
      if (!provider) {
        throw new Error(this.t("registry.unknownProvider", { id: requestedId }));
      }
      if (!parsedId) {
        let applies = false;
        try {
          applies = await provider.detect({ cwd: scope.cwd, ...(scope.gitRemote ? { gitRemote: scope.gitRemote } : {}) });
        } catch {
          applies = false;
        }
        if (!applies) {
          throw new Error(this.t("registry.providerNotApplicable", { label: provider.label }));
        }
      }
      const key = parsedId?.key ?? (rawId?.trim() || undefined);
      return { provider, scope, ...(key ? { key } : {}) };
    }
    const detected = await this.detected(scope);
    const provider = detected[0];
    if (!provider) {
      throw new Error(this.t("registry.noProvider"));
    }
    const key = rawId?.trim() || undefined;
    if (key && detected.length > 1) {
      const located = await this.locateBareKey(scope, detected, key);
      return { provider: located.provider, scope, key };
    }
    return { provider, scope, ...(key ? { key } : {}) };
  }

  /**
   * Finds which source owns an id without a source prefix. Several sources can apply to one
   * project (the local source matches every directory), so the first match is not the owner.
   */
  private async locateBareKey(
    scope: IssueScope,
    providers: readonly IssueProvider[],
    key: string,
  ): Promise<{ readonly provider: IssueProvider; readonly detail: IssueDetail }> {
    const results = await Promise.allSettled(
      providers.map(async (provider) => ({ provider, detail: await provider.get(scope, key) })),
    );
    const hits = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const [hit] = hits;
    if (hit && hits.length === 1) {
      return hit;
    }
    if (hit) {
      const ids = hits.map(({ provider, detail }) => normalizeDetail(provider.id, detail).id);
      throw new Error(
        this.t("registry.ambiguousId", {
          key,
          ids: ids.join(this.t("common.listSeparator")),
        }),
      );
    }
    const reasons = results.map((result, index) => {
      const reason = result.status === "rejected" ? result.reason : undefined;
      return this.t("registry.providerError", {
        label: providers[index]!.label,
        message: reason instanceof Error ? reason.message : String(reason),
      });
    });
    throw new Error(reasons.join(this.t("common.semicolonSeparator")));
  }

  async getIssue(
    scope: IssueScope,
    providerId: string | undefined,
    rawId: string,
  ): Promise<ResolvedIssue> {
    const bareKey = rawId.trim();
    if (bareKey && !providerId?.trim() && !parseIssueId(bareKey)) {
      const detected = await this.detected(scope);
      if (detected.length > 1) {
        const { provider, detail } = await this.locateBareKey(scope, detected, bareKey);
        return { provider, scope, detail: normalizeDetail(provider.id, detail) };
      }
    }
    const resolved = await this.resolveProvider(scope, providerId, rawId);
    if (!resolved.key) {
      throw new Error(this.t("common.missingId"));
    }
    const detail = await resolved.provider.get(resolved.scope, resolved.key);
    return {
      provider: resolved.provider,
      scope: resolved.scope,
      detail: normalizeDetail(resolved.provider.id, detail),
    };
  }
}
