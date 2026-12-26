import cursorSvg from "@lobehub/icons-static-svg/icons/cursor.svg?raw";
import githubSvg from "@lobehub/icons-static-svg/icons/github.svg?raw";
import traeSvg from "@lobehub/icons-static-svg/icons/trae.svg?raw";
import windsurfSvg from "@lobehub/icons-static-svg/icons/windsurf.svg?raw";
import type { OpenInCategory, OpenInTargetInfo } from "@mira/ui-api";
import type { TFunction } from "i18next";
import {
  Code2,
  Columns2,
  FolderOpen,
  GitBranch,
  GitFork,
  Hammer,
  Terminal,
} from "lucide-react";
import { cn } from "../../lib/cn.ts";
import { useOpenInStore } from "../../store/open-in-store.ts";

export type OpenInTargetKind = "project" | "worktree" | "file";

function sanitizeSvg(raw: string): string {
  return raw
    .replace(/<title>.*?<\/title>/gi, "")
    .replace(/\bwidth="[^"]*"/gi, 'width="100%"')
    .replace(/\bheight="[^"]*"/gi, 'height="100%"');
}

const RAW_BRAND_SVGS: Readonly<Record<string, string>> = {
  cursor: sanitizeSvg(cursorSvg),
  windsurf: sanitizeSvg(windsurfSvg),
  trae: sanitizeSvg(traeSvg),
  "github-desktop": sanitizeSvg(githubSvg),
};

const JETBRAINS_MONOGRAMS: Readonly<Record<string, string>> = {
  intellij: "IJ",
  webstorm: "WS",
  goland: "GO",
  pycharm: "PY",
  rustrover: "RR",
  phpstorm: "PS",
  clion: "CL",
  rider: "RD",
  fleet: "FL",
  "android-studio": "AS",
};

export const OPEN_IN_CATEGORY_ORDER: readonly OpenInCategory[] = [
  "editor",
  "terminal",
  "file-manager",
  "git",
];

/**
 * Resolves a possibly workspace-relative path against `cwd` while preserving
 * absolute POSIX/Windows paths and `~/` home shorthand.
 */
export function resolveOpenInTargetPath(
  rawPath: string,
  cwd?: string,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("/") ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed)
  ) {
    return trimmed;
  }
  const base = cwd?.trim();
  if (!base || base === ".") {
    return trimmed;
  }
  return `${base.replace(/\/+$/, "")}/${trimmed.replace(/^\.?\//, "")}`;
}

export function filterTargetsForKind(
  targets: readonly OpenInTargetInfo[],
  kind: OpenInTargetKind,
): readonly OpenInTargetInfo[] {
  if (kind !== "file") {
    return targets;
  }
  const filtered = targets.filter((t) => t.category !== "git");
  return filtered.length > 0 ? filtered : targets;
}

export function getOpenInTargetLabel(
  target: Pick<OpenInTargetInfo, "id" | "label" | "builtinKey">,
  t: TFunction,
): string {
  switch (target.builtinKey) {
    case "finder":
      return t("openIn.apps.finder");
    case "terminal":
      return t("openIn.apps.terminal");
    case "explorer":
      return t("openIn.apps.explorer");
    case "files":
      return t("openIn.apps.files");
    default:
      return target.label;
  }
}

export function getOpenInCategoryLabel(
  category: OpenInCategory,
  t: TFunction,
): string {
  switch (category) {
    case "editor":
      return t("openIn.categories.editor");
    case "terminal":
      return t("openIn.categories.terminal");
    case "file-manager":
      return t("openIn.categories.fileManager");
    case "git":
      return t("openIn.categories.git");
  }
}

export function groupOpenInTargets(
  targets: readonly OpenInTargetInfo[],
  kind: OpenInTargetKind = "project",
): readonly {
  readonly category: OpenInCategory;
  readonly items: readonly OpenInTargetInfo[];
}[] {
  const effective = filterTargetsForKind(targets, kind);
  const buckets = new Map<OpenInCategory, OpenInTargetInfo[]>();
  for (const cat of OPEN_IN_CATEGORY_ORDER) {
    buckets.set(cat, []);
  }
  for (const item of effective) {
    const arr = buckets.get(item.category);
    if (arr) {
      arr.push(item);
    }
  }
  return OPEN_IN_CATEGORY_ORDER.map((category) => ({
    category,
    items: buckets.get(category) ?? [],
  })).filter((g) => g.items.length > 0);
}

export interface OpenInAppIconProps {
  readonly appId: string;
  readonly category?: OpenInCategory | undefined;
  readonly iconDataUrl?: string | undefined;
  readonly className?: string | undefined;
}

