import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { expect, it } from "vitest";
import { ErrorCard } from "../src/components/stream/ErrorCard.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";

type CardProps = Partial<ComponentProps<typeof ErrorCard>> & { errorText: string };

function renderCard({ errorText, ...rest }: CardProps) {
  const html = renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <ErrorCard
        messageId="m1"
        errorText={errorText}
        hasAvailableModel
        onOpenModels={() => {}}
        onRetry={() => {}}
        {...rest}
      />
    </I18nextProvider>,
  );
  const text = html.replace(/<[^>]+>/g, "|").replace(/\|+/g, " | ");
  return { html, text };
}

const QUOTA_429 =
  '429: {"code":"insufficient_quota","message":"Devin: usage limit reached: Reached free model rate limit. Please switch to a different model. Your limit will reset in 32 minutes (at 2026-12-09T04:00:00Z)"}';

it("renders a 429 insufficient_quota error as a readable card without raw JSON", async () => {
  await ensureLanguageLoaded("zh-CN");
  await i18n.changeLanguage("zh-CN");
  const { html, text } = renderCard({ errorText: QUOTA_429 });
  expect(text).toContain("约 32 分钟后恢复");
  expect(text).toContain("切换模型");
  expect(html).not.toContain("insufficient_quota");
  expect(html).not.toContain("429");
});

it("names the failing model in the headline and switches inline, never via Settings", async () => {
  await ensureLanguageLoaded("zh-CN");
  await i18n.changeLanguage("zh-CN");
  const { html, text } = renderCard({
    errorText: QUOTA_429,
    modelLabel: "deepseek-v4.1-flash",
  });
  expect(text).toContain(
    "当前模型额度已用完，约 32 分钟后恢复（deepseek-v4.1-flash）",
  );
  // The switch affordance is an in-place popover trigger (its body only mounts
  // once opened), never a Settings jump.
  expect(html).toContain('data-testid="error-switch-model"');
  expect(html).not.toContain("insufficient_quota");
});

it("leaves the model name out of headlines that do not suggest switching", async () => {
  await ensureLanguageLoaded("zh-CN");
  await i18n.changeLanguage("zh-CN");
  const { html, text } = renderCard({
    errorText: "TypeError: fetch failed (network)",
    modelLabel: "deepseek-v4.1-flash",
  });
  expect(text).toContain("网络连接异常");
  expect(text).not.toContain("deepseek-v4.1-flash");
  expect(html).not.toContain('data-testid="error-switch-model"');
});
