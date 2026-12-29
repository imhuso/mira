import type { UserAttachment } from "@mira/runtime-api";
import type { PromptDisplaySkill, UserPromptDisplay } from "@mira/ui-api";
import { Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { userStartPromptCopyText } from "../../lib/user-start-display.ts";
import { InlineRichText } from "../InlineRichText.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { MessageImageGallery } from "./MessageImageGallery.tsx";
import { StartDisclosure } from "./StartDisclosure.tsx";
import { StartCopyButton, StartFullPromptPanel } from "./StartFullPromptPanel.tsx";
import { START_CARD_CLASS, START_DETAILS_CLASS, StartIssueCard } from "./StartIssueCard.tsx";
import { StartSkillCapsules } from "./StartSkillCapsule.tsx";

const COLUMN_CLASS =
  "ml-auto flex w-full min-w-0 max-w-[92%] flex-col items-end gap-1.5 sm:max-w-[min(78%,600px)]";

/** Skill row and full-prompt view shown above the bubble of older start messages. */
export function LegacyStartLeading({
  messageId,
  skill,
  fullPrompt,
  cwd,
}: {
  readonly messageId: string;
  readonly skill: PromptDisplaySkill;
  readonly fullPrompt: string;
  readonly cwd?: string;
}) {
  return (
    <div className={COLUMN_CLASS}>
      <StartSkillCapsules skills={[skill]} cwd={cwd} />
      <StartFullPromptPanel messageId={messageId} fullPrompt={fullPrompt} />
    </div>
  );
}

export interface UserStartMessageProps {
  readonly messageId: string;
  readonly text: string;
  readonly display: UserPromptDisplay;
  readonly attachments?: readonly UserAttachment[];
  readonly cwd?: string;
  readonly textSizeClass: string;
  readonly supportsRewind?: boolean;
  readonly onRollback?: (
    userMessageId: string,
    options?: { readonly defaultRestoreFiles?: boolean },
  ) => unknown;
}

/** User message that started work: skills, issue cards, and the user's own note. */
export function UserStartMessage({
  messageId,
  text,
  display,
  attachments,
  cwd,
  textSizeClass,
  supportsRewind = true,
  onRollback,
}: UserStartMessageProps) {
  const { t } = useTranslation();
  const instructions = display.instructions?.trim() ?? "";
  const extraPrompt = display.extraPrompt?.trim() ?? "";
  const images = (attachments ?? []).filter((attachment) => attachment.type === "image");

  return (
    <div data-testid="user-start-message" className="group/user flex w-full flex-col items-end gap-1">
      {images.length > 0 && <MessageImageGallery attachments={images} cwd={cwd} />}
      <div className={COLUMN_CLASS}>
        {display.skills && <StartSkillCapsules skills={display.skills} cwd={cwd} />}

        {display.issues?.map((issue) => (
          <StartIssueCard key={issue.key} messageId={messageId} issue={issue} cwd={cwd} />
        ))}

        {instructions && (
          <section className={START_CARD_CLASS}>
            <p className="px-3.5 pt-2.5 text-[13px] leading-[19px] font-medium text-[var(--fg)]">
              {t("stream.startPrompt.instructions")}
            </p>
            <StartDisclosure
              id={`start-instructions:${messageId}`}
              showLabel={t("stream.startPrompt.showInstructions")}
              hideLabel={t("stream.startPrompt.hideInstructions")}
              triggerClassName="mx-2.5 mb-1 self-start px-1"
            >
              <div data-find-unit={`${messageId}:instructions`} className={START_DETAILS_CLASS}>
                <MarkdownContent
                  content={instructions}
                  cwd={cwd}
                  className="text-[12.5px] leading-[19px] text-[var(--fg)]"
                />
              </div>
            </StartDisclosure>
          </section>
        )}

        {extraPrompt && (
          <div
            data-testid="start-extra-prompt"
            data-find-unit={`${messageId}:extra`}
            className={`max-w-full rounded-[16px] bg-[var(--user-bubble)] px-3.5 py-2 leading-[1.55] break-words [overflow-wrap:anywhere] whitespace-pre-wrap text-[var(--fg)] select-text ${textSizeClass}`}
          >
            <InlineRichText text={extraPrompt} cwd={cwd} mode="prose" />
          </div>
        )}

        <StartFullPromptPanel messageId={messageId} fullPrompt={display.promptText ?? text} />
      </div>

      <div className="touch-reveal flex h-5 items-center justify-end gap-0.5 text-[11.5px] text-[var(--fg-subtle)] opacity-0 transition-opacity duration-[140ms] group-hover/user:opacity-100 focus-within:opacity-100 pointer-coarse:gap-5">
        <StartCopyButton text={userStartPromptCopyText({ text, display })} label={t("stream.copy")} />
        {onRollback && (
          <IconButton
            small
            label={supportsRewind ? t("stream.rollbackHere") : t("stream.rewindUnsupportedHint")}
            aria-disabled={!supportsRewind || undefined}
            className={supportsRewind ? "touch-target" : "touch-target cursor-not-allowed opacity-40"}
            onClick={() => {
              if (supportsRewind) void onRollback(messageId);
            }}
          >
            <Undo2 className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        )}
      </div>
    </div>
  );
}
