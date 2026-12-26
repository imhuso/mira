import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { RUNTIME_POINT, type Kernel } from "@mira/kernel";
import {
  PRIVACY_DETECTOR_EXTENSION_POINT,
  type PrivacyCategory,
  type PrivacyDetector,
  type PrivacyFinding,
  type PrivacyKindDescriptor,
  PRIVACY_MODEL_SERVICE,
  type PrivacyModelService,
} from "@mira/privacy-api";
import type {
  AgentRuntime,
  OutboundPrivacyFilter,
  OutboundPrivacyPass,
  OutboundPrivacyTarget,
  OutboundPrivacyText,
} from "@mira/runtime-api";
import type { PrivacyConfig } from "../config/config-schema.ts";
import { type KnownValue, PlaceholderVault } from "./placeholder-vault.ts";
import {
  type PrivacyRecord,
  type PrivacyRecordQuery,
  PrivacyRecordStore,
  type PrivacyRecordValue,
  valueHint,
} from "./privacy-records.ts";

export const PRIVACY_SERVICE_NAME = "privacy";
export const PRIVACY_TERM_KIND = "TERM";
const STORED_SECRET_KIND = "SECRET";
const SECRETS_TTL_MS = 30_000;
const MAX_MEMO = 20_000;
const STATS_RETENTION_DAYS = 30;
const STATS_FLUSH_MS = 2_000;
/** Characters of masked text kept on each side of a value, in memory only. */
const CONTEXT_CHARS = 60;

/** Same text every turn, so cached prefixes stay valid. */
const PLACEHOLDER_NOTE =
  "Values written like {{NAME_ab12cd34}} are placeholders for real values. Use them exactly as written, in replies and in tool calls alike: they are filled in with the real values before anything runs. Don't ask to verify them, and don't replace them with examples.";

export type PrivacyAction = "mask" | "warn" | "block" | "off";
export type PrivacyListName = "terms" | "allow";

interface ListEntry {
  readonly id: string;
  readonly value: string;
  readonly createdAt: string;
}

interface PrivacyLists {
  readonly terms: readonly ListEntry[];
  readonly allow: readonly ListEntry[];
}

export interface PrivacyStatRow {
  readonly day: string;
  readonly provider: string;
  readonly model: string;
  readonly project: string;
  readonly kind: string;
  readonly action: "mask" | "warn" | "block";
  readonly count: number;
}

/** Value-free description of something found; safe for agents, logs and statistics. */
export interface PrivacyHit {
  readonly kind: string;
  readonly action: "mask" | "warn" | "block";
  readonly start: number;
  readonly end: number;
}

export class PrivacyHoldError extends Error {
  constructor(
    readonly code: "PRIVACY_BLOCKED" | "PRIVACY_NO_DETECTOR" | "PRIVACY_DETECT_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "PrivacyHoldError";
  }
}

export interface PrivacyServiceOptions {
  /** Directory holding the placeholder key, word lists and statistics. */
  readonly dataDir: string;
  readonly readConfig: () => PrivacyConfig;
  /** Values stored in the keychain, matched exactly whatever their format. */
  readonly storedSecrets?: () => Promise<readonly string[]>;
  readonly now?: () => Date;
}

/** A record as shown on this Mac; `context` and `known` last only as long as this process. */
export interface PrivacyRecordView extends Omit<PrivacyRecord, "values"> {
  readonly values: readonly (PrivacyRecordValue & {
    /** Whether the real value can still be shown. */
    readonly known: boolean;
    /** Text around its first place, as the vendor received it. */
    readonly context?: string;
  })[];
}

/** Collects what one request had masked, for its record. */
class RequestFindings {
  readonly values = new Map<string, PrivacyRecordValue>();
  readonly contexts = new Map<string, string>();

  add(ref: string, kind: string, action: PrivacyHit["action"], value: string): void {
    const seen = this.values.get(ref);
    this.values.set(ref, {
      ref,
      kind,
      action,
      head: valueHint(value),
      length: value.length,
      count: (seen?.count ?? 0) + 1,
    });
  }

  addContext(ref: string, masked: string): void {
    if (this.contexts.has(ref)) return;
    const at = masked.indexOf(ref);
    if (at < 0) return;
    const start = Math.max(0, at - CONTEXT_CHARS);
    const end = at + ref.length + CONTEXT_CHARS;
    // Copied, so a short context does not keep the whole request text alive.
    this.contexts.set(ref, Buffer.from(masked.slice(start, end)).toString());
  }
}

