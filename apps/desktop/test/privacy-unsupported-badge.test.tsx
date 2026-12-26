// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { PrivacyUnsupportedBadge } from "../src/components/composer/PrivacyUnsupportedBadge.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import type * as SessionStoreModule from "../src/store/session-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";

const query = vi.hoisted(() => vi.fn());

vi.mock("../src/store/session-store.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionStoreModule>()),
  getCoreClient: () => ({ query, onEvent: () => () => undefined }),
}));

beforeAll(async () => {
  await ensureLanguageLoaded("en");
  await i18n.changeLanguage("en");
});
afterEach(cleanup);

it("shows only for the selected provider whose engine cannot mask", async () => {
  query.mockResolvedValue({
    providers: [
      { id: "antigravity", reason: "runtime-unsupported" },
      { id: "deepseek", reason: "masked" },
      { id: "magpie", reason: "local" },
    ],
  });
  const select = (provider: string) =>
    useSessionStore.setState({
      connectionState: "connected",
      selectedModel: { provider, id: "m" },
    } as never);
  select("antigravity");
  render(<PrivacyUnsupportedBadge />);
  await screen.findByRole("button", { name: "No masking" });
  for (const provider of ["deepseek", "magpie"]) {
    select(provider);
    await waitFor(() => expect(screen.queryByRole("button", { name: "No masking" })).toBeNull());
  }
});
