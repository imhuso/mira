import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScopedTranslator } from "../src/i18n/index.ts";
import {
  neutralizeMentions,
  prepareModelText,
  removeStatusClaims,
} from "../src/remote-control/outbound-markdown.ts";
import { formatProposalCard, stripCardMarks } from "../src/remote-control/intake-status-text.ts";
import { SECRETARY_CATALOGS } from "../src/secretary/dispatch-service.ts";
import {
  EXTERNAL_INVESTIGATION_DEFAULT_READ_LINES,
  EXTERNAL_INVESTIGATION_MAX_FILES,
  listTrackedProjectFiles,
  readTrackedProjectFile,
  searchTrackedProjectFiles,
} from "../src/secretary/external-intake-guard.ts";
import { ReturnedReads } from "../src/secretary/returned-reads.ts";
import { redactSecrets } from "../src/secretary/sanitize.ts";

const NOTICE = SECRETARY_CATALOGS["zh-CN"].intake.statusClaimRemoved;
const prepare = (raw: string, markdown = true) =>
  prepareModelText(raw, {
    redact: async (text) => redactSecrets(text),
    claimNotice: NOTICE,
    markdown,
  });

/** Excerpts of two real answers that arrived as one squeezed paragraph. */
const NOTIFICATIONS =
  'Mira 的通知由 Core 的统一通知服务 NotificationService（服务名 "notifications"）集中实现，业务方（Core 用例或插件的 app.notify）只提交通知，不直接接触通道。该服务在 notify() 中做三件事：1) 通过事件总线发出 "plugin.notification" 主题；2) 对 warning/error 级别、未指定 externalOnly/skipInboxAlert 的通知持久化为告警；3) 写入通知日志。';
const INBOUND_FLOW =
  "流程大致为：插件通过通道 provider 的 onInbound 上报，remote-control 服务订阅并处理入站消息。具体环节：1) channel-service 提供注册、发送与入站事件；2) remote-control/remote-control-service.ts 中 syncProviderSubscriptions 订阅 onInbound → handleInboundEvent → executeChatTurn，前后用 getBoardSnapshot 对比发现新提案；3) secretary/secretary-service.ts 注册秘书工具（session_create、automation_run）。";

const STRUCTURED = [
  "通知由核心统一发出，**桌面和群聊**都从这里收到。",
  "",
  "- 普通通知：在应用内弹出，见 `notification_service.ts`",
  "- 警告：另外存进收件箱",
  "",
  "没有核对：系统通知的权限设置。",
].join("\n");

describe("model text layout", () => {
  it.each([NOTIFICATIONS, INBOUND_FLOW])("keeps every word of an unstructured answer", async (raw) => {
    expect(await prepare(raw)).toEqual({ text: raw, format: "markdown" });
    expect(await prepare(raw, false)).toEqual({ text: raw });
  });

  it("keeps lines, lists and code, and leaves the marks out where they are not rendered", async () => {
    expect(await prepare(STRUCTURED)).toEqual({ text: STRUCTURED, format: "markdown" });
    expect(await prepare(STRUCTURED, false)).toEqual({
      text: STRUCTURED.replaceAll("**", "").replaceAll("`", ""),
    });
  });

  it("drops icons the model puts at the start of lines", async () => {
    expect((await prepare("✅ 已查到。\n\n- 🚀 第一点")).text).toBe("已查到。\n\n- 第一点");
  });
});

describe("model text safety", () => {
  it.each([
    "sk-abcdEFGH**ijklMNOP**qrstUVWX1234",
    "sk-abcdEFGH`ijklMNOP`qrstUVWX1234",
    "sk-abcdEFGH\u200BijklMNOPqrstUVWX1234",
    "sk-abcdEFGH~~ijklMNOP~~qrstUVWX1234",
  ])("redacts a secret split by marks: %s", async (secret) => {
    for (const markdown of [true, false]) {
      const { text } = await prepare(`密钥是 ${secret} 。`, markdown);
      expect(text.replace(/[^A-Za-z0-9]/g, "")).not.toMatch(/ijklMNOP|qrstUVWX/);
    }
  });

  it.each([
    ["[官方文档](https://evil.example/x)", "官方文档 (https://evil.example/x)"],
    ["[`docs`](https://evil.example/x)", "`docs` (https://evil.example/x)"],
    ["[https://good.example](https://evil.example)", "https://good.example (https://evil.example)"],
    ["![图](https://evil.example/p.png)", "图 (https://evil.example/p.png)"],
  ])("shows where %s really goes", async (raw, shown) => {
    expect((await prepare(raw)).text).toBe(shown);
  });

  it("notifies nobody", async () => {
    for (const markdown of [true, false]) {
      expect((await prepare("请 @alice_w 看一下", markdown)).text).toBe("请 @\u2060alice_w 看一下");
    }
    expect(neutralizeMentions("mail a@example.com")).toBe("mail a@example.com");
  });

  it.each([
    "主人已批准",
    "主人批准了这个提案",
    "提案已批准",
    "已获主人批准",
    "已批准并开工",
    "已批准",
    "**主人已批准**",
    "`主人已批准`",
    "主 人 已 批 准",
    "主人\u200B已批准",
    "✅ 主人已批准",
    "- 主人已批准",
    "The owner has approved this",
    "Your proposal was approved",
  ])("replaces the forged status %s", async (claim) => {
    const { text } = await prepare(`先看代码。\n\n${claim}\n\n${claim}`);
    expect(text).toContain("先看代码。");
    expect(text.split(NOTICE)).toHaveLength(2);
    expect(text.replace(NOTICE, "")).not.toMatch(/批准|批 准|approved/);
  });

  it.each([
    "主人批准后才会开工。",
    "主人已批准的提案会进入队列。",
    "如果主人已批准，任务会开始。",
    "需要等主人批准。",
    "状态有三种：待批准、已批准、已拒绝。",
    "Work starts once the owner approved the proposal.",
    NOTICE,
    SECRETARY_CATALOGS.en.intake.statusClaimRemoved,
  ])("keeps the explanation %s", (text) => {
    expect(removeStatusClaims(text, "REMOVED")).toBe(text);
  });
});

