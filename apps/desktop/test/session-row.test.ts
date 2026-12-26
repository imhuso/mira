import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { SessionRow } from "../src/components/sidebar/SessionRow.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import {
  useSessionStore,
  type SessionSummary,
} from "../src/store/session-store.ts";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: overrides.id ?? "s-1",
    runtimeId: overrides.runtimeId ?? "pi",
    cwd: overrides.cwd ?? "/repo/mira",
    status: overrides.status ?? "idle",
    createdAt: overrides.createdAt ?? 100,
    ...overrides,
  };
}

describe("SessionRow layering", () => {
  it("layers quick actions (archive/more) above the full-row select button so clicks are not intercepted", () => {
    useSessionStore.setState({ runtimeId: "pi", runtimes: [] });

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionRow, {
          session: makeSession({ id: "s-layer", status: "running" }),
          title: "Running thread",
          active: true,
          needsApproval: false,
          subagentCount: 1,
          onToggleSubagents: () => {},
          onSelect: () => {},
          onRename: () => {},
          onTogglePin: () => {},
          onArchive: () => {},
          onDispose: () => {},
        }),
      ),
    );

    // Quick-action container (More + Archive) must sit above the z-[1] select button.
    expect(html).toMatch(
      /<div data-no-session-drag="true" class="[^"]*\babsolute\b[^"]*\bz-\[2\](?=\s|")/,
    );
    // Subagent toggle button sits above the running backdrop.
    expect(html).toMatch(
      /data-session-subagents-toggle="true"[^>]*class="[^"]*\brelative\b[^"]*\bz-\[1\](?=\s|")/,
    );
  });

  it("marks archived rows with a non-interactive archived badge", () => {
    useSessionStore.setState({ runtimeId: "pi", runtimes: [] });

    const rowProps = {
      title: "Archived thread",
      active: false,
      needsApproval: false,
      onSelect: () => {},
      onRename: () => {},
      onTogglePin: () => {},
      onArchive: () => {},
      onDispose: () => {},
    };
    const archived = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionRow, {
          ...rowProps,
          session: makeSession({ id: "s-archived", archived: true }),
        }),
      ),
    );
    const live = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SessionRow, {
          ...rowProps,
          session: makeSession({ id: "s-live", archived: false }),
        }),
      ),
    );

    expect(archived).toContain('data-session-archived-badge="true"');
    expect(live).not.toContain("data-session-archived-badge");
  });
});
