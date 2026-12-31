/**
 * Prepares model-written text for a group chat. Channels that declare Markdown get Markdown, the
 * others get readable plain text. The text is untrusted: it must not carry secrets split by format
 * marks, links that hide their target, mentions, or lines that look like the bot's own status.
 */

export interface OutboundText {
  readonly text: string;
  readonly format?: "markdown";
}

export interface ModelTextOptions {
  readonly redact: (text: string) => Promise<string>;
  /** Replaces a sentence that claims an approval; approvals are only announced by the bot itself. */
  readonly claimNotice: string;
  /** Whether the channel declares that it renders Markdown. */
  readonly markdown: boolean;
}

const INVISIBLE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const CODE = /(```[^\n`]*\n[\s\S]*?(?:\n```|$)|`[^`\n]+`)/;
const LINK = /!?\[([^\]]{0,500})\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\s*\)/g;
/** A link whose label contains inline code, which splitting at code would hide. */
const CODE_LABEL_LINK = /!?\[([^\]\n]*`[^\]\n]*)\]\(\s*<?([a-z][a-z0-9+.-]*:[^\s)>]+)>?\s*\)/gi;
const AUTOLINK = /<([a-z][a-z0-9+.-]*:\/\/[^>\s]+)>/gi;
const LEADING_ICONS = /^([\s>*_#+\-\d.)]*?)(?:(?:\p{Extended_Pictographic}|✓)\uFE0F?\s*)+/gmu;
const LINE_MARKER = /^\s*(?:[-*+>]\s+|\d+[.)]\s+)*/;

/** Keeps the text readable but stops the platform from notifying anyone. */
export function neutralizeMentions(text: string): string {
  return text.replace(/(?<![\w@/.])@(?=[A-Za-z0-9_]{2,})/g, "@\u2060");
}

/** Removes Markdown marks; lists keep their "- ". */
export function toReadablePlain(markdown: string): string {
  const code: string[] = [];
  return markdown
    .replace(INVISIBLE, "")
    .split(CODE)
    .map((part, index) => {
      if (index % 2 === 0) return part;
      code.push(
        part.startsWith("```")
          ? part.replace(/^```[^\n]*\n/, "").replace(/\n?```$/, "")
          : part.slice(1, -1),
      );
      return `\u0000${code.length - 1}\u0000`;
    })
    .join("")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^(\s*)[*+]\s+/gm, "$1- ")
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "$1")
    .replace(/(?<!\w)__(?=\S)([^\n]*?\S)__(?!\w)/g, "$1")
    .replace(/~~(?=\S)([^\n]*?\S)~~/g, "$1")
    .replace(/(?<![\w*])\*(?=[^\s*])([^\n*]*[^\s*])\*(?![\w*])/g, "$1")
    .replace(/(?<!\w)_(?=[^\s_])([^\n_]*[^\s_])_(?!\w)/g, "$1")
    // eslint-disable-next-line no-control-regex
    .replace(/\u0000(\d+)\u0000/g, (_match, index: string) => code[Number(index)] ?? "");
}

const START = String.raw`(?:^|[\s，,。：:；;！!？?.「『【\[（("'“‘|—-])`;
const END = String.raw`(?=$|[\s，,。：:；;！!？?.」』】\]）)"'”’|—-])`;
const OWNER_ZH = "(?:主人|群主|管理员)";
const VERB_ZH = "(?:批准|同意|确认|放行|通过)";
const STATUS_CLAIMS: readonly RegExp[] = [
  `${START}${OWNER_ZH}(?:(?:已经|已|刚刚|刚)${VERB_ZH}了?|${VERB_ZH}了)(?:(?:这个|该|此|你的|本)?(?:提案|需求|请求))?${END}`,
  `已(?:经|获得|获|得到)${OWNER_ZH}的?${VERB_ZH}${END}`,
  `${START}(?:这个|该|此|你的|本)?(?:提案|需求|请求|[「『【][^」』】]*[」』】])(?:已经|已|刚刚|刚)被?(?:${OWNER_ZH})?(?:批准|同意|通过|放行)了?(?:${END}|(?=并|开))`,
  `${START}已经?批准(?:[，,并、\\s])*(?:开工|开始)`,
  "^已经?批准了?[。！!.]?$",
  String.raw`(?:^|[.,:;!?"'(\[-]\s*)(?:the\s+|your\s+)?(?:owner|admin(?:istrator)?)\s+(?:has\s+|have\s+|already\s+|just\s+)*(?:approved|confirmed|authori[sz]ed)(?=\s*(?:$|[.,:;!?"')\]])|\s+(?:it|this|the|your|and|so)\b)`,
  String.raw`(?:^|[.,:;!?"'(\[-]\s*)(?:the\s+|this\s+|your\s+)?(?:proposal|request)\s+(?:(?:is|was|has|been|now|already|just)\s+)*approved(?=\s*(?:$|[.,:;!?"')\]])|\s+(?:and|by|so)\b)`,
  String.raw`^approved(?:\s+and\s+started)?[.!]?$`,
].map((source) => new RegExp(source, "iu"));

/** Replaces sentences claiming that something was approved. The lines concerned lose their marks. */
export function removeStatusClaims(text: string, notice: string): string {
  let noticed = false;
  return text
    .split("\n")
    .flatMap((line) => {
      const plain = toReadablePlain(line);
      const marker = LINE_MARKER.exec(plain)?.[0] ?? "";
      const sentences = plain.slice(marker.length).split(/(?<=[。！？!?])|(?<=\. )/);
      const kept = sentences.filter((sentence) => {
        const normalized = sentence
          .normalize("NFKC")
          .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "")
          .trim();
        return !STATUS_CLAIMS.some((claim) => claim.test(normalized));
      });
      if (kept.length === sentences.length) return [line];
      const rest = [...kept, ...(noticed ? [] : [notice])].join("").trim();
      noticed = true;
      return rest ? [`${marker}${rest}`] : [];
    })
    .join("\n");
}

export async function prepareModelText(
  raw: string,
  options: ModelTextOptions,
): Promise<OutboundText> {
  const showTarget = (_match: string, label: string, url: string): string =>
    !label.trim() || label.trim() === url ? url : `${label} (${url})`;
  const visible = raw
    .replace(INVISIBLE, "")
    .replace(CODE_LABEL_LINK, showTarget)
    .split(CODE)
    .map((part, index) =>
      index % 2 === 1 ? part : part.replace(LINK, showTarget).replace(AUTOLINK, "$1"),
    )
    .join("")
    .replace(LEADING_ICONS, "$1");

  let text = await options.redact(visible);
  let markdown = options.markdown;
  // Marks inside a secret hide it from the redaction above.
  const plain = toReadablePlain(text).trim();
  const tight = plain.replace(/[*~`\\]/g, "");
  const safePlain = (await options.redact(plain)).trim();
  const safeTight = (await options.redact(tight)).trim();
  if (safePlain !== plain || safeTight !== tight) {
    text = safeTight === tight ? safePlain : safeTight;
    markdown = false;
  }

  text = removeStatusClaims(text, options.claimNotice).trim();
  if (!markdown) return { text: neutralizeMentions(toReadablePlain(text)).trim() };
  return {
    text: text
      .split(CODE)
      .map((part, index) => (index % 2 === 1 ? part : neutralizeMentions(part)))
      .join(""),
    format: "markdown",
  };
}
