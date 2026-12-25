// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserPromptDisplay } from "@mira/ui-api";
import { ArchivedThreadPreview } from "../src/components/archived/ArchivedThreadPreview.tsx";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import { RewindPicker } from "../src/components/stream/RewindPicker.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import {
  resetSessionStore,
  useSessionStore,
  type SessionSummary,
} from "../src/store/session-store.ts";
import type { ChatMessage } from "../src/store/session/types.ts";

// jsdom has no layout, so the real virtualizer would render no rows.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 96,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 96 })),
    measureElement: () => {},
  }),
}));

const LEGACY_TEXT =
  '<skill name="issue-to-work" location="/Users/me/skills/issue-to-work/SKILL.md">\nSECRET SKILL BODY\n</skill>\n\n#12 Legacy title';

const DISPLAY: UserPromptDisplay = {
  kind: "start-work",
  skills: [{ name: "issue-to-work", description: "Issue workflow" }],
  issues: [
    {
      key: "o/r#12",
      number: "#12",
      title: "Fix login",
      labels: ["bug"],
      url: "https://example.com/12",
      body: "Issue **body** text",
      comments: [{ author: "amy", body: "Comment _reply_", createdAt: "2026-01-02T03:04:05Z" }],
    },
  ],
  extraPrompt: "Keep it small",
};

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "u1",
    role: "user",
    text: LEGACY_TEXT,
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "done",
    timestamp: 1000,
    ...overrides,
  };
}

function renderMessage(overrides: Partial<ChatMessage>) {
  return render(
    <TooltipProvider>
      <MessageBody message={message(overrides)} textSizeClass="text-[14px]" />
    </TooltipProvider>,
  );
}

function expectNoSkillContent(container: HTMLElement) {
  expect(container.innerHTML).not.toContain("SECRET SKILL BODY");
  expect(container.innerHTML).not.toContain("SKILL.md");
}

const writeText = vi.fn(async (_text: string) => {});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(() => {
  cleanup();
  resetSessionStore();
});

describe("structured start message", () => {
  it("shows skill, issue, and note while keeping details collapsed", () => {
    const { container } = renderMessage({ display: DISPLAY });
    const capsule = container.querySelector('[data-slash-token="skill"]');
    expect(capsule?.getAttribute("aria-label")).toBe("/issue-to-work: Issue workflow");
    for (const text of ["#12", "Fix login", "bug", "Keep it small"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(container.textContent).not.toContain("Issue body text");
    expect(container.textContent).not.toContain("Comment reply");
    expectNoSkillContent(container);
  });

  it("marks GitHub issues with the GitHub icon and others without it", () => {
    const issue = { key: "o/r#12", number: "#12", title: "Fix login" };
    const { container } = renderMessage({
      display: {
        kind: "start-work",
        issues: [
          { ...issue, url: "https://github.com/o/r/issues/12" },
          { ...issue, key: "local:1", providerLabel: "Local" },
        ],
      },
    });
    const origins = [...container.querySelectorAll("[data-issue-origin]")];
    expect(origins.map((el) => el.getAttribute("data-issue-origin"))).toEqual(["github", "local"]);
    expect(origins[0]?.querySelector("svg")).toBeTruthy();
  });

  it("renders description and comments as Markdown once expanded", () => {
    const { container } = renderMessage({ display: DISPLAY });
    const trigger = screen.getByRole("button", { name: "Show description and comments" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("strong")?.textContent).toBe("body");
    expect(container.querySelector("em")?.textContent).toBe("reply");
    expect(screen.getByText("amy")).toBeTruthy();
    expectNoSkillContent(container);
  });

  it("reveals and copies the full prompt only on request", async () => {
    renderMessage({ display: DISPLAY });
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenLastCalledWith(
      "/issue-to-work\n#12 Fix login [bug]\nKeep it small",
    );

    fireEvent.click(screen.getByRole("button", { name: "View full prompt" }));
    expect(screen.getByTestId("start-full-prompt").textContent).toBe(LEGACY_TEXT);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy full prompt" }));
    });
    expect(writeText).toHaveBeenLastCalledWith(LEGACY_TEXT);
  });

  it("uses the recorded prompt text and folds generic instructions", () => {
    const { container } = renderMessage({
      text: "/start tidy up",
      display: {
        kind: "start-work",
        instructions: "Read the **docs** first",
        extraPrompt: "tidy up",
        promptText: "FULL SENT PROMPT",
      },
    });
    expect(screen.getByText("tidy up")).toBeTruthy();
    expect(container.querySelector("strong")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show start instructions" }));
    expect(container.querySelector("strong")?.textContent).toBe("docs");
    fireEvent.click(screen.getByRole("button", { name: "View full prompt" }));
    expect(screen.getByTestId("start-full-prompt").textContent).toBe("FULL SENT PROMPT");
  });
});

describe("messages without display data", () => {
  it("shows older start messages as a skill plus the remaining text", () => {
    const { container } = renderMessage({ programmatic: true });
    expect(container.querySelector('[data-slash-token="skill"]')?.textContent).toBe(
      "/issue-to-work",
    );
    expect(screen.getByTestId("user-bubble-body").textContent).toContain("Legacy title");
    expectNoSkillContent(container);

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenLastCalledWith("/issue-to-work\n#12 Legacy title");

    fireEvent.click(screen.getByRole("button", { name: "View full prompt" }));
    expect(screen.getByTestId("start-full-prompt").textContent).toBe(LEGACY_TEXT);
  });

  it("keeps a skill block typed by the user verbatim", () => {
    const { container } = renderMessage({});
    expect(screen.getByTestId("user-bubble-body").textContent).toContain("SECRET SKILL BODY");
    expect(container.querySelector('[data-slash-token="skill"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "View full prompt" })).toBeNull();
  });
});

describe("previews", () => {
  it("keeps the archived preview free of skill content", () => {
    const session: SessionSummary = {
      id: "s1",
      runtimeId: "pi",
      cwd: "/repo",
      status: "idle",
      createdAt: 1000,
    };
    useSessionStore.setState({
      messagesBySession: {
        s1: [
          message({ id: "u1", display: DISPLAY }),
          message({ id: "u2", programmatic: true }),
          message({ id: "u3", text: "ordinary message" }),
        ],
      },
    });
    const noop = () => {};
    const { container } = render(
      <TooltipProvider>
        <ArchivedThreadPreview
          session={session}
          title="Archived"
          project={{ key: "/repo", name: "repo", fullPath: "/repo" }}
          isTeamMode={false}
          onRestoreAndOpen={noop}
          onRestoreOnly={noop}
          onCopyId={noop}
          onRequestDelete={noop}
        />
      </TooltipProvider>,
    );
    expect(container.querySelectorAll('[data-slash-token="skill"]')).toHaveLength(2);
    expect(screen.getByText("Fix login")).toBeTruthy();
    expect(screen.getByText("#12 Legacy title")).toBeTruthy();
    expect(screen.getByText("ordinary message")).toBeTruthy();
    expectNoSkillContent(container);
  });

  it("keeps the rewind list free of skill content", () => {
    Element.prototype.scrollIntoView = () => {};
    render(
      <TooltipProvider>
        <RewindPicker
          open
          messages={[
            message({ id: "u1", display: DISPLAY }),
            message({ id: "u2", programmatic: true }),
          ]}
          meta={new Map()}
          onPick={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>,
    );
    const rows = screen.getAllByRole("option").map((row) => row.textContent);
    expect(rows[0]).toContain("Fix login");
    expect(rows[1]).toContain("#12 Legacy title");
    expectNoSkillContent(document.body);
  });
});