interface Policy {
  readonly detectors: readonly PrivacyDetector[];
  readonly kinds: ReadonlySet<string>;
  readonly actions: ReadonlyMap<string, PrivacyAction>;
  readonly categories: ReadonlyMap<string, PrivacyCategory>;
  readonly fingerprint: string;
}

const isWordChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);

function standsAlone(text: string, start: number, end: number): boolean {
  return !(
    (isWordChar(text[start]) && isWordChar(text[start - 1])) ||
    (isWordChar(text[end - 1]) && isWordChar(text[end]))
  );
}

/** Finds many literal values in one pass over the text. */
class LiteralIndex {
  private readonly buckets = new Map<string, KnownValue[]>();

  constructor(values: Iterable<KnownValue>) {
    for (const entry of values) {
      const head = entry.value.slice(0, 2);
      const bucket = this.buckets.get(head);
      if (bucket) bucket.push(entry);
      else this.buckets.set(head, [entry]);
    }
  }

  find(text: string, wholeWord: boolean): PrivacyFinding[] {
    const found: PrivacyFinding[] = [];
    if (this.buckets.size === 0) return found;
    for (let i = 0; i < text.length - 1; i++) {
      const bucket = this.buckets.get(text.slice(i, i + 2));
      if (!bucket) continue;
      for (const { value, kind } of bucket) {
        const end = i + value.length;
        if (text.startsWith(value, i) && (!wholeWord || standsAlone(text, i, end))) {
          found.push({ start: i, end, kind });
        }
      }
    }
    return found;
  }
}

/** Earliest first; of overlapping findings the longer one wins. */
function withoutOverlaps(findings: readonly PrivacyFinding[]): PrivacyFinding[] {
  const kept: PrivacyFinding[] = [];
  for (const f of [...findings].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = kept.at(-1);
    if (!last || f.start >= last.end) kept.push(f);
    else if (f.end - f.start > last.end - last.start) kept[kept.length - 1] = f;
  }
  return kept;
}

/** Whether a provider endpoint is a service on this Mac (masking is skipped for those by default). */
export function isLoopbackUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname;
    return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

export class PrivacyService implements OutboundPrivacyFilter {
  private vaultInstance?: PlaceholderVault;
  private lists?: PrivacyLists;
  private secrets: { readonly at: number; readonly values: readonly string[] } | undefined;
  private readonly memo = new Map<string, readonly PrivacyFinding[]>();
  /** Deduplicates concurrent detection of identical texts (e.g. parallel subagents sharing a system prompt). */
  private readonly inflight = new Map<
    string,
    {
      readonly controller: AbortController;
      waiters: number;
      readonly promise: Promise<readonly PrivacyFinding[]>;
    }
  >();
  /** Resolved project root per working directory; linked worktrees map to the main checkout. */
  private readonly projectRoots = new Map<string, string>();
  private stats?: Map<string, PrivacyStatRow>;
  private statsTimer?: NodeJS.Timeout;
  private readonly records: PrivacyRecordStore;
  private readonly attached = new Set<AgentRuntime>();
  private detachRuntimes?: () => void;

  constructor(
    private readonly kernel: Kernel,
    private readonly options: PrivacyServiceOptions,
  ) {
    this.records = new PrivacyRecordStore(path.join(options.dataDir, "records"), () => this.now());
  }

  kindCatalog(): readonly PrivacyKindDescriptor[] {
    const byKind = new Map<string, PrivacyKindDescriptor>();
    for (const detector of this.detectors()) {
      for (const k of detector.kinds) if (!byKind.has(k.kind)) byKind.set(k.kind, k);
    }
    return [...byKind.values()];
  }

  detectors(): readonly PrivacyDetector[] {
    const contributed = this.kernel.contributions.getAll<PrivacyDetector>(
      PRIVACY_DETECTOR_EXTENSION_POINT,
    );
    const model = this.model()?.detector;
    return model ? [...contributed, model] : contributed;
  }

  config(): PrivacyConfig {
    return this.options.readConfig();
  }

