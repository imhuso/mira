import type { ContentEntityPreview, PluginTone } from "@mira/ui-api";
import { ArrowUpRight, Globe, Mail } from "lucide-react";
import {
  memo,
  useMemo,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  dispatchDeepLinkUri,
  resolveSettingsTabAlias,
} from "../lib/app-navigator.ts";
import { cn } from "../lib/cn.ts";
import { modKeyLabel } from "../lib/keybindings.ts";
import {
  formatCompactExternalUrl,
  isBareUrlOrRawLabel,
  type ParsedMiraInternalLink,
  type ResolvedPluginEntityMatch,
} from "../lib/content-render-registry.ts";
import { openExternalUrl } from "../lib/project-actions.ts";
import {
  getSessionPullRequestLinks,
  getSessionSourceBindings,
} from "../lib/session-links.ts";
import {
  buildEntityCacheKey,
  useContentRenderStore,
} from "../store/content-render-store.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";
import { formatCompactPath } from "../store/projects-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import {
  BadgePill,
  PluginAppIcon,
  toneBadgeClass,
} from "./plugin-page/plugin-page-primitives.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

function clampInlineText(raw: string, maxChars = 42): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function toneIconVar(tone?: PluginTone, mergedHint?: boolean): string {
  if (mergedHint) return "var(--tone-search)";
  switch (tone) {
    case "brand":
      return "var(--brand)";
    case "success":
      return "var(--success)";
    case "warning":
      return "var(--warning)";
    case "danger":
      return "var(--danger)";
    default:
      return "var(--fg-muted)";
  }
}

function chipSurfaceStyle(
  tone?: PluginTone,
  mergedHint?: boolean,
): CSSProperties | undefined {
  if (mergedHint) {
    return {
      "--entity-bg": "color-mix(in srgb, var(--tone-search) 9%, transparent)",
      "--entity-bg-hover":
        "color-mix(in srgb, var(--tone-search) 15%, transparent)",
    } as CSSProperties;
  }
  if (tone === "success") {
    return {
      "--entity-bg": "color-mix(in srgb, var(--success) 8.5%, transparent)",
      "--entity-bg-hover": "color-mix(in srgb, var(--success) 14%, transparent)",
    } as CSSProperties;
  }
  if (tone === "warning") {
    return {
      "--entity-bg": "color-mix(in srgb, var(--warning) 9%, transparent)",
      "--entity-bg-hover": "color-mix(in srgb, var(--warning) 15%, transparent)",
    } as CSSProperties;
  }
  if (tone === "brand") {
    return {
      "--entity-bg": "color-mix(in srgb, var(--brand) 8.5%, transparent)",
      "--entity-bg-hover": "color-mix(in srgb, var(--brand) 14.5%, transparent)",
    } as CSSProperties;
  }
  return undefined;
}

/**
 * Splits structured labels like `oven-sh/bun#1000`, `oven-sh/bun@9f8e7d6`, or
 * `oven-sh/bun v1.2.0` into a soft muted repo prefix + crisp identifier so
 * cross-repo chips read with effortless hierarchy instead of a dense string blob.
 */
function renderStructuredEntityLabel(rawLabel: string): ReactNode {
  const clamped = clampInlineText(rawLabel, 44);
  const hashMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(#\d+)$/.exec(clamped);
  if (hashMatch) {
    return (
      <span>
        <span className="font-normal text-[var(--fg-muted)]">
          {hashMatch[1]}
        </span>
        <span className="tabular-nums text-[var(--fg)]">{hashMatch[2]}</span>
      </span>
    );
  }
  const commitMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-fA-F]{7,12})$/.exec(
    clamped,
  );
  if (commitMatch) {
    return (
      <span>
        <span className="font-normal text-[var(--fg-muted)]">
          {commitMatch[1]}@
        </span>
        <span className="font-mono text-[0.92em] text-[var(--fg)]">
          {commitMatch[2]}
        </span>
      </span>
    );
  }
  if (/^[0-9a-fA-F]{7,12}$/.test(clamped)) {
    return <span className="font-mono text-[0.92em]">{clamped}</span>;
  }
  const spaceMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s+(.+)$/.exec(clamped);
  if (spaceMatch) {
    return (
      <span>
        <span className="font-normal text-[var(--fg-muted)]">
          {spaceMatch[1]}{" "}
        </span>
        <span className="text-[var(--fg)]">{spaceMatch[2]}</span>
      </span>
    );
  }
  return <span className="tabular-nums">{clamped}</span>;
}

