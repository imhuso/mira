import type { ModifierKeyEventLike } from "../../lib/session-links.ts";

export interface TopbarPluginPageItem {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
}

export interface TopbarActionOptions {
  readonly toggleIfActive?: boolean;
}

export interface TopbarControlsProps {
  readonly isSecretarySession: boolean;
  /** Saved session the header is about; `null` for a draft or the secretary. */
  readonly sessionId: string | null;
  /** Saved session whose stream is on screen (may be a sub-session). */
  readonly streamSessionId: string | null;
  readonly noteEditing: boolean;
  readonly onNoteEditingChange: (editing: boolean) => void;
  readonly openInTarget: {
    readonly path: string;
    readonly isWorktree: boolean;
    readonly branch?: string | undefined;
  } | null;
  readonly issuesAvailable: boolean;
  readonly issuesActive: boolean;
  readonly onIssuesAction: (
    event: ModifierKeyEventLike | null,
    options?: TopbarActionOptions,
  ) => void;
  readonly pluginPages: readonly TopbarPluginPageItem[];
  readonly activePluginPageId: string | null;
  readonly inspectorOpen: boolean;
  readonly onPluginPageAction: (
    pageId: string,
    event: ModifierKeyEventLike | null,
    options?: TopbarActionOptions,
  ) => void;
}
