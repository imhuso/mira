/**
 * Read-only GitHub credential preflight.
 *
 * Runs a handful of lightweight GET requests with the exact credential chain Mira uses
 * (App installation token → configured token → env → gh login) and classifies every
 * capability into one of four states. It never performs a write, never reads or logs
 * request headers, and only looks at status codes, the response `message` and
 * permission-related response headers.
 *
 * `buildGithubPermissionGuidance` is the single source of actionable fix-it text; the
 * merge gate reuses it through `formatCiPermissionGateHint` for HTTP 403 on CI queries.
 */

import { QUOTA_GUARD_HEADER } from "./github-client.ts";

export type PreflightState = "ok" | "missing_permission" | "unverifiable" | "network_error";

export const PREFLIGHT_ITEM_IDS = [
  "repo_read",
  "issues_read",
  "issues_write",
  "pulls_read",
  "pulls_write",
  "contents_read",
  "checks_read",
  "statuses_read",
] as const;
export type PreflightItemId = (typeof PREFLIGHT_ITEM_IDS)[number];

/** `unknown` = could not tell; guidance then lists every credential type. */
export type CredentialKind = "app" | "fine_grained" | "classic" | "anonymous" | "unknown";

export type PreflightLang = "zh" | "en";

/**
 * Machine-readable reason behind an item's state, so UIs can localize short
 * descriptions and tell "no CI configured" apart from "missing permission"
 * without matching on display text.
 */
export type PreflightReason =
  | "no_ci"
  | "rate_limited"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "disabled"
  | "server_error"
  | "network"
  | "no_ref"
  | "read_missing"
  | "write_by_role"
  | "write_by_scope"
  | "write_unverifiable"
  | "write_missing_scope"
  | "write_missing_role";

export interface PreflightItem {
  readonly id: PreflightItemId;
  readonly label: string;
  readonly state: PreflightState;
  readonly reason?: PreflightReason;
  /** Human readable reason (status code + GitHub message, redacted). */
  readonly detail?: string;
  /** Extra remark for `ok`, e.g. "no CI detected". */
  readonly note?: string;
  readonly httpStatus?: number;
  /** Value of `X-Accepted-GitHub-Permissions`, when GitHub reported it. */
  readonly acceptedPermissions?: string;
}

export interface PreflightReport {
  readonly repo: string;
  readonly ref?: string;
  readonly credentialKind: CredentialKind;
  readonly checkedAt: number;
  /** Language of `label` / `detail` / `guidance` / `report`. */
  readonly lang: PreflightLang;
  readonly items: readonly PreflightItem[];
  /** True when at least one item is `missing_permission`. */
  readonly hasMissing: boolean;
  /** Empty when nothing is missing. */
  readonly guidance: string;
  /** Plain-text rendering for CLI / logs. */
  readonly report: string;
}

export interface RunPreflightOptions {
  readonly owner: string;
  readonly repo: string;
  readonly apiBaseUrl: string;
  /** Must attach Mira's credential itself (e.g. GithubClient fetcher). */
  readonly fetchFn: typeof fetch;
  readonly headers?: Record<string, string>;
  /** Set when the repository is covered by the connected GitHub App. */
  readonly appCoversRepo?: boolean;
  readonly lang?: PreflightLang;
  readonly now?: () => number;
}

