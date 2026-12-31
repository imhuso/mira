import * as path from "node:path";
import {
  MEMORY_CONFIG_KEY_METADATA,
  configKeySetCommand,
  getConfigKeyMetadata,
  type ConfigKeyText,
} from "../config/index.ts";
import { createCoreTranslator } from "../i18n/index.ts";
import { resolvePromptLanguage } from "../config/prompt-registry.ts";
import { requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

/** One line of the project policy summary: a setting, where it comes from and how to change it. */
export interface ProjectPolicyItem {
  readonly id: string;
  readonly key: string;
  readonly title: ConfigKeyText;
  readonly summary: ConfigKeyText;
  readonly value: unknown;
  /** Winning config layer (`default`, `compat`, `global`, `project`, `local`). */
  readonly source: string;
  readonly filePath: string;
  readonly changeCommand: string;
}

export interface ProjectPolicyResult {
  readonly cwd: string;
  readonly items: readonly ProjectPolicyItem[];
  /** Human-readable summary in the UI language. */
  readonly text: string;
}

interface ExplainedValue {
  readonly value: unknown;
  readonly source: string;
  readonly filePath: string;
  readonly changeCommand: string;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
}

export function registerProjectRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "project.policy.get",
    domain: "project",
    action: "policy.get",
    aliases: ["policy"],
    kind: "query",
    description:
      "Summarize this project's effective policy (forbidden roles, team flow, merge gate, memory) with source layer, file path and the command to change each / 汇总项目生效策略（禁派角色、团队流程、合并闸门、记忆），逐项标来源层、文件路径与修改命令",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Project directory (absolute path) / 项目目录（绝对路径）",
        },
      },
      required: ["cwd"],
    },
    handler: (p): ProjectPolicyResult => {
      const rawCwd = requireString(p, "cwd").trim();
      if (!path.isAbsolute(rawCwd)) {
        throw new RpcParamError(
          `Parameter "cwd" must be an absolute path (got "${rawCwd}")`,
        );
      }
      const cwd = path.resolve(rawCwd);

      const unified = (key: string): ExplainedValue => {
        const res = ctx.configService.explain(key, { cwd });
        const winner = res.layers.find((l) => l.layer === res.source);
        const meta = getConfigKeyMetadata(key);
        return {
          value: res.value,
          source: res.source,
          filePath: winner?.filePath ?? "",
          changeCommand: meta ? configKeySetCommand(meta) : `mira config set ${key} <value> --cwd <repo>`,
        };
      };
      const memory = (key: string): ExplainedValue => {
        const res = ctx.memory.explainConfigKey(key.slice("memory.".length), cwd);
        const winner = res.layers.find((l) => l.layer === res.source);
        return {
          value: res.value,
          source: res.source,
          filePath: winner?.filePath ?? "",
          changeCommand: configKeySetCommand(
            MEMORY_CONFIG_KEY_METADATA[key] ?? ctx.memory.providerOptionMetadata(key, cwd)!,
          ),
        };
      };

      const items: ProjectPolicyItem[] = [];
      const push = (
        id: string,
        key: string,
        title: ConfigKeyText,
        summary: ConfigKeyText,
        explained: ExplainedValue,
      ): void => {
        items.push({ id, key, title, summary, ...explained });
      };

      // Forbidden roles (enforced only while the team guard is enabled).
      const forbid = unified("team.guard.forbidRoles");
      const guardEnabled = unified("team.guard.enabled").value !== false;
      const forbidden = guardEnabled ? stringList(forbid.value) : [];
      push(
        "forbiddenRoles",
        "team.guard.forbidRoles",
        { zh: "禁派角色", en: "Forbidden roles" },
        !guardEnabled
          ? { zh: "团队护栏已关闭，不限制", en: "team guard disabled; no limit" }
          : forbidden.length > 0
            ? { zh: forbidden.join("、"), en: forbidden.join(", ") }
            : { zh: "无", en: "none" },
        forbid,
      );

      // Team flow: whether sessions start in team mode and whether review is mandatory.
      // The tier alone decides mandatory review; sizing only decides headcount/slicing.
      const status = ctx.teamMode.getProjectDefaultStatus(cwd);
      push(
        "teamMode",
        "team.flow.team",
        { zh: "团队模式", en: "Team mode" },
        status.mode === "on"
          ? { zh: "新会话默认进入团队模式", en: "new sessions start in team mode" }
          : { zh: "新会话默认不进入团队模式", en: "new sessions do not start in team mode" },
        unified("team.flow.team"),
      );
      push(
        "teamRigor",
        "team.rigor.default",
        { zh: "严谨度默认下限", en: "Default rigor" },
        (() => {
          const rigorDef = String(unified("team.rigor.default").value ?? "self");
          if (rigorDef === "strict") {
            return {
              zh: "严格（strict）：合并前必须具备评审结论（优先异厂商模型），有 qa 角色时还需 qa 门禁",
              en: "strict: requires a review verdict before merge, preferably from another vendor, plus the qa gate when a qa role exists",
            };
          }
          if (rigorDef === "self") {
            return {
              zh: "自检（self）：默认不强制核验，命中 team.rigor.strict 规则时升为严格",
              en: "self: no mandatory verdict by default; escalates to strict on team.rigor.strict match",
            };
          }
          return {
            zh: "标准（standard）：普通改动需 qa 门禁结论（没有 qa 角色时由评审角色给出），纯文档降为自检，命中 team.rigor.strict 升为严格",
            en: "standard: requires a qa gate verdict, or one from a review role when no qa role exists (docs-only drops to self; team.rigor.strict escalates to strict)",
          };
        })(),
        unified("team.rigor.default"),
      );

      // Merge gate: a hit shows an approval card; otherwise merges proceed automatically.
      const blockedPaths = unified("changeGate.blockedPaths");
      const sqlScan = unified("changeGate.sqlScan");
      const blockedLabels = unified("changeGate.blockedLabels");
      const paths = stringList(blockedPaths.value);
      const labels = stringList(blockedLabels.value);
      const anyGateRule = paths.length > 0 || sqlScan.value !== false || labels.length > 0;
      push(
        "mergeApproval",
        "changeGate",
        { zh: "合并审批", en: "Merge approval" },
        anyGateRule
          ? {
              zh: "命中下列任一规则的 PR 会弹批准卡片，其余直接合并；全部关闭：blockedPaths=[]、sqlScan=false、blockedLabels=[]",
              en: "PRs hitting any rule below show an approval card, others merge directly; to turn all off: blockedPaths=[], sqlScan=false, blockedLabels=[]",
            }
          : { zh: "不弹批准卡片，所有 PR 直接合并", en: "no approval card; every PR merges directly" },
        {
          value: { blockedPaths: paths, sqlScan: sqlScan.value, blockedLabels: labels },
          source: blockedPaths.source,
          filePath: blockedPaths.filePath,
          changeCommand: "mira change gate policy set --cwd <repo> --blockedPaths '[]' --sqlScan false --blockedLabels '[]'",
        },
      );
      push(
        "mergeGatePaths",
        "changeGate.blockedPaths",
        { zh: "合并闸门·高风险路径", en: "Merge gate: high-risk paths" },
        paths.length > 0
          ? { zh: `改动命中 ${paths.join("、")} 时弹批准卡片`, en: `approval card when changes touch ${paths.join(", ")}` }
          : { zh: "不按路径拦截", en: "no path rule" },
        blockedPaths,
      );
      push(
        "mergeGateSql",
        "changeGate.sqlScan",
        { zh: "合并闸门·破坏性 SQL", en: "Merge gate: destructive SQL" },
        sqlScan.value === false
          ? { zh: "不扫描", en: "not scanned" }
          : { zh: "新增破坏性 SQL 时弹批准卡片", en: "approval card on added destructive SQL" },
        sqlScan,
      );
      push(
        "mergeGateLabels",
        "changeGate.blockedLabels",
        { zh: "合并闸门·标签", en: "Merge gate: labels" },
        labels.length > 0
          ? { zh: `PR 带 ${labels.join("、")} 时弹批准卡片`, en: `approval card when the PR has ${labels.join(", ")}` }
          : { zh: "不按标签拦截", en: "no label rule" },
        blockedLabels,
      );

      // Memory backend and scope.
      const provider = memory("memory.provider");
      push(
        "memoryProvider",
        "memory.provider",
        { zh: "记忆后端", en: "Memory backend" },
        { zh: String(provider.value), en: String(provider.value) },
        provider,
      );
      const scoping = memory("memory.scoping");
      push(
        "memoryScoping",
        "memory.scoping",
        { zh: "记忆范围", en: "Memory scope" },
        scoping.value === "global"
          ? { zh: "所有项目共用", en: "shared by all projects" }
          : { zh: "每个项目独立", en: "one per project" },
        scoping,
      );
      const memoryExtras: ReadonlyArray<readonly [string, string, ConfigKeyText]> = [
        ["memoryInject", "memory.inject", { zh: "会话开头注入记忆", en: "Inject at session start" }],
        ["memoryRetainEvery", "memory.retainEveryNTurns", { zh: "自动沉淀间隔（轮）", en: "Auto-retain every N turns" }],
        ["memoryRecallTimeout", "memory.recallTimeoutMs", { zh: "检索超时（毫秒）", en: "Recall timeout (ms)" }],
        ["memoryInjectMax", "memory.injectMaxChars", { zh: "注入字符上限", en: "Inject max chars" }],
      ];
      const activeMemory = ctx.memory.getActiveProvider(cwd);
      const memoryOptions = (activeMemory?.options ?? []).map(
        (option) =>
          [
            `memoryOption.${activeMemory!.id}.${option.key}`,
            `memory.${activeMemory!.id}.${option.key}`,
            option.label,
          ] as const,
      );
      for (const [id, key, title] of [...memoryExtras, ...memoryOptions]) {
        const explained = memory(key);
        const shown =
          key === "memory.retainEveryNTurns" && explained.value === 0
            ? { zh: "0（不自动沉淀）", en: "0 (auto-retain off)" }
            : { zh: String(explained.value), en: String(explained.value) };
        push(id, key, title, shown, explained);
      }

      const language = ctx.getConfigStore().read().language;
      const t = createCoreTranslator(language);
      const lang = resolvePromptLanguage(language);
      const header = t("projectPolicy.header", { cwd });
      const fromLabel = t("projectPolicy.from");
      const changeLabel = t("projectPolicy.change");
      const lines = [header, ""];
      for (const item of items) {
        lines.push(`• ${item.title[lang]}: ${item.summary[lang]}`);
        lines.push(`    ${fromLabel}: ${item.source} (${item.filePath})`);
        lines.push(`    ${changeLabel}: ${item.changeCommand}`);
      }
      return { cwd, items, text: lines.join("\n") };
    },
  });
}
