import * as net from "node:net";
import * as os from "node:os";
import type { RemoteNetworkCandidate } from "@mira/ui-api";
import { AppError } from "../errors.ts";

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  if (net.isIP(ip) !== 4) return null;
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function stripIpv6Zone(ip: string): string {
  const idx = ip.indexOf("%");
  return idx >= 0 ? ip.slice(0, idx) : ip;
}

/** Tailscale CGNAT IPv4 range `100.64.0.0/10` (`100.64.0.0` – `100.127.255.255`). */
export function isTailscaleIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

/** Tailscale ULA IPv6 prefix `fd7a:115c:a1e0::/48`. */
export function isTailscaleIpv6(ip: string): boolean {
  const clean = stripIpv6Zone(ip).toLowerCase();
  if (net.isIP(clean) !== 6) return false;
  return clean.startsWith("fd7a:115c:a1e0:");
}

export function isTailscaleIp(ip: string): boolean {
  return isTailscaleIpv4(ip) || isTailscaleIpv6(ip);
}

/**
 * Checks whether an explicit bind IP is safe for the non-TLS remote listener:
 * - Allowed: Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), RFC1918 private LAN
 *   (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), RFC4193 IPv6 ULA (`fc00::/7`),
 *   and loopback (`127.0.0.0/8`, `::1`) for isolated local verification.
 * - Forbidden: `0.0.0.0`, `::`, wildcard `*`, hostnames, link-local, or public routable IPs.
 */
export function isAllowedRemoteBindAddress(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "*") {
    return false;
  }
  const clean = stripIpv6Zone(trimmed);
  const ipVer = net.isIP(clean);
  if (ipVer === 4) {
    const octets = parseIpv4Octets(clean);
    if (!octets) return false;
    const [a, b] = octets;
    if (a === 0) return false; // 0.0.0.0/8
    if (a === 127) return true; // loopback
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale 100.64.0.0/10
    return false;
  }
  if (ipVer === 6) {
    const lower = clean.toLowerCase();
    if (lower === "::" || lower === "0:0:0:0:0:0:0:0") return false;
    if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
    // RFC 4193 Unique Local Addresses fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48)
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    return false;
  }
  return false;
}

export function discoverRemoteNetworkCandidates(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): readonly RemoteNetworkCandidate[] {
  const out: RemoteNetworkCandidate[] = [];
  const seen = new Set<string>();

  for (const [name, list] of Object.entries(interfaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.internal) continue;
      const addr = stripIpv6Zone(info.address);
      if (seen.has(addr)) continue;
      if (!isAllowedRemoteBindAddress(addr)) continue;
      const family: "IPv4" | "IPv6" =
        info.family === "IPv6" || net.isIP(addr) === 6 ? "IPv6" : "IPv4";
      out.push({
        name,
        address: addr,
        family,
        tailscale: isTailscaleIp(addr),
      });
      seen.add(addr);
    }
  }

  return out.sort((a, b) => {
    if (a.tailscale !== b.tailscale) return a.tailscale ? -1 : 1;
    if (a.family !== b.family) return a.family === "IPv4" ? -1 : 1;
    return a.address.localeCompare(b.address);
  });
}

export function detectPreferredTailscaleIp(
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): string | null {
  const candidates = discoverRemoteNetworkCandidates(interfaces);
  return candidates.find((c) => c.tailscale && c.family === "IPv4")?.address ??
    candidates.find((c) => c.tailscale)?.address ??
    null;
}

/**
 * Validates `bind` (`"auto"` or explicit IP) and resolves the concrete bind IP.
 * Throws `REMOTE_BIND_FORBIDDEN` if an explicit bind address is `0.0.0.0`, `::`,
 * a DNS hostname (MagicDNS is avoided on iOS), or a public IP.
 */
export function validateAndResolveRemoteBind(
  bind: string,
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): string | null {
  const trimmed = bind.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") {
    const candidates = discoverRemoteNetworkCandidates(interfaces);
    return (
      candidates.find((c) => c.tailscale && c.family === "IPv4")?.address ??
      candidates.find((c) => c.tailscale)?.address ??
      candidates.find((c) => c.family === "IPv4")?.address ??
      candidates[0]?.address ??
      null
    );
  }
  const clean = stripIpv6Zone(trimmed);
  if (!isAllowedRemoteBindAddress(clean)) {
    throw new AppError(
      "REMOTE_BIND_FORBIDDEN",
      -32602,
      `Remote listener bind address "${trimmed}" is forbidden: only Tailscale (100.64.0.0/10) or private/loopback IP literals are allowed (0.0.0.0 and public IPs are rejected).`,
      { bind: trimmed },
    );
  }
  return clean;
}

export function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
