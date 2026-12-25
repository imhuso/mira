import { getCoreClient } from "../store/session-store.ts";

export type ConfigScope = "global" | "project" | "local";
export type CapabilitySource =
  | ConfigScope
  | "plugin"
  | "compat"
  | "runtime";
export type McpTransport = "stdio" | "http";
export type McpTrustState = "trusted" | "untrusted" | "not_required";
export type McpAuthMode = "none" | "bearer" | "headers" | "oauth";

export interface McpServerItem {
  readonly name: string;
  readonly transport: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly serverCwd?: string;
  readonly description?: string;
  readonly source: CapabilitySource;
  readonly sourceLabel?: string;
  readonly sourcePath?: string;
  readonly inRepo?: boolean;
  readonly enabled: boolean;
  readonly disabledBy?: CapabilitySource;
  readonly trustState: McpTrustState;
  readonly authMode?: McpAuthMode;
  readonly supportsOAuth?: boolean;
  readonly hasStoredAuth?: boolean;
  readonly disabledTools?: readonly string[];
}

export interface McpProbedToolParamItem {
  readonly name: string;
  readonly type?: string;
  readonly required?: boolean;
  readonly description?: string;
}

export interface McpProbedToolItem {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
  readonly params?: readonly McpProbedToolParamItem[];
}

export interface McpProbeResultView {
  readonly name: string;
  readonly state: "connected" | "needs-auth" | "failed";
  readonly toolNames: readonly string[];
  readonly tools?: readonly McpProbedToolItem[];
  readonly serverInfo?: {
    readonly name: string;
    readonly version?: string;
    readonly title?: string;
  };
  readonly protocolVersion?: string;
  readonly instructions?: string;
  readonly hasResources?: boolean;
  readonly hasPrompts?: boolean;
  readonly hasStoredAuth?: boolean;
  readonly error?: string;
}

export interface McpLoginResultView {
  readonly name: string;
  readonly alreadySignedIn: boolean;
  readonly toolNames: readonly string[];
  readonly authorizationUrl?: string;
}

export interface SkillItem {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
  readonly source: string;
  readonly sourceLabel: string;
  readonly enabled: boolean;
  readonly disabledBy?: ConfigScope;
}

export interface SkillDetailItem extends SkillItem {
  readonly content: string;
}

export interface ContextFileItem {
  readonly path: string;
  readonly canonicalPath?: string;
  readonly layer?: "compat-global" | "global" | "project" | "compat-project" | "plugin";
  readonly source: string;
  readonly sourceLabel?: string;
  readonly chars?: number;
  readonly content?: string;
  readonly referencedFrom?: string;
}

export interface ContextSkippedItem {
  readonly path: string;
  readonly layer: string;
  readonly reason: "disabled" | "duplicate" | "empty" | "missing_reference";
  readonly detail?: string;
  readonly referencedPath?: string;
  readonly chars?: number;
  readonly content?: string;
}

export interface DiscoveredSkillSourceItem {
  readonly source: string;
  readonly sourceLabel: string;
  readonly count: number;
  readonly enabledCount: number;
  readonly directories: readonly string[];
}

export interface ContextReportView {
  readonly cwd: string | null;
  readonly files: readonly ContextFileItem[];
  readonly skipped: readonly ContextSkippedItem[];
  readonly totalChars: number;
  readonly skillSources: readonly DiscoveredSkillSourceItem[];
}

export interface RuleFileItem {
  readonly name: string;
  readonly relativePath: string;
  readonly filePath: string;
  readonly dir: string;
  readonly source: ConfigScope;
}

export interface RuleDirEntryItem {
  readonly dir: string;
  readonly source: ConfigScope;
}

export interface RulesSummaryView {
  readonly dirs: readonly string[];
  readonly entries?: readonly RuleDirEntryItem[];
  readonly files: readonly RuleFileItem[];
}

export interface GlobalPromptView {
  readonly path: string;
  readonly exists: boolean;
  readonly content: string;
  readonly enabled: boolean;
}

export interface WorkspaceTrustView {
  readonly cwd: string;
  readonly required: boolean;
  readonly trusted: boolean;
  readonly fingerprint: string | null;
  readonly untrustedServers: readonly string[];
}

