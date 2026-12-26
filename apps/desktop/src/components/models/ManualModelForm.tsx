import type { ModelInfo } from "@mira/runtime-api";
import { ChevronRight, Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { Button } from "../ui/button.tsx";
import { Select } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";

export interface ManualModelFormProps {
  readonly apiOptions: readonly string[];
  readonly busy: boolean;
  readonly onAddModel: (model: ModelInfo) => Promise<void>;
}

const INPUT_CLASS = "ui-input h-7 w-full px-2.5 text-[12px]";

export function ManualModelForm({
  apiOptions,
  busy,
  onAddModel,
}: ManualModelFormProps) {
  const { t } = useTranslation();
  const [modelId, setModelId] = useState("");
  const [modelName, setModelName] = useState("");
  const [api, setApi] = useState("");
  const [contextWindow, setContextWindow] = useState("");
  const [supportsThinking, setSupportsThinking] = useState(false);
  const [supportsTools, setSupportsTools] = useState(true);
  const [expanded, setExpanded] = useState(false);

  const handleAdd = async () => {
    const trimmedId = modelId.trim();
    if (!trimmedId) return;

    const parsedCtx = Number(contextWindow.trim());
    const model: ModelInfo = {
      id: trimmedId,
      name: modelName.trim() || trimmedId,
      ...(api ? { api } : {}),
      ...(Number.isFinite(parsedCtx) && parsedCtx > 0
        ? { contextWindow: Math.round(parsedCtx) }
        : {}),
      ...(expanded || supportsThinking ? { supportsThinking } : {}),
      ...(expanded ? { supportsTools } : {}),
    };

    await onAddModel(model);
    setModelId("");
    setModelName("");
    setApi("");
    setContextWindow("");
    setSupportsThinking(false);
    setSupportsTools(true);
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <input
          value={modelId}
          onChange={(e) => setModelId(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleAdd();
            }
          }}
          placeholder={t("models.manualModelIdPlaceholder")}
          aria-label={t("models.manualModelIdPlaceholder")}
          className={cn(INPUT_CLASS, "flex-1")}
        />
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="h-7 gap-1 px-2 text-[11.5px] [&_svg]:size-3"
        >
          <ChevronRight
            className={cn(
              "size-3 transition-transform duration-[160ms] ease-[var(--ease)]",
              expanded && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          {t("models.manualModelOptions")}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || !modelId.trim()}
          onClick={() => void handleAdd()}
          className="h-7 gap-1 px-2.5 text-[11.5px] [&_svg]:size-3"
        >
          <Plus className="size-3" strokeWidth={1.5} />
          {t("models.addModel")}
        </Button>
      </div>

      <div className="ui-disclosure" data-open={expanded}>
        <div className="ui-disclosure-inner">
          <div className="space-y-2.5 border-t border-[var(--border)] pt-2.5 pb-1">
            <div className="grid grid-cols-3 gap-2">
              <label className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                <span>{t("models.modelDisplayName")}</span>
                <input
                  tabIndex={expanded ? 0 : -1}
                  value={modelName}
                  onChange={(e) => setModelName(e.target.value)}
                  placeholder={t("models.optional")}
                  className={INPUT_CLASS}
                />
              </label>
              <div className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                <span>{t("models.protocol")}</span>
                <Select
                  aria-label={t("models.protocol")}
                  size="sm"
                  align="start"
                  disabled={!expanded}
                  value={api}
                  options={[
                    { value: "", label: t("models.inheritProviderApi") },
                    ...apiOptions.map((option) => ({
                      value: option,
                      label: option,
                    })),
                  ]}
                  onValueChange={setApi}
                  className="w-full"
                />
              </div>
              <label className="space-y-1 text-[11.5px] text-[var(--fg-muted)]">
                <span>{t("models.contextWindow")}</span>
                <input
                  type="number"
                  min={0}
                  step={1024}
                  tabIndex={expanded ? 0 : -1}
                  value={contextWindow}
                  onChange={(e) => setContextWindow(e.target.value)}
                  placeholder={t("models.contextWindowPlaceholder")}
                  className={cn(INPUT_CLASS, "tabular-nums")}
                />
              </label>
            </div>
            <div className="flex items-center gap-5 pt-0.5">
              <label className="inline-flex items-center gap-2 text-[11.5px] text-[var(--fg-muted)]">
                <Switch
                  size="sm"
                  disabled={!expanded}
                  checked={supportsThinking}
                  onCheckedChange={setSupportsThinking}
                  aria-label={t("modelPicker.thinking")}
                />
                <span>{t("modelPicker.thinking")}</span>
              </label>
              <label className="inline-flex items-center gap-2 text-[11.5px] text-[var(--fg-muted)]">
                <Switch
                  size="sm"
                  disabled={!expanded}
                  checked={supportsTools}
                  onCheckedChange={setSupportsTools}
                  aria-label={t("modelPicker.tools")}
                />
                <span>{t("modelPicker.tools")}</span>
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
