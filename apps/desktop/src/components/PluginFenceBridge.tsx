import type { PluginAction } from "@mira/ui-api";
import { Suspense, lazy, memo, useEffect } from "react";
import { navigateToTarget } from "../lib/app-navigator.ts";
import { registerFenceRenderer } from "../lib/content-render-registry.ts";
import { openExternalUrl } from "../lib/project-actions.ts";
import {
  buildFenceCacheKey,
  useContentRenderStore,
} from "../store/content-render-store.ts";
import { usePluginAppsStore } from "../store/plugin-apps-store.ts";

// Lazily load PluginDeclarativeBlocks so importing installPluginContentFenceBridge()
// from App.tsx does not eagerly pull MarkdownContent, react-markdown, diff-parser,
// and CodeMirror into the initial cold-start entry chunk.
const LazyPluginDeclarativeBlocks = lazy(() =>
  import("./plugin-page/PluginDeclarativeBlocks.tsx").then((m) => ({
    default: m.PluginDeclarativeBlocks,
  })),
);

const PluginFenceCard = memo(function PluginFenceCard({
  lang,
  code,
  workspaceCwd,
  activeSessionId,
}: {
  readonly lang: string;
  readonly code: string;
  readonly workspaceCwd?: string;
  readonly activeSessionId?: string;
}) {
  const cacheKey = buildFenceCacheKey(lang, code, workspaceCwd);
  const cached = useContentRenderStore((s) => s.fenceCache[cacheKey]);

  useEffect(() => {
    if (cached !== undefined) return;
    void useContentRenderStore.getState().renderFence(lang, code, {
      ...(workspaceCwd ? { workspaceCwd } : {}),
      ...(activeSessionId ? { activeSessionId } : {}),
    });
  }, [activeSessionId, cached, code, lang, workspaceCwd]);

  if (!cached) {
    return (
      <div className="my-2.5 overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)] px-3.5 py-2.5">
        <pre className="overflow-x-auto font-mono text-[12.5px] leading-[19px] text-[var(--fg)]">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  const handleAction = (
    action: PluginAction,
    extraPayload?: Record<string, unknown>,
  ) => {
    const url =
      typeof action.payload?.url === "string" ? action.payload.url : undefined;
    if (url) {
      void openExternalUrl(url);
      return;
    }
    const pages = usePluginAppsStore.getState().pages;
    const ownerPage = pages.find((p) => p.pluginId === cached.pluginId);
    if (ownerPage) {
      void usePluginAppsStore
        .getState()
        .invokeAction(ownerPage.id, action.id, {
          ...(action.payload ?? {}),
          ...(extraPayload ?? {}),
        })
        .then((res) => {
          if (res?.navigate) {
            void navigateToTarget(res.navigate);
          }
        });
    }
  };

  // Render declarative blocks directly without wrapping another bordered box around them (No Box-in-Box).
  return (
    <div className="my-2.5">
      <Suspense fallback={null}>
        <LazyPluginDeclarativeBlocks
          blocks={cached.blocks}
          pageId={cached.pluginId}
          compact
          workspaceCwd={workspaceCwd}
          actionBusyKey={null}
          onTriggerAction={(action) => handleAction(action)}
          onSubmitForm={(actionId, values) =>
            handleAction({ id: actionId, label: actionId }, values)
          }
        />
      </Suspense>
    </div>
  );
});

let pluginFenceBridgeInstalled = false;

/**
 * Registers the `ui.content` custom fence renderer into `ContentRenderRegistry`.
 * Kept in its own leaf module (imported once by `App.tsx`) so `MarkdownContent`
 * never imports `PluginDeclarativeBlocks` directly (preserving zero circular deps).
 */
export function installPluginContentFenceBridge(): void {
  if (pluginFenceBridgeInstalled) return;
  pluginFenceBridgeInstalled = true;

  registerFenceRenderer({
    id: "plugin:ui-content-fences",
    order: 60,
    render(ctx) {
      if (ctx.streaming || !ctx.lang) return null;
      const descriptors = useContentRenderStore.getState().descriptors;
      const hasFence = descriptors.some((d) =>
        d.fences.some((f) => f.lang === ctx.lang),
      );
      if (!hasFence) return null;
      return (
        <PluginFenceCard
          lang={ctx.lang}
          code={ctx.code}
          workspaceCwd={ctx.workspaceCwd}
          activeSessionId={ctx.activeSessionId}
        />
      );
    },
  });
}
