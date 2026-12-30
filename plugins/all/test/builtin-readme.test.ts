import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { builtinPlugins } from "../src/index.ts";

describe("builtin plugin README", () => {
  it("内置插件目录下的 README.md 与 README.zh-CN.md 必须写进插件定义（编译单文件后无法读磁盘）", () => {
    for (const plugin of builtinPlugins) {
      const file = new URL(`../../${plugin.id}/README.md`, import.meta.url);
      if (!fs.existsSync(file)) continue;
      const zhFile = new URL(`../../${plugin.id}/README.zh-CN.md`, import.meta.url);
      expect(plugin.readme, plugin.id).toBe(fs.readFileSync(file, "utf8"));
      expect(plugin.locales?.["zh-CN"]?.readme, plugin.id).toBe(fs.readFileSync(zhFile, "utf8"));
    }
  });
});
