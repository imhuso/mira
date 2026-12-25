import { AlertCircle, RotateCw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import i18n from "i18next";
import { Button } from "./ui/button.tsx";

interface State {
  error: Error | null;
}

interface ErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallback?: ReactNode | ((error: Error) => ReactNode);
}

/** Last-resort boundary: a render error shows a recoverable screen (or custom fallback) instead of a blank window. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[mira] render error", error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback !== undefined) {
      return typeof this.props.fallback === "function"
        ? this.props.fallback(error)
        : this.props.fallback;
    }
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3.5 bg-[var(--bg)] px-6 text-center text-[var(--fg)]">
        <span className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--danger)]/20 bg-[var(--danger)]/10 text-[var(--danger)]">
          <AlertCircle className="size-4" strokeWidth={1.5} />
        </span>
        <h1 className="text-[18px] font-medium leading-6 tracking-[-0.018em]">
          {i18n.t("errorBoundary.title")}
        </h1>
        <pre className="max-h-48 max-w-[560px] overflow-auto whitespace-pre-wrap rounded-[12px] border border-[var(--border)] bg-[var(--code-bg)] px-3.5 py-2.5 text-left font-mono text-[12px] leading-5 text-[var(--fg-muted)]">
          {error.message}
        </pre>
        <Button variant="primary" size="sm" onClick={() => location.reload()}>
          <RotateCw className="size-3.5" strokeWidth={1.5} />
          {i18n.t("errorBoundary.reload")}
        </Button>
      </div>
    );
  }
}
