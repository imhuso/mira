import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import type { CommandUsageRecord, Store } from "@mira/store-api";
import {
  SLASH_COMMAND_CONTRIBUTION_POINT,
  type SlashCommandContribution,
  type SlashCommandEntry,
} from "@mira/ui-api";
import { parse as parseYaml } from "yaml";
import type { WorkspaceCapabilityService } from "./capability-service.ts";
import { defaultCommandsDirs } from "./config/config-schema.ts";
import type { LayeredConfigService } from "./config/layered-config-service.ts";

interface BuiltinPromptCommandDef {
  readonly name: string;
  readonly description: string;
  readonly descriptionKey: string;
  readonly icon: string;
  readonly promptPrefix: string;
  readonly defaultPrompt: string;
}

interface BuiltinActionCommandDef {
  readonly name: string;
  readonly description: string;
  readonly descriptionKey: string;
  readonly icon: string;
  readonly argumentHint?: string;
  readonly coreCommandId?: string;
  readonly uiAction?: string;
}

export const BUILTIN_PROMPT_COMMANDS: readonly BuiltinPromptCommandDef[] = [
  {
    name: "plan",
    description: "Inspect files and present a step-by-step plan before editing",
    descriptionKey: "composer.slashCommands.plan",
    icon: "plan",
    promptPrefix:
      "Before making any edits, inspect the relevant files and present a concise step-by-step implementation plan for confirmation. Task:\n",
    defaultPrompt:
      "Before making any edits, inspect the relevant files and present a concise step-by-step implementation plan for our current task.",
  },
  {
    name: "grill-me",
    description: "Interview me to clarify requirements and tradeoffs before coding",
    descriptionKey: "composer.slashCommands.grillMe",
    icon: "grill-me",
    promptPrefix:
      "Before proposing code changes, interview me with focused questions to clarify requirements, edge cases, and design tradeoffs. Topic:\n",
    defaultPrompt:
      "Interview me with focused questions to clarify requirements, edge cases, and design tradeoffs before we proceed.",
  },
  {
    name: "review",
    description: "Review current workspace git changes for bugs and regressions",
    descriptionKey: "composer.slashCommands.review",
    icon: "review",
    promptPrefix:
      "Review the current workspace git changes carefully, focusing on bugs, regressions, edge cases, and concrete improvements. Focus:\n",
    defaultPrompt:
      "Review the current workspace git changes carefully, focusing on bugs, regressions, edge cases, and concrete improvements.",
  },
  {
    name: "compact",
    description: "Compact conversation context into a concise handoff",
    descriptionKey: "composer.slashCommands.compact",
    icon: "compact",
    promptPrefix:
      "Summarize our conversation so far into a compact, high-signal handoff (goal, decisions made, files changed, and next steps). Additional note:\n",
    defaultPrompt:
      "Summarize our conversation so far into a compact, high-signal handoff (goal, decisions made, files changed, and next steps).",
  },
  {
    name: "fix",
    description: "Diagnose and fix the current error or failing check",
    descriptionKey: "composer.slashCommands.fix",
    icon: "fix",
    promptPrefix:
      "Diagnose the root cause and fix the error or failing check cleanly, then verify the fix. Details:\n",
    defaultPrompt:
      "Diagnose the root cause of the current error or failing check, fix it cleanly, and verify.",
  },
  {
    name: "browser",
    description: "Delegate live browser UI verification, interaction, and screenshot checks to a subagent",
    descriptionKey: "composer.slashCommands.browser",
    icon: "globe",
    promptPrefix:
      "Delegate this live browser verification task to a subagent whose role has the `browser` tool (for example `task`; declare `capabilities: [\"browser\"]`), passing any required local URL, profile, and acceptance criteria in the task description, then verify its returned `hostFacts` and report the result:\n",
    defaultPrompt:
      "Delegate a live browser UI verification check to a subagent whose role has the `browser` tool (for example `task`; declare `capabilities: [\"browser\"]`) for the current app, inspect console/network diagnostics and capture a verification screenshot, then report the result.",
  },
];

