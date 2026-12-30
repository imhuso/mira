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

import zhCN from "../locales/zh-CN.json";
import { QUOTA_GUARD_HEADER } from "./github-client.ts";
import {
  createMessageTranslator,
  defaultTranslate,
  type PluginTranslator,
} from "./i18n.ts";

const PREFLIGHT_TRANSLATORS: Record<PreflightLang, PluginTranslator> = {
  en: defaultTranslate,
  zh: createMessageTranslator(zhCN.messages),
};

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
  readonly t?: PluginTranslator;
  readonly now?: () => number;
}

function resolvePreflightT(lang?: PreflightLang, t?: PluginTranslator): PluginTranslator {
  if (t) return t;
  if (lang) return PREFLIGHT_TRANSLATORS[lang];
  return defaultTranslate;
}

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
  t: PluginTranslator,
): PreflightItem {
  const label = t(`preflight.labels.${id}`);
  if (r.kind === "network") {
    return {
      id,
      label,
      state: "network_error",
      reason: "network",
      detail: redactSecrets(`${t("preflight.network")}: ${r.error}`),
    };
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
    return { id, label, state: "unverifiable", reason: "rate_limited", detail: withMsg(t("preflight.rateLimited")), ...extra };
  }
  if (status === 401) {
    return { id, label, state: "missing_permission", reason: "unauthorized", detail: withMsg(t("preflight.unauthorized")), ...extra };
  }
  if (status === 403) {
    return { id, label, state: "missing_permission", reason: "forbidden", detail: withMsg(t("preflight.forbidden")), ...extra };
  }
  if (status === 404) {
    return { id, label, state: "missing_permission", reason: "not_found", detail: withMsg(t("preflight.notFound")), ...extra };
  }
  if (status === 410) {
    return { id, label, state: "unverifiable", reason: "disabled", detail: withMsg(t("preflight.disabled")), ...extra };
  }
  return { id, label, state: "unverifiable", reason: "server_error", detail: withMsg(t("preflight.serverError")), ...extra };
}