export interface PluginToolItem {
  readonly providerId: string;
  readonly name: string;
  readonly description: string;
  readonly readOnlyHint?: boolean;
}

export interface CapabilitySummaryView {
  readonly cwd: string | null;
  readonly mcpServers: readonly McpServerItem[];
  readonly skills: readonly SkillItem[];
  readonly contextFiles: readonly ContextFileItem[];
  readonly ruleDirs?: readonly string[];
  readonly ruleFiles?: readonly RuleFileItem[];
  readonly pluginTools?: readonly PluginToolItem[];
  readonly trust: WorkspaceTrustView | null;
}

export const CAPABILITIES_CHANGED_EVENT = "mira:capabilities-changed";
export const OPEN_SKILL_EVENT = "mira:open-skill";

export interface OpenSkillRequest {
  readonly name: string;
  readonly nonce?: number;
}

let openSkillNonce = 0;

export function requestOpenSkill(name: string): void {
  if (typeof window === "undefined") return;
  const trimmed = name.trim().replace(/^\/+/, "");
  if (!trimmed) return;
  window.dispatchEvent(
    new CustomEvent<OpenSkillRequest>(OPEN_SKILL_EVENT, {
      detail: { name: trimmed, nonce: ++openSkillNonce },
    }),
  );
}

export function onOpenSkillRequest(
  handler: (req: OpenSkillRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<OpenSkillRequest>).detail;
    if (detail?.name) {
      handler(detail);
    }
  };
  window.addEventListener(OPEN_SKILL_EVENT, listener);
  return () => window.removeEventListener(OPEN_SKILL_EVENT, listener);
}

export function notifyCapabilitiesChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CAPABILITIES_CHANGED_EVENT));
  }
}

export async function fetchCapabilitySummary(
  cwd?: string,
): Promise<CapabilitySummaryView> {
  return getCoreClient().query<{ cwd?: string }, CapabilitySummaryView>({
    name: "capability.summary",
    params: cwd ? { cwd } : {},
  });
}

export async function fetchSkillDetailRpc(params: {
  readonly name: string;
  readonly cwd?: string;
}): Promise<SkillDetailItem> {
  return getCoreClient().query<typeof params, SkillDetailItem>({
    name: "skill.get",
    params,
  });
}