export const BUILTIN_ACTION_COMMANDS: readonly BuiltinActionCommandDef[] = [
  {
    name: "shake",
    description: "Trim bulky old tool results out of context without summarizing",
    descriptionKey: "composer.slashCommands.shake",
    icon: "shake",
    coreCommandId: "session.shake",
  },
  {
    name: "shake images",
    description: "Trim old images out of context without summarizing",
    descriptionKey: "composer.slashCommands.shakeImages",
    icon: "shake",
    coreCommandId: "session.shake",
  },
  {
    name: "move",
    description: "Move the current session to another working directory",
    descriptionKey: "composer.slashCommands.move",
    icon: "move",
    argumentHint: "<path>",
    coreCommandId: "session.move",
  },
  {
    name: "start",
    description: "Start work using the project's configured start prompt",
    descriptionKey: "composer.slashCommands.start",
    icon: "start",
    coreCommandId: "commands.startWork",
  },
  {
    name: "btw",
    description: "Ask a quick side-channel question without interrupting the main flow",
    descriptionKey: "composer.slashCommands.btw",
    icon: "btw",
    argumentHint: "<question>",
    coreCommandId: "session.btw",
  },
  {
    name: "unattended",
    description: "Control unattended mode (on, off, status)",
    descriptionKey: "composer.slashCommands.unattended",
    icon: "unattended",
    argumentHint: "[on|off|status]",
    coreCommandId: "unattended.status",
  },
  {
    name: "copy",
    description: "Copy the last code block or command from the assistant response",
    descriptionKey: "composer.slashCommands.copy",
    icon: "copy",
    argumentHint: "<code|cmd>",
    coreCommandId: "session.copy",
  },
  {
    name: "new",
    description: "Start a new conversation",
    descriptionKey: "composer.slashCommands.new",
    icon: "new",
    uiAction: "new",
  },
  {
    name: "diff",
    description: "Open the code review diff panel",
    descriptionKey: "composer.slashCommands.diff",
    icon: "diff",
    uiAction: "diff",
  },
  {
    name: "plan",
    description: "Toggle Plan Mode (plan first, approve before editing)",
    descriptionKey: "composer.slashCommands.plan",
    icon: "plan",
    uiAction: "plan",
  },
  {
    name: "worktree",
    description: "Toggle isolated git worktree mode",
    descriptionKey: "composer.slashCommands.worktree",
    icon: "worktree",
    uiAction: "worktree",
  },
  {
    name: "skills",
    description: "Open skills settings",
    descriptionKey: "composer.slashCommands.skills",
    icon: "skills",
    uiAction: "settings:skills",
  },
  {
    name: "mcp",
    description: "Open MCP server settings",
    descriptionKey: "composer.slashCommands.mcp",
    icon: "mcp",
    uiAction: "settings:mcp",
  },
  {
    name: "plugins",
    description: "Open plugins settings",
    descriptionKey: "composer.slashCommands.plugins",
    icon: "plugins",
    uiAction: "settings:plugins",
  },
  {
    name: "settings",
    description: "Open application settings",
    descriptionKey: "composer.slashCommands.settings",
    icon: "settings",
    uiAction: "settings:general",
  },
];

interface CustomMarkdownCommand {
  readonly name: string;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly argumentHint?: string;
  readonly template: string;
  readonly filePath: string;
}

export type SlashPromptExpansion =
  | {
      readonly matched: false;
      readonly text: string;
    }
  | {
      readonly matched: true;
      readonly kind: "prompt";
      readonly commandName: string;
      readonly expandedText: string;
      readonly originalText: string;
    }
  | {
      readonly matched: true;
      readonly kind: "action";
      readonly commandName: string;
      readonly action:
        | "compact"
        | "shake"
        | "move"
        | "start"
        | "btw"
        | "unattended"
        | "copy"
        | "plugin";
      readonly args: string;
      readonly originalText: string;
      readonly coreCommandId?: string;
    };

function expandHome(raw: string, homeDir: string): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(homeDir, raw.slice(2));
  }
  return raw;
}

function parseFrontmatterMarkdown(raw: string): {
  readonly meta: Record<string, unknown>;
  readonly body: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: raw.trim() };
  }
  try {
    const parsed = parseYaml(match[1] ?? "");
    const meta =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    return { meta, body: (match[2] ?? "").trim() };
  } catch {
    return { meta: {}, body: (match[2] ?? "").trim() };
  }
}

