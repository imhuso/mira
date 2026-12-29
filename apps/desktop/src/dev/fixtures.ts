import type { ModelInfo } from "@mira/runtime-api";
import type { EnrichedModelEntry } from "../components/models/model-display.ts";
import { i18n } from "../i18n/index.ts";
import type {
  ChatMessage,
  DesktopProviderView,
  SessionSummary,
  ToolCallItem,
} from "../store/session-store.ts";
import { useSessionStore } from "../store/session-store.ts";

// Dev-only sample data for UI review and visual regression.
// Enabled with `?fixture=demo` in `vite dev`; the import in App.tsx is behind
// `import.meta.env.DEV`, so production builds tree-shake this module away.

const MIN = 60_000;

function session(id: string, cwd: string, status: SessionSummary["status"], agoMin: number): SessionSummary {
  return { id, runtimeId: "pi", cwd, status, createdAt: Date.now() - agoMin * MIN };
}

function tool(
  id: string,
  name: string,
  input: unknown,
  status: ToolCallItem["status"] = "done",
  extra: Partial<ToolCallItem> = {},
): ToolCallItem {
  return { id, name, input, status, ...extra };
}

function message(
  id: string,
  role: ChatMessage["role"],
  text: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return { id, role, text, thinking: "", toolCalls: [], changedFiles: [], status: "done", timestamp: Date.now(), ...extra };
}

export const DEMO_PROVIDERS: readonly DesktopProviderView[] = [
  {
    id: "magpie",
    key: "magpie",
    label: "Magpie Gateway",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:3425/v1",
    source: "manual",
    sourceLabel: "manual",
    ownerPluginId: "models-custom",
    readOnly: false,
    enabled: true,
    status: "ok",
    stale: false,
    accountSignIn: false,
    modelCount: 6,
    hasApiKey: false,
  },
  {
    id: "openrouter",
    key: "openrouter",
    label: "OpenRouter",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    source: "manual",
    sourceLabel: "manual",
    ownerPluginId: "models-custom",
    readOnly: false,
    enabled: true,
    status: "ok",
    stale: false,
    accountSignIn: false,
    modelCount: 2,
    hasApiKey: true,
  },
  {
    id: "ollama",
    key: "ollama",
    label: "Ollama",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    source: "manual",
    sourceLabel: "manual",
    ownerPluginId: "models-custom",
    readOnly: false,
    enabled: true,
    status: "ok",
    stale: false,
    accountSignIn: false,
    modelCount: 2,
    hasApiKey: false,
  },
];

