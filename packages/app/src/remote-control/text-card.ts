import type { ChannelActionCard, ChannelCardAction } from "@mira/ui-api";

export type ParsedControlCommand =
  | { readonly type: "bind-code"; readonly code: string }
  | { readonly type: "switch-secretary" }
  | { readonly type: "switch-session"; readonly sessionId: string }
  | { readonly type: "status" }
  | { readonly type: "help" }
  | { readonly type: "clear"; readonly confirmed: boolean }
  | {
      readonly type: "card-verdict";
      readonly seq: number;
      readonly polarity: "positive" | "negative";
    }
  | {
      readonly type: "card-index";
      readonly seq: number;
      readonly optionIndex: number;
    };

/**
 * Core-owned single buttonless fallback renderer for channels where `caps.buttons === false`.
 */
export function formatButtonlessCard(
  seq: number,
  card: ChannelActionCard,
): string {
  const lines: string[] = [`[#${seq}] ${card.title}`];
  if (card.body.trim()) {
    lines.push(card.body.trim());
  }

  if (card.actions.length === 0) {
    // IM cards never carry `mira://` links: phones cannot open them.
    lines.push("请在 Mira 中处理。");
    return lines.join("\n");
  }

  const optionLines = card.actions.map(
    (act, idx) => `${idx + 1}) ${act.label}`,
  );
  lines.push(optionLines.join("  "));

  const pos = findPolarityAction(card.actions, "positive");
  const neg = findPolarityAction(card.actions, "negative");
  if (card.actions.length === 2 && pos && neg && pos.id !== neg.id) {
    lines.push(
      `回复「批${seq}」${pos.label}，「拒${seq}」${neg.label}（或回复 ${seq}.1 / ${seq}.2）`,
    );
  } else {
    lines.push(`回复「${seq}.序号」（例如 ${seq}.1）执行对应操作`);
  }

  return lines.join("\n");
}

export function findPolarityAction(
  actions: readonly ChannelCardAction[],
  polarity: "positive" | "negative",
): ChannelCardAction | undefined {
  if (actions.length === 0) return undefined;
  if (polarity === "positive") {
    return (
      actions.find((a) => a.style === "primary") ??
      actions.find((a) => a.style !== "danger") ??
      undefined
    );
  }
  return (
    actions.find((a) => a.style === "danger") ??
    (actions.length === 2 ? actions[1] : undefined)
  );
}

/**
 * Deterministic parser for IM control commands and numbered buttonless card replies.
 * Returns `null` when the text is normal conversational input.
 */
export function parseInboundControlCommand(
  rawText: string,
): ParsedControlCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const startMatch = /^\/(?:start|bind)(?:@[A-Za-z0-9_]+)?\s+(\S+)$/i.exec(
    trimmed,
  );
  if (startMatch) {
    return { type: "bind-code", code: startMatch[1]! };
  }

  if (/^\/secretary(?:@[A-Za-z0-9_]+)?$/i.test(trimmed)) {
    return { type: "switch-secretary" };
  }

  const sessionMatch = /^\/session(?:@[A-Za-z0-9_]+)?\s+(\S+)$/i.exec(trimmed);
  if (sessionMatch) {
    return { type: "switch-session", sessionId: sessionMatch[1]! };
  }

  if (/^\/status(?:@[A-Za-z0-9_]+)?$/i.test(trimmed)) {
    return { type: "status" };
  }

  if (/^\/help(?:@[A-Za-z0-9_]+)?$/i.test(trimmed)) {
    return { type: "help" };
  }

  const clearMatch = /^\/clear(?:@[A-Za-z0-9_]+)?(?:\s+(confirm|确认))?$/i.exec(trimmed);
  if (clearMatch) {
    return { type: "clear", confirmed: clearMatch[1] !== undefined };
  }

  const posMatch = /^(?:批|批准|同意|确认|通过)\s*#?(\d+)$/i.exec(trimmed);
  if (posMatch) {
    const seq = Number(posMatch[1]);
    if (Number.isInteger(seq) && seq > 0) {
      return { type: "card-verdict", seq, polarity: "positive" };
    }
  }

  const negMatch = /^(?:拒|拒绝|驳回|取消)\s*#?(\d+)$/i.exec(trimmed);
  if (negMatch) {
    const seq = Number(negMatch[1]);
    if (Number.isInteger(seq) && seq > 0) {
      return { type: "card-verdict", seq, polarity: "negative" };
    }
  }

  const idxMatch = /^#?(\d+)\s*[.\-:：]\s*(\d+)$/.exec(trimmed);
  if (idxMatch) {
    const seq = Number(idxMatch[1]);
    const optionIndex = Number(idxMatch[2]);
    if (
      Number.isInteger(seq) &&
      seq > 0 &&
      Number.isInteger(optionIndex) &&
      optionIndex > 0
    ) {
      return { type: "card-index", seq, optionIndex };
    }
  }

  return null;
}