function collectMarkdownFiles(dir: string, prefix = ""): Array<{
  readonly relName: string;
  readonly filePath: string;
}> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: Array<{ readonly relName: string; readonly filePath: string }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nextPrefix = prefix ? `${prefix}:${entry.name}` : entry.name;
      results.push(...collectMarkdownFiles(full, nextPrefix));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const stem = entry.name.slice(0, -3).trim();
      if (!stem) continue;
      const relName = prefix ? `${prefix}:${stem}` : stem;
      results.push({ relName, filePath: full });
    }
  }
  return results;
}

function expandTemplate(template: string, args: string): string {
  const trimmedArgs = args.trim();
  if (template.includes("$ARGUMENTS")) {
    return template.replace(/\$ARGUMENTS/g, trimmedArgs).trim();
  }
  if (trimmedArgs) {
    return `${template.trim()}\n\n${trimmedArgs}`;
  }
  return template.trim();
}

export class SlashCommandRegistry {
  private readonly kernel: Kernel;
  private readonly configService?: LayeredConfigService;
  private readonly capabilities?: WorkspaceCapabilityService;
  private readonly homeDir: string;
  private readonly memoryUsage = new Map<string, CommandUsageRecord>();

  constructor(
    kernel: Kernel,
    options?: {
      readonly configService?: LayeredConfigService;
      readonly capabilities?: WorkspaceCapabilityService;
      readonly homeDir?: string;
    },
  ) {
    this.kernel = kernel;
    this.configService = options?.configService;
    this.capabilities = options?.capabilities;
    this.homeDir = options?.homeDir ?? os.homedir();
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private getConfigService(): LayeredConfigService | undefined {
    return (
      this.configService ??
      this.kernel.services.tryGet<LayeredConfigService>("config.layered")
    );
  }

  private getCapabilities(): WorkspaceCapabilityService | undefined {
    return (
      this.capabilities ??
      this.kernel.services.tryGet<WorkspaceCapabilityService>("capabilities")
    );
  }

  getStartPrompt(cwd?: string): string | undefined {
    const cfg = this.getConfigService()?.getEffectiveConfig(cwd);
    const prompt = cfg?.commands.startPrompt?.trim();
    return prompt && prompt.length > 0 ? prompt : undefined;
  }

  /**
   * Resolves the project's `commands.startSkill` into an injectable prompt
   * block containing the skill body, so start-work entrypoints follow the
   * project's workflow deterministically. Returns `undefined` when unset;
   * an unknown or disabled skill is reported via `missing`.
   */
  async getStartSkillPrompt(
    cwd?: string,
  ): Promise<{
    readonly prompt?: string;
    readonly missing?: string;
    readonly skill?: { readonly name: string; readonly description?: string };
  }> {
    const cfg = this.getConfigService()?.getEffectiveConfig(cwd);
    const name = cfg?.commands.startSkill?.trim();
    if (!name) return {};
    const caps = this.getCapabilities();
    if (!caps) return { missing: name };
    const skills = await caps.listSkills(cwd);
    const entry = skills.find((s) => s.name === name && s.enabled);
    if (!entry) return { missing: name };
    const detail = await caps.getSkillDetail({
      name,
      ...(cwd ? { cwd } : {}),
    });
    if (!detail.content) return { missing: name };
    const description = entry.description.trim();
    return {
      prompt: [
        `<skill name="${entry.name}" location="${entry.filePath}">`,
        `References are relative to ${entry.baseDir}.`,
        "",
        detail.content,
        "</skill>",
      ].join("\n"),
      skill: {
        name: entry.name,
        ...(description ? { description } : {}),
      },
    };
  }

  async recordUsage(name: string): Promise<CommandUsageRecord> {
    const normalized = name.trim().replace(/^\/+/, "").toLowerCase();
    const now = Date.now();
    const store = this.getStore();
    if (store?.commandUsage) {
      return store.commandUsage.record(normalized, now);
    }
    const prev = this.memoryUsage.get(normalized);
    const next: CommandUsageRecord = {
      name: normalized,
      count: (prev?.count ?? 0) + 1,
      lastUsedAt: now,
    };
    this.memoryUsage.set(normalized, next);
    return next;
  }

  private async getUsageMap(): Promise<Map<string, CommandUsageRecord>> {
    const store = this.getStore();
    const records = store?.commandUsage
      ? await store.commandUsage.list()
      : [...this.memoryUsage.values()];
    const map = new Map<string, CommandUsageRecord>();
    for (const r of records) {
      map.set(r.name.toLowerCase(), r);
    }
    return map;
  }

  private discoverCustomCommands(cwd?: string): CustomMarkdownCommand[] {
    const cfg = this.getConfigService()?.getEffectiveConfig(cwd);
    const dirs = cfg?.commands.dirs ?? defaultCommandsDirs();
    const resolvedDirs: string[] = [];
    const seenDirs = new Set<string>();

    // Later dirs in `commands.dirs` have lower priority; project-relative dirs
    // take precedence over global dirs when both define the same command name.
    for (const rawDir of dirs) {
      const expanded = expandHome(rawDir.trim(), this.homeDir);
      if (!expanded) continue;
      const absDir = path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : cwd
          ? path.resolve(cwd, expanded)
          : undefined;
      if (!absDir || seenDirs.has(absDir)) continue;
      seenDirs.add(absDir);
      resolvedDirs.push(absDir);
    }

    const byName = new Map<string, CustomMarkdownCommand>();
    for (const dir of resolvedDirs) {
      const files = collectMarkdownFiles(dir);
      for (const file of files) {
        let raw: string;
        try {
          raw = fs.readFileSync(file.filePath, "utf8");
        } catch {
          continue;
        }
        const { meta, body } = parseFrontmatterMarkdown(raw);
        if (!body) continue;
        const name =
          typeof meta.name === "string" && meta.name.trim().length > 0
            ? meta.name.trim().replace(/^\/+/, "")
            : file.relName;
        const key = name.toLowerCase();
        if (byName.has(key)) continue;
        const description =
          typeof meta.description === "string" && meta.description.trim().length > 0
            ? meta.description.trim()
            : body.split(/\r?\n/)[0]?.slice(0, 100) ?? name;
        const aliases = Array.isArray(meta.aliases)
          ? meta.aliases
              .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
              .map((a) => a.trim().replace(/^\/+/, ""))
          : [];
        const argumentHint =
          typeof meta.argumentHint === "string" && meta.argumentHint.trim().length > 0
            ? meta.argumentHint.trim()
            : undefined;
        byName.set(key, {
          name,
          description,
          aliases,
          ...(argumentHint ? { argumentHint } : {}),
          template: body,
          filePath: file.filePath,
        });
      }
    }

    return [...byName.values()];
  }

  private getPluginContributions(): SlashCommandContribution[] {
    const raw = this.kernel.contributions.getAll<unknown>(
      SLASH_COMMAND_CONTRIBUTION_POINT,
    );
    const valid: SlashCommandContribution[] = [];
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const c = item as Partial<SlashCommandContribution>;
      if (
        typeof c.name === "string" &&
        c.name.trim().length > 0 &&
        (c.kind === "prompt" || c.kind === "action" || c.kind === "skill") &&
        typeof c.description === "string"
      ) {
        valid.push(c as SlashCommandContribution);
      }
    }
    return valid;
  }