function normalizeUrlForCompare(raw?: string): string {
  if (!raw) return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(?:www\.)?/, "")
    .replace(/\/+$/, "");
}

export const InlinePluginEntityChip = memo(function InlinePluginEntityChip({
  entity,
  workspaceCwd,
  activeSessionId,
}: {
  readonly entity: ResolvedPluginEntityMatch;
  readonly workspaceCwd?: string;
  readonly activeSessionId?: string;
}) {
  const { t } = useTranslation();
  const pluginPages = usePluginAppsStore((s) => s.pages);
  const activeSession = useSessionStore((s) => {
    const id = activeSessionId ?? s.activeSessionId;
    return id ? (s.sessionsById[id] ?? s.sessions.find((x) => x.id === id)) : undefined;
  });

  const cacheKey =
    entity.hasEntityResolver && entity.entityKey
      ? buildEntityCacheKey(entity.pluginId, entity.entityKey, workspaceCwd)
      : null;
  const cachedPreview = useContentRenderStore((s) =>
    cacheKey ? s.entityCache[cacheKey] : undefined,
  );

  // Instant synchronous enrichment from bound session PRs / Issue sources (zero async wait)
  const localBoundPreview = useMemo<
    (ContentEntityPreview & { readonly isMerged?: boolean }) | null
  >(() => {
    if (!activeSession) return null;
    const targetNorm = normalizeUrlForCompare(entity.href);
    for (const pr of getSessionPullRequestLinks(activeSession)) {
      const prNorm = normalizeUrlForCompare(pr.url);
      const keyMatch =
        entity.entityKey &&
        pr.repo &&
        entity.entityKey.toLowerCase() === `pr:${pr.repo.toLowerCase()}#${pr.number}`;
      if ((targetNorm && prNorm === targetNorm) || keyMatch) {
        const statusTone: PluginTone =
          pr.state === "open"
            ? "success"
            : pr.state === "merged"
              ? "brand"
              : "default";
        return {
          title: pr.title ?? `PR #${pr.number}`,
          subtitle: pr.repo ? `${pr.repo}#${pr.number}` : `#${pr.number}`,
          icon: pr.state === "merged" ? "git-merge" : "git-pull-request",
          statusLabel:
            pr.state === "merged"
              ? t("markdown.links.stateMerged")
              : pr.state === "draft"
                ? t("markdown.links.stateDraft")
                : pr.state === "closed"
                  ? t("markdown.links.stateClosed")
                  : t("markdown.links.stateOpen"),
          statusTone,
          url: pr.url,
          isMerged: pr.state === "merged",
        };
      }
    }
    for (const src of getSessionSourceBindings(activeSession)) {
      const srcNorm = normalizeUrlForCompare(src.url);
      const keyMatch =
        entity.entityKey &&
        src.repo &&
        src.number !== undefined &&
        entity.entityKey.toLowerCase() ===
          `issue:${src.repo.toLowerCase()}#${src.number}`;
      if ((targetNorm && srcNorm && srcNorm === targetNorm) || keyMatch) {
        const statusTone: PluginTone =
          src.workStatus === "done"
            ? "brand"
            : src.workStatus === "in_progress"
              ? "warning"
              : "success";
        return {
          title: src.title ?? src.label,
          subtitle:
            src.repo && src.number !== undefined
              ? `${src.repo}#${src.number}`
              : src.label,
          statusLabel:
            src.workStatus === "done"
              ? t("markdown.links.stateDone")
              : src.workStatus === "in_progress"
                ? t("markdown.links.stateInProgress")
                : t("markdown.links.stateOpen"),
          statusTone,
          ...(src.url ? { url: src.url } : {}),
        };
      }
    }
    return null;
  }, [activeSession, entity.entityKey, entity.href, t]);

  const preview = cachedPreview ?? localBoundPreview;
  const effectiveIcon = preview?.icon ?? entity.icon;
  const effectiveTone = preview?.statusTone ?? entity.tone;
  const isMerged = Boolean(
    localBoundPreview?.isMerged || effectiveIcon === "git-merge",
  );
  const iconColor = toneIconVar(effectiveTone, isMerged);

  const canOpenInternalDeepLink = useMemo(() => {
    const dl = preview?.deepLink ?? entity.deepLink;
    if (!dl) return null;
    const m = /^mira:\/\/page\/([^/?#]+)/i.exec(dl);
    if (!m?.[1]) return dl;
    const targetPageId = decodeURIComponent(m[1]);
    return pluginPages.some((p) => p.id === targetPageId) ? dl : null;
  }, [entity.deepLink, pluginPages, preview?.deepLink]);

  const handlePointerEnter = () => {
    if (entity.hasEntityResolver && entity.entityKey && cachedPreview === undefined) {
      void useContentRenderStore
        .getState()
        .resolveEntity(entity.pluginId, entity.entityKey, {
          ...(workspaceCwd ? { workspaceCwd } : {}),
          ...(activeSessionId ? { activeSessionId } : {}),
        });
    }
  };

  const handleClick = (e: MouseEvent) => {
    e.preventDefault();
    const externalHref = preview?.url ?? entity.href;
    if (canOpenInternalDeepLink && !e.metaKey && !e.ctrlKey) {
      void dispatchDeepLinkUri(canOpenInternalDeepLink, "ui");
      return;
    }
    if (externalHref) {
      if (externalHref.toLowerCase().startsWith("mira://")) {
        void dispatchDeepLinkUri(externalHref, "ui");
      } else {
        void openExternalUrl(externalHref);
      }
    } else if (canOpenInternalDeepLink) {
      void dispatchDeepLinkUri(canOpenInternalDeepLink, "ui");
    }
  };

  const tooltipBody = preview ? (
    <div className="max-w-[300px] space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-mono text-[11px] text-[var(--fg-subtle)]">
          {preview.subtitle ?? entity.primaryLabel}
        </span>
        {preview.statusLabel && (
          <span
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center rounded-[4px] px-1.5 text-[10.5px] font-medium leading-none",
              isMerged
                ? "bg-[color-mix(in_srgb,var(--tone-search)_12%,transparent)] text-[var(--tone-search)]"
                : toneBadgeClass(preview.statusTone ?? "default"),
            )}
          >
            {preview.statusLabel}
          </span>
        )}
      </div>
      <div className="line-clamp-2 text-[12px] font-medium leading-[17px] text-[var(--fg)]">
        {preview.title}
      </div>
      {preview.description && (
        <div className="line-clamp-2 text-[11px] leading-[15px] text-[var(--fg-muted)]">
          {preview.description}
        </div>
      )}
      {preview.badges && preview.badges.length > 0 && (
        <div className="flex flex-wrap gap-1 pt-0.5">
          {preview.badges.slice(0, 4).map((b, i) => (
            // eslint-disable-next-line react/no-array-index-key
            <BadgePill key={i} badge={b} />
          ))}
        </div>
      )}
      {canOpenInternalDeepLink && (preview?.url ?? entity.href) && (
        <div className="pt-0.5 text-[10.5px] text-[var(--fg-subtle)]">
          {t("markdown.links.openInMiraHint", { shortcut: modKeyLabel() })}
        </div>
      )}
    </div>
  ) : (
    entity.fallbackTooltip ?? entity.href ?? entity.primaryLabel
  );

  // When the author wrote custom prose anchor text (`[修复流式帧率 PR](url)`),
  // stay naturally inline in the prose sentence with a subtle semantic icon (never box it up).
  if (entity.presentation === "inline" || Boolean(entity.customProseLabel)) {
    return (
      <Tooltip content={tooltipBody} rich={Boolean(preview)} side="top">
        <a
          href={entity.href ?? canOpenInternalDeepLink ?? "#"}
          onPointerEnter={handlePointerEnter}
          onClick={handleClick}
          className="inline cursor-pointer"
        >
          <span
            style={{ color: iconColor }}
            className="mr-1 inline-flex translate-y-[1.5px]"
          >
            <PluginAppIcon name={effectiveIcon} className="size-[13px]" />
          </span>
          <span>{entity.customProseLabel ?? entity.primaryLabel}</span>
        </a>
      </Tooltip>
    );
  }

  return (
    <Tooltip content={tooltipBody} rich={Boolean(preview)} side="top">
      <a
        href={entity.href ?? canOpenInternalDeepLink ?? "#"}
        onPointerEnter={handlePointerEnter}
        onClick={handleClick}
        style={chipSurfaceStyle(effectiveTone, isMerged)}
        className="mira-entity-chip"
      >
        <span
          style={{ color: iconColor }}
          className="inline-flex shrink-0 translate-y-[1.5px] self-baseline"
        >
          <PluginAppIcon name={effectiveIcon} className="size-[12.5px]" />
        </span>
        {renderStructuredEntityLabel(entity.primaryLabel)}
      </a>
    </Tooltip>
  );
});

