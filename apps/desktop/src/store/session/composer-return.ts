import type { UserAttachment } from "@mira/runtime-api";
import {
  draftScopeFor,
  readDraft,
  saveComposerDraft,
  toComposerAttachments,
  updateDraft,
} from "../../lib/composer-drafts.ts";
import { requestComposerDraft } from "../../lib/composer-focus.ts";

interface ReturnedMessage {
  readonly text: string;
  readonly attachments?: readonly UserAttachment[];
}

/**
 * Puts messages that will not be sent back in a session's composer, ahead of what is typed there.
 * A session that is no longer open gets them in its saved draft. `rewound` is the prompt a rollback
 * removed and goes first; the returned function takes it out again after an undo, unless it was edited.
 */
export function returnToComposer(
  sessionId: string,
  isActive: boolean,
  queue: readonly ReturnedMessage[],
  rewound?: ReturnedMessage,
): (isActive: boolean) => void {
  const scope = draftScopeFor(sessionId, "");
  const messages = rewound ? [rewound, ...queue] : queue;
  const texts = messages.map((m) => m.text).filter((text) => text.trim());
  const attachments = messages.flatMap((m) => m.attachments ?? []);
  if (texts.length > 0 || attachments.length > 0) {
    if (isActive) {
      requestComposerDraft(texts.join("\n\n"), attachments, { prepend: true });
    } else {
      const typed = readDraft(scope).text;
      saveComposerDraft(scope, [...texts, ...(typed.trim() ? [typed] : [])].join("\n\n"));
      updateDraft(scope, "attachments", (prev) => [...toComposerAttachments(attachments), ...prev]);
    }
  }
  return (stillActive) => {
    const draft = readDraft(scope);
    if (!rewound || !draft.text.startsWith(rewound.text)) return;
    const text = draft.text.slice(rewound.text.length).replace(/^\n+/, "");
    const paths = new Set((rewound.attachments ?? []).map((item) => item.path));
    const kept = draft.attachments.filter((item) => !paths.has(item.path));
    // The input card replaces its attachments with the ones requested, so they are put back after.
    if (stillActive) requestComposerDraft(text);
    else saveComposerDraft(scope, text);
    updateDraft(scope, "attachments", kept);
  };
}