  /**
   * Lists all available slash commands (built-in prompt & action commands,
   * custom Markdown commands from `commands.dirs`, skills, and plugin commands)
   * enriched with usage statistics and sorted according to `commands.sortByUsage`.
   */
  async list(cwd?: string): Promise<readonly SlashCommandEntry[]> {
    const usageMap = await this.getUsageMap();
    const cfg = this.getConfigService()?.getEffectiveConfig(cwd);
    const sortByUsage = cfg?.commands.sortByUsage ?? true;

    const entries: SlashCommandEntry[] = [];
    const seen = new Set<string>();

    const withUsage = (
      entry: Omit<SlashCommandEntry, "usageCount" | "lastUsedAt">,
    ): SlashCommandEntry => {
      const u = usageMap.get(entry.name.toLowerCase());
      return {
        ...entry,
        usageCount: u?.count ?? 0,
        ...(u?.lastUsedAt ? { lastUsedAt: u.lastUsedAt } : {}),
      };
    };

    // 1. Custom Markdown commands (highest precedence so projects can override built-ins)
    for (const custom of this.discoverCustomCommands(cwd)) {
      const key = custom.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(
        withUsage({
          name: custom.name,
          kind: "prompt",
          source: "custom",
          description: custom.description,
          ...(custom.aliases.length > 0 ? { aliases: custom.aliases } : {}),
          ...(custom.argumentHint ? { argumentHint: custom.argumentHint } : {}),
          filePath: custom.filePath,
        }),
      );
    }

    // 2. Built-in prompt commands
    for (const builtin of BUILTIN_PROMPT_COMMANDS) {
      const key = builtin.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(
        withUsage({
          name: builtin.name,
          kind: "prompt",
          source: "builtin",
          description: builtin.description,
          descriptionKey: builtin.descriptionKey,
          icon: builtin.icon,
        }),
      );
    }

    // 3. Built-in action commands
    for (const action of BUILTIN_ACTION_COMMANDS) {
      const key = action.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(
        withUsage({
          name: action.name,
          kind: "action",
          source: "builtin",
          description: action.description,
          descriptionKey: action.descriptionKey,
          icon: action.icon,
          ...(action.argumentHint ? { argumentHint: action.argumentHint } : {}),
          ...(action.coreCommandId ? { coreCommandId: action.coreCommandId } : {}),
          ...(action.uiAction ? { uiAction: action.uiAction } : {}),
        }),
      );
    }

    // 4. Plugin-contributed slash commands
    for (const contrib of this.getPluginContributions()) {
      const cleanName = contrib.name.trim().replace(/^\/+/, "");
      const key = cleanName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(
        withUsage({
          name: cleanName,
          kind: contrib.kind,
          source: "plugin",
          description: contrib.description,
          ...(contrib.icon ? { icon: contrib.icon } : {}),
          ...(contrib.aliases ? { aliases: contrib.aliases } : {}),
          ...(contrib.argumentHint ? { argumentHint: contrib.argumentHint } : {}),
          ...(contrib.coreCommandId ? { coreCommandId: contrib.coreCommandId } : {}),
          ...(contrib.pluginId ? { pluginId: contrib.pluginId } : {}),
        }),
      );
    }

    // 5. Enabled skills from WorkspaceCapabilityService
    const caps = this.getCapabilities();
    if (caps && cwd) {
      try {
        const skills = await caps.listSkills(cwd);
        for (const skill of skills) {
          if (!skill.enabled) continue;
          const key = skill.name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          entries.push(
            withUsage({
              name: skill.name,
              kind: "skill",
              source: "skill",
              description: skill.description || skill.name,
              ...(skill.filePath ? { filePath: skill.filePath } : {}),
            }),
          );
        }
      } catch {
        // Best-effort skill discovery
      }
    }

    if (sortByUsage) {
      const indexOrder = new Map<string, number>();
      entries.forEach((e, idx) => {
        indexOrder.set(e.name.toLowerCase(), idx);
      });
      entries.sort((a, b) => {
        if (b.usageCount !== a.usageCount) {
          return b.usageCount - a.usageCount;
        }
        const aLast = a.lastUsedAt ?? 0;
        const bLast = b.lastUsedAt ?? 0;
        if (bLast !== aLast) {
          return bLast - aLast;
        }
        return (
          (indexOrder.get(a.name.toLowerCase()) ?? 0) -
          (indexOrder.get(b.name.toLowerCase()) ?? 0)
        );
      });
    }

    return entries;
  }