export const InlineMiraInternalChip = memo(function InlineMiraInternalChip({
  link,
  plainTextLabel,
  children,
}: {
  readonly link: ParsedMiraInternalLink;
  readonly plainTextLabel?: string;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation();
  const pluginPages = usePluginAppsStore((s) => s.pages);

  const meta = useMemo(() => {
    switch (link.kind) {
      case "page": {
        const pageId = link.segments[1] ?? "";
        const page = pluginPages.find((p) => p.id === pageId);
        const item = link.query.item;
        const baseTitle = page?.title || pageId || t("markdown.links.miraPage");
        const autoLabel = item ? `${baseTitle} #${item}` : baseTitle;
        return {
          icon: page?.icon ?? (pageId.startsWith("github") ? "github" : "puzzle"),
          autoLabel,
          tooltip: t("markdown.links.openInMiraTarget", { target: autoLabel }),
        };
      }
      case "settings": {
        const rawSection = link.segments[1];
        const tabKey = rawSection ? resolveSettingsTabAlias(rawSection) : undefined;
        const localizedSection = tabKey
          ? t(`settings.tabs.${tabKey}`, { defaultValue: rawSection })
          : undefined;
        const autoLabel = localizedSection
          ? `${t("markdown.links.miraSettings")} · ${localizedSection}`
          : t("markdown.links.miraSettings");
        return {
          icon: "settings",
          autoLabel,
          tooltip: t("markdown.links.openInMiraTarget", { target: autoLabel }),
        };
      }
      case "workspace": {
        const cwd = link.query.cwd ?? "";
        const autoLabel = cwd
          ? formatCompactPath(cwd, 28)
          : t("markdown.links.miraWorkspace");
        return {
          icon: "folder",
          autoLabel,
          tooltip: cwd || autoLabel,
        };
      }
      case "new": {
        const title = link.query.title?.trim();
        const autoLabel = title || t("markdown.links.miraNewSession");
        return {
          icon: "message-square-plus",
          autoLabel,
          tooltip: t("markdown.links.openInMiraTarget", { target: autoLabel }),
        };
      }
      case "plugin": {
        const pluginId = link.segments[1] ?? "";
        const isSettings = link.segments[2] === "settings";
        const autoLabel = isSettings
          ? `${pluginId} · ${t("markdown.links.miraSettings")}`
          : pluginId || t("markdown.links.miraPlugin");
        return {
          icon: pluginId === "github-issues" ? "github" : "puzzle",
          autoLabel,
          tooltip: t("markdown.links.openInMiraTarget", { target: autoLabel }),
        };
      }
      default: {
        const autoLabel = link.segments.join("/");
        return {
          icon: "link",
          autoLabel,
          tooltip: link.canonicalUri,
        };
      }
    }
  }, [link, pluginPages, t]);

  const trimmedPlain = plainTextLabel?.trim() ?? "";
  const isRawUriLabel =
    !trimmedPlain ||
    trimmedPlain.toLowerCase().startsWith("mira://") ||
    trimmedPlain.toLowerCase().startsWith("mira-dev://") ||
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/open\//i.test(
      trimmedPlain,
    );

  // Custom prose anchor text (`[快速新建验证会话](mira://...)`) stays inline in the sentence flow.
  if (!isRawUriLabel) {
    return (
      <Tooltip content={meta.tooltip} side="top">
        <a
          href={link.canonicalUri}
          onClick={(e) => {
            e.preventDefault();
            void dispatchDeepLinkUri(link.canonicalUri, "ui");
          }}
          className="inline cursor-pointer"
        >
          <span className="mr-1 inline-flex translate-y-[1.5px] text-[var(--brand)]">
            <PluginAppIcon name={meta.icon} className="size-[13px]" />
          </span>
          <span>{children}</span>
        </a>
      </Tooltip>
    );
  }

  return (
    <Tooltip content={meta.tooltip} side="top">
      <a
        href={link.canonicalUri}
        onClick={(e) => {
          e.preventDefault();
          void dispatchDeepLinkUri(link.canonicalUri, "ui");
        }}
        className="mira-internal-chip"
      >
        <span className="inline-flex shrink-0 translate-y-[1.5px] self-baseline">
          <PluginAppIcon name={meta.icon} className="size-[12.5px]" />
        </span>
        <span>{clampInlineText(meta.autoLabel, 38)}</span>
      </a>
    </Tooltip>
  );
});

