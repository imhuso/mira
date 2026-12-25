import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ArchivedThreadsModal } from "../src/components/ArchivedThreadsModal.tsx";
import { CommandPalette } from "../src/components/CommandPalette.tsx";
import { Composer } from "../src/components/Composer.tsx";
import { DiffViewer } from "../src/components/DiffViewer.tsx";
import { Sidebar } from "../src/components/Sidebar.tsx";
import { SessionRow } from "../src/components/sidebar/SessionRow.tsx";
import { Select } from "../src/components/ui/select.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { preloadCmLanguage } from "../src/lib/codemirror-setup.ts";
import { parseUnifiedDiff } from "../src/lib/diff-parser.ts";
import {
  formatKeybindingDisplay,
  modKeyLabel,
  matchesKeybindingEvent,
} from "../src/lib/keybindings.ts";
import { resetSessionStore } from "../src/store/session-store.ts";
import {
  resolveEffectiveTheme,
  useSettingsStore,
} from "../src/store/settings-store.ts";

describe("CommandPalette & DiffViewer rendering", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh", language: "en-US" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders CommandPalette dialog when open and nothing when closed", () => {
    const closedHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: false,
        onOpenChange: () => {},
        onToggleInspector: () => {},
      }),
    );
    expect(closedHtml).toBe("");

    const openHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => {},
        onToggleInspector: () => {},
        onOpenShortcuts: () => {},
        onOpenSessionSwitcher: () => {},
        onOpenPromptHistory: () => {},
      }),
    );
    expect(openHtml).toContain('role="dialog"');
    expect(openHtml).toContain("⌘N");
    expect(openHtml).toContain("⌘O");
    expect(openHtml).toContain("⌘\\");
    expect(openHtml).toContain("⌘P");
    expect(openHtml).toContain("⇧⌘H");
    expect(openHtml).toContain("⌥A");
    expect(openHtml).toContain("⇧⌘/");

    expect(formatKeybindingDisplay("Ctrl+R", true)).toBe("⌃R");
    expect(formatKeybindingDisplay("Shift+Tab", true)).toBe("⇧Tab");
    expect(formatKeybindingDisplay("Mod+Shift+/", true)).toBe("⇧⌘/");
    expect(formatKeybindingDisplay("Mod+Shift+/", false)).toBe("Ctrl+Shift+/");
    expect(formatKeybindingDisplay("Alt+↑", false)).toBe("Alt+↑");
    expect(formatKeybindingDisplay("Shift+Enter", false)).toBe("Shift+Enter");
    expect(modKeyLabel(true)).toBe("⌘");
    expect(modKeyLabel(false)).toBe("Ctrl");
    expect(
      matchesKeybindingEvent(
        {
          key: "?",
          code: "Slash",
          metaKey: true,
          ctrlKey: false,
          altKey: false,
          shiftKey: true,
        } as KeyboardEvent,
        "Mod+Shift+/",
        true,
      ),
    ).toBe(true);
    expect(
      matchesKeybindingEvent(
        {
          key: "r",
          code: "KeyR",
          metaKey: false,
          ctrlKey: true,
          altKey: false,
          shiftKey: false,
        } as KeyboardEvent,
        "Ctrl+R",
        true,
      ),
    ).toBe(true);
  });

  it("renders DiffViewer with file header, stats, and line gutters", async () => {
    await preloadCmLanguage("packages/app/src/index.ts");
    const [parsed] = parseUnifiedDiff(
      [
        "diff --git a/packages/app/src/index.ts b/packages/app/src/index.ts",
        "--- a/packages/app/src/index.ts",
        "+++ b/packages/app/src/index.ts",
        "@@ -1,2 +1,3 @@",
        " export { CoreCommandRegistry } from './command-registry.ts';",
        "+export { GitService } from './git-service.ts';",
        " export { SessionService } from './session-service.ts';",
      ].join("\n"),
    );

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(DiffViewer, {
          filePath: "packages/app/src/index.ts",
          diff: parsed,
          onBack: () => {},
        }),
      ),
    );
    expect(html).toContain("index.ts");
    expect(html).toContain("packages/app/src");
    expect(html).toContain("+1");
    expect(html).toContain('class="lz-kw"');
    const plainText = html.replace(/<[^>]+>/g, "");
    expect(plainText).toContain("export { GitService }");
  });

  it("renders custom Select and Composer without raw untranslated intent keys or native selects", () => {
    const selectHtml = renderToStaticMarkup(
      createElement(Select, {
        value: "system",
        onValueChange: () => {},
        options: [
          { value: "system", label: "System Default" },
          { value: "dark", label: "Dark" },
        ],
      }),
    );
    expect(selectHtml).toContain("System Default");
    expect(selectHtml).not.toContain("<select");

    const composerHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(Composer)),
    );
    expect(composerHtml).not.toContain("composer.intents");

    expect(resolveEffectiveTheme("dark")).toBe("dark");
    expect(resolveEffectiveTheme("light")).toBe("light");
    expect(["dark", "light"]).toContain(resolveEffectiveTheme("system"));
  });

  it("places FolderDown archive action at the rightmost edge of SessionRow and moves archived threads out of Sidebar into ArchivedThreadsModal", () => {
    resetSessionStore();
    const rowHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionRow, {
          session: {
            id: "s-row-1",
            runtimeId: "pi",
            cwd: "/Users/me/mira",
            status: "idle",
            createdAt: 100,
            title: "Refactor auth",
          },
          title: "Refactor auth",
          active: false,
          needsApproval: false,
          onSelect: () => {},
          onRename: () => {},
          onTogglePin: () => {},
          onArchive: () => {},
          onDispose: () => {},
        }),
      ),
    );
    expect(rowHtml).toContain("lucide-folder-down");
    expect(rowHtml).not.toContain("lucide-archive");
    const moreIdx = rowHtml.indexOf("lucide-ellipsis");
    const archiveIdx = rowHtml.indexOf("lucide-folder-down");
    expect(moreIdx).toBeGreaterThan(-1);
    expect(archiveIdx).toBeGreaterThan(moreIdx);

    const archivedSample = [
      {
        id: "s-arch-1",
        runtimeId: "pi",
        cwd: "/Users/me/mira",
        status: "idle" as const,
        createdAt: 200,
        archived: true,
        archivedAt: 300,
        title: "Old migration thread",
      },
    ];
    const sidebarHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(Sidebar, { width: 260 })),
    );
    expect(sidebarHtml).not.toContain("Old migration thread");
    expect(sidebarHtml).toContain('aria-label="Archived Threads"');

    useSettingsStore.getState().openArchivedModal();
    expect(useSettingsStore.getState().archivedModalOpen).toBe(true);
    const modalHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ArchivedThreadsModal, {
          open: true,
          sessions: archivedSample,
        }),
      ),
    );
    expect(modalHtml).toContain("Old migration thread");
    expect(modalHtml).not.toContain("group-hover:hidden");
    useSettingsStore.getState().closeArchivedModal();
    expect(useSettingsStore.getState().archivedModalOpen).toBe(false);
  });
});
