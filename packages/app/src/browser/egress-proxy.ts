import { execFileSync } from "node:child_process";
import * as dns from "node:dns/promises";
import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import type { BrowserActuationRule, BrowserRulePolicy } from "@mira/ui-api";

export type DnsResolverFn = (hostname: string) => Promise<readonly string[]>;

export interface EgressBlockedEvent {
  readonly contextId: string;
  readonly category:
    | "hard_deny_port"
    | "hard_deny_ip"
    | "public_to_private"
    | "rule_deny"
    | "user_declined"
    | "dns_error";
  readonly method: string;
  readonly url: string;
  readonly resolvedIps: readonly string[];
  readonly reason: string;
}

export interface EgressContextState {
  readonly contextId: string;
  readonly holderKind?: "agent" | "human";
  readonly ownerSessionId?: string;
  readonly projectCwd?: string;
  navigationActive: boolean;
  taintedByPublicOrigin: boolean;
  readonly visitedOrigins: Set<string>;
}

export interface EgressProxyOptions {
  readonly dnsResolver?: DnsResolverFn;
  readonly getForbiddenLocalPorts?: () => ReadonlySet<number>;
  readonly getRules?: (projectCwd?: string) => readonly BrowserActuationRule[];
  readonly isSessionOwnedListeningPort?: (
    sessionId: string | undefined,
    port: number,
  ) => boolean;
  readonly onApprovalRequired?: (req: {
    readonly contextId: string;
    readonly sessionId?: string;
    readonly origin: string;
    readonly url: string;
  }) => Promise<boolean>;
  readonly onBlocked?: (ev: EgressBlockedEvent) => void;
  readonly onOriginVisited?: (contextId: string, origin: string) => void;
}

export function isLoopbackIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, "").toLowerCase();
  if (clean === "::1") return true;
  const parts = clean.split(".").map(Number);
  return (
    parts.length === 4 &&
    parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    parts[0] === 127
  );
}

export function isLinkLocalOrUnspecifiedIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, "").toLowerCase();
  if (clean === "0.0.0.0" || clean === "::" || clean.startsWith("fe80:")) {
    return true;
  }
  const parts = clean.split(".").map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts as [number, number, number, number];
    if (a === 0) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata 169.254.169.254 & link-local
  }
  return false;
}

export function isPrivateNetworkIp(ip: string): boolean {
  if (isLoopbackIp(ip) || isLinkLocalOrUnspecifiedIp(ip)) return true;
  const clean = ip.replace(/^::ffff:/i, "").toLowerCase();
  if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // IPv6 ULA
  const parts = clean.split(".").map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts as [number, number, number, number];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT
  }
  return false;
}

/**
 * Matches an origin or host:port against a `BrowserActuationRule.pattern`.
 * Important: `localhost:3000` does NOT match `localhost:8080`,
 * whereas bare `localhost` matches any port on `localhost`.
 */
export function matchBrowserRulePattern(
  pattern: string,
  targetHost: string,
  targetPort: number,
  scheme: string,
): boolean {
  const raw = pattern.trim().toLowerCase();
  if (!raw) return false;
  if (raw === "*") return true;

  let patScheme: string | undefined;
  let rest = raw;
  const schemeMatch = /^([a-z]+):\/\/(.*)$/.exec(rest);
  if (schemeMatch) {
    patScheme = schemeMatch[1]!;
    rest = schemeMatch[2]!;
  }
  const slashIdx = rest.indexOf("/");
  if (slashIdx !== -1) {
    rest = rest.slice(0, slashIdx);
  }
  if (patScheme && patScheme !== scheme.toLowerCase()) {
    return false;
  }

  let patHost = rest;
  let patPort: number | "*" | undefined;
  if (rest.startsWith("[")) {
    const closeIdx = rest.indexOf("]");
    if (closeIdx !== -1) {
      patHost = rest.slice(1, closeIdx);
      const after = rest.slice(closeIdx + 1);
      if (after.startsWith(":")) {
        const p = after.slice(1);
        patPort = p === "*" ? "*" : Number(p);
      }
    }
  } else {
    const colonIdx = rest.lastIndexOf(":");
    if (colonIdx > 0) {
      const p = rest.slice(colonIdx + 1);
      patHost = rest.slice(0, colonIdx);
      patPort = p === "*" ? "*" : Number(p);
    }
  }

  const host = targetHost.replace(/^\[|\]$/g, "").toLowerCase();
  const hostMatches =
    patHost === "*"
      ? true
      : patHost.startsWith("*.")
        ? host === patHost.slice(2) || host.endsWith(`.${patHost.slice(2)}`)
        : host === patHost;
  if (!hostMatches) return false;

  if (patPort === undefined || patPort === "*") {
    return true;
  }
  return patPort === targetPort;
}

