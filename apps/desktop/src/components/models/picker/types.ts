import type { ReactNode } from "react";
import type { DesktopModelHealthEntry } from "../../../store/session/types.ts";
import type { EnrichedModelEntry } from "../model-display.ts";
import type { DirectRedirectMatch } from "../model-redirect-match.ts";

export interface PickItem {
  readonly value: string;
  readonly title: string;
  readonly sub?: string;
  /** Unique section key scoped by provider (`${providerId}::${section}`). */
  readonly sectionKey: string;
  /** Display label for the section/upstream (e.g. "Routing groups", "Sub2API", "OpenRouter"). */
  readonly section: string;
  readonly sectionColor: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  /** Supplier/upstream label shown after the model name (`Name · Vendor`). */
  readonly vendor?: string;
  readonly providerId: string;
  readonly providerLabel?: string;
  readonly providerApi?: string;
  readonly providerBaseUrl?: string;
  readonly keywords?: string;
  readonly free: boolean;
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly contextText: string | null;
  readonly priceText: string | null;
  readonly reasoningLevels: readonly string[];
  readonly entry: EnrichedModelEntry;
  readonly avatar?: ReactNode;
  /** Redirect chain when this model matches an active route redirect rule. */
  readonly redirectMatch?: DirectRedirectMatch;
  /** Active cooling / paused entry blocking this model (model or provider scope). */
  readonly health?: DesktopModelHealthEntry;
}

export interface PickSection {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  readonly providerId: string;
  readonly providerLabel?: string;
  readonly providerApi?: string;
  readonly providerBaseUrl?: string;
}

export interface PickRail {
  readonly key: string;
  readonly label: string;
  readonly icon: ReactNode;
  /** 0 = top-level (All/Favorites/Free/Provider/Hoisted Upstream); 1 = Tier-2 indented upstream. */
  readonly depth?: 0 | 1;
  readonly parentKey?: string;
  readonly sections?: readonly string[];
  readonly filter?: (item: PickItem) => boolean;
}

export interface PickRailDescriptor {
  readonly kind: "all" | "free" | "provider" | "upstream";
  readonly key: string;
  readonly label: string;
  readonly depth: 0 | 1;
  readonly parentKey?: string;
  readonly providerId?: string;
  readonly providerLabel?: string;
  readonly providerApi?: string;
  readonly providerBaseUrl?: string;
  readonly sectionKey?: string;
  readonly upstream?: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
}

export interface PickerEmptyOption {
  readonly title: string;
  readonly sub?: string;
  readonly badge?: string;
  readonly avatar?: ReactNode;
}

export interface PickGroup {
  readonly key: string;
  readonly label: string;
  readonly items: readonly PickItem[];
}
