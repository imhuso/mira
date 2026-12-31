import type { BrowserTabView } from "@mira/ui-api";
import { beforeEach, describe, expect, it } from "vitest";
import {
  onComposerDraftRequest,
  requestComposerDraft,
} from "../src/lib/composer-focus.ts";
import { useBrowserStore } from "../src/store/browser-store.ts";

function makeTab(
  id: string,
  controlState: BrowserTabView["controlState"] = "agent",
): BrowserTabView {
  return {
    id,
    url: `https://example.com/${id}`,
    title: `Tab ${id}`,
    profileName: "ephemeral",
    contextKind: "ephemeral",
    controlState,
    viewport: { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false },
    viewportMode: "auto",
    loading: false,
    host: "external",
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

describe("Browser live viewport foreground protection & quote draft append", () => {
  beforeEach(() => {
    useBrowserStore.setState({
      tabs: [],
      selectedTabId: null,
      cursorsByTab: {},
      unreadActivityTabIds: [],
      autoFocusRequestNonce: 0,
      explicitOpenRequestNonce: 0,
      hydratedTabsOnce: false,
      lastUserInteractionAt: 0,
      inspectorVisible: false,
    });
  });

  const act = (tabId: string) =>
    useBrowserStore.getState().applyCursorEvent({
      tabId,
      kind: "click",
      x: 120,
      y: 240,
      timestamp: Date.now(),
    });
  const selected = () => useBrowserStore.getState().selectedTabId;
  const unread = () => useBrowserStore.getState().unreadActivityTabIds;

  it("follows the tab the agent works in while the panel is on screen", () => {
    const store = useBrowserStore.getState();
    const start = makeTab("start", "manual");
    const tab1 = makeTab("tab-1", "agent");
    const tab2 = makeTab("tab-2", "agent");
    store.applyTabsSnapshot([start]);
    store.setInspectorVisible(true);

    store.applyTabsSnapshot([start, tab1]);
    expect(selected()).toBe("tab-1");
    store.applyTabsSnapshot([start, tab1, tab2]);
    expect(selected()).toBe("tab-2");
    act("tab-1");
    expect(selected()).toBe("tab-1");
    expect(unread()).toEqual([]);

    // A finished tab that a new task picks up again is followed too.
    store.applyTabsSnapshot([start, tab1, makeTab("tab-2", "idle")]);
    store.applyTabsSnapshot([start, tab1, tab2]);
    expect(selected()).toBe("tab-2");
  });

  it("leaves the view alone while the user operates it or signs in, then follows again", () => {
    const store = useBrowserStore.getState();
    const tab1 = makeTab("tab-1", "agent");
    const tab2 = makeTab("tab-2", "agent");
    store.applyTabsSnapshot([tab1, tab2]);
    store.setInspectorVisible(true);

    store.noteUserInteraction();
    store.selectTab("tab-1");
    act("tab-2");
    expect(selected()).toBe("tab-1");
    expect(unread()).toEqual(["tab-2"]);

    useBrowserStore.setState({ lastUserInteractionAt: Date.now() - 9_000 });
    act("tab-2");
    expect(selected()).toBe("tab-2");
    expect(unread()).toEqual([]);

    store.applyTabsSnapshot([tab1, makeTab("tab-2", "paused_auth")]);
    act("tab-1");
    expect(selected()).toBe("tab-2");
  });

  it("does not jump to another session's agent", () => {
    const store = useBrowserStore.getState();
    const mine = { ...makeTab("mine"), rootSessionId: "s1" };
    const other = { ...makeTab("other"), rootSessionId: "s2" };
    store.applyTabsSnapshot([mine]);
    store.setInspectorVisible(true);
    store.applyTabsSnapshot([mine, other]);
    act("other");
    expect(selected()).toBe("mine");
    expect(unread()).toEqual(["other"]);
  });

  it("drops the last agent step once the task ends", () => {
    const store = useBrowserStore.getState();
    store.applyTabsSnapshot([makeTab("tab-1", "agent")]);
    store.applyCursorEvent({ tabId: "tab-1", kind: "click", x: 1, y: 1, timestamp: 1 });
    expect(useBrowserStore.getState().cursorsByTab["tab-1"]).toBeDefined();
    store.applyTabsSnapshot([makeTab("tab-1", "idle")]);
    expect(useBrowserStore.getState().cursorsByTab["tab-1"]).toBeUndefined();
  });

  it("merges pre-mount quote drafts with blank-line separation and forwards `{ append: true }` to mounted Composer listeners", () => {
    // 1. Pre-mount pending queue merges when `{ append: true }` is set
    requestComposerDraft("Existing prompt");
    requestComposerDraft("> Quoted selection\n\nhttps://example.com", undefined, {
      append: true,
    });

    const received: Array<{
      text: string;
      append?: boolean;
    }> = [];
    const unsubscribe = onComposerDraftRequest((text, _attachments, options) => {
      received.push({ text, append: options?.append });
    });

    try {
      expect(received).toEqual([
        {
          text: "Existing prompt\n\n> Quoted selection\n\nhttps://example.com",
          append: undefined,
        },
      ]);

      // 2. While mounted, `{ append: true }` is passed directly as 3rd argument
      requestComposerDraft("> Second quote", undefined, { append: true });
      expect(received[1]).toEqual({
        text: "> Second quote",
        append: true,
      });
    } finally {
      unsubscribe();
    }
  });
});
