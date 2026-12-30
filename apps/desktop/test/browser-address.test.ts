import { describe, expect, it } from "vitest";
import { browserConnectionSecurity, resolveBrowserAddress } from "../src/lib/browser-address.ts";

describe("browser address bar", () => {
  it.each([
    ["example.com", "https://example.com"],
    ["example.com/a b?q=1", "https://example.com/a b?q=1"],
    ["https://example.com/x", "https://example.com/x"],
    ["localhost:3000/app", "http://localhost:3000/app"],
    ["192.168.1.5:8080", "http://192.168.1.5:8080"],
    ["devbox:5173", "http://devbox:5173"],
    ["react hooks", "https://www.bing.com/search?q=react%20hooks"],
    ["what is example.com", "https://www.bing.com/search?q=what%20is%20example.com"],
    ["天气", "https://www.bing.com/search?q=%E5%A4%A9%E6%B0%94"],
    ["error: not found", "https://www.bing.com/search?q=error%3A%20not%20found"],
  ])("resolves %s", (input, expected) => {
    expect(resolveBrowserAddress(input)).toBe(expected);
  });

  it.each([
    "file:///Users/me/secret.txt",
    "FILE:/etc/hosts",
    "/Users/me/secret.txt",
    "~/notes.md",
    "javascript:alert(1)",
    "data:text/html,hi",
    "chrome://settings",
    "ftp://example.com/x",
    "about:config",
  ])("refuses %s instead of searching for it", (input) => {
    expect(resolveBrowserAddress(input)).toBeNull();
  });

  it("warns only about unencrypted remote sites", () => {
    expect(browserConnectionSecurity("https://example.com/")).toBe("secure");
    expect(browserConnectionSecurity("http://localhost:3000/")).toBe("local");
    expect(browserConnectionSecurity("http://example.com/")).toBe("insecure");
    expect(browserConnectionSecurity("about:blank")).toBe("none");
  });
});
