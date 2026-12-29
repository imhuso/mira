import { copyText } from "../../lib/clipboard.ts";
import { Check, Copy, Layers } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSessionStore } from "../../store/session-store.ts";
import {
  type EnrichedModelEntry,
  getModelDisplayName,
  findModelEntryByRef,
  getModelVendorLabel,
  resolveModelRefIdentity,
} from "./model-display.ts";
import { ModelIcon } from "./ModelIcon.tsx";
import {
  isCustomIconUrl,
  matchBrandIconKey,
  ProviderIcon,
  type ProviderBrandIconKey,
  resolveModelBrandIcon,
  resolveProviderBrandIcon,
} from "./ProviderIcon.tsx";

export interface ModelIdentityDetail {
  readonly name: string;
  /** Full model reference (`provider/id`) for copy-level precision. */
  readonly ref: string;
  readonly vendor?: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  readonly channelId?: string;
  readonly channelLabel?: string;
  readonly channelApi?: string;
  readonly channelBaseUrl?: string;
  /** True when the detail came from a catalogue entry (name is authoritative). */
  readonly matched?: boolean;
}

interface ProviderLike {
  readonly id: string;
  readonly label: string;
  readonly api?: string;
  readonly baseUrl?: string;
}

/**
 * Resolves the three-layer identity behind a model reference: the model itself,
 * its supplier (upstream vendor such as `Open Design`), and the channel it is
 * reached through (the configured provider such as `Magpie`).
 */
export function resolveModelIdentityDetail(
  input: { readonly entry?: EnrichedModelEntry | null; readonly model?: string },
  entries: readonly EnrichedModelEntry[],
  providers: readonly ProviderLike[],
): ModelIdentityDetail | undefined {
  const ref = input.model?.trim();
  const entry = input.entry ?? (ref ? findModelEntryByRef(ref, entries) : undefined);
  if (entry) {
    const provider = providers.find((p) => p.id === entry.provider);
    const channelLabel = provider?.label ?? entry.providerLabel ?? entry.provider;
    const vendor = getModelVendorLabel(entry, { includeProviderFallback: false });
    return {
      name: getModelDisplayName(entry),
      ref: ref ?? `${entry.provider}/${entry.id}`,
      matched: true,
      ...(vendor ? { vendor } : {}),
      ...(entry.owner?.trim() ? { owner: entry.owner.trim() } : {}),
      ...(entry.ownerIcon?.trim() ? { ownerIcon: entry.ownerIcon.trim() } : {}),
      channelId: entry.provider,
      ...(channelLabel ? { channelLabel } : {}),
      ...((provider?.api ?? entry.api) ? { channelApi: provider?.api ?? entry.api } : {}),
      ...(provider?.baseUrl ? { channelBaseUrl: provider.baseUrl } : {}),
    };
  }
  if (!ref) return undefined;
  const identity = resolveModelRefIdentity(ref, entries, providers);
  const providerId = ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : undefined;
  const provider = providerId ? providers.find((p) => p.id === providerId) : undefined;
  const vendor =
    identity?.vendor && identity.vendor !== provider?.label ? identity.vendor : undefined;
  return {
    name: identity?.name ?? ref,
    ref,
    ...(vendor ? { vendor } : {}),
    ...(identity?.owner ? { owner: identity.owner } : {}),
    ...(identity?.ownerIcon ? { ownerIcon: identity.ownerIcon } : {}),
    ...(provider
      ? {
          channelId: provider.id,
          channelLabel: provider.label,
          ...(provider.api ? { channelApi: provider.api } : {}),
          ...(provider.baseUrl ? { channelBaseUrl: provider.baseUrl } : {}),
        }
      : {}),
  };
}

export function CopyRefButton({ text }: { readonly text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={copied ? t("common.copied") : t("models.identity.copyId")}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        });
      }}
      className="touch-target inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
    >
      {copied ? (
        <Check className="size-3 text-[var(--success)]" strokeWidth={2} />
      ) : (
        <Copy className="size-3" strokeWidth={1.5} />
      )}
    </button>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <span className="whitespace-nowrap text-[var(--fg-subtle)]">{label}</span>
      <span className="flex min-w-0 items-start gap-1.5 text-[var(--fg)] [&>svg]:mt-0.5 [&>span:first-child]:mt-0.5">
        {children}
      </span>
    </>
  );
}

export interface ModelIdentityCardProps {
  readonly detail: ModelIdentityDetail;
  readonly brand?: ProviderBrandIconKey | null;
  /** Optional heading such as "Answered by". */
  readonly title?: string;
  /** Routing group / configured model this answer was routed from. */
  readonly via?: string;
  readonly footer?: ReactNode;
}

/**
 * Hover detail card for a model: Model / Supplier / Provider (+ Routed via), each with its
 * own icon. Inline surfaces stay short (icon + name); this card carries the
 * full identity.
 */
