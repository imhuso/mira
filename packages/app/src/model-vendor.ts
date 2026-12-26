import type { ModelRef } from "@mira/runtime-api";

/**
 * Classifies a concrete model identifier (raw or gateway-prefixed like `sub2api/claude-opus-5-5`
 * or `magpie/devin/swe-2-1`) into its upstream vendor family.
 *
 * Unknown model names or unresolved routing groups (e.g. `magpie/group/team-reviewer`)
 * intentionally return `undefined` — never guess a vendor from the first token.
 */
export function vendorOf(modelId: string | undefined | null): string | undefined {
  if (!modelId) return undefined;
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return undefined;

  // Strip reasoning-effort suffix like `:high` if present
  const withoutEffort = trimmed.replace(/:(auto|none|minimal|low|medium|high|xhigh)$/, "");
  const segments = withoutEffort.split("/").filter(Boolean);
  const modelName = segments[segments.length - 1] ?? withoutEffort;

  if (/\bclaude\b|^claude[-_.]/.test(modelName) || modelName.includes("claude")) {
    return "anthropic";
  }
  if (
    /^gpt[-_.\d]|^o\d(?:[-_.]|$)|^codex(?:[-_.]|$)|\bcodex\b/.test(modelName)
  ) {
    return "openai";
  }
  if (/^gemini(?:[-_.]|$)|\bgemini\b/.test(modelName)) {
    return "google";
  }
  if (/^deepseek(?:[-_.]|$)|\bdeepseek\b/.test(modelName)) {
    return "deepseek";
  }
  if (/^qwen(?:[-_.]|$)|\bqwen\b/.test(modelName)) {
    return "alibaba";
  }
  if (/^(kimi|moonshot)(?:[-_.]|$)|\bkimi\b|\bmoonshot\b/.test(modelName)) {
    return "moonshot";
  }
  if (/^glm(?:[-_.]|$)|\bglm-\d/.test(modelName)) {
    return "zhipu";
  }
  if (/^grok(?:[-_.]|$)|\bgrok\b/.test(modelName)) {
    return "xai";
  }
  if (/^swe[-_.]/.test(modelName)) {
    return "cognition";
  }

  return undefined;
}

export function parseModelStringToRef(spec: string): ModelRef | undefined {
  const trimmed = spec
    .trim()
    .replace(/:(auto|none|minimal|low|medium|high|xhigh)$/i, "");
  if (!trimmed) return undefined;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) return undefined;
  return {
    provider: trimmed.slice(0, slashIdx).trim(),
    id: trimmed.slice(slashIdx + 1).trim(),
  };
}

export function formatModelRefForVendor(ref: ModelRef | undefined): string | undefined {
  if (!ref) return undefined;
  return `${ref.provider}/${ref.id}`;
}

/**
 * Attribution record for a single commit or workspace change author.
 */
export interface CommitAuthorAttribution {
  /** Author actor name (`"lead"` or coding teammate name such as `"编码-1"`). */
  readonly actor: string;
  readonly role?: string;
  /** Git commit SHA authored by this actor, when known. */
  readonly commit?: string;
  /** Actual served model string (or configured model fallback). */
  readonly servedModel?: string;
  /** Resolved concrete target model when `servedModel` is a routing group. */
  readonly resolvedModel?: string;
  /** Canonical vendor derived from `resolvedModel ?? servedModel`. */
  readonly vendor?: string;
  /** Optional checkout/worktree directory where the commit was created. */
  readonly cwd?: string;
  /** How this attribution was established: explicit tool observation vs checkout-range inference. */
  readonly source?: "explicit" | "inferred";
}

export const NON_AUTHOR_UTILITY_ROLES: Readonly<Record<string, true>> = {
  qa: true,
  reviewer: true,
  "security-reviewer": true,
  scout: true,
  ops: true,
  chore: true,
  browser: true,
};

const ROUTING_GROUP_SPEC_RE = /(?:^|\/)(?:group|auto)\//i;

export interface AuthorCandidateAgent {
  readonly id?: string;
  readonly name: string;
  readonly role?: string;
  readonly status?: string;
  readonly model?: string;
  readonly servedModel?: string;
  readonly servedModels?: readonly string[];
  readonly verdict?: unknown;
  readonly reviews?: readonly string[];
  readonly stats?: {
    readonly linesAdded?: number;
    readonly linesRemoved?: number;
  };
  readonly isolation?: {
    readonly worktreePath?: string;
    readonly status?: string;
  };
  readonly readOnly?: boolean;
  readonly reviewsPeers?: boolean;
}

