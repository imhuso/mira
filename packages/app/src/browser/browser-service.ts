import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Kernel } from "@mira/kernel";
import type {
  AttentionItem,
  BrowserActuationRule,
  BrowserContextKind,
  BrowserCursorEvent,
  BrowserDialogRecord,
  BrowserDiagnosticsView,
  BrowserEngineStatus,
  BrowserEnvironmentView,
  BrowserHostFacts,
  BrowserInputEvent,
  BrowserLeaseConflictPolicy,
  BrowserProfileHostPreference,
  BrowserProfileScope,
  BrowserProfileSnapshotView,
  BrowserProfileView,
  BrowserScreenshotArtifact,
  BrowserTabControlState,
  BrowserTabView,
  BrowserViewportMode,
  BrowserViewportSize,
  CallerContext,
  RemoteScopeTier,
} from "@mira/ui-api";
import {
  BROWSER_CURSOR_TOPIC,
  BROWSER_EVENT_TOPIC,
  BROWSER_POINTER_GLIDE_MS,
  BROWSER_PROFILES_UPDATED_TOPIC,
  BROWSER_TABS_UPDATED_TOPIC,
} from "@mira/ui-api";
import type { LayeredConfigService } from "../config/index.ts";
import { createCoreTranslator } from "../i18n/index.ts";
import { resolveMiraHomeDir, type MiraConfigStore } from "../mira-config.ts";
import {
  SESSION_ACTIVITY_CHANGED_TOPIC,
  SESSION_APPROVAL_USER_ALLOWED_TOPIC,
  SESSION_UPDATED_TOPIC,
} from "../session/session-helpers.ts";
import type { SessionService } from "../session-service.ts";
import type { BashJobManager } from "../tools/bash-tool.ts";
import {
  evaluateEnvironment,
  FINGERPRINT_EXPRESSION,
  inspectNetwork,
  parseFingerprint,
} from "./environment.ts";
import {
  BrowserPageController,
  HumanHandoffRequiredError,
  type PageSnapshotOutput,
  scrubSensitiveUrl,
} from "./action-engine.ts";
import {
  CdpWebSocketConnection,
  type CdpConnection,
  createPageTarget,
  getBrowserEngineStatus,
  installManagedChromeForTesting,
  PARKED_WINDOW_BOUNDS,
} from "./cdp-pipe.ts";
import {
  defaultDnsResolver,
  EgressProxy,
  evaluateBrowserRules,
  formatOrigin,
  type DnsResolverFn,
  isPortOwnedByPidSet,
} from "./egress-proxy.ts";
import { FrameHub } from "./frame-hub.ts";
import { SiteApprovals, type SiteAnswer, type SiteRequest } from "./site-approvals.ts";
import { BrowserHostRegistry } from "./browser-host-bridge.ts";
import {
  type AcquiredBrowserContext,
  type ProfileClearResult,
  ProfileManager,
  readProjectBrowserYaml,
  WINDOW_IDLE_MS,
} from "./profile-manager.ts";

export const BROWSER_SERVICE_NAME = "browser";

const HANDBACK_HINT =
  "Do not retry or poll; a notice arrives if the user hands the tab back.";

/** The page needs the user; the session is woken by a notice, so its turn must not wait. */
export class BrowserWaitingForUserError extends Error {
  constructor(
    readonly tabId: string,
    readonly reason: string,
  ) {
    super(`Browser tab "${tabId}" is waiting for the user: ${reason}`);
    this.name = "BrowserWaitingForUserError";
  }
}

interface ManagedTab {
  readonly id: string;
  targetId: string;
  acquired: AcquiredBrowserContext;
  controller: BrowserPageController;
  /** Being rebuilt in another browser process; the old one going away is expected. */
  moving?: boolean;
  readonly externalCdp: boolean;
  /** The tab whose page opened this one. */
  openerTabId?: string;
  controlState: BrowserTabControlState;
  ownerSessionId?: string;
  rootSessionId?: string;
  projectCwd?: string;
  pauseReason?: string;
  pauseWaiter?: {
    readonly attentionId: string;
    readonly resolve: (resumed: boolean) => void;
    /** Resume without a click once the site's verification page is gone. */
    readonly untilChallengeCleared: boolean;
    /** No tool call is waiting; the outcome reaches the session as a notice. */
    readonly notifiesSession: boolean;
  };
  /** Profile picked by default rather than requested: persistent project profile or temporary. */
  implicitProfile?: "project" | "ephemeral";
  /** Previous profile name when moved to an isolated ephemeral context for security isolation. */
  isolatedFromProfile?: string;
  /** The real browser window is currently shown to the user. */
  revealed?: boolean;
  activeStep?: string;
  /** `auto` follows the viewer's panel size; `preset` is fixed. Default `auto`. */
  viewportMode?: BrowserViewportMode;
  /** While `Date.now()` is below this, agent mutations wait: the user is operating the page. */
  humanActiveUntil?: number;
  /** Settles once every agent action accepted so far has finished; unset when none is running. */
  agentActions?: Promise<void>;
  /** Pending HTTP cache invalidation after rule changes or human -> agent handback. */
  needsCacheClear?: boolean;
  cacheClearInFlight?: Promise<void>;
  readonly createdAt: number;
  updatedAt: number;
}

export interface BrowserActionInput {
  readonly action: string;
  readonly tabId?: string;
  readonly sessionId?: string;
  readonly projectCwd?: string;
  readonly target?: string;
  readonly value?: string;
  readonly key?: string;
  readonly text?: string;
  readonly role?: string;
  readonly selector?: string;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly maxSteps?: number;
  readonly ms?: number;
  readonly width?: number;
  readonly height?: number;
  readonly deviceScaleFactor?: number;
  readonly mobile?: boolean;
  readonly files?: readonly string[];
  readonly accept?: boolean;
  readonly promptText?: string;
  readonly expression?: string;
  readonly reason?: string;
  readonly requireAgentOwnership?: boolean;
}

export interface BrowserActionResult {
  readonly tab: BrowserTabView;
  readonly snapshot?: PageSnapshotOutput;
  readonly screenshot?: BrowserScreenshotArtifact;
  readonly diagnostics?: BrowserDiagnosticsView;
  readonly evalResult?: string;
  readonly resumedFromHuman?: boolean;
  /** Tabs the page opened while the action ran. */
  readonly openedTabIds?: readonly string[];
}

/** How long embedded profile tabs wait for a brief host reconnect before falling back to external. */
export const BROWSER_HOST_RECONNECT_GRACE_MS = 5_000;

/** How long agent mutations yield after the user's last active input in a co-browsed tab. */
export const HUMAN_ACTIVITY_YIELD_MS = 1_200;

/** Most verification pages pass on their own within a few seconds; only then ask the user. */
const CHALLENGE_GRACE_MS = 8_000;

/** Agent actions that change page state and therefore yield to concurrent human input. */
const MUTATING_ACTIONS: Readonly<Record<string, true>> = {
  click: true,
  dblclick: true,
  right_click: true,
  hover: true,
  fill: true,
  type: true,
  press: true,
  select: true,
  scroll: true,
  scroll_until: true,
  back: true,
  forward: true,
  reload: true,
  upload: true,
};

const STAGE_VIEWPORT_LIMITS = {
  minWidth: 320,
  maxWidth: 2560,
  minHeight: 240,
  maxHeight: 1920,
  minDpr: 1,
  maxDpr: 2,
} as const;

interface AgentHostFactsAccumulator {
  profile: string;
  contextKind: BrowserContextKind;
  readonly visitedOrigins: Set<string>;
  readonly blockedRequests: Map<string, number>;
  readonly userDeclined: Set<string>;
  readonly dialogs: BrowserDialogRecord[];
  uncaughtErrors: number;
  failedRequests: number;
  readonly screenshots: BrowserScreenshotArtifact[];
  lastTabId?: string;
}

export interface BrowserAttentionSink {
  registerProvider(provider: () => readonly AttentionItem[]): () => void;
  notifyChanged(): void;
}

interface BrowserInboxSink {
  enqueue(input: {
    readonly sessionId: string;
    readonly kind: "system.notice";
    readonly sourceId: string;
    readonly payload: { readonly title: string; readonly body: string };
  }): Promise<unknown>;
}

export interface BrowserServiceOptions {
  readonly kernel: Kernel;
  readonly miraHome?: string;
  readonly configService?: LayeredConfigService;
  readonly configStore?: MiraConfigStore;
  readonly sessions?: () => SessionService | undefined;
  readonly attention?: () => BrowserAttentionSink | undefined;
  readonly getForbiddenLocalPorts?: () => ReadonlySet<number>;
  readonly getConfiguredRemoteScope?: () => RemoteScopeTier;
  readonly dnsResolver?: DnsResolverFn;
  readonly getBinary?: () => string | undefined;
  /** Override for {@link HUMAN_ACTIVITY_YIELD_MS} (tests). */
  readonly humanYieldMs?: number;
  /** Override for {@link CHALLENGE_GRACE_MS} (tests). */
  readonly challengeGraceMs?: number;
  /** Override for {@link BROWSER_HOST_RECONNECT_GRACE_MS} (tests). */
  readonly hostReconnectGraceMs?: number;
  /** Override for profile sign-in migration timeout (tests). */
  readonly migrationTimeoutMs?: number;
}

export function formatPageSnapshotForAgent(
  snap: PageSnapshotOutput,
  maxChars = 12_000,
): string {
  const cleanUrl = scrubSensitiveUrl(snap.url);
  const clipped =
    snap.text.length > maxChars
      ? `${snap.text.slice(0, maxChars)}\n... (truncated ${snap.text.length - maxChars} chars)`
      : snap.text || "(empty page text)";

  const elemLines = snap.elements.map((el) => {
    const labelPart = el.name ? ` "${el.name}"` : "";
    const valPart = el.value !== undefined ? ` value=${JSON.stringify(el.value)}` : "";
    const hrefPart = el.href ? ` -> ${scrubSensitiveUrl(el.href)}` : "";
    const flags = [
      el.disabled ? "disabled" : "",
      el.isPassword ? "password" : "",
      el.isCaptcha ? "captcha" : "",
    ]
      .filter(Boolean)
      .join(",");
    const flagPart = flags ? ` (${flags})` : "";
    return `  @${el.ref} [${el.role}]${labelPart}${valPart}${hrefPart}${flagPart}`;
  });

  const parts = [
    `[browser: ${cleanUrl}] ${snap.title ? `${snap.title} — ` : ""}${snap.elements.length} interactive element(s)`,
    clipped,
  ];
  if (elemLines.length > 0) {
    parts.push(`Interactive elements:\n${elemLines.join("\n")}`);
  }
  return parts.join("\n\n");
}

export class BrowserService {
  readonly miraHome: string;
  readonly egressProxy: EgressProxy;
  readonly profiles: ProfileManager;
  readonly frameHub: FrameHub;
  readonly browserHost: BrowserHostRegistry;

  private readonly tabs = new Map<string, ManagedTab>();
  /** Running window-mode switches by profile id. */
  private readonly windowSwitches = new Map<string, Promise<void>>();
  private readonly windowIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly tabCloseUnsubs = new Map<string, () => void>();
  private readonly hostReconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingReconnects = new Map<
    string,
    Array<{
      readonly tab: ManagedTab;
      readonly url: string;
      readonly viewport: BrowserViewportSize;
      readonly prevAcquired: AcquiredBrowserContext;
    }>
  >();
  private readonly contextToSession = new Map<string, string>();
  private readonly lastHolderByContext = new Map<string, "agent" | "human">();
  private readonly hostFactsBySession = new Map<string, AgentHostFactsAccumulator>();
  private readonly finalizedHostFacts = new Map<string, BrowserHostFacts>();
  private externalCdpConn: CdpConnection | null = null;
  private disposing = false;
  private unregisterAttention?: () => void;
  private readonly unsubscribeActivity: () => void;
  private readonly unsubscribeSessions: () => void;
  private readonly unsubscribeUserApprovals: () => void;
  private readonly unsubscribeHostStatus: () => void;
  /** Sessions whose last run ended or was interrupted. */
  private readonly endedRuns = new Set<string>();
  private readonly siteApprovals = new SiteApprovals((scope, sites) =>
    this.askSiteAccess(scope, sites),
  );
  private readonly unsubscribeConfig: () => void;
  private knownDenyPatterns = new Set<string>();

