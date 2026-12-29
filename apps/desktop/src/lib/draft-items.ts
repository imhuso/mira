/** Shapes of the things collected in the composer before sending. */

export interface ComposerAttachmentItem {
  readonly id: string;
  readonly status: "saving" | "ready" | "error";
  readonly name: string;
  readonly path?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly previewUrl?: string;
  readonly error?: string;
}

export interface LineReviewComment {
  readonly id: string;
  readonly filePath: string;
  readonly lineNumber: number;
  readonly lineKind: "add" | "del" | "context";
  readonly lineContent: string;
  readonly comment: string;
}

export interface QuoteItem {
  readonly id: string;
  readonly text: string;
}

export interface ReferencedSessionChip {
  readonly sessionId: string;
  readonly title: string;
}