const TEXT = {
  zh: {
    labels: {
      repo_read: "仓库可读",
      issues_read: "Issues 读",
      issues_write: "Issues 写",
      pulls_read: "Pull requests 读",
      pulls_write: "Pull requests 写",
      contents_read: "Contents 读",
      checks_read: "Checks 读",
      statuses_read: "Commit statuses 读",
    } satisfies Record<PreflightItemId, string>,
    states: {
      ok: "正常",
      missing_permission: "缺少权限",
      unverifiable: "无法确认",
      network_error: "网络错误",
    } satisfies Record<PreflightState, string>,
    noCi: "未检测到 CI（仓库最新提交没有任何检查结果，这不是权限问题）",
    rateLimited: "GitHub 限流，稍后再试",
    unauthorized: "凭证无效或已过期",
    forbidden: "凭证没有该权限",
    notFound: "仓库不存在，或当前凭证看不到它",
    disabled: "该功能在仓库中已关闭",
    serverError: "GitHub 暂时异常",
    network: "无法连接 GitHub",
    noRef: "拿不到最新提交，无法检测",
    emptyRepo: "仓库为空，暂无提交",
    readMissing: "读权限缺失，写权限必然不可用",
    writeByRole: "按账号在仓库的角色推断",
    writeByScope: "按令牌 scope 推断",
    writeUnverifiable: "该凭证类型无法用只读请求确认写权限，首次写入时会提示",
    writeMissingScope: "令牌缺少 repo scope",
    writeMissingRole: "账号在该仓库没有写入角色",
    summary: (repo: string) => `GitHub 凭证权限预检 · ${repo}`,
    credential: {
      app: "GitHub App",
      fine_grained: "细粒度令牌（fine-grained PAT）",
      classic: "经典令牌 / gh 登录",
      anonymous: "未登录（匿名）",
      unknown: "未能识别",
    } satisfies Record<CredentialKind, string>,
    credentialLine: (k: string) => `当前凭证：${k}`,
    guidanceHeader: (perms: string) => `修复方法（缺少：${perms}）：`,
    guidanceApp: (perms: string) =>
      `- GitHub App：GitHub → Settings → Developer settings → GitHub Apps → 该 App → Permissions & events → Repository permissions，勾选 ${perms} → Save changes；保存后到该 App 的 Installation 页面确认接受新权限（组织仓库需要组织 owner 批准）。`,
    guidanceFineGrained: (perms: string, slug: string) =>
      `- 细粒度令牌（fine-grained PAT）：GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → 编辑该 token → Repository permissions，勾选 ${perms}（Metadata 自动为只读）→ Update token；并确认 ${slug} 在该 token 的仓库范围内。`,
    guidanceClassic:
      "- 经典令牌 / gh 登录：需要 `repo` scope（包含 `repo:status`）。经典令牌请到 Settings → Developer settings → Personal access tokens (classic) 编辑并勾选 `repo`（另请确认组织已授权 SSO、令牌未过期）。gh 登录可直接刷新权限：\n\n```bash\ngh auth refresh -s repo\n```",
    guidanceSelfCheck: (slug: string, ref: string) =>
      `只读自检（使用你自己的 gh 登录）：\n\n\`\`\`bash\ngh api repos/${slug}/commits/${ref}/status\ngh api repos/${slug}/commits/${ref}/check-runs\n\`\`\`\n\n注意：这两条用的是你自己的 gh 登录，能读到不代表 Mira 实际使用的凭证（App 安装令牌或已配置的令牌）也能读到；请运行以下命令用 Mira 自己的凭证检测：\n\n\`\`\`bash\nmira github preflight --repo ${slug}\n\`\`\``,
    ciPermissionRefused: (status?: number) =>
      `CI 状态查询被拒绝${status ? `（HTTP ${status}）` : ""}：这是 Mira 所用 GitHub 凭证的权限问题，不是仓库没配 CI。`,
  },
  en: {
    labels: {
      repo_read: "Repository read",
      issues_read: "Issues read",
      issues_write: "Issues write",
      pulls_read: "Pull requests read",
      pulls_write: "Pull requests write",
      contents_read: "Contents read",
      checks_read: "Checks read",
      statuses_read: "Commit statuses read",
    } satisfies Record<PreflightItemId, string>,
    states: {
      ok: "OK",
      missing_permission: "Missing permission",
      unverifiable: "Unverifiable",
      network_error: "Network error",
    } satisfies Record<PreflightState, string>,
    noCi: "No CI detected (the latest commit has no checks; this is not a permission problem)",
    rateLimited: "GitHub rate limit reached, try again later",
    unauthorized: "Credential is invalid or expired",
    forbidden: "Credential lacks this permission",
    notFound: "Repository not found, or the credential cannot see it",
    disabled: "This feature is disabled in the repository",
    serverError: "GitHub is temporarily unavailable",
    network: "Cannot reach GitHub",
    noRef: "Could not read the latest commit, so this cannot be checked",
    emptyRepo: "Repository is empty (no commits yet)",
    readMissing: "Read access is missing, so write access is unavailable too",
    writeByRole: "Inferred from your role in the repository",
    writeByScope: "Inferred from token scopes",
    writeUnverifiable:
      "This credential type cannot confirm write access with read-only requests; you will be told on the first write",
    writeMissingScope: "Token is missing the repo scope",
    writeMissingRole: "Your account has no write role in this repository",
    summary: (repo: string) => `GitHub credential preflight · ${repo}`,
    credential: {
      app: "GitHub App",
      fine_grained: "Fine-grained personal access token",
      classic: "Classic token / gh login",
      anonymous: "Not signed in (anonymous)",
      unknown: "Unknown",
    } satisfies Record<CredentialKind, string>,
    credentialLine: (k: string) => `Credential: ${k}`,
    guidanceHeader: (perms: string) => `How to fix (missing: ${perms}):`,
    guidanceApp: (perms: string) =>
      `- GitHub App: GitHub → Settings → Developer settings → GitHub Apps → your App → Permissions & events → Repository permissions, set ${perms} → Save changes. Then open the App's installation page and accept the new permissions (organization repositories need an owner to approve).`,
    guidanceFineGrained: (perms: string, slug: string) =>
      `- Fine-grained personal access token: GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → edit this token → Repository permissions, set ${perms} (Metadata is read-only automatically) → Update token. Make sure ${slug} is in the token's repository access.`,
    guidanceClassic:
      "- Classic token / gh login: needs the `repo` scope (includes `repo:status`). For a classic token, edit it under Settings → Developer settings → Personal access tokens (classic) and tick `repo` (also verify SSO authorization and expiration). For gh login, refresh scopes:\n\n```bash\ngh auth refresh -s repo\n```",
    guidanceSelfCheck: (slug: string, ref: string) =>
      `Read-only self-check (uses your own gh login):\n\n\`\`\`bash\ngh api repos/${slug}/commits/${ref}/status\ngh api repos/${slug}/commits/${ref}/check-runs\n\`\`\`\n\nNote: these use your own gh login. Succeeding there does not mean the credential Mira uses (App installation token or configured token) can read them. Check with Mira's own credential:\n\n\`\`\`bash\nmira github preflight --repo ${slug}\n\`\`\``,
    ciPermissionRefused: (status?: number) =>
      `CI status query was refused${status ? ` (HTTP ${status})` : ""}: this is a permission problem with Mira's GitHub credential, not a repository without CI.`,
  },
} as const;

