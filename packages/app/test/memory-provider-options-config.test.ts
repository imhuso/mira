import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MiraConfigStore,
  parseMiraConfig,
  serializeMiraConfig,
} from "../src/mira-config.ts";

describe("memory provider options in MiraConfig", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes an existing memory.hindsight.apiUrl back unchanged, default-like values included", () => {
    for (const apiUrl of [
      "http://memory.example:9999",
      "http://localhost:8888",
    ]) {
      const parsed = parseMiraConfig(
        `memory:\n  provider: hindsight\n  hindsight:\n    apiUrl: ${apiUrl}\n`,
      );
      expect(parsed.memory?.hindsight).toEqual({ apiUrl });
      expect(parseMiraConfig(serializeMiraConfig(parsed)).memory).toEqual({
        provider: "hindsight",
        hindsight: { apiUrl },
      });
    }
  });

  it("keeps another provider's options across an unrelated update", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-memopt-"));
    try {
      const configPath = path.join(tmpDir, "config.yml");
      fs.writeFileSync(
        configPath,
        "memory:\n  acme:\n    endpoint: https://acme.example\n    team: blue\n",
      );
      new MiraConfigStore(configPath).update((current) => ({
        ...current,
        theme: "dark",
      }));
      const reread = new MiraConfigStore(configPath).read();
      expect(reread.theme).toBe("dark");
      expect(reread.memory).toEqual({
        acme: { endpoint: "https://acme.example", team: "blue" },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("drops invalid entries with a warning naming the key and keeps valid ones", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parsed = parseMiraConfig(
      [
        "memory:",
        "  inject: false",
        "  stray: nope",
        "  listed: [a]",
        "  constructor:",
        "    apiUrl: http://x",
        "  acme:",
        "    endpoint: '  https://acme.example  '",
        "    port: 8080",
        "    blank: ' '",
        "",
      ].join("\n"),
    );
    expect(parsed.memory).toEqual({
      inject: false,
      acme: { endpoint: "https://acme.example" },
    });
    const warnings = warn.mock.calls.map((call) => String(call[0])).join("\n");
    for (const key of [
      "memory.stray",
      "memory.listed",
      "memory.acme.port",
      "memory.acme.blank",
    ]) {
      expect(warnings).toContain(key);
    }
  });
});