  constructor(private readonly options: BrowserServiceOptions) {
    this.miraHome = options.miraHome ?? resolveMiraHomeDir();

    this.egressProxy = new EgressProxy({
      dnsResolver: options.dnsResolver,
      getForbiddenLocalPorts: options.getForbiddenLocalPorts,
      getRules: (projectCwd) => this.listRules(projectCwd),
      isSessionOwnedListeningPort: (sessionId, port) =>
        this.isSessionOwnedListeningPort(sessionId, port),
      isOriginApproved: (sessionId, origin) => {
        const scope = this.approvalScope(sessionId);
        if (!scope || this.siteApprovals.isDeclined(scope.id, origin)) return false;
        return scope.unprompted || this.siteApprovals.isApproved(scope.id, origin);
      },
      onApprovalRequired: async (req) => {
        const scope = this.approvalScope(req.sessionId);
        if (!scope || this.siteApprovals.isDeclined(scope.id, req.origin)) return false;
        if (scope.unprompted) return true;
        // A tab left open after the run keeps loading; there is nobody to ask for it.
        if (req.sessionId && !this.isContextDriven(req.sessionId, req.contextId)) return undefined;
        return this.siteApprovals.request(scope.id, { origin: req.origin, url: req.url });
      },
      onOriginVisited: (contextId, origin) => {
        const sid = this.contextToSession.get(contextId);
        if (sid) {
          this.ensureHostFacts(sid).visitedOrigins.add(origin);
        }
        for (const t of this.tabs.values()) {
          if (t.acquired.contextKey === contextId && t.acquired.profileId) {
            this.profiles.recordVisitedOrigin(t.acquired.profileId, origin);
          }
        }
      },
      onBlocked: (ev) => {
        const sid = this.contextToSession.get(ev.contextId);
        if (sid) {
          const acc = this.ensureHostFacts(sid);
          acc.blockedRequests.set(
            ev.category,
            (acc.blockedRequests.get(ev.category) ?? 0) + 1,
          );
          if (ev.category === "user_declined") {
            acc.userDeclined.add(scrubSensitiveUrl(ev.url));
          }
        }
        for (const t of this.tabs.values()) {
          if (t.acquired.contextKey === ev.contextId) {
            t.controller.recordEgressBlock({
              url: ev.url,
              reason: ev.reason,
              category: ev.category,
            });
          }
        }
        this.publishWatchEvent({
          kind: "blocked",
          category: ev.category,
          url: scrubSensitiveUrl(ev.url),
          reason: ev.reason,
        });
      },
    });

    this.frameHub = new FrameHub({
      getConfiguredRemoteScope: options.getConfiguredRemoteScope,
      onInputFromStream: (tabId, event, caller) =>
        this.dispatchInput(tabId, event, caller),
      onHumanActivity: (tabId) => this.noteHumanActivity(tabId),
      onViewerCountChanged: (tabId, profileId) => {
        this.profiles.notifyViewerCountChanged(profileId);
        this.publishTabsUpdated();
        const t = this.tabs.get(tabId);
        if (t) t.updatedAt = Date.now();
      },
    });

    this.browserHost = new BrowserHostRegistry();

    this.profiles = new ProfileManager({
      miraHome: this.miraHome,
      egressProxy: this.egressProxy,
      getBinary: options.getBinary,
      getBrowserHost: () => this.browserHost.getActiveConnection(),
      migrationTimeoutMs: options.migrationTimeoutMs,
      getViewerCountForProfile: (pid) => this.frameHub.getViewerCountForProfile(pid),
      hasHumanControlledTab: (pid) => this.hasHumanControlledTab(pid),
      shouldHoldProfileOnDisconnect: (pid) => this.hasActiveTabsForProfile(pid),
      onProfilesChanged: () => this.publishProfilesUpdated(),
    });

    this.unsubscribeHostStatus = this.browserHost.onStatusChange((status) => {
      if (!status.connected || status.capabilities?.persistentContexts !== true) {
        return;
      }
      void this.profiles.flushPendingEmbeddedClears().catch(() => {});
      for (const profileId of [...this.hostReconnectTimers.keys()]) {
        void this.reconnectEmbeddedProfileTabs(profileId);
      }
    });

    this.unsubscribeActivity = options.kernel.events.on(
      SESSION_ACTIVITY_CHANGED_TOPIC,
      (raw) => {
        const payload = raw as {
          readonly sessionId?: string;
          readonly activity?: { readonly state?: string };
        };
        const state = payload?.activity?.state;
        if (!payload?.sessionId || !state) return;
        if (state === "idle" || state === "interrupted") {
          this.endedRuns.add(payload.sessionId);
          this.siteApprovals.abandon(payload.sessionId);
          this.releaseSessionTabs(payload.sessionId, state === "idle");
        } else {
          this.endedRuns.delete(payload.sessionId);
        }
      },
    );
    this.unsubscribeSessions = options.kernel.events.on(SESSION_UPDATED_TOPIC, (raw) => {
      const summary = raw as { readonly id?: string; readonly archived?: boolean };
      if (summary?.id && summary.archived) {
        this.releaseSessionTabs(summary.id);
        this.siteApprovals.forget(summary.id);
      }
    });
    this.unsubscribeUserApprovals = options.kernel.events.on(
      SESSION_APPROVAL_USER_ALLOWED_TOPIC,
      (raw) => {
        const { sessionId, detail } = raw as { sessionId: string; detail?: unknown };
        this.rememberApprovedOpen(sessionId, detail);
      },
    );
    this.knownDenyPatterns = this.collectGlobalDenyPatterns();
    this.unsubscribeConfig = options.kernel.events.on("config.updated", (raw) => {
      const payload = raw as
        | { readonly key?: string; readonly scope?: string; readonly cwd?: string }
        | undefined;
      if (
        payload?.key === undefined ||
        payload.key === "browser" ||
        payload.key === "browser.rules"
      ) {
        this.syncRuleChanges(payload?.scope === "project" || Boolean(payload?.cwd));
      }
    });

    const initialAttention = options.attention?.();
    if (initialAttention) {
      this.attachAttentionProvider(initialAttention);
    }
  }

  attachAttentionProvider(attention: BrowserAttentionSink): void {
    this.unregisterAttention?.();
    this.unregisterAttention = attention.registerProvider(() =>
      this.buildAttentionItems(),
    );
  }

  private translator() {
    return createCoreTranslator(this.options.configStore?.read().language);
  }

  private buildAttentionItems(): readonly AttentionItem[] {
    const t = this.translator();
    const items: AttentionItem[] = [];
    for (const tab of this.tabs.values()) {
      if (tab.controlState !== "paused_auth" || !tab.pauseWaiter) continue;
      items.push({
        id: tab.pauseWaiter.attentionId,
        kind: "agent-attention",
        title: t("browser.waitingSignInTitle", {
          profile: tab.acquired.profileName,
        }),
        summary: tab.pauseReason ?? t("browser.waitingSignInSummary"),
        ...(tab.rootSessionId ? { sessionId: tab.rootSessionId } : {}),
        ...(tab.projectCwd ? { cwd: tab.projectCwd } : {}),
        riskLevel: "medium",
        createdAt: tab.updatedAt,
        actions: [
          {
            id: "resume",
            label: t("browser.resumeLabel"),
            command: "browser.resume",
            params: { tabId: tab.id },
            primary: true,
          },
          {
            id: "takeover",
            label: t("browser.takeoverLabel"),
            command: "browser.takeover",
            params: { tabId: tab.id },
            destructive: true,
          },
        ],
      });
    }
    return items;
  }

  private isSessionOwnedListeningPort(
    sessionId: string | undefined,
    port: number,
  ): boolean {
    const sessions = this.options.sessions?.();
    // In standalone headless unit tests where SessionService is not mounted,
    // allow non-Core loopback test servers (Core ports & public->private taint remain hard-blocked).
    if (!sessions) return true;
    if (sessionId && !sessions.getSession(sessionId)) return true;

    const bashJobs = this.options.kernel.services.tryGet<BashJobManager>("bashJobs");
    if (!bashJobs) return false;

    const rootPids = new Set<number>();
    const candidateSessions = new Set<string>();
    if (sessionId) {
      candidateSessions.add(sessionId);
      const sess = sessions.getSession(sessionId);
      if (sess?.parentSessionId) {
        candidateSessions.add(sess.parentSessionId);
      }
    }

    for (const sid of candidateSessions) {
      for (const job of bashJobs.listJobs(sid)) {
        if (job.status === "running" && typeof job.pid === "number" && job.pid > 0) {
          rootPids.add(job.pid);
        }
      }
    }
    return isPortOwnedByPidSet(port, rootPids);
  }

  /** False once the run is over, unless a tab of this context is driven by someone again. */
  private isContextDriven(sessionId: string, contextKey: string): boolean {
    if (!this.endedRuns.has(sessionId)) return true;
    return [...this.tabs.values()].some(
      (t) => t.acquired.contextKey === contextKey && t.controlState !== "idle",
    );
  }

  /** Site approvals belong to the root session; `unprompted` modes never show a card. */
  private approvalScope(
    sessionId: string | undefined,
  ): { readonly id: string; readonly unprompted: boolean } | undefined {
    const sessions = this.options.sessions?.();
    if (!sessions || !sessionId) return undefined;
    const session = sessions.getSession(sessionId);
    if (!session) return undefined;
    const id = this.resolveRootSessionId(sessionId) ?? sessionId;
    const mode = (sessions.getSession(id) ?? session).permissionMode;
    return { id, unprompted: mode === "turbo" || mode === "auto" };
  }

  /** One approval card for every site collected for this root session. */
  private async askSiteAccess(
    scope: string,
    sites: readonly SiteRequest[],
  ): Promise<SiteAnswer> {
    const sessions = this.options.sessions?.();
    if (!sessions) return "unanswered";
    const origins = sites.map((site) => site.origin);
    const t = this.translator();
    const decision = await sessions.requestInteractiveApproval(scope, {
      action:
        origins.length === 1
          ? t("browser.allowAccessAction", { origin: origins[0]! })
          : t("browser.allowSitesAction", { count: origins.length }),
      detail: {
        tool: "browser",
        approvalGrant: "site",
        origin: origins[0]!,
        origins,
        url: scrubSensitiveUrl(sites[0]!.url),
        summary: origins.join(", "),
      },
    });
    if (decision.kind !== "allow") return decision.automatic ? "unanswered" : "deny";
    if (decision.scope === "always") {
      try {
        const added = origins.map((origin) => {
          const { hostname, port } = new URL(origin);
          return { pattern: port ? `${hostname}:${port}` : hostname, policy: "allow" as const };
        });
        const current = this.listRules().filter((r) => r.scope === "global");
        this.setGlobalRules([...current, ...added]);
      } catch {
        // The sites stay allowed for this session even if the rules cannot be saved.
      }
    }
    return "allow";
  }

  /** Allowing a `browser` open call also allows the exact origin of its URL. */
  private rememberApprovedOpen(sessionId: string, detail: unknown): void {
    const { toolName, input } = (detail ?? {}) as {
      readonly toolName?: unknown;
      readonly input?: { readonly action?: unknown; readonly url?: unknown };
    };
    if (toolName !== "browser" || input?.action !== "open" || typeof input.url !== "string") {
      return;
    }
    const scope = this.approvalScope(sessionId);
    const url = URL.parse(input.url.trim());
    if (!scope || !url || (url.protocol !== "http:" && url.protocol !== "https:")) return;
    const scheme = url.protocol.slice(0, -1);
    this.siteApprovals.approve(
      scope.id,
      formatOrigin(
        scheme,
        url.hostname.replace(/^\[|\]$/g, ""),
        Number(url.port) || (scheme === "https" ? 443 : 80),
      ),
    );
  }

  private resolveRootSessionId(sessionId?: string): string | undefined {
    if (!sessionId) return undefined;
    const sessions = this.options.sessions?.();
    if (!sessions) return sessionId;
    let cur = sessions.getSession(sessionId);
    let root = sessionId;
    let guard = 0;
    while (cur?.parentSessionId && guard < 8) {
      root = cur.parentSessionId;
      cur = sessions.getSession(root);
      guard++;
    }
    return root;
  }

  private resolveProjectCwd(sessionId?: string, explicitCwd?: string): string | undefined {
    if (explicitCwd?.trim()) return explicitCwd.trim();
    if (!sessionId) return undefined;
    return this.options.sessions?.()?.getSession(sessionId)?.cwd;
  }

  private ensureHostFacts(
    sessionId: string,
    profile = "ephemeral",
    contextKind: BrowserContextKind = "ephemeral",
  ): AgentHostFactsAccumulator {
    let acc = this.hostFactsBySession.get(sessionId);
    if (!acc) {
      if (this.hostFactsBySession.size >= 128) {
        const oldest = this.hostFactsBySession.keys().next().value;
        if (oldest !== undefined) this.hostFactsBySession.delete(oldest);
      }
      acc = {
        profile,
        contextKind,
        visitedOrigins: new Set(),
        blockedRequests: new Map(),
        userDeclined: new Set(),
        dialogs: [],
        uncaughtErrors: 0,
        failedRequests: 0,
        screenshots: [],
      };
      this.hostFactsBySession.set(sessionId, acc);
    } else {
      acc.profile = profile;
      acc.contextKind = contextKind;
    }
    return acc;
  }

  /**
   * Captures the independent `BrowserHostFacts` envelope (including an automatic
   * final-state screenshot SHA-256 + live URL/title) when a subagent completes.
   */
  async finalizeAgentHostFacts(
    sessionId: string,
  ): Promise<BrowserHostFacts | undefined> {
    const cached = this.finalizedHostFacts.get(sessionId);
    if (cached) return cached;

    const acc = this.hostFactsBySession.get(sessionId);
    if (!acc) return undefined;

    let finalState: BrowserHostFacts["finalState"] | undefined;
    const lastTab = acc.lastTabId ? this.tabs.get(acc.lastTabId) : undefined;
    if (lastTab && lastTab.acquired.connection.isConnected()) {
      try {
        const shot = await lastTab.controller.captureScreenshot();
        acc.screenshots.push(shot);
        finalState = {
          url: scrubSensitiveUrl(lastTab.controller.url),
          title: lastTab.controller.title,
          screenshotSha256: shot.sha256,
        };
      } catch {
        finalState = {
          url: scrubSensitiveUrl(lastTab.controller.url),
          title: lastTab.controller.title,
        };
      }
    }

    const blockedObj: Record<string, number> = {};
    for (const [k, v] of acc.blockedRequests) {
      blockedObj[k] = v;
    }

    const facts: BrowserHostFacts = {
      profile: acc.profile,
      contextKind: acc.contextKind,
      visitedOrigins: [...acc.visitedOrigins],
      blockedRequests: blockedObj,
      userDeclined: [...acc.userDeclined],
      dialogs: [...acc.dialogs],
      uncaughtErrors: acc.uncaughtErrors,
      failedRequests: acc.failedRequests,
      screenshots: [...acc.screenshots],
      ...(finalState ? { finalState } : {}),
    };

    if (this.finalizedHostFacts.size >= 128) {
      const oldest = this.finalizedHostFacts.keys().next().value;
      if (oldest !== undefined) this.finalizedHostFacts.delete(oldest);
    }
    this.finalizedHostFacts.set(sessionId, facts);
    this.hostFactsBySession.delete(sessionId);
    return facts;
  }