export const InlineMailLink = memo(function InlineMailLink({
  href,
  plainTextLabel,
  children,
}: {
  readonly href: string;
  readonly plainTextLabel?: string;
  readonly children: ReactNode;
}) {
  const address = href.replace(/^mailto:/i, "").split("?")[0] ?? href;
  const isRaw = isBareUrlOrRawLabel(href, plainTextLabel);
  if (!isRaw) {
    return (
      <Tooltip content={address} side="top">
        <a
          href={href}
          onClick={(e) => {
            e.preventDefault();
            void openExternalUrl(href);
          }}
          className="inline cursor-pointer"
        >
          <Mail
            className="mr-1 inline size-[13px] translate-y-[-1px] text-[var(--fg-muted)]"
            strokeWidth={1.55}
          />
          <span>{children}</span>
        </a>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={address} side="top">
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          void openExternalUrl(href);
        }}
        className="mira-entity-chip"
      >
        <Mail
          className="size-[12.5px] shrink-0 translate-y-[1.5px] self-baseline text-[var(--fg-muted)]"
          strokeWidth={1.55}
        />
        <span>{clampInlineText(address, 36)}</span>
      </a>
    </Tooltip>
  );
});

export const InlineExternalLink = memo(function InlineExternalLink({
  href,
  plainTextLabel,
  children,
}: {
  readonly href: string;
  readonly plainTextLabel?: string;
  readonly children: ReactNode;
}) {
  const compact = useMemo(() => formatCompactExternalUrl(href), [href]);
  const isBare = isBareUrlOrRawLabel(href, plainTextLabel);

  if (isBare) {
    return (
      <Tooltip content={href} side="top">
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            e.preventDefault();
            void openExternalUrl(href);
          }}
          className="mira-entity-chip"
        >
          <Globe
            className="size-[12.5px] shrink-0 translate-y-[1.5px] self-baseline text-[var(--fg-muted)]"
            strokeWidth={1.55}
          />
          <span>
            <span>{compact.domain}</span>
            {compact.compactPath && (
              <span className="font-normal text-[var(--fg-muted)]">
                {compact.compactPath}
              </span>
            )}
          </span>
        </a>
      </Tooltip>
    );
  }

  return (
    <Tooltip content={href} side="top">
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          e.preventDefault();
          void openExternalUrl(href);
        }}
        className="inline cursor-pointer"
      >
        <span>{children}</span>
        <ArrowUpRight
          aria-hidden
          className="ml-0.5 inline size-3 shrink-0 align-[-1.5px] text-[var(--fg-subtle)]"
          strokeWidth={1.5}
        />
      </a>
    </Tooltip>
  );
});
