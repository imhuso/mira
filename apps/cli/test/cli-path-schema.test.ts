import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretService, InMemorySecretBackend } from "@mira/app";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import type { CommandMetadata, JsonSchema } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { parseCommandArgs, startCore } from "../src/index.ts";

const DECLARED_PATH_FORMATS = new Set([
  "local-path",
  "local-path-or-id",
  "repo-relative-path",
  "non-local-path",
]);

function createStubRuntime(): AgentRuntime {
  return {
    id: "stub",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: false,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(): Promise<RuntimeSession> {
      return {
        ref: { runtimeId: "stub", sessionId: "schema-test-1" },
        async *prompt(input) {
          yield { type: "text.delta", text: `echo:${input.text}` };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [{ id: "stub-1", name: "Stub 1", provider: "stub" }];
    },
    supportedApis() {
      return [];
    },
  };
}

function collectUndeclaredPathParams(
  commandId: string,
  schema: JsonSchema | undefined,
  prefix: string,
  out: string[],
): void {
  if (!schema) return;
  if (schema.properties) {
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      const propPath = prefix ? `${prefix}.${key}` : key;
      if (
        (key === "cwd" || key.endsWith("Path") || key.endsWith("Dir")) &&
        propSchema.type === "string"
      ) {
        if (!propSchema.format || !DECLARED_PATH_FORMATS.has(propSchema.format)) {
          out.push(`${commandId}:${propPath} (format=${String(propSchema.format ?? "undefined")})`);
        }
      }
      collectUndeclaredPathParams(commandId, propSchema, propPath, out);
    }
  }
  if (schema.items) {
    collectUndeclaredPathParams(commandId, schema.items, `${prefix}[]`, out);
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    collectUndeclaredPathParams(commandId, schema.additionalProperties, `${prefix}.*`, out);
  }
}

describe("CLI command inputSchema path format declarations", () => {
  it("declares path semantics on every cwd/*Path/*Dir parameter and preserves all legacy local-path commands", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "mira-path-schema-"));
    const core = await startCore({
      miraConfigPath: join(tmp, "config.yml"),
      runFilePath: false,
      runtime: createStubRuntime(),
      secrets: createSecretService({ backend: new InMemorySecretBackend() }),
    });
    try {
      const commands = (await core.router.dispatch("commands.list", {})) as CommandMetadata[];
      expect(commands.length).toBeGreaterThan(100);

      // 1. Every string property named `cwd` or ending in `Path`/`Dir` must declare
      //    either a local-path semantic or an explicit non-local opt-out.
      const undeclared: string[] = [];
      for (const cmd of commands) {
        collectUndeclaredPathParams(cmd.id, cmd.inputSchema, "", undeclared);
      }
      expect(undeclared).toEqual([]);

      // Commands the palette runs on a single Enter must ask first when they are hard to undo,
      // lower protection or widen access.
      // Adding one here means checking what it does with an empty payload.
      expect(commands.filter((c) => c.destructive).map((c) => c.id)).toEqual([
        "agents.killAll",
        "agents.stopAll",
        "automation.pauseAll",
        "automation.prune",
        "browser.close",
        "cli.uninstall",
        "daemon.restart",
        "daemon.rollback",
        "daemon.uninstall",
        "db.compact",
        "git.worktree.prune",
        "github.app.clear",
        "github.policy.reset",
        "github.start-auto",
        "github.start-batch",
        "notification.clearLog",
        "plugin.update",
        "privacy.model.remove",
        "privacy.record.clear",
        "remote.disable",
        "remote.enable",
        "remoteControl.confirmSensitivePr",
        "remoteControl.releaseChannel",
        "remoteControl.stopIntake",
        "runtime.restart",
        "session.clean",
        "shortcut.reset",
        "team.import",
        "team.plan.clear",
        "team.profile.reset",
        "team.rigor.raise",
        "unattended.on",
        "update.install",
        "update.switchNow",
        "workspace.setDefaultOpenApp",
      ]);

      // 2. Regression check: every command/parameter previously covered by
      //    ALWAYS_LOCAL_PATH_PARAMS / COMMAND_LOCAL_PATH_PARAMS / COMMAND_MAYBE_PATH_PARAMS / scope.cwd
      //    still declares the expected format and resolves relative paths via parseCommandArgs.
      const byId = new Map(commands.map((c) => [c.id, c]));
      const baseCwd = "/Users/alice/Workspace/github.com/acme/demo";

      const expectedLocalPath: Array<[string, string]> = [
        ["workspace.add", "path"],
        ["workspace.open", "path"],
        ["workspace.files", "cwd"],
        ["workspace.readFile", "cwd"],
        ["runtime.path.set", "path"],
        ["prompt.history.import", "path"],
        ["plugin.reload", "dir"],
        ["plugin.scaffold", "dir"],
        ["hook.skip.add", "repo"],
        ["hook.skip.list", "repo"],
        ["hook.skip.remove", "repo"],
        ["github.claim.acquire", "worktree"],
        ["github.claim.handover", "worktree"],
        ["daemon.upgrade", "from"],
        ["change.gate.evaluate", "file"],
        ["agents.isolation", "target"],
        ["automation.list", "project"],
        ["git.worktree.prune", "project"],
        ["git.worktree.config.set", "worktreeDir"],
        ["mcp.add", "serverCwd"],
        ["skill.import", "sourcePath"],
        ["github.app.set", "privateKeyFile"],
        ["session.clean", "projectCwd"],
        ["session.reorder", "projectCwd"],
        ["session.update", "projectCwd"],
        ["ui.page.render", "workspaceCwd"],
        ["ui.page.action", "workspaceCwd"],
        ["ui.content.resolveEntity", "workspaceCwd"],
        ["ui.content.renderFence", "workspaceCwd"],
        ["briefing.resolve", "repoRoot"],
        ["unattended.log", "repoRoot"],
        ["unattended.blockers", "repoRoot"],
        ["unattended.decisions", "repoRoot"],
        ["unattended.incidents", "repoRoot"],
        ["unattended.resolve", "repoRoot"],
        ["unattended.resolve-batch", "repoRoot"],
        ["unattended.report", "repoRoot"],
        ["unattended.resume", "repoRoot"],
      ];

      for (const [cmdId, paramName] of expectedLocalPath) {
        const cmd = byId.get(cmdId);
        expect(cmd, `command ${cmdId} should be registered`).toBeDefined();
        const prop = cmd?.inputSchema?.properties?.[paramName];
        expect(prop?.format, `${cmdId}.${paramName} should declare format: "local-path"`).toBe(
          "local-path",
        );

        const extraArgs: string[] = [];
        for (const reqKey of cmd!.inputSchema?.required ?? []) {
          if (reqKey === paramName) continue;
          const reqType = cmd!.inputSchema?.properties?.[reqKey]?.type;
          if (reqType === "integer" || reqType === "number") {
            extraArgs.push(`--${reqKey}`, "1");
          } else if (reqType === "boolean") {
            extraArgs.push(`--${reqKey}`);
          } else {
            extraArgs.push(`--${reqKey}`, "dummy");
          }
        }
        const parsed = parseCommandArgs(cmd!, [`--${paramName}`, "../sibling-repo", ...extraArgs], {
          cwd: baseCwd,
        });
        expect(parsed.params[paramName], `${cmdId}.${paramName} should resolve relative path`).toBe(
          "/Users/alice/Workspace/github.com/acme/sibling-repo",
        );
      }

      // Nested scope.cwd on automation commands
      for (const cmdId of [
        "automation.requestCommandApproval",
        "automation.create",
        "automation.update",
      ]) {
        const cmd = byId.get(cmdId);
        expect(cmd, `command ${cmdId} should be registered`).toBeDefined();
        const scopeCwdProp = cmd?.inputSchema?.properties?.scope?.properties?.cwd;
        expect(scopeCwdProp?.format, `${cmdId}.scope.cwd should declare format: "local-path"`).toBe(
          "local-path",
        );
        const extraArgs: string[] = [];
        for (const reqKey of cmd!.inputSchema?.required ?? []) {
          if (reqKey === "scope") continue;
          const reqType = cmd!.inputSchema?.properties?.[reqKey]?.type;
          if (reqType === "object") {
            extraArgs.push(`--${reqKey}`, "{}");
          } else if (reqType === "integer" || reqType === "number") {
            extraArgs.push(`--${reqKey}`, "1");
          } else {
            extraArgs.push(`--${reqKey}`, "dummy");
          }
        }
        const parsed = parseCommandArgs(
          cmd!,
          ["--scope", '{"kind":"project","cwd":"../sibling-repo"}', ...extraArgs],
          { cwd: baseCwd },
        );
        expect(parsed.params.scope).toEqual({
          kind: "project",
          cwd: "/Users/alice/Workspace/github.com/acme/sibling-repo",
        });
      }

      // local-path-or-id commands
      for (const cmdId of [
        "workspace.remove",
        "workspace.rename",
        "workspace.pin",
        "workspace.cleanupPreview",
      ]) {
        const cmd = byId.get(cmdId);
        expect(cmd, `command ${cmdId} should be registered`).toBeDefined();
        expect(cmd?.inputSchema?.properties?.target?.format).toBe("local-path-or-id");
        const extraArgs = cmdId === "workspace.rename" ? ["--name", "new-name"] : [];
        expect(parseCommandArgs(cmd!, ["ws_123", ...extraArgs], { cwd: baseCwd }).params.target).toBe("ws_123");
        expect(parseCommandArgs(cmd!, ["../sibling-repo", ...extraArgs], { cwd: baseCwd }).params.target).toBe(
          "/Users/alice/Workspace/github.com/acme/sibling-repo",
        );
      }

      // Repo-relative / non-local parameters must remain untouched
      const readFileCmd = byId.get("workspace.readFile")!;
      expect(
        parseCommandArgs(readFileCmd, ["../sibling-repo", "src/index.ts"], { cwd: baseCwd }).params,
      ).toEqual({
        cwd: "/Users/alice/Workspace/github.com/acme/sibling-repo",
        path: "src/index.ts",
      });

      const rulesAddDirCmd = byId.get("rules.addDir")!;
      expect(
        parseCommandArgs(rulesAddDirCmd, [".cursor/rules", "--cwd", "../sibling-repo"], { cwd: baseCwd })
          .params,
      ).toEqual({
        dir: ".cursor/rules",
        cwd: "/Users/alice/Workspace/github.com/acme/sibling-repo",
      });
    } finally {
      await core.dispose();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