export function evaluateBrowserRules(
  rules: readonly BrowserActuationRule[],
  host: string,
  port: number,
  scheme: string,
): BrowserRulePolicy | undefined {
  // Deny rules always win first; otherwise first matching rule applies.
  for (const r of rules) {
    if (r.policy === "deny" && matchBrowserRulePattern(r.pattern, host, port, scheme)) {
      return "deny";
    }
  }
  for (const r of rules) {
    if (matchBrowserRulePattern(r.pattern, host, port, scheme)) {
      return r.policy;
    }
  }
  return undefined;
}

/**
 * Checks via `lsof` whether a loopback TCP port is currently listened on by any
 * descendant process of `rootPids`.
 */
export function isPortOwnedByPidSet(
  port: number,
  rootPids: ReadonlySet<number>,
): boolean {
  if (rootPids.size === 0 || process.platform === "win32") return false;
  try {
    const out = execFileSync(
      "lsof",
      ["-Pan", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"],
      { encoding: "utf8", timeout: 1_500, stdio: ["ignore", "pipe", "ignore"] },
    );
    const listenPids: number[] = [];
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith("p")) {
        const pid = Number(line.slice(1));
        if (Number.isInteger(pid) && pid > 0) listenPids.push(pid);
      }
    }
    if (listenPids.length === 0) return false;

    const psOut = execFileSync("ps", ["-axo", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parentOf = new Map<number, number>();
    for (const line of psOut.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)/.exec(line);
      if (m) parentOf.set(Number(m[1]), Number(m[2]));
    }

    for (const lpid of listenPids) {
      let cur: number | undefined = lpid;
      let hops = 0;
      while (cur !== undefined && cur > 1 && hops < 32) {
        if (rootPids.has(cur)) return true;
        cur = parentOf.get(cur);
        hops++;
      }
    }
  } catch {
    return false;
  }
  return false;
}

const DEFAULT_CORE_RESERVED_PORTS = new Set<number>([43190, 43191, 43192]);

const CHROMIUM_BACKGROUND_NOISE_HOSTS = new Set<string>([
  "optimizationguide-pa.googleapis.com",
  "content-autofill.googleapis.com",
  "clientservices.googleapis.com",
  "safebrowsing.googleapis.com",
  "update.googleapis.com",
  "clients2.google.com",
  "clients4.google.com",
  "accounts.google.com",
]);

function isChromiumBackgroundTelemetryHost(lowerHost: string, navigationActive: boolean): boolean {
  if (!navigationActive) return true;
  if (lowerHost === "accounts.google.com") return false;
  if (CHROMIUM_BACKGROUND_NOISE_HOSTS.has(lowerHost)) return true;
  if (lowerHost.endsWith(".gvt1.com") || lowerHost.endsWith(".gvt2.com")) return true;
  return false;
}