function okItem(
  id: PreflightItemId,
  t: PluginTranslator,
  note?: { readonly reason: PreflightReason; readonly text: string },
): PreflightItem {
  return {
    id,
    label: t(`preflight.labels.${id}`),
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
  t: PluginTranslator,
): PreflightItem {
  const label = t(`preflight.labels.${id}`);
  if (readItem.state !== "ok") {
    if (readItem.state === "missing_permission") {
      return { id, label, state: "missing_permission", reason: "read_missing", detail: t("preflight.readMissing") };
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
    return { id, label, state: "unverifiable", reason: "write_unverifiable", detail: t("preflight.writeUnverifiable") };
  }
  if (kind === "classic") {
    const scopes = (repoProbe.probe.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((s) => s.trim());
    const isPrivate = (repoProbe.probe.json as { private?: unknown } | undefined)?.private === true;
    const has = scopes.includes("repo") || (!isPrivate && scopes.includes("public_repo"));
    return has
      ? okItem(id, t, { reason: "write_by_scope", text: t("preflight.writeByScope") })
      : { id, label, state: "missing_permission", reason: "write_missing_scope", detail: t("preflight.writeMissingScope") };
  }
  if (kind === "anonymous") {
    return { id, label, state: "missing_permission", reason: "unauthorized", detail: t("preflight.unauthorized") };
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
        ? okItem(id, t, { reason: "write_by_role", text: t("preflight.writeByRole") })
        : { id, label, state: "missing_permission", reason: "write_missing_role", detail: t("preflight.writeMissingRole") };
    }
  }
  // GitHub App / fine-grained: repo `permissions` reflects the user's role, not the
  // token's grant, so a read-only probe cannot prove write access.
  return { id, label, state: "unverifiable", reason: "write_unverifiable", detail: t("preflight.writeUnverifiable") };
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
  const t = resolvePreflightT(options.lang, options.t);
  const lang: PreflightLang = options.lang ?? (t("preflight.lang") as PreflightLang);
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
      ? okItem("repo_read", t)
      : classifyFailure("repo_read", repoProbe, t);
  items.push(repoItem);

  if (repoItem.state !== "ok") {
    // Everything else depends on repository access: mirror its state instead of
    // spending more requests on a credential that cannot even see the repo.
    for (const id of PREFLIGHT_ITEM_IDS.slice(1)) {
      items.push({
        id,
        label: t(`preflight.labels.${id}`),
        state: repoItem.state,
        ...(repoItem.reason ? { reason: repoItem.reason } : {}),
        ...(repoItem.detail ? { detail: repoItem.detail } : {}),
      });
    }
    return finalize(slug, undefined, kind, items, lang, t, now(), options);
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
    r.kind === "response" && r.probe.ok ? okItem(id, t) : classifyFailure(id, r, t);

  const issuesRead = asItem("issues_read", issuesP);
  const pullsRead = asItem("pulls_read", pullsP);
  const contentsRead: PreflightItem =
    commitsP.kind === "response" && commitsP.probe.status === 409
      ? {
          id: "contents_read",
          label: t("preflight.labels.contents_read"),
          state: "unverifiable",
          reason: "no_ref",
          detail: redactSecrets(
            `HTTP 409 · ${t("preflight.emptyRepo")}${commitsP.probe.message ? ` (${commitsP.probe.message})` : ""}`,
          ),
          httpStatus: 409,
          ...(commitsP.probe.headers.get("x-accepted-github-permissions")
            ? { acceptedPermissions: commitsP.probe.headers.get("x-accepted-github-permissions")! }
            : {}),
        }
      : asItem("contents_read", commitsP);
  items.push(
    issuesRead,
    inferWrite("issues_write", issuesRead, repoProbe, kind, t),
    pullsRead,
    inferWrite("pulls_write", pullsRead, repoProbe, kind, t),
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
      items.push({ id, label: t(`preflight.labels.${id}`), state: "unverifiable", reason: "no_ref", detail: t("preflight.noRef") });
    }
    return finalize(slug, defaultBranch, kind, items, lang, t, now(), options);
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
          t,
          isEmptyCheckRuns(checksP.probe.json) ? { reason: "no_ci", text: t("preflight.noCi") } : undefined,
        )
      : classifyFailure("checks_read", checksP, t);
  const statusItem =
    statusP.kind === "response" && statusP.probe.ok
      ? okItem(
          "statuses_read",
          t,
          isEmptyStatuses(statusP.probe.json) && !hasCheckRuns
            ? { reason: "no_ci", text: t("preflight.noCi") }
            : undefined,
        )
      : classifyFailure("statuses_read", statusP, t);
  items.push(checksItem, statusItem);
  return finalize(slug, defaultBranch ?? ref, kind, items, lang, t, now(), options);
}

function finalize(
  slug: string,
  ref: string | undefined,
  kind: CredentialKind,
  items: readonly PreflightItem[],
  lang: PreflightLang,
  t: PluginTranslator,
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
        t,
      })
    : "";
  const report = formatPreflightReport({ repo: slug, credentialKind: kind, items, guidance }, lang, t);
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
  lang?: PreflightLang,
  t?: PluginTranslator,
): string {
  const tr = resolvePreflightT(lang, t);
  const lines = [
    tr("preflight.summary", { repo: r.repo }),
    tr("preflight.credentialLine", { kind: tr(`preflight.credential.${r.credentialKind}`) }),
    "",
  ];
  for (const item of r.items) {
    const tail = [item.note, item.detail].filter(Boolean).join(" · ");
    lines.push(
      tr("preflight.reportLine", {
        mark: STATE_MARK[item.state],
        label: item.label,
        state: tr(`preflight.states.${item.state}`),
        tail: tail ? ` — ${tail}` : "",
      }),
    );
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
  readonly t?: PluginTranslator;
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

function permissionList(missing: readonly PreflightItemId[], t: PluginTranslator): string {
  // Collapse read+write of the same resource to the stronger one.
  const set = new Set(missing);
  if (set.has("issues_write")) set.delete("issues_read");
  if (set.has("pulls_write")) set.delete("pulls_read");
  return [...set].map((id) => APP_PERMISSION_NAMES[id]).join(t("common.listSeparator"));
}

/**
 * Single source of actionable fix-it guidance for missing GitHub permissions.
 * Highlights only the detected credential type; lists all three when unknown.
 */
export function buildGithubPermissionGuidance(input: PermissionGuidanceInput): string {
  const t = resolvePreflightT(input.lang, input.t);
  const missing =
    input.missing && input.missing.length > 0
      ? input.missing
      : (["checks_read", "statuses_read"] as const);
  const perms = permissionList(missing, t);
  const ref = input.ref ?? "<ref>";
  const slug = `${input.owner}/${input.repo}`;
  const kind = input.credentialKind;
  const showAll = kind === "unknown" || kind === "anonymous";
  const sections: string[] = [t("preflight.guidanceHeader", { perms })];

  if (showAll || kind === "app") {
    sections.push(t("preflight.guidanceApp", { perms }));
  }
  if (showAll || kind === "fine_grained") {
    sections.push(t("preflight.guidanceFineGrained", { perms, slug }));
  }
  if (showAll || kind === "classic") {
    sections.push(t("preflight.guidanceClassic"));
  }
  sections.push(t("preflight.guidanceSelfCheck", { slug, ref }));
  return sections.join("\n\n");
}

/**
 * Merge-gate wording for HTTP 401/403 on CI queries: states plainly that this is a
 * permission problem, not a repository without CI, followed by the shared guidance.
 */
export function formatCiPermissionGateHint(
  input: Omit<PermissionGuidanceInput, "missing"> & { readonly status?: number },
): string {
  const t = resolvePreflightT(input.lang, input.t);
  const statusPart = input.status
    ? t("preflight.ciPermissionRefusedStatus", { status: input.status })
    : "";
  const head = t("preflight.ciPermissionRefused", { statusPart });
  return `${head}\n${buildGithubPermissionGuidance({ ...input, t, missing: ["checks_read", "statuses_read"] })}`;
}