export const DEMO_MODEL_ENTRIES: readonly EnrichedModelEntry[] = [
  {
    id: "group/team-coder-low",
    name: "编码·简单",
    displayName: "编码·简单",
    description: "编码·简单 · routing group",
    group: "路由组",
    owner: "routing",
    ref: "magpie/group/team-coder-low",
    provider: "magpie",
    providerLabel: "Magpie Gateway",
    source: "plugin",
    available: true,
    contextWindow: 1_048_576,
    inputModalities: ["text", "image"],
    reasoningLevels: ["low", "medium"],
    supportsThinking: true,
    supportsTools: true,
  },
  {
    id: "group/team-coder-medium",
    name: "编码·常规",
    displayName: "编码·常规",
    description: "编码·常规 · routing group",
    group: "路由组",
    owner: "routing",
    ref: "magpie/group/team-coder-medium",
    provider: "magpie",
    providerLabel: "Magpie Gateway",
    source: "plugin",
    available: true,
    contextWindow: 262_144,
    inputModalities: ["text", "image"],
    reasoningLevels: ["low", "medium", "high"],
    supportsThinking: true,
    supportsTools: true,
  },
  {
    id: "group/gemini-4-neon",
    name: "Gemini 4 Neon",
    displayName: "Gemini 4 Neon",
    description: "Gemini 4 Neon · routing group",
    group: "路由组",
    owner: "routing",
    ref: "magpie/group/gemini-4-neon",
    provider: "magpie",
    providerLabel: "Magpie Gateway",
    source: "plugin",
    available: true,
    contextWindow: 1_048_576,
    inputModalities: ["text", "image"],
    reasoningLevels: ["low", "medium", "high"],
    supportsThinking: true,
    supportsTools: true,
    pricing: { inputPerMTok: 3, outputPerMTok: 15 },
  },
  {
    id: "sub2api/claude-opus-5.5",
    name: "Claude Opus 5.5",
    displayName: "Claude Opus 5.5",
    description: "Claude Opus 5.5 · Sub2API",
    group: "Sub2API",
    owner: "sub2api",
    ref: "magpie/sub2api/claude-opus-5.5",
    provider: "magpie",
    providerLabel: "Magpie Gateway",
    source: "plugin",
    available: true,
    contextWindow: 1_000_000,
    inputModalities: ["text", "image"],
    reasoningLevels: ["low", "medium", "high"],
    supportsThinking: true,
    supportsTools: true,
    pricing: { inputPerMTok: 15, outputPerMTok: 75 },
  },
  {
    id: "ag/gemini-4-carbon",
    name: "Gemini 4 Carbon",
    displayName: "Gemini 4 Carbon",
    description: "Gemini 4 Carbon · Antigravity (官方 CLI)",
    group: "Antigravity (官方 CLI)",
    owner: "antigravity",
    ref: "magpie/ag/gemini-4-carbon",
    provider: "magpie",
    providerLabel: "Magpie Gateway",
    source: "plugin",
    available: true,
    contextWindow: 1_048_576,
    inputModalities: ["text", "image"],
    reasoningLevels: ["low", "medium", "high"],
    supportsThinking: true,
    supportsTools: true,
    pricing: { inputPerMTok: 4, outputPerMTok: 16 },
  },
  {
    id: "cursor/swe-2-1",
    name: "SWE-2.1",
    displayName: "SWE-2.1",
    description: "SWE-2.1 · Cursor",
    group: "Cursor",
    owner: "cursor",
    ref: "magpie/cursor/swe-2-1",
    provider: "magpie",
    providerLabel: "Magpie Gateway",
    source: "plugin",
    available: true,
    contextWindow: 200_000,
    supportsTools: true,
    pricing: { inputPerMTok: 0, outputPerMTok: 0 },
  },
  {
    id: "qwen/qwen3-coder",
    name: "Qwen3 Coder",
    displayName: "Qwen3 Coder",
    ref: "openrouter/qwen/qwen3-coder",
    provider: "openrouter",
    providerLabel: "OpenRouter",
    source: "manual",
    available: true,
    contextWindow: 256_000,
    supportsTools: true,
    pricing: { inputPerMTok: 0.5, outputPerMTok: 1.5 },
  },
  {
    id: "deepseek/deepseek-r1:free",
    name: "DeepSeek R1",
    displayName: "DeepSeek R1",
    ref: "openrouter/deepseek/deepseek-r1:free",
    provider: "openrouter",
    providerLabel: "OpenRouter",
    source: "manual",
    available: true,
    contextWindow: 128_000,
    reasoningLevels: ["low", "medium", "high"],
    supportsThinking: true,
    supportsTools: true,
    pricing: { inputPerMTok: 0, outputPerMTok: 0 },
  },
  {
    id: "llama3.3:70b",
    name: "Llama 3.3 70B",
    displayName: "Llama 3.3 70B",
    ref: "ollama/llama3.3:70b",
    provider: "ollama",
    providerLabel: "Ollama",
    source: "manual",
    available: true,
    contextWindow: 128_000,
    supportsTools: true,
  },
  {
    id: "qwen2.5-coder:32b",
    name: "Qwen 2.5 Coder 32B",
    displayName: "Qwen 2.5 Coder 32B",
    ref: "ollama/qwen2.5-coder:32b",
    provider: "ollama",
    providerLabel: "Ollama",
    source: "manual",
    available: true,
    contextWindow: 128_000,
    supportsTools: true,
  },
];

const MODELS: readonly ModelInfo[] = DEMO_MODEL_ENTRIES;

const DONE_INTRO_EN = `I'll start with how \`reconcile()\` and \`dispose()\` are called across the kernel lifecycle.`;

const DONE_REPLY_EN = `Confirmed: \`reconcile()\` has no lock, so two concurrent calls can both enter phase 2 and activate a plugin twice.

> [!IMPORTANT]
> Once \`dispose()\` finishes, any queued \`reconcile()\` must be rejected so disposed state is never reactivated.

What changed:

- [x] Serialize \`reconcile()\` and \`dispose()\` on one promise chain
- [x] Add regression tests for concurrent calls and the \`dispose()\` race

\`\`\`ts:packages/kernel/src/kernel.ts
private queue = Promise.resolve();
reconcile() {
  return (this.queue = this.queue.then(() => this.doReconcile()));
}
\`\`\`

| Check | Status | Time |
|---|---|---|
| Types and dependencies | Passed | 412ms |
| Concurrency tests | 12/12 passed | 18ms |`;

const DONE_INTRO_ZH = `我先检查 \`reconcile()\` 与 \`dispose()\` 在内核生命周期中的调用路径。`;

