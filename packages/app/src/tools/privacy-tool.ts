import * as fs from "node:fs";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import type { LayeredConfigService } from "../config/layered-config-service.ts";
import type { ModelService } from "../model-service.ts";
import {
  PRIVACY_TERM_KIND,
  PrivacyHoldError,
  type PrivacyAction,
  type PrivacyListName,
  type PrivacyService,
} from "../privacy/privacy-service.ts";
import {
  parseRecordLimit,
  privacyCoverageView,
  privacyStats,
  privacyStatusView,
  readPrivacyConfig,
  rethrowPrivacyHold,
  writePrivacyConfig,
  type PrivacyConfigHost,
  type PrivacySnapshot,
} from "../rpc/privacy-rpc.ts";
import type { RuntimeService } from "../runtime-service.ts";
import type { AskManager, PendingAskView } from "./ask-tool.ts";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";

export const CORE_PRIVACY_TOOL_PROVIDER_ID = "mira.core.privacy";

type PrivacyToolHost = PrivacyConfigHost & { readonly configStore: MiraConfigStore };

const ASK_TERMS_FIELD = "terms";

/**
 * Outbound privacy: the agent may read status, statistics, coverage and dry-run
 * previews, tighten protection, ask the user to stop masking something (needs approval) and ask
 * the user for words that must never leave this Mac. Word values never come back in a result.
 */
export const PRIVACY_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "privacy",
    description:
      'Outbound privacy masking on this Mac. action=status: current settings, per-kind actions, per-provider protection and the reason for it. action=stats: counts of values masked/warned/blocked by kind, provider, project and day (never values). action=records: recent requests that had values masked, warned about or held back, with kinds, stand-ins, provider and session (never values); filter with `kind`, `limit`. action=coverage: which providers and runtimes are NOT protected and why. action=preview: dry-run the masker on `text` or a workspace file (`path`) and report kinds, lines and counts. action=tighten: strengthen protection: raise one `kind` to `level`, or turn on every category when `kind` is omitted; never weakens. action=loosen: intentionally weakens protection (turn masking off, disable a category, set `kind` to off); the user must confirm. action=request_terms: ask the user for words that must always be masked; values are stored locally and never returned to you.',
    toolClass: "read-only",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "stats",
            "records",
            "coverage",
            "preview",
            "tighten",
            "loosen",
            "request_terms",
          ],
          description: "What to do",
        },
        days: { type: "number", description: "For stats: how many days back (default 7, max 30)" },
        limit: { type: "number", description: "For records: how many (default 20, max 200)" },
        text: { type: "string", description: "For preview: sample text to mask (dry run, nothing stored)" },
        path: {
          type: "string",
          description:
            "For preview: workspace file to scan (must resolve inside the session workspace; regular files only)",
        },
        level: {
          type: "string",
          enum: ["warn", "mask", "block"],
          description:
            "For tighten: target strength for `kind`. Strength order off < warn < mask < block; equal or weaker levels are refused.",
        },
        kind: {
          type: "string",
          description: "For tighten/loosen/records: kind ID from status (e.g. EMAIL, TERM)",
        },
        disable: {
          type: "string",
          enum: ["enabled", "secrets", "personal"],
          description: "For loosen: which protection to turn off (default: everything)",
        },
        values: {
          type: "array",
          items: { type: "string" },
          description: "For request_terms: words to add; omit to ask the user",
        },
      },
      additionalProperties: false,
    },
  },
];

function errorResult(text: string): ToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

const PREVIEW_MAX_BYTES = 256 * 1024;
const KIND_LEVEL_RANK = { off: 0, warn: 1, mask: 2, block: 3 } as const;
type PrivacyLevel = keyof typeof KIND_LEVEL_RANK;

function parseLevel(raw: unknown): PrivacyLevel | undefined {
  return typeof raw === "string" && raw in KIND_LEVEL_RANK ? (raw as PrivacyLevel) : undefined;
}

