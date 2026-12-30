/** Page loads ask for their origins in bursts; one card collects what arrives in this window. */
const BATCH_WINDOW_MS = 500;

/** `unanswered` refuses this time only; a later request asks again. */
export type SiteAnswer = "allow" | "deny" | "unanswered";

export interface SiteRequest {
  readonly origin: string;
  readonly url: string;
}

interface ScopeState {
  readonly approved: Set<string>;
  readonly declined: Set<string>;
  readonly waiting: Map<string, Promise<boolean>>;
  /** Bumped when the run ends, so its cancelled cards are not taken as refusals. */
  run: number;
  batch?: {
    readonly items: (SiteRequest & { readonly resolve: (allow: boolean) => void })[];
    readonly timer: NodeJS.Timeout;
  };
}

/**
 * Site approvals of one root session: each origin is asked about once, and origins needed
 * together share a card. A card never grows after it is shown.
 */
export class SiteApprovals {
  private readonly scopes = new Map<string, ScopeState>();

  constructor(
    private readonly ask: (scope: string, sites: readonly SiteRequest[]) => Promise<SiteAnswer>,
  ) {}

  isApproved(scope: string, origin: string): boolean {
    return this.scopes.get(scope)?.approved.has(origin) ?? false;
  }

  isDeclined(scope: string, origin: string): boolean {
    return this.scopes.get(scope)?.declined.has(origin) ?? false;
  }

  approve(scope: string, origin: string): void {
    const state = this.state(scope);
    state.declined.delete(origin);
    state.approved.add(origin);
  }

  /** Drop approvals a newer deny rule covers, so lifting the rule asks again. */
  revoke(isDenied: (scope: string, origin: string) => boolean): void {
    for (const [scope, { approved }] of this.scopes) {
      for (const origin of approved) {
        if (isDenied(scope, origin)) approved.delete(origin);
      }
    }
  }

  request(scope: string, site: SiteRequest): Promise<boolean> {
    const state = this.state(scope);
    if (state.approved.has(site.origin)) return Promise.resolve(true);
    if (state.declined.has(site.origin)) return Promise.resolve(false);
    const waiting = state.waiting.get(site.origin);
    if (waiting) return waiting;

    // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
    const promise = new Promise<boolean>((resolve) => {
      state.batch ??= {
        items: [],
        timer: setTimeout(() => void this.flush(scope, state), BATCH_WINDOW_MS),
      };
      state.batch.items.push({ ...site, resolve });
    });
    state.waiting.set(site.origin, promise);
    return promise;
  }

  /** The run stopped: drop what has not been shown and keep nothing from unanswered cards. */
  abandon(scope: string): void {
    const state = this.scopes.get(scope);
    if (!state) return;
    state.run++;
    if (!state.batch) return;
    clearTimeout(state.batch.timer);
    for (const item of state.batch.items) {
      state.waiting.delete(item.origin);
      item.resolve(false);
    }
    state.batch = undefined;
  }

  forget(scope: string): void {
    const state = this.scopes.get(scope);
    if (!state) return;
    this.scopes.delete(scope);
    if (!state.batch) return;
    clearTimeout(state.batch.timer);
    for (const item of state.batch.items) item.resolve(false);
  }

  dispose(): void {
    for (const scope of [...this.scopes.keys()]) this.forget(scope);
  }

  private state(scope: string): ScopeState {
    let state = this.scopes.get(scope);
    if (!state) {
      state = { approved: new Set(), declined: new Set(), waiting: new Map(), run: 0 };
      this.scopes.set(scope, state);
    }
    return state;
  }

  private async flush(scope: string, state: ScopeState): Promise<void> {
    const items = state.batch?.items ?? [];
    state.batch = undefined;
    const { run } = state;
    // The user may have approved some of them elsewhere while the batch was collecting.
    const open = items.filter((item) => !state.approved.has(item.origin));
    let answer: SiteAnswer = "unanswered";
    if (open.length > 0) {
      try {
        answer = await this.ask(scope, open);
      } catch {
        // Fail closed.
      }
    }
    for (const item of items) {
      const allow = state.approved.has(item.origin) || answer === "allow";
      if (allow) state.approved.add(item.origin);
      else if (answer === "deny" && state.run === run) state.declined.add(item.origin);
      state.waiting.delete(item.origin);
      item.resolve(allow);
    }
  }
}
