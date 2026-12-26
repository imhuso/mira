import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { McpCard, sortMcpServers } from "../src/components/capabilities/McpCard.tsx";
import { McpDetailView } from "../src/components/capabilities/McpDetailView.tsx";
import { setCachedMcpProbeResult } from "../src/components/capabilities/mcp-probe-cache.ts";
import {
  isProjectOwnedSkill,
  SkillCard,
} from "../src/components/capabilities/SkillCard.tsx";
import { PathPicker } from "../src/components/ui/path-picker.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import type { McpServerItem, SkillItem } from "../src/lib/capabilities-client.ts";
import { useProjectSettingsStore } from "../src/store/project-settings-store.ts";

describe("PathPicker component", () => {
  it("renders a native button picker without any raw text <input>", () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PathPicker, {
          kind: "folder",
          value: "/Users/me/workspace/mira",
          placeholder: "~/.mira/worktrees",
          onChange: vi.fn(),
          onReset: vi.fn(),
        }),
      ),
    );
    expect(html).not.toContain("<input");
    expect(html).toContain("~/workspace/mira");
  });
});

describe("McpCard & SkillCard scope presentation", () => {
  const inheritedDisabledMcp: McpServerItem = {
    name: "postgres",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-postgres"],
    source: "global",
    enabled: false,
    disabledBy: "local",
    trustState: "not_required",
  };

  const projectSharedMcp: McpServerItem = {
    name: "playwright",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    source: "project",
    enabled: true,
    trustState: "trusted",
  };

  it("distinguishes team-shared project MCPs from locally overridden inherited global MCPs", () => {
    const inheritedHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(McpCard, {
          item: inheritedDisabledMcp,
          contextMode: "project",
          canDelete: false,
          onToggle: vi.fn(),
          onRequestDelete: vi.fn(),
        }),
      ),
    );
    expect(inheritedHtml).toContain("postgres");
    expect(
      inheritedHtml.includes("已在此项目停用") ||
        inheritedHtml.includes("Disabled in project"),
    ).toBe(true);

    const sharedHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(McpCard, {
          item: projectSharedMcp,
          contextMode: "project",
          canDelete: true,
          onToggle: vi.fn(),
          onRequestDelete: vi.fn(),
        }),
      ),
    );
    expect(
      sharedHtml.includes("团队共享") || sharedHtml.includes("Team shared"),
    ).toBe(true);

    const compatOAuthMcp: McpServerItem = {
      name: "cloudflare-api",
      transport: "http",
      url: "https://mcp.cloudflare.com/mcp",
      source: "compat",
      sourceLabel: "Claude (cloudflare)",
      sourcePath: "/Users/me/.claude/plugins/cache/cloudflare/cloudflare/1.0.0/.mcp.json",
      enabled: true,
      trustState: "not_required",
      authMode: "none",
      supportsOAuth: true,
      hasStoredAuth: false,
    };
    const compatHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(McpCard, {
          item: compatOAuthMcp,
          contextMode: "global",
          probeResult: {
            name: "cloudflare-api",
            state: "needs-auth",
            toolNames: [],
            hasStoredAuth: false,
          },
          onSelect: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(compatHtml).toContain("Claude (cloudflare)");
    expect(compatHtml).toContain(".mcp.json");
    expect(
      compatHtml.includes("授权登录") || compatHtml.includes("Sign in"),
    ).toBe(true);

    // Public keyless HTTP server connected without OAuth must show tool chips and NO false Sign-in button
    const publicDocsMcp: McpServerItem = {
      name: "cloudflare-docs",
      transport: "http",
      url: "https://docs.mcp.cloudflare.com/mcp",
      source: "compat",
      sourceLabel: "Claude (cloudflare)",
      sourcePath: "/Users/me/.claude/plugins/cache/cloudflare/cloudflare/1.0.0/.mcp.json",
      enabled: true,
      trustState: "not_required",
      authMode: "none",
      supportsOAuth: true,
      hasStoredAuth: false,
    };
    const publicProbe = {
      name: "cloudflare-docs",
      state: "connected" as const,
      toolNames: ["search_cloudflare_documentation"],
      tools: [
        {
          name: "search_cloudflare_documentation",
          description: "Search official Cloudflare developer documentation",
          readOnlyHint: true,
          params: [
            {
              name: "query",
              type: "string",
              required: true,
              description: "Search query terms",
            },
          ],
        },
      ],
      serverInfo: { name: "cloudflare-docs", version: "1.0.0" },
      protocolVersion: "2025-03-26",
      instructions: "Use `search_cloudflare_documentation` before writing Workers code.",
    };
    const publicCardHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(McpCard, {
          item: publicDocsMcp,
          contextMode: "global",
          probeResult: publicProbe,
          onSelect: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(publicCardHtml).toContain("search_cloudflare_documentation");
    expect(publicCardHtml).not.toContain("授权登录");
    expect(publicCardHtml).not.toContain("Sign in");

    // Enabled servers sort ahead of disabled servers, alphabetically within each group
    const sorted = sortMcpServers([
      { ...inheritedDisabledMcp, name: "alpha-disabled", enabled: false },
      { ...publicDocsMcp, name: "zeta-enabled", enabled: true },
      { ...publicDocsMcp, name: "beta-enabled", enabled: true },
    ]);
    expect(sorted.map((s) => s.name)).toEqual([
      "beta-enabled",
      "zeta-enabled",
      "alpha-disabled",
    ]);

    // McpDetailView renders collapsible tool rows (collapsed by default) + config & instructions tabs
    setCachedMcpProbeResult("cloudflare-docs", undefined, publicProbe);
    const detailHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(McpDetailView, {
          item: publicDocsMcp,
          contextMode: "global",
          canDelete: false,
          onBack: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(detailHtml).toContain("mcp__cloudflare_docs__*");
    expect(detailHtml).toContain("MCP 2025-03-26");
    expect(detailHtml).toContain('aria-expanded="false"');
    expect(detailHtml).toContain('data-open="false"');
    expect(detailHtml).toContain('role="switch"');
    expect(detailHtml).toContain("Search official Cloudflare developer documentation");
    expect(detailHtml).toContain("Search query terms");

    // Disabled individual tools reflect filtered count (`0 / 1`) and unchecked switch
    const filteredDetailHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(McpDetailView, {
          item: {
            ...publicDocsMcp,
            disabledTools: ["search_cloudflare_documentation"],
          },
          contextMode: "global",
          canDelete: false,
          onBack: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(filteredDetailHtml).toContain("0/1");

    const configTabHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(McpDetailView, {
          item: publicDocsMcp,
          contextMode: "global",
          canDelete: false,
          initialTab: "config",
          onBack: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(configTabHtml).toContain("https://docs.mcp.cloudflare.com/mcp");
    setCachedMcpProbeResult("cloudflare-docs", undefined, null);
  });

  it("identifies project-owned skills vs global skills and renders SKILL.md indicator", () => {
    const projSkill: SkillItem = {
      name: "deploy",
      description: "Deploy workflow",
      filePath: "/Users/me/mira/.claude/skills/deploy/SKILL.md",
      baseDir: "/Users/me/mira/.claude/skills/deploy",
      source: "compat",
      sourceLabel: "Claude (.claude)",
      enabled: true,
    };
    const globalSkill: SkillItem = {
      name: "review",
      description: "Code review checklist",
      filePath: "/Users/me/.mira/skills/review/SKILL.md",
      baseDir: "/Users/me/.mira/skills/review",
      source: "global",
      sourceLabel: "Global (~/.mira)",
      enabled: true,
    };

    expect(isProjectOwnedSkill(projSkill, "/Users/me/mira")).toBe(true);
    expect(isProjectOwnedSkill(globalSkill, "/Users/me/mira")).toBe(false);

    const skillHtml = renderToStaticMarkup(
      createElement(SkillCard, {
        skill: projSkill,
        contextMode: "project",
        projectPath: "/Users/me/mira",
        onSelect: vi.fn(),
        onToggle: vi.fn(),
      }),
    );
    expect(skillHtml).toContain("SKILL.md");
    expect(skillHtml).toContain("/deploy");
  });

  it("tracks project settings modal state cleanly", () => {
    useProjectSettingsStore
      .getState()
      .openProjectSettings(
        { projectName: "mira", projectPath: "/Users/me/mira" },
        "skills",
      );
    expect(useProjectSettingsStore.getState().open).toBe(true);
    expect(useProjectSettingsStore.getState().activeTab).toBe("skills");
    useProjectSettingsStore.getState().closeProjectSettings();
    expect(useProjectSettingsStore.getState().open).toBe(false);
  });
});
