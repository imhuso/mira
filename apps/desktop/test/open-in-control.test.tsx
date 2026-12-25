import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/core-client.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/core-client.ts")>();
  return {
    ...actual,
    isRemoteShell: () => false,
  };
});

import { OpenInControl } from "../src/components/OpenInControl.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import { useOpenInStore } from "../src/store/open-in-store.ts";

function renderControl(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>{node}</TooltipProvider>
    </I18nextProvider>,
  );
}

describe("OpenInControl de-emphasized rendering", () => {
  beforeEach(async () => {
    await ensureLanguageLoaded("zh-CN");
    await i18n.changeLanguage("zh-CN");
    useOpenInStore.setState({
      loaded: true,
      defaultAppId: "cursor",
      configuredAppId: "cursor",
      targets: [
        {
          id: "cursor",
          label: "Cursor",
          category: "editor",
          supportsFileLine: true,
          iconDataUrl: "data:image/png;base64,AAAA",
        },
        {
          id: "finder",
          label: "Finder",
          category: "file-manager",
          builtinKey: "finder",
        },
      ],
    });
  });

  it("renders topbar variant as a monochrome icon-only button without third-party app logos or text", () => {
    const html = renderControl(
      <OpenInControl
        targetPath="/Users/dev/mira"
        variant="topbar"
        testId="topbar-open-in"
      />,
    );
    expect(html).toContain('data-testid="topbar-open-in"');
    expect(html).toContain("lucide-folder-open");
    expect(html).not.toContain("lucide-external-link");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Cursor");
    const visibleText = html.replace(/<[^>]+>/g, "").trim();
    expect(visibleText).toBe("");
  });

  it("renders split variant as a single understated menu trigger without colored app logo or app name", () => {
    const html = renderControl(
      <OpenInControl
        targetPath="/Users/dev/mira/README.md"
        targetKind="file"
        variant="split"
      />,
    );
    const buttonCount = html.match(/<button\b/g)?.length ?? 0;
    expect(buttonCount).toBe(1);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Cursor");
    expect(html).toContain("在外部应用中打开");
  });

  it("renders compact variant without colored app logo and honors custom triggerLabel", () => {
    const html = renderControl(
      <OpenInControl
        targetPath="/Users/dev/.mira/logs/daemon.log"
        targetKind="file"
        variant="compact"
        triggerLabel="打开日志"
      />,
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("Cursor");
    expect(html).toContain("打开日志");
  });
});
