import {
  BookOpen,
  Code2,
  Compass,
  ListChecks,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserRound,
  Users,
  Wrench,
  Zap,
} from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  resolveBatchRoleVisualMeta,
  resolveRoleVisualMeta,
} from "../src/components/settings/role-types.ts";
import {
  AgentBatchCard,
  buildAgentBatchEntries,
  parseTaskToolOutput,
} from "../src/components/stream/AgentBatchCard.tsx";
import { useSettingsStore } from "../src/store/settings-store.ts";

// These cases cover expanded card content, so render in detailed mode.
Object.assign(useSettingsStore.getInitialState(), { compactStream: false });

describe("AgentBatchCard & task output parsing", () => {
  it("unwraps MCP text content JSON output from task tool calls", () => {
    const payload = {
      batchId: "batch_1",
      agents: [
        {
          id: "agent_0e30690a",
          name: "续做2304自检交付",
          role: "coder-pro",
          status: "running",
          model: "magpie/devin/swe-2-1",
          childSessionId: "sess-child-2304",
        },
      ],
    };

    const fromContent = parseTaskToolOutput({
      content: [{ type: "text", text: JSON.stringify(payload) }],
    });
    expect(fromContent?.batchId).toBe("batch_1");
    expect(Array.isArray(fromContent?.agents)).toBe(true);

    const fromString = parseTaskToolOutput(JSON.stringify(payload));
    expect(fromString?.batchId).toBe("batch_1");

    const fromDirect = parseTaskToolOutput(payload);
    expect(fromDirect?.batchId).toBe("batch_1");
  });

  it("extracts agentId, childSessionId, running status, model, and task assignment from MCP output", () => {
    const entries = buildAgentBatchEntries({
      id: "call_1",
      status: "done",
      input: {
        tasks: [
          {
            agent: "coder-pro",
            name: "续做2304自检交付",
            task: "完成 2304 变更的自检与回归测试",
          },
        ],
      },
      output: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              batchId: "batch_1",
              agents: [
                {
                  id: "agent_0e30690a",
                  name: "续做2304自检交付",
                  role: "coder-pro",
                  status: "running",
                  model: "magpie/devin/swe-2-1",
                  childSessionId: "sess-child-2304",
                },
              ],
            }),
          },
        ],
      },
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      agentId: "agent_0e30690a",
      childSessionId: "sess-child-2304",
      name: "续做2304自检交付",
      role: "coder-pro",
      status: "running",
      model: "magpie/devin/swe-2-1",
      assignment: "完成 2304 变更的自检与回归测试",
    });
  });

  it("renders running background task status accurately and omits continuableHint noise", () => {
    const html = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            agentId: "agent_0e30690a",
            childSessionId: "sess-child-2304",
            name: "续做2304自检交付",
            role: "coder-pro",
            status: "running",
            model: "magpie/devin/swe-2-1",
            assignment: "完成 2304 变更的自检与回归测试",
          },
        ],
        onOpenSession: () => {},
      }),
    );

    expect(html).toContain("续做2304自检交付");
    expect(html).toContain("coder-pro");
    expect(html).toContain("1 running");
    expect(html).toContain("swe-2-1");
    expect(html).not.toContain("magpie/devin/swe-2-1");
    expect(html).toContain("完成 2304 变更的自检与回归测试");
    expect(html).not.toContain("支持继续追问");
    expect(html).not.toContain("Ready for follow-up");
  });

  it("renders a non-expandable row when an entry has no extra detail to show", () => {
    const html = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            name: "quick-check",
            role: "explorer",
            status: "idle",
          },
        ],
      }),
    );

    expect(html).toContain("quick-check");
    // Only the card header toggles; the row itself does not.
    expect(html.split("aria-expanded").length - 1).toBe(1);
    expect(html).not.toContain("支持继续追问");
    expect(html).not.toContain("Ready for follow-up");
  });

  it("uses role-semantic icons instead of Bot in resolveRoleVisualMeta & resolveBatchRoleVisualMeta", () => {
    expect(resolveRoleVisualMeta("task").icon).toBe(ListChecks);
    expect(resolveRoleVisualMeta("scout").icon).toBe(Search);
    expect(resolveRoleVisualMeta("reviewer").icon).toBe(ShieldCheck);
    expect(resolveRoleVisualMeta("security-reviewer").icon).toBe(ShieldAlert);
    expect(resolveRoleVisualMeta("sonic").icon).toBe(Zap);
    expect(resolveRoleVisualMeta("coder-pro").icon).toBe(Code2);
    expect(resolveRoleVisualMeta("architect").icon).toBe(Compass);
    expect(resolveRoleVisualMeta("researcher").icon).toBe(BookOpen);
    expect(resolveRoleVisualMeta("debugger").icon).toBe(Wrench);
    expect(resolveRoleVisualMeta("custom-mystery-role").icon).toBe(UserRound);

    // Single distinct role (even across multiple entries) inherits that role's icon
    expect(resolveBatchRoleVisualMeta(["scout", "Scout"]).icon).toBe(Search);
    // Mixed roles use multi-teammate Users icon
    expect(resolveBatchRoleVisualMeta(["scout", "coder-pro"]).icon).toBe(Users);
    // Empty falls back to UserRound
    expect(resolveBatchRoleVisualMeta([]).icon).toBe(UserRound);
  });

  it("renders role-matched header icon for single-role batch and Users + row icons for mixed-role batch", () => {
    const singleHtml = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            name: "scan-repo",
            role: "scout",
            status: "running",
          },
        ],
      }),
    );
    expect(singleHtml).toContain("lucide-search");
    expect(singleHtml).not.toContain("lucide-bot");

    const mixedHtml = renderToStaticMarkup(
      createElement(AgentBatchCard, {
        disclosureId: "batch",
        entries: [
          {
            name: "scan-repo",
            role: "scout",
            status: "running",
          },
          {
            name: "review-pr",
            role: "reviewer",
            status: "idle",
          },
        ],
      }),
    );
    expect(mixedHtml).toContain("lucide-users");
    expect(mixedHtml).toContain("lucide-search");
    expect(mixedHtml).toContain("lucide-shield-check");
    expect(mixedHtml).not.toContain("lucide-bot");
  });
});