/** Resolves a preview target, refusing anything that escapes the workspace or is not text. */
function readPreviewFile(rawPath: string, cwd: string): { file: string; text: string; bytes: number } {
  const base = fs.realpathSync(path.resolve(cwd));
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(base, rawPath));
  } catch {
    throw new Error(`preview path does not exist: ${rawPath}`);
  }
  if (real !== base && !real.startsWith(base + path.sep)) {
    throw new Error("preview path must stay inside the session workspace");
  }
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error("preview path must be a regular file");
  if (stat.size > PREVIEW_MAX_BYTES) {
    throw new Error(`preview file is too large (${stat.size} bytes, limit ${PREVIEW_MAX_BYTES})`);
  }
  const buffer = fs.readFileSync(real);
  if (buffer.includes(0)) throw new Error("preview file looks binary; only text files are scanned");
  return { file: real, text: buffer.toString("utf8"), bytes: stat.size };
}

function parseDays(raw: unknown): number {
  if (raw === undefined) return 7;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 30) {
    throw new Error('Invalid "days": expected an integer between 1 and 30');
  }
  return raw;
}

/** Splits what the user typed in the ask form into entries; nothing is echoed back. */
function splitTerms(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((v) => v.trim())
    .filter((v) => v.length >= 2);
}

export function createCorePrivacyToolProvider(kernel: Kernel): ToolProvider {
  const isEnglish = () =>
    isEnglishUiLanguage(
      kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );

  const service = () => kernel.services.tryGet<PrivacyService>("privacy");
  const configHost = (): PrivacyToolHost | undefined => {
    const configService = kernel.services.tryGet<LayeredConfigService>("config.layered");
    const configStore = kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    return configService && configStore
      ? { kernel, configService, configStore, getConfigStore: () => configStore }
      : undefined;
  };

  const snapshot = async (svc: PrivacyService, host: PrivacyToolHost): Promise<PrivacySnapshot> => {
    const models = kernel.services.tryGet<ModelService>("models");
    const runtimes = kernel.services.tryGet<RuntimeService>("runtimes");
    let providers: PrivacySnapshot["providers"] = [];
    try {
      providers = (await models?.listProviders())?.map((p) => ({
        id: p.id,
        label: p.label,
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
        ...(p.runtimeId ? { runtimeId: p.runtimeId } : {}),
      })) ?? [];
    } catch {
      // Provider discovery is best effort; coverage still lists engines.
    }
    return {
      service: svc,
      config: readPrivacyConfig(host),
      providers,
      engines: (runtimes?.list() ?? []).map((rt) => ({
        id: rt.id,
        outboundPrivacy: rt.capabilities().outboundPrivacy === true,
      })),
      ...(runtimes ? { defaultEngineId: runtimes.getConfiguredRuntimeId() } : {}),
    };
  };

  const applyKindAction = (host: PrivacyToolHost, kind: string, action: PrivacyAction) => {
    const known = service()?.kindCatalog().map((k) => k.kind) ?? [];
    if (!known.includes(kind) && kind !== PRIVACY_TERM_KIND) {
      throw new Error(`Unknown privacy kind "${kind}". Known kinds: ${known.join(", ") || "(none)"}`);
    }
    writePrivacyConfig(host, "privacy.kinds", {
      ...readPrivacyConfig(host).kinds,
      [kind]: action,
    });
  };

  const askForTerms = async (
    asks: AskManager,
    sessionId: string,
  ): Promise<string | undefined> => {
    const fields: PendingAskView["fields"] = [
      {
        name: ASK_TERMS_FIELD,
        label: isEnglish()
          ? "Words or phrases that must never be sent to a model (one per line)"
          : "绝不能发给模型的词或短语（每行一个）",
        type: "text",
        required: true,
      },
    ];
    const answered = await new Promise<{ cancelled: boolean; answers?: Readonly<Record<string, unknown>> }>(
      (resolve) => {
        asks.openDecision(
          {
            sessionId,
            title: isEnglish()
              ? "Privacy: words to mask before sending"
              : "隐私：发送前需要脱敏的词",
            description: isEnglish()
              ? "These values stay on this Mac. They are matched exactly and replaced with placeholders."
              : "这些内容只保存在本机，发送前会被替换成占位符。",
            fields,
            userOnly: true,
            secretAnswers: true,
          },
          resolve,
        );
      },
    );
    if (answered.cancelled) return undefined;
    const raw = answered.answers?.[ASK_TERMS_FIELD];
    return typeof raw === "string" ? raw : undefined;
  };

  return {
    id: CORE_PRIVACY_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return PRIVACY_TOOL_DEFINITIONS;
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (call.name !== "privacy") {
        return errorResult(`Unknown tool "${call.name}"`);
      }
      const isEn = isEnglish();
      const svc = service();
      if (!svc) {
        return errorResult(
          isEn ? "Privacy masking is not available in this Core" : "当前 Core 未启用隐私脱敏服务",
        );
      }
      const host = configHost();
      const args = call.arguments;
      const action = typeof args.action === "string" ? args.action : "";
      const sessionId =
        typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId !== "default"
          ? ctx.metadata.sessionId
          : undefined;
      try {
        switch (action) {
          case "status":
            return textResult(JSON.stringify(privacyStatusView(await snapshot(svc, host ?? failHost())), null, 2));
          case "coverage":
            return textResult(JSON.stringify(privacyCoverageView(await snapshot(svc, host ?? failHost())), null, 2));
          case "stats":
            return textResult(JSON.stringify(privacyStats(svc, parseDays(args.days)), null, 2));
          case "records": {
            const { records, more } = svc.listRecords({
              limit: parseRecordLimit(args.limit),
              ...(typeof args.kind === "string" && args.kind.trim() ? { kind: args.kind.trim() } : {}),
            });
            // Text around a value may come from another project's session; it stays in the UI.
            const safe = records.map((r) => ({
              ...r,
              values: r.values.map(({ context: _context, known: _known, ...v }) => v),
            }));
            return textResult(JSON.stringify({ records: safe, more }, null, 2));
          }
          case "preview": {
            if (typeof args.path === "string") {
              // Scanning is scoped to the session workspace; without one there is no safe root.
              const cwd = ctx?.cwd;
              if (!cwd) {
                return errorResult(
                  isEn
                    ? "action=preview with a path needs the session workspace; no working directory is available."
                    : "action=preview 的文件模式需要会话工作目录；当前没有可用的工作目录。",
                );
              }
              const file = readPreviewFile(args.path, cwd);
              const inspected = await svc.inspect(file.text);
              const byKind = new Map<string, { kind: string; count: number; lines: number[] }>();
              for (const hit of inspected.hits) {
                const line = file.text.slice(0, hit.start).split("\n").length;
                const entry = byKind.get(hit.kind) ?? { kind: hit.kind, count: 0, lines: [] };
                entry.count += 1;
                if (!entry.lines.includes(line)) entry.lines.push(line);
                byKind.set(hit.kind, entry);
              }
              // Ranges and line numbers only: never the text, not even the masked form.
              return textResult(
                JSON.stringify(
                  {
                    file: true,
                    bytes: file.bytes,
                    total: inspected.hits.length,
                    kinds: [...byKind.values()].sort(
                      (a, b) => b.count - a.count || a.kind.localeCompare(b.kind),
                    ),
                  },
                  null,
                  2,
                ),
              );
            }
            if (typeof args.text !== "string") {
              return errorResult('Missing "text" or "path" for action=preview');
            }
            const inspected = await svc.inspect(args.text);
            return textResult(
              JSON.stringify(
                { total: inspected.hits.length, kinds: inspectKindCounts(inspected.hits) },
                null,
                2,
              ),
            );
          }
          case "tighten": {
            const target = host ?? failHost();
            // Tighten may only strengthen. Anything that could weaken protection is refused so
            // it cannot be smuggled past the `privacy-loosen` hard gate under a tighter name.
            const weakening = ["disable", "values"].filter((key) => args[key] !== undefined);
            if (weakening.length > 0) {
              return errorResult(
                `action=tighten cannot change "${weakening.join('", "')}"; protection is only strengthened. Use action=loosen for anything weaker (the user must confirm).`,
              );
            }
            const kind = typeof args.kind === "string" ? args.kind.trim() : "";
            if (kind) {
              const level = parseLevel(args.level) ?? "block";
              const knownKinds = svc.kindCatalog().map((k) => k.kind);
              if (!knownKinds.includes(kind) && kind !== PRIVACY_TERM_KIND) {
                return errorResult(
                  `Unknown privacy kind "${kind}". Known kinds: ${knownKinds.join(", ") || "(none)"}`,
                );
              }
              // Word-list terms are the user's own secrets.
              const category =
                svc.kindCatalog().find((k) => k.kind === kind)?.category ?? "secret";
              const config = readPrivacyConfig(target);
              const categoryOn =
                category === "secret" ? config.secrets : config.personal;
              // A kind only acts when masking and its category are both on, so compare the
              // strength actually in force: a strengthening must never be refused because of it.
              const current: PrivacyLevel =
                !config.enabled || !categoryOn
                  ? "off"
                  : parseLevel(config.kinds[kind]) ?? "mask";
              if (KIND_LEVEL_RANK[level] <= KIND_LEVEL_RANK[current]) {
                return errorResult(
                  `action=tighten cannot weaken ${kind}: ${current} → ${level}. Use action=loosen for weaker protection (the user must confirm).`,
                );
              }
              // Turn on what the kind needs to take effect. Siblings that were only off because
              // their category was stay off, so asking for one kind does not switch on the rest.
              if (!config.enabled) writePrivacyConfig(target, "privacy.enabled", true);
              if (!categoryOn) {
                const siblings = svc
                  .kindCatalog()
                  .filter((k) => k.category === category && k.kind !== kind);
                writePrivacyConfig(target, "privacy.kinds", {
                  ...Object.fromEntries(siblings.map((k) => [k.kind, "off"])),
                  ...config.kinds,
                });
                writePrivacyConfig(
                  target,
                  category === "secret" ? "privacy.secrets" : "privacy.personal",
                  true,
                );
              }
              applyKindAction(target, kind, level);
            } else {
              writePrivacyConfig(target, "privacy.enabled", true);
              writePrivacyConfig(target, "privacy.secrets", true);
              writePrivacyConfig(target, "privacy.personal", true);
            }
            return textResult(JSON.stringify(privacyStatusView(await snapshot(svc, target)), null, 2));
          }
          case "loosen": {
            const target = host ?? failHost();
            const kind = typeof args.kind === "string" ? args.kind.trim() : "";
            const disable = typeof args.disable === "string" ? args.disable : "enabled";
            if (kind) {
              applyKindAction(target, kind, "off");
            } else if (disable === "secrets" || disable === "personal") {
              writePrivacyConfig(target, `privacy.${disable}`, false);
            } else {
              writePrivacyConfig(target, "privacy.enabled", false);
            }
            return textResult(JSON.stringify(privacyStatusView(await snapshot(svc, target)), null, 2));
          }
          case "request_terms": {
            let values: string[] = [];
            if (Array.isArray(args.values)) {
              values = args.values.filter((v): v is string => typeof v === "string");
            }
            if (values.length === 0) {
              const asks = kernel.services.tryGet<AskManager>("asks");
              if (!asks || !sessionId) {
                return errorResult(
                  isEn
                    ? "request_terms needs a session to ask the user in"
                    : "request_terms 需要在有效会话中向用户提问",
                );
              }
              const typed = await askForTerms(asks, sessionId);
              if (typed === undefined) {
                return textResult(JSON.stringify({ cancelled: true, added: 0 }));
              }
              values = splitTerms(typed);
            }
            const added = svc.addEntries("terms", values).length;
            if (added > 0) {
              kernel.events.emit("privacy.updated", {
                list: "terms" satisfies PrivacyListName,
                terms: svc.listEntries("terms").length,
                allow: svc.listEntries("allow").length,
              });
            }
            return textResult(
              JSON.stringify({ added, terms: svc.listEntries("terms").length }, null, 2),
            );
          }
          default:
            return errorResult(`Unknown action "${action}"`);
        }
      } catch (err) {
        if (err instanceof PrivacyHoldError) {
          try {
            rethrowPrivacyHold(err);
          } catch (mapped) {
            return errorResult((mapped as Error).message);
          }
        }
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };

  function failHost(): never {
    throw new Error(
      isEnglish()
        ? "Privacy settings are read-only: configuration service unavailable"
        : "隐私设置不可写：配置服务未就绪",
    );
  }
}

/** Hits summarised by kind: counts only, values and offsets stay out of tool output. */
function inspectKindCounts(hits: readonly { kind: string }[]) {
  const byKind = new Map<string, { kind: string; count: number; lines: number[] }>();
  for (const hit of hits) byKind.set(hit.kind, { kind: hit.kind, count: (byKind.get(hit.kind)?.count ?? 0) + 1, lines: [] });
  return [...byKind.values()].sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}

export function registerCorePrivacyTools(kernel: Kernel): void {
  const already = kernel.contributions
    .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
    .some((p) => p.id === CORE_PRIVACY_TOOL_PROVIDER_ID);
  if (!already) {
    kernel.contributions.add(TOOL_EXTENSION_POINT, createCorePrivacyToolProvider(kernel), "core");
  }
}