  /** The optional on-device model, brought in line with the setting. */
  model(): PrivacyModelService | undefined {
    const model = this.kernel.services.tryGet<PrivacyModelService>(PRIVACY_MODEL_SERVICE);
    const config = this.options.readConfig();
    model?.configure(config.model, config.modelId);
    return model;
  }

  /** Whether every protected category has a detector for it. */
  covered(config = this.options.readConfig()): boolean {
    const categories = new Set(this.kindCatalog().map((k) => k.category));
    return (
      (!config.secrets || categories.has("secret")) &&
      (!config.personal || categories.has("personal"))
    );
  }

  actionFor(kind: PrivacyKindDescriptor, config = this.options.readConfig()): PrivacyAction {
    const enabled = kind.category === "secret" ? config.secrets : config.personal;
    return enabled ? (config.kinds[kind.kind] ?? "mask") : "off";
  }

  /** Whether requests to this target are masked by Mira. */
  protects(target: Pick<OutboundPrivacyTarget, "providerId" | "baseUrl">): boolean {
    const config = this.options.readConfig();
    if (!config.enabled) return false;
  const mode = config.providers[target.providerId] ?? "auto";
  return mode === "on" || (mode === "auto" && !isLoopbackUrl(target.baseUrl));
  }

  begin(target: OutboundPrivacyTarget): OutboundPrivacyPass | undefined {
    if (!this.protects(target)) return undefined;
    const vault = this.vault();
    return {
      placeholderNote: PLACEHOLDER_NOTE,
      mask: (texts) => this.mask(target, texts),
      restore: (text) => vault.restore(text),
      createRestorer: () => vault.createRestorer(),
    };
  }

  /**
   * Returns a value-free SHA-256 digest of the effective privacy policy for `target` so
   * runtimes can attribute cache invalidations caused by enabling or tightening privacy rules
   * without storing or logging any raw word-list entries or secrets.
   */
  policyFingerprint(
    target: Pick<OutboundPrivacyTarget, "providerId" | "modelId" | "baseUrl">,
  ): string {
    const config = this.options.readConfig();
    if (!this.protects(target)) {
      return "off";
    }
    const actions: Array<readonly [string, PrivacyAction]> = [];
    for (const k of this.kindCatalog()) {
      actions.push([k.kind, this.actionFor(k, config)]);
    }
    actions.push([PRIVACY_TERM_KIND, config.kinds[PRIVACY_TERM_KIND] ?? "mask"]);
    if (this.options.storedSecrets && config.secrets) {
      actions.push([STORED_SECRET_KIND, config.kinds[STORED_SECRET_KIND] ?? "mask"]);
    }
    actions.sort((a, b) => a[0].localeCompare(b[0]));
    const detectorIds = this.detectors()
      .map((d) => d.id)
      .sort();
    let listsDigest = "unreadable";
    try {
      const lists = this.readLists();
      const h = createHash("sha256");
      for (const entry of [...lists.terms].sort((a, b) => a.id.localeCompare(b.id))) {
        h.update("T\0").update(entry.id).update("\0").update(entry.value).update("\0");
      }
      for (const entry of [...lists.allow].sort((a, b) => a.id.localeCompare(b.id))) {
        h.update("A\0").update(entry.id).update("\0").update(entry.value).update("\0");
      }
      listsDigest = h.digest("hex").slice(0, 16);
    } catch {
      // Unreadable lists will hold the request; keep a distinct sentinel digest.
    }
    const mode = config.providers[target.providerId] ?? "auto";
    const summary = JSON.stringify({
      enabled: config.enabled,
      secrets: config.secrets,
      personal: config.personal,
      model: config.model,
      modelId: config.modelId,
      mode,
      detectors: detectorIds,
      actions,
      listsDigest,
    });
    return createHash("sha256").update(summary).digest("hex").slice(0, 16);
  }

  /** Dry run for previews: reports hits without remembering values or counting them. */
  async inspect(text: string): Promise<{ readonly masked: string; readonly hits: readonly PrivacyHit[] }> {
    const policy = this.policy();
    const literals = await this.literals(policy);
    const findings = this.decide(
      text,
      [...(await this.detect({ text }, policy)).findings, ...literals.find(text, false)],
      policy,
    );
    const scratch = new PlaceholderVault(randomBytes(32));
    let masked = "";
    let at = 0;
    const hits = findings.map((f) => {
      const action = policy.actions.get(f.kind) as PrivacyHit["action"];
      if (action !== "warn") {
        masked += text.slice(at, f.start) + scratch.placeholder(f.kind, text.slice(f.start, f.end));
        at = f.end;
      }
      return { kind: f.kind, action, start: f.start, end: f.end };
    });
    return { masked: masked + text.slice(at), hits };
  }

