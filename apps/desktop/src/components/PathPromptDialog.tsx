import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { settlePathInput, usePathPromptStore } from "../lib/path-prompt.ts";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";

/** Path entry used where the device has no native picker (capability tiers). */
export function PathPromptDialog() {
  const { t } = useTranslation();
  const request = usePathPromptStore((s) => s.request);
  const [value, setValue] = useState("");
  const title = request ? t(request.titleKey) : "";

  useEffect(() => {
    if (request) setValue("");
  }, [request]);

  return (
    <Dialog
      open={request !== null}
      onClose={() => settlePathInput(null)}
      ariaLabel={title}
      size="sm"
    >
      <DialogHeader
        leading={
          <h3 className="truncate text-[14px] font-medium leading-5 text-[var(--fg)]">
            {title}
          </h3>
        }
      />
      <form
        className="flex flex-col"
        onSubmit={(e) => {
          e.preventDefault();
          settlePathInput(value);
        }}
      >
        <div className="flex flex-col gap-1.5 px-4 py-3.5">
          <Input
            mono
            autoFocus
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={value}
            placeholder="~/Workspace/project"
            onChange={(e) => setValue(e.target.value)}
            aria-label={title}
          />
          <p className="text-[12px] leading-[18px] text-[var(--fg-subtle)]">
            {t("pathPrompt.hostHint")}
          </p>
        </div>
        <DialogFooter className="justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => settlePathInput(null)}
          >
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={!value.trim()}>
            {t("common.confirm")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
