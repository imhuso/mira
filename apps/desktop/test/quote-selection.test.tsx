// @vitest-environment jsdom
import { useRef } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { Composer } from "../src/components/Composer.tsx";
import { QuoteSelection } from "../src/components/stream/QuoteSelection.tsx";
import { selectedMessageTexts } from "../src/components/stream/quote-selection-dom.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import {
  readDraft,
  saveComposerDraft,
  updateDraft,
} from "../src/lib/composer-drafts.ts";
import { DEFAULT_KEYBINDINGS } from "../src/lib/keybindings.ts";
import { useKeybindingsStore } from "../src/store/keybindings-store.ts";
import {
  addQuotes,
  formatQuotedPrompt,
  MAX_QUOTE_LENGTH,
  MAX_QUOTES_LENGTH,
} from "../src/lib/quotes.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

const KEY = ["mira", "composerDrafts", "v1"].join(".");
const quoted = (id: string, text: string) => ({ id, text });
/** What a new window sees: only what was written to storage. */
const restart = () => {
  const raw = localStorage.getItem(KEY);
  localStorage.clear();
  readDraft("none");
  if (raw !== null) localStorage.setItem(KEY, raw);
};

const initial = useSessionStore.getState();
// jsdom has no layout, which the editor measures after a change.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

beforeEach(() => {
  localStorage.clear();
  readDraft("none");
});

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  useSessionStore.setState(initial, true);
});

