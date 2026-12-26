import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import {
  HOOK_EXTENSION_POINT,
  type HookFailMode,
  type HookHandler,
  type HookInvocation,
  type HookPhase,
  type HookVerdict,
} from "@mira/tool-api";
import {
  BUILTIN_DANGER_FLOOR_RULES,
  type DangerFloorRule,
  type LayeredConfigService,
} from "./config/index.ts";
import { createEncodingGuardHook } from "./encoding-guard.ts";
import { prepareShellInput, shellAnalysis } from "./powershell-analysis.ts";
import { isEnglishUiLanguage, type MiraConfigStore } from "./mira-config.ts";
import { resolveMainRepoRoot } from "./unattended-service.ts";

export {
  HOOK_EXTENSION_POINT,
  type HookFailMode,
  type HookHandler,
  type HookInvocation,
  type HookPhase,
  type HookVerdict,
};
export const DEFAULT_HOOK_TIMEOUT_MS = 250;

class HookTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(hookId: string, timeoutMs: number) {
    super(`Hook "${hookId}" timed out after ${timeoutMs}ms`);
    this.name = "HookTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

function formatHookTimeoutSeconds(timeoutMs: number): string {
  if (timeoutMs % 1000 === 0) return String(timeoutMs / 1000);
  return String(Number((timeoutMs / 1000).toFixed(2)));
}

export interface HookMetricsSnapshot {
  readonly id: string;
  readonly label: string;
  readonly phase: HookPhase;
  readonly failMode: HookFailMode;
  readonly calls: number;
  readonly blocks: number;
  readonly failures: number;
  readonly totalDurationMs: number;
  readonly lastError?: string;
}

export interface DangerFloorSkipEntry {
  readonly repo: string;
  readonly ruleIds: readonly string[];
}

interface CompiledDangerRule {
  readonly id: string;
  readonly re: RegExp;
  readonly label: string;
  readonly builtin: boolean;
  readonly severity: "high" | "critical";
}

const BUILTIN_DANGEROUS_COMMAND_PATTERNS: readonly CompiledDangerRule[] = [
  {
    id: "builtin.rm-root",
    re: /\brm\b[^;&|\n]*(?:-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*|-[a-z]*r[a-z]*\s+-[a-z]*f[a-z]*|-[a-z]*f[a-z]*\s+-[a-z]*r[a-z]*|--recursive[^;&|\n]*--force|--force[^;&|\n]*--recursive)\s+(?:--\s+)?["']?(?:\/\*?|~(?:\/\*?)?|\$\{?HOME\}?(?:\/\*?)?|\*)["']?(?=\s|$|[;&|)])/i,
    label: "recursive force delete of root/home/wildcard",
    builtin: true,
    severity: "critical",
  },
  {
    id: "builtin.mkfs",
    re: /\bmkfs(\.[a-z0-9]+)?\b/i,
    label: "filesystem format (mkfs)",
    builtin: true,
    severity: "critical",
  },
  {
    id: "builtin.dd-disk",
    re: /\bdd\b[^;&|]*\bof=\/dev\/(disk|sd|nvme|hd)/i,
    label: "raw disk overwrite (dd)",
    builtin: true,
    severity: "critical",
  },
  {
    id: "builtin.fork-bomb",
    re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    label: "fork bomb",
    builtin: true,
    severity: "critical",
  },
  {
    id: "builtin.git-force-push-main",
    re: /\bgit(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree)(?:=|\s+)\S+))*\s+push\b[^;&|\n]*(?:(?:--force(?!-with-lease)|-f)\b[^;&|\n]*\b(main|master)\b|\+(?:refs\/heads\/)?(main|master)\b|\+[^\s:]+:(?:refs\/heads\/)?(main|master)\b)/i,
    label: "force push to main/master",
    builtin: true,
    severity: "critical",
  },
];

function compileDangerRule(rule: DangerFloorRule, builtin: boolean): CompiledDangerRule | null {
  try {
    return {
      id: rule.id,
      re: new RegExp(rule.pattern, "i"),
      label: rule.reason ?? rule.id,
      builtin,
      severity: rule.severity ?? "high",
    };
  } catch {
    return null;
  }
}