export function formatCommitAuthorAttribution(attr: CommitAuthorAttribution): string {
  const modelLabel = attr.resolvedModel
    ? attr.servedModel && attr.servedModel !== attr.resolvedModel
      ? `${attr.servedModel} -> ${attr.resolvedModel}`
      : attr.resolvedModel
    : (attr.servedModel ?? "(unknown)");
  const vendor = attr.vendor ?? vendorOf(attr.resolvedModel ?? attr.servedModel);
  const vendorPart = vendor ? ` [${vendor}]` : "";
  if (attr.commit?.trim()) {
    return `commit ${attr.commit.trim().slice(0, 8)} (${attr.actor}, servedModel=${modelLabel}${vendorPart})`;
  }
  return `${attr.actor} (servedModel=${modelLabel}${vendorPart})`;
}

export function formatConflictingAuthors(
  authors: readonly CommitAuthorAttribution[],
  conflictingVendors?: ReadonlySet<string>,
): string {
  const filtered =
    conflictingVendors && conflictingVendors.size > 0
      ? authors.filter((a) => {
          const v = a.vendor ?? vendorOf(a.resolvedModel ?? a.servedModel);
          return v ? conflictingVendors.has(v) : true;
        })
      : authors;
  const list = filtered.length > 0 ? filtered : authors;
  return list.map(formatCommitAuthorAttribution).join("、");
}

export interface VendorAuthorGroup {
  readonly vendor: string;
  readonly authors: readonly string[];
}

/**
 * Group author attributions by vendor with deduplicated actor names (lead stays `"lead"`).
 */
export function groupAuthorConflictsByVendor(
  authors: readonly CommitAuthorAttribution[],
): VendorAuthorGroup[] {
  const byVendor = new Map<string, string[]>();
  const seenByVendor = new Map<string, Set<string>>();
  for (const a of authors) {
    const vendor = a.vendor ?? vendorOf(a.resolvedModel ?? a.servedModel) ?? "unknown";
    const actor = a.actor?.trim() || "lead";
    let list = byVendor.get(vendor);
    let seen = seenByVendor.get(vendor);
    if (!list || !seen) {
      list = [];
      seen = new Set<string>();
      byVendor.set(vendor, list);
      seenByVendor.set(vendor, seen);
    }
    if (!seen.has(actor)) {
      seen.add(actor);
      list.push(actor);
    }
  }
  return Array.from(byVendor.entries()).map(([vendor, list]) => ({
    vendor,
    authors: list,
  }));
}

const MAX_AUTHORS_PER_VENDOR_SUMMARY = 6;

const formatAuthorDisplayName = (actor: string): string =>
  actor === "lead" ? "主控" : actor;

export function formatVendorAuthorSummary(
  groups: readonly VendorAuthorGroup[],
  maxPerVendor = MAX_AUTHORS_PER_VENDOR_SUMMARY,
): string {
  return groups
    .map((g) => {
      const displayAuthors = g.authors.map(formatAuthorDisplayName);
      if (displayAuthors.length <= maxPerVendor) {
        return `${g.vendor}：${displayAuthors.join("、")}`;
      }
      const shown = displayAuthors.slice(0, maxPerVendor).join("、");
      return `${g.vendor}：${shown} 等共 ${displayAuthors.length} 人`;
    })
    .join("；");
}

/**
 * Collects all change/commit authors for a session branch:
 * 1. All recorded commits on the branch (`authoredCommits`, including both coding teammates and lead commits);
 * 2. Explicitly reviewed teammates (`reviewTargets`) and writable coding teammates in `sessionAgents` / `batchPeers`
 *    (excluding utility/readOnly/reviewsPeers/verdict roles and dead 0-line failed/aborted agents);
 * 3. Fallback to `leadModel` only when neither recorded commits nor coding teammates exist (solo lead session).
 */