export function ModelIdentityCard({ detail, brand, title, via, footer }: ModelIdentityCardProps) {
  const { t } = useTranslation();
  const entries = useSessionStore((s) => s.modelEntries);
  // `via` is a raw routing ref (`group/team-coder-medium`); show its catalogue name.
  const viaEntry = via ? findModelEntryByRef(via, entries) : undefined;
  const viaName = via ? (resolveModelRefIdentity(via, entries)?.name ?? via) : undefined;
  // Role groups (`team-coder`) have no vendor in their id; vendor-named groups
  // (`group/gemini-4-neon`) get that vendor's glyph, the rest a neutral stack.
  const viaBrand = via
    ? resolveModelBrandIcon({
        model: via,
        ...(viaEntry ? { displayName: getModelDisplayName(viaEntry) } : {}),
      })
    : null;
  const ownerIcon = detail.ownerIcon;
  const vendorBrand =
    (ownerIcon && !isCustomIconUrl(ownerIcon) ? matchBrandIconKey(ownerIcon) : null) ??
    matchBrandIconKey(detail.owner) ??
    matchBrandIconKey(detail.vendor);
  const showVendor =
    detail.vendor &&
    detail.vendor.trim().toLowerCase() !== detail.channelLabel?.trim().toLowerCase();
  return (
    <div
      data-model-identity-card=""
      className="w-max min-w-[260px] max-w-[calc(100vw-48px)] space-y-2 text-[11.5px] leading-4"
    >
      {title && <div className="text-[11px] font-medium text-[var(--fg-muted)]">{title}</div>}
      <div className="flex items-center gap-2">
        <ModelIcon brand={brand} model={detail.ref} size={16} />
        <div className="min-w-0 break-words font-medium text-[var(--fg)]">{detail.name}</div>
      </div>
      {(showVendor || detail.channelLabel || via) && (
        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-[var(--border)] pt-2">
          {showVendor && (
            <Row label={t("models.identity.vendor")}>
              <ProviderIcon
                brand={vendorBrand}
                {...(isCustomIconUrl(ownerIcon) ? { iconUrl: ownerIcon } : {})}
                label={detail.vendor}
                size={12}
              />
              <span className="min-w-0 break-words">{detail.vendor}</span>
            </Row>
          )}
          {via && (
            <Row label={t("models.identity.via")}>
              {viaBrand ? (
                <ModelIcon brand={viaBrand} size={12} />
              ) : (
                <Layers className="size-3 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
              )}
              <span className="flex min-w-0 flex-col">
                <span className="break-words">{viaName}</span>
                {viaName !== via && (
                  <span className="break-all font-mono text-[10.5px] text-[var(--fg-subtle)]">
                    {via}
                  </span>
                )}
              </span>
            </Row>
          )}
          {detail.channelLabel && (
            <Row label={t("models.identity.channel")}>
              <ProviderIcon
                brand={resolveProviderBrandIcon({
                  id: detail.channelId,
                  label: detail.channelLabel,
                  api: detail.channelApi,
                  baseUrl: detail.channelBaseUrl,
                })}
                label={detail.channelLabel}
                size={12}
              />
              <span className="min-w-0 break-words">{detail.channelLabel}</span>
            </Row>
          )}
        </div>
      )}
      <div className="flex items-center gap-2 border-t border-[var(--border)] pt-1.5">
        <span className="min-w-0 flex-1 select-text break-all font-mono text-[10.5px] text-[var(--fg-subtle)]">
          {detail.ref}
        </span>
        <CopyRefButton text={detail.ref} />
      </div>
      {footer}
    </div>
  );
}

/** Store-connected variant: resolves the detail from a ref or catalogue entry. */
export function ConnectedModelIdentityCard({
  entry,
  model,
  channelModel,
  name,
  brand,
  title,
  via,
  footer,
}: {
  readonly entry?: EnrichedModelEntry | null;
  readonly model?: string;
  /** Configured model (`provider/id`) whose provider is the channel the answer came through. */
  readonly channelModel?: string;
  readonly name?: string;
  readonly brand?: ProviderBrandIconKey | null;
  readonly title?: string;
  readonly via?: string;
  readonly footer?: ReactNode;
}) {
  const entries = useSessionStore((s) => s.modelEntries);
  const providers = useSessionStore((s) => s.providers);
  const channelId = channelModel?.includes("/")
    ? channelModel.slice(0, channelModel.indexOf("/"))
    : undefined;
  const lookupModel =
    model && channelId && !model.startsWith(`${channelId}/`)
      ? `${channelId}/${model}`
      : model;
  const rawDetail = resolveModelIdentityDetail(
    { entry, model: lookupModel },
    entries,
    providers,
  );
  if (!rawDetail) return null;
  const detail =
    channelModel && model && lookupModel !== model
      ? { ...rawDetail, ref: model }
      : rawDetail;
  // A caller's override label is only for uncatalogued served ids; a catalogue
  // match carries the display name (e.g. `DeepSeek V4.1 Flash 1214`, not its id).
  return (
    <ModelIdentityCard
      detail={!detail.matched && name?.trim() ? { ...detail, name: name.trim() } : detail}
      brand={brand}
      {...(title ? { title } : {})}
      {...(via ? { via } : {})}
      footer={footer}
    />
  );
}
