import { describe, expect, it } from "vitest";
import { evaluateEnvironment, inspectNetwork } from "../src/browser/environment.ts";

const ipinfo = JSON.stringify({
  ip: "203.0.113.5",
  country: "CN",
  city: "Dongguan",
  org: "AS4134 CHINANET",
  timezone: "Asia/Shanghai",
});
const trace = "fl=1\nip=198.51.100.9\nloc=HK\nwarp=off\n";
const page = {
  id: "0",
  userAgent: "Mozilla/5.0 Chrome/159.0.0.0",
  platform: "MacIntel",
  languages: ["zh-CN"],
  timezone: "Asia/Singapore",
  webdriver: false,
  cpuCores: 8,
  screen: "1440x900@2",
  renderer: "ANGLE (Apple, Apple M3)",
  webrtcAddresses: [],
};
const statusOf = (checks: ReturnType<typeof evaluateEnvironment>, id: string) =>
  checks.find((c) => c.id === id)?.status;

describe("browser environment", () => {
  it("reports split exits and compares time zones by offset", async () => {
    const network = await inspectNetwork({
      resolve: async () => ["198.18.3.4"],
      readSystemProxy: async () => "127.0.0.1:6152",
      fetchText: async (url) => (url.includes("ipinfo") ? ipinfo : trace),
    });
    expect(network.route).toBe("tunnel");
    expect(network.cloudflare).toEqual({ ip: "198.51.100.9", country: "HK" });
    const checks = evaluateEnvironment(network, page);
    expect(statusOf(checks, "exit")).toBe("warn");
    expect(statusOf(checks, "timezone")).toBe("pass");
    const tokyo = evaluateEnvironment(network, { ...page, timezone: "Asia/Tokyo" });
    expect(statusOf(tokyo, "timezone")).toBe("warn");
  });

  it("stays usable when one lookup fails and flags an unused system proxy", async () => {
    const network = await inspectNetwork({
      resolve: async () => ["104.16.1.1"],
      readSystemProxy: async () => "127.0.0.1:6152",
      fetchText: async (url) => {
        if (url.includes("ipinfo")) throw new Error("offline");
        return trace;
      },
    });
    expect(network.route).toBe("proxy-bypassed");
    expect(network.exit).toBeUndefined();
    expect(network.cloudflare?.country).toBe("HK");
    const checks = evaluateEnvironment(network, undefined);
    expect(checks.map((c) => [c.id, c.status])).toEqual([
      ["route", "warn"],
      ["exit", "unknown"],
    ]);
  });
});