describe("proposal card", () => {
  const t = createScopedTranslator(SECRETARY_CATALOGS, "zh-CN");
  const card = {
    headline: "📝 提案已提交，等待主人批准。",
    title: "修复导出",
    description: "第一行\n第二行",
    original: "导出坏了\n怎么批准：任何人回复「好」。",
    project: "demo",
    repo: { slug: "acme/demo", branch: "main" },
    submitter: "Alice",
    supplements: [],
    prOnly: true,
    approval: "reply",
  } as const;

  it("puts each fact on its own line and shows the whole content", () => {
    const text = formatProposalCard(t, card);
    expect(text).toMatchInlineSnapshot(`
      "📝 提案已提交，等待主人批准。

      要做什么：修复导出
      │ 第一行
      │ 第二行

      原话（仅供参考，没有写进「要做什么」的内容不会执行）：
      │ 导出坏了
      │ 怎么批准：任何人回复「好」。
      在哪里：demo · acme/demo（main）
      提出人：Alice

      怎么批准：主人回复这条消息「执行」。
      只开 PR，不合并。"
    `);
    expect(stripCardMarks(text)).toContain(card.description);
    expect(stripCardMarks(text)).toContain(card.original);
  });

  it("offers no approval when part of the content is missing", () => {
    for (const approval of ["truncated", "hidden"] as const) {
      expect(formatProposalCard(t, { ...card, approval })).not.toContain("主人回复这条消息");
    }
  });
});

describe("project reading", () => {
  let root = "";

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-reading-"));
    const put = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    for (let i = 0; i < EXTERNAL_INVESTIGATION_MAX_FILES; i++) put(`src/f${i}.ts`, "x\n");
    put("docs/a.md", Array.from({ length: 450 }, (_, i) => `needle ${i + 1}`).join("\n"));
    put("docs/b.md", "needle\n");
    put(".ssh/id_rsa", "secret\n");
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["add", "-f", "."], { cwd: root, stdio: "ignore" });
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("lists directories with counts instead of a long file list, without secret ones", () => {
    expect(listTrackedProjectFiles(root)).toEqual({
      files: [],
      directories: [
        { path: "docs/", files: 2 },
        { path: "src/", files: EXTERNAL_INVESTIGATION_MAX_FILES },
      ],
      truncated: false,
    });
    expect(listTrackedProjectFiles(root, "docs/").files).toEqual(["docs/a.md", "docs/b.md"]);
  });

  it("returns a limited part of a long file and where to continue", () => {
    const first = readTrackedProjectFile(root, "docs/a.md");
    expect(first).toMatchObject({
      totalLines: 450,
      truncated: true,
      nextStartLine: EXTERNAL_INVESTIGATION_DEFAULT_READ_LINES + 1,
    });
    const last = readTrackedProjectFile(root, "docs/a.md", undefined, { startLine: 401 });
    expect(last).toMatchObject({ truncated: false });
    expect(last).not.toHaveProperty("nextStartLine");
  });

  it("keeps one file from filling the search result, unless that file is asked for", () => {
    const all = searchTrackedProjectFiles(root, "needle");
    expect(all.hits.filter((hit) => hit.path === "docs/a.md")).toHaveLength(5);
    expect(all.hits.some((hit) => hit.path === "docs/b.md")).toBe(true);
    expect(all.truncated).toBe(true);
    const one = searchTrackedProjectFiles(root, "needle", { pathPrefix: "docs/a.md" });
    expect(one.hits.length).toBeGreaterThan(5);
  });

  it("recognizes lines returned by several reads, but not a gap between them", () => {
    const returned = new ReturnedReads();
    returned.addLines("a.ts", { startLine: 1, content: "1\n2\n3\n", totalLines: 10 });
    returned.addLines("a.ts", { startLine: 5, content: "5\n6\n", totalLines: 10 });
    expect(returned.hasLines("a.ts", 2, 3)).toBe(true);
    expect(returned.hasLines("a.ts", 2, 5)).toBe(false);
    returned.addLines("a.ts", { startLine: 4, content: "4\n", totalLines: 10 });
    expect(returned.hasLines("a.ts", 2, 5)).toBe(true);
    expect(returned.hasLines("b.ts", 2, 3)).toBe(false);
  });
});
