// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import "../src/i18n/index.ts";
import { ErrorCard } from "../src/components/stream/ErrorCard.tsx";
import { useSessionStore } from "../src/store/session-store.ts";

const QUOTA_ERROR =
  "Error: 429 rate limit exceeded for provider deepseek: quota exhausted, retry after 32 minutes";

const MODELS = [
  {
    ref: "deepseek/deepseek-v4.1-flash",
    provider: "deepseek",
    id: "deepseek-v4.1-flash",
    providerLabel: "DeepSeek",
    available: true,
    reasoningLevels: ["off", "low", "medium", "high"],
  },
  {
    ref: "magpie/devin/swe-2-1",
    provider: "magpie",
    id: "devin/swe-2-1",
    providerLabel: "Magpie",
    available: true,
    reasoningLevels: ["off", "low", "medium", "high"],
  },
];

describe("ErrorCard inline model switch", () => {
  let setSelectedModel: Mock;
  let onRetry: Mock;
  let onOpenModels: Mock;

  beforeEach(() => {
    setSelectedModel = vi.fn(async () => {});
    onRetry = vi.fn();
    onOpenModels = vi.fn();
    useSessionStore.setState({
      selectedModel: { provider: "deepseek", id: "deepseek-v4.1-flash" },
      pendingThinkingLevel: "medium",
      modelEntries: MODELS,
      setSelectedModel,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  const renderCard = () =>
    render(
      <ErrorCard
        messageId="msg-1"
        errorText={QUOTA_ERROR}
        hasAvailableModel
        modelLabel="deepseek-v4.1-flash"
        onRetry={onRetry}
        onOpenModels={onOpenModels}
      />,
    );

  it("opens the picker inline and switches the model before retrying", async () => {
    renderCard();
    expect(screen.getByText(/deepseek-v4\.1-flash/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("error-switch-model"));

    const confirm = await screen.findByRole("button", {
      name: /切换并重试|Switch and retry/,
    });
    expect(onOpenModels).not.toHaveBeenCalled();

    fireEvent.click(confirm);

    await waitFor(() => {
      expect(setSelectedModel).toHaveBeenCalledWith(
        { provider: "deepseek", id: "deepseek-v4.1-flash" },
        "medium",
      );
    });
    await waitFor(() => {
      expect(onRetry).toHaveBeenCalledWith("msg-1");
    });
  });

  it("closes the picker on cancel without switching or retrying", async () => {
    renderCard();
    fireEvent.click(screen.getByTestId("error-switch-model"));

    const cancel = await screen.findByRole("button", { name: /取消|Cancel/ });
    fireEvent.click(cancel);

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /切换并重试|Switch and retry/ })).toBeNull();
    });
    expect(setSelectedModel).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
  });
});
