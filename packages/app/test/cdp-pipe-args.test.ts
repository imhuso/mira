import { describe, expect, test } from "vitest";
import { buildPipeChromeArgs } from "../src/browser/cdp-pipe.ts";

const base = { binary: "/Applications/Google Chrome", userDataDir: "/tmp/ud" };

describe("buildPipeChromeArgs keychain", () => {
  test("throwaway profile on macOS skips the system keychain", () => {
    expect(buildPipeChromeArgs({ ...base, useMockKeychain: true }, "darwin")).toContain(
      "--use-mock-keychain",
    );
  });

  test("persistent profile keeps the real keychain", () => {
    expect(buildPipeChromeArgs(base, "darwin")).not.toContain("--use-mock-keychain");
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
