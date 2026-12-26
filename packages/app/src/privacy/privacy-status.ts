import type { PrivacyConfig } from "../config/config-schema.ts";
import type { PrivacyAction, PrivacyService } from "./privacy-service.ts";
import { isLoopbackUrl } from "./privacy-service.ts";

export type PrivacyProviderMode = "auto" | "on" | "off";

/** Why a provider is or is not masked; the UI shows this verbatim. */
export type PrivacyProtectionReason =
  | "masked"
  | "disabled"
  | "provider-off"
  | "local"
  | "runtime-unsupported";

export interface PrivacyProviderStatus {
  readonly id: string;
  readonly label: string;
  readonly mode: PrivacyProviderMode;
  readonly protected: boolean;
  readonly reason: PrivacyProtectionReason;
}

export interface PrivacyKindStatus {
  readonly kind: string;
  readonly category: "secret" | "personal";
  readonly label: { readonly zh: string; readonly en: string };
  readonly action: PrivacyAction;
}

export interface PrivacyStatusView {
  readonly enabled: boolean;
  readonly secrets: boolean;
  readonly personal: boolean;
  readonly detectorReady: boolean;
  readonly kinds: readonly PrivacyKindStatus[];
  readonly providers: readonly PrivacyProviderStatus[];
  readonly terms: number;
  readonly allow: number;
}

export interface PrivacyEngineStatus {
  readonly id: string;
  readonly outboundPrivacy: boolean;
}

export interface PrivacyCoverageView {
  readonly enabled: boolean;
  readonly detectorReady: boolean;
  readonly detectorIds: readonly string[];
  readonly kinds: number;
  readonly engines: readonly PrivacyEngineStatus[];
  readonly providers: readonly PrivacyProviderStatus[];
  readonly unprotectedProviders: readonly string[];
  readonly unprotectedEngines: readonly string[];
}

export interface PrivacyProviderInput {
  readonly id: string;
  readonly label: string;
  readonly baseUrl?: string;
  /** Runtime serving this provider; undefined means the default runtime. */
  readonly runtimeId?: string;
}

export interface PrivacyViewInput {
  readonly service: Pick<
    PrivacyService,
    "kindCatalog" | "actionFor" | "covered" | "detectors" | "listEntries"
  >;
  readonly config: PrivacyConfig;
  readonly providers: readonly PrivacyProviderInput[];
  readonly engines: readonly PrivacyEngineStatus[];
  /** Runtime that serves providers without their own `runtimeId`. */
  readonly defaultEngineId?: string;
}

function isLoopback(baseUrl: string | undefined): boolean {
  return isLoopbackUrl(baseUrl);
}

export function buildPrivacyStatus(input: PrivacyViewInput): PrivacyStatusView {
  const { service, config, engines } = input;
  const supported = new Map(engines.map((e) => [e.id, e.outboundPrivacy] as const));
  const providers = input.providers.map((p): PrivacyProviderStatus => {
    const mode = (config.providers[p.id] as PrivacyProviderMode | undefined) ?? "auto";
    const engine = p.runtimeId ?? input.defaultEngineId;
    const reason: PrivacyProtectionReason = !config.enabled
      ? "disabled"
      : mode === "off"
        ? "provider-off"
        : engine !== undefined && supported.get(engine) !== true
          ? "runtime-unsupported"
          : mode === "auto" && isLoopback(p.baseUrl)
            ? "local"
            : "masked";
    return { id: p.id, label: p.label, mode, protected: reason === "masked", reason };
  });
  return {
    enabled: config.enabled,
    secrets: config.secrets,
    personal: config.personal,
    detectorReady: service.covered(config),
    kinds: service.kindCatalog().map((k) => ({
      kind: k.kind,
      category: k.category,
      label: { zh: k.label.zh, en: k.label.en },
      action: service.actionFor(k, config),
    })),
    providers,
    terms: service.listEntries("terms").length,
    allow: service.listEntries("allow").length,
  };
}

export function buildPrivacyCoverage(input: PrivacyViewInput): PrivacyCoverageView {
  const status = buildPrivacyStatus(input);
  return {
    enabled: status.enabled,
    detectorReady: status.detectorReady,
    detectorIds: input.service.detectors().map((d) => d.id),
    kinds: status.kinds.length,
    engines: input.engines,
    providers: status.providers,
    unprotectedProviders: status.providers.filter((p) => !p.protected).map((p) => p.id),
    unprotectedEngines: input.engines.filter((e) => !e.outboundPrivacy).map((e) => e.id),
  };
}
