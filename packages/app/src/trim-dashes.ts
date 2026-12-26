const DASH = 45;

/** Removes leading and trailing dashes in linear time; `/-+$/` backtracks quadratically on long dash runs. */
export function trimDashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === DASH) start++;
  while (end > start && text.charCodeAt(end - 1) === DASH) end--;
  return text.slice(start, end);
}
