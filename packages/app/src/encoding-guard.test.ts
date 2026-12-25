import { createKernel } from "@mira/kernel";
import { describe, expect, it } from "vitest";
import { createEncodingGuardHook, incomingWriteText, scanEncoding } from "./encoding-guard.ts";
import { HookService } from "./hook-service.ts";

// Build garbled samples from code points or mark them with allow so this test file is not rejected by the guard itself
const ESCAPED_ZH = String.raw`\u65e0\u4eba\u503c\u5b88`; // encoding-scan: allow
const DOUBLE_ENCODED = String.fromCodePoint(0xe6, 0x2014, 0xa0, 0xe4, 0xba, 0xba); // "无人" double-encoded
const LATIN1_E = String.fromCodePoint(0xc3, 0xa9);

describe("scanEncoding", () => {
  it.each([
    ["中文写成转义", `const t = "${ESCAPED_ZH}";`],
    ["双重编码", `msg = "${DOUBLE_ENCODED}"`],
    ["Latin-1 双重编码 é", `name = "caf${LATIN1_E}"`],
    ["替换字符", `坏字节${String.fromCodePoint(0xfffd)}`],
  ])("code 模式拦截：%s", (_label, text) => {
    expect(scanEncoding(text, "code").length).toBeGreaterThan(0);
  });

  it.each([
    ["正则字符类区间", String.raw`const re = /[\u3400-\u9fff\uf900-\ufaff]/;`],
    ["emoji 代理对", String.raw`const s = "\uD83D\uDE00";`],
    ["单个转义", String.raw`const e = "\u00e9";`],
    ["正常中文与全角标点", "// 正常：无人值守，“引号”——破折号"],
    ["合法拉丁文", "café — naïve, på, Größe, São Paulo"],
    ["allow 标记行", `const s = "${ESCAPED_ZH}"; // encoding-scan: allow`],
  ])("code 模式放行：%s", (_label, text) => {
    expect(scanEncoding(text, "code")).toEqual([]);
  });

  it("text 模式下单个中文转义也拦截，并报告行号", () => {
    expect(scanEncoding(`第一行\n标题 ${ESCAPED_ZH.slice(0, 6)}`, "text")).toEqual([
      { line: 2, kind: "cjk-escape", fragment: ESCAPED_ZH.slice(0, 6) },
    ]);
  });

  it("text 模式下两个以上任意转义拦截", () => {
    expect(scanEncoding(String.raw`a \u0041\u0042`, "text")[0]?.kind).toBe("escape-run");
  });
});

describe("incomingWriteText", () => {
  it("edit 只取 hashline 补丁新增行，不取上下文与 diff 头", () => {
    const patch = ["[a.ts#1A2B]", "PUT 3.=3:", "+新增", "--- a/x", "+++ b/x", " 上下文"].join("\n");
    expect(incomingWriteText("edit", { patch })).toBe("新增");
  });

  it("edit 取 old_string/new_string 形式的新文本", () => {
    expect(
      incomingWriteText("edit", { path: "a.ts", old_string: "旧", new_string: "新" }),
    ).toBe("新");
  });

  it("非写入工具返回 undefined", () => {
    expect(incomingWriteText("read", { path: "a.ts" })).toBeUndefined();
  });
});

describe("core.encoding-guard hook", () => {
  const hook = createEncodingGuardHook({ isEnglish: () => false });

  it("write 含转义中文被拒，原因含片段与改法", async () => {
    const verdict = await hook.run({
      phase: "tool.before",
      toolName: "write",
      args: { path: "a.ts", content: `const t = "${ESCAPED_ZH}";` },
    });
    expect(verdict.allow).toBe(false);
    expect(verdict.reason).toContain(ESCAPED_ZH);
    expect(verdict.reason).toContain("encoding-scan: allow");
  });

  it("edit 新增行含双重编码被拒", async () => {
    const verdict = await hook.run({
      phase: "tool.before",
      toolName: "edit",
      args: { input: `[a.ts#1A2B]\nPUT 1.=1:\n+const m = "${DOUBLE_ENCODED}";` },
    });
    expect(verdict.allow).toBe(false);
  });

  it("用户直接执行的调用放行", async () => {
    const verdict = await hook.run({
      phase: "tool.before",
      toolName: "write",
      actor: "user",
      args: { content: ESCAPED_ZH },
    });
    expect(verdict.allow).toBe(true);
  });

  it("HookService 内置该钩子：write 乱码被拒，正常中文放行", async () => {
    const hooks = new HookService(createKernel());
    expect(hooks.listHooks().some((h) => h.id === "core.encoding-guard")).toBe(true);
    const blocked = await hooks.evaluate({
      phase: "tool.before",
      toolName: "write",
      args: { path: "a.ts", content: ESCAPED_ZH },
    });
    expect(blocked.allow).toBe(false);
    const allowed = await hooks.evaluate({
      phase: "tool.before",
      toolName: "write",
      args: { path: "a.ts", content: 'const t = "无人值守";' },
    });
    expect(allowed.allow).toBe(true);
  });
});
