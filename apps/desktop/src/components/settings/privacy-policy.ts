// Contract types of the `privacy.*` commands and the rules for when a change needs confirmation.

export type PrivacyAction = "mask" | "warn" | "block" | "off";
export type PrivacyProviderMode = "auto" | "on" | "off";
export type PrivacyListName = "terms" | "allow";
export type PrivacyProviderReason =
  | "masked"
  | "disabled"
  | "provider-off"
  | "local"
  | "runtime-unsupported";

export interface PrivacyKind {
  readonly kind: string;
  readonly category: "secret" | "personal";
  readonly label: { readonly zh: string; readonly en: string };
  readonly action: PrivacyAction;
}

export interface PrivacyProvider {
  readonly id: string;
  readonly label: string;
  readonly mode: PrivacyProviderMode;
  readonly protected: boolean;
  readonly reason: PrivacyProviderReason;
}

export interface PrivacyStatus {
  readonly enabled: boolean;
  readonly secrets: boolean;
  readonly personal: boolean;
  readonly detectorReady: boolean;
  readonly kinds: readonly PrivacyKind[];
  readonly providers: readonly PrivacyProvider[];
  readonly terms: number;
  readonly allow: number;
}

export interface PrivacyModelState {
  readonly id: string;
  readonly name: string;
  /** Bytes a full download takes. */
  readonly size: number;
  readonly state: "missing" | "installing" | "ready" | "failed";
  /** Bytes still to download. */
  readonly totalBytes: number;
  readonly doneBytes: number;
  /** Model files already on this computer can be copied instead of downloaded. */
  readonly localCopy: boolean;
  readonly error?: string;
}

export interface PrivacyModelStatus {
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly selected: string;
  readonly models: readonly PrivacyModelState[];
}

export interface PrivacyPreview {
  readonly masked: string;
  readonly hits: readonly {
    readonly kind: string;
    readonly action: PrivacyAction;
    readonly start: number;
    readonly end: number;
  }[];
}

export interface PrivacyStatsBucket {
  readonly key: string;
  readonly count: number;
}

export interface PrivacyStats {
  readonly total: number;
  readonly byKind: readonly PrivacyStatsBucket[];
  readonly byProvider: readonly PrivacyStatsBucket[];
  readonly byProject: readonly PrivacyStatsBucket[];
  readonly byDay: readonly PrivacyStatsBucket[];
}

export interface PrivacyRecordValue {
  /** Stand-in the provider received. */
  readonly ref: string;
  readonly kind: string;
  readonly action: Exclude<PrivacyAction, "off">;
  readonly head: string;
  readonly length: number;
  readonly count: number;
  /** Whether Core still remembers the real value. */
  readonly known: boolean;
  readonly context?: string;
}

export interface PrivacyRecord {
  readonly id: number;
  readonly time: string;
  readonly provider: string;
  readonly model: string;
  readonly project: string;
  readonly sessionId?: string;
  readonly held?: string;
  readonly values: readonly PrivacyRecordValue[];
}

export interface PrivacyRecordPage {
  readonly records: readonly PrivacyRecord[];
  readonly more: boolean;
}

export const PRIVACY_ACTIONS: readonly PrivacyAction[] = ["mask", "warn", "block", "off"];

const ACTION_STRENGTH: Record<PrivacyAction, number> = { off: 0, warn: 1, mask: 2, block: 3 };

export function isLooserAction(from: PrivacyAction, to: PrivacyAction): boolean {
  return ACTION_STRENGTH[to] < ACTION_STRENGTH[from];
}