const DONE_REPLY_ZH = `问题确认：\`reconcile()\` 没有互斥锁，两次并发调用会同时进入第 2 阶段，导致插件被重复激活。

> [!IMPORTANT]
> \`dispose()\` 执行完毕后必须拒绝后续进入队列的 \`reconcile()\`，避免卸载后残留状态被重新激活。

修复要点：

- [x] 用一条 Promise 链串行化 \`reconcile()\` 与 \`dispose()\`
- [x] 补充并发重入与 \`dispose()\` 竞态回归测试

\`\`\`ts:packages/kernel/src/kernel.ts
private queue = Promise.resolve();
reconcile() {
  return (this.queue = this.queue.then(() => this.doReconcile()));
}
\`\`\`

| 检查项 | 状态 | 耗时 |
|---|---|---|
| 类型与依赖检查 | 通过 | 412ms |
| 并发重入单测 | 12/12 通过 | 18ms |`;

interface DemoFixtureCopy {
  readonly doneIntro: string;
  readonly doneReply: string;
  readonly doneThinking: string;
  readonly runningThinking: string;
  readonly runningReply: string;
  readonly titles: {
    readonly done: string;
    readonly running: string;
    readonly i18n: string;
    readonly error: string;
    readonly apidocs: string;
  };
  readonly prompts: {
    readonly done: string;
    readonly running: string;
    readonly error: string;
  };
  readonly errorHeadline: string;
}

const DEMO_FIXTURE_COPY: Readonly<Record<string, DemoFixtureCopy>> = {
  en: {
    doneIntro: DONE_INTRO_EN,
    doneReply: DONE_REPLY_EN,
    doneThinking:
      "First find where the three reconcile phases can interleave, then check when dispose exits…",
    runningThinking: "Check how the Composer dropdown works today…",
    runningReply:
      "I've read `Composer.tsx` and the replacement is ready. Next I'll run the type check:",
    titles: {
      done: "Fix concurrent reconcile",
      running: "Move model menu to RailPicker",
      i18n: "Test i18n key parity",
      error: "Gateway key rotation fails",
      apidocs: "Update the API docs",
    },
    prompts: {
      done: "Concurrent reconcile() calls corrupt kernel state. Serialize them and add a concurrency test.",
      running:
        "Replace the hand-written model dropdown in Composer with RailPicker, grouped by provider.",
      error: "Why does the gateway key rotation fail?",
    },
    errorHeadline:
      "Cannot reach the gateway (127.0.0.1:8787): connection refused.",
  },
  "zh-CN": {
    doneIntro: DONE_INTRO_ZH,
    doneReply: DONE_REPLY_ZH,
    doneThinking:
      "先确认 reconcile 的三个阶段在哪里可能交错，并核对 dispose 的退出条件……",
    runningThinking: "需要先看 Composer 现在的下拉实现……",
    runningReply:
      "已读取 `Composer.tsx` 并准备好替换入口，接下来执行类型检查验证改动：",
    titles: {
      done: "修复 reconcile 并发重入",
      running: "模型选择器改用 RailPicker",
      i18n: "补 i18n key 一致性测试",
      error: "网关密钥轮换失败",
      apidocs: "更新 API 文档",
    },
    prompts: {
      done: "kernel 的 reconcile() 并发调用会把状态搞乱，给它加串行化，并补一个并发测试。",
      running: "把 Composer 里手写的模型下拉换成 RailPicker，按供应商与上游分组。",
      error: "网关密钥轮换为什么失败？",
    },
    errorHeadline: "无法连接到网关（127.0.0.1:8787）：连接被拒绝。",
  },
};

