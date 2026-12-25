export {
  BrowserPageController,
  HumanHandoffRequiredError,
  type PageSnapshotOutput,
  type SnapshotElementRef,
   sanitizeCssCursor,
  scrubDiagnosticText,
  scrubSensitiveUrl,
} from "./action-engine.ts";
export {
  BROWSER_SERVICE_NAME,
  BrowserService,
  type BrowserServiceOptions,
  BrowserWaitingForUserError,
  formatPageSnapshotForAgent,
  HUMAN_ACTIVITY_YIELD_MS,
} from "./browser-service.ts";
export {
  PINNED_CFT_VERSION,
  cleanupStaleSingletonLocks,
  ensureWebRtcPreferencesLocked,
  findSystemChromiumBinary,
  getBrowserEngineStatus,
  installManagedChromeForTesting,
  resolveManagedCftBinaryPath,
  resolvePreferredBrowserBinary,
} from "./cdp-pipe.ts";
export {
  EgressProxy,
  type DnsResolverFn,
  type EgressBlockedEvent,
  evaluateBrowserRules,
  isLinkLocalOrUnspecifiedIp,
  isLoopbackIp,
  isPortOwnedByPidSet,
  isPrivateNetworkIp,
  matchBrowserRulePattern,
} from "./egress-proxy.ts";
export {
  computeScreencastParams,
  FrameHub,
  type RemoteTakeoverAuditEntry,
  type StreamSocketLike,
  decodeBrowserFramePacket,
  encodeBrowserFramePacket,
} from "./frame-hub.ts";
export {
  ProfileManager,
  type ProjectBrowserYamlConfig,
  readProjectBrowserYaml,
} from "./profile-manager.ts";
