import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as os from "node:os";
import { fallbackIssueBoardT, type IssueBoardTranslate } from "./i18n.ts";

export type ClaimMechanism = "git-ref" | "local" | "none";

const CLAIM_REFS_ROOT = "refs/claims/";
export const DEFAULT_CLAIM_LEASE_MINUTES = 60;

export interface ClaimRecord {
  readonly issueId: string;
  readonly providerId: string;
  readonly key: string;
  /** e.g. `local-3` → ref `refs/claims/local-3`. */
  readonly refKey: string;
  readonly refName: string;
  readonly mode: "git-ref" | "local";
  readonly ownerToken: string;
  readonly sessionId: string;
  readonly holder: string;
  readonly host: string;
  readonly acquiredAt: string;
  readonly since?: string;
  readonly expiresAt: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  readonly takeoverFrom?: string;
  readonly kind?: "work" | "triage";
  readonly commitSha?: string;
  readonly objectType?: "commit" | "tag";
  readonly tool?: string;
}

export interface ClaimStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
}

export interface ClaimTarget {
  readonly issueId: string;
  readonly providerId: string;
  readonly key: string;
  readonly cwd: string;
  readonly mechanism: ClaimMechanism;
  readonly refKey?: string;
  readonly refName?: string;
}

export interface AcquireClaimOptions {
  /** Session that will own the claim; omitted for a manual claim. */
  readonly sessionId?: string;
  readonly holder?: string;
  readonly takeover?: boolean;
  readonly force?: boolean;
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  /** Lease duration override in minutes (e.g. 30-minute triage claims). */
  readonly leaseMinutes?: number;
  readonly kind?: "work" | "triage";
  /** Handover transfer: keep the original `since` timestamp. */
  readonly handover?: boolean;
}

export interface ReleaseClaimOptions {
  readonly sessionId?: string;
  readonly ownerToken?: string;
  readonly force?: boolean;
}

export type ClaimErrorCode =
  | "already_claimed"
  | "claim_conflict"
  | "claim_changed"
  | "claim_cas_unavailable"
  | "not_owner"
  | "not_claimed"
  | "claims_disabled"
  | "lease_expired"
  | "claim_error"
  | "session_limit_reached"
  | "blocked_dependency"
  | "parent_issue"
  | "path_overlap"
  | "blocking_label"
  | "issue_done";

export interface ClaimResult {
  readonly ok: boolean;
  readonly mode: ClaimMechanism;
  readonly code?: ClaimErrorCode;
  readonly message: string;
  readonly claim?: ClaimRecord;
}

export interface ClaimEngineOptions {
  readonly storage: ClaimStorage;
  readonly now?: () => Date;
  readonly leaseMinutes?: () => number;
  readonly hostname?: () => string;
  readonly t?: IssueBoardTranslate;
}

const CLAIMS_STORAGE_KEY = "claims";
const DEFAULT_GIT_TIMEOUT_MS = 20_000;

interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export function runGit(
  args: readonly string[],
  cwd: string,
  input?: string,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): Promise<GitResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["-C", cwd, ...args], {
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "Mira",
          GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "mira@localhost",
          GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "Mira",
          GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "mira@localhost",
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result: GitResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Best-effort kill on timeout.
      }
      const sep = stderr.length > 0 && !stderr.endsWith("\n") ? "\n" : "";
      finish({
        ok: false,
        stdout,
        stderr: `${stderr}${sep}git timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.stdin?.on("error", () => {
      // Ignore EPIPE when git exits before consuming stdin.
    });
    child.on("error", (err) => {
      finish({ ok: false, stdout, stderr: `${stderr}${err.message}` });
    });
    child.on("close", (code) => {
      finish({ ok: code === 0, stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin?.write(input);
    }
    child.stdin?.end();
  });
}

export function claimRefKey(providerId: string, key: string): string {
  return `${providerId}-${key}`;
}

export function claimRefName(providerId: string, key: string): string {
  return `${CLAIM_REFS_ROOT}${claimRefKey(providerId, key)}`;
}

export function buildClaimCommitMessage(claim: ClaimRecord): string {
  const lines = [
    `owner=${claim.ownerToken}`,
    `holder=${claim.holder}`,
    `session=${claim.sessionId}`,
    "tool=mira",
    `host=${claim.host}`,
    ...(claim.worktree ? [`worktree=${claim.worktree}`] : []),
    ...(claim.branch ? [`branch=${claim.branch}`] : []),
    ...(claim.paths && claim.paths.length > 0 ? [`paths=${claim.paths.join(",")}`] : []),
    `at=${claim.acquiredAt}`,
    `since=${claim.since ?? claim.acquiredAt}`,
    `expires=${claim.expiresAt}`,
    `mode=${claim.kind === "triage" ? "triage" : "work"}`,
    ...(claim.kind ? [`kind=${claim.kind}`] : []),
    ...(claim.takeoverFrom ? [`takeover-from=${claim.takeoverFrom}`] : []),
  ];
  return `${lines.join("\n")}\n`;
}

export function parseClaimCommitMessage(message: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of message.split(/\r?\n/)) {
    const sep = line.indexOf("=");
    if (sep <= 0) {
      continue;
    }
    out[line.slice(0, sep).trim()] = line.slice(sep + 1).trim();
  }
  return out;
}

export function isClaimActive(claim: ClaimRecord | undefined, now: Date): boolean {
  if (!claim) {
    return false;
  }
  const expires = Date.parse(claim.expiresAt);
  if (!Number.isFinite(expires)) {
    return false;
  }
  return expires > now.getTime();
}

export class ClaimEngine {
  readonly t: IssueBoardTranslate;
  private readonly storage: ClaimStorage;
  private readonly now: () => Date;
  private readonly leaseMinutes: () => number;
  private readonly hostname: () => string;
  private chain: Promise<void> = Promise.resolve();

  constructor(options: ClaimEngineOptions) {
    this.storage = options.storage;
    this.now = options.now ?? (() => new Date());
    this.leaseMinutes = options.leaseMinutes ?? (() => DEFAULT_CLAIM_LEASE_MINUTES);
    this.hostname = options.hostname ?? (() => os.hostname());
    this.t = options.t ?? fallbackIssueBoardT;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.chain;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async loadAll(): Promise<Record<string, ClaimRecord>> {
    const stored = await this.storage.get<unknown>(CLAIMS_STORAGE_KEY);
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
      return {};
    }
    return { ...(stored as Record<string, ClaimRecord>) };
  }

  private async saveAll(records: Record<string, ClaimRecord>): Promise<void> {
    await this.storage.set(CLAIMS_STORAGE_KEY, records);
  }

  async getActiveClaim(target: ClaimTarget): Promise<ClaimRecord | undefined> {
    const records = await this.loadAll();
    const record = records[target.issueId];
    return isClaimActive(record, this.now()) ? record : undefined;
  }

  isActive(claim: ClaimRecord | undefined): boolean {
    return isClaimActive(claim, this.now());
  }

  getHostname(): string {
    return this.hostname();
  }

  getNow(): Date {
    return this.now();
  }

  async listActive(): Promise<ClaimRecord[]> {
    const records = await this.loadAll();
    const now = this.now();
    return Object.values(records).filter((record) => isClaimActive(record, now));
  }

  /**
   * Adopts a legacy/provider-held claim snapshot into the shared store so both
   * engines observe the same ownership record.
   */
  async adopt(
    target: ClaimTarget,
    snapshot: {
      readonly ownerToken: string;
      readonly sessionId: string;
      readonly holder: string;
      readonly host?: string;
      readonly mode: "git-ref" | "local";
      readonly acquiredAt: string;
      readonly since?: string;
      readonly expiresAt?: string;
      readonly worktree?: string;
      readonly branch?: string;
      readonly paths?: readonly string[];
      readonly takeoverFrom?: string;
      readonly kind?: "work" | "triage";
      readonly commitSha?: string;
      readonly objectType?: "commit" | "tag";
      readonly tool?: string;
    },
  ): Promise<ClaimRecord> {
    return this.exclusive(async () => {
      const records = await this.loadAll();
      const existing = records[target.issueId];
      const refKey = target.refKey ?? claimRefKey(target.providerId, target.key);
      const refName = target.refName ?? `${CLAIM_REFS_ROOT}${refKey}`;
      const adopted: ClaimRecord = {
        issueId: target.issueId,
        providerId: target.providerId,
        key: target.key,
        refKey,
        refName,
        mode: snapshot.mode === "git-ref" && target.mechanism === "git-ref" ? "git-ref" : "local",
        ownerToken: snapshot.ownerToken,
        sessionId: snapshot.sessionId,
        holder: snapshot.holder,
        host: snapshot.host?.trim() ?? "",
        acquiredAt: snapshot.acquiredAt,
        ...(snapshot.since ? { since: snapshot.since } : {}),
        expiresAt: snapshot.expiresAt ?? "9999-12-31T23:59:59.999Z",
        ...(snapshot.worktree ? { worktree: snapshot.worktree } : {}),
        ...(snapshot.branch ? { branch: snapshot.branch } : {}),
        ...(snapshot.paths && snapshot.paths.length > 0 ? { paths: [...snapshot.paths] } : {}),
        ...(snapshot.takeoverFrom ? { takeoverFrom: snapshot.takeoverFrom } : {}),
        ...(snapshot.kind ? { kind: snapshot.kind } : {}),
        ...(snapshot.commitSha ? { commitSha: snapshot.commitSha } : {}),
        ...(snapshot.objectType ? { objectType: snapshot.objectType } : {}),
        ...(snapshot.tool ? { tool: snapshot.tool } : {}),
      };
      const sameOwner = existing?.ownerToken === adopted.ownerToken;
      const newer = !existing || Date.parse(adopted.acquiredAt) >= Date.parse(existing.acquiredAt);
      const shouldWrite =
        !existing ||
        sameOwner ||
        !isClaimActive(existing, this.now()) ||
        newer;
      if (!shouldWrite) {
        return existing;
      }
      records[target.issueId] = adopted;
      await this.saveAll(records);
      return adopted;
    });
  }

  /** Removes a stored claim record without touching remote refs (mirror cleanup). */
  async remove(issueId: string): Promise<void> {
    await this.exclusive(async () => {
      const records = await this.loadAll();
      if (!(issueId in records)) {
        return;
      }
      delete records[issueId];
      await this.saveAll(records);
    });
  }

  async acquire(
    target: ClaimTarget,
    options: AcquireClaimOptions = {},
  ): Promise<ClaimResult> {
    if (target.mechanism === "none") {
      return { ok: true, mode: "none", message: this.t("claim.notRequired") };
    }
    return this.exclusive(async () => {
      const now = this.now();
      const records = await this.loadAll();
      const existing = records[target.issueId];
      const sessionId = options.sessionId?.trim() || "manual";
      const mode: "git-ref" | "local" =
        target.mechanism === "git-ref" && (await this.hasOrigin(target.cwd))
          ? "git-ref"
          : "local";
      const existingActive = isClaimActive(existing, now);
      const handover = options.handover === true;
      if (
        existing &&
        existingActive &&
        existing.mode === mode &&
        existing.sessionId === sessionId &&
        !handover
      ) {
        return {
          ok: true,
          mode,
          message: this.t("claim.alreadyHeldBySession"),
          claim: existing,
        };
      }
      const allowTakeover =
        options.takeover === true ||
        options.force === true ||
        handover ||
        (existing !== undefined && !existingActive);
      if (existing && existingActive && !allowTakeover) {
        return {
          ok: false,
          mode,
          code: "already_claimed",
          message: this.t("claim.alreadyClaimed", {
            holder: existing.holder,
            sessionId: existing.sessionId,
            expiresAt: existing.expiresAt,
          }),
          claim: existing,
        };
      }

      const acquiredAt = now.toISOString();
      const expiresAt = new Date(
        now.getTime() +
          Math.max(1, options.leaseMinutes ?? this.leaseMinutes()) * 60_000,
      ).toISOString();
      const refKey = target.refKey ?? claimRefKey(target.providerId, target.key);
      const refName = target.refName ?? `${CLAIM_REFS_ROOT}${refKey}`;
      const takeoverFrom =
        existing &&
        !handover &&
        (existingActive || existing.sessionId !== sessionId)
          ? existing.sessionId
          : undefined;
      const since = handover && existing ? existing.since ?? existing.acquiredAt : acquiredAt;
      const claimBase: ClaimRecord = {
        issueId: target.issueId,
        providerId: target.providerId,
        key: target.key,
        refKey,
        refName,
        mode,
        ownerToken: crypto.randomUUID(),
        sessionId,
        holder: options.holder?.trim() || sessionId,
        host: this.hostname(),
        tool: "mira",
        acquiredAt,
        ...(since !== acquiredAt ? { since } : {}),
        expiresAt,
        ...(options.worktree ? { worktree: options.worktree } : {}),
        ...(options.branch ? { branch: options.branch } : {}),
        ...(options.paths && options.paths.length > 0 ? { paths: options.paths } : {}),
        ...(options.kind ? { kind: options.kind } : {}),
        ...(takeoverFrom ? { takeoverFrom } : {}),
      };
      let claim: ClaimRecord = claimBase;

      if (mode === "git-ref") {
        const remoteCheck = await this.remoteRefExists(target.cwd, refName);
        if (!remoteCheck.ok) {
          return {
            ok: false,
            mode,
            code: "claim_error",
            message: this.t("claim.remoteCheckFailed", { message: remoteCheck.message }),
          };
        }
        if (remoteCheck.exists && existing?.mode !== "git-ref") {
          if (!allowTakeover) {
            return {
              ok: false,
              mode,
              code: "already_claimed",
              message: this.t("claim.alreadyClaimedRemoteTakeover", { refName }),
            };
          }
        }
        const pushed = await this.pushClaim(target.cwd, claimBase, {
          force: remoteCheck.exists || allowTakeover,
        });
        if (!pushed.ok) {
          const recheck = await this.remoteRefExists(target.cwd, refName);
          if (recheck.ok && recheck.exists && !allowTakeover) {
            return {
              ok: false,
              mode,
              code: "already_claimed",
              message: this.t("claim.alreadyClaimedRemote", { refName }),
            };
          }
          return {
            ok: false,
            mode,
            code: "claim_error",
            message: this.t("claim.remoteWriteFailed", { message: pushed.message }),
          };
        }
        claim = {
          ...claimBase,
          commitSha: pushed.commitSha,
          objectType: "commit",
        };
      }

      records[target.issueId] = claim;
      await this.saveAll(records);
      return {
        ok: true,
        mode,
        message:
          mode === "git-ref"
            ? this.t("claim.acquiredRemote", { refName })
            : this.t("claim.acquiredLocal"),
        claim,
      };
    });
  }

  /**
   * Binds a placeholder claim to the real session created for it.
   *
   * Verifies ownership against `expected`, uses CAS (`--force-with-lease`) for remote refs,
   * confirms whether a lost-response push actually bound the target session, and never mutates
   * local records if the remote update failed.
   */
  async bindSession(
    target: ClaimTarget,
    issueId: string,
    sessionId: string,
    expected?: {
      readonly ownerToken?: string;
      readonly sessionId?: string;
      readonly commitSha?: string;
    },
  ): Promise<ClaimResult> {
    return this.exclusive(async () => {
      const records = await this.loadAll();
      const existing = records[issueId];
      if (!existing) {
        return {
          ok: false,
          mode: target.mechanism,
          code: "not_claimed",
          message: this.t("claim.placeholderMissing"),
        };
      }
      if (existing.sessionId === sessionId) {
        return {
          ok: true,
          mode: existing.mode,
          claim: existing,
          message: this.t("claim.boundToTarget"),
        };
      }
      if (
        (expected?.ownerToken && existing.ownerToken !== expected.ownerToken) ||
        (expected?.sessionId && existing.sessionId !== expected.sessionId)
      ) {
        return {
          ok: false,
          mode: existing.mode,
          code: "not_owner",
          claim: existing,
          message: this.t("claim.bindRefusedOwner", {
            holder: existing.holder,
            sessionId: existing.sessionId,
          }),
        };
      }
      let next: ClaimRecord = { ...existing, sessionId };
      if (existing.mode === "git-ref" && (await this.hasOrigin(target.cwd))) {
        let leaseSha = expected?.commitSha?.trim() || existing.commitSha?.trim();
        if (!leaseSha) {
          const remote = await this.readRemoteClaim(target.cwd, existing.refName);
          if (!remote.ok) {
            return {
              ok: false,
              mode: "git-ref",
              code: "claim_error",
              claim: existing,
              message: this.t("claim.remoteReadFailed", { message: remote.message }),
            };
          }
          if (!remote.exists) {
            return {
              ok: false,
              mode: "git-ref",
              code: "not_claimed",
              message: this.t("claim.remotePlaceholderMissing"),
            };
          }
          if (remote.fields.session === sessionId) {
            const synced: ClaimRecord = {
              ...existing,
              sessionId,
              commitSha: remote.sha,
              objectType: "commit",
            };
            records[issueId] = synced;
            await this.saveAll(records);
            return {
              ok: true,
              mode: "git-ref",
              claim: synced,
              message: this.t("claim.remoteBindConfirmed"),
            };
          }
          if (
            remote.fields.owner !== existing.ownerToken ||
            remote.fields.session !== existing.sessionId
          ) {
            return {
              ok: false,
              mode: "git-ref",
              code: "not_owner",
              claim: existing,
              message: this.t("claim.remoteChangedRefuseBind"),
            };
          }
          leaseSha = remote.sha;
        }
        const pushed = await this.pushClaim(target.cwd, next, {
          leaseRef: existing.refName,
          leaseSha,
        });
        if (!pushed.ok) {
          const refreshed = await this.readRemoteClaim(target.cwd, existing.refName);
          if (refreshed.ok && refreshed.exists && refreshed.fields.session === sessionId) {
            const synced: ClaimRecord = {
              ...next,
              commitSha: refreshed.sha,
              objectType: "commit",
            };
            records[issueId] = synced;
            await this.saveAll(records);
            return {
              ok: true,
              mode: "git-ref",
              claim: synced,
              message: this.t("claim.remoteBindConfirmed"),
            };
          }
          if (
            refreshed.ok &&
            refreshed.exists &&
            (refreshed.sha !== leaseSha ||
              refreshed.fields.owner !== existing.ownerToken ||
              refreshed.fields.session !== existing.sessionId)
          ) {
            return {
              ok: false,
              mode: "git-ref",
              code: "not_owner",
              claim: existing,
              message: this.t("claim.remoteOwnerChanged"),
            };
          }
          return {
            ok: false,
            mode: "git-ref",
            code: "claim_error",
            claim: existing,
            message: this.t("claim.remoteBindFailed", { message: pushed.message }),
          };
        }
        next = {
          ...next,
          commitSha: pushed.commitSha,
          objectType: "commit",
        };
      }
      records[issueId] = next;
      await this.saveAll(records);
      return {
        ok: true,
        mode: existing.mode,
        claim: next,
        message: this.t("claim.bound"),
      };
    });
  }

  /**
   * Compare-and-delete for safe orphan placeholder reclamation.
   * Aborts without mutating anything if the claim has changed locally or remotely.
   */
  async compareAndDelete(
    target: ClaimTarget,
    expected: {
      readonly ownerToken: string;
      readonly sessionId: string;
      readonly commitSha?: string;
      readonly expiresAt?: string;
    },
  ): Promise<ClaimResult> {
    if (target.mechanism === "none") {
      return { ok: true, mode: "none", message: this.t("claim.notRequired") };
    }
    return this.exclusive(async () => {
      const records = await this.loadAll();
      const existing = records[target.issueId];
      if (existing) {
        if (
          existing.ownerToken !== expected.ownerToken ||
          existing.sessionId !== expected.sessionId ||
          (expected.expiresAt && existing.expiresAt !== expected.expiresAt) ||
          (expected.commitSha && existing.commitSha && existing.commitSha !== expected.commitSha)
        ) {
          return {
            ok: false,
            mode: existing.mode,
            code: "claim_changed",
            claim: existing,
            message: this.t("claim.changedAbortReclaim"),
          };
        }
      }
      const useRemote =
        (existing?.mode === "git-ref" || (!existing && target.mechanism === "git-ref")) &&
        (await this.hasOrigin(target.cwd));
      if (useRemote) {
        const refName =
          existing?.refName ?? target.refName ?? claimRefName(target.providerId, target.key);
        const remote = await this.readRemoteClaim(target.cwd, refName);
        if (!remote.ok) {
          return {
            ok: false,
            mode: "git-ref",
            code: "claim_error",
            ...(existing ? { claim: existing } : {}),
            message: this.t("claim.remoteReadFailed", { message: remote.message }),
          };
        }
        if (!remote.exists) {
          if (existing) {
            delete records[target.issueId];
            await this.saveAll(records);
          }
          return { ok: true, mode: "git-ref", message: this.t("claim.remoteMissing") };
        }
        if (
          (expected.commitSha && remote.sha !== expected.commitSha) ||
          remote.fields.owner !== expected.ownerToken ||
          remote.fields.session !== expected.sessionId ||
          (expected.expiresAt && remote.fields.expires !== expected.expiresAt)
        ) {
          return {
            ok: false,
            mode: "git-ref",
            code: "claim_changed",
            ...(existing ? { claim: existing } : {}),
            message: this.t("claim.remoteChangedAbortReclaim"),
          };
        }
        const deleted = await runGit(
          ["push", `--force-with-lease=${refName}:${remote.sha}`, "origin", `:${refName}`],
          target.cwd,
        );
        if (!deleted.ok) {
          const recheck = await this.remoteRefSha(target.cwd, refName);
          if (recheck.ok && !recheck.sha) {
            if (existing) {
              delete records[target.issueId];
              await this.saveAll(records);
            }
            return { ok: true, mode: "git-ref", message: this.t("claim.remoteMissing") };
          }
          return {
            ok: false,
            mode: "git-ref",
            code: "claim_changed",
            ...(existing ? { claim: existing } : {}),
            message: this.t("claim.remoteCasDeleteFailed", {
              message: deleted.stderr.trim() || this.t("claim.lockChangedFallback"),
            }),
          };
        }
      } else if (!existing) {
        return { ok: true, mode: "local", message: this.t("claim.notClaimed") };
      }

      if (existing) {
        delete records[target.issueId];
        await this.saveAll(records);
      }
      return {
        ok: true,
        mode: useRemote ? "git-ref" : "local",
        message: this.t("claim.reclaimedPlaceholder"),
      };
    });
  }

  async release(
    target: ClaimTarget,
    options: ReleaseClaimOptions = {},
  ): Promise<ClaimResult> {
    if (target.mechanism === "none") {
      return { ok: true, mode: "none", message: this.t("claim.notRequired") };
    }
    return this.exclusive(async () => {
      const records = await this.loadAll();
      const existing = records[target.issueId];
      if (!existing) {
        return { ok: true, mode: "local", message: this.t("claim.notClaimed") };
      }
      if (
        options.ownerToken &&
        existing.ownerToken !== options.ownerToken &&
        options.force !== true
      ) {
        return {
          ok: false,
          mode: existing.mode,
          code: "not_owner",
          message: this.t("claim.tokenMismatchRelease"),
          claim: existing,
        };
      }
      if (
        options.sessionId &&
        existing.sessionId !== options.sessionId &&
        options.force !== true
      ) {
        return {
          ok: false,
          mode: existing.mode,
          code: "not_owner",
          message: this.t("claim.ownedByOtherSession", { sessionId: existing.sessionId }),
          claim: existing,
        };
      }
      if (existing.mode === "git-ref" && (await this.hasOrigin(target.cwd))) {
        const refName = existing.refName;
        const remote = await this.remoteRefExists(target.cwd, refName);
        if (!remote.ok) {
          return {
            ok: false,
            mode: existing.mode,
            code: "claim_error",
            message: this.t("claim.remoteCheckFailed", { message: remote.message }),
            claim: existing,
          };
        }
        if (remote.exists) {
          const pushArgs =
            options.force !== true && existing.commitSha
              ? [
                  "push",
                  `--force-with-lease=${refName}:${existing.commitSha}`,
                  "origin",
                  `:${refName}`,
                ]
              : ["push", "origin", `:${refName}`];
          const deleted = await runGit(pushArgs, target.cwd);
          if (!deleted.ok) {
            return {
              ok: false,
              mode: existing.mode,
              code: "claim_error",
              message: this.t("claim.remoteDeleteFailed", {
                message: deleted.stderr.trim() || this.t("claim.gitPushFailed"),
              }),
              claim: existing,
            };
          }
        }
      }
      delete records[target.issueId];
      await this.saveAll(records);
      return { ok: true, mode: existing.mode, message: this.t("claim.released") };
    });
  }

  private async hasOrigin(cwd: string): Promise<boolean> {
    const res = await runGit(["remote", "get-url", "origin"], cwd);
    return res.ok && res.stdout.trim().length > 0;
  }

  private async remoteRefSha(
    cwd: string,
    refName: string,
  ): Promise<{ ok: true; sha?: string } | { ok: false; message: string }> {
    const res = await runGit(["ls-remote", "origin", refName], cwd);
    if (!res.ok) {
      return { ok: false, message: res.stderr.trim() || this.t("claim.gitLsRemoteFailed") };
    }
    const firstLine = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (!firstLine) {
      return { ok: true };
    }
    const sha = firstLine.split(/\s+/)[0]?.trim();
    return { ok: true, ...(sha ? { sha } : {}) };
  }

  private async remoteRefExists(
    cwd: string,
    refName: string,
  ): Promise<{ ok: true; exists: boolean } | { ok: false; message: string }> {
    const res = await this.remoteRefSha(cwd, refName);
    if (!res.ok) return res;
    return { ok: true, exists: Boolean(res.sha) };
  }

  private async readRemoteClaim(
    cwd: string,
    refName: string,
  ): Promise<
    | { ok: true; exists: false }
    | { ok: true; exists: true; sha: string; fields: Record<string, string> }
    | { ok: false; message: string }
  > {
    const shaRes = await this.remoteRefSha(cwd, refName);
    if (!shaRes.ok) return shaRes;
    if (!shaRes.sha) {
      return { ok: true, exists: false };
    }
    const fetched = await runGit(["fetch", "--no-tags", "origin", refName], cwd);
    if (!fetched.ok) {
      return { ok: false, message: fetched.stderr.trim() || this.t("claim.gitFetchFailed") };
    }
    const msg = await runGit(["show", "-s", "--format=%B", shaRes.sha], cwd);
    if (!msg.ok) {
      return { ok: false, message: msg.stderr.trim() || this.t("claim.gitShowFailed") };
    }
    return {
      ok: true,
      exists: true,
      sha: shaRes.sha,
      fields: parseClaimCommitMessage(msg.stdout),
    };
  }

  private async pushClaim(
    cwd: string,
    claim: ClaimRecord,
    options: { readonly force?: boolean; readonly leaseRef?: string; readonly leaseSha?: string },
  ): Promise<{ ok: true; commitSha: string } | { ok: false; message: string }> {
    const treeRes = await runGit(["rev-parse", "HEAD^{tree}"], cwd);
    let tree = treeRes.ok ? treeRes.stdout.trim() : "";
    if (!tree) {
      const emptyTree = await runGit(["mktree"], cwd, "");
      if (!emptyTree.ok) {
        return { ok: false, message: emptyTree.stderr.trim() || this.t("claim.emptyTreeFailed") };
      }
      tree = emptyTree.stdout.trim();
    }
    if (!tree) {
      return { ok: false, message: this.t("claim.repoTreeReadFailed") };
    }
    const message = buildClaimCommitMessage(claim);
    const commit = await runGit(["commit-tree", tree, "-F", "-"], cwd, message);
    const commitSha = commit.stdout.trim();
    if (!commit.ok || !commitSha) {
      return { ok: false, message: commit.stderr.trim() || this.t("claim.commitCreateFailed") };
    }
    const pushFlag =
      options.leaseRef && options.leaseSha
        ? [`--force-with-lease=${options.leaseRef}:${options.leaseSha}`]
        : options.force
          ? ["--force"]
          : [];
    const args = ["push", ...pushFlag, "origin", `${commitSha}:${claim.refName}`];
    const push = await runGit(args, cwd);
    if (!push.ok) {
      return { ok: false, message: push.stderr.trim() || this.t("claim.gitPushFailed") };
    }
    return { ok: true, commitSha };
  }
}