/** Strips anything that looks like a GitHub credential, JWT, or Basic auth from free text. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, "[redacted]")
    .replace(/\b(Bearer|token)\s+[A-Za-z0-9._+/=-]{8,}/gi, "$1 [redacted]")
    .replace(
      /\b([Bb][Aa][Ss][Ii][Cc])\s+(?:(?:[A-Za-z0-9+/_-]{4}){3,}|(?:[A-Za-z0-9+/_-]{4}){2,}(?:[A-Za-z0-9+/_-]{2}==|[A-Za-z0-9+/_-]{3}=))(?![A-Za-z0-9+/_=-])/g,
      "$1 [redacted]",
    )
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, "[redacted]");
}

interface Probe {
  readonly status: number;
  readonly ok: boolean;
  readonly json: unknown;
  readonly message?: string;
  readonly headers: Headers;
}

type ProbeResult = { readonly kind: "response"; readonly probe: Probe } | { readonly kind: "network"; readonly error: string };

async function probe(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<ProbeResult> {
  try {
    const res = await fetchFn(url, { method: "GET", headers });
    let json: unknown;
    let message: string | undefined;
    try {
      const text = await res.text();
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          // Non-JSON body (e.g. quota guard plain text); status and raw text still apply.
        }
        if (json && typeof json === "object" && typeof (json as { message?: unknown }).message === "string") {
          message = (json as { message: string }).message;
        } else if (!res.ok && !text.trimStart().startsWith("{")) {
          message = text.slice(0, 200);
        }
      }
    } catch {
      // Failed to read body; status alone decides.
    }
    return {
      kind: "response",
      probe: { status: res.status, ok: res.ok, json, ...(message ? { message } : {}), headers: res.headers },
    };
  } catch (err) {
    return { kind: "network", error: err instanceof Error ? err.message : String(err) };
  }
}

/** True for primary/secondary rate limits (403/429 + remaining=0, retry-after or message). */
export function isRateLimitedResponse(
  status: number,
  headers: Pick<Headers, "get">,
  message?: string,
): boolean {
  if (status === 429 || headers.get(QUOTA_GUARD_HEADER) === "1") return true;
  if (status !== 403) return false;
  return (
    headers.get("x-ratelimit-remaining") === "0" ||
    headers.get("retry-after") !== null ||
    /rate limit/i.test(message ?? "")
  );
}