describe("quoted prompt", () => {
  it("keeps code, backticks and blank lines inside the quote, ahead of the text", () => {
    const code = "Run `a`:\n\n```sh\nls\n\n> out\n```";
    expect(formatQuotedPrompt("why?", [quoted("1", code), quoted("2", "two")])).toBe(
      "> Run `a`:\n>\n> ```sh\n> ls\n>\n> > out\n> ```\n\n> two\n\nwhy?",
    );
    expect(formatQuotedPrompt("", [quoted("1", "only")])).toBe("> only");
    expect(formatQuotedPrompt("plain", [])).toBe("plain");
  });

  it("caps each quote and their sum, reporting it, and closes a cut code fence", () => {
    const long = `\`\`\`\n${"x".repeat(MAX_QUOTE_LENGTH)}\n\`\`\``;
    const one = addQuotes([], [long]);
    expect(one.truncated).toBe(true);
    expect(one.quotes[0]!.text).toHaveLength(MAX_QUOTE_LENGTH);
    expect(formatQuotedPrompt("after", one.quotes)).toMatch(/…\n> ```\n\nafter$/);

    const many = addQuotes([], Array.from({ length: 5 }, () => "y".repeat(MAX_QUOTE_LENGTH)));
    expect(many.truncated).toBe(true);
    expect(many.quotes.reduce((sum, q) => sum + q.text.length, 0)).toBe(MAX_QUOTES_LENGTH);
    expect(addQuotes(many.quotes, ["more"])).toEqual({ quotes: many.quotes, truncated: true });
    expect(addQuotes([], ["short"]).truncated).toBe(false);
  });

  it("is kept per thread across a restart, and older drafts still load", () => {
    localStorage.setItem(KEY, JSON.stringify({ "session:old": { text: "old", updatedAt: 1 } }));
    expect(readDraft("session:old")).toMatchObject({ text: "old", quotes: [] });
    updateDraft("session:a", "quotes", [quoted("1", "first\n  second")]);
    restart();
    expect(readDraft("session:a").quotes).toEqual([quoted("1", "first\n  second")]);
    expect(readDraft("session:b").quotes).toEqual([]);
  });
});

/** A row as the stream renders it: chrome next to the rendered Markdown. */
const ROWS = (
  <>
    <div data-message-id="m1">
      <p>
        Hello <button type="button" className="mira-file-chip">a.ts</button>
      </p>
      <div>
        <div className="select-none">sh</div>
        <button type="button">Copy</button>
        <pre>
          <code>
            <span className="block">const a = `1`;</span>
            <span className="block">{"  b();"}</span>
          </code>
        </pre>
      </div>
    </div>
    <div data-message-id="m2">
      <p>Mine</p>
    </div>
  </>
);
const select = (start: Node, from: number, end: Node, to: number) => {
  const range = document.createRange();
  range.setStart(start, from);
  range.setEnd(end, to);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
};
const textOf = (selector: string) => document.querySelector(selector)!.firstChild!;

function Stream({ sessionId }: { sessionId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <TooltipProvider>
      <div ref={ref}>{ROWS}</div>
      <QuoteSelection scrollRef={ref} sessionId={sessionId} />
    </TooltipProvider>
  );
}

describe("selecting message text", () => {
  it("quotes each message on its own, with code fenced and controls left out", () => {
    const { container } = render(<div>{ROWS}</div>);
    const root = container.firstElementChild as HTMLElement;
    select(textOf("p"), 0, textOf("[data-message-id='m2'] p"), 4);
    expect(selectedMessageTexts(root, document.getSelection())).toEqual([
      "Hello a.ts\n\n```\nconst a = `1`;\n  b();\n```",
      "Mine",
    ]);
    const line = textOf("span.block");
    select(line, 6, line, 7);
    expect(selectedMessageTexts(root, document.getSelection())).toEqual(["```\na\n```"]);
    // An end that is no longer in a message means the rows under the selection changed.
    select(line, 0, document.body, document.body.childNodes.length);
    expect(selectedMessageTexts(root, document.getSelection())).toEqual([]);
  });

  const pick = () =>
    act(() => {
      const mine = textOf("[data-message-id='m2'] p");
      select(mine, 0, mine, 4);
      document.dispatchEvent(new Event("selectionchange"));
    });
  const entry = () => document.querySelector("[data-testid='quote-selection']");

  it("offers to quote and adds to the thread on screen, by click or keyboard", () => {
    render(<Stream sessionId="a" />);
    expect(entry()).toBeNull();
    pick();
    fireEvent.click(entry()!);
    expect(entry()).toBeNull();
    pick();
    fireEvent.keyDown(window, { key: "j", code: "KeyJ", ctrlKey: true, isComposing: true });
    expect(readDraft("session:a").quotes).toHaveLength(1);
    const mac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
    fireEvent.keyDown(window, { key: "j", code: "KeyJ", ctrlKey: !mac, metaKey: mac });
    // Without a selection the key is left to whatever else wants it.
    expect(fireEvent.keyDown(window, { key: "j", code: "KeyJ", ctrlKey: !mac, metaKey: mac })).toBe(true);
    // A rebound key takes over, along with the button's description of it.
    act(() =>
      useKeybindingsStore.setState({
        bindings: { ...DEFAULT_KEYBINDINGS, quoteSelection: "Alt+Q" },
      }),
    );
    pick();
    expect(entry()!.getAttribute("aria-keyshortcuts")).toBe("Alt+Q");
    fireEvent.keyDown(window, { key: "j", code: "KeyJ", ctrlKey: !mac, metaKey: mac });
    expect(readDraft("session:a").quotes).toHaveLength(2);
    expect(fireEvent.keyDown(window, { key: "q", code: "KeyQ", altKey: true })).toBe(false);
    act(() => useKeybindingsStore.setState({ bindings: { ...DEFAULT_KEYBINDINGS } }));
    expect(readDraft("session:a").quotes.map((q) => q.text)).toEqual(["Mine", "Mine", "Mine"]);
    expect(readDraft("session:b").quotes).toEqual([]);
  });
});

const session = (id: string) => ({
  id,
  runtimeId: "pi",
  cwd: "/repo",
  status: "idle",
  createdAt: 1,
});
const settle = () => act(() => vi.dynamicImportSettled());
const editor = () => document.querySelector<HTMLElement>(".cm-content")!;
const open = async (id: string) => {
  act(() => useSessionStore.setState({ activeSessionId: id } as never));
  await settle();
};
const chips = () => document.querySelectorAll("[data-testid='composer-quote']");

type Send = (...args: unknown[]) => Promise<void>;

async function show(running: boolean, sends: Record<string, Send>) {
  const sessions = [{ ...session("a"), status: running ? "running" : "idle" }, session("b")];
  useSessionStore.setState({
    connectionState: "connected",
    activeSessionId: "a",
    sessions,
    sessionsById: { a: sessions[0], b: sessions[1] },
    capabilities: {
      subagents: false,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "in-place",
      steer: true,
      addToTurn: true,
      addToTurnAttachments: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["default"],
    },
    ...sends,
  } as never);
  vi.spyOn(getCoreClient(), "query").mockRejectedValue(new Error("offline"));
  const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockImplementation((async (request: {
    name: string;
  }) => (request.name === "session.create" ? session("n") : {})) as never);
  render(
    <TooltipProvider>
      <Composer />
    </TooltipProvider>,
  );
  await settle();
  return dispatch;
}

const pickWay = async (name: RegExp) => {
  const trigger = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Ways to send"], button[aria-label="发送方式"]',
  )!;
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  await settle();
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
    name.test(el.textContent ?? ""),
  );
  fireEvent.click(item!);
  await settle();
};
const enter = async () => {
  fireEvent.keyDown(editor(), { key: "Enter", code: "Enter" });
  await settle();
};

const PROMPT = "> said\n\nwhy?";
const occurrences = (calls: unknown) => JSON.stringify(calls).split("> said").length - 1;

describe("sending quotes", () => {
  const paths = [
    { way: "normal send", running: false, method: "sendPrompt", go: enter },
    { way: "queue", running: true, method: "queuePrompt", go: enter },
    {
      way: "add to turn",
      running: true,
      method: "addToTurnPrompt",
      go: () => pickWay(/add to current turn|补充到当前回合/i),
    },
    {
      way: "steer",
      running: true,
      method: "steerPrompt",
      go: () => pickWay(/interrupt|steer|打断|插话|引导/i),
    },
  ];

  it.each(paths)("carries them once by $way", async ({ running, method, go }) => {
    const send = vi.fn<Send>(async () => {});
    updateDraft("session:a", "quotes", [quoted("1", "said")]);
    saveComposerDraft("session:a", "why?");
    await show(running, { [method]: send });
    await go();
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0])).toContain(JSON.stringify(PROMPT).slice(1, -1));
    expect(occurrences(send.mock.calls)).toBe(1);
    expect(readDraft("session:a").quotes).toEqual([]);
  });

  it("carries them once to a new thread", async () => {
    updateDraft("session:a", "quotes", [quoted("1", "said")]);
    saveComposerDraft("session:a", "why?");
    const dispatch = await show(false, {});
    await pickWay(/new thread|新会话|新对话/i);
    await settle();
    const prompts = dispatch.mock.calls.filter(([r]) => r.name === "session.prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]![0]).toMatchObject({ payload: { sessionId: "n", text: PROMPT } });
    expect(readDraft("session:a").quotes).toEqual([]);
  });

  it("sends a quote with no text, and removes one before sending", async () => {
    const send = vi.fn<Send>(async () => {});
    updateDraft("session:a", "quotes", [quoted("1", "drop me"), quoted("2", "said")]);
    await show(false, { sendPrompt: send });
    expect(chips()).toHaveLength(2);
    fireEvent.click(chips()[0]!.querySelector("button")!);
    expect(chips()).toHaveLength(1);
    await enter();
    expect(send.mock.calls[0]?.[0]).toBe("> said");
    expect(chips()).toHaveLength(0);
  });

  it("returns them to the thread they were sent from when sending fails", async () => {
    let fail!: (error: Error) => void;
    const send = () => new Promise<void>((_resolve, reject) => (fail = reject));
    updateDraft("session:a", "quotes", [quoted("1", "said")]);
    saveComposerDraft("session:a", "why?");
    await show(true, { queuePrompt: send });
    await enter();
    await open("b");
    updateDraft("session:b", "quotes", [quoted("2", "newer")]);
    updateDraft("session:a", "quotes", [quoted("3", "added since")]);
    await act(async () => fail(new Error("no")));
    await settle();
    expect(readDraft("session:a").quotes.map((q) => q.text)).toEqual(["said", "added since"]);
    expect(readDraft("session:b").quotes.map((q) => q.text)).toEqual(["newer"]);
  });
});
