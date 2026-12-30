import { computeWeightedTokens } from "../automation-service.ts";
import { DEFAULT_AUTOMATION_BUDGET_WEIGHTS } from "../mira-config.ts";

/** Assumed size of one more read; every tool result stays below it. */
const READ_TOKENS = 8_000;
const CONCLUSION_OUTPUT_TOKENS = 4_000;
/** Low on purpose, so code and CJK text are not underestimated. */
const BYTES_PER_TOKEN = 3;
const READ_TIME_SHARE = 2 / 3;

/** Prompt-side fields are disjoint; reasoning tokens are already part of `outputTokens`. */
export interface InvestigationStepTokens {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

/** Decides when an investigation must stop reading so that it can still state its findings. */
export class ExternalInvestigationBudget {
  private readonly maxTokens: number;
  private readonly maxDurationMs: number;
  private readDeadline = Number.POSITIVE_INFINITY;
  private usedTokens = 0;
  private context = 0;
  private cached = false;
  private pending = 0;
  private hasRead = false;
  private refused = false;

  constructor(limits: { readonly maxTokens: number; readonly maxDurationMs: number }) {
    this.maxTokens = limits.maxTokens;
    this.maxDurationMs = limits.maxDurationMs;
  }

  /** Starts the reading time; call it together with the turn's own timeout. */
  start(): void {
    this.readDeadline = Date.now() + this.maxDurationMs * READ_TIME_SHARE;
  }

  /** Weighted tokens spent so far. */
  get used(): number {
    return this.usedTokens;
  }

  get exceeded(): boolean {
    return this.usedTokens > this.maxTokens;
  }

  get readRefused(): boolean {
    return this.refused;
  }

  recordStep(tokens: InvestigationStepTokens): void {
    this.usedTokens += computeWeightedTokens(tokens);
    const cacheRead = tokens.cacheReadTokens ?? 0;
    this.cached = this.context > 0 && cacheRead >= this.context / 2;
    this.context =
      (tokens.inputTokens ?? 0) +
      cacheRead +
      (tokens.cacheWriteTokens ?? 0) +
      (tokens.outputTokens ?? 0);
    this.pending = 0;
  }

  recordRead(bytes: number): void {
    this.pending += Math.ceil(bytes / BYTES_PER_TOKEN);
  }

  /** The first read always passes: without it there is nothing to conclude from. */
  tryRead(): boolean {
    if (this.hasRead && (Date.now() >= this.readDeadline || !this.fitsAnotherRead())) {
      this.refused = true;
      return false;
    }
    this.hasRead = true;
    return true;
  }

  /** New owner guidance starts a new answer; what was spent stays spent. */
  restart(): void {
    this.refused = false;
  }

  /**
   * Leaves room for two more model steps after the read: the one that may ask for yet another read
   * and is refused, and the one that concludes. A step's usage counts before its tools run.
   */
  private fitsAnotherRead(): boolean {
    const added = this.pending + READ_TOKENS;
    const nextContext = this.context + added;
    const { cacheRead, cacheWrite } = DEFAULT_AUTOMATION_BUDGET_WEIGHTS;
    const steps = this.cached
      ? this.context * cacheRead + added * cacheWrite + nextContext * cacheRead
      : nextContext * 2;
    return this.usedTokens + steps + CONCLUSION_OUTPUT_TOKENS <= this.maxTokens;
  }
}