export const BUILTIN_DANGER_FLOOR_HOOK: HookHandler = {
  id: "core.danger-floor",
  label: "Danger Floor Guard",
  phase: "tool.before",
  failMode: "closed",
  timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
  run(input: HookInvocation): HookVerdict {
    const cmd =
      input.command ??
      (typeof input.args?.command === "string" ? input.args.command : undefined);
    if (!cmd) return { allow: true };
    const analyzed = shellAnalysis(cmd).text;
    for (const rule of BUILTIN_DANGEROUS_COMMAND_PATTERNS) {
      if (rule.re.test(cmd) || (analyzed !== cmd && rule.re.test(analyzed))) {
        return {
          allow: false,
          ruleId: rule.id,
          reason: `Blocked by danger-floor guard [${rule.id}]: ${rule.label}`,
        };
      }
    }
    return { allow: true };
  },
};

interface MutableHookMetrics {
  calls: number;
  blocks: number;
  failures: number;
  totalDurationMs: number;
  lastError?: string;
}

export class HookService {
  private readonly kernel: Kernel;
  private readonly metrics = new Map<string, MutableHookMetrics>();
  private readonly fallbackSkipMap = new Map<string, Set<string>>();

  private readonly encodingGuardHook: HookHandler;

  constructor(kernel: Kernel) {
    this.kernel = kernel;
    this.encodingGuardHook = createEncodingGuardHook({ isEnglish: () => this.isEnglish() });
  }

  private getConfigService(): LayeredConfigService | undefined {
    return this.kernel.services.tryGet<LayeredConfigService>("config.layered");
  }

  private normalizeRepoKey(repoPath: string): string {
    return resolveMainRepoRoot(repoPath);
  }

  /**
   * Returns all effective danger-floor rules for `cwd`:
   * Built-in patterns + `BUILTIN_DANGER_FLOOR_RULES` + layered config rules
   * (compat `~/.omp/agent/danger-floor.yml` + global + project/local append-only).
   */
  getEffectiveDangerFloorRules(cwd?: string): readonly CompiledDangerRule[] {
    const out: CompiledDangerRule[] = [...BUILTIN_DANGEROUS_COMMAND_PATTERNS];
    const seen = new Set(out.map((r) => r.id));

    const builtinIds = new Set(BUILTIN_DANGER_FLOOR_RULES.map((r) => r.id));
    for (const rule of BUILTIN_DANGER_FLOOR_RULES) {
      if (seen.has(rule.id)) continue;
      const compiled = compileDangerRule(rule, true);
      if (compiled) {
        seen.add(compiled.id);
        out.push(compiled);
      }
    }

    const cfgSvc = this.getConfigService();
    if (cfgSvc) {
      const effective = cfgSvc.getEffectiveConfig(cwd);
      const configuredRules = effective.hooks.dangerFloor.rules ?? [];
      for (const rule of configuredRules) {
        if (seen.has(rule.id)) continue;
        const compiled = compileDangerRule(rule, builtinIds.has(rule.id));
        if (compiled) {
          seen.add(compiled.id);
          out.push(compiled);
        }
      }
    }

    return out;
  }

  listDangerFloorRules(cwd?: string): readonly {
    readonly id: string;
    readonly pattern: string;
    readonly label: string;
    readonly builtin: boolean;
    readonly severity: "high" | "critical";
    readonly skipped: boolean;
  }[] {
    const skippedSet = cwd ? this.getSkippedRuleIdsForRepo(cwd) : new Set<string>();
    return this.getEffectiveDangerFloorRules(cwd).map((r) => ({
      id: r.id,
      pattern: r.re.source,
      label: r.label,
      builtin: r.builtin,
      severity: r.severity,
      skipped: skippedSet.has(r.id),
    }));
  }