export function collectSessionAuthorAttributions(input: {
  readonly authoredCommits?: readonly CommitAuthorAttribution[];
  readonly sessionAgents?: readonly AuthorCandidateAgent[];
  readonly batchPeers?: readonly AuthorCandidateAgent[];
  readonly reviewTargets?: readonly string[];
  readonly targetCwd?: string;
  readonly getRoleMeta?: (
    roleName: string,
  ) => { readonly readOnly?: boolean; readonly reviewsPeers?: boolean } | undefined;
  readonly leadModel?: string;
}): CommitAuthorAttribution[] {
  const out: CommitAuthorAttribution[] = [];
  const seenCommitKeys = new Set<string>();
  const seenActorModels = new Set<string>();

  for (const c of input.authoredCommits ?? []) {
    const model = c.servedModel?.trim() || c.resolvedModel?.trim();
    if (!model && !c.commit) continue;
    const key = `${c.commit ?? ""}::${c.actor.trim().toLowerCase()}::${model ?? ""}`;
    if (seenCommitKeys.has(key)) continue;
    seenCommitKeys.add(key);
    if (model) {
      seenActorModels.add(`${c.actor.trim().toLowerCase()}::${model}`);
    }
    const vendor = c.vendor ?? vendorOf(c.resolvedModel ?? model);
    out.push({
      actor: c.actor,
      ...(c.role ? { role: c.role } : {}),
      ...(c.commit ? { commit: c.commit } : {}),
      ...(c.servedModel ? { servedModel: c.servedModel } : model ? { servedModel: model } : {}),
      ...(c.resolvedModel ? { resolvedModel: c.resolvedModel } : {}),
      ...(vendor ? { vendor } : {}),
      ...(c.cwd ? { cwd: c.cwd } : {}),
      ...(c.source ? { source: c.source } : {}),
    });
  }

  const allPeers: AuthorCandidateAgent[] = [
    ...(input.batchPeers ?? []),
    ...(input.sessionAgents ?? []),
  ];
  const findPeer = (ref: string): AuthorCandidateAgent | undefined => {
    const needle = ref.trim().toLowerCase();
    if (!needle) return undefined;
    return allPeers.find(
      (p) =>
        p.name.trim().toLowerCase() === needle ||
        (p.id && p.id.trim().toLowerCase() === needle),
    );
  };

  const pushAgentModels = (peer: AuthorCandidateAgent): void => {
    const models =
      peer.servedModels && peer.servedModels.length > 0
        ? peer.servedModels
        : [peer.servedModel ?? peer.model];
    let pushed = false;
    for (const raw of models) {
      const m = raw?.trim();
      if (!m) continue;
      pushed = true;
      const actorKey = `${peer.name.trim().toLowerCase()}::${m}`;
      if (seenActorModels.has(actorKey)) continue;
      seenActorModels.add(actorKey);
      const vendor = vendorOf(m);
      out.push({
        actor: peer.name,
        ...(peer.role ? { role: peer.role } : {}),
        servedModel: m,
        ...(vendor ? { vendor } : {}),
      });
    }
    if (!pushed) {
      const actorKey = `${peer.name.trim().toLowerCase()}::`;
      if (!seenActorModels.has(actorKey)) {
        seenActorModels.add(actorKey);
        out.push({
          actor: peer.name,
          ...(peer.role ? { role: peer.role } : {}),
        });
      }
    }
  };

  const isWritableAuthorPeer = (peer: AuthorCandidateAgent, explicitTarget: boolean): boolean => {
    if (peer.verdict) return false;
    if (peer.readOnly === true || peer.reviewsPeers === true) return false;
    const roleLower = peer.role?.trim().toLowerCase() ?? "";
    if (!explicitTarget && (!roleLower || NON_AUTHOR_UTILITY_ROLES[roleLower])) {
      return false;
    }
    const meta = roleLower ? input.getRoleMeta?.(roleLower) : undefined;
    if (meta?.readOnly === true || meta?.reviewsPeers === true) return false;
    if (
      !explicitTarget &&
      (peer.status === "failed" || peer.status === "aborted") &&
      (peer.stats?.linesAdded ?? 0) === 0 &&
      (peer.stats?.linesRemoved ?? 0) === 0
    ) {
      return false;
    }
    return true;
  };

  const reviewedWorktrees = new Set<string>();
  const explicitTargets: AuthorCandidateAgent[] = [];
  for (const ref of input.reviewTargets ?? []) {
    const peer = findPeer(ref);
    if (peer && isWritableAuthorPeer(peer, true)) {
      explicitTargets.push(peer);
      const wt = peer.isolation?.worktreePath?.trim();
      if (wt) reviewedWorktrees.add(wt);
      pushAgentModels(peer);
    }
  }
  if (input.targetCwd?.trim()) {
    reviewedWorktrees.add(input.targetCwd.trim());
  }

  for (const peer of allPeers) {
    if (!isWritableAuthorPeer(peer, false)) continue;
    const peerWt = peer.isolation?.worktreePath?.trim();
    if (
      explicitTargets.length > 0 &&
      reviewedWorktrees.size > 0 &&
      peerWt &&
      peer.isolation?.status !== "applied" &&
      !reviewedWorktrees.has(peerWt)
    ) {
      continue;
    }
    pushAgentModels(peer);
  }

  if (out.length === 0 && input.leadModel?.trim()) {
    const m = input.leadModel.trim();
    const vendor = vendorOf(m);
    out.push({
      actor: "lead",
      role: "lead",
      servedModel: m,
      ...(vendor ? { vendor } : {}),
    });
  }

  return out;
}