function classifyFailure(
  id: PreflightItemId,
  r: ProbeResult,
  lang: PreflightLang,
): PreflightItem {
  const t = TEXT[lang];
  const label = t.labels[id];
  if (r.kind === "network") {
    return { id, label, state: "network_error", reason: "network", detail: redactSecrets(`${t.network}: ${r.error}`) };
  }
  const { status, message, headers } = r.probe;
  const withMsg = (base: string) =>
    redactSecrets(`HTTP ${status} · ${base}${message ? ` (${message})` : ""}`);
  const accepted = headers.get("x-accepted-github-permissions") ?? undefined;
  const extra = {
    httpStatus: status,
    ...(accepted ? { acceptedPermissions: accepted } : {}),
  };
  if (isRateLimitedResponse(status, headers, message)) {
    return { id, label, state: "unverifiable", reason: "rate_limited", detail: withMsg(t.rateLimited), ...extra };
  }
  if (status === 401) {
    return { id, label, state: "missing_permission", reason: "unauthorized", detail: withMsg(t.unauthorized), ...extra };
  }
  if (status === 403) {
    return { id, label, state: "missing_permission", reason: "forbidden", detail: withMsg(t.forbidden), ...extra };
  }
  if (status === 404) {
    return { id, label, state: "missing_permission", reason: "not_found", detail: withMsg(t.notFound), ...extra };
  }
  if (status === 410) {
    return { id, label, state: "unverifiable", reason: "disabled", detail: withMsg(t.disabled), ...extra };
  }
  return { id, label, state: "unverifiable", reason: "server_error", detail: withMsg(t.serverError), ...extra };
}

function okItem(
  id: PreflightItemId,
  lang: PreflightLang,
  note?: { readonly reason: PreflightReason; readonly text: string },
): PreflightItem {
  return {
    id,
    label: TEXT[lang].labels[id],
    state: "ok",
    ...(note ? { reason: note.reason, note: note.text } : {}),
  };
}

export function detectCredentialKindFromHeaders(
  headers: Pick<Headers, "get">,
  status: number,
  appCoversRepo?: boolean,
): CredentialKind {
  if (appCoversRepo) return "app";
  // Response headers only: classic tokens and gh OAuth logins report their scopes.
  if (headers.get("x-oauth-scopes") !== null) return "classic";
  if (headers.get("x-ratelimit-limit") === "60") return "anonymous";
  if ((status >= 200 && status < 300) || status === 403) {
    // Authenticated without scopes header: fine-grained token (App tokens are caught above).
    return headers.get("x-ratelimit-limit") ? "fine_grained" : "unknown";
  }
  return "unknown";
}

function detectCredentialKind(
  repoProbe: ProbeResult,
  appCoversRepo: boolean | undefined,
): CredentialKind {
  if (appCoversRepo) return "app";
  if (repoProbe.kind !== "response") return "unknown";
  return detectCredentialKindFromHeaders(repoProbe.probe.headers, repoProbe.probe.status, false);
}