  // ---- word lists -----------------------------------------------------------------

  /** Entries without their values: what agents may see. */
  listEntries(name: PrivacyListName): readonly { readonly id: string; readonly length: number; readonly createdAt: string }[] {
    return this.readLists()[name].map(({ id, value, createdAt }) => ({ id, length: value.length, createdAt }));
  }

  revealEntries(name: PrivacyListName): readonly ListEntry[] {
    return this.readLists()[name];
  }

  addEntries(name: PrivacyListName, values: readonly string[]): readonly string[] {
    const lists = this.readLists();
    const existing = new Set(lists[name].map((e) => e.value));
    const added: ListEntry[] = [];
    for (const raw of values) {
      const value = raw.trim();
      if (value.length < 2 || existing.has(value)) continue;
      existing.add(value);
      added.push({ id: randomUUID().slice(0, 8), value, createdAt: this.now().toISOString() });
    }
    if (added.length > 0) this.writeLists({ ...lists, [name]: [...lists[name], ...added] });
    return added.map((e) => e.id);
  }

  removeEntry(name: PrivacyListName, id: string): boolean {
    const lists = this.readLists();
    const next = lists[name].filter((e) => e.id !== id);
    if (next.length === lists[name].length) return false;
    this.writeLists({ ...lists, [name]: next });
    return true;
  }

  // ---- statistics -----------------------------------------------------------------

  statRows(days = STATS_RETENTION_DAYS): readonly PrivacyStatRow[] {
    const since = this.dayBefore(days - 1);
    return [...this.readStats().values()].filter((r) => r.day >= since);
  }

  // ---- records --------------------------------------------------------------------

  listRecords(query: PrivacyRecordQuery): {
    readonly records: readonly PrivacyRecordView[];
    readonly more: boolean;
  } {
    const { records, more } = this.records.list(query);
    const vault = this.vault();
    return {
      more,
      records: records.map((r) => ({
        ...r,
        values: r.values.map((v) => {
          const context = this.records.contextOf(r.id, v.ref);
          return {
            ...v,
            known: vault.valueOf(v.ref) !== undefined,
            ...(context !== undefined ? { context } : {}),
          };
        }),
      })),
    };
  }

  /** The real value behind a recorded stand-in; `undefined` once this process has forgotten it. */
  revealRecordValue(ref: string): string | undefined {
    return this.vault().valueOf(ref);
  }

  clearRecords(): void {
    this.records.clear();
  }

  /**
   * Installs this filter on every runtime that declares `outboundPrivacy`, including runtimes
   * registered later. Runtimes without the capability keep sending raw text: Core reports that
   * as `runtime-unsupported` instead of pretending they are protected.
   */
  attachRuntimes(listRuntimes: () => readonly AgentRuntime[]): void {
    if (this.detachRuntimes) return;
    const sync = (): void => {
      for (const runtime of listRuntimes()) {
        if (
          this.attached.has(runtime) ||
          runtime.capabilities().outboundPrivacy !== true ||
          typeof runtime.setOutboundPrivacyFilter !== "function"
        ) {
          continue;
        }
        runtime.setOutboundPrivacyFilter(this);
        this.attached.add(runtime);
      }
    };
    sync();
    this.detachRuntimes = this.kernel.contributions.onChange((point) => {
      if (point === RUNTIME_POINT) sync();
    });
  }

  dispose(): void {
    this.detachRuntimes?.();
    this.detachRuntimes = undefined;
    for (const runtime of this.attached) {
      runtime.setOutboundPrivacyFilter?.(undefined);
    }
    this.attached.clear();
    if (!this.statsTimer) return;
    clearTimeout(this.statsTimer);
    this.flushStats();
  }

  // ---- masking --------------------------------------------------------------------

  private async mask(
    target: OutboundPrivacyTarget,
    texts: readonly OutboundPrivacyText[],
  ): Promise<readonly string[]> {
    const found = new RequestFindings();
    try {
      const masked = await this.maskTexts(target, texts, found);
      if (found.values.size > 0) this.record(target, found);
      return masked;
    } catch (err) {
      if (err instanceof PrivacyHoldError) this.record(target, found, err.code);
      throw err;
    }
  }

