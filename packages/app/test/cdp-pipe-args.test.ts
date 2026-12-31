import { describe, expect, test } from "vitest";
import { buildPipeChromeArgs } from "../src/browser/cdp-pipe.ts";

const base = { binary: "/Applications/Google Chrome", userDataDir: "/tmp/ud" };

describe("buildPipeChromeArgs background requests", () => {
  test.each([true, false])("turns off Chrome's own Google requests (headless: %s)", (headless) => {
    const args = buildPipeChromeArgs({ ...base, headless }, "darwin");
    const disabled = args.filter((a) => a.startsWith("--disable-features="));
    expect(disabled).toHaveLength(1);
    expect(disabled[0]!.split("=")[1]!.split(",")).toEqual(
      expect.arrayContaining([
        "AimEnabled",
        "PreconnectToSearch",
        "SafeBrowsingHashPrefixRealTimeLookups",
      ]),
    );
    expect(args).toContain("--enable-features=SkipListAccountsWithoutGaiaCookies");
  });
});

describe("buildPipeChromeArgs keychain", () => {
  test("throwaway profile on macOS skips the system keychain", () => {
    expect(buildPipeChromeArgs({ ...base, useMockKeychain: true }, "darwin")).toContain(
      "--use-mock-keychain",
    );
  });

  test("persistent profile keeps the real keychain", () => {
    expect(buildPipeChromeArgs(base, "darwin", {})).not.toContain("--use-mock-keychain");
  });

  test.each([true, false])("test runs skip the keychain for every profile (headless: %s)", (headless) => {
    // Reads the real process.env, so this also fails if the Vitest global setup stops setting it.
    expect(buildPipeChromeArgs({ ...base, headless }, "darwin")).toContain("--use-mock-keychain");
  });

  test("flag is macOS-only", () => {
    expect(buildPipeChromeArgs({ ...base, useMockKeychain: true }, "linux")).not.toContain(
      "--use-mock-keychain",
    );
  });

  test("about:blank stays last", () => {
    expect(buildPipeChromeArgs({ ...base, useMockKeychain: true }, "darwin").at(-1)).toBe(
      "about:blank",
    );
  });
});
