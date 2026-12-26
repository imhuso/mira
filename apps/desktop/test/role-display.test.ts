import { describe, expect, it } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import {
  getLocalizedRoleLabel,
  pickLocalizedRoleMapLabel,
  stripRedundantRolePrefix,
} from "../src/lib/role-display.ts";

describe("getLocalizedRoleLabel", () => {
  it("resolves localized labels map from role metadata without hardcoding", () => {
    const tZh = i18n.getFixedT("zh-CN");
    const tEn = i18n.getFixedT("en");
    const customRole = {
      name: "coder-lite",
      label: "Simple Coder",
      labels: {
        "zh-CN": "编码·简单",
        en: "Simple Coder",
      },
    };
    expect(getLocalizedRoleLabel(customRole, tZh, undefined, "zh-CN")).toBe("编码·简单");
    expect(getLocalizedRoleLabel(customRole, tEn, undefined, "en")).toBe("Simple Coder");
  });

  it("resolves single-string custom label from role metadata or store lookup", () => {
    const tZh = i18n.getFixedT("zh-CN");
    expect(
      getLocalizedRoleLabel(
        { name: "reviewer-claude", label: "评审·Claude" },
        tZh,
        undefined,
        "zh-CN",
      ),
    ).toBe("评审·Claude");
    expect(
      getLocalizedRoleLabel(
        "coder-ui-pro",
        tZh,
        {
          "coder-ui-pro": {
            name: "coder-ui-pro",
            label: "编码·界面复杂",
          },
        },
        "zh-CN",
      ),
    ).toBe("编码·界面复杂");
  });

  it("provides built-in i18n fallback for the 5 built-in roles when metadata is absent", () => {
    const tZh = i18n.getFixedT("zh-CN");
    const tEn = i18n.getFixedT("en");
    expect(getLocalizedRoleLabel("task", tZh, undefined, "zh-CN")).toBe("通用代理（未指定角色）");
    expect(getLocalizedRoleLabel("scout", tZh, undefined, "zh-CN")).toBe("代码检索");
    expect(getLocalizedRoleLabel("reviewer", tZh, undefined, "zh-CN")).toBe("代码评审");
    expect(getLocalizedRoleLabel("security-reviewer", tZh, undefined, "zh-CN")).toBe("安全审计");
    expect(getLocalizedRoleLabel("sonic", tZh, undefined, "zh-CN")).toBe("快速机械执行");

    expect(getLocalizedRoleLabel("scout", tEn, undefined, "en")).toBe("Codebase Scout");
    expect(getLocalizedRoleLabel("reviewer", tEn, undefined, "en")).toBe("Code Reviewer");
  });

  it("falls back to raw ID for custom roles with no configured label", () => {
    const tZh = i18n.getFixedT("zh-CN");
    expect(getLocalizedRoleLabel("coder-lite", tZh, undefined, "zh-CN")).toBe("coder-lite");
    expect(getLocalizedRoleLabel("frontend-reviewer", tZh, undefined, "zh-CN")).toBe(
      "frontend-reviewer",
    );
  });

  it("matches primary language prefixes in pickLocalizedRoleMapLabel", () => {
    expect(
      pickLocalizedRoleMapLabel({ zh: "代码检索", en: "Scout" }, "zh-CN"),
    ).toBe("代码检索");
    expect(
      pickLocalizedRoleMapLabel({ "zh-CN": "代码检索", en: "Scout" }, "en-US"),
    ).toBe("Scout");
  });
});

describe("stripRedundantRolePrefix", () => {
  it("strips redundant role prefix when roleLabel already carries the role", () => {
    expect(stripRedundantRolePrefix("编码-Core静态路由", "编码·复杂")).toBe("Core静态路由");
    expect(stripRedundantRolePrefix("编码-前端移动壳", "编码·界面复杂")).toBe("前端移动壳");
    expect(stripRedundantRolePrefix("编码-Telegram补强", "编码·复杂")).toBe("Telegram补强");
    expect(stripRedundantRolePrefix("编码·复杂-退款入账", "编码·复杂")).toBe("退款入账");
    expect(stripRedundantRolePrefix("编码-1-2", "编码·常规")).toBe("1-2");
    expect(stripRedundantRolePrefix("评审-退款入账", "代码评审")).toBe("退款入账");
    expect(stripRedundantRolePrefix("代码评审-退款入账", "评审·Claude")).toBe("退款入账");
    expect(stripRedundantRolePrefix("检索-鉴权流程", "代码检索")).toBe("鉴权流程");
    expect(stripRedundantRolePrefix("审计-权限校验", "安全审计")).toBe("权限校验");
    expect(stripRedundantRolePrefix("测试-回归用例", "测试验证")).toBe("回归用例");
    expect(stripRedundantRolePrefix("coder-auth", "Simple Coder")).toBe("auth");
  });

  it("preserves non-redundant or non-prefixed task names intact", () => {
    expect(stripRedundantRolePrefix("UTF-8修复", "编码·复杂")).toBe("UTF-8修复");
    expect(stripRedundantRolePrefix("Tree-sitter适配", "编码·复杂")).toBe("Tree-sitter适配");
    expect(stripRedundantRolePrefix("前端-移动壳", "编码·复杂")).toBe("前端-移动壳");
    expect(stripRedundantRolePrefix("quick-check", "explorer")).toBe("quick-check");
    expect(stripRedundantRolePrefix("实现 Token 刷新", "编码·复杂")).toBe("实现 Token 刷新");
    expect(stripRedundantRolePrefix("编码-Core静态路由", undefined)).toBe("编码-Core静态路由");
  });
});