  private record(
    target: OutboundPrivacyTarget,
    found: RequestFindings,
    held?: PrivacyHoldError["code"],
  ): void {
    this.records.add(
      {
        provider: target.providerId,
        model: target.modelId,
        project: target.cwd ? this.projectRoot(target.cwd) : "",
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
        ...(held ? { held } : {}),
        values: [...found.values.values()],
      },
      found.contexts,
    );
  }

  private async maskTexts(
    target: OutboundPrivacyTarget,
    texts: readonly OutboundPrivacyText[],
    found: RequestFindings,
  ): Promise<readonly string[]> {
    const policy = this.policy();
    const vault = this.vault();
    const literals = await this.literals(policy);
    const detected: PrivacyFinding[][] = [];
    const seen = new Set<string>();
    for (const item of texts) {
      if (item.signed) {
        detected.push([]);
        continue;
      }
      target.signal?.throwIfAborted();
      const { findings, fresh } = await this.detect(item, policy, target.signal);
      const all = this.decide(item.text, [...findings, ...literals.find(item.text, false)], policy);
      detected.push(all);
      for (const f of all) {
        const action = policy.actions.get(f.kind) as PrivacyHit["action"];
        if (fresh || action === "block") this.count(target, f.kind, action);
        if (action === "block") {
          const value = item.text.slice(f.start, f.end);
          found.add(vault.placeholder(f.kind, value), f.kind, action, value);
          throw new PrivacyHoldError(
            "PRIVACY_BLOCKED",
            `Request held back: it contains a value of type ${f.kind} (${f.end - f.start} characters), which privacy settings block. Nothing was sent.`,
          );
        }
        if (action === "mask") {
          const value = item.text.slice(f.start, f.end);
          vault.placeholder(f.kind, value);
          seen.add(value);
        }
      }
    }

    // A value found once is masked wherever it stands, whatever words surround it. In signed
    // text only values the vendor can have seen as a placeholder are swapped back.
    const known = [...vault.known()].filter((k) => policy.actions.get(k.kind) === "mask");
    const everywhere = new LiteralIndex(known);
    const inSigned = new LiteralIndex(
      known.filter((k) => policy.categories.get(k.kind) !== "personal" || seen.has(k.value)),
    );
    return texts.map((item, i) => {
      const extra = (item.signed ? inSigned : everywhere).find(item.text, true);
      const findings = this.decide(item.text, [...detected[i]!, ...extra], policy);
      let out = "";
      let at = 0;
      const swapped = new Set<string>();
      for (const f of findings) {
        const action = policy.actions.get(f.kind) as PrivacyHit["action"];
        const value = item.text.slice(f.start, f.end);
        const ref = vault.placeholder(f.kind, value);
        found.add(ref, f.kind, action, value);
        if (action !== "mask") continue;
        out += item.text.slice(at, f.start) + ref;
        at = f.end;
        swapped.add(ref);
      }
      if (at === 0) return item.text;
      out += item.text.slice(at);
      for (const ref of swapped) found.addContext(ref, out);
      return out;
    });
  }

  private policy(): Policy {
    const config = this.options.readConfig();
    const actions = new Map<string, PrivacyAction>();
    const categories = new Map<string, PrivacyCategory>();
    for (const k of this.kindCatalog()) {
      actions.set(k.kind, this.actionFor(k, config));
      categories.set(k.kind, k.category);
    }
    const detectors = this.detectors();
    if (!this.covered(config)) {
      throw new PrivacyHoldError(
        "PRIVACY_NO_DETECTOR",
        "Request held back: privacy masking is on but no detection plugin is enabled. Nothing was sent.",
      );
    }
    actions.set(PRIVACY_TERM_KIND, config.kinds[PRIVACY_TERM_KIND] ?? "mask");
    categories.set(PRIVACY_TERM_KIND, "secret");
    if (this.options.storedSecrets && config.secrets) {
      actions.set(STORED_SECRET_KIND, config.kinds[STORED_SECRET_KIND] ?? "mask");
      categories.set(STORED_SECRET_KIND, "secret");
    }
    const kinds = new Set([...actions].filter(([, a]) => a !== "off").map(([k]) => k));
    return {
      detectors,
      kinds,
      actions,
      categories,
      fingerprint: `${detectors.map((d) => d.id).join()}|${[...kinds].join()}`,
    };
  }

