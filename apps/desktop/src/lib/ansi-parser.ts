export interface AnsiSpan {
  readonly text: string;
  readonly fgVar?: string;
  readonly bgVar?: string;
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
}

export type AnsiLines = readonly (readonly AnsiSpan[])[];

const ANSI_ESC_RE = /\x1b\[[0-9;?]*[A-Za-z]/;
const ANSI_TOKEN_RE = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const FG_SGR_MAP: Readonly<Record<number, string>> = {
  30: "var(--fg-subtle)",
  31: "var(--danger)",
  32: "var(--success)",
  33: "var(--warning)",
  34: "var(--info)",
  35: "var(--tone-search)",
  36: "var(--tone-web)",
  37: "var(--fg)",
  90: "var(--fg-subtle)",
  91: "var(--danger)",
  92: "var(--success)",
  93: "var(--warning)",
  94: "var(--brand)",
  95: "var(--tone-agent)",
  96: "var(--tone-web)",
  97: "var(--fg)",
};

const BG_SGR_MAP: Readonly<Record<number, string>> = {
  40: "color-mix(in srgb, var(--fg-subtle) 14%, transparent)",
  41: "color-mix(in srgb, var(--danger) 14%, transparent)",
  42: "color-mix(in srgb, var(--success) 14%, transparent)",
  43: "color-mix(in srgb, var(--warning) 14%, transparent)",
  44: "color-mix(in srgb, var(--info) 14%, transparent)",
  45: "color-mix(in srgb, var(--tone-search) 14%, transparent)",
  46: "color-mix(in srgb, var(--tone-web) 14%, transparent)",
  47: "color-mix(in srgb, var(--fg) 10%, transparent)",
  100: "color-mix(in srgb, var(--fg-subtle) 18%, transparent)",
  101: "color-mix(in srgb, var(--danger) 18%, transparent)",
  102: "color-mix(in srgb, var(--success) 18%, transparent)",
  103: "color-mix(in srgb, var(--warning) 18%, transparent)",
  104: "color-mix(in srgb, var(--brand) 18%, transparent)",
  105: "color-mix(in srgb, var(--tone-agent) 18%, transparent)",
  106: "color-mix(in srgb, var(--tone-web) 18%, transparent)",
  107: "color-mix(in srgb, var(--fg) 14%, transparent)",
};

export function hasAnsiEscape(text: string): boolean {
  return text.includes("\x1b[") && ANSI_ESC_RE.test(text);
}

/**
 * Safely parses ANSI SGR escape sequences into themed token spans backed by
 * Mira CSS custom properties (works cleanly across all light/dark themes).
 * Non-SGR CSI / OSC control sequences are stripped.
 */
export function parseAnsiLines(raw: string): AnsiLines {
  const lines: AnsiSpan[][] = [[]];
  let currentLine = lines[0]!;

  let fgVar: string | undefined;
  let bgVar: string | undefined;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const parts = chunk.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        currentLine = [];
        lines.push(currentLine);
      }
      const part = parts[i]!;
      if (!part) continue;
      const span: AnsiSpan = {
        text: part,
        ...(fgVar ? { fgVar } : {}),
        ...(bgVar ? { bgVar } : {}),
        ...(bold ? { bold: true } : {}),
        ...(dim ? { dim: true } : {}),
        ...(italic ? { italic: true } : {}),
        ...(underline ? { underline: true } : {}),
      };
      currentLine.push(span);
    }
  };

  ANSI_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let match = ANSI_TOKEN_RE.exec(raw);

  while (match !== null) {
    if (match.index > lastIndex) {
      pushText(raw.slice(lastIndex, match.index));
    }
    const sgrParams = match[1];
    if (sgrParams !== undefined) {
      const codes = sgrParams === "" ? [0] : sgrParams.split(";").map((n) => Number.parseInt(n || "0", 10));
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i]!;
        if (code === 0) {
          fgVar = undefined;
          bgVar = undefined;
          bold = false;
          dim = false;
          italic = false;
          underline = false;
        } else if (code === 1) {
          bold = true;
        } else if (code === 2) {
          dim = true;
        } else if (code === 3) {
          italic = true;
        } else if (code === 4) {
          underline = true;
        } else if (code === 22) {
          bold = false;
          dim = false;
        } else if (code === 23) {
          italic = false;
        } else if (code === 24) {
          underline = false;
        } else if (code === 39) {
          fgVar = undefined;
        } else if (code === 49) {
          bgVar = undefined;
        } else if (FG_SGR_MAP[code]) {
          fgVar = FG_SGR_MAP[code];
        } else if (BG_SGR_MAP[code]) {
          bgVar = BG_SGR_MAP[code];
        } else if (code === 38 || code === 48) {
          // Extended 256-color or 24-bit color: skip payload parameters cleanly
          const mode = codes[i + 1];
          if (mode === 5) {
            i += 2;
          } else if (mode === 2) {
            i += 4;
          }
        }
      }
    }
    lastIndex = match.index + match[0].length;
    match = ANSI_TOKEN_RE.exec(raw);
  }

  if (lastIndex < raw.length) {
    pushText(raw.slice(lastIndex));
  }

  return lines;
}
