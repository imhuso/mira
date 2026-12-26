import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./i18n/index.ts";
import { App } from "./App.tsx";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { installBodyPointerEventsGuard } from "./lib/pointer-events-guard.ts";
import { initDesktopShell } from "./lib/shell/index.ts";
import "./index.css";

const BrowserPopoutWindow = lazy(() =>
  import("./components/browser/BrowserPopoutWindow.tsx").then((m) => ({
    default: m.BrowserPopoutWindow,
  })),
);

initDesktopShell();
installBodyPointerEventsGuard();

const isBrowserPopout =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("popout") === "browser";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <ErrorBoundary>
        {isBrowserPopout ? (
          <Suspense fallback={null}>
            <BrowserPopoutWindow />
          </Suspense>
        ) : (
          <App />
        )}
      </ErrorBoundary>
    </StrictMode>,
  );
}