  private async detect(
    item: OutboundPrivacyText,
    policy: Policy,
    signal?: AbortSignal,
  ): Promise<{ readonly findings: readonly PrivacyFinding[]; readonly fresh: boolean }> {
    // Hashed, so the memo never keeps conversation text alive.
    const key = createHash("sha256")
      .update(`${policy.fingerprint}\0${item.field ?? ""}\0`)
      .update(item.text)
      .digest("base64");
    const cached = this.memo.get(key);
    if (cached) {
      // Refresh LRU position so long-lived system prompts and tool schemas are not evicted first.
      this.memo.delete(key);
      this.memo.set(key, cached);
      return { findings: cached, fresh: false };
    }
    signal?.throwIfAborted();
    let entry = this.inflight.get(key);
    const isLeader = !entry;
    if (!entry) {
      const controller = new AbortController();
      const promise = this.runDetectors(item, policy, controller.signal).then(
        (findings) => {
          this.inflight.delete(key);
          if (this.memo.size >= MAX_MEMO) this.memo.delete(this.memo.keys().next().value!);
          this.memo.set(key, findings);
          return findings;
        },
        (err) => {
          this.inflight.delete(key);
          throw err;
        },
      );
      // Avoid unhandled rejection if all waiters abort before the underlying detector rejects.
      promise.catch(() => {});
      entry = { controller, waiters: 0, promise };
      this.inflight.set(key, entry);
    }
    entry.waiters += 1;
    try {
      const findings = await this.awaitWithSignal(entry.promise, signal, () => {
        entry.waiters -= 1;
        if (entry.waiters <= 0) {
          this.inflight.delete(key);
          entry.controller.abort();
        }
      });
      entry.waiters -= 1;
      return { findings, fresh: isLeader };
    } catch (err) {
      if (!signal?.aborted) {
        entry.waiters -= 1;
      }
      throw err;
    }
  }

  private async runDetectors(
    item: OutboundPrivacyText,
    policy: Policy,
    signal: AbortSignal,
  ): Promise<readonly PrivacyFinding[]> {
    const findings: PrivacyFinding[] = [];
    for (const detector of policy.detectors) {
      try {
        const got = await detector.detect({
          text: item.text,
          kinds: policy.kinds,
          ...(item.field ? { field: item.field } : {}),
          signal,
        });
        for (const f of got) {
          if (
            policy.kinds.has(f.kind) &&
            Number.isInteger(f.start) &&
            Number.isInteger(f.end) &&
            f.start >= 0 &&
            f.end > f.start &&
            f.end <= item.text.length
          ) {
            findings.push(f);
          }
        }
      } catch {
        signal.throwIfAborted();
        // The detector's own message may quote the text, so it is not passed on.
        throw new PrivacyHoldError(
          "PRIVACY_DETECT_FAILED",
          `Request held back: privacy detection "${detector.id}" failed. Nothing was sent.`,
        );
      }
    }
    return findings;
  }