/** Covers every message-stream element in the spec: bubble, thinking, tool group, files, code, running, error. */
export function loadDemoFixture(): void {
  const locale = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const copy = DEMO_FIXTURE_COPY[locale] ?? DEMO_FIXTURE_COPY.en!;
  const DONE_INTRO = copy.doneIntro;
  const DONE_REPLY = copy.doneReply;
  const doneThinking = copy.doneThinking;
  const runningThinking = copy.runningThinking;
  const runningReply = copy.runningReply;
  const mira = "/Users/me/mira";
  const webApp = "/Users/me/web-app";
  const now = Date.now();

  useSessionStore.setState({
    connectionState: "connected",
    connectionError: null,
    lastActionError: null,
    runtimeId: "pi",
    models: MODELS,
    modelEntries: DEMO_MODEL_ENTRIES,
    providers: DEMO_PROVIDERS,
    selectedModel: { provider: "magpie", id: "group/gemini-4-neon" },
    sessions: [
      session("done", mira, "idle", 2),
      session("running", mira, "running", 1),
      session("i18n", mira, "idle", 300),
      session("error", webApp, "error", 90),
      session("apidocs", webApp, "idle", 1500),
    ],
    sessionTitles: {
      done: copy.titles.done,
      running: copy.titles.running,
      i18n: copy.titles.i18n,
      error: copy.titles.error,
      apidocs: copy.titles.apidocs,
    },
    activeSessionId: "done",
    messagesBySession: {
      done: [
        message("d1", "user", copy.prompts.done),
        message("d2", "assistant", `${DONE_INTRO}\n\n${DONE_REPLY}`, {
          thinking: doneThinking,
          toolCalls: [
            tool("t1", "read", { path: "/Users/me/mira/packages/kernel/src/kernel.ts", offset: 1, limit: 120 }, "done", {
              startedAt: now - 4200,
              endedAt: now - 4110,
              output: { content: [{ type: "text", text: "1: export class Kernel {\n2:   async reconcile() { ... }\n3: }" }] },
            }),
            tool("t2", "grep", { pattern: "reconcile\\(", path: "/Users/me/mira/packages/kernel" }, "done", {
              startedAt: now - 4100,
              endedAt: now - 4040,
              output: { content: [{ type: "text", text: "packages/kernel/src/kernel.ts:42:  async reconcile(): Promise<void> {" }] },
            }),
            tool(
              "t3",
              "edit",
              {
                path: "packages/kernel/src/kernel.ts",
                oldText: "  async reconcile(): Promise<void> {\n    return this.doReconcile();\n  }",
                newText: "  private queue: Promise<void> = Promise.resolve();\n  reconcile(): Promise<void> {\n    return (this.queue = this.queue.then(() => this.doReconcile()));\n  }",
              },
              "done",
              {
                startedAt: now - 3800,
                endedAt: now - 3720,
                output: { ok: true },
              },
            ),
            tool("t4", "bash", { command: "bun run test packages/kernel" }, "done", {
              startedAt: now - 3600,
              endedAt: now - 2950,
              output: { content: [{ type: "text", text: " ✓ packages/kernel/test/kernel.test.ts (12 tests) 18ms\n Test Files  1 passed (1)" }] },
            }),
          ],
          segments: [
            {
              kind: "thinking",
              id: "seg-d2-think",
              text: doneThinking,
              startedAt: now - 6800,
              endedAt: now - 4400,
            },
            {
              kind: "text",
              id: "seg-d2-intro",
              text: DONE_INTRO,
            },
            {
              kind: "tools",
              id: "seg-d2-tools",
              toolIds: ["t1", "t2", "t3", "t4"],
            },
            {
              kind: "text",
              id: "seg-d2-outro",
              text: DONE_REPLY,
            },
          ],
          changedFiles: ["packages/kernel/src/kernel.ts", "packages/kernel/test/reconcile.test.ts"],
        }),
      ],
      running: [
        message("r1", "user", copy.prompts.running),
        message("r2", "assistant", runningReply, {
          status: "streaming",
          hasEvent: true,
          thinking: runningThinking,
          toolCalls: [
            tool("t5", "read", { path: "apps/desktop/src/components/Composer.tsx" }, "done", {
              startedAt: now - 2400,
              endedAt: now - 2310,
            }),
          ],
          segments: [
            {
              kind: "thinking",
              id: "seg-r2-think",
              text: runningThinking,
              startedAt: now - 3200,
              endedAt: now - 2500,
            },
            {
              kind: "tools",
              id: "seg-r2-tools",
              toolIds: ["t5"],
            },
            {
              kind: "text",
              id: "seg-r2-text",
              text: runningReply,
            },
          ],
        }),
      ],
      error: [
        message("e1", "user", copy.prompts.error),
        message("e2", "assistant", "", {
          status: "error",
          error: `${copy.errorHeadline}\n    at Socket.onConnectError (node:net:1678:14)\n    at GatewayClient.request (src/client.ts:88:11)`,
          toolCalls: [tool("t7", "bash", { command: "curl -sS http://127.0.0.1:8787/v1/keys" }, "error", { error: "connect ECONNREFUSED 127.0.0.1:8787" })],
        }),
      ],
    },
    approvalsBySession: {
      running: [
        {
          id: "ap-demo-1",
          sessionId: "running",
          action: "edit",
          detail: {
            toolCallId: "ap-demo-1",
            toolName: "edit",
            mode: "default",
            input: {
              path: "apps/desktop/src/components/Composer.tsx",
              oldText: "                  <LegacyModelSelect />",
              newText: "                  <ModelPicker globalShortcut />",
            },
          },
          status: "pending",
          timestamp: now - 1200,
        },
      ],
    },
  });
}