export function scoreCatalogVerifierCandidate(
  spec: string,
  preferredSpecs?: ReadonlySet<string>,
): number {
  const trimmed = spec.trim();
  let score = 0;
  if (preferredSpecs?.has(trimmed)) {
    score -= 100;
  }
  const isGroup = ROUTING_GROUP_SPEC_RE.test(trimmed);
  if (!isGroup && vendorOf(trimmed)) {
    score -= 20;
  }
  const lower = trimmed.toLowerCase();
  const isLight = /\b(mini|nano|haiku|flash|smol|small|lite)\b/.test(lower);
  if (isLight) {
    score += 15;
  } else if (
    /\b(opus|sonnet|gpt-5|o3|o4|gemini-[234]|pro|neon|carbon|deepseek-r1|deepseek-v3|qwen3-coder|grok-[34])\b/.test(
      lower,
    )
  ) {
    score -= 10;
  }
  return score;
}

export type CrossVendorPickResult =
  | {
      readonly ok: true;
      readonly model?: ModelRef;
      readonly modelString?: string;
      readonly vendor?: string;
      readonly switched: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly conflictingAuthors?: readonly CommitAuthorAttribution[];
    };

export function pickCrossVendorVerifierModel(input: {
  readonly authorModel?: string;
  readonly authorResolvedModel?: string;
  /** All commit/change authors whose vendors must not match the review verifier. */
  readonly authors?: readonly CommitAuthorAttribution[];
  readonly candidateModel?: ModelRef;
  readonly candidateModelString?: string;
  /** Resolved concrete target model when `candidateModel` is a routing group. */
  readonly candidateResolvedModel?: string;
  readonly verifierModels?: readonly string[];
  /** Optional map from verifier model/group string to its resolved concrete target model. */
  readonly verifierResolvedModels?: Readonly<Record<string, string | undefined>>;
  /** Optional available model catalog fallback (`ModelService.listModels`) when `verifierModels` is empty or same-vendor. */
  readonly catalogModels?: readonly string[];
  readonly catalogResolvedModels?: Readonly<Record<string, string | undefined>>;
}): CrossVendorPickResult {
  const normalizedAuthors: CommitAuthorAttribution[] =
    input.authors && input.authors.length > 0
      ? input.authors.map((a) => {
          const effective = a.resolvedModel ?? a.servedModel;
          const vendor = a.vendor ?? vendorOf(effective);
          return {
            ...a,
            ...(vendor ? { vendor } : {}),
          };
        })
      : input.authorModel || input.authorResolvedModel
        ? [
            {
              actor: "author",
              ...(input.authorModel ? { servedModel: input.authorModel } : {}),
              ...(input.authorResolvedModel
                ? { resolvedModel: input.authorResolvedModel }
                : {}),
              ...(vendorOf(input.authorResolvedModel ?? input.authorModel)
                ? { vendor: vendorOf(input.authorResolvedModel ?? input.authorModel)! }
                : {}),
            },
          ]
        : [];

  const candidateStr =
    input.candidateModelString ?? formatModelRefForVendor(input.candidateModel);
  const effectiveCandidateStr = input.candidateResolvedModel ?? candidateStr;
  const candidateVendor = vendorOf(effectiveCandidateStr);

  if (
    normalizedAuthors.length === 0 ||
    normalizedAuthors.every((a) => !a.servedModel && !a.resolvedModel)
  ) {
    return {
      ok: false,
      error: [
        "派发被拒：无法确定作者模型（缺少实际模型与配置模型），无法保证评审员跨厂商。",
        "处理办法：请先为作者会话设置具体模型，或在派发时指向已运行的作者队员。",
        "明细：各作者的提交与模型见 team://rigor。",
      ].join("\n"),
    };
  }

  for (const author of normalizedAuthors) {
    const effectiveAuthorModel = author.resolvedModel ?? author.servedModel;
    if (!effectiveAuthorModel) {
      return {
        ok: false,
        conflictingAuthors: normalizedAuthors,
        error: [
          `派发被拒：无法确定作者 ${formatAuthorDisplayName(author.actor)} 的模型（缺少实际模型与配置模型），无法保证评审员跨厂商。`,
          "处理办法：请先为作者会话设置具体模型后整批重派。",
          "明细：各作者的提交与模型见 team://rigor。",
        ].join("\n"),
      };
    }
    if (!author.vendor) {
      const headline = ROUTING_GROUP_SPEC_RE.test(effectiveAuthorModel)
        ? `派发被拒：作者模型分组 ${effectiveAuthorModel} 无法解析出具体模型，无法保证评审员跨厂商。`
        : `派发被拒：无法解析作者模型 "${effectiveAuthorModel}" 的厂商，无法保证评审员跨厂商。`;
      return {
        ok: false,
        conflictingAuthors: normalizedAuthors,
        error: [
          headline,
          "处理办法：为评审添加其他厂商的模型（配置项 team.verifier.models），或为作者会话指定可识别厂商的模型后整批重派。",
          "明细：各作者的提交与模型见 team://rigor。",
        ].join("\n"),
      };
    }
  }

  const authorVendors = new Set<string>(
    normalizedAuthors.map((a) => a.vendor!).filter(Boolean),
  );

  if (candidateVendor && !authorVendors.has(candidateVendor)) {
    return {
      ok: true,
      ...(input.candidateModel ? { model: input.candidateModel } : {}),
      ...(candidateStr ? { modelString: candidateStr } : {}),
      vendor: candidateVendor,
      switched: false,
    };
  }

  // 1. Scan configured `team.verifier.models` in priority order.
  for (const raw of input.verifierModels ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolvedTarget = input.verifierResolvedModels?.[trimmed] ?? trimmed;
    const v = vendorOf(resolvedTarget);
    const ref = parseModelStringToRef(trimmed);
    if (v && !authorVendors.has(v) && ref) {
      return {
        ok: true,
        model: ref,
        modelString: trimmed,
        vendor: v,
        switched: true,
      };
    }
  }

  // 2. Automatic fallback: scan available models from the model catalog.
  for (const raw of input.catalogModels ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolvedTarget =
      input.catalogResolvedModels?.[trimmed] ??
      input.verifierResolvedModels?.[trimmed] ??
      trimmed;
    const v = vendorOf(resolvedTarget);
    const ref = parseModelStringToRef(trimmed);
    if (v && !authorVendors.has(v) && ref) {
      return {
        ok: true,
        model: ref,
        modelString: trimmed,
        vendor: v,
        switched: true,
      };
    }
  }

  const vendorGroups = groupAuthorConflictsByVendor(normalizedAuthors);
  const conflictSummaryLine = `冲突作者（按厂商汇总）：${formatVendorAuthorSummary(vendorGroups)}`;
  const actionLine =
    "处理办法：为评审添加其他厂商的模型（配置项 team.verifier.models）后整批重派；确实没有其他厂商的模型时，由主控向用户说明并申请下调严谨度，经用户批准后再继续。不得改用同厂商模型或只读角色顶替。";
  const detailLine = "明细：各作者的提交与模型见 team://rigor。";

  if (!candidateVendor) {
    const label = candidateStr ?? "(unknown)";
    const headline = ROUTING_GROUP_SPEC_RE.test(label)
      ? `派发被拒：候选核验模型分组 ${label} 无法解析出具体模型，且没有其他可用异厂商核验模型。`
      : `派发被拒：候选核验模型 "${label}" 无法解析出厂商，且没有其他可用异厂商核验模型。`;
    return {
      ok: false,
      conflictingAuthors: normalizedAuthors,
      error: [headline, actionLine, conflictSummaryLine, detailLine].join("\n"),
    };
  }
  return {
    ok: false,
    conflictingAuthors: normalizedAuthors,
    error: [
      `派发被拒：没有可用的异厂商核验模型（候选模型同属厂商 ${candidateVendor}，已与作者冲突）。`,
      actionLine,
      conflictSummaryLine,
      detailLine,
    ].join("\n"),
  };
}