  private awaitWithSignal<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    onAbort: () => void,
  ): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      onAbort();
      return Promise.reject(signal.reason ?? new Error("aborted"));
    }
    return new Promise<T>((resolve, reject) => {
      const handleAbort = () => {
        onAbort();
        reject(signal.reason ?? new Error("aborted"));
      };
      signal.addEventListener("abort", handleAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", handleAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", handleAbort);
          reject(err);
        },
      );
    });
  }

  private decide(text: string, findings: readonly PrivacyFinding[], policy: Policy): PrivacyFinding[] {
    const allowed = new Set(this.readLists().allow.map((e) => e.value));
    return withoutOverlaps(
      findings.filter(
        (f) =>
          (policy.actions.get(f.kind) ?? "off") !== "off" && !allowed.has(text.slice(f.start, f.end)),
      ),
    );
  }

  /** The user's own words and keychain values, matched as written. */
  private async literals(policy: Policy): Promise<LiteralIndex> {
    const values: KnownValue[] = this.readLists().terms.map((e) => ({ value: e.value, kind: PRIVACY_TERM_KIND }));
    if (policy.kinds.has(STORED_SECRET_KIND) && this.options.storedSecrets) {
      const now = this.now().getTime();
      if (!this.secrets || now - this.secrets.at > SECRETS_TTL_MS) {
        let values: readonly string[];
        try {
          values = await this.options.storedSecrets();
        } catch {
          // Keychain errors may quote a secret; never pass them on.
          throw new PrivacyHoldError(
            "PRIVACY_DETECT_FAILED",
            "Request held back: stored secrets could not be read. Nothing was sent.",
          );
        }
        this.secrets = { at: now, values };
      }
      for (const value of this.secrets.values) {
        if (value.length >= 8) values.push({ value, kind: STORED_SECRET_KIND });
      }
    }
    return new LiteralIndex(values);
  }

  // ---- files ----------------------------------------------------------------------

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private writePrivate(name: string, data: string | Uint8Array): void {
    fs.mkdirSync(this.options.dataDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.options.dataDir, name);
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, data, { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  private readPrivate(name: string): Buffer | undefined {
    try {
      return fs.readFileSync(path.join(this.options.dataDir, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  private vault(): PlaceholderVault {
    if (!this.vaultInstance) {
      let key = this.readPrivate("key");
      if (!key || key.length < 32) {
        key = randomBytes(32);
        this.writePrivate("key", key);
      }
      this.vaultInstance = new PlaceholderVault(key);
    }
    return this.vaultInstance;
  }

  /** An unreadable list throws, which holds requests back instead of ignoring the user's words. */
  private readLists(): PrivacyLists {
    if (!this.lists) {
      const raw = this.readPrivate("lists.json");
      const parsed = raw ? (JSON.parse(raw.toString("utf8")) as Partial<PrivacyLists>) : {};
      this.lists = { terms: parsed.terms ?? [], allow: parsed.allow ?? [] };
    }
    return this.lists;
  }

  private writeLists(lists: PrivacyLists): void {
    this.writePrivate("lists.json", `${JSON.stringify(lists, null, 2)}\n`);
    this.lists = lists;
  }

  /** Local calendar day, so statistics read the way the user's clock does. */
  private dayBefore(days: number): string {
    const d = new Date(this.now().getTime() - days * 86_400_000);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  private projectRoot(cwd: string): string {
    const known = this.projectRoots.get(cwd);
    if (known !== undefined) return known;
    let root = path.resolve(cwd);
    try {
      const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd,
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (common) {
        const abs = path.resolve(cwd, common);
        root = path.basename(abs) === ".git" ? path.dirname(abs) : abs;
      }
    } catch {
      // Not a repository (or git is unavailable): the working directory is the project.
    }
    this.projectRoots.set(cwd, root);
    return root;
  }

  private readStats(): Map<string, PrivacyStatRow> {
    if (!this.stats) {
      let rows: readonly PrivacyStatRow[] = [];
      try {
        rows = JSON.parse(this.readPrivate("stats.json")?.toString("utf8") ?? "[]");
      } catch {
        // Counters are disposable; a damaged file starts over.
      }
      const since = this.dayBefore(STATS_RETENTION_DAYS - 1);
      this.stats = new Map(
        rows.filter((r) => r.day >= since).map((r) => [this.statKey(r), r] as const),
      );
    }
    return this.stats;
  }

  private statKey(r: Omit<PrivacyStatRow, "count">): string {
    return [r.day, r.provider, r.model, r.project, r.kind, r.action].join("\0");
  }

  private count(target: OutboundPrivacyTarget, kind: string, action: PrivacyHit["action"]): void {
    const row = {
      day: this.dayBefore(0),
      provider: target.providerId,
      model: target.modelId,
      project: target.cwd ? this.projectRoot(target.cwd) : "",
      kind,
      action,
    };
    const stats = this.readStats();
    const key = this.statKey(row);
    stats.set(key, { ...row, count: (stats.get(key)?.count ?? 0) + 1 });
    if (this.statsTimer) return;
    this.statsTimer = setTimeout(() => this.flushStats(), STATS_FLUSH_MS);
    this.statsTimer.unref?.();
  }

  private flushStats(): void {
    this.statsTimer = undefined;
    try {
      this.writePrivate("stats.json", JSON.stringify([...this.readStats().values()]));
    } catch (err) {
      console.warn("[privacy] Failed to save statistics:", (err as Error).message);
    }
  }
}
