import type { TFunction } from "i18next";
import type { InboxDeliveryItemMeta } from "../store/session/types.ts";
import { stripTruncationNote } from "./report-json.ts";
import { stripAnsi } from "./tool-display.ts";

const JOB_KEY = "stream.inboxReport.job";

export interface JobReport {
  /** Name given to the job, or a generic one instead of an internal id like `bg_1`. */
  readonly title: string;
  /** What happened, as a sentence. */
  readonly headline: string;
  /** One line for the collapsed row: the most telling output, or the headline without any. */
  readonly preview: string;
  readonly command?: string;
  /** Plain-text output; for a keyword match, the matching line. */
  readonly output: string;
}

/** Splits the text Core writes for the model: "Command: `...`", a blank line, then the output. */
function splitJobBody(
  body: string,
  command: string | undefined,
): { readonly command?: string; readonly output: string } {
  const prefix = command === undefined ? undefined : `Command: \`${command}\`\n\n`;
  if (prefix && body.startsWith(prefix)) return { command, output: body.slice(prefix.length) };
  // Records stored without the command, or whose long command was cut.
  const match = /^Command: `([\s\S]*?)`\n\n([\s\S]*)$/.exec(body);
  const found = command ?? match?.[1];
  // Without the closing backtick, all that is left of the body is part of the command.
  const output = match?.[2] ?? (body.startsWith("Command: `") ? "" : body);
  return { ...(found ? { command: found } : {}), output };
}

function jobHeadline(item: InboxDeliveryItemMeta, exitCode: number | undefined, t: TFunction) {
  if (item.kind === "job.notify") return t(`${JOB_KEY}.matched`);
  switch (item.status) {
    case "error":
      return exitCode === undefined || exitCode < 0
        ? t(`${JOB_KEY}.failed`)
        : t(`${JOB_KEY}.failedWithCode`, { code: exitCode });
    case "killed":
      return t(`${JOB_KEY}.killed`);
    default:
      return t(`${JOB_KEY}.finished`);
  }
}

/** Readable form of a background command report; undefined for every other kind of item. */
export function resolveJobReport(
  item: InboxDeliveryItemMeta | undefined,
  t: TFunction,
): JobReport | undefined {
  if (item?.kind !== "job.finished" && item?.kind !== "job.notify") return undefined;
  const parts = splitJobBody(stripTruncationNote(item.body ?? "").text, item.job?.command);
  const plain = stripAnsi(parts.output).trimEnd();
  const output = plain.trim() === "(no output)" ? "" : plain;
  const titleCode = /, exit (-?\d+)\)$/.exec(item.title)?.[1];
  const exitCode = item.job?.exitCode ?? (titleCode === undefined ? undefined : Number(titleCode));
  const headline = jobHeadline(item, exitCode, t);
  // The end of the output says how it went; the start is usually setup.
  const lastLine = output.slice(output.lastIndexOf("\n") + 1).trim();
  const failed = item.kind === "job.finished" && item.status !== "done";
  return {
    title: item.name && item.name !== item.sourceId ? item.name : t(`${JOB_KEY}.unnamed`),
    headline,
    preview: (failed && lastLine ? `${headline} · ${lastLine}` : lastLine || headline).slice(0, 140),
    ...(parts.command ? { command: parts.command } : {}),
    output,
  };
}
