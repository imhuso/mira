import { afterEach, describe, expect, it } from "vitest";
import {
  formatMiraClientUserAgent,
  getMiraProductVersion,
  resolveMiraProductVersionFromEnv,
  setMiraProductVersion,
} from "../src/index.ts";

describe("@mira/model-api product version and client User-Agent helpers", () => {
  afterEach(() => {
    setMiraProductVersion(undefined);
  });

  it("registers in-memory product version without mutating environment variables", () => {
    const env: Record<string, string | undefined> = {};
    setMiraProductVersion("  0.0.5-rc.1+build.7  ");
    expect(getMiraProductVersion()).toBe("0.0.5-rc.1+build.7");
    expect(env.MIRA_CORE_VERSION).toBeUndefined();
    expect(resolveMiraProductVersionFromEnv(env)).toBe("0.0.5-rc.1+build.7");
  });

  it("prioritizes explicit env > buildVersion > registered in-memory version > fallback", () => {
    expect(
      resolveMiraProductVersionFromEnv({}, { fallbackVersion: "0.1.0" }),
    ).toBe("0.1.0");

    setMiraProductVersion("0.0.4");
    expect(resolveMiraProductVersionFromEnv({})).toBe("0.0.4");
    expect(
      resolveMiraProductVersionFromEnv({}, { buildVersion: "0.0.5" }),
    ).toBe("0.0.5");
    expect(
      resolveMiraProductVersionFromEnv(
        { MIRA_CORE_VERSION: "0.0.6" },
        { buildVersion: "0.0.5" },
      ),
    ).toBe("0.0.6");
  });

  it("formats production Mira/<ver>, dev Mira-Dev/<ver>, and honors MIRA_USER_AGENT override", () => {
    setMiraProductVersion("0.0.5-beta.2");
    expect(formatMiraClientUserAgent({ env: {}, isDevHome: false })).toBe(
      "Mira/0.0.5-beta.2",
    );
    expect(formatMiraClientUserAgent({ env: {}, isDevHome: true })).toBe(
      "Mira-Dev/0.0.5-beta.2",
    );
    expect(
      formatMiraClientUserAgent({
        env: { MIRA_USER_AGENT: "CustomGateway/2.0" },
        isDevHome: true,
      }),
    ).toBe("CustomGateway/2.0");
  });
});
