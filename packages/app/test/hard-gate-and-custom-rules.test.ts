import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  MiraConfigStore,
  parseMiraConfig,
  resolveEffectiveHardGates,
  serializeMiraConfig,
} from "../src/mira-config.ts";
import {
  matchHardGate,
  type CustomHardGateRule,
} from "../src/tool-permissions.ts";
import {
  AskManager,
  SESSION_ASK_REQUEST_TOPIC,
  type PendingAskView,
} from "../src/tools/ask-tool.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("hard-gate k8s built-in rules, project custom rules, and ask risk fields", () => {
  it("gates destructive kubectl/helm operations and sensitive cluster resources without blocking read-only or dry-run", () => {
    const gatedCases = [
      "kubectl delete pod web-0 -n demo-prod",
      "kubectl -n prod delete deployment api",
      "kubectl drain node-1 --ignore-daemonsets",
      "kubectl cordon worker-2",
      "kubectl taint nodes node-1 key=val:NoSchedule",
      "kubectl apply -f manifest.yaml -n kube-system",
      "kubectl patch deployment traefik -n traefik -p '{}'",
      "kubectl create secret generic db-cred --from-literal=pw=123",
      "kubectl patch clusterrolebinding admin-binding -p '{}'",
      "helm uninstall payments -n prod",
      "helm rollback gateway 3",
    ];
    for (const command of gatedCases) {
      const match = matchHardGate({
        toolName: "bash",
        input: { command },
        cwd: "/tmp/demo",
      });
      expect(match.gated, `expected gated for: ${command}`).toBe(true);
      expect(match.category, `expected k8s-destructive for: ${command}`).toBe(
        "k8s-destructive",
      );
    }

    const allowedCases = [
      "kubectl get pods -n kube-system",
      "kubectl describe secret app-secret -n prod",
      "kubectl logs -n traefik deploy/traefik --tail=50",
      "kubectl diff -f app.yaml -n dev",
      "kubectl top pods -A",
      "helm list -A",
      "helm status gateway -n traefik",
    ];
    for (const command of allowedCases) {
      const match = matchHardGate({
        toolName: "bash",
        input: { command },
        cwd: "/tmp/demo",
      });
      expect(match.gated, `expected allowed for: ${command}`).toBe(false);
    }
  });

  it("matches project-level customHardGates for MCP write tools, Nacos prod pushes, and embedded shells", () => {
    const customHardGates: readonly CustomHardGateRule[] = [
      {
        id: "cf-edge-write",
        tool: "mcp__cloudflare__*delete*|mcp__cloudflare__*update*|mcp__cloudflare__*purge*",
        reason: "Cloudflare 边缘写操作需机长确认",
      },
      {
        id: "nacos-prod-push",
        command: "/nacos.*push.*prod|nacos-align-sync.*--prod/i",
        reason: "Nacos 生产配置推送需机长确认",
      },
      {
        id: "prod-ns-write",
        tool: "bash",
        pattern: "kubectl\\s+(apply|patch|edit|replace|scale|rollout|set)\\b.*demo-prod",
        reason: "demo-prod 生产命名空间写操作需机长确认",
      },
    ];

    // MCP write tool hits custom rule
    const cfHit = matchHardGate({
      toolName: "mcp__cloudflare__dns_records_delete",
      input: { zone_id: "z1", record_id: "r1" },
      customHardGates,
    });
    expect(cfHit).toMatchObject({
      gated: true,
      category: "custom-hard-gate",
      ruleId: "cf-edge-write",
      reason: "Cloudflare 边缘写操作需机长确认",
    });

    // MCP read tool does not hit
    expect(
      matchHardGate({
        toolName: "mcp__cloudflare__dns_records_list",
        input: { zone_id: "z1" },
        customHardGates,
      }).gated,
    ).toBe(false);

    // Nacos production push hits even when wrapped in `sh -c`
    const nacosHit = matchHardGate({
      toolName: "bash",
      input: { command: `sh -c "./scripts/nacos-push-prod.sh app-common"` },
      customHardGates,
    });
    expect(nacosHit).toMatchObject({
      gated: true,
      category: "custom-hard-gate",
      ruleId: "nacos-prod-push",
    });

    // Project namespace write rule
    const nsHit = matchHardGate({
      toolName: "bash",
      input: { command: "kubectl apply -f deploy.yaml -n demo-prod" },
      customHardGates,
    });
    expect(nsHit).toMatchObject({
      gated: true,
      category: "custom-hard-gate",
      ruleId: "prod-ns-write",
    });
  });

  it("merges global and repository .mira/config.yml hardGates additively and round-trips YAML", () => {
    const miraHome = makeTempDir("mira-home-hg-");
    const repoDir = makeTempDir("mira-repo-hg-");
    const globalPath = path.join(miraHome, "config.yml");
    const repoConfigDir = path.join(repoDir, ".mira");
    fs.mkdirSync(repoConfigDir, { recursive: true });

    const serialized = serializeMiraConfig({
      hardGates: [
        {
          id: "global-cf",
          tool: "mcp__cloudflare__*purge*",
          reason: "全局 Cloudflare 缓存清理需确认",
        },
      ],
    });
    expect(parseMiraConfig(serialized).hardGates).toHaveLength(1);
    fs.writeFileSync(globalPath, serialized, "utf8");

    fs.writeFileSync(
      path.join(repoConfigDir, "config.yml"),
      serializeMiraConfig({
        hardGates: [
          {
            id: "repo-nacos",
            command: "nacos-prod-push",
            reason: "项目生产 Nacos 推送需确认",
          },
        ],
      }),
      "utf8",
    );

    const store = new MiraConfigStore(globalPath);
    const merged = resolveEffectiveHardGates(store, repoDir);
    expect(merged.map((r) => r.id)).toEqual(["global-cf", "repo-nacos"]);
  });

  it("derives userOnly automatically for high-risk ask forms and preserves explicit override", async () => {
    const kernel = createKernel();
    const emitted: PendingAskView[] = [];
    kernel.events.on(SESSION_ASK_REQUEST_TOPIC, (raw) => {
      emitted.push(raw as PendingAskView);
    });
    const manager = new AskManager(kernel);

    const p1 = manager.execute(
      {
        title: "高危生产确认",
        riskLevel: "high",
        fields: [{ name: "confirm", label: "确认", type: "single" }],
      },
      { metadata: { sessionId: "sess-ask-1" } },
    );
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      title: "高危生产确认",
      riskLevel: "high",
      userOnly: true,
    });
    expect(manager.getPending("sess-ask-1", emitted[0]!.askId)?.userOnly).toBe(true);
    manager.answer("sess-ask-1", emitted[0]!.askId, { cancelled: true });
    await p1;

    const p2 = manager.execute(
      {
        title: "低危参数调整",
        riskLevel: "low",
        fields: [{ name: "limit", label: "限制", type: "number" }],
      },
      { metadata: { sessionId: "sess-ask-1" } },
    );
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.riskLevel).toBe("low");
    expect(emitted[1]?.userOnly).toBeUndefined();
    manager.answer("sess-ask-1", emitted[1]!.askId, { cancelled: true });
    await p2;
  });
});
