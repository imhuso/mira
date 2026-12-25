import { useTranslation } from "react-i18next";
import { Select } from "../ui/select.tsx";
import { usePrivacyConfirm } from "./PrivacyConfirm.tsx";
import { PrivacyDialog } from "./PrivacyDialogRow.tsx";
import { isLooserAction, PRIVACY_ACTIONS, type PrivacyKind } from "./privacy-policy.ts";

interface Props {
  readonly title: string;
  readonly kinds: readonly PrivacyKind[];
  readonly kindLabels: ReadonlyMap<string, string>;
  readonly editable: boolean;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onChange: (kind: string, action: string) => void;
}

/** What happens to each kind of sensitive content in one category. */
export function PrivacyKindsDialog({
  title,
  kinds,
  kindLabels,
  editable,
  open,
  onClose,
  onChange,
}: Props) {
  const { t } = useTranslation();
  const { apply, dialog } = usePrivacyConfirm();
  return (
    <PrivacyDialog title={title} fit open={open} onClose={onClose}>
      <ul className="min-h-0 flex-1 overflow-y-auto">
        {kinds.map((kind) => {
          const label = kindLabels.get(kind.kind) ?? kind.kind;
          return (
            <li
              key={kind.kind}
              className="flex items-center justify-between gap-4 border-t border-[var(--border)] px-4 py-2 first:border-t-0"
            >
              <span className="min-w-0 text-[12.5px] text-[var(--fg)]">{label}</span>
              {editable ? (
                <Select
                  size="sm"
                  className="w-[104px]"
                  aria-label={label}
                  value={kind.action}
                  options={PRIVACY_ACTIONS.map((value) => ({
                    value,
                    label: t(`settings.privacy.actions.${value}`),
                  }))}
                  onValueChange={(action) =>
                    apply(
                      isLooserAction(kind.action, action),
                      t("settings.privacy.confirm.kind", {
                        name: label,
                        value: t(`settings.privacy.actions.${action}`),
                      }),
                      () => onChange(kind.kind, action),
                    )
                  }
                />
              ) : (
                <span className="text-[12px] text-[var(--fg-muted)]">
                  {t(`settings.privacy.actions.${kind.action}`)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {dialog}
    </PrivacyDialog>
  );
}