export async function defaultDnsResolver(hostname: string): Promise<readonly string[]> {
  const clean = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(clean)) return [clean];
  if (clean.toLowerCase() === "localhost" || clean.toLowerCase().endsWith(".localhost")) {
    return ["127.0.0.1", "::1"];
  }
  const records = await dns.lookup(clean, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

interface ActiveConnection {
  readonly host: string;
  readonly port: number;
  readonly scheme: string;
  readonly origin: string;
  readonly resolvedIps: readonly string[];
  readonly destroy: () => void;
}

function formatOrigin(scheme: string, cleanHost: string, port: number): string {
  return `${scheme}://${cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost}:${port}`;
}

function isExplicitLocalOrLiteralHostName(cleanHost: string): boolean {
  const lowerHost = cleanHost.toLowerCase();
  return (
    net.isIP(cleanHost) !== 0 ||
    lowerHost === "localhost" ||
    lowerHost.endsWith(".localhost") ||
    lowerHost.endsWith(".local") ||
    lowerHost.endsWith(".internal")
  );
}

interface ContextProxyBinding {
  readonly state: EgressContextState;
  readonly server: http.Server;
  readonly port: number;
  readonly approvedOrigins: Set<string>;
  readonly declinedOrigins: Set<string>;
  readonly activeConnections: Set<ActiveConnection>;
  stateVersion: number;
  released: boolean;
}

/**
 * Single outbound adjudication proxy for all managed Chrome processes and
 * ephemeral `BrowserContext`s.
 */
export class EgressProxy {
  private readonly dnsResolver: DnsResolverFn;
  private readonly bindings = new Map<string, ContextProxyBinding>();
  private readonly ownPorts = new Set<number>();

  constructor(private readonly options: EgressProxyOptions = {}) {
    this.dnsResolver = options.dnsResolver ?? defaultDnsResolver;
  }

  async ensureContextProxy(input: {
    readonly contextId: string;
    readonly holderKind?: "agent" | "human";
    readonly ownerSessionId?: string;
    readonly projectCwd?: string;
  }): Promise<{ readonly proxyUrl: string; readonly port: number }> {
    const existing = this.bindings.get(input.contextId);
    if (existing) {
      return { proxyUrl: `http://127.0.0.1:${existing.port}`, port: existing.port };
    }

    const state: EgressContextState = {
      contextId: input.contextId,
      ...(input.holderKind ? { holderKind: input.holderKind } : {}),
      ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
      ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
      navigationActive: false,
      taintedByPublicOrigin: false,
      visitedOrigins: new Set<string>(),
    };
    const approvedOrigins = new Set<string>();
    const declinedOrigins = new Set<string>();

    const server = http.createServer((req, res) => {
      void this.handleHttp(binding, req, res);
    });
    server.on("connect", (req, clientSocket, head) => {
      void this.handleConnect(binding, req, clientSocket, head);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const port = (server.address() as net.AddressInfo).port;
    this.ownPorts.add(port);

    const binding: ContextProxyBinding = {
      state,
      server,
      port,
      approvedOrigins,
      declinedOrigins,
      activeConnections: new Set<ActiveConnection>(),
      stateVersion: 0,
      released: false,
    };
    this.bindings.set(input.contextId, binding);
    return { proxyUrl: `http://127.0.0.1:${port}`, port };
  }

  updateContextOwner(
    contextId: string,
    ownerSessionId?: string,
    projectCwd?: string,
    holderKind?: "agent" | "human",
  ): number {
    const b = this.bindings.get(contextId);
    if (!b) return 0;
    const mutable = b.state as {
      ownerSessionId?: string;
      projectCwd?: string;
      holderKind?: "agent" | "human";
    };
    const prevOwner = mutable.ownerSessionId;
    const prevCwd = mutable.projectCwd;
    const prevHolderKind = mutable.holderKind;
    mutable.ownerSessionId = ownerSessionId;
    if (projectCwd !== undefined) {
      mutable.projectCwd = projectCwd;
    }
    if (holderKind !== undefined) {
      mutable.holderKind = holderKind;
    }
    b.stateVersion++;
    if (
      prevHolderKind !== mutable.holderKind ||
      prevOwner !== mutable.ownerSessionId ||
      prevCwd !== mutable.projectCwd
    ) {
      return this.closeRevokedConnections(b, mutable.holderKind !== "human");
    }
    return 0;
  }

  private evaluateStaticDeny(
    binding: ContextProxyBinding,
    scheme: string,
    cleanHost: string,
    port: number,
    ips: readonly string[],
    rules: readonly BrowserActuationRule[],
  ): { readonly category: EgressBlockedEvent["category"]; readonly reason: string } | undefined {
    const origin = formatOrigin(scheme, cleanHost, port);

    // Rule 1a: Hard deny link-local / cloud metadata / unspecified IPs (169.254.0.0/16, 0.0.0.0, ::, fe80::)
    if (ips.some(isLinkLocalOrUnspecifiedIp)) {
      return {
        category: "hard_deny_ip",
        reason: `Hard-denied link-local or metadata address (${ips.join(",")})`,
      };
    }

    const anyLoopback = ips.some(isLoopbackIp);
    const anyPrivate = ips.some(isPrivateNetworkIp);
    const isExplicitLocalOrLiteralHost = isExplicitLocalOrLiteralHostName(cleanHost);

    // Rule 1b: Hard deny Mira Core & EgressProxy own ports on loopback/private IPs
    const forbiddenPorts = this.options.getForbiddenLocalPorts?.() ?? DEFAULT_CORE_RESERVED_PORTS;
    if (
      (anyLoopback || anyPrivate) &&
      (this.ownPorts.has(port) ||
        DEFAULT_CORE_RESERVED_PORTS.has(port) ||
        forbiddenPorts.has(port))
    ) {
      return {
        category: "hard_deny_port",
        reason: `Hard-denied protected Mira Core / EgressProxy port ${port}`,
      };
    }

    // Rule 2a: Direct DNS Rebinding protection — an external DNS hostname resolving to a
    // loopback or private IP is always blocked unless explicitly literal/localhost/mDNS.
    if ((anyLoopback || anyPrivate) && !isExplicitLocalOrLiteralHost) {
      return {
        category: "public_to_private",
        reason: `Blocked external hostname "${cleanHost}" resolving to private/loopback IP (${ips.join(",")}) — DNS rebinding protection`,
      };
    }

    // Rule 2b: Public-origin taint rule — once a context loads any public origin,
    // it can NEVER reach loopback or private LAN addresses (blocks SSRF + cross-origin fetch/WS/img to 127.0.0.1!).
    if ((anyLoopback || anyPrivate) && binding.state.taintedByPublicOrigin) {
      return {
        category: "public_to_private",
        reason: `Blocked request from public-tainted context to private/loopback IP (${ips.join(",")})`,
      };
    }

    // Rule 3: Explicit `browser.rules` (global + project)
    if (evaluateBrowserRules(rules, cleanHost, port, scheme) === "deny") {
      return {
        category: "rule_deny",
        reason: `Denied by browser actuation rule for ${origin}`,
      };
    }

    return undefined;
  }

  private isConnectionStillAllowed(
    binding: ContextProxyBinding,
    conn: Pick<ActiveConnection, "host" | "port" | "scheme" | "origin" | "resolvedIps">,
    rules: readonly BrowserActuationRule[],
    closeUnapprovedForAgent: boolean,
  ): { readonly allowed: boolean; readonly denial?: { readonly category: EgressBlockedEvent["category"]; readonly reason: string } } {
    const denial = this.evaluateStaticDeny(
      binding,
      conn.scheme,
      conn.host,
      conn.port,
      conn.resolvedIps,
      rules,
    );
    if (denial) {
      return { allowed: false, denial };
    }

    const rulePolicy = evaluateBrowserRules(rules, conn.host, conn.port, conn.scheme);
    if (rulePolicy === "allow" || binding.approvedOrigins.has(conn.origin)) {
      return { allowed: true };
    }

    const anyLoopback = conn.resolvedIps.some(isLoopbackIp);
    const anyPrivate = conn.resolvedIps.some(isPrivateNetworkIp);
    const isExplicitLocalOrLiteralHost = isExplicitLocalOrLiteralHostName(conn.host);

    if (!closeUnapprovedForAgent && binding.state.holderKind === "human") {
      if (!anyPrivate) return { allowed: true };
      if (anyLoopback && isExplicitLocalOrLiteralHost && rulePolicy !== "ask") {
        return { allowed: true };
      }
      return {
        allowed: false,
        denial: { category: "rule_deny", reason: `Unapproved target ${conn.origin}` },
      };
    }

    if (
      anyLoopback &&
      isExplicitLocalOrLiteralHost &&
      rulePolicy !== "ask" &&
      (this.options.isSessionOwnedListeningPort?.(
        binding.state.ownerSessionId,
        conn.port,
      ) ??
        false)
    ) {
      return { allowed: true };
    }

    return {
      allowed: false,
      denial: {
        category: "user_declined",
        reason: `Origin ${conn.origin} is not approved for agent control`,
      },
    };
  }

  private closeRevokedConnections(
    binding: ContextProxyBinding,
    closeUnapprovedForAgent: boolean,
  ): number {
    const rules = this.options.getRules?.(binding.state.projectCwd) ?? [];
    for (const origin of [...binding.approvedOrigins]) {
      try {
        const parsed = new URL(origin);
        const scheme = parsed.protocol.slice(0, -1);
        const host = parsed.hostname.replace(/^\[|\]$/g, "");
        const port = parsed.port
          ? Number(parsed.port)
          : scheme === "https" || scheme === "wss"
            ? 443
            : 80;
        if (evaluateBrowserRules(rules, host, port, scheme) === "deny") {
          binding.approvedOrigins.delete(origin);
        }
      } catch {
        // ignore malformed origin key
      }
    }
    let closed = 0;
    for (const conn of [...binding.activeConnections]) {
      const check = this.isConnectionStillAllowed(binding, conn, rules, closeUnapprovedForAgent);
      if (!check.allowed) {
        binding.activeConnections.delete(conn);
        if (check.denial?.category === "rule_deny") {
          binding.approvedOrigins.delete(conn.origin);
        }
        conn.destroy();
        closed++;
      }
    }
    return closed;
  }

  activateContextNavigation(contextId: string): void {
    const b = this.bindings.get(contextId);
    if (b) {
      b.state.navigationActive = true;
    }
  }

  resetContextTaint(contextId: string): void {
    const b = this.bindings.get(contextId);
    if (b) {
      b.state.taintedByPublicOrigin = false;
    }
  }

  /**
   * Re-evaluates current browser rules against live CONNECT tunnels, active
   * HTTP streams, and cached origin approvals so newly added `deny` rules take
   * effect immediately even on already-visited sites with pooled connections.
   */
  enforceRules(contextId?: string): number {
    const targets = contextId
      ? (() => {
          const b = this.bindings.get(contextId);
          return b ? [b] : [];
        })()
      : [...this.bindings.values()];
    let closed = 0;
    for (const binding of targets) {
      binding.stateVersion++;
      closed += this.closeRevokedConnections(binding, binding.state.holderKind !== "human");
    }
    return closed;
  }

  async releaseContextProxy(contextId: string): Promise<void> {
    const b = this.bindings.get(contextId);
    if (!b) return;
    b.released = true;
    this.bindings.delete(contextId);
    this.ownPorts.delete(b.port);
    for (const conn of [...b.activeConnections]) {
      b.activeConnections.delete(conn);
      conn.destroy();
    }
    await new Promise<void>((resolve) => {
      b.server.close(() => resolve());
    });
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.bindings.keys()];
    await Promise.all(ids.map((id) => this.releaseContextProxy(id)));
  }

  private emitBlocked(ev: EgressBlockedEvent): void {
    this.options.onBlocked?.(ev);
  }

  private async adjudicate(
    binding: ContextProxyBinding,
    method: string,
    scheme: string,
    host: string,
    port: number,
    fullUrl: string,
  ): Promise<{
    readonly allow: boolean;
    readonly connectIp?: string;
    readonly connectPort?: number;
    readonly resolvedIps?: readonly string[];
    readonly reason?: string;
  }> {
    const cleanHost = host.replace(/^\[|\]$/g, "");
    const lowerCleanHost = cleanHost.toLowerCase();
    // Silently drop Chromium browser-internal background telemetry / autofill / updater traffic
    // so it never leaks outbound or taints a local dev testing context.
    if (isChromiumBackgroundTelemetryHost(lowerCleanHost, binding.state.navigationActive)) {
      return { allow: false, reason: "Blocked Chromium background telemetry request" };
    }
    const origin = formatOrigin(scheme, cleanHost, port);

    let ips: readonly string[];
    try {
      ips = await this.dnsResolver(cleanHost);
    } catch (err) {
      const reason = `DNS lookup failed for "${cleanHost}": ${err instanceof Error ? err.message : String(err)}`;
      this.emitBlocked({
        contextId: binding.state.contextId,
        category: "dns_error",
        method,
        url: fullUrl,
        resolvedIps: [],
        reason,
      });
      return { allow: false, reason };
    }

    if (ips.length === 0) {
      const reason = `DNS returned no addresses for "${cleanHost}"`;
      this.emitBlocked({
        contextId: binding.state.contextId,
        category: "dns_error",
        method,
        url: fullUrl,
        resolvedIps: [],
        reason,
      });
      return { allow: false, reason };
    }

    const rules = this.options.getRules?.(binding.state.projectCwd) ?? [];
    const staticDenial = this.evaluateStaticDeny(binding, scheme, cleanHost, port, ips, rules);
    if (staticDenial) {
      this.emitBlocked({
        contextId: binding.state.contextId,
        category: staticDenial.category,
        method,
        url: fullUrl,
        resolvedIps: ips,
        reason: staticDenial.reason,
      });
      return { allow: false, reason: staticDenial.reason };
    }

    const anyLoopback = ips.some(isLoopbackIp);
    const anyPrivate = ips.some(isPrivateNetworkIp);
    const isExplicitLocalOrLiteralHost = isExplicitLocalOrLiteralHostName(cleanHost);
    const rulePolicy = evaluateBrowserRules(rules, cleanHost, port, scheme);

    let allowed = rulePolicy === "allow" || binding.approvedOrigins.has(origin);

    // Rule 4a: Loopback auto-trust for ports owned by the active session's bash child tree,
    // or explicit human manual browsing (e.g. `profile login` / manual address-bar navigation).
    if (!allowed && anyLoopback && isExplicitLocalOrLiteralHost && rulePolicy !== "ask") {
      if (binding.state.holderKind === "human") {
        allowed = true;
      } else {
        const sessionOwned =
          this.options.isSessionOwnedListeningPort?.(
            binding.state.ownerSessionId,
            port,
          ) ?? false;
        if (sessionOwned) {
          allowed = true;
        }
      }
    }

    // Rule 4b: Human-controlled tabs may access public origins without approval.
    // Security denials (deny rules, reserved ports, link-local, DNS rebinding,
    // public-to-private taint) were already returned above. Do not record into
    // `approvedOrigins` so handing the tab back to an agent still requires approval,
    // and evaluate before `declinedOrigins` so a prior no-session refusal does not
    // keep blocking the user after takeover.
    if (!allowed && !anyPrivate && binding.state.holderKind === "human") {
      allowed = true;
    }

    // Ask user approval when required
    if (!allowed) {
      if (binding.declinedOrigins.has(origin)) {
        const reason = `Origin ${origin} was declined by user`;
        this.emitBlocked({
          contextId: binding.state.contextId,
          category: "user_declined",
          method,
          url: fullUrl,
          resolvedIps: ips,
          reason,
        });
        return { allow: false, reason };
      }

      if (this.options.onApprovalRequired) {
        const ok = await this.options.onApprovalRequired({
          contextId: binding.state.contextId,
          sessionId: binding.state.ownerSessionId,
          origin,
          url: fullUrl,
        });
        if (ok) {
          const latestRules = this.options.getRules?.(binding.state.projectCwd) ?? [];
          if (evaluateBrowserRules(latestRules, cleanHost, port, scheme) === "deny") {
            const reason = `Denied by browser actuation rule for ${origin}`;
            this.emitBlocked({
              contextId: binding.state.contextId,
              category: "rule_deny",
              method,
              url: fullUrl,
              resolvedIps: ips,
              reason,
            });
            return { allow: false, reason };
          }
          binding.approvedOrigins.add(origin);
          allowed = true;
        } else {
          binding.declinedOrigins.add(origin);
          const reason = `User declined browser access to ${origin}`;
          this.emitBlocked({
            contextId: binding.state.contextId,
            category: "user_declined",
            method,
            url: fullUrl,
            resolvedIps: ips,
            reason,
          });
          return { allow: false, reason };
        }
      } else if (!anyPrivate) {
        // Default fail-closed for unapproved external/private targets if no approval callback exists
        allowed = false;
      }
    }

    if (!allowed) {
      const reason = `Unapproved target ${origin}`;
      this.emitBlocked({
        contextId: binding.state.contextId,
        category: "rule_deny",
        method,
        url: fullUrl,
        resolvedIps: ips,
        reason,
      });
      return { allow: false, reason };
    }

    if (!anyPrivate) {
      const wasTainted = binding.state.taintedByPublicOrigin;
      binding.state.taintedByPublicOrigin = true;
      if (!wasTainted) {
        this.closeRevokedConnections(binding, binding.state.holderKind !== "human");
      }
    }
    binding.state.visitedOrigins.add(origin);
    this.options.onOriginVisited?.(binding.state.contextId, origin);

    return {
      allow: true,
      connectIp: ips[0]!,
      connectPort: port,
      resolvedIps: ips,
    };
  }

  private async handleHttp(
    binding: ContextProxyBinding,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Invalid proxy request URL");
      return;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end(`Unsupported protocol: ${parsed.protocol}`);
      return;
    }

    const scheme = parsed.protocol.slice(0, -1);
    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : 80;
    const origin = formatOrigin(scheme, cleanHost, port);
    const versionBefore = binding.stateVersion;
    const verdict = await this.adjudicate(
      binding,
      req.method ?? "GET",
      scheme,
      parsed.hostname,
      port,
      parsed.toString(),
    );

    if (!verdict.allow || !verdict.connectIp || !verdict.connectPort) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Blocked by Mira EgressProxy: ${verdict.reason ?? "Forbidden"}`);
      return;
    }

    if (binding.released || binding.stateVersion !== versionBefore) {
      const latestRules = this.options.getRules?.(binding.state.projectCwd) ?? [];
      const recheck = binding.released
        ? {
            allowed: false as const,
            denial: { category: "rule_deny" as const, reason: "Proxy context released" },
          }
        : this.isConnectionStillAllowed(
            binding,
            {
              host: cleanHost,
              port,
              scheme,
              origin,
              resolvedIps: verdict.resolvedIps ?? [verdict.connectIp],
            },
            latestRules,
            binding.state.holderKind !== "human",
          );
      if (!recheck.allowed) {
        if (recheck.denial && !binding.released) {
          this.emitBlocked({
            contextId: binding.state.contextId,
            category: recheck.denial.category,
            method: req.method ?? "GET",
            url: parsed.toString(),
            resolvedIps: verdict.resolvedIps ?? [verdict.connectIp],
            reason: recheck.denial.reason,
          });
        }
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Blocked by Mira EgressProxy: ${recheck.denial?.reason ?? "Forbidden"}`);
        return;
      }
    }

    const fwdHeaders: http.OutgoingHttpHeaders = { ...req.headers, host: parsed.host };
    delete fwdHeaders["proxy-authorization"];
    delete fwdHeaders["proxy-connection"];

    const upstreamReq = http.request(
      {
        host: verdict.connectIp,
        port: verdict.connectPort,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: fwdHeaders,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    const activeConn: ActiveConnection = {
      host: cleanHost,
      port,
      scheme,
      origin,
      resolvedIps: verdict.resolvedIps ?? [verdict.connectIp],
      destroy: () => {
        upstreamReq.destroy();
        if (!res.headersSent) {
          res.destroy();
        } else {
          res.end();
        }
        req.socket.destroy();
      },
    };
    binding.activeConnections.add(activeConn);
    const cleanup = () => {
      binding.activeConnections.delete(activeConn);
    };
    res.once("close", cleanup);
    upstreamReq.once("error", (err) => {
      cleanup();
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end(`Upstream connection failed: ${err.message}`);
    });
    req.pipe(upstreamReq);
  }

  private async handleConnect(
    binding: ContextProxyBinding,
    req: http.IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const rawTarget = req.url ?? "";
    let host = "";
    let port = 443;
    if (rawTarget.startsWith("[")) {
      const close = rawTarget.indexOf("]");
      if (close !== -1) {
        host = rawTarget.slice(1, close);
        const after = rawTarget.slice(close + 1);
        if (after.startsWith(":")) port = Number(after.slice(1)) || 443;
      }
    } else {
      const idx = rawTarget.lastIndexOf(":");
      if (idx > 0) {
        host = rawTarget.slice(0, idx);
        port = Number(rawTarget.slice(idx + 1)) || 443;
      } else {
        host = rawTarget;
      }
    }

    const cleanHost = host.replace(/^\[|\]$/g, "");
    const scheme = port === 80 ? "ws" : "https";
    const origin = formatOrigin(scheme, cleanHost, port);
    const versionBefore = binding.stateVersion;
    const verdict = await this.adjudicate(
      binding,
      "CONNECT",
      scheme,
      host,
      port,
      `${scheme}://${host}:${port}`,
    );

    if (!verdict.allow || !verdict.connectIp || !verdict.connectPort) {
      clientSocket.write(
        "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nBlocked by Mira EgressProxy\r\n",
      );
      clientSocket.destroy();
      return;
    }

    if (binding.released || binding.stateVersion !== versionBefore) {
      const latestRules = this.options.getRules?.(binding.state.projectCwd) ?? [];
      const recheck = binding.released
        ? {
            allowed: false as const,
            denial: { category: "rule_deny" as const, reason: "Proxy context released" },
          }
        : this.isConnectionStillAllowed(
            binding,
            {
              host: cleanHost,
              port,
              scheme,
              origin,
              resolvedIps: verdict.resolvedIps ?? [verdict.connectIp],
            },
            latestRules,
            binding.state.holderKind !== "human",
          );
      if (!recheck.allowed) {
        if (recheck.denial && !binding.released) {
          this.emitBlocked({
            contextId: binding.state.contextId,
            category: recheck.denial.category,
            method: "CONNECT",
            url: `${scheme}://${host}:${port}`,
            resolvedIps: verdict.resolvedIps ?? [verdict.connectIp],
            reason: recheck.denial.reason,
          });
        }
        clientSocket.write(
          "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nBlocked by Mira EgressProxy\r\n",
        );
        clientSocket.destroy();
        return;
      }
    }

    const upstream = net.connect(verdict.connectPort, verdict.connectIp);
    const activeConn: ActiveConnection = {
      host: cleanHost,
      port,
      scheme,
      origin,
      resolvedIps: verdict.resolvedIps ?? [verdict.connectIp],
      destroy: () => {
        upstream.destroy();
        clientSocket.destroy();
      },
    };
    binding.activeConnections.add(activeConn);
    const cleanup = () => {
      binding.activeConnections.delete(activeConn);
    };
    upstream.once("connect", () => {
      if (!binding.activeConnections.has(activeConn) || clientSocket.destroyed) {
        cleanup();
        upstream.destroy();
        clientSocket.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.once("error", () => {
      cleanup();
      try {
        if (!clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        }
      } catch {
        // ignore
      }
      clientSocket.destroy();
    });
    upstream.once("close", cleanup);
    clientSocket.once("error", () => {
      cleanup();
      upstream.destroy();
    });
    clientSocket.once("close", () => {
      cleanup();
      upstream.destroy();
    });
  }
}