  getAgentHostFacts(sessionId: string): BrowserHostFacts | undefined {
    return this.finalizedHostFacts.get(sessionId);
  }

  listRules(projectCwd?: string): readonly BrowserActuationRule[] {
    const out: BrowserActuationRule[] = [];
    const projYaml = readProjectBrowserYaml(projectCwd);
    if (projYaml.rules) {
      out.push(...projYaml.rules);
    }
    const rawGlobal = this.options.configService?.getValue("browser.rules");
    if (Array.isArray(rawGlobal)) {
      for (const r of rawGlobal) {
        if (r && typeof r === "object" && !Array.isArray(r)) {
          const item = r as Record<string, unknown>;
          if (
            typeof item.pattern === "string" &&
            (item.policy === "allow" || item.policy === "ask" || item.policy === "deny")
          ) {
            out.push({
              pattern: item.pattern.trim(),
              policy: item.policy,
              scope: "global",
            });
          }
        }
      }
    }
    return out;
  }

  private isUrlDeniedByRule(rawUrl: string, projectCwd?: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const scheme = parsed.protocol.slice(0, -1);
      const port = parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : 80;
      return (
        evaluateBrowserRules(this.listRules(projectCwd), parsed.hostname, port, scheme) === "deny"
      );
    } catch {
      return false;
    }
  }

  private collectGlobalDenyPatterns(): Set<string> {
    return new Set(
      this.listRules()
        .filter((r) => r.policy === "deny")
        .map((r) => r.pattern.toLowerCase()),
    );
  }

  private ensureTabCacheFresh(tab: ManagedTab): Promise<void> {
    if (!tab.needsCacheClear) {
      return tab.cacheClearInFlight ?? Promise.resolve();
    }
    tab.needsCacheClear = false;
    const run = tab.controller
      .clearCache()
      .catch(() => {})
      .finally(() => {
        if (tab.cacheClearInFlight === run) {
          tab.cacheClearInFlight = undefined;
        }
      });
    tab.cacheClearInFlight = run;
    return run;
  }

  private markContextCacheDirty(contextKey: string): void {
    let leadTab: ManagedTab | undefined;
    for (const tab of this.tabs.values()) {
      if (tab.acquired.contextKey !== contextKey) continue;
      if (!leadTab) {
        leadTab = tab;
        tab.needsCacheClear = true;
        const p = this.ensureTabCacheFresh(tab);
        for (const sibling of this.tabs.values()) {
          if (sibling.acquired.contextKey === contextKey && sibling !== tab) {
            sibling.needsCacheClear = false;
            sibling.cacheClearInFlight = p;
          }
        }
      }
    }
  }

  private syncRuleChanges(forceCacheClear = false): readonly BrowserActuationRule[] {
    const nextRules = this.listRules();
    const nextDeny = new Set(
      nextRules.filter((r) => r.policy === "deny").map((r) => r.pattern.toLowerCase()),
    );
    const addedDeny = [...nextDeny].some((pat) => !this.knownDenyPatterns.has(pat));
    this.knownDenyPatterns = nextDeny;
    this.siteApprovals.revoke((scope, origin) => {
      const { protocol, hostname, port } = new URL(origin);
      const scheme = protocol.slice(0, -1);
      return (
        evaluateBrowserRules(
          this.listRules(this.options.sessions?.()?.getSession(scope)?.cwd),
          hostname.replace(/^\[|\]$/g, ""),
          Number(port) || (scheme === "https" || scheme === "wss" ? 443 : 80),
          scheme,
        ) === "deny"
      );
    });
    const revoked = this.egressProxy.enforceRules();
    if (addedDeny || forceCacheClear || revoked > 0) {
      const seenContexts = new Set<string>();
      for (const tab of this.tabs.values()) {
        if (seenContexts.has(tab.acquired.contextKey)) continue;
        seenContexts.add(tab.acquired.contextKey);
        this.markContextCacheDirty(tab.acquired.contextKey);
      }
    }
    return nextRules;
  }

  setGlobalRules(rules: readonly BrowserActuationRule[]): readonly BrowserActuationRule[] {
    const cleaned = rules
      .filter(
        (r) =>
          typeof r.pattern === "string" &&
          r.pattern.trim().length > 0 &&
          (r.policy === "allow" || r.policy === "ask" || r.policy === "deny"),
      )
      .map((r) => ({ pattern: r.pattern.trim(), policy: r.policy }));
    this.options.configService?.set("browser.rules", cleaned, { scope: "global" });
    return this.syncRuleChanges();
  }

  isExternalCdpEnabled(): { readonly enabled: boolean; readonly url?: string } {
    const enabled = this.options.configService?.getValue("browser.externalCdp.enabled") === true;
    const rawUrl = this.options.configService?.getValue("browser.externalCdp.url");
    return {
      enabled,
      ...(typeof rawUrl === "string" && rawUrl.trim() ? { url: rawUrl.trim() } : {}),
    };
  }

  setExternalCdpConfig(
    input: { readonly enabled: boolean; readonly url?: string; readonly confirmedRisk?: boolean },
    caller?: CallerContext,
  ): BrowserEngineStatus {
    if (caller && caller.kind !== "local") {
      throw new Error("External CDP configuration is restricted to local host access.");
    }
    if (input.enabled && !input.confirmedRisk) {
      throw new Error(
        "Enabling external cdpUrl bypasses Mira's EgressProxy outbound protection and requires explicit risk confirmation (`confirmedRisk: true`).",
      );
    }
    this.options.configService?.set("browser.externalCdp.enabled", Boolean(input.enabled), {
      scope: "global",
    });
    if (input.url !== undefined) {
      const trimmed = input.url.trim();
      if (trimmed) {
        this.options.configService?.set("browser.externalCdp.url", trimmed, { scope: "global" });
      } else {
        this.options.configService?.unset("browser.externalCdp.url", { scope: "global" });
      }
    }
    return this.getEngineStatus();
  }

  getEngineStatus(): BrowserEngineStatus {
    const ext = this.isExternalCdpEnabled();
    return getBrowserEngineStatus({
      miraHome: this.miraHome,
      externalCdpEnabled: ext.enabled,
      externalCdpUrl: ext.url,
    });
  }

  async installEngine(): Promise<BrowserEngineStatus> {
    return installManagedChromeForTesting({ miraHome: this.miraHome });
  }

  private toTabView(tab: ManagedTab): BrowserTabView {
    return {
      id: tab.id,
      title: tab.controller.title || tab.controller.url,
      url: scrubSensitiveUrl(tab.controller.url),
      profileName: tab.acquired.profileName,
      ...(tab.acquired.profileId ? { profileId: tab.acquired.profileId } : {}),
      contextKind: tab.acquired.contextKind,
      ...(tab.isolatedFromProfile ? { isolatedFromProfile: tab.isolatedFromProfile } : {}),
      controlState: tab.controlState,
      ...(tab.ownerSessionId ? { ownerSessionId: tab.ownerSessionId } : {}),
      ...(tab.rootSessionId ? { rootSessionId: tab.rootSessionId } : {}),
      ...(tab.pauseReason ? { pauseReason: tab.pauseReason } : {}),
      ...(tab.openerTabId ? { openerTabId: tab.openerTabId } : {}),
      viewport: tab.controller.currentViewport,
      viewportMode: tab.viewportMode ?? "auto",
      loading: tab.controller.isLoading,
      ...(tab.controller.loadError ? { loadError: tab.controller.loadError } : {}),
      ...(tab.activeStep ? { activeStep: tab.activeStep } : {}),
      screencastActive: this.frameHub.isScreencastActive(tab.id),
      viewerCount: this.frameHub.getViewerCount(tab.id),
      ...(tab.externalCdp ? { externalCdp: true } : {}),
      ...(tab.acquired.canOpenWindow ? { headed: true } : {}),
      ...(tab.acquired.connection.supportsNativeView ? { hostTargetId: tab.targetId } : {}),
      host: tab.acquired.host,
      ...(tab.controller.icon ? { icon: tab.controller.icon } : {}),
      createdAt: tab.createdAt,
      updatedAt: tab.updatedAt,
    };
  }

  listTabs(filter?: { readonly sessionId?: string }): readonly BrowserTabView[] {
    const all = [...this.tabs.values()];
    const filtered = filter?.sessionId
      ? all.filter(
          (t) =>
            t.ownerSessionId === filter.sessionId ||
            t.rootSessionId === filter.sessionId,
        )
      : all;
    return filtered
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((t) => this.toTabView(t));
  }

  private publishTabsUpdated(): void {
    this.options.kernel.events.emit(BROWSER_TABS_UPDATED_TOPIC, {
      tabs: this.listTabs(),
    });
  }

  private publishProfilesUpdated(): void {
    this.options.kernel.events.emit(BROWSER_PROFILES_UPDATED_TOPIC, {
      profiles: this.profiles.listProfiles(),
    });
  }

  private publishWatchEvent(payload: Record<string, unknown>): void {
    this.options.kernel.events.emit(BROWSER_EVENT_TOPIC, {
      timestamp: Date.now(),
      ...payload,
    });
  }

  /** Hands tabs back once the owning session's run ends, fails, or is interrupted. */
  releaseSessionTabs(sessionId: string, keepWaitingForUser = false): void {
    let changed = false;
    for (const tab of this.tabs.values()) {
      if (
        tab.ownerSessionId !== sessionId ||
        (tab.controlState !== "agent" && tab.controlState !== "paused_auth") ||
        (keepWaitingForUser && tab.pauseWaiter?.notifiesSession)
      ) {
        continue;
      }
      tab.controlState = "idle";
      tab.activeStep = undefined;
      tab.pauseReason = undefined;
      tab.humanActiveUntil = undefined;
      const waiter = tab.pauseWaiter;
      tab.pauseWaiter = undefined;
      waiter?.resolve(false);
      this.syncLease(tab);
      changed = true;
    }
    if (!changed) return;
    this.publishTabsUpdated();
    void this.options.attention?.()?.notifyChanged();
  }

  private contextHolderKind(
    tabs: ReadonlyArray<{ readonly controlState: BrowserTabControlState }>,
  ): "agent" | "human" {
    const controlling =
      tabs.find(
        (t) => t.controlState === "agent" || t.controlState === "paused_auth",
      ) ??
      tabs.find((t) => t.controlState === "manual") ??
      tabs[0];
    return controlling?.controlState === "manual" ? "human" : "agent";
  }

  /**
   * Synchronizes the EgressProxy context controller with the tabs sharing `contextKey`.
   * If any sibling tab is agent-controlled (`agent` or `paused_auth`), agent rules apply;
   * otherwise `manual` tabs use `human`, and all-`idle` contexts stay fail-closed as `agent`.
   */
  private syncEgressContext(contextKey: string): void {
    const siblings = [...this.tabs.values()].filter(
      (t) => t.acquired.contextKey === contextKey,
    );
    if (siblings.length === 0) return;
    const controlling =
      siblings.find(
        (t) => t.controlState === "agent" || t.controlState === "paused_auth",
      ) ??
      siblings.find((t) => t.controlState === "manual") ??
      siblings[0]!;
    const holderKind: "agent" | "human" = this.contextHolderKind(siblings);
    const prevHolder = this.lastHolderByContext.get(contextKey);
    this.lastHolderByContext.set(contextKey, holderKind);
    const revoked = this.egressProxy.updateContextOwner(
      contextKey,
      controlling.ownerSessionId,
      controlling.projectCwd,
      holderKind,
    );
    if ((prevHolder === "human" && holderKind === "agent") || revoked > 0) {
      this.markContextCacheDirty(contextKey);
    }
    if (controlling.ownerSessionId) {
      this.contextToSession.set(contextKey, controlling.ownerSessionId);
    } else {
      this.contextToSession.delete(contextKey);
    }
  }

  private hasHumanControlledTab(profileId: string): boolean {
    return [...this.tabs.values()].some(
      (t) =>
        t.acquired.profileId === profileId &&
        t.controlState === "manual" &&
        (t.moving || t.acquired.connection.isConnected()),
    );
  }

  private syncLease(tab: ManagedTab): void {
    this.syncEgressContext(tab.acquired.contextKey);
    const profileId = tab.acquired.profileId;
    if (!profileId) return;
    const driven = [...this.tabs.values()].some(
      (t) =>
        t.acquired.profileId === profileId &&
        (t.controlState === "agent" || t.controlState === "paused_auth"),
    );
    this.profiles.setLeaseTransferable(profileId, !driven);
    if (tab.acquired.headed) this.scheduleWindowClose(profileId);
  }

  /** Goes back to running without a window once nobody uses the profile's real one. */
  private scheduleWindowClose(profileId: string): void {
    clearTimeout(this.windowIdleTimers.get(profileId));
    const timer = setTimeout(() => {
      this.windowIdleTimers.delete(profileId);
      const tabs = [...this.tabs.values()].filter((t) => t.acquired.profileId === profileId);
      if (!tabs.some((t) => t.acquired.headed)) return;
      const inUse = tabs.some(
        (t) =>
          t.revealed ||
          t.controlState === "agent" ||
          t.controlState === "paused_auth" ||
          this.frameHub.getViewerCount(t.id) > 0,
      );
      if (inUse) this.scheduleWindowClose(profileId);
      else void this.setWindowed(profileId, false).catch(() => {});
    }, WINDOW_IDLE_MS);
    timer.unref?.();
    this.windowIdleTimers.set(profileId, timer);
  }

  /** Moves a profile and its open tabs into or out of a real window; pages reload. */
  private async setWindowed(profileId: string, headed: boolean): Promise<void> {
    await this.windowSwitches.get(profileId)?.catch(() => {});
    const tabs = [...this.tabs.values()].filter((t) => t.acquired.profileId === profileId);
    if (tabs.every((t) => Boolean(t.acquired.headed) === headed)) return;
    const run = this.moveTabs(profileId, tabs, headed).finally(() => {
      this.windowSwitches.delete(profileId);
    });
    this.windowSwitches.set(profileId, run);
    return run;
  }

  private async moveTabs(
    profileId: string,
    tabs: readonly ManagedTab[],
    headed: boolean,
  ): Promise<void> {
    const pages = tabs.map((tab) => ({
      tab,
      url: tab.controller.url,
      viewport: tab.controller.currentViewport,
    }));
    for (const { tab } of pages) {
      tab.moving = true;
      tab.controller.dispose();
    }
    try {
      const connection = await this.profiles.restartProfile(profileId, headed);
      for (const { tab, url, viewport } of pages) {
        if (this.tabs.get(tab.id) !== tab) continue;
        const acquired = { ...tab.acquired, connection, headed };
        const page = await this.attachPage(tab.id, acquired, tab.ownerSessionId);
        await page.controller.applyViewport(viewport);
        tab.acquired = acquired;
        tab.targetId = page.targetId;
        tab.controller = page.controller;
        tab.revealed = false;
        tab.moving = false;
        this.syncLease(tab);
        await this.frameHub.moveTab(tab.id, {
          targetId: page.targetId,
          connection,
          headed,
          cdpSessionId: page.controller.cdpSessionId,
        });
        if (url !== "about:blank") {
          await this.navigateManagedTab(tab, url, {
            allowLoadError: tab.controlState === "manual",
          });
        }
        this.frameHub.nudgeTabFrame(tab.id);
        if (tab.pauseWaiter?.untilChallengeCleared && !tab.controller.challengeActive) {
          this.resumeTab(tab.id);
        }
      }
    } catch (err) {
      for (const { tab } of pages) {
        if (tab.moving) await this.closeTab(tab.id);
      }
      throw err;
    }
    if (headed) this.scheduleWindowClose(profileId);
    this.publishTabsUpdated();
  }

  /** A verification that does not pass while the user browses by hand gets a real window too. */
  private async openWindowForViewer(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.controlState !== "manual") return;
    if (!tab.acquired.canOpenWindow || tab.acquired.headed) return;
    const passed = await tab.controller.waitForChallengeCleared(
      this.options.challengeGraceMs ?? CHALLENGE_GRACE_MS,
    );
    if (passed || tab.controlState !== "manual" || this.frameHub.getViewerCount(tabId) === 0) {
      return;
    }
    await this.setWindowed(tab.acquired.profileId!, true);
  }

  /** Puts an idle tab back under its session's control; false when its profile is in use elsewhere. */
  private reclaimIdleTab(tab: ManagedTab, sessionId: string): boolean {
    const profileId = tab.acquired.profileId;
    if (profileId && !this.profiles.reacquireLease(profileId, sessionId, tab.projectCwd)) {
      return false;
    }
    if (!tab.ownerSessionId) {
      tab.ownerSessionId = sessionId;
    }
    this.contextToSession.set(tab.acquired.contextKey, sessionId);
    tab.controlState = "agent";
    this.syncLease(tab);
    this.publishTabsUpdated();
    return true;
  }

  private reclaimIfIdle(tab: ManagedTab, sessionId: string | undefined): ManagedTab {
    if (sessionId && tab.controlState === "idle" && !this.reclaimIdleTab(tab, sessionId)) {
      throw new Error(
        `Browser profile "${tab.acquired.profileName}" is in use by another session. Call browser(action="open", url=...) to continue in a separate copy.`,
      );
    }
    return tab;
  }

  /** Waits out a site verification page, handing it to the user if it does not pass on its own. */
  private async passChallenge(
    tab: ManagedTab,
  ): Promise<{ readonly snapshot: PageSnapshotOutput; readonly byHuman: boolean }> {
    const graceMs = this.options.challengeGraceMs ?? CHALLENGE_GRACE_MS;
    let passed = await tab.controller.waitForChallengeCleared(graceMs);
    if (
      !passed &&
      tab.controlState === "agent" &&
      tab.acquired.canOpenWindow &&
      !tab.acquired.headed
    ) {
      // Sites are stricter with a windowless browser, so retry in a real window first.
      await this.setWindowed(tab.acquired.profileId!, true);
      passed = await tab.controller.waitForChallengeCleared(graceMs);
    }
    if (passed) {
      return { snapshot: await tab.controller.snapshotAfterLoad(), byHuman: false };
    }
    // Taken over or stopped during the grace period: do not turn that back into a pause.
    if (tab.controlState !== "agent") await this.waitForHumanYield(tab);
    const reason = this.translator()("browser.challengeReason");
    return { snapshot: await this.pauseTabForHuman(tab, reason, true), byHuman: true };
  }

  /** Reports what websites can observe; without a tab only the network part is filled in. */
  async inspectEnvironment(tabId?: string): Promise<BrowserEnvironmentView> {
    const tab = tabId ? this.tabs.get(tabId) : undefined;
    if (tabId && !tab) throw new Error(`Browser tab "${tabId}" not found.`);
    const [network, fingerprint] = await Promise.all([
      inspectNetwork({ resolve: this.options.dnsResolver ?? defaultDnsResolver }),
      tab?.controller.evaluate(FINGERPRINT_EXPRESSION).then(parseFingerprint),
    ]);
    return {
      network,
      ...(fingerprint ? { fingerprint } : {}),
      checks: evaluateEnvironment(network, fingerprint),
    };
  }

  /** Shows a tab in a real window, e.g. when a verification does not pass in the panel. */
  async revealTab(tabId: string): Promise<BrowserTabView> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Browser tab "${tabId}" not found.`);
    if (!tab.acquired.canOpenWindow) {
      throw new Error("This tab runs without a window; use the browser panel instead.");
    }
    if (!tab.acquired.headed) await this.setWindowed(tab.acquired.profileId!, true);
    const conn = tab.acquired.connection;
    tab.revealed = true;
    await conn.send("Emulation.clearDeviceMetricsOverride", {}, {
      sessionId: tab.controller.cdpSessionId,
    });
    await this.setWindowBounds(tab, { left: 120, top: 80, width: 1100, height: 800 });
    await conn.send("Target.activateTarget", { targetId: tab.targetId });
    return this.toTabView(tab);
  }

  private async setWindowBounds(
    tab: ManagedTab,
    bounds: {
      readonly left: number;
      readonly top: number;
      readonly width: number;
      readonly height: number;
    },
  ): Promise<void> {
    const conn = tab.acquired.connection;
    const { windowId } = await conn.send<{ windowId: number }>("Browser.getWindowForTarget", {
      targetId: tab.targetId,
    });
    await conn.send("Browser.setWindowBounds", { windowId, bounds });
  }

  private parkWindow(tab: ManagedTab): void {
    if (!tab.revealed) return;
    tab.revealed = false;
    void this.setWindowBounds(tab, PARKED_WINDOW_BOUNDS)
      .then(() => tab.controller.applyViewport({}))
      .catch(() => {});
  }

  /**
   * Navigates a popup / new-window request in the same tab for http(s) URLs,
   * applying rule checks and egress cache hygiene without resetting taint or
   * isolating a page-initiated navigation into an untainted context.
   */
  private async navigatePopupInPlace(tab: ManagedTab, url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) return;
    if (this.tabs.get(tab.id) !== tab || tab.moving || !tab.acquired.connection.isConnected()) {
      return;
    }
    const ctxKey = tab.acquired.contextKey;
    this.egressProxy.activateContextNavigation(ctxKey);
    const revoked = this.egressProxy.enforceRules(ctxKey);
    if (revoked > 0) {
      this.markContextCacheDirty(ctxKey);
    }
    await this.ensureTabCacheFresh(tab);
    if (this.tabs.get(tab.id) !== tab || tab.moving || !tab.acquired.connection.isConnected()) {
      return;
    }
    if (this.isUrlDeniedByRule(url, tab.projectCwd)) {
      const reason = "Blocked by browser rule";
      tab.controller.recordEgressBlock({ url, reason, category: "rule_deny" });
      this.publishWatchEvent({
        kind: "blocked",
        category: "rule_deny",
        url: scrubSensitiveUrl(url),
        reason,
      });
      return;
    }
    await tab.acquired.connection.send(
      "Page.navigate",
      { url },
      { sessionId: tab.controller.cdpSessionId },
    );
  }

  /**
   * A popup would open in front of the page inside the same window and freeze its
   * live view, so headed tabs follow the link in place instead.
   */
  private async followPopupInPlace(tab: ManagedTab, url: string): Promise<void> {
    const conn = tab.acquired.connection;
    await sleep(150);
    const { targetInfos } = await conn.send<{
      targetInfos: ReadonlyArray<{
        targetId: string;
        type: string;
        url: string;
        openerId?: string;
        browserContextId?: string;
      }>;
    }>("Target.getTargets", {});
    const managed = new Set([...this.tabs.values()].map((t) => t.targetId));
    const ctxId = tab.acquired.browserContextId;
    const popup = targetInfos.find(
      (t) =>
        t.type === "page" &&
        !managed.has(t.targetId) &&
        (!ctxId || t.browserContextId === ctxId) &&
        (t.openerId === tab.targetId || (url !== "" && t.url === url)),
    );
    if (!popup) return;
    await conn.send("Target.closeTarget", { targetId: popup.targetId });
    await this.navigatePopupInPlace(tab, url);
  }

  /**
   * Makes a page opened by another page a tab of its own. It shares the opener's
   * browser context, so network rules, site approvals and owner are the same.
   */
  private async adoptPopup(
    openerTabId: string,
    connection: CdpConnection,
    targetId: string,
  ): Promise<void> {
    const tabId = `tab_${randomUUID().slice(0, 10)}`;
    try {
      const opener = this.tabs.get(openerTabId);
      if (!opener) throw new Error("The opening tab is gone.");
      const { acquired } = opener;
      const { controller } = await this.attachPage(tabId, acquired, opener.ownerSessionId, targetId);
      const { targetInfos } = await connection.send<{
        targetInfos: ReadonlyArray<{ targetId: string }>;
      }>("Target.getTargets", {});
      // It may have closed itself, or the opener gone, while attaching.
      if (
        this.tabs.get(openerTabId)?.acquired !== acquired ||
        !targetInfos.some((t) => t.targetId === targetId)
      ) {
        controller.dispose();
        throw new Error("The popup or its opener closed.");
      }
      const now = Date.now();
      const managed: ManagedTab = {
        id: tabId,
        targetId,
        acquired,
        controller,
        externalCdp: opener.externalCdp,
        openerTabId,
        controlState: opener.controlState,
        ...(opener.pauseReason ? { pauseReason: opener.pauseReason } : {}),
        ...(opener.ownerSessionId ? { ownerSessionId: opener.ownerSessionId } : {}),
        ...(opener.rootSessionId ? { rootSessionId: opener.rootSessionId } : {}),
        ...(opener.projectCwd ? { projectCwd: opener.projectCwd } : {}),
        ...(opener.implicitProfile ? { implicitProfile: opener.implicitProfile } : {}),
        ...(opener.isolatedFromProfile
          ? { isolatedFromProfile: opener.isolatedFromProfile }
          : {}),
        createdAt: now,
        updatedAt: now,
      };
      this.tabs.set(tabId, managed);
      this.syncLease(managed);
      this.frameHub.registerTab({
        tabId,
        targetId,
        profileId: acquired.profileId,
        getProfileName: () => acquired.profileName,
        getViewport: () => managed.controller.currentViewport,
        connection,
        headed: acquired.headed,
        cdpSessionId: controller.cdpSessionId,
      });
      this.publishTabsUpdated();
      // The page was already loading, so its address is read rather than waited for.
      const snapshot = await controller.snapshotAfterLoad().catch(() => undefined);
      if (!this.tabs.has(tabId)) return;
      this.publishTabsUpdated();
      this.publishWatchEvent({
        kind: "open",
        tabId,
        profile: acquired.profileName,
        contextKind: acquired.contextKind,
        url: scrubSensitiveUrl(snapshot?.url ?? controller.url),
      });
      this.frameHub.nudgeTabFrame(tabId);
    } catch (err) {
      this.tabCloseUnsubs.get(tabId)?.();
      this.tabCloseUnsubs.delete(tabId);
      await connection.send("Target.closeTarget", { targetId }).catch(() => {});
      throw err;
    }
  }

  /** A tab together with its opener and popups: one task, under one control state. */
  private popupFamily(tab: ManagedTab): ManagedTab[] {
    let root = tab;
    for (let parent; root.openerTabId && (parent = this.tabs.get(root.openerTabId)); ) {
      root = parent;
    }
    const family = [root];
    for (const member of family) {
      for (const other of this.tabs.values()) {
        if (other.openerTabId === member.id) family.push(other);
      }
    }
    return family.includes(tab) ? family : [tab];
  }

  private resolveTargetTabForSession(
    tabId: string | undefined,
    sessionId: string | undefined,
    requireAgentOwnership: boolean,
  ): ManagedTab {
    if (tabId) {
      const found = this.tabs.get(tabId);
      if (!found) {
        throw new Error(`Browser tab "${tabId}" not found.`);
      }
      if (
        requireAgentOwnership &&
        sessionId &&
        found.ownerSessionId &&
        found.ownerSessionId !== sessionId
      ) {
        throw new Error(
          `Browser tab "${tabId}" belongs to another session and cannot be controlled by this subagent.`,
        );
      }
      if (requireAgentOwnership && found.controlState === "manual") {
        throw new Error(
          `Browser tab "${tabId}" was taken over by the user (manual control). ${HANDBACK_HINT}`,
        );
      }
      return requireAgentOwnership ? this.reclaimIfIdle(found, sessionId) : found;
    }

    if (sessionId) {
      const owned = [...this.tabs.values()]
        .filter((t) => t.ownerSessionId === sessionId)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (owned) {
        if (requireAgentOwnership && owned.controlState === "manual") {
          throw new Error(
            `Browser tab "${owned.id}" was taken over by the user (manual control). ${HANDBACK_HINT}`,
          );
        }
        return requireAgentOwnership ? this.reclaimIfIdle(owned, sessionId) : owned;
      }
    }

    const latest = [...this.tabs.values()].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!latest || requireAgentOwnership) {
      throw new Error('No active browser tab for this session. Call browser(action="open", url=...) first.');
    }
    return latest;
  }

  private isExplicitLocalTargetUrl(rawUrl: string): boolean {
    try {
      const h = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
      return (
        h === "localhost" ||
        h.endsWith(".localhost") ||
        h === "127.0.0.1" ||
        h === "::1"
      );
    } catch {
      return false;
    }
  }

  private async isolateTabToUntaintedContext(tab: ManagedTab): Promise<boolean> {
    const prevAcquired = tab.acquired;
    const prevController = tab.controller;
    const prevTargetId = tab.targetId;
    const prevViewport = prevController.currentViewport;
    tab.moving = true;
    let nextAcquired: AcquiredBrowserContext | undefined;
    try {
      nextAcquired = await this.profiles.acquireContext({
        profileSpec: "ephemeral",
        holderKind: tab.controlState === "manual" ? "human" : "agent",
        holderId: tab.ownerSessionId ?? "manual",
        sessionId: tab.ownerSessionId,
        projectCwd: tab.projectCwd,
      });
      if (this.tabs.get(tab.id) !== tab || this.disposing) {
        await nextAcquired.release();
        tab.moving = false;
        return false;
      }
      const page = await this.attachPage(tab.id, nextAcquired, tab.ownerSessionId);
      await page.controller.applyViewport(prevViewport);
      tab.acquired = nextAcquired;
      tab.targetId = page.targetId;
      tab.controller = page.controller;
      await this.frameHub.moveTab(tab.id, {
        targetId: page.targetId,
        connection: nextAcquired.connection,
        headed: Boolean(nextAcquired.headed),
        cdpSessionId: page.controller.cdpSessionId,
      });
      prevController.dispose();
      if (prevAcquired.connection.isConnected()) {
        await prevAcquired.connection
          .send("Target.closeTarget", { targetId: prevTargetId }, { timeoutMs: 2_000 })
          .catch(() => {});
      }
      const sibling = [...this.tabs.values()].find(
        (other) => other.acquired.contextKey === prevAcquired.contextKey,
      );
      if (sibling) {
        this.syncLease(sibling);
      } else {
        this.contextToSession.delete(prevAcquired.contextKey);
        this.lastHolderByContext.delete(prevAcquired.contextKey);
        await prevAcquired.release().catch(() => {});
      }
      tab.moving = false;
      tab.isolatedFromProfile = prevAcquired.profileName || "ephemeral";
      tab.updatedAt = Date.now();
      this.syncLease(tab);
      this.publishTabsUpdated();
      return true;
    } catch {
      if (nextAcquired) {
        await nextAcquired.release().catch(() => {});
      }
      tab.moving = false;
      return false;
    }
  }

  private async navigateManagedTab(
    tab: ManagedTab,
    targetUrl: string,
    options?: { readonly allowLoadError?: boolean },
  ): Promise<PageSnapshotOutput> {
    const ctxKey = tab.acquired.contextKey;
    this.egressProxy.activateContextNavigation(ctxKey);
    const revoked = this.egressProxy.enforceRules(ctxKey);
    if (revoked > 0) {
      this.markContextCacheDirty(ctxKey);
    }
    await this.ensureTabCacheFresh(tab);
    if (revoked > 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    const bypassCache = this.isUrlDeniedByRule(targetUrl, tab.projectCwd);
    if (this.isExplicitLocalTargetUrl(targetUrl)) {
      const siblingOnPublic = [...this.tabs.values()].some(
        (other) =>
          other.id !== tab.id &&
          other.acquired.contextKey === ctxKey &&
          other.controller.url !== "about:blank" &&
          !other.controller.loadError &&
          !this.isExplicitLocalTargetUrl(other.controller.url),
      );
      if (!siblingOnPublic) {
        if (
          tab.controller.url !== "about:blank" &&
          !this.isExplicitLocalTargetUrl(tab.controller.url)
        ) {
          await tab.controller.navigate("about:blank").catch(() => {});
        }
        this.egressProxy.resetContextTaint(ctxKey);
      } else if (tab.controlState === "manual") {
        // Keep public sibling tabs in their tainted context so public -> private SSRF
        // stays blocked, while giving manual localhost navigation its own clean context.
        const moved = await this.isolateTabToUntaintedContext(tab);
        if (moved) {
          this.egressProxy.activateContextNavigation(tab.acquired.contextKey);
        }
      }
    }
    return tab.controller.navigate(
      targetUrl,
      bypassCache ? { ...options, bypassCache: true } : options,
    );
  }

  async openTab(input: {
    readonly url: string;
    readonly tabId?: string;
    readonly profileSpec?: string | { readonly fork: string; readonly snapshotId?: string };
    readonly onConflict?: BrowserLeaseConflictPolicy;
    readonly controlState?: BrowserTabControlState;
    readonly sessionId?: string;
    readonly projectCwd?: string;
    readonly cdpUrl?: string;
    readonly caller?: CallerContext;
  }): Promise<{ readonly tab: BrowserTabView; readonly snapshot: PageSnapshotOutput }> {
    const url = input.url.trim();
    if (url !== "about:blank" && !/^https?:\/\//i.test(url)) {
      throw new Error('Browser open requires an http:// or https:// URL.');
    }

    const projectCwd = this.resolveProjectCwd(input.sessionId, input.projectCwd);
    const rootSessionId = this.resolveRootSessionId(input.sessionId);
    const effectiveControlState: BrowserTabControlState =
      input.controlState ?? (input.sessionId ? "agent" : "manual");

    // Reuse existing tab if explicitly specified or owned by the same subagent with matching profile
    if (input.tabId && this.tabs.has(input.tabId)) {
      const existing = this.resolveTargetTabForSession(
        input.tabId,
        input.sessionId,
        effectiveControlState === "agent",
      );
      if (effectiveControlState === "agent") this.assertNotWaitingForUser(existing);
      this.syncLease(existing);
      let snapshot = await this.navigateManagedTab(existing, url, {
        allowLoadError:
          existing.controlState === "manual" || effectiveControlState === "manual",
      });
      if (effectiveControlState === "agent" && existing.controller.challengeActive) {
        snapshot = (await this.passChallenge(existing)).snapshot;
      }
      existing.activeStep = undefined;
      existing.updatedAt = Date.now();
      this.publishTabsUpdated();
      this.publishWatchEvent({ kind: "navigate", tabId: existing.id, url: scrubSensitiveUrl(url) });
      this.frameHub.nudgeTabFrame(existing.id);
      return { tab: this.toTabView(existing), snapshot };
    }

    // Local dev servers are tested in a clean, pinned engine; the web gets the project's profile.
    const implicitProfile =
      input.profileSpec || input.cdpUrl || readProjectBrowserYaml(projectCwd).defaultProfile
        ? undefined
        : projectCwd && !this.isExplicitLocalTargetUrl(url)
          ? "project"
          : "ephemeral";
    let replacedTabId: string | undefined;
    if (input.sessionId && !input.profileSpec) {
      const sameOwner = [...this.tabs.values()].find(
        (t) =>
          t.ownerSessionId === input.sessionId &&
          (t.controlState === "agent" || t.controlState === "idle"),
      );
      const reusable =
        sameOwner &&
        (!sameOwner.implicitProfile ||
          !implicitProfile ||
          sameOwner.implicitProfile === implicitProfile) &&
        (sameOwner.controlState === "agent" || this.reclaimIdleTab(sameOwner, input.sessionId));
      if (sameOwner && !reusable) replacedTabId = sameOwner.id;
      if (sameOwner && reusable) {
        let snapshot = await this.navigateManagedTab(sameOwner, url);
        if (sameOwner.controller.challengeActive) {
          snapshot = (await this.passChallenge(sameOwner)).snapshot;
        }
        sameOwner.activeStep = undefined;
        sameOwner.updatedAt = Date.now();
        this.publishTabsUpdated();
        this.publishWatchEvent({ kind: "navigate", tabId: sameOwner.id, url: scrubSensitiveUrl(url) });
        this.frameHub.nudgeTabFrame(sameOwner.id);
        return { tab: this.toTabView(sameOwner), snapshot };
      }
    }

    let acquired: AcquiredBrowserContext;
    let externalCdp = false;

    if (input.cdpUrl) {
      if (input.caller && input.caller.kind !== "local") {
        throw new Error("External cdpUrl connections are never permitted from remote callers.");
      }
      const extCfg = this.isExternalCdpEnabled();
      if (!extCfg.enabled) {
        throw new Error(
          "External cdpUrl browser attachment is disabled by default. Enable it in Settings -> Browser first.",
        );
      }
      if (!this.externalCdpConn || !this.externalCdpConn.isConnected()) {
        this.externalCdpConn = await CdpWebSocketConnection.connect(input.cdpUrl);
      }
      const conn = this.externalCdpConn;
      acquired = {
        contextKey: `external:${randomUUID().slice(0, 8)}`,
        connection: conn,
        profileName: "external-cdp",
        contextKind: "named",
        host: "external",
        release: async () => {},
      };
      externalCdp = true;
    } else {
      acquired = await this.profiles.acquireContext({
        profileSpec: input.profileSpec,
        holderKind: effectiveControlState === "manual" ? "human" : "agent",
        holderId: input.sessionId ?? "manual",
        sessionId: input.sessionId,
        projectCwd,
        onConflict: input.onConflict,
        persistentDefault: implicitProfile === "project",
      });
    }

    if (input.sessionId) {
      this.contextToSession.set(acquired.contextKey, input.sessionId);
      this.ensureHostFacts(input.sessionId, acquired.profileName, acquired.contextKind);
    }

    let openedTabId: string | undefined;
    try {
      const tabId = `tab_${randomUUID().slice(0, 10)}`;
      const { targetId, controller } = await this.attachPage(tabId, acquired, input.sessionId);

      const now = Date.now();
      const managed: ManagedTab = {
        id: tabId,
        targetId,
        acquired,
        controller,
        externalCdp,
        controlState: effectiveControlState,
        ...(input.sessionId ? { ownerSessionId: input.sessionId } : {}),
        ...(rootSessionId ? { rootSessionId } : {}),
        ...(projectCwd ? { projectCwd } : {}),
        ...(implicitProfile ? { implicitProfile } : {}),
        createdAt: now,
        updatedAt: now,
      };
      this.tabs.set(tabId, managed);
      openedTabId = tabId;
      this.syncLease(managed);
      if (input.sessionId) {
        this.ensureHostFacts(input.sessionId).lastTabId = tabId;
      }

      this.frameHub.registerTab({
        tabId,
        targetId,
        profileId: acquired.profileId,
        getProfileName: () => acquired.profileName,
        getViewport: () => managed.controller.currentViewport,
        connection: acquired.connection,
        headed: acquired.headed,
        cdpSessionId: controller.cdpSessionId,
      });

      this.publishTabsUpdated();
      if (replacedTabId) await this.closeTab(replacedTabId);
      let snapshot = await this.navigateManagedTab(managed, url, {
        allowLoadError: managed.controlState === "manual",
      });
      if (managed.controlState === "agent" && managed.controller.challengeActive) {
        snapshot = (await this.passChallenge(managed)).snapshot;
      }
      managed.activeStep = undefined;
      managed.updatedAt = Date.now();
      this.publishTabsUpdated();
      this.publishWatchEvent({
        kind: "open",
        tabId,
        profile: managed.acquired.profileName,
        contextKind: managed.acquired.contextKind,
        url: scrubSensitiveUrl(snapshot.url),
      });
      this.frameHub.nudgeTabFrame(tabId);

      return { tab: this.toTabView(managed), snapshot };
    } catch (err) {
      // A registered tab stays open and releases its context when closed.
      const contextInUse = [...this.tabs.values()].some(
        (t) => t.acquired.contextKey === acquired.contextKey,
      );
      if (!openedTabId && !contextInUse) await acquired.release();
      throw err;
    }
  }

  /** Opens a blank page for a tab in the given browser context and wires up its controller. */
  private async attachPage(
    tabId: string,
    acquired: AcquiredBrowserContext,
    sessionId: string | undefined,
    existingTargetId?: string,
  ): Promise<{ readonly targetId: string; readonly controller: BrowserPageController }> {
    const { connection } = acquired;
    const targetId = existingTargetId ?? (await createPageTarget(connection, acquired));
    if (!acquired.headed) {
      await connection
        .send("Target.activateTarget", { targetId }, { timeoutMs: 2_000 })
        .catch(() => {});
    }
    const { sessionId: cdpSessionId } = await connection.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
    );

    if (connection.supportsPopupTabs) {
      await connection.send("Target.allowPopups", { targetId });
    }

    const controller = new BrowserPageController({
      tabId,
      connection,
      targetId,
      mainSessionId: cdpSessionId,
      ...(acquired.browserContextId ? { browserContextId: acquired.browserContextId } : {}),
      downloadsDir: this.profiles.downloadsDir(sessionId ?? tabId),
      screenshotDir: path.join(this.miraHome, "browser", "screenshots"),
      storageHydrationScript: acquired.storageHydrationScript,
      pendingHydrationOrigins: acquired.pendingHydrationOrigins,
      onOriginHydrated: (origin) => {
        const profileId = this.tabs.get(tabId)?.acquired.profileId ?? acquired.profileId;
        if (!profileId) return;
        const updated = this.profiles.markMigrationOriginApplied(profileId, origin);
        for (const sibling of this.tabs.values()) {
          if (sibling.acquired.profileId !== profileId) continue;
          sibling.acquired = {
            ...sibling.acquired,
            storageHydrationScript: updated.script,
            pendingHydrationOrigins: updated.origins,
          };
          void sibling.controller.updateStorageHydration(updated.script, updated.origins);
        }
      },
      onDetached: () => {
        const m = this.tabs.get(tabId);
        if (!m || m.moving) return;
        void this.closeTab(tabId);
      },
      onWindowOpen: (popupUrl) => {
        const m = this.tabs.get(tabId);
        if (!m || !/^https?:\/\//i.test(popupUrl)) return;
        if (m.acquired.canOpenWindow) {
          void this.followPopupInPlace(m, popupUrl).catch(() => {});
        } else if (
          !m.acquired.connection.supportsPopupTabs &&
          (m.acquired.connection.supportsNativeView ||
            m.acquired.connection.supportsPersistentContexts)
        ) {
          void this.navigatePopupInPlace(m, popupUrl).catch(() => {});
        }
      },
      onPopupCreated: (popupTargetId) =>
        void this.adoptPopup(tabId, connection, popupTargetId).catch((err: unknown) => {
          console.error("[browser] failed to take over a popup:", err);
        }),
      onChallengeStarted: () => void this.openWindowForViewer(tabId).catch(() => {}),
      onChallengeCleared: () => {
        if (this.tabs.get(tabId)?.pauseWaiter?.untilChallengeCleared) this.resumeTab(tabId);
      },
      headed: acquired.headed,
      settlePointer: async () => {
        const m = this.tabs.get(tabId);
        if (m?.controlState !== "agent" || this.frameHub.getViewerCount(tabId) === 0) {
          return false;
        }
        await sleep(BROWSER_POINTER_GLIDE_MS);
        await this.waitForHumanYield(m);
        return true;
      },
      onCursor: (ev: BrowserCursorEvent) => {
        const m = this.tabs.get(tabId);
        if (m) {
          m.activeStep = ev.label;
          m.updatedAt = Date.now();
        }
        this.options.kernel.events.emit(BROWSER_CURSOR_TOPIC, ev);
        this.publishWatchEvent({
          kind: "cursor",
          cursorKind: ev.kind,
          tabId: ev.tabId,
          x: ev.x,
          y: ev.y,
          ...(ev.label ? { label: ev.label } : {}),
        });
      },
      onDialog: (rec) => {
        if (sessionId) this.ensureHostFacts(sessionId).dialogs.push(rec);
        this.publishWatchEvent({ kind: "dialog", tabId, ...rec });
      },
      onPageUpdated: () => {
        const m = this.tabs.get(tabId);
        if (m) m.updatedAt = Date.now();
        this.publishTabsUpdated();
      },
      onUncaughtError: () => {
        if (sessionId) this.ensureHostFacts(sessionId).uncaughtErrors++;
      },
      onFailedRequest: () => {
        if (sessionId) this.ensureHostFacts(sessionId).failedRequests++;
      },
    });
    this.tabCloseUnsubs.get(tabId)?.();
    const unsubClose = connection.onClose(() => {
      const m = this.tabs.get(tabId);
      if (!m || m.moving || m.acquired.connection !== connection) return;
      // A popup only means something next to its opener, so it is neither restored nor moved.
      if (m.openerTabId && !this.disposing) {
        void this.closeTab(tabId);
        return;
      }
      if (
        m.acquired.contextKind === "named" &&
        m.acquired.profileId &&
        m.acquired.host === "embedded" &&
        !this.disposing
      ) {
        this.scheduleEmbeddedProfileDisconnect(m.acquired.profileId, connection);
        return;
      }
      if (connection.managedExternally && !this.disposing) {
        void this.fallbackBrowserHostTab(tabId, connection);
        return;
      }
      void this.closeTab(tabId);
    });
    this.tabCloseUnsubs.set(tabId, unsubClose);
    await controller.initialize();
    return { targetId, controller };
  }

  private hasActiveTabsForProfile(profileId: string): boolean {
    if (this.pendingReconnects.has(profileId)) return true;
    for (const t of this.tabs.values()) {
      if (t.acquired.profileId === profileId) return true;
    }
    return false;
  }

  private scheduleEmbeddedProfileDisconnect(
    profileId: string,
    deadConnection: CdpConnection,
  ): void {
    if (this.hostReconnectTimers.has(profileId) || this.disposing) return;
    const lost = [...this.tabs.values()].filter(
      (t) =>
        t.acquired.profileId === profileId &&
        !t.moving &&
        t.acquired.connection === deadConnection,
    );
    // Popups go first, while their openers still hold the profile.
    for (const popup of lost) {
      if (popup.openerTabId) void this.closeTab(popup.id);
    }
    const affected = lost.filter((t) => !t.openerTabId);
    if (affected.length === 0) return;

    const snapshots = affected.map((tab) => {
      const snap = {
        tab,
        url: tab.controller.url,
        viewport: tab.controller.currentViewport,
        prevAcquired: tab.acquired,
      };
      tab.moving = true;
      tab.controller.dispose();
      return snap;
    });
    this.pendingReconnects.set(profileId, snapshots);

    const status = this.browserHost.getStatus();
    if (status.connected && status.capabilities?.persistentContexts === true) {
      void this.reconnectEmbeddedProfileTabs(profileId);
      return;
    }

    const graceMs = this.options.hostReconnectGraceMs ?? BROWSER_HOST_RECONNECT_GRACE_MS;
    const timer = setTimeout(() => {
      this.hostReconnectTimers.delete(profileId);
      void this.fallbackEmbeddedProfileTabsToExternal(profileId);
    }, graceMs);
    timer.unref?.();
    this.hostReconnectTimers.set(profileId, timer);
  }

  private async reconnectEmbeddedProfileTabs(profileId: string): Promise<void> {
    const timer = this.hostReconnectTimers.get(profileId);
    if (timer) {
      clearTimeout(timer);
      this.hostReconnectTimers.delete(profileId);
    }
    const snapshots = this.pendingReconnects.get(profileId);
    this.pendingReconnects.delete(profileId);
    if (!snapshots || snapshots.length === 0 || this.disposing) return;

    const alive = snapshots.filter((s) => this.tabs.get(s.tab.id) === s.tab);
    if (alive.length === 0) {
      await this.profiles.releaseDisconnectedProfile(profileId);
      return;
    }

    const lead = alive[0]!.tab;
    const holderKind = this.contextHolderKind(alive.map((s) => s.tab));
    try {
      const proc = await this.profiles.reattachEmbeddedProfile(
        profileId,
        lead.ownerSessionId,
        lead.projectCwd,
        holderKind,
      );
      await this.restoreProfileTabsOnProcess(alive, proc);
      this.publishTabsUpdated();
    } catch {
      this.pendingReconnects.set(profileId, alive);
      await this.fallbackEmbeddedProfileTabsToExternal(profileId);
    }
  }

  private async fallbackEmbeddedProfileTabsToExternal(profileId: string): Promise<void> {
    const timer = this.hostReconnectTimers.get(profileId);
    if (timer) {
      clearTimeout(timer);
      this.hostReconnectTimers.delete(profileId);
    }
    const snapshots = this.pendingReconnects.get(profileId);
    this.pendingReconnects.delete(profileId);
    if (!snapshots || snapshots.length === 0 || this.disposing) return;

    const alive = snapshots.filter((s) => this.tabs.get(s.tab.id) === s.tab);
    if (alive.length === 0) {
      await this.profiles.releaseDisconnectedProfile(profileId);
      return;
    }

    const lead = alive[0]!.tab;
    const holderKind = this.contextHolderKind(alive.map((s) => s.tab));
    try {
      const proc = await this.profiles.fallbackProfileToExternal(
        profileId,
        lead.ownerSessionId,
        lead.projectCwd,
        holderKind,
      );
      await this.restoreProfileTabsOnProcess(alive, proc);
      this.publishTabsUpdated();
    } catch {
      for (const { tab } of alive) {
        tab.moving = false;
        await this.closeTab(tab.id).catch(() => {});
      }
      await this.profiles.releaseDisconnectedProfile(profileId).catch(() => {});
    }
  }

  private async restoreProfileTabsOnProcess(
    snapshots: ReadonlyArray<{
      readonly tab: ManagedTab;
      readonly url: string;
      readonly viewport: BrowserViewportSize;
      readonly prevAcquired: AcquiredBrowserContext;
    }>,
    proc: {
      readonly profileId: string;
      readonly connection: CdpConnection;
      readonly contextId: string;
      readonly browserContextId?: string;
      readonly host: "embedded" | "external";
      readonly embedded: boolean;
      readonly headed: boolean;
      readonly storageHydrationScript?: string;
      readonly pendingHydrationOrigins?: readonly string[];
    },
  ): Promise<void> {
    for (const { tab, url, viewport, prevAcquired } of snapshots) {
      if (this.tabs.get(tab.id) !== tab) continue;
      const nextAcquired: AcquiredBrowserContext = {
        ...prevAcquired,
        contextKey: proc.contextId,
        connection: proc.connection,
        browserContextId: proc.browserContextId,
        host: proc.host,
        headed: proc.headed,
        canOpenWindow: !proc.embedded && prevAcquired.canOpenWindow,
        storageHydrationScript: proc.storageHydrationScript,
        pendingHydrationOrigins: proc.pendingHydrationOrigins,
      };
      const page = await this.attachPage(tab.id, nextAcquired, tab.ownerSessionId);
      await page.controller.applyViewport(viewport);
      tab.acquired = nextAcquired;
      tab.targetId = page.targetId;
      tab.controller = page.controller;
      tab.moving = false;
      this.syncLease(tab);
      await this.frameHub.moveTab(tab.id, {
        targetId: page.targetId,
        connection: proc.connection,
        headed: proc.headed,
        cdpSessionId: page.controller.cdpSessionId,
      });
      if (url && url !== "about:blank") {
        await this.navigateManagedTab(tab, url, {
          allowLoadError: tab.controlState === "manual",
        });
      }
      this.frameHub.nudgeTabFrame(tab.id);
    }
  }

  private async maybeClearSignInRequired(tab: ManagedTab): Promise<void> {
    const profileId = tab.acquired.profileId;
    if (
      !profileId ||
      tab.acquired.host !== "embedded" ||
      !tab.acquired.connection.isConnected()
    ) {
      return;
    }
    const view = this.profiles
      .listProfiles({ projectCwd: tab.projectCwd })
      .find((p) => p.id === profileId);
    if (!view?.signInRequired) return;
    try {
      const { cookies } = await tab.acquired.connection.send<{
        cookies?: ReadonlyArray<unknown>;
      }>(
        "Storage.getCookies",
        tab.acquired.browserContextId ? { browserContextId: tab.acquired.browserContextId } : {},
      );
      if (Array.isArray(cookies) && cookies.length > 0) {
        this.profiles.clearSignInRequired(profileId);
      }
    } catch {
      // ignore cookie probe errors
    }
  }

  /**
   * Moves a live tab from a disconnected browser host bridge back onto Core's
   * self-launched Chrome so desktop and mobile `/browser-stream` viewers keep working.
   */
  private async fallbackBrowserHostTab(
    tabId: string,
    deadConnection: CdpConnection,
  ): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.moving || tab.acquired.connection !== deadConnection || this.disposing) {
      return;
    }
    const prevUrl = tab.controller.url;
    const prevViewport = tab.controller.currentViewport;
    const prevAcquired = tab.acquired;
    tab.moving = true;
    tab.controller.dispose();

    let nextAcquired: AcquiredBrowserContext | undefined;
    try {
      nextAcquired = await this.profiles.acquireContext({
        profileSpec: prevAcquired.contextKind === "fork"
          ? { fork: prevAcquired.profileName }
          : "ephemeral",
        holderKind: tab.controlState === "manual" ? "human" : "agent",
        holderId: tab.ownerSessionId ?? "manual",
        sessionId: tab.ownerSessionId,
        projectCwd: tab.projectCwd,
      });
      if (this.tabs.get(tabId) !== tab || this.disposing) {
        await nextAcquired.release();
        return;
      }
      const page = await this.attachPage(tabId, nextAcquired, tab.ownerSessionId);
      await page.controller.applyViewport(prevViewport);
      tab.acquired = nextAcquired;
      tab.targetId = page.targetId;
      tab.controller = page.controller;
      tab.moving = false;
      this.contextToSession.delete(prevAcquired.contextKey);
      this.syncLease(tab);
      await this.frameHub.moveTab(tabId, {
        targetId: page.targetId,
        connection: nextAcquired.connection,
        headed: Boolean(nextAcquired.headed),
        cdpSessionId: page.controller.cdpSessionId,
      });
      if (prevUrl && prevUrl !== "about:blank") {
        await this.navigateManagedTab(tab, prevUrl, {
          allowLoadError: tab.controlState === "manual",
        });
      }
      this.frameHub.nudgeTabFrame(tabId);
      await prevAcquired.release().catch(() => {});
      this.publishTabsUpdated();
    } catch {
      if (nextAcquired) {
        await nextAcquired.release().catch(() => {});
      }
      tab.moving = false;
      await this.closeTab(tabId);
    }
  }

  async openProfileForHumanLogin(input: {
    readonly profileName: string;
    readonly url?: string;
    readonly projectCwd?: string;
  }): Promise<{ readonly tab: BrowserTabView }> {
    const profileView = this.profiles
      .listProfiles({ projectCwd: input.projectCwd })
      .find((p) => p.name.toLowerCase() === input.profileName.trim().toLowerCase());

    if (profileView?.declaredOnly) {
      await this.profiles.createProfile({
        name: profileView.name,
        scope: "project",
        projectCwd: input.projectCwd,
        description: profileView.description,
        startUrl: profileView.startUrl,
      });
    }

    const requestedUrl = input.url?.trim();
    // The user's own tab holds the profile lease, so opening a second one would be refused.
    const held = [...this.tabs.values()]
      .filter(
        (t) =>
          t.controlState === "manual" &&
          t.acquired.contextKind === "named" &&
          t.acquired.profileId !== undefined &&
          t.acquired.profileId === profileView?.id,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const tabId =
      held?.id ??
      (
        await this.openTab({
          url: "about:blank",
          profileSpec: input.profileName,
          controlState: "manual",
          projectCwd: input.projectCwd,
        })
      ).tab.id;
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Browser tab "${tabId}" was closed.`);

    const url = requestedUrl || (held ? undefined : profileView?.startUrl);
    if (url) {
      if (!/^https?:\/\//i.test(url)) {
        throw new Error("Browser open requires an http:// or https:// URL.");
      }
      // An unreachable page still leaves a usable tab: the user can retry or go elsewhere.
      this.syncLease(tab);
      await this.navigateManagedTab(tab, url, { allowLoadError: true }).catch((err: unknown) => {
        console.warn("[browser] sign-in page failed to load:", err);
      });
      tab.activeStep = undefined;
      tab.updatedAt = Date.now();
      this.publishTabsUpdated();
      this.frameHub.nudgeTabFrame(tab.id);
    }
    return { tab: this.toTabView(tab) };
  }

  async pauseTabForHuman(
    tab: ManagedTab,
    reason: string,
    untilChallengeCleared = false,
  ): Promise<PageSnapshotOutput> {
    if (tab.controlState === "idle" || !this.tabs.has(tab.id)) {
      throw new Error("The browser task already ended.");
    }
    for (const member of this.popupFamily(tab)) {
      member.controlState = "paused_auth";
      member.pauseReason = reason;
    }
    tab.activeStep = reason;
    tab.updatedAt = Date.now();

    const attentionId = `browser-auth:${tab.id}:${Date.now()}`;
    const inbox = this.inboxForSession(tab.ownerSessionId);
    const waitPromise = new Promise<boolean>((resolve) => {
      tab.pauseWaiter = {
        attentionId,
        resolve,
        untilChallengeCleared,
        notifiesSession: inbox !== undefined,
      };
    });

    this.options.kernel.events.emit(BROWSER_CURSOR_TOPIC, {
      tabId: tab.id,
      kind: "paused",
      label: reason,
      timestamp: Date.now(),
    } satisfies BrowserCursorEvent);
    this.publishTabsUpdated();
    void this.options.attention?.()?.notifyChanged();

    if (inbox && tab.ownerSessionId) {
      const sessionId = tab.ownerSessionId;
      void waitPromise.then((resumed) => {
        // A popup that closed meanwhile leaves its opener to continue in.
        const tabId =
          this.tabs.has(tab.id) || !tab.openerTabId || !this.tabs.has(tab.openerTabId)
            ? tab.id
            : tab.openerTabId;
        const closed = !this.tabs.has(tabId);
        // Released because the run was stopped or the session archived: nothing to continue.
        if (this.disposing || (!resumed && !closed && tab.controlState !== "manual")) return;
        return inbox
          .enqueue({
            sessionId,
            kind: "system.notice",
            sourceId: `browser:${tab.id}`,
            payload: {
              title: resumed
                ? "Browser ready to continue"
                : closed
                  ? "Browser tab closed"
                  : "Browser taken over by the user",
              body: resumed
                ? `The user finished in browser tab "${tabId}". Take a new snapshot and continue the browser task.`
                : closed
                  ? `Browser tab "${tab.id}" was closed while waiting for the user (${reason}). That step was not completed: continue without it, or report it as not done.`
                  : `The user took manual control of browser tab "${tab.id}" while it was waiting for them (${reason}). Do not act on that tab.`,
            },
          })
          .catch((err: unknown) => {
            console.error("[browser] failed to notify session:", err);
          });
      });
      throw new BrowserWaitingForUserError(tab.id, reason);
    }

    const resumed = await waitPromise;
    if (!resumed) {
      throw new Error(
        (tab.controlState as BrowserTabControlState) === "idle"
          ? "The browser task ended while waiting for the user."
          : `User stopped the browser agent and took manual control of the tab. ${HANDBACK_HINT}`,
      );
    }
    return tab.controller.snapshotAfterLoad();
  }

  /** Inbox that can wake the session later; without one the tool call itself has to wait. */
  private inboxForSession(sessionId: string | undefined): BrowserInboxSink | undefined {
    if (!sessionId || !this.options.sessions?.()?.getSession(sessionId)) return undefined;
    return this.options.kernel.services.tryGet<BrowserInboxSink>("inbox");
  }

  /** After a takeover no tool call is left waiting, so the lead session has to be told. */
  private notifyHandedBack(tab: ManagedTab): void {
    const ownerId = tab.ownerSessionId;
    if (!ownerId) return;
    const owner = this.options.sessions?.()?.getSession(ownerId);
    // An idle subagent never ends another run, which is what would release the tab.
    if (owner?.parentSessionId && owner.status !== "running") tab.controlState = "idle";
    const leadId = this.resolveRootSessionId(ownerId) ?? ownerId;
    const lead = this.options.sessions?.()?.getSession(leadId);
    if (!lead || lead.archived) return;
    void this.inboxForSession(leadId)
      ?.enqueue({
        sessionId: leadId,
        kind: "system.notice",
        sourceId: `browser:${tab.id}`,
        payload: {
          title: "Browser handed back by the user",
          body:
            leadId === ownerId
              ? `The user handed browser tab "${tab.id}" back to you. The page may have changed: take a new snapshot and continue the browser task.`
              : `The user handed browser tab "${tab.id}" back to subagent "${ownerId}". If its browser task is unfinished, message that subagent to take a new snapshot and continue.`,
        },
      })
      .catch((err: unknown) => {
        console.error("[browser] failed to notify session:", err);
      });
  }

  private assertNotWaitingForUser(tab: ManagedTab): void {
    const waiting = this.popupFamily(tab).find((t) => t.pauseWaiter?.notifiesSession);
    if (waiting) {
      throw new BrowserWaitingForUserError(waiting.id, waiting.pauseReason ?? "");
    }
  }

  takeoverTab(tabId: string, caller?: CallerContext): BrowserTabView {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Browser tab "${tabId}" not found.`);

    for (const member of this.popupFamily(tab)) {
      member.controlState = "manual";
      member.activeStep = undefined;
      member.pauseReason = undefined;
      const w = member.pauseWaiter;
      member.pauseWaiter = undefined;
      w?.resolve(false);
      this.syncLease(member);
    }
    tab.updatedAt = Date.now();

    this.syncLease(tab);
    this.publishTabsUpdated();
    this.publishWatchEvent({
      kind: "takeover",
      tabId,
      by: caller?.kind === "remote" ? `remote:${caller.deviceId ?? "device"}` : "local",
    });
    void this.options.attention?.()?.notifyChanged();
    return this.toTabView(tab);
  }

  resumeTab(tabId: string): BrowserTabView {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Browser tab "${tabId}" not found.`);

    const handedBack = tab.controlState === "manual";
    const family = this.popupFamily(tab);
    for (const member of family) {
      member.controlState = "agent";
      member.pauseReason = undefined;
      member.activeStep = undefined;
    }
    tab.updatedAt = Date.now();
    if (handedBack) this.notifyHandedBack(tab);
    for (const member of family) {
      const w = member.pauseWaiter;
      member.pauseWaiter = undefined;
      w?.resolve(true);
    }

    this.parkWindow(tab);
    this.syncLease(tab);
    void this.maybeClearSignInRequired(tab);
    this.publishTabsUpdated();
    this.publishWatchEvent({ kind: "resume", tabId });
    void this.options.attention?.()?.notifyChanged();
    return this.toTabView(tab);
  }

  async performAction(input: BrowserActionInput): Promise<BrowserActionResult> {
    const isAgentAction = input.requireAgentOwnership ?? Boolean(input.sessionId);
    const tab = this.resolveTargetTabForSession(
      input.tabId,
      input.sessionId,
      isAgentAction,
    );
    if (!isAgentAction) return this.runAction(tab, input, false);
    // Models may issue several actions at once; on one page they must run in order.
    const run = tab.agentActions
      ? tab.agentActions.then(() => this.runAction(tab, input, true))
      : this.runAction(tab, input, true);
    const settled = run
      .catch(() => {})
      .then(() => {
        if (tab.agentActions === settled) tab.agentActions = undefined;
      });
    tab.agentActions = settled;
    return run;
  }

  private async runAction(
    tab: ManagedTab,
    input: BrowserActionInput,
    isAgentAction: boolean,
  ): Promise<BrowserActionResult> {
    if (isAgentAction) this.assertNotWaitingForUser(tab);
    const act = input.action.trim().toLowerCase();

    if (MUTATING_ACTIONS[act]) {
      if (isAgentAction) {
        await this.waitForHumanYield(tab);
      } else if (tab.controlState === "agent") {
        tab.humanActiveUntil = Math.max(
          tab.humanActiveUntil ?? 0,
          Date.now() + (this.options.humanYieldMs ?? HUMAN_ACTIVITY_YIELD_MS),
        );
      }
    }

    const openBefore = new Set(this.tabs.keys());
    try {
      let snapshot: PageSnapshotOutput | undefined;
      if (act !== "snapshot" && act !== "diagnostics") {
        const revoked = this.egressProxy.enforceRules(tab.acquired.contextKey);
        if (revoked > 0) {
          this.markContextCacheDirty(tab.acquired.contextKey);
        }
      }

      if (act === "snapshot") {
        snapshot = await tab.controller.snapshot();
      } else if (act === "back") {
        await this.ensureTabCacheFresh(tab);
        snapshot = await tab.controller.goBack();
      } else if (act === "forward") {
        await this.ensureTabCacheFresh(tab);
        snapshot = await tab.controller.goForward();
      } else if (act === "reload") {
        await this.ensureTabCacheFresh(tab);
        snapshot = await tab.controller.reload({
          ignoreCache: this.isUrlDeniedByRule(tab.controller.url, tab.projectCwd),
        });
      } else if (act === "click") {
        if (!input.target) throw new Error('Action "click" requires `target` (e.g. `@e2`).');
        snapshot = await tab.controller.click(input.target);
      } else if (act === "dblclick") {
        if (!input.target) throw new Error('Action "dblclick" requires `target` (e.g. `@e2`).');
        snapshot = await tab.controller.click(input.target, { clickCount: 2 });
      } else if (act === "right_click") {
        if (!input.target) throw new Error('Action "right_click" requires `target` (e.g. `@e2`).');
        snapshot = await tab.controller.click(input.target, { button: "right" });
      } else if (act === "hover") {
        if (!input.target) throw new Error('Action "hover" requires `target` (e.g. `@e2`).');
        snapshot = await tab.controller.hover(input.target);
      } else if (act === "fill") {
        if (!input.target) throw new Error('Action "fill" requires `target` and `value`.');
        snapshot = await tab.controller.fill(input.target, input.value ?? "", "fill");
      } else if (act === "type") {
        if (!input.target) throw new Error('Action "type" requires `target` and `value`.');
        snapshot = await tab.controller.fill(input.target, input.value ?? "", "type");
      } else if (act === "press") {
        if (!input.key) throw new Error('Action "press" requires `key` (e.g. "Enter").');
        snapshot = await tab.controller.press(input.key);
      } else if (act === "select") {
        if (!input.target || input.value === undefined) {
          throw new Error('Action "select" requires `target` and `value`.');
        }
        snapshot = await tab.controller.selectOption(input.target, input.value);
      } else if (act === "scroll") {
        snapshot = await tab.controller.scroll({
          deltaX: input.deltaX,
          deltaY: input.deltaY,
        });
      } else if (act === "scroll_until") {
        if (!input.text && !input.role) {
          throw new Error('Action "scroll_until" requires `text` or `role`.');
        }
        snapshot = await tab.controller.scrollUntil({
          text: input.text,
          role: input.role,
          selector: input.selector,
          maxSteps: input.maxSteps,
          deltaY: input.deltaY,
        });
      } else if (act === "wait") {
        snapshot = await tab.controller.waitFor({
          ms: input.ms,
          text: input.text,
          selector: input.selector,
        });
      } else if (act === "resize") {
        await tab.controller.applyViewport({
          width: input.width,
          height: input.height,
          deviceScaleFactor: input.deviceScaleFactor,
          mobile: input.mobile,
        });
        tab.viewportMode = "preset";
        await this.frameHub.reconcileTabScreencast(tab.id);
        snapshot = await tab.controller.snapshot();
      } else if (act === "upload") {
        if (!input.target || !input.files || input.files.length === 0) {
          throw new Error('Action "upload" requires `target` and staged `files`.');
        }
        const stagingRoot = path.resolve(
          this.miraHome,
          "browser",
          "uploads",
          input.sessionId ?? "manual",
        );
        const verifiedPaths: string[] = [];
        for (const f of input.files) {
          const resolved = path.resolve(stagingRoot, path.basename(f));
          if (!resolved.startsWith(stagingRoot) || !fs.existsSync(resolved)) {
            throw new Error(
              `Upload file "${f}" is not in the session upload staging directory (${stagingRoot}).`,
            );
          }
          verifiedPaths.push(resolved);
        }
        snapshot = await tab.controller.uploadFiles(input.target, verifiedPaths);
      } else if (act === "dialog") {
        tab.controller.setNextDialogPolicy(input.accept !== false, input.promptText);
        snapshot = await tab.controller.snapshot();
      } else if (act === "pause_for_human") {
        snapshot = await this.pauseTabForHuman(
          tab,
          input.reason?.trim() || "Waiting for human sign-in or verification",
        );
        return { tab: this.toTabView(tab), snapshot, resumedFromHuman: true };
      } else if (act === "screenshot") {
        const shot = await tab.controller.captureScreenshot();
        if (input.sessionId) {
          this.ensureHostFacts(input.sessionId).screenshots.push(shot);
        }
        tab.updatedAt = Date.now();
        this.publishWatchEvent({ kind: "screenshot", tabId: tab.id, path: shot.path });
        return { tab: this.toTabView(tab), screenshot: shot };
      } else if (act === "diagnostics") {
        const diag = this.getDiagnostics(tab.id);
        return { tab: this.toTabView(tab), diagnostics: diag };
      } else if (act === "evaluate") {
        const projCwd = this.resolveProjectCwd(input.sessionId, input.projectCwd ?? tab.projectCwd);
        const projCfg = readProjectBrowserYaml(projCwd);
        if (projCfg.evaluate !== true) {
          throw new Error(
            'Arbitrary JavaScript `evaluate` is disabled by default. Set `evaluate: true` in `.mira/browser.yml` if required.',
          );
        }
        if (!input.expression) {
          throw new Error('Action "evaluate" requires `expression`.');
        }
        const evalResult = await tab.controller.evaluate(input.expression);
        return { tab: this.toTabView(tab), evalResult };
      } else {
        throw new Error(`Unknown browser action "${input.action}".`);
      }

      let resumedFromHuman = false;
      if (isAgentAction && tab.controller.challengeActive) {
        const passed = await this.passChallenge(tab);
        snapshot = passed.snapshot;
        resumedFromHuman = passed.byHuman;
      }

      tab.activeStep = undefined;
      tab.updatedAt = Date.now();
      this.publishTabsUpdated();
      this.publishWatchEvent({ kind: "act", tabId: tab.id, action: act });
      this.frameHub.nudgeTabFrame(tab.id);
      const openedTabIds = [...this.tabs.values()]
        .filter((t) => t.openerTabId === tab.id && !openBefore.has(t.id))
        .map((t) => {
          // The new page is where an action without `tabId` continues.
          t.updatedAt = tab.updatedAt + 1;
          return t.id;
        });
      return {
        tab: this.toTabView(tab),
        snapshot,
        ...(resumedFromHuman ? { resumedFromHuman } : {}),
        ...(openedTabIds.length ? { openedTabIds } : {}),
      };
    } catch (err) {
      if (err instanceof HumanHandoffRequiredError) {
        if (isAgentAction && tab.controlState === "manual") await this.waitForHumanYield(tab);
        const snapshot = await this.pauseTabForHuman(tab, err.reason);
        return { tab: this.toTabView(tab), snapshot, resumedFromHuman: true };
      }
      throw err;
    }
  }

  getDiagnostics(tabId?: string, sessionId?: string): BrowserDiagnosticsView {
    const tab = this.resolveTargetTabForSession(tabId, sessionId, false);
    const raw = tab.controller.getDiagnostics();
    return {
      tabId: tab.id,
      url: scrubSensitiveUrl(tab.controller.url),
      console: raw.console,
      failedRequests: raw.failedRequests,
      dialogs: raw.dialogs,
      screencastActive: this.frameHub.isScreencastActive(tab.id),
      viewerCount: this.frameHub.getViewerCount(tab.id),
    };
  }

  /**
   * Viewer input (co-browsing): accepted in every control state. While the
   * agent drives the tab, active input (click / key / text) makes agent mutations
   * yield for {@link HUMAN_ACTIVITY_YIELD_MS}; passive input (move / wheel) never does.
   */
  async dispatchInput(
    tabId: string,
    event: BrowserInputEvent,
    _caller?: CallerContext,
  ): Promise<{ readonly ok: true; readonly copiedText?: string; readonly cursor?: string }> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Browser tab "${tabId}" not found.`);
    const active =
      (event.kind === "mouse" && event.type !== "mouseMoved") ||
      event.kind === "key" ||
      event.kind === "insertText" ||
      event.kind === "imeComposition";
    if (active) {
      this.noteHumanActivity(tabId);
      const revoked = this.egressProxy.enforceRules(tab.acquired.contextKey);
      if (revoked > 0) {
        this.markContextCacheDirty(tab.acquired.contextKey);
      }
    }
    const res = await tab.controller.dispatchTakeoverInput(event);
    if (!(event.kind === "mouse" && event.type === "mouseMoved")) {
      this.frameHub.nudgeTabFrame(tabId, 45);
    }
    return res;
  }

  private noteHumanActivity(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (tab?.controlState !== "agent") return;
    tab.humanActiveUntil = Math.max(
      tab.humanActiveUntil ?? 0,
      Date.now() + (this.options.humanYieldMs ?? HUMAN_ACTIVITY_YIELD_MS),
    );
  }

  private async waitForHumanYield(tab: ManagedTab): Promise<void> {
    for (;;) {
      if (tab.controlState === "manual") {
        throw new Error(
          `User stopped the browser agent and took manual control of the tab. ${HANDBACK_HINT}`,
        );
      }
      if (tab.controlState === "idle") {
        throw new Error("The browser task already ended.");
      }
      const remaining = (tab.humanActiveUntil ?? 0) - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(100, remaining));
    }
  }

  /**
   * Viewer-driven viewport sync. `source: "stage"` is the automatic
   * panel-size follow: in `preset` mode only the DPR is updated, so a chosen preset
   * keeps its CSS size. An explicit `mode` switches the tab between `auto` and `preset`.
   */
  async setTabViewport(input: {
    readonly tabId: string;
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor: number;
    readonly mobile?: boolean;
    readonly mode?: BrowserViewportMode;
    readonly source?: "stage" | "user";
  }): Promise<{
    readonly applied: boolean;
    readonly viewport: BrowserViewportSize;
    readonly viewportMode: BrowserViewportMode;
  }> {
    const tab = this.tabs.get(input.tabId);
    if (!tab) throw new Error(`Browser tab "${input.tabId}" not found.`);
    if (input.mode) tab.viewportMode = input.mode;
    const mode = tab.viewportMode ?? "auto";
    const cur = tab.controller.currentViewport;
    // The shown window uses its own size; the panel size applies again once parked.
    if (tab.revealed) return { applied: false, viewport: cur, viewportMode: mode };
    const L = STAGE_VIEWPORT_LIMITS;
    const dpr = Math.max(L.minDpr, Math.min(L.maxDpr, input.deviceScaleFactor || 1));
    const next: BrowserViewportSize =
      input.source === "stage" && mode === "preset"
        ? { ...cur, deviceScaleFactor: dpr }
        : input.source === "stage"
          ? {
              width: Math.max(L.minWidth, Math.min(L.maxWidth, Math.round(input.width))),
              height: Math.max(L.minHeight, Math.min(L.maxHeight, Math.round(input.height))),
              deviceScaleFactor: dpr,
              mobile: false,
            }
          : {
              width: Math.round(input.width),
              height: Math.round(input.height),
              deviceScaleFactor: input.deviceScaleFactor || 1,
              mobile: input.mobile ?? false,
            };
    const unchanged =
      Math.abs(next.width - cur.width) <= 1 &&
      Math.abs(next.height - cur.height) <= 1 &&
      Math.abs(next.deviceScaleFactor - cur.deviceScaleFactor) < 0.05 &&
      next.mobile === cur.mobile;
    if (unchanged) {
      if (input.mode) this.publishTabsUpdated();
      return { applied: false, viewport: cur, viewportMode: mode };
    }
    const viewport = await tab.controller.applyViewport(next);
    tab.updatedAt = Date.now();
    await this.frameHub.reconcileTabScreencast(tab.id);
    this.publishTabsUpdated();
    this.frameHub.nudgeTabFrame(tab.id);
    return { applied: true, viewport, viewportMode: mode };
  }

  async getSelection(tabId: string): Promise<{
    readonly text: string;
    readonly url: string;
    readonly title: string;
  }> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Browser tab "${tabId}" not found.`);
    return tab.controller.getSelection();
  }

  async closeTab(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.tabs.delete(tabId);
    this.tabCloseUnsubs.get(tabId)?.();
    this.tabCloseUnsubs.delete(tabId);

    if (tab.pauseWaiter) {
      const w = tab.pauseWaiter;
      tab.pauseWaiter = undefined;
      const opener = tab.openerTabId ? this.tabs.get(tab.openerTabId) : undefined;
      if (opener?.controlState === "paused_auth" && !opener.pauseWaiter) {
        // A sign-in popup closing itself does not end the wait for the user.
        opener.pauseWaiter = w;
      } else {
        w.resolve(false);
      }
    }

    if (tab.acquired.profileId && tab.acquired.connection.isConnected()) {
      const originStorage = await tab.controller.captureOriginStorage();
      if (originStorage) {
        this.profiles.recordOriginStorageCache(tab.acquired.profileId, originStorage);
      }
      await this.maybeClearSignInRequired(tab);
    }

    await this.frameHub.unregisterTab(tabId);
    tab.controller.dispose();

    if (tab.acquired.connection.isConnected()) {
      await tab.acquired.connection
        .send("Target.closeTarget", { targetId: tab.targetId }, { timeoutMs: 2_000 })
        .catch(() => {});
    }

    // Cancel any pending reconnect grace period if this was the last tab of the profile.
    const profileId = tab.acquired.profileId;
    if (profileId && this.pendingReconnects.has(profileId)) {
      const stillOpen = [...this.tabs.values()].some((t) => t.acquired.profileId === profileId);
      if (!stillOpen) {
        const timer = this.hostReconnectTimers.get(profileId);
        if (timer) {
          clearTimeout(timer);
          this.hostReconnectTimers.delete(profileId);
        }
        this.pendingReconnects.delete(profileId);
        this.contextToSession.delete(tab.acquired.contextKey);
        this.lastHolderByContext.delete(tab.acquired.contextKey);
        await this.profiles.releaseDisconnectedProfile(profileId);
        this.publishTabsUpdated();
        void this.options.attention?.()?.notifyChanged();
        return;
      }
    }

    // Release context/profile lease when no remaining tabs share this contextKey
    const stillUsingContext = [...this.tabs.values()].some(
      (t) => t.acquired.contextKey === tab.acquired.contextKey,
    );
    if (!stillUsingContext) {
      this.contextToSession.delete(tab.acquired.contextKey);
      this.lastHolderByContext.delete(tab.acquired.contextKey);
      await tab.acquired.release();
    } else {
      this.syncLease(tab);
    }

    this.publishTabsUpdated();
    void this.options.attention?.()?.notifyChanged();
  }

  async closeTabsForSession(sessionId: string): Promise<void> {
    const matching = [...this.tabs.values()].filter(
      (t) => t.ownerSessionId === sessionId,
    );
    for (const t of matching) {
      await this.closeTab(t.id);
    }
  }

  async closeAllTabs(): Promise<void> {
    for (const tabId of [...this.tabs.keys()]) {
      await this.closeTab(tabId);
    }
  }

  listProfiles(options?: {
    readonly projectCwd?: string;
    readonly projectOnly?: boolean;
  }): readonly BrowserProfileView[] {
    return this.profiles.listProfiles(options);
  }

  createProfile(input: {
    readonly name: string;
    readonly scope?: BrowserProfileScope;
    readonly projectCwd?: string;
    readonly description?: string;
    readonly startUrl?: string;
    readonly fromProfile?: string;
  }): Promise<BrowserProfileView> {
    return this.profiles.createProfile(input);
  }

  renameProfile(
    currentName: string,
    newName: string,
    projectCwd?: string,
  ): BrowserProfileView {
    return this.profiles.renameProfile(currentName, newName, projectCwd);
  }

  clearProfile(nameOrId: string, projectCwd?: string): Promise<ProfileClearResult> {
    return this.profiles.clearProfile(nameOrId, projectCwd);
  }

  deleteProfile(nameOrId: string, projectCwd?: string): Promise<ProfileClearResult> {
    return this.profiles.deleteProfile(nameOrId, projectCwd);
  }

  listSnapshots(
    profileName: string,
    projectCwd?: string,
  ): readonly BrowserProfileSnapshotView[] {
    return this.profiles.listSnapshots(profileName, projectCwd);
  }

  createSnapshot(
    profileName: string,
    options?: { readonly projectCwd?: string; readonly snapshotName?: string },
  ): Promise<BrowserProfileSnapshotView> {
    return this.profiles.createSnapshot(profileName, options);
  }

  restoreSnapshot(
    profileName: string,
    snapshotIdOrName?: string,
    options?: { readonly projectCwd?: string },
  ): Promise<BrowserProfileSnapshotView> {
    return this.profiles.restoreSnapshot(profileName, snapshotIdOrName, options);
  }

  setProfileHostPreference(
    nameOrId: string,
    hostPreference: BrowserProfileHostPreference,
    projectCwd?: string,
  ): Promise<BrowserProfileView> {
    return this.profiles.setProfileHostPreference(nameOrId, hostPreference, projectCwd);
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    for (const timer of this.hostReconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.hostReconnectTimers.clear();
    this.pendingReconnects.clear();
    for (const unsub of this.tabCloseUnsubs.values()) {
      unsub();
    }
    this.tabCloseUnsubs.clear();
    this.unregisterAttention?.();
    this.unsubscribeActivity();
    this.unsubscribeSessions();
    this.unsubscribeUserApprovals();
    this.unsubscribeHostStatus();
    this.siteApprovals.dispose();
    this.unsubscribeConfig();
    await this.closeAllTabs();
    await this.frameHub.disposeAll();
    await this.profiles.disposeAll();
    await this.browserHost.dispose();
    await this.egressProxy.disposeAll();
    if (this.externalCdpConn) {
      await this.externalCdpConn.close().catch(() => {});
      this.externalCdpConn = null;
    }
  }
}