export async function importSkillFolderRpc(payload: {
  readonly sourcePath: string;
  readonly scope: "global" | "project" | "local";
  readonly cwd?: string;
}): Promise<SkillItem> {
  const res = await getCoreClient().dispatch<typeof payload, SkillItem>({
    name: "skill.import",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function fetchContextReportRpc(params?: {
  readonly cwd?: string;
  readonly includeSubagentPreview?: boolean;
}): Promise<ContextReportView> {
  const res = await getCoreClient().query<
    { cwd?: string; includeSubagentPreview?: boolean },
    ContextReportView | ContextFileItem[]
  >({
    name: "context.list",
    params: {
      ...(params?.cwd ? { cwd: params.cwd } : {}),
      ...(params?.includeSubagentPreview ? { includeSubagentPreview: true } : {}),
    },
  });
  if (Array.isArray(res)) {
    return {
      cwd: params?.cwd ?? null,
      files: res,
      skipped: [],
      totalChars: res.reduce((sum, f) => sum + (f.content?.length ?? 0), 0),
      skillSources: [],
    };
  }
  return res;
}

export async function fetchWorkspaceContextFilesRpc(
  cwd: string,
): Promise<readonly ContextFileItem[]> {
  const report = await fetchContextReportRpc({ cwd });
  return report.files;
}

export async function fetchGlobalPromptRpc(): Promise<GlobalPromptView> {
  return getCoreClient().query<Record<string, never>, GlobalPromptView>({
    name: "context.globalPrompt.get",
    params: {},
  });
}

export async function saveGlobalPromptRpc(
  content: string,
): Promise<{
  readonly ok: true;
  readonly path: string;
  readonly exists: boolean;
  readonly content: string;
}> {
  const res = await getCoreClient().dispatch<
    { content: string },
    {
      readonly ok: true;
      readonly path: string;
      readonly exists: boolean;
      readonly content: string;
    }
  >({
    name: "context.globalPrompt.set",
    payload: { content },
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function fetchWorkspaceRulesRpc(
  cwd?: string,
): Promise<RulesSummaryView> {
  return getCoreClient().query<{ cwd?: string }, RulesSummaryView>({
    name: "rules.list",
    params: cwd ? { cwd } : {},
  });
}

export async function addRuleDirRpc(payload: {
  readonly dir: string;
  readonly cwd?: string;
  readonly scope?: ConfigScope;
}): Promise<RulesSummaryView> {
  const res = await getCoreClient().dispatch<typeof payload, RulesSummaryView>({
    name: "rules.addDir",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function removeRuleDirRpc(payload: {
  readonly dir: string;
  readonly cwd?: string;
  readonly scope?: ConfigScope;
}): Promise<RulesSummaryView> {
  const res = await getCoreClient().dispatch<typeof payload, RulesSummaryView>({
    name: "rules.removeDir",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function addMcpServerRpc(payload: {
  readonly name: string;
  readonly transport: McpTransport;
  readonly scope: ConfigScope;
  readonly cwd?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly serverCwd?: string;
  readonly url?: string;
  readonly bearerToken?: string;
}): Promise<McpServerItem> {
  const res = await getCoreClient().dispatch<typeof payload, McpServerItem>({
    name: "mcp.add",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function removeMcpServerRpc(payload: {
  readonly name: string;
  readonly scope: ConfigScope;
  readonly cwd?: string;
}): Promise<void> {
  await getCoreClient().dispatch({
    name: "mcp.remove",
    payload,
  });
  notifyCapabilitiesChanged();
}

export async function setMcpServerEnabledRpc(payload: {
  readonly name: string;
  readonly enabled: boolean;
  readonly scope: ConfigScope;
  readonly cwd?: string;
}): Promise<McpServerItem> {
  const res = await getCoreClient().dispatch<typeof payload, McpServerItem>({
    name: "mcp.setEnabled",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function setMcpToolsEnabledRpc(payload: {
  readonly name: string;
  readonly tools: readonly string[];
  readonly enabled: boolean;
  readonly scope?: ConfigScope;
  readonly cwd?: string;
}): Promise<McpServerItem> {
  const res = await getCoreClient().dispatch<typeof payload, McpServerItem>({
    name: "mcp.setToolsEnabled",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function setSkillEnabledRpc(payload: {
  readonly name: string;
  readonly enabled: boolean;
  readonly scope: ConfigScope;
  readonly cwd?: string;
}): Promise<SkillItem> {
  const res = await getCoreClient().dispatch<typeof payload, SkillItem>({
    name: "skill.setEnabled",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function trustWorkspaceMcpRpc(
  cwd: string,
): Promise<WorkspaceTrustView> {
  const res = await getCoreClient().dispatch<
    { cwd: string },
    WorkspaceTrustView
  >({
    name: "mcp.trust",
    payload: { cwd },
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function untrustWorkspaceMcpRpc(
  cwd: string,
): Promise<WorkspaceTrustView> {
  const res = await getCoreClient().dispatch<
    { cwd: string },
    WorkspaceTrustView
  >({
    name: "mcp.untrust",
    payload: { cwd },
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function probeMcpServerRpc(params: {
  readonly name: string;
  readonly cwd?: string;
}): Promise<McpProbeResultView> {
  return getCoreClient().query<typeof params, McpProbeResultView>({
    name: "mcp.probe",
    params,
  });
}

export async function loginMcpServerRpc(payload: {
  readonly name: string;
  readonly cwd?: string;
  readonly timeout?: number;
  readonly force?: boolean;
}): Promise<McpLoginResultView> {
  const res = await getCoreClient().dispatch<typeof payload, McpLoginResultView>({
    name: "mcp.login",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}

export async function logoutMcpServerRpc(payload: {
  readonly name: string;
  readonly cwd?: string;
}): Promise<{ readonly name: string; readonly removed: boolean }> {
  const res = await getCoreClient().dispatch<
    typeof payload,
    { readonly name: string; readonly removed: boolean }
  >({
    name: "mcp.logout",
    payload,
  });
  notifyCapabilitiesChanged();
  return res;
}