function inferWrite(
  id: "issues_write" | "pulls_write",
  readItem: PreflightItem,
  repoProbe: ProbeResult,
  kind: CredentialKind,
  lang: PreflightLang,
): PreflightItem {
  const t = TEXT[lang];
  const label = t.labels[id];
  if (readItem.state !== "ok") {
    if (readItem.state === "missing_permission") {
      return { id, label, state: "missing_permission", reason: "read_missing", detail: t.readMissing };
    }
    return {
      id,
      label,
      state: readItem.state,
      ...(readItem.reason ? { reason: readItem.reason } : {}),
      ...(readItem.detail ? { detail: readItem.detail } : {}),
    };
  }
  if (repoProbe.kind !== "response" || !repoProbe.probe.ok) {
    return { id, label, state: "unverifiable", reason: "write_unverifiable", detail: t.writeUnverifiable };
  }
  if (kind === "classic") {
    const scopes = (repoProbe.probe.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((s) => s.trim());
    const isPrivate = (repoProbe.probe.json as { private?: unknown } | undefined)?.private === true;
    const has = scopes.includes("repo") || (!isPrivate && scopes.includes("public_repo"));
    return has
      ? okItem(id, lang, { reason: "write_by_scope", text: t.writeByScope })
      : { id, label, state: "missing_permission", reason: "write_missing_scope", detail: t.writeMissingScope };
  }
  if (kind === "anonymous") {
    return { id, label, state: "missing_permission", reason: "unauthorized", detail: t.unauthorized };
  }
  if (kind === "unknown") {
    const perms = (repoProbe.probe.json as { permissions?: Record<string, unknown> } | undefined)
      ?.permissions;
    if (perms && typeof perms === "object") {
      const canWrite =
        perms.push === true ||
        perms.maintain === true ||
        perms.admin === true ||
        (id === "issues_write" && perms.triage === true);
      return canWrite
        ? okItem(id, lang, { reason: "write_by_role", text: t.writeByRole })
        : { id, label, state: "missing_permission", reason: "write_missing_role", detail: t.writeMissingRole };
    }
  }
  // GitHub App / fine-grained: repo `permissions` reflects the user's role, not the
  // token's grant, so a read-only probe cannot prove write access.
  return { id, label, state: "unverifiable", reason: "write_unverifiable", detail: t.writeUnverifiable };
}

function isEmptyCheckRuns(json: unknown): boolean {
  const j = json as { total_count?: unknown; check_runs?: unknown } | undefined;
  return (
    j?.total_count === 0 || (Array.isArray(j?.check_runs) && (j.check_runs as unknown[]).length === 0)
  );
}

function isEmptyStatuses(json: unknown): boolean {
  const j = json as { total_count?: unknown; statuses?: unknown } | undefined;
  return j?.total_count === 0 || (Array.isArray(j?.statuses) && (j.statuses as unknown[]).length === 0);
}

/** Runs the read-only preflight. Never throws (failures become item states). */
export async function runGithubCredentialPreflight(
  options: RunPreflightOptions,
): Promise<PreflightReport> {
  const lang = options.lang ?? "zh";
  const t = TEXT[lang];
  const now = options.now ?? Date.now;
  const headers = options.headers ?? {
    Accept: "application/vnd.github+json",
    "User-Agent": "mira-github-issues-plugin",
  };
  const base = `${options.apiBaseUrl.replace(/\/+$/, "")}/repos/${options.owner}/${options.repo}`;
  const slug = `${options.owner}/${options.repo}`;

  const repoProbe = await probe(options.fetchFn, base, headers);
  const kind = detectCredentialKind(repoProbe, options.appCoversRepo);
  const items: PreflightItem[] = [];

  const repoItem =
    repoProbe.kind === "response" && repoProbe.probe.ok
      ? okItem("repo_read", lang)
      : classifyFailure("repo_read", repoProbe, lang);
  items.push(repoItem);

  if (repoItem.state !== "ok") {
    // Everything else depends on repository access: mirror its state instead of
    // spending more requests on a credential that cannot even see the repo.
    for (const id of PREFLIGHT_ITEM_IDS.slice(1)) {
      items.push({
        id,
        label: t.labels[id],
        state: repoItem.state,
        ...(repoItem.reason ? { reason: repoItem.reason } : {}),
        ...(repoItem.detail ? { detail: repoItem.detail } : {}),
      });
    }
    return finalize(slug, undefined, kind, items, lang, now(), options);
  }

  const repoJson = repoProbe.kind === "response" ? (repoProbe.probe.json as { default_branch?: unknown }) : undefined;
  const defaultBranch =
    typeof repoJson?.default_branch === "string" ? repoJson.default_branch : undefined;

  const [issuesP, pullsP, commitsP] = await Promise.all([
    probe(options.fetchFn, `${base}/issues?per_page=1&state=all`, headers),
    probe(options.fetchFn, `${base}/pulls?per_page=1&state=all`, headers),
    probe(
      options.fetchFn,
      `${base}/commits?per_page=1${defaultBranch ? `&sha=${encodeURIComponent(defaultBranch)}` : ""}`,
      headers,
    ),
  ]);
  const asItem = (id: PreflightItemId, r: ProbeResult) =>
    r.kind === "response" && r.probe.ok ? okItem(id, lang) : classifyFailure(id, r, lang);

  const issuesRead = asItem("issues_read", issuesP);
  const pullsRead = asItem("pulls_read", pullsP);
  const contentsRead: PreflightItem =
    commitsP.kind === "response" && commitsP.probe.status === 409
      ? {
          id: "contents_read",
          label: t.labels.contents_read,
          state: "unverifiable",
          reason: "no_ref",
          detail: redactSecrets(
            `HTTP 409 · ${t.emptyRepo}${commitsP.probe.message ? ` (${commitsP.probe.message})` : ""}`,
          ),
          httpStatus: 409,
          ...(commitsP.probe.headers.get("x-accepted-github-permissions")
            ? { acceptedPermissions: commitsP.probe.headers.get("x-accepted-github-permissions")! }
            : {}),
        }
      : asItem("contents_read", commitsP);
  items.push(
    issuesRead,
    inferWrite("issues_write", issuesRead, repoProbe, kind, lang),
    pullsRead,
    inferWrite("pulls_write", pullsRead, repoProbe, kind, lang),
    contentsRead,
  );

  let ref: string | undefined;
  if (commitsP.kind === "response" && commitsP.probe.ok && Array.isArray(commitsP.probe.json)) {
    const sha = (commitsP.probe.json[0] as { sha?: unknown } | undefined)?.sha;
    if (typeof sha === "string" && sha) ref = sha;
  }

  if (!ref) {
    // Empty repository or unreadable contents: checks cannot be probed.
    for (const id of ["checks_read", "statuses_read"] as const) {
      items.push({ id, label: t.labels[id], state: "unverifiable", reason: "no_ref", detail: t.noRef });
    }
    return finalize(slug, defaultBranch, kind, items, lang, now(), options);
  }

  const [checksP, statusP] = await Promise.all([
    probe(options.fetchFn, `${base}/commits/${ref}/check-runs?per_page=1`, headers),
    probe(options.fetchFn, `${base}/commits/${ref}/status?per_page=1`, headers),
  ]);
  const hasCheckRuns =
    checksP.kind === "response" && checksP.probe.ok && !isEmptyCheckRuns(checksP.probe.json);
  const checksItem =
    checksP.kind === "response" && checksP.probe.ok
      ? okItem(
          "checks_read",
          lang,
          isEmptyCheckRuns(checksP.probe.json) ? { reason: "no_ci", text: t.noCi } : undefined,
        )
      : classifyFailure("checks_read", checksP, lang);
  const statusItem =
    statusP.kind === "response" && statusP.probe.ok
      ? okItem(
          "statuses_read",
          lang,
          isEmptyStatuses(statusP.probe.json) && !hasCheckRuns
            ? { reason: "no_ci", text: t.noCi }
            : undefined,
        )
      : classifyFailure("statuses_read", statusP, lang);
  items.push(checksItem, statusItem);
  return finalize(slug, defaultBranch ?? ref, kind, items, lang, now(), options);
}

function finalize(
  slug: string,
  ref: string | undefined,
  kind: CredentialKind,
  items: readonly PreflightItem[],
  lang: PreflightLang,
  checkedAt: number,
  options: RunPreflightOptions,
): PreflightReport {
  const missing = items.filter((i) => i.state === "missing_permission").map((i) => i.id);
  const hasMissing = missing.length > 0;
  const guidance = hasMissing
    ? buildGithubPermissionGuidance({
        credentialKind: kind,
        owner: options.owner,
        repo: options.repo,
        ...(ref ? { ref } : {}),
        missing,
        lang,
      })
    : "";
  const report = formatPreflightReport({ repo: slug, credentialKind: kind, items, guidance }, lang);
  return {
    repo: slug,
    ...(ref ? { ref } : {}),
    credentialKind: kind,
    checkedAt,
    lang,
    items,
    hasMissing,
    guidance,
    report,
  };
}

const STATE_MARK: Record<PreflightState, string> = {
  ok: "✓",
  missing_permission: "✗",
  unverifiable: "?",
  network_error: "!",
};

export function formatPreflightReport(
  r: Pick<PreflightReport, "repo" | "credentialKind" | "items" | "guidance">,
  lang: PreflightLang = "zh",
): string {
  const t = TEXT[lang];
  const lines = [t.summary(r.repo), t.credentialLine(t.credential[r.credentialKind]), ""];
  for (const item of r.items) {
    const tail = [item.note, item.detail].filter(Boolean).join(" · ");
    lines.push(`${STATE_MARK[item.state]} ${item.label}：${t.states[item.state]}${tail ? ` — ${tail}` : ""}`);
  }
  if (r.guidance) lines.push("", r.guidance);
  return redactSecrets(lines.join("\n"));
}

export interface PermissionGuidanceInput {
  readonly credentialKind: CredentialKind;
  readonly owner: string;
  readonly repo: string;
  /** Commit sha or branch for the self-check commands; defaults to `<ref>`. */
  readonly ref?: string;
  /** Missing items; defaults to the CI pair (checks + statuses). */
  readonly missing?: readonly PreflightItemId[];
  readonly lang?: PreflightLang;
}

const APP_PERMISSION_NAMES: Record<PreflightItemId, string> = {
  repo_read: "Metadata: Read-only",
  issues_read: "Issues: Read-only",
  issues_write: "Issues: Read and write",
  pulls_read: "Pull requests: Read-only",
  pulls_write: "Pull requests: Read and write",
  contents_read: "Contents: Read-only",
  checks_read: "Checks: Read-only",
  statuses_read: "Commit statuses: Read-only",
};

function permissionList(missing: readonly PreflightItemId[]): string {
  // Collapse read+write of the same resource to the stronger one.
  const set = new Set(missing);
  if (set.has("issues_write")) set.delete("issues_read");
  if (set.has("pulls_write")) set.delete("pulls_read");
  return [...set].map((id) => APP_PERMISSION_NAMES[id]).join("、");
}

/**
 * Single source of actionable fix-it guidance for missing GitHub permissions.
 * Highlights only the detected credential type; lists all three when unknown.
 */
export function buildGithubPermissionGuidance(input: PermissionGuidanceInput): string {
  const lang = input.lang ?? "zh";
  const t = TEXT[lang];
  const missing =
    input.missing && input.missing.length > 0
      ? input.missing
      : (["checks_read", "statuses_read"] as const);
  const perms = permissionList(missing);
  const ref = input.ref ?? "<ref>";
  const slug = `${input.owner}/${input.repo}`;
  const kind = input.credentialKind;
  const showAll = kind === "unknown" || kind === "anonymous";
  const sections: string[] = [t.guidanceHeader(perms)];

  if (showAll || kind === "app") {
    sections.push(t.guidanceApp(perms));
  }
  if (showAll || kind === "fine_grained") {
    sections.push(t.guidanceFineGrained(perms, slug));
  }
  if (showAll || kind === "classic") {
    sections.push(t.guidanceClassic);
  }
  sections.push(t.guidanceSelfCheck(slug, ref));
  return sections.join("\n\n");
}

/**
 * Merge-gate wording for HTTP 401/403 on CI queries: states plainly that this is a
 * permission problem, not a repository without CI, followed by the shared guidance.
 */
export function formatCiPermissionGateHint(
  input: Omit<PermissionGuidanceInput, "missing"> & { readonly status?: number },
): string {
  const lang = input.lang ?? "zh";
  const head = TEXT[lang].ciPermissionRefused(input.status);
  return `${head}\n${buildGithubPermissionGuidance({ ...input, missing: ["checks_read", "statuses_read"] })}`;
}