export function OpenInAppIcon({
  appId,
  category,
  iconDataUrl,
  className,
}: OpenInAppIconProps) {
  const storeIconUrl = useOpenInStore((s) =>
    iconDataUrl
      ? undefined
      : s.targets.find((item) => item.id === appId)?.iconDataUrl,
  );
  const resolvedIconUrl = iconDataUrl ?? storeIconUrl;

  if (resolvedIconUrl) {
    return (
      <img
        src={resolvedIconUrl}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={cn(
          "size-4 shrink-0 rounded-[3.5px] object-contain select-none",
          className,
        )}
      />
    );
  }

  const cls = cn("size-3.5 shrink-0", className);
  const rawBrand = RAW_BRAND_SVGS[appId];
  if (rawBrand) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex items-center justify-center [&_svg]:size-full [&_svg]:fill-current",
          cls,
        )}
        dangerouslySetInnerHTML={{ __html: rawBrand }}
      />
    );
  }

  if (
    appId === "vscode" ||
    appId === "vscode-insiders" ||
    appId === "vscodium"
  ) {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.65}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cls}
      >
        <path d="M16.5 3.2 7.2 12l9.3 8.8 4-2V5.2l-4-2Z" />
        <path d="M16.5 8.2 5.4 17.6 3.5 16l13-11.2" />
        <path d="M16.5 15.8 5.4 6.4 3.5 8l13 11.2" />
      </svg>
    );
  }

  if (appId === "zed") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cls}
      >
        <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
        <path d="M8.5 8.5h7l-7 7h7" />
      </svg>
    );
  }

  const jbMonogram = JETBRAINS_MONOGRAMS[appId];
  if (jbMonogram) {
    return (
      <svg aria-hidden="true" viewBox="0 0 24 24" className={cls}>
        <rect
          x="2.5"
          y="2.5"
          width="19"
          height="19"
          rx="4"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
        />
        <text
          x="6"
          y="12.5"
          fill="currentColor"
          fontSize="7.5"
          fontWeight="700"
          fontFamily="ui-monospace, SFMono-Regular, monospace"
        >
          {jbMonogram}
        </text>
        <line
          x1="6.5"
          y1="17.2"
          x2="13.5"
          y2="17.2"
          stroke="currentColor"
          strokeWidth={1.7}
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (appId === "xcode") {
    return <Hammer className={cls} strokeWidth={1.5} />;
  }

  if (appId === "ghostty") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cls}
      >
        <path d="M6 19.5V11a6 6 0 0 1 12 0v8.5l-2-1.6-2 1.6-2-1.6-2 1.6-2-1.6-2 1.6Z" />
        <circle cx="10" cy="11" r="1" fill="currentColor" stroke="none" />
        <circle cx="14" cy="11" r="1" fill="currentColor" stroke="none" />
      </svg>
    );
  }

  if (appId === "iterm2") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cls}
      >
        <rect x="3" y="4" width="18" height="16" rx="3.5" />
        <path d="M8 9.5v5" />
        <path d="M9.8 10.5c0-.8-.8-1.2-1.8-1.2s-1.8.4-1.8 1.1c0 1.4 3.6.7 3.6 2.2 0 .7-.8 1.2-1.8 1.2s-1.8-.4-1.8-1.2" />
        <path d="M12.5 14.5h4" />
      </svg>
    );
  }

  if (appId === "finder") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cls}
      >
        <rect x="3.5" y="3.5" width="17" height="17" rx="4" />
        <path d="M12.5 3.8c-1 4-1.3 6.5-1.3 8.7h2.3c-.2 2.7-.6 5.2-1.2 7.7" />
        <circle cx="8.3" cy="9.8" r="0.9" fill="currentColor" stroke="none" />
        <circle cx="15.8" cy="9.8" r="0.9" fill="currentColor" stroke="none" />
        <path d="M8.2 14.6c1.1 1.2 2.4 1.8 3.8 1.8s2.7-.6 3.8-1.8" />
      </svg>
    );
  }

  if (appId === "qspace" || appId === "forklift" || appId === "path-finder") {
    return <Columns2 className={cls} strokeWidth={1.5} />;
  }

  if (
    category === "terminal" ||
    appId === "terminal" ||
    appId === "warp" ||
    appId === "wezterm" ||
    appId === "alacritty" ||
    appId === "kitty" ||
    appId === "cmux" ||
    appId === "hyper" ||
    appId === "tabby"
  ) {
    return <Terminal className={cls} strokeWidth={1.5} />;
  }

  if (
    category === "file-manager" ||
    appId === "explorer" ||
    appId === "files"
  ) {
    return <FolderOpen className={cls} strokeWidth={1.5} />;
  }

  if (appId === "fork") {
    return <GitFork className={cls} strokeWidth={1.5} />;
  }

  if (category === "git") {
    return <GitBranch className={cls} strokeWidth={1.5} />;
  }

  return <Code2 className={cls} strokeWidth={1.5} />;
}
