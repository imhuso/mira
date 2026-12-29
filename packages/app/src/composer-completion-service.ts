import type { Kernel } from "@mira/kernel";
import {
  COMPOSER_COMPLETION_CONTRIBUTION_POINT,
  type ComposerCompletionPrompt,
  type ComposerCompletionProvider,
  type ComposerCompletionResult,
} from "@mira/ui-api";
import type { PromptHistoryService } from "./prompt-history-service.ts";
import { isInboxDelivery } from "./session-inbox.ts";

const HISTORY_PAGE = 500;
/** As many prompts as the history keeps by default. */
const HISTORY_LIMIT = 20_000;
/** Text before the caret passed to providers. */
const BEFORE_LIMIT = 20_000;

/** Asks the contributed completion providers and feeds them the prompt history. */
export class ComposerCompletionService {
  private readonly kernel: Kernel;
  private readonly history: PromptHistoryService;
  /** Providers that got the history, or are getting it. */
  private readonly primed = new WeakMap<ComposerCompletionProvider, Promise<void>>();

  constructor(kernel: Kernel, history: PromptHistoryService) {
    this.kernel = kernel;
    this.history = history;
    history.onRecorded((text) => {
      for (const provider of this.providers()) {
        if (this.primed.has(provider)) provider.learn?.([{ text, count: 1 }]);
      }
    });
  }

  async complete(before: string): Promise<ComposerCompletionResult> {
    const tail = before.slice(-BEFORE_LIMIT);
    if (!tail.trim()) return { suffix: null };
    for (const provider of this.providers()) {
      await this.prime(provider);
      const suffix = await provider.complete(tail);
      if (suffix) return { suffix };
    }
    return { suffix: null };
  }

  private providers(): readonly ComposerCompletionProvider[] {
    return this.kernel.contributions.getAll<ComposerCompletionProvider>(
      COMPOSER_COMPLETION_CONTRIBUTION_POINT,
    );
  }

  private prime(provider: ComposerCompletionProvider): Promise<void> {
    let task = this.primed.get(provider);
    if (!task) {
      task = this.feedHistory(provider);
      this.primed.set(provider, task);
      task.catch(() => this.primed.delete(provider));
    }
    return task;
  }

  private async feedHistory(provider: ComposerCompletionProvider): Promise<void> {
    if (!provider.learn) return;
    const pages: (readonly ComposerCompletionPrompt[])[] = [];
    for (let offset = 0; offset < HISTORY_LIMIT; offset += HISTORY_PAGE) {
      const page = await this.history.search({ limit: HISTORY_PAGE, offset });
      pages.push(page);
      if (page.length < HISTORY_PAGE) break;
    }
    // The search returns the newest first.
    for (const page of pages.reverse()) {
      // Older versions could record a retried background delivery as a prompt.
      provider.learn(page.filter(({ text }) => !isInboxDelivery(text)).reverse());
      // Let other requests run between batches.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}
