import { describe, expect, it } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import {
  classifyError,
  extractErrorDetail,
  extractErrorMessage,
  formatUserError,
  humanizeError,
  parseResetMinutes,
  stripTechnicalPrefixes,
} from "../src/lib/humanize-error.ts";
import { localizeNotice } from "../src/lib/localized-notice.ts";

const zh = i18n.getFixedT("zh-CN");
const en = i18n.getFixedT("en");

const QUOTA_429 =
  '429: {"code":"insufficient_quota","message":"Devin: usage limit reached: Reached free model rate limit. Please switch to a different model. Your limit will reset in 32 minutes (at 2026-05-20T10:32:00Z)"}';

function expectNoTechnicalLeak(text: string): void {
  expect(text).not.toMatch(/[{}"]/);
  expect(text).not.toMatch(/\b[1-5]\d{2}\b/);
  expect(text).not.toMatch(/insufficient_quota|Error:|at\s+\S+:\d+/);
}

describe("humanize-error", () => {
  it("429 insufficient_quota JSON → quota with reset minutes and switch-model hint", () => {
    const zhRes = humanizeError(QUOTA_429, zh);
    expect(zhRes.category).toBe("quota");
    expect(zhRes.resetMinutes).toBe(32);
    expect(zhRes.suggestSwitchModel).toBe(true);
    expect(zhRes.title).toBe("当前模型额度已用完，约 32 分钟后恢复");
    expect(zhRes.hint).toBe("可切换其他模型继续");
    expect(formatUserError(QUOTA_429, zh)).toBe(
      "当前模型额度已用完，约 32 分钟后恢复。可切换其他模型继续",
    );
    expectNoTechnicalLeak(formatUserError(QUOTA_429, zh));
    expectNoTechnicalLeak(formatUserError(QUOTA_429, en));
    expect(humanizeError(QUOTA_429, en).title).toContain("about 32 minutes");
    expect(zhRes.raw).toBe(QUOTA_429);
  });

  it("plain-text rate limit → rateLimit with parsed retry window", () => {
    const raw = "Error: Rate limit exceeded. Please try again in 1h 5m.";
    const res = humanizeError(raw, zh);
    expect(res.category).toBe("rateLimit");
    expect(res.resetMinutes).toBe(65);
    expect(res.title).toBe("当前模型请求过于频繁，已被暂时限流，约 65 分钟后恢复");
    expect(res.suggestSwitchModel).toBe(true);
    expect(classifyError("Too Many Requests").category).toBe("rateLimit");
    expect(classifyError("rate limited").resetMinutes).toBeUndefined();
  });

  it("network errors → network copy", () => {
    for (const raw of [
      "TypeError: fetch failed",
      "Error: read ECONNRESET\n    at TLSWrap.onStreamRead (node:internal/stream_base_commons:217:20)",
      "getaddrinfo ENOTFOUND api.example.com",
      "socket hang up",
    ]) {
      const res = humanizeError(raw, zh);
      expect(res.category).toBe("network");
      expect(res.title).toBe("网络连接异常，请检查网络后重试");
      expectNoTechnicalLeak(formatUserError(raw, zh));
    }
  });

  it("other common categories", () => {
    expect(classifyError("401 Unauthorized: invalid api key").category).toBe("auth");
    expect(classifyError("Request timed out after 60000ms").category).toBe("timeout");
    expect(
      classifyError('400 {"error":{"message":"This model\'s maximum context length is 128000 tokens"}}')
        .category,
    ).toBe("contextTooLong");
    expect(classifyError("404 model_not_found: The model gpt-x does not exist").category).toBe(
      "modelUnavailable",
    );
    expect(classifyError("503 Service Unavailable").category).toBe("server");
    expect(classifyError(new Error("Not connected to Mira Core")).category).toBe("disconnected");
  });

  it("monthly allowance exhaustion without 429 prefix → quota", () => {
    const raw = "You have reached your monthly Google AI Ultra plan allowance in third-party apps.";
    const zhRes = humanizeError(raw, zh);
    expect(zhRes.category).toBe("quota");
    expect(zhRes.suggestSwitchModel).toBe(true);
    expectNoTechnicalLeak(formatUserError(raw, zh));
    expectNoTechnicalLeak(formatUserError(raw, en));
  });

  it("OAuth refresh and relogin errors → auth without leaking paths or module names", () => {
    const cases = [
      "OAuth refresh failed for google-ai-ultra: Cannot find module './google-ai-ultra.js' imported from '$bunfs/root/mira'",
      "Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.",
      "Google token refresh failed: invalid_grant",
      "Credential store read failed for google-ai-ultra",
      "登录状态已失效，请重新登录",
    ];
    for (const raw of cases) {
      const zhRes = humanizeError(raw, zh);
      const enRes = humanizeError(raw, en);
      expect(zhRes.category).toBe("auth");
      expect(enRes.category).toBe("auth");
      expect(zhRes.title).not.toMatch(/google-ai-ultra\.js|\$bunfs|\/login|invalid_grant/i);
      expect(enRes.title).not.toMatch(/google-ai-ultra\.js|\$bunfs|\/login|invalid_grant/i);
      expectNoTechnicalLeak(formatUserError(raw, zh));
      expectNoTechnicalLeak(formatUserError(raw, en));
    }
  });

  it("unknown errors are never shown verbatim", () => {
    const stack =
      'Error: {"type":"weird","detail":"x_y_z"}\n    at foo (/app/src/a.ts:10:3)\n    at bar (/app/src/b.ts:2:1)';
    const res = humanizeError(stack, zh);
    expect(res.category).toBe("unknown");
    expect(res.title).toBe("操作未能完成");
    expect(res.hint).toBeUndefined();
    expect(formatUserError(stack, zh)).toBe("操作未能完成");
    expectNoTechnicalLeak(formatUserError("500: {}", zh));
    expectNoTechnicalLeak(formatUserError({ some: "object" }, en));

    // A plain readable reason is kept as a supplement, with technical prefixes stripped.
    expect(formatUserError("Error: Project folder does not exist", en)).toBe(
      "The operation could not be completed: Project folder does not exist",
    );
  });

  it("worktree in use is explained without the raw path", () => {
    const err = Object.assign(new Error('Worktree "/tmp/wt/order-edit" is used by another session'), {
      code: -32002,
      data: { code: "WORKTREE_IN_USE" },
    });
    expect(formatUserError(err, zh)).toBe("这个 Worktree 正在使用中");
    expect(formatUserError(err, en)).toBe("This worktree is already in use");
  });

  it("lead governance error codes map to dedicated categories", () => {
    // LEAD_MODEL_NOT_ALLOWED as structured code on the error object
    const errObj = Object.assign(new Error("主控模型 \"x\" 不在启用的主控候选列表中"), {
      code: "LEAD_MODEL_NOT_ALLOWED",
    });
    expect(classifyError(errObj).category).toBe("leadModelNotAllowed");
    const zhNotAllowed = humanizeError(errObj, zh);
    expect(zhNotAllowed.title).toBe("该模型不在主控候选列表中");
    expect(zhNotAllowed.hint).toBe("请从主控候选列表中选择，或先把它添加到候选列表");
    expect(humanizeError(errObj, en).title).toBe(
      "This model is not in the lead candidate list",
    );

    // NO_LEAD_CANDIDATE_AVAILABLE as plain embedded text
    const noCandidate = humanizeError(
      "RpcError: NO_LEAD_CANDIDATE_AVAILABLE 没有可用的主控候选",
      zh,
    );
    expect(noCandidate.category).toBe("noLeadCandidate");
    expect(noCandidate.title).toBe("没有可用的主控候选");
    expect(noCandidate.hint).toBe("请在设置中启用或添加可用的主控候选后重试");
    expect(humanizeError("NO_LEAD_CANDIDATE_AVAILABLE none usable", en).title).toBe(
      "No lead candidate is available",
    );

    // Governance categories beat generic network/status classification ordering
    expect(classifyError("LEAD_MODEL_NOT_ALLOWED").category).toBe("leadModelNotAllowed");

    // Serialized message strings (e.g. persisted automation run.error without .code)
    const persistedOverrideError =
      '单次指定主控模型（"magpie/group/deepseek-v4.1-flash"）默认关闭（session.leadModelOverride.enabled=false）。请省略 model 由 Mira 在候选列表里选。';
    expect(classifyError(persistedOverrideError).category).toBe("leadModelNotAllowed");
    expect(humanizeError(persistedOverrideError, zh).title).toBe("该模型不在主控候选列表中");

    const persistedDisabledCandidate =
      '主控模型 "magpie/group/foo" 在主控候选列表中已被禁用。';
    expect(classifyError(persistedDisabledCandidate).category).toBe("leadModelNotAllowed");

    const persistedNoCandidate = "没有可用的主控候选：所有候选均不可用。";
    expect(classifyError(persistedNoCandidate).category).toBe("noLeadCandidate");
  });

  it("localizeNotice humanizes raw error params on coded automation failure notices", async () => {
    await i18n.changeLanguage("zh-CN");
    const localized = localizeNotice({
      pluginId: "automation",
      title: "反馈 Issue 自动复核",
      message: "Run run_1 error: raw",
      tone: "danger",
      code: "automation.runFailedWithError",
      params: {
        name: "反馈 Issue 自动复核",
        error:
          '单次指定主控模型（"magpie/group/deepseek-v4.1-flash"）默认关闭（session.leadModelOverride.enabled=false）。',
      },
      timestamp: Date.now(),
    });
    expect(localized.title).toBe("反馈 Issue 自动复核");
    expect(localized.message).toContain("该模型不在主控候选列表中");
    expect(localized.message).not.toContain("session.leadModelOverride");

    const paused = localizeNotice({
      pluginId: "automation",
      title: "auto-paused",
      message: "raw",
      tone: "danger",
      code: "automation.autoPausedWithError",
      params: {
        name: "反馈 Issue 自动复核",
        count: 3,
        error: QUOTA_429,
      },
      timestamp: Date.now(),
    });
    expect(paused.title).toBe("自动化「反馈 Issue 自动复核」已自动暂停");
    expect(paused.message).toContain("连续失败 3 次");
    expect(paused.message).toContain("额度");
    expect(paused.message).not.toContain("{");
  });

  it("helpers: message extraction, prefix stripping, reset parsing", () => {
    expect(extractErrorMessage(QUOTA_429)).toMatch(/^Devin: usage limit reached/);
    expect(extractErrorMessage('500 {"error":{"message":"boom"}}')).toBe("boom");
    expect(extractErrorMessage('429: {"message":"cut off here')).toBe("cut off here");
    expect(stripTechnicalPrefixes("RpcError: 429: Too many")).toBe("Too many");
    expect(stripTechnicalPrefixes("HTTP 500 - Oops")).toBe("Oops");
    expect(parseResetMinutes("limit will reset in 32 minutes")).toBe(32);
    expect(parseResetMinutes("retry-after: 120")).toBe(2);
    const now = Date.parse("2026-05-20T10:00:00Z");
    expect(parseResetMinutes("resets at 2026-05-20T12:00:00Z", now)).toBe(120);
  });

  it("extracts status code and plain message for retry details", () => {
    expect(
      extractErrorDetail(
        "503 gemini-4-neon is currently experiencing high demand. Please try again later.",
      ),
    ).toEqual({
      code: 503,
      message: "gemini-4-neon is currently experiencing high demand. Please try again later.",
    });
    expect(extractErrorDetail('429: {"error":{"message":"Too many requests"}}')).toEqual({
      code: 429,
      message: "Too many requests",
    });
    expect(extractErrorDetail("model is overloaded")).toEqual({ message: "model is overloaded" });
  });
});
