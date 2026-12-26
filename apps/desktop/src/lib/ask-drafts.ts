/** Unsubmitted answers of one pending ask form. */
export interface AskDraft {
  readonly stepIndex: number;
  readonly values: Readonly<Record<string, unknown>>;
  readonly customTexts: Readonly<Record<string, string>>;
}

/**
 * Drafts live outside the card because the same ask can be opened from the thread,
 * the inbox or a bottom sheet, and closing any of them unmounts the form.
 */
const drafts = new Map<string, AskDraft>();

export function readAskDraft(askId: string): AskDraft | undefined {
  return drafts.get(askId);
}

export function saveAskDraft(askId: string, draft: AskDraft): void {
  drafts.set(askId, draft);
}

export function clearAskDraft(askId: string): void {
  drafts.delete(askId);
}
