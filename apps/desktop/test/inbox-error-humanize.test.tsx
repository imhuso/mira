import type { AttentionItem } from "@mira/ui-api";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { expect, it } from "vitest";
import { AttentionCard } from "../src/components/inbox/InboxPanel.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";

function renderInboxCard(item: AttentionItem) {
  const html = renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <AttentionCard item={item} onOpenSession={() => {}} onNavigate={() => {}} />
    </I18nextProvider>,
  );
  const text = html.replace(/<[^>]+>/g, "|").replace(/\|+/g, " | ");
  return { html, text };
}

it("humanizes automation-error poll timeout copy and hides raw technical text behind details", async () => {
  await ensureLanguageLoaded("zh-CN");
  await i18n.changeLanguage("zh-CN");

  const { html, text } = renderInboxCard({
    id: "automation-error:auto_66e69374",
    kind: "automation-error",
    projectName: "demo",
    sourceId: "auto_66e69374",
    title: "自动化报错 · 反馈 Issue 自动复核",
    summary: 'Automation source "github.issues.triage" poll timed out after 30s',
    createdAt: Date.now() - 60_000,
    actions: [
      { id: "run_now", label: "立即运行", command: "automation.run", params: { id: "auto_66e69374" }, primary: true },
      { id: "dismiss", label: "忽略", command: "attention.dismiss", params: { id: "automation-error:auto_66e69374" } },
    ],
  });

  expect(text).toContain("请求超时，请稍后重试");
  expect(text).toContain("详细信息");
  // Raw technical message stays unmounted until the user expands "详细信息".
  expect(html).not.toContain("github.issues.triage");
  expect(html).not.toContain("poll timed out");
});

it("renders already-localized automation summary cleanly without redundant details toggle", async () => {
  await ensureLanguageLoaded("zh-CN");
  await i18n.changeLanguage("zh-CN");

  const { html, text } = renderInboxCard({
    id: "automation-error:auto_paused",
    kind: "automation-error",
    sourceId: "auto_paused",
    title: "自动化报错 · 每日巡检",
    summary: "连续失败 3 次后已自动暂停",
    createdAt: Date.now() - 60_000,
    actions: [],
  });

  expect(text).toContain("连续失败 3 次后已自动暂停");
  expect(html).not.toContain("详细信息");
});

it("renders a teammate item with its plain reason and actions, primary first", async () => {
  await ensureLanguageLoaded("zh-CN");
  await i18n.changeLanguage("zh-CN");

  const { html, text } = renderInboxCard({
    id: "agent-attention:a1",
    kind: "agent-attention",
    sessionId: "lead-1",
    sourceId: "a1",
    title: "改动未合并 · 编码 (coder)",
    summary: "主控已停下，还有改动尚未合并。",
    createdAt: Date.now() - 60_000,
    actions: [
      { id: "apply_isolation", label: "合并改动", command: "agents.isolation", params: { id: "a1", action: "apply" }, primary: true },
      { id: "discard_isolation", label: "放弃改动", command: "agents.isolation", params: { id: "a1", action: "discard" }, destructive: true },
    ],
  });

  expect(text).toContain("主控已停下，还有改动尚未合并。");
  expect(html).toMatch(/bg-\[var\(--brand\)\][^>]*>合并改动/);
  expect(html).toMatch(/touch-target[^>]*text-\[var\(--danger\)\][^>]*>放弃改动/);
});