  private readSkipRecord(): Record<string, string[]> {
    const cfgSvc = this.getConfigService();
    if (cfgSvc) {
      const effective = cfgSvc.getEffectiveConfig();
      const raw = effective.hooks.dangerFloor.skip ?? {};
      const out: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (Array.isArray(v)) {
          out[k] = v.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
        }
      }
      return out;
    }
    const out: Record<string, string[]> = {};
    for (const [k, set] of this.fallbackSkipMap) {
      out[k] = [...set];
    }
    return out;
  }

  private getSkippedRuleIdsForRepo(cwd: string): Set<string> {
    const record = this.readSkipRecord();
    const out = new Set<string>();
    if (Object.keys(record).length === 0) {
      return out;
    }
    const repoRoot = this.normalizeRepoKey(cwd);
    const resolvedCwd = path.resolve(cwd);
    for (const key of [repoRoot, resolvedCwd, cwd]) {
      const list = record[key];
      if (list) {
        for (const id of list) out.add(id);
      }
    }
    return out;
  }

  listSkipRules(repo?: string): readonly DangerFloorSkipEntry[] {
    const record = this.readSkipRecord();
    if (repo) {
      const key = this.normalizeRepoKey(repo);
      const ids = [...this.getSkippedRuleIdsForRepo(repo)];
      return ids.length > 0 ? [{ repo: key, ruleIds: ids }] : [];
    }
    return Object.entries(record)
      .filter(([, ruleIds]) => ruleIds.length > 0)
      .map(([r, ruleIds]) => ({ repo: r, ruleIds: [...ruleIds] }))
      .sort((a, b) => a.repo.localeCompare(b.repo));
  }

  addSkipRule(ruleId: string, repo: string): DangerFloorSkipEntry {
    const trimmedRule = ruleId.trim();
    const repoKey = this.normalizeRepoKey(repo);
    const cfgSvc = this.getConfigService();
    if (cfgSvc) {
      const current = this.readSkipRecord();
      const existing = new Set(current[repoKey] ?? []);
      existing.add(trimmedRule);
      const next = { ...current, [repoKey]: [...existing] };
      cfgSvc.set("hooks.dangerFloor.skip", next, { scope: "global" });
      return { repo: repoKey, ruleIds: [...existing] };
    }
    let set = this.fallbackSkipMap.get(repoKey);
    if (!set) {
      set = new Set<string>();
      this.fallbackSkipMap.set(repoKey, set);
    }
    set.add(trimmedRule);
    return { repo: repoKey, ruleIds: [...set] };
  }

  removeSkipRule(ruleId: string, repo: string): {
    readonly removed: boolean;
    readonly repo: string;
    readonly ruleIds: readonly string[];
  } {
    const trimmedRule = ruleId.trim();
    const repoKey = this.normalizeRepoKey(repo);
    const cfgSvc = this.getConfigService();
    if (cfgSvc) {
      const current = this.readSkipRecord();
      const existing = new Set(current[repoKey] ?? []);
      const removed = existing.delete(trimmedRule);
      const next = { ...current };
      if (existing.size === 0) {
        delete next[repoKey];
      } else {
        next[repoKey] = [...existing];
      }
      if (removed) {
        cfgSvc.set("hooks.dangerFloor.skip", next, { scope: "global" });
      }
      return { removed, repo: repoKey, ruleIds: [...existing] };
    }
    const set = this.fallbackSkipMap.get(repoKey);
    const removed = set ? set.delete(trimmedRule) : false;
    return { removed, repo: repoKey, ruleIds: set ? [...set] : [] };
  }

  private createDynamicDangerFloorHook(): HookHandler {
    return {
      id: BUILTIN_DANGER_FLOOR_HOOK.id,
      label: BUILTIN_DANGER_FLOOR_HOOK.label,
      phase: "tool.before",
      failMode: "closed",
      timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
      run: (input: HookInvocation): HookVerdict => {
        const cmd =
          input.command ??
          (typeof input.args?.command === "string" ? input.args.command : undefined);
        if (!cmd) return { allow: true };
        const skipped = input.cwd
          ? this.getSkippedRuleIdsForRepo(input.cwd)
          : new Set<string>();
        const rules = this.getEffectiveDangerFloorRules(input.cwd);
        for (const rule of rules) {
          if (skipped.has(rule.id)) continue;
          if (rule.re.test(cmd)) {
            const isEn = this.isEnglish();
            return {
              allow: false,
              ruleId: rule.id,
              reason: isEn
                ? `Blocked by danger-floor guard [${rule.id}]: ${rule.label}`
                : `危险操作护栏已拦截 [${rule.id}]：${rule.label}`,
            };
          }
        }
        return { allow: true };
      },
    };
  }

  private getHandlers(phase?: HookPhase): readonly HookHandler[] {
    const contributed =
      this.kernel.contributions.getAll<HookHandler>(HOOK_EXTENSION_POINT);
    const all: HookHandler[] = [
      this.createDynamicDangerFloorHook(),
      this.encodingGuardHook,
      ...contributed,
    ];
    return phase ? all.filter((h) => h.phase === phase) : all;
  }

  private ensureMetrics(id: string): MutableHookMetrics {
    let m = this.metrics.get(id);
    if (!m) {
      m = { calls: 0, blocks: 0, failures: 0, totalDurationMs: 0 };
      this.metrics.set(id, m);
    }
    return m;
  }

  listHooks(): readonly HookMetricsSnapshot[] {
    return this.getHandlers().map((h) => {
      const m = this.metrics.get(h.id);
      return {
        id: h.id,
        label: h.label ?? h.id,
        phase: h.phase,
        failMode: h.failMode ?? "open",
        calls: m?.calls ?? 0,
        blocks: m?.blocks ?? 0,
        failures: m?.failures ?? 0,
        totalDurationMs: m?.totalDurationMs ?? 0,
        ...(m?.lastError ? { lastError: m.lastError } : {}),
      };
    });
  }

  async evaluate(
    input: HookInvocation,
  ): Promise<{
    readonly allow: boolean;
    readonly blockedBy?: string;
    readonly ruleId?: string;
    readonly reason?: string;
  }> {
    const preparing = prepareShellInput(input.args, input.command);
    if (preparing) await preparing;
    const handlers = this.getHandlers(input.phase);
    for (const handler of handlers) {
      const m = this.ensureMetrics(handler.id);
      const timeoutMs = handler.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
      const failMode = handler.failMode ?? "open";
      const started = Date.now();
      m.calls += 1;

      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const verdict = await Promise.race([
          Promise.resolve(handler.run(input)),
          new Promise<never>((_res, rej) => {
            timer = setTimeout(
              () => rej(new HookTimeoutError(handler.id, timeoutMs)),
              timeoutMs,
            );
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        m.totalDurationMs += Date.now() - started;

        if (!verdict.allow) {
          m.blocks += 1;
          const isEn = this.isEnglish();
          return {
            allow: false,
            blockedBy: handler.id,
            ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
            reason:
              verdict.reason ??
              (isEn
                ? `Blocked by hook "${handler.id}"`
                : `已被钩子「${handler.id}」拦截`),
          };
        }
      } catch (err) {
        m.totalDurationMs += Date.now() - started;
        m.failures += 1;
        const msg = err instanceof Error ? err.message : String(err);
        m.lastError = msg;
        if (failMode === "closed") {
          m.blocks += 1;
          const isEn = this.isEnglish();
          const hookDisplayName = handler.label ?? handler.id;
          if (err instanceof HookTimeoutError) {
            const seconds = formatHookTimeoutSeconds(err.timeoutMs);
            return {
              allow: false,
              blockedBy: handler.id,
              reason: isEn
                ? `Safety guard "${hookDisplayName}" timed out after ${seconds}s and blocked this call by fail-closed policy. Try again later, narrow the Issue/PR numbers referenced in this task description, or run \`mira hook list\` to inspect hook status.`
                : `安全守卫「${hookDisplayName}」执行超时（耗时 ${seconds} 秒），已按安全策略拦截本次操作。可稍后重试，或缩小本次任务说明中引用的 Issue/PR 编号范围；也可运行 \`mira hook list\` 查看钩子状态。`,
            };
          }
          return {
            allow: false,
            blockedBy: handler.id,
            reason: isEn
              ? `Fail-closed hook "${hookDisplayName}" failed: ${msg}`
              : `强拦截钩子「${hookDisplayName}」执行失败：${msg}`,
          };
        }
      }
    }
    return { allow: true };
  }

  private isEnglish(): boolean {
    const store = this.kernel.services.tryGet<MiraConfigStore>("mira.config.store");
    return isEnglishUiLanguage(store?.read().language);
  }
}
