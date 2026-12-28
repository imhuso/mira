import type { SessionInterruptedBy, SessionInterruptedByKind } from "@mira/ui-api";
import { redactSecrets } from "./secretary/sanitize.ts";

const KINDS: Record<SessionInterruptedByKind, true> = {
  user: true,
  secretary: true,
  external: true,
  session: true,
  automation: true,
  plugin: true,
  system: true,
};

const MAX_REASON_LENGTH = 300;

/** Trims, redacts and bounds a caller-supplied stop reason before it is stored. */
export function normalizeInterruptNote(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = redactSecrets(raw).replace(/\s+/g, " ").trim();
  return text ? text.slice(0, MAX_REASON_LENGTH) : undefined;
}

/** Reads a persisted record; sessions stored before this field existed yield undefined. */
export function parseInterruptedBy(raw: unknown): SessionInterruptedBy | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.kind !== "string" || !Object.hasOwn(KINDS, rec.kind)) return undefined;
  return {
    kind: rec.kind as SessionInterruptedByKind,
    ...(typeof rec.id === "string" ? { id: rec.id } : {}),
    ...(typeof rec.label === "string" ? { label: rec.label } : {}),
    ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
  };
}

export function describeInterruptedBy(
  by: SessionInterruptedBy,
  text: (en: string, zh: string) => string,
): string {
  const names: Record<SessionInterruptedByKind, string> = {
    user: text("you", "你"),
    secretary: text("the secretary", "秘书"),
    external: text("an external tool", "外部工具"),
    session: text("the session itself", "会话自身"),
    automation: text("an automation", "自动化"),
    plugin: text("a plugin", "插件"),
    system: "Mira",
  };
  const name = by.label ?? names[by.kind];
  return by.reason
    ? text(`Stopped by ${name}: ${by.reason}`, `已被${name}停止：${by.reason}`)
    : text(`Stopped by ${name}`, `已被${name}停止`);
}
