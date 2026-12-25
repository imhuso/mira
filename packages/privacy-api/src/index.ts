/**
 * @mira/privacy-api — L2 zero-dependency contracts for outbound privacy detectors.
 *
 * Detectors only report where sensitive values are. Policy, placeholders, restoring and
 * fail-closed behavior belong to Core, so a detector can neither rewrite nor release a request.
 */

export const PRIVACY_DETECTOR_EXTENSION_POINT = "privacy.detector" as const;

export type PrivacyCategory = "secret" | "personal";

/** A kind of value a detector can find, e.g. `API_KEY` or `EMAIL`. */
export interface PrivacyKindDescriptor {
  /** Upper snake case (`/^[A-Z][A-Z0-9_]*$/`); used as the placeholder prefix. */
  readonly kind: string;
  readonly category: PrivacyCategory;
  readonly label: { readonly zh: string; readonly en: string };
}

export interface PrivacyFinding {
  /** UTF-16 offsets into the inspected text, end exclusive. */
  readonly start: number;
  readonly end: number;
  readonly kind: string;
  /** 0..1; omitted means certain (deterministic rules). */
  readonly confidence?: number;
}

export interface PrivacyDetectRequest {
  readonly text: string;
  /** Field name, when `text` is the whole value of a named tool argument. */
  readonly field?: string;
  /** Kinds enabled by policy; findings of other kinds are discarded by Core. */
  readonly kinds: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}

export interface PrivacyDetector {
  readonly id: string;
  readonly label?: string;
  readonly kinds: readonly PrivacyKindDescriptor[];
  /** Throwing or rejecting holds the request back; it is never sent unmasked instead. */
  detect(
    request: PrivacyDetectRequest,
  ): readonly PrivacyFinding[] | Promise<readonly PrivacyFinding[]>;
}

/** Service name of the optional on-device model that finds what rules cannot. */
export const PRIVACY_MODEL_SERVICE = "privacy.model" as const;

export const PRIVACY_MODEL_IDS = ["astrlink-guard", "privacy-filter"] as const;
export type PrivacyModelId = (typeof PRIVACY_MODEL_IDS)[number];

export interface PrivacyModelState {
  readonly id: string;
  readonly name: string;
  /** Bytes a full download takes. */
  readonly size: number;
  readonly state: "missing" | "installing" | "ready" | "failed";
  /** Bytes to download, in total for a running install. */
  readonly totalBytes: number;
  readonly doneBytes: number;
  /** This computer already has some of the files; they are copied instead of downloaded. */
  readonly localCopy: boolean;
  readonly error?: string;
}

export interface PrivacyModelStatus {
  /** Whether this computer can run the models. */
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly selected: string;
  /** Empty when unsupported. */
  readonly models: readonly PrivacyModelState[];
}

export interface PrivacyModelService {
  /** Present while enabled and a model is installed; until then only rules apply. */
  readonly detector: PrivacyDetector | undefined;
  status(): PrivacyModelStatus;
  /** Idempotent; turning on installs the model in the background. `retry` clears an earlier failure. */
  configure(enabled: boolean, id: PrivacyModelId, retry?: boolean): void;
  /** Deletes one model's files, or all of them; turns recognition off if the one in use goes. */
  remove(id?: PrivacyModelId): Promise<void>;
}