  /**
   * Expands a raw user prompt if it begins with a registered slash command
   * (e.g. `/review`, `/plan ...`, `/shake images`, `/move /path`, or a custom
   * Markdown command). Used identically by CLI `mira session prompt` and Desktop UI.
   */
  expandSlashPrompt(rawText: string, cwd?: string): SlashPromptExpansion {
    const trimmed = rawText.trim();
    if (!trimmed.startsWith("/")) {
      return { matched: false, text: rawText };
    }

    // 1. Multi-word & built-in action commands handled natively by Core
    if (trimmed === "/shake") {
      return {
        matched: true,
        kind: "action",
        commandName: "shake",
        action: "shake",
        args: "all",
        originalText: rawText,
      };
    }
    if (trimmed === "/shake images" || trimmed === "/shake --images") {
      return {
        matched: true,
        kind: "action",
        commandName: "shake images",
        action: "shake",
        args: "images",
        originalText: rawText,
      };
    }
    if (trimmed === "/compact" || /^\/compact[\s\n]/.test(trimmed)) {
      const rest = trimmed.slice("/compact".length).trim();
      return {
        matched: true,
        kind: "action",
        commandName: "compact",
        action: "compact",
        args: rest,
        originalText: rawText,
      };
    }
    if (trimmed === "/move" || /^\/move[\s\n]/.test(trimmed)) {
      const rest = trimmed.slice("/move".length).trim();
      return {
        matched: true,
        kind: "action",
        commandName: "move",
        action: "move",
        args: rest,
        originalText: rawText,
      };
    }
    if (trimmed === "/start" || /^\/start[\s\n]/.test(trimmed)) {
      const rest = trimmed.slice("/start".length).trim();
      return {
        matched: true,
        kind: "action",
        commandName: "start",
        action: "start",
        args: rest,
        originalText: rawText,
      };
    }
    if (trimmed === "/btw" || /^\/btw[\s\n]/.test(trimmed)) {
      const rest = trimmed.slice("/btw".length).trim();
      return {
        matched: true,
        kind: "action",
        commandName: "btw",
        action: "btw",
        args: rest,
        originalText: rawText,
      };
    }
    if (trimmed === "/unattended" || /^\/unattended[\s\n]/.test(trimmed)) {
      const rest = trimmed.slice("/unattended".length).trim();
      return {
        matched: true,
        kind: "action",
        commandName: "unattended",
        action: "unattended",
        args: rest,
        originalText: rawText,
      };
    }
    if (trimmed === "/copy" || /^\/copy[\s\n]/.test(trimmed)) {
      const rest = trimmed.slice("/copy".length).trim();
      return {
        matched: true,
        kind: "action",
        commandName: "copy",
        action: "copy",
        args: rest,
        originalText: rawText,
      };
    }

    // Extract first token `/cmdName` and remaining args
    const match = trimmed.match(/^\/([^\s\n]+)(?:[\s\n]+([\s\S]*))?$/);
    if (!match) {
      return { matched: false, text: rawText };
    }
    const token = match[1]!.toLowerCase();
    const rest = (match[2] ?? "").trim();

    // 2. Custom Markdown commands (highest precedence)
    const customs = this.discoverCustomCommands(cwd);
    const matchedCustom = customs.find(
      (c) =>
        c.name.toLowerCase() === token ||
        c.aliases.some((a) => a.toLowerCase() === token),
    );
    if (matchedCustom) {
      return {
        matched: true,
        kind: "prompt",
        commandName: matchedCustom.name,
        expandedText: expandTemplate(matchedCustom.template, rest),
        originalText: rawText,
      };
    }

    // 3. Built-in prompt commands
    const matchedBuiltin = BUILTIN_PROMPT_COMMANDS.find(
      (c) => c.name.toLowerCase() === token,
    );
    if (matchedBuiltin) {
      const expandedText = rest
        ? `${matchedBuiltin.promptPrefix}${rest}`
        : matchedBuiltin.defaultPrompt;
      return {
        matched: true,
        kind: "prompt",
        commandName: matchedBuiltin.name,
        expandedText,
        originalText: rawText,
      };
    }

    // 4. Plugin-contributed prompt & action commands
    const plugins = this.getPluginContributions();
    const matchedPlugin = plugins.find(
      (p) =>
        (p.name.trim().replace(/^\/+/, "").toLowerCase() === token ||
          (p.aliases ?? []).some(
            (a) => a.trim().replace(/^\/+/, "").toLowerCase() === token,
          )),
    );
    if (matchedPlugin?.kind === "prompt" && matchedPlugin.promptTemplate) {
      return {
        matched: true,
        kind: "prompt",
        commandName: matchedPlugin.name.trim().replace(/^\/+/, ""),
        expandedText: expandTemplate(matchedPlugin.promptTemplate, rest),
        originalText: rawText,
      };
    }
    if (matchedPlugin?.kind === "action") {
      return {
        matched: true,
        kind: "action",
        commandName: matchedPlugin.name.trim().replace(/^\/+/, ""),
        action: "plugin",
        args: rest,
        originalText: rawText,
        ...(matchedPlugin.coreCommandId
          ? { coreCommandId: matchedPlugin.coreCommandId }
          : {}),
      };
    }

    return { matched: false, text: rawText };
  }
}
